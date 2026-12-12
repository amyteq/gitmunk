import { parse, positiveNumber } from '../../../scripts/target.mjs';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { publicLocator, publicName } from './summary.mjs';

// The batch ledger region kept in an issue or discussion body: find, parse, render, splice, and detect the
// owner's hand edits (§7 of the design). Pure functions, no I/O.

export const STATUS = { queued: '🆕', waiting: '⏳', refining: '🔍', implementing: '🛠️', reviewing: '🔄', merging: '🔀', merged: '✅', owner: '👤', blocked: '⛔', hold: '⏸️', removed: '⏭️' };
export const isHeld = (r) => r.status === 'hold' || r.held === true;
const OPEN = '<!-- dev-batch:ledger v=1 -->';
const OPEN2 = '<!-- dev-batch:ledger v=2 -->'; // #56: rows from several repositories, keyed `owner/repo#N`
const CLOSE = '<!-- /dev-batch:ledger -->';
const LEGEND = 'Status: 🆕 queued · ⏳ waiting on dependencies · 🔍 refining · 🛠️ implementing · 🔄 in review · 🔀 merging · ✅ merged · 👤 needs the owner · ⛔ blocked · ⏸️ on hold · ⏭️ removed';
const LOOP = { running: '🟢', paused: '🟡', stopped: '🔴' };
const ROLL_ORDER = ['merged', 'merging', 'reviewing', 'implementing', 'refining', 'queued', 'waiting', 'owner', 'blocked', 'hold', 'removed'];
export const LOG_KEEP = 30;
// The marker is authoritative even when events share a timestamp.
const LOG_MARK = '<summary>Log, newest first</summary>';
const EARLIER_LOG = '<summary>Earlier log</summary>';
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

// #202 D6: the 1-based numbers of hand-written coordinator lines and `Batch ledger` headings outside the region
// (`found`), code blocks included. Takeover only reports them.
export function handWrittenLines(body, { start, end }) {
  const numbers = [];
  let offset = 0;
  body.split('\n').forEach((raw, i) => {
    const outside = offset + raw.length < start || offset > end;
    if (outside && /^ {0,3}(?:\*\*Coordinator:\*\*|Coordinator:|#{1,6}[ \t]+Batch ledger(?:[ \t]+#+)?[ \t]*$)/.test(raw.replace(/\r$/, ''))) numbers.push(i + 1);
    offset += raw.length + 1;
  });
  return numbers;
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
const QUALIFIED = new RegExp(`^(${REPO})#(\\d+)$`);
const PR_LINK = new RegExp(`^\\[(${REPO})?#(\\d+)\\]\\(https://github\\.com/(${REPO})/(?:issues|pull)/(\\d+)\\)(?:\\s*·\\s*\`([^\`]*)\`)?`);
const LEGEND_ENTRY = new RegExp(`^([a-z0-9]{1,8}) (${REPO})( \\(source\\))?$`, 'i');
// D3: `Repositories: er example-org/example-repo (source) · el example-org/example-lib` → [{ abbr, repo, source? }], or null.
function parseRepos(line) {
  const entries = line.slice('Repositories:'.length).split(' · ').map((s) => LEGEND_ENTRY.exec(s.trim()));
  if (!entries.every(Boolean) || entries.filter((m) => m[3]).length !== 1) return null;
  return entries.map(([, abbr, repo, source]) => ({ abbr, repo, ...(source && { source: true }) }));
}
// The batch's v2 shorthand. Keep the original digits for dependency keys supplied to the CLI.
export function qualifiedRef(text, safeNumbers = true) {
  const match = QUALIFIED.exec(text);
  if (!match) return null;
  const number = positiveNumber(match[2], { leadingZeros: true, safeNumbers });
  return number === null ? null : { repo: match[1], number, digits: match[2] };
}

/** D2: `owner/repo#N`, an issue URL or a bare `#N` (the source's) → { repo, issue } of a legend repository, else null. */
export function refOf(text, repos) {
  const source = repos.find((r) => r.source)?.repo;
  let target = qualifiedRef(text, false);
  if (!target) {
    // Ledger issue URLs may carry a query. Bare cells require the leading #.
    const url = text.startsWith('https://');
    if (!url && !text.startsWith('#')) return null;
    target = parse(url ? text.replace(/\?\S*$/, '') : text, source, { allowForeign: true, leadingZeros: true, safeNumbers: false });
    if (target.reason || (url && target.kind !== 'issue')) return null;
  }
  const repo = repos.find((r) => r.repo.toLowerCase() === target.repo?.toLowerCase())?.repo;
  return repo ? { repo, issue: target.number } : null;
}

function numberedPr(digits, head = null) {
  const pr = Number(digits);
  return Number.isSafeInteger(pr) ? { pr, head } : null;
}

// A bare number names a PR in the row's repository. A link's target and any repository in its label must match that repository (#128).
// Return null for an unreadable cell so parseLedger can report it and recover the previous PR and head (#197).
function readPr(cell, repo) {
  if (!dash(cell)) return { pr: null, head: null };
  const bare = /^#(\d+)(?:\s*·\s*`([^`]*)`)?/.exec(cell);
  if (bare) return numberedPr(bare[1], bare[2]);
  const link = repo && PR_LINK.exec(cell);
  if (link) {
    const [, labelRepo = repo, labelNumber, targetRepo, targetNumber, head] = link;
    const rowRepo = repo.toLowerCase();
    if (labelRepo.toLowerCase() === rowRepo && targetRepo.toLowerCase() === rowRepo && labelNumber === targetNumber) {
      return numberedPr(labelNumber, head);
    }
  }
  return null;
}

// #128: GitHub resolves a bare #N in the source repository, so link a PR in any other repository explicitly.
function prCell(r, source) {
  if (r.pr == null) return '—';
  const ref = source && r.repo && r.repo.toLowerCase() !== source.toLowerCase()
    ? `[${r.repo}#${r.pr}](https://github.com/${r.repo}/issues/${r.pr})` : `#${r.pr}`;
  return [ref, r.head && `\`${r.head}\``, r.reviewProgress].filter(Boolean).join(' · ');
}

export const reviewProgressText = ({ round, budget, reopens }) => `round ${round}/${budget ?? '?'} · max reopens ${reopens ?? 'unknown'}`;

// A link's destination supplies the identity. Its numeric label must agree with it.
function legacyTask(cell, repo) {
  const bare = /^#?(\d+)(?:\s+(.*))?$/.exec(cell);
  if (bare && Number.isSafeInteger(Number(bare[1])) && Number(bare[1]) > 0) return { id: { issue: Number(bare[1]) }, title: bare[2] ?? '' };
  const link = /^\[#?(\d+)\]\(([^)]+)\)\s*(.*)$/.exec(cell);
  const [, first, rest] = /^(\S*)\s*(.*)$/.exec(cell);
  const url = link?.[2] ?? first;
  const target = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)\/?(?:[?#]\S*)?$/i.exec(url);
  const namedPr = /^PR\s+#(\d+)\b/i.exec(cell);
  if (namedPr || target?.[2].toLowerCase() === 'pull') {
    const number = Number(namedPr?.[1] ?? target[3]);
    const local = namedPr || (target[1].toLowerCase() === repo?.toLowerCase() && (!link || Number(link[1]) === number));
    return { reason: 'unreadable task cell (pull request)', ...(local && Number.isSafeInteger(number) && number > 0 && { inspectionPr: number }) };
  }
  if (!target) return {};
  if (target[1].toLowerCase() !== repo?.toLowerCase()) return { reason: 'unreadable task cell (outside the source repository)' };
  const issue = Number(target[3]);
  if (!Number.isSafeInteger(issue) || !issue || (link && Number(link[1]) !== issue)) return {};
  return { id: { issue }, title: link?.[3] ?? rest };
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

// Keep the checkpoint text separate from GitHub labels and the owner's Status edit.
const HOLD_SOURCE = `(?:issue|PR) ${REPO}#\\d+`;
const HOLD_NOTE = new RegExp(`^Hold label on (${HOLD_SOURCE}(?:, ${HOLD_SOURCE})*)(?: · (.*))?$`);
function readNote(text) {
  const match = HOLD_NOTE.exec(text);
  return match ? { labelHolds: match[1].split(', '), next: match[2] ?? '' } : { next: text };
}
const holdNote = (r) => r.labelHolds?.length ? `Hold label on ${r.labelHolds.join(', ')}` : '';

/** Read one region. A refused header or ambiguous legacy Log prevents a rewrite. */
export function parseLedger(regionText, { repo, previous, src, headerOnly = false } = {}) {
  const lines = regionText.split(/\r?\n/);
  const summaryLines = headerOnly ? [] : null;
  const v2 = lines[0]?.trim() === OPEN2;
  // A v=2 conversion carries legacy inspection rows. A newly listed repository must not activate one by coincidence.
  const inspected = new Map([...regionText.matchAll(/^- Inspect row (\d+): (.*)$/gm)].map((m) => [Number(m[1]), m[2].trimEnd().replace(/\.$/, '')]));
  const problems = [];
  const ledger = { ...(v2 && { version: 2 }), header: { coordinator: null, alias: null, loop: null, cap: null, merge: null, changed: null, waiting: 0 }, authorization: null,
    ...(v2 && { repos: previous?.repos ?? [] }), rows: [], log: [] };
  let fold = null;
  let logOrder = null; // fixed at the first active Log entry
  let h = null; // D12: the task table's first row is its header, whose first cell is `#`
  let batchLine = false;
  for (const [i, line] of lines.entries()) {
    if (line.startsWith('<details')) {
      if (line.includes(EARLIER_LOG)) fold = 'earlier';
      else if (line.includes(LOG_MARK)) fold = 'marked';
      else if (!v2 && line.includes('<summary>Log</summary>')) fold = 'legacy';
      else fold ??= 'other';
    }
    if (!fold && !h && (line.startsWith('Active coordinator:') || (ledger.summary && /^- (?:Refine:|Implement:|Review session:|Reviewer:|Fixer:|Merge:|Claude usage cap )/.test(line)))) {
      (ledger.summary ??= []).push(line);
      summaryLines?.push(i);
    } else if (!h && !fold && (line.startsWith('Coordinator:') || line.startsWith('Batch:'))) {
      const fields = line.slice(line.indexOf(':') + 1).trimStart().split(' · ');
      batchLine = line.startsWith('Batch:');
      if (!batchLine) { // The legacy line carried a scheduling preference and a batch locator.
        ledger.header.alias = fields.shift().trim();
        if (fields[0]?.trim() === 'metered') { ledger.header.metered = true; fields.shift(); }
        ledger.header.coordinator = fields.shift()?.trim().replaceAll('`', '');
      }
      const [loop, cap] = fields.splice(0, 2).map((s) => s.trim());
      const changed = /^changed \d{4}-\d\d-\d\d \d\d:\d\d UTC$/.test(fields.at(-1)?.trim()) ? fields.pop().trim() : '';
      if (fields.length > 1 && fields.at(-1).trim() === 'account order pool') {
        fields.pop();
        ledger.header.accountOrder = 'pool';
      }
      const clause = fields.join(' · ');
      const manual = clause && !['merge auto', 'merge off'].includes(clause.trim());
      Object.assign(ledger.header, {
        loop: /running|paused|stopped/.exec(loop ?? '')?.[0] ?? null,
        cap: Number(/\d+/.exec(cap ?? '')?.[0]), merge: manual ? null : clause.trim().replace(/^merge /, ''),
        ...(manual && { mergeClause: clause }), changed: changed.replace(/^changed /, ''),
      });
    } else if (!h && !fold && line.startsWith('<!-- dev-batch:decisions ')) ledger.decisions = line;
    else if (line.startsWith('Owner authorization')) ledger.authorization = line;
    else if (batchLine && !h && !fold && line.startsWith('<!-- dev-batch:routing ')) {
      const route = /^<!-- dev-batch:routing locator=([\w.-]+) preferred-account=([\w.-]+) -->$/.exec(line);
      if (route) {
        ledger.header.coordinator = publicLocator(route[1], src);
        ledger.header.alias = publicName(route[2]);
        ledger.routing = true; // #202 F020: takeover checks that its one marker is the one read
      }
    }
    else if (line.startsWith('Roll call:')) ledger.header.waiting = Number(/❗ (\d+)/.exec(line)?.[1] ?? 0);
    else if (v2 && line.startsWith('Repositories:')) ledger.repos = parseRepos(line) ?? ledger.repos; // the loop writes it again
    else if (line.includes('|')) { // a row, its leading pipe optional; unreadable cells are reported, never dropped
      const raw = rawCells(line);
      const c = raw.map(cellText);
      if (c[0] === '#' && !fold) { // the task table's header row (D12)
        if (headerOnly) return { ledger, problems, summaryLines, prefix: regionText.split(/(?<=\n)/, i).join('') };
        h = readHeader(c);
        if (h.refused) return { ledger, problems, refused: h.refused };
        if (h.extras.length) ledger.columns = h.names;
        continue;
      }
      if (/^:?-+:?$/.test(c[0]) || c[0] === 'Time (UTC)') continue;
      if (fold) {
        const entry = { time: c[0], event: c.slice(1).join(' | ') };
        if (fold === 'earlier') (ledger.earlierLog ??= []).push(entry);
        else { logOrder ??= fold; ledger.log.push(entry); }
        continue;
      }
      if (!h) return { ledger, problems, refused: 'lacks the fixed column "#"' }; // renamed, or no header row at all
      const col = (name) => c[h.at[name]] ?? '';
      const n = Number(c[0]);
      const cell = col('Task');
      let id, title, deps, reason, inspectionPr;
      const retained = v2 && inspected.has(n);
      if (v2) { // `owner/repo#N Title`, an issue URL or `#N Title`; Deps of the same forms
        const [, first, rest] = /^(\S*)\s*(.*)$/.exec(cell);
        [id, title] = [refOf(first, ledger.repos), rest];
        if (retained && !QUALIFIED.test(first)) {
          const legacy = legacyTask(cell, repo ?? ledger.repos.find((r) => r.source)?.repo);
          if (!legacy.id) { id = null; reason = legacy.reason; inspectionPr = legacy.inspectionPr; }
        }
        const list = dash(col('Deps')).split(/[\s,]+/).filter(Boolean).map((d) => refOf(d, ledger.repos));
        deps = list.every(Boolean) ? list.map(rowKey) : null;
      } else { // `#42 Title`, `42 Title`, `[#42](…/issues/42) Title` or an issues URL.
        ({ id, title, reason, inspectionPr } = legacyTask(cell, repo));
        deps = [...col('Deps').matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
      }
      const unreadable = h.strict && c.length !== h.names.length ? `${c.length} cells where the header has ${h.names.length}`
        : !id || !deps ? reason ?? `unreadable ${id ? 'deps' : 'task'} cell` : null;
      if (unreadable) {
        // Keep the previous row, extra cells included, so a typo is never read as a deletion.
        problems.push({ row: n, reason: unreadable });
        const was = previous?.rows.find((r) => (id ? rowKey(r) === rowKey(id) : r.n === n));
        if (was) ledger.rows.push(structuredClone(was));
        else if (!v2 || retained) {
          const kept = ledger.preserved ??= [];
          const { labelHolds } = readNote(inspected.get(n)?.slice(unreadable.length + 2) ?? '');
          kept.push({ ...(inspectionPr && { inspectionPr }), ...(labelHolds && { labelHolds }), at: ledger.rows.length + kept.length, n, line, reason: unreadable });
        }
        continue;
      }
      const emoji = bare(col('Status'));
      const progress = /^([🔄👤🔀])\s*⏸$/u.exec(emoji);
      let held = !!progress;
      let status = byEmoji.get(progress?.[1] ?? emoji);
      if (!status) {
        problems.push({ row: n, reason: `unknown status ${emoji}` });
        const was = previous?.rows.find((r) => rowKey(r) === rowKey(id));
        status = was?.status ?? null;
        held = was?.held === true;
      }
      const prText = col('PR · head');
      let prRef = readPr(prText, id.repo ?? repo);
      const reviewProgress = prRef?.pr && prText.match(/ · (round \d+\/(?:\d+|\?) · max reopens (?:\d+|unknown))$/)?.[1];
      if (!prRef) {
        problems.push({ row: n, reason: `unreadable PR cell: ${prText}` });
        prRef = previous?.rows.find((r) => rowKey(r) === rowKey(id));
      }
      const { pr = null, head = null } = prRef ?? {};
      const batchCell = col('Batch');
      const priorityToken = /\bP(\d)\b/g;
      const priority = priorityToken.exec(batchCell); // shown from the issue's label; the loop sets it again every tick
      const layer = /\d+/.exec(batchCell.replace(priorityToken, ' '));
      ledger.rows.push({
        n, ...id, title, deps, ...(held && { held: true }),
        ...(layer && { batch: Number(layer[0]) }), status, pr, head, ...(reviewProgress && { reviewProgress }),
        session: dash(col('Session')) || null, ...readNote(dash(h.strict ? col('Next') : c.slice(h.at.Next).join(' | '))), ...(priority && { priority: Number(priority[1]) }),
        ...(h.extras.length && { extra: Object.fromEntries(h.extras.map((x) => [x, col(x)])), raw: Object.fromEntries(h.extras.map((x) => [x, raw[h.at[x]]])) }),
      });
    }
  }
  if (logOrder === 'legacy') {
    const times = ledger.log.map((e) => e.time.replace('T', ' ').replace(/(?: UTC|Z)$/, ''));
    const ascending = times.every((t, i) => !i || t >= times[i - 1]);
    const descending = times.every((t, i) => !i || t <= times[i - 1]);
    const comparable = times.every((t) => /^(?:\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(t) && t.indexOf(' ') === times[0].indexOf(' '));
    if (!comparable || (!ascending && !descending)) {
      return { ledger, problems, logProblem: 'ambiguous Log order: arrange the entries by timestamp and retry the import' };
    }
    if (descending && !ascending) ledger.log.reverse();
    ledger.imported = ledger.log.length;
  } else if (logOrder === 'marked') ledger.log.reverse(); // #100 D6: the parsed log is oldest first, whatever the page's order
  if (!h) return { ledger, problems, refused: 'is missing' }; // no task table at all: never read as every row deleted
  return { ledger, problems };
}

/** D1: a `v=1` ledger as `v=2`, every row and Deps entry in the source's repository; `repos` is the legend, source first. */
export function upgradeLedger(ledger, repos) {
  if (ledger.version === 2) return { ...ledger, repos };
  const source = repos.find((r) => r.source).repo;
  return { ...ledger, version: 2, repos, rows: ledger.rows.map(({ n, ...r }) => ({ n, repo: source, ...r, deps: r.deps.map((d) => `${source}#${d}`) })) };
}

// Preserved lines live outside the scheduler's rows. Put them back at their table positions for display.
export function tableRows(ledger) {
  if (!ledger.preserved?.length) return ledger.rows;
  const rows = [...ledger.rows];
  for (const r of ledger.preserved) rows.splice(r.at, 0, r);
  return rows.map((r, i) => r.line ? r : { ...r, n: i + 1 });
}

const routingLine = h => `<!-- dev-batch:routing locator=${publicLocator(h.coordinator) ?? '-'} preferred-account=${publicName(h.alias) ?? '-'} -->`;

// A join already edits the decision receipt on GitHub. Include the new identity in that
// edit and in local ledger copies, preserving rows and any owner edits awaiting the loop.
export function coordinatorHeader(region, route, summary, addRefine = false) {
  const eol = region.includes('\r\n') ? '\r\n' : '\n';
  const lines = region.split(/\r?\n/); // #202 F019: whatever each line's ending, written back with the region's one ending, as a tick does
  const active = lines.findIndex(l => l.startsWith('Active coordinator:'));
  const legacy = lines.findIndex(l => l.startsWith('Coordinator:'));
  if (active >= 0) {
    const { summaryLines = [] } = parseLedger(region, { headerOnly: true }); // exclude folded owner notes and everything below the header
    lines[active] = summary[0];
    for (const i of summaryLines) if (lines[i].startsWith('- Claude usage cap ')) lines[i] = summary.at(-1);
    const refine = lines.findIndex(l => l.startsWith('- Refine:'));
    if (refine >= 0) lines[refine] = summary[1];
    else if (addRefine) lines.splice(active + 1, 0, summary[1]); // #202 F035: only an explicit --refine-owner
  } else if (legacy >= 0) {
    const batch = lines[legacy].replace(/^Coordinator: .*? · (?:\s*metered\s*· )?[^·]+ · /, 'Batch: '); // #202 F020: metered as parseLedger trims it
    lines.splice(legacy, 1, summary[0], '', ...summary.slice(1), '', batch);
  }
  const routing = lines.findIndex(l => l.startsWith('<!-- dev-batch:routing '));
  if (routing >= 0) lines[routing] = routingLine(route);
  else lines.splice(lines.findIndex(l => l.startsWith('Roll call:')) + 1, 0, routingLine(route));
  return lines.join(eol);
}

export function renderLedger(ledger, { eol = '\n' } = {}) {
  const { header: h, rows } = ledger;
  const table = tableRows(ledger);
  const v2 = ledger.version === 2;
  const source = v2 ? ledger.repos.find((x) => x.source)?.repo : null;
  const columns = ledger.columns ?? FIXED; // D12: the owner's extra columns in their place; a row without a cell shows `—`
  const fixed = (r) => ({ '#': r.n, Task: `${v2 ? rowKey(r) : `#${r.issue}`} ${escapeCell(r.title)}`, Deps: r.deps.map((d) => (v2 ? d : `#${d}`)).join(', ') || '—',
    Batch: `${Number.isFinite(r.batch) ? `B${r.batch}` : '—'}${r.priority == null ? '' : ` · P${r.priority}`}`,
    Status: r.held && ['reviewing', 'owner', 'merging'].includes(r.status) ? `${STATUS[r.status]} ⏸️` : STATUS[r.status],
    'PR · head': escapeCell(prCell(r, source)),
    Session: r.session ?? '—', Next: escapeCell([holdNote(r), r.next].filter(Boolean).join(' · ')) || '—' });
  // An extra cell keeps the bytes it was read with (D12), unless its value has changed since.
  const extra = (r, x) => { const v = r.extra?.[x] ?? '—'; const raw = r.raw?.[x]; return raw != null && cellText(raw) === v ? raw : ` ${escapeCell(v)} `; };
  const row = (r) => { const f = fixed(r); return `|${columns.map((x) => (Object.hasOwn(f, x) ? ` ${f[x]} ` : extra(r, x))).join('|')}|`; };
  const counts = ROLL_ORDER.map((s) => [s, rows.filter((r) => r.status === s).length]).filter(([, n]) => n);
  const roll = [`${table.length} tasks`, ...counts.map(([s, n]) => `${STATUS[s]} ${n}`), `❗ ${h.waiting} events waiting`].join(' · ');
  const logRow = (e) => `| ${e.time} | ${escapeCell(e.event)} |`;
  const overflow = Math.max(0, ledger.log.length - LOG_KEEP);
  const earlier = [...ledger.log.slice(0, Math.min(overflow, ledger.imported ?? 0)).reverse(), ...(ledger.earlierLog ?? [])];
  const accountOrder = h.accountOrder === 'pool' ? ' · account order pool' : '';
  const batch = `${LOOP[h.loop]} ${h.loop} · cap ${h.cap} workers · ${h.mergeClause ?? `merge ${h.merge}`}${accountOrder}${h.changed ? ` · changed ${h.changed}` : ''}`;
  const out = [
    v2 ? OPEN2 : OPEN, '### Batch ledger', '',
    ...(ledger.summary ? [ledger.summary[0], '', ...ledger.summary.slice(1), '', `Batch: ${batch}`]
      : [`Coordinator: ${h.alias}${h.metered ? ' · metered' : ''} · \`${h.coordinator}\` · ${batch}`]),
    ...(ledger.decisions ? [ledger.decisions] : []),
    ...(ledger.authorization == null ? [] : [ledger.authorization]),
    `Roll call: ${roll}`, ...(v2 ? [`Repositories: ${ledger.repos.map((r) => `${r.abbr} ${r.repo}${r.source ? ' (source)' : ''}`).join(' · ')}`] : []),
    ...(ledger.summary ? [routingLine(h)] : []), '', LEGEND, '',
    `| ${columns.map(escapeCell).join(' | ')} |`, `|${columns.map(() => '---').join('|')}|`,
    ...table.map((r) => r.line ?? row(r)),
    ...(ledger.preserved?.length ? ['', ...ledger.preserved.map((r) => `- Inspect row ${r.n}: ${[r.reason, holdNote(r)].filter(Boolean).join('. ')}.`)] : []),
    '', `<details>${LOG_MARK}`, '', '| Time (UTC) | Event |', '|---|---|',
    ...ledger.log.slice(-LOG_KEEP).reverse().map(logRow), // #100: the newest 30, newest first
    '', '</details>',
    ...(earlier.length ? ['', `<details>${EARLIER_LOG}`, '', '| Time (UTC) | Event |', '|---|---|', ...earlier.map(logRow), '', '</details>'] : []),
    CLOSE,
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
    if (isHeld(r) && !isHeld(was)) edits.push({ type: 'hold', ...id(r) });
    else if (r.status === 'queued' && isHeld(was)) edits.push({ type: 'release', ...id(r) });
    else if (r.status === 'queued' && (was.status === 'owner' || was.status === 'blocked')) edits.push({ type: 'answered', ...id(r) });
  }
  return edits;
}
