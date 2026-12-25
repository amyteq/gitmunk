// The adapter for background Claude Code sessions: launch, list, stop, logs, login check, transcript lookup.
// One account (config directory) per call; spawns argument arrays, never a shell.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { backgroundArgs, callClaude, launchClaude, launchReceipt } from '../../../scripts/session.mjs';
import { limitCooling, statedReset } from './accounts.mjs';
import { pidAlive } from './events.mjs';
export { listAgents } from '../../../scripts/session.mjs';

// C29, §14: a session listed under a batch's name is the batch's only when it runs in the batch's checkout (or a worktree
// under it): names alone collide across repositories that share an account and an abbreviation.
export function inCheckout(checkout, agent) {
  if (!checkout || typeof agent?.cwd !== 'string' || !agent.cwd) return false;
  const rel = relative(checkout, agent.cwd);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function batchOptions(options) {
  return { ...options, autocompact: options.compaction ? options.compaction.window : options.autocompact, permissionMode: 'auto', remoteControl: true, slashCommand: true };
}

export const launchArgs = (options) => backgroundArgs(batchOptions(options));
export function launch(ctx, options) {
  const env = { ...process.env, ...ctx.env };
  const result = launchClaude({ ...ctx, env }, batchOptions(options));
  const receipt = launchReceipt(result);
  if (result.code === null && ['ENOENT', 'EACCES', 'E2BIG'].includes(result.error?.code)) receipt.notStarted = true;
  return receipt;
}

export const stop = (ctx, id) => callClaude(ctx, ['stop', id]).code === 0;
export const readLogs = (ctx, id) => callClaude(ctx, ['logs', id]);
export const logs = (ctx, id) => readLogs(ctx, id).stdout ?? '';

export function waitForExit(pid, { timeoutMs = 30_000, intervalMs = 100, alive = pidAlive } = {}) {
  const deadline = performance.now() + timeoutMs;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  while (alive(pid)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    Atomics.wait(delay, 0, 0, Math.min(intervalMs, remaining));
  }
  return true;
}

export function resume(ctx, { id, sessionId }, message) {
  // Any extra option asks Claude to start a copy instead of waking the stopped session.
  const result = callClaude(ctx, ['--bg', '--resume', sessionId, '--', message]);
  if (result.error || result.code !== 0) return false;
  const out = stripVTControlCharacters(result.stdout ?? '');
  const receipts = [...out.matchAll(/^backgrounded · ([a-f0-9]{8})(?: · [^\r\n]*)?\r?$/gm)];
  if (receipts.length !== 1) return false;
  const resumed = receipts[0][1];
  if (resumed === id) return true;
  stop(ctx, resumed);
  return false;
}

export function authStatus(ctx) {
  const r = callClaude(ctx, ['auth', 'status', '--json']);
  if (r.code === 0) {
    try {
      const { loggedIn, apiProvider } = JSON.parse(r.stdout);
      return { loggedIn: loggedIn === true, apiProvider: typeof apiProvider === 'string' ? apiProvider.trim() : null };
    } catch { /* unreadable auth status */ }
  }
  return { loggedIn: false, apiProvider: null };
}

export function transcriptPath(configDir, sessionId) {
  const root = join(configDir, 'projects');
  if (!existsSync(root)) return null;
  for (const slug of readdirSync(root)) {
    const p = join(root, slug, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function textLines(value) {
  if (typeof value === 'string') return value.split(/\r\n|\r|\n/);
  return value && typeof value === 'object' ? Object.values(value).flatMap(textLines) : [];
}

// Walk backward through the last turn with user/assistant activity. Only bookkeeping may
// follow its end. An undecodable record bounds the evidence, even if it looks like metadata.
export function workerGraceStop(dir, sessionId, now) {
  if (typeof sessionId !== 'string' || !sessionId || /[/\\]/.test(sessionId)) return null;
  let bytes;
  try {
    const path = transcriptPath(dir, sessionId);
    if (!path) return null;
    bytes = readFileSync(path);
  } catch { return null; }
  const turn = [];
  let ended = false, activity = false, note, noteOffset;
  // A final newline terminates the last record. Every interior line must decode to an entry.
  for (let pos = bytes.at(-1) === 10 ? bytes.length - 1 : bytes.length; pos > 0;) {
    const start = bytes.lastIndexOf(10, pos - 1) + 1;
    const line = bytes.subarray(start, pos);
    pos = start - 1;
    let entry;
    try { entry = JSON.parse(utf8.decode(line)); } catch { break; }
    if (typeof entry?.type !== 'string') break;
    if (entry.type === 'system' && entry.subtype === 'turn_duration') {
      if (activity) break;
      ended = true;
      turn.length = 0;
    } else {
      if (entry.type === 'user' || entry.type === 'assistant') {
        if (!ended) return null;
        activity = true;
        if (!note && entry.type === 'user' && entry.isMeta === true && entry.usageLimitNote) {
          note = entry;
          noteOffset = start;
        }
      }
      if (ended) turn.push(entry);
    }
  }
  if (!note) return null;
  let identity = note.uuid;
  if (typeof identity !== 'string' || !identity) {
    identity = 1;
    for (let i = bytes.indexOf(10); i >= 0 && i < noteOffset; i = bytes.indexOf(10, i + 1)) identity++;
  }
  const stamp = typeof note.timestamp === 'string' ? Date.parse(note.timestamp) : NaN;
  const at = Number.isFinite(stamp) ? stamp : null;
  const limits = turn.reverse().flatMap(textLines).filter(line => /hit your [^\n]*limit/i.test(line));
  return { key: JSON.stringify([sessionId, identity]), at, reset: statedReset(limits.join('\n'), at ?? now) };
}

// Look up only the notice selected from this session's log. Later work and file modification times
// cannot date an earlier reset. Older listings or missing transcripts fall back to the tick time.
function limitTimestamp(configDir, sessionId, message) {
  if (typeof sessionId !== 'string' || !/^\w[\w-]*$/.test(sessionId)) return null;
  const normalize = text => text.toLowerCase().replace(/\s+/g, ' ').trim();
  const target = normalize(message);
  try {
    const path = transcriptPath(configDir, sessionId);
    if (!path) return null;
    for (const line of readFileSync(path, 'utf8').split('\n').reverse()) {
      if (!/hit your /i.test(line)) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!['assistant', 'user'].includes(entry?.type) || entry.isSidechain || entry.agentId || (entry.sessionId ?? sessionId) !== sessionId) continue;
      const content = entry.message?.content;
      const blocks = Array.isArray(content) ? content : [content];
      const output = entry.type === 'user' ? blocks.filter(b => b?.type === 'tool_result').flatMap(b => b.content) : blocks;
      const matches = output.some(block => {
        const text = typeof block === 'string' ? block : block?.type === 'text' && block.text;
        if (typeof text !== 'string') return false;
        const notice = normalize(text);
        return entry.isApiErrorMessage ? notice.includes(target) : notice.replace(/^you['’]ve /, '').startsWith(target);
      });
      if (matches) {
        const time = Date.parse(entry.timestamp);
        return Number.isFinite(time) ? time : null;
      }
    }
  } catch { /* unreadable transcript */ }
  return null;
}

export function blockedUntil(ctx, agent, now, text = logs(ctx, agent.id ?? agent.name)) {
  return limitCooling(text, now, message => limitTimestamp(ctx.configDir, agent.sessionId, message));
}

// Each transcript copy contributes its latest evidence for each field independently.
export function transcriptIdentity(configDir, sessionId) {
  try {
    const root = join(configDir, 'projects');
    const values = { name: new Set(), model: new Set() };
    for (const slug of readdirSync(root)) {
      const path = join(root, slug, `${sessionId}.jsonl`);
      if (!existsSync(path)) continue;
      const latest = {};
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line.includes('"agent-name"') && !line.includes('"assistant"')) continue;
        try {
          const entry = JSON.parse(line);
          if (!entry || (entry.sessionId ?? sessionId) !== sessionId) continue;
          if (entry.type === 'agent-name') latest.name = entry.agentName;
          if (entry.type === 'assistant' && !entry.isSidechain && !entry.agentId && !entry.isApiErrorMessage && entry.message?.model !== '<synthetic>') {
            if (entry.message?.model != null) latest.model = entry.message.model;
          }
        } catch { /* a partial line */ }
      }
      for (const [key, value] of Object.entries(latest)) if (typeof value === 'string') values[key].add(value);
    }
    return Object.fromEntries(Object.entries(values).map(([key, set]) => [key, set.size === 1 ? [...set][0] : null]));
  } catch { return {}; }
}

// Read backward so a partial tail can never expose an older error as the latest turn.
function* mainEntries(configDir, sessionId) {
  if (typeof sessionId !== 'string' || !/^\w[\w-]*$/.test(sessionId)) return null;
  try {
    const path = transcriptPath(configDir, sessionId);
    if (!path) return null;
    const bytes = readFileSync(path);
    for (let end = bytes.at(-1) === 10 ? bytes.length - 1 : bytes.length; end > 0;) {
      const start = bytes.lastIndexOf(10, end - 1) + 1;
      const entry = JSON.parse(utf8.decode(bytes.subarray(start, end)));
      end = start - 1;
      if (typeof entry?.type !== 'string') return null;
      if (!['user', 'assistant'].includes(entry.type) || entry.isSidechain === true || entry.agentId != null) continue;
      if ((entry.sessionId ?? sessionId) !== sessionId) return null;
      yield { ...entry, key: entry.uuid || entry.timestamp || start };
    }
  } catch { /* Missing or unreadable activity prevents a stop. */ }
  return null;
}

export const lastMainEntry = (configDir, sessionId) => mainEntries(configDir, sessionId).next().value;

// The interval of main-chain activity since the last observed idle time or span.
export function workSpan(configDir, sessionId, since) {
  let first, last;
  for (const entry of mainEntries(configDir, sessionId)) {
    const at = Date.parse(entry.timestamp);
    if (!Number.isFinite(at)) continue;
    if (at <= since) break;
    last ??= at;
    first = at;
  }
  return first == null ? null : [first, last];
}

// Before the first resume, even an API error is activity. After a confirmed resume
// only an assistant response proves the turn got past the limit.
export function activeSince(configDir, agent, since, assistantOnly = false) {
  if (typeof agent?.id !== 'string' || !/^[a-f0-9]{8}$/.test(agent.id)) return null;
  if (typeof agent.sessionId !== 'string' || !/^\w[\w-]*$/.test(agent.sessionId)) return null;
  if (!['working', 'done', 'idle', 'blocked', 'failed', 'stopped'].includes(agent.state)) return null;
  try {
    const path = transcriptPath(configDir, agent.sessionId);
    if (!path) return null;
    const lines = utf8.decode(readFileSync(path)).split('\n');
    return lines.some(line => {
      if (!line.trim()) return false;
      const entry = JSON.parse(line);
      return Date.parse(entry.timestamp) >= since && (!assistantOnly || (entry.type === 'assistant' && entry.isApiErrorMessage !== true));
    }) || (!assistantOnly && agent.state === 'working');
  } catch {
    return null;
  }
}

const vanished = (err, entry) => err.code === 'ENOENT' || (entry === 'stat' && err.code === 'ESRCH');

function liveSession(configDir, sessionId) {
  const dir = join(configDir, 'sessions');
  let files;
  try { files = readdirSync(dir, { withFileTypes: true }); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let live = null;
  for (const file of files) {
    if (!file.name.endsWith('.json')) continue;
    if (!file.isFile()) throw new Error('invalid live record');
    let data;
    try { data = readFileSync(join(dir, file.name)); } catch (err) { if (vanished(err, 'record')) continue; throw err; }
    const record = JSON.parse(utf8.decode(data));
    if (record.sessionId !== sessionId) continue;
    const { pid, status } = record;
    if (live || !Number.isSafeInteger(pid) || pid <= 0 || !['busy', 'idle', 'shell'].includes(status)) {
      throw new Error('ambiguous or invalid live session');
    }
    live = { pid, status };
  }
  return live;
}

function runsWait(cmdline, dir) {
  const args = cmdline.split('\0');
  const script = ['node', 'nodejs'].includes(basename(args[0])) ? 1 : 0;
  if (basename(args[script] ?? '') !== 'batch.mjs' || args[script + 1] !== 'wait') return false;
  return isAbsolute(dir) && args.some((arg, i) => arg === '--batch=' + dir || (arg === '--batch' && args[i + 1] === dir));
}

// Keep only the parent links. Inspect arguments in memory for descendants alone.
function armedWait(root, pid, dir) {
  const entries = readdirSync(root);
  if (!pid) return false;
  const children = new Map();
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    // The parenthesized command can itself contain spaces and parentheses.
    let stat;
    try { stat = readFileSync(join(root, name, 'stat'), 'utf8'); } catch (err) { if (vanished(err, 'stat')) continue; throw err; }
    const match = /^\d+ \(.*\) \S (\d+)(?:\s|$)/s.exec(stat);
    if (!match) throw new Error('invalid process record');
    const parent = Number(match[1]);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(Number(name));
  }
  const descendants = new Set([pid]);
  for (const parent of descendants) {
    for (const child of children.get(parent) ?? []) {
      if (descendants.has(child)) continue;
      if (runsWait(readFileSync(join(root, String(child), 'cmdline'), 'utf8'), dir)) return true;
      descendants.add(child);
    }
  }
  return false;
}

export function canStopCoordinator(configDir, sessionId, dir, procRoot = '/proc') {
  try {
    const live = liveSession(configDir, sessionId);
    return live?.status !== 'busy' && !armedWait(procRoot, live?.pid, dir) && { pid: live?.pid ?? null };
  } catch {
    return null;
  }
}
