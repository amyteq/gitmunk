import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const script = new URL('./coordinators.mjs', import.meta.url).pathname;

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'coordinators-'));
  const a1 = join(home, 'a1');
  const a2 = join(home, 'a2');
  const calls = join(home, 'calls.log');
  const write = (file, value) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const helpers = {};
  for (const version of ['0.9.9', '0.10.0']) { // the newer version must win over the longer string
    helpers[version] = join(a2, 'plugins', 'cache', 'm', 'dev-skills', version, 'skills', 'dev-batch', 'scripts', 'batch.mjs');
    write(helpers[version], `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ version: '${version}', args: process.argv.slice(2), caller: process.env.CLAUDE_CONFIG_DIR }) + '\\n');
console.log(JSON.stringify({ handedOver: 'A2', session: 'next-c2' }));`);
  }
  write(join(home, 'bin', 'claude'), `#!/bin/sh
if [ "$1" = agents ]; then
  if [ "$CLAUDE_CONFIG_DIR" = "${a1}" ]; then echo '[{"id":"s1","name":"x-i1c","state":"blocked","startedAt":1},{"id":"s6","name":"x-i6c","state":"working"},{"id":"s7","name":"x-i7d","state":"blocked","cwd":"/co/i7"},{"id":"s8","name":"x-i7e","state":"blocked","cwd":"/elsewhere"}]'
  else echo '[{"id":"s6old","name":"x-i6c","state":"stopped","startedAt":9}]'; fi
else echo "{\\"stop\\":\\"$2\\",\\"caller\\":\\"$CLAUDE_CONFIG_DIR\\"}" >> "${calls}"; fi
`);
  write(join(home, 'bin', 'codex'), `#!/bin/sh
echo "{\\"codex\\":\\"$1 $2\\"}" >> "${calls}"
`);
  chmodSync(join(home, 'bin', 'claude'), 0o755);
  chmodSync(join(home, 'bin', 'codex'), 0o755);
  write(join(home, '.codex', 'session_index.jsonl'), '{"id":"t-1","thread_name":"x-d2c"}\n');
  const both = [{ alias: 'A1', dir: '~/a1' }, { alias: 'A2', dir: a2 }];
  const dir = (src) => join(home, 'state', 'dev-batch', 'own', 'repo', src);
  const batch = (src, { settings = {}, route, display, finished, files = {} } = {}) => {
    write(join(dir(src), 'settings.json'), { accounts: both, paused: false, ...settings });
    if (route) write(join(dir(src), 'coordinator.json'), route);
    if (display) write(join(dir(src), 'coordinator-display.json'), { identity: display });
    if (finished) write(join(dir(src), 'summary.json'), {});
    for (const [name, value] of Object.entries(files)) write(join(dir(src), name), value);
  };
  batch('i1', { route: { alias: 'A1', coordinator: 'x-i1c' }, display: { agent: 'claude', locator: 'x-i1c', accountDir: a1 } });
  batch('d2', { route: { alias: 'Codex', coordinator: 'x-d2c' }, display: { agent: 'codex', label: 'x-d2c' }, files: { 'wake-binding.json': {} } });
  batch('i3', { settings: { paused: true }, route: { alias: 'Codex', coordinator: 'old-f' }, display: { agent: 'claude', label: 'new-g', accountDir: a1 } });
  batch('i4', { route: { alias: 'A1', coordinator: 'done-c' }, finished: true });
  batch('i5', { settings: { accounts: [{ alias: 'A1', dir: a1 }] }, route: { alias: 'A1', coordinator: 'x-i5c' } });
  batch('i6', { route: { alias: 'A2', coordinator: 'x-i6c' }, display: { agent: 'claude', locator: 'x-i6c', accountDir: null } });
  batch('i7', { settings: { cwd: '/co/i7' }, route: { alias: 'A1', coordinator: 'x-i7c' } });
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: {
    ...process.env, HOME: home, XDG_STATE_HOME: join(home, 'state'), CODEX_HOME: '', PATH: `${join(home, 'bin')}:${process.env.PATH}` } });
  const called = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { home, a1, a2, helpers, run, called, dir };
}

test('list writes one registry entry per unfinished batch and names every disagreement', () => {
  const f = fixture();
  const r = f.run('list', '--json');
  assert.equal(r.status, 0, r.stderr);
  const { batches } = JSON.parse(readFileSync(join(f.home, 'state', 'dev-batch', 'coordinators.json'), 'utf8'));
  const by = Object.fromEntries(batches.map((b) => [b.batch, b.coordinator]));
  assert.deepEqual(Object.keys(by).sort(), ['own/repo/d2', 'own/repo/i1', 'own/repo/i3', 'own/repo/i5', 'own/repo/i6', 'own/repo/i7']);
  assert.deepEqual(by['own/repo/i1'].session, { account: 'A1', dir: f.a1, id: 's1', state: 'blocked' });
  assert.deepEqual(by['own/repo/d2'].thread, { id: 't-1', archived: false });
  assert.equal(by['own/repo/i3'].name, 'new-g');
  assert.equal(by['own/repo/i3'].account, 'A1');
  assert.equal(by['own/repo/i3'].conflicts.length, 2);
  // the live session in A1 beats the recorded A2 and its stopped namesake there
  assert.equal(by['own/repo/i6'].account, 'A1');
  assert.deepEqual(by['own/repo/i6'].conflicts, ['account: recorded A2, session runs in A1']);
  assert.deepEqual(by['own/repo/i7'].candidates.map((x) => x.name), ['x-i7d']);
});

test('switch without --apply only plans Claude coordinators of other accounts', () => {
  const f = fixture();
  const r = f.run('switch', 'A2');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /plan own\/repo\/i1: claude coordinator x-i1c \(A1\) -> A2/);
  assert.doesNotMatch(r.stdout, /own\/repo\/d2/);
  assert.match(r.stdout, /skip own\/repo\/i3: paused by the owner/);
  assert.match(r.stdout, /skip own\/repo\/i5: A2 is not in this batch's accounts \(A1\)/);
  assert.match(r.stdout, /plan own\/repo\/i6: claude coordinator x-i6c \(A1\) -> A2/);
  assert.deepEqual(f.called(), []);
});

test('switch --apply hands over from the old account with the newest helper and stops the idle old session', () => {
  const f = fixture();
  const r = f.run('switch', 'A2', '--batch', 'own/repo/i1', '--stop-old', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.called(), [
    { version: '0.10.0', args: ['handover', '--batch', f.dir('i1'), '--acct', 'A2'], caller: f.a1 },
    { stop: 's1', caller: f.a1 },
  ]);
  assert.match(r.stdout, /new coordinator next-c2 in A2/);
});

test('switch --from codex moves a Codex coordinator to a Claude account', () => {
  const f = fixture();
  const r = f.run('switch', 'A2', '--from', 'codex', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.called().map((c) => c.args[2]), [f.dir('d2')]);
  assert.match(r.stdout, /old Codex thread left open: codex archive t-1/);
});

test('add starts a coordinator only for a batch whose coordinator is gone', () => {
  const f = fixture();
  assert.match(f.run('add', 'x-i1c', 'A2', '--apply').stdout, /skip own\/repo\/i1: x-i1c still runs in A1: use switch/);
  const r = f.run('add', 'own/repo/i3', 'A2', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /the batch stays paused/);
  assert.deepEqual(f.called(), [{ version: '0.10.0', args: ['handover', '--batch', f.dir('i3'), '--acct', 'A2'], caller: f.a1 }]);
  assert.equal(f.run('add', 'own/repo/nope', 'A2', '--apply').status, 1);
});

test('stop pauses, stops the loop with its own helper, turns off the wake and stops the coordinator', async (t) => {
  const f = fixture();
  const loop = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', f.helpers['0.9.9'], 'run', '--batch', f.dir('i1')]);
  t.after(() => loop.kill());
  await new Promise((done) => loop.once('spawn', done));
  writeFileSync(join(f.dir('i1'), 'lease.json'), JSON.stringify({ pid: loop.pid }));
  const r = f.run('stop', 'x-i1c', 'own/repo/d2', '--apply');
  assert.equal(r.status, 0, r.stderr);
  const step = (c) => (c.args ? [c.version, c.args[0], c.args[2].slice(-2), ...c.args.slice(3)].join(' ') : c.stop ? `stop ${c.stop}` : c.codex);
  assert.deepEqual(f.called().map(step), [
    '0.9.9 pause i1', '0.9.9 stop i1', 'stop s1',
    '0.10.0 pause d2', '0.10.0 wake-config d2 --off', 'archive t-1',
  ]);
});

test('remove stops the batch and moves its state out of dev-batch\'s view', () => {
  const f = fixture();
  const plan = f.run('remove', 'own/repo/i6');
  assert.match(plan.stdout, /plan remove own\/repo\/i6\n {2}x-i6c is working: stop it later[^\n]*\n {2}pause the batch\n {2}move the state to /);
  assert.deepEqual(f.called(), []);
  const r = f.run('remove', 'own/repo/i6', '--apply');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.called(), [{ version: '0.10.0', args: ['pause', '--batch', f.dir('i6')], caller: f.a1 }]);
  assert.ok(!existsSync(f.dir('i6')));
  assert.ok(existsSync(join(f.home, 'state', 'dev-batch-removed', 'own', 'repo', 'i6', 'settings.json')));
  assert.doesNotMatch(f.run('list').stdout, /own\/repo\/i6/);
});
