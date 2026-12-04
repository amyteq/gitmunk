import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fakeGitHub, ghProcess } from './fake-github.mjs';
import { ACTION_PATTERNS, ASK_ACTIONS, LABELS, RULESETS, covers, main, parseGhOutput, writable } from './github-setup.mjs';

const REPO = 'example-org/example-repo';
const BASE = `/repos/${REPO}`;
const SKILL_DIR = fileURLToPath(new URL('..', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const ALL = ['--agents', 'claude,codex', '--labels', 'yes'];
const SECRET_PATH = /\/actions\/(organization-)?secrets/;
const TMP = mkdtempSync(join(tmpdir(), 'dev-github-test-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

// A public repository with a develop branch that needs a change in every group, with both agents and labels.
function base() {
  return {
    repo: {
      full_name: REPO, owner: { login: 'example-org', type: 'Organization' }, private: false, default_branch: 'main', permissions: { admin: true },
      has_discussions: false, has_wiki: false, allow_squash_merge: true, allow_merge_commit: true,
      allow_rebase_merge: true, delete_branch_on_merge: false, allow_update_branch: false,
    },
    branches: ['main', 'develop'],
    rulesets: [],
    branchRules: {},
    protection: {},
    actions: { enabled: true, allowed_actions: 'selected' },
    selected: { github_owned_allowed: false, verified_allowed: false, patterns_allowed: [] },
    workflow: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false },
    variables: {},
    secrets: [],
    orgSecrets: [],
    workflows: {},
    labels: [],
  };
}

const prRule = { type: 'pull_request', parameters: {
  required_approving_review_count: 0, dismiss_stale_reviews_on_push: false, require_code_owner_review: false,
  require_last_push_approval: false, required_review_thread_resolution: false, allowed_merge_methods: ['merge', 'squash', 'rebase'],
} };
const ownRuleset = (id, name, include, rules) => ({
  id, name, source_type: 'Repository', source: REPO, target: 'branch', enforcement: 'active', bypass_actors: [],
  conditions: { ref_name: { include, exclude: [] } }, rules,
});

// The same repository already in the target state of the default branch list, both agents and labels.
function settled() {
  const s = base();
  Object.assign(s.repo, { has_discussions: true, has_wiki: true, allow_merge_commit: false, allow_rebase_merge: false, delete_branch_on_merge: true, allow_update_branch: true });
  s.rulesets = [
    ownRuleset(1, RULESETS['pull-requests'], ['~DEFAULT_BRANCH'], [prRule]),
    ownRuleset(2, RULESETS.deletion, ['~DEFAULT_BRANCH', 'refs/heads/develop'], [{ type: 'deletion' }]),
  ];
  s.selected = { github_owned_allowed: true, verified_allowed: false, patterns_allowed: [...ACTION_PATTERNS] };
  s.workflow.can_approve_pull_request_reviews = true;
  s.variables = { CLAUDE_ACTION_ENABLED: 'true', CODEX_ACTION_ENABLED: 'yes' };
  s.labels = LABELS.map((label) => ({ ...label }));
  return s;
}

function run(s, args, options) {
  const gh = fakeGitHub(s, options);
  const lines = [];
  const push = (line) => lines.push(line);
  const code = main(['--repo', REPO, ...args], { api: gh.api, out: push, err: push });
  // AC-8 case 4: in every run, no request other than GET reaches a secrets path.
  for (const r of gh.requests) if (SECRET_PATH.test(r.path)) assert.equal(r.method, 'GET', `${r.method} ${r.path}`);
  return { code, text: lines.join('\n'), requests: gh.requests, writes: gh.requests.filter((r) => r.method !== 'GET') };
}

function plan(s, args = []) {
  const result = run(s, [...args, '--json']);
  assert.equal(result.code, 0, result.text);
  assert.deepEqual(result.writes, []);
  return { ...result, plan: JSON.parse(result.text) };
}

let planFiles = 0;
// The plan run's --json output, kept in a file as the skill keeps it.
function savePlan(s, args = []) {
  const result = plan(s, args);
  planFiles += 1;
  const file = join(TMP, `plan-${planFiles}.json`);
  writeFileSync(file, result.text);
  return { ...result, file };
}

// Plans with `args`, lets `between` change the repository, then applies `names` from that plan with `options`.
function approve(s, args, names, { between, extra = [], ...options } = {}) {
  const { file, plan: approved } = savePlan(s, args);
  between?.(s);
  return { ...run(s, ['--plan', file, '--apply', names.join(','), ...extra], options), approved };
}

const ids = (p) => p.steps.map((step) => step.id);
const step = (p, id) => p.steps.find((s) => s.id === id);
const stepWrites = (p) => p.steps.flatMap((s) => s.writes);
const includes = (body) => [...body.conditions.ref_name.include].sort();
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('parseGhOutput reads the status line and the JSON body of gh api --include', () => {
  assert.deepEqual(parseGhOutput('HTTP/2.0 404 Not Found\r\nContent-Type: application/json\r\n\r\n{"message":"Not Found"}'),
    { status: 404, data: { message: 'Not Found' } });
  assert.deepEqual(parseGhOutput('HTTP/2.0 204 No Content\r\nX: y\r\n\r\n'), { status: 204, data: null });
  assert.equal(parseGhOutput('not http').status, 0);
});

test('AC-1 case 4: --preset is an unknown option, and no dev-github file names the product the old preset was for', () => {
  for (const value of ['default', 'other']) {
    const r = run(base(), ['--preset', value]);
    assert.equal(r.code, 2, r.text);
    assert.deepEqual(r.requests, []);
    assert.match(r.text, /Unknown option '--preset'/);
  }
  const word = new RegExp(['lov', 'able'].join(''), 'i');
  const files = readdirSync(SKILL_DIR, { recursive: true }).filter((f) => /\.(md|mjs)$/.test(f));
  assert.ok(files.length >= 4, files.join(', '));
  for (const f of files) assert.doesNotMatch(readFileSync(join(SKILL_DIR, f), 'utf8'), word, f);
});

test('AC-2 case 1: a plan run prints a numbered plan with group, current and proposed values, exits 0 and sends only GET', () => {
  const human = run(base(), ALL);
  assert.equal(human.code, 0, human.text);
  assert.deepEqual(human.writes, []);
  assert.match(human.text, /Branches kept from deletion: main, develop; agents claude, codex; labels yes/);
  const { plan: p, requests } = plan(base(), ALL);
  assert.ok(requests.every((r) => r.method === 'GET'));
  assert.deepEqual(p.branches, ['main', 'develop']);
  assert.deepEqual(ids(p), [
    'repo.has_discussions', 'repo.has_wiki', 'repo.allow_merge_commit', 'repo.allow_rebase_merge', 'repo.allow_update_branch',
    'ruleset.pull-requests', 'ruleset.deletion', 'repo.delete_branch_on_merge',
    'var.CLAUDE_ACTION_ENABLED', 'var.CODEX_ACTION_ENABLED', 'actions.selected', 'actions.workflow',
    'label.feat', 'label.story', 'label.task', 'label.ready', 'label.blocked', 'label.tracking',
  ]);
  for (const s of p.steps) {
    assert.ok(s.current && s.proposed, s.id);
    assert.ok(human.text.includes(`${s.n}. [${s.group}] ${s.id}: ${s.current} -> ${s.proposed}`), s.id);
  }
  assert.deepEqual([...new Set(p.steps.map((s) => s.group))], ['group 1', 'group 2', 'group 3', 'labels']);
});

test('AC-2 case 2: the apply option without a named step exits nonzero and sends no write', () => {
  const { file } = savePlan(base(), ALL);
  for (const args of [['--apply', ''], ['--apply'], ['--apply', ' , ']]) {
    const r = run(base(), ['--plan', file, ...args]);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.deepEqual(r.writes, []);
  }
});

test('AC-2 case 3: applying two named steps of the approved plan sends exactly those two writes, in plan order', () => {
  const r = approve(base(), ALL, ['label.ready', 'repo.has_wiki']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.writes.map(({ method, path, body }) => [method, path, body]), [
    ['PATCH', BASE, { has_wiki: true }],
    ['POST', `${BASE}/labels`, LABELS.find((l) => l.name === 'ready')],
  ]);
});

test('AC-2 case 4: a repository already in the target state gets an empty plan that says nothing would change', () => {
  const { plan: p } = plan(settled(), ALL);
  assert.deepEqual(p.steps, []);
  const human = run(settled(), ALL);
  assert.equal(human.code, 0);
  assert.match(human.text, /\nNothing would change\.$/);
});

test('AC-2 case 5: after every step is applied, a new plan with the same answers is empty and verifies both rulesets', () => {
  const s = base();
  const all = ids(plan(s, ALL).plan);
  const r = approve(s, ALL, all);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.writes.length, all.length);
  const again = plan(s, ALL).plan;
  assert.deepEqual(again.steps, []);
  for (const id of ['ruleset.pull-requests', 'ruleset.deletion', 'repo.delete_branch_on_merge']) assert.ok(again.settled.includes(id), id);
});

test('AC-3 case 1: each off feature gets one step, and applying one sends one PATCH with that one field', () => {
  const { plan: p } = plan(base());
  for (const field of ['has_discussions', 'has_wiki', 'delete_branch_on_merge', 'allow_update_branch']) {
    const s = step(p, `repo.${field}`);
    assert.equal(s.proposed, 'true', field);
    assert.deepEqual(s.writes, [{ method: 'PATCH', path: BASE, body: { [field]: true } }]);
  }
  const r = approve(base(), [], ['repo.has_discussions']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.writes.map(({ method, path, body }) => [method, path, body]), [['PATCH', BASE, { has_discussions: true }]]);
});

test('AC-3 case 2: a private repository gets no wiki step and the other three feature steps', () => {
  const s = base();
  s.repo.private = true;
  const got = ids(plan(s).plan).filter((id) => ['has_discussions', 'has_wiki', 'delete_branch_on_merge', 'allow_update_branch'].includes(id.slice(5)));
  assert.deepEqual(got, ['repo.has_discussions', 'repo.allow_update_branch', 'repo.delete_branch_on_merge']);
});

test('AC-3 case 3: squash on, merge commits and rebase off; merge commits are never turned on', () => {
  const merge = (s) => plan(s).plan.steps.filter((x) => /^repo\.allow_(squash|merge_commit|rebase)/.test(x.id)).map((x) => [x.id, x.proposed]);
  assert.deepEqual(merge(base()), [['repo.allow_merge_commit', 'false'], ['repo.allow_rebase_merge', 'false']]);
  const s = base();
  s.repo.allow_squash_merge = false;
  assert.deepEqual(merge(s)[0], ['repo.allow_squash_merge', 'true']);
  const t = base();
  t.repo.allow_merge_commit = false;
  assert.deepEqual(merge(t), [['repo.allow_rebase_merge', 'false']]);
  for (const x of [base(), s, t]) assert.ok(!stepWrites(plan(x).plan).some((w) => w.body?.allow_merge_commit === true));
});

test('AC-4 case 1: without a develop branch, the default list gives the pull-request and the deletion ruleset on the default branch', () => {
  const s = base();
  s.branches = ['main'];
  const p = plan(s).plan;
  assert.deepEqual(p.branches, ['main']);
  const rulesetSteps = p.steps.filter((x) => x.group === 'group 2');
  assert.deepEqual(rulesetSteps.map((x) => x.id), ['ruleset.pull-requests', 'ruleset.deletion']);
  const [pr, del] = rulesetSteps.map((x) => x.writes[0]);
  for (const w of [pr, del]) {
    assert.equal(w.method, 'POST');
    assert.equal(w.path, `${BASE}/rulesets`);
    assert.equal(w.body.enforcement, 'active');
    assert.deepEqual(w.body.bypass_actors, []);
    assert.deepEqual(includes(w.body), ['~DEFAULT_BRANCH']);
    assert.equal(w.body.rules.length, 1);
  }
  assert.equal(pr.body.name, RULESETS['pull-requests']);
  assert.equal(pr.body.rules[0].type, 'pull_request');
  assert.equal(pr.body.rules[0].parameters.required_approving_review_count, 0);
  assert.equal(del.body.name, RULESETS.deletion);
  assert.deepEqual(del.body.rules, [{ type: 'deletion' }]);
});

test('AC-4 case 2: the deletion ruleset covers the listed branches, and the pull-request ruleset only the default branch', () => {
  const rulesets = (s, args = []) => {
    const p = plan(s, args).plan;
    assert.deepEqual(includes(step(p, 'ruleset.pull-requests').writes[0].body), ['~DEFAULT_BRANCH']);
    return includes(step(p, 'ruleset.deletion').writes[0].body);
  };
  assert.deepEqual(rulesets(base()), ['refs/heads/develop', '~DEFAULT_BRANCH']);
  const d = base();
  d.repo.default_branch = 'develop';
  assert.deepEqual(rulesets(d), ['~DEFAULT_BRANCH']);
  assert.deepEqual(plan(d).plan.branches, ['develop']);
  const r = base();
  r.branches = ['main', 'develop', 'release'];
  assert.deepEqual(rulesets(r, ['--branches', 'main,release']), ['refs/heads/release', '~DEFAULT_BRANCH']);
});

test('AC-4 case 3: another repository or organization ruleset on a listed branch, and classic protection, are reported by name and not changed', () => {
  const s = base();
  s.rulesets = [ownRuleset(7, 'Release approvals', ['refs/heads/develop'], [prRule]),
    { ...ownRuleset(30, 'Org policy', ['~ALL'], [{ type: 'non_fast_forward' }]), source_type: 'Organization', source: 'example-org' }];
  s.branchRules.develop = [
    { type: 'pull_request', ruleset_source_type: 'Repository', ruleset_source: REPO, ruleset_id: 7, parameters: prRule.parameters },
    { type: 'non_fast_forward', ruleset_source_type: 'Organization', ruleset_source: 'example-org', ruleset_id: 30 },
  ];
  s.protection.main = { required_status_checks: { strict: true } };
  s.protection.develop = { enforce_admins: { enabled: true } };
  const p = plan(s).plan;
  for (const line of [`Ruleset "Release approvals" (Repository ${REPO}) applies pull_request to \`develop\``,
    'Ruleset "Org policy" (Organization example-org) applies non_fast_forward to `develop`',
    'Classic branch protection is on `main`', 'Classic branch protection is on `develop`']) {
    assert.ok(p.reports.some((x) => x.includes(line)), `${line}\n${p.reports.join('\n')}`);
  }
  assert.ok(!stepWrites(p).some((w) => /\/rulesets\/(7|30)$|\/protection/.test(w.path)));
  assert.deepEqual(stepWrites(p).filter((w) => w.path.includes('/rulesets')).map((w) => w.method), ['POST', 'POST']);
  // A ruleset added between the list read and the read of a branch's rules is reported as a change in the list.
  const t = base();
  const r = run(t, ['--json'], { onGet: (path, st) => {
    if (path !== `${BASE}/rules/branches/develop` || st.rulesets.some((x) => x.id === 41)) return;
    st.rulesets.push(ownRuleset(41, 'Release approvals', ['refs/heads/develop'], [prRule]));
    st.branchRules.develop = [{ type: 'pull_request', ruleset_source_type: 'Repository', ruleset_source: REPO, ruleset_id: 41, parameters: prRule.parameters }];
  } });
  const q = JSON.parse(r.text);
  assert.ok(q.reports.some((line) => line.startsWith(`A ruleset that was not in the ruleset list (Repository ${REPO}) applies pull_request to \`develop\`: the rulesets changed while dev-github read them`)), q.reports.join('\n'));
  assert.ok(!q.reports.some((line) => /\bid 41\b/.test(line)), q.reports.join('\n'));
  assert.ok(!stepWrites(q).some((w) => w.path.endsWith('/rulesets/41')));
});

test('AC-4 case 4: an existing skill ruleset with the target gets no step, and one with another include list is updated by id', () => {
  assert.deepEqual(plan(settled()).plan.steps.filter((x) => x.group === 'group 2'), []);
  for (const [i, id, want] of [[0, 'ruleset.pull-requests@1', ['~DEFAULT_BRANCH']], [1, 'ruleset.deletion@2', ['refs/heads/develop', '~DEFAULT_BRANCH']]]) {
    const t = settled();
    t.rulesets[i].conditions.ref_name.include = ['refs/heads/main'];
    t.rulesets.push(ownRuleset(9, 'Someone else', ['refs/heads/main'], [{ type: 'deletion' }]));
    const p = plan(t).plan;
    assert.deepEqual(p.steps.filter((x) => x.group === 'group 2').map((x) => [x.id, x.writes.map((w) => `${w.method} ${w.path}`)]),
      [[id, [`PUT ${BASE}/rulesets/${i + 1}`]]]);
    const r = approve(t, [], [id]);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/rulesets/${i + 1}`]);
    assert.deepEqual(includes(t.rulesets[i]), want);
    assert.deepEqual(t.rulesets[2].conditions.ref_name.include, ['refs/heads/main']);
  }
});

test('AC-4 case 5: a missing listed branch is reported and kept in the include list, and no step creates a branch or changes the default branch', () => {
  const s = base();
  const p = plan(s, ['--branches', 'main,release']).plan;
  assert.ok(p.reports.some((line) => line.includes('`release` does not exist') && /creates no branch/.test(line)), p.reports.join('\n'));
  assert.deepEqual(includes(step(p, 'ruleset.deletion').writes[0].body), ['refs/heads/release', '~DEFAULT_BRANCH']);
  for (const w of stepWrites(p)) {
    assert.ok(!/\/(branches|git\/refs)/.test(w.path), w.path);
    assert.ok(!('default_branch' in (w.body ?? {})), w.path);
  }
  const r = approve(s, ['--branches', 'main,release'], ['ruleset.deletion']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(includes(s.rulesets[0]), ['refs/heads/release', '~DEFAULT_BRANCH']);
  assert.deepEqual([s.branches, s.repo.default_branch], [['main', 'develop'], 'main']);
});

test('AC-4 case 6: a refused rulesets read blocks group 2 only', () => {
  const r = run(base(), [...ALL, '--json'], { failRead: { [`${BASE}/rulesets`]: 403 } });
  assert.equal(r.code, 0, r.text);
  const p = JSON.parse(r.text);
  assert.deepEqual(p.blocked.map((b) => b.group), ['group 2']);
  assert.match(p.blocked[0].message, /403/);
  assert.match(p.blocked[0].message, /fake refusal 403/);
  assert.deepEqual([...new Set(p.steps.map((s) => s.group))], ['group 1', 'group 3', 'labels']);
});

// Names `git check-ref-format --branch` refuses, besides those AC-4 case 7 lists, and names given with an edge space.
const GIT_REFUSES = ['HEAD', '@', 'release.lock/v2', 'main.lock', 'a/.b', '.a', 'a.', 'a/', '/a', 'a//b', 'a@{1}', 'a\tb', 'a\x7fb', ' main', 'main '];

test('AC-4 case 7: a branch name that is empty, a ref, a pattern or one git refuses exits 2 before any request', () => {
  for (const name of ['', 'main,', ' ', '-x', 'refs/heads/x', 'rel*', 'rel?', 'rel[1]', 'a~1', 'a^', 'a:b', 'a\\b', 'a b', 'a..b', ...GIT_REFUSES]) {
    const r = run(base(), [`--branches=${name}`]);
    assert.equal(r.code, 2, JSON.stringify(name));
    assert.deepEqual(r.requests, [], JSON.stringify(name));
    assert.match(r.text, /--branches takes branch names/);
  }
  const dash = run(base(), ['--branches', '-x']);
  assert.equal(dash.code, 2);
  assert.deepEqual(dash.requests, []);
  // Checked as given, before the checkout's repository is looked up.
  let lookups = 0;
  for (const name of [' main', 'main ', 'HEAD', 'release.lock/v2', 'a*b']) {
    const gh = fakeGitHub(base());
    const repoOf = () => { lookups += 1; return `https://github.com/${REPO}`; };
    assert.equal(main([`--branches=${name}`, '--json'], { api: gh.api, out: () => {}, err: () => {}, repoOf }), 2, JSON.stringify(name));
    assert.deepEqual(gh.requests, [], JSON.stringify(name));
  }
  assert.equal(lookups, 0);
  for (const name of ['main', 'release/v2', 'feature-x.y', 'a@b', 'release#1']) assert.equal(run(base(), ['--branches', `main,${name}`, '--json']).code, 0, name);
});

test('AC-5 case 1: a chosen agent gets its switch variable step, and a missing secret is a gh secret set command for the user', () => {
  const p = plan(base(), ['--agents', 'claude']).plan;
  const v = step(p, 'var.CLAUDE_ACTION_ENABLED');
  assert.deepEqual(v.writes, [{ method: 'POST', path: `${BASE}/actions/variables`, body: { name: 'CLAUDE_ACTION_ENABLED', value: 'true' } }]);
  const claude = `gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo ${REPO}`;
  const [line, rule] = p.manual;
  for (const part of [`\`${claude}\``, `\`! ${claude}\``, 'yourself', '`claude setup-token`', "gh's hidden prompt"]) assert.ok(line.includes(part), `${part}: ${line}`);
  assert.match(rule, /never run `gh secret` and never read, print, store or set a secret value/);
  const human = run(base(), ['--agents', 'claude']);
  assert.ok(human.text.includes(`- ${line}`), human.text);
  const q = plan(base(), ['--agents', 'codex']).plan;
  assert.equal(q.manual.length, 2, q.manual.join('\n'));
  for (const [name, source] of [['CODEX_AUTH_JSON', 'the whole `auth.json` file that `codex login` writes'], ['OPENAI_API_KEY', 'an OpenAI API key']]) {
    const cmd = `gh secret set ${name} --repo ${REPO}`;
    assert.ok(q.manual[0].includes(`\`${name}\` (its value: ${source}): run \`${cmd}\` yourself, in Claude Code as \`! ${cmd}\``), q.manual[0]);
  }
  assert.ok(q.manual[0].includes(`\`gh secret set CODEX_AUTH_JSON --repo ${REPO} < path/to/auth.json\``), q.manual[0]);
  for (const x of [p, q]) assert.ok(!stepWrites(x).some((w) => SECRET_PATH.test(w.path)));
});

test('AC-5 case 2: a Codex secret in the organization or the repository needs no manual step', () => {
  const org = base();
  org.orgSecrets = ['OPENAI_API_KEY'];
  const repo = base();
  repo.secrets = ['CODEX_AUTH_JSON'];
  for (const s of [org, repo]) {
    const p = plan(s, ['--agents', 'codex']).plan;
    assert.deepEqual(p.manual, []);
    assert.ok(step(p, 'var.CODEX_ACTION_ENABLED'));
  }
});

test('AC-5 case 3: no agent chosen means no variable step; a variable already on is reported only', () => {
  const p = plan(base()).plan;
  assert.ok(!p.steps.some((s) => s.id.startsWith('var.')));
  assert.ok(p.reports.some((line) => /both stay off/.test(line) && /0\.3\.0/.test(line)), p.reports.join('\n'));
  const s = base();
  s.variables.CODEX_ACTION_ENABLED = 'on';
  const q = plan(s).plan;
  assert.ok(!q.steps.some((x) => x.id.startsWith('var.')));
  assert.ok(q.reports.some((line) => line.includes('CODEX_ACTION_ENABLED') && line.includes('"on"')), q.reports.join('\n'));
});

test('AC-5 case 4: TRUE, 1, yes and on already count as on; another value is updated in place', () => {
  for (const [agent, variable] of [['claude', 'CLAUDE_ACTION_ENABLED'], ['codex', 'CODEX_ACTION_ENABLED']]) {
    for (const value of ['TRUE', '1', 'yes', 'on', 'Yes', 'ON']) {
      const s = base();
      s.variables[variable] = value;
      const p = plan(s, ['--agents', agent]).plan;
      assert.ok(!p.steps.some((x) => x.id.startsWith(`var.${variable}`)), `${agent} ${value}`);
      assert.ok(!stepWrites(p).some((w) => w.path.includes('/actions/variables')), `${agent} ${value}`);
    }
  }
  const s = base();
  s.variables.CLAUDE_ACTION_ENABLED = 'false';
  assert.deepEqual(step(plan(s, ['--agents', 'claude']).plan, 'var.CLAUDE_ACTION_ENABLED@update').writes,
    [{ method: 'PATCH', path: `${BASE}/actions/variables/CLAUDE_ACTION_ENABLED`, body: { name: 'CLAUDE_ACTION_ENABLED', value: 'true' } }]);
});

test('AC-5 case 5: a missing Ask caller on the default branch is reported with the setup steps, and no file is written', () => {
  const caller = (agent) => `jobs:\n  a:\n    uses: amyteq/gitmunk/.github/workflows/ask-agent.yml@main\n    with:\n      agent: ${agent}\n`;
  const missing = /no Ask caller for claude/;
  const s = base();
  s.workflows = { 'ask-codex.yml': caller('codex'), 'ci.yml': 'agent: claude\n' };
  const p = plan(s, ['--agents', 'claude']).plan;
  assert.ok(p.reports.some((line) => missing.test(line) && line.includes('scripts/github-agent/README.md#set-up-a-repository')), p.reports.join('\n'));
  assert.ok(!stepWrites(p).some((w) => w.path.includes('/contents/')));
  const t = base();
  t.workflows = { 'ask claude.yml': caller('claude') };
  assert.ok(!plan(t, ['--agents', 'claude']).plan.reports.some((line) => missing.test(line)));
});

const actionSteps = (p) => p.steps.filter((s) => /^actions\.(permissions|selected)$/.test(s.id));

test('AC-6 case 1: allowed_actions all needs no allowed-actions step', () => {
  const s = base();
  s.actions.allowed_actions = 'all';
  assert.deepEqual(actionSteps(plan(s, ['--agents', 'claude']).plan), []);
});

test('AC-6 case 2: selected patterns that lack the Ask patterns get one step that keeps the existing ones', () => {
  const s = base();
  s.selected = { github_owned_allowed: false, verified_allowed: true, patterns_allowed: ['example-org/*', 'pnpm/*'] };
  const steps = actionSteps(plan(s, ['--agents', 'claude']).plan);
  assert.deepEqual(steps.map((x) => x.id), ['actions.selected']);
  assert.deepEqual(steps[0].writes, [{ method: 'PUT', path: `${BASE}/actions/permissions/selected-actions`, body: {
    github_owned_allowed: true, verified_allowed: true,
    patterns_allowed: ['example-org/*', 'pnpm/*', 'amyteq/gitmunk/.github/workflows/ask-agent.yml@*', 'oven-sh/setup-bun@*'],
  } }]);
});

test('AC-6 case 3: local_only or disabled Actions get one step that enables selected actions and says it widens what may run', () => {
  for (const actions of [{ enabled: true, allowed_actions: 'local_only' }, { enabled: false }]) {
    const s = base();
    s.actions = actions;
    const steps = actionSteps(plan(s, ['--agents', 'codex']).plan);
    assert.deepEqual(steps.map((x) => x.id), ['actions.permissions']);
    assert.match(steps[0].note, /widens what may run/);
    assert.deepEqual(steps[0].writes, [
      { method: 'PUT', path: `${BASE}/actions/permissions`, body: { enabled: true, allowed_actions: 'selected' } },
      { method: 'PUT', path: `${BASE}/actions/permissions/selected-actions`, merge: true, body: { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ACTION_PATTERNS } },
    ]);
  }
});

test('AC-6 case 4: can_approve_pull_request_reviews false gets one step; default_workflow_permissions is only reported', () => {
  const s = base();
  s.workflow.default_workflow_permissions = 'write';
  const p = plan(s, ['--agents', 'claude']).plan;
  const w = step(p, 'actions.workflow');
  assert.match(w.note, /draft PRs/);
  assert.deepEqual(w.writes, [{ method: 'PUT', path: `${BASE}/actions/permissions/workflow`, body: { can_approve_pull_request_reviews: true } }]);
  assert.ok(p.reports.some((line) => line.includes('default_workflow_permissions') && line.includes('write')), p.reports.join('\n'));
  // The write leaves default_workflow_permissions out, so either starting value survives.
  for (const start of ['read', 'write']) {
    const t = base();
    t.workflow.default_workflow_permissions = start;
    const r = approve(t, ['--agents', 'claude'], ['actions.workflow']);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(r.writes.map((x) => x.body), [{ can_approve_pull_request_reviews: true }]);
    assert.deepEqual(t.workflow, { default_workflow_permissions: start, can_approve_pull_request_reviews: true });
  }
});

test('AC-6 case 5: no agent chosen means no Actions permissions step and no Actions permissions read', () => {
  const r = plan(base());
  assert.ok(!r.plan.steps.some((s) => s.id.startsWith('actions.')));
  assert.ok(!r.requests.some((x) => x.path.includes('/actions/permissions')));
});

test('AC-6 case 6: every action ask-agent.yml uses from outside actions/ has a pattern in the helper list', () => {
  const text = readFileSync(join(ROOT, '.github/workflows/ask-agent.yml'), 'utf8');
  const uses = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)].map((m) => m[1]).filter((u) => !u.startsWith('actions/') && !u.startsWith('./'));
  assert.ok(uses.length > 0);
  for (const u of uses) assert.ok(ACTION_PATTERNS.some((p) => covers(p, u)), u);
  assert.ok(ACTION_PATTERNS.some((p) => covers(p, 'amyteq/gitmunk/.github/workflows/ask-agent.yml@main')));
});

const labelSteps = (p) => p.steps.filter((s) => s.group === 'labels');

test('AC-7 case 1: six missing labels get one create step each, with the colour and description SKILL.md documents', () => {
  const doc = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const documented = Object.fromEntries([...doc.matchAll(/^\| `([a-z]+)` \| `([0-9a-f]{6})` \| (.+?) \|$/gm)]
    .map(([, name, color, description]) => [name, { name, color, description }]));
  const steps = labelSteps(plan(base(), ['--labels', 'yes']).plan);
  assert.deepEqual(steps.map((s) => s.id), ['feat', 'story', 'task', 'ready', 'blocked', 'tracking'].map((n) => `label.${n}`));
  for (const s of steps) {
    const [w] = s.writes;
    assert.equal(w.method, 'POST');
    assert.equal(w.path, `${BASE}/labels`);
    assert.deepEqual(w.body, documented[w.body.name], w.body.name);
  }
});

test('AC-7 case 2: labels present in another colour or letter case get no step, and none is renamed, recoloured or deleted', () => {
  const s = base();
  s.labels = [{ name: 'ready', color: '000000', description: 'other' }, { name: 'Task', color: 'ffffff', description: '' }];
  const p = plan(s, ['--labels', 'yes']).plan;
  assert.deepEqual(labelSteps(p).map((x) => x.id), ['label.feat', 'label.story', 'label.blocked', 'label.tracking']);
  assert.ok(!stepWrites(p).some((w) => w.path.includes('/labels/') || (w.path.endsWith('/labels') && w.method !== 'POST')));
});

test('AC-7 case 3: labels off, or all six present, means no label step', () => {
  const off = plan(base());
  assert.deepEqual(labelSteps(off.plan), []);
  assert.ok(!off.requests.some((r) => r.path.includes('/labels')));
  const s = base();
  s.labels = LABELS.map((l) => ({ ...l, name: l.name.toUpperCase() }));
  assert.deepEqual(labelSteps(plan(s, ['--labels', 'yes']).plan), []);
});

test('AC-7 case 4: no other label is ever planned', () => {
  const names = labelSteps(plan(base(), ['--labels', 'yes']).plan).map((s) => s.writes[0].body.name);
  assert.deepEqual(names.sort(), ['blocked', 'feat', 'ready', 'story', 'task', 'tracking']);
  for (const other of ['decision:needed', 'ai:ready', 'P1', 'slot:a']) assert.ok(!names.includes(other));
});

test('AC-8 case 1: a refused second write stops the run with its endpoint, status and message', () => {
  for (const status of [403, 404, 409, 422]) {
    const r = approve(base(), ['--labels', 'yes'], ['repo.has_discussions', 'repo.has_wiki', 'label.ready'], { failWrite: { 2: status } });
    assert.equal(r.code, 1, String(status));
    assert.deepEqual(r.writes.map((w) => w.body), [{ has_discussions: true }, { has_wiki: true }]);
    assert.ok(r.text.includes(`PATCH ${BASE} answered ${status}: fake refusal ${status}`), r.text);
  }
});

test('AC-8 case 1: a refused re-read before a write stops the run without writing', () => {
  const failRead = {};
  const r = approve(base(), [], ['repo.has_discussions', 'repo.has_wiki'], { failRead, onGet: (p) => { if (p === BASE) failRead[BASE] = 403; } });
  assert.equal(r.code, 1);
  assert.deepEqual(r.writes, []);
  assert.ok(r.text.includes(`GET ${BASE} answered 403: fake refusal 403`), r.text);
});

test('AC-8 case 2: without admin access the plan says so and apply exits nonzero before any write', () => {
  const s = base();
  s.repo.permissions.admin = false;
  assert.ok(plan(s).plan.reports.some((line) => /needs admin access/.test(line)));
  const r = approve(s, [], ['repo.has_discussions']);
  assert.equal(r.code, 1);
  assert.deepEqual(r.requests, []);
  assert.match(r.text, /needs admin access/);
});

test('AC-8 case 3: a setting that reached its target between plan and apply is re-read and not written', () => {
  const r = approve(base(), [], ['repo.has_discussions'], { between: (s) => { s.repo.has_discussions = true; } });
  assert.equal(r.code, 0, r.text);
  assert.ok(r.requests.some((x) => x.path === BASE));
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /repo\.has_discussions.*already set/s);
});

test('AC-8 case 4: every process the helper starts, through a plan that prints the secret commands and an apply of every step, is gh api or gh repo view', () => {
  // A mock of node:child_process records every process the helper's real code starts, at both launch sites (the
  // checkout lookup and gh api), and answers gh from the fake's state. Any other process is recorded and fails.
  const cp = createRequire(import.meta.url)('node:child_process');
  const launchers = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const saved = Object.fromEntries(launchers.map((f) => [f, cp[f]]));
  const s = base();
  const gh = fakeGitHub(s);
  const calls = [];
  for (const f of launchers) {
    cp[f] = (file, args = [], options = {}) => {
      calls.push({ f, file, args: Array.isArray(args) ? [...args] : [] });
      return f === 'spawnSync' && file === 'gh' ? ghProcess(gh, s, args, options.input) : { status: 1, stdout: '', stderr: 'not a gh process' };
    };
  }
  syncBuiltinESMExports();
  const helper = (args) => {
    const lines = [];
    const code = main(args, { out: (l) => lines.push(l), err: (l) => lines.push(l) });
    return { code, text: lines.join('\n') };
  };
  let shown;
  let applied;
  let again;
  try {
    shown = helper([...ALL, '--json']); // no --repo: the checkout's repository comes from gh repo view
    const file = join(TMP, 'process-plan.json');
    writeFileSync(file, shown.text);
    applied = helper(['--repo', REPO, '--plan', file, '--apply', ids(JSON.parse(shown.text)).join(',')]);
    again = helper(['--repo', REPO, ...ALL, '--json']);
  } finally {
    Object.assign(cp, saved);
    syncBuiltinESMExports();
  }
  assert.equal(shown.code, 0, shown.text);
  const approved = JSON.parse(shown.text);
  assert.equal(approved.steps.length, 18);
  for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_AUTH_JSON', 'OPENAI_API_KEY']) {
    assert.ok(approved.manual.some((line) => line.includes(`\`! gh secret set ${name} --repo ${REPO}\``)), name);
  }
  assert.equal(applied.code, 0, applied.text);
  assert.deepEqual(JSON.parse(again.text).steps, []);

  assert.deepEqual(calls[0], { f: 'spawnSync', file: 'gh', args: ['repo', 'view', '--json', 'url', '--jq', '.url'] });
  assert.ok(calls.length > 50, String(calls.length));
  for (const c of calls) {
    assert.deepEqual([c.f, c.file], ['spawnSync', 'gh'], JSON.stringify(c));
    assert.notEqual(c.args[0], 'secret', c.args.join(' '));
    assert.ok(c.args[0] === 'api' || (c.args[0] === 'repo' && c.args[1] === 'view'), c.args.join(' '));
  }
  assert.equal(calls.filter((c) => c.args[0] === 'api').length, gh.requests.length);
  assert.equal(gh.requests.filter((r) => r.method !== 'GET').length, approved.steps.length);
  assert.ok(gh.requests.some((r) => r.path.includes('/actions/secrets')) && gh.requests.some((r) => r.path.includes('/actions/organization-secrets')));
  for (const r of gh.requests) if (SECRET_PATH.test(r.path)) assert.equal(r.method, 'GET', `${r.method} ${r.path}`);
});

test('AC-8 case 4: the helper refuses every write outside its closed list', () => {
  for (const [method, path] of [
    ['PUT', `${BASE}/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN`], ['PUT', `${BASE}/actions/organization-secrets/X`],
    ['DELETE', `${BASE}/labels/ready`], ['PATCH', `${BASE}/labels/ready`], ['DELETE', `${BASE}/rulesets/1`],
    ['PUT', `${BASE}/branches/main/protection`], ['POST', `${BASE}/git/refs`], ['POST', `${BASE}/actions/variables/OTHER`],
    ['PATCH', `${BASE}/actions/variables/OTHER`], ['GET', BASE],
  ]) assert.equal(writable(method, path, { name: 'OTHER' }), false, `${method} ${path}`);
  assert.equal(writable('PATCH', BASE, { has_wiki: true }), true);
  assert.equal(writable('PATCH', BASE, { default_branch: 'x' }), false);
  assert.equal(writable('POST', `${BASE}/actions/variables`, { name: 'CODEX_ACTION_ENABLED', value: 'true' }), true);
  const source = readFileSync(join(SKILL_DIR, 'scripts/github-setup.mjs'), 'utf8');
  for (const line of source.split('\n')) {
    if (SECRET_PATH.test(line)) assert.ok(!/\b(PUT|POST|PATCH|DELETE)\b/.test(line), line);
  }
});

test('AC-12 case 1: apply without the approved plan, with one that cannot be parsed, or with another repository\'s plan exits 2 before any request', () => {
  const { file } = savePlan(base());
  const broken = join(TMP, 'broken.json');
  writeFileSync(broken, '{"repo": ');
  const notPlan = join(TMP, 'not-plan.json');
  writeFileSync(notPlan, JSON.stringify({ repo: REPO, steps: [] }));
  const other = join(TMP, 'other.json');
  // Another repository's plan run, as written: its repository and its write paths name that repository.
  writeFileSync(other, readFileSync(file, 'utf8').replaceAll(REPO, 'example-org/other-repo'));
  for (const [args, message] of [
    [['--apply', 'repo.has_wiki'], /needs --plan FILE/],
    [['--plan', join(TMP, 'missing.json'), '--apply', 'repo.has_wiki'], /cannot be read/],
    [['--plan', broken, '--apply', 'repo.has_wiki'], /cannot be read/],
    [['--plan', notPlan, '--apply', 'repo.has_wiki'], /is not the --json output of a dev-github plan run/],
    [['--plan', other, '--apply', 'repo.has_wiki'], /is the plan of example-org\/other-repo, not of --repo example-org\/example-repo/],
    [['--plan', file, '--agents', 'claude', '--apply', 'repo.has_wiki'], /takes the answers from the approved plan/],
    [['--plan', file], /--plan is for --apply only/],
  ]) {
    const r = run(base(), args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.text}`);
    assert.deepEqual(r.requests, [], args.join(' '));
    assert.match(r.text, message, args.join(' '));
  }
});

test('AC-12 case 1: a plan that lacks or adds a field, or whose steps are renumbered, reordered or not ones the helper produces, exits 2 before any request', () => {
  const { file, text } = savePlan(base(), ALL);
  const genuine = JSON.parse(text);
  const variants = Object.keys(genuine).map((key) => [`without ${key}`, Object.fromEntries(Object.entries(genuine).filter(([k]) => k !== key))]);
  const edit = (label, change) => {
    const p = structuredClone(genuine);
    change(p);
    variants.push([label, p]);
  };
  const renumber = (p) => p.steps.forEach((x, i) => { x.n = i + 1; });
  edit('with results', (p) => { p.results = []; });
  edit('a step renumbered', (p) => { p.steps[1].n = 3; });
  edit('two steps swapped', (p) => { [p.steps[0], p.steps[1]] = [p.steps[1], p.steps[0]]; renumber(p); });
  edit('auto-delete before the deletion ruleset', (p) => { const i = p.steps.findIndex((x) => x.id === 'repo.delete_branch_on_merge'); p.steps.splice(5, 0, ...p.steps.splice(i, 1)); renumber(p); });
  edit('a step twice', (p) => { p.steps.splice(1, 0, structuredClone(p.steps[1])); renumber(p); });
  edit('an id the helper cannot produce', (p) => { p.steps[0].id = 'repo.default_branch'; });
  edit('an update id on a field', (p) => { p.steps[1].id = 'repo.has_wiki@update'; });
  edit('a step with an area', (p) => { p.steps[1].area = 'repo'; });
  edit('a step without its group', (p) => { delete p.steps[1].group; });
  edit('an inherited agent name', (p) => { p.agents = ['constructor']; });
  edit('another visibility', (p) => { p.visibility = 'internal'; });
  // Nested records whose types differ from what a plan run writes.
  const wiki = (p) => p.steps.find((x) => x.id === 'repo.has_wiki');
  const actions = (p) => p.steps.find((x) => x.id === 'actions.selected');
  edit('a write without its body', (p) => { delete wiki(p).writes[0].body; });
  edit('a write body that is not an object', (p) => { wiki(p).writes[0].body = null; });
  edit('a write body that is a list', (p) => { wiki(p).writes[0].body = [{ has_wiki: true }]; });
  edit('a write method that is not text', (p) => { wiki(p).writes[0].method = 1; });
  edit('a write without its path', (p) => { delete wiki(p).writes[0].path; });
  edit('a write with another field', (p) => { wiki(p).writes[0].merge = false; });
  edit('a write outside the closed list', (p) => { wiki(p).writes[0].method = 'DELETE'; });
  edit('a write to another repository', (p) => { wiki(p).writes[0].path = '/repos/example-org/other-repo'; });
  edit('a step without writes', (p) => { wiki(p).writes = []; });
  edit('a write that is not a record', (p) => { actions(p).writes = [null]; });
  edit('blocked holding null', (p) => { p.blocked = [null]; });
  edit('a blocked entry without its message', (p) => { p.blocked = [{ group: 'group 2' }]; });
  edit('a blocked entry of no group', (p) => { p.blocked = [{ group: 'group 9', message: 'x' }]; });
  edit('a step in another group', (p) => { wiki(p).group = 'group 3'; });
  edit('a group that is not text', (p) => { wiki(p).group = 1; });
  edit('a current value that is not text', (p) => { wiki(p).current = false; });
  edit('a proposed value that is not text', (p) => { wiki(p).proposed = null; });
  edit('a warning that is not text', (p) => { wiki(p).note = 1; });
  const applied = run(base(), ['--plan', file, '--apply', 'repo.has_wiki', '--json']);
  assert.equal(applied.code, 0, applied.text);
  variants.push(['an apply run\'s output', JSON.parse(applied.text)]);
  for (const [i, [label, p]] of variants.entries()) {
    const f = join(TMP, `shape-${i}.json`);
    writeFileSync(f, JSON.stringify(p, null, 2));
    // An earlier, well-formed step is named too: no request may reach it.
    const r = run(base(), ['--plan', f, '--apply', 'repo.has_discussions,repo.has_wiki']);
    assert.equal(r.code, 2, `${label}: ${r.text}`);
    assert.deepEqual(r.requests, [], label);
    assert.match(r.text, /is not the --json output of a dev-github plan run/, label);
  }
  // The same output written out again is still the plan.
  const copy = join(TMP, 'shape-copy.json');
  writeFileSync(copy, JSON.stringify(genuine));
  assert.deepEqual(run(base(), ['--plan', copy, '--apply', 'repo.has_wiki']).writes.map((w) => w.body), [{ has_wiki: true }]);
});

test('AC-12 case 1: a plan whose writes for any step, named or not, are not the ones the helper builds for its id exits 2 before any request', () => {
  // Two genuine plans that hold every kind of step: creates, and updates of both rulesets and both switches with Actions disabled.
  const updates = () => {
    const s = settled();
    for (const x of s.rulesets) x.conditions.ref_name.include = ['refs/heads/x'];
    Object.assign(s.repo, { has_wiki: false, allow_squash_merge: false, delete_branch_on_merge: false });
    Object.assign(s.variables, { CLAUDE_ACTION_ENABLED: 'false', CODEX_ACTION_ENABLED: 'off' });
    s.actions = { enabled: false };
    s.workflow.can_approve_pull_request_reviews = false;
    return s;
  };
  const plans = [base, updates].map((state) => ({ state, ...savePlan(state(), ALL) }));
  const kinds = [...new Set(plans.flatMap(({ plan: p }) => ids(p)))].sort();
  assert.deepEqual(kinds, [...Object.keys(base().repo).filter((k) => /^(has|allow|delete)_/.test(k)).map((k) => `repo.${k}`),
    'ruleset.pull-requests', 'ruleset.pull-requests@1', 'ruleset.deletion', 'ruleset.deletion@2', 'var.CLAUDE_ACTION_ENABLED', 'var.CLAUDE_ACTION_ENABLED@update',
    'var.CODEX_ACTION_ENABLED', 'var.CODEX_ACTION_ENABLED@update', 'actions.permissions', 'actions.selected', 'actions.workflow', ...LABELS.map((l) => `label.${l.name}`)].sort());
  const firstKey = (o) => Object.keys(o)[0];
  // Changes to one step's writes; each is applied to every step in turn.
  const changes = {
    'a duplicate write': (x) => { x.writes.push(structuredClone(x.writes[0])); },
    'a write left out': (x) => { x.writes.pop(); },
    'another step\'s write': (x, p) => { const other = p.steps.filter((y) => y.id !== x.id); x.writes = structuredClone((other.find((y) => y.writes.length === x.writes.length) ?? other[0]).writes); },
    'another method': (x) => { x.writes[0].method = x.writes[0].method === 'PUT' ? 'POST' : 'PUT'; },
    'a path on another repository': (x) => { x.writes[0].path = x.writes[0].path.replace(REPO, 'example-org/other-repo'); },
    'merge on the first write': (x) => { x.writes[0].merge = true; },
    'a body field added': (x) => { x.writes[0].body.extra = true; },
    // A string-valued boolean such as has_wiki: "true", or a name given as a list.
    'a body value of another type': (x) => { const b = x.writes[0].body; const k = firstKey(b); b[k] = typeof b[k] === 'string' ? [b[k]] : String(b[k]); },
  };
  for (const k of ['name', 'target', 'enforcement', 'bypass_actors', 'conditions', 'rules', 'value', 'color', 'description', 'enabled', 'allowed_actions',
    'github_owned_allowed', 'verified_allowed', 'patterns_allowed', 'can_approve_pull_request_reviews', 'has_wiki']) {
    changes[`a body without ${k}`] = (x) => { const b = x.writes.find((w) => Object.hasOwn(w.body, k))?.body; if (!b) return false; delete b[k]; };
  }
  // Changes only some steps can take.
  const only = (prefix, change) => (x) => (x.id.startsWith(prefix) ? change(x) : false);
  Object.assign(changes, {
    'the second Actions write without merge': only('actions.permissions', (x) => { delete x.writes[1].merge; }),
    'merge on the second Actions write only': only('actions.permissions', (x) => { x.writes[0].merge = true; delete x.writes[1].merge; }),
    'a selected-actions policy without the Ask patterns': only('actions.', (x) => { const b = x.writes.at(-1).body; b.patterns_allowed = ['example-org/*']; }),
    'a pull_request parameter as text': only('ruleset.pull-requests', (x) => { x.writes[0].body.rules[0].parameters.dismiss_stale_reviews_on_push = 'false'; }),
    'one required approval': only('ruleset.pull-requests', (x) => { x.writes[0].body.rules[0].parameters.required_approving_review_count = 1; }),
    'a pull_request rule without its parameters': only('ruleset.pull-requests', (x) => { delete x.writes[0].body.rules[0].parameters; }),
    'a ruleset without exclusions': only('ruleset.', (x) => { delete x.writes[0].body.conditions.ref_name.exclude; }),
    'a ruleset on another branch too': only('ruleset.', (x) => { x.writes[0].body.conditions.ref_name.include.push('refs/heads/release'); }),
    'a ruleset with a bypass actor': only('ruleset.', (x) => { x.writes[0].body.bypass_actors = [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }]; }),
    'a ruleset with a second rule': only('ruleset.', (x) => { x.writes[0].body.rules.push({ type: 'non_fast_forward' }); }),
    'a ruleset update of another ruleset': only('ruleset.', (x) => { x.writes[0].path = `${BASE}/rulesets/7`; }),
    'a merge commit setting turned on': only('repo.allow_merge_commit', (x) => { x.writes[0].body.allow_merge_commit = true; }),
    'a label in another colour': only('label.', (x) => { x.writes[0].body.color = '000000'; }),
    'a switch set to another value': only('var.', (x) => { x.writes[0].body.value = 'yes'; }),
    // A create keeps nothing: only an update keeps what GitHub returned.
    'a pull_request parameter added to a create': only('ruleset.pull-requests', (x) => {
      if (x.id.includes('@')) return false;
      x.writes[0].body.rules[0].parameters.allowed_merge_methods = ['squash'];
    }),
    'a condition added to a create': only('ruleset.', (x) => {
      if (x.id.includes('@')) return false;
      x.writes[0].body.conditions.repository_name = { include: ['~ALL'], exclude: [] };
    }),
    'a rule that is not a record': only('ruleset.', (x) => { x.writes[0].body.rules.unshift(null); }),
    'selected patterns that are not text': only('actions.selected', (x) => { x.writes[0].body.patterns_allowed = [1]; }),
    'selected patterns given as one text': only('actions.selected', (x) => { x.writes[0].body.patterns_allowed = 'example-org/*'; }),
  });
  const drop = (p, re) => { p.steps = p.steps.filter((x) => !re.test(x.id)); p.steps.forEach((x, i) => { x.n = i + 1; }); };
  // Changes to the plan's answers or repository that rule out the steps it holds whose ids start with the prefix given.
  const answers = {
    'a switch step for an agent not chosen': ['var.CODEX', (p) => { p.agents = ['claude']; }],
    'Actions steps with no agent chosen': ['actions.', (p) => { drop(p, /^var\./); p.agents = []; }],
    'label steps with labels off': ['label.', (p) => { p.labels = false; }],
    'a wiki step on a private repository': ['repo.has_wiki', (p) => { p.visibility = 'private'; }],
    'ruleset steps while the branch list is unknown': ['ruleset.', (p) => { p.branches = null; }],
    'the pull-request ruleset step while the branch list is unknown': ['ruleset.pull-requests', (p) => { drop(p, /^ruleset\.deletion|^repo\.delete_branch_on_merge$/); p.branches = null; }],
    'auto-delete while the branch list is unknown': ['repo.delete_branch_on_merge', (p) => { drop(p, /^ruleset\./); p.branches = null; }],
    'a deletion ruleset of another branch list': ['ruleset.deletion', (p) => { p.branches = ['main']; }],
    'a deletion ruleset of another default branch': ['ruleset.deletion', (p) => { p.default_branch = 'develop'; }],
  };
  let count = 0;
  const refused = (label, p, genuine, named) => {
    assert.notEqual(JSON.stringify(p), JSON.stringify(genuine), label);
    count += 1;
    const f = join(TMP, `writes-${count}.json`);
    writeFileSync(f, JSON.stringify(p, null, 2));
    // A valid step of the same file is named: no request may reach it.
    const r = run(base(), ['--plan', f, '--apply', named]);
    assert.equal(r.code, 2, `${label} (applying ${named}): ${r.text}`);
    assert.deepEqual(r.requests, [], label);
    assert.match(r.text, /is not the --json output of a dev-github plan run/, label);
  };
  for (const { state, file, plan: genuine } of plans) {
    for (const target of genuine.steps) {
      for (const [label, change] of Object.entries(changes)) {
        const p = structuredClone(genuine);
        if (change(p.steps[target.n - 1], p) === false) continue;
        refused(`${target.id}: ${label}`, p, genuine, genuine.steps.find((x) => x.id !== target.id).id);
      }
    }
    for (const [label, [prefix, change]] of Object.entries(answers)) {
      if (!genuine.steps.some((x) => x.id.startsWith(prefix))) continue;
      const p = structuredClone(genuine);
      change(p);
      refused(label, p, genuine, genuine.steps.find((x) => x.id.startsWith('repo.') && x.id !== 'repo.has_wiki' && x.id !== 'repo.delete_branch_on_merge').id);
    }
    // The genuine file applies the step named.
    const s = state();
    const named = genuine.steps[0];
    const ok = run(s, ['--plan', file, '--apply', named.id]);
    assert.equal(ok.code, 0, ok.text);
    assert.deepEqual(ok.writes.map((w) => w.body), named.writes.map((w) => w.body));
  }
  assert.ok(count > 300, String(count));
});

test('AC-12 case 2: a step id the approved plan does not hold exits 2 before any request', () => {
  const t = settled();
  t.repo.has_wiki = false;
  for (const id of ['repo.has_wikki', 'ruleset.pull-requests@1', 'ruleset.pull-requests@9', 'var.CLAUDE_ACTION_ENABLED@update', 'label.ready']) {
    const r = approve(structuredClone(t), ALL, ['repo.has_wiki', id]);
    assert.equal(r.code, 2, id);
    assert.deepEqual(r.requests, [], id);
    assert.match(r.text, new RegExp(`Not in the approved plan: ${escape(id)}\\.`), id);
  }
});

test('AC-12 case 3: a step whose state changed between the plan and apply runs is shown as changed, unwritten, and stops the run', () => {
  const cases = [
    { id: 'actions.selected', args: ['--agents', 'claude'], approved: /patterns \[example-org\/\*, pnpm\/\*\] -> github_owned_allowed true, add \[amyteq\S+, oven-sh\/setup-bun@\*\]/,
      now: /now actions\.selected: github_owned_allowed true, patterns \[example-org\/\*\] -> github_owned_allowed true, add \[amyteq\S+, pnpm\/action-setup@\*, oven-sh\/setup-bun@\*\]/,
      setup: (s) => { s.selected = { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ['example-org/*', 'pnpm/*'] }; },
      change: (s) => { s.selected.patterns_allowed = ['example-org/*']; } },
    { id: 'ruleset.pull-requests@1', args: [], approved: /on refs\/heads\/main, rules pull_request:0 -> update ruleset 1/, now: /now ruleset\.pull-requests@1: branch active, no bypass actors, on refs\/heads\/release,/,
      setup: (s) => { Object.assign(s, settled(), { labels: [] }); s.rulesets[0].conditions.ref_name.include = ['refs/heads/main']; },
      change: (s) => { s.rulesets[0].conditions.ref_name.include = ['refs/heads/release']; } },
    { id: 'var.CLAUDE_ACTION_ENABLED', args: ['--agents', 'claude'], approved: /approved var\.CLAUDE_ACTION_ENABLED: unset -> "true"/,
      now: /now var\.CLAUDE_ACTION_ENABLED@update: set, not on \(value not shown; last updated [^)]+\) -> "true"/,
      setup: () => {}, change: (s) => { s.variables.CLAUDE_ACTION_ENABLED = 'false'; } },
  ];
  for (const c of cases) {
    const s = base();
    c.setup(s);
    const r = approve(s, [...c.args, '--labels', 'yes'], [c.id, 'label.ready'], { between: c.change });
    assert.equal(r.code, 1, `${c.id}: ${r.text}`);
    assert.deepEqual(r.writes, [], c.id);
    assert.match(r.text, new RegExp(`changed since the approved plan: approved ${escape(c.id)}: `), c.id);
    assert.match(r.text, c.approved, c.id);
    assert.match(r.text, c.now, c.id);
    assert.doesNotMatch(r.text, /label\.ready/, c.id);
  }
});

test('AC-12 case 4: auto-delete approved with deletion protection in place stops when that protection is gone before the PATCH', () => {
  // Between the two runs.
  const t = settled();
  t.repo.delete_branch_on_merge = false;
  const r = approve(t, [], ['repo.delete_branch_on_merge'], { between: (s) => { s.rulesets[1].enforcement = 'disabled'; } });
  assert.equal(step(r.approved, 'repo.delete_branch_on_merge').note, undefined);
  assert.equal(r.code, 1, r.text);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /changed since the approved plan: approved repo\.delete_branch_on_merge: false -> true; now repo\.delete_branch_on_merge: false -> true \(Until the deletion ruleset protects `main`, `develop`/);
  assert.equal(t.repo.delete_branch_on_merge, false);
  // Within the apply run: the deletion ruleset its first step created, or one in place at approval, changes before the PATCH.
  const created = base();
  const q = approve(created, [], ['ruleset.deletion', 'repo.delete_branch_on_merge'], {
    onGet: (p, s) => { const del = s.rulesets.find((x) => x.name === RULESETS.deletion); if (del) del.enforcement = 'disabled'; } });
  assert.equal(q.code, 1, q.text);
  assert.deepEqual(q.writes.map((w) => `${w.method} ${w.path}`), [`POST ${BASE}/rulesets`]);
  assert.match(q.text, /changed since the approved plan: approved repo\.delete_branch_on_merge: false -> true; now .*deletes that branch/);
  assert.equal(created.repo.delete_branch_on_merge, false);
  for (const change of [(x) => { x.enforcement = 'disabled'; }, (x) => { x.conditions.ref_name.include = ['~DEFAULT_BRANCH']; }]) {
    const u = settled();
    u.repo.delete_branch_on_merge = false;
    const w = approve(u, [], ['repo.delete_branch_on_merge'], { onGet: (p, s) => { if (p === `${BASE}/rulesets/2`) change(s.rulesets[1]); } });
    assert.equal(w.code, 1, w.text);
    assert.deepEqual(w.writes, []);
  }
  // Nothing changes: the ruleset write and then the PATCH.
  const v = base();
  const ok = approve(v, [], ['ruleset.deletion', 'repo.delete_branch_on_merge']);
  assert.equal(ok.code, 0, ok.text);
  assert.deepEqual(ok.writes.map((w) => `${w.method} ${w.path}`), [`POST ${BASE}/rulesets`, `PATCH ${BASE}`]);
});

test('AC-12 case 4: an exclusion that could match a listed branch, a tag target or a new bypass actor stops auto-delete at the PATCH', () => {
  const changes = {
    'a wildcard exclusion': (x) => { x.conditions.ref_name.exclude = ['refs/heads/dev*']; },
    'an exclusion of all branches': (x) => { x.conditions.ref_name.exclude = ['~ALL']; },
    'an exact exclusion': (x) => { x.conditions.ref_name.exclude = ['refs/heads/develop']; },
    'a tag target': (x) => { x.target = 'tag'; x.conditions.ref_name.include = ['~ALL']; },
    'a new bypass actor': (x) => { x.bypass_actors = [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }]; },
  };
  for (const [label, change] of Object.entries(changes)) {
    // Protection in place at approval, changed at the re-read before the PATCH.
    const u = settled();
    u.repo.delete_branch_on_merge = false;
    const w = approve(u, [], ['repo.delete_branch_on_merge'], { onGet: (p, s) => { if (p === `${BASE}/rulesets/2`) change(s.rulesets[1]); } });
    assert.equal(step(w.approved, 'repo.delete_branch_on_merge').note, undefined, label);
    assert.equal(w.code, 1, `${label}: ${w.text}`);
    assert.deepEqual(w.writes, [], label);
    assert.match(w.text, /; now repo\.delete_branch_on_merge: false -> true \(Until the deletion ruleset protects [^)]*`develop`/, label);
    assert.equal(u.repo.delete_branch_on_merge, false, label);
    // Protection put in place by the approved create earlier in the run, changed before the PATCH.
    const c = base();
    const q = approve(c, [], ['ruleset.deletion', 'repo.delete_branch_on_merge'], { onGet: (p, s) => {
      const del = s.rulesets.find((x) => x.name === RULESETS.deletion);
      if (del && p === `${BASE}/rulesets/${del.id}`) change(del);
    } });
    assert.equal(q.code, 1, `${label}: ${q.text}`);
    assert.deepEqual(q.writes.map((x) => `${x.method} ${x.path}`), [`POST ${BASE}/rulesets`], label);
    assert.equal(c.repo.delete_branch_on_merge, false, label);
    // A plan with that ruleset warns about the branch.
    const t = settled();
    t.repo.delete_branch_on_merge = false;
    change(t.rulesets[1]);
    assert.match(step(plan(t).plan, 'repo.delete_branch_on_merge').note, /`develop`/, label);
  }
  // An exact exclusion of another branch, or of the default branch, leaves the other listed branches covered.
  for (const [exclude, note] of [[['refs/heads/release'], undefined], [['~DEFAULT_BRANCH'], 'Until the deletion ruleset protects `main`, merging a PR whose head is one of these branches deletes that branch.']]) {
    const v = settled();
    v.repo.delete_branch_on_merge = false;
    v.rulesets[1].conditions.ref_name.exclude = exclude;
    assert.equal(step(plan(v).plan, 'repo.delete_branch_on_merge').note, note, exclude[0]);
  }
});

test('AC-12 case 4: auto-delete stops at the PATCH when GitHub\'s rules for a listed branch lack the deletion rule, or the detail omits bypass actors', () => {
  const del = (s) => s.rulesets.find((x) => x.name === RULESETS.deletion);
  const changes = {
    // Disabled after the detail read: the detail still says active, and the rules of each listed branch read after it do not.
    'disabled before the rules of main are read': [`${BASE}/rules/branches/main`, (x) => { x.enforcement = 'disabled'; }, '`main`, `develop`'],
    'disabled before the rules of develop are read': [`${BASE}/rules/branches/develop`, (x) => { x.enforcement = 'disabled'; }, '`develop`'],
    'a detail without bypass actors': ['detail', (x) => { delete x.bypass_actors; }, '`main`, `develop`'],
    // Another ruleset's deletion rule is not the skill's: it can change or go without dev-github seeing it.
    'disabled, with another ruleset\'s deletion rule on each branch': [`${BASE}/rules/branches/main`, (x, s) => {
      x.enforcement = 'disabled';
      for (const b of ['main', 'develop']) s.branchRules[b] = [{ type: 'deletion', ruleset_source_type: 'Organization', ruleset_source: 'example-org', ruleset_id: 30 }];
    }, '`main`, `develop`'],
    // Another active repository ruleset with its own deletion rule and bypass actor, in place all along: after the skill's
    // is disabled, GitHub's rules for each branch hold only that ruleset's deletion rule, under its own id.
    'disabled, with another repository ruleset\'s deletion rule on each branch': [`${BASE}/rules/branches/main`, (x) => { x.enforcement = 'disabled'; },
      '`main`, `develop`', (s) => {
        s.rulesets.push({ ...ownRuleset(50, 'Release branches', ['~ALL'], [{ type: 'deletion' }]),
          bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] });
      }],
  };
  for (const [label, [path, change, named, setup]] of Object.entries(changes)) {
    const at = (p, s) => del(s) && p === (path === 'detail' ? `${BASE}/rulesets/${del(s).id}` : path);
    const note = new RegExp(`; now repo\\.delete_branch_on_merge: false -> true \\(Until the deletion ruleset protects ${named}, merging`);
    // Protection in place at approval, changed at the re-read before the PATCH.
    const u = settled();
    u.repo.delete_branch_on_merge = false;
    setup?.(u);
    const w = approve(u, [], ['repo.delete_branch_on_merge'], { onGet: (p, s) => { if (at(p, s)) change(del(s), s); } });
    assert.equal(step(w.approved, 'repo.delete_branch_on_merge').note, undefined, label);
    assert.equal(w.code, 1, `${label}: ${w.text}`);
    assert.deepEqual(w.writes, [], label);
    assert.match(w.text, note, label);
    assert.equal(u.repo.delete_branch_on_merge, false, label);
    // Protection put in place by the approved create earlier in the run, changed before the PATCH.
    const c = base();
    setup?.(c);
    const q = approve(c, [], ['ruleset.deletion', 'repo.delete_branch_on_merge'], { onGet: (p, s) => { if (at(p, s)) change(del(s), s); } });
    assert.equal(q.code, 1, `${label}: ${q.text}`);
    assert.deepEqual(q.writes.map((x) => `${x.method} ${x.path}`), [`POST ${BASE}/rulesets`], label);
    assert.match(q.text, note, label);
    assert.equal(c.repo.delete_branch_on_merge, false, label);
  }
  // A plan that reads such a ruleset warns about every listed branch.
  const t = settled();
  t.repo.delete_branch_on_merge = false;
  delete t.rulesets[1].bypass_actors;
  assert.match(step(plan(t).plan, 'repo.delete_branch_on_merge').note, /^Until the deletion ruleset protects `main`, `develop`, merging/);
});

test('AC-12 case 5: auto-delete follows the deletion ruleset and warns about each listed branch it leaves unprotected, and apply compares that warning', () => {
  const p = plan(base()).plan;
  assert.ok(ids(p).indexOf('ruleset.deletion') < ids(p).indexOf('repo.delete_branch_on_merge'));
  assert.equal(step(p, 'repo.delete_branch_on_merge').note,
    'Until the deletion ruleset protects `main`, `develop`, merging a PR whose head is one of these branches deletes that branch.');
  const partial = () => {
    const s = settled();
    s.repo.delete_branch_on_merge = false;
    s.rulesets[1].conditions.ref_name.include = ['~DEFAULT_BRANCH'];
    return s;
  };
  assert.match(step(plan(partial()).plan, 'repo.delete_branch_on_merge').note, /^Until the deletion ruleset protects `develop`, merging/);
  assert.equal(step(plan(settled(), ['--branches', 'main']).plan, 'repo.delete_branch_on_merge'), undefined);
  // The warning approved as shown is applied; one that changed since stops the run.
  const s = partial();
  assert.equal(approve(s, [], ['repo.delete_branch_on_merge']).code, 0);
  assert.equal(s.repo.delete_branch_on_merge, true);
  const t = partial();
  const r = approve(t, [], ['repo.delete_branch_on_merge'], { between: (x) => { x.rulesets.splice(1, 1); } });
  assert.equal(r.code, 1, r.text);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /approved .*protects `develop`, merging.*; now .*protects `main`, `develop`, merging/);
  // A refused deletion ruleset write stops the run before auto-delete.
  const u = base();
  const q = approve(u, [], ['repo.delete_branch_on_merge', 'ruleset.deletion'], { failWrite: { 1: 403 } });
  assert.equal(q.code, 1);
  assert.deepEqual(q.writes.map((w) => `${w.method} ${w.path}`), [`POST ${BASE}/rulesets`]);
  assert.equal(u.repo.delete_branch_on_merge, false);
});

test('AC-12 case 6: a skill ruleset read under another name than the list gave stops an approved create or update, for both names', () => {
  for (const [i, key] of [[0, 'pull-requests'], [1, 'deletion']]) {
    const name = RULESETS[key];
    const rules = key === 'deletion' ? [{ type: 'deletion' }] : [prRule];
    // An approved update, renamed between the list and the detail read.
    const t = settled();
    t.rulesets[i].conditions.ref_name.include = ['refs/heads/x'];
    const update = approve(t, [], [`ruleset.${key}@${i + 1}`], { onGet: (p, s) => { if (p === `${BASE}/rulesets/${i + 1}`) s.rulesets[i].name = 'Release approvals'; } });
    assert.equal(t.rulesets[i].name, 'Release approvals');
    // An approved create: someone else creates the ruleset before apply, and renames it between the two reads.
    const c = base();
    const create = approve(c, [], [`ruleset.${key}`], {
      between: (s) => { s.rulesets.push(ownRuleset(41, name, ['refs/heads/x'], rules)); },
      onGet: (p, s) => { if (p === `${BASE}/rulesets/41`) s.rulesets[0].name = 'Release approvals'; },
    });
    for (const [r, id, rid] of [[update, `ruleset.${key}@${i + 1}`, i + 1], [create, `ruleset.${key}`, 41]]) {
      assert.equal(r.code, 1, `${id}: ${r.text}`);
      assert.deepEqual(r.writes, [], id);
      assert.match(r.text, new RegExp(`changed since the approved plan: approved ${escape(id)}: .*; now no such step \\(Ruleset ${rid} was listed as "${escape(name)}" and then read as "Release approvals": the rulesets changed while dev-github read them`), id);
    }
    assert.deepEqual(c.rulesets.map((x) => x.name), ['Release approvals']);
  }
  // In a plan run, the ruleset is reported under its new name, and no step is planned for the fixed name.
  const r = run(settled(), ['--json'], { onGet: (path, st) => { if (path === `${BASE}/rulesets/2`) st.rulesets[1].name = 'Release approvals'; } });
  const p = JSON.parse(r.text);
  assert.ok(p.reports.some((line) => line.startsWith(`Ruleset 2 was listed as "${RULESETS.deletion}" and then read as "Release approvals"`)), p.reports.join('\n'));
  assert.ok(p.reports.some((line) => line.startsWith('Ruleset "Release approvals" (id 2,')), p.reports.join('\n'));
  assert.deepEqual(p.steps.filter((x) => x.group === 'group 2'), []);
});

test('AC-12 case 6: a skill ruleset read under the other fixed name stops an approved create or update of either name', () => {
  const keys = ['pull-requests', 'deletion'];
  for (const [from, to] of [['pull-requests', 'deletion'], ['deletion', 'pull-requests']]) {
    const id = keys.indexOf(from) + 1;
    const rename = (p, s) => { if (p === `${BASE}/rulesets/${id}`) s.rulesets.find((x) => x.id === id).name = RULESETS[to]; };
    // An approved update of either name, and an approved create of the name the other ruleset is read under.
    const cases = keys.map((key) => {
      const s = settled();
      s.rulesets[keys.indexOf(key)].conditions.ref_name.include = ['refs/heads/x'];
      return [s, `ruleset.${key}@${keys.indexOf(key) + 1}`];
    });
    const c = settled();
    c.rulesets = c.rulesets.filter((x) => x.id === id);
    cases.push([c, `ruleset.${to}`]);
    for (const [s, approvedId] of cases) {
      const label = `${from} read as ${to}: ${approvedId}`;
      const count = s.rulesets.length;
      const r = approve(s, [], [approvedId], { onGet: rename });
      assert.equal(r.code, 1, `${label}: ${r.text}`);
      assert.deepEqual(r.writes, [], label);
      assert.match(r.text, new RegExp(`changed since the approved plan: approved ${escape(approvedId)}: .*; now no such step \\(Ruleset ${id} was listed as "${escape(RULESETS[from])}" and then read as "${escape(RULESETS[to])}": .* so it plans no step for "${escape(RULESETS['pull-requests'])}" or "${escape(RULESETS.deletion)}"; plan again`), label);
      assert.equal(s.rulesets.length, count, label);
    }
  }
  // An approved auto-delete stops too: the deletion ruleset it relies on was read under another name.
  const t = settled();
  t.repo.delete_branch_on_merge = false;
  const r = approve(t, [], ['repo.delete_branch_on_merge'], { onGet: (p, s) => { if (p === `${BASE}/rulesets/1`) s.rulesets[0].name = RULESETS.deletion; } });
  assert.equal(r.code, 1, r.text);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /; now repo\.delete_branch_on_merge: false -> true \(Until the deletion ruleset protects `main`, `develop`/);
});

test('AC-12 case 7: SKILL.md plans once with --json and applies that same output with the approved ids', () => {
  const doc = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const steps = doc.slice(doc.indexOf('## Steps'), doc.indexOf('## What it plans'));
  assert.match(steps, /--json > "\$PLAN"/);
  assert.match(steps, /--plan "\$PLAN" --apply ID,ID/);
  assert.match(steps, /without planning again/);
  assert.match(steps, /\*\*Check\.\*\* .*new plan run/);
});

// Regression tests for the reviews of PR #132.

test('the checkout repository is used only when its URL is on github.com; another host stops before any request', () => {
  for (const [url, code] of [['https://ghes.example.com/example-org/example-repo', 2], ['', 2], [`https://github.com/${REPO}`, 0]]) {
    const gh = fakeGitHub(base());
    const lines = [];
    const got = main(['--json'], { api: gh.api, out: (l) => lines.push(l), err: (l) => lines.push(l), repoOf: () => url });
    assert.equal(got, code, `${url}: ${lines.join('\n')}`);
    if (code) {
      assert.deepEqual(gh.requests, [], url);
      assert.match(lines.join('\n'), url ? /not on github\.com/ : /could not be read/);
    } else assert.equal(JSON.parse(lines.join('\n')).repo, REPO);
  }
  // The default lookup asks gh for the URL, host included, never for the host-less owner/repo.
  const source = readFileSync(join(SKILL_DIR, 'scripts/github-setup.mjs'), 'utf8');
  assert.match(source, /spawnSync\('gh', \['repo', 'view', '--json', 'url', '--jq', '\.url'\]/);
  assert.ok(!source.includes('nameWithOwner'));
});

test('a switch variable value that is not on is never printed, in text or JSON', () => {
  const marker = 'SYNTHETIC-CREDENTIAL-MARKER-7f3a';
  for (const agents of ['claude', 'none']) {
    const s = base();
    s.variables.CLAUDE_ACTION_ENABLED = marker;
    for (const extra of [[], ['--json']]) {
      const r = run(s, ['--agents', agents, ...extra]);
      assert.equal(r.code, 0, r.text);
      assert.ok(!r.text.includes(marker), `${agents} ${extra}`);
    }
  }
  const s = base();
  s.variables.CLAUDE_ACTION_ENABLED = marker;
  assert.equal(step(plan(s, ['--agents', 'claude']).plan, 'var.CLAUDE_ACTION_ENABLED@update').current, 'set, not on (value not shown; last updated 2026-01-01T00:00:00Z)');
});

test('a switch variable changed from one value that is not on to another stops its approved update, and neither value is shown', () => {
  for (const when of ['between', 'onGet']) {
    const s = base();
    s.variables.CLAUDE_ACTION_ENABLED = 'MARKER-ONE';
    s.variableTimes = { CLAUDE_ACTION_ENABLED: '2026-02-01T00:00:00Z' };
    const change = (st) => { st.variables.CLAUDE_ACTION_ENABLED = 'MARKER-TWO'; st.variableTimes.CLAUDE_ACTION_ENABLED = '2026-02-03T00:00:00Z'; };
    const r = approve(s, ['--agents', 'claude'], ['var.CLAUDE_ACTION_ENABLED@update'],
      when === 'between' ? { between: change } : { onGet: (p, st) => { if (p === `${BASE}/actions/variables/CLAUDE_ACTION_ENABLED`) change(st); } });
    assert.equal(r.code, 1, `${when}: ${r.text}`);
    assert.deepEqual(r.writes, [], when);
    assert.match(r.text, /approved var\.CLAUDE_ACTION_ENABLED@update: set, not on \(value not shown; last updated 2026-02-01T00:00:00Z\) -> "true"; now var\.CLAUDE_ACTION_ENABLED@update: set, not on \(value not shown; last updated 2026-02-03T00:00:00Z\)/, when);
    assert.doesNotMatch(`${r.text}${JSON.stringify(r.approved)}`, /MARKER/, when);
    assert.equal(s.variables.CLAUDE_ACTION_ENABLED, 'MARKER-TWO');
  }
  const s = base();
  s.variables.CLAUDE_ACTION_ENABLED = 'MARKER-ONE';
  const r = approve(s, ['--agents', 'claude'], ['var.CLAUDE_ACTION_ENABLED@update']);
  assert.equal(r.code, 0, r.text);
  assert.equal(s.variables.CLAUDE_ACTION_ENABLED, 'true');
});

test('a step whose shown values are unchanged but whose write differs stops before the write', () => {
  for (const when of ['between', 'onGet']) {
    const s = base();
    s.selected = { github_owned_allowed: false, verified_allowed: false, patterns_allowed: ['example-org/*'] };
    const change = (st) => { st.selected.verified_allowed = true; };
    const r = approve(s, ['--agents', 'claude'], ['actions.selected'],
      when === 'between' ? { between: change } : { onGet: (p, st) => { if (p === `${BASE}/actions/permissions/selected-actions`) change(st); } });
    assert.equal(r.code, 1, `${when}: ${r.text}`);
    assert.deepEqual(r.writes, [], when);
    const [, was, now] = r.text.match(/approved (actions\.selected: [^;]*); now (actions\.selected: [^;]*); the write it would send differs; plan again/) ?? [];
    assert.ok(was && was === now, r.text);
    assert.equal(s.selected.verified_allowed, true);
  }
});

test('a default branch or visibility changed since the approved plan stops the step before its write', () => {
  const toDevelop = (st) => { st.repo.default_branch = 'develop'; };
  // Between the runs, before a create that targets ~DEFAULT_BRANCH.
  const s = base();
  const r = approve(s, [], ['ruleset.pull-requests'], { between: toDevelop });
  // Within the apply run, after an earlier step's write.
  const t = base();
  const q = approve(t, [], ['repo.has_wiki', 'ruleset.pull-requests'], { onGet: (p, st) => { if (p === BASE && st.repo.has_wiki) toDevelop(st); } });
  for (const [x, writes] of [[r, []], [q, [`PATCH ${BASE}`]]]) {
    assert.equal(x.code, 1, x.text);
    assert.deepEqual(x.writes.map((w) => `${w.method} ${w.path}`), writes);
    assert.match(x.text, /changed since the approved plan: the repository was public, default branch main and is now public, default branch develop; plan again/);
  }
  assert.deepEqual([s.rulesets, t.rulesets], [[], []]);
  const u = base();
  const v = approve(u, [], ['repo.has_discussions'], { between: (st) => { st.repo.private = true; } });
  assert.equal(v.code, 1, v.text);
  assert.deepEqual(v.writes, []);
  assert.match(v.text, /the repository was public, default branch main and is now private, default branch main/);
});

test('an approved create that has become an update, within the apply run or before it, is shown and not written', () => {
  const extra = (s) => s.rulesets.push(ownRuleset(5, RULESETS['pull-requests'], ['refs/heads/x'], [prRule]));
  let lists = 0;
  const r = approve(base(), [], ['ruleset.pull-requests'], { onGet: (p, s) => { if (p === `${BASE}/rulesets` && ++lists === 1) extra(s); } });
  const q = approve(base(), [], ['ruleset.pull-requests'], { between: extra });
  for (const x of [r, q]) {
    assert.equal(x.code, 1, x.text);
    assert.deepEqual(x.writes, []);
    assert.match(x.text, /approved ruleset\.pull-requests: missing -> create .*; now ruleset\.pull-requests@5: .* -> update ruleset 5/);
  }
});

test('a step approved from the shown plan that reached its target before apply is already set, and the run goes on', () => {
  const s = base();
  const r = approve(s, ['--labels', 'yes'], ['repo.has_discussions', 'repo.has_wiki', 'label.ready'], {
    between: (x) => { x.repo.has_discussions = true; x.labels = [{ name: 'READY', color: '000000', description: '' }]; } });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.writes.map((w) => w.body), [{ has_wiki: true }]);
  assert.match(r.text, /repo\.has_discussions.*\n\s+already set; no write/);
  assert.match(r.text, /label\.ready.*\n\s+already set; no write/);
  assert.equal(s.repo.has_wiki, true);
});

test('a refused group 3 read blocks every group 3 step, in the plan and in the re-read before a write', () => {
  for (const path of ['/actions/secrets', '/actions/organization-secrets', '/contents/.github/workflows', '/actions/permissions',
    '/actions/permissions/workflow', '/actions/variables/CODEX_ACTION_ENABLED']) {
    const r = run(base(), [...ALL, '--json'], { failRead: { [`${BASE}${path}`]: 403 } });
    assert.equal(r.code, 0, r.text);
    const p = JSON.parse(r.text);
    assert.deepEqual(p.blocked.map((b) => b.group), ['group 3'], path);
    assert.deepEqual([...new Set(p.steps.map((s) => s.group))], ['group 1', 'group 2', 'labels'], path);
  }
  const r = approve(base(), ['--agents', 'claude'], ['var.CLAUDE_ACTION_ENABLED'], { failRead: { [`${BASE}/actions/secrets`]: 403 } });
  assert.equal(r.code, 1);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /refused while re-reading: GET \S+\/actions\/secrets\S* answered 403/);
});

test('losing admin access before a write stops the run without writing', () => {
  const r = approve(base(), ['--labels', 'yes'], ['label.ready'], { between: (s) => { s.repo.permissions.admin = false; } });
  assert.equal(r.code, 1);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /needs admin access/);
});

test('a ruleset update keeps the conditions and pull_request parameters dev-github does not own, and shows exclusions', () => {
  const t = settled();
  const kept = { dismiss_stale_reviews_on_push: true, require_code_owner_review: true, require_last_push_approval: true, required_review_thread_resolution: true };
  t.rulesets[0].rules = [{ type: 'pull_request', parameters: { ...prRule.parameters, ...kept, required_approving_review_count: 2 } }];
  t.rulesets[0].conditions.ref_name = { include: ['refs/heads/main'], exclude: ['refs/heads/main-old'] };
  const r = approve(t, [], ['ruleset.pull-requests@1']);
  assert.equal(r.code, 0, r.text);
  assert.match(step(r.approved, 'ruleset.pull-requests@1').current, /^branch active, no bypass actors, on refs\/heads\/main except refs\/heads\/main-old,/);
  const pr = t.rulesets[0].rules.find((x) => x.type === 'pull_request');
  assert.deepEqual(pr.parameters, { ...prRule.parameters, ...kept, required_approving_review_count: 0 });
  assert.deepEqual(t.rulesets[0].rules.map((x) => x.type), ['pull_request']);
  assert.deepEqual(t.rulesets[0].conditions.ref_name, { include: ['~DEFAULT_BRANCH'], exclude: [] });
  assert.deepEqual(plan(t).plan.steps.filter((x) => x.group === 'group 2'), []);
});

test('only drifted bypass actors, or only drifted enforcement, of a skill ruleset get one update by id', () => {
  for (const change of [(r) => { r.bypass_actors = [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }]; }, (r) => { r.enforcement = 'evaluate'; }]) {
    const t = settled();
    change(t.rulesets[1]);
    const p = plan(t).plan;
    assert.deepEqual(p.steps.filter((x) => x.group === 'group 2').map((x) => [x.id, x.writes.map((w) => `${w.method} ${w.path}`)]),
      [['ruleset.deletion@2', [`PUT ${BASE}/rulesets/2`]]]);
    assert.equal(approve(t, [], ['ruleset.deletion@2']).code, 0);
    assert.deepEqual([t.rulesets[1].enforcement, t.rulesets[1].bypass_actors], ['active', []]);
  }
});

test('a bypass actor replaced by another, between the runs or within apply, stops before the PUT that would clear it', () => {
  const team = (id) => [{ actor_id: id, actor_type: 'Team', bypass_mode: 'always' }];
  for (const i of [0, 1]) {
    const id = `${i ? 'ruleset.deletion' : 'ruleset.pull-requests'}@${i + 1}`;
    for (const when of ['between', 'onGet']) {
      const t = settled();
      t.rulesets[i].bypass_actors = team(5);
      const swap = (s) => { s.rulesets[i].bypass_actors = team(6); };
      const r = approve(t, [], [id], when === 'between' ? { between: swap } : { onGet: (p, s) => { if (p === `${BASE}/rulesets/${i + 1}`) swap(s); } });
      assert.match(step(r.approved, id).current, /bypass Team 5 always/);
      assert.equal(r.code, 1, `${id} ${when}: ${r.text}`);
      assert.deepEqual(r.writes, [], `${id} ${when}`);
      assert.match(r.text, /approved .*bypass Team 5 always.*; now .*bypass Team 6 always/, `${id} ${when}`);
      assert.deepEqual(t.rulesets[i].bypass_actors, team(6));
    }
  }
});

test('re-enabling Actions sends the approved policy, none when the saved one already allows Ask, and stops when the saved one needs another body', () => {
  for (const actions of [{ enabled: false }, { enabled: true, allowed_actions: 'local_only' }]) {
    const s = base();
    s.actions = structuredClone(actions);
    s.selected = { github_owned_allowed: false, verified_allowed: true, patterns_allowed: ['example-org/*'] };
    const saved = structuredClone(s.selected);
    const r = approve(s, ['--agents', 'claude'], ['actions.permissions', 'actions.workflow']);
    assert.equal(r.code, 1, r.text);
    assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`]);
    assert.deepEqual(s.selected, saved);
    assert.match(r.text, /changed since the approved plan: the saved selected-actions policy now needs github_owned_allowed true, verified_allowed true, patterns \[example-org\/\*, amyteq\S+, pnpm\S+, oven-sh\S+\], approved github_owned_allowed true, verified_allowed false, patterns \[amyteq\S+, pnpm\S+, oven-sh\S+\]; this step's first write already succeeded; plan again and approve actions\.selected/);
    // The next plan shows that remaining change as its own step.
    assert.deepEqual(step(plan(s, ['--agents', 'claude']).plan, 'actions.selected').writes[0].body,
      { github_owned_allowed: true, verified_allowed: true, patterns_allowed: ['example-org/*', ...ACTION_PATTERNS] });
    const t = base();
    t.actions = structuredClone(actions);
    t.selected = { github_owned_allowed: false, verified_allowed: false, patterns_allowed: [] };
    const q = approve(t, ['--agents', 'claude'], ['actions.permissions']);
    assert.equal(q.code, 0, q.text);
    assert.deepEqual(q.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`, `PUT ${BASE}/actions/permissions/selected-actions`]);
    assert.deepEqual(t.selected, { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ACTION_PATTERNS });
  }
  const t = base();
  t.actions = { enabled: true, allowed_actions: 'local_only' };
  const q = approve(t, ['--agents', 'claude'], ['actions.permissions'], { failWrite: { 2: 403 } });
  assert.equal(q.code, 1);
  assert.match(q.text, /selected-actions answered 403: fake refusal 403; this step's first write already succeeded/);
});

test('selected patterns that already allow the exact action commits Ask uses get no step', () => {
  const s = base();
  const uses = [...readFileSync(join(ROOT, '.github/workflows/ask-agent.yml'), 'utf8').matchAll(/uses:\s*((?:pnpm|oven-sh)\/[^\s#]+)/g)].map((m) => m[1]);
  s.selected = { github_owned_allowed: true, verified_allowed: false, patterns_allowed: [ACTION_PATTERNS[0], ...uses] };
  assert.deepEqual(uses, ASK_ACTIONS.slice(1).map(([, need]) => need));
  assert.deepEqual(actionSteps(plan(s, ['--agents', 'claude']).plan), []);
});

test('only github_owned_allowed false gets one write that enables it and keeps the patterns', () => {
  const s = base();
  s.selected = { github_owned_allowed: false, verified_allowed: true, patterns_allowed: ['example-org/*', ...ACTION_PATTERNS] };
  const steps = actionSteps(plan(s, ['--agents', 'codex']).plan);
  assert.deepEqual(steps.map((x) => x.writes), [[{ method: 'PUT', path: `${BASE}/actions/permissions/selected-actions`,
    body: { github_owned_allowed: true, verified_allowed: true, patterns_allowed: ['example-org/*', ...ACTION_PATTERNS] } }]]);
});

test('with no agent chosen and a switch already on, the plan does not also say both stay off', () => {
  const s = base();
  s.variables.CODEX_ACTION_ENABLED = 'on';
  const p = plan(s).plan;
  assert.ok(!p.reports.some((line) => /both stay off/.test(line)), p.reports.join('\n'));
  assert.ok(p.reports.some((line) => /sets no switch variable/.test(line) && /0\.3\.0/.test(line)), p.reports.join('\n'));
});

test('a ruleset id that is not a number never reaches a write: apply refuses its plan before any request', () => {
  const s = base();
  s.rulesets = [ownRuleset('1x', RULESETS['pull-requests'], ['refs/heads/main'], [prRule])];
  const gh = fakeGitHub(s);
  const api = (method, path, body) => (method === 'GET' && path === `${BASE}/rulesets/1x` ? { status: 200, data: structuredClone(s.rulesets[0]) } : gh.api(method, path, body));
  const lines = [];
  assert.equal(main(['--repo', REPO, '--json'], { api, out: (l) => lines.push(l), err: (l) => lines.push(l) }), 0);
  assert.ok(ids(JSON.parse(lines.join('\n'))).includes('ruleset.pull-requests@1x'));
  const file = join(TMP, 'closed-list.json');
  writeFileSync(file, lines.join('\n'));
  const before = gh.requests.length;
  const err = [];
  assert.equal(main(['--repo', REPO, '--plan', file, '--apply', 'ruleset.pull-requests@1x'], { api, out: () => {}, err: (l) => err.push(l) }), 2);
  assert.match(err.join('\n'), /is not the --json output of a dev-github plan run/);
  assert.equal(gh.requests.length, before);
  assert.deepEqual(gh.requests.filter((x) => x.method !== 'GET'), []);
});

test('apply writes to the repository named on its command line, never to one the checkout points at by then', () => {
  let lookups = 0;
  const lookup = (url) => () => { lookups += 1; return url; };
  const shown = fakeGitHub(base());
  const lines = [];
  assert.equal(main(['--json'], { api: shown.api, out: (l) => lines.push(l), err: (l) => lines.push(l), repoOf: lookup(`https://github.com/${REPO}`) }), 0);
  const file = join(TMP, 'checkout.json');
  writeFileSync(file, lines.join('\n'));
  // Between the plan and the apply, the checkout's default remote has become a fork on the same host.
  const fork = fakeGitHub(base());
  const err = [];
  assert.equal(main(['--plan', file, '--apply', 'repo.has_discussions'], { api: fork.api, out: (l) => err.push(l), err: (l) => err.push(l), repoOf: lookup('https://github.com/someone/example-repo') }), 2);
  assert.deepEqual(fork.requests, []);
  assert.match(err.join('\n'), /--apply needs --repo owner\/repo/);
  const s = base();
  const named = fakeGitHub(s);
  assert.equal(main(['--repo', REPO, '--plan', file, '--apply', 'repo.has_discussions'], { api: named.api, out: () => {}, err: () => {}, repoOf: lookup('https://github.com/someone/example-repo') }), 0);
  assert.deepEqual(named.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`), [`PATCH ${BASE}`]);
  assert.equal(lookups, 1);
});

test('a step whose values or writes change at the re-read within the apply run stops for a new approval', () => {
  const cases = [
    // Shown adding no grant; a grant removed since would be restored under the same id.
    { id: 'actions.selected', args: ['--agents', 'claude'], path: `${BASE}/actions/permissions/selected-actions`, now: /add \[pnpm\/action-setup@\*\]/,
      setup: (s) => { s.selected = { github_owned_allowed: false, verified_allowed: false, patterns_allowed: [...ACTION_PATTERNS] }; },
      change: (s) => { s.selected.patterns_allowed = s.selected.patterns_allowed.filter((x) => !x.startsWith('pnpm/')); } },
    // Shown as an include-list fix; an exclusion added since would be dropped.
    { id: 'ruleset.pull-requests@1', args: [], path: `${BASE}/rulesets/1`, now: /except refs\/heads\/main-old/,
      setup: (s) => { Object.assign(s, settled()); s.rulesets[0].conditions.ref_name.include = ['refs/heads/main']; },
      change: (s) => { s.rulesets[0].conditions.ref_name.exclude = ['refs/heads/main-old']; } },
    // Shown as enabling disabled Actions; local_only since.
    { id: 'actions.permissions', args: ['--agents', 'codex'], path: `${BASE}/actions/permissions`, now: /allowed_actions local_only ->/,
      setup: (s) => { s.actions = { enabled: false }; }, change: (s) => { s.actions = { enabled: true, allowed_actions: 'local_only' }; } },
  ];
  for (const c of cases) {
    const s = base();
    c.setup(s);
    const r = approve(s, c.args, [c.id], { onGet: (p, st) => { if (p === c.path) c.change(st); } });
    assert.equal(r.code, 1, `${c.id}: ${r.text}`);
    assert.deepEqual(r.writes, [], c.id);
    assert.match(r.text, new RegExp(`changed since the approved plan: approved ${escape(c.id)}: .*; now ${escape(c.id)}: `), c.id);
    assert.match(r.text, c.now, c.id);
  }
});

test('an approved Actions step that reached its target is already set; one whose policy became all stops as changed', () => {
  const complete = { github_owned_allowed: true, verified_allowed: false, patterns_allowed: [...ACTION_PATTERNS] };
  for (const [id, start, change, code] of [
    ['actions.permissions', (s) => { s.actions = { enabled: true, allowed_actions: 'local_only' }; s.selected = structuredClone(complete); }, (s) => { s.actions.allowed_actions = 'selected'; }, 0],
    ['actions.selected', (s) => { s.selected = { ...structuredClone(complete), github_owned_allowed: false }; }, (s) => { s.selected.github_owned_allowed = true; }, 0],
    ['actions.permissions', (s) => { s.actions = { enabled: true, allowed_actions: 'local_only' }; }, (s) => { s.actions.allowed_actions = 'all'; }, 1],
    ['actions.selected', () => {}, (s) => { s.actions.allowed_actions = 'all'; }, 1],
  ]) {
    const s = base();
    start(s);
    const r = approve(s, ['--agents', 'claude'], [id], { between: change });
    assert.equal(r.code, code, `${id}: ${r.text}`);
    assert.deepEqual(r.writes, [], id);
    assert.match(r.text, code ? /changed since the approved plan: .*; now no such step; plan again/ : /already set; no write/, id);
    if (code) assert.doesNotMatch(r.text, /already set/, id);
  }
});

test('an organization repository whose organization secrets answer 404 blocks group 3; a personal one never reads them', () => {
  const orgSecrets = `${BASE}/actions/organization-secrets`;
  const r = run(base(), ['--agents', 'codex', '--json'], { failRead: { [orgSecrets]: 404 } });
  assert.equal(r.code, 0, r.text);
  const p = JSON.parse(r.text);
  assert.deepEqual(p.blocked.map((b) => b.group), ['group 3']);
  assert.match(p.blocked[0].message, /organization-secrets\S* answered 404/);
  assert.ok(!p.steps.some((s) => s.group === 'group 3'));
  // The same refusal at the re-read before a write stops the run.
  const q = approve(base(), ['--agents', 'codex'], ['var.CODEX_ACTION_ENABLED'], { failRead: { [orgSecrets]: 404 } });
  assert.equal(q.code, 1, q.text);
  assert.deepEqual(q.writes, []);
  assert.match(q.text, /refused while re-reading: GET \S+organization-secrets\S* answered 404/);
  const u = base();
  u.repo.owner.type = 'User';
  const personal = plan(u, ['--agents', 'codex']);
  assert.ok(!personal.requests.some((x) => x.path.includes('/organization-secrets')));
  assert.deepEqual(personal.plan.blocked, []);
  assert.ok(step(personal.plan, 'var.CODEX_ACTION_ENABLED'));
  assert.equal(personal.plan.manual.length, 2);
});

test('losing admin access after the first Actions write stops before the second, saying the first succeeded', () => {
  const s = base();
  s.actions = { enabled: true, allowed_actions: 'local_only' };
  const onGet = (p, st) => { if (p === BASE && st.actions.allowed_actions === 'selected') st.repo.permissions.admin = false; };
  const r = approve(s, ['--agents', 'claude'], ['actions.permissions'], { onGet, extra: ['--json'] });
  assert.equal(r.code, 1, r.text);
  assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`]);
  assert.match(JSON.parse(r.text).results.at(-1).message, /no longer has; this step's first write already succeeded$/);
});

test('Actions turned off or set to another policy after the first Actions write stops before the selected-actions write', () => {
  for (const after of [(a) => { a.enabled = false; }, (a) => { a.allowed_actions = 'all'; }, (a) => { a.allowed_actions = 'local_only'; }]) {
    const s = base();
    s.actions = { enabled: false };
    s.selected = { github_owned_allowed: false, verified_allowed: false, patterns_allowed: [] };
    let done = false;
    const onGet = (p, st) => { if (!done && p === BASE && st.actions.allowed_actions === 'selected') { after(st.actions); done = true; } };
    const r = approve(s, ['--agents', 'claude'], ['actions.permissions'], { onGet, extra: ['--json'] });
    assert.equal(r.code, 1, r.text);
    assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`]);
    const [result] = JSON.parse(r.text).results;
    assert.equal(result.status, 'changed');
    assert.match(result.message, /now, not enabled with selected actions; this step's first write already succeeded; plan again/);
    assert.deepEqual(s.selected, { github_owned_allowed: false, verified_allowed: false, patterns_allowed: [] });
  }
});

test('a default branch or visibility changed after the first Actions write stops before the selected-actions write', () => {
  for (const [change, now] of [[(r) => { r.default_branch = 'develop'; }, 'public, default branch develop'], [(r) => { r.private = true; }, 'private, default branch main']]) {
    const s = base();
    s.actions = { enabled: false };
    let done = false;
    const onGet = (p, st) => { if (!done && p === BASE && st.actions.allowed_actions === 'selected') { change(st.repo); done = true; } };
    const r = approve(s, ['--agents', 'claude'], ['actions.permissions'], { onGet, extra: ['--json'] });
    assert.equal(r.code, 1, r.text);
    assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`], now);
    const [result] = JSON.parse(r.text).results;
    assert.equal(result.status, 'changed', now);
    assert.equal(result.message, `changed since the approved plan: the repository was public, default branch main and is now ${now}; this step's first write already succeeded; plan again and approve it`);
    assert.deepEqual(s.selected, { github_owned_allowed: false, verified_allowed: false, patterns_allowed: [] }, now);
  }
});

test('the policy GitHub returns while Actions is disabled is part of the approved step, so a change to it stops both writes', () => {
  for (const when of ['between', 'onGet']) {
    const s = base();
    s.actions = { enabled: false, allowed_actions: 'all' };
    const change = (st) => { st.actions.allowed_actions = 'local_only'; };
    const r = approve(s, ['--agents', 'claude'], ['actions.permissions'],
      when === 'between' ? { between: change } : { onGet: (p, st) => { if (p === `${BASE}/actions/permissions`) change(st); } });
    assert.equal(step(r.approved, 'actions.permissions').current, 'Actions disabled, allowed_actions all', when);
    assert.equal(r.code, 1, `${when}: ${r.text}`);
    assert.deepEqual(r.writes, [], when);
    assert.match(r.text, /approved actions\.permissions: Actions disabled, allowed_actions all -> .*; now actions\.permissions: Actions disabled, allowed_actions local_only -> /, when);
    assert.deepEqual(s.actions, { enabled: false, allowed_actions: 'local_only' }, when);
  }
  // Unchanged, and when GitHub returns no policy for disabled Actions, both writes are sent.
  for (const actions of [{ enabled: false, allowed_actions: 'all' }, { enabled: false }]) {
    const s = base();
    s.actions = actions;
    const r = approve(s, ['--agents', 'claude'], ['actions.permissions']);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(r.writes.map((w) => w.path), [`${BASE}/actions/permissions`, `${BASE}/actions/permissions/selected-actions`]);
  }
});

test('re-enabling Actions sends no second write when the saved policy already allows GitHub-owned actions and Ask', () => {
  for (const failWrite of [{}, { 2: 403 }]) {
    const s = base();
    s.actions = { enabled: false };
    s.selected = { github_owned_allowed: true, verified_allowed: true, patterns_allowed: ['example-org/*', ...ACTION_PATTERNS] };
    const saved = structuredClone(s.selected);
    const r = approve(s, ['--agents', 'claude'], ['actions.permissions'], { failWrite });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`]);
    assert.deepEqual(s.selected, saved);
  }
});

test('a refused read between the two Actions writes is reported as that GET, after the first write, and nothing more is sent', () => {
  for (const path of [BASE, `${BASE}/actions/permissions`, `${BASE}/actions/permissions/selected-actions`]) {
    const s = base();
    s.actions = { enabled: true, allowed_actions: 'local_only' };
    const failRead = {};
    const onGet = (p, st) => { if (st.actions.allowed_actions === 'selected') failRead[path] = 403; };
    const r = approve(s, ['--agents', 'claude'], ['actions.permissions'], { failRead, onGet, extra: ['--json'] });
    assert.equal(r.code, 1, r.text);
    assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`], path);
    const [result] = JSON.parse(r.text).results;
    assert.deepEqual([result.status, result.method, result.path, result.code], ['refused', 'GET', path, 403], path);
    assert.match(result.message, /GET \S+ answered 403: fake refusal 403; this step's first write already succeeded$/, path);
  }
});

test('a default branch with a slash or # is one encoded parameter of the branch reads', () => {
  const s = base();
  s.repo.default_branch = 'release/v2#1';
  s.branches.push('release/v2#1');
  s.protection['release/v2#1'] = { required_status_checks: { strict: true } };
  const r = plan(s);
  assert.deepEqual(r.plan.blocked, []);
  assert.deepEqual(r.plan.branches, ['release/v2#1', 'develop']);
  assert.ok(r.plan.reports.some((line) => line.includes('Classic branch protection is on `release/v2#1`')), r.plan.reports.join('\n'));
  assert.ok(!r.plan.reports.some((line) => /does not exist/.test(line)), r.plan.reports.join('\n'));
  for (const path of ['branches/release%2Fv2%231/protection', 'branches/release%2Fv2%231', 'rules/branches/release%2Fv2%231']) {
    assert.ok(r.requests.some((x) => x.path === `${BASE}/${path}`), path);
  }
});

test('a skill ruleset that also has another rule is reported in every run and gets no update, so its rules never spread', () => {
  const del = settled();
  del.rulesets[1].conditions.ref_name.include = ['refs/heads/main'];
  del.rulesets[1].rules = [{ type: 'deletion' }, { type: 'required_linear_history' }];
  const pr = settled();
  pr.rulesets[0].conditions.ref_name.include = ['refs/heads/main'];
  pr.rulesets[0].rules = [prRule, { type: 'required_linear_history' }];
  for (const [s, id] of [[del, 'ruleset.deletion@2'], [pr, 'ruleset.pull-requests@1']]) {
    const before = structuredClone(s.rulesets);
    const p = plan(s).plan;
    assert.deepEqual(p.steps.filter((x) => x.group === 'group 2'), [], id);
    assert.ok(p.reports.some((line) => line.includes(`(id ${id.split('@')[1]}) also has rules dev-github does not own (required_linear_history)`)), p.reports.join('\n'));
    const r = approve(s, [], [id]);
    assert.equal(r.code, 2, id);
    assert.deepEqual(r.writes, [], id);
    assert.deepEqual(s.rulesets, before, id);
  }
});

test('an empty plan with a blocked group says only the readable groups would not change', () => {
  const r = run(settled(), ALL, { failRead: { [`${BASE}/rulesets`]: 403 } });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /group 2: GET \S+ answered 403/);
  assert.match(r.text, /Nothing would change in the groups that could be read; the blocked groups above were not checked\./);
  assert.doesNotMatch(r.text, /\nNothing would change\.$/);
});

test('--agents takes none alone, or a list of supported agents, and anything else exits 2 before any request', () => {
  for (const agents of ['none,claude', 'claude,', ',', '', 'none,none', 'claude,gemini', 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'claude,constructor']) {
    const r = run(base(), ['--agents', agents]);
    assert.equal(r.code, 2, JSON.stringify(agents));
    assert.deepEqual(r.requests, [], JSON.stringify(agents));
    assert.match(r.text, /--agents takes none, or claude, codex or claude,codex/);
  }
  // Checked before the checkout's repository is looked up.
  let lookups = 0;
  for (const agents of ['none,claude', 'constructor']) {
    const gh = fakeGitHub(base());
    const repoOf = () => { lookups += 1; return `https://github.com/${REPO}`; };
    assert.equal(main(['--agents', agents, '--json'], { api: gh.api, out: () => {}, err: () => {}, repoOf }), 2, agents);
    assert.deepEqual(gh.requests, [], agents);
  }
  assert.equal(lookups, 0);
  for (const [agents, want] of [['none', []], ['NONE', []], ['claude,claude', ['claude']], ['codex, claude', ['codex', 'claude']]]) {
    assert.deepEqual(plan(base(), ['--agents', agents]).plan.agents, want, agents);
  }
});

test('AC-4 case 7: a repeated --branches or --agents exits 2 before the checkout lookup or any request, in plan and apply runs', () => {
  const repeats = [['--branches=a*b', '--branches=main'], ['--branches=main', '--branches=develop'], ['--agents=constructor', '--agents=codex'],
    ['--agents', 'claude', '--agents', 'codex'], ['--branches', 'main', '--agents', 'claude', '--agents', 'claude']];
  let lookups = 0;
  for (const args of repeats) {
    const r = run(base(), args);
    assert.equal(r.code, 2, args.join(' '));
    assert.deepEqual(r.requests, [], args.join(' '));
    assert.match(r.text, /^--(branches|agents) is given more than once; give one comma-separated list$/m, args.join(' '));
    const gh = fakeGitHub(base());
    const repoOf = () => { lookups += 1; return `https://github.com/${REPO}`; };
    assert.equal(main([...args, '--json'], { api: gh.api, out: () => {}, err: () => {}, repoOf }), 2, args.join(' '));
    assert.deepEqual(gh.requests, [], args.join(' '));
  }
  assert.equal(lookups, 0);
  const { file } = savePlan(base());
  const q = run(base(), ['--plan', file, '--apply', 'repo.has_wiki', '--branches', 'main', '--branches', 'develop']);
  assert.equal(q.code, 2, q.text);
  assert.deepEqual(q.requests, []);
  assert.match(q.text, /--branches is given more than once/);
});

test('AC-12 case 2: any option given more than once exits 2 before the checkout lookup or any request, so no named id or value is dropped', () => {
  const { file, plan: approved } = savePlan(base());
  assert.ok(!ids(approved).includes('label.ready') && ids(approved).includes('repo.has_wiki'));
  // run() names --repo once itself.
  for (const [args, name, hint] of [
    [['--plan', file, '--apply', 'label.ready', '--apply', 'repo.has_wiki'], 'apply', 'give one comma-separated list'],
    [['--plan', file, '--apply', 'repo.has_wiki', '--apply', 'label.ready'], 'apply', 'give one comma-separated list'],
    [['--plan', file, '--plan', file, '--apply', 'repo.has_wiki'], 'plan', 'give it once'],
    [['--repo', REPO, '--plan', file, '--apply', 'repo.has_wiki'], 'repo', 'give it once'],
    [['--plan', file, '--apply', 'repo.has_wiki', '--json', '--json'], 'json', 'give it once'],
    [['--repo', 'example-org/other-repo', '--json'], 'repo', 'give it once'],
    [['--labels', 'yes', '--labels', 'no'], 'labels', 'give it once'],
    [['--labels=no', '--json', '--json'], 'json', 'give it once'],
  ]) {
    const r = run(base(), args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.text}`);
    assert.deepEqual(r.requests, [], args.join(' '));
    assert.match(r.text, new RegExp(`^--${name} is given more than once; ${hint}$`, 'm'), args.join(' '));
  }
  // A plan run checks it before the checkout's repository is looked up.
  let lookups = 0;
  for (const args of [['--labels', 'yes', '--labels', 'no'], ['--json', '--json']]) {
    const gh = fakeGitHub(base());
    const repoOf = () => { lookups += 1; return `https://github.com/${REPO}`; };
    assert.equal(main(args, { api: gh.api, out: () => {}, err: () => {}, repoOf }), 2, args.join(' '));
    assert.deepEqual(gh.requests, [], args.join(' '));
  }
  assert.equal(lookups, 0);
  // The same ids in one list are checked together, and an id given once is applied.
  const one = run(base(), ['--plan', file, '--apply', 'label.ready,repo.has_wiki']);
  assert.equal(one.code, 2, one.text);
  assert.deepEqual(one.requests, []);
  assert.match(one.text, /Not in the approved plan: label\.ready\./);
  const s = base();
  assert.equal(run(s, ['--plan', file, '--apply', 'repo.has_wiki']).code, 0);
  assert.equal(s.repo.has_wiki, true);
});

test('a refused read of develop for the default branch list blocks group 2 only; auto-delete waits for it, and the other groups apply', () => {
  const failRead = { [`${BASE}/branches/develop`]: 403 };
  const r = run(base(), [...ALL, '--json'], { failRead });
  assert.equal(r.code, 0, r.text);
  const p = JSON.parse(r.text);
  assert.deepEqual(p.blocked.map((b) => b.group), ['group 2']);
  assert.match(p.blocked[0].message, /branches\/develop answered 403: fake refusal 403/);
  assert.deepEqual([...new Set(p.steps.map((s) => s.group))], ['group 1', 'group 3', 'labels']);
  assert.ok(!ids(p).includes('repo.delete_branch_on_merge'));
  assert.ok(p.reports.some((line) => line.startsWith('`repo.delete_branch_on_merge` is not planned while group 2 is blocked')), p.reports.join('\n'));
  assert.equal(p.branches, null);
  assert.match(run(base(), ALL, { failRead }).text, /Branches kept from deletion: unknown while group 2 is blocked;/);
  const file = join(TMP, 'develop-refused.json');
  writeFileSync(file, r.text);
  const s = base();
  const q = run(s, ['--plan', file, '--apply', 'repo.has_wiki,var.CLAUDE_ACTION_ENABLED,label.ready'], { failRead });
  assert.equal(q.code, 0, q.text);
  assert.equal(q.writes.length, 3);
  // A refused rulesets read (AC-4 case 6) also leaves auto-delete unplanned.
  const t = JSON.parse(run(base(), [...ALL, '--json'], { failRead: { [`${BASE}/rulesets`]: 403 } }).text);
  assert.ok(!ids(t).includes('repo.delete_branch_on_merge'));
  assert.deepEqual(t.branches, ['main', 'develop']);
});
