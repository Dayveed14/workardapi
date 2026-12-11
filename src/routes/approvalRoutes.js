import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import * as c from '../controllers/approvalController.js';

// Approvals inbox. Who may act on each one is checked by approvalService (line manager,
// HR, Finance or owner), never by a permission on the route.
const router = Router();
router.use(requireAuth);
const decideSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().trim().max(500).optional(),
});

router.get('/', c.inbox);
router.get('/count', c.count);
router.get('/map', c.map);
router.post('/:id/decide', validate(decideSchema), c.decide);

export default router;
