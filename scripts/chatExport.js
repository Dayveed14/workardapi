// ============================================================
// CHAT EXPORT FOR AN INVESTIGATION   (Workard staff only, on the server)
//
// Chat is private: no screen in Workard shows anyone else's messages, not to owners,
// HR or Workard admins. When a company formally asks for messages in an investigation,
// Workard runs this on the server and sends them the file. Each export is recorded in
// the company's activity log (who asked, why, by whom).
//
//   node scripts/chatExport.js --org 12 --user 345 --from 2026-11-01 --to 2026-12-01 \
//        --reason "HR case 2026-14: complaint by A. Bello" --requested-by "Hauwa Bello (HR)" --by "David (Workard)"
//
//   --org            the company (required)
//   --user           a person: every conversation they're in      } one of these
//   --conversation   one conversation                               }
//   --from / --to    dates (to is not included); default: the last 30 days
//   --reason, --requested-by, --by   required: what it's for, who asked, who ran it
//
// Writes  exports/chat-<org>-<time>.csv  (one row per message) and prints the path.
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../src/config/db.js';
import { exportMessages } from '../src/models/chatModel.js';
import * as auditModel from '../src/models/auditModel.js';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];

const fail = (msg) => {
  console.error(`✖ ${msg}`);
  process.exit(1);
};
const orgId = Number(args.org);
if (!orgId) fail('--org is required');
if (!args.user && !args.conversation) fail('Give --user or --conversation');
for (const k of ['reason', 'requested-by', 'by']) if (!args[k] || args[k].length < 3) fail(`--${k} is required`);
const day = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const to = day(args.to) ? args.to : new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const from = day(args.from) ? args.from : new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);

const [[org]] = await pool.query('SELECT id, name FROM organizations WHERE id = ?', [orgId]);
if (!org) fail(`No company with id ${orgId}`);

const rows = await exportMessages({ orgId, userId: args.user ? Number(args.user) : null, conversationId: args.conversation ? Number(args.conversation) : null, from, to });

const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const lines = [
  ['message_id', 'conversation_id', 'conversation', 'thread_of', 'sent_at', 'sender', 'sender_email', 'text', 'files', 'edited_at', 'deleted_at'].join(','),
  ...rows.map((r) => {
    const files = r.files ? (typeof r.files === 'string' ? JSON.parse(r.files) : r.files) : [];
    const where = r.kind === 'channel' ? `#${r.conversation_name}` : r.kind === 'group' ? 'group message' : 'direct message';
    return [r.id, r.conversation_id, where, r.parent_id || '', r.created_at, r.sender || 'Workard', r.sender_email || '', r.body || (r.deleted_at ? '(deleted by the sender)' : ''), files.map((f) => `${f.name} ${f.url}`).join(' | '), r.edited_at || '', r.deleted_at || '']
      .map(cell)
      .join(',');
  }),
];

const dir = path.resolve('exports');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `chat-${orgId}-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
fs.writeFileSync(file, `﻿${lines.join('\n')}\n`); // BOM so Excel reads ₦ and names correctly

await auditModel.log({
  orgId,
  userId: null,
  action: 'chat.exported_for_investigation',
  details: `${rows.length} messages (${args.user ? `person #${args.user}` : `conversation #${args.conversation}`}, ${from} to ${to}). Asked by ${args['requested-by']}. Reason: ${args.reason}. Exported by ${args.by} (Workard).`,
});

console.log(`✔ ${rows.length} messages from ${org.name} → ${file}`);
console.log('  Send this file only to the person who asked, then delete it from the server.');
await pool.end();
