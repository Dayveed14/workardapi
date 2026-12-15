import { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { findContext } from '../models/membershipModel.js';

// ============================================================
// LIVE UPDATES (WebSocket at /api/chat/socket)
//
//   1. The browser asks for a ticket: GET /api/chat/ticket (normal sign-in cookie).
//      A ticket is good for 60 seconds and says who you are and in which company.
//   2. It opens  wss://<api>/api/chat/socket?ticket=…  (straight to the API server, since
//      Vercel can't forward WebSockets). The ticket is checked, then your sign-in is
//      checked again in the database, like every request.
//   3. The server PUSHES chat events to the people they're for. Everything you DO
//      (send, edit, react…) still goes through the normal REST API, with its checks.
//
//   Also: who's online (per company) and "typing…" (sent on, never saved).
//   One server keeps everyone's connections in memory. More than one server would
//   need Redis to pass events between them.
// ============================================================

const TICKET_SECONDS = 60;
const sockets = new Map(); // `${orgId}:${userId}` → Set of sockets
let wss = null;

export function ticketFor(auth) {
  return jwt.sign({ sub: String(auth.userId), oid: auth.orgId, typ: 'socket' }, env.jwt.accessSecret, { expiresIn: TICKET_SECONDS });
}

const key = (orgId, userId) => `${Number(orgId)}:${Number(userId)}`;

// Send an event to these people (every tab they have open)
export function sendTo(orgId, userIds, event, data) {
  const message = JSON.stringify({ event, data });
  for (const userId of new Set(userIds.map(Number))) {
    for (const ws of sockets.get(key(orgId, userId)) || []) {
      if (ws.readyState === 1) ws.send(message);
    }
  }
}

// Who in this company has Workard open right now
export function onlineUserIds(orgId) {
  const prefix = `${Number(orgId)}:`;
  return [...sockets.keys()].filter((k) => k.startsWith(prefix) && sockets.get(k).size).map((k) => Number(k.slice(prefix.length)));
}

export const isOnline = (orgId, userId) => (sockets.get(key(orgId, userId))?.size || 0) > 0;

// Typing: a handler chatService sets (checks they're in the conversation, tells the others)
let onTyping = null;
export function setTypingHandler(fn) {
  onTyping = fn;
}

function presenceChanged(orgId, userId, online) {
  const everyone = onlineUserIds(orgId);
  sendTo(orgId, everyone, 'presence', { userId: Number(userId), online });
}

export function attach(server) {
  wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname !== '/api/chat/socket') return socket.destroy();
      // Only our own web app may connect
      const origin = req.headers.origin;
      if (origin && !env.clientUrls.includes(origin)) return socket.destroy();
      const payload = jwt.verify(url.searchParams.get('ticket') || '', env.jwt.accessSecret);
      if (payload.typ !== 'socket') return socket.destroy();
      const context = await findContext(Number(payload.sub), Number(payload.oid));
      if (!context || context.locked || !context.subscription.usable || !context.subscription.features.includes('chat')) return socket.destroy();
      wss.handleUpgrade(req, socket, head, (ws) => connected(ws, context));
    } catch {
      socket.destroy();
    }
  });

  // Drop connections that stopped answering (closed laptop, lost network)
  const timer = setInterval(() => {
    for (const set of sockets.values()) {
      for (const ws of set) {
        if (!ws.alive) ws.terminate();
        else {
          ws.alive = false;
          ws.ping();
        }
      }
    }
  }, 30_000);
  timer.unref();
}

function connected(ws, context) {
  const k = key(context.orgId, context.userId);
  const firstTab = !sockets.get(k)?.size;
  if (!sockets.has(k)) sockets.set(k, new Set());
  sockets.get(k).add(ws);
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));

  ws.send(JSON.stringify({ event: 'hello', data: { online: onlineUserIds(context.orgId) } }));
  if (firstTab) presenceChanged(context.orgId, context.userId, true);

  // Only "typing" comes in this way; it's never saved
  let lastTyping = 0;
  ws.on('message', (raw) => {
    try {
      const { event, data } = JSON.parse(String(raw));
      if (event === 'typing' && onTyping && Date.now() - lastTyping > 2000) {
        lastTyping = Date.now();
        onTyping(context, Number(data?.conversationId), data?.parentId ? Number(data.parentId) : null);
      }
    } catch {
      /* ignore bad messages */
    }
  });

  ws.on('close', () => {
    const set = sockets.get(k);
    set?.delete(ws);
    if (set && !set.size) {
      sockets.delete(k);
      presenceChanged(context.orgId, context.userId, false);
    }
  });
}

// Someone lost access (left the company): close their connections now
export function disconnect(orgId, userId) {
  for (const ws of sockets.get(key(orgId, userId)) || []) ws.close(4001, 'Access ended');
}

export function close() {
  wss?.close();
}
