import crypto from 'node:crypto';
import * as demoRequestModel from '../models/demoRequestModel.js';
import * as adminModel from '../models/adminModel.js';
import * as settingModel from '../models/settingModel.js';
import * as userModel from '../models/userModel.js';
import { sendEmail, demoReplyEmail } from './emailService.js';
import { env } from '../config/env.js';
import AppError from '../utils/AppError.js';

// ============================================================
// DEMO REQUESTS   replying from the super admin area.
//
// A reply goes from Workard's address, but the person's own reply lands in the super
// admin's inbox (replyTo). Every reply is kept on the request. A reply can carry a
// private link to the demo video: /demo/watch/<token>, valid VIDEO_LINK_DAYS, and it
// records when it was opened, so you can see who watched before following up.
// The video itself is set once (an unlisted YouTube video, Vimeo, or an .mp4 address).
// ============================================================

const VIDEO_LINK_DAYS = 14;
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

// ---------- The demo video (one, set by any super admin) ----------
export async function getVideo() {
  const saved = (await settingModel.all()).demoVideo;
  return saved || { url: '', title: '' };
}

export async function saveVideo(admin, { url, title }) {
  await settingModel.set('demoVideo', { url, title }, admin.userId);
  await adminModel.log(admin.userId, 'demo_video.updated', { details: url });
  return getVideo();
}

// ---------- One request, with what was sent ----------
export async function getRequest(id) {
  const request = await demoRequestModel.findById(id);
  if (!request) throw new AppError(404, 'Request not found');
  return { ...request, messages: await demoRequestModel.listMessages(id) };
}

// ---------- Reply ----------
export async function reply(admin, id, { subject, body, includeVideo }) {
  const request = await demoRequestModel.findById(id);
  if (!request) throw new AppError(404, 'Request not found');
  const me = await userModel.findById(admin.userId);

  let videoLink = null;
  let videoLinkId = null;
  let video = null;
  if (includeVideo) {
    video = await getVideo();
    if (!video.url) throw new AppError(422, 'Add the demo video first (at the top of this page)', { includeVideo: 'No video set' });
    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + VIDEO_LINK_DAYS * 86400000);
    videoLinkId = await demoRequestModel.createVideoLink({ requestId: id, tokenHash: hash(token), videoUrl: video.url, videoTitle: video.title, expiresAt });
    videoLink = `${env.clientUrls[0]}/demo/watch/${token}`;
  }

  // Their name in place of {name}, so a template reads naturally
  const firstName = String(request.full_name).split(/\s+/)[0];
  const text = body.replace(/\{name\}/g, firstName);
  const title = subject.replace(/\{name\}/g, firstName);
  await sendEmail({
    to: request.email,
    replyTo: me.email,
    ...demoReplyEmail({ subject: title, body: text, videoLink, videoTitle: video?.title, adminName: me.full_name }),
  });
  await demoRequestModel.addMessage({ requestId: id, sentBy: admin.userId, subject: title, body: text, videoLinkId });
  if (request.status === 'new') await demoRequestModel.update(id, { status: 'contacted' });
  await adminModel.log(admin.userId, 'demo.emailed', { details: `${request.email}: ${title}${videoLink ? ' (with video)' : ''}` });
  return getRequest(id);
}

// ---------- The private video page (no login) ----------
export async function watch(token) {
  if (!/^[a-f0-9]{48}$/.test(String(token))) throw new AppError(404, 'This link isn’t valid');
  const link = await demoRequestModel.findVideoLink(hash(token));
  if (!link) throw new AppError(404, 'This link isn’t valid');
  if (new Date(link.expires_at) < new Date()) {
    throw new AppError(410, 'This video link has expired. Reply to the email you received and we’ll send a new one.');
  }
  await demoRequestModel.recordView(link.id);
  return { name: String(link.full_name).split(/\s+/)[0], title: link.video_title || 'Workard demo', url: link.video_url };
}
