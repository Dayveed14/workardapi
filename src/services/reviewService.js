import * as reviewModel from '../models/reviewModel.js';
import * as employeeModel from '../models/employeeModel.js';
import * as attendanceModel from '../models/attendanceModel.js';
import * as leaveModel from '../models/leaveModel.js';
import * as taskModel from '../models/taskModel.js';
import * as organizationModel from '../models/organizationModel.js';
import * as auditModel from '../models/auditModel.js';
import { withTransaction } from '../config/db.js';
import { sendEmail, reviewEmail } from './emailService.js';
import { notifyEmployees } from './notificationService.js';
import { managedCondition } from '../utils/scope.js';
import { toDateString, countWorkingDays, periodRange, periodFor } from '../utils/dates.js';
import { env } from '../config/env.js';
import { isOwnerEmployee } from './authorityService.js';
import * as goalModel from '../models/goalModel.js';
import { reviewTargets } from './goalService.js';
import * as approvalService from './approvalService.js';
import { achievementFor, scoreFor, DEFAULT_KPI_WEIGHT } from '../config/goalRules.js';
import AppError from '../utils/AppError.js';

// ============================================================
// PERFORMANCE REVIEWS
//
//   self_review ──► manager_review ──► hr_signoff ──► acknowledgement ──► completed
//   (employee enters  (line manager      (HR signs it   (employee reads it,
//    their results &   confirms results,  off, or sends  adds a comment,
//    rates behaviours, rates behaviours,  it back)       confirms)
//    optional)         writes summary)
//
// The score (out of 5):
//   results    each KPI's target for the period (goalService) vs what was achieved
//              → % of target → 1–5 (config/goalRules.js) → weighted by the KPI weights
//   behaviours the 1–5 ratings on the review criteria, weighted
//   overall  = results × kpi_weight% (default 70) + behaviours × the rest (30)
//   (nobody has KPIs yet → behaviours only)
//
// Who does what:
//   rates it    the employee's line manager (approvalService "review_rating": reminders
//               after 24 hours, moves up the line after 3 days). Owners can step in.
//   signs off   HR (people.hr; "review_signoff"). Nobody in HR → the owner.
//   starts it   HR (reviews.setup) for anyone; managers (reviews.manage / their own people)
//   Nobody rates or signs off their OWN review.
//
// The employee never sees the manager's ratings before HR signs off,
// and the manager never sees the self-assessment before the employee submits it.
// ============================================================

const me = (auth) => auth.employee?.id ?? -1;

// Has anyone filled the review in? (a cancelled one counts as empty   it's already void)
const hasWork = (review) => review.status !== 'cancelled' && Boolean(review.self_submitted_at || review.manager_submitted_at);
const canSetup = (auth) => Boolean(auth.permissions['reviews.setup']);

const isHr = (auth) => Boolean(auth.permissions['people.hr']);

// Your own, anyone your reviews.view / reviews.manage scope covers, everyone below you in the
// reporting line, and (for HR, who sign them off) everyone
async function visibleCondition(auth) {
  if (isHr(auth) || auth.role?.isOwner) return { sql: '1 = 1', params: [] };
  const viewer = managedCondition(auth.permissions['reviews.view'], auth.employee);
  const manager = managedCondition(auth.permissions['reviews.manage'], auth.employee);
  const below = auth.employee ? [...(await employeeModel.reportsUnder(auth.orgId, auth.employee.id))] : [];
  return {
    sql: `(e.id = ? OR ${viewer.sql} OR ${manager.sql}${below.length ? ' OR e.id IN (?)' : ''})`,
    params: [me(auth), ...viewer.params, ...manager.params, ...(below.length ? [below] : [])],
  };
}

// May start / cancel / skip the self-assessment of this person's review:
// their line manager, someone whose reviews.manage scope covers them, or HR (reviews.setup)
async function canManageEmployee(auth, employeeId) {
  if (Number(employeeId) === me(auth)) return false;
  // Owners report to nobody: only another owner can review an owner
  if (!auth.role?.isOwner && (await isOwnerEmployee(auth.orgId, employeeId))) return false;
  if (canSetup(auth)) return true;
  if (auth.employee && (await employeeModel.lineManagerOf(auth.orgId, employeeId))?.id === auth.employee.id) return true;
  const condition = managedCondition(auth.permissions['reviews.manage'], auth.employee);
  return Boolean(await employeeModel.findInScope(auth.orgId, employeeId, condition));
}

// The one rating it now (the line manager, or whoever it moved up to, or an owner)
async function isRater(auth, review) {
  if (review.status !== 'manager_review') return false;
  return approvalService.canAct(auth, await approvalService.pendingFor(auth.orgId, 'review_rating', review.id));
}

async function isSigner(auth, review) {
  if (review.status !== 'hr_signoff') return false;
  return approvalService.canAct(auth, await approvalService.pendingFor(auth.orgId, 'review_signoff', review.id));
}

// The line manager now needs to rate it
async function openRating(orgId, review, requestedBy) {
  await approvalService.open(orgId, {
    kind: 'review_rating',
    entityId: review.id,
    subjectEmployeeId: review.employee_id,
    requestedBy,
    title: `Rate ${review.first_name ? `${review.first_name} ${review.last_name}’s` : 'a'} ${review.period} performance review`,
    link: `/reviews/${review.id}`,
  });
}

async function getVisibleReview(auth, id) {
  const review = await reviewModel.findVisible(auth.orgId, id, await visibleCondition(auth));
  if (!review) throw new AppError(404, 'Review not found');
  return review;
}

// Results score: each KPI's 1–5 score, weighted. null if there are no KPIs.
function kpiScore(kpis) {
  const rated = kpis.filter((k) => k.score !== null && k.score !== undefined);
  const totalWeight = rated.reduce((s, k) => s + k.weight, 0);
  if (!totalWeight) return null;
  return Math.round((rated.reduce((s, k) => s + Number(k.score) * k.weight, 0) / totalWeight) * 100) / 100;
}

// Results × kpiWeight% + behaviours × the rest. Only one of them → that one.
function overallScore(results, behaviours, kpiWeight) {
  if (results === null) return behaviours;
  if (behaviours === null) return results;
  return Math.round((results * kpiWeight + behaviours * (100 - kpiWeight))) / 100;
}

// Weighted score out of 5, e.g. 3.85
function weightedScore(scores, field) {
  const rated = scores.filter((s) => s[field]);
  const totalWeight = rated.reduce((sum, s) => sum + s.weight, 0);
  if (!totalWeight) return null;
  const total = rated.reduce((sum, s) => sum + s[field] * s.weight, 0);
  return Math.round((total / totalWeight) * 100) / 100;
}

// The facts shown beside the ratings: attendance, leave and tasks for the period (up to today)
export async function buildFacts(employeeId, periodStart, periodEnd) {
  const today = toDateString();
  const to = periodEnd < today ? periodEnd : today;
  if (to < periodStart) return null; // period hasn't started yet

  const [attendance, leaves, tasks] = await Promise.all([
    attendanceModel.statsForEmployee(employeeId, periodStart, to),
    leaveModel.listApprovedInRange(employeeId, periodStart, to),
    taskModel.statsForEmployee(employeeId, periodStart, to),
  ]);
  const workingDays = countWorkingDays(periodStart, to);
  const leaveDays = leaves.reduce((sum, l) => {
    const s = l.start_date > periodStart ? l.start_date : periodStart;
    const e = l.end_date < to ? l.end_date : to;
    return sum + countWorkingDays(s, e);
  }, 0);

  return {
    upTo: to,
    workingDays,
    ...attendance,
    leaveDays,
    // Not clocked in and not on leave (can include public holidays)
    absentDays: Math.max(0, workingDays - attendance.daysPresent - leaveDays),
    tasks,
  };
}

const reviewLink = (id) => `${env.clientUrls[0]}/reviews/${id}`;

const REVIEW_BELL = {
  self_review: 'Your performance review has started. Rate yourself',
  acknowledgement: 'Your performance review is ready. Read & confirm',
};

async function emailEmployee(orgId, review, stage) {
  if (REVIEW_BELL[stage]) {
    await notifyEmployees(orgId, [review.employee_id], { type: `review.${stage}`, title: `${REVIEW_BELL[stage]} (${review.period})`, link: `/reviews/${review.id}` });
  }
  const employee = await employeeModel.findById(orgId, review.employee_id);
  if (!employee?.email) return;
  const org = await organizationModel.findById(orgId);
  try {
    await sendEmail({
      to: employee.email,
      ...reviewEmail({ firstName: employee.first_name, businessName: org.name, period: review.period, stage, link: reviewLink(review.id) }),
    });
  } catch (err) {
    console.error('Review email failed:', err.message);
  }
}

// ---------- Settings ----------
export async function getSettings(orgId) {
  await reviewModel.ensureDefaults(orgId);
  const [settings, criteria] = await Promise.all([reviewModel.getSettings(orgId), reviewModel.listCriteria(orgId)]);
  return {
    frequency: settings.frequency,
    selfReview: !!settings.self_review,
    kpiWeight: settings.kpi_weight ?? DEFAULT_KPI_WEIGHT,
    currentPeriod: periodFor(toDateString(), settings.frequency),
    criteria,
  };
}

export async function updateSettings(auth, data) {
  await withTransaction(async (db) => {
    await reviewModel.updateSettings(auth.orgId, data, db);
    await reviewModel.saveCriteria(auth.orgId, data.criteria, db);
  });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'review_settings.updated' });
  return getSettings(auth.orgId);
}

// ---------- Lists ----------
export async function listReviews(auth, query) {
  const filters = { ...query };
  if (query.view === 'mine') filters.employeeId = me(auth);
  const rows = await reviewModel.list(auth.orgId, await visibleCondition(auth), filters);
  // Lists only need who/when/score   never the written parts (they may be unfinished drafts)
  return rows.map(({ self_summary, manager_summary, goals, employee_comment, facts, ...row }) => row); // eslint-disable-line no-unused-vars
}

// Everyone this person can review, with their review for the period (if started)
export async function listReviewables(auth, period) {
  // HR: everyone. Others: their reviews.manage scope + the people who report to them
  const condition = canSetup(auth) ? { sql: '1 = 1', params: [] } : managedCondition(auth.permissions['reviews.manage'], auth.employee);
  const up = await employeeModel.managerMap(auth.orgId);
  const below = auth.employee && !canSetup(auth) ? [...up].filter(([, m]) => m === Number(auth.employee.id)).map(([e]) => e) : [];
  const { rows: all } = await employeeModel.list(
    auth.orgId,
    { sql: `((${condition.sql})${below.length ? ' OR e.id IN (?)' : ''}) AND e.id <> ?`, params: [...condition.params, ...(below.length ? [below] : []), me(auth)] },
    { status: 'active', limit: 500, offset: 0 }
  );
  // Owners are only reviewed by another owner
  const rows = [];
  for (const e of all) if (auth.role?.isOwner || !(await isOwnerEmployee(auth.orgId, e.id))) rows.push(e);
  const existing = new Map((await reviewModel.activeForPeriod(auth.orgId, period)).map((r) => [r.employee_id, r]));
  return rows.map((e) => ({
    id: e.id,
    first_name: e.first_name,
    last_name: e.last_name,
    job_title: e.job_title,
    department_name: e.department_name,
    review: existing.get(e.id) || null,
  }));
}

// For the dashboard: my own to fill in / confirm, ones I have to rate, ones I have to sign off
export async function countWaiting(auth) {
  const own = await reviewModel.countWaiting(auth.orgId, me(auth), { sql: '1 = 0', params: [] });
  const inbox = (await approvalService.inbox(auth)).filter((a) => a.canAct);
  return {
    mine: own.mine,
    toWrite: inbox.filter((a) => a.kind === 'review_rating').length,
    toSignOff: inbox.filter((a) => a.kind === 'review_signoff').length,
  };
}

// ---------- Starting reviews ----------
export async function startReviews(auth, { period, employeeIds }) {
  const settings = await getSettings(auth.orgId);
  const isQuarter = period.includes('Q');
  if (isQuarter !== (settings.frequency === 'quarterly')) {
    throw new AppError(422, `Reviews are ${settings.frequency}. Choose a ${isQuarter ? 'month' : 'quarter'}`, { period: 'Wrong kind of period' });
  }
  if (!settings.criteria.length) throw new AppError(409, 'Add review criteria in Settings → Reviews first');

  const { from, to } = periodRange(period);
  const status = settings.selfReview ? 'self_review' : 'manager_review';
  const created = [];
  const skipped = [];

  for (const employeeId of [...new Set(employeeIds)]) {
    if (!(await canManageEmployee(auth, employeeId))) {
      skipped.push({ employeeId, reason: 'not someone you review' });
      continue;
    }
    const employee = await employeeModel.findById(auth.orgId, employeeId);
    // Their KPI targets for this period (worked out before the transaction)
    const targets = await reviewTargets(auth.orgId, employee, period);
    try {
      const id = await withTransaction(async (db) => {
        const reviewId = await reviewModel.create(
          auth.orgId,
          { employeeId, period, periodStart: from, periodEnd: to, status, createdBy: auth.userId },
          db
        );
        for (const c of settings.criteria) await reviewModel.addScore(reviewId, c, db);
        for (const t of targets) await goalModel.addReviewKpi(reviewId, t, db);
        return reviewId;
      });
      created.push(id);
      const review = { id, employee_id: employeeId, period, first_name: employee.first_name, last_name: employee.last_name };
      if (status === 'self_review') await emailEmployee(auth.orgId, review, 'self_review');
      else await openRating(auth.orgId, review, auth.userId);
    } catch (err) {
      // UNIQUE(employee_id, active_key): already has a live review for this period
      if (err.code !== 'ER_DUP_ENTRY') throw err;
      skipped.push({ employeeId, reason: 'already started' });
    }
  }

  if (created.length) {
    await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'reviews.started', details: `${period}: ${created.length} review(s)` });
  }
  return { created: created.length, skipped, ids: created };
}

// ---------- One review ----------
export async function getReview(auth, id) {
  const review = await getVisibleReview(auth, id);
  const isEmployee = review.employee_id === me(auth);
  const [isManager, rater, signer, scores, kpis, settings] = await Promise.all([
    canManageEmployee(auth, review.employee_id),
    isRater(auth, review),
    isSigner(auth, review),
    reviewModel.listScores(id),
    goalModel.listReviewKpis(id),
    reviewModel.getSettings(auth.orgId),
  ]);

  // Hide what the other side hasn't handed in yet. HR sees the manager's part to sign it off;
  // the employee sees it once HR has signed it off.
  const managerDone = ['acknowledgement', 'completed'].includes(review.status);
  const selfDone = review.status !== 'self_review';
  const hideManager = isEmployee ? !managerDone : !(managerDone || rater || review.status === 'hr_signoff');
  const hideSelf = !selfDone && !isEmployee;

  const facts = review.facts ? JSON.parse(review.facts) : await buildFacts(review.employee_id, review.period_start, review.period_end);
  const waiting = ['self_review', 'manager_review', 'hr_signoff'].includes(review.status)
    ? await approvalService.pendingFor(auth.orgId, review.status === 'hr_signoff' ? 'review_signoff' : 'review_rating', id)
    : null;

  return {
    ...review,
    facts,
    overall_score: hideManager ? null : review.overall_score,
    kpi_score: hideManager ? null : review.kpi_score,
    behaviour_score: hideManager ? null : review.behaviour_score,
    kpi_weight: review.kpi_weight ?? settings.kpi_weight ?? DEFAULT_KPI_WEIGHT,
    manager_summary: hideManager ? null : review.manager_summary,
    goals: hideManager ? null : review.goals,
    self_summary: hideSelf ? null : review.self_summary,
    signoff_note: hideManager && !rater ? null : review.signoff_note,
    scores: scores.map((s) => ({
      ...s,
      self_rating: hideSelf ? null : s.self_rating,
      manager_rating: hideManager ? null : s.manager_rating,
      comment: hideManager ? null : s.comment,
    })),
    kpis: kpis.map((k) => ({
      ...k,
      self_actual: hideSelf ? null : k.self_actual,
      actual: hideManager ? null : k.actual,
      achievement: hideManager ? null : k.achievement,
      score: hideManager ? null : k.score,
      comment: hideManager ? null : k.comment,
    })),
    selfScore: hideSelf ? null : weightedScore(scores, 'self_rating'),
    waitingFor: waiting ? approvalService.publicApproval(waiting).approver : null,
    isEmployee,
    isManager: isManager || rater,
    canSelfReview: isEmployee && review.status === 'self_review',
    canManagerReview: rater,
    canSignOff: signer,
    canSkipSelf: isManager && review.status === 'self_review',
    canAcknowledge: isEmployee && review.status === 'acknowledgement',
    canCancel: isManager && !['completed', 'cancelled'].includes(review.status),
    // Delete: see deleteReview below
    canDelete: !isEmployee && (hasWork(review) ? canSetup(auth) : isManager || canSetup(auth)),
    deleteNeedsReason: hasWork(review),
  };
}

function checkAllRated(scores, field) {
  if (scores.some((s) => !s[field])) throw new AppError(422, 'Rate every item (1–5) before submitting', { scores: 'Rate every item' });
}

function checkAllResults(kpis, field) {
  if (kpis.some((k) => k[field] === null || k[field] === undefined)) {
    throw new AppError(422, 'Enter what was achieved for every target before submitting', { kpis: 'Enter every result' });
  }
}

const cleanNumber = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

export async function saveSelfReview(auth, id, data) {
  const review = await getVisibleReview(auth, id);
  if (review.employee_id !== me(auth)) throw new AppError(403, 'Only the person being reviewed can fill this in');

  await withTransaction(async (db) => {
    const locked = await reviewModel.lock(auth.orgId, id, db);
    if (locked.status !== 'self_review') throw new AppError(409, 'Your self-assessment has already been handed in');

    for (const s of data.scores) await reviewModel.setScore(id, s.id, { self_rating: s.rating ?? null }, db);
    for (const k of data.kpis || []) await goalModel.setReviewKpi(id, k.id, { self_actual: cleanNumber(k.actual) }, db);
    const fields = { self_summary: data.summary ?? null };
    if (data.submit) {
      checkAllRated(await reviewModel.listScores(id, db), 'self_rating');
      checkAllResults(await goalModel.listReviewKpis(id, db), 'self_actual');
      Object.assign(fields, { status: 'manager_review', self_submitted_at: new Date() });
    }
    await reviewModel.update(id, fields, db);
  });
  if (data.submit) await openRating(auth.orgId, review, auth.userId);
  return getReview(auth, id);
}

export async function skipSelfReview(auth, id) {
  const review = await getVisibleReview(auth, id);
  if (!(await canManageEmployee(auth, review.employee_id))) throw new AppError(403, 'You do not review this person');
  await withTransaction(async (db) => {
    const locked = await reviewModel.lock(auth.orgId, id, db);
    if (locked.status !== 'self_review') throw new AppError(409, 'This review is past the self-assessment step');
    await reviewModel.update(id, { status: 'manager_review' }, db);
  });
  await openRating(auth.orgId, review, auth.userId);
  return getReview(auth, id);
}

// The line manager confirms each result, rates the behaviours and hands it to HR
export async function saveManagerReview(auth, id, data) {
  const review = await getVisibleReview(auth, id);
  if (review.employee_id === me(auth)) throw new AppError(403, 'Nobody rates their own review');
  if (review.status === 'self_review') throw new AppError(409, 'Waiting for the self-assessment (or skip it)');
  if (review.status !== 'manager_review') throw new AppError(409, 'This review has already been submitted');
  if (!(await isRater(auth, review))) {
    const waiting = await approvalService.pendingFor(auth.orgId, 'review_rating', id);
    throw new AppError(403, waiting ? `This review is for ${approvalService.publicApproval(waiting).approver} to rate` : 'You do not review this person');
  }

  const facts = data.submit ? await buildFacts(review.employee_id, review.period_start, review.period_end) : null;
  const settings = await reviewModel.getSettings(auth.orgId);
  const kpiWeight = settings.kpi_weight ?? DEFAULT_KPI_WEIGHT;
  await withTransaction(async (db) => {
    const locked = await reviewModel.lock(auth.orgId, id, db);
    if (locked.status !== 'manager_review') throw new AppError(409, 'This review has already been submitted');

    for (const s of data.scores) {
      await reviewModel.setScore(id, s.id, { manager_rating: s.rating ?? null, comment: s.comment ?? null }, db);
    }
    // Each result → % of target → 1–5
    const current = new Map((await goalModel.listReviewKpis(id, db)).map((k) => [Number(k.id), k]));
    for (const k of data.kpis || []) {
      const row = current.get(Number(k.id));
      if (!row) continue;
      const actual = cleanNumber(k.actual);
      const achievement = achievementFor({ direction: row.direction, target: row.target, actual });
      await goalModel.setReviewKpi(id, k.id, { actual, achievement, score: scoreFor(achievement), comment: k.comment ?? null }, db);
    }
    const fields = { manager_summary: data.summary ?? null, goals: data.goals ?? null, reviewer_user_id: auth.userId };
    if (data.submit) {
      const scores = await reviewModel.listScores(id, db);
      const kpis = await goalModel.listReviewKpis(id, db);
      checkAllRated(scores, 'manager_rating');
      checkAllResults(kpis, 'actual');
      const results = kpiScore(kpis);
      const behaviours = weightedScore(scores, 'manager_rating');
      // Freeze the facts as they were when the review was given (worked out before the
      // transaction started, so it doesn't need a second database connection while holding a lock)
      Object.assign(fields, {
        status: 'hr_signoff',
        kpi_score: results,
        behaviour_score: behaviours,
        kpi_weight: kpiWeight,
        overall_score: overallScore(results, behaviours, kpiWeight),
        facts: JSON.stringify(facts),
        manager_submitted_at: new Date(),
        signoff_note: null,
      });
      if (!(await approvalService.close(auth, 'review_rating', id, 'approved', null, db))) throw new AppError(409, 'This review has already been submitted');
    }
    await reviewModel.update(id, fields, db);
  });

  if (data.submit) {
    await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'review.submitted', entityType: 'employee', entityId: review.employee_id, details: review.period });
    // HR signs it off next
    await approvalService.open(auth.orgId, {
      kind: 'review_signoff',
      entityId: id,
      subjectEmployeeId: review.employee_id,
      requestedBy: auth.userId,
      title: `Sign off ${review.first_name} ${review.last_name}’s ${review.period} review (rated by ${auth.userName})`,
      link: `/reviews/${id}`,
    });
  }
  return getReview(auth, id);
}

// HR signs it off (the employee then reads and confirms it), or sends it back to the
// line manager with a note
export async function signOff(auth, id, { decision, note }) {
  const review = await getVisibleReview(auth, id);
  if (review.status !== 'hr_signoff') throw new AppError(409, 'This review isn’t waiting for sign-off');
  await approvalService.assertCanAct(auth, 'review_signoff', id);
  if (decision === 'rejected' && !(note || '').trim()) throw new AppError(422, 'Say what needs changing', { note: 'Say what needs changing' });

  await withTransaction(async (db) => {
    const locked = await reviewModel.lock(auth.orgId, id, db);
    if (locked.status !== 'hr_signoff') throw new AppError(409, 'This review isn’t waiting for sign-off');
    if (!(await approvalService.close(auth, 'review_signoff', id, decision, note || null, db))) throw new AppError(409, 'This review isn’t waiting for sign-off');
    await reviewModel.update(
      id,
      decision === 'approved'
        ? { status: 'acknowledgement', signed_off_by: auth.userId, signed_off_at: new Date(), signoff_note: note || null }
        : { status: 'manager_review', signoff_note: note, manager_submitted_at: null },
      db
    );
  });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: decision === 'approved' ? 'review.signed_off' : 'review.sent_back', entityType: 'employee', entityId: review.employee_id, details: `${review.period}${note ? `: ${note}` : ''}` });

  if (decision === 'approved') {
    await emailEmployee(auth.orgId, review, 'acknowledgement');
  } else {
    // Back to the line manager to change
    await openRating(auth.orgId, review, auth.userId);
  }
  return getReview(auth, id);
}

approvalService.register('review_signoff', (auth, id, decision) => signOff(auth, id, decision));

export async function acknowledge(auth, id, { comment }) {
  const review = await getVisibleReview(auth, id);
  if (review.employee_id !== me(auth)) throw new AppError(403, 'Only the person being reviewed can confirm it');
  await withTransaction(async (db) => {
    const locked = await reviewModel.lock(auth.orgId, id, db);
    if (locked.status !== 'acknowledgement') throw new AppError(409, 'This review is not waiting for you');
    await reviewModel.update(id, { status: 'completed', employee_comment: comment ?? null, acknowledged_at: new Date() }, db);
  });
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'review.acknowledged', entityType: 'employee', entityId: review.employee_id, details: review.period });
  return getReview(auth, id);
}

// Nobody needs to act on it any more
async function closeApprovals(orgId, id) {
  await approvalService.cancel(orgId, 'review_rating', id);
  await approvalService.cancel(orgId, 'review_signoff', id);
}

// ---------- Delete ----------
// Wrong KPIs, wrong period, started by mistake → the review can be deleted and started again.
//   Nobody has filled it in yet (or it was cancelled) → whoever reviews this person.
//   Already filled in (even completed) → only people who set up reviews (reviews.setup),
//     with a reason. The employee is told, and the reason goes in the activity log.
//   Nobody can delete their own review.
// Deleting frees the period, so a new review can be started for it.
export async function deleteReview(auth, id, { reason } = {}) {
  const review = await getVisibleReview(auth, id);
  if (review.employee_id === me(auth)) throw new AppError(403, 'You cannot delete your own review');
  const isManager = await canManageEmployee(auth, review.employee_id);
  const cleanReason = (reason || '').trim();

  const work = await withTransaction(async (db) => {
    const locked = await reviewModel.lock(auth.orgId, id, db);
    if (!locked) throw new AppError(404, 'Review not found');
    const filledIn = hasWork(locked);
    if (filledIn) {
      if (!canSetup(auth)) throw new AppError(403, 'This review has been filled in. Only people who set up reviews can delete it.');
      if (cleanReason.length < 5) throw new AppError(422, 'Say why this review is being deleted', { reason: 'Say why this review is being deleted' });
    } else if (!isManager && !canSetup(auth)) {
      throw new AppError(403, 'You do not review this person');
    }
    await reviewModel.remove(auth.orgId, id, db);
    return filledIn;
  });
  await closeApprovals(auth.orgId, id);

  const name = `${review.first_name} ${review.last_name}`;
  await auditModel.log({
    orgId: auth.orgId,
    userId: auth.userId,
    action: 'review.deleted',
    entityType: 'employee',
    entityId: review.employee_id,
    details: `${name} · ${review.period} (${review.status.replace('_', ' ')})${cleanReason ? `. Reason: ${cleanReason}` : ''}`,
  });
  // A review they took part in disappearing shouldn't be a surprise
  if (work) {
    await notifyEmployees(auth.orgId, [review.employee_id], {
      type: 'review.deleted',
      title: `Your ${review.period} review was removed`,
      body: cleanReason,
      link: '/reviews',
      actorUserId: auth.userId,
    });
  }
  return { deleted: true };
}

export async function cancelReview(auth, id) {
  const review = await getVisibleReview(auth, id);
  if (!(await canManageEmployee(auth, review.employee_id))) throw new AppError(403, 'You do not review this person');
  await withTransaction(async (db) => {
    const locked = await reviewModel.lock(auth.orgId, id, db);
    if (['completed', 'cancelled'].includes(locked.status)) throw new AppError(409, 'A finished review cannot be cancelled');
    // active_key = NULL frees the period, so a new review can be started
    await reviewModel.update(id, { status: 'cancelled', active_key: null }, db);
  });
  await closeApprovals(auth.orgId, id);
  await auditModel.log({ orgId: auth.orgId, userId: auth.userId, action: 'review.cancelled', entityType: 'employee', entityId: review.employee_id, details: review.period });
  return getReview(auth, id);
}
