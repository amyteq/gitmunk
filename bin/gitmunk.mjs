#!/usr/bin/env node
// 🐿️ gitmunk installer: npx --allow-git=root github:amyteq/gitmunk
// Shows the selected plugin commands and settings changes before asking for confirmation.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const REPO = 'amyteq/gitmunk';
// The CLI cannot add a catalog that sits at a path inside a repository, so beta is added by the file's URL.
const BETA_CATALOG = 'https://raw.githubusercontent.com/amyteq/gitmunk/develop/channels/beta/.claude-plugin/marketplace.json';
const CHANNELS = ['stable', 'beta'];
const SCOPES = ['user', 'project', 'local'];
const AGENTS = ['claude', 'codex'];
const CALLER_CHOICES = ['claude', 'codex', 'claude,codex', 'none'];
const CALLER_SCOPES = ['project', 'local'];
const GROUPS = ['plugins', 'rules', 'mode', 'sandbox', 'profile'];
const PROFILE_KEYS = ['autoMode', 'model', 'modelSettings', 'cleanupPeriodDays', 'theme', 'autoScrollEnabled',
  'remoteControlAtStartup', 'inputNeededNotifEnabled', 'agentPushNotifEnabled'];
// Stands in for the Codex dev-skills folder until `codex plugin add` has created it.
export const CODEX_ROOT_LATER = '<installed dev-skills folder>';

export const USAGE = `Usage: npx --allow-git=root github:amyteq/gitmunk [options]

Install the gitmunk plugins for Claude Code and Codex. Without --yes it asks
for your choices, shows every step and asks once before it changes anything.

Options:
  --channel stable|beta       stable: gitmunk at main (default); beta: gitmunk-beta at develop
  --scope user|project|local  where Claude Code records the plugins (default: user);
                              Codex installs per user, so it is set up only with user
  --agents claude,codex       agents to set up (default: every one found on PATH)
  --settings <groups|none>    comma-separated plugins,rules,mode,sandbox,profile (default: none)
                              profile applies only at user scope
  --lovable                   guard pushes to lovable and protect it in copied callers (default: off)
  --ask-callers <agents|none> copy Ask workflows for claude, codex or claude,codex (default: none)
  --with-hooks                also install dev-hooks for Claude Code
  --yes                       run without questions, using the flags and defaults
  --dry-run                   print the plan and change nothing
  --help                      show this help
`;

class UsageError extends Error {}

export function parseFlags(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        channel: { type: 'string' },
        scope: { type: 'string' },
        agents: { type: 'string' },
        settings: { type: 'string' },
        lovable: { type: 'boolean' },
        'ask-callers': { type: 'string' },
        'with-hooks': { type: 'boolean' },
        yes: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean' },
      },
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (values.channel !== undefined) values.channel = oneOf('--channel', values.channel, CHANNELS);
  if (values.scope !== undefined) values.scope = oneOf('--scope', values.scope, SCOPES);
  if (values.agents !== undefined) values.agents = agentList('--agents', values.agents);
  if (values.settings !== undefined) values.settings = settingsGroups(values.settings);
  if (values['ask-callers'] !== undefined) values['ask-callers'] = callerList(values['ask-callers']);
  return values;
}

function oneOf(name, value, allowed) {
  if (!allowed.includes(value)) throw new UsageError(`${name} must be one of ${allowed.join(', ')}, not "${value}"`);
  return value;
}

function agentList(name, value) {
  const list = [...new Set(value.split(',').map((a) => a.trim()))];
  if (!list.length || list.some((a) => !AGENTS.includes(a))) throw new UsageError(`${name} takes claude, codex or claude,codex, not "${value}"`);
  return AGENTS.filter((a) => list.includes(a));
}

function settingsGroups(value) {
  if (value === 'none') return [];
  return [...new Set(value.split(',').map((group) => oneOf('--settings', group.trim(), GROUPS)))];
}

function groupsForScope(groups, scope) {
  return scope === 'user' ? groups : groups.filter((group) => group !== 'profile');
}

function callerList(value) {
  return value === 'none' ? [] : oneOf('--ask-callers', value, CALLER_CHOICES).split(',');
}

/** Agent CLIs found as executable files on PATH; neither is run. */
export function findAgents(path = '') {
  const dirs = path.split(delimiter).filter(Boolean);
  return AGENTS.filter((name) => dirs.some((dir) => {
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  }));
}

export function settingsFile(scope, env, cwd) {
  if (scope === 'project') return join(cwd, '.claude', 'settings.json');
  if (scope === 'local') return join(cwd, '.claude', 'settings.local.json');
  return join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'settings.json');
}

function readTemplate(path) {
  return readFileSync(new URL(`../templates/${path}`, import.meta.url), 'utf8');
}

function callerStatus(file, contents) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 'missing';
  return stat.isFile() && readFileSync(file).equals(contents) ? 'identical' : 'different';
}

function observeCaller(agent, cwd, lovable) {
  const name = `ask-${agent}.yml`;
  const file = join(cwd, '.github', 'workflows', name);
  let source = readTemplate(`github/${name}`);
  if (lovable) {
    const branchLine = /^      # protected_branches: develop,lovable$/gm;
    if (source.match(branchLine)?.length !== 1) throw new Error(`${name}: expected exactly one commented protected_branches line`);
    source = source.replace(branchLine, '      protected_branches: develop,lovable');
  }
  const contents = Buffer.from(source);
  return { file, contents, status: callerStatus(file, contents) };
}

function settingsAdditions(groups, template, marketplace, plugins, lovableDeny) {
  const additions = {};
  if (groups.includes('plugins')) {
    additions.extraKnownMarketplaces = { [marketplace]: template.extraKnownMarketplaces[marketplace] };
    additions.enabledPlugins = Object.fromEntries(Object.entries(template.enabledPlugins)
      .filter(([id]) => plugins.some((plugin) => id === `${plugin}@${marketplace}` || id === `${plugin}@gitmunk`)));
  }
  const permissions = {};
  if (groups.includes('rules')) {
    permissions.deny = template.permissions.deny;
    permissions.ask = template.permissions.ask;
  }
  if (lovableDeny.length) permissions.deny = [...(permissions.deny ?? []), ...lovableDeny];
  if (groups.includes('mode')) permissions.defaultMode = template.permissions.defaultMode;
  if (groups.includes('profile')) {
    permissions.allow = template.permissions.allow;
    for (const key of PROFILE_KEYS) additions[key] = template[key];
  }
  if (Object.keys(permissions).length) additions.permissions = permissions;
  if (groups.includes('sandbox')) additions.sandbox = template.sandbox;
  return additions;
}

// Walk the same additions for the preview and for the freshly read file at execution time.
function mergeSettings(existing, additions) {
  const data = structuredClone(existing);
  const added = [];
  const kept = [];
  function merge(target, source, parent) {
    for (const [key, value] of Object.entries(source)) {
      const path = /^[A-Za-z_$][\w$]*$/.test(key)
        ? (parent ? `${parent}.${key}` : key) : `${parent}[${JSON.stringify(key)}]`;
      const missing = !Object.hasOwn(target, key);
      if (missing) {
        if (isObject(value) && Object.keys(value).length) target[key] = {};
        else if (Array.isArray(value) && value.length) target[key] = [];
        else {
          target[key] = value;
          added.push(`add ${path} = ${JSON.stringify(value)}`);
          continue;
        }
      }
      if (isObject(value) && isObject(target[key])) {
        merge(target[key], value, path);
      } else if (Array.isArray(value) && Array.isArray(target[key])) {
        for (const entry of value) {
          if (target[key].some((item) => isDeepStrictEqual(item, entry))) continue;
          target[key].push(entry);
          added.push(`add ${path}[] = ${JSON.stringify(entry)}`);
        }
      } else if (!isDeepStrictEqual(target[key], value)) {
        kept.push(`keep ${path}`);
      }
    }
  }
  merge(data, additions, '');
  return { data, added, kept };
}

/**
 * The ordered steps for the answers. Pure: the caller passes what it observed.
 * codex: { root } is the installed Codex dev-skills folder (null when not installed) and hasModules whether its node_modules exists.
 */
export function plan({ channel, scope, agents, withHooks = false, env = {}, cwd = '.', codex = { root: null, hasModules: false },
  groups = [], template, settings = {}, lovable = false, lovableDeny = [], askCallers = [], callerFiles = [] }) {
  const steps = [];
  const notes = [];
  const plugins = withHooks ? ['dev-skills', 'dev-hooks'] : ['dev-skills'];
  if (agents.includes('claude')) {
    const selected = groupsForScope(groups, scope);
    if (selected.length !== groups.length) notes.push('The profile group is written only at user scope.');
    const beta = channel === 'beta';
    const marketplace = beta ? 'gitmunk-beta' : 'gitmunk';
    steps.push({ argv: ['claude', 'plugin', 'marketplace', 'add', beta ? BETA_CATALOG : `${REPO}#main`, '--scope', scope] });
    for (const p of plugins) steps.push({ argv: ['claude', 'plugin', 'install', `${p}@${marketplace}`, '--scope', scope] });
    // S3: switch the stable copies off at the same scope, as templates/claude/settings.beta.json does, so no skill loads twice.
    const file = settingsFile(scope, env, cwd);
    let beforeMerge = settings;
    if (beta) {
      const enabledPlugins = { ...settings.enabledPlugins };
      for (const p of plugins) {
        const key = `${p}@gitmunk`;
        steps.push({ file, key });
        enabledPlugins[key] = false;
      }
      beforeMerge = { ...settings, enabledPlugins };
    }
    if (selected.length || lovable) {
      const additions = settingsAdditions(selected, template, marketplace, plugins, lovableDeny);
      const { added, kept } = mergeSettings(beforeMerge, additions);
      if (added.length) steps.push({ file, additions, added, kept });
      notes.push(...kept);
    }
  } else if (groups.length || lovable) {
    notes.push('The settings groups are Claude Code settings. Select claude to merge them.');
  }
  if (agents.includes('codex')) {
    if (scope !== 'user') {
      notes.push('Codex: skipped, because Codex installs plugins per user; run again with --scope user to add them.');
    } else {
      steps.push({ argv: ['codex', 'plugin', 'marketplace', 'add', REPO, '--ref', channel === 'beta' ? 'develop' : 'main'] });
      // A repeated add copies the plugin again and deletes its node_modules, so an installed copy is left alone.
      if (!codex.root) steps.push({ argv: ['codex', 'plugin', 'add', 'dev-skills@gitmunk'] });
      // Codex does not install plugin npm dependencies (#5).
      if (!codex.root || !codex.hasModules) steps.push({ argv: ['npm', 'ci', '--prefix', codex.root || CODEX_ROOT_LATER] });
    }
  }
  if (!CALLER_SCOPES.includes(scope)) {
    if (askCallers.length) notes.push('Ask callers are copied only at project or local scope.');
  } else {
    for (const { file, contents, status } of callerFiles) {
      if (status === 'missing') steps.push({ copy: file, contents });
      if (status === 'different') notes.push(`keep ${file}`);
    }
    if (callerFiles.some(({ status }) => status === 'missing')) {
      notes.push('Set repository variables and secrets by hand as described in scripts/github-agent/README.md#set-up-a-repository.');
    }
  }
  return { steps, notes };
}

export function describe(step) {
  if (step.copy) return `copy Ask caller to ${step.copy}`;
  if (step.additions) return `merge settings into ${step.file}`;
  if (step.file) return `set enabledPlugins["${step.key}"] to false in ${step.file}`;
  return step.argv.map((arg) => (arg === CODEX_ROOT_LATER || /^[\w@%+=:,./#-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(' ');
}

/** The parsed settings object, or {} when the file is missing; throws when it cannot be updated safely. */
function readSettings(file) {
  if (!existsSync(file)) return {};
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${error.message})`);
  }
  if (!isObject(data)) throw new Error(`${file} does not hold a JSON object`);
  if (data.enabledPlugins !== undefined && !isObject(data.enabledPlugins)) throw new Error(`${file}: enabledPlugins is not an object`);
  return data;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function setFalse(file, key) {
  const data = readSettings(file);
  if (data.enabledPlugins?.[key] === false) return;
  data.enabledPlugins = { ...data.enabledPlugins, [key]: false };
  writeSettings(file, data);
}

function writeSettings(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

/** The installed Codex dev-skills folder, or null; reads `codex plugin list --json`. */
function codexRoot(env, cwd) {
  const listed = spawnSync('codex', ['plugin', 'list', '--json'], { env, cwd, encoding: 'utf8' });
  if (listed.status !== 0) throw new Error(`codex plugin list --json failed with exit ${listed.status ?? listed.signal ?? listed.error?.code}`);
  let entry;
  try {
    entry = JSON.parse(listed.stdout).installed?.find((p) => p.pluginId === 'dev-skills@gitmunk');
  } catch (error) {
    throw new Error(`codex plugin list --json printed no JSON (${error.message})`);
  }
  if (!entry) return null;
  return join(env.CODEX_HOME || join(env.HOME || homedir(), '.codex'), 'plugins', 'cache', 'gitmunk', 'dev-skills', String(entry.version));
}

function runSteps(steps, { env, cwd, out, err }) {
  for (const step of steps) {
    out(`\n→ ${describe(step)}`);
    if (step.copy) {
      mkdirSync(dirname(step.copy), { recursive: true });
      try {
        writeFileSync(step.copy, step.contents, { flag: 'wx' });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (callerStatus(step.copy, step.contents) !== 'identical') out(`keep ${step.copy}`);
      }
      continue;
    }
    if (step.additions) {
      const { data, added, kept } = mergeSettings(readSettings(step.file), step.additions);
      for (const line of added) {
        if (!step.added.includes(line)) out(line);
      }
      for (const line of kept) {
        if (!step.kept.includes(line)) out(line);
      }
      if (added.length) writeSettings(step.file, data);
      continue;
    }
    if (step.file) {
      setFalse(step.file, step.key);
      continue;
    }
    let argv = step.argv;
    if (argv.includes(CODEX_ROOT_LATER)) {
      const root = codexRoot(env, cwd);
      if (!root) {
        err(`Codex lists no dev-skills@gitmunk, so the helpers were not installed. Run: npm ci --prefix "<installed dev-skills folder>"`);
        return 1;
      }
      argv = argv.map((arg) => (arg === CODEX_ROOT_LATER ? root : arg));
    }
    const result = spawnSync(argv[0], argv.slice(1), { env, cwd, stdio: 'inherit' });
    if (result.status !== 0) {
      err(`Stopped: \`${describe({ argv })}\` exited with ${result.status ?? result.signal ?? result.error?.code}. Later steps did not run.`);
      return 1;
    }
  }
  return 0;
}

async function choose(prompt, label, options, fallback) {
  const answer = (await prompt(`${label} (${options.join('/')}) [${fallback}]: `)).trim();
  return answer || fallback;
}

/**
 * Run the installer; returns the exit code.
 * io: env, cwd, isTTY, out/err (line writers) and prompt (question → answer), which tests inject.
 */
export async function main(argv, io = {}) {
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const out = io.out ?? ((line) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line) => process.stderr.write(`${line}\n`));
  let rl;
  try {
    const flags = parseFlags(argv);
    if (flags.help) {
      out(USAGE);
      return 0;
    }
    let prompt = io.prompt;
    if (!flags.yes && !prompt) {
      if (!(io.isTTY ?? process.stdin.isTTY)) throw new UsageError('stdin is not a terminal: pass --yes to run without questions');
      rl = createInterface({ input: process.stdin, output: process.stdout });
      prompt = (question) => rl.question(question);
    }
    const found = findAgents(env.PATH);
    const ask = !flags.yes;
    const channel = flags.channel ?? (ask ? oneOf('channel', await choose(prompt, 'Channel', CHANNELS, 'stable'), CHANNELS) : 'stable');
    const scope = flags.scope ?? (ask ? oneOf('scope', await choose(prompt, 'Scope', SCOPES, 'user'), SCOPES) : 'user');
    let agents = flags.agents ?? found;
    if (ask && !flags.agents && found.length) agents = agentList('agents', await choose(prompt, 'Agents', AGENTS, found.join(',')));
    if (!agents.length) {
      err('Found neither Claude Code (claude) nor Codex (codex) on PATH. Install one of them first.');
      return 1;
    }
    const missing = agents.filter((a) => !found.includes(a));
    if (missing.length) {
      err(`Not found on PATH: ${missing.join(', ')}.`);
      return 1;
    }
    const hasClaude = agents.includes('claude');
    const groups = flags.settings ?? (ask && hasClaude
      ? settingsGroups(await choose(prompt, 'Settings groups, comma-separated', groupsForScope(GROUPS, scope), 'none')) : []);
    let lovable = flags.lovable ?? false;
    if (ask && scope !== 'user' && !flags.lovable) {
      const answer = (await prompt('Is this project Lovable-connected? [y/N]: ')).trim().toLowerCase();
      lovable = ['y', 'yes'].includes(oneOf('Lovable answer', answer, ['', 'n', 'no', 'y', 'yes']));
    }
    const callersAllowed = CALLER_SCOPES.includes(scope);
    const askCallers = flags['ask-callers'] ?? (ask && callersAllowed
      ? callerList(await choose(prompt, 'Ask callers', CALLER_CHOICES, 'none')) : []);
    const callerFiles = callersAllowed ? askCallers.map((agent) => observeCaller(agent, cwd, lovable)) : [];
    const needsTemplate = hasClaude && groupsForScope(groups, scope).length > 0;
    const template = needsTemplate ? JSON.parse(readTemplate(channel === 'beta' ? 'claude/settings.beta.json' : 'claude/settings.json')) : null;
    const lovableDeny = hasClaude && lovable ? JSON.parse(readTemplate('claude/lovable.json')).permissions.deny : [];
    // If beta disables stable plugins or a merge may write settings, reject an invalid file before any step runs.
    const settings = hasClaude && (channel === 'beta' || needsTemplate || lovable) ? readSettings(settingsFile(scope, env, cwd)) : {};
    const codex = { root: null, hasModules: false };
    if (agents.includes('codex') && scope === 'user') {
      codex.root = codexRoot(env, cwd);
      codex.hasModules = Boolean(codex.root) && existsSync(join(codex.root, 'node_modules'));
    }
    const { steps, notes } = plan({ channel, scope, agents, withHooks: Boolean(flags['with-hooks']), env, cwd, codex,
      groups, template, settings, lovable, lovableDeny, askCallers, callerFiles });

    out(`gitmunk installer: channel ${channel}, scope ${scope}, agents ${agents.join(', ')}${flags['with-hooks'] ? ', with dev-hooks' : ''}`);
    out(steps.length ? 'Plan:' : 'Nothing to install.');
    steps.forEach((step, i) => {
      out(`  ${i + 1}. ${describe(step)}`);
      for (const detail of step.added ?? []) out(`    ${detail}`);
    });
    for (const note of notes) out(note);
    if (flags['dry-run'] || !steps.length) return 0;
    if (ask) {
      const answer = (await prompt(`Run these ${steps.length} steps? [Y/n]: `)).trim().toLowerCase();
      if (answer && answer !== 'y' && answer !== 'yes') {
        out('Nothing changed.');
        return 0;
      }
    }
    return runSteps(steps, { env, cwd, out, err });
  } catch (error) {
    err(error.message);
    if (error instanceof UsageError) {
      err(`\n${USAGE}`);
      return 2;
    }
    return 1;
  } finally {
    rl?.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
