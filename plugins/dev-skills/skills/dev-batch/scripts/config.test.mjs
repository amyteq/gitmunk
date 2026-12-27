import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readSettings, roleDefaults } from '../../../scripts/settings.mjs';
import { InputError, ROLE_ACCOUNT_KEYS, askQuestions, deriveAbbr, parseInvocation, repoStateDir, resolveConfig, resolveSettings, reviewEnvironment, roleAccountSources,
  savedSettings, stageCompaction, srcKey, stateDir, validateStageAccounts } from './config.mjs';
import { stubBin, tempDir, withPath } from './test-helpers.mjs';

const pick = (obj, keys) => Object.fromEntries(keys.split(' ').map((k) => [k, obj[k]]));

test('defaults match the design', () => {
  const { values, sources } = resolveSettings({}, {});
  assert.deepEqual(pick(values, 'cap usage_cap merge reviewer fixer rounds model effort autocompact mcp'),
    { cap: 4, usage_cap: 80, merge: 'auto', reviewer: 'codex', fixer: 'claude', rounds: 10,
      model: 'opus', effort: 'xhigh', autocompact: '320k', mcp: 'none' });
  assert.equal(sources.cap, 'default');
});

test('argument beats environment beats default', () => {
  const { values, sources } = resolveSettings({ cap: '2' }, { DEV_BATCH_CAP: '6', DEV_BATCH_MODEL: 'claude-opus-5-5' });
  assert.equal(values.cap, 2); assert.equal(sources.cap, 'argument');
  assert.equal(values.model, 'claude-opus-5-5'); assert.equal(sources.model, 'environment');
});

test('the shared settings check accepts both batch account orders', () => {
  const env = { DEV_SKILLS_CONFIG: join(tempDir(), 'settings.json') };
  const check = (order) => {
    writeFileSync(env.DEV_SKILLS_CONFIG, JSON.stringify({ 'dev-batch': { account_order: order } }));
    return readSettings(env)['dev-batch'].account_order;
  };
  for (const order of ['usage', 'pool']) assert.equal(check(order), order);
  for (const invalid of ['first', '', 1, null]) assert.throws(() => check(invalid), /dev-batch\.account_order: expected usage or pool/);
});

test('review thresholds and cap resolve through the batch settings paths', () => {
  const keys = ['review_long_round', 'review_long_reopens', 'review_usage_cap'];
  const args = parseInvocation('init review_long_round=6 review_long_reopens=3 review_usage_cap=70').args;
  const env = Object.fromEntries(keys.map((k) => [`DEV_BATCH_${k.toUpperCase()}`, args[k]]));
  const file = { review_long_round: 6, review_long_reopens: 3, review_usage_cap: 70 };
  for (const [input, source, expected] of [
    [[{}, {}], 'default', [5, 2, 80]], [[{ usage_cap: '60' }, {}], 'default', [5, 2, 60]],
    [[args, {}, {}], 'argument', [6, 3, 70]], [[{}, env], 'environment', [6, 3, 70]],
    [[{}, {}, file], 'file', [6, 3, 70]],
  ]) {
    const { values, sources } = resolveSettings(...input);
    assert.deepEqual(keys.map((k) => values[k]), expected);
    assert.ok(keys.every((k) => sources[k] === source));
  }
  const old = savedSettings({ usage_cap: 65, impl: 'claude', reviewer: 'codex', fixer: 'claude' });
  assert.deepEqual(keys.map((k) => old[k]), [5, 2, 65]);
  const edit = resolveConfig(old, { usage_cap: '78' }, {}, {});
  assert.equal(edit.values.review_usage_cap, 78);
  assert.equal(edit.sources.review_usage_cap, 'default');
  for (const key of keys.slice(0, 2)) {
    assert.equal(resolveSettings({ [key]: String(Number.MAX_SAFE_INTEGER) }, {}).values[key], Number.MAX_SAFE_INTEGER);
    for (const value of ['0', '1.5', '9007199254740992']) assert.throws(() => resolveSettings({ [key]: value }, {}), InputError);
  }
});

test('batch provider overrides skip only the shared fields for a different agent', () => {
  const shared = roleDefaults({ roles: {
    impl: { agent: 'codex', profile: 'build' },
    reviewer: { agent: 'claude', model: 'opus', effort: 'high' },
    fixer: { agent: 'codex', profile: 'fix' },
  } }, ['impl', 'reviewer', 'fixer']);
  const { values, sources } = resolveSettings({ impl: 'claude' }, { DEV_BATCH_REVIEWER: 'codex' },
    { fixer: 'claude', fixer_model: 'sonnet' }, shared);
  assert.deepEqual([values.impl_profile, values.reviewer_model, values.reviewer_effort, values.fixer_profile], [null, null, null, null]);
  assert.deepEqual([sources.impl_profile, sources.reviewer_model, sources.reviewer_effort, sources.fixer_profile],
    ['default', 'default', 'default', 'default']);
  const phase = reviewEnvironment(values, 'review');
  assert.deepEqual([phase.DEV_REVIEW_PR_REVIEWER_MODEL, phase.DEV_REVIEW_PR_REVIEWER_EFFORT, phase.DEV_REVIEW_PR_FIXER_MODEL], ['', '', 'sonnet']);

  const env = { DEV_SKILLS_CONFIG: 'roles.json' };
  assert.throws(() => resolveSettings({}, env, {}, { impl_profile: 'build' }), /roles\.json: roles\.impl\.profile: impl_profile needs impl=codex/);
  assert.throws(() => resolveSettings({ impl_profile: 'build' }, env, {}, { impl: 'claude' }), /roles\.json: roles\.impl\.agent: impl_profile needs impl=codex/);
  assert.equal(resolveSettings({ impl: 'codex' }, env, {}, { impl_profile: 'build' }).values.impl_profile, 'build');
});

test('first_party_provider uses argument, environment, shared file, then default', (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { DEV_SKILLS_CONFIG: join(dir, 'settings.json') };
  const writeProvider = (value) => writeFileSync(env.DEV_SKILLS_CONFIG, JSON.stringify({ 'dev-batch': { first_party_provider: value } }));
  const resolve = (args, vars) => resolveSettings(args, vars, readSettings(vars)['dev-batch']);
  const overridden = { ...env, DEV_BATCH_FIRST_PARTY_PROVIDER: 'env-route' };
  writeProvider('file-route');
  for (const [args, vars, provider, source] of [
    [{ first_party_provider: 'arg-route' }, overridden, 'arg-route', 'argument'],
    [{}, overridden, 'env-route', 'environment'],
    [{}, env, 'file-route', 'file'],
    [{}, {}, 'firstParty', 'default'],
  ]) {
    const { values, sources } = resolve(args, vars);
    assert.deepEqual([values.first_party_provider, sources.first_party_provider], [provider, source]);
  }
  for (const invalid of [42, '   ']) {
    writeProvider(invalid);
    assert.throws(() => readSettings(env), /dev-batch\.first_party_provider/);
  }
});

test('accounts accept a JSON array or a comma list and default to CLAUDE_CONFIG_DIR, else ~/.claude', () => {
  const accounts = (args, env) => resolveSettings(args, env).values.accounts;
  assert.deepEqual(accounts({}, { HOME: '/h' }), [{ alias: 'A1', dir: '/h/.claude' }]);
  assert.deepEqual(accounts({}, { HOME: '/h', CLAUDE_CONFIG_DIR: '/c' }), [{ alias: 'A1', dir: '/c' }]);
  assert.deepEqual(accounts({ accounts: '/a, /b' }, {}), [{ alias: 'A1', dir: '/a' }, { alias: 'A2', dir: '/b' }]);
  assert.deepEqual(accounts({}, { DEV_BATCH_ACCOUNTS: '["/a","/b"]' }), [{ alias: 'A1', dir: '/a' }, { alias: 'A2', dir: '/b' }]);
  assert.deepEqual(accounts({ accounts: '[{"alias":"work","dir":"/a"},"/b"]' }, {}), [{ alias: 'work', dir: '/a' }, { alias: 'A2', dir: '/b' }]);
  assert.throws(() => accounts({ accounts: '[]' }, {}), InputError);
  assert.throws(() => accounts({ accounts: '[1]' }, {}), InputError);
  assert.throws(() => accounts({ accounts: '/a,/a' }, {}), InputError);
});

test('config keeps the stored account pool when an unused environment override names an alias', () => {
  const pool = [{ alias: 'work', dir: '/accounts/work' }];
  const { values, sources } = resolveSettings({}, {}, { accounts: pool });
  const resolved = resolveConfig({ ...values, sources }, { cap: '2' }, { DEV_BATCH_ACCOUNTS: 'work' }, {}, { accounts: pool });
  assert.deepEqual(resolved.values.accounts, pool);
  assert.equal(resolved.sources.accounts, 'file');
});

test('a file edit resolves shared fields for the final agent and keeps absent keys and equal values at their saved source', () => {
  const initial = resolveSettings({ reviewer: 'claude', reviewer_effort: 'high', rounds: '7' }, {});
  const saved = { ...initial.values, sources: initial.sources };
  const shared = { reviewer: 'codex', reviewer_model: 'review-model', reviewer_profile: ['first', 'second'] };
  const env = { DEV_BATCH_REVIEWER_MODEL: 'env-model', DEV_BATCH_ROUNDS: 'invalid' };
  const file = { cap: 5, abbr: 'next', merge: 'auto' };
  const preview = resolveConfig(saved, { reviewer: 'claude' }, env, file, shared, true);
  assert.deepEqual(preview.changes.sort((a, b) => a.key.localeCompare(b.key)), [
    { key: 'cap', saved: 4, value: 5, source: 'file' },
    { key: 'reviewer', saved: 'claude', value: 'claude', source: 'config' },
  ]);
  assert.deepEqual([preview.values.rounds, preview.sources.rounds, preview.sources.merge], [7, 'argument', 'default']);
  const routed = resolveConfig(saved, {}, env, file, shared, true);
  assert.deepEqual(routed.changes.find(({ key }) => key === 'reviewer_profile'),
    { key: 'reviewer_profile', saved: null, value: ['first', 'second'], source: 'shared' });
  assert.deepEqual([routed.values.reviewer_effort, routed.sources.reviewer_effort], ['high', 'argument']);
});

test('default review and Codex caps follow usage_cap from a file', () => {
  const { values, sources } = resolveSettings({}, {}, { usage_cap: 80 });
  const saved = { ...values, sources };
  const changes = (usage_cap) => resolveConfig(saved, {}, {}, { usage_cap }, {}, true).changes;
  assert.deepEqual(changes(80), []);
  assert.deepEqual(changes(60).sort((a, b) => a.key.localeCompare(b.key)), [
    { key: 'codex_usage_cap', saved: 80, value: 60, source: 'default' },
    { key: 'review_usage_cap', saved: 80, value: 60, source: 'default' },
    { key: 'usage_cap', saved: 80, value: 60, source: 'file' },
  ]);
});

test('invalid values are refused', () => {
  for (const bad of [{ cap: '0' }, { usage_cap: '101' }, { merge: 'maybe' }, { autocompact: '50k' }, { mcp: '../x.txt' }, { rounds: 'x' }, { reviewer: 'gpt' }])
    assert.throws(() => resolveSettings(bad, {}), InputError, JSON.stringify(bad));
  assert.throws(() => resolveSettings({}, { DEV_BATCH_CAP: 'x' }), InputError);
  const { values } = resolveSettings({ mcp: 'inherit', autocompact: 'auto' }, {});
  assert.equal(values.mcp, 'inherit'); assert.equal(values.autocompact, 'auto');
  assert.equal(resolveSettings({ mcp: '/m/servers.json' }, {}).values.mcp, '/m/servers.json');
});

test('parseInvocation reads quoted values and extra', () => {
  assert.deepEqual(parseInvocation('init src=40 merge=off extra="no UI work"'),
    { sub: 'init', args: { src: '40', merge: 'off' }, extra: 'no UI work' });
  assert.equal(parseInvocation('').sub, 'status');
  assert.deepEqual(parseInvocation('config cap=2 label="a b"').args, { cap: '2', label: 'a b' });
  assert.deepEqual(parseInvocation('config from="next route.json"').args, { from: 'next route.json' });
  for (const sub of ['init', 'status', 'takeover', 'setup', 'add']) {
    assert.throws(() => parseInvocation(`${sub} from=routes.json`), { message: 'unknown key "from"' });
  }
  assert.throws(() => parseInvocation('frobnicate'), InputError);
  assert.throws(() => parseInvocation('init bogus=1'), InputError);
  assert.throws(() => parseInvocation('init src'), InputError);
});

test('abbr', () => {
  assert.equal(deriveAbbr('example-repo'), 'er');
  assert.equal(deriveAbbr('gitmunk'), 'gi');
});

test('state paths', () => {
  assert.equal(stateDir({ owner: 'example-org', repo: 'example-repo', src: { kind: 'issue', number: 40 } }, { XDG_STATE_HOME: '/s' }),
    '/s/dev-batch/example-org/example-repo/i40');
  assert.equal(repoStateDir({ owner: 'o', repo: 'r' }, { HOME: '/h' }), '/h/.local/state/dev-batch/o/r');
  assert.equal(srcKey({ kind: 'discussion', number: 7 }), 'd7');
  assert.equal(srcKey({ kind: 'comment', id: 99 }), 'c99');
});

const ask = (sub, args = {}, context = {}, env = {}) => askQuestions(sub, resolveSettings(args, env), { args, ...context });

test('ask round: init without src asks for it first; given values are not asked; never more than 4', () => {
  const candidates = [{ value: '40', label: '#40 tracker' }];
  const all = ask('init', {}, { candidates });
  assert.deepEqual(all.map((q) => q.key), ['src', 'merge', 'cap', 'model_effort']);
  assert.deepEqual(all[0].options, candidates);
  assert.equal(all[1].options[0].value, 'auto');
  assert.deepEqual(all[2].options.map((o) => o.value), ['4', '2', '6']);
  assert.match(all[0].question, /usage_cap=80 \(default\)/);
  assert.deepEqual(ask('init', { src: '40', merge: 'off' }, { candidates }).map((q) => q.key), ['cap', 'model_effort']);
  assert.throws(() => ask('init', { confirm: 'no' }), InputError);
  assert.deepEqual(ask('init', { src: '40', confirm: 'no' }), []);
  for (const sub of ['init', 'add', 'rm', 'config', 'handover', 'takeover', 'setup']) assert.ok(ask(sub).length <= 4);
});

test('ask round: status, pause, resume, clear and handover ask nothing', () => {
  for (const sub of ['status', 'pause', 'resume', 'clear', 'handover']) assert.deepEqual(ask(sub), []);
  assert.deepEqual(ask('config', { cap: '3' }), []);
  assert.equal(ask('config').length, 4);
  assert.equal(ask('config')[0].options[0].value, 'keep');
});

test('CLAUDE_CODE_AUTO_COMPACT_WINDOW in the environment gives a warning', () => {
  assert.deepEqual(resolveSettings({}, {}).warnings, []);
  const { warnings } = resolveSettings({}, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /CLAUDE_CODE_AUTO_COMPACT_WINDOW/);
});

test('test helpers: a stub on PATH logs argv and answers from its fixture', () => {
  const dir = tempDir();
  stubBin(dir, 'gh', 'process.stdout.write(JSON.stringify(fixture()));');
  const log = join(dir, 'log'); const fixture = join(dir, 'f.json');
  writeFileSync(fixture, '{"ok":1}');
  const out = spawnSync('gh', ['issue', 'list'], { env: { PATH: withPath(dir), STUB_LOG: log, STUB_FIXTURE: fixture }, encoding: 'utf8' });
  assert.equal(out.stdout, '{"ok":1}');
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')).argv, ['issue', 'list']);
});

test('reviewer and fixer model/effort settings default to null and follow the precedence', () => {
  const keys = ['reviewer_model', 'reviewer_effort', 'fixer_model', 'fixer_effort'];
  const { values, sources } = resolveSettings({}, {});
  for (const key of keys) { assert.equal(values[key], null); assert.equal(sources[key], 'default'); }
  const r = resolveSettings({ fixer_effort: 'high' }, { DEV_BATCH_FIXER_EFFORT: 'low', DEV_BATCH_REVIEWER_MODEL: 'gpt-x', DEV_BATCH_REVIEWER_EFFORT: 'medium', DEV_BATCH_FIXER_MODEL: 'sonnet' });
  assert.deepEqual(pick(r.values, keys.join(' ')), { reviewer_model: 'gpt-x', reviewer_effort: 'medium', fixer_model: 'sonnet', fixer_effort: 'high' });
  assert.deepEqual(keys.map((k) => r.sources[k]), ['environment', 'environment', 'environment', 'argument']);
  assert.throws(() => resolveSettings({ reviewer_effort: ' ' }, {}), InputError);
  assert.throws(() => resolveSettings({ fixer_model: '' }, {}), InputError);
  assert.deepEqual(parseInvocation('config reviewer_model=x fixer_effort=high').args, { reviewer_model: 'x', fixer_effort: 'high' });
  assert.ok(!ask('init').some((q) => keys.includes(q.key)));
  assert.ok(!ask('config').some((q) => keys.includes(q.key)));
});

// #103: a Codex profile per review role.
test('reviewer_profile and fixer_profile follow the precedence, take none to clear, and need that role on codex (#103 AC1, AC2)', () => {
  const keys = ['reviewer_profile', 'fixer_profile'];
  const { values, sources } = resolveSettings({}, {});
  for (const key of keys) { assert.equal(values[key], null); assert.equal(sources[key], 'default'); }
  const r = resolveSettings({ fixer: 'codex', fixer_profile: 'azure-x' }, { DEV_BATCH_REVIEWER_PROFILE: 'ro_1', DEV_BATCH_FIXER_PROFILE: 'other' });
  assert.deepEqual(pick(r.values, keys.join(' ')), { reviewer_profile: 'ro_1', fixer_profile: 'azure-x' });
  assert.deepEqual(keys.map((k) => r.sources[k]), ['environment', 'argument']);
  assert.equal(resolveSettings({ fixer: 'codex', fixer_profile: 'none' }, { DEV_BATCH_FIXER_PROFILE: 'x' }).values.fixer_profile, null);
  for (const bad of ['', 'a b', 'a.b', 'x'.repeat(65), '"q"']) assert.throws(() => resolveSettings({ fixer: 'codex', fixer_profile: bad }, {}), InputError);
  assert.throws(() => resolveSettings({ fixer_profile: 'azure-x' }, {}), /fixer_profile needs fixer=codex: fixer is claude/);
  assert.throws(() => resolveSettings({ reviewer: 'claude', fixer: 'codex' }, { DEV_BATCH_REVIEWER_PROFILE: 'x' }), /reviewer_profile needs reviewer=codex/);
  assert.deepEqual(parseInvocation('config fixer_profile=azure-x').args, { fixer_profile: 'azure-x' });
});

test('every profile name in the contract, keep and a leading _ or - included, resolves for both roles and is one launch-phase.mjs --profile takes, which keeps its earlier names and no others (#103 AC1, AC3, F003, F004, F012)', () => {
  const lp = new URL('../../dev-review-pr/scripts/launch-phase.mjs', import.meta.url).pathname;
  const t = tempDir();
  writeFileSync(join(t, 'p.md'), 'x\n');
  // --round 0 fails after the --profile check, so a profile the parser takes stops at --round and nothing starts.
  const parse = (role, name) => spawnSync(process.execPath, [lp, 'run', '--provider', 'codex', '--role', role, '--phase', role === 'writer' ? 'writer' : 'review', '--run-id', 'r1',
    '--round', '0', '--attempt', '1', '--worktree', t, '--expected-head', 'a'.repeat(40), '--prompt', join(t, 'p.md'), '--output', join(t, 'o'), '--meta', join(t, 'm'),
    '--record', join(t, 'r'), '--report', join(t, 'rep'), '--timeout', '5', '--profile', name], { encoding: 'utf8' }).stderr;
  for (const role of ['reviewer', 'fixer']) {
    const key = `${role}_profile`;
    for (const name of ['azure-x', 'A', 'a_b-C9', '9z', 'x'.repeat(64), '-x', '_x', '-', '_', '__proto__', 'keep', 'Keep', 'NONE', 'null']) {
      assert.equal(resolveSettings({ [role]: 'codex', [key]: name }, {}).values[key], name, name);
      assert.equal(resolveSettings({ [role]: 'codex' }, { [`DEV_BATCH_${key.toUpperCase()}`]: name }).values[key], name, name);
      assert.match(parse(role === 'fixer' ? 'writer' : role, name), /--round must be a positive integer/, `${role} ${name}`);
    }
    for (const name of ['', 'a.b', '.x', 'x'.repeat(65)]) assert.throws(() => resolveSettings({ [role]: 'codex', [key]: name }, {}), new RegExp(`${key} must be none or 1-64 letters, digits, _ or -`), name);
  }
  // F012: the helper keeps its earlier names and takes the contract's, and no other.
  for (const name of ['.x', '_x.v1', '-x.v1', 'a b']) assert.match(parse('writer', name), /--profile names one existing Codex configuration profile/, name);
  for (const name of ['ordinary.v1', 'a.b', 'x'.repeat(64)]) assert.match(parse('reviewer', name), /--round must be a positive integer/, name);
});

// #58: named slots and the cost alert.
const ALL = ['refine', 'implement', 'review', 'merge'];
test('slots and cost_alert default to none and off and follow the precedence (AC-3 a)', () => {
  const d = resolveSettings({}, {});
  assert.deepEqual([d.values.slots, d.values.cost_alert, d.sources.slots, d.sources.cost_alert], ['none', 'off', 'default', 'default']);
  const e = resolveSettings({}, { DEV_BATCH_SLOTS: 'e2e=1', DEV_BATCH_COST_ALERT: '3' });
  assert.deepEqual([e.values.slots, e.values.cost_alert, e.sources.slots, e.sources.cost_alert], [[{ name: 'e2e', count: 1, stages: ALL }], 3, 'environment', 'environment']);
  const a = resolveSettings({ slots: 'none', cost_alert: 'off' }, { DEV_BATCH_SLOTS: 'e2e=1', DEV_BATCH_COST_ALERT: '3' });
  assert.deepEqual([a.values.slots, a.values.cost_alert, a.sources.slots, a.sources.cost_alert], ['none', 'off', 'argument', 'argument']);
  assert.deepEqual(parseInvocation('config slots=heavy=3,e2e=1 cost_alert=2.5').args, { slots: 'heavy=3,e2e=1', cost_alert: '2.5' });
});

test('slots parse into name, count and stages; no stage list is every stage (AC-3 a)', () => {
  const slots = (v) => resolveSettings({ slots: v }, {}).values.slots;
  assert.deepEqual(slots('heavy=3,e2e=1,live-api=1:implement+review'), [
    { name: 'heavy', count: 3, stages: ALL }, { name: 'e2e', count: 1, stages: ALL }, { name: 'live-api', count: 1, stages: ['implement', 'review'] }]);
  assert.deepEqual(slots(`${'a'.repeat(32)}=12:merge`), [{ name: 'a'.repeat(32), count: 12, stages: ['merge'] }]);
  assert.equal(resolveSettings({ cost_alert: '1.5' }, {}).values.cost_alert, 1.5);
});

// AC-3 (b): one test per refused value; batch.test.mjs checks exit 2 from `ask` and `config` for the same values.
const REFUSED = [
  ['slots', '=1', 'an empty name'], ['slots', `${'a'.repeat(33)}=1`, 'a name over 32 characters'], ['slots', 'E2E=1', 'an upper-case name'],
  ['slots', 'e2e_x=1', 'a name with _'], ['slots', 'e2e', 'no count'], ['slots', 'e2e=0', 'a count of 0'], ['slots', 'e2e=1.5', 'a fractional count'],
  ['slots', 'e2e=x', 'a count that is not a number'], ['slots', 'e2e=1,e2e=2', 'a duplicate name'], ['slots', 'e2e=1:deploy', 'an unknown stage'],
  ['slots', 'e2e=1:', 'an empty stage'], ['cost_alert', 'lots', 'not a number'], ['cost_alert', '1', 'exactly 1'], ['cost_alert', '0.5', 'below 1'],
  ['cost_alert', '-3', 'a negative number'],
];
for (const [key, value, why] of REFUSED) {
  test(`${key}=${value} is refused naming the key: ${why} (AC-3 b)`, () => {
    assert.throws(() => resolveSettings({ [key]: value }, {}), (e) => e instanceof InputError && e.message.startsWith(`${key} `));
    const env = `DEV_BATCH_${key.toUpperCase()}`;
    assert.throws(() => resolveSettings({}, { [env]: value }), (e) => e instanceof InputError && e.message.startsWith(`${env}: ${key} `));
  });
}

test('saved Claude windows migrate only an absent or defaulted value', () => {
  const stored = (value, source) => savedSettings({ autocompact: value, sources: { autocompact: source } }).autocompact;
  assert.equal(savedSettings({}).autocompact, '320k');
  assert.equal(stored('300k', 'default'), '320k');
  for (const value of ['300k', '368k', 'auto']) {
    assert.equal(stored(value, 'config'), value);
    assert.equal(stored(value, undefined), value);
  }
});

test('batch Claude and its nested review use the same winning stage setting', () => {
  for (const [args, env, file, shared, expected] of [
    [{ model_auto_compact_token_limit: '0' }, {}, { autocompact: '368k' }, {}, 0],
    [{ autocompact: '300k' }, { DEV_BATCH_MODEL_AUTO_COMPACT_TOKEN_LIMIT: '0' }, {}, {}, 300000],
    [{}, {}, { autocompact: 'auto' }, { model_auto_compact_token_limit: -1 }, 'auto'],
  ]) {
    const { values, sources } = resolveSettings(args, env, file, shared);
    const s = { ...values, sources };
    assert.equal(stageCompaction(s, false).requested, expected);
    const review = reviewEnvironment(s, 'review');
    assert.equal(review.DEV_REVIEW_PR_CLAUDE_AUTOCOMPACT, String(expected));
  }
});

test('the Claude stage accepts signed token counts and keeps auto distinct from off', () => {
  for (const [setting, expected] of [['0', null], ['-1', null], ['368001', '368001'], ['368k', '368k'], ['auto', 'auto']]) {
    const { values, sources } = resolveSettings({ autocompact: setting }, {});
    assert.equal(stageCompaction({ ...values, sources }, false).window, expected);
  }
});


test('ordered Codex roles keep singleton arrays and inherit the batch cap on reconfiguration', () => {
  const list = ['chatgpt', 'azure'];
  for (const role of ['impl', 'reviewer', 'fixer']) {
    const key = role + '_profile';
    const agent = { [role]: 'codex' };
    for (const inputs of [
      [{ ...agent, [key]: 'chatgpt,azure' }, {}],
      [agent, { ['DEV_BATCH_' + key.toUpperCase()]: 'chatgpt,azure' }],
      [agent, {}, { [key]: list }],
      [{}, {}, {}, { ...agent, [key]: list }],
    ]) assert.deepEqual(resolveSettings(...inputs).values[key], list);
    assert.deepEqual(resolveSettings(agent, {}, { [key]: ['chatgpt'] }).values[key], ['chatgpt']);
    for (const value of [[], 'chatgpt,', 'chatgpt,chatgpt', 'chatgpt,bad.name'])
      assert.throws(() => resolveSettings({ ...agent, [key]: value }, {}), new RegExp(key));
  }
  const { values, sources } = resolveSettings({ usage_cap: '70', reviewer_profile: 'chatgpt,azure' }, {});
  assert.equal(values.codex_usage_cap, 70);
  assert.equal(resolveConfig({ ...values, sources }, { usage_cap: '65' }, {}, {}).values.codex_usage_cap, 65);
  const env = reviewEnvironment(values, 'review');
  assert.equal(env.DEV_REVIEW_PR_CODEX_USAGE_CAP, '70');
  assert.equal(env.DEV_REVIEW_PR_REVIEWER_PROFILE, 'chatgpt,azure');
  const singleton = resolveSettings({ fixer: 'codex' }, {}, { fixer_profile: ['chatgpt'] }).values;
  assert.equal(reviewEnvironment(singleton, 'review').DEV_REVIEW_PR_FIXER_PROFILE, '["chatgpt"]');
  for (const value of ['0', '101', '70.5']) assert.throws(() => resolveSettings({}, { DEV_BATCH_CODEX_USAGE_CAP: value }), /codex_usage_cap/);
});

test('coordinator failover defaults off and resolves argument, environment and file settings', () => {
  const file = { coordinator_failover: 'on' };
  const env = { DEV_BATCH_COORDINATOR_FAILOVER: 'off' };
  for (const [args, vars, config, value, source] of [
    [{}, {}, {}, 'off', 'default'], [{}, {}, file, 'on', 'file'], [{}, env, file, 'off', 'environment'],
    [file, env, {}, 'on', 'argument'],
  ]) {
    const { values, sources } = resolveSettings(args, vars, config);
    assert.deepEqual([values.coordinator_failover, sources.coordinator_failover], [value, source]);
  }
  assert.equal(savedSettings({}).coordinator_failover, 'off');
});

test('#201 role account lists resolve against the pool and agents after the edit, and the refusal names the config keys', () => {
  const pool = [{ alias: 'A1', dir: '/a1' }, { alias: 'A2', dir: '/a2' }];
  const only1 = JSON.stringify([pool[0]]);
  const created = resolveSettings({ reviewer: 'claude', accounts: JSON.stringify(pool) }, {}, {}, { reviewer_accounts: ['A2'] });
  assert.deepEqual([created.values.roleAccounts, created.sources.reviewer_accounts, created.sources.impl_accounts], [{ reviewer: ['A2'] }, 'shared', undefined]);
  // AC-3, AC-5: a list saved before #201 has no source and shows `stored`; no list shows `default`. Both are read, never saved.
  const saved = savedSettings({ ...created.values, sources: {} });
  assert.deepEqual([roleAccountSources(saved), ROLE_ACCOUNT_KEYS.filter((key) => key in saved.sources)],
    [{ impl_accounts: 'default', reviewer_accounts: 'stored', fixer_accounts: 'default' }, []]);
  assert.equal(roleAccountSources(savedSettings({ ...created.values, sources: created.sources })).reviewer_accounts, 'shared');
  assert.equal(roleAccountSources({ roleAccounts: {}, sources: { reviewer_accounts: 'config' } }).reviewer_accounts, 'config'); // a cleared list keeps its source
  assert.equal(roleAccountSources({ roleAccounts: { reviewer: ['A2'] }, sources: { reviewer_accounts: 'default' } }).reviewer_accounts, 'default'); // a recorded source wins
  const edit = (args) => resolveConfig(saved, args, {}, {});
  assert.deepEqual([edit({}).values.roleAccounts, edit({}).sources.reviewer_accounts], [{ reviewer: ['A2'] }, 'stored']);
  // AC-1, AC-2: none clears, a list replaces, both with source config.
  assert.deepEqual([edit({ reviewer_accounts: 'none' }).values.roleAccounts, edit({ reviewer_accounts: 'none' }).sources.reviewer_accounts], [{}, 'config']);
  assert.deepEqual(edit({ reviewer_accounts: 'A1' }).values.roleAccounts, { reviewer: ['A1'] });
  assert.deepEqual(edit({ reviewer_accounts: 'A1,A2', impl_accounts: 'A2', fixer_accounts: 'A2,A1' }).values.roleAccounts,
    { reviewer: ['A1', 'A2'], impl: ['A2'], fixer: ['A2', 'A1'] });
  assert.deepEqual(edit({ fixer: 'codex', fixer_accounts: 'none' }).values.roleAccounts, { reviewer: ['A2'] }); // D2: none for any role
  assert.deepEqual(edit({ reviewer: 'codex' }).values.roleAccounts, { reviewer: ['A2'] }); // a kept list stays inert
  for (const [args, message] of [
    [{ reviewer_accounts: 'A3' }, 'reviewer_accounts must be none or aliases of the batch pool (A1, A2) separated by commas: A3'],
    [{ reviewer_accounts: '' }, 'reviewer_accounts must be none or aliases of the batch pool (A1, A2) separated by commas: '],
    [{ reviewer_accounts: 'A1,' }, 'reviewer_accounts must be none or aliases of the batch pool (A1, A2) separated by commas: A1,'],
    [{ reviewer_accounts: 'A1,A1' }, 'reviewer_accounts repeats an alias: A1,A1'],
    [{ fixer: 'codex', fixer_accounts: 'A1' }, 'fixer_accounts requires fixer=claude: fixer is codex'], // D2
    [{ accounts: only1, reviewer_accounts: 'A2' }, 'reviewer_accounts must be none or aliases of the batch pool (A1) separated by commas: A2'], // D3
  ]) assert.throws(() => edit(args), { message }, JSON.stringify(args));
  assert.throws(() => edit({ reviewer_accounts: 'A3' }), InputError);
  // AC-4, D5: config names its keys, init the shared file's.
  const narrowed = edit({ accounts: only1 }).values;
  assert.throws(() => validateStageAccounts(narrowed, true), { message: 'review: no batch account satisfies reviewer_accounts' });
  assert.throws(() => validateStageAccounts(narrowed), { message: 'review: no batch account satisfies roles.reviewer.accounts' });
  const both = resolveConfig(savedSettings({ ...created.values, roleAccounts: { reviewer: ['A2'], fixer: ['A2'] } }), { accounts: only1 }, {}, {}).values;
  assert.throws(() => validateStageAccounts(both, true), { message: 'review: no batch account satisfies reviewer_accounts and fixer_accounts' });
  const fixed = edit({ accounts: only1, reviewer_accounts: 'none' }).values;
  validateStageAccounts(fixed, true);
  assert.deepEqual([fixed.accounts.map((a) => a.alias), fixed.roleAccounts], [['A1'], {}]);
  // D6: only config takes the keys, and giving one there asks nothing else.
  assert.deepEqual(parseInvocation('config reviewer_accounts=A1,A2').args, { reviewer_accounts: 'A1,A2' });
  // A role list's double quotes take a backslash escape; other keys' quotes stay as before #201 (D9).
  assert.deepEqual(parseInvocation(String.raw`config extra="x\" reviewer_accounts="y \"z\""`), { sub: 'config', args: { reviewer_accounts: 'y "z"' }, extra: 'x\\' });
  // Only `\"` and `\\` are escapes, any other backslash stays; glued to other text, the word is read as before #201.
  assert.deepEqual(parseInvocation(String.raw`config reviewer_accounts="ACME\Blue Team,a\\b\"c"`).args, { reviewer_accounts: String.raw`ACME\Blue Team,a\b"c` });
  assert.deepEqual(parseInvocation('config fixer_accounts="a\\\n\\"b"').args, { fixer_accounts: 'a\\\n"b' });
  assert.throws(() => parseInvocation(String.raw`config reviewer_accounts="Team \"Blue\""cap=7`), { message: String.raw`expected key=value, got "Blue\""cap=7"` });
  assert.throws(() => parseInvocation(String.raw`config extra="note"reviewer_accounts="Team \"Blue\""`), { message: String.raw`expected key=value, got "Blue\"""` });
  for (const sub of ['init', 'add', 'setup']) assert.throws(() => parseInvocation(`${sub} reviewer_accounts=A1`), { message: 'unknown key "reviewer_accounts"' });
  assert.deepEqual(askQuestions('config', edit({ reviewer_accounts: 'A1' }), { args: { reviewer_accounts: 'A1' } }), []);
});

test('#291 AC-2.6 only review receives the row abbreviation', () => {
  for (const stage of ['refine', 'implement', 'merge', 'review']) {
    const env = reviewEnvironment({ abbr: 'er' }, stage, 'xy');
    assert.equal(env.DEV_REVIEW_PR_ABBR, stage === 'review' ? 'xy' : undefined);
  }
});
