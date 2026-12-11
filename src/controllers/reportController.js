import asyncHandler from '../utils/asyncHandler.js';
import * as reportService from '../services/reportService.js';

// ---------- Forms ----------
// GET /api/reports/forms   (managers: all forms; everyone else: the ones for them)
export const listForms = asyncHandler(async (req, res) => {
  res.json(await reportService.listForms(req.auth));
});
// GET /api/reports/forms/:id
export const getForm = asyncHandler(async (req, res) => {
  res.json(await reportService.getForm(req.auth, req.params.id));
});
// POST /api/reports/forms
export const createForm = asyncHandler(async (req, res) => {
  res.status(201).json(await reportService.createForm(req.auth, req.body));
});
// PUT /api/reports/forms/:id
export const updateForm = asyncHandler(async (req, res) => {
  res.json(await reportService.updateForm(req.auth, req.params.id, req.body));
});
// DELETE /api/reports/forms/:id   (a form with reports is switched off instead)
export const deleteForm = asyncHandler(async (req, res) => {
  res.json(await reportService.deleteForm(req.auth, req.params.id));
});

// ---------- Sending ----------
// GET /api/reports/mine?month=2026-12   what I owe + what I've sent
export const mine = asyncHandler(async (req, res) => {
  res.json(await reportService.getMine(req.auth, req.validatedQuery.month));
});
// POST /api/reports/forms/:id/submit   { date, answers }
export const submit = asyncHandler(async (req, res) => {
  res.status(201).json(await reportService.submit(req.auth, req.params.id, req.body));
});
// GET /api/reports/my-tasks   the tasks I can link in a report
export const myTasks = asyncHandler(async (req, res) => {
  res.json(await reportService.myTasks(req.auth));
});
// POST /api/reports/files   (multipart "file") → { url, name, size } for a file question
export const uploadFile = asyncHandler(async (req, res) => {
  res.status(201).json(await reportService.uploadAnswerFile(req.auth, req.file));
});

// ---------- Reading ----------
// GET /api/reports/archive?month=&formId=&departmentId=&employeeId=&q=
export const archive = asyncHandler(async (req, res) => {
  res.json(await reportService.archive(req.auth, req.validatedQuery));
});
// GET /api/reports/missing?date=   who hasn't sent a report due that day
export const missing = asyncHandler(async (req, res) => {
  res.json(await reportService.missing(req.auth, req.validatedQuery.date));
});
// GET /api/reports/export?month=2026-12&formId=3   → CSV file
export const exportCsv = asyncHandler(async (req, res) => {
  const { filename, csv } = await reportService.exportCsv(req.auth, req.validatedQuery);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/"/g, '')}"`);
  res.send(csv);
});
// GET /api/reports/:id
export const getOne = asyncHandler(async (req, res) => {
  res.json(await reportService.getSubmission(req.auth, req.params.id));
});
