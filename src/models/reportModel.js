import { pool } from '../config/db.js';

// ---------- Report forms ----------
const parseForm = (row) =>
  row && {
    ...row,
    fields: typeof row.fields === 'string' ? JSON.parse(row.fields) : row.fields,
    department_ids: typeof row.department_ids === 'string' ? JSON.parse(row.department_ids) : row.department_ids || [],
    is_active: Boolean(row.is_active),
  };

export async function listForms(orgId, { activeOnly = false } = {}, db = pool) {
  const [rows] = await db.query(
    `SELECT f.*, u.full_name AS created_by_name,
            (SELECT COUNT(*) FROM report_submissions s WHERE s.form_id = f.id) AS submissions
       FROM report_forms f LEFT JOIN users u ON u.id = f.created_by
      WHERE f.organization_id = ? ${activeOnly ? 'AND f.is_active = 1' : ''}
      ORDER BY f.is_active DESC, f.title`,
    [orgId]
  );
  return rows.map((r) => ({ ...parseForm(r), submissions: Number(r.submissions) }));
}

export async function findForm(orgId, id, db = pool) {
  const [rows] = await db.query('SELECT * FROM report_forms WHERE organization_id = ? AND id = ?', [orgId, id]);
  return parseForm(rows[0]);
}

export async function createForm(orgId, data, db = pool) {
  const [result] = await db.query(
    `INSERT INTO report_forms (organization_id, title, description, fields, frequency, weekday, audience, department_ids, starts_on, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [orgId, data.title, data.description || null, JSON.stringify(data.fields), data.frequency, data.weekday || null, data.audience,
      data.audience === 'departments' ? JSON.stringify(data.departmentIds) : null, data.startsOn, data.createdBy]
  );
  return result.insertId;
}

export async function updateForm(orgId, id, data, db = pool) {
  await db.query(
    `UPDATE report_forms SET title = ?, description = ?, fields = ?, frequency = ?, weekday = ?, audience = ?, department_ids = ?, is_active = ?
      WHERE organization_id = ? AND id = ?`,
    [data.title, data.description || null, JSON.stringify(data.fields), data.frequency, data.weekday || null, data.audience,
      data.audience === 'departments' ? JSON.stringify(data.departmentIds) : null, data.isActive ? 1 : 0, orgId, id]
  );
}

export async function deleteForm(orgId, id, db = pool) {
  await db.query('DELETE FROM report_forms WHERE organization_id = ? AND id = ?', [orgId, id]);
}

// ---------- Submissions ----------
const parseSubmission = (row) => row && { ...row, answers: typeof row.answers === 'string' ? JSON.parse(row.answers) : row.answers, is_late: Boolean(row.is_late) };

const SELECT_SUBMISSION = `
  SELECT s.*, f.title AS form_title, e.first_name, e.last_name, e.job_title, e.photo_url, d.name AS department_name
    FROM report_submissions s
    JOIN report_forms f ON f.id = s.form_id
    JOIN employees e ON e.id = s.employee_id
    LEFT JOIN departments d ON d.id = s.department_id`;

export async function findSubmission(orgId, id, db = pool) {
  const [rows] = await db.query(`${SELECT_SUBMISSION} WHERE s.organization_id = ? AND s.id = ?`, [orgId, id]);
  return parseSubmission(rows[0]);
}

export async function findFor(formId, employeeId, date, db = pool) {
  const [rows] = await db.query('SELECT * FROM report_submissions WHERE form_id = ? AND employee_id = ? AND report_date = ?', [formId, employeeId, date]);
  return parseSubmission(rows[0]);
}

// One per person, form and day: sending again the same day replaces it (no duplicates,
// even when the button is pressed twice)
export async function save(orgId, s, db = pool) {
  await db.query(
    `INSERT INTO report_submissions (organization_id, form_id, employee_id, department_id, report_date, answers, answers_text, is_late, submitted_by, submitted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE answers = VALUES(answers), answers_text = VALUES(answers_text), updated_at = ?`,
    [orgId, s.formId, s.employeeId, s.departmentId || null, s.reportDate, JSON.stringify(s.answers), s.answersText, s.isLate ? 1 : 0, s.submittedBy, s.now, s.now]
  );
  return findFor(s.formId, s.employeeId, s.reportDate, db);
}

// Submissions for the people given, with filters (the folders, search, export)
export async function search(orgId, employeeIds, { from, to, formId, departmentId, employeeId, q, limit = 2000 }, db = pool) {
  if (!employeeIds.length) return [];
  const where = ['s.organization_id = ?', 's.employee_id IN (?)', 's.report_date BETWEEN ? AND ?'];
  const params = [orgId, employeeIds, from, to];
  if (formId) { where.push('s.form_id = ?'); params.push(formId); }
  if (departmentId) { where.push('s.department_id = ?'); params.push(departmentId); }
  if (employeeId) { where.push('s.employee_id = ?'); params.push(employeeId); }
  if (q) { where.push('s.answers_text LIKE ?'); params.push(`%${q}%`); }
  const [rows] = await db.query(`${SELECT_SUBMISSION} WHERE ${where.join(' AND ')} ORDER BY s.report_date DESC, e.first_name LIMIT ?`, [...params, limit]);
  return rows.map(parseSubmission);
}

// Which (form, person, date) are already in, for working out who missed one
export async function submittedKeys(orgId, from, to, db = pool) {
  const [rows] = await db.query(
    'SELECT form_id, employee_id, report_date FROM report_submissions WHERE organization_id = ? AND report_date BETWEEN ? AND ?',
    [orgId, from, to]
  );
  return new Set(rows.map((r) => `${r.form_id}:${r.employee_id}:${String(r.report_date).slice(0, 10)}`));
}

// Companies with at least one active form (for the morning reminders)
export async function organizationsWithForms(db = pool) {
  const [rows] = await db.query(
    `SELECT DISTINCT f.organization_id, s.plan, s.status, s.current_period_end, s.is_legacy, s.created_at
       FROM report_forms f LEFT JOIN subscriptions s ON s.organization_id = f.organization_id
      WHERE f.is_active = 1`
  );
  return rows;
}

// Approved leave overlapping the dates (nobody is chased for a report while on leave)
export async function approvedLeave(orgId, from, to, db = pool) {
  const [rows] = await db.query(
    `SELECT employee_id, start_date, end_date FROM leave_requests
      WHERE organization_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ?`,
    [orgId, to, from]
  );
  return rows;
}

// ---------- Tasks a person can link in a report ----------
// Their tasks (on it, or set by them): still open, or finished / updated in the last 14 days.
// With ids: only those (to check a report's links are really theirs).
export async function tasksForPerson(orgId, employeeId, userId, ids = null, db = pool) {
  const params = [orgId, employeeId, userId];
  let extra = `AND (t.status IN ('todo','in_progress') OR t.updated_at >= NOW() - INTERVAL 14 DAY)`;
  if (ids) {
    if (!ids.length) return [];
    extra = 'AND t.id IN (?)';
    params.push(ids);
  }
  const [rows] = await db.query(
    `SELECT t.id, t.title, t.status, t.due_date, p.name AS project_name
       FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.organization_id = ?
        AND (EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = t.id AND ta.employee_id = ?) OR t.created_by = ?)
        ${extra}
      ORDER BY FIELD(t.status, 'in_progress', 'todo', 'done', 'cancelled'), t.due_date IS NULL, t.due_date, t.id DESC
      LIMIT 200`,
    params
  );
  return rows;
}
