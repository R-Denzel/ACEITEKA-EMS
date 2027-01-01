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

// The server sends at most 100 schools at a time; pick lists need every one.
export async function allSchools() {
  const first = await api('/schools?pageSize=100');
  const rest = await Promise.all(Array.from({ length: Math.ceil(first.total / 100) - 1 }, (_, i) => api(`/schools?pageSize=100&page=${i + 2}`)));
  return { items: [first, ...rest].flatMap((p) => p.items) };
}

// Fetches a protected file, so a refusal (locked room, not released yet) can be shown as a message on the page.
export async function fetchFile(path) {
  let res;
  try { res = await fetch(`/api${path}`, { credentials: 'include' }); }
  catch { throw new ApiError(0, 'Cannot reach the server. Check your internet connection and try again.'); }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, data.error || 'The document could not be opened. Please try again.');
  }
  return res.blob();
}

export async function downloadFile(path, fileName) {
  const url = URL.createObjectURL(await fetchFile(path));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
