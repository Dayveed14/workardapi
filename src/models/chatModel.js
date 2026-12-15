import { pool } from '../config/db.js';

// Team chat (see chatService). Every query that returns messages is limited to one
// conversation; chatService checks the person is in it first.

// ---------- Conversations ----------
export async function createConversation(orgId, c, db = pool) {
  const [result] = await db.query(
    `INSERT INTO chat_conversations (organization_id, kind, name, name_key, topic, is_private, auto_key, dm_key, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [orgId, c.kind, c.name || null, c.kind === 'channel' ? c.name.toLowerCase() : null, c.topic || null, c.isPrivate ? 1 : 0, c.autoKey || null, c.dmKey || null, c.createdBy || null]
  );
  return result.insertId;
}

export async function findConversation(orgId, id, db = pool) {
  const [rows] = await db.query('SELECT * FROM chat_conversations WHERE organization_id = ? AND id = ?', [orgId, id]);
  return rows[0] || null;
}

export async function findByDmKey(orgId, dmKey, db = pool) {
  const [rows] = await db.query('SELECT * FROM chat_conversations WHERE organization_id = ? AND dm_key = ?', [orgId, dmKey]);
  return rows[0] || null;
}

export async function autoChannels(orgId, db = pool) {
  const [rows] = await db.query('SELECT * FROM chat_conversations WHERE organization_id = ? AND auto_key IS NOT NULL', [orgId]);
  return rows;
}

export async function channelNameTaken(orgId, name, exceptId = 0) {
  const [rows] = await pool.query(
    "SELECT id FROM chat_conversations WHERE organization_id = ? AND kind = 'channel' AND archived_at IS NULL AND LOWER(name) = LOWER(?) AND id <> ?",
    [orgId, name, exceptId]
  );
  return rows.length > 0;
}

export async function updateConversation(id, fields, db = pool) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await db.query(`UPDATE chat_conversations SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(fields), id]);
}

// My conversations, newest first, with unread counts (top-level messages after my
// last read, not my own) and whether any of them mention me
export async function listForUser(orgId, userId) {
  const [rows] = await pool.query(
    `SELECT c.*, m.last_read_id, m.muted, m.is_admin,
            (SELECT COUNT(*) FROM chat_messages x
              WHERE x.conversation_id = c.id AND x.parent_id IS NULL AND x.id > m.last_read_id
                AND x.deleted_at IS NULL AND (x.user_id IS NULL OR x.user_id <> m.user_id)) AS unread,
            (SELECT COUNT(*) FROM chat_mentions cm
              WHERE cm.conversation_id = c.id AND cm.user_id = m.user_id AND cm.message_id > m.last_read_id) AS mentions,
            (SELECT COUNT(*) FROM chat_members z WHERE z.conversation_id = c.id) AS member_count
       FROM chat_members m
       JOIN chat_conversations c ON c.id = m.conversation_id
      WHERE m.user_id = ? AND c.organization_id = ? AND c.archived_at IS NULL
      ORDER BY COALESCE(c.last_message_at, c.created_at) DESC`,
    [userId, orgId]
  );
  return rows;
}

// Public channels in the company (to browse and join)
export async function publicChannels(orgId, userId) {
  const [rows] = await pool.query(
    `SELECT c.id, c.name, c.topic, c.auto_key, c.created_at,
            (SELECT COUNT(*) FROM chat_members z WHERE z.conversation_id = c.id) AS member_count,
            EXISTS (SELECT 1 FROM chat_members z WHERE z.conversation_id = c.id AND z.user_id = ?) AS joined
       FROM chat_conversations c
      WHERE c.organization_id = ? AND c.kind = 'channel' AND c.is_private = 0 AND c.archived_at IS NULL
      ORDER BY c.name`,
    [userId, orgId]
  );
  return rows;
}

// ---------- Members ----------
export async function addMembers(conversationId, userIds, { admin = false, readUpTo = 0 } = {}, db = pool) {
  if (!userIds.length) return;
  await db.query(
    'INSERT IGNORE INTO chat_members (conversation_id, user_id, is_admin, last_read_id) VALUES ?',
    [userIds.map((u) => [conversationId, u, admin ? 1 : 0, readUpTo])]
  );
}

export async function removeMembers(conversationId, userIds, db = pool) {
  if (!userIds.length) return;
  await db.query('DELETE FROM chat_members WHERE conversation_id = ? AND user_id IN (?)', [conversationId, userIds]);
}

export async function membership(conversationId, userId, db = pool) {
  const [rows] = await db.query('SELECT * FROM chat_members WHERE conversation_id = ? AND user_id = ?', [conversationId, userId]);
  return rows[0] || null;
}

// The people in a conversation, with their names and photos in this company
export async function members(orgId, conversationId) {
  const [rows] = await pool.query(
    `SELECT m.user_id, m.is_admin, m.muted, m.last_read_id, u.full_name, u.email,
            e.id AS employee_id, e.photo_url, e.job_title, e.status AS employee_status
       FROM chat_members m
       JOIN users u ON u.id = m.user_id
       LEFT JOIN employees e ON e.user_id = u.id AND e.organization_id = ?
      WHERE m.conversation_id = ?
      ORDER BY u.full_name`,
    [orgId, conversationId]
  );
  return rows;
}

export async function memberIds(conversationId, db = pool) {
  const [rows] = await db.query('SELECT user_id FROM chat_members WHERE conversation_id = ?', [conversationId]);
  return rows.map((r) => Number(r.user_id));
}

// Read up to a message (never goes backwards)
export async function markRead(conversationId, userId, messageId) {
  await pool.query('UPDATE chat_members SET last_read_id = GREATEST(last_read_id, ?) WHERE conversation_id = ? AND user_id = ?', [
    messageId,
    conversationId,
    userId,
  ]);
}

export async function setMuted(conversationId, userId, muted) {
  await pool.query('UPDATE chat_members SET muted = ? WHERE conversation_id = ? AND user_id = ?', [muted ? 1 : 0, conversationId, userId]);
}

export async function setAdmin(conversationId, userId, isAdmin) {
  await pool.query('UPDATE chat_members SET is_admin = ? WHERE conversation_id = ? AND user_id = ?', [isAdmin ? 1 : 0, conversationId, userId]);
}

// All unread for the menu badge: conversations with unread messages, and @mentions
export async function unreadTotals(orgId, userId) {
  const [[row]] = await pool.query(
    `SELECT COALESCE(SUM(EXISTS (SELECT 1 FROM chat_messages x
                                   WHERE x.conversation_id = m.conversation_id AND x.parent_id IS NULL AND x.id > m.last_read_id
                                     AND x.deleted_at IS NULL AND (x.user_id IS NULL OR x.user_id <> m.user_id))), 0) AS conversations,
            COALESCE(SUM((SELECT COUNT(*) FROM chat_mentions cm
                            WHERE cm.conversation_id = m.conversation_id AND cm.user_id = m.user_id AND cm.message_id > m.last_read_id)), 0) AS mentions
       FROM chat_members m JOIN chat_conversations c ON c.id = m.conversation_id
      WHERE m.user_id = ? AND c.organization_id = ? AND c.archived_at IS NULL AND m.muted = 0`,
    [userId, orgId]
  );
  return { conversations: Number(row.conversations), mentions: Number(row.mentions) };
}

// ---------- Messages ----------
const SELECT_MESSAGE = `
  SELECT x.*, u.full_name AS user_name, e.photo_url
    FROM chat_messages x
    LEFT JOIN users u ON u.id = x.user_id
    LEFT JOIN employees e ON e.user_id = x.user_id AND e.organization_id = x.organization_id`;

export async function createMessage(orgId, m, db = pool) {
  const [result] = await db.query(
    'INSERT INTO chat_messages (organization_id, conversation_id, user_id, parent_id, body, files) VALUES (?, ?, ?, ?, ?, ?)',
    [orgId, m.conversationId, m.userId ?? null, m.parentId || null, m.body || null, m.files?.length ? JSON.stringify(m.files) : null]
  );
  return result.insertId;
}

export async function findMessage(orgId, id, db = pool) {
  const [rows] = await db.query(`${SELECT_MESSAGE} WHERE x.organization_id = ? AND x.id = ?`, [orgId, id]);
  return rows[0] || null;
}

// A page of messages: the newest `limit` before `before` (or after `after`), oldest first.
// parentId: a thread's replies; otherwise the conversation's top-level messages.
export async function listMessages(conversationId, { parentId = null, before = null, after = null, limit = 50 }) {
  const where = ['x.conversation_id = ?', parentId ? 'x.parent_id = ?' : 'x.parent_id IS NULL'];
  const params = [conversationId, ...(parentId ? [parentId] : [])];
  if (before) {
    where.push('x.id < ?');
    params.push(before);
  }
  if (after) {
    where.push('x.id > ?');
    params.push(after);
  }
  const [rows] = await pool.query(`${SELECT_MESSAGE} WHERE ${where.join(' AND ')} ORDER BY x.id ${after ? 'ASC' : 'DESC'} LIMIT ?`, [...params, limit]);
  return after ? rows : rows.reverse();
}

export async function pinned(conversationId) {
  const [rows] = await pool.query(`${SELECT_MESSAGE} WHERE x.conversation_id = ? AND x.pinned_at IS NOT NULL AND x.deleted_at IS NULL ORDER BY x.pinned_at DESC LIMIT 50`, [conversationId]);
  return rows;
}

export async function updateMessage(id, fields, db = pool) {
  const keys = Object.keys(fields);
  await db.query(`UPDATE chat_messages SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(fields), id]);
}

export async function addReply(parentId, db = pool) {
  await db.query('UPDATE chat_messages SET reply_count = reply_count + 1, last_reply_at = NOW() WHERE id = ?', [parentId]);
}

export async function touchConversation(id, db = pool) {
  await db.query('UPDATE chat_conversations SET last_message_at = NOW() WHERE id = ?', [id]);
}

// Messages I can see that contain the words (only conversations I'm in)
export async function search(orgId, userId, words, limit = 40) {
  const like = words.map(() => 'x.body LIKE ?');
  const [rows] = await pool.query(
    `${SELECT_MESSAGE}
      JOIN chat_members m ON m.conversation_id = x.conversation_id AND m.user_id = ?
      JOIN chat_conversations c ON c.id = x.conversation_id
     WHERE x.organization_id = ? AND x.deleted_at IS NULL AND ${like.join(' AND ')}
     ORDER BY x.id DESC LIMIT ?`,
    [userId, orgId, ...words.map((w) => `%${w.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`), limit]
  );
  return rows;
}

// ---------- Reactions ----------
export async function addReaction(messageId, userId, emoji) {
  const [result] = await pool.query('INSERT IGNORE INTO chat_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)', [messageId, userId, emoji]);
  return result.affectedRows > 0;
}

export async function removeReaction(messageId, userId, emoji) {
  await pool.query('DELETE FROM chat_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [messageId, userId, emoji]);
}

export async function clearReactions(messageId, db = pool) {
  await db.query('DELETE FROM chat_reactions WHERE message_id = ?', [messageId]);
}

export async function reactionsFor(messageIds) {
  if (!messageIds.length) return [];
  const [rows] = await pool.query(
    `SELECT r.message_id, r.emoji, r.user_id, u.full_name
       FROM chat_reactions r JOIN users u ON u.id = r.user_id
      WHERE r.message_id IN (?) ORDER BY r.created_at`,
    [messageIds]
  );
  return rows;
}

// ---------- Mentions (and DMs) waiting to be read ----------
export async function addMentions(orgId, conversationId, messageId, userIds, db = pool) {
  if (!userIds.length) return;
  await db.query('INSERT IGNORE INTO chat_mentions (message_id, user_id, organization_id, conversation_id) VALUES ?', [
    userIds.map((u) => [messageId, u, orgId, conversationId]),
  ]);
}

// Not emailed yet, older than `before`, and still unread (after their last read)
export async function mentionsToEmail(before) {
  const [rows] = await pool.query(
    `SELECT cm.message_id, cm.user_id, cm.organization_id, cm.conversation_id,
            u.full_name, u.email, x.body, x.files, sender.full_name AS sender_name, c.kind, c.name AS conversation_name
       FROM chat_mentions cm
       JOIN chat_members m ON m.conversation_id = cm.conversation_id AND m.user_id = cm.user_id
       JOIN chat_messages x ON x.id = cm.message_id AND x.deleted_at IS NULL
       JOIN chat_conversations c ON c.id = cm.conversation_id
       JOIN users u ON u.id = cm.user_id
       LEFT JOIN users sender ON sender.id = x.user_id
      WHERE cm.emailed_at IS NULL AND cm.created_at < ? AND cm.message_id > m.last_read_id AND m.muted = 0
      ORDER BY cm.user_id, cm.message_id
      LIMIT 500`,
    [before]
  );
  return rows;
}

// Claims one mention for emailing. False if another run already did.
export async function claimMention(messageId, userId) {
  const [result] = await pool.query('UPDATE chat_mentions SET emailed_at = NOW() WHERE message_id = ? AND user_id = ? AND emailed_at IS NULL', [messageId, userId]);
  return result.affectedRows === 1;
}

// Read ones never need an email
export async function settleReadMentions(before) {
  await pool.query(
    `UPDATE chat_mentions cm JOIN chat_members m ON m.conversation_id = cm.conversation_id AND m.user_id = cm.user_id
        SET cm.emailed_at = NOW()
      WHERE cm.emailed_at IS NULL AND cm.created_at < ? AND cm.message_id <= m.last_read_id`,
    [before]
  );
}

// ---------- Keeping messages for the plan's months ----------
export async function orgsWithMessages() {
  const [rows] = await pool.query('SELECT DISTINCT organization_id FROM chat_conversations');
  return rows.map((r) => Number(r.organization_id));
}

// One batch of messages older than `before` (their files, so they can be deleted too)
export async function oldMessages(orgId, before, limit = 500) {
  const [rows] = await pool.query('SELECT id, files FROM chat_messages WHERE organization_id = ? AND created_at < ? ORDER BY id LIMIT ?', [orgId, before, limit]);
  return rows;
}

export async function deleteMessages(ids) {
  if (!ids.length) return;
  // Replies first (they point at their thread's first message)
  await pool.query('DELETE FROM chat_messages WHERE parent_id IN (?)', [ids]);
  await pool.query('DELETE FROM chat_messages WHERE id IN (?)', [ids]);
}

// ---------- For an investigation (scripts/chatExport.js only, never an API) ----------
export async function exportMessages({ orgId, userId, conversationId, from, to }) {
  const where = ['x.organization_id = ?', 'x.created_at >= ?', 'x.created_at < ?'];
  const params = [orgId, from, to];
  if (conversationId) {
    where.push('x.conversation_id = ?');
    params.push(conversationId);
  }
  if (userId) {
    where.push('x.conversation_id IN (SELECT conversation_id FROM chat_members WHERE user_id = ?)');
    params.push(userId);
  }
  const [rows] = await pool.query(
    `SELECT x.id, x.conversation_id, c.kind, c.name AS conversation_name, x.parent_id, x.created_at, x.edited_at, x.deleted_at,
            u.full_name AS sender, u.email AS sender_email, x.body, x.files
       FROM chat_messages x
       JOIN chat_conversations c ON c.id = x.conversation_id
       LEFT JOIN users u ON u.id = x.user_id
      WHERE ${where.join(' AND ')}
      ORDER BY x.conversation_id, x.id`,
    params
  );
  return rows;
}

// ---------- Who works where (for the automatic channels) ----------
// Everyone who can sign in to this company, with their department and team
export async function activePeople(orgId, db = pool) {
  const [rows] = await db.query(
    `SELECT u.id AS user_id, e.department_id, e.team_id
       FROM memberships ms
       JOIN users u ON u.id = ms.user_id
       LEFT JOIN employees e ON e.user_id = u.id AND e.organization_id = ms.organization_id AND e.status = 'active'
      WHERE ms.organization_id = ? AND ms.status = 'active'`,
    [orgId]
  );
  return rows;
}

export async function structure(orgId, db = pool) {
  const [departments] = await db.query('SELECT id, name FROM departments WHERE organization_id = ?', [orgId]);
  const [teams] = await db.query('SELECT id, name FROM teams WHERE organization_id = ?', [orgId]);
  return { departments, teams };
}
