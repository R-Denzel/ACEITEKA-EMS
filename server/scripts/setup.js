// Production setup: roles, permissions and the first System Administrator. No demo accounts.
// Safe to run again after an update: it refreshes the roles and never changes an existing account unless --reset-password is given.
import 'dotenv/config';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../src/db.js';
import { logActivity } from '../src/audit.js';
import { seedAccessControl } from '../prisma/seed.js';

const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, 'reset-password': { type: 'boolean' } } });

// 16 random letters and digits, always including at least one of each.
const oneTimePassword = () => `${crypto.randomBytes(12).toString('base64url').replace(/[-_]/g, 'x')}a7`;
const report = (email, password) => console.log(`\nSystem Administrator: ${email}\nOne-time password:    ${password}\n\nThis password is shown only now. You must choose your own when you first sign in.`);

try {
  await seedAccessControl();
  console.log('Roles and permissions are up to date.');

  const isAdmin = { roles: { some: { role: { key: 'system_admin' } } } };
  if (!values.email) {
    if (values['reset-password']) throw new Error('Add --email to say whose password to reset.');
    if (!await prisma.user.count({ where: { ...isAdmin, isActive: true } })) throw new Error('There is no System Administrator yet. Run: npm run db:setup -- --email you@example.org --name "Your Name"');
  } else {
    const email = z.string().email('That email address is not valid.').parse(values.email).toLowerCase();
    const existing = await prisma.user.findUnique({ where: { email } });
    const password = oneTimePassword();
    const passwordHash = await bcrypt.hash(password, 12);
    if (existing && !values['reset-password']) throw new Error(`An account for ${email} already exists. To reset a System Administrator's password, add --reset-password.`);
    if (existing) {
      if (!await prisma.user.count({ where: { id: existing.id, ...isAdmin } })) throw new Error(`${email} is not a System Administrator. Reset that password from Staff and School Accounts.`);
      await prisma.$transaction([
        prisma.user.update({ where: { id: existing.id }, data: { passwordHash, mustChangePassword: true, isActive: true, failedLogins: 0, lockedUntil: null } }),
        prisma.userSession.deleteMany({ where: { userId: existing.id } }),
        prisma.passwordReset.deleteMany({ where: { userId: existing.id, usedAt: null } }),
      ]);
      await logActivity(null, 'password.reset_by_setup', { entity: 'User', entityId: existing.id });
    } else {
      if (values['reset-password']) throw new Error(`There is no account for ${email}.`);
      if (!values.name?.trim()) throw new Error('Add --name "Your Name" for the new administrator.');
      const role = await prisma.role.findUniqueOrThrow({ where: { key: 'system_admin' } });
      const user = await prisma.user.create({ data: { email, fullName: values.name.trim(), passwordHash, userType: 'STAFF', mustChangePassword: true, roles: { create: [{ roleId: role.id }] } } });
      await logActivity(null, 'user.created_by_setup', { entity: 'User', entityId: user.id, after: { email, role: 'system_admin' } });
    }
    report(email, password);
  }
} catch (e) {
  console.error(e.issues ? e.issues[0].message : e.message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
