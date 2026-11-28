'use strict';

// The office's search box (top bar): contracts (unit nickname, tenant nickname,
// Ejar contract number), units and landlords of THIS office only, a few of each.
// Every query goes through scopeToOffice; the text is matched with LIKE and
// escaped, never placed in SQL.

const { scopeToOffice } = require('./scopeToOffice');

const LIMIT = 8;
const escapeLike = (text) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Pure: the cleaned search text (trimmed, single spaces, at most 60 characters), or '' when shorter than 2. */
function cleanQuery(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return text.length >= 2 ? text : '';
}

/**
 * Searches what the member may see (sections = the capabilities they hold).
 * Returns { q, contracts, units, landlords, total }.
 */
async function search(pool, officeId, rawQuery, { sections = {} } = {}) {
  const q = cleanQuery(rawQuery);
  const empty = { q, contracts: [], units: [], landlords: [], total: 0 };
  if (!q) return empty;
  const scoped = scopeToOffice(pool, officeId);
  const like = `%${escapeLike(q)}%`;
  const digits = q.replace(/[\s-]/g, '').replace(/^\+/, '');
  const phonePart = /^\d{3,}$/.test(digits) ? `%${digits.replace(/^(966|0)/, '')}%` : null;

  const contracts = sections.contracts ? await scoped.query(
    `SELECT c.id, c.status, c.end_date, c.tenant_label, c.contract_number, u.label AS unit_label
       FROM contracts c LEFT JOIN units u ON u.id = c.unit_id AND u.office_id = :office_id
      WHERE c.office_id = :office_id AND (u.label LIKE ? OR c.tenant_label LIKE ? OR c.contract_number LIKE ?)
      ORDER BY FIELD(c.status, 'terminated', 'renewed', 'ended') ASC, c.end_date DESC, c.id DESC
      LIMIT ${LIMIT}`,
    [like, like, like],
  ) : [];
  const units = sections.units ? await scoped.query(
    `SELECT u.id, u.label, u.status, u.city, l.label AS landlord_label
       FROM units u LEFT JOIN landlords l ON l.id = u.landlord_id AND l.office_id = :office_id
      WHERE u.office_id = :office_id AND (u.label LIKE ? OR u.district LIKE ?)
      ORDER BY u.label ASC LIMIT ${LIMIT}`,
    [like, like],
  ) : [];
  const landlords = sections.landlords ? await scoped.query(
    `SELECT l.id, l.label, l.city, l.is_active FROM landlords l
      WHERE l.office_id = :office_id AND (l.label LIKE ?${phonePart ? ' OR l.phone LIKE ?' : ''})
      ORDER BY l.is_active DESC, l.label ASC LIMIT ${LIMIT}`,
    phonePart ? [like, phonePart] : [like],
  ) : [];
  return { q, contracts, units, landlords, total: contracts.length + units.length + landlords.length };
}

module.exports = { LIMIT, cleanQuery, search };
