import { z } from 'zod';
import { optionalText } from './common.js';

const id = z.coerce.number().int().positive();
const optionalId = z.preprocess((v) => (v === '' || v === undefined || v === null ? undefined : v), id.optional());

export const dmSchema = z.object({ userIds: z.array(id).min(1, 'Choose someone').max(20) });

export const channelSchema = z.object({
  name: z.string({ required_error: 'Name the channel' }).trim().min(2, 'Name the channel').max(60),
  topic: optionalText(250),
  isPrivate: z.boolean().default(false),
  userIds: z.array(id).max(500).default([]),
});

export const channelUpdateSchema = z.object({
  name: z.string().trim().min(2, 'Name the channel').max(60).optional(),
  topic: z.string().trim().max(250).optional(),
});

export const peopleSchema = z.object({ userIds: z.array(id).min(1, 'Choose someone').max(500) });
export const adminSchema = z.object({ isAdmin: z.boolean() });
export const muteSchema = z.object({ muted: z.boolean() });
export const readSchema = z.object({ messageId: id });

export const listQuerySchema = z.object({ before: optionalId, after: optionalId, parentId: optionalId });
export const searchQuerySchema = z.object({ q: z.string().trim().max(100).default('') });

// Sent as JSON, or as a form with files
export const messageSchema = z.object({
  body: z.string().max(4000, 'Keep a message under 4,000 characters').default(''),
  parentId: optionalId,
});
export const editSchema = z.object({ body: z.string().max(4000, 'Keep a message under 4,000 characters') });
export const reactionSchema = z.object({
  emoji: z.string().trim().min(1).max(16).refine((e) => !/[<>\s]/.test(e), 'Pick an emoji'),
  on: z.boolean(),
});
export const pinSchema = z.object({ on: z.boolean() });
