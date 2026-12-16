import * as approvalModel from '../models/approvalModel.js';
import * as employeeModel from '../models/employeeModel.js';
import * as auditModel from '../models/auditModel.js';
import { notify, emailEach } from './notificationService.js';
import { approvalReminderEmail, approvalNudgeEmail, approvalEscalatedEmail } from './emailService.js';
import { env } from '../config/env.js';
import { formatDateTime } from '../utils/dates.js';
import AppError from '../utils/AppError.js';

// ============================================================
// APPROVALS   who has to act on what, and what happens if they don't.
//
//   What                         Who acts                          Then
//   leave                        line manager                      HR is told (records, payroll)
//   schedule  (work hours)       line manager                      HR is told
//   clock_in  (flagged)          line manager                      HR is told
//   absence  (no clock-in/out)  line manager                      HR is told
//   loan_endorse                 line manager                      → loan_approve
//   loan_approve                 Finance (loans.approve)           payroll pays it out
//                                (requester is Finance, or nobody in Finance → the owner)
//   resignation                  HR (people.hr)                    HR sends the checklist
//   target   (individual)        HR                                becomes their target
//   review_rating                line manager                      → review_signoff
//   review_signoff               HR                                the employee acknowledges
//
//   "Line manager" = their Reports to, else their team supervisor, else their head of
//   department (employeeModel.lineManagerOf). No one above them → the owner.
//   No HR / Finance people → the owner. Nobody ever approves their own request; owners
//   can always step in.
//
//   Not acted on after 24 hours → the approver gets a reminder (bell + email) and the person
//   who asked is emailed to call them. After 3 days → HR is emailed who didn't act, and it
//   moves up: a line manager's to THEIR line manager, HR / Finance to the owner.
// ============================================================

export const REMIND_AFTER_HOURS = 24;
export const ESCALATE_AFTER_HOURS = 72;

export const KINDS = {
  leave: { label: 'Leave', who: 'line' },
  schedule: { label: 'Work schedule change', who: 'line' },
  clock_in: { label: 'Flagged clock-in', who: 'line' },
  absence: { label: 'Missed clock-in / clock-out', who: 'line' },
  loan_endorse: { label: 'Loan / advance (endorse)', who: 'line' },
  loan_approve: { label: 'Loan / advance (approve)', who: 'finance' },
  resignation: { label: 'Resignation', who: 'hr' },
  target: { label: 'Individual target', who: 'hr' },
  review_rating: { label: 'Performance review (rate)', who: 'line' },
  review_signoff: { label: 'Performance review (sign off)', who: 'hr' },
};

const GROUP_NAME = { hr: 'HR', finance: 'Finance', owner: 'the owner' };
const isOwner = (auth) => Boolean(auth.role?.isOwner);

// ---------- Who acts ----------
async function isOwnerEmployee(orgId, employeeId) {
  if (!employeeId) return false;
  return (await approvalModel.owners(orgId)).some((o) => Number(o.employeeId) === Number(employeeId));
}

// The first approver for this kind of request from this person
async function firstApprover(orgId, kind, subjectEmployeeId) {
  const who = KINDS[kind].who;
  if (who === 'line') {
    const manager = await employeeModel.lineManagerOf(orgId, subjectEmployeeId);
    return manager ? { approverType: 'person', approverEmployeeId: manager.id } : { approverType: 'owner' };
  }
  if (who === 'finance') {
    const finance = await approvalModel.holdersOf(orgId, 'loans.approve');
    const theyAreFinance = finance.some((f) => Number(f.employeeId) === Number(subjectEmployeeId));
    return finance.length && !theyAreFinance ? { approverType: 'finance' } : { approverType: 'owner' };
  }
  const hr = (await approvalModel.holdersOf(orgId, 'people.hr')).filter((h) => Number(h.employeeId) !== Number(subjectEmployeeId));
  return hr.length ? { approverType: 'hr' } : { approverType: 'owner' };
}

// The next one up when an approver doesn't act (null = nowhere higher)
async function nextApprover(orgId, approval) {
  if (approval.approver_type === 'owner') return null;
  if (approval.approver_type === 'person') {
    const manager = await employeeModel.lineManagerOf(orgId, approval.approver_employee_id);
    if (manager && Number(manager.id) !== Number(approval.subject_employee_id)) return { approverType: 'person', approverEmployeeId: manager.id };
    return { approverType: 'owner' };
  }
  return { approverType: 'owner' };
}

// The people who can act on it (never the person it's about)
export async function approverPeople(orgId, approval) {
  return peopleFor(orgId, approval);
}
async function peopleFor(orgId, approval) {
  let people;
  if (approval.approver_type === 'person') {
    const employee = await employeeModel.findById(orgId, approval.approver_employee_id);
    people = employee?.user_id ? [{ userId: employee.user_id, email: employee.email, name: `${employee.first_name} ${employee.last_name}`, employeeId: employee.id }] : [];
  } else if (approval.approver_type === 'owner') {
    people = await approvalModel.owners(orgId);
  } else {
    people = await approvalModel.holdersOf(orgId, approval.approver_type === 'hr' ? 'people.hr' : 'loans.approve');
  }
  return people.filter((p) => Number(p.employeeId) !== Number(approval.subject_employee_id));
}

const approverName = (a) => (a.approver_type === 'person' ? a.approver_name || 'their line manager' : GROUP_NAME[a.approver_type]);

// ---------- Opening & closing ----------
// A request needs a decision. Returns the approval (with who must act).
export async function open(orgId, { kind, entityId, subjectEmployeeId, requestedBy, title, link }) {
  const approver = await firstApprover(orgId, kind, subjectEmployeeId);
  return assign(orgId, { kind, entityId, subjectEmployeeId, requestedBy, title, link, ...approver, level: 1 });
}

async function assign(orgId, a) {
  let id;
  try {
    id = await approvalModel.create(orgId, a);
  } catch (err) {
    // Already waiting on someone (opened twice at the same moment): keep that one
    if (err.code === 'ER_DUP_ENTRY') return approvalModel.pendingFor(orgId, a.kind, a.entityId);
    throw err;
  }
  const approval = await approvalModel.find(orgId, id);
  await notify(orgId, (await peopleFor(orgId, approval)).map((p) => p.userId), {
    type: 'approval.waiting',
    title: `Waiting for your approval: ${a.title}`,
    link: a.link,
    actorUserId: a.requestedBy,
  });
  return approval;
}

export const pendingFor = (orgId, kind, entityId) => approvalModel.pendingFor(orgId, kind, entityId);

// Can this person act on this approval?
export function canAct(auth, approval) {
  if (!approval || approval.status !== 'pending') return false;
  if (auth.employee && Number(approval.subject_employee_id) === Number(auth.employee.id)) return false;
  if (isOwner(auth)) return true; // owners can always step in
  if (approval.approver_type === 'person') return Boolean(auth.employee) && Number(approval.approver_employee_id) === Number(auth.employee.id);
  if (approval.approver_type === 'hr') return Boolean(auth.permissions['people.hr']);
  if (approval.approver_type === 'finance') return Boolean(auth.permissions['loans.approve']);
  return false;
}

// Throws unless this person can act on the pending approval for this thing. Returns it.
export async function assertCanAct(auth, kind, entityId) {
  const approval = await approvalModel.pendingFor(auth.orgId, kind, entityId);
  if (!approval) throw new AppError(409, 'This has already been decided');
  if (auth.employee && Number(approval.subject_employee_id) === Number(auth.employee.id)) throw new AppError(403, 'You can’t approve your own request');
  if (!canAct(auth, approval)) throw new AppError(403, `This is waiting for ${approverName(approval)}`);
  return approval;
}

// The decision was made (or the request withdrawn): close it. False if already closed.
export async function close(auth, kind, entityId, status, note = null, db) {
  const approval = await approvalModel.pendingFor(auth?.orgId, kind, entityId, db);
  if (!approval) return false;
  return approvalModel.finish(approval.id, { status, decidedBy: auth?.userId || null, note }, db);
}

export async function cancel(orgId, kind, entityId) {
  const approval = await approvalModel.pendingFor(orgId, kind, entityId);
  if (approval) await approvalModel.finish(approval.id, { status: 'cancelled' });
}

// Who the HR desk is (for "recorded" notices): HR people, else the owners
export async function hrPeople(orgId) {
  const hr = await approvalModel.holdersOf(orgId, 'people.hr');
  return hr.length ? hr : approvalModel.owners(orgId);
}

// HR is told something was approved (for their records, payroll, attendance)
export async function tellHr(orgId, { type, title, body, link, actorUserId, exceptEmployeeId }) {
  const people = (await hrPeople(orgId)).filter((p) => !exceptEmployeeId || Number(p.employeeId) !== Number(exceptEmployeeId));
  await notify(orgId, people.map((p) => p.userId), { type, title, body, link, actorUserId });
}

// ---------- The inbox ----------
function whoAmI(auth) {
  return {
    employeeId: auth.employee?.id ?? null,
    hr: Boolean(auth.permissions['people.hr']) && !isOwner(auth),
    finance: Boolean(auth.permissions['loans.approve']) && !isOwner(auth),
    owner: isOwner(auth),
  };
}

export async function inbox(auth) {
  const rows = await approvalModel.inbox(auth.orgId, whoAmI(auth));
  return rows.map((a) => ({ ...publicApproval(a), canAct: canAct(auth, a) }));
}

export async function count(auth) {
  return approvalModel.countInbox(auth.orgId, whoAmI(auth));
}

export function publicApproval(a) {
  return {
    id: a.id,
    kind: a.kind,
    kindLabel: KINDS[a.kind]?.label || a.kind,
    entityId: a.entity_id,
    title: a.title,
    link: a.link,
    subject: a.subject_name,
    subjectJobTitle: a.subject_job_title,
    subjectPhoto: a.subject_photo,
    approver: approverName(a),
    approverType: a.approver_type,
    level: a.level,
    status: a.status,
    assignedAt: a.assigned_at,
    remindedAt: a.reminded_at,
    decidedAt: a.decided_at,
    decidedBy: a.decided_by_name,
    note: a.note,
  };
}

// The trail for one request: who it went to, moved, decided
export async function trail(orgId, kind, entityId) {
  return (await approvalModel.history(orgId, kind, entityId)).map(publicApproval);
}

// ---------- Deciding from the inbox ----------
// Each module registers how to approve / decline its own kind (so the module's rules run)
const handlers = {};
export function register(kind, decide) {
  handlers[kind] = decide;
}

export async function decide(auth, id, { decision, note }) {
  const approval = await approvalModel.find(auth.orgId, id);
  if (!approval) throw new AppError(404, 'Not found');
  const handler = handlers[approval.kind];
  if (!handler) throw new AppError(422, 'Open it to decide');
  await handler(auth, approval.entity_id, { decision, note });
  return publicApproval(await approvalModel.find(auth.orgId, id));
}

// ---------- My map: who approves what for me ----------
export async function myMap(auth) {
  const me = auth.employee;
  const manager = me ? await employeeModel.lineManagerOf(auth.orgId, me.id) : null;
  const [hr, finance] = await Promise.all([approvalModel.holdersOf(auth.orgId, 'people.hr'), approvalModel.holdersOf(auth.orgId, 'loans.approve')]);
  const names = (list) => list.filter((p) => Number(p.employeeId) !== Number(me?.id)).map((p) => p.name);
  const managerName = isOwner(auth) ? null : manager ? `${manager.first_name} ${manager.last_name}` : 'the owner';
  const hrNames = names(hr).length ? names(hr) : ['the owner'];
  const iAmFinance = finance.some((f) => Number(f.employeeId) === Number(me?.id));
  const financeNames = iAmFinance || !names(finance).length ? ['the owner'] : names(finance);
  return {
    isOwner: isOwner(auth),
    lineManager: manager && !isOwner(auth) ? { id: manager.id, name: `${manager.first_name} ${manager.last_name}`, jobTitle: manager.job_title, photoUrl: manager.photo_url } : null,
    steps: isOwner(auth)
      ? [{ what: 'Your own leave, loans and changes', who: 'Nobody: owners report to nobody, so they apply straight away' }]
      : [
          { what: 'Leave', who: managerName, then: `${hrNames.join(', ')} (HR) is told, for your records and payroll` },
          { what: 'Work schedule changes & flagged clock-ins', who: managerName, then: 'HR is told' },
          { what: 'Salary advance / loan', who: `${managerName} endorses it`, then: `${financeNames.join(', ')} approve${financeNames.length === 1 && financeNames[0] !== 'the owner' ? 's' : ''} it, then payroll pays it out` },
          { what: 'Resignation', who: `${hrNames.join(', ')} (HR)` },
          { what: 'Performance review', who: `${managerName} rates it`, then: 'HR signs it off, then you read and acknowledge it' },
          { what: 'Your yearly targets', who: 'HR sets them for your department', then: `${managerName} can adjust yours, with HR’s approval` },
        ],
    rules: [
      `Not acted on within ${REMIND_AFTER_HOURS} hours: the approver is reminded, and you’re emailed to give them a call.`,
      'After 3 days: HR is told who didn’t act, and it moves to the next person up.',
    ],
  };
}

// Anything waiting with no approval yet (e.g. asked for before this update) gets one now,
// so somebody can decide it. Safe to run again and again.
export async function openMissing() {
  let opened = 0;
  for (const m of await approvalModel.missing()) {
    await open(m.organization_id, { kind: m.kind, entityId: m.entity_id, subjectEmployeeId: m.employee_id, requestedBy: m.requested_by, title: m.title, link: m.kind === 'resignation' ? `/offboarding/${m.entity_id}` : m.kind.startsWith('review_') ? `/reviews/${m.entity_id}` : '/approvals' });
    opened += 1;
  }
  return opened;
}

// ============================================================
// THE REMINDERS JOB (every scheduler run)
// ============================================================
let checkedMissing = false;
export async function runReminders(now = new Date()) {
  const result = { reminded: 0, escalated: 0, opened: 0 };
  if (!checkedMissing) {
    checkedMissing = true; // once per server start
    result.opened = await openMissing();
  }

  // 24 hours: remind the approver, email the requester to call them
  for (const a of await approvalModel.due('reminded_at', new Date(now.getTime() - REMIND_AFTER_HOURS * 3600 * 1000))) {
    if (!(await approvalModel.stamp(a.id, 'reminded_at'))) continue; // another run got it
    const people = await peopleFor(a.organization_id, a);
    const since = formatDateTime(a.assigned_at);
    const link = `${env.clientUrls[0]}${a.link}`;
    await notify(a.organization_id, people.map((p) => p.userId), { type: 'approval.reminder', title: `Reminder: waiting for your approval: ${a.title}`, link: a.link });
    await emailEach(people, (p) => approvalReminderEmail({ firstName: p.name.split(' ')[0], title: a.title, waitingSince: since, link }));
    if (a.requested_by) {
      const [requester] = await approvalModel.holdersOfUser(a.organization_id, a.requested_by);
      if (requester) await emailEach([requester], (p) => approvalNudgeEmail({ firstName: p.name.split(' ')[0], title: a.title, approverName: approverName(a), link }));
    }
    result.reminded += 1;
  }

  // 3 days: tell HR, move it up the line
  for (const a of await approvalModel.due('escalated_at', new Date(now.getTime() - ESCALATE_AFTER_HOURS * 3600 * 1000))) {
    if (!(await approvalModel.stamp(a.id, 'escalated_at'))) continue;
    const next = await nextApprover(a.organization_id, a);
    let nextName = 'nobody higher (it stays with the owner)';
    if (next) {
      if (!(await approvalModel.finish(a.id, { status: 'moved', note: `Not acted on for 3 days by ${approverName(a)}` }))) continue;
      const moved = await assign(a.organization_id, {
        kind: a.kind,
        entityId: a.entity_id,
        subjectEmployeeId: a.subject_employee_id,
        requestedBy: a.requested_by,
        title: a.title,
        link: a.link,
        ...next,
        level: a.level + 1,
      });
      nextName = approverName(moved);
      await auditModel.log({ orgId: a.organization_id, userId: null, action: 'approval.moved_up', details: `${a.title}: ${approverName(a)} → ${nextName}` });
    }
    // HR is told (not the person who didn't act, if they're in HR themselves: then the owners)
    let hr = (await hrPeople(a.organization_id)).filter((p) => Number(p.employeeId) !== Number(a.approver_employee_id));
    if (!hr.length) hr = await approvalModel.owners(a.organization_id);
    await emailEach(hr, (p) =>
      approvalEscalatedEmail({
        firstName: p.name.split(' ')[0],
        title: a.title,
        subjectName: a.subject_name,
        approverName: approverName(a),
        nextName,
        waitingSince: formatDateTime(a.assigned_at),
        link: `${env.clientUrls[0]}${a.link}`,
      })
    );
    result.escalated += 1;
  }
  return result;
}
