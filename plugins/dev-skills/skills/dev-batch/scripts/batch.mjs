#!/usr/bin/env node
// The dev-batch CLI (spec §6, §10, §11, §13, §14): the one entry point the skill drives. Every sub-command prints
// one JSON object on stdout (coordinators --text prints lines); diagnostics go to stderr. Exit codes: 0 ok, 1 refused ({ error } or { warning }),
// 2 bad flags or input, 3 a `wait` timeout. The decisions live in the modules; this file wires them to gh, claude
// and the batch's state directory.
import { read, readJson, writeAtomic, writeJson, saveDisplay, recordRoute } from './state.mjs';
import { parseParts, positiveNumber } from '../../../scripts/target.mjs';
import { LIMIT } from '../../../scripts/compaction.mjs';
import { expandHome, readSettings, roleDefaults, normalizeAliases, SettingsError } from '../../../scripts/settings.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chooseAccount, hasListedWorker, isMetered, readSnapshot, workerCooling } from './accounts.mjs';
import { dependenciesMet, layers, questionStart, recoverInputRow, refinements, selectOwner, verdictKey } from './advance.mjs';
import { BATCH_ALIASES, InputError, ROLE_ACCOUNT_KEYS, SETTINGS, askQuestions, batchStateRoot, deriveAbbr, parseInvocation, repoStateDir, resolveConfig, resolveSettings,
  reviewEnvironment, roleAccountSettings, roleAccountSources, savedSettings, settingsForDisk, stageAccounts, stageCompaction, stageModels, stateDir, validateStageAccounts } from './config.mjs';
import { decision, digest, marker, readReceipts, recheckName } from './decisions.mjs';
import { hasInterview, interview } from './interviews.mjs';
import * as events from './events.mjs';
import { configureWake, drainWake, invalidateWake, scan } from './wake.mjs';
import { GithubUnavailable, createComment, discussionCommentNode, fetchFacts, fetchFactsByRepo, issueFacts, launchHolds, readSource, sourceKind, sourceUrl, writeSource } from './facts.mjs';
import { coordinatorHeader, isHeld, findRegion, foldEarlierList, handWrittenLines, parseLedger, qualifiedRef, renderLedger, rowKey, spliceLedger, tableRows, upgradeLedger } from './ledger.mjs';
import * as loop from './loop.mjs';
import { coordinators, coordinatorsText } from './coordinators.mjs';
import { launchSuccessor } from './handover.mjs';
import { coordinatorIdentity, publicAccount, publicLocator, publicName, stageSummary } from './summary.mjs';
import { coordinatorName, nextFreeName, parseAccounts, sessionName } from '../../../scripts/session.mjs';
import { appendedScope, coveredRepos, grantsMerge, reviewRun, stagePrompt } from './prompts.mjs';
import * as sessions from './sessions.mjs';
import * as codex from './codex.mjs';
import { applySetup, planSetup } from './setup.mjs';

const SELF = fileURLToPath(import.meta.url);
const HOST = hostname();
const env = process.env;
let batchFile, sharedDefaults;
const STAGES = { refine: 'refining', implement: 'implementing', review: 'reviewing', merge: 'merging' };
const PIPELINE = ['refining', 'implementing', 'reviewing', 'merging', 'merged'];
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const ENDED = new Set(['stopped', 'failed']);
const IDLE = new Set(['done', 'blocked']);

class Exit extends Error {
  constructor(code, out) { super(out.error ?? out.warning ?? 'exit'); Object.assign(this, { code, out }); }
}
const refuse = (error, more = {}) => { throw new Exit(1, { error, ...more }); };
const warn = (warning) => { throw new Exit(1, { warning }); };
const bad = (detail) => { throw new Exit(2, { error: 'usage', detail }); };
const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---- Files of the batch's state directory ----

function settingsOf(dir) {
  const path = join(dir, 'settings.json');
  const stored = readJson(path) ?? refuse('bad-settings', { detail: `${path} is unreadable` });
  return savedSettings(stored);
}
const saveSettings = (dir, settings) => writeJson(join(dir, 'settings.json'), settingsForDisk(settings)); // the loop applies it within 15 s
// The rows the loop decides from: decisions not yet written (ledger.next.md), else the region it last wrote.
function ledgerOf(dir) {
  const ledger = parseLedger(read(join(dir, 'ledger.next.md')) ?? read(join(dir, 'ledger.last.md')) ?? '', settingsOf(dir)).ledger;
  const { alias, coordinator, metered } = loop.coordinatorOf(dir, ledger.header);
  Object.assign(ledger.header, { alias, coordinator, metered });
  return ledger;
}
// Changes those rows; the next tick writes them, applying owner edits made on GitHub since on top (loop.mjs).
function changeLedger(dir, fn) {
  const ledger = ledgerOf(dir);
  fn(ledger);
  ledger.rows.forEach((r, i) => { r.n = i + 1; });
  writeAtomic(join(dir, 'ledger.next.md'), renderLedger(ledger));
}
const utc = (d = new Date()) => d.toISOString().slice(0, 16).replace('T', ' ');
// The source's region as launch and config read it on GitHub: refused when missing or broken, or when its task table
// header has a refused shape (D12), as the tick handles both.
function regionOf(body, repo) {
  const found = findRegion(body);
  if (!found || found.error) refuse('ledger-region', { detail: `the ledger region is ${found?.error ?? 'missing'}` });
  const parsed = parseLedger(body.slice(found.start, found.end), { repo });
  if (parsed.logProblem) refuse('ledger-region', { detail: parsed.logProblem });
  if (parsed.refused) refuse('ledger-region', { detail: `the task table header of the ledger region ${parsed.refused}: nothing changed` });
  return { found, ledger: parsed.ledger };
}

// ---- GitHub, accounts and the loop's adapters ----

const gh = (args) => {
  const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }); // the facts of a large batch exceed 1 MB
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.error ? r.error.message : (r.stderr ?? '') };
};
const boundedRun = (cmd, args, o) => { const r = spawnSync(cmd, args, { ...o, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' }); return { ...r, code: r.error ? null : r.status }; }; // #202 F012: SIGTERM can be handled
function ghJson(args) {
  const r = gh(args);
  let value = null;
  try { if (r.code === 0) value = JSON.parse(r.stdout); } catch { /* below */ }
  return value ?? refuse('github-unavailable', { detail: `gh ${args.slice(0, 2).join(' ')}: ${r.stderr.trim() || `exit ${r.code}`}` });
}
const currentRepo = () => ghJson(['repo', 'view', '--json', 'nameWithOwner']).nameWithOwner;
const git = (args) => spawnSync('git', args, { encoding: 'utf8' });
// `owner/repo` of a checkout's origin (the current directory's without `dir`), or undefined.
const originOf = (dir) => git([...(dir ? ['-C', dir] : []), 'remote', 'get-url', 'origin']).stdout?.trim().match(/([^/:]+\/[^/:]+?)(?:\.git)?\/?$/)?.[1];
function checkoutRoot() {
  const r = git(['rev-parse', '--show-toplevel']);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : refuse('checkout-missing', { detail: "run this command inside a checkout of the batch's repository" });
}
const invokedIn = process.cwd(); // #202: a relative CLAUDE_CONFIG_DIR resolves where the helper ran (F007), and only when it is needed (F023)
const currentDir = () => resolve(invokedIn, expandHome(env.CLAUDE_CONFIG_DIR || '~/.claude', env));
const accountInDir = (accounts, dir) => accounts.find(a => resolve(a.dir) === dir);
// #202 D3: after the pool, a coordinator's alias comes from the settings file's `dev-batch.accounts`, then its `accounts`.
const identityOf = (flags, pool, locator, src, previous) => coordinatorIdentity(flags, { env, accountDir: flags.coordinator === 'claude' ? currentDir() : null, pool, locator, src, previous, run: boundedRun,
  declared: [batchFile?.accounts, sharedDefaults.accounts].filter((list) => list?.length).flatMap((list) => parseAccounts(JSON.stringify(list), env)) });
const cli = (account) => ({ configDir: account.dir });
const loopCtx = (dir) => ({ dir, settings: settingsOf(dir), gh, now: Date.now(), host: HOST, pid: process.pid });
const brief = (t) => ({ wrote: t.wrote, launched: t.launched, stopped: t.stopped, ...(t.githubDown && { githubDown: true }) });
const tickNow = (dir) => brief(loop.tick(loopCtx(dir)));

// ---- Sources (§6): `<n>`, `#<n>`, or an issue, discussion, issue-comment or discussion-comment URL of this repository ----

function parseSrc(text, repo) {
  // Batch accepts a case-insensitive scheme and host, plus leading zeroes in source numbers and IDs.
  const parts = parseParts(text.replace(/^https:\/\/github\.com\//i, 'https://github.com/'), repo);
  const expected = parts?.kind === 'discussion' ? 'discussion-comment' : 'issue-comment';
  if (!parts || parts.repo.toLowerCase() !== repo.toLowerCase() || parts.kind === 'pull' || (parts.fragment && parts.comment?.kind !== expected)) {
    refuse('bad-source', { detail: `not an issue, discussion or comment of ${repo}: ${text}` });
  }
  const num = (digits) => positiveNumber(digits, { leadingZeros: true }) ?? refuse('bad-source', { detail: `not a number: ${digits}` });
  const id = parts.comment && num(parts.comment.digits);
  const number = num(parts.digits);
  if (!parts.kind) return { number };
  const parent = { kind: parts.kind, number };
  return id ? { kind: 'comment', id, parent } : parent;
}

// init's source, checked on GitHub: an issue or discussion (never a pull request), or a comment with its node id.
function resolveSrc(text, repo) {
  const src = parseSrc(text, repo);
  if (src.kind !== 'comment') {
    const kind = sourceKind({ repo, number: src.number, gh });
    if ((kind !== 'issue' && kind !== 'discussion') || (src.kind && src.kind !== kind)) {
      refuse('bad-source', { detail: `#${src.number} is ${kind === 'pull-request' ? 'a pull request' : kind ? `a ${kind}` : 'not an issue or discussion'} of ${repo}` });
    }
    src.kind = kind;
  }
  if (src.parent?.kind === 'discussion') {
    src.nodeId = discussionCommentNode({ repo, number: src.parent.number, id: src.id, gh })
      ?? refuse('bad-source', { detail: `discussion #${src.parent.number} has no comment ${src.id}` });
  }
  return src;
}

// ---- Locating the batch (§6) ----

function batchDirs(repo) {
  const [owner, name] = repo.split('/');
  const root = repoStateDir({ owner, repo: name }, env);
  return (existsSync(root) ? readdirSync(root) : []).map((k) => join(root, k)).filter((d) => existsSync(join(d, 'settings.json')));
}
const active = (dir) => !existsSync(join(dir, 'summary.json')); // the loop writes summary.json when the batch completes
// An issue or discussion also names the batch whose ledger moved to a comment on it (§6).
const named = (dirs, want) => dirs.filter((d) => {
  const { src } = settingsOf(d);
  return want.id ? src.id === want.id : (src.number ?? src.parent?.number) === want.number;
});
const describe = (dir) => {
  const s = settingsOf(dir);
  return { dir, src: sourceUrl(s.repo, s.src), coordinator: ledgerOf(dir).header.coordinator, active: active(dir) };
};

function locate(flags, words) {
  if (flags.batch) {
    const dir = resolve(flags.batch);
    return existsSync(join(dir, 'settings.json')) ? dir : refuse('no-batch', { detail: `no batch in ${dir}` });
  }
  const repo = currentRepo();
  const all = batchDirs(repo);
  const found = words.src ? named(all, parseSrc(words.src, repo))
    : words.session ? all.filter((d) => ledgerOf(d).header.coordinator === words.session) : all.filter(active);
  if (found.length === 1) return found[0];
  return refuse(found.length ? 'several-batches' : 'no-batch', { candidates: (found.length ? found : all).map(describe) });
}

// §13: the loop and every claude call run in the batch's checkout, wherever the command was run from.
const OFF_CHECKOUT = new Set(['status', 'stop', 'wait', 'pause', 'resume', 'config', 'clear', 'wake-config']);
function enter(dir, sub) {
  const { cwd, repo } = settingsOf(dir);
  if (cwd && existsSync(cwd)) process.chdir(cwd);
  else if (!OFF_CHECKOUT.has(sub)) refuse('checkout-missing', { detail: `the batch's checkout ${cwd ?? '(none recorded)'} is gone: clone ${repo} there again` });
  return dir;
}

// ---- The loop's lease (§10, §13) ----

const leaseOf = (dir) => readJson(join(dir, 'lease.json'));
const aliveHere = (lease) => !!lease && lease.host === HOST && events.pidAlive(lease.pid);
const foreign = (lease) => refuse('lease-foreign', { detail: `the lease belongs to ${lease.host}, which cannot be checked from here: pass --force to take it`, lease });
// Another batch.mjs command holds the lease for a moment; only the loop is ever told to stop.
const busyCommand = (lease) => (aliveHere(lease) && lease.holder === 'cli' ? refuse('lease-held', { detail: 'another command holds the lease; run this one again', lease }) : lease);
// The lease's pid is still this batch's loop. A pid can be recycled after a restart: nothing else is ever signalled.
const localCommand = (lease) => aliveHere(lease) && lease.holder !== 'cli'
  ? (spawnSync('ps', ['-ww', '-p', String(lease.pid), '-o', 'args='], { encoding: 'utf8' }).stdout ?? '').trimEnd() : '';
const loopHere = (lease, dir) => localCommand(lease).endsWith(` run --batch ${dir}`);

function startLoop(dir) {
  const fd = openSync(join(dir, 'loop.log'), 'a');
  try {
    const child = spawn(process.execPath, [SELF, 'run', '--batch', dir], { detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    return { started: true, pid: child.pid };
  } finally { closeSync(fd); }
}

// SIGTERM to this batch's loop (callers check loopHere), which exits between ticks (see `run`). → true once gone within `ms`.
async function stopLoop(lease, ms) {
  process.kill(lease.pid, 'SIGTERM');
  for (const end = Date.now() + ms; events.pidAlive(lease.pid) && Date.now() < end;) await sleep(100);
  return !events.pidAlive(lease.pid);
}

// Runs work under an exclusive CLI lease. Normally a local loop stops first and restarts afterwards.
// Takeover supplies joinHeld to leave a running loop in place, insideLock to commit before it writes a lease, and a rebuild's route. Another host's lease needs force.
async function underLease(dir, work, { restart = true, force = false, joinHeld, insideLock, route } = {}) {
  const was = busyCommand(leaseOf(dir));
  const running = !joinHeld && loopHere(was, dir);
  if (running && !(await stopLoop(was, 60_000))) {
    refuse('loop-busy', { detail: `the loop (pid ${was.pid}) stops after its current tick and keeps the lease until then: run this command again${restart ? ', then start' : ''}` });
  }
  const { alias, coordinator } = route ?? ledgerOf(dir).header;
  const lease = await waitForCommandLock(dir, () => events.takeLease(dir, { pid: process.pid, host: HOST, alias, coordinator, holder: 'cli', force, joinHeld, insideLock }));
  if (lease.joined) return lease.joined;
  if (!lease.ok) {
    if (lease.held && lease.held.host !== HOST) foreign(lease.held);
    refuse('lease-held', { detail: 'retry after release. If a local holder persists, ask the owner to identify it before stopping anything', lease: lease.held ?? null });
  }
  let restarted = null;
  let out;
  try { out = await waitForCommandLock(dir, () => events.tryLeaseLock(dir, work)); } finally {
    events.releaseLease(dir, lease.nonce);
    if (running && restart) restarted = startLoop(dir);
  }
  return restarted ? { ...out, loop: restarted } : out;
}

async function waitForCommandLock(dir, work) {
  const result = await events.waitForLock(work, 60_000);
  if (result?.busy) refuse('lease-lock-busy', { lock: join(dir, 'lease.lock') });
  return result;
}

// ---- Tasks and settings from the coordinator ----

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
function readTasks(file) {
  let tasks;
  try { tasks = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { bad(`--tasks: ${e.message}`); }
  const id = (n) => Number.isSafeInteger(n) && n > 0;
  const dep = (d) => id(d) || (typeof d === 'string' && qualifiedRef(d)); // #56: `owner/repo#N` too
  if (!Array.isArray(tasks) || !tasks.every((t) => id(t?.issue) && typeof t.title === 'string' && (t.repo === undefined || (typeof t.repo === 'string' && REPO_NAME.test(t.repo)))
    && (t.deps === undefined || (Array.isArray(t.deps) && t.deps.every(dep))))) {
    bad('--tasks must be a JSON array of { issue, title, deps }, each with an optional repo');
  }
  if (new Set(tasks.map((t) => `${t.repo ?? ''}#${t.issue}`)).size !== tasks.length) bad('--tasks names an issue twice');
  return tasks.map((t) => ({ issue: t.issue, title: oneLine(t.title), deps: t.deps ?? [], ...(t.repo && { repo: t.repo }) }));
}
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

/**
 * #56 (D1, D4, D5, OD3): the tasks' repositories, all checked before anything is written. A repository new to the batch
 * needs its checkout (`--checkout owner/repo=<dir>`: absolute, existing, its origin that repository) and an abbreviation
 * unique in the batch (`--repo-abbr owner/repo=<abbr>`, else derived); its numbers must be open issues; every repository's
 * visibility must be readable. → { tasks (the `v=1` shape while every row is the source's), v2, added: { [repo]: { cwd,
 * abbr } }, repos (the `v=2` legend), warnings (a private or internal repository's rows in a public source's ledger) }.
 */
function joinRepos(tasks, { source, abbr, repos = {}, ledger = null, flags }) {
  const pairs = (list, flag) => new Map((list ?? []).map((p) => {
    const m = /^([\w.-]+\/[\w.-]+)=(.+)$/.exec(p) ?? bad(`--${flag} must be owner/repo=<value>: ${p}`);
    return [m[1].toLowerCase(), m[2]];
  }));
  const checkouts = pairs(flags.checkout, 'checkout');
  const abbrs = pairs(flags['repo-abbr'], 'repo-abbr');
  const known = [source, ...Object.keys(repos)];
  const canon = (name) => known.find((r) => r.toLowerCase() === name.toLowerCase()) ?? name;
  const others = [...new Set(tasks.map((t) => canon(t.repo ?? source)).filter((r) => r !== source))];
  const fresh = others.filter((r) => !known.includes(r));
  for (const name of [...checkouts.keys(), ...abbrs.keys()]) if (!fresh.some((r) => r.toLowerCase() === name)) bad(`--checkout and --repo-abbr name only a repository new to the batch: ${name}`);

  const info = (repo) => {
    const r = gh(['api', `repos/${repo}`]);
    let v = null;
    try { v = r.code === 0 ? JSON.parse(r.stdout) : null; } catch { /* below */ }
    return v?.full_name && v.visibility ? v : refuse('visibility-unknown', { repo, detail: `the visibility of ${repo} cannot be read (gh api repos/${repo}: ${r.stderr.trim() || `exit ${r.code}`}): nothing was written` });
  };
  const visibility = new Map(others.length ? [[source, info(source).visibility]] : []);
  const named = new Map(); // a new repository's name as GitHub spells it
  for (const r of others) {
    const v = info(r);
    if (fresh.includes(r)) named.set(r, v.full_name);
    visibility.set(named.get(r) ?? r, v.visibility);
  }
  const repoOf = (name) => { const r = canon(name); return named.get(r) ?? r; };

  const taken = [abbr, ...Object.values(repos).map((x) => x.abbr)].filter(Boolean).map((a) => a.toLowerCase());
  const added = {};
  for (const r of fresh) {
    const repo = named.get(r);
    const cwd = checkouts.get(r.toLowerCase()) ?? refuse('checkout-missing', { repo, detail: `${repo} is new to the batch: give its checkout with --checkout ${repo}=<absolute dir>; nothing was written` });
    if (!isAbsolute(cwd) || !existsSync(cwd)) refuse('checkout-missing', { repo, detail: `${cwd} is not an absolute path to an existing checkout of ${repo}; nothing was written` });
    const origin = originOf(cwd);
    if (origin?.toLowerCase() !== repo.toLowerCase()) refuse('checkout-origin', { repo, detail: `${cwd} is a checkout of ${origin ?? 'no origin'}, not of ${repo}; nothing was written` });
    const a = abbrs.get(r.toLowerCase()) ?? deriveAbbr(repo.split('/')[1]);
    if (!/^[a-z0-9]{1,8}$/i.test(a)) bad(`--repo-abbr must be 1-8 letters or digits: ${a}`);
    if (taken.includes(a.toLowerCase())) refuse('abbr-taken', { repo, detail: `${a} is already another repository's abbreviation in this batch: give ${repo} its own with --repo-abbr ${repo}=<abbr>; nothing was written` });
    taken.push(a.toLowerCase());
    added[repo] = { cwd, abbr: a };
  }

  const v2 = ledger?.version === 2 || others.length > 0; // D1
  const inBatch = new Set([source, ...Object.keys(repos), ...Object.keys(added)]);
  const out = tasks.map((t) => {
    const repo = repoOf(t.repo ?? source);
    const deps = t.deps.map((d) => {
      if (typeof d === 'number') return v2 ? `${source}#${d}` : d; // D2: a bare number is the source's
      const ref = qualifiedRef(d);
      const depRepo = repoOf(ref.repo);
      if (!inBatch.has(depRepo)) bad(`--tasks: the dependency ${d} is in a repository that is not in the batch`);
      return v2 ? `${depRepo}#${ref.digits}` : ref.number;
    });
    return v2 ? { repo, issue: t.issue, title: t.title, deps } : { issue: t.issue, title: t.title, deps };
  });
  if (new Set(out.map(rowKey)).size !== out.length) bad('--tasks names an issue twice');

  const theirs = out.filter((t) => t.repo && t.repo !== source);
  for (const t of theirs) {
    const kind = sourceKind({ repo: t.repo, number: t.issue, gh });
    if (kind !== 'issue') refuse('not-an-issue', { task: rowKey(t), detail: `${rowKey(t)} is ${kind === 'pull-request' ? 'a pull request' : kind ? `a ${kind}` : 'not an issue'}; nothing was written` });
  }
  if (theirs.length) {
    const groups = [...new Set(theirs.map((t) => t.repo))].map((repo) => ({ repo, issues: theirs.filter((t) => t.repo === repo).map((t) => t.issue) }));
    const facts = fetchFactsByRepo({ groups, gh });
    const closed = theirs.filter((t) => facts[t.repo].repository[`issue_${t.issue}`].state === 'CLOSED').map(rowKey);
    if (closed.length) refuse('issue-closed', { issues: closed, detail: 'already closed: drop them from the tasks; nothing was written' });
  }

  const warnings = []; // OD3 = B: added, with one warning per repository naming what its rows publish
  if (visibility.get(source) === 'public') {
    for (const repo of new Set(theirs.map((t) => t.repo))) {
      if (visibility.get(repo) === 'public') continue;
      const rows = theirs.filter((t) => t.repo === repo).map((t) => `${rowKey(t)} "${t.title}"`).join(', ');
      warnings.push(`private-row-in-public-ledger: ${repo} is ${visibility.get(repo)}, and this public ledger now publishes ${rows}`);
    }
  }
  const legend = ledger?.repos?.length ? ledger.repos : [{ abbr, repo: source, source: true }];
  return { tasks: out, v2, added, repos: v2 ? [...legend, ...Object.entries(added).map(([repo, x]) => ({ abbr: x.abbr, repo }))] : null, warnings };
}

const newRow = (t, batch, status = 'queued', next = '') => ({ n: 0, ...(t.repo && { repo: t.repo }), issue: t.issue, title: t.title, deps: t.deps, batch, status, pr: null, head: null, session: null, next });
// Batches by row key: the issue number, or `owner/repo#N` in a `v=2` ledger.
function batchesOf(rows) {
  const { batches, cycle } = layers(rows.map((r) => ({ issue: rowKey(r), deps: r.deps })));
  return batches ?? refuse('cycle', { cycle, detail: `dependency cycle: ${cycle.map((k) => (typeof k === 'number' ? `#${k}` : k)).join(' → ')}` });
}
// D11: a row named by `--task`: `owner/repo#N` or a bare number (the source's) in a `v=2` ledger, an issue number in `v=1`.
// → { repo, issue, ref }, `ref` as the row's messages name it.
function taskOf(value, s, ledger) {
  const v2 = ledger.version === 2;
  const number = positiveNumber(value, { leadingZeros: true, safeNumbers: false });
  const task = number ? { repo: s.repo, number } : v2 && qualifiedRef(value, false);
  if (!task) bad(v2 ? '--task must be owner/repo#N or an issue number' : '--task must be an issue number');
  const repo = ledger.repos?.find((r) => r.repo.toLowerCase() === task.repo.toLowerCase())?.repo ?? task.repo;
  return { repo, issue: task.number, ref: v2 ? `${repo}#${task.number}` : `#${task.number}` };
}
const sameTask = (s, task) => (x) => x.issue === task.issue && (x.repo ?? s.repo) === task.repo; // a record or row without `repo` is the source's (D9)
const matchesAuthorization = (s, live) => s.authorization && live.authorization?.trim() === s.authorization.trim();
const coversTask = (s, base, repo) => base.version !== 2 || coveredRepos(s.authorization, base.repos.map(r => r.repo), s.repo).has(repo);

// The ask round's `model_effort` answer ("opus high") is two settings; `keep` leaves a setting as it is.
function settingArgs(args) {
  const out = {};
  for (const [key, value] of Object.entries(normalizeAliases(args, BATCH_ALIASES, 'invocation'))) {
    if (key.endsWith('_profile') && Array.isArray(value)) { out[key] = value; continue; }
    const namedTransport = key.endsWith('_profile') || key === 'first_party_provider';
    const text = typeof value === 'string' ? value : namedTransport ? bad(`${key} must be a string: ${JSON.stringify(value)}`) : JSON.stringify(value);
    if (text === 'keep' && !namedTransport && !ROLE_ACCOUNT_KEYS.includes(key)) continue; // Providers, profiles and account aliases can be named `keep`.
    if (key !== 'model_effort') out[key] = text;
    else {
      const [model, effort] = text.split(/\s+/);
      out.model = model;
      if (effort) out.effort = effort;
    }
  }
  return out;
}
const authLine = (text) => (text.startsWith('Owner authorization') && !/[\r\n]/.test(text) ? text : bad('--authorization must be one line that starts with "Owner authorization"'));
// I1: merge=auto only under a line with the merge clause; with no line at all nothing launches anyway.
function mergeGate({ merge, authorization }) {
  if (merge === 'auto' && authorization && !grantsMerge(authorization)) {
    refuse('merge-not-authorized', { detail: 'merge=auto needs the merge clause ("squash merge each PR that …") in the owner\'s authorization line: record a line with it, or use merge=off' });
  }
}

// ---- Sub-commands ----

function ask(invocation, flags = {}) {
  const { sub, args, extra } = parseInvocation(invocation);
  for (const k of ['confirm', 'stop', 'force', 'apply']) if (args[k] !== undefined && !['yes', 'no'].includes(args[k])) bad(`${k} must be yes or no: ${args[k]}`);
  if (sub !== 'config' && flags.batch) bad('ask takes --batch <dir> only before a config invocation');
  const settingsEnv = loadSettings(args.from);
  const fromFile = args.from !== undefined;
  const dir = sub === 'config' ? locate(flags, args) : null;
  // Use config's checkout for relative argument values after loading the named file in the caller's directory.
  const saved = dir ? settingsOf(fromFile ? enter(dir, 'config') : dir) : null;
  const resolved = saved ? resolveConfig(saved, configArgs(args), settingsEnv, batchFile, sharedDefaults, fromFile)
    : resolveSettings(args, env, batchFile, sharedDefaults);
  if (sub === 'init' || sub === 'config') validateStageAccounts(resolved.values, sub === 'config');
  const context = { args };
  if (sub === 'takeover') {
    try {
      const lease = leaseOf(locate({}, args));
      context.foreignLease = !!lease && lease.host !== HOST;
    } catch (e) {
      if (!(e instanceof Exit)) throw e;
      context.batches = (e.out.candidates ?? []).map((c) => ({ value: c.src, label: `${c.src} (${c.coordinator})` }));
    }
  }
  return { sub, args, extra, settings: resolved.values, sources: resolved.sources, warnings: resolved.warnings,
    ...(fromFile && { changes: resolved.changes }), questions: askQuestions(sub, resolved, context) };
}

// §6: an older region is replaced and kept folded right after the new one; otherwise a GitHub task list that names
// the tasks is; otherwise the region is appended. No other text changes.
function placeRegion(body, region, tasks) {
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const found = findRegion(body);
  if (found?.error) refuse('ledger-region', { detail: `the source's ledger region is ${found.error}` });
  if (found) return foldEarlierList(spliceLedger(body, region), body.slice(found.start, found.end).split(eol).slice(1, -1).join(eol));
  if (!tasks.length) return spliceLedger(body, region);
  const names = new RegExp(`(?:#|/issues/)(?:${tasks.map((t) => t.issue).join('|')})\\b`);
  const list = [...body.matchAll(/^(?:[ \t]*[-*+] \[[ xX]\] .*(?:\r?\n|$))+/gm)].find((m) => names.test(m[0]));
  if (list) {
    const text = list[0].replace(/\r?\n$/, '');
    const placed = body.slice(0, list.index) + region + body.slice(list.index + text.length);
    const r = findRegion(placed);
    if (r && !r.error) return foldEarlierList(placed, text); // a list inside a code block stays where it is
  }
  return spliceLedger(body, region);
}

function init(flags) {
  if (!flags.src || !flags.tasks || flags.settings === undefined) bad('init needs --src, --tasks and --settings');
  let tasks = readTasks(flags.tasks);
  let args;
  try { args = JSON.parse(flags.settings); } catch (e) { bad(`--settings: ${e.message}`); }
  if (!args || typeof args !== 'object' || Array.isArray(args)) bad('--settings must be a JSON object of the key=value arguments');
  // init reads roles.<role>.accounts (#201 D6), and only config accepts from.
  for (const key of ['from', ...ROLE_ACCOUNT_KEYS]) if (Object.hasOwn(args, key)) bad(`unknown key "${key}"`);
  const { values, sources, warnings } = resolveSettings(settingArgs(args), env, batchFile, sharedDefaults);
  validateStageAccounts(values);
  const extra = args.extra ? String(args.extra) : null;
  const authorization = flags.authorization === undefined ? null : authLine(flags.authorization);
  mergeGate({ merge: values.merge, authorization });

  const repo = currentRepo();
  const [owner, name] = repo.split('/');
  const abbr = values.abbr ?? deriveAbbr(name);
  const joined = joinRepos(tasks, { source: repo, abbr, flags }); // #56: a row of another repository makes the region `v=2`
  tasks = joined.tasks;
  const batches = batchesOf(tasks);
  const cwd = checkoutRoot();
  process.chdir(cwd); // #202 F043: every claude call runs in the checkout root it records; currentDir keeps invokedIn
  let src = resolveSrc(flags.src, repo);
  const existing = named(batchDirs(repo), src);
  if (existing.length) refuse('batch-exists', { detail: 'this source already has a batch: use takeover or add', candidates: existing.map(describe) });
  const login = ghJson(['api', 'user']).login;
  warnings.push(...joined.warnings);
  const coordinator = accountInDir(values.accounts, currentDir());
  const locator = coordinatorName({ abbr, src });
  // D7: the session's own name and account are displayed; the route keeps the batch locator.
  const resolved = identityOf(flags, values.accounts, locator, src);
  warnings.push(...resolved.warnings);
  const { locator: session, ...rest } = resolved.identity;
  const identity = session && session === locator ? resolved.identity : { ...rest, label: session };
  const metered = new Set();
  for (const a of values.accounts) {
    const auth = sessions.authStatus(cli(a));
    if (!auth.loggedIn) warnings.push(`account ${publicName(a.alias) ?? 'unknown'} is not logged in: no session launches in it until it is (config shows its directory)`);
    if (isMetered(auth, values.first_party_provider)) metered.add(a.alias);
  }
  const refineOwner = flags['refine-owner'] ?? 'native';
  const selection = randomUUID();
  const ledger = {
    decisions: marker({ active: digest(selection) }),
    ...(joined.v2 && { version: 2 }),
    summary: stageSummary({ ...values, sources }, identity, refineOwner, metered.has(publicAccount(identity, values.accounts))),
    header: { alias: coordinator?.alias, coordinator: locator, loop: 'running', cap: values.cap, merge: values.merge,
      accountOrder: values.account_order, changed: `${utc()} UTC`, waiting: 0 },
    authorization, ...(joined.v2 && { repos: joined.repos }), rows: tasks.map((t, i) => ({ ...newRow(t, batches.get(rowKey(t))), n: i + 1 })), log: [],
  };

  // I6: a host sandbox may block the state directory; find that out before the first GitHub write.
  const root = repoStateDir({ owner, repo: name }, env);
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, `.probe-${process.pid}`), '');
    rmSync(join(root, `.probe-${process.pid}`));
  } catch (e) { refuse('state-unwritable', { detail: `${e.message}: run the helper outside the host's sandbox` }); }

  // GitHub first: a refused or failed write leaves no batch directory.
  const source = readSource({ repo, src, gh });
  let movedToComment;
  if (TRUSTED.has(source.association)) {
    writeSource({ repo, src, gh, body: placeRegion(source.body, renderLedger(ledger, { eol: source.body.includes('\r\n') ? '\r\n' : '\n' }), tasks) });
  } else { // §6, §11: an untrusted author can edit the source, so the ledger goes in a comment of the signed-in account
    src = createComment({ repo, parent: src.parent ?? { kind: src.kind, number: src.number }, body: renderLedger(ledger), gh });
    movedToComment = sourceUrl(repo, src);
  }
  const dir = stateDir({ owner, repo: name, src }, env);
  mkdirSync(dir, { recursive: true });
  loop.saveCoordinator(dir, { alias: coordinator?.alias ?? null, coordinator: locator, metered: metered.has(coordinator?.alias) });
  saveDisplay(dir, { identity, refineOwner, selection });
  saveSettings(dir, { ...values, abbr, repo, src, login, authorization, extra, paused: false, sources, cwd, ...(Object.keys(joined.added).length && { repos: joined.added }) });
  writeAtomic(join(dir, 'ledger.last.md'), renderLedger(ledger));
  return { initialized: true, selection, dir, src: sourceUrl(repo, src), tasks: tasks.length, batches: Object.fromEntries(batches), ...(movedToComment && { movedToComment }), warnings };
}

function add(dir, flags) {
  if (!flags.tasks) bad('add needs --tasks');
  let tasks = readTasks(flags.tasks);
  if (flags.pos !== undefined && !/^(end|top|\d+)$/.test(flags.pos)) bad('--pos must be end, top or a row number');
  if (!tasks.length) refuse('no-tasks', { detail: 'no tasks to add' });
  const s = settingsOf(dir);
  const joined = joinRepos(tasks, { source: s.repo, abbr: s.abbr ?? deriveAbbr(s.repo.split('/')[1]), repos: s.repos, ledger: ledgerOf(dir), flags });
  tasks = joined.tasks;
  const mine = tasks.filter((t) => (t.repo ?? s.repo) === s.repo); // another repository's were checked by joinRepos
  if (mine.length) {
    const { repository } = fetchFacts({ repo: s.repo, issues: mine.map((t) => t.issue), gh });
    const pr = mine.find((t) => repository[`issue_${t.issue}`].__typename === 'PullRequest');
    if (pr) refuse('not-an-issue', { task: pr.issue, detail: `#${pr.issue} is a pull request` });
    const closed = mine.filter((t) => repository[`issue_${t.issue}`].state === 'CLOSED').map((t) => t.issue);
    if (closed.length) refuse('issue-closed', { issues: closed, detail: 'already closed: drop them from the tasks' });
  }
  return underLease(dir, () => {
    // D1: the first row of another repository turns the decided rows `v=2`; the next tick writes them so.
    const current = ledgerOf(dir);
    const l0 = joined.v2 ? upgradeLedger(current, joined.repos) : current;
    const twice = tasks.filter((t) => l0.rows.some((r) => rowKey(r) === rowKey(t))).map(rowKey);
    if (twice.length) refuse('already-in-ledger', { issues: twice });
    const batches = batchesOf([...l0.rows, ...tasks]);
    const rows = tableRows(l0);
    const pos = flags.pos === undefined || flags.pos === 'end' ? rows.length : flags.pos === 'top' ? 0 : Number(flags.pos) - 1;
    if (pos < 0 || pos > rows.length) bad(`--pos must be end, top or a row number from 1 to ${rows.length + 1}`);
    const hold = flags.hold === undefined ? null : oneLine(flags.hold); // §11: follow-ups are added on hold, not queued
    if (Object.keys(joined.added).length) { const cur = settingsOf(dir); saveSettings(dir, { ...cur, repos: { ...cur.repos, ...joined.added } }); }
    changeLedger(dir, (l) => {
      if (joined.v2) Object.assign(l, upgradeLedger(l, joined.repos));
      // D12: no extra cells, so each of the owner's extra columns shows `—` in the new rows
      const before = (l.preserved ?? []).filter((r) => r.at < pos).length;
      for (const r of l.preserved ?? []) {
        if (r.at < pos) continue;
        r.at += tasks.length;
        r.n = r.at + 1;
        r.line = r.line.replace(/^(\s*\|?\s*)\d+/, (_, prefix) => prefix + r.n);
      }
      l.rows.splice(pos - before, 0, ...tasks.map((t) => newRow(t, batches.get(rowKey(t)), hold === null ? 'queued' : 'hold', hold ?? '')));
    });
    rmSync(join(dir, 'summary.json'), { force: true }); // with new rows the batch is no longer complete
    return { added: tasks.map(rowKey), tick: tickNow(dir), ...(joined.warnings.length && { warnings: joined.warnings }) };
  });
}

function rm(dir, flags) {
  const task = taskOf(flags.task, settingsOf(dir), ledgerOf(dir)); // D11
  return underLease(dir, () => {
    const s = settingsOf(dir);
    const same = sameTask(s, task);
    const row = ledgerOf(dir).rows.find(same) ?? refuse('no-such-task', { detail: `${task.ref} is not a row of this ledger` });
    if (row.status === 'merged') refuse('already-merged', { detail: `${task.ref} is merged` });
    changeLedger(dir, (l) => Object.assign(l.rows.find(same), { status: 'removed', next: '' })); // D12: its extra cells stay
    const stopped = [];
    const stopFailed = [];
    if (flags.stop) { // without --stop a running session finishes its stage
      const records = codex.records(dir);
      for (const rec of records) {
        if (!same(rec) || ENDED.has(rec.state)) continue;
        const account = s.accounts.find((a) => a.alias === rec.account);
        // By id only (C29). The record stays, without endedAt, so the tick below records its end and metrics (§16).
        const ok = rec.transport === 'codex' ? codex.stop(dir, rec) : account && rec.id && sessions.stop(cli(account), rec.id);
        if (ok) { stopped.push(rec.name); rec.state = 'stopped'; } else stopFailed.push(rec.name);
      }
      writeJson(join(dir, 'sessions.json'), records);
    }
    return { removed: rowKey(row), stopped, stopFailed, tick: tickNow(dir) };
  });
}

// #58: refuses slot-full, counted as the cap is: the records the launch retires and the row's limited sessions free theirs.
function slotCheck(s, records, same, stage, labels) {
  const full = loop.fullSlot(s, records, loop.slotsNeeded(s, labels, stage), records.filter((r) => same(r) && (r.stage === stage || r.state === 'limited')));
  if (full) refuse('slot-full', { slot: full.name, holders: full.holders, detail: `slot ${full.name} (${full.count}): ${full.holders.join(', ')} hold it` });
}

// A coordinator's judgment-driven relaunch. It retires every earlier record of the row's stage, including one stuck as
// `unknown`, so the loop follows the new session; the retired names stay taken (§9: a name is never reused).
function launchStage(dir, flags) {
  const task = taskOf(flags.task, settingsOf(dir), ledgerOf(dir)); // D11
  const { issue, repo, ref } = task;
  const stage = Object.hasOwn(STAGES, flags.stage ?? '') ? flags.stage : bad('--stage must be refine, implement, review or merge');
  if (flags['fresh-run'] && stage !== 'review') bad('--fresh-run requires --stage review');
  const pre = settingsOf(dir); // #58: with a loop running, a full slot refuses before the lease as well as under it, so it stops no loop
  const same = sameTask(pre, task);
  // D8: a row's labels are read in its own repository
  if (Array.isArray(pre.slots) && loopHere(leaseOf(dir), dir) && ledgerOf(dir).rows.some(same)) {
    slotCheck(pre, codex.observedRecords(dir), same, stage, issueFacts(fetchFacts({ repo, issues: [issue], gh }), issue, { ...pre, repo, gh }).labels);
  }
  return underLease(dir, () => {
    const s = settingsOf(dir);
    const base = ledgerOf(dir);
    const v2 = base.version === 2;
    const row = base.rows.find(same) ?? refuse('no-such-task', { detail: `${ref} is not a row of this ledger` });
    if (stage === 'merge' && s.merge !== 'auto') refuse('merge-off', { detail: 'merge=off: the owner merges by hand' });
    if (stage === 'merge') mergeGate(s);
    const records = codex.observedRecords(dir);
    const old = records.filter((r) => same(r) && r.stage === stage);
    if (old.some((r) => r.state === 'unknown' && (r.transport === 'codex' || (stage === 'implement' && !r.account)))) {
      refuse('session-unknown', { detail: 'cannot verify the previous implement worker' });
    }
    const active = old.findLast(r => r.state === 'working' || (stage === 'merge' && r.state === 'blocked'));
    if (active) refuse('session-working', { detail: `${active.name} is still ${active.state}` });
    // §8, §12: the loop's limits. The records this launch retires, and the row's limited sessions it stops, free their slot.
    const limited = records.filter((r) => same(r) && r.state === 'limited');
    const display = loop.coordinatorDisplay(dir, s);
    const judgments = events.judgments(dir);
    const assignments = refinements(base.rows, judgments, s.repo, display);
    const assigned = assignments.find(same);
    const running = [...records, ...assignments].filter((r) => loop.RUNNING.has(r.state) && !old.includes(r) && !limited.includes(r) && !(r === assigned && stage === 'refine'));
    if (running.length >= s.cap) refuse('at-cap', { detail: `cap ${s.cap}: ${running.map((r) => r.name).join(', ')} hold every slot` });
    const { ledger: onGithub } = regionOf(readSource({ repo: s.repo, src: s.src, gh }).body, s.repo);
    if (!matchesAuthorization(s, onGithub)) {
      refuse('not-authorized', { detail: "the region's authorization line is not the one the owner recorded (§11)" });
    }
    // D7 (OD4 = A): the line covers the repositories it names; one that names none covers only the source's.
    if (!coversTask(s, base, repo)) {
      refuse('not-authorized', { detail: `the owner's authorization line does not name ${repo}: the owner's config --authorization names it (D7)` });
    }
    const checkout = loop.checkoutOf(s, repo); // D5: the source's was checked on entry
    if (!checkout || !existsSync(checkout)) refuse('checkout-missing', { repo, detail: `${repo} has no checkout on this machine: record one with config --checkout ${repo}=<absolute dir>` });
    const live = onGithub.rows.find(same);
    if (!live || [row, live].some((r) => isHeld(r) || r.status === 'removed' || r.status === 'merged')) refuse('row-inactive', { detail: `${ref} is held, removed or complete` });
    const raw = fetchFacts({ repo, issues: [issue], prs: row.pr == null ? [] : [row.pr], gh });
    const facts = issueFacts(raw, issue, { repo, login: s.login, pr: row.pr, sessions: records.filter(same), gh });
    if (facts.labelHolds.length) refuse('hold-label', { detail: facts.labelHolds.join(', ') });
    if (facts.directPr) refuse('not-an-issue', { detail: `inspect PR ${ref}` });
    if (facts.closedAs) refuse('issue-closed', { detail: `${ref} is closed (${facts.closedAs}): nothing to launch` });
    const slots = loop.slotsNeeded(s, facts.labels, stage);
    slotCheck(s, [...records, ...assignments], same, stage, facts.labels);
    const pr = facts.pr?.number ?? null;
    // A coordinator must identify the exact interview, even when an eligible reply also exists.
    const linked = row.status === 'owner' && row.next.match(/\((https:\/\/github\.com\/[^)]+#issuecomment-\d+)\)$/)?.[1];
    const receipt = linked && (readReceipts(onGithub.decisions) ?? refuse('decision-deferred', {
      detail: "Cannot read the ledger's decision receipts",
    }))[digest(linked.toLowerCase())];
    const pickup = flags.comment || flags.selection || (linked && hasInterview(facts.ownerQuestion, receipt));
    if (pickup && (!flags.comment || !flags.selection)) refuse('decision-deferred', { detail: 'Interview pickup requires --comment and --selection' });
    const claimPickup = (beforeStops = false) => {
      for (const account of s.accounts) {
        const list = sessions.listAgents(cli(account));
        if (!Array.isArray(list)) refuse('session-unknown', { detail: `Cannot read the session list for ${account.alias}` });
        if (receipt?.retry && list.some(agent => agent.name === receipt.retry
          && (!agent.cwd || sessions.inCheckout(checkout, agent)))) {
          refuse('session-unknown', { detail: `The unconfirmed earlier launch ${receipt.retry} is listed on ${account.alias}` });
        }
        const stopping = agent => beforeStops && agent.state === 'blocked' && limited.some(r => r.account === account.alias && r.id === agent.id);
        for (const agent of list) {
          if (!loop.RUNNING.has(agent.state) || stopping(agent)) continue;
          const record = records.find(r => same(r) && r.account === account.alias && r.id && r.id === agent.id);
          if (record || (agent.name === row.session && sessions.inCheckout(checkout, agent))) {
            refuse('session-working', { detail: `${agent.name ?? record?.name ?? agent.id} is still ${agent.state} on ${ref}` });
          }
        }
      }
      return ownerDecision(dir, { ...flags, action: 'check' }, { stage, pr, beforeStops });
    };
    if (stage === 'refine' && (display.refineOwner === 'coordinator' || display.refineOwner === 'unknown' || assigned)) {
      if (pickup && assigned) refuse('decision-deferred', { detail: `Coordinator refinement was already requested for ${ref}` });
      if (display.refineOwner === 'unknown') refuse('refine-owner-unknown', { detail: selectOwner });
      if (s.paused) refuse('batch-paused', { detail: 'resume before requesting coordinator refinement' });
      if (pr || !dependenciesMet(live, new Map(onGithub.rows.map(r => [rowKey(r), r])), new Set())) refuse('row-inactive', { detail: 'refinement requires met dependencies and no current PR' });
      if (old.some(r => loop.RUNNING.has(r.state))) refuse('session-working', { detail: 'reconcile the existing refine worker first' });
      const tick = brief(loop.tick({ ...loopCtx(dir), refine: rowKey(row), claimPickup: pickup ? claimPickup : null }));
      if (tick.githubDown) refuse('github-unavailable', { tick });
      const current = ledgerOf(dir).rows.find(same);
      const [request] = refinements([current], events.judgments(dir), s.repo, display);
      const holds = current.labelHolds ?? (assigned && request ? launchHolds({ gh, repo, issue, prs: [row.pr, pr] }) : []);
      if (holds.length) refuse('hold-label', { detail: holds.join(', '), tick });
      if (request?.state === 'working') return { assignment: request.event.type, task: issue, receipt: request.event, tick };
      const reconciled = recoverInputRow(row, codex.records(dir).filter(same));
      if ([row, reconciled].some(r => current.status === r.status && current.next === r.next)) refuse('launch-refused', { detail: `${ref} has no current refinement request`, tick });
      return { reconciled: rowKey(current), status: current.status, next: current.next, tick };
    }
    if (!pr && (stage === 'review' || stage === 'merge')) refuse('no-pr', { detail: `${ref} has no pull request to ${stage}` });
    const onCodex = codex.usesCodex(s, stage);
    let prompt;
    try {
      if (stage !== 'review') prompt = stagePrompt({ stage, issue, pr, goal: facts.goal, codex: onCodex, settings: s, authorization: s.authorization, ledgerUrl: sourceUrl(s.repo, s.src) });
    } catch (e) { refuse('launch-refused', { detail: e.message }); }

    if (onCodex && (facts.pr || facts.verdict?.state !== 'ready' || facts.verdict.revision !== facts.task.revision)) {
      refuse('launch-refused', { detail: 'Codex implementation needs a current ready task awaiting its PR' });
    }
    const now = Date.now();
    const lockRepo = repo === s.repo ? undefined : repo;
    const beforeListing = stage === 'merge' && readJson(loop.lockFile(dir, lockRepo));
    const lists = new Map(s.accounts.map((a) => [a.alias, sessions.listAgents(cli(a))]));
    const st = readJson(join(dir, 'loop.json'), {});
    let expiredLock;
    if (stage === 'merge') {
      // A listed worker takes precedence over any earlier launch still registering.
      let unknown;
      for (const merge of st.failedMerges ?? []) {
        if ((merge.repo ?? s.repo) !== repo) continue;
        const list = lists.get(merge.account);
        if (lists.has(merge.account) && !Array.isArray(list)) {
          if (!same(merge)) unknown ??= `${merge.name} may still be running on ${merge.account}`;
          continue;
        }
        if (records.some(r => r.name === merge.name)) continue;
        const wait = list && loop.failedMergeWait(merge, list, checkout, now);
        if (wait?.running) refuse('session-working', { detail: `${merge.name} is still running on ${merge.account}` });
        if (wait) unknown ??= `${merge.name} may still be starting on ${merge.account}. Try again at ${wait.retryAt}.`;
        else if (beforeListing?.issue === merge.issue) {
          const holder = sameTask(s, { repo, issue: merge.issue });
          if (!records.some(r => holder(r) && r.stage === 'merge' && loop.RUNNING.has(r.state))) expiredLock = beforeListing;
        }
      }
      if (unknown) refuse('session-unknown', { detail: unknown });
      const matches = loop.mergeInCheckout(s, repo, v2);
      const recorded = new Set(records.map(r => r.name));
      for (const [alias, list] of lists) {
        const worker = Array.isArray(list) && list.find(x => !recorded.has(x.name) && loop.running(x) && matches(x));
        if (!worker) continue;
        if (beforeListing && beforeListing.issue !== issue) refuse('merge-lock-held', { lock: beforeListing });
        refuse('session-working', { detail: `${worker.name} is ${worker.state} on ${alias}` });
      }
    }
    const retiring = old.filter((r) => loop.RUNNING.has(r.state) && !limited.includes(r));
    // Codex needs no Claude account, but a relaunch can retire an earlier Claude worker of the same stage.
    const toCheck = onCodex ? s.accounts.filter((a) => retiring.some((r) => r.account === a.alias)) : s.accounts;
    const accounts = toCheck.map((a) => {
      const list = lists.get(a.alias);
      const auth = Array.isArray(list) && sessions.authStatus(cli(a));
      const metered = isMetered(auth, s.first_party_provider);
      const stopping = new Set(limited.filter((r) => r.account === a.alias).map((r) => r.id));
      return { alias: a.alias, loggedIn: auth?.loggedIn, metered, listedWorker: metered && hasListedWorker(list, stopping) };
    });
    // An explicit relaunch can retire a stuck record. A live metered worker must stop before its slot is reused.
    const held = retiring.find((r) => accounts.some((a) => a.alias === r.account && a.metered));
    if (held) refuse('session-working', { detail: `${held.name} holds its metered account: stop it and tick before relaunching` });
    const choice = onCodex ? { alias: null } : chooseAccount({
      accounts: stageAccounts(s, stage, accounts), order: s.account_order,
      snapshots: Object.fromEntries(s.accounts.map((a) => [a.alias, readSnapshot(a.dir, now)])),
      cooling: new Map(Object.entries(workerCooling(st.cooling, records, now))), usageCap: s.usage_cap,
      reviewUsageCap: stage === 'review' ? s.review_usage_cap : null, coordinatorAlias: base.header.alias, now,
      occupied: new Set(running.map((r) => r.account)),
    });
    const account = onCodex ? null : s.accounts.find((a) => a.alias === choice.alias) ?? refuse('no-account', {
      detail: stage === 'review' ? 'no eligible account for review' : 'every account is at its cap, cooling or logged out', ...choice });
    const taken = new Set([...records.map((r) => r.name), ...(st.failedMerges ?? []).map(r => r.name), ...base.rows.map((r) => r.session).filter(Boolean),
      ...[...lists.values()].flatMap((l) => (Array.isArray(l) ? l.map((x) => x.name) : []))]);
    if (stage === 'implement') for (const name of codex.otherManagedNames(dir, repo, issue)) taken.add(name);
    if (stage === 'merge') for (const name of loop.reportedMergeNames(judgments)) taken.add(name);
    const name = nextFreeName(sessionName({ abbr: loop.abbrOf(s, repo), stage, issue, pr }), taken); // D4: the row's repository's
    // The row's repository's one-merge lock (§9), claimed as the loop claims it: refused while another row or batch holds it.
    const holds = launchHolds({ gh, repo, issue, prs: [row.pr, pr] });
    if (holds.length) refuse('hold-label', { detail: holds.join(', ') });
    let run = {};
    if (stage === 'review') {
      try {
        run = reviewRun(stage, s, facts.pr.previousReview, { dir, fresh: flags['fresh-run'] });
        prompt = stagePrompt({ stage, pr, settings: s, rounds: run.rounds });
      } catch (e) { refuse('launch-refused', { detail: e.message }); }
    }
    const reader = codex.usageReader(dir, now);
    let selection;
    if (onCodex) {
      const cooling = st.codexCooling ?? {};
      try { selection = codex.chooseImplementation(s, () => reader(checkout), cooling, now); }
      catch (error) { refuse('launch-refused', { detail: error.message }); }
      if (selection.waitUntil !== undefined) refuse('no-account', { detail: codex.implementationWait(s, selection.waitUntil) });
    }
    if (pickup && limited.length) claimPickup(true);
    const lockHeld = () => refuse('merge-lock-held', { lock: readJson(loop.lockFile(dir, lockRepo), {}) });
    const claim = stage === 'merge' && (loop.claimLock(dir, issue, now, lockRepo, expiredLock, limited.length > 0) ?? lockHeld());
    const releaseLock = () => { if (claim) loop.undoClaim(dir, claim, lockRepo); };
    const startedAt = new Date(now).toISOString();
    // §12, R9: stop each limited worker before its replacement can take the slot.
    for (const r of limited) {
      const home = s.accounts.find((a) => a.alias === r.account);
      if (!(home && r.id && sessions.stop(cli(home), r.id))) { // by id only (C29); a lock it claimed stays, as in the loop
        writeJson(join(dir, 'sessions.json'), records); // the ones already stopped
        refuse('stop-failed', { detail: `${r.name} is limited and could not be stopped; launch again once it is` });
      }
      r.state = 'stopped'; // no endedAt yet: the next tick records its end and metrics
      r.limited ||= true;
    }
    if (limited.length) writeJson(join(dir, 'sessions.json'), records);
    if (claim && !loop.renewLock(dir, claim, lockRepo)) lockHeld();
    let nonStart;
    try { if (pickup) nonStart = claimPickup(); }
    catch (error) { releaseLock(); throw error; }
    const compaction = stageCompaction(s, onCodex);
    const { model, effort } = stageModels(s, stage);
    const rec = { name, stage, issue, ...(v2 && { repo }), pr, attempt: 1, account: choice.alias, id: null, sessionId: null, startedAt, endedAt: null, state: 'working', effort, autocompact: compaction.window ?? null };
    Object.assign(rec, run);
    if (stage === 'refine') rec.launchVerdict = verdictKey(facts);
    if (onCodex) Object.assign(rec, codex.attempt(dir, repo, issue, selection));
    if (slots.length) rec.slots = slots;
    writeJson(join(dir, 'sessions.json'), [...records, rec]); // R9: recorded before it launches, as the loop does
    const opts = { name, model, effort, compaction,
      mcp: s.mcp ?? 'none', scope: appendedScope({ stage, issue, settings: s, authorization: s.authorization, extra: s.extra, runId: rec.runId,
        previous: old.at(-1)?.name }), prompt };
    const launched = onCodex ? codex.launch(dir, checkout, rec, opts, facts) : sessions.launch({ ...cli(account), env: reviewEnvironment(s, stage, loop.abbrOf(s, repo)), cwd: checkout }, opts);
    if (launched.error) {
      // A pickup may have started. Keep its claim, pending session and any merge lock for reconciliation.
      if (pickup && !launched.notStarted) refuse('launch-failed', { detail: launched.error, session: name });
      if (stage === 'merge' && !launched.notStarted) loop.rememberFailedMerge(dir, st, rec);
      writeJson(join(dir, 'sessions.json'), records);
      if (launched.notStarted) releaseLock();
      refuse('launch-failed', { detail: launched.error, retryable: nonStart?.(name) });
    }
    writeJson(join(dir, 'sessions.json'), [...records.map((r) => (old.includes(r) && !ENDED.has(r.state) ? { ...r, state: 'stopped', endedAt: r.endedAt ?? startedAt } : r)),
      { ...rec, id: launched.id, compaction: onCodex ? launched.compaction : compaction }]);
    changeLedger(dir, (l) => Object.assign(l.rows.find(same), { status: STAGES[stage], pr, session: name, next: '',
      ...(stage === 'review' && run.runId !== facts.pr?.run && { reviewProgress: null }) }));
    events.appendEvent(dir, { type: 'launch', task: issue, ...(v2 && { repo }), stage, session: name, account: choice.alias,
      detail: rec.codex_usage ? { transport: 'codex', profile: rec.profile } : 'relaunched by the coordinator' }, now);
    return { launched: name, account: choice.alias, compaction: onCodex ? launched.compaction : compaction,
      tick: brief(loop.tick({ ...loopCtx(dir), readCodexUsage: reader })) };
  });
}

function handoverTarget(dir, s, requested) {
  const now = Date.now();
  const current = currentDir();
  const withLogin = (account) => {
    const auth = sessions.authStatus(cli(account));
    return { ...account, loggedIn: auth.loggedIn, metered: isMetered(auth, s.first_party_provider) };
  };
  if (requested !== undefined) {
    if (!requested) warn('handover needs a target account; nothing changed');
    const account = s.accounts.find((a) => a.alias === requested || resolve(a.dir) === resolve(expandHome(requested)));
    if (!account) warn(`${requested} is not a configured account (${s.accounts.map((a) => a.alias).join(', ')}); nothing changed`);
    if (resolve(account.dir) === current) warn(`${account.alias} is the current account; nothing changed`);
    const target = withLogin(account);
    if (!target.loggedIn) warn(`${target.alias} is not logged in; nothing changed`);
    const reading = !target.metered && readSnapshot(target.dir, now);
    if (reading && Math.max(reading.five ?? 0, reading.seven ?? 0) >= s.usage_cap) {
      target.warning = `${target.alias} usage (5h ${reading.five ?? '?'}%, 7d ${reading.seven ?? '?'}%) reached the ${s.usage_cap}% cap`;
    }
    return target;
  }
  const accounts = s.accounts.filter((a) => resolve(a.dir) !== current).map(withLogin);
  const choice = chooseAccount({ accounts, order: s.account_order, snapshots: Object.fromEntries(accounts.map((a) => [a.alias, readSnapshot(a.dir, now)])),
    cooling: new Map(Object.entries(readJson(join(dir, 'loop.json'), {}).cooling ?? {})), usageCap: s.usage_cap, now });
  return accounts.find((a) => a.alias === choice.alias)
    ?? warn("no eligible handover account. Check the other accounts' login, usage and cooling state");
}

// §13: choose before taking the lease so a refusal leaves the loop and ledger alone.
async function handover(dir, flags) {
  const s = settingsOf(dir);
  const target = handoverTarget(dir, s, flags.acct);
  return underLease(dir, () => {
    const cur = settingsOf(dir);
    invalidateWake(dir);
    if (!cur.paused) saveSettings(dir, { ...cur, paused: 'handover' }); // takeover lifts a handover's pause, never the owner's
    const old = loop.coordinatorDisplay(dir, s);
    const pausedTick = tickNow(dir);
    const unwritten = pausedTick.githubDown || existsSync(join(dir, 'ledger.next.md')) || readJson(join(dir, 'loop.json'), {}).regionProblem; // #202 F003: unread or unwritten
    if (unwritten) refuse(pausedTick.githubDown ? 'github-unavailable' : 'ledger-region', { detail: 'the ledger cannot name a successor; the batch is paused and its loop stopped', tick: pausedTick });
    const agents = Object.fromEntries(s.accounts.map(a => [a.alias, sessions.listAgents(cli(a))]));
    const launch = launchSuccessor({ dir, settings: s, route: ledgerOf(dir).header, display: old, agents, target,
      metered: target.metered, cli: cli(target) });
    if (launch.error) refuse('launch-failed', { detail: `${launch.error}; the batch is paused and its loop stopped`, tick: pausedTick });
    changeLedger(dir, l => l.log.push({ time: utc().slice(5), event: launch.line }));
    return { handedOver: target.alias, session: launch.name, id: launch.id, compaction: launch.compaction,
      ...(target.warning && { warning: target.warning }), tick: tickNow(dir) };
  }, { restart: false });
}

// §13: across machines, takeover works from the ledger and GitHub alone. A trusted source's region gives the rows,
// cap and merge; the authorization is never taken from GitHub alone (§11), and extra is not in the region.
function rebuild(text, settingWords) {
  const repo = currentRepo();
  const [owner, name] = repo.split('/');
  const cwd = checkoutRoot();
  const origin = originOf();
  if (origin?.toLowerCase() !== repo.toLowerCase()) refuse('checkout-missing', { detail: `${cwd} is not a checkout of ${repo} (its origin is ${origin ?? 'missing'}): run takeover in one` });
  const src = resolveSrc(text, repo);
  const login = ghJson(['api', 'user']).login;
  const source = readSource({ repo, src, gh });
  if (!TRUSTED.has(source.association) && !(src.kind === 'comment' && source.author === login)) {
    refuse('untrusted-source', { detail: `${sourceUrl(repo, src)} is by ${source.author || 'an unknown author'} (${source.association}): its ledger is not trusted` });
  }
  const { found, ledger } = regionOf(source.body, repo);
  const region = source.body.slice(found.start, found.end).replace(/\r\n/g, '\n');
  const { header, repos } = ledger;
  const others = (repos ?? []).filter((r) => !r.source);
  const args = settingArgs(settingWords);
  const fromLedger = ['cap', 'merge'].filter((k) => args[k] === undefined && header[k] != null);
  for (const k of fromLedger) args[k] = String(header[k]);
  const needsMerge = !!header.mergeClause && args.merge === undefined;
  if (needsMerge) args.merge = 'off';
  const { values, sources } = resolveSettings(args, env, batchFile, sharedDefaults);
  validateStageAccounts(values);
  if (needsMerge) sources.merge = 'needs-owner';
  for (const k of fromLedger) sources[k] = 'ledger';
  const dir = stateDir({ owner, repo: name, src }, env);
  const settings = settingsForDisk({ ...values, abbr: values.abbr ?? repos?.find((r) => r.source)?.abbr ?? deriveAbbr(name), repo, src, login, authorization: null, extra: null, paused: false, sources, cwd,
    ...(others.length && { repos: Object.fromEntries(others.map((r) => [r.repo, { abbr: r.abbr }])) }) });
  // #202 F033 (D14): takeover's locked step writes these; the other machine's sessions show as unknown through reconcile, and settings.json, which makes the directory a batch, comes last.
  const install = () => { writeAtomic(join(dir, 'ledger.last.md'), region); writeJson(join(dir, 'sessions.json'), []); writeJson(join(dir, 'settings.json'), settings); };
  return { staged: { s: savedSettings(JSON.parse(JSON.stringify(settings))), body: source.body, region, install }, rebuilt: dir, authorization: 'needs-owner', extra: 'unrecovered',
    ...(needsMerge && { merge: 'Choose merge=auto or merge=off with config. Merging is off until then.' }),
    detail: 'rebuilt from the region: the owner restores the authorization with config --authorization; extra could not be recovered',
    ...(others.length && { checkouts: 'needed', repos: others.map((r) => r.repo) }) };
}

async function takeover(flags, words) {
  let dir;
  let rebuilt = {}, staged;
  const { src, session, ...settingWords } = words;
  try { dir = locate(flags, words); } catch (e) {
    if (!(e instanceof Exit) || e.out.error !== 'no-batch' || !src || flags.batch) throw e;
    // §13: no local state means the last loop ran on another host, which cannot be checked from here.
    if (!flags.force) refuse('lease-foreign', { detail: 'this machine has no state for the batch, so its last loop ran on another host: pass --force to rebuild it here and take it over' });
    ({ staged, ...rebuilt } = rebuild(src, settingWords));
    dir = rebuilt.rebuilt;
  }
  if (!rebuilt.rebuilt && Object.keys(settingWords).length) bad('key=value settings apply only when takeover rebuilds a batch: change them with config');
  if (staged) process.chdir(staged.s.cwd); else enter(dir, 'takeover'); // #202 F037: every claude call runs in the checkout; currentDir keeps invokedIn
  const selection = randomUUID();
  let warnings = [], plan;
  const prepare = () => {
    const s = staged?.s ?? settingsOf(dir);
    let last = staged?.region; // #202 F030: the last written ledger, never the pending copy; absent only when the file does not exist
    try { last ??= readFileSync(join(dir, 'ledger.last.md'), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') refuse('ledger-region', { detail: `ledger.last.md could not be read (${e.code}): nothing changed. The owner makes it readable` }); }
    const local = parseLedger(last ?? '', s).ledger, route = loop.coordinatorOf(dir, local.header);
    const old = loop.coordinatorDisplay(dir, s);
    // #202: never a previous locator or alias, for any --coordinator value; the route only vouches for a key-shaped own name. D4: pool aliases only.
    const { identity, warnings: identityWarnings } = identityOf(flags, s.accounts, route.coordinator ?? coordinatorName(s), s.src, old.identity);
    const refineOwner = flags['refine-owner'] ?? (old.refineOwner === 'coordinator' || rebuilt.rebuilt ? 'unknown' : old.refineOwner ?? 'native');
    const account = accountInDir(s.accounts, identity.accountDir);
    const next = { alias: account?.alias ?? null, coordinator: identity.locator,
      metered: !!account && isMetered(sessions.authStatus(cli(account)), s.first_party_provider) };
    const summary = stageSummary(s, identity, refineOwner, !!identity.accountDir && next.metered);
    const { ledger, receipts, edit, body, found, unchanged } = decisionLedger(dir, s, staged?.body); // #202 F040: a rebuild validates the revision it installs
    if (local.decisions && !ledger.decisions) refuse('ledger-region', { detail: 'the source lacks the decision receipt that the last written ledger has: nothing changed. The owner restores it from ledger.last.md' }); // F030: never an empty history
    warnings = [...identityWarnings, ...handWrittenLines(body, found).map((n) =>
      `hand-written-coordinator-line: line ${n} of the source, outside the ledger region, names a coordinator or a Batch ledger heading; the owner can remove it if it is stale`)];
    // F035: the Active and Refine lines are replaced in place; only --refine-owner adds a Refine line to an Active header that has none (F044: converting a legacy Coordinator: line writes the full stage summary, Refine line included).
    const shape = ledger.summary?.map(line => {
      if (line.startsWith('Active coordinator:')) return summary[0];
      if (line.startsWith('- Refine:')) return summary[1];
      if (line.startsWith('- Claude usage cap ')) return summary.at(-1);
      return line;
    }) ?? summary;
    const add = !!flags['refine-owner'] && !shape.includes(summary[1]), header = region => coordinatorHeader(region, next, summary, add);
    if (add) shape.splice(1, 0, summary[1]);
    const routed = { ...ledger.header, coordinator: publicLocator(next.coordinator), alias: publicName(next.alias), metered: undefined }; // F020: as the marker reads back
    plan = { route, next, identity, refineOwner, header, unchanged, publish: edit({ ...receipts, active: digest(selection) }, header, { header: routed, summary: shape, routing: true }) };
  };
  // #202 D14: the one locked step, after takeLease's held/force check and before its lease write: nothing changes unless a rebuild's batch is still absent and the source reads as validated.
  const commit = () => {
    if (staged && existsSync(join(dir, 'settings.json'))) refuse('lease-held', { detail: 'another takeover installed this batch first: nothing changed. Run takeover again without key=value settings, which config changes' });
    if (!staged) prepare();
    plan.unchanged();
    staged?.install();
    return () => invalidateWake(dir); // #202 F042: the old thread's drain authority, once the new lease is written and before the new identity is published
  };
  const recordTakeover = () => {
    const { next, identity, refineOwner, header, publish } = plan;
    publish(); // with the receipt, as a tick may not write
    recordRoute(dir, next);
    saveDisplay(dir, { identity, refineOwner, selection });
    const s = settingsOf(dir); // as config may have left it since prepare
    if (s.paused === 'handover') saveSettings(dir, { ...s, paused: false });
    const pending = join(dir, 'ledger.next.md'), text = read(pending);
    if (text) writeAtomic(pending, header(text));
  };
  if (staged) prepare(); // before the state directory exists
  const joinHeld = (lease) => {
    if (lease.holder != null || !loopHere(lease, dir)
      || !lease.nonce || readJson(join(dir, 'loop-generation.json')) !== lease.nonce) return;
    commit()(); // the running loop's lease stays: its wake retires in this lock hold
    recordTakeover();
    return { selection, loop: { started: false, pid: lease.pid } };
  };
  const out = await underLease(dir, () => {
    recordTakeover();
    const r = loop.reconcile(loopCtx(dir));
    return { adopted: r.adopted, unknown: r.unknown, tick: brief(r) };
  }, { restart: false, force: !!flags.force, joinHeld, insideLock: commit, route: staged && plan.route }); // a rebuild's files are installed by commit
  if (out.loop) return { ...out, warnings };
  // §12: every account is checked here; the loop's hourly check keeps one that is not logged in from launching.
  warnings.push(...settingsOf(dir).accounts.filter((a) => !sessions.authStatus(cli(a)).loggedIn)
    .map((a) => `account ${publicName(a.alias) ?? 'unknown'} is not logged in: no session launches in it until it is (config shows its directory)`));
  return { ...rebuilt, ...out, selection, warnings, loop: startLoop(dir) };
}

// §14: stop the sessions this batch launched whose stage is finished and that are idle. Never a working or unknown
// session, the coordinator, or one it did not launch. The loop reads the new states on its next tick.
function clear(dir) {
  const s = settingsOf(dir);
  const l = ledgerOf(dir);
  const key = (x) => (l.version === 2 ? `${x.repo ?? s.repo}#${x.issue}` : x.issue); // #56: a record without `repo` is the source's
  const status = new Map(l.rows.map((r) => [key(r), r.status]));
  const finished = (rec) => status.get(key(rec)) === 'removed' || PIPELINE.indexOf(status.get(key(rec))) > PIPELINE.indexOf(STAGES[rec.stage]);
  const records = codex.records(dir);
  let stopped = 0;
  for (const a of s.accounts) {
    const list = sessions.listAgents(cli(a));
    if (!Array.isArray(list)) continue; // unreadable account: its sessions are unknown
    for (const rec of records.filter((r) => r.account === a.alias && finished(r))) {
      const agent = list.find((x) => (rec.id ? x.id === rec.id : x.name === rec.name && sessions.inCheckout(loop.checkoutOf(s, rec.repo ?? s.repo), x)));
      if (IDLE.has(agent?.state) && sessions.stop(cli(a), agent.id)) stopped++;
    }
  }
  return { stopped };
}

function status(dir) {
  const s = settingsOf(dir);
  const l = ledgerOf(dir);
  const lease = leaseOf(dir);
  const state = readJson(join(dir, 'loop.json'), {});
  const login = state.login ?? {};
  const usage = state.codexUsage;
  const reading = !usage ? 'none taken' : usage.error ? `no reading (${usage.error})`
    : usage.windows.map(w => `${w.name} ${w.usedPercent}%`).concat(usage.rateLimitReachedType || []).join(', ');
  const metered = alias => alias === l.header.alias ? l.header.metered : isMetered(login[alias], s.first_party_provider);
  const accountLabel = alias => alias != null && metered(alias) ? `${alias} metered` : alias;
  const now = Date.now();
  const warnings = [];
  for (const account of s.accounts ?? []) {
    if (metered(account.alias)) continue;
    const at = readSnapshot(account.dir, now)?.at;
    if (Number.isFinite(at) && now - at > 7 * 86_400_000) {
      warnings.push(`${account.alias} usage unknown (stale snapshot, over seven days old)`);
    }
  }
  const table = tableRows(l);
  const rollCall = { tasks: table.length };
  for (const r of l.rows) rollCall[r.status] = (rollCall[r.status] ?? 0) + 1;
  let lastTick = null;
  try { lastTick = statSync(join(dir, 'loop.json')).mtime.toISOString(); } catch { /* never ticked */ }
  return {
    dir, src: sourceUrl(s.repo, s.src), coordinator: l.header.coordinator, account: accountLabel(l.header.alias), account_order: s.account_order, rollCall, warnings,
    codexUsage: `Codex usage: ${reading}${usage ? ' at ' + usage.at : ''}`, codexCooling: state.codexCooling ?? {},
    rows: table.map(({ n, repo, issue, title, status: st, pr, session, next, line, reason, labelHolds }) =>
      line ? { n, line, reason, ...(labelHolds && { labelHolds }) } : { n, ...(labelHolds && { labelHolds }), ...(repo && { repo }), issue, title, status: st, pr, session, next }),
    sessions: codex.observedRecords(dir)
      .filter((r) => !ENDED.has(r.state)).map(({ name, stage, repo, issue, account, state, startedAt, transport, id, sessionId, pid, worktree, lastActivity }) =>
        ({ name, stage, ...(repo && { repo }), issue, account: accountLabel(account), state, startedAt, ...(transport === 'codex' && { transport, id, sessionId, pid, worktree, lastActivity }) })),
    pending: events.pendingCount(dir),
    loop: { pid: lease?.pid ?? null, host: lease?.host ?? null, alive: lease ? (lease.host === HOST ? events.pidAlive(lease.pid) : null) : false,
      lastTick, paused: !!s.paused, complete: !active(dir), unwritten: existsSync(join(dir, 'ledger.next.md')) },
  };
}

// §11: config re-records the owner's authorization and restores it as the region's line; no other text changes.
function setAuthorizationLine(s) {
  const { body } = readSource({ repo: s.repo, src: s.src, gh });
  const { found } = regionOf(body, s.repo);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.slice(found.start, found.end).split(eol);
  const at = lines.findIndex((l) => l.startsWith('Owner authorization'));
  if (at >= 0) lines[at] = s.authorization;
  else lines.splice(lines.findIndex((l) => /^(?:Batch|Coordinator):/.test(l)) + 1 || 1, 0, s.authorization);
  writeSource({ repo: s.repo, src: s.src, gh, body: body.slice(0, found.start) + lines.join(eol) + body.slice(found.end) });
}

// D5: `owner/repo=<dir>` pairs for repositories of the batch other than the source → the new settings.repos, or null.
function recordCheckouts(s, ledger, pairs) {
  if (!pairs.length) return null;
  const repos = structuredClone(s.repos ?? {});
  for (const p of pairs) {
    const m = /^([\w.-]+\/[\w.-]+)=(.+)$/.exec(p) ?? bad(`--checkout must be owner/repo=<dir>: ${p}`);
    const entry = (ledger.repos ?? []).find((r) => !r.source && r.repo.toLowerCase() === m[1].toLowerCase());
    if (!entry) bad(`--checkout names ${m[1]}, which is not a repository of this batch other than its source`);
    const cwd = m[2];
    if (!isAbsolute(cwd) || !existsSync(cwd)) refuse('checkout-missing', { repo: entry.repo, detail: `${cwd} is not an absolute path to an existing checkout of ${entry.repo}; nothing changed` });
    const origin = originOf(cwd);
    if (origin?.toLowerCase() !== entry.repo.toLowerCase()) refuse('checkout-origin', { repo: entry.repo, detail: `${cwd} is a checkout of ${origin ?? 'no origin'}, not of ${entry.repo}; nothing changed` });
    repos[entry.repo] = { ...repos[entry.repo], cwd, abbr: repos[entry.repo]?.abbr ?? entry.abbr };
  }
  return repos;
}

function configArgs(words) {
  return settingArgs(Object.fromEntries(Object.entries(words).filter(([key]) => SETTING_WORDS.includes(key) || ROLE_ACCOUNT_KEYS.includes(key))));
}

function config(dir, flags, words, settingsEnv) {
  const s = settingsOf(dir);
  const { from, extra } = words;
  const args = configArgs(words);
  const show = () => ({ settings: { ...Object.fromEntries([...SETTINGS.map((x) => x.key), 'extra', 'authorization', 'paused'].map((k) => [k, s[k] ?? null])),
    ...roleAccountSettings(s) }, sources: { ...s.sources, ...roleAccountSources(s) },
    ...(s.repos && { repos: s.repos }) });
  const otherEdits = extra !== undefined || flags.authorization !== undefined || flags.checkout;
  if (from === undefined && !Object.keys(args).length && !otherEdits) return show();
  const checkouts = recordCheckouts(s, ledgerOf(dir), flags.checkout ?? []); // checked before anything changes
  const { values, sources, changed } = resolveConfig(s, args, settingsEnv, batchFile, sharedDefaults, from !== undefined);
  validateStageAccounts(values, true);
  for (const k of changed) {
    if (!ROLE_ACCOUNT_KEYS.includes(k)) s[k] = values[k];
    s.sources[k] = k in args ? 'config' : sources[k];
  }
  if (changed.some((key) => ROLE_ACCOUNT_KEYS.includes(key))) s.roleAccounts = values.roleAccounts;
  if (extra !== undefined) s.extra = extra || null;
  if (flags.authorization !== undefined) s.authorization = authLine(flags.authorization);
  if (args.merge !== undefined || changed.includes('merge') || flags.authorization !== undefined) mergeGate(s);
  if (!changed.length && !otherEdits) return { changed, ...show() };
  if (flags.authorization !== undefined) setAuthorizationLine(s);
  if (checkouts) s.repos = checkouts;
  saveSettings(dir, s);
  if (extra !== undefined) changed.push('extra');
  if (flags.authorization !== undefined) changed.push('authorization');
  if (checkouts) changed.push('checkout');
  events.appendEvent(dir, { type: 'setting-change', detail: `config: ${changed.join(', ')}` });
  return { changed, ...show() };
}

function setup(flags, words) {
  const args = settingArgs(words);
  const { values } = resolveSettings(args, env, batchFile, sharedDefaults);
  const chosen = Object.fromEntries(Object.entries(args).map(([k, v]) => [SETTINGS.find((x) => x.key === k).env, v]));
  const picks = flags.acct ?? ['all'];
  const accounts = values.accounts.filter((a) => picks.some((p) => p === 'all' || p === a.alias || resolve(a.dir) === (p === 'this' ? currentDir() : resolve(expandHome(p)))));
  if (!accounts.length) refuse('no-account', { detail: `no configured account matches ${picks.join(', ')}` });
  const results = accounts.map(({ alias, dir }) => {
    const path = join(dir, 'settings.json');
    let settings;
    try { settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}; } catch { settings = null; }
    // Never applied over a settings.json that does not parse: the owner fixes it by hand first.
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { alias, path, error: 'settings.json is not a JSON object' };
    const { changes, next, chain } = planSetup({ settings, configDir: dir, env: chosen });
    const applied = !!flags.apply && changes.length > 0;
    if (applied) applySetup({ path, next, chain });
    return { alias, path, changes, applied };
  });
  if (results.some((r) => r.error)) throw new Exit(1, { error: 'unreadable-settings', accounts: results });
  return { accounts: results };
}

function start(dir) {
  const lease = leaseOf(dir);
  if (aliveHere(lease)) refuse('lease-held', { detail: `the loop already runs as pid ${lease.pid}`, lease });
  if (lease && lease.host !== HOST) foreign(lease);
  return startLoop(dir);
}

async function stop(dir, flags) {
  if (flags.attempt !== undefined) return underLease(dir, () => {
    const records = codex.records(dir);
    const rec = records.find((r) => r.transport === 'codex' && r.id === flags.attempt) ?? refuse('no-such-attempt');
    const stopped = codex.stop(dir, rec);
    writeJson(join(dir, 'sessions.json'), records);
    if (!stopped) refuse(rec.state === 'unknown' ? 'session-unknown' : 'stop-failed', { session: rec.name });
    return { stopped: rec.name, id: rec.id };
  });
  const lease = busyCommand(leaseOf(dir));
  if (!lease) return { stopped: false, detail: 'no loop holds the lease' };
  if (lease.host !== HOST) {
    if (!flags.force) foreign(lease);
    rmSync(join(dir, 'lease.json'), { force: true });
    return { stopped: true, host: lease.host };
  }
  if (!loopHere(lease, dir)) { // its pid is gone, or now another process's: drop the stale lease, signal nothing
    events.releaseLease(dir, lease.nonce);
    return { stopped: false, detail: `pid ${lease.pid} is not this batch's loop: its stale lease was dropped` };
  }
  // A loop still in its tick keeps the lease, so no second loop or takeover runs beside it; it releases it on exit.
  if (!(await stopLoop(lease, 10_000))) refuse('loop-busy', { detail: `the loop (pid ${lease.pid}) stops after its current tick and then releases the lease`, pid: lease.pid });
  events.releaseLease(dir, lease.nonce);
  return { stopped: true, pid: lease.pid, exited: true };
}

async function runLoop(dir) {
  // A tick is synchronous, so this handler only ever runs between ticks, when the state files are consistent.
  process.on('SIGTERM', () => {
    const lease = leaseOf(dir);
    if (lease?.pid === process.pid) events.releaseLease(dir, lease.nonce);
    print({ stopped: 'SIGTERM' });
    process.exit(0);
  });
  const r = await loop.run({ dir, gh, host: HOST, pid: process.pid,
    log: (t) => console.error(JSON.stringify({ at: new Date().toISOString(), ...brief(t), events: t.events.length })) });
  if (r.held || r.busy) refuse('lease-held', { lease: r.held ?? null });
  return r;
}

function decisionLedger(dir, s, given) {
  const target = { repo: s.repo, src: s.src, gh };
  const read = () => readSource(target).body;
  const body = given ?? read();
  const { found, ledger } = regionOf(body, s.repo);
  const region = body.slice(found.start, found.end);
  const line = ledger.decisions;
  const receipts = readReceipts(line) ?? refuse('decision-deferred', { detail: 'Unreadable decision receipts' });
  const unchanged = () => read() === body || refuse('decision-deferred');
  const edit = (next, updateHeader = region => region, want = {}) => {
    const updated = line ? region.replace(line, () => marker(next)) : region.replace(/\r?\n/, eol => eol + marker(next) + eol);
    const edited = updateHeader(updated), at = findRegion(edited), kept = ({ header, summary, decisions, routing, ...rest }) => JSON.stringify([rest, header, summary, decisions, routing]); // #202 F019, F020, F030: the whole parse, the header to `want`'s, and one receipt, this one
    const n = (l, t = edited) => t.split(/\r?\n/).filter((x) => (want.summary ? x.replace(/\s+/g, ' ').trimStart() : x).startsWith(l)).length; // #202 F020: for a takeover, a line that reads as `l` however it is indented or spaced (F046: as written for an owner decision)
    // #202 F020: one Active line, at most one Refine line and one routing marker in the region, each the one the parser reads in the header (want.summary, want.routing)
    const shaped = !want.summary || (n('Active coordinator:') === 1 && n('- Refine:') < 2 && n('- Refine:') === n('- Refine:', want.summary.join('\n')) && n('<!-- dev-batch:routing ') === 1);
    if (at?.start !== 0 || at.end !== edited.length || n('<!-- dev-batch:decisions ') !== 1 || !shaped || kept(regionOf(edited, s.repo).ledger) !== kept({ ...ledger, decisions: marker(next), ...want })) refuse('ledger-region', { detail: 'the receipt edit would change more than the ledger header, or a header line is missing, duplicated or misplaced: nothing changed' });
    return () => {
      unchanged();
      if (!writeSource({ ...target, body: spliceLedger(body, edited), was: body })) refuse('decision-deferred'); // #202 F045: its own node-ID lookup read another body
      if (want.summary ? read() !== spliceLedger(body, edited) : regionOf(read(), s.repo).ledger.decisions !== marker(next)) refuse('decision-deferred'); // #202 F041: a takeover's whole body, as submitted
      let last = '';
      try { last = readFileSync(join(dir, 'ledger.last.md'), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const header = text => parseLedger(text, { headerOnly: true }).prefix;
      const prior = header(last); // The loop compares these local rows with the owner's next edits.
      writeAtomic(join(dir, 'ledger.last.md'), prior == null ? edited : header(edited) + last.slice(prior.length));
    };
  };
  return { ledger, receipts, save: (next) => edit(next)(), edit, body, found, unchanged };
}

function ownerDecision(dir, { task, comment, action, fingerprint, selection, 'body-file': file }, pickup) {
  const s = settingsOf(dir);
  const base = ledgerOf(dir);
  const { repo, issue } = taskOf(task, s, base);
  const same = sameTask(s, { repo, issue });
  const id = positiveNumber(comment) || bad('--comment must be the source comment ID');
  if (!selection || selection !== loop.coordinatorDisplay(dir, s).selection) refuse('inactive-coordinator');
  const parent = { kind: 'issue', number: issue };
  const url = sourceUrl(repo, { kind: 'comment', parent, id });
  const key = digest(url.toLowerCase());
  if (!['check', 'shown', 'reply', 'interview', 'confirm'].includes(action)) bad('--action must be check, shown, reply, interview or confirm');
  const row = base.rows.find(same) ?? refuse('no-such-task');
  const defer = error => {
    writeAtomic(join(dir, recheckName(url)), url);
    refuse(error, { recheckScheduled: true });
  };
  const fresh = () => {
    const { ledger, receipts, save } = decisionLedger(dir, s);
    if (receipts.active !== digest(selection)) refuse('inactive-coordinator');
    if (receipts[key]?.picked) return null;
    const live = ledger.rows.find(same);
    if (!live || [row, live].some(r => ['removed', 'merged'].includes(r.status))) return null;
    if ([row, live].some(isHeld)) defer('decision-deferred');
    const linked = r => r?.status === 'owner' && r.next.toLowerCase().includes(`(${url.toLowerCase()})`);
    const last = parseLedger(read(join(dir, 'ledger.last.md')) ?? '', s).ledger.rows.find(same);
    if (live.status === 'queued' && linked(last)) return null;
    const latest = !linked(live) && events.judgments(dir).filter(e => e?.task === issue && (e.repo ?? s.repo) === repo
      && ['owner-question', 'owner-reply'].includes(e.type)).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
    if (latest?.type === 'owner-reply' || (receipts[key]?.mode === 'interview' && ![row, live].some(linked))) return null;
    if (!matchesAuthorization(s, ledger) || !coversTask(s, base, repo)) refuse('not-authorized');
    if (s.paused) defer('batch-paused');
    if (ghJson(['api', 'user']).login !== s.login) refuse('account-changed');
    const sessions = codex.records(dir).filter(same);
    if (sessions.some(r => !r.endedAt && !r.idleAt)) refuse('session-working');
    const raw = fetchFacts({ repo, issues: [issue], prs: live.pr ? [live.pr] : [], gh });
    const comments = raw.repository[`issue_${issue}`].comments;
    if (!comments || (raw.extra[issue] ?? comments.nodes).length !== comments.totalCount) refuse('github-unavailable');
    const { ownerQuestion: q, closedAs, labelHolds, pr } = issueFacts(raw, issue, { repo, login: s.login, pr: live.pr, sessions, gh });
    if (closedAs || q?.url?.toLowerCase() !== url.toLowerCase()) return null;
    if (labelHolds.length) defer('decision-deferred');
    // The loop flushes the queue before publishing its ledger update.
    if (![row, live].every(linked)) refuse('decision-deferred');
    if (pickup) {
      const stage = loop.askingStage(row, receipts[key], sessions);
      if (pickup.stage !== stage || row.session !== live.session || pickup.pr !== (pr?.number ?? null)
        || sessions.some(r => (loop.RUNNING.has(r.state) && !(pickup.beforeStops && r.state === 'limited')) || Date.parse(questionStart(r)) > Date.parse(q.at))) refuse('decision-deferred');
      if (![base, ledger].every(l => dependenciesMet(l.rows.find(same), new Map(l.rows.map(r => [rowKey(r), r])), new Set())))
        refuse('row-inactive');
    }
    return { ...q, attempt: receipts[key], reserve: attempt => save({ ...receipts, [key]: attempt }) };
  };
  if (pickup) {
    const q = fresh();
    if (!q || interview(q, s.login).status !== 'verified') refuse('decision-deferred');
    if (pickup.beforeStops) return;
    const picked = randomUUID();
    q.reserve({ ...q.attempt, picked });
    // Only a proven non-start can release this claim, once across hosts and restarts.
    return name => {
      const { receipts, save } = decisionLedger(dir, s);
      const attempt = receipts[key];
      if (attempt?.picked !== picked || attempt.retry || receipts.active !== digest(selection)) return false;
      save({ ...receipts, [key]: { ...attempt, picked: false, retry: name } });
      return true;
    };
  }
  return decision({ repo, parent, login: s.login, gh, fresh, action, fingerprint, input: file && readFileSync(file, 'utf8') });
}

async function waitEvents(dir, flags) {
  const timeoutSeconds = flags.timeout === undefined ? Infinity : /^\d+$/.test(flags.timeout) ? Number(flags.timeout) : bad('--timeout must be a whole number of seconds');
  if (flags.wake && timeoutSeconds !== 0) bad('--wake requires --timeout 0');
  const { selection } = flags;
  const r = flags.wake ? await drainWake(dir, env.CODEX_THREAD_ID, selection) : await events.wait(dir, { timeoutSeconds, host: HOST, selection });
  if (!r) {
    if (selection !== undefined && selection !== readJson(join(dir, 'coordinator-display.json'))?.selection) refuse('inactive-coordinator');
    refuse('stale-wake');
  }
  if (r.error) refuse(r.error);
  if (r.code === 3) throw new Exit(3, { timeout: true });
  events.appendEvent(dir, { type: 'wake', detail: r.events.map((e) => e.type).join(', ') });
  return { events: r.events };
}

// ---- Dispatch ----

const S = { type: 'string' };
const B = { type: 'boolean' };
const M = { type: 'string', multiple: true };
const IDENTITY_FLAGS = { coordinator: S, 'session-label': S, 'claude-account': M, 'codex-profile': S, 'refine-owner': S };
const FLAGS = {
  ask: {}, init: { ...IDENTITY_FLAGS, src: S, tasks: S, settings: S, authorization: S, checkout: M, 'repo-abbr': M }, setup: { acct: M, apply: B },
  add: { tasks: S, pos: S, hold: S, checkout: M, 'repo-abbr': M }, rm: { task: S, stop: B }, launch: { task: S, stage: S, comment: S, selection: S, 'fresh-run': B }, handover: { acct: S }, takeover: { ...IDENTITY_FLAGS, force: B },
  pause: {}, resume: {}, config: { authorization: S, checkout: M }, status: {}, clear: {}, start: {}, stop: { force: B, attempt: S }, run: {}, tick: {}, wait: { timeout: S, wake: B, selection: S },
  decision: { selection: S, task: S, comment: S, action: S, fingerprint: S, 'body-file': S },
  coordinators: { text: B }, wake: {}, 'wake-config': { socket: S, off: B, reconciled: B },
};
const SETTING_WORDS = [...SETTINGS.map((s) => s.key), ...Object.keys(BATCH_ALIASES), 'model_effort'];
const WORDS = { config: [...SETTING_WORDS, ...ROLE_ACCOUNT_KEYS, 'extra', 'from'], setup: SETTING_WORDS, takeover: SETTING_WORDS };
function setPaused(dir, paused) {
  saveSettings(dir, { ...settingsOf(dir), paused });
  events.appendEvent(dir, { type: 'setting-change', detail: paused ? 'paused' : 'resumed' });
  return { paused };
}
const HANDLERS = {
  decision: (dir, flags) => underLease(dir, () => ownerDecision(dir, flags)), add, rm, launch: launchStage, handover, takeover, clear, status, config, start, stop, run: runLoop, wait: waitEvents,
  'wake-config': async (dir, flags) => {
    try { return await configureWake(dir, flags); } catch (e) { refuse('wake-config', { detail: e.message }); }
  },
  pause: (dir) => setPaused(dir, true),
  resume: (dir) => setPaused(dir, false),
  tick: (dir) => underLease(dir, () => loop.tick({ ...loopCtx(dir), retryThreads: true })),
};

// Load the selected layers once, before entering the batch checkout. A named file supplies its own routing.
function loadSettings(from) {
  if (from === '') bad('from needs a settings file path');
  const selected = from === undefined ? env : { ...env, DEV_SKILLS_CONFIG: resolve(expandHome(from, env)) };
  const settings = readSettings(selected);
  batchFile = settings['dev-batch'];
  sharedDefaults = roleDefaults(settings, ['impl', 'reviewer', 'fixer']);
  if (Object.hasOwn(settings, LIMIT)) sharedDefaults[LIMIT] = settings[LIMIT];
  if (settings.accounts) sharedDefaults.accounts = settings.accounts;
  return selected;
}

async function main([sub, ...argv]) {
  if (sub === 'coordinators') {
    if (argv.length && (argv.length !== 1 || argv[0] !== '--text')) bad('coordinators takes only --text');
    const result = coordinators(batchStateRoot(env));
    if (!argv.length) return result;
    if (result.batches.length) process.stdout.write(coordinatorsText(result) + '\n');
    return;
  }
  if (sub === 'wake') {
    if (argv.length) bad('wake scans host-local state and takes no arguments');
    return scan(batchStateRoot(env));
  }
  if (!Object.hasOwn(FLAGS, sub ?? '')) bad(`expected a sub-command: ${Object.keys(FLAGS).join(', ')}`);
  if (sub === 'ask') {
    if (argv[0] === 'config' && argv[1] === '--batch') return ask(['config', ...argv.slice(3)], { batch: argv[2] || bad('ask --batch needs a directory') });
    return argv[0] === '--batch' ? ask(argv.slice(2).join(' '), { batch: argv[1] || bad('ask --batch needs a directory') }) : ask(argv.join(' '));
  }
  const located = Object.hasOwn(HANDLERS, sub);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: { ...FLAGS[sub], ...(located && { batch: S }) }, allowPositionals: true, strict: true, tokens: true });
  } catch (e) { bad(e.message); }
  const { values: flags, positionals } = parsed;
  for (const f of ['coordinator', 'session-label', 'codex-profile', 'refine-owner']) if (parsed.tokens.filter((t) => t.name === f).length > 1) bad(`--${f} may be given only once`);
  if (flags.coordinator !== undefined && !['claude', 'codex'].includes(flags.coordinator)) bad('--coordinator must be claude or codex');
  if (flags['codex-profile'] !== undefined && flags.coordinator !== 'codex') bad('--codex-profile needs --coordinator codex');
  if (flags['refine-owner'] !== undefined && !['coordinator', 'native'].includes(flags['refine-owner'])) bad('--refine-owner must be coordinator or native');
  const allowed = [...(WORDS[sub] ?? []), ...(located ? ['src', 'session'] : [])];
  const words = {};
  for (const word of positionals) {
    const i = word.indexOf('=');
    if (i < 1 || !allowed.includes(word.slice(0, i))) bad(`unexpected argument: ${word}`);
    words[word.slice(0, i)] = word.slice(i + 1);
  }
  const settingsEnv = loadSettings(words.from);
  if (sub === 'init') return init(flags);
  if (sub === 'setup') return setup(flags, words);
  if (sub === 'takeover') return takeover(flags, words); // it may rebuild a batch that is not here yet
  const dir = enter(locate(flags, words), sub);
  const invoke = () => HANDLERS[sub](dir, flags, words, settingsEnv);
  if (['config', 'pause', 'resume'].includes(sub)) return waitForCommandLock(dir, () => events.tryLeaseLock(dir, invoke));
  return invoke();
}

try {
  const result = await main(process.argv.slice(2));
  if (result !== undefined) print(result);
} catch (error) {
  const known = error instanceof Exit ? error
    : error instanceof InputError || error instanceof SettingsError ? new Exit(2, { error: 'usage', detail: error.message })
      : error instanceof GithubUnavailable ? new Exit(1, { error: 'github-unavailable', detail: error.message }) : null;
  if (!known) console.error(error?.stack ?? error);
  print(known?.out ?? { error: 'internal', detail: String(error?.message ?? error) });
  process.exitCode = known?.code ?? 1;
}
