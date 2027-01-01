import jwt from 'jsonwebtoken';
import { prisma } from './db.js';

export const COOKIE = 'ebmis_session';
const secret = () => {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error('JWT_SECRET must be set (32+ characters).');
  return s;
};

const SESSION_HOURS = 8;

// The cookie only works while its UserSession row exists, so signing out or changing a password really ends it.
export async function startSession(userId) {
  await prisma.userSession.deleteMany({ where: { userId, expiresAt: { lt: new Date() } } });
  const session = await prisma.userSession.create({ data: { userId, expiresAt: new Date(Date.now() + SESSION_HOURS * 60 * 60 * 1000) } });
  return jwt.sign({ sub: userId, sid: session.id }, secret(), { expiresIn: `${SESSION_HOURS}h` });
}

export const cookieOptions = () => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
  maxAge: SESSION_HOURS * 60 * 60 * 1000,
  path: '/',
});

export class HttpError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

export const SCHOOL_OFF = 'Your school has been switched off in this system. Please contact ACEITEKA.';

// Loads the user, roles and permissions fresh from the database on every request,
// so deactivated accounts and permission changes take effect immediately.
export async function authenticate(req, _res, next) {
  try {
    const token = req.cookies?.[COOKIE];
    if (!token) throw new HttpError(401, 'Please sign in to continue.');
    let payload;
    try { payload = jwt.verify(token, secret()); } catch { throw new HttpError(401, 'Your session has ended. Please sign in again.'); }
    const session = payload.sid && await prisma.userSession.findUnique({
      where: { id: payload.sid },
      include: { user: { include: { school: { select: { isActive: true } }, roles: { include: { role: { include: { permissions: { include: { permission: true } } } } } } } } },
    });
    if (!session || session.expiresAt < new Date()) throw new HttpError(401, 'Your session has ended. Please sign in again.');
    const { user } = session;
    if (!user || !user.isActive) throw new HttpError(401, 'This account is not active.');
    if (user.school && !user.school.isActive) throw new HttpError(401, SCHOOL_OFF);
    req.user = {
      sessionId: session.id, id: user.id, email: user.email, fullName: user.fullName, userType: user.userType,
      schoolId: user.schoolId, mustChangePassword: user.mustChangePassword,
      roles: user.roles.map((r) => r.role.key),
      permissions: new Set(user.roles.flatMap((r) => r.role.permissions.map((p) => p.permission.key))),
    };
    next();
  } catch (e) { next(e); }
}

// Someone on a one-time password can only choose their own password, whatever page or tool they use.
export const requireOwnPassword = (req, _res, next) =>
  req.user.mustChangePassword ? next(new HttpError(403, 'Please choose your own password before you continue.')) : next();

export const requirePermission = (...keys) => (req, _res, next) => {
  if (!req.user || !keys.every((k) => req.user.permissions.has(k))) return next(new HttpError(403, 'You do not have permission to do this.'));
  next();
};

// Staff-only and school-only gates. School routes take the school from the session, never the request.
export const staffOnly = (req, _res, next) =>
  req.user?.userType === 'STAFF' ? next() : next(new HttpError(403, 'This area is for ACEITEKA staff only.'));
export const schoolOnly = (req, _res, next) =>
  req.user?.userType === 'SCHOOL' && req.user.schoolId && req.user.permissions.has('school.portal')
    ? next() : next(new HttpError(403, 'This area is for school accounts only.'));

export function errorHandler(err, _req, res, _next) {
  if (err.name === 'ZodError') {
    return res.status(400).json({ error: 'Please check the highlighted fields.',
      fields: Object.fromEntries(err.issues.map((i) => [i.path.join('.'), i.message])) });
  }
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? 'Something went wrong. Please try again.' : err.message });
}
