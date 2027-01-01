// Shared by the data room list and the room page.
export const roomsPath = (user) => (user.userType === 'SCHOOL' ? '/school-portal/data-rooms' : '/data-rooms');

export const when = (value) => new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

// <input type="datetime-local"> works in local time without a zone; the server needs an exact moment.
export const toIso = (local) => (local ? new Date(local).toISOString() : null);
export const toLocal = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

const STATES = {
  OPEN: ['Open', 'bg-green-50 text-green-800'],
  NOT_OPEN: ['Not open yet', 'bg-blue-50 text-blue-800'],
  CLOSED: ['Closed', 'bg-page text-slate'],
  LOCKED: ['Locked', 'bg-red-50 text-red-800'],
};
export function RoomState({ room }) {
  const [label, tone] = STATES[room.state];
  return <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold ${tone}`}>{label}</span>;
}

export const ACCESS_LABELS = { VIEW: 'View on screen only', DOWNLOAD: 'View and download', CONTRIBUTE: 'View, download and add documents' };

const ACTIONS = {
  'data_room.created': 'Created the room', 'data_room.updated': 'Changed the room settings',
  'data_room.locked': 'Locked the room', 'data_room.unlocked': 'Unlocked the room',
  'data_room.member_added': 'Gave access to', 'data_room.member_changed': 'Changed access for', 'data_room.member_removed': 'Removed access for',
  'data_room.member_emailed': 'Sent the access email to', 'data_room.member_email_failed': 'Could not send the access email to',
  'data_room.terms_accepted': 'Accepted the confidentiality terms',
  'data_room.document_added': 'Added', 'data_room.document_viewed': 'Viewed', 'data_room.document_downloaded': 'Downloaded',
  'data_room.document_withdrawn': 'Withdrew', 'data_room.release_time_changed': 'Changed the release time of',
  'data_room.access_refused': 'Was refused',
  'exam_materials.downloaded': 'Downloaded', 'official_entries.file_opened': 'Opened', 'examiners.document_viewed': 'Opened',
};
const REASONS = { LOCKED: 'room locked', NOT_OPEN: 'room not open yet', CLOSED: 'room closed', NOT_RELEASED: 'not released yet', VIEW_ONLY: 'view-only access', WITHDRAWN: 'withdrawn', NOT_NAMED: 'not on the named list' };
export function describeActivity(item) {
  const reason = item.details?.reason;
  return [ACTIONS[item.action] || item.action.replace(/[._]/g, ' '), item.document || item.details?.person, reason && `(${REASONS[reason] || reason})`].filter(Boolean).join(' ');
}
