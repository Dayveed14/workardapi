import { pool } from '../config/db.js';

export async function listByOrg(orgId, db = pool) {
  const [rows] = await db.query(
    `SELECT d.*, (SELECT COUNT(*) FROM employees e WHERE e.department_id = d.id AND e.status = 'active') AS employee_count,
            CONCAT(h.first_name, ' ', h.last_name) AS head_name
       FROM departments d
       LEFT JOIN employees h ON h.id = d.head_employee_id AND h.status = 'active'
      WHERE d.organization_id = ? ORDER BY d.name`,
    [orgId]
  );
  return rows;
}

export async function findById(orgId, id, db = pool) {
  const [rows] = await db.query('SELECT * FROM departments WHERE organization_id = ? AND id = ?', [orgId, id]);
  return rows[0] || null;
}

// headEmployeeId: the head of department (people in it with no other line manager report to them)
export async function create(orgId, { name, headEmployeeId = null }, db = pool) {
  const [result] = await db.query('INSERT INTO departments (organization_id, name, head_employee_id) VALUES (?, ?, ?)', [orgId, name, headEmployeeId || null]);
  return result.insertId;
}

// headEmployeeId left out = keep the current head (e.g. just renaming)
export async function update(orgId, id, { name, headEmployeeId }, db = pool) {
  if (headEmployeeId === undefined) {
    await db.query('UPDATE departments SET name = ? WHERE organization_id = ? AND id = ?', [name, orgId, id]);
  } else {
    await db.query('UPDATE departments SET name = ?, head_employee_id = ? WHERE organization_id = ? AND id = ?', [name, headEmployeeId || null, orgId, id]);
  }
}

export async function remove(orgId, id, db = pool) {
  await db.query('DELETE FROM departments WHERE organization_id = ? AND id = ?', [orgId, id]);
}
