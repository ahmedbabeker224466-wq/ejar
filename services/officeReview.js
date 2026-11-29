'use strict';

// The licence check of a new office. A new office starts with verification
// 'pending' and sees only the "under review" page (services/offices.js
// officeAccess) until the platform admin compares its FAL licence and
// commercial registration with the official inquiry service and approves or
// rejects it. The office uses its 14-day trial from sign-up while it waits
// (owner's decision, Nov 2026); approval only opens the public pages and
// buying a plan, it does not restart the trial. Notifications carry
// the office name only, never the licence numbers.

const { withTransaction } = require('./transaction');
const { scopeToOffice } = require('./scopeToOffice');
const { createNotification } = require('./notifications');
const { notifyPlatformAdmins } = require('./platformNotify');
const { createAudit } = require('./audit');
const contractDates = require('./contractDates');

// The public FAL licence inquiry of the Real Estate General Authority (opened by the admin in a new tab).
const FAL_INQUIRY_URL = 'https://rega.gov.sa/rega-services/real-estate-inquiries/';

class ReviewError extends Error {
  constructor(reason) {
    super(`Office review refused: ${reason}`);
    this.name = 'ReviewError';
    this.reason = reason;
  }
}

/** Tells every platform admin that a new office waits for the check. */
async function notifyNewOffice(pool, officeId) {
  const [[office]] = await pool.query('SELECT id, name FROM offices WHERE id = ?', [officeId]);
  if (!office) return 0;
  return notifyPlatformAdmins(pool, {
    kind: 'office_review',
    title: 'مكتب جديد بانتظار المراجعة',
    body: `مكتب جديد بانتظار مراجعة الرخصة: ${office.name}`,
    link: `/admin/offices/${office.id}`,
    dedupeKey: `office_review:o${office.id}`,
    urgent: true,
  });
}

async function pendingCount(pool) {
  const [[row]] = await pool.query("SELECT COUNT(*) AS n FROM offices WHERE verification = 'pending'");
  return Number(row.n);
}

async function lockOffice(conn, officeId) {
  const [[office]] = await conn.query(
    'SELECT id, name, status, owner_id, verification, trial_ends_at FROM offices WHERE id = ? FOR UPDATE',
    [officeId],
  );
  if (!office) throw new ReviewError('no_office');
  return office;
}

const WAITING_TRIAL_KEY = 'offices.trial_while_pending_v1';

/**
 * Migration (ensureSchema, once): offices that were waiting under the old rule
 * (locked until approval, trial counted from approval) get a full 14-day trial
 * from today, because under the new rule their trial is already running.
 */
async function freshTrialForWaiting(pool, now = new Date()) {
  const [[done]] = await pool.query('SELECT setting_key FROM settings WHERE setting_key = ?', [WAITING_TRIAL_KEY]);
  if (done) return 0;
  const trialEnd = contractDates.trialEndsAt(now);
  const [res] = await pool.query(
    `UPDATE offices SET trial_ends_at = ?
      WHERE verification = 'pending' AND status = 'trial' AND (trial_ends_at IS NULL OR trial_ends_at < ?)`,
    [trialEnd, trialEnd],
  );
  await pool.query(
    `UPDATE subscriptions s JOIN offices o ON o.id = s.office_id
        SET s.period_end = o.trial_ends_at
      WHERE o.verification = 'pending' AND o.status = 'trial' AND s.status = 'trialing'`,
  );
  await pool.query('INSERT IGNORE INTO settings (setting_key, setting_value) VALUES (?, ?)', [WAITING_TRIAL_KEY, now.toISOString()]);
  return res.affectedRows;
}

/** Approves the office (from pending or rejected). The trial keeps its end date. */
async function approve(pool, { officeId, adminId, reason, ip, now = new Date() }) {
  const office = await withTransaction(pool, async (conn) => {
    const row = await lockOffice(conn, officeId);
    if (row.verification === 'approved') throw new ReviewError('already_approved');
    const scoped = scopeToOffice(conn, row.id);
    await conn.query(
      `UPDATE offices SET verification = 'approved', verification_note = NULL, verified_at = ?, verified_by = ?
        WHERE id = ?`,
      [now, adminId, row.id],
    );
    await createAudit(conn).write(adminId, row.id, 'admin.office.verify', 'office', row.id,
      { verification: row.verification }, { verification: 'approved', reason }, ip);
    return row;
  });
  if (office.owner_id) {
    await createNotification(pool, {
      userId: office.owner_id,
      officeId: office.id,
      kind: 'office_verified',
      title: 'تمت الموافقة على مكتبك',
      body: 'تحققنا من رخصة فال والسجل التجاري. أصبحت إعلاناتك وصفحة مكتبك ظاهرة للعامة، ويمكنك الاشتراك في أي باقة.',
      link: '/office',
      dedupeKey: `office_verified:o${office.id}:${now.getTime()}`,
      urgent: true,
    });
  }
  return office;
}

/**
 * The owner corrects the details of a pending or refused office and sends them
 * back for the licence check. The audit row names the changed fields only,
 * never the licence numbers or the phone.
 */
async function resubmit(pool, { officeId, userId, fields, ip, now = new Date() }) {
  const office = await withTransaction(pool, async (conn) => {
    const [[row]] = await conn.query(
      `SELECT id, name, city, phone, email, cr_number, rega_license, owner_id, verification
         FROM offices WHERE id = ? FOR UPDATE`,
      [officeId],
    );
    if (!row) throw new ReviewError('no_office');
    if (Number(row.owner_id) !== Number(userId)) throw new ReviewError('not_owner');
    if (row.verification === 'approved') throw new ReviewError('already_approved');
    const changed = ['name', 'city', 'phone', 'email', 'cr_number', 'rega_license']
      .filter((key) => String(row[key] ?? '') !== String(fields[key] ?? ''));
    const scoped = scopeToOffice(conn, row.id);
    await scoped.query(
      `UPDATE offices SET name = ?, city = ?, phone = ?, email = ?, cr_number = ?, rega_license = ?,
              verification = 'pending', verification_note = NULL
        WHERE id = :office_id`,
      [fields.name, fields.city, fields.phone, fields.email, fields.cr_number, fields.rega_license],
    );
    await createAudit(conn).write(userId, row.id, 'office.resubmit', 'office', row.id,
      { verification: row.verification }, { verification: 'pending', changed }, ip);
    return { id: row.id, name: fields.name };
  });
  await notifyPlatformAdmins(pool, {
    kind: 'office_review',
    title: 'مكتب عدّل بياناته وينتظر المراجعة',
    body: `عدّل المكتب بياناته وينتظر مراجعة الرخصة: ${office.name}`,
    link: `/admin/offices/${office.id}`,
    dedupeKey: `office_review:o${office.id}:${now.getTime()}`,
    urgent: true,
  });
  return office;
}

/** Rejects a pending office with a reason the owner will read. */
async function reject(pool, { officeId, adminId, reason, ip, now = new Date() }) {
  const office = await withTransaction(pool, async (conn) => {
    const row = await lockOffice(conn, officeId);
    if (row.verification !== 'pending') throw new ReviewError('not_pending');
    await conn.query(
      "UPDATE offices SET verification = 'rejected', verification_note = ?, verified_at = ?, verified_by = ? WHERE id = ?",
      [reason, now, adminId, row.id],
    );
    await createAudit(conn).write(adminId, row.id, 'admin.office.reject', 'office', row.id,
      { verification: row.verification }, { verification: 'rejected', reason }, ip);
    return row;
  });
  if (office.owner_id) {
    await createNotification(pool, {
      userId: office.owner_id,
      officeId: office.id,
      kind: 'office_verified',
      title: 'لم تتم الموافقة على مكتبك',
      body: 'راجعنا بيانات مكتبك ولم نتمكن من التحقق منها. ستجد السبب عند دخولك إلى حسابك.',
      link: '/office',
      dedupeKey: `office_rejected:o${office.id}:${now.getTime()}`,
      urgent: true,
    });
  }
  return office;
}

module.exports = {
  freshTrialForWaiting, FAL_INQUIRY_URL, ReviewError, notifyNewOffice, pendingCount, approve, reject, resubmit };
