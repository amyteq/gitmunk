// Batch dispatch and the review coordinator read the same published run markers.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { unfenced } from '../../../scripts/edit-body.mjs';
import { GithubUnavailable } from '../../../scripts/target.mjs';

const MARKER = /^<!-- dev-review-pr: (\S+) round=(\d+) phase=(review|writer|closing-review|closing-writer|final-review) -->$/;
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
export const trustedPublication = (c, login) => TRUSTED.has(c.authorAssociation) || (login && c.author?.login === login);

export function allPublications(repo, pr, kind, read) {
  const endpoint = kind === 'comments' ? `issues/${pr}/comments` : `pulls/${pr}/reviews`;
  const pages = read(['api', '--paginate', '--slurp', `repos/${repo}/${endpoint}?per_page=100`]);
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) {
    throw new GithubUnavailable(`incomplete ${kind} for ${repo}#${pr}`);
  }
  return pages.flat().map(c => ({
    author: { login: c.user?.login }, authorAssociation: c.author_association, body: c.body,
    url: c.html_url, createdAt: c.created_at, submittedAt: c.submitted_at, state: c.state,
  }));
}

export function publishedReports(comments, reviews, login) {
  const publications = [...comments, ...reviews.filter(r => r.submittedAt).map(r => ({ ...r, createdAt: r.submittedAt }))];
  return publications.filter(c => trustedPublication(c, login))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).flatMap(c => {
      const marker = MARKER.exec((c.body ?? '').split(/[\r\n]/, 1)[0].trim());
      if (!marker) return [];
      const [, run, number, phase] = marker;
      const round = Number(number);
      if (!Number.isSafeInteger(round) || round < 1) return [];
      const body = unfenced(c.body.replace(/\r\n?/g, '\n'));
      const reviewer = !phase.endsWith('writer');
      const heading = body.match(/^## [^\n]+/m)?.[0];
      const ratio = heading?.match(/(?:^|\D)(\d+)\s*\/\s*(\d+)\b/);
      const limit = Number(ratio?.[2]);
      const budget = Number(ratio?.[1]) === round && Number.isSafeInteger(limit) && limit >= round ? limit : null;
      let verdict = null;
      if (reviewer) {
        const verdicts = body.match(/^Verdict:.*$/gm) ?? [];
        if (verdicts.length === 1) verdict = verdicts[0].match(/^Verdict:[ \t]*(continue|approval-eligible|blocked|budget-exhausted)\b/)?.[1] ?? null;
        if (c.state === 'APPROVED') verdict = 'approval-eligible';
      }
      return [{ run, round, phase, reviewer, budget, verdict, body, url: c.url, at: c.createdAt }];
    });
}

// A first launch establishes its budget separately. This decision is for a published run.
export function resumeReview(reports, run, launchBudget) {
  const history = reports.filter(r => r.run === run);
  const first = history.find(r => r.round === 1 && r.phase === 'review');
  // Older reports can give the full SHA directly. A later field on the same line has its own SHA.
  const commit = label => first?.body.split(label)[1]?.split(/[·\n]/, 1)[0]
    .match(/(?:\/commit\/|^\s*`?)([a-f0-9]{40})\b/)?.[1];
  const base = commit('Base:');
  const head = commit('Reviewed head:');
  if (!base || !head) throw new Error('recover the first reviewed base and head from the round 1 report');
  const budgets = new Set(history.map(r => r.budget).filter(n => n != null));
  if (launchBudget != null) budgets.add(launchBudget);
  if (budgets.size !== 1) throw new Error('recover the original round budget: published and recorded limits are missing or disagree');
  const [budget] = budgets;
  const lastRound = history.reduce((last, r) => Math.max(last, r.round), 0);
  if (!Number.isSafeInteger(budget) || lastRound > budget) throw new Error('published rounds exceed the original round budget');
  if (new Set(history.filter(r => r.phase === 'review').map(r => r.round)).size !== lastRound) {
    throw new Error('recover the missing numbered reviewer reports before resuming the ledger');
  }
  const lastReview = history.findLast(r => r.reviewer);
  if (!lastReview.verdict) throw new Error('recover the last published reviewer verdict');
  const terminal = lastReview.verdict !== 'continue';
  return { run, budget, lastRound, nextRound: !terminal && lastRound < budget ? lastRound + 1 : null,
    verdict: lastReview.verdict, lastPhase: history.at(-1).phase, base, firstHead: head, reports: history.map(r => r.url) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [repo, pr, run, login, limit, ...extra] = process.argv.slice(2);
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !/^[1-9]\d*$/.test(pr ?? '') || !run || !login || extra.length ||
        (limit !== undefined && !/^[1-9]\d*$/.test(limit))) throw new Error('usage: review-history.mjs REPO PR RUN_ID LOGIN [RECORDED_BUDGET]');
    const read = args => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));
    const reports = publishedReports(allPublications(repo, pr, 'comments', read), allPublications(repo, pr, 'reviews', read), login);
    console.log(JSON.stringify(resumeReview(reports, run, limit === undefined ? null : Number(limit))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
