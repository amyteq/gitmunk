// Public display only. Launch and authorization decisions never read these fields from the ledger.
import { resolve } from 'node:path';
import { coordinatorName } from '../../../scripts/session.mjs';
import { positiveNumber } from '../../../scripts/target.mjs';
import { stageAccounts, stageCompaction, stageModels } from './config.mjs';
import * as sessions from './sessions.mjs';
import { isUuid } from './wake-server.mjs';

const UNKNOWN = 'unknown';
const agentName = (agent) => agent === 'claude' ? 'Claude' : agent === 'codex' ? 'Codex' : UNKNOWN;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const modelName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\[1m\])?$/i;
const privateId = /^(?:[sr]k[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|eyJ)|^(?:[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f-]{27})$/i;
const sensitive = /(?:^|[-_.])(?:api[-_]?key|credential|password|secret|token|thread[-_]?id|session[-_]?id)(?:$|[-_.])/i;
export const publicName = (v, pattern = identifier) =>
  typeof v === 'string' && v !== UNKNOWN && pattern.test(v) && !privateId.test(v) && !sensitive.test(v) ? v : null;
export const publicProfileNames = (names) => names.map(name => publicName(name) ?? UNKNOWN);

export function coordinatorOptions({ model, effort }) {
  const safeModel = publicName(model, modelName) && publicName(model.replace(/\[1m\]$/i, ''));
  return { ...(safeModel && { model }), ...(publicName(effort) && { effort }) };
}

// Only a routing field or a locally matched session label can use the coordinator naming convention.
export function generatedLocator(value, source) {
  const parts = /^([A-Za-z0-9]{1,8})-([id])(\d+)c(\d*)$/.exec(value);
  if (!parts) return null;
  const src = source ?? { kind: parts[2] === 'd' ? 'discussion' : 'issue', number: positiveNumber(parts[3]) };
  return value === coordinatorName({ abbr: parts[1], src, k: positiveNumber(parts[4]) ?? 1 }) ? value : null;
}
export const publicLocator = (value, src) => publicName(value) ?? generatedLocator(value, src);

// A Claude coordinator's name comes from its own records: its `claude agents` entry in `accountDir` (CLAUDE_CONFIG_DIR as
// invoked), else the latest `agent-name` entry of its transcript. Its account is that directory's alias in the pool, else in the
// settings file (`declared`, the alias kept as `account`). Flags only cross-check; each mismatch is a warning. Codex reads no Claude
// variables. A key-shaped name shows only as the batch's own routing `locator`.
export function coordinatorIdentity(flags, { env, accountDir, pool, declared = [], locator, src, run, previous }) {
  const agent = flags.coordinator ?? null;
  const label = flags['session-label'];
  const own = (name) => publicName(name) ?? (name && name === locator ? generatedLocator(name, src) : null); // F008: a legacy route is raw
  if (agent !== 'claude') {
    return { identity: { agent, locator: agent ? own(label) : null,
      ...(agent === 'codex' && { profile: publicName(flags['codex-profile']) }) }, warnings: [] };
  }
  const warnings = [];
  const id = env.CLAUDE_CODE_SESSION_ID;
  let recorded = null;
  let options = {};
  if (isUuid(id)) {
    const listing = sessions.listAgents({ configDir: accountDir, run }); // a stalled listing would hold the lease lock: `run` bounds it (F012)
    const agents = Array.isArray(listing) ? listing : [];
    const names = new Set(agents.filter(a => a.sessionId === id).map(a => a.name));
    const transcript = sessions.transcriptIdentity(accountDir, id);
    recorded = (names.size === 1 && [...names][0]) || transcript.name;
    options = coordinatorOptions(transcript);
    // A public name can be reused. Bind the launch receipt to the native session in its account.
    const launch = previous?.launch;
    if (launch?.id && previous.agent === 'claude' && previous.accountDir === accountDir) {
      const matches = agents.filter(a => a.id === launch.id);
      const same = launch.sessionId ? launch.sessionId === id : matches.length === 1 && matches[0].sessionId === id;
      if (same) options.launch = { ...launch, sessionId: id };
    }
  }
  const name = own(recorded);
  if (label !== undefined && label !== name) {
    warnings.push(name ? `coordinator-identity: --session-label does not match this session's own name ${name}, which the records keep`
      : 'coordinator-identity: --session-label could not be confirmed: no listing entry or transcript names this session, so it shows as unknown');
  }
  const byDir = (list) => list.find((a) => resolve(a.dir) === accountDir)?.alias ?? null;
  const accounts = [...pool, ...declared];
  const identity = { agent, locator: name, accountDir, account: byDir(declared), ...options };
  if (!byDir(pool) && !identity.account) warnings.push('coordinator-identity: CLAUDE_CONFIG_DIR is declared in neither the batch pool nor the settings file, so the Claude account shows as unknown');
  for (const alias of flags['claude-account'] ?? []) {
    const named = accounts.find((a) => a.alias === alias);
    const shown = publicName(alias) ?? 'its value';
    if (!named) warnings.push(`coordinator-identity: --claude-account ${shown} is declared in neither the batch pool nor the settings file`);
    else if (resolve(named.dir) !== accountDir) warnings.push(`coordinator-identity: --claude-account ${shown} is not this session's CLAUDE_CONFIG_DIR, so the records name ${publicAccount(identity, pool) ?? 'unknown'}`);
  }
  return { identity, warnings };
}

// The pool can be reconfigured after the invocation. A renamed account still has its directory; an account outside
// the pool keeps its settings-file alias (`account`), unless the pool now gives that alias to another directory.
export function publicAccount(identity, accounts) {
  if (identity?.agent !== 'claude' || !identity.accountDir) return null;
  return publicName(poolAlias(identity, accounts));
}
export function poolAlias(identity, accounts) {
  const matches = accounts.filter((a) => resolve(a.dir) === identity?.accountDir);
  if (matches.length) return matches.length === 1 ? matches[0].alias : null;
  return identity?.accountDir && !accounts.some((a) => a.alias === identity.account) ? identity.account ?? null : null;
}

export function stageSummary(s, identity = {}, refineOwner, metered = false) {
  const provider = agentName(identity.agent);
  const label = identity.locator ? publicLocator(identity.locator, s.src) : publicName(identity.label);
  const active = [provider, `session ${label ?? UNKNOWN}`];
  if (identity.agent === 'codex') active.push(`profile ${publicName(identity.profile) ?? UNKNOWN}`);
  else active.push(`Claude account ${publicAccount(identity, s.accounts) ?? UNKNOWN}${metered ? ' (metered)' : ''}`);
  if (identity.agent === 'claude') {
    const { model, effort } = { ...coordinatorOptions(identity), ...coordinatorOptions(identity.launch ?? {}) };
    active.push(`model ${model ?? UNKNOWN}`, `effort ${effort ?? UNKNOWN}`);
  }
  const option = (v, pattern) => v == null ? 'CLI default' : publicName(v, pattern) ?? UNKNOWN;
  const profile = (v) => Array.isArray(v) ? publicProfileNames(v).join(', ') : option(v);
  const options = ({ model, effort }) => [`model ${option(model, modelName)}`, `effort ${option(effort)}`];
  const role = (key, models) => [
    agentName(s[key]), ...options(models ?? { model: s[`${key}_model`], effort: s[`${key}_effort`] }),
    ...(s[key] === 'codex' ? [`profile ${profile(s[`${key}_profile`])}`] : []),
  ];
  const pool = (stage) => {
    const aliases = stageAccounts(s, stage, s.accounts).map((a) => publicName(a.alias) ?? UNKNOWN);
    return `Claude pool ${aliases.join(', ') || UNKNOWN} (selection pending)`;
  };
  const native = (stage) => ['Claude', ...options(stageModels(s, stage)), pool(stage)].join(' · ');
  const implement = s.impl === 'claude' ? native('implement') : role('impl', stageModels(s, 'implement')).join(' · ');
  const refinement = refineOwner === 'coordinator' ? `coordinator (${provider})`
    : refineOwner === 'unknown' ? 'owner unknown' : `native ${native('refine')}`;
  return [
    `Active coordinator: ${active.join(' · ')}`,
    `- Refine: ${refinement}`,
    `- Implement: ${implement}`,
    `- Review session: ${native('review')} · ${s.rounds} rounds`,
    `- Reviewer: independent ${role('reviewer').join(' · ')}`,
    `- Fixer: ${role('fixer').join(' · ')}`,
    `- Merge: ${native('merge')} · configured ${s.merge}`,
    `- Claude usage cap ${s.usage_cap}% · review usage cap ${s.review_usage_cap}% · autocompact ${stageCompaction(s, false).window ?? 'off'} · coordinator failover ${s.coordinator_failover === 'on' ? 'on' : 'off'}`,
  ];
}
