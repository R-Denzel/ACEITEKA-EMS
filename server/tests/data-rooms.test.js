import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import 'dotenv/config';
import { PDFDocument } from 'pdf-lib';

process.env.NODE_ENV = 'test';
// Blank, not deleted, so that loading .env cannot bring real mail settings back.
process.env.SMTP_HOST = '';
const testUploadDir = path.join(os.tmpdir(), `aceiteka-data-room-test-${process.pid}`);
process.env.UPLOAD_DIR = testUploadDir;
const testDatabaseUrl = new URL(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);
testDatabaseUrl.pathname = '/ebmis_test';
process.env.DATABASE_URL = testDatabaseUrl.toString();
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.CLIENT_URL = 'http://localhost:5173';

let prisma, agents, users, session, pdf;
const HOUR = 3600000;
const at = (offset) => new Date(Date.now() + offset).toISOString();
const call = (who, method, url, body) => agents[who][method](`/api${url}`).set('Origin', process.env.CLIENT_URL).send(body);
const binary = (res, done) => { const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => done(null, Buffer.concat(parts))); };
const getFile = (who, url) => agents[who].get(`/api${url}`).buffer(true).parse(binary);

async function makeRoom(extra = {}) {
  const res = await call('manager', 'post', '/data-rooms', { name: 'Mock papers for centres', sessionId: session.id, ...extra });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id;
}
const addDocument = (who, url, { title = 'Mathematics Paper 1', file = pdf, name = 'math-p1.pdf', releaseAt } = {}) => {
  const req = agents[who].post(`/api${url}/documents`).set('Origin', process.env.CLIENT_URL).field('title', title);
  if (releaseAt) req.field('releaseAt', releaseAt);
  return req.attach('file', file, { filename: name });
};
const give = (roomId, who, access, expiresAt) => call('manager', 'put', `/data-rooms/${roomId}/members`, { userId: users[who].id, access, expiresAt });
const activityOf = async (roomId) => (await call('manager', 'get', `/data-rooms/${roomId}/activity`)).body.items;

before(async () => {
  execSync('npx prisma migrate deploy', { stdio: 'ignore', env: process.env });
  const request = (await import('supertest')).default;
  ({ prisma } = await import('../src/db.js'));
  const seed = await import('../prisma/seed.js');
  await seed.seedAccessControl();
  await seed.seedDemo();
  const { createApp } = await import('../src/app.js');
  const app = createApp();
  agents = {}; users = {};
  for (const [name, email] of Object.entries({ manager: 'examadmin@aceiteka.test', sysadmin: 'sysadmin@aceiteka.test', setter: 'setter@aceiteka.test', printer: 'printer@aceiteka.test', school: 'school1@aceiteka.test', school2: 'school2@aceiteka.test', examiners: 'examiners@aceiteka.test', registration: 'registration@aceiteka.test' })) {
    agents[name] = request.agent(app);
    const login = await agents[name].post('/api/auth/login').set('Origin', process.env.CLIENT_URL).send({ email, password: seed.DEMO_PASSWORD });
    assert.equal(login.status, 200);
    users[name] = await prisma.user.findUniqueOrThrow({ where: { email } });
  }
  const subject = await prisma.subject.findUniqueOrThrow({ where: { code: 'MATH' } });
  session = await prisma.examinationSession.create({ data: { name: `Data Room Test ${Date.now()}`, year: 2097, status: 'REGISTRATION_OPEN', subjects: { create: [{ subjectId: subject.id }] } } });
  const source = await PDFDocument.create();
  source.addPage([595, 842]).drawText('Question 1');
  pdf = Buffer.from(await source.save());
});

after(async () => {
  if (prisma) await prisma.$disconnect();
  await fs.rm(testUploadDir, { recursive: true, force: true });
});

test('only managers control rooms, and outsiders cannot tell that a room exists', async () => {
  const id = await makeRoom();
  for (const who of ['sysadmin', 'setter', 'printer', 'school']) {
    const base = who === 'school' ? '/school-portal/data-rooms' : '/data-rooms';
    assert.equal((await call(who, 'post', '/data-rooms', { name: 'Not allowed' })).status, 403);
    assert.equal((await call(who, 'get', `${base}/${id}`)).status, 404);
    assert.equal((await call(who, 'get', base)).body.items.some((room) => room.id === id), false);
    assert.equal((await call(who, 'get', `/data-rooms/${id}/activity`)).status, 403);
    assert.equal((await call(who, 'put', `/data-rooms/${id}/members`, { userId: users[who].id })).status, 403);
  }
  assert.equal((await call('manager', 'post', '/data-rooms', { name: 'Backwards', opensAt: at(HOUR), closesAt: at(0) })).status, 400);
});

test('a school must accept the terms, sees a watermarked copy, and cannot download with view-only access', async () => {
  const id = await makeRoom();
  const room = `/school-portal/data-rooms/${id}`;
  const doc = (await addDocument('manager', `/data-rooms/${id}`)).body;
  assert.equal((await give(id, 'school', 'VIEW')).status, 201);

  const before = await call('school', 'get', room);
  assert.equal(before.body.needsAcceptance, true);
  assert.deepEqual(before.body.documents, []);
  assert.equal(before.body.members, undefined);
  assert.equal((await call('school', 'get', `${room}/documents/${doc.id}/view`)).status, 403);

  assert.equal((await call('school', 'post', `${room}/accept`)).status, 200);
  const listed = (await call('school', 'get', room)).body.documents[0];
  assert.deepEqual([listed.canView, listed.canDownload, listed.canWithdraw], [true, false, false]);

  const viewed = await getFile('school', `${room}/documents/${doc.id}/view`);
  assert.equal(viewed.status, 200);
  assert.match(viewed.headers['content-disposition'], /^inline/);
  assert.equal(viewed.body.subarray(0, 4).toString(), '%PDF');
  assert.notDeepEqual(viewed.body, pdf);
  assert.equal((await call('school', 'get', `${room}/documents/${doc.id}/download`)).status, 403);
  assert.equal((await addDocument('school', room)).status, 403);
  // The other school was never added.
  assert.equal((await call('school2', 'get', `${room}/documents/${doc.id}/view`)).status, 404);

  await give(id, 'school', 'DOWNLOAD');
  const downloaded = await getFile('school', `${room}/documents/${doc.id}/download`);
  assert.deepEqual(downloaded.body, pdf);

  const log = await activityOf(id);
  const mine = log.filter((item) => item.person?.id === users.school.id).map((item) => [item.action, item.details?.reason]).reverse();
  assert.deepEqual(mine, [['data_room.terms_accepted', undefined], ['data_room.document_viewed', undefined], ['data_room.access_refused', 'VIEW_ONLY'], ['data_room.document_downloaded', undefined]]);
  const csv = await call('manager', 'get', `/data-rooms/${id}/activity/export`);
  assert.match(csv.text, /school1@aceiteka\.test,data_room\.document_downloaded,Mathematics Paper 1/);
});

test('release time, opening times, locking, ending access and withdrawal each stop a document being opened', async () => {
  const id = await makeRoom();
  const room = `/school-portal/data-rooms/${id}`;
  await give(id, 'school', 'DOWNLOAD');
  await call('school', 'post', `${room}/accept`);
  const doc = (await addDocument('manager', `/data-rooms/${id}`, { releaseAt: at(HOUR) })).body;
  const open = async (who = 'school', base = room) => (await call(who, 'get', `${base}/documents/${doc.id}/download`)).status;
  const patch = (body) => call('manager', 'patch', `/data-rooms/${id}`, body);

  const listed = (await call('school', 'get', room)).body.documents[0];
  assert.deepEqual([listed.canView, listed.canDownload, listed.originalName], [false, false, null]);
  assert.equal(await open(), 403);
  assert.equal(await open('manager', `/data-rooms/${id}`), 200);
  await call('manager', 'patch', `/data-rooms/${id}/documents/${doc.id}`, { releaseAt: null });
  assert.equal(await open(), 200);

  await patch({ opensAt: at(HOUR) });
  assert.equal(await open(), 403);
  await patch({ opensAt: null, closesAt: at(-HOUR) });
  assert.equal(await open(), 403);
  await patch({ closesAt: null });

  assert.equal((await call('manager', 'post', `/data-rooms/${id}/lock`, { locked: true })).status, 400);
  await call('manager', 'post', `/data-rooms/${id}/lock`, { locked: true, reason: 'Suspected leak' });
  assert.equal(await open(), 423);
  assert.equal(await open('manager', `/data-rooms/${id}`), 423);
  assert.equal((await addDocument('manager', `/data-rooms/${id}`)).status, 423);
  await call('manager', 'post', `/data-rooms/${id}/lock`, { locked: false });
  assert.equal(await open(), 200);

  await give(id, 'school', 'DOWNLOAD', at(-1000));
  assert.equal(await open(), 404);
  await give(id, 'school', 'DOWNLOAD');
  assert.equal(await open(), 200);

  assert.equal((await call('manager', 'post', `/data-rooms/${id}/documents/${doc.id}/withdraw`, { reason: 'Wrong paper' })).status, 200);
  assert.equal(await open(), 410);
  assert.deepEqual((await call('school', 'get', room)).body.documents, []);

  const member = (await call('manager', 'get', `/data-rooms/${id}`)).body.members[0];
  assert.equal((await call('manager', 'delete', `/data-rooms/${id}/members/${member.id}`)).status, 200);
  assert.equal((await call('school', 'get', room)).status, 404);

  const reasons = (await activityOf(id)).filter((i) => i.action === 'data_room.access_refused').map((i) => i.details.reason).sort();
  assert.deepEqual(reasons, ['CLOSED', 'LOCKED', 'LOCKED', 'NOT_OPEN', 'NOT_RELEASED', 'WITHDRAWN']);
});

test('contributors can add and withdraw only their own documents, and unsafe or altered files are refused', async () => {
  const id = await makeRoom();
  await give(id, 'setter', 'CONTRIBUTE');
  const room = `/data-rooms/${id}`;
  assert.equal((await addDocument('setter', room)).status, 403, 'terms not accepted yet');
  await call('setter', 'post', `${room}/accept`);
  const own = await addDocument('setter', room, { releaseAt: at(HOUR) });
  assert.equal(own.status, 201, JSON.stringify(own.body));
  assert.equal((await call('setter', 'get', `${room}/documents/${own.body.id}/download`)).status, 200);
  const other = (await addDocument('manager', room, { title: 'Manager notes' })).body;
  assert.equal((await call('setter', 'post', `${room}/documents/${other.id}/withdraw`, { reason: 'Not mine' })).status, 403);
  assert.equal((await call('setter', 'post', `${room}/documents/${own.body.id}/withdraw`, { reason: 'New version' })).status, 200);

  assert.equal((await addDocument('setter', room, { file: Buffer.from('<script>alert(1)</script>'), name: 'paper.pdf' })).status, 400);
  const broken = await addDocument('setter', room, { title: 'Broken PDF', file: Buffer.from('%PDF-1.4\nnot really'), name: 'broken.pdf' });
  assert.equal(broken.status, 201);
  assert.equal(broken.body.canView, false);
  assert.equal((await call('setter', 'get', `${room}/documents/${broken.body.id}/view`)).status, 409);

  const { storageKey } = await prisma.dataRoomDocument.findUniqueOrThrow({ where: { id: other.id } });
  await fs.appendFile(path.join(testUploadDir, 'data-rooms', storageKey), 'tampered');
  assert.equal((await call('setter', 'get', `${room}/documents/${other.id}/download`)).status, 409);
});

test('nothing is handed over when the opening cannot be recorded', async () => {
  const id = await makeRoom();
  const doc = (await addDocument('manager', `/data-rooms/${id}`)).body;
  await prisma.$executeRawUnsafe('ALTER TABLE "ActivityLog" RENAME TO "ActivityLog_off"');
  try { assert.equal((await call('manager', 'get', `/data-rooms/${id}/documents/${doc.id}/download`)).status, 500); }
  finally { await prisma.$executeRawUnsafe('ALTER TABLE "ActivityLog_off" RENAME TO "ActivityLog"'); }
});

test('the exam paper room controls printing, and every room shows its workflow openings', async () => {
  const submitted = await agents.setter.post('/api/setter/materials').set('Origin', process.env.CLIENT_URL)
    .field('sessionId', session.id).field('subjectCode', 'MATH')
    .attach('script', pdf, { filename: 'script.pdf' }).attach('guide', pdf, { filename: 'guide.pdf' });
  assert.equal(submitted.status, 201);
  const paper = submitted.body.id;
  await call('manager', 'patch', `/exam-materials/${paper}/review`, { status: 'APPROVED' });

  const rooms = (await call('manager', 'get', '/data-rooms')).body.items.filter((r) => r.session?.id === session.id && r.kind !== 'SHARED');
  assert.deepEqual(rooms.map((r) => r.kind).sort(), ['ENTRY_FORMS', 'EXAMINER_DOCUMENTS', 'EXAM_MATERIALS']);
  const papers = rooms.find((r) => r.kind === 'EXAM_MATERIALS').id;
  const print = async () => (await call('printer', 'get', `/printer/materials/${paper}/script`)).status;
  const blocked = async () => (await call('printer', 'get', `/printer/dashboard?sessionId=${session.id}`)).body.materialsBlocked;
  const review = async () => (await call('manager', 'get', `/exam-materials/${paper}/script`)).status;

  assert.equal(await print(), 200);
  assert.equal(await blocked(), null);
  await call('manager', 'patch', `/data-rooms/${papers}`, { opensAt: at(HOUR) });
  assert.equal(await print(), 403);
  assert.match(await blocked(), /not opened yet/);
  assert.equal(await review(), 200, 'reviewers work before printing opens');
  await call('manager', 'patch', `/data-rooms/${papers}`, { opensAt: null, namedOnly: true });
  assert.equal(await print(), 403);
  assert.equal((await give(papers, 'school', 'DOWNLOAD')).status, 400);
  await give(papers, 'printer', 'DOWNLOAD');
  assert.equal(await print(), 200);
  await call('manager', 'post', `/data-rooms/${papers}/lock`, { locked: true, reason: 'Suspected leak' });
  assert.equal(await print(), 423);
  assert.equal(await review(), 423);
  // Being named for printing does not open the room page itself.
  assert.equal((await call('printer', 'get', `/data-rooms/${papers}`)).status, 404);
  const log = (await activityOf(papers)).map((i) => [i.action, i.document, i.person.email]);
  assert.ok(log.some(([action, document, email]) => action === 'exam_materials.downloaded' && document === 'script.pdf' && email === 'printer@aceiteka.test'));

  const nomination = await agents.school.post('/api/school-portal/nominations').set('Origin', process.env.CLIENT_URL)
    .field({ sessionId: session.id, fullName: 'Data Room Examiner', email: 'dr-examiner@example.test', subjectCode: 'MATH', qualifications: 'BSc Education' })
    .attach('documents', pdf, { filename: 'certificate.pdf' });
  const file = `/nominations/${nomination.body.id}/documents/${nomination.body.documents[0].id}`;
  assert.equal((await call('examiners', 'get', file)).status, 200);
  assert.equal((await call('school', 'get', `/school-portal${file}`)).status, 200);
  const examinerRoom = rooms.find((r) => r.kind === 'EXAMINER_DOCUMENTS').id;
  assert.deepEqual((await activityOf(examinerRoom)).map((i) => [i.document, i.person.email]), [['certificate.pdf', 'school1@aceiteka.test'], ['certificate.pdf', 'examiners@aceiteka.test']]);
  assert.equal((await call('manager', 'patch', `/data-rooms/${examinerRoom}`, { opensAt: at(HOUR) })).status, 409);
  await call('manager', 'post', `/data-rooms/${examinerRoom}/lock`, { locked: true, reason: 'Privacy complaint' });
  assert.equal((await call('examiners', 'get', file)).status, 423);

  const entryRoom = rooms.find((r) => r.kind === 'ENTRY_FORMS').id;
  await fs.mkdir(path.join(testUploadDir, 'official-entry-forms'), { recursive: true });
  await fs.writeFile(path.join(testUploadDir, 'official-entry-forms', `${session.id}.xlsx`), 'PK');
  const entry = await prisma.officialEntryImport.create({ data: { sessionId: session.id, uploadedById: users.manager.id, originalName: 'entries.xlsx', storageKey: `${session.id}.xlsx`, mimeType: 'application/octet-stream', sizeBytes: 2, source: 'UACE_WORKBOOK', formType: 'UACE_GENERAL', formYear: 2097 } });
  assert.equal((await call('registration', 'get', `/official-entry-imports/${entry.id}/file`)).status, 200);
  await call('manager', 'post', `/data-rooms/${entryRoom}/lock`, { locked: true, reason: 'Privacy complaint' });
  assert.equal((await call('registration', 'get', `/official-entry-imports/${entry.id}/file`)).status, 423);
  assert.deepEqual((await activityOf(entryRoom)).map((i) => i.action), ['data_room.access_refused', 'data_room.locked', 'official_entries.file_opened']);
});

test('people are emailed once when they gain access, and a failed email is recorded', async () => {
  const mails = [];
  const server = net.createServer((socket) => {
    let body = null;
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      const text = chunk.toString();
      if (body !== null) {
        body += text;
        if (body.endsWith('\r\n.\r\n')) { mails.push(body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))); body = null; socket.write('250 ok\r\n'); }
      } else if (/^DATA/i.test(text)) { body = ''; socket.write('354 go\r\n'); } else if (/^QUIT/i.test(text)) socket.end('221 bye\r\n'); else socket.write('250 ok\r\n');
    });
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  const id = await makeRoom({ closesAt: '2097-03-01T06:00:00Z' });
  await addDocument('manager', `/data-rooms/${id}`, { title: 'Secret paper title' });
  const waitFor = async (action, count) => {
    for (let i = 0; i < 50; i++) {
      const found = (await activityOf(id)).filter((item) => item.action === action);
      if (found.length >= count) return found;
      await new Promise((done) => { setTimeout(done, 50); });
    }
    throw new Error(`${action} was not recorded ${count} time(s)`);
  };
  assert.deepEqual((({ gained, emailing }) => [gained, emailing])((await give(id, 'setter', 'VIEW')).body), [true, false], 'email is not set up yet');
  Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(server.address().port), SMTP_ALLOW_PLAINTEXT: 'true', MAIL_FROM: 'noreply@aceiteka.test' });
  try {
    assert.equal((await give(id, 'school', 'VIEW')).body.emailing, true);
    await waitFor('data_room.member_emailed', 1);
    assert.match(mails[0], /To: school1@aceiteka\.test/);
    assert.ok(mails[0].includes(`http://localhost:5173/data-rooms/${id}`));
    assert.match(mails[0], /closes on 1 March 2097 at 09:00 \(East Africa Time\)/);
    assert.equal(mails[0].includes('Secret paper title'), false);

    assert.equal((await give(id, 'school', 'DOWNLOAD')).body.emailing, false, 'a change of access is not a new invitation');
    assert.equal((await give(id, 'school', 'DOWNLOAD', at(-1000))).body.emailing, false);
    assert.equal((await give(id, 'school', 'DOWNLOAD')).body.emailing, true, 'access came back after it had ended');
    await waitFor('data_room.member_emailed', 2);
    assert.equal(mails.length, 2);

    await new Promise((done) => { server.close(done); });
    const failed = await give(id, 'school2', 'VIEW');
    assert.equal(failed.status, 201, 'a mail problem does not stop access being given');
    assert.equal((await waitFor('data_room.member_email_failed', 1))[0].details.person, 'Hillview Administrator');
  } finally { server.close(); process.env.SMTP_HOST = ''; }
});
