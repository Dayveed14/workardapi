import asyncHandler from '../utils/asyncHandler.js';
import * as approvalService from '../services/approvalService.js';

// GET /api/approvals            everything waiting for me
export const inbox = asyncHandler(async (req, res) => res.json(await approvalService.inbox(req.auth)));
// GET /api/approvals/count      for the menu badge
export const count = asyncHandler(async (req, res) => res.json({ count: await approvalService.count(req.auth) }));
// GET /api/approvals/map        who approves what for me (and my line manager)
export const map = asyncHandler(async (req, res) => res.json(await approvalService.myMap(req.auth)));
// POST /api/approvals/:id/decide   { decision: approved | rejected, note }
export const decide = asyncHandler(async (req, res) => res.json(await approvalService.decide(req.auth, req.params.id, req.body)));
