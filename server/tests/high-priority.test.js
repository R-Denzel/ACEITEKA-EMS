// One test per high-priority problem in the handover report.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import JSZip from 'jszip';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://ebmis:ebmis_dev@localhost:5433/ebmis_test';
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.CLIENT_URL = 'http://localhost:5173';

const DEMO = 'Demo-Pass-2026', stamp = Date.now(), tag = String(stamp).slice(-8), DAY = 86400000;
const CODE = `PA${tag}`, SMALL = `PB${tag}`, SPARE = `PC${tag}`;
let request, prisma, app, school, session, entries, groupIds;
const A = {};
const send = (method, agent, url, body = {}) => agent[method](url).set('Origin', process.env.CLIENT_URL).send(body);
const post = (...args) => send('post', ...args), patch = (...args) => send('patch', ...args);
const signIn = (email, password, ip = '10.0.0.1') => request(app).post('/api/auth/login').set('Origin', process.env.CLIENT_URL).set('X-Forwarded-For', ip).send({ email, password });
async function agentFor(email) { const agent = request.agent(app); assert.equal((await post(agent, '/api/auth/login', { email, password: DEMO })).status, 200); return agent; }
const marks = (rows, subjectCode) => A.results.post('/api/result-batches').set('Origin', process.env.CLIENT_URL).field('sessionId', session.id).field('subjectCode', subjectCode)
  .attach('file', Buffer.from(['registration_number,mark', ...rows].join('\n')), 'marks.csv');
const register = (buffer, name = 'students.csv', agent = A.school) => agent.post('/api/school-portal/submissions').set('Origin', process.env.CLIENT_URL).field('sessionId', entries.id).attach('file', buffer, name);
const students = (from, n) => Buffer.from(['registration_number,full_name,date_of_birth,gender,subjects', ...Array.from({ length: n }, (_, i) => `P${tag}/${from + i},Student ${i},2009-03-25,F,${CODE}`)].join('\n'));
const day = (offset) => new Date(Date.now() + 3 * 3600000 + offset * DAY).toISOString().slice(0, 10); // East Africa Time

before(async () => {
  execSync('npx prisma migrate deploy', { stdio: 'ignore', env: process.env });
  request = (await import('supertest')).default;
  ({ prisma } = await import('../src/db.js'));
  const seed = await import('../prisma/seed.js');
  await seed.seedAccessControl(); await seed.seedDemo();
  app = (await import('../src/app.js')).createApp();
  const { default: bcrypt } = await import('bcryptjs');
  const role = (key) => prisma.role.findUniqueOrThrow({ where: { key } });
  school = await prisma.school.create({ data: { code: `P${tag}`, name: `Priority School ${tag}` } });
  const passwordHash = await bcrypt.hash(DEMO, 4);
  await prisma.user.create({ data: { email: `school-${stamp}@priority.test`, fullName: 'Priority School', userType: 'SCHOOL', schoolId: school.id, passwordHash, roles: { create: [{ roleId: (await role('school_admin')).id }] } } });
  await prisma.user.create({ data: { email: `victim-${stamp}@priority.test`, fullName: 'Priority Victim', passwordHash, roles: { create: [{ roleId: (await role('registration_officer')).id }] } } });
  for (const k of ['examadmin', 'registration', 'results', 'results2', 'approver']) A[k] = await agentFor(`${k}@aceiteka.test`);
  A.school = await agentFor(`school-${stamp}@priority.test`);
  const subjects = [];
  for (const [code, maxMark] of [[CODE, 100], [SMALL, 50], [SPARE, 100]]) subjects.push(await prisma.subject.create({ data: { code, maxMark, name: `Priority ${code}` } }));
  groupIds = [(await prisma.subjectGroup.create({ data: { name: `Priority ${tag}`, minSubjects: 1, maxSubjects: 3, subjects: { create: subjects.map((s) => ({ subjectId: s.id })) } } })).id];
  const mk = (name, status) => prisma.examinationSession.create({ data: { name: `${name} ${stamp}`, year: 2096, status, subjects: { create: subjects.map((s) => ({ subjectId: s.id })) } } });
  session = await mk('Priority Marks', 'EXAM_ONGOING'); entries = await mk('Priority Entries', 'REGISTRATION_OPEN');
  await prisma.candidate.create({ data: { registrationNumber: 'M1', fullName: 'Marked One', schoolId: school.id, sessionId: session.id, subjectCodes: [CODE, SMALL] } });
});

after(async () => {
  const where = { sessionId: { in: [session.id, entries.id] } };
  await prisma.resultCorrection.deleteMany({ where: { result: { batch: where } } });
  await prisma.resultDistributionSchool.deleteMany({ where: { batch: where } });
  await prisma.resultBatch.deleteMany({ where });
  await prisma.candidate.deleteMany({ where });
  await prisma.candidateSubmission.deleteMany({ where });
  await prisma.examinationSession.deleteMany({ where: { id: where.sessionId } });
  await prisma.subjectGroup.deleteMany({ where: { id: { in: groupIds } } });
  await prisma.subject.deleteMany({ where: { code: { endsWith: tag } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `${stamp}@priority.test` } } });
  await prisma.school.delete({ where: { id: school.id } });
  await prisma.$disconnect();
});

test('registration dates are enforced, including the whole closing day', async () => {
  const dates = (registrationOpens, registrationCloses) => patch(A.examadmin, `/api/sessions/${entries.id}`, { registrationOpens, registrationCloses });
  const accepts = async () => (await A.school.get('/api/school-portal/sessions')).body.items.find((s) => s.id === entries.id).acceptsEntries;
  await dates(day(-10), day(-1));
  const late = await register(students(0, 1)); assert.equal(late.status, 400); assert.match(late.body.error, /has closed/); assert.equal(await accepts(), false);
  await dates(day(1), day(5));
  assert.match((await register(students(0, 1))).body.error, /not opened yet/);
  await dates(day(-10), day(0));
  assert.equal(await accepts(), true, 'the closing day itself is open');
  assert.equal((await register(students(0, 1))).status, 201);
});

test('changing the status of a session keeps its dates', async () => {
  const before = await prisma.examinationSession.findUniqueOrThrow({ where: { id: entries.id } });
  assert.equal((await patch(A.examadmin, `/api/sessions/${entries.id}`, { status: 'REGISTRATION_CLOSED' })).status, 200);
  const after = await prisma.examinationSession.findUniqueOrThrow({ where: { id: entries.id } });
  assert.deepEqual([after.registrationOpens, after.registrationCloses], [before.registrationOpens, before.registrationCloses]);
  assert.equal((await patch(A.examadmin, `/api/sessions/${entries.id}`, { registrationCloses: day(-20) })).status, 400, 'still checked against the saved opening date');
  assert.equal((await patch(A.examadmin, `/api/sessions/${entries.id}`, { status: 'REGISTRATION_OPEN', registrationOpens: null, registrationCloses: null })).body.registrationCloses, null, 'dates can still be cleared on purpose');
});

let batchId;
test('marks files and corrections respect the highest mark of the subject', async () => {
  assert.equal((await marks(['M1,80'], SMALL)).status, 422);
  const ok = await marks(['M1,45'], SMALL); assert.equal(ok.status, 201); batchId = ok.body.id;
  assert.equal((await post(A.results2, `/api/result-batches/${batchId}/check`)).status, 200);
  assert.equal((await post(A.approver, `/api/result-batches/${batchId}/approve`)).status, 200);
  const { body } = await A.results.get(`/api/result-batches/${batchId}`); assert.equal(body.maxMark, 50);
  assert.equal((await post(A.results, '/api/result-corrections', { resultId: body.results[0].id, newMark: 51, reason: 'over the top' })).status, 400);
});

test('only the newest correction can be approved, and one can be rejected', async () => {
  const resultId = (await A.results.get(`/api/result-batches/${batchId}`)).body.results[0].id;
  const ask = (newMark) => post(A.results, '/api/result-corrections', { resultId, newMark, reason: 'marking error' });
  const older = (await ask(10)).body, newer = (await ask(48)).body;
  const waiting = (await A.approver.get('/api/result-corrections?pending=1')).body.items.filter((c) => c.resultId === resultId);
  assert.deepEqual(waiting.map((c) => [c.id, c.requestedBy]), [[newer.id, 'Results Officer']]);
  assert.equal((await post(A.approver, `/api/result-corrections/${newer.id}/approve`)).status, 200);
  assert.equal((await post(A.approver, `/api/result-corrections/${older.id}/approve`)).status, 409);
  const mark = async () => (await prisma.result.findUniqueOrThrow({ where: { id: resultId } })).mark;
  assert.equal(await mark(), 48);
  const unwanted = (await ask(1)).body;
  assert.equal((await post(A.results2, `/api/result-corrections/${unwanted.id}/reject`)).status, 403);
  assert.equal((await post(A.approver, `/api/result-corrections/${unwanted.id}/reject`)).status, 200);
  assert.equal((await post(A.approver, `/api/result-corrections/${unwanted.id}/approve`)).status, 409);
  assert.equal(await mark(), 48);
});

test('a subject in use keeps its code, papers and place in the session', async () => {
  const id = Object.fromEntries((await prisma.subject.findMany({ where: { code: { endsWith: tag } } })).map((s) => [s.code, s.id]));
  assert.equal((await patch(A.examadmin, `/api/subjects/${id[CODE]}`, { code: `PX${tag}` })).status, 409);
  assert.equal((await patch(A.examadmin, `/api/subjects/${id[CODE]}`, { name: 'Better name' })).status, 200);
  assert.equal((await patch(A.examadmin, `/api/subjects/${id[SPARE]}`, { code: `PD${tag}` })).status, 200, 'an unused code can change');
  assert.equal((await patch(A.examadmin, `/api/subjects/${id[SMALL]}`, { maxMark: 40 })).status, 409, 'a mark of 48 exists');
  assert.equal((await patch(A.examadmin, `/api/subjects/${id[SMALL]}`, { papers: [{ number: 1, code: `${SMALL}/1` }] })).status, 409);
  const choose = (subjectIds) => send('put', A.examadmin, `/api/sessions/${session.id}/subjects`, { subjectIds });
  const refused = await choose([]); assert.equal(refused.status, 409); assert.ok(refused.body.error.includes(CODE)); assert.ok(!refused.body.error.includes(`PD${tag}`));
  assert.equal((await choose([id[CODE], id[SMALL]])).status, 200, 'an unused subject can be removed');
});

test('guessing a password blocks only the guesser, and says nothing about who has an account', async () => {
  const email = `victim-${stamp}@priority.test`, tries = async (address) => { let r; for (let i = 0; i < 6; i++) r = await signIn(address, 'wrong-password-1', '10.0.0.66'); return [r.status, r.body.error]; };
  const known = await tries(email);
  assert.equal(known[0], 429); assert.deepEqual(await tries(`nobody-${stamp}@priority.test`), known);
  assert.equal((await signIn(email, DEMO, '10.0.0.66')).status, 429);
  assert.equal((await signIn(email, DEMO, '10.0.0.7')).status, 200, 'the real person, elsewhere, is not affected');
});

test('an account lock that has run out does not return at the next slip', async () => {
  const email = `victim-${stamp}@priority.test`;
  await prisma.user.update({ where: { email }, data: { failedLogins: 100, lockedUntil: new Date(Date.now() + 60000) } });
  assert.equal((await signIn(email, DEMO, '10.0.0.8')).status, 401, 'locked after attempts from many addresses');
  await prisma.user.update({ where: { email }, data: { lockedUntil: new Date(Date.now() - 1000) } });
  assert.equal((await signIn(email, 'wrong-password-1', '10.0.0.9')).status, 401);
  assert.equal((await signIn(email, DEMO, '10.0.0.9')).status, 200);
});

test('an office sharing one address can sign in many times in production', async () => {
  process.env.NODE_ENV = 'production';
  let office;
  try { ({ createApp: office } = await import('../src/app.js')); const { authRouter } = await import('../src/routes/auth.js?production'); const { default: express } = await import('express');
    const live = express(); live.set('trust proxy', 1); live.use(express.json(), authRouter);
    for (let i = 0; i < 25; i++) assert.equal((await request(live).post('/login').send({ email: `victim-${stamp}@priority.test`, password: DEMO })).status, 200, `sign-in ${i + 1}`);
  } finally { process.env.NODE_ENV = 'test'; }
  assert.ok(office);
});

test('switching off a school ends its access at once', async () => {
  assert.equal((await patch(A.examadmin, `/api/schools/${school.id}`, { isActive: false })).status, 200);
  assert.equal((await A.school.get('/api/school-portal/submissions')).status, 401);
  assert.equal((await signIn(`school-${stamp}@priority.test`, DEMO, '10.0.0.3')).status, 403);
  await patch(A.examadmin, `/api/schools/${school.id}`, { isActive: true });
  assert.equal((await A.school.get('/api/school-portal/submissions')).status, 200);
});

test('an oversized Excel file is refused and never holds up other people', async () => {
  const book = async (sheet) => {
    const zip = new JSZip(), ns = 'http://schemas.openxmlformats.org', rel = `${ns}/officeDocument/2006/relationships`;
    const rels = (type, target) => `<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`;
    zip.file('_rels/.rels', rels('officeDocument', 'xl/workbook.xml'));
    zip.file('xl/_rels/workbook.xml.rels', rels('worksheet', 'worksheets/sheet1.xml'));
    zip.file('xl/workbook.xml', `<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`);
    zip.file('xl/worksheets/sheet1.xml', `<worksheet xmlns="${ns}/spreadsheetml/2006/main"><sheetData>${sheet}</sheetData></worksheet>`);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  };
  const huge = await book(' '.repeat(120 * 1024 * 1024)); // small to send, 120 MB once opened
  const refused = await register(huge, 'students.xlsx'); assert.equal(refused.status, 400); assert.match(refused.body.error, /too large once opened/);

  const slow = await book(Array.from({ length: 300000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>1</v></c></row>`).join(''));
  let done = false, worst = 0;
  const upload = register(slow, 'students.xlsx').then((r) => { done = true; return r; });
  while (!done) { const start = Date.now(); await request(app).get('/api/health'); worst = Math.max(worst, Date.now() - start); await new Promise((next) => { setTimeout(next, 20); }); }
  assert.equal((await upload).status, 400);
  assert.ok(worst < 1000, `other requests waited ${worst} ms`);
});

test('lists are paged with a total, and refuse an unknown status', async () => {
  const sent = await register(students(1000, 120)); assert.equal(sent.status, 201, sent.body.error);
  const url = `/api/submissions?schoolId=${school.id}`;
  const first = (await A.registration.get(`${url}&pageSize=1`)).body, second = (await A.registration.get(`${url}&pageSize=1&page=2`)).body;
  assert.equal(first.total, 2); assert.equal(first.items.length, 1); assert.notEqual(first.items[0].id, second.items[0].id);
  const last = (await A.registration.get(`/api/submissions/${sent.body.id}?page=2`)).body;
  assert.equal(last.totalRecords, 120); assert.equal(last.records.length, 20, 'a reviewer can reach every student');
  for (const [who, path] of [['registration', 'submissions'], ['results', 'result-batches'], ['examadmin', 'nominations'], ['examadmin', 'exam-materials'], ['registration', 'official-entry-imports']]) {
    assert.equal((await A[who].get(`/api/${path}?status=nonsense`)).status, 400, path);
    assert.equal(typeof (await A[who].get(`/api/${path}`)).body.total, 'number', path);
  }
  assert.ok((await A.registration.get('/api/candidates?pageSize=-60000')).body.pageSize <= 100);
});
