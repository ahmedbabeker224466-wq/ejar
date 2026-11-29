'use strict';

// Off-site backup copy (Nov 2026): form checks, the secret sealed and never
// shown, AWS Signature V4 shape, and the upload through a mock with a fake
// pool (no shared settings rows are written, so parallel backup tests are untouched).

process.env.SECRET_BOX_KEY = process.env.SECRET_BOX_KEY || '0123456789abcdef'.repeat(4);

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const offsite = require('../services/offsiteBackup');

/** A tiny in-memory settings table. */
function fakePool() {
  const rows = new Map();
  return {
    rows,
    async query(sql, params = []) {
      if (/^SELECT setting_key, setting_value FROM settings/.test(sql)) {
        return [params.filter((k) => rows.has(k)).map((k) => ({ setting_key: k, setting_value: rows.get(k) }))];
      }
      if (/^INSERT INTO settings/.test(sql)) {
        rows.set(params[0], params[1]);
        return [{ affectedRows: 1 }];
      }
      if (/^DELETE FROM settings/.test(sql)) {
        params.forEach((k) => rows.delete(k));
        return [{ affectedRows: 1 }];
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

const good = {
  endpoint: 'https://abc123.r2.cloudflarestorage.com/', region: 'auto', bucket: 'mi3aad-backups', prefix: 'mi3aad',
  access_key_id: 'AKIAEXAMPLE1234', secret_access_key: 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY',
};

test('form: https endpoint without a path, bucket and key shapes', () => {
  assert.deepEqual(offsite.validateConfig(good).errors, {});
  assert.equal(offsite.validateConfig(good).values.endpoint, 'https://abc123.r2.cloudflarestorage.com');
  for (const endpoint of ['http://x.example', 'https://x.example/path', 'notaurl', 'https://user@x.example']) {
    assert.ok(offsite.validateConfig({ ...good, endpoint }).errors.endpoint, endpoint);
  }
  assert.ok(offsite.validateConfig({ ...good, bucket: 'Bad_Bucket' }).errors.bucket);
  assert.ok(offsite.validateConfig({ ...good, access_key_id: '' }).errors.access_key_id);
  assert.deepEqual(offsite.validateConfig({ ...good, secret_access_key: '' }).errors, {}, 'a blank secret keeps the stored one');
});

test('settings: the secret is sealed at rest, never in the page view, and kept when left blank', async () => {
  const pool = fakePool();
  const changed = await offsite.save(pool, offsite.validateConfig(good).values);
  assert.ok(changed.includes('secret_access_key'));
  assert.ok(![...pool.rows.values()].some((v) => String(v).includes(good.secret_access_key)), 'the secret is never stored in clear');
  const shown = await offsite.view(pool);
  assert.equal(shown.configured, true);
  assert.ok(!JSON.stringify(shown).includes(good.secret_access_key));
  await offsite.save(pool, offsite.validateConfig({ ...good, bucket: 'other-bucket', secret_access_key: '' }).values);
  assert.equal((await offsite.load(pool)).secret, good.secret_access_key);
  await offsite.remove(pool);
  assert.equal((await offsite.view(pool)).configured, false);
});

test('signature: AWS4-HMAC-SHA256 with the scope, signed headers and a path-style URL', () => {
  const now = new Date('2026-11-29T02:00:00Z');
  const signed = offsite.signRequest({
    method: 'PUT', endpoint: 'https://abc123.r2.cloudflarestorage.com', region: 'auto', bucket: 'mi3aad-backups',
    key: 'mi3aad/aqdi-20261129-0500.sql.gz.enc', accessKeyId: 'AKIAEXAMPLE1234', secret: 'secret', payloadHash: 'a'.repeat(64), contentLength: 10, now,
  });
  assert.equal(signed.url, 'https://abc123.r2.cloudflarestorage.com/mi3aad-backups/mi3aad/aqdi-20261129-0500.sql.gz.enc');
  assert.equal(signed.headers['x-amz-date'], '20261129T020000Z');
  assert.match(signed.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE1234\/20261129\/auto\/s3\/aws4_request, SignedHeaders=content-length;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  const again = offsite.signRequest({
    method: 'PUT', endpoint: 'https://abc123.r2.cloudflarestorage.com', region: 'auto', bucket: 'mi3aad-backups',
    key: 'mi3aad/aqdi-20261129-0500.sql.gz.enc', accessKeyId: 'AKIAEXAMPLE1234', secret: 'other', payloadHash: 'a'.repeat(64), contentLength: 10, now,
  });
  assert.notEqual(again.headers.Authorization, signed.headers.Authorization, 'the signature depends on the secret');
});

test('upload: the encrypted file goes as-is with its sha256; failures come back as short codes', async (t) => {
  t.after(() => offsite.setMock(null));
  const pool = fakePool();
  assert.deepEqual(await offsite.uploadFile(pool, __filename), { ok: false, error: 'not_configured' });
  await offsite.save(pool, offsite.validateConfig(good).values);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offsite-'));
  const file = path.join(dir, 'aqdi-20261129-0500.sql.gz.enc');
  fs.writeFileSync(file, crypto.randomBytes(5000));
  let seen = null;
  offsite.setMock((req) => {
    seen = req;
    return { status: 200 };
  });
  assert.deepEqual(await offsite.uploadFile(pool, file), { ok: true });
  assert.equal(seen.url, 'https://abc123.r2.cloudflarestorage.com/mi3aad-backups/mi3aad/aqdi-20261129-0500.sql.gz.enc');
  assert.ok(seen.bodyBytes.equals(fs.readFileSync(file)), 'the file is sent unchanged (it is already encrypted)');
  assert.equal(seen.headers['x-amz-content-sha256'], crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  assert.ok(!JSON.stringify(seen.headers).includes(good.secret_access_key), 'the secret never travels');
  offsite.setMock(() => ({ status: 403 }));
  assert.deepEqual(await offsite.uploadFile(pool, file), { ok: false, error: 'http_403' });
  assert.match(offsite.explain('http_403'), /المفاتيح/);
  offsite.setMock(() => ({ error: 'timeout' }));
  assert.deepEqual(await offsite.testConnection(pool), { ok: false, error: 'timeout' });
  fs.rmSync(dir, { recursive: true, force: true });
});
