import { z } from 'zod';
import { dateString, optionalText, requiredId } from './common.js';

const coord = (min, max) =>
  z.preprocess((v) => (v === '' || v === undefined ? null : v), z.coerce.number().min(min).max(max).nullable());

export const clockInSchema = z.object({
  latitude: coord(-90, 90).optional(),
  longitude: coord(-180, 180).optional(),
  accuracy: coord(0, 100000).optional(),
});

export const registerQuerySchema = z.object({
  date: dateString().optional(),
});

export const monthQuerySchema = z.object({
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM')
    .optional(),
});

export const leaveRequestSchema = z.object({
  leaveTypeId: requiredId('Choose a leave type'),
  startDate: dateString('Choose a start date'),
  endDate: dateString('Choose an end date'),
  reason: optionalText(500),
});

export const leaveListSchema = z.object({
  status: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional()),
});

// The employee's side of a flagged clock-in (or the reason for a late day)
export const explanationSchema = z.object({
  response: z.enum(['accept', 'dispute'], { errorMap: () => ({ message: 'Choose whether the flag is right' }) }),
  reason: z.string().trim().min(5, 'Tell us what happened (at least a few words)').max(1000),
});

// Attendance queries (no clock-in / no clock-out)
export const queryListSchema = z.object({
  status: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['open', 'waiting', 'explained', 'unexplained', 'approved', 'rejected']).optional()),
  from: dateString().optional(),
  to: dateString().optional(),
});

export const queryExplainSchema = z.object({
  reason: z.enum(['forgot', 'away', 'sick', 'others']).optional(), // no clock-in (others: explanation required)
  leftAt: z.string().trim().max(5).optional(), // no clock-out: "17:30"
  explanation: z.string().trim().max(1000).optional(),
});

export const queryDecisionSchema = z.object({
  decision: z.enum(['present', 'leave', 'absent', 'approved', 'rejected']),
  leaveTypeId: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number().int().positive().optional()),
  note: z.string().trim().max(255).optional(),
});
