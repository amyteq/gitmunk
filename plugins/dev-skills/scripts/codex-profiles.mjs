import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseProfile } from './settings.mjs';

export const codexHome = (env) => env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
const real = (path) => { try { return realpathSync(path); } catch { return null; } };
const isTable = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The first executable `codex` on PATH after symlinks, and its release directory when it sits where Codex's standalone
// installer puts it, inside the login directory. Codex's sandbox runs its own binary again for every command, so that one
// directory is mounted read-only; only this exact layout qualifies, so no other part of the login is ever exposed.
// As in toolchainDirs, relative and empty PATH components are skipped: they resolve against a working directory that may
// hold PR content, so they never select the CLI that runs outside the worker.
function executableOnPath(name, path) {
  return path.split(':').filter(isAbsolute).map((dir) => real(join(dir, name)))
    .find((file) => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } }) ?? null;
}
export function resolveCodex(path, env) {
  const exe = executableOnPath('codex', path);
  const login = real(codexHome(env));
  const release = exe && dirname(dirname(exe));
  return { exe, release: login && exe?.endsWith('/bin/codex') && dirname(release) === join(login, 'packages/standalone/releases') ? release : null };
}

// Reads the TOML that config.toml holds into null-prototype tables: tables and arrays of tables, dotted and quoted keys,
// strings, numbers, booleans, arrays and inline tables, across lines and comments. A multi-line string or any other value
// kept only as text reads as null and is never passed on; anything unreadable throws, so the phase refuses, not guesses.
export function readToml(text) {
  let at = 0;
  const fail = () => { throw new Error(`unreadable TOML at offset ${at}`); };
  const eat = (pattern) => { pattern.lastIndex = at; const match = pattern.exec(text); if (match) at = pattern.lastIndex; return match; };
  const must = (pattern) => eat(pattern) ?? fail();
  const gap = () => eat(/(?:[ \t\r\n]|#[^\n]*)*/y);
  const space = () => eat(/[ \t]*/y);
  const table = () => Object.create(null);
  const string = () => {
    if (eat(/"""(?:[^"\\]|\\[\s\S]|"(?!""))*"""|'''[\s\S]*?'''/y)) return null;
    const basic = eat(/"((?:[^"\\\n]|\\.)*)"/y);
    if (basic) { try { return JSON.parse(`"${basic[1].replace(/\t/g, '\\t')}"`); } catch { return fail(); } }
    return eat(/'([^'\n]*)'/y)?.[1];
  };
  const key = () => { const parts = []; do {
    space(); let part = string(); if (part === undefined) part = eat(/[A-Za-z0-9_-]+/y)?.[0];
    parts.push(typeof part === 'string' ? part : fail()); space(); } while (eat(/\./y)); return parts; };
  const walk = (from, path) => path.reduce((node, part) => {
    if (!Object.hasOwn(node, part)) node[part] = table();
    const next = Array.isArray(node[part]) ? node[part].at(-1) : node[part];
    return isTable(next) ? next : fail(); }, from);
  const assign = (target, path) => { must(/=/y); space(); walk(target, path.slice(0, -1))[path.at(-1)] = value(); };
  const sequence = (close, item) => { for (;;) { gap(); if (eat(close)) return; item(); gap(); if (!eat(/,/y)) { gap(); must(close); return; } } };
  const value = () => {
    const quoted = string();
    if (quoted !== undefined) return quoted;
    if (eat(/\[/y)) { const list = []; sequence(/\]/y, () => list.push(value())); return list; }
    if (eat(/\{/y)) { const inline = table(); sequence(/\}/y, () => assign(inline, key())); return inline; }
    const word = must(/[^\s,\]}#"']+/y)[0];
    return word === 'true' || word === 'false' ? word === 'true'
      : /^[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?$/.test(word) ? Number(word.replace(/_/g, '')) : null;
  };
  const root = table();
  let current = root;
  for (;;) {
    gap();
    if (at >= text.length) return root;
    if (eat(/\[\[/y)) {
      const path = key(); must(/\]\]/y);
      const parent = walk(root, path.slice(0, -1));
      if (!Object.hasOwn(parent, path.at(-1))) parent[path.at(-1)] = [];
      if (!Array.isArray(parent[path.at(-1)])) fail();
      parent[path.at(-1)].push(current = table());
    } else if (eat(/\[/y)) { const path = key(); must(/\]/y); current = walk(root, path); } else assign(current, key());
    space(); eat(/#[^\n]*/y);
    if (at < text.length) must(/\r?\n/y);
  }
}

export const PROFILE_NAME = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|[A-Za-z0-9_-]{1,64})$/;

function isProfileFile(path) {
  try { return statSync(path).isFile(); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return false;
    throw error; // Treat other stat errors like an unreadable profile file and refuse table fallback.
  }
}

export function loadCodexProfile(home, requested) {
  const path = join(home, 'config.toml');
  const unreadableConfig = (file, error) => ({ blocker: `codex-config: ${file} cannot be read (${error.message}), so its model settings cannot be honoured` });
  let config;
  try { config = existsSync(path) ? readToml(readFileSync(path, 'utf8')) : {}; }
  catch (error) { return unreadableConfig(path, error); }
  const name = requested ?? config.profile;
  let profile = {};
  let profileFile;
  if (name !== undefined) {
    const file = typeof name === 'string' && PROFILE_NAME.test(name) ? join(home, `${name}.config.toml`) : null;
    try {
      profileFile = file && isProfileFile(file) ? file : null;
      profile = profileFile ? readToml(readFileSync(profileFile, 'utf8')) : config.profiles?.[name];
    } catch (error) { return unreadableConfig(file ?? path, error); }
    if (!isTable(profile)) {
      const key = typeof name === 'string' && /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
      const fileStatus = file ? `no profile at ${file}` : 'invalid name for NAME.config.toml';
      return { blocker: `codex-profile: ${fileStatus} and no [profiles.${key}] in ${path}` };
    }
  }
  return { path, name, config, profile, profileFile };
}

/** Classify from the same named file/table and effective provider as the launcher. */
export function profileRoutes(names, home, { batch = false } = {}) {
  return names.map(name => {
    const { config, profile, blocker } = loadCodexProfile(home, name);
    if (blocker) throw new Error(blocker);
    const provider = Object.hasOwn(profile, 'model_provider') ? profile.model_provider : config.model_provider;
    if (provider !== undefined && (typeof provider !== 'string' || !provider)) throw new Error(`invalid model_provider for profile ${name}`);
    const definitions = config.model_providers;
    if (definitions !== undefined && !isTable(definitions)) throw new Error(`invalid model_providers for profile ${name}`);
    const definition = provider === undefined ? undefined : definitions?.[provider];
    // The batch worker overlays provider tables. The review launcher accepts definitions only in config.toml.
    if (batch && profile.model_providers !== undefined && !isTable(profile.model_providers)) throw new Error(`invalid model_providers for profile ${name}`);
    const override = batch && provider !== undefined ? profile.model_providers?.[provider] : undefined;
    for (const table of [definition, override]) {
      if (table !== undefined && !isTable(table)) throw new Error(`invalid provider definition for profile ${name}`);
    }
    const key = override && Object.hasOwn(override, 'env_key') ? override.env_key : definition?.env_key;
    if (key !== undefined && (typeof key !== 'string' || !key)) throw new Error(`invalid env_key for profile ${name}`);
    return { name, metered: key !== undefined };
  });
}

const reader = fileURLToPath(new URL('./codex-usage.py', import.meta.url));
const validWindow = w => Number.isFinite(w?.usedPercent) && w.usedPercent >= 0
  && (w.resetsAt == null || (Number.isSafeInteger(w.resetsAt) && w.resetsAt >= 0 && w.resetsAt <= 8.64e12));

function validReading(reading) {
  if (!isTable(reading)) return false;
  if (Object.hasOwn(reading, 'error')) {
    return typeof reading.error === 'string' && reading.error.length > 0
      && reading.windows === undefined && reading.rateLimitReachedType == null;
  }
  return (reading.rateLimitReachedType == null || typeof reading.rateLimitReachedType === 'string')
    && Array.isArray(reading.windows) && (reading.windows.length > 0 || !!reading.rateLimitReachedType)
    && reading.windows.every(validWindow);
}

export function readCodexUsage(executable, env = process.env, now = Date.now(), timeout = 5000) {
  const at = new Date(now).toISOString();
  if (!executable) return { at, error: 'Codex executable unavailable' };
  const python = executableOnPath('python3', env.PATH ?? '');
  if (!python) return { at, error: 'Python reader unavailable' };
  const r = spawnSync(python, ['-I', reader, executable, String(timeout)], {
    env, cwd: codexHome(env), stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: timeout + 1500, maxBuffer: 1024 * 1024,
  });
  if (r.error) return { at, error: r.error.code === 'ETIMEDOUT' ? 'timeout' : 'reader unavailable' };
  if (r.status !== 0) return { at, error: ({ 2: 'timeout', 3: 'malformed answer' })[r.status] ?? 'app-server read failed' };
  try {
    const { rateLimits, rateLimitsByLimitId } = JSON.parse(r.stdout);
    if (rateLimitsByLimitId != null && !isTable(rateLimitsByLimitId)) throw new Error();
    const snapshots = Object.entries(rateLimitsByLimitId ?? {});
    if (!snapshots.some(([id]) => id === (rateLimits?.limitId ?? 'codex')) && rateLimits) snapshots.push([rateLimits.limitId ?? 'codex', rateLimits]);
    const windows = [];
    let rateLimitReachedType = null;
    for (const [id, snapshot] of snapshots) {
      if (!isTable(snapshot)) throw new Error();
      if (snapshot.rateLimitReachedType != null && typeof snapshot.rateLimitReachedType !== 'string') throw new Error();
      rateLimitReachedType ||= snapshot.rateLimitReachedType || null;
      for (const key of ['primary', 'secondary']) {
        const window = snapshot[key];
        if (window == null) continue;
        const { usedPercent, resetsAt } = window;
        if (!validWindow(window)) throw new Error();
        windows.push({ name: id === 'codex' ? key : `${id}.${key}`, usedPercent, resetsAt: resetsAt ?? null });
      }
    }
    if (!windows.length && !rateLimitReachedType) throw new Error();
    return { at, windows, rateLimitReachedType };
  } catch { return { at, error: 'malformed answer' }; }
}

const HOUR = 3600000;
function latestReset(reading, cap, fallback) {
  const resets = reading?.windows?.filter(w => w.usedPercent >= cap && w.resetsAt != null).map(w => w.resetsAt * 1000) ?? [];
  return resets.length ? Math.max(...resets) : fallback;
}

export function activeCooling(cooling, now) {
  if (!isTable(cooling) || !Object.values(cooling).every(Number.isFinite)) throw new Error('invalid Codex profile cooling times');
  return Object.fromEntries(Object.entries(cooling).filter(([, until]) => until > now));
}

export function chooseProfile(routes, cap, reading, cooling, now) {
  if (!Array.isArray(routes) || !routes.every(r => typeof r?.metered === 'boolean')) throw new Error('invalid Codex profile list');
  parseProfile(routes.map(r => r.name), 'Codex profile list');
  if (!Number.isInteger(cap) || cap < 1 || cap > 100) throw new Error('invalid codex_usage_cap');
  if (!Number.isFinite(now)) throw new Error('invalid profile choice time');
  const active = activeCooling(cooling, now);
  if (reading != null && !validReading(reading)) throw new Error('invalid Codex usage reading');
  const over = reading?.rateLimitReachedType || reading?.windows?.some(w => w.usedPercent >= cap);
  const until = name => Object.hasOwn(active, name) ? active[name] : 0;
  if (!over) {
    const sub = routes.find(r => !r.metered && until(r.name) <= now);
    if (sub) return { profile: sub.name, reason: reading?.windows ? 'under-cap' : 'no-reading' };
  }
  const meter = routes.find(r => r.metered && until(r.name) <= now);
  if (meter) return { profile: meter.name, reason: 'metered' };
  const reset = over ? latestReset(reading, cap, now + HOUR) : 0;
  return { waitUntil: Math.min(...routes.map(r => Math.max(until(r.name), r.metered ? 0 : reset))) };
}

export function selectProfile(routes, cap, read, cooling, now) {
  const usage = routes.some(r => !r.metered) ? read() : null;
  return { ...chooseProfile(routes, cap, usage, cooling, now), usage: usage ?? { skipped: 'metered-only' } };
}

export const RATE_LIMIT = /\b(?:usage[ _-]limit(?:[ _-](?:reached|exceeded))?|rate[ _-]limit(?:ed|[ _-]exceeded)?|too many requests|(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)\s*[:=]?\s*429)\b/i;
export const rateLimitSign = message => typeof message === 'string' && RATE_LIMIT.test(message);
// stderr may also quote the prompt or transcript. Match diagnostic lines and standalone provider errors.
export const LIMIT_DIAGNOSTIC = new RegExp(
  "^(?:(?:\\S+Z\\s+)?error\\b[^\\r\\n]*|you(?:'ve| have)? (?:hit|reached|exceeded) (?:your |the )?|unexpected )?" + RATE_LIMIT.source, 'im');

export function coolUntil(sign, metered, reading, cap, endedAt) {
  if (!(sign || (!metered && reading?.rateLimitReachedType))) return null;
  return latestReset(metered ? null : reading, cap, endedAt + HOUR);
}

export function profileWait(names, cap, until) {
  return `Codex profiles ${names.join(', ')} at cap ${cap}% or cooling until ${new Date(until).toISOString()}`;
}
