// The timer's Python entry point consumes the same key and type inventory.
// Keep comment parsing and path resolution in sync with read_settings_document in plugins/dev-skills/skills/dev-clean/scripts/dev_clean.py.
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { claudeCompaction } from './compaction.mjs';

const schema = JSON.parse(readFileSync(new URL('./settings-schema.json', import.meta.url), 'utf8'));

export function expandHome(path, env = process.env) {
  return path === '~' || path.startsWith('~/') ? join(env.HOME || homedir(), path.slice(1)) : path;
}

export function settingsPath(env = process.env) {
  if (env.DEV_SKILLS_CONFIG === '') return '';
  if (env.DEV_SKILLS_CONFIG != null) return resolve(expandHome(env.DEV_SKILLS_CONFIG, env));
  return resolve(expandHome(env.XDG_CONFIG_HOME || '~/.config', env), 'gitmunk', 'dev-skills.json');
}

// Replace comments with whitespace so tokens on either side cannot merge.
function stripComments(text, fail) {
  let result = '', start = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') { i++; continue; }
    if (text[i] === '"') quoted = !quoted;
    if (quoted || text[i] !== '/') continue;
    const next = text[i + 1];
    if (next !== '/' && next !== '*') continue;
    result += text.slice(start, i) + ' ';
    if (next === '/') {
      while (i + 1 < text.length && !'\r\n'.includes(text[i + 1])) i++;
    } else {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) fail('invalid JSON (unterminated block comment)');
      i = end + 1;
    }
    start = i + 1;
  }
  return result + text.slice(start);
}

export function aliasesFor(skill) {
  return Object.fromEntries(Object.entries(schema[skill]).filter(([, rule]) => rule.aliasFor).map(([old, rule]) => [old, rule.aliasFor]));
}

// Normalize each input layer independently so a higher-priority override can use the new spelling.
export function normalizeAliases(input, aliases, label, warn = console.error) {
  const result = { ...input };
  for (const [old, key] of Object.entries(aliases)) {
    if (!Object.hasOwn(input, old)) continue;
    if (Object.hasOwn(input, key)) throw new SettingsError(`${label}: specify only one of ${old} and ${key}`);
    warn(`${label}: ${old} is deprecated for one release. Use ${key}.`);
    result[key] = input[old];
    delete result[old];
  }
  return result;
}

export function roleDefaults(settings, roles) {
  const values = {};
  for (const role of roles) {
    for (const [field, value] of Object.entries(settings.roles?.[role] ?? {})) {
      values[field === 'agent' ? role : `${role}_${field}`] = value;
    }
  }
  return values;
}

// Flattened role fields belong to their declared agent. Roles without an agent apply to either provider.
export function sharedSetting(defaults, key, agents) {
  const [role, field] = key.split('_');
  if (field && defaults[role] && defaults[role] !== agents[role]) return undefined;
  return defaults[key];
}

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v) => typeof v === 'string' && v.length > 0;

const profileName = (name) => typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(name);
const profileList = (value) => Array.isArray(value) && value.length > 0 && value.every(profileName) && new Set(value).size === value.length;

// An encoded singleton preserves the difference between a list and a fixed route across a CLI or environment boundary.
export function parseProfile(value, key, single = profileName) {
  if (typeof value === 'string' && value.startsWith('[')) {
    try { value = JSON.parse(value); } catch { value = null; }
  } else if (typeof value === 'string' && value.includes(',')) value = value.split(',');
  if (profileList(value) || (typeof value === 'string' && single(value))) return value;
  throw new Error(`${key} must be none or 1-64 letters, digits, _ or - per profile, with distinct names in a nonempty list`);
}

export function profileArgument(value) {
  return Array.isArray(value) ? (value.length === 1 ? JSON.stringify(value) : value.join(',')) : value;
}

export function declaredAliases(pool = []) {
  return new Set(pool.map((a, i) => a.alias ?? `A${i + 1}`));
}

function isDirectory(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

export function accountDirectoryError(items, declared, base, skill) {
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const alias = declared.has(item);
    if (!alias && (item.includes('/') || item.startsWith('~') || isDirectory(resolve(base, item)))) continue;
    const entry = JSON.stringify(item);
    const hint = `Use { "alias": ${entry}, "dir": "<config dir>" } to name an account`;
    if (alias) {
      const roleHint = skill === 'dev-batch' ? ", or select this alias in a role's accounts list" : '';
      return `${entry} is a declared account alias. ${hint}${roleHint}`;
    }
    return `no directory named ${entry} in ${base}. ${hint}`;
  }
}

function accounts(value) {
  if (!Array.isArray(value) || !value.length) return false;
  const aliases = new Set(), dirs = new Set();
  for (const [i, item] of value.entries()) {
    const entry = typeof item === 'string' ? { dir: item } : item;
    if (!object(entry) || !nonempty(entry.dir) || Object.keys(entry).some((k) => !['dir', 'alias'].includes(k))) return false;
    const alias = Object.hasOwn(entry, 'alias') ? entry.alias : `A${i + 1}`;
    if (!nonempty(alias) || aliases.has(alias) || dirs.has(entry.dir)) return false;
    aliases.add(alias);
    dirs.add(entry.dir);
  }
  return true;
}

function valid(rule, value) {
  if (rule.type === 'profile') return profileName(value) || profileList(value);
  if (rule.enum) return rule.enum.includes(value);
  if (rule.pattern) return typeof value === 'string' && new RegExp(rule.pattern).test(value);
  if (rule.type === 'claudeWindow') {
    try { claudeCompaction(value); return true; } catch { return false; }
  }
  if (rule.type === 'aliases') return Array.isArray(value) && value.length > 0 && value.every(nonempty) && new Set(value).size === value.length;
  if (rule.type === 'accounts') return accounts(value);
  if (rule.type === 'cost') return value === 'off' || (Number.isFinite(value) && value > 1);
  if (rule.type === 'integer' || rule.type === 'number') {
    return Number.isFinite(value) && (rule.type !== 'integer' || Number.isSafeInteger(value))
      && (rule.min === undefined || value >= rule.min) && (rule.max === undefined || value <= rule.max);
  }
  return typeof value === rule.type;
}

export class SettingsError extends Error {}

export function readSettings(env = process.env) {
  const path = settingsPath(env);
  if (!path) return {};
  let bytes;
  try { bytes = readFileSync(path); } catch (error) {
    // Only the discovered default may be absent; an explicit selector that names no file is a mistake.
    if (error.code === 'ENOENT' && env.DEV_SKILLS_CONFIG == null) return {};
    if (error.code === 'ENOENT') throw new SettingsError(`${path}: DEV_SKILLS_CONFIG names a settings file that does not exist`);
    throw new SettingsError(`${path}: cannot read settings (${error.code})`);
  }
  const fail = (message) => { throw new SettingsError(`${path}: ${message}`); };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { fail('invalid JSON (expected UTF-8)'); }
  const json = stripComments(text, fail);
  let settings;
  try { settings = JSON.parse(json); } catch { fail('invalid JSON'); }
  if (!object(settings)) fail('expected a JSON object');
  function checkFields(location, fields, rules) {
    if (!object(fields)) fail(`${location} must be an object`);
    for (const [key, value] of Object.entries(fields)) {
      if (!Object.hasOwn(rules, key)) fail(`unknown setting ${location}.${key}`);
      const rule = rules[key];
      if (rule.type === 'accounts' && Array.isArray(value)) {
        const problem = accountDirectoryError(value, declared, dirname(path), location);
        if (problem) fail(`${location}.${key}: ${problem}`);
      }
      if (!valid(rule, value)) fail(`${location}.${key}: expected ${rule.type ?? rule.enum?.join(' or ') ?? rule.pattern}`);
    }
  }

  if ('accounts' in settings && !accounts(settings.accounts)) fail('accounts: expected distinct account aliases and directories');
  const declared = declaredAliases(settings.accounts);
  for (const [skill, section] of Object.entries(settings)) {
    if (!Object.hasOwn(schema, skill)) fail(`unknown section ${skill}`);
    if (skill === 'model_auto_compact_token_limit') {
      if (!valid(schema[skill], section)) fail(`${skill}: expected integer`);
      continue;
    }
    if (skill === 'accounts') continue;
    if (!object(section)) fail(`${skill} must be an object`);
    if (skill === 'roles') {
      for (const [name, role] of Object.entries(section)) {
        if (!schema.roles.names.includes(name)) fail(`unknown role ${name}`);
        checkFields(`roles.${name}`, role, schema.roles.fields);
        if (role.profile && (role.agent === 'claude' || role.accounts)) fail(`roles.${name}.profile requires Codex`);
        if (role.accounts && role.agent === 'codex') fail(`roles.${name}.accounts requires Claude`);
        if (role.accounts?.some((alias) => !declared.has(alias))) fail(`roles.${name}.accounts references an undeclared alias`);
      }
    } else {
      const fields = normalizeAliases(section, aliasesFor(skill), `${path}: ${skill}`);
      checkFields(skill, fields, schema[skill]);
      settings[skill] = fields;
    }
  }
  // Resolve only the file layer, before invocation and environment overrides are mixed in.
  const fromFile = (value) => resolve(dirname(path), expandHome(value, env));
  for (const [location, section] of [
    ['accounts', settings], ['dev-batch.accounts', settings['dev-batch']], ['dev-eval.accounts', settings['dev-eval']],
  ]) {
    if (!section?.accounts) continue;
    section.accounts = section.accounts.map((a) => typeof a === 'string' ? fromFile(a) : { ...a, dir: fromFile(a.dir) });
    if (!accounts(section.accounts)) fail(`${location}: expected distinct account directories`);
  }
  const out = settings['dev-export']?.out;
  if (out) {
    // A trailing slash requests a directory even when it does not exist yet.
    const target = fromFile(out);
    settings['dev-export'].out = out.endsWith('/') ? join(target, '/') : target;
  }
  const root = settings['dev-analyse-rp']?.root;
  if (root) settings['dev-analyse-rp'].root = fromFile(root);
  return settings;
}
