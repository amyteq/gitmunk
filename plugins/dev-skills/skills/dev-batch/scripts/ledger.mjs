import { fromMarkdown } from 'mdast-util-from-markdown';

// The batch ledger region kept in an issue or discussion body: find, parse, render, splice, and detect the
// owner's hand edits (§7 of the design). Pure functions, no I/O.

export const STATUS = { queued: '🆕', waiting: '⏳', refining: '🔍', implementing: '🛠️', reviewing: '🔄', merging: '🔀', merged: '✅', owner: '👤', blocked: '⛔', hold: '⏸️', removed: '⏭️' };
const OPEN = '<!-- dev-batch:ledger v=1 -->';
const OPEN2 = '<!-- dev-batch:ledger v=2 -->'; // #56: rows from several repositories, keyed `owner/repo#N`
const CLOSE = '<!-- /dev-batch:ledger -->';
const LEGEND = 'Status: 🆕 queued · ⏳ waiting on dependencies · 🔍 refining · 🛠️ implementing · 🔄 in review · 🔀 merging · ✅ merged · 👤 needs the owner · ⛔ blocked · ⏸️ on hold · ⏭️ removed';
const LOOP = { running: '🟢', paused: '🟡', stopped: '🔴' };
const ROLL_ORDER = ['merged', 'merging', 'reviewing', 'implementing', 'refining', 'queued', 'waiting', 'owner', 'blocked', 'hold', 'removed'];
export const LOG_KEEP = 30;
// #100: the Log runs newest first under this summary; a Log under any other line is read in page order, as before.
const LOG_MARK = '<summary>Log, newest first</summary>';
const bare = (s) => s.replaceAll('️', '');
const byEmoji = new Map(Object.entries(STATUS).map(([k, v]) => [bare(v), k]));

const eolOf = (text) => (text.includes('\r\n') ? '\r\n' : '\n');

// Line indexes inside code blocks, as dev-track finds them: a quoted marker is never the region.
function codeLines(text) {
  const code = new Set();
  const pending = [fromMarkdown(text)];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === 'code') for (let l = node.position.start.line; l <= node.position.end.line; l++) code.add(l - 1);
    if (node.children) pending.push(...node.children);
  }
  return code;
}

export function findRegion(body) {
  const code = codeLines(body);
  const opens = [], closes = [];
  let offset = 0;
  body.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (!code.has(i)) {
      if (line.trim() === OPEN || line.trim() === OPEN2) opens.push(offset + raw.length - raw.trimStart().length);
      else if (line.trim() === CLOSE) closes.push(offset + line.trimEnd().length);
    }
    offset += raw.length + 1;
  });
  if (opens.length > 1 || closes.length > 1) return { error: 'multiple' };
  if (!opens.length && !closes.length) return null;
  if (!opens.length || !closes.length || closes[0] < opens[0]) return { error: 'unclosed' };
  return { start: opens[0], end: closes[0] };
}

const escapeCell = (s) => String(s).replaceAll('|', '\\|');
// Splits on unescaped `|`, tolerating a missing leading or trailing pipe; each cell keeps its bytes, `cellText` reads it.
function rawCells(line) {
  const parts = line.replace(/^\s*\|?/, '').split(/(?<!\\)\|/);
  if (parts.length > 1 && parts.at(-1).trim() === '') parts.pop();
  return parts;
}
const cellText = (raw) => raw.trim().replaceAll('\\|', '|');

const dash = (s) => (s === '—' || s === '' ? '' : s);

// #56: a row's identity, its issue number in a `v=1` region and `owner/repo#N` in a `v=2` one, where Deps hold keys too.
export const rowKey = (r) => (r.repo ? `${r.repo}#${r.issue}` : r.issue);
const REPO = '[\\w.-]+/[\\w.-]+';
const LEGEND_ENTRY = new RegExp(`^([a-z0-9]{1,8}) (${REPO})( \\(source\\))?$`, 'i');
// D3: `Repositories: er example-org/example-repo (source) · el example-org/example-lib` → [{ abbr, repo, source? }], or null.
function parseRepos(line) {
  const entries = line.slice('Repositories:'.length).split(' · ').map((s) => LEGEND_ENTRY.exec(s.trim()));
  if (!entries.every(Boolean) || entries.filter((m) => m[3]).length !== 1) return null;
  return entries.map(([, abbr, repo, source]) => ({ abbr, repo, ...(source && { source: true }) }));
}
/** D2: `owner/repo#N`, an issue URL or a bare `#N` (the source's) → { repo, issue } of a legend repository, else null. */
export function refOf(text, repos) {
  const named = (name) => repos.find((r) => r.repo.toLowerCase() === name.toLowerCase())?.repo;
  const m = /^#(\d+)$/.exec(text) ?? new RegExp(`^(${REPO})#(\\d+)$`).exec(text) ?? new RegExp(`^https://github\\.com/(${REPO})/issues/(\\d+)(?:[#?]\\S*)?$`).exec(text);
  const repo = m && (m.length === 2 ? repos.find((r) => r.source)?.repo : named(m[1]));
  const issue = m && Number(m.at(-1));
  return repo && issue > 0 ? { repo, issue } : null;
}

// The template's task table columns. D12 (AC5): the table is read by its header's names; any other name is the owner's
// extra column, kept but never read for a decision.
const FIXED = ['#', 'Task', 'Deps', 'Batch', 'Status', 'PR · head', 'Session', 'Next'];
/** D12: header cell names → { names, at, extras, strict } or { refused } (a phrase completing "the header …"). */
function readHeader(names) {
  if (names.includes('')) return { refused: 'has a column with no name' };
  const twice = names.find((x, i) => names.indexOf(x) !== i);
  if (twice) return { refused: `names the ${FIXED.includes(twice) ? 'fixed' : 'extra'} column "${twice}" twice` };
  const lacking = FIXED.find((x) => !names.includes(x));
  if (lacking) return { refused: `lacks the fixed column "${lacking}"` };
  const order = names.filter((x) => FIXED.includes(x));
  const k = order.findIndex((x, i) => x !== FIXED[i]);
  if (k >= 0) return { refused: `puts "${order[k]}" before "${FIXED[k]}"` };
  // `strict`: an extra column after Next, so a row's cell count must match; otherwise Next takes the rest of the row.
  return { names, at: Object.fromEntries(names.map((x, i) => [x, i])), extras: names.filter((x) => !FIXED.includes(x)), strict: names.at(-1) !== 'Next' };
}

/** → { ledger, problems }, plus `refused` (D12) when the task table's header has a refused shape: nothing else is usable then. */
export function parseLedger(regionText, { previous } = {}) {
  const lines = regionText.split(/\r?\n/);
  const v2 = lines[0]?.trim() === OPEN2;
  const problems = [];
  const ledger = { ...(v2 && { version: 2 }), header: { coordinator: null, alias: null, loop: null, cap: null, merge: null, changed: null, waiting: 0 }, authorization: null,
    ...(v2 && { repos: previous?.repos ?? [] }), rows: [], log: [] };
  let inLog = false;
  let marked = false; // #100: a `<details` line holding the Log's marker has opened
  let newestFirst = null; // fixed at the first Log row, so no other fold, before, inside or after the Log, changes it
  let h = null; // D12: the task table's first row is its header, whose first cell is `#`
  for (const line of lines) {
    if (line.startsWith('<details')) [inLog, marked] = [true, marked || line.includes(LOG_MARK)];
    if (line.startsWith('Coordinator:')) {
      const [alias, ...fields] = line.slice('Coordinator:'.length).split(' · ').map((s) => s.trim());
      if (fields[0] === 'metered') { ledger.header.metered = true; fields.shift(); }
      const [coord, loop, cap, merge, ...changed] = fields;
      Object.assign(ledger.header, {
        alias, coordinator: coord?.replaceAll('`', ''), loop: /running|paused|stopped/.exec(loop ?? '')?.[0] ?? null,
        cap: Number(/\d+/.exec(cap ?? '')?.[0]), merge: merge?.replace(/^merge /, ''), changed: changed.join(' · ').replace(/^changed /, ''),
      });
    } else if (line.startsWith('Owner authorization')) ledger.authorization = line;
    else if (line.startsWith('Roll call:')) ledger.header.waiting = Number(/❗ (\d+)/.exec(line)?.[1] ?? 0);
    else if (v2 && line.startsWith('Repositories:')) ledger.repos = parseRepos(line) ?? ledger.repos; // the loop writes it again
    else if (line.includes('|')) { // a row, its leading pipe optional; unreadable cells are reported, never dropped
      const raw = rawCells(line);
      const c = raw.map(cellText);
      if (c[0] === '#' && !inLog) { // the task table's header row (D12)
        h = readHeader(c);
        if (h.refused) return { ledger, problems, refused: h.refused };
        if (h.extras.length) ledger.columns = h.names;
        continue;
      }
      if (/^:?-+:?$/.test(c[0]) || c[0] === 'Time (UTC)') continue;
      if (inLog) { newestFirst ??= marked; ledger.log.push({ time: c[0], event: c.slice(1).join(' | ') }); continue; }
      if (!h) return { ledger, problems, refused: 'lacks the fixed column "#"' }; // renamed, or no header row at all
      const col = (name) => c[h.at[name]] ?? '';
      const n = Number(c[0]);
      const cell = col('Task');
      let id, title, deps;
      if (v2) { // `owner/repo#N Title`, an issue URL or `#N Title`; Deps of the same forms
        const [, first, rest] = /^(\S*)\s*(.*)$/.exec(cell);
        [id, title] = [refOf(first, ledger.repos), rest];
        const list = dash(col('Deps')).split(/[\s,]+/).filter(Boolean).map((d) => refOf(d, ledger.repos));
        deps = list.every(Boolean) ? list.map(rowKey) : null;
      } else { // `#42 Title`, `42 Title`, `[#42](…/issues/42) Title` or an issues URL.
        const task = /^\[#?(\d+)\]\([^)]*\)\s*(.*)$/.exec(cell) ?? /^https?:\/\/\S*\/issues\/(\d+)\S*\s*(.*)$/.exec(cell) ?? /^#?(\d+)\s*(.*)$/.exec(cell);
        [id, title] = task ? [{ issue: Number(task[1]) }, task[2]] : [null, null];
        deps = [...col('Deps').matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
      }
      const unreadable = h.strict && c.length !== h.names.length ? `${c.length} cells where the header has ${h.names.length}`
        : !id || !deps ? `unreadable ${id ? 'deps' : 'task'} cell` : null;
      if (unreadable) {
        // Keep the previous row, extra cells included, so a typo is never read as a deletion.
        problems.push({ row: n, reason: unreadable });
        const was = previous?.rows.find((r) => (id ? rowKey(r) === rowKey(id) : r.n === n));
        if (was) ledger.rows.push(structuredClone(was));
        continue;
      }
      const emoji = bare(col('Status'));
      let status = byEmoji.get(emoji);
      if (!status) {
        problems.push({ row: n, reason: `unknown status ${emoji}` });
        status = previous?.rows.find((r) => rowKey(r) === rowKey(id))?.status ?? null;
      }
      const pr = /^#(\d+)(?:\s*·\s*`([^`]*)`)?/.exec(col('PR · head'));
      const priority = /\bP(\d)\b/.exec(col('Batch')); // shown from the issue's label; the loop sets it again every tick
      ledger.rows.push({
        n, ...id, title, deps,
        batch: Number(/\d+/.exec(col('Batch'))?.[0]), status, pr: pr ? Number(pr[1]) : null, head: pr?.[2] ?? null,
        session: dash(col('Session')) || null, next: dash(h.strict ? col('Next') : c.slice(h.at.Next).join(' | ')), ...(priority && { priority: Number(priority[1]) }),
        ...(h.extras.length && { extra: Object.fromEntries(h.extras.map((x) => [x, col(x)])), raw: Object.fromEntries(h.extras.map((x) => [x, raw[h.at[x]]])) }),
      });
    }
  }
  if (newestFirst) ledger.log.reverse(); // #100 D6: the parsed log is oldest first, whatever the page's order
  if (!h) return { ledger, problems, refused: 'is missing' }; // no task table at all: never read as every row deleted
  return { ledger, problems };
}

/** D1: a `v=1` ledger as `v=2`, every row and Deps entry in the source's repository; `repos` is the legend, source first. */
export function upgradeLedger(ledger, repos) {
  if (ledger.version === 2) return { ...ledger, repos };
  const source = repos.find((r) => r.source).repo;
  return { ...ledger, version: 2, repos, rows: ledger.rows.map(({ n, ...r }) => ({ n, repo: source, ...r, deps: r.deps.map((d) => `${source}#${d}`) })) };
}

export function renderLedger(ledger, { eol = '\n' } = {}) {
  const { header: h, rows } = ledger;
  const v2 = ledger.version === 2;
  const columns = ledger.columns ?? FIXED; // D12: the owner's extra columns in their place; a row without a cell shows `—`
  const fixed = (r) => ({ '#': r.n, Task: `${v2 ? rowKey(r) : `#${r.issue}`} ${escapeCell(r.title)}`, Deps: r.deps.map((d) => (v2 ? d : `#${d}`)).join(', ') || '—',
    Batch: `B${r.batch}${r.priority == null ? '' : ` · P${r.priority}`}`, Status: STATUS[r.status], 'PR · head': r.pr == null ? '—' : `#${r.pr}${r.head ? ` · \`${r.head}\`` : ''}`,
    Session: r.session ?? '—', Next: escapeCell(r.next) || '—' });
  // An extra cell keeps the bytes it was read with (D12), unless its value has changed since.
  const extra = (r, x) => { const v = r.extra?.[x] ?? '—'; const raw = r.raw?.[x]; return raw != null && cellText(raw) === v ? raw : ` ${escapeCell(v)} `; };
  const row = (r) => { const f = fixed(r); return `|${columns.map((x) => (Object.hasOwn(f, x) ? ` ${f[x]} ` : extra(r, x))).join('|')}|`; };
  const counts = ROLL_ORDER.map((s) => [s, rows.filter((r) => r.status === s).length]).filter(([, n]) => n);
  const roll = [`${rows.length} tasks`, ...counts.map(([s, n]) => `${STATUS[s]} ${n}`), `❗ ${h.waiting} events waiting`].join(' · ');
  const out = [
    v2 ? OPEN2 : OPEN, '### Batch ledger', '',
    `Coordinator: ${h.alias}${h.metered ? ' · metered' : ''} · \`${h.coordinator}\` · ${LOOP[h.loop]} ${h.loop} · cap ${h.cap} workers · merge ${h.merge} · changed ${h.changed}`,
    ...(ledger.authorization == null ? [] : [ledger.authorization]),
    `Roll call: ${roll}`, ...(v2 ? [`Repositories: ${ledger.repos.map((r) => `${r.abbr} ${r.repo}${r.source ? ' (source)' : ''}`).join(' · ')}`] : []), '', LEGEND, '',
    `| ${columns.map(escapeCell).join(' | ')} |`, `|${columns.map(() => '---').join('|')}|`,
    ...rows.map(row),
    '', `<details>${LOG_MARK}`, '', '| Time (UTC) | Event |', '|---|---|',
    ...ledger.log.slice(-LOG_KEEP).reverse().map((e) => `| ${e.time} | ${escapeCell(e.event)} |`), // #100: the newest 30, newest first
    '', '</details>', CLOSE,
  ];
  return out.join(eol);
}

export function spliceLedger(body, regionText) {
  const found = findRegion(body);
  if (found?.error) throw new Error(`ledger region is ${found.error}`);
  if (found) return body.slice(0, found.start) + regionText + body.slice(found.end);
  const eol = eolOf(body);
  const trailing = /(?:\r?\n)*$/.exec(body)[0].split('\n').length - 1;
  return body === '' ? regionText : body + eol.repeat(Math.max(0, 2 - trailing)) + regionText;
}

export function foldEarlierList(body, listText) {
  const found = findRegion(body);
  if (!found || found.error) throw new Error('no ledger region to fold after');
  const eol = eolOf(body);
  const fold = ['', '<details><summary>Earlier task list</summary>', '', listText, '', '</details>'].join(eol);
  return body.slice(0, found.end) + eol + fold + body.slice(found.end);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Each edit names its row by `issue`, plus `repo` in a `v=2` region (AC1.c).
export function ownerEdits(lastWritten, current) {
  const edits = [];
  const id = (r) => (r.repo ? { repo: r.repo, issue: r.issue } : { issue: r.issue });
  if (lastWritten.authorization !== current.authorization) edits.push({ type: 'authorization' });
  const now = new Map(current.rows.map((r) => [rowKey(r), r]));
  const kept = lastWritten.rows.filter((r) => now.has(rowKey(r)));
  for (const r of lastWritten.rows) if (!now.has(rowKey(r))) edits.push({ type: 'deleted', ...id(r) });
  const order = current.rows.filter((r) => kept.some((k) => rowKey(k) === rowKey(r))).map(rowKey);
  if (!same(kept.map(rowKey), order)) edits.push({ type: 'order', value: order });
  for (const was of kept) {
    const r = now.get(rowKey(was));
    if (!same(was.deps, r.deps)) edits.push({ type: 'deps', ...id(r), value: r.deps });
    if (was.batch !== r.batch) edits.push({ type: 'batch', ...id(r), value: r.batch });
    if (r.status === 'hold' && was.status !== 'hold') edits.push({ type: 'hold', ...id(r) });
    else if (r.status === 'queued' && (was.status === 'owner' || was.status === 'blocked')) edits.push({ type: 'answered', ...id(r) });
    else if (r.status === 'queued' && was.status === 'hold') edits.push({ type: 'release', ...id(r) });
  }
  return edits;
}
