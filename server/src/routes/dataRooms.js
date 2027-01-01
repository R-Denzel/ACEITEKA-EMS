import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requirePermission, HttpError } from '../middleware.js';
import { logActivity, recordAccess } from '../audit.js';
import { mailConfigured, sendDataRoomAccess } from '../mail.js';
import { csvEscape } from '../studentFile.js';
import { sniffDocument } from './examiners.js';
import { ensureSystemRooms, memberIsActive, readRoomFile, refuse, removeRoomFile, roomBlock, roomState, storeRoomFile, watermarkPdf } from '../dataRooms.js';

const OFFICE = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
const uploadFile = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (!err) return next();
  next(new HttpError(400, err.code === 'LIMIT_FILE_SIZE' ? 'The document is too large. The limit is 20 MB.' : 'The document could not be uploaded.'));
});

function documentKind(file) {
  const known = sniffDocument(file.buffer);
  if (known) return known;
  const ext = file.originalname.toLowerCase().split('.').pop();
  return OFFICE[ext] && file.buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ? { ext, mime: OFFICE[ext] } : null;
}

const isManager = (req) => req.user.userType === 'STAFF' && req.user.permissions.has('datarooms.manage');
const date = z.string().datetime({ offset: true, message: 'Enter a valid date and time.' }).nullable().optional();
const toDate = (value) => (value === undefined ? undefined : value ? new Date(value) : null);
const ACCESS = z.enum(['VIEW', 'DOWNLOAD', 'CONTRIBUTE']);
const roomInclude = { session: { select: { id: true, name: true, year: true } } };

const roomSummary = (room) => ({
  id: room.id, kind: room.kind, name: room.name, description: room.description, session: room.session,
  opensAt: room.opensAt, closesAt: room.closesAt, namedOnly: room.namedOnly,
  lockedAt: room.lockedAt, lockReason: room.lockReason, state: roomState(room), createdAt: room.createdAt,
});

const released = (doc, now = new Date()) => !doc.releaseAt || now >= doc.releaseAt;

function documentSummary(doc, { manager, member, userId }) {
  const open = !doc.withdrawnAt && (manager || released(doc) || doc.uploadedById === userId);
  return {
    id: doc.id, title: doc.title, mimeType: doc.mimeType, sizeBytes: doc.sizeBytes, releaseAt: doc.releaseAt, createdAt: doc.createdAt,
    withdrawnAt: doc.withdrawnAt, withdrawReason: doc.withdrawReason,
    originalName: open || manager ? doc.originalName : null,
    uploadedBy: doc.uploadedBy?.fullName,
    canView: open && doc.viewable,
    canDownload: open && (manager || member?.access !== 'VIEW'),
    canWithdraw: !doc.withdrawnAt && (manager || (member?.access === 'CONTRIBUTE' && doc.uploadedById === userId)),
    ...(manager ? { sha256: doc.sha256, viewable: doc.viewable } : {}),
  };
}

// Loads the room for its managers and current members. Everyone else gets "not found", so room names never leak.
async function loadRoom(req, _res, next) {
  try {
    const room = await prisma.dataRoom.findUnique({ where: { id: req.params.id }, include: { ...roomInclude, members: { where: { userId: req.user.id } } } });
    const manager = isManager(req);
    const member = room?.kind === 'SHARED' && memberIsActive(room.members[0]) ? room.members[0] : null;
    if (!room || (!manager && !member)) throw new HttpError(404, 'Data room not found.');
    req.room = room;
    req.access = { manager, member, userId: req.user.id };
    next();
  } catch (e) { next(e); }
}

const sharedOnly = (req, _res, next) => next(req.room.kind === 'SHARED' ? undefined
  : new HttpError(409, 'This room follows an examination workflow. Its documents are added and opened from that workflow\'s own page.'));

const requireAccepted = (req) => {
  if (!req.access.manager && !req.access.member.acceptedAt) throw new HttpError(403, 'Accept the confidentiality terms before using this data room.');
};

function canContribute(req, _res, next) {
  try {
    if (!req.access.manager && req.access.member.access !== 'CONTRIBUTE') throw new HttpError(403, 'You cannot add documents to this data room.');
    requireAccepted(req);
    const block = roomBlock(req.room, { limited: !req.access.manager });
    if (block) throw new HttpError(block.status, block.message);
    next();
  } catch (e) { next(e); }
}

const openDocument = (mode) => async (req, res, next) => {
  try {
    requireAccepted(req);
    const { manager, member, userId } = req.access;
    const doc = await prisma.dataRoomDocument.findFirst({ where: { id: req.params.docId, roomId: req.room.id } });
    if (!doc) throw new HttpError(404, 'Document not found.');
    const ref = { entity: 'DataRoomDocument', entityId: doc.id, name: doc.title };
    const block = roomBlock(req.room, { limited: !manager })
      || (doc.withdrawnAt && { status: 410, reason: 'WITHDRAWN', message: 'This document has been withdrawn.' })
      || (!manager && doc.uploadedById !== userId && !released(doc) && { status: 403, reason: 'NOT_RELEASED', message: 'This document has not been released yet.' })
      || (mode === 'download' && !manager && member.access === 'VIEW' && { status: 403, reason: 'VIEW_ONLY', message: 'You can view this document on screen but not download it.' });
    if (block) await refuse(req, req.room, block, ref);
    if (mode === 'view' && !doc.viewable) throw new HttpError(409, 'This document cannot be shown on screen. Only readable PDF files can.');

    let data = await readRoomFile(doc);
    if (mode === 'view') data = await watermarkPdf(data, [req.user.fullName, req.user.email, `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`]);
    await recordAccess(req, mode === 'view' ? 'data_room.document_viewed' : 'data_room.document_downloaded',
      { entity: 'DataRoomDocument', entityId: doc.id, dataRoomId: req.room.id, after: { document: doc.title, sha256: doc.sha256 } });
    res.setHeader('Content-Type', doc.mimeType);
    res.setHeader('Content-Disposition', `${mode === 'view' ? 'inline' : 'attachment'}; filename="${doc.originalName.replace(/[^\w.\- ]/g, '_')}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(data);
  } catch (e) { next(e); }
};

// =========== For everyone who has been given a room: staff and schools ===========
export function registerDataRoomMember(router) {
  router.get('/data-rooms', async (req, res, next) => {
    try {
      const manager = isManager(req);
      if (manager) await ensureSystemRooms();
      const now = new Date();
      const rooms = await prisma.dataRoom.findMany({
        where: manager ? {} : { kind: 'SHARED', members: { some: { userId: req.user.id, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } } },
        orderBy: { createdAt: 'desc' },
        include: { ...roomInclude, _count: { select: { members: true, documents: { where: { withdrawnAt: null } } } } },
      });
      res.json({ canManage: manager, items: rooms.map((room) => ({ ...roomSummary(room), documentCount: room._count.documents, ...(manager ? { memberCount: room._count.members } : {}) })) });
    } catch (e) { next(e); }
  });

  router.get('/data-rooms/:id', loadRoom, async (req, res, next) => {
    try {
      const { manager, member } = req.access;
      const needsAcceptance = !manager && !member.acceptedAt;
      const [documents, members] = await Promise.all([
        needsAcceptance ? [] : prisma.dataRoomDocument.findMany({ where: { roomId: req.room.id, ...(manager ? {} : { withdrawnAt: null }) }, orderBy: { createdAt: 'desc' }, include: { uploadedBy: { select: { fullName: true } } } }),
        manager ? prisma.dataRoomMember.findMany({ where: { roomId: req.room.id }, orderBy: { createdAt: 'asc' }, include: { user: { select: { id: true, fullName: true, email: true, isActive: true, school: { select: { name: true } } } } } }) : [],
      ]);
      const blocked = roomBlock(req.room, { limited: !manager });
      res.json({
        ...roomSummary(req.room), canManage: manager, needsAcceptance,
        access: manager ? 'MANAGE' : member.access, accessEndsAt: member?.expiresAt ?? null,
        blockedMessage: blocked?.message ?? null,
        canUpload: !blocked && !needsAcceptance && req.room.kind === 'SHARED' && (manager || member.access === 'CONTRIBUTE'),
        documents: documents.map((doc) => documentSummary(doc, req.access)),
        ...(manager ? { members: members.map((m) => ({ id: m.id, access: m.access, expiresAt: m.expiresAt, acceptedAt: m.acceptedAt, active: memberIsActive(m) && m.user.isActive, user: { id: m.user.id, fullName: m.user.fullName, email: m.user.email, school: m.user.school?.name ?? null } })) } : {}),
      });
    } catch (e) { next(e); }
  });

  router.post('/data-rooms/:id/accept', loadRoom, async (req, res, next) => {
    try {
      const { member } = req.access;
      if (member && !member.acceptedAt) {
        await recordAccess(req, 'data_room.terms_accepted', { entity: 'DataRoom', entityId: req.room.id, dataRoomId: req.room.id });
        await prisma.dataRoomMember.update({ where: { id: member.id }, data: { acceptedAt: new Date() } });
      }
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  router.post('/data-rooms/:id/documents', loadRoom, sharedOnly, canContribute, uploadFile, async (req, res, next) => {
    let stored;
    try {
      const body = z.object({
        title: z.string().trim().min(3, 'Enter a title for the document.').max(150),
        releaseAt: z.string().datetime({ offset: true, message: 'Enter a valid release date and time.' }).optional().or(z.literal('')),
      }).parse(req.body);
      if (!req.file) throw new HttpError(400, 'Choose a document to upload.');
      const kind = documentKind(req.file);
      if (!kind) throw new HttpError(400, 'Upload a PDF, Word (.docx), Excel (.xlsx), PNG or JPG file.');
      const viewable = kind.ext === 'pdf' && await watermarkPdf(req.file.buffer, ['check']).then(() => true, () => false);
      stored = await storeRoomFile(req.file.buffer, kind.ext);
      const doc = await prisma.dataRoomDocument.create({
        data: { roomId: req.room.id, title: body.title, originalName: req.file.originalname.slice(0, 200), ...stored, mimeType: kind.mime, sizeBytes: req.file.size, viewable, releaseAt: body.releaseAt ? new Date(body.releaseAt) : null, uploadedById: req.user.id },
        include: { uploadedBy: { select: { fullName: true } } },
      });
      await logActivity(req, 'data_room.document_added', { entity: 'DataRoomDocument', entityId: doc.id, dataRoomId: req.room.id, after: { document: doc.title, releaseAt: doc.releaseAt, sha256: doc.sha256 } });
      res.status(201).json(documentSummary(doc, req.access));
    } catch (e) {
      if (stored) await removeRoomFile(stored.storageKey);
      next(e);
    }
  });

  router.get('/data-rooms/:id/documents/:docId/view', loadRoom, sharedOnly, openDocument('view'));
  router.get('/data-rooms/:id/documents/:docId/download', loadRoom, sharedOnly, openDocument('download'));

  // Withdrawing stops the document being opened but keeps it, so the record still makes sense.
  router.post('/data-rooms/:id/documents/:docId/withdraw', loadRoom, sharedOnly, async (req, res, next) => {
    try {
      const { reason } = z.object({ reason: z.string().trim().min(3, 'Explain why the document is being withdrawn.').max(500) }).parse(req.body);
      const doc = await prisma.dataRoomDocument.findFirst({ where: { id: req.params.docId, roomId: req.room.id } });
      if (!doc) throw new HttpError(404, 'Document not found.');
      if (!documentSummary(doc, req.access).canWithdraw) throw new HttpError(doc.withdrawnAt ? 409 : 403, doc.withdrawnAt ? 'This document is already withdrawn.' : 'You cannot withdraw this document.');
      await prisma.dataRoomDocument.update({ where: { id: doc.id }, data: { withdrawnAt: new Date(), withdrawReason: reason } });
      await logActivity(req, 'data_room.document_withdrawn', { entity: 'DataRoomDocument', entityId: doc.id, dataRoomId: req.room.id, after: { document: doc.title, reason } });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
}

// =========== For data room managers ===========
export function registerDataRoomManager(staff) {
  const manage = requirePermission('datarooms.manage');

  // Registered before the member routes so "people" is not read as a room id.
  staff.get('/data-rooms/people', manage, async (req, res, next) => {
    try {
      const q = String(req.query.q || '').trim();
      const match = { contains: q, mode: 'insensitive' };
      const items = await prisma.user.findMany({
        where: { isActive: true, ...(q ? { OR: [{ fullName: match }, { email: match }, { school: { name: match } }] } : {}) },
        orderBy: { fullName: 'asc' }, take: 50,
        select: { id: true, fullName: true, email: true, school: { select: { name: true } }, roles: { select: { role: { select: { name: true } } } } },
      });
      res.json({ items: items.map((u) => ({ id: u.id, fullName: u.fullName, email: u.email, school: u.school?.name ?? null, roles: u.roles.map((r) => r.role.name) })) });
    } catch (e) { next(e); }
  });

  const windowIsValid = (opensAt, closesAt) => {
    if (opensAt && closesAt && closesAt <= opensAt) throw new HttpError(400, 'The closing time must be after the opening time.');
  };

  staff.post('/data-rooms', manage, async (req, res, next) => {
    try {
      const body = z.object({
        name: z.string().trim().min(3, 'Enter a name for the room.').max(150),
        description: z.string().trim().max(1000).optional(),
        sessionId: z.string().optional().nullable(), opensAt: date, closesAt: date,
      }).parse(req.body);
      const data = { name: body.name, description: body.description || null, sessionId: body.sessionId || null, opensAt: toDate(body.opensAt), closesAt: toDate(body.closesAt), createdById: req.user.id };
      windowIsValid(data.opensAt, data.closesAt);
      if (data.sessionId && !await prisma.examinationSession.findUnique({ where: { id: data.sessionId } })) throw new HttpError(404, 'Examination session not found.');
      const room = await prisma.dataRoom.create({ data, include: roomInclude });
      await logActivity(req, 'data_room.created', { entity: 'DataRoom', entityId: room.id, dataRoomId: room.id, after: { name: room.name, opensAt: room.opensAt, closesAt: room.closesAt } });
      res.status(201).json(roomSummary(room));
    } catch (e) { next(e); }
  });

  staff.patch('/data-rooms/:id', manage, loadRoom, async (req, res, next) => {
    try {
      const body = z.object({
        name: z.string().trim().min(3, 'Enter a name for the room.').max(150).optional(),
        description: z.string().trim().max(1000).nullable().optional(),
        opensAt: date, closesAt: date, namedOnly: z.boolean().optional(),
      }).parse(req.body);
      const { kind } = req.room;
      if (kind !== 'SHARED' && (body.name !== undefined || body.description !== undefined)) throw new HttpError(409, 'The name of this room is set by the system.');
      if (body.namedOnly !== undefined && kind !== 'EXAM_MATERIALS') throw new HttpError(409, 'Only exam paper rooms can be limited to named printing staff.');
      if (['ENTRY_FORMS', 'EXAMINER_DOCUMENTS'].includes(kind) && (body.opensAt || body.closesAt)) throw new HttpError(409, 'This room has no release times. It can be locked instead.');
      const data = { ...body, opensAt: toDate(body.opensAt), closesAt: toDate(body.closesAt) };
      windowIsValid(data.opensAt === undefined ? req.room.opensAt : data.opensAt, data.closesAt === undefined ? req.room.closesAt : data.closesAt);
      const pick = (room) => ({ name: room.name, opensAt: room.opensAt, closesAt: room.closesAt, namedOnly: room.namedOnly });
      const room = await prisma.dataRoom.update({ where: { id: req.room.id }, data, include: roomInclude });
      await logActivity(req, 'data_room.updated', { entity: 'DataRoom', entityId: room.id, dataRoomId: room.id, before: pick(req.room), after: pick(room) });
      res.json(roomSummary(room));
    } catch (e) { next(e); }
  });

  staff.post('/data-rooms/:id/lock', manage, loadRoom, async (req, res, next) => {
    try {
      const { locked, reason } = z.object({ locked: z.boolean(), reason: z.string().trim().max(500).optional() })
        .refine((v) => !v.locked || (v.reason?.length ?? 0) >= 3, { message: 'Explain why the room is being locked.', path: ['reason'] }).parse(req.body);
      const room = await prisma.dataRoom.update({ where: { id: req.room.id }, data: locked ? { lockedAt: new Date(), lockReason: reason } : { lockedAt: null, lockReason: null }, include: roomInclude });
      await logActivity(req, locked ? 'data_room.locked' : 'data_room.unlocked', { entity: 'DataRoom', entityId: room.id, dataRoomId: room.id, after: { reason } });
      res.json(roomSummary(room));
    } catch (e) { next(e); }
  });

  // Adding someone who is already a member changes their access.
  staff.put('/data-rooms/:id/members', manage, loadRoom, async (req, res, next) => {
    try {
      const body = z.object({ userId: z.string().min(1, 'Choose a person.'), access: ACCESS.default('VIEW'), expiresAt: date }).parse(req.body);
      if (!['SHARED', 'EXAM_MATERIALS'].includes(req.room.kind)) throw new HttpError(409, 'Access to this room follows staff roles, so people are not added one by one.');
      const user = await prisma.user.findFirst({ where: { id: body.userId, isActive: true }, include: { roles: { include: { role: { include: { permissions: { include: { permission: true } } } } } } } });
      if (!user) throw new HttpError(404, 'Choose an active account.');
      if (req.room.kind === 'EXAM_MATERIALS' && !user.roles.some((r) => r.role.permissions.some((p) => p.permission.key === 'print.view'))) throw new HttpError(400, 'Only printing staff can be named in an exam paper room.');
      const where = { roomId_userId: { roomId: req.room.id, userId: user.id } };
      const before = await prisma.dataRoomMember.findUnique({ where });
      const data = { access: body.access, expiresAt: toDate(body.expiresAt) ?? null };
      const member = await prisma.dataRoomMember.upsert({ where, update: data, create: { ...data, roomId: req.room.id, userId: user.id, addedById: req.user.id } });
      await logActivity(req, before ? 'data_room.member_changed' : 'data_room.member_added', { entity: 'DataRoomMember', entityId: member.id, dataRoomId: req.room.id,
        before: before ? { access: before.access, expiresAt: before.expiresAt } : undefined, after: { person: user.fullName, access: member.access, expiresAt: member.expiresAt } });
      // Only tell people who could not get in before. The outcome goes in the room's record, so a failed email is not missed.
      const gained = memberIsActive(member) && !memberIsActive(before);
      const emailing = gained && mailConfigured();
      if (emailing) {
        const outcome = (action) => logActivity(req, action, { entity: 'DataRoomMember', entityId: member.id, dataRoomId: req.room.id, after: { person: user.fullName } });
        sendDataRoomAccess(user, req.room, member)
          .then(() => outcome('data_room.member_emailed'), (e) => { console.error('Data room access email failed', e); return outcome('data_room.member_email_failed'); });
      }
      res.status(before ? 200 : 201).json({ id: member.id, gained, emailing });
    } catch (e) { next(e); }
  });

  staff.delete('/data-rooms/:id/members/:memberId', manage, loadRoom, async (req, res, next) => {
    try {
      const member = await prisma.dataRoomMember.findFirst({ where: { id: req.params.memberId, roomId: req.room.id }, include: { user: { select: { fullName: true } } } });
      if (!member) throw new HttpError(404, 'That person is not in this data room.');
      await prisma.dataRoomMember.delete({ where: { id: member.id } });
      await logActivity(req, 'data_room.member_removed', { entity: 'DataRoomMember', entityId: member.id, dataRoomId: req.room.id, before: { person: member.user.fullName, access: member.access } });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  staff.patch('/data-rooms/:id/documents/:docId', manage, loadRoom, sharedOnly, async (req, res, next) => {
    try {
      const { releaseAt } = z.object({ releaseAt: z.string().datetime({ offset: true, message: 'Enter a valid release date and time.' }).nullable() }).parse(req.body);
      const before = await prisma.dataRoomDocument.findFirst({ where: { id: req.params.docId, roomId: req.room.id } });
      if (!before) throw new HttpError(404, 'Document not found.');
      const doc = await prisma.dataRoomDocument.update({ where: { id: before.id }, data: { releaseAt: toDate(releaseAt) } });
      await logActivity(req, 'data_room.release_time_changed', { entity: 'DataRoomDocument', entityId: doc.id, dataRoomId: req.room.id, before: { releaseAt: before.releaseAt }, after: { document: doc.title, releaseAt: doc.releaseAt } });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  async function activity(where, page) {
    const items = await prisma.activityLog.findMany({ where, orderBy: { createdAt: 'desc' }, ...page });
    const users = await prisma.user.findMany({ where: { id: { in: [...new Set(items.map((i) => i.userId).filter(Boolean))] } }, select: { id: true, fullName: true, email: true } });
    const byId = new Map(users.map((u) => [u.id, u]));
    return items.map((i) => ({ id: i.id, at: i.createdAt, action: i.action, person: byId.get(i.userId) ?? null, document: i.after?.document ?? i.after?.fileName ?? null, details: i.after, ip: i.ip }));
  }

  staff.get('/data-rooms/:id/activity', manage, loadRoom, async (req, res, next) => {
    try {
      const page = Math.max(1, Math.trunc(Number(req.query.page)) || 1);
      const where = { dataRoomId: req.room.id };
      const [items, total] = await Promise.all([activity(where, { skip: (page - 1) * 20, take: 20 }), prisma.activityLog.count({ where })]);
      res.json({ items, total, page, pageSize: 20 });
    } catch (e) { next(e); }
  });

  staff.get('/data-rooms/:id/activity/export', manage, loadRoom, async (req, res, next) => {
    try {
      const items = await activity({ dataRoomId: req.room.id }, { take: 10000 });
      // A leading =, +, - or @ would run as a formula when the file is opened in a spreadsheet.
      const cell = (value) => csvEscape(/^[=+\-@\t\r]/.test(String(value ?? '')) ? `'${value}` : value);
      const rows = [['Time (UTC)', 'Person', 'Email', 'Action', 'Document', 'Reason', 'IP address'],
        ...items.map((i) => [i.at.toISOString(), i.person?.fullName, i.person?.email, i.action, i.document, i.details?.reason, i.ip])];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="data-room-activity.csv"');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n');
    } catch (e) { next(e); }
  });
}
