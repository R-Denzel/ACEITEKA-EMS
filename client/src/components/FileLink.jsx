import { useState } from 'react';
import { downloadFile } from '../api';

// A download that explains itself on the page when the server refuses it, for example because a data room is locked.
export default function FileLink({ path, fileName, className = 'font-medium text-teal underline', children }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function download() {
    setBusy(true); setError('');
    try { await downloadFile(path, fileName); } catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  return (
    <span className="inline-block">
      <button type="button" className={`text-left disabled:opacity-50 ${className}`} disabled={busy} onClick={download}>{children}</button>
      {error && <span role="alert" className="mt-1 block text-xs text-red-700">{error}</span>}
    </span>
  );
}
