import { prisma } from './db.js';

// Append-only activity history. There is deliberately no update or delete route for it.
const writeActivity = (req, action, { entity, entityId, dataRoomId, before, after, userId } = {}) => prisma.activityLog.create({
  data: { userId: userId ?? req?.user?.id ?? null, action, entity, entityId, dataRoomId, before, after, ip: req?.ip },
});

export async function logActivity(req, action, details) {
  try { await writeActivity(req, action, details); } catch (e) { console.error('Activity log failed', e); }
}

// Strict variant for records that must exist before something is handed over, such as an exam paper.
// It throws when the record cannot be written, so call it before sending the file.
export const recordAccess = (req, action, details) => writeActivity(req, action, details);
