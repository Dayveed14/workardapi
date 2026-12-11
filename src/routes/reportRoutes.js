import { Router } from 'express';
import { requireAuth, requirePermission, requireFeature } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { uploadMaterial } from '../middleware/upload.js';
import * as reportController from '../controllers/reportController.js';
import { createFormSchema, updateFormSchema, submitSchema, archiveSchema, mineSchema, missingSchema, exportSchema } from '../validators/reportSchemas.js';

// Daily reports (Business & Enterprise). Who may READ a person's reports is decided in
// reportService (the person, their reporting line, owners), not by a permission.
const router = Router();
router.use(requireAuth, requireFeature('reports'));
const manage = requirePermission('reports.manage');

router.get('/forms', reportController.listForms);
router.post('/forms', manage, validate(createFormSchema), reportController.createForm);
router.get('/forms/:id', reportController.getForm);
router.put('/forms/:id', manage, validate(updateFormSchema), reportController.updateForm);
router.delete('/forms/:id', manage, reportController.deleteForm);
router.post('/forms/:id/submit', validate(submitSchema), reportController.submit);

router.get('/mine', validate(mineSchema, 'query'), reportController.mine);
router.get('/my-tasks', reportController.myTasks);
router.post('/files', uploadMaterial, reportController.uploadFile);
router.get('/archive', validate(archiveSchema, 'query'), reportController.archive);
router.get('/missing', validate(missingSchema, 'query'), reportController.missing);
router.get('/export', validate(exportSchema, 'query'), reportController.exportCsv);
router.get('/:id', reportController.getOne);

export default router;
