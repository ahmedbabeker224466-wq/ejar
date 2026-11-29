'use strict';

const mysql = require('mysql2/promise');
const logger = require('../utils/logger');
const { TABLES, COLUMN_ADDITIONS, INDEX_ADDITIONS, ENUM_ADDITIONS, NULLABLE_CHANGES, SKELETON_TABLES } = require('../database/schema');

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  charset: 'utf8mb4',
  timezone: 'Z', // mysql2 reads and writes DATETIME values as UTC
  dateStrings: ['DATE'], // keep DATE columns as 'YYYY-MM-DD' strings
  waitForConnections: true,
  connectionLimit: 10,
  connectTimeout: 5000,
});

// Make CURRENT_TIMESTAMP and TIMESTAMP columns UTC on every connection, so the
// database and mysql2 agree whatever the server's own time zone is.
pool.pool.on('connection', (connection) => {
  connection.query("SET time_zone = '+00:00'");
});

/** True when the database answers a trivial query. */
async function ping() {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

async function countTables(targetPool) {
  const [[row]] = await targetPool.query(
    'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN (?)',
    [TABLES.map((t) => t.name)],
  );
  return Number(row.n);
}

/**
 * Runs at startup: creates any missing table, in dependency order, then adds
 * any column or index a newer version introduced. Safe to run repeatedly.
 * Never throws: returns { ok, found, created, total, error } so the caller can
 * report it, and an unreachable database cannot crash the process.
 */
async function ensureSchema(targetPool = pool) {
  let current = null;
  const result = { ok: false, found: 0, created: 0, total: TABLES.length, error: null };
  try {
    result.found = await countTables(targetPool);
    current = 'billing skeleton replacement';
    await replaceSkeletonTables(targetPool, SKELETON_TABLES);
    for (const table of TABLES) {
      current = table.name;
      await targetPool.query(table.sql);
    }
    current = 'column additions';
    await addMissingColumns(targetPool, COLUMN_ADDITIONS);
    current = 'nullable changes';
    await makeColumnsNullable(targetPool, NULLABLE_CHANGES);
    current = 'index additions';
    await addMissingIndexes(targetPool, INDEX_ADDITIONS);
    current = 'user email index';
    await ensureUserEmailIndex(targetPool);
    current = 'enum additions';
    await addMissingEnumValues(targetPool, ENUM_ADDITIONS);
    current = 'payment entries backfill';
    await backfillPaymentEntries(targetPool);
    current = 'official pricing';
    // Required here, not at the top, like the backfills below.
    await require('../services/officialPricing').applyOfficialPricing(targetPool);
    current = 'rebrand';
    await require('../services/rebrand').applyRebrand(targetPool);
    current = 'office plan backfill';
    // Required here, not at the top: services/defaultPlan.js loads modules that load this file.
    await require('../services/defaultPlan').backfillOfficePlans(targetPool);
    current = 'office slug backfill';
    await require('../services/officeLink').backfillSlugs(targetPool);
    await require('../services/officeLink').defaultPagesOn(targetPool);
    await require('../services/officeReview').freshTrialForWaiting(targetPool);
    current = 'hide unlicensed listings';
    await require('../services/listings').hideUnlicensed(targetPool);
    result.created = (await countTables(targetPool)) - result.found;
    result.ok = true;
    return result;
  } catch (err) {
    result.error = err.code || err.message;
    const where = current ? ` at ${current}` : '';
    logger.error(`Database schema check failed${where}: ${result.error}`);
    return result;
  }
}

/**
 * Adds each { table, column, definition } that is missing. Safe to run from
 * several processes at once. Returns the "table.column" names it added.
 */
async function addMissingColumns(targetPool, additions) {
  const added = [];
  for (const { table, column, definition } of additions) {
    const [found] = await targetPool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column],
    );
    // Another process starting at the same moment may add it first.
    if (found.length === 0
      && (await alterUnlessDone(targetPool, `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`, 'ER_DUP_FIELDNAME'))) {
      logger.info(`Added column ${table}.${column}`);
      added.push(`${table}.${column}`);
    }
  }
  return added;
}

/**
 * Widens an ENUM column when a value is missing: { table, column, value,
 * definition } with the full new column definition. Repeating it is harmless.
 * Returns the "table.column=value" entries it changed.
 */
async function addMissingEnumValues(targetPool, additions) {
  const added = [];
  for (const { table, column, value, definition } of additions) {
    const [[row]] = await targetPool.query(
      `SELECT column_type AS type FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column],
    );
    if (row && !String(row.type).includes(`'${value}'`)) {
      await targetPool.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${definition}`);
      logger.info(`Added ${value} to ${table}.${column}`);
      added.push(`${table}.${column}=${value}`);
    }
  }
  return added;
}

/**
 * Replaces billing tables that still have their old, unused shape (see
 * SKELETON_TABLES). Runs under a MySQL advisory lock and re-checks inside it,
 * so workers starting together do it once and never drop a new table.
 */
async function replaceSkeletonTables(targetPool, skeletons) {
  const needs = async (conn, { table, marker }) => {
    const [[exists]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', [table]);
    if (!Number(exists.n)) return false;
    const [[col]] = await conn.query(
      'SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
      [table, marker],
    );
    return !Number(col.n);
  };
  const conn = await targetPool.getConnection();
  const dropped = [];
  try {
    let any = false;
    for (const s of skeletons) if (await needs(conn, s)) any = true;
    if (!any) return dropped;
    const [[lock]] = await conn.query("SELECT GET_LOCK('aqdi:schema-replace', 60) AS got");
    if (Number(lock.got) !== 1) throw new Error('schema replacement lock timeout');
    try {
      for (const s of skeletons) {
        if (!(await needs(conn, s))) continue;
        const [[rows]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${s.table}\``);
        if (Number(rows.n) > 0) throw new Error(`${s.table} has rows and an old shape; migrate it by hand`);
        await conn.query(`DROP TABLE \`${s.table}\``);
        logger.info(`Replaced unused skeleton table ${s.table}`);
        dropped.push(s.table);
      }
    } finally {
      await conn.query("SELECT RELEASE_LOCK('aqdi:schema-replace')");
    }
  } finally {
    conn.release();
  }
  return dropped;
}

/** Runs MODIFY COLUMN for each { table, column, definition } that is still NOT NULL. Returns what it changed. */
async function makeColumnsNullable(targetPool, changes) {
  const changed = [];
  for (const { table, column, definition } of changes) {
    const [[row]] = await targetPool.query(
      `SELECT is_nullable AS nullable FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column],
    );
    if (row && row.nullable === 'NO') {
      await targetPool.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${definition}`);
      logger.info(`Made ${table}.${column} nullable`);
      changed.push(`${table}.${column}`);
    }
  }
  return changed;
}

/**
 * Installments marked paid before payment_entries existed get one 'legacy'
 * entry for their full amount, so history and reports see them. Idempotent
 * (unique key on payment_id + legacy) and safe when workers start together.
 * Returns the number of entries created.
 */
async function backfillPaymentEntries(targetPool) {
  const [made] = await targetPool.query(
    `INSERT IGNORE INTO payment_entries
       (office_id, contract_id, payment_id, amount, currency, paid_on, method, reference_code, recorded_role, legacy)
     SELECT office_id, contract_id, id, amount, currency, DATE(COALESCE(paid_at, created_at)), method, receipt_no, 'office', 1
       FROM contract_payments WHERE status = 'paid' AND paid_amount = 0`,
  );
  await targetPool.query("UPDATE contract_payments SET paid_amount = amount WHERE status = 'paid' AND paid_amount = 0");
  return made.affectedRows;
}

/** Adds each { table, index, columns } that is missing. Returns the names it added. */
async function addMissingIndexes(targetPool, additions) {
  const added = [];
  for (const { table, index, columns, unique = false } of additions) {
    const [found] = await targetPool.query(
      `SELECT 1 FROM information_schema.statistics
        WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
      [table, index],
    );
    if (found.length === 0
      && (await alterUnlessDone(targetPool, `ALTER TABLE \`${table}\` ADD ${unique ? 'UNIQUE ' : ''}INDEX \`${index}\` (${columns})`, 'ER_DUP_KEYNAME'))) {
      logger.info(`Added index ${table}.${index}`);
      added.push(`${table}.${index}`);
    }
  }
  return added;
}

/**
 * users.email: stored trimmed and lower-case, empty text becomes NULL, and a
 * UNIQUE index (several NULLs are allowed). When older rows share an address
 * the index is not added (a warning with the count is logged, never the
 * addresses) so start-up never fails; email sign-in then refuses those
 * addresses as ambiguous. Idempotent. Returns 'added' | 'present' | 'duplicates'.
 */
async function ensureUserEmailIndex(targetPool) {
  await targetPool.query("UPDATE users SET email = NULL WHERE email IS NOT NULL AND TRIM(email) = ''");
  await targetPool.query('UPDATE users SET email = LOWER(TRIM(email)) WHERE email IS NOT NULL AND BINARY email <> BINARY LOWER(TRIM(email))');
  const [found] = await targetPool.query(
    `SELECT 1 FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = 'users' AND index_name = 'uq_users_email'`,
  );
  if (found.length) return 'present';
  const [[dup]] = await targetPool.query(
    'SELECT COUNT(*) AS n FROM (SELECT email FROM users WHERE email IS NOT NULL GROUP BY email HAVING COUNT(*) > 1) d',
  );
  if (Number(dup.n) > 0) {
    logger.warn(`users.email: ${dup.n} addresses are shared by several users; unique index not added until they are fixed`);
    return 'duplicates';
  }
  if (await alterUnlessDone(targetPool, 'ALTER TABLE `users` ADD UNIQUE INDEX `uq_users_email` (email)', 'ER_DUP_KEYNAME')) {
    logger.info('Added index users.uq_users_email');
    return 'added';
  }
  return 'present';
}

/**
 * Runs an ALTER; returns false instead of failing when the change already
 * exists (errorCode), which happens when two workers start together.
 */
async function alterUnlessDone(targetPool, sql, errorCode) {
  try {
    await targetPool.query(sql);
    return true;
  } catch (err) {
    if (err.code === errorCode) return false;
    throw err;
  }
}

module.exports = {
  pool, ping, ensureSchema, countTables, addMissingColumns, addMissingIndexes, addMissingEnumValues, makeColumnsNullable, backfillPaymentEntries, replaceSkeletonTables, ensureUserEmailIndex,
};
