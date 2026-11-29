'use strict';

// Push notifications (Nov 2026): RFC 8291 encryption checked by decrypting as
// a browser would, the VAPID signature checked with the public key, endpoint
// allowlist, and (with TEST_DB_NAME) devices, delivery and removal of gone devices.

require('dotenv').config({ quiet: true });
if (process.env.TEST_DB_NAME) process.env.DB_NAME = process.env.TEST_DB_NAME;
process.env.SECRET_BOX_KEY = process.env.SECRET_BOX_KEY || '0123456789abcdef'.repeat(4);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-that-is-long-enough-000000';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const webPush = require('../services/webPush');

const TEST_DB = process.env.TEST_DB_NAME;
const skip = TEST_DB ? false : 'set TEST_DB_NAME to run database tests';
const phone = (n) => `9665000040${String(n).padStart(2, '0')}`;

/** A browser's side: key pair and auth secret, and RFC 8291 decryption. */
function browser() {
  const ecdh = crypto.createECDH('prime256v1');
  const pub = ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    p256dh: webPush.b64url(pub),
    auth: webPush.b64url(auth),
    decrypt(body) {
      const salt = body.subarray(0, 16);
      const rs = body.readUInt32BE(16);
      const idlen = body.readUInt8(20);
      const serverPub = body.subarray(21, 21 + idlen);
      const data = body.subarray(21 + idlen);
      assert.equal(rs, 4096);
      const shared = ecdh.computeSecret(serverPub);
      const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), pub, serverPub]);
      const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, keyInfo, 32));
      const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
      const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
      const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
      decipher.setAuthTag(data.subarray(data.length - 16));
      const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
      assert.equal(plain[plain.length - 1], 2, 'last-record padding delimiter');
      return plain.subarray(0, plain.length - 1).toString('utf8');
    },
  };
}

test('encryption: a browser decrypts the payload exactly', () => {
  const b = browser();
  const text = JSON.stringify({ title: 'تذكير', body: 'دفعة شقة 4 بعد 3 أيام', link: '/tenant' });
  assert.equal(b.decrypt(webPush.encrypt(text, b.p256dh, b.auth)), text);
  assert.throws(() => webPush.encrypt('x', 'AAAA', b.auth), /bad_subscription_keys/);
});

test('VAPID: an ES256 JWT that verifies with the public key, 12 hours, right audience', () => {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const now = new Date('2026-11-29T10:00:00Z');
  const jwt = webPush.vapidJwt(pair.privateKey, 'https://fcm.googleapis.com', 'https://mi3aad.com', now);
  const [h, p, s] = jwt.split('.');
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: pair.publicKey, dsaEncoding: 'ieee-p1363' }, webPush.fromB64url(s)));
  const claims = JSON.parse(webPush.fromB64url(p).toString());
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.exp, Math.floor(now.getTime() / 1000) + 12 * 3600);
});

test('endpoints: only the known push services over https', () => {
  for (const ok of ['https://fcm.googleapis.com/fcm/send/abc', 'https://web.push.apple.com/QH', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-db5p.notify.windows.com/w/?token=1']) {
    assert.equal(webPush.validEndpoint(ok), true, ok);
  }
  for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com:8443/x', 'javascript:alert(1)']) {
    assert.equal(webPush.validEndpoint(bad), false, bad);
  }
  const b = browser();
  assert.equal(webPush.checkSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: b.p256dh, auth: b.auth } }).ok, true);
  assert.equal(webPush.checkSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'x', auth: b.auth } }).ok, false);
  assert.equal(webPush.deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit Version/17.0 Mobile Safari/604.1'), 'iPhone · Safari');
});

let db;
let http;

test('database: subscribe, deliver through the queue, remove a gone device', { skip }, async (t) => {
  db = require('../config/db');
  await db.ensureSchema();
  http = require('./helpers/officeHttp').createOfficeHttp(db);
  await http.start();
  const transport = require('../services/channels/transport');
  const notifications = require('../services/notifications');
  const delivery = require('../services/delivery');
  const [res] = await db.pool.query("INSERT INTO users (phone, role, is_active) VALUES (?, 'tenant', 1) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)", [phone(1)]);
  const userId = res.insertId;
  await db.pool.query('DELETE FROM push_subscriptions WHERE user_id = ?', [userId]);
  t.after(async () => {
    transport.setMock(null);
    await db.pool.query('DELETE FROM notifications WHERE user_id = ?', [userId]);
    await db.pool.query('DELETE FROM push_subscriptions WHERE user_id = ?', [userId]);
  });

  // Without a device, no push row is queued at all.
  const quiet = await notifications.createNotification(db.pool, { userId, kind: 'payment_due', title: 'تذكير', body: 'نص', urgent: true });
  const [[none]] = await db.pool.query("SELECT COUNT(*) AS n FROM delivery_log WHERE notification_id = ? AND channel = 'push'", [quiet]);
  assert.equal(Number(none.n), 0);

  const b = browser();
  await webPush.subscribe(db.pool, userId, { endpoint: 'https://fcm.googleapis.com/fcm/send/test-a', p256dh: b.p256dh, auth: b.auth }, 'Android Chrome/120');
  await webPush.subscribe(db.pool, userId, { endpoint: 'https://fcm.googleapis.com/fcm/send/test-b', p256dh: b.p256dh, auth: b.auth }, 'iPhone Safari/604');
  assert.equal(await webPush.deviceCount(db.pool, userId), 2);

  const seen = [];
  transport.setMock(async (url, { headers, body }) => {
    seen.push({ url, headers, text: b.decrypt(body) });
    return { status: url.endsWith('test-b') ? 410 : 201, body: '' };
  });
  const id = await notifications.createNotification(db.pool, { userId, kind: 'payment_due', title: 'تذكير بالدفعة', body: 'دفعة شقة 4', link: '/tenant', urgent: true });
  const [[row]] = await db.pool.query("SELECT id FROM delivery_log WHERE notification_id = ? AND channel = 'push'", [id]);
  assert.ok(row, 'a push row is queued for a person with a device');
  await delivery.deliverPending({ pool: db.pool, now: new Date(Date.now() + 1000) });
  const [[after]] = await db.pool.query('SELECT status FROM delivery_log WHERE id = ?', [row.id]);
  assert.equal(after.status, 'sent');
  assert.equal(seen.length, 2);
  assert.match(seen[0].headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  assert.equal(seen[0].headers['Content-Encoding'], 'aes128gcm');
  assert.deepEqual(JSON.parse(seen[0].text), { title: 'تذكير بالدفعة', body: 'دفعة شقة 4', link: '/tenant' });
  assert.equal(await webPush.deviceCount(db.pool, userId), 1, 'the device the service no longer knows (410) is removed');
});

test('routes: key, subscribe and test need a session; bad subscriptions are refused', { skip }, async () => {
  assert.equal((await http.request('/push/key')).status, 302);
  assert.equal((await http.request('/app')).location, '/login');
  await db.pool.query("INSERT INTO users (phone, role, is_active) VALUES (?, 'tenant', 1) ON DUPLICATE KEY UPDATE role = 'tenant'", [phone(2)]);
  const { cookie } = await http.login(phone(2));
  const key = await http.request('/push/key', { cookie });
  assert.equal(key.status, 200);
  assert.match(JSON.parse(key.text).key, /^[\w-]{87}$/);
  const bad = await http.request('/push/subscribe', { method: 'POST', cookie, form: { endpoint: 'https://evil.example/x' } });
  assert.equal(bad.status, 422);
  assert.equal((await http.request('/manifest.webmanifest')).status, 200);
  assert.equal((await http.request('/sw.js')).status, 200);
});

test.after(async () => {
  if (http) http.stop();
  if (db) {
    await db.pool.query('DELETE FROM users WHERE phone IN (?, ?)', [phone(1), phone(2)]);
    await db.pool.end();
  }
});
