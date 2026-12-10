import assert from 'node:assert/strict';
import test from 'node:test';
import { advance, checkpoint, deferLaunch, dispatchOrder, dispatchable, layers, refinements, selectOwner, verdictKey } from './advance.mjs';

const row = (n, issue, over = {}) => ({ n, issue, title: `Task ${issue}`, deps: [], batch: 1, status: 'queued', pr: null, head: null, session: null, next: '', ...over });
const tasks = (map) => Object.entries(map).map(([issue, deps]) => ({ issue: Number(issue), deps }));

test('layers: B1 has no deps in the batch, deps outside the batch are met', () => {
  assert.deepEqual(Object.fromEntries(layers(tasks({ 41: [], 42: [41], 43: [], 44: [42, 43] })).batches), { 41: 1, 42: 2, 43: 1, 44: 3 });
  assert.deepEqual([...layers(tasks({ 5: [99] })).batches], [[5, 1]]);
});

test('a cycle is named', () => {
  assert.deepEqual(layers(tasks({ 1: [2], 2: [1] })), { cycle: [1, 2] });
  assert.deepEqual(layers(tasks({ 1: [2], 2: [3], 3: [2], 4: [1] })), { cycle: [2, 3] });
});

test('batch is priority, not a barrier', () => {
  const rows = [row(1, 41, { status: 'reviewing', pr: 5 }), row(2, 42, { deps: [41], batch: 2, status: 'waiting' }), row(3, 43)];
  const by = new Map(rows.map((r) => [r.issue, r]));
  assert.equal(dispatchable(rows[1], by, new Set([41])), true);
  assert.equal(dispatchable(rows[1], by, new Set()), false);
  assert.equal(dispatchable(rows[0], by, new Set()), false); // already in review
});

test('order: (B1, row 3) comes before (B2, row 1)', () => {
  const rows = [row(1, 41, { batch: 2 }), row(2, 42, { batch: 1 }), row(3, 43, { batch: 1 })];
  assert.deepEqual(dispatchOrder(rows).map((r) => r.n), [2, 3, 1]);
});

test('order: issue priority first, unlabelled ranks as P2, then Batch and row', () => {
  const rows = [row(1, 41), row(2, 42, { batch: 3, priority: 0 }), row(3, 43, { priority: 3 }), row(4, 44, { batch: 2, priority: 1 }),
    row(5, 45, { priority: 2 }), row(6, 46, { priority: null })];
  assert.deepEqual(dispatchOrder(rows).map((r) => r.n), [2, 4, 1, 5, 6, 3]);
});

const [b1, b2, b3, b10] = [1, 2, 3, 10].map((batch) => ({ batch }));

test('order: numbered layers precede missing layers across ledger orders', () => {
  const x = { issue: 41 };
  const y = { issue: 42 };
  const orders = [
    [b10, x, b1, b3, y, b2],
    [y, b2, x, b10, b3, b1],
    [b3, x, b1, y, b10, b2],
  ];
  assert.deepEqual(orders.map(dispatchOrder), [
    [b1, b2, b3, b10, x, y],
    [b1, b2, b3, b10, y, x],
    [b1, b2, b3, b10, x, y],
  ]);
});

test('order: a missing layer at P1 follows B5 at P1 and precedes unlabelled B1', () => {
  const missing = { priority: 1 };
  const b5 = { batch: 5, priority: 1 };
  assert.deepEqual(dispatchOrder([b1, missing, b5]), [b5, missing, b1]);
});

test('order: absent, undefined, null and NaN layers tie after numbered layers', () => {
  const missing = [{}, { batch: undefined }, { batch: null }, { batch: NaN }];
  for (const tail of [missing, [...missing].reverse()]) {
    assert.deepEqual(dispatchOrder([b10, ...tail, b1, b3, b2]), [b1, b2, b3, b10, ...tail]);
  }
});

test('dispatchable: a dep outside the batch is met, a merged row is met, an unmerged row is not', () => {
  const rows = [row(1, 41, { status: 'merged' }), row(2, 42, { status: 'reviewing' }), row(3, 43, { deps: [99] }), row(4, 44, { deps: [41] }), row(5, 45, { deps: [42] })];
  const by = new Map(rows.map((r) => [r.issue, r]));
  assert.equal(dispatchable(rows[2], by, new Set()), true); // (a) no row for 99
  assert.equal(dispatchable(rows[3], by, new Set()), true); // (b) row merged
  assert.equal(dispatchable(rows[4], by, new Set()), false); // (c) row reviewing
});

// ---- The stage state machine (§9–§12) ----

const T = (h, m = 0) => `2026-11-18T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`;
const URL = 'https://github.com/example-org/example-repo/issues/41#issuecomment-9';
const DECISION = `[decision on #41](${URL})`;
const QUESTION = { ownerQuestion: { url: URL, at: T(10, 30) } };
const verdict = (state) => ({ task: { action: 'use-current', revision: 2 }, verdict: { revision: 2, state, at: T(10, 30) } });
const GOAL = '/goal Execute from https://github.com/example-org/example-repo/issues/41#issuecomment-1.';
const READY = { ...verdict('ready'), goal: GOAL };
const prFacts = (over = {}) => ({ ...READY, pr: { number: 55, state: 'OPEN', merged: false, head: `9b0e7d3${'a'.repeat(33)}`, checks: 'done',
  evidence: { ok: false }, round: null, phase: null, reviewEnded: null, lastActivity: T(11), ...over } });
const APPROVED = prFacts({ evidence: { ok: true } });
const MERGED = prFacts({ state: 'MERGED', merged: true, evidence: { ok: true } });
const ses = (name, stage, state, over = {}) => ({ name, id: `id-${name}`, stage, state, startedAt: T(10), endedAt: null, attempt: 1, ...over });
const launch = (stage, attempt = 1) => ({ type: 'launch', stage, attempt });
const stop = (session) => ({ type: 'stop', session });
const event = (kind, judgment) => ({ type: 'event', kind, judgment });
const LOCK = { type: 'lock' };
const UNLOCK = { type: 'unlock' };
const at = (status, next = '') => ({ status, next });
const taskReady = { ...READY, task: { ...READY.task, commentId: 9 } };

test('refinement reconciles the receipt against the current task, verdict and selection', () => {
  const source = 'example-org/example-repo';
  const earlier = { ...verdict('owner'), task: { ...taskReady.task, commentId: 8 } };
  const receipt = { type: 'coordinator-refine', task: 41, at: T(10), detail: { command: '/dev-refine-issue 41', verdict: verdictKey(earlier), selection: 'first' } };
  const assigned = row(1, 41, { repo: source, ...at('refining', checkpoint(receipt.at)) });
  const progress = (facts, selection, refineOwner = 'coordinator', receipts = [receipt]) => {
    const [assignment] = refinements([assigned], receipts, source, { selection, refineOwner });
    return advance({ row: assigned, facts, assignment, refineOwner, authorized: true, settings: {}, sessions: [], now: T(12) });
  };
  assert.deepEqual(progress(earlier, 'first').actions, []);
  assert.deepEqual(progress(taskReady, 'first').actions, [launch('implement')]);
  const legacy = [{ ...receipt, detail: { command: receipt.detail.command, verdict: earlier.verdict.at } }];
  assert.deepEqual(progress(taskReady, undefined, 'coordinator', legacy).actions, [launch('implement')]);
  assert.deepEqual(progress({}, undefined, 'coordinator', legacy).actions, []);
  assert.equal(progress({ ...earlier, task: taskReady.task }, 'first').status, 'owner'); // same time, state and revision, new current task
  assert.deepEqual(progress(earlier, 'successor').actions, [launch('refine')]);
  assert.deepEqual(progress({}, 'successor', 'native').actions, [launch('refine')]);
  assert.deepEqual(progress({}, 'first', 'coordinator', []).actions, [launch('refine')]);
  const unresolved = progress({}, 'successor', 'unknown');
  assert.deepEqual([unresolved.status, unresolved.next, unresolved.actions[0].kind], ['waiting', selectOwner, 'refine-owner-unknown']);
  const answered = progress({ ...QUESTION, ownerAnswer: { at: T(11) } }, 'first');
  assert.equal(answered.actions[0].kind, 'owner-question');
  const reply = advance({ row: { ...assigned, ...answered }, facts: { ...QUESTION, ownerAnswer: { at: T(11) } },
    settings: {}, sessions: [], authorized: true, now: T(12) });
  assert.equal(reply.actions[0].kind, 'owner-reply');
});
const readyAttempt = ses('er-i41a', 'implement', 'stopped', { handoff: true, commentId: 9, revision: 2 });
const NEEDS = (name) => ({ ...at('blocked', `${name} needs input`), session: name });
const reviewBlock = at('blocked', 'er-pr55 needs input');
const recorded = (over = {}) => prFacts({ head: `c0ffee1${'c'.repeat(33)}`, ...over }).pr;
const heldFacts = (over = {}) => ({ ...READY, recorded: recorded(), completed: false, ...over });
const heldRow = { ...at('hold'), pr: 55 };
const heldReview = { ...at('reviewing', 'round 1 of 10'), held: true, pr: 55, head: 'aaaaaaa' };
const heldProgress = (status, next = '') => ({ status, held: true, pr: 55, head: 'c0ffee1', next });
const mergedRecorded = recorded({ state: 'MERGED', merged: true });

// [name, input, expected]. Input defaults: issue #41, merge=auto, rounds=10, authorized, lock free, now 12:00.
// Expected `next` defaults to '' and `actions` to []; an event's free-text detail is checked apart.
const cases = [
  // queued
  ['queued without a current task → refine', { row: at('queued') }, { status: 'refining', actions: [launch('refine')] }],
  ['queued with a current task and a ready verdict → implement, no refine (§9 already-refined)',
    { row: at('queued'), facts: READY }, { status: 'implementing', actions: [launch('implement')] }],
  // refine
  ['refine working → wait', { row: at('refining'), sessions: [ses('er-i41r', 'refine', 'working')] }, { status: 'refining' }],
  ['refine done, verdict ready → stop it, implement', { row: at('refining'), facts: READY, sessions: [ses('er-i41r', 'refine', 'done')] },
    { status: 'implementing', actions: [stop('er-i41r'), launch('implement')] }],
  ['refine done, verdict owner → 👤, next is the question link', { row: at('refining'), facts: { ...verdict('owner'), ...QUESTION }, sessions: [ses('er-i41r', 'refine', 'done')] },
    { status: 'owner', next: DECISION, actions: [stop('er-i41r'), event('owner-question', true)] }],
  ['an owner verdict without a question stays log-only', { row: at('refining'), facts: verdict('owner'), sessions: [ses('er-i41r', 'refine', 'done')] },
    { status: 'owner', next: 'decision needed on #41', actions: [stop('er-i41r'), event('owner-question', false)] }],
  ['refine done, verdict not-ready → ⛔, judgment', { row: at('refining'), facts: verdict('not-ready'), sessions: [ses('er-i41r', 'refine', 'done')] },
    { status: 'blocked', next: 'refine: not ready', actions: [stop('er-i41r'), event('refine-not-ready', true)] }],
  ['queued, ready verdict but no /goal line → ⛔, judgment, no implement launch', { row: at('queued'), facts: verdict('ready') },
    { status: 'blocked', next: 'ready verdict without a /goal line', actions: [event('stage-failed', true)] }],
  ['refine done, ready verdict but no /goal line → stop it, ⛔, judgment', { row: at('refining'), facts: verdict('ready'), sessions: [ses('er-i41r', 'refine', 'done')] },
    { status: 'blocked', next: 'ready verdict without a /goal line', actions: [stop('er-i41r'), event('stage-failed', true)] }],
  ['a limited implement session whose /goal line is gone → ⛔, no relaunch', { row: at('implementing'), facts: verdict('ready'), sessions: [ses('er-i41a', 'implement', 'limited')] },
    { status: 'blocked', next: 'ready verdict without a /goal line', actions: [event('stage-failed', true)] }],
  ['… raised once', { row: at('blocked', 'ready verdict without a /goal line'), facts: verdict('ready') }, { status: 'blocked', next: 'ready verdict without a /goal line' }],
  // implement
  ['a handoff needs the current repository authorization', { row: at('implementing'), authorized: false,
    facts: taskReady, sessions: [readyAttempt] },
    { status: 'owner', next: "waiting for the owner's authorization", actions: [event('authorization-missing', false)] }],
  ['restoring authorization recovers the same waiting handoff', { row: at('owner', "waiting for the owner's authorization"),
    facts: taskReady, sessions: [readyAttempt] },
    { status: 'implementing', next: 'coordinator PR handoff for er-i41a', actions: [event('implement-handoff', true)] }],
  ['a handoff for an older task comment cannot deliver into the current revision', { row: at('implementing'),
    facts: taskReady, sessions: [{ ...readyAttempt, commentId: 8, revision: 1 }] },
    { status: 'implementing', actions: [launch('implement', 2)] }],
  ['implement: open PR by the login and the session done → stop it, review',
    { row: at('implementing'), facts: prFacts(), sessions: [ses('er-i41r', 'refine', 'stopped'), ses('er-i41a', 'implement', 'done')] },
    { status: 'reviewing', pr: 55, head: '9b0e7d3', actions: [stop('er-i41a'), launch('review')] }],
  ['implement: open PR while the session still works → wait', { row: at('implementing'), facts: prFacts(), sessions: [ses('er-i41a', 'implement', 'working')] },
    { status: 'implementing' }],
  // review
  ['review working keeps reviewing', { row: at('reviewing'), facts: prFacts({ round: 2 }), sessions: [ses('er-pr55', 'review', 'working')] },
    { status: 'reviewing' }],
  ['review: approval-eligible at head, checks done, merge=auto, lock free → lock, merge',
    { row: at('reviewing'), facts: APPROVED, sessions: [ses('er-pr55', 'review', 'done')] },
    { status: 'merging', actions: [stop('er-pr55'), LOCK, launch('merge')] }],
  ['review: approval-eligible, checks pending → wait for the checks', { row: at('reviewing'), facts: prFacts({ evidence: { ok: true }, checks: 'pending' }), sessions: [ses('er-pr55', 'review', 'done')] },
    { status: 'reviewing', next: 'waiting for checks to finish', actions: [stop('er-pr55')] }],
  ['review: approval-eligible, merge=off → 👤 waiting for merge authorization', { row: at('reviewing'), facts: APPROVED, sessions: [ses('er-pr55', 'review', 'done')], settings: { merge: 'off' } },
    { status: 'owner', next: 'waiting for merge authorization', actions: [stop('er-pr55')] }],
  ['review: approval-eligible, another row holds the merge lock → wait, no event', { row: at('reviewing'), facts: APPROVED, sessions: [ses('er-pr55', 'review', 'done')], mergeLock: 'held' },
    { status: 'reviewing', next: 'waiting for the merge lock', actions: [stop('er-pr55')] }],
  ['waiting for the merge lock, lock free now → lock, merge', { row: at('reviewing', 'waiting for the merge lock'), facts: APPROVED, sessions: [ses('er-pr55', 'review', 'stopped')] },
    { status: 'merging', actions: [LOCK, launch('merge')] }],
  ['review ended blocked → ⛔, judgment', { row: at('reviewing'), facts: prFacts({ reviewEnded: 'blocked' }), sessions: [ses('er-pr55', 'review', 'done')] },
    { status: 'blocked', next: 'review ended blocked', actions: [event('review-blocked', true)] }],
  ['review ended budget-exhausted → ⛔, judgment', { row: at('reviewing'), facts: prFacts({ reviewEnded: 'budget-exhausted' }), sessions: [ses('er-pr55', 'review', 'done')] },
    { status: 'blocked', next: 'review ended budget-exhausted', actions: [event('review-budget-exhausted', true)] }],
  // a new head after approval (§9)
  ['a new head after approval → back to review, attempts start over', { row: at('reviewing', 'waiting for checks to finish'), facts: prFacts(), sessions: [ses('er-pr552', 'review', 'stopped', { attempt: 2 })] },
    { status: 'reviewing', actions: [launch('review')] }],
  ['a new head while merging → unlock, back to review', { row: at('merging'), facts: prFacts(), sessions: [ses('er-pr55', 'review', 'stopped'), ses('er-pr55m', 'merge', 'done')], mergeLock: 'mine' },
    { status: 'reviewing', actions: [UNLOCK, launch('review')] }],
  // merge
  ['merge working → wait, keep the lock', { row: at('merging'), facts: APPROVED, sessions: [ses('er-pr55m', 'merge', 'working')], mergeLock: 'mine' }, { status: 'merging' }],
  ['merging without a session, lock already held by this row → launch, no second lock', { row: at('merging'), facts: APPROVED, mergeLock: 'mine' },
    { status: 'merging', actions: [launch('merge')] }],
  ['merged → ✅, unlock, stop the merge session', { row: at('merging'), facts: MERGED, sessions: [ses('er-pr55', 'review', 'stopped'), ses('er-pr55m', 'merge', 'done')], mergeLock: 'mine' },
    { status: 'merged', actions: [stop('er-pr55m'), UNLOCK] }],
  ['merge session blocked → ⛔, judgment, the lock stays with the live session', { row: at('merging'), facts: APPROVED, sessions: [ses('er-pr55m', 'merge', 'blocked')], mergeLock: 'mine' },
    { status: 'blocked', next: 'er-pr55m needs input', actions: [event('session-blocked', true)] }],
  ['merge session limited → relaunch the merge, keep the lock', { row: at('merging'), facts: APPROVED, sessions: [ses('er-pr55m', 'merge', 'limited')], mergeLock: 'mine' },
    { status: 'merging', actions: [launch('merge')] }],
  ['merge session limited, not authorized → no relaunch, the lock stays with the live session',
    { row: at('merging'), facts: APPROVED, sessions: [ses('er-pr55m', 'merge', 'limited')], mergeLock: 'mine', authorized: false },
    { status: 'owner', next: 'waiting for the owner\'s authorization', actions: [event('authorization-missing', false)] }],
  ['merge session limited, merge=off since → no replacement, 👤 waiting for merge authorization (C24)',
    { row: at('merging'), facts: APPROVED, sessions: [ses('er-pr55m', 'merge', 'limited')], mergeLock: 'mine', settings: { merge: 'off' } },
    { status: 'owner', next: 'waiting for merge authorization' }],
  ['merged while dev-merge still closes out → ✅, unlock, the working session is not stopped', { row: at('merging'), facts: MERGED, sessions: [ses('er-pr55m', 'merge', 'working')], mergeLock: 'mine' },
    { status: 'merged', actions: [UNLOCK] }],
  ['merged while dev-merge still closes out, lock free → no lock taken', { row: at('merging'), facts: MERGED, sessions: [ses('er-pr55m', 'merge', 'working')] },
    { status: 'merged' }],
  ['merged, merge session unknown → ✅, unlock, no stop', { row: at('merging'), facts: MERGED, sessions: [ses('er-pr55m', 'merge', 'unknown')], mergeLock: 'mine' },
    { status: 'merged', actions: [UNLOCK] }],
  ['dev-merge stops (session ended, PR open) → stays 🔀, unlock, judgment, no retry', { row: at('merging'), facts: APPROVED, sessions: [ses('er-pr55m', 'merge', 'done')], mergeLock: 'mine' },
    { status: 'merging', next: 'merge stopped: er-pr55m ended without merging', actions: [UNLOCK, event('merge-stopped', true)] }],
  ['… and the next tick raises nothing and launches nothing', { row: at('merging', 'merge stopped: er-pr55m ended without merging'), facts: APPROVED, sessions: [ses('er-pr55m', 'merge', 'stopped')] },
    { status: 'merging', next: 'merge stopped: er-pr55m ended without merging' }],
  // attempts, stall and session states
  ['a session done without its fact, attempt 1 → relaunch as attempt 2', { row: at('implementing'), facts: READY, sessions: [ses('er-i41a', 'implement', 'done')] },
    { status: 'implementing', actions: [launch('implement', 2)] }],
  ['attempt 2 done without its fact → ⛔, stage-failed', { row: at('implementing'), facts: READY, sessions: [ses('er-i41a', 'implement', 'failed'), ses('er-i41a2', 'implement', 'done', { attempt: 2 })] },
    { status: 'blocked', next: 'implement failed 2 attempts (er-i41a2)', actions: [event('stage-failed', true)] }],
  ['4 h without GitHub progress while working → ⛔, stall', { row: at('implementing'), facts: { ...READY, lastActivity: T(7, 59) }, sessions: [ses('er-i41a', 'implement', 'working', { startedAt: T(7) })] },
    { status: 'blocked', next: 'stalled: no GitHub progress for 4 h (er-i41a)', actions: [event('stall', true)] }],
  ['under 4 h since the last progress → wait', { row: at('implementing'), facts: { ...READY, lastActivity: T(8, 1) }, sessions: [ses('er-i41a', 'implement', 'working', { startedAt: T(7) })] },
    { status: 'implementing' }],
  ['issue activity from before the session started does not start the stall clock',
    { row: at('implementing'), facts: { ...READY, lastActivity: '2026-11-10T00:00:00Z' }, sessions: [ses('er-i41a', 'implement', 'working', { startedAt: T(11) })] }, { status: 'implementing' }],
  ['session blocked (needs input) → ⛔, judgment', { row: at('implementing'), facts: READY, sessions: [ses('er-i41a', 'implement', 'blocked')] },
    { status: 'blocked', next: 'er-i41a needs input', actions: [event('session-blocked', true)] }],
  ['session limited → relaunch the stage, attempt not counted (§12)', { row: at('implementing'), facts: READY, sessions: [ses('er-i41a', 'implement', 'failed'), ses('er-i41a2', 'implement', 'limited', { attempt: 2 })] },
    { status: 'implementing', actions: [launch('implement', 2)] }],
  ['session stopped for its replacement after a usage limit → relaunch, attempt not counted (§12)',
    { row: at('implementing'), facts: READY, sessions: [ses('er-i41a', 'implement', 'failed'), ses('er-i41a2', 'implement', 'stopped', { attempt: 2, limited: true })] },
    { status: 'implementing', actions: [launch('implement', 2)] }],
  ['a merge recorded but never launched (no id) → relaunch the merge, not merge-stopped', { row: at('merging'), facts: APPROVED, sessions: [ses('er-pr55m', 'merge', 'stopped', { id: null })], mergeLock: 'mine' },
    { status: 'merging', actions: [launch('merge')] }],
  ['session unknown → no launch, no stop, status kept (Review Focus 3)', { row: at('implementing'), facts: READY, sessions: [ses('er-i41r', 'refine', 'done'), ses('er-i41a', 'implement', 'unknown')] },
    { status: 'implementing' }],
  ['queued, the stage session unknown → stays queued', { row: at('queued'), facts: READY, sessions: [ses('er-i41a', 'implement', 'unknown')] }, { status: 'queued' }],
  ['⛔ stays until the coordinator decides', { row: at('blocked', 'implement failed 2 attempts (er-i41a2)'), facts: READY, sessions: [ses('er-i41a2', 'implement', 'done', { attempt: 2 })] },
    { status: 'blocked', next: 'implement failed 2 attempts (er-i41a2)' }],
  // authority (§11)
  ['not authorized → no launch; 👤 waiting for the owner\'s authorization', { row: at('queued'), facts: READY, authorized: false },
    { status: 'owner', next: 'waiting for the owner\'s authorization', actions: [event('authorization-missing', false)] }],
  ['not authorized → no merge and no lock either', { row: at('reviewing'), facts: APPROVED, sessions: [ses('er-pr55', 'review', 'done')], authorized: false },
    { status: 'owner', next: 'waiting for the owner\'s authorization', actions: [stop('er-pr55'), event('authorization-missing', false)] }],
  ['not authorized → a running session goes on', { row: at('implementing'), facts: READY, sessions: [ses('er-i41a', 'implement', 'working')], authorized: false },
    { status: 'implementing' }],
  ['authorization restored → the waiting row launches', { row: at('owner', 'waiting for the owner\'s authorization'), facts: READY },
    { status: 'implementing', actions: [launch('implement')] }],
  ['merge=auto granted → the 👤 merge row merges', { row: at('owner', 'waiting for merge authorization'), facts: APPROVED, sessions: [ses('er-pr55', 'review', 'stopped')] },
    { status: 'merging', actions: [LOCK, launch('merge')] }],
  ['merge=off and the owner merged by hand → ✅', { row: at('owner', 'waiting for merge authorization'), facts: MERGED, settings: { merge: 'off' } }, { status: 'merged' }],
  ['a worker posts an owner question and ends → 👤 with the link, and its idle session is stopped (I4)', { row: at('implementing'), facts: { ...READY, ownerQuestion: { url: URL, at: T(11) } }, sessions: [ses('er-i41a', 'implement', 'done')] },
    { status: 'owner', next: DECISION, actions: [stop('er-i41a'), event('owner-question', true)] }],
  ['an owner reply on a 👤 row → judgment', { row: at('owner', DECISION), facts: { ...READY, ...QUESTION, ownerAnswer: { at: T(11) } } },
    { status: 'owner', next: `owner replied: ${DECISION}`, actions: [event('owner-reply', true)] }],
  ['… raised once', { row: at('owner', `owner replied: ${DECISION}`), facts: { ...READY, ...QUESTION, ownerAnswer: { at: T(11) } } },
    { status: 'owner', next: `owner replied: ${DECISION}` }],
  ['a 👤 question row without a reply waits', { row: at('owner', DECISION), facts: { ...verdict('owner'), ...QUESTION } }, { status: 'owner', next: DECISION }],
  // answered (👤/⛔ → 🆕 by the owner)
  ['answered → re-checks the facts and launches only the missing stage', { row: at('queued'), facts: prFacts(), sessions: [ses('er-i41r', 'refine', 'stopped'), ses('er-i41a', 'implement', 'stopped')] },
    { status: 'reviewing', actions: [launch('review')] }],
  ['answered while the verdict still says owner → refine again with the answer', { row: at('queued'), facts: { ...verdict('owner'), ...QUESTION }, sessions: [ses('er-i41r', 'refine', 'stopped')] },
    { status: 'refining', actions: [launch('refine')] }],
  ['answered while the stage session still works → adopt it, no second session', { row: at('queued'), facts: READY, sessions: [ses('er-i41a', 'implement', 'working', { startedAt: T(11) })] },
    { status: 'implementing' }],
  // left alone
  ['⏸️ hold is left alone', { row: at('hold'), facts: READY }, { status: 'hold' }],
  ['⏭️ removed is left alone', { row: at('removed'), facts: READY, sessions: [ses('er-i41a', 'implement', 'done')] }, { status: 'removed' }],
  // #127: only the session named in a needs-input blocker can clear it.
  ['#127 AC-1 case 1: the resumed review shows the current round',
    { row: NEEDS('er-pr55'), facts: prFacts({ round: 3 }), sessions: [ses('er-pr55', 'review', 'working')] },
    at('reviewing')],
  ['#127 AC-1 case 2: the resumed refine clears its blocker',
    { row: NEEDS('er-i41r'), sessions: [ses('er-i41r', 'refine', 'working')] }, at('refining')],
  ['#127 AC-1 case 2: the resumed implement clears its blocker',
    { row: NEEDS('er-i41a'), facts: READY, sessions: [ses('er-i41a', 'implement', 'working')] }, at('implementing')],
  ['#127 AC-1 case 2: the resumed merge keeps its lock',
    { row: NEEDS('er-pr55m'), facts: APPROVED, sessions: [ses('er-pr55m', 'merge', 'working')], mergeLock: 'mine' }, at('merging')],
  ['#127 AC-1 case 3: the ended asker is stopped and its question is raised',
    { row: NEEDS('er-pr55'), facts: { ...prFacts(), ...QUESTION }, sessions: [ses('er-pr55', 'review', 'done')] },
    { ...at('owner', DECISION), actions: [stop('er-pr55'), event('owner-question', true)] }],
  ...['blocked', 'done', 'stopped', 'failed', 'limited', 'unknown'].map((state) => [
    `#127 AC-1 case 4: ${state} without a question keeps the blocker`,
    { row: NEEDS('er-pr55'), facts: prFacts(), sessions: [ses('er-pr55', 'review', state)] }, reviewBlock,
  ]),
  ['#127 AC-1 case 4: a later report cannot clear a blocked session',
    { row: NEEDS('er-pr55'), facts: prFacts({ round: 4 }), sessions: [ses('er-pr55', 'review', 'blocked')] }, reviewBlock],
  ['#127 AC-1 case 4: a question predating the ended session keeps the blocker',
    { row: NEEDS('er-pr55'), facts: { ...prFacts(), ownerQuestion: { url: URL, at: T(9) } }, sessions: [ses('er-pr55', 'review', 'done')] }, reviewBlock],
  ['#127 AC-1 case 4: another working review cannot clear the named blocker',
    { row: NEEDS('er-pr55'), facts: prFacts(), sessions: [ses('er-pr552', 'review', 'working')] }, reviewBlock],
  ...['blocked', 'stopped', 'failed', 'limited', 'unknown'].map((state) => [
    `#127 AC-1 case 4: ${state} with a newer unanswered question keeps the blocker`,
    { row: NEEDS('er-pr55'), facts: { ...prFacts(), ...QUESTION }, sessions: [ses('er-pr55', 'review', state)] }, reviewBlock,
  ]),
  ['#127 AC-1 case 4: an answered question keeps the blocker of an ended session',
    { row: NEEDS('er-pr55'), facts: { ...prFacts(), ...QUESTION, ownerAnswer: { at: T(11) } }, sessions: [ses('er-pr55', 'review', 'done')] }, reviewBlock],
  ...[
    ['er-i41a', 'implement', 1, 'stalled: no GitHub progress for 4 h (er-i41a)', READY],
    ['er-pr55', 'review', 1, 'review ended blocked', prFacts()],
    ['er-i41a2', 'implement', 2, 'implement failed 2 attempts (er-i41a2)', READY],
  ].map(([name, stage, attempt, next, facts]) => [
    `#127 AC-1 case 5: working leaves "${next}" in place`,
    { row: { ...at('blocked', next), session: name }, facts, sessions: [ses(name, stage, 'working', { attempt })] }, at('blocked', next),
  ]),
  // #127: held progress follows the recorded PR without dispatching or stopping sessions.
  ['#127 AC-4 case 1: an open recorded PR shows review without a round',
    { row: heldRow, facts: heldFacts() }, heldProgress('reviewing')],
  ['#127 AC-4 case 1: the recorded PR head replaces the held head',
    { row: heldReview, facts: heldFacts({ ...prFacts({ number: 56, round: 4 }), recorded: recorded({ round: 2 }) }) },
    heldProgress('reviewing')],
  ['#127 AC-4 case 2: a question with no session record needs the owner',
    { row: heldRow, facts: heldFacts(QUESTION) }, { ...heldProgress('owner', DECISION), actions: [event('owner-question', false)] }],
  ['#127 AC-4 case 2: a question after the latest session start needs the owner',
    { row: heldReview, facts: heldFacts(QUESTION), sessions: [ses('er-pr55', 'review', 'done')] },
    { ...heldProgress('owner', DECISION), actions: [event('owner-question', false)] }],
  ['#127 AC-4 case 2: a later session start supersedes the question',
    { row: heldRow, facts: heldFacts(QUESTION), sessions: [ses('er-i41a', 'implement', 'done'), ses('er-pr55', 'review', 'working', { startedAt: T(11) })] },
    heldProgress('reviewing')],
  ['#127 AC-4 case 2: an answered question shows review progress',
    { row: heldRow, facts: heldFacts({ ...QUESTION, ownerAnswer: { at: T(11) } }) }, heldProgress('reviewing')],
  ['#127 AC-4 case 2: the same decision is raised only once',
    { row: { ...at('owner', DECISION), held: true, pr: 55 }, facts: heldFacts(QUESTION) }, heldProgress('owner', DECISION)],
  ['#127 AC-4 case 3: the merged recorded PR waits for the open issue',
    { row: heldReview, facts: heldFacts({ recorded: mergedRecorded }) }, heldProgress('merging', 'merged; waiting for the issue to close')],
  ['#127 AC-4 case 4: the completed issue and merged recorded PR clear the hold',
    { row: heldReview, facts: heldFacts({ closedAs: 'completed', completed: true, recorded: mergedRecorded }) },
    { ...at('merged'), held: undefined, pr: 55, head: 'c0ffee1' }],
  ...[
    ['the recorded PR is absent', heldFacts({ ...prFacts(), recorded: null })],
    ['the recorded PR closed unmerged', heldFacts({ recorded: recorded({ state: 'CLOSED' }) })],
    ['the issue closed as not planned', heldFacts({ closedAs: 'not planned', recorded: mergedRecorded })],
    ['the completed issue has an open recorded PR', heldFacts({ closedAs: 'completed', completed: true })],
  ].flatMap(([reason, facts]) => [
    [`#127 AC-4 case 5: the hold is unchanged when ${reason}`,
      { row: { ...heldRow, head: 'aaaaaaa', next: 'follow-up of #40' }, facts },
      { ...at('hold', 'follow-up of #40'), held: undefined, pr: 55, head: 'aaaaaaa' }],
    [`#127 AC-4 case 5: held progress is unchanged when ${reason}`, { row: heldReview, facts }, heldReview],
  ]),
  ...[['a closing PR', prFacts()], ['no task PR', { pr: null }]].map(([source, facts]) => [
    `#127 AC-4 case 6: no recorded PR keeps the hold with ${source}`,
    { row: { ...at('hold', 'follow-up of #40'), pr: null }, facts },
    { ...at('hold', 'follow-up of #40'), held: undefined, pr: null, head: null },
  ]),
  ['#127 AC-4 case 7: automatic merge approval cannot dispatch a held row',
    { row: heldReview, facts: heldFacts({ ...APPROVED, recorded: recorded({ evidence: { ok: true }, checks: 'done' }) }) }, heldProgress('reviewing')],
  ['#127 AC-4 case 7: an ended review without approval stays held',
    { row: heldReview, facts: heldFacts(prFacts()), sessions: [ses('er-pr55', 'review', 'done')] }, heldProgress('reviewing')],
];

for (const [name, input, expected] of cases) {
  test(`advance: ${name}`, () => {
    const got = advance({
      row: row(1, 41, input.row),
      facts: { task: { action: 'publish-revision-1' }, goal: null, verdict: null, ownerQuestion: null, ownerAnswer: null, pr: null, lastActivity: T(11), ...input.facts },
      sessions: input.sessions ?? [],
      settings: { merge: 'auto', rounds: 10, ...input.settings },
      authorized: input.authorized ?? true,
      mergeLock: input.mergeLock ?? 'free',
      now: T(12),
    });
    const want = { next: '', actions: [], ...expected };
    for (const a of got.actions) if (a.type === 'event') assert.ok(typeof a.detail === 'string' && a.detail.includes('#41'), `event detail: ${a.detail}`);
    const actions = got.actions.map(({ detail, ...a }) => a);
    assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, k === 'actions' ? actions : got[k]])), want);
  });
}

// #204: a row that needed input (`<session> needs input`) whose worker the loop then found grace-stopped (`limited: 'grace'`).
const afterInput = ({ name, facts, sessions, mergeLock = 'free' }) => advance({ row: row(1, 41, NEEDS(name)), sessions, mergeLock, now: T(12),
  facts: { task: { action: 'publish-revision-1' }, goal: null, verdict: null, ownerQuestion: null, ownerAnswer: null, pr: null, lastActivity: T(11), ...facts },
  settings: { merge: 'auto', rounds: 10 }, authorized: true });

test('#204 F025 F036 a needs-input row of a grace-stopped worker follows the newest record of its stage: it names a listed one, and a launch or a reservation only registering is pending, in every stage', () => {
  for (const [name, stage, facts, status, mergeLock] of [['er-i41r', 'refine', {}, 'refining'], ['er-i41a', 'implement', READY, 'implementing'],
    ['er-pr55', 'review', prFacts(), 'reviewing'], ['er-pr55m', 'merge', APPROVED, 'merging', 'mine']]) {
    const stopped = ses(name, stage, 'stopped', { limited: 'grace', endedAt: T(11) });
    const decided = (sessions) => { const got = afterInput({ name, facts, mergeLock, sessions }); return [got.status, got.next, got.session, got.pending, got.actions.filter((a) => a.type === 'launch')]; };
    assert.deepEqual(decided([stopped, ses(`${name}2`, stage, 'working', { startedAt: T(11) })]), [status, '', `${name}2`, false, []], stage); // a restart before the ledger named the replacement
    assert.deepEqual(decided([stopped, ses(`${name}2`, stage, 'working', { id: null, startedAt: T(11) })]), [status, '', name, true, []], stage); // F036: saved before its launch, never listed
    assert.deepEqual(decided([stopped]), [status, '', name, true, [launch(stage)]], stage); // no replacement yet: one launches at the same attempt
  }
  const reserved = [ses('er-i41a', 'implement', 'stopped', { limited: 'grace' }), ses('er-i41a2', 'implement', 'stopped', { id: null, startedAt: T(11) })]; // never launched
  const checks = afterInput({ name: 'er-i41a', facts: prFacts({ evidence: { ok: true }, checks: 'pending' }), sessions: reserved });
  assert.deepEqual([checks.status, checks.next, checks.session, checks.pending], ['reviewing', 'waiting for checks to finish', 'er-i41a', false]); // a wait names no reservation
});

test('#204 F028 a closed issue ends a needs-input row of a grace-stopped worker at issue-closed, before its stage or a question', () => {
  const closed = { ...READY, closedAs: 'not planned' };
  for (const state of ['limited', 'stopped']) {
    for (const facts of [closed, { ...closed, ...QUESTION }]) { // a question the worker asked after it started
      const got = afterInput({ name: 'er-i41a', facts, sessions: [ses('er-i41a', 'implement', state, { limited: 'grace' })] });
      assert.deepEqual([got.status, got.next, got.actions.map(({ detail, ...a }) => a)],
        ['blocked', 'issue closed (not planned) without a merged PR of this batch', [event('issue-closed', true)]], `${state}, question: ${!!facts.ownerQuestion}`);
    }
  }
});

test('#204 F025 a needs-input row of a grace-stopped worker names the worker it adopts in another stage, which needs input itself', () => {
  const stopped = ses('er-i41a', 'implement', 'stopped', { limited: 'grace', endedAt: T(11) });
  const finished = ses('er-i41a2', 'implement', 'done', { startedAt: T(11) }); // a replacement the row does not name yet
  for (const [facts, adopted, stage] of [[{}, 'er-i41r2', 'refine'], [prFacts(), 'er-pr55', 'review']]) { // a new task revision, or the PR is in
    for (const sessions of [[stopped], [stopped, finished]]) {
      const got = afterInput({ name: 'er-i41a', facts, sessions: [...sessions, ses(adopted, stage, 'blocked', { startedAt: T(11, 30) })] });
      assert.deepEqual([got.status, got.next, got.session, got.actions.filter((a) => a.type === 'launch')], ['blocked', `${adopted} needs input`, adopted, []], `${stage}, ${sessions.length}`);
    }
  }
});

test('#204 F034 under a hold the relaunch for a needs-input row of a grace-stopped worker is pending, and with the hold gone it launches at the same attempt', () => {
  const hold = { labelHolds: ['issue example-org/example-repo#41'] };
  for (const [name, stage, facts, mergeLock] of [['er-i41r', 'refine', {}], ['er-i41a', 'implement', READY], ['er-pr55', 'review', prFacts()], ['er-pr55m', 'merge', APPROVED, 'mine']]) {
    const sessions = [ses(name, stage, 'limited', { limited: 'grace', attempt: 2 })];
    const held = afterInput({ name, facts: { ...facts, ...hold }, mergeLock, sessions });
    assert.deepEqual([held.status, held.session, held.pending, held.actions.filter((a) => a.type === 'launch')], ['blocked', name, true, []], stage); // the loop keeps the row (decision 18)
    const released = afterInput({ name, facts, mergeLock, sessions });
    assert.deepEqual([released.session, released.pending, released.actions.filter((a) => a.type === 'launch')], [name, true, [launch(stage, 2)]], stage); // the loop names the worker it launches
  }
});

test('#204 decision 18: a needs-input row is pending only for its grace-stopped worker; any other row decides and defers as before', () => {
  const blocked = row(1, 41, NEEDS('er-i41a'));
  for (const limited of [true, undefined]) {
    for (const labelHolds of [[], ['issue example-org/example-repo#41']]) {
      const got = afterInput({ name: 'er-i41a', facts: { ...READY, labelHolds }, sessions: [ses('er-i41a', 'implement', 'stopped', { limited })] });
      assert.deepEqual([got.status, got.next, 'session' in got, 'pending' in got, got.actions], ['blocked', 'er-i41a needs input', false, false, []], `${limited}, ${labelHolds.length}`);
    }
  }
  assert.deepEqual(deferLaunch(blocked, READY), { status: 'blocked', next: 'ready verdict for revision 2' }); // as on the base, a needs-input row included
});
