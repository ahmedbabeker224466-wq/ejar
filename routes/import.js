'use strict';

// Import landlords and units from Excel or CSV (services/importer.js).
// GET /office/import, GET /office/import/template.csv, POST /office/import/preview
// (file in memory only), POST /office/import (the previewed rows, re-checked).
// Capability: 'units' and 'landlords'. Mounted inside routes/office.js.

const express = require('express');
const fileUpload = require('express-fileupload');
const db = require('../config/db');
const importer = require('../services/importer');
const units = require('../services/units');
const { sendCsv } = require('../services/csv');
const { requirePerm } = require('../middleware/permissions');
const { rateLimit } = require('../middleware/rateLimit');

const crypto = require('node:crypto');

const router = express.Router();

// The previewed rows wait in memory (never on disk) for 15 minutes, keyed by
// a random token and bound to the office, until the person confirms.
const PENDING = new Map();
const PENDING_MS = 15 * 60 * 1000;
function keep(officeId, rows) {
  const now = Date.now();
  for (const [k, v] of PENDING) if (now - v.at > PENDING_MS) PENDING.delete(k);
  while (PENDING.size >= 100) PENDING.delete(PENDING.keys().next().value);
  const token = crypto.randomBytes(16).toString('hex');
  PENDING.set(token, { officeId, rows, at: now });
  return token;
}
function take(officeId, token) {
  const item = PENDING.get(String(token || ''));
  if (!item || item.officeId !== officeId || Date.now() - item.at > PENDING_MS) return null;
  PENDING.delete(String(token));
  return item.rows;
}
const guard = [requirePerm('units'), requirePerm('landlords')];

const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

const upload = fileUpload({
  useTempFiles: false,
  abortOnLimit: false,
  limits: { fileSize: importer.MAX_BYTES + 1, files: 1, fields: 4 },
  uploadTimeout: 60 * 1000,
  debug: false,
});

const limit = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  keyFor: (req) => `import:${req.office ? req.office.id : req.ip}`,
  onLimit: (req, res) => render(res, { status: 429, error: 'محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى.' }),
});

function render(res, { status = 200, error = null, preview = null, done = null } = {}) {
  return res.status(status).render('office/import', {
    title: 'استيراد الملاك والوحدات',
    error,
    preview,
    done,
    maxRows: importer.MAX_ROWS,
    headers: importer.TEMPLATE_HEADERS,
    types: Object.values(units.UNIT_TYPES),
  });
}

router.get('/office/import', ...guard, (req, res) => render(res));

router.get('/office/import/template.csv', ...guard, (req, res) => sendCsv(res, 'mi3aad-import.csv', importer.TEMPLATE_HEADERS, [importer.TEMPLATE_EXAMPLE]));

router.post('/office/import/preview', ...guard, limit, upload, wrap(async (req, res) => {
  const file = req.files && req.files.file;
  if (!file || Array.isArray(file)) return render(res, { status: 422, error: importer.ERRORS.empty });
  if (file.truncated) return render(res, { status: 422, error: importer.ERRORS.too_big });
  const read = importer.readFile(file.data);
  if (!read.ok) return render(res, { status: 422, error: importer.ERRORS[read.error] || importer.ERRORS.unreadable });
  const checked = importer.checkRows(read.rows);
  return render(res, {
    preview: {
      rows: checked,
      good: checked.filter((r) => !r.errors.length).length,
      bad: checked.filter((r) => r.errors.length).length,
      token: keep(req.office.id, read.rows),
    },
  });
}));

router.post('/office/import', ...guard, limit, wrap(async (req, res) => {
  const rows = take(req.office.id, req.body.token);
  if (!rows) return render(res, { status: 422, error: 'انتهت مهلة المعاينة. ارفع الملف مرة أخرى.' });
  const result = await importer.runImport(db.pool, req.office.id, { rows, actorId: req.user.id, ip: req.ip });
  if (!result.ok) return render(res, { status: 409, error: result.limit });
  return render(res, { done: result });
}));

module.exports = router;
