// Public display only. Launch and authorization decisions never read these fields from the ledger.
import { resolve } from 'node:path';
import { coordinatorName } from '../../../scripts/session.mjs';
import { positiveNumber } from '../../../scripts/target.mjs';
import { stageAccounts, stageModels } from './config.mjs';

const UNKNOWN = 'unknown';
const agentName = (agent) => agent === 'claude' ? 'Claude' : agent === 'codex' ? 'Codex' : UNKNOWN;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const modelName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\[1m\])?$/i;
const privateId = /^(?:[sr]k[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|eyJ)|^(?:[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f-]{27})$/i;
const sensitive = /(?:^|[-_.])(?:api[-_]?key|credential|password|secret|token|thread[-_]?id|session[-_]?id)(?:$|[-_.])/i;
export const publicName = (v, pattern = identifier) =>
  typeof v === 'string' && v !== UNKNOWN && pattern.test(v) && !privateId.test(v) && !sensitive.test(v) ? v : null;
export const publicProfileNames = (names) => names.map(name => publicName(name) ?? UNKNOWN);

// Only a routing field or a locally matched session label can use the coordinator naming convention.
export function generatedLocator(value, source) {
  const parts = /^([A-Za-z0-9]{1,8})-([id])(\d+)c(\d*)$/.exec(value);
  if (!parts) return null;
  const src = source ?? { kind: parts[2] === 'd' ? 'discussion' : 'issue', number: positiveNumber(parts[3]) };
  return value === coordinatorName({ abbr: parts[1], src, k: positiveNumber(parts[4]) ?? 1 }) ? value : null;
}
export const publicLocator = (value, src) => publicName(value) ?? generatedLocator(value, src);

export function invocationIdentity({ coordinator: agent, 'session-label': label, 'claude-account': alias }, accounts, locator) {
  const account = agent === 'claude' && accounts.find((a) => a.alias === alias);
  return {
    agent: agent ?? null,
    ...(agent && label && label === locator ? { locator } : { label: publicName(agent && label) }),
    accountDir: account ? resolve(account.dir) : null,
  };
}

// The pool can be reconfigured after the invocation. A renamed account still has its directory.
export function publicAccount(identity, accounts) {
  if (identity?.agent !== 'claude' || !identity.accountDir) return null;
  const matches = accounts.filter((a) => resolve(a.dir) === identity.accountDir);
  return matches.length === 1 ? publicName(matches[0].alias) : null;
}

export function stageSummary(s, identity = {}, refineOwner, metered = false) {
  const provider = agentName(identity.agent);
  const label = identity.locator ? publicLocator(identity.locator, s.src) : publicName(identity.label);
  const active = [provider, `session ${label ?? UNKNOWN}`];
  if (identity.agent !== 'codex') active.push(`Claude account ${publicAccount(identity, s.accounts) ?? UNKNOWN}${metered ? ' (metered)' : ''}`);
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
    `- Claude usage cap ${s.usage_cap}% · review usage cap ${s.review_usage_cap}%`,
  ];
}
