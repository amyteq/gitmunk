import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const skills = fileURLToPath(new URL('../skills/', import.meta.url));
const fixture = fileURLToPath(new URL('./settings.json', import.meta.url));
const repo = 'example-org/example-repo';
const batch = join(skills, 'dev-batch/scripts/batch.mjs');
const cleaner = join(skills, 'dev-clean/scripts/dev_clean.py');

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, PATH: process.env.PATH, DEV_SKILLS_CONFIG: fixture };
  const exec = (cmd, args, extra = {}) => spawnSync(cmd, args, { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8' });
  const run = (cmd, args, extra) => {
    const result = exec(cmd, args, extra);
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

function checkPrecedence(t) {
  const { dir, run } = workspace(t);
  copyFileSync(fixture, join(dir, 'dev-skills.json'));
  const other = join(dir, 'other.json');
  writeFileSync(other, '{"dev-reply":{"since":"2d"}}');
  const missing = [undefined, join(dir, 'missing.json'), other];
  for (const [path, env, arg, source, cap, age] of [
    [fixture, '7', '8', 'argument', 8, 8], [fixture, '7', null, 'environment', 7, 7],
    [fixture, null, null, 'file', 3, 12.5], ...missing.flatMap((path) => [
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
      assert.deepEqual([ask.settings.reviewer_profile, ask.settings.writer_profile], ['review-example', 'write-example']);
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
    ['{"unknown":{}}', /unknown/], ['{"lang":"de"}', /lang/],
    ['{"dev-reply":{"sinc":"2d"}}', /dev-reply\.sinc/], ['{"dev-batch":{"cap":{}}}', /dev-batch\.cap/],
    ['{"dev-batch":{"authorization":"yes"}}', /dev-batch\.authorization/],
    ['{"dev-batch":{"usage_cap":101}}', /dev-batch\.usage_cap/],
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
  const packet = JSON.parse(run(process.execPath, [join(skills, 'dev-analyse-rp/result-packet.mjs'), 'root', '--run', id]));
  assert.equal(packet.root, join(dir, 'packets', id));
  assert.equal(packet.cite, `dev-analyse-rp.root/${id}/`);
  assert.ok(existsSync(packet.root));
  rmSync(join(dir, 'packets'), { recursive: true });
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
  const result = run(process.execPath, [join(skills, 'dev-export/scripts/export.mjs'), session, args], { CLAUDE_CONFIG_DIR: source });
  assert.equal(result.split('\n')[0], join(dir, 'archive.zip'));
  const entries = JSON.parse(run('python3', ['-I', '-c', `import zipfile, json
with zipfile.ZipFile("archive.zip") as z:
    print(json.dumps([json.loads(z.read("metrics.jsonl")), z.read("transcripts/${session}.jsonl").decode()]))`]));
  assert.equal(entries[0].project, 'sample');
  assert.ok(entries[1].includes('Read example'));
  assert.ok(!entries[1].includes(repo));
  const evalModule = new URL('../skills/dev-eval/scripts/eval.mjs', import.meta.url);
  const records = JSON.parse(run(process.execPath, ['--input-type=module', '-e',
    `import { localRecords } from ${JSON.stringify(evalModule.href)}; console.log(JSON.stringify(localRecords('eval-records')))`]));
  assert.equal(records[0].project, 'sample');

  const stub = join(dir, 'claude');
  writeFileSync(stub, '#!/bin/sh\nprintf \'%s\\n\' \'{"email":"reader@example.invalid"}\'\n');
  chmodSync(stub, 0o755);
  writeFileSync(args, 'dev-reply reader@example.invalid');
  const fallback = join(dir, 'fallback.json');
  const data = JSON.parse(readFileSync(fixture, 'utf8'));
  delete data['dev-eval'];
  writeFileSync(fallback, JSON.stringify(data));
  for (const [file, extra, expected] of [
    [fixture, {}, 'eval-example'], [fallback, {}, 'batch-example'],
    [fixture, { DEV_BATCH_ACCOUNTS: '[{"alias":"batch-env","dir":"eval-records"}]' }, 'batch-env'],
    [fixture, { DEV_BATCH_ACCOUNTS: 'batch-records', DEV_EVAL_ACCOUNTS: '[{"alias":"eval-env","dir":"eval-records"}]' }, 'eval-env'],
  ]) {
    const evaluation = JSON.parse(run(process.execPath, [join(skills, 'dev-eval/scripts/eval.mjs'), args],
      { PATH: dir + ':' + env.PATH, DEV_SKILLS_CONFIG: file, ...extra }));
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

test('the standalone Python inventory matches every shipped setting', (t) => {
  const { run } = workspace(t);
  const schema = JSON.parse(run('python3', ['-I', '-c', 'import json,runpy,sys; print(json.dumps(runpy.run_path(sys.argv[1])["SETTINGS_SCHEMA"]))', cleaner]));
  assert.deepEqual(schema, JSON.parse(readFileSync(new URL('../scripts/settings-schema.json', import.meta.url))));
});
