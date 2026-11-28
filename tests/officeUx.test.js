'use strict';

// Office panel redesign (Nov 2026): the top-bar search (own office only), bulk
// actions on units and landlords, the home money panel and the slimmer menu.
// Pure parts always; database parts only with TEST_DB_NAME.

require('dotenv').config({ quiet: true });
if (process.env.TEST_DB_NAME) process.env.DB_NAME = process.env.TEST_DB_NAME;

const test = require('node:test');
const assert = require('node:assert/strict');
const officeSearch = require('../services/officeSearch');
const dashboard = require('../services/officeDashboard');

const TEST_DB = process.env.TEST_DB_NAME;
const skip = TEST_DB ? false : 'set TEST_DB_NAME to run database tests';

// Every phone this file signs in with: 9665000038NN.
const phone = (n) => `9665000038${String(n).padStart(2, '0')}`;
const PHONES = Array.from({ length: 20 }, (_, i) => phone(i));

test('search text is trimmed, capped and needs 2 characters', () => {
  assert.equal(officeSearch.cleanQuery('  شقة   3 '), 'شقة 3');
  assert.equal(officeSearch.cleanQuery('a'), '');
  assert.equal(officeSearch.cleanQuery('x'.repeat(90)).length, 60);
});

test('home money: the last 6 months and bar heights', () => {
  assert.deepEqual(dashboard.lastMonths('2026-02-15'), ['2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02']);
  const bars = dashboard.barHeights([{ expected: 200, collected: 100 }, { expected: 0, collected: 0 }]);
  assert.deepEqual(bars.map((b) => [b.expectedPct, b.collectedPct]), [[100, 50], [0, 0]]);
});

let db;
let http;
let fx;

test.before(async () => {
  if (!TEST_DB) return;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-that-is-long-enough-000000';
  db = require('../config/db');
  await db.ensureSchema();
  await cleanup();
  await db.pool.query("INSERT IGNORE INTO plans (code, name_ar, price_monthly, price_yearly, sort_order) VALUES ('trial', 'تجربة', 0, 0, 1)");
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
}

test.after(async () => {
  if (http) http.stop();
  if (db) {
    await cleanup();
    await db.pool.end();
  }
});

test('search finds this office\'s units and landlords only', { skip }, async () => {
  const a = await fx.office(1, 'تجربة-بحث-أ', { units: 2 });
  const b = await fx.office(2, 'تجربة-بحث-ب', { units: 2 });
  const res = await http.request(`/office/search?q=${encodeURIComponent('شقة 1-')}`, { cookie: a.cookie });
  assert.equal(res.status, 200);
  for (const id of a.units) assert.match(res.text, new RegExp(`/office/units/${id}"`));
  for (const id of b.units) assert.doesNotMatch(res.text, new RegExp(`/office/units/${id}"`));
  const byLandlord = await http.request(`/office/search?q=${encodeURIComponent('تجربة-بحث-ب')}`, { cookie: a.cookie });
  assert.doesNotMatch(byLandlord.text, new RegExp(`/office/landlords/${b.landlordId}"`));
  assert.match(byLandlord.text, /لا توجد نتائج/);
  const short = await http.request('/office/search?q=a', { cookie: a.cookie });
  assert.match(short.text, /اكتب حرفين على الأقل/);
});

test('bulk unit status: vacant <-> maintenance, rented and other offices untouched', { skip }, async () => {
  const a = await fx.office(3, 'تجربة-جماعي-أ', { units: 3 });
  const b = await fx.office(4, 'تجربة-جماعي-ب', { units: 1 });
  await db.pool.query("UPDATE units SET status = 'rented' WHERE id = ?", [a.units[2]]);
  const res = await http.request('/office/units/bulk-status', {
    method: 'POST', cookie: a.cookie, form: { status: 'maintenance', ids: [String(a.units[0]), String(a.units[1]), String(a.units[2]), String(b.units[0])] },
  });
  assert.match(res.location, /changed=2&skipped=2/);
  const [rows] = await db.pool.query('SELECT id, status FROM units WHERE id IN (?)', [[...a.units, b.units[0]]]);
  const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
  assert.deepEqual([status[a.units[0]], status[a.units[1]], status[a.units[2]], status[b.units[0]]], ['maintenance', 'maintenance', 'rented', 'vacant']);
});

test('bulk landlords: deactivate and activate own landlords only', { skip }, async () => {
  const a = await fx.office(5, 'تجربة-ملاك-أ', { landlords: 2, units: 0 });
  const b = await fx.office(6, 'تجربة-ملاك-ب', { landlords: 1, units: 0 });
  const off = await http.request('/office/landlords/bulk', {
    method: 'POST', cookie: a.cookie, form: { action: 'deactivate', ids: [...a.landlordIds.map(String), String(b.landlordId)] },
  });
  assert.match(off.location, /changed=2/);
  const [[other]] = await db.pool.query('SELECT is_active FROM landlords WHERE id = ?', [b.landlordId]);
  assert.equal(Number(other.is_active), 1);
  const on = await http.request('/office/landlords/bulk', { method: 'POST', cookie: a.cookie, form: { action: 'activate', ids: [String(a.landlordIds[0])] } });
  assert.match(on.location, /changed=1/);
});

test('home shows the money panel; vendors, domain and audit moved out of the menu', { skip }, async () => {
  const a = await fx.office(7, 'تجربة-رئيسية', { units: 1 });
  await fx.contract(a);
  const home = await http.request('/office', { cookie: a.cookie });
  assert.match(home.text, /الدفعات القادمة/);
  assert.match(home.text, /التحصيل/);
  assert.doesNotMatch(home.text, /<a href="\/office\/vendors"/);
  const vendors = await http.request('/office/vendors', { cookie: a.cookie });
  assert.match(vendors.text, /<a href="\/office\/maintenance" aria-current="page">/, 'maintenance is the current menu item');
  assert.match(vendors.text, /class="seg__item" href="\/office\/maintenance"/);
});
