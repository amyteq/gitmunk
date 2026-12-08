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

function fixture(t, behavior = 'ok', input = prompt, listing = 'listed') {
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
  writeFileSync(promptFile, input);
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({
  args, time: Date.now(), cwd: process.cwd(), profile: process.env.CLAUDE_CONFIG_DIR
}) + '\\n');
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: process.env.BEHAVIOR !== 'logged-out', authMethod: 'claude.ai', apiProvider: 'firstParty' }));
} else if (args[0] === 'agents') {
  const launch = fs.readFileSync(process.env.CALLS, 'utf8').trim().split('\\n').map(JSON.parse)
    .findLast((call) => call.args[0] === '--bg');
  const entry = {
    id: '${sessionId.slice(0, 8)}', sessionId: '${sessionId}', kind: 'background', state: 'stopped',
    cwd: process.cwd(), name: launch?.args[launch.args.indexOf('--name') + 1]
  };
  const other = { ...entry, id: 'bbbbbbbb', sessionId: 'bbbbbbbb' + entry.sessionId.slice(8), name: 'other-session' };
  const listing = process.env.LISTING;
  if (listing === 'fail') process.exitCode = 1;
  if (listing === 'invalid') console.log('[{"id": ');
  else console.log(JSON.stringify([other,
    ...listing === 'renamed' ? [{ ...entry, name: 'scheduled-probe' }]
      : listing === 'none' ? []
      : listing === 'two' ? [entry, { ...entry, sessionId: entry.id + '-0000-4000-8000-000000000000' }]
      : listing === 'mismatch' ? [{ ...entry, sessionId: 'cccccccc' + entry.sessionId.slice(8) }]
      : listing === 'partial' ? [{ ...entry, sessionId: entry.id }]
      : [entry]]));
} else if (process.env.BEHAVIOR === 'own-id') {
  console.log('backgrounded · \\x1b[36m${sessionId.slice(0, 8)}\\x1b[39m · ' + args[args.indexOf('--name') + 1]);
  console.log('  claude attach ${sessionId.slice(0, 8)}');
} else if (process.env.BEHAVIOR === 'fork') {
  console.log('note: resumed as a copy\\nbackgrounded · bbbbbbbb');
} else if (process.env.BEHAVIOR === 'untrusted') {
  console.error('Workspace not trusted. Run claude once and accept the trust prompt, then retry.');
  process.exitCode = 1;
} else if (process.env.BEHAVIOR === 'lost') {
  process.exitCode = 2;
} else {
  const id = args[args.indexOf('--session-id') + 1];
  console.log('backgrounded · ' + id.slice(0, 8));
}
`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_STATE_HOME: join(root, 'state'),
    CLAUDE_CONFIG_DIR: root, DEV_BATCH_ACCOUNTS: JSON.stringify([root, profile]), DEV_SKILLS_CONFIG: '',
    CALLS: calls, BEHAVIOR: behavior, LISTING: listing };
  const start = (...args) => spawn(process.execPath, [cli, ...args], { cwd: tmpdir(), env, stdio: ['ignore', 'pipe', 'inherit'] });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: tmpdir(), env, encoding: 'utf8' });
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

function assertFreshDispatch(f, receipt, name, input) {
  const calls = f.getCalls();
  assert.equal(calls.length, 2);
  const [auth, launch] = calls;
  assert.deepEqual(auth.args, ['auth', 'status', '--json']);
  for (const call of calls) {
    assert.ok(call.time >= Date.parse(receipt.at), 'Claude was invoked before the appointment');
    assert.equal(call.cwd, f.root);
    assert.equal(call.profile, f.profile);
  }
  assert.equal(receipt.state, 'submitted');
  assert.match(receipt.sessionId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  assert.equal(receipt.attachId, receipt.sessionId.slice(0, 8));
  assert.deepEqual(launch.args, ['--bg', '--name', name, '--session-id', receipt.sessionId, '--', input]);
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
  assert.ok(exit === 0 || otherExit === 0);
  assertFreshDispatch(f, JSON.parse(f.run('status', waiting.job).stdout), 'one-shot', prompt);
  assert.equal(f.run('wait', waiting.job).status, 0);
  assert.equal(f.getCalls().length, 2);
  assert.equal(existsSync(join(f.root, 'SENTINEL')), false);
});

test('a fresh user-named job passes ordinary multiline text with its requested UUID', (t) => {
  const f = fixture(t);
  const input = 'Check the current branch.\nKeep "quotes" & punctuation.\n';
  f.seed(-10, { name: 'scheduled-check' });
  writeFileSync(join(f.job, 'prompt.txt'), input);
  const result = f.run('wait', f.job);
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.sessionId, JSON.parse(readFileSync(join(f.job, 'claim.json'), 'utf8')).expectedSessionId);
  assertFreshDispatch(f, receipt, 'scheduled-check', input);
});

test('schedule passes a literal slash command to a fresh named session', (t) => {
  const command = '/rename scheduled-probe';
  const f = fixture(t, 'ok', command);
  const at = new Date(Date.now() + 1300).toISOString();
  const result = f.run(...f.schedule(at, '--name', 'probe-before'));
  assert.equal(result.status, 0, result.stderr);
  const [waiting, receipt] = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(waiting.at, at);
  assertFreshDispatch(f, receipt, 'probe-before', command);
});

test('scheduling an identified session reports the limitation before creating a job', (t) => {
  const f = fixture(t);
  const result = f.run(...f.schedule(new Date(Date.now() + 750).toISOString(), '--session', sessionId));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /existing-session dispatch is unsupported/i);
  assert.equal(existsSync(join(f.root, 'state')), false);
  assert.deepEqual(f.getCalls(), []);
});

test('a profile alias is resolved before scheduling and checked for login only at dispatch', (t) => {
  for (const behavior of ['ok', 'logged-out']) {
    const f = fixture(t, behavior);
    writeFileSync(join(f.profile, 'dev-batch-usage.json'), JSON.stringify({
      five_hour: { used_percentage: 100 }, seven_day: { used_percentage: 100 },
    }));
    const args = f.schedule(new Date(Date.now() + 800).toISOString(), '--name', 'alias-test');
    args[args.indexOf('--profile') + 1] = 'A2';
    const result = f.run(...args);
    assert.equal(result.status, behavior === 'ok' ? 0 : 1, result.stderr);
    const [waiting, receipt] = result.stdout.trim().split('\n').map(JSON.parse);
    assert.equal(JSON.parse(readFileSync(join(waiting.job, 'job.json'), 'utf8')).profile, f.profile);
    if (behavior === 'ok') assertFreshDispatch(f, receipt, 'alias-test', prompt);
    else {
      assert.equal(receipt.state, 'blocked');
      assert.deepEqual(f.getCalls().map((c) => [c.args, c.profile]), [[['auth', 'status', '--json'], f.profile]]);
    }
  }
});

test('an unknown profile alias is refused before creating a job or calling Claude', (t) => {
  const f = fixture(t);
  const args = f.schedule(new Date(Date.now() + 1000).toISOString(), '--name', 'alias-test');
  args[args.indexOf('--profile') + 1] = 'A9';
  const result = f.run(...args);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown account alias.*A9/i);
  assert.equal(existsSync(join(f.root, 'state')), false);
  assert.deepEqual(f.getCalls(), []);
});

test('past appointments are rejected and expired records are missed without invoking Claude', (t) => {
  const f = fixture(t);
  const past = f.run(...f.schedule(new Date(Date.now() - 1000).toISOString(), '--name', 'too-late'));
  assert.equal(past.status, 2);
  assert.match(past.stderr, /future/);
  f.seed(-120000, { name: 'missed' });
  assert.equal(JSON.parse(f.run('status', f.job).stdout).state, 'missed');
  const wait = f.run('wait', f.job);
  assert.equal(wait.status, 1);
  assert.equal(JSON.parse(wait.stdout).state, 'missed');
  assert.deepEqual(f.getCalls(), []);
});

test('an ambiguous result or interrupted delivery cannot be retried', (t) => {
  const f = fixture(t, 'lost');
  f.seed(-10, { name: 'lost-receipt' });
  assert.equal(f.run('wait', f.job).status, 1);
  for (const label of ['ambiguous response', 'claim without a receipt']) {
    const status = JSON.parse(f.run('status', f.job).stdout);
    assert.equal(status.state, 'uncertain', label);
    const launch = f.getCalls()[1];
    assert.equal(status.expectedSessionId, launch.args[launch.args.indexOf('--session-id') + 1]);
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

// Claude Code ignores --session-id, prints its own short id in color, and the listing decides the receipt.
function ownIdDispatch(t, listing) {
  const f = fixture(t, 'own-id', prompt, listing);
  f.seed(-10, { name: 'own-id' });
  const exit = f.run('wait', f.job).status;
  const receipt = JSON.parse(f.run('status', f.job).stdout);
  const calls = f.getCalls();
  assert.deepEqual(calls.map((call) => call.args[0]), ['auth', '--bg', 'agents']);
  const requested = calls[1].args[calls[1].args.indexOf('--session-id') + 1];
  assert.notEqual(requested.slice(0, 8), sessionId.slice(0, 8));
  assert.deepEqual(calls[2].args, ['agents', '--json', '--all']);
  assert.equal(calls[2].cwd, f.root);
  assert.equal(calls[2].profile, f.profile);
  assert.equal(statSync(join(f.job, 'launch.json')).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(f.job, 'launch.json'), 'utf8')).status, 0);
  assert.equal(f.run('wait', f.job).status, exit);
  assert.equal(f.getCalls().length, 3, 'a repeated wait must not launch or list again');
  return { exit, receipt, requested };
}

test('a dispatch under Claude Code\'s own session ID names the listed session', (t) => {
  const { exit, receipt } = ownIdDispatch(t, 'listed');
  assert.equal(exit, 0);
  const { state, attachId, expectedSessionId, reason } = receipt;
  assert.deepEqual({ state, sessionId: receipt.sessionId, attachId, expectedSessionId, reason },
    { state: 'submitted', sessionId, attachId: sessionId.slice(0, 8), expectedSessionId: undefined, reason: undefined });
});

test('a session renamed before the lookup is still named by its listed id', (t) => {
  const { exit, receipt } = ownIdDispatch(t, 'renamed');
  assert.equal(exit, 0);
  assert.equal(receipt.state, 'submitted');
  assert.equal(receipt.sessionId, sessionId);
  assert.equal(receipt.attachId, sessionId.slice(0, 8));
});

for (const [listing, shape] of [['fail', 'exits nonzero'], ['invalid', 'prints invalid JSON'],
  ['none', 'lists no entry with the printed id'], ['two', 'lists two entries with the printed id'],
  ['mismatch', 'gives the printed id a session ID with another prefix'],
  ['partial', 'gives the printed id a session ID that is not a UUID']]) {
  test(`an accepted dispatch stays uncertain when the agents listing ${shape}`, (t) => {
    const { exit, receipt, requested } = ownIdDispatch(t, listing);
    assert.equal(exit, 1);
    assert.equal(receipt.state, 'uncertain');
    assert.equal(receipt.expectedSessionId, requested);
    assert.equal(receipt.attachId, sessionId.slice(0, 8));
    assert.equal(receipt.sessionId, undefined);
  });
}
