import { pool } from '../config/db.js';

// Business Phone: calls (in and out), their recordings, flags and reviews.

const SELECT_CALL = `
  SELECT c.*, e.first_name, e.last_name, e.photo_url, e.job_title,
         cu.name AS customer_name,
         fu.full_name AS flagged_by_name,
         (SELECT COUNT(*) FROM call_reviews r WHERE r.call_id = c.id) AS review_count,
         (SELECT ROUND(AVG(r.score), 1) FROM call_reviews r WHERE r.call_id = c.id) AS review_score
    FROM calls c
    LEFT JOIN employees e ON e.id = c.employee_id
    LEFT JOIN customers cu ON cu.id = c.customer_id
    LEFT JOIN users fu ON fu.id = c.flagged_by`;

const parse = (r) =>
  r && {
    ...r,
    record: Boolean(r.record),
    flagged: Boolean(r.flagged),
    hold_kobo: Number(r.hold_kobo),
    charge_kobo: Number(r.charge_kobo),
    recording_charge_kobo: Number(r.recording_charge_kobo),
    review_count: Number(r.review_count || 0),
    review_score: r.review_score === null || r.review_score === undefined ? null : Number(r.review_score),
  };

export async function create(orgId, c, db = pool) {
  const [result] = await db.query(
    `INSERT INTO calls (organization_id, direction, status, employee_id, customer_id, from_number, to_number, call_mode, legs,
                        provider, provider_call_id, price_per_min_kobo, hold_kobo, record)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      orgId,
      c.direction,
      c.status,
      c.employeeId || null,
      c.customerId || null,
      c.fromNumber,
      c.toNumber,
      c.callMode || null,
      c.legs || 1,
      c.provider,
      c.providerCallId || null,
      c.pricePerMinKobo || 0,
      c.holdKobo || 0,
      c.record ? 1 : 0,
    ]
  );
  return result.insertId;
}

export async function find(orgId, id, db = pool) {
  const [rows] = await db.query(`${SELECT_CALL} WHERE c.organization_id = ? AND c.id = ?`, [orgId, id]);
  return parse(rows[0]);
}

export async function findByProviderId(provider, providerCallId, db = pool) {
  const [rows] = await db.query(`${SELECT_CALL} WHERE c.provider = ? AND c.provider_call_id = ?`, [provider, providerCallId]);
  return parse(rows[0]);
}

export async function lockByProviderId(provider, providerCallId, db) {
  const [rows] = await db.query('SELECT * FROM calls WHERE provider = ? AND provider_call_id = ? FOR UPDATE', [provider, providerCallId]);
  return parse(rows[0]);
}

export async function setProviderId(id, providerCallId, db = pool) {
  await db.query('UPDATE calls SET provider_call_id = ? WHERE id = ?', [providerCallId, id]);
}

export async function update(id, fields, db = pool) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await db.query(`UPDATE calls SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => fields[k]), id]);
}

// The list, limited to the people (employee ids) this viewer may see. seeUnassigned = also
// incoming calls nobody answered (missed / voicemail), for owners & phone managers.
export async function list(orgId, { employeeIds, seeUnassigned, direction, status, from, to, q, employeeId, customerId, flagged, limit, offset }, db = pool) {
  const where = ['c.organization_id = ?'];
  const params = [orgId];
  if (employeeIds !== null) {
    const who = [];
    if (employeeIds.length) {
      who.push('c.employee_id IN (?)');
      params.push(employeeIds);
    }
    if (seeUnassigned) who.push('c.employee_id IS NULL');
    where.push(who.length ? `(${who.join(' OR ')})` : '1 = 0');
  }
  if (direction) {
    where.push('c.direction = ?');
    params.push(direction);
  }
  if (status === 'missed') where.push("c.status IN ('missed','voicemail','no_answer','busy')");
  else if (status) {
    where.push('c.status = ?');
    params.push(status);
  }
  if (from) {
    where.push('c.started_at >= ?');
    params.push(`${from} 00:00:00`);
  }
  if (to) {
    where.push('c.started_at <= ?');
    params.push(`${to} 23:59:59`);
  }
  if (employeeId) {
    where.push('c.employee_id = ?');
    params.push(employeeId);
  }
  if (customerId) {
    where.push('c.customer_id = ?');
    params.push(customerId);
  }
  if (flagged) where.push('c.flagged = 1');
  if (q) {
    where.push("(c.to_number LIKE ? OR c.from_number LIKE ? OR cu.name LIKE ? OR CONCAT(e.first_name, ' ', e.last_name) LIKE ? OR c.notes LIKE ?)");
    const like = `%${q}%`;
    params.push(like, like, like, like, like);
  }
  const sql = where.join(' AND ');
  const [rows] = await db.query(`${SELECT_CALL} WHERE ${sql} ORDER BY c.started_at DESC, c.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const [[count]] = await db.query(
    `SELECT COUNT(*) AS n FROM calls c LEFT JOIN employees e ON e.id = c.employee_id LEFT JOIN customers cu ON cu.id = c.customer_id WHERE ${sql}`,
    params
  );
  return { rows: rows.map(parse), total: Number(count.n) };
}

// Recorded minutes this month (for the included allowance), not counting one call
export async function recordedMinutesInMonth(orgId, month, exceptCallId = 0, db = pool) {
  const [[row]] = await db.query(
    `SELECT COALESCE(SUM(CEIL(recording_seconds / 60)), 0) AS n FROM calls
      WHERE organization_id = ? AND recording_seconds IS NOT NULL AND DATE_FORMAT(started_at, '%Y-%m') = ? AND id <> ?`,
    [orgId, month, exceptCallId]
  );
  return Number(row.n);
}

// Takes the recording for this call, once: false if another copy of the event already did
export async function claimRecording(id, url, seconds, db = pool) {
  const [result] = await db.query('UPDATE calls SET recording_url = ?, recording_seconds = ? WHERE id = ? AND recording_url IS NULL', [url, seconds, id]);
  return result.affectedRows === 1;
}

// This month's numbers for the phone dashboard
export async function monthSummary(orgId, month, db = pool) {
  const [[row]] = await db.query(
    `SELECT COUNT(*) AS calls,
            SUM(direction = 'outbound') AS outbound,
            SUM(direction = 'inbound') AS inbound,
            SUM(status IN ('missed','voicemail') AND direction = 'inbound') AS missed,
            COALESCE(SUM(billed_minutes), 0) AS minutes,
            COALESCE(SUM(charge_kobo + recording_charge_kobo), 0) AS spent_kobo
       FROM calls WHERE organization_id = ? AND DATE_FORMAT(started_at, '%Y-%m') = ?`,
    [orgId, month]
  );
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v) || 0]));
}

// Calls that should have finished but were never settled (a lost "ended" webhook)
export async function staleOpen(olderThanMinutes, db = pool) {
  const [rows] = await db.query(
    `SELECT * FROM calls WHERE settled_at IS NULL AND started_at < NOW() - INTERVAL ? MINUTE`,
    [olderThanMinutes]
  );
  return rows.map(parse);
}

export async function expiredRecordings(db = pool) {
  const [rows] = await db.query(
    `SELECT c.id, c.recording_public_id FROM calls c JOIN phone_accounts a ON a.organization_id = c.organization_id
      WHERE c.recording_url IS NOT NULL AND c.recording_deleted_at IS NULL
        AND c.started_at < NOW() - INTERVAL a.recording_retention_days DAY`
  );
  return rows;
}

// ---------- Reviews ----------
export async function listReviews(callId, db = pool) {
  const [rows] = await db.query(
    `SELECT r.*, u.full_name AS reviewer_name FROM call_reviews r JOIN users u ON u.id = r.reviewer_user_id
      WHERE r.call_id = ? ORDER BY r.created_at`,
    [callId]
  );
  return rows;
}

export async function saveReview(orgId, callId, userId, { score, comment }, db = pool) {
  await db.query(
    `INSERT INTO call_reviews (organization_id, call_id, reviewer_user_id, score, comment) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE score = VALUES(score), comment = VALUES(comment)`,
    [orgId, callId, userId, score, comment || null]
  );
}

export async function deleteReview(callId, userId, db = pool) {
  await db.query('DELETE FROM call_reviews WHERE call_id = ? AND reviewer_user_id = ?', [callId, userId]);
}
