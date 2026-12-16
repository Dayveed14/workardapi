import { Resend } from 'resend';
import { env } from '../config/env.js';
import AppError from '../utils/AppError.js';

const resend = env.resend.apiKey ? new Resend(env.resend.apiKey) : null;

// In development without Resend, emails are kept here (the smoke test reads codes from it)
export const devOutbox = [];

// Sends an email through Resend.
// In development without RESEND_API_KEY, the email is printed to the console instead
// so you can still copy the code and test.
// replyTo (optional): where the recipient's reply goes, e.g. a super admin's own inbox
export async function sendEmail({ to, subject, html, text, replyTo }) {
  if (!resend) {
    if (env.isProd) throw new AppError(500, 'Email is not configured');
    console.log(`\n📧 [DEV EMAIL] To: ${to}${replyTo ? ` (replies to ${replyTo})` : ''}\n   Subject: ${subject}\n   ${text}\n`);
    devOutbox.push({ to, subject, text, replyTo });
    return;
  }

  const { error } = await resend.emails.send({ from: env.resend.from, to, subject, html, text, ...(replyTo ? { replyTo } : {}) });
  if (error) {
    console.error('Resend error:', error);
    throw new AppError(502, 'We could not send the email. Please try again.');
  }
}

// ---------- Templates ----------
// Names typed by users go into HTML, so escape them (stops HTML/script injection in emails)
const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function layout(content) {
  return `
  <div style="font-family:Arial,Helvetica,sans-serif;background:#f8fafc;padding:32px 16px">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb">
      <div style="background:#0f172a;padding:20px 28px">
        <span style="color:#ffffff;font-size:20px;font-weight:bold">Work<span style="color:#10b981">ard</span></span>
      </div>
      <div style="padding:28px;color:#0f172a;font-size:15px;line-height:1.6">${content}</div>
    </div>
    <p style="text-align:center;color:#94a3b8;font-size:12px;margin-top:16px">Run Your Business. Grow Smarter.</p>
  </div>`;
}

const PURPOSE_TEXT = {
  signup: { subject: 'Verify your Workard account', intro: 'Use this code to verify your email and finish creating your account.' },
  login: { subject: 'Your Workard login code', intro: 'Use this code to finish logging in.' },
  reset: { subject: 'Reset your Workard password', intro: 'Use this code to reset your password.' },
  admin: { subject: 'Your Workard admin login code', intro: 'Use this code to finish logging in to the Workard admin area.' },
};

export function otpEmail(code, purpose) {
  const { subject, intro } = PURPOSE_TEXT[purpose];
  return {
    subject,
    text: `${intro} Your code is ${code}. It expires in 10 minutes.`,
    html: layout(`
      <p>${intro}</p>
      <p style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:24px 0;color:#2563eb">${code}</p>
      <p style="color:#64748b">This code expires in 10 minutes. If you didn't request it, you can ignore this email.</p>`),
  };
}

export function inviteEmail({ organizationName, firstName, link }) {
  return {
    subject: `You've been invited to join ${organizationName} on Workard`,
    text: `Hi ${firstName}, ${organizationName} has invited you to Workard. Accept here: ${link} (expires in 7 days)`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(organizationName)}</strong> has invited you to Workard, where you'll clock in, request leave and see your records.</p>
      <p style="margin:28px 0">
        <a href="${link}" style="background:#2563eb;color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">Accept invitation</a>
      </p>
      <p style="color:#64748b">This link expires in 7 days.</p>`),
  };
}

export function invoiceEmail({ businessName, customerName, invoiceNumber, amount, dueDate, link, logoUrl, brandColor }) {
  // The business's own logo (only a real https link   email apps block data: images) and colour
  const logo = logoUrl?.startsWith('https://')
    ? `<p style="margin:0 0 18px"><img src="${esc(logoUrl)}" alt="${esc(businessName)}" style="max-height:56px;max-width:200px"></p>`
    : '';
  const colour = /^#[0-9a-f]{6}$/i.test(brandColor || '') ? brandColor : '#2563eb';
  return {
    subject: `Invoice ${invoiceNumber} from ${businessName}`,
    text: `Hello ${customerName}, ${businessName} has sent you invoice ${invoiceNumber} for ${amount}, due ${dueDate}. View it here: ${link}`,
    html: layout(`
      ${logo}
      <p>Hello ${esc(customerName)},</p>
      <p><strong>${esc(businessName)}</strong> has sent you invoice <strong>${esc(invoiceNumber)}</strong>.</p>
      <table style="width:100%;margin:20px 0;border-collapse:collapse">
        <tr><td style="padding:8px 0;color:#64748b">Amount due</td><td style="padding:8px 0;text-align:right;font-size:20px;font-weight:bold">${amount}</td></tr>
        <tr><td style="padding:8px 0;color:#64748b">Due date</td><td style="padding:8px 0;text-align:right">${dueDate}</td></tr>
      </table>
      <p style="margin:28px 0">
        <a href="${link}" style="background:${colour};color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">View invoice</a>
      </p>
      <p style="color:#64748b">Payment details are on the invoice.</p>`),
  };
}

export function payslipEmail({ firstName, businessName, period, link }) {
  const [y, m] = period.split('-').map(Number);
  const month = new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  return {
    subject: `Your ${month} payslip from ${businessName}`,
    text: `Hi ${firstName}, your payslip for ${month} is ready. View it here: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>Your payslip for <strong>${month}</strong> from <strong>${esc(businessName)}</strong> is ready.</p>
      <p style="margin:28px 0">
        <a href="${link}" style="background:#2563eb;color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">View payslip</a>
      </p>
      <p style="color:#64748b">For your privacy, the amounts are only shown after you log in.</p>`),
  };
}

const button = (link, label) =>
  `<p style="margin:28px 0"><a href="${link}" style="background:#2563eb;color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">${label}</a></p>`;

const PRIORITY_TEXT = { urgent: 'Urgent', high: 'High priority', normal: '', low: '' };

export function taskAssignedEmail({ firstName, assignedBy, title, dueDate, priority, link }) {
  const due = dueDate ? `: due ${dueDate}` : '';
  const tag = PRIORITY_TEXT[priority] ? ` (${PRIORITY_TEXT[priority]})` : '';
  return {
    subject: `New task: ${title}${tag}`,
    text: `Hi ${firstName}, ${assignedBy} gave you a task: "${title}"${due}. Open it here: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(assignedBy)}</strong> gave you a task${esc(tag)}:</p>
      <p style="font-size:17px;font-weight:bold;margin:16px 0">${esc(title)}</p>
      ${dueDate ? `<p style="color:#64748b">Due ${esc(dueDate)}</p>` : ''}
      ${button(link, 'Open task')}`),
  };
}

// "Good morning" / "Good afternoon" / "Good evening" for the time it's actually sent (Lagos
// time, see APP_TIMEZONE). The daily jobs run whenever the server is awake, so a "morning"
// email can go out later in the day.
export function greeting(now = new Date()) {
  const hour = now.getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

// One email per person each working day: what's due today and what's late
export function taskDigestEmail({ firstName, businessName, dueToday, overdue, link, now = new Date() }) {
  const list = (tasks) =>
    `<ul style="padding-left:18px;margin:8px 0 16px">${tasks.map((t) => `<li>${esc(t.title)}</li>`).join('')}</ul>`;
  const parts = [];
  if (dueToday.length) parts.push(`${dueToday.length} due today`);
  if (overdue.length) parts.push(`${overdue.length} overdue`);
  return {
    subject: `Your tasks today: ${parts.join(', ')}`,
    text: `Hi ${firstName}, you have ${parts.join(' and ')} at ${businessName}. ${[...overdue, ...dueToday].map((t) => `- ${t.title}`).join(' ')} See them: ${link}`,
    html: layout(`
      <p>${greeting(now)} ${esc(firstName)},</p>
      ${overdue.length ? `<p style="margin-bottom:0;color:#dc2626"><strong>Overdue</strong></p>${list(overdue)}` : ''}
      ${dueToday.length ? `<p style="margin-bottom:0"><strong>Due today</strong></p>${list(dueToday)}` : ''}
      ${button(link, 'Open my tasks')}
      <p style="color:#64748b">${esc(businessName)} · sent by Workard each working day.</p>`),
  };
}

export function reviewEmail({ firstName, businessName, period, stage, link }) {
  const TEXT = {
    self_review: { subject: `Your ${period} review: please rate yourself`, body: 'Your performance review has started. Please rate yourself first.' },
    acknowledgement: { subject: `Your ${period} review is ready`, body: 'Your manager has finished your performance review. Please read it and confirm.' },
  };
  const t = TEXT[stage];
  return {
    subject: t.subject,
    text: `Hi ${firstName}, ${t.body} (${businessName}) ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>${t.body}</p>
      ${button(link, 'Open review')}
      <p style="color:#64748b">${esc(businessName)}</p>`),
  };
}

export function onboardingEmail({ firstName, businessName, itemCount, hasLogin, link }) {
  const next = hasLogin
    ? 'Log in to see your checklist and tick things off as you go.'
    : 'Accept your Workard invitation first (check your inbox), then you’ll see your checklist.';
  return {
    subject: `Welcome to ${businessName}: your onboarding checklist`,
    text: `Hi ${firstName}, welcome to ${businessName}! You have ${itemCount} onboarding steps to complete. ${next} ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>Welcome to <strong>${esc(businessName)}</strong>! We’ve prepared <strong>${itemCount} onboarding steps</strong> to help you settle in.</p>
      <p>${next}</p>
      ${button(link, 'Open my checklist')}`),
  };
}

// ---------- Flagged clock-ins ----------
export function flagForEmployeeEmail({ firstName, reason, deadline, link }) {
  return {
    subject: 'Your clock-in was flagged. Please explain within 24 hours',
    text: `Hi ${firstName}, your clock-in today was flagged: ${reason}. Accept or dispute it with a short reason before ${deadline}, then it goes to your manager. ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>Your clock-in today was flagged:</p>
      <p style="padding:10px 14px;background:#fffbeb;border-radius:8px;color:#92400e">${esc(reason)}</p>
      <p>Please <strong>accept or dispute</strong> it with a short reason before <strong>${esc(deadline)}</strong>. After that it goes to your manager for a decision.</p>
      ${button(link, 'Explain now')}`),
  };
}

// No clock-in (or no clock-out): the employee is asked why
export function attendanceQueryEmail({ firstName, kind, workDate, deadline, link }) {
  const missed = kind === 'no_clock_out' ? 'clock out' : 'clock in';
  return {
    subject: `You didn’t ${missed} on ${workDate}. Please explain within 24 hours`,
    text: `Hi ${firstName}, Workard has no ${kind === 'no_clock_out' ? 'clock-out' : 'clock-in'} for you on ${workDate}. Please tell us ${kind === 'no_clock_out' ? 'what time you left' : 'why'} before ${deadline}. Your line manager will review it. If there’s no answer it counts as an unexplained absence. ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>Workard has <strong>no ${kind === 'no_clock_out' ? 'clock-out' : 'clock-in'}</strong> for you on <strong>${esc(workDate)}</strong>.</p>
      <p>Please ${kind === 'no_clock_out' ? 'tell us what time you left' : 'tell us why'} before <strong>${esc(deadline)}</strong>. Your line manager will review it.</p>
      ${kind === 'no_clock_in' ? '<p style="color:#92400e">If there’s no answer by then, it counts as an unexplained absence.</p>' : ''}
      ${button(link, 'Explain now')}`),
  };
}

// No answer to a query: the line manager and HR are told
export function absenceUnexplainedEmail({ firstName, employeeName, workDate, kind, link }) {
  const what = kind === 'no_clock_out' ? 'didn’t clock out' : 'didn’t clock in';
  return {
    subject: `Unexplained: ${employeeName} ${what} on ${workDate}`,
    text: `Hi ${firstName}, ${employeeName} ${what} on ${workDate} and didn’t explain within 24 hours. ${kind === 'no_clock_in' ? 'It now counts as an unexplained absence.' : ''} ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(employeeName)}</strong> ${what} on <strong>${esc(workDate)}</strong> and didn’t explain within 24 hours.</p>
      ${kind === 'no_clock_in' ? '<p>It now counts as an <strong>unexplained absence</strong>.</p>' : ''}
      ${button(link, 'See attendance')}`),
  };
}

export function flagForManagerEmail({ managerName, employeeName, workDate, reason, response, explanation, link }) {
  const said = {
    accept: `${employeeName} accepted the flag and explained:`,
    dispute: `${employeeName} disputes the flag:`,
    no_response: `${employeeName} did not respond within 24 hours.`,
  }[response];
  return {
    subject: `Flagged clock-in to review: ${employeeName} (${workDate})`,
    text: `Hi ${managerName}, ${employeeName}'s clock-in on ${workDate} was flagged (${reason}). ${said} ${explanation || ''} Review it: ${link}`,
    html: layout(`
      <p>Hi ${esc(managerName)},</p>
      <p><strong>${esc(employeeName)}</strong>'s clock-in on ${esc(workDate)} was flagged: ${esc(reason)}.</p>
      <p>${esc(said)}</p>
      ${explanation ? `<p style="padding:10px 14px;background:#f1f5f9;border-radius:8px">“${esc(explanation)}”</p>` : ''}
      ${button(link, 'Review clock-in')}`),
  };
}

export function flagDecisionEmail({ firstName, workDate, decision, note }) {
  const approved = decision === 'approved';
  return {
    subject: approved ? `Your clock-in on ${workDate} was accepted` : `Your clock-in on ${workDate} was rejected`,
    text: `Hi ${firstName}, your flagged clock-in on ${workDate} was ${decision}.${note ? ` Note: ${note}` : ''}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>Your flagged clock-in on <strong>${esc(workDate)}</strong> was <strong>${approved ? 'accepted: it counts as present' : 'rejected: it counts as absent'}</strong>.</p>
      ${note ? `<p style="color:#64748b">Note from your manager: ${esc(note)}</p>` : ''}`),
  };
}

export function invoiceAcceptedEmail({ firstName, businessName, invoiceNumber, customerName, signerName, note, link }) {
  return {
    subject: `${customerName} accepted invoice ${invoiceNumber}`,
    text: `Hi ${firstName}, ${signerName} (${customerName}) accepted and signed invoice ${invoiceNumber} from ${businessName}.${note ? ` Their note: "${note}"` : ''} View it: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(signerName)}</strong> (${esc(customerName)}) accepted and signed invoice <strong>${esc(invoiceNumber)}</strong>.</p>
      ${note ? `<p style="padding:10px 14px;background:#f1f5f9;border-radius:8px">“${esc(note)}”</p>` : ''}
      ${button(link, 'View invoice')}`),
  };
}

export function announcementEmail({ firstName, author, groupName, title, body, link }) {
  return {
    subject: `${title}, from ${author}`,
    text: `Hi ${firstName}, ${author} posted to ${groupName}: ${title}\n\n${body}\n\nReply on Workard: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(author)}</strong> posted to <strong>${esc(groupName)}</strong>:</p>
      <h2 style="margin:16px 0 8px;font-size:18px">${esc(title)}</h2>
      <p style="white-space:pre-line">${esc(body)}</p>
      ${button(link, 'Read & comment')}`),
  };
}

export function resourceEmail({ firstName, sender, title, message, link }) {
  return {
    subject: `${sender} sent you: ${title}`,
    text: `Hi ${firstName}, ${sender} sent you "${title}" on Workard.${message ? ` ${message}` : ''} Open it: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(sender)}</strong> sent you <strong>${esc(title)}</strong>.</p>
      ${message ? `<p style="white-space:pre-line">${esc(message)}</p>` : ''}
      ${button(link, 'Open it in Workard')}`),
  };
}

export function meetingInviteEmail({ firstName, organiser, title, when, link }) {
  return {
    subject: `Invitation: ${title} · ${when}`,
    text: `Hi ${firstName}, ${organiser} invited you to "${title}" on ${when}. Join from Workard: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(organiser)}</strong> invited you to a meeting:</p>
      <h2 style="margin:16px 0 4px;font-size:18px">${esc(title)}</h2>
      <p style="margin:0 0 16px;color:#475569">${esc(when)}</p>
      <p>Join from your browser in Workard: no app to install.</p>
      ${button(link, 'Open the meeting')}`),
  };
}

// ---------- Workard platform (super admin) ----------
export function adminInviteEmail({ firstName, invitedBy, link }) {
  return {
    subject: 'You’re now a Workard super admin',
    text: `Hi ${firstName}, ${invitedBy} added you as a Workard super admin. Set your password (link works for 3 days): ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(invitedBy)}</strong> added you as a <strong>Workard super admin</strong>.</p>
      <p><a href="${esc(link)}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Set your password</a></p>
      <p style="color:#64748b">The link works for 3 days. Each login also asks for a code sent to this email.</p>`),
  };
}

export function companySuspendedEmail({ firstName, organizationName, reason }) {
  return {
    subject: `${organizationName} has been suspended on Workard`,
    text: `Hi ${firstName}, ${organizationName}'s Workard account has been suspended. Reason: ${reason}. Reply to this email or write to hello@workard.com to sort it out.`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(organizationName)}</strong>’s Workard account has been suspended, so nobody in the company can use it for now.</p>
      <p style="background:#fef2f2;border-radius:8px;padding:12px 16px"><strong>Reason:</strong> ${esc(reason)}</p>
      <p>Write to <a href="mailto:hello@workard.com">hello@workard.com</a> and we’ll help sort it out. Your data is kept safe.</p>`),
  };
}

export function companyRestoredEmail({ firstName, organizationName, link }) {
  return {
    subject: `${organizationName} is back on Workard`,
    text: `Hi ${firstName}, ${organizationName}'s Workard account is active again: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>Good news: <strong>${esc(organizationName)}</strong>’s Workard account is active again. Everyone can log in as before.</p>
      <p><a href="${esc(link)}">Open Workard</a></p>`),
  };
}

export function platformAnnouncementEmail({ firstName, title, body, link }) {
  return {
    subject: title,
    text: `Hi ${firstName}, ${body} · ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <h2 style="font-size:18px;margin:0 0 12px">${esc(title)}</h2>
      <p style="white-space:pre-line">${esc(body)}</p>
      <p style="color:#64748b">The Workard team</p>`),
  };
}

export function demoRequestEmail({ name, email, phone, company, size, message, link }) {
  return {
    subject: `New demo request: ${company || name}`,
    text: `${name} (${email}${phone ? `, ${phone}` : ''}) from ${company || '-'} (${size || '-'} staff) asked for a demo. ${message || ''} ${link}`,
    html: layout(`
      <p><strong>${esc(name)}</strong> asked for a demo.</p>
      <p>${esc(email)}${phone ? ` · ${esc(phone)}` : ''}<br/>${esc(company || '-')} · ${esc(size || '-')} staff</p>
      ${message ? `<p style="background:#f8fafc;border-radius:8px;padding:12px 16px;white-space:pre-line">${esc(message)}</p>` : ''}
      <p><a href="${esc(link)}">Open demo requests</a></p>`),
  };
}

// ---------- Team chat ----------
// Messages and @mentions someone hasn't read for a while (they weren't on Workard)
export function chatDigestEmail({ firstName, items, total, link }) {
  const rows = items
    .map(
      (i) => `<tr><td style="padding:10px 0;border-top:1px solid #e5e7eb">
        <strong>${esc(i.sender)}</strong> <span style="color:#64748b">${esc(i.where)}</span><br>
        <span style="color:#334155">${esc(i.preview)}</span></td></tr>`
    )
    .join('');
  return {
    subject: total === 1 ? `${items[0].sender} sent you a message on Workard` : `You have ${total} unread messages on Workard`,
    text: `Hi ${firstName}, you have ${total} unread message(s) on Workard:\n${items.map((i) => `${i.sender} (${i.where}): ${i.preview}`).join('\n')}\n${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>You have ${total === 1 ? 'an unread message' : `${total} unread messages`} on Workard:</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>
      ${total > items.length ? `<p style="color:#64748b">…and ${total - items.length} more.</p>` : ''}
      ${button(link, 'Open chat')}
      <p style="color:#94a3b8;font-size:12px">You get this when someone messages or @mentions you and you haven’t read it for 30 minutes. Mute a conversation to stop these.</p>`),
  };
}

// ---------- Approvals: reminders & escalation ----------
// To the approver: something has waited 24 hours for them
export function approvalReminderEmail({ firstName, title, waitingSince, link }) {
  return {
    subject: `Waiting for your approval: ${title}`,
    text: `Hi ${firstName}, this has been waiting for your approval since ${waitingSince}: ${title}. Please approve or decline it: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>This has been waiting for your approval since <strong>${esc(waitingSince)}</strong>:</p>
      <p style="font-size:17px;font-weight:bold;margin:16px 0">${esc(title)}</p>
      <p>If it isn’t decided within 3 days, it moves to the next person up and HR is told.</p>
      ${button(link, 'Approve or decline')}`),
  };
}

// To the person who asked: their request is still waiting, call the approver
export function approvalNudgeEmail({ firstName, title, approverName, link }) {
  return {
    subject: `Still waiting: ${title}`,
    text: `Hi ${firstName}, your request "${title}" is still waiting for ${approverName}. You may want to give them a call to speed it up. ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>Your request <strong>${esc(title)}</strong> is still waiting for <strong>${esc(approverName)}</strong>.</p>
      <p>You may want to give them a call to speed it up. If it isn’t decided within 3 days, it moves to the next person up.</p>
      ${button(link, 'See my request')}`),
  };
}

// To HR: an approver didn't act for 3 days; the request has moved up
export function approvalEscalatedEmail({ firstName, title, subjectName, approverName, nextName, waitingSince, link }) {
  return {
    subject: `Not acted on for 3 days: ${title}`,
    text: `Hi ${firstName}, ${approverName} did not act on ${subjectName ? `${subjectName}’s ` : ''}request "${title}" (waiting since ${waitingSince}). It has now moved to ${nextName}. You may want to follow up with ${approverName}. ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(approverName)}</strong> did not act on ${subjectName ? `${esc(subjectName)}’s request` : 'a request'} for 3 days:</p>
      <p style="font-size:17px;font-weight:bold;margin:16px 0">${esc(title)}</p>
      <p>Waiting since ${esc(waitingSince)}. It has now moved to <strong>${esc(nextName)}</strong>.</p>
      <p>You may want to follow up with ${esc(approverName)} about it.</p>
      ${button(link, 'Open it')}`),
  };
}

// To the person who booked a demo, straight away
export function demoReceivedEmail({ name }) {
  return {
    subject: 'We’ve got your Workard demo request',
    text: `Hi ${name}, thanks for your interest in Workard. We’ll be in touch within one working day to arrange your demo. Just reply to this email if you have any questions in the meantime.`,
    html: layout(`
      <p>Hi ${esc(name)},</p>
      <p>Thanks for your interest in Workard. We’ve got your request and we’ll be in touch within <strong>one working day</strong> to arrange your demo.</p>
      <p>Have a question in the meantime? Just reply to this email.</p>
      <p style="color:#64748b">The Workard team</p>`),
  };
}

// A super admin's reply to a demo request (their own words), with an optional video button
export function demoReplyEmail({ subject, body, videoLink, videoTitle, adminName }) {
  const paragraphs = String(body)
    .split(/\n{2,}/)
    .map((p) => `<p style="white-space:pre-line">${esc(p.trim())}</p>`)
    .join('');
  const button = videoLink
    ? `<p style="margin:24px 0"><a href="${esc(videoLink)}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">▶ Watch ${esc(videoTitle || 'the Workard demo')}</a></p>
       <p style="color:#64748b;font-size:13px">This private link is just for you and works for 14 days.</p>`
    : '';
  return {
    subject,
    text: `${body}${videoLink ? `\n\nWatch ${videoTitle || 'the Workard demo'}: ${videoLink} (works for 14 days)` : ''}\n\n${adminName}, Workard`,
    html: layout(`${paragraphs}${button}<p>${esc(adminName)}<br/><span style="color:#64748b">Workard</span></p>`),
  };
}

export function passwordResetNudgeEmail({ firstName, link }) {
  return {
    subject: 'Reset your Workard password',
    text: `Hi ${firstName}, Workard support sent you this link to reset your password: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p>Workard support sent you this link to reset your password. You’ll get a 6-digit code by email to confirm it’s you.</p>
      <p><a href="${esc(link)}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Reset my password</a></p>
      <p style="color:#64748b">Didn’t ask for this? You can ignore it: nothing changes until you choose a new password.</p>`),
  };
}

// ---------- Offboarding (someone leaving) ----------
export function resignationReceivedEmail({ firstName, employeeName, lastDay, reason, link }) {
  return {
    subject: `${employeeName} has resigned: last day ${lastDay}`,
    text: `Hi ${firstName}, ${employeeName} has resigned. Their notice period has started and their last day is ${lastDay}.${reason ? ` Reason: ${reason}` : ''} Send them an offboarding checklist: ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      <p><strong>${esc(employeeName)}</strong> has resigned. Their notice period has started and their last day is <strong>${esc(lastDay)}</strong>.</p>
      ${reason ? `<p style="padding:10px 14px;background:#f8fafc;border-radius:8px">${esc(reason)}</p>` : ''}
      <p>Send them an offboarding checklist (handover note, documents, company assets) so everything is done before they go.</p>
      ${button(link, 'Send the checklist')}`),
  };
}

export function offboardingChecklistEmail({ firstName, businessName, itemCount, deadline, termination, link }) {
  return {
    subject: termination ? `Your exit from ${businessName}. Please complete these steps` : `Your offboarding checklist from ${businessName}`,
    text: `Hi ${firstName}, ${termination ? `your employment with ${businessName} is ending.` : `thank you for your time at ${businessName}.`} Please complete your ${itemCount} offboarding steps by ${deadline}. ${link}`,
    html: layout(`
      <p>Hi ${esc(firstName)},</p>
      ${termination
        ? `<p>Your employment with <strong>${esc(businessName)}</strong> is ending. To close things off properly, please complete the <strong>${itemCount} steps</strong> below by <strong>${esc(deadline)}</strong>.</p>`
        : `<p>Thank you for your time at <strong>${esc(businessName)}</strong>. Before you go, please complete the <strong>${itemCount} offboarding steps</strong> by <strong>${esc(deadline)}</strong>, things like your handover note and returning company items.</p>`}
      <p>If anything is unclear, speak to HR.</p>
      ${button(link, 'Open my checklist')}`),
  };
}
