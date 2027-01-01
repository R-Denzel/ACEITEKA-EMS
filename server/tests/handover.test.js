// One test per problem found in the handover audit, so none of them can come back unnoticed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://ebmis:ebmis_dev@localhost:5433/ebmis_test';
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.CLIENT_URL = 'http://localhost:5173';
const uploadDir = path.join(os.tmpdir(), `aceiteka-handover-test-${process.pid}`);
process.env.UPLOAD_DIR = uploadDir;
for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_ALLOW_PLAINTEXT', 'MAIL_FROM']) process.env[k] = '';

const DEMO = 'Demo-Pass-2026', TEMP = 'Temporary-Pass-1', stamp = Date.now();
const emails = { one: `one-${stamp}@handover.test`, admin: `admin-${stamp}@handover.test` };
let request, prisma, app, session, schools;
const A = {};
const post = (agent, url, body = {}) => agent.post(url).set('Origin', process.env.CLIENT_URL).send(body);
async function login(email, password = DEMO) {
  const agent = request.agent(app);
  return { agent, res: await post(agent, '/api/auth/login', { email, password }) };
}
const upload = (rows, subjectCode) => A.results.post('/api/result-batches').set('Origin', process.env.CLIENT_URL)
  .field('sessionId', session.id).field('subjectCode', subjectCode)
  .attach('file', Buffer.from(['registration_number,mark', ...rows].join('\n')), 'marks.csv');
const entry = async (school, subjectCode, mark) => {
  const marks = (await prisma.candidate.findMany({ where: { sessionId: session.id, schoolId: school.id } })).map((c) => ({ candidateId: c.id, mark }));
  return post(A.results, '/api/result-batches/manual', { sessionId: session.id, schoolId: school.id, subjectCode, marks });
};
const codes = ['HA', 'HB', 'HC', 'HD', 'HE'].map((c) => `${c}${String(stamp).slice(-8)}`);
const [CONFLICT, PARALLEL, REJECT, BIG, LEGACY] = codes;

before(async () => {
  execSync('npx prisma migrate deploy', { stdio: 'ignore', env: process.env });
  request = (await import('supertest')).default;
  ({ prisma } = await import('../src/db.js'));
  const seed = await import('../prisma/seed.js');
  await seed.seedAccessControl(); await seed.seedDemo();
  app = (await import('../src/app.js')).createApp();
  for (const k of ['sysadmin', 'results', 'results2', 'approver', 'school1']) A[k] = (await login(`${k}@aceiteka.test`)).agent;
  schools = await prisma.school.findMany({ where: { code: { in: ['SCH001', 'SCH002'] } }, orderBy: { code: 'asc' } });
  session = await prisma.examinationSession.create({ data: { name: `Handover ${stamp}`, year: 2097, status: 'EXAM_ONGOING',
    subjects: { create: codes.map((code) => ({ subject: { create: { code, name: `Handover ${code}` } } })) } } });
  await prisma.candidate.createMany({ data: schools.map((s, i) => ({ registrationNumber: `H${i + 1}`, fullName: `Handover ${i + 1}`, schoolId: s.id, sessionId: session.id, subjectCodes: codes.filter((c) => c !== BIG) })) });
});

after(async () => {
  const where = { sessionId: session.id };
  await prisma.resultDistributionSchool.deleteMany({ where: { batch: where } });
  await prisma.resultBatch.deleteMany({ where });
  await prisma.candidate.deleteMany({ where });
  await prisma.examinationSession.delete({ where: { id: session.id } });
  await prisma.subject.deleteMany({ where: { code: { in: codes } } });
  await prisma.user.deleteMany({ where: { email: { in: Object.values(emails) } } });
  await prisma.$disconnect();
  await fs.rm(uploadDir, { recursive: true, force: true });
});

test('a damaged photo is refused and the system stays up', async () => {
  const damaged = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('not really an image')]);
  const r = await A.school1.post('/api/school-portal/official-entry-imports').set('Origin', process.env.CLIENT_URL)
    .field('sessionId', session.id).attach('file', damaged, 'form.png');
  assert.equal(r.status, 400); assert.match(r.body.error, /could not read this photo/);
  await new Promise((done) => { setTimeout(done, 300); });
  assert.equal((await request(app).get('/api/health')).status, 200);
});

test('a subject can have only one set of marks: one file for all schools, or one entry per school', async () => {
  const school = await entry(schools[0], CONFLICT, 90);
  assert.equal(school.status, 201);
  assert.equal((await upload(['H1,40', 'H2,40'], CONFLICT)).status, 409);
  assert.equal((await entry(schools[1], CONFLICT, 50)).status, 201, 'another school is not a conflict');
  for (const b of await prisma.resultBatch.findMany({ where: { sessionId: session.id, subjectCode: CONFLICT } }))
    assert.equal((await post(A.approver, `/api/result-batches/${b.id}/reject`, { note: 'Use the file instead' })).status, 200);
  assert.equal((await upload(['H1,40', 'H2,40'], CONFLICT)).status, 201, 'rejected marks no longer block the file');
  assert.equal((await entry(schools[0], CONFLICT, 90)).status, 409);
});

test('uploads at the same moment produce one set of marks, not several', async () => {
  const all = await Promise.all([1, 2, 3, 4].map((n) => upload([`H1,${n}`, `H2,${n}`], PARALLEL)));
  assert.ok(all.every((r) => r.status === 201));
  const batches = await prisma.resultBatch.findMany({ where: { sessionId: session.id, subjectCode: PARALLEL }, include: { results: true } });
  assert.equal(batches.length, 1); assert.equal(batches[0].results.length, 2);
  assert.equal(batches[0].results[0].mark, batches[0].results[1].mark, 'marks come from a single file');
});

test('two sets of marks saved before this rule cannot both be sent to a school', async () => {
  const user = await prisma.user.findUniqueOrThrow({ where: { email: 'results@aceiteka.test' } });
  const [c] = await prisma.candidate.findMany({ where: { sessionId: session.id, schoolId: schools[0].id } });
  const mk = (schoolId, mark) => prisma.resultBatch.create({ data: { sessionId: session.id, subjectCode: LEGACY, schoolId, status: 'APPROVED', enteredById: user.id, results: { create: [{ candidateId: c.id, mark }] } } });
  const [whole, single] = [await mk(null, 40), await mk(schools[0].id, 90)];
  assert.equal((await post(A.approver, `/api/result-batches/${whole.id}/release`)).status, 200);
  assert.equal((await post(A.approver, `/api/result-batches/${single.id}/release`)).status, 409);
});

test('rejected results can be entered again and go through the whole chain', async () => {
  const first = await upload(['H1,10', 'H2,10'], REJECT);
  assert.equal((await post(A.approver, `/api/result-batches/${first.body.id}/reject`, { note: 'Wrong scale' })).status, 200);
  const again = await upload(['H1,60', 'H2,70'], REJECT);
  assert.equal(again.status, 201); assert.equal(again.body.id, first.body.id);
  assert.equal((await post(A.results2, `/api/result-batches/${again.body.id}/check`)).status, 200);
  assert.equal((await post(A.approver, `/api/result-batches/${again.body.id}/approve`)).status, 200);
  assert.equal((await upload(['H1,61', 'H2,71'], REJECT)).status, 409, 'approved marks stay protected');
});

test('a marks file can hold more than 5,000 students, and is reviewed a page at a time', async () => {
  const n = 6000;
  await prisma.candidate.createMany({ data: Array.from({ length: n }, (_, i) => ({ registrationNumber: `BIG${String(i).padStart(5, '0')}`, fullName: `Big ${i}`, schoolId: schools[0].id, sessionId: session.id, subjectCodes: [BIG] })) });
  const r = await upload(Array.from({ length: n }, (_, i) => `BIG${String(i).padStart(5, '0')},${i % 101}`), BIG);
  assert.equal(r.status, 201, r.body.error); assert.equal(r.body.count, n);
  const last = (await A.results2.get(`/api/result-batches/${r.body.id}?page=30`)).body;
  assert.equal(last.resultCount, n); assert.equal(last.matching, n); assert.equal(last.results.at(-1).registrationNumber, 'BIG05999');
  const found = (await A.results2.get(`/api/result-batches/${r.body.id}?q=BIG05999`)).body;
  assert.equal(found.matching, 1); assert.equal(found.results[0].mark, 5999 % 101);
});

test('a one-time password opens nothing until the person chooses their own', async () => {
  const made = await post(A.sysadmin, '/api/users', { email: emails.one, fullName: 'Handover One', password: TEMP, roleKey: 'registration_officer' });
  assert.equal(made.status, 201);
  const { agent } = await login(emails.one, TEMP);
  assert.equal((await agent.get('/api/candidates')).status, 403);
  assert.equal((await post(agent, '/api/auth/change-password', { currentPassword: TEMP, newPassword: TEMP })).status, 400, 'must be a new password');
  assert.equal((await post(agent, '/api/auth/change-password', { currentPassword: TEMP, newPassword: 'My-Own-Pass-1' })).status, 200);
  assert.equal((await agent.get('/api/candidates')).status, 200);
});

test('signing out and changing a password end the old sessions', async () => {
  const first = await login(emails.one, 'My-Own-Pass-1'), second = await login(emails.one, 'My-Own-Pass-1');
  const copied = first.res.headers['set-cookie'][0].split(';')[0];
  const replay = () => request(app).get('/api/candidates').set('Cookie', copied);
  assert.equal((await replay()).status, 200);
  await post(first.agent, '/api/auth/logout');
  assert.equal((await replay()).status, 401, 'a copied cookie stops working after sign-out');
  assert.equal((await second.agent.get('/api/candidates')).status, 200, 'other devices stay signed in');
  const third = await login(emails.one, 'My-Own-Pass-1');
  assert.equal((await post(third.agent, '/api/auth/change-password', { currentPassword: 'My-Own-Pass-1', newPassword: 'My-Own-Pass-2' })).status, 200);
  assert.equal((await second.agent.get('/api/candidates')).status, 401);
  assert.equal((await third.agent.get('/api/candidates')).status, 200);
});

test('an administrator can reset a password; nobody else can', async () => {
  const user = await prisma.user.findUniqueOrThrow({ where: { email: emails.one } });
  const signedIn = (await login(emails.one, 'My-Own-Pass-2')).agent;
  await prisma.user.update({ where: { id: user.id }, data: { lockedUntil: new Date(Date.now() + 600000), failedLogins: 5 } });
  assert.equal((await post(A.results, `/api/users/${user.id}/reset-password`, { password: TEMP })).status, 403);
  assert.equal((await post(A.sysadmin, `/api/users/${user.id}/reset-password`, { password: TEMP })).status, 200);
  assert.equal((await signedIn.get('/api/candidates')).status, 401);
  const back = await login(emails.one, TEMP);
  assert.equal(back.res.status, 200, 'the reset also lifts a lock'); assert.equal(back.res.body.user.mustChangePassword, true);
  assert.equal(await prisma.activityLog.count({ where: { action: 'password.reset_by_admin', entityId: user.id } }), 1);
});

test('the reset link is emailed, and production says so when email is not set up', async () => {
  process.env.NODE_ENV = 'production';
  try {
    for (const email of [emails.one, 'nobody@handover.test']) assert.equal((await post(request(app), '/api/auth/forgot-password', { email })).status, 503);
  } finally { process.env.NODE_ENV = 'test'; }

  let received = '', data = false;
  const server = net.createServer((socket) => {
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      const text = chunk.toString();
      if (data) { received += text; if (received.includes('\r\n.\r\n')) { data = false; socket.write('250 ok\r\n'); } return; }
      if (/^DATA/i.test(text)) { data = true; socket.write('354 go\r\n'); } else if (/^QUIT/i.test(text)) socket.end('221 bye\r\n'); else socket.write('250 ok\r\n');
    });
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(server.address().port), SMTP_ALLOW_PLAINTEXT: 'true', MAIL_FROM: 'noreply@handover.test' });
  try {
    assert.equal((await post(request(app), '/api/auth/forgot-password', { email: emails.one })).status, 200);
    for (let i = 0; i < 50 && !received.includes('\r\n.\r\n'); i++) await new Promise((done) => { setTimeout(done, 100); });
  } finally { server.close(); process.env.SMTP_HOST = ''; }
  const token = received.replace(/=\r\n/g, '').match(/token=(?:3D)?([0-9a-f]{64})/)?.[1];
  assert.ok(received.includes(`To: ${emails.one}`)); assert.ok(token, 'the email carries a working link');
  assert.equal((await post(request(app), '/api/auth/reset-password', { token, newPassword: 'My-Own-Pass-3' })).status, 200);
  assert.equal((await (await login(emails.one, 'My-Own-Pass-3')).agent.get('/api/candidates')).status, 200);
});

test('setup creates the first administrator without demo accounts, and demo data is refused in production', async () => {
  const run = (script, args = [], env = {}) => {
    try { return { ok: true, out: execFileSync(process.execPath, [script, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe' }) }; } catch (e) { return { ok: false, out: e.stderr }; }
  };
  const password = (r) => r.out.match(/One-time password:\s+(\S+)/)[1];
  const made = run('scripts/setup.js', ['--email', emails.admin, '--name', 'First Admin'], { NODE_ENV: 'production' });
  assert.ok(made.ok, made.out);
  assert.equal((await login(emails.admin, password(made))).res.body.user.roles[0], 'system_admin');
  assert.equal(run('scripts/setup.js', ['--email', emails.admin, '--name', 'First Admin']).ok, false, 'an existing account is not touched');
  const reset = run('scripts/setup.js', ['--email', emails.admin, '--reset-password']);
  assert.equal((await login(emails.admin, password(reset))).res.status, 200);
  const demo = run('prisma/seed.js', [], { NODE_ENV: 'production' });
  assert.equal(demo.ok, false); assert.match(demo.out, /refused in production/);
  assert.match(run('prisma/seed.js').out, /Seeded roles/, 'the documented demo command works on this operating system');
});
