import { Router } from 'express';
import { requireAuth, requireFeature } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import * as c from '../controllers/phoneController.js';
import * as s from '../validators/phoneSchemas.js';

// Business Phone (an add-on for Business & Enterprise; the plan feature is "calls").
// Who can do what is checked in phoneService / callService: money → owners,
// set-up → phone.manage, other people's calls → reporting line / phone.view / phone.review.
// (The provider's webhook is in app.js: it needs the raw request body.)
const router = Router();
router.use(requireAuth, requireFeature('calls'));

router.get('/', c.overview);
router.put('/business', validate(s.businessSchema), c.saveBusiness);
router.post('/addon', validate(s.payAddonSchema), c.payAddon);
router.post('/topup', validate(s.topUpSchema), c.topUp);
router.post('/payments/verify', validate(s.verifySchema), c.verify);
router.put('/auto-renew', validate(s.autoRenewSchema), c.autoRenew);
router.get('/statement', validate(s.statementSchema, 'query'), c.statement);
router.put('/settings', validate(s.settingsSchema), c.settings);

router.get('/lines', c.lines);
router.post('/lines', validate(s.addLineSchema), c.addLine);
router.put('/lines/:id', validate(s.updateLineSchema), c.updateLine);
router.delete('/lines/:id', c.removeLine);
router.put('/my-line', validate(s.myLineSchema), c.myLine);

router.get('/calls', validate(s.listCallsSchema, 'query'), c.listCalls);
router.post('/calls', validate(s.callSchema), c.startCall);
router.get('/calls/:id', c.getCall);
router.post('/calls/:id/hangup', c.hangup);
router.put('/calls/:id/notes', validate(s.notesSchema), c.notes);
router.put('/calls/:id/flag', validate(s.flagSchema), c.flag);
router.put('/calls/:id/review', validate(s.reviewSchema), c.review);
router.delete('/calls/:id/review', c.removeReview);
router.post('/calls/:id/simulate', validate(s.simulateSchema), c.simulate);

export default router;
