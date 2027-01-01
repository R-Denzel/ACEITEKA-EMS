// Small fetch wrapper. The session lives in an HttpOnly cookie, so no token is handled in JavaScript.
export class ApiError extends Error {
  constructor(status, message, fields, errors) { super(message); this.status = status; this.fields = fields; this.errors = errors; }
}

export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method, credentials: 'include',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check your internet connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || 'Something went wrong. Please try again.', data.fields, data.errors);
  return data;
}

// The server sends at most 100 items at a time; pick lists need every one.
export async function allPages(path) {
  const first = await api(`${path}?pageSize=100`);
  const rest = await Promise.all(Array.from({ length: Math.max(0, Math.ceil(first.total / 100) - 1) }, (_, i) => api(`${path}?pageSize=100&page=${i + 2}`)));
  return { items: [first, ...rest].flatMap((p) => p.items) };
}
export const allSchools = () => allPages('/schools');

// "?status=X&page=2" from { status, page }, leaving out anything empty.
export const query = (params) => `?${new URLSearchParams(Object.entries(params).filter(([, v]) => v))}`;
