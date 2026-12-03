// Tests for the installer. They never reach a real claude, codex or npm: every run gets a PATH that holds only
// stub programs, and HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and the working directory are temporary folders.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CODEX_ROOT_LATER, USAGE, main, plan, settingsFile } from './gitmunk.mjs';

const BIN = fileURLToPath(new URL('./gitmunk.mjs', import.meta.url));
const BETA = 'https://raw.githubusercontent.com/amyteq/gitmunk/develop/channels/beta/.claude-plugin/marketplace.json';
const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

// A stub logs its argv as one JSON line; `codex plugin list --json` lists dev-skills once `codex plugin add` ran.
// STUB_FAIL names one command line that exits 7.
function stubSource(name) {
  return `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const argv = [${JSON.stringify(name)}, ...process.argv.slice(2)];
const state = process.env.STUB_STATE;
fs.appendFileSync(path.join(state, 'calls.log'), JSON.stringify(argv) + '\\n');
const line = argv.join(' ');
const installed = path.join(state, 'codex-installed');
if (line === 'codex plugin list --json') {
  fs.writeSync(1, JSON.stringify({ installed: fs.existsSync(installed) ? [{ pluginId: 'dev-skills@gitmunk', version: '0.2.0', installed: true }] : [] }));
}
if (line.startsWith('claude plugin install ') && process.env.STUB_CLAUDE_SETTINGS) {
  const file = process.env.STUB_CLAUDE_SETTINGS;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  fs.writeFileSync(file, JSON.stringify({ ...data, fromPluginInstall: true, model: 'existing' }));
}
if (line === 'codex plugin add dev-skills@gitmunk') fs.writeFileSync(installed, '');
process.exit(line === process.env.STUB_FAIL ? 7 : 0);
`;
}

function sandbox({ stubs = ['claude', 'codex', 'npm'], codexHome = 'codex' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gitmunk-installer-'));
  roots.push(root);
  const dirs = { bin: join(root, 'bin'), state: join(root, 'state'), home: join(root, 'home'), cwd: join(root, 'project') };
  Object.values(dirs).forEach((dir) => mkdirSync(dir));
  for (const name of stubs) writeFileSync(join(dirs.bin, name), stubSource(name), { mode: 0o755 });
  const env = {
    PATH: dirs.bin,
    HOME: dirs.home,
    CLAUDE_CONFIG_DIR: join(dirs.home, 'claude'),
    CODEX_HOME: join(dirs.home, codexHome),
    STUB_STATE: dirs.state,
  };
  const output = [];
  const errors = [];
  return {
    ...dirs,
    env,
    output,
    errors,
    codexRoot: join(env.CODEX_HOME, 'plugins', 'cache', 'gitmunk', 'dev-skills', '0.2.0'),
    calls() {
      const log = join(dirs.state, 'calls.log');
      return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    },
    run(argv, io = {}) {
      return main(argv, { env, cwd: dirs.cwd, isTTY: false, out: (line) => output.push(line), err: (line) => errors.push(line), ...io });
    },
  };
}

function cliOutput(box, args) {
  const file = join(box.state, 'stdout.txt');
  const fd = openSync(file, 'w');
  try {
    const result = spawnSync(process.execPath, [BIN, ...args], { env: box.env, cwd: box.cwd, stdio: ['ignore', fd, 'inherit'] });
    assert.equal(result.status, 0, result.error?.message);
  } finally {
    closeSync(fd);
  }
  return readFileSync(file, 'utf8');
}

const LIST = ['codex', 'plugin', 'list', '--json'];
const header = (box) => box.output.find((line) => line.startsWith('gitmunk installer:'));
const stableUser = (box) => [
  ['claude', 'plugin', 'marketplace', 'add', 'amyteq/gitmunk#main', '--scope', 'user'],
  ['claude', 'plugin', 'install', 'dev-skills@gitmunk', '--scope', 'user'],
  ['codex', 'plugin', 'marketplace', 'add', 'amyteq/gitmunk', '--ref', 'main'],
  ['codex', 'plugin', 'add', 'dev-skills@gitmunk'],
  LIST,
  ['npm', 'ci', '--prefix', box.codexRoot],
];
const argvOf = (steps) => steps.map((step) => step.argv ?? ['set', step.file, step.key]);

// AC1
test('AC1(a) package.json maps bin gitmunk, is private and has no version or dependencies', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.bin, { gitmunk: 'bin/gitmunk.mjs' });
  assert.equal(pkg.private, true);
  for (const key of ['version', 'dependencies', 'devDependencies']) assert.equal(key in pkg, false, key);
});

test('AC1(b) --help exits 0 and lists every flag', () => {
  const box = sandbox();
  const help = cliOutput(box, ['--help']);
  for (const flag of ['--channel', '--scope', '--agents', '--with-hooks', '--settings', '--lovable', '--ask-callers', '--yes', '--dry-run', '--help']) assert.match(help, new RegExp(`${flag}\\b`));
  assert.deepEqual(box.calls(), []);
});

// AC2
test('AC2(a) defaults: stable, user, every agent found', async () => {
  const box = sandbox();
  assert.equal(await box.run(['--dry-run', '--yes']), 0);
  assert.equal(header(box), 'gitmunk installer: channel stable, scope user, agents claude, codex');
});

test('AC2(b) only the agents found on PATH', async () => {
  const claudeOnly = sandbox({ stubs: ['claude'] });
  assert.equal(await claudeOnly.run(['--dry-run', '--yes']), 0);
  assert.equal(header(claudeOnly), 'gitmunk installer: channel stable, scope user, agents claude');
  const codexOnly = sandbox({ stubs: ['codex'] });
  assert.equal(await codexOnly.run(['--dry-run', '--yes']), 0);
  assert.equal(header(codexOnly), 'gitmunk installer: channel stable, scope user, agents codex');
});

test('AC2(c) neither CLI found: non-zero, names both, runs nothing', async () => {
  const box = sandbox({ stubs: [] });
  assert.notEqual(await box.run(['--dry-run', '--yes']), 0);
  assert.match(box.errors.join('\n'), /claude.*codex/s);
  assert.deepEqual(box.calls(), []);
});

test('AC2(d) a chosen agent missing from PATH: non-zero, runs nothing', async () => {
  const box = sandbox({ stubs: ['claude'] });
  assert.notEqual(await box.run(['--agents', 'codex', '--yes']), 0);
  assert.match(box.errors.join('\n'), /codex/);
  assert.deepEqual(box.calls(), []);
});

test('AC2(e) bad values and unknown flags: exit 2 with usage, nothing run', async () => {
  for (const argv of [['--channel', 'nightly'], ['--scope', 'global'], ['--agents', 'foo'], ['--agents', ''], ['--force'], ['extra']]) {
    const box = sandbox();
    assert.equal(await box.run([...argv, '--yes']), 2, argv.join(' '));
    assert.ok(box.errors.join('\n').includes(USAGE), argv.join(' '));
    assert.deepEqual(box.calls(), [], argv.join(' '));
  }
});

test('AC2(f) no --yes while stdin is not a TTY: non-zero, names --yes, nothing run', async () => {
  const box = sandbox();
  assert.notEqual(await box.run(['--dry-run']), 0);
  assert.match(box.errors.join('\n'), /--yes/);
  assert.deepEqual(box.calls(), []);
});

test('AC2(g) and AC5(a) scripted answers: four defaults, one confirmation', async () => {
  const box = sandbox();
  const questions = [];
  const answers = ['', '', '', '', 'y'];
  const prompt = async (question) => {
    questions.push(question);
    // The whole plan is printed before the confirmation, and no install step has run yet.
    if (question.startsWith('Run these')) {
      assert.ok(box.output.includes('Plan:'));
      assert.deepEqual(box.calls(), [LIST]);
    }
    return answers.shift();
  };
  assert.equal(await box.run([], { prompt, isTTY: true }), 0);
  assert.equal(questions.length, 5);
  assert.equal(questions.filter((q) => q.startsWith('Run these')).length, 1);
  assert.deepEqual(box.calls(), [LIST, ...stableUser(box)]);
});

test('AC2(g) answering n at the confirmation runs nothing', async () => {
  const box = sandbox();
  const answers = ['', '', '', '', 'n'];
  assert.equal(await box.run([], { prompt: async () => answers.shift(), isTTY: true }), 0);
  assert.deepEqual(box.calls(), [LIST]);
  assert.ok(box.output.includes('Nothing changed.'));
});

test('AC5(a) flags skip the channel, scope and agents questions', async () => {
  const box = sandbox();
  const questions = [];
  const answers = ['', '', '', 'n'];
  const prompt = async (question) => (questions.push(question), answers.shift());
  assert.equal(await box.run(['--channel', 'beta', '--scope', 'local', '--agents', 'claude'], { prompt }), 0);
  assert.ok(questions.every((q) => !/^(Channel|Scope|Agents)/.test(q)));
  assert.deepEqual(questions.filter((q) => q.startsWith('Run these')), ['Run these 3 steps? [Y/n]: ']);
  assert.equal(answers.length, 0);
});

// AC3
for (const scope of ['user', 'project', 'local']) {
  const env = { HOME: '/h', CLAUDE_CONFIG_DIR: '/cfg' };
  test(`AC3(a) stable Claude Code steps at ${scope} scope`, () => {
    const { steps } = plan({ channel: 'stable', scope, agents: ['claude'], env, cwd: '/p' });
    assert.deepEqual(argvOf(steps), [
      ['claude', 'plugin', 'marketplace', 'add', 'amyteq/gitmunk#main', '--scope', scope],
      ['claude', 'plugin', 'install', 'dev-skills@gitmunk', '--scope', scope],
    ]);
  });

  test(`AC3(b) beta Claude Code steps at ${scope} scope`, () => {
    const file = { user: '/cfg/settings.json', project: '/p/.claude/settings.json', local: '/p/.claude/settings.local.json' }[scope];
    const { steps } = plan({ channel: 'beta', scope, agents: ['claude'], env, cwd: '/p' });
    assert.deepEqual(argvOf(steps), [
      ['claude', 'plugin', 'marketplace', 'add', BETA, '--scope', scope],
      ['claude', 'plugin', 'install', 'dev-skills@gitmunk-beta', '--scope', scope],
      ['set', file, 'dev-skills@gitmunk'],
    ]);
  });

  test(`AC3(c) --with-hooks adds dev-hooks at ${scope} scope`, () => {
    const stable = plan({ channel: 'stable', scope, agents: ['claude'], withHooks: true, env, cwd: '/p' });
    assert.deepEqual(argvOf(stable.steps).slice(1), [
      ['claude', 'plugin', 'install', 'dev-skills@gitmunk', '--scope', scope],
      ['claude', 'plugin', 'install', 'dev-hooks@gitmunk', '--scope', scope],
    ]);
    const beta = plan({ channel: 'beta', scope, agents: ['claude'], withHooks: true, env, cwd: '/p' });
    assert.deepEqual(argvOf(beta.steps).slice(1), [
      ['claude', 'plugin', 'install', 'dev-skills@gitmunk-beta', '--scope', scope],
      ['claude', 'plugin', 'install', 'dev-hooks@gitmunk-beta', '--scope', scope],
      ['set', settingsFile(scope, env, '/p'), 'dev-skills@gitmunk'],
      ['set', settingsFile(scope, env, '/p'), 'dev-hooks@gitmunk'],
    ]);
    for (const channel of ['stable', 'beta']) {
      const without = plan({ channel, scope, agents: ['claude', 'codex'], env, cwd: '/p' });
      assert.ok(!JSON.stringify(without.steps).includes('dev-hooks'), channel);
    }
  });
}

test('AC3(b) user settings fall back to ~/.claude when CLAUDE_CONFIG_DIR is unset', () => {
  assert.equal(settingsFile('user', { HOME: '/h' }, '/p'), join('/h', '.claude', 'settings.json'));
});

// AC4
test('AC4(a) stable Codex steps when dev-skills is not installed', () => {
  const { steps } = plan({ channel: 'stable', scope: 'user', agents: ['codex'] });
  assert.deepEqual(argvOf(steps), [
    ['codex', 'plugin', 'marketplace', 'add', 'amyteq/gitmunk', '--ref', 'main'],
    ['codex', 'plugin', 'add', 'dev-skills@gitmunk'],
    ['npm', 'ci', '--prefix', CODEX_ROOT_LATER],
  ]);
});

test('AC4(a) npm ci runs in the folder Codex reports after the add', async () => {
  const box = sandbox();
  assert.equal(await box.run(['--yes', '--agents', 'codex']), 0);
  assert.deepEqual(box.calls(), [LIST, ...stableUser(box).slice(2)]);
});

test('AC4(b) beta Codex steps use --ref develop', () => {
  const { steps } = plan({ channel: 'beta', scope: 'user', agents: ['codex'] });
  assert.deepEqual(steps[0].argv, ['codex', 'plugin', 'marketplace', 'add', 'amyteq/gitmunk', '--ref', 'develop']);
  assert.deepEqual(steps[1].argv, ['codex', 'plugin', 'add', 'dev-skills@gitmunk']);
});

test('AC4(c) and AC6(d) an installed dev-skills is not added again; npm ci only without node_modules', async () => {
  const box = sandbox();
  writeFileSync(join(box.state, 'codex-installed'), '');
  assert.equal(await box.run(['--yes', '--agents', 'codex']), 0);
  assert.deepEqual(box.calls(), [LIST, ['codex', 'plugin', 'marketplace', 'add', 'amyteq/gitmunk', '--ref', 'main'], ['npm', 'ci', '--prefix', box.codexRoot]]);

  const ready = sandbox();
  writeFileSync(join(ready.state, 'codex-installed'), '');
  mkdirSync(join(ready.codexRoot, 'node_modules'), { recursive: true });
  assert.equal(await ready.run(['--yes', '--agents', 'codex']), 0);
  assert.deepEqual(ready.calls(), [LIST, ['codex', 'plugin', 'marketplace', 'add', 'amyteq/gitmunk', '--ref', 'main']]);
});

test('AC4(d) project and local scope: no Codex step, one line on --scope user', async () => {
  for (const scope of ['project', 'local']) {
    const { steps, notes } = plan({ channel: 'stable', scope, agents: ['claude', 'codex'] });
    assert.ok(steps.every((step) => !step.argv || step.argv[0] !== 'codex' && step.argv[0] !== 'npm'), scope);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Codex.*per user.*--scope user/);
    const box = sandbox();
    assert.equal(await box.run(['--yes', '--scope', scope]), 0);
    assert.ok(box.calls().every(([program]) => program === 'claude'), scope);
    assert.ok(box.output.includes(notes[0]));
  }
});

test('AC4(e) --with-hooks adds no Codex step', () => {
  for (const channel of ['stable', 'beta']) {
    const plain = plan({ channel, scope: 'user', agents: ['codex'] });
    const hooks = plan({ channel, scope: 'user', agents: ['codex'], withHooks: true });
    assert.deepEqual(hooks, plain);
  }
});

// AC5
test('AC5(b) --dry-run runs no install command and writes no file', async () => {
  const box = sandbox();
  assert.equal(await box.run(['--dry-run', '--yes', '--channel', 'beta', '--with-hooks']), 0);
  assert.deepEqual(box.calls(), [LIST]);
  assert.equal(existsSync(join(box.env.CLAUDE_CONFIG_DIR, 'settings.json')), false);
  assert.ok(box.output.some((line) => line.includes(`set enabledPlugins["dev-hooks@gitmunk"] to false in ${join(box.env.CLAUDE_CONFIG_DIR, 'settings.json')}`)));
});

test('AC5(c) --yes runs the steps in plan order', async () => {
  const box = sandbox();
  assert.equal(await box.run(['--yes']), 0);
  assert.deepEqual(box.calls(), [LIST, ...stableUser(box)]);
  const planned = box.output.filter((line) => /^ {2}\d+\. /.test(line));
  assert.deepEqual(planned, [
    '  1. claude plugin marketplace add amyteq/gitmunk#main --scope user',
    '  2. claude plugin install dev-skills@gitmunk --scope user',
    '  3. codex plugin marketplace add amyteq/gitmunk --ref main',
    '  4. codex plugin add dev-skills@gitmunk',
    `  5. npm ci --prefix ${CODEX_ROOT_LATER}`,
  ]);
});

test('AC5(d) a failing step stops the run and names the command and its exit code', async () => {
  const box = sandbox();
  box.env.STUB_FAIL = 'claude plugin install dev-skills@gitmunk --scope user';
  assert.equal(await box.run(['--yes']), 1);
  assert.deepEqual(box.calls(), [LIST, ...stableUser(box).slice(0, 2)]);
  assert.match(box.errors.join('\n'), /claude plugin install dev-skills@gitmunk --scope user`? exited with 7/);
});

test('AC5(e) commands run without a shell: an argument with spaces and ; stays one argument', async () => {
  const box = sandbox({ codexHome: 'codex home; touch pwned' });
  assert.equal(await box.run(['--yes', '--agents', 'codex']), 0);
  assert.deepEqual(box.calls().at(-1), ['npm', 'ci', '--prefix', box.codexRoot]);
  assert.equal(existsSync(join(box.cwd, 'pwned')), false);
});

// AC6
const betaLocal = ['--yes', '--channel', 'beta', '--scope', 'local'];
const localFile = (box) => join(box.cwd, '.claude', 'settings.local.json');

test('AC6 a missing settings file is created with the stable ids set to false', async () => {
  const box = sandbox();
  assert.equal(await box.run([...betaLocal, '--with-hooks']), 0);
  assert.deepEqual(JSON.parse(readFileSync(localFile(box), 'utf8')), { enabledPlugins: { 'dev-skills@gitmunk': false, 'dev-hooks@gitmunk': false } });
});

test('AC6(a) a key already false leaves the file bytes unchanged', async () => {
  const box = sandbox();
  const text = '{"enabledPlugins":{"dev-skills@gitmunk":false},  "note": 1}';
  mkdirSync(join(box.cwd, '.claude'));
  writeFileSync(localFile(box), text);
  assert.equal(await box.run(betaLocal), 0);
  assert.equal(readFileSync(localFile(box), 'utf8'), text);
});

test('AC6(b) other keys and values are kept', async () => {
  const box = sandbox();
  const before = { permissions: { deny: ['Bash(rm -rf:*)'] }, enabledPlugins: { 'other@market': true, 'dev-skills@gitmunk': true } };
  mkdirSync(join(box.cwd, '.claude'));
  writeFileSync(localFile(box), JSON.stringify(before));
  assert.equal(await box.run(betaLocal), 0);
  assert.deepEqual(JSON.parse(readFileSync(localFile(box), 'utf8')), { ...before, enabledPlugins: { 'other@market': true, 'dev-skills@gitmunk': false } });
});

test('AC6(c) invalid JSON or a non-object enabledPlugins stops before any step and keeps the file', async () => {
  for (const text of ['{"enabledPlugins": {', '{"enabledPlugins": ["dev-skills@gitmunk"]}', '[]']) {
    const box = sandbox();
    mkdirSync(join(box.cwd, '.claude'));
    writeFileSync(localFile(box), text);
    assert.equal(await box.run(betaLocal), 1, text);
    assert.deepEqual(box.calls(), [], text);
    assert.equal(readFileSync(localFile(box), 'utf8'), text);
    assert.match(box.errors.join('\n'), /settings\.local\.json/);
  }
});

// Settings-template merge
const templateText = (path) => readFileSync(new URL(`../templates/${path}`, import.meta.url), 'utf8');
const channelSettings = (channel) => JSON.parse(templateText(channel === 'beta' ? 'claude/settings.beta.json' : 'claude/settings.json'));
const planned = (box) => box.output.filter((line) => /^ {2}\d+\. /.test(line));
const mergeSteps = (box) => planned(box).filter((line) => line.includes('. merge '));
const allGroups = ['plugins', 'rules', 'mode', 'sandbox', 'profile'];
const claude = ['--agents', 'claude'];

function putFile(file, contents) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

test('AC-1.1 absent settings and none preserve the base plan', async () => {
  const box = sandbox();
  for (const flags of [[], ['--settings', 'none']]) {
    box.output.length = 0;
    assert.equal(await box.run([...claude, '--dry-run', '--yes', ...flags]), 0);
    assert.deepEqual(planned(box), [
      '  1. claude plugin marketplace add amyteq/gitmunk#main --scope user',
      '  2. claude plugin install dev-skills@gitmunk --scope user',
    ]);
  }
});

test('AC-1.2 every supported subset plans one merge after the Claude steps', async () => {
  const box = sandbox();
  for (const scope of ['user', 'project', 'local']) {
    const available = scope === 'user' ? allGroups : allGroups.slice(0, 4);
    for (let mask = 1; mask < 2 ** available.length; mask++) {
      box.output.length = 0;
      const groups = available.filter((_, i) => mask & (1 << i)).join(',');
      assert.equal(await box.run([...claude, '--scope', scope, '--channel', 'beta', '--with-hooks', '--settings', groups, '--dry-run', '--yes']), 0);
      const steps = planned(box);
      assert.equal(steps.length, 6);
      assert.deepEqual(mergeSteps(box), [steps.at(-1)]);
      assert.ok(steps.at(-1).includes(settingsFile(scope, box.env, box.cwd)));
    }
  }
  const { steps } = plan({ channel: 'beta', scope: 'user', agents: ['claude', 'codex'],
    groups: ['mode'], template: channelSettings('beta'), env: box.env, cwd: box.cwd });
  const mergeIndex = steps.findIndex((step) => step.additions);
  assert.equal(steps[mergeIndex - 1].key, 'dev-skills@gitmunk');
  assert.equal(steps[mergeIndex + 1].argv[0], 'codex');
});

test('AC-1.3 invalid settings exit 2 with usage before any command', async () => {
  for (const value of ['foo', 'none,rules', '', 'rules,']) {
    const box = sandbox();
    assert.equal(await box.run(['--settings', value, '--yes']), 2);
    assert.ok(box.errors.join('\n').includes(USAGE));
    assert.deepEqual(box.calls(), []);
  }
});

test('AC-1.4 settings without Claude produce one scope-independent Claude Code note', async () => {
  for (const group of ['rules', 'profile']) {
    const box = sandbox();
    assert.equal(await box.run(['--agents', 'codex', '--scope', 'project', '--settings', group, '--yes']), 0);
    assert.deepEqual(mergeSteps(box), []);
    assert.equal(box.output.filter((line) => /settings groups.*Claude Code/i.test(line)).length, 1);
    assert.doesNotMatch(box.output.join('\n'), /profile.*only at user scope/i);
    assert.deepEqual(box.calls(), []);
  }
});

test('AC-1.5 project and local skip profile and still merge the other groups', async () => {
  for (const scope of ['project', 'local']) {
    const box = sandbox();
    assert.equal(await box.run([...claude, '--scope', scope, '--settings', 'profile,mode', '--yes']), 0);
    assert.equal(box.output.filter((line) => /profile.*only at user scope/i.test(line)).length, 1);
    assert.deepEqual(JSON.parse(readFileSync(settingsFile(scope, box.env, box.cwd))), { permissions: { defaultMode: 'auto' } });
  }
});

test('AC-1.6 settings prompt follows agents, offers scoped groups and validates the answer', async () => {
  for (const scope of ['user', 'project', 'local']) {
    const box = sandbox();
    const questions = [];
    const prompt = (q) => { questions.push(q); return q.startsWith('Agents') ? 'claude' : ''; };
    assert.equal(await box.run(['--channel', 'stable', '--scope', scope, '--dry-run'], { prompt }), 0);
    assert.match(questions[0], /^Agents/);
    assert.match(questions[1], /settings.*plugins.*rules.*mode.*sandbox/i);
    assert.equal(questions[1].includes('profile'), scope === 'user');
    assert.deepEqual(mergeSteps(box), []);
  }
  const invalid = sandbox();
  assert.equal(await invalid.run([...claude, '--channel', 'stable', '--scope', 'user'], { prompt: () => 'unknown' }), 2);
  assert.ok(invalid.errors.join('\n').includes(USAGE));
  assert.deepEqual(invalid.calls(), []);
  const selected = sandbox();
  assert.equal(await selected.run([...claude, '--channel', 'stable', '--scope', 'user', '--dry-run'], { prompt: () => 'mode' }), 0);
  assert.equal(mergeSteps(selected).length, 1);
  const codex = sandbox();
  assert.equal(await codex.run(['--agents', 'codex', '--scope', 'local', '--dry-run'], {
    prompt: (q) => { assert.doesNotMatch(q, /settings/i); return ''; },
  }), 0);
});

// The beta install already disables stable copies before the template merge, even for a non-plugin group.
for (const channel of ['stable', 'beta']) {
  const t = channelSettings(channel);
  const skills = { 'dev-skills@gitmunk': channel === 'stable' };
  if (channel === 'beta') skills['dev-skills@gitmunk-beta'] = true;
  const plugins = { extraKnownMarketplaces: t.extraKnownMarketplaces, enabledPlugins: skills };
  const rules = { deny: t.permissions.deny, ask: t.permissions.ask };
  const mode = { defaultMode: t.permissions.defaultMode };
  const profile = {
    permissions: { allow: t.permissions.allow }, autoMode: t.autoMode, model: t.model, modelSettings: t.modelSettings,
    cleanupPeriodDays: t.cleanupPeriodDays, theme: t.theme, autoScrollEnabled: t.autoScrollEnabled,
    remoteControlAtStartup: t.remoteControlAtStartup, inputNeededNotifEnabled: t.inputNeededNotifEnabled,
    agentPushNotifEnabled: t.agentPushNotifEnabled,
  };
  for (const [id, group, expected, withHooks] of [
    ['1', 'plugins', plugins],
    ['1', 'plugins', { ...plugins, enabledPlugins: t.enabledPlugins }, true],
    ['2', 'rules', { permissions: rules }],
    ['3', 'mode', { permissions: mode }],
    ['4', 'sandbox', { sandbox: t.sandbox }],
    ['5', 'profile', profile],
    ['6', allGroups.join(','), { ...plugins, ...profile, sandbox: t.sandbox, permissions: { ...rules, ...mode, ...profile.permissions } }],
  ]) {
    test(`AC-2.${id}/7 ${channel} ${group}${withHooks ? ' with hooks' : ''} writes exactly the selected keys`, async () => {
      const box = sandbox();
      const file = settingsFile('user', box.env, box.cwd);
      assert.equal(existsSync(dirname(file)), false);
      assert.equal(await box.run([...claude, '--channel', channel, '--settings', group, '--yes', ...(withHooks ? ['--with-hooks'] : [])]), 0);
      const betaStep = channel === 'beta' ? { enabledPlugins: { 'dev-skills@gitmunk': false } } : {};
      assert.deepEqual(JSON.parse(readFileSync(file)), { ...betaStep, ...expected });
    });
  }
}

test('AC-3.1–5 merge adds missing keys, preserves conflicts and appends missing entries in order', async () => {
  const box = sandbox();
  const t = channelSettings('stable');
  const file = settingsFile('user', box.env, box.cwd);
  const deny = ['custom deny', t.permissions.deny[2], 'custom deny'];
  const existing = {
    permissions: { deny, ask: null, defaultMode: 'plan', allow: ['mine'] },
    sandbox: { enabled: false, network: 'managed', other: 7 }, model: 'mine', custom: { untouched: [3, 1] },
    ['__proto__']: { preserved: true },
  };
  putFile(file, JSON.stringify(existing));
  assert.equal(await box.run([...claude, '--yes', '--settings', 'rules,mode,sandbox']), 0);
  assert.deepEqual(JSON.parse(readFileSync(file)), {
    ...existing,
    permissions: { ...existing.permissions, deny: [...deny, ...t.permissions.deny.filter((x) => !deny.includes(x))] },
    sandbox: { ...t.sandbox, ...existing.sandbox },
  });
  for (const path of ['permissions.ask', 'permissions.defaultMode', 'sandbox.enabled', 'sandbox.network']) {
    assert.equal(box.output.filter((line) => line.trim() === `keep ${path}`).length, 1, path);
  }
});

test('AC-3.6 complete and conflicting settings keep their original bytes without a merge step', async () => {
  for (const mode of ['auto', false]) {
    const box = sandbox();
    const file = localFile(box);
    const bytes = `{"unrelated": [], "permissions": {"defaultMode":${JSON.stringify(mode)}}}`;
    putFile(file, bytes);
    assert.equal(await box.run([...claude, '--scope', 'local', '--settings', 'mode', '--yes']), 0);
    assert.equal(readFileSync(file, 'utf8'), bytes);
    assert.deepEqual(mergeSteps(box), []);
    if (mode === false) assert.equal(box.output.filter((line) => line.trim() === 'keep permissions.defaultMode').length, 1);
  }
});

test('AC-3.7 invalid settings stop both agents before any command', async () => {
  for (const bytes of ['{', 'null', '[]', '"text"', '42', '{"enabledPlugins":false}']) {
    const box = sandbox();
    const file = settingsFile('user', box.env, box.cwd);
    putFile(file, bytes);
    assert.equal(await box.run(['--yes', '--settings', 'plugins']), 1);
    assert.ok(box.errors.join('\n').includes(file));
    assert.deepEqual(box.calls(), []);
    assert.equal(readFileSync(file, 'utf8'), bytes);
  }
});

test('AC-3.8 missing folder and file are created with two-space JSON and a newline', async () => {
  const box = sandbox();
  assert.equal(await box.run([...claude, '--scope', 'local', '--settings', 'mode', '--yes']), 0);
  assert.equal(readFileSync(localFile(box), 'utf8'), '{\n  "permissions": {\n    "defaultMode": "auto"\n  }\n}\n');
});

test('AC-4.1 the confirmation follows each individual addition including $defaults', async () => {
  const box = sandbox();
  const t = channelSettings('stable');
  const file = settingsFile('user', box.env, box.cwd);
  const before = { ...t, autoMode: { ...t.autoMode, allow: t.autoMode.allow.slice(1) }, enabledPlugins: {}, sandbox: { ...t.sandbox } };
  delete before.sandbox.enabled;
  delete before.theme;
  putFile(file, JSON.stringify(before));
  const questions = [];
  const prompt = (q) => {
    questions.push(q);
    assert.deepEqual(mergeSteps(box), [`  3. merge settings into ${file}`]);
    const details = box.output.filter((line) => line.startsWith('    add ')).sort();
    assert.deepEqual(details, [
      '    add autoMode.allow[] = "$defaults"', '    add enabledPlugins["dev-skills@gitmunk"] = true',
      '    add sandbox.enabled = true', '    add theme = "dark"',
    ]);
    assert.deepEqual(box.calls(), []);
    return 'n';
  };
  assert.equal(await box.run([...claude, '--channel', 'stable', '--scope', 'user', '--settings', allGroups.join(',')], { prompt }), 0);
  assert.deepEqual(questions, ['Run these 3 steps? [Y/n]: ']);
  assert.deepEqual(JSON.parse(readFileSync(file)), before);
});

test('AC-4.2 dry-run leaves the settings folder absent', async () => {
  const box = sandbox();
  assert.equal(await box.run([...claude, '--scope', 'project', '--settings', 'mode', '--dry-run', '--yes']), 0);
  assert.equal(existsSync(join(box.cwd, '.claude')), false);
  assert.deepEqual(box.calls(), []);
});

test('AC-4.3 merge rereads settings written during plugin install', async () => {
  const box = sandbox();
  const file = settingsFile('user', box.env, box.cwd);
  box.env.STUB_CLAUDE_SETTINGS = file;
  assert.equal(await box.run([...claude, '--channel', 'beta', '--settings', 'profile', '--yes']), 0);
  const data = JSON.parse(readFileSync(file));
  assert.equal(data.fromPluginInstall, true);
  assert.equal(data.model, 'existing');
  assert.ok(box.output.includes('keep model'));
  assert.deepEqual(data.enabledPlugins, { 'dev-skills@gitmunk': false });
  assert.deepEqual(data.autoMode, channelSettings('beta').autoMode);
});

test('AC-4.3 merge reports additions first seen after the preview', async () => {
  const box = sandbox();
  const file = settingsFile('user', box.env, box.cwd);
  putFile(file, JSON.stringify({ model: 'mine' }));
  const prompt = () => {
    assert.ok(box.output.includes('keep model'));
    writeFileSync(file, '{}');
    return 'y';
  };
  assert.equal(await box.run([...claude, '--channel', 'stable', '--scope', 'user', '--settings', 'profile'], { prompt }), 0);
  assert.deepEqual(box.output.filter((line) => line.startsWith('add ')), ['add model = "opus"']);
  assert.equal(JSON.parse(readFileSync(file)).model, 'opus');
});

test('AC-4.4 a repeated settings selection has no merge step', async () => {
  const box = sandbox();
  const flags = [...claude, '--yes', '--settings', allGroups.join(',')];
  assert.equal(await box.run(flags), 0);
  assert.equal(mergeSteps(box).length, 1);
  box.output.length = 0;
  assert.equal(await box.run(flags), 0);
  assert.deepEqual(mergeSteps(box), []);
});

const lovableDeny = ['Bash(git push * lovable)', 'Bash(git push * lovable *)', 'Bash(git push *:lovable)',
  'Bash(git push *:lovable *)', 'Bash(git push *refs/heads/lovable*)'];

test('AC-5.1 Lovable template contains exactly five ordered branch rules', () => {
  assert.deepEqual(JSON.parse(templateText('claude/lovable.json')), { permissions: { deny: lovableDeny } });
});

test('AC-5.2 Lovable rules merge alone or after channel rules without duplicates', async () => {
  for (const group of ['none', 'rules']) {
    const box = sandbox();
    const existing = ['custom', lovableDeny[2]];
    putFile(localFile(box), JSON.stringify({ permissions: { deny: existing } }));
    assert.equal(await box.run([...claude, '--scope', 'local', '--lovable', '--settings', group, '--yes']), 0);
    assert.equal(mergeSteps(box).length, 1);
    const rules = channelSettings('stable').permissions;
    assert.deepEqual(JSON.parse(readFileSync(localFile(box))).permissions, {
      ...(group === 'rules' ? { ask: rules.ask } : {}),
      deny: [...existing, ...(group === 'rules' ? rules.deny : []), ...lovableDeny.filter((rule) => !existing.includes(rule))],
    });
  }
});

test('AC-5.3 channel rules alone contain no Lovable entries', async () => {
  const box = sandbox();
  assert.equal(await box.run([...claude, '--scope', 'local', '--settings', 'rules', '--yes']), 0);
  const { deny } = JSON.parse(readFileSync(localFile(box))).permissions;
  assert.ok(lovableDeny.every((rule) => !deny.includes(rule)));
});

test('AC-5.4 Lovable with or without groups prints one Claude Code note when Claude is absent', async () => {
  for (const flags of [[], ['--settings', 'mode']]) {
    const box = sandbox();
    assert.equal(await box.run(['--agents', 'codex', '--scope', 'local', '--lovable', '--yes', ...flags]), 0);
    assert.deepEqual(mergeSteps(box), []);
    assert.equal(box.output.filter((line) => /settings groups.*Claude Code/i.test(line)).length, 1);
    assert.equal(existsSync(join(box.cwd, '.claude')), false);
  }
});

test('AC-5.5 Lovable question defaults to no at project and local scope and skips user scope', async () => {
  for (const scope of ['project', 'local', 'user']) {
    for (const answer of ['', 'yes']) {
      const box = sandbox();
      const questions = [];
      const prompt = (q) => { questions.push(q); return /Lovable/.test(q) ? answer : ''; };
      assert.equal(await box.run([...claude, '--scope', scope, '--dry-run'], { prompt }), 0);
      assert.equal(questions.filter((q) => /Lovable/.test(q)).length, scope === 'user' ? 0 : 1);
      assert.equal(mergeSteps(box).length, scope !== 'user' && answer === 'yes' ? 1 : 0);
    }
  }
});

const callerFile = (box, agent) => join(box.cwd, '.github', 'workflows', `ask-${agent}.yml`);
const copySteps = (box) => planned(box).filter((line) => line.includes('. copy '));

for (const scope of ['project', 'local']) {
  for (const lovable of [false, true]) {
    test(`AC-6.1–3/7 ${scope} callers${lovable ? ' with Lovable' : ''} copy exact bytes once`, async () => {
      const box = sandbox({ stubs: ['codex', 'gh'] });
      const flags = ['--agents', 'codex', '--scope', scope, '--ask-callers', 'claude,codex', '--yes', ...(lovable ? ['--lovable'] : [])];
      assert.equal(await box.run(flags), 0);
      assert.equal(copySteps(box).length, 2);
      for (const agent of ['claude', 'codex']) {
        const original = templateText(`github/ask-${agent}.yml`);
        const expected = lovable ? original.replace('      # protected_branches: develop,lovable\n', '      protected_branches: develop,lovable\n') : original;
        if (lovable) assert.notEqual(expected, original);
        assert.deepEqual(readFileSync(callerFile(box, agent)), Buffer.from(expected));
      }
      const guide = 'scripts/github-agent/README.md#set-up-a-repository';
      const notes = box.output.filter((line) => line.includes(guide));
      assert.equal(notes.length, 1);
      assert.match(notes[0], /variables and secrets.*by hand/i);
      box.output.length = 0;
      assert.equal(await box.run(flags), 0);
      assert.deepEqual(copySteps(box), []);
      assert.ok(box.output.every((line) => !line.includes(guide) && !line.trim().startsWith('keep ')));
      assert.deepEqual(box.calls(), []);
    });
  }
}

test('AC-6.4 edited callers keep their bytes and print one keep line', async () => {
  const box = sandbox();
  const file = callerFile(box, 'claude');
  const bytes = Buffer.from([0x23, 0x20, 0xff, 0x0a]);
  putFile(file, bytes);
  assert.equal(await box.run(['--scope', 'local', '--ask-callers', 'claude', '--yes']), 0);
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(copySteps(box), []);
  assert.equal(box.output.filter((line) => line.trim() === `keep ${file}`).length, 1);
  assert.equal(existsSync(callerFile(box, 'codex')), false);
});

test('AC-6.4 a caller created after the preview is kept at execution', async () => {
  const box = sandbox();
  const file = callerFile(box, 'codex');
  const prompt = (q) => {
    if (q.startsWith('Run these')) {
      assert.equal(copySteps(box).length, 1);
      putFile(file, 'created during confirmation');
      return 'y';
    }
    return '';
  };
  assert.equal(await box.run(['--scope', 'project', '--agents', 'codex', '--ask-callers', 'codex'], { prompt }), 0);
  assert.equal(readFileSync(file, 'utf8'), 'created during confirmation');
  assert.equal(box.output.filter((line) => line.trim() === `keep ${file}`).length, 1);
});

test('AC-6.5 user scope skips requested callers and explains the eligible scopes', async () => {
  const box = sandbox();
  assert.equal(await box.run([...claude, '--scope', 'user', '--ask-callers', 'codex', '--yes']), 0);
  assert.deepEqual(copySteps(box), []);
  assert.equal(box.output.filter((line) => /callers.*only at project or local scope/i.test(line)).length, 1);
  assert.equal(existsSync(join(box.cwd, '.github')), false);
});

test('AC-6.6 invalid caller selections exit 2 with usage before any command', async () => {
  for (const value of ['both', 'codex,claude', 'none,codex', 'claude,claude', '']) {
    const box = sandbox();
    assert.equal(await box.run(['--yes', '--ask-callers', value]), 2);
    assert.ok(box.errors.join('\n').includes(USAGE));
    assert.deepEqual(box.calls(), []);
  }
});

test('AC-6.8 Ask callers question accepts a selection or defaults to none only at project and local scope', async () => {
  for (const scope of ['project', 'local', 'user']) {
    for (const answer of ['', 'codex']) {
      const box = sandbox();
      const questions = [];
      const prompt = (q) => { questions.push(q); return /Ask callers/i.test(q) ? answer : ''; };
      assert.equal(await box.run([...claude, '--scope', scope, '--dry-run'], { prompt }), 0);
      assert.equal(questions.filter((q) => /Ask callers/i.test(q)).length, scope === 'user' ? 0 : 1);
      assert.equal(copySteps(box).length, scope !== 'user' && answer ? 1 : 0);
    }
  }
});

test('AC-4.2/4 dry-run creates no folders and a second install skips both merge and copies', async () => {
  const box = sandbox();
  const flags = [...claude, '--scope', 'project', '--settings', 'mode', '--ask-callers', 'claude,codex', '--yes'];
  assert.equal(await box.run([...flags, '--dry-run']), 0);
  assert.equal(existsSync(join(box.cwd, '.github')), false);
  assert.equal(existsSync(join(box.cwd, '.claude')), false);
  assert.deepEqual(box.calls(), []);
  for (const count of [1, 0]) {
    box.output.length = 0;
    assert.equal(await box.run(flags), 0);
    assert.equal(mergeSteps(box).length, count);
    assert.equal(copySteps(box).length, 2 * count);
  }
});

test('AC-7.2 CLI reads its packaged template from outside the checkout', () => {
  const box = sandbox();
  const output = cliOutput(box, [...claude, '--settings', 'rules', '--yes', '--dry-run']);
  assert.ok(output.includes(`add permissions.deny[] = ${JSON.stringify(channelSettings('stable').permissions.deny[0])}`));
  assert.deepEqual(box.calls(), []);
});
