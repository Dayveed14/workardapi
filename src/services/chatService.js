import crypto from 'node:crypto';
import * as chatModel from '../models/chatModel.js';
import * as auditModel from '../models/auditModel.js';
import { withTransaction, pool } from '../config/db.js';
import { storeFile, deleteFile } from './uploadService.js';
import { sendTo, ticketFor, onlineUserIds, setTypingHandler } from './realtimeService.js';
import { createMeeting } from './meetingService.js';
import { toDateString } from '../utils/dates.js';
import AppError from '../utils/AppError.js';

// ============================================================
// TEAM CHAT
//
//   Direct messages (every plan, feature "chat")
//     dm      one-to-one: always the same conversation for the same two people
//     group   2–8 other people (the same group of people reuses it)
//   Channels (Business & Enterprise, feature "channels")
//     automatic  #general (everyone), one per department, one per team: people are added
//                and removed as they join, move and leave (syncAutoChannels)
//     public     anyone in the company can find and join
//     private    invite only
//   Messages: threads, @mentions, reactions, files, pins. Only the sender can edit or
//   delete their own message, within 15 minutes.
//
// PRIVATE: you can only read a conversation you're IN. There is no "see everyone's"
// permission: not for owners, HR, support visits or Workard admins. For an
// investigation, Workard exports from the database (scripts/chatExport.js).
//
// Every change is pushed to the people in the conversation (realtimeService).
// ============================================================

export const EDIT_MINUTES = 15;
export const MAX_GROUP = 8; // other people in a group DM
const PAGE = 50;

const hasChannels = (auth) => auth.subscription.features.includes('channels');

// Mentions are saved in the text as <@userId>; @channel as <!channel>
const MENTION = /<@(\d+)>/g;
const mentionedIds = (body) => [...new Set([...(body || '').matchAll(MENTION)].map((m) => Number(m[1])))];

// ---------- Automatic channels ----------
// #general, one per department and one per team, with the right people in them.
// Run (at most every 30 s per company) when someone opens chat, and after structure changes.
const lastSync = new Map();
export async function syncAutoChannels(orgId, { force = false } = {}) {
  if (!force && Date.now() - (lastSync.get(orgId) || 0) < 30_000) return;
  lastSync.set(orgId, Date.now());

  const [people, { departments, teams }, existing] = await Promise.all([chatModel.activePeople(orgId), chatModel.structure(orgId), chatModel.autoChannels(orgId)]);
  const wanted = [
    { key: 'everyone', name: 'general', topic: 'Everyone in the company', users: people.map((p) => Number(p.user_id)) },
    ...departments.map((d) => ({ key: `dept:${d.id}`, name: channelName(d.name), topic: `The ${d.name} department`, users: people.filter((p) => Number(p.department_id) === Number(d.id)).map((p) => Number(p.user_id)) })),
    ...teams.map((t) => ({ key: `team:${t.id}`, name: channelName(`${t.name} team`), topic: `The ${t.name} team`, users: people.filter((p) => Number(p.team_id) === Number(t.id)).map((p) => Number(p.user_id)) })),
  ];
  const byKey = new Map(existing.map((c) => [c.auto_key, c]));

  for (const w of wanted) {
    let conversation = byKey.get(w.key);
    // Made by another request at the same moment, or its name just got taken: look again, retry
    for (let attempt = 0; !conversation && attempt < 3; attempt += 1) {
      try {
        const id = await chatModel.createConversation(orgId, { kind: 'channel', name: await freeName(orgId, w.name), topic: w.topic, autoKey: w.key });
        conversation = await chatModel.findConversation(orgId, id);
      } catch (err) {
        if (err.code !== 'ER_DUP_ENTRY') throw err;
        conversation = (await chatModel.autoChannels(orgId)).find((c) => c.auto_key === w.key);
      }
    }
    if (!conversation) continue; else if (conversation.archived_at) {
      await chatModel.updateConversation(conversation.id, { archived_at: null, name: await freeName(orgId, conversation.name), name_key: null });
      const back = await chatModel.findConversation(orgId, conversation.id);
      await chatModel.updateConversation(conversation.id, { name_key: back.name.toLowerCase() });
    }
    const now = await chatModel.memberIds(conversation.id);
    const add = w.users.filter((u) => !now.includes(u));
    const remove = now.filter((u) => !w.users.includes(u));
    // New people start "read up to now", so they aren't greeted by the whole history as unread
    const [[last]] = await pool.query('SELECT COALESCE(MAX(id), 0) AS id FROM chat_messages WHERE conversation_id = ?', [conversation.id]);
    await chatModel.addMembers(conversation.id, add, { readUpTo: last.id });
    await chatModel.removeMembers(conversation.id, remove);
    if (add.length || remove.length) sendTo(orgId, [...add, ...remove], 'conversations.changed', {});
  }
  // A department or team that was removed: its channel is archived (kept for the record)
  for (const c of existing) {
    if (!wanted.some((w) => w.key === c.auto_key) && !c.archived_at) {
      await chatModel.updateConversation(c.id, { archived_at: new Date(), name_key: null });
    }
  }
}

// "Sales & Marketing" → "sales-marketing"
function channelName(text) {
  return (
    String(text)
      .toLowerCase()
      .replace(/&/g, ' ')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'channel'
  );
}

async function freeName(orgId, name) {
  let candidate = name;
  for (let i = 2; await chatModel.channelNameTaken(orgId, candidate); i += 1) candidate = `${name}-${i}`;
  return candidate;
}

// ---------- Access ----------
// The conversation, if I'm in it. 404 otherwise (whether it exists is none of your business).
async function getMine(auth, id, { write = false } = {}) {
  const conversation = await chatModel.findConversation(auth.orgId, id);
  const member = conversation ? await chatModel.membership(conversation.id, auth.userId) : null;
  if (!conversation || !member) throw new AppError(404, 'Conversation not found');
  if (write) {
    if (conversation.archived_at) throw new AppError(409, 'This channel is archived');
    // After a downgrade, channels can still be read but not written in
    if (conversation.kind === 'channel' && !hasChannels(auth)) throw new AppError(403, 'Channels are switched off for your company. You can still read them.');
  }
  return { conversation, member };
}

// People in this company who can use chat (active membership)
async function checkPeople(orgId, userIds) {
  if (!userIds.length) return [];
  const [rows] = await pool.query("SELECT user_id FROM memberships WHERE organization_id = ? AND status = 'active' AND user_id IN (?)", [orgId, userIds]);
  const ok = rows.map((r) => Number(r.user_id));
  if (ok.length !== new Set(userIds).size) throw new AppError(422, 'Choose people from your company', { userIds: 'Someone isn’t in your company' });
  return ok;
}

// ---------- Shaping for the screen ----------
function shapeConversation(c, me, people = []) {
  return {
    id: c.id,
    kind: c.kind,
    name: c.name,
    topic: c.topic,
    isPrivate: Boolean(c.is_private),
    isAuto: Boolean(c.auto_key),
    archived: Boolean(c.archived_at),
    lastMessageAt: c.last_message_at,
    unread: Number(c.unread || 0),
    mentions: Number(c.mentions || 0),
    muted: Boolean(c.muted),
    isAdmin: Boolean(c.is_admin),
    lastReadId: Number(c.last_read_id || 0),
    memberCount: Number(c.member_count || people.length),
    // DMs: the other people
    people: people.filter((p) => Number(p.user_id) !== Number(me)).map(shapePerson),
  };
}

function shapePerson(p) {
  return { userId: Number(p.user_id), name: p.full_name, photoUrl: p.photo_url, jobTitle: p.job_title, isAdmin: Boolean(p.is_admin), left: p.employee_status && p.employee_status !== 'active' };
}

function shapeMessage(m, reactions = [], me = null) {
  const mine = reactions.filter((r) => Number(r.message_id) === Number(m.id));
  const grouped = [];
  for (const r of mine) {
    let g = grouped.find((x) => x.emoji === r.emoji);
    if (!g) grouped.push((g = { emoji: r.emoji, count: 0, mine: false, names: [] }));
    g.count += 1;
    g.names.push(r.full_name);
    if (Number(r.user_id) === Number(me)) g.mine = true;
  }
  const files = m.files ? (typeof m.files === 'string' ? JSON.parse(m.files) : m.files) : [];
  return {
    id: Number(m.id),
    conversationId: Number(m.conversation_id),
    parentId: m.parent_id ? Number(m.parent_id) : null,
    userId: m.user_id ? Number(m.user_id) : null,
    name: m.user_name || 'Workard',
    photoUrl: m.photo_url || null,
    body: m.deleted_at ? null : m.body,
    files: m.deleted_at ? [] : files.map(({ publicId, resourceType, ...f }) => f),
    replyCount: m.reply_count,
    lastReplyAt: m.last_reply_at,
    pinned: Boolean(m.pinned_at),
    editedAt: m.edited_at,
    deleted: Boolean(m.deleted_at),
    createdAt: m.created_at,
    reactions: grouped,
  };
}

async function withReactions(rows, me) {
  const reactions = await chatModel.reactionsFor(rows.map((r) => r.id));
  return rows.map((r) => shapeMessage(r, reactions, me));
}

// ---------- Lists ----------
export async function listConversations(auth) {
  if (hasChannels(auth)) await syncAutoChannels(auth.orgId);
  const rows = await chatModel.listForUser(auth.orgId, auth.userId);
  const visible = rows.filter((c) => c.kind !== 'channel' || hasChannels(auth) || c.last_message_at); // after a downgrade: old channels stay readable
  const result = [];
  for (const c of visible) {
    const people = c.kind === 'channel' ? [] : await chatModel.members(auth.orgId, c.id);
    result.push(shapeConversation(c, auth.userId, people));
  }
  return { conversations: result, online: onlineUserIds(auth.orgId), canUseChannels: hasChannels(auth), editMinutes: EDIT_MINUTES };
}

export const unread = (auth) => chatModel.unreadTotals(auth.orgId, auth.userId);

export async function browseChannels(auth) {
  requireChannels(auth);
  await syncAutoChannels(auth.orgId);
  return (await chatModel.publicChannels(auth.orgId, auth.userId)).map((c) => ({
    id: c.id,
    name: c.name,
    topic: c.topic,
    isAuto: Boolean(c.auto_key),
    memberCount: Number(c.member_count),
    joined: Boolean(c.joined),
  }));
}

// Everyone I can message (for "New message" and @mentions)
export async function people(auth) {
  const [rows] = await pool.query(
    `SELECT u.id AS user_id, u.full_name, e.photo_url, e.job_title, d.name AS department
       FROM memberships ms JOIN users u ON u.id = ms.user_id
       LEFT JOIN employees e ON e.user_id = u.id AND e.organization_id = ms.organization_id
       LEFT JOIN departments d ON d.id = e.department_id
      WHERE ms.organization_id = ? AND ms.status = 'active' AND u.id <> ?
      ORDER BY u.full_name`,
    [auth.orgId, auth.userId]
  );
  const online = onlineUserIds(auth.orgId);
  return rows.map((r) => ({ userId: Number(r.user_id), name: r.full_name, photoUrl: r.photo_url, jobTitle: r.job_title, department: r.department, online: online.includes(Number(r.user_id)) }));
}

export async function getConversation(auth, id) {
  const { conversation, member } = await getMine(auth, id);
  const people = await chatModel.members(auth.orgId, conversation.id);
  return {
    ...shapeConversation({ ...conversation, ...member, member_count: people.length }, auth.userId, conversation.kind === 'channel' ? [] : people),
    members: people.map(shapePerson),
    canWrite: !conversation.archived_at && (conversation.kind !== 'channel' || hasChannels(auth)),
  };
}

// ---------- Starting conversations ----------
// One person → your DM with them (made the first time). 2–8 people → a group DM.
export async function openDm(auth, { userIds }) {
  const others = [...new Set(userIds.map(Number))].filter((u) => u !== Number(auth.userId));
  if (!others.length) throw new AppError(422, 'Choose who to message', { userIds: 'Choose someone' });
  if (others.length > MAX_GROUP) throw new AppError(422, `A group message can have up to ${MAX_GROUP} other people. Make a channel for more.`, { userIds: 'Too many people' });
  await checkPeople(auth.orgId, others);
  const everyone = [...others, Number(auth.userId)].sort((a, b) => a - b);
  const kind = others.length === 1 ? 'dm' : 'group';
  const dmKey = kind === 'dm' ? everyone.join(':') : `g:${crypto.createHash('sha1').update(everyone.join(',')).digest('hex').slice(0, 36)}`;

  let conversation = await chatModel.findByDmKey(auth.orgId, dmKey);
  if (!conversation) {
    try {
      const id = await withTransaction(async (db) => {
        const newId = await chatModel.createConversation(auth.orgId, { kind, dmKey, createdBy: auth.userId }, db);
        await chatModel.addMembers(newId, everyone, {}, db);
        return newId;
      });
      conversation = await chatModel.findConversation(auth.orgId, id);
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err; // the other person opened it at the same moment
      conversation = await chatModel.findByDmKey(auth.orgId, dmKey);
    }
  }
  return getConversation(auth, conversation.id);
}

function requireChannels(auth) {
  if (!hasChannels(auth)) {
    throw new AppError(403, auth.role?.isOwner ? 'Channels come with the Business and Enterprise plans. Upgrade in Settings → Plan & billing.' : 'Channels aren’t switched on for your company.');
  }
}

export async function createChannel(auth, { name, topic, isPrivate, userIds = [] }) {
  requireChannels(auth);
  const clean = channelName(name);
  if (await chatModel.channelNameTaken(auth.orgId, clean)) throw new AppError(422, 'A channel with this name already exists', { name: 'Choose another name' });
  const others = await checkPeople(auth.orgId, [...new Set(userIds.map(Number))].filter((u) => u !== Number(auth.userId)));
  let id;
  try {
    id = await withTransaction(async (db) => {
      const newId = await chatModel.createConversation(auth.orgId, { kind: 'channel', name: clean, topic, isPrivate, createdBy: auth.userId }, db);
      await chatModel.addMembers(newId, [auth.userId], { admin: true }, db);
      await chatModel.addMembers(newId, others, {}, db);
      return newId;
    });
  } catch (err) {
    // Someone made one with this name at the same moment (names are unique in the database)
    if (err.code === 'ER_DUP_ENTRY') throw new AppError(422, 'A channel with this name already exists', { name: 'Choose another name' });
    throw err;
  }
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'chat.channel_created', details: `#${clean}${isPrivate ? ' (private)' : ''}` });
  sendTo(auth.orgId, others, 'conversations.changed', {});
  return getConversation(auth, id);
}

// Channel admins (whoever made it, and whoever they make admin). Automatic channels
// follow the company structure, so their name and people can't be changed by hand.
async function getAdmin(auth, id) {
  const { conversation, member } = await getMine(auth, id, { write: true });
  if (conversation.kind !== 'channel') throw new AppError(422, 'Only channels have settings');
  if (!member.is_admin) throw new AppError(403, 'Only the channel’s admins can do this');
  return conversation;
}

export async function updateChannel(auth, id, { name, topic }) {
  const { conversation, member } = await getMine(auth, id, { write: true });
  if (conversation.kind !== 'channel') throw new AppError(422, 'Only channels have settings');
  const fields = {};
  // Anyone in the channel may set the topic; only admins rename (automatic ones: never)
  if (topic !== undefined) fields.topic = topic || null;
  if (name !== undefined && channelName(name) !== conversation.name) {
    if (conversation.auto_key) throw new AppError(422, 'This channel follows your company structure; rename the department or team instead');
    if (!member.is_admin) throw new AppError(403, 'Only the channel’s admins can rename it');
    const clean = channelName(name);
    if (await chatModel.channelNameTaken(auth.orgId, clean, conversation.id)) throw new AppError(422, 'A channel with this name already exists', { name: 'Choose another name' });
    fields.name = clean;
    fields.name_key = clean;
  }
  try {
    await chatModel.updateConversation(conversation.id, fields);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw new AppError(422, 'A channel with this name already exists', { name: 'Choose another name' });
    throw err;
  }
  sendTo(auth.orgId, await chatModel.memberIds(conversation.id), 'conversation.updated', { conversationId: conversation.id });
  return getConversation(auth, conversation.id);
}

export async function joinChannel(auth, id) {
  requireChannels(auth);
  const conversation = await chatModel.findConversation(auth.orgId, id);
  if (!conversation || conversation.kind !== 'channel' || conversation.is_private || conversation.archived_at) throw new AppError(404, 'Channel not found');
  const [[last]] = await pool.query('SELECT COALESCE(MAX(id), 0) AS id FROM chat_messages WHERE conversation_id = ?', [conversation.id]);
  await chatModel.addMembers(conversation.id, [auth.userId], { readUpTo: Math.max(0, last.id - 20) }); // the last few show as new
  return getConversation(auth, conversation.id);
}

export async function leaveChannel(auth, id) {
  const { conversation } = await getMine(auth, id);
  if (conversation.kind !== 'channel') throw new AppError(422, 'You can only leave channels');
  if (conversation.auto_key) throw new AppError(422, 'You’re in this channel because of your department or team. You can mute it instead.');
  await chatModel.removeMembers(conversation.id, [auth.userId]);
  // Never leave a channel without an admin
  const left = await chatModel.members(auth.orgId, conversation.id);
  if (left.length && !left.some((m) => m.is_admin)) await chatModel.setAdmin(conversation.id, left[0].user_id, true);
  return { left: true };
}

// Public channels: anyone in it can add people. Private: admins only.
export async function addPeople(auth, id, { userIds }) {
  const { conversation, member } = await getMine(auth, id, { write: true });
  if (conversation.kind !== 'channel') throw new AppError(422, 'Start a new group message to add people');
  if (conversation.auto_key) throw new AppError(422, 'People join this channel through their department or team');
  if (conversation.is_private && !member.is_admin) throw new AppError(403, 'Only the channel’s admins can add people to a private channel');
  const ids = await checkPeople(auth.orgId, userIds.map(Number));
  const [[last]] = await pool.query('SELECT COALESCE(MAX(id), 0) AS id FROM chat_messages WHERE conversation_id = ?', [conversation.id]);
  await chatModel.addMembers(conversation.id, ids, { readUpTo: Math.max(0, last.id - 20) });
  sendTo(auth.orgId, ids, 'conversations.changed', {});
  return getConversation(auth, conversation.id);
}

export async function removePerson(auth, id, userId) {
  const conversation = await getAdmin(auth, id);
  if (conversation.auto_key) throw new AppError(422, 'People leave this channel when they leave the department or team');
  if (Number(userId) === Number(auth.userId)) throw new AppError(422, 'Use "Leave channel" instead');
  await chatModel.removeMembers(conversation.id, [Number(userId)]);
  sendTo(auth.orgId, [Number(userId)], 'conversations.changed', {});
  return getConversation(auth, conversation.id);
}

export async function setChannelAdmin(auth, id, userId, isAdmin) {
  const conversation = await getAdmin(auth, id);
  if (!(await chatModel.membership(conversation.id, userId))) throw new AppError(404, 'They’re not in this channel');
  await chatModel.setAdmin(conversation.id, userId, isAdmin);
  return getConversation(auth, conversation.id);
}

export async function archiveChannel(auth, id) {
  const conversation = await getAdmin(auth, id);
  if (conversation.auto_key) throw new AppError(422, 'This channel follows your company structure');
  await chatModel.updateConversation(conversation.id, { archived_at: new Date(), name_key: null }); // the name can be used again
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'chat.channel_archived', details: `#${conversation.name}` });
  sendTo(auth.orgId, await chatModel.memberIds(conversation.id), 'conversations.changed', {});
  return { archived: true };
}

export async function setMuted(auth, id, muted) {
  const { conversation } = await getMine(auth, id);
  await chatModel.setMuted(conversation.id, auth.userId, muted);
  return { muted };
}

// ---------- Messages ----------
export async function listMessages(auth, id, { before, after, parentId }) {
  const { conversation } = await getMine(auth, id);
  if (parentId) {
    const parent = await chatModel.findMessage(auth.orgId, parentId);
    if (!parent || Number(parent.conversation_id) !== Number(conversation.id)) throw new AppError(404, 'Thread not found');
  }
  const rows = await chatModel.listMessages(conversation.id, { parentId, before, after, limit: PAGE });
  const messages = await withReactions(rows, auth.userId);
  const result = { messages, hasMore: !after && rows.length === PAGE };
  if (parentId) result.parent = (await withReactions([await chatModel.findMessage(auth.orgId, parentId)], auth.userId))[0];
  return result;
}

export async function pinnedMessages(auth, id) {
  const { conversation } = await getMine(auth, id);
  return withReactions(await chatModel.pinned(conversation.id), auth.userId);
}

export async function send(auth, id, { body, parentId }, uploaded = []) {
  const { conversation } = await getMine(auth, id, { write: true });
  const text = (body || '').trim();
  if (!text && !uploaded.length) throw new AppError(422, 'Write a message or attach a file', { body: 'Write something' });

  let parent = null;
  if (parentId) {
    parent = await chatModel.findMessage(auth.orgId, parentId);
    if (!parent || Number(parent.conversation_id) !== Number(conversation.id) || parent.parent_id) throw new AppError(404, 'Thread not found');
    if (parent.deleted_at) throw new AppError(409, 'This message was deleted');
  }

  const files = [];
  for (const f of uploaded) {
    const stored = await storeFile(f, { orgId: auth.orgId, subfolder: 'chat' });
    files.push({ url: stored.url, name: f.originalname, size: f.size, type: f.mimetype, publicId: stored.publicId, resourceType: stored.resourceType });
  }

  const memberIds = await chatModel.memberIds(conversation.id);
  // Who to tell specially: @mentions of people in it; @channel → everyone; DMs → the others
  let notifyIds = mentionedIds(text).filter((u) => memberIds.includes(u));
  if (conversation.kind !== 'channel' || /<!channel>/.test(text)) notifyIds = memberIds;
  if (parent?.user_id) notifyIds.push(Number(parent.user_id)); // a reply tells whoever started the thread
  notifyIds = [...new Set(notifyIds)].filter((u) => u !== Number(auth.userId));

  const messageId = await withTransaction(async (db) => {
    const newId = await chatModel.createMessage(auth.orgId, { conversationId: conversation.id, userId: auth.userId, parentId: parent?.id, body: text, files }, db);
    if (parent) await chatModel.addReply(parent.id, db);
    await chatModel.addMentions(auth.orgId, conversation.id, newId, parent ? [] : notifyIds, db);
    return newId;
  });
  // Outside the transaction: many messages at once would otherwise wait on each other
  // for the conversation row (and deadlock)
  if (!parent) {
    await chatModel.touchConversation(conversation.id);
    await chatModel.markRead(conversation.id, auth.userId, messageId);
  }

  const message = (await withReactions([await chatModel.findMessage(auth.orgId, messageId)], auth.userId))[0];
  sendTo(auth.orgId, memberIds, 'message.new', { message, conversationId: conversation.id, notify: notifyIds, kind: conversation.kind, conversationName: conversation.name });
  if (parent) {
    const updated = (await withReactions([await chatModel.findMessage(auth.orgId, parent.id)], auth.userId))[0];
    sendTo(auth.orgId, memberIds, 'message.updated', { message: updated });
  }
  return message;
}

async function getOwnMessage(auth, messageId) {
  const message = await chatModel.findMessage(auth.orgId, messageId);
  if (!message || !(await chatModel.membership(message.conversation_id, auth.userId))) throw new AppError(404, 'Message not found');
  return message;
}

// Only the sender, within EDIT_MINUTES of sending
function checkOwnRecent(auth, message, what) {
  if (Number(message.user_id) !== Number(auth.userId)) throw new AppError(403, `Only the sender can ${what} a message`);
  if (message.deleted_at) throw new AppError(409, 'This message was deleted');
  const age = (Date.now() - new Date(message.created_at).getTime()) / 60000;
  if (age > EDIT_MINUTES) throw new AppError(409, `Messages can only be ${what === 'edit' ? 'edited' : 'deleted'} within ${EDIT_MINUTES} minutes of sending`);
}

async function pushUpdate(auth, messageId) {
  const message = (await withReactions([await chatModel.findMessage(auth.orgId, messageId)], auth.userId))[0];
  sendTo(auth.orgId, await chatModel.memberIds(message.conversationId), 'message.updated', { message });
  return message;
}

export async function edit(auth, messageId, { body }) {
  const message = await getOwnMessage(auth, messageId);
  await getMine(auth, message.conversation_id, { write: true });
  checkOwnRecent(auth, message, 'edit');
  if (!body.trim() && !message.files) throw new AppError(422, 'Write something, or delete the message', { body: 'Write something' });
  await chatModel.updateMessage(message.id, { body: body.trim(), edited_at: new Date() });
  return pushUpdate(auth, message.id);
}

// The text and files are removed for good; "This message was deleted" stays in their place
export async function remove(auth, messageId) {
  const message = await getOwnMessage(auth, messageId);
  checkOwnRecent(auth, message, 'delete');
  const files = message.files ? (typeof message.files === 'string' ? JSON.parse(message.files) : message.files) : [];
  await withTransaction(async (db) => {
    await chatModel.updateMessage(message.id, { body: null, files: null, deleted_at: new Date(), pinned_at: null }, db);
    await chatModel.clearReactions(message.id, db);
  });
  for (const f of files) await deleteFile(f.publicId, f.resourceType || 'image');
  return pushUpdate(auth, message.id);
}

export async function react(auth, messageId, { emoji, on }) {
  const message = await getOwnMessage(auth, messageId); // (any member may react)
  await getMine(auth, message.conversation_id, { write: true });
  if (message.deleted_at) throw new AppError(409, 'This message was deleted');
  if (on) await chatModel.addReaction(message.id, auth.userId, emoji);
  else await chatModel.removeReaction(message.id, auth.userId, emoji);
  return pushUpdate(auth, message.id);
}

export async function pin(auth, messageId, on) {
  const message = await getOwnMessage(auth, messageId);
  await getMine(auth, message.conversation_id, { write: true });
  if (message.deleted_at) throw new AppError(409, 'This message was deleted');
  await chatModel.updateMessage(message.id, on ? { pinned_at: new Date(), pinned_by: auth.userId } : { pinned_at: null, pinned_by: null });
  return pushUpdate(auth, message.id);
}

export async function markRead(auth, id, { messageId }) {
  const { conversation } = await getMine(auth, id);
  await chatModel.markRead(conversation.id, auth.userId, messageId);
  sendTo(auth.orgId, [auth.userId], 'conversation.read', { conversationId: conversation.id, messageId }); // my other tabs
  return chatModel.unreadTotals(auth.orgId, auth.userId);
}

// ---------- Search (Business & Enterprise): only conversations you're in ----------
export async function search(auth, q) {
  requireChannels(auth);
  const words = String(q || '')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .slice(0, 5);
  if (!words.length) return [];
  const rows = await chatModel.search(auth.orgId, auth.userId, words);
  return withReactions(rows, auth.userId);
}

// ---------- Huddle: a video call for the conversation (Meetings) ----------
export async function huddle(auth, id) {
  requireChannels(auth);
  const { conversation } = await getMine(auth, id, { write: true });
  const people = await chatModel.members(auth.orgId, conversation.id);
  const inviteeIds = people.map((p) => p.employee_id).filter((e) => e && Number(e) !== Number(auth.employee?.id));
  if (!inviteeIds.length) throw new AppError(422, 'There’s nobody else here to call');
  const now = new Date();
  const meeting = await createMeeting(auth, {
    title: `Huddle: ${conversation.kind === 'channel' ? `#${conversation.name}` : people.filter((p) => Number(p.user_id) !== Number(auth.userId)).map((p) => p.full_name.split(' ')[0]).join(', ')}`,
    audienceType: 'people',
    audienceId: null,
    inviteeIds,
    date: toDateString(now),
    time: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    durationMinutes: 30,
    repeat: 'none',
    repeatDays: [],
    repeatEvery: 1,
    repeatUntil: null,
    isStandup: false,
    description: null,
    projectId: null,
  }, { quiet: true });
  // A notice in the conversation with a Join button
  const messageId = await chatModel.createMessage(auth.orgId, { conversationId: conversation.id, userId: auth.userId, body: `<huddle:${meeting.id}>` });
  await chatModel.touchConversation(conversation.id);
  const message = (await withReactions([await chatModel.findMessage(auth.orgId, messageId)], auth.userId))[0];
  sendTo(auth.orgId, people.map((p) => Number(p.user_id)), 'message.new', { message, conversationId: conversation.id, notify: people.map((p) => Number(p.user_id)).filter((u) => u !== Number(auth.userId)), kind: conversation.kind, conversationName: conversation.name });
  return { meetingId: meeting.id, message };
}

// ---------- Live connection ----------
export const ticket = (auth) => ({ ticket: ticketFor(auth) });

// "Bola is typing…": only to the others in the conversation, never saved
setTypingHandler(async (context, conversationId, parentId) => {
  try {
    if (!(await chatModel.membership(conversationId, context.userId))) return;
    const others = (await chatModel.memberIds(conversationId)).filter((u) => u !== Number(context.userId));
    sendTo(context.orgId, others, 'typing', { conversationId, parentId, userId: context.userId, name: context.userName });
  } catch {
    /* typing is best-effort */
  }
});
