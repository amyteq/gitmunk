import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSettings } from '../scripts/settings.mjs';

const skills = fileURLToPath(new URL('../skills/', import.meta.url));
const fixture = fileURLToPath(new URL('./settings.json', import.meta.url));
const repo = 'example-org/example-repo';
const batch = join(skills, 'dev-batch/scripts/batch.mjs');
const cleaner = join(skills, 'dev-clean/scripts/dev_clean.py');
const checker = join(skills, '../scripts/check-settings.mjs');

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'cfg', 'dev-skills.json');
  mkdirSync(dirname(config));
  copyFileSync(fixture, config);
  const env = { HOME: dir, PATH: process.env.PATH, DEV_SKILLS_CONFIG: config };
  // Capture the two CLI streams on hosts that restrict child-process socket pairs.
  const stdout = join(dir, 'stdout'), stderr = join(dir, 'stderr');
  const exec = (cmd, args, extra = {}, cwd = dir) => {
    const out = openSync(stdout, 'w'), err = openSync(stderr, 'w');
    try {
      const result = spawnSync(cmd, args, { cwd, env: { ...env, ...extra }, stdio: ['ignore', out, err] });
      if (result.error) throw result.error;
      return { status: result.status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') };
    } finally { closeSync(out); closeSync(err); }
  };
  const run = (cmd, args, extra, cwd) => {
    const result = exec(cmd, args, extra, cwd);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout.trim();
  };
  return { dir, env, exec, run };
}

// Inspect the same argparse result the installed cleaner consumes, without scanning any host resource.
const parseClean = ['-I', '-c', `import json, runpy, sys
a = runpy.run_path(sys.argv[1])["parse_args"](sys.argv[2:])
print(json.dumps([a.min_age_hours, a.container_age_days, a.server_age_hours, sorted(a.server_ports),
                  a.docker, sorted(a.docker_protect), [p.pattern for p in a.tmp_names]]))`];

test('a literal home selector and file paths stay fixed across working directories', (t) => {
  const { dir, env, run } = workspace(t);
  const config = env.DEV_SKILLS_CONFIG;
  const cfg = dirname(config);
  writeFileSync(config, JSON.stringify({
    accounts: ['~', { alias: 'second', dir: '~/other' }, '~name', '$HOME', 'rel/dir', join(dir, 'abs')],
    'dev-batch': { cap: 9, accounts: ['rel/dir', '~/other'] },
    'dev-eval': { accounts: [{ dir: 'rel/dir' }, '~/other'] },
    'dev-clean': { min_age_hours: 9 },
    'dev-export': { out: '~/archive.zip' }, 'dev-analyse-rp': { root: 'rel/dir' },
  }));
  const file = readSettings(env);
  assert.deepEqual(file.accounts, [dir, { alias: 'second', dir: join(dir, 'other') }, join(cfg, '~name'),
    join(cfg, '$HOME'), join(cfg, 'rel/dir'), join(dir, 'abs')]);
  assert.deepEqual(file['dev-eval'].accounts, [{ dir: join(cfg, 'rel/dir') }, join(dir, 'other')]);
  assert.equal(file['dev-export'].out, join(dir, 'archive.zip'));
  assert.equal(file['dev-analyse-rp'].root, join(cfg, 'rel/dir'));
  assert.equal(readSettings({ DEV_SKILLS_CONFIG: config }).accounts[0], homedir());
  for (const name of ['first', 'second']) {
    const cwd = join(dir, name);
    mkdirSync(cwd);
    for (const selector of ['~/cfg/dev-skills.json', '../cfg/dev-skills.json']) {
      const vars = { DEV_SKILLS_CONFIG: selector };
      const ask = (args, extra) => JSON.parse(run(process.execPath, [batch, 'ask', 'init', ...args], { ...vars, ...extra }, cwd)).settings;
      const settings = ask([]);
      assert.equal(settings.cap, 9);
      assert.equal(JSON.parse(run('python3', [...parseClean, cleaner], vars, cwd))[0], 9);
      assert.deepEqual(settings.accounts.map((a) => a.dir), [join(cfg, 'rel/dir'), join(dir, 'other')]);
      const overrides = { DEV_BATCH_ACCOUNTS: 'rel/dir,~' };
      assert.deepEqual(ask([], overrides).accounts.map((a) => a.dir), [join(cwd, 'rel/dir'), dir]);
      assert.deepEqual(ask(['accounts=~/other,rel/dir'], overrides).accounts.map((a) => a.dir), [join(dir, 'other'), join(cwd, 'rel/dir')]);
    }
  }
  writeFileSync(config, '{"dev-analyse-rp":{"root":"~/packets"},"dev-export":{"out":""}}');
  const other = readSettings(env);
  assert.equal(other['dev-analyse-rp'].root, join(dir, 'packets'));
  assert.equal(other['dev-export'].out, '');
});

test('both readers preserve quoted comment markers and accept comments between tokens', (t) => {
  const { env, run } = workspace(t);
  const label = 'https://example.invalid/"//keep/*literal*/' + '\\';
  const doc = { 'dev-clean': { docker_protect: label, min_age_hours: 17 } };
  const read = () => [readSettings(env), JSON.parse(run('python3', [...parseClean, cleaner]))];
  writeFileSync(env.DEV_SKILLS_CONFIG, JSON.stringify(doc));
  const strict = read();
  assert.deepEqual(strict[0], doc);
  writeFileSync(env.DEV_SKILLS_CONFIG, `// header\r{"dev-clean"/* multi
  line */:{"docker_protect":${JSON.stringify(label)}, // /* ignored
  "min_age_hours":17}}/*end*/ // eof`);
  run(process.execPath, [join(skills, '../scripts/check-settings.mjs')]);
  assert.deepEqual(read(), strict);
});

function checkPrecedence(t) {
  const { dir, run } = workspace(t);
  copyFileSync(fixture, join(dir, 'dev-skills.json'));
  const other = join(dir, 'other.json');
  writeFileSync(other, '{"dev-reply":{"since":"2d"}}');
  const noValues = [undefined, '', other];
  for (const [path, env, arg, source, cap, age] of [
    [fixture, '7', '8', 'argument', 8, 8], [fixture, '7', null, 'environment', 7, 7],
    [fixture, null, null, 'file', 3, 12.5], ...noValues.flatMap((path) => [
      [path, null, null, 'default', 4, 72], [path, '7', null, 'environment', 7, 7], [path, '7', '8', 'argument', 8, 8],
    ]),
  ]) {
    const vars = { DEV_SKILLS_CONFIG: path, DEV_BATCH_CAP: env ?? undefined, DEV_CLEAN_MIN_AGE_HOURS: env ?? undefined };
    const ask = JSON.parse(run(process.execPath, [batch, 'ask', 'init', ...(arg ? [`cap=${arg}`] : [])], vars));
    assert.deepEqual([ask.settings.cap, ask.sources.cap], [cap, source]);
    const clean = JSON.parse(run('python3', [...parseClean, cleaner, ...(arg ? ['--min-age-hours', arg] : [])], vars));
    assert.equal(clean[0], age);
    if (source === 'file') {
      assert.deepEqual(clean.slice(1), [9, 2, [8080, 8081], true, ['demo'], ['sample-[0-9]+']]);
      assert.deepEqual([ask.settings.review_long_round, ask.settings.review_long_reopens, ask.settings.review_usage_cap], [6, 3, 70]);
      assert.deepEqual([ask.settings.reviewer_profile, ask.settings.fixer_profile], ['review-example', 'write-example']);
    }
  }
}

test('both readers reject the whole document before touching state or calling external tools', (t) => {
  const { dir, exec } = workspace(t);
  const config = join(dir, 'selected.json');
  const calls = join(dir, 'calls');
  const stub = join(dir, 'stub');
  writeFileSync(stub, '#!/bin/sh\necho called >> "$CALLS"\nexit 1\n');
  chmodSync(stub, 0o755);
  for (const cmd of ['gh', 'git', 'claude', 'docker']) symlinkSync(stub, join(dir, cmd));
  const env = { DEV_SKILLS_CONFIG: config, DEV_BATCH_CAP: '2', DEV_CLEAN_DOCKER: 'on', PATH: dir + ':' + process.env.PATH, CALLS: calls };
  const tasks = join(dir, 'tasks.json');
  writeFileSync(tasks, '[{"issue":2,"title":"Example","deps":[]}]');
  const root = join(dir, 'tmp');
  mkdirSync(root);
  mkdirSync(join(dir, 'proc', '1'), { recursive: true });
  writeFileSync(join(dir, 'proc', '1', 'cmdline'), 'init\0');
  mkdirSync(join(dir, 'proc', 'self'));
  writeFileSync(join(dir, 'proc', 'self', 'mountinfo'), '');
  const sentinel = join(root, 'sample-1');
  writeFileSync(sentinel, 'keep');
  for (const [raw, problem] of [
    ['{', /JSON/i], ['[]', /object/], ['{"dev-clean":[]}', /dev-clean/],
    ['{} /* unfinished', /invalid JSON \(unterminated block comment\)/], ['{"dev-clean":{}, /* comment */}', /invalid JSON/],
    ['{"dev-batch":{"cap":1/**/2}}', /invalid JSON/], ['{"dev-clean":{"docker":tr/**/ue}}', /invalid JSON/],
    ['{/* comment */"dev-clean":{"typo":1}}', /unknown/],
    ['{"accounts":["~","./"]}', /: accounts: expected distinct/],
    ['{"dev-batch":{"accounts":["one/","./one"]}}', /dev-batch\.accounts: expected distinct/],
    ['{"dev-eval":{"accounts":["one/",{"dir":"./one"}]}}', /dev-eval\.accounts: expected distinct/],
    ['{"unknown":{}}', /unknown/], ['{"lang":"de"}', /lang/],
    ['{"dev-reply":{"sinc":"2d"}}', /dev-reply\.sinc/], ['{"dev-batch":{"cap":{}}}', /dev-batch\.cap/],
    ['{"dev-batch":{"authorization":"yes"}}', /dev-batch\.authorization/],
    ['{"dev-batch":{"usage_cap":101}}', /dev-batch\.usage_cap/],
    ['{"dev-batch":{"review_usage_cap":101}}', /dev-batch\.review_usage_cap/],
    ['{"dev-batch":{"review_long_round":0}}', /dev-batch\.review_long_round/],
    ['{"dev-batch":{"review_long_round":9007199254740992}}', /dev-batch\.review_long_round/],
    ['{"dev-batch":{"review_long_reopens":2.5}}', /dev-batch\.review_long_reopens/],
    ['{"dev-clean":{"docker":1}}', /dev-clean\.docker/],
    ['{"dev-track":{"tracker":1}}', /dev-track\.tracker/],
  ]) {
    writeFileSync(config, raw);
    for (const [cmd, args] of [
      [process.execPath, [batch, 'init', '--src', '1', '--tasks', tasks, '--settings', '{"cap":"4"}']],
      ['python3', [cleaner, '--root', root, '--proc', join(dir, 'proc'), '--min-age-hours', '0', '--tmp-names', 'sample-1']],
    ]) {
      const result = exec(cmd, args, env);
      assert.notEqual(result.status, 0);
      const diagnostic = result.stdout + result.stderr;
      assert.ok(diagnostic.includes(config), diagnostic);
      assert.match(diagnostic, problem);
      assert.equal(existsSync(calls), false);
      assert.equal(existsSync(join(dir, '.local/state')), false);
      assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
    }
  }
  const unreadable = join(config, 'child');
  for (const [cmd, args] of [[process.execPath, [batch, 'ask', 'init']], ['python3', [cleaner, '--help']]]) {
    const result = exec(cmd, args, { ...env, DEV_SKILLS_CONFIG: unreadable });
    assert.notEqual(result.status, 0);
    assert.ok((result.stderr + result.stdout).includes(unreadable));
  }
});

function checkSkillHelpers(t) {
  const { dir, run, exec } = workspace(t);
  const input = join(dir, 'args.json');
  for (const [skill, fields, expected] of [
    ['explain', { typeEnv: '', langEnv: '', candidates: [] }, { type: { value: 'SD', source: 'file' }, lang: { value: 'de', source: 'file' } }],
    ['interview', { askEnv: '', noteEnv: '', candidates: [], sessionText: 'Sample prose.' },
      { ask: { value: 'es', source: 'file' }, note: { value: 'fr', source: 'file' } }],
    ['compact', {}, { wrap: 'keep', threshold: 1000 }],
    ['reply', { now: '2026-01-01T08:00:00Z' }, { since: { value: '7h', source: 'file' }, cutoff: '2026-01-01T01:00:00.000Z' }],
  ]) {
    writeFileSync(input, JSON.stringify({ repo, text: '#1', ...fields }));
    const value = JSON.parse(run(process.execPath, [join(skills, `dev-${skill}/scripts/check-${skill}.mjs`), 'args', '--input', input]));
    for (const [key, want] of Object.entries(expected)) assert.deepEqual(value[key], want, skill);
  }
  for (const [script, args] of [
    ['dev-explain/scripts/check-explain.mjs', ['branch', '--dir', dir]],
    ['dev-review-pr/scripts/launch-phase.mjs', ['run-dir', '--run-id', 'example']],
  ]) assert.equal(exec(process.execPath, [join(skills, script), ...args]).status, 3);
  run('git', ['init', '-q']);
  writeFileSync(join(dir, '.gitignore'), 'packets/\noutput/\nnotes/\n');
  const id = '20260101T120000Z-aabbccdd';
  const script = join(skills, 'dev-analyse-rp/result-packet.mjs');
  const root = (env) => JSON.parse(run(process.execPath, [script, 'root', '--run', id], env));
  const packet = root();
  assert.equal(packet.root, join(dir, 'cfg/packets', id));
  assert.equal(packet.cite, `dev-analyse-rp.root/${id}/`);
  assert.ok(existsSync(packet.root));
  assert.equal(root({ DEV_ANALYSE_RP_ROOT: 'packets' }).root, join(dir, 'packets', id));
  assert.equal(root({ HOME: join(dir, 'cfg'), DEV_ANALYSE_RP_ROOT: '~/packets' }).root, join(dir, 'cfg/packets', id));
  rmSync(join(dir, 'packets'), { recursive: true });
  rmSync(join(dir, 'cfg/packets'), { recursive: true });
  for (const name of ['output', 'notes']) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, 'example'), 'sample');
  }
  const cleanup = new URL('../skills/dev-merge/scripts/apply-cleanup.mjs', import.meta.url);
  const plan = () => JSON.parse(run(process.execPath, ['--input-type=module', '-e',
    `import { ignoredEntries } from ${JSON.stringify(cleanup.href)}; console.log(JSON.stringify(ignoredEntries(process.cwd())))`]));
  assert.deepEqual(plan(), { keep: false, scratch: ['notes/'] });
  writeFileSync(join(dir, 'notes', '.env'), 'protected');
  assert.equal(plan().keep, true);
}

function checkRecords(t) {
  const { dir, run, env } = workspace(t);
  const session = '00000000-0000-4000-8000-000000000001';
  const source = join(dir, 'eval-records');
  const projects = join(source, 'projects', 'example');
  mkdirSync(projects, { recursive: true });
  const cwd = join(dir, 'project');
  const record = { sessionId: session, cwd, type: 'user', version: '1.0', entrypoint: 'cli', timestamp: '2026-01-01T00:00:00Z',
    message: { role: 'user', content: 'Read example-org/example-repo' } };
  writeFileSync(join(projects, session + '.jsonl'), JSON.stringify(record) + '\n');
  const args = join(dir, 'args');
  writeFileSync(args, 'transcripts=yes');
  const archive = (extra) => run(process.execPath, [join(skills, 'dev-export/scripts/export.mjs'), session, args],
    { CLAUDE_CONFIG_DIR: source, ...extra }).split('\n')[0];
  assert.equal(archive(), join(dir, 'cfg/archive.zip'));
  const entries = JSON.parse(run('python3', ['-I', '-c', `import zipfile, json
with zipfile.ZipFile("cfg/archive.zip") as z:
    print(json.dumps([json.loads(z.read("metrics.jsonl")), z.read("transcripts/${session}.jsonl").decode()]))`]));
  assert.equal(entries[0].project, 'sample');
  assert.ok(entries[1].includes('Read example'));
  assert.ok(!entries[1].includes(repo));
  assert.equal(archive({ DEV_EXPORT_OUT: 'archive.zip' }), join(dir, 'archive.zip'));
  assert.equal(archive({ HOME: join(dir, 'cfg'), DEV_EXPORT_OUT: '~/env.zip' }), join(dir, 'cfg/env.zip'));
  writeFileSync(args, 'out=arg.zip');
  assert.equal(archive({ DEV_EXPORT_OUT: '~/unused.zip' }), join(dir, 'arg.zip'));
  writeFileSync(args, '');
  writeFileSync(env.DEV_SKILLS_CONFIG, '{"dev-export":{"out":"new/"}}');
  assert.equal(dirname(archive()), join(dir, 'cfg/new'));
  copyFileSync(fixture, env.DEV_SKILLS_CONFIG);
  const evalModule = new URL('../skills/dev-eval/scripts/eval.mjs', import.meta.url);
  const records = JSON.parse(run(process.execPath, ['--input-type=module', '-e',
    `import { localRecords } from ${JSON.stringify(evalModule.href)}; console.log(JSON.stringify(localRecords('eval-records')))`]));
  assert.equal(records[0].project, 'sample');

  const stub = join(dir, 'claude');
  writeFileSync(stub, '#!/bin/sh\n[ "$CLAUDE_CONFIG_DIR" = "$EXPECTED" ] || exit 1\nprintf \'%s\\n\' \'{"email":"reader@example.invalid"}\'\n');
  chmodSync(stub, 0o755);
  writeFileSync(args, 'dev-reply reader@example.invalid');
  const fallback = join(dir, 'fallback.json');
  const data = JSON.parse(readFileSync(fixture, 'utf8'));
  delete data['dev-eval'];
  writeFileSync(fallback, JSON.stringify(data));
  const shared = join(dir, 'pool.json');
  data.accounts = [{ alias: 'shared', dir: 'eval-records' }];
  delete data['dev-batch'].accounts;
  writeFileSync(shared, JSON.stringify(data));
  const override = join(dir, 'override.json');
  data['dev-eval'] = { accounts: [{ alias: 'per-skill', dir: 'eval-records' }] };
  writeFileSync(override, JSON.stringify(data));
  for (const [file, extra, expected, expectedDir = source] of [
    [shared, {}, 'shared'], [override, {}, 'per-skill'],
    [env.DEV_SKILLS_CONFIG, {}, 'eval-example', join(dir, 'cfg/eval-records')], [fallback, {}, 'batch-example', join(dir, 'batch-records')],
    [env.DEV_SKILLS_CONFIG, { DEV_BATCH_ACCOUNTS: '[{"alias":"batch-env","dir":"~/eval-records"}]' }, 'batch-env'],
    [env.DEV_SKILLS_CONFIG, { DEV_BATCH_ACCOUNTS: 'batch-records', DEV_EVAL_ACCOUNTS: '[{"alias":"eval-env","dir":"eval-records"}]' }, 'eval-env'],
  ]) {
    const evaluation = JSON.parse(run(process.execPath, [join(skills, 'dev-eval/scripts/eval.mjs'), args],
      { PATH: dir + ':' + env.PATH, DEV_SKILLS_CONFIG: file, EXPECTED: expectedDir, ...extra }));
    assert.equal(evaluation.source.account, expected);
  }
}

test('one JSON file resolves settings through the skill entry points', async (t) => {
  for (const [families, check] of [
    ['batch ask and Python cleaner precedence', checkPrecedence],
    ['explain, interview, compact, reply, review, analysis and merge cleanup', checkSkillHelpers],
    ['export and evaluation account and label mappings', checkRecords],
  ]) await t.test(families, check);
});

const pool = [{ alias: 'Alpha', dir: 'account-one' }, { alias: 'Beta', dir: 'account-two' }];
const roles = {
  coordinator: { agent: 'claude', accounts: ['Alpha'], model: 'opus', effort: 'high' },
  impl: { agent: 'codex', profile: 'offline-profile' },
  fixer: { agent: 'codex', profile: 'fix-profile' },
  reviewer: { agent: 'claude', accounts: ['Beta'], model: 'review-model', effort: 'high' },
};

test('JavaScript and standalone Python discover, override and disable the same file', (t) => {
  const { dir, run, exec } = workspace(t);
  const xdg = join(dir, 'xdg');
  const config = (root) => join(root, 'gitmunk', 'dev-skills.json');
  const write = (path, n) => writeFileSync(path, JSON.stringify({ 'dev-batch': { cap: n }, 'dev-clean': { min_age_hours: n } }));
  for (const root of [xdg, join(dir, '.config')]) mkdirSync(join(root, 'gitmunk'), { recursive: true });
  const env = { XDG_CONFIG_HOME: xdg, DEV_SKILLS_CONFIG: undefined };
  const js = [batch, 'ask', 'init'];
  const py = [...parseClean, cleaner];
  function check(vars, cap, age = cap) {
    assert.equal(JSON.parse(run(process.execPath, js, vars)).settings.cap, cap);
    assert.equal(JSON.parse(run('python3', py, vars))[0], age);
  }
  check(env, 4, 72);
  write(config(xdg), 2);
  write(config(join(dir, '.config')), 3);
  check(env, 2);
  check({ ...env, XDG_CONFIG_HOME: '~/xdg' }, 2);
  check({ ...env, XDG_CONFIG_HOME: undefined }, 3);
  const explicit = join(dir, 'explicit.json');
  write(explicit, 5);
  check({ ...env, DEV_SKILLS_CONFIG: explicit }, 5);
  check({ ...env, DEV_SKILLS_CONFIG: '' }, 4, 72);
  // An explicit selector that names no file, even through a dangling link, stops both readers instead of falling back.
  const absent = join(dir, 'absent'), dangling = join(dir, 'dangling');
  symlinkSync(join(dir, 'nowhere'), dangling);
  writeFileSync(config(xdg), '{');
  for (const [vars, path] of [[{ ...env, DEV_SKILLS_CONFIG: absent }, absent], [{ ...env, DEV_SKILLS_CONFIG: dangling }, dangling], [env, config(xdg)]]) {
    for (const [cmd, args] of [[process.execPath, js], ['python3', py]]) {
      const result = exec(cmd, args, vars);
      assert.equal(result.status, 2);
      assert.ok((result.stdout + result.stderr).includes(path), result.stdout + result.stderr);
    }
  }
});

test('#209 AC-1 and AC-2: only a nonempty selector naming no file stops; an absent default or an empty selector means no settings', (t) => {
  const { dir, run, exec } = workspace(t);
  const plugin = fileURLToPath(new URL('..', import.meta.url));
  assert.equal(existsSync('/no/such.json'), false);
  const stopped = exec(process.execPath, ['scripts/check-settings.mjs'], { DEV_SKILLS_CONFIG: '/no/such.json' }, plugin);
  assert.deepEqual([stopped.status, stopped.stdout], [2, '']);
  assert.match(stopped.stderr, /^[^\n]*\/no\/such\.json[^\n]*\n?$/);

  const xdg = join(dir, 'xdg');
  mkdirSync(xdg);
  const defaults = (vars) => {
    const checked = exec(process.execPath, [checker], vars);
    assert.deepEqual([checked.status, checked.stdout, checked.stderr], [0, '', '']);
    assert.deepEqual(readSettings({ HOME: dir, ...vars }), {});
    assert.equal(JSON.parse(run(process.execPath, [batch, 'ask', 'init'], vars)).settings.cap, 4);
    assert.equal(JSON.parse(run('python3', [...parseClean, cleaner], vars))[0], 72);
  };
  defaults({ XDG_CONFIG_HOME: xdg, DEV_SKILLS_CONFIG: undefined });
  mkdirSync(join(xdg, 'gitmunk'));
  writeFileSync(join(xdg, 'gitmunk', 'dev-skills.json'), JSON.stringify({ 'dev-batch': { cap: 2 }, 'dev-clean': { min_age_hours: 2 } }));
  assert.equal(readSettings({ XDG_CONFIG_HOME: xdg })['dev-batch'].cap, 2);
  defaults({ XDG_CONFIG_HOME: xdg, DEV_SKILLS_CONFIG: '' });
});

test('#209 AC-5: a missing explicit file stops batch init and dev_clean.py before any state, cleanup candidate or external call', (t) => {
  const { dir, exec } = workspace(t);
  const missing = join(dir, 'missing.json');
  const calls = join(dir, 'calls');
  const stub = join(dir, 'stub');
  writeFileSync(stub, '#!/bin/sh\necho called >> "$CALLS"\nexit 1\n');
  chmodSync(stub, 0o755);
  for (const cmd of ['gh', 'git', 'claude', 'docker']) symlinkSync(stub, join(dir, cmd));
  const tasks = join(dir, 'tasks.json');
  writeFileSync(tasks, '[{"issue":2,"title":"Example","deps":[]}]');
  const root = join(dir, 'tmp');
  mkdirSync(root);
  mkdirSync(join(dir, 'proc', '1'), { recursive: true });
  writeFileSync(join(dir, 'proc', '1', 'cmdline'), 'init\0');
  mkdirSync(join(dir, 'proc', 'self'));
  writeFileSync(join(dir, 'proc', 'self', 'mountinfo'), '');
  const sentinel = join(root, 'sample-1');
  writeFileSync(sentinel, 'keep');
  const env = { DEV_SKILLS_CONFIG: missing, DEV_CLEAN_DOCKER: 'on', PATH: dir + ':' + process.env.PATH, CALLS: calls };
  for (const [cmd, args] of [
    [process.execPath, [batch, 'init', '--src', '1', '--tasks', tasks, '--settings', '{}']],
    ['python3', [cleaner, '--root', root, '--proc', join(dir, 'proc'), '--min-age-hours', '0', '--tmp-names', 'sample-1']],
  ]) {
    const result = exec(cmd, args, env);
    const diagnostic = result.stdout + result.stderr;
    assert.equal(result.status, 2, diagnostic);
    assert.ok(diagnostic.includes(`${missing}: DEV_SKILLS_CONFIG names a settings file that does not exist`), diagnostic);
    assert.equal(existsSync(calls), false);
    assert.equal(existsSync(join(dir, '.local/state')), false);
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
  }
});

function assertAccountError(message, location, entry) {
  assert.ok(message.includes(location), message);
  assert.ok(message.includes(JSON.stringify(entry)), message);
  assert.match(message, /\{[^}]*"alias"[^}]*"dir"[^}]*\}/);
}

test('the offline checker and installed cleaner validate roles, pool entries and references', (t) => {
  const { dir, exec, run } = workspace(t);
  const python = run('python3', ['-I', '-c', 'import sys; print(sys.executable)']);
  const beside = join(dir, 'cfg');
  const cwd = join(dir, 'caller');
  mkdirSync(join(cwd, 'A9'), { recursive: true }); // File settings look beside the document, even when the caller has this directory.
  mkdirSync(join(beside, 'A1'));
  writeFileSync(join(beside, 'A9'), '');
  const declared = [{ alias: 'A1', dir: '/abs/a1' }];
  const cases = [
    [{ accounts: pool, roles }, true],
    [{ roles: { writer: {} } }], [{ roles: { impl: { typo: 'x' } } }],
    ...['base_url', 'env_key', 'api_key', 'model_provider'].map((key) => [{ roles: { impl: { [key]: 'example' } } }]),
    [{ roles: { impl: { model: 'https://example.invalid' } } }],
    [{ roles: { impl: { agent: 'claude', profile: 'x' } } }],
    [{ roles: { impl: { profile: 'bad/path' } } }],
    [{ accounts: [{ ...pool[0], token: 'example' }] }],
    [{ accounts: [pool[0], { ...pool[1], alias: 'Alpha' }] }],
    [{ accounts: [pool[0], { ...pool[1], dir: pool[0].dir }] }],
    [{ accounts: pool, roles: { reviewer: { accounts: ['Unknown'] } } }],
    [{ accounts: pool, roles: { reviewer: { agent: 'codex', accounts: ['Beta'] } } }],
    ...['dev-batch', 'dev-eval'].flatMap((skill) => [
      [{ accounts: declared, [skill]: { accounts: ['A1'] } }, false, skill, 'A1'],
      [{ accounts: declared, [skill]: { accounts: ['A1'] } }, false, skill, 'A1', beside],
      [{ accounts: ['pool-dir'], [skill]: { accounts: ['A1'] } }, false, skill, 'A1', beside],
      [{ accounts: [{ alias: 'rel/dir', dir: 'pool-dir' }], [skill]: { accounts: ['rel/dir'] } }, false, skill, 'rel/dir'],
      [{ [skill]: { accounts: ['A9'] } }, false, skill, 'A9'],
      [{ [skill]: { accounts: ['A9'] } }, false, skill, 'A9', beside],
    ]),
  ];
  for (const [document, ok, skill, entry, folder = dir] of cases) {
    const path = join(folder, 'example.json');
    writeFileSync(path, JSON.stringify(document));
    for (const [cmd, args] of [[process.execPath, [checker]], [python, [...parseClean, cleaner]]]) {
      const r = exec(cmd, args, { DEV_SKILLS_CONFIG: path, PATH: dir }, cwd);
      assert.equal(r.status, ok ? 0 : 2, JSON.stringify(document) + r.stderr);
      if (entry) assertAccountError(r.stderr, `${path}: ${skill}.accounts`, entry);
    }
  }
});

// Capture the directory supplied to Claude without consulting any real account.
function emailLookup(dir) {
  const args = join(dir, 'eval-args');
  const stub = join(dir, 'claude');
  writeFileSync(args, 'dev-reply reader@example.invalid');
  writeFileSync(stub, '#!/bin/sh\nprintf "%s\\n" "$CLAUDE_CONFIG_DIR" >> "$CALLS"\necho \'{"email":"reader@example.invalid"}\'\n');
  chmodSync(stub, 0o755);
  return [join(skills, 'dev-eval/scripts/eval.mjs'), args];
}

test('batch and email lookup reject alias-like environment entries before account lookup', (t) => {
  const { dir, env, exec } = workspace(t);
  const accounts = [{ alias: 'A1', dir: '/abs/a1' }, { alias: 'rel/dir', dir: 'pool-dir' }];
  writeFileSync(env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts }));
  mkdirSync(join(dir, 'A1')); // A declared alias wins over a directory in the working directory.
  mkdirSync(join(dirname(env.DEV_SKILLS_CONFIG), 'A9')); // Only the working directory counts here.
  const lookup = emailLookup(dir);
  const calls = join(dir, 'calls');
  for (const [name, args] of [
    ['DEV_BATCH_ACCOUNTS', [batch, 'ask', 'init']], ['DEV_EVAL_ACCOUNTS', lookup], ['DEV_BATCH_ACCOUNTS', lookup],
  ]) {
    for (const [raw, entry] of [['A1', 'A1'], ['A9', 'A9'], ['["A9"]', 'A9'], ['rel/dir', 'rel/dir']]) {
      const result = exec(process.execPath, args, { [name]: raw, PATH: dir, CALLS: calls });
      assert.equal(result.status, 2, result.stdout + result.stderr);
      const message = args === lookup ? result.stderr : JSON.parse(result.stdout).detail;
      assertAccountError(message, name, entry);
      assert.equal(message.includes("role's accounts list"), args[0] === batch && accounts.some((a) => a.alias === entry), message);
      assert.equal(existsSync(calls), false);
    }
  }
});

test('skill account lists and environment overrides resolve directory strings and objects from their own base', (t) => {
  const { dir, env, run } = workspace(t);
  const folder = dirname(env.DEV_SKILLS_CONFIG);
  const cwd = join(dir, 'work');
  mkdirSync(cwd);
  for (const base of [folder, cwd]) {
    mkdirSync(join(base, 'acct'));
    symlinkSync('acct', join(base, 'linked'));
  }
  const lookup = emailLookup(dir);
  const calls = join(dir, 'calls');
  const absolute = join(dir, 'absolute');
  for (const [entry, fromFile, fromEnv] of [
    [absolute, absolute, absolute], ['~', dir, dir], ['~/acct', join(dir, 'acct'), join(dir, 'acct')],
    ...['rel/dir', './acct', 'acct', 'linked'].map((p) => [p, join(folder, p), join(cwd, p)]),
    [{ alias: 'A1', dir: 'a1' }, join(folder, 'a1'), join(cwd, 'a1')],
  ]) {
    const section = { accounts: [entry] };
    writeFileSync(env.DEV_SKILLS_CONFIG, JSON.stringify({ 'dev-batch': section, 'dev-eval': section }));
    run(process.execPath, [checker]);
    run('python3', [...parseClean, cleaner]);
    const settings = readSettings(env);
    for (const skill of ['dev-batch', 'dev-eval']) {
      assert.deepEqual(settings[skill].accounts, [typeof entry === 'string' ? fromFile : { ...entry, dir: fromFile }]);
    }
    const raw = typeof entry === 'string' ? entry : JSON.stringify([entry]);
    const ask = JSON.parse(run(process.execPath, [batch, 'ask', 'init'], { DEV_BATCH_ACCOUNTS: raw }, cwd));
    assert.deepEqual(ask.settings.accounts, [{ alias: 'A1', dir: fromEnv }]);
    writeFileSync(calls, '');
    run(process.execPath, lookup, { DEV_EVAL_ACCOUNTS: raw, PATH: dir, CALLS: calls }, cwd);
    assert.equal(readFileSync(calls, 'utf8').trimEnd(), fromEnv);
  }
});

test('both readers quote non-ASCII account entries and suggest a role list only for declared aliases', (t) => {
  const { env, exec } = workspace(t);
  const path = env.DEV_SKILLS_CONFIG;
  const accounts = [{ alias: 'Ä1', dir: 'acct' }];
  for (const [skill, entry, roleHint] of [
    ['dev-batch', 'Ä1', true], ['dev-batch', 'é', false],
    ['dev-eval', 'Ä1', false], ['dev-eval', 'é', false],
  ]) {
    writeFileSync(path, JSON.stringify({ accounts, [skill]: { accounts: [entry] } }));
    const js = exec(process.execPath, [checker]);
    const py = exec('python3', [...parseClean, cleaner]);
    assert.equal(js.status, 2, js.stderr);
    assert.equal(py.status, 2, py.stderr);
    assertAccountError(js.stderr, `${path}: ${skill}.accounts`, entry);
    assert.equal(js.stderr.includes("role's accounts list"), roleHint, js.stderr);
    assert.ok(py.stderr.endsWith(js.stderr), py.stderr);
  }
});

test('batch resolves an implementation preference independently at each level', (t) => {
  const { dir, run } = workspace(t);
  const path = join(dir, 'role.json');
  for (const [arg, variable, section, shared, value, source] of [
    ['command', 'variable', 'section', 'role', 'command', 'argument'],
    [null, 'variable', 'section', 'role', 'variable', 'environment'],
    [null, null, 'section', 'role', 'section', 'file'],
    [null, null, null, 'role', 'role', 'shared'],
    [null, null, null, null, null, 'default'],
  ]) {
    writeFileSync(path, JSON.stringify({ roles: { impl: shared ? { model: shared } : {} }, 'dev-batch': section ? { impl_model: section } : {} }));
    const result = JSON.parse(run(process.execPath, [batch, 'ask', 'init', ...(arg ? ['impl_model=' + arg] : [])],
      { DEV_SKILLS_CONFIG: path, DEV_BATCH_IMPL_MODEL: variable ?? undefined }));
    assert.deepEqual([result.settings.impl_model, result.sources.impl_model], [value, source]);
  }
});

test('every batch alias warns alone and conflicts with its replacement within the same input', (t) => {
  const { dir, exec } = workspace(t);
  const path = join(dir, 'aliases.json');
  const invoke = (fields, env, args) => {
    writeFileSync(path, JSON.stringify({ 'dev-batch': { ...fields } }));
    return exec(process.execPath, [batch, 'ask', 'init', ...args], { DEV_SKILLS_CONFIG: path, ...env });
  };
  for (const [old, key, value] of [
    ['implement', 'impl', 'codex'], ['implement_profile', 'impl_profile', 'sample'],
    ['writer', 'fixer', 'codex'], ['writer_profile', 'fixer_profile', 'sample'],
    ['writer_model', 'fixer_model', 'sample-model'], ['writer_effort', 'fixer_effort', 'high'],
  ]) {
    for (const layer of ['argument', 'environment', 'file']) {
      for (const spellings of [[old], [key], [old, key]]) {
        const entries = Object.fromEntries(spellings.map((name) => [name, value]));
        const fields = key.endsWith('_profile') ? { [key.split('_')[0]]: 'codex' } : {};
        const variable = (k) => 'DEV_BATCH_' + k.toUpperCase();
        const result = invoke({ ...fields, ...(layer === 'file' && entries) },
          layer === 'environment' ? Object.fromEntries(spellings.map((k) => [variable(k), value])) : {},
          layer === 'argument' ? spellings.map((k) => k + '=' + value) : []);
        const out = JSON.parse(result.stdout);
        if (spellings.length === 2) {
          assert.equal(result.status, 2);
          assert.match(out.detail, /specify only one/);
        } else {
          assert.equal(result.status, 0, result.stderr);
          assert.deepEqual([out.settings[key], out.sources[key]], [value, layer]);
          assert.equal(result.stderr.includes('deprecated'), spellings[0] === old);
        }
      }
    }
  }
});

test('both settings readers accept only the two request-pack planning modes', (t) => {
  const { dir, exec } = workspace(t);
  const config = join(dir, 'planning.json');
  for (const [mode, valid] of [['ft-sty', true], ['free', true], ['issues', false], [true, false]]) {
    writeFileSync(config, JSON.stringify({ 'dev-analyse-rp': { mode } }));
    for (const [cmd, args] of [[process.execPath, [join(skills, '../scripts/check-settings.mjs')]], ['python3', [...parseClean, cleaner]]]) {
      const result = exec(cmd, args, { DEV_SKILLS_CONFIG: config });
      assert.equal(result.status, valid ? 0 : 2, result.stderr);
      if (!valid) assert.match(result.stderr, /dev-analyse-rp\.mode/);
    }
  }
});

test('the standalone Python inventory matches every shipped setting', (t) => {
  const { run } = workspace(t);
  const schema = JSON.parse(run('python3', ['-I', '-c', 'import json,runpy,sys; print(json.dumps(runpy.run_path(sys.argv[1])["SETTINGS_SCHEMA"]))', cleaner]));
  assert.deepEqual(schema, JSON.parse(readFileSync(new URL('../scripts/settings-schema.json', import.meta.url))));
});

test('legacy interview JSON keys warn, agree with their replacements and reject collisions in both readers', (t) => {
  const { dir, exec } = workspace(t);
  const path = join(dir, 'languages.json');
  const input = join(dir, 'args.json');
  writeFileSync(input, JSON.stringify({ repo, text: '#1', candidates: [], askEnv: '', noteEnv: '', sessionText: '' }));
  const cli = join(skills, 'dev-interview/scripts/check-interview.mjs');
  for (const key of ['ask', 'note']) {
    const old = key + '-lang', current = key + '_lang';
    for (const names of [[old], [current], [old, current]]) {
      writeFileSync(path, JSON.stringify({ 'dev-interview': Object.fromEntries(names.map((name) => [name, 'de'])) }));
      for (const [cmd, args] of [[process.execPath, [cli, 'args', '--input', input]], ['python3', [...parseClean, cleaner]]]) {
        const result = exec(cmd, args, { DEV_SKILLS_CONFIG: path });
        assert.equal(result.status, names.length === 2 ? 2 : 0);
        if (names.length === 2) assert.match(result.stderr, /specify only one/);
        else {
          assert.equal(result.stderr.includes('deprecated'), names[0] === old);
          if (cmd === process.execPath) assert.deepEqual(JSON.parse(result.stdout)[key], { value: 'de', source: 'file' });
        }
      }
    }
  }
});

test('both shipped readers validate the root child compaction preset', (t) => {
  const { dir, exec } = workspace(t);
  const path = join(dir, 'preset.json');
  for (const [value, valid] of [[undefined, true], [320000, true], [368000, true], [0, true], [-1, true],
    [1.5, false], [true, false], ['320000', false]]) {
    writeFileSync(path, JSON.stringify({ model_auto_compact_token_limit: value }));
    for (const [bin, args] of [[process.execPath, [join(skills, '../scripts/check-settings.mjs')]], ['python3', [...parseClean, cleaner]]]) {
      const result = exec(bin, args, { DEV_SKILLS_CONFIG: path });
      assert.equal(result.status === 0, valid, result.stderr);
      if (!valid) assert.match(result.stderr + result.stdout, /model_auto_compact_token_limit/);
    }
  }
});

test('JSON settings preserve ordered and singleton Codex profiles and validate each key', (t) => {
  const { env } = workspace(t);
  const load = (settings) => {
    writeFileSync(env.DEV_SKILLS_CONFIG, JSON.stringify(settings));
    return readSettings(env);
  };
  for (const role of ['impl', 'reviewer', 'fixer']) {
    const key = role + '_profile';
    const surfaces = [(value) => ({ roles: { [role]: { agent: 'codex', profile: value } } }),
      (value) => ({ 'dev-batch': { [key]: value } })];
    if (role !== 'impl') surfaces.push((value) => ({ 'dev-review-pr': { [key]: value } }));
    for (const document of surfaces) {
      for (const value of [['chatgpt'], ['chatgpt', 'azure']]) assert.deepEqual(load(document(value)), document(value));
      for (const bad of [[], [''], ['ok', 'ok'], ['bad.name'], [123], 'chatgpt,azure']) assert.throws(() => load(document(bad)), /profile/);
    }
  }
  for (const skill of ['dev-batch', 'dev-review-pr']) {
    for (const cap of [1, 70, 100]) load({ [skill]: { codex_usage_cap: cap } });
    for (const cap of [0, 101, 70.5]) assert.throws(() => load({ [skill]: { codex_usage_cap: cap } }), /codex_usage_cap/);
  }
});

test('a review resolves profile lists on its settings surfaces and refuses invalid environment values', t => {
  const { env, exec, run } = workspace(t);
  const helper = join(skills, 'dev-review-pr/scripts/launch-phase.mjs');
  for (const role of ['reviewer', 'fixer']) {
    const key = role + '_profile';
    const variable = 'DEV_REVIEW_PR_' + key.toUpperCase();
    const names = ['chatgpt', 'azure'];
    for (const [document, extra] of [
      [{ roles: { [role]: { agent: 'codex', profile: names } } }, {}],
      [{ 'dev-review-pr': { [role]: 'codex', [key]: names, codex_usage_cap: 1 } }, {}],
      [{ 'dev-review-pr': { [role]: 'codex' } }, { [variable]: 'chatgpt,azure', DEV_REVIEW_PR_CODEX_USAGE_CAP: '100' }],
    ]) {
      writeFileSync(env.DEV_SKILLS_CONFIG, JSON.stringify(document));
      assert.deepEqual(JSON.parse(run(process.execPath, [helper, 'settings'], extra))[role].profile, names);
    }
    for (const invalid of ['chatgpt,', 'chatgpt,chatgpt', 'chatgpt,bad.name', '[]']) {
      const result = exec(process.execPath, [helper, 'settings'], { [variable]: invalid });
      assert.equal(result.status, 2);
      assert.match(result.stderr, new RegExp(key));
    }
    for (const invalid of ['0', '101', '70.5']) {
      const result = exec(process.execPath, [helper, 'settings'], { DEV_REVIEW_PR_CODEX_USAGE_CAP: invalid });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /codex_usage_cap/);
    }
  }
});

test('review settings name usage_cap when an inherited cap is invalid', t => {
  const { env, exec } = workspace(t);
  const args = [join(skills, 'dev-review-pr/scripts/launch-phase.mjs'), 'settings'];
  for (const [document, extra] of [
    [{ 'dev-review-pr': { usage_cap: 101 } }, {}],
    [{}, { DEV_REVIEW_PR_USAGE_CAP: '101' }],
    [{}, { DEV_REVIEW_PR_USAGE_CAP: '0' }],
    [{}, { DEV_REVIEW_PR_USAGE_CAP: 'abc' }],
  ]) {
    writeFileSync(env.DEV_SKILLS_CONFIG, JSON.stringify(document));
    const result = exec(process.execPath, args, extra);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /\busage_cap\b/);
  }
});
