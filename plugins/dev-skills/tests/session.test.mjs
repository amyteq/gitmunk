import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stubBin, tempDir, withPath } from '../skills/dev-batch/scripts/test-helpers.mjs';

const cli = fileURLToPath(new URL('../scripts/session.mjs', import.meta.url));
const prompt = '--literal\n"quoted" $(touch SENTINEL) `cmd` & | ;\r\n';
const nameArgs = ['name', '--abbr', 'er', '--stage', 'review', '--issue', '41', '--pr', '52'];

function fixture(t) {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, 'selected checkout');
  const account = join(root, 'review profile');
  mkdirSync(checkout);
  mkdirSync(account);
  const promptFile = join(root, 'approved prompt');
  writeFileSync(promptFile, prompt);
  const env = { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: root, PATH: withPath(root),
    STUB_LOG: join(root, 'calls'), STUB_FIXTURE: join(root, 'replies.json'), DEV_SKILLS_CONFIG: join(root, 'settings.json'),
    DEV_BATCH_ACCOUNTS: '' };
  writeFileSync(env.DEV_SKILLS_CONFIG, JSON.stringify({ 'dev-batch': { accounts: [root, { alias: 'review', dir: account }] } }));
  const reply = (data) => writeFileSync(env.STUB_FIXTURE, JSON.stringify(data));
  reply({});
  stubBin(root, 'claude', `
const fx = fixture();
if (argv.join(' ') === 'auth status --json') {
  console.log(JSON.stringify(fx.auth ?? { loggedIn: true }));
} else if (argv[0] === 'agents') {
  const listing = fx.inventory?.[env.CLAUDE_CONFIG_DIR] ?? [];
  if (listing === 'unavailable') process.exit(2);
  console.log(JSON.stringify(listing));
} else if (argv[0] === '--bg') {
  console.log(fx.receipt ?? 'backgrounded · \\x1b[36m1234abcd\\x1b[0m · er-pr52');
  process.exitCode = fx.exit ?? 0;
} else process.exitCode = 1;`);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8' });
  const calls = () => existsSync(env.STUB_LOG) ? readFileSync(env.STUB_LOG, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const launch = (target = 'review', name = 'er-pr52', ...extra) => run('launch', '--name', name, '--account', target,
    '--cwd', checkout, '--prompt-file', promptFile, ...extra);
  return { root, env, account, checkout, promptFile, run, launch, calls, reply };
}

// The first text is refused with the exact one-line message and no Claude call; the second launches unchanged.
function refusesThenLaunches(f, refused, message, accepted) {
  // A deprecated alias makes every settings read print a warning, so a late refusal would not be alone on stderr.
  writeFileSync(f.env.DEV_SKILLS_CONFIG, JSON.stringify({ 'dev-batch': { accounts: [f.root, { alias: 'review', dir: f.account }], implement: 'claude' } }));
  writeFileSync(f.promptFile, refused);
  const r = f.launch();
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `${message}\n`);
  assert.deepEqual(f.calls(), []);
  writeFileSync(f.promptFile, accepted);
  assert.equal(f.launch().status, 0);
  assert.deepEqual(f.calls().map((c) => c.argv[0]), ['auth', '--bg']);
  assert.equal(f.calls().at(-1).argv.at(-1), accepted);
}

test('launch refuses a /goal condition over 4000 UTF-16 units before any Claude call', (t) => {
  // Each é is one UTF-16 unit and two bytes; the trailing newline is trimmed from the condition.
  const goal = (units) => `/goal ${'é'.repeat(units)}\n`;
  for (const units of [4000, 4001]) assert.equal(goal(units).slice('/goal '.length).trim().length, units);
  refusesThenLaunches(fixture(t), goal(4001), 'the /goal condition is 4001 characters; Claude Code takes at most 4000', goal(4000));
});

test('launch refuses a prompt of 131072 bytes before any Claude call', (t) => {
  // The byte order mark is one UTF-16 unit and three bytes, and keeps the /goal check off this prompt.
  const sized = (bytes) => `﻿/goal ${'x'.repeat(bytes - 9)}`;
  for (const bytes of [131071, 131072]) assert.equal(Buffer.byteLength(sized(bytes)), bytes);
  refusesThenLaunches(fixture(t), sized(131072), 'the prompt is 131072 bytes; one command-line argument takes at most 131071', sized(131071));
});

test('name checks all configured accounts and any supplied ledger or attempt names', (t) => {
  const f = fixture(t);
  assert.equal(f.run(...nameArgs).stdout, 'er-pr52\n');
  f.reply({ inventory: { [f.root]: [{ name: 'er-pr52' }], [f.account]: [{ name: 'er-pr522' }] } });
  assert.equal(f.run(...nameArgs).stdout, 'er-pr523\n');
  assert.equal(f.run(...nameArgs, '--taken', 'er-pr523', '--taken', 'er-pr524').stdout, 'er-pr525\n');
  assert.deepEqual(f.calls().map((c) => c.env.CLAUDE_CONFIG_DIR), Array(3).fill([f.root, f.account]).flat());
  assert.ok(f.calls().every((c) => c.argv.join(' ') === 'agents --json --all'));
});

test('name refuses an unavailable or unreadable inventory even when another account answered', (t) => {
  const f = fixture(t);
  for (const listing of ['unavailable', {}, [{}]]) {
    f.reply({ inventory: { [f.account]: listing } });
    const r = f.run(...nameArgs);
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /list sessions for review/);
  }
  assert.ok(f.calls().every((c) => c.argv[0] === 'agents'));
});

test('name and launch use the discovered shared pool until the batch overrides it', (t) => {
  const f = fixture(t);
  delete f.env.DEV_SKILLS_CONFIG;
  f.env.XDG_CONFIG_HOME = f.root;
  const dir = join(f.root, 'gitmunk');
  mkdirSync(dir);
  const settings = { accounts: [{ alias: 'review', dir: f.account }] };
  const file = join(dir, 'dev-skills.json');
  writeFileSync(file, JSON.stringify(settings));
  f.reply({ inventory: { [f.account]: [{ name: 'er-pr52' }] } });
  assert.equal(f.run(...nameArgs).stdout, 'er-pr522\n');
  assert.equal(f.launch('review', 'er-pr522').status, 0);
  settings['dev-batch'] = { accounts: [{ alias: 'review', dir: f.root }] };
  writeFileSync(file, JSON.stringify(settings));
  assert.equal(f.run(...nameArgs).stdout, 'er-pr52\n');
  assert.equal(f.launch().status, 0);
  assert.deepEqual(f.calls().map((call) => call.env.CLAUDE_CONFIG_DIR), [f.account, f.account, f.account, f.root, f.root, f.root]);
});

test('name uses the source issue for a coordinator', (t) => {
  const f = fixture(t);
  const r = f.run('name', '--abbr', 'er', '--stage', 'coordinator', '--issue', '41');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'er-i41c\n');
});

test('a discussion coordinator receives the next free source name on both Claude launch flags', (t) => {
  const f = fixture(t);
  const args = ['name', '--abbr', 'er', '--stage', 'coordinator', '--discussion', '34'];
  assert.equal(f.run(...args).stdout, 'er-d34c\n');
  const r = f.run(...args, '--taken', 'er-d34c');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'er-d34c2');
  assert.equal(f.launch('review', r.stdout.trim()).status, 0);
  const { argv } = f.calls().at(-1);
  for (const flag of ['--name', '--remote-control']) assert.equal(argv[argv.indexOf(flag) + 1], 'er-d34c2');
});

test('launch uses a configured alias or an explicit directory with one literal prompt argument', (t) => {
  const f = fixture(t);
  for (const target of ['review', f.account]) {
    const r = f.launch(target, 'er-pr52', '--model', 'opus', '--effort', 'high');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { name: 'er-pr52', session: '1234abcd' });
  }
  assert.deepEqual(f.calls().map((c) => c.argv[0]), ['auth', '--bg', 'auth', '--bg']);
  for (const c of f.calls()) {
    assert.equal(c.cwd, f.checkout);
    assert.equal(c.env.CLAUDE_CONFIG_DIR, f.account);
    if (c.argv[0] === 'auth') continue;
    assert.deepEqual(c.argv, ['--bg', '--name', 'er-pr52', '--model', 'opus', '--effort', 'high', '--autocompact', '320k', '--remote-control', 'er-pr52', '--', prompt]);
  }
  assert.equal(existsSync(join(f.checkout, 'SENTINEL')), false);
});

test('the environment account mapping overrides the file and model and effort may be omitted', (t) => {
  const f = fixture(t);
  f.env.DEV_BATCH_ACCOUNTS = JSON.stringify([{ alias: 'review', dir: f.root }]);
  const r = f.launch('review', 'er-d8c10');
  assert.equal(r.status, 0, r.stderr);
  const c = f.calls().at(-1);
  assert.equal(c.env.CLAUDE_CONFIG_DIR, f.root);
  assert.deepEqual(c.argv, ['--bg', '--name', 'er-d8c10', '--autocompact', '320k', '--remote-control', 'er-d8c10', '--', prompt]);
});

test('invalid stage, PR, alias and manual name fail before invoking Claude', (t) => {
  const f = fixture(t);
  for (const [r, message] of [
    [f.run(...nameArgs.slice(0, -2)), /--pr/],
    [f.run('name', '--abbr', 'er', '--issue', '41', '--stage', 'publish'), /unknown stage/],
    [f.launch('A9'), /Unknown account alias: A9/],
    ...['scheduled-check', 'er-i0a', 'er-i1a1', 'er-d2r', 'er-pr3m01'].map((name) => [f.launch('review', name), /canonical batch/]),
  ]) {
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, message);
  }
  assert.deepEqual(f.calls(), []);
});

test('launch checks the resolved account login before starting a session', (t) => {
  const f = fixture(t);
  f.env.DEV_BATCH_ACCOUNTS = JSON.stringify([f.root, f.account]);
  for (const [target, auth] of [['A2', { loggedIn: false }], [f.account, { loggedIn: 'true' }], ['A2', {}]]) {
    f.reply({ auth });
    const r = f.launch(target);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes(target), r.stderr);
    assert.match(r.stderr, /log.*in/i);
  }
  assert.deepEqual(f.calls().map((c) => [c.argv, c.env.CLAUDE_CONFIG_DIR]),
    Array(3).fill([['auth', 'status', '--json'], f.account]));
  writeFileSync(join(f.account, 'dev-batch-usage.json'), JSON.stringify({
    five_hour: { used_percentage: 100 }, seven_day: { used_percentage: 100 },
  }));
  f.reply({ auth: { loggedIn: true, apiProvider: 'metered' } });
  assert.equal(f.launch('A2').status, 0);
  assert.equal(f.calls().at(-1).env.CLAUDE_CONFIG_DIR, f.account);
});

test('failed or unidentified launches print no success receipt and never launch twice', (t) => {
  const f = fixture(t);
  const failures = [{ exit: 2 }, { receipt: 'diagnostic hash 1234abcd' }, { receipt: '' },
    { receipt: 'note: resumed as a copy\nbackgrounded · 1234abcd' },
    { receipt: 'backgrounded · 1234abcd\nbackgrounded · aaaabbbb' }];
  for (const [index, failure] of failures.entries()) {
    f.reply(failure);
    const r = f.launch();
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, '');
    assert.ok(r.stderr.trim());
    assert.equal(f.calls().filter((c) => c.argv[0] === '--bg').length, index + 1);
  }
});
