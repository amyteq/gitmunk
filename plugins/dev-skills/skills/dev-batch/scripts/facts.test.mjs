import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { questionKey } from './interviews.mjs';
import { decision, digest } from './decisions.mjs';
import { advance } from './advance.mjs';
import { createComment, discussionCommentNode, factsQuery, factsQueryByRepo, fetchFacts, fetchFactsByRepo, issueFacts, priorityOf, readSource, sourceKind, sourceUrl, writeSource, GithubUnavailable } from './facts.mjs';

const REPO = 'example-org/example-repo';
const LOGIN = 'bot-user';
const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const base = () => JSON.parse(readFileSync(new URL('./fixtures/facts-base.json', import.meta.url), 'utf8'));
// raw as fetchFacts returns it, after the test has edited the issue node.
const build = (edit = () => {}) => {
  const res = base();
  edit(res.data.repository.issue_41);
  return { repo: REPO, repository: res.data.repository, extra: {} };
};
const facts = (raw, opts = {}) => issueFacts(raw, 41, { repo: REPO, login: LOGIN, sessions: [], ...opts });
const comment = (body, over = {}) => ({ databaseId: 9, body, authorAssociation: 'OWNER', createdAt: '2026-01-03T00:00:00Z', url: 'https://github.com/example-org/example-repo/issues/41#issuecomment-9', author: { login: LOGIN }, ...over });
const report = (round, phase, verdict, head = SHA1, at = '2026-01-03T00:00:00Z') => ({
  body: `<!-- dev-review-pr: RUN1 round=${round} phase=${phase} -->\nReviewed head: [x](https://github.com/example-org/example-repo/commit/${head})\nBase: [y](https://github.com/example-org/example-repo/commit/${SHA2})\nVerdict: ${verdict}`,
  authorAssociation: 'OWNER', createdAt: at, url: `https://github.com/example-org/example-repo/pull/50#issuecomment-${round}`, author: { login: LOGIN },
});
const pr = (node) => node.closedByPullRequestsReferences.nodes[0];

test('review progress uses the current run, its reported budget and its reviewer ledger across both transports', () => {
  const raw = build();
  const p = pr(raw.repository.issue_41);
  const observe = (sessions = []) => {
    const { run, round, budget, reopens } = facts(raw, { sessions }).pr;
    return [run, round, budget, reopens];
  };
  const publish = (id, phase, round, text, extra = {}) => {
    const entry = comment(`<!-- dev-review-pr: ${id} round=${round} phase=${phase} -->\n${text}`, extra);
    p.comments.nodes.push(entry);
    return entry;
  };
  publish('old', 'review', 7, '## Review 7/10\nLedger: F009 reopens=9');
  publish('current', 'review', 3, '~~~~md\r\n## Review 3/90\r\nLedger: F001 reopens=99\r\n~~~\r\nLedger: none\r\n~~~~');
  publish('other', 'review', 6, 'Ledger: F999 reopens=10', { author: { login: 'other' }, authorAssociation: 'NONE' });
  assert.deepEqual(observe(), ['current', 3, null, null]);
  const launch = { stage: 'review', pr: 50, runId: 'current', rounds: 8 };
  assert.deepEqual(observe([launch]), ['current', 3, 8, null]);
  assert.deepEqual(observe([{ ...launch, runId: 'old' }]), ['current', 3, null, null]);
  publish('current', 'review', 3, 'Ledger: [F001](#earlier) `reopens=2` resolved');
  assert.deepEqual(observe(), ['current', 3, null, null]);
  publish('current', 'review', 3, '## Revisión — ronda 3 / 8\nLedger: none');
  assert.deepEqual(observe(), ['current', 3, 8, 0]);
  publish('current', 'review', 3, '## Revisión — ronda 3 / 8\nRegistro: F001 reopens=1 abierto · F002 reopens=2 [resuelto](#anterior)\nVerdict: continue');
  assert.deepEqual(observe(), ['current', 3, 8, 2]);
  publish('current', 'writer', 3, 'Ledger: F001 reopens=50');
  assert.deepEqual(observe(), ['current', 3, 8, 2]);
  publish('current', 'closing-review', 8, 'Ledger: F001 reopens=1 · F002 reopens=2');
  assert.deepEqual(observe(), ['current', 8, 8, 2]);
  const url = `https://github.com/${REPO}/pull/50#pullrequestreview-1`;
  p.reviews.nodes.push({ state: 'APPROVED', submittedAt: '2026-01-04T00:00:00Z', url, author: { login: 'reviewer' },
    authorAssociation: 'MEMBER', commit: { oid: SHA1 }, body: `<!-- dev-review-pr: current round=8 phase=final-review -->
## Revisión final — 8 / 8
Base: ${SHA2} · Reviewed head: ${SHA1}
Ledger: F001 reopens=1 resuelto · F002 reopens=3 resuelto
Verdict: approval-eligible

---
🔎 codex·example·high · APPROVED` });
  assert.deepEqual(observe(), ['current', 8, 8, 3]);
  assert.equal(facts(raw).pr.observations.at(-1).url, url);
  assert.equal(facts(raw).pr.evidence.kind, 'approved-review');
  assert.equal(facts(raw).pr.previousReview.verdict, 'approval-eligible');
  assert.match(factsQuery(REPO, [41]).query, /reviews\([^)]*\) \{ nodes \{ body /);
  assert.deepEqual(observe([{ ...launch, runId: 'new', startedAt: '2026-01-05T00:00:00Z' }]), [null, null, null, null]);
});

test('review items retain separate identities per publication across rounds, resolutions and submitted reviews', () => {
  const raw = build();
  const p = pr(raw.repository.issue_41);
  const source = report(1, 'review', 'continue');
  source.body += '\n| Scope proposal S1 | Offer a preview? |\n| Scope proposal S2 | Include all files? |';
  const writer = report(2, 'writer', 'continue');
  writer.body += '\n| F001 | fixed-pending-review | beyond-AC B1 | Matching now requires a suffix. | narrow | test | verify |';
  writer.body += '\n| F002 | fixed-pending-review | — | Restore the accepted behaviour. | narrow | test | verify |';
  writer.body += '\n~~~md\n| Scope proposal S3 | Fenced example |\n~~~';
  p.comments.nodes.push(source, writer);
  assert.deepEqual(facts(raw).pr.reviewItems.filter(item => item.url === source.url).map(item => item.id), ['S1', 'S2']);
  p.comments.nodes.push({ ...source, url: source.url + '9', authorAssociation: 'NONE', author: { login: 'outside' } });
  const signed = {
    ...report(3, 'final-review', 'approval-eligible'), authorAssociation: 'MEMBER', author: { login: 'reviewer' },
    url: `https://github.com/${REPO}/pull/50#pullrequestreview-3`, submittedAt: '2026-01-04T00:00:00Z',
  };
  signed.body += `\n| Scope proposal resolved [S2](${source.url}) | Owner declined. |\n| beyond-AC [B1](${writer.url}) | Matching now requires a suffix. |`;
  signed.body += '\n| Scope proposal S1 | Offer case folding? |';
  signed.body += `\n| Scope proposal [S2](${source.url}) | Include all files? |`;
  signed.body += `\n| Scope proposal [S1](${source.url.replace(REPO, REPO.toUpperCase())}) | Offer a preview? |`;
  p.reviews.nodes.push(signed, { ...signed, submittedAt: null, url: signed.url + '8' });
  assert.deepEqual(facts(raw).pr.reviewItems, [
    { kind: 'Scope proposal', id: 'S1', description: 'Offer a preview?', url: source.url },
    { kind: 'beyond-AC', id: 'B1', description: 'Matching now requires a suffix.', url: writer.url },
    { kind: 'Scope proposal', id: 'S1', description: 'Offer case folding?', url: signed.url },
  ]);
});

test('a batch first observing a long PR recovers items outside both publication windows', () => {
  const query = factsQuery(REPO, [41]).query;
  assert.match(query, /comments\(last: 100\) \{ nodes \{ body [^\n]+ totalCount \}/);
  assert.match(query, /reviews\(last: 50\) \{ nodes \{ body [^\n]+ totalCount \}/);
  const raw = build();
  const p = pr(raw.repository.issue_41);
  const origin = `https://github.com/${REPO}/pull/50#issuecomment-10`;
  const change = `https://github.com/${REPO}/pull/50#pullrequestreview-3`;
  const recap = report(4, 'review', 'continue');
  recap.body += `\n| Scope proposal resolved [S2](${origin}) | Declined. |`;
  p.comments = { nodes: [recap], totalCount: 3 };
  p.reviews.totalCount = 1;
  const common = { author_association: 'MEMBER', user: { login: 'reviewer' } };
  const pages = {
    [`repos/${REPO}/issues/50/comments?per_page=100`]: [
      [{ ...common, html_url: origin, created_at: '2026-01-01T00:00:00Z', body: '| Scope proposal S1 | Offer previews? |\n| Scope proposal S2 | Include archived entries? |' }],
      [{ author_association: 'NONE', user: { login: 'visitor' }, html_url: `https://github.com/${REPO}/pull/50#issuecomment-11`,
        created_at: '2026-01-02T00:00:00Z', body: '| Scope proposal S3 | Include drafts? |' }],
      [{ ...common, html_url: recap.url, created_at: recap.createdAt, body: recap.body }],
    ],
    [`repos/${REPO}/pulls/50/reviews?per_page=100`]: [
      [{ ...common, html_url: change, submitted_at: '2026-01-02T00:00:00Z', body: '| beyond-AC B1 | A missing input exits with code 2. |' }],
    ],
  };
  const gh = args => {
    assert.deepEqual(args.slice(0, -1), ['api', '--paginate', '--slurp']);
    return { code: 0, stdout: JSON.stringify(pages[args.at(-1)]) };
  };
  const result = facts(raw, { gh }).pr;
  assert.equal(result.reviewItems.some(item => item.id === 'S3'), false, 'ignore the untrusted REST proposal');
  assert.deepEqual(result.reviewItems.map(item => [item.id, item.url]), [['S1', origin], ['B1', change]]);
  assert.equal(result.evidence.ok, false);
});

test('overflowing PR comment and review windows retrieve the earlier published rounds before dispatch', () => {
  const raw = build();
  const p = pr(raw.repository.issue_41);
  const toRest = c => ({ body: c.body, user: c.author, author_association: c.authorAssociation,
    created_at: c.createdAt, html_url: c.url });
  const first = toRest({ ...report(1, 'review', 'continue'), author: { login: 'maintainer' }, authorAssociation: 'MEMBER' });
  first.body += '\n<!-- dev-review-pr:default F001 -->\nKeep the input order.';
  const last = report(2, 'writer', 'blocked', SHA1, '2026-01-05T00:00:00Z');
  p.comments = { totalCount: 2, nodes: [last] };
  p.reviews = { totalCount: 1, nodes: [] };
  const reads = [];
  const gh = args => {
    reads.push(args);
    const pages = args.at(-1).includes('/pulls/') ? [[{ ...first, state: 'APPROVED', submitted_at: '2026-01-04T00:00:00Z' }]]
      : [[first], [toRest(last)]];
    return { code: 0, stdout: JSON.stringify(pages) };
  };
  const progress = facts(raw, { gh }).pr;
  assert.deepEqual(reads, ['issues/50/comments', 'pulls/50/reviews'].map(path =>
    ['api', '--paginate', '--slurp', `repos/${REPO}/${path}?per_page=100`]));
  assert.deepEqual(progress.observations.map(o => o.publishedRounds), [1, 1, 2]);
  assert.equal(progress.previousReview.verdict, 'approval-eligible');
  assert.deepEqual(progress.defaults, [{ url: first.html_url, choices: [{ id: 'F001', choice: 'Keep the input order.' }] }]);
  assert.throws(() => facts(raw, { gh: () => ({ code: 0, stdout: '[[]]' }) }), /count changed/);
});

test('marked defaults come from trusted task PR comments, including a run overtaken between ticks', () => {
  const raw = build();
  const comments = pr(raw.repository.issue_41).comments.nodes;
  const marked = report(1, 'review', 'continue');
  marked.body += '\r\n<!-- dev-review-pr:default F003 -->\r\nUse one queue.\r\n\r\n'
    + '~~~md\n<!-- dev-review-pr:default F004 -->\nExample only.\n~~~\n'
    + '> <!-- dev-review-pr:default F005 -->\n> Quoted choice.\n'
    + '<!-- dev-review-pr:default F003 -->\nUse one queue.\n\n'
    + '<!-- dev-review-pr:default F006 -->\n- Keep the input order.';
  comments.push({ ...marked, authorAssociation: 'NONE' }); // the signed-in login
  comments.push({ ...marked, author: { login: 'visitor' }, authorAssociation: 'NONE', url: marked.url + '9' });
  const later = report(2, 'writer', 'continue');
  comments.push({ ...later, body: later.body.replace('RUN1', 'RUN2') + '\nDefaults in use: F003 — use one queue.' });
  assert.deepEqual(facts(raw).pr.defaults, [{ url: marked.url, choices: [
    { id: 'F003', choice: 'Use one queue.' }, { id: 'F006', choice: '- Keep the input order.' },
  ] }]);
});

test('priorityOf: common label conventions, the highest wins, none is null', () => {
  const cases = [
    [['P0'], 0], [['priority:P1'], 1], [['priority: P2', 'bug'], 2], [['Priority/High'], 1], [['priority-critical'], 0],
    [['high priority'], 1], [['priority:low', 'P1'], 1], [['priority: medium'], 2], [['bug', 'enhancement'], null],
    [['priority'], null], [['priority:p10'], null], [['high'], null], [[], null],
  ];
  for (const [labels, want] of cases) assert.equal(priorityOf(labels), want, JSON.stringify(labels));
});

test('issueFacts reads the priority from the issue labels; the query asks for them', () => {
  assert.equal(facts(build()).priority, null); // the fixture has no labels
  assert.equal(facts(build((n) => { n.labels = { nodes: [{ name: 'enhancement' }, { name: 'priority:P0' }] }; })).priority, 0);
  assert.match(factsQuery(REPO, [41]).query, /labels\(first: 100\) \{ totalCount nodes \{ name \} \}/);
});

test('ready verdict at the current revision', () => {
  const f = facts(build());
  assert.equal(f.verdict.state, 'ready');
  assert.equal(f.verdict.revision, 1);
  assert.equal(f.task.action, 'use-current');
});

test('a verdict from an untrusted, non-own login is ignored', () => {
  const f = facts(build((n) => {
    n.comments.nodes[1].author.login = 'stranger';
    n.comments.nodes[1].authorAssociation = 'NONE';
  }));
  assert.equal(f.verdict, null);
});

test('goal line', () => {
  const f = facts(build());
  assert.match(f.goal, /^\/goal Execute from https:\/\/github\.com\/example-org\/example-repo\/issues\/41#issuecomment-1\. /);
  assert.equal(facts(build((n) => { n.body = 'Prose\n/goal outside the region\n'; })).goal, null);
});

test('I3: the /goal line counts only from a trusted author or a last editor who is the login or trusted', () => {
  const untrusted = (editor, more = () => {}) => build((n) => { Object.assign(n, { authorAssociation: 'NONE', editor: editor && { login: editor } }); more(n); });
  assert.equal(facts(untrusted(null)).goal, null); // the author wrote the line themselves
  assert.equal(facts(untrusted('stranger')).goal, null); // edited after the refine session wrote it
  assert.match(facts(untrusted(LOGIN)).goal, /^\/goal Execute from /);
  const member = (n) => { n.comments.nodes.push(comment('Looks good.', { databaseId: 12, author: { login: 'maintainer' }, authorAssociation: 'MEMBER' })); n.comments.totalCount = 3; };
  assert.match(facts(untrusted('maintainer', member)).goal, /^\/goal Execute from /);
});

test('I3: the /goal line must name the current task comment', () => {
  const goal = (url) => facts(build((n) => { n.body = n.body.replace('/goal Execute from https://github.com/example-org/example-repo/issues/41#issuecomment-1.', `/goal Execute from ${url}.`); })).goal;
  assert.equal(goal('https://github.com/example-org/example-repo/issues/41#issuecomment-12'), null);
  assert.equal(goal('https://github.com/example-org/example-repo/issues/40#issuecomment-1'), null);
  assert.match(goal('https://github.com/example-org/example-repo/issues/41#issuecomment-1'), /^\/goal /);
  assert.equal(facts(build((n) => { n.comments.nodes.splice(0, 1); n.comments.totalCount = 1; })).goal, null); // no current task comment
});

test('PR by another login is not the task\'s PR', () => {
  assert.equal(facts(build((n) => { pr(n).author.login = 'someone-else'; })).pr, null);
  assert.equal(facts(build()).pr.number, 50);
});

// ---- PR linkage (C1) ----

const LAUNCHED = [{ stage: 'refine', startedAt: '2026-01-01T09:00:00Z', endedAt: '2026-01-01T09:30:00Z' }, { stage: 'implement', startedAt: '2026-01-02T00:00:00Z', endedAt: null }];
const prNode = (number, over = {}) => ({ ...pr(base().data.repository.issue_41), number, ...over });
const xref = (source, willCloseTarget = false) => ({ willCloseTarget, source });

test('C1: a body edit removes the recorded PR when it stops closing the issue', () => {
  const raw = build();
  const node = raw.repository.issue_41;
  const ref = xref(pr(node), true);
  node.timelineItems.nodes.push(ref);
  assert.equal(facts(raw, { pr: 50 }).pr.number, 50);

  node.closedByPullRequestsReferences.nodes = [];
  ref.willCloseTarget = false;
  assert.equal(facts(raw, { pr: 50 }).pr, null);
});

test('C1: historical plain references on a hand-resumed issue need a verified closing relationship', () => {
  const raw = build((n) => { n.closedByPullRequestsReferences.nodes = []; });
  const refs = raw.repository.issue_41.timelineItems.nodes;
  refs.push(xref(prNode(51)));
  assert.equal(facts(raw).pr, null);
  refs.push(xref(prNode(52)));
  assert.equal(facts(raw).pr, null);
  assert.equal(facts(raw, { pr: 51 }).pr, null);
  refs[0].willCloseTarget = true;
  assert.equal(facts(raw).pr.number, 51);
  refs[0].source.author = { login: 'other-author' };
  assert.equal(facts(raw).pr, null);
  refs[0].source = prNode(51, { baseRepository: { nameWithOwner: 'example-org/other-repo' } });
  assert.equal(facts(raw).pr, null);
});

test('C1: a recorded cross-reference needs a closing link or creation since the first implement start', () => {
  const sessions = [...LAUNCHED, { stage: 'implement', startedAt: '2026-01-03T00:00:00Z' }];
  const raw = build(n => { n.closedByPullRequestsReferences.nodes = []; });
  const refs = raw.repository.issue_41.timelineItems.nodes;
  for (const merged of [false, true]) {
    const source = prNode(51, { state: merged ? 'MERGED' : 'OPEN', merged, mergedAt: merged ? '2026-01-02T09:00:00Z' : null });
    refs[0] = xref(source);
    assert.equal(facts(raw, { pr: 51 }).pr, null);
    const selected = facts(raw, { pr: 51, sessions }).pr;
    assert.deepEqual([selected.number, selected.closesIssue], [51, false]);
    source.createdAt = LAUNCHED[1].startedAt;
    refs.push(xref(prNode(52, { createdAt: '2026-01-02T10:00:00Z' })));
    assert.equal(facts(raw, { sessions }).pr.number, 52);
    const kept = facts(raw, { pr: 51, sessions });
    assert.deepEqual([kept.pr.number, kept.droppedPr], [51, undefined]);
    refs.pop();
    source.createdAt = '2026-01-01T23:59:59Z';
    assert.equal(facts(raw, { pr: 51, sessions }).pr, null);
    refs[0].willCloseTarget = true;
    const closing = facts(raw, { pr: 51 }).pr;
    assert.deepEqual([closing.number, closing.closesIssue], [51, true]);
  }
});

test('C1: a closing link from another repository cannot qualify a recorded mention with the same number', () => {
  const raw = build(n => {
    n.closedByPullRequestsReferences.nodes = [];
    const foreign = prNode(51, { baseRepository: { nameWithOwner: 'example-org/other-repo' } });
    n.timelineItems.nodes = [xref(prNode(51)), xref(foreign, true)];
  });
  assert.equal(facts(raw, { pr: 51 }).pr, null);
  assert.equal(facts(raw, { pr: 51, sessions: LAUNCHED }).pr.closesIssue, false);
});

test('C1: dropping a recorded mention allows another qualifying reference to take its place', () => {
  const raw = build(n => {
    n.closedByPullRequestsReferences.nodes = [];
    n.timelineItems.nodes = [xref(prNode(51)), xref(prNode(52), true)];
  });
  assert.equal(facts(raw, { pr: 51 }).pr.number, 52);
});

test('C1: a PR that only mentions the issue is not its PR', () => {
  // An old merged PR by the same login that mentions #41: no PR, so the row never turns merged unworked.
  const old = facts(build((n) => {
    n.closedByPullRequestsReferences.nodes = [];
    n.timelineItems.nodes = [xref(prNode(30, { state: 'MERGED', merged: true, createdAt: '2025-12-01T00:00:00Z', mergedAt: '2025-12-02T00:00:00Z' }))];
  }), { sessions: LAUNCHED });
  assert.equal(old.pr, null);
  // An open sibling PR that mentions #41 never replaces #41's own closing PR #50.
  const sibling = facts(build((n) => { n.timelineItems.nodes = [xref(prNode(57, { createdAt: '2026-01-02T10:00:00Z' }))]; }), { sessions: LAUNCHED });
  assert.equal(sibling.pr.number, 50);
  // A PR into another repository is not the task's PR.
  assert.equal(facts(build((n) => { pr(n).baseRepository.nameWithOwner = 'other-org/example-repo'; })).pr, null);
});

test('C1: a cross-referenced PR counts when it will close the issue, or with no closing PR when it came after the implement session started', () => {
  const only = (ref) => build((n) => { n.closedByPullRequestsReferences.nodes = []; n.timelineItems.nodes = [ref]; });
  assert.equal(facts(only(xref(prNode(60), true))).pr.number, 60); // open, and merging it closes #41
  assert.equal(facts(only(xref(prNode(61, { createdAt: '2026-01-02T01:00:00Z' }))), { sessions: LAUNCHED }).pr.number, 61);
  assert.equal(facts(only(xref(prNode(62, { createdAt: '2026-01-01T23:00:00Z' }))), { sessions: LAUNCHED }).pr, null); // before the implement session
  assert.equal(facts(only(xref(prNode(63, { createdAt: '2026-01-02T01:00:00Z' })))).pr, null); // no implement session at all
});

test('C1: a closing PR merged before the row\'s first launch is never taken; the row\'s PR is kept unless closed unmerged', () => {
  const merged = (mergedAt) => build((n) => { Object.assign(pr(n), { state: 'MERGED', merged: true, mergedAt }); });
  assert.equal(facts(merged('2025-12-31T00:00:00Z'), { sessions: LAUNCHED }).pr, null);
  assert.equal(facts(merged('2026-01-03T00:00:00Z')).pr, null); // never launched: any merge came before its first launch
  assert.equal(facts(merged('2026-01-03T00:00:00Z'), { sessions: LAUNCHED }).pr.merged, true);
  // The row already names #50: a newer closing PR does not replace it, and an old merge of #50 is still #50's.
  const newer = build((n) => { n.closedByPullRequestsReferences.nodes.push(prNode(70)); });
  assert.equal(facts(newer, { sessions: LAUNCHED }).pr.number, 70);
  assert.equal(facts(newer, { sessions: LAUNCHED, pr: 50 }).pr.number, 50);
  assert.equal(facts(merged('2025-12-31T00:00:00Z'), { sessions: LAUNCHED, pr: 50 }).pr.number, 50);
  // …unless #50 was closed unmerged.
  const closed = build((n) => { pr(n).state = 'CLOSED'; n.closedByPullRequestsReferences.nodes.push(prNode(70)); });
  assert.equal(facts(closed, { sessions: LAUNCHED, pr: 50 }).pr.number, 70);
  // A mention-only PR the row took while no closing PR existed gives way once the issue's own closing PR appears.
  const later = build((n) => { n.timelineItems.nodes = [xref(prNode(57, { createdAt: '2026-01-02T01:00:00Z' }))]; });
  assert.equal(facts(later, { sessions: LAUNCHED, pr: 57 }).pr.number, 50);
});

const mergedPr = (number, over = {}) => prNode(number, { state: 'MERGED', merged: true, mergedAt: '2026-01-03T00:00:00Z', ...over });
const closedIssue = ({ source = mergedPr(51), willCloseTarget = false, links = [], stateReason = 'COMPLETED' } = {}) => build(n => {
  Object.assign(n, { state: 'CLOSED', stateReason });
  n.closedByPullRequestsReferences.nodes = links;
  n.timelineItems.nodes = [xref(source, willCloseTarget)];
});

for (const [n, state] of [[1, 'OPEN'], [2, 'CLOSED']]) {
  for (const recorded of [51, null]) {
    test(`#267 AC-5 case ${n} null timeline entry on ${state} issue, recorded PR=${recorded}`, () => {
      const raw = closedIssue();
      const issue = raw.repository.issue_41;
      if (state === 'OPEN') Object.assign(issue, { state, stateReason: null });
      const options = { pr: recorded, sessions: LAUNCHED };
      const expected = facts(raw, options);
      assert.equal(expected.pr?.number ?? null, state === 'OPEN' ? 51 : recorded);
      issue.timelineItems.nodes.unshift(null);
      assert.deepEqual(facts(raw, options), expected);
    });
  }
}

for (const [name, state, status, next] of [
  ['1 completed', 'CLOSED', 'merged', ''],
  ['2 open', 'OPEN', 'merging', 'merged; waiting for the issue to close'],
]) {
  test(`#265 AC-2 case ${name} issue keeps the recorded merge with a null closing PR`, () => {
    const raw = closedIssue({ links: [null] });
    raw.repository.issue_41.state = state;
    const row = { issue: 41, status: 'reviewing', next: '', pr: 51 };
    const f = facts(raw, { pr: row.pr, sessions: LAUNCHED });
    const result = advance({ row, facts: f, sessions: LAUNCHED, settings: {}, authorized: true });
    assert.equal(f.pr?.number, 51);
    assert.deepEqual([result.status, result.pr, result.next], [status, 51, next]);
  });
}

test('#265 AC-2 case 3 a null entry cannot hide another login’s merged closing PR', () => {
  const raw = closedIssue({ links: [null, mergedPr(50, { author: { login: 'someone-else' } })] });
  assert.equal(facts(raw, { pr: 51, sessions: LAUNCHED }).pr, null);
});

for (const [name, status, next] of [['A', 'merging', 'merged; waiting for the issue to close'], ['B', 'reviewing', '']]) {
  test(`#261 AC-1 case ${name}: a completed issue keeps the recorded merged mention from ${status}`, () => {
    const row = { issue: 41, status, next, pr: 51, head: 'bbbbbbb' };
    const f = facts(closedIssue(), { pr: row.pr, sessions: LAUNCHED });
    const result = advance({ row, facts: f, sessions: LAUNCHED, settings: {}, authorized: true });
    assert.deepEqual([f.pr && f.pr.number, result.status, result.next, result.actions.map(a => a.kind)], [51, 'merged', '', []]);
    assert.equal(f.pr.closesIssue, false);
  });
}

test('#261 AC-3 case 1: a recorded mention opened at implement start counts even with no closure reason', () => {
  const raw = closedIssue({ stateReason: null, source: mergedPr(51, { createdAt: LAUNCHED[1].startedAt }) });
  const f = facts(raw, { pr: 51, sessions: LAUNCHED });
  assert.deepEqual([f.pr?.number, f.pr?.closesIssue], [51, false]);
});

test('#261 AC-3 case 1: a closing PR that never merged does not displace the recorded merge', () => {
  const raw = closedIssue({ links: [prNode(50, { state: 'CLOSED' })] });
  assert.equal(facts(raw, { pr: 51, sessions: LAUNCHED }).pr?.number, 51);
});

test('#261 AC-3 case 2: a recorded closing cross-reference counts without an implement session', () => {
  const f = facts(closedIssue({ willCloseTarget: true }), { pr: 51 });
  assert.deepEqual([f.pr?.number, f.pr?.closesIssue], [51, true]);
});

for (const [name, issue, options, reason = 'completed'] of [
  ['AC-3 case 3: unrecorded mention', {}, { pr: null }],
  ['AC-3 case 4: another login', { source: mergedPr(51, { author: { login: 'someone-else' } }) }],
  ['AC-3 case 5: same number in another repository', { source: mergedPr(51, { baseRepository: { nameWithOwner: 'example-org/other-repo' } }) }],
  ['AC-3 case 6: mention before implementation', { source: mergedPr(51, { createdAt: '2026-01-01T23:59:59Z' }) }],
  ['AC-4 case 1: not planned', { stateReason: 'NOT_PLANNED' }, {}, 'not planned'],
  ['AC-4 case 1: duplicate', { stateReason: 'DUPLICATE' }, {}, 'duplicate'],
  ['AC-4 case 2: open PR', { source: prNode(51) }],
  ['AC-4 case 3: closed unmerged PR', { source: prNode(51, { state: 'CLOSED' }) }],
  ['AC-4 case 4: another login’s merged closing PR', { links: [mergedPr(50, { author: { login: 'someone-else' } })] }],
  ['AC-4 case 5: no implement session', {}, { sessions: [] }],
]) {
  test(`#261 ${name} raises issue-closed`, () => {
    const { pr, sessions } = { pr: 51, sessions: LAUNCHED, ...options };
    const f = facts(closedIssue(issue), { pr, sessions });
    assert.equal(f.pr, null);
    const row = { issue: 41, status: 'reviewing', pr, next: '' };
    const result = advance({ row, facts: f, sessions, settings: {}, authorized: true });
    assert.equal(result.status, 'blocked');
    assert.equal(result.next, `issue closed (${reason}) without a merged PR of this batch`);
    assert.deepEqual(result.actions.map(a => [a.kind, a.judgment]), [['issue-closed', true]]);
  });
}

test('#261 AC-4 case 6: our merged closing PR takes precedence over a different recorded merge', () => {
  const row = { issue: 41, status: 'reviewing', pr: 51, next: '' };
  const f = facts(closedIssue({ links: [mergedPr(50)] }), { pr: row.pr, sessions: LAUNCHED });
  assert.deepEqual([f.pr?.number, f.pr?.closesIssue], [50, true]);
  const result = advance({ row, facts: f, sessions: LAUNCHED, settings: {}, authorized: true });
  assert.deepEqual([result.status, result.pr, result.next, result.actions], ['merged', 50, '', []]);
});

test('NB1: a completed issue keeps its own merged closing PR whenever it merged', () => {
  const closedBy = (over = {}) => build((n) => {
    Object.assign(n, { state: 'CLOSED', stateReason: 'COMPLETED' });
    Object.assign(pr(n), { state: 'MERGED', merged: true, mergedAt: '2025-12-31T00:00:00Z', ...over });
  });
  const hand = facts(closedBy()); // never launched: the owner merged it by hand
  assert.deepEqual([hand.pr?.number, hand.pr?.merged, hand.closedAs], [50, true, 'completed']);
  assert.equal(facts(closedBy(), { sessions: LAUNCHED }).pr?.number, 50); // merged before the first launch
  assert.equal(facts(closedBy({ author: { login: 'someone-else' } })).pr, null); // closed by another login's PR
  assert.equal(facts(closedBy({ baseRepository: { nameWithOwner: 'other-org/example-repo' } })).pr, null);
  const notPlanned = facts(build((n) => { Object.assign(n, { state: 'CLOSED', stateReason: 'NOT_PLANNED' }); n.closedByPullRequestsReferences.nodes = []; }));
  assert.deepEqual([notPlanned.pr, notPlanned.closedAs], [null, 'not planned']);
  // The launch-time floor stays for cross-references, closed issue or not.
  const mention = build((n) => {
    Object.assign(n, { state: 'CLOSED', stateReason: 'COMPLETED' });
    n.closedByPullRequestsReferences.nodes = [];
    n.timelineItems.nodes = [xref(prNode(30, { state: 'MERGED', merged: true, createdAt: '2025-12-01T00:00:00Z', mergedAt: '2025-12-02T00:00:00Z' }))];
  });
  assert.equal(facts(mention).pr, null);
  const row = { issue: 41, status: 'merging', pr: 30, head: 'aaaaaaa', next: '' };
  const recorded = facts(mention, { pr: row.pr });
  const result = advance({ row, facts: recorded, sessions: [], settings: {}, authorized: true });
  assert.deepEqual([recorded.droppedPr, result.status, result.actions[0].kind], [undefined, 'blocked', 'issue-closed']);
  assert.deepEqual([result.pr, result.head], [30, 'aaaaaaa']);
  // An open issue: a never-launched row still takes no merged PR.
  assert.deepEqual([facts(build((n) => { Object.assign(pr(n), { state: 'MERGED', merged: true, mergedAt: '2026-01-03T00:00:00Z' }); })).pr, facts(build()).closedAs], [null, null]);
});

test('NB1 follow-up: a closed issue prefers its merged closing PR over a kept or newer open one', () => {
  const closed = (fn) => build((n) => { Object.assign(n, { state: 'CLOSED', stateReason: 'COMPLETED' }); fn(n); });
  // A: the row reviews open #60 (kept); the owner merges #61 by hand, which closes the issue.
  const a = closed((n) => { n.closedByPullRequestsReferences.nodes = [prNode(60), prNode(61, { state: 'MERGED', merged: true, mergedAt: '2026-01-03T00:00:00Z' })]; });
  assert.deepEqual([facts(a, { sessions: LAUNCHED, pr: 60 }).pr?.number, facts(a, { sessions: LAUNCHED, pr: 60 }).pr?.merged], [61, true]);
  // B: a row never launched, with merged #50 and a newer open #55 of ours.
  const b = closed((n) => { Object.assign(pr(n), { state: 'MERGED', merged: true, mergedAt: '2025-12-31T00:00:00Z' }); n.closedByPullRequestsReferences.nodes.push(prNode(55)); });
  assert.deepEqual([facts(b).pr?.number, facts(b).pr?.merged], [50, true]);
});

test('NB1 follow-up: only an issue closed as completed (or with no reason) keeps an old merged closing PR', () => {
  const reclosed = (stateReason) => build((n) => {
    Object.assign(n, { state: 'CLOSED', stateReason });
    Object.assign(pr(n), { state: 'MERGED', merged: true, mergedAt: '2025-12-31T00:00:00Z' });
  });
  for (const reason of ['NOT_PLANNED', 'DUPLICATE']) assert.equal(facts(reclosed(reason)).pr, null, reason);
  assert.deepEqual([facts(reclosed('NOT_PLANNED')).closedAs, facts(reclosed(null)).pr?.number, facts(reclosed(null)).closedAs], ['not planned', 50, 'closed']);
});

test('approval-eligible at head, stale after a new push', () => {
  const raw = build((n) => { pr(n).comments.nodes.push(report(1, 'final-review', 'approval-eligible')); });
  assert.equal(facts(raw).pr.evidence.ok, true);
  pr(raw.repository.issue_41).headRefOid = SHA2;
  assert.equal(facts(raw).pr.evidence.ok, false);
});

test('review round from the latest dev-review-pr marker', () => {
  const f = facts(build((n) => {
    pr(n).comments.nodes.push(report(1, 'review', 'continue'), report(2, 'writer', 'continue', SHA1, '2026-01-03T02:00:00Z'));
  }));
  assert.equal(f.pr.round, 2);
  assert.equal(f.pr.phase, 'writer');
  assert.equal(f.pr.reviewEnded, null);
});

test('a blocked reviewer report ends the review', () => {
  const f = facts(build((n) => { pr(n).comments.nodes.push(report(3, 'review', 'blocked')); }));
  assert.equal(f.pr.reviewEnded, 'blocked');
});

test('a late writer report cannot supersede a newer run, even before the new run publishes', () => {
  const raw = build();
  const comments = pr(raw.repository.issue_41).comments.nodes;
  comments.push(report(1, 'review', 'continue'), report(1, 'writer', 'blocked', SHA1, '2026-01-05T00:00:00Z'));
  const sessions = [{ stage: 'review', pr: 50, runId: 'new', rounds: 8, startedAt: '2026-01-04T00:00:00Z' }];
  assert.equal(facts(raw, { sessions }).pr.previousReview.runId, 'new');
  assert.equal(facts(raw, { sessions }).pr.run, null);
  const next = report(1, 'review', 'continue', SHA1, '2026-01-04T01:00:00Z');
  comments.push({ ...next, body: next.body.replace('RUN1', 'new') });
  assert.equal(facts(raw, { sessions }).pr.run, 'new');
  assert.equal(facts(raw).pr.run, 'new');
});

test('a usage field in the reviewer signature gives the same round, phase and review end', () => {
  const signed = (verdict, label, usage) => facts(build((n) => {
    const r = report(3, 'review', verdict);
    r.body += `\n\n---\n🔎 codex·pinned-model (requested)·high (requested) · read-only head: [x](https://github.com/example-org/example-repo/commit/${SHA1}) · context: N/A (not emitted) · 2026-01-03 10:00 AEST · 0:05${usage} · ${label}`;
    pr(n).comments.nodes.push(r);
  })).pr;
  for (const [verdict, label, ended] of [['blocked', 'BLOCKED', 'blocked'], ['approval-eligible', 'APPROVAL ELIGIBLE', null]]) {
    const plain = signed(verdict, label, '');
    const withUsage = signed(verdict, label, ' · in 1.24M (cached 1.10M) · out 18k');
    assert.deepEqual([withUsage.round, withUsage.phase, withUsage.reviewEnded], [3, 'review', ended]);
    assert.deepEqual([withUsage.round, withUsage.phase, withUsage.reviewEnded, withUsage.evidence], [plain.round, plain.phase, plain.reviewEnded, plain.evidence]);
  }
});

test('checks: PENDING pending, SUCCESS and FAILURE done, null none', () => {
  const at = (state) => facts(build((n) => { pr(n).commits.nodes[0].commit.statusCheckRollup = state && { state }; })).pr.checks;
  assert.deepEqual(['PENDING', 'SUCCESS', 'FAILURE', null].map(at), ['pending', 'done', 'done', 'none']);
});

test('owner answer: only an unmarked comment outside every session window counts', () => {
  const question = comment(`<!-- dev-batch:owner issue=41 -->\nWhich one?`, { databaseId: 10, createdAt: '2026-01-02T00:00:00Z' });
  const answer = comment('Take option B.', { databaseId: 11, createdAt: '2026-01-02T05:00:00Z' });
  const raw = build((n) => { n.comments.nodes.push(question, answer); n.comments.totalCount = 4; });
  const f = facts(raw);
  assert.equal(f.ownerQuestion.at, '2026-01-02T00:00:00Z');
  assert.deepEqual(f.ownerAnswer, { at: '2026-01-02T05:00:00Z' });
  const during = facts(raw, { sessions: [{ stage: 'implement', startedAt: '2026-01-02T04:00:00Z', endedAt: '2026-01-02T06:00:00Z' }] });
  assert.equal(during.ownerAnswer, null);
  const open = facts(raw, { sessions: [{ stage: 'implement', startedAt: '2026-01-02T04:00:00Z', endedAt: null }] });
  assert.equal(open.ownerAnswer, null);
  // I4: a session that left `working` before the answer (idle, not stopped) no longer runs.
  const idle = facts(raw, { sessions: [{ stage: 'implement', startedAt: '2026-01-02T04:00:00Z', endedAt: null, idleAt: '2026-01-02T04:30:00Z' }] });
  assert.deepEqual(idle.ownerAnswer, { at: '2026-01-02T05:00:00Z' });
});

for (const [n, times, counts] of [
  [4, { endedAt: '2026-01-02T04:30:00Z', idleAt: '2026-01-02T06:00:00Z' }, true],
  [5, { endedAt: '2026-01-02T06:00:00Z' }, false],
]) {
  test(`#269 AC-2 case ${n} a reply ${counts ? 'after' : 'before'} the session end with no earlier idle observation`, () => {
    const at = '2026-01-02T05:00:00Z';
    const raw = build(node => {
      node.comments.nodes.push(
        comment('<!-- dev-batch:owner issue=41 -->\nWhich one?', { databaseId: 10, createdAt: '2026-01-02T04:15:00Z' }),
        comment('Take option B.', { databaseId: 11, createdAt: at }));
      node.comments.totalCount = node.comments.nodes.length;
    });
    const sessions = [{ stage: 'implement', startedAt: '2026-01-02T04:00:00Z', ...times }];
    assert.deepEqual(facts(raw, { sessions }).ownerAnswer, counts ? { at } : null);
  });
}

test('lastActivity is the newest of issue comments, PR comments, reviews and the head commit', () => {
  assert.equal(facts(build()).lastActivity, '2026-01-02T09:00:00Z');
  const f = facts(build((n) => { pr(n).reviews.nodes.push({ state: 'COMMENTED', submittedAt: '2026-01-05T00:00:00Z', authorAssociation: 'OWNER', author: { login: 'r' }, commit: { oid: SHA1 } }); }));
  assert.equal(f.lastActivity, '2026-01-05T00:00:00Z');
  assert.equal(f.pr.lastActivity, '2026-01-05T00:00:00Z');
});

test('factsQuery aliases every issue and carries owner and name as variables', () => {
  const { query, variables } = factsQuery(REPO, [41, 42]);
  assert.match(query, /issue_41: issueOrPullRequest\(number: 41\)/);
  assert.match(query, /issue_42: issueOrPullRequest\(number: 42\)/);
  assert.match(query, /committedDate/);
  assert.match(query, /baseRepository \{ nameWithOwner \}/);
  assert.match(query, /willCloseTarget/);
  assert.match(query, /\{ body state stateReason /); // NB1
  assert.deepEqual(variables, { owner: 'example-org', name: 'example-repo' });
});

test('fetchFacts passes variables with -f, paginates an overflowing comment list, and throws on a gh failure', () => {
  const calls = [];
  const overflow = base();
  overflow.data.repository.issue_41.comments.totalCount = 101;
  const gh = (args) => {
    calls.push(args);
    if (args[1] === 'graphql') return { code: 0, stdout: JSON.stringify(overflow), stderr: '' };
    return { code: 0, stdout: JSON.stringify([[{ id: 7, user: { login: LOGIN }, author_association: 'OWNER', created_at: '2026-01-01T00:00:00Z', body: 'x', html_url: 'u' }]]), stderr: '' };
  };
  const raw = fetchFacts({ repo: REPO, issues: [41], gh });
  assert.deepEqual(calls[0].slice(-4), ['-f', 'owner=example-org', '-f', 'name=example-repo']);
  assert.deepEqual(calls[1], ['api', '--paginate', '--slurp', `repos/${REPO}/issues/41/comments`]);
  assert.equal(raw.extra[41][0].id, 7);
  assert.throws(() => fetchFacts({ repo: REPO, issues: [41], gh: () => ({ code: 1, stdout: '', stderr: 'rate limit' }) }), GithubUnavailable);
  assert.throws(() => fetchFacts({ repo: REPO, issues: [41], gh: () => ({ code: 0, stdout: '{"errors":[{"message":"boom"}]}', stderr: '' }) }), GithubUnavailable);
});

// ---- #56: facts of several repositories in one request ----

const ER = REPO;
const EL = 'example-org/example-lib';
// The fixture's refined issue #41 as issue `n` of `repo`, edited by the test.
const nodeOf = (repo, n, edit = () => {}) => {
  const text = readFileSync(new URL('./fixtures/facts-base.json', import.meta.url), 'utf8')
    .replaceAll(ER, repo).replaceAll('issues/41', `issues/${n}`).replaceAll('issue=41', `issue=${n}`);
  const node = JSON.parse(text).data.repository.issue_41;
  edit(node);
  return node;
};

test('factsQueryByRepo: one query with one repository alias per repository and its own issues (#56 AC1.d)', () => {
  const { query, variables } = factsQueryByRepo([{ repo: ER, issues: [7] }, { repo: EL, issues: [7, 9] }]);
  assert.equal(query.match(/: repository\(/g).length, 2);
  assert.match(query, /repo_0: repository\(owner: \$owner_0, name: \$name_0\) \{\s+issue_7: issueOrPullRequest\(number: 7\)/);
  assert.match(query, /repo_1: repository\(owner: \$owner_1, name: \$name_1\) \{\s+issue_7: issueOrPullRequest\(number: 7\)[\s\S]*issue_9: issueOrPullRequest\(number: 9\)/);
  assert.match(query, /^query\(\$owner_0: String!, \$name_0: String!, \$owner_1: String!, \$name_1: String!\)/);
  assert.deepEqual(variables, { owner_0: 'example-org', name_0: 'example-repo', owner_1: 'example-org', name_1: 'example-lib' });
});

test('fetchFactsByRepo: er#7 and el#7 each get their own repository\'s facts; an error fails every repository (#56 AC1.d, D6)', () => {
  const er7 = nodeOf(ER, 7, (n) => {
    n.labels = { totalCount: 1, nodes: [{ name: 'slot:e2e' }] };
    pr(n).comments.nodes = [report(1, 'final-review', 'approval-eligible')];
  });
  const el7 = nodeOf(EL, 7, (n) => {
    n.comments.nodes[0].body = n.comments.nodes[0].body.replace('revision=1', 'revision=2');
    n.comments.nodes[1].body = n.comments.nodes[1].body.replace('revision=1 state=ready', 'revision=2 state=not-ready');
    n.body = n.body.replaceAll('/goal Execute', '/goal Run');
    Object.assign(pr(n), { number: 12, state: 'MERGED', merged: true, mergedAt: '2026-01-03T00:00:00Z' });
    Object.assign(n, { state: 'CLOSED', stateReason: 'COMPLETED' });
  });
  const calls = [];
  const gh = (args) => { calls.push(args); return { code: 0, stdout: JSON.stringify({ data: { repo_0: { issue_7: er7 }, repo_1: { issue_7: el7 } } }), stderr: '' }; };
  const raw = fetchFactsByRepo({ groups: [{ repo: ER, issues: [7] }, { repo: EL, issues: [7] }], gh });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(-8), ['-f', 'owner_0=example-org', '-f', 'name_0=example-repo', '-f', 'owner_1=example-org', '-f', 'name_1=example-lib']);
  const of = (repo) => issueFacts(raw[repo], 7, { repo, login: LOGIN, sessions: [] });
  const [r, l] = [of(ER), of(EL)];
  assert.deepEqual([r.closedAs, r.pr.number, r.pr.state, r.labels, r.task.commentId, r.verdict.state, r.pr.evidence.ok], [null, 50, 'OPEN', ['slot:e2e'], 1, 'ready', true]);
  assert.match(r.goal, /^\/goal Execute from https:\/\/github\.com\/example-org\/example-repo\/issues\/7#issuecomment-1\./);
  assert.deepEqual([l.closedAs, l.pr.number, l.pr.state, l.labels, l.verdict?.state ?? null, l.pr.evidence.ok], ['completed', 12, 'MERGED', [], 'not-ready', false]);
  assert.match(l.goal, /^\/goal Run from https:\/\/github\.com\/example-org\/example-lib\/issues\/7#issuecomment-1\./);
  for (const reply of [{ code: 1, stdout: '', stderr: 'HTTP 502' }, { code: 0, stdout: JSON.stringify({ data: { repo_0: { issue_7: er7 }, repo_1: null }, errors: [{ type: 'NOT_FOUND' }] }), stderr: '' },
    { code: 0, stdout: JSON.stringify({ data: { repo_0: { issue_7: er7 } } }), stderr: '' }]) {
    assert.throws(() => fetchFactsByRepo({ groups: [{ repo: ER, issues: [7] }, { repo: EL, issues: [7] }], gh: () => reply }), GithubUnavailable);
  }
});

test('trust per repository: a marker or /goal on el#7 by a login with association NONE there does not count, though it is trusted in the source\'s (#56 AC1.e)', () => {
  const helper = { login: 'helper-user' };
  const by = (association) => (n) => {
    for (const c of n.comments.nodes.slice(1)) Object.assign(c, { author: helper, authorAssociation: association }); // the task comment stays the login's
    Object.assign(n, { authorAssociation: association, editor: helper });
    n.comments.nodes.push({ databaseId: 3, body: '<!-- dev-batch:owner issue=7 -->\nWhich one?', authorAssociation: association, createdAt: '2026-01-02T00:00:00Z', url: 'u', author: helper });
    pr(n).comments.nodes = [{ ...report(1, 'final-review', 'approval-eligible'), authorAssociation: association, author: helper }];
  };
  const raw = { [ER]: { repo: ER, repository: { issue_7: nodeOf(ER, 7, by('MEMBER')) }, extra: {} }, [EL]: { repo: EL, repository: { issue_7: nodeOf(EL, 7, by('NONE')) }, extra: {} } };
  const of = (repo) => issueFacts(raw[repo], 7, { repo, login: LOGIN, sessions: [] });
  const [r, l] = [of(ER), of(EL)];
  assert.equal(r.verdict?.state, 'ready');
  assert.ok(r.goal);
  assert.ok(r.ownerQuestion);
  assert.equal(l.verdict ?? null, null);
  assert.equal(l.goal, null);
  assert.equal(l.ownerQuestion ?? null, null);
  assert.equal(r.pr.evidence.ok, true);
  assert.equal(l.pr.evidence.ok, false);
});

// ---- The ledger's source (R8): issue body, discussion body or issue comment ----

const BODY = 'Intro `x` $(rm -rf /) "quoted"\n<!-- dev-batch:ledger v=1 -->\n…\n<!-- /dev-batch:ledger -->\n';
const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
// A gh stub that records each call, and the file content of every `body=@<file>` field at call time.
function recorder(reply) {
  const calls = [];
  const gh = (args) => {
    const field = args.find((a) => a.startsWith('body=@'));
    const file = field?.slice('body=@'.length);
    calls.push({ args, file, content: file ? readFileSync(file, 'utf8') : null });
    return reply(args);
  };
  return { gh, calls };
}

test('readSource reads an issue body, an issue comment and a discussion, with the author and association', () => {
  const issue = recorder(() => ok({ body: 'issue text', user: { login: 'someone' }, author_association: 'NONE' }));
  assert.deepEqual(readSource({ repo: REPO, src: { kind: 'issue', number: 40 }, gh: issue.gh }), { body: 'issue text', author: 'someone', association: 'NONE' });
  assert.deepEqual(issue.calls[0].args, ['api', `repos/${REPO}/issues/40`]);

  const comment = recorder(() => ok({ body: 'comment text', user: { login: LOGIN }, author_association: 'OWNER' }));
  assert.deepEqual(readSource({ repo: REPO, src: { kind: 'comment', id: 77, parent: { kind: 'issue', number: 40 } }, gh: comment.gh }),
    { body: 'comment text', author: LOGIN, association: 'OWNER' });
  assert.deepEqual(comment.calls[0].args, ['api', `repos/${REPO}/issues/comments/77`]);

  const disc = recorder(() => ok({ data: { repository: { discussion: { id: 'D_1', body: 'discussion text', authorAssociation: 'MEMBER', author: { login: 'm' } } } } }));
  assert.deepEqual(readSource({ repo: REPO, src: { kind: 'discussion', number: 9 }, gh: disc.gh }), { body: 'discussion text', id: 'D_1', author: 'm', association: 'MEMBER' });
  assert.deepEqual(disc.calls[0].args.slice(-6), ['-f', 'owner=example-org', '-f', 'name=example-repo', '-F', 'number=9']);
});

// ---- Discussion comments, new comments and source kinds (Task 13) ----

const DC = { kind: 'comment', id: 456, parent: { kind: 'discussion', number: 9 }, nodeId: 'DC_1' };

for (const [kind, src, reply] of [
  ['issue', { kind: 'issue', number: 40 }, r => r],
  ['issue comment', { kind: 'comment', id: 77, parent: { kind: 'issue', number: 40 } }, r => r],
  ['discussion', { kind: 'discussion', number: 9 }, r => ({ data: { repository: { discussion: { ...r, id: 'D_1' } } } })],
  ['discussion comment', DC, r => ({ data: { node: r } })],
]) {
  const graphql = kind.startsWith('discussion');
  const field = graphql ? 'lastEditedAt' : 'updated_at';
  test(`#283 AC-3 case ${graphql ? 2 : 1} readSource returns ${field} from the same ${kind} read`, () => {
    const editedAt = '2026-11-19T10:00:00Z';
    const read = recorder(() => ok(reply({ body: BODY, [field]: editedAt })));
    assert.equal(readSource({ repo: REPO, src, gh: read.gh }).editedAt, editedAt);
    assert.equal(read.calls.length, 1);
    if (graphql) assert.match(read.calls[0].args.find(a => a.startsWith('query=')), /\blastEditedAt\b/);
  });

  test(`#283 AC-3 case 3 readSource omits a null edit time for the ${kind}`, () => {
    const gh = () => ok(reply({ body: BODY, [field]: null }));
    assert.deepEqual(readSource({ repo: REPO, src, gh }), {
      body: BODY, author: '', association: undefined, ...(kind === 'discussion' && { id: 'D_1' }),
    });
  });
}

test('a discussion comment is read and written through GraphQL by its node id', () => {
  const read = recorder(() => ok({ data: { node: { body: 'dc text', authorAssociation: 'COLLABORATOR', author: { login: 'c' } } } }));
  assert.deepEqual(readSource({ repo: REPO, src: DC, gh: read.gh }), { body: 'dc text', author: 'c', association: 'COLLABORATOR' });
  assert.match(read.calls[0].args.find((a) => a.startsWith('query=')), /node\(id: \$id\) \{ \.\.\. on DiscussionComment/);
  assert.ok(read.calls[0].args.includes('id=DC_1'));

  const write = recorder(() => ok({ data: { updateDiscussionComment: { comment: { id: 'DC_1' } } } }));
  writeSource({ repo: REPO, src: DC, body: BODY, gh: write.gh });
  assert.equal(write.calls.length, 1);
  assert.match(write.calls[0].args.find((a) => a.startsWith('query=')), /updateDiscussionComment\(input: \{ commentId: \$id, body: \$body \}\)/);
  assert.ok(write.calls[0].args.includes('id=DC_1'));
  assert.equal(write.calls[0].content, BODY);
  assert.ok(!write.calls[0].args.some((a) => a.includes('Intro')));
});

test('createComment posts a new issue or discussion comment through a file and returns it as a source', () => {
  const issue = recorder(() => ok({ id: 900, html_url: `https://github.com/${REPO}/issues/40#issuecomment-900` }));
  assert.deepEqual(createComment({ repo: REPO, parent: { kind: 'issue', number: 40 }, body: BODY, gh: issue.gh }),
    { kind: 'comment', id: 900, parent: { kind: 'issue', number: 40 } });
  assert.deepEqual(issue.calls[0].args.slice(0, 5), ['api', '-X', 'POST', `repos/${REPO}/issues/40/comments`, '-F']);
  assert.equal(issue.calls[0].content, BODY);
  assert.ok(!issue.calls[0].args.some((a) => a.includes('Intro')));

  const disc = recorder((args) => (args.some((a) => a.includes('addDiscussionComment'))
    ? ok({ data: { addDiscussionComment: { comment: { id: 'DC_9', databaseId: 901 } } } })
    : ok({ data: { repository: { discussion: { id: 'D_1', body: 'x' } } } })));
  assert.deepEqual(createComment({ repo: REPO, parent: { kind: 'discussion', number: 9 }, body: BODY, gh: disc.gh }),
    { kind: 'comment', id: 901, parent: { kind: 'discussion', number: 9 }, nodeId: 'DC_9' });
  const add = disc.calls.at(-1);
  assert.ok(add.args.includes('id=D_1'));
  assert.equal(add.content, BODY);

  assert.throws(() => createComment({ repo: REPO, parent: { kind: 'issue', number: 40 }, body: BODY, gh: () => ok({ id: '../x' }) }), GithubUnavailable);
});

test('sourceKind tells an issue, a discussion and a pull request apart, tolerating the other lookup\'s NOT_FOUND', () => {
  const reply = (repository) => () => ({ code: 1, stdout: JSON.stringify({ data: { repository }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve' }] }), stderr: 'gh: Could not resolve' });
  assert.equal(sourceKind({ repo: REPO, number: 40, gh: reply({ issueOrPullRequest: { __typename: 'Issue', id: 'I_40' }, discussion: null }) }), 'issue');
  assert.equal(sourceKind({ repo: REPO, number: 9, gh: reply({ issueOrPullRequest: null, discussion: { id: 'D_1' } }) }), 'discussion');
  assert.equal(sourceKind({ repo: REPO, number: 5, gh: reply({ issueOrPullRequest: { __typename: 'PullRequest', id: 'PR_5' }, discussion: null }) }), 'pull-request');
  assert.equal(sourceKind({ repo: REPO, number: 6, gh: reply({ issueOrPullRequest: null, discussion: null }) }), null);
  assert.throws(() => sourceKind({ repo: REPO, number: 7, gh: () => ({ code: 1, stdout: '', stderr: 'HTTP 502' }) }), GithubUnavailable);
  assert.throws(() => sourceKind({ repo: REPO, number: 7, gh: () => ok({ data: null, errors: [{ type: 'RATE_LIMITED' }] }) }), GithubUnavailable);
});

test('discussionCommentNode pages the discussion\'s comments for the database id', () => {
  const pages = [
    { pageInfo: { hasNextPage: true, endCursor: 'C1' }, nodes: [{ id: 'DC_a', databaseId: 1 }] },
    { pageInfo: { hasNextPage: false, endCursor: 'C2' }, nodes: [{ id: 'DC_b', databaseId: 456 }] },
  ];
  const r = recorder((args) => ok({ data: { repository: { discussion: { comments: pages[args.includes('after=C1') ? 1 : 0] } } } }));
  assert.equal(discussionCommentNode({ repo: REPO, number: 9, id: 456, gh: r.gh }), 'DC_b');
  assert.equal(r.calls.length, 2);
  assert.equal(discussionCommentNode({ repo: REPO, number: 9, id: 999, gh: r.gh }), null);
});

test('sourceUrl links every kind of source', () => {
  assert.equal(sourceUrl(REPO, { kind: 'issue', number: 40 }), `https://github.com/${REPO}/issues/40`);
  assert.equal(sourceUrl(REPO, { kind: 'discussion', number: 9 }), `https://github.com/${REPO}/discussions/9`);
  assert.equal(sourceUrl(REPO, { kind: 'comment', id: 77, parent: { kind: 'issue', number: 40 } }), `https://github.com/${REPO}/issues/40#issuecomment-77`);
  assert.equal(sourceUrl(REPO, DC), `https://github.com/${REPO}/discussions/9#discussioncomment-456`);
});

test('writeSource passes the body through a temporary file, never as argv text', () => {
  const issue = recorder(() => ok({}));
  writeSource({ repo: REPO, src: { kind: 'issue', number: 40 }, body: BODY, gh: issue.gh });
  assert.deepEqual(issue.calls[0].args.slice(0, 5), ['api', '-X', 'PATCH', `repos/${REPO}/issues/40`, '-F']);
  assert.equal(issue.calls[0].content, BODY);
  assert.ok(!issue.calls[0].args.some((a) => a.includes('Intro')));
  assert.equal(existsSync(issue.calls[0].file), false); // removed after the call

  const comment = recorder(() => ok({}));
  writeSource({ repo: REPO, src: { kind: 'comment', id: 77 }, body: BODY, gh: comment.gh });
  assert.equal(comment.calls[0].args[3], `repos/${REPO}/issues/comments/77`);
  assert.equal(comment.calls[0].content, BODY);
});

test('writeSource updates a discussion with updateDiscussion and its node id', () => {
  const disc = recorder((args) => (args.some((a) => a.includes('updateDiscussion')) ? ok({ data: { updateDiscussion: { discussion: { id: 'D_1' } } } })
    : ok({ data: { repository: { discussion: { id: 'D_1', body: 'old' } } } })));
  writeSource({ repo: REPO, src: { kind: 'discussion', number: 9 }, body: BODY, gh: disc.gh });
  const write = disc.calls.at(-1);
  assert.match(write.args.find((a) => a.startsWith('query=')), /updateDiscussion\(input: \{ discussionId: \$id, body: \$body \}\)/);
  assert.ok(write.args.includes('id=D_1'));
  assert.equal(write.content, BODY);
  assert.ok(!write.args.some((a) => a.includes('Intro')));
});

test('a gh failure or a GraphQL error reading or writing the source throws GithubUnavailable', () => {
  const down = () => ({ code: 1, stdout: '', stderr: 'HTTP 502' });
  const errors = () => ok({ errors: [{ message: 'boom' }] });
  assert.throws(() => readSource({ repo: REPO, src: { kind: 'issue', number: 40 }, gh: down }), GithubUnavailable);
  assert.throws(() => readSource({ repo: REPO, src: { kind: 'discussion', number: 9 }, gh: errors }), GithubUnavailable);
  assert.throws(() => writeSource({ repo: REPO, src: { kind: 'issue', number: 40 }, body: BODY, gh: down }), GithubUnavailable);
  assert.throws(() => writeSource({ repo: REPO, src: { kind: 'discussion', number: 9 }, body: BODY, gh: errors }), GithubUnavailable);
});

test('#127 AC-4 case 8: another author’s recorded PR supplies held progress while C1 stays unchanged', () => {
  const raw = build((n) => { pr(n).author = { login: 'other-dev' }; });
  const issue = raw.repository.issue_41;
  const pull = pr(issue);
  const plain = facts(raw);
  assert.equal(plain.pr, null);
  assert.equal(facts(raw, { pr: 50 }).pr, null);
  assert.equal(Object.hasOwn(plain, 'recorded'), false);
  assert.equal(Object.hasOwn(plain, 'completed'), false);

  const held = () => facts(raw, { held: true, pr: 50 });
  const open = held();
  assert.equal(open.pr, null);
  assert.equal(open.recorded?.number, 50);
  assert.equal(open.recorded.head, pull.headRefOid);
  assert.deepEqual(open.recorded, facts(build()).pr);
  assert.equal(open.completed, false);
  assert.equal(facts(raw, { held: true, pr: null }).recorded, null);
  const row = { n: 1, issue: 41, title: 'Task 41', deps: [], batch: 1, status: 'hold', pr: 50, head: null, session: null, next: '' };
  const decide = () => advance({ row, facts: held(), sessions: [], settings: { merge: 'auto', rounds: 10 },
    authorized: true, mergeLock: 'free', now: '2026-01-03T12:00:00Z' });
  const check = (status, next = '') => {
    const got = decide();
    assert.equal(got.status, status);
    assert.equal(got.next, next);
    assert.deepEqual([got.pr, got.head], [50, SHA1.slice(0, 7)]);
    if (status === 'merged') assert.equal(Object.hasOwn(got, 'held'), false);
    else assert.equal(got.held, true);
  };
  check('reviewing');
  const question = comment('<!-- dev-batch:owner issue=41 -->\nWhich format?');
  issue.comments.nodes.push(question);
  issue.comments.totalCount++;
  check('owner', `[decision on #41](${question.url})`);
  Object.assign(pull, { state: 'MERGED', merged: true, mergedAt: '2026-01-03T11:00:00Z' });
  check('merging', 'merged; waiting for the issue to close');
  Object.assign(issue, { state: 'CLOSED', stateReason: 'COMPLETED' });
  assert.equal(held().completed, true);
  check('merged');
  delete issue.stateReason;
  assert.equal(held().completed, true);
  issue.stateReason = 'NOT_PLANNED';
  assert.equal(held().completed, false);

  const source = { ...pull, headRefOid: SHA2, baseRepository: { nameWithOwner: REPO.toUpperCase() } };
  issue.timelineItems.nodes = [xref(source, false)];
  assert.equal(held().recorded.head, SHA1);
  issue.closedByPullRequestsReferences.nodes = [];
  assert.deepEqual([held().recorded.number, held().recorded.head], [50, SHA2]);
  assert.equal(facts(raw, { held: true, pr: 51 }).recorded, null);
  source.baseRepository = { nameWithOwner: 'example-org/example-lib' };
  assert.equal(held().recorded, null);
});

test('#74 AC-1 reads every label and resolves a recorded PR outside the reference page by identity', () => {
  const response = base();
  const node = response.data.repository.issue_41;
  const firstPage = Array.from({ length: 100 }, (_, i) => ({ name: `label-${i}` }));
  node.labels = { totalCount: 101, nodes: firstPage };
  const recorded = prNode(51, { labels: { totalCount: 1, nodes: [{ name: 'hold' }] } });
  response.data.repository.pr_51 = recorded;
  const calls = [];
  const gh = (args) => { calls.push(args); return ok(args[1] === 'graphql' ? response : [firstPage, [{ name: 'hold' }]]); };
  const raw = fetchFacts({ repo: REPO, issues: [41], prs: [51], gh });
  const result = facts(raw, { pr: 51, held: true, gh });
  assert.match(calls[0][3], /pr_51: pullRequest\(number: 51\)/);
  assert.deepEqual(calls[1], ['api', '--paginate', '--slurp', `repos/${REPO}/issues/41/labels?per_page=100`]);
  assert.deepEqual([result.pr.number, result.recorded.number, result.labelHolds], [50, 51, [`issue ${REPO}#41`, `PR ${REPO}#51`]]);
  for (const labels of [null, { nodes: [] }, { totalCount: 2, nodes: [null] }]) {
    recorded.labels = labels;
    assert.throws(() => fetchFacts({ repo: REPO, issues: [41], prs: [51], gh }), GithubUnavailable);
  }
});

const pair = '<!-- dev-batch:owner issue=41 -->\n- F004: Choose format?\n- F005: Choose encoding?';
const table = '\n\n### Decisions (dev-interview)\n\n| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n';
const csv = '| {{now}} | F004 | Use CSV | — | — |';
const utf = '| {{now}} | F005 | Use UTF-8 | — | — |';
const stamped = text => text.replaceAll('{{now}}', '2026-01-03 01:00 UTC');


function interview(body = pair) {
  const source = comment(body, { lastEditedAt: '2026-01-03T01:00:00Z', editor: { login: LOGIN } });
  const node = build(n => { n.comments.nodes.push(source); n.comments.totalCount++; });
  let attempt;
  const fresh = () => ({ ...facts(node).ownerQuestion, attempt, reserve: value => { attempt = value; } });
  const act = (action = 'check', input, fingerprint) => decision({ fresh, action, input, fingerprint, login: LOGIN });
  const show = () => assert.equal(act('shown', null, act().fingerprint).status, 'shown');
  const edit = (rows, prefix = body) => { source.body = prefix + table + stamped(rows); };
  const reply = () => {
    const answer = comment('Actually use JSON.', { createdAt: '2026-01-04T00:00:00Z', url: source.url + '1' });
    node.repository.issue_41.comments.nodes.push(answer);
    return answer;
  };
  return { act, show, edit, source, reply };
}

test('one matching managed row cannot release a two-decision question', () => {
  const w = interview();
  w.show();
  assert.equal(w.act('interview', csv).status, 'reserved');
  w.edit(csv);
  const check = w.act();
  assert.equal(check.status, 'reconcile');
  assert.deepEqual([check.requested, check.recorded, check.missing, check.pickup], [['F004', 'F005'], ['F004'], ['F005'], undefined]);
  assert.equal(w.act('interview', csv).status, 'reconcile');
  assert.equal(w.act('interview', utf).status, 'reserved');
  w.edit(csv + '\n' + utf);
  assert.equal(w.act().pickup, 'launch');
});

test('a managed round reserves both decisions before one edit and verifies them on replay', () => {
  const w = interview();
  w.show();
  const rows = csv + '\n' + utf;
  assert.equal(w.act('interview', rows).status, 'reserved');
  assert.equal(w.act('interview', rows).status, 'reconcile');
  w.edit(rows);
  assert.equal(w.act('interview', rows).status, 'verified');
  w.edit(csv);
  assert.equal(w.act().pickup, undefined);
});

test('a separate interview needs fresh confirmation of the edit and the owner choices', () => {
  const w = interview();
  w.edit(csv);
  const first = w.act();
  assert.deepEqual(first.missing, ['F005']);
  assert.equal(first.canContinue, false);
  assert.equal(w.act('interview', utf).status, 'reconcile');
  w.edit(csv + '\n' + utf);
  const check = w.act();
  assert.match(check.reason, /confirm.*edit.*owner/i);
  assert.equal(w.act('confirm', null, first.fingerprint).pickup, undefined);
  assert.equal(w.act('confirm', null, check.fingerprint).pickup, 'launch');
  assert.equal(w.act().pickup, 'launch');
  w.reply();
  assert.equal(w.act().pickup, undefined);
  assert.match(w.act().reason, /reply/);
});

test('interview evidence cannot infer another choice from examples, prose or an ambiguous source', () => {
  const rows = csv + '\n' + utf;
  for (const [name, prefix, record, reason] of [
    ['partial', pair, csv + '\n' + utf.replace('Use', 'Partial: Use'), /Partial.*F005/],
    ['formatted partial', pair, csv + '\n' + utf.replace('Use', '**Partial:** Use'), /Partial.*F005/],
    ['conflict', pair, rows + '\n' + csv.replace('CSV', 'JSON'), /Conflicting.*F004/],
    ['heading', pair, '', /rows/],
    ['prose', pair, 'F004 and F005 confirmed', /rows/],
    ['fence', pair, '~~~md\n' + rows + '\n~~~', /rows/],
    ['placeholder', pair, rows.replace('Use UTF-8', '—'), /F005/],
    ['ambiguous', pair.split('\n')[0] + '\nChoose F004 or F005?', rows, /Ambiguous/],
    ['unrelated', pair, rows.replace('F005', 'F009'), /F009/],
  ]) {
    const w = interview(prefix);
    w.edit(record);
    const check = w.act();
    assert.equal(check.status, 'reconcile', name);
    assert.match(check.reason, reason, name);
    assert.equal(w.act('confirm', null, check.fingerprint).pickup, undefined, name);
  }
  const w = interview(pair + '\n~~~\nF009: Example?\n~~~\n| F008 | Example |');
  w.edit(rows);
  assert.deepEqual(w.act().requested, ['F004', 'F005']);
  const bogus = interview();
  bogus.edit(rows);
  bogus.source.body = bogus.source.body.replace('2026-01-03 01:00 UTC', '2026-02-30 01:00 UTC');
  assert.equal(bogus.act().confirmable, undefined);
  const changed = interview();
  changed.show();
  changed.edit(rows, pair.replace('format', 'font'));
  assert.match(changed.act().reason, /changed/);
});

test('managed evidence binds the source, all reserved choices and the edit attribution', () => {
  const w = interview();
  const rows = csv + '\n' + utf;
  w.show();
  assert.equal(w.act('interview', csv.replace('F004', 'F009')).status, 'rejected');
  assert.equal(w.act('interview', rows).status, 'reserved');
  w.edit(rows.replace('CSV', 'JSON'));
  assert.match(w.act().reason, /reservation/);
  w.edit(rows);
  w.source.editor = null;
  const check = w.act();
  assert.match(check.reason, /attribution/);
  assert.equal(check.pickup, undefined);
  w.source.editor = { login: LOGIN };
  assert.equal(w.act('confirm', null, check.fingerprint).pickup, undefined);
  assert.equal(w.act().pickup, 'launch');
  w.edit(rows, pair.replace('format', 'font'));
  assert.match(w.act().reason, /changed/);
});

test('a guarded interview can mark completed items and escape pipes in verbatim words', () => {
  const w = interview(pair.replaceAll('- F', '- [ ] F'));
  const rows = csv.replace('—', 'A \\| B') + '\n' + utf;
  w.show();
  assert.equal(w.act('interview', rows).status, 'reserved');
  w.edit(rows, pair.replaceAll('- F', '- [x] F'));
  assert.equal(w.act().pickup, 'launch');
});

test('a pipe between options cannot hide a requested ID or turn an example into an answer', () => {
  const w = interview(pair.replace('Choose encoding?', 'UTF-8 | ASCII?'));
  w.show();
  assert.equal(w.act('interview', csv).status, 'reserved');
  w.edit(csv);
  assert.deepEqual(w.act().missing, ['F005']);
});

test('a nested decision stays outstanding after its parent is answered', () => {
  for (const managed of [false, true]) {
    const w = interview(pair.replace('- F005', '    - F005'));
    if (managed) {
      w.show();
      assert.equal(w.act('interview', csv).status, 'reserved');
    }
    w.edit(csv);
    const check = w.act();
    assert.deepEqual(check.requested, ['F004', 'F005']);
    assert.deepEqual(check.missing, ['F005']);
    assert.equal(check.pickup, undefined);
    assert.equal(w.act('confirm', null, check.fingerprint).pickup, undefined);
  }
});

test('a managed fallback reply must link this exact question and contain the reserved set', () => {
  const w = interview();
  const rows = csv + '\n' + utf;
  w.show();
  assert.equal(w.act('interview', rows).status, 'reserved');
  const reply = w.reply();
  reply.body = w.source.url + '0\n' + stamped(rows);
  assert.equal(w.act().pickup, undefined);
  reply.body = w.source.url + '\n' + stamped(rows);
  assert.equal(w.act().pickup, 'owner-reply');
});

test('a managed edit without editor metadata needs confirmation before the next round', () => {
  const w = interview();
  w.show();
  assert.equal(w.act('interview', csv).status, 'reserved');
  w.edit(csv);
  w.source.editor = null;
  const first = w.act();
  assert.equal(first.confirmable, true);
  assert.equal(w.act('interview', utf).status, 'reconcile');
  const confirmed = w.act('confirm', null, first.fingerprint);
  assert.deepEqual([confirmed.missing, confirmed.pickup, confirmed.canContinue], [['F005'], undefined, true]);
  assert.equal(w.act('interview', utf).status, 'reserved');
});

test('a managed receipt without the current question key or row hashes stays waiting', () => {
  const body = pair + table + stamped(csv);
  for (const fields of [{ records: [digest(csv)] }, { question: questionKey(pair) }]) {
    const attempt = { mode: 'interview', source: digest(pair), record: digest(csv), ...fields };
    const q = { body, url: comment(pair).url, at: comment(pair).createdAt, replies: [], attempt };
    const check = decision({ action: 'check', login: LOGIN, fresh: () => q });
    assert.match(check.reason, fields.question ? /reservation/ : /Question text changed/);
    assert.equal(check.pickup, undefined);
  }
});

test('guarded status changes preserve list prefixes and distinguish other question edits', () => {
  for (const [prefix, mark, done] of [['- ', '[ ]', '[x]'], ['1. ', '⚠️', '✅'], ['* ', '❓', '✅'], ['+ ', '🔄', '✅'], ['', '⏳', '✅']]) {
    const source = pair.replaceAll('- F', prefix + mark + ' F');
    const w = interview(source);
    const rows = csv + '\n' + utf;
    w.show();
    assert.equal(w.act('interview', rows).status, 'reserved');
    w.edit(rows, source.replaceAll(mark, done));
    assert.equal(w.act().pickup, 'launch', mark);
    w.edit(rows, source.replaceAll(mark, done).replace('encoding', 'font'));
    assert.match(w.act().reason, /changed/);
  }
});

test('managed Q1 accepts context and options but never absorbs a second question or ambiguous IDs', () => {
  const row = csv.replace('F004', 'Q1');
  for (const text of [
    'Which format?\nA. CSV\nB. JSON', 'Which format?\nCSV or JSON?', 'Which format?\nOptions: CSV, JSON',
    'Which format?\n- CSV\n- JSON', 'Export is blocked.\nWhich format?', 'Which format?\nThe default is CSV.',
    'Export is blocked.\nWhich format？\nThe default is CSV.',
  ]) {
    const w = interview(pair.split('\n')[0] + '\n' + text);
    w.show();
    assert.equal(w.act('interview', row).status, 'reserved', text);
    w.edit(row);
    assert.equal(w.act().pickup, 'launch');
  }
  for (const text of [
    'Which format?\nWhich encoding?', 'Which format? Which encoding?', 'Export is blocked.\nWhich format?\nWhich encoding?',
    'CSV or JSON?\nASCII or UTF-8?', 'F004 or F005?', 'Decide F004 and f005.', 'F004: Format?\nWhich encoding?', 'Export is blocked.',
  ]) {
    const w = interview(pair.split('\n')[0] + '\n' + text);
    w.show();
    assert.equal(w.act('interview', text.includes('F004') ? csv : row).status, 'rejected', text);
  }
});

test('the question determines the same requested set at reservation and standalone confirmation', async t => {
  const link = '[schema](https://example.org/schema?v=1)';
  const labels = 'F004: Use S3 for ' + link + '?\nF005: Keep the v1 format?';
  const mixedLabels = [
    '**F004 · Which output format should the export use?**\n- CSV\n- JSON\n**F005 · Encoding for non-ASCII names**\n- UTF-8\n- Latin-1',
    '- F004: Which format?\n- F005: Encoding (UTF-8 recommended).',
    '1. **F004** Which format?\n2. **F005** Encoding: UTF-8 or Latin-1',
    '### F004 · Which format?\n### F005 · Encoding',
    '- F004: Which format?\n    ### F005 · Encoding',
    '- [ ] **⏳ F004** Export format\n- [ ] **⏳ F005** Which encoding?',
    ...[
      '⛔ F005: Encoding', '- [ ] **⏭️ F005** Encoding',
      '**F005.** Encoding', '**F005 —** Encoding', '**F005 -** Encoding', '**F005 –** Encoding',
      '`F005.` Encoding', '`F005 —` Encoding', '`F005 -` Encoding', '`F005 –` Encoding',
      '- *F005*: Encoding', '- *F005* Encoding', '- _F005_: Encoding', '- _F005_ Encoding',
      '- _F005_', '**F005.**', '`F005 —`',
    ].map(label => '- F004: Which format?\n' + label),
    ...['- F004: Which format?', '**F004 · Which format?**'].flatMap(question => [
      '**F005 (blocked until F004 is chosen) · Encoding**', '- F005 (P2): Encoding',
      '[F005](https://example.org/f005): Encoding', '• F005: Encoding', '→ F005: Encoding',
      '- F005/F006: Encoding and locale', '- F005',
    ].map(label => question + '\n' + label)),
  ];
  const single = csv.replace('F004', 'Q1');
  const both = csv + '\n' + utf;
  for (const [text, rows, ids, missing] of [
    ...['v1', 'base64', 'S3', 'P1', 'ISO8601', link].map(term => ['Ship ' + term + '?', single, ['Q1']]),
    ['S3 or local disk?', single, ['Q1']], ['S3-backed storage?', single, ['Q1']], ['v1.2 or v2.0?', single, ['Q1']],
    ['Use https://example.org/schema?v=1?', single, ['Q1']],
    ['Which format?\nSee https://example.org/schema?v=1', single, ['Q1']],
    ...['v1 or v2?', 'IPv4 or IPv6?', 'Choose iOS17 or iOS18?', '`v1` or `v2` schema?', 'f004: Format?']
      .map(text => [text, single, ['Q1']]),
    ...['- v1: stable', '- base64: compact', '- `v20` (recommended): LTS']
      .map(option => ['Which format?\n' + option, single, ['Q1']]),
    ['- **S3**: durable\n' + labels, both, ['S3', 'F004', 'F005'], ['S3']],
    ...mixedLabels.map(text => [text, both, ['F004', 'F005']]),
    ...mixedLabels.map(text => [text, csv, ['F004', 'F005'], ['F005']]),
    [labels, both, ['F004', 'F005']],
    ['Confirm F004?', csv, ['F004']], ['S3?', single, ['Q1']],
    ['### **[X] F004 · Format?**\n2) **⚠️ F005** Encoding?', both, ['F004', 'F005']],
    ['Decide F005 and F004.\n' + labels, both, ['F005', 'F004']],
    [labels + '\nRequested decisions: F004, F005', both, ['F004', 'F005']],
    ['Decide F005 and F004.\n- F004: Format?\n- F005: Encoding', both, ['F005', 'F004']],
    ['- F004: Format?\n- F005: Encoding\nRequested decisions: F004, F005', both, ['F004', 'F005']],
  ]) {
    for (const managed of [true, false]) {
      await t.test(`${managed ? 'managed' : 'standalone'}${missing ? ' subset' : ''}: ${text}`, () => {
        const w = interview(pair.split('\n')[0] + '\n' + text);
        if (managed) {
          w.show();
          assert.equal(w.act('interview', rows).status, 'reserved');
        }
        w.edit(rows);
        const check = w.act();
        const verified = managed ? check : w.act('confirm', null, check.fingerprint);
        if (missing) {
          assert.deepEqual([verified.status, verified.pickup, check.pickup], ['reconcile', undefined, undefined]);
          assert.equal(check.reason, 'Missing ' + missing.join(', '));
          assert.deepEqual(check.recorded, ids.filter(id => !missing.includes(id)));
          assert.deepEqual(check.missing, missing);
        } else {
          if (!managed) assert.equal(check.confirmable, true);
          assert.deepEqual([verified.status, verified.pickup], ['verified', 'launch']);
        }
        assert.deepEqual(check.requested, ids);
      });
    }
  }
});

test('an unlabelled question beside an uppercase label waits on both routes', async t => {
  const q1 = csv.replace('F004', 'Q1');
  for (const text of [
    'Which output format should the export use?\n**F005 · Encoding (UTF-8 recommended)**',
    'Which format?\n- **S3**: durable', 'S3 — uploads fail\nWhich store?',
    'S3: see https://example.org/schema?v=1\nWhich schema？',
    'Which store?\nS3 — uploads fail…', 'Which format?\n- [ ] ⏭️ _F005_: Encoding',
    'Which store?\n- S3 (recommended): durable',
    'Which format?\n**F005 (blocked until the format is chosen) · Encoding**',
    'Which format?\n[F005](https://example.org/f005): Encoding', 'Which format?\n• F005: Encoding',
  ]) {
    const source = pair.split('\n')[0] + '\n' + text;
    await t.test('managed: ' + text, () => {
      const w = interview(source);
      w.show();
      assert.equal(w.act('interview', q1).status, 'rejected');
    });
    await t.test('standalone: ' + text, () => {
      const w = interview(source);
      w.edit(q1);
      const check = w.act();
      assert.deepEqual([check.requested, check.reason], [[], 'Ambiguous requested decision IDs']);
      assert.deepEqual([check.pickup, w.act('confirm', null, check.fingerprint).pickup], [undefined, undefined]);
    });
  }
});

test('an uppercase label or explicit request requires its named answer even for a technical term', () => {
  const q1 = csv.replace('F004', 'Q1');
  for (const text of ['S3: Which bucket?', 'Confirm S3?', 'Confirm S3？']) {
    const source = pair.split('\n')[0] + '\n' + text;
    const managed = interview(source);
    managed.show();
    assert.equal(managed.act('interview', q1).status, 'rejected', text);
    assert.equal(managed.act('interview', csv.replace('F004', 'S3')).status, 'reserved', text);
    const standalone = interview(source);
    standalone.edit(q1);
    const check = standalone.act();
    assert.deepEqual(check.requested, ['S3'], text);
    assert.match(check.reason, /Unexpected decision Q1/);
    assert.equal(standalone.act('confirm', null, check.fingerprint).pickup, undefined);
  }
});

test('conflicting labels, duplicate IDs and ambiguous request lists stay waiting on both paths', () => {
  for (const text of [
    'Decide F004 and F005.\nF004: Format?\nF006: Encoding?',
    'Decide F004.\nF004: Which format?\nF005: Encoding', 'Confirm F004?\nF005: Encoding', '- F004: format\n- F005: encoding',
    'Decide F004 and F005.\nF004: Format?', 'F004: Format?\nF004: Encoding?',
    'Decide F004 and F004.', 'Decide F004 and F005.\nConfirm F004 and F005.',
    'Confirm F004 and f005?', 'Confirm f004 and F005?', 'Choose F004 or F005?', 'F004 or F005?', 'F004 and F005?',
    'S3 or R2?', 'Choose S3 or R2?', 'Choose S3 or R2？', '- [ ] **Choose S3 or R2?**', '### Confirm iOS17 and S3?',
    'Choose a v1 format? Which S3 bucket?', 'F004: Format?\nUse base64?', 'F004: Format? F005: Encoding?', 'Choose F004/F005?',
  ]) {
    const w = interview(pair.split('\n')[0] + '\n' + text);
    w.show();
    for (const id of ['Q1', 'F004']) assert.equal(w.act('interview', csv.replace('F004', id)).status, 'rejected', text);
    w.edit(csv);
    const check = w.act();
    assert.deepEqual(check.requested, [], text);
    assert.match(check.reason, /Ambiguous/, text);
    assert.equal(w.act('confirm', null, check.fingerprint).pickup, undefined);
  }
});

test('interview mark flips preserve unlabelled and formatted questions while wording changes still wait', () => {
  for (const [mark, done] of [['⏳', '✅'], ['❓', '✅'], ['⚠️', '✅'], ['🔄', '✅'], ['- [ ]', '- [x]']]) {
    for (const [text, rows] of [
      [mark + ' Which format?', csv.replace('F004', 'Q1')],
      ['**' + mark + ' F004 · Format?**\n- **⏳ F005** Encoding?', csv + '\n' + utf],
      ['`' + mark + ' F004` Format?\n- `⏳ F005` Encoding?', csv + '\n' + utf],
    ]) {
      const source = pair.split('\n')[0] + '\n' + text;
      const w = interview(source);
      w.show();
      assert.equal(w.act('interview', rows).status, 'reserved', text);
      const completed = source.replaceAll(mark, done).replaceAll('⏳', '✅');
      w.edit(rows, completed);
      assert.equal(w.act().pickup, 'launch', text);
      w.edit(rows, completed.replace(/format/i, 'font'));
      assert.match(w.act().reason, /Question text changed/);
    }
  }
});

test('complete decisions containing a time, URL or ratio can be confirmed', () => {
  for (const answer of ['09:00 UTC', 'https://example.org/schema?v=1', 'Use 3:1 compression', 'Run at 09:00 UTC']) {
    const w = interview();
    w.edit(csv.replace('Use CSV', answer) + '\n' + utf);
    const check = w.act();
    assert.deepEqual(check.missing, [], answer);
    assert.equal(w.act('confirm', null, check.fingerprint).pickup, 'launch', answer);
  }
});

test('a localized partial cannot complete a managed round even with matching attribution and receipts', () => {
  for (const answer of ['Parcial: usar UTF-8', '**Respuesta parcial:** usar UTF-8', '一部：UTF-8', '**Partiel** : UTF-8']) {
    const w = interview();
    const rows = csv + '\n' + utf.replace('Use UTF-8', answer);
    w.show();
    assert.equal(w.act('interview', rows).status, 'reserved');
    w.edit(rows);
    const check = w.act();
    assert.deepEqual(check.missing, ['F005'], answer);
    assert.match(check.reason, /Partial.*F005/);
    assert.equal(check.pickup, undefined);
    assert.equal(w.act('confirm', null, check.fingerprint).pickup, undefined);
    const complete = utf.replace('—', 'Confirmed: UTF-8');
    assert.equal(w.act('interview', complete).status, 'reserved');
    w.edit(rows + '\n' + complete);
    assert.equal(w.act().pickup, 'launch');
  }
});

test('standalone linked rows require the full set and confirmation bound to the reply', () => {
  const w = interview();
  const reply = w.reply();
  reply.body = '[source](' + w.source.url + ')\n' + stamped(csv);
  assert.deepEqual(w.act().missing, ['F005']);
  reply.body += '\n' + stamped(utf);
  const check = w.act();
  assert.equal(check.confirmable, true);
  assert.equal(w.act('confirm', null, check.fingerprint).pickup, 'owner-reply');
  reply.body = reply.body.replace('UTF-8', 'ASCII');
  assert.equal(w.act().pickup, undefined);
  assert.equal(w.act('confirm', null, check.fingerprint).pickup, undefined);
  const ordinary = interview();
  ordinary.reply().body = 'Use CSV for [this](' + ordinary.source.url + ').';
  assert.equal(ordinary.act().status, 'answered');
});

test('managed continuation reserves only after readback of the partial and verifies its appended completion', () => {
  const w = interview();
  const partial = utf.replace('Use', 'Partial: Use');
  const first = csv + '\n' + partial;
  w.show();
  assert.equal(w.act('interview', first).status, 'reserved');
  w.edit(csv);
  assert.equal(w.act('interview', utf).status, 'reconcile');
  w.edit(first);
  assert.deepEqual(w.act().missing, ['F005']);
  assert.equal(w.act().canContinue, true);
  assert.equal(w.act('interview', partial).status, 'reconcile');
  assert.equal(w.act('interview', utf).status, 'reserved');
  assert.equal(w.act('interview', utf).status, 'reconcile');
  w.edit(first + '\n' + utf);
  assert.equal(w.act().pickup, 'launch');
  w.edit(csv + '\n' + utf + '\n' + partial);
  assert.equal(w.act().pickup, undefined);
});

test('explicit decision lists require every label and partial markers keep the item open', () => {
  for (const request of ['Please decide F004 and F005.', 'Requested decisions: F004, F005', 'Confirm F004, and F005?', 'Resolve F004, F005', 'Choose F004 and F005']) {
    for (const mark of ['Partial:', '**Partial:**', '部分：', '待定', 'TBD', 'Pending', '—', '-']) {
      const w = interview(pair.split('\n')[0] + '\n' + request);
      w.edit(csv + '\n' + utf.replace('Use UTF-8', mark));
      assert.deepEqual(w.act().requested, ['F004', 'F005'], request);
      assert.match(w.act().reason, /Partial.*F005/, mark);
    }
  }
});

test('REST readback keeps the observation but cannot inherit GraphQL edit attribution', () => {
  const rows = csv + '\n' + utf;
  const q = comment(pair + table + stamped(rows), { editor: { login: LOGIN }, lastEditedAt: '2026-01-03T01:00:00Z' });
  const raw = build(n => { n.comments.nodes.push(q); });
  let attempt = { mode: 'interview', question: questionKey(pair), records: [digest(csv), digest(utf)] };
  const fresh = () => ({ ...facts(raw).ownerQuestion, attempt, reserve: value => { attempt = value; } });
  const check = () => decision({ fresh, login: LOGIN, action: 'check' });
  assert.equal(check().status, 'verified');
  const seen = attempt.seen;
  raw.extra[41] = [{ id: q.databaseId, body: q.body, user: q.author, author_association: q.authorAssociation,
    html_url: q.url, created_at: q.createdAt, updated_at: '2026-01-03T01:01:00Z' }];
  assert.equal(check().confirmable, true);
  assert.equal(check().pickup, undefined);
  assert.equal(attempt.seen, seen);
});
