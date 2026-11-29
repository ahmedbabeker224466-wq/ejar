'use strict';

// Ordered CREATE TABLE IF NOT EXISTS statements, run by ensureSchema() at startup.
// A table appears after every table it references.
//
// Conventions
// - InnoDB, utf8mb4_unicode_ci, BIGINT UNSIGNED auto-increment id.
// - created_at / updated_at are TIMESTAMP (UTC). Other points in time are
//   DATETIME holding UTC; calendar dates are DATE ('YYYY-MM-DD').
// - Money is DECIMAL(12,2) with a CHAR(3) currency column, SAR by default.
// - ON DELETE CASCADE when a row cannot outlive its parent, SET NULL when it can
//   (those columns are therefore nullable).
// - Privacy: no column anywhere holds party names, ID/iqama numbers, IBAN,
//   meter/account numbers, full addresses or contract file contents.
// Requires MySQL 8.0.13+ or MariaDB 10.2+ (expression default on invites.expires_at).

const ID = 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
const TIMESTAMPS = [
  'created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP',
  'updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP',
];
const MONEY = 'DECIMAL(12,2)';
const CURRENCY = "currency CHAR(3) NOT NULL DEFAULT 'SAR'";
const REF = 'BIGINT UNSIGNED';

const CONSTRAINT_LINE = /^(PRIMARY KEY|UNIQUE KEY|KEY|CONSTRAINT)\b/;

function table(name, lines, { id = true } = {}) {
  const columns = lines.filter((line) => !CONSTRAINT_LINE.test(line));
  const constraints = lines.filter((line) => CONSTRAINT_LINE.test(line));
  const body = [...(id ? [ID] : []), ...columns, ...TIMESTAMPS, ...constraints];
  return {
    name,
    sql:
      `CREATE TABLE IF NOT EXISTS \`${name}\` (\n  ${body.join(',\n  ')}\n)` +
      ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
  };
}

/** Foreign key clause; onDelete is 'CASCADE' or 'SET NULL'. */
function fk(tableName, column, parent, onDelete) {
  return (
    `CONSTRAINT fk_${tableName}_${column} FOREIGN KEY (${column}) ` +
    `REFERENCES \`${parent}\` (id) ON DELETE ${onDelete}`
  );
}

const TABLES = [
  // ---------------------------------------------------------------- ACCOUNTS
  table('users', [
    'phone VARCHAR(20) NULL', // NULL for an account that signed up by email
    'name VARCHAR(120) NULL',
    'email VARCHAR(190) NULL', // stored lower-case; unique (several NULLs allowed)
    "role ENUM('platform_admin','office_owner','office_manager','office_staff','landlord','tenant','platform_staff') NULL",
    'password_hash VARCHAR(100) NULL', // bcrypt; platform_staff only (they sign in at /admin/login)
    'admin_sections VARCHAR(255) NULL', // platform_staff: comma-separated admin sections (routes/adminStaff.js)
    'is_active TINYINT(1) NOT NULL DEFAULT 1',
    'phone_verified TINYINT(1) NOT NULL DEFAULT 0',
    "locale VARCHAR(10) NOT NULL DEFAULT 'ar'",
    'session_epoch INT NOT NULL DEFAULT 1',
    'twofa_secret VARBINARY(255) NULL',
    'twofa_enabled TINYINT(1) NOT NULL DEFAULT 0',
    'twofa_backup_codes JSON NULL', // HMAC hashes of unused backup codes
    'last_seen_at DATETIME NULL',
    'UNIQUE KEY uq_users_phone (phone)',
    'UNIQUE KEY uq_users_email (email)',
  ]),

  table('otp_codes', [
    'phone VARCHAR(20) NOT NULL',
    'code_hash CHAR(64) NOT NULL',
    "purpose ENUM('login','verify','recover') NOT NULL",
    'attempts TINYINT UNSIGNED NOT NULL DEFAULT 0',
    'expires_at DATETIME NOT NULL',
    'consumed_at DATETIME NULL',
    'ip VARCHAR(45) NULL', // for the per-IP request limit
    'KEY idx_otp_codes_phone_expires (phone, expires_at)',
    'KEY idx_otp_codes_ip_created (ip, created_at)',
  ]),

  table('user_sessions', [
    `user_id ${REF} NOT NULL`,
    'token_id CHAR(36) NOT NULL',
    'ip VARCHAR(45) NULL',
    'user_agent TEXT NULL',
    'expires_at DATETIME NOT NULL',
    'revoked_at DATETIME NULL',
    'UNIQUE KEY uq_user_sessions_token (token_id)',
    fk('user_sessions', 'user_id', 'users', 'CASCADE'),
  ]),

  table('user_devices', [
    `user_id ${REF} NOT NULL`,
    'fingerprint CHAR(64) NOT NULL',
    'os VARCHAR(60) NULL',
    'browser VARCHAR(60) NULL',
    'country CHAR(2) NULL',
    'first_seen_at DATETIME NOT NULL',
    'last_seen_at DATETIME NOT NULL',
    'UNIQUE KEY uq_user_devices_user_fp (user_id, fingerprint)',
    fk('user_devices', 'user_id', 'users', 'CASCADE'),
  ]),

  table('notification_prefs', [
    `user_id ${REF} NOT NULL`,
    "channel ENUM('site','email','whatsapp','telegram','push') NOT NULL",
    'event_type VARCHAR(50) NOT NULL',
    'enabled TINYINT(1) NOT NULL DEFAULT 1',
    // Quiet hours ('HH:MM', Asia/Riyadh) live on the user's ('site', 'all') row.
    'quiet_start CHAR(5) NULL',
    'quiet_end CHAR(5) NULL',
    'UNIQUE KEY uq_notification_prefs (user_id, channel, event_type)',
    fk('notification_prefs', 'user_id', 'users', 'CASCADE'),
  ]),

  // ----------------------------------------------------------------- MONEY (plans first: offices reference it)
  table('plans', [
    'code VARCHAR(30) NOT NULL',
    'name_ar VARCHAR(80) NOT NULL',
    `price_monthly ${MONEY} NOT NULL DEFAULT 0`,
    `price_yearly ${MONEY} NOT NULL DEFAULT 0`,
    CURRENCY,
    'max_contracts INT UNSIGNED NULL',
    'max_units INT UNSIGNED NULL',
    'max_members INT UNSIGNED NULL',
    'max_ai_reads_monthly INT UNSIGNED NULL',
    'max_photos INT UNSIGNED NULL', // maintenance photos stored per office (NULL = unlimited)
    'max_listings INT UNSIGNED NULL DEFAULT 5', // public listings (not rented) per office (NULL = unlimited)
    'is_public TINYINT(1) NOT NULL DEFAULT 1', // shown to offices on the billing page
    'features JSON NULL',
    // Shown on the pricing page only (no enforcement): see services/officialPricing.js.
    "custom_domain ENUM('none','addon','included') NOT NULL DEFAULT 'none'",
    "audit_level ENUM('basic','full') NOT NULL DEFAULT 'full'",
    "support_level ENUM('email','email_whatsapp','priority') NOT NULL DEFAULT 'email'",
    'is_active TINYINT(1) NOT NULL DEFAULT 1',
    'sort_order INT NOT NULL DEFAULT 0',
    'UNIQUE KEY uq_plans_code (code)',
  ]),

  // ----------------------------------------------------------------- OFFICES
  table('offices', [
    'name VARCHAR(150) NOT NULL',
    'cr_number VARCHAR(30) NULL',
    'rega_license VARCHAR(30) NULL',
    'city VARCHAR(80) NOT NULL',
    'logo_path VARCHAR(255) NULL',
    'phone VARCHAR(20) NOT NULL',
    'whatsapp VARCHAR(20) NULL',
    'email VARCHAR(190) NULL',
    `owner_id ${REF} NULL`,
    `plan_id ${REF} NULL`,
    "status ENUM('trial','active','past_due','suspended') NOT NULL DEFAULT 'trial'",
    'trial_ends_at DATETIME NULL',
    'subscription_ends_at DATETIME NULL',
    'listings_banned TINYINT(1) NOT NULL DEFAULT 0', // the platform admin removed this office's right to publish listings
    'public_slug VARCHAR(40) NULL', // the office's public link /<slug> (services/officeLink.js)
    'public_page_enabled TINYINT(1) NOT NULL DEFAULT 1',
    'public_description VARCHAR(300) NULL', // plain text the owner writes for the public page
    'custom_domain VARCHAR(253) NULL', // set by the platform admin on activation; routing is manual for now
    // New offices wait for the platform admin to check the FAL licence and the
    // commercial registration; offices from before this check count as approved.
    "verification ENUM('pending','approved','rejected') NOT NULL DEFAULT 'approved'",
    'verification_note VARCHAR(200) NULL', // the admin's reason when rejected (shown to the owner)
    'verified_at DATETIME NULL',
    `verified_by ${REF} NULL`,
    'terms_accepted_at DATETIME NULL', // when the owner ticked the terms and privacy box at sign-up
    'UNIQUE KEY uq_offices_public_slug (public_slug)',
    'UNIQUE KEY uq_offices_custom_domain (custom_domain)',
    fk('offices', 'owner_id', 'users', 'SET NULL'),
    fk('offices', 'plan_id', 'plans', 'SET NULL'),
  ]),

  table('office_members', [
    `office_id ${REF} NOT NULL`,
    `user_id ${REF} NOT NULL`,
    "role ENUM('office_owner','office_manager','office_staff') NOT NULL",
    'is_active TINYINT(1) NOT NULL DEFAULT 1',
    'joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP',
    'UNIQUE KEY uq_office_members (office_id, user_id)',
    fk('office_members', 'office_id', 'offices', 'CASCADE'),
    fk('office_members', 'user_id', 'users', 'CASCADE'),
  ]),

  // Old public slugs of an office: /<old> answers 301 to the current one.
  table('office_slug_history', [
    `office_id ${REF} NOT NULL`,
    'slug VARCHAR(40) NOT NULL',
    'UNIQUE KEY uq_office_slug_history_slug (slug)',
    'KEY idx_office_slug_history_office (office_id, created_at)',
    fk('office_slug_history', 'office_id', 'offices', 'CASCADE'),
  ]),

  // Custom domain requests (services/domains.js). One open request per office
  // (checked in code under the office row lock). Domains are stored lower-case
  // ASCII (punycode). The nameserver fields and dns_zone_ref are filled by the
  // platform admin by hand for now (later by the Cloudflare integration).
  table('office_domain_requests', [
    `office_id ${REF} NOT NULL`,
    "type ENUM('own','reserve') NOT NULL",
    "connection_method ENUM('nameservers','records') NOT NULL DEFAULT 'nameservers'",
    'domain VARCHAR(253) NOT NULL',
    'alt_domains JSON NULL', // reserve only: up to 2 alternatives
    "status ENUM('pending_setup','pending_purchase','awaiting_nameservers','awaiting_dns','active','rejected','cancelled') NOT NULL",
    'assigned_ns_1 VARCHAR(253) NULL',
    'assigned_ns_2 VARCHAR(253) NULL',
    'dns_zone_ref VARCHAR(255) NULL',
    'admin_note VARCHAR(500) NULL', // private to the platform admin
    "plan_mode ENUM('none','addon','included') NULL", // the plan's custom_domain mode when requested
    'addon_monthly_halalas INT UNSIGNED NULL', // the add-on price shown at request time (recorded, never charged here)
    'price_cost_halalas INT UNSIGNED NULL', // reserve: the real domain cost, set by the admin
    'service_fee_halalas INT UNSIGNED NOT NULL DEFAULT 4000',
    'activated_at DATETIME NULL',
    'KEY idx_office_domain_requests_office (office_id, status)',
    'KEY idx_office_domain_requests_status (status, updated_at)',
    fk('office_domain_requests', 'office_id', 'offices', 'CASCADE'),
  ]),

  table('office_branches', [
    `office_id ${REF} NOT NULL`,
    'name VARCHAR(120) NOT NULL',
    'city VARCHAR(80) NOT NULL',
    `manager_id ${REF} NULL`,
    fk('office_branches', 'office_id', 'offices', 'CASCADE'),
    fk('office_branches', 'manager_id', 'users', 'SET NULL'),
  ]),

  table('office_settings', [
    `office_id ${REF} NOT NULL`,
    'setting_key VARCHAR(80) NOT NULL',
    'setting_value TEXT NULL',
    'UNIQUE KEY uq_office_settings (office_id, setting_key)',
    fk('office_settings', 'office_id', 'offices', 'CASCADE'),
  ]),

  table('office_secrets', [
    `office_id ${REF} NOT NULL`,
    'secret_key VARCHAR(80) NOT NULL',
    'secret_value VARBINARY(2048) NOT NULL', // encrypted at rest
    'last4 VARCHAR(8) NULL',
    'UNIQUE KEY uq_office_secrets (office_id, secret_key)',
    fk('office_secrets', 'office_id', 'offices', 'CASCADE'),
  ]),

  // -------------------------------------------------------------- PROPERTIES
  table('landlords', [
    `office_id ${REF} NOT NULL`,
    `user_id ${REF} NULL`,
    // A nickname typed by the office, never copied from a contract.
    'label VARCHAR(120) NOT NULL',
    'city VARCHAR(80) NULL',
    'phone VARCHAR(20) NULL',
    'notes TEXT NULL',
    'is_active TINYINT(1) NOT NULL DEFAULT 1',
    'KEY idx_landlords_office (office_id)',
    fk('landlords', 'office_id', 'offices', 'CASCADE'),
    fk('landlords', 'user_id', 'users', 'SET NULL'),
  ]),

  table('buildings', [
    `office_id ${REF} NOT NULL`,
    `landlord_id ${REF} NOT NULL`,
    'name VARCHAR(120) NOT NULL',
    'city VARCHAR(80) NOT NULL',
    'district VARCHAR(80) NULL',
    'notes TEXT NULL',
    fk('buildings', 'office_id', 'offices', 'CASCADE'),
    fk('buildings', 'landlord_id', 'landlords', 'CASCADE'),
  ]),

  table('units', [
    `office_id ${REF} NOT NULL`,
    `landlord_id ${REF} NOT NULL`,
    `building_id ${REF} NULL`,
    'label VARCHAR(120) NOT NULL',
    "unit_type ENUM('apartment','villa','shop','office','warehouse','land','other') NOT NULL DEFAULT 'apartment'",
    'rooms TINYINT UNSIGNED NULL',
    'bathrooms TINYINT UNSIGNED NULL',
    'area_sqm DECIMAL(10,2) NULL',
    'floor_no SMALLINT NULL',
    'is_furnished TINYINT(1) NOT NULL DEFAULT 0',
    'city VARCHAR(80) NOT NULL',
    'district VARCHAR(80) NULL',
    `base_rent ${MONEY} NULL`,
    CURRENCY,
    "status ENUM('vacant','rented','maintenance') NOT NULL DEFAULT 'vacant'",
    'notes TEXT NULL',
    'KEY idx_units_office_status (office_id, status)',
    'KEY idx_units_landlord (landlord_id)',
    fk('units', 'office_id', 'offices', 'CASCADE'),
    fk('units', 'landlord_id', 'landlords', 'CASCADE'),
    fk('units', 'building_id', 'buildings', 'SET NULL'),
  ]),

  table('unit_photos', [
    `unit_id ${REF} NOT NULL`,
    'path VARCHAR(255) NOT NULL', // random file name of the 1600 px JPEG in UPLOAD_DIR
    'sort_order INT NOT NULL DEFAULT 0',
    'is_cover TINYINT(1) NOT NULL DEFAULT 0',
    'thumb_path VARCHAR(255) NULL', // random file name of the 480 px thumbnail
    'size_bytes INT UNSIGNED NULL',
    'KEY idx_unit_photos_unit (unit_id, sort_order)',
    fk('unit_photos', 'unit_id', 'units', 'CASCADE'),
  ]),

  table('unit_amenities', [
    `unit_id ${REF} NOT NULL`,
    'amenity VARCHAR(60) NOT NULL',
    fk('unit_amenities', 'unit_id', 'units', 'CASCADE'),
  ]),

  // --------------------------------------------------------------- CONTRACTS
  table('contracts', [
    `office_id ${REF} NOT NULL`,
    `landlord_id ${REF} NULL`,
    `unit_id ${REF} NULL`,
    // A nickname typed by the office, never a legal name, ID, iqama, IBAN or address.
    'tenant_label VARCHAR(120) NULL',
    'contract_number VARCHAR(40) NULL',
    'ejar_ref VARCHAR(40) NULL',
    'start_date DATE NOT NULL',
    'end_date DATE NOT NULL',
    'hijri_start VARCHAR(30) NULL',
    'hijri_end VARCHAR(30) NULL',
    `annual_rent ${MONEY} NOT NULL`,
    CURRENCY,
    "payment_frequency ENUM('monthly','quarterly','semiannual','annual') NULL",
    `deposit ${MONEY} NULL`,
    `commission ${MONEY} NULL`,
    'city VARCHAR(80) NULL',
    "status ENUM('calm','soon','urgent','deadline_passed','ended','renewed','terminated') NOT NULL DEFAULT 'calm'",
    'auto_renew TINYINT(1) NOT NULL DEFAULT 1',
    'notice_deadline DATE NULL',
    'rent_change_deadline DATE NULL',
    'terminated_at DATETIME NULL',
    'terminated_reason VARCHAR(255) NULL',
    'renewed_at DATETIME NULL',
    `renewed_to_id ${REF} NULL`, // the contract that replaced this one
    `renewed_from_id ${REF} NULL`, // the contract this one renews
    "source ENUM('ai','manual') NOT NULL DEFAULT 'manual'",
    'ai_confidence VARCHAR(20) NULL',
    'warnings JSON NULL',
    `created_by ${REF} NULL`,
    'KEY idx_contracts_office_end (office_id, end_date)',
    'KEY idx_contracts_office_status (office_id, status)',
    fk('contracts', 'office_id', 'offices', 'CASCADE'),
    fk('contracts', 'landlord_id', 'landlords', 'SET NULL'),
    fk('contracts', 'unit_id', 'units', 'SET NULL'),
    fk('contracts', 'created_by', 'users', 'SET NULL'),
  ]),

  table(
    'contract_members',
    [
      `contract_id ${REF} NOT NULL`,
      `user_id ${REF} NOT NULL`,
      "role ENUM('landlord','tenant') NOT NULL",
      'PRIMARY KEY (contract_id, user_id)',
      fk('contract_members', 'contract_id', 'contracts', 'CASCADE'),
      fk('contract_members', 'user_id', 'users', 'CASCADE'),
    ],
    { id: false },
  ),

  table('contract_payments', [
    `contract_id ${REF} NOT NULL`,
    `office_id ${REF} NOT NULL`,
    'due_date DATE NOT NULL',
    `amount ${MONEY} NOT NULL`,
    CURRENCY,
    "status ENUM('due','paid','late','waived','tenant_reported') NOT NULL DEFAULT 'due'",
    'paid_at DATETIME NULL',
    // Sum of the live payment_entries (partial payments); status is 'paid' only when it reaches amount.
    `paid_amount ${MONEY} NOT NULL DEFAULT 0`,
    'reported_at DATETIME NULL', // the tenant said "I paid"; the office or landlord confirms
    `reported_by ${REF} NULL`,
    'report_receipt VARCHAR(64) NULL', // random file name of the tenant's receipt photo (UPLOAD_DIR), removed once answered
    'method VARCHAR(30) NULL',
    'receipt_no VARCHAR(40) NULL',
    'note VARCHAR(255) NULL',
    'KEY idx_contract_payments_office_due (office_id, due_date, status)',
    'KEY idx_contract_payments_contract (contract_id)',
    fk('contract_payments', 'contract_id', 'contracts', 'CASCADE'),
    fk('contract_payments', 'office_id', 'offices', 'CASCADE'),
  ]),

  // Payment tracking only (the app never moves money): each row says "this
  // much was received on this date". Undo keeps the row (undone_at, reason).
  // reference_code is free text without account numbers (services/paymentEntries.js).
  table('payment_entries', [
    `office_id ${REF} NOT NULL`,
    `contract_id ${REF} NOT NULL`,
    `payment_id ${REF} NOT NULL`,
    `amount ${MONEY} NOT NULL`,
    CURRENCY,
    'paid_on DATE NOT NULL',
    'method VARCHAR(30) NULL',
    'reference_code VARCHAR(40) NULL',
    `recorded_by ${REF} NULL`,
    "recorded_role VARCHAR(20) NOT NULL DEFAULT 'office'",
    'undone_at DATETIME NULL',
    `undone_by ${REF} NULL`,
    'undo_reason VARCHAR(200) NULL',
    'legacy TINYINT NULL', // 1 on the row made from a payment that was marked paid before entries existed
    'UNIQUE KEY uq_payment_entries_legacy (payment_id, legacy)',
    'KEY idx_payment_entries_office_paid (office_id, paid_on)',
    'KEY idx_payment_entries_payment (payment_id)',
    fk('payment_entries', 'office_id', 'offices', 'CASCADE'),
    fk('payment_entries', 'contract_id', 'contracts', 'CASCADE'),
    fk('payment_entries', 'payment_id', 'contract_payments', 'CASCADE'),
    fk('payment_entries', 'recorded_by', 'users', 'SET NULL'),
    fk('payment_entries', 'undone_by', 'users', 'SET NULL'),
  ]),

  table('contract_events', [
    `contract_id ${REF} NOT NULL`,
    `actor_id ${REF} NULL`,
    'event_type VARCHAR(50) NOT NULL',
    'details JSON NULL',
    fk('contract_events', 'contract_id', 'contracts', 'CASCADE'),
    fk('contract_events', 'actor_id', 'users', 'SET NULL'),
  ]),

  // A landlord's renew / not renew / undecided note on a contract, visible to
  // the office. Every save is a new row; the latest one counts.
  table('contract_decisions', [
    `office_id ${REF} NOT NULL`,
    `contract_id ${REF} NOT NULL`,
    `landlord_id ${REF} NOT NULL`,
    `user_id ${REF} NULL`,
    "decision ENUM('renew','not_renew','undecided') NOT NULL",
    'note VARCHAR(280) NULL',
    'KEY idx_contract_decisions_contract (contract_id, id)',
    fk('contract_decisions', 'office_id', 'offices', 'CASCADE'),
    fk('contract_decisions', 'contract_id', 'contracts', 'CASCADE'),
    fk('contract_decisions', 'landlord_id', 'landlords', 'CASCADE'),
    fk('contract_decisions', 'user_id', 'users', 'SET NULL'),
  ]),

  // A tenant's request on a contract (only rent reduction for now), handled by the office.
  table('contract_requests', [
    `office_id ${REF} NOT NULL`,
    `contract_id ${REF} NOT NULL`,
    `user_id ${REF} NULL`,
    "request_type ENUM('rent_reduction','renew_intent','leave_intent') NOT NULL",
    'note VARCHAR(500) NULL',
    "status ENUM('pending','accepted','rejected') NOT NULL DEFAULT 'pending'",
    `handled_by ${REF} NULL`,
    'handled_at DATETIME NULL',
    'KEY idx_contract_requests_office_status (office_id, status)',
    fk('contract_requests', 'office_id', 'offices', 'CASCADE'),
    fk('contract_requests', 'contract_id', 'contracts', 'CASCADE'),
    fk('contract_requests', 'user_id', 'users', 'SET NULL'),
    fk('contract_requests', 'handled_by', 'users', 'SET NULL'),
  ]),

  table('contract_notices', [
    `contract_id ${REF} NOT NULL`,
    "notice_type ENUM('non_renewal','rent_change') NOT NULL",
    `issued_by ${REF} NULL`,
    'issued_at DATETIME NOT NULL',
    'body TEXT NOT NULL',
    'printed_at DATETIME NULL',
    fk('contract_notices', 'contract_id', 'contracts', 'CASCADE'),
    fk('contract_notices', 'issued_by', 'users', 'SET NULL'),
  ]),

  table('contract_renewals', [
    `old_contract_id ${REF} NOT NULL`,
    `new_contract_id ${REF} NOT NULL`,
    `created_by ${REF} NULL`,
    fk('contract_renewals', 'old_contract_id', 'contracts', 'CASCADE'),
    fk('contract_renewals', 'new_contract_id', 'contracts', 'CASCADE'),
    fk('contract_renewals', 'created_by', 'users', 'SET NULL'),
  ]),

  // Supporting documents an office chooses to keep. Never the uploaded Ejar
  // contract file, which is read in memory and discarded.
  table('contract_documents', [
    `contract_id ${REF} NOT NULL`,
    `office_id ${REF} NOT NULL`,
    'path VARCHAR(255) NOT NULL',
    'label VARCHAR(120) NOT NULL',
    `uploaded_by ${REF} NULL`,
    fk('contract_documents', 'contract_id', 'contracts', 'CASCADE'),
    fk('contract_documents', 'office_id', 'offices', 'CASCADE'),
    fk('contract_documents', 'uploaded_by', 'users', 'SET NULL'),
  ]),

  // Metrics about AI reads only. Never a column holding contract content.
  // AI contract reads per office and Riyadh calendar month ('YYYY-MM'),
  // counted only for successful reads. Never holds file contents.
  table('ai_reads_usage', [
    `office_id ${REF} NOT NULL`,
    'month CHAR(7) NOT NULL',
    'count INT UNSIGNED NOT NULL DEFAULT 0',
    'UNIQUE KEY uq_ai_reads_usage (office_id, month)',
    fk('ai_reads_usage', 'office_id', 'offices', 'CASCADE'),
  ]),

  table('extraction_jobs', [
    `office_id ${REF} NOT NULL`,
    `user_id ${REF} NULL`,
    "status ENUM('pending','success','failed') NOT NULL DEFAULT 'pending'",
    'duration_ms INT UNSIGNED NULL',
    'model VARCHAR(60) NULL',
    'confidence VARCHAR(20) NULL',
    'warning_count INT NOT NULL DEFAULT 0',
    'error_code VARCHAR(40) NULL',
    fk('extraction_jobs', 'office_id', 'offices', 'CASCADE'),
    fk('extraction_jobs', 'user_id', 'users', 'SET NULL'),
  ]),

  table('invites', [
    // 8 characters from an alphabet without 0 O 1 I L (services/inviteCode.js).
    'code CHAR(8) NOT NULL',
    "kind ENUM('landlord','tenant','staff') NOT NULL",
    `office_id ${REF} NOT NULL`,
    `landlord_id ${REF} NULL`,
    `contract_id ${REF} NULL`,
    'role_hint VARCHAR(30) NULL', // staff invites: office_manager | office_staff
    'phone VARCHAR(20) NULL', // staff invites work only for this phone
    `created_by ${REF} NULL`,
    `used_by ${REF} NULL`,
    'used_at DATETIME NULL',
    'revoked_at DATETIME NULL', // set when the office revokes or replaces the code
    'expires_at DATETIME NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL 30 DAY)',
    'UNIQUE KEY uq_invites_code (code)',
    'KEY idx_invites_office_kind (office_id, kind)',
    fk('invites', 'office_id', 'offices', 'CASCADE'),
    fk('invites', 'landlord_id', 'landlords', 'CASCADE'),
    fk('invites', 'contract_id', 'contracts', 'CASCADE'),
    fk('invites', 'created_by', 'users', 'SET NULL'),
    fk('invites', 'used_by', 'users', 'SET NULL'),
  ]),

  // ------------------------------------------------------------- MAINTENANCE
  table('vendors', [
    `office_id ${REF} NOT NULL`,
    'name VARCHAR(120) NOT NULL',
    'trade VARCHAR(60) NOT NULL',
    'phone VARCHAR(20) NOT NULL',
    'notes TEXT NULL',
    'is_active TINYINT(1) NOT NULL DEFAULT 1',
    fk('vendors', 'office_id', 'offices', 'CASCADE'),
  ]),

  table('maintenance_requests', [
    `office_id ${REF} NOT NULL`,
    `unit_id ${REF} NOT NULL`,
    `contract_id ${REF} NULL`,
    `reported_by ${REF} NULL`,
    "category ENUM('plumbing','electrical','ac','appliances','structural','other') NOT NULL",
    'description TEXT NOT NULL',
    "priority ENUM('low','normal','high') NOT NULL DEFAULT 'normal'",
    "status ENUM('new','seen','in_progress','done','rejected') NOT NULL DEFAULT 'new'",
    `assigned_to ${REF} NULL`, // the office member in charge
    `assigned_vendor_id ${REF} NULL`,
    'seen_at DATETIME NULL',
    `seen_by ${REF} NULL`,
    'started_at DATETIME NULL',
    'status_changed_at DATETIME NULL',
    `status_changed_by ${REF} NULL`,
    `cost ${MONEY} NULL`,
    CURRENCY,
    'closed_at DATETIME NULL',
    'tenant_rating TINYINT UNSIGNED NULL',
    'rated_at DATETIME NULL',
    "source ENUM('tenant','office') NOT NULL DEFAULT 'tenant'", // office = opened by the office (e.g. a phone call)
    `cost_entry_id ${REF} NULL`, // the ledger expense made from the cost
    'KEY idx_maintenance_requests_office_status (office_id, status)',
    fk('maintenance_requests', 'office_id', 'offices', 'CASCADE'),
    fk('maintenance_requests', 'unit_id', 'units', 'CASCADE'),
    fk('maintenance_requests', 'contract_id', 'contracts', 'SET NULL'),
    fk('maintenance_requests', 'reported_by', 'users', 'SET NULL'),
    fk('maintenance_requests', 'assigned_to', 'users', 'SET NULL'),
    fk('maintenance_requests', 'assigned_vendor_id', 'vendors', 'SET NULL'),
  ]),

  table('maintenance_messages', [
    `request_id ${REF} NOT NULL`,
    `sender_id ${REF} NULL`,
    "sender_role ENUM('office','landlord','tenant') NOT NULL DEFAULT 'office'",
    // public: everyone on the request; landlord: office and landlord; internal: office only.
    "visibility ENUM('public','landlord','internal') NOT NULL DEFAULT 'public'",
    'body TEXT NOT NULL',
    fk('maintenance_messages', 'request_id', 'maintenance_requests', 'CASCADE'),
    fk('maintenance_messages', 'sender_id', 'users', 'SET NULL'),
  ]),

  table('maintenance_photos', [
    `request_id ${REF} NOT NULL`,
    'path VARCHAR(255) NOT NULL', // file name inside the uploads directory (never a user-supplied name)
    'size_bytes INT UNSIGNED NULL',
    `uploaded_by ${REF} NULL`,
    fk('maintenance_photos', 'request_id', 'maintenance_requests', 'CASCADE'),
    fk('maintenance_photos', 'uploaded_by', 'users', 'SET NULL'),
  ]),

  // ---------------------------------------------------------------- LISTINGS
  table('listings', [
    `office_id ${REF} NOT NULL`,
    `unit_id ${REF} NOT NULL`,
    'title VARCHAR(160) NOT NULL',
    'description TEXT NOT NULL',
    'ad_license_number VARCHAR(20) NULL',
    'ad_ack_at DATETIME NULL',
    `previous_price ${MONEY} NULL`, // the rent before the latest reduction (shown struck through); cleared when the rent goes up // published without a licence number: when the office declared it is responsible for the licence
    `price ${MONEY} NOT NULL`, // annual rent
    CURRENCY,
    'rega_ad_license VARCHAR(40) NULL', // unused: this app makes no claim about advertising licences
    "status ENUM('draft','pending_review','published','rented','hidden') NOT NULL DEFAULT 'draft'",
    'published_at DATETIME NULL',
    'views_count INT UNSIGNED NOT NULL DEFAULT 0',
    // What the public page shows: a snapshot made for the listing, never the unit label, address or owner.
    'expires_at DATETIME NULL',
    "unit_type VARCHAR(20) NOT NULL DEFAULT 'apartment'",
    "city VARCHAR(80) NOT NULL DEFAULT ''",
    "neighborhood VARCHAR(80) NOT NULL DEFAULT ''",
    'rooms TINYINT UNSIGNED NULL',
    'bathrooms TINYINT UNSIGNED NULL',
    'area_sqm DECIMAL(10,2) NULL',
    'features JSON NULL',
    'admin_hidden TINYINT(1) NOT NULL DEFAULT 0', // hidden by the platform admin: the office cannot publish it again
    'admin_hidden_reason VARCHAR(200) NULL',
    'KEY idx_listings_status_published (status, published_at)',
    'KEY idx_listings_status_expires (status, expires_at)',
    'UNIQUE KEY uq_listings_unit (unit_id)',
    fk('listings', 'office_id', 'offices', 'CASCADE'),
    fk('listings', 'unit_id', 'units', 'CASCADE'),
  ]),

  // The visitor's own contact details (a phone or an email, a nickname at most).
  // Deleted after 90 days by the purge_inquiries cron job.
  table('listing_inquiries', [
    `listing_id ${REF} NOT NULL`,
    `office_id ${REF} NOT NULL`,
    'name VARCHAR(120) NULL',
    'phone VARCHAR(20) NULL',
    'email VARCHAR(190) NULL',
    'message TEXT NULL',
    'visit_date DATE NULL',
    'visit_slot VARCHAR(12) NULL',
    "status ENUM('new','contacted','closed') NOT NULL DEFAULT 'new'",
    'KEY idx_listing_inquiries_created (created_at)',
    'KEY idx_listing_inquiries_listing (listing_id, id)',
    fk('listing_inquiries', 'listing_id', 'listings', 'CASCADE'),
    fk('listing_inquiries', 'office_id', 'offices', 'CASCADE'),
  ]),

  // Office ratings by linked tenants and landlords (services/reviews.js). One per person per office.
  table('office_reviews', [
    `office_id ${REF} NOT NULL`,
    `user_id ${REF} NOT NULL`,
    "role ENUM('tenant','landlord') NOT NULL",
    'rating TINYINT UNSIGNED NOT NULL',
    'comment VARCHAR(300) NULL',
    "comment_status ENUM('none','pending','approved','rejected') NOT NULL DEFAULT 'none'",
    `moderated_by ${REF} NULL`,
    'moderated_at DATETIME NULL',
    'UNIQUE KEY uq_office_reviews (office_id, user_id)',
    'KEY idx_office_reviews_status (comment_status, updated_at)',
    fk('office_reviews', 'office_id', 'offices', 'CASCADE'),
    fk('office_reviews', 'user_id', 'users', 'CASCADE'),
    fk('office_reviews', 'moderated_by', 'users', 'SET NULL'),
  ]),

  // Abuse reports from the public page, handled by the platform admin. No reporter data is kept.
  table('listing_reports', [
    `listing_id ${REF} NOT NULL`,
    "reason ENUM('spam','wrong_info','fake','other') NOT NULL",
    'note VARCHAR(300) NULL',
    "status ENUM('open','dismissed','actioned') NOT NULL DEFAULT 'open'",
    `handled_by ${REF} NULL`,
    'handled_at DATETIME NULL',
    'KEY idx_listing_reports_status (status, id)',
    fk('listing_reports', 'listing_id', 'listings', 'CASCADE'),
    fk('listing_reports', 'handled_by', 'users', 'SET NULL'),
  ]),

  table('listing_views', [
    `listing_id ${REF} NOT NULL`,
    'day DATE NOT NULL',
    'views INT UNSIGNED NOT NULL DEFAULT 0',
    'UNIQUE KEY uq_listing_views (listing_id, day)',
    fk('listing_views', 'listing_id', 'listings', 'CASCADE'),
  ]),

  // ------------------------------------------------------------------- MONEY
  // Promo codes: percent (basis points) or a fixed amount, valid window, max
  // redemptions, applicable plans (JSON list of plan ids, NULL = all).
  table('promo_codes', [
    'code VARCHAR(30) NOT NULL',
    "discount_type ENUM('percent','fixed') NOT NULL",
    'percent_bp INT UNSIGNED NULL', // 1000 = 10.00%
    `fixed_amount ${MONEY} NULL`,
    CURRENCY,
    'valid_from DATETIME NULL',
    'valid_to DATETIME NULL',
    'max_redemptions INT UNSIGNED NULL',
    'plan_ids JSON NULL',
    'is_active TINYINT(1) NOT NULL DEFAULT 1',
    'note VARCHAR(200) NULL',
    `created_by ${REF} NULL`,
    'UNIQUE KEY uq_promo_codes_code (code)',
    fk('promo_codes', 'created_by', 'users', 'SET NULL'),
  ]),

  // Every activation traces to a paid order. Amounts are the snapshot shown
  // before payment (VAT-exclusive subtotal, discount, VAT, total).
  table('orders', [
    `office_id ${REF} NOT NULL`,
    `plan_id ${REF} NULL`,
    'plan_code VARCHAR(30) NOT NULL',
    "billing_interval ENUM('monthly','yearly') NOT NULL",
    "method ENUM('moyasar','bank_transfer') NOT NULL",
    "status ENUM('pending','paid','failed','expired') NOT NULL DEFAULT 'pending'",
    'suspicious TINYINT(1) NOT NULL DEFAULT 0', // a payment that did not match the order
    'fail_reason VARCHAR(40) NULL',
    `subtotal ${MONEY} NOT NULL`,
    `discount ${MONEY} NOT NULL DEFAULT 0`,
    'vat_rate_bp SMALLINT UNSIGNED NOT NULL',
    `vat_amount ${MONEY} NOT NULL`,
    `total ${MONEY} NOT NULL`,
    CURRENCY,
    `promo_id ${REF} NULL`,
    'promo_code VARCHAR(30) NULL',
    `created_by ${REF} NULL`,
    'expires_at DATETIME NOT NULL',
    'paid_at DATETIME NULL',
    `invoice_id ${REF} NULL`,
    'auto_renew TINYINT(1) NOT NULL DEFAULT 0', // card order: save the card for automatic renewal; renewal order: charged from the saved card
    "origin ENUM('office','auto_renew') NOT NULL DEFAULT 'office'",
    'KEY idx_orders_office_status (office_id, status)',
    'KEY idx_orders_status_expires (status, expires_at)',
    fk('orders', 'office_id', 'offices', 'CASCADE'),
    fk('orders', 'plan_id', 'plans', 'SET NULL'),
    fk('orders', 'promo_id', 'promo_codes', 'SET NULL'),
    fk('orders', 'created_by', 'users', 'SET NULL'),
  ]),

  // One row per period an office has (history); the newest row is current.
  table('subscriptions', [
    `office_id ${REF} NOT NULL`,
    `plan_id ${REF} NULL`,
    "status ENUM('trialing','active','past_due','canceled','expired') NOT NULL",
    "billing_interval ENUM('monthly','yearly') NOT NULL DEFAULT 'monthly'",
    'period_start DATETIME NOT NULL',
    'period_end DATETIME NOT NULL',
    'cancel_at_period_end TINYINT(1) NOT NULL DEFAULT 0',
    `price ${MONEY} NOT NULL DEFAULT 0`, // VAT-exclusive plan price of this period
    CURRENCY,
    `order_id ${REF} NULL`,
    'ended_reason VARCHAR(30) NULL',
    'KEY idx_subscriptions_office (office_id, id)',
    'KEY idx_subscriptions_status_end (status, period_end)',
    fk('subscriptions', 'office_id', 'offices', 'CASCADE'),
    fk('subscriptions', 'plan_id', 'plans', 'SET NULL'),
    fk('subscriptions', 'order_id', 'orders', 'SET NULL'),
  ]),

  // Invoices and credit notes: a snapshot (seller, buyer nickname, lines,
  // discount, VAT, total). Credit notes have negative amounts and their own sequence.
  table('subscription_invoices', [
    `office_id ${REF} NOT NULL`,
    `subscription_id ${REF} NULL`,
    `order_id ${REF} NULL`,
    "kind ENUM('invoice','credit_note') NOT NULL DEFAULT 'invoice'",
    `credit_for_id ${REF} NULL`,
    'invoice_no VARCHAR(30) NOT NULL',
    "status ENUM('issued','credited') NOT NULL DEFAULT 'issued'",
    'doc_title VARCHAR(60) NOT NULL',
    'seller_json JSON NOT NULL',
    'buyer_name VARCHAR(150) NOT NULL',
    'lines_json JSON NOT NULL',
    `subtotal ${MONEY} NOT NULL`,
    `discount ${MONEY} NOT NULL DEFAULT 0`,
    'vat_rate_bp SMALLINT UNSIGNED NOT NULL',
    `vat_amount ${MONEY} NOT NULL`,
    `total ${MONEY} NOT NULL`,
    CURRENCY,
    'reason VARCHAR(200) NULL',
    'issued_at DATETIME NOT NULL',
    `issued_by ${REF} NULL`,
    'UNIQUE KEY uq_subscription_invoices_no (invoice_no)',
    'KEY idx_subscription_invoices_office (office_id, id)',
    fk('subscription_invoices', 'office_id', 'offices', 'CASCADE'),
    fk('subscription_invoices', 'subscription_id', 'subscriptions', 'SET NULL'),
    fk('subscription_invoices', 'order_id', 'orders', 'SET NULL'),
  ]),

  // Gap-free numbering: the counter row is locked inside the issuing transaction.
  table('invoice_counters', [
    'series CHAR(3) NOT NULL',
    'year SMALLINT UNSIGNED NOT NULL',
    'last_number INT UNSIGNED NOT NULL DEFAULT 0',
    'UNIQUE KEY uq_invoice_counters (series, year)',
  ]),

  // What we keep of a payment: its id, status, amount and (if the provider
  // returns it) the last 4 digits. Never card data, never the raw payload.
  table('platform_payments', [
    `office_id ${REF} NOT NULL`,
    `order_id ${REF} NULL`,
    `invoice_id ${REF} NULL`,
    "provider ENUM('moyasar','bank_transfer','manual') NOT NULL",
    'provider_ref VARCHAR(80) NOT NULL',
    `amount ${MONEY} NOT NULL`,
    CURRENCY,
    "status ENUM('pending','paid','failed','refunded','expired') NOT NULL DEFAULT 'pending'",
    'card_last4 CHAR(4) NULL',
    `confirmed_by ${REF} NULL`,
    'UNIQUE KEY uq_platform_payments_ref (provider, provider_ref)',
    'KEY idx_platform_payments_office (office_id, id)',
    fk('platform_payments', 'office_id', 'offices', 'CASCADE'),
    fk('platform_payments', 'order_id', 'orders', 'SET NULL'),
    fk('platform_payments', 'invoice_id', 'subscription_invoices', 'SET NULL'),
    fk('platform_payments', 'confirmed_by', 'users', 'SET NULL'),
  ]),

  // A code is reserved when an order is created (counted at once, so parallel
  // orders cannot pass the maximum), marked redeemed when the order is paid
  // and deleted when the order fails or expires. One row per office and code.
  table('promo_usages', [
    `promo_id ${REF} NOT NULL`,
    `office_id ${REF} NOT NULL`,
    `order_id ${REF} NULL`,
    "status ENUM('reserved','redeemed') NOT NULL DEFAULT 'reserved'",
    'UNIQUE KEY uq_promo_usages (promo_id, office_id)',
    fk('promo_usages', 'promo_id', 'promo_codes', 'CASCADE'),
    fk('promo_usages', 'office_id', 'offices', 'CASCADE'),
    fk('promo_usages', 'order_id', 'orders', 'SET NULL'),
  ]),

  // Bank transfer option: a reference typed by the office and an optional
  // receipt image; the platform admin approves or rejects.
  table('bank_transfers', [
    `office_id ${REF} NOT NULL`,
    `order_id ${REF} NOT NULL`,
    'reference VARCHAR(40) NOT NULL',
    'receipt_path VARCHAR(80) NULL',
    "status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending'",
    `submitted_by ${REF} NULL`,
    `decided_by ${REF} NULL`,
    'decided_at DATETIME NULL',
    'decision_note VARCHAR(200) NULL',
    'KEY idx_bank_transfers_status (status, id)',
    'UNIQUE KEY uq_bank_transfers_order (order_id)',
    fk('bank_transfers', 'office_id', 'offices', 'CASCADE'),
    fk('bank_transfers', 'order_id', 'orders', 'CASCADE'),
    fk('bank_transfers', 'submitted_by', 'users', 'SET NULL'),
    fk('bank_transfers', 'decided_by', 'users', 'SET NULL'),
  ]),

  // ------------------------------------------------ NOTIFICATIONS AND MESSAGING
  table('reminders', [
    `contract_id ${REF} NOT NULL`,
    `office_id ${REF} NOT NULL`,
    `user_id ${REF} NOT NULL`,
    "kind ENUM('rent_change_deadline','decision_deadline','end_30','end_7','payment_due','payment_late') NOT NULL",
    'remind_on DATE NOT NULL',
    'sent_at DATETIME NULL',
    "status ENUM('scheduled','sent','skipped','failed') NOT NULL DEFAULT 'scheduled'",
    'UNIQUE KEY uq_reminders (contract_id, user_id, kind, remind_on)',
    'KEY idx_reminders_remind_status (remind_on, status)',
    'KEY idx_reminders_office (office_id)',
    fk('reminders', 'contract_id', 'contracts', 'CASCADE'),
    fk('reminders', 'office_id', 'offices', 'CASCADE'),
    fk('reminders', 'user_id', 'users', 'CASCADE'),
  ]),

  // One row per person per reminder. Text holds nicknames, dates and amounts
  // only. dedupe_key makes the reminder job safe to run twice.
  table('notifications', [
    `user_id ${REF} NOT NULL`,
    `office_id ${REF} NULL`,
    'kind VARCHAR(40) NULL',
    'title VARCHAR(160) NOT NULL',
    'body TEXT NOT NULL',
    'link VARCHAR(255) NULL',
    `contract_id ${REF} NULL`,
    'dedupe_key VARCHAR(190) NULL',
    'entity_type VARCHAR(50) NULL',
    'entity_id BIGINT UNSIGNED NULL',
    'read_at DATETIME NULL',
    'KEY idx_notifications_user_read (user_id, read_at)',
    'UNIQUE KEY uq_notifications_dedupe (dedupe_key)',
    'KEY idx_notifications_office_created (office_id, created_at)',
    fk('notifications', 'user_id', 'users', 'CASCADE'),
  ]),

  // Sending one notification on one outside channel (email, WhatsApp,
  // Telegram). Never holds the message text, an address or a secret.
  table('delivery_log', [
    `notification_id ${REF} NOT NULL`,
    `office_id ${REF} NULL`,
    "channel ENUM('email','whatsapp','telegram','push') NOT NULL",
    "status ENUM('pending','sent','failed','skipped') NOT NULL DEFAULT 'pending'",
    'error_code VARCHAR(40) NULL',
    'attempts TINYINT UNSIGNED NOT NULL DEFAULT 0',
    'next_retry_at DATETIME NULL',
    'sent_at DATETIME NULL',
    'UNIQUE KEY uq_delivery_log (notification_id, channel)',
    'KEY idx_delivery_log_due (status, next_retry_at)',
    'KEY idx_delivery_log_office (office_id, created_at)',
    fk('delivery_log', 'notification_id', 'notifications', 'CASCADE'),
  ]),

  // Per office: which reminders go out and how many days before (or after).
  table('reminder_rules', [
    `office_id ${REF} NOT NULL`,
    "kind ENUM('decision_60','rent_change_90','payment_due','payment_late','contract_ended') NOT NULL",
    'days_before JSON NOT NULL',
    'enabled TINYINT(1) NOT NULL DEFAULT 1',
    `updated_by ${REF} NULL`,
    'UNIQUE KEY uq_reminder_rules (office_id, kind)',
    fk('reminder_rules', 'office_id', 'offices', 'CASCADE'),
    fk('reminder_rules', 'updated_by', 'users', 'SET NULL'),
  ]),

  // Per office WhatsApp / Telegram credentials, sealed with SECRET_BOX_KEY.
  // public_json holds non-secret settings (template name, bot user name).
  table('channel_settings', [
    `office_id ${REF} NOT NULL`,
    "channel ENUM('whatsapp','telegram') NOT NULL",
    "provider VARCHAR(30) NOT NULL DEFAULT 'meta'",
    'config_sealed VARBINARY(4096) NOT NULL',
    'public_json JSON NULL',
    'webhook_secret_hash CHAR(64) NULL', // sha256 of the Telegram webhook path secret
    'enabled TINYINT(1) NOT NULL DEFAULT 1',
    `updated_by ${REF} NULL`,
    'UNIQUE KEY uq_channel_settings (office_id, channel)',
    'KEY idx_channel_settings_webhook (webhook_secret_hash)',
    fk('channel_settings', 'office_id', 'offices', 'CASCADE'),
    fk('channel_settings', 'updated_by', 'users', 'SET NULL'),
  ]),

  // A person's verified addresses for outside channels.
  table('user_contacts', [
    `user_id ${REF} NOT NULL`,
    'whatsapp_e164 VARCHAR(20) NULL',
    'whatsapp_verified_at DATETIME NULL',
    'whatsapp_pending VARCHAR(20) NULL', // a new number waiting for its SMS code
    'telegram_chat_id VARCHAR(32) NULL',
    'telegram_verified_at DATETIME NULL',
    'telegram_code_hash CHAR(64) NULL', // sha256 of the one-time link code
    'telegram_code_expires_at DATETIME NULL',
    'UNIQUE KEY uq_user_contacts_user (user_id)',
    'KEY idx_user_contacts_tg_code (telegram_code_hash)',
    fk('user_contacts', 'user_id', 'users', 'CASCADE'),
  ]),

  // A person's devices for push notifications (Web Push). One user, never an
  // office: the endpoint comes from a known push service and is stored with
  // its two public keys; nothing else about the device beyond a short label.
  table('push_subscriptions', [
    `user_id ${REF} NOT NULL`,
    'endpoint_hash CHAR(64) NOT NULL',
    'endpoint VARCHAR(1000) NOT NULL',
    'p256dh VARCHAR(100) NOT NULL',
    'auth VARCHAR(40) NOT NULL',
    'device VARCHAR(40) NULL',
    'failures TINYINT UNSIGNED NOT NULL DEFAULT 0',
    'last_ok_at DATETIME NULL',
    'UNIQUE KEY uq_push_subscriptions_endpoint (endpoint_hash)',
    'KEY idx_push_subscriptions_user (user_id)',
    fk('push_subscriptions', 'user_id', 'users', 'CASCADE'),
  ]),

  table('notification_log', [
    `user_id ${REF} NULL`,
    "channel ENUM('site','email','whatsapp','telegram','sms') NOT NULL",
    'template VARCHAR(60) NOT NULL',
    "status ENUM('sent','failed') NOT NULL",
    'provider_ref VARCHAR(120) NULL',
    'error VARCHAR(255) NULL',
    'attempts TINYINT UNSIGNED NOT NULL DEFAULT 1',
    fk('notification_log', 'user_id', 'users', 'SET NULL'),
  ]),

  table('message_templates', [
    // NULL office_id means the platform default.
    `office_id ${REF} NULL`,
    'code VARCHAR(60) NOT NULL',
    "channel ENUM('site','email','whatsapp','telegram','sms') NOT NULL",
    'body_ar TEXT NOT NULL',
    'KEY idx_message_templates_code (code, channel)',
    fk('message_templates', 'office_id', 'offices', 'CASCADE'),
  ]),

  table('conversations', [
    `office_id ${REF} NOT NULL`,
    'subject VARCHAR(160) NULL',
    `with_user_id ${REF} NULL`,
    `contract_id ${REF} NULL`, // one thread per contract
    'office_muted TINYINT(1) NOT NULL DEFAULT 0', // office staff get no notifications while muted
    'last_message_at DATETIME NULL',
    'UNIQUE KEY uq_conversations_contract (contract_id)',
    fk('conversations', 'office_id', 'offices', 'CASCADE'),
    fk('conversations', 'with_user_id', 'users', 'CASCADE'),
    fk('conversations', 'contract_id', 'contracts', 'CASCADE'),
  ]),

  table('messages', [
    `conversation_id ${REF} NOT NULL`,
    `sender_id ${REF} NULL`,
    "sender_role ENUM('office','landlord','tenant') NOT NULL DEFAULT 'office'",
    'body TEXT NOT NULL',
    'read_at DATETIME NULL',
    'deleted_at DATETIME NULL', // soft delete by the author within 5 minutes
    'KEY idx_messages_conversation (conversation_id, id)',
    fk('messages', 'conversation_id', 'conversations', 'CASCADE'),
    fk('messages', 'sender_id', 'users', 'SET NULL'),
  ]),

  // The last message each participant has seen in a thread (unread counts).
  table('message_reads', [
    `user_id ${REF} NOT NULL`,
    `conversation_id ${REF} NOT NULL`,
    `last_read_id ${REF} NOT NULL DEFAULT 0`,
    'UNIQUE KEY uq_message_reads (user_id, conversation_id)',
    fk('message_reads', 'user_id', 'users', 'CASCADE'),
    fk('message_reads', 'conversation_id', 'conversations', 'CASCADE'),
  ]),

  table('tickets', [
    `office_id ${REF} NOT NULL`,
    `opened_by ${REF} NULL`,
    'subject VARCHAR(160) NOT NULL',
    "priority ENUM('low','normal','high') NOT NULL DEFAULT 'normal'",
    "status ENUM('open','pending','closed') NOT NULL DEFAULT 'open'",
    'ticket_no VARCHAR(20) NOT NULL',
    'first_response_at DATETIME NULL',
    'closed_at DATETIME NULL',
    'UNIQUE KEY uq_tickets_no (ticket_no)',
    fk('tickets', 'office_id', 'offices', 'CASCADE'),
    fk('tickets', 'opened_by', 'users', 'SET NULL'),
  ]),

  table('ticket_messages', [
    `ticket_id ${REF} NOT NULL`,
    `sender_id ${REF} NULL`,
    'body TEXT NOT NULL',
    'is_internal TINYINT(1) NOT NULL DEFAULT 0',
    fk('ticket_messages', 'ticket_id', 'tickets', 'CASCADE'),
    fk('ticket_messages', 'sender_id', 'users', 'SET NULL'),
  ]),

  table('contact_messages', [
    'name VARCHAR(120) NOT NULL',
    'phone VARCHAR(20) NULL',
    'email VARCHAR(190) NULL',
    'message TEXT NOT NULL',
    'handled_at DATETIME NULL',
  ]),

  table('waitlist', [
    'contact VARCHAR(120) NOT NULL',
    "kind ENUM('office','landlord','tenant') NOT NULL",
    'city VARCHAR(80) NULL',
    'note VARCHAR(255) NULL',
  ]),

  // ------------------------------------------------- OPERATIONS AND CONTENT
  table('audit_logs', [
    `office_id ${REF} NULL`,
    `actor_id ${REF} NULL`,
    'action VARCHAR(60) NOT NULL',
    'entity_type VARCHAR(50) NOT NULL',
    'entity_id BIGINT UNSIGNED NULL',
    'before_json JSON NULL',
    'after_json JSON NULL',
    'ip VARCHAR(45) NULL',
    'KEY idx_audit_logs_office_created (office_id, created_at)',
    fk('audit_logs', 'office_id', 'offices', 'SET NULL'),
    fk('audit_logs', 'actor_id', 'users', 'SET NULL'),
  ]),

  table('staff_activity', [
    `user_id ${REF} NOT NULL`,
    `office_id ${REF} NOT NULL`,
    'minute_utc DATETIME NOT NULL',
    'page VARCHAR(120) NOT NULL',
    'ip VARCHAR(45) NULL',
    'UNIQUE KEY uq_staff_activity (user_id, minute_utc)',
    'KEY idx_staff_activity_office_minute (office_id, minute_utc)',
    fk('staff_activity', 'user_id', 'users', 'CASCADE'),
    fk('staff_activity', 'office_id', 'offices', 'CASCADE'),
  ]),

  // Bookkeeping of an office (services/accounting.js). Rent received comes from
  // payment_entries; this table holds the other movements: expenses (charged
  // to a landlord or to the office), payouts to landlords and other income.
  // The app never moves money: a row only records what the office did.
  // A wrong row is voided (voided_at, reason), never deleted.
  table('ledger_entries', [
    `office_id ${REF} NOT NULL`,
    "kind ENUM('expense','owner_payout','income') NOT NULL",
    'category VARCHAR(30) NOT NULL',
    'entry_date DATE NOT NULL',
    `amount ${MONEY} NOT NULL`,
    CURRENCY,
    `landlord_id ${REF} NULL`,
    `unit_id ${REF} NULL`,
    `maintenance_request_id ${REF} NULL`,
    'description VARCHAR(160) NULL',
    `created_by ${REF} NULL`,
    'voided_at DATETIME NULL',
    `voided_by ${REF} NULL`,
    'void_reason VARCHAR(200) NULL',
    'KEY idx_ledger_office_date (office_id, entry_date)',
    'KEY idx_ledger_office_landlord (office_id, landlord_id, entry_date)',
    fk('ledger_entries', 'office_id', 'offices', 'CASCADE'),
    fk('ledger_entries', 'landlord_id', 'landlords', 'SET NULL'),
    fk('ledger_entries', 'unit_id', 'units', 'SET NULL'),
    fk('ledger_entries', 'maintenance_request_id', 'maintenance_requests', 'SET NULL'),
    fk('ledger_entries', 'created_by', 'users', 'SET NULL'),
    fk('ledger_entries', 'voided_by', 'users', 'SET NULL'),
  ]),

  // Prospective tenants of an office, from the first inquiry until the lease
  // is registered on Ejar (services/leads.js). A short label of what they
  // want, an optional contact nickname and phone; never an ID number.
  table('leads', [
    `office_id ${REF} NOT NULL`,
    'label VARCHAR(80) NOT NULL',
    'contact_label VARCHAR(60) NULL',
    'phone VARCHAR(20) NULL',
    "stage ENUM('new','contacted','viewing','awaiting_ejar','won','lost') NOT NULL DEFAULT 'new'",
    "source ENUM('listing','office_page','phone','walk_in','referral','other') NOT NULL DEFAULT 'other'",
    `listing_id ${REF} NULL`,
    `inquiry_id ${REF} NULL`,
    `unit_id ${REF} NULL`,
    `budget ${MONEY} NULL`,
    CURRENCY,
    'next_date DATE NULL',
    'note VARCHAR(500) NULL',
    `assigned_to ${REF} NULL`,
    `created_by ${REF} NULL`,
    'stage_changed_at DATETIME NULL',
    'closed_at DATETIME NULL',
    'UNIQUE KEY uq_leads_inquiry (inquiry_id)',
    'KEY idx_leads_office_stage (office_id, stage)',
    fk('leads', 'office_id', 'offices', 'CASCADE'),
    fk('leads', 'listing_id', 'listings', 'SET NULL'),
    fk('leads', 'inquiry_id', 'listing_inquiries', 'SET NULL'),
    fk('leads', 'unit_id', 'units', 'SET NULL'),
    fk('leads', 'assigned_to', 'users', 'SET NULL'),
    fk('leads', 'created_by', 'users', 'SET NULL'),
  ]),

  table('office_tasks', [
    `office_id ${REF} NOT NULL`,
    'title VARCHAR(160) NOT NULL',
    'description TEXT NULL',
    `assigned_to ${REF} NULL`,
    'due_date DATE NULL',
    'entity_type VARCHAR(50) NULL', // 'contract' | 'unit' | 'maintenance'
    'entity_id BIGINT UNSIGNED NULL',
    "status ENUM('todo','doing','done') NOT NULL DEFAULT 'todo'",
    'completed_at DATETIME NULL',
    `created_by ${REF} NULL`,
    'KEY idx_office_tasks_office_status (office_id, status)',
    fk('office_tasks', 'office_id', 'offices', 'CASCADE'),
    fk('office_tasks', 'assigned_to', 'users', 'SET NULL'),
    fk('office_tasks', 'created_by', 'users', 'SET NULL'),
  ]),

  table('internal_notes', [
    `office_id ${REF} NOT NULL`,
    'entity_type VARCHAR(50) NOT NULL',
    'entity_id BIGINT UNSIGNED NOT NULL',
    `author_id ${REF} NULL`,
    'body TEXT NOT NULL',
    fk('internal_notes', 'office_id', 'offices', 'CASCADE'),
    fk('internal_notes', 'author_id', 'users', 'SET NULL'),
  ]),

  table('blog_posts', [
    'slug VARCHAR(160) NOT NULL',
    'title_ar VARCHAR(200) NOT NULL',
    'excerpt_ar VARCHAR(500) NULL',
    'body_ar MEDIUMTEXT NOT NULL',
    'cover_path VARCHAR(255) NULL',
    "status ENUM('draft','published') NOT NULL DEFAULT 'draft'",
    'published_at DATETIME NULL',
    'views INT UNSIGNED NOT NULL DEFAULT 0',
    'meta_title VARCHAR(160) NULL',
    'meta_description VARCHAR(300) NULL',
    'needs_review TINYINT(1) NOT NULL DEFAULT 0', // flagged "needs review before publishing"
    'UNIQUE KEY uq_blog_posts_slug (slug)',
  ]),

  table('testimonials', [
    `office_id ${REF} NULL`,
    'author_name VARCHAR(120) NOT NULL',
    'author_title VARCHAR(120) NULL',
    'body_ar TEXT NOT NULL',
    'rating TINYINT UNSIGNED NULL',
    "status ENUM('pending','approved','hidden') NOT NULL DEFAULT 'pending'",
    fk('testimonials', 'office_id', 'offices', 'SET NULL'),
  ]),

  table('faqs', [
    'question_ar VARCHAR(255) NOT NULL',
    'answer_ar TEXT NOT NULL',
    'sort_order INT NOT NULL DEFAULT 0',
    'is_active TINYINT(1) NOT NULL DEFAULT 1',
  ]),

  table('settings', [
    'setting_key VARCHAR(80) NOT NULL',
    'setting_value TEXT NULL',
    'is_secret TINYINT(1) NOT NULL DEFAULT 0',
    'UNIQUE KEY uq_settings_key (setting_key)',
  ]),

  // Aggregate counts only: never an IP address or a visitor identifier.
  // Dimension columns use '' for "unknown" instead of NULL, because MySQL
  // treats NULLs as distinct in a unique key and the daily upsert would
  // create duplicate rows.
  table('page_views', [
    'day DATE NOT NULL',
    'path VARCHAR(160) NOT NULL',
    "country VARCHAR(2) NOT NULL DEFAULT ''",
    "device VARCHAR(20) NOT NULL DEFAULT ''",
    "referrer_host VARCHAR(120) NOT NULL DEFAULT ''",
    'views INT UNSIGNED NOT NULL DEFAULT 0',
    'UNIQUE KEY uq_page_views (day, path, country, device, referrer_host)',
    'KEY idx_page_views_day (day)',
  ]),

  table('cron_runs', [
    'job_name VARCHAR(60) NOT NULL',
    'started_at DATETIME NOT NULL',
    'finished_at DATETIME NULL',
    'duration_ms INT UNSIGNED NULL',
    'processed INT NOT NULL DEFAULT 0',
    "status ENUM('running','ok','failed') NOT NULL DEFAULT 'running'",
    'error TEXT NULL',
  ]),

  // One row per backup run (file name, size, checksum of the encrypted file, a short error code). No row data.
  table('backups', [
    'path VARCHAR(255) NULL', // legacy column of the first skeleton; unused
    'filename VARCHAR(80) NULL',
    'size_bytes BIGINT UNSIGNED NULL',
    'sha256 CHAR(64) NULL',
    'tables_count INT UNSIGNED NULL',
    "trigger_kind ENUM('scheduled','manual') NOT NULL DEFAULT 'scheduled'",
    "status ENUM('running','ok','failed') NOT NULL DEFAULT 'running'",
    'error TEXT NULL', // legacy column of the first skeleton; unused
    'error_code VARCHAR(60) NULL',
    'KEY idx_backups_created (created_at)',
  ]),

  // The monthly platform summary: counts only, one row per Riyadh month.
  table('platform_reports', [
    'period CHAR(7) NOT NULL',
    'report_json JSON NOT NULL',
    'UNIQUE KEY uq_platform_reports_period (period)',
  ]),

  table('feature_flags', [
    'flag_key VARCHAR(60) NOT NULL',
    'is_enabled TINYINT(1) NOT NULL DEFAULT 0',
    'note VARCHAR(255) NULL',
    'UNIQUE KEY uq_feature_flags_key (flag_key)',
  ]),
];

// Columns and indexes added after a table first shipped. CREATE TABLE above
// already includes them for new databases; ensureSchema() adds them to older
// databases that are missing them.
const COLUMN_ADDITIONS = [
  { table: 'users', column: 'password_hash', definition: 'VARCHAR(100) NULL AFTER twofa_backup_codes' },
  { table: 'users', column: 'admin_sections', definition: 'VARCHAR(255) NULL AFTER password_hash' },
  { table: 'offices', column: 'custom_domain', definition: 'VARCHAR(253) NULL AFTER public_description' },
  { table: 'plans', column: 'custom_domain', definition: "ENUM('none','addon','included') NOT NULL DEFAULT 'none' AFTER features" },
  { table: 'plans', column: 'audit_level', definition: "ENUM('basic','full') NOT NULL DEFAULT 'full' AFTER custom_domain" },
  { table: 'plans', column: 'support_level', definition: "ENUM('email','email_whatsapp','priority') NOT NULL DEFAULT 'email' AFTER audit_level" },
  { table: 'offices', column: 'public_slug', definition: 'VARCHAR(40) NULL AFTER listings_banned' },
  { table: 'offices', column: 'public_page_enabled', definition: 'TINYINT(1) NOT NULL DEFAULT 0 AFTER public_slug' },
  { table: 'offices', column: 'public_description', definition: 'VARCHAR(300) NULL AFTER public_page_enabled' },
  { table: 'offices', column: 'verification', definition: "ENUM('pending','approved','rejected') NOT NULL DEFAULT 'approved' AFTER custom_domain" },
  { table: 'offices', column: 'verification_note', definition: 'VARCHAR(200) NULL AFTER verification' },
  { table: 'offices', column: 'verified_at', definition: 'DATETIME NULL AFTER verification_note' },
  { table: 'offices', column: 'verified_by', definition: 'BIGINT UNSIGNED NULL AFTER verified_at' },
  { table: 'offices', column: 'terms_accepted_at', definition: 'DATETIME NULL AFTER verified_by' },
  { table: 'backups', column: 'filename', definition: 'VARCHAR(80) NULL AFTER path' },
  { table: 'backups', column: 'sha256', definition: 'CHAR(64) NULL AFTER size_bytes' },
  { table: 'backups', column: 'tables_count', definition: 'INT UNSIGNED NULL AFTER sha256' },
  { table: 'backups', column: 'trigger_kind', definition: "ENUM('scheduled','manual') NOT NULL DEFAULT 'scheduled' AFTER tables_count" },
  { table: 'backups', column: 'error_code', definition: 'VARCHAR(60) NULL AFTER error' },
  // Off-site copy (Nov 2026): uploaded, failed (short code) or NULL when not set up.
  { table: 'backups', column: 'offsite_status', definition: "ENUM('ok','failed') NULL AFTER error_code" },
  { table: 'backups', column: 'offsite_error', definition: 'VARCHAR(40) NULL AFTER offsite_status' },
  { table: 'users', column: 'twofa_backup_codes', definition: 'JSON NULL AFTER twofa_enabled' },
  { table: 'otp_codes', column: 'ip', definition: 'VARCHAR(45) NULL AFTER consumed_at' },
  { table: 'invites', column: 'revoked_at', definition: 'DATETIME NULL AFTER used_at' },
  { table: 'contracts', column: 'tenant_label', definition: 'VARCHAR(120) NULL AFTER unit_id' },
  { table: 'contracts', column: 'terminated_at', definition: 'DATETIME NULL AFTER rent_change_deadline' },
  { table: 'contracts', column: 'terminated_reason', definition: 'VARCHAR(255) NULL AFTER terminated_at' },
  { table: 'contracts', column: 'renewed_at', definition: 'DATETIME NULL AFTER terminated_reason' },
  { table: 'contracts', column: 'renewed_to_id', definition: 'BIGINT UNSIGNED NULL AFTER renewed_at' },
  { table: 'contracts', column: 'renewed_from_id', definition: 'BIGINT UNSIGNED NULL AFTER renewed_to_id' },
  { table: 'contract_payments', column: 'reported_at', definition: 'DATETIME NULL AFTER paid_at' },
  { table: 'contract_payments', column: 'reported_by', definition: 'BIGINT UNSIGNED NULL AFTER reported_at' },
  { table: 'contract_payments', column: 'report_receipt', definition: 'VARCHAR(64) NULL AFTER reported_by' },
  { table: 'contract_payments', column: 'paid_amount', definition: 'DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER paid_at' },
  { table: 'plans', column: 'max_photos', definition: 'INT UNSIGNED NULL AFTER max_ai_reads_monthly' },
  { table: 'plans', column: 'is_public', definition: 'TINYINT(1) NOT NULL DEFAULT 1 AFTER max_photos' },
  { table: 'promo_codes', column: 'currency', definition: "CHAR(3) NOT NULL DEFAULT 'SAR' AFTER fixed_amount" },
  { table: 'plans', column: 'max_listings', definition: 'INT UNSIGNED NULL DEFAULT 5 AFTER max_photos' },
  { table: 'offices', column: 'listings_banned', definition: 'TINYINT(1) NOT NULL DEFAULT 0 AFTER subscription_ends_at' },
  { table: 'listings', column: 'expires_at', definition: 'DATETIME NULL AFTER views_count' },
  { table: 'listings', column: 'unit_type', definition: "VARCHAR(20) NOT NULL DEFAULT 'apartment' AFTER expires_at" },
  { table: 'listings', column: 'city', definition: "VARCHAR(80) NOT NULL DEFAULT '' AFTER unit_type" },
  { table: 'listings', column: 'neighborhood', definition: "VARCHAR(80) NOT NULL DEFAULT '' AFTER city" },
  { table: 'listings', column: 'rooms', definition: 'TINYINT UNSIGNED NULL AFTER neighborhood' },
  { table: 'listings', column: 'bathrooms', definition: 'TINYINT UNSIGNED NULL AFTER rooms' },
  { table: 'listings', column: 'area_sqm', definition: 'DECIMAL(10,2) NULL AFTER bathrooms' },
  { table: 'listings', column: 'features', definition: 'JSON NULL AFTER area_sqm' },
  { table: 'listings', column: 'admin_hidden', definition: 'TINYINT(1) NOT NULL DEFAULT 0 AFTER features' },
  { table: 'listings', column: 'admin_hidden_reason', definition: 'VARCHAR(200) NULL AFTER admin_hidden' },
  { table: 'listing_inquiries', column: 'email', definition: 'VARCHAR(190) NULL AFTER phone' },
  { table: 'listing_inquiries', column: 'visit_date', definition: 'DATE NULL AFTER message' },
  { table: 'listing_inquiries', column: 'visit_slot', definition: 'VARCHAR(12) NULL AFTER visit_date' },
  { table: 'listings', column: 'ad_license_number', definition: 'VARCHAR(20) NULL AFTER description' },
  { table: 'unit_photos', column: 'thumb_path', definition: 'VARCHAR(255) NULL AFTER is_cover' },
  { table: 'unit_photos', column: 'size_bytes', definition: 'INT UNSIGNED NULL AFTER thumb_path' },
  { table: 'blog_posts', column: 'meta_title', definition: 'VARCHAR(160) NULL AFTER views' },
  { table: 'blog_posts', column: 'meta_description', definition: 'VARCHAR(300) NULL AFTER meta_title' },
  { table: 'blog_posts', column: 'needs_review', definition: 'TINYINT(1) NOT NULL DEFAULT 0 AFTER meta_description' },
  { table: 'invites', column: 'phone', definition: 'VARCHAR(20) NULL AFTER role_hint' },
  { table: 'invites', column: 'email', definition: 'VARCHAR(190) NULL AFTER phone' },
  { table: 'maintenance_requests', column: 'assigned_to', definition: 'BIGINT UNSIGNED NULL AFTER priority' },
  { table: 'maintenance_requests', column: 'seen_at', definition: 'DATETIME NULL AFTER assigned_vendor_id' },
  { table: 'maintenance_requests', column: 'seen_by', definition: 'BIGINT UNSIGNED NULL AFTER seen_at' },
  { table: 'maintenance_requests', column: 'started_at', definition: 'DATETIME NULL AFTER seen_by' },
  { table: 'maintenance_requests', column: 'status_changed_at', definition: 'DATETIME NULL AFTER started_at' },
  { table: 'maintenance_requests', column: 'status_changed_by', definition: 'BIGINT UNSIGNED NULL AFTER status_changed_at' },
  { table: 'maintenance_messages', column: 'sender_role', definition: "ENUM('office','landlord','tenant') NOT NULL DEFAULT 'office' AFTER sender_id" },
  { table: 'maintenance_messages', column: 'visibility', definition: "ENUM('public','landlord','internal') NOT NULL DEFAULT 'public' AFTER sender_role" },
  { table: 'maintenance_photos', column: 'size_bytes', definition: 'INT UNSIGNED NULL AFTER path' },
  { table: 'conversations', column: 'contract_id', definition: 'BIGINT UNSIGNED NULL AFTER with_user_id' },
  { table: 'conversations', column: 'office_muted', definition: 'TINYINT(1) NOT NULL DEFAULT 0 AFTER contract_id' },
  { table: 'messages', column: 'sender_role', definition: "ENUM('office','landlord','tenant') NOT NULL DEFAULT 'office' AFTER sender_id" },
  { table: 'messages', column: 'deleted_at', definition: 'DATETIME NULL AFTER read_at' },
  { table: 'office_tasks', column: 'description', definition: 'TEXT NULL AFTER title' },
  { table: 'office_tasks', column: 'completed_at', definition: 'DATETIME NULL AFTER status' },
  { table: 'notification_prefs', column: 'quiet_start', definition: 'CHAR(5) NULL AFTER enabled' },
  { table: 'notification_prefs', column: 'quiet_end', definition: 'CHAR(5) NULL AFTER quiet_start' },
  { table: 'notifications', column: 'office_id', definition: 'BIGINT UNSIGNED NULL AFTER user_id' },
  { table: 'notifications', column: 'kind', definition: 'VARCHAR(40) NULL AFTER office_id' },
  { table: 'notifications', column: 'contract_id', definition: 'BIGINT UNSIGNED NULL AFTER link' },
  { table: 'notifications', column: 'dedupe_key', definition: 'VARCHAR(190) NULL AFTER contract_id' },
  // Vendors can be switched off; tenants rate a finished maintenance request (Nov 2026).
  { table: 'vendors', column: 'is_active', definition: 'TINYINT(1) NOT NULL DEFAULT 1 AFTER notes' },
  { table: 'maintenance_requests', column: 'tenant_rating', definition: 'TINYINT UNSIGNED NULL AFTER closed_at' },
  { table: 'maintenance_requests', column: 'rated_at', definition: 'DATETIME NULL AFTER tenant_rating' },
  { table: 'maintenance_requests', column: 'source', definition: "ENUM('tenant','office') NOT NULL DEFAULT 'tenant' AFTER rated_at" },
  { table: 'maintenance_requests', column: 'cost_entry_id', definition: 'BIGINT UNSIGNED NULL AFTER source' },
  // The ad licence number became optional; publishing without one records the office's declaration (Nov 2026).
  { table: 'listings', column: 'ad_ack_at', definition: 'DATETIME NULL AFTER ad_license_number' },
  { table: 'listings', column: 'previous_price', definition: 'DECIMAL(12,2) NULL AFTER price' },
  { table: 'orders', column: 'auto_renew', definition: 'TINYINT(1) NOT NULL DEFAULT 0 AFTER invoice_id' },
  { table: 'orders', column: 'origin', definition: "ENUM('office','auto_renew') NOT NULL DEFAULT 'office' AFTER auto_renew" },
];

// ENUM values added after a table first shipped: MODIFY COLUMN runs only when
// the value is missing from the column type (safe to repeat, never drops data).
const ENUM_ADDITIONS = [
  // Push notifications to a person's devices (Nov 2026).
  { table: 'delivery_log', column: 'channel', value: 'push', definition: "ENUM('email','whatsapp','telegram','push') NOT NULL" },
  { table: 'notification_prefs', column: 'channel', value: 'push', definition: "ENUM('site','email','whatsapp','telegram','push') NOT NULL" },
  // Platform staff: limited admin accounts managed by the platform admin (Nov 2026).
  {
    table: 'users',
    column: 'role',
    value: 'platform_staff',
    definition: "ENUM('platform_admin','office_owner','office_manager','office_staff','landlord','tenant','platform_staff') NULL",
  },
  // Backups gained the 'running' state (a run is recorded before it finishes).
  {
    table: 'backups',
    column: 'status',
    value: 'running',
    definition: "ENUM('running','ok','failed') NOT NULL DEFAULT 'running'",
  },
  {
    table: 'contract_payments',
    column: 'status',
    value: 'tenant_reported',
    definition: "ENUM('due','paid','late','waived','tenant_reported') NOT NULL DEFAULT 'due'",
  },
  // The maintenance and task boards replaced their placeholder statuses (no code ever wrote rows with the old ones).
  {
    table: 'maintenance_requests',
    column: 'status',
    value: 'new',
    definition: "ENUM('new','seen','in_progress','done','rejected') NOT NULL DEFAULT 'new'",
  },
  // Listings gained the 'rented' state (a contract rents the unit).
  {
    table: 'listings',
    column: 'status',
    value: 'rented',
    definition: "ENUM('draft','pending_review','published','rented','hidden') NOT NULL DEFAULT 'draft'",
  },
  {
    table: 'office_tasks',
    column: 'status',
    value: 'todo',
    definition: "ENUM('todo','doing','done') NOT NULL DEFAULT 'todo'",
  },
  // Tenants tell the office whether they want to renew (Nov 2026).
  {
    table: 'contract_requests',
    column: 'request_type',
    value: 'leave_intent',
    definition: "ENUM('rent_reduction','renew_intent','leave_intent') NOT NULL",
  },
];

// Billing tables that shipped as unused skeletons with another shape. When one
// is still empty and lacks its marker column it is dropped (dependents first)
// and created again with the real shape. A skeleton that holds rows is never
// touched: ensureSchema reports it instead.
const SKELETON_TABLES = [
  { table: 'promo_usages', marker: 'order_id' },
  { table: 'platform_payments', marker: 'order_id' },
  { table: 'subscription_invoices', marker: 'kind' },
  { table: 'subscriptions', marker: 'period_start' },
  { table: 'promo_codes', marker: 'discount_type' },
];

// A column that was created NOT NULL but must allow NULL now.
const NULLABLE_CHANGES = [
  { table: 'users', column: 'phone', definition: 'VARCHAR(20) NULL' },
  { table: 'backups', column: 'path', definition: 'VARCHAR(255) NULL' },
  { table: 'conversations', column: 'with_user_id', definition: 'BIGINT UNSIGNED NULL' },
  { table: 'listing_inquiries', column: 'name', definition: 'VARCHAR(120) NULL' },
  { table: 'listing_inquiries', column: 'phone', definition: 'VARCHAR(20) NULL' },
  { table: 'contact_messages', column: 'phone', definition: 'VARCHAR(20) NULL' },
];

const INDEX_ADDITIONS = [
  { table: 'offices', index: 'uq_offices_public_slug', columns: 'public_slug', unique: true },
  { table: 'offices', index: 'uq_offices_custom_domain', columns: 'custom_domain', unique: true },
  { table: 'backups', index: 'idx_backups_created', columns: 'created_at' },
  { table: 'otp_codes', index: 'idx_otp_codes_ip_created', columns: 'ip, created_at' },
  { table: 'notifications', index: 'uq_notifications_dedupe', columns: 'dedupe_key', unique: true },
  { table: 'notifications', index: 'idx_notifications_office_created', columns: 'office_id, created_at' },
  { table: 'messages', index: 'idx_messages_conversation', columns: 'conversation_id, id' },
  { table: 'conversations', index: 'uq_conversations_contract', columns: 'contract_id', unique: true },
  { table: 'office_tasks', index: 'idx_office_tasks_office_status', columns: 'office_id, status' },
  { table: 'listings', index: 'uq_listings_unit', columns: 'unit_id', unique: true },
  { table: 'listings', index: 'idx_listings_status_expires', columns: 'status, expires_at' },
  { table: 'listing_inquiries', index: 'idx_listing_inquiries_created', columns: 'created_at' },
  { table: 'unit_photos', index: 'idx_unit_photos_unit', columns: 'unit_id, sort_order' },
];

module.exports = {
  TABLES,
  COLUMN_ADDITIONS,
  INDEX_ADDITIONS,
  ENUM_ADDITIONS,
  NULLABLE_CHANGES,
  SKELETON_TABLES,
  statements: TABLES.map((t) => t.sql),
  tableNames: TABLES.map((t) => t.name),
};
