import { Router } from 'express';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import * as authController from '../controllers/authController.js';
import {
  registerSchema,
  loginSchema,
  verifyOtpSchema,
  resendOtpSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  switchOrganizationSchema,
  selectOrganizationSchema,
} from '../validators/authSchemas.js';

const router = Router();

// Slows down password guessing and code guessing.
// Two limits, because a whole office logs in from ONE IP address (shared Wi-Fi):
//   per account  → 20 tries per 15 min for one email / one log-in in progress (stops guessing)
//   per address  → 300 tries per 15 min from one IP (stops someone trying many accounts)
// A single per-IP limit of 30 would lock out an office of 15+ people on a Monday morning.
const tooMany = { message: 'Too many attempts. Please try again in a few minutes.' };

// Which account this request is about: the email typed in, or the user inside the
// log-in token (read without checking it   it's only used to group attempts)
function accountKey(req) {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (email) return `email:${email}`;
  const token = req.body?.challengeToken || req.body?.selectToken;
  const userId = typeof token === 'string' ? jwt.decode(token)?.sub : null;
  return userId ? `user:${userId}` : 'none';
}

const perAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}|${accountKey(req)}`,
  message: tooMany,
});
const perAddressLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: tooMany,
});
const authLimiter = [perAddressLimiter, perAccountLimiter];

router.post('/register', authLimiter, validate(registerSchema), authController.register);
router.post('/login', authLimiter, validate(loginSchema), authController.login);
router.post('/verify-otp', authLimiter, validate(verifyOtpSchema), authController.verifyOtp);
router.post('/select-organization', authLimiter, validate(selectOrganizationSchema), authController.selectOrganization);
router.post('/resend-otp', authLimiter, validate(resendOtpSchema), authController.resendOtp);
router.post('/forgot-password', authLimiter, validate(forgotPasswordSchema), authController.forgotPassword);
router.post('/reset-password', authLimiter, validate(resetPasswordSchema), authController.resetPassword);

router.post('/refresh', authController.refresh);
router.post('/logout', authController.logout);
router.get('/me', requireAuth, authController.me);
router.post('/switch-organization', requireAuth, validate(switchOrganizationSchema), authController.switchOrganization);

export default router;
