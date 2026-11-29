'use strict';

// Off-site copy of each backup (Nov 2026, owner's request): after a backup
// succeeds, the ENCRYPTED file (never plaintext) is uploaded to S3-compatible
// object storage the platform admin chose (Cloudflare R2, Backblaze B2,
// Amazon S3, Wasabi). Built-in https and AWS Signature V4, no SDK.
// Settings: 'offsite.config' holds endpoint, region, bucket, prefix and the
// access key id (not secret); 'offsite.secret_sealed' holds the secret key
// sealed with SECRET_BOX_KEY. Neither is ever shown, logged or audited.
// Old copies are removed by the bucket's own lifecycle rule (set it to 90 days).

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const secretBox = require('./secretBox');
const logger = require('../utils/logger');

const CONFIG_KEY = 'offsite.config';
const SECRET_KEY = 'offsite.secret_sealed';
const TIMEOUT_MS = 10 * 60 * 1000;
let mock = null; // tests: fn({ method, url, headers, bodyBytes }) -> { status }

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

function setMock(fn) {
  mock = fn;
}

/** Checks the admin form. Returns { values, errors }; a blank secret keeps the stored one. */
function validateConfig(body = {}) {
  const errors = {};
  const endpoint = String(body.endpoint || '').trim().replace(/\/+$/, '');
  let url = null;
  try {
    url = new URL(endpoint);
  } catch {
    url = null;
  }
  if (!url || url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.username) {
    errors.endpoint = 'اكتب عنوان التخزين كاملاً يبدأ بـ https:// ودون مسار، مثل عنوان R2 أو B2.';
  }
  const region = String(body.region || 'auto').trim();
  if (!/^[a-z0-9-]{2,30}$/.test(region)) errors.region = 'المنطقة حروف إنجليزية صغيرة وأرقام، مثل auto أو us-east-1.';
  const bucket = String(body.bucket || '').trim();
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) errors.bucket = 'اسم الحاوية (Bucket) حروف إنجليزية صغيرة وأرقام وشرطات.';
  const prefix = String(body.prefix || 'mi3aad').trim().replace(/^\/+|\/+$/g, '');
  if (!/^[A-Za-z0-9._/-]{0,60}$/.test(prefix)) errors.prefix = 'المجلد حروف إنجليزية وأرقام فقط.';
  const accessKeyId = String(body.access_key_id || '').trim();
  if (!/^[A-Za-z0-9]{8,128}$/.test(accessKeyId)) errors.access_key_id = 'اكتب معرّف مفتاح الوصول (Access Key ID).';
  const secret = String(body.secret_access_key || '').trim();
  if (secret && !/^[A-Za-z0-9/+=_-]{16,128}$/.test(secret)) errors.secret_access_key = 'المفتاح السري غير صحيح الشكل.';
  return { values: { endpoint: url ? url.origin : endpoint, region, bucket, prefix, accessKeyId, secret }, errors };
}

async function readSettings(pool) {
  const [rows] = await pool.query('SELECT setting_key, setting_value FROM settings WHERE setting_key IN (?, ?)', [CONFIG_KEY, SECRET_KEY]);
  return Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
}

/** What the admin page shows: the settings without the secret, and whether one is stored. */
async function view(pool) {
  const found = await readSettings(pool);
  let config = null;
  try {
    config = found[CONFIG_KEY] ? JSON.parse(found[CONFIG_KEY]) : null;
  } catch {
    config = null;
  }
  return { configured: Boolean(config && found[SECRET_KEY]), config: config || {}, hasSecret: Boolean(found[SECRET_KEY]) };
}

/** Saves the settings; returns the names of the fields that changed (for the audit row). */
async function save(pool, values) {
  const before = await view(pool);
  const config = { endpoint: values.endpoint, region: values.region, bucket: values.bucket, prefix: values.prefix, accessKeyId: values.accessKeyId };
  const changed = Object.keys(config).filter((k) => String(before.config[k] ?? '') !== String(config[k]));
  await pool.query(
    'INSERT INTO settings (setting_key, setting_value, is_secret) VALUES (?, ?, 0) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
    [CONFIG_KEY, JSON.stringify(config)],
  );
  if (values.secret) {
    await pool.query(
      'INSERT INTO settings (setting_key, setting_value, is_secret) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
      [SECRET_KEY, secretBox.seal(values.secret).toString('base64')],
    );
    changed.push('secret_access_key');
  }
  return changed;
}

async function remove(pool) {
  await pool.query('DELETE FROM settings WHERE setting_key IN (?, ?)', [CONFIG_KEY, SECRET_KEY]);
}

/** The full settings with the opened secret, or null when not configured. */
async function load(pool) {
  const found = await readSettings(pool);
  if (!found[CONFIG_KEY] || !found[SECRET_KEY]) return null;
  const config = JSON.parse(found[CONFIG_KEY]);
  return { ...config, secret: secretBox.open(Buffer.from(found[SECRET_KEY], 'base64')) };
}

const encodePath = (key) => key.split('/').map((p) => encodeURIComponent(p)).join('/');

/** AWS Signature V4 headers for one request (path-style URL). Pure; exported for tests. */
function signRequest({ method, endpoint, region, bucket, key, accessKeyId, secret, payloadHash, contentLength, now = new Date() }) {
  const host = new URL(endpoint).host;
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const canonicalUri = `/${encodeURIComponent(bucket)}/${encodePath(key)}`;
  const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  if (contentLength !== undefined) headers['content-length'] = String(contentLength);
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonical = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(toSign).digest('hex');
  return {
    url: `${endpoint}${canonicalUri}`,
    headers: { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` },
  };
}

/** PUT of a file (streamed) or a small buffer. Resolves { status } or { error }; never throws. */
function put({ url, headers, file = null, bytes = null }) {
  if (mock) return Promise.resolve(mock({ method: 'PUT', url, headers, bodyBytes: bytes || (file ? fs.readFileSync(file) : null) }));
  if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) return Promise.resolve({ error: 'network_disabled_in_tests' });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const req = https.request(url, { method: 'PUT', headers }, (res) => {
      res.resume();
      res.on('end', () => finish({ status: res.statusCode }));
    });
    req.setTimeout(TIMEOUT_MS, () => {
      req.destroy(new Error('timeout'));
      finish({ error: 'timeout' });
    });
    req.on('error', (err) => finish({ error: err.code || 'request_error' }));
    if (file) fs.createReadStream(file).on('error', () => finish({ error: 'read_failed' })).pipe(req);
    else req.end(bytes);
  });
}

const resultOf = (res) => {
  if (res.error) return { ok: false, error: String(res.error).slice(0, 40) };
  if (res.status >= 200 && res.status < 300) return { ok: true };
  return { ok: false, error: `http_${res.status}` };
};

/** Uploads one backup file. Returns { ok } or { ok: false, error } with a short code. */
async function uploadFile(pool, filePath, { sha256Hex: knownSha = null, now = new Date() } = {}) {
  const cfg = await load(pool);
  if (!cfg) return { ok: false, error: 'not_configured' };
  const stat = fs.statSync(filePath);
  const payloadHash = knownSha || (await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(filePath).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  }));
  const key = [cfg.prefix, path.basename(filePath)].filter(Boolean).join('/');
  const signed = signRequest({ method: 'PUT', endpoint: cfg.endpoint, region: cfg.region, bucket: cfg.bucket, key, accessKeyId: cfg.accessKeyId, secret: cfg.secret, payloadHash, contentLength: stat.size, now });
  const result = resultOf(await put({ url: signed.url, headers: signed.headers, file: filePath }));
  if (!result.ok) logger.error(`Off-site backup upload failed: ${result.error}`);
  return result;
}

/** "Test the connection": uploads a tiny text object. */
async function testConnection(pool, now = new Date()) {
  const cfg = await load(pool);
  if (!cfg) return { ok: false, error: 'not_configured' };
  const bytes = Buffer.from(`mi3aad off-site test ${now.toISOString()}\n`);
  const key = [cfg.prefix, 'connection-test.txt'].filter(Boolean).join('/');
  const signed = signRequest({ method: 'PUT', endpoint: cfg.endpoint, region: cfg.region, bucket: cfg.bucket, key, accessKeyId: cfg.accessKeyId, secret: cfg.secret, payloadHash: sha256Hex(bytes), contentLength: bytes.length, now });
  return resultOf(await put({ url: signed.url, headers: signed.headers, bytes }));
}

/** Arabic reason for the admin page from a short error code. */
function explain(code) {
  const c = String(code || '');
  if (c === 'not_configured') return 'لم تُضبط إعدادات التخزين الخارجي بعد.';
  if (c === 'http_403' || c === 'http_401') return 'رفض التخزين المفاتيح. تحقق من المعرّف والمفتاح السري وصلاحية الكتابة على الحاوية.';
  if (c === 'http_404') return 'الحاوية غير موجودة بهذا الاسم في هذا العنوان.';
  if (c === 'http_400') return 'رفض التخزين الطلب. تحقق من المنطقة والعنوان.';
  if (c === 'timeout') return 'انتهت مهلة الاتصال بالتخزين.';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'تعذر الوصول إلى عنوان التخزين. تحقق من العنوان.';
  return `تعذر الرفع (الرمز: ${/^[A-Za-z0-9_]{1,40}$/.test(c) ? c : 'غير معروف'}).`;
}

module.exports = { validateConfig, view, save, remove, load, signRequest, uploadFile, testConnection, explain, setMock };
