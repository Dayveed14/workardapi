import * as attendanceModel from '../models/attendanceModel.js';
import * as attendanceScheduleModel from '../models/attendanceScheduleModel.js';
import * as branchModel from '../models/branchModel.js';
import * as auditModel from '../models/auditModel.js';
import { getEmployeeOrFail } from './accessService.js';
import { distanceInMetres } from '../utils/geo.js';
import { parseIpList } from '../utils/ip.js';
import { scopeCondition } from '../utils/scope.js';
import { toDateString, timeOnDate, addMinutes, monthRange } from '../utils/dates.js';
import * as employeeModel from '../models/employeeModel.js';
import * as leaveModel from '../models/leaveModel.js';
import * as holidayModel from '../models/holidayModel.js';
import { monthAdherence, previousMonth } from '../utils/adherence.js';
import * as explanationModel from '../models/explanationModel.js';
import { emailEach, notifyEmployees } from './notificationService.js';
import * as approvalService from './approvalService.js';
import { flagForEmployeeEmail, flagForManagerEmail, flagDecisionEmail } from './emailService.js';
import { env } from '../config/env.js';
import AppError from '../utils/AppError.js';
import { withTransaction, pool } from '../config/db.js';

function requireEmployee(auth) {
  if (!auth.employee) throw new AppError(400, 'Your account is not linked to an employee profile');
  return auth.employee;
}

// ------------------------------------------------------------
// Clock-in checks. Each check is:
//   true  → passed
//   false → failed
//   null  → not set up for this branch (skipped)
// ------------------------------------------------------------
export function checkLocation(branch, { latitude, longitude, accuracy }) {
  if (branch.latitude === null || branch.longitude === null) return { ok: null, distance: null };
  if (latitude === undefined || longitude === undefined || latitude === null) {
    return { ok: false, distance: null, reason: 'Location was not shared' };
  }
  const distance = distanceInMetres(Number(branch.latitude), Number(branch.longitude), latitude, longitude);
  // Phone/laptop GPS can be off a little, so allow up to 100 m of reported inaccuracy
  const allowed = Number(branch.radius_m) + Math.min(Number(accuracy) || 0, 100);
  if (distance <= allowed) return { ok: true, distance };
  const away = distance >= 1000 ? `${(distance / 1000).toFixed(1)} km` : `${distance} m`;
  return { ok: false, distance, reason: `Outside the office area (${away} away)` };
}

export function checkWifi(branch, ip) {
  const officeIps = parseIpList(branch.office_ips);
  if (!officeIps.length) return { ok: null };
  if (officeIps.includes(ip)) return { ok: true };
  return { ok: false, reason: `Not on the office network (IP ${ip})` };
}

// Combines the two checks using the branch's policy
export function passesPolicy(policy, locationOk, wifiOk) {
  switch (policy) {
    case 'none':
      return true;
    case 'location':
      return locationOk !== false;
    case 'wifi':
      return wifiOk !== false;
    case 'both':
      return locationOk !== false && wifiOk !== false;
    case 'either':
    default:
      if (locationOk === null && wifiOk === null) return true; // nothing set up yet
      return locationOk === true || wifiOk === true;
  }
}

async function getBranchFor(auth, employee) {
  if (!employee.branchId) return null;
  return branchModel.findById(auth.orgId, employee.branchId);
}

// Schedule days use ISO weekdays: Monday=1 ... Sunday=7.
export const DEFAULT_WORK_SCHEDULE = { days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00', graceMinutes: 15 };
// Checks a work schedule from the form and returns a clean copy.
// Times are "HH:MM" (24-hour). Some browsers send "HH:MM:SS" — the seconds are dropped.
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
function cleanTime(value) {
  return typeof value === 'string' ? value.slice(0, 5) : '';
}
function validateSchedule(schedule) {
  if (!schedule || !Array.isArray(schedule.days)) throw new AppError(422, 'Choose your working days');
  const days = [...new Set(schedule.days.map(Number))].sort((a, b) => a - b);
  if (!days.length) throw new AppError(422, 'Select at least one working day');
  if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) throw new AppError(422, 'Choose valid working days');

  const start = cleanTime(schedule.start);
  const end = cleanTime(schedule.end);
  if (!TIME.test(start)) throw new AppError(422, 'Enter a valid start time');
  if (!TIME.test(end)) throw new AppError(422, 'Enter a valid end time');
  if (start === end) throw new AppError(422, 'Start and end time cannot be the same');

  const graceMinutes = Number(schedule.graceMinutes ?? 0);
  if (!Number.isInteger(graceMinutes) || graceMinutes < 0 || graceMinutes > 240) {
    throw new AppError(422, 'Late grace period must be between 0 and 240 minutes');
  }
  return { days, start, end, graceMinutes };
}
export async function getOrganizationSchedule(auth) {
  return (await attendanceScheduleModel.getOrganization(auth.orgId)) || DEFAULT_WORK_SCHEDULE;
}
export async function saveOrganizationSchedule(auth, input) {
  const schedule = validateSchedule(input);
  await attendanceScheduleModel.setOrganization(auth.orgId, schedule);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'attendance.schedule.updated', details: 'Organisation default work schedule updated' });
  return schedule;
}
// ---------- My work schedule (needs approval) ----------
// A staff member can set their own working days and hours, but it only takes effect once
// someone who approves attendance for them agrees: their team supervisor, HR or the owner
// (their line manager, via approvalService). Until then their current schedule stays.
// The owner has nobody above them, so the owner's own change applies straight away.
export async function getMySchedule(auth) {
  const me = requireEmployee(auth);
  const [personal, organization, pending, lastDecided] = await Promise.all([
    attendanceScheduleModel.getEmployee(me.id),
    attendanceScheduleModel.getOrganization(auth.orgId),
    attendanceScheduleModel.pendingFor(auth.orgId, me.id),
    attendanceScheduleModel.lastDecidedFor(auth.orgId, me.id),
  ]);
  return {
    personal,
    effective: personal || organization || DEFAULT_WORK_SCHEDULE,
    organization: organization || DEFAULT_WORK_SCHEDULE,
    pending: pending
      ? { id: pending.id, schedule: pending.schedule, useOrganizationDefault: pending.schedule === null, note: pending.note, createdAt: pending.created_at }
      : null,
    // Show a rejection until the person sends a new request
    lastRejected:
      !pending && lastDecided?.status === 'rejected'
        ? { schedule: lastDecided.schedule, reviewNote: lastDecided.review_note, reviewedBy: lastDecided.reviewed_by_name, reviewedAt: lastDecided.reviewed_at }
        : null,
  };
}

const describeSchedule = (schedule) =>
  schedule ? `${dayList(schedule)} · ${schedule.start}–${schedule.end}` : 'the company schedule';

export async function saveMySchedule(auth, input) {
  const me = requireEmployee(auth);
  const schedule = input?.useOrganizationDefault ? null : validateSchedule(input);
  const note = typeof input?.note === 'string' ? input.note.trim().slice(0, 255) : '';

  // Owners report to nobody → applies now
  if (auth.role?.isOwner) {
    await attendanceScheduleModel.setEmployee(auth.orgId, me.id, schedule);
    await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'attendance.schedule.changed', entityType: 'employee', entityId: me.id, details: describeSchedule(schedule) });
    return { ...(await getMySchedule(auth)), applied: true, message: 'Work schedule saved' };
  }

  const id = await attendanceScheduleModel.createRequest(auth.orgId, me.id, schedule, note);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'attendance.schedule.requested', entityType: 'employee', entityId: me.id, details: describeSchedule(schedule) });
  // Their line manager decides; HR is told once it's approved
  await approvalService.open(auth.orgId, {
    kind: 'schedule',
    entityId: id,
    subjectEmployeeId: me.id,
    requestedBy: auth.userId,
    title: `${auth.userName}: new work schedule (${schedule ? describeSchedule(schedule) : 'back to the company schedule'})${note ? ` · ${note}` : ''}`,
    link: '/approvals',
  });
  return { ...(await getMySchedule(auth)), applied: false, requestId: id, message: 'Sent for approval. Your current schedule stays until it is approved.' };
}

// Withdraw my request that is still waiting
export async function cancelMyScheduleRequest(auth) {
  const me = requireEmployee(auth);
  const pending = await attendanceScheduleModel.pendingFor(auth.orgId, me.id);
  if (!pending) throw new AppError(404, 'You have no schedule change waiting for approval');
  await attendanceScheduleModel.setRequestStatus(auth.orgId, pending.id, { status: 'cancelled' });
  await approvalService.cancel(auth.orgId, 'schedule', pending.id);
  return getMySchedule(auth);
}

// ---------- Approvers ----------
export async function listScheduleRequests(auth, scope, { status = 'pending' } = {}) {
  // Everyone sees the ones waiting for them; attendance.view also sees the rest in their scope
  const waiting = (await approvalService.inbox(auth)).filter((a) => a.kind === 'schedule' && a.canAct).map((a) => a.entityId);
  const visible = scope
    ? scopeCondition(scope, auth.employee)
    : { sql: waiting.length ? 'r.id IN (?)' : '1 = 0', params: waiting.length ? [waiting] : [] };
  const [rows, organization] = await Promise.all([
    attendanceScheduleModel.listRequests(auth.orgId, visible, { status }),
    attendanceScheduleModel.getOrganization(auth.orgId),
  ]);
  // Show what they work now next to what they asked for
  const current = await Promise.all(rows.map((r) => attendanceScheduleModel.getEmployee(r.employee_id)));
  const company = organization || DEFAULT_WORK_SCHEDULE;
  return rows
    .filter((r) => r.employee_id !== auth.employee?.id) // never your own
    .map((r) => {
      const i = rows.indexOf(r);
      return { ...r, can_decide: waiting.includes(r.id), current: current[i] || company, currentIsCompany: !current[i], requestedIsCompany: r.schedule === null, requested: r.schedule || company };
    });
}

export async function reviewScheduleRequest(auth, id, { decision, note }) {
  const request = await attendanceScheduleModel.findRequest(auth.orgId, id);
  if (!request) throw new AppError(404, 'Schedule request not found');
  if (auth.employee && auth.employee.id === request.employee_id) throw new AppError(403, 'You cannot approve your own schedule');
  await approvalService.assertCanAct(auth, 'schedule', id);

  await withTransaction(async (db) => {
    const locked = await attendanceScheduleModel.lockRequest(auth.orgId, id, db);
    if (!locked || locked.status !== 'pending') throw new AppError(409, 'This request has already been dealt with');
    if (!(await approvalService.close(auth, 'schedule', id, decision, note || null, db))) throw new AppError(409, 'This request has already been dealt with');
    await attendanceScheduleModel.setRequestStatus(auth.orgId, id, { status: decision, reviewedBy: auth.userId, note: note || null }, db);
    // Approved → it becomes their schedule from now on
    if (decision === 'approved') await attendanceScheduleModel.setEmployee(auth.orgId, request.employee_id, request.schedule, db);
  });

  await auditModel.log({
    orgId: auth.orgId,
    userId: auth.userId,
    action: `attendance.schedule.${decision}`,
    entityType: 'employee',
    entityId: request.employee_id,
    details: `${request.first_name} ${request.last_name}: ${describeSchedule(request.schedule)}`,
  });
  if (decision === 'approved') {
    await approvalService.tellHr(auth.orgId, {
      type: 'attendance.schedule.recorded',
      title: `New work schedule for ${request.first_name} ${request.last_name}: ${describeSchedule(request.schedule)}`,
      body: `Approved by ${auth.userName}. It’s on their profile and attendance from now on.`,
      link: '/attendance?tab=schedules',
      actorUserId: auth.userId,
      exceptEmployeeId: request.employee_id,
    });
  }
  await notifyEmployees(auth.orgId, [request.employee_id], {
    type: `attendance.schedule.${decision}`,
    title: decision === 'approved' ? 'Your new work schedule was approved' : 'Your work schedule change was not approved',
    body: [decision === 'approved' ? `From now on: ${describeSchedule(request.schedule)}` : null, note || null].filter(Boolean).join(' · ') || null,
    link: '/attendance?tab=mine',
    actorUserId: auth.userId,
  });
  return attendanceScheduleModel.findRequest(auth.orgId, id);
}

export function scheduleForDate(schedule, date) {
  const day = new Date(`${String(date).slice(0,10)}T12:00:00`).getDay() || 7;
  return schedule.days.includes(day);
}

// "Mon, Tue, Wed" — for messages
const DAY_NAMES = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const dayList = (schedule) => schedule.days.map((d) => DAY_NAMES[d]).join(', ');

// ---------- My day ----------
export async function getToday(auth) {
  const me = requireEmployee(auth);
  const branch = await getBranchFor(auth, me);
  const [personalSchedule, organizationSchedule] = await Promise.all([attendanceScheduleModel.getEmployee(me.id), attendanceScheduleModel.getOrganization(auth.orgId)]);
  const schedule = personalSchedule || organizationSchedule || DEFAULT_WORK_SCHEDULE;
  const today = toDateString();
  const record = await attendanceModel.findForDay(me.id, today);
  const since = new Date(Date.now() - EXPLAIN_HOURS * 3600 * 1000);
  const [holidayToday] = await holidayModel.upcoming(auth.orgId, today, 0);
  return {
    record,
    // A company holiday today (nobody is marked absent; clocking in is still allowed for people working it)
    holiday: holidayToday && String(holidayToday.start_date).slice(0, 10) <= today ? holidayToday.name : null,
    schedule,
    scheduleSource: personalSchedule ? 'personal' : 'organization',
    // Is today one of this person's working days? (their own schedule first, then the company's)
    workingToday: scheduleForDate(schedule, today),
    // Flagged clock-ins (today's or yesterday's) the employee still needs to explain
    toExplain: (await explanationModel.listAwaitingFor(me.id, since)).map((r) => ({ ...r, explain_deadline: deadlineOf(r) })),
    branch: branch
      ? {
          name: branch.name,
          policy: branch.clock_in_policy,
          workStart: branch.work_start,
          workEnd: branch.work_end,
          needsLocation: ['location', 'either', 'both'].includes(branch.clock_in_policy) && branch.latitude !== null,
        }
      : null,
  };
}

export async function clockIn(auth, coords, ip) {
  const me = requireEmployee(auth);
  const now = new Date();
  const workDate = toDateString(now);

  if (await attendanceModel.findForDay(me.id, workDate)) throw new AppError(409, 'You have already clocked in today');

  const [personalSchedule, organizationSchedule] = await Promise.all([attendanceScheduleModel.getEmployee(me.id), attendanceScheduleModel.getOrganization(auth.orgId)]);
  const schedule = personalSchedule || organizationSchedule || DEFAULT_WORK_SCHEDULE;
  // You only clock in on your working days — your own schedule if you set one, the company's otherwise
  if (!scheduleForDate(schedule, workDate)) {
    throw new AppError(409, `Today isn't one of your working days (${dayList(schedule)}). To work today, add it to your work schedule first.`);
  }
  const branch = await getBranchFor(auth, me);
  let location = { ok: null, distance: null };
  let wifi = { ok: null };
  let passed = true;
  let isLate = false;

  if (branch) {
    location = checkLocation(branch, coords);
    wifi = checkWifi(branch, ip);
    passed = passesPolicy(branch.clock_in_policy, location.ok, wifi.ok);
  }
  isLate = now > addMinutes(timeOnDate(schedule.start, now), Number(schedule.graceMinutes));

  const reasons = [location.reason, wifi.reason].filter(Boolean);
  const id = await attendanceModel.createClockIn({
    orgId: auth.orgId,
    employeeId: me.id,
    branchId: branch?.id || null,
    workDate,
    clockInAt: now,
    lat: coords.latitude ?? null,
    lng: coords.longitude ?? null,
    ip,
    distanceM: location.distance,
    locationOk: location.ok === null ? null : Number(location.ok),
    wifiOk: wifi.ok === null ? null : Number(wifi.ok),
    isLate,
    isFlagged: !passed,
    flagReason: passed ? null : reasons.join('; ') || 'Clock-in could not be verified',
  });

  // The owner has nobody above them to review a flag, so theirs is accepted straight away
  if (!passed && auth.role.isOwner) {
    await attendanceModel.setReview(id, { status: 'approved', note: 'Owner: no review needed', reviewedBy: auth.userId, reviewedAt: now });
  } else if (!passed) {
    await notifyEmployeeOfFlag(auth.orgId, me.id, reasons.join('; ') || 'Clock-in could not be verified', now);
  }

  const record = await attendanceModel.findForDay(me.id, workDate);
  return {
    record,
    message: passed
      ? isLate
        ? 'Clocked in: you are late today'
        : 'Clocked in. Have a great day!'
      : `Clocked in, but flagged for review: ${record.flag_reason}`,
    id,
  };
}

export async function clockOut(auth) {
  const me = requireEmployee(auth);
  const record = await attendanceModel.findForDay(me.id, toDateString());
  if (!record) throw new AppError(409, 'You have not clocked in today');
  if (record.clock_out_at) throw new AppError(409, 'You have already clocked out today');

  const now = new Date();
  const minutes = Math.max(0, Math.round((now - new Date(record.clock_in_at.replace(' ', 'T'))) / 60000));
  await attendanceModel.setClockOut(record.id, now, minutes);
  return { record: await attendanceModel.findForDay(me.id, toDateString()), message: 'Clocked out. See you tomorrow!' };
}

// month = "2026-11"
export async function myHistory(auth, month) {
  const me = requireEmployee(auth);
  return historyFor(auth.orgId, me.id, month);
}

export async function employeeHistory(auth, employeeId, month) {
  await getEmployeeOrFail(auth, 'attendance.view', employeeId, { allowSelf: true });
  return historyFor(auth.orgId, employeeId, month);
}

// One person's month: the clock-in list, simple totals, and their adherence
// (this month and last month, so the screen can show the trend)
async function historyFor(orgId, employeeId, monthArg) {
  const month = monthArg || toDateString().slice(0, 7);
  const prev = previousMonth(month);
  const { from } = monthRange(prev);
  const { to } = monthRange(month);

  const [employee, records, leaves, holidays, personalSchedule, organizationSchedule] = await Promise.all([
    employeeModel.findById(orgId, employeeId),
    attendanceModel.listForEmployee(employeeId, from, to),
    leaveModel.listApprovedInRange(employeeId, from, to),
    holidayModel.datesInRange(orgId, from, to),
    attendanceScheduleModel.getEmployee(employeeId),
    attendanceScheduleModel.getOrganization(orgId),
  ]);
  const schedule = personalSchedule || organizationSchedule || DEFAULT_WORK_SCHEDULE;
  const today = toDateString();
  const adherenceFor = (mth) =>
    monthAdherence({ month: mth, today, startDate: employee?.start_date, records, leaves, holidays, schedule });

  const monthRecords = records.filter((r) => r.work_date.startsWith(month));
  const summary = {
    daysPresent: monthRecords.length,
    daysLate: monthRecords.filter((r) => r.is_late).length,
    hoursWorked: Math.round(monthRecords.reduce((sum, r) => sum + (r.minutes_worked || 0), 0) / 6) / 10,
  };
  const previous = adherenceFor(prev);
  return {
    records: monthRecords,
    summary,
    adherence: adherenceFor(month),
    previousAdherence: previous.adherence,
  };
}

// Everyone the manager can see, one adherence row each, worst first (who needs attention)
export async function getMonthly(auth, scope, monthArg) {
  const month = monthArg || toDateString().slice(0, 7);
  const prev = previousMonth(month);
  const { from } = monthRange(prev);
  const { to } = monthRange(month);
  const today = toDateString();

  const [{ rows: people }, records, leaves, holidays, personalSchedules, organizationSchedule] = await Promise.all([
    employeeModel.list(auth.orgId, scopeCondition(scope, auth.employee), { status: 'active', limit: 2000, offset: 0 }),
    attendanceModel.listForOrgRange(auth.orgId, from, to),
    leaveModel.listApprovedForOrgRange(auth.orgId, from, to),
    holidayModel.datesInRange(auth.orgId, from, to),
    attendanceScheduleModel.listEmployees(auth.orgId),
    attendanceScheduleModel.getOrganization(auth.orgId),
  ]);

  const group = (rows) => {
    const map = new Map();
    for (const r of rows) map.set(r.employee_id, [...(map.get(r.employee_id) || []), r]);
    return map;
  };
  const recordsBy = group(records);
  const leavesBy = group(leaves);
  const schedulesByEmployee = new Map(personalSchedules.map(x => [Number(x.employeeId), x.schedule]));
  const defaultSchedule = organizationSchedule || DEFAULT_WORK_SCHEDULE;

  const rows = people.map((p) => {
    const input = { today, startDate: p.start_date, records: recordsBy.get(p.id) || [], leaves: leavesBy.get(p.id) || [], holidays, schedule: schedulesByEmployee.get(Number(p.id)) || defaultSchedule };
    const current = monthAdherence({ ...input, month });
    return {
      employeeId: p.id,
      staffId: p.staff_id,
      firstName: p.first_name,
      lastName: p.last_name,
      jobTitle: p.job_title,
      photoUrl: p.photo_url,
      departmentName: p.department_name,
      ...current,
      previousAdherence: monthAdherence({ ...input, month: prev }).adherence,
    };
  });

  // Worst adherence first; people with no expected days yet (e.g. start next month) last
  rows.sort((a, b) => (a.adherence ?? 101) - (b.adherence ?? 101) || a.firstName.localeCompare(b.firstName));

  const sum = (key) => rows.reduce((total, r) => total + r[key], 0);
  const team = { onTime: sum('onTime'), late: sum('late'), absent: sum('absent'), onLeave: sum('onLeave'), flagged: sum('flagged') };
  team.expected = team.onTime + team.late + team.absent;
  team.adherence = team.expected ? Math.round((team.onTime / team.expected) * 100) : null;

  return { month, upTo: rows[0]?.upTo || null, holidays: holidays.filter((d) => d.startsWith(month)).length, team, people: rows };
}

// ---------- Managers ----------
export async function getRegister(auth, scope, date) {
  const workDate = date || toDateString();
  const rows = await attendanceModel.register(auth.orgId, workDate, scopeCondition(scope, auth.employee));
  const today = toDateString();

  const [organizationSchedule, personalSchedules] = await Promise.all([
    attendanceScheduleModel.getOrganization(auth.orgId),
    attendanceScheduleModel.listEmployees(auth.orgId),
  ]);
  const scheduleMap = new Map(personalSchedules.map(x => [Number(x.employeeId), x.schedule]));
  const defaultSchedule = organizationSchedule || DEFAULT_WORK_SCHEDULE;
  const [queries] = await pool.query(
    "SELECT employee_id, kind, status, outcome FROM attendance_queries WHERE organization_id = ? AND work_date = ?",
    [auth.orgId, workDate]
  );
  const register = rows.map((r) => {
    const schedule = scheduleMap.get(Number(r.employee_id)) || defaultSchedule;
    const query = queries.find((q) => Number(q.employee_id) === Number(r.employee_id) && q.kind === 'no_clock_in');
    let status = 'absent';
    if (r.attendance_id) status = r.review_status === 'pending' ? 'flagged' : r.is_late ? 'late' : 'present';
    else if (r.leave_type) status = 'on_leave';
    else if (workDate > today) status = 'upcoming';
    else if (!scheduleForDate(schedule, workDate)) status = 'off_day';
    // An absence that was queried: waiting / explained / unexplained / decided
    return { ...r, status, query_status: !r.attendance_id && query ? query.status : null, schedule, schedule_source: scheduleMap.has(Number(r.employee_id)) ? 'personal' : 'organization' };
  });

  const count = (s) => register.filter((r) => r.status === s).length;
  return {
    date: workDate,
    register,
    summary: {
      total: register.length,
      present: count('present') + count('late') + count('flagged'),
      late: count('late'),
      flagged: count('flagged'),
      onLeave: count('on_leave'),
      absent: count('absent'),
      offDay: count('off_day'), // not one of their working days
    },
  };
}

// ============================================================
// FLAGGED CLOCK-INS   the employee has 24 hours to give their side first
//   waiting  → the employee can accept ("yes, here's why") or dispute ("this is wrong")
//   ready    → they answered, or 24 hours passed → managers decide (approve / reject)
//   decided  → approved (counts as present) or rejected (counts as absent)
// Nobody reviews their own clock-in. The owner's own flags are accepted automatically.
// ============================================================
export const EXPLAIN_HOURS = 24;

const clockInTime = (record) => new Date(String(record.clock_in_at).replace(' ', 'T'));
const deadlineOf = (record) => new Date(clockInTime(record).getTime() + EXPLAIN_HOURS * 3600 * 1000);

export function flagStage(record, now = new Date()) {
  if (record.review_status !== 'pending') return 'decided';
  if (record.explanation_response) return 'ready';
  return now >= deadlineOf(record) ? 'ready' : 'waiting';
}

const formatDeadline = (date) =>
  date.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

async function notifyEmployeeOfFlag(orgId, employeeId, reason, clockInAt) {
  const employee = await employeeModel.findById(orgId, employeeId);
  const deadline = new Date(clockInAt.getTime() + EXPLAIN_HOURS * 3600 * 1000);
  await emailEach([{ email: employee?.email }], () =>
    flagForEmployeeEmail({ firstName: employee.first_name, reason, deadline: formatDeadline(deadline), link: `${env.clientUrls[0]}/attendance` })
  );
  await notifyEmployees(orgId, [employeeId], {
    type: 'attendance.flagged',
    title: `Your clock-in was flagged. Explain by ${formatDeadline(deadline)}`,
    body: reason,
    link: '/attendance',
  });
}

// The flagged clock-in now needs a decision: the line manager (approvalService), with the
// employee's side of it by email
async function notifyReviewers(orgId, record, response, explanation) {
  const employeeName = `${record.first_name} ${record.last_name}`;
  const approval = await approvalService.open(orgId, {
    kind: 'clock_in',
    entityId: record.id,
    subjectEmployeeId: record.employee_id,
    requestedBy: null,
    title: `Flagged clock-in: ${employeeName}, ${String(record.work_date).slice(0, 10)} (${response === 'no_response' ? 'no response' : response === 'dispute' ? 'disputes it' : 'accepts it'})`,
    link: '/approvals',
  });
  const reviewers = await approvalService.approverPeople(orgId, approval);
  await emailEach(reviewers, (r) =>
    flagForManagerEmail({
      managerName: r.name.split(' ')[0],
      employeeName,
      workDate: record.work_date,
      reason: record.flag_reason,
      response,
      explanation,
      link: `${env.clientUrls[0]}/approvals`,
    })
  );
}

// The flagged clock-ins the viewer may decide on   never their own
export async function listFlagged(auth) {
  // Everyone sees the ones waiting for them; attendance.view also sees the rest in scope
  const waiting = (await approvalService.inbox(auth)).filter((a) => a.kind === 'clock_in' && a.canAct).map((a) => a.entityId);
  const scope = auth.permissions['attendance.view'];
  const condition = scope ? scopeCondition(scope, auth.employee) : { sql: waiting.length ? 'a.id IN (?)' : '1 = 0', params: waiting.length ? [waiting] : [] };
  const notMe = { sql: `(${condition.sql}) AND e.id <> ?`, params: [...condition.params, auth.employee?.id ?? -1] };
  const now = new Date();
  const rows = await attendanceModel.listFlaggedPending(auth.orgId, notMe);
  return rows.map((r) => ({ ...r, can_decide: waiting.includes(r.id), stage: flagStage(r, now), explain_deadline: deadlineOf(r) }));
}

// The employee's side: accept or dispute a flagged clock-in, or give a reason for being late
export async function explain(auth, attendanceId, { response, reason }) {
  const me = requireEmployee(auth);
  const record = await attendanceModel.findById(auth.orgId, attendanceId);
  if (!record || record.employee_id !== me.id) throw new AppError(404, 'Attendance record not found');
  const existing = await explanationModel.find(record.id);
  if (existing) throw new AppError(409, 'You have already explained this one');

  const flaggedAndWaiting = record.review_status === 'pending';
  if (flaggedAndWaiting) {
    if (new Date() >= deadlineOf(record)) {
      throw new AppError(409, `The ${EXPLAIN_HOURS} hours to explain have passed: it is with your manager now`);
    }
  } else if (record.is_late && !record.is_flagged) {
    if (response !== 'accept') throw new AppError(422, 'For a late day, just give the reason', { response: 'Choose “That’s right”' });
  } else {
    throw new AppError(409, 'There is nothing to explain for this day');
  }

  await explanationModel.create({ attendanceId: record.id, orgId: auth.orgId, response, reason, respondedBy: auth.userId });
  await auditModel.log({
    orgId: auth.orgId,
    userId: auth.userId,
    action: `attendance.${response === 'dispute' ? 'disputed' : 'explained'}`,
    entityType: 'employee',
    entityId: me.id,
    details: `${record.work_date}: ${reason}`,
  });

  // A flagged one is now ready for managers   tell them, with the reason
  if (flaggedAndWaiting) {
    const employee = await employeeModel.findById(auth.orgId, me.id);
    await notifyReviewers(auth.orgId, { ...record, first_name: employee.first_name, last_name: employee.last_name }, response, reason);
  }
  return attendanceModel.findForDay(me.id, record.work_date);
}

// Run by the scheduler: flags nobody answered within 24 hours go to managers as "no response"
export async function escalateUnansweredFlags(now = new Date()) {
  const cutoff = new Date(now.getTime() - EXPLAIN_HOURS * 3600 * 1000);
  const rows = await explanationModel.listUnanswered(cutoff);
  let sent = 0;
  for (const row of rows) {
    // INSERT IGNORE: if two servers run this at once, only one sends the emails
    if (await explanationModel.create({ attendanceId: row.id, orgId: row.organization_id, response: 'no_response' })) {
      await notifyReviewers(row.organization_id, row, 'no_response', null);
      sent += 1;
    }
  }
  return sent;
}

export async function reviewFlagged(auth, attendanceId, { decision, note }) {
  const record = await attendanceModel.findById(auth.orgId, attendanceId);
  if (!record) throw new AppError(404, 'Attendance record not found');
  if (record.review_status !== 'pending') throw new AppError(409, 'This clock-in has already been reviewed');
  if (auth.employee && auth.employee.id === record.employee_id) throw new AppError(403, 'You cannot review your own clock-in');

  const employee = await employeeModel.findById(auth.orgId, record.employee_id);
  const explanation = await explanationModel.find(record.id);
  if (flagStage({ ...record, explanation_response: explanation?.response }) === 'waiting') {
    throw new AppError(409, `${employee.first_name} has until ${formatDeadline(deadlineOf(record))} to explain first`);
  }
  await approvalService.assertCanAct(auth, 'clock_in', record.id);
  if (!(await approvalService.close(auth, 'clock_in', record.id, decision, note || null))) throw new AppError(409, 'This clock-in has already been reviewed');

  await attendanceModel.setReview(record.id, {
    status: decision,
    note,
    reviewedBy: auth.userId,
    reviewedAt: new Date(),
  });
  await auditModel.log({
    orgId: auth.orgId,
    userId: auth.userId,
    action: `attendance.${decision}`,
    entityType: 'employee',
    entityId: record.employee_id,
    details: `Clock-in on ${record.work_date}${note ? `: ${note}` : ''}`,
  });
  await emailEach([{ email: employee.email }], () =>
    flagDecisionEmail({ firstName: employee.first_name, workDate: record.work_date, decision, note })
  );
  await notifyEmployees(auth.orgId, [employee.id], {
    type: `attendance.${decision}`,
    title: `Your clock-in on ${record.work_date} was ${decision === 'approved' ? 'accepted (counts as present)' : 'rejected (counts as absent)'}`,
    body: note || null,
    link: '/attendance',
    actorUserId: auth.userId,
  });
  if (decision === 'approved') {
    await approvalService.tellHr(auth.orgId, {
      type: 'attendance.flag.recorded',
      title: `Clock-in accepted for ${employee.first_name} ${employee.last_name} on ${String(record.work_date).slice(0, 10)}`,
      body: `Accepted by ${auth.userName}${note ? `: ${note}` : ''}. Counts as present.`,
      link: '/attendance',
      actorUserId: auth.userId,
      exceptEmployeeId: employee.id,
    });
  }
  return attendanceModel.findById(auth.orgId, attendanceId);
}

// Decided from the Approvals inbox
approvalService.register('schedule', (auth, id, decision) => reviewScheduleRequest(auth, id, decision));
approvalService.register('clock_in', (auth, id, decision) => reviewFlagged(auth, id, decision));
