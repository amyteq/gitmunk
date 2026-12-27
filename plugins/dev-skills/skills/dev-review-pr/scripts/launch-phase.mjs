import { LIMIT_DIAGNOSTIC, PROFILE_NAME, activeCooling, codexHome, coolUntil, loadCodexProfile, profileRoutes, profileWait, rateLimitSign,
  readCodexUsage, resolveCodex, selectProfile } from '../../../scripts/codex-profiles.mjs';
export { readToml, resolveCodex } from '../../../scripts/codex-profiles.mjs';
import { LIMIT, claudeCompaction, claudeEnvironment, codexCompaction, integerLimit } from '../../../scripts/compaction.mjs';
import { chooseAccount, isMetered, readSnapshot } from '../../../scripts/account-usage.mjs';
import { accountLogin, backgroundArgs, currentAccountDir, launchReceipt, parseAgentListing } from '../../../scripts/session.mjs';
import { deriveAbbr } from '../../dev-batch/scripts/config.mjs';
import { transcriptPath } from '../../dev-batch/scripts/sessions.mjs';
import { parseProfile, readSettings, roleDefaults, sharedSetting } from '../../../scripts/settings.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import nativePath, { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Launches one dev-review-pr phase on an explicitly selected route and writes its phase record.
// Exit 0: the phase completed and its observed profile matches the request. Exit 1: refused,
// blocked, timed out or failed, and the record says which. Exit 2: the helper did not run.
// `run-dir` prints the run's scratch directory (exit 0), refuses with one stderr line (2), or is switched off (3).

const PROBE_SECONDS = 60;
// A role session is a fresh host process, not part of the coordinator's Claude Code or Codex session, so it receives no
// variable of either. A Claude child keeps the ones that locate its login or select the provider its CLI is configured for.
const SESSION_VARIABLE = /^(?:CLAUDE|CODEX_COMPANION_)/;
// shortcut: keeps only login and CLAUDE_CODE_USE_* provider switches; widen it when another env-configured route needs more.
const CLAUDE_ROUTE = /^(?:CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_[A-Z0-9_]+)$/;
// The bounded shell is the command boundary. An operator hook cannot reach its files or log there.
// Claude Code's sandbox prevents new user namespaces, so the bounded shell's bwrap cannot start inside it.
const CLAUDE_CHILD_SETTINGS = { disableAllHooks: true, sandbox: { enabled: false } };
const NAMESPACE_ERROR = 'No permissions to create a new namespace';
const STREAM_LIMIT = 4 << 20;
// A detached group survives its launcher, so a signal to the helper stops every group still live.
const groups = new Set();
let backgroundRecovery;
const killGroup = (pid, signal) => { try { process.kill(-pid, signal); } catch { /* the group has already gone */ } };
const stopGroups = (signal) => {
  for (const pid of groups) killGroup(pid, 'SIGKILL');
  if (backgroundRecovery) writeFileSync(2, backgroundRecovery() + '\n');
  process.exit(signal === 'SIGINT' ? 130 : 143);
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stopGroups);

const ROUTES = {
  codex: { cli: 'codex' },
  claude: { cli: 'claude' },
};
const PHASES = { reviewer: ['review', 'closing-review', 'final-review'], writer: ['writer', 'closing-writer'] };
const QUOTE_HANDOFF = 'For line-number checks on known quotes in saved evidence, return candidates for the coordinator to verify with check-text.mjs. '
  + 'In the relevant finding or disposition, give the snapshot-relative file and an exact single-line literal that occurs on only one line of it. '
  + 'Skip inline lookup loops and leave the manifest to the coordinator. Pass this rule to any reader already authorized to supply evidence. Do not start subagents.';

// Hands each stdout line to onLine as it arrives, so the capture cap never hides a later event. A line longer than the cap
// is not kept and arrives as null.
function lineReader(onLine) {
  let parts = [];
  let size = 0;
  const add = (piece) => { size += piece.length; if (size <= STREAM_LIMIT) parts.push(piece); };
  const emit = () => { onLine(size > STREAM_LIMIT ? null : Buffer.concat(parts).toString('utf8')); parts = []; size = 0; };
  return {
    write(chunk) {
      let start = 0;
      for (let end = chunk.indexOf(10); end >= 0; start = end + 1, end = chunk.indexOf(10, start)) { add(chunk.subarray(start, end)); emit(); }
      add(chunk.subarray(start));
    },
    end() { if (size) emit(); },
  };
}

// Each subprocess has its own group. Only a background launch can leave a session running after exit.
function runBounded(command, args, { cwd, env, input, timeoutSeconds, deadline = Infinity, label, onLine, keepSession = false }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const bound = Math.min(deadline, started + timeoutSeconds * 1000);
    if (bound <= started) {
      resolve({ stdout: '', stderr: '', code: null, timedOut: true, elapsedMs: 0, timeout: `${label} did not start: the deadline had passed` });
      return;
    }
    const out = [];
    const err = [];
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const lines = onLine && lineReader(onLine);
    let child, timer;
    const finish = (fields) => {
      if (settled) return;
      settled = true;
      lines?.end();
      if (child) { clearTimeout(timer); groups.delete(child.pid); }
      const elapsedMs = Date.now() - started;
      if (Date.now() >= bound) timedOut = true;
      resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
        timedOut, elapsedMs, truncated, timeout: timedOut ? `${label} timed out after ${Math.round(elapsedMs / 1000)}s` : null, ...fields });
    };
    const spawnFailed = (error) => finish({ code: null, signal: null, spawnError: error.code ?? error.message });
    try {
      child = spawn(command, args, { cwd, env, detached: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (error) { return spawnFailed(error); }
    child.on('error', spawnFailed);
    if (!child.stdout) return; // No streams or process group on EMFILE. Node emits the error on the next tick.
    groups.add(child.pid);
    const signalGroup = (signal) => killGroup(child.pid, signal);
    timer = setTimeout(() => {
      timedOut = true;
      signalGroup('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    }, Math.max(0, bound - Date.now()));
    // Each stream is capped, so a flooding or malfunctioning CLI cannot exhaust the helper before its timeout.
    const capture = (sink) => { let size = 0; return (chunk) => { if (size > STREAM_LIMIT) return; size += chunk.length;
      if (size > STREAM_LIMIT) truncated = true;
      sink.push(size <= STREAM_LIMIT ? chunk : Buffer.concat([chunk.subarray(0, STREAM_LIMIT + chunk.length - size), Buffer.from('\n[stream truncated]\n')])); }; };
    const keep = capture(out);
    child.stdout.on('data', (chunk) => { lines?.write(chunk); keep(chunk); });
    child.stderr.on('data', capture(err));
    // An acknowledged background launch can leave its session daemon in this group.
    if (!keepSession) child.on('exit', () => signalGroup('SIGKILL'));
    child.on('close', (code, signal) => finish({ code, signal }));
    if (input) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

const git = async (worktree, args, timeoutSeconds, call = runBounded) => {
  const result = await call('git', ['-C', worktree, ...args], { env: process.env, timeoutSeconds, label: `git ${args[0]}` });
  return result.code === 0 && !result.timedOut ? result.stdout.trim() : null; };

// ---- The bounded worker: every model-directed read, edit and command runs apart from the logged-in CLI. ----

export const BOUNDED_SHELL = fileURLToPath(new URL('./bounded-shell.sh', import.meta.url));
const real = (path) => { try { return realpathSync(path); } catch { return null; } };
export function covers(outer, inner, path = nativePath) {
  const relative = path.relative(outer, inner);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Read-only toolchain mounts: each absolute PATH directory and, for a `bin` directory deeper than a home subdirectory such
// as ~/.local, its installation prefix. A directory that is or holds the home directory or a CLI login is never mounted.
export function toolchainDirs(path, env) {
  const home = real(env.HOME || homedir());
  const logins = [real(env.CODEX_HOME || join(home ?? '/', '.codex')), real(env.CLAUDE_CONFIG_DIR || join(home ?? '/', '.claude'))].filter(Boolean);
  const dirs = new Set();
  for (const dir of path.split(':').filter(isAbsolute).map(real)) {
    if (!dir || !statSync(dir).isDirectory()) continue;
    const shallow = home && [dirname(dir), dirname(dirname(dir))].includes(home);
    for (const candidate of basename(dir) === 'bin' && !shallow ? [dir, dirname(dir)] : [dir]) {
      if (candidate !== '/' && ![home, ...logins].some((guarded) => guarded && covers(candidate, guarded))
        && !logins.some((login) => covers(login, candidate))) dirs.add(candidate);
    }
  }
  return [...dirs];
}

// The worktree's `.git` entry locates the repository every later Git command trusts, so a phase may not change it.
const gitLink = (worktree) => { const path = join(worktree, '.git');
  try { return lstatSync(path).isFile() ? readFileSync(path, 'utf8') : lstatSync(path).isDirectory() ? 'directory' : 'other'; } catch { return 'missing'; } };

const isTable = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const toml = (value) => (isTable(value) ? `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}=${toml(item)}`).join(', ')}}`
  : JSON.stringify(value));

// A Codex role session never loads config.toml, whose MCP servers, apps, hooks and project trust would run beside the CLI,
// outside the sandbox. It inherits only the model settings, the selected provider's definition and where the login is
// stored, passed explicitly. A profile or provider that sets anything else cannot be honoured safely, so the phase refuses.
const MODEL_SETTING = /^model(?:_(?!providers$)[a-z_]+)?$/;
// A provider's literal `http_headers` or bearer token would put a credential on the command line, so neither is passed.
const PROVIDER_SETTINGS = new Set(['name', 'base_url', 'env_key', 'env_key_instructions', 'wire_api', 'query_params', 'env_http_headers',
  'requires_openai_auth', 'request_max_retries', 'stream_max_retries', 'stream_idle_timeout_ms']);
const plain = (value) => ['string', 'number', 'boolean'].includes(typeof value) || (isTable(value) && Object.values(value).every(plain));

function codexSettings(home, request) {
  const loaded = loadCodexProfile(home, request.profile);
  if (loaded.blocker) return loaded;
  const { path, name, profileFile, config, profile } = loaded;
  const extra = Object.keys(profile).filter((key) => !MODEL_SETTING.test(key));
  if (extra.length) return { blocker: `codex-profile: ${name} also sets ${extra.join(', ')}; a role session honours only model settings` };
  const settings = { ...Object.fromEntries(Object.entries(config).filter(([key]) => MODEL_SETTING.test(key) || key === 'cli_auth_credentials_store')),
    ...profile };
  // These two keys must be selected after the model and provider, even for a normal profile-less launch.
  delete settings[LIMIT];
  delete settings.model_context_window;
  if (request.model) delete settings.model;
  if (request.effort) delete settings.model_reasoning_effort;
  const named = (value) => typeof value === 'string' && value !== '';
  const source = (key) => profileFile && Object.hasOwn(profile, key) ? profileFile : path;
  const provider = settings.model_provider;
  if (provider !== undefined && !named(provider)) return { blocker: `codex-provider: model_provider in ${source('model_provider')} is not a provider name` };
  const definition = typeof provider === 'string' ? config.model_providers?.[provider] : undefined;
  if (definition !== undefined) {
    const unsafe = isTable(definition) ? Object.keys(definition).filter((key) => !PROVIDER_SETTINGS.has(key)) : ['its definition'];
    if (unsafe.length || !/^[A-Za-z0-9_-]+$/.test(provider)) {
      return { blocker: `codex-provider: ${provider} sets ${unsafe.join(', ') || 'an unquotable name'}, which a role session does not pass on` }; }
    settings[`model_providers.${provider}`] = definition;
  }
  const unreadable = Object.keys(settings).filter((key) => !plain(settings[key]));
  const locations = Array.from(new Set(unreadable.map(source)), (file) =>
    `${unreadable.filter((key) => source(key) === file).join(', ')} in ${file}`);
  if (unreadable.length) return { blocker: `codex-config: ${locations.join(' and ')} cannot be passed on as a literal value` };
  // Under --json the CLI reports no model, provider or effort, so the phase records the values passed here.
  const model = request.model ?? settings.model;
  const effort = request.effort ?? settings.model_reasoning_effort;
  if (!named(model)) return { blocker: `codex-model: no model is pinned; pass --model, or set model in ${path} or the selected profile` };
  if (effort !== undefined && !named(effort)) return { blocker: `codex-config: model_reasoning_effort in ${source('model_reasoning_effort')} is not an effort name` };
  const sizing = { base: config, profile, model, provider, stage: request.limit, preset: request.preset,
    customProvider: definition !== undefined || !!process.env.OPENAI_BASE_URL || !!settings.model_catalog_json };
  const credentialNames = [definition?.env_key, ...Object.values(definition?.env_http_headers ?? {})];
  return { settings, sizing, credentialNames, identity: { provider: provider === undefined ? 'openai (default)' : `${provider} (requested)`, model: `${model} (requested)`,
    effort: effort === undefined ? 'N/A (not emitted)' : `${effort} (requested)` } };
}

function managedSandboxBlocker(dir) {
  const unchecked = (path, reason) => `bounded-tools: ${path} ${reason}, so sandbox.enabled cannot be shown to be off`;
  for (const name of ['managed-settings.json', 'managed-settings.d']) {
    const path = join(dir, name);
    // A dangling link exists. Only a missing path at lstat can be skipped.
    try { lstatSync(path); } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      return unchecked(path, `cannot be read (${error.code})`);
    }
    let documents = [path];
    if (name === 'managed-settings.d') {
      try {
        documents = readdirSync(path, { withFileTypes: true })
          .filter((entry) => !entry.name.startsWith('.') && entry.name.endsWith('.json') && (entry.isFile() || entry.isSymbolicLink()))
          .map((entry) => join(path, entry.name)).sort();
      } catch (error) { return unchecked(path, `cannot be listed (${error.code})`); }
    }
    for (const document of documents) {
      let settings;
      try {
        const fd = openSync(document, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile()) return unchecked(document, stat.isDirectory() ? 'cannot be read (EISDIR)' : 'does not name a regular file');
          settings = JSON.parse(readFileSync(fd, 'utf8'));
        } finally { closeSync(fd); }
      } catch (error) { return unchecked(document, error instanceof SyntaxError ? 'is not JSON' : `cannot be read (${error.code})`); }
      if (!isTable(settings)) return unchecked(document, 'is not a JSON object');
      const { sandbox } = settings;
      if (sandbox === undefined) continue;
      if (!isTable(sandbox)) return unchecked(document, `sets sandbox to ${JSON.stringify(sandbox)}`);
      if (sandbox.enabled === true) return `bounded-tools: ${document} sets sandbox.enabled to true. `
        + "The phase's --settings value cannot turn off a managed sandbox, and inside it the bounded shell's bwrap cannot start";
      if (sandbox.enabled !== undefined && sandbox.enabled !== false) return unchecked(document, `sets sandbox.enabled to ${JSON.stringify(sandbox.enabled)}`);
    }
  }
  return null;
}

// Provider credentials stay in the installed CLI's own process; model-directed tools reach only the bounded worker. Optional
// model/effort arguments, and a Codex profile's model settings, select existing capabilities without copying configuration.
function launchCommand(request, bounds, settings = {}) {
  const write = request.role === 'writer';
  if (request.provider === 'claude') {
    // Bash is the only tool, and the trusted shell prefix runs every command in bounded-shell.sh. Native file tools would
    // run inside the logged-in CLI, so none is offered: reads, diffs, edits and checks all go through the bounded shell.
    return { env: { CLAUDE_CODE_SHELL_PREFIX: BOUNDED_SHELL, BOUNDED_WORKTREE: request.worktree,
      BOUNDED_MODE: write ? 'write' : 'read', BOUNDED_SCRATCH: bounds.scratch, BOUNDED_READ: bounds.read.join('\n'),
      BOUNDED_GIT: bounds.git.join('\n'), BOUNDED_PATH: bounds.path, TMPDIR: bounds.scratch },
    args: ['-p', ...(request.compaction.window ? ['--autocompact', request.compaction.window] : []), ...(request.model ? ['--model', request.model] : []), ...(request.effort ? ['--effort', request.effort] : []),
      '--permission-mode', 'dontAsk', '--allowedTools', 'Bash', '--no-session-persistence',
      // The worktree's `.claude/settings*.json` is PR content: its hooks, permissions and environment never load.
      '--setting-sources', 'user', '--settings', JSON.stringify(CLAUDE_CHILD_SETTINGS),
      '--output-format', 'stream-json', '--verbose', '--tools', 'Bash', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'] }; }
  // Codex's own Linux sandbox applies a named permission profile to every command it runs: no network, a cleared environment,
  // read access to the system minimum, the toolchain and Git metadata, and the worktree writable only for a writer.
  // Git directories come last and are the most specific entries, so a worktree's own `.git` stays read-only.
  const filesystem = { ':minimal': 'read', ...Object.fromEntries(bounds.read.map((dir) => [dir, 'read'])),
    ':workspace_roots': write ? 'write' : 'read', [bounds.scratch]: 'write', ...Object.fromEntries(bounds.git.map((dir) => [dir, 'read'])) };
  // The sandbox probe runs under these same overrides, so it tests the profile the phase gets.
  const profile = ['-c', 'default_permissions="bounded"', '-c', `permissions.bounded.filesystem=${toml(filesystem)}`,
    '-c', 'permissions.bounded.network.enabled=false'];
  return { env: {}, profile, args: ['exec', '--color', 'never', '-C', request.worktree,
    // As in the GitHub pipeline: no user configuration or rules load, so no configured integration starts (see codexSettings).
    '--ignore-user-config', '--ignore-rules', ...Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${toml(value)}`]),
    ...(request.model ? ['-m', request.model] : []), ...(request.effort ? ['-c', `model_reasoning_effort="${request.effort}"`] : []),
    ...profile, '-c', 'shell_environment_policy.inherit="none"',
    '-c', `shell_environment_policy.set=${toml({ PATH: bounds.path, LANG: 'C.UTF-8', HOME: bounds.scratch, TMPDIR: bounds.scratch })}`,
    // Stdout carries JSONL events and -o the last message, written by the CLI itself outside the worker.
    '-c', 'approval_policy="never"', '--json', '-o', bounds.last, '--ephemeral', '-'] };
}

const count = (value) => Number.isSafeInteger(value) && value >= 0;
// Each row is [input, cached_input, cache_write, output, reasoning] as the CLI reports them, reasoning optional. One missing
// or invalid count makes the whole usage malformed, because a partial sum would understate it. Usage never decides a status.
function usageOf(rows, fields) {
  if (rows === null) return { usage: null, usage_reason: 'malformed' };
  if (!rows.length) return { usage: null, usage_reason: 'not-reported' };
  if (!rows.every((row) => row.slice(0, 4).every(count) && (row[4] === undefined || count(row[4])))) return { usage: null, usage_reason: 'malformed' };
  const sum = (index) => rows.reduce((total, row) => total + (row[index] ?? 0), 0);
  return { usage: { input: sum(0), cached_input: sum(1), cache_write: sum(2), output: sum(3),
    ...(rows.some((row) => row[4] !== undefined) ? { reasoning: sum(4) } : {}), ...fields }, usage_reason: undefined };
}

// Only a whole stdout line that is a JSON object is an event. Text inside an agent message is never read as one.
function streamEvent(line) {
  try { const event = JSON.parse(line); return isTable(event) ? event : null; } catch { return null; }
}

function codexEvents() {
  const events = { threads: [], turns: [], errors: [], malformed: false };
  events.line = (line) => {
    const event = streamEvent(line);
    if (!event) events.malformed = true;
    else if (event.type === 'thread.started') events.threads.push(event.thread_id);
    else if (event.type === 'turn.completed') events.turns.push(isTable(event.usage) ? event.usage : {});
    else if (event.type === 'error' || event.type === 'turn.failed') {
      const message = event.type === 'error' ? event.message : event.error?.message;
      if (rateLimitSign(message)) events.limited = true;
      if (typeof message === 'string' && events.errors.length < 3) events.errors.push(message.slice(0, 240));
    }
  };
  return events;
}

// A Codex phase's model, provider and effort are its launch values; its session id is the one thread.started event's.
// No stderr line is read as metadata.
function codexObserved(events, identity) {
  const [thread, ...more] = events.threads;
  return { ...identity, context: 'N/A (not emitted)', session: !more.length && typeof thread === 'string' && thread ? thread : null, sandbox: null,
    completed: true, tokens: usageOf(events.malformed ? null : events.turns.map((u) =>
      [u.input_tokens, u.cached_input_tokens, u.cache_write_input_tokens, u.output_tokens, u.reasoning_output_tokens]),
    { cost_usd: null, source: 'codex:turn.completed' }) };
}

// Claude's input counts cache reads and writes as well, so the record's input adds them; cost is the run's total_cost_usd.
function claudeUsage(result, malformed) {
  if (!result) return usageOf(malformed ? null : [], {});
  const entries = isTable(result.modelUsage) ? Object.values(result.modelUsage) : [];
  const keys = ['inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'outputTokens'];
  if (!entries.some((entry) => keys.some((key) => entry?.[key] !== undefined)) || result.total_cost_usd === undefined) return usageOf([], {});
  if (!(Number.isFinite(result.total_cost_usd) && result.total_cost_usd >= 0)) return usageOf(null, {});
  const tokens = usageOf(entries.map((entry) => [...keys, 'thinkingTokens'].map((key) => entry?.[key])),
    { cost_usd: result.total_cost_usd, source: 'claude:modelUsage' });
  if (tokens.usage) tokens.usage.input += tokens.usage.cached_input + tokens.usage.cache_write;
  return tokens;
}

function deniedOperation({ tool_name: tool, tool_input: input }) {
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) return 'edit';
  const command = tool === 'Bash' ? String(input?.command ?? '') : '';
  return /\bgit\b[^;&|]*\bpush\b/.test(command) ? 'push' : /\bgit\b[^;&|]*\bcommit\b/.test(command) ? 'commit' : tool;
}

function claudeEvents() {
  const events = { bashCalls: new Set(), namespaceFailed: new Set(), result: null, malformed: false };
  events.line = (line) => {
    const event = streamEvent(line);
    if (!event) events.malformed = true;
    else if (event.type === 'result') events.result = event;
    else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === 'tool_use' && block.name === 'Bash' && typeof block.id === 'string' && block.id) events.bashCalls.add(block.id);
      }
    } else if (event.type === 'user' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string' || !block.tool_use_id) continue;
        const text = Array.isArray(block.content)
          ? block.content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('')
          : block.content;
        if (typeof text === 'string' && text.includes(NAMESPACE_ERROR)) events.namespaceFailed.add(block.tool_use_id);
      }
    }
  };
  return events;
}

function claudeObserved({ result, bashCalls, namespaceFailed, malformed }, { stderr }, request) {
  const usage = result?.modelUsage ?? {};
  const names = Object.keys(usage);
  const denials = result?.permission_denials ?? [];
  const refused = new Set(denials.filter((entry) => entry.tool_name === 'Bash').map((entry) => entry.tool_use_id));
  // A denial also identifies a call whose assistant line was unreadable.
  let toolBlocker = refused.size && [...bashCalls].every((id) => refused.has(id))
    ? `bounded-tools: ${refused.size} of ${refused.size} Bash calls were refused by a hook or permission rule the helper does not control` : null;
  if (!toolBlocker && namespaceFailed.size && [...bashCalls].every((id) => refused.has(id) || namespaceFailed.has(id))) {
    const count = new Set([...refused, ...namespaceFailed]).size;
    toolBlocker = `bounded-tools: ${count} of ${count} Bash calls could not start the bounded shell (bwrap: ${NAMESPACE_ERROR}) or were refused. `
      + "Claude Code's sandbox was on despite the phase setting sandbox.enabled to false. "
      + 'Managed or server-side settings, or a settings file the CLI could not read, can keep it on';
  }
  // A single reported usage entry identifies the model. Keep canonical identity separately
  // when this CLI emits it; do not require a source-machine-specific model or context window.
  const model = names.length === 1 ? names[0] : null;
  return { provider: 'claude', model: usage[model]?.canonicalModel ?? model,
    reported_model: model, context: usage[model]?.contextWindow ?? 'N/A (not emitted)',
    effort: /Unknown --effort value/.test(stderr) ? 'rejected' : request.effort ? `${request.effort} (requested)` : 'N/A (not emitted)',
    session: result?.session_id ?? null, completed: result?.subtype === 'success' && result?.is_error === false,
    denied: denials.map(deniedOperation), toolBlocker, text: result?.result, tokens: claudeUsage(result, malformed) };
}

// The Codex CLI writes the last message to -o without the newline its human-mode stdout adds, so the report restores it.
// Only a regular file counts; a link or any other node there is not what the CLI wrote.
function lastMessage(path) {
  let text = '';
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { if (fstatSync(fd).isFile()) text = readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
  } catch { /* missing */ }
  return text ? { text: `${text}\n` } : { blocker: 'report: the Codex last-message file is missing, empty or not a regular file' };
}

// The report the coordinator publishes is the result text with exactly one outer fence removed: a fence line is three
// or more backticks or tildes, an accepted opener carries no info string or `markdown`/`md`, and its closer is a bare
// fence of the same character at least as long. Any other wrapper, a second one, or a missing result stops the phase.
function unwrapReport(text) {
  if (typeof text !== 'string') return { blocker: 'report: the result field is missing or not a string' };
  const lines = text.split(/(?<=\n)/);
  const first = lines.findIndex((line) => line.trim());
  const open = first < 0 ? null : lines[first].trimEnd().match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!open) return { text };
  const last = lines.length - 1 - [...lines].reverse().findIndex((line) => line.trim());
  const closed = last > first && new RegExp(`^ {0,3}${open[1][0]}{${open[1].length},}$`).test(lines[last].trimEnd());
  if (!['', 'markdown', 'md'].includes(open[2].trim()) || !closed) return { blocker: 'report: the result is wrapped in an unrecognised code fence' };
  const inner = lines.filter((_, index) => index !== first && index !== last).join('');
  return /^ {0,3}(`{3,}|~{3,})/.test(inner.split(/(?<=\n)/).find((line) => line.trim())?.trimEnd() ?? '')
    ? { blocker: 'report: the result is wrapped in two code fences' } : { text: inner };
}

const writable = (path) => { try { accessSync(path, constants.W_OK); return true; } catch { return false; } };

// Each writer operation is checked before its phase is spent, and recorded as what the check established, not as a
// permission the helper cannot observe. A writer's Git metadata is read-only in the bounded worker, so the coordinator
// commits its change. No local check
// reaches a push transport, so a push is never reported as permitted. Only an unwritable worktree refuses.
async function writerPermissions(request, gitIn) {
  const remote = request.push && await gitIn(['remote', 'get-url', '--push', request.push]);
  return { edit: writable(request.worktree) ? 'writable' : 'not-writable', commit: 'coordinator-required',
    push: !request.push ? 'not-granted' : remote ? 'granted-transport-unverified' : 'no-such-remote' };
}

// Compare what the session reported with what was requested; any gap blocks the phase.
function verify(request, requested, observed) {
  const blockers = [];
  if (!observed.session) blockers.push('session id not observed');
  if (!observed.model) blockers.push('model not observed unambiguously');
  else if (requested.model && ![requested.model, `${requested.model} (requested)`].includes(observed.model)) {
    blockers.push(`model mismatch: requested ${requested.model}, observed ${observed.model}`);
  }
  if (!observed.provider) blockers.push('provider not observed');
  if (observed.effort === null) observed.effort = requested.effort ? `${requested.effort} (requested)` : 'N/A (not emitted)';
  if (observed.effort === 'rejected' || (requested.effort && ![requested.effort, `${requested.effort} (requested)`].includes(observed.effort))) {
    blockers.push(`effort mismatch: requested ${requested.effort ?? 'CLI default'}, observed ${observed.effort}`);
  }
  return blockers;
}

// Only the CLI's own log lines count: stderr also carries the transcript, which may quote "error".
const errorLines = (stderr) => stderr.split(/\r\n|\n|\r/)
  .filter((line) => /^(?:\S+Z\s+)?ERROR\b|^Error:|stream disconnected|error sending request/.test(line)).slice(0, 3).map((line) => line.slice(0, 240));

// Read each source once. Both the phase input and its manifest use these same bytes.
function preparePacket(request, record) {
  const paths = [request.prompt];
  if (request.evidence) {
    const entries = readdirSync(request.evidence, { withFileTypes: true });
    const invalid = entries.find(entry => !entry.isFile());
    if (invalid) fail(join(request.evidence, invalid.name) + ' must be a regular file');
    paths.push(...entries.map(entry => join(request.evidence, entry.name)).sort());
  }
  const parts = [];
  for (const path of paths) {
    const bytes = readRegularFile(path);
    if (path === request.prompt && !bytes.toString('utf8').trim()) fail(`--prompt ${path} must contain a nonempty brief`);
    record.packet.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    if (parts.length) parts.push(Buffer.from('\n\n## ' + basename(path) + '\n\n'));
    parts.push(bytes);
  }
  if (request.background) {
    const bytes = record.packet.reduce((sum, file) => sum + file.bytes, 0);
    const estimate = Math.ceil(bytes / 2);
    record.token_budget = { bytes, estimate, budget: request.budget };
    if (estimate > request.budget) {
      record.blockers.push(`packet: estimate ${estimate} tokens exceeds the budget of ${request.budget}`);
      return null;
    }
  }
  return Buffer.concat([...parts, Buffer.from('\n\n' + QUOTE_HANDOFF + '\n')]);
}

function readRegularFile(path, encoding) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(path + ' must be a regular file');
    return readFileSync(fd, encoding);
  } finally { closeSync(fd); }
}

const tokenKeys = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];
const messageEnding = entry => entry.isApiErrorMessage ? 'API error' : entry.message?.model === '<synthetic>' ? 'synthetic entry' : null;

// A message can span several JSONL entries with a shared id and cumulative counts. A user turn
// invalidates the earlier answer even when no new model message follows it.
function readTranscript(env, session) {
  const empty = { stdout: '', tokens: usageOf([], {}), text: '', model: null };
  if (typeof session !== 'string' || !/^\w[\w-]*$/.test(session)) return { ...empty, error: 'transcript: session ID unavailable' };
  let stdout;
  try {
    const path = transcriptPath(currentAccountDir(env), session);
    if (!path) return { ...empty, error: 'transcript: no transcript of session ' + session };
    stdout = readRegularFile(path, 'utf8');
  } catch (error) { return { ...empty, error: 'transcript: cannot read session ' + session + ' (' + (error.code ?? error.message) + ')' }; }

  const messages = new Map();
  let text = '', lastId, model = null, ending = null, cost = null, malformed = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const entry = streamEvent(line);
    if (!entry) return { ...empty, stdout, error: 'transcript: invalid JSON entry for session ' + session, tokens: usageOf(null, {}) };
    if (entry.type === 'user') { text = ''; lastId = undefined; model = null; ending = null; }
    if (entry.type === 'cost-state' && Number.isFinite(entry.totalCostUSD) && entry.totalCostUSD >= 0) cost = entry.totalCostUSD;
    if (entry.type !== 'assistant') continue;
    const reason = messageEnding(entry);
    if (reason) { ending = reason; continue; }
    if (!entry.message) continue;
    ending = null;
    const { id, content, usage } = entry.message;
    if (!id || id !== lastId) text = '';
    lastId = id;
    model = entry.message.model;
    text += typeof content === 'string' ? content : (Array.isArray(content) ? content : [])
      .filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');

    const key = id || entry.uuid || entry.timestamp;
    if (!id && messages.has(key)) malformed = true;
    const row = messages.get(key);
    if (usage != null) {
      const counts = tokenKeys.map(k => usage[k]);
      if (!counts.every(count)) malformed = true;
      messages.set(key, row ? counts.map((n, i) => Math.max(n, row[i])) : counts);
    } else if (!messages.has(key)) messages.set(key, null);
  }
  const rows = [...messages.values()];
  const tokens = usageOf(malformed || rows.includes(null) ? null : rows, { source: 'claude:transcript', cost_usd: cost });
  if (tokens.usage) tokens.usage.input += tokens.usage.cached_input + tokens.usage.cache_write;
  return { stdout, tokens, text, model, ending };
}

function reviewerName({ abbr, pr, round, phase, attempt }) {
  const suffix = phase === 'review' ? '' : '-' + phase.replace(/-review$/, '');
  return `${abbr ? abbr + '-' : ''}pr${pr}r${round}${suffix}${attempt > 1 ? '-' + attempt : ''}`;
}

const ended = state => ['done', 'stopped', 'failed'].includes(state);

// The new record has not been written yet, so a retry can reuse the previous attempt's path.
function earlierSessions(request, entries, currentId) {
  const ids = new Set();
  if (request.attempt === 1 || !Array.isArray(entries)) return ids;
  const dir = dirname(request.record);
  let files;
  try { files = readdirSync(dir, { withFileTypes: true }); } catch { return ids; }
  const listed = new Set(entries.filter(e => ended(e.state)).map(e => e.id));
  listed.delete(currentId);
  if (!listed.size) return ids;
  for (const file of files) {
    if (!file.isFile()) continue;
    let prior;
    try { prior = JSON.parse(readRegularFile(join(dir, file.name), 'utf8')); } catch { continue; }
    if (prior?.run_id !== request.runId || prior.round !== request.round || prior.phase !== request.phase
      || !Number.isInteger(prior.attempt) || prior.attempt < 1 || prior.attempt >= request.attempt) continue;
    const id = prior.background?.id;
    if (typeof id === 'string' && id && !prior.background.stop_error && listed.has(id)) ids.add(id);
  }
  return ids;
}

async function backgroundReview(request, record, scratch, packet, env, deadline, probeSeconds, redact) {
  const name = reviewerName(request);
  const bg = record.background = { name };
  const args = backgroundArgs({ name, model: request.model, effort: request.effort, autocompact: request.compaction.window,
    permissionMode: 'dontAsk', remoteControl: true, mcp: 'none', prompt: 'Review the supplied packet and return your report.' });
  args.splice(args.indexOf('--'), 0, '--tools', '', '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}',
    '--append-system-prompt-file', packet);
  const probe = (args, options = {}) => runBounded('claude', args, { cwd: scratch, env, deadline, timeoutSeconds: probeSeconds,
    label: 'claude ' + args[0], ...options });
  const session = () => `background: session ${name} (${bg.id || 'no receipt'})`;
  const recovery = () => `${session()} may still be running. Stop it, then remove ${scratch}`;
  let terminal = false, stopped = false, removed = false, transcript, entries;
  // The signal handler kills pending probes first. Finish synchronously so the phase cannot resume.
  backgroundRecovery = () => {
    const cleanup = command => spawnSync('claude', [command, bg.id], {
      cwd: scratch, env, stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL',
    }).status === 0;
    if (!bg.id || (!terminal && !stopped && !cleanup('stop'))) return redact(recovery());
    if (!removed && !cleanup('rm')) {
      return redact(`${session()} has ended. Stop and remove it if it is still listed, then remove ${scratch}`);
    }
    try { rmSync(scratch, { recursive: true, force: true }); }
    catch { return redact(`${session()} was stopped and removed. Remove ${scratch}`); }
    return redact(`${session()} was stopped and removed.`);
  };
  const launch = await probe(args, { keepSession: true });
  if (launch.code === 1 && launch.stdout === '' && launch.stderr.startsWith('Workspace not trusted.')) {
    backgroundRecovery = undefined;
    record.blockers.push(`background: Claude Code refused an untrusted scratch directory under ${dirname(scratch)}. No session was started. `
      + 'Set TMPDIR to a private folder outside the PR worktree and below a directory this account has trusted.');
    return { refused: true };
  }
  const receipt = launchReceipt(launch, { allowFailedExit: true });
  if (receipt.id) bg.id = receipt.id;
  if (launch.timedOut) (record.timeouts ??= []).push(launch.timeout);
  let timedOut = launch.timedOut;
  let failure = launch.code !== 0 || receipt.error ? 'claude --bg: ' + (launch.spawnError || launch.stderr.trim() || receipt.error || 'exit ' + launch.code) : null;
  while (!timedOut && !failure && Date.now() < deadline) {
    const list = await probe(['agents', '--json', '--all']);
    if (Date.now() >= deadline) {
      if (list.timedOut) (record.timeouts ??= []).push(list.timeout);
      break;
    }
    const listError = list.timeout || list.spawnError;
    entries = listError ? { error: listError } : parseAgentListing(list);
    if (entries.error) bg.listing_error = entries.error;
    const entry = Array.isArray(entries) && entries.find(e => e.id === bg.id);
    if (entry) {
      bg.state = entry.state;
      if (entry.sessionId) bg.session = entry.sessionId;
      terminal = ended(entry.state);
      if (terminal || ['idle', 'blocked'].includes(entry.state) || entry.status === 'idle') {
        transcript = readTranscript(env, bg.session);
        const report = unwrapReport(transcript.text);
        if (terminal || transcript.ending || report.blocker || report.text.trim()) break;
      }
    }
    await delay(Math.min(5000, Math.max(0, deadline - Date.now())));
  }
  // A late transcript can supply usage, but only a listing received in time can authorize a report.
  if (!failure && !terminal && Date.now() >= deadline) timedOut = true;
  const closingDeadline = deadline + probeSeconds * 1000;
  const cleanupCall = async (command, { bound = closingDeadline, id = bg.id } = {}) => {
    const result = await probe([command, id], { deadline: bound });
    if (result.timedOut || result.code !== 0) {
      const error = result.timeout || result.stderr.trim() || result.spawnError || 'exit ' + result.code;
      if (id === bg.id) bg[command === 'stop' ? 'stop_error' : 'remove_error'] = error;
      else (bg.earlier_remove_errors ??= {})[id] = error;
    }
    return result;
  };
  if (bg.id && !terminal) {
    const stop = await cleanupCall('stop', { bound: timedOut || Date.now() >= deadline ? closingDeadline : deadline });
    stopped = !bg.stop_error;
    if (stopped) transcript = readTranscript(env, bg.session);
    if (stop.timedOut) (record.timeouts ??= []).push(stop.timeout);
  }
  const retain = !launch.spawnError && !terminal && !stopped;
  if (launch.spawnError) backgroundRecovery = undefined;
  else if (retain) record.blockers.push(recovery());
  transcript ??= { stdout: '', text: '', model: null, tokens: usageOf([], {}) };
  if (!timedOut && !failure && !retain) {
    const report = unwrapReport(transcript.text);
    failure = transcript.error;
    if (!failure && (transcript.ending || (!report.blocker && !report.text.trim()))) {
      const cause = transcript.ending ? ', ' + transcript.ending : '';
      failure = `report: the session ended (${bg.state}${cause}) without a final answer`;
    }
  }
  const observed = { provider: 'claude', session: bg.session ?? null, model: transcript.model, reported_model: transcript.model,
    effort: /Unknown --effort value/.test(launch.stderr) ? 'rejected' : null, context: 'N/A (not emitted)', completed: !failure && !timedOut,
    text: transcript.text, tokens: transcript.tokens };
  // A done listing already fixed the final turn. Stop alongside the Git checks so a slow stop cannot use up their grace.
  const doneStop = bg.state === 'done' ? cleanupCall('stop') : null;
  const cleanup = async status => {
    await doneStop;
    if (status !== 'completed') return;
    if (bg.id && !bg.stop_error) {
      await cleanupCall('rm');
      removed = !bg.remove_error;
    }
    for (const id of earlierSessions(request, entries, bg.id)) await cleanupCall('rm', { id });
  };
  return { ...launch, timedOut, failure, retain, stdout: transcript.stdout, observed, cleanup };
}


async function runPhase(request, secrets) {
  const route = ROUTES[request.provider];
  const probeSeconds = Math.min(PROBE_SECONDS, request.timeout);
  const started = Date.now();
  const deadline = started + request.timeout * 1000;
  let callDeadline = deadline;
  const timeouts = [];
  const call = async (command, args, options) => {
    const result = await runBounded(command, args, { ...options, deadline: callDeadline });
    if (result.timedOut) timeouts.push(result.timeout);
    return result;
  };
  const gitIn = args => git(request.worktree, args, probeSeconds, call);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !SESSION_VARIABLE.test(name) || (route.cli === 'claude' && CLAUDE_ROUTE.test(name))));
  const record = { run_id: request.runId, round: request.round, phase: request.phase, attempt: request.attempt,
    role: request.role, provider: route.cli, route: Array.isArray(request.profile) ? null : request.profile ? `profile:${request.profile}` : 'cli-configured',
    worktree: request.worktree, packet: [],
    requested: { model: request.model ?? null, effort: request.effort ?? null, profile: request.profile ?? null },
    started_at: new Date(started).toISOString(), blockers: [], coordinator: [], usage: null, usage_reason: 'not-run' };
  if (request.background) record.route = 'background';
  let scratch, lastDir, phase, output;
  const removeScratch = dir => {
    try { rmSync(dir, { recursive: true, force: true }); }
    catch (error) { (record.scratch_errors ??= []).push(`${dir}: ${error.code || error.message.replace(/^, /, '')}`); }
  };
  const finish = async (status, fields = {}) => {
    if (timeouts.length || record.timeouts?.length) {
      record.timeouts = [...(record.timeouts ?? []), ...timeouts];
      if (status !== 'failed') { status = 'timeout'; fields = { transport_failure: record.timeouts[0], ...fields }; }
    }
    if (phase?.cleanup) await phase.cleanup(status);
    for (const dir of [scratch, lastDir]) if (dir) removeScratch(dir);
    Object.assign(record, fields, { status, ended_at: record.ended_at ?? new Date().toISOString() });
    return { status, record, output };
  };

  let input;
  try { input = preparePacket(request, record); } catch (error) {
    if (error instanceof InputError) throw error;
    record.blockers.push('packet: ' + error.message);
  }
  if (!input) return finish('refused');
  // The bounded worker is built on Linux namespaces, bubblewrap for Claude and Codex's Linux sandbox; elsewhere no role runs.
  if (!request.background && process.platform !== 'linux') record.blockers.push(`bounded-tools: role tools run only in the Linux bounded worker, not on ${process.platform}`);
  const tmpParent = request.background ? realpathSync(tmpdir()) : tmpdir();
  if (request.background) {
    const worktree = realpathSync(request.worktree);
    if (covers(dotGitAbove(worktree) ?? worktree, tmpParent)) {
      record.blockers.push('background: TMPDIR is inside the PR worktree. Choose a private scratch location outside it');
    }
    if (process.platform === 'win32') record.blockers.push('background: bounded process groups require a POSIX host');
  }
  if (record.blockers.length) return finish('refused');
  record.head_before = await gitIn(['rev-parse', 'HEAD']);
  if (record.head_before !== request.expectedHead) {
    record.blockers.push(`head-mismatch: worktree HEAD ${record.head_before ?? 'unreadable'} differs from expected ${request.expectedHead}`);
  } else if ((await gitIn(['status', '--porcelain'])) !== '') {
    record.blockers.push('dirty-worktree: the worktree has uncommitted changes or its status is unreadable');
  }
  if (request.background && !request.abbr && !record.blockers.length) {
    const origin = await gitIn(['remote', 'get-url', 'origin']);
    request.abbr = deriveAbbr(origin?.match(/(?:^|[/:])([a-zA-Z0-9._-]+?)(?:\.git)?\/?$/)?.[1] ?? '');
  }
  const home = codexHome(env);
  const resolved = route.cli === 'codex' ? resolveCodex(env.PATH ?? '', env) : {};
  const readUsage = () => {
    const now = Date.now();
    const remaining = deadline - now;
    return remaining > 0 ? readCodexUsage(resolved.exe, env, now, Math.min(5000, remaining)) : { at: new Date(now).toISOString(), error: 'timeout' };
  };
  const coolingFile = join(dirname(request.record), 'codex-cooling.json');
  let cooling, metered;
  if (Array.isArray(request.profile)) {
    if (timeouts.length || record.blockers.length) return finish('refused');
    try {
      const now = Date.now();
      cooling = existsSync(coolingFile) ? JSON.parse(readFileSync(coolingFile, 'utf8')) : {};
      const routes = profileRoutes(request.profile, home);
      const choice = selectProfile(routes, request.cap, readUsage, cooling, now);
      record.codex_usage = { ...choice.usage, reason: choice.reason ?? 'wait' };
      if (!choice.profile) throw new Error(profileWait(request.profile, request.cap, choice.waitUntil));
      request.profile = choice.profile;
      record.route = 'profile:' + choice.profile;
      metered = choice.reason === 'metered';
    } catch (error) {
      record.blockers.push('codex-usage: ' + error.message);
      return finish('refused');
    }
  }
  const codex = route.cli === 'codex' ? codexSettings(home, request) : {};
  if (codex.blocker) record.blockers.push(codex.blocker);
  for (const name of codex.credentialNames ?? []) if (typeof env[name] === 'string' && env[name]) secrets.push(env[name]);
  if (route.cli === 'claude' && !request.background) {
    const blocker = managedSandboxBlocker(env.DEV_REVIEW_PR_MANAGED_SETTINGS_DIR || '/etc/claude-code');
    if (blocker) record.blockers.push(blocker);
  }
  if (!record.blockers.length && request.role === 'writer') record.permissions = await writerPermissions(request, gitIn);
  if (record.permissions?.edit === 'not-writable') record.blockers.push('writer-permission: the worktree is not writable, so the phase could produce no change');
  if (timeouts.length || record.blockers.length) return finish('refused');

  // Every Codex call starts the binary resolved here, so an update that switches releases mid-launch cannot swap it.
  // Without one, a PATH lookup of `codex` would search the relative components resolveCodex skips.
  if (resolved.exe === null) { record.blockers.push('codex: no executable codex in an absolute PATH directory; check the installed CLI'); return finish('refused'); }
  const cli = resolved.exe ?? route.cli;
  scratch = mkdtempSync(join(tmpParent, 'dev-review-pr-'));
  const version = await call(cli, ['--version'], { env, cwd: request.background ? scratch : undefined, timeoutSeconds: probeSeconds, label: `${route.cli} --version` });
  record.cli_version = version.code === 0 ? version.stdout.trim().split('\n').at(-1) : 'unverified';
  if (timeouts.length) return finish('timeout');
  if (version.code !== 0) {
    const cause = version.spawnError ? ` (${version.spawnError})` : '';
    record.blockers.push(`${route.cli}: version probe failed${cause}; check the installed CLI`);
    return finish('refused');
  }
  const link = gitLink(request.worktree);
  const isCodex = route.cli === 'codex';
  const events = isCodex ? codexEvents() : claudeEvents();
  let lastPath;
  if (request.background) {
    const packet = join(scratch, 'packet.md');
    try { writeFileSync(packet, input, { mode: 0o600, flag: 'wx' }); }
    catch (error) { record.blockers.push('packet: ' + error.message); return finish('refused'); }
    const phaseEnv = claudeEnvironment({ ...env, CLAUDE_CONFIG_DIR: currentAccountDir(env) }, request.compaction);
    phase = await backgroundReview(request, record, scratch, packet, phaseEnv, deadline, probeSeconds, redactor(secrets));
    if (phase.refused) return finish('refused');
    if (phase.retain) scratch = undefined;
  } else {
    const gitDirs = await gitIn(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
    if (timeouts.length) return finish('timeout');
    const bounds = { scratch, path: env.PATH ?? '', read: [...toolchainDirs(env.PATH ?? '', process.env), ...(resolved.release ? [resolved.release] : [])],
      git: [...new Set((gitDirs ?? '').split('\n').filter(Boolean))] };
    if (route.cli === 'codex') {
      // The CLI writes -o as a host process, so a path the worker could reach would let a role plant the report or redirect the write.
      lastDir = mkdtempSync(join(tmpdir(), 'dev-review-pr-last-'));
      lastPath = join(lastDir, 'last-message.md');
      bounds.last = lastPath;
      const inside = [request.worktree, scratch, ...bounds.read, ...bounds.git].map(real).find((mount) => mount && covers(mount, real(lastDir)));
      if (inside) { record.blockers.push(`bounded-tools: the last-message directory lies inside the worker mount ${inside}; set TMPDIR outside it`); return finish('refused'); }
      try {
        const { settings, evidence } = codexCompaction({ ...codex.sizing, executable: cli }, env, Math.max(1, Math.min(3000, deadline - Date.now())));
        Object.assign(codex.settings, settings);
        request.compaction = evidence;
      } catch (error) {
        record.blockers.push(`codex-config: ${error.message}`);
        return finish('refused');
      }
    }
    const { args, env: workerEnv, profile } = launchCommand(request, bounds, codex.settings);
    const phaseEnv = { ...(route.cli === 'claude' ? claudeEnvironment(env, request.compaction) : env), ...workerEnv };
    if (route.cli === 'claude') {
      const probe = await call(BOUNDED_SHELL, ['true'], { cwd: request.worktree, env: phaseEnv, timeoutSeconds: probeSeconds, label: 'bounded-shell probe' });
      if (timeouts.length) return finish('timeout');
      if (probe.code !== 0) {
        const cause = probe.spawnError || probe.stderr.trim().split('\n')[0]?.slice(0, 160) || `exit ${probe.code}`;
        record.blockers.push(`bounded-shell: the worker could not start (${cause}); it needs bubblewrap and unprivileged user namespaces`);
        return finish('refused');
      }
    } else {
      // `codex sandbox` has no --ignore-user-config, so it gets an empty CODEX_HOME: configuration the phase ignores cannot
      // change its result. Only exit 0 lets the phase start, so a CLI whose `codex sandbox` differs fails closed.
      const home = mkdtempSync(join(tmpdir(), 'dev-review-pr-codex-home-'));
      const probe = await call(cli, ['sandbox', ...profile, '--', 'true'], { cwd: request.worktree, env: { ...phaseEnv, CODEX_HOME: home },
        timeoutSeconds: probeSeconds, label: 'codex sandbox probe' });
      removeScratch(home);
      if (timeouts.length) return finish('timeout');
      if (probe.code !== 0) {
        // Codex warns first when CODEX_HOME is a temporary directory, so the first line that is not a warning follows the first line.
        const lines = probe.stderr.trim().split('\n');
        const cause = probe.spawnError || [...new Set([lines[0], lines.find((line) => !line.startsWith('WARNING:'))])].filter(Boolean)
          .map((line) => line.slice(0, 160)).join('; ') || `exit ${probe.code}`;
        record.blockers.push(`bounded-tools: codex sandbox could not run a command under the phase's permission profile (${cause})`);
        return finish('refused');
      }
    }
    phase = await call(cli, args, { cwd: request.worktree, env: phaseEnv, input,
      timeoutSeconds: request.timeout, label: `the ${request.role} phase`, onLine: events.line });
  }
  callDeadline = deadline + probeSeconds * 1000;
  record.compaction = request.compaction;
  record.ended_at = new Date().toISOString();
  record.elapsed_seconds = Math.round((Date.now() - started) / 1000);
  record.exit_code = phase.code;
  // Codex reports no denials; its uncommitted change is the coordinator's to commit, never a denial.
  const { denied = [], toolBlocker, text, tokens, ...observed } = phase.observed
    ?? (isCodex ? codexObserved(events, codex.identity) : claudeObserved(events, phase, request));
  record.observed = observed;
  Object.assign(record, tokens);
  // A failed --json run reports its cause as events and may leave stderr empty.
  record.errors = [...(events.errors ?? []), ...errorLines(phase.stderr)].slice(0, 3);
  output = { output: phase.stdout, meta: phase.stderr };
  if (gitLink(request.worktree) !== link) {
    record.blockers.push('git-metadata: the phase changed the worktree\'s .git entry, so no Git command runs in it; inspect it before any commit');
    return finish('blocked');
  }
  record.head_after = await gitIn(['rev-parse', 'HEAD']) || null;
  if (record.head_after === null) record.blockers.push('git HEAD could not be read after the phase');
  const statusAfter = await gitIn(['status', '--porcelain']);
  record.dirty_after = statusAfter !== '';
  record.commits = record.head_after && record.head_after !== record.head_before
    ? ((await gitIn(['log', '--format=%H%x09%an <%ae>%x09%cn <%ce>', `${record.head_before}..${record.head_after}`])) ?? '')
      .split('\n').filter(Boolean).map((line) => { const [sha, author, committer] = line.split('\t'); return { sha, author, committer }; }) : [];
  record.denied = denied;
  if (phase.timedOut) return finish('timeout', { transport_failure: `timeout after ${record.elapsed_seconds}s` });
  if (phase.spawnError || phase.code !== 0 || !observed.completed) {
    if (cooling && phase.code > 0) {
      const reading = metered ? null : readUsage();
      const until = coolUntil(events.limited || LIMIT_DIAGNOSTIC.test(phase.stderr), metered, reading, request.cap, Date.parse(record.ended_at));
      if (until !== null) {
        record.rate_limit = { profile: request.profile, until: new Date(until).toISOString() };
        const temp = coolingFile + '.' + process.pid + '.tmp';
        writeFileSync(temp, JSON.stringify({ ...activeCooling(cooling, Date.parse(record.ended_at)), [request.profile]: until }) + '\n', { mode: 0o600, flag: 'wx' });
        renameSync(temp, coolingFile);
      }
    }
    return finish('failed', { transport_failure: phase.failure ?? record.errors[0] ?? phase.spawnError ?? `exit ${phase.code}${phase.signal ? ` (${phase.signal})` : ''}` });
  }
  record.blockers.push(...verify(request, record.requested, observed));
  if (toolBlocker) record.blockers.push(toolBlocker);
  const report = isCodex ? lastMessage(lastPath) : unwrapReport(text);
  if (report.blocker) record.blockers.push(report.blocker); else output.report = report.text;
  if (request.role === 'reviewer') {
    if (statusAfter === null) record.blockers.push('read-only check: git status could not be read after the phase');
    if ((record.head_after && record.head_after !== record.head_before) || statusAfter) record.blockers.push('read-only violation: the reviewer changed the worktree');
  }
  return finish(record.blockers.length ? 'blocked' : 'completed');
}

// A coordinator commit or push is recorded against the writer phase, so the ledger never
// credits the writer with Git operations it could not perform.
async function attribute({ record: path, operation, sha }) {
  const record = JSON.parse(readFileSync(path, 'utf8'));
  if (record.role !== 'writer' || typeof record.head_before !== 'string' || !Array.isArray(record.coordinator)) {
    return [false, [`${path} is not a writer phase record`]];
  }
  const descends = await runBounded('git', ['-C', record.worktree, 'merge-base', '--is-ancestor', record.head_before, sha],
    { env: process.env, timeoutSeconds: PROBE_SECONDS, label: 'git merge-base' });
  if (descends.spawnError) return [false, [`git merge-base: ${descends.spawnError}`]];
  if (descends.timedOut) return [false, [descends.timeout]];
  if (descends.code === 1) return [false, [`${sha} is not a commit descending from ${record.head_before}`]];
  if (descends.code !== 0) {
    const error = descends.stderr.trim() || descends.signal || `exit ${descends.code}`;
    return [false, [`git merge-base: ${error}`]];
  }
  record.coordinator.push({ actor: 'coordinator', operation, sha, recorded_at: new Date().toISOString() });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
  return [true, [`${path}: coordinator ${operation} ${sha}`]];
}

// ---- The run's scratch directory, created once so later calls can spell its path literally. ----

const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;
const RUN_DIR_TOGGLE = 'DEV_REVIEW_PR_RUN_DIR_HELPER';
// When Git cannot run or cannot read the checkout, a `.git` entry here or above still marks one, so the check fails closed.
const dotGitAbove = (dir) => existsSync(join(dir, '.git')) ? dir : dirname(dir) === dir ? null : dotGitAbove(dirname(dir));

// Returns [exit code, the line to print]. Nothing is created before every check that can refuse has passed, except that a
// shared temporary folder may already hold a parent or run directory someone else made: only a real directory this user
// owns is accepted there, so another account cannot plant or redirect the run's files.
async function runDir(args, file) {
  const toggle = process.env[RUN_DIR_TOGGLE] ?? (file?.run_dir_helper === false ? '0' : '1');
  if (toggle === '0') {
    const source = process.env[RUN_DIR_TOGGLE] === undefined ? 'dev-review-pr.run_dir_helper=false' : `${RUN_DIR_TOGGLE}=0`;
    return [3, `${source} turns run-dir off; choose the run's scratch directory as SKILL.md step 4 says`];
  }
  if (!['', '1'].includes(toggle)) console.error(`launch-phase: ${RUN_DIR_TOGGLE}=${JSON.stringify(toggle)} is not unset, empty, 1 or 0; using the default (on)`);
  if (args.length !== 2 || args[0] !== '--run-id') return [2, 'usage: node launch-phase.mjs run-dir --run-id RUN_ID'];
  const id = args[1];
  if (!RUN_ID.test(id) || id === '.' || id === '..') return [2, '--run-id must be 1-64 letters, digits, dots, dashes or underscores, and not . or ..'];
  const tmp = real(tmpdir());
  if (!tmp) return [2, `the temporary folder ${tmpdir()} does not exist`];
  const parent = join(tmp, 'dev-review-pr');
  const dir = join(parent, id);
  const top = await git(process.cwd(), ['rev-parse', '--show-toplevel'], PROBE_SECONDS) ?? dotGitAbove(process.cwd());
  if (top && covers(real(top) ?? top, parent)) return [2, `${parent} lies inside the Git checkout ${top}; set TMPDIR outside it`];
  for (const path of [parent, dir]) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') return [2, `cannot create ${path} (${error.code})`]; }
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== process.getuid()) return [2, `${path} exists and is not a directory this user owns`];
  }
  return [0, dir];
}

// ---- One input boundary: every flag is checked here and nothing downstream re-checks. ----

class InputError extends Error {}
class AccountUnavailable extends Error {}
const fail = (message) => { throw new InputError(message); };
const FLAGS = {
  run: ['provider', 'role', 'phase', 'run-id', 'round', 'attempt', 'worktree', 'expected-head', 'prompt', 'output', 'meta', 'record', 'report', 'timeout'],
  attribute: ['record', 'operation', 'sha'],
};
const positive = (value, flag) => (/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : fail(`--${flag} must be a positive integer`));
const absolute = (value, flag) => (isAbsolute(value) ? value : fail(`--${flag} must be an absolute path`));
// Checked before the phase is spent, because a destination that fails only at the final write loses the whole record.
const destination = (value, flag) => { const path = absolute(value, flag);
  const exists = existsSync(path);
  if (exists && statSync(path).isDirectory()) fail(`--${flag} must name a file, not a directory`);
  try { accessSync(exists ? path : dirname(path), constants.W_OK); } catch { fail(`--${flag} must name a writable file in an existing directory`); }
  return value; };

function reviewAccount(pool, role, usageCap, env) {
  const now = Date.now();
  const accounts = pool.map((a) => {
    const auth = accountLogin({ configDir: a.dir, env, timeout: PROBE_SECONDS * 1000 });
    return { ...a, loggedIn: auth.loggedIn, metered: isMetered(auth) };
  });
  const choice = chooseAccount({
    accounts, snapshots: Object.fromEntries(pool.map((a) => [a.alias, readSnapshot(a.dir, now)])),
    usageCap, reviewUsageCap: usageCap, coordinatorAlias: pool.find((a) => a.dir === currentAccountDir(env))?.alias, now,
  });
  if (choice.alias) return pool.find((a) => a.alias === choice.alias);
  const reasons = accounts.filter((a) => !a.loggedIn).map((a) => `${a.alias} is not logged in`);
  if (accounts.some((a) => a.loggedIn)) {
    reasons.unshift(choice.detail ?? `no logged-in account is below the ${usageCap}% usage cap`);
  }
  throw new AccountUnavailable(`${role}: ${reasons.join('. ')}`);
}

// Resolve the public positional arguments once, before choosing worktrees or launching a phase.
function reviewSettings(argv, file, env) {
  const args = [...argv];
  const target = args[0]?.startsWith('pr=') ? args.shift().slice(3) : undefined;
  if (target !== undefined) positive(target, 'pr');
  if (args.length > 3) fail('expected [pr=<n>] [rounds] [reviewer] [fixer]');
  const shared = roleDefaults(file, ['reviewer', 'fixer']);
  const section = file['dev-review-pr'] ?? {};
  function value(key, fallback) {
    const variable = env[`DEV_REVIEW_PR_${key.toUpperCase()}`];
    return variable || section[key] || shared[key] || fallback;
  }
  const rounds = positive(args[0] ?? value('rounds', 10), 'rounds');
  const usageCap = positive(value('usage_cap', 80), 'usage_cap');
  if (usageCap > 100) fail('usage_cap must be an integer from 1 to 100');
  function phase(role, position, fallback) {
    const provider = args[position] ?? value(role, fallback);
    if (!Object.hasOwn(ROUTES, provider)) fail(`${role} must be codex or claude`);
    const route = { provider };
    for (const field of ['model', 'effort', 'profile']) {
      const key = `${role}_${field}`;
      const selected = env[`DEV_REVIEW_PR_${key.toUpperCase()}`] ?? section[key] ?? sharedSetting(shared, key, { [role]: provider });
      if (selected && !(field === 'profile' && selected === 'none')) route[field] = selected;
    }
    checkRoute(route, role + '_profile');
    const aliases = shared[`${role}_accounts`];
    if (env.DEV_REVIEW_PR_BATCH_PRESET === undefined && provider === 'claude' && aliases) {
      const pool = file.accounts.map((a, i) => typeof a === 'string' ? { alias: `A${i + 1}`, dir: a } : { alias: `A${i + 1}`, ...a });
      route.account = reviewAccount(pool.filter((a) => aliases.includes(a.alias)), role, usageCap, env);
    }
    return route;
  }
  return { pr: target === undefined ? null : Number(target), rounds, usage_cap: usageCap,
    reviewer: phase('reviewer', 1, 'codex'), fixer: phase('fixer', 2, 'claude') };
}

function usageCap(file, env) {
  const codexCap = env.DEV_REVIEW_PR_CODEX_USAGE_CAP || file?.codex_usage_cap;
  const value = codexCap || env.DEV_REVIEW_PR_USAGE_CAP || file?.usage_cap || 80;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) {
    const key = codexCap ? 'codex_usage_cap' : 'usage_cap';
    fail(`${key} must be an integer from 1 to 100`);
  }
  return Number(value);
}

function checkRoute(given, key = '--profile') {
  if (given.model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/.test(given.model)) fail('--model must be one installed CLI model identifier');
  if (given.effort !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(given.effort)) fail('--effort must be one installed CLI effort value');
  if (given.profile !== undefined) {
    try {
      if (given.provider !== 'codex') throw new Error();
      given.profile = parseProfile(given.profile, key, value => PROFILE_NAME.test(value));
    } catch { fail(`${key} names one existing Codex configuration profile or an ordered list of distinct profile names`); }
  }
}

function readInput(argv) {
  const [command, ...args] = argv;
  if (!Object.hasOwn(FLAGS, command ?? '')) fail('unknown or missing command');
  const given = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = String(args[index]).replace(/^--/, '');
    const allowed = [...FLAGS[command], ...(command === 'run' ? ['model', 'effort', 'profile', 'push', 'model-auto-compact-token-limit', 'route', 'pr', 'evidence', 'token-budget'] : [])];
    if (!args[index].startsWith('--') || !allowed.includes(flag) || Object.hasOwn(given, flag) || index + 1 >= args.length) {
      fail(`${command} does not accept ${args[index]} here`);
    }
    given[flag] = args[index + 1];
  }
  for (const flag of FLAGS[command]) if (!Object.hasOwn(given, flag)) fail(`${command} requires --${flag}`);
  if (command === 'attribute') {
    if (!['commit', 'push'].includes(given.operation)) fail('--operation must be commit or push');
    if (!/^[0-9a-f]{40}$/.test(given.sha)) fail('--sha must be a full 40-character commit SHA');
    return { command, record: absolute(given.record, 'record'), operation: given.operation, sha: given.sha };
  }
  if (!Object.hasOwn(ROUTES, given.provider)) fail(`unknown provider "${given.provider}": use codex or claude`);
  if (!Object.hasOwn(PHASES, given.role)) fail('--role must be reviewer or writer');
  if (!PHASES[given.role].includes(given.phase)) fail(`--phase for a ${given.role} must be ${PHASES[given.role].join(', ')}`);
  if (given.route !== undefined && !['foreground', 'background'].includes(given.route)) fail('--route must be foreground or background');
  const background = given.route === 'background';
  if (background && (given.provider !== 'claude' || given.role !== 'reviewer')) fail('--route background runs only a Claude reviewer phase');
  if (!background && given.pr !== undefined) fail('--pr requires --route background');
  const pr = background ? positive(given.pr, 'pr') : undefined;
  const abbr = background && process.env.DEV_REVIEW_PR_ABBR;
  if (abbr && !/^[a-z0-9]+$/i.test(abbr)) fail('DEV_REVIEW_PR_ABBR must contain only letters and digits');
  if (!background && (given.evidence !== undefined || given['token-budget'] !== undefined)) fail('--evidence and --token-budget require --route background');
  if (!RUN_ID.test(given['run-id'])) fail('--run-id must be 1-64 letters, digits, dots, dashes or underscores');
  if (!/^[0-9a-f]{40}$/.test(given['expected-head'])) fail('--expected-head must be a full 40-character commit SHA');
  if (!existsSync(absolute(given.worktree, 'worktree')) || !statSync(given.worktree).isDirectory()) fail('--worktree must be an existing directory');
  if (!existsSync(absolute(given.prompt, 'prompt')) || !statSync(given.prompt).isFile()) fail('--prompt must be an existing file');
  checkRoute(given);
  if (Object.hasOwn(given, 'push') && (given.role !== 'writer' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(given.push))) fail('--push names one remote a writer phase is authorized to push to');
  return { command, provider: given.provider, role: given.role, phase: given.phase, runId: given['run-id'], background, pr, abbr,
    evidence: given.evidence === undefined ? undefined : absolute(given.evidence, 'evidence'), budget: positive(given['token-budget'] ?? '100000', 'token-budget'),
    round: positive(given.round, 'round'), attempt: positive(given.attempt, 'attempt'), timeout: positive(given.timeout, 'timeout'),
    worktree: given.worktree, expectedHead: given['expected-head'], prompt: given.prompt, push: given.push,
    output: destination(given.output, 'output'), meta: destination(given.meta, 'meta'), record: destination(given.record, 'record'),
    report: destination(given.report, 'report'),
    model: given.model, effort: given.effort, profile: given.profile, limit: given['model-auto-compact-token-limit'] };
}

function redactor(secrets) {
  const forms = new Set(secrets);
  let previous = forms;
  for (let depth = 0; depth < 2; depth++) {
    const next = new Set();
    for (const form of previous) {
      const js = JSON.stringify(form).slice(1, -1);
      next.add(js);
      next.add(js.replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
    }
    for (const form of next) forms.add(form);
    previous = next;
  }
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  return text => ordered.reduce((s, secret) => s.replaceAll(secret, '<redacted>'), text);
}

async function main(argv) {
  let request;
  const secrets = Object.entries(process.env).filter(([name, value]) => /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/.test(name) && value.length >= 8).map(([, value]) => value);
  try {
    const settings = readSettings();
    const file = settings['dev-review-pr'];
    if (argv[0] === 'settings') {
      usageCap(file, process.env);
      console.log(JSON.stringify(reviewSettings(argv.slice(1), settings, process.env)));
      return 0;
    }
    if (argv[0] === 'run-dir') {
      const [code, line] = await runDir(argv.slice(1), file);
      if (code === 0) console.log(line); else console.error(`launch-phase: ${line}`);
      return code;
    }
    request = readInput(argv);
    if (request.command === 'attribute') {
      const [ok, lines] = await attribute(request);
      for (const line of lines) (ok ? console.log : console.error)(line);
      return ok ? 0 : 1;
    }
    const env = process.env;
    request.cap = usageCap(file, env);
    const flag = request.limit;
    const stage = flag ?? (env.DEV_REVIEW_PR_MODEL_AUTO_COMPACT_TOKEN_LIMIT || undefined) ?? file?.[LIMIT];
    request.limit = stage == null ? undefined : integerLimit(stage);
    const snapshot = env.DEV_REVIEW_PR_BATCH_PRESET;
    request.preset = snapshot === undefined ? settings[LIMIT] : snapshot === '' ? undefined : integerLimit(snapshot);
    if (request.provider === 'claude') {
      request.compaction = claudeCompaction(flag ?? (env.DEV_REVIEW_PR_CLAUDE_AUTOCOMPACT || undefined) ?? request.limit ?? request.preset);
    }
    const { status, record, output } = await runPhase(request, secrets);
    const redact = redactor(secrets);
    const valueReplacer = (_, value) => typeof value === 'string' ? redact(value) : value;
    if (record.token_budget?.estimate > record.token_budget?.budget) {
      for (const file of record.packet) console.error(redact(`${file.path}: ${file.bytes} bytes`));
      console.error(redact(record.blockers.join('\n')));
    }
    if (output) {
      writeFileSync(request.output, redact(output.output), { mode: 0o600 });
      writeFileSync(request.meta, redact(output.meta), { mode: 0o600 });
      if (output.report !== undefined && (!request.background || status === 'completed')) writeFileSync(request.report, redact(output.report), { mode: 0o600 });
    }
    writeFileSync(request.record, JSON.stringify(record, valueReplacer, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ status, record: request.record, blockers: JSON.stringify(record.blockers, valueReplacer) }, valueReplacer));
    return status === 'completed' ? 0 : 1;
  } catch (error) {
    // A usage, read or write failure is a phase that did not run, never a pass.
    console.error(redactor(secrets)(`launch-phase: ${error.message}`));
    if (error instanceof AccountUnavailable) return 1;
    if (error instanceof InputError) {
      console.error(`Usage: node launch-phase.mjs run ${FLAGS.run.map((flag) => `--${flag} VALUE`).join(' ')} [--model MODEL] [--effort LEVEL] [--profile CODEX_PROFILE] [--model-auto-compact-token-limit TOKENS] [--push REMOTE] [--route background --pr N] [--evidence DIR] [--token-budget N]`);
      console.error('       node launch-phase.mjs attribute --record PATH --operation commit|push --sha SHA');
      console.error('       node launch-phase.mjs settings [pr=<n>] [rounds] [reviewer] [fixer]');
    }
    return 2;
  }
}

// Only a direct run executes the CLI; an importing caller gets the module and nothing else.
const isDirectInvocation = () => { try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isDirectInvocation()) process.exitCode = await main(process.argv.slice(2));
