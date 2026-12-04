#!/usr/bin/env node
// dev-github: plan a repository's GitHub setup from its current state, and apply only the approved steps of that plan.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const RULESETS = { 'pull-requests': 'dev-github: pull requests', deletion: 'dev-github: no deletion' };
// The reusable Ask workflow and the third-party actions it uses: the pattern dev-github grants, and the reference Ask
// needs allowed, which an existing pattern may already cover (AC-6 case 6 checks them against ask-agent.yml).
export const ASK_ACTIONS = [
  ['amyteq/gitmunk/.github/workflows/ask-agent.yml@*', 'amyteq/gitmunk/.github/workflows/ask-agent.yml@*'],
  ['pnpm/action-setup@*', 'pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413'],
  ['oven-sh/setup-bun@*', 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6'],
];
export const ACTION_PATTERNS = ASK_ACTIONS.map(([grant]) => grant);
export const LABELS = [
  { name: 'feat', color: '5319e7', description: "A feat's tracking issue" },
  { name: 'story', color: '1d76db', description: "A story's issue, opened by /dev-refine-story" },
  { name: 'task', color: 'c5def5', description: 'A bounded piece of work' },
  { name: 'ready', color: '0e8a16', description: "Ready to implement under the repository's readiness rule" },
  { name: 'blocked', color: 'b60205', description: 'Blocked; not ready to implement' },
  { name: 'tracking', color: 'bfd4f2', description: 'A tracking issue that /dev-merge updates' },
];
const AGENTS = {
  claude: { variable: 'CLAUDE_ACTION_ENABLED', secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'the token `claude setup-token` prints' } },
  codex: { variable: 'CODEX_ACTION_ENABLED',
    secrets: { CODEX_AUTH_JSON: 'the whole `auth.json` file that `codex login` writes', OPENAI_API_KEY: 'an OpenAI API key' } },
};
const ON = new Set(['true', '1', 'yes', 'on']);
// Group 1's fields and their targets: squash on, merge commits and rebase off (OD-2 as L1 changes it).
const REPO_TARGETS = { has_discussions: true, has_wiki: true, allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false,
  delete_branch_on_merge: true, allow_update_branch: true };
const REPO_FIELDS = Object.keys(REPO_TARGETS);
const PR_DEFAULTS = { dismiss_stale_reviews_on_push: false, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: false };
const ASK_CALLER = 'amyteq/gitmunk/.github/workflows/ask-agent.yml@';
const SETUP_DOC = 'https://github.com/amyteq/gitmunk/blob/main/scripts/github-agent/README.md#set-up-a-repository';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// A branch name that `git check-ref-format --branch` refuses, or one that would widen a ruleset pattern, is an invalid
// argument (AC-4 case 7). Names are checked as given, never trimmed.
const badBranch = (b) => typeof b !== 'string' || b === '' || b === '@' || b === 'HEAD'
  || /^[-/]|^refs\/|[/.]$|\.\.|@\{|\/\/|[*?[~^:\\\s\x00-\x1f\x7f]/.test(b) || b.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'));
const isAgent = (a) => Object.hasOwn(AGENTS, a);
// How a listed branch appears in a ruleset's include list, and the deletion ruleset's include list.
const refOf = (branch, defaultBranch) => (branch === defaultBranch ? '~DEFAULT_BRANCH' : `refs/heads/${branch}`);
const deletionInclude = (branches, defaultBranch) => [...new Set(branches.map((b) => refOf(b, defaultBranch)))];
// Every step id the helper can produce, in plan order. An update adds @ID (a ruleset) or @update (a variable) to its id.
const STEP_ORDER = [...REPO_FIELDS.filter((f) => f !== 'delete_branch_on_merge').map((f) => `repo.${f}`), 'ruleset.pull-requests', 'ruleset.deletion',
  'repo.delete_branch_on_merge', ...Object.values(AGENTS).map((a) => `var.${a.variable}`), 'actions.permissions', 'actions.selected', 'actions.workflow',
  ...LABELS.map((l) => `label.${l.name}`)];
const rank = (id) => STEP_ORDER.indexOf(id.replace(/^(ruleset\.[a-z-]+)@[1-9]\d*$|^(var\.[A-Z_]+)@update$/, '$1$2'));
// What apply re-reads before a step's write, from its id alone. Auto-delete depends on the deletion ruleset.
const areaOf = (id) => (id === 'repo.delete_branch_on_merge' ? 'rulesets' : { repo: 'repo', ruleset: 'rulesets', var: 'ask', actions: 'ask', label: 'labels' }[id.split('.')[0]]);
const groupOf = (id) => ({ repo: 'group 1', ruleset: 'group 2', var: 'group 3', actions: 'group 3', label: 'labels' }[id.split('.')[0]]);
const visibilityOf = (r) => (r.private ? 'private' : 'public');
const contextOf = (r) => `${visibilityOf(r)}, default branch ${r.default_branch}`;
const USAGE = `usage: github-setup.mjs [--repo owner/repo] [--branches name,name] [--agents none|claude|codex|claude,codex] [--labels yes|no] [--json]
       github-setup.mjs --repo owner/repo --plan FILE --apply id,id [--json]   (FILE: the --json output of the approved plan run)`;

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

// The selected-actions policy Ask needs: GitHub-owned actions plus each grant whose reference no existing pattern
// covers, keeping every existing pattern and the verified-creator setting.
function selectedBody(sel) {
  const have = sel?.patterns_allowed ?? [];
  const missing = ASK_ACTIONS.filter(([, need]) => !have.some((h) => covers(h, need))).map(([grant]) => grant);
  return { github_owned_allowed: true, verified_allowed: Boolean(sel?.verified_allowed), patterns_allowed: [...have, ...missing] };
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

function list(api, path, key) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const data = get(api, `${path}?per_page=100&page=${page}`);
    const batch = (key ? data?.[key] : data) ?? [];
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

const guard = (read) => {
  try { return read(); } catch (e) { if (e instanceof ReadError) return { blocked: e.message }; throw e; }
};
const contentsPath = (path) => path.split('/').map(encodeURIComponent).join('/');

function readRulesets(api, repo, branches) {
  const summaries = list(api, `/repos/${repo}/rulesets`);
  const own = {};
  const moved = {};
  const drift = [];
  for (const [key, name] of Object.entries(RULESETS)) {
    const found = summaries.find((r) => r.name === name && r.source_type === 'Repository');
    const detail = found ? get(api, `/repos/${repo}/rulesets/${found.id}`) : null;
    own[key] = detail && detail.id === found.id && detail.name === name ? detail : null;
    // Listed under the fixed name and read under another: this run plans neither a create nor an update for that name,
    // nor for the other fixed name when it was read under that one, so an approved one stops as changed, and the
    // ruleset is reported under the name it was read with.
    if (detail && !own[key]) {
      const touched = Object.entries(RULESETS).filter(([, n]) => n === name || n === detail.name);
      for (const [k] of touched) moved[k] = detail;
      drift.push(`Ruleset ${found.id} was listed as "${name}" and then read as "${detail.name}": the rulesets changed while dev-github read them, so it plans no step for ${touched.map(([, n]) => `"${n}"`).join(' or ')}; plan again.`);
    }
  }
  const ownIds = Object.values(own).filter(Boolean).map((o) => o.id);
  const others = summaries.filter((r) => !ownIds.includes(r.id)).map((r) => Object.values(moved).find((x) => x.id === r.id) ?? r);
  // Each listed branch: whether it exists, its classic protection (404 means none) and the rules that apply to it.
  const at = (b) => `/repos/${repo}/branches/${encodeURIComponent(b)}`;
  const listed = branches.map((name) => ({ name, exists: get(api, at(name), true) !== null, protection: get(api, `${at(name)}/protection`, true),
    rules: get(api, `/repos/${repo}/rules/branches/${encodeURIComponent(name)}`) ?? [] }));
  return { own, moved, drift, others, listed };
}

function readAsk(api, repo, agents, r) {
  const variables = {};
  for (const { variable } of Object.values(AGENTS)) {
    const v = get(api, `/repos/${repo}/actions/variables/${variable}`, true);
    variables[variable] = v && { value: v.value, updated_at: v.updated_at ?? null };
  }
  if (!agents.length) return { variables };
  // A personal repository has no organization secrets; any other must answer for them, or group 3 is blocked.
  const secrets = [
    ...list(api, `/repos/${repo}/actions/secrets`, 'secrets'),
    ...(r.owner?.type === 'User' ? [] : list(api, `/repos/${repo}/actions/organization-secrets`, 'secrets')),
  ].map((s) => s.name);
  const ref = `?ref=${encodeURIComponent(r.default_branch)}`;
  const dir = get(api, `/repos/${repo}/contents/.github/workflows${ref}`, true) ?? [];
  const texts = dir.filter((f) => f.type === 'file' && /\.ya?ml$/i.test(f.name)).map((f) => {
    const file = get(api, `/repos/${repo}/contents/${contentsPath(f.path)}${ref}`);
    return Buffer.from(file.content ?? '', file.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
  });
  const callers = Object.fromEntries(agents.map((a) => [a, texts.some((t) => t.includes(ASK_CALLER) && t.includes(`agent: ${a}`))]));
  return { variables, secrets, callers, actions: readActions(api, repo) };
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
  if (want('rulesets')) {
    // Group 2 includes the default branch list: the default branch, plus `develop` when that branch exists.
    const main = state.repo.default_branch;
    const branches = answers.branches
      ?? guard(() => [main, ...(main !== 'develop' && get(api, `/repos/${repo}/branches/develop`, true) !== null ? ['develop'] : [])]);
    state.branches = branches.blocked ? null : branches;
    state.rulesets = branches.blocked ? branches : guard(() => readRulesets(api, repo, branches));
  }
  // Group 3 is one read: a refusal of its switches, secret names, callers or Actions permissions blocks all of it.
  if (want('ask')) state.ask = guard(() => readAsk(api, repo, answers.agents, state.repo));
  if (want('labels') && answers.labels) state.labels = guard(() => list(api, `/repos/${repo}/labels`).map((l) => l.name));
  return state;
}

// A new ruleset, or an update of `existing` that keeps its conditions and pull_request parameters.
function rulesetBody(key, include, existing) {
  const type = key === 'deletion' ? 'deletion' : 'pull_request';
  const kept = existing?.rules?.find((x) => x.type === type)?.parameters;
  const own = type === 'deletion' ? { type } : { type, parameters: { ...PR_DEFAULTS, ...kept, required_approving_review_count: 0 } };
  return { name: RULESETS[key], target: 'branch', enforcement: 'active', bypass_actors: [], conditions: { ...existing?.conditions, ref_name: { include, exclude: [] } },
    rules: [own] };
}

// The writes the helper builds for a step, from its id, on `repo`: `include` is the deletion ruleset's include list, and
// `from` what a ruleset update or actions.selected keeps (the existing ruleset, or the saved selected-actions policy).
function writesOf(id, repo, { include, from } = {}) {
  const at = `/repos/${repo}`;
  const [kind, key, ref] = id.split(/[.@]/);
  if (kind === 'repo') return [{ method: 'PATCH', path: at, body: { [key]: REPO_TARGETS[key] } }];
  if (kind === 'ruleset') {
    const body = rulesetBody(key, key === 'deletion' ? include : ['~DEFAULT_BRANCH'], ref ? from : undefined);
    return [ref ? { method: 'PUT', path: `${at}/rulesets/${ref}`, body } : { method: 'POST', path: `${at}/rulesets`, body }];
  }
  if (kind === 'var') {
    const body = { name: key, value: 'true' };
    return [ref ? { method: 'PATCH', path: `${at}/actions/variables/${key}`, body } : { method: 'POST', path: `${at}/actions/variables`, body }];
  }
  if (kind === 'label') return [{ method: 'POST', path: `${at}/labels`, body: LABELS.find((l) => l.name === key) }];
  const perms = `${at}/actions/permissions`;
  if (key === 'permissions') {
    return [{ method: 'PUT', path: perms, body: { enabled: true, allowed_actions: 'selected' } },
      // merge: sent with the saved policy read once selected mode is on, so its patterns and verified setting are kept.
      { method: 'PUT', path: `${perms}/selected-actions`, merge: true, body: selectedBody(null) }];
  }
  if (key === 'selected') return [{ method: 'PUT', path: `${perms}/selected-actions`, body: selectedBody(from) }];
  // default_workflow_permissions is left out of the body, so the write cannot restore a value changed since the read.
  return [{ method: 'PUT', path: `${perms}/workflow`, body: { can_approve_pull_request_reviews: true } }];
}

// What the skill owns in one of its rulesets; other parameters a user changed are left out of the comparison.
// Bypass actors count by identity, type and mode, so replacing one with another is a change.
const rulesetShape = (r) => ({
  target: r.target, enforcement: r.enforcement,
  bypass: (r.bypass_actors ?? []).map((a) => `${a.actor_type} ${a.actor_id ?? 'any'} ${a.bypass_mode ?? 'always'}`).sort(),
  include: [...(r.conditions?.ref_name?.include ?? [])].sort(), exclude: [...(r.conditions?.ref_name?.exclude ?? [])].sort(),
  rules: (r.rules ?? []).map((x) => `${x.type}${x.type === 'pull_request' ? `:${x.parameters?.required_approving_review_count}` : ''}`).sort(),
});
const describeRuleset = (r) => {
  const s = rulesetShape(r);
  return `${s.target} ${s.enforcement}, ${s.bypass.length ? `bypass ${s.bypass.join('; ')}` : 'no bypass actors'}, on ${s.include.join(' ')}${s.exclude.length ? ` except ${s.exclude.join(' ')}` : ''}, rules ${s.rules.join(' ')}`;
};

// The decision function: from the repository's state and the answers to the numbered steps and reports.
export function plan(state, { agents }, repo) {
  const steps = [];
  const reports = [];
  const manual = [];
  const blocked = [];
  const settled = []; // ids checked and already at their target, so a named one is reported as already set
  const add = (s) => steps.push(s);
  const r = state.repo;
  const branches = state.branches;
  const admin = Boolean(r.permissions?.admin);
  if (!admin) reports.push(`Applying needs admin access to ${repo}; this account does not have it, so only the plan is available.`);

  for (const [field, target] of Object.entries(REPO_TARGETS).filter(([f]) => !(r.private && f === 'has_wiki'))) {
    if (r[field] === undefined) reports.push(`\`${field}\` is not visible to this account; no step for it.`);
    else if (r[field] !== target) {
      add({ id: `repo.${field}`, group: 'group 1', current: String(r[field]), proposed: String(target), writes: writesOf(`repo.${field}`, repo) });
    } else settled.push(`repo.${field}`);
  }

  const g2 = state.rulesets;
  if (g2?.blocked) blocked.push({ group: 'group 2', message: g2.blocked });
  else if (g2) {
    const wanted = [['pull-requests', ['~DEFAULT_BRANCH']], ['deletion', deletionInclude(branches, r.default_branch)]];
    // An update's id names the ruleset it replaces, so an approval never moves to another ruleset or operation.
    for (const [key, include] of wanted) {
      if (g2.moved[key]) continue;
      const existing = g2.own[key];
      const body = rulesetBody(key, include, existing);
      // A skill ruleset that also has another rule is a shape dev-github does not support: reported, never rewritten.
      const foreign = (existing?.rules ?? []).map((x) => x.type).filter((t) => t !== body.rules[0].type);
      if (foreign.length) reports.push(`Ruleset "${existing.name}" (id ${existing.id}) also has rules dev-github does not own (${foreign.join(', ')}); dev-github leaves it as is.`);
      else if (!existing) {
        add({ id: `ruleset.${key}`, group: 'group 2', current: 'missing', proposed: `create "${body.name}": ${describeRuleset(body)}`,
          writes: writesOf(`ruleset.${key}`, repo, { include }) });
      } else if (JSON.stringify(rulesetShape(existing)) !== JSON.stringify(rulesetShape(body))) {
        add({ id: `ruleset.${key}@${existing.id}`, group: 'group 2', current: describeRuleset(existing), proposed: `update ruleset ${existing.id}: ${describeRuleset(body)}`,
          writes: writesOf(`ruleset.${key}@${existing.id}`, repo, { include, from: existing }) });
      } else settled.push(`ruleset.${key}`, `ruleset.${key}@${existing.id}`);
    }
    reports.push(...g2.drift);
    for (const o of g2.others) reports.push(`Ruleset "${o.name}" (id ${o.id}, ${o.source_type} ${o.source}, ${o.enforcement}) is not dev-github's; left as is.`);
    const ownIds = Object.values(g2.own).filter(Boolean).map((o) => o.id);
    for (const b of g2.listed) {
      if (!b.exists) reports.push(`Branch \`${b.name}\` does not exist; it stays in the deletion ruleset's include list, so it is protected once created. dev-github creates no branch and does not change the default branch.`);
      const foreign = b.rules.filter((x) => !(x.ruleset_source_type === 'Repository' && ownIds.includes(x.ruleset_id)));
      for (const id of [...new Set(foreign.map((x) => x.ruleset_id))]) {
        const rules = foreign.filter((x) => x.ruleset_id === id);
        const what = `(${rules[0].ruleset_source_type} ${rules[0].ruleset_source}) applies ${rules.map((x) => x.type).join(', ')} to \`${b.name}\``;
        const named = g2.others.find((o) => o.id === id);
        // A ruleset the list did not hold was added after the list read.
        reports.push(named ? `Ruleset "${named.name}" ${what}; dev-github leaves it as is.`
          : `A ruleset that was not in the ruleset list ${what}: the rulesets changed while dev-github read them, so plan again to see its name. dev-github leaves it as is.`);
      }
      if (b.protection) reports.push(`Classic branch protection is on \`${b.name}\`; dev-github only reports it and leaves it as is.`);
    }
  }
  // Auto-delete depends on the deletion ruleset: it is not planned while group 2 is blocked, comes after that ruleset, and
  // warns while it does not protect every listed branch. Its re-read before the write includes the rulesets, so protection
  // lost since the approval changes the warning and stops it.
  const autoDelete = steps.findIndex((s) => s.id === 'repo.delete_branch_on_merge');
  if (autoDelete >= 0 && g2?.blocked) {
    steps.splice(autoDelete, 1);
    reports.push('`repo.delete_branch_on_merge` is not planned while group 2 is blocked, since it depends on the deletion ruleset protecting the listed branches.');
  } else if (autoDelete >= 0 && g2) {
    // A deletion ruleset whose name the list and detail reads disagree on protects nothing this run can rely on.
    const del = g2.moved.deletion ? null : g2.own.deletion;
    const { include = [], exclude = [] } = del?.conditions?.ref_name ?? {};
    // A listed branch is protected only by an active branch ruleset with the deletion rule and a returned, empty list of
    // bypass actors that includes it by ~ALL or its exact ref, with no exclusion that could match it (only another exact
    // branch ref, or ~DEFAULT_BRANCH for a branch that is not the default, leaves it covered), and only while GitHub's
    // rules for that branch, read after the ruleset, include that ruleset's deletion rule.
    const covered = (b) => {
      const refs = [refOf(b, r.default_branch), `refs/heads/${b}`];
      const clear = (x) => (x === '~DEFAULT_BRANCH' ? b !== r.default_branch
        : /^refs\/heads\/[^*?[\]{}\\!]+$/.test(x) && x.toLowerCase() !== `refs/heads/${b}`.toLowerCase());
      const applies = g2.listed.find((x) => x.name === b)?.rules ?? [];
      return del?.target === 'branch' && del.enforcement === 'active' && Array.isArray(del.bypass_actors) && !del.bypass_actors.length
        && (del.rules ?? []).some((x) => x.type === 'deletion') && include.some((x) => x === '~ALL' || refs.includes(x)) && exclude.every(clear)
        && applies.some((x) => x.type === 'deletion' && x.ruleset_source_type === 'Repository' && x.ruleset_id === del.id);
    };
    const atRisk = branches.filter((b) => !covered(b));
    const note = atRisk.length ? `Until the deletion ruleset protects ${atRisk.map((b) => `\`${b}\``).join(', ')}, merging a PR whose head is one of these branches deletes that branch.` : undefined;
    steps.push({ ...steps.splice(autoDelete, 1)[0], note });
  }

  const ask = state.ask;
  if (ask?.blocked) blocked.push({ group: 'group 3', message: ask.blocked });
  else if (ask) {
    const isOn = (a) => ON.has(String(ask.variables[a.variable]?.value).toLowerCase());
    if (!agents.length) {
      reports.push(`No Ask agent chosen, so dev-github sets no switch variable${Object.values(AGENTS).some(isOn) ? '' : ': Claude Code and Codex both stay off'}. An unset switch variable is off in every repository since gitmunk 0.3.0.`);
    }
    for (const [agent, a] of Object.entries(AGENTS)) {
      const v = ask.variables[a.variable];
      if (!agents.includes(agent)) {
        if (isOn(a)) reports.push(`\`${a.variable}\` is "${v.value}", so ${agent} is on although not chosen; dev-github leaves it as is.`);
        continue;
      }
      if (isOn(a)) settled.push(`var.${a.variable}`, `var.${a.variable}@update`);
      else {
        // A value that is not on is never shown: a credential pasted into the variable by mistake stays out of the plan.
        // Its last update stands for it, so a change from one such value to another is still a change.
        const id = `var.${a.variable}${v ? '@update' : ''}`;
        add({ id, group: 'group 3', current: v ? `set, not on (value not shown; last updated ${v.updated_at ?? 'at an unknown time'})` : 'unset', proposed: '"true"',
          writes: writesOf(id, repo) });
      }
      if (!Object.keys(a.secrets).some((s) => ask.secrets.includes(s))) {
        // The user runs the command; gh asks for the value at a hidden prompt, so it never passes through dev-github or the agent.
        const ways = Object.entries(a.secrets).map(([name, from]) => {
          const cmd = `gh secret set ${name} --repo ${repo}`;
          const file = name === 'CODEX_AUTH_JSON' ? `, or run \`${cmd} < path/to/auth.json\` to read it from that file` : '';
          return `\`${name}\` (its value: ${from}): run \`${cmd}\` yourself, in Claude Code as \`! ${cmd}\`, and give the value at gh's hidden prompt${file}`;
        });
        manual.push(`For ${agent}, add the Actions secret ${ways.join('; or ')}.`);
      }
      if (!ask.callers[agent]) {
        reports.push(`There is no Ask caller for ${agent} on \`${r.default_branch}\`: copy templates/github/ask-${agent}.yml as in ${SETUP_DOC}; dev-github writes no file.`);
      }
    }
  }

  const act = !ask?.blocked && ask?.actions;
  if (act) {
    const { permissions: p, selected: sel, workflow: w } = act;
    const before = steps.length;
    if (!p.enabled || p.allowed_actions === 'local_only') {
      add({ id: 'actions.permissions', group: 'group 3',
        current: p.enabled ? 'allowed_actions local_only' : `Actions disabled${p.allowed_actions ? `, allowed_actions ${p.allowed_actions}` : ''}`,
        proposed: `enabled, allowed_actions selected: GitHub-owned actions and ${ACTION_PATTERNS.join(', ')}, added to any saved selected-actions policy`,
        note: 'This widens what may run in this repository.', writes: writesOf('actions.permissions', repo) });
    } else if (p.allowed_actions === 'selected') {
      const existing = sel.patterns_allowed ?? [];
      const body = selectedBody(sel);
      if (body.patterns_allowed.length > existing.length || !sel.github_owned_allowed) {
        add({ id: 'actions.selected', group: 'group 3',
          current: `github_owned_allowed ${Boolean(sel.github_owned_allowed)}, patterns [${existing.join(', ')}]`,
          proposed: `github_owned_allowed true, add [${body.patterns_allowed.slice(existing.length).join(', ')}]`,
          writes: writesOf('actions.selected', repo, { from: sel }) });
      }
    }
    if (steps.length === before && p.allowed_actions === 'selected') settled.push('actions.permissions', 'actions.selected');
    if (w.can_approve_pull_request_reviews !== true) {
      add({ id: 'actions.workflow', group: 'group 3', current: 'can_approve_pull_request_reviews false', proposed: 'can_approve_pull_request_reviews true',
        note: 'Ask write commands need it to open draft PRs.', writes: writesOf('actions.workflow', repo) });
    } else settled.push('actions.workflow');
    reports.push(`\`default_workflow_permissions\` is \`${w.default_workflow_permissions}\`; dev-github proposes no change to it.`);
  }

  if (state.labels?.blocked) blocked.push({ group: 'labels', message: state.labels.blocked });
  else if (state.labels) {
    const have = new Set(state.labels.map((n) => n.toLowerCase()));
    for (const label of LABELS) {
      if (have.has(label.name)) settled.push(`label.${label.name}`);
      else add({ id: `label.${label.name}`, group: 'labels', current: 'missing', proposed: `create #${label.color} "${label.description}"`,
        writes: writesOf(`label.${label.name}`, repo) });
    }
  }

  if (manual.length) manual.push('dev-github and the agent never run `gh secret` and never read, print, store or set a secret value; only you and gh see it.');
  return { admin, steps: steps.map((s, i) => ({ n: i + 1, ...s })), reports, manual, blocked, settled };
}

const stepText = (s) => `${s.id}: ${s.current} -> ${s.proposed}${s.note ? ` (${s.note})` : ''}`;
const stepLine = (s) => `${s.n}. [${s.group}] ${stepText(s)}`;
// What the user approved with a step: its group, values, writes and warning.
const shown = (s) => JSON.stringify([s.id, s.group, s.current, s.proposed, s.note ?? null, s.writes]);
const selectedText = (b) => `github_owned_allowed ${b.github_owned_allowed}, verified_allowed ${b.verified_allowed}, patterns [${b.patterns_allowed.join(', ')}]`;

function printPlan(out, head, p) {
  out(head);
  for (const [title, lines] of [['Blocked', p.blocked.map((b) => `${b.group}: ${b.message}`)], ['Reports', p.reports], ['Manual steps for you', p.manual]]) {
    if (!lines.length) continue;
    out(`\n${title}:`);
    for (const line of lines) out(`- ${line}`);
  }
  if (!p.steps.length) {
    out(p.blocked.length ? '\nNothing would change in the groups that could be read; the blocked groups above were not checked.' : '\nNothing would change.');
    return;
  }
  out(`\nPlan, ${p.steps.length} step${p.steps.length === 1 ? '' : 's'}; nothing is applied without --apply:`);
  for (const s of p.steps) out(stepLine(s));
}

// Applies the named steps of the approved plan in its order. Each re-reads the area its id needs and is computed again
// first: it is written only when the repository's visibility and default branch are still the approved plan's and the
// step equals the approved one, is already set when the re-read finds its target, and otherwise stops the run, as does
// the first refusal.
function apply(api, repo, approved, names, out) {
  const answers = { branches: approved.branches, agents: approved.agents, labels: approved.labels };
  const was = `${approved.visibility}, default branch ${approved.default_branch}`;
  const otherContext = (is) => `changed since the approved plan: the repository was ${was} and is now ${is}`;
  const results = [];
  const halt = (result) => { results.push(result); out(`   ${result.message}; stopping.`); return { results, ok: false }; };
  const lostAdmin = `refused: applying needs admin access to ${repo}, which this account no longer has`;
  let protectedNow = false; // an approved deletion ruleset step has been applied, or found in place, in this run
  for (const s of approved.steps.filter((x) => names.includes(x.id))) {
    out(`Applying ${stepLine(s)}`);
    let state;
    let fresh;
    try {
      state = readState(api, repo, answers, areaOf(s.id));
      fresh = plan(state, answers, repo);
    } catch (e) {
      if (!(e instanceof ReadError)) throw e;
      fresh = { blocked: [{ message: e.message }] };
    }
    // Auto-delete approved after the deletion ruleset was approved too relies on the protection that step put in place.
    const expected = s.id === 'repo.delete_branch_on_merge' && protectedNow ? { ...s, note: undefined } : s;
    const now = fresh.steps?.find((x) => x.id === s.id);
    const is = state && contextOf(state.repo);
    const drift = state?.rulesets?.drift?.length ? ` (${state.rulesets.drift.join(' ')})` : '';
    const changed = () => {
      const other = now ?? fresh.steps.find((x) => x.id.split('@')[0] === s.id.split('@')[0]);
      const same = other && stepText(other) === stepText(expected) ? '; the write it would send differs' : '';
      return `changed since the approved plan: approved ${stepText(expected)}; now ${other ? stepText(other) : 'no such step'}${same}${drift}; plan again and approve it`;
    };
    const stop = fresh.blocked[0] ? `refused while re-reading: ${fresh.blocked[0].message}` : !fresh.admin ? lostAdmin
      : is !== was ? `${otherContext(is)}; plan again and approve it`
        : now ? (shown(now) === shown(expected) ? '' : changed()) : fresh.settled.includes(s.id) ? '' : changed();
    if (stop) return halt({ id: s.id, status: stop.startsWith('refused') ? 'refused' : 'changed', message: stop });
    if (s.id.startsWith('ruleset.deletion')) protectedNow = true;
    if (!now) {
      results.push({ id: s.id, status: 'already set' });
      out('   already set; no write.');
      continue;
    }
    for (const [i, w] of now.writes.entries()) {
      const done = i ? "; this step's first write already succeeded" : '';
      const refused = (method, path, res) => halt({ id: s.id, status: 'refused', method, path, code: res.status, message: `refused: ${refusal(method, path, res)}${done}` });
      if (w.merge) {
        // The second write needs admin access still, and reads the selected-actions policy saved now: one that already
        // allows GitHub-owned actions and every Ask reference gets no write, and any body other than the approved one
        // stops for a new plan, so a saved policy is never changed without its own approval.
        const who = api('GET', `/repos/${repo}`);
        if (!ok(who)) return refused('GET', `/repos/${repo}`, who);
        if (!who.data?.permissions?.admin) return halt({ id: s.id, status: 'refused', message: `${lostAdmin}${done}` });
        if (contextOf(who.data) !== was) return halt({ id: s.id, status: 'changed', message: `${otherContext(contextOf(who.data))}${done}; plan again and approve it` });
        // Actions must still be on with selected actions, as the first write left it.
        const modePath = `/repos/${repo}/actions/permissions`;
        const mode = api('GET', modePath);
        if (!ok(mode)) return refused('GET', modePath, mode);
        if (!mode.data?.enabled || mode.data.allowed_actions !== 'selected') {
          const now = mode.data?.enabled ? `allowed_actions ${mode.data.allowed_actions}` : 'Actions disabled';
          return halt({ id: s.id, status: 'changed', message: `changed since the approved plan: ${now} now, not enabled with selected actions${done}; plan again and approve it` });
        }
        const read = api('GET', w.path);
        if (!ok(read)) return refused('GET', w.path, read);
        const body = selectedBody(read.data);
        if (read.data?.github_owned_allowed && body.patterns_allowed.length === (read.data.patterns_allowed ?? []).length) continue;
        if (JSON.stringify(body) !== JSON.stringify(w.body)) {
          return halt({ id: s.id, status: 'changed', message: `changed since the approved plan: the saved selected-actions policy now needs ${selectedText(body)}, approved ${selectedText(w.body)}${done}; plan again and approve actions.selected` });
        }
      }
      if (!writable(w.method, w.path, w.body)) throw new Error(`refusing a write outside the closed list: ${w.method} ${w.path}`);
      const res = api(w.method, w.path, w.body);
      if (!ok(res)) return refused(w.method, w.path, res);
    }
    results.push({ id: s.id, status: 'applied' });
    out('   applied.');
  }
  return { results, ok: true };
}

// The approved plan: the --json output of a plan run, which holds the repository, the answers and the steps. It must
// have that output's shape: its fields and no other, and steps the helper can produce, numbered from 1 in plan order,
// each with exactly the writes the helper builds for its id, whether or not the step is named for apply.
const PLAN_KEYS = ['repo', 'visibility', 'default_branch', 'branches', 'agents', 'labels', 'admin', 'steps', 'reports', 'manual', 'blocked', 'settled'];
const STEP_KEYS = ['n', 'id', 'group', 'current', 'proposed', 'writes'];
const isRecord = (o) => Boolean(o) && typeof o === 'object' && !Array.isArray(o);
const fields = (o, keys, optional = []) => isRecord(o)
  && keys.every((k) => Object.hasOwn(o, k)) && Object.keys(o).every((k) => keys.includes(k) || optional.includes(k));
const texts = (a) => Array.isArray(a) && a.every((x) => typeof x === 'string');
const isText = (x) => typeof x === 'string';
// The writes a plan run builds for step `s` of plan `p`, from its id, the plan's repository and answers: none for a step
// those answers rule out. A ruleset update and actions.selected keep what GitHub returned (the ruleset's other conditions
// and pull_request parameters, the saved patterns and verified setting), so those are read back from the step's own body.
function plannedWrites(s, p) {
  const [kind, key] = s.id.split(/[.@]/);
  const agent = Object.keys(AGENTS).find((a) => AGENTS[a].variable === key);
  const possible = { repo: (key !== 'has_wiki' || p.visibility === 'public') && (key !== 'delete_branch_on_merge' || p.branches !== null),
    ruleset: p.branches !== null, var: p.agents.includes(agent), actions: p.agents.length > 0, label: p.labels }[kind];
  if (!possible) return null;
  const body = Array.isArray(s.writes) && isRecord(s.writes[0]) ? s.writes[0].body : undefined;
  const from = kind === 'ruleset' ? (isRecord(body) && Array.isArray(body.rules) && body.rules.every(isRecord) ? body : undefined)
    : (isRecord(body) && texts(body.patterns_allowed) ? body : undefined);
  const writes = writesOf(s.id, p.repo, { include: p.branches && deletionInclude(p.branches, p.default_branch), from });
  const parameters = kind === 'ruleset' && key === 'pull-requests' ? writes[0].body.rules[0].parameters : PR_DEFAULTS;
  return Object.keys(PR_DEFAULTS).every((k) => typeof parameters[k] === 'boolean') ? writes : null;
}
function readPlan(file) {
  let p;
  try { p = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return { problem: `--plan ${file} cannot be read as a plan run's --json output: ${e.message}` }; }
  const valid = fields(p, PLAN_KEYS) && typeof p.repo === 'string' && ['public', 'private'].includes(p.visibility) && typeof p.default_branch === 'string'
    && (p.branches === null || (texts(p.branches) && p.branches.length > 0 && !p.branches.some(badBranch)))
    && texts(p.agents) && p.agents.every(isAgent) && new Set(p.agents).size === p.agents.length && typeof p.labels === 'boolean'
    && typeof p.admin === 'boolean' && texts(p.reports) && texts(p.manual) && texts(p.settled) && Array.isArray(p.steps)
    && Array.isArray(p.blocked) && p.blocked.every((b) => fields(b, ['group', 'message']) && ['group 2', 'group 3', 'labels'].includes(b.group) && isText(b.message))
    && p.steps.every((s, i) => fields(s, STEP_KEYS, ['note']) && s.n === i + 1 && isText(s.id) && rank(s.id) >= 0
      && (i === 0 || rank(s.id) > rank(p.steps[i - 1].id)) && s.group === groupOf(s.id) && isText(s.current) && isText(s.proposed)
      && (!Object.hasOwn(s, 'note') || isText(s.note)) && JSON.stringify(s.writes) === JSON.stringify(plannedWrites(s, p)));
  return valid ? { plan: p } : { problem: `--plan ${file} is not the --json output of a dev-github plan run` };
}

// The checkout's repository URL, host included, so that a repository on another host is never taken for one on github.com.
function checkoutUrl() {
  const r = spawnSync('gh', ['repo', 'view', '--json', 'url', '--jq', '.url'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}

export function main(argv, { api = ghApi, out = (l) => process.stdout.write(`${l}\n`), err = (l) => process.stderr.write(`${l}\n`), repoOf = checkoutUrl } = {}) {
  let values;
  let tokens;
  try {
    ({ values, tokens } = parseArgs({ args: argv, tokens: true, options: {
      repo: { type: 'string' }, branches: { type: 'string' }, agents: { type: 'string' }, labels: { type: 'string' },
      plan: { type: 'string' }, apply: { type: 'string' }, json: { type: 'boolean', default: false },
    } }));
  } catch (e) {
    err(`${USAGE}\n${e.message}`);
    return 2;
  }
  // An option given twice would drop one of its values: any repeated option is refused, in either mode, before anything else.
  const given = tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  const repeated = [...new Set(given.filter((k, i) => given.indexOf(k) !== i))];
  if (repeated.length) {
    for (const k of repeated) err(`--${k} is given more than once; ${['branches', 'agents', 'apply'].includes(k) ? 'give one comma-separated list' : 'give it once'}`);
    return 2;
  }
  const names = values.apply === undefined ? null : values.apply.split(',').map((n) => n.trim()).filter(Boolean);
  if (names) return applyMain(values, names, { api, out, err });
  // Every argument is checked as given before the checkout's repository is looked up or any request is sent.
  const [branchList, agentList] = [values.branches, values.agents];
  const branches = branchList === undefined ? null : [...new Set(branchList.split(','))];
  const agents = (agentList ?? 'none').split(',').map((a) => a.trim().toLowerCase());
  const problems = [
    values.repo !== undefined && !REPO_RE.test(values.repo) && `--repo must be owner/repo, got "${values.repo}"`,
    branches?.some(badBranch) && `--branches takes branch names, without refs/, patterns or names git refuses, got "${branchList}"`,
    agents.join() !== 'none' && !agents.every(isAgent) && `--agents takes none, or claude, codex or claude,codex, got "${agentList}"`,
    !['yes', 'no'].includes(values.labels ?? 'no') && `--labels must be yes or no, got "${values.labels}"`,
    values.plan !== undefined && '--plan is for --apply only',
  ].filter(Boolean);
  if (problems.length) { for (const p of problems) err(p); return 2; }
  const url = values.repo === undefined ? repoOf() : '';
  const repo = values.repo ?? url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)$/)?.[1] ?? '';
  if (!REPO_RE.test(repo)) {
    err(`The checkout's repository ${url ? `${url} is not on github.com, the only host dev-github supports` : 'could not be read'}; name --repo owner/repo`);
    return 2;
  }
  const answers = { branches, agents: agents.join() === 'none' ? [] : [...new Set(agents)], labels: values.labels === 'yes' };

  let state;
  try { state = readState(api, repo, answers); } catch (e) {
    if (!(e instanceof ReadError)) throw e;
    err(`Cannot read ${repo}: ${e.message}`);
    return 1;
  }
  const p = plan(state, answers, repo);
  const visibility = visibilityOf(state.repo);
  if (values.json) {
    out(JSON.stringify({ repo, visibility, default_branch: state.repo.default_branch, ...answers, branches: state.branches, ...p }, null, 2));
    return 0;
  }
  printPlan(out, `dev-github plan for github.com/${repo} (${visibility}, default branch ${state.repo.default_branch})
Branches kept from deletion: ${state.branches ? state.branches.join(', ') : 'unknown while group 2 is blocked'}; agents ${answers.agents.join(', ') || 'none'}; labels ${answers.labels ? 'yes' : 'no'}`, p);
  if (p.steps.length) out(`\nTo apply, keep this plan's --json output in a file and name the approved steps from it: --repo ${repo} --plan FILE --apply <id>,<id>`);
  return 0;
}

// An apply run takes the repository, the answers and the steps from the approved plan, and checks it before any request.
function applyMain(values, names, { api, out, err }) {
  const problems = [
    // An apply run writes to the repository the approved plan showed, never to one looked up again.
    values.repo === undefined ? '--apply needs --repo owner/repo, the repository of the plan you approved' : !REPO_RE.test(values.repo) && `--repo must be owner/repo, got "${values.repo}"`,
    values.plan === undefined && '--apply needs --plan FILE, the --json output of the plan run you approved',
    ['branches', 'agents', 'labels'].some((k) => values[k] !== undefined) && '--apply takes the answers from the approved plan; leave out --branches, --agents and --labels',
    !names.length && '--apply needs the ids of the approved steps, for example --apply repo.has_discussions,label.ready',
  ].filter(Boolean);
  if (problems.length) { for (const p of problems) err(p); return 2; }
  const { plan: approved, problem } = readPlan(values.plan);
  if (problem) { err(problem); return 2; }
  const repo = values.repo;
  if (approved.repo !== repo) { err(`--plan ${values.plan} is the plan of ${approved.repo}, not of --repo ${repo}; nothing was written.`); return 2; }
  const unknown = names.filter((n) => !approved.steps.some((s) => s.id === n));
  if (unknown.length) { err(`Not in the approved plan: ${unknown.join(', ')}. Name steps from that plan, or plan again.`); return 2; }
  if (!approved.admin) { err(`Applying needs admin access to ${repo}; nothing was written.`); return 1; }
  const result = apply(api, repo, approved, names, values.json ? () => {} : out);
  if (values.json) out(JSON.stringify({ repo, results: result.results }, null, 2));
  return result.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
