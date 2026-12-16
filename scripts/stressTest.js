// ============================================================
// STRESS TEST   npm run test:stress
// Hammers the money paths and the security boundaries with many requests AT THE SAME TIME,
// the way real double-clicks, retries, slow networks and Paystack's repeated webhooks do.
//   - idempotency (the same request sent many times is saved once)
//   - concurrency (many different requests at once never break a limit or a total)
//   - webhooks replayed and raced against the API
//   - one company can never reach another company's data
//   - a burst of normal traffic (no errors, response times)
// Uses a local database and fake Paystack. NEVER point it at production.
// ============================================================
process.env.RESEND_API_KEY = '';
process.env.NODE_ENV = 'development';

const crypto = await import('node:crypto');
const { startFakePaystack } = await import('./fakePaystack.js');
const PAYSTACK_KEY = `sk_test_${'s7r3ss9k1y'.repeat(3)}`;
const BILLING_KEY = `sk_test_${'b1ll1ngk3y'.repeat(3)}`;
const fakePaystack = startFakePaystack({ validKey: PAYSTACK_KEY, billingKey: BILLING_KEY });
process.env.PAYSTACK_BASE_URL = fakePaystack.url;
process.env.PAYSTACK_SECRET_KEY = BILLING_KEY;
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { default: app } = await import('../src/app.js');
const { devOutbox } = await import('../src/services/emailService.js');
const { pool } = await import('../src/config/db.js');
const { billing } = await import('../src/config/plans.js');
billing.enabled = true;
billing.trialDays = 14;
billing.startDate = null;
await pool.query('DELETE FROM billing_plan_codes');

const server = app.listen(0);
(await import('../src/services/realtimeService.js')).attach(server); // live chat
const BASE = `http://127.0.0.1:${server.address().port}/api`;
const stamp = Date.now();
const today = new Date().toISOString().slice(0, 10);
const N = Number(process.env.STRESS_N || 40); // how many requests to fire at once

let passed = 0;
let failed = 0;
function check(label, condition, extra) {
  if (condition) {
    passed += 1;
    console.log(`  ✔ ${label}`);
  } else {
    failed += 1;
    console.log(`  ✖ ${label}`, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : '');
  }
}

function client() {
  const jar = {};
  return async function call(method, path, body) {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const [name, ...rest] = pair.split('=');
      jar[name] = rest.join('=');
    }
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
}
const lastEmail = (to) => [...devOutbox].reverse().find((m) => m.to === to);
const codeFor = (to) => lastEmail(to)?.text.match(/\b(\d{6})\b/)?.[1];
const linkFor = (to) => lastEmail(to)?.text.match(/\/invite\/([a-f0-9]+)/)?.[1];
const times = (n, fn) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
const statuses = (list) => list.reduce((acc, x) => ({ ...acc, [x.status]: (acc[x.status] || 0) + 1 }), {});
const one = async (sql, params) => (await pool.query(sql, params))[0][0];

async function signUp(name, email, plan = 'enterprise') {
  const c = client();
  let r = await c('POST', '/auth/register', { fullName: name, organizationName: `${name} Ltd`, email, password: 'secret123', plan });
  r = await c('POST', '/auth/verify-otp', { challengeToken: r.data.challengeToken, code: codeFor(email) });
  return { c, session: r.data };
}
// Everyone is in a department: the "Management" one every company starts with
const deptOf = async (c) => (await c('GET', '/organization/structure')).data.departments[0].id;
async function invite(owner, roleId, first, email, extra = {}) {
  const r = await owner('POST', '/employees', { firstName: first, lastName: 'Test', email, sendInvite: true, roleId, departmentId: await deptOf(owner), ...extra });
  const c = client();
  await c('POST', `/invites/${linkFor(email)}/accept`, { password: 'pass12345' });
  return { c, id: r.data.employee.id };
}

try {
  console.log(`\nSetting up (${N} requests at once per test)…`);
  const A = await signUp('Ada', `owner${stamp}@stress.ng`);
  const owner = A.c;
  const orgA = A.session.organization.id;
  const roles = Object.fromEntries((await owner('GET', '/organization/structure')).data.roles.map((x) => [x.name, x.id]));
  await owner('PUT', '/organization/attendance-schedule', { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59', graceMinutes: 0 });
  const hr = await invite(owner, roles['HR Manager'], 'Hauwa', `hr${stamp}@stress.ng`);
  const fin = await invite(owner, roles['Finance Officer'], 'Femi', `fin${stamp}@stress.ng`);
  const staff = await invite(owner, roles.Employee, 'Chidi', `staff${stamp}@stress.ng`);
  // 30 more staff on payroll, created at the same time (also a concurrency test)
  const mgmt = await deptOf(owner);
  const crowd = await times(30, (i) => owner('POST', '/employees', { firstName: `Worker${i}`, lastName: 'Crowd', email: `w${i}.${stamp}@stress.ng`, departmentId: mgmt }));
  check('30 employees created at once, all saved, no duplicate staff numbers', crowd.every((x) => x.status === 201), statuses(crowd));
  const crowdIds = crowd.map((x) => x.data.employee.id);
  const payBody = (i, name) => ({
    basic: 200000 + i * 1000, housing: 50000, transport: 20000, bankName: 'GTBank', bankCode: '058',
    accountNumber: String(1000000000 + i), accountName: name, pfaName: 'Stanbic IBTC Pensions', pensionPin: `PEN${100000000 + i}`, items: [],
  });
  const pays = await times(crowdIds.length, (i) => hr.c('PUT', `/employees/${crowdIds[i]}/pay`, payBody(i, `Worker${i}`)));
  await hr.c('PUT', `/employees/${staff.id}/pay`, payBody(99, 'Chidi Test'));
  check('30 salaries saved at once', pays.every((x) => x.status === 200), statuses(pays));

  // ================================================================
  console.log('\nInvoices: numbering under load');
  let r = await owner('POST', '/customers', { name: 'Kano Traders', stage: 'customer', email: `kano${stamp}@x.ng` });
  const cust = r.data.id;
  const invoices = await times(N, (i) => owner('POST', '/invoices', { customerId: cust, items: [{ description: `Load ${i}`, quantity: 1, unitPrice: 1000 }] }));
  const numbers = invoices.map((x) => x.data.invoice_number);
  check(`${N} invoices created at once all succeed`, invoices.every((x) => x.status === 201), statuses(invoices));
  check('…every invoice number is unique', new Set(numbers).size === N, numbers);
  const sortedNums = numbers.map((n) => Number(String(n).replace(/\D/g, ''))).sort((a, b) => a - b);
  check('…and there are no gaps', sortedNums.at(-1) - sortedNums[0] === N - 1, sortedNums);

  console.log('\nInvoice payments: idempotency, overpayment, races');
  r = await owner('POST', '/invoices', { customerId: cust, items: [{ description: 'Big order', quantity: 1, unitPrice: 100000 }] });
  const inv = r.data.id;
  await owner('POST', `/invoices/${inv}/send`, { channel: 'link' });
  const sameReq = await times(N, () => owner('POST', `/invoices/${inv}/payments`, { amount: 1000, paidOn: today, requestId: `same-${stamp}` }));
  let rows = await one('SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo),0) AS total FROM invoice_payments WHERE invoice_id = ?', [inv]);
  check(`the same payment sent ${N} times at once is saved once`, Number(rows.n) === 1 && Number(rows.total) === 100000, { rows, s: statuses(sameReq) });
  check('…and every caller gets a success (no 500s)', sameReq.every((x) => [200, 201].includes(x.status)), statuses(sameReq));

  const full = await times(N, (i) => owner('POST', `/invoices/${inv}/payments`, { amount: 99000, paidOn: today, requestId: `full-${stamp}-${i}` }));
  rows = await one('SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo),0) AS total FROM invoice_payments WHERE invoice_id = ?', [inv]);
  check(`${N} people paying the whole balance at once: exactly one succeeds`, full.filter((x) => x.status === 201).length === 1 && Number(rows.total) === 10000000, { s: statuses(full), rows });
  r = await owner('GET', `/invoices/${inv}`);
  check('…invoice is paid, total matches the payment rows exactly', r.data.status === 'paid' && r.data.amount_paid_kobo === Number(rows.total), r.data);

  r = await owner('POST', '/invoices', { customerId: cust, items: [{ description: 'Instalments', quantity: 1, unitPrice: 100000 }] });
  const inv2 = r.data.id;
  await owner('POST', `/invoices/${inv2}/send`, { channel: 'link' });
  const parts = await times(N, (i) => owner('POST', `/invoices/${inv2}/payments`, { amount: 3000, paidOn: today, requestId: `part-${stamp}-${i}` }));
  rows = await one('SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo),0) AS total FROM invoice_payments WHERE invoice_id = ?', [inv2]);
  r = await owner('GET', `/invoices/${inv2}`);
  const okParts = parts.filter((x) => x.status === 201).length;
  check(`${N} part-payments of ₦3,000 at once on a ₦100,000 invoice: never overpaid`, Number(rows.total) <= 10000000 && okParts === Math.min(N, 33), { okParts, total: rows.total, s: statuses(parts) });
  check('…the invoice balance equals the payment rows', r.data.amount_paid_kobo === Number(rows.total) && r.data.balance_kobo === 10000000 - Number(rows.total), r.data);
  check('…refusals are clean 422s, never 500s', parts.every((x) => [201, 422].includes(x.status)), statuses(parts));

  const payRows = (await pool.query('SELECT id FROM invoice_payments WHERE invoice_id = ? ORDER BY id LIMIT 1', [inv2]))[0];
  const dels = await times(10, () => owner('DELETE', `/invoices/payments/${payRows[0].id}`));
  rows = await one('SELECT COALESCE(SUM(amount_kobo),0) AS total FROM invoice_payments WHERE invoice_id = ?', [inv2]);
  r = await owner('GET', `/invoices/${inv2}`);
  const delLogs = await one("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'payment.removed' AND entity_id = ?", [inv2]);
  check('deleting the same payment 10 times at once removes it once (and logs it once)', dels.filter((x) => [200, 204].includes(x.status)).length === 1 && Number(delLogs.n) === 1 && r.data.amount_paid_kobo === Number(rows.total), { s: statuses(dels), logs: delLogs.n, paid: r.data.amount_paid_kobo, rows: rows.total });

  console.log('\nFinance entries');
  const cats = (await owner('GET', '/finance/categories')).data;
  const rent = cats.find((c) => c.name === 'Rent');
  const exp = await times(N, () => owner('POST', '/finance/entries', { type: 'expense', categoryId: rent.id, amount: 50000, entryDate: today, description: 'Rent', requestId: `rent-${stamp}` }));
  rows = await one('SELECT COUNT(*) AS n FROM finance_entries WHERE request_id = ?', [`rent-${stamp}`]);
  check(`the same expense sent ${N} times at once is saved once`, Number(rows.n) === 1 && exp.every((x) => [200, 201].includes(x.status)), { n: rows.n, s: statuses(exp) });

  // ================================================================
  console.log('\nPayroll: prepare, approve, pay, webhooks');
  const period = today.slice(0, 7);
  const prep = await times(20, () => hr.c('POST', '/payroll', { period }));
  check('20 "Prepare payroll" clicks at once make exactly one run', prep.filter((x) => x.status === 201).length === 1 && prep.every((x) => [201, 409].includes(x.status)), statuses(prep));
  const run = prep.find((x) => x.status === 201).data;
  check('…with every salaried person on it', run.items.length === 31, run.items.length);
  const appr = await times(20, () => fin.c('POST', `/payroll/${run.id}/approve`));
  rows = await one("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'payroll.approved' AND organization_id = ?", [orgA]);
  check('20 approvals at once: approved once', appr.filter((x) => x.status === 200).length >= 1 && appr.every((x) => [200, 409].includes(x.status)) && Number(rows.n) === 1, { s: statuses(appr), audit: rows.n });

  await fin.c('POST', '/payroll/settings/paystack', { secretKey: PAYSTACK_KEY });
  const before = fakePaystack.state.transfers.length;
  const payClicks = await times(20, () => fin.c('POST', `/payroll/${run.id}/pay-paystack`));
  const sent = fakePaystack.state.transfers.slice(before);
  check('20 "Pay with Paystack" clicks at once: each salary sent exactly once', sent.length === 31 && new Set(sent.map((t) => t.reference)).size === 31, { sent: sent.length, s: statuses(payClicks) });
  const runNow = (await fin.c('GET', `/payroll/${run.id}`)).data;
  const sentTotal = sent.reduce((s, t) => s + t.amount, 0);
  check('…Paystack was asked for exactly the payroll’s total net pay', sentTotal === Number(runNow.net_kobo), { sentTotal, net: runNow.net_kobo });

  const hook = async (event, reference, key = PAYSTACK_KEY) => {
    const body = JSON.stringify({ event, data: { reference, reason: 'Test' } });
    const res = await fetch(`${BASE}/webhooks/paystack/${orgA}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': crypto.createHmac('sha512', key).update(body).digest('hex') }, body });
    return { status: res.status };
  };
  const refs = runNow.items.map((i) => i.transfer_reference);
  const forged = await times(10, (i) => hook('transfer.success', refs[i], 'sk_test_forged_key_forged_key_x'));
  check('forged webhooks are all rejected', forged.every((x) => x.status === 401), statuses(forged));
  // Every transfer confirmed 5 times, all at once, plus a stray "failed" for one that already succeeded
  const storm = await Promise.all([...refs.flatMap((ref) => Array.from({ length: 5 }, () => hook('transfer.success', ref))), hook('transfer.failed', refs[0])]);
  check(`${storm.length} webhooks at once (each success sent 5×) are all accepted`, storm.every((x) => x.status === 200), statuses(storm));
  const paidRun = (await fin.c('GET', `/payroll/${run.id}`)).data;
  check('…payroll is paid, every payslip paid', paidRun.status === 'paid' && paidRun.items.every((i) => i.payment_status === 'paid'), { status: paidRun.status, items: paidRun.items.map((i) => i.payment_status) });
  rows = await one('SELECT COUNT(*) AS n, SUM(amount_kobo) AS total FROM finance_entries WHERE request_id = ?', [`payroll-${run.id}-salaries`]);
  check('…salaries booked as an expense exactly once, for the gross total', Number(rows.n) === 1 && Number(rows.total) === Number(paidRun.gross_kobo), rows);
  const slipMails = devOutbox.filter((m) => m.to === `staff${stamp}@stress.ng` && /payslip/i.test(m.subject)).length;
  check('…each person is emailed their payslip once', slipMails === 1, slipMails);

  // The bank sends a salary back AFTER the payroll was marked paid
  await Promise.all([hook('transfer.reversed', refs[1]), hook('transfer.reversed', refs[1])]);
  let afterRev = (await fin.c('GET', `/payroll/${run.id}`)).data;
  check('a reversal after payment reopens the payroll and marks that salary failed', afterRev.status === 'processing' && afterRev.items.find((i) => i.transfer_reference === refs[1]).payment_status === 'failed', { status: afterRev.status });
  const beforeRetry = fakePaystack.state.transfers.length;
  await times(10, () => fin.c('POST', `/payroll/${run.id}/pay-paystack`));
  const retried = fakePaystack.state.transfers.slice(beforeRetry);
  check('10 retry clicks resend only that salary, once, with the same reference', retried.length === 1 && retried[0].reference === refs[1], retried.map((t) => t.reference));
  await times(5, () => hook('transfer.success', refs[1]));
  afterRev = (await fin.c('GET', `/payroll/${run.id}`)).data;
  rows = await one('SELECT COUNT(*) AS n FROM finance_entries WHERE request_id = ?', [`payroll-${run.id}-salaries`]);
  check('…paid again, and salaries are still booked only once', afterRev.status === 'paid' && Number(rows.n) === 1, { status: afterRev.status, n: rows.n });

  console.log('\nPayroll paid by bank upload: mark-paid races');
  const run2 = (await hr.c('POST', '/payroll', { period: '2026-01' })).data;
  await fin.c('POST', `/payroll/${run2.id}/approve`);
  const marks = await Promise.all([...Array.from({ length: 15 }, () => fin.c('POST', `/payroll/${run2.id}/mark-paid`, { paidOn: today, method: 'bank_upload' })), fin.c('POST', `/payroll/${run2.id}/pay-paystack`)]);
  rows = await one('SELECT COUNT(*) AS n FROM finance_entries WHERE request_id = ?', [`payroll-${run2.id}-salaries`]);
  const transfersForRun2 = fakePaystack.state.transfers.filter((t) => run2.items.some((i) => i.transfer_reference === t.reference)).length;
  check('15 "Mark as paid" + 1 "Pay with Paystack" at once: paid one way, booked once', Number(rows.n) === 1 && transfersForRun2 === 0, { n: rows.n, transfersForRun2, s: statuses(marks) });

  // ================================================================
  console.log('\nSalary advances & loans');
  await owner('PATCH', `/employees/${staff.id}`, { managerId: hr.id });
  const adv = await times(N, () => staff.c('POST', '/requests', { type: 'advance', amount: 10000, reason: 'Transport' }));
  rows = await one("SELECT COUNT(*) AS n FROM staff_requests WHERE employee_id = ? AND type = 'advance'", [staff.id]);
  check(`${N} advance requests at once: only one is opened`, Number(rows.n) === 1, { n: rows.n, s: statuses(adv) });
  const limits = (await staff.c('GET', '/requests/limits')).data;
  const loanEach = Math.floor((limits.loan.maxKobo / 100) * 0.6);
  const loans = await times(N, () => staff.c('POST', '/requests', { type: 'loan', amount: loanEach, reason: 'Rent' }));
  rows = await one("SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo),0) AS total FROM staff_requests WHERE employee_id = ? AND type = 'loan' AND status <> 'cancelled'", [staff.id]);
  check(`${N} loan requests at once (each 60% of the limit): the limit is never exceeded`, Number(rows.total) <= limits.loan.maxKobo, { n: rows.n, total: rows.total, max: limits.loan.maxKobo, s: statuses(loans) });
  const advId = adv.find((x) => x.status === 201)?.data.id;
  // Step 1: the line manager (Hauwa) endorses: 20 clicks at once, the first one counts
  const endorses = await times(20, () => hr.c('PATCH', `/requests/${advId}/decision`, { decision: 'approved' }));
  let advRow = await one('SELECT status, endorsed_at FROM staff_requests WHERE id = ?', [advId]);
  const [[endorseApprovals]] = await pool.query("SELECT COUNT(*) AS n FROM approvals WHERE kind = 'loan_approve' AND entity_id = ?", [advId]);
  check('20 "endorse" clicks at once: endorsed once, sent to Finance once', endorses.filter((x) => x.status === 200).length === 1 && advRow.endorsed_at && advRow.status === 'pending' && Number(endorseApprovals.n) === 1, { s: statuses(endorses), n: endorseApprovals.n });
  // Step 2: Finance approves or rejects: 20 clicks at once
  const decisions = await times(20, (i) => fin.c('PATCH', `/requests/${advId}/decision`, { decision: i % 2 ? 'approved' : 'rejected' }));
  advRow = await one('SELECT status FROM staff_requests WHERE id = ?', [advId]);
  check('20 approve/reject clicks at once (Finance): decided exactly once', decisions.filter((x) => x.status === 200).length === 1 && ['approved', 'rejected'].includes(advRow.status), { s: statuses(decisions), status: advRow.status });
  if (advRow.status === 'approved') {
    const outs = await times(15, () => hr.c('POST', `/requests/${advId}/paid-out`));
    check('15 "paid out" clicks at once: paid out once', outs.filter((x) => x.status === 200).length === 1, statuses(outs));
  }

  // ================================================================
  console.log('\nLeave');
  const bal = (await staff.c('GET', '/me/leave')).data.balances.find((b) => b.name === 'Annual leave');
  // n days ahead, moved on to a weekday (leave can't be booked on a weekend)
  const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); while ([0, 6].includes(d.getDay())) d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10); };
  const sameDays = await times(N, () => staff.c('POST', '/me/leave', { leaveTypeId: bal.leaveTypeId, startDate: day(30), endDate: day(30) }));
  rows = await one("SELECT COUNT(*) AS n FROM leave_requests WHERE employee_id = ? AND start_date = ? AND status IN ('pending','approved')", [staff.id, day(30)]);
  check(`${N} identical leave requests at once: one booked`, Number(rows.n) === 1, { n: rows.n, s: statuses(sameDays) });
  // Many different weeks at once, each a full week: the year's balance must hold
  const weeks = await times(N, (i) => staff.c('POST', '/me/leave', { leaveTypeId: bal.leaveTypeId, startDate: day(40 + i * 7), endDate: day(44 + i * 7) }));
  const [[used]] = await pool.query(
    "SELECT COALESCE(SUM(days),0) AS days FROM leave_requests WHERE employee_id = ? AND leave_type_id = ? AND status IN ('pending','approved') AND YEAR(start_date) = YEAR(?)",
    [staff.id, bal.leaveTypeId, day(40)]
  );
  check(`${N} different leave requests at once: never more than the balance`, Number(used.days) <= bal.entitled + (bal.carriedOver || 0), { used: used.days, balance: bal, s: statuses(weeks) });

  console.log('\nTeam chat under load');
  const uidOf = async (email) => Number((await one('SELECT id FROM users WHERE email = ?', [email])).id);
  const staffUid = await uidOf(`staff${stamp}@stress.ng`);
  const hrUid = await uidOf(`hr${stamp}@stress.ng`);
  const opens = await times(N, (i) => (i % 2 ? staff.c('POST', '/chat/dm', { userIds: [hrUid] }) : hr.c('POST', '/chat/dm', { userIds: [staffUid] })));
  const dmIds = new Set(opens.map((x) => x.data.id));
  check(`${N} “message” clicks from both sides at once: one conversation`, dmIds.size === 1 && opens.every((x) => x.status === 200), { ids: [...dmIds], s: statuses(opens) });
  const chatDm = [...dmIds][0];
  const sends = await times(N, (i) => staff.c('POST', `/chat/conversations/${chatDm}/messages`, { body: `message ${i}` }));
  const saved = Number((await one('SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id = ?', [chatDm])).n);
  const hrUnread = (await hr.c('GET', '/chat/unread')).data;
  check(`${N} messages sent at once: all saved, Hauwa has 1 conversation unread`, sends.every((x) => x.status === 201) && saved === N && hrUnread.conversations === 1, { saved, hrUnread, s: statuses(sends) });
  const target = sends[0].data.id;
  const likes = await times(N, () => hr.c('PUT', `/chat/messages/${target}/reactions`, { emoji: '🔥', on: true }));
  const likeRows = Number((await one('SELECT COUNT(*) AS n FROM chat_reactions WHERE message_id = ?', [target])).n);
  check(`${N} identical reactions at once: counted once`, likeRows === 1 && likes.every((x) => x.status === 200), { likeRows, s: statuses(likes) });
  const chatChannels = await times(20, () => owner('POST', '/chat/channels', { name: 'all hands' }));
  check('20 “create #all-hands” at once: one channel', chatChannels.filter((x) => x.status === 201).length === 1, statuses(chatChannels));
  const { syncAutoChannels } = await import('../src/services/chatService.js');
  await Promise.all(Array.from({ length: 10 }, () => syncAutoChannels(orgA, { force: true })));
  const [dupAuto] = await pool.query('SELECT auto_key, COUNT(*) AS n FROM chat_conversations WHERE organization_id = ? AND auto_key IS NOT NULL GROUP BY auto_key HAVING n > 1', [orgA]);
  check('automatic channels synced 10 times at once: never doubled', dupAuto.length === 0, dupAuto);

  console.log('\nAttendance queries under load');
  const aq = await import('../src/services/attendanceQueryService.js');
  const lateNight = new Date(); lateNight.setHours(23, 30, 0, 0);
  const qRuns = await Promise.all(Array.from({ length: 10 }, () => aq.runQueries(lateNight, { since: lateNight.toISOString().slice(0, 10), orgIds: [orgA] })));
  const qMade = qRuns.reduce((t, x) => t + x.created, 0);
  const qRows = Number((await one('SELECT COUNT(*) AS n FROM attendance_queries WHERE organization_id = ?', [orgA])).n);
  check('10 query runs at once: each missed day asked about once', qMade === qRows, { qMade, qRows });
  await pool.query("UPDATE attendance_queries SET explain_by = NOW() - INTERVAL 1 MINUTE WHERE organization_id = ?", [orgA]);
  const closes = await Promise.all(Array.from({ length: 10 }, () => aq.closeOverdue()));
  const unexplained = Number((await one("SELECT COUNT(*) AS n FROM attendance_queries WHERE organization_id = ? AND status = 'unexplained'", [orgA])).n);
  check('10 deadline runs at once: each closed once', closes.reduce((t, x) => t + x, 0) === unexplained && unexplained === qRows, { closes, unexplained, qRows });

  console.log('\nApprovals: inbox clicks, reminders & escalation');
  const leaveId = (await one("SELECT id FROM leave_requests WHERE employee_id = ? AND status = 'pending' ORDER BY id LIMIT 1", [staff.id])).id;
  const leaveApproval = (await hr.c('GET', '/approvals')).data.find((a) => a.kind === 'leave' && a.entityId === leaveId);
  const inboxClicks = await times(20, (i) => hr.c('POST', `/approvals/${leaveApproval.id}/decide`, { decision: i % 2 ? 'approved' : 'rejected' }));
  const leaveNow = await one('SELECT status FROM leave_requests WHERE id = ?', [leaveId]);
  check('20 approve/decline clicks at once from the inbox: decided once', inboxClicks.filter((x) => x.status === 200).length === 1 && ['approved', 'rejected'].includes(leaveNow.status), { s: statuses(inboxClicks), status: leaveNow.status });
  // Everything still waiting is now "25 hours old", then "73 hours old": 10 scheduler runs at once
  const { runReminders } = await import('../src/services/approvalService.js');
  await pool.query("UPDATE approvals SET assigned_at = NOW() - INTERVAL 25 HOUR WHERE organization_id = ? AND status = 'pending'", [orgA]);
  const waitingCount = Number((await one("SELECT COUNT(*) AS n FROM approvals WHERE organization_id = ? AND status = 'pending'", [orgA])).n);
  const runs = await Promise.all(Array.from({ length: 10 }, () => runReminders()));
  const reminded = Number((await one("SELECT COUNT(*) AS n FROM approvals WHERE organization_id = ? AND reminded_at IS NOT NULL", [orgA])).n);
  check(`10 reminder runs at once: each of the ${waitingCount} waiting approvals reminded once`, reminded === waitingCount && runs.reduce((s, x) => s + x.reminded, 0) >= waitingCount, { reminded, waitingCount });
  await pool.query("UPDATE approvals SET assigned_at = NOW() - INTERVAL 73 HOUR WHERE organization_id = ? AND status = 'pending'", [orgA]);
  await Promise.all(Array.from({ length: 10 }, () => runReminders()));
  const movedRows = Number((await one("SELECT COUNT(*) AS n FROM approvals WHERE organization_id = ? AND status = 'moved'", [orgA])).n);
  const [dupLive] = await pool.query("SELECT live_key, COUNT(*) AS n FROM approvals WHERE organization_id = ? AND status = 'pending' GROUP BY live_key HAVING n > 1", [orgA]);
  check('10 escalation runs at once: each moved up once, never two live copies', movedRows <= waitingCount && dupLive.length === 0, { movedRows, waitingCount, dupLive });

  // ================================================================
  console.log('\nBilling: paying for a plan');
  const B = await signUp('Bello', `bossb${stamp}@stress.ng`, 'business');
  const bossB = B.c;
  const orgB = B.session.organization.id;
  r = await bossB('POST', '/billing/checkout', { plan: 'business', interval: 'monthly' });
  const ref = r.data.reference;
  fakePaystack.pay(ref);
  const verifies = await times(N, () => bossB('POST', '/billing/verify', { reference: ref }));
  rows = await one("SELECT COUNT(*) AS n FROM billing_payments WHERE reference = ? AND status = 'paid'", [ref]);
  const subB = (await bossB('GET', '/billing')).data.subscription;
  check(`${N} "verify payment" calls at once: the payment is applied once`, Number(rows.n) === 1 && subB.daysLeft >= 27 && subB.daysLeft <= 31, { n: rows.n, daysLeft: subB.daysLeft, s: statuses(verifies) });
  check('…every caller sees it as paid', verifies.every((x) => x.data.status === 'paid'), verifies.map((x) => x.data.status));
  const [[subRow]] = await pool.query('SELECT * FROM subscriptions WHERE organization_id = ?', [orgB]);
  const signed = (payload, key = BILLING_KEY) => {
    const text = JSON.stringify(payload);
    return fetch(`${BASE}/webhooks/paystack-billing`, { method: 'POST', headers: { 'x-paystack-signature': crypto.createHmac('sha512', key).update(text).digest('hex'), 'Content-Type': 'application/json' }, body: text });
  };
  const renewal = fakePaystack.renew(subRow.paystack_subscription_code);
  const hooks = await times(20, () => signed(renewal));
  rows = await one("SELECT COUNT(*) AS n FROM billing_payments WHERE organization_id = ? AND kind = 'auto_renewal'", [orgB]);
  const subAfter = (await bossB('GET', '/billing')).data.subscription;
  check('the same renewal webhook 20 times at once: one month added', Number(rows.n) === 1 && subAfter.daysLeft >= 55 && subAfter.daysLeft <= 62, { n: rows.n, daysLeft: subAfter.daysLeft, s: hooks.map((h) => h.status) });

  // ================================================================
  console.log('\nOne company can never reach another’s data');
  const annA = (await owner('POST', '/announcements', { audienceType: 'company', title: 'Secret', body: 'Company A only' })).data.id;
  const resA = (await owner('POST', '/resources', { kind: 'document', audienceType: 'company', title: 'A handbook', body: '<p>A only</p>' })).data.id;
  const taskA = (await owner('POST', '/tasks', { title: 'A task', assigneeIds: [staff.id] })).data?.id;
  const advRowAll = await one('SELECT id FROM staff_requests WHERE employee_id = ? LIMIT 1', [staff.id]);
  const leaveRow = await one('SELECT id FROM leave_requests WHERE employee_id = ? LIMIT 1', [staff.id]);
  const entryRow = await one('SELECT id FROM finance_entries WHERE organization_id = ? LIMIT 1', [orgA]);
  const slipRow = await one('SELECT id FROM payroll_items WHERE run_id = ? LIMIT 1', [run.id]);
  const probes = [
    ['GET', `/invoices/${inv}`], ['PUT', `/invoices/${inv}`, { customerId: cust, items: [{ description: 'x', quantity: 1, unitPrice: 1 }] }],
    ['POST', `/invoices/${inv2}/payments`, { amount: 1, paidOn: today, requestId: `x-${stamp}-probe` }], ['DELETE', `/invoices/${inv}`],
    ['GET', `/customers/${cust}`], ['PATCH', `/customers/${cust}`, { name: 'Hacked' }], ['DELETE', `/customers/${cust}`],
    ['GET', `/employees/${staff.id}`], ['PATCH', `/employees/${staff.id}`, { jobTitle: 'Hacked' }], ['GET', `/employees/${staff.id}/pay`],
    ['PUT', `/employees/${staff.id}/pay`, payBody(1, 'Hacked')], ['POST', `/employees/${staff.id}/exit`, {}],
    ['GET', `/payroll/${run.id}`], ['POST', `/payroll/${run2.id}/approve`], ['GET', `/payroll/payslips/${slipRow.id}`],
    ['GET', `/requests/${advRowAll.id}`], ['PATCH', `/requests/${advRowAll.id}/decision`, { decision: 'approved' }],
    ['PATCH', `/leave/${leaveRow.id}/review`, { decision: 'approved' }], ['DELETE', `/finance/entries/${entryRow.id}`],
    ['POST', `/approvals/${(await one('SELECT id FROM approvals WHERE organization_id = ? ORDER BY id DESC LIMIT 1', [orgA])).id}/decide`, { decision: 'approved' }],
    ['PATCH', `/announcements/${annA}`, { isPinned: true }], ['DELETE', `/announcements/${annA}`], ['GET', `/announcements/${annA}/readers`],
    ['PATCH', `/resources/${resA}`, { body: '<p>Hacked</p>' }], ['DELETE', `/resources/${resA}`],
    ['GET', `/chat/conversations/${chatDm}`], ['GET', `/chat/conversations/${chatDm}/messages`], ['POST', `/chat/conversations/${chatDm}/messages`, { body: 'hi' }],
    ['POST', `/chat/conversations/${chatDm}/read`, { messageId: target }], ['PUT', `/chat/messages/${target}/reactions`, { emoji: '👀', on: true }],
    ['PATCH', `/chat/messages/${target}`, { body: 'Hacked' }], ['DELETE', `/chat/messages/${target}`], ['PUT', `/chat/messages/${target}/pin`, { on: true }],
    ['POST', '/chat/dm', { userIds: [staffUid] }],
    ...(taskA ? [['GET', `/tasks/${taskA}`], ['PATCH', `/tasks/${taskA}`, { title: 'Hacked' }]] : []),
  ];
  const leaks = [];
  for (const [method, path, body] of probes) {
    const res = await bossB(method, path, body);
    if (![401, 403, 404, 422].includes(res.status)) leaks.push([method, path, res.status]);
    // and the reply never carries company A's data
    if (/Company A only|A handbook|Kano Traders|Chidi/.test(JSON.stringify(res.data))) leaks.push([method, path, 'data in reply']);
  }
  check(`${probes.length} attempts by company B on company A’s records are all refused`, leaks.length === 0, leaks);
  r = await owner('GET', `/customers/${cust}`);
  check('…and nothing in company A changed', r.data.name === 'Kano Traders', r.data.name);
  r = await bossB('GET', '/invoices');
  check('company B’s lists show none of company A’s data', !JSON.stringify(r.data).includes('Kano Traders'), r.status);

  // ================================================================
  console.log('\nEvery API route refuses someone who isn’t logged in');
  const routes = [];
  const walk = (stack, prefix) => {
    for (const l of stack) {
      if (l.route) for (const m of Object.keys(l.route.methods)) routes.push([m.toUpperCase(), prefix + l.route.path]);
      else if (l.name === 'router' && l.handle.stack) walk(l.handle.stack, prefix + l.regexp.source.replace('^\\', '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/'));
    }
  };
  walk(app._router.stack, '');
  // Meant to work without logging in: sign-up / log-in, invites, the public invoice link,
  // the website, Paystack webhooks, the super-admin log-in, plan prices, the mail sign-in return
  const PUBLIC = [/^\/api\/health$/, /^\/api\/webhooks\//, /^\/api\/admin\/auth\//, /^\/api\/site\//, /^\/api\/auth\/(register|login|verify-otp|select-organization|resend-otp|forgot-password|reset-password|logout)$/,
    /^\/api\/invites\//, /^\/api\/public\//, /^\/api\/billing\/(plans|config)$/, /^\/api\/mail\/oauth\//];
  const anonymous = client();
  const open = [];
  for (const [method, path] of routes) {
    if (PUBLIC.some((re) => re.test(path))) continue;
    const res = await anonymous(method, path.replace(/^\/api/, '').replace(/:(\w+)/g, '1'), method === 'GET' ? undefined : {});
    if (res.status !== 401) open.push([method, path, res.status]);
  }
  check(`all ${routes.length - routes.filter(([, p]) => PUBLIC.some((re) => re.test(p))).length} private API routes answer 401 when logged out`, open.length === 0, open);

  // ================================================================
  console.log('\nA burst of everyday traffic');
  const paths = ['/dashboard', '/invoices', '/employees', '/auth/me', '/customers', '/notifications', '/announcements', '/attendance/monthly'];
  const callers = [owner, hr.c, fin.c, staff.c];
  const latencies = [];
  const results = [];
  const total = 1200;
  let next = 0;
  const started = Date.now();
  await Promise.all(Array.from({ length: 60 }, async () => {
    while (next < total) {
      const i = next++;
      const t0 = performance.now();
      const res = await callers[i % callers.length]('GET', paths[i % paths.length]);
      latencies.push(performance.now() - t0);
      results.push(res.status);
    }
  }));
  latencies.sort((a, b) => a - b);
  const p = (q) => Math.round(latencies[Math.floor(latencies.length * q)]);
  const errors5xx = results.filter((s) => s >= 500).length;
  const secs = (Date.now() - started) / 1000;
  console.log(`    ${total} requests, 60 at a time, ${Math.round(total / secs)} req/s · p50 ${p(0.5)} ms · p95 ${p(0.95)} ms · p99 ${p(0.99)} ms`);
  check('no server errors under load', errors5xx === 0, statuses(results.map((s) => ({ status: s }))));
  check('95% of requests answer within 1.5 seconds (local database)', p(0.95) < 1500, p(0.95));
  // Writes and reads mixed, more than the 10 database connections at once
  const mixed = await times(100, (i) => (i % 2 ? owner('GET', '/dashboard') : owner('POST', '/finance/entries', { type: 'expense', categoryId: rent.id, amount: 10, entryDate: today, description: `Mixed ${i}`, requestId: `mixed-${stamp}-${i}` })));
  check('100 mixed reads & writes at once (10 DB connections): all succeed', mixed.every((x) => [200, 201].includes(x.status)), statuses(mixed));
} catch (err) {
  failed += 1;
  console.error('\n✖ Stress test crashed:', err);
} finally {
  console.log(`\n${passed} passed, ${failed} failed\n`);
  server.close();
  fakePaystack.server.close();
  await pool.end();
  process.exit(failed ? 1 : 0);
}
