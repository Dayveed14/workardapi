import asyncHandler from '../utils/asyncHandler.js';
import * as goalService from '../services/goalService.js';

const yearOf = (req) => req.validatedQuery?.year || goalService.currentYear();

// GET /api/goals/mine?year=        my goals for the year
export const mine = asyncHandler(async (req, res) => res.json(await goalService.myGoals(req.auth, yearOf(req))));
// GET /api/goals/team?year=        my people's goals (HR: everyone)
export const team = asyncHandler(async (req, res) => res.json(await goalService.teamGoals(req.auth, yearOf(req))));
// GET /api/goals/kpis?year=        HR: each department's KPIs, with suggestions
export const kpis = asyncHandler(async (req, res) => res.json(await goalService.getKpis(req.auth, yearOf(req))));
export const createKpi = asyncHandler(async (req, res) => res.status(201).json(await goalService.createKpi(req.auth, req.body)));
export const updateKpi = asyncHandler(async (req, res) => res.json(await goalService.updateKpi(req.auth, req.params.id, req.body)));
export const deleteKpi = asyncHandler(async (req, res) => res.json(await goalService.deleteKpi(req.auth, req.params.id)));
// PUT /api/goals/targets           one person's own target (line manager proposes, HR sets)
export const setTarget = asyncHandler(async (req, res) => res.json(await goalService.setTarget(req.auth, req.body)));
// PATCH /api/goals/targets/:id/decision   HR approves a proposed target
export const decideTarget = asyncHandler(async (req, res) => res.json(await goalService.decideTarget(req.auth, req.params.id, req.body)));
