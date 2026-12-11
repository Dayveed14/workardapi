import * as reportModel from '../models/reportModel.js';
import * as employeeModel from '../models/employeeModel.js';
import * as holidayModel from '../models/holidayModel.js';
import * as attendanceScheduleModel from '../models/attendanceScheduleModel.js';
import * as auditModel from '../models/auditModel.js';
import { notify, notifyEmployees } from './notificationService.js';
import { storeFile } from './uploadService.js';
import { describeSubscription } from '../utils/subscription.js';
import { parseDate, toDateString } from '../utils/dates.js';
import AppError from '../utils/AppError.js';

// ============================================================
// DAILY REPORTS
//
// Forms     the owner (or anyone given reports.manage) builds a form: its questions, who it's
//           for (everyone or some departments) and how often (each person's working days, or
//           one day a week).
// Due       a person owes a report on a day when the form is for them, it's one of THEIR
//           working days (their schedule, else the company's), and they're not on a holiday
//           or on approved leave.
// Filing    every report is saved under the form, the person, the date and their department,
//           so it shows as Month → Department → Person → Date.
// Who reads them: the person, everyone above them in the reporting line, and owners.
//           (Not HR or peers: reports.manage lets you build forms and see WHO has
//           submitted, never what they wrote, unless you're above them.)
// ============================================================

const DEFAULT_SCHEDULE = { days: [1, 2, 3, 4, 5] };
const LATE_DAYS_ALLOWED = 7; // a missed report can still be sent up to a week later (marked late)
const DAY_MS = 86400000;

const isoDay = (date) => parseDate(String(date).slice(0, 10)).getDay() || 7; // Mon = 1 … Sun = 7
const addDays = (date, n) => {
  const d = parseDate(String(date).slice(0, 10));
  d.setDate(d.getDate() + n);
  return toDateString(d);
};
const daysBetween = (from, to) => {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};
const fullName = (e) => `${e.first_name} ${e.last_name}`;
const isOwner = (auth) => Boolean(auth.role?.isOwner);
const canManage = (auth) => Boolean(auth.permissions['reports.manage']);

// ---------- Is this form for this person, and due on this day? ----------
function formIsFor(form, employee) {
  if (form.audience === 'all') return true;
  return (form.department_ids || []).map(Number).includes(Number(employee.department_id));
}

function isDueOn(form, schedule, date) {
  if (date < String(form.starts_on).slice(0, 10)) return false;
  const day = isoDay(date);
  return form.frequency === 'weekly' ? Number(form.weekday) === day : (schedule?.days || DEFAULT_SCHEDULE.days).includes(day);
}

// Everything needed to work out who owes which report over a range of days
async function dueContext(orgId, from, to) {
  const [people, holidays, leave, orgSchedule, personal] = await Promise.all([
    employeeModel.directory(orgId),
    holidayModel.datesInRange(orgId, from, to),
    reportModel.approvedLeave(orgId, from, to),
    attendanceScheduleModel.getOrganization(orgId),
    attendanceScheduleModel.listEmployees(orgId),
  ]);
  const holidaySet = new Set(holidays.map((d) => String(d).slice(0, 10)));
  const personalById = new Map(personal.map((p) => [Number(p.employeeId), p.schedule]));
  const onLeave = (employeeId, date) =>
    leave.some((l) => Number(l.employee_id) === Number(employeeId) && String(l.start_date).slice(0, 10) <= date && String(l.end_date).slice(0, 10) >= date);
  const scheduleOf = (employeeId) => personalById.get(Number(employeeId)) || orgSchedule || DEFAULT_SCHEDULE;
  const owes = (form, employee, date) =>
    employee.status === 'active' && formIsFor(form, employee) && isDueOn(form, scheduleOf(employee.id), date) && !holidaySet.has(date) && !onLeave(employee.id, date);
  return { people, owes };
}

// ---------- Who can read whose reports ----------
// The person, anyone above them in the reporting line, and owners.
export async function canRead(auth, employeeId) {
  if (isOwner(auth)) return true;
  if (!auth.employee) return false;
  if (Number(employeeId) === Number(auth.employee.id)) return true;
  return (await employeeModel.bossesOf(auth.orgId, employeeId)).has(Number(auth.employee.id));
}

// The people whose reports this person may read (owners: everyone)
async function readableIds(auth, people) {
  if (isOwner(auth)) return people.map((p) => p.id);
  if (!auth.employee) return [];
  const below = await employeeModel.reportsUnder(auth.orgId, auth.employee.id);
  return [auth.employee.id, ...below];
}

// ---------- Forms ----------
function checkFields(fields) {
  const ids = new Set();
  for (const f of fields) {
    if (ids.has(f.id)) throw new AppError(422, 'Two questions have the same id', { fields: 'Each question needs its own id' });
    ids.add(f.id);
    if (f.type === 'choice' && (f.options || []).filter((o) => o.trim()).length < 2) {
      throw new AppError(422, `“${f.label}” needs at least two choices`, { fields: `Add choices for “${f.label}”` });
    }
  }
}

export async function listForms(auth) {
  const forms = await reportModel.listForms(auth.orgId);
  if (canManage(auth)) return forms;
  // Everyone else: the active forms that are for them
  const me = auth.employee ? (await employeeModel.directory(auth.orgId)).find((p) => p.id === auth.employee.id) : null;
  return forms.filter((f) => f.is_active && me && formIsFor(f, me));
}

export async function getForm(auth, id) {
  const form = await reportModel.findForm(auth.orgId, id);
  if (!form) throw new AppError(404, 'Report form not found');
  return form;
}

export async function createForm(auth, data) {
  checkFields(data.fields);
  const id = await reportModel.createForm(auth.orgId, { ...data, startsOn: data.startsOn || toDateString(), createdBy: auth.userId });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'report_form.created', details: data.title });
  // Tell the people it's for
  const { people } = await dueContext(auth.orgId, toDateString(), toDateString());
  const form = await reportModel.findForm(auth.orgId, id);
  const forThem = people.filter((p) => p.status === 'active' && p.user_id && formIsFor(form, p)).map((p) => p.user_id);
  await notify(auth.orgId, forThem, {
    type: 'report.form_created',
    title: `New ${form.frequency === 'weekly' ? 'weekly' : 'daily'} report: ${form.title}`,
    body: form.frequency === 'weekly' ? 'Fill it in once a week from Reports.' : 'Fill it in on each of your working days from Reports.',
    link: '/reports',
    actorUserId: auth.userId,
  });
  return form;
}

export async function updateForm(auth, id, data) {
  await getForm(auth, id);
  checkFields(data.fields);
  await reportModel.updateForm(auth.orgId, id, data);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'report_form.updated', details: data.title });
  return reportModel.findForm(auth.orgId, id);
}

// A form with reports in it is switched off instead (the reports stay in the folders)
export async function deleteForm(auth, id) {
  const form = await getForm(auth, id);
  const [used] = (await reportModel.listForms(auth.orgId)).filter((f) => f.id === form.id).map((f) => f.submissions);
  if (used > 0) {
    await reportModel.updateForm(auth.orgId, id, { ...form, departmentIds: form.department_ids, isActive: false });
    await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'report_form.paused', details: form.title });
    return { removed: false, paused: true, message: `“${form.title}” has ${used} report(s), so it was switched off instead. Its reports are kept.` };
  }
  await reportModel.deleteForm(auth.orgId, id);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'report_form.deleted', details: form.title });
  return { removed: true };
}

// ---------- My reports ----------
// What I owe today and over the last week (done / still to do), and what I've sent this month
export async function getMine(auth, month = toDateString().slice(0, 7)) {
  if (!auth.employee) return { due: [], submissions: [] };
  const today = toDateString();
  const from = addDays(today, -LATE_DAYS_ALLOWED);
  const [forms, ctx, done] = await Promise.all([
    reportModel.listForms(auth.orgId, { activeOnly: true }),
    dueContext(auth.orgId, from, today),
    reportModel.submittedKeys(auth.orgId, from, today),
  ]);
  const me = ctx.people.find((p) => p.id === auth.employee.id);
  const due = [];
  if (me) {
    for (const form of forms) {
      for (const date of daysBetween(from, today).reverse()) {
        if (!ctx.owes(form, me, date)) continue;
        const submitted = done.has(`${form.id}:${me.id}:${date}`);
        if (date === today || !submitted) due.push({ formId: form.id, title: form.title, date, submitted, late: date < today });
      }
    }
  }
  const monthStart = `${month}-01`;
  const monthEnd = addDays(addDays(monthStart, 32).slice(0, 8) + '01', -1);
  const submissions = await reportModel.search(auth.orgId, [auth.employee.id], { from: monthStart, to: monthEnd });
  return { today, due, submissions: submissions.map(summary) };
}

const summary = (s) => ({
  id: s.id,
  formId: s.form_id,
  formTitle: s.form_title,
  date: String(s.report_date).slice(0, 10),
  late: s.is_late,
  submittedAt: s.submitted_at,
  employeeId: s.employee_id,
  name: fullName(s),
  department: s.department_name,
});

// ---------- Sending a report ----------
async function cleanAnswers(auth, form, answers) {
  const clean = {};
  const errors = {};
  for (const f of form.fields) {
    let v = answers?.[f.id];
    if (typeof v === 'string') v = v.trim();
    const empty = v === undefined || v === null || v === '' || (f.type === 'file' && !v?.url) || (f.type === 'tasks' && (!Array.isArray(v) || !v.length));
    if (empty) {
      if (f.required) errors[f.id] = 'Please answer this';
      continue;
    }
    if (f.type === 'number') {
      if (Number.isNaN(Number(v))) errors[f.id] = 'Enter a number';
      else clean[f.id] = Number(v);
    } else if (f.type === 'yesno') {
      if (![true, false, 'yes', 'no'].includes(v)) errors[f.id] = 'Choose yes or no';
      else clean[f.id] = v === true || v === 'yes';
    } else if (f.type === 'choice') {
      if (!(f.options || []).includes(v)) errors[f.id] = 'Choose one of the options';
      else clean[f.id] = v;
    } else if (f.type === 'tasks') {
      // Workard tasks: only the person's own (on it, or set by them). Saved with the title
      // and status at the time, so the report still reads right if the task changes later.
      const ids = [...new Set(v.map((x) => Number(x?.id ?? x)).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 30);
      const mine = await reportModel.tasksForPerson(auth.orgId, auth.employee.id, auth.userId, ids);
      if (mine.length !== ids.length) errors[f.id] = 'Choose from your own tasks';
      else clean[f.id] = ids.map((id) => mine.find((t) => t.id === id)).map((t) => ({ id: t.id, title: t.title, status: t.status }));
    } else if (f.type === 'file') {
      if (typeof v.url !== 'string' || !/^(https:\/\/|data:)/.test(v.url)) errors[f.id] = 'Upload the file again';
      else clean[f.id] = { url: v.url, name: String(v.name || 'file').slice(0, 160), size: Number(v.size) || null };
    } else {
      clean[f.id] = String(v).slice(0, f.type === 'long' ? 5000 : 300);
    }
  }
  if (Object.keys(errors).length) throw new AppError(422, 'Please check the report', errors);
  return clean;
}

// Plain text of the answers (for search)
function answersText(form, answers) {
  return form.fields
    .map((f) => {
      const v = answers[f.id];
      if (v === undefined) return null;
      const text = f.type === 'yesno' ? (v ? 'Yes' : 'No') : f.type === 'file' ? v.name : f.type === 'tasks' ? v.map((t) => t.title).join('; ') : String(v);
      return `${f.label}: ${text}`;
    })
    .filter(Boolean)
    .join('\n');
}

export async function submit(auth, formId, { date, answers }) {
  if (!auth.employee) throw new AppError(403, 'Only staff send reports');
  const today = toDateString();
  const reportDate = date || today;
  const form = await getForm(auth, formId);
  if (!form.is_active) throw new AppError(409, 'This report form has been switched off');
  if (reportDate > today) throw new AppError(422, 'You can’t send a report for a future day', { date: 'Choose today or an earlier day' });
  if (reportDate < addDays(today, -LATE_DAYS_ALLOWED)) {
    throw new AppError(422, `Reports can be sent up to ${LATE_DAYS_ALLOWED} days late`, { date: `Within the last ${LATE_DAYS_ALLOWED} days` });
  }
  const ctx = await dueContext(auth.orgId, reportDate, reportDate);
  const me = ctx.people.find((p) => p.id === auth.employee.id);
  if (!me || !formIsFor(form, me)) throw new AppError(403, 'This report form isn’t for you');
  if (!ctx.owes(form, me, reportDate)) {
    throw new AppError(422, 'No report is due from you on that day (a day off, holiday or leave)', { date: 'Not one of your report days' });
  }
  const clean = await cleanAnswers(auth, form, answers);
  const saved = await reportModel.save(auth.orgId, {
    formId: form.id,
    employeeId: me.id,
    departmentId: me.department_id,
    reportDate,
    answers: clean,
    answersText: answersText(form, clean),
    isLate: reportDate < today,
    submittedBy: auth.userId,
    now: new Date(),
  });
  return reportModel.findSubmission(auth.orgId, saved.id);
}

// The tasks someone can link in a report (their own, open or recently finished)
export async function myTasks(auth) {
  if (!auth.employee) return [];
  return reportModel.tasksForPerson(auth.orgId, auth.employee.id, auth.userId);
}

// A file for a "file" question: stored first, then sent with the answers
export async function uploadAnswerFile(auth, file) {
  if (!auth.employee) throw new AppError(403, 'Only staff send reports');
  const stored = await storeFile(file, { orgId: auth.orgId, subfolder: 'reports', devMaxKb: 500 });
  return { url: stored.url, name: file.originalname, size: file.size };
}

// ---------- Reading ----------
export async function getSubmission(auth, id) {
  const s = await reportModel.findSubmission(auth.orgId, id);
  if (!s || !(await canRead(auth, s.employee_id))) throw new AppError(404, 'Report not found');
  const form = await reportModel.findForm(auth.orgId, s.form_id);
  return { ...s, name: fullName(s), date: String(s.report_date).slice(0, 10), fields: form.fields, canEdit: auth.employee?.id === s.employee_id };
}

// The folders: one month → departments → people → their reports, plus how many they missed.
// Only people whose reports you may read. Filters: form, department, person, words.
export async function archive(auth, { month = toDateString().slice(0, 7), formId, departmentId, employeeId, q } = {}) {
  const from = `${month}-01`;
  const monthEnd = addDays(addDays(from, 32).slice(0, 8) + '01', -1);
  const today = toDateString();
  const until = monthEnd < today ? monthEnd : addDays(today, -1); // "missed" only counts finished days

  const ctx = await dueContext(auth.orgId, from, monthEnd);
  const ids = new Set((await readableIds(auth, ctx.people)).map(Number));
  const [forms, submissions, done] = await Promise.all([
    reportModel.listForms(auth.orgId),
    reportModel.search(auth.orgId, [...ids], { from, to: monthEnd, formId, departmentId, employeeId, q }),
    reportModel.submittedKeys(auth.orgId, from, monthEnd),
  ]);
  const chosenForms = forms.filter((f) => !formId || f.id === Number(formId));

  // Missed = due on a finished day, not sent (not shown when searching by words)
  const missed = new Map();
  if (!q && until >= from) {
    for (const person of ctx.people.filter((p) => ids.has(p.id))) {
      let n = 0;
      for (const form of chosenForms.filter((f) => f.is_active)) {
        for (const date of daysBetween(from, until)) if (ctx.owes(form, person, date) && !done.has(`${form.id}:${person.id}:${date}`)) n += 1;
      }
      if (n) missed.set(person.id, n);
    }
  }

  // Group: department → person → reports
  const departments = new Map();
  const place = (deptId, deptName) => {
    const key = deptId || 0;
    if (!departments.has(key)) departments.set(key, { id: deptId || null, name: deptName || 'No department', people: new Map() });
    return departments.get(key);
  };
  for (const s of submissions) {
    const dept = place(s.department_id, s.department_name);
    if (!dept.people.has(s.employee_id)) dept.people.set(s.employee_id, { id: s.employee_id, name: fullName(s), jobTitle: s.job_title, photoUrl: s.photo_url, reports: [], missed: missed.get(s.employee_id) || 0 });
    dept.people.get(s.employee_id).reports.push(summary(s));
  }
  // People who sent nothing but missed some still show (so gaps are visible)
  for (const [personId, n] of missed) {
    const p = ctx.people.find((x) => x.id === personId);
    if ((departmentId && Number(p.department_id) !== Number(departmentId)) || (employeeId && Number(employeeId) !== p.id)) continue;
    const dept = place(p.department_id, p.department_name);
    if (!dept.people.has(p.id)) dept.people.set(p.id, { id: p.id, name: fullName(p), jobTitle: p.job_title, photoUrl: p.photo_url, reports: [], missed: n });
  }
  return {
    month,
    total: submissions.length,
    departments: [...departments.values()]
      .map((d) => ({ ...d, people: [...d.people.values()].sort((a, b) => a.name.localeCompare(b.name)) }))
      .sort((a, b) => (a.id === null) - (b.id === null) || a.name.localeCompare(b.name)),
    forms: forms.map((f) => ({ id: f.id, title: f.title, isActive: f.is_active })),
  };
}

// Who hasn't sent a report that was due on this day. Report-managers see the whole company
// (names only, never the contents); everyone else, the people below them.
export async function missing(auth, date = addDays(toDateString(), -1)) {
  const ctx = await dueContext(auth.orgId, date, date);
  const ids = new Set(canManage(auth) ? ctx.people.map((p) => p.id) : (await readableIds(auth, ctx.people)).map(Number));
  if (auth.employee && !canManage(auth)) ids.delete(auth.employee.id);
  const [forms, done] = await Promise.all([reportModel.listForms(auth.orgId, { activeOnly: true }), reportModel.submittedKeys(auth.orgId, date, date)]);
  const list = [];
  for (const form of forms) {
    for (const person of ctx.people.filter((p) => ids.has(p.id))) {
      if (ctx.owes(form, person, date) && !done.has(`${form.id}:${person.id}:${date}`)) {
        list.push({ formId: form.id, formTitle: form.title, employeeId: person.id, name: fullName(person), department: person.department_name });
      }
    }
  }
  return { date, missing: list };
}

// One form, one month, as a spreadsheet (CSV opens in Excel / Google Sheets)
export async function exportCsv(auth, { month, formId }) {
  const form = await getForm(auth, formId);
  const from = `${month}-01`;
  const to = addDays(addDays(from, 32).slice(0, 8) + '01', -1);
  const people = await employeeModel.directory(auth.orgId);
  const ids = await readableIds(auth, people);
  const rows = await reportModel.search(auth.orgId, ids, { from, to, formId: form.id });
  const cell = (v) => {
    const text = v === undefined || v === null ? '' : String(v);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const header = ['Date', 'Name', 'Department', 'Sent late', ...form.fields.map((f) => f.label)];
  const lines = rows
    .slice()
    .sort((a, b) => String(a.report_date).localeCompare(String(b.report_date)) || fullName(a).localeCompare(fullName(b)))
    .map((s) => [
      String(s.report_date).slice(0, 10),
      fullName(s),
      s.department_name || '',
      s.is_late ? 'Yes' : 'No',
      ...form.fields.map((f) => {
        const v = s.answers[f.id];
        if (v === undefined) return '';
        if (f.type === 'yesno') return v ? 'Yes' : 'No';
        if (f.type === 'file') return v.url?.startsWith('data:') ? v.name : v.url;
        if (f.type === 'tasks') return v.map((t) => t.title).join('; ');
        return v;
      }),
    ]);
  const csv = [header, ...lines].map((r) => r.map(cell).join(',')).join('\r\n');
  return { filename: `${form.title.replace(/[^\w -]/g, '').trim() || 'Reports'} - ${month}.csv`, csv: `﻿${csv}` };
}

// ---------- Morning reminders (daily jobs) ----------
// For yesterday: each person who owed a report and didn't send it gets a reminder (they can
// still send it, marked late), and the people directly above them get one line per team.
export async function remindMissed(date) {
  let reminded = 0;
  for (const org of await reportModel.organizationsWithForms()) {
    const sub = describeSubscription(org.plan ? { plan: org.plan, status: org.status, current_period_end: org.current_period_end, is_legacy: org.is_legacy, created_at: org.created_at } : null);
    if (!sub.usable || !sub.features.includes('reports')) continue;
    const orgId = org.organization_id;
    const ctx = await dueContext(orgId, date, date);
    const [forms, done] = await Promise.all([reportModel.listForms(orgId, { activeOnly: true }), reportModel.submittedKeys(orgId, date, date)]);
    const missedBy = new Map(); // employeeId → [form titles]
    for (const form of forms) {
      for (const person of ctx.people) {
        if (ctx.owes(form, person, date) && !done.has(`${form.id}:${person.id}:${date}`)) {
          missedBy.set(person.id, [...(missedBy.get(person.id) || []), form.title]);
        }
      }
    }
    const dayName = parseDate(date).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' });
    const perBoss = new Map(); // boss employeeId → count
    for (const [employeeId, titles] of missedBy) {
      await notifyEmployees(orgId, [employeeId], {
        type: 'report.missed',
        title: `You didn’t send ${titles.length > 1 ? `${titles.length} reports` : `your ${titles[0]}`} for ${dayName}`,
        body: `You can still send it from Reports (it will show as late).`,
        link: '/reports',
      });
      reminded += 1;
      const person = ctx.people.find((p) => p.id === employeeId);
      const [direct] = await directBosses(orgId, person);
      for (const boss of [direct].filter(Boolean)) perBoss.set(boss, (perBoss.get(boss) || 0) + 1);
    }
    for (const [bossId, count] of perBoss) {
      await notifyEmployees(orgId, [bossId], {
        type: 'report.team_missed',
        title: `${count} of your team didn’t send their report for ${dayName}`,
        link: `/reports?tab=team&date=${date}`,
      });
    }
  }
  return reminded;
}

// The person's line manager, or (if none) their team supervisor
async function directBosses(orgId, person) {
  const [row] = await employeeModel.lineOf(orgId, person.id);
  return row ? [row.manager_id || row.supervisor_employee_id].filter((id) => id && id !== person.id) : [];
}

export const _test = { isDueOn, formIsFor, daysBetween, DAY_MS };
