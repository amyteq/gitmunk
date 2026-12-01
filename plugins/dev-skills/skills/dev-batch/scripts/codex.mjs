// Local lifecycle of a detached implement attempt. Only the batch writes sessions.json;
// the process that owns the child writes a separate journal for its immutable attempt ID.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./codex-worker.py', import.meta.url));
const journal = (dir, id) => join(dir, 'codex', `${id}.json`);
export const usesCodex = (s, stage) => stage === 'implement' && s.implement === 'codex';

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

export function attempt(dir, repo, issue, profile) {
  return { transport: 'codex', repo, profile: profile ?? null, id: randomUUID(), account: null,
    worktree: join(dir, 'worktrees', repo, String(issue)) };
}

export function launch(dir, checkout, rec, opts, facts) {
  // A repository-local executable must never run as the host launcher.
  const path = (process.env.PATH ?? '').split(delimiter).filter((entry) => isAbsolute(entry) && ![checkout, dir].some((root) => {
    try { const real = realpathSync(entry); return real === root || real.startsWith(root + sep); } catch { return true; }
  })).join(delimiter);
  const env = { ...process.env, PATH: path };
  const git = (args) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: checkout, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`Codex worktree: ${r.error?.message ?? r.stderr.trim()}`);
    return r.stdout.trim();
  };
  try {
    if (!existsSync(rec.worktree)) {
      mkdirSync(dirname(rec.worktree), { recursive: true });
      git(['worktree', 'add', '--detach', rec.worktree, 'HEAD']);
    }
    const root = realpathSync(rec.worktree);
    const dotGit = join(root, '.git');
    const pointer = lstatSync(dotGit).isFile() && /^gitdir: (.+)\n?$/.exec(readFileSync(dotGit, 'utf8'))?.[1];
    const admin = pointer && resolve(root, pointer);
    const common = realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
    if (root !== join(realpathSync(dir), 'worktrees', rec.repo, String(rec.issue))
      || !admin || dirname(admin) !== join(common, 'worktrees') || realpathSync(admin) !== admin
      || resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd()) !== dotGit) {
      return { error: 'the saved Codex worktree does not belong to the row checkout' };
    }
    rec.startHead = git(['-C', rec.worktree, 'rev-parse', 'HEAD']);
    rec.gitDir = admin;
    rec.commentId = facts.task.commentId;
    rec.revision = facts.task.revision;
    const r = spawnSync('python3', ['-I', worker], { cwd: checkout, env, encoding: 'utf8',
      input: JSON.stringify({ ...opts, taskBody: facts.taskBody, attempt: rec, journal: journal(dir, rec.id) }) });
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
    const fields = { pid, lastActivity, commentId, revision, startHead, gitDir, ...(sessionId && { sessionId }) };
    if (endedAt) return { ...fields, exitCode, signal, endedAt, handoff: data.handoff === true, state: exitCode === 0 || signal ? 'stopped' : 'failed' };
    const verified = data.boot === readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      && data.namespace === readlinkSync('/proc/self/ns/pid') && birth(pid) === data.birth
      && birth(data.supervisor) === data.supervisorBirth;
    return { ...fields, state: verified ? 'working' : 'unknown' };
  } catch { return { state: 'unknown' }; }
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
