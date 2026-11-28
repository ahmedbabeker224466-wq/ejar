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

module.exports = { MONTHS, UPCOMING_DAYS, lastMonths, barHeights, money, upcoming };
