import { HttpError } from './middleware.js';

// Every list says how many items there are in all, so nothing waiting can drop out of view unnoticed.
export function paging(req, size = 50) {
  const whole = (value, fallback, max) => Math.min(max, Math.max(1, Math.trunc(Number(value)) || fallback));
  const page = whole(req.query.page, 1, 1e6), pageSize = whole(req.query.pageSize, size, 100);
  return { skip: (page - 1) * pageSize, take: pageSize, page, pageSize };
}

/** Reads ?status=, refusing anything that is not one of the allowed values. */
export function statusFilter(req, allowed) {
  if (!req.query.status) return {};
  const status = String(req.query.status);
  if (!Object.hasOwn(allowed, status)) throw new HttpError(400, 'Choose a status from the list.');
  return { status };
}
