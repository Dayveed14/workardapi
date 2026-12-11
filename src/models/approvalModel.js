import { pool } from '../config/db.js';

// Approvals: one row per decision someone is waiting for (see approvalService).

const SELECT = `
  SELECT a.*,
         CONCAT(s.first_name, ' ', s.last_name) AS subject_name, s.job_title AS subject_job_title, s.photo_url AS subject_photo,
         CONCAT(p.first_name, ' ', p.last_name) AS approver_name, p.user_id AS approver_user_id,
         d.full_name AS decided_by_name
    FROM approvals a
    LEFT JOIN employees s ON s.id = a.subject_employee_id
    LEFT JOIN employees p ON p.id = a.approver_employee_id
    LEFT JOIN users d ON d.id = a.decided_by`;

export async function create(orgId, a, db = pool) {
  const [result] = await db.query(
    `INSERT INTO approvals (organization_id, kind, entity_id, subject_employee_id, requested_by, title, link,
                            approver_type, approver_employee_id, level, live_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [orgId, a.kind, a.entityId, a.subjectEmployeeId || null, a.requestedBy || null, a.title, a.link, a.approverType, a.approverEmployeeId || null, a.level || 1, `${a.kind}:${a.entityId}`]
  );
  return result.insertId;
}

export async function find(orgId, id, db = pool) {
  const [rows] = await db.query(`${SELECT} WHERE a.organization_id = ? AND a.id = ?`, [orgId, id]);
  return rows[0] || null;
}

// The live (pending) approval for this thing, if any
export async function pendingFor(orgId, kind, entityId, db = pool) {
  const [rows] = await db.query(`${SELECT} WHERE a.organization_id = ? AND a.live_key = ?`, [orgId, `${kind}:${entityId}`]);
  return rows[0] || null;
}

export async function lockPending(orgId, kind, entityId, db) {
  const [rows] = await db.query('SELECT * FROM approvals WHERE organization_id = ? AND live_key = ? FOR UPDATE', [orgId, `${kind}:${entityId}`]);
  return rows[0] || null;
}

// Every row for this thing (its history: who it went to, moved, decided)
export async function history(orgId, kind, entityId, db = pool) {
  const [rows] = await db.query(`${SELECT} WHERE a.organization_id = ? AND a.kind = ? AND a.entity_id = ? ORDER BY a.id`, [orgId, kind, entityId]);
  return rows;
}

// Ends the live one. Returns false if it was no longer pending (someone else got there first).
export async function finish(id, { status, decidedBy = null, note = null }, db = pool) {
  const [result] = await db.query(
    `UPDATE approvals SET status = ?, decided_by = ?, note = ?, decided_at = NOW(), live_key = NULL
      WHERE id = ? AND status = 'pending'`,
    [status, decidedBy, note, id]
  );
  return result.affectedRows === 1;
}

// Pending rows for an inbox. who: { employeeId, hr, finance, owner }
export async function inbox(orgId, who, db = pool) {
  const parts = ['(a.approver_type = \'person\' AND a.approver_employee_id = ?)'];
  const params = [who.employeeId ?? -1];
  if (who.hr) parts.push("a.approver_type = 'hr'");
  if (who.finance) parts.push("a.approver_type = 'finance'");
  if (who.owner) parts.push("a.approver_type = 'owner'");
  const [rows] = await db.query(
    `${SELECT} WHERE a.organization_id = ? AND a.status = 'pending' AND (${parts.join(' OR ')})
        AND (a.subject_employee_id IS NULL OR a.subject_employee_id <> ?)
      ORDER BY a.assigned_at`,
    [orgId, ...params, who.employeeId ?? -1]
  );
  return rows;
}

export async function countInbox(orgId, who, db = pool) {
  return (await inbox(orgId, who, db)).length;
}

// For the reminders job: pending rows assigned before a time and not yet reminded / escalated
export async function due(column, before, db = pool) {
  const [rows] = await db.query(`${SELECT} WHERE a.status = 'pending' AND a.${column} IS NULL AND a.assigned_at <= ?`, [before]);
  return rows;
}

// Marks a row reminded / escalated, once (false if another run already did)
export async function stamp(id, column, db = pool) {
  const [result] = await db.query(`UPDATE approvals SET ${column} = NOW() WHERE id = ? AND ${column} IS NULL AND status = 'pending'`, [id]);
  return result.affectedRows === 1;
}

// People (not owners) whose role has a company-wide permission, e.g. people.hr, loans.approve
export async function holdersOf(orgId, permissionKey, db = pool) {
  const [rows] = await db.query(
    `SELECT m.user_id, u.email, u.full_name, r.permissions, e.id AS employee_id
       FROM memberships m
       JOIN roles r ON r.id = m.role_id
       JOIN users u ON u.id = m.user_id
       LEFT JOIN employees e ON e.user_id = m.user_id AND e.organization_id = m.organization_id AND e.status = 'active'
      WHERE m.organization_id = ? AND m.status = 'active' AND r.is_owner = 0`,
    [orgId]
  );
  return rows
    .filter((r) => JSON.parse(r.permissions || '{}')[permissionKey])
    .map((r) => ({ userId: r.user_id, email: r.email, name: r.full_name, employeeId: r.employee_id }));
}

export async function owners(orgId, db = pool) {
  const [rows] = await db.query(
    `SELECT m.user_id, u.email, u.full_name, e.id AS employee_id
       FROM memberships m JOIN roles r ON r.id = m.role_id JOIN users u ON u.id = m.user_id
       LEFT JOIN employees e ON e.user_id = m.user_id AND e.organization_id = m.organization_id AND e.status = 'active'
      WHERE m.organization_id = ? AND m.status = 'active' AND r.is_owner = 1`,
    [orgId]
  );
  return rows.map((r) => ({ userId: r.user_id, email: r.email, name: r.full_name, employeeId: r.employee_id }));
}

// One user (for emailing the person who asked)
export async function holdersOfUser(orgId, userId, db = pool) {
  const [rows] = await db.query(
    `SELECT u.id AS user_id, u.email, u.full_name, e.id AS employee_id
       FROM users u LEFT JOIN employees e ON e.user_id = u.id AND e.organization_id = ?
      WHERE u.id = ?`,
    [orgId, userId]
  );
  return rows.map((r) => ({ userId: r.user_id, email: r.email, name: r.full_name, employeeId: r.employee_id }));
}

// Requests that are waiting but have no approval row yet (from before approvals existed,
// or opened while a server was mid-deploy). approvalService.openMissing gives them one.
export async function missing(db = pool) {
  const name = "CONCAT(e.first_name, ' ', e.last_name)";
  const [rows] = await db.query(
    `SELECT 'leave' AS kind, r.organization_id, r.id AS entity_id, r.employee_id, e.user_id AS requested_by,
            CONCAT(${name}, ': ', r.days, ' day(s) of ', t.name, ', ', r.start_date, ' → ', r.end_date) AS title
       FROM leave_requests r JOIN employees e ON e.id = r.employee_id JOIN leave_types t ON t.id = r.leave_type_id
      WHERE r.status = 'pending' AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.live_key = CONCAT('leave:', r.id) AND a.organization_id = r.organization_id)
     UNION ALL
     SELECT 'schedule', r.organization_id, r.id, r.employee_id, e.user_id, CONCAT(${name}, ': new work schedule')
       FROM attendance_schedule_requests r JOIN employees e ON e.id = r.employee_id
      WHERE r.status = 'pending' AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.live_key = CONCAT('schedule:', r.id) AND a.organization_id = r.organization_id)
     UNION ALL
     SELECT IF(r.endorsed_at IS NULL, 'loan_endorse', 'loan_approve'), r.organization_id, r.id, r.employee_id, e.user_id,
            CONCAT(${name}, ': ', IF(r.type = 'loan', 'staff loan', 'salary advance'), ' of ₦', FORMAT(r.amount_kobo / 100, 0))
       FROM staff_requests r JOIN employees e ON e.id = r.employee_id
      WHERE r.status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.live_key = CONCAT(IF(r.endorsed_at IS NULL, 'loan_endorse:', 'loan_approve:'), r.id) AND a.organization_id = r.organization_id)
     UNION ALL
     SELECT 'resignation', o.organization_id, o.id, o.employee_id, o.started_by,
            CONCAT(${name}, ' resigned: last day ', o.last_day, '. Send the offboarding checklist')
       FROM offboardings o JOIN employees e ON e.id = o.employee_id
      WHERE o.exit_type = 'resignation' AND o.by_employee = 1 AND o.status IN ('notice','in_progress') AND o.template_name IS NULL
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.kind = 'resignation' AND a.entity_id = o.id AND a.organization_id = o.organization_id)
     UNION ALL
     SELECT 'clock_in', a2.organization_id, a2.id, a2.employee_id, NULL, CONCAT('Flagged clock-in: ', ${name}, ', ', a2.work_date)
       FROM attendance a2 JOIN employees e ON e.id = a2.employee_id JOIN attendance_explanations x ON x.attendance_id = a2.id
      WHERE a2.review_status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.live_key = CONCAT('clock_in:', a2.id) AND a.organization_id = a2.organization_id)
     UNION ALL
     SELECT IF(r.status = 'manager_review', 'review_rating', 'review_signoff'), r.organization_id, r.id, r.employee_id, r.created_by,
            CONCAT(IF(r.status = 'manager_review', 'Rate ', 'Sign off '), ${name}, '’s ', r.period, ' performance review')
       FROM reviews r JOIN employees e ON e.id = r.employee_id
      WHERE r.status IN ('manager_review','hr_signoff')
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.live_key = CONCAT(IF(r.status = 'manager_review', 'review_rating:', 'review_signoff:'), r.id) AND a.organization_id = r.organization_id)`
  );
  return rows;
}
