import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { prisma } from '../db.js';
import { authenticate, SCHOOL_OFF, startSession, cookieOptions, COOKIE, HttpError } from '../middleware.js';
import { logActivity } from '../audit.js';
import { clearFailures, isBlocked, recordFailure } from '../signInGuard.js';
import { mailConfigured, sendPasswordReset } from '../mail.js';

export const authRouter = Router();

const limiter = (limit, options) => rateLimit({ windowMs: 15 * 60 * 1000, limit: process.env.NODE_ENV === 'test' ? 1000 : limit,
  message: { error: 'Too many attempts. Please wait a few minutes and try again.' }, ...options });
// A whole office can share one internet address, so successful sign-ins do not count towards its limit.
const loginLimiter = limiter(100, { skipSuccessfulRequests: true });
const passwordLimiter = limiter(20);
// Stops guessing spread over many addresses. Far too high for one person to use to lock somebody else out.
const ACCOUNT_MAX_FAILURES = 100;
const LOCK_MS = 15 * 60 * 1000;
// Compared against when the email is unknown, so the answer takes as long as for a real account.
const UNKNOWN_HASH = bcrypt.hashSync(crypto.randomUUID(), 12);

const passwordRule = z.string().min(10, 'Use at least 10 characters.')
  .regex(/[A-Za-z]/, 'Include at least one letter.').regex(/[0-9]/, 'Include at least one number.');

export const publicUser = (u) => ({
  id: u.id, email: u.email, fullName: u.fullName, userType: u.userType, schoolId: u.schoolId,
  roles: u.roles, permissions: [...u.permissions], mustChangePassword: u.mustChangePassword,
});

authRouter.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const { email, password } = z.object({ email: z.string().email('Enter a valid email address.'), password: z.string().min(1, 'Enter your password.') }).parse(req.body);
    const address = email.toLowerCase();
    // Same answer whether or not the account exists, so it reveals nothing.
    if (isBlocked(address, req.ip)) throw new HttpError(429, 'Too many wrong passwords. Please wait 15 minutes and try again, or reset your password.');
    const user = await prisma.user.findUnique({ where: { email: address }, include: { school: { select: { isActive: true } } } });
    const matches = await bcrypt.compare(password, user?.passwordHash ?? UNKNOWN_HASH);
    const locked = user?.lockedUntil > new Date();
    if (!user || !matches || locked) {
      recordFailure(address, req.ip);
      if (user && !matches && !locked) {
        // A lock that has run out starts a fresh count instead of locking again at the next slip.
        const failedLogins = user.lockedUntil ? 1 : { increment: 1 };
        const { failedLogins: failed } = await prisma.user.update({ where: { id: user.id }, data: { failedLogins, lockedUntil: null } });
        if (failed >= ACCOUNT_MAX_FAILURES) await prisma.user.update({ where: { id: user.id }, data: { lockedUntil: new Date(Date.now() + LOCK_MS) } });
      }
      await logActivity(req, 'login.failed', { entity: 'User', entityId: user?.id, userId: user?.id });
      throw new HttpError(401, 'Email or password is not correct.');
    }
    if (!user.isActive) throw new HttpError(403, 'This account has been switched off. Please contact ACEITEKA.');
    if (user.school && !user.school.isActive) throw new HttpError(403, SCHOOL_OFF);
    clearFailures(address, req.ip);
    await prisma.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() } });
    const token = await startSession(user.id);
    res.cookie(COOKIE, token, cookieOptions());
    await logActivity(req, 'login.success', { entity: 'User', entityId: user.id, userId: user.id });
    req.cookies = { [COOKIE]: token };
    authenticate(req, res, (e) => (e ? next(e) : res.json({ user: publicUser(req.user) })));
  } catch (e) { next(e); }
});

authRouter.post('/logout', authenticate, async (req, res, next) => {
  try { await prisma.userSession.deleteMany({ where: { id: req.user.sessionId } }); } catch (e) { return next(e); }
  await logActivity(req, 'logout', { entity: 'User', entityId: req.user.id });
  res.clearCookie(COOKIE, { ...cookieOptions(), maxAge: undefined });
  res.json({ ok: true });
});

authRouter.get('/me', authenticate, (req, res) => res.json({ user: publicUser(req.user) }));

authRouter.post('/change-password', authenticate, async (req, res, next) => {
  try {
    const body = z.object({ currentPassword: z.string().min(1, 'Enter your current password.'), newPassword: passwordRule }).parse(req.body);
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!(await bcrypt.compare(body.currentPassword, user.passwordHash))) throw new HttpError(400, 'Your current password is not correct.');
    if (body.newPassword === body.currentPassword) throw new HttpError(400, 'Your new password must be different from your current one.');
    // Every other signed-in browser is signed out; this one stays.
    await prisma.$transaction([
      prisma.user.update({ where: { id: user.id }, data: { passwordHash: await bcrypt.hash(body.newPassword, 12), mustChangePassword: false } }),
      prisma.userSession.deleteMany({ where: { userId: user.id, id: { not: req.user.sessionId } } }),
      prisma.passwordReset.deleteMany({ where: { userId: user.id, usedAt: null } }),
    ]);
    await logActivity(req, 'password.changed', { entity: 'User', entityId: user.id });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Password reset. The link is emailed (see DEPLOYMENT_GUIDE). Outside production, without email settings, it is printed to the server log.
authRouter.post('/forgot-password', passwordLimiter, async (req, res, next) => {
  try {
    const { email } = z.object({ email: z.string().email('Enter a valid email address.') }).parse(req.body);
    const canEmail = mailConfigured();
    // Same answer for every address, so it reveals nothing about who has an account.
    if (!canEmail && process.env.NODE_ENV === 'production') throw new HttpError(503, 'Password reset by email is not available. Please ask your ACEITEKA system administrator to reset your password.');
    const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (user && user.isActive) {
      const token = crypto.randomBytes(32).toString('hex');
      await prisma.passwordReset.create({ data: { userId: user.id, tokenHash: crypto.createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 60 * 60 * 1000) } });
      const link = `${process.env.CLIENT_URL}/reset-password?token=${token}`;
      // Not awaited: waiting would make registered addresses answer more slowly than unknown ones.
      if (canEmail) sendPasswordReset(user, link).catch((e) => console.error('Password reset email failed', e));
      else console.log(`[dev] Password reset link: ${link}`);
      await logActivity(req, 'password.reset_requested', { entity: 'User', entityId: user.id, userId: user.id });
    }
    res.json({ message: 'If that email is registered, a reset link has been sent.' });
  } catch (e) { next(e); }
});

authRouter.post('/reset-password', passwordLimiter, async (req, res, next) => {
  try {
    const { token, newPassword } = z.object({ token: z.string().min(10), newPassword: passwordRule }).parse(req.body);
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const rec = await prisma.passwordReset.findUnique({ where: { tokenHash: hash } });
    if (!rec || rec.usedAt || rec.expiresAt < new Date()) throw new HttpError(400, 'This reset link is not valid or has expired. Please ask for a new one.');
    const { email } = await prisma.user.findUniqueOrThrow({ where: { id: rec.userId }, select: { email: true } });
    await prisma.$transaction([
      prisma.user.update({ where: { id: rec.userId }, data: { passwordHash: await bcrypt.hash(newPassword, 12), mustChangePassword: false, failedLogins: 0, lockedUntil: null } }),
      prisma.passwordReset.update({ where: { id: rec.id }, data: { usedAt: new Date() } }),
      prisma.passwordReset.deleteMany({ where: { userId: rec.userId, usedAt: null } }),
      prisma.userSession.deleteMany({ where: { userId: rec.userId } }),
    ]);
    clearFailures(email);
    await logActivity(req, 'password.reset_completed', { entity: 'User', entityId: rec.userId, userId: rec.userId });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
