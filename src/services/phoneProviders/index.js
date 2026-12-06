import { env } from '../../config/env.js';
import * as fake from './fakeProvider.js';

// ============================================================
// VOICE PROVIDERS   the phone network under Business Phone.
//
// Workard does everything the business sees (numbers per company, staff lines, call log,
// recordings, reviews, wallet). A provider only carries the calls. Every provider file
// offers the same functions, so the provider can be swapped (or a second one added)
// without touching the rest of the code:
//
//   buyNumber({ orgId, businessName, cacNumber, businessAddress })
//                                    → { phoneNumber, providerNumberId, status: 'active' | 'pending' }
//   releaseNumber({ providerNumberId })
//   startCall({ callId, from, to, mode, agentMobile, record, maxSeconds })   → { providerCallId }
//   hangup({ providerCallId })
//   clientToken({ orgId, employeeId, extension })   → { token, expiresIn }   (calling from the browser)
//   verifyWebhook({ rawBody, headers })   → true / false
//   parseWebhook({ rawBody, headers })    → one event, in Workard's own words:
//       { type: 'incoming' | 'menu' | 'answered' | 'ended' | 'recording' | 'voicemail',
//         providerCallId, from, to, digit, extension, durationSec, status, recordingUrl, recordingSeconds }
//   respond(instruction)   → { contentType, body }   what the provider expects back for an
//       incoming call, in its own format, from Workard's instruction:
//       { action: 'menu', say, options: [{ digit, label }], record }
//       { action: 'ring', say, targets: [{ extension, mode, mobile }], record, then: 'voicemail' | 'hangup' }
//       { action: 'voicemail', say }   { action: 'hangup', say }   { action: 'reject', say }
//
// PHONE_PROVIDER picks one: "fake" (development & tests). Real ones (Africa's Talking,
// PressOne Signals) get a file each here, written against their documentation once chosen.
// ============================================================

const PROVIDERS = { fake };

export function current() {
  return PROVIDERS[env.phone.provider] || null;
}

export function byName(name) {
  return PROVIDERS[name] || null;
}

export const providerName = () => (current() ? env.phone.provider : null);
