import { pool } from '../config/db.js';

// Goals & KPIs (see goalService)

// ---------- KPIs ----------
const SELECT_KPI = `
  SELECT k.*, d.name AS department_name
    FROM goal_kpis k LEFT JOIN departments d ON d.id = k.department_id`;

export async function listKpis(orgId, year, db = pool) {
  const [rows] = await db.query(`${SELECT_KPI} WHERE k.organization_id = ? AND k.year = ? ORDER BY k.department_id IS NOT NULL, d.name, k.sort_order, k.id`, [orgId, year]);
  return rows;
}

// The KPIs that apply to someone in this department: the department's own + company-wide ones
export async function kpisFor(orgId, year, departmentId, db = pool) {
  const [rows] = await db.query(
    `${SELECT_KPI} WHERE k.organization_id = ? AND k.year = ? AND (k.department_id IS NULL OR k.department_id = ?)
      ORDER BY k.department_id IS NULL, k.sort_order, k.id`,
    [orgId, year, departmentId || 0]
  );
  return rows;
}

export async function findKpi(orgId, id, db = pool) {
  const [rows] = await db.query(`${SELECT_KPI} WHERE k.organization_id = ? AND k.id = ?`, [orgId, id]);
  return rows[0] || null;
}

const KPI_FIELDS = (k) => [k.departmentId || null, k.name, k.description || null, k.unit || null, k.direction, k.kind, k.yearlyTarget, k.weight];

export async function createKpi(orgId, k, userId, db = pool) {
  const [result] = await db.query(
    `INSERT INTO goal_kpis (organization_id, year, department_id, name, description, unit, direction, kind, yearly_target, weight, sort_order, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(x.sort_order), 0) + 1 FROM goal_kpis x WHERE x.organization_id = ? AND x.year = ?), ?)`,
    [orgId, k.year, ...KPI_FIELDS(k), orgId, k.year, userId]
  );
  return result.insertId;
}

export async function updateKpi(orgId, id, k, db = pool) {
  await db.query(
    `UPDATE goal_kpis SET department_id = ?, name = ?, description = ?, unit = ?, direction = ?, kind = ?, yearly_target = ?, weight = ?
      WHERE organization_id = ? AND id = ?`,
    [...KPI_FIELDS(k), orgId, id]
  );
}

export async function removeKpi(orgId, id, db = pool) {
  await db.query('DELETE FROM goal_kpis WHERE organization_id = ? AND id = ?', [orgId, id]);
}

// ---------- One person's own targets ----------
const SELECT_TARGET = `
  SELECT t.*, k.name AS kpi_name, k.unit, k.year, k.yearly_target AS department_target, k.kind,
         e.first_name, e.last_name, e.user_id AS employee_user_id, pu.full_name AS proposed_by_name
    FROM employee_targets t
    JOIN goal_kpis k ON k.id = t.kpi_id
    JOIN employees e ON e.id = t.employee_id
    LEFT JOIN users pu ON pu.id = t.proposed_by`;

export async function targetsFor(orgId, employeeId, year, db = pool) {
  const [rows] = await db.query(`${SELECT_TARGET} WHERE t.organization_id = ? AND t.employee_id = ? AND k.year = ?`, [orgId, employeeId, year]);
  return rows;
}

export async function findTarget(orgId, id, db = pool) {
  const [rows] = await db.query(`${SELECT_TARGET} WHERE t.organization_id = ? AND t.id = ?`, [orgId, id]);
  return rows[0] || null;
}

export async function lockTarget(orgId, id, db) {
  const [rows] = await db.query('SELECT * FROM employee_targets WHERE organization_id = ? AND id = ? FOR UPDATE', [orgId, id]);
  return rows[0] || null;
}

// A line manager proposes a target (waits for HR). Returns the row id.
export async function propose(orgId, { kpiId, employeeId, target, note, userId }, db = pool) {
  await db.query(
    `INSERT INTO employee_targets (organization_id, kpi_id, employee_id, proposed_target, proposed_note, proposed_by, proposed_at)
     VALUES (?, ?, ?, ?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE proposed_target = VALUES(proposed_target), proposed_note = VALUES(proposed_note),
                             proposed_by = VALUES(proposed_by), proposed_at = NOW()`,
    [orgId, kpiId, employeeId, target, note || null, userId]
  );
  const [[row]] = await db.query('SELECT id FROM employee_targets WHERE kpi_id = ? AND employee_id = ?', [kpiId, employeeId]);
  return row.id;
}

// HR sets it directly, or approves a proposal. target null = back to the department's.
export async function setApproved(orgId, { kpiId, employeeId, target, userId }, db = pool) {
  await db.query(
    `INSERT INTO employee_targets (organization_id, kpi_id, employee_id, yearly_target, approved_by, approved_at)
     VALUES (?, ?, ?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE yearly_target = VALUES(yearly_target), approved_by = VALUES(approved_by), approved_at = NOW(),
                             proposed_target = NULL, proposed_note = NULL, proposed_by = NULL, proposed_at = NULL`,
    [orgId, kpiId, employeeId, target, userId]
  );
  const [[row]] = await db.query('SELECT id FROM employee_targets WHERE kpi_id = ? AND employee_id = ?', [kpiId, employeeId]);
  return row.id;
}

export async function clearProposal(orgId, id, db = pool) {
  await db.query(
    'UPDATE employee_targets SET proposed_target = NULL, proposed_note = NULL, proposed_by = NULL, proposed_at = NULL WHERE organization_id = ? AND id = ?',
    [orgId, id]
  );
}

// ---------- A review's results ----------
export async function addReviewKpi(reviewId, k, db = pool) {
  await db.query(
    'INSERT INTO review_kpis (review_id, kpi_id, name, unit, direction, target, weight, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [reviewId, k.kpiId, k.name, k.unit, k.direction, k.target, k.weight, k.sortOrder]
  );
}

export async function listReviewKpis(reviewId, db = pool) {
  const [rows] = await db.query('SELECT * FROM review_kpis WHERE review_id = ? ORDER BY sort_order, id', [reviewId]);
  return rows.map((r) => ({
    ...r,
    target: Number(r.target),
    self_actual: r.self_actual === null ? null : Number(r.self_actual),
    actual: r.actual === null ? null : Number(r.actual),
    achievement: r.achievement === null ? null : Number(r.achievement),
    score: r.score === null ? null : Number(r.score),
  }));
}

export async function setReviewKpi(reviewId, id, fields, db = pool) {
  const sets = Object.keys(fields).map((k) => `${k} = ?`);
  await db.query(`UPDATE review_kpis SET ${sets.join(', ')} WHERE review_id = ? AND id = ?`, [...Object.values(fields), reviewId, id]);
}

// Results from this person's reviews in a year (once the line manager has rated them)
export async function resultsFor(employeeId, year, db = pool) {
  const [rows] = await db.query(
    `SELECT rk.kpi_id, r.period, r.status, rk.target, rk.actual, rk.achievement, rk.score
       FROM review_kpis rk JOIN reviews r ON r.id = rk.review_id
      WHERE r.employee_id = ? AND r.period LIKE ? AND r.status IN ('hr_signoff','acknowledgement','completed')`,
    [employeeId, `${year}-%`]
  );
  return rows;
}
