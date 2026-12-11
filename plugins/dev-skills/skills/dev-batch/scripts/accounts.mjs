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

// Usage-limit message → ms until which the account is cooling (stated reset, else one hour); null for any other text.
// Only the log's last 20 lines count, and the last stated reset in them: a limited session resumes by itself, so an
// older limit line is history (I5).
export function limitCooling(logText, now, timestampOf) {
  const tail = logText.trimEnd().split(/\r\n|\n|\r/).slice(-20).join('\n');
  if (!/hit your [^\n]*limit/i.test(tail)) return null;
  const m = [...tail.matchAll(/resets (?:([A-Za-z]{3})[a-z]* (\d{1,2}), )?(\d{1,2})(?::(\d{2}))?\s*([ap])m \(([^)]+)\)/gi)].at(-1);
  if (m) {
    try {
      const [, mon, day, hh, mm = '0', ap, tz] = m;
      const h = (Number(hh) % 12) + (ap.toLowerCase() === 'p' ? 12 : 0);
      let at;
      if (mon) {
        const t = zoneParts(now, tz);
        const mo = MONTHS.indexOf(mon.toLowerCase());
        at = zonedMs(t.year, mo, Number(day), h, Number(mm), tz);
        if (at <= now) at = zonedMs(t.year + 1, mo, Number(day), h, Number(mm), tz);
      } else {
        const start = tail.toLowerCase().lastIndexOf('hit your ', m.index);
        const stamp = start < 0 ? null : timestampOf?.(tail.slice(start, m.index + m[0].length));
        const written = stamp ?? now;
        const t = zoneParts(written, tz);
        at = zonedMs(t.year, t.month - 1, t.day, h, Number(mm), tz);
        if (at <= written) at = zonedMs(t.year, t.month - 1, t.day + 1, h, Number(mm), tz);
      }
      if (Number.isFinite(at)) return at > now ? at : null;
    } catch { /* unknown time zone: fall back */ }
  }
  return now + HOUR;
}
