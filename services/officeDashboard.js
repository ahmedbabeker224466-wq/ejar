'use strict';

// Office home extras (Nov 2026, owner's request): money expected vs collected
// for the last 6 Riyadh months (reports.collections) and the installments due
// in the next 30 days. Nicknames, dates and amounts only.

const reports = require('./reports');
const { scopeToOffice } = require('./scopeToOffice');
const { addMonths, addDays } = require('./contractDates');

const MONTHS = 6;
const UPCOMING_DAYS = 30;

/** Pure: the 'YYYY-MM' list of the last n months ending with today's month. */
function lastMonths(today, n = MONTHS) {
  const first = `${today.slice(0, 7)}-01`;
  const out = [];
  for (let i = n - 1; i >= 0; i -= 1) out.push(addMonths(first, -i).slice(0, 7));
  return out;
}

/** Pure: bar heights in percent of the largest value (0..100, whole numbers). */
function barHeights(months) {
  const max = Math.max(1, ...months.map((m) => Math.max(m.expected, m.collected)));
  return months.map((m) => ({ ...m, expectedPct: Math.round((m.expected / max) * 100), collectedPct: Math.round((m.collected / max) * 100) }));
}

async function money(pool, officeId, today) {
  const months = lastMonths(today);
  const from = `${months[0]}-01`;
  const to = addDays(`${addMonths(`${months[months.length - 1]}-01`, 1)}`, -1);
  const { data } = await reports.collections(pool, officeId, { range: { from, to } });
  const byMonth = new Map(data.map((m) => [m.month, m]));
  const rows = months.map((month) => ({ month, expected: (byMonth.get(month) || {}).expected || 0, collected: (byMonth.get(month) || {}).collected || 0 }));
  const current = rows[rows.length - 1];
  return {
    months: barHeights(rows),
    current: { ...current, percent: current.expected ? Math.min(100, Math.round((current.collected / current.expected) * 100)) : null },
  };
}

async function upcoming(pool, officeId, today, limit = 5) {
  const scoped = scopeToOffice(pool, officeId);
  const until = addDays(today, UPCOMING_DAYS);
  const rows = await scoped.query(
    `SELECT p.id, p.contract_id, DATE_FORMAT(p.due_date, '%Y-%m-%d') AS due, ROUND(p.amount * 100) AS h,
            ROUND(COALESCE(p.paid_amount, 0) * 100) AS paid_h, u.label AS unit_label, c.tenant_label
       FROM contract_payments p
       JOIN contracts c ON c.id = p.contract_id AND c.office_id = :office_id
       LEFT JOIN units u ON u.id = c.unit_id AND u.office_id = :office_id
      WHERE p.office_id = :office_id AND p.status IN ('due','late','tenant_reported')
        AND c.status NOT IN ('terminated','renewed') AND p.due_date BETWEEN ? AND ?
      ORDER BY p.due_date ASC, p.id ASC LIMIT ${Number(limit)}`,
    [today, until],
  );
  const [sum] = await scoped.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(ROUND((p.amount - COALESCE(p.paid_amount, 0)) * 100)), 0) AS h
       FROM contract_payments p JOIN contracts c ON c.id = p.contract_id AND c.office_id = :office_id
      WHERE p.office_id = :office_id AND p.status IN ('due','late','tenant_reported') AND c.status NOT IN ('terminated','renewed')
        AND p.due_date BETWEEN ? AND ?`,
    [today, until],
  );
  return {
    rows: rows.map((r) => ({ ...r, remaining: Math.max(0, Number(r.h) - Number(r.paid_h)) })),
    count: Number(sum.n),
    total: Number(sum.h),
    days: UPCOMING_DAYS,
  };
}

// ------------------------------------------------------------ agenda (home)

const AGENDA_DAYS = 30;
const WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const MONTH_NAMES = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

/** Pure: the heading of an agenda day ('اليوم', 'غداً' or 'الخميس 3 ديسمبر'). */
function dayLabel(day, today) {
  if (day <= today) return 'اليوم';
  if (day === addDays(today, 1)) return 'غداً';
  const [y, m, d] = day.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${WEEKDAYS[weekday]} ${d} ${MONTH_NAMES[m - 1]}`;
}

/** Pure: items sorted and grouped by day: [{ day, label, items }]. */
function groupAgenda(items, today) {
  const order = { late: 0, maintenance: 1, task: 2, decision: 3, due: 4 };
  const eff = (d) => (d < today ? today : d);
  const sorted = [...items].sort((a, b) => (eff(a.day) < eff(b.day) ? -1 : eff(a.day) > eff(b.day) ? 1 : order[a.kind] - order[b.kind]));
  const groups = [];
  for (const item of sorted) {
    const day = item.day < today ? today : item.day;
    let group = groups[groups.length - 1];
    if (!group || group.day !== day) { group = { day, label: dayLabel(day, today), items: [] }; groups.push(group); }
    group.items.push(item);
  }
  return groups;
}

/**
 * What the office has to do today and in the next two weeks, from its own
 * rows only: late installments, new maintenance requests, open tasks (all, or
 * the viewer's), renewal-decision deadlines and the installments falling due.
 * caps: { payments, maintenance, tasks, contracts }. Nicknames, dates and amounts only.
 */
async function agenda(pool, officeId, today, { userId = null, mine = false, caps = {} } = {}) {
  const scoped = scopeToOffice(pool, officeId);
  const until = addDays(today, AGENDA_DAYS);
  const items = [];
  if (caps.payments) {
    const late = await scoped.query(
      `SELECT p.id, p.contract_id, DATE_FORMAT(p.due_date, '%Y-%m-%d') AS due, ROUND((p.amount - COALESCE(p.paid_amount, 0)) * 100) AS h,
              u.label AS unit_label, l.label AS landlord_label
         FROM contract_payments p JOIN contracts c ON c.id = p.contract_id AND c.office_id = :office_id
         LEFT JOIN units u ON u.id = c.unit_id AND u.office_id = :office_id
         LEFT JOIN landlords l ON l.id = c.landlord_id AND l.office_id = :office_id
        WHERE p.office_id = :office_id AND p.status IN ('due','late') AND p.due_date < ? AND p.paid_amount < p.amount
          AND c.status NOT IN ('terminated','renewed')
        ORDER BY p.due_date ASC LIMIT 6`,
      [today],
    );
    for (const r of late) {
      const days = Math.round((Date.parse(today) - Date.parse(r.due)) / 86400000);
      items.push({ kind: 'late', tone: 'red', day: today, title: `دفعة متأخرة: ${r.unit_label || 'وحدة'}`, sub: `استحقت قبل ${days} يوم${r.landlord_label ? ` · ${r.landlord_label}` : ''}`, amount: Number(r.h), href: `/office/contracts/${r.contract_id}#tab-payments`, unit: r.unit_label || 'الوحدة', due: r.due });
    }
    const due = await scoped.query(
      `SELECT DATE_FORMAT(p.due_date, '%Y-%m-%d') AS due, COUNT(*) AS n, SUM(ROUND((p.amount - COALESCE(p.paid_amount, 0)) * 100)) AS h,
              MIN(u.label) AS first_unit, MIN(p.contract_id) AS contract_id
         FROM contract_payments p JOIN contracts c ON c.id = p.contract_id AND c.office_id = :office_id
         LEFT JOIN units u ON u.id = c.unit_id AND u.office_id = :office_id
        WHERE p.office_id = :office_id AND p.status IN ('due','tenant_reported') AND p.due_date BETWEEN ? AND ?
          AND p.paid_amount < p.amount AND c.status NOT IN ('terminated','renewed')
        GROUP BY p.due_date ORDER BY p.due_date LIMIT 8`,
      [today, until],
    );
    for (const r of due) {
      const n = Number(r.n);
      items.push({ kind: 'due', tone: 'grey', day: r.due, title: n === 1 ? `دفعة تستحق: ${r.first_unit || 'وحدة'}` : `${n} دفعات تستحق`, sub: n === 1 ? 'تذكير قبل الاستحقاق' : `منها ${r.first_unit || 'وحدة'}`, amount: Number(r.h), href: n === 1 ? `/office/contracts/${r.contract_id}#tab-payments` : '/office/payments?view=upcoming' });
    }
  }
  if (caps.maintenance) {
    const reqs = await scoped.query(
      `SELECT r.id, r.category, r.priority, DATE_FORMAT(r.created_at, '%Y-%m-%d') AS day, u.label AS unit_label
         FROM maintenance_requests r LEFT JOIN units u ON u.id = r.unit_id AND u.office_id = :office_id
        WHERE r.office_id = :office_id AND r.status = 'new' ORDER BY r.id DESC LIMIT 5`,
    );
    const cats = { plumbing: 'سباكة', electrical: 'كهرباء', ac: 'تكييف', other: 'صيانة' };
    for (const r of reqs) items.push({ kind: 'maintenance', tone: 'amber', day: today, title: `طلب صيانة جديد: ${cats[r.category] || 'صيانة'}`, sub: `${r.unit_label || 'وحدة'}${r.priority === 'high' ? ' · عاجل' : ''}`, href: `/office/maintenance/${r.id}` });
  }
  if (caps.tasks) {
    const tasks = await scoped.query(
      `SELECT id, title, DATE_FORMAT(due_date, '%Y-%m-%d') AS due FROM office_tasks
        WHERE office_id = :office_id AND status <> 'done' AND due_date IS NOT NULL AND due_date <= ?${mine ? ' AND assigned_to = ?' : ''}
        ORDER BY due_date LIMIT 6`,
      mine ? [until, userId] : [until],
    );
    for (const t of tasks) items.push({ kind: 'task', tone: 'blue', day: t.due, title: t.title, sub: t.due < today ? 'مهمة فات موعدها' : 'مهمة', href: `/office/tasks/${t.id}` });
  }
  if (caps.contracts) {
    const decisions = await scoped.query(
      `SELECT c.id, DATE_FORMAT(c.notice_deadline, '%Y-%m-%d') AS deadline, u.label AS unit_label
         FROM contracts c LEFT JOIN units u ON u.id = c.unit_id AND u.office_id = :office_id
        WHERE c.office_id = :office_id AND c.status IN ('soon','urgent') AND c.notice_deadline BETWEEN ? AND ?
        ORDER BY c.notice_deadline LIMIT 5`,
      [today, until],
    );
    for (const c of decisions) {
      const days = Math.round((Date.parse(c.deadline) - Date.parse(today)) / 86400000);
      items.push({ kind: 'decision', tone: 'amber', day: c.deadline, title: `آخر موعد لقرار التجديد: ${c.unit_label || 'وحدة'}`, sub: days === 0 ? 'الموعد اليوم' : `بعد ${days} يوم`, href: `/office/contracts/${c.id}` });
    }
  }
  return groupAgenda(items, today);
}

module.exports = { MONTHS, UPCOMING_DAYS, lastMonths, barHeights, money, upcoming, dayLabel, groupAgenda, agenda };
