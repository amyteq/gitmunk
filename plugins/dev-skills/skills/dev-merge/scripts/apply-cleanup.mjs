// Collect, plan and apply /dev-merge cleanup (AC-5). Project settings may allow-list only this script
// for deletions, so it re-validates: `apply` collects and plans again and runs only the
// removals present in both the saved plan and the fresh plan. Commands run in-process or in one
// child process without a shell. Exit 0 done, 1 stopped, 2 did not run.
//
//   node "${CLAUDE_SKILL_DIR}/scripts/apply-cleanup.mjs" plan  --pr N --mode stale|own|none --out DIR
//   node "${CLAUDE_SKILL_DIR}/scripts/apply-cleanup.mjs" apply --plan DIR/plan.json
import { readSettings } from '../../../scripts/settings.mjs';
import { prWorktreeRoot, underPrDirectory } from '../../../scripts/worktree-layout.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inside, planCleanup } from './check-merge.mjs';

// Ignored output that is deleted with its worktree, and scratch that is moved out first. SKILL.md step 5 names every entry.
// Any other ignored file (temp/, outputs/, private/, .env …) keeps its worktree.
export const REBUILDABLE = ['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'node_modules', '.venv', 'venv', '*.pyc', '*.pyo', '*.pyd',
  '.DS_Store', 'dist/', 'build/', '.next/', '.astro/', '.turbo/', '.cache/', 'coverage/', 'test-results/', 'playwright-report/', '*.tsbuildinfo',
  '.claude/.cc-writes/'];
export const SCRATCH = ['.local/'];
// Never rebuildable or scratch, whatever DEV_MERGE_REBUILDABLE and DEV_MERGE_SCRATCH name, at any depth and in any letter case.
export const PROTECTED = ['.env', '.env.*', '.claude/settings.local.json'];

const segment = (glob, flags) => new RegExp(`^${glob.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, flags);
const pattern = (text, flags = '') => ({ text, dir: text.endsWith('/'), segments: text.replace(/\/$/, '').split('/').map((part) => segment(part, flags)) });

/** Whether a pattern names a Git status entry or a directory above it; a directory entry ends in `/`. */
export function matches(p, entry) {
  const parts = entry.replace(/\/$/, '').split('/');
  for (let at = 0; at + p.segments.length <= parts.length; at += 1) {
    const end = at + p.segments.length;
    if (p.segments.every((re, j) => re.test(parts[at + j])) && (!p.dir || end < parts.length || entry.endsWith('/'))) return true;
  }
  return false;
}

/** The repository's patterns from DEV_MERGE_REBUILDABLE and DEV_MERGE_SCRATCH; a refused entry is skipped with one warning. */
export function listsFrom(env = process.env, warn = (line) => console.error(line)) {
  const file = readSettings(env)['dev-merge'] ?? {};
  const read = (name, key) => {
    const value = env[name] ?? file[key] ?? '';
    if (!value.trim()) return [];
    return value.split(',').map((entry) => entry.trim()).filter((entry) => {
      const why = !entry ? 'empty'
        : entry.startsWith('/') ? 'absolute'
        : /\.\.|\*\*|!|\\/.test(entry) ? 'contains .., **, ! or \\'
        : entry.replace(/\/$/, '').split('/').some((part) => part === '' || part === '*') ? 'a segment is empty or only *'
        : '';
      if (why) warn(`dev-merge: ${name} entry ${JSON.stringify(entry)} skipped (${why})`);
      return !why;
    }).map((entry) => pattern(entry));
  };
  return { rebuildable: read('DEV_MERGE_REBUILDABLE', 'rebuildable'), scratch: read('DEV_MERGE_SCRATCH', 'scratch') };
}

const BUILT_IN = {
  rebuildable: REBUILDABLE.map((text) => pattern(text)),
  scratch: SCRATCH.map((text) => pattern(text)),
  // A case-insensitive filesystem opens `.ENV` as `.env`.
  protected: PROTECTED.map((text) => pattern(text, 'i')),
  // A link with such a name may lead to a protected file: `out/.claude -> config` makes out/config/settings.local.json one.
  protectedParents: PROTECTED.filter((text) => text.includes('/')).map((text) => pattern(text.slice(0, text.lastIndexOf('/') + 1), 'i')),
};
let fromEnv;
const repositoryLists = () => (fromEnv ??= listsFrom());
const named = (patterns, entry) => patterns.some((p) => matches(p, entry));
const guarded = (path, link) => named(BUILT_IN.protected, path) || (link && named(BUILT_IN.protectedParents, `${path}/`));
// A scratch entry is moved even when a rebuildable list names it too, so a doubly named path is never deleted.
const isScratch = (entry, lists) => named(BUILT_IN.scratch, entry) || named(lists.scratch, entry);
const kindOf = (entry, lists) => (isScratch(entry, lists) ? 'scratch'
  : named(BUILT_IN.rebuildable, entry) || named(lists.rebuildable, entry) ? 'rebuildable' : 'other');

/**
 * Searches a directory entry at any depth without following links: null when unreadable, `keep` when it holds a protected
 * name, else the scratch below it that moves out before the directory goes (none inside a directory that moves whole).
 */
function scan(root, dir, lists, moving) {
  let items;
  try { items = readdirSync(join(root, dir), { withFileTypes: true }); } catch { return null; }
  const scratch = [];
  for (const item of items) {
    const child = `${dir}${item.name}${item.isDirectory() ? '/' : ''}`;
    if (guarded(child, item.isSymbolicLink())) return { keep: true, scratch };
    const moves = !moving && isScratch(child, lists);
    if (moves) scratch.push(child);
    if (!item.isDirectory()) continue;
    const found = scan(root, child, lists, moving || moves);
    if (found === null || found.keep) return found;
    scratch.push(...found.scratch);
  }
  return { keep: false, scratch };
}

const run = (cmd, args, options = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...options });
function read(cmd, args) {
  const result = run(cmd, args);
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${(result.stderr || '').trim()}`);
  return result.stdout;
}
const quote = (value) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);
export const commandText = (argv) => argv.map(quote).join(' ');

export function parseWorktrees(porcelain) {
  return porcelain.split('\n\n').filter((block) => block.trim()).map((block) => {
    const fields = Object.fromEntries(block.split('\n').map((line) => [line.split(' ')[0], line.slice(line.indexOf(' ') + 1)]));
    return { path: fields.worktree, head: fields.HEAD, branch: fields.branch?.replace(/^refs\/heads\//, '') ?? null, locked: 'locked' in fields };
  });
}

// The sandbox mounts placeholders as character devices; they are not the owner's files.
const placeholder = (path, entry) => lstatSync(join(path, entry.slice(3))).isCharacterDevice();

/** Tracked changes, or untracked files other than the sandbox's character-device placeholders. */
export function dirtyOf(path, git = run) {
  const result = git('git', ['-C', path, 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (result.status !== 0) return null;
  for (const entry of result.stdout.split('\0').filter(Boolean)) {
    if (!entry.startsWith('?? ')) { if (/^[ MADRCUT!]{2} /.test(entry)) return true; continue; }
    try { if (!placeholder(path, entry)) return true; } catch { return null; }
  }
  return false;
}

/**
 * A worktree's ignored entries: null when unknown, else `keep` (an entry that is neither rebuildable nor scratch, or a
 * protected name, also anywhere inside a rebuildable or scratch directory, or any ignored entry beside a committed link
 * named like a protected path) and the `scratch` paths to move out before removing it, scratch below a rebuildable directory included.
 */
export function ignoredEntries(path, git = run, lists = repositoryLists()) {
  const result = git('git', ['-C', path, 'status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all']);
  if (result.status !== 0) return null;
  const scratch = [];
  let removing = false;
  for (const line of result.stdout.split('\0').filter((item) => item.startsWith('!! '))) {
    const entry = line.slice(3);
    let stat;
    try { stat = lstatSync(join(path, entry)); } catch { return null; }
    if (stat.isCharacterDevice()) continue; // a sandbox placeholder
    removing = true;
    const kind = kindOf(entry, lists);
    if (kind === 'other' || guarded(entry, stat.isSymbolicLink())) return { keep: true, scratch };
    const inside = entry.endsWith('/') ? scan(path, entry, lists, kind === 'scratch') : { keep: false, scratch: [] };
    if (inside === null) return null;
    if (inside.keep) return { keep: true, scratch };
    if (kind === 'scratch') scratch.push(entry);
    scratch.push(...inside.scratch);
  }
  if (!removing) return { keep: false, scratch };
  // Links are not followed, and Git lists a committed `.claude -> dist/config` only in the index, not beside `!! dist/`;
  // the listing of an index of some 10,000 files outgrows the default 1 MiB output buffer.
  const index = git('git', ['-C', path, 'ls-files', '-s', '-z'], { maxBuffer: Infinity });
  if (index.status !== 0) return null;
  return { keep: index.stdout.split('\0').some((line) => line.startsWith('120000 ') && guarded(line.slice(line.indexOf('\t') + 1), true)), scratch };
}

/** Ignored files that removing the worktree as it is would delete: anything but rebuildable output and placeholders. */
export function ignoredOf(path, git = run, lists = repositoryLists()) {
  const found = ignoredEntries(path, git, lists);
  return found && (found.keep || found.scratch.length > 0);
}

const isAncestor = (sha, main) => Boolean(sha) && run('git', ['merge-base', '--is-ancestor', sha, main]).status === 0;

/** The immediate entries of a directory, or null when it cannot be read. */
const entriesOf = (path) => { try { return readdirSync(path).map((name) => join(path, name)); } catch { return null; } };

/** Only cwds count for worktrees. Review phases can name a run solely in their arguments.
 * Never write process paths or command lines to the inventory. */
export function busyPaths(proc = '/proc') {
  const cwds = [], paths = [], commands = [];
  let pids;
  try {
    // Inside the sandbox's PID namespace other sessions' processes are invisible.
    if (!/(^|\/)(systemd|init)$/.test(readFileSync(join(proc, '1/cmdline'), 'utf8').split('\0')[0])) return null;
    pids = readdirSync(proc);
  } catch { return null; }
  for (const pid of pids.filter((name) => /^\d+$/.test(name))) {
    const dir = join(proc, pid);
    try { cwds.push(readlinkSync(join(dir, 'cwd'))); } catch { /* exited or not ours */ }
    for (const link of [join(dir, 'root'), ...(entriesOf(join(dir, 'fd')) ?? [])]) {
      try { paths.push(readlinkSync(link)); } catch { /* closed or not ours */ }
    }
    try { commands.push(readFileSync(join(dir, 'cmdline'), 'utf8')); } catch { /* exited or not ours */ }
  }
  return { cwds, paths, commands };
}

// The temporary folder is already canonical. A replacement link anywhere above a run disqualifies it.
function reviewParent(path) {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && stat.uid === process.getuid() && realpathSync(path) === path;
  } catch { return false; }
}

const recordText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** One regular record must link this run to the PR. Only unanimous records authorize removal. */
function reviewRun(path, inv, used) {
  let stat;
  try { stat = lstatSync(path); } catch { return null; }
  if (!stat.isDirectory() && !stat.isSymbolicLink()) return null;
  const root = prWorktreeRoot(inv.mainCheckout);
  let linked = false, mismatch = false;
  // Read through a run link only to decide whether to report it. A record link never counts.
  for (const file of entriesOf(path) ?? []) {
    if (!file.endsWith('.record.json')) continue;
    let record;
    try {
      if (lstatSync(file).isFile()) record = JSON.parse(recordText.decode(readFileSync(file)));
    } catch { /* unreadable or malformed */ }
    const wt = record?.worktree;
    const namesPr = typeof wt === 'string' && !wt.includes('\0') && wt === join(root, basename(wt)) && underPrDirectory(wt, root, inv.pr.number);
    if (namesPr) linked = true;
    if (!namesPr || record.run_id !== basename(path)) mismatch = true;
  }
  if (!linked) return null;
  // A command can name the run through a different link to the temporary folder.
  const runPath = join('dev-review-pr', basename(path));
  const reason = !stat.isDirectory() ? 'not-a-directory'
    : stat.uid !== process.getuid() ? 'other-owner'
    : mismatch ? 'records-mismatch'
    : !used ? 'process-check-unavailable'
    : used.cwds.some((p) => inside(p, path)) || used.paths.some((p) => inside(p, path)) ||
      used.commands.some((cmd) => cmd.includes(runPath)) ? 'busy'
    : null;
  return { path, reason };
}

export function reviewRuns(inv, used, folders = [tmpdir(), '/tmp']) {
  const parents = new Set();
  for (const folder of folders) {
    try { parents.add(join(realpathSync(folder), 'dev-review-pr')); } catch { /* absent */ }
  }
  const runs = [];
  for (const parent of parents) {
    if (!reviewParent(parent)) continue;
    for (const path of entriesOf(parent) ?? []) {
      const run = reviewRun(path, inv, used);
      if (run) runs.push(run);
    }
  }
  return runs;
}

export function collect({ pr, mode }) {
  const repo = read('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
  const info = JSON.parse(read('gh', ['pr', 'view', String(pr), '--repo', repo, '--json', 'number,state,headRefName,headRefOid,isCrossRepository']));
  const defaultBranch = read('gh', ['repo', 'view', repo, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name']).trim();
  const main = read('gh', ['api', `repos/${repo}/commits/${defaultBranch}`, '--jq', '.sha']).trim();
  const prs = JSON.parse(read('gh', ['pr', 'list', '--repo', repo, '--state', 'all', '--limit', '400', '--json', 'number,state,headRefName,headRefOid']));
  const prsByName = {};
  const prsByHead = {};
  for (const item of prs) {
    prsByName[item.headRefName] ??= { number: item.number, state: item.state };
    prsByHead[item.headRefOid] ??= { number: item.number, state: item.state };
  }
  const commonDir = realpathSync(resolve(read('git', ['rev-parse', '--git-common-dir']).trim()));
  const worktrees = parseWorktrees(read('git', ['worktree', 'list', '--porcelain']));
  const mainCheckout = worktrees[0].path;
  const top = run('git', ['rev-parse', '--show-toplevel']).stdout.trim();
  const sessionWorktree = top && top !== mainCheckout ? top : null;
  const used = busyPaths();
  const check = used ? 'ok' : 'unavailable';
  const scratchRoot = (process.env.TMPDIR ?? '/tmp').replace(/\/$/, '');
  // The name alone never decides: the plan also needs to see whether the entry is a directory and what it holds.
  const scratch = readdirSync(scratchRoot, { withFileTypes: true }).filter((entry) => new RegExp(`^pr${pr}(?![0-9])`).test(entry.name))
    .map((entry) => ({ path: join(scratchRoot, entry.name), directory: entry.isDirectory() }));
  const branches = read('git', ['for-each-ref', 'refs/heads', '--format=%(refname:short) %(objectname)']).split('\n').filter(Boolean)
    .map((line) => { const [name, head] = line.split(' '); return { name, head, ancestorOfMain: isAncestor(head, main), containedInPr: isAncestor(head, info.headRefOid) }; });
  const remote = run('gh', ['api', `repos/${repo}/branches/${encodeURIComponent(info.headRefName)}`, '--jq', '.commit.sha']);
  const ignored = Object.fromEntries(worktrees.map((wt) => [wt.path, existsSync(wt.path) ? ignoredEntries(wt.path) : null]));
  return {
    repo, commonDir, mode, main, mainMissing: run('git', ['cat-file', '-e', `${main}^{commit}`]).status !== 0, defaultBranch, mainCheckout, sessionWorktree, scratchRoot, processCheck: check,
    pr: { number: info.number, state: info.state, headRefName: info.headRefName, headRefOid: info.headRefOid, sameRepo: !info.isCrossRepository },
    prsByName, prsByHead, branches, remoteHead: remote.status === 0 ? remote.stdout.trim() || null : null,
    worktrees: worktrees.map((wt) => ({
      ...wt,
      dirty: existsSync(wt.path) ? dirtyOf(wt.path) : null,
      hasIgnored: ignored[wt.path] && ignored[wt.path].keep,
      scratchEntries: ignored[wt.path]?.scratch ?? [],
      busy: used?.cwds.some((cwd) => inside(cwd, wt.path)) ?? false,
      ancestorOfMain: isAncestor(wt.head, main),
      containedInPr: isAncestor(wt.head, info.headRefOid), // needs pull/<n>/head fetched; false when absent
    })),
    scratch: scratch.map((dir) => ({ ...dir, entries: dir.directory ? entriesOf(dir.path) : null })),
    runDirs: mode === 'none' ? [] : reviewRuns({ mainCheckout, pr: info }, used),
  };
}

/** The owner command for each removal. Scratch, run directories and moves run in-process. */
export function commandFor(item, inv) {
  switch (item.kind) {
    case 'move': return ['mv', item.target, item.destination];
    case 'worktree': return ['git', 'worktree', 'remove', item.target];
    case 'local-branch': return ['git', 'branch', '-D', item.target];
    // The lease makes the push refuse when the branch moved past the inventoried head.
    case 'remote-branch': return ['git', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push', `--force-with-lease=refs/heads/${item.target}:${item.head}`, `https://github.com/${inv.repo}.git`, '--delete', item.target];
    // rmdir refuses a directory that is not empty, so nothing inside it is ever deleted along with it.
    case 'scratch': return ['rmdir', item.target];
    case 'run-dir': return ['rm', '-rf', item.target];
    default: return null;
  }
}

export function ownerCommand(item, inv) {
  const argv = commandFor(item, inv);
  return argv ? commandText(argv) : null;
}

// Anything but a definite ENOENT, a dangling link included, counts as taken.
const taken = (path) => { try { lstatSync(path); return true; } catch (error) { return error.code !== 'ENOENT'; } };

export function execute(item, inv, sh = run, rename = renameSync, { inspect = busyPaths, remove = rmSync } = {}) {
  const argv = commandFor(item, inv);
  const record = { kind: item.kind, target: item.target, command: ownerCommand(item, inv) };
  if (item.kind === 'move') {
    const moved = { ...record, destination: item.destination, worktree: item.worktree };
    // rename(2) would replace an empty directory or a file at the destination, so an existing one keeps the scratch where it is.
    if (taken(item.destination)) return { ...moved, exit: null, reason: 'scratch-destination-exists' };
    // One rename and no copy fallback: when it fails, as across filesystems (EXDEV), nothing has been deleted.
    try { mkdirSync(dirname(item.destination), { recursive: true }); rename(item.target, item.destination); }
    catch (error) { return { ...moved, exit: error.code ?? 'error', reason: 'scratch-move-failed', detail: error.message }; }
    return { ...moved, exit: 0 };
  }
  try {
    if (item.kind === 'run-dir') {
      // Git and /proc can take time. Check the parent, entry and records after those reads.
      const used = inspect();
      const list = sh('git', ['worktree', 'list', '--porcelain']);
      const dir = reviewParent(dirname(item.target)) && reviewRun(item.target, inv, used);
      if (!dir) return { ...record, exit: null, reason: 'replanned-away' };
      if (dir.reason) return { ...record, exit: null, reason: dir.reason };
      const trees = list.status === 0 && !list.error ? parseWorktrees(list.stdout) : [];
      if (trees[0]?.path !== inv.mainCheckout || trees.some((wt) => !wt.path)) return { ...record, exit: null, reason: 'state-unknown' };
      if (trees.some((wt) => inside(wt.path, item.target))) return { ...record, exit: null, reason: 'holds-kept-worktree' };
      // Keep the records for the next plan if removing another entry fails.
      try {
        for (const name of readdirSync(item.target)) {
          if (!name.endsWith('.record.json')) remove(join(item.target, name), { recursive: true, force: true });
        }
        remove(item.target, { recursive: true });
      } catch (error) { return { ...record, exit: error.code ?? 'error', detail: error.message }; }
      return { ...record, exit: 0 };
    }
    if (item.kind === 'scratch') {
      // Never recursive: a file created after the inventory keeps the directory instead of being deleted with it.
      try { rmdirSync(item.target); } catch (error) {
        if (error.code === 'ENOENT') return { ...record, exit: 0 }; // already gone, with the worktree that was this directory
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
        return { ...record, exit: null, reason: 'holds-other-files' };
      }
      return { ...record, exit: 0 };
    }
    const result = sh(argv[0], argv.slice(1));
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-400);
    return { ...record, exit: result.status ?? 'signal', detail: output };
  } catch (error) {
    return { ...record, exit: 'error', detail: error.message };
  }
}

/** The results to record when the whole `apply` is refused: the owner reruns it, so the re-validation stays in the helper. */
export function deniedResults(plan, planPath) {
  const rerun = commandText(['node', fileURLToPath(import.meta.url), 'apply', '--plan', planPath]);
  return [...plan.remove.map((item) => unrun(item, { exit: 'denied' })), { kind: 'all', target: planPath, exit: 'denied', command: rerun }];
}

const key = (item) => `${item.kind}\0${item.target}`;
// A move that did not run keeps its destination, so the closeout still names where the scratch was to go.
const unrun = ({ kind, target, destination }, fields) => ({ kind, target, ...(destination && { destination }), ...fields });

export function apply(saved, fresh, inv, exec = execute) {
  // A plan copied to another checkout must not delete that repository's same-named branches or worktrees.
  if (!saved.repo || !saved.commonDir || saved.repo.toLowerCase() !== String(inv.repo).toLowerCase() || saved.commonDir !== inv.commonDir) {
    throw new Error(`the plan was made for ${saved.repo ?? 'an unknown repository'} at ${saved.commonDir ?? 'unknown Git storage'}, not this checkout`);
  }
  // Walk the fresh plan in its order and run only items the saved plan also lists, so a saved plan can only
  // narrow what runs, never change a target or the lease.
  const planned = new Set(saved.remove.map(key));
  const now = new Set(fresh.remove.map(key));
  const results = [];
  const removed = (path) => results.some((done) => done.kind === 'worktree' && done.target === path && done.exit === 0);
  const removing = (path) => planned.has(key({ kind: 'worktree', target: path })) || planned.has(key({ kind: 'exit-worktree', target: path }));
  // Moves run first, so each worktree's moves already have a result here; one that did not succeed keeps the worktree.
  const unmoved = (path) => fresh.remove.filter((move) => move.kind === 'move' && move.worktree === path)
    .map((move) => results.find((done) => done.kind === 'move' && done.target === move.target) ?? { exit: null }).find((done) => done.exit !== 0);
  for (const item of fresh.remove) {
    if (!planned.has(key(item)) || (item.kind === 'move' && !removing(item.worktree))) {
      // A run that became idle has its original skip reason below.
      if (item.kind === 'run-dir' && saved.skip.some((skip) => key(skip) === key(item))) continue;
      results.push(unrun(item, { exit: null, reason: 'not-in-saved-plan' }));
      continue;
    }
    const kept = item.kind === 'worktree' || item.kind === 'exit-worktree' ? unmoved(item.target) : null;
    if (kept) { results.push({ kind: item.kind, target: item.target, exit: null, reason: kept.reason ?? 'scratch-move-failed' }); continue; }
    if (item.kind === 'exit-worktree') { results.push({ kind: item.kind, target: item.target, exit: null, reason: 'exit-worktree' }); continue; }
    // A directory goes only when every worktree inside it, the session one included, was removed in this run.
    const keptInside = inv.worktrees.some((wt) => inside(wt.path, item.target) && !removed(wt.path));
    if ((item.kind === 'scratch' || item.kind === 'run-dir') && keptInside) { results.push({ kind: item.kind, target: item.target, exit: null, reason: 'holds-kept-worktree' }); continue; }
    results.push(exec(item, inv));
  }
  for (const item of saved.remove) if (!now.has(key(item))) {
    const changed = item.kind === 'run-dir' && fresh.skip.find((skip) => key(skip) === key(item));
    results.push(unrun(item, { exit: null, reason: changed?.reason ?? 'replanned-away' }));
  }
  return [...results, ...saved.skip.map((item) => ({ ...item, exit: null }))];
}

/**
 * The second pass after ExitWorktree keeps the first pass's outcomes: a re-planned item reports its latest
 * execution outcome (a skip never hides an earlier execution), and the session worktree counts as removed once the
 * fresh inventory no longer lists it.
 */
export function mergeResults(prior, latest, inv) {
  const ran = new Set(prior.filter((item) => item.exit !== null).map(key));
  latest = latest.filter((item) => item.exit !== null || !ran.has(key(item)));
  const seen = new Set(latest.map(key));
  const exited = (item) => item.kind === 'exit-worktree' && item.exit === null && item.reason === 'exit-worktree' &&
    !inv.worktrees.some((wt) => wt.path === item.target);
  return [...prior.filter((item) => !seen.has(key(item))).map((item) => (exited(item) ? { kind: item.kind, target: item.target, exit: 0 } : item)), ...latest];
}

const invoked = () => {
  try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
};
export function cleanupCli([command, ...rest], gather = collect) {
  const flags = Object.fromEntries(rest.flatMap((value, index) => (value.startsWith('--') ? [[value.slice(2), rest[index + 1]]] : [])));
  try {
    repositoryLists();
    if (command === 'plan' && /^[1-9]\d*$/.test(flags.pr ?? '') && ['stale', 'own', 'none'].includes(flags.mode) && flags.out) {
      const dryRun = rest.includes('--dry-run');
      // Scratch moves into the plan directory, so plan and apply derive the same destinations.
      const inv = { ...gather({ pr: Number(flags.pr), mode: flags.mode }), moveRoot: join(resolve(flags.out), 'moved') };
      if (inv.pr.state !== 'MERGED' && !dryRun) { console.error(`PR #${flags.pr} is ${inv.pr.state}; cleanup runs only after the merge`); process.exitCode = 1; }
      else {
        const plan = planCleanup(inv);
        mkdirSync(flags.out, { recursive: true });
        writeFileSync(join(flags.out, 'inventory.json'), `${JSON.stringify(inv, null, 2)}\n`);
        writeFileSync(join(flags.out, 'plan.json'), `${JSON.stringify({ pr: inv.pr.number, mode: inv.mode, dryRun, ...plan, denied: deniedResults(plan, resolve(flags.out, 'plan.json')) }, null, 2)}\n`);
        console.log(JSON.stringify({ ok: true, dryRun, remove: plan.remove.length, skip: plan.skip.length, processCheck: inv.processCheck, plan: join(flags.out, 'plan.json') }));
      }
    } else if (command === 'apply' && flags.plan) {
      const saved = JSON.parse(readFileSync(flags.plan, 'utf8'));
      if (saved.dryRun) throw new Error('a dry-run plan is never applied');
      if (!Number.isInteger(saved.pr) || saved.pr < 1 || !['stale', 'own', 'none'].includes(saved.mode) || !Array.isArray(saved.remove) || !Array.isArray(saved.skip)) {
        throw new Error('the plan file is not one that plan wrote');
      }
      const prior = flags.previous ? JSON.parse(readFileSync(flags.previous, 'utf8')) : null; // read before anything is removed
      if (prior && !Array.isArray(prior)) throw new Error('--previous is not a results file');
      const inv = { ...gather({ pr: saved.pr, mode: saved.mode }), moveRoot: join(dirname(resolve(flags.plan)), 'moved') };
      if (inv.pr.state !== 'MERGED') throw new Error(`PR #${saved.pr} is ${inv.pr.state}`);
      const latest = apply(saved, planCleanup(inv), inv);
      const results = prior ? mergeResults(prior, latest, inv) : latest;
      const out = flags.plan.replace(/plan\.json$/, 'results.json');
      writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
      const failed = results.filter((item) => item.exit !== 0 && item.exit !== null).length;
      console.log(JSON.stringify({ ok: !failed, results: out, done: results.filter((item) => item.exit === 0).length, failed }));
      process.exitCode = failed ? 1 : 0;
    } else {
      console.error('Usage: apply-cleanup.mjs plan --pr N --mode stale|own|none --out DIR | apply --plan DIR/plan.json [--previous FILE]');
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`apply-cleanup ${command}: ${error.message}`);
    process.exitCode = 2;
  }
}

if (invoked()) cleanupCli(process.argv.slice(2));
