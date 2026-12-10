// The adapter for background Claude Code sessions: launch, list, stop, logs, login check, transcript lookup.
// One account (config directory) per call; spawns argument arrays, never a shell.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { backgroundArgs, callClaude, launchClaude, launchReceipt } from '../../../scripts/session.mjs';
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
export const logs = (ctx, id) => callClaude(ctx, ['logs', id]).stdout ?? '';

export function resume(ctx, { id, sessionId }) {
  // Any extra option asks Claude to start a copy instead of waking the stopped session.
  const result = callClaude(ctx, ['--bg', '--resume', sessionId, '--', 'continue']);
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

// Each transcript copy contributes its latest evidence for each field independently.
export function transcriptIdentity(configDir, sessionId) {
  try {
    const root = join(configDir, 'projects');
    const values = { name: new Set(), model: new Set(), effort: new Set() };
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
            if (entry.effort != null) latest.effort = entry.effort;
          }
        } catch { /* a partial line */ }
      }
      for (const [key, value] of Object.entries(latest)) if (typeof value === 'string') values[key].add(value);
    }
    return Object.fromEntries(Object.entries(values).map(([key, set]) => [key, set.size === 1 ? [...set][0] : null]));
  } catch { return {}; }
}

export const transcriptName = (configDir, sessionId) => transcriptIdentity(configDir, sessionId).name ?? null;

// A missing or unreadable entry cannot establish that it is safe to interrupt the coordinator.
export function activeSince(configDir, agent, since) {
  if (typeof agent?.id !== 'string' || !/^[a-f0-9]{8}$/.test(agent.id)) return null;
  if (typeof agent.sessionId !== 'string' || !/^\w[\w-]*$/.test(agent.sessionId)) return null;
  if (!['working', 'done', 'idle', 'blocked', 'failed', 'stopped'].includes(agent.state)) return null;
  try {
    const path = transcriptPath(configDir, agent.sessionId);
    if (!path) return null;
    const lines = readFileSync(path, 'utf8').split('\n');
    return lines.some(line => line.trim() && Date.parse(JSON.parse(line).timestamp) >= since) || agent.state === 'working';
  } catch {
    return null;
  }
}
