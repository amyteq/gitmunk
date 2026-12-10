import { LIMIT_DIAGNOSTIC, PROFILE_NAME, activeCooling, codexHome, coolUntil, loadCodexProfile, profileRoutes, profileWait, rateLimitSign,
  readCodexUsage, resolveCodex, selectProfile } from '../../../scripts/codex-profiles.mjs';
export { readToml, resolveCodex } from '../../../scripts/codex-profiles.mjs';
import { LIMIT, claudeCompaction, claudeEnvironment, codexCompaction, integerLimit } from '../../../scripts/compaction.mjs';
import { chooseAccount, isMetered, readSnapshot } from '../../../scripts/account-usage.mjs';
import { accountLogin, currentAccountDir, launchReceipt, listAgents } from '../../../scripts/session.mjs';
import { parseProfile, readSettings, roleDefaults, sharedSetting } from '../../../scripts/settings.mjs';
import { transcriptPath } from '../../dev-batch/scripts/sessions.mjs';
import { summarizeTranscript } from '../../dev-batch/scripts/metrics.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path, { basename, dirname, isAbsolute, join } from 'node:path';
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
const GRACE_MS = 2000;
const STREAM_LIMIT = 4 << 20;
// A detached group survives its launcher, so a signal to the helper stops every group still live.
const groups = new Set();
// An expired subprocess answers nothing, so its phase ends as a timeout instead of continuing from a missing answer.
const timeouts = [];
// The background route's one deadline: no call starts after it, and a call still running at it is killed with its group at once.
let deadline = Infinity;
const killGroup = (pid, signal) => { try { process.kill(-pid, signal); } catch { /* the group has already gone */ } };
const stopGroups = (signal) => { for (const pid of groups) killGroup(pid, 'SIGKILL'); process.exit(signal === 'SIGINT' ? 130 : 143); };
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stopGroups);

const ROUTES = {
  codex: { cli: 'codex' },
  claude: { cli: 'claude' },
};
const PHASES = { reviewer: ['review', 'closing-review', 'final-review'], writer: ['writer', 'closing-writer'] };
const QUOTE_HANDOFF = 'For line-number checks on known quotes in saved evidence, return candidates for the coordinator to verify with check-text.mjs. '
  + 'In the relevant finding or disposition, give the snapshot-relative file and an exact single-line literal that occurs on only one line of it. '
  + 'Skip inline lookup loops and leave the manifest to the coordinator. Pass this rule to any reader already authorized to supply evidence. Do not start subagents.';
// The background route's only prompt argument, the same for every packet: the brief and evidence travel in the appended
// system-prompt file, so no packet text reaches the command line and its 131,072-byte argument limit.
export const FIRST_MESSAGE = 'Carry out the review phase described in your system prompt and reply with its report only.';
// Estimated tokens: the packet's UTF-8 bytes / 2, rounded up, over-counts the ~2.1 characters per token observed in reviews.
export const DEFAULT_TOKEN_BUDGET = 100000;
const POLL_MS = 5000;
// A listed background session in one of these states has ended; one in another state after it answered is still active.
const ENDED = new Set(['done', 'stopped', 'failed']);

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

// Every probe and phase runs as its own process group, so a timeout, or the end of the phase,
// stops the whole tree, including children that outlive their parent.
// A `background` call keeps a listing of every session the account has run whole, and a session daemon it starts outlives it.
function runBounded(command, args, { cwd, env, prompt, timeoutSeconds, label, onLine, background = false }) {
  return new Promise((resolve) => {
    const started = Date.now();
    // A timer can fire a millisecond early, so the kill gets one more: it never comes before the deadline, and no call starts after it.
    const limit = Math.min(timeoutSeconds * 1000, deadline - started);
    if (limit <= 0) { timeouts.push(`${label} did not start: the deadline had passed`); return resolve({ stdout: '', stderr: '', timedOut: true, elapsedMs: 0, code: null, signal: null }); }
    const out = [];
    const err = [];
    let timedOut = false;
    let settled = false;
    const lines = onLine && lineReader(onLine);
    const child = spawn(command, args, { cwd, env, detached: true, stdio: [prompt ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    groups.add(child.pid);
    const signalGroup = (signal) => killGroup(child.pid, signal);
    const finish = (fields) => {
      if (settled) return;
      settled = true;
      lines?.end();
      clearTimeout(timer); groups.delete(child.pid);
      if (timedOut) timeouts.push(`${label} timed out after ${Math.round((Date.now() - started) / 1000)}s`);
      resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
        timedOut, elapsedMs: Date.now() - started, ...fields });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(deadline < Infinity ? 'SIGKILL' : 'SIGTERM');
      setTimeout(() => {
        signalGroup('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
      }, GRACE_MS).unref();
    }, limit + 1);
    // Each stream is capped, so a flooding or malfunctioning CLI cannot exhaust the helper before its timeout.
    const cap = background ? Infinity : STREAM_LIMIT;
    const capture = (sink) => { let size = 0; return (chunk) => { if (size > cap) return; size += chunk.length;
      sink.push(size <= cap ? chunk : Buffer.concat([chunk.subarray(0, cap + chunk.length - size), Buffer.from('\n[stream truncated]\n')])); }; };
    const keep = capture(out);
    child.stdout.on('data', (chunk) => { lines?.write(chunk); keep(chunk); });
    child.stderr.on('data', capture(err));
    child.on('error', (error) => finish({ code: null, signal: null, spawnError: error.code ?? error.message }));
    if (!background) child.on('exit', () => signalGroup('SIGKILL'));
    child.on('close', (code, signal) => finish({ code, signal }));
    if (prompt) {
      child.stdin.on('error', () => {});
      child.stdin.end(Buffer.concat([prompt, Buffer.from(`\n\n${QUOTE_HANDOFF}\n`)]));
    }
  });
}

const git = async (worktree, args, timeoutSeconds) => {
  const result = await runBounded('git', ['-C', worktree, ...args], { env: process.env, timeoutSeconds, label: `git ${args[0]}` });
  return result.code === 0 ? result.stdout.trim() : null; };

// ---- The bounded worker: every model-directed read, edit and command runs apart from the logged-in CLI. ----

export const BOUNDED_SHELL = fileURLToPath(new URL('./bounded-shell.sh', import.meta.url));
const real = (path) => { try { return realpathSync(path); } catch { return null; } };
// By the platform's own path rules, so on Windows the comparison ignores case and accepts either separator.
export const covers = (outer, inner, native = path) => { const rel = native.relative(outer, inner); return rel !== '..' && !rel.startsWith(`..${native.sep}`) && !native.isAbsolute(rel); };
// The first of `mounts` that holds `dir`, by real path: a host-written file there is in reach of the worker or the PR.
const within = (dir, mounts) => mounts.map(real).find((mount) => mount && covers(mount, real(dir)));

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
async function writerPermissions(request, probeSeconds) {
  const remote = request.push && await git(request.worktree, ['remote', 'get-url', '--push', request.push], probeSeconds);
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

// A transcript stores each content block of an assistant message as its own line. The answer joins the text blocks of the last
// assistant message after the last user entry, the final turn, and counts only if the one-fence rule leaves more than whitespace.
function finalAnswer(transcript) {
  const entries = transcript.split('\n').map(streamEvent).filter((entry) => ['user', 'assistant'].includes(entry?.type) && isTable(entry.message));
  const turn = entries.slice(entries.findLastIndex((entry) => entry.type === 'user') + 1);
  const last = turn.at(-1);
  if (!last || last.isApiErrorMessage) return {};
  const parts = last.message.id ? turn.filter((entry) => entry.message.id === last.message.id) : [last];
  const report = unwrapReport(parts.flatMap((entry) => (Array.isArray(entry.message.content) ? entry.message.content : []))
    .filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join(''));
  return report.blocker || report.text.trim() ? { report, model: typeof last.message.model === 'string' ? last.message.model : null } : {};
}

// The background route: one named `claude --bg` session with no tools, run from the phase's scratch directory, so no PR file
// loads. One deadline, counted from the start of the phase, bounds the preflight, the launch and every listing. A session still
// active at the deadline, or active after it answered, is stopped and its transcript read again; one that has ended is read once.
async function runBackground(request, record, env, scratch, probeSeconds, finish) {
  const inside = within(scratch, [request.worktree]);
  if (inside) { record.blockers.push(`scratch: the scratch directory lies inside the worktree ${inside}; set TMPDIR outside it`); return finish('refused'); }
  const name = `${request.runId}-r${request.round}-${request.phase}-${request.attempt}`;
  const appended = join(scratch, 'packet.md');
  const [brief, ...evidence] = request.packet;
  writeFileSync(appended, Buffer.concat([brief.data, ...evidence.flatMap((file) => [Buffer.from(`\n\n## Evidence file: ${basename(file.path)}\n\n`), file.data]),
    Buffer.from(`\n\n${QUOTE_HANDOFF}\n`)]), { mode: 0o600 });
  const started = Date.parse(record.started_at);
  // After the deadline, or once the session has ended or answered, the stop and the post-phase checks share one more probe limit.
  const end = deadline, closing = end + probeSeconds * 1000, configDir = currentAccountDir(env);
  const claude = async (args) => { const result = await runBounded('claude', args, { cwd: scratch, env: { ...env, CLAUDE_CONFIG_DIR: configDir }, timeoutSeconds: probeSeconds, label: `claude ${args[0]}`, background: true });
    return { ...result, error: result.timedOut ? { message: 'timed out' } : result.spawnError && { message: result.spawnError } }; };
  const args = ['--bg', '--name', name, '--remote-control', name, ...(request.compaction.window ? ['--autocompact', request.compaction.window] : []),
    ...(request.model ? ['--model', request.model] : []), ...(request.effort ? ['--effort', request.effort] : []),
    // D2: no tools, no user or plugin hooks, no MCP server and user settings only; managed (policy) hooks are the administrator's and still run.
    '--tools', '', '--setting-sources', 'user', '--settings', JSON.stringify({ disableAllHooks: true }),
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--append-system-prompt-file', appended, '--', FIRST_MESSAGE];
  record.compaction = request.compaction;
  const timedOut = () => ({ transport_failure: `timeout after ${Math.round((Date.now() - started) / 1000)}s` });
  if (Date.now() >= end) return finish('timeout', timedOut());
  const launched = await claude(args);
  const receipt = launchReceipt(launched);
  // Any printed receipt means the helper owns the session, whatever the exit code.
  const id = receipt.id ?? /backgrounded · ([a-f0-9]{8})/.exec(launched.stdout)?.[1];
  record.exit_code = launched.code;
  record.background = { name, id: id ?? null };
  const output = { output: '', meta: `${launched.stdout}${launched.stderr}` };
  let keep = false;
  // The reviewer post-phase check; as on the foreground route, only a collected answer is blocked by a changed worktree.
  const ended = async (status, fields) => { deadline = closing; record.elapsed_seconds = Math.round((Date.now() - started) / 1000);
    record.head_after = await git(request.worktree, ['rev-parse', 'HEAD'], probeSeconds);
    record.dirty_after = (await git(request.worktree, ['status', '--porcelain'], probeSeconds)) !== '';
    if (!status && (record.head_after !== record.head_before || record.dirty_after)) record.blockers.push('read-only violation: the reviewer changed the worktree');
    return { ...finish(status ?? (record.blockers.length ? 'blocked' : 'completed'), fields, keep), output }; };
  // A session the helper may have started but cannot show to have stopped keeps its files, and the record says how to stop it.
  const unstopped = () => { keep = true; record.blockers.push(`background: session ${name} (${id ?? 'no receipt'}) may still be running; stop it, then remove ${scratch}`); };
  const halt = async () => { deadline = closing; if ((await claude(['stop', id])).code !== 0) unstopped(); };
  // Discovery and reading fail alike, with the filesystem's cause, so an unreadable account directory still ends in a record.
  const transcript = (session) => { try { const file = typeof session === 'string' && session ? transcriptPath(configDir, session) : null;
    return file ? { text: readFileSync(file, 'utf8') } : { cause: `no transcript of session ${session ?? '(none listed)'} under ${configDir}/projects` };
  } catch (error) { return { cause: `the transcript of session ${session} cannot be read (${error.code ?? error.message})` }; } };
  // Only a non-zero exit that printed no receipt shows that no session started.
  if (receipt.error) { if (id) await halt(); else if (!(launched.code > 0)) unstopped();
    return launched.timedOut ? ended('timeout', timedOut()) : ended('failed', { transport_failure: `claude --bg: ${receipt.error.split('\n')[0].slice(0, 240)}` }); }
  let entry, read, answer, expired;
  for (;;) {
    // A listing that runs out of time, killed at the deadline or at its probe limit, ends the wait as a timeout.
    const listing = Date.now() < end ? await claude(['agents', '--json', '--all']) : null;
    expired = !listing || listing.timedOut; if (expired) break;
    const list = listAgents({ run: () => listing });
    if (list.error) record.background.listing_error = list.error;
    entry = Array.isArray(list) ? list.find((agent) => agent.id === id) : undefined;
    if (entry) Object.assign(record.background, { session: entry.sessionId ?? null, state: entry.state ?? null });
    read = entry && entry.state !== 'working' ? transcript(entry.sessionId) : {};
    answer = read.text === undefined ? {} : finalAnswer(read.text);
    if (entry && (ENDED.has(entry.state) || answer.report)) break;
    await new Promise((resolve) => { setTimeout(resolve, Math.min(POLL_MS, end - Date.now() + 1)); });
  }
  // A follow-up can reach an active session while it is stopped, so the answer collected is the final turn after the stop.
  if (expired || !ENDED.has(entry.state)) { await halt(); read = entry ? transcript(entry.sessionId) : {}; answer = read.text === undefined ? {} : finalAnswer(read.text); }
  output.output = read.text ?? '';
  const summary = summarizeTranscript(output.output.split('\n'));
  // summarizeTranscript skips a message without usage and zero-fills a missing counter, so every billable message must report all four.
  const billable = output.output.split('\n').map(streamEvent).filter((event) => event?.type === 'assistant' && !event.isApiErrorMessage && event.message?.model !== '<synthetic>');
  const full = (usage) => isTable(usage) && ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'].every((key) => count(usage[key]));
  const whole = billable.every((event) => (event.message?.usage ? full(event.message.usage)
    : typeof event.message?.id === 'string' && billable.some((other) => other.message?.id === event.message.id && full(other.message.usage))));
  const tokens = usageOf(!whole ? null : summary.requests ? [[summary.tokens.input, summary.tokens.cacheRead, summary.tokens.cacheWrite, summary.tokens.output]] : [],
    { cost_usd: summary.costUsd, source: 'claude:transcript' });
  if (tokens.usage) tokens.usage.input += tokens.usage.cached_input + tokens.usage.cache_write;
  Object.assign(record, tokens);
  if (expired) return ended('timeout', timedOut());
  record.observed = { provider: 'claude', model: answer.model ?? null, reported_model: answer.model ?? null, context: 'N/A (not emitted)',
    effort: /Unknown --effort value/.test(output.meta) ? 'rejected' : request.effort ? `${request.effort} (requested)` : 'N/A (not emitted)',
    session: entry.sessionId ?? null, completed: answer.report !== undefined };
  if (read.cause) return ended('failed', { transport_failure: `transcript: ${read.cause}` });
  if (!answer.report) return ended('failed', { transport_failure: `report: the session ended (${entry.state}) without a final answer` });
  record.blockers.push(...verify(request, record.requested, record.observed));
  if (answer.report.blocker) record.blockers.push(answer.report.blocker); else output.report = answer.report.text;
  return ended();
}

async function runPhase(request) {
  const route = ROUTES[request.provider];
  const probeSeconds = Math.min(PROBE_SECONDS, request.timeout);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !SESSION_VARIABLE.test(name) || (route.cli === 'claude' && CLAUDE_ROUTE.test(name))));
  const record = { run_id: request.runId, round: request.round, phase: request.phase, attempt: request.attempt,
    role: request.role, provider: route.cli, route: Array.isArray(request.profile) ? null : request.profile ? `profile:${request.profile}` : 'cli-configured',
    launch: request.route, worktree: request.worktree,
    requested: { model: request.model ?? null, effort: request.effort ?? null, profile: request.profile ?? null },
    packet: request.packet.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
    started_at: new Date().toISOString(), blockers: [], coordinator: [], usage: null, usage_reason: 'not-run' };
  const secrets = Object.entries(env).filter(([name, value]) => /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/.test(name) && value.length >= 8).map(([, value]) => value);
  let scratch;
  let lastDir;
  const finish = (status, fields = {}, keep = false) => {
    for (const dir of keep ? [] : [scratch, lastDir]) if (dir) rmSync(dir, { recursive: true, force: true });
    // A timeout outranks every other outcome but `failed`, which keeps its cause and lists the timeouts beside it.
    if (timeouts.length) { if (status !== 'failed') status = 'timeout'; fields = { timeouts, transport_failure: timeouts[0], ...fields }; }
    Object.assign(record, fields, { status, ended_at: record.ended_at ?? new Date().toISOString() });
    return { status, record, secrets }; };

  const background = request.route === 'background';
  if (background) {
    const bytes = record.packet.reduce((total, file) => total + file.bytes, 0);
    const estimate = Math.ceil(bytes / 2);
    record.token_budget = { bytes, estimate, budget: request.budget };
    if (estimate > request.budget) {
      console.error('launch-phase: the packet is over its token budget; stage it smaller or pass a larger --token-budget');
      for (const file of record.packet) console.error(`  ${file.path}: ${file.bytes} bytes`);
      console.error(`  estimate: ${estimate} tokens (${bytes} bytes / 2, rounded up); budget: ${request.budget} tokens`);
      record.blockers.push(`token-budget: the packet's ${bytes} bytes are estimated at ${estimate} tokens, over the budget of ${request.budget}`);
      return finish('refused');
    }
    deadline = Date.parse(record.started_at) + request.timeout * 1000;
  }
  record.head_before = await git(request.worktree, ['rev-parse', 'HEAD'], probeSeconds);
  if (record.head_before !== request.expectedHead) {
    record.blockers.push(`head-mismatch: worktree HEAD ${record.head_before ?? 'unreadable'} differs from expected ${request.expectedHead}`);
  } else if ((await git(request.worktree, ['status', '--porcelain'], probeSeconds)) !== '') {
    record.blockers.push('dirty-worktree: the worktree has uncommitted changes or its status is unreadable');
  }
  // The bounded worker is built on Linux namespaces, bubblewrap for Claude and Codex's Linux sandbox; elsewhere no role runs.
  if (process.platform !== 'linux' && !background) record.blockers.push(`bounded-tools: role tools run only in the Linux bounded worker, not on ${process.platform}`);
  const home = codexHome(env);
  const resolved = route.cli === 'codex' ? resolveCodex(env.PATH ?? '', env) : {};
  const readUsage = () => readCodexUsage(resolved.exe, env, Date.now(), Math.min(5000, probeSeconds * 1000));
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
  if (route.cli === 'claude' && !background) {
    const blocker = managedSandboxBlocker(env.DEV_REVIEW_PR_MANAGED_SETTINGS_DIR || '/etc/claude-code');
    if (blocker) record.blockers.push(blocker);
  }
  if (!record.blockers.length && request.role === 'writer') record.permissions = await writerPermissions(request, probeSeconds);
  if (record.permissions?.edit === 'not-writable') record.blockers.push('writer-permission: the worktree is not writable, so the phase could produce no change');
  if (timeouts.length || record.blockers.length) return finish('refused');

  // Every Codex call starts the binary resolved here, so an update that switches releases mid-launch cannot swap it.
  // Without one, a PATH lookup of `codex` would search the relative components resolveCodex skips.
  if (resolved.exe === null) { record.blockers.push('codex: no executable codex in an absolute PATH directory; check the installed CLI'); return finish('refused'); }
  const cli = resolved.exe ?? route.cli;
  const version = await runBounded(cli, ['--version'], { env, timeoutSeconds: probeSeconds, label: `${route.cli} --version` });
  record.cli_version = version.code === 0 ? version.stdout.trim().split('\n').at(-1) : 'unverified';
  if (timeouts.length) return finish('timeout');
  if (version.code !== 0) { record.blockers.push(`${route.cli}: version probe failed; check the installed CLI`); return finish('refused'); }
  scratch = mkdtempSync(join(tmpdir(), 'dev-review-pr-'));
  if (background) return runBackground(request, record, claudeEnvironment(env, request.compaction), scratch, probeSeconds, finish);
  const gitDirs = await git(request.worktree, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], probeSeconds);
  const bounds = { scratch, path: env.PATH ?? '', read: [...toolchainDirs(env.PATH ?? '', process.env), ...(resolved.release ? [resolved.release] : [])],
    git: [...new Set((gitDirs ?? '').split('\n').filter(Boolean))] };
  if (route.cli === 'codex') {
    // The CLI writes -o as a host process, so a path the worker could reach would let a role plant the report or redirect the write.
    lastDir = mkdtempSync(join(tmpdir(), 'dev-review-pr-last-'));
    bounds.last = join(lastDir, 'last-message.md');
    const inside = within(lastDir, [request.worktree, scratch, ...bounds.read, ...bounds.git]);
    if (inside) { record.blockers.push(`bounded-tools: the last-message directory lies inside the worker mount ${inside}; set TMPDIR outside it`); return finish('refused'); }
  }
  if (route.cli === 'codex') {
    try {
      const { settings, evidence } = codexCompaction({ ...codex.sizing, executable: cli }, env, Math.min(3000, probeSeconds * 1000));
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
    const probe = await runBounded(BOUNDED_SHELL, ['true'], { cwd: request.worktree, env: phaseEnv, timeoutSeconds: probeSeconds, label: 'bounded-shell probe' });
    if (timeouts.length) return finish('timeout');
    if (probe.code !== 0) {
      record.blockers.push(`bounded-shell: the worker could not start (${probe.stderr.trim().split('\n')[0]?.slice(0, 160) || `exit ${probe.code}`}); it needs bubblewrap and unprivileged user namespaces`);
      return finish('refused');
    }
  } else {
    // `codex sandbox` has no --ignore-user-config, so it gets an empty CODEX_HOME: configuration the phase ignores cannot
    // change its result. Only exit 0 lets the phase start, so a CLI whose `codex sandbox` differs fails closed.
    const home = mkdtempSync(join(tmpdir(), 'dev-review-pr-codex-home-'));
    const probe = await runBounded(cli, ['sandbox', ...profile, '--', 'true'], { cwd: request.worktree, env: { ...phaseEnv, CODEX_HOME: home },
      timeoutSeconds: probeSeconds, label: 'codex sandbox probe' });
    rmSync(home, { recursive: true, force: true });
    if (timeouts.length) return finish('timeout');
    if (probe.code !== 0) {
      // Codex warns first when CODEX_HOME is a temporary directory, so the first line that is not a warning follows the first line.
      const lines = probe.stderr.trim().split('\n');
      const cause = [...new Set([lines[0], lines.find((line) => !line.startsWith('WARNING:'))])].filter(Boolean)
        .map((line) => line.slice(0, 160)).join('; ') || `exit ${probe.code}`;
      record.blockers.push(`bounded-tools: codex sandbox could not run a command under the phase's permission profile (${cause})`);
      return finish('refused');
    }
  }
  const link = gitLink(request.worktree);
  record.started_at = new Date().toISOString();
  const isCodex = route.cli === 'codex';
  const events = isCodex ? codexEvents() : claudeEvents();
  record.compaction = request.compaction;
  const phase = await runBounded(cli, args, { cwd: request.worktree, env: phaseEnv, prompt: request.packet[0].data,
    timeoutSeconds: request.timeout, label: `the ${request.role} phase`, onLine: events.line });
  record.ended_at = new Date().toISOString();
  record.elapsed_seconds = Math.round(phase.elapsedMs / 1000);
  record.exit_code = phase.code;
  // Codex reports no denials; its uncommitted change is the coordinator's to commit, never a denial.
  const { denied = [], toolBlocker, text, tokens, ...observed } = isCodex ? codexObserved(events, codex.identity) : claudeObserved(events, phase, request);
  record.observed = observed;
  Object.assign(record, tokens);
  // A failed --json run reports its cause as events and may leave stderr empty.
  record.errors = [...(events.errors ?? []), ...errorLines(phase.stderr)].slice(0, 3);
  if (gitLink(request.worktree) !== link) {
    record.blockers.push('git-metadata: the phase changed the worktree\'s .git entry, so no Git command runs in it; inspect it before any commit');
    return { ...finish('blocked'), output: { output: phase.stdout, meta: phase.stderr } };
  }
  record.head_after = await git(request.worktree, ['rev-parse', 'HEAD'], probeSeconds);
  record.dirty_after = (await git(request.worktree, ['status', '--porcelain'], probeSeconds)) !== '';
  record.commits = record.head_after && record.head_after !== record.head_before
    ? ((await git(request.worktree, ['log', '--format=%H%x09%an <%ae>%x09%cn <%ce>', `${record.head_before}..${record.head_after}`], probeSeconds)) ?? '')
      .split('\n').filter(Boolean).map((line) => { const [sha, author, committer] = line.split('\t'); return { sha, author, committer }; }) : [];
  record.denied = denied;
  const output = { output: phase.stdout, meta: phase.stderr };

  if (phase.timedOut) return { ...finish('timeout', { transport_failure: `timeout after ${record.elapsed_seconds}s` }), output };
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
    return { ...finish('failed', { transport_failure: record.errors[0] ?? phase.spawnError ?? `exit ${phase.code}${phase.signal ? ` (${phase.signal})` : ''}` }), output };
  }
  record.blockers.push(...verify(request, record.requested, observed));
  if (toolBlocker) record.blockers.push(toolBlocker);
  const report = isCodex ? lastMessage(bounds.last) : unwrapReport(text);
  if (report.blocker) record.blockers.push(report.blocker); else output.report = report.text;
  if (request.role === 'reviewer' && (record.head_after !== record.head_before || record.dirty_after)) record.blockers.push('read-only violation: the reviewer changed the worktree');
  return { ...finish(record.blockers.length ? 'blocked' : 'completed'), output };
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
  if (descends.code !== 0) return [false, [timeouts[0] ?? `${sha} is not a commit descending from ${record.head_before}`]];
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
    const allowed = [...FLAGS[command], ...(command === 'run'
      ? ['model', 'effort', 'profile', 'push', 'model-auto-compact-token-limit', 'route', 'evidence', 'token-budget'] : [])];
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
  if (!RUN_ID.test(given['run-id'])) fail('--run-id must be 1-64 letters, digits, dots, dashes or underscores');
  if (!/^[0-9a-f]{40}$/.test(given['expected-head'])) fail('--expected-head must be a full 40-character commit SHA');
  if (!existsSync(absolute(given.worktree, 'worktree')) || !statSync(given.worktree).isDirectory()) fail('--worktree must be an existing directory');
  if (!existsSync(absolute(given.prompt, 'prompt')) || !statSync(given.prompt).isFile()) fail('--prompt must be an existing file');
  checkRoute(given);
  if (Object.hasOwn(given, 'push') && (given.role !== 'writer' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(given.push))) fail('--push names one remote a writer phase is authorized to push to');
  const route = given.route ?? 'foreground';
  if (!['foreground', 'background'].includes(route)) fail('--route must be foreground or background');
  if (route === 'background' && (given.provider !== 'claude' || given.role !== 'reviewer')) fail('--route background runs only a claude reviewer phase');
  if (route !== 'background' && (Object.hasOwn(given, 'evidence') || Object.hasOwn(given, 'token-budget'))) fail('--evidence and --token-budget need --route background');
  let evidence = [];
  if (Object.hasOwn(given, 'evidence')) {
    if (!existsSync(absolute(given.evidence, 'evidence')) || !statSync(given.evidence).isDirectory()) fail('--evidence must be an existing directory');
    evidence = readdirSync(given.evidence, { withFileTypes: true })
      .map((entry) => (entry.isFile() ? join(given.evidence, entry.name) : fail(`--evidence holds ${entry.name}, which is not a regular file`))).sort();
  }
  const budget = Object.hasOwn(given, 'token-budget') ? positive(given['token-budget'], 'token-budget') : DEFAULT_TOKEN_BUDGET;
  // Read once, before any CLI call, so the record, the budget, the appended file and the phase's stdin are the same bytes.
  const packet = [given.prompt, ...evidence].map((path) => { const data = readFileSync(path);
    return { path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), data }; });
  return { command, provider: given.provider, role: given.role, phase: given.phase, runId: given['run-id'], route, budget, packet,
    round: positive(given.round, 'round'), attempt: positive(given.attempt, 'attempt'), timeout: positive(given.timeout, 'timeout'),
    worktree: given.worktree, expectedHead: given['expected-head'], push: given.push,
    output: destination(given.output, 'output'), meta: destination(given.meta, 'meta'), record: destination(given.record, 'record'),
    report: destination(given.report, 'report'),
    model: given.model, effort: given.effort, profile: given.profile, limit: given['model-auto-compact-token-limit'] };
}

// Also where JSON escapes a secret once or twice, as JavaScript does or, with \uXXXX for non-ASCII, as Python's json.dumps does.
const ascii = (text) => text.replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
const escaped = (secret, times, wide) => (times ? escaped((wide ? ascii : String)(JSON.stringify(secret).slice(1, -1)), times - 1, wide) : secret);
const redact = (text, secrets) => secrets.flatMap((secret) => [2, 1, 0].flatMap((times) => [escaped(secret, times, true), escaped(secret, times)]))
  .reduce((value, form) => value.split(form).join('<redacted>'), text);

async function main(argv) {
  let request;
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
    const { status, record, secrets, output } = await runPhase(request);
    if (output) {
      writeFileSync(request.output, redact(output.output, secrets));
      writeFileSync(request.meta, redact(output.meta, secrets));
      if (output.report !== undefined) writeFileSync(request.report, redact(output.report, secrets));
    }
    // The record is redacted value by value, so a secret that spans its JSON delimiters cannot change them.
    const clean = (key, value) => (typeof value === 'string' ? redact(value, secrets) : value);
    writeFileSync(request.record, `${JSON.stringify(record, clean, 2)}\n`);
    console.log(JSON.stringify({ status, record: request.record, blockers: JSON.stringify(record.blockers, clean) }));
    return status === 'completed' ? 0 : 1;
  } catch (error) {
    // A usage, read or write failure is a phase that did not run, never a pass.
    console.error(`launch-phase: ${error.message}`);
    if (error instanceof AccountUnavailable) return 1;
    if (error instanceof InputError) {
      console.error(`Usage: node launch-phase.mjs run ${FLAGS.run.map((flag) => `--${flag} VALUE`).join(' ')} [--model MODEL] [--effort LEVEL] [--profile CODEX_PROFILE] [--model-auto-compact-token-limit TOKENS] [--push REMOTE] [--route foreground|background] [--evidence DIR] [--token-budget TOKENS]`);
      console.error('       node launch-phase.mjs attribute --record PATH --operation commit|push --sha SHA');
      console.error('       node launch-phase.mjs settings [pr=<n>] [rounds] [reviewer] [fixer]');
    }
    return 2;
  }
}

// Only a direct run executes the CLI; an importing caller gets the module and nothing else.
const isDirectInvocation = () => { try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isDirectInvocation()) process.exitCode = await main(process.argv.slice(2));
