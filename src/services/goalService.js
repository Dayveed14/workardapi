import * as goalModel from '../models/goalModel.js';
import * as reviewModel from '../models/reviewModel.js';
import * as employeeModel from '../models/employeeModel.js';
import * as departmentModel from '../models/departmentModel.js';
import * as auditModel from '../models/auditModel.js';
import * as approvalService from './approvalService.js';
import { notify, notifyEmployees } from './notificationService.js';
import { withTransaction } from '../config/db.js';
import { suggestionsFor, GENERAL_KPIS, SCORE_BANDS, DEFAULT_KPI_WEIGHT } from '../config/goalRules.js';
import { periodRange, countWorkingDays, toDateString } from '../utils/dates.js';
import AppError from '../utils/AppError.js';

// ============================================================
// GOALS & KPIs
//
//   HR (reviews.setup) sets each department's KPIs for the year: a yearly target and a
//   weight (how much it counts). Company-wide KPIs apply to everyone.
//
//   The yearly target is split into the review periods (12 months or 4 quarters, from
//   Settings → Reviews):
//     total KPIs (sales, customers won …) → yearly target ÷ periods
//     rate KPIs  (95% on time, 2 days to resolve …) → the same target every period
//   Someone who joins mid-year: no target before they start, and a share of the first
//   period for the working days they were here ("pro-rata").
//
//   A line manager can give one of their people their own target (instead of the
//   department's); HR approves it (approvalService, kind "target").
//
//   Reviews copy each KPI's target for the period and rate what was achieved (see
//   reviewService): results are 70% of the score, behaviours 30%.
// ============================================================

const canSetup = (auth) => Boolean(auth.permissions['reviews.setup']);
const isHr = (auth) => Boolean(auth.permissions['people.hr']) || Boolean(auth.role?.isOwner);
const round = (n) => Math.round(n * 100) / 100;

// ---------- Periods ----------
export function periodsOf(year, frequency) {
  return frequency === 'quarterly'
    ? [1, 2, 3, 4].map((q) => `${year}-Q${q}`)
    : Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
}

// One KPI's target for each period of the year, for someone who started on `startDate`
export function splitTarget({ kind, yearlyTarget, year, frequency, startDate }) {
  const periods = periodsOf(year, frequency);
  const base = kind === 'rate' ? Number(yearlyTarget) : Number(yearlyTarget) / periods.length;
  const start = startDate ? String(startDate).slice(0, 10) : null;
  return periods
    .map((period) => {
      const { from, to } = periodRange(period);
      if (start && start > to) return null; // before they joined
      let share = 1;
      if (kind !== 'rate' && start && start > from) {
        const all = countWorkingDays(from, to);
        share = all ? countWorkingDays(start, to) / all : 1;
      }
      // A whole-number yearly target (₦, customers, orders…) gives whole-number period targets
      const target = Number.isInteger(Number(yearlyTarget)) ? Math.round(base * share) : round(base * share);
      return { period, from, to, target, partial: share < 1 };
    })
    .filter(Boolean);
}

async function frequencyOf(orgId) {
  await reviewModel.ensureDefaults(orgId);
  const settings = await reviewModel.getSettings(orgId);
  return { frequency: settings.frequency, kpiWeight: settings.kpi_weight ?? DEFAULT_KPI_WEIGHT };
}

// ---------- One person's goals for the year ----------
// kpis: each with their yearly target (their own or the department's), the share for the
// time they're here, the target for each period, and results so far.
export async function goalsFor(orgId, employee, year) {
  const { frequency } = await frequencyOf(orgId);
  const [kpis, own, results] = await Promise.all([
    goalModel.kpisFor(orgId, year, employee.department_id),
    goalModel.targetsFor(orgId, employee.id, year),
    goalModel.resultsFor(employee.id, year),
  ]);
  const ownByKpi = new Map(own.map((t) => [Number(t.kpi_id), t]));
  const startDate = employee.start_date && String(employee.start_date).slice(0, 4) === String(year) ? employee.start_date : null;
  const totalWeight = kpis.reduce((s, k) => s + k.weight, 0) || 1;

  return {
    year,
    frequency,
    startDate: startDate ? String(startDate).slice(0, 10) : null,
    kpis: kpis.map((k) => {
      const mine = ownByKpi.get(Number(k.id));
      const yearly = mine?.yearly_target !== null && mine?.yearly_target !== undefined ? Number(mine.yearly_target) : Number(k.yearly_target);
      const periods = splitTarget({ kind: k.kind, yearlyTarget: yearly, year, frequency, startDate });
      const byPeriod = new Map(results.filter((r) => Number(r.kpi_id) === Number(k.id)).map((r) => [r.period, r]));
      return {
        id: k.id,
        name: k.name,
        description: k.description,
        unit: k.unit,
        direction: k.direction,
        kind: k.kind,
        weight: k.weight,
        share: Math.round((k.weight / totalWeight) * 100), // % of their results score
        department: k.department_name || 'Everyone',
        departmentTarget: Number(k.yearly_target),
        yearlyTarget: yearly,
        ownTarget: Boolean(mine && mine.yearly_target !== null),
        // For the time they're here: totals add up their periods; rates stay the same
        yourTarget: k.kind === 'rate' ? yearly : round(periods.reduce((s, p) => s + p.target, 0)),
        proRata: periods.some((p) => p.partial) || periods.length < periodsOf(year, frequency).length,
        pending: mine?.proposed_target !== null && mine?.proposed_target !== undefined
          ? { targetId: mine.id, target: Number(mine.proposed_target), note: mine.proposed_note, by: mine.proposed_by_name }
          : null,
        periods: periods.map((p) => {
          const r = byPeriod.get(p.period);
          return {
            period: p.period,
            target: p.target,
            partial: p.partial,
            actual: r?.actual === null || r?.actual === undefined ? null : Number(r.actual),
            achievement: r?.achievement === null || r?.achievement === undefined ? null : Number(r.achievement),
            score: r?.score === null || r?.score === undefined ? null : Number(r.score),
          };
        }),
      };
    }),
  };
}

// The targets a review for this period starts with (copied into the review)
export async function reviewTargets(orgId, employee, period) {
  const year = Number(period.slice(0, 4));
  const goals = await goalsFor(orgId, employee, year);
  let order = 0;
  return goals.kpis
    .map((k) => {
      const p = k.periods.find((x) => x.period === period);
      if (!p) return null;
      order += 1;
      return { kpiId: k.id, name: k.name, unit: k.unit, direction: k.direction, target: p.target, weight: k.weight, sortOrder: order };
    })
    .filter(Boolean);
}

// ---------- Screens ----------
// My goals for the year (everyone)
export async function myGoals(auth, year) {
  if (!auth.employee) throw new AppError(400, 'Your account is not linked to an employee profile');
  const employee = await employeeModel.findById(auth.orgId, auth.employee.id);
  return { ...(await goalsFor(auth.orgId, employee, year)), bands: SCORE_BANDS };
}

// The people whose goals I look after: my direct reports. HR sees everyone.
export async function teamGoals(auth, year) {
  const [chart, up] = await Promise.all([employeeModel.chart(auth.orgId), employeeModel.managerMap(auth.orgId)]);
  const me = auth.employee?.id ?? -1;
  const everyone = isHr(auth) || canSetup(auth);
  const people = chart.filter((e) => Number(e.id) !== me && (everyone ? true : up.get(Number(e.id)) === Number(me)));
  const result = [];
  for (const p of people) {
    const employee = await employeeModel.findById(auth.orgId, p.id);
    const goals = await goalsFor(auth.orgId, employee, year);
    result.push({
      id: p.id,
      name: `${p.first_name} ${p.last_name}`,
      jobTitle: p.job_title,
      photoUrl: p.photo_url,
      department: p.department_name,
      directReport: up.get(Number(p.id)) === Number(me),
      kpis: goals.kpis,
    });
  }
  return { year, frequency: (await frequencyOf(auth.orgId)).frequency, canApprove: isHr(auth), people: result };
}

// HR's setup screen: each department's KPIs, with suggestions
export async function getKpis(auth, year) {
  if (!canSetup(auth) && !isHr(auth)) throw new AppError(403, 'Only HR sets KPIs');
  const [kpis, departments, settings] = await Promise.all([goalModel.listKpis(auth.orgId, year), departmentModel.listByOrg(auth.orgId), frequencyOf(auth.orgId)]);
  const shape = (k) => ({ ...k, yearly_target: Number(k.yearly_target) });
  const companyWide = kpis.filter((k) => !k.department_id).map(shape);
  const companyWeight = companyWide.reduce((s, k) => s + k.weight, 0);
  return {
    year,
    frequency: settings.frequency,
    kpiWeight: settings.kpiWeight,
    canEdit: canSetup(auth),
    companyWide: { kpis: companyWide, suggestions: GENERAL_KPIS },
    departments: departments.map((d) => {
      const own = kpis.filter((k) => Number(k.department_id) === Number(d.id)).map(shape);
      return {
        id: d.id,
        name: d.name,
        headName: d.head_name,
        people: Number(d.employee_count),
        kpis: own,
        // What someone in this department is scored on (theirs + company-wide)
        weightTotal: own.reduce((s, k) => s + k.weight, 0) + companyWeight,
        suggestions: suggestionsFor(d.name).filter((s) => !own.some((k) => k.name.toLowerCase() === s.name.toLowerCase())),
      };
    }),
  };
}

function requireSetup(auth) {
  if (!canSetup(auth)) throw new AppError(403, 'Only HR sets KPIs');
}

async function checkDepartment(orgId, departmentId) {
  if (departmentId && !(await departmentModel.findById(orgId, departmentId))) {
    throw new AppError(422, 'Choose a valid department', { departmentId: 'Choose a department' });
  }
}

export async function createKpi(auth, data) {
  requireSetup(auth);
  await checkDepartment(auth.orgId, data.departmentId);
  const id = await goalModel.createKpi(auth.orgId, data, auth.userId);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'kpi.created', details: `${data.year}: ${data.name}` });
  return goalModel.findKpi(auth.orgId, id);
}

export async function updateKpi(auth, id, data) {
  requireSetup(auth);
  const kpi = await goalModel.findKpi(auth.orgId, id);
  if (!kpi) throw new AppError(404, 'KPI not found');
  await checkDepartment(auth.orgId, data.departmentId);
  await goalModel.updateKpi(auth.orgId, id, data);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'kpi.updated', details: `${kpi.year}: ${data.name}` });
  return goalModel.findKpi(auth.orgId, id);
}

// Reviews already started keep their own copy of the KPI
export async function deleteKpi(auth, id) {
  requireSetup(auth);
  const kpi = await goalModel.findKpi(auth.orgId, id);
  if (!kpi) throw new AppError(404, 'KPI not found');
  await goalModel.removeKpi(auth.orgId, id);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'kpi.deleted', details: `${kpi.year}: ${kpi.name}` });
  return { deleted: true };
}

// ---------- One person's own target ----------
// Their line manager proposes it → HR approves. HR (or the owner) can set it straight away.
// target null = back to the department's target.
export async function setTarget(auth, { employeeId, kpiId, yearlyTarget, note }) {
  const kpi = await goalModel.findKpi(auth.orgId, kpiId);
  if (!kpi) throw new AppError(404, 'KPI not found');
  const employee = await employeeModel.findById(auth.orgId, employeeId);
  if (!employee || employee.status !== 'active') throw new AppError(404, 'Employee not found');
  if (kpi.department_id && Number(kpi.department_id) !== Number(employee.department_id)) throw new AppError(422, 'This KPI is for another department');
  if (Number(employee.id) === Number(auth.employee?.id)) throw new AppError(403, 'You can’t set your own target');

  const name = `${employee.first_name} ${employee.last_name}`;
  const what = `${kpi.name}: ${yearlyTarget === null ? 'back to the department target' : `${yearlyTarget.toLocaleString('en-NG')}${kpi.unit && kpi.unit !== '₦' ? ` ${kpi.unit}` : ''}`} for ${kpi.year}`;

  // HR / owner: applies now
  if (isHr(auth)) {
    const id = await goalModel.setApproved(auth.orgId, { kpiId, employeeId, target: yearlyTarget, userId: auth.userId });
    await approvalService.cancel(auth.orgId, 'target', id); // a proposal it replaces
    await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'target.set', entityType: 'employee', entityId: employee.id, details: what });
    await notifyEmployees(auth.orgId, [employee.id], { type: 'target.set', title: `Your target was updated: ${what}`, link: '/goals', actorUserId: auth.userId });
    return goalsFor(auth.orgId, employee, kpi.year);
  }

  // Their line manager: proposes, HR approves
  const manager = await employeeModel.lineManagerOf(auth.orgId, employee.id);
  if (!manager || Number(manager.id) !== Number(auth.employee?.id)) throw new AppError(403, 'Only their line manager (or HR) can set their target');
  const id = await goalModel.propose(auth.orgId, { kpiId, employeeId, target: yearlyTarget, note, userId: auth.userId });
  await approvalService.cancel(auth.orgId, 'target', id); // an older proposal it replaces
  await approvalService.open(auth.orgId, {
    kind: 'target',
    entityId: id,
    subjectEmployeeId: employee.id,
    requestedBy: auth.userId,
    title: `${name}: ${what} (from ${auth.userName})${note ? ` · ${note}` : ''}`,
    link: '/approvals',
  });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'target.proposed', entityType: 'employee', entityId: employee.id, details: what });
  return goalsFor(auth.orgId, employee, kpi.year);
}

// HR approves or turns down a line manager's proposed target
export async function decideTarget(auth, id, { decision, note }) {
  const target = await goalModel.findTarget(auth.orgId, id);
  if (!target || target.proposed_target === null) throw new AppError(409, 'This has already been decided');
  await approvalService.assertCanAct(auth, 'target', id);
  await withTransaction(async (db) => {
    const locked = await goalModel.lockTarget(auth.orgId, id, db);
    if (locked.proposed_target === null) throw new AppError(409, 'This has already been decided');
    if (!(await approvalService.close(auth, 'target', id, decision, note || null, db))) throw new AppError(409, 'This has already been decided');
    if (decision === 'approved') {
      await goalModel.setApproved(auth.orgId, { kpiId: locked.kpi_id, employeeId: locked.employee_id, target: locked.proposed_target, userId: auth.userId }, db);
    } else {
      await goalModel.clearProposal(auth.orgId, id, db);
    }
  });
  const name = `${target.first_name} ${target.last_name}`;
  const value = `${Number(target.proposed_target).toLocaleString('en-NG')}${target.unit && target.unit !== '₦' ? ` ${target.unit}` : ''}`;
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: `target.${decision}`, entityType: 'employee', entityId: target.employee_id, details: `${target.kpi_name}: ${value}` });
  if (target.proposed_by) {
    await notify(auth.orgId, [target.proposed_by], {
      type: `target.${decision}`,
      title: `${name}’s target for ${target.kpi_name} (${value}) was ${decision === 'approved' ? 'approved' : 'not approved'} by HR`,
      body: note || null,
      link: '/goals?tab=team',
      actorUserId: auth.userId,
    });
  }
  if (decision === 'approved') {
    await notifyEmployees(auth.orgId, [target.employee_id], { type: 'target.set', title: `Your target for ${target.kpi_name} is now ${value} for ${target.year}`, link: '/goals', actorUserId: auth.userId });
  }
  return { decided: true };
}

approvalService.register('target', (auth, id, decision) => decideTarget(auth, id, decision));

export const currentYear = () => Number(toDateString().slice(0, 4));
