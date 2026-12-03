import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ACTION_PATTERNS, ASK_ACTIONS, LABELS, RULESETS, covers, main, parseGhOutput, writable } from './github-setup.mjs';

const REPO = 'example-org/example-repo';
const BASE = `/repos/${REPO}`;
const SKILL_DIR = fileURLToPath(new URL('..', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const ALL = ['--preset', 'lovable', '--agents', 'claude,codex', '--labels', 'yes'];
const SECRET_PATH = /\/actions\/(organization-)?secrets/;

// A public repository that needs a change in every group for preset lovable, both agents and labels.
function base() {
  return {
    repo: {
      full_name: REPO, owner: { login: 'example-org', type: 'Organization' }, private: false, default_branch: 'main', permissions: { admin: true },
      has_discussions: false, has_wiki: false, allow_squash_merge: true, allow_merge_commit: true,
      allow_rebase_merge: true, delete_branch_on_merge: false, allow_update_branch: false,
    },
    branches: ['main', 'develop', 'lovable'],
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

// The same repository already in the target state of preset lovable with both agents and labels.
function settled() {
  const s = base();
  Object.assign(s.repo, { has_discussions: true, has_wiki: true, allow_rebase_merge: false, delete_branch_on_merge: true, allow_update_branch: true });
  s.rulesets = [
    ownRuleset(1, RULESETS['pull-requests'], ['refs/heads/main', 'refs/heads/develop'], [prRule]),
    ownRuleset(2, RULESETS.deletion, ['refs/heads/main', 'refs/heads/lovable', 'refs/heads/develop'], [{ type: 'deletion' }]),
  ];
  s.selected = { github_owned_allowed: true, verified_allowed: false, patterns_allowed: [...ACTION_PATTERNS] };
  s.workflow.can_approve_pull_request_reviews = true;
  s.variables = { CLAUDE_ACTION_ENABLED: 'true', CODEX_ACTION_ENABLED: 'yes' };
  s.labels = LABELS.map((label) => ({ ...label }));
  return s;
}

// The fake GitHub: answers the helper's `gh api` calls from the in-memory repository and records each request.
function fakeGitHub(s, { failWrite = {}, failRead = {}, onGet } = {}) {
  const requests = [];
  let writes = 0;
  const json = (status, data) => ({ status, data });
  const notFound = (message = 'Not Found') => json(404, { message });
  const page = (items, q) => (Number(q.get('page') ?? 1) > 1 ? [] : items);

  function read(p, q) {
    let m;
    if (p === BASE) return json(200, structuredClone(s.repo));
    if (p === `${BASE}/rulesets`) {
      return json(200, page(s.rulesets.map(({ id, name, source_type, source, target, enforcement }) =>
        ({ id, name, source_type, source, target, enforcement })), q));
    }
    if ((m = p.match(/\/rulesets\/(\d+)$/))) {
      const found = s.rulesets.find((r) => r.id === Number(m[1]));
      return found ? json(200, structuredClone(found)) : notFound();
    }
    if ((m = p.match(/\/rules\/branches\/([^/]+)$/))) return json(200, s.branchRules[m[1]] ?? []);
    if ((m = p.match(/\/branches\/([^/]+)\/protection$/))) {
      const b = decodeURIComponent(m[1]);
      return s.protection[b] ? json(200, s.protection[b]) : notFound('Branch not protected');
    }
    if ((m = p.match(/\/branches\/([^/]+)$/))) {
      const b = decodeURIComponent(m[1]);
      return s.branches.includes(b) ? json(200, { name: b }) : notFound('Branch not found');
    }
    if (p === `${BASE}/actions/permissions`) return json(200, { ...s.actions });
    if (p === `${BASE}/actions/permissions/selected-actions`) {
      return s.actions.allowed_actions === 'selected' ? json(200, structuredClone(s.selected)) : json(409, { message: 'Conflict' });
    }
    if (p === `${BASE}/actions/permissions/workflow`) return json(200, { ...s.workflow });
    if ((m = p.match(/\/actions\/variables\/([^/]+)$/))) {
      return m[1] in s.variables ? json(200, { name: m[1], value: s.variables[m[1]] }) : notFound();
    }
    if (p === `${BASE}/actions/secrets`) return json(200, { total_count: s.secrets.length, secrets: page(s.secrets.map((name) => ({ name })), q) });
    if (p === `${BASE}/actions/organization-secrets`) {
      return json(200, { total_count: s.orgSecrets.length, secrets: page(s.orgSecrets.map((name) => ({ name })), q) });
    }
    if (q.get('ref') !== s.repo.default_branch && p.startsWith(`${BASE}/contents/`)) return notFound();
    if (p === `${BASE}/contents/.github/workflows`) {
      const names = Object.keys(s.workflows);
      return names.length ? json(200, names.map((name) => ({ name, path: `.github/workflows/${name}`, type: 'file' }))) : notFound();
    }
    if ((m = p.match(/\/contents\/\.github\/workflows\/([^/]+)$/))) {
      const text = s.workflows[decodeURIComponent(m[1])];
      return text === undefined ? notFound() : json(200, { content: Buffer.from(text).toString('base64'), encoding: 'base64' });
    }
    if (p === `${BASE}/labels`) return json(200, page(s.labels.map((label) => ({ ...label })), q));
    return json(500, { message: `fake GitHub has no GET ${p}` });
  }

  function write(method, p, body) {
    let m;
    if (method === 'PATCH' && p === BASE) { Object.assign(s.repo, body); return json(200, structuredClone(s.repo)); }
    if (method === 'POST' && p === `${BASE}/rulesets`) {
      const created = { ...structuredClone(body), id: 100 + s.rulesets.length, source_type: 'Repository', source: REPO };
      s.rulesets.push(created);
      return json(201, created);
    }
    if (method === 'PUT' && (m = p.match(/\/rulesets\/(\d+)$/))) {
      const i = s.rulesets.findIndex((r) => r.id === Number(m[1]));
      if (i < 0) return notFound();
      s.rulesets[i] = { ...s.rulesets[i], ...structuredClone(body) };
      return json(200, s.rulesets[i]);
    }
    if (method === 'PUT' && p === `${BASE}/actions/permissions`) { Object.assign(s.actions, body); return json(204, null); }
    if (method === 'PUT' && p === `${BASE}/actions/permissions/selected-actions`) {
      if (s.actions.allowed_actions !== 'selected') return json(409, { message: 'Conflict' });
      s.selected = structuredClone(body);
      return json(204, null);
    }
    if (method === 'PUT' && p === `${BASE}/actions/permissions/workflow`) { Object.assign(s.workflow, body); return json(204, null); }
    if (method === 'POST' && p === `${BASE}/actions/variables`) {
      if (body.name in s.variables) return json(409, { message: 'Already exists' });
      s.variables[body.name] = body.value;
      return json(201, {});
    }
    if (method === 'PATCH' && (m = p.match(/\/actions\/variables\/([^/]+)$/))) {
      if (!(m[1] in s.variables)) return notFound();
      s.variables[m[1]] = body.value;
      return json(204, null);
    }
    if (method === 'POST' && p === `${BASE}/labels`) {
      if (s.labels.some((label) => label.name.toLowerCase() === body.name.toLowerCase())) return json(422, { message: 'Validation Failed' });
      s.labels.push({ ...body });
      return json(201, body);
    }
    return json(500, { message: `fake GitHub has no ${method} ${p}` });
  }

  function api(method, path, body) {
    requests.push({ method, path, body });
    const [p, query = ''] = path.split('?');
    if (method === 'GET') {
      onGet?.(p, s);
      if (failRead[p]) return json(failRead[p], { message: `fake refusal ${failRead[p]}` });
      return read(p, new URLSearchParams(query));
    }
    writes += 1;
    if (failWrite[writes]) return json(failWrite[writes], { message: `fake refusal ${failWrite[writes]}` });
    return write(method, p, body);
  }
  return { api, requests };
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

const ids = (p) => p.steps.map((step) => step.id);
const step = (p, id) => p.steps.find((s) => s.id === id);
const stepWrites = (p) => p.steps.flatMap((s) => s.writes);

test('parseGhOutput reads the status line and the JSON body of gh api --include', () => {
  assert.deepEqual(parseGhOutput('HTTP/2.0 404 Not Found\r\nContent-Type: application/json\r\n\r\n{"message":"Not Found"}'),
    { status: 404, data: { message: 'Not Found' } });
  assert.deepEqual(parseGhOutput('HTTP/2.0 204 No Content\r\nX: y\r\n\r\n'), { status: 204, data: null });
  assert.equal(parseGhOutput('not http').status, 0);
});

test('AC-2 case 1: a plan run prints a numbered plan with group, current and proposed values, exits 0 and sends only GET', () => {
  const human = run(base(), ALL);
  assert.equal(human.code, 0, human.text);
  assert.deepEqual(human.writes, []);
  const { plan: p } = plan(base(), ALL);
  assert.deepEqual(ids(p), [
    'repo.has_discussions', 'repo.has_wiki', 'repo.allow_rebase_merge', 'repo.allow_update_branch',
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

test('AC-2 case 2: the apply option without a named step exits nonzero and sends only GET', () => {
  for (const args of [['--apply', ''], ['--apply'], ['--apply', ' , ']]) {
    const r = run(base(), [...ALL, ...args]);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.deepEqual(r.writes, []);
  }
});

test('AC-2 case 3: applying two named steps sends exactly those two writes, in plan order', () => {
  const r = run(base(), [...ALL, '--apply', 'label.ready,repo.has_wiki']);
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
  assert.match(human.text, /Nothing would change/);
});

test('AC-2 case 5: after every step is applied, a new plan with the same answers is empty', () => {
  const s = base();
  const all = ids(plan(s, ALL).plan);
  const r = run(s, [...ALL, '--apply', all.join(',')]);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.writes.length >= all.length);
  assert.deepEqual(plan(s, ALL).plan.steps, []);
});

test('AC-3 case 1: each off feature gets one step, and applying one sends one PATCH with that one field', () => {
  const { plan: p } = plan(base());
  for (const field of ['has_discussions', 'has_wiki', 'delete_branch_on_merge', 'allow_update_branch']) {
    const s = step(p, `repo.${field}`);
    assert.equal(s.proposed, 'true', field);
    assert.deepEqual(s.writes, [{ method: 'PATCH', path: BASE, body: { [field]: true } }]);
  }
  const r = run(base(), ['--apply', 'repo.delete_branch_on_merge']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.writes.map(({ method, path, body }) => [method, path, body]), [['PATCH', BASE, { delete_branch_on_merge: true }]]);
});

test('AC-3 case 2: a private repository gets no wiki step and the other three feature steps', () => {
  const s = base();
  s.repo.private = true;
  const got = ids(plan(s).plan).filter((id) => ['has_discussions', 'has_wiki', 'delete_branch_on_merge', 'allow_update_branch'].includes(id.slice(5)));
  assert.deepEqual(got, ['repo.has_discussions', 'repo.delete_branch_on_merge', 'repo.allow_update_branch']);
});

test('AC-3 case 3: merge methods follow the preset', () => {
  const merge = (s, preset) => plan(s, ['--preset', preset]).plan.steps
    .filter((x) => /^repo\.allow_(squash|merge_commit|rebase)/.test(x.id)).map((x) => [x.id, x.proposed]);
  assert.deepEqual(merge(base(), 'default'), [['repo.allow_merge_commit', 'false'], ['repo.allow_rebase_merge', 'false']]);
  assert.deepEqual(merge(base(), 'lovable'), [['repo.allow_rebase_merge', 'false']]);
  for (const preset of ['default', 'lovable']) {
    const s = base();
    s.repo.allow_squash_merge = false;
    assert.deepEqual(merge(s, preset)[0], ['repo.allow_squash_merge', 'true'], preset);
  }
});

const includes = (body) => [...body.conditions.ref_name.include].sort();

test('AC-4 case 1: preset default creates one pull-request ruleset on the default branch', () => {
  const p = plan(base()).plan;
  const rulesetSteps = p.steps.filter((s) => s.group === 'group 2');
  assert.deepEqual(rulesetSteps.map((s) => s.id), ['ruleset.pull-requests']);
  const [w] = rulesetSteps[0].writes;
  assert.equal(w.method, 'POST');
  assert.equal(w.path, `${BASE}/rulesets`);
  assert.equal(w.body.name, RULESETS['pull-requests']);
  assert.deepEqual(includes(w.body), ['~DEFAULT_BRANCH']);
  assert.equal(w.body.enforcement, 'active');
  assert.deepEqual(w.body.bypass_actors, []);
  assert.equal(w.body.rules.length, 1);
  assert.equal(w.body.rules[0].type, 'pull_request');
  assert.equal(w.body.rules[0].parameters.required_approving_review_count, 0);
});

test('AC-4 case 2: preset lovable creates the pull-request ruleset on develop and main and the deletion ruleset', () => {
  const p = plan(base(), ['--preset', 'lovable']).plan;
  const rulesetSteps = p.steps.filter((s) => s.group === 'group 2');
  assert.deepEqual(rulesetSteps.map((s) => s.id), ['ruleset.pull-requests', 'ruleset.deletion']);
  const [pr, del] = rulesetSteps.map((s) => s.writes[0].body);
  assert.deepEqual(includes(pr), ['refs/heads/develop', 'refs/heads/main']);
  assert.deepEqual(pr.rules.map((r) => r.type), ['pull_request']);
  assert.equal(del.name, RULESETS.deletion);
  assert.deepEqual(includes(del), ['refs/heads/develop', 'refs/heads/lovable', 'refs/heads/main']);
  assert.deepEqual(del.rules, [{ type: 'deletion' }]);
  for (const body of stepWrites(p).map((w) => w.body).filter((b) => b?.rules)) {
    if (body.rules.some((r) => r.type === 'pull_request')) assert.ok(!includes(body).includes('refs/heads/lovable'));
  }
});

test('AC-4 case 3: a pull_request rule or classic review protection on lovable is reported as a conflict and not changed', () => {
  const s = base();
  s.rulesets = [{ ...ownRuleset(7, 'Protect everything', ['~ALL'], [prRule]) }];
  s.branchRules.lovable = [{ type: 'pull_request', ruleset_source_type: 'Repository', ruleset_source: REPO, ruleset_id: 7, parameters: prRule.parameters }];
  const p = plan(s, ['--preset', 'lovable']).plan;
  assert.ok(p.reports.some((line) => /conflict/i.test(line) && line.includes('Protect everything')), p.reports.join('\n'));
  assert.ok(!stepWrites(p).some((w) => w.path.endsWith('/rulesets/7')));

  const c = base();
  c.protection.lovable = { required_pull_request_reviews: { required_approving_review_count: 1 } };
  const q = plan(c, ['--preset', 'lovable']).plan;
  assert.ok(q.reports.some((line) => /conflict/i.test(line) && /classic branch protection/.test(line)), q.reports.join('\n'));
  assert.ok(!stepWrites(q).some((w) => w.path.includes('/protection')));
});

test('AC-4 case 4: an existing skill ruleset with the target gets no step, and one with another include list is updated by id', () => {
  const s = settled();
  assert.deepEqual(plan(s, ['--preset', 'lovable']).plan.steps.filter((x) => x.group === 'group 2'), []);

  const t = settled();
  t.rulesets[0].conditions.ref_name.include = ['refs/heads/main'];
  t.rulesets.push(ownRuleset(9, 'Someone else', ['refs/heads/main'], [{ type: 'deletion' }]));
  const p = plan(t, ['--preset', 'lovable']).plan;
  const rulesetSteps = p.steps.filter((x) => x.group === 'group 2');
  assert.deepEqual(rulesetSteps.map((x) => [x.id, x.writes.map((w) => `${w.method} ${w.path}`)]),
    [['ruleset.pull-requests@1', [`PUT ${BASE}/rulesets/1`]]]);
  const r = run(t, ['--preset', 'lovable', '--apply', 'ruleset.pull-requests@1']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/rulesets/1`]);
  assert.deepEqual(includes(t.rulesets[0]), ['refs/heads/develop', 'refs/heads/main']);
});

test('AC-4 case 5: missing develop and lovable branches are reported, and no step creates a branch or changes the default branch', () => {
  const s = base();
  s.branches = ['main'];
  const p = plan(s, ['--preset', 'lovable']).plan;
  for (const branch of ['develop', 'lovable']) assert.ok(p.reports.some((line) => line.includes(`\`${branch}\``) && /does not exist/.test(line)), branch);
  for (const w of stepWrites(p)) {
    assert.ok(!/\/(branches|git\/refs)/.test(w.path), w.path);
    assert.ok(!('default_branch' in (w.body ?? {})), w.path);
  }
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

test('AC-5 case 1: a chosen agent gets its switch variable step, and a missing secret is a manual step only', () => {
  const p = plan(base(), ['--agents', 'claude']).plan;
  const v = step(p, 'var.CLAUDE_ACTION_ENABLED');
  assert.deepEqual(v.writes, [{ method: 'POST', path: `${BASE}/actions/variables`, body: { name: 'CLAUDE_ACTION_ENABLED', value: 'true' } }]);
  assert.ok(p.manual.some((line) => line.includes('CLAUDE_CODE_OAUTH_TOKEN') && line.includes(`https://github.com/${REPO}/settings/secrets/actions/new`)), p.manual.join('\n'));
  assert.ok(!stepWrites(p).some((w) => SECRET_PATH.test(w.path)));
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
  // The write leaves default_workflow_permissions out, so either starting value, or one changed after the re-read, survives.
  for (const start of ['read', 'write']) {
    const t = base();
    t.workflow.default_workflow_permissions = start;
    const r = run(t, ['--agents', 'claude', '--apply', 'actions.workflow']);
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
    const r = run(base(), ['--labels', 'yes', '--apply', 'repo.has_discussions,repo.has_wiki,label.ready'], { failWrite: { 2: status } });
    assert.notEqual(r.code, 0, String(status));
    assert.deepEqual(r.writes.map((w) => w.body), [{ has_discussions: true }, { has_wiki: true }]);
    assert.ok(r.text.includes(`PATCH ${BASE} answered ${status}: fake refusal ${status}`), r.text);
  }
});

test('AC-8 case 1: a refused re-read before a write stops the run without writing', () => {
  const failRead = {};
  let reads = 0;
  const onGet = (p) => { if (p === BASE && ++reads === 2) failRead[BASE] = 403; };
  const r = run(base(), ['--apply', 'repo.has_discussions,repo.has_wiki'], { failRead, onGet });
  assert.notEqual(r.code, 0);
  assert.deepEqual(r.writes, []);
  assert.ok(r.text.includes(`GET ${BASE} answered 403: fake refusal 403`), r.text);
});

test('AC-8 case 2: without admin access the plan says so and apply exits nonzero before any write', () => {
  const s = base();
  s.repo.permissions.admin = false;
  assert.ok(plan(s).plan.reports.some((line) => /needs admin access/.test(line)));
  const r = run(s, ['--apply', 'repo.has_discussions']);
  assert.notEqual(r.code, 0);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /needs admin access/);
});

test('AC-8 case 3: a setting that reached its target between plan and apply is re-read and not written', () => {
  let reads = 0;
  const onGet = (p, s) => { if (p === BASE && ++reads === 2) s.repo.has_discussions = true; };
  const r = run(base(), ['--apply', 'repo.has_discussions'], { onGet });
  assert.equal(r.code, 0, r.text);
  assert.ok(reads >= 2);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /repo\.has_discussions.*already set/s);
});

test('AC-8 case 4: the skill files never set a secret, and the helper refuses every write outside its closed list', () => {
  const files = readdirSync(SKILL_DIR, { recursive: true }).filter((f) => /\.(md|mjs)$/.test(f));
  assert.ok(files.length >= 3);
  for (const f of files) {
    const text = readFileSync(join(SKILL_DIR, f), 'utf8');
    assert.ok(!/gh\s+secret\s+set/.test(text), f);
    if (f.endsWith('.test.mjs')) continue; // the closed-list checks below name secrets paths on purpose
    for (const line of text.split('\n')) {
      if (SECRET_PATH.test(line)) assert.ok(!/\b(PUT|POST|PATCH|DELETE)\b/.test(line), `${f}: ${line}`);
    }
  }
  for (const [method, path] of [
    ['PUT', `${BASE}/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN`], ['PUT', `${BASE}/actions/organization-secrets/X`],
    ['DELETE', `${BASE}/labels/ready`], ['PATCH', `${BASE}/labels/ready`], ['DELETE', `${BASE}/rulesets/1`],
    ['PUT', `${BASE}/branches/main/protection`], ['POST', `${BASE}/git/refs`], ['POST', `${BASE}/actions/variables/OTHER`],
    ['PATCH', `${BASE}/actions/variables/OTHER`], ['GET', BASE],
  ]) assert.equal(writable(method, path, { name: 'OTHER' }), false, `${method} ${path}`);
  assert.equal(writable('PATCH', BASE, { has_wiki: true }), true);
  assert.equal(writable('PATCH', BASE, { default_branch: 'x' }), false);
  assert.equal(writable('POST', `${BASE}/actions/variables`, { name: 'CODEX_ACTION_ENABLED', value: 'true' }), true);
});

// Regression tests for the round 1 review of PR #132.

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
  assert.equal(step(plan(s, ['--agents', 'claude']).plan, 'var.CLAUDE_ACTION_ENABLED@update').current, 'set, not on (value not shown)');
});

test('an approved create that has become an update, or another operation, is shown and not written', () => {
  // Same apply run: a same-named ruleset appears on the re-read.
  let reads = 0;
  const onGet = (p, s) => { if (p === `${BASE}/rulesets` && ++reads === 2) s.rulesets.push(ownRuleset(5, RULESETS['pull-requests'], ['refs/heads/x'], [prRule])); };
  const r = run(base(), ['--apply', 'ruleset.pull-requests'], { onGet });
  assert.notEqual(r.code, 0);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /changed since the plan, now \d+\. \[group 2\] ruleset\.pull-requests@5: .* -> update ruleset 5/);
  // Between the shown plan and the apply command: the approved create or the approved variable create is no longer planned.
  const t = base();
  t.rulesets.push(ownRuleset(5, RULESETS['pull-requests'], ['refs/heads/x'], [prRule]));
  t.variables.CLAUDE_ACTION_ENABLED = 'false';
  for (const id of ['ruleset.pull-requests', 'var.CLAUDE_ACTION_ENABLED', 'ruleset.pull-requests@6']) {
    const q = run(t, ['--agents', 'claude', '--apply', id]);
    assert.equal(q.code, 2, id);
    assert.deepEqual(q.writes, [], id);
    assert.match(q.text, /Not in the current plan/);
  }
});

test('a step approved from the shown plan that reached its target before apply is already set, and the run goes on', () => {
  const s = base();
  s.repo.has_discussions = true;
  s.labels = [{ name: 'READY', color: '000000', description: '' }];
  const r = run(s, ['--labels', 'yes', '--apply', 'repo.has_discussions,repo.has_wiki,label.ready']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.writes.map((w) => w.body), [{ has_wiki: true }]);
  assert.match(r.text, /repo\.has_discussions: already set; no write/);
  assert.match(r.text, /label\.ready: already set; no write/);
  assert.equal(s.repo.has_wiki, true);
  // A step the plan cannot verify, such as the wiki of a private repository, is still refused.
  const t = base();
  t.repo.private = true;
  assert.equal(run(t, ['--apply', 'repo.has_wiki,repo.has_discussions']).writes.length, 0);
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
  const failRead = {};
  const onGet = (p) => { if (p === `${BASE}/actions/permissions` && !failRead.armed) failRead.armed = failRead[`${BASE}/actions/secrets`] = 403; };
  const r = run(base(), ['--agents', 'claude', '--apply', 'var.CLAUDE_ACTION_ENABLED'], { failRead, onGet });
  assert.notEqual(r.code, 0);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /refused while re-reading: GET \S+\/actions\/secrets\S* answered 403/);
});

test('losing admin access before a write stops the run without writing', () => {
  let reads = 0;
  const onGet = (p, s) => { if (p === BASE && ++reads === 2) s.repo.permissions.admin = false; };
  const r = run(base(), ['--labels', 'yes', '--apply', 'label.ready'], { onGet });
  assert.notEqual(r.code, 0);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /needs admin access/);
});

test('in the lovable preset the deletion ruleset comes before auto-delete, and auto-delete alone says what it deletes', () => {
  const s = base();
  const r = run(s, ['--preset', 'lovable', '--apply', 'repo.delete_branch_on_merge,ruleset.deletion'], { failWrite: { 1: 403 } });
  assert.notEqual(r.code, 0);
  assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`POST ${BASE}/rulesets`]);
  assert.equal(s.repo.delete_branch_on_merge, false);
  assert.match(step(plan(base(), ['--preset', 'lovable']).plan, 'repo.delete_branch_on_merge').note, /deletes its head branch/);
  const t = settled();
  t.repo.delete_branch_on_merge = false;
  assert.equal(step(plan(t, ['--preset', 'lovable']).plan, 'repo.delete_branch_on_merge').note, undefined);
});

test('a ruleset update keeps the conditions and pull_request parameters dev-github does not own, and shows exclusions', () => {
  const t = settled();
  const kept = { dismiss_stale_reviews_on_push: true, require_code_owner_review: true, require_last_push_approval: true, required_review_thread_resolution: true };
  t.rulesets[0].rules = [{ type: 'pull_request', parameters: { ...prRule.parameters, ...kept, required_approving_review_count: 2 } }];
  t.rulesets[0].conditions.ref_name = { include: ['refs/heads/main'], exclude: ['refs/heads/main-old'] };
  const shown = step(plan(structuredClone(t), ['--preset', 'lovable']).plan, 'ruleset.pull-requests@1');
  const r = run(t, ['--preset', 'lovable', '--apply', 'ruleset.pull-requests@1']);
  assert.equal(r.code, 0, r.text);
  const pr = t.rulesets[0].rules.find((x) => x.type === 'pull_request');
  assert.deepEqual(pr.parameters, { ...prRule.parameters, ...kept, required_approving_review_count: 0 });
  assert.deepEqual(t.rulesets[0].rules.map((x) => x.type), ['pull_request']);
  assert.deepEqual(t.rulesets[0].conditions.ref_name, { include: ['refs/heads/develop', 'refs/heads/main'], exclude: [] });
  assert.deepEqual(plan(t, ['--preset', 'lovable']).plan.steps.filter((x) => x.group === 'group 2'), []);
  assert.match(shown.current, /^branch active, .* except refs\/heads\/main-old,/);
});

test('only drifted bypass actors, or only drifted enforcement, of a skill ruleset get one update by id', () => {
  for (const change of [(r) => { r.bypass_actors = [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }]; }, (r) => { r.enforcement = 'evaluate'; }]) {
    const t = settled();
    change(t.rulesets[1]);
    const p = plan(t, ['--preset', 'lovable']).plan;
    assert.deepEqual(p.steps.filter((x) => x.group === 'group 2').map((x) => [x.id, x.writes.map((w) => `${w.method} ${w.path}`)]),
      [['ruleset.deletion@2', [`PUT ${BASE}/rulesets/2`]]]);
    assert.equal(run(t, ['--preset', 'lovable', '--apply', 'ruleset.deletion@2']).code, 0);
    assert.deepEqual([t.rulesets[1].enforcement, t.rulesets[1].bypass_actors], ['active', []]);
  }
});

test('re-enabling Actions keeps a saved selected-actions policy, and a refused second write says the first succeeded', () => {
  for (const actions of [{ enabled: false }, { enabled: true, allowed_actions: 'local_only' }]) {
    const s = base();
    s.actions = actions;
    s.selected = { github_owned_allowed: false, verified_allowed: true, patterns_allowed: ['example-org/*'] };
    const r = run(s, ['--agents', 'claude', '--apply', 'actions.permissions']);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(s.selected, { github_owned_allowed: true, verified_allowed: true, patterns_allowed: ['example-org/*', ...ACTION_PATTERNS] });
  }
  const t = base();
  t.actions = { enabled: true, allowed_actions: 'local_only' };
  const q = run(t, ['--agents', 'claude', '--apply', 'actions.permissions'], { failWrite: { 2: 403 } });
  assert.notEqual(q.code, 0);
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

test('a missing secret is a manual step with the repository, each secret and its own value source, and the form; no secret command', () => {
  const p = plan(base(), ['--agents', 'claude,codex']).plan;
  assert.equal(p.manual.length, 2, p.manual.join('\n'));
  for (const line of p.manual) {
    assert.ok(line.includes(` to ${REPO} `) && line.includes(`https://github.com/${REPO}/settings/secrets/actions/new`), line);
    assert.ok(!/gh\s+secret/.test(line), line);
  }
  assert.match(p.manual[0], /`CLAUDE_CODE_OAUTH_TOKEN` \(its value: the token `claude setup-token` prints\)/);
  assert.match(p.manual[1], /`CODEX_AUTH_JSON` \(its value: the whole `auth\.json` file that `codex login` writes\) or `OPENAI_API_KEY` \(its value: an OpenAI API key\)/);
});

test('with no agent chosen and a switch already on, the plan does not also say both stay off', () => {
  const s = base();
  s.variables.CODEX_ACTION_ENABLED = 'on';
  const p = plan(s).plan;
  assert.ok(!p.reports.some((line) => /both stay off/.test(line)), p.reports.join('\n'));
  assert.ok(p.reports.some((line) => /sets no switch variable/.test(line) && /0\.3\.0/.test(line)), p.reports.join('\n'));
});

test('classic protection on the preset branches is reported and never written', () => {
  const s = base();
  s.protection.main = { required_status_checks: { strict: true } };
  const p = plan(s).plan;
  assert.ok(p.reports.some((line) => /Classic branch protection is on `main`/.test(line)), p.reports.join('\n'));
  const t = base();
  t.protection.develop = { enforce_admins: { enabled: true } };
  const q = plan(t, ['--preset', 'lovable']).plan;
  assert.ok(q.reports.some((line) => /Classic branch protection is on `develop`/.test(line)), q.reports.join('\n'));
  assert.ok(!stepWrites(q).some((w) => w.path.includes('/protection')));
});

test('apply refuses a write outside the closed list before it reaches the transport', () => {
  const s = base();
  s.rulesets = [ownRuleset('1x', RULESETS['pull-requests'], ['refs/heads/main'], [prRule])];
  const gh = fakeGitHub(s);
  const api = (method, path, body) => (method === 'GET' && path === `${BASE}/rulesets/1x` ? { status: 200, data: structuredClone(s.rulesets[0]) } : gh.api(method, path, body));
  const lines = [];
  assert.throws(() => main(['--repo', REPO, '--apply', 'ruleset.pull-requests@1x'], { api, out: (l) => lines.push(l), err: (l) => lines.push(l) }),
    /outside the closed list: PUT \S+\/rulesets\/1x/);
  assert.deepEqual(gh.requests.filter((x) => x.method !== 'GET'), []);
});

test('one valid and one unknown step id exit nonzero with no write', () => {
  const r = run(base(), ['--apply', 'repo.has_wiki,repo.has_wikki']);
  assert.equal(r.code, 2);
  assert.deepEqual(r.writes, []);
  assert.match(r.text, /Not in the current plan: repo\.has_wikki/);
});

// Regression tests for the round 2 review of PR #132.

test('apply writes to the repository named on its command line, never to one the checkout points at by then', () => {
  let lookups = 0;
  const lookup = (url) => () => { lookups += 1; return url; };
  const shown = fakeGitHub(base());
  const lines = [];
  assert.equal(main(['--json'], { api: shown.api, out: (l) => lines.push(l), err: (l) => lines.push(l), repoOf: lookup(`https://github.com/${REPO}`) }), 0);
  assert.equal(JSON.parse(lines.join('\n')).repo, REPO);
  // Between the plan and the apply, the checkout's default remote has become a fork on the same host.
  const fork = fakeGitHub(base());
  const err = [];
  assert.equal(main(['--apply', 'repo.has_discussions'], { api: fork.api, out: (l) => err.push(l), err: (l) => err.push(l), repoOf: lookup('https://github.com/someone/example-repo') }), 2);
  assert.deepEqual(fork.requests, []);
  assert.match(err.join('\n'), /--apply needs --repo owner\/repo/);
  const s = base();
  const named = fakeGitHub(s);
  assert.equal(main(['--repo', REPO, '--apply', 'repo.has_discussions'], { api: named.api, out: () => {}, err: () => {}, repoOf: lookup('https://github.com/someone/example-repo') }), 0);
  assert.deepEqual(named.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`), [`PATCH ${BASE}`]);
  assert.equal(lookups, 1);
});

test('a step whose shown values or writes changed before its write stops for a new approval', () => {
  const cases = [
    // Shown adding no grant; a grant removed since would be restored under the same id.
    { id: 'actions.selected', args: ['--agents', 'claude'], path: `${BASE}/actions/permissions/selected-actions`, now: /add \[pnpm\/action-setup@\*\]/,
      setup: (s) => { s.selected = { github_owned_allowed: false, verified_allowed: false, patterns_allowed: [...ACTION_PATTERNS] }; },
      change: (s) => { s.selected.patterns_allowed = s.selected.patterns_allowed.filter((x) => !x.startsWith('pnpm/')); } },
    // Shown as an include-list fix; an exclusion added since would be dropped.
    { id: 'ruleset.pull-requests@1', args: ['--preset', 'lovable'], path: `${BASE}/rulesets/1`, now: /except refs\/heads\/main-old/,
      setup: (s) => { Object.assign(s, settled()); s.rulesets[0].conditions.ref_name.include = ['refs/heads/main']; },
      change: (s) => { s.rulesets[0].conditions.ref_name.exclude = ['refs/heads/main-old']; } },
    // Shown as enabling disabled Actions; local_only since.
    { id: 'actions.permissions', args: ['--agents', 'codex'], path: `${BASE}/actions/permissions`, now: /allowed_actions local_only ->/,
      setup: (s) => { s.actions = { enabled: false }; }, change: (s) => { s.actions = { enabled: true, allowed_actions: 'local_only' }; } },
  ];
  for (const c of cases) {
    const s = base();
    c.setup(s);
    let reads = 0;
    const r = run(s, [...c.args, '--apply', c.id], { onGet: (p, st) => { if (p === c.path && ++reads === 2) c.change(st); } });
    assert.equal(r.code, 1, `${c.id}: ${r.text}`);
    assert.deepEqual(r.writes, [], c.id);
    assert.match(r.text, new RegExp(`changed since the plan, now \\d+\\. \\[group \\d\\] ${c.id.replace('.', '\\.')}: `), c.id);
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
    let reads = 0;
    const r = run(s, ['--agents', 'claude', '--apply', id], { onGet: (p, st) => { if (p === `${BASE}/actions/permissions` && ++reads === 2) change(st); } });
    assert.equal(r.code, code, `${id}: ${r.text}`);
    assert.deepEqual(r.writes, [], id);
    assert.match(r.text, code ? /changed since the plan; plan again/ : /already set; no write/, id);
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
  const failRead = {};
  let reads = 0;
  const q = run(base(), ['--agents', 'codex', '--apply', 'var.CODEX_ACTION_ENABLED'], { failRead, onGet: (path) => { if (path === orgSecrets && ++reads === 2) failRead[orgSecrets] = 404; } });
  assert.equal(q.code, 1, q.text);
  assert.deepEqual(q.writes, []);
  assert.match(q.text, /refused while re-reading: GET \S+organization-secrets\S* answered 404/);
  const u = base();
  u.repo.owner.type = 'User';
  const personal = plan(u, ['--agents', 'codex']);
  assert.ok(!personal.requests.some((x) => x.path.includes('/organization-secrets')));
  assert.deepEqual(personal.plan.blocked, []);
  assert.ok(step(personal.plan, 'var.CODEX_ACTION_ENABLED'));
  assert.equal(personal.plan.manual.length, 1);
});

test('losing admin access after the first Actions write stops before the second, saying the first succeeded', () => {
  const s = base();
  s.actions = { enabled: true, allowed_actions: 'local_only' };
  const onGet = (p, st) => { if (p === BASE && st.actions.allowed_actions === 'selected') st.repo.permissions.admin = false; };
  const r = run(s, ['--agents', 'claude', '--apply', 'actions.permissions', '--json'], { onGet });
  assert.equal(r.code, 1, r.text);
  assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`]);
  assert.match(JSON.parse(r.text).results.at(-1).message, /no longer has; this step's first write already succeeded$/);
});

test('re-enabling Actions sends no second write when the saved policy already allows GitHub-owned actions and Ask', () => {
  for (const failWrite of [{}, { 2: 403 }]) {
    const s = base();
    s.actions = { enabled: false };
    s.selected = { github_owned_allowed: true, verified_allowed: true, patterns_allowed: ['example-org/*', ...ACTION_PATTERNS] };
    const saved = structuredClone(s.selected);
    const r = run(s, ['--agents', 'claude', '--apply', 'actions.permissions'], { failWrite });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`]);
    assert.deepEqual(s.selected, saved);
  }
});

test('a refused read between the two Actions writes is reported as that GET, after the first write, and nothing more is sent', () => {
  for (const path of [BASE, `${BASE}/actions/permissions/selected-actions`]) {
    const s = base();
    s.actions = { enabled: true, allowed_actions: 'local_only' };
    const failRead = {};
    const onGet = (p, st) => { if (st.actions.allowed_actions === 'selected') failRead[path] = 403; };
    const r = run(s, ['--agents', 'claude', '--apply', 'actions.permissions', '--json'], { failRead, onGet });
    assert.equal(r.code, 1, r.text);
    assert.deepEqual(r.writes.map((w) => `${w.method} ${w.path}`), [`PUT ${BASE}/actions/permissions`], path);
    const [result] = JSON.parse(r.text).results;
    assert.deepEqual([result.status, result.method, result.path, result.code], ['refused', 'GET', path, 403], path);
    assert.match(result.message, /GET \S+ answered 403: fake refusal 403; this step's first write already succeeded$/, path);
  }
});

test('in the lovable preset, auto-delete stops when the deletion protection verified at approval has gone before its write', () => {
  for (const change of [(r) => { r.enforcement = 'disabled'; }, (r) => { r.conditions.ref_name.include = ['refs/heads/main']; }]) {
    const t = settled();
    t.repo.delete_branch_on_merge = false;
    assert.equal(step(plan(structuredClone(t), ['--preset', 'lovable']).plan, 'repo.delete_branch_on_merge').note, undefined);
    let reads = 0;
    const r = run(t, ['--preset', 'lovable', '--apply', 'repo.delete_branch_on_merge'], { onGet: (p, s) => { if (p === `${BASE}/rulesets/2` && ++reads === 2) change(s.rulesets[1]); } });
    assert.equal(r.code, 1, r.text);
    assert.deepEqual(r.writes, []);
    assert.match(r.text, /changed since the plan, now \d+\. \[group 1\] repo\.delete_branch_on_merge: false -> true \(.*deletes its head branch/);
    assert.equal(t.repo.delete_branch_on_merge, false);
  }
  const t = settled();
  t.repo.delete_branch_on_merge = false;
  const r = run(t, ['--preset', 'lovable', '--apply', 'repo.delete_branch_on_merge']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.writes.map((w) => w.body), [{ delete_branch_on_merge: true }]);
});

test('a default branch with a slash or # is one encoded parameter of the classic protection read', () => {
  const s = base();
  s.repo.default_branch = 'release/v2#1';
  s.protection['release/v2#1'] = { required_status_checks: { strict: true } };
  const r = plan(s);
  assert.deepEqual(r.plan.blocked, []);
  assert.ok(r.plan.reports.some((line) => line.includes('Classic branch protection is on `release/v2#1`')), r.plan.reports.join('\n'));
  assert.ok(r.requests.some((x) => x.path === `${BASE}/branches/release%2Fv2%231/protection`));
});

test('a named id counts only when the plan issued or verified it exactly, suffix and ruleset id included', () => {
  for (const id of ['ruleset.pull-requests@udpate', 'ruleset.pull-requests@9', 'var.CLAUDE_ACTION_ENABLED@1']) {
    const t = settled();
    t.repo.has_wiki = false;
    const r = run(t, [...ALL, '--apply', `${id},repo.has_wiki`]);
    assert.equal(r.code, 2, id);
    assert.deepEqual(r.writes, [], id);
    assert.match(r.text, new RegExp(`Not in the current plan: ${id.replace('.', '\\.')}`), id);
  }
  const t = settled();
  t.repo.has_wiki = false;
  const r = run(t, [...ALL, '--apply', 'ruleset.pull-requests@1,var.CLAUDE_ACTION_ENABLED@update,repo.has_wiki']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.writes.map((w) => w.body), [{ has_wiki: true }]);
  assert.match(r.text, /ruleset\.pull-requests@1: already set; no write/);
});

test('a skill ruleset that also has another rule is reported and gets no update, so its rules never spread', () => {
  const del = settled();
  del.rulesets[1].conditions.ref_name.include = ['refs/heads/main'];
  del.rulesets[1].rules = [{ type: 'deletion' }, prRule];
  const pr = settled();
  pr.rulesets[0].conditions.ref_name.include = ['refs/heads/main'];
  pr.rulesets[0].rules = [prRule, { type: 'required_linear_history' }];
  for (const [s, id, other] of [[del, 'ruleset.deletion@2', 'pull_request'], [pr, 'ruleset.pull-requests@1', 'required_linear_history']]) {
    const before = structuredClone(s.rulesets);
    const p = plan(s, ['--preset', 'lovable']).plan;
    assert.deepEqual(p.steps.filter((x) => x.group === 'group 2'), [], id);
    assert.ok(p.reports.some((line) => line.includes(`(id ${id.split('@')[1]}) also has rules dev-github does not own (${other})`)), p.reports.join('\n'));
    const r = run(s, ['--preset', 'lovable', '--apply', id]);
    assert.equal(r.code, 2, id);
    assert.deepEqual(r.writes, [], id);
    assert.deepEqual(s.rulesets, before, id);
  }
});

test('in the default preset, review protection on a default branch named lovable is reported without the editor conflict', () => {
  const s = base();
  s.repo.default_branch = 'lovable';
  s.protection.lovable = { required_pull_request_reviews: { required_approving_review_count: 1 } };
  const p = plan(s).plan;
  assert.ok(p.reports.some((line) => line.includes('Classic branch protection is on `lovable`')), p.reports.join('\n'));
  assert.ok(!p.reports.some((line) => /conflict/i.test(line)), p.reports.join('\n'));
});
