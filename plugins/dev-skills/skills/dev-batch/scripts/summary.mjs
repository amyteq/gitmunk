// Public display only. Launch and authorization decisions never read these fields from the ledger.
import { resolve } from 'node:path';
import { stageAccounts, stageModels } from './config.mjs';

const UNKNOWN = 'unknown';
const agentName = (agent) => agent === 'claude' ? 'Claude' : agent === 'codex' ? 'Codex' : UNKNOWN;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const modelName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\[1m\])?$/i;
const privateId = /^(?:[sr]k[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|eyJ)|^(?:[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f-]{27})$/i;
const sensitive = /(?:^|[-_.])(?:api[-_]?key|credential|password|secret|token|thread[-_]?id|session[-_]?id)(?:$|[-_.])/i;
export const publicName = (v, pattern = identifier) =>
  typeof v === 'string' && pattern.test(v) && !privateId.test(v) && !sensitive.test(v) ? v : UNKNOWN;

export function invocationIdentity(flags, accounts) {
  const agent = flags.coordinator;
  const label = flags['session-label'];
  const alias = flags['claude-account'];
  const account = agent === 'claude' && accounts.find((a) => a.alias === alias);
  return {
    agent: ['codex', 'claude'].includes(agent) ? agent : null,
    label: agent && label ? publicName(label) : null,
    accountDir: account ? resolve(account.dir) : null,
  };
}

// The pool can be reconfigured after the invocation. A renamed account still has its directory.
export function publicAccount(identity, accounts) {
  if (identity?.agent !== 'claude' || !identity.accountDir) return null;
  const matches = accounts.filter((a) => resolve(a.dir) === identity.accountDir);
  if (matches.length !== 1) return null;
  const alias = publicName(matches[0].alias);
  return alias === UNKNOWN ? null : alias;
}

export function stageSummary(s, identity = {}, refineOwner, metered = false) {
  const provider = agentName(identity.agent);
  const active = [provider, `session ${publicName(identity.label)}`];
  if (identity.agent !== 'codex') active.push(`Claude account ${publicAccount(identity, s.accounts) ?? UNKNOWN}${metered ? ' (metered)' : ''}`);
  const options = ({ model, effort }) => [
    `model ${model == null ? 'CLI default' : publicName(model, modelName)}`,
    `effort ${effort == null ? 'CLI default' : publicName(effort)}`,
  ];
  const role = (key, models) => [
    agentName(s[key]), ...options(models ?? { model: s[`${key}_model`], effort: s[`${key}_effort`] }),
    ...(s[key] === 'codex' ? [`profile ${s[`${key}_profile`] == null ? 'CLI default' : publicName(s[`${key}_profile`])}`] : []),
  ];
  const pool = (stage) => {
    const aliases = stageAccounts(s, stage, s.accounts).map((a) => publicName(a.alias));
    return `Claude pool ${aliases.join(', ') || UNKNOWN} (selection pending)`;
  };
  const native = (stage) => ['Claude', ...options(stageModels(s, stage)), pool(stage)].join(' · ');
  const implement = role('impl', stageModels(s, 'implement'));
  if (s.impl === 'claude') implement.push(pool('implement'));
  let refinement = 'native ';
  if (refineOwner === 'coordinator') refinement = `coordinator (${provider}) · native worker `;
  if (refineOwner === 'unknown') refinement = 'owner unknown · native worker ';
  return [
    `Active coordinator: ${active.join(' · ')}`,
    `- Refine: ${refinement}${native('refine')}`,
    `- Implement: ${implement.join(' · ')}`,
    `- Review session: ${native('review')} · ${s.rounds} rounds`,
    `- Reviewer: independent ${role('reviewer').join(' · ')}`,
    `- Fixer: ${role('fixer').join(' · ')}`,
    `- Merge: ${native('merge')} · configured ${s.merge}`,
    `- Claude usage cap ${s.usage_cap}% · review usage cap ${s.review_usage_cap}%`,
  ];
}
