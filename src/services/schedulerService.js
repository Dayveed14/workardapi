import { processEndings } from './offboardingService.js';
import * as blogModel from '../models/blogModel.js';
import { requestRebuild } from './deployHookService.js';
import { deleteOldRead } from '../models/notificationModel.js';
import { escalateUnansweredFlags } from './attendanceService.js';
import { pool } from '../config/db.js';
import * as taskModel from '../models/taskModel.js';
import { generateRecurringTasks } from './taskService.js';
import { sendEmail, taskDigestEmail } from './emailService.js';
import { env } from '../config/env.js';
import { toDateString } from '../utils/dates.js';
import { remindHolidaysStarting } from './organizationService.js';
import { remindMissed } from './reportService.js';
import { runDaily as phoneDaily } from './phoneService.js';
import { runDaily as callsDaily } from './callService.js';
import { runReminders as approvalReminders } from './approvalService.js';
import { emailUnreadMentions, deleteExpired as deleteOldChat } from './chatJobService.js';
import { runQueries as queryMissedDays, closeOverdue as closeOverdueQueries } from './attendanceQueryService.js';

// ============================================================
// DAILY JOBS
//   1. make today's tasks from repeating tasks   (every check   safe to repeat)
//   2. email each person their tasks due/overdue (once per working day, after 7am)
//
// server.js runs `runDailyJobs()` at start-up and every 15 minutes.
// On hosts where the server sleeps (e.g. Render free), also call
//   POST /api/jobs/daily   with header  x-cron-secret: <CRON_SECRET>
// from a free cron service (cron-job.org) every morning.
// ============================================================

// Records that a job ran today. Returns false if it already did (on this or another server).
async function claimToday(jobName, today) {
  const [result] = await pool.query('INSERT IGNORE INTO job_runs (job_name, run_date) VALUES (?, ?)', [jobName, today]);
  return result.affectedRows === 1;
}

export async function sendTaskDigests(today = toDateString()) {
  const rows = await taskModel.listDueForDigest(today);

  // Group by person
  const people = new Map();
  for (const row of rows) {
    if (!row.email) continue;
    if (!people.has(row.employee_id)) people.set(row.employee_id, { ...row, dueToday: [], overdue: [] });
    const person = people.get(row.employee_id);
    (row.due_date < today ? person.overdue : person.dueToday).push(row);
  }

  let sent = 0;
  for (const p of people.values()) {
    try {
      await sendEmail({
        to: p.email,
        ...taskDigestEmail({
          firstName: p.first_name,
          businessName: p.organization_name,
          dueToday: p.dueToday,
          overdue: p.overdue,
          link: `${env.clientUrls[0]}/tasks`,
        }),
      });
      sent += 1;
    } catch (err) {
      console.error('Digest email failed:', err.message);
    }
  }
  return sent;
}

let lastBlogCheck = new Date();

export async function runDailyJobs(now = new Date()) {
  const today = toDateString(now);
  const result = { recurringCreated: 0, flagsEscalated: 0, digestsSent: null };

  // Approvals not acted on: 24h reminders, 3-day escalation (every run; each happens once)
  result.approvals = await approvalReminders(now);

  // Attendance: no clock-in 2 hours after start / no clock-out → asked why; no answer in 24h → unexplained
  result.attendanceQueries = await queryMissedDays(now);
  result.unexplained = await closeOverdueQueries(now);

  // Chat: emails for messages unread for 30 minutes (every run); old messages deleted (once a day)
  result.chatEmails = await emailUnreadMentions(now);
  if (await claimToday('chat_retention', today)) result.chatDeleted = await deleteOldChat(now);

  result.recurringCreated = await generateRecurringTasks(today);
  // Flagged clock-ins nobody explained within 24 hours go to managers
  result.flagsEscalated = await escalateUnansweredFlags(now);
  // People whose last day (or 24-hour exit) has passed leave: their log-in stops
  result.offboardingsEnded = await processEndings();
  // Read notifications older than 90 days are cleared
  result.notificationsCleared = await deleteOldRead(90);
  // Scheduled blog posts that went live since the last run → rebuild the website
  const wentLive = await blogModel.wentLiveSince(lastBlogCheck);
  lastBlogCheck = now;
  if (wentLive) result.websiteRebuild = requestRebuild('scheduled blog post went live');

  // Holidays starting tomorrow → everyone gets a reminder (once per holiday)
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  result.holidayReminders = await remindHolidaysStarting(toDateString(tomorrow));

  // Reports nobody sent yesterday → a reminder to each person + one line to their manager (once a day)
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (now.getHours() >= 7 && (await claimToday('report_reminders', today))) {
    result.reportReminders = await remindMissed(toDateString(yesterday));
  }

  // Business Phone: renew add-ons from the wallet, retry numbers, close stuck calls, delete
  // recordings past each company's keep-for period (once a day)
  if (await claimToday('phone_daily', today)) {
    result.phone = { ...(await phoneDaily(today)), ...(await callsDaily()) };
  }

  const weekday = now.getDay();
  const isWorkingDay = weekday !== 0 && weekday !== 6;
  // The task email goes out from 7am; if the server only wakes after 6pm, skip it (the
  // next working day's covers it) rather than send "today's tasks" at night
  if (isWorkingDay && now.getHours() >= 7 && now.getHours() < 18 && (await claimToday('task_digest', today))) {
    result.digestsSent = await sendTaskDigests(today);
  }
  return result;
}

// Started from server.js (not during tests)
export function startScheduler() {
  const run = () =>
    runDailyJobs()
      .then((r) => {
        if (r.recurringCreated || r.digestsSent) console.log('⏰ Daily jobs:', r);
      })
      .catch((err) => console.error('Daily jobs failed:', err.message));
  run();
  setInterval(run, 15 * 60 * 1000);
}
