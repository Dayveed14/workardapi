import * as leaveModel from '../models/leaveModel.js';
import * as auditModel from '../models/auditModel.js';
import { getEmployeeOrFail } from './accessService.js';
import { scopeCondition } from '../utils/scope.js';
import { toDateString, countWorkingDays } from '../utils/dates.js';
import { notify, notifyEmployees } from './notificationService.js';
import * as approvalService from './approvalService.js';
import { withTransaction } from '../config/db.js';
import * as employeeModel from '../models/employeeModel.js';
import * as holidayModel from '../models/holidayModel.js';
import { parseDate } from '../utils/dates.js';
import AppError from '../utils/AppError.js';

function requireEmployee(auth) {
  if (!auth.employee) throw new AppError(400, 'Your account is not linked to an employee profile');
  return auth.employee;
}

// How many days of each leave type are left this year
export async function getBalances(orgId, employeeId) {
  const year = new Date().getFullYear();
  const [types, used] = await Promise.all([leaveModel.listTypes(orgId), leaveModel.usedDaysByType(employeeId, year)]);
  return types
    .filter((t) => t.is_active)
    .map((t) => ({
      leaveTypeId: t.id,
      name: t.name,
      isPaid: !!t.is_paid,
      entitled: t.days_per_year,
      used: used[t.id] || 0,
      remaining: Math.max(0, t.days_per_year - (used[t.id] || 0)),
    }));
}

// ---------- Employee self-service ----------
export async function myLeave(auth) {
  const me = requireEmployee(auth);
  const [requests, balances] = await Promise.all([leaveModel.listForEmployee(me.id), getBalances(auth.orgId, me.id)]);
  return { requests, balances };
}

export async function requestLeave(auth, { leaveTypeId, startDate, endDate, reason }) {
  const me = requireEmployee(auth);

  const type = await leaveModel.findTypeById(auth.orgId, leaveTypeId);
  if (!type || !type.is_active) throw new AppError(422, 'Choose a valid leave type', { leaveTypeId: 'Choose a leave type' });
  if (endDate < startDate) throw new AppError(422, 'End date must be after start date', { endDate: 'Must be on or after the start date' });
  if (startDate < toDateString()) throw new AppError(422, 'Leave cannot start in the past', { startDate: 'Choose today or a later date' });
  if (startDate.slice(0, 4) !== endDate.slice(0, 4)) {
    throw new AppError(422, 'Split leave that crosses into a new year into two requests', { endDate: 'Must be in the same year' });
  }

  // Weekends and company holidays inside the dates aren't taken from your leave
  const holidays = (await holidayModel.datesInRange(auth.orgId, startDate, endDate)).filter((d) => ![0, 6].includes(parseDate(String(d).slice(0, 10)).getDay()));
  const days = countWorkingDays(startDate, endDate) - holidays.length;
  if (days <= 0) throw new AppError(422, 'Those dates are all weekends or holidays', { startDate: 'Choose working days' });

  // Checked and saved one at a time for this person (row lock), so two requests sent at
  // the same moment can't both pass the overlap or balance check
  const id = await withTransaction(async (db) => {
    await employeeModel.lockForUpdate(auth.orgId, me.id, db);
    if (await leaveModel.hasOverlap(me.id, startDate, endDate, db)) {
      throw new AppError(409, 'You already have leave booked on some of these dates');
    }
    const used = (await leaveModel.usedDaysByType(me.id, Number(startDate.slice(0, 4)), db))[type.id] || 0;
    const remaining = Math.max(0, type.days_per_year - used);
    if (remaining < days) {
      throw new AppError(422, `You only have ${remaining} day(s) of ${type.name} left`, { endDate: `Only ${remaining} day(s) left` });
    }
    return leaveModel.createRequest(auth.orgId, { employeeId: me.id, leaveTypeId: type.id, startDate, endDate, days, reason }, db);
  });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'leave.requested', entityType: 'employee', entityId: me.id, details: `${type.name}: ${startDate} → ${endDate}` });
  // Owners report to nobody: their leave is approved straight away and just recorded
  if (auth.role?.isOwner) {
    await leaveModel.setStatus(auth.orgId, id, { status: 'approved', reviewedBy: auth.userId, note: 'Owner: no approval needed', reviewedAt: new Date() });
    await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'leave.approved', entityType: 'employee', entityId: me.id, details: `${type.name}: ${startDate} → ${endDate} (owner)` });
    return leaveModel.findRequestById(auth.orgId, id);
  }
  // Their line manager decides (approvalService: reminders after 24h, moves up after 3 days)
  await approvalService.open(auth.orgId, {
    kind: 'leave',
    entityId: id,
    subjectEmployeeId: me.id,
    requestedBy: auth.userId,
    title: `${auth.userName}: ${days} day(s) of ${type.name}, ${startDate} → ${endDate}`,
    link: '/approvals',
  });
  return leaveModel.findRequestById(auth.orgId, id);
}

export async function cancelLeave(auth, requestId) {
  const me = requireEmployee(auth);
  const request = await leaveModel.findRequestById(auth.orgId, requestId);
  if (!request || request.employee_id !== me.id) throw new AppError(404, 'Leave request not found');
  if (request.status !== 'pending') throw new AppError(409, 'Only pending requests can be cancelled');
  await leaveModel.setStatus(auth.orgId, requestId, { status: 'cancelled' });
  await approvalService.cancel(auth.orgId, 'leave', requestId);
  return leaveModel.findRequestById(auth.orgId, requestId);
}

// ---------- Managers ----------
// The leave register (leave.view), each row saying whether I'm the one to decide it
export async function listRequests(auth, scope, { status }) {
  const rows = await leaveModel.listRequests(auth.orgId, scopeCondition(scope, auth.employee), { status });
  return withDecideFlags(auth, rows);
}

async function withDecideFlags(auth, rows) {
  const result = [];
  for (const r of rows) {
    const approval = r.status === 'pending' ? await approvalService.pendingFor(auth.orgId, 'leave', r.id) : null;
    result.push({ ...r, can_decide: approvalService.canAct(auth, approval), waiting_for: approval ? approvalService.publicApproval(approval).approver : null });
  }
  return result;
}

// Leave waiting for MY decision (line managers without the register see these)
export async function awaitingMe(auth) {
  const mine = (await approvalService.inbox(auth)).filter((a) => a.kind === 'leave' && a.canAct);
  const rows = [];
  for (const a of mine) {
    const r = await leaveModel.findRequestById(auth.orgId, a.entityId);
    if (r) rows.push(r);
  }
  return withDecideFlags(auth, rows);
}

// Only the line manager decides (or whoever it moved up to, or an owner). Approved → HR is
// told, for the records, attendance and payroll.
export async function reviewLeave(auth, requestId, { decision, note }) {
  const request = await leaveModel.findRequestById(auth.orgId, requestId);
  if (!request) throw new AppError(404, 'Leave request not found');
  if (request.status !== 'pending') throw new AppError(409, 'This request has already been reviewed');
  if (auth.employee && auth.employee.id === request.employee_id) throw new AppError(403, 'You cannot approve your own leave');
  await approvalService.assertCanAct(auth, 'leave', requestId);

  // Closing the approval first means two people clicking at once can't both decide
  if (!(await approvalService.close(auth, 'leave', requestId, decision, note || null))) {
    throw new AppError(409, 'This request has already been reviewed');
  }
  await leaveModel.setStatus(auth.orgId, requestId, {
    status: decision,
    reviewedBy: auth.userId,
    note,
    reviewedAt: new Date(),
  });
  if (decision === 'approved') {
    await approvalService.tellHr(auth.orgId, {
      type: 'leave.recorded',
      title: `Leave approved for ${request.first_name} ${request.last_name}: ${request.leave_type}, ${request.start_date} → ${request.end_date}`,
      body: `Approved by ${auth.userName}. It’s on their attendance and leave balance.`,
      link: '/leave',
      actorUserId: auth.userId,
      exceptEmployeeId: request.employee_id,
    });
  }
  await auditModel.log({
    orgId: auth.orgId,
    userId: auth.userId,
    action: `leave.${decision}`,
    entityType: 'employee',
    entityId: request.employee_id,
    details: `${request.first_name} ${request.last_name}: ${request.leave_type} ${request.start_date} → ${request.end_date}`,
  });
  await notifyEmployees(auth.orgId, [request.employee_id], {
    type: `leave.${decision}`,
    title: `Your ${request.leave_type} (${request.start_date} → ${request.end_date}) was ${decision}`,
    body: note || null,
    link: '/leave',
    actorUserId: auth.userId,
  });
  return leaveModel.findRequestById(auth.orgId, requestId);
}

export async function employeeLeave(auth, employeeId) {
  await getEmployeeOrFail(auth, 'leave.view', employeeId, { allowSelf: true });
  const [requests, balances] = await Promise.all([leaveModel.listForEmployee(employeeId), getBalances(auth.orgId, employeeId)]);
  return { requests, balances };
}

// Decided from the Approvals inbox
approvalService.register('leave', (auth, id, decision) => reviewLeave(auth, id, decision));
