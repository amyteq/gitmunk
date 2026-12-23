import assert from 'node:assert/strict';
import test from 'node:test';
import { appendedScope, coordinatorName, nextFreeName, reviewRun, sessionName, stagePrompt } from './prompts.mjs';

const abbr = 'er';
const settings = { rounds: 10, reviewer: 'codex', fixer: 'claude', reviewer_model: 'gpt-x', reviewer_effort: null, fixer_model: null, fixer_effort: 'high' };

test('a review can resume before its first report, including after the configured budget changes', () => {
  const first = reviewRun('review', settings);
  const previous = { ...first, config: first.reviewConfig, reports: [] };
  assert.deepEqual(reviewRun('review', { ...settings, rounds: 20, reviewer_profile: 'other' }, previous), first);
  for (const [field, value] of Object.entries({ reviewer: 'claude', fixer: 'codex', reviewer_model: 'new-model',
    fixer_model: 'new-model', reviewer_effort: 'high', fixer_effort: 'low' })) {
    assert.notEqual(reviewRun('review', { ...settings, [field]: value }, previous).runId, first.runId, field);
  }
  assert.notEqual(reviewRun('review', settings, previous, { fresh: true }).runId, first.runId);
  for (const verdict of ['approval-eligible', 'blocked', 'budget-exhausted']) {
    assert.notEqual(reviewRun('review', settings, { ...previous, verdict }).runId, first.runId);
  }
  assert.throws(() => reviewRun('review', settings, { ...previous, runId: undefined }), /run ID/);
  assert.throws(() => reviewRun('review', settings, { ...previous, config: undefined }), /recover the previous reviewer/);
  assert.throws(() => reviewRun('review', settings, { ...previous, rounds: null }), /original round budget/);
});

test('names', () => {
  assert.equal(sessionName({ abbr, stage: 'refine', issue: 41 }), 'er-i41r');
  assert.equal(sessionName({ abbr, stage: 'implement', issue: 41 }), 'er-i41a');
  assert.equal(sessionName({ abbr, stage: 'review', pr: 52 }), 'er-pr52');
  assert.equal(sessionName({ abbr, stage: 'merge', pr: 52 }), 'er-pr52m');
  assert.equal(sessionName({ abbr, stage: 'merge', pr: 55, attempt: 2 }), 'er-pr55m2');
  assert.equal(coordinatorName({ abbr, src: { kind: 'issue', number: 40 }, k: 1 }), 'er-i40c');
  assert.equal(coordinatorName({ abbr, src: { kind: 'discussion', number: 40 }, k: 2 }), 'er-d40c2');
  assert.equal(coordinatorName({ abbr, src: { kind: 'comment', id: 9, parent: { kind: 'discussion', number: 7 } } }), 'er-d7c');
  assert.equal(nextFreeName('er-pr55m', new Set(['er-pr55m'])), 'er-pr55m2');
  assert.equal(coordinatorName({ abbr, src: { kind: 'comment', id: 9, parent: { kind: 'issue', number: 7 } } }), 'er-i7c');
  assert.equal(nextFreeName('er-pr55m', new Set(['er-pr55m', 'er-pr55m2'])), 'er-pr55m3');
  assert.equal(nextFreeName('er-pr55m', new Set()), 'er-pr55m');
});

test('review prompt', () => {
  assert.equal(stagePrompt({ stage: 'review', pr: 55, settings }), '/dev-review-pr pr=55 10 codex claude');
});

test('merge prompt', () => {
  const p = stagePrompt({ stage: 'merge', pr: 55, issue: 42, authorization: 'merge it', ledgerUrl: 'https://example.test/l' });
  assert.ok(p.startsWith('/dev-merge pr=55 issues=42 cleanup=own -- Squash merge PR #55 under the owner authorization quoted here: "merge it" (https://example.test/l)'));
  assert.ok(p.includes('Leave the dev-batch ledger region between its markers unchanged'));
});

test('refine prompt and scope', () => {
  assert.ok(stagePrompt({ stage: 'refine', issue: 41 }).startsWith('/dev-refine-issue 41\n'));
  const s = appendedScope({ stage: 'refine', issue: 41, settings, authorization: 'go' });
  assert.ok(s.includes('exactly one verdict comment whose first line is <!-- dev-batch:verdict issue=41 revision=<R> state=ready|owner|not-ready -->'));
  assert.ok(s.includes('<!-- dev-batch:owner issue=41 -->') && s.includes('"go"') && s.includes('default in use until the owner changes it'));
});

test('#263 AC-4 only refinement for Codex requests an offline work order and Goal', () => {
  const scope = (stage, options = {}) => appendedScope({ stage, issue: 41, settings: { ...settings, ...options } });
  const paragraphs = scope('refine', { impl: 'codex' }).split('\n\n').filter(p => p.includes('READY FOR PR'));
  assert.equal(paragraphs.length, 1);
  assert.match(paragraphs[0], /implement worker runs in Codex.*may have no network/i);
  assert.match(paragraphs[0], /work order.*\/goal.*only.*edit.*checks.*offline.*READY FOR PR/i);
  assert.match(paragraphs[0], /coordinator.*commit.*push.*PR.*checks.*network/i);
  for (const other of [scope('refine'), scope('refine', { impl: 'claude' }),
    ...['implement', 'review', 'merge'].map(stage => scope(stage, { impl: 'codex' }))]) {
    assert.doesNotMatch(other, /READY FOR PR|offline/);
  }
});

test('review scope names each role\'s Codex profile; without one it carries the PR default policy (#103 AC3, F010)', () => {
  const before = appendedScope({ stage: 'review', issue: 41, settings, authorization: 'go' });
  // F010: the expected review scope, byte for byte and independent of this renderer; change it only with a deliberate prompt change.
  const base = [
    'Owner authorization, quoted verbatim: "go". It covers every action of this stage and no other.',
    "Decision policy: for a decision that can be reversed and stays inside the issue's scope, take the recommended option. Before continuing, publish it in the authorized PR comment. Keep the run/round/phase marker on the first line. Write <!-- dev-review-pr:default Fnnn --> on its own line with the actual finding ID. On the next line state the choice as the default in use until the owner changes it. If publication cannot be confirmed, end with state=owner and launch no writer. Only the owner may change an approved criterion or grant a growth exception. Stop with state=owner for a decision that deletes data, spends money, touches security or credentials, deploys, or widens the scope.",
    'To ask the owner a question, post it on the issue with the first line <!-- dev-batch:owner issue=41 --> and end your session; do not wait for an answer.',
  ].join('\n\n');
  assert.equal(before, `${base}\n\nThe owner's choice for the review phases: reviewer codex: model gpt-x; fixer claude: effort high.`);
  assert.doesNotMatch(before, /record it on the issue/);
  for (const stage of ['implement', 'refine', 'merge']) {
    const scope = appendedScope({ stage, issue: 41, settings, authorization: 'go' });
    assert.match(scope, /record it on the issue as "default in use until the owner changes it"/);
    assert.doesNotMatch(scope, /dev-review-pr:default/);
  }
  for (const [extra, sentence] of [[{}, 'reviewer codex: model gpt-x; fixer claude: effort high'], [{ reviewer_effort: 'xhigh' }, 'reviewer codex: model gpt-x, effort xhigh; fixer claude: effort high'],
    [{ reviewer_model: null, fixer_effort: null }, 'reviewer codex: the CLI defaults; fixer claude: the CLI defaults']]) {
    for (const profiles of [{}, { reviewer_profile: null, fixer_profile: null }]) {
      const got = appendedScope({ stage: 'review', issue: 41, settings: { ...settings, ...extra, ...profiles }, authorization: 'go' });
      assert.equal(got, `${base}\n\nThe owner's choice for the review phases: ${sentence}.`);
    }
  }
  const s = appendedScope({ stage: 'review', issue: 41, settings: { ...settings, fixer: 'codex', fixer_profile: 'azure-x', fixer_effort: null }, authorization: 'go' });
  assert.ok(s.includes("The owner's choice for the review phases: reviewer codex: model gpt-x; fixer codex: profile azure-x."));
  const both = appendedScope({ stage: 'review', issue: 41, settings: { ...settings, reviewer_profile: 'ro', reviewer_model: null }, authorization: 'go' });
  assert.ok(both.includes('reviewer codex: profile ro; fixer claude: effort high.'));
});

test('review scope carries models; extra is appended', () => {
  const s = appendedScope({ stage: 'review', issue: 41, settings, authorization: 'go', extra: 'EXTRA' });
  assert.ok(s.includes('reviewer codex: model gpt-x') && s.includes('fixer claude: effort high') && s.endsWith('EXTRA'));
  assert.ok(!appendedScope({ stage: 'implement', issue: 41, settings, authorization: 'go' }).includes('verdict'));
});

test('the batch review prompt preserves the list policy for a single Codex profile', () => {
  const scope = appendedScope({ stage: 'review', issue: 41, settings: {
    reviewer: 'codex', reviewer_profile: ['chatgpt'], fixer: 'codex', fixer_profile: ['chatgpt', 'azure'],
  } });
  assert.ok(scope.includes('reviewer codex: profile ["chatgpt"]; fixer codex: profile chatgpt,azure.'));
});

test('implement prompt is the issue\'s /goal line verbatim', () => {
  assert.equal(stagePrompt({ stage: 'implement', goal: '/goal do it  now' }), '/goal do it  now');
  assert.throws(() => stagePrompt({ stage: 'implement', goal: 'do it' }));
  assert.throws(() => stagePrompt({ stage: 'implement', goal: null }));
});

test('merge prompt refuses a missing authorization or ledger link', () => {
  const ok = { stage: 'merge', pr: 55, issue: 42, authorization: 'merge it', ledgerUrl: 'https://example.test/l' };
  for (const k of ['authorization', 'ledgerUrl']) for (const v of [undefined, null, '']) assert.throws(() => stagePrompt({ ...ok, [k]: v }), new RegExp(k));
});
