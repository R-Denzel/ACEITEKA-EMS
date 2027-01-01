import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import { prisma } from './db.js';
import { HttpError } from './middleware.js';
import { recordAccess } from './audit.js';

export const SYSTEM_ROOMS = {
  EXAM_MATERIALS: { name: 'Exam papers and marking guides', description: 'Every script and marking guide for this session, from the setter through review to printing.' },
  ENTRY_FORMS: { name: 'Official entry forms', description: 'Original entry forms and workbooks uploaded for this session.' },
  EXAMINER_DOCUMENTS: { name: 'Examiner documents', description: 'Supporting documents that schools attach when they recommend examiners.' },
};

const systemRoomData = (kind, sessionId) => ({ kind, sessionId, systemKey: `${kind}:${sessionId}`, ...SYSTEM_ROOMS[kind] });

export function getSystemRoom(kind, sessionId) {
  const data = systemRoomData(kind, sessionId);
  return prisma.dataRoom.upsert({ where: { systemKey: data.systemKey }, update: {}, create: data });
}

// Sessions can be created at any time, so their rooms are added the first time a manager looks.
export async function ensureSystemRooms() {
  const sessions = await prisma.examinationSession.findMany({ select: { id: true, dataRooms: { where: { kind: { not: 'SHARED' } }, select: { kind: true } } } });
  const missing = sessions.flatMap((session) => Object.keys(SYSTEM_ROOMS)
    .filter((kind) => !session.dataRooms.some((room) => room.kind === kind))
    .map((kind) => systemRoomData(kind, session.id)));
  if (missing.length) await prisma.dataRoom.createMany({ data: missing, skipDuplicates: true });
}

export function roomState(room, now = new Date()) {
  if (room.lockedAt) return 'LOCKED';
  if (room.opensAt && now < room.opensAt) return 'NOT_OPEN';
  if (room.closesAt && now >= room.closesAt) return 'CLOSED';
  return 'OPEN';
}

export const memberIsActive = (member, now = new Date()) => !!member && (!member.expiresAt || now < member.expiresAt);

const STATE_MESSAGE = {
  LOCKED: 'This data room is locked. Nobody can open its documents until it is unlocked.',
  NOT_OPEN: 'This data room has not opened yet.',
  CLOSED: 'This data room has closed.',
};

/** Why this person cannot open documents in the room now, or null when they can. `limited` people are bound by the open and close times. */
export function roomBlock(room, { limited }) {
  const state = roomState(room);
  if (state === 'LOCKED') return { status: 423, reason: state, message: STATE_MESSAGE.LOCKED };
  if (limited && state !== 'OPEN') return { status: 403, reason: state, message: STATE_MESSAGE[state] };
  return null;
}

export async function refuse(req, room, block, document) {
  await recordAccess(req, 'data_room.access_refused', { entity: document?.entity ?? 'DataRoom', entityId: document?.entityId ?? room.id, dataRoomId: room.id, after: { reason: block.reason, document: document?.name } });
  throw new HttpError(block.status, block.message);
}

/** Printing staff are the only people bound by an exam paper room's times and its list of named people. */
export async function printingBlock(room, userId) {
  const block = roomBlock(room, { limited: true });
  if (block || !room.namedOnly) return block;
  const member = await prisma.dataRoomMember.findUnique({ where: { roomId_userId: { roomId: room.id, userId } } });
  return memberIsActive(member) ? null : { status: 403, reason: 'NOT_NAMED', message: 'You are not on the list of people who can open this session\'s exam papers.' };
}

/** Check the automatic room in front of an existing download, and return its id for the access record. */
export async function enterSystemRoom(req, kind, sessionId, document, { printing = false } = {}) {
  const room = await getSystemRoom(kind, sessionId);
  const block = printing ? await printingBlock(room, req.user.id) : roomBlock(room, { limited: false });
  if (block) await refuse(req, room, block, document);
  return room.id;
}

// ---------- Files ----------
const roomDir = () => path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'), 'data-rooms');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

export async function storeRoomFile(buffer, ext) {
  const storageKey = `${crypto.randomUUID()}.${ext}`;
  await fs.mkdir(roomDir(), { recursive: true });
  await fs.writeFile(path.join(roomDir(), storageKey), buffer, { flag: 'wx' });
  return { storageKey, sha256: sha256(buffer) };
}

export const removeRoomFile = (storageKey) => fs.unlink(path.join(roomDir(), storageKey)).catch(() => {});

export async function readRoomFile(document) {
  let data;
  try { data = await fs.readFile(path.join(roomDir(), document.storageKey)); }
  catch { throw new HttpError(404, 'The document file could not be found.'); }
  if (sha256(data) !== document.sha256) throw new HttpError(409, 'This document has changed since it was uploaded, so it was not opened. Tell the data room manager.');
  return data;
}

/** A copy of the PDF with the reader's identity across every page. Throws when the PDF cannot be read. */
export async function watermarkPdf(buffer, lines) {
  const pdf = await PDFDocument.load(buffer, { updateMetadata: false });
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  // The built-in PDF fonts only cover Latin characters.
  const text = lines.map((line) => line.replace(/[^\x20-\x7e\xa1-\xff]/g, '?')).join('   ');
  const pages = pdf.getPages();
  if (!pages.length) throw new Error('The PDF has no pages.');
  for (const page of pages) {
    const { x, y, width, height } = page.getMediaBox();
    const size = Math.max(8, Math.min(width, height) / 45);
    for (let step = 0; step < 4; step++) {
      page.drawText(text, { x: x + width * 0.06, y: y + height * (0.08 + step * 0.22), size, font, rotate: degrees(25), color: rgb(0.35, 0.35, 0.35), opacity: 0.35 });
    }
    page.drawText(text, { x: x + 12, y: y + 8, size: Math.min(size, 8), font, color: rgb(0.3, 0.3, 0.3), opacity: 0.8 });
  }
  return Buffer.from(await pdf.save());
}
