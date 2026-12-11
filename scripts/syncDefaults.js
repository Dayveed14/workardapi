// ============================================================
// Brings EXISTING organisations up to date after a new phase.
//   npm run db:sync
//
// For every organisation it:
//   1. gives the built-in roles any NEW default permissions
//      (never removes anything an admin changed)
//   2. gives the Owner role every permission
//   3. creates invoice settings and finance categories if missing
//   4. creates review settings and default review criteria if missing
//   5. organisations from before plans existed get full access (legacy Enterprise, no end date)
//   6. customers added before stage history get a starting row (for the sales dashboard)
//   7. the owner's own flagged clock-ins are approved (nobody is above them to review)
//   8. staff loans & advances paid out before Finance recorded them (and their payroll
//      repayments) are added to Finance, once
//   9. approvals by line manager (Dec 2026): the old "approve leave", "review attendance" and
//      "approve requests" permissions are retired from every role. A role that approved leave
//      company-wide becomes the HR desk (people.hr); one that approved requests company-wide
//      becomes Finance (loans.approve). The owner goes into a "Management" department they head
//      if they have no department. Anything waiting with no approver yet gets one.
// Safe to run as many times as you like.
// ============================================================
import 'dotenv/config';
import { pool } from '../src/config/db.js';
import { ensureDefaults as ensureReviewDefaults } from '../src/models/reviewModel.js';
import { ensureDefaults as ensureOnboardingDefaults } from '../src/models/onboardingModel.js';
import { backfill as backfillStages } from '../src/models/salesModel.js';
import { ensureLegacy } from '../src/models/subscriptionModel.js';
import { recordAutomatic } from '../src/services/financeService.js';
import { openMissing } from '../src/services/approvalService.js';
import { DEFAULT_ROLES, PERMISSION_KEYS, DEFAULT_FINANCE_CATEGORIES } from '../src/config/permissions.js';

const [orgs] = await pool.query('SELECT id, name FROM organizations');

const RETIRED = ['leave.approve', 'attendance.review', 'requests.approve'];

for (const org of orgs) {
  // 9a. Retired permissions (every role, custom ones too), before the defaults are merged
  const [allRoles] = await pool.query('SELECT id, permissions FROM roles WHERE organization_id = ?', [org.id]);
  for (const role of allRoles) {
    const p = JSON.parse(role.permissions || '{}');
    if (!RETIRED.some((k) => k in p)) continue;
    if (p['leave.approve'] === 'all' && !p['people.hr']) p['people.hr'] = 'all';
    if (p['requests.approve'] === 'all' && !p['loans.approve']) p['loans.approve'] = 'all';
    for (const k of RETIRED) delete p[k];
    await pool.query('UPDATE roles SET permissions = ? WHERE id = ?', [JSON.stringify(p), role.id]);
  }

  const [roles] = await pool.query('SELECT * FROM roles WHERE organization_id = ? AND is_system = 1', [org.id]);
  let updated = 0;

  for (const role of roles) {
    const current = JSON.parse(role.permissions || '{}');
    const defaults = role.is_owner
      ? Object.fromEntries(PERMISSION_KEYS.map((k) => [k, 'all']))
      : DEFAULT_ROLES.find((d) => d.name === role.name)?.permissions || {};

    const merged = { ...defaults, ...current }; // admin's choices win
    if (role.is_owner) Object.assign(merged, defaults);

    if (JSON.stringify(merged) !== JSON.stringify(current)) {
      await pool.query('UPDATE roles SET permissions = ? WHERE id = ?', [JSON.stringify(merged), role.id]);
      updated += 1;
    }
  }

  await pool.query('INSERT IGNORE INTO invoice_settings (organization_id) VALUES (?)', [org.id]);
  for (const [type, names] of Object.entries(DEFAULT_FINANCE_CATEGORIES)) {
    for (const name of names) {
      await pool.query('INSERT IGNORE INTO finance_categories (organization_id, type, name) VALUES (?, ?, ?)', [
        org.id,
        type,
        name,
      ]);
    }
  }

  await ensureReviewDefaults(org.id);
  await ensureOnboardingDefaults(org.id);
  await backfillStages(org.id);
  const [ownerFlags] = await pool.query(
    `UPDATE attendance a
       JOIN employees e ON e.id = a.employee_id
       JOIN memberships m ON m.user_id = e.user_id AND m.organization_id = e.organization_id
       JOIN roles r ON r.id = m.role_id AND r.is_owner = 1
        SET a.review_status = 'approved', a.review_note = 'Owner   no review needed', a.reviewed_at = NOW()
      WHERE a.organization_id = ? AND a.review_status = 'pending'`,
    [org.id]
  );
  const legacy = await ensureLegacy(org.id); // only adds a row if the organisation has none

  // 8. Loans & advances paid out, and repaid on payroll, before Finance recorded them
  //    (recordAutomatic does nothing for ones already there)
  const [paidOut] = await pool.query(
    `SELECT r.id, r.type, r.amount_kobo, r.paid_out_at, r.paid_out_by, e.first_name, e.last_name
       FROM staff_requests r JOIN employees e ON e.id = r.employee_id
      WHERE r.organization_id = ? AND r.status IN ('paid_out','repaid') AND r.paid_out_at IS NOT NULL`,
    [org.id]
  );
  for (const r of paidOut) {
    const name = `${r.first_name} ${r.last_name}`;
    await recordAutomatic(org.id, {
      type: 'expense',
      categoryName: 'Staff loans & advances',
      amountKobo: Number(r.amount_kobo),
      entryDate: String(r.paid_out_at).slice(0, 10),
      description: `${r.type === 'loan' ? 'Staff loan' : 'Salary advance'} paid to ${name}`,
      party: name,
      reference: `${r.type === 'loan' ? 'LOAN' : 'ADVANCE'}-${r.id}`,
      requestId: `staffreq-${r.id}-payout`,
      recordedBy: r.paid_out_by,
    });
  }
  const [repaid] = await pool.query(
    `SELECT p.run_id, SUM(p.amount_kobo) AS total, COUNT(DISTINCT r.employee_id) AS people, pr.period, pr.paid_at
       FROM staff_request_repayments p
       JOIN staff_requests r ON r.id = p.request_id
       JOIN payroll_runs pr ON pr.id = p.run_id
      WHERE r.organization_id = ? AND pr.paid_at IS NOT NULL
      GROUP BY p.run_id, pr.period, pr.paid_at`,
    [org.id]
  );
  for (const x of repaid) {
    await recordAutomatic(org.id, {
      type: 'income',
      categoryName: 'Staff loan repayments',
      amountKobo: Number(x.total),
      entryDate: String(x.paid_at).slice(0, 10),
      description: `Loan & advance repayments taken on payroll for ${x.period} (${x.people} staff)`,
      party: 'Payroll',
      reference: `PAYROLL-${x.period}`,
      requestId: `payroll-${x.run_id}-repayments`,
      recordedBy: null,
    });
  }

  // 9b. The owner is in a department (Management, which they head)
  const [[owner]] = await pool.query(
    `SELECT e.id FROM employees e
       JOIN memberships m ON m.user_id = e.user_id AND m.organization_id = e.organization_id AND m.status = 'active'
       JOIN roles r ON r.id = m.role_id AND r.is_owner = 1
      WHERE e.organization_id = ? AND e.status = 'active' AND e.department_id IS NULL LIMIT 1`,
    [org.id]
  );
  if (owner) {
    await pool.query('INSERT IGNORE INTO departments (organization_id, name, head_employee_id) VALUES (?, ?, ?)', [org.id, 'Management', owner.id]);
    const [[dept]] = await pool.query('SELECT id FROM departments WHERE organization_id = ? AND name = ?', [org.id, 'Management']);
    await pool.query('UPDATE departments SET head_employee_id = COALESCE(head_employee_id, ?) WHERE id = ?', [owner.id, dept.id]);
    await pool.query('UPDATE employees SET department_id = ? WHERE id = ?', [dept.id, owner.id]);
  }

  console.log(`✔ ${org.name}: ${updated} role(s) updated, invoice/finance/review/onboarding defaults ready${ownerFlags.affectedRows ? ` · ${ownerFlags.affectedRows} owner flag(s) approved` : ''}${legacy ? ' · kept full access (created before plans)' : ''}`);
}

// 9c. Anything waiting (leave, schedule changes, loans, resignations, flagged clock-ins) with
//     no approver yet gets one (their line manager / HR / Finance / owner)
const opened = await openMissing();
if (opened) console.log(`✔ ${opened} waiting request(s) given an approver`);

await pool.end();
