import multer from 'multer';
import { ResultStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requirePermission, HttpError } from '../middleware.js';
import { logActivity } from '../audit.js';
import { paging, statusFilter } from '../paging.js';
import { parseCsv, sniffType, csvEscape } from '../studentFile.js';

// Chain: entered (SUBMITTED_FOR_CHECK) -> CHECKED -> APPROVED -> RELEASED to schools.
// Separation of duties: the person who entered cannot check or approve; the checker cannot approve.
export const MARK_MIN = 0;

// One file must hold every student taking the subject, so this has to cover a whole national subject.
export const MAX_MARK_ROWS = 100_000;
// Marks can be replaced until they are checked, and again after they are returned or rejected.
const REPLACEABLE = ['DRAFT', 'SUBMITTED_FOR_CHECK', 'CHANGES_REQUIRED', 'REJECTED'];

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const uploadFile = (req, res, next) => upload.single('file')(req, res, (err) =>
  next(err ? new HttpError(400, err.code === 'LIMIT_FILE_SIZE' ? 'The file is too large. The limit is 10 MB.' : 'The file could not be uploaded.') : undefined));

const anyOf = (...keys) => (req, _res, next) =>
  keys.some((k) => req.user?.permissions.has(k)) ? next() : next(new HttpError(403, 'You do not have permission to do this.'));

const batchSummary = (b) => ({ id: b.id, status: b.status, subjectCode: b.subjectCode, paperCode: b.paperCode, schoolId: b.schoolId, schoolName: b.school?.name ?? null, note: b.note, createdAt: b.createdAt,
  checkedAt: b.checkedAt, approvedAt: b.approvedAt, releasedAt: b.releasedAt, enteredById: b.enteredById, checkedById: b.checkedById, approvedById: b.approvedById,
  session: b.session && { id: b.session.id, name: b.session.name, year: b.session.year },
  resultCount: b._count?.results, schoolsReleasedTo: b.distributions?.length });

// Everything that could create a second set of marks for the same subject and paper waits its turn here.
const lockMarks = (tx, { sessionId, subjectCode, paperCode }) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${['marks', sessionId, subjectCode, paperCode].join('|')}, 0))`;

/**
 * Save one set of marks. schoolId null means an upload covering every school.
 * A student may have only one set of marks per subject and paper, so an all-schools upload
 * and a single-school entry cannot both be in progress.
 */
async function saveMarks({ sessionId, subjectCode, paperCode, schoolId, userId, good }) {
  const key = { sessionId, subjectCode, paperCode };
  return prisma.$transaction(async (tx) => {
    await lockMarks(tx, key);
    const batches = await tx.resultBatch.findMany({ where: key, orderBy: { createdAt: 'asc' }, select: { id: true, schoolId: true, status: true } });
    const same = batches.filter((b) => b.schoolId === schoolId);
    if (same.some((b) => !REPLACEABLE.includes(b.status)))
      throw new HttpError(409, 'These results are already checked or approved and can no longer be replaced. Use a correction for a single mark.');
    if (batches.some((b) => b.status !== 'REJECTED' && (schoolId === null ? b.schoolId !== null : b.schoolId === null)))
      throw new HttpError(409, schoolId === null
        ? 'Marks for this subject have already been entered for one or more schools. Enter the remaining schools on screen, or have those results rejected before uploading a file for all schools.'
        : 'A file with marks for all schools has already been uploaded for this subject. Have those results rejected before entering marks for one school.');
    const data = { status: 'SUBMITTED_FOR_CHECK', enteredById: userId, note: null, checkedById: null, checkedAt: null };
    let id;
    if (same.length) {
      // Prefer the set still in progress over an old rejected one.
      id = (same.find((b) => b.status !== 'REJECTED') ?? same[0]).id;
      // The status is checked again as it is changed, in case someone checked these marks in the meantime.
      const { count } = await tx.resultBatch.updateMany({ where: { id, status: { in: REPLACEABLE } }, data });
      if (!count) throw new HttpError(409, 'These results have just been checked by someone else and can no longer be replaced.');
      await tx.result.deleteMany({ where: { batchId: id } });
    } else id = (await tx.resultBatch.create({ data: { ...key, schoolId, ...data } })).id;
    await tx.result.createMany({ data: good.map((g) => ({ batchId: id, candidateId: g.candidateId, mark: g.mark })) });
    return { id, status: data.status };
  }, { maxWait: 15_000, timeout: 120_000 });
}

/** Check an uploaded marks sheet against the official student register. Pure function, returns errors per row. */
export function validateMarks(rows, candidates, maxMark) {
  const byReg = new Map(candidates.map((c) => [c.registrationNumber.toUpperCase(), c]));
  const seen = new Map(); const errors = []; const good = [];
  for (const { rowNumber, reg, mark } of rows) {
    const err = (message) => errors.push({ rowNumber, registrationNumber: reg, message });
    if (!reg) { err('Registration number is missing.'); continue; }
    const key = reg.toUpperCase();
    if (seen.has(key)) { err(`This registration number is also on row ${seen.get(key)}.`); continue; }
    seen.set(key, rowNumber);
    const cand = byReg.get(key);
    if (!cand) { err('This registration number is not an approved student taking this subject.'); continue; }
    if (mark === '') { err('The mark is missing.'); continue; }
    if (!/^\d{1,4}$/.test(mark) || Number(mark) < MARK_MIN || Number(mark) > maxMark) { err(`The mark must be a whole number from ${MARK_MIN} to ${maxMark}.`); continue; }
    good.push({ candidateId: cand.id, mark: Number(mark) });
  }
  for (const c of candidates) if (!seen.has(c.registrationNumber.toUpperCase()))
    errors.push({ rowNumber: null, registrationNumber: c.registrationNumber, message: 'This student is taking the subject but has no mark in the file.' });
  return { errors, good };
}

export function registerResultsStaff(staff) {
  const view = anyOf('results.enter', 'results.review', 'results.approve', 'results.release');

  staff.get('/result-entry/students', requirePermission('results.enter'), async (req, res, next) => {
    try {
      const { sessionId, schoolId, subjectCode, paperCode = '' } = z.object({
        sessionId: z.string().min(1),
        schoolId: z.string().min(1),
        subjectCode: z.string().trim().toUpperCase().min(1),
        paperCode: z.string().optional().default(''),
      }).parse(req.query);
      const session = await prisma.examinationSession.findUnique({ where: { id: sessionId } });
      if (!session) throw new HttpError(404, 'Examination session not found.');
      if (!['EXAM_ONGOING', 'RESULTS_PROCESSING'].includes(session.status)) throw new HttpError(400, 'Marks can only be entered after the examination has started and before the session is completed.');
      const school = await prisma.school.findUnique({ where: { id: schoolId }, select: { id: true, name: true, isActive: true } });
      if (!school || !school.isActive) throw new HttpError(404, 'Active school not found.');
      const subject = await prisma.subject.findFirst({
        where: { code: subjectCode, isActive: true, sessions: { some: { sessionId } } },
        include: { papers: { orderBy: { number: 'asc' } } },
      });
      if (!subject) throw new HttpError(400, 'Choose a subject offered in this examination session.');
      if (subject.papers.length && !subject.papers.some((paper) => paper.code === paperCode)) {
        throw new HttpError(400, 'Choose a paper code configured for this subject.');
      }
      if (!subject.papers.length && paperCode) throw new HttpError(400, 'This subject has no papers configured.');

      const candidates = await prisma.candidate.findMany({
        where: { sessionId, schoolId, subjectCodes: { has: subjectCode } },
        orderBy: { registrationNumber: 'asc' },
        select: { id: true, registrationNumber: true, fullName: true },
      });
      if (!candidates.length) throw new HttpError(404, 'No approved students at this school are registered for the selected subject.');
      const existing = await prisma.resultBatch.findFirst({
        where: { sessionId, schoolId, subjectCode, paperCode },
        include: { results: { select: { candidateId: true, mark: true } } },
      });
      res.json({
        school: { id: school.id, name: school.name },
        subject: { code: subject.code, name: subject.name, maxMark: subject.maxMark },
        paperCode,
        batch: existing ? { id: existing.id, status: existing.status, note: existing.note } : null,
        students: candidates.map((candidate) => ({
          ...candidate,
          mark: existing?.results.find((result) => result.candidateId === candidate.id)?.mark ?? '',
        })),
      });
    } catch (e) { next(e); }
  });

  staff.post('/result-batches/manual', requirePermission('results.enter'), async (req, res, next) => {
    try {
      const body = z.object({
        sessionId: z.string().min(1),
        schoolId: z.string().min(1),
        subjectCode: z.string().trim().toUpperCase().min(1),
        paperCode: z.string().optional().default(''),
        marks: z.array(z.object({
          candidateId: z.string().min(1),
          mark: z.union([z.number().int(), z.literal('')]),
        })).min(1),
      }).parse(req.body);
      const session = await prisma.examinationSession.findUnique({ where: { id: body.sessionId } });
      if (!session) throw new HttpError(404, 'Examination session not found.');
      if (!['EXAM_ONGOING', 'RESULTS_PROCESSING'].includes(session.status)) throw new HttpError(400, 'Marks can only be entered after the examination has started and before the session has completed.');
      const subject = await prisma.subject.findFirst({
        where: { code: body.subjectCode, isActive: true, sessions: { some: { sessionId: body.sessionId } } },
        include: { papers: true },
      });
      if (!subject) throw new HttpError(400, 'Choose a subject offered in this examination session.');
      if (subject.papers.length && !subject.papers.some((paper) => paper.code === body.paperCode)) {
        throw new HttpError(400, 'Choose a paper code configured for this subject.');
      }
      if (!subject.papers.length && body.paperCode) throw new HttpError(400, 'This subject has no papers configured.');
      const candidates = await prisma.candidate.findMany({
        where: { sessionId: body.sessionId, schoolId: body.schoolId, subjectCodes: { has: body.subjectCode } },
        orderBy: { registrationNumber: 'asc' },
        select: { id: true, registrationNumber: true, fullName: true },
      });
      if (!candidates.length) throw new HttpError(404, 'No approved students at this school are registered for the selected subject.');

      const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
      const seen = new Set();
      const errors = [];
      const good = [];
      for (const entry of body.marks) {
        const candidate = byId.get(entry.candidateId);
        if (!candidate) {
          errors.push({ registrationNumber: entry.candidateId, message: 'This student is not registered at the selected school for this subject.' });
        } else if (seen.has(entry.candidateId)) {
          errors.push({ registrationNumber: candidate.registrationNumber, message: 'A mark was entered more than once for this student.' });
        } else if (entry.mark === '') {
          errors.push({ registrationNumber: candidate.registrationNumber, message: 'Enter a mark for this student.' });
        } else if (entry.mark < MARK_MIN || entry.mark > subject.maxMark) {
          errors.push({ registrationNumber: candidate.registrationNumber, message: `The mark must be a whole number from ${MARK_MIN} to ${subject.maxMark}.` });
        } else {
          good.push({ candidateId: entry.candidateId, mark: entry.mark });
        }
        seen.add(entry.candidateId);
      }
      for (const candidate of candidates) {
        if (!seen.has(candidate.id)) errors.push({ registrationNumber: candidate.registrationNumber, message: 'A mark is required for this student.' });
      }
      if (errors.length) return res.status(422).json({ error: `${errors.length} mark problem(s) found. Nothing was saved.`, errors });

      const batch = await saveMarks({ sessionId: body.sessionId, subjectCode: body.subjectCode, paperCode: body.paperCode, schoolId: body.schoolId, userId: req.user.id, good });
      await logActivity(req, 'results.entered', {
        entity: 'ResultBatch', entityId: batch.id,
        after: { subjectCode: body.subjectCode, paperCode: body.paperCode, schoolId: body.schoolId, count: good.length, mode: 'manual' },
      });
      res.status(201).json({ id: batch.id, status: batch.status, count: good.length });
    } catch (e) { next(e); }
  });

  staff.get('/result-batches', view, async (req, res, next) => {
    try {
      const where = statusFilter(req, ResultStatus); if (req.query.sessionId) where.sessionId = String(req.query.sessionId);
      if (req.query.subjectCode) where.subjectCode = String(req.query.subjectCode);
      const { skip, take, page, pageSize } = paging(req);
      const [items, total] = await Promise.all([
        prisma.resultBatch.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip, take, include: { session: true, school: { select: { name: true } }, _count: { select: { results: true } } } }),
        prisma.resultBatch.count({ where }),
      ]);
      res.json({ items: items.map(batchSummary), total, page, pageSize });
    } catch (e) { next(e); }
  });

  staff.get('/result-batches/:id', view, async (req, res, next) => {
    try {
      // A subject can have tens of thousands of marks, so they are sent a page at a time.
      const page = Math.max(1, Math.min(1e6, Math.trunc(Number(req.query.page)) || 1)), pageSize = 200;
      const q = String(req.query.q || '').trim();
      const where = q ? { candidate: { OR: [{ fullName: { contains: q, mode: 'insensitive' } }, { registrationNumber: { contains: q, mode: 'insensitive' } }, { school: { name: { contains: q, mode: 'insensitive' } } }] } } : {};
      const b = await prisma.resultBatch.findUnique({
        where: { id: req.params.id },
        include: {
          _count: { select: { results: true } },
          session: true,
          school: { select: { name: true } },
          distributions: { include: { school: { select: { name: true } } } },
          results: {
            include: {
              candidate: { select: { registrationNumber: true, fullName: true, school: { select: { name: true } } } },
              corrections: true,
            },
            where, skip: (page - 1) * pageSize, take: pageSize,
            orderBy: { candidate: { registrationNumber: 'asc' } },
          },
        },
      });
      if (!b) throw new HttpError(404, 'Results not found.');
      const matching = await prisma.result.count({ where: { batchId: b.id, ...where } });
      const subject = await prisma.subject.findUnique({ where: { code: b.subjectCode }, select: { maxMark: true } });
      res.json({ ...batchSummary(b), maxMark: subject?.maxMark ?? 100, page, pageSize, matching, distributions: b.distributions.map((d) => ({ school: d.school.name, releasedAt: d.releasedAt, firstViewedAt: d.firstViewedAt, downloadCount: d.downloadCount })),
        results: b.results.map((r) => ({ id: r.id, registrationNumber: r.candidate.registrationNumber, fullName: r.candidate.fullName, school: r.candidate.school.name, mark: r.mark, corrections: r.corrections })) });
    } catch (e) { next(e); }
  });

  // Enter results for one subject by uploading a CSV: registration_number,mark
  staff.post('/result-batches', requirePermission('results.enter'), uploadFile, async (req, res, next) => {
    try {
      const { sessionId, subjectCode, paperCode = '' } = z.object({
        sessionId: z.string().min(1, 'Choose an examination session.'),
        subjectCode: z.string().trim().toUpperCase().min(1, 'Choose a subject.'),
        paperCode: z.string().optional().default(''),
      }).parse(req.body);
      if (!req.file) throw new HttpError(400, 'Choose a file to upload.');
      if (sniffType(req.file.buffer) !== 'csv') throw new HttpError(400, 'Please upload a CSV file with the columns registration_number and mark.');
      const rows = parseCsv(req.file.buffer.toString('utf8'));
      const header = (rows[0] || []).map((h) => h.trim().toLowerCase());
      const ri = header.indexOf('registration_number'), mi = header.indexOf('mark');
      if (ri < 0 || mi < 0) throw new HttpError(400, 'The file must have the columns registration_number and mark.');
      if (rows.length < 2) throw new HttpError(400, 'The file has no marks in it.');
      if (rows.length > MAX_MARK_ROWS + 1) throw new HttpError(400, `The file has more than ${MAX_MARK_ROWS.toLocaleString('en')} rows.`);

      const session = await prisma.examinationSession.findUnique({ where: { id: sessionId } });
      if (!session) throw new HttpError(404, 'Examination session not found.');
      if (!['EXAM_ONGOING', 'RESULTS_PROCESSING'].includes(session.status)) throw new HttpError(400, 'Results can only be entered once the examination has started and before the session is completed.');
      const subject = await prisma.subject.findFirst({ where: { code: subjectCode, isActive: true }, include: { papers: true } });
      if (!subject) throw new HttpError(400, 'Choose a valid active subject.');
      if (subject.papers.length && !subject.papers.some((paper) => paper.code === paperCode)) throw new HttpError(400, 'Choose a paper code configured for this subject.');
      if (!subject.papers.length && paperCode) throw new HttpError(400, 'This subject has no papers configured.');
      const candidates = (await prisma.candidate.findMany({ where: { sessionId, subjectCodes: { has: subjectCode } }, select: { id: true, registrationNumber: true } }));
      if (candidates.length === 0) throw new HttpError(400, 'No approved students take this subject in this session.');
      const { errors, good } = validateMarks(rows.slice(1).map((r, i) => ({ rowNumber: i + 2, reg: (r[ri] ?? '').trim(), mark: (r[mi] ?? '').trim() })), candidates, subject.maxMark);
      if (errors.length) return res.status(422).json({ error: `${errors.length} problem(s) found. Nothing was saved. Fix the file and upload it again.`, errors: errors.slice(0, 500) });

      const batch = await saveMarks({ sessionId, subjectCode, paperCode, schoolId: null, userId: req.user.id, good });
      await logActivity(req, 'results.entered', { entity: 'ResultBatch', entityId: batch.id, after: { subjectCode, paperCode, count: good.length } });
      res.status(201).json({ id: batch.id, status: batch.status, count: good.length });
    } catch (e) { next(e); }
  });

  const step = (action, from, to, perm, opts = {}) => staff.post(`/result-batches/:id/${action}`, requirePermission(perm), async (req, res, next) => {
    try {
      const { note } = z.object({ note: opts.needsNote ? z.string().min(3, 'Please explain why.') : z.string().optional() }).parse(req.body);
      const b = await prisma.resultBatch.findUnique({ where: { id: req.params.id } });
      if (!b) throw new HttpError(404, 'Results not found.');
      if (!from.includes(b.status)) throw new HttpError(409, 'These results are not in a state where that can be done.');
      if (opts.notEnterer && b.enteredById === req.user.id) throw new HttpError(403, 'You entered these results, so someone else must check and approve them.');
      if (opts.notChecker && b.checkedById === req.user.id) throw new HttpError(403, 'You checked these results, so someone else must approve them.');
      const data = { status: to, note: note ?? null, ...(opts.extra ? opts.extra(req.user.id) : {}) };
      const u = await prisma.resultBatch.update({ where: { id: b.id }, data, include: { session: true } });
      await logActivity(req, `results.${action}`, { entity: 'ResultBatch', entityId: b.id, before: { status: b.status }, after: { status: to, note } });
      res.json(batchSummary(u));
    } catch (e) { next(e); }
  });
  step('check', ['SUBMITTED_FOR_CHECK'], 'CHECKED', 'results.review', { notEnterer: true, extra: (id) => ({ checkedById: id, checkedAt: new Date() }) });
  step('return', ['SUBMITTED_FOR_CHECK', 'CHECKED'], 'CHANGES_REQUIRED', 'results.review', { needsNote: true, notEnterer: true });
  step('approve', ['CHECKED'], 'APPROVED', 'results.approve', { notEnterer: true, notChecker: true, extra: (id) => ({ approvedById: id, approvedAt: new Date() }) });
  step('reject', ['SUBMITTED_FOR_CHECK', 'CHECKED'], 'REJECTED', 'results.approve', { needsNote: true, notEnterer: true });

  // Send to schools: only now do schools gain access, and only to their own students.
  staff.post('/result-batches/:id/release', requirePermission('results.release'), async (req, res, next) => {
    try {
      const b = await prisma.resultBatch.findUnique({ where: { id: req.params.id } });
      if (!b) throw new HttpError(404, 'Results not found.');
      if (b.status !== 'APPROVED') throw new HttpError(409, 'Only approved results can be sent to schools.');
      const rows = await prisma.result.findMany({ where: { batchId: b.id }, select: { candidate: { select: { schoolId: true } } } });
      const schoolIds = [...new Set(rows.map((r) => r.candidate.schoolId))];
      await prisma.$transaction(async (tx) => {
        // Also protects against double sets of marks saved before entry was limited to one.
        await lockMarks(tx, b);
        const clash = await tx.resultBatch.findFirst({ where: {
          id: { not: b.id }, sessionId: b.sessionId, subjectCode: b.subjectCode, paperCode: b.paperCode, status: 'RELEASED',
          ...(b.schoolId === null ? {} : { OR: [{ schoolId: null }, { schoolId: b.schoolId }] }) } });
        if (clash) throw new HttpError(409, 'Different marks for this subject have already been sent to one or more of these schools. Use a correction to change a mark.');
        await tx.resultDistributionSchool.createMany({ data: schoolIds.map((schoolId) => ({ batchId: b.id, schoolId })), skipDuplicates: true });
        await tx.resultBatch.update({ where: { id: b.id }, data: { status: 'RELEASED', releasedById: req.user.id, releasedAt: new Date() } });
      });
      await logActivity(req, 'results.released', { entity: 'ResultBatch', entityId: b.id, after: { schools: schoolIds.length } });
      res.json({ ok: true, schools: schoolIds.length });
    } catch (e) { next(e); }
  });

  // ----- Corrections to a single mark: requested by one person, approved by another -----
  // Only the newest request for a mark can be approved, and only while the mark is still the one it set out to change.
  const maxMarkOf = async (subjectCode) => (await prisma.subject.findUnique({ where: { code: subjectCode }, select: { maxMark: true } }))?.maxMark ?? 100;
  const withinMax = (mark, max) => { if (mark > max) throw new HttpError(400, `The highest mark for this subject is ${max}.`); };

  staff.post('/result-corrections', requirePermission('results.enter'), async (req, res, next) => {
    try {
      const b = z.object({ resultId: z.string().min(1), newMark: z.number().int().min(MARK_MIN), reason: z.string().trim().min(5, 'Explain the reason for the correction.') }).parse(req.body);
      const r = await prisma.result.findUnique({ where: { id: b.resultId }, include: { batch: true } });
      if (!r) throw new HttpError(404, 'Result not found.');
      if (!['APPROVED', 'RELEASED'].includes(r.batch.status)) throw new HttpError(409, 'Corrections are for approved or released results. Before that, upload the file again.');
      withinMax(b.newMark, await maxMarkOf(r.batch.subjectCode));
      const c = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Result" WHERE id = ${r.id} FOR UPDATE`;
        const { mark } = await tx.result.findUniqueOrThrow({ where: { id: r.id } });
        await tx.resultCorrection.updateMany({ where: { resultId: r.id, status: 'PENDING' }, data: { status: 'REPLACED' } });
        return tx.resultCorrection.create({ data: { resultId: r.id, oldMark: mark, newMark: b.newMark, reason: b.reason, correctedById: req.user.id } });
      });
      await logActivity(req, 'results.correction_requested', { entity: 'ResultCorrection', entityId: c.id, after: { old: c.oldMark, new: b.newMark } });
      res.status(201).json(c);
    } catch (e) { next(e); }
  });

  staff.get('/result-corrections', view, async (req, res, next) => {
    try {
      const where = req.query.pending ? { status: 'PENDING' } : {};
      const { skip, take, page, pageSize } = paging(req);
      const [items, total] = await Promise.all([
        prisma.resultCorrection.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip, take, include: { result: { include: { candidate: { select: { registrationNumber: true, fullName: true } }, batch: { select: { subjectCode: true, paperCode: true } } } } } }),
        prisma.resultCorrection.count({ where }),
      ]);
      const people = await prisma.user.findMany({ where: { id: { in: [...new Set(items.map((i) => i.correctedById))] } }, select: { id: true, fullName: true } });
      const name = Object.fromEntries(people.map((u) => [u.id, u.fullName]));
      res.json({ items: items.map((i) => ({ ...i, requestedBy: name[i.correctedById] ?? null })), total, page, pageSize });
    } catch (e) { next(e); }
  });

  const decide = (action, status) => staff.post(`/result-corrections/:id/${action}`, requirePermission('results.approve'), async (req, res, next) => {
    try {
      const c = await prisma.resultCorrection.findUnique({ where: { id: req.params.id }, include: { result: { include: { batch: true } } } });
      if (!c) throw new HttpError(404, 'Correction not found.');
      if (c.correctedById === req.user.id) throw new HttpError(403, 'You requested this correction, so someone else must decide on it.');
      if (status === 'APPROVED') withinMax(c.newMark, await maxMarkOf(c.result.batch.subjectCode));
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Result" WHERE id = ${c.resultId} FOR UPDATE`;
        const { count } = await tx.resultCorrection.updateMany({ where: { id: c.id, status: 'PENDING' }, data: { status, ...(status === 'APPROVED' ? { approvedById: req.user.id } : {}) } });
        if (!count) throw new HttpError(409, 'This correction was already decided, or a newer request has replaced it.');
        if (status !== 'APPROVED') return;
        const changed = await tx.result.updateMany({ where: { id: c.resultId, mark: c.oldMark }, data: { mark: c.newMark } });
        if (!changed.count) throw new HttpError(409, 'The mark has changed since this correction was requested. Reject it and ask for a new one.');
      });
      await logActivity(req, `results.correction_${status.toLowerCase()}`, { entity: 'ResultCorrection', entityId: c.id, before: { mark: c.oldMark }, after: status === 'APPROVED' ? { mark: c.newMark } : { mark: c.oldMark } });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
  decide('approve', 'APPROVED');
  decide('reject', 'REJECTED');
}

// =========== School side: only released results, only the school's own students ===========
export function registerResultsPortal(portal) {
  const released = (req, batchId) => prisma.resultDistributionSchool.findFirst({ where: { batchId, schoolId: req.user.schoolId, batch: { status: 'RELEASED' } }, include: { batch: { include: { session: true } } } });
  const ownResults = (req, batchId) => prisma.result.findMany({ where: { batchId, candidate: { schoolId: req.user.schoolId } }, include: { candidate: { select: { registrationNumber: true, fullName: true } } }, orderBy: { candidate: { registrationNumber: 'asc' } } });

  portal.get('/results', async (req, res, next) => {
    try {
      const items = await prisma.resultDistributionSchool.findMany({ where: { schoolId: req.user.schoolId, batch: { status: 'RELEASED' } }, orderBy: { releasedAt: 'desc' }, include: { batch: { include: { session: true } } } });
      res.json({ items: items.map((d) => ({ batchId: d.batchId, subjectCode: d.batch.subjectCode, paperCode: d.batch.paperCode, releasedAt: d.releasedAt, viewed: !!d.firstViewedAt, session: { name: d.batch.session.name, year: d.batch.session.year } })) });
    } catch (e) { next(e); }
  });

  portal.get('/results/:batchId', async (req, res, next) => {
    try {
      const d = await released(req, req.params.batchId);
      if (!d) throw new HttpError(404, 'Results not found.');
      if (!d.firstViewedAt) await prisma.resultDistributionSchool.update({ where: { id: d.id }, data: { firstViewedAt: new Date() } });
      const rows = await ownResults(req, d.batchId);
      res.json({ subjectCode: d.batch.subjectCode, paperCode: d.batch.paperCode, session: { name: d.batch.session.name, year: d.batch.session.year }, releasedAt: d.releasedAt,
        results: rows.map((r) => ({ registrationNumber: r.candidate.registrationNumber, fullName: r.candidate.fullName, mark: r.mark })) });
    } catch (e) { next(e); }
  });

  portal.get('/results/:batchId/download', async (req, res, next) => {
    try {
      const d = await released(req, req.params.batchId);
      if (!d) throw new HttpError(404, 'Results not found.');
      await prisma.resultDistributionSchool.update({ where: { id: d.id }, data: { downloadCount: { increment: 1 }, firstViewedAt: d.firstViewedAt ?? new Date() } });
      const rows = await ownResults(req, d.batchId);
      await logActivity(req, 'results.downloaded', { entity: 'ResultBatch', entityId: d.batchId });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="results-${d.batch.subjectCode}${d.batch.paperCode ? `-${d.batch.paperCode}` : ''}.csv"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send([['Registration number', 'Full name', 'Mark'], ...rows.map((r) => [r.candidate.registrationNumber, r.candidate.fullName, r.mark])].map((l) => l.map(csvEscape).join(',')).join('\r\n') + '\r\n');
    } catch (e) { next(e); }
  });
}
