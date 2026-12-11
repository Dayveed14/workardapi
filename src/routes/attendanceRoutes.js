import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import * as attendanceController from '../controllers/attendanceController.js';
import { registerQuerySchema, monthQuerySchema } from '../validators/attendanceLeaveSchemas.js';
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

export default router;
