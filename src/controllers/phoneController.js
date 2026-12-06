import asyncHandler from '../utils/asyncHandler.js';
import * as phoneService from '../services/phoneService.js';
import * as callService from '../services/callService.js';

// ---------- The add-on, wallet & settings ----------
// GET /api/phone   everything the Phone page needs (money parts for owners only)
export const overview = asyncHandler(async (req, res) => res.json(await phoneService.overview(req.auth)));
// PUT /api/phone/business   registered name, CAC number, address (needed for a number)
export const saveBusiness = asyncHandler(async (req, res) => res.json(await phoneService.saveBusinessDetails(req.auth, req.body)));
// POST /api/phone/addon   { from: card | wallet }
export const payAddon = asyncHandler(async (req, res) => res.json(await phoneService.payAddon(req.auth, req.body)));
// POST /api/phone/topup   { amount } in naira → Paystack checkout
export const topUp = asyncHandler(async (req, res) => res.json(await phoneService.topUp(req.auth, { amountKobo: Math.round(req.body.amount * 100) })));
// POST /api/phone/payments/verify   { reference }   (the page Paystack sends the owner back to)
export const verify = asyncHandler(async (req, res) => res.json(await phoneService.verifyPayment(req.body.reference, req.auth.orgId)));
// PUT /api/phone/auto-renew   { on }
export const autoRenew = asyncHandler(async (req, res) => res.json(await phoneService.setAutoRenew(req.auth, req.body)));
// GET /api/phone/statement?from=&to=&page=
export const statement = asyncHandler(async (req, res) => res.json(await phoneService.statement(req.auth, req.validatedQuery)));
// PUT /api/phone/settings   menu, hours, voicemail, recording
export const settings = asyncHandler(async (req, res) => res.json(await phoneService.updateSettings(req.auth, req.body)));

// ---------- Staff lines ----------
export const lines = asyncHandler(async (req, res) => res.json(await phoneService.listLines(req.auth)));
export const addLine = asyncHandler(async (req, res) => res.status(201).json(await phoneService.addLine(req.auth, req.body)));
export const updateLine = asyncHandler(async (req, res) => res.json(await phoneService.updateLine(req.auth, req.params.id, req.body)));
export const removeLine = asyncHandler(async (req, res) => res.json(await phoneService.removeLine(req.auth, req.params.id)));
// PUT /api/phone/my-line   { callMode, mobile }   a staff member's own choice
export const myLine = asyncHandler(async (req, res) => res.json(await phoneService.updateMyLine(req.auth, req.body)));

// ---------- Calls ----------
export const listCalls = asyncHandler(async (req, res) => res.json(await callService.listCalls(req.auth, req.validatedQuery)));
// POST /api/phone/calls   { to } or { customerId }
export const startCall = asyncHandler(async (req, res) => res.status(201).json(await callService.startCall(req.auth, req.body)));
export const getCall = asyncHandler(async (req, res) => res.json(await callService.getCall(req.auth, req.params.id)));
export const hangup = asyncHandler(async (req, res) => res.json(await callService.hangup(req.auth, req.params.id)));
export const notes = asyncHandler(async (req, res) => res.json(await callService.updateNotes(req.auth, req.params.id, req.body)));
export const flag = asyncHandler(async (req, res) => res.json(await callService.setFlag(req.auth, req.params.id, req.body)));
export const review = asyncHandler(async (req, res) => res.json(await callService.review(req.auth, req.params.id, req.body)));
export const removeReview = asyncHandler(async (req, res) => res.json(await callService.removeReview(req.auth, req.params.id)));
// POST /api/phone/calls/:id/simulate   development only (the pretend provider)
export const simulate = asyncHandler(async (req, res) => {
  await callService.simulate(req.auth, req.params.id, req.body);
  res.json(await callService.getCall(req.auth, req.params.id));
});

// POST /api/webhooks/phone/:provider   (public; the provider's signature is checked)
export const webhook = asyncHandler(async (req, res) => {
  const reply = await callService.handleWebhook(req.params.provider, { rawBody: req.body, headers: req.headers });
  res.type(reply.contentType).send(reply.body);
});
