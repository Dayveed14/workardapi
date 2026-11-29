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
