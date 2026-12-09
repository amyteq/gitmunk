export { chooseAccount, isMetered, readSnapshot } from '../../../scripts/account-usage.mjs';

const HOUR = 3600_000;

// A listed batch worker can still be waiting for adoption. Coordinators and interactive sessions use other names.
export function hasListedWorker(list, accountedIds) {
  return list.some((x) => (x.state === 'working' || x.state === 'blocked') && !accountedIds.has(x.id)
    && /^[a-z0-9]+-(?:i\d+[ra]|pr\d+m?)\d*$/i.test(x.name));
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

// The last "resets [<D>, ]<T> (<TZ>)" in text → ms of that time's next occurrence after now; null without one or for an
// unknown time zone.
function statedReset(text, now) {
  const m = [...text.matchAll(/resets (?:([A-Za-z]{3})[a-z]* (\d{1,2}), )?(\d{1,2})(?::(\d{2}))?\s*([ap])m \(([^)]+)\)/gi)].at(-1);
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
    } catch { /* unknown time zone: none stated */ }
  }
  return null;
}

// Usage-limit message → ms until which the account is cooling (stated reset, else one hour); null for any other text.
// Only the log's last 20 lines count, and the last stated reset in them: a blocked session can resume after its reset,
// so an older limit line is history (I5).
export function limitCooling(logText, now) {
  const tail = logText.trimEnd().split(/\r\n|\n|\r/).slice(-20).join('\n');
  if (!/hit your [^\n]*limit/i.test(tail)) return null;
  return statedReset(tail, now) ?? now + HOUR;
}

// Usage snapshot → the latest future reset of a window at 100% (ms), or 0.
export const fullWindowReset = (s, now) => Math.max(0, ...[['five', 'fiveResetsAt'], ['seven', 'sevenResetsAt']]
  .filter(([w, reset]) => s?.[w] === 100 && s[reset] > now).map(([, reset]) => s[reset]));

const strings = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);

// #204: a transcript (JSONL) whose newest usage-limit grace note ended its turn (`turn_duration`) with no `user` or
// `assistant` entry, nor an undecodable line, since → { note: its uuid, reset: the reset a "hit your … limit" line in
// that turn (from the previous turn end) states (ms), or null }. Any other transcript, or a note without a uuid → null.
export function graceStop(jsonl, now) {
  if (!jsonl.includes('usageLimitNote')) return null; // almost every transcript: nothing to parse
  const entries = jsonl.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  const ends = (e) => e?.type === 'system' && e.subtype === 'turn_duration';
  const note = entries.findLastIndex((e) => e?.type === 'user' && e.isMeta === true && e.usageLimitNote);
  const end = typeof entries[note]?.uuid === 'string' && entries[note].uuid ? entries.findIndex((e, i) => i > note && ends(e)) : -1;
  if (end < 0 || entries.slice(end + 1).some((e) => !e || e.type === 'user' || e.type === 'assistant')) return null; // a line still being written may be either
  const turn = entries.slice(entries.slice(0, note).findLastIndex(ends) + 1, end);
  const said = turn.flatMap(strings).join('\n').split(/\r\n|\n|\r/).filter((l) => /hit your [^\n]*limit/i.test(l));
  return { note: entries[note].uuid, reset: statedReset(said.join('\n'), now) };
}
