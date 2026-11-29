'use strict';

// Office extras (Nov 2026): import from Excel/CSV, maintenance opened by the
// office with its cost as a landlord expense, the payments page views, the
// tenant receipt photo, and the cancel of an unpaid transfer order.
// Pure parts always; database parts only with TEST_DB_NAME.

require('dotenv').config({ quiet: true });
if (process.env.TEST_DB_NAME) process.env.DB_NAME = process.env.TEST_DB_NAME;

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const importer = require('../services/importer');

const TEST_DB = process.env.TEST_DB_NAME;
const skip = TEST_DB ? false : 'set TEST_DB_NAME to run database tests';

// Every phone this file signs in with: 9665000039NN.
const phone = (n) => `9665000039${String(n).padStart(2, '0')}`;
const PHONES = Array.from({ length: 20 }, (_, i) => phone(i));

/** A minimal .xlsx (zip with deflate entries) holding one sheet of strings. */
function xlsx(rows) {
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const strings = [];
  const sheetRows = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
    const ref = `${String.fromCharCode(65 + ci)}${ri + 1}`;
    if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
    strings.push(v);
    return `<c r="${ref}" t="s"><v>${strings.length - 1}</v></c>`;
  }).join('')}</row>`).join('');
  const files = {
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet><sheetData>${sheetRows}</sheetData></worksheet>`,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst>${strings.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`,
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(text, 'utf8'));
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(2, 8); end.writeUInt16LE(2, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

test('import: CSV with a BOM and semicolons, unknown columns ignored', () => {
  const csv = '﻿المالك;الوحدة;رقم الهوية;المدينة;الإيجار السنوي\r\nأبو سالم;شقة 1;1012345678;الرياض;"45,000"\r\n';
  const read = importer.readFile(Buffer.from(csv, 'utf8'));
  assert.equal(read.ok, true);
  assert.deepEqual(read.rows, [{ landlord: 'أبو سالم', unit: 'شقة 1', city: 'الرياض', rent: '45,000' }]);
  assert.ok(!JSON.stringify(read.rows).includes('1012345678'), 'the ID column is never read');
  const [row] = importer.checkRows(read.rows);
  assert.deepEqual(row.errors, []);
  assert.equal(row.unit.base_rent, '45000.00');
});

test('import: an xlsx file is read without any library', () => {
  const file = xlsx([['المالك', 'الوحدة', 'النوع', 'الغرف'], ['أم فهد', 'فيلا 2', 'فيلا', 5]]);
  const read = importer.readFile(file);
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.deepEqual(read.rows, [{ landlord: 'أم فهد', unit: 'فيلا 2', type: 'فيلا', rooms: '5' }]);
  assert.equal(importer.checkRows(read.rows)[0].unit.unit_type, 'villa');
});

test('import: missing columns, bad rows and junk files are explained', () => {
  assert.equal(importer.readFile(Buffer.from('الاسم,الهاتف\nx,y', 'utf8')).error, 'columns');
  assert.equal(importer.readFile(Buffer.from('PK\u0003\u0004garbage', 'latin1')).error, 'unreadable');
  assert.equal(importer.readFile(Buffer.alloc(0)).error, 'empty');
  const [bad] = importer.checkRows([{ landlord: 'x', unit: '', type: 'قصر' }]);
  assert.ok(bad.errors.length >= 2);
});

test('home agenda: day headings and grouping, late items first on today', () => {
  const dash = require('../services/officeDashboard');
  assert.equal(dash.dayLabel('2026-11-28', '2026-11-28'), 'اليوم');
  assert.equal(dash.dayLabel('2026-11-29', '2026-11-28'), 'غداً');
  assert.equal(dash.dayLabel('2026-12-03', '2026-11-28'), 'الخميس 3 ديسمبر');
  const groups = dash.groupAgenda([
    { kind: 'due', day: '2026-12-03' },
    { kind: 'task', day: '2026-11-20' },
    { kind: 'late', day: '2026-11-28' },
  ], '2026-11-28');
  assert.deepEqual(groups.map((g) => [g.label, g.items.map((i) => i.kind)]), [['اليوم', ['late', 'task']], ['الخميس 3 ديسمبر', ['due']]]);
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

test('import run: landlords matched by nickname, duplicates skipped, other offices untouched', { skip }, async () => {
  const a = await fx.office(1, 'تجربة-استيراد-أ', { units: 1 });
  const b = await fx.office(2, 'تجربة-استيراد-ب', { units: 0 });
  const [[existing]] = await db.pool.query('SELECT label FROM landlords WHERE id = ?', [a.landlordId]);
  const rows = [
    { landlord: existing.label, unit: 'شقة 1-1', city: 'جدة' }, // already exists: skipped
    { landlord: existing.label, unit: 'شقة جديدة', city: 'جدة' },
    { landlord: 'مالك مستورد', landlord_phone: '0512345678', unit: 'محل 1', type: 'محل', city: 'جدة', rent: '20000' },
    { landlord: 'مالك مستورد', unit: 'محل 2', type: 'محل', city: 'جدة' },
    { landlord: '', unit: 'بلا مالك' }, // invalid: ignored
  ];
  const result = await importer.runImport(db.pool, a.office.id, { rows, actorId: a.user.id, ip: '127.0.0.1' });
  assert.deepEqual(result, { ok: true, landlordsCreated: 1, unitsCreated: 3, skipped: 1 });
  const [[{ n }]] = await db.pool.query('SELECT COUNT(*) AS n FROM units WHERE office_id = ?', [a.office.id]);
  assert.equal(Number(n), 4);
  const [[{ m }]] = await db.pool.query('SELECT COUNT(*) AS m FROM units WHERE office_id = ?', [b.office.id]);
  assert.equal(Number(m), 0);
  const page = await http.request('/office/import', { cookie: a.cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /تحميل النموذج/);
  const template = await http.request('/office/import/template.csv', { cookie: a.cookie });
  assert.match(template.text, /المالك,جوال المالك,الوحدة/);
  assert.equal((await http.request('/office/import', { method: 'POST', cookie: a.cookie, form: { token: 'nope' } })).status, 422);
});

test('maintenance: the office opens a request and books its cost as the landlord\'s expense', { skip }, async () => {
  const a = await fx.office(3, 'تجربة-صيانة-مكتب', { units: 2 });
  const b = await fx.office(4, 'تجربة-صيانة-آخر', { units: 1 });
  const refused = await http.request('/office/maintenance', { method: 'POST', cookie: a.cookie, form: { unit: String(b.units[0]), category: 'ac', priority: 'normal', description: 'المكيف لا يبرد' } });
  assert.equal(refused.status, 422, 'another office\'s unit is refused');
  const made = await http.request('/office/maintenance', { method: 'POST', cookie: a.cookie, form: { unit: String(a.units[0]), category: 'ac', priority: 'high', description: 'المكيف لا يبرد' } });
  assert.equal(made.status, 302);
  const id = Number(/\/office\/maintenance\/(\d+)/.exec(made.location)[1]);
  const [[row]] = await db.pool.query('SELECT source, office_id FROM maintenance_requests WHERE id = ?', [id]);
  assert.deepEqual([row.source, Number(row.office_id)], ['office', a.office.id]);
  const cost = await http.request(`/office/maintenance/${id}/cost`, { method: 'POST', cookie: a.cookie, form: { cost: '350', to_ledger: '1' } });
  assert.match(cost.location, /done=cost_ledger/);
  const [[entry]] = await db.pool.query("SELECT e.kind, e.category, e.amount, e.landlord_id FROM maintenance_requests r JOIN ledger_entries e ON e.id = r.cost_entry_id WHERE r.id = ?", [id]);
  assert.deepEqual([entry.kind, entry.category, Number(entry.amount), Number(entry.landlord_id)], ['expense', 'maintenance', 350, a.landlordId]);
  const again = await http.request(`/office/maintenance/${id}/cost`, { method: 'POST', cookie: a.cookie, form: { cost: '999', to_ledger: '1' } });
  assert.equal(again.status, 422, 'a booked cost is fixed');
  const both = await http.request(`/office/maintenance/${id}/assignment`, { method: 'POST', cookie: a.cookie, form: { assignee: String(a.user.id), vendor: '' } });
  assert.match(both.location, /done=saved/);
  assert.equal((await http.request(`/office/maintenance/${id}`, { cookie: b.cookie })).status, 404);
});

test('payments page: late, upcoming and collected views of the office only', { skip }, async () => {
  const a = await fx.office(5, 'تجربة-دفعات-عرض', { units: 2 });
  const start = require('../services/contractDates').addMonths(fx.today(), -2);
  const id = await fx.contract(a, { start, frequency: 'monthly' });
  const late = await http.request('/office/payments', { cookie: a.cookie });
  assert.match(late.text, /data-pay-row/);
  assert.match(late.text, /https:\/\/wa\.me\/\?text=/, 'the WhatsApp reminder link has no number');
  const upcoming = await http.request('/office/payments?view=upcoming', { cookie: a.cookie });
  assert.match(upcoming.text, /aria-current="page">القادمة/);
  assert.doesNotMatch(upcoming.text, /بعد -\d/, 'days left are never negative');
  const [[p]] = await db.pool.query("SELECT id FROM contract_payments WHERE contract_id = ? ORDER BY due_date LIMIT 1", [id]);
  await http.request(`/office/contracts/${id}/payments/${p.id}/entries`, { method: "POST", cookie: a.cookie, form: { amount: "3000", paid_on: fx.today(), method: "cash" } });
  const paid = await http.request('/office/payments?view=paid', { cookie: a.cookie });
  assert.match(paid.text, /3,000\.00/);
});

test('billing: an unpaid transfer order without a reference can be cancelled', { skip }, async () => {
  const a = await fx.office(6, 'تجربة-إلغاء-حوالة', { units: 0 });
  const [[plan]] = await db.pool.query("SELECT id FROM plans WHERE is_active = 1 AND is_public = 1 AND price_monthly > 0 ORDER BY price_monthly LIMIT 1");
  if (!plan) return;
  const orders = require('../services/orders');
  const made = await orders.createOrder(db.pool, { officeId: a.office.id, userId: a.user.id, planId: plan.id, interval: 'monthly', method: 'bank_transfer' });
  assert.equal(made.ok, true, JSON.stringify(made));
  const res = await http.request(`/office/billing/orders/${made.order.id}/cancel`, { method: 'POST', cookie: a.cookie });
  assert.match(res.location, /notice=canceled/);
  const [[o]] = await db.pool.query('SELECT status FROM orders WHERE id = ?', [made.order.id]);
  assert.equal(o.status, 'failed');
});

test('tenant receipt photo: attached once to a reported payment, seen by the office, removed when answered', { skip }, async () => {
  const sharp = require('sharp');
  const a = await fx.office(7, 'تجربة-إيصال', { units: 1 });
  const id = await fx.contract(a, { start: require('../services/contractDates').addMonths(fx.today(), -1), frequency: 'monthly' });
  const tenant = await fx.tenantOf(id, 8);
  const [[p]] = await db.pool.query("SELECT id FROM contract_payments WHERE contract_id = ? ORDER BY due_date LIMIT 1", [id]);
  const tenantCookie = tenant.cookie;
  const reported = await http.request(`/tenant/contracts/${id}/payments/${p.id}/report`, { method: 'POST', cookie: tenantCookie });
  assert.equal(reported.status, 302);
  const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#cccccc' } }).png().toBuffer();
  const sent = await fx.multipart(`/tenant/contracts/${id}/payments/${p.id}/receipt`, tenantCookie, {}, [{ field: 'receipt', data: png, type: 'image/png', name: 'r.png' }]);
  assert.match(sent.location, /done=receipt(&|#|$)/);
  const office = await fx.get(`/office/contracts/${id}/payments/${p.id}/report-receipt`, a.cookie);
  assert.equal(office.status, 200);
  assert.match(office.type, /image\/jpeg/);
  const second = await fx.multipart(`/tenant/contracts/${id}/payments/${p.id}/receipt`, tenantCookie, {}, [{ field: 'receipt', data: png, type: 'image/png', name: 'r.png' }]);
  assert.match(second.location, /done=receipt_bad/, 'only one photo per report');
  const other = await fx.office(9, 'تجربة-إيصال-آخر', { units: 0 });
  assert.equal((await fx.get(`/office/contracts/${id}/payments/${p.id}/report-receipt`, other.cookie)).status, 404);
  await http.request(`/office/contracts/${id}/payments/${p.id}/confirm`, { method: 'POST', cookie: a.cookie });
  const [[after]] = await db.pool.query('SELECT status, report_receipt FROM contract_payments WHERE id = ?', [p.id]);
  assert.deepEqual([after.status, after.report_receipt], ['paid', null]);
});

test('guide: every section has its picture, the PDF exists, and the page opens for staff', { skip }, async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const guide = require('../config/guide');
  for (const ch of guide.CHAPTERS) for (const s of ch.sections) assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', 'img', 'guide', `${s.img}.jpg`)), s.img);
  assert.ok(fs.statSync(path.join(__dirname, '..', 'public', guide.PDF)).size > 100000);
  const a = await fx.office(10, 'تجربة-دليل', { units: 0 });
  const staff = await http.addMember(a.office.id, phone(11), 'office_staff');
  const page = await http.request('/office/guide', { cookie: staff });
  assert.equal(page.status, 200);
  assert.match(page.text, /ربط الدومين/);
  assert.match(page.text, /href="\/docs\/mi3aad-office-guide\.pdf"/);
});

test('contract form: "new unit" creates the unit with the contract, inside the plan limit', { skip }, async () => {
  const a = await fx.office(10, 'تجربة-وحدة-مع-العقد', { units: 0 });
  const form = {
    landlord_id: String(a.landlordId), unit_id: 'new', new_unit_label: 'شقة 7', new_unit_type: 'apartment',
    start_date: '2026-12-01', end_date: '2027-11-30', annual_rent: '30000', payment_frequency: 'quarterly', city: 'الرياض', ack_warnings: '1',
  };
  const missing = await http.request('/office/contracts', { method: 'POST', cookie: a.cookie, form: { ...form, new_unit_label: '' } });
  assert.equal(missing.status, 422);
  assert.match(missing.text, /اكتب اسم الوحدة/);
  const made = await http.request('/office/contracts', { method: 'POST', cookie: a.cookie, form });
  assert.equal(made.status, 302, made.text.slice(0, 300));
  const [[unit]] = await db.pool.query("SELECT id, landlord_id, unit_type FROM units WHERE office_id = ? AND label = 'شقة 7'", [a.office.id]);
  assert.equal(Number(unit.landlord_id), Number(a.landlordId));
  const [[contract]] = await db.pool.query('SELECT unit_id FROM contracts WHERE office_id = ? ORDER BY id DESC LIMIT 1', [a.office.id]);
  assert.equal(Number(contract.unit_id), Number(unit.id));
  const [[audit]] = await db.pool.query("SELECT after_json FROM audit_logs WHERE office_id = ? AND action = 'unit.create' ORDER BY id DESC LIMIT 1", [a.office.id]);
  assert.match(JSON.stringify(audit.after_json), /contract_form/);
});
