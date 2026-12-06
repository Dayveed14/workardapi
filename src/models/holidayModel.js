import { pool } from '../config/db.js';

// A holiday can last several days: one row per day, the days share group_id (= the first
// day's id; NULL for a single day). Everything that counts days (attendance, leave, adherence)
// just sees the dates; the lists below show each holiday once, with its first and last day.
const GROUP = 'COALESCE(group_id, id)';
const SELECT_GROUPED = `
  SELECT ${GROUP} AS id, MIN(name) AS name, MIN(holiday_date) AS start_date, MAX(holiday_date) AS end_date,
         COUNT(*) AS days, MAX(reminded_at) AS reminded_at
    FROM holidays`;

// Holidays touching this year (a Christmas break into January shows in both years)
export async function listForYear(orgId, year, db = pool) {
  const [rows] = await db.query(
    `${SELECT_GROUPED} WHERE organization_id = ? GROUP BY ${GROUP}
      HAVING YEAR(start_date) = ? OR YEAR(end_date) = ? ORDER BY start_date`,
    [orgId, year, year]
  );
  return rows.map((r) => ({ ...r, days: Number(r.days), holiday_date: r.start_date }));
}

// Just the dates in a range, e.g. ['2026-10-01']   used when counting working days
export async function datesInRange(orgId, from, to, db = pool) {
  const [rows] = await db.query(
    'SELECT holiday_date FROM holidays WHERE organization_id = ? AND holiday_date BETWEEN ? AND ?',
    [orgId, from, to]
  );
  return rows.map((r) => r.holiday_date);
}

// Dates in the range that are already holidays
export async function takenDates(orgId, dates, db = pool) {
  if (!dates.length) return [];
  const [rows] = await db.query('SELECT holiday_date FROM holidays WHERE organization_id = ? AND holiday_date IN (?)', [orgId, dates]);
  return rows.map((r) => r.holiday_date);
}

// One day. INSERT IGNORE: a date that's already a holiday does nothing (returns false)
export async function add(orgId, { date, name }, db = pool) {
  const [result] = await db.query('INSERT IGNORE INTO holidays (organization_id, holiday_date, name) VALUES (?, ?, ?)', [
    orgId,
    date,
    name,
  ]);
  return result.affectedRows === 1;
}

// Several days (call inside a transaction). Returns the holiday's id (its first day's id).
export async function addDays(orgId, { dates, name }, db) {
  const [first] = await db.query('INSERT INTO holidays (organization_id, holiday_date, name) VALUES (?, ?, ?)', [orgId, dates[0], name]);
  const groupId = first.insertId;
  if (dates.length > 1) {
    await db.query('UPDATE holidays SET group_id = ? WHERE id = ?', [groupId, groupId]);
    await db.query('INSERT INTO holidays (organization_id, holiday_date, name, group_id) VALUES ?', [
      dates.slice(1).map((d) => [orgId, d, name, groupId]),
    ]);
  }
  return groupId;
}

// The whole holiday, whichever of its days' ids is given
export async function findGroup(orgId, id, db = pool) {
  const [rows] = await db.query(
    `${SELECT_GROUPED} WHERE organization_id = ? AND ${GROUP} = (SELECT ${GROUP} FROM holidays WHERE organization_id = ? AND id = ?) GROUP BY ${GROUP}`,
    [orgId, orgId, id]
  );
  return rows[0] ? { ...rows[0], days: Number(rows[0].days) } : null;
}

export async function remove(orgId, id, db = pool) {
  const group = await findGroup(orgId, id, db);
  if (!group) return;
  await db.query(`DELETE FROM holidays WHERE organization_id = ? AND ${GROUP} = ?`, [orgId, group.id]);
}

// For the dashboard: today's holiday (if any) and the next ones within `days` days
export async function upcoming(orgId, today, days = 60, db = pool) {
  const [rows] = await db.query(
    `${SELECT_GROUPED} WHERE organization_id = ? GROUP BY ${GROUP}
      HAVING end_date >= ? AND start_date <= DATE_ADD(?, INTERVAL ? DAY) ORDER BY start_date LIMIT 5`,
    [orgId, today, today, days]
  );
  return rows.map((r) => ({ ...r, days: Number(r.days) }));
}

// Day-before reminders: holidays (in every company) starting on this date, not reminded yet
export async function startingOn(date, db = pool) {
  const [rows] = await db.query(
    `${SELECT_GROUPED.replace('SELECT ', 'SELECT organization_id, ')} GROUP BY organization_id, ${GROUP}
      HAVING start_date = ? AND reminded_at IS NULL`,
    [date]
  );
  return rows.map((r) => ({ ...r, days: Number(r.days) }));
}

// Claims the reminder (true once, so two servers / two runs can't both send it)
export async function claimReminder(id, db = pool) {
  const [result] = await db.query('UPDATE holidays SET reminded_at = ? WHERE id = ? AND reminded_at IS NULL', [new Date(), id]);
  return result.affectedRows === 1;
}
