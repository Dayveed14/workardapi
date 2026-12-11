import { z } from 'zod';
import { optionalText, optionalId } from './common.js';

const year = z.coerce.number().int().min(2020).max(2100);

export const yearQuerySchema = z.object({ year: year.optional() });

// A KPI: HR sets it for a department (or everyone) for a year
export const kpiSchema = z.object({
  year,
  departmentId: optionalId, // empty = everyone in the company
  name: z.string({ required_error: 'Name the KPI' }).trim().min(2, 'Name the KPI').max(120),
  description: optionalText(255),
  unit: optionalText(20),
  direction: z.enum(['up', 'down']).default('up'),
  kind: z.enum(['total', 'rate']).default('total'),
  yearlyTarget: z.coerce.number({ invalid_type_error: 'Enter the target' }).min(0, 'Enter the target').max(99_999_999_999_999),
  weight: z.coerce.number({ invalid_type_error: 'Enter a weight' }).int().min(1, 'At least 1').max(100, 'At most 100'),
});

// One person's own target (null = back to the department's)
export const targetSchema = z.object({
  employeeId: z.coerce.number().int().positive(),
  kpiId: z.coerce.number().int().positive(),
  yearlyTarget: z.preprocess((v) => (v === '' ? null : v), z.coerce.number().min(0, 'Enter the target').max(99_999_999_999_999).nullable()),
  note: optionalText(255),
});

export const decisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: optionalText(500),
});
