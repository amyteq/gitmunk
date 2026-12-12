// Account choice from usage snapshots and cooling (spec §12).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const FIRST_PARTY_PROVIDER = 'firstParty';

// A window whose resets_at (epoch seconds) has passed counts as 0.
const windowUse = (w, now) => (!w || typeof w.used_percentage !== 'number' ? null
  : w.resets_at != null && w.resets_at * 1000 <= now ? 0 : w.used_percentage);
const resetMs = (w) => (w?.resets_at != null ? w.resets_at * 1000 : null);

// → { at, five, seven, fiveResetsAt, sevenResetsAt } (percentages, null when a window was never seen; resets in ms) or null.
export function readSnapshot(configDir, now) {
  let raw;
  try { raw = JSON.parse(readFileSync(join(configDir, 'dev-batch-usage.json'), 'utf8')); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const five = windowUse(raw.five_hour, now);
  const seven = windowUse(raw.seven_day, now);
  if (five === null && seven === null) return null;
  return { at: raw.at ?? null, five, seven, fiveResetsAt: resetMs(raw.five_hour), sevenResetsAt: resetMs(raw.seven_day) };
}

const high = (s) => Math.max(s.five ?? 0, s.seven ?? 0);

export const isMetered = (auth, firstParty = FIRST_PARTY_PROVIDER) => !!auth?.apiProvider && auth.apiProvider !== firstParty;

export function chooseAccount({ accounts, snapshots = {}, cooling = new Map(), usageCap, reviewUsageCap, order = 'usage', coordinatorAlias, occupied = new Set(), now }) {
  const subscriptions = accounts.filter((a) => a.loggedIn && !a.metered);
  const available = subscriptions.filter((a) => !(cooling.get(a.alias) > now));
  const known = available.filter((a) => snapshots[a.alias]);
  const limit = Math.min(usageCap, reviewUsageCap ?? usageCap);
  const underCap = known.filter(({ alias }) => high(snapshots[alias]) < limit);
  const below = reviewUsageCap == null ? underCap
    : underCap.filter(({ alias }) => snapshots[alias].five != null && snapshots[alias].seven != null);
  if (order === 'pool' && below.length) return { alias: below[0].alias };
  const coord = below.find((a) => a.alias === coordinatorAlias);
  if (coord) return { alias: coord.alias };
  if (below.length) return { alias: below.reduce((m, a) => (high(snapshots[a.alias]) < high(snapshots[m.alias]) ? a : m)).alias };
  const unknown = available.find((a) => !snapshots[a.alias] && !occupied.has(a.alias));
  if (unknown && reviewUsageCap == null) return { alias: unknown.alias };
  const missing = unknown ?? underCap[0]; // Any remaining under-cap subscription lacks a review window.
  if (missing) {
    return { none: 'review-usage-unknown', detail: `no eligible account for review: ${missing.alias} needs both five-hour and seven-day usage readings` };
  }
  // Use a metered slot only if the general cap and snapshot rules already allowed that fallback.
  const generalSubscription = known.some((a) => high(snapshots[a.alias]) < usageCap);
  const fallback = !generalSubscription && accounts.find((a) => a.loggedIn && a.metered && !occupied.has(a.alias) && !a.listedWorker);
  if (fallback) return { alias: fallback.alias };
  // Free again when every window at the cap has reset (or cooling ends); wait for the earliest account.
  const times = [];
  for (const a of subscriptions) {
    const until = cooling.get(a.alias) ?? 0;
    const s = snapshots[a.alias];
    if (until > now) times.push(until);
    else if (s) {
      const capped = [['five', 'fiveResetsAt'], ['seven', 'sevenResetsAt']].filter(([w]) => (s[w] ?? 0) >= limit).map(([, r]) => s[r]);
      if (capped.length && capped.every((t) => t != null)) times.push(Math.max(...capped));
    }
  }
  return times.length ? { waitUntil: Math.min(...times) } : { none: 'all-at-cap' };
}
