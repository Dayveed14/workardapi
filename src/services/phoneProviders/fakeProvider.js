import crypto from 'node:crypto';
import { env } from '../../config/env.js';

// ============================================================
// THE PRETEND PROVIDER   for local development and the tests. Never used in production.
// It hands out made-up Nigerian numbers, "places" calls instantly and reads webhooks
// that are plain JSON signed with PHONE_WEBHOOK_SECRET:
//   header  x-phone-signature: hex HMAC-SHA256 of the raw body
//   body    { "event": "ended", "callId": "fake_…", "durationSec": 95, "status": "completed" }
// The tests (and the "Pretend" buttons in development) send those events to
//   POST /api/webhooks/phone/fake
// ============================================================

export const name = 'fake';
export const placed = []; // calls started, newest last (the tests look at these)
let numberSeq = 0;

export async function buyNumber({ orgId }) {
  numberSeq += 1;
  // +234 20 1xxx xxxx: a made-up Abuja-style landline per company
  const phoneNumber = `+23420${String(10000000 + Number(orgId) * 100 + numberSeq).slice(-8)}`;
  return { phoneNumber, providerNumberId: `fake_num_${orgId}_${numberSeq}`, status: 'active' };
}

export async function releaseNumber() {}

export async function startCall(details) {
  if (details.to === '+2348000000000') throw new Error('The pretend network refused the call'); // for testing failures
  const providerCallId = `fake_${crypto.randomBytes(8).toString('hex')}`;
  placed.push({ ...details, providerCallId });
  return { providerCallId };
}

export async function hangup() {}

export async function clientToken({ orgId, employeeId }) {
  return { token: `fake-token-${orgId}-${employeeId}`, expiresIn: 3600 };
}

export function sign(rawBody) {
  return crypto.createHmac('sha256', env.phone.webhookSecret).update(rawBody).digest('hex');
}

export function verifyWebhook({ rawBody, headers }) {
  const given = String(headers['x-phone-signature'] || '');
  const expected = sign(rawBody);
  return given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export function parseWebhook({ rawBody }) {
  const b = JSON.parse(rawBody.toString('utf8'));
  return {
    type: b.event,
    providerCallId: b.callId,
    from: b.from,
    to: b.to,
    digit: b.digit,
    extension: b.extension,
    durationSec: Number(b.durationSec) || 0,
    status: b.status,
    recordingUrl: b.recordingUrl,
    recordingSeconds: b.recordingSeconds === undefined ? undefined : Number(b.recordingSeconds),
  };
}

export function respond(instruction) {
  return { contentType: 'application/json', body: JSON.stringify(instruction) };
}
