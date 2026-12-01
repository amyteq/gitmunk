// The timer's Python entry point consumes the same key and type inventory.
import { readFileSync } from 'node:fs';

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v) => typeof v === 'string' && v.length > 0;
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
  if (rule.enum) return rule.enum.includes(value);
  if (rule.pattern) return typeof value === 'string' && new RegExp(rule.pattern).test(value);
  if (rule.type === 'accounts') return accounts(value);
  if (rule.type === 'cost') return value === 'off' || (Number.isFinite(value) && value > 1);
  if (rule.type === 'integer' || rule.type === 'number') {
    return Number.isFinite(value) && (rule.type !== 'integer' || Number.isSafeInteger(value))
      && value >= rule.min && (rule.max === undefined || value <= rule.max);
  }
  return typeof value === rule.type;
}

export class SettingsError extends Error {}

export function readSettings(env = process.env) {
  const path = env.DEV_SKILLS_CONFIG;
  if (!path) return {};
  let bytes;
  try { bytes = readFileSync(path); } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new SettingsError(`${path}: cannot read settings (${error.code})`);
  }
  let settings;
  try { settings = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
  catch { throw new SettingsError(`${path}: invalid JSON (expected UTF-8)`); }
  const fail = (message) => { throw new SettingsError(`${path}: ${message}`); };
  const schema = JSON.parse(readFileSync(new URL('./settings-schema.json', import.meta.url), 'utf8'));
  if (!object(settings)) fail('expected a JSON object');
  for (const [skill, section] of Object.entries(settings)) {
    if (!Object.hasOwn(schema, skill)) fail(`unknown section ${skill}`);
    if (!object(section)) fail(`${skill} must be an object`);
    for (const [key, value] of Object.entries(section)) {
      if (!Object.hasOwn(schema[skill], key)) fail(`unknown setting ${skill}.${key}`);
      const rule = schema[skill][key];
      if (!valid(rule, value)) fail(`${skill}.${key}: expected ${rule.type ?? rule.enum?.join(' or ') ?? rule.pattern}`);
    }
  }
  return settings;
}
