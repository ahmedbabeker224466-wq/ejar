'use strict';

// Push notifications to the person's phone or computer (Nov 2026, owner's
// request): the Web Push protocol with built-in crypto only, no library.
//   - VAPID (RFC 8292): an ES256 JWT signed with the platform key pair, made
//     once and kept in settings (the private key sealed with SECRET_BOX_KEY).
//   - Payload encryption (RFC 8291, aes128gcm): ECDH with a fresh key per
//     message, HKDF, AES-128-GCM.
// A device is a push_subscriptions row of one user (never an office row).
// Endpoints are accepted only from the known push services, so the server
// never posts to an address a visitor chose. The payload holds the
// notification title, text and in-app link only.

const crypto = require('crypto');
const secretBox = require('./secretBox');
const transport = require('./channels/transport');
const logger = require('../utils/logger');

const PUBLIC_KEY = 'push.vapid_public';
const PRIVATE_KEY = 'push.vapid_private_sealed';
const MAX_DEVICES = 10;
const TTL_SECONDS = 24 * 60 * 60;
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /(^|\.)push\.apple\.com$/,
  /(^|\.)notify\.windows\.com$/,
];

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (text) => Buffer.from(String(text).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

let cached = null; // { publicKey (b64url raw point), privateKey (KeyObject) }

/** The platform key pair, made once. Returns { publicKey, privateKey }. */
async function vapidKeys(pool) {
  if (cached) return cached;
  const [rows] = await pool.query('SELECT setting_key, setting_value FROM settings WHERE setting_key IN (?, ?)', [PUBLIC_KEY, PRIVATE_KEY]);
  const found = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
  if (!found[PUBLIC_KEY] || !found[PRIVATE_KEY]) {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = pair.privateKey.export({ format: 'jwk' });
    const raw = Buffer.concat([Buffer.from([4]), fromB64url(jwk.x), fromB64url(jwk.y)]);
    // INSERT IGNORE: when two processes race, the first pair stays and both read it back.
    await pool.query('INSERT IGNORE INTO settings (setting_key, setting_value, is_secret) VALUES (?, ?, 0)', [PUBLIC_KEY, b64url(raw)]);
    await pool.query('INSERT IGNORE INTO settings (setting_key, setting_value, is_secret) VALUES (?, ?, 1)', [PRIVATE_KEY, secretBox.seal(JSON.stringify(jwk)).toString('base64')]);
    return vapidKeys(pool);
  }
  let jwk;
  try {
    jwk = JSON.parse(secretBox.open(Buffer.from(found[PRIVATE_KEY], 'base64')));
  } catch (err) {
    // SECRET_BOX_KEY changed: a new pair is made, and devices bound to the old one must subscribe again.
    logger.error(`Push key unreadable (${err.code || 'decrypt_failed'}); making a new pair`);
    await pool.query('DELETE FROM settings WHERE setting_key IN (?, ?)', [PUBLIC_KEY, PRIVATE_KEY]);
    await pool.query('DELETE FROM push_subscriptions');
    return vapidKeys(pool);
  }
  cached = { publicKey: found[PUBLIC_KEY], privateKey: crypto.createPrivateKey({ key: jwk, format: 'jwk' }) };
  return cached;
}

/** For tests: forget the key pair read from the database. */
function resetCache() {
  cached = null;
}

/** The ES256 JWT for one push service origin, valid 12 hours. */
function vapidJwt(privateKey, audience, subject, now = new Date()) {
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(JSON.stringify({ aud: audience, exp: Math.floor(now.getTime() / 1000) + 12 * 3600, sub: subject }));
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${b64url(signature)}`;
}

/** RFC 8291 aes128gcm: one record holding the whole payload. */
function encrypt(plaintext, p256dhB64, authB64) {
  const clientPublic = fromB64url(p256dhB64);
  const authSecret = fromB64url(authB64);
  if (clientPublic.length !== 65 || authSecret.length !== 16) throw new Error('bad_subscription_keys');
  const ecdh = crypto.createECDH('prime256v1');
  const serverPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(clientPublic);
  const salt = crypto.randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), clientPublic, serverPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(serverPublic.length, 20);
  return Buffer.concat([header, serverPublic, body]);
}

/** Only the known push services, over https. */
function validEndpoint(endpoint) {
  try {
    const url = new URL(String(endpoint));
    return url.protocol === 'https:' && !url.port && PUSH_HOSTS.some((re) => re.test(url.hostname)) && String(endpoint).length <= 1000;
  } catch {
    return false;
  }
}

/** Checks a subscription from the browser: { ok, sub } or { ok: false }. */
function checkSubscription(body = {}) {
  const endpoint = String(body.endpoint || '');
  const keys = body.keys || {};
  const p256dh = String(keys.p256dh || '');
  const auth = String(keys.auth || '');
  if (!validEndpoint(endpoint)) return { ok: false };
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{20,30}$/.test(auth)) return { ok: false };
  if (fromB64url(p256dh).length !== 65 || fromB64url(auth).length !== 16) return { ok: false };
  return { ok: true, sub: { endpoint, p256dh, auth } };
}

const endpointHash = (endpoint) => crypto.createHash('sha256').update(endpoint).digest('hex');

/** Saves this device for the user (at most MAX_DEVICES, the oldest goes). */
async function subscribe(pool, userId, sub, userAgent = '') {
  const device = deviceLabel(userAgent);
  await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint_hash, endpoint, p256dh, auth, device)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), p256dh = VALUES(p256dh), auth = VALUES(auth), device = VALUES(device), failures = 0`,
    [userId, endpointHash(sub.endpoint), sub.endpoint, sub.p256dh, sub.auth, device],
  );
  const [rows] = await pool.query('SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY id DESC', [userId]);
  const extra = rows.slice(MAX_DEVICES).map((r) => r.id);
  if (extra.length) await pool.query('DELETE FROM push_subscriptions WHERE user_id = ? AND id IN (?)', [userId, extra]);
}

async function unsubscribe(pool, userId, endpoint) {
  await pool.query('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint_hash = ?', [userId, endpointHash(String(endpoint || ''))]);
}

async function deviceCount(pool, userId) {
  const [[row]] = await pool.query('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', [userId]);
  return Number(row.n);
}

/** A short "iPhone · Safari" style label from the browser, never the full string. */
function deviceLabel(ua) {
  const text = String(ua || '');
  const os = /iPhone|iPad/.test(text) ? 'iPhone' : /Android/.test(text) ? 'Android' : /Mac OS X/.test(text) ? 'Mac' : /Windows/.test(text) ? 'Windows' : 'جهاز';
  const browser = /Edg\//.test(text) ? 'Edge' : /Firefox\//.test(text) ? 'Firefox' : /Chrome\//.test(text) ? 'Chrome' : /Safari\//.test(text) ? 'Safari' : '';
  return [os, browser].filter(Boolean).join(' · ').slice(0, 40);
}

function subjectFor() {
  const base = String(process.env.APP_URL || '').trim();
  return /^https:\/\//.test(base) ? base.replace(/\/+$/, '') : 'mailto:support@mi3aad.com';
}

/**
 * Sends one message to every device of the user. Returns { ok } when at least
 * one device took it, { ok: false, error, skip } without devices, or a
 * retryable error. Devices the push service no longer knows are removed.
 */
async function sendToUser(pool, userId, { title, body, link = '/notifications', urgent = false }) {
  const [devices] = await pool.query('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?', [userId]);
  if (!devices.length) return { ok: false, error: 'no_device', skip: true };
  const keys = await vapidKeys(pool);
  const payload = JSON.stringify({ title: String(title).slice(0, 120), body: String(body).slice(0, 600), link: /^\/(?!\/)/.test(link || '') ? link : '/notifications' });
  let delivered = 0;
  let retryable = false;
  for (const device of devices) {
    if (!validEndpoint(device.endpoint)) {
      await pool.query('DELETE FROM push_subscriptions WHERE id = ?', [device.id]);
      continue;
    }
    let res;
    try {
      const origin = new URL(device.endpoint).origin;
      res = await transport.postBytes(device.endpoint, encrypt(payload, device.p256dh, device.auth), {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          TTL: String(TTL_SECONDS),
          Urgency: urgent ? 'high' : 'normal',
          Authorization: `vapid t=${vapidJwt(keys.privateKey, origin, subjectFor())}, k=${keys.publicKey}`,
        },
      });
    } catch (err) {
      logger.error(`Push to device ${device.id} failed: ${err.code || err.message}`);
      res = { error: 'encrypt_failed' };
    }
    if (res.status >= 200 && res.status < 300) {
      delivered += 1;
      await pool.query('UPDATE push_subscriptions SET failures = 0, last_ok_at = UTC_TIMESTAMP() WHERE id = ?', [device.id]);
    } else if (res.status === 404 || res.status === 410) {
      await pool.query('DELETE FROM push_subscriptions WHERE id = ?', [device.id]); // the person removed the app or the permission
    } else {
      retryable = retryable || !res.status || res.status === 429 || res.status >= 500;
      await pool.query('UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?', [device.id]);
    }
  }
  if (delivered) return { ok: true };
  return retryable ? { ok: false, error: 'push_unavailable', retryable: true } : { ok: false, error: 'no_device', skip: true };
}

module.exports = {
  MAX_DEVICES,
  vapidKeys,
  resetCache,
  vapidJwt,
  encrypt,
  validEndpoint,
  checkSubscription,
  subscribe,
  unsubscribe,
  deviceCount,
  deviceLabel,
  sendToUser,
  b64url,
  fromB64url,
};
