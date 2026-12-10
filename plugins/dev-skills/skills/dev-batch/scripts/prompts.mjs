// Stage prompts and scope (spec §9, §11). Pure functions.
import { resolveSettings } from './config.mjs';
import { profileArgument } from '../../../scripts/settings.mjs';
import { GOAL_LIMIT, goalConditionLength } from '../../dev-refine-issue/scripts/check-refinement.mjs';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { randomUUID } from 'node:crypto';

export { coordinatorName, nextFreeName, sessionName } from '../../../scripts/session.mjs';

const recommendation = "Decision policy: for a decision that can be reversed and stays inside the issue's scope, take the recommended option";
const ownerStop = 'Stop with state=owner for a decision that deletes data, spends money, touches security or credentials, deploys, or widens the scope.';
export const DECISION_POLICY = `${recommendation}, record it on the issue as "default in use until the owner changes it", and continue. ${ownerStop}`;
const REVIEW_POLICY = `${recommendation}. Before continuing, publish it in the authorized PR comment. Keep the run/round/phase marker on the first line. Write <!-- dev-review-pr:default Fnnn --> on its own line with the actual finding ID. On the next line state the choice as the default in use until the owner changes it. If publication cannot be confirmed, end with state=owner and launch no writer. Only the owner may change an approved criterion or grant a growth exception. ${ownerStop}`;

// §11: the authorization line's merge clause ("squash merge each PR that …"); a line without it never merges.
export const grantsMerge = (line) => /\bsquash merge\b/i.test(line ?? '');

// The text a Markdown node shows: a link by its label, never its destination; no HTML or image, and no word break
// where one was (`docs/<!-- -->owner/repo` stays one path). A code span shows its bytes as they are.
const shown = (n) => (n.type === 'text' || n.type === 'inlineCode' ? n.value : n.type === 'html' || n.type.startsWith('image') ? ''
  : (n.children ?? []).map(shown).join(''));

// A line defines no references, so `[label][ref]` would show as written. Defining each `ref` the line uses, after it,
// lets the parser read a reference link by its label, while escaped or encoded brackets stay literal text.
const lineText = (line) => {
  const refs = [...new Set(Array.from(line.matchAll(/\]\[([^[\]]+)\]/g), (m) => m[1]).filter((r) => /\S/.test(r)))];
  return shown(fromMarkdown(line + refs.map((r) => `\n\n[${r}]: #`).join('')).children[0] ?? { type: 'text', value: '' });
};

// #56, D7 (OD4 = A): the batch's repositories the line names as `owner/repo`, in any case, in the text it shows as
// Markdown (above). A name counts only in a whitespace-delimited word that is wholly a list of `owner/repo` names
// joined by `,` or `;`, each with brackets, quotes, `#N` or non-ASCII text around it, and sentence punctuation after
// the last. So a name in a URL (with or without a scheme, its query included), a link destination or a longer path
// names nothing. A line that names none, as every line written before `v=2` does, covers only the source's
// repository. An abbreviation names nothing.
export function coveredRepos(line, repos, source) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const open = `[([{<"'*_\`\\u0080-\\uffff]*`, shut = `[)\\]}>"'*_\`]*`, sep = `[,;\\u3001\\uff0c\\uff1b]`, other = `[\\w-]+/[\\w.-]+(?:#\\d+)?`;
  const end = `(?:['’]s)?[)\\]}>"'*_\`.,:;!?\\u0080-\\uffff]*(?:\\s|$)`;
  const text = lineText(line ?? '');
  const named = repos.filter((r) => new RegExp(`(?<=(?:^|\\s)(?:${open}${other}${shut}${sep})*${open})${esc(r)}(?=(?:#\\d+)?(?:${shut}${sep}${open}${other})*${end})`, 'i').test(text));
  return new Set(named.length ? named : [source]);
}

export function stagePrompt({ stage, issue, pr, goal, codex, settings = {}, authorization, ledgerUrl }) {
  switch (stage) {
    case 'refine': return `/dev-refine-issue ${issue}\n\n${DECISION_POLICY}`;
    case 'implement':
      // A saved batch may predate these keys. Refuse a malformed saved route before either CLI launches.
      resolveSettings({ impl: settings.impl, impl_profile: settings.impl_profile ?? undefined }, {});
      if (typeof goal !== 'string' || !goal.startsWith('/goal ')) throw new Error('the issue has no /goal line to launch');
      if (!codex) {
        const length = goalConditionLength(goal);
        if (length > GOAL_LIMIT) throw new Error(`the /goal condition is ${length} characters; Claude Code takes at most ${GOAL_LIMIT}`);
      }
      return goal;
    case 'review': return `/dev-review-pr pr=${pr} ${settings.rounds} ${settings.reviewer} ${settings.fixer}`;
    case 'merge':
      if (!authorization || !ledgerUrl) throw new Error('a merge prompt needs authorization and ledgerUrl');
      return `/dev-merge pr=${pr} issues=${issue} cleanup=own -- Squash merge PR #${pr} under the owner authorization quoted here: "${authorization}" (${ledgerUrl}). Leave the dev-batch ledger region between its markers unchanged; the batch loop updates it.`;
    default: throw new Error(`unknown stage: ${stage}`);
  }
}

// Store these launch fields together on the session and give the reporting coordinator the same ID.
export const reviewRun = (stage, settings) => stage === 'review' ? { runId: randomUUID(), rounds: settings.rounds } : {};

export function appendedScope({ stage, issue, settings = {}, authorization, extra, coordinator = false, runId }) {
  const parts = [];
  if (authorization) parts.push(`Owner authorization, quoted verbatim: "${authorization}". It covers every action of this stage and no other.`);
  else parts.push('No owner authorization is recorded: take no action that needs one.');
  parts.push(stage === 'review' ? REVIEW_POLICY : DECISION_POLICY);
  parts.push(coordinator
    ? 'Never block on an owner question. Handle other judgments first. Reuse a worker’s marked question in chat under Asking the owner. Use numbered text if waiting could delay work. Post only new batch-wide questions on the source.'
    : `To ask the owner a question, post it on the issue with the first line <!-- dev-batch:owner issue=${issue} --> and end your session; do not wait for an answer.`);
  if (stage === 'refine') parts.push(`As your last step post exactly one verdict comment whose first line is <!-- dev-batch:verdict issue=${issue} revision=<R> state=ready|owner|not-ready --> (R is the revision of the task comment you refined), followed by one plain sentence.`);
  if (stage === 'review') {
    if (runId) parts.push(`Use ${runId} as the run ID for this review and its published report markers.`);
    const c = (role) => ['profile', 'model', 'effort'].map(field => {
      const value = settings[`${role}_${field}`];
      return value && `${field} ${field === 'profile' ? profileArgument(value) : value}`;
    }).filter(Boolean).join(', ') || 'the CLI defaults';
    parts.push(`The owner's choice for the review phases: reviewer ${settings.reviewer}: ${c('reviewer')}; fixer ${settings.fixer}: ${c('fixer')}.`);
  }
  if (extra) parts.push(extra);
  return parts.join('\n\n');
}
