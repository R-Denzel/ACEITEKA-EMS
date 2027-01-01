// Registration dates are calendar days in East Africa Time (UTC+3). Both the opening and the closing day count as open.
const DAY = 24 * 60 * 60 * 1000, UTC_OFFSET = 3 * 60 * 60 * 1000;
// A date picked on screen is stored as midnight UTC of that day. Anything else is an exact moment.
const isDay = (date) => date.getTime() % DAY === 0;
const startOf = (date) => (isDay(date) ? date.getTime() - UTC_OFFSET : date.getTime());
const endOf = (date) => (isDay(date) ? date.getTime() - UTC_OFFSET + DAY : date.getTime());

/** Returns null while schools may send entries, or the reason they may not. */
export function registrationClosedReason(session, now = Date.now()) {
  if (session.status !== 'REGISTRATION_OPEN') return 'Registration is not open for this session.';
  if (session.registrationOpens && now < startOf(session.registrationOpens)) return 'Registration for this session has not opened yet.';
  if (session.registrationCloses && now >= endOf(session.registrationCloses)) return 'Registration for this session has closed. Please contact ACEITEKA if you still need to send entries.';
  return null;
}
