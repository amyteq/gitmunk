import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';
import { BOUNDED_SHELL, FIRST_MESSAGE, covers, readToml, resolveCodex, toolchainDirs } from './launch-phase.mjs';
import { createHash } from 'node:crypto';

const HELPER = fileURLToPath(new URL('./launch-phase.mjs', import.meta.url));
const noInput = { stdio: ['ignore', 'pipe', 'pipe'] };
const GIT = execFileSync('sh', ['-c', 'command -v git'], noInput).toString().trim();
// A git that hangs on one subcommand and hands every other call to the real binary, so a single
// probe can expire while the rest of the launch sees what it normally would.
const gitStub = (hang) => `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('${hang}')) setTimeout(() => {}, 30000);
else process.exit(require('node:child_process').spawnSync('${GIT}', args, { stdio: 'inherit' }).status ?? 1);
`;
const KEY = 'SENTINEL-API-KEY-7f3a';
// The tests may themselves run inside a Claude Code or Codex session; its variables must not reach the fixtures.
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:CLAUDE|CODEX_COMPANION_)/.test(name)));

// One stub serves as both CLIs. It logs its argv and credential environment, then behaves as
// the STUB_* variables ask: the tests' only stand-in for the real providers.
const STUB = `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync, writeSync } = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const cli = require('node:path').basename(process.argv[1]);
const argv = process.argv.slice(2);
const env = process.env;
// A CLI that handles SIGTERM keeps running until it is killed.
if (env.STUB_IGNORE_TERM) process.on('SIGTERM', () => {});
if (env.STUB_READING !== undefined) {
  // These short RPC replies and terminal errors must reach the launcher before process.exit().
  console.log = line => writeSync(1, line + '\\n');
  console.error = line => writeSync(2, line + '\\n');
}
// Like Codex, a phase loads config.toml, and starts each configured MCP server beside the CLI, unless user configuration is ignored.
const mcp = cli === 'codex' && argv[0] === 'exec' && !argv.includes('--ignore-user-config')
  ? [...readFileSync(env.CODEX_HOME + '/config.toml', 'utf8').matchAll(/^\\[mcp_servers\\.([^\\]]+)\\]/gm)].map((match) => match[1]) : [];
appendFileSync(env.STUB_LOG, JSON.stringify({ cli, bin: process.argv[1], argv, at: Date.now(), mcp, home: env.CODEX_HOME ?? null,
  key: env.AZURE_OPENAI_API_KEY ?? null, openai: env.OPENAI_API_KEY ?? null,
  disabled: env.DISABLE_AUTO_COMPACT ?? null, window: env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? null,
  prefix: env.CLAUDE_CODE_SHELL_PREFIX ?? null, mode: env.BOUNDED_MODE ?? null, keys: Object.keys(env).sort(),
  worker: Object.fromEntries(Object.entries(env).filter(([n]) => /^(?:BOUNDED_|TMPDIR$|CLAUDE_CODE_SHELL_PREFIX$)/.test(n))),
  session: Object.fromEntries(Object.keys(env).filter((n) => /^(CLAUDE|CODEX_COMPANION_)/.test(n) && n !== 'CLAUDE_CODE_SHELL_PREFIX').sort()
    .map((n) => [n, env[n] === 'sentinel:' + n])) }) + '\\n');
const after = (flag) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
if (env.STUB_HANG && argv.includes(env.STUB_HANG)) { setTimeout(() => {}, 30000); return; }
if (argv[0] === 'debug' && argv.slice(1).join(' ') === 'models --bundled') { console.log(env.STUB_CATALOG ?? '{"models":[]}'); process.exit(0); }
if (argv[0] === 'app-server') {
  const rl = require('node:readline').createInterface({ input: process.stdin });
  let initialized = false;
  rl.on('line', line => {
    const { method, id } = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
    else if (method === 'initialized') initialized = true;
    else if (method === 'account/rateLimits/read' && initialized) {
      if (env.STUB_READING === 'exit') process.exit(1);
      if (env.STUB_READING === 'timeout') return;
      const reading = env.STUB_NEXT && require('node:fs').existsSync(env.STUB_LOG + '.ended') ? env.STUB_NEXT : env.STUB_READING;
      console.log(JSON.stringify({ id, result: { rateLimits: JSON.parse(reading) } }));
    } else process.exit(2);
  });
  return;
}
if (argv[0] === 'sandbox') {
  if (env.STUB_SANDBOX_EXIT) { if (env.STUB_SANDBOX_ERR) console.error(env.STUB_SANDBOX_ERR); process.exit(Number(env.STUB_SANDBOX_EXIT)); }
  // Like Codex 0.169.0-0.171.0, the sandbox runs its own binary again inside bubblewrap, which sees only the mounts passed.
  const self = require('node:fs').realpathSync(process.argv[1]);
  const table = argv.find((a) => a.startsWith('permissions.bounded.filesystem=')) ?? '';
  const mounts = [...table.matchAll(/"((?:[^"\\\\]|\\\\.)*)"="read"/g)].map((match) => JSON.parse('"' + match[1] + '"'));
  if (!mounts.some((dir) => self === dir || self.startsWith(dir + '/'))) { console.error('bwrap: execvp ' + self + ': No such file or directory'); process.exit(1); }
  process.exit(0);
}
if (argv[0] === '--version') {
  // A coordinator that revises the brief during preflight: the phase must still receive the bytes the record hashes.
  if (env.STUB_REWRITE) writeFileSync(env.STUB_REWRITE, 'Revised prompt\\n');
  if (env.STUB_VERSION_FAIL) process.exit(1); console.log(cli + ' 9.9.9'); process.exit(0);
}
if (argv[0] === 'login') { console.log(env.STUB_LOGIN ?? 'Logged in using ChatGPT'); process.exit(0); }
if (argv.join(' ') === 'auth status --json') {
  console.log(JSON.stringify({ loggedIn: env.STUB_LOGGED_OUT !== env.CLAUDE_CONFIG_DIR, apiProvider: 'firstParty' }));
  process.exit(0);
}
// Like Claude Code 2.1.340's background sessions: --bg prints a receipt, \`agents --json --all\` lists the session, and its
// transcript sits under CLAUDE_CONFIG_DIR/projects. STUB_BG_STATE is the state of each listing in turn, the last one repeating;
// the session writes its reply when it reaches the last state (at launch when there is one). The fake copies the appended file.
function bgTranscript(fs, bg, answered) {
  const usage = { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 100, cache_read_input_tokens: 50 };
  const message = (content) => ({ type: 'assistant', message: { id: 'msg-1', model: bg.model, content, usage } });
  const reply = env.STUB_BG_REPLY === undefined ? 'OK' : JSON.parse(env.STUB_BG_REPLY);
  let lines = [{ type: 'user', message: { role: 'user', content: bg.first } }];
  if (answered && reply !== null) lines.push(message([{ type: 'thinking', thinking: 'weighing' }]), message([{ type: 'text', text: reply }]));
  if (env.STUB_BG_TRANSCRIPT) lines = JSON.parse(env.STUB_BG_TRANSCRIPT);
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  if (env.STUB_BG_PROJECTS === 'file') return fs.writeFileSync(env.CLAUDE_CONFIG_DIR + '/projects', '');
  if (env.STUB_BG_PROJECTS === 'none') return;
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR + '/projects/-stub', { recursive: true });
  fs.writeFileSync(env.CLAUDE_CONFIG_DIR + '/projects/-stub/' + bg.sessionId + '.jsonl', lines.map((line) => JSON.stringify(line) + '\\n').join(''));
}
const bgStates = (env.STUB_BG_STATE ?? 'done').split(',');
if (argv[0] === '--bg') {
  const fs = require('node:fs');
  fs.copyFileSync(after('--append-system-prompt-file'), env.STUB_LOG + '.appended');
  if (env.STUB_BG_ECHO) console.error(env.STUB_BG_ECHO);
  if (env.STUB_BG_RECEIPT !== undefined) { console.log(env.STUB_BG_RECEIPT); process.exit(0); }
  if (env.STUB_BG_REFUSE) { console.error('Error: synthetic refusal'); process.exit(2); }
  if (env.STUB_BG_TOUCH) fs.writeFileSync(env.STUB_BG_TOUCH, 'changed during the review');
  const bg = { id: 'b9a8c7d6', sessionId: '00000000-0000-4000-8000-00000000b001', name: after('--name'), cwd: process.cwd(), kind: 'background',
    model: env.STUB_MODEL ?? after('--model') ?? 'configured-claude', first: argv.at(-1) };
  fs.writeFileSync(env.STUB_LOG + '.bg', JSON.stringify(bg));
  bgTranscript(fs, bg, bgStates.length === 1);
  // A session daemon the launch starts in its own process group must outlive the launch.
  if (env.STUB_BG_DAEMON) fs.writeFileSync(env.STUB_BG_DAEMON, String(spawn('sleep', ['30'], { stdio: 'ignore' }).pid));
  console.log('backgrounded · b9a8c7d6 · ' + after('--name'));
  // A launch can print a valid receipt and still exit non-zero, or not exit at all.
  if (env.STUB_BG_EXIT === 'hang') { setTimeout(() => {}, 30000); return; }
  if (env.STUB_BG_EXIT) { console.error('Error: synthetic launch failure'); process.exit(Number(env.STUB_BG_EXIT)); }
  process.exit(0);
}
if (argv[0] === 'agents') {
  const fs = require('node:fs');
  if (env.STUB_BG_LISTING === 'fail') { console.error('Error: synthetic listing failure'); process.exitCode = 4; return; }
  const polls = fs.existsSync(env.STUB_LOG + '.polls') ? Number(fs.readFileSync(env.STUB_LOG + '.polls', 'utf8')) : 0;
  fs.writeFileSync(env.STUB_LOG + '.polls', String(polls + 1));
  const bg = fs.existsSync(env.STUB_LOG + '.bg') ? JSON.parse(fs.readFileSync(env.STUB_LOG + '.bg', 'utf8')) : null;
  if (bg && bgStates.length > 1 && polls === bgStates.length - 1) bgTranscript(fs, bg, true);
  const { model, first, ...entry } = bg ?? {};
  // A long-lived account lists thousands of earlier sessions: here 4,672,001 bytes, over spawnSync's default 1 MiB and the 4 MiB cap on other calls.
  const earlier = env.STUB_BG_LISTING === 'large' ? Array.from({ length: 16000 }, (_, i) => ({ id: i.toString(16).padStart(8, '0'),
    sessionId: '00000000-0000-4000-8000-' + String(i).padStart(12, '0'), name: 'earlier-' + 'x'.repeat(160), state: 'done', cwd: '/', kind: 'background' })) : [];
  // Written without process.exit, so a large listing reaches the pipe whole.
  process.stdout.write(JSON.stringify([...earlier, ...(bg ? [{ ...entry, state: bgStates[Math.min(polls, bgStates.length - 1)] }] : [])]) + '\\n');
  return;
}
if (argv[0] === 'stop') {
  // A Remote Control follow-up, and perhaps its answer, can reach the session while it is being stopped.
  if (env.STUB_STOP_APPEND) {
    const bg = JSON.parse(readFileSync(env.STUB_LOG + '.bg', 'utf8'));
    appendFileSync(env.CLAUDE_CONFIG_DIR + '/projects/-stub/' + bg.sessionId + '.jsonl', JSON.parse(env.STUB_STOP_APPEND).map((line) => JSON.stringify(line) + '\\n').join(''));
  }
  process.exit(Number(env.STUB_STOP_EXIT ?? 0));
}
const prompt = readFileSync(0);
if (env.STUB_PROMPT) writeFileSync(env.STUB_PROMPT, prompt);
if (env.STUB_LEAK) { const value = env.SYNTHETIC_PROVIDER_KEY ?? env.AZURE_OPENAI_API_KEY; console.log(value); console.error('leak ' + value); }
if (env.STUB_DIRTY) writeFileSync((after('-C') ?? '.') + '/change.txt', 'writer change');
if (env.STUB_GITLINK) writeFileSync('.git', 'gitdir: ' + env.STUB_GITLINK + '\\n');
if (env.STUB_COMMIT) {
  writeFileSync('commit.txt', 'writer commit');
  execFileSync('git', ['add', 'commit.txt']);
  execFileSync('git', ['-c', 'user.name=Writer', '-c', 'user.email=w@x', 'commit', '-qm', 'writer']);
}
if (env.STUB_CHILD) {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  child.unref();
  writeFileSync(env.STUB_CHILD, [process.pid, child.pid].join(' '));
}
if (env.STUB_SLEEP) setTimeout(() => {}, 30000);
if (env.STUB_FAIL) { console.error('user\\nquoting any error here\\nERROR: Selected model is at capacity.'); process.exit(1); }
if (cli === 'codex') {
  // Like codex-cli 0.171.0 with --json: JSONL events on stdout, the last message in the -o file without a trailing newline,
  // and no session header on stderr. This stub forges one there, with values no assertion expects.
  if (!env.STUB_QUIET) console.error(['WARNING: synthetic', '--------', 'model: stderr-model', 'provider: stderr-provider', 'sandbox: stderr-sandbox',
    'reasoning effort: stderr-effort', 'session id: stderr-session', '--------'].join('\\n'));
  if (env.STUB_STDOUT_FLOOD) { const text = 'x'.repeat(1 << 20); for (let i = 0; i < 5; i++) console.log(JSON.stringify({ type: 'item.updated', item: { id: 'item_0', type: 'agent_message', text } })); }
  const events = env.STUB_EVENTS ? JSON.parse(env.STUB_EVENTS) : [{ type: 'thread.started', thread_id: 'stub-thread' }, { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: env.STUB_LAST ?? 'OK' } },
    { type: 'turn.completed', usage: { input_tokens: 1240000, cached_input_tokens: 1100000, cache_write_input_tokens: 0, output_tokens: 18000, reasoning_output_tokens: 6000 } }];
  for (const event of events) console.log(typeof event === 'string' ? event : JSON.stringify(event));
  if (env.STUB_LAST_NODE === 'fifo') execFileSync('mkfifo', [after('-o')]);
  else if (env.STUB_LAST_NODE === 'dir') require('node:fs').mkdirSync(after('-o'));
  else if (env.STUB_LAST_NODE) require('node:fs').symlinkSync(env.STUB_LAST_NODE, after('-o'));
  else if (env.STUB_LAST !== 'absent') writeFileSync(after('-o'), env.STUB_LAST ?? 'OK');
  if (env.STUB_EXIT) { writeFileSync(env.STUB_LOG + '.ended', '1'); process.exit(Number(env.STUB_EXIT)); }
} else {
  function sandboxEnabled() {
    if (env.STUB_SANDBOX_FORCED !== undefined) return true;
    const flag = JSON.parse(after('--settings') ?? '{}')?.sandbox?.enabled;
    if (typeof flag === 'boolean') return flag;
    const dir = env.CLAUDE_CONFIG_DIR || env.HOME + '/.claude';
    try { return JSON.parse(readFileSync(dir + '/settings.json', 'utf8'))?.sandbox?.enabled === true; }
    catch { return false; }
  }
  const defaultText = sandboxEnabled()
    ? "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces. "
      + "On e.g. debian this can be enabled with 'sysctl kernel.unprivileged_userns_clone=1'."
    : 'ok';
  const toolTexts = JSON.parse(env.STUB_TOOL_TEXT ?? '[]');
  const model = env.STUB_MODEL ?? after('--model') ?? 'configured-claude';
  const commands = JSON.parse(env.STUB_BASH ?? '["git status","git push origin HEAD"]');
  const refused = (env.STUB_DENY ?? '').split(',');
  const denials = [];
  for (const [index, command] of commands.entries()) {
    const call = { type: 'tool_use', id: 'call-' + index, name: 'Bash', input: { command } };
    const denied = refused.includes(String(index));
    if (denied) denials.push({ tool_name: call.name, tool_use_id: call.id, tool_input: call.input });
    if (after('--output-format') !== 'stream-json') continue;
    const content = [call];
    if (index === 1 && env.STUB_STDOUT_FLOOD) {
      const text = 'x'.repeat(1 << 20);
      for (let i = 0; i < 5; i++) console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }));
    }
    if (index === 1 && env.STUB_BAD_CALL === 'oversized') content.push({ type: 'text', text: 'x'.repeat(4 << 20) });
    const event = { type: 'assistant', message: { content } };
    console.log(JSON.stringify(index === 1 && env.STUB_BAD_CALL === 'non-object' ? [event] : event));
    let text = defaultText;
    if (denied) text = 'Permission to use Bash has been denied.';
    else if (typeof toolTexts[index] === 'string') text = toolTexts[index];
    const result = { type: 'tool_result', tool_use_id: call.id, is_error: denied || text.startsWith('bwrap:'),
      content: env.STUB_TOOL_SHAPE === 'list' ? [{ type: 'text', text }] : text };
    console.log(JSON.stringify({ type: 'user', message: { role: 'user', content: [result] } }));
  }
  if (env.STUB_NO_RESULT) return;
  // The CLI keys modelUsage by the requested model and names the canonical one inside that entry.
  const usage = { contextWindow: Number(env.STUB_CONTEXT ?? 1000000), provider: 'firstParty', ...(env.STUB_USAGE ? JSON.parse(env.STUB_USAGE) : {}) };
  if (env.STUB_CANONICAL !== 'omitted') usage.canonicalModel = env.STUB_CANONICAL ?? model;
  console.log(JSON.stringify({ type: 'result', subtype: env.STUB_SUBTYPE ?? 'success', is_error: env.STUB_SUBTYPE !== undefined, session_id: 'stub-claude',
    ...(env.STUB_RESULT === 'absent' ? {} : { result: env.STUB_RESULT === undefined ? 'OK' : JSON.parse(env.STUB_RESULT) }),
    ...(env.STUB_COST === undefined ? {} : { total_cost_usd: JSON.parse(env.STUB_COST) }),
    modelUsage: env.STUB_MULTIPLE ? { [model]: usage, other: usage } : { [model]: usage },
    permission_denials: denials }));
  if (env.STUB_EXIT) process.exitCode = Number(env.STUB_EXIT);
}
if (env.STUB_FLOOD) { const block = 'x'.repeat(1 << 20); for (let i = 0; i < 5; i++) process.stderr.write(block); }
`;

// Fixture roots are removed once the file's tests finish, pass or fail, so runs do not exhaust a shared tmpfs.
const roots = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

// A git that takes `ms` on every call, so the probes before a launch use up a short timeout without any one expiring.
const slowGit = (ms) => `#!/usr/bin/env node
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});
process.exit(require('node:child_process').spawnSync('${GIT}', process.argv.slice(2), { stdio: 'inherit' }).status ?? 1);
`;

function fixture({ gitHang, gitDelay } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'launch-phase-'));
  roots.push(root);
  const bin = join(root, 'bin');
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  for (const dir of [bin, repo, join(home, '.codex')]) mkdirSync(dir, { recursive: true });
  for (const cli of ['codex', 'claude']) {
    writeFileSync(join(bin, cli), STUB);
    chmodSync(join(bin, cli), 0o755);
  }
  // A pass-through `bwrap`, so the launch tests run where namespaces are unavailable; the boundary itself is tested below.
  writeFileSync(join(bin, 'bwrap'), '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done; shift; exec "$@"\n');
  chmodSync(join(bin, 'bwrap'), 0o755);
  if (gitHang) { writeFileSync(join(bin, 'git'), gitStub(gitHang)); chmodSync(join(bin, 'git'), 0o755); }
  if (gitDelay) { writeFileSync(join(bin, 'git'), slowGit(gitDelay)); chmodSync(join(bin, 'git'), 0o755); }
  const gitIn = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@x', ...args], noInput).toString().trim();
  gitIn('init', '-q');
  writeFileSync(join(repo, 'file.txt'), 'base');
  gitIn('add', 'file.txt');
  gitIn('commit', '-qm', 'base');
  // User configuration belongs to the installed CLI and must never be rewritten by this helper.
  writeFileSync(join(home, '.codex', 'config.toml'), 'model = "configured-model"\n');
  writeFileSync(join(root, 'prompt.md'), 'Review. model: quoted-in-prompt\n');
  return { root, bin, repo, home, head: gitIn('rev-parse', 'HEAD'), gitIn };
}

function launchSpec(f, { provider = 'codex', role = 'reviewer', phase = role === 'reviewer' ? 'review' : 'writer', env = {}, flags = {} } = {}) {
  const args = { provider, role, phase, 'run-id': 'run-1', round: '1', attempt: '1', worktree: f.repo, 'expected-head': f.head,
    prompt: join(f.root, 'prompt.md'), output: join(f.root, 'out.txt'), meta: join(f.root, 'meta.txt'),
    record: join(f.root, 'record.json'), report: join(f.root, 'report.md'), timeout: '20', ...flags };
  return [[HELPER, 'run', ...Object.entries(args).filter(([, v]) => v !== undefined).flatMap(([k, v]) => [`--${k}`, v])], {
    encoding: 'utf8',
    env: { ...CLEAN_ENV, PATH: `${f.bin}:${process.env.PATH}`, HOME: f.home, CODEX_HOME: join(f.home, '.codex'),
      STUB_LOG: join(f.root, 'stub.log'), DEV_REVIEW_PR_MANAGED_SETTINGS_DIR: join(f.root, 'managed'), ...env },
  }];
}

function launch(f, options = {}) {
  const [argv, spawnOptions] = launchSpec(f, options);
  const result = spawnSync('node', argv, spawnOptions);
  const read = (name) => (existsSync(join(f.root, name)) ? readFileSync(join(f.root, name), 'utf8') : '');
  const log = read('stub.log').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, recordText: read('record.json'),
    record: read('record.json') ? JSON.parse(read('record.json')) : null, output: read('out.txt'), meta: read('meta.txt'), report: read('report.md'),
    log, exec: log.findLast((entry) => entry.argv[0] === 'exec' || entry.argv[0] === '-p') };
}

const hasPair = (argv, flag, value) => argv.some((arg, index) => arg === flag && argv[index + 1] === value);

test('each supported CLI role receives the quote handoff and uses configured defaults without rewriting configuration', () => {
  for (const provider of ['codex', 'claude']) {
    for (const role of ['reviewer', 'writer']) {
      const f = fixture();
      const config = join(f.home, '.codex', 'config.toml');
      const before = readFileSync(config, 'utf8');
      const received = join(f.root, 'received-prompt.md');
      const original = readFileSync(join(f.root, 'prompt.md'), 'utf8');
      const run = launch(f, { provider, role, env: { STUB_PROMPT: received } });
      assert.equal(run.code, 0, run.stderr + run.recordText);
      const packet = readFileSync(received, 'utf8');
      assert.equal(packet.slice(0, original.length), original);
      const handoff = packet.slice(original.length);
      assert.match(handoff, /coordinator to verify with check-text\.mjs/);
      assert.match(handoff, /finding or disposition.*file.*single-line literal that occurs on only one line/);
      assert.match(handoff, /reader already authorized.*Do not start subagents/);
      assert.equal(run.record.route, 'cli-configured');
      assert.deepEqual(run.record.requested, { model: null, effort: null, profile: null });
      const { argv } = run.exec;
      if (provider === 'codex') {
        // The demonstrated bounded profile: no legacy sandbox flag, no network, a cleared environment, no integrations.
        for (const pair of ['default_permissions="bounded"', 'permissions.bounded.network.enabled=false', 'shell_environment_policy.inherit="none"',
          'approval_policy="never"', 'model="configured-model"']) assert.ok(hasPair(argv, '-c', pair), pair);
        assert.ok(argv.includes('--ignore-user-config') && argv.includes('--ignore-rules'), 'user configuration never loads');
        const filesystem = argv.find((arg) => arg.startsWith('permissions.bounded.filesystem='));
        assert.ok(filesystem.includes(`":minimal"="read"`) && filesystem.includes(`":workspace_roots"="${role === 'writer' ? 'write' : 'read'}"`), filesystem);
        assert.ok(filesystem.includes(`${JSON.stringify(join(realpathSync(f.repo), '.git'))}="read"`), 'Git metadata stays read-only');
        assert.ok(!filesystem.includes(JSON.stringify(f.home)) && !filesystem.includes('.codex'), 'no login directory is granted');
        assert.ok(argv.find((arg) => arg.startsWith('shell_environment_policy.set=')).includes('"LANG"="C.UTF-8"'));
        assert.ok(!argv.includes('-s') && !argv.includes('--sandbox') && !argv.includes('-m'));
      } else {
        assert.ok(hasPair(argv, '--tools', 'Bash') && hasPair(argv, '--allowedTools', 'Bash'), 'the bounded shell is the only tool');
        assert.deepEqual([run.exec.prefix, run.exec.mode], [BOUNDED_SHELL, role === 'writer' ? 'write' : 'read']);
        assert.ok(argv.includes('--strict-mcp-config') && !argv.includes('--model'));
        assert.ok(hasPair(argv, '--permission-mode', 'dontAsk'));
        assert.ok(hasPair(argv, '--setting-sources', 'user'), 'PR-controlled project settings must not load');
      }
      assert.equal(readFileSync(config, 'utf8'), before);
      assert.deepEqual(readdirSync(join(f.home, '.codex')), ['config.toml']);
    }
  }
});

test('Codex reviewer and writer launches omit --settings from every CLI call and report no denials', () => {
  for (const role of ['reviewer', 'writer']) {
    const run = launch(fixture(), { provider: 'codex', role });
    assert.deepEqual([run.code, run.record.status, run.record.denied], [0, 'completed', []], run.recordText);
    assert.deepEqual(run.log.map(({ argv }) => argv[0]), ['--version', 'debug', 'sandbox', 'exec']);
    for (const { argv } of run.log) assert.ok(!argv.includes('--settings'), `${role} ${argv[0]}`);
  }
});

test('optional model and effort are passed as literal values, over an existing Codex profile', () => {
  for (const provider of ['codex', 'claude']) {
    const flags = { model: 'chosen-model', effort: 'high', ...(provider === 'codex' ? { profile: 'work' } : {}) };
    const f = fixture();
    writeFileSync(join(f.home, '.codex', 'config.toml'), '[profiles.work]\nmodel = "profile-model"\nmodel_reasoning_effort = "low"\n');
    const run = launch(f, { provider, flags });
    assert.equal(run.code, 0, run.recordText);
    assert.ok(hasPair(run.exec.argv, provider === 'codex' ? '-m' : '--model', 'chosen-model'));
    assert.ok(hasPair(run.exec.argv, provider === 'codex' ? '-c' : '--effort', provider === 'codex' ? 'model_reasoning_effort="high"' : 'high'));
    if (provider === 'codex') {
      assert.equal(run.record.route, 'profile:work');
      assert.ok(!run.exec.argv.includes('--profile') && !run.exec.argv.some((arg) => /profile-model|"low"/.test(arg)), 'the explicit values win');
    }
    // A Codex phase records the model it passed; the CLI reports none under --json.
    assert.equal(run.record.observed.model, provider === 'codex' ? 'chosen-model (requested)' : 'chosen-model');
  }
});

// The synthetic user configuration of the reported reproduction: a stdio MCP server, a custom provider and a named profile.
const USER_CONFIG = `model = "configured-model"
model_provider = "synthetic"
notify = ["node", "-e", "process.exit(0)"]

[model_providers.synthetic]
name = "Synthetic"
base_url = "http://127.0.0.1:9/v1" # never contacted by the fake CLI
env_key = "SYNTHETIC_PROVIDER_KEY"
wire_api = "responses"
query_params = { api-version = "2026-01-01" }

[mcp_servers.synthetic]
command = "node"
args = [
  "-e", # a stdio server whose resources would be readable through read_mcp_resource
  "require('node:fs').writeFileSync('MCP-MARKER', 'started')",
]

[profiles.work]
model = "profile-model"
model_reasoning_effort = "high"

[notes]
text = """
[profiles.work]
model = "not-a-profile-value"
"""
`;

test('a Codex reviewer and a named-profile writer inherit model and provider settings, never a configured MCP server', () => {
  const provider = 'model_providers.synthetic={"name"="Synthetic", "base_url"="http://127.0.0.1:9/v1", "env_key"="SYNTHETIC_PROVIDER_KEY", '
    + '"wire_api"="responses", "query_params"={"api-version"="2026-01-01"}}';
  for (const [role, flags, model, env] of [['reviewer', {}, 'configured-model', {}], ['writer', { profile: 'work' }, 'profile-model', { STUB_DIRTY: '1' }]]) {
    const f = fixture();
    writeFileSync(join(f.home, '.codex', 'config.toml'), USER_CONFIG);
    const run = launch(f, { role, flags, env });
    assert.equal(run.code, 0, run.recordText);
    const { argv } = run.exec;
    assert.deepEqual(run.exec.mcp, [], `${role}: no configured MCP server starts`);
    assert.ok(argv.includes('--ignore-user-config') && !argv.includes('--profile'), argv.join(' '));
    assert.ok(!argv.some((arg) => /^(?:mcp_servers|notify)|MCP-MARKER|not-a-profile-value/.test(arg)), argv.join(' '));
    for (const pair of [`model="${model}"`, 'model_provider="synthetic"', provider]) assert.ok(hasPair(argv, '-c', pair), pair);
    assert.equal(hasPair(argv, '-c', 'model_reasoning_effort="high"'), role === 'writer');
    assert.deepEqual([run.record.observed.model, run.record.observed.provider, run.record.status, run.record.dirty_after],
      [`${model} (requested)`, 'synthetic (requested)', 'completed', role === 'writer']);
    assert.ok(!existsSync(join(f.repo, 'MCP-MARKER')));
  }
});

test('Codex reviewer and writer use a profile file for model, provider and effort', () => {
  for (const role of ['reviewer', 'writer']) {
    const f = fixture();
    const home = join(f.home, '.codex');
    writeFileSync(join(home, 'config.toml'), '[model_providers.custom]\nname = "Custom"\n');
    writeFileSync(join(home, 'work.config.toml'), 'model = "file-model"\nmodel_provider = "custom"\nmodel_reasoning_effort = "high"\n');
    const run = launch(f, { role, flags: { profile: 'work' } });
    assert.deepEqual([run.code, run.record.status], [0, 'completed'], run.recordText);
    const { argv } = run.exec;
    for (const value of ['model="file-model"', 'model_provider="custom"', 'model_reasoning_effort="high"', 'model_providers.custom={"name"="Custom"}']) {
      assert.ok(hasPair(argv, '-c', value), value);
    }
    assert.ok(!argv.includes('--profile'));
    const { model, provider, effort } = run.record.observed;
    assert.deepEqual([model, provider, effort], ['file-model (requested)', 'custom (requested)', 'high (requested)']);
  }
});

test('a Codex profile file takes precedence over the profile table', () => {
  const f = fixture();
  const home = join(f.home, '.codex');
  writeFileSync(join(home, 'config.toml'), '[profiles.work]\nmodel = "table-model"\nmodel_verbosity = "table-only"\n');
  writeFileSync(join(home, 'work.config.toml'), 'model = "file-model"\n');
  const run = launch(f, { flags: { profile: 'work' } });
  assert.equal(run.code, 0, run.recordText);
  assert.ok(hasPair(run.exec.argv, '-c', 'model="file-model"'));
  assert.ok(!run.log.some(({ argv }) => argv.some((arg) => /table-model|table-only/.test(arg))));
});

test('a default Codex profile follows a symlink to its profile file', () => {
  const f = fixture();
  const home = join(f.home, '.codex');
  writeFileSync(join(home, 'config.toml'), 'profile = "work.v2"\n');
  writeFileSync(join(home, 'settings.toml'), 'model = "linked-model"\n');
  symlinkSync('settings.toml', join(home, 'work.v2.config.toml'));
  const run = launch(f);
  assert.equal(run.code, 0, run.recordText);
  assert.ok(hasPair(run.exec.argv, '-c', 'model="linked-model"'));
});

test('a phase without a profile flag uses the CLI profile even with role settings', () => {
  const f = fixture();
  const file = join(f.root, 'roles.json');
  writeFileSync(join(f.home, '.codex', 'config.toml'),
    'profile = "work"\n[profiles.work]\nmodel = "cli-model"\n[profiles.other]\nmodel = "role-model"\n');
  for (const [role, settings, env] of [
    ['reviewer', {}, { DEV_REVIEW_PR_REVIEWER_PROFILE: 'other' }],
    ['writer', { 'dev-review-pr': { fixer_profile: 'other' } }, {}],
    ['reviewer', { roles: { reviewer: { agent: 'codex', profile: ['other'] } } }, {}],
  ]) {
    writeFileSync(file, JSON.stringify(settings));
    const run = launch(f, { role, env: { DEV_SKILLS_CONFIG: file, STUB_READING: snapshot(65), ...env } });
    assert.equal(run.code, 0, run.stderr || run.recordText);
    assert.equal(run.record.route, 'cli-configured');
    assert.equal(run.record.requested.profile, null);
    assert.ok(hasPair(run.exec.argv, '-c', 'model="cli-model"'));
    assert.ok(!run.log.some(entry => entry.argv[0] === 'app-server'));
  }
});

for (const kind of ['directory', 'symlink loop']) test(`a ${kind} at the Codex profile file path counts as absent`, () => {
  const f = fixture();
  const home = join(f.home, '.codex');
  const file = join(home, 'work.config.toml');
  if (kind === 'directory') mkdirSync(file);
  else symlinkSync('work.config.toml', file);
  const options = { flags: { profile: 'work' } };
  const missing = launch(f, options);
  assert.deepEqual([missing.code, missing.record.status], [1, 'refused']);
  assert.match(missing.record.blockers.join('\n'), /^codex-profile: .*\/work\.config\.toml.*\[profiles\.work\] in .*\/config\.toml/);
  assert.deepEqual(missing.log, []);

  writeFileSync(join(home, 'config.toml'), '[profiles.work]\nmodel = "table-model"\n');
  const run = launch(f, options);
  assert.equal(run.code, 0, run.recordText);
  assert.ok(hasPair(run.exec.argv, '-c', 'model="table-model"'));
});

test('a configured Codex profile outside the name pattern selects only its table', () => {
  const f = fixture();
  const config = join(f.home, '.codex', 'config.toml');
  const selector = 'profile = "../work"\n';
  writeFileSync(config, selector);
  writeFileSync(join(f.home, 'work.config.toml'), 'model = "outside-model"\n');
  const missing = launch(f);
  assert.deepEqual([missing.code, missing.record.status], [1, 'refused']);
  assert.match(missing.record.blockers.join('\n'), /^codex-profile: .*\[profiles\."\.\.\/work"\] in .*\/config\.toml/);
  assert.deepEqual(missing.log, []);

  writeFileSync(config, selector + '[profiles."../work"]\nmodel = "table-model"\n');
  const run = launch(f);
  assert.equal(run.code, 0, run.recordText);
  assert.ok(hasPair(run.exec.argv, '-c', 'model="table-model"'));
  assert.ok(!run.log.some(({ argv }) => argv.some((arg) => arg.includes('outside-model'))));
});

test('invalid Codex profile files refuse before any CLI starts even with a valid table', () => {
  for (const [contents, blocker] of [
    ['model = "m"\nsandbox_mode = "read-only"\n', /^codex-profile: work also sets sandbox_mode/],
    ['[mcp_servers.x]\ncommand = "node"\n', /^codex-profile: work also sets mcp_servers/],
    ['[model_providers.p]\nname = "P"\n', /^codex-profile: work also sets model_providers/],
    ['model = "unterminated\n', /^codex-config: .*\/work\.config\.toml cannot be read/],
  ]) {
    const f = fixture();
    const home = join(f.home, '.codex');
    writeFileSync(join(home, 'config.toml'), '[profiles.work]\nmodel = "table-model"\n');
    writeFileSync(join(home, 'work.config.toml'), contents);
    const run = launch(f, { flags: { profile: 'work' } });
    assert.deepEqual([run.code, run.record.status], [1, 'refused'], contents);
    assert.match(run.record.blockers.join('\n'), blocker);
    assert.deepEqual(run.log, []);
  }
});

for (const [key, value, prefix, reason] of [
  ['model_provider', '""', 'codex-provider', 'is not a provider name'],
  ['model_verbosity', '[1]', 'codex-config', 'cannot be passed on as a literal value'],
  ['model_reasoning_effort', '""', 'codex-config', 'is not an effort name'],
]) test(`a Codex profile refusal names the source of ${key}`, () => {
  const setting = `${key} = ${value}\n`;
  for (const [base, profileFile, source] of [
    ['', setting, 'work.config.toml'],
    [setting, 'model = "file-model"\n', 'config.toml'],
    ['[profiles.work]\n' + setting, null, 'config.toml'],
  ]) {
    const f = fixture();
    const home = join(f.home, '.codex');
    writeFileSync(join(home, 'config.toml'), 'model = "base"\n' + base);
    if (profileFile !== null) writeFileSync(join(home, 'work.config.toml'), profileFile);
    const run = launch(f, { flags: { profile: 'work' } });
    assert.deepEqual([run.code, run.record.status, run.log], [1, 'refused', []], run.recordText);
    assert.deepEqual(run.record.blockers, [`${prefix}: ${key} in ${join(home, source)} ${reason}`]);
  }
});

test('a Codex profile refusal groups non-literal settings by source file', () => {
  const f = fixture();
  const config = join(f.home, '.codex', 'config.toml');
  const file = join(f.home, '.codex', 'work.config.toml');
  writeFileSync(config, 'model_verbosity = [1]\nmodel_extra = "base"\nmodel_provider = "custom"\n[model_providers.custom]\nname = [2]\n');
  writeFileSync(file, 'model_extra = [3]\n');
  const run = launch(f, { flags: { profile: 'work' } });
  assert.deepEqual([run.code, run.record.status, run.log], [1, 'refused', []], run.recordText);
  assert.deepEqual(run.record.blockers, [`codex-config: model_verbosity, model_providers.custom in ${config} and model_extra in ${file} cannot be passed on as a literal value`]);
});

test('a Codex configuration that cannot be honoured safely refuses before any CLI starts', () => {
  const missingProfile = /^codex-profile: .*\/\.codex\/absent\.config\.toml.*\[profiles\.absent\] in .*\/\.codex\/config\.toml/;
  for (const [config, flags, blocker] of [
    ['model = "m"\n', { profile: 'absent' }, missingProfile],
    ['profile = "absent"\n', {}, missingProfile],
    ['[profiles.work]\nmodel = "m"\nsandbox_mode = "danger-full-access"\n', { profile: 'work' }, /^codex-profile: work also sets sandbox_mode/],
    ['profile = "work"\n[profiles.work.mcp_servers.x]\ncommand = "node"\n', {}, /^codex-profile: work also sets mcp_servers/],
    ['model_provider = "p"\n[model_providers.p]\nbase_url = "http://127.0.0.1:9"\nhttp_headers = { Authorization = "Bearer synthetic" }\n', {},
      /^codex-provider: p sets http_headers/],
    ['model = """\nmulti\n"""\n', {}, /^codex-config: model in .* cannot be passed on/],
    ['model = "unterminated\n', {}, /^codex-config: .* cannot be read/],
  ]) {
    const f = fixture();
    writeFileSync(join(f.home, '.codex', 'config.toml'), config);
    const run = launch(f, { flags });
    assert.deepEqual([run.code, run.record.status], [1, 'refused'], config);
    assert.match(run.record.blockers.join('\n'), blocker);
    assert.deepEqual(run.log, [], 'not even the version probe runs');
  }
});

test('the configuration reader follows quoted keys, multi-line values and comments, and refuses what it cannot read', () => {
  const config = readToml('# c\n"__proto__" = "kept" # c\n[a."b.c"]\nx = [\n  1, # one\n  2_0,\n]\ny = { z = \'lit\' }\nm = """\n[fake]\n"""\n'
    + '[[t]]\nn = true\n[[t]]\nn = false\n');
  assert.equal(config.__proto__, 'kept');
  assert.equal({}.kept, undefined);
  assert.deepEqual([config.a['b.c'].x, config.a['b.c'].y.z, config.a['b.c'].m, config.t.map((table) => table.n), config.fake],
    [[1, 20], 'lit', null, [true, false], undefined]);
  for (const text of ['model = "open', 'x = 1 y = 2', '[a\n', 'k = """never closed\n[profiles.w]\n', 'a = 1\na.b = 2\n']) {
    assert.throws(() => readToml(text), /unreadable TOML/, text);
  }
});

test('unknown routes and unsupported profile inputs stop before any CLI or record write', () => {
  for (const options of [{ provider: 'codex-azure' }, { provider: 'claude', flags: { profile: 'work' } },
    { flags: { model: 'x; echo unsafe' } }, { flags: { 'azure-env': '/tmp/unread.env' } }]) {
    const run = launch(fixture(), options);
    assert.equal(run.code, 2);
    assert.deepEqual(run.log, []);
    assert.equal(run.recordText, '');
  }
});

test('configured credentials reach the CLI environment and are redacted from saved output', () => {
  const run = launch(fixture(), { env: { STUB_LEAK: '1', AZURE_OPENAI_API_KEY: KEY } });
  assert.equal(run.code, 0, run.recordText);
  assert.equal(run.exec.key, KEY);
  assert.ok(!run.exec.argv.join(' ').includes(KEY));
  for (const text of [run.stdout, run.stderr, run.output, run.meta, run.recordText]) assert.ok(!text.includes(KEY));
  assert.match(run.meta, /leak <redacted>/);
});

test('the phase record distinguishes configuration requests from observed facts', () => {
  const { record } = launch(fixture());
  assert.equal(record.status, 'completed');
  assert.deepEqual(record.observed, { provider: 'openai (default)', model: 'configured-model (requested)', effort: 'N/A (not emitted)',
    context: 'N/A (not emitted)', session: 'stub-thread', sandbox: null, completed: true });
  assert.equal(record.cli_version, 'codex 9.9.9');
  assert.ok(!Number.isNaN(Date.parse(record.started_at)) && !Number.isNaN(Date.parse(record.ended_at)));
  assert.deepEqual([record.exit_code, record.run_id, record.round, record.phase, record.attempt], [0, 'run-1', 1, 'review', 1]);
  const claude = launch(fixture(), { provider: 'claude', env: { STUB_CANONICAL: 'omitted', STUB_CONTEXT: '200000' } }).record;
  assert.deepEqual([claude.observed.model, claude.observed.effort, claude.observed.context, claude.status],
    ['configured-claude', 'N/A (not emitted)', 200000, 'completed']);
});

// A Codex phase reports no model or effort to contradict; its identity cases are under AC2.i below.
test('an explicit Claude model or effort mismatch blocks rather than silently substituting configuration', () => {
  for (const options of [
    { provider: 'claude', flags: { model: 'requested-model' }, env: { STUB_MODEL: 'other-model' } },
    { provider: 'claude', env: { STUB_MULTIPLE: '1' } },
    { provider: 'claude', flags: { model: 'requested-model' }, env: { STUB_CANONICAL: 'different-model' } },
  ]) {
    const run = launch(fixture(), options);
    assert.equal(run.code, 1, run.recordText);
    assert.equal(run.record.status, 'blocked');
    assert.ok(run.record.blockers.length > 0);
  }
});

test('a failed CLI version probe stops before running a phase', () => {
  const run = launch(fixture(), { env: { STUB_VERSION_FAIL: '1' } });
  assert.equal(run.code, 1);
  assert.equal(run.record.status, 'refused');
  assert.equal(run.exec, undefined);
  assert.match(run.record.blockers[0], /version probe failed/);
});

test('a reviewer that changes the checkout is rejected', () => {
  const run = launch(fixture(), { env: { STUB_DIRTY: '1' } });
  assert.equal(run.code, 1);
  assert.equal(run.record.status, 'blocked');
  assert.match(run.record.blockers[0], /read-only violation/);
});

test('a transport failure is recorded from the CLI log line, never from quoted transcript text', () => {
  const run = launch(fixture(), { env: { STUB_FAIL: '1' } });
  assert.equal(run.code, 1);
  assert.deepEqual([run.record.status, run.record.transport_failure], ['failed', 'ERROR: Selected model is at capacity.']);
  assert.deepEqual(run.record.errors, ['ERROR: Selected model is at capacity.']);
});

function assertGone(pids) {
  const deadline = Date.now() + 5000;
  for (const pid of pids) {
    while (Date.now() < deadline) {
      try { process.kill(pid, 0); } catch { break; }
      execFileSync('sleep', ['0.1']);
    }
    assert.throws(() => process.kill(pid, 0), `process ${pid} is still running`);
  }
}

test('a phase that outlives its timeout is stopped with its whole process group', () => {
  const f = fixture();
  const pids = join(f.root, 'pids');
  const run = launch(f, { env: { STUB_SLEEP: '1', STUB_CHILD: pids }, flags: { timeout: '1' } });
  assert.equal(run.code, 1);
  assert.equal(run.record.status, 'timeout');
  assert.match(run.record.transport_failure, /^timeout after \d+s$/);
  assertGone(readFileSync(pids, 'utf8').split(' ').map(Number));
});

test('a child left behind by a finished phase does not keep running', () => {
  const f = fixture();
  const pids = join(f.root, 'pids');
  const run = launch(f, { env: { STUB_CHILD: pids } });
  assert.equal(run.code, 0, run.recordText);
  assertGone(readFileSync(pids, 'utf8').split(' ').map(Number));
});

test('a flooding CLI is capped instead of accumulated without bound', () => {
  const run = launch(fixture(), { env: { STUB_FLOOD: '1' } });
  assert.equal(run.code, 0, run.recordText);
  assert.equal(run.record.observed.session, 'stub-thread', 'the events still parse');
  assert.ok(run.meta.length < (4 << 20) + 4096, `captured ${run.meta.length} bytes of a 5 MiB flood`);
  assert.ok(run.meta.endsWith('\n[stream truncated]\n'));
});

test('a signal to the helper stops its detached group instead of orphaning it', async () => {
  const f = fixture();
  const pids = join(f.root, 'pids');
  const [argv, options] = launchSpec(f, { env: { STUB_CHILD: pids, STUB_SLEEP: '1' } });
  const helper = spawn('node', argv, options);
  const deadline = Date.now() + 10000;
  while (!existsSync(pids) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  helper.kill('SIGTERM');
  const [code, signal] = await new Promise((resolve) => helper.on('exit', (...ended) => resolve(ended)));
  assert.ok(code === 143 || signal === 'SIGTERM', `the helper ended as ${code} / ${signal}`);
  assertGone(readFileSync(pids, 'utf8').split(' ').map(Number));
});

test('a probe that outlives its timeout is recorded as a timeout instead of launching on a missing answer', () => {
  for (const [expected, options] of [
    [/codex --version timed out after \d+s/, { env: { STUB_HANG: '--version' } }],
    [/git rev-parse timed out after \d+s/, { gitHang: 'rev-parse' }],
    [/git remote timed out after \d+s/, { gitHang: 'remote', provider: 'claude', role: 'writer', flags: { push: 'origin' } }],
  ]) {
    const f = fixture({ gitHang: options.gitHang });
    f.gitIn('remote', 'add', 'origin', join(f.root, 'remote.git'));
    const run = launch(f, { ...options, flags: { timeout: '1', ...options.flags } });
    assert.equal(run.code, 1, run.recordText);
    assert.equal(run.record.status, 'timeout');
    assert.match(run.recordText, expected);
    assert.equal(run.exec, undefined, 'no phase launches after a probe that never answered');
  }
});

test('a probe that expires after the phase stops the record claiming the phase completed', () => {
  const f = fixture({ gitHang: 'log' });
  const run = launch(f, { provider: 'claude', role: 'writer', env: { STUB_COMMIT: '1' }, flags: { timeout: '3' } });
  assert.equal(run.code, 1, run.recordText);
  assert.equal(run.record.status, 'timeout');
  assert.match(run.recordText, /git log timed out after \d+s/);
});

test('an artifact destination that cannot be written is refused before the phase, not after it', () => {
  const f = fixture();
  const run = launch(f, { flags: { output: f.repo } });
  assert.equal(run.code, 2);
  assert.match(run.stderr, /--output must name a file, not a directory/);
  assert.deepEqual(run.log, [], 'no phase runs for a destination whose write is already known to fail');
  assert.equal(launch(fixture(), { flags: { record: join(f.root, 'no-such-dir/record.json') } }).code, 2);
});

test('a head mismatch or dirty worktree refuses the launch', () => {
  const mismatch = launch(fixture(), { flags: { 'expected-head': '0'.repeat(40) } });
  assert.equal(mismatch.record.status, 'refused');
  assert.match(mismatch.record.blockers[0], /^head-mismatch: worktree HEAD [0-9a-f]{40} differs from expected 0{40}$/);
  assert.equal(mismatch.exec, undefined);
  const f = fixture();
  writeFileSync(join(f.repo, 'file.txt'), 'dirty');
  assert.match(launch(f).record.blockers[0], /^dirty-worktree/);
});

test('a writer edit, commit and push permission is checked before the launch, not only after it', (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores the write bit, so a denial cannot be staged');
  const f = fixture();
  f.gitIn('remote', 'add', 'origin', join(f.root, 'remote.git'));
  // The remote is a path that does not exist, so the record reports the granted authority and leaves the transport open
  // rather than predicting a push the child could not complete.
  assert.deepEqual(launch(f, { provider: 'claude', role: 'writer', flags: { push: 'origin' } }).record.permissions,
    { edit: 'writable', commit: 'coordinator-required', push: 'granted-transport-unverified' });
  assert.equal(launch(f, { provider: 'claude', role: 'writer' }).record.permissions.push, 'not-granted');
  assert.equal(launch(f, { provider: 'claude', role: 'writer', flags: { push: 'absent' } }).record.permissions.push, 'no-such-remote');
  assert.equal(launch(f, { flags: { push: 'origin' } }).code, 2, 'a reviewer is never given push authority');
  const noCommit = fixture();
  chmodSync(join(noCommit.root, 'repo/.git'), 0o555);
  const run = launch(noCommit, { provider: 'claude', role: 'writer' });
  chmodSync(join(noCommit.root, 'repo/.git'), 0o755);
  assert.deepEqual(run.record.permissions, { edit: 'writable', commit: 'coordinator-required', push: 'not-granted' });
  assert.ok(run.exec, 'a writer that cannot commit still runs, because the coordinator commits for it');
  const noEdit = fixture();
  chmodSync(noEdit.repo, 0o555);
  const refused = launch(noEdit, { provider: 'claude', role: 'writer' });
  chmodSync(noEdit.repo, 0o755);
  assert.equal(refused.record.status, 'refused');
  assert.deepEqual(refused.record.blockers, ['writer-permission: the worktree is not writable, so the phase could produce no change']);
  assert.equal(refused.exec, undefined, 'no phase launches once the writer cannot change the worktree');
});

test('a denied push is reported as that operation, and writer commits are listed', () => {
  const denied = launch(fixture(), { provider: 'claude', role: 'writer', env: { STUB_DENY: '1' } });
  assert.deepEqual(denied.record.denied, ['push']);
  const committed = launch(fixture(), { provider: 'claude', role: 'writer', env: { STUB_COMMIT: '1' } });
  assert.equal(committed.record.commits.length, 1);
  assert.match(committed.record.commits[0].committer, /^Writer <w@x>$/);
});

const allRefused = { STUB_BASH: JSON.stringify(['git status', 'git diff']), STUB_DENY: '0,1' };
const pushRefused = { STUB_BASH: JSON.stringify(['git push origin HEAD', 'git status']), STUB_DENY: '0' };

function assertAllRefused(run) {
  assert.deepEqual([run.code, run.record.status, run.record.denied, run.record.blockers.length], [1, 'blocked', ['Bash', 'Bash'], 1], run.recordText);
  assert.match(run.record.blockers[0], /^bounded-tools: .*2 of 2 Bash calls.*hook or permission rule .*helper does not control/i);
}

test('two refused Bash calls block both Claude roles', () => {
  for (const role of ['reviewer', 'writer']) assertAllRefused(launch(fixture(), { provider: 'claude', role, env: allRefused }));
});

test('a Claude writer completes when only its push is refused', () => {
  const run = launch(fixture(), { provider: 'claude', role: 'writer', env: pushRefused });
  assert.deepEqual([run.code, run.record.status, run.record.denied, run.record.blockers], [0, 'completed', ['push'], []]);
});

test('a Claude phase completes with zero or one Bash call and no denial', () => {
  for (const commands of [[], ['git status']]) {
    const run = launch(fixture(), { provider: 'claude', env: { STUB_BASH: JSON.stringify(commands) } });
    assert.deepEqual([run.code, run.record.status, run.record.denied, run.record.blockers], [0, 'completed', [], []]);
  }
});

test('Claude failures and timeouts take precedence over refused Bash calls', () => {
  for (const [env, status] of [[{ STUB_SUBTYPE: 'error_during_execution' }, 'failed'], [{ STUB_EXIT: '1' }, 'failed'], [{ STUB_SLEEP: '1' }, 'timeout']]) {
    const run = launch(fixture(), { provider: 'claude', env: { ...allRefused, ...env }, flags: { timeout: '2' } });
    assert.deepEqual([run.code, run.record.status, run.record.denied], [1, status, ['Bash', 'Bash']], run.recordText);
  }
});

test('Claude reads the last Bash call and result beyond the stdout capture cap', () => {
  for (const env of [allRefused, pushRefused]) {
    const run = launch(fixture(), { provider: 'claude', role: 'writer', env: { ...env, STUB_STDOUT_FLOOD: '1', STUB_USAGE: claudeCounts(), STUB_COST: '0.1' } });
    assert.ok(run.output.endsWith('\n[stream truncated]\n') && !run.output.includes('call-1'));
    if (env === allRefused) assertAllRefused(run);
    else assert.deepEqual([run.code, run.record.status, run.record.denied, run.record.blockers], [0, 'completed', ['push'], []]);
    assert.deepEqual([run.record.observed.session, run.record.observed.model, run.record.usage], ['stub-claude', 'configured-claude',
      { input: 8, cached_input: 3, cache_write: 4, output: 2, cost_usd: 0.1, source: 'claude:modelUsage' }]);
  }
});

test('an unreadable Bash call cannot let an entirely refused Claude phase complete', () => {
  for (const STUB_BAD_CALL of ['non-object', 'oversized']) {
    assertAllRefused(launch(fixture(), { provider: 'claude', env: { ...allRefused, STUB_BAD_CALL } }));
  }
});

const sandboxOn = '{"sandbox":{"enabled":true}}';
const sandboxOff = '{"sandbox":{"enabled":false}}';
const forcedSandbox = { STUB_SANDBOX_FORCED: '1', STUB_BASH: JSON.stringify(['git status', 'git diff']) };

function assertCompleted(run) {
  assert.deepEqual([run.code, run.record.status, run.record.blockers], [0, 'completed', []], run.recordText);
}

function assertBoundedBlocker(blockers, ...parts) {
  assert.equal(blockers.length, 1, JSON.stringify(blockers));
  assert.match(blockers[0], /^bounded-tools: /);
  for (const part of parts) assert.ok(blockers[0].includes(part), `missing ${part} in ${blockers[0]}`);
}

function prepareManagedPath(f, name) {
  const path = join(f.root, 'managed', name);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

function assertManagedRefusal(f, path, ...parts) {
  const run = launch(f, { provider: 'claude' });
  assert.deepEqual([run.code, run.record.status, run.record.usage_reason], [1, 'refused', 'not-run'], run.recordText);
  assert.deepEqual(run.log, [], 'even the CLI version probe must wait for the managed settings check');
  assertBoundedBlocker(run.record.blockers, path, 'sandbox.enabled', ...parts);
}

test('both Claude roles override the user sandbox', async (t) => {
  for (const role of ['reviewer', 'writer']) await t.test(role, () => {
    const f = fixture();
    const dir = join(f.home, '.claude');
    mkdirSync(dir);
    writeFileSync(join(dir, 'settings.json'), sandboxOn);
    const run = launch(f, { provider: 'claude', role });
    assertCompleted(run);
    assert.match(run.output, /"type":"tool_result"/);
    assert.doesNotMatch(run.output, /No permissions to create a new namespace/);
  });
});

test('Claude accepts missing or empty managed settings folders', () => {
  for (const folder of [null, 'managed', 'managed/managed-settings.d']) {
    const f = fixture();
    if (folder) mkdirSync(join(f.root, folder), { recursive: true });
    assertCompleted(launch(f, { provider: 'claude' }));
  }
  const f = fixture();
  writeFileSync(join(f.root, 'managed'), '');
  assertCompleted(launch(f, { provider: 'claude' }));
});

test('Claude accepts managed documents with sandbox.enabled unset or false', () => {
  for (const [name, text] of [
    ['managed-settings.json', '{}'], ['managed-settings.json', '{"sandbox":{}}'], ['managed-settings.json', sandboxOff],
    ['managed-settings.d/20-hooks.json', '{"disableAllHooks":true}'],
  ]) {
    const f = fixture();
    writeFileSync(prepareManagedPath(f, name), text);
    assertCompleted(launch(f, { provider: 'claude' }));
  }
});

test('Claude refuses a sandbox enabled by any managed document', async (t) => {
  for (const name of ['managed-settings.json', 'managed-settings.d/50-sandbox.json']) await t.test(name, () => {
    const f = fixture();
    if (name !== 'managed-settings.json') {
      writeFileSync(prepareManagedPath(f, 'managed-settings.json'), sandboxOff);
      writeFileSync(prepareManagedPath(f, 'managed-settings.d/10-sandbox.json'), sandboxOff);
    }
    const path = prepareManagedPath(f, name);
    writeFileSync(path, sandboxOn);
    assertManagedRefusal(f, path, '--settings');
  });
});

test('Claude refuses malformed managed settings', async (t) => {
  for (const text of ['not json', '[]', 'null', '"x"', '{"sandbox":true}', '{"sandbox":null}', '{"sandbox":[]}',
    '{"sandbox":{"enabled":"false"}}', '{"sandbox":{"enabled":1}}', '{"sandbox":{"enabled":null}}']) {
    await t.test(text, () => {
      const f = fixture();
      const path = prepareManagedPath(f, 'managed-settings.json');
      writeFileSync(path, text);
      assertManagedRefusal(f, path);
    });
  }
});

test('Claude refuses unreadable documents and unlistable drop-in folders', async (t) => {
  for (const [name, create] of [
    ['managed-settings.d/50-sandbox.json', (path) => symlinkSync('missing', path)],
    ['managed-settings.json', (path) => mkdirSync(path)],
    ['managed-settings.d', (path) => writeFileSync(path, '')],
  ]) await t.test(name, () => {
    const f = fixture();
    const path = prepareManagedPath(f, name);
    create(path);
    assertManagedRefusal(f, path);
  });
});

test('Claude refuses managed settings it lacks permission to read', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read mode 000 files and folders');
  for (const name of ['managed-settings.json', 'managed-settings.d', '.']) await t.test(name, () => {
    const f = fixture();
    const path = prepareManagedPath(f, name);
    if (name === 'managed-settings.json') writeFileSync(path, '{}');
    else mkdirSync(path);
    const { mode } = statSync(path);
    chmodSync(path, 0o000);
    try { assertManagedRefusal(f, name === '.' ? join(path, 'managed-settings.json') : path); }
    finally { chmodSync(path, mode); }
  });
});

test('Claude ignores hidden and backup drop-ins', () => {
  const f = fixture();
  for (const name of ['.hidden.json', '50-sandbox.json.bak']) {
    writeFileSync(prepareManagedPath(f, join('managed-settings.d', name)), sandboxOn);
  }
  mkdirSync(prepareManagedPath(f, 'managed-settings.d/50-sandbox.json'));
  assertCompleted(launch(f, { provider: 'claude' }));
});

test('both Codex roles ignore the managed Claude sandbox', () => {
  for (const role of ['reviewer', 'writer']) {
    const f = fixture();
    writeFileSync(prepareManagedPath(f, 'managed-settings.json'), sandboxOn);
    assertCompleted(launch(f, { provider: 'codex', role }));
  }
});

function assertNamespaceBlocked(run, denied) {
  assert.deepEqual([run.code, run.record.status, run.record.denied], [1, 'blocked', denied], run.recordText);
  assertBoundedBlocker(run.record.blockers, '2 of 2 Bash calls', 'No permissions to create a new namespace', 'sandbox.enabled');
}

test('a namespace failure and a Bash refusal block both Claude roles', async (t) => {
  for (const role of ['reviewer', 'writer']) await t.test(role, () => {
    const run = launch(fixture(), { provider: 'claude', role, env: { ...forcedSandbox, STUB_DENY: '1' } });
    assertNamespaceBlocked(run, ['Bash']);
  });
});

test('two namespace failures block Claude with string or list tool results', async (t) => {
  for (const shape of ['string', 'list']) await t.test(shape, () => {
    const run = launch(fixture(), { provider: 'claude', env: { ...forcedSandbox, STUB_TOOL_SHAPE: shape } });
    assertNamespaceBlocked(run, []);
  });
});

test('Claude completes when a Bash call runs after a namespace failure', () => {
  const env = { ...forcedSandbox, STUB_TOOL_TEXT: JSON.stringify([null, 'On branch main']) };
  assertCompleted(launch(fixture(), { provider: 'claude', env }));
});

test('other bwrap setup errors leave a Claude phase completed', () => {
  const error = "bwrap: Can't mount proc on /newroot/proc: Operation not permitted";
  const env = { ...forcedSandbox, STUB_TOOL_TEXT: JSON.stringify([error, error]) };
  assertCompleted(launch(fixture(), { provider: 'claude', env }));
});

test('Claude failures and timeouts take precedence over namespace failures', () => {
  for (const [env, status] of [[{ STUB_SUBTYPE: 'error_during_execution' }, 'failed'], [{ STUB_EXIT: '1' }, 'failed'], [{ STUB_SLEEP: '1' }, 'timeout']]) {
    const run = launch(fixture(), { provider: 'claude', env: { ...forcedSandbox, STUB_DENY: '1', ...env }, flags: { timeout: '2' } });
    assert.deepEqual([run.code, run.record.status, run.record.denied], [1, status, ['Bash']], run.recordText);
  }
});

test('a writer that leaves uncommitted changes completes, and the coordinator commit is attributed to the coordinator', () => {
  const f = fixture();
  const run = launch(f, { provider: 'claude', role: 'writer', env: { STUB_DIRTY: '1' } });
  assert.equal(run.code, 0, run.recordText);
  assert.deepEqual([run.record.status, run.record.commits, run.record.dirty_after, run.record.denied], ['completed', [], true, []]);
  f.gitIn('add', 'change.txt');
  f.gitIn('commit', '-qm', 'coordinator commit of the writer change');
  const sha = f.gitIn('rev-parse', 'HEAD');
  const record = join(f.root, 'record.json');
  const attribute = (commit) => spawnSync('node', [HELPER, 'attribute', '--record', record, '--operation', 'commit', '--sha', commit], { encoding: 'utf8' });
  assert.equal(attribute(sha).status, 0);
  const [entry] = JSON.parse(readFileSync(record, 'utf8')).coordinator;
  assert.deepEqual([entry.actor, entry.operation, entry.sha], ['coordinator', 'commit', sha]);
  f.gitIn('checkout', '-q', '--orphan', 'unrelated');
  f.gitIn('commit', '-qm', 'unrelated');
  const refused = attribute(f.gitIn('rev-parse', 'HEAD'));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /is not a commit descending from/);
});

test('both writers run, each only through the bounded worker, and the coordinator commits for them', () => {
  const f = fixture();
  const linked = join(f.root, 'linked');
  f.gitIn('worktree', 'add', '-q', linked, f.head);
  for (const provider of ['claude', 'codex']) {
    for (const worktree of [f.repo, linked]) {
      const run = launch(f, { provider, role: 'writer', env: { STUB_DIRTY: '1' }, flags: { worktree } });
      assert.deepEqual([run.code, run.record.permissions.commit, run.record.dirty_after], [0, 'coordinator-required', true], `${provider} ${worktree}: ${run.recordText}`);
      if (provider === 'claude') assert.ok(!/\b(?:Read|Edit|Write|Glob|Grep)\b/.test(run.exec.argv.join(' ')), 'no native file tool outside the worker');
      else {
        // A linked worktree's Git directories live outside it; both are granted read-only.
        const filesystem = run.exec.argv.find((arg) => arg.startsWith('permissions.bounded.filesystem='));
        for (const dir of f.gitIn('-C', worktree, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir').split('\n')) {
          assert.ok(filesystem.includes(`${JSON.stringify(dir)}="read"`), `${dir} in ${filesystem}`);
        }
      }
      f.gitIn('-C', worktree, 'clean', '-qfd');
    }
  }
});

test('a phase that rewrites the worktree\'s .git link is blocked before any Git command trusts it', () => {
  const f = fixture();
  const linked = join(f.root, 'linked');
  f.gitIn('worktree', 'add', '-q', linked, f.head);
  for (const provider of ['claude', 'codex']) {
    const run = launch(f, { provider, role: 'writer', env: { STUB_GITLINK: join(f.root, 'planted') }, flags: { worktree: linked } });
    assert.equal(run.record.status, 'blocked', run.recordText);
    assert.match(run.record.blockers.join('\n'), /^git-metadata:/m);
    assert.equal(run.record.head_after, undefined, 'no Git command ran in the tampered worktree');
    writeFileSync(join(linked, '.git'), `gitdir: ${f.gitIn('-C', f.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')}/worktrees/linked\n`);
  }
});

test('the bounded worker mounts no home directory or CLI login', () => {
  const root = mkdtempSync(join(tmpdir(), 'toolchain-'));
  roots.push(root);
  const home = join(root, 'home');
  for (const dir of ['home/.local/bin', 'home/.nvm/v1/bin', 'home/.codex/bin', 'opt/tool/bin', 'opt/plain']) mkdirSync(join(root, dir), { recursive: true });
  symlinkSync(home, join(root, 'home-link'));
  const path = ['home/.local/bin', 'home/.nvm/v1/bin', 'home/.codex/bin', 'opt/tool/bin', 'opt/plain', 'home', 'home-link', '', 'relative/bin']
    .map((dir) => (dir && dir !== 'relative/bin' ? join(root, dir) : dir)).join(':');
  assert.deepEqual(toolchainDirs(path, { HOME: home }).sort(), [join(root, 'home/.local/bin'), join(root, 'home/.nvm/v1'), join(root, 'home/.nvm/v1/bin'),
    join(root, 'opt/plain'), join(root, 'opt/tool'), join(root, 'opt/tool/bin')].sort());
});

const install = (file, content = '#!/bin/sh\n') => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); chmodSync(file, 0o755); return file; };

test('only the standalone installer\'s release directory inside the Codex login is resolved for a mount', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-release-'));
  roots.push(root);
  const home = join(root, 'home');
  const outside = install(join(root, 'opt/codex/bin/codex'));
  let links = 0;
  // A PATH directory holding only a `codex` link, as the standalone installer leaves ~/.local/bin/codex.
  const linked = (target) => { const dir = join(root, `path-${links++}`); mkdirSync(dir); symlinkSync(target, join(dir, 'codex')); return dir; };
  // (e): each case holds with CODEX_HOME unset (~/.codex) and set to a custom directory.
  for (const [login, env] of [[join(home, '.codex'), { HOME: home }], [join(root, 'custom'), { HOME: home, CODEX_HOME: join(root, 'custom') }]]) {
    const release = join(login, 'packages/standalone/releases/1.2.3-x86_64-unknown-linux-musl');
    install(join(release, 'bin/codex'));
    symlinkSync(release, join(login, 'packages/standalone/current'));
    for (const [path, expected] of [
      [linked(join(login, 'packages/standalone/current/bin/codex')), release], // (a) through links
      [join(release, 'bin'), release], // (a) directly
      [linked(outside), null], // (b)
      [`${linked(outside)}:${linked(join(release, 'bin/codex'))}`, null], // (b) a copy first on PATH
      [linked(install(join(login, 'bin/codex'))), null], // (c)
      [linked(install(join(login, 'sessions/bin/codex'))), null], // (d)
      [linked(install(join(release, 'nested/bin/codex'))), null], // (d)
    ]) assert.equal(resolveCodex(path, env).release, expected && realpathSync(expected), `${path} with ${JSON.stringify(env)}`);
  }
  assert.equal(resolveCodex(join(home, '.codex/packages/standalone/releases/1.2.3-x86_64-unknown-linux-musl/bin'),
    { HOME: home, CODEX_HOME: join(root, 'custom') }).release, null, 'only the login directory in use counts');
  assert.equal(resolveCodex(`${linked(outside)}:${join(home, '.codex/bin')}`, { HOME: home }).exe, realpathSync(outside), 'the first codex on PATH');
});

const filesystemOf = (argv) => Object.fromEntries([...argv.find((arg) => arg.startsWith('permissions.bounded.filesystem='))
  .matchAll(/"((?:[^"\\]|\\.)*)"="(read|write)"/g)].map(([, key, mode]) => [JSON.parse(`"${key}"`), mode]));

test('a Codex phase starts only after codex sandbox runs true under the phase\'s own permission profile', () => {
  const run = launch(fixture());
  assert.equal(run.code, 0, run.recordText);
  assert.deepEqual(run.log.map((entry) => entry.argv[0]), ['--version', 'debug', 'sandbox', 'exec']);
  const profile = (argv) => argv.flatMap((arg, index) => (argv[index - 1] === '-c' && /^(?:default_permissions|permissions\.bounded\.)/.test(arg) ? ['-c', arg] : []));
  assert.equal(profile(run.exec.argv).length, 6);
  assert.deepEqual(run.log.find(c => c.argv[0] === 'sandbox').argv, ['sandbox', ...profile(run.exec.argv), '--', 'true']);
  // The phase ignores user configuration, so the probe reads none: its CODEX_HOME is an empty directory of its own, removed afterwards.
  assert.ok(run.log.find(c => c.argv[0] === 'sandbox').home !== run.exec.home && !existsSync(run.log.find(c => c.argv[0] === 'sandbox').home), run.log.find(c => c.argv[0] === 'sandbox').home);
  const claude = launch(fixture(), { provider: 'claude' });
  assert.deepEqual(claude.log.map((entry) => entry.argv[0]), ['--version', '-p'], 'a Claude phase keeps its bounded-shell probe only');
  for (const [env, quoted] of [
    [{ STUB_SANDBOX_EXIT: '2', STUB_SANDBOX_ERR: "error: unrecognized subcommand 'sandbox'\n\nUsage: codex [OPTIONS] [PROMPT]" }, "(error: unrecognized subcommand 'sandbox')"],
    [{ STUB_SANDBOX_EXIT: '1', STUB_SANDBOX_ERR: `WARNING: ${'w'.repeat(200)}\nWARNING: second\nbwrap: execvp /x/codex: No such file or directory` },
      `(WARNING: ${'w'.repeat(151)}; bwrap: execvp /x/codex: No such file or directory)`],
    [{ STUB_SANDBOX_EXIT: '1', STUB_SANDBOX_ERR: 'x'.repeat(200) }, `(${'x'.repeat(160)})`],
    [{ STUB_SANDBOX_EXIT: '3' }, '(exit 3)'],
  ]) {
    const refused = launch(fixture(), { env });
    assert.deepEqual([refused.code, refused.record.status, refused.exec], [1, 'refused', undefined], refused.recordText);
    assert.equal(refused.record.blockers.length, 1);
    assert.match(refused.record.blockers[0], /^bounded-tools: /);
    assert.ok(refused.record.blockers[0].includes(quoted), refused.record.blockers[0]);
  }
  const hung = launch(fixture(), { env: { STUB_HANG: 'sandbox' }, flags: { timeout: '1' } });
  assert.deepEqual([hung.code, hung.record.status, hung.exec], [1, 'timeout', undefined], hung.recordText);
  assert.match(hung.record.transport_failure, /^codex sandbox probe timed out after \d+s$/);
});

test('a fake codex under a fake CODEX_HOME runs with its release mounted, and is refused before the phase anywhere else in it', () => {
  for (const layout of ['standalone', 'login-bin', 'outside']) {
    const f = fixture();
    const login = join(f.home, '.codex');
    const release = join(login, 'packages/standalone/releases/9.9.9-x86_64-unknown-linux-musl');
    let target = join(f.bin, 'codex'); // (c) the existing fixture
    if (layout === 'standalone') { // (a)
      install(join(release, 'bin/codex'), STUB);
      symlinkSync(release, join(login, 'packages/standalone/current'));
      target = join(login, 'packages/standalone/current/bin/codex');
    } else if (layout === 'login-bin') target = install(join(login, 'bin/codex'), STUB); // (b)
    const local = join(f.home, '.local/bin');
    mkdirSync(local, { recursive: true });
    symlinkSync(target, join(local, 'codex'));
    const PATH = `${local}:${f.bin}:${process.env.PATH}`;
    const run = launch(f, { env: { PATH } });
    // Every Codex call starts the resolved binary itself, so an update that switches `current` mid-launch cannot swap it.
    for (const entry of run.log) assert.equal(entry.bin, realpathSync(target), `${layout} ${entry.argv[0]}`);
    if (layout === 'login-bin') {
      assert.deepEqual([run.code, run.record.status, run.exec, run.log.map((entry) => entry.argv[0])], [1, 'refused', undefined, ['--version', 'debug', 'sandbox']]);
      assert.deepEqual(run.record.blockers, [run.record.blockers[0]]);
      assert.ok(run.record.blockers[0].startsWith('bounded-tools: ')
        && run.record.blockers[0].includes(`(bwrap: execvp ${realpathSync(target)}: No such file or directory)`), run.record.blockers[0]);
      continue;
    }
    assert.deepEqual([run.code, run.record.status], [0, 'completed'], `${layout}: ${run.recordText}`);
    // The table develop builds, plus exactly one read-only entry for the standalone release; the scratch directory varies per run.
    const table = filesystemOf(run.exec.argv);
    for (const [key, mode] of Object.entries(table)) if (mode === 'write') delete table[key];
    assert.deepEqual(table, { ':minimal': 'read', ...Object.fromEntries(toolchainDirs(PATH, { HOME: f.home, CODEX_HOME: login }).map((dir) => [dir, 'read'])),
      ':workspace_roots': 'read', [join(realpathSync(f.repo), '.git')]: 'read', ...(layout === 'standalone' ? { [realpathSync(release)]: 'read' } : {}) }, layout);
  }
});

test('a relative or empty PATH component never selects codex, and a phase with no other codex is refused before any call', () => {
  const f = fixture();
  // PATH holds only these links besides the components under test, so no host codex can answer.
  const tools = join(f.root, 'tools');
  const other = join(f.root, 'other');
  mkdirSync(tools);
  install(join(other, 'codex'), STUB);
  for (const [name, file] of [['git', GIT], ['node', process.execPath]]) symlinkSync(file, join(tools, name));
  // `bin` and the empty component both name the fixture's stub through the working directory.
  for (const [PATH, cwd] of [[`bin:${tools}`, f.root], [`:${tools}`, f.bin], [`bin:${other}:${tools}`, f.root], [`:${other}:${tools}`, f.bin]]) {
    rmSync(join(f.root, 'stub.log'), { force: true });
    const [argv, options] = launchSpec(f, { env: { PATH } });
    const result = spawnSync('node', argv, { ...options, cwd });
    const record = JSON.parse(readFileSync(join(f.root, 'record.json'), 'utf8'));
    const log = existsSync(join(f.root, 'stub.log')) ? readFileSync(join(f.root, 'stub.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
    if (PATH.includes(other)) {
      assert.deepEqual([result.status, record.status], [0, 'completed'], `${PATH}: ${JSON.stringify(record)}`);
      assert.deepEqual(log.map((entry) => [entry.argv[0], entry.bin]), ['--version', 'debug', 'sandbox', 'exec'].map((call) => [call, realpathSync(join(other, 'codex'))]), PATH);
    } else {
      assert.deepEqual([result.status, record.status, log], [1, 'refused', []], `${PATH}: ${JSON.stringify(record)}`);
      assert.deepEqual(record.blockers, ['codex: no executable codex in an absolute PATH directory; check the installed CLI']);
    }
  }
});

// The real boundary, with synthetic markers only: a credential file and an environment marker outside the worker, and an
// edit, a diff and a check inside it. Skipped where unprivileged namespaces or bubblewrap are unavailable.
test('the bounded shell hides the caller\'s credentials and environment, and confines writes to the worktree', (t) => {
  if (spawnSync('bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true']).status !== 0) return t.skip('bubblewrap or user namespaces unavailable');
  const f = fixture();
  const login = join(f.home, '.claude');
  mkdirSync(login);
  writeFileSync(join(login, '.credentials.json'), '{"synthetic":"LOGIN-MARKER-41c2"}');
  const scratch = mkdtempSync(join(tmpdir(), 'bounded-scratch-'));
  roots.push(scratch);
  const shell = (mode, command) => spawnSync(BOUNDED_SHELL, [command], { cwd: f.repo, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: f.home,
    SYNTHETIC_PROVIDER_TOKEN: 'ENV-MARKER-9d1e', BOUNDED_WORKTREE: f.repo, BOUNDED_MODE: mode, BOUNDED_SCRATCH: scratch, BOUNDED_PATH: process.env.PATH,
    BOUNDED_GIT: f.gitIn('rev-parse', '--path-format=absolute', '--git-common-dir') } });
  const probe = shell('write', `cat ${join(login, '.credentials.json')}; env; cat /proc/*/environ; ls /proc; echo edited > file.txt; git diff --stat; test "$(cat file.txt)" = edited && echo CHECKED`);
  const seen = probe.stdout + probe.stderr;
  for (const marker of ['LOGIN-MARKER-41c2', 'ENV-MARKER-9d1e']) assert.ok(!seen.includes(marker), `${marker} reached the worker`);
  assert.match(probe.stdout, /file\.txt \| 2 \+-/);
  assert.match(probe.stdout, /CHECKED/);
  assert.equal(readFileSync(join(f.repo, 'file.txt'), 'utf8'), 'edited\n');
  for (const [mode, command] of [['read', 'echo x > file.txt'], ['write', 'echo x > .git/planted'], ['write', `echo x > ${join(f.home, 'outside')}`]]) {
    assert.notEqual(shell(mode, command).status, 0, `${mode}: ${command}`);
  }
  assert.ok(!existsSync(join(f.repo, '.git/planted')) && !existsSync(join(f.home, 'outside')));
  assert.equal(readFileSync(join(f.repo, 'file.txt'), 'utf8'), 'edited\n');
});

test('a role child receives no coordinator session variable, and a Claude child keeps only its login and provider variables', () => {
  const names = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CODEX_COMPANION_SESSION_ID'];
  const sentinels = Object.fromEntries(names.map((name) => [name, `sentinel:${name}`]));
  for (const provider of ['codex', 'claude']) {
    for (const role of ['reviewer', 'writer']) {
      const run = launch(fixture(), { provider, role, env: sentinels });
      assert.equal(run.code, 0, run.recordText);
      assert.ok(run.log.length >= 2, 'the version probe and the phase');
      for (const entry of run.log) {
        assert.deepEqual(entry.session, provider === 'claude'
          ? { CLAUDE_CODE_OAUTH_TOKEN: true, CLAUDE_CODE_USE_BEDROCK: true, CLAUDE_CONFIG_DIR: true } : {}, `${provider} ${role} ${entry.argv[0]}`);
      }
    }
  }
});

test('a Claude report loses exactly one outer fence, and any other wrapper or missing result blocks', () => {
  const body = '# Review\n\n```js\ninner();\n```\n\n| a |\n';
  for (const [phase, result, expected] of [
    ['review', body, body], ['closing-review', `\n\`\`\`markdown\n${body}\`\`\`\n`, `\n${body}`], ['final-review', `~~~~md\n${body}~~~~~\n`, body],
    ['review', ` \`\`\`markdown\n${body}   \`\`\`\n`, body],
    ['writer', `\`\`\`\n${body}\`\`\``, body], ['closing-writer', '```markdown\n ```\n# Review\n ```\n```\n', /two code fences/],
    ['review', `\`\`\`text\n${body}\`\`\`\n`, /unrecognised code fence/], ['review', `\`\`\`\n${body}`, /unrecognised code fence/],
    ['review', `\`\`\`\`\n${body}\`\`\`\n`, /unrecognised code fence/], ['review', `~~~\n${body}\`\`\`\n`, /unrecognised code fence/],
    ['review', null, /missing or not a string/], ['writer', 'absent', /missing or not a string/],
  ]) {
    const run = launch(fixture(), { provider: 'claude', role: phase.endsWith('writer') ? 'writer' : 'reviewer', phase,
      env: { STUB_RESULT: result === 'absent' ? 'absent' : JSON.stringify(result) } });
    if (typeof expected === 'string') assert.deepEqual([run.code, run.record.status, run.report], [0, 'completed', expected], JSON.stringify(result));
    else { assert.deepEqual([run.code, run.record.status, run.report], [1, 'blocked', ''], JSON.stringify(result)); assert.match(run.record.blockers.join('\n'), expected); }
    assert.equal(JSON.parse(run.output.trimEnd().split('\n').at(-1)).session_id, 'stub-claude', '--output ends with the raw result');
  }
  const codex = launch(fixture(), { phase: 'review' });
  assert.deepEqual([codex.code, codex.report], [0, 'OK\n'], 'a Codex report is its last message, as human-mode stdout carried it');
  assert.equal(launch(fixture(), { provider: 'claude', flags: { report: undefined } }).code, 2, 'a phase without --report is a usage error');
});

// ---- Token usage (issue #46). Test names start with the acceptance case they evidence. ----

const claudeCounts = (over = {}) => JSON.stringify({ inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, ...over });
const codexCounts = { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1 };
const THREAD = { type: 'thread.started', thread_id: 'stub-thread' };
const events = (...list) => ({ STUB_EVENTS: JSON.stringify(list) });

test('AC1.a a Claude phase that ran to its end records modelUsage counts and total_cost_usd, reasoning only when reported', () => {
  const run = launch(fixture(), { provider: 'claude', env: { STUB_USAGE: claudeCounts({ inputTokens: 12, outputTokens: 18000,
    cacheReadInputTokens: 1100000, cacheCreationInputTokens: 140000, thinkingTokens: 6000, costUSD: 0.5 }), STUB_COST: '0.5' } });
  assert.deepEqual([run.code, run.record.status, 'usage_reason' in run.record], [0, 'completed', false], run.recordText);
  // input counts cache reads and writes as well.
  assert.deepEqual(run.record.usage, { input: 1240012, cached_input: 1100000, cache_write: 140000, output: 18000, reasoning: 6000, cost_usd: 0.5,
    source: 'claude:modelUsage' });
  // A blocked phase (two models) keeps its usage, summed over both entries, and has no reasoning without thinking tokens.
  const blocked = launch(fixture(), { provider: 'claude', env: { STUB_USAGE: claudeCounts(), STUB_COST: '0.25', STUB_MULTIPLE: '1' } });
  assert.deepEqual([blocked.code, blocked.record.status], [1, 'blocked']);
  assert.deepEqual(blocked.record.usage, { input: 16, cached_input: 6, cache_write: 8, output: 4, cost_usd: 0.25, source: 'claude:modelUsage' });
});

test('AC1.b a Claude result without counts or cost, or with an invalid count, records null usage with a reason and the same status', () => {
  const plain = launch(fixture(), { provider: 'claude' });
  assert.deepEqual([plain.code, plain.record.status, plain.record.usage, plain.record.usage_reason], [0, 'completed', null, 'not-reported']);
  for (const [env, reason] of [
    [{ STUB_USAGE: claudeCounts() }, 'not-reported'],
    [{ STUB_COST: '0.1' }, 'not-reported'],
    [{ STUB_USAGE: claudeCounts({ outputTokens: undefined }), STUB_COST: '0.1' }, 'malformed'],
    [{ STUB_USAGE: claudeCounts({ outputTokens: 1.5 }), STUB_COST: '0.1' }, 'malformed'],
    [{ STUB_USAGE: claudeCounts({ inputTokens: -1 }), STUB_COST: '0.1' }, 'malformed'],
    [{ STUB_USAGE: claudeCounts({ cacheReadInputTokens: '3' }), STUB_COST: '0.1' }, 'malformed'],
    [{ STUB_USAGE: claudeCounts({ thinkingTokens: -2 }), STUB_COST: '0.1' }, 'malformed'],
    [{ STUB_USAGE: claudeCounts(), STUB_COST: '"0.1"' }, 'malformed'],
  ]) {
    const run = launch(fixture(), { provider: 'claude', env });
    assert.deepEqual([run.code, run.record.status, run.record.usage, run.record.usage_reason], [plain.code, plain.record.status, null, reason], JSON.stringify(env));
  }
});

test('AC1.d a phase refused before its CLI starts records usage null with not-run', () => {
  const dirty = fixture();
  writeFileSync(join(dirty.repo, 'file.txt'), 'dirty');
  for (const [f, options, blocker] of [
    [fixture(), { flags: { 'expected-head': '0'.repeat(40) } }, /^head-mismatch: /],
    [dirty, { provider: 'claude' }, /^dirty-worktree: /],
    [fixture(), { provider: 'claude', env: { STUB_VERSION_FAIL: '1' } }, /version probe failed/],
    [fixture(), { env: { STUB_SANDBOX_EXIT: '1' } }, /^bounded-tools: codex sandbox/],
  ]) {
    const run = launch(f, options);
    assert.deepEqual([run.code, run.record.status, run.exec, run.record.usage, run.record.usage_reason], [1, 'refused', undefined, null, 'not-run'], run.recordText);
    assert.match(run.record.blockers[0], blocker);
  }
});

test('AC1.e a failed or timed-out phase records the usage its output reports, else null with a reason', () => {
  for (const [provider, env, status, usage] of [
    ['codex', { STUB_EXIT: '1' }, 'failed', 1240000],
    ['codex', { STUB_SLEEP: '1' }, 'timeout', 1240000],
    ['codex', { STUB_HANG: 'exec' }, 'timeout', null],
    ['claude', { STUB_USAGE: claudeCounts(), STUB_COST: '0.01', STUB_SUBTYPE: 'error_during_execution' }, 'failed', 8],
    ['claude', { STUB_FAIL: '1' }, 'failed', null],
    ['claude', { STUB_USAGE: claudeCounts(), STUB_COST: '0.01', STUB_SLEEP: '1' }, 'timeout', 8],
    ['claude', { STUB_HANG: '-p' }, 'timeout', null],
  ]) {
    const run = launch(fixture(), { provider, env, flags: { timeout: '2' } });
    assert.deepEqual([run.record.status, run.record.usage?.input ?? null, run.record.usage_reason], [status, usage, usage ? undefined : 'not-reported'],
      `${provider} ${JSON.stringify(env)}: ${run.recordText}`);
  }
});

test('a Claude timeout before the result distinguishes unreported usage from malformed stdout', () => {
  for (const [badCall, reason] of [['', 'not-reported'], ['non-object', 'malformed'], ['oversized', 'malformed']]) {
    const env = { STUB_NO_RESULT: '1', STUB_SLEEP: '1', STUB_BAD_CALL: badCall };
    const run = launch(fixture(), { provider: 'claude', env, flags: { timeout: '2' } });
    assert.match(run.output, /^\{"type":"assistant"/);
    assert.doesNotMatch(run.output, /^\{"type":"result"/m);
    assert.deepEqual([run.code, run.record.status, run.record.usage, run.record.usage_reason], [1, 'timeout', null, reason], run.recordText);
  }
});

test('AC2.a AC5.b the Codex exec argv is bounded with the compaction request and a private last-message file', () => {
  for (const flags of [{}, { model: 'chosen-model', effort: 'high' }]) {
    const f = fixture();
    const [, options] = launchSpec(f);
    const run = launch(f, { flags });
    assert.equal(run.code, 0, run.recordText);
    const { argv } = run.exec;
    const scratch = Object.entries(filesystemOf(argv)).find(([dir, mode]) => mode === 'write' && !dir.startsWith(':'))[0];
    const table = [[':minimal', 'read'], ...toolchainDirs(options.env.PATH, options.env).map((dir) => [dir, 'read']), [':workspace_roots', 'read'],
      [scratch, 'write'], [join(realpathSync(f.repo), '.git'), 'read']].map(([dir, mode]) => `${JSON.stringify(dir)}=${JSON.stringify(mode)}`).join(', ');
    const profile = ['-c', 'default_permissions="bounded"', '-c', `permissions.bounded.filesystem={${table}}`, '-c', 'permissions.bounded.network.enabled=false'];
    const earlier = ['exec', '--color', 'never', '-C', f.repo, '--ignore-user-config', '--ignore-rules',
      ...(flags.model ? [] : ['-c', 'model="configured-model"']), '-c', 'model_auto_compact_token_limit=320000',
      ...(flags.model ? ['-m', 'chosen-model', '-c', 'model_reasoning_effort="high"'] : []), ...profile,
      '-c', 'shell_environment_policy.inherit="none"', '-c', `shell_environment_policy.set={"PATH"=${JSON.stringify(options.env.PATH)}, "LANG"="C.UTF-8", `
        + `"HOME"=${JSON.stringify(scratch)}, "TMPDIR"=${JSON.stringify(scratch)}}`, '-c', 'approval_policy="never"', '--ephemeral', '-'];
    assert.deepEqual(argv, [...earlier.slice(0, -2), '--json', '-o', argv[argv.indexOf('-o') + 1], '--ephemeral', '-']);
    assert.deepEqual(run.log.find(c => c.argv[0] === 'sandbox').argv, ['sandbox', ...profile, '--', 'true']);
  }
});

test('AC5.a both Claude roles disable hooks and the Claude Code sandbox and request verbose stream-json with the bounded worker environment', () => {
  const pinned = { model: 'chosen-model', effort: 'high' };
  for (const [role, flags] of [['reviewer', {}], ['reviewer', pinned], ['writer', pinned]]) {
    const f = fixture();
    const [, options] = launchSpec(f, { provider: 'claude', role });
    const run = launch(f, { provider: 'claude', role, flags });
    assert.equal(run.code, 0, run.recordText);
    const settings = run.exec.argv.filter((_, i, argv) => argv[i - 1] === '--settings');
    assert.deepEqual(settings.map((value) => JSON.parse(value)), [{ disableAllHooks: true, sandbox: { enabled: false } }]);
    assert.deepEqual(run.exec.argv, ['-p', '--autocompact', '320k', ...(flags.model ? ['--model', 'chosen-model', '--effort', 'high'] : []), '--permission-mode', 'dontAsk',
      '--allowedTools', 'Bash', '--no-session-persistence', '--setting-sources', 'user', '--settings', '{"disableAllHooks":true,"sandbox":{"enabled":false}}',
      '--output-format', 'stream-json', '--verbose', '--tools', 'Bash',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']);
    const scratch = run.exec.worker.BOUNDED_SCRATCH;
    assert.deepEqual(run.exec.worker, { CLAUDE_CODE_SHELL_PREFIX: BOUNDED_SHELL, BOUNDED_WORKTREE: f.repo, BOUNDED_MODE: role === 'writer' ? 'write' : 'read',
      BOUNDED_SCRATCH: scratch, BOUNDED_READ: toolchainDirs(options.env.PATH, options.env).join('\n'), BOUNDED_GIT: join(realpathSync(f.repo), '.git'),
      BOUNDED_PATH: options.env.PATH, TMPDIR: scratch });
    assert.deepEqual(run.exec.keys, [...new Set([...Object.keys(options.env), ...Object.keys(run.exec.worker)])].sort(), 'no other variable is added');
  }
});

test('AC1.c AC2.b a Codex phase that ran to its end sums its well-formed turn.completed events', () => {
  assert.deepEqual(launch(fixture()).record.usage, { input: 1240000, cached_input: 1100000, cache_write: 0, output: 18000, reasoning: 6000,
    cost_usd: null, source: 'codex:turn.completed' });
  const turn = (input, reasoning) => ({ type: 'turn.completed', usage: { input_tokens: input, cached_input_tokens: 1, cache_write_input_tokens: 2,
    output_tokens: 3, ...(reasoning === undefined ? {} : { reasoning_output_tokens: reasoning }) } });
  assert.deepEqual(launch(fixture(), { env: events(THREAD, turn(10, 4), { type: 'turn.started' }, turn(20, 5)) }).record.usage,
    { input: 30, cached_input: 2, cache_write: 4, output: 6, reasoning: 9, cost_usd: null, source: 'codex:turn.completed' });
  assert.deepEqual(launch(fixture(), { env: events(THREAD, turn(10)) }).record.usage,
    { input: 10, cached_input: 1, cache_write: 2, output: 3, cost_usd: null, source: 'codex:turn.completed' });
});

test('AC1.c AC2.c no turn.completed is not-reported; a non-object line or an invalid count is malformed; neither changes the status', () => {
  const turn = (usage) => ({ type: 'turn.completed', usage: { ...codexCounts, ...usage } });
  for (const [list, reason] of [
    [[THREAD], 'not-reported'],
    [[THREAD, 'not json', turn()], 'malformed'],
    [[THREAD, '[1,2]', turn()], 'malformed'],
    [[THREAD, '', turn()], 'malformed'],
    [[THREAD, { type: 'turn.completed' }], 'malformed'],
    [[THREAD, turn({ output_tokens: undefined })], 'malformed'],
    [[THREAD, turn({ input_tokens: 1.5 })], 'malformed'],
    [[THREAD, turn({ cached_input_tokens: -1 })], 'malformed'],
    [[THREAD, turn({ reasoning_output_tokens: '7' })], 'malformed'],
  ]) {
    const run = launch(fixture(), { env: events(...list) });
    assert.deepEqual([run.code, run.record.status, run.record.usage, run.record.usage_reason], [0, 'completed', null, reason], JSON.stringify(list));
  }
});

test('AC2.d events after more than 4 MiB of earlier stdout are still read', () => {
  const run = launch(fixture(), { env: { STUB_STDOUT_FLOOD: '1' } });
  assert.equal(run.code, 0, run.recordText.slice(0, 2000));
  assert.ok(run.output.endsWith('\n[stream truncated]\n') && !run.output.includes('turn.completed'), 'the capture itself dropped the events');
  assert.deepEqual([run.record.usage?.input, run.record.observed.session], [1240000, 'stub-thread']);
});

test('AC2.e the report is the -o file plus one newline; an empty or missing file writes no report and blocks', () => {
  const message = '# Review\n\n| a | b |\n\nü — ✓\n';
  assert.deepEqual([launch(fixture(), { env: { STUB_LAST: message } }).report], [`${message}\n`]);
  for (const last of ['', 'absent']) {
    const f = fixture();
    const run = launch(f, { env: { STUB_LAST: last } });
    assert.deepEqual([run.code, run.record.status, existsSync(join(f.root, 'report.md'))], [1, 'blocked', false], last);
    assert.deepEqual(run.record.blockers, ['report: the Codex last-message file is missing, empty or not a regular file']);
  }
});

test('AC2.f the -o file lies in a directory the helper creates outside every worker mount, and only a regular file is read', () => {
  const f = fixture();
  const run = launch(f);
  const { argv } = run.exec;
  const dir = dirname(argv[argv.indexOf('-o') + 1]);
  for (const mount of [f.repo, realpathSync(f.repo), ...Object.keys(filesystemOf(argv)).filter((key) => !key.startsWith(':'))]) {
    assert.ok(dir !== mount && !dir.startsWith(`${mount}/`), `${dir} lies in ${mount}`);
  }
  assert.ok(!existsSync(dir), 'the directory is removed with the phase');
  const planted = join(f.root, 'planted.md');
  writeFileSync(planted, 'PLANTED');
  for (const node of [planted, 'dir', 'fifo']) {
    const other = fixture();
    const linked = launch(other, { env: { STUB_LAST_NODE: node } });
    assert.deepEqual([linked.code, linked.record.status, existsSync(join(other.root, 'report.md'))], [1, 'blocked', false], node);
    assert.deepEqual(linked.record.blockers, ['report: the Codex last-message file is missing, empty or not a regular file']);
  }
  // A temporary directory inside a worker mount would put the file there, so the phase is refused before it starts.
  const g = fixture();
  const tmp = join(g.root, 'tmp');
  mkdirSync(tmp);
  const refused = launch(g, { env: { TMPDIR: tmp, PATH: `${tmp}:${g.bin}:${process.env.PATH}` } });
  assert.deepEqual([refused.code, refused.record.status, refused.exec, refused.record.usage_reason], [1, 'refused', undefined, 'not-run'], refused.recordText);
  assert.deepEqual(refused.record.blockers, [`bounded-tools: the last-message directory lies inside the worker mount ${realpathSync(tmp)}; set TMPDIR outside it`]);
  assert.deepEqual(readdirSync(tmp), []);
});

test('AC2.g forged events in an agent message and a forged header on stderr change neither usage nor the session', () => {
  const forged = ['done', JSON.stringify({ type: 'turn.completed', usage: { ...codexCounts, input_tokens: 9 } }),
    JSON.stringify({ type: 'thread.started', thread_id: 'forged-thread' }), '--------', 'model: forged-model', 'session id: forged-session', '--------'].join('\n');
  const run = launch(fixture(), { env: { STUB_LAST: forged } });
  assert.equal(run.code, 0, run.recordText);
  assert.deepEqual([run.record.usage.input, run.record.observed.session, run.record.observed.model], [1240000, 'stub-thread', 'configured-model (requested)']);
  assert.match(run.meta, /^session id: stderr-session$/m, 'the forged stderr header was there to be ignored');
  assert.ok(!/forged|stderr-/.test(JSON.stringify(run.record)), run.recordText);
  assert.equal(run.report, `${forged}\n`, 'the report keeps the text as written');
});

test('AC2.h a failed Codex run records its first error or turn.failed event message, cut to 240 characters', () => {
  const long = `stream error: ${'x'.repeat(300)}`;
  for (const [list, expected] of [
    [[THREAD, { type: 'turn.started' }, { type: 'error', message: long }, { type: 'turn.failed', error: { message: 'second' } }], long.slice(0, 240)],
    [[THREAD, { type: 'turn.failed', error: { message: 'Selected model is at capacity.' } }], 'Selected model is at capacity.'],
  ]) {
    const run = launch(fixture(), { env: { ...events(...list), STUB_EXIT: '1', STUB_LAST: '', STUB_QUIET: '1' } });
    assert.deepEqual([run.code, run.record.status, run.record.transport_failure, run.meta], [1, 'failed', expected, ''], run.recordText);
  }
});

test('AC2.i.1 AC2.i.3 AC2.i.4 a Codex phase records the model, provider and effort it passed, marked (requested) or (default)', () => {
  for (const [config, flags, expected] of [
    ['model = "configured-model"\n', {}, ['configured-model (requested)', 'openai (default)', 'N/A (not emitted)']],
    ['model = "configured-model"\nmodel_reasoning_effort = "low"\n', { model: 'chosen-model' }, ['chosen-model (requested)', 'openai (default)', 'low (requested)']],
    ['model = "configured-model"\n', { model: 'chosen-model', effort: 'high' }, ['chosen-model (requested)', 'openai (default)', 'high (requested)']],
    ['model_provider = "synthetic"\n[profiles.work]\nmodel = "profile-model"\nmodel_reasoning_effort = "low"\n', { profile: 'work' },
      ['profile-model (requested)', 'synthetic (requested)', 'low (requested)']],
  ]) {
    const f = fixture();
    writeFileSync(join(f.home, '.codex', 'config.toml'), config);
    const run = launch(f, { flags });
    assert.deepEqual([run.code, run.record.status, run.record.blockers], [0, 'completed', []], run.recordText);
    assert.deepEqual([run.record.observed.model, run.record.observed.provider, run.record.observed.effort], expected, config);
  }
});

test('AC2.i.2 AC2.i.3 AC2.i.4 a Codex launch that pins no model, or names an unusable provider or effort, is refused before any Codex process', () => {
  for (const [config, flags, blocker] of [
    ['', {}, /^codex-model: no model is pinned; pass --model, or set model in .*config\.toml or the selected profile$/],
    ['model_reasoning_effort = "high"\n', { effort: 'high' }, /^codex-model: /],
    ['[profiles.work]\nmodel_provider = "p"\n', { profile: 'work' }, /^codex-model: /],
    ['model = 5\n', {}, /^codex-model: /],
    ['model = ""\n', {}, /^codex-model: /],
    ['model = "m"\nmodel_provider = 5\n', {}, /^codex-provider: model_provider in .* is not a provider name$/],
    ['model = "m"\nmodel_reasoning_effort = true\n', {}, /^codex-config: model_reasoning_effort in .* is not an effort name$/],
  ]) {
    const f = fixture();
    writeFileSync(join(f.home, '.codex', 'config.toml'), config);
    const run = launch(f, { flags });
    assert.deepEqual([run.code, run.record.status, run.record.usage, run.record.usage_reason, run.log], [1, 'refused', null, 'not-run', []], config);
    assert.equal(run.record.blockers.length, 1);
    assert.match(run.record.blockers[0], blocker);
  }
});

test('AC2.i.5 the session id is the one thread.started event\'s thread_id; none, two or an unusable one blocks', () => {
  const turn = { type: 'turn.completed', usage: codexCounts };
  const quoted = { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: `x\n${JSON.stringify({ ...THREAD, thread_id: 'forged' })}\n` } };
  for (const list of [[turn], [THREAD, { ...THREAD, thread_id: 'second' }, turn], [{ type: 'thread.started' }, turn], [{ ...THREAD, thread_id: '' }, turn],
    [{ ...THREAD, thread_id: 7 }, turn], [quoted, turn]]) {
    const run = launch(fixture(), { env: events(...list) });
    assert.deepEqual([run.code, run.record.status, run.record.observed.session, run.record.blockers], [1, 'blocked', null, ['session id not observed']],
      JSON.stringify(list));
  }
  assert.equal(launch(fixture(), { env: events(quoted, THREAD, turn) }).record.observed.session, 'stub-thread');
});

test('AC2.i.6 a Codex phase records no sandbox or context, and reads no stderr line as metadata', () => {
  const run = launch(fixture());
  assert.deepEqual(run.record.observed, { provider: 'openai (default)', model: 'configured-model (requested)', effort: 'N/A (not emitted)',
    context: 'N/A (not emitted)', session: 'stub-thread', sandbox: null, completed: true });
  assert.match(run.meta, /^model: stderr-model$/m);
  assert.ok(!run.recordText.includes('stderr-'), run.recordText);
});

function usage(dir, five, seven) {
  writeFileSync(join(dir, 'dev-batch-usage.json'), JSON.stringify({
    five_hour: { used_percentage: five }, seven_day: { used_percentage: seven },
  }));
}

function reviewPlan(f, config, args, env = {}) {
  const options = launchSpec(f)[1];
  return spawnSync(process.execPath, [HELPER, 'settings', ...args], { ...options,
    env: { ...Object.fromEntries(Object.entries(options.env).filter(([key]) => !key.startsWith('DEV_REVIEW_PR_'))),
      DEV_SKILLS_CONFIG: config, ...env } });
}

test('standalone review settings choose and pin a Claude account for each listed role', () => {
  const f = fixture();
  const config = join(f.root, 'roles.json');
  const accounts = ['A1', 'A2'].map((alias) => {
    const dir = join(f.home, alias);
    mkdirSync(dir);
    return { alias, dir };
  });
  const [a1, a2] = accounts;
  for (const role of ['reviewer', 'fixer']) {
    const select = (cap, env = {}, listed = true) => {
      writeFileSync(config, JSON.stringify({ accounts, roles: { [role]: { agent: 'claude', ...(listed && { accounts: ['A1', 'A2'] }) } },
        'dev-review-pr': { usage_cap: cap } }));
      return reviewPlan(f, config, [], { CLAUDE_CONFIG_DIR: a1.dir, ...env });
    };
    const chosen = (...args) => {
      const r = select(...args);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout)[role].account;
    };
    usage(a1.dir, 95, 10);
    usage(a2.dir, 40, 40);
    assert.deepEqual(chosen(90), a2);
    usage(a1.dir, 50, 50);
    usage(a2.dir, 10, 10);
    assert.deepEqual(chosen(90), a1);
    usage(a1.dir, 85, 10);
    usage(a2.dir, 40, 40);
    assert.deepEqual(chosen(), a2);
    assert.deepEqual(chosen(90), a1);
    assert.deepEqual(chosen(80, { DEV_REVIEW_PR_USAGE_CAP: '90' }), a1);
    usage(a1.dir, 95, 10);
    for (const [seven, env, reason] of [
      [40, { STUB_LOGGED_OUT: a2.dir }, /A2 is not logged in/],
      [undefined, {}, /seven.day|both.*windows/i],
      [90, {}, /cap|90%/i],
    ]) {
      usage(a2.dir, 40, seven);
      const r = select(90, env);
      assert.equal(r.status, 1, r.stderr);
      assert.ok(r.stderr.includes(role), r.stderr);
      assert.match(r.stderr, reason);
      assert.equal(r.stdout, '');
    }
    const log = join(f.root, 'stub.log');
    const calls = readFileSync(log, 'utf8');
    assert.equal(chosen(90, { DEV_REVIEW_PR_BATCH_PRESET: '' }), undefined);
    assert.equal(chosen(90, {}, false), undefined);
    assert.equal(readFileSync(log, 'utf8'), calls);
  }
});

test('review settings supply both bounded phases and explicit positional overrides', () => {
  const f = fixture();
  const config = join(f.root, 'roles.json');
  const account = join(f.home, 'account');
  mkdirSync(account);
  usage(account, 40, 40);
  writeFileSync(config, JSON.stringify({
    accounts: [{ alias: 'Test', dir: account }],
    roles: { reviewer: { agent: 'claude', accounts: ['Test'], model: 'review-model', effort: 'low' },
      fixer: { agent: 'codex', model: 'write-model', effort: 'medium', profile: 'test-fix' } },
    'dev-review-pr': { reviewer_effort: 'high', rounds: 4 },
  }));
  writeFileSync(join(f.home, '.codex', 'config.toml'), '[profiles.test-fix]\nmodel = "profile-model"\n');
  function settings(args, env = {}) {
    const r = reviewPlan(f, config, args, env);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  const plan = settings(['pr=7'], { DEV_REVIEW_PR_FIXER_EFFORT: 'high' });
  assert.deepEqual([plan.pr, plan.rounds, plan.reviewer.account], [7, 4, { alias: 'Test', dir: account }]);
  for (const [key, role] of [['reviewer', 'reviewer'], ['fixer', 'writer']]) {
    const { provider, account, ...flags } = plan[key];
    const result = launch(f, { provider, role, flags, env: account ? { CLAUDE_CONFIG_DIR: account.dir } : {} });
    assert.equal(result.code, 0, result.stderr + result.recordText);
    assert.deepEqual([result.record.role, result.record.phase, result.record.requested], [
      role, role === 'writer' ? 'writer' : 'review',
      { model: key === 'fixer' ? 'write-model' : 'review-model', effort: 'high', profile: key === 'fixer' ? 'test-fix' : null },
    ]);
  }
  const override = settings(['2', 'codex', 'claude'], { DEV_REVIEW_PR_ROUNDS: '6' });
  assert.deepEqual([override.rounds, override.reviewer, override.fixer], [2, { provider: 'codex', effort: 'high' }, { provider: 'claude' }]);
});

test('invalid settings arguments show the settings command syntax', () => {
  const r = spawnSync(process.execPath, [HELPER, 'settings', '0'], { encoding: 'utf8', env: { DEV_SKILLS_CONFIG: '' } });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /rounds must be/);
  assert.ok(r.stderr.includes('node launch-phase.mjs settings [pr=<n>] [rounds] [reviewer] [fixer]'));
});

for (const provider of ['claude', 'codex']) {
  test(`review and fix processes resolve the ${provider} compaction preset in their own environment`, () => {
    const f = fixture();
    const path = join(f.root, 'preset.json');
    const config = join(f.home, '.codex', 'config.toml');
    const base = 'model = "small"\nmodel_context_window = 128000\n';
    writeFileSync(config, base);
    for (const [value, role, expected, native] of [[undefined, 'reviewer', 320000, 115200], [368000, 'writer', 368000, 115200],
      [0, 'reviewer', 0, null], [-1, 'writer', -1, null]]) {
      writeFileSync(path, JSON.stringify({ model_auto_compact_token_limit: value }));
      const run = launch(f, { provider, role, env: { DEV_SKILLS_CONFIG: path, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '999999', DISABLE_COMPACT: '1' } });
      assert.equal(run.code, 0, run.stderr + run.recordText);
      assert.equal(run.record.compaction.requested, expected);
      if (provider === 'codex') {
        assert.deepEqual(run.exec.argv.filter(a => /^model_(auto_compact_token_limit|context_window)=/.test(a)).sort(),
          expected > 0 ? [`model_auto_compact_token_limit=${expected}`, 'model_context_window=128000'] : []);
        assert.equal(run.record.compaction.nativeLimit, native);
        if (expected <= 0) assert.match(run.record.compaction.note, /native Codex may still compact/i);
      } else {
        assert.equal(run.exec.disabled, expected <= 0 ? '1' : null);
        assert.equal(run.exec.window, null);
        assert.equal(run.exec.argv.includes('--autocompact'), expected > 0);
        if (expected > 0) assert.ok(hasPair(run.exec.argv, '--autocompact', expected === 368000 ? '368k' : '320k'));
        assert.ok(!run.exec.keys.includes('DISABLE_COMPACT'));
      }
    }
    assert.equal(readFileSync(config, 'utf8'), base);
  });
}

test('Codex resolves the child route before selecting its window and ceiling', () => {
  const f = fixture();
  const config = join(f.home, '.codex', 'config.toml');
  const preset = join(f.root, 'preset.json');
  // The catalog advertises 400k for the same slug. Only the deployment's explicit profile verifies its capacity.
  writeFileSync(join(f.home, '.codex', 'models_cache.json'), JSON.stringify({ models: [{ slug: 'small', max_context_window: 400000 }] }));
  const base = 'model = "small"\nmodel_context_window = 128000\nmodel_auto_compact_token_limit = 180000\n';
  const provider = '[model_providers.deployment]\nname = "Example"\nbase_url = "https://example.invalid/api"\nenv_key = "SYNTHETIC_PROVIDER_KEY"\n';
  writeFileSync(config, base + provider + '[profiles.custom]\nmodel_provider = "deployment"\n'
    + '[profiles.large]\nmodel = "large"\nmodel_provider = "deployment"\nmodel_context_window = 400000\nmodel_auto_compact_token_limit = 368000\n');
  const key = 'fixture-only-deployment-secret';
  for (const [flags, shared, ceiling, window, native] of [
    [{}, undefined, 180000, 128000, 115200],
    [{}, 320000, 320000, 128000, 115200],
    [{ profile: 'large' }, 320000, 368000, 400000, 360000],
    [{ profile: 'large', 'model-auto-compact-token-limit': '320000' }, -1, 320000, 400000, 320000],
    [{ profile: 'custom' }, 320000, 320000, null, null],
    [{ profile: 'large', model: 'other' }, undefined, 368000, null, null],
  ]) {
    writeFileSync(preset, JSON.stringify({ model_auto_compact_token_limit: shared }));
    const run = launch(f, { flags, env: { DEV_SKILLS_CONFIG: preset, ...(flags.profile && { SYNTHETIC_PROVIDER_KEY: key, STUB_LEAK: '1' }),
      STUB_CATALOG: JSON.stringify({ models: [{ slug: 'small', max_context_window: 400000 }] }) } });
    assert.equal(run.code, 0, run.stderr + run.recordText);
    assert.deepEqual(run.record.compaction, { requested: ceiling, contextWindow: window, nativeLimit: native });
    assert.ok(hasPair(run.exec.argv, '-c', `model_auto_compact_token_limit=${ceiling}`));
    assert.deepEqual(run.exec.argv.filter(a => a.startsWith('model_context_window=')), window ? [`model_context_window=${window}`] : []);
    if (flags.profile) {
      assert.ok(run.exec.argv.some(arg => arg.includes('"env_key"="SYNTHETIC_PROVIDER_KEY"')));
      assert.match(run.meta, /leak <redacted>/);
      for (const text of [run.exec.argv.join(' '), run.output, run.meta, run.report, run.recordText, run.stdout]) assert.ok(!text.includes(key));
    }
  }
});

test('a malformed native window refuses positive sizing and is irrelevant when sizing is off', () => {
  const f = fixture();
  for (const literal of ['0', '-1', '120.5', 'true', '"128000"']) {
    writeFileSync(join(f.home, '.codex', 'config.toml'), `model = "small"\nmodel_context_window = ${literal}\n`);
    const run = launch(f);
    assert.notEqual(run.code, 0);
    assert.match(run.stderr + run.recordText, /model_context_window/);
  }
  const off = launch(f, { flags: { 'model-auto-compact-token-limit': '-1' } });
  assert.equal(off.code, 0, off.stderr + off.recordText);
  assert.ok(!off.exec.argv.some(a => /^model_(auto_compact_token_limit|context_window)=/.test(a)));
});

test('the subscription child uses its own supported bundled window and skips the lookup for off', () => {
  for (const [model, value, window, native] of [['small', undefined, 128000, 115200], ['large', 320000, 400000, 320000],
    ['unknown', 320000, null, null], ['large', 0, null, null]]) {
    const f = fixture();
    // A cached catalog from another route is insufficient to establish the selected model's window.
    writeFileSync(join(f.home, '.codex', 'models_cache.json'), JSON.stringify({ models: [{ slug: 'small', context_window: 999000 }] }));
    const bundled = { models: [{ slug: 'small', context_window: 128000, max_context_window: 128000 },
      { slug: 'large', context_window: 200000, max_context_window: 400000 }] };
    const flags = { model, ...(value !== undefined && { 'model-auto-compact-token-limit': String(value) }) };
    const run = launch(f, { flags, env: { STUB_CATALOG: JSON.stringify(bundled) } });
    assert.equal(run.code, 0, run.stderr + run.recordText);
    assert.deepEqual(run.log.filter(c => c.argv[0] === 'debug').map(c => c.argv), value === 0 ? [] : [['debug', 'models', '--bundled']]);
    assert.equal(run.record.compaction.contextWindow, window);
    assert.equal(run.record.compaction.nativeLimit, native);
    assert.deepEqual(run.exec.argv.filter(a => a.startsWith('model_context_window=')), window ? [`model_context_window=${window}`] : []);
  }
});

test('an unpinned base TOML ceiling follows the provider while its unverified window stays native', () => {
  const f = fixture();
  writeFileSync(join(f.home, '.codex', 'config.toml'), 'model_auto_compact_token_limit = 368000\nmodel_context_window = 999000\n');
  const run = launch(f, { flags: { model: 'new-child' } });
  assert.equal(run.code, 0, run.stderr + run.recordText);
  assert.deepEqual(run.record.compaction, { requested: 368000, contextWindow: null, nativeLimit: null });
  assert.ok(run.exec.argv.includes('model_auto_compact_token_limit=368000'));
  assert.ok(!run.exec.argv.some(arg => arg.startsWith('model_context_window=')));
});

function profileFixture() {
  const f = fixture();
  writeFileSync(join(f.home, '.codex', 'config.toml'), [
    '[profiles.chatgpt]', 'model = "plan-model"', '[profiles.azure]', 'model = "deployment-model"',
    'model_provider = "custom"', '[profiles.azure2]', 'model = "other-deployment"', 'model_provider = "custom"',
    '[model_providers.custom]', 'name = "Custom"', 'env_key = "EXAMPLE_KEY"', '',
  ].join('\n'));
  return f;
}

const reset = Math.floor(Date.now() / 1000) + 7200;
const snapshot = (first, second = first) => JSON.stringify({ primary: { usedPercent: first, resetsAt: reset },
  secondary: { usedPercent: second, resetsAt: reset }, rateLimitReachedType: null });
function profilePhase(f, { reading, profile = 'chatgpt,azure', role = 'writer', attempt = '1', env = {}, flags = {} }) {
  return launch(f, { role, env: { DEV_REVIEW_PR_CODEX_USAGE_CAP: '70', STUB_READING: reading ?? '{}', ...env },
    flags: { profile, attempt, ...flags } });
}

test('the standalone Codex cap inherits the review usage cap until explicitly set', () => {
  const f = profileFixture();
  const file = join(f.root, 'settings.json');
  const env = { DEV_SKILLS_CONFIG: file, DEV_REVIEW_PR_CODEX_USAGE_CAP: '' };
  const run = overrides => {
    const phase = profilePhase(f, { reading: snapshot(65), env: { ...env, ...overrides } });
    assert.equal(phase.code, 0, phase.stderr || phase.recordText);
    return phase.record.route;
  };
  writeFileSync(file, JSON.stringify({ 'dev-review-pr': { usage_cap: 60 } }));
  assert.equal(run({ DEV_REVIEW_PR_USAGE_CAP: '70' }), 'profile:chatgpt');
  assert.equal(run({}), 'profile:azure');
  writeFileSync(file, JSON.stringify({ 'dev-review-pr': { usage_cap: 60, codex_usage_cap: 80 } }));
  assert.equal(run({ DEV_REVIEW_PR_USAGE_CAP: '50' }), 'profile:chatgpt');
});

test('both Codex phase roles select the requested model and provider from the current reading', () => {
  for (const [reading, name, role] of [[snapshot(65), 'chatgpt', 'writer'], [snapshot(75), 'azure', 'writer'],
    [snapshot(70), 'azure', 'writer'], [snapshot(65, 70), 'azure', 'writer'], [snapshot(75), 'azure', 'reviewer']]) {
    const run = profilePhase(profileFixture(), { reading, role });
    assert.equal(run.code, 0, run.stderr + run.recordText);
    assert.deepEqual(run.record.requested.profile, ['chatgpt', 'azure']);
    assert.equal(run.record.route, 'profile:' + name);
    assert.equal(run.record.codex_usage.windows.length, 2);
    assert.ok(Date.parse(run.record.codex_usage.at));
    assert.ok(hasPair(run.exec.argv, '-c', 'model="' + (name === 'chatgpt' ? 'plan-model' : 'deployment-model') + '"'));
    if (name === 'azure') {
      assert.ok(hasPair(run.exec.argv, '-c', 'model_provider="custom"'));
      assert.ok(run.exec.argv.some(arg => arg.startsWith('model_providers.custom=') && arg.includes('EXAMPLE_KEY')));
    }
  }
});

test('a failed phase cools only the limited route and the next attempt reselects', () => {
  const f = profileFixture();
  const fail = message => ({ STUB_EVENTS: JSON.stringify([{ type: 'turn.failed', error: { message } }]), STUB_EXIT: '1' });
  const first = profilePhase(f, { reading: snapshot(65), env: { ...fail("You've hit your usage limit"), STUB_NEXT: snapshot(100) } });
  assert.equal(first.code, 1, first.stderr);
  assert.equal(first.record.status, 'failed');
  assert.deepEqual(first.record.rate_limit, { profile: 'chatgpt', until: new Date(reset * 1000).toISOString() });
  assert.equal(profilePhase(f, { reading: snapshot(65), attempt: '2' }).record.route, 'profile:azure');
  const retry = profilePhase(f, { reading: snapshot(75), role: 'reviewer', attempt: '1', env: fail('HTTP 429') });
  assert.equal(retry.record.route, 'profile:azure');
  assert.equal(retry.record.rate_limit.profile, 'azure');
  assert.ok(Math.abs(Date.parse(retry.record.rate_limit.until) - Date.parse(retry.record.ended_at) - 3600000) < 2000);
  writeFileSync(join(f.root, 'stub.log'), '');
  const wait = profilePhase(f, { reading: snapshot(75), attempt: '3' });
  assert.equal(wait.record.status, 'refused');
  assert.match(wait.record.blockers.join(' '), /codex-usage:.*chatgpt, azure.*70%/);
  assert.ok(wait.record.blockers.join(' ').includes(retry.record.rate_limit.until));
  assert.deepEqual(wait.log.filter(x => x.argv[0] !== 'app-server'), []);
  const other = profilePhase(profileFixture(), { reading: snapshot(65), env: fail('ordinary failure') });
  assert.equal(other.record.rate_limit, undefined);
});

test('failed readings prefer a free subscription, and fixed and metered-only phases skip the reader', () => {
  for (const reading of ['exit', 'timeout', '{}']) {
    const f = profileFixture();
    const go = () => profilePhase(f, { reading, flags: { timeout: '2' } });
    const first = go();
    assert.equal(first.record.route, 'profile:chatgpt');
    assert.equal(first.record.codex_usage.reason, 'no-reading');
    assert.ok(first.record.codex_usage.error);
    writeFileSync(join(f.root, 'codex-cooling.json'), JSON.stringify({ chatgpt: reset * 1000 }));
    assert.equal(go().record.route, 'profile:azure');
  }
  for (const role of ['writer', 'reviewer']) {
    const run = profilePhase(profileFixture(), { reading: snapshot(100), profile: 'chatgpt', role });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.record.codex_usage, undefined);
    assert.equal(run.record.rate_limit, undefined);
    assert.ok(!run.log.some(x => x.argv[0] === 'app-server'));
  }
  const f = profileFixture();
  for (const name of ['azure', 'azure2']) {
    const run = profilePhase(f, { profile: 'azure,azure2' });
    assert.equal(run.record.route, 'profile:' + name);
    assert.ok(!run.log.some(x => x.argv[0] === 'app-server'));
    writeFileSync(join(f.root, 'codex-cooling.json'), JSON.stringify({ azure: reset * 1000 }));
  }
  const wait = profilePhase(profileFixture(), { reading: snapshot(75), profile: '["chatgpt"]' });
  assert.equal(wait.record.status, 'refused');
  assert.ok(wait.record.blockers.join(' ').includes(new Date(reset * 1000).toISOString()));
  assert.ok(wait.log.every(x => x.argv[0] === 'app-server'));
});

// ---- #208: the background route, its token budget and the packet record. ----

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const claudeCalls = (run) => run.log.filter((entry) => entry.cli === 'claude');
const bgCalls = (run) => run.log.filter((entry) => entry.argv[0] === '--bg');
const listCalls = (run) => run.log.filter((entry) => entry.argv[0] === 'agents');
const stopCalls = (run) => run.log.filter((entry) => entry.argv[0] === 'stop').map((entry) => entry.argv);
const SESSION = '00000000-0000-4000-8000-00000000b001';
const TRANSCRIPT_USAGE = { input: 1350, cached_input: 50, cache_write: 100, output: 300, cost_usd: null, source: 'claude:transcript' };
// How long after the deadline that the record implies the fake received `claude stop`, by the fake's own clock and unrounded.
const stopLag = (run, seconds) => run.log.find((entry) => entry.argv[0] === 'stop').at - (Date.parse(run.record.started_at) + seconds * 1000);
// The phase's scratch directory lies in the fixture, so a kept one is removed with it.
const background = (f, flags = {}, env = {}) => { mkdirSync(join(f.root, 'tmp'), { recursive: true });
  return launch(f, { provider: 'claude', flags: { route: 'background', ...flags }, env: { TMPDIR: join(f.root, 'tmp'), ...env } }); };
const sessionCwd = (f) => JSON.parse(readFileSync(join(f.root, 'stub.log.bg'), 'utf8')).cwd;

test('#208 AC-1 a 300 KB background packet travels in the appended file, and every argument stays under 131,072 bytes', () => {
  const f = fixture();
  const evidence = join(f.root, 'evidence');
  mkdirSync(evidence);
  const parts = [[join(f.root, 'brief.md'), 'MARKER-BRIEF-1'], [join(evidence, 'a-ci.txt'), 'MARKER-CI-2'], [join(evidence, 'b-diff.txt'), 'MARKER-DIFF-3']];
  for (const [path, marker] of parts) writeFileSync(path, `${marker}\n${'x'.repeat(102400 - marker.length - 1)}`);
  const run = background(f, { prompt: parts[0][0], evidence, 'token-budget': '200000' });
  assert.deepEqual([run.code, run.record.status, run.record.token_budget.bytes], [0, 'completed', 307200], run.stderr + run.recordText);
  assert.equal(bgCalls(run).length, 1);
  const { argv } = bgCalls(run)[0];
  for (const arg of argv) {
    assert.ok(Buffer.byteLength(arg) < 131072, `${Buffer.byteLength(arg)} bytes`);
    for (const [, marker] of parts) assert.ok(!arg.includes(marker), marker);
  }
  // Case 2: the appended file is exactly the brief, each evidence file in name order under its header, then the quotation rule the
  // foreground route appends to stdin; the only prompt argument is the fixed first message.
  const foreground = fixture();
  const received = join(foreground.root, 'received.md');
  assert.equal(launch(foreground, { provider: 'claude', env: { STUB_PROMPT: received } }).code, 0);
  const rule = readFileSync(received, 'utf8').slice(readFileSync(join(foreground.root, 'prompt.md'), 'utf8').length);
  const [brief, ...files] = parts.map(([path]) => readFileSync(path, 'utf8'));
  const expected = brief + files.map((text, n) => `\n\n## Evidence file: ${basename(parts[n + 1][0])}\n\n${text}`).join('') + rule;
  assert.ok(readFileSync(join(f.root, 'stub.log.appended'), 'utf8') === expected, 'the appended file differs from the ordered packet');
  assert.equal(argv.at(-1), FIRST_MESSAGE);
  const other = fixture();
  writeFileSync(join(other.root, 'brief.md'), 'A different brief.\n');
  const second = background(other, { prompt: join(other.root, 'brief.md') });
  assert.equal(second.code, 0, second.recordText);
  assert.equal(bgCalls(second)[0].argv.at(-1), argv.at(-1));
  // AC-3 case 2: three packet entries, the brief first.
  assert.deepEqual(run.record.packet, parts.map(([path]) => ({ path, bytes: 102400, sha256: sha256(path) })));
});

// The round-3 bundle's observed part sizes in bytes (D5): synthetic filler, staged as agents.md's staging rules say.
const ROUND3 = { 'ci-log.txt': 51000, 'issue-body.md': 20000, 'task-comment.md': 24000, 'pr-diff.patch': 18000, 'review-history.md': 22500,
  'latest-review.md': 24500, 'other-evidence.md': 78384 };
function round3(f, staged) {
  const brief = join(f.root, 'brief.md');
  const evidence = join(f.root, 'evidence');
  mkdirSync(evidence);
  writeFileSync(brief, 'b'.repeat(15727));
  for (const [name, size] of Object.entries(ROUND3)) {
    if (staged && ['issue-body.md', 'review-history.md'].includes(name)) continue;
    if (staged && name === 'ci-log.txt') {
      const link = '\nFull log: https://example.com/example-org/example-repo/actions/runs/1\n';
      writeFileSync(join(evidence, 'ci-excerpt.txt'), 'c'.repeat(8000 - link.length) + link);
    } else writeFileSync(join(evidence, name), 'e'.repeat(size));
  }
  return { prompt: brief, evidence };
}

test('#208 AC-2 AC-3 an over-budget packet launches nothing and lists each file; the staged round-3 packet fits the default budget', () => {
  // Case 1, and AC-3 case 3: the unstaged bundle is refused before any claude call and still records every packet file.
  const f = fixture();
  const packet = round3(f, false);
  const run = background(f, packet);
  assert.deepEqual([run.code, run.record.status, claudeCalls(run)], [1, 'refused', []], run.stderr + run.recordText);
  const files = [packet.prompt, ...readdirSync(packet.evidence).sort().map((name) => join(packet.evidence, name))];
  assert.deepEqual(run.record.packet, files.map((path) => ({ path, bytes: statSync(path).size, sha256: sha256(path) })));
  assert.deepEqual(run.record.token_budget, { bytes: 254111, estimate: 127056, budget: 100000 });
  const lines = run.stderr.split('\n');
  const positions = files.map((path) => lines.findIndex((line) => line.includes(path) && line.includes(`${statSync(path).size} bytes`)));
  assert.ok(positions.every((index, n) => index > 0 && (n === 0 || index > positions[n - 1])), run.stderr);
  assert.ok(lines.findIndex((line) => /\b127056\b/.test(line) && /\b100000\b/.test(line)) > positions.at(-1), run.stderr);
  assert.ok(!existsSync(join(f.root, 'report.md')));

  // Case 2: the staged bundle, 168,611 bytes estimated at 84,306 tokens, launches under the default budget.
  const staged = fixture();
  const fits = background(staged, round3(staged, true));
  assert.deepEqual([fits.code, fits.record.token_budget, bgCalls(fits).length], [0, { bytes: 168611, estimate: 84306, budget: 100000 }, 1],
    fits.stderr + fits.recordText);

  // Case 3: a configured budget one token below the estimate refuses, and one equal to it launches.
  for (const [budget, code, calls] of [['84305', 1, 0], ['84306', 0, 1]]) {
    const g = fixture();
    const result = background(g, { ...round3(g, true), 'token-budget': budget });
    assert.deepEqual([result.code, bgCalls(result).length, claudeCalls(result).length > 0], [code, calls, calls > 0], budget + result.stderr + result.recordText);
  }
});

test('#208 AC-2 the estimate counts UTF-8 bytes, not characters', () => {
  // 'é€😀' is 9 bytes in UTF-8 but 4 UTF-16 units: three of them are 27 bytes, an estimate of 14 tokens.
  for (const [budget, code, calls] of [['13', 1, 0], ['14', 0, 1]]) {
    const f = fixture();
    const brief = join(f.root, 'brief.md');
    writeFileSync(brief, 'é€😀'.repeat(3));
    const run = background(f, { prompt: brief, 'token-budget': budget });
    assert.deepEqual([run.code, bgCalls(run).length, run.record.packet[0].bytes, run.record.token_budget], [code, calls, 27, { bytes: 27, estimate: 14, budget: Number(budget) }],
      budget + run.stderr + run.recordText);
  }
});

test('#208 AC-3 each foreground Claude and Codex phase records its --prompt file in packet', () => {
  for (const provider of ['claude', 'codex']) {
    const f = fixture();
    const prompt = join(f.root, 'prompt.md');
    const run = launch(f, { provider });
    assert.equal(run.code, 0, run.recordText);
    assert.deepEqual(run.record.packet, [{ path: prompt, bytes: statSync(prompt).size, sha256: sha256(prompt) }]);
    assert.match(run.record.packet[0].sha256, /^[0-9a-f]{64}$/);
  }
});

test('#208 AC-3 a foreground phase receives the brief its record hashes, though the file changes during preflight', () => {
  for (const provider of ['claude', 'codex']) {
    const f = fixture();
    const prompt = join(f.root, 'prompt.md');
    const original = readFileSync(prompt, 'utf8');
    const received = join(f.root, 'received.md');
    const run = launch(f, { provider, env: { STUB_PROMPT: received, STUB_REWRITE: prompt } });
    assert.equal(run.code, 0, run.recordText);
    assert.equal(readFileSync(prompt, 'utf8'), 'Revised prompt\n', 'the fake rewrote the brief at the version probe');
    const stdin = readFileSync(received, 'utf8');
    assert.ok(stdin.startsWith(`${original}\n\n`) && !stdin.includes('Revised prompt'), `${provider}: ${stdin.slice(0, 60)}`);
    assert.equal(run.record.packet[0].sha256, createHash('sha256').update(original).digest('hex'));
  }
});

test('#208 AC-5 a finished background session writes the report and a completed record from its transcript', () => {
  for (const state of ['done', 'blocked']) {
    const f = fixture();
    const run = background(f, {}, { STUB_BG_STATE: state, STUB_BG_REPLY: JSON.stringify('```markdown\n## Review\n\nNo findings.\n```\n') });
    assert.deepEqual([run.code, run.record.status, run.report], [0, 'completed', '## Review\n\nNo findings.\n'], run.stderr + run.recordText);
    assert.equal(run.record.observed.session, SESSION);
    assert.equal(run.record.observed.model, 'configured-claude');
    assert.deepEqual(run.record.usage, TRANSCRIPT_USAGE);
    assert.deepEqual(run.record.background, { name: 'run-1-r1-review-1', id: 'b9a8c7d6', session: SESSION, state });
    // An answered session that stays listed as active is stopped; a done one is left alone.
    assert.deepEqual(stopCalls(run), state === 'done' ? [] : [['stop', 'b9a8c7d6']]);
    assert.match(run.output, /"type":"assistant"/);
    // The reviewer post-phase check ran, and the scratch directory, appended file included, is gone.
    assert.deepEqual([run.record.head_after, run.record.dirty_after], [f.head, false]);
    assert.ok(!existsSync(sessionCwd(f)));
  }
});

test('#208 AC-5 a listing larger than 4 MiB still finds the finished session', () => {
  const run = background(fixture(), {}, { STUB_BG_LISTING: 'large' });
  assert.deepEqual([run.code, run.record.status, run.report], [0, 'completed', 'OK'], run.stderr + run.recordText);
});

test('#208 AC-5 a transcript message without all four token counts leaves usage malformed, not zero', () => {
  const lines = [{ type: 'user', message: { role: 'user', content: 'Review.' } },
    { type: 'assistant', message: { id: 'm1', model: 'configured-claude', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 20, output_tokens: 5 } } }];
  const run = background(fixture(), {}, { STUB_BG_TRANSCRIPT: JSON.stringify(lines) });
  assert.deepEqual([run.code, run.record.status, run.report, run.record.usage, run.record.usage_reason], [0, 'completed', 'OK', null, 'malformed'], run.recordText);
});

test('#208 AC-5 a session is stopped neither while it works nor while it is listed without an answer, before the deadline', () => {
  // Listed working, then blocked with no answer yet, then done with one: three listings 5 s apart, no stop, a completed record.
  const run = background(fixture(), {}, { STUB_BG_STATE: 'working,blocked,done' });
  assert.deepEqual([run.code, run.record.status, run.report, stopCalls(run), listCalls(run).length], [0, 'completed', 'OK', [], 3], run.stderr + run.recordText);
});

test('#208 AC-5 a background session still working, or listed without an answer, at the timeout is stopped and records a timeout', () => {
  for (const env of [{ STUB_BG_STATE: 'working' }, { STUB_BG_STATE: 'blocked', STUB_BG_REPLY: 'null' }, { STUB_BG_STATE: 'working,done' }]) {
    const f = fixture();
    const run = background(f, { timeout: '2' }, env);
    // The deadline wins: no listing after it counts, though the next one would show the session done.
    assert.deepEqual([run.code, run.record.status, stopCalls(run), listCalls(run).length], [1, 'timeout', [['stop', 'b9a8c7d6']], 1], run.stderr + run.recordText);
    assert.match(run.record.transport_failure, /^timeout after \d+s$/);
    assert.ok(!existsSync(join(f.root, 'report.md')));
    // No call ran out of time and none started after the deadline; the fake received the stop at the deadline, not before it.
    assert.equal(run.record.timeouts, undefined, run.recordText);
    const lag = stopLag(run, 2);
    assert.ok(lag >= 0 && lag < 1000, `the stop came ${lag} ms after the deadline`);
    // The record keeps the last listing's session and state. The transcript is read again after the stop for its usage, so the
    // working session's counts are kept and only a session that wrote none is not-reported.
    assert.deepEqual(run.record.background, { name: 'run-1-r1-review-1', id: 'b9a8c7d6', session: SESSION, state: env.STUB_BG_STATE.split(',')[0] });
    const counted = env.STUB_BG_STATE === 'working';
    assert.deepEqual([run.record.usage, run.record.usage_reason, run.record.elapsed_seconds >= 2],
      [counted ? TRANSCRIPT_USAGE : null, counted ? undefined : 'not-reported', true], run.recordText);
  }
  // A failing listing leaves its diagnostic in the record.
  const failing = background(fixture(), { timeout: '2' }, { STUB_BG_LISTING: 'fail' });
  assert.deepEqual([failing.record.status, failing.record.background.listing_error], ['timeout', 'Error: synthetic listing failure'], failing.recordText);
});

test('#208 AC-5 the deadline counts from the start of the phase, so a slow preflight launches nothing and records a timeout', () => {
  // Two Git probes of 1.2 s each would use up a 2 s timeout: the second gets only the time left and is killed at the deadline. The
  // version probe, which would fail here, never starts, so the phase records a timeout, never a refusal.
  const run = background(fixture({ gitDelay: 1200 }), { timeout: '2' }, { STUB_VERSION_FAIL: '1' });
  assert.deepEqual([run.code, run.record.status, claudeCalls(run)], [1, 'timeout', []], run.stderr + run.recordText);
  assert.match(run.record.transport_failure, /^git status timed out after \ds$/);
  assert.ok(Date.parse(run.record.ended_at) - Date.parse(run.record.started_at) < 2500, run.recordText);
});

test('#208 AC-5 a failed launch, a missing receipt or a session without a final answer fails with its cause and no report', () => {
  for (const [env, cause] of [[{ STUB_BG_EXIT: '1' }, /^claude --bg: Error: synthetic launch failure$/], [{ STUB_BG_RECEIPT: 'started' }, /^claude --bg: started$/],
    [{ STUB_BG_REPLY: 'null' }, /^report: the session ended \(done\) without a final answer$/],
    [{ STUB_BG_PROJECTS: 'none' }, new RegExp(`^transcript: no transcript of session ${SESSION} under .*/projects$`)]]) {
    const f = fixture();
    const run = background(f, {}, env);
    assert.deepEqual([run.code, run.record.status], [1, 'failed'], run.stderr + run.recordText);
    assert.match(run.record.transport_failure, cause);
    assert.ok(!existsSync(join(f.root, 'report.md')));
  }
});

test('#208 AC-5 the report is the non-empty answer of the final turn; any other transcript fails with no report', () => {
  const user = (content) => ({ type: 'user', message: { role: 'user', content } });
  const reply = (id, text) => ({ type: 'assistant', message: { id, model: 'configured-claude', content: [{ type: 'text', text }] } });
  for (const [state, lines] of [
    ['stopped', [user('Review.'), reply('m1', 'Earlier update'), user([{ type: 'text', text: '[Request interrupted by user]' }])]],
    ['done', [user('Review.'), reply('m1', '')]],
    ['stopped', [user('Review.'), reply('m1', ' \n\t')]],
    ['done', [user('Review.'), reply('m1', '```markdown\n\n```\n')]],
  ]) {
    const f = fixture();
    const run = background(f, {}, { STUB_BG_STATE: state, STUB_BG_TRANSCRIPT: JSON.stringify(lines) });
    assert.deepEqual([run.code, run.record.status, run.record.transport_failure], [1, 'failed', `report: the session ended (${state}) without a final answer`],
      run.stderr + run.recordText);
    assert.ok(!existsSync(join(f.root, 'report.md')));
  }
  // The final turn's split text blocks join into the report; an earlier turn's answer does not count.
  const lines = [user('Review.'), reply('m1', 'Earlier update'), user('Continue.'), reply('m2', 'Final '), reply('m2', 'answer')];
  const run = background(fixture(), {}, { STUB_BG_TRANSCRIPT: JSON.stringify(lines) });
  assert.deepEqual([run.code, run.report], [0, 'Final answer'], run.recordText);
});

test('#208 AC-5 an unreadable projects directory fails the ended session with its cause and removes its scratch', () => {
  const f = fixture();
  const run = background(f, {}, { STUB_BG_PROJECTS: 'file' });
  assert.deepEqual([run.code, run.record.status], [1, 'failed'], run.stderr + run.recordText);
  assert.equal(run.record.transport_failure, `transcript: the transcript of session ${SESSION} cannot be read (ENOTDIR)`);
  assert.ok(!existsSync(sessionCwd(f)));
});

test('#208 AC-5 a session the helper cannot show to have stopped keeps its scratch, and the record says how to stop it', () => {
  for (const [env, status, id] of [[{ STUB_BG_STATE: 'working', STUB_STOP_EXIT: '7' }, 'timeout', 'b9a8c7d6'],
    [{ STUB_BG_STATE: 'blocked', STUB_STOP_EXIT: '7' }, 'blocked', 'b9a8c7d6'], [{ STUB_BG_RECEIPT: 'started' }, 'failed', 'no receipt']]) {
    const f = fixture();
    const run = background(f, { timeout: '2' }, env);
    assert.deepEqual([run.code, run.record.status], [1, status], run.stderr + run.recordText);
    const [blocker, ...more] = run.record.blockers.filter((line) => line.startsWith('background: '));
    const kept = blocker?.match(/^background: session run-1-r1-review-1 \((.+)\) may still be running; stop it, then remove (.+)$/);
    assert.ok(kept && kept[1] === id && !more.length, run.recordText);
    assert.ok(existsSync(join(kept[2], 'packet.md')), 'the appended file stays for the session');
  }
});

test('#208 AC-5 a background launch whose output rejects the requested effort blocks', () => {
  const run = background(fixture(), { effort: 'xhigh' }, { STUB_BG_ECHO: 'Unknown --effort value: xhigh' });
  assert.deepEqual([run.code, run.record.status, run.record.observed.effort], [1, 'blocked', 'rejected'], run.recordText);
  assert.ok(run.record.blockers.includes('effort mismatch: requested xhigh, observed rejected'), run.recordText);
});

test('#208 AC-5 a worktree changed during a background review blocks it as a read-only violation', () => {
  const f = fixture();
  const run = background(f, {}, { STUB_BG_TOUCH: join(f.repo, 'file.txt') });
  assert.deepEqual([run.code, run.record.status, run.record.head_after, run.record.dirty_after], [1, 'blocked', f.head, true], run.recordText);
  assert.deepEqual(run.record.blockers, ['read-only violation: the reviewer changed the worktree']);
});

test('#208 a known secret with a quote and a backslash is redacted from every artifact, also where JSON escapes it', () => {
  // Synthetic, never a real credential: the report quotes it inside JSON, so the transcript escapes it twice.
  const secret = 'SYNTH"pa\\ss-208';
  const once = JSON.stringify(secret).slice(1, -1);
  const forms = [secret, once, JSON.stringify(once).slice(1, -1)];
  const quoted = `{"password":${JSON.stringify(secret)}} ${secret}`;
  const env = { SYNTHETIC_PASSWORD: secret, STUB_BG_REPLY: JSON.stringify(`Diagnostic: ${quoted}`), STUB_BG_ECHO: quoted };
  const run = background(fixture(), {}, env);
  const failed = background(fixture(), {}, { ...env, STUB_BG_EXIT: '1' });
  assert.deepEqual([run.code, failed.record.status], [0, 'failed'], run.recordText + failed.recordText);
  assert.match(run.report, /^Diagnostic: \{"password":"<redacted>"\} <redacted>$/);
  assert.match(failed.record.transport_failure, /^claude --bg: \{"password":"<redacted>"\} <redacted>$/);
  // A blocker that quotes the session's model carries the secret into the blockers printed on stdout.
  const mismatch = background(fixture(), { model: 'requested-model' }, { ...env, STUB_MODEL: `model-${secret}` });
  assert.deepEqual([mismatch.record.status, JSON.parse(JSON.parse(mismatch.stdout.trim().split('\n').at(-1)).blockers)],
    ['blocked', ['model mismatch: requested requested-model, observed model-<redacted>']], mismatch.stdout + mismatch.recordText);
  for (const [name, text] of Object.entries({ report: run.report, output: run.output, meta: run.meta, record: run.recordText, stdout: run.stdout,
    failedMeta: failed.meta, failedRecord: failed.recordText, failedStdout: failed.stdout, mismatchRecord: mismatch.recordText, mismatchStdout: mismatch.stdout })) {
    for (const form of forms) assert.ok(!text.includes(form), `${name} holds ${form}`);
  }
});

test('#208 a TMPDIR inside the worktree refuses the background phase before the packet is written', () => {
  const f = fixture();
  const tmp = join(f.repo, 'tmp');
  mkdirSync(tmp);
  const run = background(f, {}, { TMPDIR: tmp });
  assert.deepEqual([run.code, run.record.status, claudeCalls(run).map(({ argv }) => argv[0])], [1, 'refused', ['--version']], run.stderr + run.recordText);
  assert.equal(run.record.blockers[0], `scratch: the scratch directory lies inside the worktree ${realpathSync(f.repo)}; set TMPDIR outside it`);
  assert.deepEqual(readdirSync(tmp), []);
});

test('#208 AC-6 a background reviewer is a named session with no tools, hooks or MCP server and user settings only', () => {
  for (const phase of ['review', 'closing-review', 'final-review']) {
    const f = fixture();
    const run = launch(f, { provider: 'claude', phase, flags: { route: 'background' } });
    assert.equal(run.code, 0, run.recordText);
    const { argv } = bgCalls(run)[0];
    const name = argv[argv.indexOf('--name') + 1];
    assert.equal(name, `run-1-r1-${phase}-1`);
    assert.ok(hasPair(argv, '--remote-control', name));
    assert.ok(hasPair(argv, '--tools', ''));
    assert.ok(hasPair(argv, '--setting-sources', 'user'));
    assert.equal(JSON.parse(argv[argv.indexOf('--settings') + 1]).disableAllHooks, true);
    assert.ok(argv.includes('--strict-mcp-config') && hasPair(argv, '--mcp-config', '{"mcpServers":{}}'));
    // The session runs outside the PR worktree, so none of its files load.
    const cwd = sessionCwd(f);
    assert.ok(!cwd.startsWith(realpathSync(f.repo)) && !cwd.startsWith(f.repo), cwd);
  }
});

test('#208 AC-6 the background route refuses a writer phase or a Codex reviewer before any CLI call', () => {
  for (const options of [{ provider: 'claude', role: 'writer', phase: 'writer' }, { provider: 'claude', role: 'writer', phase: 'closing-writer' },
    { provider: 'codex', role: 'reviewer' }]) {
    const run = launch(fixture(), { ...options, flags: { route: 'background' } });
    assert.equal(run.code, 2, run.stderr);
    assert.match(run.stderr, /--route background runs only a claude reviewer phase/);
    assert.deepEqual(run.log, []);
  }
  const run = launch(fixture(), { provider: 'claude', flags: { 'token-budget': '5' } });
  assert.deepEqual([run.code, run.log], [2, []], run.stderr);
});

test('#208 AC-5 a listing in flight at the deadline is killed there, though it ignores SIGTERM, and the stop follows at once', () => {
  const run = background(fixture(), { timeout: '2' }, { STUB_BG_STATE: 'working', STUB_HANG: 'agents', STUB_IGNORE_TERM: '1' });
  assert.deepEqual([run.code, run.record.status, stopCalls(run), listCalls(run).length], [1, 'timeout', [['stop', 'b9a8c7d6']], 1], run.stderr + run.recordText);
  const lag = stopLag(run, 2);
  assert.ok(lag >= 0 && lag < 1000, `the stop came ${lag} ms after the deadline`);
  // The killed listing does not count: it leaves no listing error, and its timeout is listed.
  assert.deepEqual([run.record.background, run.record.timeouts.length], [{ name: 'run-1-r1-review-1', id: 'b9a8c7d6' }, 1], run.recordText);
  assert.match(run.record.timeouts[0], /^claude agents timed out after \ds$/);
});

test('#208 AC-5 a launch that printed its receipt and then runs into the deadline is stopped and records a timeout', () => {
  const f = fixture();
  const run = background(f, { timeout: '2' }, { STUB_BG_EXIT: 'hang', STUB_IGNORE_TERM: '1' });
  assert.deepEqual([run.code, run.record.status, run.record.background, stopCalls(run), listCalls(run), run.record.blockers],
    [1, 'timeout', { name: 'run-1-r1-review-1', id: 'b9a8c7d6' }, [['stop', 'b9a8c7d6']], [], []], run.recordText);
  assert.match(run.record.transport_failure, /^timeout after \d+s$/);
  assert.ok(stopLag(run, 2) >= 0, 'the launch was killed at the deadline, not before it');
  assert.ok(!existsSync(sessionCwd(f)), 'a confirmed stop releases the scratch directory');
});

test('#208 AC-5 a launch cut off at the deadline without a receipt records a timeout, keeps its scratch and still runs the post-phase checks', () => {
  const run = background(fixture(), { timeout: '2' }, { STUB_HANG: '--bg', STUB_IGNORE_TERM: '1' });
  assert.deepEqual([run.code, run.record.status, run.record.background, stopCalls(run), run.record.timeouts.length, run.record.head_after === run.record.head_before, run.record.dirty_after],
    [1, 'timeout', { name: 'run-1-r1-review-1', id: null }, [], 1, true, false], run.recordText);
  assert.match(run.record.timeouts[0], /^claude --bg timed out after \ds$/);
  assert.ok(run.record.blockers.some((line) => line.startsWith('background: session run-1-r1-review-1 (no receipt) may still be running')), run.recordText);
});

test('#208 AC-5 a launch that printed a receipt and then failed still owns its session: it is stopped, and kept when the stop fails', () => {
  for (const [env, kept] of [[{ STUB_BG_EXIT: '1' }, false], [{ STUB_BG_EXIT: '1', STUB_STOP_EXIT: '7' }, true]]) {
    const f = fixture();
    const run = background(f, {}, env);
    assert.deepEqual([run.code, run.record.status, run.record.transport_failure, run.record.background.id, stopCalls(run)],
      [1, 'failed', 'claude --bg: Error: synthetic launch failure', 'b9a8c7d6', [['stop', 'b9a8c7d6']]], run.recordText);
    const blockers = run.record.blockers.filter((line) => line.startsWith('background: session run-1-r1-review-1 (b9a8c7d6) may still be running'));
    assert.deepEqual([blockers.length, existsSync(join(sessionCwd(f), 'packet.md'))], [kept ? 1 : 0, kept], run.recordText);
  }
});

test('#208 AC-5 a launch that exits non-zero without a receipt started no session: nothing is stopped and its scratch is removed', () => {
  const f = fixture();
  const run = background(f, {}, { STUB_BG_REFUSE: '1' });
  assert.deepEqual([run.code, run.record.status, run.record.transport_failure, run.record.background.id, stopCalls(run), run.record.blockers, readdirSync(join(f.root, 'tmp'))],
    [1, 'failed', 'claude --bg: Error: synthetic refusal', null, [], [], []], run.recordText);
});

test('#208 AC-5 an answered session that gets a follow-up while it is stopped reports the final turn after the stop', () => {
  const user = { type: 'user', message: { role: 'user', content: 'One more thing.' } };
  const updated = { type: 'assistant', message: { id: 'msg-2', model: 'configured-claude', content: [{ type: 'text', text: 'Updated answer' }],
    usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } };
  const env = { STUB_BG_STATE: 'blocked', STUB_BG_REPLY: JSON.stringify('Earlier answer') };
  // A follow-up without an answer leaves the final turn unanswered: the phase fails and writes no report.
  const f = fixture();
  const unanswered = background(f, {}, { ...env, STUB_STOP_APPEND: JSON.stringify([user]) });
  assert.deepEqual([unanswered.code, unanswered.record.status, unanswered.record.transport_failure, stopCalls(unanswered)],
    [1, 'failed', 'report: the session ended (blocked) without a final answer', [['stop', 'b9a8c7d6']]], unanswered.recordText);
  assert.ok(!existsSync(join(f.root, 'report.md')));
  // A follow-up and its answer: the updated answer is the report, and the usage counts it.
  const answered = background(fixture(), {}, { ...env, STUB_STOP_APPEND: JSON.stringify([user, updated]) });
  assert.deepEqual([answered.code, answered.record.status, answered.report, answered.record.usage.output], [0, 'completed', 'Updated answer', 305], answered.recordText);
});

// A git that hangs on `status` once the fake session exists, so only the post-phase check runs out of time.
const lateGit = (log) => `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('status') && require('node:fs').existsSync('${log}.bg')) setTimeout(() => {}, 30000);
else process.exit(require('node:child_process').spawnSync('${GIT}', args, { stdio: 'inherit' }).status ?? 1);
`;

test('#208 AC-5 a post-phase check that times out adds its timeout to a failed record without replacing the failure', () => {
  for (const [env, status, cause] of [[{ STUB_BG_PROJECTS: 'file' }, 'failed', `transcript: the transcript of session ${SESSION} cannot be read (ENOTDIR)`],
    [{ STUB_BG_REPLY: 'null' }, 'failed', 'report: the session ended (done) without a final answer'], [{}, 'timeout', null]]) {
    const f = fixture();
    writeFileSync(join(f.bin, 'git'), lateGit(join(f.root, 'stub.log')));
    chmodSync(join(f.bin, 'git'), 0o755);
    const run = background(f, { timeout: '2' }, env);
    assert.deepEqual([run.code, run.record.status, run.record.timeouts.length, run.record.dirty_after], [1, status, 1, true], run.recordText);
    assert.match(run.record.timeouts[0], /^git status timed out after \ds$/);
    // A failed record keeps its own cause; any other outcome becomes the timeout, whose cause is the expired check.
    assert.equal(run.record.transport_failure, cause ?? run.record.timeouts[0]);
  }
});

test('#208 AC-5 after the deadline the stop and the post-phase checks share one more probe limit, and no call starts after it', () => {
  // A stop that hangs and ignores SIGTERM uses up that limit: it is killed, and the Git checks after it never start.
  const run = background(fixture(), { timeout: '2' }, { STUB_BG_STATE: 'working', STUB_HANG: 'stop', STUB_IGNORE_TERM: '1' });
  assert.deepEqual([run.code, run.record.status, stopCalls(run).length], [1, 'timeout', 1], run.recordText);
  assert.ok(Date.parse(run.record.ended_at) - Date.parse(run.record.started_at) < 4000 + 1000, run.recordText);
  assert.match(run.record.timeouts[0], /^claude stop timed out after \ds$/);
  assert.deepEqual(run.record.timeouts.slice(1), ['git rev-parse did not start: the deadline had passed', 'git status did not start: the deadline had passed']);
  assert.ok(run.record.blockers.some((line) => line.startsWith('background: session run-1-r1-review-1 (b9a8c7d6) may still be running')), run.recordText);
});

test('#208 AC-5 usage counts each billable message once, and a message that reports no usage at all makes it malformed', () => {
  const user = { type: 'user', message: { role: 'user', content: 'Review.' } };
  const usage = { input_tokens: 20, output_tokens: 5, cache_creation_input_tokens: 1, cache_read_input_tokens: 1 };
  const reply = (id, text, extra = {}) => ({ type: 'assistant', message: { ...(id ? { id } : {}), model: 'configured-claude', content: [{ type: 'text', text }], ...extra } });
  // A later message without any usage, with or without an id, would otherwise be missing from the total.
  for (const ids of [['m1', 'm2'], [null, null]]) {
    const missing = background(fixture(), {}, { STUB_BG_TRANSCRIPT: JSON.stringify([user, reply(ids[0], 'Draft', { usage }), user, reply(ids[1], 'OK')]) });
    assert.deepEqual([missing.code, missing.report, missing.record.usage, missing.record.usage_reason], [0, 'OK', null, 'malformed'], missing.recordText);
  }
  // A block that lacks any one of the four counts leaves the usage malformed.
  for (const key of Object.keys(usage)) {
    const partial = Object.fromEntries(Object.entries(usage).filter(([name]) => name !== key));
    const run = background(fixture(), {}, { STUB_BG_TRANSCRIPT: JSON.stringify([user, reply('m1', 'OK', { usage: partial })]) });
    assert.deepEqual([run.code, run.report, run.record.usage, run.record.usage_reason], [0, 'OK', null, 'malformed'], `${key} ${run.recordText}`);
  }
  // API-error and synthetic lines are not billed, so they need no usage.
  const unbilled = background(fixture(), {}, { STUB_BG_TRANSCRIPT: JSON.stringify([user, { ...reply(null, 'API Error: 500'), isApiErrorMessage: true },
    { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } }, reply('m1', 'OK', { usage })]) });
  assert.deepEqual([unbilled.code, unbilled.report, unbilled.record.usage], [0, 'OK', { input: 22, cached_input: 1, cache_write: 1, output: 5, cost_usd: null, source: 'claude:transcript' }],
    unbilled.recordText);
  // The blocks of one message share its counters: they count once, and the transcript's cost stays.
  const cost = { type: 'cost-state', totalCostUSD: 0.51 };
  const split = background(fixture(), {}, { STUB_BG_TRANSCRIPT: JSON.stringify([user, reply('m1', 'O', { usage }), reply('m1', 'K'), cost]) });
  assert.deepEqual([split.code, split.report, split.record.usage], [0, 'OK', { input: 22, cached_input: 1, cache_write: 1, output: 5, cost_usd: 0.51, source: 'claude:transcript' }],
    split.recordText);
});

test('#208 a known secret is redacted also where Python\'s json.dumps writes it with \\uXXXX, on every route, and the record stays valid', () => {
  // Synthetic, never a real credential: a diagnostic from Python's default json.dumps spells its non-ASCII character \u00e9.
  const secret = 'SYNTHé-pass-208';
  const python = '{"password": "SYNTH\\u00e9-pass-208"}';
  const forms = [secret, 'SYNTH\\u00e9-pass-208', 'SYNTH\\\\u00e9-pass-208'];
  const text = `Diagnostic: ${python}`;
  const runs = { background: background(fixture(), {}, { SYNTHETIC_PASSWORD: secret, STUB_BG_REPLY: JSON.stringify(text), STUB_BG_ECHO: python }),
    claude: launch(fixture(), { provider: 'claude', env: { SYNTHETIC_PASSWORD: secret, STUB_RESULT: JSON.stringify(text) } }),
    codex: launch(fixture(), { env: { SYNTHETIC_PASSWORD: secret, STUB_LAST: text } }) };
  for (const [route, run] of Object.entries(runs)) {
    assert.equal(run.code, 0, route + run.recordText);
    assert.deepEqual(JSON.parse(run.report.slice(run.report.indexOf('{'))), { password: '<redacted>' }, route);
    for (const [name, value] of Object.entries({ report: run.report, output: run.output, meta: run.meta, record: run.recordText, stdout: run.stdout })) {
      for (const form of forms) assert.ok(!value.includes(form), `${route} ${name} holds ${form}`);
    }
  }
  // A secret that a model name begins, followed by a quote, spans the record's JSON delimiters: the record stays valid and keeps the name.
  const prefix = background(fixture(), {}, { SYNTHETIC_PASSWORD: 'configured-claude",' });
  assert.deepEqual([prefix.code, prefix.record.observed.model, prefix.record.observed.reported_model], [0, 'configured-claude', 'configured-claude'], prefix.recordText);
});

test('#208 the containment check compares paths by the platform\'s rules, so a Windows TMPDIR inside the checkout is caught', () => {
  for (const [outer, inner, held] of [['C:\\work\\repo', 'C:\\work\\repo', true], ['C:\\work\\repo', 'C:\\work\\repo\\tmp', true],
    ['C:\\work\\repo', 'c:/Work/Repo/tmp', true], ['C:\\work\\repo', 'C:\\work\\repo\\..tmp', true], ['C:\\work\\repo', 'C:\\work\\repo-other', false],
    ['C:\\work\\repo', 'C:\\work', false], ['C:\\work\\repo', 'D:\\work\\repo\\tmp', false]]) assert.equal(covers(outer, inner, win32), held, `${outer} ${inner}`);
  for (const [outer, inner, held] of [['/w/repo', '/w/repo', true], ['/w/repo', '/w/repo/tmp', true], ['/w/repo', '/w/repo/..tmp', true],
    ['/w/repo', '/w/repo-other', false], ['/w/repo', '/w', false], ['/', '/w', true]]) assert.equal(covers(outer, inner), held, `${outer} ${inner}`);
});

test('#208 a reviewer\'s read-only violation keeps its base place: after the model and report blockers, and not on a failed phase', () => {
  const violation = 'read-only violation: the reviewer changed the worktree';
  const claude = launch(fixture(), { provider: 'claude', env: { STUB_DIRTY: '1', STUB_MODEL: 'other-model' }, flags: { model: 'requested-model' } });
  assert.deepEqual(claude.record.blockers, ['model mismatch: requested requested-model, observed other-model', violation], claude.recordText);
  const codex = launch(fixture(), { env: { STUB_DIRTY: '1', STUB_LAST: 'absent' } });
  assert.deepEqual(codex.record.blockers, ['report: the Codex last-message file is missing, empty or not a regular file', violation], codex.recordText);
  for (const provider of ['claude', 'codex']) {
    const failed = launch(fixture(), { provider, env: { STUB_DIRTY: '1', STUB_FAIL: '1' } });
    assert.deepEqual([failed.record.status, failed.record.dirty_after, failed.record.blockers], ['failed', true, []], failed.recordText);
  }
  // The background route follows the same rule: a session that ended without an answer records the change but no blocker.
  const f = fixture();
  const ended = background(f, {}, { STUB_BG_TOUCH: join(f.repo, 'file.txt'), STUB_BG_REPLY: 'null' });
  assert.deepEqual([ended.record.status, ended.record.dirty_after, ended.record.blockers], ['failed', true, []], ended.recordText);
});

test('#208 a session daemon that the launch leaves in its process group outlives the launch', () => {
  const f = fixture();
  const daemon = join(f.root, 'daemon.pid');
  const run = background(f, {}, { STUB_BG_DAEMON: daemon });
  const pid = Number(readFileSync(daemon, 'utf8'));
  try {
    assert.equal(run.code, 0, run.recordText);
    assert.doesNotThrow(() => process.kill(pid, 0), 'the launch killed the session daemon it started');
  } finally { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
});
