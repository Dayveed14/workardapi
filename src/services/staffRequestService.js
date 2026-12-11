import * as requestModel from '../models/staffRequestModel.js';
import { toDateString } from '../utils/dates.js';
import { recordAutomatic } from './financeService.js';
import * as employeeModel from '../models/employeeModel.js';
import * as employeePayModel from '../models/employeePayModel.js';
import * as payrollRunModel from '../models/payrollRunModel.js';
import * as auditModel from '../models/auditModel.js';
import { notify, notifyEmployees, reviewersFor } from './notificationService.js';
import * as approvalService from './approvalService.js';
import { withTransaction } from '../config/db.js';
import { repaymentPlan } from '../config/requestRules.js';
import { getRules } from './requestSettingsService.js';
import { formatNaira } from '../utils/money.js';
import AppError from '../utils/AppError.js';

// ============================================================
// SALARY ADVANCES & LOANS
//   employee asks  → 1. their line manager endorses it (or turns it down). They know the
//                       person, so they can spot a request that doesn't add up.
//                    2. Finance (loans.approve) approves or rejects it. A Finance person's own
//                       request, or a company with nobody in Finance, goes to the owner.
//                    (approvalService: 24h reminders, moves up the line after 3 days)
//   payroll team   → pays the money out and clicks "Mark as paid out"
//   every payroll  → the monthly repayment is deducted automatically
//                    (shown on the payslip), until it's all repaid
// Limits, months & interest: each company's own (Settings → Loans & advances,
// requestSettingsService); the defaults are in config/requestRules.js
// ============================================================

const TYPE_NAMES = { advance: 'salary advance', loan: 'staff loan' };

function requireEmployee(auth) {
  if (!auth.employee) throw new AppError(400, 'Your account is not linked to an employee profile');
  return auth.employee;
}

// How much this person can ask for right now
// db + rules are passed when called inside a transaction (no second connection needed)
export async function myLimits(auth, db = undefined, knownRules = null) {
  const me = requireEmployee(auth);
  const pay = await employeePayModel.find(me.id, db);
  const basic = Number(pay?.basic_kobo || 0);
  const openLoans = await requestModel.openLoanTotal(me.id, db);
  const advanceOpen = await requestModel.hasOpenAdvance(me.id, db);
  const rules = knownRules || (await getRules(auth.orgId));
  // Loan ceiling: X% of a year's basic, never above the company's ₦ ceiling (if it set one)
  const loanCeiling = Math.min(Math.floor((basic * 12 * rules.loanMaxPercent) / 100), rules.loanMaxKobo ?? Infinity);
  return {
    basicMonthlyKobo: basic,
    advance: {
      enabled: rules.advancesEnabled,
      maxKobo: !rules.advancesEnabled || advanceOpen ? 0 : Math.floor((basic * rules.advanceMaxPercent) / 100),
      open: advanceOpen,
      maxPercent: rules.advanceMaxPercent,
      months: rules.advanceMonths,
      interestRateBp: rules.advanceInterestBp,
    },
    loan: {
      enabled: rules.loansEnabled,
      maxKobo: rules.loansEnabled ? Math.max(0, loanCeiling - openLoans) : 0,
      openKobo: openLoans,
      maxPercent: rules.loanMaxPercent,
      ceilingKobo: rules.loanMaxKobo,
      months: rules.loanMonths,
      interestRateBp: rules.loanInterestBp,
    },
  };
}

export async function createRequest(auth, { type, amountKobo, reason }) {
  const me = requireEmployee(auth);
  const rules = await getRules(auth.orgId);

  // The limits are checked and the request saved one at a time for this person (row lock),
  // so many requests sent at the same moment can't all pass "one advance open" or the loan limit
  const id = await withTransaction(async (db) => {
    await employeeModel.lockForUpdate(auth.orgId, me.id, db);
    const limits = await myLimits(auth, db, rules);
    if (!limits.basicMonthlyKobo) throw new AppError(422, 'Your salary isn’t set up in payroll yet. Ask HR first');
    if (!limits[type].enabled) throw new AppError(403, `Your company doesn’t offer ${TYPE_NAMES[type]}s`);
    if (type === 'advance' && limits.advance.open) throw new AppError(409, 'You already have a salary advance open');
    const max = limits[type].maxKobo;
    if (amountKobo > max) {
      throw new AppError(422, `The most you can ask for is ${formatNaira(max)}`, { amount: `Up to ${formatNaira(max)}` });
    }
    const plan = repaymentPlan(rules, type, amountKobo);
    return requestModel.create(
      auth.orgId,
      {
        employeeId: me.id,
        type,
        amountKobo,
        reason,
        totalKobo: plan.totalKobo,
        monthlyKobo: plan.monthlyKobo,
        months: plan.months,
        interestRateBp: plan.interestRateBp,
      },
      db
    );
  });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: `request.${type}`, entityType: 'employee', entityId: me.id, details: formatNaira(amountKobo) });

  // Owners report to nobody: approved straight away (the company's limits above still apply).
  // The payroll team is told to pay it out, and payroll deducts it as usual.
  if (auth.role?.isOwner) {
    await requestModel.setStatus(auth.orgId, id, { status: 'approved', decided_by: auth.userId, decided_at: new Date(), decision_note: 'Owner: no approval needed' });
    await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'request.approved', entityType: 'employee', entityId: me.id, details: `${TYPE_NAMES[type]} ${formatNaira(amountKobo)} (owner)` });
    const payroll = await reviewersFor(auth.orgId, me.id, 'payroll.manage');
    await notify(auth.orgId, payroll.map((p) => p.userId), {
      type: 'request.to_pay',
      title: `Pay out: ${auth.userName}’s ${TYPE_NAMES[type]} of ${formatNaira(amountKobo)}`,
      link: '/requests?tab=payouts',
      actorUserId: auth.userId,
    });
    return requestModel.findById(auth.orgId, id);
  }

  // Step 1: their line manager endorses it
  const request = await requestModel.findById(auth.orgId, id);
  await approvalService.open(auth.orgId, {
    kind: 'loan_endorse',
    entityId: id,
    subjectEmployeeId: me.id,
    requestedBy: auth.userId,
    title: `${auth.userName}: ${TYPE_NAMES[type]} of ${formatNaira(amountKobo)}${reason ? ` · ${reason}` : ''}`,
    link: '/approvals',
  });
  return request;
}

// Which step a pending request is at, and the approval waiting on it
async function currentStep(orgId, request) {
  if (request.status !== 'pending') return { stage: null, approval: null };
  const kind = request.endorsed_at ? 'loan_approve' : 'loan_endorse';
  return { stage: request.endorsed_at ? 'approve' : 'endorse', kind, approval: await approvalService.pendingFor(orgId, kind, request.id) };
}

async function withStep(auth, request) {
  const step = await currentStep(auth.orgId, request);
  return {
    ...request,
    stage: step.stage,
    waitingFor: step.approval ? approvalService.publicApproval(step.approval).approver : null,
    canDecide: approvalService.canAct(auth, step.approval),
  };
}

async function getOrFail(auth, id) {
  const request = await requestModel.findById(auth.orgId, id);
  if (!request) throw new AppError(404, 'Request not found');
  return request;
}

// What each person sees in their lists
export async function listRequests(auth, view) {
  if (view === 'mine') {
    const me = requireEmployee(auth);
    return requestModel.list(auth.orgId, { sql: 'r.employee_id = ?', params: [me.id] });
  }
  if (view === 'approvals') {
    // Waiting for me (to endorse or approve), plus ones I've already handled
    const waiting = (await approvalService.inbox(auth)).filter((a) => (a.kind === 'loan_endorse' || a.kind === 'loan_approve') && a.canAct).map((a) => a.entityId);
    const me = auth.employee?.id ?? -1;
    const rows = await requestModel.list(auth.orgId, {
      sql: `r.employee_id <> ? AND (${waiting.length ? 'r.id IN (?) OR ' : ''}r.endorsed_by = ? OR r.decided_by = ?${auth.permissions['loans.approve'] || auth.role?.isOwner ? " OR r.status <> 'cancelled'" : ''})`,
      params: [me, ...(waiting.length ? [waiting] : []), auth.userId, auth.userId],
    });
    const result = [];
    for (const r of rows) result.push(await withStep(auth, r));
    return result;
  }
  if (view === 'payouts') {
    if (!auth.permissions['payroll.manage']) throw new AppError(403, 'Only the payroll team can see this');
    return requestModel.list(auth.orgId, { sql: '1=1', params: [] }, { status: ['approved', 'paid_out', 'repaid'] });
  }
  throw new AppError(422, 'Unknown list');
}

export async function getRequest(auth, id) {
  const request = await withStep(auth, await getOrFail(auth, id));
  const mine = auth.employee?.id === request.employee_id;
  const involved =
    request.canDecide ||
    Number(request.endorsed_by) === Number(auth.userId) ||
    Number(request.decided_by) === Number(auth.userId) ||
    auth.permissions['loans.approve'] ||
    auth.permissions['payroll.manage'] ||
    auth.role?.isOwner ||
    (await employeeModel.lineManagerOf(auth.orgId, request.employee_id))?.id === auth.employee?.id;
  if (!mine && !involved) throw new AppError(404, 'Request not found');
  return { ...request, repayments: await requestModel.repaymentsFor(request.id), trail: await approvalService.trail(auth.orgId, 'loan_endorse', id).then(async (t) => [...t, ...(await approvalService.trail(auth.orgId, 'loan_approve', id))]) };
}

// Step 1 (line manager endorses) or step 2 (Finance / owner approves): whichever it's at
export async function decide(auth, id, { decision, note }) {
  const request = await getOrFail(auth, id);
  if (request.status !== 'pending') throw new AppError(409, 'This request has already been decided');
  const step = await currentStep(auth.orgId, request);
  await approvalService.assertCanAct(auth, step.kind, id);
  const name = `${request.first_name} ${request.last_name}`;
  const what = `${TYPE_NAMES[request.type]} of ${formatNaira(request.amount_kobo)}`;

  // The line manager endorses → it goes to Finance (or the owner)
  if (step.stage === 'endorse' && decision === 'approved') {
    await withTransaction(async (db) => {
      const locked = await requestModel.lock(auth.orgId, id, db);
      if (locked.status !== 'pending' || locked.endorsed_at) throw new AppError(409, 'This request has already been endorsed');
      if (!(await approvalService.close(auth, 'loan_endorse', id, 'approved', note || null, db))) throw new AppError(409, 'This request has already been endorsed');
      await requestModel.setStatus(auth.orgId, id, { endorsed_by: auth.userId, endorsed_at: new Date(), endorse_note: note || null }, db);
    });
    await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'request.endorsed', entityType: 'employee', entityId: request.employee_id, details: what });
    const approval = await approvalService.open(auth.orgId, {
      kind: 'loan_approve',
      entityId: id,
      subjectEmployeeId: request.employee_id,
      requestedBy: request.employee_user_id,
      title: `${name}: ${what} (endorsed by ${auth.userName})${request.reason ? ` · ${request.reason}` : ''}`,
      link: '/approvals',
    });
    await notifyEmployees(auth.orgId, [request.employee_id], {
      type: 'request.endorsed',
      title: `${auth.userName} endorsed your ${what}`,
      body: `It’s now with ${approvalService.publicApproval(approval).approver} to approve.`,
      link: '/requests',
      actorUserId: auth.userId,
    });
    return getRequest(auth, id);
  }

  // Turned down at either step, or approved by Finance / the owner
  await withTransaction(async (db) => {
    const locked = await requestModel.lock(auth.orgId, id, db);
    if (locked.status !== 'pending') throw new AppError(409, 'This request has already been decided');
    if (!(await approvalService.close(auth, step.kind, id, decision, note || null, db))) throw new AppError(409, 'This request has already been decided');
    await requestModel.setStatus(auth.orgId, id, { status: decision, decided_by: auth.userId, decided_at: new Date(), decision_note: note || null }, db);
  });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: `request.${decision}`, entityType: 'employee', entityId: request.employee_id, details: `${what}${step.stage === 'endorse' ? ' (not endorsed by line manager)' : ''}` });

  await notifyEmployees(auth.orgId, [request.employee_id], {
    type: `request.${decision}`,
    title: decision === 'approved' ? `Your ${what} was approved` : `Your ${what} was ${step.stage === 'endorse' ? 'not endorsed by your line manager' : 'rejected'}`,
    body: note || (decision === 'approved' ? 'The payroll team will pay it out.' : null),
    link: '/requests',
    actorUserId: auth.userId,
  });
  // Approved → the payroll team pays it out
  if (decision === 'approved') {
    const payroll = await reviewersFor(auth.orgId, request.employee_id, 'payroll.manage');
    await notify(auth.orgId, payroll.map((p) => p.userId), {
      type: 'request.to_pay',
      title: `Pay out: ${name}’s ${what}`,
      link: '/requests?tab=payouts',
      actorUserId: auth.userId,
    });
  }
  return getRequest(auth, id);
}

// The payroll team has sent the money → repayments start with the next payroll
export async function markPaidOut(auth, id) {
  if (!auth.permissions['payroll.manage']) throw new AppError(403, 'Only the payroll team can do this');
  const request = await getOrFail(auth, id);
  await withTransaction(async (db) => {
    const locked = await requestModel.lock(auth.orgId, id, db);
    if (locked.status !== 'approved') throw new AppError(409, 'Only an approved request can be paid out');
    await requestModel.setStatus(auth.orgId, id, { status: 'paid_out', paid_out_by: auth.userId, paid_out_at: new Date() }, db);
  });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'request.paid_out', entityType: 'employee', entityId: request.employee_id, details: `${TYPE_NAMES[request.type]} ${formatNaira(request.amount_kobo)}` });
  // Finance: the money left the business (it comes back as repayments on payroll)
  await recordAutomatic(auth.orgId, {
    type: 'expense',
    categoryName: 'Staff loans & advances',
    amountKobo: Number(request.amount_kobo),
    entryDate: toDateString(),
    description: `${TYPE_NAMES[request.type][0].toUpperCase()}${TYPE_NAMES[request.type].slice(1)} paid to ${request.first_name} ${request.last_name}`,
    party: `${request.first_name} ${request.last_name}`,
    reference: `${request.type === 'loan' ? 'LOAN' : 'ADVANCE'}-${request.id}`,
    requestId: `staffreq-${request.id}-payout`,
    recordedBy: auth.userId,
  });
  await notifyEmployees(auth.orgId, [request.employee_id], {
    type: 'request.paid_out',
    title: `Your ${TYPE_NAMES[request.type]} of ${formatNaira(request.amount_kobo)} has been paid`,
    body: `${formatNaira(request.monthly_deduction_kobo)} will come off each payroll for ${request.months} month(s).`,
    link: '/requests',
    actorUserId: auth.userId,
  });
  return getRequest(auth, id);
}

export async function cancel(auth, id) {
  const request = await getOrFail(auth, id);
  if (request.employee_id !== auth.employee?.id) throw new AppError(404, 'Request not found');
  if (request.status !== 'pending') throw new AppError(409, 'Only a request that hasn’t been decided can be cancelled');
  await requestModel.setStatus(auth.orgId, id, { status: 'cancelled' });
  await approvalService.cancel(auth.orgId, request.endorsed_at ? 'loan_approve' : 'loan_endorse', id);
  return getRequest(auth, id);
}

// ---------- Payroll ----------
// This month's repayments for everyone, as payslip lines: { employeeId: [{ requestId, label, amountKobo }] }
export async function repaymentLines(orgId, db) {
  const rows = await requestModel.listRepaying(orgId, db);
  const lines = {};
  for (const r of rows) {
    const amount = Math.min(Number(r.monthly_deduction_kobo), Number(r.balance_kobo));
    if (amount <= 0) continue;
    (lines[r.employee_id] ||= []).push({ kind: 'repayment', requestId: r.id, label: r.type === 'loan' ? 'Staff loan repayment' : 'Salary advance repayment', amountKobo: amount });
  }
  return lines;
}

// A payroll was paid → count the repayments that were on its payslips (each once only)
// …and Finance gets them back as income (one entry per payroll), so a loan that's been
// fully repaid nets to nothing in profit
export async function recordRepaymentsForRun(orgId, runId, { period, paidAt, userId } = {}) {
  const items = await payrollRunModel.listItems(runId);
  let counted = 0;
  let total = 0;
  let people = 0;
  for (const item of items) {
    const lines = typeof item.breakdown === 'string' ? JSON.parse(item.breakdown || '[]') : item.breakdown || [];
    const repayments = lines.filter((l) => l.kind === 'repayment');
    if (repayments.length) people += 1;
    for (const line of repayments) {
      total += Number(line.amountKobo);
      if (await requestModel.recordRepayment(line.requestId, runId, line.amountKobo)) counted += 1;
    }
  }
  await recordAutomatic(orgId, {
    type: 'income',
    categoryName: 'Staff loan repayments',
    amountKobo: total,
    entryDate: paidAt ? toDateString(new Date(String(paidAt).replace(' ', 'T'))) : toDateString(),
    description: `Loan & advance repayments taken on payroll${period ? ` for ${period}` : ''} (${people} staff)`,
    party: 'Payroll',
    reference: period ? `PAYROLL-${period}` : null,
    requestId: `payroll-${runId}-repayments`,
    recordedBy: userId || null,
  });
  return counted;
}

// Decided from the Approvals inbox
approvalService.register('loan_endorse', (auth, id, decision) => decide(auth, id, decision));
approvalService.register('loan_approve', (auth, id, decision) => decide(auth, id, decision));
