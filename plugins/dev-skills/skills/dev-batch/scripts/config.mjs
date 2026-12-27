// Settings, invocation parsing, state paths and the ask round of /dev-batch (spec §6, §8).
import { aliasesFor, declaredAliases, normalizeAliases, parseProfile, profileArgument, settingsPath, sharedSetting } from '../../../scripts/settings.mjs';
import { DEFAULT_LIMIT, LIMIT, claudeCompaction, integerLimit } from '../../../scripts/compaction.mjs';
import { isDeepStrictEqual } from 'node:util';
import { homedir } from 'node:os';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { FIRST_PARTY_PROVIDER } from '../../../scripts/account-usage.mjs';
import { defaultAccounts, parseAccounts } from '../../../scripts/session.mjs';

export class InputError extends Error {}
const fail = (message) => { throw new InputError(message); };

const int = (name, min, max = Infinity) => (value) => {
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  return n >= min && n <= max ? n : fail(`${name} must be an integer from ${min}${max < Infinity ? ` to ${max}` : ''}: ${value}`);
};
const oneOf = (name, ...allowed) => (value) => allowed.includes(value) ? value : fail(`${name} must be ${allowed.join(' or ')}: ${value}`);
const text = (name) => (value) => value.trim() ? value.trim() : fail(`${name} must not be empty`);

// `none`, or `<name>=<count>[:<stage>+<stage>…]`, comma-separated → [{ name, count, stages }]; no stage list is every stage.
const STAGES = ['refine', 'implement', 'review', 'merge'];
function parseSlots(value) {
  if (value === 'none') return value;
  const slots = value.split(',').map((item) => {
    const m = /^([^=:]*)=([^:]*)(?::(.*))?$/.exec(item.trim()) ?? fail(`slots entry must be <name>=<count>[:<stage>+<stage>…]: ${item}`);
    const [, name, count, stages] = m;
    if (!/^[a-z0-9-]{1,32}$/.test(name)) fail(`slots name must be 1-32 lower-case letters, digits or -: ${name}`);
    if (!/^\d+$/.test(count) || Number(count) < 1) fail(`slots count of ${name} must be an integer of at least 1: ${count}`);
    const list = stages === undefined ? STAGES : stages.split('+');
    for (const stage of list) if (!STAGES.includes(stage)) fail(`slots stage of ${name} must be ${STAGES.join(', ')}: ${stage}`);
    return { name, count: Number(count), stages: list };
  });
  if (new Set(slots.map((x) => x.name)).size !== slots.length) fail(`slots has a duplicate name: ${value}`);
  return slots;
}
const costAlert = (v) => (v === 'off' ? v : /^\d+(\.\d+)?$/.test(v) && Number(v) > 1 ? Number(v) : fail(`cost_alert must be off or a number greater than 1: ${v}`));

const home = (env) => env.HOME || homedir();

const reviewSettings = [
  { key: 'codex_usage_cap', env: 'DEV_BATCH_CODEX_USAGE_CAP', default: (_env, values) => values.usage_cap ?? 80, parse: int('codex_usage_cap', 1, 100) },
  { key: 'review_usage_cap', env: 'DEV_BATCH_REVIEW_USAGE_CAP', default: (_env, values) => values.usage_cap, parse: int('review_usage_cap', 1, 100) },
  { key: 'review_long_round', env: 'DEV_BATCH_REVIEW_LONG_ROUND', default: 5, parse: int('review_long_round', 1, Number.MAX_SAFE_INTEGER) },
  { key: 'review_long_reopens', env: 'DEV_BATCH_REVIEW_LONG_REOPENS', default: 2, parse: int('review_long_reopens', 1, Number.MAX_SAFE_INTEGER) },
];

/** Every §8 key. `default` may be a function of the environment. */
export const SETTINGS = [
  { key: 'first_party_provider', env: 'DEV_BATCH_FIRST_PARTY_PROVIDER', default: FIRST_PARTY_PROVIDER, parse: text('first_party_provider') },
  { key: 'cap', env: 'DEV_BATCH_CAP', default: 4, parse: int('cap', 1) },
  { key: 'usage_cap', env: 'DEV_BATCH_USAGE_CAP', default: 80, parse: int('usage_cap', 1, 100) },
  { key: 'account_order', env: 'DEV_BATCH_ACCOUNT_ORDER', default: 'usage', parse: oneOf('account_order', 'usage', 'pool') },
  { key: 'coordinator_failover', env: 'DEV_BATCH_COORDINATOR_FAILOVER', default: 'off', parse: oneOf('coordinator_failover', 'off', 'on') },
  ...reviewSettings,
  { key: 'accounts', env: 'DEV_BATCH_ACCOUNTS', default: defaultAccounts, parse: parseAccounts },
  { key: 'merge', env: 'DEV_BATCH_MERGE', default: 'auto', parse: oneOf('merge', 'auto', 'off') },
  { key: 'impl', env: 'DEV_BATCH_IMPL', default: 'claude', parse: oneOf('impl', 'claude', 'codex') },
  { key: 'reviewer', env: 'DEV_BATCH_REVIEWER', default: 'codex', parse: oneOf('reviewer', 'codex', 'claude') },
  { key: 'fixer', env: 'DEV_BATCH_FIXER', default: 'claude', parse: oneOf('fixer', 'codex', 'claude') },
  { key: 'rounds', env: 'DEV_BATCH_ROUNDS', default: 10, parse: int('rounds', 1) },
  { key: 'model', env: 'DEV_BATCH_MODEL', default: 'opus', parse: text('model') },
  { key: 'effort', env: 'DEV_BATCH_EFFORT', default: 'xhigh', parse: text('effort') },
  ...['impl_model', 'impl_effort', 'reviewer_model', 'reviewer_effort', 'fixer_model', 'fixer_effort']
    .map((key) => ({ key, env: `DEV_BATCH_${key.toUpperCase()}`, default: null, parse: text(key) })),
  ...['impl_profile', 'reviewer_profile', 'fixer_profile'] // A Codex profile for the role. `none` clears it.
    .map((key) => ({ key, env: `DEV_BATCH_${key.toUpperCase()}`, default: null,
      parse: (v) => v === 'none' ? null : parseProfile(v, key) })),
  { key: LIMIT, env: 'DEV_BATCH_MODEL_AUTO_COMPACT_TOKEN_LIMIT', default: DEFAULT_LIMIT, parse: integerLimit },
  { key: 'autocompact', env: 'DEV_BATCH_AUTOCOMPACT', default: claudeCompaction().window,
    parse: (v) => { claudeCompaction(v); return v; } },
  { key: 'abbr', env: 'DEV_BATCH_ABBR', default: null, parse: (v) => /^[a-z0-9]{1,8}$/i.test(v) ? v : fail(`abbr must be 1-8 letters or digits: ${v}`) },
  { key: 'mcp', env: 'DEV_BATCH_MCP', default: 'none',
    parse: (v) => v === 'none' || v === 'inherit' || /\.json$/.test(v) && !v.split('/').includes('..') ? v : fail(`mcp must be none, inherit or a path to a .json file: ${v}`) },
  { key: 'slots', env: 'DEV_BATCH_SLOTS', default: 'none', parse: parseSlots },
  { key: 'cost_alert', env: 'DEV_BATCH_COST_ALERT', default: 'off', parse: costAlert },
];

export const BATCH_ALIASES = aliasesFor('dev-batch');
// #201: a batch's Claude role account lists, kept in `roleAccounts`, shown and set only by `config`.
export const ROLE_ACCOUNT_KEYS = ['impl_accounts', 'reviewer_accounts', 'fixer_accounts'];
const roleOf = (key) => key.slice(0, -'_accounts'.length);
export const roleAccountSettings = (s) => Object.fromEntries(ROLE_ACCOUNT_KEYS.map((key) => [key, s.roleAccounts?.[roleOf(key)] ?? null]));
// #201 D1: a recorded source wins; otherwise inferred on read, so a write leaves a batch saved before #201 as it was.
const roleSource = (s, key) => s.sources?.[key] ?? (s.roleAccounts?.[roleOf(key)] ? 'stored' : 'default');
export const roleAccountSources = (s) => Object.fromEntries(ROLE_ACCOUNT_KEYS.map((key) => [key, roleSource(s, key)]));
const envName = (key) => `DEV_BATCH_${key.toUpperCase()}`;
export const BATCH_ENV_ALIASES = Object.fromEntries(Object.entries(BATCH_ALIASES).map(([old, key]) => [envName(old), envName(key)]));

export function savedSettings(stored) {
  function migrate(input) {
    const result = { ...input };
    for (const [old, key] of Object.entries(BATCH_ALIASES)) {
      if (!Object.hasOwn(input, old)) continue;
      if (Object.hasOwn(input, key) && !isDeepStrictEqual(input[old], input[key])) fail(`saved batch: conflicting values for ${old} and ${key}`);
      result[key] = input[old];
      delete result[old];
    }
    return result;
  }
  const values = { impl: 'claude', ...migrate(stored), sources: migrate(stored.sources ?? {}) };
  if (stored.account_order === undefined) {
    values.account_order = 'usage';
    values.sources.account_order = 'default';
  }
  if (stored.coordinator_failover === undefined) {
    values.coordinator_failover = 'off';
    values.sources.coordinator_failover = 'default';
  }
  if (values[LIMIT] == null) {
    values[LIMIT] = DEFAULT_LIMIT;
    values.sources[LIMIT] = 'default';
  }
  if (values.autocompact == null || (values.autocompact === '300k' && values.sources.autocompact === 'default')) {
    values.autocompact = claudeCompaction().window;
    values.sources.autocompact = 'default';
  }
  for (const { key, default: dflt, parse } of reviewSettings) {
    if (Object.hasOwn(stored, key)) values[key] = parse(stored[key]);
    else {
      values[key] = typeof dflt === 'function' ? dflt({}, values) : dflt;
      values.sources[key] = 'default';
    }
  }
  return values;
}

// For one release a running pre-upgrade loop can still read its role choices after a settings write.
export function settingsForDisk(settings) {
  function withAliases(fields) {
    const result = { ...fields };
    for (const [old, key] of Object.entries(BATCH_ALIASES)) {
      if (Object.hasOwn(fields, key)) result[old] = fields[key];
    }
    return result;
  }
  return { ...withAliases(settings), sources: withAliases(settings.sources ?? {}) };
}

export function stageModels(s, stage) {
  if (stage !== 'implement') return { model: s.model, effort: s.effort };
  return {
    model: s.impl_model ?? (s.impl === 'codex' ? null : s.model),
    effort: s.impl_effort ?? (s.impl === 'codex' ? null : s.effort),
  };
}

export function stageCompaction(s, onCodex) {
  const source = s.sources?.[LIMIT];
  if (onCodex) {
    if (source === 'default') return {};
    return source === 'shared' ? { preset: s[LIMIT] } : { stage: s[LIMIT] };
  }
  // At the same precedence the existing Claude-specific spelling wins.
  const ranks = { default: 0, shared: 1, file: 2, environment: 3, argument: 4, config: 5 };
  const legacy = s.sources?.autocompact;
  const useLegacy = s.autocompact != null && legacy !== 'default' && (ranks[legacy] ?? 2) >= (ranks[source] ?? 2);
  return claudeCompaction(useLegacy ? s.autocompact : s[LIMIT]);
}

// The review session inherits the batch snapshot, including its choice to use a CLI default.
export function reviewEnvironment(s, stage, abbr) {
  if (stage !== 'review') return {};
  const codex = stageCompaction(s, true);
  const env = { DEV_REVIEW_PR_CODEX_USAGE_CAP: String(s.codex_usage_cap ?? s.usage_cap ?? 80), DEV_REVIEW_PR_BATCH_PRESET: String(codex.preset ?? '') };
  if (abbr) env.DEV_REVIEW_PR_ABBR = abbr;
  if (codex.stage != null) env.DEV_REVIEW_PR_MODEL_AUTO_COMPACT_TOKEN_LIMIT = String(codex.stage);
  if (codex.stage != null || (s.autocompact != null && s.sources?.autocompact !== 'default')) {
    env.DEV_REVIEW_PR_CLAUDE_AUTOCOMPACT = String(stageCompaction(s, false).requested);
  }
  for (const role of ['fixer', 'reviewer']) {
    for (const field of ['model', 'effort', 'profile']) {
      const key = `${role}_${field}`;
      env[`DEV_REVIEW_PR_${key.toUpperCase()}`] = profileArgument(s[key]) ?? '';
    }
  }
  return env;
}

// Review phases run in the outer Claude session's account. Apply each active Claude role's allowlist.
const stageRoles = { implement: ['impl'], review: ['reviewer', 'fixer'] };
export function stageAccounts(s, stage, pool) {
  const roles = stageRoles[stage] ?? [];
  return pool.filter(({ alias }) => roles.every((role) => s[role] !== 'claude' || !s.roleAccounts?.[role] || s.roleAccounts[role].includes(alias)));
}

// #201 D5: name what fixes it: `config` edits the batch's `<role>_accounts`, `init` reads the shared `roles.<role>.accounts`.
export function validateStageAccounts(s, configKeys = false) {
  for (const [stage, roles] of Object.entries(stageRoles)) {
    if (stageAccounts(s, stage, s.accounts).length) continue;
    const lists = roles.filter((role) => s[role] === 'claude' && s.roleAccounts?.[role])
      .map((role) => configKeys ? `${role}_accounts` : `roles.${role}.accounts`);
    fail(`${stage}: no batch account satisfies ${lists.join(' and ')}`);
  }
}

const SUBS = ['status', 'init', 'add', 'rm', 'pause', 'resume', 'config', 'clear', 'handover', 'takeover', 'setup'];
// #56: `checkout=owner/repo=<dir>` and `repo_abbr=owner/repo=<abbr>` name a repository's checkout and abbreviation (D4, D5).
const SUB_KEYS = ['src', 'label', 'milestone', 'pos', 'deps', 'task', 'stop', 'acct', 'session', 'force', 'apply', 'confirm', 'checkout', 'repo_abbr'];
const KEYS = new Set([...SETTINGS.map((s) => s.key), ...SUB_KEYS, ...Object.keys(BATCH_ALIASES)]);
const CONFIG_WORDS = new Set(['from', 'model_effort', ...ROLE_ACCOUNT_KEYS]);

function invocationWords(input) {
  // #201: a role list quoted as a whole word reads `\"` as `"` and `\\` as `\`, so an alias can hold a space and a `"`.
  return [...input.matchAll(/(?<!\S)((?:impl|reviewer|fixer)_accounts)="((?:[^"\\]|\\[\s\S])*)"(?!\S)|([^\s="]+)=(?:"([^"]*)"|(\S*))|(\S+)/g)]
    .map((m) => m[1] ? { key: m[1], value: m[2].replace(/\\(["\\])/g, '$1'), hasValue: true }
      : m[3] === undefined ? { key: m[6], hasValue: false } : { key: m[3], value: m[4] ?? m[5], hasValue: true });
}

/** The skill passes invocation text. A direct config preview can pass shell arguments with spaces in their values. */
export function parseInvocation(input) {
  const words = Array.isArray(input) ? input.map((word) => {
    const eq = word.indexOf('=');
    return eq < 0 ? { key: word, hasValue: false } : { key: word.slice(0, eq), value: word.slice(eq + 1), hasValue: true };
  }) : invocationWords(input);
  let sub = 'status';
  if (words.length && !words[0].hasValue) {
    sub = words.shift().key;
    if (!SUBS.includes(sub)) fail(`unknown sub-command "${sub}"; expected one of ${SUBS.join(', ')}`);
  }
  const args = {}; let extra = null;
  for (const { key, value, hasValue } of words) {
    if (!hasValue) fail(`expected key=value, got "${key}"`);
    if (key === 'extra') extra = value;
    else if (KEYS.has(key) || (sub === 'config' && CONFIG_WORDS.has(key))) args[key] = value;
    else fail(`unknown key "${key}"`);
  }
  return { sub, args: normalizeAliases(args, BATCH_ALIASES, 'invocation'), extra };
}

/** args (strings from the invocation) > env > skill section > shared settings > default. Returns parsed values, where each came from, and warnings. */
export function resolveSettings(args, env, file = {}, shared = {}) {
  args = normalizeAliases(args, BATCH_ALIASES, 'invocation');
  env = normalizeAliases(env, BATCH_ENV_ALIASES, 'environment');
  const values = {}; const sources = {}; const warnings = [];
  for (const { key, env: name, default: dflt, parse } of SETTINGS) {
    const fileSource = Object.hasOwn(file, key) ? 'file' : 'shared';
    // SETTINGS resolves each role's agent before its model, effort and profile.
    const configured = fileSource === 'file' ? file[key] : sharedSetting(shared, key, values);
    let fileValue;
    if (configured !== undefined) {
      try { fileValue = parse(key === 'accounts' ? JSON.stringify(configured) : key.endsWith('_profile') ? configured : String(configured), env); }
      catch (error) { fail(`${settingsPath(env)}: dev-batch.${key}: ${error.message}`); }
    }
    const [raw, source] = args[key] !== undefined ? [args[key], 'argument']
      : env[name] !== undefined && env[name] !== '' ? [env[name], 'environment']
      : fileValue !== undefined ? [undefined, fileSource] : [undefined, 'default'];
    try {
      if (source === 'file' || source === 'shared') values[key] = fileValue;
      else if (source === 'environment' && key === 'accounts') {
        values[key] = parseAccounts(raw, env, declaredAliases(shared.accounts), 'dev-batch');
      } else if (raw !== undefined) values[key] = parse(key.endsWith('_profile') ? raw : String(raw), env);
      else values[key] = typeof dflt === 'function' ? dflt(env, values) : dflt;
    } catch (error) {
      fail(source === 'environment' ? `${name}: ${error.message}` : error.message);
    }
    sources[key] = source;
  }
  for (const role of ['impl', 'reviewer', 'fixer']) // #103: a profile only for a role on Codex
    if (values[`${role}_profile`] && values[role] !== 'codex') {
      const key = [`${role}_profile`, role].find((k) => ['file', 'shared'].includes(sources[k]));
      const path = sources[key] === 'shared' ? `roles.${role}.${key === role ? 'agent' : 'profile'}` : `dev-batch.${key}`;
      const location = key ? `${settingsPath(env)}: ${path}: ` : '';
      fail(`${location}${role}_profile needs ${role}=codex: ${role} is ${values[role]}`);
    }
  if (env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) warnings.push('Managed children use their resolved window. CLAUDE_CODE_AUTO_COMPACT_WINDOW applies to the parent.');
  values.roleAccounts = {};
  for (const key of ROLE_ACCOUNT_KEYS) {
    if (!shared[key]) continue;
    values.roleAccounts[roleOf(key)] = shared[key];
    sources[key] = 'shared';
  }
  return { values, sources, warnings };
}

// #201 D4: `none`, or distinct aliases of the batch pool separated by commas.
function roleAccountList(value, key, pool) {
  if (value === 'none') return null;
  const aliases = value.split(',');
  if (!aliases.every((alias) => pool.some((a) => a.alias === alias))) {
    fail(`${key} must be none or aliases of the batch pool (${pool.map((a) => a.alias).join(', ')}) separated by commas: ${value}`);
  }
  if (new Set(aliases).size !== aliases.length) fail(`${key} repeats an alias: ${value}`);
  return aliases;
}

// Preview and apply the same edits to the batch snapshot. Only inherited role fields follow an agent change.
export function resolveConfig(saved, args, env, file = {}, shared = {}, fromFile = false) {
  const stored = {};
  const changed = new Set(Object.keys(args));
  const agents = fromFile ? { ...saved, ...shared, ...file, ...args } : args;
  if (fromFile) {
    for (const { key } of SETTINGS) {
      if (key !== 'abbr' && (Object.hasOwn(file, key) || sharedSetting(shared, key, agents) !== undefined)) changed.add(key);
    }
  }
  for (const role of ['impl', 'reviewer', 'fixer']) {
    if (!changed.has(role)) stored[role] = saved[role] ?? 'none';
    const profile = `${role}_profile`;
    if (!changed.has(profile)) stored[profile] = saved[profile] ?? 'none';
    if (!changed.has(role) || agents[role] === saved[role]) continue;
    for (const field of ['model', 'effort', 'profile']) {
      const key = `${role}_${field}`;
      const source = saved.sources?.[key];
      const inherited = source === 'shared' || (source === 'default' && sharedSetting(shared, key, agents) !== undefined);
      if (!changed.has(key) && inherited) {
        delete stored[key];
        changed.add(key);
      }
    }
  }
  // An existing batch keeps its saved account pool unless this edit supplies accounts.
  const configEnv = fromFile ? Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('DEV_BATCH_')))
    : { ...env, DEV_BATCH_ACCOUNTS: undefined };
  const resolved = resolveSettings({ ...stored, ...args }, configEnv, file, shared);
  for (const { key } of SETTINGS) {
    if (changed.has(key)) continue;
    if (!(key in stored)) resolved.values[key] = saved[key] ?? null;
    resolved.sources[key] = !fromFile && key in stored ? 'stored' : saved.sources?.[key] ?? 'stored';
  }
  // #201: the batch keeps its role lists; an edit is checked against the pool and agents after this edit (D2, D3).
  resolved.values.roleAccounts = { ...saved.roleAccounts };
  for (const key of ROLE_ACCOUNT_KEYS) {
    const role = roleOf(key);
    resolved.sources[key] = args[key] === undefined ? roleSource(saved, key) : 'config';
    if (args[key] === undefined) {
      if (fromFile && shared[key]) {
        resolved.values.roleAccounts[role] = shared[key];
        resolved.sources[key] = 'shared';
        changed.add(key);
      }
      continue;
    }
    const list = roleAccountList(args[key], key, resolved.values.accounts);
    if (!list) delete resolved.values.roleAccounts[role];
    else if (resolved.values[role] !== 'claude') fail(`${key} requires ${role}=claude: ${role} is ${resolved.values[role]}`);
    else resolved.values.roleAccounts[role] = list;
  }
  for (const key of ['review_usage_cap', 'codex_usage_cap']) {
    if (changed.has('usage_cap') && !changed.has(key) && saved.sources?.[key] === 'default') {
      resolved.values[key] = resolved.values.usage_cap;
      resolved.sources[key] = 'default';
      changed.add(key);
    }
  }
  if (!fromFile) return { ...resolved, changed: [...changed] };

  const before = { ...saved, ...roleAccountSettings(saved) };
  const after = { ...resolved.values, ...roleAccountSettings(resolved.values) };
  const previousSources = { ...saved.sources, ...roleAccountSources(saved) };
  const changes = [];
  for (const key of changed) {
    const previous = before[key] ?? null;
    if (!Object.hasOwn(args, key) && isDeepStrictEqual(previous, after[key])) {
      resolved.sources[key] = previousSources[key] ?? 'stored';
      continue;
    }
    if (Object.hasOwn(args, key)) resolved.sources[key] = 'config';
    changes.push({ key, saved: previous, value: after[key], source: resolved.sources[key] });
  }
  return { ...resolved, changes, changed: changes.map(({ key }) => key) };
}

/** Initials of the hyphen/underscore/dot-separated words; one word gives its first two letters. */
export function deriveAbbr(repoName) {
  const words = repoName.toLowerCase().split(/[-_.]+/).filter(Boolean);
  return words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '').slice(0, 2);
}

export const srcKey = ({ kind, number, id }) =>
  kind === 'issue' ? `i${number}` : kind === 'discussion' ? `d${number}` : kind === 'comment' ? `c${id}` : fail(`unknown source kind: ${kind}`);

export const batchStateRoot = (env) => join(env.XDG_STATE_HOME || join(home(env), '.local', 'state'), 'dev-batch');
export const repoStateDir = ({ owner, repo }, env) => join(batchStateRoot(env), owner, repo);
export const stateDir = ({ owner, repo, src }, env) => join(repoStateDir({ owner, repo }, env), srcKey(src));

export function batchDirectories(root) {
  function children(dir) {
    try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)); }
    catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  }
  return children(root).flatMap(children).flatMap(children);
}

const opt = (value, label = value) => ({ value, label });
const modelEffort = ({ values }) => [opt(`${values.model} ${values.effort}`, `${values.model} · ${values.effort}`),
  opt(`${values.model} high`, `${values.model} · high`)].filter((o, i, all) => all.findIndex((x) => x.value === o.value) === i);

/**
 * The one ask round (§6): questions for what is still missing, recommended first, at most 4.
 * A value given as an argument is not asked again. context: { args, candidates, accounts, batches, foreignLease }.
 */
export function askQuestions(sub, resolved, context = {}) {
  const args = context.args ?? {};
  if (args.confirm === 'no') {
    if (sub === 'init' && args.src === undefined) fail('init needs src= when confirm=no skips the questions');
    return [];
  }
  const { values, sources } = resolved;
  const missing = (...keys) => keys.every((k) => args[k] === undefined);
  const q = [];
  if (sub === 'init') {
    const settingsText = SETTINGS.filter((s) => !['cap', 'merge', 'model', 'effort'].includes(s.key))
      .map((s) => `${s.key}=${JSON.stringify(values[s.key])} (${sources[s.key]})`).join(', ');
    if (missing('src')) q.push({ key: 'src', question: `Which issue or discussion is the source? Other settings: ${settingsText}`, options: context.candidates ?? [] });
    if (missing('merge')) {
      const options = [opt('auto', 'auto (merge under your authorization)'), opt('off', 'off (you merge by hand)')];
      if (sources.merge === 'file' && values.merge === 'off') options.reverse();
      q.push({ key: 'merge', question: 'Merge approval-eligible PRs automatically?', options });
    }
    if (missing('cap')) {
      const caps = sources.cap === 'file' ? new Set([String(values.cap), '4', '2', '6']) : ['4', '2', '6'];
      q.push({ key: 'cap', question: 'How many worker sessions at once?', options: [...caps].slice(0, 3).map((v) => opt(v)) });
    }
    if (missing('model', 'effort')) q.push({ key: 'model_effort', question: 'Model and effort for every session?', options: modelEffort(resolved) });
    if (q.length && q[0].key !== 'src') q[0].question += ` Other settings: ${settingsText}`;
  } else if (sub === 'add') {
    if (missing('src')) q.push({ key: 'src', question: 'Which issues to add?', options: context.candidates ?? [] });
    if (missing('pos')) q.push({ key: 'pos', question: 'Where do they go?', options: [opt('end'), opt('top'), opt('after', 'after a row')] });
    if (missing('deps')) q.push({ key: 'deps', question: 'Dependencies for the new rows?', options: [opt('analyse'), opt('none')] });
  } else if (sub === 'rm') {
    if (missing('task')) q.push({ key: 'task', question: 'Which row to remove?', options: context.candidates ?? [] });
    if (missing('stop')) q.push({ key: 'stop', question: 'Stop its running session?', options: [opt('no'), opt('yes')] });
  } else if (sub === 'config') {
    if (!Object.keys(args).some((k) => SETTINGS.some((s) => s.key === k) || CONFIG_WORDS.has(k))) {
      const keep = (key, alternatives) => ({ key, question: `${key} (now ${values[key]}, ${sources[key]})?`, options: [opt('keep', `keep ${values[key]}`), ...alternatives.map((v) => opt(v))] });
      q.push(keep('cap', ['2', '6']), keep('usage_cap', ['70', '90']), keep('merge', [values.merge === 'auto' ? 'off' : 'auto']),
        { key: 'model_effort', question: `model · effort (now ${values.model} · ${values.effort})?`, options: [opt('keep', 'keep'), ...modelEffort(resolved)] });
    }
  } else if (sub === 'takeover') {
    if (missing('src', 'session') && (context.batches?.length ?? 0) > 1) q.push({ key: 'src', question: 'Take over which batch?', options: context.batches });
    if (missing('force') && context.foreignLease) q.push({ key: 'force', question: 'The lease belongs to another host. Take it anyway?', options: [opt('no'), opt('yes')] });
  } else if (sub === 'setup') {
    if (missing('acct')) q.push({ key: 'acct', question: 'Which accounts?', options: [opt('all', 'all configured'), opt('this', 'this one')] });
    if (missing('apply')) q.push({ key: 'apply', question: 'Write the changes or only show them?', options: [opt('no', 'show only'), opt('yes', 'write')] });
  }
  return q.slice(0, 4);
}
