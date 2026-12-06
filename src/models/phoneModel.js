import { pool } from '../config/db.js';

// Business Phone: the company's phone account (number, add-on period, wallet, settings),
// its staff lines, card payments and the wallet statement.

const parseJson = (v, fallback) => (v === null || v === undefined ? fallback : typeof v === 'string' ? JSON.parse(v) : v);
const parseAccount = (row) =>
  row && {
    ...row,
    balance_kobo: Number(row.balance_kobo),
    held_kobo: Number(row.held_kobo),
    auto_renew: Boolean(row.auto_renew),
    voicemail_on: Boolean(row.voicemail_on),
    menu: parseJson(row.menu, []),
    hours: parseJson(row.hours, null),
  };

// ---------- Account ----------
export async function findAccount(orgId, db = pool) {
  const [rows] = await db.query('SELECT * FROM phone_accounts WHERE organization_id = ?', [orgId]);
  return parseAccount(rows[0]);
}

// Locks the account row (wallet changes happen one at a time per company)
export async function lockAccount(orgId, db) {
  const [rows] = await db.query('SELECT * FROM phone_accounts WHERE organization_id = ? FOR UPDATE', [orgId]);
  return parseAccount(rows[0]);
}

export async function ensureAccount(orgId, db = pool) {
  await db.query('INSERT IGNORE INTO phone_accounts (organization_id) VALUES (?)', [orgId]);
  return findAccount(orgId, db);
}

export async function findByNumber(phoneNumber, db = pool) {
  const [rows] = await db.query('SELECT * FROM phone_accounts WHERE phone_number = ?', [phoneNumber]);
  return parseAccount(rows[0]);
}

const ACCOUNT_FIELDS = {
  businessName: 'business_name',
  cacNumber: 'cac_number',
  businessAddress: 'business_address',
  recordingMode: 'recording_mode',
  recordingRetentionDays: 'recording_retention_days',
  greeting: 'greeting',
  menu: 'menu',
  hours: 'hours',
  voicemailOn: 'voicemail_on',
  autoRenew: 'auto_renew',
};

export async function updateAccount(orgId, data, db = pool) {
  const sets = [];
  const params = [];
  for (const [key, column] of Object.entries(ACCOUNT_FIELDS)) {
    if (data[key] === undefined) continue;
    sets.push(`${column} = ?`);
    params.push(['menu', 'hours'].includes(key) ? JSON.stringify(data[key]) : data[key]);
  }
  if (!sets.length) return;
  await db.query(`UPDATE phone_accounts SET ${sets.join(', ')} WHERE organization_id = ?`, [...params, orgId]);
}

export async function setNumber(orgId, { provider, phoneNumber, providerNumberId, status }, db = pool) {
  await db.query(
    'UPDATE phone_accounts SET provider = ?, phone_number = ?, provider_number_id = ?, number_status = ? WHERE organization_id = ?',
    [provider, phoneNumber, providerNumberId, status, orgId]
  );
}

export async function setActiveUntil(orgId, activeUntil, db = pool) {
  await db.query('UPDATE phone_accounts SET active_until = ?, renewal_problem = NULL WHERE organization_id = ?', [activeUntil, orgId]);
}

export async function setLowBalanceWarned(orgId, warned, db = pool) {
  await db.query(`UPDATE phone_accounts SET low_balance_warned_at = ${warned ? 'NOW()' : 'NULL'} WHERE organization_id = ?`, [orgId]);
}

export async function setRenewalProblem(orgId, problem, db = pool) {
  await db.query('UPDATE phone_accounts SET renewal_problem = ? WHERE organization_id = ?', [problem, orgId]);
}

// ---------- Wallet (inside a transaction, after lockAccount) ----------
export async function changeWallet(orgId, { balanceBy = 0, heldBy = 0 }, db) {
  await db.query('UPDATE phone_accounts SET balance_kobo = balance_kobo + ?, held_kobo = GREATEST(0, held_kobo + ?) WHERE organization_id = ?', [
    balanceBy,
    heldBy,
    orgId,
  ]);
  const [[row]] = await db.query('SELECT balance_kobo, held_kobo FROM phone_accounts WHERE organization_id = ?', [orgId]);
  return { balance: Number(row.balance_kobo), held: Number(row.held_kobo) };
}

export async function addLedger(orgId, entry, db) {
  const [result] = await db.query(
    `INSERT INTO phone_ledger (organization_id, kind, amount_kobo, balance_after_kobo, call_id, payment_id, period_key, description, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [orgId, entry.kind, entry.amount, entry.balanceAfter, entry.callId || null, entry.paymentId || null, entry.periodKey || null, entry.description, entry.createdBy || null]
  );
  return result.insertId;
}

export async function hasLedgerPeriod(orgId, kind, periodKey, db = pool) {
  const [rows] = await db.query('SELECT 1 FROM phone_ledger WHERE organization_id = ? AND kind = ? AND period_key = ? LIMIT 1', [orgId, kind, periodKey]);
  return rows.length > 0;
}

export async function listLedger(orgId, { from, to, limit = 50, offset = 0 } = {}, db = pool) {
  const where = ['l.organization_id = ?'];
  const params = [orgId];
  if (from) {
    where.push('l.created_at >= ?');
    params.push(`${from} 00:00:00`);
  }
  if (to) {
    where.push('l.created_at <= ?');
    params.push(`${to} 23:59:59`);
  }
  const [rows] = await db.query(
    `SELECT l.*, c.to_number, c.from_number, c.direction, c.billed_minutes, u.full_name AS created_by_name
       FROM phone_ledger l
       LEFT JOIN calls c ON c.id = l.call_id
       LEFT JOIN users u ON u.id = l.created_by
      WHERE ${where.join(' AND ')}
      ORDER BY l.created_at DESC, l.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  const [[count]] = await db.query(`SELECT COUNT(*) AS n FROM phone_ledger l WHERE ${where.join(' AND ')}`, params);
  return { rows: rows.map((r) => ({ ...r, amount_kobo: Number(r.amount_kobo), balance_after_kobo: Number(r.balance_after_kobo) })), total: Number(count.n) };
}

export async function accountsWithFlag(db = pool) {
  const [rows] = await db.query('SELECT * FROM phone_accounts WHERE active_until IS NOT NULL');
  return rows.map(parseAccount);
}

// ---------- Card payments ----------
export async function createPayment(p, db = pool) {
  const [result] = await db.query(
    `INSERT INTO phone_payments (organization_id, reference, kind, amount_kobo, credit_kobo, vat_kobo, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [p.orgId, p.reference, p.kind, p.amountKobo, p.creditKobo, p.vatKobo, p.createdBy]
  );
  return result.insertId;
}

export async function setPaymentUrl(id, url, db = pool) {
  await db.query('UPDATE phone_payments SET authorization_url = ? WHERE id = ?', [url, id]);
}

export async function findPaymentByReference(reference, db = pool) {
  const [rows] = await db.query('SELECT * FROM phone_payments WHERE reference = ?', [reference]);
  return rows[0] || null;
}

export async function lockPayment(reference, db) {
  const [rows] = await db.query('SELECT * FROM phone_payments WHERE reference = ? FOR UPDATE', [reference]);
  return rows[0] || null;
}

export async function markPayment(id, status, db = pool) {
  await db.query(`UPDATE phone_payments SET status = ?, paid_at = ${status === 'paid' ? 'NOW()' : 'NULL'} WHERE id = ?`, [status, id]);
}

export async function listPayments(orgId, db = pool) {
  const [rows] = await db.query(
    `SELECT p.id, p.reference, p.kind, p.amount_kobo, p.credit_kobo, p.vat_kobo, p.status, p.paid_at, p.created_at, u.full_name AS paid_by
       FROM phone_payments p LEFT JOIN users u ON u.id = p.created_by
      WHERE p.organization_id = ? ORDER BY p.created_at DESC LIMIT 30`,
    [orgId]
  );
  return rows;
}

// ---------- Staff lines ----------
const SELECT_LINE = `
  SELECT l.*, e.first_name, e.last_name, e.photo_url, e.job_title, e.status AS employee_status, e.user_id, d.name AS department_name
    FROM phone_lines l
    JOIN employees e ON e.id = l.employee_id
    LEFT JOIN departments d ON d.id = e.department_id`;
const parseLine = (r) => r && { ...r, can_call_out: Boolean(r.can_call_out), record_calls: Boolean(r.record_calls), is_active: Boolean(r.is_active) };

export async function listLines(orgId, db = pool) {
  const [rows] = await db.query(`${SELECT_LINE} WHERE l.organization_id = ? ORDER BY l.extension`, [orgId]);
  return rows.map(parseLine);
}

export async function findLine(orgId, id, db = pool) {
  const [rows] = await db.query(`${SELECT_LINE} WHERE l.organization_id = ? AND l.id = ?`, [orgId, id]);
  return parseLine(rows[0]);
}

export async function findLineOf(orgId, employeeId, db = pool) {
  const [rows] = await db.query(`${SELECT_LINE} WHERE l.organization_id = ? AND l.employee_id = ?`, [orgId, employeeId]);
  return parseLine(rows[0]);
}

export async function activeLinesFor(orgId, employeeIds, db = pool) {
  if (!employeeIds.length) return [];
  const [rows] = await db.query(`${SELECT_LINE} WHERE l.organization_id = ? AND l.is_active = 1 AND e.status = 'active' AND l.employee_id IN (?)`, [orgId, employeeIds]);
  return rows.map(parseLine);
}

export async function countActiveLines(orgId, db = pool) {
  const [[row]] = await db.query(
    "SELECT COUNT(*) AS n FROM phone_lines l JOIN employees e ON e.id = l.employee_id WHERE l.organization_id = ? AND l.is_active = 1 AND e.status = 'active'",
    [orgId]
  );
  return Number(row.n);
}

export async function nextExtension(orgId, db = pool) {
  const [[row]] = await db.query("SELECT MAX(CAST(extension AS UNSIGNED)) AS n FROM phone_lines WHERE organization_id = ? AND extension REGEXP '^[0-9]+$'", [orgId]);
  return String(Math.max(100, Number(row.n) || 100) + 1);
}

export async function createLine(orgId, l, db = pool) {
  const [result] = await db.query(
    `INSERT INTO phone_lines (organization_id, employee_id, extension, call_mode, mobile, can_call_out, record_calls)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [orgId, l.employeeId, l.extension, l.callMode, l.mobile || null, l.canCallOut ? 1 : 0, l.recordCalls ? 1 : 0]
  );
  return result.insertId;
}

export async function updateLine(orgId, id, l, db = pool) {
  await db.query(
    `UPDATE phone_lines SET extension = ?, call_mode = ?, mobile = ?, can_call_out = ?, record_calls = ?, is_active = ?
      WHERE organization_id = ? AND id = ?`,
    [l.extension, l.callMode, l.mobile || null, l.canCallOut ? 1 : 0, l.recordCalls ? 1 : 0, l.isActive ? 1 : 0, orgId, id]
  );
}

export async function deleteLine(orgId, id, db = pool) {
  await db.query('DELETE FROM phone_lines WHERE organization_id = ? AND id = ?', [orgId, id]);
}

// The customer whose phone number ends with these 10 digits (e.g. 8031234567), if any
export async function findCustomerByPhone(orgId, lastTen, db = pool) {
  if (!lastTen) return null;
  const [rows] = await db.query(
    `SELECT id, name FROM customers
      WHERE organization_id = ? AND phone IS NOT NULL
        AND REPLACE(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '(', ''), ')', '') LIKE ?
      ORDER BY id LIMIT 1`,
    [orgId, `%${lastTen}`]
  );
  return rows[0] || null;
}
