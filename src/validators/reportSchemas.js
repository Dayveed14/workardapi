import { z } from 'zod';
import { optionalText } from './common.js';

const FIELD_TYPES = ['short', 'long', 'number', 'yesno', 'choice', 'file', 'tasks'];

const field = z.object({
  id: z.string().trim().min(1).max(20).regex(/^[\w-]+$/, 'Invalid question id'),
  label: z.string({ required_error: 'Every question needs a label' }).trim().min(2, 'Write the question').max(200),
  type: z.enum(FIELD_TYPES),
  required: z.boolean().default(false),
  options: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
  hint: optionalText(200),
});

const formFields = {
  title: z.string({ required_error: 'Name the report' }).trim().min(2, 'Name the report').max(120),
  description: optionalText(500),
  fields: z.array(field).min(1, 'Add at least one question').max(30, 'At most 30 questions'),
  frequency: z.enum(['daily', 'weekly']).default('daily'),
  weekday: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number().int().min(1).max(7).optional()),
  audience: z.enum(['all', 'departments']).default('all'),
  departmentIds: z.array(z.coerce.number().int().positive()).default([]),
};

const refineForm = (s) =>
  s
    .refine((f) => f.frequency !== 'weekly' || f.weekday, { message: 'Choose the day of the week', path: ['weekday'] })
    .refine((f) => f.audience !== 'departments' || f.departmentIds.length > 0, { message: 'Choose at least one department', path: ['departmentIds'] });

export const createFormSchema = refineForm(z.object({ ...formFields, startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }));
export const updateFormSchema = refineForm(z.object({ ...formFields, isActive: z.boolean().default(true) }));

export const submitSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose the day').optional(),
  answers: z.record(z.any()).default({}),
});

const month = z.string().regex(/^\d{4}-\d{2}$/, 'Month as YYYY-MM');
const id = z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().positive().optional());
export const archiveSchema = z.object({ month: month.optional(), formId: id, departmentId: id, employeeId: id, q: optionalText(100) });
export const mineSchema = z.object({ month: month.optional() });
export const missingSchema = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
export const exportSchema = z.object({ month, formId: z.coerce.number().int().positive() });
