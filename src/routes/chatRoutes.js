import { Router } from 'express';
import { requireAuth, requireFeature } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { uploadChatFiles } from '../middleware/upload.js';
import AppError from '../utils/AppError.js';
import * as c from '../controllers/chatController.js';
import * as s from '../validators/chatSchemas.js';

// Team chat. Who may read what is decided in chatService: ONLY the people in a
// conversation. No permission opens anyone else's messages.
const router = Router();
router.use(requireAuth, requireFeature('chat'));
// A Workard support visit never sees chat
router.use((req, res, next) => (req.auth.support ? next(new AppError(403, 'Chat is private: not available during a support visit')) : next()));

router.get('/ticket', c.ticket); // for the live connection (/api/chat/socket)
router.get('/conversations', c.conversations);
router.get('/unread', c.unread);
router.get('/people', c.people);
router.get('/channels', c.browse);
router.get('/search', validate(s.searchQuerySchema, 'query'), c.search);

router.post('/dm', validate(s.dmSchema), c.openDm);
router.post('/channels', validate(s.channelSchema), c.createChannel);

router.get('/conversations/:id', c.get);
router.patch('/conversations/:id', validate(s.channelUpdateSchema), c.update);
router.post('/conversations/:id/join', c.join);
router.post('/conversations/:id/leave', c.leave);
router.post('/conversations/:id/people', validate(s.peopleSchema), c.addPeople);
router.delete('/conversations/:id/people/:userId', c.removePerson);
router.put('/conversations/:id/admins/:userId', validate(s.adminSchema), c.setAdmin);
router.post('/conversations/:id/archive', c.archive);
router.put('/conversations/:id/mute', validate(s.muteSchema), c.mute);

router.get('/conversations/:id/messages', validate(s.listQuerySchema, 'query'), c.messages);
router.get('/conversations/:id/pinned', c.pinned);
router.post('/conversations/:id/messages', uploadChatFiles, validate(s.messageSchema), c.send);
router.post('/conversations/:id/read', validate(s.readSchema), c.read);
router.post('/conversations/:id/huddle', c.huddle);

router.patch('/messages/:id', validate(s.editSchema), c.edit);
router.delete('/messages/:id', c.remove);
router.put('/messages/:id/reactions', validate(s.reactionSchema), c.react);
router.put('/messages/:id/pin', validate(s.pinSchema), c.pin);

export default router;
