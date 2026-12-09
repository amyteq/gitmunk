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

// The last "resets [<D>, ]<T> (<TZ>)" in text → ms of that time's next occurrence after now; null without one or for an unknown time zone.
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

// Usage-limit message → ms until which the account is cooling (stated reset, else one hour); null for any other text. Only the
// log's last 20 lines count, and the last stated reset in them: a blocked session can resume after its reset, so an older limit line is history (I5).
export function limitCooling(logText, now) {
  const tail = logText.trimEnd().split(/\r\n|\n|\r/).slice(-20).join('\n');
  if (!/hit your [^\n]*limit/i.test(tail)) return null;
  return statedReset(tail, now) ?? now + HOUR;
}

// Usage snapshot → the latest future reset of a window at 100% (ms), or 0.
export const fullWindowReset = (s, now) => Math.max(0, ...[['five', 'fiveResetsAt'], ['seven', 'sevenResetsAt']]
  .filter(([w, reset]) => s?.[w] === 100 && s[reset] > now).map(([, reset]) => s[reset]));

const strings = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// #204: a transcript (text, or bytes: a line that is not UTF-8 is no entry) whose newest usage-limit grace note ended its turn (`turn_duration`), with no line that
// is no entry in between, and no `user` or `assistant` entry nor such a line since → { note: its uuid, else `line <n>`; reset: the reset a "hit your … limit" line in that turn
// (from the previous turn end or line that is no entry) states, after the note's `timestamp`, else now (ms), or null; idle: the turn end's `timestamp`, at most now }; else null.
export function graceStop(jsonl, now) {
  if (!jsonl.includes('usageLimitNote')) return null; // almost every transcript: nothing to parse
  const entries = Buffer.from(jsonl).toString('latin1').split('\n').map((l) => { try { l = utf8.decode(Buffer.from(l, 'latin1')); return l.trim() ? JSON.parse(l) : undefined; } catch { return null; } }); // by line: append-only
  const ends = (e) => e?.type === 'system' && e.subtype === 'turn_duration';
  const bound = (e) => e !== undefined && (typeof e?.type !== 'string' || ends(e)); // a turn end, or a line that is no entry: no grace turn spans it
  const note = entries.findLastIndex((e) => e?.type === 'user' && e.isMeta === true && e.usageLimitNote);
  const end = note < 0 ? -1 : entries.findIndex((e, i) => i > note && bound(e));
  if (!ends(entries[end]) || entries.slice(end + 1).some((e) => e !== undefined && (typeof e?.type !== 'string' || e.type === 'user' || e.type === 'assistant'))) return null; // a line still being written may be either
  const said = entries.slice(entries.slice(0, note).findLastIndex(bound) + 1, end).flatMap(strings).join('\n').split(/\r\n|\n|\r/).filter((l) => /hit your [^\n]*limit/i.test(l)); // that turn
  const { uuid } = entries[note], time = (e) => (typeof e.timestamp === 'string' && Number.isFinite(Date.parse(e.timestamp)) ? Date.parse(e.timestamp) : now); // the Unix epoch is a time too
  return { note: typeof uuid === 'string' && uuid ? uuid : `line ${note + 1}`, reset: statedReset(said.join('\n'), time(entries[note])), idle: Math.min(now, time(entries[end])) };
}
