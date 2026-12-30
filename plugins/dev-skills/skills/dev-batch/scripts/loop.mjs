import { automaticHandover } from './handover.mjs';
import { read, readJson, recordRoute, writeAtomic, writeJson, saveCoordinator } from './state.mjs';
import { savedSettings, stageAccounts, reviewEnvironment, stageCompaction, stageModels } from './config.mjs';
import { activeCooling, coolUntil } from '../../../scripts/codex-profiles.mjs';
// The batch loop (spec §7, §9–§13, §16). `tick` reads the source and GitHub's facts and every account's sessions,
// advances each row, stops and launches sessions, writes events and metrics, and splices the ledger back. `run`
// repeats it under the lease; `reconcile` prepares a takeover. Every decision lives in the pure modules.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { advance, awaitingLaunch, awaitingReviewer, checkpoint, deferLaunch, dependenciesMet, dispatchOrder, mergeCompletesRow, questionStart, recoverInputRow, refineBaseline, refinements, stageReached, STALL_MS, verdictKey, WAITING } from './advance.mjs';
import { chooseAccount, hasListedWorker, isMetered, readSnapshot, saturatedUntil, workerCooling } from './accounts.mjs';
import { deriveAbbr } from './config.mjs';
import { digest, marker, readReceipts, recheckName } from './decisions.mjs';
import { editKey, hasInterview, questionKey } from './interviews.mjs';
import { appendEvent, judgments as readJudgments, pendingCount, pidAlive, queueJudgment, releaseLease, takeLease, tryLeaseLock, waitForLock } from './events.mjs';
import { GithubUnavailable, fetchFacts, fetchFactsByRepo, issueFacts, launchHolds, readSource, sourceUrl, writeSource } from './facts.mjs';
import { findRegion, isHeld, ownerEdits, parseLedger, renderLedger, reviewProgressText, spliceLedger, upgradeLedger } from './ledger.mjs';
import { batchSummary, costAlerts, sessionRecord, summarizeTranscript } from './metrics.mjs';
import { generatedLocator, publicAccount, publicLocator, stageSummary } from './summary.mjs';
import { attemptName, nextFreeName, sessionName } from '../../../scripts/session.mjs';
import { appendedScope, coveredRepos, grantsMerge, reviewRun, stagePrompt } from './prompts.mjs';
import { reviewItemKey } from '../../../scripts/review-items.mjs';
import * as sessions from './sessions.mjs';
import * as codex from './codex.mjs';

const TICK_MS = 300_000; // §8: the loop interval
const CHECK_MS = 15_000; // §8: the check for setting changes and sessions that left `working`
const HOUR = 3_600_000;
const GRACE_MS = 120_000; // a session `claude agents` does not list yet is still registering for this long after its launch
const STATUS_OF = { refine: 'refining', implement: 'implementing', review: 'reviewing', merge: 'merging' };
const STAGE_OF = Object.fromEntries(Object.entries(STATUS_OF).map(([stage, status]) => [status, stage]));
export const askingStage = (row, receipt, records) => receipt?.stage ?? records.findLast(r => r.name === row.session)?.stage
  ?? STAGE_OF[row.status] ?? (!row.session && !row.pr ? 'refine' : null);
const PIPELINE = ['refining', 'implementing', 'reviewing', 'merging', 'merged'];
// A limited worker holds its cap slot until the loop stops it (§12).
export const RUNNING = new Set(['working', 'blocked', 'unknown', 'limited']);
const LIVE = RUNNING; // may still merge
// #58: the named slots a row's stage needs: configured, labelled `slot:<name>` on its issue, and its stage in the list.
export const slotsNeeded = (settings, labels, stage) => (Array.isArray(settings.slots) ? settings.slots : [])
  .filter((x) => x.stages.includes(stage) && labels.some((l) => l.toLowerCase() === `slot:${x.name}`)).map((x) => x.name);
// A session holds the slots recorded at its launch or adoption while it holds a cap slot, whatever its labels say since;
// `slots: null` (adopted at takeover, labels not yet read) holds them all. `except`: records the launch replaces. → { name, count, holders } of the first full one, or null.
export function fullSlot(settings, records, need, except = []) {
  for (const name of need) {
    const { count } = settings.slots.find((x) => x.name === name);
    const holders = records.filter((r) => RUNNING.has(r.state) && (r.slots === null || r.slots?.includes(name)) && !except.includes(r)).map((r) => r.name);
    if (holders.length >= count) return { name, count, holders };
  }
  return null;
}
// Adoption starts the stall clock. The listing dates work done before adoption, in epoch milliseconds.
const listedStart = agent => {
  const at = new Date(agent?.startedAt || NaN);
  return Number.isNaN(+at) ? {} : { listedStart: at.toISOString() };
};
// Use the same work intervals as issueFacts uses to distinguish replies from worker comments.
const workingAt = (rec, at) => at >= Date.parse(questionStart(rec)) && (!rec.endedAt || at <= Date.parse(rec.endedAt))
  && (!rec.idleAt || at <= Date.parse(rec.idleAt) || rec.workSpans?.some(([from, to]) => from <= at && at <= to));
const ENDED = new Set(['stopped', 'failed']);
const IDLE = new Set(['done', 'blocked', 'limited']); // stoppable; never working or unknown
const FINISHED = new Set(['merged', 'removed']);

// The recorded merge worker that the row's own stage watches in this tick: it follows the worker, waits for its
// input or shows its question.
function watchedMerge({ row, next: { status, next, session }, facts }, merges, recordedAtStart) {
  if (isHeld(row)) return;
  const latest = merges.at(-1);
  // A deferred launch keeps the row merging, even when advance has moved back to review and watches no merge.
  if (status === 'merging' && latest && (latest.state === 'working' || !recordedAtStart.has(latest.name))) return latest.name;
  if (status === 'blocked') return merges.find(({ name }) => next === `${name} needs input` || next.endsWith(`(${name})`))?.name;
  if (facts.ownerQuestion && next.endsWith(`(${facts.ownerQuestion.url})`)) return session;
}

// #56, D4, D5: a repository's checkout and session-name abbreviation; the source's are the batch's own `cwd` and `abbr`.
export const checkoutOf = (s, repo) => (repo === s.repo ? s.cwd : s.repos?.[repo]?.cwd);
export const abbrOf = (s, repo) => (repo === s.repo ? s.abbr ?? deriveAbbr(s.repo.split('/')[1]) : s.repos?.[repo]?.abbr);

const iso = (ms) => new Date(ms).toISOString();
const registrationEnd = rec => Date.parse(rec.startedAt) + GRACE_MS;
const registering = (rec, now) => now < registrationEnd(rec);
const readLines = (path) => (read(path) ?? '').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
// Older batches kept the worker account preference and session= locator in their Coordinator line.
// Neither field identifies the invoking agent. Keep them locally when upgrading the header.
export const coordinatorOf = (dir, { alias, coordinator, metered = false }) =>
  readJson(join(dir, 'coordinator.json'), { alias, coordinator, metered, fromLedger: true });
export { saveCoordinator };
// Old handover receipts may hold a masked label. Recover the generated locator only from its local route.
export function coordinatorDisplay(dir, s) {
  const route = readJson(join(dir, 'coordinator.json'), {});
  const display = readJson(join(dir, 'coordinator-display.json')) ?? route;
  const maskedHandover = display.handedOver && display.identity?.label === 'unknown';
  if (maskedHandover && !route.fromLedger && route.alias && publicAccount(display.identity, s.accounts) === route.alias) {
    display.identity.locator = generatedLocator(route.coordinator, s.src);
  }
  return display;
}

// ---- The repository merge lock (R9): one merge at a time across every batch of the repository ----
// #56: a `v=2` batch takes each row's lock in that row's repository's state directory (`repo`, omitted for the batch's own
// repository), shared with every batch of that repository; a holder from a batch of another repository names its `home`.

const stateRoot = (dir) => dirname(dirname(dirname(dir)));
const homeOf = (dir) => `${basename(dirname(dirname(dir)))}/${basename(dirname(dir))}`;
export const lockFile = (dir, repo) => join(repo ? join(stateRoot(dir), ...repo.split('/')) : dirname(dir), 'merge.lock');
// shortcut: an unreadable lock (a crash inside the exclusive create) counts as held; delete the file by hand if a batch waits on it.
const readLock = (dir, repo) => (existsSync(lockFile(dir, repo)) ? readJson(lockFile(dir, repo), {}) : null);
// Each write stamps a new `id`, so a holder judged from an earlier read never matches a lock written since.
const newLock = (dir, issue, now, repo) => ({ key: basename(dir), ...(repo && { home: homeOf(dir) }), issue, at: iso(now), id: randomUUID() });
const sameLock = (a, b) => !!a && !!b && ['key', 'home', 'issue', 'at', 'id'].every((k) => a[k] === b[k]);
// Written by this batch, for any of its rows of the lock's repository.
const ownLock = (dir, held, repo) => held.key === basename(dir) && held.home === (repo ? homeOf(dir) : undefined);
export function rememberFailedMerge(dir, st, { issue, repo, pr, name, account, startedAt }) {
  (st.failedMerges ??= []).push({ issue, repo, pr, name, account, startedAt });
  writeJson(join(dir, 'loop.json'), st);
}
// Only blocked and stalled workers reserve their names. An unreadable account can still recover.
// A judgment of the row's own stage names no session.
export const reportedMergeNames = judgments =>
  new Set(judgments.filter(e => ['session-blocked', 'stall'].includes(e?.type)).map(e => e.session));
export const running = x => x.state === 'working' || x.state === 'blocked';
export function mergeInCheckout(s, repo, v2, pr) {
  const name = new RegExp(`${v2 ? `^${abbrOf(s, repo)}` : ''}-pr${pr ?? '\\d+'}m\\d*$`);
  return x => name.test(x.name) && sessions.inCheckout(checkoutOf(s, repo), x);
}
// A readable account can confirm an end immediately. An absent name may still be registering.
export function failedMergeWait(merge, list, checkout, now) {
  const listed = list.filter(x => x.name === merge.name && sessions.inCheckout(checkout, x));
  if (listed.some(running)) return { running: true };
  if (!listed.length && registering(merge, now)) return { retryAt: iso(registrationEnd(merge)) };
  return null;
}
function createLock(dir, lock, repo) {
  mkdirSync(dirname(lockFile(dir, repo)), { recursive: true });
  try {
    writeFileSync(lockFile(dir, repo), JSON.stringify(lock), { flag: 'wx' });
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
}
const acquireLock = (dir, issue, now, repo) => createLock(dir, newLock(dir, issue, now, repo), repo);
// Every change to an existing lock (a claim, a release, a reclaim) runs under merge.lock.guard, one at a time across
// batches, and re-reads the lock inside it; only the exclusive create needs no guard. → fn's result, or null while busy.
// shortcut: a crash inside it leaves merge.lock.guard and every merge waits; delete it by hand, as for an unreadable lock.
function guarded(dir, repo, fn) {
  const guard = `${lockFile(dir, repo)}.guard`;
  mkdirSync(dirname(guard), { recursive: true });
  try { writeFileSync(guard, '', { flag: 'wx' }); } catch (e) { if (e.code === 'EEXIST') return null; throw e; }
  try { return fn(); } finally { rmSync(guard, { force: true }); }
}
// Change only the exact lock we checked. A handoff must never show another batch a free lock.
function replaceLock(dir, holder, repo, next) {
  return guarded(dir, repo, () => {
    if (!sameLock(readLock(dir, repo), holder)) return false;
    if (next) writeAtomic(lockFile(dir, repo), JSON.stringify(next));
    else rmSync(lockFile(dir, repo), { force: true });
    return true;
  }) ?? false;
}
// A launch can renew its own claim or take over the exact lock of an expired launch from this batch.
// A new issue gets a fresh claim. Return null when another claim or the guard prevents the launch.
export function claimLock(dir, issue, now, repo, expiredLock, pendingStop = false) {
  return guarded(dir, repo, () => {
    const held = readLock(dir, repo);
    if (held && !(ownLock(dir, held, repo) && (held.issue === issue || sameLock(held, expiredLock)))) return null;
    const lock = newLock(dir, issue, now, repo);
    const claim = { lock, previous: held, fresh: !held || held.issue !== issue };
    if (held && pendingStop) return { ...claim, deferred: true };
    if (held) writeAtomic(lockFile(dir, repo), JSON.stringify(lock));
    else if (!createLock(dir, lock, repo)) return null;
    return claim;
  });
}
// After the stops, renew only the lock we checked. A certain non-start restores the same row's clock.
export const renewLock = (dir, claim, repo) => !claim.deferred || replaceLock(dir, claim.previous, repo, claim.lock);
export const undoClaim = (dir, claim, repo) => replaceLock(dir, claim.lock, repo, claim.fresh ? null : { ...claim.previous, id: randomUUID() });
// Another batch's lock is free once that batch's loop is gone (no lease, or its pid is gone on this host) and every
// recorded or remembered merge of the lock's issue has ended according to that batch's own accounts.
// Unreadable state, a session they cannot show, or one still registering keeps it.
function otherLockFree(dir, holder, ctx, repo) {
  const lockRepo = repo ?? homeOf(dir);
  const home = holder.home ?? lockRepo;
  const other = join(stateRoot(dir), ...home.split('/'), holder.key);
  const lease = readJson(join(other, 'lease.json'), null);
  if (lease && !(lease.host === ctx.host && !pidAlive(lease.pid))) return false;
  const accounts = readJson(join(other, 'settings.json'), {}).accounts ?? [];
  const records = existsSync(join(other, 'sessions.json')) ? readJson(join(other, 'sessions.json'), null) : [];
  const state = existsSync(join(other, 'loop.json')) ? readJson(join(other, 'loop.json')) : {};
  if (!Array.isArray(records) || !state || !Array.isArray(state.failedMerges ?? [])) return false;
  for (const merge of state.failedMerges ?? []) records.push({ ...merge, stage: 'merge' });
  return records.every((r) => {
    if ((r.repo ?? home) !== lockRepo || r.issue !== holder.issue || r.stage !== 'merge' || ENDED.has(r.state)) return true;
    const acc = accounts.find((a) => a.alias === r.account);
    const list = acc && sessions.listAgents({ configDir: acc.dir, run: ctx.claude });
    if (!Array.isArray(list)) return false;
    const listed = list.filter((x) => (r.id ? x.id === r.id : x.name === r.name)); // by name: any one running keeps it
    return listed.length ? !listed.some(running) : !registering(r, ctx.now);
  });
}

// §7: the owner edits that count, applied to the rows the loop decided last; anything else in the region is the loop's.
// `id` (#56) keys rows and edits by repository and issue in a `v=2` batch: { keyOf, tag, ref } of the tick.
function applyOwnerEdits(baseRows, edits, current, ev, { keyOf, tag, ref }) {
  const rows = baseRows.map((r) => ({ ...r }));
  const byKey = new Map(rows.map((r) => [keyOf(r), r]));
  for (const e of edits) {
    const r = e.issue === undefined ? undefined : byKey.get(keyOf(e));
    if (e.issue !== undefined && !r) continue;
    if (e.type === 'deps') r.deps = e.value;
    else if (e.type === 'batch') r.batch = e.value;
    else if (e.type === 'hold' || e.type === 'deleted') {
      r.status = e.type === 'hold' ? 'hold' : 'removed';
      delete r.held;
    } else if (e.type === 'answered' || e.type === 'release') {
      if (e.type === 'answered') r.resetFrom = r.next;
      if (e.type === 'release' && r.next.startsWith('[decision on ')) Object.assign(r, { status: 'owner', released: true });
      else Object.assign(r, { status: 'queued', next: '', queuedByOwner: true });
      delete r.held;
    }
    ev({ type: 'owner-edit', ...(e.issue !== undefined && tag(e)), detail: `${e.type}${e.issue ? ` ${ref(e)}` : ''}${e.value === undefined ? '' : ` ${JSON.stringify(e.value)}`}` });
    if (e.type === 'answered') ev({ type: 'owner-reply', ...tag(e), detail: `${ref(e)}: the owner set the row back to queued`, judgment: true }, `${ref(e)}: the owner answered`);
  }
  // The owner's row order; a deleted row keeps its place, now removed.
  const pos = new Map(current.rows.map((r, i) => [keyOf(r), i]));
  const kept = rows.filter((r) => pos.has(keyOf(r))).sort((a, b) => pos.get(keyOf(a)) - pos.get(keyOf(b)));
  let k = 0;
  return rows.map((r) => (pos.has(keyOf(r)) ? kept[k++] : r)).map((r, i) => ({ ...r, n: i + 1, status: r.status ?? 'hold' }));
}

// If C1 selects a different PR, keep polling the old ledger PR until its own hold clears.
function recordHolds(next, row, holds, repo) {
  next.labelHolds = holds;
  if (next.pr !== row.pr && holds.includes(`PR ${repo}#${row.pr}`)) Object.assign(next, { pr: row.pr, head: row.head });
}

// A resume or a retried tick can reach the same native session again. Keep unrelated journal lines verbatim.
function writeClaudeRecord(file, record, hasTranscript) {
  const rows = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
  const index = rows.findLastIndex(line => {
    try { return JSON.parse(line)?.sessionId === record.sessionId; } catch { return false; }
  });
  const entry = JSON.stringify(record);
  if (index === -1) {
    appendFileSync(file, `${rows.at(-1) ? '\n' : ''}${entry}\n`);
  } else if (hasTranscript) {
    rows[index] = entry;
    writeAtomic(file, rows.join('\n'));
  }
}

// §16: one metrics.jsonl line per session, read from its transcript and its subagents' when it stops or ends.
function writeMetrics(dir, rec, account, outcome, row, pr) {
  if (rec.metrics) return;
  const atResult = rec.stage === 'review' && row.next === `review ended ${pr?.reviewEnded}`;
  if ((atResult && (!rec.announcedReview || rec.reviewStop)) || pr?.reviewJudgments.includes(rec.name)) outcome = 'judgment';
  const path = account && rec.sessionId ? sessions.transcriptPath(account.dir, rec.sessionId) : null;
  const lines = (file) => readFileSync(file, 'utf8').split('\n');
  const subs = path && join(path.slice(0, -'.jsonl'.length), 'subagents');
  const subagents = subs && existsSync(subs) ? readdirSync(subs).filter((n) => n.endsWith('.jsonl')).map((n) => lines(join(subs, n))) : [];
  const record = sessionRecord({ session: { ...rec, id: rec.sessionId }, row, outcome, summary: summarizeTranscript(path ? lines(path) : [], subagents),
    settings: { effort: rec.effort ?? null, autocompact: rec.autocompact ?? null } }); // as launched; null when the loop did not launch it
  const journal = join(dir, 'metrics.jsonl');
  if (rec.transport !== 'codex' && rec.sessionId) writeClaudeRecord(journal, record, !!path);
  else appendFileSync(journal, `${JSON.stringify(record)}\n`);
  rec.metrics = true;
}
// A session that ended by itself: its stage finished, its row was removed, it ended in a judgment, or it is retried.
const outcomeOf = (rec, status) => (status === 'removed' ? 'removed'
  : PIPELINE.indexOf(status) > PIPELINE.indexOf(STATUS_OF[rec.stage]) ? 'fact reached'
    : status === 'blocked' || status === 'owner' ? 'judgment' : 'retried');

/**
 * One pass (§10). ctx = { dir, settings, gh, claude, now, host, pid }: `settings` is the batch's settings.json
 * (resolved §8 values plus repo, src, login, abbr and the recorded authorization line), `gh(args)` and
 * `claude(cmd, args, { env })` are the adapters, `now` is epoch ms. Expected failures become events, never throws.
 * → { wrote, launched, stopped, events, complete, githubDown? }: `githubDown` when a GitHub call aborted the tick.
 */
export function tick(ctx) {
  const { dir, gh, now } = ctx;
  const s = savedSettings(ctx.settings);
  const key = basename(dir);
  const at = (name) => join(dir, name);
  const st = { githubFailures: 0, launchFailures: 0, cooling: {}, login: {}, unreadable: [], unreadableRows: [], atCap: false, reviewAtCap: false, regionProblem: null, ...readJson(at('loop.json'), {}) };
  st.codexCooling = activeCooling(st.codexCooling ?? {}, now);
  const reader = ctx.readCodexUsage ?? codex.usageReader(dir, now);
  let reading;
  const usage = checkout => st.codexUsage = reading ??= reader(checkout);
  const out = { wrote: false, launched: [], stopped: [], events: [], complete: false };
  const queued = [];
  const logLines = [];
  // Events are collected and written together in step 8; `line` also goes to the ledger's Log.
  const ev = (event, line) => { if (event) queued.push(event); if (line) logLines.push(line); };
  const flush = () => { for (const { judgment, ...e } of queued.splice(0)) out.events.push(judgment ? queueJudgment(dir, e, now) : appendEvent(dir, e, now)); };
  let pickupError;
  const finish = () => {
    flush(); writeJson(at('loop.json'), st);
    if (pickupError) throw pickupError;
    return out;
  };
  // Review Focus 5: one event per failed tick, the third in a row a judgment; nothing decided this tick is kept.
  const githubDown = (error) => {
    queued.length = 0;
    out.githubDown = true;
    st.githubFailures++;
    ev({ type: 'github-unavailable', detail: `${error.message} (${st.githubFailures} in a row)`, judgment: st.githubFailures === 3 });
    return finish();
  };
  const guard = (fn) => { try { return { value: fn() }; } catch (e) { if (e instanceof GithubUnavailable) return { down: githubDown(e) }; throw e; } };

  // 1. The source and its ledger region; GitHub comes first, so a failure aborts before any launch or write.
  const source = guard(() => readSource({ repo: s.repo, src: s.src, gh }));
  if (source.down) return source.down;
  const { body, editedAt } = source.value;
  const found = findRegion(body);
  const lastText = read(at('ledger.last.md'));
  const lastRaw = lastText && parseLedger(lastText, { repo: s.repo }).ledger;
  const parsed = found && !found.error ? parseLedger(body.slice(found.start, found.end), { repo: s.repo, previous: lastRaw }) : null;
  // D12: a refused task table header hides the owner's edits (a ⏸️ hold, say), so it stops the tick as a broken region does.
  const problem = !found ? 'missing' : found.error ?? parsed.logProblem ?? (parsed.refused && `refused: the task table header ${parsed.refused}`);
  if (problem) {
    if (st.regionProblem !== problem) ev({ type: 'ledger-region', detail: `the ledger region is ${problem}: nothing launches and nothing is written until it is restored`, judgment: true });
    Object.assign(st, { regionProblem: problem, githubFailures: 0 });
    return finish();
  }
  st.regionProblem = null;
  // ledger.next.md holds rows decided but not yet written, so a failed write is never decided (and raised) twice.
  const nextText = read(at('ledger.next.md'));
  const next = nextText && parseLedger(nextText, { repo: s.repo }).ledger;
  // D1: once `add` turned the decided rows `v=2`, the regions written before and read from GitHub are read as `v=2` too.
  const lift = (l) => (l && next?.version === 2 ? upgradeLedger(l, next.repos) : l);
  const last = lift(lastRaw);
  const current = lift(parsed.ledger);
  const base = next || last || current;
  let coordinator = coordinatorOf(dir, base.header);
  const bound = coordinatorDisplay(dir, s).identity?.accountDir; // #202 D4: the preference follows it through pool changes
  if (bound) coordinator = { ...coordinator, alias: s.accounts.find((a) => resolve(a.dir) === bound)?.alias ?? null };
  // ledger.seen.md is the region those rows were decided from: diffing against it applies each owner edit once.
  const seenText = nextText && read(at('ledger.seen.md'));
  const seen = seenText ? lift(parseLedger(seenText, { repo: s.repo, previous: lastRaw }).ledger) : last || current;
  // #206: a problem is its row and reason; it is logged when it first appears and again only after it cleared.
  const details = (problems) => [...new Set(problems.map((p) => `row ${p.row}: ${p.reason}`))];
  const rowProblems = details(parsed.problems);
  for (const detail of rowProblems) if (!st.unreadableRows.includes(detail)) ev({ type: 'ledger-unreadable-row', detail });
  // #206 D2: right after each read or write of the region that changes the set, only the set goes into the saved loop.json; a missing one starts empty, one that cannot be read or holds no object is kept.
  const report = (rows) => { if (JSON.stringify(rows) === JSON.stringify(st.unreadableRows)) return; let saved = null; try { saved = JSON.parse(readFileSync(at('loop.json'), 'utf8')); } catch (e) { if (e.code === 'ENOENT') saved = {}; } if (saved && typeof saved === 'object' && !Array.isArray(saved)) writeJson(at('loop.json'), { ...saved, unreadableRows: rows }); st.unreadableRows = rows; };
  const keepShown = (region) => { const p = parseLedger(region, { repo: s.repo, previous: lastRaw }); const shown = details(p.problems); if (!p.refused && !p.logProblem) report(st.unreadableRows.filter((d) => shown.includes(d))); }; // a refused header or ambiguous Log hides the rows

  // #56: a `v=2` batch keys rows, records, events and locks by repository and issue; a record or event that names no
  // repository is the source's (D9). A `v=1` batch keys them by issue number and writes the base's fields only.
  const v2 = base.version === 2;
  const repoOf = (x) => x.repo ?? s.repo;
  const qualified = (x) => `${repoOf(x)}#${x.issue}`;
  const keyOf = (x) => (v2 ? qualified(x) : x.issue);
  const tag = (x) => ({ task: x.issue, ...(v2 && { repo: repoOf(x) }) }); // a row's fields in an event
  const ref = (x) => (v2 ? `${repoOf(x)}#${x.issue}` : `#${x.issue}`); // a row in a detail or Log line
  const home = (repo) => checkoutOf(s, repo);
  const inRepo = (repo, x) => sessions.inCheckout(home(repo), x); // binding by name needs the row's checkout (C29, AC1.g)
  const lockRepo = (repo) => (repo === s.repo ? undefined : repo);

  // 2. Owner edits, and the authorization line as recorded at init or config (§11).
  const repairs = current.rows.filter((r) => seen.preserved?.some((p) => p.n === r.n) && !base.rows.some((b) => keyOf(b) === keyOf(r)));
  const rows = applyOwnerEdits([...base.rows, ...repairs], ownerEdits(seen, current), current, ev, { keyOf, tag, ref });
  const lineOk = !!s.authorization && current.authorization?.trim() === s.authorization.trim();
  const covered = coveredRepos(s.authorization, v2 ? base.repos.map((r) => r.repo) : [s.repo], s.repo); // D7
  const authorizedFor = (row) => lineOk && covered.has(repoOf(row));
  const decide = grantsMerge(s.authorization) ? s : { ...s, merge: 'off' }; // I1: merge=auto only under the line's merge clause

  // 3. Facts of every active row, one query (D6: an error anywhere aborts the tick for every repository).
  const records = codex.records(dir);
  const active = rows.filter((r) => {
    if (r.status !== 'merged') return !FINISHED.has(r.status);
    const impl = records.findLast((x) => keyOf(x) === keyOf(r) && x.stage === 'implement');
    return (impl?.managedThread && !impl.archived && !impl.archiveBlocked && !impl.stopRequested && (!impl.endedAt || impl.exitCode === 0))
      || records.some((x) => keyOf(x) === keyOf(r) && x.archivePending);
  });
  const groups = [...new Set(active.map(repoOf))].map((repo) => {
    const local = active.filter((r) => repoOf(r) === repo);
    return { repo, issues: local.map((r) => r.issue), prs: local.flatMap((r) => r.pr == null ? [] : [r.pr]) };
  });
  const fetched = guard(() => (!groups.length ? null : v2 ? fetchFactsByRepo({ groups, gh }) : fetchFacts({ ...groups[0], gh })));
  if (fetched.down) return fetched.down;
  const rawOf = (repo) => (v2 ? fetched.value[repo] : fetched.value);

  // Inspection-only PRs may no longer resolve. Keep the imported line and its last observed hold in that case.
  const imported = JSON.stringify(current.preserved) === JSON.stringify(seen.preserved) ? base.preserved : current.preserved;
  const preserved = imported?.map((row) => {
    if (!row.inspectionPr) return row;
    try {
      const raw = fetchFacts({ repo: s.repo, issues: [], prs: [row.inspectionPr], gh });
      const pr = raw.repository[`pr_${row.inspectionPr}`];
      return { ...row, labelHolds: pr.labels.nodes.some((l) => l.name === 'hold') ? [`PR ${s.repo}#${pr.number}`] : undefined };
    } catch (error) {
      if (error instanceof GithubUnavailable) return row;
      throw error;
    }
  });

  // 4. Sessions of every account. Review Focus 3: an unreadable account's sessions are unknown, never relaunched.
  const account = new Map(s.accounts.map((a) => [a.alias, a]));
  const cli = (alias) => ({ configDir: account.get(alias).dir, run: ctx.claude });
  const agents = Object.fromEntries(s.accounts.map((a) => { const l = sessions.listAgents(cli(a.alias)); return [a.alias, Array.isArray(l) ? l : null]; }));
  const unreadable = s.accounts.filter((a) => !agents[a.alias]).map((a) => a.alias);
  for (const alias of unreadable) {
    if (!st.unreadable.includes(alias)) ev({ type: 'account-unreadable', account: alias, detail: `claude agents failed for ${alias}; its sessions are unknown until it answers` });
  }
  st.unreadable = unreadable;
  // Ordinary reads update the existing display cache. A grace-only probe stays local
  // until the tick completes, including when display can still use its earlier reading.
  const probes = new Map();
  const accountStatus = (alias, fresh, graceOnly = false) => {
    if (!account.has(alias) || !agents[alias]) return { loggedIn: false, metered: false };
    const { dir } = account.get(alias);
    let auth = st.login[alias];
    // A routing change can make a second worker billable. Only display can reuse an earlier tick's probe.
    if (fresh || auth?.dir !== dir || !(now - auth.at < HOUR)) {
      if (!probes.has(alias)) probes.set(alias, { ...sessions.authStatus(cli(alias)), dir, at: now });
      auth = probes.get(alias);
      if (!graceOnly) st.login[alias] = auth;
    }
    return { loggedIn: auth.loggedIn, metered: isMetered(auth, s.first_party_provider) };
  };
  const ended = []; // ended by themselves this tick: metrics in step 6
  const atPrompt = new Set(); // A fresh Claude listing, used only when the worker's stage fact is known.
  const prompts = new Map(); // record → asking native session, committed after the final GitHub check
  const failedWorkers = new Set();
  const graceLimits = [];
  for (const rec of records) {
    if (rec.transport === 'codex') {
      const was = rec.state;
      Object.assign(rec, codex.observe(dir, rec));
      if (rec.endedAt && rec.exitCode > 0 && !rec.limitChecked) {
        const skipUsage = !rec.codex_usage || rec.codex_usage.reason === 'metered';
        const after = skipUsage ? null : usage(home(repoOf(rec)));
        const until = coolUntil(rec.rateLimitSign, skipUsage, after, s.codex_usage_cap, Date.parse(rec.endedAt));
        if (until !== null) {
          rec.limited = true;
          rec.coolUntil = until;
          ev({ type: 'limit', ...tag(rec), stage: rec.stage, session: rec.name, detail: { profile: rec.profile, until: iso(until) } });
        }
        rec.limitChecked = true;
      }
      // The session index may have reached disk before loop.json on an interrupted tick.
      const key = codex.coolingKey(rec.profile);
      if (rec.coolUntil > now && (!Object.hasOwn(st.codexCooling, key) || st.codexCooling[key] < rec.coolUntil)) {
        st.codexCooling = { ...st.codexCooling, [key]: rec.coolUntil };
      }
      if (ENDED.has(rec.state) && !rec.metrics) ended.push(rec);
      if (rec.state === 'unknown' && was !== 'unknown') ev({ type: 'session-unknown', ...tag(rec), stage: rec.stage,
        session: rec.name, detail: `${rec.name}: cannot verify the Codex attempt`, judgment: true });
      continue;
    }
    if (!rec.account && !ENDED.has(rec.state)) { // reconcile found it on no readable account: match it by name once one lists it
      for (const [alias, list] of Object.entries(agents)) {
        const agent = list?.find(x => x.name === rec.name && inRepo(repoOf(rec), x));
        if (agent) { Object.assign(rec, { account: alias, id: agent.id, ...listedStart(agent) }); break; }
      }
    }
    const list = agents[rec.account];
    const agent = rec.id ? list?.find(x => x.id === rec.id) : list?.find(x => x.name === rec.name && inRepo(repoOf(rec), x));
    const blocked = agent?.state === 'blocked' && accountStatus(rec.account, true);
    const log = blocked?.loggedIn && !blocked.metered ? sessions.readLogs(cli(rec.account), agent.id ?? rec.name) : null;
    const readPromptLog = log?.code === 0 && !log.error;
    const failedRead = blocked && rec.limited === 'grace' && !readPromptLog;
    if (failedRead) failedWorkers.add(rec.account);
    if (!list || failedRead) {
      // Apply a failed read before adopting the listing's IDs or idle time, just as for a failed listing.
      if (!ENDED.has(rec.state)) rec.state = 'unknown';
      else if (!rec.endedAt) { rec.endedAt = iso(now); ended.push(rec); }
      continue;
    }
    const was = rec.state;
    const idle = agent?.status === 'idle' && ['refine', 'implement', 'review', 'merge'].includes(rec.stage);
    // A stopped agent can still be listed as done or waiting at its prompt.
    if (was === 'stopped' && rec.endedAt && rec.metrics && (agent?.state === 'done' || idle)
        && rec.id === agent.id && rec.sessionId && rec.sessionId === agent.sessionId) continue;
    if (idle) atPrompt.add(rec);
    // An agent ID can outlive a native session. Each session needs its own end time and metrics row.
    if (agent?.sessionId && agent.sessionId !== rec.sessionId) rec.endedAt = null;
    // A readable account that does not list it: gone, unless it was launched so recently that it is still registering.
    rec.state = agent?.state ?? (ENDED.has(was) ? was : registering(rec, now) ? 'working' : 'stopped');
    rec.id = agent?.id ?? rec.id; // a session recorded before its launch, found by name
    rec.sessionId = agent?.sessionId ?? rec.sessionId;
    if (rec.state === 'working') delete rec.workSpans;
    else if (agent && rec.idleAt && !rec.endedAt) {
      // A final listing can reveal work since the last idle tick. Read it before recording the end.
      const since = rec.workSpans?.at(-1)?.[1] ?? Date.parse(rec.idleAt);
      const span = sessions.workSpan(account.get(rec.account).dir, rec.sessionId, since);
      if (span) (rec.workSpans ??= []).push(span);
    }
    rec.idleAt = rec.state === 'working' ? null : rec.idleAt ?? iso(now); // I4: when it left `working`, for owner answers
    let until = log && sessions.blockedUntil(cli(rec.account), agent, now, log.stdout ?? '');
    const grace = agent?.state === 'working' && sessions.workerGraceStop(account.get(rec.account).dir, agent.sessionId, now);
    const auth = grace && accountStatus(rec.account, true, true);
    const graceLimited = auth?.loggedIn && !auth.metered;
    if (agent?.state === 'working') {
      rec.endedAt = null;
      if (!graceLimited) delete rec.limited;
    }
    // A new or resumed native session with no end time needs its metrics written at its next stop or end, even if an older loop kept the flag.
    if (rec.sessionId && !rec.endedAt) delete rec.metrics;
    const newNote = graceLimited && !rec.graceNotes?.includes(grace.key);
    if (newNote) {
      // A prior note can already have cleared the wait. A mark alone does not establish that ordering.
      const clearedByNote = rec.limited === 'grace' && rec.graceNotes?.length;
      (rec.graceNotes ??= []).push(grace.key);
      until = grace.reset ?? (saturatedUntil(account.get(rec.account).dir, now) || now + HOUR);
      const afterPrompt = !rec.promptAt || (grace.at == null ? agent.sessionId === rec.promptIn : grace.at > Date.parse(rec.promptAt));
      rec.limited = afterPrompt || clearedByNote ? 'grace' : true;
    }
    if (graceLimited || until != null) {
      rec.state = 'limited';
      rec.limited ||= true; // keep the retry at this attempt even after the worker stops
      if (until != null) rec.coolUntil = Math.max(rec.coolUntil ?? until, until);
      if (newNote) graceLimits.push(rec);
      else if (!graceLimited && was !== 'limited') {
        const detail = until > now ? `usage limit; ${rec.account} cools until ${iso(until)}` : `usage limit reset at ${iso(until)}`;
        ev({ type: 'limit', ...tag(rec), stage: rec.stage, session: rec.name, account: rec.account, detail },
          `${ref(rec)} ${rec.name}: usage limit on ${rec.account}`);
      }
    } else if (readPromptLog) prompts.set(rec, agent.sessionId ?? null);
    if (ENDED.has(rec.state) && !rec.endedAt) { rec.endedAt = iso(now); ended.push(rec); }
  }
  st.cooling = workerCooling(st.cooling, records, now);

  // 5. advance every active row. The merge lock is followed in memory while deciding, so two rows never both take
  //    it (R9). First release locks that finished rows and stopped batches no longer need.
  //    #56: one lock per repository with rows, in that repository's state directory (AC3).
  const lockRepos = v2 ? [...new Set([s.repo, ...rows.map(repoOf)])] : [s.repo];
  const recorded = new Set(records.map(x => x.name));
  const unrecorded = Object.entries(agents).flatMap(([alias, list]) => (list ?? []).filter(x => !recorded.has(x.name)).map(x => ({ ...x, alias })));
  const listedRefiners = row => {
    const repo = repoOf(row);
    const name = new RegExp(`^${abbrOf(s, repo)}-i${row.issue}r\\d*$`);
    return unrecorded.filter(x => name.test(x.name) && inRepo(repo, x));
  };
  // An ended listing is weaker evidence than a later worker active when the question appeared.
  const laterWorkerActive = (row, agent, q) => records.some(r => keyOf(r) === keyOf(row)
    && Date.parse(questionStart(r)) > new Date(agent.startedAt || 0) && workingAt(r, Date.parse(q.at)));
  const listedMerges = (repo, pr) => unrecorded.filter(mergeInCheckout(s, repo, v2, pr));
  const checked = guard(() => new Map(active.map((r) => [keyOf(r), issueFacts(rawOf(repoOf(r)), r.issue, { repo: repoOf(r), login: s.login, pr: r.pr, held: isHeld(r), gh,
    sessions: records.filter((x) => keyOf(x) === keyOf(r)) })])));
  if (checked.down) return checked.down;
  const facts = checked.value;
  const merged = new Set(rows.filter((r) => {
    const f = facts.get(keyOf(r));
    return isHeld(r) ? f?.completed && f.recorded?.merged : r.status === 'merged' || mergeCompletesRow(f);
  }).map(keyOf));
  // A different PR can close the issue. Check the worker's own PR at most once per tick.
  const extraPrs = new Map();
  const mergePrMerged = (x, readMissing) => {
    const f = facts.get(keyOf(x));
    const known = [f?.pr, f?.recorded].find(p => p?.number === x.pr);
    if (known || !readMissing || !x.pr) return !!known?.merged;
    const repo = repoOf(x), id = `${repo}#${x.pr}`;
    if (extraPrs.has(id)) return extraPrs.get(id);
    try {
      extraPrs.set(id, fetchFacts({ repo, issues: [], prs: [x.pr], gh }).repository[`pr_${x.pr}`].merged);
    } catch (error) {
      if (!(error instanceof GithubUnavailable)) throw error;
      extraPrs.set(id, false); // Keep the lock without failing the active rows' query.
    }
    return extraPrs.get(id);
  };
  // Resolve failed launches before releasing locks. A deleted row has no stage decision to protect its merge.
  st.failedMerges = (st.failedMerges ?? []).filter(x => {
    const k = keyOf(x);
    if (records.some(r => keyOf(r) === k && r.stage === 'merge' && questionStart(r) > x.startedAt)) return false;
    const unknown = unreadable.includes(x.account);
    if (!account.has(x.account) || mergePrMerged(x, true)) return false;
    return unknown || (!recorded.has(x.name) && failedMergeWait(x, agents[x.account], home(repoOf(x)), now));
  });
  const holders = new Map();
  const liveRows = new Set(rows.filter(r => !FINISHED.has(r.status)).map(keyOf));
  // A takeover record without an account may never resolve, so it cannot hold the lock for a finished row.
  const mergeRunning = x => x.stage === 'merge' && LIVE.has(x.state) && !mergePrMerged(x, true);
  const stillMerging = x => x.account && mergeRunning(x);
  const finishedMerge = repo => st.failedMerges.find(x => repoOf(x) === repo && !liveRows.has(keyOf(x)))
    ?? records.find(x => repoOf(x) === repo && !liveRows.has(keyOf(x)) && stillMerging(x));
  // After deletion even an unidentified merge can keep the lock. A remembered worker belongs to its
  // own row even if that row now shows another PR. Otherwise use the matches from this tick.
  const listedHolders = (k, repo, deleted) => listedMerges(repo).filter(x => {
    if (!running(x)) return false;
    const merge = st.failedMerges.find(m => m.name === x.name && m.account === x.alias);
    return merge ? keyOf(merge) === k : deleted || facts.get(k)?.listedMerges?.has(x);
  });
  const activeMerge = x => liveRows.has(keyOf(x)) && (x.account || !facts.get(keyOf(x))?.pr?.merged) && mergeRunning(x);
  // Recheck after stops and launches. Only a recorded or remembered worker identifies a successor.
  const mergesInProgress = repo => [
    ...st.failedMerges.filter(x => repoOf(x) === repo),
    ...records.filter(x => repoOf(x) === repo && activeMerge(x)),
  ];
  const mayStillMerge = f => f?.possibleMerge && !f.pr?.merged;
  const possibleMerge = repo => rows.find(r => repoOf(r) === repo && mayStillMerge(facts.get(keyOf(r))));
  const release = (repo, holder) => {
    const lr = lockRepo(repo);
    const ours = ownLock(dir, holder, lr);
    let next = finishedMerge(repo);
    // Without a lease, another batch checks only the issue named by the lock.
    if (!next && ours && !liveRows.has(keyOf({ repo, issue: holder.issue }))) next = mergesInProgress(repo)[0] ?? possibleMerge(repo);
    if (next && ours && holder.issue === next.issue) return;
    replaceLock(dir, holder, lr, next && newLock(dir, next.issue, now, lr));
  };
  const ownFree = (k, repo) => {
    if (liveRows.has(k)) return false; // Check active rows after matching listed workers to their PRs.
    if (st.failedMerges.some(x => keyOf(x) === k)) return keyOf(finishedMerge(repo)) !== k;
    if (merged.has(k)) return !records.some(x => keyOf(x) === k && stillMerging(x));
    // Deleting the row retires a takeover record that no account could identify.
    return !listedHolders(k, repo, true).length
      && !records.some(x => keyOf(x) === k && x.stage === 'merge' && LIVE.has(x.state) && (x.account || x.transport === 'codex'));
  };
  for (const repo of lockRepos) {
    const lr = lockRepo(repo);
    let h = readLock(dir, lr);
    if (h?.key && (ownLock(dir, h, lr) ? ownFree(keyOf({ repo, issue: h.issue }), repo) : otherLockFree(dir, h, ctx, lr))) {
      release(repo, h);
      h = readLock(dir, lr);
    }
    const next = !h && finishedMerge(repo);
    if (next) {
      acquireLock(dir, next.issue, now, lr);
      h = readLock(dir, lr);
    }
    holders.set(repo, h);
  }
  const byKey = new Map(rows.map((r) => [keyOf(r), r]));
  for (const f of facts.values()) f.lateQuestion = Date.parse(f.ownerQuestion?.at) > Date.parse(editedAt);
  if (!s.paused) {
    coordinator = automaticHandover({ dir, settings: s, route: coordinator, display: coordinatorDisplay(dir, s),
      agents, accountStatus, failedWorkers, cli, now, st, ev, lineOk, procRoot: ctx.procRoot, resumeWait: ctx.resumeWait });
  }
  for (const rec of graceLimits) {
    const until = st.cooling[rec.account] ?? rec.coolUntil;
    ev({ type: 'limit', ...tag(rec), stage: rec.stage, session: rec.name, account: rec.account, detail: `usage-limit grace stop; ${rec.account} ${until > now ? `cools until ${iso(until)}` : 'has passed its stated reset'}` },
      `${ref(rec)} ${rec.name}: usage limit on ${rec.account}`);
  }
  const display = coordinatorDisplay(dir, s);
  const judgments = readJudgments(dir);
  const reportedMergeWorkers = reportedMergeNames(judgments);
  // A retry after an account recovers can reuse the same name.
  const unknownReports = judgments.filter(e => e?.type === 'session-unknown');
  const reportedUnknown = worker => unknownReports.some(e => e.session === worker.name && e.account === worker.account
    && e.at >= worker.startedAt);
  const assignments = refinements(rows, judgments, s.repo, display);
  // #58: a session adopted at takeover gets the slots its stage needs once its issue's labels are read.
  for (const x of records) if (x.slots === null && facts.has(keyOf(x))) x.slots = slotsNeeded(s, facts.get(keyOf(x)).labels, x.stage);
  const ownsLock = (row, holder) => holder && holder.issue === row.issue && ownLock(dir, holder, lockRepo(repoOf(row)));
  const announcements = new Map();
  const decideRow = (row) => {
    const k = keyOf(row);
    const workers = records.filter(r => keyOf(r) === k);
    row = recoverInputRow(row, workers, base.rows.find(r => keyOf(r) === k), prompts);
    const reviewer = workers.findLast(x => x.stage === 'review');
    const repo = repoOf(row);
    const lr = lockRepo(repo);
    const f = facts.get(k);
    if (!f || FINISHED.has(row.status)) return { row, batch: row.batch, priority: row.priority, actions: [], next: row };
    const holder = holders.get(repo);
    const waitForListing = !merging.has(k) && unmatchedMerges.get(repo).length > 0;
    const mergeLock = ownsLock(row, holder) ? 'mine' : holder || waitForListing ? 'held' : 'free';
    const assignment = assignments.find(x => keyOf(x) === k);
    let prior = st.refineWaits?.[qualified(row)];
    const requestRefine = ctx.refine === k;
    const retry = !s.paused && !f.labelHolds.length && f.ownerQuestion?.url && at(recheckName(f.ownerQuestion.url));
    if (retry && existsSync(retry)) row.recheck = retry;
    // Only the stage decision sees a finished prompt as done. Its native record still holds capacity until stop succeeds.
    const hasResult = x => stageReached(x.stage, f)
      && (f.pr || x.launchVerdict !== verdictKey(f))
      && (x.stage !== 'refine' || f.pr || Date.parse(f.verdict?.at) > Date.parse(x.resetQuestion === null ? questionStart(x) : x.startedAt));
    const promptFinished = x => atPrompt.has(x) && hasResult(x);
    const finishedRefiners = workers.filter(x => x.stage === 'refine' && promptFinished(x));
    if (row.status === 'blocked' && !f.pr?.merged) {
      const waiting = workers.findLast(x => row.next === `${x.name} needs input`);
      // A terminal report can precede the end of a background review phase.
      const reviewEnded = waiting?.stage === 'review' && f.pr?.reviewEnded && (waiting.state === 'done' || ENDED.has(waiting.state)
        || (waiting.state === 'limited' && waiting === workers.findLast(x => x.stage === 'review')));
      if (waiting && waiting.state !== 'unknown' && (hasResult(waiting) || reviewEnded || (waiting.name === prior?.pickup && !LIVE.has(waiting.state)))) {
        row = { ...row, status: STATUS_OF[waiting.stage], next: '' };
      }
    }
    if (row.resetFrom !== undefined || (f.lateQuestion && awaitingLaunch(row))) {
      const answered = f.ownerQuestion && row.resetFrom?.endsWith(`(${f.ownerQuestion.url})`);
      for (const worker of workers) {
        // An explicit null keeps the question open even if the listing is unreadable this tick.
        if (f.lateQuestion) worker.resetQuestion ??= null;
        else if (answered || worker.resetQuestion !== undefined || (worker === reviewer && worker.announcedReview)) {
          worker.resetQuestion = f.ownerQuestion?.url ?? null;
        }
      }
    }
    const rowSessions = workers.map(x => promptFinished(x) ? { ...x, state: 'done' } : x);
    if (!row.queuedByOwner) f.resetVerdict = st.resetVerdicts?.[qualified(row)];
    else {
      const refiners = rowSessions.filter(x => x.stage === 'refine' && LIVE.has(x.state));
      for (const x of refiners) x.attempt = 1;
      const newer = Date.parse(f.verdict?.at) > Date.parse(editedAt);
      if (['owner', 'not-ready'].includes(f.verdict?.state) && !newer) {
        f.resetVerdict = verdictKey(f);
        if (prior) prior = { ...prior, verdict: f.resetVerdict };
        for (const x of refiners) x.launchVerdict = f.resetVerdict;
      } else if (newer && f.verdict?.state === 'not-ready' && !f.lateQuestion) {
        // Give a listed refiner the usual chance to be adopted before acting on its verdict.
        f.freshNotReady = !refiners.some(running) && !listedRefiners(row).some(running);
      }
    }
    let r = advance({ row, facts: f, sessions: rowSessions, settings: decide, authorized: authorizedFor(row), mergeLock, now: iso(now),
      assignment, requestRefine, refineOwner: display.refineOwner, refineWait: prior });
    if (prior?.pickup && (r.status === 'refining' || r.next === `${prior.pickup} needs input`)) r.refineWait ??= prior;
    if (r.actions.some(a => a.kind === `review-${f.pr?.reviewEnded}`)) announcements.set(reviewer, f.pr.reviewUrl);
    else if (!awaitingReviewer(reviewer)) delete reviewer?.reviewStop;
    // The owner can queue another refinement before the previous refiner stops.
    for (const x of finishedRefiners) if (!r.actions.some(a => a.type === 'stop' && a.session === x.name)) r.actions.push({ type: 'stop', session: x.name });
    // Deps unmet: nothing launches, but facts such as a hand merge still apply.
    if ((assignment || prior || requestRefine || row.status === 'queued' || row.status === 'waiting' || row.labelHolds?.length) && !dependenciesMet(row, byKey, merged) && r.status !== 'merged'
      && r.actions.some((a) => a.type === 'launch' || a.kind === 'authorization-missing' || a.kind === 'refine-owner-unknown' || a.kind === 'implement-handoff')) {
      // Keep Session for its launch verdict, but remember that the owner reset the attempt count.
      if (row.status === 'queued') {
        const previous = workers.findLast(x => x.name === row.session);
        if (previous) previous.requeued = true;
      }
      r = { ...r, status: 'waiting', next: '', actions: r.actions.filter(a => a.type === 'stop' || a.type === 'lock') };
    }
    const retired = (assignment ? assignment.event?.detail : prior)?.question;
    if (retired && retired === f.ownerQuestion?.url && !r.refineWait && awaitingLaunch(r)) {
      for (const worker of workers) if (worker.resetQuestion !== undefined) worker.resetQuestion = retired;
    }
    // #58: a merge that waits for a full slot leaves the lock, free or its own, to a later row, unless a merge session of its row may still merge (live, or listed for step 7 to adopt).
    const launch = r.actions.find((a) => a.type === 'launch');
    if (assignment && launch) row = { ...row, ...deferLaunch(row, f) }; // A deferred dispatch must release the old receipt's slot.
    const slotWait = !merging.has(k) && (r.status === 'waiting' || (launch && fullSlot(s, records, slotsNeeded(s, f.labels, launch.stage))));
    if (mergeLock === 'mine' && slotWait) r.actions.push({ type: 'unlock' }); // released below, and on disk in step 6
    if (FINISHED.has(r.status)) liveRows.delete(k);
    const hold = issue => ({ key, ...(lr && { home: homeOf(dir) }), issue });
    if (!holder && !slotWait && r.actions.some((a) => a.type === 'lock')) holders.set(repo, hold(row.issue));
    if (mergeLock === 'mine' && r.actions.some((a) => a.type === 'unlock')) {
      const successor = finishedMerge(repo);
      holders.set(repo, successor && hold(successor.issue));
    }
    const { held, labelHolds, ...previous } = row;
    const { actions, adopt, refineWait, ...progress } = r;
    const next = { ...previous, ...progress, priority: f.priority };
    if (f.labelHolds.length && !FINISHED.has(next.status)) recordHolds(next, row, f.labelHolds, repo);
    return { row, batch: row.batch, priority: requestRefine && launch?.stage === 'refine' ? -1 : f.priority, facts: f, actions, adopt, next, refineWait, finishedRefiners };
  };
  // Decide the holder first, then any running merge workers, before competing launches.
  const merging = new Set(records.filter(activeMerge).map(keyOf));
  for (const [k, f] of facts) f.recordedMerge = merging.has(k);
  for (const x of st.failedMerges) {
    const k = keyOf(x);
    merging.add(k);
    if (facts.has(k)) facts.get(k).failedMerge = true;
    if (!unreadable.includes(x.account) || reportedUnknown(x)) continue;
    ev({ type: 'session-unknown', ...tag(x), stage: 'merge', session: x.name, account: x.account, judgment: true,
      detail: `${x.name} may have started on ${x.account} despite a launch error. Check that account before retrying the merge.` });
  }
  const matchedMerges = new Set();
  for (const row of rows) {
    const f = facts.get(keyOf(row));
    const repo = repoOf(row);
    const q = f?.ownerQuestion;
    if (q && unreadable.length && f.pr?.evidence.ok) {
      const workers = records.filter(x => keyOf(x) === keyOf(row));
      const last = workers.at(-1);
      const open = f.lateQuestion || row.next.endsWith(`(${q.url})`)
        || (last && last.resetQuestion !== q.url && Date.parse(q.at) > Date.parse(questionStart(last))
          && row.resetFrom === undefined && (!awaitingLaunch(row) || (last.resetQuestion !== undefined && !f.ownerAnswer)));
      if (open && !workers.some(x => workingAt(x, Date.parse(q.at)))) f.possibleMerge = 'unseen';
    } else if (q?.beforeVerdict && !f.pr && f.verdict?.state === 'ready' && (display.refineOwner ?? 'native') === 'native') {
      const matches = listedRefiners(row).filter(x => new Date(x.startedAt) <= Date.parse(q.at));
      f.listedRefiner = matches.find(x => x.state === 'working' && x.status !== 'idle') ?? matches.find(x => x.state === 'blocked') ?? matches[0];
    }
    const mine = ownsLock(row, holders.get(repo));
    const pr = f?.pr?.number ?? row.pr;
    const matches = f && (pr || mine) ? listedMerges(repo, pr) : [];
    for (const x of matches) matchedMerges.add(x);
    const listed = (f?.pr ?? f?.recorded)?.merged ? [] : matches;
    const runningMerges = listed.filter(running);
    if (runningMerges.length) {
      f.possibleMerge = 'listed';
      f.listedMerges = new Set(runningMerges);
    }
    const askers = runningMerges.length || row.next?.startsWith('owner replied: ') ? runningMerges : listed;
    if (pr && q && (isHeld(row) || row.released) && row.next.endsWith(`(${q.url})`)
        && askers.some(x => new Date(x.startedAt) <= Date.parse(q.at) && (running(x) || !laterWorkerActive(row, x, q))))
      Object.assign(f, { heldAsker: 'merge', ownerAnswer: row.released && f.possibleMerge !== 'listed' ? f.ownerAnswer : null });
    if (mayStillMerge(f)) merging.add(keyOf(row));
  }
  // A listing without a row can delay another merge, but cannot claim a lock or be adopted.
  const unmatchedMerges = new Map();
  for (const repo of lockRepos) {
    unmatchedMerges.set(repo, listedMerges(repo).filter(x => {
      if (!running(x) || matchedMerges.has(x) || st.failedMerges.some(m => m.name === x.name && m.account === x.alias)) return false;
      const pr = Number(/-pr(\d+)m\d*$/.exec(x.name)[1]);
      return !mergePrMerged({ repo, pr }, true);
    }));
  }
  delete st.pendingMergeReleases; // Older loops scheduled retries. Every tick now checks after launches.
  for (const [repo, holder] of holders) {
    const lr = lockRepo(repo);
    if (!holder || !ownLock(dir, holder, lr)) continue;
    const k = keyOf({ repo, issue: holder.issue });
    if (!liveRows.has(k) || merging.has(k)) continue;
    const listed = rows.find(row => repoOf(row) === repo && facts.get(keyOf(row))?.possibleMerge === 'listed');
    if (listed) {
      replaceLock(dir, holder, lr, newLock(dir, listed.issue, now, lr));
      holders.set(repo, readLock(dir, lr));
    }
  }
  const order = dispatchOrder(rows.map(row => {
    const f = facts.get(keyOf(row));
    let priority = f ? f.priority : row.priority;
    if (ownsLock(row, holders.get(repoOf(row)))) priority = -2;
    else if (merging.has(keyOf(row))) priority = -1;
    return { row, batch: row.batch, priority };
  }));
  const decision = new Map(order.map(({ row }) => [row, decideRow(row)]));
  const decided = rows.map((row) => decision.get(row));

  // 6. Stop sessions whose stage is finished; write the metrics of every session that stopped or ended.
  const stopSession = (rec, outcome, row) => {
    if (announcements.has(rec)) rec.reviewStop = true;
    if (rec.state === 'limited') writeJson(at('sessions.json'), records);
    if (!agents[rec.account] || !sessions.stop(cli(rec.account), rec.id ?? rec.name)) {
      ev({ type: 'stop-failed', ...tag(rec), stage: rec.stage, session: rec.name, account: rec.account });
      return;
    }
    Object.assign(rec, { state: 'stopped', endedAt: iso(now) });
    out.stopped.push(rec.name);
    ev({ type: 'stop', ...tag(rec), stage: rec.stage, session: rec.name, account: rec.account });
    writeMetrics(dir, rec, account.get(rec.account), outcome, row, facts.get(keyOf(rec))?.pr);
  };
  for (const d of decided) {
    if (FINISHED.has(d.next.status)) {
      // A merge worker can reach its prompt in a later tick, when the merged row no longer needs a facts query.
      for (const rec of records.filter(x => keyOf(x) === keyOf(d.row))) {
        if (IDLE.has(rec.state) || (d.next.status === 'merged' && atPrompt.has(rec))) stopSession(rec, outcomeOf(rec, d.next.status), d.next);
      }
      continue;
    }
    for (const a of d.actions) {
      const rec = a.type === 'stop' && records.findLast((x) => x.name === a.session);
      if (rec) stopSession(rec, 'fact reached', d.next);
    }
  }
  for (const rec of ended) {
    const row = decided.find((d) => keyOf(d.row) === keyOf(rec))?.next ?? { issue: rec.issue, ...(v2 && { repo: repoOf(rec) }) };
    const f = facts.get(keyOf(rec));
    const checkpoint = row.labelHolds?.length && f && stageReached(rec.stage, f);
    writeMetrics(dir, rec, account.get(rec.account), checkpoint ? 'fact reached' : outcomeOf(rec, row.status), row, f?.pr);
  }
  // An earlier implementation can retry only a handoff already confirmed for that attempt.
  let waitForArchive = false;
  for (const d of decided) {
    const attempts = records.filter((r) => keyOf(r) === keyOf(d.row) && r.stage === 'implement');
    const f = facts.get(keyOf(d.row));
    const held = s.paused || isHeld(d.row) || isHeld(d.next) || f?.labelHolds?.length;
    for (const rec of attempts) {
      if (!rec.managedThread || rec.archived || rec.archiveBlocked) continue;
      const successful = rec.endedAt && rec.exitCode === 0 && !rec.stopRequested;
      if (!successful || d.next.status === 'removed') delete rec.archivePending;
      const identity = codex.threadIdentityError(rec);
      const currentTask = f?.task?.action === 'use-current' && f.task.commentId === rec.commentId && f.task.revision === rec.revision;
      const questionAt = Date.parse(f?.ownerQuestion?.at);
      const answeredGoal = !rec.handoff && d.next.status === 'owner' && !f?.ownerAnswer
        && questionAt > Date.parse(rec.startedAt) && questionAt <= Date.parse(rec.endedAt);
      const confirmed = successful && rec === attempts.at(-1) && currentTask && (f.pr || answeredGoal);
      if (confirmed && !held) rec.archivePending = true;
      if (held && (confirmed || rec.archivePending) && !identity) waitForArchive = true;
      const archive = rec.archivePending && !held;
      const needsName = !rec.named && (rec.renameError || (rec.endedAt && (rec.sessionId || successful)));
      if (!archive && !rec.identityError && !needsName) continue;
      const operation = archive ? 'archive' : 'name';
      const prefix = `${rec.name}: ${operation}: `;
      const retry = rec.threadError?.startsWith(prefix);
      if (retry && rec.threadRetryAt > now && !ctx.retryThreads) continue;
      const error = identity || codex.manageThread(dir, home(repoOf(rec)), rec, operation);
      if (error) {
        const detail = prefix + error;
        if (rec.threadError !== detail) ev({ type: 'codex-thread-error', ...tag(rec), stage: rec.stage, session: rec.name, detail, judgment: true });
        rec.threadError = detail;
        rec.threadRetryAt = retry && !identity ? now + HOUR : 0;
        if (archive && identity) {
          rec.archiveBlocked = identity;
          delete rec.archivePending;
        } else if (archive && !retry) waitForArchive = true;
      } else {
        rec.named = true;
        delete rec.threadError;
        delete rec.threadRetryAt;
        if (archive) {
          rec.archived = true;
          delete rec.archivePending;
        }
      }
    }
  }
  // Adopt the worker that asked before checking capacity or pause, so its merge lock and slot count.
  const adoptable = new Map(), inactive = new Map(); // An ended worker can identify the asking stage without being adopted.
  for (const [alias, list] of Object.entries(agents)) {
    for (const x of list ?? []) if (!recorded.has(x.name) && lockRepos.some(r => inRepo(r, x)))
      (x.state === 'working' || x.state === 'blocked' ? adoptable : inactive).set(x.name, { alias, agent: x });
  }
  const taken = new Set([...recorded, ...Object.values(agents).flatMap((l) => (l ?? []).map((x) => x.name)), ...rows.map((r) => r.session).filter(Boolean)]);
  const nameFor = (d, stage) => sessionName({ abbr: abbrOf(s, repoOf(d.row)), stage, issue: d.row.issue, pr: d.next.pr });
  function adopt(d, { stage, attempt, search, refiner }, baseName = refiner?.name ?? nameFor(d, stage)) {
    if (codex.usesCodex(s, stage) || (d.adopt && stage === 'refine' && display.refineOwner === 'coordinator')) return false;
    const repo = repoOf(d.row);
    const possibleProgress = !search && stage !== 'merge' ? d.facts.ownerAnswer : null;
    const startedTooLate = agent => d.adopt && new Date(agent.startedAt) > Date.parse(possibleProgress?.at ?? d.facts.ownerQuestion.at);
    // A merge launch can skip reported names. Start the search at the latest eligible name so we don't skip the asker.
    const prior = stage === 'merge' && st.failedMerges.findLast(m => {
      const agent = adoptable.get(m.name)?.agent;
      return keyOf(m) === keyOf(d.row) && m.pr === d.next.pr && inRepo(repo, agent) && !startedTooLate(agent);
    });
    const first = prior ? Number(prior.name.slice(baseName.length)) || 1 : attempt;
    for (let n = first; taken.has(attemptName(baseName, n)); n++) {
      const name = attemptName(baseName, n), idle = inactive.get(name)?.agent;
      if (d.adopt && inRepo(repo, idle) && new Date(idle.startedAt || 0) <= Date.parse(d.facts.ownerQuestion.at)
          && !laterWorkerActive(d.row, idle, d.facts.ownerQuestion)) d.asker = d.adopt;
      const listed = refiner && running(refiner) ? { alias: refiner.alias, agent: refiner } : adoptable.get(name);
      if (!inRepo(repo, listed?.agent) || startedTooLate(listed.agent)) continue;
      const { alias, agent } = listed;
      if (!d.adopt && stage === 'refine' && agent.state === 'working' && agent.status === 'idle') continue;
      adoptable.delete(agent.name);
      const rec = { name: agent.name, stage, issue: d.row.issue, ...(v2 && { repo }), pr: d.next.pr, attempt, account: alias, id: agent.id, sessionId: agent.sessionId,
        startedAt: iso(now), ...listedStart(agent), endedAt: null, state: agent.state };
      if (!d.adopt && stage === 'refine' && d.facts.resetVerdict) rec.launchVerdict = d.facts.resetVerdict;
      if (d.adopt) {
        d.asker = d.adopt;
        rec.resetQuestion = null;
        // The next tick will count a comment since the listed start as the worker's own.
        const question = d.actions.find(a => a.kind === 'owner-question');
        if (question && !d.facts.labelHolds.length && Date.parse(d.facts.ownerAnswer?.at) >= Date.parse(questionStart(rec))) question.judgment = true;
      } else if (d.refineWait && (display.refineOwner === 'coordinator' || ctx.refine === keyOf(d.row))) {
        if (awaitingLaunch(d.row) && Date.parse(d.facts.verdict?.at) >= (Date.parse(rec.listedStart) || 0))
          d.refineWait.verdict = rec.launchVerdict ?? null;
        d.refineWait.pickup = agent.name;
        rec.resetQuestion = d.refineWait.question ?? undefined;
      } else if (['queued', 'waiting'].includes(d.row.status) && d.facts.ownerQuestion && !d.facts.lateQuestion) rec.resetQuestion = d.facts.ownerQuestion.url;
      const slots = slotsNeeded(s, d.facts.labels, stage);
      if (slots.length) rec.slots = slots;
      records.push(rec);
      d.next.session = agent.name;
      ev({ type: 'adopt', ...tag(d.row), stage, session: agent.name, account: alias, detail: `${agent.name} is already ${agent.state}: adopted, not relaunched` });
      return true;
    }
    return false;
  }
  for (const d of decided) if (d.adopt) adopt(d, d.adopt);

  // The lock follows the rows: released on unlock, taken for a live merge session that lacks it.
  for (const d of decided) {
    const lr = lockRepo(repoOf(d.row));
    const h = d.actions.some((a) => a.type === 'unlock') && readLock(dir, lr);
    if (h?.key && ownsLock(d.row, h)) release(repoOf(d.row), h);
  }
  for (const d of decided) {
    if (merging.has(keyOf(d.row)) && d.actions.some(a => a.type === 'lock')) acquireLock(dir, d.row.issue, now, lockRepo(repoOf(d.row)));
  }
  // #58: one cost-alert per row and batch, recorded by its judgment file in pending/ or delivered/ (none yet: raised again); it changes no row.
  const alerted = judgments.filter((e) => e?.type === 'cost-alert').map((e) => keyOf({ issue: e.task, repo: e.repo }));
  // D9: summed by repository and issue in a `v=2` batch, against the median over every row of every repository.
  for (const x of costAlerts(readLines(at('metrics.jsonl')), s.cost_alert, alerted, v2 ? s.repo : null)) {
    const row = { issue: x.task, repo: x.repo };
    ev({ type: 'cost-alert', ...tag(row), judgment: true,
      detail: `${ref(row)}: recorded cost $${x.cost.toFixed(2)} is above ${s.cost_alert}× the batch median $${x.median.toFixed(2)}` });
  }

  // 7. Launch in dispatch order while a slot is free: adopt a live session already listed under the name (Review
  //    Focus 4), else build the prompt, choose the account (§12), take the lock for a merge (R9), and launch.
  let paused = !!s.paused;
  const assigned = assignments.filter(x => x.state === 'working' && decided.some(d => keyOf(d.row) === keyOf(x) && d.next.next === x.next));
  let free = s.cap - records.filter((x) => RUNNING.has(x.state)).length - assigned.length;
  const noCheckout = new Set();
  let snapshots;
  let choosable = null;
  let launchReadError;
  for (const d of dispatchOrder(decided)) {
    const a = d.actions.find((x) => x.type === 'launch');
    if (!a) continue;
    const issue = d.row.issue;
    const repo = repoOf(d.row);
    // A waiting retry still needs the previous session's attempt number on the next tick.
    const waitStatus = d.row.status === 'waiting' && a.attempt === 1 ? 'queued' : d.row.status;
    const keep = () => { d.next = { ...d.next, status: waitStatus, next: d.row.next }; };
    const limited = records.filter((x) => keyOf(x) === keyOf(d.row) && x.state === 'limited'); // stopped below; the launch takes its slot
    // A failed stop in step 6 gets one retry per tick, even if capacity is available.
    if (limited.some(x => d.actions.some(a => a.type === 'stop' && a.session === x.name))) { keep(); continue; }
    // AC1.h: a repository without its checkout launches nothing; its rows keep their status and GitHub's facts still apply.
    if (repo !== s.repo && !(home(repo) && existsSync(home(repo)))) { keep(); noCheckout.add(repo); continue; }
    if (launchReadError || paused || free + limited.length <= 0) { keep(); continue; }
    const { stage, attempt } = a;
    const coordinatorRefines = stage === 'refine' && display.refineOwner === 'coordinator';
    const onCodex = codex.usesCodex(s, stage);
    const pr = d.next.pr;
    const baseName = nameFor(d, stage);
    const pickup = coordinatorRefines && ctx.refine === keyOf(d.row);
    if (!pickup && adopt(d, a, baseName)) { free--; continue; }
    const otherMerge = x => x !== d && repoOf(x.row) === repo && x.facts && merging.has(keyOf(x.row));
    if (stage === 'merge' && (unmatchedMerges.get(repo).length || mayStillMerge(d.facts)
        || st.failedMerges.some(x => repoOf(x) === repo) || decided.some(otherMerge))) { keep(); continue; }
    const slots = slotsNeeded(s, d.facts.labels, stage); // #58: checked after the cap and adoption; the row's limited sessions free theirs
    if (fullSlot(s, [...records, ...assigned], slots, limited)) { keep(); continue; }
    const refusePrompt = e => {
      d.next = { ...d.next, status: 'blocked', next: `${stage} not launched: ${e.message}` };
      ev({ type: 'launch-refused', ...tag(d.row), stage, detail: `${ref(d.row)}: ${e.message}`, judgment: true }, `${ref(d.row)}: ${stage} not launched: ${e.message}`);
    };
    let prompt;
    try {
      if (stage !== 'review') prompt = stagePrompt({ stage, issue, pr, goal: d.facts.goal, codex: onCodex, settings: s, authorization: s.authorization, ledgerUrl: sourceUrl(s.repo, s.src) });
    } catch (e) { refusePrompt(e); continue; }
    const needsAccount = !onCodex && !coordinatorRefines;
    if (needsAccount && !choosable) {
      snapshots = Object.fromEntries(s.accounts.map((a) => [a.alias, readSnapshot(a.dir, now)]));
      choosable = s.accounts.filter(a => !failedWorkers.has(a.alias)).map(({ alias }) => {
        const { loggedIn, metered } = accountStatus(alias, true);
        // Records were just reconciled, including successful stops. Only unrecorded listings add occupancy.
        const known = new Set(records.filter((r) => r.account === alias).map((r) => r.id));
        return { alias, loggedIn, metered, listedWorker: metered && hasListedWorker(agents[alias], known) };
      });
    }
    const accountOptions = !needsAccount ? null : { accounts: stageAccounts(s, stage, choosable), snapshots, cooling: new Map(Object.entries(st.cooling)), usageCap: s.usage_cap,
      order: s.account_order, coordinatorAlias: coordinator.alias, now, occupied: new Set(records.filter((r) => RUNNING.has(r.state) && !limited.includes(r)).map((r) => r.account)) };
    const choice = !needsAccount ? { alias: null } : chooseAccount({ ...accountOptions, reviewUsageCap: stage === 'review' ? s.review_usage_cap : null });
    if (needsAccount && !choice.alias) {
      if (stage === 'review' && d.row.status === 'implementing') {
        // Without a reviewer launch, the row would retain the implementer's session.
        // Capacity also covers missing usage readings and unavailable accounts.
        Object.assign(d.next, { session: null, next: 'waiting for independent review capacity' });
      } else keep();
      if (stage === 'review' && chooseAccount(accountOptions).alias) {
        if (!st.reviewAtCap) {
          const reset = choice.waitUntil ? ` (earliest known reset ${iso(choice.waitUntil)})` : '';
          const detail = choice.detail ?? `review waits for five-hour and seven-day usage below ${s.review_usage_cap}%${reset}`;
          ev({ type: 'accounts-at-cap', stage, detail, judgment: true }, detail);
        }
        st.reviewAtCap = true;
        continue;
      }
      const detail = choice.detail ?? (choice.waitUntil ? `every account is at its cap or cooling; the earliest is free at ${iso(choice.waitUntil)}` : 'no account can take a session');
      if (!st.atCap) ev({ type: 'accounts-at-cap', detail, judgment: true }, 'no account is free: launches wait');
      st.atCap = true;
      continue;
    }
    if (needsAccount) st.atCap = false;
    try {
      const holds = launchHolds({ gh, repo, issue, prs: [d.row.pr, pr] });
      if (holds.length) {
        Object.assign(d.next, deferLaunch(d.row, d.facts));
        recordHolds(d.next, d.row, holds, repo);
        continue;
      }
    } catch (error) {
      if (!(error instanceof GithubUnavailable)) throw error;
      // Preserve stops and earlier launches from this tick before reporting the failed boundary read.
      launchReadError = error;
      keep();
      Object.assign(d.next, { pr: d.row.pr, head: d.row.head });
      continue;
    }
    if (stage === 'refine' && display.selection !== coordinatorDisplay(dir, s).selection) { keep(); continue; }
    let run = {};
    if (stage === 'review') {
      try {
        run = reviewRun(stage, s, d.facts.pr.previousReview, { dir });
        prompt = stagePrompt({ stage, pr, settings: s, rounds: run.rounds });
      } catch (e) { refusePrompt(e); continue; }
    }
    let selection;
    if (onCodex) {
      try { selection = codex.chooseImplementation(s, () => usage(home(repo)), st.codexCooling, now); }
      catch (error) {
        d.next = { ...d.next, status: 'blocked', next: 'Could not select impl_profile (see local launch-refused event)' };
        ev({ type: 'launch-refused', ...tag(d.row), stage, detail: error.message, judgment: true });
        continue;
      }
      if (selection.waitUntil !== undefined) {
        const detail = codex.implementationWait(s, selection.waitUntil);
        const status = d.row.status === 'refining' ? 'refining'
          : d.row.status === 'implementing' || attempt > 1 ? 'implementing' : 'queued';
        Object.assign(d.next, { status, next: detail });
        const announced = st.codexAtCap; // Older loops stored a boolean instead of the announced retry time.
        if (!Number.isFinite(announced) || (now >= announced && selection.waitUntil > announced)) {
          ev({ type: 'accounts-at-cap', stage, detail, judgment: true }, detail);
          st.codexAtCap = selection.waitUntil;
        }
        continue;
      }
      st.codexAtCap = false;
    }
    if (!onCodex && stage === 'review') st.reviewAtCap = false;
    const claim = stage === 'merge' && claimLock(dir, issue, now, lockRepo(repo), undefined, limited.length > 0);
    if (stage === 'merge' && !claim) { keep(); continue; } // another batch took it first
    // §12, R9: a limited worker may still merge. Renew its lock only after the stop succeeds.
    for (const old of limited) if (!d.finishedRefiners.includes(old)) stopSession(old, 'retried', d.next);
    if (limited.some((x) => x.state === 'limited')) { keep(); continue; }
    free += limited.length;
    if (claim && !renewLock(dir, claim, lockRepo(repo))) { keep(); continue; }
    if (coordinatorRefines) {
      try { if (pickup) ctx.claimPickup?.(); }
      catch (error) { pickupError = error; keep(); continue; }
      if (pickup && adopt(d, a, baseName)) { free--; continue; }
      Object.assign(d.next, { status: 'refining', session: null, next: checkpoint(iso(now)) });
      const command = `${display.identity?.agent === 'codex' ? '$' : '/'}dev-refine-issue ${issue}`;
      const detail = { command, selection: display.selection, ...refineBaseline(d.facts), slots };
      ev({ type: 'coordinator-refine', ...tag(d.row), stage, detail, judgment: true }, `${ref(d.row)}: requested coordinator refinement`);
      assigned.push({ ...d.row, state: 'working', slots });
      free--;
      continue;
    }
    if (stage === 'implement') for (const name of codex.otherManagedNames(dir, repo, issue)) taken.add(name);
    const name = nextFreeName(baseName, stage === 'merge' ? new Set([...taken, ...reportedMergeWorkers]) : taken, attempt);
    const compaction = stageCompaction(s, onCodex);
    const opts = { name, ...stageModels(s, stage), compaction, mcp: s.mcp ?? 'none', // missing fails closed
      scope: appendedScope({ stage, issue, settings: s, authorization: s.authorization, extra: s.extra, runId: run.runId,
        previous: records.findLast(r => keyOf(r) === keyOf(d.row) && r.stage === stage)?.name }), prompt };
    const rec = { name, stage, issue, ...(v2 && { repo }), pr, attempt, account: choice.alias, id: null, sessionId: null, startedAt: iso(now), endedAt: null, state: 'working',
      ...run, effort: opts.effort, autocompact: compaction.window ?? null, ...(slots.length && { slots }) }; // §16: its metrics report the settings it launched with
    if (stage === 'refine') rec.launchVerdict = verdictKey(d.facts);
    if (onCodex) Object.assign(rec, codex.attempt(dir, repo, issue, selection));
    records.push(rec);
    writeJson(at('sessions.json'), records); // R9: recorded before it launches, so a crash never leaves a merge session unrecorded
    let launched;
    try { launched = onCodex ? (ctx.launchCodex ?? codex.launch)(dir, home(repo), rec, opts, d.facts) : sessions.launch({ ...cli(choice.alias), env: reviewEnvironment(s, stage, abbrOf(s, repo)), cwd: home(repo) }, opts); } catch (e) { launched = { error: e.message }; } // AC1.f: in the row's checkout
    const route = onCodex ? 'codex' : choice.alias;
    if (launched.error) {
      if (stage === 'merge' && !launched.notStarted) rememberFailedMerge(dir, st, rec);
      records.splice(records.indexOf(rec), 1);
      if (claim && launched.notStarted) undoClaim(dir, claim, lockRepo(repo));
      keep();
      st.launchFailures++;
      ev({ type: 'launch-failed', ...tag(d.row), stage, session: name, account: choice.alias, detail: launched.error }, `${ref(d.row)} ${stage}: ${name} failed to launch on ${route}`);
      if (st.launchFailures >= 3) { // §9: three in a row pause the batch until `resume`
        paused = true;
        st.launchFailures = 0;
        writeJson(at('settings.json'), { ...readJson(at('settings.json'), s), paused: true });
        ev({ type: 'batch-paused', detail: `3 launches failed in a row (last: ${launched.error}); resume after fixing the cause`, judgment: true }, 'paused: 3 launches failed in a row');
      }
      continue;
    }
    st.launchFailures = 0;
    taken.add(name);
    free--;
    rec.id = launched.id;
    rec.compaction = onCodex ? launched.compaction : compaction;
    d.next.session = name;
    if (stage === 'review') d.startedReview = run.runId !== d.facts.pr?.run;
    out.launched.push(name);
    ev({ type: 'launch', ...tag(d.row), stage, session: name, account: choice.alias, detail: onCodex ? { transport: 'codex', profile: rec.profile, compaction: rec.compaction } : sessions.launchArgs(opts) }, `${ref(d.row)} ${stage}: ${name} on ${route}`);
  }
  writeJson(at('sessions.json'), records);
  // A deferred launch needs no reservation. Recheck the whole repository after stops, adoptions and launches.
  for (const repo of lockRepos) {
    const lr = lockRepo(repo);
    const holder = readLock(dir, lr);
    if (!holder || !ownLock(dir, holder, lr)) continue;
    const k = keyOf({ repo, issue: holder.issue });
    if (!liveRows.has(k)) {
      if (ownFree(k, repo)) release(repo, holder);
      continue;
    }
    const progress = mergesInProgress(repo);
    if (progress.some(x => keyOf(x) === k) || mayStillMerge(facts.get(k))) continue;
    if (progress.length) replaceLock(dir, holder, lr, newLock(dir, progress[0].issue, now, lr));
    else if (!possibleMerge(repo)) release(repo, holder);
  }

  // Report a worker once across blocked and stalled, even if several tasks are waiting for it.
  const reportMergeWait = (task, { name, account, state }, since, reason) => {
    if (reportedMergeWorkers.has(name)) return;
    const stalled = now - since >= STALL_MS;
    if (state !== 'blocked' && !stalled) return;
    const type = state === 'blocked' ? 'session-blocked' : 'stall';
    ev({ type, ...tag(task), stage: 'merge', session: name, account, judgment: true,
      detail: `${name} on ${account} is ${state} and ${reason} ${ref(task)}.` });
    reportedMergeWorkers.add(name);
  };
  for (const repo of lockRepos) {
    const lr = lockRepo(repo);
    const holder = readLock(dir, lr);
    const unmatched = unmatchedMerges.get(repo);
    const waiting = unmatched.length && decided.find(d => repoOf(d.row) === repo && (!holder || ownsLock(d.row, holder))
      && (d.next.next === WAITING.lock || d.actions.some(a => a.type === 'launch' && a.stage === 'merge')));
    if (waiting) for (const x of unmatched) {
      reportMergeWait(waiting.row, { ...x, account: x.alias }, +new Date(x.startedAt || NaN), 'delays the merge of task');
    }
    if (!holder?.key || !ownLock(dir, holder, lr)) continue;
    const task = { repo, issue: holder.issue };
    const k = keyOf(task);
    // Check the final holder after launch decisions, including adoption of an already listed worker.
    const f = facts.get(k);
    const open = liveRows.has(k) && !f?.pr?.merged;
    const deleted = !liveRows.has(k) && !merged.has(k) && !f?.pr?.merged;
    const merges = records.filter(r => keyOf(r) === k && r.stage === 'merge');
    const watched = open && watchedMerge(decision.get(byKey.get(k)), merges, recorded);
    const workers = merges.filter(r => r.account && LIVE.has(r.state) && (deleted || !mergePrMerged(r, true)));
    for (const x of listedHolders(k, repo, deleted)) workers.push({ ...x, account: x.alias });
    for (const worker of workers) {
      const { name, account, state } = worker;
      if (name === watched) continue;
      if (state === 'unknown') {
        if (open || reportedUnknown(worker)) continue;
        const detail = `Restore access to ${account} to check ${name}, which holds the merge lock for task ${ref(task)}.`;
        ev({ type: 'session-unknown', ...tag(task), stage: 'merge', session: name, account, judgment: true, detail });
        continue;
      }
      reportMergeWait(task, worker, Date.parse(holder.at), 'holds the merge lock for task');
    }
  }

  // AC1.h: one checkout-missing judgment per repository while its checkout is missing; the Log line names no path.
  if (v2) {
    const raised = new Set((st.checkoutMissing ?? []).filter((repo) => !(home(repo) && existsSync(home(repo)))));
    for (const repo of noCheckout) {
      if (raised.has(repo)) continue;
      raised.add(repo);
      ev({ type: 'checkout-missing', repo, judgment: true,
        detail: `${repo}: ${home(repo) ? 'its recorded checkout is gone' : 'no checkout is recorded'}; its rows launch nothing until \`config --checkout ${repo}=<dir>\` records one` },
      `${repo}: no checkout, its rows wait`);
    }
    st.checkoutMissing = [...raised];
  }

  // Publish only observation fields over the latest receipts, even if takeover rotated the selection mid-tick.
  const receipts = readReceipts(current.decisions);
  const observations = new Map();
  const withObservations = line => {
    if (!observations.size) return line;
    const latest = readReceipts(line);
    if (!latest) return line;
    for (const [key, fields] of observations) latest[key] = { ...latest[key], ...fields };
    return marker(latest);
  };

  const seenReviewItems = new Set(judgments.filter(e => e?.type === 'review-item').map(e => reviewItemKey(e.detail)));
  // 8. Events: a stage-done for each stage the facts finished, then advance's own events.
  const announced = new Set(judgments.filter(e => e?.type === 'review-default')
    .flatMap(({ detail }) => detail.choices.map(({ id }) => `${detail.url}#${id}`)));
  const defaultLog = new Set(st.pendingDefaultLog);
  for (const d of decided) {
    const pr = d.facts?.pr;
    for (const publication of pr?.defaults ?? []) {
      const { url } = publication;
      const choices = publication.choices.filter(({ id }) => !announced.has(`${url}#${id}`));
      if (!choices.length) continue;
      for (const { id, choice } of choices) {
        announced.add(`${url}#${id}`);
        defaultLog.add(`${ref(d.row)} review default [${id}](${url})${choice ? ` — ${choice}` : ''}`);
      }
      ev({ type: 'review-default', ...tag(d.row), stage: 'review', detail: { url, choices }, judgment: true });
    }
    if (d.facts) {
      // A final label read can change which PR the ledger shows. Use that PR's own report.
      const held = isHeld(d.row) || d.next.labelHolds?.length;
      const recorded = d.facts.recorded;
      const report = held && recorded?.number === d.next.pr ? recorded : pr;
      d.next.reviewProgress = !d.startedReview && report?.round && report.number === d.next.pr ? reviewProgressText(report) : null;
      if (report && report.number === d.next.pr) {
        for (const item of report.reviewItems) {
          const key = reviewItemKey(item);
          if (seenReviewItems.has(key)) continue;
          ev({ type: 'review-item', repo: repoOf(d.row), task: d.row.issue, stage: 'review', judgment: true,
            detail: { pr: report.number, ...item } });
          seenReviewItems.add(key);
        }
      }
    }
    if (pr?.run && pr.number === d.next.pr && !isHeld(d.row) && (d.row.status === 'reviewing' || d.next.status === 'reviewing')) {
      const repo = repoOf(d.row);
      const seenRun = judgments.some((e) => e?.type === 'review-long' && e.repo === repo && e.task === d.row.issue
        && e.detail.pr === pr.number && e.detail.run === pr.run);
      const trigger = pr.observations.find((m) => m.publishedRounds >= s.review_long_round || m.reopens >= s.review_long_reopens);
      if (trigger && !seenRun) ev({ type: 'review-long', repo, task: d.row.issue, stage: 'review', judgment: true,
        detail: { pr: pr.number, run: pr.run, ...trigger } });
    }
    const q = d.facts?.ownerQuestion;
    if (receipts && q && d.next.status === 'owner' && d.next.next.endsWith(`(${q.url})`)) {
      const key = digest(q.url.toLowerCase());
      const receipt = receipts[key];
      const edited = hasInterview(q) || receipt?.seen;
      const workers = records.filter(r => keyOf(r) === keyOf(d.row));
      const known = receipt?.stage ?? readReceipts(base.decisions)?.[key]?.stage ?? d.asker?.stage ?? d.facts.heldAsker;
      const guess = d.adopt && (!workers.length || (d.adopt.stage === 'refine' && stageReached('refine', d.facts)));
      const stage = known ?? (guess ? d.adopt.stage : askingStage({ ...d.row, session: d.next.session }, null, workers));
      // Preserve the original question digest while the listing can still change the answer.
      if (!receipt?.stage) observations.set(key, {
        ...(!receipt && !edited && { question: questionKey(q.body) }),
        ...((known || edited || !unreadable.length) && { stage }),
      });
      if (edited) {
        d.actions = d.actions.filter(a => a.kind !== 'owner-question' && a.kind !== 'owner-reply');
        const fingerprint = editKey(q);
        if (!receipt?.picked && receipt?.seen !== fingerprint && !s.paused && !isHeld(d.next) && !d.next.labelHolds?.length) {
          const detail = { url: q.url, fingerprint };
          if (!judgments.some(e => e?.type === 'owner-interview' && e.detail?.fingerprint === fingerprint))
            ev({ type: 'owner-interview', ...tag(d.row), stage, detail, judgment: true });
          observations.set(key, { seen: fingerprint, stage });
        }
      }
    }
    const from = PIPELINE.indexOf(d.row.status);
    if (from >= 0 && PIPELINE.indexOf(d.next.status) > from && d.row.status !== 'merging') ev({ type: 'stage-done', ...tag(d.row), stage: STAGE_OF[d.row.status] });
    if (d.next.status === 'merged' && d.row.status !== 'merged') ev({ type: 'stage-done', ...tag(d.row), stage: 'merge' }, `${ref(d.row)}: merged`);
    for (const a of d.actions.filter((x) => x.type === 'event')) {
      const checkDuplicate = a.kind === 'owner-question' ? !d.row.recheck
        : a.kind === 'owner-reply' && (d.row.next === d.next.next || (d.row.released && !d.row.recheck));
      if (checkDuplicate && a.judgment && judgments.some(e => e?.type === a.kind
        && (e.repo ?? s.repo) === repoOf(d.row) && e.task === d.row.issue && e.detail?.endsWith(`(${q.url})`)
        && (a.kind !== 'owner-reply' || Date.parse(q.replies.at(-1).createdAt) <= Date.parse(e.at)))) continue;
      // AC1.l: the line is in place but does not name the row's repository (D7); only the owner can extend it.
      const gap = a.kind === 'authorization-missing' && lineOk;
      const detail = gap ? `${ref(d.row)}: the authorization line does not name ${repoOf(d.row)}` : a.detail;
      const message = a.kind === `review-${pr?.reviewEnded}` ? `${detail} [report](${pr.reviewUrl})` : detail;
      const duplicate = message !== detail && judgments.some(e => e?.detail === message);
      ev(duplicate ? null : { type: a.kind, ...tag(d.row), detail: message, judgment: a.judgment || gap }, detail);
    }
  }
  const resets = Object.fromEntries(decided.filter(d => d.facts?.resetVerdict && awaitingLaunch(d.next))
    .map(d => [qualified(d.row), d.facts.resetVerdict]));
  // An unassigned interview must pass pickup checks again, even after a late hold or failed read.
  const waits = Object.fromEntries(decided.filter(d => d.refineWait
    && !(ctx.claimPickup && ctx.refine === keyOf(d.row) && d.next.status !== 'refining')).map(d => [qualified(d.row), d.refineWait]));
  if (JSON.stringify([waits, resets]) !== JSON.stringify([st.refineWaits ?? {}, st.resetVerdicts ?? {}])) {
    st.resetVerdicts = resets;
    st.refineWaits = waits;
    writeJson(at('loop.json'), st); // The baseline must reach disk before the wait is published.
  }
  if (defaultLog.size) {
    // A judgment can be delivered before ledger.next.md reaches disk. Keep its lines until that snapshot exists.
    st.pendingDefaultLog = [...defaultLog];
    writeJson(at('loop.json'), st);
    logLines.push(...st.pendingDefaultLog.filter(line => !base.log.some(entry => entry.event === line)));
  }
  flush();
  report(rowProblems); // #206: the problems whose events were just written reach disk before anything later in the tick can fail or stop.
  for (const d of decided) if (d.row.recheck && d.actions.some(a => a.kind === 'owner-question' && a.judgment)) rmSync(d.row.recheck);
  const newRows = decided.map((d) => d.next);
  // §14, I8: every session keeps the loop until it has ended, so the loop stops it once idle and records its metrics:
  // one still working, one whose account is unreadable, one whose stop failed. A session only another machine's
  // accounts list (takeover, no account here) has no metrics this machine can collect, so it does not.
  const retiringCoordinator = s.coordinator_failover === 'on' && st.failover?.retired.length;
  const complete = !retiringCoordinator && !waitForArchive && !preserved?.length && newRows.length > 0 && newRows.every((r) => FINISHED.has(r.status))
    && records.every((x) => ENDED.has(x.state) || (!x.account && x.transport !== 'codex'));
  let summary = null;
  let headline = null;
  if (complete) {
    // §10, §16: the final roll call; summary.json and the batch-complete event follow once it is written (below).
    summary = batchSummary(readLines(at('events.jsonl')), readLines(at('metrics.jsonl')), v2 ? s.repo : null);
    const hours = (sec) => (sec == null ? '—' : `${(sec / 3600).toFixed(1)} h`);
    const cost = summary.costPerMergedPr == null ? '—' : `$${summary.costPerMergedPr.toFixed(2)}`;
    headline = `${summary.measures.mergedPrs} PRs merged · refine to last merge, median ${hours(summary.measures.refineToLastMerge.median)} · cost per merged PR ${cost}`;
    if (base.header.loop !== 'stopped') logLines.push(`batch complete: ${headline}`);
  }

  // 9. Write the region only when it changed (or held an unreadable row), spliced into the body fetched again just
  //    now, so text added outside it meanwhile survives (Review Focus 2). 10. Record what was written.
  const extraOf = new Map(current.rows.filter((r) => r.extra).map((r) => [keyOf(r), { extra: r.extra, raw: r.raw }]));
  const history = current.imported ? current : base;
  let log = history.log;
  if (next && current.imported && seen.imported) {
    // Retry the import from the source plus the events generated by the pending write.
    const folded = (next.earlierLog?.length ?? 0) - (seen.earlierLog?.length ?? 0);
    const stillActive = Math.max(0, seen.imported - folded);
    log = [...log, ...next.log.slice(stillActive)];
  }
  const metered = accountStatus(coordinator.alias, false).metered;
  if (!existsSync(at('coordinator.json')) || coordinator.metered !== metered || coordinatorOf(dir, {}).alias !== coordinator.alias) recordRoute(dir, { ...coordinator, metered });
  const { identity, refineOwner } = coordinatorDisplay(dir, s);
  const ledger = {
    preserved, decisions: withObservations(current.decisions),
    ...(v2 && { version: 2 }),
    summary: stageSummary(s, identity, refineOwner, accountStatus(publicAccount(identity, s.accounts), false).metered) // #202 F035: an Active header keeps its Refine line present or absent
      .filter((l) => !l.startsWith('- Refine:') || !current.summary || current.summary.some((x) => x.startsWith('- Refine:'))),
    header: { ...base.header, alias: coordinator.alias, coordinator: publicLocator(coordinator.coordinator, s.src), mergeClause: current.header.mergeClause,
      loop: complete ? 'stopped' : paused ? 'paused' : 'running', cap: s.cap, merge: s.merge, accountOrder: s.account_order, waiting: pendingCount(dir) },
    authorization: current.authorization, // never written back once the owner edits or deletes it
    ...(v2 && { repos: base.repos }),
    // D12: the header and each row's extra cells as GitHub has them now, never read for a decision. A row GitHub lacks
    // (added, or deleted by the owner) keeps the decided row's cells, and renders `—` for a column it has none in.
    ...(current.columns && { columns: current.columns }),
    rows: newRows.map(({ extra, raw, ...r }) => (current.columns ? { ...r, ...(extraOf.get(keyOf(r)) ?? { extra: extra ?? {}, raw }) } : r)),
    earlierLog: history.earlierLog, imported: history.imported,
    log: [...log, ...logLines.map((event) => ({ time: iso(now).slice(5, 16).replace('T', ' '), event }))],
  };
  const changed = !!nextText || renderLedger(ledger) !== lastText
    || ledger.summary.join('\n') !== current.summary?.join('\n')
    || (parsed.problems.length > 0 && body.slice(found.start, found.end).replaceAll('\r\n', '\n') !== lastText);
  delete st.pendingDefaultLog; // finish() saves this after any changed ledger has been staged.
  if (changed) {
    ledger.header.changed = `${iso(now).slice(0, 16).replace('T', ' ')} UTC`;
    const text = renderLedger(ledger);
    writeAtomic(at('ledger.seen.md'), body.slice(found.start, found.end));
    writeAtomic(at('ledger.next.md'), text);
    // A retry can dismiss the report only once its judgment and blocked row are durable.
    for (const [reviewer, url] of announcements) { reviewer.announcedReview = url; delete reviewer.reviewStop; }
    if (announcements.size) writeJson(at('sessions.json'), records);
    const written = guard(() => {
      const fresh = readSource({ repo: s.repo, src: s.src, gh }).body;
      const region = findRegion(fresh);
      if (!region || region.error) return false; // gone or broken since step 1: the next tick raises it
      // The owner edited the region since step 1: keep ledger.next.md; the next tick applies the edit on top of it.
      const latest = fresh.slice(region.start, region.end);
      keepShown(latest); // #206: a problem the owner fixed since step 1 is forgotten even when the write below is skipped
      const original = body.slice(found.start, found.end);
      const line = parseLedger(latest, { repo: s.repo }).ledger.decisions;
      if (latest !== original && (!line || !current.decisions || latest.replace(line, () => current.decisions) !== original)) return false;
      ledger.decisions = withObservations(line); // A forced takeover on another host can update this marker mid-tick, so keep its latest selection and presentation receipts.
      return writeSource({ repo: s.repo, src: s.src, gh, was: fresh, body: spliceLedger(fresh, renderLedger(ledger, { eol: fresh.includes('\r\n') ? '\r\n' : '\n' })) }); // #202 F045: false when a discussion's own lookup reads another body
    });
    if (written.down) return written.down;
    if (written.value) {
      keepShown(renderLedger(ledger)); // #206: a problem this write fixed can be logged again, even if a later local write fails
      writeAtomic(at('ledger.last.md'), renderLedger(ledger));
      rmSync(at('ledger.next.md'), { force: true });
      rmSync(at('ledger.seen.md'), { force: true });
      out.wrote = true;
      out.events.push(appendEvent(dir, { type: 'ledger-write' }, now));
    }
  }
  // §10: the batch ends only once its final roll call is written; until then the next tick retries the write.
  out.complete = complete && (out.wrote || !changed);
  if (out.complete && !existsSync(at('summary.json'))) { // summary.json marks the batch inactive: one event, once
    writeJson(at('summary.json'), summary);
    ev({ type: 'batch-complete', detail: headline, judgment: true });
  }
  if (launchReadError) return githubDown(launchReadError);
  // A coordinator interview can defer its error until finish(). Ordinary refusals complete
  // the observation. Failed GitHub calls leave the last completed prompt and login intact.
  if (!(pickupError instanceof GithubUnavailable || pickupError?.out?.error === 'github-unavailable')) {
    for (const [alias, auth] of probes) st.login[alias] = auth;
    if (prompts.size) {
      for (const [rec, sessionId] of prompts) {
        Object.assign(rec, { promptAt: iso(now), promptIn: sessionId });
        if (rec.limited === 'grace') rec.limited = true;
      }
      writeJson(at('sessions.json'), records);
    }
  }
  st.githubFailures = 0; // Review Focus 5: a tick counts as GitHub answering only once every call of it succeeded
  return finish();
}

// The 15 s check: has a batch session that was working left `working`?
function leftWorking(ctx, s, now) {
  const working = codex.records(ctx.dir).filter((r) => r.state === 'working');
  if (working.some((r) => r.transport === 'codex' && codex.observe(ctx.dir, r).state !== 'working')) return true;
  return s.accounts.some((a) => {
    const mine = working.filter((r) => r.account === a.alias);
    const list = mine.length ? sessions.listAgents({ configDir: a.dir, run: ctx.claude }) : null;
    return Array.isArray(list) && mine.some((r) => {
      const agent = list.find((x) => (r.id ? x.id === r.id : x.name === r.name && sessions.inCheckout(checkoutOf(s, r.repo ?? s.repo), x)));
      return agent ? agent.state !== 'working' : !registering(r, now);
    });
  });
}

/**
 * The detached loop (§10): take the lease, tick every 5 minutes, and tick early when the 15 s check sees
 * settings.json change (config, pause, resume) or a batch session leave `working`. It ends when the batch is complete
 * or the lease is no longer its own. ctx = { dir, gh, claude, host, pid, force?, clock?, sleep?, log? }.
 * → { complete } | { lost } | { held } | { busy }.
 */
export async function run(ctx) {
  const { dir } = ctx;
  const clock = ctx.clock ?? Date.now;
  const sleep = ctx.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const { header } = parseLedger(read(join(dir, 'ledger.last.md')) ?? '').ledger;
  const coordinator = coordinatorOf(dir, header);
  let lease;
  for (let tries = 0; ; tries++) {
    lease = takeLease(dir, { pid: ctx.pid, host: ctx.host, alias: coordinator.alias, coordinator: coordinator.coordinator, now: clock(), force: ctx.force });
    if (!lease.busy || tries >= 20) break;
    await sleep(250);
  }
  if (!lease.ok) return lease.busy ? { busy: true } : { held: lease.held };
  try {
    // Survives lease release and distinguishes outages even if a whole run fell between timer ticks.
    writeJson(join(dir, 'loop-generation.json'), lease.nonce);
    for (;;) {
      const pass = await waitForLock(() => tryLeaseLock(dir, () => {
        if (readJson(join(dir, 'lease.json'), {}).nonce !== lease.nonce) return { lost: true };
        const text = read(join(dir, 'settings.json'));
        const settings = JSON.parse(text);
        return { text, settings, result: tick({ ...ctx, settings, now: clock() }) };
      }));
      if (pass.lost) return pass;
      const { text, settings, result } = pass;
      ctx.log?.(result);
      if (result.complete) return { complete: true };
      for (let waited = 0; waited < TICK_MS; waited += CHECK_MS) {
        await sleep(CHECK_MS);
        // While GitHub is down only a settings change wakes it early, so an outage is retried every 5 minutes.
        if (read(join(dir, 'settings.json')) !== text || (!result.githubDown && leftWorking(ctx, settings, clock()))) break;
      }
    }
  } catch (error) {
    queueJudgment(dir, { type: 'loop-error', detail: String(error?.stack ?? error) }, clock());
    throw error;
  } finally {
    releaseLease(dir, lease.nonce);
  }
}

/**
 * takeover (§13). Each session that the ledger's Session column names for a row in an active stage, and that no
 * local record knows, is adopted from `claude agents` of the configured accounts; one that no account lists (another
 * machine's) is recorded as unknown, so nothing relaunches over it, and raised for the coordinator. One tick then
 * redoes only the missing step from GitHub's facts. → the tick's result plus { adopted, unknown }.
 */
export function reconcile(ctx) {
  const { dir, gh, now } = ctx;
  const s = savedSettings(ctx.settings);
  const adopted = [];
  const unknown = [];
  let body = null;
  try { body = readSource({ repo: s.repo, src: s.src, gh }).body; } catch (e) { if (!(e instanceof GithubUnavailable)) throw e; }
  const found = body == null ? null : findRegion(body);
  const region = found && !found.error ? parseLedger(body.slice(found.start, found.end), { repo: s.repo }) : null;
  if (region && !region.refused && !region.logProblem) { // D12: nothing is adopted from a refused header; the tick raises it
    const records = codex.records(dir);
    const lists = s.accounts.map((a) => [a.alias, sessions.listAgents({ configDir: a.dir, run: ctx.claude })]);
    for (const row of region.ledger.rows) {
      const stage = STAGE_OF[row.status];
      if (!row.session || !stage || records.some((x) => x.name === row.session)) continue;
      const repo = row.repo ?? s.repo; // #56: a `v=2` row's own repository
      const firstName = sessionName({ abbr: abbrOf(s, repo), stage, issue: row.issue, pr: row.pr, attempt: 1 });
      const retry = row.session.startsWith(firstName) ? row.session.slice(firstName.length) : '';
      // #56 (AC1.g): in `v=2` a Session cell counts only when it names this row's own session, with its repository's
      // abbreviation; another name is no session of this row, and the tick binds the row's own one by its name.
      if (row.repo && row.session !== firstName && !/^\d+$/.test(retry)) continue;
      const named = (x) => x.name === row.session && sessions.inCheckout(checkoutOf(s, repo), x); // C29: in this batch's checkout
      const [alias, list] = lists.find(([, l]) => Array.isArray(l) && l.some(named)) ?? [null, null];
      const agent = list?.find(named);
      records.push({ name: row.session, stage, issue: row.issue, ...(row.repo && { repo }), pr: row.pr, attempt: /^\d+$/.test(retry) ? Number(retry) : 1, account: alias,
        id: agent?.id ?? null, sessionId: agent?.sessionId ?? null, startedAt: iso(now), ...listedStart(agent), endedAt: null, state: agent?.state ?? 'unknown', slots: null }); // #58: slots once a tick reads its labels
      (agent ? adopted : unknown).push(row.session);
      const detail = `${row.repo ? `${repo}#${row.issue}` : `#${row.issue}`}: ${row.session} is not listed by any configured account; its stage is not relaunched until the coordinator decides`;
      if (!agent) queueJudgment(dir, { type: 'session-unknown', task: row.issue, ...(row.repo && { repo }), stage, session: row.session, detail }, now);
    }
    writeJson(join(dir, 'sessions.json'), records);
  }
  return { ...tick(ctx), adopted, unknown };
}
