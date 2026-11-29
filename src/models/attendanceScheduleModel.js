import { pool } from '../config/db.js';

export async function getOrganization(orgId, db = pool) {
  const [rows] = await db.query('SELECT schedule FROM organization_attendance_schedules WHERE organization_id = ?', [orgId]);
  return rows[0]?.schedule ? (typeof rows[0].schedule === 'string' ? JSON.parse(rows[0].schedule) : rows[0].schedule) : null;
}
export async function setOrganization(orgId, schedule, db = pool) {
  await db.query(`INSERT INTO organization_attendance_schedules (organization_id, schedule) VALUES (?, ?)
    ON DUPLICATE KEY UPDATE schedule = VALUES(schedule)`, [orgId, JSON.stringify(schedule)]);
}
export async function getEmployee(employeeId, db = pool) {
  const [rows] = await db.query('SELECT schedule FROM employee_attendance_schedules WHERE employee_id = ?', [employeeId]);
  return rows[0]?.schedule ? (typeof rows[0].schedule === 'string' ? JSON.parse(rows[0].schedule) : rows[0].schedule) : null;
}
export async function setEmployee(orgId, employeeId, schedule, db = pool) {
  if (!schedule) {
    await db.query('DELETE FROM employee_attendance_schedules WHERE organization_id = ? AND employee_id = ?', [orgId, employeeId]);
    return;
  }
  await db.query(`INSERT INTO employee_attendance_schedules (organization_id, employee_id, schedule) VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE schedule = VALUES(schedule)`, [orgId, employeeId, JSON.stringify(schedule)]);
}
export async function listEmployees(orgId, db = pool) {
  const [rows] = await db.query(`SELECT employee_id, schedule FROM employee_attendance_schedules WHERE organization_id = ?`, [orgId]);
  return rows.map(r => ({ employeeId: r.employee_id, schedule: typeof r.schedule === 'string' ? JSON.parse(r.schedule) : r.schedule }));
}

// ---------- Schedule change requests ----------
// A staff member's own schedule only takes effect once their supervisor / HR / owner approves it.
// schedule = NULL means "go back to the company schedule".

const parse = (value) => (value == null ? null : typeof value === 'string' ? JSON.parse(value) : value);
const toRequest = (row) => row && { ...row, schedule: parse(row.schedule) };

const SELECT_REQUEST = `
  SELECT r.id, r.employee_id, r.schedule, r.note, r.status, r.review_note, r.reviewed_at, r.created_at,
         e.first_name, e.last_name, e.job_title, e.photo_url,
         u.full_name AS reviewed_by_name
    FROM attendance_schedule_requests r
    JOIN employees e ON e.id = r.employee_id
    LEFT JOIN users u ON u.id = r.reviewed_by`;

// One open request per person: a new one replaces any still waiting
export async function createRequest(orgId, employeeId, schedule, note, db = pool) {
  await db.query(
    "UPDATE attendance_schedule_requests SET status = 'cancelled' WHERE organization_id = ? AND employee_id = ? AND status = 'pending'",
    [orgId, employeeId]
  );
  const [result] = await db.query(
    'INSERT INTO attendance_schedule_requests (organization_id, employee_id, schedule, note) VALUES (?, ?, ?, ?)',
    [orgId, employeeId, schedule ? JSON.stringify(schedule) : null, note || null]
  );
  return result.insertId;
}

export async function findRequest(orgId, id, db = pool) {
  const [rows] = await db.query(`${SELECT_REQUEST} WHERE r.organization_id = ? AND r.id = ?`, [orgId, id]);
  return toRequest(rows[0]);
}

// The request still waiting for this person (if any)
export async function pendingFor(orgId, employeeId, db = pool) {
  const [rows] = await db.query(`${SELECT_REQUEST} WHERE r.organization_id = ? AND r.employee_id = ? AND r.status = 'pending'`, [orgId, employeeId]);
  return toRequest(rows[0]);
}

// The latest decided request (so the employee sees "rejected: reason")
export async function lastDecidedFor(orgId, employeeId, db = pool) {
  const [rows] = await db.query(
    `${SELECT_REQUEST} WHERE r.organization_id = ? AND r.employee_id = ? AND r.status IN ('approved','rejected')
      ORDER BY r.reviewed_at DESC LIMIT 1`,
    [orgId, employeeId]
  );
  return toRequest(rows[0]);
}

// For approvers: requests from the people in their scope (scope.sql uses alias e)
export async function listRequests(orgId, scope, { status = 'pending' } = {}, db = pool) {
  const [rows] = await db.query(
    `${SELECT_REQUEST} WHERE r.organization_id = ? AND r.status = ? AND ${scope.sql} ORDER BY r.created_at ASC LIMIT 200`,
    [orgId, status, ...scope.params]
  );
  return rows.map(toRequest);
}

export async function setRequestStatus(orgId, id, { status, reviewedBy = null, note = null }, db = pool) {
  await db.query(
    'UPDATE attendance_schedule_requests SET status = ?, reviewed_by = ?, review_note = ?, reviewed_at = ? WHERE organization_id = ? AND id = ?',
    [status, reviewedBy, note, reviewedBy ? new Date() : null, orgId, id]
  );
}

// Locks the row so two approvers can't decide at the same moment
export async function lockRequest(orgId, id, db) {
  const [rows] = await db.query('SELECT * FROM attendance_schedule_requests WHERE organization_id = ? AND id = ? FOR UPDATE', [orgId, id]);
  return toRequest(rows[0]);
}
