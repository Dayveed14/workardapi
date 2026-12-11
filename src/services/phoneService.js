import crypto from 'node:crypto';
import * as phoneModel from '../models/phoneModel.js';
import * as employeeModel from '../models/employeeModel.js';
import * as membershipModel from '../models/membershipModel.js';
import * as userModel from '../models/userModel.js';
import * as auditModel from '../models/auditModel.js';
import * as paystackService from './paystackService.js';
import * as providers from './phoneProviders/index.js';
import { notify } from './notificationService.js';
import { withTransaction } from '../config/db.js';
import { env } from '../config/env.js';
import { phonePricing, GRACE_DAYS, RECORDING_RETENTION_CHOICES } from '../config/phone.js';
import { toDateString, addDays, formatDateLong } from '../utils/dates.js';
import AppError from '../utils/AppError.js';

// ============================================================
// BUSINESS PHONE   the add-on, the wallet, staff lines and settings.
// (Calls themselves are in callService.)
//
// Money is the owners' business: only owners pay for the add-on, top up the wallet and
// see the balance & statement. "phone.manage" sets up lines, the menu, hours and recording.
//
// The add-on is paid a month at a time, by card (Paystack) or from the wallet, and renews
// itself from the wallet when due. If the wallet can't cover it, calls keep working for
// GRACE_DAYS while owners are reminded; after that the phone stops until it's paid.
// ============================================================

const naira = (kobo) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
export const formatNaira = naira;
const isOwner = (auth) => Boolean(auth.role?.isOwner);
export const canManage = (auth) => isOwner(auth) || Boolean(auth.permissions['phone.manage']);

function requireOwner(auth) {
  if (!isOwner(auth)) throw new AppError(403, 'Only an owner can pay for the phone or top up its wallet');
}
function requireManager(auth) {
  if (!canManage(auth)) throw new AppError(403, 'Only an owner or someone allowed to set up the phone can do this');
}
function requireKey() {
  if (!env.billingPaystackKey) throw new AppError(503, 'Payments are not set up yet (PAYSTACK_SECRET_KEY is missing on the server)');
  return env.billingPaystackKey;
}

// ---------- Numbers ----------
// Nigerian numbers in one form: +234 and 10 digits. "0803 123 4567", "2348031234567" → "+2348031234567".
export function normalizeNumber(raw) {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  let n = digits;
  if (/^0\d{10}$/.test(n)) n = `+234${n.slice(1)}`;
  else if (/^234\d{10}$/.test(n)) n = `+${n}`;
  return /^\+234\d{10}$/.test(n) ? n : null;
}
// +2348031234567 → "0803 123 4567" (for statements and messages)
export function localNumber(n) {
  const m = /^\+234(\d{3})(\d{3})(\d{4})$/.exec(n || '');
  return m ? `0${m[1]} ${m[2]} ${m[3]}` : n;
}
export const lastTen = (number) => (number ? String(number).replace(/\D/g, '').slice(-10) : null);

// ---------- The add-on's state ----------
// off      never paid      active   paid up      grace   unpaid, still working for a few days
// expired  stopped
export function addonState(account, today = toDateString()) {
  if (!account?.active_until) return 'off';
  const until = String(account.active_until).slice(0, 10);
  if (until >= today) return 'active';
  if (addDays(until, GRACE_DAYS) >= today) return 'grace';
  return 'expired';
}

// Can this company make and take calls right now?
export function isUsable(account) {
  return ['active', 'grace'].includes(addonState(account)) && account.number_status === 'active' && Boolean(providers.current());
}

export const available = (account) => account.balance_kobo - account.held_kobo;
export const vatOn = (kobo) => Math.round((kobo * phonePricing.vatPercent) / 100);

// What one month costs with this many active staff lines
export function monthlyFeeFor(lines) {
  const extra = Math.max(0, lines - phonePricing.includedLines);
  return phonePricing.monthlyFee + extra * phonePricing.extraLineFee;
}

export function publicPricing() {
  const p = phonePricing;
  return {
    monthlyFee: p.monthlyFee,
    includedLines: p.includedLines,
    extraLineFee: p.extraLineFee,
    perMinute: p.perMinute,
    inboundPerMinute: p.inboundPerMinute,
    recordingIncludedMinutes: p.recordingIncludedMinutes,
    recordingPerMinute: p.recordingPerMinute,
    minTopUp: p.minTopUp,
    vatPercent: p.vatPercent,
  };
}

// ---------- What the Phone page needs ----------
export async function overview(auth) {
  const account = await phoneModel.ensureAccount(auth.orgId);
  const state = addonState(account);
  const myLine = auth.employee ? await phoneModel.findLineOf(auth.orgId, auth.employee.id) : null;
  const lines = await phoneModel.countActiveLines(auth.orgId);
  const lowCredit = available(account) < phonePricing.perMinute * 2;
  const result = {
    providerConnected: Boolean(providers.current()),
    provider: providers.providerName(),
    state,
    usable: isUsable(account),
    activeUntil: account.active_until,
    graceUntil: account.active_until ? addDays(String(account.active_until).slice(0, 10), GRACE_DAYS) : null,
    number: account.phone_number,
    numberStatus: account.number_status,
    myLine: myLine && myLine.is_active ? publicLine(myLine) : null,
    canManage: canManage(auth),
    isOwner: isOwner(auth),
    lowCredit, // staff learn calls are paused, never the balance
    pricing: isOwner(auth) ? publicPricing() : null, // prices are the owners' business
    activeLines: lines,
  };
  if (canManage(auth)) {
    result.settings = publicSettings(account);
  }
  if (isOwner(auth)) {
    result.wallet = { balance: account.balance_kobo, held: account.held_kobo, available: available(account), lowBalance: phonePricing.lowBalance };
    result.monthlyFee = monthlyFeeFor(Math.max(lines, 1));
    result.autoRenew = account.auto_renew;
    result.renewalProblem = account.renewal_problem;
    result.payments = await phoneModel.listPayments(auth.orgId);
  }
  return result;
}

function publicSettings(a) {
  return {
    businessName: a.business_name,
    cacNumber: a.cac_number,
    businessAddress: a.business_address,
    recordingMode: a.recording_mode,
    recordingRetentionDays: a.recording_retention_days,
    greeting: a.greeting,
    menu: a.menu || [],
    hours: a.hours,
    voicemailOn: a.voicemail_on,
  };
}

export function publicLine(l) {
  return {
    id: l.id,
    employeeId: l.employee_id,
    name: `${l.first_name} ${l.last_name}`,
    photoUrl: l.photo_url,
    jobTitle: l.job_title,
    department: l.department_name,
    extension: l.extension,
    callMode: l.call_mode,
    mobile: l.mobile,
    canCallOut: l.can_call_out,
    recordCalls: l.record_calls,
    isActive: l.is_active && l.employee_status === 'active',
  };
}

// ---------- Business details (the provider needs them for a Nigerian number) ----------
export async function saveBusinessDetails(auth, data) {
  requireManager(auth);
  await phoneModel.ensureAccount(auth.orgId);
  await phoneModel.updateAccount(auth.orgId, data);
  return overview(auth);
}

// ---------- Paying for the add-on ----------
// from = 'wallet' (taken now from the calling credit) or 'card' (Paystack checkout)
export async function payAddon(auth, { from }) {
  requireOwner(auth);
  if (!providers.current()) throw new AppError(503, 'Business Phone isn’t connected to a phone network yet. Please check back soon.');
  const account = await phoneModel.ensureAccount(auth.orgId);
  if (!account.business_name || !account.cac_number || !account.business_address) {
    throw new AppError(422, 'Add your registered business name, CAC number and address first: they’re needed to get you a Nigerian number', {
      businessName: account.business_name ? undefined : 'Required',
    });
  }
  if (!paymentDue(account)) {
    throw new AppError(409, `Business Phone is already paid up to ${formatDateLong(String(account.active_until).slice(0, 10))}. You can pay for the next month from 7 days before.`);
  }
  const fee = monthlyFeeFor(Math.max(await phoneModel.countActiveLines(auth.orgId), 1));
  if (from === 'wallet') {
    const done = await renewFromWallet(auth.orgId, { createdBy: auth.userId });
    if (!done.ok) throw new AppError(409, done.reason);
    await afterActivation(auth.orgId);
    return overview(auth);
  }
  return startCardPayment(auth, { kind: 'addon', credit: fee });
}

// A month can be paid from 7 days before the current one ends (so a double click, or paying
// by card and wallet at once, can't buy two months by accident)
const PAY_AHEAD_DAYS = 7;
function paymentDue(account, today = toDateString()) {
  return !account.active_until || String(account.active_until).slice(0, 10) <= addDays(today, PAY_AHEAD_DAYS);
}

// The next period: from the day after the current one ends (or today, if it has lapsed)
function nextPeriod(account, today = toDateString()) {
  const until = account.active_until ? String(account.active_until).slice(0, 10) : null;
  const start = until && until >= addDays(today, -GRACE_DAYS) ? addDays(until, 1) : today;
  const d = new Date(`${start}T12:00:00`);
  d.setMonth(d.getMonth() + 1);
  return { start, end: addDays(toDateString(d), -1) };
}

// Takes one month's fee from the wallet and extends the add-on. Safe to call twice
// (the ledger allows one add-on charge per period start).
export async function renewFromWallet(orgId, { createdBy = null } = {}) {
  return withTransaction(async (db) => {
    const account = await phoneModel.lockAccount(orgId, db);
    if (!paymentDue(account)) return { ok: false, reason: `Business Phone is already paid up to ${formatDateLong(String(account.active_until).slice(0, 10))}.` };
    const period = nextPeriod(account);
    if (await phoneModel.hasLedgerPeriod(orgId, 'addon', period.start, db)) return { ok: true, already: true };
    const fee = monthlyFeeFor(Math.max(await phoneModel.countActiveLines(orgId, db), 1));
    if (available(account) < fee) {
      return { ok: false, reason: `The wallet has ${naira(available(account))}; the month costs ${naira(fee)}. Top up or pay by card.` };
    }
    const wallet = await phoneModel.changeWallet(orgId, { balanceBy: -fee }, db);
    await phoneModel.addLedger(
      orgId,
      {
        kind: 'addon',
        amount: -fee,
        balanceAfter: wallet.balance,
        periodKey: period.start,
        description: `Business Phone ${formatDateLong(period.start)} – ${formatDateLong(period.end)}`,
        createdBy,
      },
      db
    );
    await phoneModel.setActiveUntil(orgId, period.end, db);
    await auditModel.log({ orgId, userId: createdBy, action: 'phone.renewed', details: `from the wallet, ${naira(fee)}, until ${period.end}` }, db);
    return { ok: true, until: period.end, fee };
  });
}

// After the first payment: get the company its number (if it doesn't have one yet)
async function afterActivation(orgId) {
  const account = await phoneModel.findAccount(orgId);
  if (account.number_status === 'active' || account.provider_number_id) return; // has one, or one is being approved
  const provider = providers.current();
  try {
    const got = await provider.buyNumber({
      orgId,
      businessName: account.business_name,
      cacNumber: account.cac_number,
      businessAddress: account.business_address,
    });
    await phoneModel.setNumber(orgId, { provider: provider.name, phoneNumber: got.phoneNumber, providerNumberId: got.providerNumberId, status: got.status });
    await notify(orgId, await membershipModel.ownerUserIds(orgId), {
      type: 'phone.number_ready',
      title: got.status === 'active' ? `Your business number is ready: ${got.phoneNumber}` : 'Your business number is being set up',
      body: got.status === 'active' ? 'Add your staff on the Phone page and start calling.' : 'The phone network is checking your business details. We’ll tell you when it’s ready.',
      link: '/phone',
    });
  } catch (err) {
    // Paid, but the number couldn't be bought right now: the daily job tries again
    console.error('Phone: could not get a number:', err.message);
    await phoneModel.setNumber(orgId, { provider: provider.name, phoneNumber: null, providerNumberId: null, status: 'pending' });
  }
}

// ---------- Card payments (Paystack): top-ups and the add-on ----------
export async function topUp(auth, { amountKobo }) {
  requireOwner(auth);
  if (!providers.current()) throw new AppError(503, 'Business Phone isn’t connected to a phone network yet.');
  if (amountKobo < phonePricing.minTopUp) {
    throw new AppError(422, `The smallest top-up is ${naira(phonePricing.minTopUp)}`, { amount: `At least ${naira(phonePricing.minTopUp)}` });
  }
  await phoneModel.ensureAccount(auth.orgId);
  return startCardPayment(auth, { kind: 'topup', credit: amountKobo });
}

async function startCardPayment(auth, { kind, credit }) {
  const key = requireKey();
  const vat = vatOn(credit);
  const reference = `wkphone_${crypto.randomBytes(12).toString('hex')}`;
  const paymentId = await phoneModel.createPayment({
    orgId: auth.orgId,
    reference,
    kind,
    amountKobo: credit + vat,
    creditKobo: credit,
    vatKobo: vat,
    createdBy: auth.userId,
  });
  const user = await userModel.findById(auth.userId);
  const { authorizationUrl } = await paystackService.initializeTransaction(key, {
    email: user.email,
    amountKobo: credit + vat,
    reference,
    callbackUrl: `${env.clientUrls[0]}/phone/payment`,
    metadata: { organizationId: auth.orgId, phone: kind },
  });
  await phoneModel.setPaymentUrl(paymentId, authorizationUrl);
  return { reference, authorizationUrl, amountKobo: credit + vat, creditKobo: credit, vatKobo: vat, kind };
}

// Confirms a card payment with Paystack and applies it once (the callback page and the
// webhook can both arrive; whichever is first does the work).
export async function verifyPayment(reference, orgId = null) {
  const payment = await phoneModel.findPaymentByReference(reference);
  if (!payment || (orgId && payment.organization_id !== orgId)) throw new AppError(404, 'Payment not found');
  if (payment.status === 'paid') return { status: 'paid', kind: payment.kind };

  const tx = await paystackService.verifyTransaction(requireKey(), reference);
  if (tx.status !== 'success') {
    if (['failed', 'abandoned', 'reversed'].includes(tx.status)) await phoneModel.markPayment(payment.id, 'failed');
    return { status: tx.status === 'abandoned' ? 'failed' : tx.status, kind: payment.kind };
  }
  if (tx.amountKobo !== Number(payment.amount_kobo) || tx.currency !== 'NGN') {
    console.error(`Phone: amount mismatch for ${reference}: got ${tx.amountKobo} ${tx.currency}`);
    throw new AppError(400, 'The amount paid does not match. Please contact Workard support.');
  }

  const applied = await withTransaction(async (db) => {
    const locked = await phoneModel.lockPayment(reference, db);
    if (locked.status === 'paid') return null;
    await phoneModel.lockAccount(locked.organization_id, db);
    if (locked.kind === 'topup') {
      const wallet = await phoneModel.changeWallet(locked.organization_id, { balanceBy: Number(locked.credit_kobo) }, db);
      await phoneModel.addLedger(
        locked.organization_id,
        { kind: 'topup', amount: Number(locked.credit_kobo), balanceAfter: wallet.balance, paymentId: locked.id, description: 'Top-up by card', createdBy: locked.created_by },
        db
      );
      await phoneModel.setLowBalanceWarned(locked.organization_id, false, db);
    } else {
      const account = await phoneModel.findAccount(locked.organization_id, db);
      const period = nextPeriod(account);
      await phoneModel.setActiveUntil(locked.organization_id, period.end, db);
    }
    await phoneModel.markPayment(locked.id, 'paid', db);
    await auditModel.log(
      { orgId: locked.organization_id, userId: locked.created_by, action: `phone.${locked.kind}`, details: `${naira(locked.credit_kobo)} (+ VAT ${naira(locked.vat_kobo)})` },
      db
    );
    return locked;
  });
  if (applied?.kind === 'addon') await afterActivation(applied.organization_id);
  return { status: 'paid', kind: payment.kind, applied: Boolean(applied) };
}

export async function setAutoRenew(auth, { on }) {
  requireOwner(auth);
  await phoneModel.updateAccount(auth.orgId, { autoRenew: on ? 1 : 0 });
  return overview(auth);
}

// ---------- The wallet statement (owners) ----------
export async function statement(auth, { from, to, page = 1, limit = 50 }) {
  requireOwner(auth);
  const { rows, total } = await phoneModel.listLedger(auth.orgId, { from, to, limit, offset: (page - 1) * limit });
  return { entries: rows, total, page, pages: Math.max(1, Math.ceil(total / limit)) };
}

// Owners are told (at most once a day) when the calling credit runs low
export async function warnIfLow(orgId) {
  const account = await phoneModel.findAccount(orgId);
  if (!account || available(account) >= phonePricing.lowBalance) return;
  const last = account.low_balance_warned_at ? new Date(account.low_balance_warned_at) : null;
  if (last && Date.now() - last.getTime() < 24 * 3600 * 1000) return;
  await phoneModel.setLowBalanceWarned(orgId, true);
  const pausing = available(account) < phonePricing.perMinute * 2;
  await notify(orgId, await membershipModel.ownerUserIds(orgId), {
    type: 'phone.low_balance',
    title: pausing ? 'Calls are paused: the calling credit has run out' : `Calling credit is low: ${naira(available(account))} left`,
    body: 'Top up the wallet on the Phone page so your team can keep calling.',
    link: '/phone?tab=wallet',
  });
}

// ---------- Staff lines ----------
// The lines, plus the active staff who could be given one (for the "Add a line" picker)
export async function listLines(auth) {
  requireManager(auth);
  const [lines, people] = await Promise.all([phoneModel.listLines(auth.orgId), employeeModel.directory(auth.orgId)]);
  const withLine = new Set(lines.map((l) => l.employee_id));
  return {
    lines: lines.map(publicLine),
    available: people
      .filter((p) => p.status === 'active' && !withLine.has(p.id))
      .map((p) => ({ id: p.id, name: `${p.first_name} ${p.last_name}`, department: p.department_name })),
    included: phonePricing.includedLines,
    extraLineFee: isOwner(auth) ? phonePricing.extraLineFee : null, // only owners see prices
  };
}

async function checkLine(auth, data, lineId = null) {
  if (data.callMode === 'phone') {
    const mobile = normalizeNumber(data.mobile);
    if (!mobile) throw new AppError(422, 'Enter their own Nigerian mobile number (calls ring it first)', { mobile: 'e.g. 0803 123 4567' });
    data.mobile = mobile;
  } else if (data.mobile) {
    data.mobile = normalizeNumber(data.mobile) || null;
  }
  const lines = await phoneModel.listLines(auth.orgId);
  if (lines.some((l) => l.extension === data.extension && l.id !== Number(lineId))) {
    throw new AppError(409, `Extension ${data.extension} is already someone else’s`, { extension: 'Already used' });
  }
}

export async function addLine(auth, data) {
  requireManager(auth);
  const employee = await employeeModel.findById(auth.orgId, data.employeeId);
  if (!employee || employee.status !== 'active') throw new AppError(422, 'Choose an active employee', { employeeId: 'Choose someone' });
  if (await phoneModel.findLineOf(auth.orgId, employee.id)) throw new AppError(409, `${employee.first_name} already has a phone line`);
  data.extension = data.extension || (await phoneModel.nextExtension(auth.orgId));
  await checkLine(auth, data);
  const id = await phoneModel.createLine(auth.orgId, { ...data, employeeId: employee.id });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'phone.line_added', details: `${employee.first_name} ${employee.last_name} (ext ${data.extension})` });
  const included = phonePricing.includedLines;
  const count = await phoneModel.countActiveLines(auth.orgId);
  return { line: publicLine(await phoneModel.findLine(auth.orgId, id)), extraLine: count > included };
}

export async function updateLine(auth, id, data) {
  requireManager(auth);
  const line = await phoneModel.findLine(auth.orgId, id);
  if (!line) throw new AppError(404, 'Phone line not found');
  await checkLine(auth, data, id);
  await phoneModel.updateLine(auth.orgId, id, data);
  return publicLine(await phoneModel.findLine(auth.orgId, id));
}

export async function removeLine(auth, id) {
  requireManager(auth);
  const line = await phoneModel.findLine(auth.orgId, id);
  if (!line) throw new AppError(404, 'Phone line not found');
  await phoneModel.deleteLine(auth.orgId, id);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'phone.line_removed', details: `${line.first_name} ${line.last_name}` });
  return { removed: true };
}

// A staff member can switch how their own calls ring (browser / their mobile)
export async function updateMyLine(auth, { callMode, mobile }) {
  const line = auth.employee ? await phoneModel.findLineOf(auth.orgId, auth.employee.id) : null;
  if (!line) throw new AppError(404, 'You don’t have a phone line');
  const data = { ...publicLineToData(line), callMode, mobile };
  await checkLine(auth, data, line.id);
  await phoneModel.updateLine(auth.orgId, line.id, data);
  return publicLine(await phoneModel.findLine(auth.orgId, line.id));
}

const publicLineToData = (l) => ({
  extension: l.extension,
  callMode: l.call_mode,
  mobile: l.mobile,
  canCallOut: l.can_call_out,
  recordCalls: l.record_calls,
  isActive: l.is_active,
});

// ---------- Settings: menu, hours, voicemail, recording ----------
export async function updateSettings(auth, data) {
  requireManager(auth);
  if (data.recordingRetentionDays !== undefined && !RECORDING_RETENTION_CHOICES.includes(data.recordingRetentionDays)) {
    throw new AppError(422, 'Choose how long to keep recordings', { recordingRetentionDays: RECORDING_RETENTION_CHOICES.join(', ') + ' days' });
  }
  if (data.menu) {
    const digits = new Set();
    const lineHolders = new Set((await phoneModel.listLines(auth.orgId)).map((l) => l.employee_id));
    for (const option of data.menu) {
      if (digits.has(option.digit)) throw new AppError(422, `Two menu options use ${option.digit}`, { menu: 'Each option needs its own number' });
      digits.add(option.digit);
      const missing = option.employeeIds.filter((id) => !lineHolders.has(id));
      if (missing.length) throw new AppError(422, `“${option.label}” rings someone without a phone line`, { menu: 'Give them a line first' });
    }
  }
  await phoneModel.ensureAccount(auth.orgId);
  await phoneModel.updateAccount(auth.orgId, { ...data, voicemailOn: data.voicemailOn === undefined ? undefined : data.voicemailOn ? 1 : 0 });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'phone.settings_updated', details: Object.keys(data).join(', ') });
  return overview(auth);
}

// ---------- Daily job: renewals, numbers still to get ----------
export async function runDaily(today = toDateString()) {
  const result = { renewed: 0, reminded: 0, numbers: 0 };
  for (const account of await phoneModel.accountsWithFlag()) {
    const orgId = account.organization_id;
    const until = String(account.active_until).slice(0, 10);
    const state = addonState(account, today);

    // Due (today is past the paid period): renew from the wallet if allowed
    if (until < today && state !== 'expired' && account.auto_renew) {
      const done = await renewFromWallet(orgId);
      if (done.ok) {
        result.renewed += done.already ? 0 : 1;
        if (!done.already) {
          await notify(orgId, await membershipModel.ownerUserIds(orgId), {
            type: 'phone.renewed',
            title: `Business Phone renewed until ${formatDateLong(done.until)}`,
            body: `${naira(done.fee)} was taken from the calling credit.`,
            link: '/phone?tab=wallet',
          });
        }
        continue;
      }
      const graceEnd = addDays(until, GRACE_DAYS);
      await phoneModel.setRenewalProblem(orgId, `Renewal is due and the wallet can’t cover it. Calls stop after ${formatDateLong(graceEnd)}.`);
      await notify(orgId, await membershipModel.ownerUserIds(orgId), {
        type: 'phone.renewal_due',
        title: 'Business Phone renewal is due',
        body: `${done.reason} Calls stop after ${formatDateLong(graceEnd)}.`,
        link: '/phone?tab=wallet',
      });
      result.reminded += 1;
    }

    // Paid but still waiting for a number (the provider was busy): try again
    if (['active', 'grace'].includes(state) && !account.provider_number_id && providers.current()) {
      await afterActivation(orgId);
      result.numbers += 1;
    }
  }
  return result;
}
