import { pool } from '../config/db.js';

// Attendance queries: no clock-in / no clock-out (see attendanceQueryService)

const SELECT = `
  SELECT q.*, e.first_name, e.last_name, e.job_title, e.photo_url, e.user_id AS employee_user_id, e.email,
         d.name AS department_name, u.full_name AS decided_by_name,
         a.clock_in_at, a.clock_out_at
    FROM attendance_queries q
    JOIN employees e ON e.id = q.employee_id
    LEFT JOIN departments d ON d.id = e.department_id
    LEFT JOIN users u ON u.id = q.decided_by
    LEFT JOIN attendance a ON a.id = q.attendance_id`;

// Makes a query unless that day already has one. True only for the call that made it
// (so two scheduler runs at once never ask twice).
export async function createIfNew(q, db = pool) {
  const [result] = await db.query(
    `INSERT IGNORE INTO attendance_queries (organization_id, employee_id, work_date, kind, attendance_id, explain_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [q.orgId, q.employeeId, q.workDate, q.kind, q.attendanceId || null, q.explainBy]
  );
  return result.affectedRows === 1 ? result.insertId : null;
}

export async function find(orgId, id, db = pool) {
  const [rows] = await db.query(`${SELECT} WHERE q.organization_id = ? AND q.id = ?`, [orgId, id]);
  return rows[0] || null;
}

export async function lock(orgId, id, db) {
  const [rows] = await db.query('SELECT * FROM attendance_queries WHERE organization_id = ? AND id = ? FOR UPDATE', [orgId, id]);
  return rows[0] || null;
}

export async function update(id, fields, db = pool) {
  const keys = Object.keys(fields);
  await db.query(`UPDATE attendance_queries SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(fields), id]);
}

export async function forEmployee(employeeId, { since } = {}) {
  const [rows] = await pool.query(`${SELECT} WHERE q.employee_id = ? AND q.work_date >= ? ORDER BY q.work_date DESC, q.id DESC LIMIT 60`, [employeeId, since || '1970-01-01']);
  return rows;
}

// For managers / HR: within a scope (attendance.view) or a list of employees
export async function list(orgId, condition, { status, from, to }) {
  const where = ['q.organization_id = ?', `(${condition.sql})`];
  const params = [orgId, ...condition.params];
  if (status === 'open') where.push("q.status IN ('waiting','explained')");
  else if (status) {
    where.push('q.status = ?');
    params.push(status);
  }
  if (from) {
    where.push('q.work_date >= ?');
    params.push(from);
  }
  if (to) {
    where.push('q.work_date <= ?');
    params.push(to);
  }
  const [rows] = await pool.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY q.work_date DESC, q.id DESC LIMIT 300`, params);
  return rows;
}

// Waiting for an answer past the deadline
export async function overdue(now) {
  const [rows] = await pool.query(`${SELECT} WHERE q.status = 'waiting' AND q.explain_by < ? LIMIT 500`, [now]);
  return rows;
}

// Moves it on only if it's still where we expect (two runs / two clicks at once: one wins)
export async function claim(id, fromStatus, fields, db = pool) {
  const keys = Object.keys(fields);
  const [result] = await db.query(
    `UPDATE attendance_queries SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND status = ?`,
    [...Object.values(fields), id, fromStatus]
  );
  return result.affectedRows === 1;
}

// Days that count as unpaid absences (payroll, when the company turned it on):
// no answer, or the line manager decided "absent"
export async function unpaidAbsences(orgId, from, to, db = pool) {
  const [rows] = await db.query(
    `SELECT employee_id, DATE_FORMAT(work_date, '%Y-%m-%d') AS work_date
       FROM attendance_queries
      WHERE organization_id = ? AND kind = 'no_clock_in' AND work_date BETWEEN ? AND ?
        AND (status = 'unexplained' OR (status = 'rejected' AND outcome = 'absent'))`,
    [orgId, from, to]
  );
  return rows;
}

// One month, per person: unexplained absences, refused ones, late days (HR's concerns list)
export async function monthTotals(orgId, from, to) {
  const [rows] = await pool.query(
    `SELECT e.id AS employee_id, e.first_name, e.last_name, e.job_title, e.photo_url, d.name AS department_name,
            (SELECT COUNT(*) FROM attendance_queries q WHERE q.employee_id = e.id AND q.kind = 'no_clock_in'
               AND q.work_date BETWEEN ? AND ? AND q.status = 'unexplained') AS unexplained,
            (SELECT COUNT(*) FROM attendance_queries q WHERE q.employee_id = e.id AND q.kind = 'no_clock_in'
               AND q.work_date BETWEEN ? AND ? AND q.status = 'rejected' AND q.outcome = 'absent') AS absent,
            (SELECT COUNT(*) FROM attendance_queries q WHERE q.employee_id = e.id
               AND q.work_date BETWEEN ? AND ?) AS queries,
            (SELECT COUNT(*) FROM attendance a WHERE a.employee_id = e.id AND a.work_date BETWEEN ? AND ? AND a.is_late = 1) AS late,
            (SELECT COUNT(*) FROM attendance a WHERE a.employee_id = e.id AND a.work_date BETWEEN ? AND ? AND a.review_status = 'rejected') AS rejected_clock_ins
       FROM employees e
       LEFT JOIN departments d ON d.id = e.department_id
      WHERE e.organization_id = ? AND e.status = 'active'`,
    [from, to, from, to, from, to, from, to, from, to, orgId]
  );
  return rows.map((r) => ({ ...r, unexplained: Number(r.unexplained), absent: Number(r.absent), queries: Number(r.queries), late: Number(r.late), rejected_clock_ins: Number(r.rejected_clock_ins) }));
}

// ---------- Who to check ----------
// Everyone who can sign in to Workard here, with what decides whether they're queried
export async function peopleToCheck(orgId, db = pool) {
  const [rows] = await db.query(
    `SELECT e.id, e.user_id, e.first_name, e.last_name, e.email, e.job_title, e.start_date, r.is_owner
       FROM employees e
       JOIN memberships m ON m.user_id = e.user_id AND m.organization_id = e.organization_id AND m.status = 'active'
       JOIN roles r ON r.id = m.role_id
      WHERE e.organization_id = ? AND e.status = 'active'`,
    [orgId]
  );
  return rows;
}

// Who already has a clock-in, a query, or leave (approved or asked for) on these days
export async function dayFacts(orgId, dates, db = pool) {
  const [clockIns] = await db.query(
    "SELECT id, employee_id, DATE_FORMAT(work_date, '%Y-%m-%d') AS work_date, clock_out_at FROM attendance WHERE organization_id = ? AND work_date IN (?)",
    [orgId, dates]
  );
  const [queries] = await db.query(
    "SELECT employee_id, DATE_FORMAT(work_date, '%Y-%m-%d') AS work_date, kind FROM attendance_queries WHERE organization_id = ? AND work_date IN (?)",
    [orgId, dates]
  );
  const [leave] = await db.query(
    `SELECT employee_id, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date
       FROM leave_requests WHERE organization_id = ? AND status IN ('pending','approved') AND end_date >= ? AND start_date <= ?`,
    [orgId, dates[0], dates[dates.length - 1]]
  );
  return { clockIns, queries, leave };
}

export async function activeOrgs(db = pool) {
  // Companies that use clock-in (anyone clocked in during the last 14 days)
  const [rows] = await db.query('SELECT DISTINCT organization_id FROM attendance WHERE work_date >= CURDATE() - INTERVAL 14 DAY');
  return rows.map((r) => Number(r.organization_id));
}
