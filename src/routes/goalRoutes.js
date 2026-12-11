import { Router } from 'express';
import { requireAuth, requireFeature } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import * as c from '../controllers/goalController.js';
import { yearQuerySchema, kpiSchema, targetSchema, decisionSchema } from '../validators/goalSchemas.js';

// Goals & KPIs (part of performance reviews). Who may do what is checked in goalService:
// HR (reviews.setup) sets KPIs; line managers propose their people's targets; HR approves.
const router = Router();
router.use(requireAuth, requireFeature('reviews'));

router.get('/mine', validate(yearQuerySchema, 'query'), c.mine);
router.get('/team', validate(yearQuerySchema, 'query'), c.team);
router.get('/kpis', validate(yearQuerySchema, 'query'), c.kpis);
router.post('/kpis', validate(kpiSchema), c.createKpi);
router.put('/kpis/:id', validate(kpiSchema), c.updateKpi);
router.delete('/kpis/:id', c.deleteKpi);
router.put('/targets', validate(targetSchema), c.setTarget);
router.patch('/targets/:id/decision', validate(decisionSchema), c.decideTarget);

export default router;
