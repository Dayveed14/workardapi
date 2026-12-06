import { z } from 'zod';
import { optionalText } from './common.js';

const id = z.coerce.number().int().positive();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optionalId = z.preprocess((v) => (v === '' || v === undefined ? undefined : v), id.optional());
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');

export const businessSchema = z.object({
  businessName: z.string({ required_error: 'Enter the registered business name' }).trim().min(2, 'Enter the registered business name').max(160),
  cacNumber: z.string({ required_error: 'Enter the CAC number' }).trim().min(3, 'Enter the CAC number (e.g. RC 1234567)').max(40),
  businessAddress: z.string({ required_error: 'Enter the business address' }).trim().min(5, 'Enter the business address').max(255),
});

export const payAddonSchema = z.object({ from: z.enum(['card', 'wallet']).default('card') });
export const topUpSchema = z.object({
  amount: z.coerce.number({ invalid_type_error: 'Enter an amount' }).positive('Enter an amount').max(10_000_000, 'That’s too much for one top-up'),
});
export const autoRenewSchema = z.object({ on: z.boolean() });
export const verifySchema = z.object({ reference: z.string().trim().min(8).max(64) });

const lineFields = {
  extension: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().regex(/^\d{2,6}$/, '2 to 6 digits').optional()),
  callMode: z.enum(['browser', 'phone']).default('browser'),
  mobile: optionalText(20),
  canCallOut: z.boolean().default(true),
  recordCalls: z.boolean().default(false),
};
export const addLineSchema = z.object({ employeeId: id, ...lineFields });
export const updateLineSchema = z.object({ ...lineFields, extension: z.string().trim().regex(/^\d{2,6}$/, '2 to 6 digits'), isActive: z.boolean().default(true) });
export const myLineSchema = z.object({ callMode: z.enum(['browser', 'phone']), mobile: optionalText(20) });

export const settingsSchema = z.object({
  greeting: optionalText(300),
  voicemailOn: z.boolean().optional(),
  recordingMode: z.enum(['off', 'all', 'inbound', 'outbound', 'selected']).optional(),
  recordingRetentionDays: z.coerce.number().int().optional(),
  menu: z
    .array(
      z.object({
        digit: z.string().regex(/^[1-9]$/, 'Use a number from 1 to 9'),
        label: z.string().trim().min(2, 'Name the option').max(40),
        employeeIds: z.array(id).min(1, 'Choose who it rings').max(30),
      })
    )
    .max(9)
    .optional(),
  hours: z
    .object({ days: z.array(z.number().int().min(1).max(7)).min(1, 'Choose the open days'), start: time, end: time })
    .refine((h) => h.start < h.end, { message: 'Closing time must be after opening time', path: ['end'] })
    .nullable()
    .optional(),
});

export const callSchema = z.object({
  to: optionalText(30),
  customerId: optionalId,
}).refine((c) => c.to || c.customerId, { message: 'Enter a number to call', path: ['to'] });

export const listCallsSchema = z.object({
  view: z.enum(['mine', 'all']).default('all'),
  direction: z.enum(['outbound', 'inbound']).optional().or(z.literal('').transform(() => undefined)),
  status: z.enum(['completed', 'missed', 'voicemail', 'no_answer', 'failed', 'in_progress']).optional().or(z.literal('').transform(() => undefined)),
  from: date.optional().or(z.literal('').transform(() => undefined)),
  to: date.optional().or(z.literal('').transform(() => undefined)),
  q: optionalText(60),
  employeeId: optionalId,
  customerId: optionalId,
  flagged: z.preprocess((v) => v === 'true' || v === true, z.boolean()).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const notesSchema = z.object({ notes: optionalText(3000) });
export const flagSchema = z.object({ flagged: z.boolean(), note: optionalText(300) });
export const reviewSchema = z.object({
  score: z.coerce.number().int().min(1, 'Give a score from 1 to 5').max(5, 'Give a score from 1 to 5'),
  comment: optionalText(2000),
});
export const statementSchema = z.object({
  from: date.optional().or(z.literal('').transform(() => undefined)),
  to: date.optional().or(z.literal('').transform(() => undefined)),
  page: z.coerce.number().int().min(1).default(1),
});
export const simulateSchema = z.object({
  event: z.enum(['answered', 'ended', 'recording']),
  durationSec: z.coerce.number().int().min(0).max(14400).default(0),
  extension: optionalText(6),
});
