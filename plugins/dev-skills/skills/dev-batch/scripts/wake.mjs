// Host-local Codex coordinator registration and model-free discovery.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { loopMissing, missingLoopEvent, pendingCount, pidAlive, queueJudgment, wait } from './events.mjs';
import { isUuid, readCoordinator, withServer } from './wake-server.mjs';
import { batchDirectories } from './config.mjs';

const COOLDOWN = 5 * 60_000;
const bindingFile = 'wake-binding.json';
const attemptFile = 'wake-attempt.json';

function read(dir, file) {
  try { return JSON.parse(readFileSync(join(dir, file), 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function save(dir, file, data) {
  const path = join(dir, file);
  const tmp = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data) + '\n');
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, path);
  // A host restart after submission must retain at least the pre-send uncertain record.
  const parent = openSync(dir, 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

// flock on the inherited open file description. The parent holds it through the RPC, and the kernel
// drops it on process exit. Keep the lock inode in place so a second caller always locks the same file.
function claim(dir, { wait = false } = {}) {
  const path = join(dir, 'wake.lock');
  // Manual transfers start requiring flock as soon as this file exists, even before a binding is saved.
  if (!existsSync(path) && spawnSync('flock', ['--version'], { stdio: 'ignore' }).status !== 0) {
    throw new Error('wake requires Linux flock');
  }
  const fd = openSync(path, 'a', 0o600);
  const lock = spawnSync('flock', [...(wait ? [] : ['-n', '-E', '75']), '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
  if (!lock.error && lock.status === 0) return fd;
  closeSync(fd);
  if (lock.status === 75) return null;
  throw new Error('wake requires Linux flock');
}

export function invalidateWake(dir) {
  // Existing manual batches need no timer, flock executable or wake files.
  if (!existsSync(join(dir, 'wake.lock')) && !existsSync(join(dir, bindingFile))) return;
  // A successful transfer must retire the binding before starting its successor. The RPCs holding
  // this lock have deadlines. Timer callers use nonblocking claims throughout the host scan.
  const fd = claim(dir, { wait: true });
  try { rmSync(join(dir, bindingFile), { force: true }); }
  finally { closeSync(fd); }
}

function leaseDefersWake(dir) {
  const lease = read(dir, 'lease.json');
  return lease && (lease.host !== hostname() || (lease.holder === 'cli' && pidAlive(lease.pid)));
}

function boundThread(dir, threadId) {
  const binding = read(dir, bindingFile);
  return isUuid(threadId) && binding?.host === hostname() && binding.threadId === threadId;
}

export async function drainWake(dir, threadId) {
  if (!existsSync(join(dir, bindingFile))) return null;
  const fd = claim(dir, { wait: true });
  try {
    if (!boundThread(dir, threadId)) return null;
    return await wait(dir, { timeoutSeconds: 0 });
  } finally { closeSync(fd); }
}

export async function configureWake(dir, flags, { threadId = process.env.CODEX_THREAD_ID, server = withServer } = {}) {
  const modes = [flags.socket !== undefined, flags.off, flags.reconciled].filter(Boolean);
  if (modes.length !== 1) throw new Error('choose one of --socket <absolute path>, --off or --reconciled');
  if (flags.off) { invalidateWake(dir); return { registered: false }; }
  const fd = claim(dir);
  if (fd === null) throw new Error('wake in progress; retry the coordinator change');
  try {
    if (flags.reconciled) {
      const attempt = read(dir, attemptFile);
      if (attempt?.status !== 'uncertain') throw new Error('no uncertain wake to reconcile');
      save(dir, attemptFile, { ...attempt, status: 'reconciled' });
      return { reconciled: true };
    }
    if (!isUuid(threadId) || !isAbsolute(flags.socket)) throw new Error('registration needs this Codex thread ID and an absolute local socket path');
    const settings = read(dir, 'settings.json');
    if (settings.paused === 'handover' || leaseDefersWake(dir)) throw new Error('batch lease is held by another host or command');
    const binding = { threadId, cwd: settings.cwd, socket: flags.socket, host: hostname() };
    return await server(binding, async (rpc, endpoint) => {
      await readCoordinator(rpc, binding); // registration normally runs inside an active coordinator turn
      await queued(rpc, threadId); // require the native queue before offering to end manual waiting
      save(dir, bindingFile, { ...binding, ...endpoint });
      return { registered: true };
    });
  } finally { closeSync(fd); }
}

async function queued(rpc, threadId) {
  const list = await rpc('thread/queue/list', { threadId, limit: 1 });
  if (!Array.isArray(list.data)) throw new Error('unrecognized server queue');
  return list.data.length > 0 || !!list.nextCursor;
}

function prompt(dir) {
  const quoted = "'" + dir.replaceAll("'", "'\\''") + "'";
  return `Run B wait --batch ${quoted} --timeout 0 --wake once with the installed dev-batch helper. Exit 3 or stale-wake ends this turn immediately. Handle the returned events under the batch skill's judgment and authorization rules. Handle other judgments first. For owner-question, reuse the linked comment under Asking the owner and use numbered chat if waiting could delay work. Never repost it. Begin only a new task question with <!-- dev-batch:owner issue=<N> --> and leave its row at 👤. Unless a deferred decision needs a bounded foreground retry, end this turn without re-arming wait.`;
}

function ensureOutageEvent(dir, clock) {
  if (!pendingCount(dir) && loopMissing(dir, hostname())) {
    const generation = read(dir, 'loop-generation.json') ?? 'legacy';
    const name = `loop-not-running-${isUuid(generation) ? generation : 'legacy'}.json`;
    if (!existsSync(join(dir, 'delivered', name))) queueJudgment(dir, missingLoopEvent, clock(), name);
  }
}

async function wakeBatch(dir, clock, server) {
  const fd = claim(dir);
  if (fd === null) return { status: 'deferred', reason: 'wake in progress' };
  try {
    const binding = read(dir, bindingFile);
    if (!binding || binding.host !== hostname()) return { status: 'unbound' };
    const settings = read(dir, 'settings.json');
    if (!settings || settings.paused === 'handover' || settings.cwd !== binding.cwd || !isUuid(binding.threadId)) {
      return { status: 'deferred', reason: 'batch binding mismatch' };
    }
    if (leaseDefersWake(dir)) return { status: 'deferred', reason: 'batch lease is held by another host or command' };
    ensureOutageEvent(dir, clock);
    const last = read(dir, attemptFile);
    if (last?.status === 'uncertain') return { status: 'uncertain' };
    if (!pendingCount(dir)) return { status: 'empty' };
    const startedAt = clock();
    if (last && startedAt - last.startedAt < COOLDOWN) return { status: 'cooldown' };
    const attempt = { startedAt, threadId: binding.threadId, messageId: randomUUID() };
    const record = (status, more = {}) => {
      save(dir, attemptFile, { ...attempt, status, ...more });
      return { status, ...more };
    };
    record('checking');
    let submitting = false;
    try {
      return await server(binding, async (rpc) => {
        const { threadId } = binding;
        if (await queued(rpc, threadId)) return record('deferred', { reason: 'server has queued input' });
        if (await readCoordinator(rpc, binding) !== 'idle') return record('deferred', { reason: 'thread busy' });
        if (!boundThread(dir, threadId) || leaseDefersWake(dir) || !pendingCount(dir)) return record('skipped');
        // Write before sending. A crash on either side of send is ambiguous until a human reconciles it.
        const input = [{ type: 'text', text: prompt(dir) }];
        record('uncertain');
        submitting = true;
        // The server dispatches queued input with start-if-idle. An intervening Desktop turn runs first.
        const { queuedSubmission } = await rpc('thread/queue/add', { threadId, clientUserMessageId: attempt.messageId, input });
        if (typeof queuedSubmission?.id !== 'string' || !queuedSubmission.id || queuedSubmission.clientUserMessageId !== attempt.messageId) {
          return { status: 'uncertain' };
        }
        return record('submitted', { receipt: queuedSubmission.id });
      });
    } catch (err) {
      if (submitting) return { status: 'uncertain' };
      return record('deferred', { reason: err.message });
    }
  } finally { closeSync(fd); }
}

export async function scan(root, { clock = Date.now, server = withServer } = {}) {
  const dirs = batchDirectories(root).filter((dir) => existsSync(join(dir, bindingFile)));
  const batches = await Promise.all(dirs.map(async (dir) => {
    try { return { dir, ...await wakeBatch(dir, clock, server) }; }
    catch (err) { return { dir, status: 'deferred', reason: err.message }; }
  }));
  return { batches };
}
