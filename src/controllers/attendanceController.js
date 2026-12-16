import * as attendanceQueryService from '../services/attendanceQueryService.js';
import asyncHandler from '../utils/asyncHandler.js';
import * as attendanceService from '../services/attendanceService.js';
import { getClientIp } from '../utils/ip.js';

// GET /api/attendance?date=2026-11-02  (daily register)
export const register = asyncHandler(async (req, res) => {
  res.json(await attendanceService.getRegister(req.auth, req.scope, req.validatedQuery.date));
});

// GET /api/attendance/flagged
export const flagged = asyncHandler(async (req, res) => {
  res.json(await attendanceService.listFlagged(req.auth));
});

// PATCH /api/attendance/:id/review  { decision: 'approved' | 'rejected', note }
export const review = asyncHandler(async (req, res) => {
  res.json(await attendanceService.reviewFlagged(req.auth, req.params.id, req.body));
});

// ----- Self-service (mounted under /api/me) -----

// GET /api/me/attendance/today
export const today = asyncHandler(async (req, res) => {
  res.json(await attendanceService.getToday(req.auth));
});

// POST /api/me/attendance/clock-in  { latitude, longitude, accuracy }
export const clockIn = asyncHandler(async (req, res) => {
  res.status(201).json(await attendanceService.clockIn(req.auth, req.body, getClientIp(req)));
});

// POST /api/me/attendance/clock-out
export const clockOut = asyncHandler(async (req, res) => {
  res.json(await attendanceService.clockOut(req.auth));
});

// GET /api/me/attendance?month=2026-11
export const myHistory = asyncHandler(async (req, res) => {
  res.json(await attendanceService.myHistory(req.auth, req.validatedQuery.month));
});

// GET /api/attendance/monthly?month=2026-11  (adherence for everyone in the viewer's scope)
export const monthly = asyncHandler(async (req, res) => {
  res.json(await attendanceService.getMonthly(req.auth, req.scope, req.validatedQuery.month));
});

// POST /api/me/attendance/:id/explanation  { response: 'accept' | 'dispute', reason }
export const explain = asyncHandler(async (req, res) => {
  res.json(await attendanceService.explain(req.auth, req.params.id, req.body));
});

// Organisation default schedule (managers) and personal schedule (employee self-service)
export const organizationSchedule = asyncHandler(async (req, res) => {
  res.json(await attendanceService.getOrganizationSchedule(req.auth));
});
export const saveOrganizationSchedule = asyncHandler(async (req, res) => {
  res.json(await attendanceService.saveOrganizationSchedule(req.auth, req.body));
});
export const mySchedule = asyncHandler(async (req, res) => {
  res.json(await attendanceService.getMySchedule(req.auth));
});
export const saveMySchedule = asyncHandler(async (req, res) => {
  res.json(await attendanceService.saveMySchedule(req.auth, req.body));
});

// DELETE /api/me/attendance/schedule/request — withdraw my waiting request
export const cancelMyScheduleRequest = asyncHandler(async (req, res) => {
  res.json(await attendanceService.cancelMyScheduleRequest(req.auth));
});

// GET /api/attendance/schedule-requests?status=pending — staff schedule changes waiting for me
export const scheduleRequests = asyncHandler(async (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
  res.json(await attendanceService.listScheduleRequests(req.auth, req.scope, { status }));
});

// PATCH /api/attendance/schedule-requests/:id/review   body: { decision: 'approved' | 'rejected', note }
export const reviewScheduleRequest = asyncHandler(async (req, res) => {
  res.json(await attendanceService.reviewScheduleRequest(req.auth, req.params.id, req.body));
});

// ---------- Attendance queries (no clock-in / no clock-out) ----------
export const myQueries = asyncHandler(async (req, res) => res.json(await attendanceQueryService.mine(req.auth)));
export const queries = asyncHandler(async (req, res) => res.json(await attendanceQueryService.list(req.auth, req.validatedQuery || {})));
export const explainQuery = asyncHandler(async (req, res) => res.json(await attendanceQueryService.explain(req.auth, req.params.id, req.body)));
export const decideQuery = asyncHandler(async (req, res) => res.json(await attendanceQueryService.decide(req.auth, req.params.id, req.body)));
export const concerns = asyncHandler(async (req, res) => res.json(await attendanceQueryService.concerns(req.auth, req.validatedQuery?.month)));
