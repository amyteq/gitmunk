// The adapter for background Claude Code sessions: launch, list, stop, logs, login check, transcript lookup.
// One account (config directory) per call; spawns argument arrays, never a shell.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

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

// The name of the session's latest `agent-name` entry, or null; a missing or unreadable transcript names nothing.
export function transcriptName(configDir, sessionId) {
  let name = null;
  try {
    for (const line of readFileSync(transcriptPath(configDir, sessionId), 'utf8').split('\n')) {
      if (!line.includes('"agent-name"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type === 'agent-name' && (entry.sessionId ?? sessionId) === sessionId) name = typeof entry.agentName === 'string' ? entry.agentName : null;
      } catch { /* a partial line */ }
    }
  } catch { return null; }
  return name;
}
