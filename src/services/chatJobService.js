import * as chatModel from '../models/chatModel.js';
import * as subscriptionModel from '../models/subscriptionModel.js';
import { describeSubscription } from '../utils/subscription.js';
import { deleteFile } from './uploadService.js';
import { emailEach } from './notificationService.js';
import { chatDigestEmail } from './emailService.js';
import { env } from '../config/env.js';
import { pool } from '../config/db.js';

// ============================================================
// CHAT: the scheduler's jobs
//   - DMs and @mentions unread for 30 minutes → one email per person (each message once)
//   - Messages older than the plan keeps them (12 / 18 / 24 months) → deleted for good,
//     with their files
// ============================================================

export const EMAIL_AFTER_MINUTES = 30;

// "<@12> can you check?" → "@Bola can you check?" (for the email)
function readable(body, names) {
  return String(body || '')
    .replace(/<@(\d+)>/g, (m, id) => `@${names.get(Number(id)) || 'someone'}`)
    .replace(/<!channel>/g, '@channel')
    .replace(/<huddle:\d+>/g, 'started a huddle')
    .slice(0, 160);
}

export async function emailUnreadMentions(now = new Date()) {
  const before = new Date(now.getTime() - EMAIL_AFTER_MINUTES * 60 * 1000);
  await chatModel.settleReadMentions(before); // read ones never need an email
  const due = await chatModel.mentionsToEmail(before);
  if (!due.length) return 0;

  const [users] = await pool.query('SELECT id, full_name FROM users WHERE id IN (?)', [[...new Set(due.flatMap((d) => [...String(d.body || '').matchAll(/<@(\d+)>/g)].map((m) => Number(m[1]))).concat(0))]]);
  const names = new Map(users.map((u) => [Number(u.id), u.full_name.split(' ')[0]]));

  // One email per person, with only the messages this run claimed
  const byUser = new Map();
  for (const d of due) {
    if (!(await chatModel.claimMention(d.message_id, d.user_id))) continue; // another run has it
    const k = `${d.organization_id}:${d.user_id}`;
    if (!byUser.has(k)) byUser.set(k, { email: d.email, name: d.full_name, items: [] });
    const files = d.files ? (typeof d.files === 'string' ? JSON.parse(d.files) : d.files) : [];
    byUser.get(k).items.push({
      sender: d.sender_name || 'Workard',
      where: d.kind === 'channel' ? `in #${d.conversation_name}` : 'in a direct message',
      preview: readable(d.body, names) || (files.length ? `📎 ${files[0].name}` : ''),
      conversationId: d.conversation_id,
    });
  }
  let sent = 0;
  for (const person of byUser.values()) {
    const link = `${env.clientUrls[0]}/chat/${person.items[0].conversationId}`;
    await emailEach([person], () => chatDigestEmail({ firstName: person.name.split(' ')[0], items: person.items.slice(0, 8), total: person.items.length, link }));
    sent += 1;
  }
  return sent;
}

// Delete messages older than the company's plan keeps them
export async function deleteExpired(now = new Date()) {
  let deleted = 0;
  for (const orgId of await chatModel.orgsWithMessages()) {
    const sub = describeSubscription(await subscriptionModel.find(orgId));
    const months = sub.limits.chatMonths || 12;
    const before = new Date(now);
    before.setMonth(before.getMonth() - months);
    for (;;) {
      const batch = await chatModel.oldMessages(orgId, before);
      if (!batch.length) break;
      for (const m of batch) {
        const files = m.files ? (typeof m.files === 'string' ? JSON.parse(m.files) : m.files) : [];
        for (const f of files) await deleteFile(f.publicId, f.resourceType || 'image');
      }
      await chatModel.deleteMessages(batch.map((m) => m.id));
      deleted += batch.length;
      if (batch.length < 500) break;
    }
  }
  return deleted;
}
