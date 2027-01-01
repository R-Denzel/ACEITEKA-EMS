// Wrong passwords are counted per account AND address, so someone guessing from elsewhere cannot lock the real person out.
// Kept in memory: each API process counts on its own.
const WINDOW = 15 * 60 * 1000, MAX_FAILURES = 5, MAX_ACCOUNTS = 10_000;
const accounts = new Map(); // email -> Map(ip -> { count, until })

const entry = (email, ip) => {
  const found = accounts.get(email)?.get(ip);
  return found && found.until > Date.now() ? found : null;
};

export const isBlocked = (email, ip) => (entry(email, ip)?.count ?? 0) >= MAX_FAILURES;

export function recordFailure(email, ip) {
  if (accounts.size >= MAX_ACCOUNTS) for (const [key, ips] of accounts) if ([...ips.values()].every((e) => e.until <= Date.now())) accounts.delete(key);
  const ips = accounts.get(email) ?? new Map();
  ips.set(ip, { count: (entry(email, ip)?.count ?? 0) + 1, until: Date.now() + WINDOW });
  accounts.set(email, ips);
}

export const clearFailures = (email, ip) => { if (ip) accounts.get(email)?.delete(ip); else accounts.delete(email); };
