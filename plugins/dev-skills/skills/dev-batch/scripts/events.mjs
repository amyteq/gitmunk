// The batch's file-based event log, the judgment queue `wait` drains, and the lease of the one detached loop.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { read, readJson } from './state.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0; // monotonic per process, so names never collide

export function appendEvent(dir, { type, task, repo, stage, session, account, detail }, now = Date.now()) {
  const event = { at: new Date(now).toISOString(), type, task, ...(repo && { repo }), stage, session, account, detail }; // #56: repo in a v=2 batch
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(event)}\n`);
  return event;
}

export function queueJudgment(dir, event, now = Date.now(), filename) {
  const full = appendEvent(dir, event, now);
  mkdirSync(join(dir, 'pending'), { recursive: true });
  const name = filename ?? `${String(now).padStart(13, '0')}-${String(seq++).padStart(8, '0')}.json`;
  const tmp = join(dir, 'pending', `${name}.tmp`); // invisible to wait until complete
  writeFileSync(tmp, JSON.stringify(full));
  renameSync(tmp, join(dir, 'pending', name));
  return full;
}

const pendingNames = (dir, folder = 'pending') => (existsSync(join(dir, folder)) ? readdirSync(join(dir, folder)).filter((n) => n.endsWith('.json')).sort() : []);
export const judgments = dir => ['pending', 'delivered'].flatMap(folder => pendingNames(dir, folder).map(name => readJson(join(dir, folder, name))));
export const pendingCount = (dir) => pendingNames(dir).length;
export const missingLoopEvent = { type: 'loop-not-running', detail: 'no live loop holds the lease of this active batch: run start, then report it to the owner' };

// Claims each file by renaming it into delivered/; a concurrent wait that loses the rename skips the file.
function claim(dir) {
  mkdirSync(join(dir, 'delivered'), { recursive: true });
  const events = [];
  for (const name of pendingNames(dir)) {
    const to = join(dir, 'delivered', name);
    try {
      renameSync(join(dir, 'pending', name), to);
      const event = JSON.parse(readFileSync(to, 'utf8'));
      const selected = event.type === 'coordinator-refine' || event.type === 'coordinator-reset';
      if (!selected || event.detail?.selection === readJson(join(dir, 'coordinator-display.json'))?.selection) events.push(event);
    } catch { /* claimed by another wait, or unreadable: skip, keep what is claimed */ }
  }
  return events.sort((a, b) => Number(a.type === 'owner-question') - Number(b.type === 'owner-question'));
}

// With `host`, every `checkMs` it also checks that a live loop holds the lease (I7): a loop killed by the OOM killer,
// a reboot or kill -9 writes no event, so wait raises one loop-not-running judgment for it, once per wait.
export async function wait(dir, { timeoutSeconds, pollMs = 1000, host, checkMs = 60_000, selection }) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let check = host ? Date.now() + checkMs : Infinity;
  for (;;) {
    if (selection !== undefined && selection !== readJson(join(dir, 'coordinator-display.json'))?.selection) {
      return { code: 1, error: 'inactive-coordinator' };
    }
    const events = claim(dir);
    if (events.length) return { code: 0, events };
    if (Date.now() >= deadline) return { code: 3 };
    if (Date.now() >= check) {
      if (loopMissing(dir, host)) {
        check = Infinity; // once per wait
        queueJudgment(dir, missingLoopEvent);
        continue;
      }
      check = Date.now() + checkMs;
    }
    await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 0), Math.max(check - Date.now(), 0)));
  }
}

const leasePath = (dir) => join(dir, 'lease.json');
const bootId = read('/proc/sys/kernel/random/boot_id')?.trim();

// The batch is active (no summary.json) and not paused, and no live process on this host holds its lease. Another
// host's lease cannot be checked from here, so it counts as held.
export function loopMissing(dir, host) {
  const settings = readJson(join(dir, 'settings.json'));
  if (!settings || settings.paused || existsSync(join(dir, 'summary.json'))) return false;
  const lease = readJson(leasePath(dir));
  return !lease || (lease.host === host && !pidAlive(lease.pid));
}

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// The loop holds lease.lock for its entire tick. Returns { busy: true } while the lock is held.
// Under the lock, returns { ok, nonce }, { held: lease }, or { joined } after joinHeld records
// a verified join. insideLock runs just before a new lease is written, and what it returns just after: takeover commits, then retires the old wake (#202 D14, F042).
// `holder: 'cli'` marks a short-lived batch.mjs command, which is never signalled to stop like the loop.
export function takeLease(dir, { pid, host, alias, coordinator, holder, now = Date.now(), force = false, insideLock, joinHeld }) {
  return tryLeaseLock(dir, () => {
    const held = readJson(leasePath(dir));
    if (held && (held.host === host ? pidAlive(held.pid) : !force)) {
      const joined = joinHeld?.(held);
      return joined ? { joined } : { held };
    }
    const after = insideLock?.();
    const nonce = randomUUID();
    const tmp = `${leasePath(dir)}.${nonce}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pid, host, alias, coordinator, holder, nonce, startedAt: new Date(now).toISOString() }));
    renameSync(tmp, leasePath(dir));
    after?.();
    return { ok: true, nonce };
  });
}

// Serialize a live tick with joined takeovers and settings edits. A slow live holder
// keeps the mutex through its GitHub calls and any coordinator launch.
export function tryLeaseLock(dir, work) {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'lease.lock');
  for (let tries = 0; ; tries++) {
    try { mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const owner = readJson(join(lock, 'pid'));
        const ownerBoot = bootId && read(join(lock, 'boot'));
        stale = Date.now() - statSync(lock).mtimeMs > 30_000 && ((ownerBoot && ownerBoot !== bootId) || !(owner && pidAlive(owner)));
      } catch { /* gone: retry */ }
      if (stale) rmSync(lock, { recursive: true, force: true });
      else return { busy: true };
      if (tries) return { busy: true };
    }
  }
  try {
    writeFileSync(join(lock, 'pid'), String(process.pid));
    if (bootId) writeFileSync(join(lock, 'boot'), bootId);
    return work();
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

export async function waitForLock(work, timeoutMs = Infinity) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const result = work();
    if (!result?.busy || performance.now() >= deadline) return result;
    await sleep(250);
  }
}

// Removes the lease only while it is still ours.
export function releaseLease(dir, nonce) {
  try { if (JSON.parse(readFileSync(leasePath(dir), 'utf8')).nonce === nonce) rmSync(leasePath(dir), { force: true }); } catch { /* none */ }
}
