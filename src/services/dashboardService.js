import * as employeeModel from '../models/employeeModel.js';
import { listFlagged, getRegister } from './attendanceService.js';
import * as attendanceModel from '../models/attendanceModel.js';
import * as leaveModel from '../models/leaveModel.js';
import * as customerModel from '../models/customerModel.js';
import * as interactionModel from '../models/interactionModel.js';
import * as invoiceModel from '../models/invoiceModel.js';
import { getSummary } from './financeService.js';
import { getCounts as getTaskCounts } from './taskService.js';
import { countWaiting as countReviewsWaiting } from './reviewService.js';
import { scopeCondition } from '../utils/scope.js';
import { toDateString } from '../utils/dates.js';

// The dashboard only counts what the viewer is allowed to see.
// e.g. a Team Supervisor sees numbers for their team only,
// and money only shows for people with finance/invoice permissions.
export async function getDashboard(auth, scope) {
  const today = toDateString();
  const condition = scopeCondition(scope, auth.employee);

  // Approvals use their own permissions (a person may see the dashboard but not approve)
  const leaveScope = auth.permissions['leave.approve'];
  const reviewScope = auth.permissions['attendance.review'];

  const [headcount, attendance, onLeave, byDepartment, recentClockIns, upcomingLeave, pendingLeave] = await Promise.all([
    employeeModel.countActive(auth.orgId, condition),
    attendanceModel.todayStats(auth.orgId, today, condition),
    leaveModel.countOnLeave(auth.orgId, today, condition),
    employeeModel.countByDepartment(auth.orgId, condition),
    attendanceModel.recentClockIns(auth.orgId, today, condition),
    leaveModel.upcoming(auth.orgId, today, condition),
    leaveScope ? leaveModel.countPending(auth.orgId, scopeCondition(leaveScope, auth.employee)) : 0,
  ]);

  // Today's register knows each person's working days: day-off people aren't "not clocked in"
  const register = await getRegister(auth, scope, today);
  const expectedToday = Math.max(0, headcount - onLeave - register.summary.offDay);

  // Only flags ready for a decision (explained, or 24 hours passed)   never your own
  const flaggedForMe = reviewScope ? (await listFlagged(auth)).filter((f) => f.stage === 'ready').length : 0;

  return {
    date: today,
    scope,
    headcount,
    today: {
      present: attendance.present,
      late: attendance.late,
      onLeave,
      // Only people who are meant to work today (their own schedule, or the company's)
      absent: register.summary.absent,
      offDay: register.summary.offDay,
      attendanceRate: expectedToday ? Math.round((attendance.present / expectedToday) * 100) : 0,
    },
    needsAttention: { pendingLeave, flaggedClockIns: flaggedForMe },
    byDepartment,
    recentClockIns,
    upcomingLeave,
    // Phase 2 blocks   only included if the person may see them
    // Each block only appears if the plan includes it (and the person may see it)
    money: has(auth, 'finance') || has(auth, 'invoices') ? await moneyBlock(auth, today) : null,
    customers: has(auth, 'crm') ? await customerBlock(auth, today) : null,
    tasks: has(auth, 'tasks') ? await getTaskCounts(auth) : null,
    reviews: has(auth, 'reviews') ? await countReviewsWaiting(auth) : null,
  };
}

const has = (auth, feature) => auth.subscription.features.includes(feature);

async function moneyBlock(auth, today) {
  if (auth.permissions['finance.view'] && has(auth, 'finance')) {
    const s = await getSummary(auth.orgId, today.slice(0, 7));
    return {
      revenueKobo: s.revenueKobo,
      expensesKobo: s.expensesKobo,
      profitKobo: s.profitKobo,
      outstandingKobo: s.receivables.outstandingKobo,
      overdueKobo: s.receivables.overdueKobo,
      overdueCount: s.receivables.overdueCount,
      trend: s.trend,
    };
  }
  if (auth.permissions['invoices.view']) {
    const r = await invoiceModel.summary(auth.orgId, today);
    return { outstandingKobo: r.outstandingKobo, overdueKobo: r.overdueKobo, overdueCount: r.overdueCount };
  }
  return null;
}

async function customerBlock(auth, today) {
  const scope = auth.permissions['customers.view'];
  if (!scope) return null;
  const condition = scopeCondition(scope, auth.employee);
  const [byStage, followUps, openCases] = await Promise.all([
    customerModel.countByStage(auth.orgId, condition),
    interactionModel.listFollowUps(auth.orgId, condition, today),
    interactionModel.listOpenCases(auth.orgId, condition),
  ]);
  return { byStage, followUpsDue: followUps.length, openCases: openCases.length };
}
