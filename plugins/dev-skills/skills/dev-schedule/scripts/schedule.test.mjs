import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./schedule.mjs', import.meta.url));
const sessionId = '1f0e2c9a-6d0b-4c11-9f39-2a77c1d4e8b5';
const prompt = '--bg\n$(touch SENTINEL) "quoted" \u{1f407}\r\n\n';

function fixture(t, behavior = 'ok') {
  const root = mkdtempSync(join(tmpdir(), 'dev-schedule-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'selected profile');
  const bin = join(root, 'bin');
  const calls = join(root, 'calls.jsonl');
  const promptFile = join(root, 'original prompt');
  const job = join(root, 'fixture-job');
  mkdirSync(bin);
  mkdirSync(profile);
  mkdirSync(job, { mode: 0o700 });
  writeFileSync(promptFile, prompt);
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({
  args, cwd: process.cwd(), profile: process.env.CLAUDE_CONFIG_DIR
}) + '\\n');
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }));
} else if (args[0] === 'agents') {
  console.log(JSON.stringify(process.env.BEHAVIOR === 'missing' ? [] : [{
    id: '${sessionId.slice(0, 8)}', sessionId: '${sessionId}', kind: 'background',
    state: process.env.BEHAVIOR === 'active' ? 'working' : 'stopped',
    cwd: process.env.BEHAVIOR === 'wrong' ? process.env.CLAUDE_CONFIG_DIR : process.cwd()
  }]));
} else if (process.env.BEHAVIOR === 'fork') {
  console.log('note: resumed as a copy\\nbackgrounded · bbbbbbbb');
} else if (process.env.BEHAVIOR === 'untrusted') {
  console.error('Workspace not trusted. Run claude once and accept the trust prompt, then retry.');
  process.exitCode = 1;
} else if (process.env.BEHAVIOR === 'lost') {
  process.exitCode = 2;
} else {
  const id = args[args.indexOf(args.includes('--session-id') ? '--session-id' : '--resume') + 1];
  console.log('backgrounded · ' + id.slice(0, 8));
}
`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_STATE_HOME: join(root, 'state'),
    CLAUDE_CONFIG_DIR: root, CALLS: calls, BEHAVIOR: behavior };
  const start = (...args) => spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8' });
  const getCalls = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const schedule = (at, ...target) => ['schedule', '--at', at, '--worktree', root, '--profile', profile,
    '--prompt-file', promptFile, ...target];
  const seed = (offset, target) => {
    writeFileSync(join(job, 'job.json'), JSON.stringify({
      at: new Date(Date.now() + offset).toISOString(), worktree: root, profile, target
    }));
    writeFileSync(join(job, 'prompt.txt'), '/rename exact-session\n');
  };
  return { root, profile, job, getCalls, run, start, schedule, seed };
}

test('schedule waits before using Claude and dispatches the captured prompt exactly once', async (t) => {
  const f = fixture(t);
  const at = new Date(Date.now() + 1300).toISOString().replace('Z', '+00:00');
  const child = f.start(...f.schedule(at, '--name', 'one-shot'));
  const completed = once(child, 'close');
  const output = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => output.push(JSON.parse(line)));
  await Promise.race([once(lines, 'line'), completed.then(() => {
    if (output.length === 0) throw new Error('scheduler exited before reporting a waiting job');
  })]);
  const waiting = output[0];
  assert.deepEqual({ ...waiting, job: undefined }, {
    state: 'waiting', job: undefined, at, timezone: '+00:00', worktree: f.root, profile: f.profile,
    target: { name: 'one-shot' }
  });
  assert.equal(statSync(waiting.job).mode & 0o777, 0o700);
  assert.deepEqual(f.getCalls(), []);
  const other = f.start('wait', waiting.job);
  other.stdout.resume();
  const [[exit], [otherExit]] = await Promise.all([completed, once(other, 'close')]);
  assert.ok([0, 1].includes(exit));
  assert.ok([0, 1].includes(otherExit));
  const [auth, call] = f.getCalls();
  assert.equal(f.getCalls().length, 2);
  assert.deepEqual(auth.args, ['auth', 'status', '--json']);
  assert.deepEqual(call.args.slice(-2), ['--', prompt]);
  assert.equal(call.args[call.args.indexOf('--name') + 1], 'one-shot');
  assert.equal(call.cwd, f.root);
  assert.equal(call.profile, f.profile);
  const status = JSON.parse(f.run('status', waiting.job).stdout);
  assert.equal(status.state, 'submitted');
  assert.equal(status.sessionId, call.args[call.args.indexOf('--session-id') + 1]);
  assert.equal(status.attachId, status.sessionId.slice(0, 8));
  assert.equal(f.run('wait', waiting.job).status, 0);
  assert.equal(f.getCalls().length, 2);
  assert.equal(existsSync(join(f.root, 'SENTINEL')), false);
});

test('a stopped session receives a literal slash command in its worktree and profile', {
  todo: 'Requires a native exact-session send that cannot fork.',
}, (t) => {
  const f = fixture(t);
  f.seed(-10, { session: sessionId });
  assert.equal(f.run('wait', f.job).status, 0);
  const send = f.getCalls().find((call) => call.args.includes('/rename exact-session\n'));
  assert.ok(send?.args.includes(sessionId));
  assert.equal(send.cwd, f.root);
  assert.equal(send.profile, f.profile);
  assert.equal(JSON.parse(f.run('status', f.job).stdout).sessionId, sessionId);
});

test('scheduling an identified session reports the limitation before creating a job', (t) => {
  const f = fixture(t);
  const result = f.run(...f.schedule(new Date(Date.now() + 750).toISOString(), '--session', sessionId));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /existing-session dispatch is unsupported/i);
  assert.equal(existsSync(join(f.root, 'state')), false);
  assert.deepEqual(f.getCalls(), []);
});

for (const behavior of ['active', 'wrong', 'missing']) {
  test(`target preflight refuses the ${behavior} case before sending the prompt`, (t) => {
    const f = fixture(t, behavior);
    f.seed(-10, { session: sessionId });
    assert.equal(f.run('wait', f.job).status, 1);
    assert.equal(JSON.parse(f.run('status', f.job).stdout).state, 'blocked');
    assert.deepEqual(f.getCalls(), []);
  });
}

test('past appointments are rejected and expired records are missed without invoking Claude', (t) => {
  const f = fixture(t);
  const past = f.run(...f.schedule(new Date(Date.now() - 1000).toISOString(), '--name', 'too-late'));
  assert.equal(past.status, 2);
  assert.match(past.stderr, /future/);
  f.seed(-120000, { name: 'missed' });
  assert.equal(JSON.parse(f.run('status', f.job).stdout).state, 'missed');
  assert.equal(f.run('wait', f.job).status, 1);
  assert.deepEqual(f.getCalls(), []);
});

test('an ambiguous result or interrupted delivery cannot be retried', (t) => {
  const f = fixture(t, 'lost');
  f.seed(-10, { name: 'lost-receipt' });
  assert.equal(f.run('wait', f.job).status, 1);
  for (const label of ['ambiguous response', 'claim without a receipt']) {
    assert.equal(JSON.parse(f.run('status', f.job).stdout).state, 'uncertain', label);
    assert.equal(f.run('wait', f.job).status, 1);
    assert.equal(f.getCalls().length, 2);
    rmSync(join(f.job, 'result.json'), { force: true });
  }
});

test('a recorded session job cannot send its slash command to a concurrent resume fork', (t) => {
  const f = fixture(t, 'fork');
  f.seed(-10, { session: sessionId });
  assert.equal(f.run('wait', f.job).status, 1);
  assert.deepEqual(f.getCalls(), [], 'the CLI must never receive the prompt for a fork');
  const status = JSON.parse(f.run('status', f.job).stdout);
  assert.equal(status.state, 'blocked');
  assert.equal(status.target.session, sessionId);
  assert.match(status.reason, /existing-session dispatch is unsupported/i);
  assert.equal(f.run('wait', f.job).status, 1);
  assert.deepEqual(f.getCalls(), []);
});

test('a native workspace trust refusal is reported as blocked', (t) => {
  const f = fixture(t, 'untrusted');
  f.seed(-10, { name: 'untrusted' });
  assert.equal(f.run('wait', f.job).status, 1);
  const status = JSON.parse(f.run('status', f.job).stdout);
  assert.equal(status.state, 'blocked');
  assert.match(status.reason, /trust/);
});
