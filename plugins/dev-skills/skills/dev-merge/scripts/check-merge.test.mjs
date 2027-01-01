import assert from 'node:assert/strict';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  applyEdits, cleanupOutcome, collectPlugins, lintSquashMessage, closeoutTarget, detectLang, discoverTargets, gate, lintSquashBody, parseArgs, planCleanup,
  renderCi, renderCloseout, renderReport, resolvePr, reviewEvidence, t, verifyMerge, warningText,
} from './check-merge.mjs';
import {
  PROTECTED, REBUILDABLE, SCRATCH, apply, busyPaths, cleanupCli, commandFor, deniedResults, dirtyOf, execute, ignoredEntries, ignoredOf, listsFrom,
  matches, mergeResults, parseWorktrees, reviewRuns,
} from './apply-cleanup.mjs';
import { IGNORED_FIXTURES, clear, git, populate, tempRepo } from './ignored-fixtures.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Non-English expectations come from the locale file, so this test stays English.
const LOCALES = JSON.parse(readFileSync(new URL('../locales.json', import.meta.url), 'utf8'));
const ZH = LOCALES.zh;

const REPO = 'example-org/example-repo';
const H = 'a'.repeat(40);
const B = 'b'.repeat(40);
const M = 'c'.repeat(40);
const D = 'd'.repeat(40);
const T1 = 'e'.repeat(40); // head tree
const T2 = 'f'.repeat(40); // merge tree
// The plugin version facts of a snapshot in a repository without a marketplace file.
const noPlugins = (main = B, head = H) => ({ head, main, marketplace: null, changed: [], manifests: {} });
const contained = { main: B, headTree: T1, ancestryExit: 0, plugins: noPlugins() };

// ---------- AC-2 ----------

test('AC-2a pr= is first, bare and positive; every other spelling stops', () => {
  assert.equal(parseArgs('pr=134', REPO).args.pr, 134);
  for (const text of ['pr=#134', 'pr=https://github.com/example-org/example-repo/pull/134', 'pr=example-org/example-repo#134', 'pr=0', 'pr=-3', 'pr=1.5', 'pr=', 'pr=134 pr=135', 'dry-run pr=134']) {
    assert.equal(parseArgs(text, REPO).ok, false, text);
  }
});

test('AC-2b without pr= the branch must have exactly one open PR', () => {
  const { args } = parseArgs('', REPO);
  assert.deepEqual(resolvePr(args, [{ number: 7 }]), { ok: true, pr: 7 });
  assert.equal(resolvePr(args, []).reason, 'no-pr');
  assert.equal(resolvePr(args, [{ number: 7 }, { number: 8 }]).reason, 'ambiguous-pr');
});

test('AC-2c mode defaults to closeout and accepts only handover besides', () => {
  assert.equal(parseArgs('pr=1', REPO).args.mode, 'closeout');
  assert.equal(parseArgs('pr=1 mode=handover', REPO).args.mode, 'handover');
  assert.equal(parseArgs('pr=1 mode=full', REPO).ok, false);
});

test('AC-2d cleanup defaults to stale and accepts own or none', () => {
  assert.equal(parseArgs('pr=1', REPO).args.cleanup, 'stale');
  assert.equal(parseArgs('pr=1 cleanup=own', REPO).args.cleanup, 'own');
  assert.equal(parseArgs('pr=1 cleanup=none', REPO).args.cleanup, 'none');
  assert.equal(parseArgs('pr=1 cleanup=all', REPO).ok, false);
});

test('AC-2e issues, tracker and next take repository-local targets only', () => {
  const { args } = parseArgs(`pr=1 issues=#129,71 tracker=71 next=https://github.com/${REPO}/issues/71#issuecomment-6617205486`, REPO);
  assert.deepEqual(args.issues, [129, 71]);
  assert.deepEqual(args.tracker, [71]);
  assert.deepEqual(args.next, { issue: 71, comment: 6617205486 });
  assert.deepEqual(parseArgs('pr=1 next=96', REPO).args.next, { issue: 96 });
  assert.deepEqual(parseArgs('pr=1 next=#7', REPO).args.next, { issue: 7 });
  for (const next of ['#07', `https://github.com/${REPO.toUpperCase()}/issues/7#issuecomment-17`,
    `https://github.com/${REPO}/pull/7#issuecomment-17`, `https://github.com/${REPO}/issues/7#issuecomment-017`]) {
    assert.equal(parseArgs(`pr=1 next=${next}`, REPO).reason, 'usage', next);
  }
  for (const text of ['pr=1 issues=abc', 'pr=1 issues=', 'pr=1 tracker=0', 'pr=1 next=https://github.com/other/repo/issues/1#issuecomment-2', 'pr=1 issues=1 issues=2']) {
    assert.equal(parseArgs(text, REPO).ok, false, text);
  }
});

test('AC-2f dry-run is a flag; unknown keys and positionals stop; notes follow --', () => {
  assert.equal(parseArgs('pr=1 dry-run', REPO).args.dryRun, true);
  assert.equal(parseArgs('pr=1 dry-run dry-run', REPO).ok, false);
  assert.equal(parseArgs('pr=1 colour=blue', REPO).ok, false);
  assert.equal(parseArgs('pr=1 update #71', REPO).ok, false);
  assert.equal(parseArgs("pr=131 -- the earlier runs count as AC5 evidence", REPO).args.notes, "the earlier runs count as AC5 evidence");
});

// ---------- AC-3 ----------

// The shape a review-loop skill publishes for a full or closing review.
const terminal = (head = H, base = B, { phase = 'closing-review', verdict = 'approval-eligible', skill = 'review-pr', at = '2026-11-14T02:00:00Z', association = 'OWNER' } = {}) => ({
  url: 'https://github.com/example-org/example-repo/pull/1#issuecomment-1', createdAt: at, authorAssociation: association,
  body: `<!-- ${skill}: run1 round=2 phase=${phase} -->\n## PR review — round 2 / 10 — final-full\n\nBase: [bbbbbbb](https://github.com/example-org/example-repo/commit/${base}) · Reviewed head: [aaaaaaa](https://github.com/example-org/example-repo/commit/${head}) · [Scope / AC](https://github.com/example-org/example-repo/issues/1)\n\nNo new findings\n\nValidation: \`python3 scripts/validate-local-skills.py\` passed\nVerdict: ${verdict}\n\n---\n🔎 codex·gpt-5.6-sol·xhigh · read-only head: [aaaaaaa](https://github.com/example-org/example-repo/commit/${head}) · context: N/A (not emitted) · 2026-11-14 10:00 AEST · 0:03 · APPROVAL ELIGIBLE\n`,
});
const check = (conclusion = 'SUCCESS') => ({ name: 'validate', status: 'COMPLETED', conclusion, workflowName: 'Local skills tests' });
// The `gh pr view --json reviews` shape: the state, the commit it is bound to, the author's role and when it arrived.
const approval = (overrides = {}) => ({ state: 'APPROVED', commit: { oid: H }, url: 'https://github.com/example-org/example-repo/pull/1#pullrequestreview-1', authorAssociation: 'MEMBER', submittedAt: '2026-11-14T03:00:00Z', ...overrides });
const pr = (overrides = {}) => ({
  state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', labels: [], headRefOid: H,
  statusCheckRollup: [{ name: 'claude', conclusion: 'SKIPPED' }, check()], comments: [terminal()], reviews: [], ...overrides,
});

test('AC-3a open, ready, CLEAN, checks green and reviewed head on an unchanged base passes', () => {
  const result = gate({ pr: pr(), ...contained });
  assert.equal(result.verdict, 'pass');
  assert.equal(result.expectedTree, T1);
  // Path-filtered workflows may not run at all; the review is then the only evidence.
  assert.equal(gate({ pr: pr({ statusCheckRollup: [] }), ...contained }).verdict, 'pass');
  // Without the head tree nothing could verify the merge afterwards, so passing would be unverifiable.
  const noTree = gate({ pr: pr(), ...contained, headTree: undefined });
  assert.deepEqual([noTree.verdict, noTree.reason], ['stop', 'head-tree-missing']);
  assert.equal(gate({ pr: pr(), ...contained, headTree: 'HEAD^{tree}' }).reason, 'head-tree-missing', 'only an object id can be compared');
});

test('AC-3b each blocking state stops with its reason', () => {
  const cases = {
    'pr-not-open': pr({ state: 'MERGED' }),
    draft: pr({ isDraft: true }),
    'hold-label': pr({ labels: [{ name: 'hold' }] }),
    'checks-not-success': pr({ statusCheckRollup: [check(), { name: 'test', status: 'IN_PROGRESS', conclusion: null }] }),
    'no-review-evidence': pr({ comments: [] }),
    'review-evidence-stale': pr({ comments: [terminal('d'.repeat(40))] }),
    'review-changes-requested': pr({ comments: [], reviews: [approval({ state: 'CHANGES_REQUESTED' })] }),
    'merge-state-DIRTY': pr({ mergeStateStatus: 'DIRTY' }),
    'merge-state-BLOCKED': pr({ mergeStateStatus: 'BLOCKED' }),
    'merge-state-UNKNOWN': pr({ mergeStateStatus: 'UNKNOWN' }),
    'merge-state-UNSTABLE': pr({ mergeStateStatus: 'UNSTABLE' }),
  };
  for (const [reason, input] of Object.entries(cases)) {
    assert.deepEqual([gate({ pr: input, main: B }).verdict, gate({ pr: input, main: B }).reason], ['stop', reason], reason);
  }
  assert.equal(gate({ pr: pr({ statusCheckRollup: [check('FAILURE')] }), main: B }).reason, 'checks-not-success');
  assert.equal(gate({ pr: pr({ statusCheckRollup: [{ context: 'ci/x', state: 'PENDING' }] }), main: B }).detail, 'ci/x:PENDING');
});

test('a missing ancestry result requires collection and a failed lookup stops the snapshot', () => {
  const snapshot = { pr: pr(), main: B, headTree: T1, plugins: noPlugins() };
  assert.equal(gate(snapshot).verdict, 'collect');
  const failed = gate({ ...snapshot, ancestryExit: 128, mergeTree: { tree: T2 }, mainChanges: [] });
  assert.deepEqual([failed.verdict, failed.reason], ['stop', 'ancestry-check-failed']);
});

for (const basePath of ['guide.md', 'base.js']) {
  test(`a clean PR diverging from the reviewed base collects ${basePath} and verifies the squash tree`, (t) => {
    const { root, repo, head: fork } = tempRepo('dev-merge-ancestry-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const run = (...args) => git(repo, ...args);
    run('config', 'user.name', 'fixture');
    run('config', 'user.email', 'fixture@example.invalid');
    const commitFile = (path) => {
      writeFileSync(join(repo, path), path);
      run('add', '--', path);
      run('commit', '-qm', path);
      return run('rev-parse', 'HEAD');
    };
    run('switch', '-qc', 'topic');
    const head = commitFile('feature.js');
    const headTree = run('rev-parse', `${head}^{tree}`);
    const snapshot = (main) => ({
      pr: pr({ baseRefName: 'main', baseRefOid: fork, headRefOid: head, comments: [terminal(head, main)] }), main, headTree,
      ancestryExit: spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', main, head]).status,
      plugins: collectPlugins({ head, main }, repo),
    });

    const before = gate(snapshot(fork));
    assert.deepEqual([before.verdict, before.expectedTree], ['pass', headTree]);
    run('switch', '-q', 'main');
    const main = commitFile(basePath);
    const input = snapshot(main);
    const expected = { head: before.head, main: before.main };
    assert.equal(gate({ ...input, expected }).reason, 'moved-since-gate');
    const collect = gate(input);
    assert.equal(collect.verdict, 'collect');
    assert.deepEqual(collect.mainDiffArgs, ['--merge-base', head, main]);
    assert.equal(run('merge-base', head, main), fork);
    const mainChanges = run('diff', '--no-renames', '--name-only', '-z', ...collect.mainDiffArgs, '--').split('\0').slice(0, -1);
    assert.deepEqual(mainChanges, [basePath]);
    const tree = run('merge-tree', '--write-tree', main, head);
    assert.notEqual(tree, headTree);
    const facts = { ...input, mergeTree: { tree }, mainChanges };
    let result = gate(facts);
    if (basePath === 'base.js') {
      assert.deepEqual([result.verdict, result.expectedTree], ['verify', tree]);
      result = gate({ ...facts, verifyExit: 0 });
    }
    assert.deepEqual([result.verdict, result.expectedTree], ['pass', tree]);
    const recheck = gate({ ...snapshot(main), expected: { head: result.head, main: result.main } });
    assert.deepEqual(recheck, collect);

    run('merge', '--squash', '--no-commit', head);
    run('commit', '-qm', 'squash');
    const squash = {
      parents: run('show', '-s', '--format=%P', 'HEAD').split(' '),
      tree: run('rev-parse', 'HEAD^{tree}'),
      expectedParent: result.main,
      expectedTree: result.expectedTree,
    };
    assert.deepEqual(verifyMerge(squash), { ok: true });
    assert.equal(verifyMerge({ ...squash, tree: headTree }).reason, 'tree-mismatch');
  });
}

test('AC-3c a moved main needs merge-tree facts, then docs-only reuse, verify or stop', () => {
  const moved = { pr: pr(), ...contained, main: M, plugins: noPlugins(M) };
  const collect = gate(moved);
  assert.equal(collect.verdict, 'collect');
  assert.deepEqual(collect.mainDiffArgs, [B, M]);
  const conflict = gate({ ...moved, mergeTree: { conflict: true } });
  assert.deepEqual([conflict.verdict, conflict.reason], ['stop', 'merge-conflict']);
  assert.equal(gate({ ...moved, mergeTree: { conflict: true }, mainChanges: [] }).reason, 'merge-conflict');
  assert.deepEqual(gate({ ...moved, mergeTree: { conflict: false, tree: T2 }, mainChanges: ['docs/a.md', 'README.md'] }), { ...gate({ ...moved, mergeTree: { conflict: false, tree: T2 }, mainChanges: ['docs/a.md', 'README.md'] }), verdict: 'pass', reason: 'main-moved-docs-only', expectedTree: T2 });
  assert.equal(gate({ ...moved, mergeTree: { conflict: false, tree: T2 }, mainChanges: ['server/x.ts'] }).verdict, 'verify');
  assert.equal(gate({ ...moved, mergeTree: { conflict: false, tree: T2 }, mainChanges: ['server/x.ts'], verifyExit: 0 }).reason, 'merge-tree-verified');
  assert.equal(gate({ ...moved, mergeTree: { conflict: false, tree: T2 }, mainChanges: ['server/x.ts'], verifyExit: 1 }).reason, 'merge-tree-verify-failed');
  assert.equal(gate({ pr: pr({ mergeStateStatus: 'BEHIND' }), ...contained }).verdict, 'collect');
  // Nothing could verify the squash afterwards, so a missing or malformed merge tree stops every moved-main path.
  for (const extra of [{ mainChanges: ['docs/a.md'] }, { mainChanges: ['server/x.ts'], verifyExit: 0 }, { mainChanges: ['server/x.ts'] }]) {
    for (const mergeTree of [{ conflict: false }, { conflict: false, tree: 'tree' }, { conflict: false, tree: null }]) {
      const missing = gate({ ...moved, mergeTree, ...extra });
      assert.deepEqual([missing.verdict, missing.reason], ['stop', 'merge-tree-missing'], JSON.stringify({ mergeTree, ...extra }));
    }
  }
});

test('AC-3c moved-base verification runs the checks the repository AGENTS.md requires, not workflow commands alone', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const verify = skill.split('\n').find((line) => line.trimStart().startsWith('- `verify` →'));
  assert.match(verify, /every check command the repository's `AGENTS\.md` requires/);
  assert.match(verify, /When `AGENTS\.md` names no check command, the workflow commands alone verify, and the report says so/);
});

test('AC-3d evidence is the latest marked review on the head, or an APPROVED review of the head', () => {
  const older = terminal();
  const newer = terminal('d'.repeat(40));
  assert.equal(gate({ pr: pr({ comments: [older, newer] }), main: B }).reason, 'review-evidence-stale');
  assert.equal(gate({ pr: pr({ comments: [terminal(H, B, { verdict: 'continue' })] }), main: B }).reason, 'review-evidence-stale');
  assert.equal(gate({ pr: pr({ comments: [older, terminal(H, B, { verdict: 'blocked' })] }), main: B }).reason, 'review-evidence-stale', 'a later verdict on the same head wins');
  assert.equal(gate({ pr: pr({ comments: [terminal(H, B, { phase: 'review' })] }), ...contained }).verdict, 'pass', 'a clean round-1 full review is terminal too');
  assert.equal(gate({ pr: pr({ comments: [terminal(H, B, { phase: 'final-review' })] }), ...contained }).verdict, 'pass', 'the review after the closing writer is terminal too');
  assert.equal(gate({ pr: pr({ comments: [terminal(H, B, { phase: 'final-review', verdict: 'blocked' })] }), main: B }).reason, 'review-evidence-stale');
  // Writer, approval-status and closeout comments carry the marker but are not reviews.
  for (const skill of ['review-pr', 'team-review-pr', 'a-b-review-pr']) assert.equal(gate({ pr: pr({ comments: [terminal(H, B, { skill })] }), ...contained }).verdict, 'pass', skill);
  for (const skill of ['dev-merge', 'review-prs', 'Review-pr']) assert.equal(gate({ pr: pr({ comments: [terminal(H, B, { skill })] }), main: B }).reason, 'no-review-evidence', skill);
  for (const phase of ['writer', 'approval', 'closeout']) assert.equal(gate({ pr: pr({ comments: [terminal(H, B, { phase })] }), main: B }).reason, 'no-review-evidence', phase);
  assert.equal(gate({ pr: pr({ comments: [older, terminal(H, B, { phase: 'writer', verdict: 'continue' })] }), ...contained }).verdict, 'pass');
  const approved = gate({ pr: pr({ comments: [], reviews: [approval()] }), ...contained });
  assert.equal(approved.verdict, 'collect'); // an approval carries no reviewed base, so main counts as moved
  assert.deepEqual(approved.mainDiffArgs, ['--merge-base', H, B]);
  assert.equal(gate({ pr: pr({ comments: [], reviews: [approval({ commit: { oid: B } })] }), main: B }).reason, 'no-review-evidence');
});

test('AC-3d evidence counts only from a trusted author, and only a newer approval revives a withdrawn review', () => {
  const outsider = terminal(H, B, { association: 'NONE' });
  assert.equal(gate({ pr: pr({ comments: [outsider] }), ...contained }).reason, 'review-evidence-untrusted');
  assert.equal(gate({ pr: pr({ comments: [], reviews: [approval({ authorAssociation: 'CONTRIBUTOR' })] }), main: B }).reason, 'review-evidence-untrusted');
  assert.equal(gate({ pr: pr({ comments: [outsider, terminal()] }), ...contained }).verdict, 'pass', 'a forged marker does not hide the trusted review before it');
  for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
    assert.equal(gate({ pr: pr({ comments: [terminal(H, B, { association })] }), ...contained }).verdict, 'pass', association);
  }
  // The newest evidence decides: an approval from before the withdrawal does not override it.
  const withdrawn = terminal(H, B, { verdict: 'blocked', at: '2026-11-14T02:00:00Z' });
  assert.equal(gate({ pr: pr({ comments: [withdrawn], reviews: [approval({ submittedAt: '2026-11-14T01:00:00Z' })] }), ...contained }).reason, 'review-evidence-stale');
  const revived = gate({ pr: pr({ comments: [withdrawn], reviews: [approval({ submittedAt: '2026-11-14T03:00:00Z' })] }), ...contained });
  assert.deepEqual([revived.verdict, revived.evidence.kind], ['collect', 'approved-review']); // an approval carries no base, so main counts as moved
});

test('AC-3d only the latest decisive review of each reviewer counts, so a later CHANGES_REQUESTED withdraws an approval', () => {
  const review = (state, login) => approval({ state, author: { login } });
  const run = (reviews, comments = []) => gate({ pr: pr({ comments, reviews }), ...contained });
  // An approval carries no base, so these passes come out as collect.
  const passes = (result, message) => assert.deepEqual([result.verdict, result.evidence?.kind], ['collect', 'approved-review'], message);
  assert.equal(run([review('APPROVED', 'ann'), review('CHANGES_REQUESTED', 'ann')]).reason, 'review-changes-requested');
  passes(run([review('CHANGES_REQUESTED', 'ann'), review('APPROVED', 'ann')]), 'a new approval clears the request it follows');
  passes(run([review('APPROVED', 'ann'), review('COMMENTED', 'ann')]), 'a COMMENTED review is not decisive');
  assert.equal(run([review('DISMISSED', 'ann')]).reason, 'no-review-evidence', 'a dismissed approval is no evidence');
  // Nobody else can clear a standing request, and it outranks even a marked approval-eligible review.
  assert.equal(run([review('CHANGES_REQUESTED', 'ann'), review('APPROVED', 'bob')]).reason, 'review-changes-requested');
  assert.equal(run([review('CHANGES_REQUESTED', 'ann')], [terminal()]).reason, 'review-changes-requested');
  // Anyone may review, so only a trusted reviewer blocks.
  passes(run([review('APPROVED', 'ann'), approval({ state: 'CHANGES_REQUESTED', authorAssociation: 'NONE', author: { login: 'eve' } })]), 'an untrusted request does not block');
});

test('AC-3d the real verdict decides: a fenced example, a missing one or two of them are no evidence', () => {
  // The reviewer's reproduction: a fenced approval line above the report's actual verdict.
  const real = terminal(H, B, { verdict: 'continue' });
  const fenced = { ...real, body: real.body.replace('No new findings', '```\nVerdict: approval-eligible\n```') };
  assert.equal(gate({ pr: pr({ comments: [fenced] }), ...contained }).reason, 'review-evidence-stale');
  assert.equal(gate({ pr: pr({ comments: [terminal()] }), ...contained }).verdict, 'pass', 'one real approval line still passes');
  const twice = { ...terminal(), body: terminal().body.replace('No new findings', 'Verdict: continue') };
  assert.equal(gate({ pr: pr({ comments: [twice] }), ...contained }).reason, 'review-evidence-stale', 'two verdict lines are ambiguous');
  // A report quoted whole inside a fence supplies neither a verdict nor a reviewed head.
  const quoted = { ...terminal(), body: `<!-- review-pr: run1 round=2 phase=review -->\n\n\`\`\`\n${terminal().body.split('\n').slice(1).join('\n')}\n\`\`\`\n` };
  assert.equal(gate({ pr: pr({ comments: [quoted] }), ...contained }).reason, 'review-evidence-stale');
});

test('#210 AC-4 a full review whose only findings are residual P2/P3 is merge evidence, and its verdict decides', () => {
  const findings = [
    '| ID | Priority | Finding / concrete impact / smallest remedy | Evidence at reviewed head | Ledger state / adjudication |',
    '|---|---|---|---|---|',
    '| F011 | P2 | No test covers an empty list; add one. | `list.test.mjs` has no empty-list case. | residual |',
    '| F012 | P3 | The usage text names the wrong flag. | `run.mjs` prints `--dry`. | residual |',
    '',
    'Ledger: F011 reopens=0 residual · F012 reopens=0 residual',
  ].join('\n');
  const summary = 'Unresolved P0/P1: none. Residual P2/P3: F011, F012.';
  const review = (verdict) => {
    const comment = terminal(H, B, { skill: 'dev-review-pr', phase: 'review', verdict });
    // Step 2's full review publishes `phase=review` under a `full` heading, not the fixture's `final-full`; the summary follows the verdict, as in the reviewer template.
    return { ...comment, body: comment.body.replace('— final-full', '— full').replace('No new findings', findings).replace(`Verdict: ${verdict}\n`, `Verdict: ${verdict}\n${summary}\n`) };
  };
  const eligible = review('approval-eligible');
  assert.match(eligible.body, /^## PR review — round 2 \/ 10 — full$/m);
  assert.match(eligible.body, /\| F012 \| P3 .* \| residual \|\n/);
  assert.match(eligible.body, /^Verdict: approval-eligible\nUnresolved P0\/P1: none\. Residual P2\/P3: F011, F012\.\n\n---$/m);
  assert.deepEqual(reviewEvidence(pr({ comments: [eligible] })), { ok: true, kind: 'terminal-comment', url: eligible.url, base: B });
  assert.equal(reviewEvidence(pr({ comments: [review('continue')] })).reason, 'review-evidence-stale', 'the same rows under continue are no evidence');
});

test('AC-3d a usage field in the review signature gives the same review evidence', () => {
  const signed = (comment) => ({ ...comment, body: comment.body.replace(' · 0:03 · ', ' · 0:03 · in 1.24M (cached 1.10M) · out 18k · ') });
  for (const verdict of ['approval-eligible', 'continue']) {
    const plain = terminal(H, B, { verdict });
    assert.notEqual(signed(plain).body, plain.body);
    const run = (comment) => gate({ pr: pr({ comments: [comment] }), ...contained });
    assert.deepEqual(run(signed(plain)), run(plain), verdict);
  }
  assert.equal(gate({ pr: pr({ comments: [signed(terminal())] }), ...contained }).verdict, 'pass');
});

test('AC-3d the latest approval by submission time restores a withdrawn marked review, in any array order', () => {
  const by = (login, at) => approval({ author: { login }, submittedAt: at });
  const withdrawn = terminal(H, B, { verdict: 'blocked', at: '2026-11-14T02:45:00Z' });
  const ann1 = by('ann', '2026-11-14T01:00:00Z');
  const bob = by('bob', '2026-11-14T02:30:00Z');
  const ann2 = by('ann', '2026-11-14T03:00:00Z');
  // An approval carries no reviewed base, so a restored gate comes out as collect.
  const run = (reviews) => gate({ pr: pr({ comments: [withdrawn], reviews }), ...contained });
  for (const order of [[ann1, bob, ann2], [ann2, ann1, bob], [bob, ann2, ann1]]) {
    assert.deepEqual([run(order).verdict, run(order).evidence?.kind], ['collect', 'approved-review'], JSON.stringify(order.map((r) => r.submittedAt)));
  }
  // Without Ann's later approval only Bob's older one is left, and it does not override the withdrawal.
  assert.equal(run([ann1, bob]).reason, 'review-evidence-stale');
});

test('AC-3a the pre-merge recheck reruns the whole gate: a later hold stops, and facts bind to their head and main', () => {
  const facts = { pr: pr(), main: B, ancestryExit: 1, mergeTree: { tree: T2 }, mainChanges: ['base.js'], verifyExit: 0, plugins: noPlugins() };
  const first = gate(facts);
  const expected = { head: first.head, main: first.main };
  assert.equal(gate({ ...facts, expected }).verdict, 'pass');
  assert.equal(gate({ ...facts, expected, pr: pr({ labels: [{ name: 'hold' }] }) }).reason, 'hold-label');
  assert.equal(gate({ ...facts, expected, main: M }).reason, 'moved-since-gate');
  assert.equal(gate({ ...facts, expected, pr: pr({ headRefOid: D, comments: [terminal(D)] }) }).reason, 'moved-since-gate');
});

test('AC-12c a dry-run stops at the gate instead of creating and removing a verification worktree', () => {
  const result = gate({ pr: pr(), main: M, mergeTree: { conflict: false, tree: T2 }, mainChanges: ['server/x.ts'], dryRun: true, plugins: noPlugins(M) });
  assert.deepEqual([result.verdict, result.reason], ['stop', 'dry-run-no-verify']);
});

// ---------- #200: plugin version gate ----------

const MARKETPLACE = JSON.stringify({ name: 'm', plugins: [{ name: 'dev-skills', source: './plugins/dev-skills' }, { name: 'dev-hooks', source: './plugins/dev-hooks/' }] });
const manifest = (version) => JSON.stringify({ name: 'p', version }, null, 2);
/** Gate a reviewed, contained head whose snapshot has these plugin facts; `[head, base]` versions, a raw text or null per side. */
const versionGate = ({ changed = ['plugins/dev-skills/skills/x.md'], skills = ['0.10.24', '0.10.23'], hooks = ['0.1.0', '0.1.0'], marketplace = MARKETPLACE } = {}) => {
  const side = (value) => (value === null ? null : /^[\d.]/.test(value) ? manifest(value) : value);
  const manifests = { 'plugins/dev-skills': { head: side(skills[0]), base: side(skills[1]) }, 'plugins/dev-hooks': { head: side(hooks[0]), base: side(hooks[1]) } };
  return gate({ pr: pr(), ...contained, plugins: { head: H, main: B, marketplace, changed, manifests } });
};
const outcome = (result) => [result.verdict, result.reason, result.detail];
const NOT_BUMPED = 'plugin-version-not-bumped';
const UNREADABLE = 'plugin-version-unreadable';

test('#200 AC-2a a changed plugin whose head version is above the base version passes', () => {
  assert.equal(versionGate().verdict, 'pass');
  assert.equal(versionGate({ skills: ['0.11.0', '0.10.23'] }).verdict, 'pass', 'a minor bump');
  assert.equal(versionGate({ skills: ['0.10.10', '0.10.9'] }).verdict, 'pass', 'versions compare numerically, not as text');
});

test('#200 AC-2b a changed plugin at the base version stops with the plugin, both versions and the next free one', () => {
  assert.deepEqual(outcome(versionGate({ skills: ['0.10.23', '0.10.23'] })), ['stop', NOT_BUMPED, 'dev-skills: head 0.10.23, base 0.10.23, next free 0.10.24']);
  // A source spelled with extra ./ segments or a trailing slash names the same directory.
  const marketplace = JSON.stringify({ plugins: [{ name: 'dev-skills', source: './plugins/./dev-skills/' }] });
  assert.equal(versionGate({ marketplace, skills: ['0.10.23', '0.10.23'] }).reason, NOT_BUMPED);
});

test('#200 AC-2c a changed plugin below the base version stops the same way', () => {
  assert.deepEqual(outcome(versionGate({ skills: ['0.10.22', '0.10.23'] })), ['stop', NOT_BUMPED, 'dev-skills: head 0.10.22, base 0.10.23, next free 0.10.24']);
  assert.deepEqual(outcome(versionGate({ skills: ['0.9.30', '0.10.1'] })), ['stop', NOT_BUMPED, 'dev-skills: head 0.9.30, base 0.10.1, next free 0.10.2']);
});

test('#200 AC-2d a PR that changes no path under a plugin source is not affected, even at equal versions', () => {
  for (const changed of [['CHANGELOG.md'], ['README.md', 'scripts/sync-shared.mjs'], ['plugins/dev-skills-extra/x.md', 'plugins/dev-skills.md'], []]) {
    assert.equal(versionGate({ changed, skills: ['0.10.23', '0.10.23'] }).verdict, 'pass', JSON.stringify(changed));
  }
  // Only a changed plugin's manifest is read, so an unchanged plugin's unreadable one does not stop either.
  assert.equal(versionGate({ hooks: [null, '{'] }).verdict, 'pass');
});

test('#200 AC-2e a plugin added without a base manifest passes with a plain X.Y.Z head version', () => {
  assert.equal(versionGate({ skills: ['0.1.0', null] }).verdict, 'pass');
  assert.equal(versionGate({ skills: ['0.1', null] }).reason, UNREADABLE, 'a new plugin still needs a plain version');
});

test('#200 AC-2f with two changed plugins the stop names only the one that is not bumped', () => {
  const changed = ['plugins/dev-skills/a.mjs', 'plugins/dev-hooks/hooks/b.py'];
  assert.deepEqual(outcome(versionGate({ changed })), ['stop', NOT_BUMPED, 'dev-hooks: head 0.1.0, base 0.1.0, next free 0.1.1']);
  assert.equal(versionGate({ changed, hooks: ['0.2.0', '0.1.0'] }).verdict, 'pass');
  assert.deepEqual(outcome(versionGate({ changed, skills: ['0.10.23', '0.10.23'] })), ['stop', NOT_BUMPED,
    'dev-skills: head 0.10.23, base 0.10.23, next free 0.10.24; dev-hooks: head 0.1.0, base 0.1.0, next free 0.1.1']);
});

test('#200 AC-2g no root marketplace file, or a source that is not a relative local path, adds no version stop', () => {
  assert.equal(versionGate({ marketplace: null, skills: ['0.10.23', '0.10.23'] }).verdict, 'pass');
  for (const source of [{ source: 'github', repo: 'example-org/example-repo' }, { source: 'git-subdir', url: 'https://example.invalid/r.git', path: 'plugins/dev-skills' },
    'https://example.invalid/r.git', '../plugins/dev-skills', './../plugins/dev-skills']) {
    const marketplace = JSON.stringify({ plugins: [{ name: 'dev-skills', source }] });
    assert.equal(versionGate({ marketplace, skills: ['0.10.23', '0.10.23'] }).verdict, 'pass', JSON.stringify(source));
  }
});

test('#200 AC-2h every unreadable shape stops naming the plugin and the file', () => {
  const file = 'plugins/dev-skills/.claude-plugin/plugin.json';
  const cases = [
    [{ marketplace: '{' }, '.claude-plugin/marketplace.json is not valid JSON'],
    [{ marketplace: '{"plugins": {}}' }, '.claude-plugin/marketplace.json has no plugins list'],
    [{ skills: [null, '0.10.23'] }, `dev-skills: ${file} is missing at head`],
    [{ skills: ['{', '0.10.23'] }, `dev-skills: ${file} is not valid JSON at head`],
    [{ skills: ['0.10.24', '{'] }, `dev-skills: ${file} is not valid JSON at base`],
    [{ skills: ['0.10', '0.10.23'] }, `dev-skills: ${file} has version "0.10" at head, not X.Y.Z`],
    [{ skills: ['0.10.24', '0.10.23-beta.1'] }, `dev-skills: ${file} has version "0.10.23-beta.1" at base, not X.Y.Z`],
    [{ skills: ['{"name": "p"}', '0.10.23'] }, `dev-skills: ${file} has version undefined at head, not X.Y.Z`],
  ];
  for (const [facts, detail] of cases) assert.deepEqual(outcome(versionGate(facts)), ['stop', UNREADABLE, detail], detail);
  // A changed plugin whose manifests were not collected is never passed.
  const uncollected = gate({ pr: pr(), ...contained, plugins: { ...noPlugins(), marketplace: MARKETPLACE, changed: ['plugins/dev-skills/a.md'] } });
  assert.deepEqual(outcome(uncollected), ['stop', UNREADABLE, `dev-skills: ${file} was not collected`]);
});

test('#200 the gate needs the plugin version facts of its own head and main', () => {
  // Facts without the changed paths or the marketplace read are as good as none, never "no plugin changed".
  for (const plugins of [undefined, noPlugins(M), noPlugins(B, D), { head: H, main: B }, { ...noPlugins(), changed: undefined }, { ...noPlugins(), marketplace: undefined }]) {
    assert.equal(gate({ pr: pr(), ...contained, plugins }).reason, 'plugin-versions-missing', JSON.stringify(plugins));
  }
});

/**
 * D6 and D7: until the test ends, Git (fixtures, controls and the collector) sees no inherited GIT_* variable, no global or system config, no
 * per-user or system ignore or attributes file and no template directory, so a contributor's signing, hash default, hooks, templates, ignores,
 * encodings, tracing or replacement settings cannot decide a #200 test. HOME and XDG_CONFIG_HOME are `home`, a new empty directory. Call it once per test.
 */
const isolate = (t, home) => {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  mkdirSync(home);
  // An empty GIT_TEMPLATE_DIR makes git init copy no template, not even the installation's default (its info/exclude and hooks).
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_TEMPLATE_DIR: '', HOME: home, XDG_CONFIG_HOME: home });
  t.after(() => { for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, saved); });
};
/** A throwaway repository for the plugin facts in the D6 and D7 environment: commit() writes text or bytes, commits them and returns the SHA. */
const pluginRepo = (t, format = 'sha1') => {
  const root = mkdtempSync(join(tmpdir(), 'dev-merge-versions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  isolate(t, join(root, 'home'));
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', `--object-format=${format}`, repo);
  const run = (...args) => git(repo, ...args);
  run('config', 'user.name', 'fixture');
  run('config', 'user.email', 'fixture@example.invalid');
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), text);
      run('--literal-pathspecs', 'add', '--', path);
    }
    run('commit', '-qm', message);
    return run('rev-parse', 'HEAD');
  };
  commit({ 'README.md': 'fixture\n' }, 'init');
  // A reviewed snapshot of a head that contains main, so only its plugin facts can stop the gate.
  const current = (head, main, plugins) => ({ pr: pr({ headRefOid: head, comments: [terminal(head, main)] }), main, headTree: run('rev-parse', `${head}^{tree}`), ancestryExit: 0, plugins });
  return { root, repo, run, commit, current };
};
/** A repository where the head changes dev-skills without bumping it from 0.10.23. */
const unbumped = (t) => {
  const fixture = pluginRepo(t);
  const main = fixture.commit({ '.claude-plugin/marketplace.json': MARKETPLACE, 'plugins/dev-skills/.claude-plugin/plugin.json': manifest('0.10.23') }, 'base');
  fixture.run('switch', '-qc', 'topic');
  return { ...fixture, main, head: fixture.commit({ 'plugins/dev-skills/a.md': 'a\n' }, 'head without a bump') };
};
const UNBUMPED_DETAIL = 'dev-skills: head 0.10.23, base 0.10.23, next free 0.10.24';
/** Whether an error is the failed diff read of this pair, naming its command and range, with Git's diagnostic after it. */
const failedDiff = (main, head) => ({ message }) => {
  const read = `git diff --no-renames --no-relative --ignore-submodules=none --name-only -z --merge-base ${main} ${head} --: `;
  return message.startsWith(read) && message.length > read.length;
};
const HELPER = fileURLToPath(new URL('./check-merge.mjs', import.meta.url));
/** A plain git read in `repo`, which in the D6 environment sees replacement refs, grafts, the shallow file and a commit-graph, with `env` added. */
const plain = (repo, args, env = {}) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
/** Whether a plain read exits 0 with exactly the expected output. */
const reads = (expected, ...read) => { const result = plain(...read); return result.status === 0 && result.stdout === expected; };
/** `collect()` with `env` added to the environment the collector inherits. */
const inheriting = (env, collect) => {
  const saved = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  try { return collect(); } finally { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
};

test('#200 AC-3a a base that moves to the PR\'s version after a passing gate stops the fresh snapshot', (t) => {
  const { root, repo, run, commit } = pluginRepo(t);
  const version = (v) => ({ 'plugins/dev-skills/.claude-plugin/plugin.json': manifest(v) });
  const fork = commit({ '.claude-plugin/marketplace.json': MARKETPLACE, ...version('0.10.23') }, 'base at 0.10.23');
  run('switch', '-qc', 'topic');
  const head = commit({ 'plugins/dev-skills/skills/gate.md': 'gate\n', ...version('0.10.24') }, 'gate at 0.10.24');
  const snapshot = (main, plugins) => ({
    pr: pr({ headRefOid: head, comments: [terminal(head, fork)] }), main, headTree: run('rev-parse', `${head}^{tree}`),
    ancestryExit: spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', main, head]).status, plugins,
  });

  const first = collectPlugins({ head, main: fork }, repo);
  assert.deepEqual(first.changed, ['plugins/dev-skills/.claude-plugin/plugin.json', 'plugins/dev-skills/skills/gate.md']);
  assert.equal(gate(snapshot(fork, first)).verdict, 'pass');

  // Another PR merges first and takes 0.10.24 on the base branch.
  run('switch', '-q', 'main');
  const main = commit({ 'plugins/dev-skills/skills/other.md': 'other\n', ...version('0.10.24') }, 'other at 0.10.24');
  assert.equal(gate(snapshot(main, first)).reason, 'plugin-versions-missing', 'the first snapshot\'s facts do not carry over');
  const input = join(root, 'pair.json');
  writeFileSync(input, JSON.stringify({ head, main }));
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./check-merge.mjs', import.meta.url)), 'plugins', '--input', input], { cwd: repo, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const fresh = JSON.parse(cli.stdout);
  assert.deepEqual(fresh.changed, first.changed, 'the changes are counted from the merge base, not the moved tip');
  assert.deepEqual(outcome(gate(snapshot(main, fresh))), ['stop', NOT_BUMPED, 'dev-skills: head 0.10.24, base 0.10.24, next free 0.10.25']);
  assert.throws(() => collectPlugins({ head, main: 'main' }, repo), /full commit SHA/);
});

test('#200 F001 a changed gitlink under a plugin counts, whatever submodule changes the local settings hide', (t) => {
  const { repo, run, commit, current } = pluginRepo(t);
  const fork = commit({ '.claude-plugin/marketplace.json': JSON.stringify({ plugins: [{ name: 'one', source: './plugins/one' }] }),
    'plugins/one/.claude-plugin/plugin.json': manifest('1.2.3') }, 'base');
  run('update-index', '--add', '--cacheinfo', `160000,${fork},plugins/one/vendor`);
  const main = commit({}, 'vendor at the base');
  run('switch', '-qc', 'topic');
  run('update-index', '--cacheinfo', `160000,${main},plugins/one/vendor`);
  const head = commit({}, 'vendor moved, version kept');
  // The repository-wide, per-submodule and working-copy .gitmodules settings each hide the gitlink from a plain diff.
  writeFileSync(join(repo, '.gitmodules'), '[submodule "vendor"]\n\tpath = plugins/one/vendor\n\turl = ./vendor\n\tignore = all\n');
  run('config', 'diff.ignoreSubmodules', 'all');
  run('config', 'submodule.vendor.ignore', 'all');
  assert.equal(run('diff', '--name-only', `${main}...${head}`), '', 'the fixture hides the gitlink from a plain diff');
  const plugins = collectPlugins({ head, main }, repo);
  assert.deepEqual(plugins.changed, ['plugins/one/vendor']);
  assert.deepEqual(outcome(gate(current(head, main, plugins))), ['stop', NOT_BUMPED, 'one: head 1.2.3, base 1.2.3, next free 1.2.4']);
});

test('#200 F001 replacement refs and a graft file change neither the manifests nor the merge base the collection reads', (t) => {
  const { root, repo, run, commit, current } = pluginRepo(t);
  const file = 'plugins/dev-skills/.claude-plugin/plugin.json';
  const fork = commit({ '.claude-plugin/marketplace.json': MARKETPLACE, [file]: manifest('0.10.23') }, 'fork');
  run('switch', '-qc', 'topic');
  const head = commit({ 'plugins/dev-skills/a.md': 'a\n' }, 'head without a bump');
  // Main moves on too, so grafting it onto the head below stays acyclic and no read depends on commit times.
  run('switch', '-q', 'main');
  const main = commit({ 'docs.md': 'docs\n' }, 'main after the fork');
  const facts = collectPlugins({ head, main }, repo);
  assert.deepEqual(facts.changed, ['plugins/dev-skills/a.md']);
  // Stand-ins a plain read would pass: a head at 0.10.24, a base without the plugin, and main grafted onto the head.
  run('switch', '-q', '--detach', fork);
  const bumped = commit({ 'plugins/dev-skills/a.md': 'a\n', [file]: manifest('0.10.24') }, 'bumped head stand-in');
  const bare = run('commit-tree', run('rev-parse', `${fork}^^{tree}`), '-p', `${fork}^`, '-m', 'base stand-in without the plugin');
  const graft = `${main} ${fork} ${head}\n`;
  const grafts = join(repo, '.git', 'info', 'grafts');
  const inherited = join(root, 'grafts');
  const grafted = (env) => reads('', repo, ['diff', '--name-only', `${main}...${head}`], env);
  const states = [
    ['head replaced', () => run('replace', head, bumped), () => reads(manifest('0.10.24'), repo, ['show', `${head}:${file}`]), () => run('replace', '-d', head)],
    ['base replaced', () => run('replace', main, bare), () => reads('', repo, ['ls-tree', main, '--', file]), () => run('replace', '-d', main)],
    ['main grafted onto the head', () => { mkdirSync(join(repo, '.git', 'info'), { recursive: true }); writeFileSync(grafts, graft); }, () => grafted(), () => rmSync(grafts)],
    ['the same graft in an inherited GIT_GRAFT_FILE', () => writeFileSync(inherited, graft), () => grafted({ GIT_GRAFT_FILE: inherited }), () => {}, { GIT_GRAFT_FILE: inherited }],
  ];
  for (const [name, apply, seen, undo, env = {}] of states) {
    apply();
    assert.ok(seen(), `${name}: a plain git read sees the stand-in`);
    assert.deepEqual(inheriting(env, () => collectPlugins({ head, main }, repo)), facts, name);
    undo();
  }
  assert.deepEqual(outcome(gate(current(head, main, facts))), ['stop', NOT_BUMPED, UNBUMPED_DETAIL]);
  // A failed read names its command and range, with Git's diagnostic, and returns no facts.
  assert.throws(() => collectPlugins({ head, main: B }, repo), failedDiff(B, head));
});

test('#200 F002 a marketplace or a changed plugin\'s manifest that is not UTF-8 stops collection with exit 2', (t) => {
  const { root, repo, run, commit, current } = pluginRepo(t);
  // Windows-1252 writes é as the single byte 0xE9, which is not valid UTF-8.
  const cp1252 = (text) => Buffer.from(text, 'latin1');
  const described = (version) => JSON.stringify({ name: 'p', version, description: 'café' });
  const marketplace = JSON.stringify({ plugins: [{ name: 'café', source: './plugins/café' }, { name: 'other', source: './plugins/other' }] });
  const main = commit({ '.claude-plugin/marketplace.json': marketplace, 'plugins/café/.claude-plugin/plugin.json': manifest('1.2.3'),
    'plugins/other/.claude-plugin/plugin.json': cp1252(described('1.0.0')) }, 'base');
  const collect = (files) => {
    run('switch', '-qC', 'topic', main);
    return collectPlugins({ head: commit(files, 'head'), main }, repo);
  };
  const cases = [
    [{ '.claude-plugin/marketplace.json': cp1252(marketplace), 'plugins/café/x': 'x\n' }, '.claude-plugin/marketplace.json'],
    [{ 'plugins/café/.claude-plugin/plugin.json': cp1252(described('1.2.4')) }, 'plugins/café/.claude-plugin/plugin.json'],
    [{ 'plugins/other/.claude-plugin/plugin.json': described('1.0.1') }, `${main}:plugins/other/.claude-plugin/plugin.json`],
  ];
  for (const [files, read] of cases) assert.throws(() => collect(files), (error) => error.message.includes(read) && /output is not UTF-8$/.test(error.message), read);
  const input = join(root, 'pair.json');
  writeFileSync(input, JSON.stringify({ head: run('rev-parse', 'HEAD'), main }));
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./check-merge.mjs', import.meta.url)), 'plugins', '--input', input], { cwd: repo, encoding: 'utf8' });
  assert.deepEqual([cli.status, cli.stdout], [2, ''], cli.stderr);
  assert.match(cli.stderr, /plugins\/other\/\.claude-plugin\/plugin\.json: output is not UTF-8/);
  // Only a changed plugin's manifests are read, so an unchanged plugin's undecodable one does not stop the snapshot.
  const untouched = collect({ 'plugins/café/x': 'x\n', 'plugins/café/.claude-plugin/plugin.json': manifest('1.2.4') });
  assert.deepEqual(Object.keys(untouched.manifests), ['plugins/café']);
  assert.equal(gate(current(run('rev-parse', 'HEAD'), main, untouched)).verdict, 'pass');
  // The bytes stay exact: a byte order mark is kept, so JSON.parse rejects it as it does for the plugin itself.
  const bom = collect({ 'plugins/café/.claude-plugin/plugin.json': `\uFEFF${manifest('1.2.4')}` });
  assert.deepEqual(outcome(gate(current(run('rev-parse', 'HEAD'), main, bom))), ['stop', UNREADABLE, 'café: plugins/café/.claude-plugin/plugin.json is not valid JSON at head']);
});

test('#200 F003 a git read that reports an error beside status 0, or ends on a signal, stops collection', (t) => {
  const { repo, head, main } = unbumped(t);
  const calls = [];
  const facts = collectPlugins({ head, main }, repo, (...call) => { calls.push(call[1][call[1].indexOf('--literal-pathspecs') + 1]); return spawnSync(...call); });
  assert.deepEqual(facts.changed, ['plugins/dev-skills/a.md']);
  // The object format, the marketplace, the changed paths, then the changed plugin's manifest at head and at main.
  assert.deepEqual(calls, ['rev-parse', 'ls-tree', 'cat-file', 'diff', 'ls-tree', 'cat-file', 'ls-tree', 'cat-file']);
  const failures = [{ status: 0, signal: null, error: new Error('spawnSync git EPERM') }, { status: null, signal: 'SIGKILL' }];
  for (const [index, call] of calls.entries()) {
    for (const failure of failures) {
      let n = 0;
      const spawn = (...args) => (n++ === index ? { ...failure, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } : spawnSync(...args));
      assert.throws(() => collectPlugins({ head, main }, repo, spawn), new RegExp(`^Error: git ${call} .*: ${failure.signal ?? 'spawnSync git EPERM'}$`), `${index} ${call} ${failure.signal ?? 'EPERM'}`);
    }
  }
});

test('#200 F004 collection from a subdirectory of the checkout reads the same facts as from its root', (t) => {
  const { repo, run, head, main, current } = unbumped(t);
  // diff.relative would also limit a diff run below the root to that directory.
  run('config', 'diff.relative', 'true');
  const facts = collectPlugins({ head, main }, repo);
  assert.equal(facts.marketplace, MARKETPLACE);
  for (const dir of ['plugins', 'plugins/dev-skills/.claude-plugin']) assert.deepEqual(collectPlugins({ head, main }, join(repo, dir)), facts, dir);
  assert.deepEqual(outcome(gate(current(head, main, facts))), ['stop', NOT_BUMPED, UNBUMPED_DETAIL]);
});

test('#200 F006 versions above the safe integer range compare exactly', () => {
  assert.deepEqual(outcome(versionGate({ skills: ['1.9007199254740992.1', '1.9007199254740993.0'] })), ['stop', NOT_BUMPED,
    'dev-skills: head 1.9007199254740992.1, base 1.9007199254740993.0, next free 1.9007199254740993.1']);
  assert.deepEqual(outcome(versionGate({ skills: ['1.0.9007199254740992', '1.0.9007199254740992'] })), ['stop', NOT_BUMPED,
    'dev-skills: head 1.0.9007199254740992, base 1.0.9007199254740992, next free 1.0.9007199254740993']);
  assert.equal(versionGate({ skills: ['1.0.9007199254740993', '1.0.9007199254740992'] }).verdict, 'pass');
});

test('#200 F007 a source directory whose name starts with ":" is read as that literal path at both commits', (t) => {
  const { repo, run, commit, current } = pluginRepo(t);
  const main = commit({ '.claude-plugin/marketplace.json': JSON.stringify({ plugins: [{ name: 'demo', source: './:demo' }] }),
    ':demo/.claude-plugin/plugin.json': manifest('1.2.3') }, 'base');
  run('switch', '-qc', 'topic');
  // As a pathspec, ":demo/…" would name the sibling "demo/…" that only the head has.
  const head = commit({ ':demo/readme': 'x\n', 'demo/.claude-plugin/plugin.json': manifest('9.9.9') }, 'a sibling demo/ and an unbumped :demo');
  const facts = collectPlugins({ head, main }, repo);
  assert.deepEqual({ ...facts.manifests }, { ':demo': { head: manifest('1.2.3'), base: manifest('1.2.3') } });
  assert.deepEqual(outcome(gate(current(head, main, facts))), ['stop', NOT_BUMPED, 'demo: head 1.2.3, base 1.2.3, next free 1.2.4']);
});

test('#200 F008 a shallow boundary below the real merge base moves neither it nor the changed paths the collection reads', (t) => {
  const { root, repo, run, commit, current } = pluginRepo(t);
  const old = commit({ '.claude-plugin/marketplace.json': JSON.stringify({ plugins: [{ name: 'p', source: './p' }] }),
    'p/.claude-plugin/plugin.json': manifest('1.2.3'), 'p/f.md': 'v1\n' }, 'old');
  const fork = commit({ 'p/f.md': 'v2\n' }, 'fork, the real merge base');
  const docs = commit({ 'docs.md': 'docs\n' }, 'main after the fork');
  run('switch', '-qc', 'topic', fork);
  const back = commit({ 'p/f.md': 'v1\n' }, 'head puts f.md back, version kept');
  // Each tip also merges a side branch from the older commit, their only common history once a shallow boundary cuts both below the fork.
  const merge = (tip, side) => run('commit-tree', `${tip}^{tree}`, '-p', tip, '-p', run('commit-tree', `${old}^{tree}`, '-p', old, '-m', side), '-m', `merge ${side}`);
  const main = merge(docs, 'main side');
  const head = merge(back, 'head side');
  const facts = collectPlugins({ head, main }, repo);
  assert.deepEqual(facts.changed, ['p/f.md']);
  assert.deepEqual(outcome(gate(current(head, main, facts))), ['stop', NOT_BUMPED, 'p: head 1.2.3, base 1.2.3, next free 1.2.4']);
  const cut = `${docs}\n${back}\n`;
  const inherited = join(root, 'shallow');
  writeFileSync(inherited, cut);
  const hidden = (env) => reads('', repo, ['diff', '--name-only', `${main}...${head}`], env);
  // Present ancestry: the cut, inherited or the repository's own, hides p/f.md from a plain diff but not from the collection.
  assert.ok(hidden({ GIT_SHALLOW_FILE: inherited }), 'an inherited shallow file: a plain diff misses p/f.md');
  assert.deepEqual(inheriting({ GIT_SHALLOW_FILE: inherited }, () => collectPlugins({ head, main }, repo)), facts, 'an inherited shallow file');
  writeFileSync(join(repo, '.git', 'shallow'), cut);
  assert.ok(hidden(), 'the repository\'s shallow file: a plain diff misses p/f.md');
  assert.deepEqual(collectPlugins({ head, main }, repo), facts, 'the repository\'s shallow file');
  // Missing ancestry, as in a clone cut at that boundary: the fixture keeps loose objects and, without hooks, writes no commit-graph, so the fork
  // commit is out of reach. A plain diff still misses p/f.md, and the collection fails closed.
  rmSync(join(repo, '.git', 'objects', fork.slice(0, 2), fork.slice(2)));
  assert.ok(hidden(), 'without the fork commit a plain diff still misses p/f.md');
  assert.throws(() => collectPlugins({ head, main }, repo), failedDiff(main, head));
});

/** A repository whose plugin p sits at 1.2.3 on main, with `p/f.md` at v1. */
const ONE_PLUGIN = { '.claude-plugin/marketplace.json': JSON.stringify({ plugins: [{ name: 'p', source: './p' }] }), 'p/.claude-plugin/plugin.json': manifest('1.2.3') };
const P_DETAIL = 'p: head 1.2.3, base 1.2.3, next free 1.2.4';

test('#200 F013 a relative work tree or a core.worktree adds no prefix to the paths the collection reads', (t) => {
  const { repo, run, commit, current } = pluginRepo(t);
  const main = commit(ONE_PLUGIN, 'base');
  run('switch', '-qc', 'topic');
  const head = commit({ 'p/x.md': 'x\n' }, 'head without a bump');
  // diff.relative would also cut the changed paths down to the directory a read runs in.
  run('config', 'diff.relative', 'true');
  const facts = collectPlugins({ head, main }, repo);
  assert.deepEqual(outcome(gate(current(head, main, facts))), ['stop', NOT_BUMPED, P_DETAIL]);
  // From p/, GIT_WORK_TREE=.. names the checkout's root and puts p/ before every path a read takes relative to the directory.
  assert.deepEqual(inheriting({ GIT_WORK_TREE: '..' }, () => collectPlugins({ head, main }, join(repo, 'p'))), facts, 'GIT_WORK_TREE=.. from p/');
  // A second checkout inside p/ whose core.worktree is p/: its reads see the prefix second/, and the outer repository found from p/ sees p/.
  const second = join(repo, 'p', 'second');
  run('clone', '-q', '--no-checkout', repo, second);
  git(second, 'config', 'core.worktree', '../..');
  assert.deepEqual(collectPlugins({ head, main }, second), facts, 'core.worktree');
});

test('#200 F014 a criss-cross pair with two best merge bases fails the diff read, with or without a commit-graph and whatever the commit dates', (t) => {
  const { repo, run, commit } = pluginRepo(t);
  const fork = commit({ ...ONE_PLUGIN, 'p/f.md': 'v0\n' }, 'fork');
  const at = (seconds, read) => inheriting({ GIT_AUTHOR_DATE: `@${seconds} +0000`, GIT_COMMITTER_DATE: `@${seconds} +0000` }, read);
  // Each side changes one file, and each tip merges both sides in the opposite order; the side commits are dated a second apart either way.
  const pairs = [1, -1].map((skew) => {
    run('switch', '-qC', 'a', fork);
    const a = at(1800000000 + skew, () => commit({ 'p/f.md': `v${skew}\n` }, 'a changes p/f.md'));
    run('switch', '-qC', 'b', fork);
    const b = at(1800000000 - skew, () => commit({ [`docs${skew}.md`]: 'b\n' }, 'b changes docs'));
    const tree = run('merge-tree', '--write-tree', a, b).split('\n')[0];
    const tip = (first, second) => at(1800000010, () => run('commit-tree', tree, '-p', first, '-p', second, '-m', 'criss-cross merge'));
    return { main: tip(a, b), head: tip(b, a) };
  });
  for (const graph of [false, true]) {
    if (graph) run('commit-graph', 'write', '--reachable');
    for (const { main, head } of pairs) {
      assert.equal(run('merge-base', '--all', main, head).split('\n').length, 2, 'two best merge bases');
      assert.equal(plain(repo, ['diff', '--name-only', `${main}...${head}`]).status, 0, 'a three-dot diff picks one of them');
      assert.throws(() => collectPlugins({ head, main }, repo), failedDiff(main, head), `graph: ${graph}`);
    }
  }
});

test('#200 F018 a commit-graph with a damaged cached parent changes neither the merge base nor the changed paths', (t) => {
  const { repo, run, commit, current } = pluginRepo(t);
  const old = commit({ ...ONE_PLUGIN, 'p/f.md': 'v1\n' }, 'old');
  const fork = commit({ 'p/f.md': 'v2\n' }, 'fork, the merge base');
  const main = commit({ 'docs.md': 'docs\n' }, 'main after the fork');
  run('switch', '-qc', 'topic', fork);
  const head = commit({ 'p/f.md': 'v1\n' }, 'head puts f.md back, version kept');
  const facts = collectPlugins({ head, main }, repo);
  assert.deepEqual(facts.changed, ['p/f.md']);
  // The graph's cached first parent of main names old instead of fork, so a read of the graph finds old as the only merge base.
  run('commit-graph', 'write', '--reachable');
  const file = join(repo, '.git', 'objects', 'info', 'commit-graph');
  const graph = readFileSync(file);
  const chunk = (id) => Number(graph.readBigUInt64BE(12 + 12 * [...Array(graph[6]).keys()].find((i) => graph.toString('latin1', 8 + 12 * i, 12 + 12 * i) === id)));
  const ids = Array.from({ length: graph.readUInt32BE(chunk('OIDF') + 255 * 4) }, (_, i) => graph.toString('hex', chunk('OIDL') + 20 * i, chunk('OIDL') + 20 * i + 20));
  graph.writeUInt32BE(ids.indexOf(old), chunk('CDAT') + 36 * ids.indexOf(main) + 20);
  chmodSync(file, 0o644);
  writeFileSync(file, graph);
  assert.equal(plain(repo, ['commit-graph', 'verify']).status, 1, 'git commit-graph verify reports the damage');
  assert.ok(reads('', repo, ['diff', '--name-only', '--merge-base', main, head]), 'a plain diff reads the graph and misses p/f.md');
  // Inherited config and Git's test switch cannot turn graph reads back on.
  for (const env of [{}, { GIT_CONFIG_PARAMETERS: "'core.commitgraph'='true'" }, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.commitGraph', GIT_CONFIG_VALUE_0: 'true' }, { GIT_TEST_COMMIT_GRAPH: '1' }]) {
    assert.deepEqual(inheriting(env, () => collectPlugins({ head, main }, repo)), facts, JSON.stringify(env));
  }
  assert.deepEqual(outcome(gate(current(head, main, facts))), ['stop', NOT_BUMPED, P_DETAIL]);
});

test('#200 F019 a gitlink or a symlink at a manifest path is unreadable, never read as Git renders it', (t) => {
  const { root, repo, run, commit, current } = pluginRepo(t);
  const file = 'plugins/dev-skills/.claude-plugin/plugin.json';
  const main = commit({ '.claude-plugin/marketplace.json': MARKETPLACE, [file]: manifest('0.10.23') }, 'base');
  // A commit whose message is a bumped manifest for a gitlink, and a symlink whose target text is one, or a marketplace without plugins.
  const message = run('commit-tree', run('rev-parse', `${main}^{tree}`), '-m', manifest('0.10.24'));
  const target = (text) => { writeFileSync(join(root, 'target'), text); return run('hash-object', '-w', join(root, 'target')); };
  // With this setting git show would print the linked commit's message as the manifest.
  run('config', 'format.pretty', 'format:%B');
  const cases = [
    [file, `160000,${message}`, `dev-skills: ${file} is not a regular file at head`],
    [file, `120000,${target(manifest('0.10.24'))}`, `dev-skills: ${file} is not a regular file at head`],
    ['.claude-plugin/marketplace.json', `120000,${target('{"plugins": []}')}`, '.claude-plugin/marketplace.json is not a regular file'],
  ];
  for (const [path, entry, detail] of cases) {
    run('switch', '-qfC', 'topic', main);
    run('update-index', '--cacheinfo', `${entry},${path}`);
    const head = commit({ 'plugins/dev-skills/a.md': 'a\n' }, `${entry} at ${path}`);
    assert.deepEqual(outcome(gate(current(head, main, collectPlugins({ head, main }, repo)))), ['stop', UNREADABLE, detail], entry);
  }
});

test('#200 F021 IDs of another object format stop the collection, and a full ID of its own is read as the commit, not a ref of that name', (t) => {
  const { repo, run, commit } = pluginRepo(t, 'sha256');
  const main = commit({ '.claude-plugin/marketplace.json': MARKETPLACE, 'plugins/dev-skills/.claude-plugin/plugin.json': manifest('0.10.23') }, 'base');
  run('switch', '-qc', 'topic');
  const head = commit({ 'plugins/dev-skills/a.md': 'a\n' }, 'head without a bump');
  const facts = collectPlugins({ head, main }, repo);
  assert.deepEqual([facts.changed, { ...facts.manifests }], [['plugins/dev-skills/a.md'], { 'plugins/dev-skills': { head: manifest('0.10.23'), base: manifest('0.10.23') } }]);
  // Tags named after SHA-1-length IDs would resolve to main twice, where nothing changed.
  run('tag', H, main);
  run('tag', B, main);
  assert.throws(() => collectPlugins({ head: H, main: B }, repo), /full commit SHA in the repository's object format/);
  // A tag named after the head's own ID points at main too, and Git still reads the ID as the head.
  run('tag', head, main);
  assert.deepEqual(collectPlugins({ head, main }, repo), facts);
});

test('#200 F022 a plugin directory named __proto__ keeps its facts through plugins --out and gate', (t) => {
  const { root, repo, run, commit, current } = pluginRepo(t);
  const main = commit({ '.claude-plugin/marketplace.json': JSON.stringify({ plugins: [{ name: 'proto', source: './__proto__' }] }),
    '__proto__/.claude-plugin/plugin.json': manifest('1.2.3') }, 'base');
  const cli = (command, input, ...out) => {
    writeFileSync(join(root, 'input.json'), JSON.stringify(input));
    return spawnSync(process.execPath, [HELPER, command, '--input', join(root, 'input.json'), ...out], { cwd: repo, encoding: 'utf8' });
  };
  for (const [version, status, verdict, reason] of [['1.2.4', 0, 'pass', 'base-unchanged'], ['1.2.3', 1, 'stop', NOT_BUMPED]]) {
    run('switch', '-qC', 'topic', main);
    const head = commit({ '__proto__/x.md': 'x\n', '__proto__/.claude-plugin/plugin.json': manifest(version) }, `proto at ${version}`);
    assert.equal(cli('plugins', { head, main }, '--out', join(root, 'plugins.json')).status, 0);
    const plugins = JSON.parse(readFileSync(join(root, 'plugins.json'), 'utf8'));
    assert.deepEqual(Object.keys(plugins.manifests), ['__proto__']);
    const gated = cli('gate', current(head, main, plugins));
    assert.equal(gated.status, status, gated.stderr);
    assert.deepEqual([JSON.parse(gated.stdout).verdict, JSON.parse(gated.stdout).reason], [verdict, reason], version);
  }
});

// ---------- AC-4 ----------

test('AC-4b a partial issue that the PR body or a manual link would close stops, whatever the squash body says', () => {
  const issues = [{ number: 129, complete: false }, { number: 75, complete: true }];
  assert.equal(lintSquashBody('Ref #129', issues, 'Closes #129', []).ok, false);
  assert.equal(lintSquashBody('Ref #129', issues, 'Ref #129', [129]).ok, false);
  assert.equal(lintSquashBody('Closes #75\nRef #129', issues, 'Closes #75\nRef #129', [75]).ok, true);
});

test('AC-4b closing keywords may only name complete issues', () => {
  const issues = [{ number: 129, complete: false }, { number: 75, complete: true }];
  assert.equal(lintSquashBody('Fixes the bug.\n\nCloses #129', issues).ok, false);
  assert.equal(lintSquashBody('resolves example-org/example-repo#129', issues, '', [], REPO).ok, false);
  assert.equal(lintSquashBody('resolves EXAMPLE-ORG/Example-Repo#129', issues, '', [], REPO).ok, false, 'repository names compare case-insensitively');
  assert.equal(lintSquashBody('resolves other/project#129', issues, '', [], REPO).ok, true, "another repository's #129 is not this one's issue");
  assert.equal(lintSquashBody('Closes #75\nRef #129', issues).ok, true);
});

test('AC-4b an issue the merge would close but nobody judged stops before the merge', () => {
  assert.equal(lintSquashBody('Closes #9', []).ok, false);
  assert.equal(lintSquashBody('Ref #9', [], 'Closes #9', []).ok, false);
  assert.equal(lintSquashBody('Ref #9', [], '', [9]).findings[0], '#9 would be closed but was not judged: add it to issues or unlink it');
  assert.equal(lintSquashBody('Closes #9', [{ number: 9, complete: true }]).ok, true);
});

test('AC-4b the squash subject is linted with the body, and full issue URLs count as closing references', () => {
  const issues = [{ number: 2, complete: false }];
  assert.equal(lintSquashMessage({ subject: 'Fixes #2 (#1)', body: 'Ref #2', issues, prBody: 'Ref #2', closingIssues: [], repo: REPO }).ok, false);
  assert.equal(lintSquashMessage({ body: 'Ref #2', issues, repo: REPO }).reason, 'subject-missing');
  assert.equal(lintSquashMessage({ subject: 'Add x (#1)', body: 'Ref #2', issues, repo: REPO }).ok, true);
  const url = `https://github.com/${REPO}/issues/2`;
  assert.equal(lintSquashBody(`Fixes ${url}`, issues, '', [], REPO).ok, false, 'squash body');
  assert.equal(lintSquashBody('Ref #2', issues, `Closes ${url}`, [], REPO).ok, false, 'PR body');
  assert.equal(lintSquashBody('Ref #2', [], `Closes ${url}`, [], REPO).findings[0], '#2 would be closed but was not judged: add it to issues or unlink it');
  assert.equal(lintSquashBody('Fixes https://github.com/other/project/issues/2', issues, '', [], REPO).ok, true);
});

test('AC-4c the squash commit must sit on the pre-merge main with the verified tree', () => {
  assert.equal(verifyMerge({ parents: [M], tree: 't', expectedParent: M, expectedTree: 't' }).ok, true);
  assert.equal(verifyMerge({ parents: [B], tree: 't', expectedParent: M, expectedTree: 't' }).reason, 'parent-mismatch');
  assert.equal(verifyMerge({ parents: [M, H], tree: 't', expectedParent: M, expectedTree: 't' }).reason, 'parent-mismatch');
  assert.equal(verifyMerge({ parents: [M], tree: 'u', expectedParent: M, expectedTree: 't' }).reason, 'tree-mismatch');
});

// ---------- AC-5 ----------

const inventory = (overrides = {}) => ({
  mode: 'stale', repo: REPO, commonDir: '/repo/.git', defaultBranch: 'main', mainCheckout: '/repo', sessionWorktree: '/repo/.claude/worktrees/pr134-s',
  scratchRoot: '/tmp/claude-1000', processCheck: 'ok', remoteHead: H,
  pr: { number: 134, state: 'MERGED', headRefName: 'claude/issue-129-image', headRefOid: H, sameRepo: true },
  prsByName: { 'claude/old': { number: 90, state: 'MERGED' }, 'claude/live': { number: 140, state: 'OPEN' },
    'claude/renamed': { number: 91, state: 'MERGED' }, 'claude/renamed-2': { number: 92, state: 'MERGED' } },
  prsByHead: { [D]: { number: 90, state: 'MERGED' } },
  worktrees: [
    { path: '/repo', branch: 'main', head: M, dirty: false },
    { path: '/repo/.claude/worktrees/pr134-s', branch: 'worktree-s', head: H, dirty: false },
    { path: '/tmp/claude-1000/pr134/review-r1', branch: null, head: H, dirty: false },
    { path: '/repo/.claude/worktrees/pr134-review', branch: 'fix/other-name', head: H, dirty: false },
    { path: '/repo/.claude/worktrees/pr1345-review', branch: null, head: B, dirty: false },
    { path: '/repo/.claude/worktrees/temp', branch: 'claude/old3', head: D, dirty: false, hasIgnored: true },
    { path: '/repo/.claude/worktrees/old', branch: 'claude/old', head: D, dirty: false },
    { path: '/repo/.claude/worktrees/renamed', branch: 'claude/renamed', head: B, dirty: false },
    { path: '/repo/.claude/worktrees/live', branch: 'claude/live', head: B, dirty: false },
    { path: '/repo/.claude/worktrees/dirty', branch: 'claude/old2', head: B, dirty: true },
    { path: '/repo/.claude/worktrees/locked', branch: 'x', head: B, dirty: false, locked: true, ancestorOfMain: true },
    { path: '/repo/.claude/worktrees/busy', branch: 'y', head: B, dirty: false, busy: true, ancestorOfMain: true },
    { path: '/repo/.claude/worktrees/unknown', branch: 'z', head: B, dirty: null },
  ],
  branches: [
    { name: 'main', head: M }, { name: 'claude/issue-129-image', head: H }, { name: 'pr134-w1', head: H },
    { name: 'worktree-s', head: H }, { name: 'claude/old', head: D }, { name: 'claude/live', head: B },
    { name: 'claude/renamed-2', head: B },
    { name: 'merged-elsewhere', head: B, ancestorOfMain: true }, { name: 'random', head: B },
  ],
  // What a candidate holds decides whether it goes; the name alone is not evidence of ownership.
  scratch: [{ path: '/tmp/claude-1000/pr134', directory: true, entries: ['/tmp/claude-1000/pr134/review-r1'] },
    { path: '/tmp/claude-1000/pr1345', directory: true, entries: [] }],
  ...overrides,
});
const targets = (plan, kind) => plan.remove.filter((item) => item.kind === kind).map((item) => item.target);
const reasons = (plan) => Object.fromEntries(plan.skip.map((item) => [item.target, item.reason]));

test('AC-5a own resources: head and writer branches, pr<n> worktrees and scratch, remote head', () => {
  const plan = planCleanup(inventory({ mode: 'own' }));
  // Review loops may keep worktrees under .claude/worktrees/pr<n>-*; pr1345 belongs to another PR.
  assert.deepEqual(targets(plan, 'worktree'), ['/tmp/claude-1000/pr134/review-r1', '/repo/.claude/worktrees/pr134-review']);
  assert.deepEqual(targets(plan, 'local-branch').sort(), ['claude/issue-129-image', 'pr134-w1']);
  assert.deepEqual(targets(plan, 'remote-branch'), ['claude/issue-129-image']);
  assert.deepEqual(targets(plan, 'scratch'), ['/tmp/claude-1000/pr134']); // pr1345 belongs to another PR
  assert.deepEqual(targets(plan, 'exit-worktree'), ['/repo/.claude/worktrees/pr134-s']);
  assert.ok(!targets(plan, 'local-branch').includes('worktree-s'), 'the session branch waits for ExitWorktree');
  assert.ok(!targets(plan, 'worktree').includes('/repo/.claude/worktrees/old'), 'own mode leaves stale worktrees alone');
  const order = plan.remove.map((item) => item.kind);
  assert.ok(order.lastIndexOf('worktree') < order.indexOf('local-branch') && order.indexOf('scratch') < order.indexOf('exit-worktree'));
  const cross = planCleanup(inventory({ mode: 'own', pr: { ...inventory().pr, sameRepo: false } }));
  assert.deepEqual(targets(cross, 'remote-branch'), []);
});

test('AC-5a own covers the launching worktree only when it belongs to this PR', () => {
  const base = inventory({ mode: 'own' });
  const other = '/repo/.claude/worktrees/unrelated';
  // pr=<n> may name a PR this session has nothing to do with, so the launching path is no proof of ownership.
  const inv = inventory({ mode: 'own', sessionWorktree: other,
    worktrees: [...base.worktrees, { path: other, branch: 'fix/unrelated', head: H, dirty: false }] });
  const plan = planCleanup(inv);
  assert.deepEqual(targets(plan, 'exit-worktree'), [], "an unrelated session worktree is not this PR's to discard");
  assert.ok(!targets(plan, 'worktree').includes(other));
  assert.equal(reasons(planCleanup({ ...inv, mode: 'stale' }))[other], 'state-unknown', 'stale judges it by the ordinary rules');
  assert.deepEqual(targets(planCleanup(base), 'exit-worktree'), ['/repo/.claude/worktrees/pr134-s'], 'a pr<n> session worktree still goes');
});

test('AC-7c the second cleanup pass keeps first-pass outcomes and records the session worktree as removed', () => {
  const prior = [
    { kind: 'worktree', target: '/tmp/claude-1000/pr134/review-r1', exit: 0 },
    { kind: 'local-branch', target: 'kept', exit: 1, command: 'git branch -D kept' },
    { kind: 'exit-worktree', target: '/repo/.claude/worktrees/s', exit: null, reason: 'exit-worktree' },
    { kind: 'local-branch', target: 'stuck', exit: 1 },
  ];
  const latest = [{ kind: 'local-branch', target: 'worktree-s', exit: 0 }, { kind: 'local-branch', target: 'stuck', exit: 0 }];
  const gone = mergeResults(prior, latest, { worktrees: [{ path: '/repo' }] });
  assert.deepEqual(gone.map((item) => [item.target, item.exit]), [
    ['/tmp/claude-1000/pr134/review-r1', 0], ['kept', 1], ['/repo/.claude/worktrees/s', 0], ['worktree-s', 0], ['stuck', 0],
  ]);
  assert.match(renderCloseout(closeoutInput({ cleanup: gone })), /git branch -D kept/);
  const still = mergeResults(prior, [], { worktrees: [{ path: '/repo/.claude/worktrees/s' }] });
  assert.equal(still.find((item) => item.kind === 'exit-worktree').reason, 'exit-worktree', 'a worktree still listed is not reported as removed');
  const skipped = mergeResults([{ kind: 'remote-branch', target: 'claude/x', exit: 0 }], [{ kind: 'remote-branch', target: 'claude/x', exit: null, reason: 'remote-missing' }], { worktrees: [] });
  assert.deepEqual(skipped, [{ kind: 'remote-branch', target: 'claude/x', exit: 0 }], 'a second-pass skip keeps the first-pass deletion');
});

test('AC-5b stale adds finished, clean, unlocked, idle worktrees and finished or merged branches', () => {
  const plan = planCleanup(inventory());
  assert.ok(targets(plan, 'worktree').includes('/repo/.claude/worktrees/old'));
  assert.ok(targets(plan, 'local-branch').includes('claude/old'));
  assert.ok(targets(plan, 'local-branch').includes('merged-elsewhere'));
  assert.ok(!targets(plan, 'local-branch').includes('random'));
  assert.ok(!targets(plan, 'local-branch').includes('claude/live'));
  // A merged PR with the same name does not cover a different local head: it may hold unpushed commits.
  assert.equal(reasons(plan)['/repo/.claude/worktrees/renamed'], 'unmerged-commits');
  assert.equal(reasons(plan)['claude/renamed-2'], 'unmerged-commits');
  assert.ok(!targets(plan, 'local-branch').includes('claude/renamed-2'));
  const hidden = planCleanup(inventory({ processCheck: 'unavailable' }));
  assert.equal(reasons(hidden)['/repo/.claude/worktrees/old'], 'process-check-unavailable');
});

test('AC-5c skipped worktrees carry their reason', () => {
  const skipped = reasons(planCleanup(inventory()));
  assert.equal(skipped['/repo'], 'main-checkout');
  assert.equal(skipped['/repo/.claude/worktrees/dirty'], 'uncommitted-changes');
  assert.equal(skipped['/repo/.claude/worktrees/locked'], 'locked');
  assert.equal(skipped['/repo/.claude/worktrees/busy'], 'busy');
  assert.equal(skipped['/repo/.claude/worktrees/live'], 'pr-open');
  assert.equal(skipped['/repo/.claude/worktrees/unknown'], 'state-unknown');
  assert.equal(skipped['/repo/.claude/worktrees/temp'], 'ignored-files');
  assert.ok(!targets(planCleanup(inventory()), 'local-branch').includes('claude/old3'), 'a kept worktree keeps its branch');
  assert.ok(!targets(planCleanup(inventory()), 'local-branch').includes('claude/old2'), 'a dirty worktree keeps its branch');
});

test('AC-5c this run\'s own cwd never makes the session worktree busy, while another busy worktree is skipped', () => {
  const inv = inventory({ mode: 'own' });
  // With process inspection available the collector sees this very run inside the launching worktree.
  const worktrees = inv.worktrees.map((wt) => (wt.path === inv.sessionWorktree ? { ...wt, busy: true } : wt));
  assert.deepEqual(targets(planCleanup({ ...inv, worktrees }), 'exit-worktree'), ['/repo/.claude/worktrees/pr134-s']);
  assert.equal(reasons(planCleanup({ ...inventory(), worktrees }))['/repo/.claude/worktrees/busy'], 'busy');
  assert.equal(reasons(planCleanup({ ...inventory(), worktrees }))['/repo/.claude/worktrees/pr134-s'], undefined);
});

test('AC-5c a plan stops when main is not local instead of calling merged heads unmerged', () => {
  for (const mode of ['own', 'stale']) assert.throws(() => planCleanup(inventory({ mode, main: M, mainMissing: true })), /main commit .* is not in the local repository/);
  assert.equal(planCleanup(inventory({ mode: 'none', mainMissing: true })).skip[0].reason, 'cleanup-not-requested');
});

test('AC-5d a worktree holding ignored files is kept, the session worktree included, and its scratch stays', () => {
  const inv = inventory({ mode: 'own' });
  const withIgnored = (path) => ({ ...inv, worktrees: inv.worktrees.map((wt) => (wt.path === path ? { ...wt, hasIgnored: true } : wt)) });
  const review = planCleanup(withIgnored('/tmp/claude-1000/pr134/review-r1'));
  assert.equal(reasons(review)['/tmp/claude-1000/pr134/review-r1'], 'ignored-files');
  assert.equal(reasons(review)['/tmp/claude-1000/pr134'], 'holds-skipped-worktree');
  const session = planCleanup(withIgnored(inv.sessionWorktree));
  assert.equal(reasons(session)[inv.sessionWorktree], 'ignored-files');
  assert.deepEqual(targets(session, 'exit-worktree'), [], 'ExitWorktree would delete them');
  assert.equal(reasons(planCleanup({ ...inv, worktrees: inv.worktrees.map((wt) => ({ ...wt, hasIgnored: null })) }))['/tmp/claude-1000/pr134/review-r1'], 'state-unknown');
  const removedFail = apply(planCleanup(inv), planCleanup(inv), inv, (item) => ({ kind: item.kind, target: item.target, exit: item.kind === 'worktree' ? 1 : 0 }));
  assert.equal(removedFail.find((item) => item.kind === 'scratch' && item.target === '/tmp/claude-1000/pr134').reason, 'holds-kept-worktree');
});

test('AC-5d ignored files other than caches and sandbox placeholders count; git failure is unknown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-merge-ignored-'));
  const git = (...args) => assert.equal(spawnSync('git', ['-C', dir, ...args]).status, 0, args.join(' '));
  try {
    git('init', '-q');
    writeFileSync(join(dir, '.gitignore'), '__pycache__/\n*.pyc\n.venv/\ntemp/\n.env\n');
    git('add', '.gitignore');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
    mkdirSync(join(dir, 'scripts/__pycache__'), { recursive: true });
    writeFileSync(join(dir, 'scripts/__pycache__/a.cpython-312.pyc'), '');
    mkdirSync(join(dir, '.venv'));
    writeFileSync(join(dir, '.venv/x'), '');
    assert.equal(ignoredOf(dir), false, 'caches alone do not keep a worktree');
    mkdirSync(join(dir, 'temp'));
    writeFileSync(join(dir, 'temp/draft.md'), 'work');
    assert.equal(ignoredOf(dir), true);
    rmSync(join(dir, 'temp'), { recursive: true });
    writeFileSync(join(dir, '.env'), 'X=1');
    assert.equal(ignoredOf(dir), true);
    assert.equal(ignoredOf(dir, () => ({ status: 128, stdout: '' })), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('AC-5a the remote head branch is deleted only at the merged head, under a lease on that SHA', () => {
  const moved = planCleanup(inventory({ mode: 'own', remoteHead: D }));
  assert.deepEqual(targets(moved, 'remote-branch'), []);
  assert.equal(reasons(moved)['claude/issue-129-image'], 'remote-moved');
  const item = planCleanup(inventory({ mode: 'own' })).remove.find((entry) => entry.kind === 'remote-branch');
  assert.ok(commandFor(item, inventory()).includes(`--force-with-lease=refs/heads/claude/issue-129-image:${H}`));
});

test('AC-5c without a process check an own pr<n> worktree is skipped; only the session worktree is known idle', () => {
  const hidden = planCleanup(inventory({ mode: 'own', processCheck: 'unavailable' }));
  assert.equal(reasons(hidden)['/tmp/claude-1000/pr134/review-r1'], 'process-check-unavailable');
  assert.equal(reasons(hidden)['/repo/.claude/worktrees/pr134-review'], 'process-check-unavailable');
  assert.deepEqual(targets(hidden, 'worktree'), []);
  assert.deepEqual(targets(hidden, 'scratch'), []);
  assert.deepEqual(targets(hidden, 'exit-worktree'), ['/repo/.claude/worktrees/pr134-s']);
});

test('AC-5d a session worktree or an omitted worktree inside scratch keeps the scratch directory', () => {
  const inv = inventory({ mode: 'own' });
  const fresh = planCleanup(inv);
  const ran = [];
  const exec = (item) => { ran.push(`${item.kind} ${item.target}`); return { kind: item.kind, target: item.target, exit: 0 }; };
  const omitted = apply({ ...fresh, remove: fresh.remove.filter((item) => item.kind !== 'worktree') }, fresh, inv, exec);
  assert.equal(omitted.find((item) => item.kind === 'scratch' && item.target === '/tmp/claude-1000/pr134').reason, 'holds-kept-worktree');
  const session = '/tmp/claude-1000/pr134/writer-r1';
  const inside = inventory({ mode: 'own', sessionWorktree: session, worktrees: [...inv.worktrees, { path: session, branch: 'pr134-w1', head: H, dirty: false }],
    scratch: [{ path: '/tmp/claude-1000/pr134', directory: true, entries: ['/tmp/claude-1000/pr134/review-r1', session] }] });
  const plan = planCleanup(inside);
  assert.ok(targets(plan, 'scratch').includes('/tmp/claude-1000/pr134'));
  const kept = apply(plan, plan, inside, exec);
  assert.equal(kept.find((item) => item.kind === 'scratch' && item.target === '/tmp/claude-1000/pr134').reason, 'holds-kept-worktree');
  assert.ok(!ran.includes('scratch /tmp/claude-1000/pr134'));
});

test('AC-5d a scratch directory goes only when it holds nothing but worktrees this run removes', () => {
  assert.deepEqual(targets(planCleanup(inventory({ mode: 'own' })), 'scratch'), ['/tmp/claude-1000/pr134']);
  const scratch = (overrides) => inventory({ mode: 'own', scratch: [{ path: '/tmp/claude-1000/pr134', directory: true, entries: [], ...overrides }] });
  // An owner's own files must survive a name match, whatever the directory is called.
  assert.equal(reasons(planCleanup(scratch({ entries: ['/tmp/claude-1000/pr134/notes.md'] })))['/tmp/claude-1000/pr134'], 'holds-other-files');
  assert.equal(reasons(planCleanup(scratch({ directory: false, entries: null })))['/tmp/claude-1000/pr134'], 'not-a-directory');
  assert.equal(reasons(planCleanup(scratch({ entries: null })))['/tmp/claude-1000/pr134'], 'state-unknown');
  assert.deepEqual(targets(planCleanup(scratch({})), 'scratch'), ['/tmp/claude-1000/pr134'], 'nothing of the owner\'s is left inside');
});

test('AC-5e a scratch directory is removed only while empty, so a file created after the plan survives', () => {
  const inv = inventory({ mode: 'own' });
  const root = mkdtempSync(join(tmpdir(), 'dev-merge-scratch-'));
  try {
    const empty = join(root, 'pr134-empty');
    mkdirSync(empty);
    assert.deepEqual(commandFor({ kind: 'scratch', target: empty }, inv), ['rmdir', empty]);
    const removed = execute({ kind: 'scratch', target: empty }, inv);
    assert.deepEqual([removed.exit, removed.command], [0, `rmdir ${empty}`]);
    assert.equal(existsSync(empty), false);
    // The owner writes into the directory after the inventory was taken: the removal must refuse, not delete it.
    const late = join(root, 'pr134-late');
    mkdirSync(late);
    writeFileSync(join(late, 'notes.md'), 'written after the plan');
    const kept = execute({ kind: 'scratch', target: late }, inv);
    assert.deepEqual([kept.exit, kept.reason], [null, 'holds-other-files']);
    assert.equal(readFileSync(join(late, 'notes.md'), 'utf8'), 'written after the plan');
    // The scratch directory was itself the worktree git already removed.
    assert.equal(execute({ kind: 'scratch', target: join(root, 'pr134-gone') }, inv).exit, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('AC-5d a refused apply leaves the owner one apply --plan line and no per-item command', () => {
  const plan = planCleanup(inventory({ mode: 'own' }));
  const text = renderCloseout({ ...closeoutInput(), cleanup: deniedResults(plan, '/tmp/s/cleanup/plan.json') });
  assert.ok(text.includes('| 🧹 worktree | `/tmp/claude-1000/pr134/review-r1` | ⛔ denied |'));
  // The owner reruns the installed helper by its absolute path; the plugin cache is not the checkout.
  assert.ok(text.includes(`\`\`\`bash\nnode ${fileURLToPath(new URL('./apply-cleanup.mjs', import.meta.url))} apply --plan /tmp/s/cleanup/plan.json\n\`\`\``));
  assert.ok(!/git (worktree remove|branch -D)/.test(text));
});

test('AC-5e removals are single argv commands; apply runs only what a fresh plan still contains; none removes nothing', () => {
  const inv = inventory({ mode: 'own' });
  const plan = planCleanup(inv);
  assert.deepEqual(commandFor({ kind: 'local-branch', target: 'pr134-w1' }, inv), ['git', 'branch', '-D', 'pr134-w1']);
  assert.deepEqual(commandFor({ kind: 'remote-branch', target: 'b' }, inv).slice(-3), [`https://github.com/${REPO}.git`, '--delete', 'b']);
  const fresh = { ...plan, remove: plan.remove.filter((item) => item.target !== 'pr134-w1') };
  const ran = [];
  const results = apply(plan, fresh, inv, (item) => { ran.push(item.target); return { kind: item.kind, target: item.target, exit: 0 }; });
  assert.ok(!ran.includes('pr134-w1'));
  assert.equal(results.find((item) => item.target === 'pr134-w1').reason, 'replanned-away');
  assert.ok(!ran.includes('/repo/.claude/worktrees/pr134-s'), 'the session worktree is left to ExitWorktree');
  const forged = { ...plan, remove: plan.remove.map((item) => (item.kind === 'remote-branch' ? { ...item, head: D } : item)) };
  const seen = [];
  apply(forged, plan, inv, (item) => { seen.push(item); return { kind: item.kind, target: item.target, exit: 0 }; });
  assert.ok(seen.every((item) => item.head !== D), 'a saved plan cannot change what a fresh plan runs, the lease included');
  assert.deepEqual(planCleanup(inventory({ mode: 'none' })).remove, []);
});

test('AC-5e a saved plan runs only in the repository and Git storage it was made for', () => {
  const inv = inventory({ mode: 'own' });
  const plan = planCleanup(inv);
  const ran = [];
  const exec = (item) => { ran.push(item); return { kind: item.kind, target: item.target, exit: 0 }; };
  for (const other of [inventory({ mode: 'own', repo: 'example-org/other-repo' }), inventory({ mode: 'own', commonDir: '/elsewhere/.git' })]) {
    assert.throws(() => apply(plan, planCleanup(other), other, exec), /not this checkout/);
  }
  const { repo, commonDir, ...unbound } = plan;
  assert.throws(() => apply(unbound, plan, inv, exec), /not this checkout/);
  assert.deepEqual(ran, [], 'nothing runs, the local and remote branches included');
  apply(plan, planCleanup(inventory({ mode: 'own', repo: REPO.toUpperCase() })), inventory({ mode: 'own', repo: REPO.toUpperCase() }), exec);
  assert.ok(ran.some((item) => item.kind === 'remote-branch') && ran.some((item) => item.kind === 'local-branch'));
});

test('AC-5 worktree porcelain parsing keeps branch, detached and locked state', () => {
  const parsed = parseWorktrees('worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /tmp/x\nHEAD def\ndetached\nlocked claude session\n');
  assert.deepEqual(parsed, [
    { path: '/repo', head: 'abc', branch: 'main', locked: false },
    { path: '/tmp/x', head: 'def', branch: null, locked: true },
  ]);
});

// ---------- AC-7 ----------

const closeoutInput = (overrides = {}) => ({
  repo: REPO, mode: 'closeout', pr: { number: 134 },
  merge: { sha: 'e0bb2b85902a644b5bbdd18ff6cb864770013e9f', parent: M, verified: true },
  gate: { head: H, reason: 'base-unchanged', evidence: { url: 'https://github.com/example-org/example-repo/pull/134#issuecomment-1' } },
  validation: ['`npm test` passed'],
  cleanup: [
    { kind: 'remote-branch', target: 'claude/x', exit: 0, command: 'git push … --delete claude/x' },
    { kind: 'local-branch', target: 'pr134-w1', exit: 'denied', command: 'git branch -D pr134-w1' },
  ],
  warnings: [{ code: 'no-discussion' }], ci: null, ...overrides,
});

test('AC-7a closeout carries the marker, Chinese sections and a warning section when targets are missing', () => {
  const text = renderCloseout(closeoutInput());
  assert.ok(text.startsWith(`<!-- dev-merge:closeout pr=134 head=${H} -->\n## Merge closeout\n`));
  for (const heading of ['### Merge checks', '### Review and validation', '### Cleanup', '### ⚠️ Warnings']) assert.ok(text.includes(heading), heading);
  assert.ok(text.includes('- no linked discussion found'), 'a warning code renders as text without its emoji');
  assert.ok(!/deploy/i.test(text), 'no deployment is reported');
  assert.ok(!text.includes('### Remaining work and handover'));
  assert.ok(renderCloseout(closeoutInput({ mode: 'handover', handover: ['run the migration first'] })).includes('### Remaining work and handover'));
  assert.ok(!renderCloseout(closeoutInput({ warnings: [] })).includes('Warnings'));
});

test('AC-7d the closeout follows the language of the PR body', () => {
  const zhBody = Object.values(ZH).filter((text) => typeof text === 'string').join(' ');
  const enBody = 'Fix the tracker parser so the next-steps heading is found, and add tests for both shapes.';
  assert.equal(detectLang(enBody), 'en');
  assert.equal(detectLang(zhBody), 'zh');
  assert.equal(detectLang(''), 'en');
  assert.equal(detectLang(`${enBody}\n\n\`\`\`\n${zhBody}\n\`\`\``), 'en', 'code blocks do not count');
  assert.equal(detectLang(`${enBody}\n\n~~~\n${zhBody}\n~~~\n`), 'en', 'a tilde fence is a code block too');
  assert.equal(detectLang(`${enBody}\n\n\`\`\`\`\n${zhBody}\n\`\`\`\`\n`), 'en', 'so is a longer backtick fence');
  assert.equal(detectLang(`${enBody}\n\n\`\`\`\n${zhBody}\n`), 'en', 'an unclosed fence hides the rest of the body');
  // Han characters outside the basic blocks are Chinese too, as the English-only validator reads them.
  assert.equal(detectLang('\u{20000}\u{20001}'), 'zh', 'supplementary ideographs count');
  assert.equal(detectLang('\uf900\uf901'), 'zh', 'compatibility ideographs count');
  // A caller can tell text without prose apart; the default answer stays 'en'.
  for (const bare of ['', '`code` https://example.com <!-- m -->', '```\n\u4e2d\u6587\n```']) assert.equal(detectLang(bare, null), null);
  assert.equal(detectLang(enBody, null), 'en');
  assert.equal(gate({ pr: pr({ body: zhBody }), main: B }).lang, 'zh');
  assert.equal(gate({ pr: pr({ body: enBody, isDraft: true }), main: B }).lang, 'en', 'a stop carries the language too');
  const zh = renderCloseout(closeoutInput({ lang: 'zh', mode: 'handover', handover: ['x'] }));
  for (const key of ['closeout.titleHandover', 'closeout.checks', 'closeout.validation', 'closeout.handover', 'closeout.cleanup', 'closeout.warnings']) assert.ok(zh.includes(ZH[key]), key);
  assert.ok(zh.includes(`| 🧹 ${ZH['kind.local-branch']} | \`pr134-w1\` | ${ZH['outcome.denied']} |`));
  assert.ok(zh.includes(ZH['warning.no-discussion'].replace(/^⚠️\s*/, '')));
  assert.equal(cleanupOutcome({ exit: null, reason: 'main-checkout' }, 'zh').mark, t('zh', 'outcome.skipped', { reason: ZH['reason.main-checkout'] }));
  assert.equal(cleanupOutcome({ exit: null, reason: 'kept by the owner' }).mark, '⏭️ skipped: kept by the owner', 'free-text reasons pass through');
  assert.equal(warningText({ code: 'tracker-ambiguous', label: 'area:core', issues: [71, 72] }), '⚠️ label `area:core` matches several tracking issues (#71, #72), skipped');
  assert.equal(warningText('⚠️ written by the agent', 'zh'), '⚠️ written by the agent');
});

test('AC-7d an unknown locale key or warning code renders instead of aborting the comment', () => {
  assert.equal(warningText({ code: 'future-warning' }, 'zh'), '⚠️ future-warning');
  assert.equal(t('zh', 'future.key'), 'future.key');
  assert.equal(t('fr', 'closeout.title'), LOCALES.en['closeout.title'], 'an unknown language falls back to English');
  assert.equal(renderCloseout(closeoutInput({ warnings: [{ code: 'future-warning' }] })).includes('- future-warning'), true);
});

test('AC-12c a dry-run draft after a gate stop says nothing was merged or posted', () => {
  const stopped = gate({ pr: { state: 'OPEN', isDraft: false, labels: [], mergeStateStatus: 'CLEAN', headRefOid: H, statusCheckRollup: [check()], comments: [], reviews: [] }, main: M });
  assert.equal(stopped.verdict, 'stop');
  const text = renderCloseout(closeoutInput({ dryRun: true, gate: stopped, merge: { sha: null, parent: M } }));
  assert.ok(text.startsWith(`<!-- dev-merge:closeout pr=134 head=${H} -->`));
  assert.ok(text.includes('⏳ dry-run preview: PR #134 is not merged'));
  assert.ok(text.includes('⛔ gate stopped: `no-review-evidence`') && text.includes('⛔ no review evidence for the current head') && text.includes('| Merge result | ⏳ not merged yet |'));
  assert.ok(!text.includes('was squash merged'));
});

test('AC-7b a rerun updates this login\'s marked comment instead of posting again', () => {
  const comments = [
    { id: 1, author: 'owner', body: '<!-- dev-merge:closeout pr=134 head=x -->\n## Merge closeout' },
    { id: 2, author: 'someone', body: '<!-- dev-merge:closeout pr=134 head=x -->' },
    { id: 3, author: 'owner', body: '<!-- dev-merge:closeout pr=1345 head=x -->' },
  ];
  assert.deepEqual(closeoutTarget(comments, 134, 'owner'), { ok: true, id: 1 });
  assert.deepEqual(closeoutTarget(comments, 9, 'owner'), { ok: true, id: null });
  assert.equal(closeoutTarget([comments[0], { ...comments[0], id: 4 }], 134, 'owner').ok, false);
  const snapshot = comments.map((c) => ({ ...c, author: { login: c.author } })); // `gh pr view --json comments` shape
  assert.deepEqual(closeoutTarget(snapshot, 134, 'owner'), { ok: true, id: 1 });
  const nodeIds = snapshot.map((c) => ({ ...c, id: `IC_kw${c.id}`, url: `https://github.com/example-org/example-repo/pull/134#issuecomment-66257958${c.id}` }));
  assert.deepEqual(closeoutTarget(nodeIds, 134, 'owner'), { ok: true, id: 662579581 });
  assert.equal(closeoutTarget([{ ...nodeIds[0], url: undefined }], 134, 'owner').reason, 'closeout-id');
});

test('AC-7c a denied deletion is never rendered as done and lands in the owner block', () => {
  const text = renderCloseout(closeoutInput());
  assert.ok(text.includes('| 🧹 remote branch | `claude/x` | ✅ done |'));
  assert.ok(text.includes('| 🧹 local branch | `pr134-w1` | ⛔ denied |'));
  assert.ok(text.includes('```bash\ngit branch -D pr134-w1\n```'));
  assert.equal(cleanupOutcome({ exit: null }).mark, '❓ unknown');
  assert.equal(cleanupOutcome({ exit: 1 }).owner, true);
  assert.equal(cleanupOutcome({ exit: null, reason: 'main-checkout' }).owner, false);
});

// ---------- AC-8 ----------

const NEXT_WAS = '\n| # | Step |\n| --- | --- |\n| 1 | a |\n\n';
const NEXT_BODY = `## Current work\n\n- x\n\n## Next steps\n${NEXT_WAS}## Open questions\n`;
const discovery = (overrides = {}) => ({
  repo: REPO,
  prBody: `Fix image display.\n\nRef #129\nCloses #75\nSee https://github.com/${REPO}/discussions/94 and #71`,
  closingIssues: [75], prLabels: ['area:core'],
  issueMeta: { 129: { labels: ['bug', 'area:core'] }, 75: { labels: ['story', 'area:core', 'area:infra'] } },
  tracking: [{ number: 71, labels: ['tracking', 'area:core'] }, { number: 126, labels: ['tracking', 'area:infra'] }],
  trackerBodies: { 71: NEXT_BODY }, args: {}, ...overrides,
});

test('terminal review items reach the closeout, guarded tracker edit and handover without a target', () => {
  const proposal = `https://github.com/${REPO}/pull/1#issuecomment-10`;
  const fix = `https://github.com/${REPO}/pull/1#issuecomment-11`;
  const rows = [
    '| Review item | Change or open proposal |',
    '|---|---|',
    `| Scope proposal [S1](${proposal}) | Preview \`a \\| b\`? |`,
    `| beyond-AC [B1](${fix}) | Unreadable input now exits with code 2. |`,
  ].join('\n');
  const comment = terminal();
  const input = { repo: REPO, pr: { number: 1 }, merge: { sha: M, parent: B, verified: true }, validation: ['`npm test` passed'] };
  const snapshot = () => gate({ pr: pr({ comments: [comment] }), ...contained });
  const control = renderCloseout({ ...input, gate: snapshot() });
  assert.equal(control, `<!-- dev-merge:closeout pr=1 head=${H} -->
## Merge closeout

As the owner asked in the current session, PR #1 was squash merged as [ccccccc](https://github.com/${REPO}/commit/${M}).

### Merge checks

| Item | Result |
| --- | --- |
| Reviewed head | [aaaaaaa](https://github.com/${REPO}/commit/${H}), [review evidence](${comment.url}) |
| base branch before the merge | [bbbbbbb](https://github.com/${REPO}/commit/${B}); base branch unchanged since the review |
| Merge result | ✅ parent and tree match the verified result |
| base branch CI | ❓ no run found (the base branch's workflows may be path-filtered; this merge may not have triggered any) |

### Review and validation

- \`npm test\` passed

### Cleanup

| Item | Target | Result |
| --- | --- | --- |
| 🧹 none | — | — |
`);
  comment.body += `\n| Scope proposal resolved [S2](${proposal}) | Owner declined. |\n| F002 | fixed-pending-review | — | Restores the accepted exit code. |\n`;
  assert.equal(renderCloseout({ ...input, gate: snapshot() }), control);
  comment.body = comment.body.replace('\nVerdict:', `\n\n${rows}\n\nVerdict:`);
  const gated = snapshot();
  assert.equal(gated.verdict, 'pass');
  const steps = `- [Scope proposal S1](${proposal}) — Preview \`a | b\`?\n- [beyond-AC B1](${fix}) — Unreadable input now exits with code 2.`;
  const nextSection = `### Next steps\n\n${steps}\n\n`;
  assert.equal(renderCloseout({ ...input, gate: gated }), control.replace('### Cleanup', nextSection + '### Cleanup'));
  assert.ok(renderReport({ ...input, gate: gated, next: ['Check the release.'] }).endsWith(`- Check the release.\n${steps}\n`));

  // The alternate approval transport carries the same original links, even without a review URL in gh's JSON.
  const signed = approval({ body: comment.body + '\n| Scope proposal S3 | Include drafts? |' });
  delete signed.url;
  const signedPr = pr({ comments: [], reviews: [signed] });
  assert.deepEqual(reviewEvidence(signedPr).items, gated.evidence.items, 'ignore the row without a source permalink');
  const formal = gate({ pr: signedPr, ...contained, mergeTree: { tree: T2 }, mainChanges: [] });
  assert.equal(formal.verdict, 'pass');
  assert.ok(renderCloseout({ ...input, gate: formal }).includes(nextSection));

  const discover = (options = {}) => discoverTargets(discovery({ gate: gated, ...options }));
  const [target] = discover().next;
  assert.equal(target.issue, 71);
  const { body } = applyEdits(NEXT_BODY, [target.reviewEdit]);
  assert.ok(body.includes(`| 1 | a |\n\n${steps}\n\n## Open questions`));
  assert.equal(discover({ trackerBodies: { 71: body } }).next[0].reviewEdit, undefined, 'retry preserves the list');
  assert.equal(applyEdits(NEXT_BODY.replace('1 | a', '1 | changed'), [target.reviewEdit]).reason, 'section-changed');
  const create = discover({ trackerBodies: { 71: '## Current work\n' } }).next[0].reviewEdit;
  assert.equal(create.create.content, steps);
  const explicit = discover({ args: { next: { issue: 71, comment: 3 } } }).next[0];
  assert.equal(explicit.reviewSteps.map(step => `- ${step}`).join('\n'), steps);

  const missing = discover({ tracking: [], args: { mode: 'handover' } });
  assert.deepEqual(missing.next, []);
  const handover = renderCloseout({ ...input, gate: gated, mode: 'handover', warnings: missing.warnings });
  assert.ok(handover.includes(nextSection));
  assert.ok(handover.includes('no next-steps target found'));
});

test('AC-8a issues come from PR-body keywords and closing references; args narrow but never drop what the PR closes', () => {
  assert.deepEqual(discoverTargets(discovery()).issues, [129, 75]);
  const narrowed = discoverTargets(discovery({ args: { issues: [5] } }));
  assert.deepEqual(narrowed.issues, [5, 75], 'the PR closes #75, so it is judged whatever the arguments say');
  assert.ok(narrowed.warnings.some((w) => w.code === 'issues-closed-added' && w.issues.join() === '75'));
  // A closing keyword naming a tracking issue is judged too instead of being filtered out with the trackers.
  assert.deepEqual(discoverTargets(discovery({ prBody: 'Closes #71', closingIssues: [] })).issues, [71]);
  assert.ok(discoverTargets(discovery({ prBody: '', closingIssues: [] })).warnings.some((w) => w.code === 'no-issue'));
});

test("AC-8a a reference to another repository is not this repository's issue, discussion or tracker", () => {
  assert.deepEqual(discoverTargets(discovery({ prBody: 'Closes other/project#7', closingIssues: [] })).issues, []);
  assert.deepEqual(discoverTargets(discovery({ prBody: `Closes ${REPO}#7`, closingIssues: [] })).issues, [7]);
  assert.deepEqual(discoverTargets(discovery({ prBody: `Closes ${REPO.toUpperCase()}#7`, closingIssues: [] })).issues, [7]);
  // A dot in a repository name is a literal, not a wildcard, so a look-alike repository is not this one.
  const lookAlike = discoverTargets(discovery({ repo: 'owner/a.b', prLabels: [], issueMeta: {},
    prBody: 'see https://github.com/owner/axb/discussions/9 and https://github.com/owner/axb/issues/126' }));
  assert.deepEqual(lookAlike.discussions, []);
  assert.deepEqual(lookAlike.trackers, []);
  assert.deepEqual(discoverTargets(discovery({ prBody: 'Ref other/project#7', closingIssues: [] })).issues, []);
  assert.deepEqual(discoverTargets(discovery({ prBody: `Ref ${REPO}#7`, closingIssues: [] })).issues, [7]);
  // A tracking issue the body mentions is a target whether or not the mention spells out this repository.
  const refTracker = (prBody) => discoverTargets(discovery({ prBody, prLabels: [], issueMeta: {}, closingIssues: [] }));
  const bareTracker = refTracker('Ref #71');
  assert.deepEqual(bareTracker.trackers, [71]);
  assert.deepEqual(bareTracker.next, [{ issue: 71, action: 'update', section: 'Next steps', was: NEXT_WAS }]);
  assert.deepEqual(refTracker(`Ref ${REPO.toUpperCase()}#71`), bareTracker, 'a qualified mention of this repository is the same tracker');
  assert.deepEqual(refTracker('Ref other/project#71').trackers, []);
  // GitHub reads a link case-insensitively, so a differently cased link to this repository is still local.
  const mixedCase = discoverTargets(discovery({ prLabels: [], issueMeta: {}, closingIssues: [],
    prBody: `see HTTPS://GitHub.com/${REPO.toUpperCase()}/discussions/94 and https://github.com/${REPO.toUpperCase()}/issues/71` }));
  assert.deepEqual(mixedCase.discussions, [94]);
  assert.deepEqual(mixedCase.trackers, [71]);
});

test('AC-8b discussions are the repository discussions the PR body links', () => {
  assert.deepEqual(discoverTargets(discovery()).discussions, [94]);
  assert.ok(discoverTargets(discovery({ prBody: 'Ref #129' })).warnings.some((w) => w.code === 'no-discussion'));
});

test('AC-8c trackers come from the body or one tracking issue per feat label; gaps and duplicates warn', () => {
  assert.deepEqual(discoverTargets(discovery()).trackers, [71]);
  assert.deepEqual(discoverTargets(discovery({ prBody: 'Ref #129', prLabels: [] })).trackers.sort(), [126, 71]);
  const doubled = discoverTargets(discovery({ prBody: 'Ref #129', tracking: [{ number: 71, labels: ['area:core'] }, { number: 72, labels: ['area:core'] }] }));
  assert.deepEqual(doubled.trackers, []);
  assert.ok(doubled.warnings.some((w) => w.code === 'tracker-ambiguous' && w.issues.join() === '71,72'));
  assert.ok(doubled.warnings.some((w) => w.code === 'no-tracker'));
  assert.deepEqual(discoverTargets(discovery({ args: { tracker: [96] } })).trackers, [96]);
  assert.deepEqual(discoverTargets(discovery({ prBody: `[tracker](https://github.com/${REPO}/issues/71)`, prLabels: [], issueMeta: {} })).trackers, [71]);
});

test('AC-8d next updates one next-steps heading, creates one when absent, skips duplicates', () => {
  assert.deepEqual(discoverTargets(discovery()).next, [{ issue: 71, action: 'update', section: 'Next steps', was: NEXT_WAS }]);
  assert.deepEqual(discoverTargets(discovery({ trackerBodies: { 71: '## Current work\n' } })).next, [{ issue: 71, action: 'create', section: 'Next steps' }]);
  // Headings of every locale count, so two in different languages are still a duplicate.
  assert.deepEqual(discoverTargets(discovery({ trackerBodies: { 71: `### ${ZH['next.headings'][0]}\n\n## Next steps\n` } })).next, []);
  assert.deepEqual(discoverTargets(discovery({ trackerBodies: { 71: `## ${ZH['next.headings'][1]}\n` } })).next, [{ issue: 71, action: 'update', section: ZH['next.headings'][1], was: '' }]);
  assert.deepEqual(discoverTargets(discovery({ trackerBodies: { 71: '```\n## Next steps\n```\n' } })).next[0].action, 'create');
  assert.deepEqual(discoverTargets(discovery({ args: { next: { issue: 71, comment: 9 } } })).next, [{ issue: 71, comment: 9, action: 'update' }]);
  const nested = '## Current work\n\n```md\n~~~\n## Next steps\n~~~\n```\n\nOwner notes.\n';
  assert.equal(discoverTargets(discovery({ trackerBodies: { 71: nested } })).next[0].action, 'create');
  const indented = '## Current work\n\n- x\n\n  ## Next steps\n\n| 1 | a |\n';
  assert.equal(discoverTargets(discovery({ trackerBodies: { 71: indented } })).next[0].section, 'Next steps');
  // A created heading is written into the tracker, so it follows the language of this run's comments.
  assert.deepEqual(discoverTargets(discovery({ lang: 'zh', trackerBodies: { 71: '## Current work\n' } })).next, [{ issue: 71, action: 'create', section: ZH['next.heading'] }]);
  const zhBody = `${ZH['closeout.checks']} ${ZH['reason.uncommitted-changes']}`;
  assert.equal(discoverTargets(discovery({ prBody: zhBody, trackerBodies: { 71: '## Current work\n' } })).next[0].section, ZH['next.heading'], 'without lang the PR body decides');
});

test('AC-8e / AC-15 a PR missing a linked issue\'s feat label warns', () => {
  const warnings = discoverTargets(discovery()).warnings;
  assert.ok(warnings.some((w) => w.code === 'feat-label-missing' && w.label === 'area:infra'));
});

// ---------- AC-10, AC-11 ----------

test('AC-10 CI is reported as observed, one entry per workflow, and never waited for', () => {
  assert.equal(renderCi([{ status: 'in_progress', url: 'u' }]), '🔄 in progress ([run log](u))');
  assert.equal(renderCi([{ workflowName: 'Tests', status: 'completed', conclusion: 'success', url: 'u' }]), 'Tests ✅ passed ([run log](u))');
  assert.equal(renderCi([{ status: 'completed', conclusion: 'failure', url: 'u' }]), '⛔ failed (failure) ([run log](u))');
  assert.equal(renderCi([{ status: 'completed', conclusion: 'cancelled', url: 'u', supersededBy: { status: 'completed', conclusion: 'success', url: 'v' } }]), '⏭️ superseded ([run log](u)), newer run: [success](v)');
  assert.equal(renderCi([{ workflowName: 'A', status: 'completed', conclusion: 'success' }, { workflowName: 'B', status: 'queued' }]), 'A ✅ passed; B 🔄 in progress');
  assert.equal(renderCi([{ status: 'completed', conclusion: 'success', url: 'u' }], 'zh'), t('zh', 'ci.success', { link: t('zh', 'ci.link', { url: 'u' }) }));
  for (const none of [null, []]) assert.ok(renderCi(none).startsWith('❓ no run found'));
});

test('AC-11 the report lists gaps and warnings first, then merge, links, owner commands and next steps', () => {
  const text = renderReport({ ...closeoutInput(), links: ['[closeout](u)'], next: ['dispatch part two'], gaps: [] });
  const order = ['## Delivery gaps and warnings', '## Merge', '## Links', '## For the owner to run', '## Next steps'].map((h) => text.indexOf(h));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((index) => index >= 0));
  assert.ok(text.includes('🧹 local branch `pr134-w1` not finished'));
  assert.ok(text.includes('- ⚠️ no linked discussion found'));
  assert.ok(text.includes('git branch -D pr134-w1'));
});

// ---------- CLI ----------

const SCRIPT = fileURLToPath(new URL('./check-merge.mjs', import.meta.url));

test('the edit alias names the merge script in its usage', () => {
  const result = spawnSync(process.execPath, [SCRIPT, 'edit', '--bad-flag'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stderr.trimEnd(), 'Usage: node check-merge.mjs edit --input FILE.json [--out FILE]');
});

test('edit and the shared CLI produce the same decisions, exit codes and output file', (t) => {
  const shared = fileURLToPath(new URL('../../../scripts/edit-body.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'edit-body-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inputFile = join(dir, 'input.json');
  const out = join(dir, 'out.json');
  const settingsFile = join(dir, 'settings.json');
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
[ "$*" = "api repos/example-org/example-repo/issues/7" ] || exit 1
echo '{"body":"original","updated_at":"t"}'
`, { mode: 0o755 });
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH, DEV_SKILLS_CONFIG: settingsFile };
  const expected = { ok: true, status: 'planned', attempts: 1, body: 'revised', before: 'original' };
  for (const prefix of [[shared], [SCRIPT, 'edit']]) {
    const run = (...flags) => spawnSync(process.execPath, [...prefix, '--input', inputFile, ...flags], { encoding: 'utf8', env });
    const input = { repo: REPO, issue: 7, dryRun: true, edits: [{ find: 'original', replace: 'revised' }] };
    writeFileSync(settingsFile, '{}');
    writeFileSync(inputFile, JSON.stringify(input));
    let result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected);
    result = run('--out', out);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, out, status: 'planned' });
    assert.equal(readFileSync(out, 'utf8'), JSON.stringify(expected, null, 2) + '\n');
    rmSync(out);
    input.edits[0].find = 'missing';
    writeFileSync(inputFile, JSON.stringify(input));
    result = run();
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stdout), { ok: false, reason: 'anchor-missing', detail: 'missing' });
    writeFileSync(settingsFile, '{"unknown": {}}');
    assert.equal(run().status, 2, 'invalid settings stop the edit');
    writeFileSync(settingsFile, '{}');
    writeFileSync(inputFile, 'invalid json');
    assert.equal(run().status, 2, 'invalid input fails before the edit');
  }
});

function cli(command, input) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-merge-cli-'));
  try {
    writeFileSync(join(dir, 'input.json'), JSON.stringify(input));
    const result = spawnSync(process.execPath, [SCRIPT, command, '--input', join(dir, 'input.json')], { encoding: 'utf8' });
    return { status: result.status, json: JSON.parse(result.stdout || '{}') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('AC-3 the gate exits 0 on every verdict the procedure continues on and 1 only on a stop', () => {
  const moved = { pr: pr(), ...contained, main: M, plugins: noPlugins(M) };
  const cases = [['pass', { pr: pr(), ...contained }], ['collect', moved],
    ['verify', { ...moved, mergeTree: { conflict: false, tree: T2 }, mainChanges: ['server/x.ts'] }]];
  for (const [verdict, input] of cases) {
    const result = cli('gate', input);
    assert.deepEqual([result.json.verdict, result.status], [verdict, 0], verdict);
  }
  const stopped = cli('gate', { pr: pr({ isDraft: true }), ...contained });
  assert.deepEqual([stopped.json.verdict, stopped.json.reason, stopped.status], ['stop', 'draft', 1]);
  assert.equal(cli('nonsense', {}).status, 2, 'a check that did not run exits 2');
});

// ---------- #87: rebuildable output, repository patterns and scratch moves ----------

const MOVED = '/tmp/s/cleanup/moved';
const REVIEW = '/tmp/claude-1000/pr134/review-r1';
const quiet = () => {};
/** The own-mode plan once the review worktree's ignored entries were classified as `found`. */
const planFor = (found) => planCleanup(inventory({ mode: 'own', moveRoot: MOVED,
  worktrees: inventory().worktrees.map((wt) => (wt.path === REVIEW ? { ...wt, hasIgnored: found && found.keep, scratchEntries: found?.scratch ?? [] } : wt)) }));

test('#87 AC-1a-e AC-6a AC-6b AC-6e-g every fixture is classified and planned as removable, kept or moved-then-removed', () => {
  const { root, repo, head } = tempRepo('dev-merge-87-');
  try {
    for (const fixture of IGNORED_FIXTURES) {
      populate(repo, repo, fixture);
      const found = ignoredEntries(repo, undefined, listsFrom(fixture.env ?? {}, quiet));
      git(repo, 'reset', '-q', '--hard', head); // drops a fixture's committed links
      clear(repo);
      const plan = planFor(found);
      if (fixture.expect === 'kept') {
        assert.equal(found.keep, true, fixture.name);
        assert.equal(reasons(plan)[REVIEW], 'ignored-files', fixture.name);
        continue;
      }
      assert.deepEqual(found, { keep: false, scratch: fixture.scratch ?? [] }, fixture.name);
      assert.ok(targets(plan, 'worktree').includes(REVIEW), fixture.name);
      const moves = (fixture.scratch ?? []).map((entry) => entry.replace(/\/$/, ''));
      assert.deepEqual(plan.remove.filter((item) => item.kind === 'move').map((item) => [item.target, item.destination, item.worktree]),
        moves.map((path) => [`${REVIEW}/${path}`, `${MOVED}/review-r1/${path}`, REVIEW]), fixture.name);
    }
    assert.equal(ignoredEntries(repo, () => ({ status: 128, stdout: '' })), null, 'AC-1e git status failed');
    populate(repo, repo, { exclude: ['dist/'], files: ['dist/x.js'] });
    const noIndex = (cmd, args) => (args.includes('ls-files') ? { status: 128, stdout: '' } : spawnSync(cmd, args, { encoding: 'utf8' }));
    assert.equal(ignoredEntries(repo, noIndex, listsFrom({}, quiet)), null, 'D2 an unreadable index leaves committed links unknown');
    clear(repo);
    assert.equal(reasons(planFor(null))[REVIEW], 'state-unknown', 'AC-1e');
    // Without the plan directory a move has nowhere to go, so the worktree stays as before.
    assert.equal(reasons(planCleanup(inventory({ mode: 'own', worktrees: inventory().worktrees.map((wt) => (wt.path === REVIEW ? { ...wt, scratchEntries: ['.local/'] } : wt)) })))[REVIEW], 'ignored-files');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#87 AC-1f AC-6h SKILL.md step 5 names every built-in entry, both variables and the protected names', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const [from, to] = [skill.indexOf('5. **Merge, verify, clean up.**'), skill.indexOf('6. **Closeout comment')];
  assert.ok(from > 0 && to > from);
  for (const entry of [...REBUILDABLE, ...SCRATCH, ...PROTECTED, 'DEV_MERGE_REBUILDABLE', 'DEV_MERGE_SCRATCH']) assert.ok(skill.slice(from, to).includes(`\`${entry}\``), entry);
});

test('#87 AC-6c entries are comma-separated and trimmed, match whole segments at any depth; `/` names a directory, `*` stays in one segment', () => {
  const lists = listsFrom({ DEV_MERGE_REBUILDABLE: ' out/ ,gen/out/,  cache-*,*.log ' }, quiet);
  const [out, genOut, cache, log] = lists.rebuildable;
  assert.deepEqual(lists.rebuildable.map((p) => p.text), ['out/', 'gen/out/', 'cache-*', '*.log']);
  const cases = [
    [out, 'out/', true], [out, 'pkg/out/', true], [out, 'out/x.js', true], [out, 'out', false], [out, 'output/', false], [out, 'my.out/', false],
    [genOut, 'a/gen/out/', true], [genOut, 'gen/out/x', true], [genOut, 'gen/x/out/', false], [genOut, 'out/', false],
    [cache, 'cache-v1/', true], [cache, 'x/cache-', true], [cache, 'mycache-1', false],
    [log, 'logs/run.log', true], [log, 'run.log.gz', false],
  ];
  for (const [p, entry, expected] of cases) assert.equal(matches(p, entry), expected, `${p.text} ~ ${entry}`);
});

test('#87 AC-6d a refused entry is skipped with one warning naming the variable and the entry; the others still apply', () => {
  const warnings = [];
  const refused = ['', '/x', 'a/../b', '**/x', '!x', 'a\\b', '*', '*/', 'a/*/'];
  const lists = listsFrom({ DEV_MERGE_SCRATCH: ['notes/', ...refused, '*.tmp'].join(',') }, (line) => warnings.push(line));
  assert.deepEqual(lists.scratch.map((p) => p.text), ['notes/', '*.tmp']);
  assert.equal(warnings.length, refused.length);
  refused.forEach((entry, i) => assert.ok(warnings[i].includes('DEV_MERGE_SCRATCH') && warnings[i].includes(JSON.stringify(entry)), warnings[i]));
  assert.deepEqual(listsFrom({ DEV_MERGE_REBUILDABLE: '  ' }, (line) => warnings.push(line)), { rebuildable: [], scratch: [] });
  assert.equal(warnings.length, refused.length, 'AC-6g an unset or empty variable warns nothing');
});

const APPLY = fileURLToPath(new URL('./apply-cleanup.mjs', import.meta.url));
/** A merged review worktree of PR 134 under a temporary scratch root, classified from its real files, with its plan. */
function scratchRun({ files = ['.local/notes.md', 'dist/x.js'], exclude = ['.local/', 'dist/'], session = false } = {}) {
  const { root, repo, head } = tempRepo('dev-merge-87-move-');
  const wt = join(root, 'pr134', 'review-r1');
  git(repo, 'worktree', 'add', '-q', '--detach', wt, head);
  populate(repo, wt, { exclude, files });
  const found = ignoredEntries(wt, undefined, listsFrom({}, quiet));
  const inv = { mode: 'own', repo: REPO, commonDir: join(repo, '.git'), defaultBranch: 'main', mainCheckout: repo, sessionWorktree: session ? wt : null,
    scratchRoot: root, processCheck: 'ok', remoteHead: null, prsByName: {}, prsByHead: {}, branches: [], scratch: [], moveRoot: join(root, 's', 'cleanup', 'moved'),
    pr: { number: 134, state: 'MERGED', headRefName: 'claude/x', headRefOid: head, sameRepo: true },
    worktrees: [{ path: repo, branch: 'main', head, dirty: false },
      { path: wt, branch: null, head, dirty: dirtyOf(wt), hasIgnored: found.keep, scratchEntries: found.scratch, containedInPr: true }] };
  // Every Git command runs in the temporary repository, never in this checkout.
  const sh = (cmd, args) => spawnSync(cmd, args, { cwd: repo, encoding: 'utf8' });
  return { root, repo, wt, inv, sh, plan: planCleanup(inv), source: join(wt, '.local'), destination: join(inv.moveRoot, 'review-r1', '.local') };
}
const byKind = (results, kind) => results.find((item) => item.kind === kind);

test('#87 AC-7a .local/ is renamed into the plan directory before the worktree is removed without --force', () => {
  const run = scratchRun();
  try {
    assert.deepEqual(run.plan.remove.map((item) => item.kind), ['move', 'worktree']);
    const results = apply(run.plan, run.plan, run.inv, (item, inv) => execute(item, inv, run.sh));
    assert.deepEqual(results.slice(0, 2).map((item) => [item.kind, item.exit]), [['move', 0], ['worktree', 0]], 'results list the move before the removal');
    assert.deepEqual([results[0].target, results[0].destination], [run.source, run.destination]);
    assert.equal(results[1].command, `git worktree remove ${run.wt}`);
    assert.deepEqual(readdirSync(run.destination), ['notes.md']);
    assert.equal(readFileSync(join(run.destination, 'notes.md'), 'utf8'), '.local/notes.md\n');
    assert.equal(existsSync(run.wt), false, 'dist/ went with the worktree');
    assert.ok(!git(run.repo, 'worktree', 'list', '--porcelain').includes(run.wt));
  } finally { rmSync(run.root, { recursive: true, force: true }); }
});

test('#87 AC-7b AC-7c an existing destination or a failed rename moves and deletes nothing and keeps the worktree', () => {
  const run = scratchRun();
  try {
    mkdirSync(run.destination, { recursive: true });
    const taken = apply(run.plan, run.plan, run.inv, (item, inv) => execute(item, inv, run.sh));
    assert.deepEqual([byKind(taken, 'move').exit, byKind(taken, 'move').reason], [null, 'scratch-destination-exists']);
    assert.deepEqual([byKind(taken, 'worktree').exit, byKind(taken, 'worktree').reason], [null, 'scratch-destination-exists']);
    assert.deepEqual(readdirSync(run.destination), [], 'an empty destination is not replaced');
    rmSync(join(run.inv.moveRoot), { recursive: true });
    const exdev = () => { throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }); };
    const failed = apply(run.plan, run.plan, run.inv, (item, inv) => execute(item, inv, run.sh, exdev));
    assert.deepEqual([byKind(failed, 'move').exit, byKind(failed, 'move').reason, byKind(failed, 'move').command],
      ['EXDEV', 'scratch-move-failed', `mv ${run.source} ${run.destination}`]);
    assert.deepEqual([byKind(failed, 'worktree').exit, byKind(failed, 'worktree').reason], [null, 'scratch-move-failed']);
    assert.ok(renderCloseout(closeoutInput({ cleanup: failed })).includes(`\`\`\`bash\nmv ${run.source} ${run.destination}\n\`\`\``), 'the owner gets the mv');
    assert.equal(readFileSync(join(run.source, 'notes.md'), 'utf8'), '.local/notes.md\n');
    assert.ok(existsSync(join(run.wt, 'dist/x.js')) && git(run.repo, 'worktree', 'list', '--porcelain').includes(run.wt));
  } finally { rmSync(run.root, { recursive: true, force: true }); }
});

test('#87 AC-7d after a successful move a failed removal keeps the scratch at its destination, and the closeout names both', () => {
  const run = scratchRun();
  try {
    const refuse = (cmd, args) => (args[0] === 'worktree' ? { status: 1, stdout: '', stderr: 'refused by the sandbox' } : run.sh(cmd, args));
    const results = apply(run.plan, run.plan, run.inv, (item, inv) => execute(item, inv, refuse));
    assert.deepEqual([byKind(results, 'move').exit, byKind(results, 'worktree').exit], [0, 1]);
    assert.deepEqual(readdirSync(run.destination), ['notes.md']);
    const text = renderCloseout(closeoutInput({ cleanup: results }));
    assert.ok(text.includes(`| 🧹 scratch move | \`${run.source}\` to \`${run.destination}\` | ✅ done |`));
    assert.ok(text.includes(`| 🧹 worktree | \`${run.wt}\` | ⛔ failed (exit 1) |`) && text.includes(`git worktree remove ${run.wt}`));
  } finally { rmSync(run.root, { recursive: true, force: true }); }
});

test('#87 AC-7e a dry-run plans the move and moves, removes and creates nothing', () => {
  const run = scratchRun();
  try {
    assert.equal(byKind(run.plan.remove, 'move').destination, run.destination);
    const file = join(run.root, 's', 'dry', 'plan.json');
    mkdirSync(join(run.root, 's', 'dry'), { recursive: true });
    writeFileSync(file, JSON.stringify({ pr: 134, mode: 'own', dryRun: true, ...run.plan }));
    const result = spawnSync(process.execPath, [APPLY, 'apply', '--plan', file], { cwd: run.repo, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /a dry-run plan is never applied/);
    assert.equal(existsSync(run.inv.moveRoot), false);
    assert.ok(existsSync(join(run.source, 'notes.md')) && existsSync(join(run.wt, 'dist/x.js')));
    const draft = renderCloseout(closeoutInput({ dryRun: true, cleanup: run.plan.remove.map((item) => ({ ...item, exit: null, reason: 'dry-run-planned' })) }));
    assert.ok(draft.includes(`\`${run.source}\` to \`${run.destination}\` | ⏭️ skipped: dry-run: planned removal |`));
  } finally { rmSync(run.root, { recursive: true, force: true }); }
});

test('#87 AC-7f the session worktree\'s scratch moves in apply, before the ExitWorktree step; .env still keeps it', () => {
  const run = scratchRun({ session: true });
  const env = scratchRun({ session: true, files: ['.env'], exclude: ['.env'] });
  try {
    assert.deepEqual(run.plan.remove.map((item) => item.kind), ['move', 'exit-worktree']);
    const results = apply(run.plan, run.plan, run.inv, (item, inv) => execute(item, inv, run.sh));
    assert.deepEqual(results.slice(0, 2).map((item) => [item.kind, item.exit, item.reason]), [['move', 0, undefined], ['exit-worktree', null, 'exit-worktree']]);
    assert.deepEqual(readdirSync(run.destination), ['notes.md']);
    assert.equal(reasons(env.plan)[env.wt], 'ignored-files');
    assert.deepEqual(env.plan.remove, []);
  } finally { for (const each of [run, env]) rmSync(each.root, { recursive: true, force: true }); }
});

test('#87 AC-7g the closeout lists each move with its source and destination in English and Chinese', () => {
  const move = { kind: 'move', target: '/w/pr134/review-r1/.local', destination: '/s/cleanup/moved/review-r1/.local', worktree: '/w/pr134/review-r1' };
  const cleanup = [{ ...move, exit: 0, command: 'mv …' }, { ...move, target: '/w/pr134/check/.local', exit: null, reason: 'scratch-destination-exists' }];
  const en = renderCloseout(closeoutInput({ cleanup }));
  assert.ok(en.includes('| 🧹 scratch move | `/w/pr134/review-r1/.local` to `/s/cleanup/moved/review-r1/.local` | ✅ done |'));
  assert.ok(en.includes('⏭️ skipped: the move destination already exists'));
  const zh = renderCloseout(closeoutInput({ lang: 'zh', cleanup }));
  assert.ok(zh.includes(`| 🧹 ${ZH['kind.move']} | \`/w/pr134/review-r1/.local\` 移至 \`/s/cleanup/moved/review-r1/.local\` | ${ZH['outcome.done']} |`));
  assert.ok(zh.includes(ZH['reason.scratch-destination-exists']) && ZH['reason.scratch-move-failed'] && LOCALES.en['reason.scratch-move-failed']);
});

test('#87 AC-7h a move only one plan lists is not run, and neither is its worktree\'s removal', () => {
  const run = scratchRun();
  try {
    const ran = [];
    const exec = (item) => { ran.push(`${item.kind} ${item.target}`); return { kind: item.kind, target: item.target, exit: 0 }; };
    const noMove = { ...run.plan, remove: run.plan.remove.filter((item) => item.kind !== 'move') };
    const freshOnly = apply(noMove, run.plan, run.inv, exec);
    assert.equal(byKind(freshOnly, 'move').reason, 'not-in-saved-plan');
    assert.deepEqual([byKind(freshOnly, 'worktree').exit, byKind(freshOnly, 'worktree').reason], [null, 'not-in-saved-plan']);
    const savedOnly = apply(run.plan, noMove, run.inv, exec);
    assert.equal(savedOnly.find((item) => item.kind === 'move' && item.reason === 'replanned-away').target, run.source);
    const noWorktree = { ...run.plan, remove: run.plan.remove.filter((item) => item.kind !== 'worktree') };
    assert.equal(byKind(apply(noWorktree, run.plan, run.inv, exec), 'move').reason, 'not-in-saved-plan', 'a move runs only for a worktree both plans remove');
    assert.ok(!ran.some((line) => line.startsWith('move ')));
    assert.ok(existsSync(join(run.source, 'notes.md')));
  } finally { rmSync(run.root, { recursive: true, force: true }); }
});

test('#87 D3 scratch below a rebuildable directory is moved out before the worktree and the directory go', () => {
  const run = scratchRun({ files: ['dist/x.js', 'dist/.local/notes.md'], exclude: ['dist/'] });
  try {
    const [source, destination] = [join(run.wt, 'dist', '.local'), join(run.inv.moveRoot, 'review-r1', 'dist', '.local')];
    assert.deepEqual(run.plan.remove.map((item) => [item.kind, item.target, item.destination]), [['move', source, destination], ['worktree', run.wt, undefined]]);
    const results = apply(run.plan, run.plan, run.inv, (item, inv) => execute(item, inv, run.sh));
    assert.deepEqual(results.slice(0, 2).map((item) => [item.kind, item.exit]), [['move', 0], ['worktree', 0]]);
    assert.equal(readFileSync(join(destination, 'notes.md'), 'utf8'), 'dist/.local/notes.md\n');
    assert.equal(existsSync(run.wt), false);
  } finally { rmSync(run.root, { recursive: true, force: true }); }
});

test('#87 a move that did not run keeps its destination in the results and in both closeout languages', () => {
  const run = scratchRun();
  try {
    const exec = (item) => ({ kind: item.kind, target: item.target, exit: 0 });
    const noWorktree = { ...run.plan, remove: run.plan.remove.filter((item) => item.kind !== 'worktree') };
    const noMove = { ...run.plan, remove: run.plan.remove.filter((item) => item.kind !== 'move') };
    const unrun = [...deniedResults(run.plan, '/tmp/s/cleanup/plan.json'), ...apply(noWorktree, run.plan, run.inv, exec), ...apply(run.plan, noMove, run.inv, exec)]
      .filter((item) => item.kind === 'move');
    assert.deepEqual(unrun.map((item) => [item.exit, item.reason, item.destination]),
      [['denied', undefined, run.destination], [null, 'not-in-saved-plan', run.destination], [null, 'replanned-away', run.destination]]);
    for (const lang of ['en', 'zh']) {
      const text = renderCloseout(closeoutInput({ lang, cleanup: unrun }));
      assert.ok(!text.includes('{destination}') && text.includes(run.destination), lang);
    }
  } finally { rmSync(run.root, { recursive: true, force: true }); }
});

// ---------- #123: dev-review-pr's worktree names under cleanup=own ----------

const writerPath = '/repo/.claude/worktrees/pr134-writer';
const detachedWorktree = (path, fields = {}) => ({ path, branch: null, head: H, dirty: false, ...fields });
const ownPlanWith = (added, overrides = {}) => planCleanup(inventory({
  mode: 'own', worktrees: [...inventory().worktrees, ...added], ...overrides,
}));

test('#123 AC-2 case 1 removes the writer at the PR head', () => {
  const plan = ownPlanWith([detachedWorktree(writerPath)]);
  assert.ok(targets(plan, 'worktree').includes(writerPath));
});

test('#123 AC-2 case 2 removes the check worktree at an earlier reviewed head', () => {
  const path = '/repo/.claude/worktrees/pr134-check';
  const plan = ownPlanWith([detachedWorktree(path, { head: B, containedInPr: true })]);
  assert.ok(targets(plan, 'worktree').includes(path));
});

test('#123 AC-2 case 3 removes both review worktrees', () => {
  const path = '/repo/.claude/worktrees/pr134-review-2';
  const plan = ownPlanWith([detachedWorktree(path)]);
  const removals = targets(plan, 'worktree');
  assert.ok(removals.includes('/repo/.claude/worktrees/pr134-review'));
  assert.ok(removals.includes(path));
});

test('#123 AC-2 case 4 moves writer scratch before removing the worktree', () => {
  const plan = ownPlanWith([detachedWorktree(writerPath, { scratchEntries: ['.local/'] })], { moveRoot: MOVED });
  const move = plan.remove.findIndex((item) => item.kind === 'move' && item.worktree === writerPath
    && item.target === `${writerPath}/.local` && item.destination === `${MOVED}/pr134-writer/.local`);
  const removal = plan.remove.findIndex((item) => item.kind === 'worktree' && item.target === writerPath);
  assert.ok(move >= 0, 'the writer has a scratch move to the planned destination');
  assert.ok(removal > move, 'the writer removal follows the scratch move');
});

test('#123 AC-4 case 2 ignores other PR and session worktree paths', () => {
  const paths = [
    '/repo/.claude/worktrees/pr1345-writer',
    '/repo/.claude/worktrees/gm-pr134-writer',
    '/tmp/claude-1000/dev-review-pr/gm-pr134/writer',
    '/cache/dev-review-pr/gm-pr134/writer',
  ];
  const plan = ownPlanWith(paths.map((path) => detachedWorktree(path)));
  for (const path of paths) {
    assert.ok(!plan.remove.some((item) => item.target === path || item.worktree === path), path);
    assert.ok(!plan.skip.some((item) => item.target === path), path);
  }
});

test('#123 AC-4 case 3 keeps the writer with the reason for each guard', () => {
  const cases = [
    ['dirty writer', { worktree: { dirty: true } }, 'uncommitted-changes'],
    ['unknown dirty state', { worktree: { dirty: null } }, 'state-unknown'],
    ['locked writer', { worktree: { locked: true } }, 'locked'],
    ['kept ignored files', { worktree: { hasIgnored: true } }, 'ignored-files'],
    ['scratch without a move root', { worktree: { scratchEntries: ['.local/'] } }, 'ignored-files'],
    ['unmerged head', { worktree: { head: B } }, 'unmerged-commits'],
    ['unavailable process check', { inventory: { processCheck: 'unavailable' } }, 'process-check-unavailable'],
    ['busy writer', { worktree: { busy: true } }, 'busy'],
  ];
  for (const [label, change, reason] of cases) {
    const plan = ownPlanWith([detachedWorktree(writerPath, change.worktree)], change.inventory);
    assert.equal(reasons(plan)[writerPath], reason, label);
    assert.ok(!targets(plan, 'worktree').includes(writerPath), label);
  }
});

// ---------- #314: review run directories of the merged PR ----------

function reviewFixture(ctx) {
  const { root, repo } = tempRepo('dev-merge-run-');
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const folders = [join(root, 'tmp'), join(root, 'other')];
  const [r1, r2] = folders.map((folder, i) => join(folder, 'dev-review-pr', 'r' + (i + 1)));
  const inv = inventory({ mode: 'own', mainCheckout: repo, commonDir: join(repo, '.git'), sessionWorktree: null,
    worktrees: [detachedWorktree(repo)], branches: [], scratch: [], remoteHead: null });
  const worktree = (name) => join(repo, '.claude/worktrees', name);
  const record = (path, name = 'review', fields = {}) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, name + '.record.json'), JSON.stringify({ worktree: worktree('pr134-review'), run_id: basename(path), ...fields }));
  };
  const usage = { cwds: [], paths: [], commands: [] };
  const gather = (used = usage) => ({ ...inv, runDirs: reviewRuns(inv, used, folders) });
  const plan = (used) => planCleanup(gather(used));
  const sh = (cmd, args) => spawnSync(cmd, args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  // Pass the same plan twice to exercise the last check even when a change escaped the fresh inventory.
  const run = (saved, fresh = saved, options = {}) => apply(saved, fresh, inv,
    (item) => execute(item, inv, sh, renameSync, { inspect: () => usage, ...options }));
  return { root, repo, folders, r1, r2, inv, worktree, record, usage, gather, plan, run };
}

function twoRuns(ctx) {
  const f = reviewFixture(ctx);
  f.record(f.r1);
  f.record(f.r1, 'writer', { worktree: f.worktree('pr134-writer') });
  writeFileSync(join(f.r1, 'r1.meta.json'), '{}');
  writeFileSync(join(f.r1, 'r1.record.json.bak'), '{}');
  writeFileSync(join(f.r1, 'draft.md'), 'draft');
  mkdirSync(join(f.r1, 'snapshots'));
  writeFileSync(join(f.r1, 'snapshots', 'pr.json'), '{}');
  f.record(f.r2, 'review', { worktree: f.worktree('pr134-review-2') });
  return f;
}

const runResults = (items) => items.filter((item) => item.kind === 'run-dir');

function assertKept(items, path, reason) {
  const matches = runResults(items).filter((item) => item.target === path);
  assert.deepEqual(matches.map((item) => [item.exit, item.reason]), [[null, reason]]);
  assert.ok(lstatSync(path));
  for (const lang of ['en', 'zh']) {
    const text = renderCloseout(closeoutInput({ lang, cleanup: items }));
    const words = LOCALES[lang]['reason.' + reason];
    assert.ok(words && LOCALES[lang]['kind.run-dir']);
    assert.ok(text.includes('| 🧹 ' + LOCALES[lang]['kind.run-dir'] + ' | `' + path + '` | ' + t(lang, 'outcome.skipped', { reason: words }) + ' |'));
  }
}

function keptInPlan(f, path, reason, used) {
  const plan = f.plan(used);
  assert.equal(reasons(plan)[path], reason);
  assert.ok(!targets(plan, 'run-dir').includes(path));
  assertKept(f.run(plan), path, reason);
}

test('#314 AC-1 case 1 own removes both runs with drafts and subdirectories and reports each once', (ctx) => {
  const { r1, r2, plan, run } = twoRuns(ctx);
  const saved = plan();
  assert.deepEqual(targets(saved, 'run-dir'), [r1, r2]);
  const results = run(saved, plan());
  assert.deepEqual(runResults(results).map((item) => [item.target, item.exit]), [[r1, 0], [r2, 0]]);
  for (const path of [r1, r2]) assert.ok(!existsSync(path));
  for (const lang of ['en', 'zh']) {
    const text = renderCloseout(closeoutInput({ lang, cleanup: results }));
    const kind = lang === 'en' ? 'review run directory' : ZH['kind.run-dir'];
    const rows = text.split('\n').filter((line) => line.includes('| 🧹 ' + kind + ' |'));
    assert.deepEqual(rows, [r1, r2].map((path) => '| 🧹 ' + kind + ' | `' + path + '` | ' + LOCALES[lang]['outcome.done'] + ' |'));
  }
});

test('#314 AC-1 case 1 own removes a run containing a file with an invalid UTF-8 name', (ctx) => {
  const { r1, record, plan, run } = reviewFixture(ctx);
  record(r1);
  writeFileSync(Buffer.concat([Buffer.from(r1 + '/'), Buffer.from([0xff])]), 'draft');
  assert.equal(run(plan()).find((item) => item.target === r1).exit, 0);
  assert.ok(!existsSync(r1));
});

test('#314 AC-1 case 2 stale includes the same two runs', (ctx) => {
  const { r1, r2, inv, plan } = twoRuns(ctx);
  inv.mode = 'stale';
  assert.deepEqual(targets(plan(), 'run-dir'), [r1, r2]);
});

test('#314 AC-1 cases 1 and 2 plan collects the run through a linked TMPDIR in own and stale', (ctx) => {
  const { root, repo, folders, r1, record } = reviewFixture(ctx);
  record(r1);
  symlinkSync(folders[0], folders[1]);
  const head = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(root, 'gh'), `#!/bin/sh
case "$*" in
  "repo view "*nameWithOwner*) echo '${REPO}' ;;
  "repo view "*defaultBranchRef*) echo main ;;
  "pr view 134 "*) echo '{"number":134,"state":"MERGED","headRefName":"topic","headRefOid":"${head}"}' ;;
  "pr list "*) echo '[]' ;;
  "api repos/${REPO}/commits/main "*) echo '${head}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = { ...process.env, PATH: root + ':' + process.env.PATH, TMPDIR: folders[1], DEV_SKILLS_CONFIG: join(root, 'settings.json') };
  writeFileSync(env.DEV_SKILLS_CONFIG, '{}');
  for (const mode of ['own', 'stale']) {
    const out = join(root, mode);
    const args = [APPLY, 'plan', '--pr', '134', '--mode', mode, '--out', out];
    const result = spawnSync(process.execPath, args, { cwd: repo, env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    const { remove, skip } = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8'));
    assert.deepEqual(runResults([...remove, ...skip]).map((item) => item.target), [r1], mode);
  }
});

test('#314 AC-1 case 3 both temporary folders resolve to one directory', (ctx) => {
  const { r1, folders, record, plan } = reviewFixture(ctx);
  record(r1);
  symlinkSync(folders[0], folders[1]);
  assert.deepEqual(targets(plan(), 'run-dir'), [r1]);
});

function withWorktree(ctx) {
  const f = reviewFixture(ctx);
  f.record(f.r1);
  const path = join(f.r1, 'check');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'pr134-w1', path, 'HEAD');
  f.inv.worktrees.push(detachedWorktree(path, { branch: 'pr134-w1' }));
  return { ...f, path };
}

test('#314 AC-1 case 4 the registered worktree goes before its run directory', (ctx) => {
  const { r1, path, plan, run, repo } = withWorktree(ctx);
  const saved = plan();
  assert.deepEqual(saved.remove.map((item) => item.target), [path, r1]);
  const results = run(saved);
  assert.deepEqual(results.slice(0, 2).map((item) => [item.kind, item.exit]), [['worktree', 0], ['run-dir', 0]]);
  assert.ok(!existsSync(r1));
  assert.ok(!git(repo, 'worktree', 'list').includes(path));
});

for (const [name, setup] of [
  ['1 longer PR number', (f) => f.record(f.r1, 'phase', { worktree: f.worktree('pr1345-review') })],
  ['1 invalid worktree path', (f) => f.record(f.r1, 'phase', { worktree: f.worktree('pr134\0') })],
  ['2 another checkout', (f) => f.record(f.r1, 'phase', { worktree: f.repo + '2/.claude/worktrees/pr134-review' })],
  ['3 drafts without a phase record', (f) => writeFileSync(join(f.r1, 'draft.md'), 'draft')],
  ['4 only malformed JSON', (f) => writeFileSync(join(f.r1, 'r1.record.json'), '{')],
  ['5 nested or misplaced worktrees', (f) => {
    f.record(f.r1, 'nested', { worktree: f.worktree('pr134/check') });
    f.record(f.r1, 'elsewhere', { worktree: join(f.r1, 'review-wt') });
  }],
  ['6 regular file', (f) => {
    rmSync(f.r1, { recursive: true });
    writeFileSync(f.r1, 'file');
  }],
  ['7 missing parent or a parent link to a linked run', (f) => {
    const other = join(f.root, 'outside');
    renameSync(dirname(f.r1), other);
    symlinkSync(other, dirname(f.r1));
    f.record(join(other, 'r1'));
  }],
  ['only record is a link', (f) => {
    f.record(f.r1);
    renameSync(join(f.r1, 'review.record.json'), join(f.root, 'phase'));
    symlinkSync(join(f.root, 'phase'), join(f.r1, 'review.record.json'));
  }],
]) {
  test('#314 AC-2 case ' + name + ' stays unmentioned and on disk', (ctx) => {
    const f = reviewFixture(ctx);
    mkdirSync(f.r1, { recursive: true });
    setup(f);
    const saved = f.plan();
    assert.deepEqual(runResults([...saved.remove, ...saved.skip]), []);
    assert.deepEqual(runResults(f.run(saved, f.plan())), []);
    assert.ok(existsSync(f.r1));
  });
}

test('#314 AC-2 case 7 a missing dev-review-pr and a dangling entry in the other folder leave its linked run in the plan', (ctx) => {
  const f = reviewFixture(ctx);
  mkdirSync(f.folders[0]);
  f.record(f.r2);
  const broken = join(dirname(f.r2), 'broken');
  symlinkSync('missing', broken);
  const saved = f.plan();
  assert.deepEqual(targets(saved, 'run-dir'), [f.r2]);
  assert.deepEqual(runResults(saved.skip), []);
  assert.deepEqual(runResults(f.run(saved, f.plan())).map((item) => item.exit), [0]);
  assert.deepEqual(readdirSync(f.folders[0]), []);
  assert.ok(lstatSync(broken).isSymbolicLink());
});

test('#314 AC-3 case 1 a run link stays and its linked target is judged separately', (ctx) => {
  const f = reviewFixture(ctx);
  f.record(f.r1);
  const link = join(dirname(f.r1), 'alias');
  symlinkSync(f.r1, link);
  keptInPlan(f, link, 'not-a-directory');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(!existsSync(f.r1));
});

test('#314 AC-3 case 2 a run owned by another user stays', (ctx) => {
  const f = reviewFixture(ctx);
  f.record(f.r1);
  const uid = process.getuid();
  // The parent is ours, the child belongs to a different uid.
  ctx.mock.method(process, 'getuid', () => uid + 1).mock.mockImplementationOnce(() => uid);
  keptInPlan(f, f.r1, 'other-owner');
});

test('#314 AC-3 cases 1–3 a link takes precedence over another owner and both precede mismatched records', (ctx) => {
  const f = reviewFixture(ctx);
  f.record(f.r1, 'review', { run_id: 'wrong' });
  const link = join(dirname(f.r1), 'alias');
  symlinkSync(f.r1, link);
  const uid = process.getuid();
  ctx.mock.method(process, 'getuid', () => uid + 1).mock.mockImplementationOnce(() => uid);
  const results = f.run(f.plan());
  assertKept(results, link, 'not-a-directory');
  assertKept(results, f.r1, 'other-owner');
});

for (const [name, change] of [
  ['another PR', (f) => f.record(f.r1, 'writer', { worktree: f.worktree('pr135-writer') })],
  ['non-string worktree', (f) => f.record(f.r1, 'writer', { worktree: 134 })],
  ['another checkout', (f) => f.record(f.r1, 'writer', { worktree: f.repo + '2/.claude/worktrees/pr134-writer' })],
  ['wrong run ID', (f) => f.record(f.r1, 'review', { run_id: 'r2' })],
  ['missing run ID', (f) => f.record(f.r1, 'review', { run_id: undefined })],
  ['malformed JSON', (f) => writeFileSync(join(f.r1, 'bad.record.json'), '{')],
  ['invalid UTF-8', (f) => {
    const json = JSON.stringify({ run_id: 'r1', worktree: f.worktree('pr134-review'), phase: 'review' });
    const bytes = Buffer.from(json);
    bytes[bytes.lastIndexOf('review')] = 0xff;
    writeFileSync(join(f.r1, 'bad.record.json'), bytes);
  }],
  ['record link', (f) => symlinkSync('review.record.json', join(f.r1, 'link.record.json'))],
  ['directory as record', (f) => mkdirSync(join(f.r1, 'dir.record.json'))],
]) {
  test('#314 AC-3 case 3 records disagree before process checks: ' + name, (ctx) => {
    const f = reviewFixture(ctx);
    f.record(f.r1);
    change(f);
    keptInPlan(f, f.r1, 'records-mismatch', null);
  });
}

test('#314 AC-3 case 4 hidden processes keep the run', (ctx) => {
  const f = reviewFixture(ctx);
  f.record(f.r1);
  mkdirSync(join(f.root, '1'));
  writeFileSync(join(f.root, '1/cmdline'), 'sandbox\0');
  keptInPlan(f, f.r1, 'process-check-unavailable', busyPaths(f.root));
});

test('#314 AC-3 case 4 an unreadable process directory keeps the run', (ctx) => {
  const f = reviewFixture(ctx);
  f.record(f.r1);
  keptInPlan(f, f.r1, 'process-check-unavailable', busyPaths(join(f.root, 'missing')));
});

function singleProcess(ctx) {
  const f = reviewFixture(ctx);
  f.record(f.r1);
  const pid = join(f.root, 'proc', '1');
  mkdirSync(join(pid, 'fd'), { recursive: true });
  return { f, pid };
}

for (const source of ['cwd', 'root', 'fd/3', 'cmdline']) {
  test('#314 AC-3 case 5 busy via ' + source + ' of a single process', (ctx) => {
    const { f, pid } = singleProcess(ctx);
    writeFileSync(join(pid, 'cmdline'), '/sbin/init\0' + (source === 'cmdline' ? '--record=' + f.r1 + '/next.record.json\0' : ''));
    if (source !== 'cmdline') symlinkSync(source === 'fd/3' ? join(f.r1, 'review.record.json') : f.r1, join(pid, source));
    keptInPlan(f, f.r1, 'busy', busyPaths(dirname(pid)));
  });
}

test('#314 AC-3 case 5 a run directory as the last or an earlier argument keeps the run busy', (ctx) => {
  const { f, pid } = singleProcess(ctx);
  for (const suffix of ['', '--verbose\0']) {
    writeFileSync(join(pid, 'cmdline'), '/sbin/init\0--add-dir\0' + f.r1 + '\0' + suffix);
    keptInPlan(f, f.r1, 'busy', busyPaths(dirname(pid)));
  }
});

test('#314 AC-3 case 5 an open file in a subdirectory keeps the run busy', (ctx) => {
  const { f, pid } = singleProcess(ctx);
  const file = join(f.r1, 'snapshots', 'pr.json');
  mkdirSync(dirname(file));
  writeFileSync(file, '{}');
  writeFileSync(join(pid, 'cmdline'), '/sbin/init\0');
  symlinkSync(file, join(pid, 'fd/3'));
  keptInPlan(f, f.r1, 'busy', busyPaths(dirname(pid)));
});

test('#314 AC-3 case 5 a second process in a subdirectory counts despite a missing fd folder and precedes a kept worktree', (ctx) => {
  const f = withWorktree(ctx);
  f.inv.worktrees.at(-1).branch = 'other';
  const proc = join(f.root, 'proc');
  mkdirSync(join(proc, '1'), { recursive: true });
  writeFileSync(join(proc, '1/cmdline'), '/usr/lib/systemd/systemd\0');
  mkdirSync(join(proc, '2/fd'), { recursive: true });
  symlinkSync(f.path, join(proc, '2/cwd'));
  keptInPlan(f, f.r1, 'busy', busyPaths(proc));
});

test('#314 AC-3 case 5 a sibling cwd, a bare run ID and another run\'s record path leave the run idle', (ctx) => {
  const f = reviewFixture(ctx);
  f.record(f.r1);
  mkdirSync(f.r1 + '0');
  f.usage.cwds.push(f.r1 + '0');
  f.usage.commands.push('review\0--run-id\0r1\0');
  f.usage.commands.push('review\0--record\0' + join(f.r2, 'review.record.json') + '\0');
  assert.deepEqual(targets(f.plan(), 'run-dir'), [f.r1]);
});

test('#314 AC-3 case 5 a command line through a linked temporary folder or relative to it keeps the run busy', (ctx) => {
  const f = reviewFixture(ctx);
  f.record(f.r1);
  symlinkSync(f.folders[0], f.folders[1]);
  const pid = join(f.root, 'proc', '1');
  mkdirSync(join(pid, 'fd'), { recursive: true });
  symlinkSync(f.folders[0], join(pid, 'cwd'));
  for (const folder of [f.folders[1], '.']) {
    const prompt = join(folder, 'dev-review-pr/r1/prompt.md');
    writeFileSync(join(pid, 'cmdline'), '/sbin/init\0--prompt\0' + prompt + '\0');
    keptInPlan(f, f.r1, 'busy', busyPaths(dirname(pid)));
  }
});

test('#314 AC-3 case 6 own keeps a run containing a worktree outside its removal scope', (ctx) => {
  const f = withWorktree(ctx);
  f.inv.worktrees.at(-1).branch = 'other';
  keptInPlan(f, f.r1, 'holds-kept-worktree');
  assert.ok(existsSync(f.path));
});

test('#314 AC-3 case 6 a failed worktree removal keeps the run', (ctx) => {
  const f = withWorktree(ctx);
  const saved = f.plan();
  writeFileSync(join(f.path, 'dirty'), 'local work');
  const results = f.run(saved);
  assert.ok(byKind(results, 'worktree').exit);
  assertKept(results, f.r1, 'holds-kept-worktree');
  assert.equal(readFileSync(join(f.path, 'dirty'), 'utf8'), 'local work');
});

test('#314 AC-4 case 1 dry-run lists both runs and apply refuses the plan', (ctx) => {
  const { root, repo, r1, r2, gather } = twoRuns(ctx);
  ctx.mock.method(console, 'log', () => {});
  cleanupCli(['plan', '--pr', '134', '--mode', 'own', '--out', root, '--dry-run'], () => gather());
  const file = join(root, 'plan.json');
  const dry = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(targets(dry, 'run-dir'), [r1, r2]);
  assert.ok(existsSync(r1) && existsSync(r2));
  const error = join(root, 'stderr');
  const fd = openSync(error, 'w');
  try {
    const result = spawnSync(process.execPath, [APPLY, 'apply', '--plan', file], { cwd: repo, stdio: ['ignore', 'ignore', fd] });
    assert.equal(result.status, 2);
    assert.match(readFileSync(error, 'utf8'), /a dry-run plan is never applied/);
  } finally { closeSync(fd); }
  assert.ok(existsSync(r1) && existsSync(r2));
});

test('#314 AC-4 case 2 none leaves only cleanup-not-requested and keeps both runs', (ctx) => {
  const { inv, r1, r2, plan, run } = twoRuns(ctx);
  inv.mode = 'none';
  const saved = plan();
  assert.deepEqual(saved.remove, []);
  assert.deepEqual(saved.skip.map((item) => item.reason), ['cleanup-not-requested']);
  assert.deepEqual(run(saved).map((item) => item.reason), ['cleanup-not-requested']);
  assert.ok(existsSync(r1) && existsSync(r2));
});

for (const [name, reason, change] of [
  ['1 process starts using the run', 'busy', (f) => f.usage.paths.push(join(f.r1, 'draft.md'))],
  ['2 record of another PR appears', 'records-mismatch', (f) => f.record(f.r1, 'late', { worktree: f.worktree('pr135') })],
  ['3 run replaced by a symbolic link', 'not-a-directory', (f) => {
    renameSync(f.r1, join(f.root, 'original'));
    symlinkSync(join(f.root, 'original'), f.r1);
  }],
  ['4 new registered worktree', 'holds-kept-worktree', (f) => git(f.repo, 'worktree', 'add', '-q', '--detach', join(f.r1, 'late'), 'HEAD')],
  ['parent replaced by a symbolic link', 'replanned-away', (f) => {
    renameSync(dirname(f.r1), join(f.root, 'parent'));
    symlinkSync(join(f.root, 'parent'), dirname(f.r1));
  }],
  ['temporary folder above dev-review-pr replaced by a symbolic link', 'replanned-away', (f) => {
    renameSync(f.folders[0], join(f.root, 'moved'));
    symlinkSync(join(f.root, 'moved'), f.folders[0]);
  }],
  ['last linking record lost', 'replanned-away', (f) => {
    rmSync(join(f.r1, 'review.record.json'));
    rmSync(join(f.r1, 'writer.record.json'));
  }],
]) {
  test('#314 AC-5 case ' + name + ' after the fresh plan', (ctx) => {
    const f = twoRuns(ctx);
    const saved = f.plan();
    assert.deepEqual(targets(saved, 'run-dir'), [f.r1, f.r2]);
    change(f);
    const results = f.run(saved);
    assertKept(results, f.r1, reason);
    assert.equal(readFileSync(join(f.r1, 'draft.md'), 'utf8'), 'draft');
    assert.equal(readFileSync(join(f.r1, 'snapshots/pr.json'), 'utf8'), '{}');
    assert.ok(!existsSync(f.r2));
  });
}

test('#314 AC-5 case 1 use that starts before re-planning also gets the specific busy reason', (ctx) => {
  const f = twoRuns(ctx);
  const saved = f.plan();
  f.usage.cwds.push(f.r1);
  assertKept(f.run(saved, f.plan()), f.r1, 'busy');
});

test('#314 AC-5 case 5 a vanished run is replanned-away', (ctx) => {
  const { r1, plan, run } = twoRuns(ctx);
  const saved = plan();
  rmSync(r1, { recursive: true });
  const result = run(saved).find((item) => item.target === r1);
  assert.deepEqual([result.exit, result.reason], [null, 'replanned-away']);
});

test('#314 AC-5 case 6 recursive removal unlinks external and dangling links without touching their targets', (ctx) => {
  const { root, r1, plan, run } = twoRuns(ctx);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep'), 'safe');
  symlinkSync(outside, join(r1, 'external'));
  symlinkSync(join(root, 'missing'), join(r1, 'dangling'));
  assert.equal(run(plan()).find((item) => item.target === r1).exit, 0);
  assert.ok(!existsSync(r1));
  assert.equal(readFileSync(join(outside, 'keep'), 'utf8'), 'safe');
});

test('#314 AC-6 case 1 EACCES leaves an owner command and does not stop the next run', (ctx) => {
  const { r1, r2, plan, run } = twoRuns(ctx);
  const saved = plan();
  const results = run(saved, saved, { remove(path, options) {
    if (path === r1) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    rmSync(path, options);
  } });
  const command = 'rm -rf ' + r1;
  const [failed, done] = runResults(results);
  assert.deepEqual([failed.exit, failed.command, done.exit], ['EACCES', command, 0]);
  assert.ok(existsSync(r1) && !existsSync(r2));
  const text = renderCloseout(closeoutInput({ cleanup: results }));
  assert.ok(text.includes('| `' + r1 + '` | ⛔ failed (exit EACCES) |'));
  assert.ok(text.includes('```bash\n' + command + '\n```'));
});

test('#314 AC-6 case 1 a failed child removal leaves every record for a new plan and a successful retry', (ctx) => {
  const { r1, plan, run } = twoRuns(ctx);
  const saved = plan();
  const results = run(saved, saved, { remove(path, options) {
    if (path === join(r1, 'snapshots')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    rmSync(path, options);
  } });
  assert.equal(runResults(results)[0].exit, 'EACCES');
  for (const name of ['review', 'writer']) assert.ok(existsSync(join(r1, name + '.record.json')));
  const retry = plan();
  assert.deepEqual(targets(retry, 'run-dir'), [r1]);
  assert.equal(runResults(run(retry, plan()))[0].exit, 0);
  assert.ok(!existsSync(r1));
});

test('#314 AC-6 case 2 refused apply reports both runs denied with only the apply --plan command', (ctx) => {
  const { root, r1, r2, plan } = twoRuns(ctx);
  const file = join(root, 'plan.json');
  const denied = deniedResults(plan(), file);
  assert.deepEqual(runResults(denied).map((item) => [item.target, item.exit]), [[r1, 'denied'], [r2, 'denied']]);
  assert.deepEqual(denied.filter((item) => item.command).map((item) => item.command), ['node ' + APPLY + ' apply --plan ' + file]);
  assert.ok(existsSync(r1) && existsSync(r2));
});

test('#314 AC-3 case 4 a run that becomes idle after planning stays with a single skip reason', (ctx) => {
  const f = twoRuns(ctx);
  const saved = f.plan(null);
  const results = f.run(saved, f.plan());
  assertKept(results, f.r1, 'process-check-unavailable');
  assertKept(results, f.r2, 'process-check-unavailable');
});

test('#314 AC-5 case 1 losing process visibility between two removals keeps the second run', (ctx) => {
  const f = twoRuns(ctx);
  const plan = f.plan();
  const results = f.run(plan, plan, { inspect: () => existsSync(f.r1) ? f.usage : null });
  assert.ok(!existsSync(f.r1));
  assertKept(results, f.r2, 'process-check-unavailable');
});

test('#314 AC-5 case 4 a failed Git recheck keeps the run', (ctx) => {
  const f = twoRuns(ctx);
  const plan = f.plan();
  renameSync(join(f.repo, '.git'), join(f.root, 'storage'));
  assertKept(f.run(plan), f.r1, 'state-unknown');
});
