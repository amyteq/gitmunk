// Account choice from usage snapshots and cooling (spec §12).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIRST_PARTY_PROVIDER } from './config.mjs';

const HOUR = 3600_000;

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

// A listed batch worker can still be waiting for adoption. Coordinators and interactive sessions use other names.
export function hasListedWorker(list, accountedIds) {
  return list.some((x) => (x.state === 'working' || x.state === 'blocked') && !accountedIds.has(x.id)
    && /^[a-z0-9]+-(?:i\d+[ra]|pr\d+m?)\d*$/i.test(x.name));
}

export function chooseAccount({ accounts, snapshots = {}, cooling = new Map(), usageCap, reviewUsageCap, coordinatorAlias, occupied = new Set(), now }) {
  const subscriptions = accounts.filter((a) => a.loggedIn && !a.metered);
  const available = subscriptions.filter((a) => !(cooling.get(a.alias) > now));
  const known = available.filter((a) => snapshots[a.alias]);
  const limit = Math.min(usageCap, reviewUsageCap ?? usageCap);
  const underCap = known.filter(({ alias }) => high(snapshots[alias]) < limit);
  const below = reviewUsageCap == null ? underCap
    : underCap.filter(({ alias }) => snapshots[alias].five != null && snapshots[alias].seven != null);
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

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function zoneParts(ms, tz) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(ms).map((x) => [x.type, Number(x.value)]));
}
// Wall-clock time in tz → epoch ms (offset re-checked once for DST).
function zonedMs(y, mo, d, h, mi, tz) {
  const wall = Date.UTC(y, mo, d, h, mi);
  const off = (t) => { const p = zoneParts(t, tz); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000; };
  const first = wall - off(wall);
  return wall - off(first);
}

// Usage-limit message → ms until which the account is cooling (stated reset, else one hour); null for any other text.
// Only the log's last 20 lines count, and the last stated reset in them: a limited session resumes by itself, so an
// older limit line is history (I5).
export function limitCooling(logText, now) {
  const tail = logText.trimEnd().split(/\r\n|\n|\r/).slice(-20).join('\n');
  if (!/hit your [^\n]*limit/i.test(tail)) return null;
  const m = [...tail.matchAll(/resets (?:([A-Za-z]{3})[a-z]* (\d{1,2}), )?(\d{1,2})(?::(\d{2}))?\s*([ap])m \(([^)]+)\)/gi)].at(-1);
  if (m) {
    try {
      const [, mon, day, hh, mm = '0', ap, tz] = m;
      const h = (Number(hh) % 12) + (ap.toLowerCase() === 'p' ? 12 : 0);
      const t = zoneParts(now, tz);
      let at;
      if (mon) {
        const mo = MONTHS.indexOf(mon.toLowerCase());
        at = zonedMs(t.year, mo, Number(day), h, Number(mm), tz);
        if (at <= now) at = zonedMs(t.year + 1, mo, Number(day), h, Number(mm), tz);
      } else {
        at = zonedMs(t.year, t.month - 1, t.day, h, Number(mm), tz);
        if (at <= now) at = zonedMs(t.year, t.month - 1, t.day + 1, h, Number(mm), tz);
      }
      if (Number.isFinite(at)) return at;
    } catch { /* unknown time zone: fall back */ }
  }
  return now + HOUR;
}
