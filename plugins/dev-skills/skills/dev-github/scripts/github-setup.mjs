#!/usr/bin/env node
// dev-github: plan a repository's GitHub setup from its current state, and apply only the named steps.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const RULESETS = { 'pull-requests': 'dev-github: pull requests', deletion: 'dev-github: no deletion' };
// The reusable Ask workflow and the third-party actions it uses (AC-6 case 6 checks this against ask-agent.yml).
export const ACTION_PATTERNS = ['amyteq/gitmunk/.github/workflows/ask-agent.yml@*', 'pnpm/action-setup@*', 'oven-sh/setup-bun@*'];
export const LABELS = [
  { name: 'feat', color: '5319e7', description: "A feat's tracking issue" },
  { name: 'story', color: '1d76db', description: "A story's issue, opened by /dev-refine-story" },
  { name: 'task', color: 'c5def5', description: 'A bounded piece of work' },
  { name: 'ready', color: '0e8a16', description: "Ready to implement under the repository's readiness rule" },
  { name: 'blocked', color: 'b60205', description: 'Blocked; not ready to implement' },
  { name: 'tracking', color: 'bfd4f2', description: 'A tracking issue that /dev-merge updates' },
];
const AGENTS = {
  claude: { variable: 'CLAUDE_ACTION_ENABLED', secrets: ['CLAUDE_CODE_OAUTH_TOKEN'], token: 'claude setup-token' },
  codex: { variable: 'CODEX_ACTION_ENABLED', secrets: ['CODEX_AUTH_JSON', 'OPENAI_API_KEY'], token: 'codex login' },
};
const ON = new Set(['true', '1', 'yes', 'on']);
const REPO_FIELDS = ['has_discussions', 'has_wiki', 'allow_squash_merge', 'allow_merge_commit', 'allow_rebase_merge', 'delete_branch_on_merge', 'allow_update_branch'];
const ASK_CALLER = 'amyteq/gitmunk/.github/workflows/ask-agent.yml@';
const SETUP_DOC = 'https://github.com/amyteq/gitmunk/blob/main/scripts/github-agent/README.md#set-up-a-repository';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// The closed list of writes: anything else is refused before it is sent.
const R = '/repos/[^/]+/[^/]+';
const WRITES = [
  ['PATCH', new RegExp(`^${R}$`), (b) => Object.keys(b).length === 1 && REPO_FIELDS.includes(Object.keys(b)[0])],
  ['POST', new RegExp(`^${R}/rulesets$`), (b) => Object.values(RULESETS).includes(b.name)],
  ['PUT', new RegExp(`^${R}/rulesets/\\d+$`), (b) => Object.values(RULESETS).includes(b.name)],
  ['PUT', new RegExp(`^${R}/actions/permissions(/selected-actions|/workflow)?$`), () => true],
  ['POST', new RegExp(`^${R}/actions/variables$`), (b) => b.name === 'CLAUDE_ACTION_ENABLED' || b.name === 'CODEX_ACTION_ENABLED'],
  ['PATCH', new RegExp(`^${R}/actions/variables/(CLAUDE|CODEX)_ACTION_ENABLED$`), () => true],
  ['POST', new RegExp(`^${R}/labels$`), (b) => LABELS.some((l) => l.name === b.name)],
];
export const writable = (method, path, body = {}) => WRITES.some(([m, re, ok]) => m === method && re.test(path) && ok(body));

// GitHub's action patterns: `*` matches any run of characters; letter case is ignored.
export function covers(pattern, ref) {
  const re = pattern.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${re}$`).test(ref.toLowerCase());
}

// Parses `gh api --include` output: the status line, headers, a blank line, then the body.
export function parseGhOutput(text) {
  const status = Number(text.match(/^HTTP\/\S+ (\d{3})/)?.[1] ?? 0);
  const body = text.split(/\r?\n\r?\n/).slice(1).join('\n\n').trim();
  let data = null;
  try { data = body ? JSON.parse(body) : null; } catch { data = { message: body }; }
  return { status, data };
}

function ghApi(method, path, body) {
  const args = ['api', '--hostname', 'github.com', '--include', '-X', method, path, ...(body ? ['--input', '-'] : [])];
  const r = spawnSync('gh', args, { input: body ? JSON.stringify(body) : undefined, encoding: 'utf8', maxBuffer: 64 << 20 });
  const res = parseGhOutput(r.stdout ?? '');
  if (!res.status) res.data = { message: (r.stderr || r.error?.message || 'gh api failed').trim() };
  return res;
}

const ok = (res) => res.status >= 200 && res.status < 300;
const refusal = (method, path, res) => `${method} ${path} answered ${res.status}: ${res.data?.message ?? 'no message'}`;

class ReadError extends Error {}

function get(api, path, missingOk = false) {
  const res = api('GET', path);
  if (ok(res)) return res.data;
  if (missingOk && res.status === 404) return null;
  throw new ReadError(refusal('GET', path, res));
}

function list(api, path, key, missingOk = false) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const data = get(api, `${path}?per_page=100&page=${page}`, missingOk);
    const batch = (key ? data?.[key] : data) ?? [];
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

const guard = (read) => {
  try { return read(); } catch (e) { if (e instanceof ReadError) return { blocked: e.message }; throw e; }
};
const contentsPath = (path) => path.split('/').map(encodeURIComponent).join('/');

function readRulesets(api, repo, preset) {
  const summaries = list(api, `/repos/${repo}/rulesets`);
  const own = {};
  for (const [key, name] of Object.entries(RULESETS)) {
    const found = summaries.find((r) => r.name === name && r.source_type === 'Repository');
    own[key] = found ? get(api, `/repos/${repo}/rulesets/${found.id}`) : null;
  }
  const others = summaries.filter((r) => !Object.values(own).some((o) => o?.id === r.id));
  let lovable = null;
  if (preset === 'lovable') {
    const missing = ['lovable', 'develop', 'main'].filter((b) => get(api, `/repos/${repo}/branches/${b}`, true) === null);
    lovable = { missing, rules: get(api, `/repos/${repo}/rules/branches/lovable`), protection: get(api, `/repos/${repo}/branches/lovable/protection`, true) };
  }
  return { own, others, lovable };
}

function readAsk(api, repo, agents, defaultBranch) {
  const variables = {};
  for (const { variable } of Object.values(AGENTS)) variables[variable] = get(api, `/repos/${repo}/actions/variables/${variable}`, true)?.value ?? null;
  if (!agents.length) return { variables };
  const secrets = guard(() => [
    ...list(api, `/repos/${repo}/actions/secrets`, 'secrets'),
    ...list(api, `/repos/${repo}/actions/organization-secrets`, 'secrets', true),
  ].map((s) => s.name));
  const callers = guard(() => {
    const ref = `?ref=${encodeURIComponent(defaultBranch)}`;
    const dir = get(api, `/repos/${repo}/contents/.github/workflows${ref}`, true) ?? [];
    const texts = dir.filter((f) => f.type === 'file' && /\.ya?ml$/i.test(f.name)).map((f) => {
      const file = get(api, `/repos/${repo}/contents/${contentsPath(f.path)}${ref}`);
      return Buffer.from(file.content ?? '', file.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    });
    return Object.fromEntries(agents.map((a) => [a, texts.some((t) => t.includes(ASK_CALLER) && t.includes(`agent: ${a}`))]));
  });
  return { variables, secrets, callers };
}

function readActions(api, repo) {
  const permissions = get(api, `/repos/${repo}/actions/permissions`);
  const selected = permissions.enabled && permissions.allowed_actions === 'selected'
    ? get(api, `/repos/${repo}/actions/permissions/selected-actions`) : null;
  return { permissions, selected, workflow: get(api, `/repos/${repo}/actions/permissions/workflow`) };
}

// Reads the repository and, when `area` is given, only that area (the re-read before a write).
export function readState(api, repo, answers, area) {
  const want = (a) => !area || area === a;
  const state = { repo: get(api, `/repos/${repo}`) };
  if (want('rulesets')) state.rulesets = guard(() => readRulesets(api, repo, answers.preset));
  if (want('ask')) state.ask = guard(() => readAsk(api, repo, answers.agents, state.repo.default_branch));
  if (want('actions') && answers.agents.length) state.actions = guard(() => readActions(api, repo));
  if (want('labels') && answers.labels) state.labels = guard(() => list(api, `/repos/${repo}/labels`).map((l) => l.name));
  return state;
}

function rulesetBody(key, include) {
  const rules = key === 'deletion' ? [{ type: 'deletion' }] : [{ type: 'pull_request', parameters: {
    required_approving_review_count: 0, dismiss_stale_reviews_on_push: false, require_code_owner_review: false,
    require_last_push_approval: false, required_review_thread_resolution: false,
  } }];
  return { name: RULESETS[key], target: 'branch', enforcement: 'active', bypass_actors: [], conditions: { ref_name: { include, exclude: [] } }, rules };
}

// What the skill owns in one of its rulesets; other parameters a user changed are left out of the comparison.
const rulesetShape = (r) => ({
  target: r.target, enforcement: r.enforcement, bypass: (r.bypass_actors ?? []).length,
  include: [...(r.conditions?.ref_name?.include ?? [])].sort(), exclude: [...(r.conditions?.ref_name?.exclude ?? [])].sort(),
  rules: (r.rules ?? []).map((x) => `${x.type}${x.type === 'pull_request' ? `:${x.parameters?.required_approving_review_count}` : ''}`).sort(),
});
const describeRuleset = (r) => {
  const s = rulesetShape(r);
  return `${s.enforcement}, ${s.bypass} bypass actors, on ${s.include.join(' ')}, rules ${s.rules.join(' ')}`;
};

// The decision function: from the repository's state and the answers to the numbered steps and reports.
export function plan(state, { preset, agents, labels }, repo) {
  const steps = [];
  const reports = [];
  const manual = [];
  const blocked = [];
  const add = (s) => steps.push(s);
  const r = state.repo;
  if (!r.permissions?.admin) reports.push(`Applying needs admin access to ${repo}; this account does not have it, so only the plan is available.`);

  const targets = [['has_discussions', true], ...(r.private ? [] : [['has_wiki', true]]), ['allow_squash_merge', true],
    ['allow_merge_commit', preset === 'lovable'], ['allow_rebase_merge', false], ['delete_branch_on_merge', true], ['allow_update_branch', true]];
  for (const [field, target] of targets) {
    if (r[field] === undefined) reports.push(`\`${field}\` is not visible to this account; no step for it.`);
    else if (r[field] !== target) {
      add({ id: `repo.${field}`, area: 'repo', group: 'group 1', current: String(r[field]), proposed: String(target),
        writes: [{ method: 'PATCH', path: `/repos/${repo}`, body: { [field]: target } }] });
    }
  }

  const g2 = state.rulesets;
  if (g2?.blocked) blocked.push({ group: 'group 2', message: g2.blocked });
  else if (g2) {
    const wanted = preset === 'lovable'
      ? [['pull-requests', ['refs/heads/develop', 'refs/heads/main']], ['deletion', ['refs/heads/lovable', 'refs/heads/develop', 'refs/heads/main']]]
      : [['pull-requests', ['~DEFAULT_BRANCH']]];
    for (const [key, include] of wanted) {
      const body = rulesetBody(key, include);
      const existing = g2.own[key];
      if (!existing) {
        add({ id: `ruleset.${key}`, area: 'rulesets', group: 'group 2', current: 'missing', proposed: `create "${body.name}": ${describeRuleset(body)}`,
          writes: [{ method: 'POST', path: `/repos/${repo}/rulesets`, body }] });
      } else if (JSON.stringify(rulesetShape(existing)) !== JSON.stringify(rulesetShape(body))) {
        add({ id: `ruleset.${key}`, area: 'rulesets', group: 'group 2', current: describeRuleset(existing), proposed: `update ruleset ${existing.id}: ${describeRuleset(body)}`,
          writes: [{ method: 'PUT', path: `/repos/${repo}/rulesets/${existing.id}`, body }] });
      }
    }
    for (const o of g2.others) reports.push(`Ruleset "${o.name}" (id ${o.id}, ${o.source_type} ${o.source}, ${o.enforcement}) is not dev-github's; left as is.`);
    if (g2.lovable) {
      for (const b of g2.lovable.missing) reports.push(`Branch \`${b}\` does not exist; dev-github creates no branch and does not change the default branch.`);
      const ownIds = Object.values(g2.own).filter(Boolean).map((o) => o.id);
      for (const rule of g2.lovable.rules.filter((x) => x.type === 'pull_request' && !ownIds.includes(x.ruleset_id))) {
        const name = g2.others.find((o) => o.id === rule.ruleset_id)?.name ?? `id ${rule.ruleset_id}`;
        reports.push(`Conflict: ruleset "${name}" (${rule.ruleset_source_type} ${rule.ruleset_source}) puts a pull_request rule on \`lovable\`, which the Lovable editor pushes to directly; dev-github does not change it.`);
      }
      if (g2.lovable.protection?.required_pull_request_reviews) {
        reports.push('Conflict: classic branch protection on `lovable` requires pull request reviews, which blocks the Lovable editor\'s direct pushes; dev-github does not change it.');
      }
    }
  }

  const ask = state.ask;
  if (ask?.blocked) blocked.push({ group: 'group 3', message: ask.blocked });
  else if (ask) {
    if (!agents.length) reports.push('No Ask agent chosen: Claude Code and Codex both stay off, because an unset switch variable is off in every repository since gitmunk 0.3.0.');
    for (const [agent, a] of Object.entries(AGENTS)) {
      const value = ask.variables[a.variable];
      const on = value !== null && ON.has(value.toLowerCase());
      if (!agents.includes(agent)) {
        if (on) reports.push(`\`${a.variable}\` is "${value}", so ${agent} is on although not chosen; dev-github leaves it as is.`);
        continue;
      }
      if (!on) {
        const body = { name: a.variable, value: 'true' };
        add({ id: `var.${a.variable}`, area: 'ask', group: 'group 3', current: value === null ? 'unset' : `"${value}"`, proposed: '"true"',
          writes: [value === null ? { method: 'POST', path: `/repos/${repo}/actions/variables`, body }
            : { method: 'PATCH', path: `/repos/${repo}/actions/variables/${a.variable}`, body }] });
      }
      if (ask.secrets.blocked) reports.push(`Could not check the secret names for ${agent}: ${ask.secrets.blocked}`);
      else if (!a.secrets.some((s) => ask.secrets.includes(s))) {
        manual.push(`Add the Actions secret ${a.secrets.join(' or ')} for ${agent} yourself (its value comes from \`${a.token}\`): https://github.com/${repo}/settings/secrets/actions/new`);
      }
      if (ask.callers.blocked) reports.push(`Could not check the Ask callers for ${agent}: ${ask.callers.blocked}`);
      else if (!ask.callers[agent]) {
        reports.push(`There is no Ask caller for ${agent} on \`${r.default_branch}\`: copy templates/github/ask-${agent}.yml as in ${SETUP_DOC}; dev-github writes no file.`);
      }
    }
  }

  const act = state.actions;
  if (act?.blocked) blocked.push({ group: 'group 3', message: act.blocked });
  else if (act) {
    const { permissions: p, selected: sel, workflow: w } = act;
    if (!p.enabled || p.allowed_actions === 'local_only') {
      add({ id: 'actions.permissions', area: 'actions', group: 'group 3', current: p.enabled ? 'allowed_actions local_only' : 'Actions disabled',
        proposed: `enabled, allowed_actions selected: GitHub-owned actions and ${ACTION_PATTERNS.join(', ')}`,
        note: 'This widens what may run in this repository.',
        writes: [
          { method: 'PUT', path: `/repos/${repo}/actions/permissions`, body: { enabled: true, allowed_actions: 'selected' } },
          { method: 'PUT', path: `/repos/${repo}/actions/permissions/selected-actions`, body: { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ACTION_PATTERNS } },
        ] });
    } else if (p.allowed_actions === 'selected') {
      const existing = sel.patterns_allowed ?? [];
      const missing = ACTION_PATTERNS.filter((want) => !existing.some((have) => covers(have, want)));
      if (missing.length || !sel.github_owned_allowed) {
        add({ id: 'actions.selected', area: 'actions', group: 'group 3',
          current: `github_owned_allowed ${Boolean(sel.github_owned_allowed)}, patterns [${existing.join(', ')}]`,
          proposed: `github_owned_allowed true, add [${missing.join(', ')}]`,
          writes: [{ method: 'PUT', path: `/repos/${repo}/actions/permissions/selected-actions`,
            body: { github_owned_allowed: true, verified_allowed: Boolean(sel.verified_allowed), patterns_allowed: [...existing, ...missing] } }] });
      }
    }
    if (w.can_approve_pull_request_reviews !== true) {
      add({ id: 'actions.workflow', area: 'actions', group: 'group 3', current: 'can_approve_pull_request_reviews false', proposed: 'can_approve_pull_request_reviews true',
        note: 'Ask write commands need it to open draft PRs.',
        writes: [{ method: 'PUT', path: `/repos/${repo}/actions/permissions/workflow`,
          body: { default_workflow_permissions: w.default_workflow_permissions, can_approve_pull_request_reviews: true } }] });
    }
    reports.push(`\`default_workflow_permissions\` is \`${w.default_workflow_permissions}\`; dev-github proposes no change to it.`);
  }

  if (state.labels?.blocked) blocked.push({ group: 'labels', message: state.labels.blocked });
  else if (state.labels) {
    const have = new Set(state.labels.map((n) => n.toLowerCase()));
    for (const label of LABELS.filter((l) => !have.has(l.name))) {
      add({ id: `label.${label.name}`, area: 'labels', group: 'labels', current: 'missing', proposed: `create #${label.color} "${label.description}"`,
        writes: [{ method: 'POST', path: `/repos/${repo}/labels`, body: label }] });
    }
  }

  return { steps: steps.map((s, i) => ({ n: i + 1, ...s })), reports, manual, blocked };
}

const stepLine = (s) => `${s.n}. [${s.group}] ${s.id}: ${s.current} -> ${s.proposed}`;

function printPlan(out, head, p) {
  out(head);
  for (const [title, lines] of [['Blocked', p.blocked.map((b) => `${b.group}: ${b.message}`)], ['Reports', p.reports], ['Manual steps for you', p.manual]]) {
    if (!lines.length) continue;
    out(`\n${title}:`);
    for (const line of lines) out(`- ${line}`);
  }
  if (!p.steps.length) { out('\nNothing would change.'); return; }
  out(`\nPlan, ${p.steps.length} step${p.steps.length === 1 ? '' : 's'}; nothing is applied without --apply:`);
  for (const s of p.steps) {
    out(stepLine(s));
    if (s.note) out(`   ${s.note}`);
  }
}

// Applies the named steps in plan order; each re-reads its area first, and the first refusal stops the run.
function apply(api, repo, answers, planned, names, out) {
  const results = [];
  for (const s of planned.steps.filter((x) => names.includes(x.id))) {
    out(`Applying ${stepLine(s)}`);
    let fresh;
    try { fresh = plan(readState(api, repo, answers, s.area), answers, repo); } catch (e) {
      if (!(e instanceof ReadError)) throw e;
      fresh = { blocked: [{ message: e.message }] };
    }
    if (fresh.blocked.length) {
      results.push({ id: s.id, status: 'refused', message: fresh.blocked[0].message });
      out(`   refused while re-reading: ${fresh.blocked[0].message}; stopping.`);
      return { results, ok: false };
    }
    const again = fresh.steps.find((x) => x.id === s.id);
    if (!again) {
      results.push({ id: s.id, status: 'already set' });
      out('   already set; no write.');
      continue;
    }
    for (const w of again.writes) {
      if (!writable(w.method, w.path, w.body)) throw new Error(`refusing a write outside the closed list: ${w.method} ${w.path}`);
      const res = api(w.method, w.path, w.body);
      if (!ok(res)) {
        const message = refusal(w.method, w.path, res);
        results.push({ id: s.id, status: 'refused', method: w.method, path: w.path, code: res.status, message });
        out(`   refused: ${message}; stopping.`);
        return { results, ok: false };
      }
    }
    results.push({ id: s.id, status: 'applied' });
    out('   applied.');
  }
  return { results, ok: true };
}

function resolveRepo() {
  const r = spawnSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}

export function main(argv, { api = ghApi, out = (l) => process.stdout.write(`${l}\n`), err = (l) => process.stderr.write(`${l}\n`), repoOf = resolveRepo } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: {
      repo: { type: 'string' }, preset: { type: 'string', default: 'default' }, agents: { type: 'string', default: '' },
      labels: { type: 'string', default: 'no' }, apply: { type: 'string' }, json: { type: 'boolean', default: false },
    } }));
  } catch (e) {
    err(`usage: github-setup.mjs [--repo owner/repo] [--preset default|lovable] [--agents claude,codex] [--labels yes|no] [--apply id,id] [--json]\n${e.message}`);
    return 2;
  }
  const agents = values.agents.split(',').map((a) => a.trim().toLowerCase()).filter((a) => a && a !== 'none');
  const names = values.apply === undefined ? null : values.apply.split(',').map((n) => n.trim()).filter(Boolean);
  const repo = values.repo ?? repoOf();
  const problems = [
    !REPO_RE.test(repo) && `--repo must be owner/repo, got "${repo}"`,
    !['default', 'lovable'].includes(values.preset) && `--preset must be default or lovable, got "${values.preset}"`,
    agents.some((a) => !AGENTS[a]) && `--agents takes claude, codex or none, got "${values.agents}"`,
    !['yes', 'no'].includes(values.labels) && `--labels must be yes or no, got "${values.labels}"`,
    names?.length === 0 && '--apply needs the ids of the approved steps, for example --apply repo.has_discussions,label.ready',
  ].filter(Boolean);
  if (problems.length) { for (const p of problems) err(p); return 2; }
  const answers = { preset: values.preset, agents: [...new Set(agents)], labels: values.labels === 'yes' };

  let state;
  try { state = readState(api, repo, answers); } catch (e) {
    if (!(e instanceof ReadError)) throw e;
    err(`Cannot read ${repo}: ${e.message}`);
    return 1;
  }
  const p = plan(state, answers, repo);
  const admin = Boolean(state.repo.permissions?.admin);
  const visibility = state.repo.private ? 'private' : 'public';
  const report = { repo, visibility, default_branch: state.repo.default_branch, ...answers, admin, ...p };
  const log = values.json ? () => {} : out;
  if (!values.json) {
    printPlan(out, `dev-github plan for ${repo} (${visibility}, default branch ${state.repo.default_branch})\nPreset ${answers.preset}; agents ${answers.agents.join(', ') || 'none'}; labels ${values.labels}`, p);
  }
  if (!names) {
    if (values.json) out(JSON.stringify(report, null, 2));
    else if (p.steps.length) out('\nTo apply, name the approved steps: --apply <id>,<id>');
    return 0;
  }
  const unknown = names.filter((n) => !p.steps.some((s) => s.id === n));
  if (unknown.length) { err(`Not in the current plan: ${unknown.join(', ')}. Plan again and name steps from it.`); return 2; }
  if (!admin) { err(`Applying needs admin access to ${repo}; nothing was written.`); return 1; }
  if (!values.json) out('');
  const result = apply(api, repo, answers, p, names, log);
  if (values.json) out(JSON.stringify({ ...report, results: result.results }, null, 2));
  return result.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
