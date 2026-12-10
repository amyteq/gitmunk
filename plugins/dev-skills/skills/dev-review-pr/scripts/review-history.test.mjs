import assert from 'node:assert/strict';
import test from 'node:test';
import { publishedReports, resumeReview } from './review-history.mjs';

const repo = 'https://github.com/example-org/example-repo';
const base = 'b'.repeat(40);
const firstHead = 'a'.repeat(40);
const current = 'c'.repeat(40);
function publication(round, phase = 'review', run = 'original') {
  const head = round === 1 ? firstHead : current;
  return { authorAssociation: 'MEMBER', author: { login: 'reviewer' }, createdAt: new Date(round * 60000).toISOString(),
    url: `${repo}/pull/2#issuecomment-${round}`,
    body: `<!-- dev-review-pr: ${run} round=${round} phase=${phase} -->
## Review — ${round} / 10
Base: [base](${repo}/commit/${base}) · Reviewed head: [head](${repo}/commit/${head})
Ledger: F001 reopens=0 open
Verdict: continue` };
}

test('a report with association NONE needs a signed-in author match', () => {
  const own = { ...publication(1), authorAssociation: 'NONE' };
  assert.equal(publishedReports([own], [], 'reviewer').length, 1);
  assert.deepEqual(publishedReports([{ ...own, author: null }], [], undefined), []);
});

test('replacement sessions consume the remaining numbered rounds of the published run', () => {
  const comments = [publication(1, 'review', 'older')];
  const resume = () => resumeReview(publishedReports(comments, [], 'reviewer'), 'original', 10);
  // Session A published four numbered rounds and its writer disposition.
  for (let r = 1; r <= 4; r++) comments.push(publication(r));
  comments.push(publication(4, 'writer'));
  const start = resume();
  assert.deepEqual([start.nextRound, start.base, start.firstHead, start.lastPhase], [5, base, firstHead, 'writer']);
  assert.deepEqual(start.reports, comments.slice(1).map(c => c.url));
  // Session B admits each review from the same decision the skill invokes at preflight.
  const admitted = [];
  for (let next = start.nextRound; next !== null; next = resume().nextRound) {
    assert.ok(next <= 10);
    admitted.push(next);
    comments.push(publication(next));
  }
  assert.deepEqual(admitted, [5, 6, 7, 8, 9, 10]);
  for (const phase of ['writer', 'closing-review', 'closing-writer', 'final-review']) {
    comments.push(publication(10, phase));
    const cursor = resume();
    assert.deepEqual([cursor.lastRound, cursor.nextRound, cursor.lastPhase], [10, null, phase]);
  }
});

test('a published continuation requires the original baseline, consistent budget and reviewer verdict', () => {
  const first = publication(1);
  const restore = (comments, budget) => resumeReview(publishedReports(comments, [], 'reviewer'), 'original', budget);
  assert.throws(() => restore([publication(2)], 10), /first reviewed/);
  assert.throws(() => restore([first, publication(3)], 10), /missing numbered reviewer reports/);
  assert.throws(() => restore([first], 20), /original round budget/);
  assert.throws(() => restore([{ ...first, body: first.body.replace('1 / 10', '1') }]), /original round budget/);
  assert.throws(() => restore([{ ...first, body: first.body.replace('Verdict:', 'Example:') }], 10), /reviewer verdict/);
  assert.equal(restore([first], undefined).budget, 10);
});
