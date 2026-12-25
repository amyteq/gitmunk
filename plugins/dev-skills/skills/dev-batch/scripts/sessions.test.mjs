import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { launch, launchArgs, listAgents, authStatus, blockedUntil, lastMainEntry, transcriptIdentity, transcriptPath, waitForExit } from './sessions.mjs';
import { stubBin, tempDir, withPath } from './test-helpers.mjs';

const base = { name: 'repo-i1a', model: 'opus', effort: 'xhigh', autocompact: '300k', mcp: 'none', scope: 'scope text', prompt: '/dev-refine-issue 1' };
const ORIGINAL_PATH = process.env.PATH;

function setup(script) {
  const dir = tempDir();
  stubBin(dir, 'claude', script);
  const log = join(dir, 'log');
  process.env.STUB_LOG = log;
  process.env.PATH = withPath(dir, ORIGINAL_PATH);
  return { dir, calls: () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

test('launch argv for implement with mcp=none and autocompact=300k', () => {
  assert.deepEqual(launchArgs(base), ['--bg', '--name', 'repo-i1a', '--model', 'opus', '--effort', 'xhigh', '--autocompact', '300k',
    '--permission-mode', 'auto', '--remote-control', 'repo-i1a', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--append-system-prompt', 'scope text', '/dev-refine-issue 1']);
});

test('mcp file and inherit', () => {
  assert.deepEqual(launchArgs({ ...base, mcp: '/x/m.json' }).slice(-6, -3), ['--strict-mcp-config', '--mcp-config', '/x/m.json']);
  assert.ok(!launchArgs({ ...base, mcp: 'inherit' }).includes('--strict-mcp-config'));
});

test('an omitted window adds no --autocompact flag', () => {
  assert.ok(!launchArgs({ ...base, autocompact: null }).includes('--autocompact'));
});

test('a prompt starting with "-" is refused before spawning', () => {
  const { dir } = setup('process.exit(0)');
  assert.throws(() => launchArgs({ ...base, prompt: '--dangerous' }));
  assert.throws(() => launch({ configDir: dir }, { ...base, prompt: '-x' }));
  assert.throws(() => readFileSync(join(dir, 'log')));
});

test('each call runs with CLAUDE_CONFIG_DIR of its account', () => {
  const { calls } = setup('console.log("deadbeef")');
  assert.deepEqual(launch({ configDir: '/cfg/A1' }, base), { id: 'deadbeef' });
  assert.deepEqual(launch({ configDir: '/cfg/A2' }, base), { id: 'deadbeef' });
  assert.deepEqual(calls().map((c) => c.env.CLAUDE_CONFIG_DIR), ['/cfg/A1', '/cfg/A2']);
});

test('launch without an id gives { error }', () => {
  setup('console.log("nope")');
  assert.ok(launch({ configDir: '/c' }, base).error);
});

test('listAgents maps states; non-zero exit gives { error }', () => {
  const states = ['working', 'blocked', 'done', 'stopped', 'failed'];
  const fx = join(tempDir(), 'fx.json');
  writeFileSync(fx, JSON.stringify(states.map((state, i) => ({ id: `0000000${i}`, cwd: '/w', kind: 'background', startedAt: 't', sessionId: `s${i}`, name: `n${i}`, state }))));
  process.env.STUB_FIXTURE = fx;
  setup('console.log(JSON.stringify(fixture()))');
  const agents = listAgents({ configDir: '/c' });
  assert.deepEqual(agents.map((a) => a.state), states);
  assert.deepEqual(Object.keys(agents[0]), ['id', 'sessionId', 'name', 'state', 'cwd', 'startedAt']);
  setup('process.exit(3)');
  assert.ok(listAgents({ configDir: '/c' }).error);
});

test('listAgents preserves the idle status alongside the native working state', () => {
  const entry = { id: '00000001', sessionId: 's1', name: 'er-i41a', state: 'working', cwd: '/w', startedAt: 't' };
  const run = () => ({ code: 0, stdout: JSON.stringify([entry, { ...entry, id: '00000002', status: 'idle' }]) });
  assert.deepEqual(listAgents({ configDir: '/c', run }), [entry, { ...entry, id: '00000002', status: 'idle' }]);
});

test('authStatus keeps only login and provider from the account probe', () => {
  const { dir } = setup('console.log(JSON.stringify({ loggedIn: true, apiProvider: "foundry", email: "x" }))');
  assert.deepEqual(authStatus({ configDir: dir }), { loggedIn: true, apiProvider: 'foundry' });
});

test('#251: waitForExit uses the default probe for a running process and a reaped child', () => {
  assert.equal(waitForExit(process.pid, { timeoutMs: 20 }), false);
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(child.status, 0);
  assert.equal(waitForExit(child.pid), true);
});

test('transcriptPath searches projects/*/<sessionId>.jsonl', () => {
  const cfg = tempDir();
  mkdirSync(join(cfg, 'projects', 'a'), { recursive: true });
  mkdirSync(join(cfg, 'projects', 'b'));
  writeFileSync(join(cfg, 'projects', 'b', 's1.jsonl'), '');
  assert.equal(transcriptPath(cfg, 's1'), join(cfg, 'projects', 'b', 's1.jsonl'));
  assert.equal(transcriptPath(cfg, 'zz'), null);
  assert.equal(transcriptPath(join(cfg, 'none'), 's1'), null);
});

test('#259 AC-2: read the last main-chain entry past bookkeeping and subagents, fail closed on damaged tails', () => {
  const dir = tempDir();
  const project = join(dir, 'projects', 'checkout');
  mkdirSync(project, { recursive: true });
  const path = join(project, 's1.jsonl');
  assert.equal(lastMainEntry(dir, 's1'), null);
  for (const type of ['user', 'assistant']) {
    const main = { type, uuid: 'entry', sessionId: 's1' };
    const records = [{ type: 'assistant', uuid: 'older' }, main, { type: 'user', isSidechain: true },
      { type: 'assistant', agentId: 'worker' }, { type: 'system' }].map(e => JSON.stringify(e)).join('\n');
    for (const tail of ['', '\n', '\n{', '\n{"type":"user","text":"\xff"}']) {
      writeFileSync(path, records + tail, 'latin1');
      const last = lastMainEntry(dir, 's1');
      if (tail.length > 1) assert.equal(last, null);
      else assert.equal(last.uuid, 'entry');
    }
  }
  writeFileSync(path, '{"type":"assistant","isSidechain":true}');
  assert.equal(lastMainEntry(dir, 's1'), null);
});

test('#271 AC-3 a missing or invalid main-chain entry returns null', () => {
  const dir = tempDir();
  const project = join(dir, 'projects', 'checkout');
  mkdirSync(project, { recursive: true });
  assert.equal(lastMainEntry(dir, null), null);
  for (const entry of [{}, { type: 'assistant', sessionId: 'other' }]) {
    writeFileSync(join(project, 's1.jsonl'), JSON.stringify(entry));
    assert.equal(lastMainEntry(dir, 's1'), null);
  }
});

test('a limit returned by a tool keeps its timestamp when a later user message quotes it', () => {
  const dir = tempDir();
  const project = join(dir, 'projects', 'fixture');
  mkdirSync(project, { recursive: true });
  const notice = "You've hit your 5-hour limit · resets 8am (Australia/Melbourne)";
  const entries = [
    { type: 'user', timestamp: '2026-12-09T19:36:00Z', message: { content: [{ type: 'tool_result', content: notice }] } },
    { type: 'user', timestamp: '2026-12-09T21:12:00Z', message: { content: notice } },
  ];
  writeFileSync(join(project, 's1.jsonl'), entries.map(e => JSON.stringify(e)).join('\n'));
  const ctx = { configDir: dir, run: () => ({ code: 0, stdout: notice }) };
  assert.equal(blockedUntil(ctx, { id: '00000001', sessionId: 's1' }, Date.parse('2026-12-09T21:17:00Z')), Date.parse('2026-12-09T21:00:00Z'));
});

test('#202 F038: transcriptIdentity skips an agent-name entry tagged with another session', () => {
  const cfg = tempDir();
  mkdirSync(join(cfg, 'projects', 'p'), { recursive: true });
  const write = (...entries) => writeFileSync(join(cfg, 'projects', 'p', 's1.jsonl'), entries.map((e) => JSON.stringify({ type: 'agent-name', ...e })).join('\n'));
  write({ agentName: 'other-lead', sessionId: 's2' });
  assert.equal(transcriptIdentity(cfg, 's1').name, null);
  write({ agentName: 'er-i40d', sessionId: 's1' }, { agentName: 'other-lead', sessionId: 's2' });
  assert.equal(transcriptIdentity(cfg, 's1').name, 'er-i40d', 'later entry belongs to another session');
  write({ agentName: 'other-lead', sessionId: 's2' }, { agentName: 'er-i40d' }); // an entry without a session ID is this transcript's own
  assert.equal(transcriptIdentity(cfg, 's1').name, 'er-i40d', 'untagged entry belongs to this transcript');
});

test('#202 F048: only one distinct latest name across transcript copies identifies the session', () => {
  const cfg = tempDir();
  const copy = (slug, entries) => {
    const dir = join(cfg, 'projects', slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 's1.jsonl'), entries.map(agentName => JSON.stringify({ type: 'agent-name', agentName, sessionId: 's1' })).join('\n'));
  };
  mkdirSync(join(cfg, 'projects', 'unrelated'), { recursive: true });
  copy('a', ['old-lead', 'er-i40d']);
  assert.equal(transcriptIdentity(cfg, 's1').name, 'er-i40d');
  copy('b', ['other-lead', 'er-i40d']);
  assert.equal(transcriptIdentity(cfg, 's1').name, 'er-i40d', 'both copies agree on the latest name');
  copy('c', []);
  assert.equal(transcriptIdentity(cfg, 's1').name, 'er-i40d', 'empty copy supplies no name');
  copy('c', ['other-lead', 7]);
  assert.equal(transcriptIdentity(cfg, 's1').name, 'er-i40d', 'latest name in the third copy is invalid');
  writeFileSync(join(cfg, 'projects', 'c', 's1.jsonl'), JSON.stringify({ type: 'note', message: 'agent-name', agentName: 'other-lead' }));
  assert.equal(transcriptIdentity(cfg, 's1').name, 'er-i40d', 'note supplies no name');
  copy('c', ['er-i40d', 'other-lead']);
  assert.equal(transcriptIdentity(cfg, 's1').name, null, 'copies disagree on the latest name');
});
