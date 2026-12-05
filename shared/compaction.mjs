// Child launch settings. Only trusted model metadata reaches the batch worker's CLI entry point below.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_LIMIT = 320000;
export const LIMIT = 'model_auto_compact_token_limit';
const WINDOW = 'model_context_window';

export function integerLimit(value) {
  if ((typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+$/.test(value))) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${LIMIT} must be a safe integer`);
  }
  return Number(value);
}

export function claudeCompaction(requested = DEFAULT_LIMIT) {
  if (requested === 'auto') return { requested, window: 'auto' };
  const kilotokens = typeof requested === 'string' && /^\d+k$/.test(requested);
  const tokens = integerLimit(kilotokens ? Number(requested.slice(0, -1)) * 1000 : requested);
  if (kilotokens && tokens < 100000) throw new Error('autocompact windows in k must be at least 100k');
  if (tokens <= 0) return { requested: tokens, window: null };
  const window = Math.max(100000, tokens);
  return { requested: tokens, window: window % 1000 ? String(window) : `${window / 1000}k` };
}

export function claudeEnvironment(env, compaction) {
  const child = { ...env };
  delete child.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  delete child.DISABLE_COMPACT;
  if (compaction.window === null) child.DISABLE_AUTO_COMPACT = '1';
  else delete child.DISABLE_AUTO_COMPACT;
  return child;
}

function bundledWindow(executable, model, requested, configured, env, timeout) {
  // --bundled reads the catalog compiled into this binary. A plain "debug models" can contact a provider.
  const result = spawnSync(executable, ['debug', 'models', '--bundled'], {
    env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 8 << 20,
  });
  if (result.status !== 0 || result.error) return configured;
  try {
    const entry = JSON.parse(result.stdout).models.find(item => item.slug === model);
    const positive = n => Number.isSafeInteger(n) && n > 0;
    const max = entry?.max_context_window;
    if (configured !== undefined) return positive(max) ? Math.min(configured, max) : configured;
    const standard = entry?.context_window;
    if (!positive(standard)) return positive(max) ? max : undefined;
    return positive(max) && requested > headroom(standard) ? max : standard;
  } catch { return configured; }
}

// Codex 0.174.0 ModelInfo::auto_compact_token_limit uses integer arithmetic.
const headroom = window => Number(BigInt(window) * 9n / 10n);

export function codexCompaction({ base, profile, model, provider, customProvider, baseProviderChanged, executable, stage, preset }, env = process.env, timeout = 3000) {
  const childProvider = provider ?? 'openai';
  const baseProvider = base.model_provider ?? 'openai';
  const sameProvider = !baseProviderChanged && childProvider === baseProvider;
  const sameBase = sameProvider && model === base.model;
  const baseLimit = sameProvider && (base.model == null || sameBase) ? base[LIMIT] : undefined;
  const sameProfile = model === (profile.model ?? base.model) && childProvider === (profile.model_provider ?? baseProvider);
  const value = [stage, profile[LIMIT], preset, baseLimit, DEFAULT_LIMIT]
    .find(candidate => candidate !== undefined);
  if (!Number.isSafeInteger(value)) throw new Error(`${LIMIT} must be an integer`);
  const evidence = { requested: value, contextWindow: null, nativeLimit: null };
  if (value <= 0) return { settings: {}, evidence: { ...evidence, note: 'Smart sizing off. Native Codex may still compact.' } };

  const settings = { [LIMIT]: value };
  const layer = sameProfile && Object.hasOwn(profile, WINDOW) ? profile : sameBase ? base : {};
  const configured = model ? layer[WINDOW] : undefined;
  if (configured !== undefined && (!Number.isSafeInteger(configured) || configured <= 0)) throw new Error(`${WINDOW} must be a positive integer`);
  const window = model && childProvider === 'openai' && !customProvider
    ? bundledWindow(executable, model, value, configured, env, timeout) : configured;
  if (window !== undefined) {
    settings[WINDOW] = window;
    evidence.contextWindow = window;
    evidence.nativeLimit = Math.min(value, headroom(window));
  }
  return { settings, evidence };
}

// The Python supervisor keeps its native TOML/profile checks and uses the same sizing rules as the PR launcher.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(codexCompaction(JSON.parse(readFileSync(0, 'utf8'))))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
