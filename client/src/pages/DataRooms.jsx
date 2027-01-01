import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import PageHeader from '../components/PageHeader';
import { RoomState, roomsPath, toIso } from '../dataRooms';

const EMPTY = { name: '', description: '', sessionId: '', opensAt: '', closesAt: '' };

export default function DataRooms() {
  const { user, can } = useAuth();
  const navigate = useNavigate();
  const canManage = can('datarooms.manage');
  const [items, setItems] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [sessionId, setSessionId] = useState('');
  const [form, setForm] = useState(null);
  const [errs, setErrs] = useState({});
  const [error, setError] = useState('');

  useEffect(() => {
    api(roomsPath(user)).then((data) => {
      setItems(data.items);
      setSessionId(data.items.find((room) => room.kind !== 'SHARED')?.session?.id || '');
    }).catch((e) => setError(e.message));
    if (canManage) api('/sessions').then((data) => setSessions(data.items)).catch((e) => setError(e.message));
  }, []);

  async function create(e) {
    e.preventDefault(); setErrs({}); setError('');
    try {
      const room = await api('/data-rooms', { method: 'POST', body: { name: form.name, description: form.description, sessionId: form.sessionId || null, opensAt: toIso(form.opensAt), closesAt: toIso(form.closesAt) } });
      navigate(`/data-rooms/${room.id}`);
    } catch (err) { setErrs(err.fields || {}); if (!err.fields) setError(err.message); }
  }
  const field = (key) => ({ value: form[key], onChange: (e) => setForm({ ...form, [key]: e.target.value }) });

  const shared = (items || []).filter((room) => room.kind === 'SHARED');
  const workflow = (items || []).filter((room) => room.kind !== 'SHARED');
  const workflowSessions = [...new Map(workflow.filter((room) => room.session).map((room) => [room.session.id, room.session])).values()];

  return (
    <>
      <PageHeader title="Data Rooms" description={canManage
        ? 'Share exams and other confidential documents with named people, decide when they open, and see who opened each one.'
        : 'Confidential documents that have been shared with you. Every time you open one, it is recorded.'}>
        {canManage && !form && <button className="btn-primary" onClick={() => setForm(EMPTY)}>Create a data room</button>}
      </PageHeader>
      {error && <p role="alert" className="mb-3 text-red-700">{error}</p>}
      {form && (
        <form onSubmit={create} className="card mb-6 grid gap-4 sm:grid-cols-2">
          <label className="text-sm font-medium">Room name *<input className="field mt-1" {...field('name')} placeholder="Mock exam papers for centres" /><span className="text-xs text-red-700">{errs.name}</span></label>
          <label className="text-sm font-medium">Examination session<select className="field mt-1" {...field('sessionId')}><option value="">Not linked to a session</option>{sessions.map((s) => <option key={s.id} value={s.id}>{s.name} {s.year}</option>)}</select></label>
          <label className="text-sm font-medium sm:col-span-2">What the room is for<textarea className="field mt-1" rows="2" {...field('description')} /></label>
          <label className="text-sm font-medium">Opens<input className="field mt-1" type="datetime-local" {...field('opensAt')} /><span className="text-xs font-normal text-slate">Leave empty to open now.</span></label>
          <label className="text-sm font-medium">Closes<input className="field mt-1" type="datetime-local" {...field('closesAt')} /><span className="text-xs font-normal text-slate">Leave empty to keep it open.</span></label>
          <div className="flex gap-2 sm:col-span-2"><button className="btn-primary">Create room</button><button type="button" className="btn-ghost" onClick={() => setForm(null)}>Cancel</button></div>
        </form>
      )}
      {items && (
        <section>
          {canManage && <h2 className="mb-3 text-lg font-semibold text-navy">Shared rooms</h2>}
          <div className="grid gap-4 sm:grid-cols-2">
            {shared.map((room) => <RoomCard key={room.id} room={room} />)}
          </div>
          {shared.length === 0 && <p className="card text-center text-sm text-slate">{canManage ? 'No shared rooms yet. Create one to send documents to schools or staff.' : 'No data rooms have been shared with you yet.'}</p>}
        </section>
      )}
      {canManage && workflow.length > 0 && (
        <section className="mt-8">
          <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-navy">Examination workflow rooms</h2>
              <p className="text-sm text-slate">Created automatically for each session. They control documents that staff open from their usual pages.</p>
            </div>
            <label className="text-sm font-medium">Session
              <select className="field mt-1" value={sessionId} onChange={(e) => setSessionId(e.target.value)}>{workflowSessions.map((s) => <option key={s.id} value={s.id}>{s.name} {s.year}</option>)}</select>
            </label>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            {workflow.filter((room) => room.session?.id === sessionId).map((room) => <RoomCard key={room.id} room={room} />)}
          </div>
        </section>
      )}
    </>
  );
}

function RoomCard({ room }) {
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return (
    <Link to={`/data-rooms/${room.id}`} className="card block hover:border-teal focus:outline-none focus-visible:ring-2 focus-visible:ring-teal">
      <div className="flex items-start justify-between gap-3"><h3 className="font-semibold text-navy">{room.name}</h3><RoomState room={room} /></div>
      {room.description && <p className="mt-1 text-sm text-slate">{room.description}</p>}
      {room.kind === 'SHARED' && <p className="mt-3 text-xs text-slate">{count(room.documentCount, 'document')}{room.memberCount !== undefined && `, ${room.memberCount} ${room.memberCount === 1 ? 'person' : 'people'}`}{room.session && `, ${room.session.name} ${room.session.year}`}</p>}
    </Link>
  );
}
