'use strict';

// The office's saved card for automatic renewal (Nov 2026, owner's request).
//
// - Moyasar keeps the card. We keep only its token, sealed with SECRET_BOX_KEY
//   and bound to the office id (office_secrets 'billing.card_token'), plus the
//   brand and the last 4 digits for display (office_settings 'billing.card').
//   The card number, holder name and expiry are never stored or logged.
// - Automatic renewal is a separate switch (office_settings 'billing.auto_renew'),
//   on when a card is saved during a payment, and the owner can turn it off or
//   remove the card at any time.
// - Renewal attempts per period live in office_settings 'billing.renew_state'.

const secretBox = require('./secretBox');
const { scopeToOffice } = require('./scopeToOffice');

const TOKEN_KEY = 'billing.card_token';
const CARD_KEY = 'billing.card';
const AUTO_KEY = 'billing.auto_renew';
const STATE_KEY = 'billing.renew_state';

const BRAND_LABELS = Object.freeze({ mada: 'مدى', visa: 'فيزا', mastercard: 'ماستركارد', amex: 'أمريكان إكسبريس', unionpay: 'يونيون باي' });

const aad = (officeId) => Buffer.from(`card:${Number(officeId)}`);

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

async function setSetting(db, officeId, key, value) {
  await db.query(
    `INSERT INTO office_settings (office_id, setting_key, setting_value) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [officeId, key, value],
  );
}

/**
 * Stores the card after a confirmed card payment (call inside the settle
 * transaction). Replaces an earlier card and turns automatic renewal on.
 */
async function save(conn, { officeId, token, brand, last4, now = new Date() }) {
  const sealed = secretBox.sealBytes(Buffer.from(String(token), 'utf8'), aad(officeId));
  const safeLast4 = /^\d{4}$/.test(String(last4 || '')) ? String(last4) : null;
  await conn.query(
    `INSERT INTO office_secrets (office_id, secret_key, secret_value, last4) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE secret_value = VALUES(secret_value), last4 = VALUES(last4)`,
    [officeId, TOKEN_KEY, sealed, safeLast4],
  );
  await setSetting(conn, officeId, CARD_KEY, JSON.stringify({ brand: brand || null, last4: safeLast4, saved_at: now.toISOString() }));
  await setSetting(conn, officeId, AUTO_KEY, '1');
  await conn.query('DELETE FROM office_settings WHERE office_id = ? AND setting_key = ?', [officeId, STATE_KEY]);
}

/** What the billing page shows: { card: { brand, brandLabel, last4, savedAt } | null, autoRenew }. Never the token. */
async function summary(pool, officeId) {
  const scoped = scopeToOffice(pool, officeId);
  const rows = await scoped.query(
    'SELECT setting_key, setting_value FROM office_settings WHERE office_id = :office_id AND setting_key IN (?, ?)',
    [CARD_KEY, AUTO_KEY],
  );
  const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
  const [secret] = await scoped.query('SELECT 1 AS present FROM office_secrets WHERE office_id = :office_id AND secret_key = ?', [TOKEN_KEY]);
  const info = secret ? parseJson(map[CARD_KEY]) : null;
  const card = info ? { brand: info.brand, brandLabel: BRAND_LABELS[info.brand] || 'بطاقة', last4: info.last4, savedAt: info.saved_at } : null;
  return { card, autoRenew: Boolean(card) && map[AUTO_KEY] === '1' };
}

/** The token for a charge (server side only), or null. */
async function tokenFor(pool, officeId) {
  const scoped = scopeToOffice(pool, officeId);
  const [row] = await scoped.query('SELECT secret_value FROM office_secrets WHERE office_id = :office_id AND secret_key = ?', [TOKEN_KEY]);
  if (!row) return null;
  try {
    return secretBox.openBytes(row.secret_value, aad(officeId)).toString('utf8');
  } catch {
    return null;
  }
}

/** Turns automatic renewal on or off (only meaningful with a saved card). Returns the new value. */
async function setAutoRenew(pool, officeId, on) {
  const { card } = await summary(pool, officeId);
  if (!card && on) return false;
  await setSetting(pool, officeId, AUTO_KEY, on ? '1' : '0');
  if (on) await pool.query('DELETE FROM office_settings WHERE office_id = ? AND setting_key = ?', [officeId, STATE_KEY]);
  return Boolean(on);
}

/** Removes the card (and switches renewal off). Returns the token so the caller can delete it at Moyasar. */
async function remove(pool, officeId) {
  const token = await tokenFor(pool, officeId);
  await pool.query('DELETE FROM office_secrets WHERE office_id = ? AND secret_key = ?', [officeId, TOKEN_KEY]);
  await pool.query('DELETE FROM office_settings WHERE office_id = ? AND setting_key IN (?, ?, ?)', [officeId, CARD_KEY, AUTO_KEY, STATE_KEY]);
  return token;
}

async function renewState(pool, officeId) {
  const scoped = scopeToOffice(pool, officeId);
  const [row] = await scoped.query('SELECT setting_value FROM office_settings WHERE office_id = :office_id AND setting_key = ?', [STATE_KEY]);
  return row ? parseJson(row.setting_value) : null;
}

async function setRenewState(pool, officeId, state) {
  await setSetting(pool, officeId, STATE_KEY, JSON.stringify(state));
}

module.exports = {
  TOKEN_KEY, CARD_KEY, AUTO_KEY, STATE_KEY, BRAND_LABELS,
  save, summary, tokenFor, setAutoRenew, remove, renewState, setRenewState,
};
