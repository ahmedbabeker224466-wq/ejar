'use strict';

// Automatic renewal from a saved card, with Moyasar mocked (never the real API):
// the card is saved only when the owner ticks it, the token is sealed and never
// shown, the daily job charges from one day before the last day, settles through
// the usual path (fetch again, invoice, new period), retries at most 3 times,
// tells the owner, and the owner can switch it off or remove the card.
// Pure parts run always; database parts only with TEST_DB_NAME.

require('dotenv').config({ quiet: true });
if (process.env.TEST_DB_NAME) process.env.DB_NAME = process.env.TEST_DB_NAME;

const test = require('node:test');
const assert = require('node:assert/strict');
const autoRenew = require('../services/autoRenew');
const moyasar = require('../services/moyasar');

const TEST_DB = process.env.TEST_DB_NAME;
const skip = TEST_DB ? false : 'set TEST_DB_NAME to run database tests';

// Every phone this file signs in with: 9665000037NN.
const phone = (n) => `9665000037${String(n).padStart(2, '0')}`;
const PHONES = Array.from({ length: 40 }, (_, i) => phone(i));
const KEYS = { MOYASAR_SECRET_KEY: 'sk_test_autorenew0001', MOYASAR_PUBLISHABLE_KEY: 'pk_test_autorenew0001', MOYASAR_WEBHOOK_SECRET: 'whsec_ar_0001' };
const ENV = { ...KEYS, APP_URL: 'https://aqdi.example' };
const TOKEN = 'token_ArTestTokenValue0001abcdef';

// ------------------------------------------------------------ pure

test('shouldAttempt: from one day before the last day, then after 1 and 3 days, at most 3 times', () => {
  const end = new Date('2026-12-10T21:00:00Z'); // exclusive end: the last day is Dec 10 (Riyadh)
  const at = (s) => new Date(s);
  assert.equal(autoRenew.shouldAttempt({ endsAt: end, state: null, now: at('2026-12-08T06:00:00Z') }), false, 'too early');
  assert.equal(autoRenew.shouldAttempt({ endsAt: end, state: null, now: at('2026-12-09T03:00:00Z') }), true, 'one day before the last day');
  const s1 = autoRenew.afterFailure({ endsAt: end, state: null, now: at('2026-12-09T03:00:00Z') });
  assert.equal(s1.attempts, 1);
  assert.equal(autoRenew.shouldAttempt({ endsAt: end, state: s1, now: at('2026-12-09T20:00:00Z') }), false, 'waits a day');
  assert.equal(autoRenew.shouldAttempt({ endsAt: end, state: s1, now: at('2026-12-10T03:00:00Z') }), true);
  const s2 = autoRenew.afterFailure({ endsAt: end, state: s1, now: at('2026-12-10T03:00:00Z') });
  assert.equal(s2.attempts, 2);
  assert.equal(autoRenew.shouldAttempt({ endsAt: end, state: s2, now: at('2026-12-12T03:00:00Z') }), false, 'waits 3 days');
  assert.equal(autoRenew.shouldAttempt({ endsAt: end, state: s2, now: at('2026-12-13T03:00:00Z') }), true);
  const s3 = autoRenew.afterFailure({ endsAt: end, state: s2, now: at('2026-12-13T03:00:00Z') });
  assert.equal(s3.attempts, 3);
  assert.equal(s3.next_at, null);
  assert.equal(autoRenew.shouldAttempt({ endsAt: end, state: s3, now: at('2026-12-20T03:00:00Z') }), false, 'no fourth attempt');
  const next = new Date('2027-01-10T21:00:00Z');
  assert.equal(autoRenew.shouldAttempt({ endsAt: next, state: s3, now: at('2027-01-09T03:00:00Z') }), true, 'a new period starts fresh');
});

test('Moyasar: the payment keeps only token, brand and last 4; the form saves the card only when asked', () => {
  const p = moyasar.shapePayment({
    id: 'p1', status: 'paid', amount: 100, currency: 'sar', metadata: { order_id: '7' },
    source: { type: 'creditcard', company: 'mada', name: 'CARD HOLDER', number: '440647XXXXXX1234', token: TOKEN },
  });
  assert.deepEqual(p, { id: 'p1', status: 'paid', amount: 100, currency: 'SAR', orderId: '7', last4: '1234', token: TOKEN, brand: 'mada' });
  assert.equal(JSON.stringify(p).includes('CARD HOLDER'), false);
  assert.equal(moyasar.shapePayment({ id: 'p', status: 'paid', source: { token: 'not a token', company: 'evil' } }).token, null);
  const order = { id: 5, totalHalalas: 11489, currency: 'SAR' };
  const plain = moyasar.formConfig({ order, description: 'x', callbackUrl: 'https://a/cb', env: KEYS });
  assert.equal(plain.credit_card, undefined);
  assert.deepEqual(plain.supported_networks, ['mada', 'visa', 'mastercard']);
  const saving = moyasar.formConfig({ order: { ...order, autoRenew: true }, description: 'x', callbackUrl: 'https://a/cb', env: KEYS });
  assert.deepEqual(saving.credit_card, { save_card: true });
});

// ------------------------------------------------------------ database

let db;
let http;
let fx;
let mod;
let plan;
const saved = {};
const payments = new Map(); // id -> body
const charges = []; // what the job sent
let chargeReply = 'paid';
let deleted = [];
let seq = 0;

test.before(async () => {
  if (!TEST_DB) return;
  for (const k of ['NODE_ENV', 'JWT_SECRET', 'APP_URL', 'SECRET_BOX_KEY', ...Object.keys(KEYS)]) saved[k] = process.env[k];
  if (!/^[0-9a-f]{64}$/i.test(process.env.SECRET_BOX_KEY || '')) process.env.SECRET_BOX_KEY = 'ab'.repeat(32);
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-that-is-long-enough-000000';
  process.env.NODE_ENV = 'test';
  Object.assign(process.env, ENV);
  db = require('../config/db');
  await db.ensureSchema();
  await cleanup();
  await db.pool.query("INSERT IGNORE INTO plans (code, name_ar, price_monthly, price_yearly, sort_order) VALUES ('trial', 'تجربة', 0, 0, 1)");
  await db.pool.query(
    `INSERT INTO plans (code, name_ar, price_monthly, price_yearly, features, is_public, is_active, sort_order)
     VALUES ('ar_basic', 'تجديد أساسية', 99.90, 999, '{}', 1, 1, 301)
     ON DUPLICATE KEY UPDATE price_monthly = 99.90, price_yearly = 999, is_public = 1, is_active = 1`,
  );
  [[plan]] = await db.pool.query("SELECT * FROM plans WHERE code = 'ar_basic'");
  mod = {
    orders: require('../services/orders'),
    savedCard: require('../services/savedCard'),
    subs: require('../services/subscriptions'),
  };
  moyasar.setTransport(async ({ method, url, body }) => {
    if (method === 'DELETE') {
      deleted.push(decodeURIComponent(url.split('/').pop()));
      return { status: 204, body: '' };
    }
    if (method === 'POST') {
      const req = JSON.parse(body);
      charges.push(req);
      const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
      const pay = {
        id, status: chargeReply, amount: req.amount, currency: req.currency, metadata: req.metadata,
        source: { type: 'token', company: 'mada', number: '440647XXXXXX4321' },
      };
      payments.set(id, pay);
      return chargeReply === 'declined' ? { status: 400, body: JSON.stringify({ type: 'invalid_request_error' }) } : { status: 201, body: JSON.stringify(pay) };
    }
    const id = decodeURIComponent(url.split('/').pop());
    return payments.has(id) ? { status: 200, body: JSON.stringify(payments.get(id)) } : { status: 404, body: '{}' };
  });
  const { createOfficeHttp } = require('./helpers/officeHttp');
  const { createFixtures } = require('./helpers/fixtures');
  http = createOfficeHttp(db);
  await http.start();
  fx = createFixtures({ db, http, phone, planCode: 'trial' });
});

async function cleanup() {
  const marks = PHONES.map(() => '?').join(',');
  await db.pool.query(`DELETE FROM offices WHERE owner_id IN (SELECT id FROM users WHERE phone IN (${marks}))`, PHONES);
  await db.pool.query(`DELETE FROM users WHERE phone IN (${marks})`, PHONES);
  await db.pool.query("DELETE FROM plans WHERE code LIKE 'ar\\_%'");
}

test.after(async () => {
  moyasar.setTransport(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (http) http.stop();
  if (db) {
    await cleanup();
    await db.pool.end();
  }
});

const one = async (sql, params = []) => (await db.pool.query(sql, params))[0][0];

/** Pays a first order by card (optionally saving the card) through the callback path. */
async function payFirst(office, { autoRenew }) {
  const res = await http.request('/office/billing/orders', {
    method: 'POST', cookie: office.cookie,
    form: { plan: String(plan.id), interval: 'monthly', method: 'moyasar', promo: '', ...(autoRenew ? { auto_renew: '1' } : {}) },
  });
  assert.equal(res.status, 302, res.text.slice(0, 300));
  const orderId = Number(/orders\/(\d+)\//.exec(res.location)[1]);
  const order = await mod.orders.getAny(db.pool, orderId);
  assert.equal(order.autoRenew, Boolean(autoRenew));
  const id = `11111111-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  payments.set(id, {
    id, status: 'paid', amount: order.totalHalalas, currency: 'SAR', metadata: { order_id: String(order.id) },
    source: { type: 'creditcard', company: 'mada', name: 'CARD HOLDER', number: '440647XXXXXX4321', token: TOKEN },
  });
  const cb = await http.request(`/office/billing/moyasar/callback?id=${id}`, { cookie: office.cookie });
  assert.match(String(cb.location), /notice=paid/, cb.status + ' ' + cb.text.slice(0, 300));
  return order;
}

test('the card is saved only when ticked; the token is sealed and never shown', { skip }, async () => {
  const a = await fx.office(1, 'تجربة-تجديد-1', { landlords: 0, units: 0 });
  await payFirst(a, { autoRenew: false });
  assert.equal((await mod.savedCard.summary(db.pool, a.office.id)).card, null);

  const b = await fx.office(2, 'تجربة-تجديد-2', { landlords: 0, units: 0 });
  await payFirst(b, { autoRenew: true });
  const sum = await mod.savedCard.summary(db.pool, b.office.id);
  assert.deepEqual([sum.autoRenew, sum.card.brand, sum.card.last4], [true, 'mada', '4321']);
  const secret = await one('SELECT secret_value FROM office_secrets WHERE office_id = ?', [b.office.id]);
  assert.equal(Buffer.from(secret.secret_value).toString('latin1').includes('token_'), false, 'stored sealed');
  assert.equal(await mod.savedCard.tokenFor(db.pool, b.office.id), TOKEN);
  assert.equal(await mod.savedCard.tokenFor(db.pool, a.office.id), null, 'bound to its office');
  const page = await http.request('/office/billing', { cookie: b.cookie });
  assert.match(page.text, /التجديد التلقائي/);
  assert.match(page.text, /•••• 4321/);
  assert.equal(page.text.includes(TOKEN), false);
  const audit = await one("SELECT after_json FROM audit_logs WHERE office_id = ? AND action = 'billing.paid' ORDER BY id DESC LIMIT 1", [b.office.id]);
  assert.equal(String(audit.after_json).includes('token_'), false);
});

test('the daily job renews from one day before the last day, through the usual settle', { skip }, async () => {
  const o = await fx.office(3, 'تجربة-تجديد-3', { landlords: 0, units: 0 });
  await payFirst(o, { autoRenew: true });
  const before = await one('SELECT subscription_ends_at FROM offices WHERE id = ?', [o.office.id]);
  const end = new Date(before.subscription_ends_at);
  const early = new Date(end.getTime() - 5 * 86400000);
  chargeReply = 'paid';
  charges.length = 0;
  assert.equal(await autoRenew.runDaily({ pool: db.pool, now: early, env: ENV, officeId: o.office.id }), 0, 'not yet');
  const dayBefore = new Date(end.getTime() - 30 * 3600000);
  assert.equal(await autoRenew.runDaily({ pool: db.pool, now: dayBefore, env: ENV, officeId: o.office.id }), 1);
  assert.equal(charges.length, 1);
  assert.deepEqual(charges[0].source, { type: 'token', token: TOKEN });
  assert.equal(charges[0].amount, 11489, '99.90 + 15% VAT');
  const order = await one("SELECT * FROM orders WHERE office_id = ? AND origin = 'auto_renew' ORDER BY id DESC LIMIT 1", [o.office.id]);
  assert.equal(order.status, 'paid');
  assert.ok(order.invoice_id);
  const after = await one('SELECT subscription_ends_at FROM offices WHERE id = ?', [o.office.id]);
  assert.ok(new Date(after.subscription_ends_at) > end, 'the new period starts where the old one ends');
  assert.equal(await autoRenew.runDaily({ pool: db.pool, now: dayBefore, env: ENV, officeId: o.office.id }), 0, 'no second charge');
});

test('failures: retried after 1 and 3 days, owner told each time, then it stops', { skip }, async () => {
  const o = await fx.office(4, 'تجربة-تجديد-4', { landlords: 0, units: 0 });
  await payFirst(o, { autoRenew: true });
  const end = new Date((await one('SELECT subscription_ends_at FROM offices WHERE id = ?', [o.office.id])).subscription_ends_at);
  chargeReply = 'declined';
  const t1 = new Date(end.getTime() - 30 * 3600000);
  assert.equal(await autoRenew.runDaily({ pool: db.pool, now: t1, env: ENV, officeId: o.office.id }), 1);
  assert.equal(await autoRenew.runDaily({ pool: db.pool, now: new Date(t1.getTime() + 3600000), env: ENV, officeId: o.office.id }), 0, 'waits');
  const t2 = new Date(t1.getTime() + 86400000);
  chargeReply = 'failed';
  assert.equal(await autoRenew.runDaily({ pool: db.pool, now: t2, env: ENV, officeId: o.office.id }), 1);
  const t3 = new Date(t2.getTime() + 3 * 86400000);
  assert.equal(await autoRenew.runDaily({ pool: db.pool, now: t3, env: ENV, officeId: o.office.id }), 1);
  assert.equal(await autoRenew.runDaily({ pool: db.pool, now: new Date(t3.getTime() + 5 * 86400000), env: ENV, officeId: o.office.id }), 0, 'stops after 3');
  const failed = await one("SELECT COUNT(*) AS n FROM orders WHERE office_id = ? AND origin = 'auto_renew' AND status = 'failed'", [o.office.id]);
  assert.equal(Number(failed.n), 3);
  const notes = await one("SELECT COUNT(*) AS n FROM notifications WHERE office_id = ? AND kind = 'sub_renew_failed'", [o.office.id]);
  assert.equal(Number(notes.n), 3);
  const last = await one("SELECT body FROM notifications WHERE office_id = ? AND kind = 'sub_renew_failed' ORDER BY id DESC LIMIT 1", [o.office.id]);
  assert.match(last.body, /لن نعيد المحاولة/);
  assert.equal(last.body.includes('4321'), false);
});

test('the owner turns renewal off and on and removes the card; nothing is charged then', { skip }, async () => {
  const o = await fx.office(5, 'تجربة-تجديد-5', { landlords: 0, units: 0 });
  await payFirst(o, { autoRenew: true });
  const off = await http.request('/office/billing/auto-renew', { method: 'POST', cookie: o.cookie, form: { on: '0' } });
  assert.match(off.location, /notice=auto_off/);
  assert.equal((await mod.savedCard.summary(db.pool, o.office.id)).autoRenew, false);
  const end = new Date((await one('SELECT subscription_ends_at FROM offices WHERE id = ?', [o.office.id])).subscription_ends_at);
  charges.length = 0;
  assert.equal(await autoRenew.runDaily({ pool: db.pool, now: new Date(end.getTime() - 30 * 3600000), env: ENV, officeId: o.office.id }), 0);
  assert.equal(charges.length, 0);
  const on = await http.request('/office/billing/auto-renew', { method: 'POST', cookie: o.cookie, form: { on: '1' } });
  assert.match(on.location, /notice=auto_on/);
  deleted = [];
  const del = await http.request('/office/billing/card/delete', { method: 'POST', cookie: o.cookie, form: {} });
  assert.match(del.location, /notice=card_removed/);
  assert.deepEqual(deleted, [TOKEN], 'deleted at Moyasar too');
  const sum = await mod.savedCard.summary(db.pool, o.office.id);
  assert.deepEqual([sum.card, sum.autoRenew], [null, false]);
  assert.equal(await one('SELECT * FROM office_secrets WHERE office_id = ?', [o.office.id]), undefined);
  // Turning it on without a card does nothing.
  await http.request('/office/billing/auto-renew', { method: 'POST', cookie: o.cookie, form: { on: '1' } });
  assert.equal((await mod.savedCard.summary(db.pool, o.office.id)).autoRenew, false);
});
