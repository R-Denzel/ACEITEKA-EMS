import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Download, Eye, Lock, LockOpen, Upload, X } from 'lucide-react';
import { api, downloadFile, fetchFile } from '../api';
import { useAuth } from '../auth';
import PageHeader from '../components/PageHeader';
import { ACCESS_LABELS, describeActivity, RoomState, roomsPath, toIso, toLocal, when } from '../dataRooms';

const size = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const messageOf = (err) => (err.fields ? Object.values(err.fields).flat().join(' ') : err.message);

export default function DataRoom() {
  const { id } = useParams();
  const { user } = useAuth();
  const path = `${roomsPath(user)}/${id}`;
  const [room, setRoom] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [viewing, setViewing] = useState(null);
  const [version, setVersion] = useState(0); // refreshes the activity list after each change

  const load = () => api(path).then((data) => { setRoom(data); setVersion((v) => v + 1); }).catch((e) => setError(e.message));
  useEffect(() => { setRoom(null); load(); }, [id]);

  async function run(action, done) {
    setError(''); setNotice('');
    try { const result = await action(); if (done) setNotice(typeof done === 'function' ? done(result) : done); await load(); return true; } catch (e) { setError(messageOf(e)); return false; }
  }
  const view = (doc) => run(async () => setViewing({ title: doc.title, url: URL.createObjectURL(await fetchFile(`${path}/documents/${doc.id}/view`)) }));
  const closeViewer = () => { URL.revokeObjectURL(viewing.url); setViewing(null); };

  if (!room) return error ? <p role="alert" className="text-red-700">{error}</p> : <p className="text-slate">Loading…</p>;
  const shared = room.kind === 'SHARED';

  return (
    <>
      <Link to="/data-rooms" className="text-sm font-medium text-teal underline">All data rooms</Link>
      <div className="mt-2"><PageHeader title={room.name} description={[room.session && `${room.session.name} ${room.session.year}.`, room.description].filter(Boolean).join(' ')}><RoomState room={room} /></PageHeader></div>
      {error && <p role="alert" className="mb-3 text-red-700">{error}</p>}
      {notice && <p role="status" className="mb-3 text-teal">{notice}</p>}
      {room.blockedMessage && <p className="mb-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">{room.blockedMessage}{room.state === 'NOT_OPEN' && ` It opens ${when(room.opensAt)}.`}{room.canManage && room.lockReason && ` Reason: ${room.lockReason}`}</p>}

      {room.needsAcceptance ? (
        <section className="card max-w-2xl">
          <h2 className="font-semibold text-navy">Confidentiality terms</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
            <li>The documents in this room are confidential. Do not copy them or share them with anyone.</li>
            <li>Each time you open a document, your name, the time and your network address are recorded.</li>
            <li>Copies you view on screen carry your name and email address.</li>
          </ul>
          <button className="btn-primary mt-4" onClick={() => run(() => api(`${path}/accept`, { method: 'POST' }))}>I accept, show the documents</button>
        </section>
      ) : (
        <>
          {!room.canManage && <p className="mb-4 text-sm text-slate">Your access: {ACCESS_LABELS[room.access]}{room.accessEndsAt && `, until ${when(room.accessEndsAt)}`}.</p>}
          {shared ? <Documents room={room} path={path} run={run} onView={view} /> : <p className="card mb-6 text-sm text-slate">{{
            EXAM_MATERIALS: 'Setters add papers in their workspace, reviewers open them in Review Exam Materials, and printing staff open approved papers in the Printing Dashboard. The settings below apply to all of those pages.',
            ENTRY_FORMS: 'Staff and schools open these from Official Entry Forms. Locking this room stops everyone opening them.',
            EXAMINER_DOCUMENTS: 'Staff open these from Recommended Examiners. Locking this room stops everyone opening them.',
          }[room.kind]}</p>}
        </>
      )}

      {room.canManage && <>
        <Settings key={version} room={room} path={path} run={run} />
        {['SHARED', 'EXAM_MATERIALS'].includes(room.kind) && <People room={room} path={path} run={run} />}
        <Activity path={path} version={version} />
      </>}

      {viewing && (
        <div role="dialog" aria-modal="true" aria-label={viewing.title} className="fixed inset-0 z-50 flex flex-col bg-black/70 p-3 lg:p-8" onKeyDown={(e) => e.key === 'Escape' && closeViewer()}>
          <div className="mb-2 flex items-center justify-between gap-3 text-white"><h2 className="font-semibold">{viewing.title}</h2><button autoFocus className="btn-ghost" onClick={closeViewer}><X size={16} /> Close</button></div>
          <iframe title={viewing.title} src={`${viewing.url}#toolbar=0`} className="min-h-0 w-full flex-1 rounded bg-white" />
        </div>
      )}
    </>
  );
}

function Documents({ room, path, run, onView }) {
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);

  async function add(e) {
    e.preventDefault();
    const form = e.target;
    const body = new FormData();
    body.append('title', form.title.value);
    body.append('releaseAt', toIso(form.releaseAt.value) || '');
    body.append('file', form.file.files[0]);
    setBusy(true);
    const ok = await run(async () => {
      const res = await fetch(`/api${path}/documents`, { method: 'POST', body, credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.fields ? Object.values(data.fields).join(' ') : data.error || 'The document could not be added.');
    }, 'Document added.');
    setBusy(false);
    if (ok) setAdding(false);
  }
  function withdraw(doc) {
    const reason = window.prompt(`Why are you withdrawing "${doc.title}"? People will no longer be able to open it.`);
    if (reason) run(() => api(`${path}/documents/${doc.id}/withdraw`, { method: 'POST', body: { reason } }), 'Document withdrawn.');
  }

  return (
    <section className="mb-8">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-navy">Documents</h2>
        {room.canUpload && !adding && <button className="btn-primary" onClick={() => setAdding(true)}><Upload size={16} /> Add a document</button>}
      </div>
      {adding && (
        <form onSubmit={add} className="card mb-4 grid gap-4 sm:grid-cols-2">
          <label className="text-sm font-medium">Title *<input name="title" className="field mt-1" required minLength="3" maxLength="150" placeholder="Mathematics Paper 1" /></label>
          <label className="text-sm font-medium">Release time<input name="releaseAt" className="field mt-1" type="datetime-local" /><span className="text-xs font-normal text-slate">Nobody else can open it before this time, except managers.</span></label>
          <label className="text-sm font-medium sm:col-span-2">File *<input name="file" className="field mt-1" type="file" required accept=".pdf,.docx,.xlsx,.png,.jpg,.jpeg" /><span className="text-xs font-normal text-slate">PDF, Word, Excel, PNG or JPG, up to 20 MB. People with view-only access can open PDFs only.</span></label>
          <div className="flex gap-2 sm:col-span-2"><button className="btn-primary" disabled={busy}>{busy ? 'Adding…' : 'Add document'}</button><button type="button" className="btn-ghost" onClick={() => setAdding(false)}>Cancel</button></div>
        </form>
      )}
      <div className="card overflow-x-auto p-0">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line bg-page text-slate"><tr><th className="p-3">Document</th><th className="p-3">Release</th><th className="p-3">Added</th><th className="p-3"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {room.documents.map((doc) => {
              const waiting = doc.releaseAt && new Date(doc.releaseAt) > new Date();
              return (
                <tr key={doc.id} className="border-b border-line align-top last:border-0">
                  <td className="p-3"><div className="font-medium">{doc.title}</div><div className="text-xs text-slate">{[doc.originalName, size(doc.sizeBytes)].filter(Boolean).join(', ')}</div>
                    {doc.withdrawnAt && <div className="mt-1 text-xs text-red-700">Withdrawn: {doc.withdrawReason}</div>}
                    {room.canManage && !doc.viewable && !doc.withdrawnAt && <div className="mt-1 text-xs text-slate">Cannot be viewed on screen, so view-only people cannot open it.</div>}</td>
                  <td className="p-3">{doc.releaseAt ? `${waiting ? 'Releases' : 'Released'} ${when(doc.releaseAt)}` : 'Released'}
                    {room.canManage && waiting && !doc.withdrawnAt && <button className="mt-1 block text-xs font-medium text-teal underline" onClick={() => run(() => api(`${path}/documents/${doc.id}`, { method: 'PATCH', body: { releaseAt: null } }), 'Document released.')}>Release now</button>}</td>
                  <td className="p-3 text-xs">{when(doc.createdAt)}<br />{doc.uploadedBy}</td>
                  <td className="p-3"><div className="flex flex-wrap justify-end gap-2">
                    {!room.blockedMessage && doc.canView && <button className="btn-ghost" onClick={() => onView(doc)}><Eye size={16} /> View</button>}
                    {!room.blockedMessage && doc.canDownload && <button className="btn-ghost" onClick={() => run(() => downloadFile(`${path}/documents/${doc.id}/download`, doc.originalName))}><Download size={16} /> Download</button>}
                    {doc.canWithdraw && <button className="btn-ghost" onClick={() => withdraw(doc)}>Withdraw</button>}
                  </div></td>
                </tr>
              );
            })}
            {room.documents.length === 0 && <tr><td colSpan="4" className="p-6 text-center text-slate">No documents in this room yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Settings({ room, path, run }) {
  const [form, setForm] = useState({ opensAt: toLocal(room.opensAt), closesAt: toLocal(room.closesAt), namedOnly: room.namedOnly });
  const [reason, setReason] = useState('');
  const timed = ['SHARED', 'EXAM_MATERIALS'].includes(room.kind);
  const papers = room.kind === 'EXAM_MATERIALS';
  const save = (e) => {
    e.preventDefault();
    run(() => api(path, { method: 'PATCH', body: { opensAt: toIso(form.opensAt), closesAt: toIso(form.closesAt), ...(papers ? { namedOnly: form.namedOnly } : {}) } }), 'Settings saved.');
  };
  const lock = (locked) => run(() => api(`${path}/lock`, { method: 'POST', body: { locked, reason } }), locked ? 'Room locked. Nobody can open its documents.' : 'Room unlocked.');

  return (
    <section className="mb-8">
      <h2 className="mb-3 text-lg font-semibold text-navy">Control access</h2>
      <div className="grid gap-4 lg:grid-cols-2">
        {timed && (
          <form onSubmit={save} className="card grid gap-4 sm:grid-cols-2">
            <label className="text-sm font-medium">{papers ? 'Printing can open from' : 'Opens'}<input className="field mt-1" type="datetime-local" value={form.opensAt} onChange={(e) => setForm({ ...form, opensAt: e.target.value })} /></label>
            <label className="text-sm font-medium">{papers ? 'Printing closes at' : 'Closes'}<input className="field mt-1" type="datetime-local" value={form.closesAt} onChange={(e) => setForm({ ...form, closesAt: e.target.value })} /></label>
            {papers && <label className="flex items-start gap-2 text-sm sm:col-span-2"><input className="mt-1" type="checkbox" checked={form.namedOnly} onChange={(e) => setForm({ ...form, namedOnly: e.target.checked })} /> Only the printing staff named below can download papers</label>}
            <div className="sm:col-span-2"><button className="btn-primary">Save settings</button></div>
          </form>
        )}
        <div className="card">
          {room.lockedAt ? <>
            <p className="text-sm">Locked {when(room.lockedAt)}. Reason: {room.lockReason}</p>
            <button className="btn-primary mt-3" onClick={() => lock(false)}><LockOpen size={16} /> Unlock room</button>
          </> : <>
            <label className="text-sm font-medium">Reason for locking<input className="field mt-1" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Suspected leak" /></label>
            <p className="mt-1 text-xs text-slate">Locking stops everyone, including managers, from opening documents until you unlock it.</p>
            <button className="btn-ghost mt-3" disabled={reason.trim().length < 3} onClick={() => lock(true)}><Lock size={16} /> Lock room now</button>
          </>}
        </div>
      </div>
    </section>
  );
}

function People({ room, path, run }) {
  const papers = room.kind === 'EXAM_MATERIALS';
  const [query, setQuery] = useState('');
  const [people, setPeople] = useState([]);
  const [form, setForm] = useState({ userId: '', access: 'VIEW', expiresAt: '' });
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => api(`/data-rooms/people?q=${encodeURIComponent(query)}`).then((data) => current && setPeople(data.items)).catch(() => {}), 250);
    return () => { current = false; clearTimeout(timer); };
  }, [query]);

  async function add(e) {
    e.preventDefault();
    const ok = await run(() => api(`${path}/members`, { method: 'PUT', body: { userId: form.userId, access: papers ? 'DOWNLOAD' : form.access, expiresAt: toIso(form.expiresAt) } }),
      ({ gained, emailing }) => (emailing ? 'Access given. We are emailing them now.' : gained ? 'Access given. Email is not set up on this system, so please tell them yourself.' : 'Access updated.'));
    if (ok) setForm({ ...form, userId: '' });
  }

  return (
    <section className="mb-8">
      <h2 className="mb-1 text-lg font-semibold text-navy">{papers ? 'Named printing staff' : 'People'}</h2>
      {papers && !room.namedOnly && <p className="mb-3 text-sm text-slate">This list is not in force. Every printing officer can download approved papers until you tick the box above.</p>}
      <form onSubmit={add} className="card mb-4 mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <label className="text-sm font-medium">Find a person<input className="field mt-1" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, email or school" /></label>
        <label className="text-sm font-medium">Person *<select className="field mt-1" required value={people.some((p) => p.id === form.userId) ? form.userId : ''} onChange={(e) => setForm({ ...form, userId: e.target.value })}><option value="">Choose a person</option>{people.map((p) => <option key={p.id} value={p.id}>{p.fullName} ({p.school || p.roles.join(', ') || p.email})</option>)}</select></label>
        {!papers && <label className="text-sm font-medium">Access<select className="field mt-1" value={form.access} onChange={(e) => setForm({ ...form, access: e.target.value })}>{Object.entries(ACCESS_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>}
        <label className="text-sm font-medium">Access ends<input className="field mt-1" type="datetime-local" value={form.expiresAt} onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} /></label>
        <div className="sm:col-span-2 lg:col-span-4"><button className="btn-primary">Give access</button></div>
      </form>
      <div className="card overflow-x-auto p-0">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line bg-page text-slate"><tr><th className="p-3">Person</th><th className="p-3">Access</th><th className="p-3">Ends</th>{!papers && <th className="p-3">Accepted terms</th>}<th className="p-3"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {room.members.map((m) => (
              <tr key={m.id} className="border-b border-line last:border-0">
                <td className="p-3"><div className="font-medium">{m.user.fullName}</div><div className="text-xs text-slate">{[m.user.email, m.user.school].filter(Boolean).join(', ')}</div></td>
                <td className="p-3">{m.active ? (papers ? 'Download approved papers' : ACCESS_LABELS[m.access]) : 'Ended'}</td>
                <td className="p-3">{m.expiresAt ? when(m.expiresAt) : 'No end date'}</td>
                {!papers && <td className="p-3">{m.acceptedAt ? when(m.acceptedAt) : 'Not yet'}</td>}
                <td className="p-3 text-right"><button className="btn-ghost" onClick={() => run(() => api(`${path}/members/${m.id}`, { method: 'DELETE' }), `${m.user.fullName} no longer has access.`)}>Remove</button></td>
              </tr>
            ))}
            {room.members.length === 0 && <tr><td colSpan="5" className="p-6 text-center text-slate">Nobody has been added yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Activity({ path, version }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { api(`${path}/activity?page=${page}`).then(setData).catch((e) => setError(e.message)); }, [path, page, version]);
  return (
    <section>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-navy">Activity record</h2>
        <button className="btn-ghost" onClick={() => downloadFile(`${path}/activity/export`, 'data-room-activity.csv').catch((e) => setError(e.message))}><Download size={16} /> Export CSV</button>
      </div>
      {error && <p role="alert" className="mb-3 text-red-700">{error}</p>}
      <div className="card overflow-x-auto p-0">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line bg-page text-slate"><tr><th className="p-3">When</th><th className="p-3">Who</th><th className="p-3">What happened</th><th className="p-3">IP address</th></tr></thead>
          <tbody>
            {data?.items.map((item) => (
              <tr key={item.id} className="border-b border-line last:border-0">
                <td className="whitespace-nowrap p-3 text-xs">{new Date(item.at).toLocaleString()}</td>
                <td className="p-3">{item.person?.fullName || '—'}{item.person && <span className="block text-xs text-slate">{item.person.email}</span>}</td>
                <td className={`p-3 ${item.action === 'data_room.access_refused' ? 'text-red-700' : ''}`}>{describeActivity(item)}</td>
                <td className="p-3 text-xs text-slate">{item.ip}</td>
              </tr>
            ))}
            {data?.items.length === 0 && <tr><td colSpan="4" className="p-6 text-center text-slate">Nothing has been recorded yet.</td></tr>}
          </tbody>
        </table>
      </div>
      {data && data.total > data.pageSize && (
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn-ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
          <button className="btn-ghost" disabled={page * data.pageSize >= data.total} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}
    </section>
  );
}
