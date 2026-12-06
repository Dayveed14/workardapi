import * as callModel from '../models/callModel.js';
import * as phoneModel from '../models/phoneModel.js';
import * as employeeModel from '../models/employeeModel.js';
import * as membershipModel from '../models/membershipModel.js';
import * as providers from './phoneProviders/index.js';
import { getCustomerOrFail } from './accessService.js';
import { notify, notifyEmployees } from './notificationService.js';
import { copyRemoteFile, deleteFile } from './uploadService.js';
import { isUsable, available, normalizeNumber, lastTen, localNumber, warnIfLow, canManage, formatNaira } from './phoneService.js';
import { withTransaction } from '../config/db.js';
import { phonePricing, LEGS, HOLD_MINUTES, MAX_CALL_MINUTES } from '../config/phone.js';
import { managedCondition } from '../utils/scope.js';
import { toDateString } from '../utils/dates.js';
import AppError from '../utils/AppError.js';

// ============================================================
// CALLS   making them, taking them, charging them, recordings and reviews.
//
// Charging (the wallet):
//   start   credit for HOLD_MINUTES is HELD (so several staff can't overspend at once);
//           the provider is told to cut the call when the remaining credit runs out
//   end     the call is charged ONCE: whole minutes (rounded up) × price × legs.
//           "Call my phone" has two legs (Workard rings the staff member, then the customer).
//           The hold is released. A lost or repeated "ended" event can't charge twice.
//
// Who sees a call: the person on it, everyone above them in the reporting line, people with
// "phone.view" over them, and owners. Incoming calls nobody answered: owners & phone managers.
// Who reviews it: the same, with "phone.review" instead of "phone.view" (never your own call).
// ============================================================

const me = (auth) => auth.employee?.id ?? null;
const isOwner = (auth) => Boolean(auth.role?.isOwner);
const monthOf = (date = new Date()) => toDateString(date).slice(0, 7);

// ---------- Who can see / review ----------
// null = everyone; otherwise the employee ids this viewer can see calls for
async function visibleIds(auth, permission = 'phone.view') {
  if (isOwner(auth)) return null;
  const ids = new Set();
  if (auth.employee) {
    ids.add(auth.employee.id);
    for (const id of await employeeModel.reportsUnder(auth.orgId, auth.employee.id)) ids.add(Number(id));
  }
  const scope = auth.permissions[permission];
  if (scope) {
    if (scope === 'all') return null;
    for (const id of await employeeModel.idsInScope(auth.orgId, managedCondition(scope, auth.employee))) ids.add(id);
  }
  return [...ids];
}

const seesUnassigned = (auth) => isOwner(auth) || canManage(auth) || auth.permissions['phone.view'] === 'all';

async function canSee(auth, call) {
  if (!call.employee_id) return seesUnassigned(auth);
  const ids = await visibleIds(auth);
  return ids === null || ids.includes(Number(call.employee_id));
}

async function canReview(auth, call) {
  if (call.employee_id && Number(call.employee_id) === me(auth)) return false; // not your own calls
  if (!call.employee_id) return isOwner(auth) || canManage(auth);
  if (isOwner(auth)) return true;
  if (auth.employee && (await employeeModel.bossesOf(auth.orgId, call.employee_id)).has(Number(auth.employee.id))) return true;
  const scope = auth.permissions['phone.review'];
  if (!scope) return false;
  if (scope === 'all') return true;
  return (await employeeModel.idsInScope(auth.orgId, managedCondition(scope, auth.employee))).includes(Number(call.employee_id));
}

async function getVisibleCall(auth, id) {
  const call = await callModel.find(auth.orgId, id);
  if (!call || !(await canSee(auth, call))) throw new AppError(404, 'Call not found');
  return call;
}

// Should this call be recorded? (the company's choice)
function shouldRecord(account, direction, line) {
  const mode = account.recording_mode;
  if (mode === 'all') return true;
  if (mode === direction) return true;
  if (mode === 'selected') return Boolean(line?.record_calls);
  return false;
}

// ---------- Making a call ----------
// { to, customerId } → the call row + (for browser calling) a token for the calling widget
export async function startCall(auth, { to, customerId }) {
  if (!auth.employee) throw new AppError(403, 'Only staff can make calls');
  const provider = providers.current();
  const account = await phoneModel.findAccount(auth.orgId);
  if (!account || !isUsable(account)) throw new AppError(409, 'Business Phone isn’t active for your company. An owner can switch it on from the Phone page.');
  const line = await phoneModel.findLineOf(auth.orgId, auth.employee.id);
  if (!line || !line.is_active) throw new AppError(403, 'You don’t have a phone line. Ask whoever manages the phone to give you one.');
  if (!line.can_call_out) throw new AppError(403, 'Your line can take calls but not make them');

  let customer = null;
  if (customerId) customer = await getCustomerOrFail(auth, 'customers.view', customerId);
  const toNumber = normalizeNumber(to || customer?.phone);
  if (!toNumber) throw new AppError(422, 'Enter a Nigerian phone number', { to: 'e.g. 0803 123 4567' });
  if (toNumber === account.phone_number) throw new AppError(422, 'That’s your own business number', { to: 'Enter someone else’s number' });
  if (!customer) customer = await phoneModel.findCustomerByPhone(auth.orgId, lastTen(toNumber));

  const legs = LEGS[line.call_mode] || 1;
  const perMinute = phonePricing.perMinute * legs;
  const hold = perMinute * HOLD_MINUTES;
  const record = shouldRecord(account, 'outbound', line);

  // Hold the credit and create the call in one step (two staff calling at once can't both
  // use the last of the credit)
  const { callId, maxSeconds } = await withTransaction(async (db) => {
    const locked = await phoneModel.lockAccount(auth.orgId, db);
    const free = available(locked);
    if (free < hold) {
      throw new AppError(409, `Calling credit is too low to start a call (it needs ${formatNaira(hold)}). Ask an owner to top up.`, undefined, 'LOW_CREDIT');
    }
    await phoneModel.changeWallet(auth.orgId, { heldBy: hold }, db);
    const id = await callModel.create(
      auth.orgId,
      {
        direction: 'outbound',
        status: 'dialing',
        employeeId: auth.employee.id,
        customerId: customer?.id,
        fromNumber: locked.phone_number,
        toNumber,
        callMode: line.call_mode,
        legs,
        provider: provider.name,
        pricePerMinKobo: phonePricing.perMinute,
        holdKobo: hold,
        record,
      },
      db
    );
    return { callId: id, maxSeconds: Math.min(MAX_CALL_MINUTES, Math.floor(free / perMinute)) * 60 };
  });

  try {
    const placed = await provider.startCall({
      callId,
      from: account.phone_number,
      to: toNumber,
      mode: line.call_mode,
      agentMobile: line.mobile,
      record,
      maxSeconds,
    });
    await callModel.setProviderId(callId, placed.providerCallId);
  } catch (err) {
    console.error('Phone: provider refused the call:', err.message);
    await settleFailed(auth.orgId, callId);
    throw new AppError(502, 'The phone network couldn’t place the call. Please try again in a moment.');
  }

  const call = await callModel.find(auth.orgId, callId);
  const browser = line.call_mode === 'browser' ? await provider.clientToken({ orgId: auth.orgId, employeeId: auth.employee.id, extension: line.extension }) : null;
  return { call, browser, maxMinutes: Math.floor(maxSeconds / 60) };
}

// The provider never connected the call: release the hold, charge nothing
async function settleFailed(orgId, callId) {
  await withTransaction(async (db) => {
    const [[call]] = await db.query('SELECT * FROM calls WHERE id = ? FOR UPDATE', [callId]);
    if (call.settled_at) return;
    await phoneModel.lockAccount(orgId, db);
    await phoneModel.changeWallet(orgId, { heldBy: -Number(call.hold_kobo) }, db);
    await callModel.update(callId, { status: 'failed', ended_at: new Date(), settled_at: new Date() }, db);
  });
}

export async function hangup(auth, id) {
  const call = await getVisibleCall(auth, id);
  if (Number(call.employee_id) !== me(auth) && !isOwner(auth)) throw new AppError(403, 'You can only end your own calls');
  if (call.settled_at) return call;
  const provider = providers.byName(call.provider);
  if (provider && call.provider_call_id) await provider.hangup({ providerCallId: call.provider_call_id });
  return call;
}

// ---------- The call log ----------
export async function listCalls(auth, query) {
  const page = query.page || 1;
  const limit = query.limit || 25;
  let employeeIds = await visibleIds(auth);
  if (query.view === 'mine') employeeIds = auth.employee ? [auth.employee.id] : [];
  if (query.customerId) await getCustomerOrFail(auth, 'customers.view', query.customerId);
  const { rows, total } = await callModel.list(auth.orgId, {
    employeeIds,
    seeUnassigned: query.view !== 'mine' && seesUnassigned(auth),
    direction: query.direction,
    status: query.status,
    from: query.from,
    to: query.to,
    q: query.q,
    employeeId: query.employeeId,
    customerId: query.customerId,
    flagged: query.flagged,
    limit,
    offset: (page - 1) * limit,
  });
  const showMoney = isOwner(auth);
  return {
    calls: rows.map((c) => publicCall(c, showMoney)),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    summary: seesUnassigned(auth) ? await callModel.monthSummary(auth.orgId, monthOf()) : null,
  };
}

function publicCall(c, showMoney = false) {
  const { hold_kobo: _hold, price_per_min_kobo: _price, recording_public_id: _pid, ...rest } = c;
  if (!showMoney) {
    delete rest.charge_kobo;
    delete rest.recording_charge_kobo;
  }
  return rest;
}

export async function getCall(auth, id) {
  const call = await getVisibleCall(auth, id);
  const [reviews, reviewable] = await Promise.all([callModel.listReviews(call.id), canReview(auth, call)]);
  return {
    ...publicCall(call, isOwner(auth)),
    reviews,
    canReview: reviewable,
    canEditNotes: Number(call.employee_id) === me(auth) || reviewable,
    myReview: reviews.find((r) => r.reviewer_user_id === auth.userId) || null,
  };
}

export async function updateNotes(auth, id, { notes }) {
  const call = await getVisibleCall(auth, id);
  if (Number(call.employee_id) !== me(auth) && !(await canReview(auth, call))) throw new AppError(403, 'Only the person on the call or their manager can add notes');
  await callModel.update(call.id, { notes: notes || null });
  return getCall(auth, id);
}

export async function setFlag(auth, id, { flagged, note }) {
  const call = await getVisibleCall(auth, id);
  if (!(await canReview(auth, call))) throw new AppError(403, 'Only managers above this person (or an owner) can flag their calls');
  await callModel.update(call.id, { flagged: flagged ? 1 : 0, flag_note: flagged ? note || null : null, flagged_by: flagged ? auth.userId : null });
  return getCall(auth, id);
}

export async function review(auth, id, { score, comment }) {
  const call = await getVisibleCall(auth, id);
  if (!(await canReview(auth, call))) throw new AppError(403, 'Only managers above this person (or an owner) can review their calls');
  await callModel.saveReview(auth.orgId, call.id, auth.userId, { score, comment });
  if (call.employee_id) {
    await notifyEmployees(auth.orgId, [call.employee_id], {
      type: 'phone.call_reviewed',
      title: `${auth.userName} reviewed your call with ${call.customer_name || localNumber(call.direction === 'outbound' ? call.to_number : call.from_number)}: ${score}/5`,
      body: comment ? comment.slice(0, 160) : null,
      link: `/phone/calls/${call.id}`,
      actorUserId: auth.userId,
    });
  }
  return getCall(auth, id);
}

export async function removeReview(auth, id) {
  const call = await getVisibleCall(auth, id);
  await callModel.deleteReview(call.id, auth.userId);
  return getCall(auth, id);
}

// ============================================================
// WEBHOOKS   the provider tells us what's happening on a call
// ============================================================
export async function handleWebhook(providerName, { rawBody, headers }) {
  const provider = providers.byName(providerName);
  if (!provider) throw new AppError(404, 'Unknown phone provider');
  if (!provider.verifyWebhook({ rawBody, headers })) throw new AppError(401, 'Invalid signature');
  const event = provider.parseWebhook({ rawBody, headers });

  switch (event.type) {
    case 'incoming':
      return provider.respond(await incoming(provider, event));
    case 'menu':
      return provider.respond(await menuChoice(provider, event));
    case 'answered':
      await answered(provider, event);
      break;
    case 'ended':
      await ended(provider, event);
      break;
    case 'recording':
      await recording(provider, event, false);
      break;
    case 'voicemail':
      await recording(provider, event, true);
      break;
    default:
      break; // events we don't use
  }
  return { contentType: 'application/json', body: JSON.stringify({ ok: true }) };
}

// Is the company open right now? (no hours set = always)
function isOpen(hours, now = new Date()) {
  if (!hours?.days?.length) return true;
  const day = now.getDay() || 7;
  const time = now.toTimeString().slice(0, 5);
  return hours.days.includes(day) && time >= hours.start && time < hours.end;
}

async function ringTargets(orgId, employeeIds) {
  const lines = employeeIds ? await phoneModel.activeLinesFor(orgId, employeeIds) : (await phoneModel.listLines(orgId)).filter((l) => l.is_active && l.employee_status === 'active');
  return lines.map((l) => ({ extension: l.extension, mode: l.call_mode, mobile: l.mobile }));
}

// Somebody rang a company's number
async function incoming(provider, event) {
  const to = normalizeNumber(event.to);
  const account = to ? await phoneModel.findByNumber(to) : null;
  if (!account || !isUsable(account)) return { action: 'reject', say: 'Sorry, this number is not available at the moment.' };
  const orgId = account.organization_id;

  let call = await callModel.findByProviderId(provider.name, event.providerCallId);
  if (!call) {
    const from = normalizeNumber(event.from) || String(event.from || 'unknown').slice(0, 20);
    const customer = await phoneModel.findCustomerByPhone(orgId, lastTen(from));
    const id = await callModel.create(orgId, {
      direction: 'inbound',
      status: 'ringing',
      customerId: customer?.id,
      fromNumber: from,
      toNumber: to,
      provider: provider.name,
      providerCallId: event.providerCallId,
      pricePerMinKobo: phonePricing.inboundPerMinute,
      record: shouldRecord(account, 'inbound'),
    });
    call = await callModel.find(orgId, id);
  }

  const greeting = account.greeting || 'Thank you for calling.';
  const after = account.voicemail_on ? 'voicemail' : 'hangup';
  if (!isOpen(account.hours)) {
    return account.voicemail_on
      ? { action: 'voicemail', say: `${greeting} We’re closed right now. Please leave a message after the tone.` }
      : { action: 'hangup', say: `${greeting} We’re closed right now. Please call back during business hours.` };
  }
  if (account.menu?.length) {
    const options = account.menu.map((o) => ({ digit: o.digit, label: o.label }));
    return { action: 'menu', say: `${greeting} ${options.map((o) => `For ${o.label}, press ${o.digit}.`).join(' ')}`, options, record: call.record };
  }
  const targets = await ringTargets(orgId, null);
  if (!targets.length) return { action: after, say: `${greeting} Nobody is available right now.` };
  return { action: 'ring', say: greeting, targets, record: call.record, then: after };
}

// The caller pressed a number on the menu
async function menuChoice(provider, event) {
  const call = await callModel.findByProviderId(provider.name, event.providerCallId);
  if (!call) return { action: 'hangup', say: 'Sorry, something went wrong. Please call again.' };
  const account = await phoneModel.findAccount(call.organization_id);
  const option = (account.menu || []).find((o) => o.digit === String(event.digit));
  if (!option) {
    const options = account.menu.map((o) => ({ digit: o.digit, label: o.label }));
    return { action: 'menu', say: `Sorry, that’s not an option. ${options.map((o) => `For ${o.label}, press ${o.digit}.`).join(' ')}`, options, record: call.record };
  }
  await callModel.update(call.id, { menu_choice: option.digit });
  const targets = await ringTargets(call.organization_id, option.employeeIds);
  const after = account.voicemail_on ? 'voicemail' : 'hangup';
  if (!targets.length) return { action: after, say: `Nobody in ${option.label} is available right now.` };
  return { action: 'ring', say: `Connecting you to ${option.label}.`, targets, record: call.record, then: after };
}

async function answered(provider, event) {
  const call = await callModel.findByProviderId(provider.name, event.providerCallId);
  if (!call || call.settled_at) return;
  const fields = { status: 'in_progress', answered_at: call.answered_at || new Date() };
  // Incoming: who picked up (by their extension)
  if (call.direction === 'inbound' && event.extension) {
    const line = (await phoneModel.listLines(call.organization_id)).find((l) => l.extension === String(event.extension));
    if (line) fields.employee_id = line.employee_id;
  }
  await callModel.update(call.id, fields);
}

// The call is over: charge it once and release the hold
async function ended(provider, event) {
  const settled = await withTransaction(async (db) => {
    const call = await callModel.lockByProviderId(provider.name, event.providerCallId, db);
    if (!call || call.settled_at) return null; // unknown, or already charged (a repeated event)
    const talked = event.status === 'completed' && event.durationSec > 0;
    const minutes = talked ? Math.ceil(event.durationSec / 60) : 0;
    const charge = minutes * Number(call.price_per_min_kobo) * Number(call.legs);
    let status;
    if (call.direction === 'outbound') status = talked ? 'completed' : ['no_answer', 'busy', 'failed'].includes(event.status) ? event.status : 'no_answer';
    else status = talked ? 'completed' : call.status === 'voicemail' ? 'voicemail' : 'missed';

    await phoneModel.lockAccount(call.organization_id, db);
    const wallet = await phoneModel.changeWallet(call.organization_id, { balanceBy: -charge, heldBy: -call.hold_kobo }, db);
    if (charge > 0) {
      await phoneModel.addLedger(
        call.organization_id,
        {
          kind: 'call',
          amount: -charge,
          balanceAfter: wallet.balance,
          callId: call.id,
          description: `${call.direction === 'outbound' ? 'Call to' : 'Call from'} ${localNumber(call.direction === 'outbound' ? call.to_number : call.from_number)} · ${minutes} min${call.legs > 1 ? ' (via mobile, 2 legs)' : ''}`,
        },
        db
      );
    }
    await callModel.update(
      call.id,
      { status, ended_at: new Date(), duration_sec: talked ? event.durationSec : 0, billed_minutes: minutes, charge_kobo: charge, settled_at: new Date() },
      db
    );
    return { ...call, status, charge };
  });
  if (!settled) return;
  if (settled.charge > 0) await warnIfLow(settled.organization_id);
  if (settled.direction === 'inbound' && settled.status === 'missed') await tellAboutMissed(settled, false);
}

// Missed call / new voicemail → the people it would have rung (or the owners)
async function tellAboutMissed(call, voicemail) {
  const account = await phoneModel.findAccount(call.organization_id);
  const option = call.menu_choice ? (account.menu || []).find((o) => o.digit === call.menu_choice) : null;
  const caller = call.customer_name || (await phoneModel.findCustomerByPhone(call.organization_id, lastTen(call.from_number)))?.name || call.from_number;
  const note = {
    type: voicemail ? 'phone.voicemail' : 'phone.missed',
    title: voicemail ? `New voicemail from ${localNumber(caller)}` : `Missed call from ${localNumber(caller)}`,
    body: option ? `They chose ${option.label}.` : null,
    link: `/phone/calls/${call.id}`,
  };
  if (option?.employeeIds?.length) await notifyEmployees(call.organization_id, option.employeeIds, note);
  else {
    const holders = (await phoneModel.listLines(call.organization_id)).filter((l) => l.is_active).map((l) => l.employee_id);
    if (holders.length) await notifyEmployees(call.organization_id, holders, note);
    else await notify(call.organization_id, await membershipModel.ownerUserIds(call.organization_id), note);
  }
}

// A recording (or voicemail) is ready at the provider: keep our own copy, charge any
// minutes over the month's allowance (once)
async function recording(provider, event, voicemail) {
  const call = await callModel.findByProviderId(provider.name, event.providerCallId);
  if (!call || call.recording_url || !event.recordingUrl) return;
  const seconds = event.recordingSeconds ?? call.duration_sec ?? 0;
  // Claim it first: the same event arriving twice is handled once
  if (!(await callModel.claimRecording(call.id, event.recordingUrl, seconds))) return;
  let stored;
  try {
    stored = await copyRemoteFile(event.recordingUrl, { orgId: call.organization_id, subfolder: 'calls' });
  } catch (err) {
    console.error('Phone: could not copy the recording, keeping the provider’s link:', err.message);
    stored = { url: event.recordingUrl, publicId: null };
  }
  await callModel.update(call.id, { recording_url: stored.url, recording_public_id: stored.publicId, ...(voicemail ? { status: 'voicemail' } : {}) });
  const month = monthOf(new Date(call.started_at));
  const usedBefore = await callModel.recordedMinutesInMonth(call.organization_id, month, call.id);

  const minutes = Math.ceil(seconds / 60);
  const included = phonePricing.recordingIncludedMinutes;
  const over = Math.max(0, usedBefore + minutes - included) - Math.max(0, usedBefore - included);
  const charge = over * phonePricing.recordingPerMinute;
  if (charge > 0) {
    await withTransaction(async (db) => {
      const [[locked]] = await db.query('SELECT recording_charge_kobo FROM calls WHERE id = ? FOR UPDATE', [call.id]);
      if (Number(locked.recording_charge_kobo) > 0) return;
      await phoneModel.lockAccount(call.organization_id, db);
      const wallet = await phoneModel.changeWallet(call.organization_id, { balanceBy: -charge }, db);
      await phoneModel.addLedger(
        call.organization_id,
        { kind: 'recording', amount: -charge, balanceAfter: wallet.balance, callId: call.id, description: `Recording, ${over} min over this month’s ${included} included` },
        db
      );
      await callModel.update(call.id, { recording_charge_kobo: charge }, db);
    });
    await warnIfLow(call.organization_id);
  }
  if (voicemail) await tellAboutMissed({ ...call, status: 'voicemail' }, true);
}

// ---------- Daily tidy-up ----------
// Calls whose "ended" event never came (after the longest possible call): release the hold,
// charge nothing. Recordings past the company's retention period are deleted.
export async function runDaily() {
  let closed = 0;
  for (const call of await callModel.staleOpen(MAX_CALL_MINUTES + 60)) {
    await settleFailed(call.organization_id, call.id);
    closed += 1;
  }
  let deleted = 0;
  for (const rec of await callModel.expiredRecordings()) {
    if (rec.recording_public_id) await deleteFile(rec.recording_public_id, 'video');
    await callModel.update(rec.id, { recording_url: null, recording_public_id: null, recording_deleted_at: new Date() });
    deleted += 1;
  }
  return { closed, deleted };
}

// The pretend provider's buttons (development only): send an event as if the network had
export async function simulate(auth, id, { event, durationSec, extension, digit }) {
  const provider = providers.current();
  if (provider?.name !== 'fake') throw new AppError(404, 'Not available');
  const call = await getVisibleCall(auth, id);
  const body = Buffer.from(
    JSON.stringify({ event, callId: call.provider_call_id, durationSec, status: 'completed', extension, digit, recordingUrl: event === 'recording' ? 'https://example.com/demo-recording.mp3' : undefined, recordingSeconds: durationSec })
  );
  return handleWebhook('fake', { rawBody: body, headers: { 'x-phone-signature': provider.sign(body) } });
}
