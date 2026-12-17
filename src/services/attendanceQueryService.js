import * as queryModel from '../models/attendanceQueryModel.js';
import * as attendanceModel from '../models/attendanceModel.js';
import * as attendanceScheduleModel from '../models/attendanceScheduleModel.js';
import * as holidayModel from '../models/holidayModel.js';
import * as leaveModel from '../models/leaveModel.js';
import * as employeeModel from '../models/employeeModel.js';
import * as subscriptionModel from '../models/subscriptionModel.js';
import * as settingModel from '../models/settingModel.js';
import * as auditModel from '../models/auditModel.js';
import * as approvalService from './approvalService.js';
import { DEFAULT_WORK_SCHEDULE, scheduleForDate } from './attendanceService.js';
import { notifyEmployees, notify, emailEach } from './notificationService.js';
import { attendanceQueryEmail, absenceUnexplainedEmail } from './emailService.js';
import { describeSubscription } from '../utils/subscription.js';
import { scopeCondition } from '../utils/scope.js';
import { toDateString, timeOnDate, addMinutes, monthRange, formatDateTime } from '../utils/dates.js';
import { withTransaction } from '../config/db.js';
import { env } from '../config/env.js';
import AppError from '../utils/AppError.js';

// ============================================================
// ATTENDANCE QUERIES
//
//   No clock-in 2 hours after their start time (on a working day, not on leave, not a holiday)
//     → the employee is asked why (bell + email), with 24 hours to answer:
//         forgot   "I was at work but forgot to clock in"
//         away     "I was working away from the office"
//         sick     "I was sick / had an emergency"   (the manager can record it as leave)
//         others   "Something else"                  (they must say what happened)
//     → their line manager decides (Approvals, kind "absence"): present, leave or absent
//     → no answer in 24 hours: an UNEXPLAINED ABSENCE; the line manager and HR are told
//   Clocked in but never clocked out (2 hours after their end time)
//     → asked what time they left; the line manager confirms it (it becomes their clock-out)
//
//   Everyone who can sign in to Workard is checked, except owners and the CEO (job title).
//   Only companies that use clock-in (someone clocked in during the last 14 days).
//   Unexplained / refused absences come off pay only if the company turned that on
//   (Payroll settings, off by default).
// ============================================================

export const QUERY_AFTER_HOURS = 2;
export const ANSWER_HOURS = 24;
export const REASONS = {
  forgot: 'I was at work but forgot to clock in',
  away: 'I was working away from the office',
  sick: 'I was sick / had an emergency',
  others: 'Something else',
};
// HR's monthly "attendance concerns" list
export const CONCERN_ABSENCES = 3; // unexplained + refused absences in a month
export const CONCERN_LATE = 5; // late days in a month

const isCeo = (jobTitle) => /\bceo\b|chief executive/i.test(jobTitle || '');
export const isExempt = (person) => Boolean(person.is_owner) || isCeo(person.job_title);
const nameOf = (q) => `${q.first_name} ${q.last_name}`;
const link = (path) => `${env.clientUrls[0]}${path}`;

// ---------- Finding missed clock-ins / clock-outs (every scheduler run) ----------
// Queries start from the day this feature first ran (nobody is asked about days before it)
async function startDate(today) {
  const all = await settingModel.all();
  if (all.attendanceQueriesFrom) return all.attendanceQueriesFrom;
  await settingModel.set('attendanceQueriesFrom', today, null);
  return today;
}

// since / orgIds: for tests (a fixed start day, one company)
export async function runQueries(now = new Date(), { since, orgIds } = {}) {
  const today = toDateString(now);
  const yesterday = toDateString(new Date(now.getTime() - 86400000));
  const from = since || (await startDate(today));
  const dates = [yesterday, today].filter((d) => d >= from);
  if (!dates.length) return { created: 0 };

  let created = 0;
  for (const orgId of orgIds || (await queryModel.activeOrgs())) {
    const sub = describeSubscription(await subscriptionModel.find(orgId));
    if (!sub.usable) continue;
    const [people, holidays, facts, orgSchedule, personal] = await Promise.all([
      queryModel.peopleToCheck(orgId),
      holidayModel.datesInRange(orgId, dates[0], dates[dates.length - 1]),
      queryModel.dayFacts(orgId, dates),
      attendanceScheduleModel.getOrganization(orgId),
      attendanceScheduleModel.listEmployees(orgId),
    ]);
    const schedules = new Map(personal.map((p) => [Number(p.employeeId), p.schedule]));
    const holidaySet = new Set(holidays.map((h) => String(h).slice(0, 10)));

    for (const person of people) {
      if (isExempt(person)) continue;
      const schedule = schedules.get(Number(person.id)) || orgSchedule || DEFAULT_WORK_SCHEDULE;
      for (const date of dates) {
        if (person.start_date && String(person.start_date).slice(0, 10) > date) continue;
        if (!scheduleForDate(schedule, date) || holidaySet.has(date)) continue;
        if (facts.leave.some((l) => Number(l.employee_id) === Number(person.id) && l.start_date <= date && l.end_date >= date)) continue;
        const asked = (kind) => facts.queries.some((q) => Number(q.employee_id) === Number(person.id) && q.work_date === date && q.kind === kind);
        const clockIn = facts.clockIns.find((a) => Number(a.employee_id) === Number(person.id) && a.work_date === date);
        const day = new Date(`${date}T12:00:00`);

        let kind = null;
        if (!clockIn && !asked('no_clock_in') && now >= addMinutes(timeOnDate(schedule.start, day), QUERY_AFTER_HOURS * 60)) kind = 'no_clock_in';
        if (clockIn && !clockIn.clock_out_at && !asked('no_clock_out') && now >= addMinutes(timeOnDate(schedule.end, day), QUERY_AFTER_HOURS * 60)) kind = 'no_clock_out';
        if (!kind) continue;

        const explainBy = new Date(now.getTime() + ANSWER_HOURS * 3600000);
        const id = await queryModel.createIfNew({ orgId, employeeId: person.id, workDate: date, kind, attendanceId: clockIn?.id, explainBy });
        if (!id) continue; // another run got there first
        created += 1;
        await notifyEmployees(orgId, [person.id], {
          type: 'attendance.query',
          title: kind === 'no_clock_in' ? `You didn’t clock in on ${date}. Please explain by ${formatDateTime(explainBy)}` : `You didn’t clock out on ${date}. What time did you leave?`,
          link: '/attendance?tab=queries',
        });
        await emailEach([{ email: person.email, name: `${person.first_name} ${person.last_name}` }], () =>
          attendanceQueryEmail({ firstName: person.first_name, kind, workDate: date, deadline: formatDateTime(explainBy), link: link('/attendance?tab=queries') })
        );
      }
    }
  }
  return { created };
}

// ---------- No answer within 24 hours ----------
export async function closeOverdue(now = new Date()) {
  let closed = 0;
  for (const q of await queryModel.overdue(now)) {
    if (!(await queryModel.claim(q.id, 'waiting', { status: 'unexplained', outcome: q.kind === 'no_clock_in' ? 'absent' : null }))) continue;
    closed += 1;
    // Their line manager (or the owner) and HR are told
    const manager = await employeeModel.lineManagerOf(q.organization_id, q.employee_id);
    const managers = manager?.user_id ? [{ userId: manager.user_id, email: manager.email, name: `${manager.first_name} ${manager.last_name}`, employeeId: manager.id }] : [];
    const hr = await approvalService.hrPeople(q.organization_id);
    const told = [...managers, ...hr].filter((p, i, all) => all.findIndex((x) => Number(x.userId) === Number(p.userId)) === i && Number(p.employeeId) !== Number(q.employee_id));
    const day = String(q.work_date).slice(0, 10);
    await notify(q.organization_id, told.map((p) => p.userId), {
      type: 'attendance.unexplained',
      title: `Unexplained: ${nameOf(q)} ${q.kind === 'no_clock_out' ? 'didn’t clock out' : 'didn’t clock in'} on ${day}`,
      link: '/attendance?tab=queries',
    });
    await emailEach(told, (p) => absenceUnexplainedEmail({ firstName: p.name.split(' ')[0], employeeName: nameOf(q), workDate: day, kind: q.kind, link: link('/attendance?tab=queries') }));
    await notifyEmployees(q.organization_id, [q.employee_id], {
      type: 'attendance.unexplained',
      title: q.kind === 'no_clock_in' ? `${day} now counts as an unexplained absence (no answer in 24 hours)` : `Your missing clock-out on ${day} wasn’t explained`,
      link: '/attendance?tab=queries',
    });
  }
  return closed;
}

// ---------- The employee answers ----------
export async function explain(auth, id, { reason, explanation, leftAt }) {
  const q = await queryModel.find(auth.orgId, id);
  if (!q || Number(q.employee_id) !== Number(auth.employee?.id)) throw new AppError(404, 'Query not found');
  if (q.status !== 'waiting') throw new AppError(409, 'This has already been answered');
  if (new Date(String(q.explain_by).replace(' ', 'T')) < new Date()) throw new AppError(409, 'The 24 hours to answer have passed');

  const day = String(q.work_date).slice(0, 10);
  const fields = { status: 'explained', explanation: explanation || null, explained_at: new Date() };
  if (q.kind === 'no_clock_in') {
    if (!REASONS[reason]) throw new AppError(422, 'Choose what happened', { reason: 'Choose one' });
    if (reason === 'others' && (explanation || '').trim().length < 5) throw new AppError(422, 'Say what happened', { explanation: 'Tell your line manager what happened' });
    fields.reason = reason;
  } else {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(leftAt || '')) throw new AppError(422, 'Enter the time you left', { leftAt: 'Enter a time, e.g. 17:30' });
    const clockedIn = String(q.clock_in_at).slice(11, 16);
    if (leftAt <= clockedIn) throw new AppError(422, `You clocked in at ${clockedIn}; the time you left must be after that`, { leftAt: 'Must be after you clocked in' });
    fields.left_at = leftAt;
  }
  if (!(await queryModel.claim(q.id, 'waiting', fields))) throw new AppError(409, 'This has already been answered');

  // Their line manager decides (reminders after 24h, moves up after 3 days)
  await approvalService.open(auth.orgId, {
    kind: 'absence',
    entityId: q.id,
    subjectEmployeeId: q.employee_id,
    requestedBy: auth.userId,
    title:
      q.kind === 'no_clock_in'
        ? `${auth.userName}: no clock-in on ${day}. “${REASONS[reason]}”${explanation ? `: ${explanation}` : ''}`
        : `${auth.userName}: no clock-out on ${day}. Says they left at ${leftAt}${explanation ? `: ${explanation}` : ''}`,
    link: '/attendance?tab=queries',
  });
  return shape(await queryModel.find(auth.orgId, id));
}

// ---------- The line manager decides ----------
// no_clock_in: present (a clock-in is recorded at their start time), leave (a day of leave is
// recorded, approved) or absent. no_clock_out: approved (their clock-out is recorded) or rejected.
// From the Approvals inbox: approved = present (or sick leave, if they said sick), rejected = absent.
export async function decide(auth, id, { decision, leaveTypeId, note }) {
  const q = await queryModel.find(auth.orgId, id);
  if (!q) throw new AppError(404, 'Query not found');
  if (q.status !== 'explained') throw new AppError(409, q.status === 'waiting' ? 'Waiting for them to explain first' : 'This has already been decided');
  if (Number(q.employee_id) === Number(auth.employee?.id)) throw new AppError(403, 'You can’t decide your own');
  await approvalService.assertCanAct(auth, 'absence', id);

  const day = String(q.work_date).slice(0, 10);
  let outcome;
  if (q.kind === 'no_clock_in') {
    outcome = { approved: q.reason === 'sick' ? 'leave' : 'present', rejected: 'absent' }[decision] || decision;
    if (!['present', 'leave', 'absent'].includes(outcome)) throw new AppError(422, 'Choose present, leave or absent');
  } else {
    outcome = { present: 'approved', absent: 'rejected' }[decision] || decision;
    if (!['approved', 'rejected'].includes(outcome)) throw new AppError(422, 'Choose approve or reject');
  }

  // A day of leave: the type they chose, else sick leave (if they said sick), else the first paid type
  let leaveType = null;
  if (outcome === 'leave') {
    const types = (await leaveModel.listTypes(auth.orgId)).filter((t) => t.is_active);
    leaveType = leaveTypeId ? types.find((t) => Number(t.id) === Number(leaveTypeId)) : types.find((t) => /sick/i.test(t.name)) || types.find((t) => t.is_paid) || types[0];
    if (!leaveType) throw new AppError(422, 'Add a leave type first (Settings → Leave)');
  }

  await withTransaction(async (db) => {
    const locked = await queryModel.lock(auth.orgId, id, db);
    if (locked.status !== 'explained') throw new AppError(409, 'This has already been decided');
    if (!(await approvalService.close(auth, 'absence', id, outcome === 'absent' || outcome === 'rejected' ? 'rejected' : 'approved', note || null, db))) {
      throw new AppError(409, 'This has already been decided');
    }
    const fields = { decided_by: auth.userId, decided_at: new Date(), decision_note: note || null };

    if (q.kind === 'no_clock_out') {
      if (outcome === 'approved') {
        const out = new Date(`${day}T${String(locked.left_at).slice(0, 5)}:00`);
        const minutes = Math.max(0, Math.round((out - new Date(String(q.clock_in_at).replace(' ', 'T'))) / 60000));
        await attendanceModel.setClockOut(q.attendance_id, out, minutes, db);
      }
      Object.assign(fields, { status: outcome });
    } else if (outcome === 'present') {
      // A clock-in at their start time, accepted (counts as present, not late)
      const schedule = (await attendanceScheduleModel.getEmployee(q.employee_id)) || (await attendanceScheduleModel.getOrganization(auth.orgId)) || DEFAULT_WORK_SCHEDULE;
      if (!(await attendanceModel.findForDay(q.employee_id, day, db))) {
        const attendanceId = await attendanceModel.createClockIn(
          { orgId: auth.orgId, employeeId: q.employee_id, branchId: null, workDate: day, clockInAt: `${day} ${schedule.start}:00`, isLate: false, isFlagged: true, flagReason: `No clock-in: ${REASONS[locked.reason]}` },
          db
        );
        await attendanceModel.setReview(attendanceId, { status: 'approved', note: `Accepted by ${auth.userName}${note ? `: ${note}` : ''}`, reviewedBy: auth.userId, reviewedAt: new Date() }, db);
      }
      Object.assign(fields, { status: 'approved', outcome: 'present' });
    } else if (outcome === 'leave') {
      const leaveId = await leaveModel.createRequest(auth.orgId, { employeeId: q.employee_id, leaveTypeId: leaveType.id, startDate: day, endDate: day, days: 1, reason: `No clock-in: ${REASONS[locked.reason]}${locked.explanation ? `. ${locked.explanation}` : ''}` }, db);
      await leaveModel.setStatus(auth.orgId, leaveId, { status: 'approved', reviewedBy: auth.userId, note: 'Recorded from an attendance query', reviewedAt: new Date() }, db);
      Object.assign(fields, { status: 'approved', outcome: 'leave', leave_request_id: leaveId });
    } else {
      Object.assign(fields, { status: 'rejected', outcome: 'absent' });
    }
    await queryModel.update(id, fields, db);
  });

  const label = {
    present: 'accepted: it counts as present',
    leave: `recorded as ${leaveType?.name || 'leave'}`,
    absent: 'not accepted: it counts as an absence',
    approved: `accepted: your clock-out is recorded as ${String(q.left_at).slice(0, 5)}`,
    rejected: 'not accepted',
  }[outcome];
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'attendance.query_decided', entityType: 'employee', entityId: q.employee_id, details: `${day} ${q.kind}: ${outcome}${note ? ` (${note})` : ''}` });
  await notifyEmployees(auth.orgId, [q.employee_id], {
    type: 'attendance.query_decided',
    title: `Your ${q.kind === 'no_clock_in' ? 'missed clock-in' : 'missed clock-out'} on ${day} was ${label}`,
    body: note || null,
    link: '/attendance?tab=queries',
    actorUserId: auth.userId,
  });
  await approvalService.tellHr(auth.orgId, {
    type: 'attendance.query_recorded',
    title: `${nameOf(q)}, ${day}: ${q.kind === 'no_clock_in' ? 'no clock-in' : 'no clock-out'} ${label.split(':')[0]}`,
    body: `Decided by ${auth.userName}${note ? `: ${note}` : ''}`,
    link: '/attendance?tab=queries',
    actorUserId: auth.userId,
    exceptEmployeeId: q.employee_id,
  });
  return shape(await queryModel.find(auth.orgId, id));
}

approvalService.register('absence', (auth, id, decision) => decide(auth, id, decision));

// ---------- Lists ----------
function shape(q, canDecide = false) {
  return {
    id: q.id,
    employeeId: q.employee_id,
    name: nameOf(q),
    jobTitle: q.job_title,
    photoUrl: q.photo_url,
    department: q.department_name,
    workDate: String(q.work_date).slice(0, 10),
    kind: q.kind,
    status: q.status,
    explainBy: q.explain_by,
    reason: q.reason,
    reasonLabel: q.reason ? REASONS[q.reason] : null,
    explanation: q.explanation,
    leftAt: q.left_at ? String(q.left_at).slice(0, 5) : null,
    clockInAt: q.clock_in_at,
    outcome: q.outcome,
    decidedBy: q.decided_by_name,
    decisionNote: q.decision_note,
    canDecide,
  };
}

// My own (the last 60 days)
export async function mine(auth) {
  if (!auth.employee) return [];
  const since = toDateString(new Date(Date.now() - 60 * 86400000));
  return (await queryModel.forEmployee(auth.employee.id, { since })).map((q) => shape(q));
}

// Managers: everyone in their attendance.view scope, plus anything waiting for their decision.
// HR and owners: everyone.
export async function list(auth, { status, from, to }) {
  const waiting = (await approvalService.inbox(auth)).filter((a) => a.kind === 'absence' && a.canAct).map((a) => a.entityId);
  let condition;
  if (auth.permissions['people.hr'] || auth.role?.isOwner) condition = { sql: '1 = 1', params: [] };
  else {
    const scope = auth.permissions['attendance.view'] ? scopeCondition(auth.permissions['attendance.view'], auth.employee) : { sql: '1 = 0', params: [] };
    condition = { sql: `(${scope.sql})${waiting.length ? ' OR q.id IN (?)' : ''}`, params: [...scope.params, ...(waiting.length ? [waiting] : [])] };
  }
  const rows = await queryModel.list(auth.orgId, condition, { status, from, to });
  return rows.filter((q) => Number(q.employee_id) !== Number(auth.employee?.id)).map((q) => shape(q, waiting.includes(Number(q.id))));
}

// HR: the month's attendance concerns (repeated absences / lateness)
export async function concerns(auth, month) {
  if (!auth.permissions['people.hr'] && !auth.role?.isOwner && auth.permissions['attendance.view'] !== 'all') {
    throw new AppError(403, 'Only HR sees attendance concerns');
  }
  const m = month || toDateString().slice(0, 7);
  const { from, to } = monthRange(m);
  const rows = await queryModel.monthTotals(auth.orgId, from, to);
  return {
    month: m,
    limits: { absences: CONCERN_ABSENCES, late: CONCERN_LATE },
    people: rows
      .map((r) => ({
        employeeId: r.employee_id,
        name: `${r.first_name} ${r.last_name}`,
        jobTitle: r.job_title,
        photoUrl: r.photo_url,
        department: r.department_name,
        unexplained: r.unexplained,
        absent: r.absent,
        late: r.late,
        queries: r.queries,
        rejectedClockIns: r.rejected_clock_ins,
        concern: r.unexplained + r.absent >= CONCERN_ABSENCES || r.late >= CONCERN_LATE,
      }))
      .filter((r) => r.unexplained + r.absent + r.late + r.queries + r.rejectedClockIns > 0)
      .sort((a, b) => Number(b.concern) - Number(a.concern) || b.unexplained + b.absent - (a.unexplained + a.absent) || b.late - a.late),
  };
}
