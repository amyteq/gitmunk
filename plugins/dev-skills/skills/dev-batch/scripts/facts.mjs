// GitHub facts per task (§9): one GraphQL query per tick, turned into the per-issue facts `advance` reads.
// Reuses selectTask (refine) and reviewEvidence (merge); GitHub text is data and never reaches a command line
// except as a GraphQL variable. Also reads and writes the body the ledger lives in.
import { GithubUnavailable, resolve } from '../../../scripts/target.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { goalLine, selectTask } from '../../dev-refine-issue/scripts/check-refinement.mjs';
import { reviewEvidence } from '../../dev-merge/scripts/check-merge.mjs';
<<<<<<< HEAD
import { unfenced } from '../../../scripts/edit-body.mjs';
import { reviewItems } from '../../../scripts/review-items.mjs';
=======
import { allPublications, publishedReports, trustedPublication } from '../../dev-review-pr/scripts/review-history.mjs';
>>>>>>> 843fcb6d6b5aa54d6e469353be1ea533faca6fd5
import { fromMarkdown } from 'mdast-util-from-markdown';

const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

// A failed `gh` call or a GraphQL error throws this; the loop turns it into one `github-unavailable` event
// and retries next tick. No partial facts are ever returned.
export { GithubUnavailable };

const LABELS = 'labels(first: 100) { totalCount nodes { name } }';
const PR_FIELDS = `fragment pr on PullRequest {
  ${LABELS} number state merged createdAt mergedAt headRefOid author { login } baseRepository { nameWithOwner }
  commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
  comments(last: 100) { nodes { body authorAssociation createdAt url author { login } } totalCount }
  reviews(last: 50) { nodes { body state submittedAt authorAssociation url author { login } commit { oid } } totalCount }
}`;

const ISSUE_FIELDS = `body state stateReason authorAssociation editor { login } ${LABELS}
  comments(last: 100) { totalCount nodes { databaseId body authorAssociation createdAt lastEditedAt editor { login } url author { login } } }
  closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { ...pr } }
  timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 20) { nodes { ... on CrossReferencedEvent { willCloseTarget source { ... on PullRequest { ...pr } } } } }`;

function targetFields(issues, prs = []) {
  for (const n of [...issues, ...prs]) if (!Number.isSafeInteger(n) || n < 1) throw new GithubUnavailable(`invalid GitHub target number ${n}`);
  return [
    ...issues.map((n) => `issue_${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { ${ISSUE_FIELDS} } ... on PullRequest { ${LABELS} } }`),
    ...[...new Set(prs)].map((n) => `pr_${n}: pullRequest(number: ${n}) { ...pr }`),
  ].join('\n    ');
}

export function factsQuery(repo, issues, prs) {
  const [owner, name] = repo.split('/');
  const query = `query($owner: String!, $name: String!) {\n  repository(owner: $owner, name: $name) {\n    ${targetFields(issues, prs)}\n  }\n}\n${PR_FIELDS}`;
  return { query, variables: { owner, name } };
}

/** #56: one query for several repositories, `groups` = [{ repo, issues }]: alias `repo_<i>` with variables `owner_<i>`, `name_<i>`. */
export function factsQueryByRepo(groups) {
  const variables = {};
  const parts = groups.map(({ repo, issues, prs }, i) => {
    [variables[`owner_${i}`], variables[`name_${i}`]] = repo.split('/');
    return `repo_${i}: repository(owner: $owner_${i}, name: $name_${i}) {\n    ${targetFields(issues, prs)}\n  }`;
  });
  const params = groups.map((_, i) => `$owner_${i}: String!, $name_${i}: String!`).join(', ');
  return { query: `query(${params}) {\n  ${parts.join('\n  ')}\n}\n${PR_FIELDS}`, variables };
}

const run = (gh, args) => {
  const r = gh(args);
  if (r.code !== 0) throw new GithubUnavailable(`gh ${args.slice(0, 2).join(' ')} exited ${r.code}: ${String(r.stderr).trim()}`);
  try { return JSON.parse(r.stdout); } catch { throw new GithubUnavailable('gh returned unreadable JSON'); }
};
const graphql = (gh, args) => {
  const res = run(gh, ['api', 'graphql', ...args]);
  if (res.errors?.length) throw new GithubUnavailable(`GraphQL error: ${JSON.stringify(res.errors).slice(0, 300)}`);
  return res.data;
};

// ---- The source the ledger lives in (§6): an issue or discussion body, or an issue or discussion comment ----
// A discussion comment source also carries `nodeId`, its GraphQL id.

const restPath = (repo, src) => (src.kind === 'comment' ? `repos/${repo}/issues/comments/${src.id}` : `repos/${repo}/issues/${src.number}`);
const repoVars = (repo) => { const [owner, name] = repo.split('/'); return ['-f', `owner=${owner}`, '-f', `name=${name}`]; };
const READ_DISCUSSION = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { discussion(number: $number) { id body authorAssociation author { login } } } }';
const UPDATE_DISCUSSION = 'mutation($id: ID!, $body: String!) { updateDiscussion(input: { discussionId: $id, body: $body }) { discussion { id } } }';
const READ_DISCUSSION_COMMENT = 'query($id: ID!) { node(id: $id) { ... on DiscussionComment { body authorAssociation author { login } } } }';
const UPDATE_DISCUSSION_COMMENT = 'mutation($id: ID!, $body: String!) { updateDiscussionComment(input: { commentId: $id, body: $body }) { comment { id } } }';
const ADD_DISCUSSION_COMMENT = 'mutation($id: ID!, $body: String!) { addDiscussionComment(input: { discussionId: $id, body: $body }) { comment { id databaseId } } }';
const inDiscussion = (src) => src.kind === 'comment' && src.parent?.kind === 'discussion';
const authorOf = (login, association) => ({ author: login ?? '', association });

export const sourceUrl = (repo, src) => (src.kind === 'comment'
  ? `https://github.com/${repo}/${src.parent?.kind === 'discussion' ? `discussions/${src.parent.number}#discussioncomment-` : `issues/${src.parent?.number}#issuecomment-`}${src.id}`
  : `https://github.com/${repo}/${src.kind === 'discussion' ? 'discussions' : 'issues'}/${src.number}`);

/** → { body, author, association }, plus `id` (its node id) for a discussion. Throws GithubUnavailable. */
export function readSource({ repo, src, gh }) {
  if (inDiscussion(src)) {
    const c = graphql(gh, ['-f', `query=${READ_DISCUSSION_COMMENT}`, '-f', `id=${src.nodeId}`])?.node;
    if (!c) throw new GithubUnavailable(`discussion comment ${src.id} not found`);
    return { body: c.body ?? '', ...authorOf(c.author?.login, c.authorAssociation) };
  }
  if (src.kind !== 'discussion') {
    const r = run(gh, ['api', restPath(repo, src)]);
    return { body: r.body ?? '', ...authorOf(r.user?.login, r.author_association) };
  }
  const d = graphql(gh, ['-f', `query=${READ_DISCUSSION}`, ...repoVars(repo), '-F', `number=${src.number}`])?.repository?.discussion;
  if (!d) throw new GithubUnavailable(`discussion #${src.number} not found`);
  return { body: d.body ?? '', id: d.id, ...authorOf(d.author?.login, d.authorAssociation) };
}

// `fn(file)` with `body` in a file of a private temporary directory, so the text never becomes argv.
function withBodyFile(body, fn) {
  const tmp = mkdtempSync(join(tmpdir(), 'dev-batch-body-'));
  const file = join(tmp, 'body.md');
  try {
    writeFileSync(file, body);
    return fn(file);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Replaces the whole body. It reaches gh as `body=@<file>`, never as argv text. */
export function writeSource({ repo, src, body, was, gh }) {
  const found = src.kind === 'discussion' && readSource({ repo, src, gh }); // #202 F045: the node-ID lookup is a read too
  if (found && was !== undefined && found.body !== was) return false; // a body other than `was`, the read the caller compared: nothing written
  withBodyFile(body, (file) => {
    if (inDiscussion(src)) graphql(gh, ['-f', `query=${UPDATE_DISCUSSION_COMMENT}`, '-f', `id=${src.nodeId}`, '-F', `body=@${file}`]);
    else if (src.kind !== 'discussion') run(gh, ['api', '-X', 'PATCH', restPath(repo, src), '-F', `body=@${file}`]);
    else graphql(gh, ['-f', `query=${UPDATE_DISCUSSION}`, '-f', `id=${found.id}`, '-F', `body=@${file}`]);
  });
  return true;
}

/** A new comment by the signed-in account on `parent` ({ kind: 'issue' | 'discussion', number }) → it as a source. */
export function createComment({ repo, parent, body, gh }) {
  const src = withBodyFile(body, (file) => {
    if (parent.kind === 'issue') return { id: run(gh, ['api', '-X', 'POST', `repos/${repo}/issues/${parent.number}/comments`, '-F', `body=@${file}`]).id };
    const id = readSource({ repo, src: parent, gh }).id;
    const c = graphql(gh, ['-f', `query=${ADD_DISCUSSION_COMMENT}`, '-f', `id=${id}`, '-F', `body=@${file}`])?.addDiscussionComment?.comment;
    return { id: c?.databaseId, nodeId: c?.id };
  });
  // The id names the batch's state directory: never trust it to be a number.
  if (!Number.isSafeInteger(src.id) || src.id < 1) throw new GithubUnavailable(`unexpected comment id ${JSON.stringify(src.id)}`);
  return { kind: 'comment', id: src.id, parent, ...(src.nodeId && { nodeId: src.nodeId }) };
}

/** 'issue' | 'discussion' | 'pull-request' | null for number N. gh exits 1 when one lookup is NOT_FOUND; the other answers. */
export function sourceKind({ repo, number, gh }) {
  const target = resolve({ repo, number, kind: null, comment: null }, gh);
  return target.kind === 'pull' ? 'pull-request' : target.kind ?? null;
}

/** The node id of discussion #number's comment with database id `id`, paging its comments; null when absent. */
export function discussionCommentNode({ repo, number, id, gh }) {
  const target = resolve({ repo, kind: 'discussion', number, comment: { kind: 'discussion-comment', id } }, gh);
  if (target.missing === 'parent') throw new GithubUnavailable(`discussion #${number} not found`);
  return target.nodeId ?? null;
}

/** raw = { repo, repository: { issue_<N>: node }, extra: { <N>: REST comments } }; throws GithubUnavailable. */
const queryFacts = (gh, { query, variables }) => {
  const res = run(gh, ['api', 'graphql', '-f', `query=${query}`, ...Object.entries(variables).flatMap(([k, v]) => ['-f', `${k}=${v}`])]);
  if (res.errors?.length || !res.data) throw new GithubUnavailable(`GraphQL error: ${JSON.stringify(res.errors ?? 'no data').slice(0, 300)}`);
  return res.data;
};
// gh follows every Link header before returning the slurped pages.
function allLabels(gh, repo, number) {
  const pages = run(gh, ['api', '--paginate', '--slurp', `repos/${repo}/issues/${number}/labels?per_page=100`]);
  if (!Array.isArray(pages) || !pages.length || !pages.every((page) => Array.isArray(page) && page.every((l) => typeof l?.name === 'string'))) {
    throw new GithubUnavailable(`incomplete labels for ${repo}#${number}`);
  }
  return pages.flat();
}

function completeLabels(gh, repo, number, node) {
  const labels = node?.labels;
  if (!Number.isSafeInteger(labels?.totalCount) || !Array.isArray(labels.nodes) || labels.totalCount < labels.nodes.length ||
      !labels.nodes.every((l) => typeof l?.name === 'string')) throw new GithubUnavailable(`incomplete labels for ${repo}#${number}`);
  if (labels.nodes.length < labels.totalCount) {
    labels.nodes = allLabels(gh, repo, number);
    if (labels.nodes.length !== labels.totalCount) throw new GithubUnavailable(`label count changed for ${repo}#${number}`);
  }
}

// Check the same issue and PR identities at the last read before a launch can retire a worker or take a lock.
export function launchHolds({ gh, repo, issue, prs }) {
  const targets = [[issue, 'issue'], ...[...new Set(prs.filter((n) => n != null))].map((pr) => [pr, 'PR'])];
  return targets.filter(([n]) => allLabels(gh, repo, n).some((l) => l.name === 'hold')).map(([n, kind]) => `${kind} ${repo}#${n}`);
}

function rawFacts(gh, repo, repository, issues, prs = []) {
  if (!repository) throw new GithubUnavailable(`GraphQL error: no data for ${repo}`);
  const extra = {};
  for (const n of new Set(prs)) {
    const pr = repository[`pr_${n}`];
    if (pr?.number !== n || pr.baseRepository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) throw new GithubUnavailable(`PR ${repo}#${n} not found`);
    completeLabels(gh, repo, n, pr);
  }
  for (const n of issues) {
    const node = repository[`issue_${n}`];
    if (!node) throw new GithubUnavailable(`issue #${n} not found`);
    completeLabels(gh, repo, n, node);
    if (node.__typename === 'PullRequest') continue;
    if (node.__typename !== 'Issue') throw new GithubUnavailable(`unknown type for ${repo}#${n}`);
    // shortcut: a full REST re-read replaces the GraphQL page when it overflowed; fine until comment counts need streaming.
    if (node.comments.totalCount > 100) extra[n] = run(gh, ['api', '--paginate', '--slurp', `repos/${repo}/issues/${n}/comments`]).flat();
  }
  return { repo, repository, extra };
}

export function fetchFacts({ repo, issues, prs, gh }) {
  return rawFacts(gh, repo, queryFacts(gh, factsQuery(repo, issues, prs)).repository, issues, prs);
}

/** #56: { [repo]: raw } from one request, `groups` = [{ repo, issues }]. D6: any error throws for every repository. */
export function fetchFactsByRepo({ groups, gh }) {
  const data = queryFacts(gh, factsQueryByRepo(groups));
  return Object.fromEntries(groups.map(({ repo, issues, prs }, i) => [repo, rawFacts(gh, repo, data[`repo_${i}`], issues, prs)]));
}

const time = (x) => String(x ?? '');
const newest = (times) => times.filter(Boolean).reduce((a, b) => (b > a ? b : a), '') || null;
const firstLine = (body) => String(body ?? '').split(/\r\n|\n|\r/)[0].trim();
export const unmarked = body => !/<!-- dev-[a-z-]+/.test(body);
const isTrusted = (c, login) => TRUSTED.has(c.association) || c.author === login;
const byTime = (a, b) => (time(a.createdAt) < time(b.createdAt) ? -1 : time(a.createdAt) > time(b.createdAt) ? 1 : 0);

const normalizeGql = (c) => ({ id: c.databaseId, editedAt: c.lastEditedAt, editor: c.editor?.login, author: c.author?.login ?? '', association: c.authorAssociation, createdAt: c.createdAt, body: c.body ?? '', url: c.url });
const normalizeRest = (c) => ({ id: c.id, editedAt: c.updated_at, author: c.user?.login ?? '', association: c.author_association, createdAt: c.created_at, body: c.body ?? '', url: c.html_url });

// §9: the issue's priority from its labels, 0 the highest: `P0`–`P9`, `priority:P1`, `priority/high`, `high priority`.
// Several labels take the highest; none is null, which dispatch ranks as P2. A bare `high` or `low` is not a priority.
const LEVEL = { critical: 0, urgent: 0, blocker: 0, highest: 0, high: 1, medium: 2, normal: 2, low: 3, lowest: 4 };
export function priorityOf(labels) {
  const levels = labels.map((label) => {
    const s = String(label).trim().toLowerCase();
    const m = /^(?:priority\s*[:/_-]?\s*)?p(\d)$/.exec(s) ?? /^priority\s*[:/_-]?\s*([a-z]+)$/.exec(s) ?? /^([a-z]+)[\s_-]+priority$/.exec(s);
    return !m ? undefined : /^\d$/.test(m[1]) ? Number(m[1]) : LEVEL[m[1]];
  }).filter((n) => n !== undefined);
  return levels.length ? Math.min(...levels) : null;
}

function ledgerReopens(body) {
  // Earlier terminal reports could translate the ledger label. The ID/count pairs keep their spelling.
  const ledger = body.match(/^Ledger:[ \t]*(.*)$/m)?.[1]
    ?? body.match(/^[^\n:：|>]+[:：][ \t]*(F\d+[ \t]+reopens=\d+.*)$/m)?.[1];
  if (ledger?.trim() === 'none') return 0;
  const counts = Array.from((ledger ?? '').matchAll(/\bF\d+[ \t]+reopens=(\d+)(?=\s|$|[·,;])/g), (m) => Number(m[1]))
    .filter(Number.isSafeInteger);
  return counts.length ? Math.max(...counts) : null;
}

<<<<<<< HEAD
// A batch can first see a long PR after an item's origin has fallen off the GraphQL page.
// Backfill only its review-item history. Progress and eligibility use their usual snapshot.
function itemsAcrossRounds(pr, publications, login, gh) {
  const earlier = [];
  for (const [connection, path, timestamp] of [
    [pr.comments, `issues/${pr.number}/comments`, 'created_at'],
    [pr.reviews, `pulls/${pr.number}/reviews`, 'submitted_at'],
  ]) {
    if (!gh || connection.nodes.length >= (connection.totalCount ?? 0)) continue;
    const recent = new Set(connection.nodes.map(p => p.url));
    const pages = run(gh, ['api', '--paginate', '--slurp', `repos/${pr.baseRepository.nameWithOwner}/${path}?per_page=100`]);
    for (const record of pages.flat()) {
      if (!record[timestamp] || recent.has(record.html_url)) continue;
      const publication = normalizeRest(record);
      if (isTrusted(publication, login)) earlier.push({ ...publication, createdAt: record[timestamp] });
    }
  }
  return reviewItems(earlier.length ? [...earlier, ...publications].sort(byTime) : publications);
=======
// Read all pages when the PR query window cannot account for every published round.
function historyNodes(pr, kind, gh) {
  const { nodes, totalCount } = pr[kind];
  if (nodes.length === totalCount || (totalCount == null && nodes.length < (kind === 'comments' ? 100 : 50))) return nodes;
  const repo = pr.baseRepository.nameWithOwner;
  if (!gh) throw new GithubUnavailable(`incomplete ${kind} for ${repo}#${pr.number}`);
  const all = allPublications(repo, pr.number, kind, args => run(gh, args));
  if (totalCount != null && all.length !== totalCount) throw new GithubUnavailable(`${kind} count changed for ${repo}#${pr.number}`);
  return all;
>>>>>>> 843fcb6d6b5aa54d6e469353be1ea533faca6fd5
}

// A declaration is a top-level Markdown comment. Examples in code blocks and quotes are just text.
function markedDefaults({ url, body }) {
  if (!url || !body?.includes('<!-- dev-review-pr:default ')) return [];
  const nodes = fromMarkdown(body).children;
  const lines = body.split(/\r\n|[\r\n]/);
  const choices = new Map();
  for (const [i, node] of nodes.entries()) {
    const id = node.type === 'html' && /^<!-- dev-review-pr:default (F\d{3,}) -->$/.exec(node.value.trim())?.[1];
    if (!id || choices.has(id)) continue;
    const next = nodes[i + 1];
    const choice = ['paragraph', 'list', 'heading'].includes(next?.type) ? lines[next.position.start.line - 1].trim() : '';
    choices.set(id, choice);
  }
  return choices.size ? [{ url, choices: Array.from(choices, ([id, choice]) => ({ id, choice })) }] : [];
}

<<<<<<< HEAD
// Read the current run in publication order. Each observation keeps its permalink, including the
// reviewer report that first qualified when a later writer disposition is already on the PR.
function reviewProgress(pr, login, sessions, gh) {
  const trusted = c => isTrusted({ association: c.authorAssociation, author: c.author?.login }, login);
  const comments = pr.comments.nodes.filter(trusted);
  const publications = [...comments, ...pr.reviews.nodes.filter((r) => r.submittedAt && trusted(r))
    .map((r) => ({ ...r, createdAt: r.submittedAt }))].sort(byTime);
  const reports = publications.flatMap((c) => {
    const marker = REPORT.exec(firstLine(c.body));
    if (!marker || !Number.isSafeInteger(+marker[2]) || +marker[2] < 1) return [];
    return [{ run: marker[1], round: Number(marker[2]), phase: marker[3], publication: c }];
  });
  const latest = reports.at(-1);
  const launches = sessions.filter((s) => s.stage === 'review' && s.pr === pr.number && s.runId);
=======
function reviewProgress(pr, login, sessions, gh) {
  const comments = historyNodes(pr, 'comments', gh);
  const reports = publishedReports(comments, historyNodes(pr, 'reviews', gh), login);
  // A late disposition from an older run cannot supersede a newer launch or its first report.
  const starts = new Map();
  for (const report of reports) if (!starts.has(report.run)) starts.set(report.run, report);
  const latest = [...starts.values()].at(-1);
  const launches = sessions.filter(s => s.stage === 'review' && s.pr === pr.number);
>>>>>>> 843fcb6d6b5aa54d6e469353be1ea533faca6fd5
  const launch = launches.at(-1);
  const newerLaunch = launch?.runId && launch.runId !== latest?.run && Date.parse(latest?.at) < Date.parse(launch.startedAt);
  const run = (newerLaunch ? starts.get(launch.runId) : latest)?.run ?? null;
  const record = run ? launches.findLast(s => s.runId === run) : launch;
  let budget = record?.runId === run ? record.rounds : null;
  let reopens = null;
  let verdict = null;
  const published = new Set();
  const observations = [];
  for (const report of reports) {
    const { run: id, round, phase, body, url } = report;
    published.add(`${id}:${round}`);
    if (id !== run) continue;
    budget = report.budget ?? budget;
    if (report.reviewer) {
      const count = ledgerReopens(body);
      if (count != null) reopens = Math.max(reopens ?? 0, count);
      verdict = report.verdict;
    }
    observations.push({ round, phase, budget, reopens, url, publishedRounds: published.size });
  }
  const last = observations.at(-1);
<<<<<<< HEAD
  return { run, round: last?.round ?? null, phase: last?.phase ?? null,
    budget, reopens, reviewEnded, observations, defaults: comments.flatMap(markedDefaults),
    reviewItems: itemsAcrossRounds(pr, publications, login, gh) };
=======
  const reviewEnded = ['blocked', 'budget-exhausted'].includes(verdict) ? verdict : null;
  return { run, round: last?.round ?? null, phase: last?.phase ?? null, budget, reopens, reviewEnded, observations,
    defaults: comments.filter(c => trustedPublication(c, login)).flatMap(markedDefaults),
    previousReview: launch || run ? { runId: run ?? record?.runId, rounds: record?.rounds ?? budget,
      config: record?.reviewConfig, session: record?.name, verdict, reports: reports.filter(r => r.run === run) } : null };
>>>>>>> 843fcb6d6b5aa54d6e469353be1ea533faca6fd5
}

function prFacts(pr, login, sessions, gh) {
  const comments = pr.comments.nodes;
  const reviews = pr.reviews.nodes;
  const commit = pr.commits.nodes[0]?.commit;
  const rollup = commit?.statusCheckRollup?.state;
  return {
    number: pr.number, state: pr.state, merged: pr.merged, head: pr.headRefOid,
    checks: !rollup ? 'none' : rollup === 'PENDING' || rollup === 'EXPECTED' ? 'pending' : 'done',
    evidence: reviewEvidence({ headRefOid: pr.headRefOid, comments, reviews }),
    ...reviewProgress(pr, login, sessions, gh),
    lastActivity: newest([...comments.map((c) => c.createdAt), ...reviews.map((r) => r.submittedAt), commit?.committedDate]),
  };
}

/** IssueFacts for one issue of `raw`. `sessions` are the row's session records, `pr` the PR its ledger row names. */
export function issueFacts(raw, issue, { repo, login, sessions = [], pr: rowPr = null, held = false, gh }) {
  const node = raw.repository[`issue_${issue}`];
  const labels = (node.labels?.nodes ?? []).map((l) => l.name);
  const directPr = node.__typename === 'PullRequest';
  const labelHolds = labels.includes('hold') ? [`${directPr ? 'PR' : 'issue'} ${repo}#${issue}`] : [];
  if (directPr) return { directPr, labels, labelHolds, priority: null };
  const rest = raw.extra?.[issue];
  const comments = rest ? rest.map(normalizeRest) : node.comments.nodes.map(normalizeGql);
  const task = selectTask({
    repo, issue, login, scanComplete: comments.length >= node.comments.totalCount, issueBody: node.body ?? '',
    comments: comments.map(({ id, author, body }) => ({ id, author, body })),
  });

  const mine = comments.filter((c) => isTrusted(c, login)).sort(byTime);
  const vRe = new RegExp(`^<!-- dev-batch:verdict issue=${issue} revision=(\\d+) state=(ready|owner|not-ready) -->$`);
  const verdicts = mine.filter(c => vRe.test(firstLine(c.body)));
  const v = verdicts.findLast(c => Number(firstLine(c.body).match(vRe)[1]) === task.revision) ?? verdicts.at(-1);
  const vm = v && firstLine(v.body).match(vRe);
  const verdict = vm ? { revision: Number(vm[1]), state: vm[2], at: v.createdAt, id: v.id } : null;

  const q = mine.filter((c) => firstLine(c.body) === `<!-- dev-batch:owner issue=${issue} -->`).at(-1);
  // §11: after the question, no agent marker, posted while no session of the row ran. A session runs from its start
  // until it ended, or until it left `working` (I4: an idle session that was not stopped); an open window has neither.
  const during = (t) => sessions.some(({ startedAt: from, endedAt, idleAt }) => {
    const to = endedAt ?? idleAt;
    return Date.parse(t) >= Date.parse(from) && (!to || Date.parse(t) <= Date.parse(to));
  });
  const replies = q && mine.filter((c) => time(c.createdAt) > time(q.createdAt) && unmarked(c.body) && !during(c.createdAt));
  const ownerQuestion = q ? { url: q.url, at: q.createdAt, editedAt: q.editedAt, editor: q.editor, body: q.body, replies, beforeVerdict: mine.indexOf(q) < mine.indexOf(v) } : null;
  const ownerAnswer = replies?.length ? { at: replies[0].createdAt } : null;

  // C1: the task's own PR, by the signed-in login into this repository. The row's PR stays unless it was closed
  // unmerged, or it only mentions the issue and a closing PR now exists; otherwise a closing PR, else a cross-reference
  // that will close the issue or came after the implement session started. A PR merged before the row's first launch
  // is never this batch's work, except a closing PR of an issue closed as completed (NB1: a hand merge, or an issue added
  // closed). C30: a closed issue takes only its own merged closing PR, and only when closed as completed.
  const since = (list) => list.map((x) => x.startedAt).filter(Boolean).sort()[0] ?? null;
  const after = (t, from) => !!from && Date.parse(t) >= Date.parse(from);
  const ours = (p) => !!p?.number && p.author?.login === login && p.baseRepository?.nameWithOwner?.toLowerCase() === repo.toLowerCase();
  const live = (p) => p.state === 'OPEN' || (p.merged && after(p.mergedAt, since(sessions)));
  const closedAs = node.state === 'CLOSED' ? (node.stateReason ?? 'closed').toLowerCase().replace(/_/g, ' ') : null;
  const completed = node.state === 'CLOSED' && (node.stateReason ?? 'COMPLETED') === 'COMPLETED'; // older data has no reason
  const closing = node.closedByPullRequestsReferences.nodes.filter((p) => ours(p) && (live(p) || (completed && p.merged)));
  const refs = node.timelineItems.nodes.filter(({ source: p, willCloseTarget }) => ours(p) && live(p)
    && ((p.state === 'OPEN' && willCloseTarget) || after(p.createdAt, since(sessions.filter((x) => x.stage === 'implement'))))).map((t) => t.source);
  const kept = rowPr && [...node.closedByPullRequestsReferences.nodes, ...(closing.length ? [] : node.timelineItems.nodes.map((t) => t.source))]
    .find((p) => ours(p) && p.number === rowPr && p.state !== 'CLOSED');
  const best = closedAs ? completed && closing.find((p) => p.merged) : kept || (closing.length ? closing : refs).sort((x, y) => y.number - x.number)[0];
  // A held row reads its recorded PR for display only. It never selects the task's PR.
  const recorded = raw.repository[`pr_${rowPr}`] ?? (held && [...node.closedByPullRequestsReferences.nodes, ...node.timelineItems.nodes.map((t) => t.source)]
    .find((p) => p?.number === rowPr && p.baseRepository?.nameWithOwner?.toLowerCase() === repo.toLowerCase()));
  if (best && gh) completeLabels(gh, repo, best.number, best);
  const pr = best ? prFacts(best, login, sessions, gh) : null;
  // A label on a different recorded PR can pin the display even at the final launch check.
  const inspectRecorded = held || (recorded && recorded.number !== pr?.number);
  for (const p of [recorded, best]) {
    const source = `PR ${repo}#${p?.number}`;
    if (p?.labels?.nodes.some((l) => l.name === 'hold') && !labelHolds.includes(source)) labelHolds.push(source);
  }

  // I3 (§11): the /goal line runs with permission mode auto, so it counts only from a body last written by a trusted
  // hand (a trusted author, or a last editor who is the signed-in login or trusted here), and only when it names the
  // current task comment, as dev-refine-issue writes it ("/goal Execute from <permalink>. …").
  const trusted = new Set(comments.filter((c) => TRUSTED.has(c.association)).map((c) => c.author)).add(login);
  const taskUrl = task.action === 'use-current' && `https://github.com/${repo}/issues/${issue}#issuecomment-${task.commentId}`;
  const line = taskUrl && (TRUSTED.has(node.authorAssociation) || trusted.has(node.editor?.login)) ? goalLine(node.body ?? '') : null;
  const goal = line && [...line.matchAll(/https:\/\/github\.com\/\S+?#issuecomment-\d+/g)].some((m) => m[0] === taskUrl) ? line : null;

  return {
    labelHolds,
    task, goal, taskBody: goal ? comments.find((c) => c.id === task.commentId).body : null,
    verdict, ownerQuestion, ownerAnswer, pr, closedAs, priority: priorityOf(labels), labels,
    ...(inspectRecorded && { recorded: recorded ? prFacts(recorded, login, sessions, gh) : null }),
    ...(held && { completed }),
    lastActivity: newest([...comments.map((c) => c.createdAt), pr?.lastActivity]),
  };
}
