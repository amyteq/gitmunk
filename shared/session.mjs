#!/usr/bin/env node
// Shared Claude background launch and batch session names. Callers own dispatch policy.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { LIMIT, claudeCompaction, claudeEnvironment } from './compaction.mjs';
import { accountDirectoryError, expandHome, readSettings } from './settings.mjs';

const SUFFIX = { refine: (n) => `i${n}r`, implement: (n) => `i${n}a`, review: (_, m) => `pr${m}`, merge: (_, m) => `pr${m}m` };
export const attemptName = (base, attempt) => attempt > 1 ? base + attempt : base;

export function sessionName({ abbr, stage, issue, pr, attempt = 1 }) {
  if (!Object.hasOwn(SUFFIX, stage)) throw new Error(`unknown stage: ${stage}`);
  return attemptName(`${abbr}-${SUFFIX[stage](issue, pr)}`, attempt);
}

export function coordinatorName({ abbr, src, k = 1 }) {
  const s = src.kind === 'comment' ? src.parent : src;
  if (!s) throw new Error('a comment source needs a parent');
  return attemptName(`${abbr}-${s.kind === 'discussion' ? 'd' : 'i'}${s.number}c`, k);
}

export function nextFreeName(base, takenNames, firstAttempt = 1) {
  let attempt = firstAttempt;
  while (takenNames.has(attemptName(base, attempt))) attempt++;
  return attemptName(base, attempt);
}

export const currentAccountDir = (env) => resolve(expandHome(env.CLAUDE_CONFIG_DIR || '~/.claude', env));
export const defaultAccounts = (env) => [{ alias: 'A1', dir: currentAccountDir(env) }];

// The batch accepts a JSON array of directories or { alias, dir } objects, or a comma-separated list.
// Environment overrides supply the shared pool's aliases to check strings before resolving them.
export function parseAccounts(value, env = process.env, declared, skill) {
  let items;
  if (value.trim().startsWith('[')) {
    try { items = JSON.parse(value); } catch { throw new Error(`accounts is not valid JSON: ${value}`); }
  } else items = value.split(',').map((dir) => dir.trim());
  if (!Array.isArray(items) || items.length === 0) throw new Error('accounts needs at least one config directory');
  if (declared) {
    const problem = accountDirectoryError(items, declared, process.cwd(), skill);
    if (problem) throw new Error(problem);
  }
  const accounts = items.map((item, i) => {
    const entry = typeof item === 'string' ? { dir: item } : item;
    if (typeof entry?.dir !== 'string' || !entry.dir || (entry.alias !== undefined && (typeof entry.alias !== 'string' || !entry.alias)))
      throw new Error(`accounts entry ${i + 1} must be a directory or { "alias", "dir" }`);
    return { alias: entry.alias ?? `A${i + 1}`, dir: resolve(expandHome(entry.dir, env)) };
  });
  for (const key of ['alias', 'dir'])
    if (new Set(accounts.map((a) => a[key])).size !== accounts.length) throw new Error(`accounts has a duplicate ${key}`);
  return accounts;
}

function configuredAccounts() {
  const settings = readSettings();
  const file = settings['dev-batch']?.accounts ?? settings.accounts;
  const fromFile = file && parseAccounts(JSON.stringify(file));
  if (process.env.DEV_BATCH_ACCOUNTS) return parseAccounts(process.env.DEV_BATCH_ACCOUNTS);
  return fromFile ?? defaultAccounts(process.env);
}

export function resolveAccountDir(account) {
  if (account.includes('/') || ['~', '.', '..'].includes(account)) return resolve(expandHome(account));
  const entry = configuredAccounts().find((a) => a.alias === account);
  if (!entry) throw new Error(`Unknown account alias: ${account}`);
  return entry.dir;
}

// Claude Code takes a /goal condition of at most this many UTF-16 units (#121); dev-batch and dev-refine-issue share it.
export const GOAL_LIMIT = 4000;

export function goalConditionLength(line) {
  return line.slice('/goal '.length).trim().length;
}

// Linux takes one argument of at most 131,072 bytes including its NUL, so 131,071 bytes of text; more fails with E2BIG.
const ARGUMENT_LIMIT = 131071;

export function readPrompt(file) {
  const prompt = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
  if (!prompt.trim() || prompt.includes('\0')) throw new Error('Provide a nonempty UTF-8 prompt without NUL bytes.');
  return prompt;
}

function runClaude(cmd, args, options) {
  const r = spawnSync(cmd, args, { ...options, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error };
}

export function callClaude({ configDir, cwd, env = process.env, timeout, run = runClaude }, args) {
  return run('claude', args, { cwd, timeout, env: { ...env, CLAUDE_CONFIG_DIR: configDir } });
}

export function accountLogin(ctx) {
  const result = callClaude(ctx, ['auth', 'status', '--json']);
  if (result.code === 0 && !result.error) {
    try {
      const { loggedIn, apiProvider } = JSON.parse(result.stdout);
      return { loggedIn: loggedIn === true, apiProvider: typeof apiProvider === 'string' ? apiProvider.trim() : null };
    } catch { /* The CLI did not report a login. */ }
  }
  return { loggedIn: false, apiProvider: null };
}

export function listAgents(ctx) {
  return parseAgentListing(callClaude(ctx, ['agents', '--json', '--all']));
}

export function parseAgentListing(r) {
  if (r.code !== 0) return { error: (r.error?.message || r.stderr || `exit ${r.code}`).trim() };
  try {
    const entries = JSON.parse(r.stdout);
    if (!Array.isArray(entries) || !entries.every((e) => e && (typeof e.name === 'string' || typeof e.id === 'string'))) {
      return { error: 'claude agents returned an invalid listing' };
    }
    return entries.map(({ id, sessionId, name, state, status, cwd, startedAt }) =>
      ({ id, sessionId, name, state, ...(status !== undefined && { status }), cwd, startedAt }));
  } catch { return { error: 'claude agents printed unreadable JSON' }; }
}

export function backgroundArgs({ name, model, effort, autocompact, permissionMode, remoteControl, mcp, scope, sessionId, slashCommand = false, prompt }) {
  const args = ['--bg', '--name', name];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (autocompact) args.push('--autocompact', autocompact);
  if (permissionMode) args.push('--permission-mode', permissionMode);
  if (remoteControl) args.push('--remote-control', name);
  if (mcp && mcp !== 'inherit') args.push('--strict-mcp-config', '--mcp-config', mcp === 'none' ? '{"mcpServers":{}}' : mcp);
  if (scope) args.push('--append-system-prompt', scope);
  if (sessionId) args.push('--session-id', sessionId);
  if (slashCommand) {
    if (typeof prompt !== 'string' || !prompt.startsWith('/')) throw new Error('launch prompt must start with "/"');
  } else args.push('--');
  return [...args, prompt];
}

export function launchClaude(ctx, options) {
  const compaction = options.compaction;
  if (!compaction) return callClaude(ctx, backgroundArgs(options));
  return callClaude({ ...ctx, env: claudeEnvironment(ctx.env ?? process.env, compaction) },
    backgroundArgs({ ...options, autocompact: compaction.window }));
}

// Batch and manual callers take the short ID from a background receipt, including the plain forms used by batch.
export function launchReceipt(result, { allowFailedExit = false } = {}) {
  if (result.truncated) return { error: 'Claude launch output was truncated before the receipt could be verified.' };
  const out = stripVTControlCharacters(result.stdout ?? '').trim();
  const err = stripVTControlCharacters(result.stderr ?? '').trim();
  if ((allowFailedExit || (!result.error && result.code === 0)) && !/^note:/im.test(out) && !/^note:/im.test(err)) {
    const ids = [...out.matchAll(/^backgrounded · ([a-f0-9]{8})(?: · .*|\r?)$/gm)];
    const legacyLine = /^(?:Started background session )?([a-f0-9]{8})$/;
    // Recovery may stop this ID even on a failed launch. A second, legacy receipt is ambiguous too.
    if (ids.length === 1 && !(allowFailedExit && out.split(/\r?\n/).some(line => legacyLine.test(line)))) return { id: ids[0][1] };
    const legacy = legacyLine.exec(out);
    if (legacy) return { id: legacy[1] };
  }
  return { error: result.error?.message || err || out || `Claude did not confirm a launch (exit ${result.code}).` };
}

function directory(path) {
  const dir = resolve(path);
  if (!statSync(dir).isDirectory()) throw new Error(`Expected a directory: ${path}`);
  return dir;
}

function candidate({ abbr, stage, issue, discussion, pr, taken }) {
  if (!/^[A-Za-z0-9]{1,8}$/.test(abbr ?? '')) throw new Error('--abbr must be 1-8 letters or digits');
  const number = /^[1-9]\d*$/;
  if (discussion !== undefined) {
    if (stage !== 'coordinator' || issue !== undefined || !number.test(discussion)) throw new Error('Use --discussion with a positive discussion number for a coordinator.');
  } else if (!number.test(issue)) throw new Error('--issue must be a positive issue number');
  if ((pr !== undefined || stage === 'review' || stage === 'merge') && !number.test(pr)) throw new Error('--pr must be a positive PR number');
  const base = stage === 'coordinator' ? coordinatorName({ abbr, src: discussion === undefined ? { kind: 'issue', number: issue } : { kind: 'discussion', number: discussion } })
    : sessionName({ abbr, stage, issue, pr });
  const occupied = new Set(taken);
  for (const { alias, dir } of configuredAccounts()) {
    const entries = listAgents({ configDir: directory(dir) });
    if (entries.error) throw new Error(`Cannot list sessions for ${alias}: ${entries.error}`);
    for (const entry of entries) occupied.add(entry.name);
  }
  return nextFreeName(base, occupied);
}

function manualLaunch({ name, account, cwd, model, effort, 'prompt-file': file }) {
  // Issue and discussion names end in a stage letter. A review's digits include any retry suffix.
  if (!/^[A-Za-z0-9]{1,8}-(?:pr[1-9]\d*|(?:i[1-9]\d*[rac]|d[1-9]\d*c|pr[1-9]\d*m)(?:[2-9]|[1-9]\d+)?)$/.test(name ?? '')) {
    throw new Error('Use a canonical batch session name.');
  }
  if (!account || !cwd || !file) throw new Error('Provide --account, --cwd and --prompt-file.');
  // Refuse before account and settings reads, which can print warnings, so a refusal is the only output.
  const prompt = readPrompt(file);
  const goal = prompt.startsWith('/goal ') ? goalConditionLength(prompt) : 0;
  if (goal > GOAL_LIMIT) throw new Error(`the /goal condition is ${goal} characters; Claude Code takes at most ${GOAL_LIMIT}`);
  const bytes = Buffer.byteLength(prompt);
  if (bytes > ARGUMENT_LIMIT) throw new Error(`the prompt is ${bytes} bytes; one command-line argument takes at most ${ARGUMENT_LIMIT}`);
  const ctx = { configDir: directory(resolveAccountDir(account)), cwd: directory(cwd) };
  const settings = readSettings();
  const stage = settings['dev-batch'];
  const compaction = claudeCompaction((process.env.DEV_BATCH_AUTOCOMPACT || process.env.DEV_BATCH_MODEL_AUTO_COMPACT_TOKEN_LIMIT)
    || (stage?.autocompact ?? stage?.[LIMIT] ?? settings[LIMIT]));
  if (!accountLogin(ctx).loggedIn) throw new Error(`${account} is not logged in.`);
  const result = launchReceipt(launchClaude(ctx, { name, model, effort, compaction, remoteControl: true, prompt }));
  if (result.error) throw new Error(result.error);
  return JSON.stringify({ name, session: result.id });
}

// Node 20 lacks import.meta.main. Plugin installations may be reached through a symlink.
if (import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)) {
  try {
    const [command, ...args] = process.argv.slice(2);
    const names = command === 'name' ? ['abbr', 'stage', 'issue', 'discussion', 'pr', 'taken']
      : command === 'launch' ? ['name', 'account', 'cwd', 'model', 'effort', 'prompt-file'] : null;
    if (!names) throw new Error('Use session.mjs name or session.mjs launch.');
    const options = Object.fromEntries(names.map((key) => [key, { type: 'string', multiple: key === 'taken' }]));
    const { values } = parseArgs({ args, options });
    console.log(command === 'name' ? candidate(values) : manualLaunch(values));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
