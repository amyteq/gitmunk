// Local lifecycle of a detached implement attempt. Only the batch writes sessions.json;
// the process that owns the child writes a separate journal for its immutable attempt ID.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import { addIssueWorktree, issueWorktree } from '../../../scripts/worktree.mjs';
import { LIMIT_DIAGNOSTIC, RATE_LIMIT, codexHome, profileRoutes, profileWait, readCodexUsage, resolveCodex, selectProfile } from '../../../scripts/codex-profiles.mjs';
import { fileURLToPath } from 'node:url';
import { batchDirectories, batchStateRoot } from './config.mjs';
import { publicProfileNames } from './summary.mjs';
import { isUuid } from './wake-server.mjs';

const worker = fileURLToPath(new URL('./codex-worker.py', import.meta.url));
const threadHelper = fileURLToPath(new URL('./codex-thread.py', import.meta.url));
const journal = (dir, id) => join(dir, 'codex', `${id}.json`);
export const usesCodex = (s, stage) => stage === 'implement' && s.impl === 'codex';

// Restore any attempt missing from the session index, including across a takeover. An unreadable record refuses the read.
export function records(dir) {
  const index = join(dir, 'sessions.json');
  const rows = existsSync(index) ? JSON.parse(readFileSync(index, 'utf8')) : [];
  const attempts = join(dir, 'codex');
  if (!existsSync(attempts)) return rows;
  const known = new Set(rows.filter((r) => r.transport === 'codex').map((r) => r.id));
  const restored = [];
  for (const file of readdirSync(attempts)) {
    if (!file.endsWith('.json') || known.has(file.slice(0, -5))) continue;
    const { attempt } = JSON.parse(readFileSync(join(attempts, file), 'utf8'));
    if (!attempt || file !== `${attempt.id}.json`) throw new Error('unreadable Codex attempt journal');
    restored.push(attempt);
  }
  return restored.length ? [...rows, ...restored].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)) : rows;
}

// Parentheses cannot occur in a profile name, so a named profile never shares the default's cooldown.
export const coolingKey = profile => profile ?? '(default)';

export function implementationWait({ impl_profile: profile, codex_usage_cap: cap }, until) {
  if (Array.isArray(profile)) return profileWait(publicProfileNames(profile), cap, until);
  const label = profile == null ? 'default Codex profile' : `Codex profile ${publicProfileNames([profile])[0]}`;
  return `The ${label} hit a rate limit. Retry at ${new Date(until).toISOString()}`;
}

export function chooseImplementation(settings, read, cooling, now) {
  const profile = settings.impl_profile;
  if (!Array.isArray(profile)) {
    const key = coolingKey(profile);
    if (Object.hasOwn(cooling, key) && cooling[key] > now) return { waitUntil: cooling[key] };
    return { profile: profile ?? null };
  }
  const routes = profileRoutes(profile, codexHome(process.env), { batch: true });
  const { usage, reason, ...choice } = selectProfile(routes, settings.codex_usage_cap, read, cooling, now);
  return { ...choice, codex_usage: { ...usage, reason } };
}

// Shared by every row in one tick, including its terminal observations and retries.
export function usageReader(dir, now) {
  let reading;
  return checkout => {
    if (!reading) {
      const env = hostEnvironment(dir, checkout);
      reading = readCodexUsage(resolveCodex(env.PATH, env).exe, env, now);
    }
    return reading;
  };
}

export function attempt(dir, repo, issue, selection) {
  return { transport: 'codex', managedThread: true, repo, ...selection, id: randomUUID(), account: null,
    worktree: issueWorktree(dir, repo, issue) };
}

export function otherManagedNames(dir, repo, issue) {
  return batchDirectories(batchStateRoot(process.env)).filter((peer) => peer !== dir && !existsSync(join(peer, 'summary.json'))
    && existsSync(issueWorktree(peer, repo, issue))).flatMap((peer) => records(peer)
    .filter((r) => r.managedThread && r.repo === repo && r.issue === issue && !r.archived).map((r) => r.name));
}

function hostEnvironment(dir, checkout) {
  // A repository-local executable must never run as the host launcher.
  const path = (process.env.PATH ?? '').split(delimiter).filter((entry) => isAbsolute(entry) && ![checkout, dir].some((root) => {
    try { const real = realpathSync(entry); return real === root || real.startsWith(root + sep); } catch { return true; }
  })).join(delimiter);
  return { ...process.env, PATH: path };
}

export function launch(dir, checkout, rec, opts, facts) {
  const env = hostEnvironment(dir, checkout);
  const git = (args) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: checkout, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`Codex worktree: ${r.error?.message ?? r.stderr.trim()}`);
    return r.stdout.trim();
  };
  try {
    const wt = addIssueWorktree({ batch: dir, repo: rec.repo, issue: rec.issue, path: rec.worktree }, git);
    rec.startHead = wt.head;
    rec.gitDir = wt.gitDir;
    rec.commentId = facts.task.commentId;
    rec.revision = facts.task.revision;
    const r = spawnSync('python3', ['-I', worker], { cwd: checkout, env, encoding: 'utf8',
      input: JSON.stringify({ ...opts, node: process.execPath,
        limitPatterns: { event: RATE_LIMIT.source, stderr: LIMIT_DIAGNOSTIC.source },
        taskBody: facts.taskBody, attempt: rec, journal: journal(dir, rec.id) }) });
    if (r.error) return { error: r.error.message };
    if (r.status !== 0) return { error: 'Codex launcher requires Linux and Python 3.11 or newer' };
    // A lost acknowledgement cannot establish that nothing started. Reconcile the recorded attempt on the next tick.
    try { return JSON.parse(r.stdout); } catch { return { id: rec.id }; }
  } catch (error) { return { error: error.message }; }
}

const birth = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ')[19];
export function observe(dir, rec) {
  if (rec.endedAt && Object.hasOwn(rec, 'exitCode')) return { state: rec.state };
  if (!rec.id || !/^[0-9a-f-]{36}$/.test(rec.id)) return { state: 'unknown' };
  try {
    const data = JSON.parse(readFileSync(journal(dir, rec.id), 'utf8'));
    if (data.id !== rec.id) return { state: 'unknown' };
    const { pid, lastActivity, sessionId, exitCode, signal, endedAt } = data;
    const { commentId, revision, startHead, gitDir } = data.attempt;
    const fields = { pid, lastActivity, ...(data.attempt.compaction && { compaction: data.attempt.compaction }), commentId, revision, startHead, gitDir, ...(sessionId && { sessionId: rec.sessionId || sessionId }),
      ...(data.named && { named: true }), ...(data.renameError && { renameError: data.renameError }),
      ...(data.stopRequested && { stopRequested: true }), ...(data.identityError && { identityError: data.identityError }),
      ...(sessionId && rec.sessionId && sessionId !== rec.sessionId && { identityError: 'ambiguous native thread IDs' }) };
    if (endedAt) return { ...fields, exitCode, signal, endedAt, ...(data.rateLimitSign && { rateLimitSign: true }),
      handoff: data.handoff === true, state: exitCode === 0 || signal ? 'stopped' : 'failed' };
    const verified = data.boot === readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      && data.namespace === readlinkSync('/proc/self/ns/pid') && birth(pid) === data.birth
      && birth(data.supervisor) === data.supervisorBirth;
    return { ...fields, state: verified ? 'working' : 'unknown' };
  } catch { return { state: 'unknown' }; }
}

export function threadIdentityError(rec) {
  if (rec.identityError) return rec.identityError;
  if (!isUuid(rec.sessionId)) return 'missing or invalid native thread ID';
  return isUuid(rec.id) ? null : 'invalid Codex attempt ID';
}

// Checking provider state recovers an archive whose acknowledgement was lost.
export function manageThread(dir, checkout, rec, operation) {
  const result = spawnSync('python3', ['-I', threadHelper, operation, journal(dir, rec.id), rec.id, rec.name, rec.sessionId],
    { env: hostEnvironment(dir, checkout), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
  if (result.status !== 0) return result.error?.message || result.stdout?.trim() || 'thread helper failed';
  return null;
}

export function observedRecords(dir) {
  return records(dir).map((rec) => rec.transport === 'codex' ? { ...rec, ...observe(dir, rec) } : rec);
}

export function stop(dir, rec) {
  Object.assign(rec, observe(dir, rec));
  if (rec.state === 'unknown') return false;
  if (rec.state !== 'working') return true;
  writeFileSync(join(dir, 'codex', `${rec.id}.stop`), '', { mode: 0o600 });
  const delay = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 60; i++) {
    Atomics.wait(delay, 0, 0, 50);
    Object.assign(rec, observe(dir, rec));
    if (rec.endedAt) return true;
  }
  return false;
}
