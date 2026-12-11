import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { currentAccountDir } from '../plugins/dev-skills/scripts/session.mjs';

const script = new URL('./coordinators.mjs', import.meta.url).pathname;

function fixture({ retryErrors = [], sandbox = false, warning, claudeActionExit = 0 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'coordinators-'));
  after(() => rmSync(home, { recursive: true, force: true }));
  const a1 = join(home, 'a1');
  const a2 = join(home, 'a2');
  const calls = join(home, 'calls.log');
  const write = (file, value) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const checkout = join(home, 'checkout');
  const listing = (dir, entries, code = 0) => {
    write(join(dir, 'agents.json'), entries);
    write(join(dir, 'exit-code'), String(code));
  };
  const helpers = {};
  for (const version of ['0.9.9', '0.10.0']) { // the newer version must win over the longer string
    helpers[version] = join(a2, 'plugins', 'cache', 'm', 'dev-skills', version, 'skills', 'dev-batch', 'scripts', 'batch.mjs');
    write(helpers[version], `import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const calls = ${JSON.stringify(calls)};
const count = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\\n').length : 0;
appendFileSync(calls, JSON.stringify({ version: '${version}', args: process.argv.slice(2), caller: process.env.CLAUDE_CONFIG_DIR }) + '\\n');
const next = ${JSON.stringify(join(a1, 'next.json'))};
if (existsSync(next)) renameSync(next, ${JSON.stringify(join(a1, 'agents.json'))});
const error = ${JSON.stringify(retryErrors)}[count];
const [command, , batch, option] = process.argv.slice(2);
if (command === 'handover' && error === 'launch-failed') rmSync(join(batch, 'wake-binding.json'), { force: true });
if (error) { console.log(JSON.stringify({ error })); process.exit(1); }
if (command === 'wake-config' && option === '--off') rmSync(join(batch, 'wake-binding.json'), { force: true });
if (command === 'pause') {
  const settings = join(batch, 'settings.json');
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings)), paused: true }));
}
console.log(JSON.stringify({ handedOver: 'A2', session: 'next-c2', warning: ${JSON.stringify(warning)} }));`);
  }
  write(join(home, 'bin', 'claude'), `#!/bin/sh
if [ "$1" = agents ]; then
  cat "$CLAUDE_CONFIG_DIR/agents.json"
  exit "$(cat "$CLAUDE_CONFIG_DIR/exit-code")"
else echo "{\\"$1\\":\\"$2\\",\\"caller\\":\\"$CLAUDE_CONFIG_DIR\\"}" >> "${calls}"; fi
exit ${claudeActionExit}
`);
  write(join(home, 'bin', 'codex'), `#!/bin/sh
echo "{\\"codex\\":\\"$1 $2\\"}" >> "${calls}"
mkdir -p "$HOME/.codex/archived_sessions"
touch "$HOME/.codex/archived_sessions/rollout-$2.jsonl"
`);
  chmodSync(join(home, 'bin', 'claude'), 0o755);
  chmodSync(join(home, 'bin', 'codex'), 0o755);
  write(join(home, '.codex', 'session_index.jsonl'), '{"id":"t-1","thread_name":"x-d2c"}\n');
  listing(a1, [
    { id: 's1', name: 'x-i1c', state: 'blocked', cwd: checkout, startedAt: 1 },
    { id: 's6', name: 'x-i6c', state: 'working', status: 'idle', pid: 16, cwd: checkout },
    { id: 's7', name: 'x-i7d', state: 'blocked', cwd: checkout },
    { id: 's8', name: 'x-i7e', state: 'blocked', cwd: checkout + '-other' },
  ]);
  listing(a2, [{ id: 's6old', name: 'x-i6c', state: 'stopped', startedAt: 9, cwd: checkout }]);
  const both = [{ alias: 'A1', dir: '~/a1' }, { alias: 'A2', dir: a2 }];
  const dir = (src) => join(home, 'state', 'dev-batch', src.includes('/') ? src : `example-org/example-repo/${src}`);
  const batch = (src, { settings = {}, route, display, finished, files = {} } = {}) => {
    write(join(dir(src), 'settings.json'), { accounts: both, cwd: checkout, paused: false, ...settings });
    if (route) write(join(dir(src), 'coordinator.json'), { metered: false, ...route });
    if (display) write(join(dir(src), 'coordinator-display.json'), { selection: 'selection', identity: display, refineOwner: 'native' });
    if (finished) write(join(dir(src), 'summary.json'), {});
    for (const [name, value] of Object.entries(files)) write(join(dir(src), name), value);
  };
  batch('i1', { route: { alias: 'A1', coordinator: 'x-i1c' }, display: { agent: 'claude', locator: 'x-i1c', accountDir: a1 } });
  batch('d2', { route: { alias: 'A1', coordinator: 'x-d2c' }, display: { agent: 'codex', locator: 'x-d2c', accountDir: null }, files: { 'wake-binding.json': {} } });
  batch('i3', { settings: { paused: true }, route: { alias: 'A2', coordinator: 'old-f' }, display: { agent: 'claude', label: 'new-g', accountDir: a1 } });
  batch('i4', { route: { alias: 'A1', coordinator: 'done-c' }, finished: true });
  batch('i5', { settings: { accounts: [{ alias: 'A1', dir: a1 }] }, route: { alias: 'A1', coordinator: 'x-i5c' }, display: { agent: 'claude', locator: 'x-i5c', accountDir: a1 } });
  batch('i6', { route: { alias: 'A2', coordinator: 'x-i6c' }, display: { agent: 'claude', locator: 'x-i6c', accountDir: null } });
  batch('i7', { route: { alias: 'A1', coordinator: 'x-i7c' }, display: { agent: 'claude', locator: 'x-i7c', accountDir: a1 } });
  // Record the real retry delay without waiting ten seconds between fake helper calls.
  const clock = join(home, 'clock.cjs');
  write(clock, `Atomics.wait = (_array, _index, _value, ms) => require('node:fs').appendFileSync(${JSON.stringify(join(home, 'waits'))}, ms + '\\n');`);
  const run = (...args) => spawnSync(process.execPath, ['--require', clock, script, ...args], { encoding: 'utf8', env: {
    ...process.env, SANDBOX_RUNTIME: sandbox ? '1' : '', HOME: home, XDG_STATE_HOME: join(home, 'state'), CODEX_HOME: '', PATH: `${join(home, 'bin')}:${process.env.PATH}` } });
  const called = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { home, a1, a2, helpers, run, called, dir, batch, write, listing, checkout };
}

test('list writes one registry entry per unfinished batch and names every disagreement', () => {
  const f = fixture();
  const r = f.run('list', '--json');
  assert.equal(r.status, 0, r.stderr);
  const { batches } = JSON.parse(readFileSync(join(f.home, 'state', 'dev-batch', 'coordinators.json'), 'utf8'));
  assert.deepEqual(JSON.parse(r.stdout).batches, batches);
  const paused = batches.find((b) => b.batch === batchKey('i3'));
  assert.equal(paused.loop, null);
  assert.equal(paused.paused, true);
  assert.match(f.run('list').stdout, /^example-org\/example-repo\/i3  .*  no loop  paused\(true\)$/m);
  const by = Object.fromEntries(batches.map((b) => [b.batch, b.coordinator]));
  assert.deepEqual(Object.keys(by).sort(), ['example-org/example-repo/d2', 'example-org/example-repo/i1', 'example-org/example-repo/i3', 'example-org/example-repo/i5', 'example-org/example-repo/i6', 'example-org/example-repo/i7']);
  assert.deepEqual(by['example-org/example-repo/i1'].session, { account: 'A1', dir: f.a1, id: 's1', state: 'blocked' });
  assert.deepEqual(by['example-org/example-repo/d2'].thread, { id: 't-1', archived: false });
  assert.equal(by['example-org/example-repo/i3'].name, 'new-g');
  assert.equal(by['example-org/example-repo/i3'].account, 'A1');
  assert.deepEqual(by['example-org/example-repo/d2'].conflicts, []);
  assert.deepEqual(by['example-org/example-repo/i3'].conflicts, [
    'name: coordinator.json old-f, coordinator-display.json new-g',
    'account: coordinator.json A2, coordinator-display.json A1',
  ]);
  // the live session in A1 beats the recorded A2 and its stopped namesake there
  assert.equal(by['example-org/example-repo/i6'].account, 'A1');
  assert.deepEqual(by['example-org/example-repo/i6'].conflicts, ['account: recorded A2, session runs in A1']);
  assert.deepEqual(by['example-org/example-repo/i7'].candidates.map((x) => x.name), ['x-i7d']);
});

test('switch without --apply only plans Claude coordinators of other accounts', () => {
  const f = fixture();
  const r = f.run('switch', 'A2');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /plan example-org\/example-repo\/i1: claude coordinator x-i1c \(A1\) -> A2/);
  assert.doesNotMatch(r.stdout, /example-org\/example-repo\/d2/);
  assert.match(r.stdout, /skip example-org\/example-repo\/i3: paused by the owner/);
  assert.match(r.stdout, /skip example-org\/example-repo\/i5: A2 is not in this batch's accounts \(A1\)/);
  assert.match(r.stdout, /plan example-org\/example-repo\/i6: claude coordinator x-i6c \(A1\) -> A2/);
  assert.deepEqual(f.called(), []);
});

test('switch --apply hands over from the old account with the newest helper and stops the idle old session', () => {
  const warning = 'A2 usage (5h 95%, 7d 40%) reached the 80% cap';
  const f = fixture({ warning });
  const r = f.run('switch', 'A2', '--batch', 'example-org/example-repo/i1', '--stop-old', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.called(), [
    { version: '0.10.0', args: ['handover', '--batch', f.dir('i1'), '--acct', 'A2'], caller: f.a1 },
    { stop: 's1', caller: f.a1 },
  ]);
  assert.match(r.stdout, /new coordinator next-c2 in A2/);
  assert.ok(r.stdout.includes(`warning: ${warning}`), r.stdout);
  assert.doesNotMatch(r.stdout, /archived by hand/);
});

test('switch --from codex moves a Codex coordinator to a Claude account', () => {
  const f = fixture();
  const r = f.run('switch', 'A2', '--from', 'codex', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /codex coordinator x-d2c -> A2/);
  assert.deepEqual(f.called().map((c) => c.args[2]), [f.dir('d2')]);
  assert.match(r.stdout, /old Codex thread left open: codex archive t-1/);
  assert.doesNotMatch(r.stdout, /warning:|archived by hand/);
  f.write(f.helpers['0.10.0'], '');
  const empty = f.run('switch', 'A2', '--from', 'codex', '--apply');
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /new coordinator \(see the ledger\) in A2/);
});

test('add starts a coordinator only for a batch whose coordinator is gone', () => {
  const f = fixture();
  assert.ok(f.run('add', 'x-i1c', 'A2', '--apply').stdout.includes(`skip ${batchKey('i1')}: x-i1c still runs in A1: use switch A2 --batch ${batchKey('i1')} to preview`));
  assert.ok(f.run('add', 'x-d2c', 'A2', '--apply').stdout.includes(`Codex thread t-1 is still open: use switch A2 --from codex --batch ${batchKey('d2')} to preview`));
  const r = f.run('add', 'example-org/example-repo/i3', 'A2', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /the batch stays paused/);
  assert.deepEqual(f.called(), [{ version: '0.10.0', args: ['handover', '--batch', f.dir('i3'), '--acct', 'A2'], caller: f.a1 }]);
  assert.equal(f.run('add', 'example-org/example-repo/nope', 'A2', '--apply').status, 1);
});

test('add and switch --from codex hand over to a one-account pool at ~/.claude', () => {
  const f = fixture();
  const target = join(f.home, '.claude');
  f.listing(target, []);
  renameSync(join(f.a2, 'plugins'), join(target, 'plugins'));
  const settings = { accounts: [{ alias: 'A1', dir: target }] };
  f.batch('i5', { settings: { ...settings, paused: true }, display: { agent: 'claude', locator: 'x-i5c', accountDir: target } });
  f.batch('d2', { settings });
  const add = f.run('add', 'x-i5c', 'A1', '--apply');
  const move = f.run('switch', 'A1', '--from', 'codex', '--apply');
  assert.equal(add.status, 0, add.stderr);
  assert.equal(move.status, 0, move.stderr);
  const calls = f.called();
  assert.deepEqual(calls.map((c) => c.args), ['i5', 'd2'].map((src) => ['handover', '--batch', f.dir(src), '--acct', 'A1']));
  for (const { caller } of calls) assert.notEqual(currentAccountDir({ HOME: f.home, CLAUDE_CONFIG_DIR: caller }), target);
});

test('a named Claude session outside every listed account stays unknown', () => {
  const f = fixture();
  const label = 'x-i8c';
  f.batch('i8', { display: { agent: 'claude', label, accountDir: null } });
  const outside = join(f.home, 'unlisted');
  f.listing(outside, [session(f, label, { kind: 'background', state: 'working', status: 'busy' })]);
  const skipped = f.run('add', label, 'A2', '--apply');
  assert.deepEqual(f.called(), [], 'add must leave the unlisted coordinator alone');
  assert.equal(skipped.status, 0, skipped.stderr);
  const uncertainty = 'session may still be running in an unlisted account';
  const advice = `use switch A2 --batch ${batchKey('i8')} to preview a handover`;
  assert.ok(skipped.stdout.includes(`skip ${batchKey('i8')}: active coordinator ${uncertainty}: ${advice}`), skipped.stdout);
  assert.equal(listed(f, 'i8').unverifiedSession, uncertainty);
  assert.ok(f.run('list').stdout.includes(`claude ${label}@?, ${uncertainty}`));
  const close = `the active coordinator ${uncertainty}: close it by hand`;
  assert.ok(f.run('stop', label).stdout.includes(close));
  assert.ok(f.run('remove', label).stdout.includes(close));
  const move = f.run('switch', 'A2', '--batch', label, '--stop-old', '--apply');
  assert.equal(move.status, 0, move.stderr);
  assert.ok(move.stdout.includes(`the previous coordinator ${uncertainty}: close it by hand`), move.stdout);
  assert.deepEqual(f.called().map((call) => call.args), [['handover', '--batch', f.dir('i8'), '--acct', 'A2']]);
  f.listing(outside, []);
  f.listing(f.a1, [session(f, label, { state: 'stopped' })]);
  assert.match(f.run('add', label, 'A2').stdout, /plan .*claude coordinator x-i8c/);
});

test('stop pauses, stops the loop with its own helper, turns off the wake and stops the coordinator', async (t) => {
  const f = fixture();
  const loop = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', f.helpers['0.9.9'], 'run', '--batch', f.dir('i1')]);
  t.after(() => loop.kill());
  await new Promise((done) => loop.once('spawn', done));
  writeFileSync(join(f.dir('i1'), 'lease.json'), JSON.stringify({ pid: loop.pid }));
  assert.match(f.run('list').stdout, new RegExp(`^${batchKey('i1')}  .*  loop ${loop.pid}$`, 'm'));
  const active = JSON.parse(f.run('list', '--json').stdout).batches.find((b) => b.batch === batchKey('i1'));
  assert.equal(active.loop.pid, loop.pid);
  assert.equal(active.loop.alive, true);
  assert.equal(active.paused, false);
  assert.equal(f.run('b', 'x-i1c', 'status').status, 0);
  assert.equal(f.run('b', 'x-i1c', 'status', '--helper', f.helpers['0.10.0']).status, 0);
  f.write(join(f.dir('d2'), 'wake-binding.json'), { threadId: 't-1', cwd: f.checkout, host: hostname() });
  const r = f.run('stop', 'x-i1c', 'example-org/example-repo/d2', '--apply');
  assert.equal(r.status, 0, r.stderr);
  const step = (c) => (c.args ? [c.version, c.args[0], c.args[2].slice(-2), ...c.args.slice(3)].join(' ') : c.stop ? `stop ${c.stop}` : c.codex);
  assert.deepEqual(f.called().map(step), [
    '0.9.9 status i1', '0.10.0 status i1',
    '0.9.9 pause i1', '0.9.9 stop i1', 'stop s1',
    '0.10.0 pause d2', '0.10.0 wake-config d2 --off', 'archive t-1',
  ]);
  assert.ok(existsSync(f.dir('i1')) && existsSync(f.dir('d2')));
  assert.doesNotMatch(r.stdout, /add cannot identify/);
  assert.deepEqual(listed(f, 'd2').thread, { id: 't-1', archived: true });
  const add = f.run('add', 'x-d2c', 'A2', '--apply');
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /new coordinator next-c2 in A2/);
  assert.doesNotMatch(add.stdout, /archive/);
  assert.deepEqual(f.called().at(-1).args, ['handover', '--batch', f.dir('d2'), '--acct', 'A2']);
});

test('list and stop treat an exited or reused lease PID as a stopped loop', async (t) => {
  const f = fixture();
  const batch = batchKey('i1');
  const exited = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(exited.status, 0);
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => unrelated.kill());
  await once(unrelated, 'spawn');

  for (const pid of [exited.pid, unrelated.pid]) {
    f.write(join(f.dir('i1'), 'lease.json'), { pid });
    const { batches } = JSON.parse(f.run('list', '--json').stdout);
    assert.equal(batches.find((b) => b.batch === batch).loop.alive, false, `lease PID ${pid}`);
    assert.match(f.run('list').stdout, new RegExp(`^${batch}  .*  loop stopped$`, 'm'));
    const plan = f.run('stop', batch);
    assert.equal(plan.status, 0, plan.stderr);
    assert.doesNotMatch(plan.stdout, /stop loop/);
  }
});

test('remove stops the batch and moves its state out of dev-batch\'s view', () => {
  const f = fixture();
  const plan = f.run('remove', 'example-org/example-repo/i6');
  assert.match(plan.stdout, /plan remove example-org\/example-repo\/i6\n {2}x-i6c is working: stop it later[^\n]*\n {2}pause the batch\n {2}move the state to /);
  assert.deepEqual(f.called(), []);
  const r = f.run('remove', 'example-org/example-repo/i6', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.called(), [{ version: '0.10.0', args: ['pause', '--batch', f.dir('i6')], caller: f.a1 }]);
  assert.ok(!existsSync(f.dir('i6')));
  assert.ok(existsSync(join(f.home, 'state', 'dev-batch-removed', 'example-org', 'example-repo', 'i6', 'settings.json')));
  assert.doesNotMatch(f.run('list').stdout, /example-org\/example-repo\/i6/);
});

for (const [command, stateDir] of [['stop', 'dev-batch'], ['remove', 'dev-batch-removed']]) {
  test(`${command} replaces a handover pause with an owner pause`, () => {
    const f = fixture();
    const batch = batchKey('i6');
    f.batch(batch, { settings: { paused: 'handover' } });
    const plan = f.run(command, batch);
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /^  pause the batch$/m);
    assert.deepEqual(f.called(), []);

    const applied = f.run(command, batch, '--apply');
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(f.called().map((call) => call.args), [['pause', '--batch', f.dir(batch)]]);
    const settings = join(f.home, 'state', stateDir, batch, 'settings.json');
    assert.equal(JSON.parse(readFileSync(settings, 'utf8')).paused, true);
  });
}

const batchKey = (src) => `example-org/example-repo/${src}`;
const listed = (f, src) => JSON.parse(f.run('list', '--json').stdout).batches.find((b) => b.batch === batchKey(src)).coordinator;
const session = (f, name, fields) => ({ id: name, name, cwd: f.checkout, ...fields });

function unnamedTakeover(previousState) {
  const f = fixture();
  rmSync(join(f.home, 'state'), { recursive: true });
  f.batch('i1', { route: { alias: 'A1', coordinator: 'x-i1c' }, display: { agent: 'claude', label: null, accountDir: null } });
  f.listing(f.a1, [session(f, 'x-i1c', { state: previousState }), session(f, null, { id: 'unnamed', state: 'limited' })]);
  f.listing(f.a2, [session(f, 'x-i1g', { state: 'working', status: 'busy' })]);
  return f;
}

test('add refuses an unnamed takeover even when the previous coordinator stopped', () => {
  const f = unnamedTakeover('stopped');
  const key = batchKey('i1');
  const add = f.run('add', 'x-i1c', 'A2', '--apply');
  assert.equal(add.status, 0, add.stderr);
  assert.deepEqual(f.called(), [], 'a stopped predecessor must not authorize a handover');
  assert.ok(add.stdout.includes(`skip ${key}: `), add.stdout);
  assert.ok(add.stdout.includes(`use switch A2 --batch ${key} to preview a handover`));
  const c = listed(f, 'i1');
  assert.equal(c.name, null);
  assert.equal(c.accountDir, null);
  assert.equal(c.account, null);
  assert.equal(c.session, null);
  assert.equal(c.sessionNotRecorded, true);
  assert.deepEqual(c.candidates.map((s) => s.name), ['x-i1g']);
  assert.match(f.run('list').stdout, /claude unknown@\?, session not recorded/);
});

test('add gives manual takeover advice for an unnamed owner-paused coordinator', () => {
  const f = unnamedTakeover('stopped');
  const key = batchKey('i1');
  f.batch('i1', { settings: { paused: true } });
  const add = f.run('add', key, 'A2', '--apply');
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /close the active coordinator by hand, then run \/dev-batch takeover in a new session for account A2/);
  assert.doesNotMatch(add.stdout, /\bswitch\b/);
  f.batch('i1', { settings: { paused: 'handover' } });
  assert.ok(f.run('add', key, 'A2', '--apply').stdout.includes(`use switch A2 --batch ${key} to preview a handover`));
  assert.deepEqual(f.called(), []);
});

test('an unknown Claude account requires an explicit batch and leaves the previous session alone', () => {
  const f = unnamedTakeover('limited');
  const key = batchKey('i1');
  const bulk = f.run('switch', 'A2', '--apply');
  assert.equal(bulk.status, 0, bulk.stderr);
  assert.deepEqual(f.called(), [], 'bulk switch must skip an unknown source account');
  assert.ok(bulk.stdout.includes(`skip ${key}: `), bulk.stdout);
  assert.match(bulk.stdout, /account.*--batch/);
  const filtered = f.run('switch', 'A2', '--from', 'A1', '--batch', key, '--apply');
  assert.match(filtered.stdout, /source filter excludes claude coordinator \(account unknown\)/);
  assert.deepEqual(f.called(), []);
  for (const cmd of ['stop', 'remove']) {
    const r = f.run(cmd, key);
    assert.match(r.stdout, /active coordinator session is not recorded.*close it by hand/);
    assert.doesNotMatch(r.stdout, /stop x-i1c/);
  }
  const preview = f.run('switch', 'A2', '--batch', key, '--stop-old');
  assert.match(preview.stdout, /plan .*claude coordinator unknown \(\?\) -> A2/);
  assert.doesNotMatch(preview.stdout, /stop x-i1c|old coordinator still open: x-i1c/);
  assert.deepEqual(f.called(), []);
  for (const flags of [[], ['--stop-old']]) {
    const before = f.called().length;
    const move = f.run('switch', 'A2', '--batch', key, ...flags, '--apply');
    assert.equal(move.status, 0, move.stderr);
    assert.match(move.stdout, /previous coordinator session is not recorded.*close it by hand/);
    assert.doesNotMatch(move.stdout, /stop x-i1c|old coordinator still open: x-i1c/);
    assert.deepEqual(f.called().slice(before).map((c) => c.args), [['handover', '--batch', f.dir('i1'), '--acct', 'A2']]);
  }
  f.batch('i1', { display: { agent: 'claude', label: 'new-session', accountDir: null } });
  assert.ok(f.run('switch', 'A2').stdout.includes(`skip ${key}: `));
});

test('bulk switch respects Claude source filters and distinguishes owner and handover pauses', () => {
  const f = unnamedTakeover('limited');
  const key = batchKey('i1');
  const pausedKey = batchKey('i2');
  f.batch(pausedKey, { settings: { paused: true }, display: { agent: 'claude' } });
  const unknown = `skip ${key}: Claude account unknown: use switch A2 --batch ${key} to select it`;
  const paused = `skip ${pausedKey}: paused by the owner`;
  for (const sources of [[], ['codex'], ['codex', 'codex'], ['A1'], ['codex', 'A1']]) {
    const r = f.run('switch', 'A2', ...sources.flatMap((source) => ['--from', source]), '--apply');
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n').filter((line) => line.includes(key) || line.includes(pausedKey)).sort();
    assert.deepEqual(lines, !sources.length || sources.includes('A1') ? [unknown, paused] : []);
  }
  assert.deepEqual(f.called(), []);

  const handoverPause = { paused: 'handover' };
  f.batch(key, { settings: handoverPause });
  f.batch(pausedKey, { settings: handoverPause, display: { agent: 'claude', locator: 'x-i2c', accountDir: f.a1 } });
  const retry = f.run('switch', 'A2', '--apply');
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(retry.stdout.split('\n').filter((line) => line.includes(key)), [unknown]);
  assert.deepEqual(f.called().map((call) => call.args), [['handover', '--batch', f.dir(pausedKey), '--acct', 'A2']]);
});

test('a live predecessor in another account cannot override the display account', () => {
  const f = unnamedTakeover('limited');
  for (const label of ['x-i1f', null]) {
    f.batch('i1', { display: { agent: 'claude', label, accountDir: f.a2 } });
    const c = listed(f, 'i1');
    assert.equal(c.accountDir, f.a2);
    assert.equal(c.account, 'A2');
    assert.equal(c.session, null);
    assert.match(f.run('switch', 'A2', '--batch', batchKey('i1')).stdout, /already in A2/);
    assert.match(f.run('switch', 'A1', '--helper', f.helpers['0.10.0']).stdout, /plan .* -> A1/);
  }
  f.batch('i1', { display: { agent: 'claude', label: 'x-i1c', accountDir: null } });
  const matched = listed(f, 'i1');
  assert.equal(matched.accountDir, f.a1);
  assert.deepEqual(matched.conflicts, []);
});

test('Codex index lookups and shared names use only the display name', () => {
  const f = fixture();
  f.batch('d2', { route: { coordinator: 'previous-thread' }, display: { agent: 'codex', locator: 'x-d2c', label: 'previous-thread' } });
  f.batch('d9', { route: { coordinator: 'x-d2c' }, display: unnamedCodex });
  const index = join(f.home, '.codex', 'session_index.jsonl');
  const old = '{"id":"previous","thread_name":"previous-thread"}\n';
  f.write(index, old + '{"id":"current","thread_name":"x-d2c"}\n');
  assert.deepEqual(listed(f, 'd2').thread, { id: 'current', archived: false });
  assert.deepEqual(listed(f, 'd9').thread, { unknown: true });
  f.write(index, old);
  assert.deepEqual(listed(f, 'd2').thread, { unknown: true });
  const stop = f.run('stop', batchKey('d2'), '--apply');
  assert.equal(stop.status, 0, stop.stderr);
  assert.doesNotMatch(stop.stdout, /archive Codex thread previous/);
  assert.deepEqual(f.called().map((c) => c.args?.[0]), ['pause', 'wake-config']);
});

test('stop, switch --stop-old and add use CLI state, status and pid', () => {
  // The three decisions must agree on the same listing, including idle processes whose turn is done.
  const cases = [
    [{ state: null, status: 'busy', pid: 10 }, false, true],
    [{ state: 'working', status: 'busy', pid: 11 }, false, true],
    [{ state: 'working', status: 'idle', pid: 12 }, false, true],
    [{ state: 'blocked', status: null }, true, true],
    [{ state: 'limited', status: null }, true, true],
    [{ state: 'done', status: 'busy', pid: 13 }, false, true],
    [{ state: 'done', status: 'idle', pid: 14 }, true, true],
    [{ state: 'done', status: 'idle', pid: 15, kind: 'interactive' }, false, true],
    [{ state: 'done', status: null }, false, false],
    [{ state: 'failed', status: null }, false, false],
    [{ state: 'stopped', status: null }, false, false],
  ];
  const f = fixture();
  const entries = cases.map(([fields], i) => {
    const name = `x-i${20 + i}c`;
    f.batch(`i${20 + i}`, { route: { alias: 'A1', coordinator: name }, display: { agent: 'claude', locator: name, accountDir: f.a1 } });
    return session(f, name, { kind: 'background', ...fields });
  });
  f.listing(f.a1, entries);
  const names = entries.map((x) => x.name);
  const stoppable = entries.filter((_, i) => cases[i][1]).map((x) => x.id);
  for (const args of [['switch', 'A2', '--stop-old', ...names.flatMap((n) => ['--batch', n])], ['stop', ...names]]) {
    const offset = f.called().length;
    const r = f.run(...args, '--apply');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.called().slice(offset).filter((x) => x.stop).map((x) => x.stop), stoppable);
    if (args[0] === 'stop') assert.match(r.stdout, /x-i20c is busy: stop it later/);
    else for (const [i, name] of names.entries()) {
      assert.equal(r.stdout.includes(`old coordinator still open: ${name} (A1, id ${name})`), cases[i][2] && !cases[i][1]);
    }
  }
  for (const [i, name] of names.entries()) {
    const r = f.run('add', name, 'A2');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, cases[i][2] ? /still runs/ : /plan .* -> A2/);
  }
});

test('unreadable accounts and a sandboxed failed listing keep session state unknown', () => {
  const savedError = (f) => JSON.parse(readFileSync(join(f.home, 'state', 'dev-batch', 'coordinators.json'), 'utf8')).listingError;
  for (const [entries, code, sandbox] of [[[], 1, false], ['bad JSON', 0, false], [[{}], 0, false], [[], 0, true]]) {
    const f = fixture({ sandbox });
    if (sandbox) f.listing(f.a1, [session(f, 'x-i1c', { state: 'failed' })]);
    const folders = [join(f.home, 'unreadable')];
    if (code) folders.push(join(f.home, 'removed'));
    f.batch('i9', { settings: { accounts: folders.map((dir, i) => ({ alias: `other${i}`, dir })) } });
    f.listing(folders[0], entries, code);
    const cause = sandbox ? 'Claude sandbox detected (run from a shell with access to the Claude daemon)' : folders.join(', ');
    const message = `session listing unavailable: ${cause}`;
    const key = batchKey('i1');
    const listing = f.run('list');
    assert.equal(listing.status, 0, listing.stderr);
    assert.ok(listing.stdout.split('\n').includes(message), listing.stdout);
    assert.match(listing.stdout, /claude x-i1c@A1, session listing unavailable/);
    assert.match(listing.stdout, /unknown coordinator agent, session not recorded/);
    assert.equal(JSON.parse(f.run('list', '--json').stdout).listingError, message);
    assert.doesNotMatch(listing.stdout, /no background session/);
    for (const args of [['add', key, 'A2'], ['stop', key], ['stop', batchKey('d2')], ['remove', key], ['switch', 'A2', '--batch', key, '--stop-old'],
      ['switch', 'A2'], ['switch', 'A2', '--from', 'codex'], ['switch', 'A1', '--batch', key]]) {
      const r = f.run(...args, '--apply');
      assert.deepEqual(f.called(), [], `${args.join(' ')} called a helper with an unavailable listing`);
      assert.equal(r.status, 1, r.stderr);
      assert.ok(r.stdout.includes(`: failed: ${message}\n`), r.stdout);
      assert.ok(existsSync(f.dir('i1')));
    }
    assert.ok(f.run('add', key, 'A2').stdout.includes(`${key}: failed: ${message}\n`));
    assert.match(f.run('switch', 'A2', '--batch', key).stdout, /plan .*i1:/);
    assert.match(f.run('switch', 'A2', '--from', 'codex').stdout, /plan .*d2: codex coordinator/);
    assert.equal(savedError(f), message);
    for (const folder of folders) f.listing(folder, []);
    assert.equal(JSON.parse(f.run('list', '--json').stdout).listingError, sandbox ? message : undefined);
  }
  const sandbox = fixture({ sandbox: true });
  renameSync(join(sandbox.home, 'state'), join(sandbox.home, 'old-state'));
  sandbox.batch('i9', { settings: { accounts: [], paused: true } });
  assert.equal(sandbox.run('remove', batchKey('i9'), '--apply').status, 1);
  assert.ok(existsSync(sandbox.dir('i9')));
  const moved = fixture();
  assert.match(moved.run('list').stdout, /^example-org\/example-repo\//);
  moved.write(join(moved.a1, 'next.json'), 'bad JSON');
  assert.equal(moved.run('switch', 'A2', '--batch', batchKey('i1'), '--apply').status, 0);
  assert.equal(savedError(moved), `session listing unavailable: ${moved.a1}`);
});

test('stop rechecks the same idle session after the helper runs', () => {
  for (const args of [['stop', batchKey('i1')], ['switch', 'A2', '--stop-old', '--batch', batchKey('i1')]]) {
    for (const next of [{ status: 'busy' }, { state: 'done' }, { id: 'replacement' }, { cwd: 'elsewhere' }, { name: 'renamed' }, null]) {
      const f = fixture();
      f.write(join(f.a1, 'next.json'), next ? [session(f, 'x-i1c', { id: 's1', state: 'blocked', ...next })] : 'unreadable');
      const r = f.run(...args, '--apply');
      assert.equal(r.status, 1, r.stderr);
      assert.deepEqual(f.called().map((c) => c.args?.[0]), [args[0] === 'stop' ? 'pause' : 'handover']);
    }
  }
});

function namesakes(f) {
  const other = 'example-org/other-repo/i1';
  const checkout = f.checkout + '-other';
  f.batch(other, { settings: { cwd: checkout }, route: { alias: 'A2', coordinator: 'x-i1c' },
    display: { agent: 'claude', locator: 'x-i1c', accountDir: f.a2 } });
  f.listing(f.a1, [session(f, 'x-i1c', { id: 'ours', state: 'stopped' })]);
  f.listing(f.a2, [
    session(f, 'x-i1c', { id: 'theirs', state: 'blocked', cwd: join(checkout, '.claude', 'worktrees', 'one') }),
    { id: 'no-checkout', name: 'x-i1c', state: 'blocked' },
  ]);
  return other;
}

test('explicit batch paths bind the account, add guard and stop to that checkout', () => {
  const f = fixture();
  const other = namesakes(f);
  const c = listed(f, 'i1');
  assert.equal(c.session.id, 'ours');
  assert.equal(c.account, 'A1');
  assert.deepEqual(c.conflicts, []);
  for (const args of [['add', f.dir('i1'), 'A2'], ['switch', 'A2', '--batch', batchKey('i1'), '--stop-old'], ['stop', batchKey('i1')]]) {
    const r = f.run(...args, '--apply');
    assert.equal(r.status, 0, r.stderr);
  }
  assert.deepEqual(f.called().map((x) => x.args?.[0]), ['handover', 'handover', 'pause']);
  const r = f.run('remove', other, '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.called().at(-1), { stop: 'theirs', caller: f.a2 });
  assert.ok(existsSync(f.dir('i1')));
});

test('ambiguous coordinator names fail every command before any batch is touched', () => {
  const f = fixture();
  const other = namesakes(f);
  for (const args of [
    ['stop', batchKey('i3'), 'x-i1c'], ['remove', 'x-i1c'], ['add', 'x-i1c', 'A2'],
    ['switch', 'A2', '--from', 'A1', '--batch', 'x-i1c'],
  ]) {
    const r = f.run(...args, '--apply');
    assert.equal(r.status, 1, r.stderr);
    assert.ok(r.stdout.includes(other) && r.stdout.includes(batchKey('i1')), r.stdout);
    assert.deepEqual(f.called(), []);
    assert.ok(existsSync(f.dir('i1')) && existsSync(f.dir(other)));
  }
  f.write(join(f.dir(other), 'summary.json'), {});
  assert.equal(f.run('stop', 'x-i1c', f.dir('i1'), '--apply').status, 0);
  assert.deepEqual(f.called().map((x) => x.args[0]), ['pause']);
});

test('state directory and printed batch key take precedence over a matching label', () => {
  const f = fixture();
  for (const selector of [f.dir('i1'), batchKey('i1')]) {
    f.batch('i8', { route: { coordinator: selector } });
    const r = f.run('stop', selector);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /plan stop example-org\/example-repo\/i1/);
    assert.doesNotMatch(r.stdout, /example-repo\/i8/);
  }
});

test('switch resolves each alias in its own batch and uses the live account folder', () => {
  const f = fixture();
  const outside = join(f.home, 'outside');
  f.batch('i8', { settings: { accounts: [{ alias: 'A1', dir: f.a2 }, { alias: 'A2', dir: f.a1 }, { alias: 'A3', dir: outside }] } });
  f.listing(outside, [session(f, 'x-i6c', { state: 'blocked' })]);
  f.listing(f.a1, []);
  f.listing(f.a2, [session(f, 'x-i1c', { state: 'blocked' })]);
  assert.equal(listed(f, 'i1').session.account, 'A2');
  assert.match(f.run('switch', 'A2', '--batch', batchKey('i1')).stdout, /already in A2/);
  assert.doesNotMatch(f.run('switch', 'A1', '--from', 'A1').stdout, /plan .*i1:/);
  const from = f.run('switch', 'A1', '--helper', f.helpers['0.10.0'], '--from', 'A2', '--batch', batchKey('i1'), '--apply');
  assert.equal(from.status, 0, from.stderr);
  assert.equal(f.called().at(-1).caller, f.a2);
  assert.equal(listed(f, 'i6').session.account, null);
  assert.equal(listed(f, 'i6').account, null);
  assert.ok(f.run('switch', 'A2').stdout.includes(`plan ${batchKey('i6')}: claude coordinator x-i6c (${outside}) -> A2`));
  const excluded = f.run('switch', 'A2', '--from', 'A3', '--batch', batchKey('i6')).stdout;
  assert.ok(excluded.includes(`skip ${batchKey('i6')}: source filter excludes claude coordinator (account ${outside})`));
  assert.doesNotMatch(excluded, /plan /);
  assert.equal(f.run('switch', 'A2', '--batch', batchKey('i6'), '--apply').status, 0);
  assert.equal(f.called().at(-1).caller, outside);
  assert.equal(f.run('stop', batchKey('i6'), '--apply').status, 0);
  assert.equal(f.called().at(-2).caller, outside);
  assert.deepEqual(f.called().at(-1), { stop: 'x-i6c', caller: outside });
});

test('a worker preference alone identifies neither a Claude nor a Codex coordinator', () => {
  const f = fixture();
  f.batch('i8', { route: { coordinator: 'x-i8c', alias: 'A1' } });
  const c = listed(f, 'i8');
  assert.equal(c.agent, null);
  assert.equal(c.sessionNotRecorded, true);
  assert.doesNotMatch(f.run('switch', 'A2').stdout, /plan .*i8:/);
  assert.doesNotMatch(f.run('switch', 'A2', '--from', 'A1', '--batch', batchKey('i8')).stdout, /plan /);
  f.listing(f.a1, [session(f, 'x-i8c', { state: 'blocked' })]);
  const advice = /close it yourself because no coordinator display record identifies the agent/;
  assert.match(f.run('add', batchKey('i8'), 'A2', '--apply').stdout, advice);
  assert.equal(listed(f, 'i8').session, null);
  f.listing(f.a1, []);
  f.write(join(f.home, '.codex', 'session_index.jsonl'), '{"id":"other-thread","thread_name":"x-i8c"}\n');
  const skipped = f.run('switch', 'A2', '--from', 'codex', '--batch', batchKey('i8'), '--apply');
  assert.ok(skipped.stdout.includes(`skip ${batchKey('i8')}: source filter excludes unknown coordinator (account unknown)`));
  assert.equal(listed(f, 'i8').thread, null);
  for (const cmd of ['stop', 'remove']) {
    const r = f.run(cmd, batchKey('i8'));
    assert.match(r.stdout, /active coordinator session is not recorded.*close it by hand/);
    assert.doesNotMatch(r.stdout, /other-thread/);
  }
  assert.doesNotMatch(f.run('stop', batchKey('i8')).stdout, /archive Codex/);
  f.write(join(f.home, '.codex', 'archived_sessions', 'other-thread.jsonl'), '');
  assert.doesNotMatch(f.run('stop', batchKey('i8')).stdout, /other-thread/);
  const add = f.run('add', batchKey('i8'), 'A2', '--apply');
  assert.ok(add.stdout.includes(`skip ${batchKey('i8')}: `), add.stdout);
  assert.match(add.stdout, advice);
  assert.deepEqual(f.called(), []);
  // A label without an agent cannot identify a Claude session or the owner of an indexed Codex thread.
  f.batch('i8', { display: { agent: null, label: 'x-i8c', accountDir: f.a1 } });
  f.listing(f.a1, [session(f, 'x-i8c', { state: 'limited' })]);
  const unassigned = listed(f, 'i8');
  assert.equal(unassigned.accountDir, null);
  assert.equal(unassigned.sessionNotRecorded, true);
  assert.equal(unassigned.unverifiedSession, 'session is not recorded');
  assert.equal(unassigned.session, null);
  assert.equal(unassigned.thread, null);
});

test('handover retries a busy loop and a held lease with the same helper arguments', () => {
  for (const errors of [['loop-busy'], ['lease-held', 'loop-busy']]) {
    const f = fixture({ retryErrors: errors });
    const r = f.run('switch', 'A2', '--from', 'A1', '--batch', batchKey('i1'), '--apply');
    assert.equal(r.status, 0, r.stderr);
    const call = { version: '0.10.0', args: ['handover', '--batch', f.dir('i1'), '--acct', 'A2'], caller: f.a1 };
    assert.deepEqual(f.called(), Array(errors.length + 1).fill(call));
    assert.equal(readFileSync(join(f.home, 'waits'), 'utf8'), '10000\n'.repeat(errors.length));
  }
  const f = fixture({ retryErrors: Array(3).fill('loop-busy') });
  assert.equal(f.run('switch', 'A2', '--batch', 'x-i1c', '--apply').status, 1);
  assert.equal(f.called().length, 3);
  assert.equal(readFileSync(join(f.home, 'waits'), 'utf8'), '10000\n10000\n');
});

test('switch intersects --batch and --from and requires an existing batch', () => {
  const f = fixture();
  for (const from of [[], ['--from', 'A1']]) {
    const r = f.run('switch', 'A2', '--batch', batchKey('d2'), ...from, '--apply');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('skip ')), [`skip ${batchKey('d2')}: source filter excludes codex coordinator (account unknown)`]);
    assert.deepEqual(f.called(), []);
  }
  for (const args of [['--from', 'A2', '--batch', batchKey('i1')], ['--from', 'codex', '--batch', batchKey('i1')]]) {
    const r = f.run('switch', 'A2', ...args, '--apply');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`skip ${batchKey('i1')}: source filter excludes claude coordinator (account A1)`));
    assert.deepEqual(f.called(), []);
  }
  const missing = f.run('switch', 'A2', '--batch', batchKey('i1'), '--batch', 'missing', '--apply');
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stdout, /no unfinished batch matches missing/);
  assert.deepEqual(f.called(), []);
  const codex = f.run('switch', 'A2', '--from', 'codex', '--from', 'A1', '--batch', batchKey('d2'), '--apply');
  assert.equal(codex.status, 0, codex.stderr);
  assert.deepEqual(f.called().map((x) => x.args[2]), [f.dir('d2')]);
});

test('candidate suggestions keep worktree coordinators and exclude issue workers and retries', () => {
  const f = fixture();
  const workers = ['x-i7r', 'x-i7r2', 'x-i7a', 'x-i7a3'];
  f.listing(f.a1, [...workers, 'x-i7c2', 'x-i7d'].map((name) => session(f, name, {
    state: 'blocked', cwd: join(f.checkout, '.claude', 'worktrees', 'one'),
  })));
  assert.deepEqual(listed(f, 'i7').candidates.map((x) => x.name), ['x-i7c2', 'x-i7d']);
  const r = f.run('switch', 'A2', '--batch', batchKey('i7'), '--stop-old', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /x-i7[ra]\d*/);
  assert.match(r.stdout, /maybe the old coordinator: x-i7c2/);
  assert.doesNotMatch(r.stdout, /claude stop/);
  assert.match(f.run('stop', 'x-i7c').stdout, /maybe the old coordinator: x-i7d/);
  assert.deepEqual(f.called().map((x) => x.args[0]), ['handover']);
});

test('prototype command names fail with usage before discovery or removal', () => {
  const f = fixture();
  f.write(join(f.home, 'bin', 'claude'), `#!/bin/sh\necho '{"cli":"claude"}' >> "$HOME/calls.log"\nexit 1\n`);
  for (const cmd of ['toString', 'constructor', '__proto__']) {
    const r = f.run(cmd, '--apply');
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /^usage: coordinators\.mjs/m);
    assert.equal(r.stdout, '');
    assert.deepEqual(f.called(), []);
    assert.ok(existsSync(join(f.dir('i1'), 'settings.json')));
    assert.ok(!existsSync(join(f.home, 'state', 'dev-batch-removed')));
    assert.ok(!existsSync(join(f.home, 'state', 'dev-batch', 'coordinators.json')));
  }
});

test('empty state accepts list and bulk switch and reports every explicit selector missing', () => {
  const f = fixture();
  renameSync(join(f.home, 'state'), join(f.home, 'old-state'));
  for (const args of [['list'], ['switch', 'A2'], ['switch', 'A2', '--json']]) {
    const r = f.run(...args);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /no dev-batch state/);
  }
  for (const args of [['stop', 'missing'], ['remove', 'missing'], ['add', 'missing', 'A2'], ['switch', 'A2', '--batch', 'missing']]) {
    const r = f.run(...args, '--apply');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /no unfinished batch matches missing/);
  }
  assert.deepEqual(f.called(), []);
});

test('list --json returns an empty registry without creating the missing state directory', () => {
  const f = fixture();
  const state = join(f.home, 'state');
  renameSync(state, join(f.home, 'old-state'));
  const r = f.run('list', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { batches: [] });
  assert.equal(existsSync(state), false);
});

test('denied batch discovery preserves the registry and prevents a partial switch', {
  skip: process.platform === 'win32' || process.getuid() === 0, // These users can still read a mode-000 directory.
}, () => {
  const f = fixture();
  const state = join(f.home, 'state');
  const owner = join(state, 'dev-batch', 'unreadable-owner');
  mkdirSync(owner);
  const registry = join(state, 'dev-batch', 'coordinators.json');
  assert.equal(f.run('list').status, 0);
  const saved = readFileSync(registry, 'utf8');
  for (const dir of [owner, state]) {
    chmodSync(dir, 0);
    try {
      for (const args of [['list'], ['switch', 'A2', '--apply']]) {
        const r = f.run(...args);
        assert.equal(r.status, 1, r.stdout);
        assert.match(r.stderr, /EACCES/);
      }
    } finally { chmodSync(dir, 0o700); }
    assert.equal(readFileSync(registry, 'utf8'), saved);
    assert.deepEqual(f.called(), []);
  }
});

test('the display folder remains usable after it leaves every pool', () => {
  const f = fixture();
  const dir = join(f.home, 'original-account');
  f.batch('i8', { route: { alias: 'A2', coordinator: 'x-i8c' }, display: { agent: 'claude', locator: 'x-i8c', accountDir: dir } });
  f.listing(dir, [session(f, 'x-i8c', { state: 'blocked' })]);
  const c = listed(f, 'i8');
  assert.equal(c.account, null);
  assert.equal(c.session?.dir, dir);
  assert.ok(f.run('list').stdout.includes(`claude x-i8c@${dir}, session blocked`));
  assert.match(f.run('add', 'x-i8c', 'A2').stdout, /still runs/);
  assert.equal(f.run('switch', 'A2', '--batch', 'x-i8c', '--apply').status, 0);
  assert.equal(f.called()[0].caller, dir);
  f.listing(dir, []);
  f.listing(f.a1, [session(f, 'x-i8c', { state: 'working' })]);
  assert.deepEqual(listed(f, 'i8').conflicts, [`account: recorded ${dir}, session runs in A1`]);
});

test('irrecoverable helper errors fail each command and report the source thread if handover invalidates wake', () => {
  for (const args of [['add', batchKey('i7'), 'A2'], ['switch', 'A2', '--batch', batchKey('i1')], ['stop', batchKey('i1')], ['remove', batchKey('i1')]]) {
    const f = fixture({ retryErrors: ['unavailable'] });
    const r = f.run(...args, '--apply');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /failed: .*unavailable/);
    assert.equal(f.called().length, 1);
    assert.ok(existsSync(f.dir('i1')));
  }
  const f = fixture({ retryErrors: ['launch-failed'] });
  const binding = { threadId: 'only-in-wake', host: hostname(), cwd: f.checkout };
  f.batch('d9', { display: { agent: 'codex' }, files: { 'wake-binding.json': binding } });
  const args = ['switch', 'A2', '--from', 'codex', '--batch', batchKey('d9'), '--stop-old'];
  const source = `source Codex thread: ${binding.threadId}`;
  const plan = f.run(...args);
  const failed = f.run(...args, '--apply');
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stdout, /failed: .*launch-failed/);
  assert.equal(existsSync(join(f.dir('d9'), 'wake-binding.json')), false);
  assert.ok(failed.stdout.includes(source), failed.stdout);
  assert.ok(plan.stdout.includes(source), plan.stdout);
  assert.deepEqual(f.called().map((call) => call.args), [['handover', '--batch', f.dir('d9'), '--acct', 'A2']]);
});

const unnamedCodex = { agent: 'codex', label: null, accountDir: null };

test('a local wake binding identifies an unnamed Codex coordinator even without a thread index', () => {
  const f = fixture();
  const key = batchKey('d9');
  const threadId = '00000000-0000-4000-8000-000000000009';
  const binding = { threadId, cwd: f.checkout, host: hostname(), socket: join(f.home, 'wake.sock') };
  rmSync(join(f.home, '.codex', 'session_index.jsonl'));
  f.batch('d9', { route: { alias: null, coordinator: 'x-d9c' }, display: unnamedCodex, files: { 'wake-binding.json': binding } });
  const list = f.run('list');
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes(`codex unknown, thread ${threadId}`), list.stdout);
  assert.ok(f.run('attach', key).stdout.includes(`Codex coordinator (unnamed): codex resume ${threadId}`));
  assert.ok(f.run('add', key, 'A2', '--apply').stdout.includes(`Codex thread ${threadId} is still open: use switch A2 --from codex --batch ${key}`));
  assert.ok(f.run('stop', key).stdout.includes(`archive Codex thread ${threadId}`));
  assert.deepEqual(f.called(), []);
  const move = f.run('switch', 'A2', '--from', 'codex', '--batch', key, '--stop-old', '--apply');
  assert.ok(move.stdout.includes(`old Codex thread left open: codex archive ${threadId}`));
  assert.deepEqual(f.called().map((c) => c.args[0]), ['handover']);
});

test('stop and remove explain how to restart when disabling wake erases the only thread identity', () => {
  for (const cmd of ['stop', 'remove']) {
    const f = fixture();
    const key = batchKey('d9');
    const binding = { threadId: 'bound-only', cwd: f.checkout, host: hostname() };
    f.batch('d9', { display: unnamedCodex, files: { 'wake-binding.json': binding } });
    for (const flags of [[], ['--apply']]) {
      const stop = f.run(cmd, key, ...flags);
      assert.equal(stop.status, 0, stop.stderr);
      assert.match(stop.stdout, /archive Codex thread bound-only/);
      assert.match(stop.stdout, /add cannot identify this thread.*\/dev-batch takeover in a new session to start a coordinator/);
    }
    if (cmd === 'remove') renameSync(join(f.home, 'state', 'dev-batch-removed', key), f.dir('d9'));
    assert.deepEqual(listed(f, 'd9').thread, { unknown: true });
    const add = f.run('add', key, 'A2', '--apply');
    assert.equal(add.status, 0, add.stderr);
    assert.ok(add.stdout.includes(`skip ${key}: close the active coordinator by hand`));
    assert.match(add.stdout, /must be archived by hand/);
    assert.deepEqual(f.called().map((c) => c.args?.[0] ?? c.codex), ['pause', 'wake-config', 'archive bound-only']);
    f.write(join(f.dir('d9'), 'wake-binding.json'), binding);
    const archived = f.run('stop', key);
    assert.doesNotMatch(archived.stdout, /archive Codex thread/);
    assert.match(archived.stdout, /add cannot identify this thread/);
  }
});

test('an unidentified Codex thread blocks add and requires hand archiving on stop, remove and handover', () => {
  const f = fixture();
  const key = batchKey('d9');
  f.batch('d9', { route: { alias: null, coordinator: 'x-d9c' }, display: unnamedCodex });
  const list = f.run('list');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /codex unknown, thread unknown/);
  const manual = /coordinator's Codex thread could not be identified and must be archived by hand/;
  const add = f.run('add', key, 'A2', '--apply');
  assert.ok(add.stdout.includes(`skip ${key}: `));
  assert.ok(add.stdout.includes(`use switch A2 --from codex --batch ${key} to preview a handover`));
  assert.match(add.stdout, manual);
  const move = ['switch', 'A2', '--from', 'codex', '--batch', key, '--stop-old'];
  for (const args of [['stop', key], ['remove', key], move, [...move, '--apply'], ['remove', key, '--apply']]) {
    const r = f.run(...args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, manual);
    assert.doesNotMatch(r.stdout, /archive Codex thread|codex archive/);
  }
  assert.deepEqual(f.called().map((c) => c.args[0]), ['handover', 'pause']);
});

test('binding-only identification requires a thread ID, local host and checkout', () => {
  const f = fixture();
  const binding = { threadId: 'bound-thread', cwd: join(f.checkout, 'worktree'), host: hostname() };
  f.write(join(f.home, '.codex', 'session_index.jsonl'), '{"id":"unrelated","thread_name":null}\n');
  // A missing locator cannot match an index row with a null name.
  for (const [src, fields] of [
    ['d9', {}], ['d10', { host: 'example.invalid' }], ['d11', { cwd: f.checkout + '-other' }], ['d12', { threadId: [] }],
  ]) f.batch(src, { display: unnamedCodex, files: { 'wake-binding.json': { ...binding, ...fields } } });
  f.batch('d13', { route: { coordinator: 'x-d13c' }, files: { 'wake-binding.json': binding } });
  const list = f.run('list', '--json');
  assert.equal(list.status, 0, list.stderr);
  const { batches } = JSON.parse(list.stdout);
  const thread = (src) => batches.find((b) => b.batch === batchKey(src)).coordinator.thread;
  assert.deepEqual(thread('d9'), { id: 'bound-thread', archived: false });
  for (const src of ['d10', 'd11', 'd12']) assert.deepEqual(thread(src), { unknown: true });
  assert.deepEqual(thread('d13'), { id: 'bound-thread', archived: false });
});

test('add skips a wake-bound thread when the display agent is null', () => {
  const f = fixture();
  const key = batchKey('d14');
  const binding = { threadId: '00000000-0000-4000-8000-000000000014', cwd: f.checkout, host: hostname() };
  f.batch('d14', { route: { coordinator: 'x-d14c' }, display: { agent: null, label: null, accountDir: null } });
  assert.equal(listed(f, 'd14').thread, null);
  const file = join(f.dir('d14'), 'wake-binding.json');
  f.write(file, { ...binding, host: 'example.invalid' });
  assert.equal(listed(f, 'd14').thread, null);
  f.write(file, binding);
  const advice = `Codex thread ${binding.threadId} is still open: close it yourself`;
  const add = f.run('add', key, 'A2', '--apply');
  assert.equal(add.status, 0, add.stderr);
  assert.ok(add.stdout.includes(advice), add.stdout);
  const stop = f.run('stop', key).stdout;
  assert.ok(stop.includes(advice));
  assert.doesNotMatch(stop, /add cannot identify/);
  assert.ok(f.run('list').stdout.includes(`unknown coordinator agent, session not recorded, thread ${binding.threadId}`));
  f.write(join(f.home, '.codex', 'archived_sessions', `${binding.threadId}.jsonl`), '');
  assert.ok(f.run('list').stdout.includes(`thread ${binding.threadId} (archived)`));
  const archived = f.run('add', key, 'A2', '--apply');
  assert.ok(archived.stdout.includes(`skip ${key}: `), archived.stdout);
  assert.match(archived.stdout, /close it yourself because no coordinator display record identifies the agent/);
  assert.deepEqual(f.called(), []);
});

test('duplicate Codex names need the local wake binding to choose a thread for this batch', () => {
  const f = fixture();
  const other = 'example-org/other-repo/d2';
  f.batch(other, { settings: { cwd: f.checkout + '-other' }, route: { alias: 'A1', coordinator: 'x-d2c' },
    display: { agent: 'codex', locator: 'x-d2c', accountDir: null } });
  const index = join(f.home, '.codex', 'session_index.jsonl');
  const first = '{"id":"t-1","thread_name":"x-d2c"}\n';
  const second = '{"id":"t-2","thread_name":"x-d2c"}\n';
  const binding = { threadId: 't-1', cwd: f.checkout, host: hostname() };
  // Even a single indexed thread might be the other batch's.
  for (const bad of [{}, { ...binding, host: 'example.invalid' }, { ...binding, cwd: f.checkout + '-other' }, { ...binding, threadId: 'unlisted' }]) {
    f.write(join(f.dir('d2'), 'wake-binding.json'), bad);
    const r = f.run('remove', batchKey('d2'), '--apply');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /ambiguous Codex thread/);
    assert.deepEqual(f.called(), []);
  }
  f.write(join(f.dir('d2'), 'wake-binding.json'), binding);
  assert.match(f.run('stop', batchKey('d2')).stdout, /add cannot identify this thread/);
  f.write(index, first + second);
  f.write(join(f.dir(other), 'summary.json'), {});
  f.write(join(f.dir('d2'), 'wake-binding.json'), {});
  assert.match(f.run('list').stdout, /ambiguous Codex thread/);
  for (const flags of [[], ['--apply']]) {
    const move = f.run('switch', 'A2', '--from', 'codex', '--stop-old', ...flags);
    assert.equal(move.status, 0, move.stderr);
    assert.match(move.stdout, /The coordinator's Codex thread could not be identified and must be archived by hand\./);
    assert.doesNotMatch(move.stdout, /codex archive/);
  }
  assert.deepEqual(f.called().map((call) => call.args?.[0]), ['handover']);
  assert.match(f.run('add', batchKey('d2'), 'A2').stdout, /ambiguous Codex thread/);
  f.write(index, first);
  f.write(join(f.dir('d2'), 'wake-binding.json'), { ...binding, threadId: 'unlisted' });
  assert.match(f.run('remove', batchKey('d2')).stdout, /ambiguous Codex thread/);
  f.write(index, second + first);
  f.write(join(f.dir('d2'), 'wake-binding.json'), binding);
  const stop = f.run('stop', batchKey('d2'), '--apply');
  assert.equal(stop.status, 0, stop.stderr);
  assert.match(stop.stdout, /add cannot identify this thread/);
  assert.deepEqual(f.called().at(-1), { codex: 'archive t-1' });
});

test('two live matches prefer the recorded folder and its newest session', () => {
  const f = fixture();
  const name = 'x-i1c';
  f.listing(f.a1, [1, 2].map((startedAt) => session(f, name, { id: 'ours' + startedAt, startedAt, state: 'blocked' })));
  f.listing(f.a2, [session(f, name, { id: 'newest', startedAt: 3, state: 'blocked' })]);
  assert.equal(listed(f, 'i1').session.id, 'ours2');
  f.listing(f.a1, []);
  const moved = listed(f, 'i1');
  assert.equal(moved.account, 'A2');
  assert.deepEqual(moved.conflicts, ['account: recorded A1, session runs in A2']);
});

test('the codex source selects agents even when a Claude pool uses the same alias', () => {
  const f = fixture();
  f.batch('i8', { settings: { accounts: [{ alias: 'codex', dir: f.a1 }, { alias: 'A2', dir: f.a2 }] },
    route: { alias: 'codex', coordinator: 'x-i8c' }, display: { agent: 'claude', locator: 'x-i8c', accountDir: f.a1 } });
  assert.equal(f.run('switch', 'A2', '--from', 'codex', '--apply').status, 0);
  assert.deepEqual(f.called().map((x) => x.args[2]), [f.dir('d2')]);
});

test('bulk switch --from A1 hands over only the batches that call the source A1', () => {
  const f = fixture();
  f.batch('i8', { settings: { accounts: [{ alias: 'A3', dir: f.a1 }, { alias: 'A2', dir: f.a2 }] },
    route: { alias: 'A3', coordinator: 'x-i8c' }, display: { agent: 'claude', locator: 'x-i8c', accountDir: f.a1 } });
  const r = f.run('switch', 'A2', '--from', 'A1', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.called().map((x) => x.args[2]).sort(), ['i1', 'i6', 'i7'].map(f.dir));
});

test('b runs an owner-safe subcommand with the batch\'s helper and refuses the rest', () => {
  const f = fixture();
  const older = f.helpers['0.9.9'];
  f.write(older.replace(f.a2, f.a1), readFileSync(older, 'utf8'));
  const r = f.run('b', 'x-i1c', 'status');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /registry:/);
  assert.deepEqual(f.called(), [{ version: '0.10.0', args: ['status', '--batch', f.dir('i1')], caller: f.a1 }]);
  const refused = f.run('b', 'x-i1c', 'launch');
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /b runs only status, pause, resume, clear, start; ask the coordinator to run launch/);
  assert.equal(f.called().length, 1);
  assert.equal(f.run('stop', 'x-i7c', '--apply').status, 0);
  assert.equal(f.called().at(-1).version, '0.9.9');
  f.batch('i1', { settings: { accounts: [{ alias: 'A2', dir: f.a2 }, { alias: 'A1', dir: f.a1 }] } });
  assert.equal(f.run('b', 'x-i1c', 'status').status, 0);
  assert.equal(f.called().at(-1).version, '0.10.0');
});

test('attach opens the coordinator\'s background session from its account', () => {
  const f = fixture();
  assert.equal(f.run('attach', 'example-org/example-repo/i1').status, 0);
  assert.deepEqual(f.called(), [{ attach: 's1', caller: f.a1 }]);
  assert.match(f.run('attach', 'example-org/example-repo/d2').stdout, /Codex coordinator x-d2c: codex resume t-1/);
  const gone = f.run('attach', 'example-org/example-repo/i7');
  assert.equal(gone.status, 1);
  assert.match(gone.stdout, /no running background session found for x-i7c; maybe x-i7d \(A1\)/);
  const sandboxed = fixture({ sandbox: true }).run('attach', 'example-org/example-repo/i1');
  assert.equal(sandboxed.status, 1);
  assert.match(sandboxed.stdout, /session listing unavailable/);
});

const startWarning = /no running coordinator was found\. Judgment events wait without one\./;

test('b start warns for a missing or unidentified coordinator and stays quiet for a running one', () => {
  const f = fixture();
  f.batch('i8', { files: { 'wake-binding.json': { threadId: 'bound-only', host: hostname(), cwd: f.checkout } } });
  for (const batch of ['x-i7c', batchKey('i8')]) {
    const missing = f.run('b', batch, 'start');
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stdout, startWarning);
  }
  assert.match(f.run('attach', batchKey('i8')).stdout, /no running background session found for its coordinator/);
  for (const batch of ['x-i1c', 'x-d2c']) {
    const running = f.run('b', batch, 'start');
    assert.equal(running.status, 0, running.stderr);
    assert.doesNotMatch(running.stdout, startWarning);
  }
});

test('attach and b start report unidentified, ambiguous and archived Codex threads', () => {
  const f = fixture();
  f.write(join(f.home, '.codex', 'archived_sessions', 't-1.jsonl'), '');
  for (const [state, ids] of [['unidentified', []], ['ambiguous', ['t-1', 't-2']], ['archived', ['t-1']]]) {
    f.write(join(f.home, '.codex', 'session_index.jsonl'), ids.map((id) => JSON.stringify({ id, thread_name: 'x-d2c' })).join('\n'));
    const attach = f.run('attach', 'x-d2c');
    assert.equal(attach.status, 1, attach.stdout);
    assert.doesNotMatch(attach.stdout, /codex resume/);
    assert.ok(attach.stdout.includes(`Codex coordinator thread is ${state}`), attach.stdout);
    const start = f.run('b', 'x-d2c', 'start');
    assert.equal(start.status, 0, start.stderr);
    assert.match(start.stdout, startWarning);
  }
});

test('b and attach return status 1 when their child fails', () => {
  const busy = fixture({ retryErrors: ['lease-held'] }).run('b', 'x-i1c', 'start');
  assert.match(busy.stdout, /lease-held/);
  assert.equal(busy.status, 1);
  const f = fixture({ claudeActionExit: 17 });
  assert.equal(f.run('attach', 'x-i1c').status, 1);
  assert.deepEqual(f.called(), [{ attach: 's1', caller: f.a1 }]);
});
