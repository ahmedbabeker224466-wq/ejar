'use strict';

// Import of landlords and units from a spreadsheet the office already keeps.
// Accepts an Excel file (.xlsx, read here with Node's own zlib: no library)
// or a CSV file. Only the known columns are read (landlord nickname and
// mobile, unit nickname, type, city, district, rooms, bathrooms, area,
// annual rent); every other column is ignored, so ID numbers, IBANs or full
// names in the file are never read or stored. The file stays in memory and
// is never written anywhere.
//
// Flow: parse -> preview (every row re-checked with the same validators as
// the forms) -> run in ONE transaction whose first statement is the unit plan
// limit lock (planLimits.unitUsage). Existing landlords are matched by their
// nickname; a unit whose nickname already exists for that landlord is skipped.

const zlib = require('node:zlib');
const { scopeToOffice } = require('./scopeToOffice');
const { withTransaction } = require('./transaction');
const { createAudit } = require('./audit');
const landlords = require('./landlords');
const units = require('./units');
const planLimits = require('./planLimits');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 300;

// Column key -> accepted header names (Arabic and English, compared loosely).
const COLUMNS = {
  landlord: ['المالك', 'اسم المالك', 'landlord', 'owner'],
  landlord_phone: ['جوال المالك', 'رقم المالك', 'landlord phone', 'owner phone', 'landlord mobile'],
  unit: ['الوحدة', 'اسم الوحدة', 'unit', 'unit name'],
  type: ['النوع', 'نوع الوحدة', 'type', 'unit type'],
  city: ['المدينة', 'city'],
  district: ['الحي', 'district', 'neighborhood'],
  rooms: ['الغرف', 'عدد الغرف', 'rooms'],
  bathrooms: ['دورات المياه', 'الحمامات', 'bathrooms'],
  area: ['المساحة', 'area', 'area sqm'],
  rent: ['الإيجار السنوي', 'الايجار السنوي', 'الإيجار', 'annual rent', 'rent'],
};
const TEMPLATE_HEADERS = ['المالك', 'جوال المالك', 'الوحدة', 'النوع', 'المدينة', 'الحي', 'الغرف', 'دورات المياه', 'المساحة', 'الإيجار السنوي'];
const TEMPLATE_EXAMPLE = ['أبو خالد', '0512345678', 'شقة 1', 'شقة', 'الرياض', 'الملقا', '3', '2', '140', '45000'];

const norm = (text) => String(text ?? '').replace(/[ً-ٟـ]/g, '').replace(/[إأآ]/g, 'ا').replace(/\s+/g, ' ').trim().toLowerCase();

// ------------------------------------------------------------ CSV

function parseCsv(text) {
  const source = text.replace(/^﻿/, '');
  const firstLine = source.split(/\r?\n/, 1)[0] || '';
  const sep = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
    if (rows.length > MAX_ROWS + 1) break;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ------------------------------------------------------------ XLSX (zip + XML)

/** Entries of a zip file: Map name -> Buffer (only the names asked for). */
function unzip(buffer, wanted) {
  const out = new Map();
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66000); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not_zip');
  const count = buffer.readUInt16LE(eocd + 10);
  let p = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n += 1) {
    if (buffer.readUInt32LE(p) !== 0x02014b50) throw new Error('bad_zip');
    const method = buffer.readUInt16LE(p + 10);
    const compressed = buffer.readUInt32LE(p + 20);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const local = buffer.readUInt32LE(p + 42);
    const name = buffer.toString('utf8', p + 46, p + 46 + nameLen);
    if (wanted(name)) {
      const lNameLen = buffer.readUInt16LE(local + 26);
      const lExtraLen = buffer.readUInt16LE(local + 28);
      const start = local + 30 + lNameLen + lExtraLen;
      const data = buffer.subarray(start, start + compressed);
      if (method === 0) out.set(name, data);
      else if (method === 8) out.set(name, zlib.inflateRawSync(data, { maxOutputLength: 20 * 1024 * 1024 }));
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const decodeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&amp;/g, '&');

const textOf = (xml) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1])).join('');

function colIndex(ref) {
  const letters = String(ref).replace(/\d+/g, '');
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseXlsx(buffer) {
  const files = unzip(buffer, (name) => name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
  const sheetName = [...files.keys()].filter((k) => k.startsWith('xl/worksheets/')).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))[0];
  if (!sheetName) throw new Error('no_sheet');
  const shared = files.has('xl/sharedStrings.xml')
    ? [...files.get('xl/sharedStrings.xml').toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1]))
    : [];
  const xml = files.get(sheetName).toString('utf8');
  const rows = [];
  for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const ref = (attrs.match(/\br="([A-Z]+\d+)"/) || [])[1];
      const type = (attrs.match(/\bt="(\w+)"/) || [])[1];
      const body = c[2] || '';
      let value = '';
      if (type === 's') value = shared[Number((body.match(/<v>([\s\S]*?)<\/v>/) || [])[1])] ?? '';
      else if (type === 'inlineStr') value = textOf(body);
      else value = decodeXml((body.match(/<v>([\s\S]*?)<\/v>/) || [])[1] || '');
      row[ref ? colIndex(ref) : row.length] = value;
    }
    rows.push(Array.from(row, (v) => v ?? ''));
    if (rows.length > MAX_ROWS + 1) break;
  }
  return rows;
}

// ------------------------------------------------------------ rows

/** Reads the file into { ok, rows } of known columns, or { ok: false, error }. */
function readFile(buffer) {
  if (!buffer || !buffer.length) return { ok: false, error: 'empty' };
  if (buffer.length > MAX_BYTES) return { ok: false, error: 'too_big' };
  let table;
  try {
    table = buffer.readUInt32LE(0) === 0x04034b50 ? parseXlsx(buffer) : parseCsv(buffer.toString('utf8'));
  } catch {
    return { ok: false, error: 'unreadable' };
  }
  table = table.filter((r) => r.some((c) => String(c).trim() !== ''));
  if (table.length < 2) return { ok: false, error: 'no_rows' };
  const header = table[0].map(norm);
  const index = {};
  for (const [key, names] of Object.entries(COLUMNS)) {
    const at = header.findIndex((h) => names.some((n) => norm(n) === h));
    if (at >= 0) index[key] = at;
  }
  if (index.landlord === undefined || index.unit === undefined) return { ok: false, error: 'columns' };
  const body = table.slice(1);
  if (body.length > MAX_ROWS) return { ok: false, error: 'too_many' };
  const rows = body.map((r) => Object.fromEntries(Object.entries(index).map(([k, i]) => [k, String(r[i] ?? '').trim().slice(0, 200)])));
  return { ok: true, rows };
}

const TYPE_BY_LABEL = Object.fromEntries(Object.entries(units.UNIT_TYPES).flatMap(([k, label]) => [[norm(label), k], [k, k]]));

/** Checks every row with the form validators: [{ n, raw, landlord, unit, errors[] }]. */
function checkRows(rows) {
  return rows.map((raw, i) => {
    const l = landlords.validateLandlordFields({ label: raw.landlord, phone: raw.landlord_phone, city: '' });
    const type = raw.type ? TYPE_BY_LABEL[norm(raw.type)] : 'apartment';
    const u = units.validateUnitFields({
      landlord_id: '1', label: raw.unit, unit_type: type || 'invalid', city: raw.city, district: raw.district,
      rooms: raw.rooms, bathrooms: raw.bathrooms, area_sqm: raw.area, base_rent: String(raw.rent || '').replace(/,/g, ''),
    });
    const errors = [...Object.values(l.errors), ...Object.entries(u.errors).filter(([k]) => k !== 'landlord_id').map(([, m]) => m)];
    if (raw.type && !type) errors.push(`النوع «${raw.type}» غير معروف. الأنواع: ${Object.values(units.UNIT_TYPES).join('، ')}.`);
    return { n: i + 2, raw, landlord: l.values, unit: { ...u.values, landlord_id: null }, errors };
  });
}

/**
 * Creates the landlords and units of the valid rows in ONE transaction.
 * Returns { ok, landlordsCreated, unitsCreated, skipped } or { ok: false, limit }.
 */
async function runImport(pool, officeId, { rows, actorId, ip }) {
  const good = checkRows(rows).filter((r) => r.errors.length === 0);
  return withTransaction(pool, async (conn) => {
    const scoped = scopeToOffice(conn, officeId);
    const usage = await planLimits.unitUsage(scoped, { lock: true }); // first: see planLimits
    const existing = await scoped.query('SELECT id, label, is_active FROM landlords WHERE office_id = :office_id');
    const byLabel = new Map(existing.map((l) => [norm(l.label), l]));
    const unitRows = await scoped.query('SELECT landlord_id, label FROM units WHERE office_id = :office_id');
    const unitKeys = new Set(unitRows.map((u) => `${u.landlord_id}:${norm(u.label)}`));
    let landlordsCreated = 0;
    let skipped = 0;
    const plan = [];
    for (const row of good) {
      let landlord = byLabel.get(norm(row.landlord.label));
      if (landlord && !landlord.is_active) { skipped += 1; continue; }
      if (!landlord) {
        const id = await scoped.insert('landlords', { label: row.landlord.label, city: row.unit.city || null, phone: row.landlord.phone, notes: null });
        landlord = { id, label: row.landlord.label, is_active: 1 };
        byLabel.set(norm(row.landlord.label), landlord);
        landlordsCreated += 1;
      }
      const key = `${landlord.id}:${norm(row.unit.label)}`;
      if (unitKeys.has(key)) { skipped += 1; continue; }
      unitKeys.add(key);
      plan.push({ ...row.unit, landlord_id: Number(landlord.id) });
    }
    const check = planLimits.checkLimit({ ...usage, adding: plan.length });
    if (!check.ok) {
      const err = new Error('limit');
      err.limit = planLimits.unitLimitMessage(check);
      throw err;
    }
    for (const u of plan) {
      await scoped.insert('units', {
        landlord_id: u.landlord_id, building_id: null, label: u.label, unit_type: u.unit_type, rooms: u.rooms, bathrooms: u.bathrooms,
        area_sqm: u.area_sqm, floor_no: null, is_furnished: 0, city: u.city, district: u.district, base_rent: u.base_rent, notes: null,
      });
    }
    await createAudit(conn).write(actorId, officeId, 'import.run', 'office', officeId, null,
      { landlords: landlordsCreated, units: plan.length, skipped }, ip);
    return { ok: true, landlordsCreated, unitsCreated: plan.length, skipped };
  }).catch((err) => {
    if (err && err.limit) return { ok: false, limit: err.limit };
    throw err;
  });
}

const ERRORS = {
  empty: 'اختر ملفاً.',
  too_big: 'الملف أكبر من 2 ميجابايت.',
  unreadable: 'تعذّرت قراءة الملف. احفظه من Excel بصيغة xlsx أو CSV ثم أعد المحاولة.',
  no_rows: 'الملف لا يحتوي صفوفاً بعد سطر العناوين.',
  columns: 'لم نجد عمودي «المالك» و«الوحدة» في السطر الأول. حمّل النموذج وانسخ بياناتك إليه.',
  too_many: `الحد ${MAX_ROWS} صف في الملف الواحد. قسّم الملف وأعد المحاولة.`,
};

module.exports = { MAX_BYTES, MAX_ROWS, TEMPLATE_HEADERS, TEMPLATE_EXAMPLE, ERRORS, parseCsv, parseXlsx, readFile, checkRows, runImport };
