import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import * as attendanceController from '../controllers/attendanceController.js';
import { registerQuerySchema, monthQuerySchema, queryListSchema, queryExplainSchema, queryDecisionSchema } from '../validators/attendanceLeaveSchemas.js';
import { reviewSchema } from '../validators/common.js';

const router = Router();
router.use(requireAuth);

router.get('/', requirePermission('attendance.view'), validate(registerQuerySchema, 'query'), attendanceController.register);
router.get('/monthly', requirePermission('attendance.view'), validate(monthQuerySchema, 'query'), attendanceController.monthly);
router.get('/flagged', attendanceController.flagged); // waiting for me (+ attendance.view: all in scope)
router.patch('/:id/review', validate(reviewSchema), attendanceController.review); // the line manager (approvalService)

// Staff work-schedule changes waiting for approval (supervisor / HR / owner)
router.get('/schedule-requests', attendanceController.scheduleRequests);
router.patch('/schedule-requests/:id/review', validate(reviewSchema), attendanceController.reviewScheduleRequest);

// No clock-in / no clock-out: the employee explains, their line manager decides (attendanceQueryService)
router.get('/queries/mine', attendanceController.myQueries);
router.get('/queries', validate(queryListSchema, 'query'), attendanceController.queries);
router.post('/queries/:id/explain', validate(queryExplainSchema), attendanceController.explainQuery);
router.patch('/queries/:id/decision', validate(queryDecisionSchema), attendanceController.decideQuery);
// HR: repeated absences / lateness this month
router.get('/concerns', validate(monthQuerySchema, 'query'), attendanceController.concerns);

export default router;
