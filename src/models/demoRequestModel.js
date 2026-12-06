import { pool } from '../config/db.js';

export async function create(d, db = pool) {
  const [r] = await db.query(
    'INSERT INTO demo_requests (full_name, email, phone, company, company_size, message) VALUES (?, ?, ?, ?, ?, ?)',
    [d.fullName, d.email, d.phone || null, d.company || null, d.companySize || null, d.message || null]
  );
  return r.insertId;
}

export async function list({ status } = {}, db = pool) {
  const [rows] = await db.query(
    `SELECT * FROM demo_requests ${status ? 'WHERE status = ?' : ''} ORDER BY FIELD(status, 'new', 'contacted', 'closed'), id DESC LIMIT 500`,
    status ? [status] : []
  );
  return rows;
}

export async function update(id, { status, note }, db = pool) {
  const fields = {};
  if (status) fields.status = status;
  if (note !== undefined) fields.note = note || null;
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await db.query(`UPDATE demo_requests SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(fields), id]);
}

export async function findById(id, db = pool) {
  const [rows] = await db.query('SELECT * FROM demo_requests WHERE id = ?', [id]);
  return rows[0] || null;
}

// A simple guard against someone filling the form many times
export async function countRecentFromEmail(email, db = pool) {
  const [[row]] = await db.query('SELECT COUNT(*) AS n FROM demo_requests WHERE email = ? AND created_at >= NOW() - INTERVAL 1 DAY', [email]);
  return Number(row.n);
}

// ---------- Platform announcements (history) ----------
export async function createAnnouncement(d, db = pool) {
  const [r] = await db.query(
    'INSERT INTO platform_announcements (title, body, audience, emailed, sent_to, created_by) VALUES (?, ?, ?, ?, ?, ?)',
    [d.title, d.body, d.audience, d.emailed ? 1 : 0, d.sentTo, d.createdBy]
  );
  return r.insertId;
}

export async function listAnnouncements(db = pool) {
  const [rows] = await db.query(
    `SELECT a.*, u.full_name AS created_by_name FROM platform_announcements a JOIN users u ON u.id = a.created_by ORDER BY a.id DESC LIMIT 100`
  );
  return rows;
}

// ---------- Replies & video links (a request's history) ----------
export async function addMessage(m, db = pool) {
  const [r] = await db.query(
    'INSERT INTO demo_messages (demo_request_id, sent_by, subject, body, video_link_id) VALUES (?, ?, ?, ?, ?)',
    [m.requestId, m.sentBy, m.subject, m.body, m.videoLinkId || null]
  );
  return r.insertId;
}

export async function listMessages(requestId, db = pool) {
  const [rows] = await db.query(
    `SELECT m.*, u.full_name AS sent_by_name, l.views, l.first_viewed_at, l.last_viewed_at, l.expires_at
       FROM demo_messages m
       LEFT JOIN users u ON u.id = m.sent_by
       LEFT JOIN demo_video_links l ON l.id = m.video_link_id
      WHERE m.demo_request_id = ? ORDER BY m.created_at DESC, m.id DESC`,
    [requestId]
  );
  return rows;
}

export async function createVideoLink(l, db = pool) {
  const [r] = await db.query(
    'INSERT INTO demo_video_links (demo_request_id, token_hash, video_url, video_title, expires_at) VALUES (?, ?, ?, ?, ?)',
    [l.requestId, l.tokenHash, l.videoUrl, l.videoTitle || null, l.expiresAt]
  );
  return r.insertId;
}

export async function findVideoLink(tokenHash, db = pool) {
  const [rows] = await db.query(
    `SELECT l.*, d.full_name FROM demo_video_links l JOIN demo_requests d ON d.id = l.demo_request_id WHERE l.token_hash = ?`,
    [tokenHash]
  );
  return rows[0] || null;
}

export async function recordView(id, db = pool) {
  await db.query('UPDATE demo_video_links SET views = views + 1, first_viewed_at = COALESCE(first_viewed_at, NOW()), last_viewed_at = NOW() WHERE id = ?', [id]);
}

// For the list: how many emails were sent, and whether a video was watched
export async function activity(ids, db = pool) {
  if (!ids.length) return {};
  const [rows] = await db.query(
    `SELECT d.id,
            (SELECT COUNT(*) FROM demo_messages m WHERE m.demo_request_id = d.id) AS emails,
            (SELECT MAX(m.created_at) FROM demo_messages m WHERE m.demo_request_id = d.id) AS last_emailed_at,
            (SELECT MAX(l.last_viewed_at) FROM demo_video_links l WHERE l.demo_request_id = d.id) AS last_watched_at
       FROM demo_requests d WHERE d.id IN (?)`,
    [ids]
  );
  return Object.fromEntries(rows.map((r) => [r.id, { emails: Number(r.emails), lastEmailedAt: r.last_emailed_at, lastWatchedAt: r.last_watched_at }]));
}
