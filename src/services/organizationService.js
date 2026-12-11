import { DEFAULT_ROLES, DEFAULT_LEAVE_TYPES, DEFAULT_FINANCE_CATEGORIES } from '../config/permissions.js';
import * as reviewModel from '../models/reviewModel.js';
import * as onboardingModel from '../models/onboardingModel.js';
import * as invoiceModel from '../models/invoiceModel.js';
import * as financeModel from '../models/financeModel.js';
import * as organizationModel from '../models/organizationModel.js';
import * as roleModel from '../models/roleModel.js';
import * as branchModel from '../models/branchModel.js';
import * as departmentModel from '../models/departmentModel.js';
import * as teamModel from '../models/teamModel.js';
import * as leaveModel from '../models/leaveModel.js';
import * as employeeModel from '../models/employeeModel.js';
import * as auditModel from '../models/auditModel.js';
import AppError from '../utils/AppError.js';
import * as holidayModel from '../models/holidayModel.js';
import { withTransaction } from '../config/db.js';
import { parseDate, toDateString } from '../utils/dates.js';
import { notify } from './notificationService.js';
import * as membershipModel from '../models/membershipModel.js';
import { checkCanAddBranch } from './planLimitService.js';

// Called once when a company signs up: default roles, leave types and a first branch.
export async function seedOrganization(orgId, db) {
  let ownerRoleId;
  for (const role of DEFAULT_ROLES) {
    const id = await roleModel.create(
      orgId,
      { name: role.name, description: role.description, permissions: role.permissions, isSystem: true, isOwner: !!role.isOwner },
      db
    );
    if (role.isOwner) ownerRoleId = id;
  }
  for (const type of DEFAULT_LEAVE_TYPES) {
    await leaveModel.createType(orgId, type, db);
  }
  // Phase 2: invoice numbering/settings + income & expense categories
  await invoiceModel.createSettings(orgId, db);
  for (const [type, names] of Object.entries(DEFAULT_FINANCE_CATEGORIES)) {
    for (const name of names) await financeModel.createCategory(orgId, { type, name }, db);
  }
  // Phase 3B: review settings + default review criteria
  await reviewModel.ensureDefaults(orgId, db);
  await onboardingModel.ensureDefaults(orgId, db); // two starter onboarding checklists
  const branchId = await branchModel.create(orgId, { name: 'Head Office', clockInPolicy: 'none' }, db);
  return { ownerRoleId, branchId };
}

export async function getOrganization(orgId) {
  return organizationModel.findById(orgId);
}

export async function updateOrganization(auth, data) {
  await organizationModel.update(auth.orgId, data);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'organization.updated', details: data.name });
  return organizationModel.findById(auth.orgId);
}

// Everything forms need for dropdowns, in one call
export async function getStructure(orgId) {
  const [branches, departments, teams, leaveTypes, employees, roles] = await Promise.all([
    branchModel.listByOrg(orgId),
    departmentModel.listByOrg(orgId),
    teamModel.listByOrg(orgId),
    leaveModel.listTypes(orgId),
    employeeModel.listOptions(orgId),
    roleModel.listByOrg(orgId),
  ]);
  return {
    branches,
    departments,
    teams,
    leaveTypes,
    employees,
    roles: roles.map(({ id, name, isOwner }) => ({ id, name, isOwner })),
  };
}

// ---------- Branches ----------
export async function createBranch(auth, data) {
  await checkCanAddBranch(auth); // plan limit
  const id = await branchModel.create(auth.orgId, data);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'branch.created', entityType: 'branch', entityId: id, details: data.name });
  return branchModel.findById(auth.orgId, id);
}

export async function updateBranch(auth, id, data) {
  if (!(await branchModel.findById(auth.orgId, id))) throw new AppError(404, 'Branch not found');
  await branchModel.update(auth.orgId, id, data);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'branch.updated', entityType: 'branch', entityId: id, details: data.name });
  return branchModel.findById(auth.orgId, id);
}

export async function deleteBranch(auth, id) {
  const branches = await branchModel.listByOrg(auth.orgId);
  const branch = branches.find((b) => b.id === Number(id));
  if (!branch) throw new AppError(404, 'Branch not found');
  if (Number(branch.employee_count) > 0) throw new AppError(409, 'Move the employees in this branch first');
  if (branches.length === 1) throw new AppError(409, 'An organisation needs at least one branch');
  await branchModel.remove(auth.orgId, id);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'branch.deleted', entityType: 'branch', entityId: id, details: branch.name });
}

// ---------- Departments ----------
async function checkHead(orgId, headEmployeeId) {
  if (!headEmployeeId) return;
  const head = await employeeModel.findById(orgId, headEmployeeId);
  if (!head || head.status !== 'active') throw new AppError(422, 'Head of department not found', { headEmployeeId: 'Choose someone who works here' });
}

export async function createDepartment(auth, data) {
  await checkHead(auth.orgId, data.headEmployeeId);
  const id = await departmentModel.create(auth.orgId, data);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'department.created', entityType: 'department', entityId: id, details: data.name });
  return departmentModel.findById(auth.orgId, id);
}

export async function updateDepartment(auth, id, data) {
  if (!(await departmentModel.findById(auth.orgId, id))) throw new AppError(404, 'Department not found');
  await checkHead(auth.orgId, data.headEmployeeId);
  await departmentModel.update(auth.orgId, id, data);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'department.updated', entityType: 'department', entityId: id, details: data.name });
  return departmentModel.findById(auth.orgId, id);
}

export async function deleteDepartment(auth, id) {
  if (!(await departmentModel.findById(auth.orgId, id))) throw new AppError(404, 'Department not found');
  await departmentModel.remove(auth.orgId, id); // employees keep working; their department is cleared
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'department.deleted', entityType: 'department', entityId: id });
}

// ---------- Teams ----------
async function checkTeamRefs(orgId, { departmentId, supervisorEmployeeId }) {
  if (departmentId && !(await departmentModel.findById(orgId, departmentId))) {
    throw new AppError(422, 'Department not found', { departmentId: 'Choose a valid department' });
  }
  if (supervisorEmployeeId && !(await employeeModel.findById(orgId, supervisorEmployeeId))) {
    throw new AppError(422, 'Supervisor not found', { supervisorEmployeeId: 'Choose a valid employee' });
  }
}

export async function createTeam(auth, data) {
  await checkTeamRefs(auth.orgId, data);
  const id = await teamModel.create(auth.orgId, data);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'team.created', entityType: 'team', entityId: id, details: data.name });
  return teamModel.findById(auth.orgId, id);
}

export async function updateTeam(auth, id, data) {
  if (!(await teamModel.findById(auth.orgId, id))) throw new AppError(404, 'Team not found');
  await checkTeamRefs(auth.orgId, data);
  await teamModel.update(auth.orgId, id, data);
  return teamModel.findById(auth.orgId, id);
}

export async function deleteTeam(auth, id) {
  if (!(await teamModel.findById(auth.orgId, id))) throw new AppError(404, 'Team not found');
  await teamModel.remove(auth.orgId, id);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'team.deleted', entityType: 'team', entityId: id });
}

// ---------- Leave types ----------
export async function createLeaveType(auth, data) {
  const id = await leaveModel.createType(auth.orgId, data);
  return leaveModel.findTypeById(auth.orgId, id);
}

export async function updateLeaveType(auth, id, data) {
  if (!(await leaveModel.findTypeById(auth.orgId, id))) throw new AppError(404, 'Leave type not found');
  await leaveModel.updateType(auth.orgId, id, data);
  return leaveModel.findTypeById(auth.orgId, id);
}

export async function listAuditLogs(orgId, query) {
  return auditModel.list(orgId, query);
}

// ---------- Public holidays (not counted as absent on attendance) ----------
// Nigeria's fixed-date public holidays. Easter, Eid and Maulud move every year  
// add those yourself once the government announces them.
const FIXED_NG_HOLIDAYS = [
  ['01-01', "New Year's Day"],
  ['05-01', "Workers' Day"],
  ['06-12', 'Democracy Day'],
  ['10-01', 'Independence Day'],
  ['12-25', 'Christmas Day'],
  ['12-26', 'Boxing Day'],
];

export async function listHolidays(orgId, year) {
  return holidayModel.listForYear(orgId, year);
}

// One day or several (e.g. "Christmas break", 24 Dec – 2 Jan). Every day in between is a
// holiday: nobody is marked absent, and the days aren't taken from anyone's leave.
// Everyone is told in the bell; a reminder goes out the day before (schedulerService).
const MAX_HOLIDAY_DAYS = 31;

export async function addHoliday(auth, { startDate, endDate, name }) {
  const dates = [];
  for (let d = parseDate(startDate); toDateString(d) <= endDate; d.setDate(d.getDate() + 1)) dates.push(toDateString(d));
  if (dates.length > MAX_HOLIDAY_DAYS) {
    throw new AppError(422, `A holiday can be at most ${MAX_HOLIDAY_DAYS} days`, { endDate: `At most ${MAX_HOLIDAY_DAYS} days` });
  }
  const id = await withTransaction(async (db) => {
    const taken = await holidayModel.takenDates(auth.orgId, dates, db);
    if (taken.length) {
      const which = taken.map((d) => formatShortDate(d)).join(', ');
      throw new AppError(409, `Already a holiday: ${which}`, { startDate: `Already a holiday: ${which}` });
    }
    return holidayModel.addDays(auth.orgId, { dates, name }, db);
  });
  const when = describeHolidayDates(startDate, endDate);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'holiday.added', details: `${name} (${when})` });
  await tellEveryone(auth.orgId, {
    type: 'holiday.added',
    title: `Holiday: ${name}`,
    body: `${when}${dates.length > 1 ? ` · ${dates.length} days` : ''}. Enjoy the break!`,
    link: '/dashboard',
    actorUserId: auth.userId,
  });
  return { id, holidays: await holidayModel.listForYear(auth.orgId, Number(startDate.slice(0, 4))) };
}

// "Thu 24 Dec" or "Thu 24 Dec – Sat 2 Jan"
export function describeHolidayDates(start, end) {
  return start === end ? formatShortDate(start) : `${formatShortDate(start)} – ${formatShortDate(end)}`;
}
function formatShortDate(date) {
  return parseDate(String(date).slice(0, 10)).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

// Bell for everyone in the company
export async function tellEveryone(orgId, note) {
  const userIds = await membershipModel.activeUserIds(orgId);
  await notify(orgId, userIds, note);
}

export async function addNationalHolidays(auth, year) {
  let added = 0;
  for (const [day, name] of FIXED_NG_HOLIDAYS) {
    if (await holidayModel.add(auth.orgId, { date: `${year}-${day}`, name })) added += 1;
  }
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'holiday.added', details: `${added} national holidays for ${year}` });
  if (added) {
    await tellEveryone(auth.orgId, {
      type: 'holiday.added',
      title: `${added} public holiday${added === 1 ? '' : 's'} added for ${year}`,
      body: 'See them in Settings → Holidays. You’ll get a reminder the day before each one.',
      link: '/dashboard',
      actorUserId: auth.userId,
    });
  }
  return { added, holidays: await holidayModel.listForYear(auth.orgId, year) };
}

export async function removeHoliday(auth, id) {
  const holiday = await holidayModel.findGroup(auth.orgId, id);
  if (!holiday) throw new AppError(404, 'Holiday not found');
  await holidayModel.remove(auth.orgId, id); // all its days
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'holiday.removed', details: `${holiday.name} (${describeHolidayDates(holiday.start_date, holiday.end_date)})` });
}

// Day-before reminders, from the daily jobs. Each holiday is reminded once (claimReminder).
export async function remindHolidaysStarting(tomorrow) {
  let sent = 0;
  for (const h of await holidayModel.startingOn(tomorrow)) {
    if (!(await holidayModel.claimReminder(h.id))) continue;
    await tellEveryone(h.organization_id, {
      type: 'holiday.reminder',
      title: `Tomorrow: ${h.name}`,
      body: `${describeHolidayDates(h.start_date, h.end_date)}${h.days > 1 ? ` · ${h.days} days` : ''}. No need to clock in.`,
      link: '/dashboard',
    });
    sent += 1;
  }
  return sent;
}

// Dashboard card: a holiday today, and the next ones within 60 days
export async function holidaySummary(orgId, today = toDateString()) {
  const list = await holidayModel.upcoming(orgId, today, 60);
  const daysUntil = (d) => Math.round((parseDate(String(d).slice(0, 10)) - parseDate(today)) / 86400000);
  const shaped = list.map((h) => ({
    id: h.id,
    name: h.name,
    startDate: h.start_date,
    endDate: h.end_date,
    days: h.days,
    when: describeHolidayDates(h.start_date, h.end_date),
    inDays: Math.max(0, daysUntil(h.start_date)),
  }));
  return {
    today: shaped.find((h) => h.startDate <= today && h.endDate >= today) || null,
    upcoming: shaped.filter((h) => h.startDate > today),
  };
}
