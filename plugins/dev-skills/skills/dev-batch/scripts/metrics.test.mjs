import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { batchSummary, costAlerts, sessionRecord, summarizeTranscript } from './metrics.mjs';

const read = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8').split('\n');
const main = read('transcript-main.jsonl');

test('duplicate message ids count once with the field maxima', () => {
  const s = summarizeTranscript(main, []);
  assert.equal(s.requests, 2);
  assert.deepEqual(s.tokens, { input: 30, output: 55, cacheWrite: 100, cacheRead: 4000 });
  assert.equal(s.peakContext, 20 + 3000);
  assert.deepEqual(s.models, ['claude-opus-x']);
  assert.equal(s.activeSeconds, 60); // gap between the two requests; the synthetic and truncated lines add nothing
  assert.equal(s.startedAt, '2026-01-01T10:00:00Z');
});

test('subagent usage is added', () => {
  const s = summarizeTranscript(main, [read('transcript-sub.jsonl')]);
  assert.equal(s.requests, 3);
  assert.equal(s.tokens.input, 37);
  assert.equal(s.tokens.cacheRead, 4500);
});

test('compactions and goal checks are read', () => {
  const s = summarizeTranscript(main, []);
  assert.deepEqual(s.compactions, [{ at: '2026-01-01T10:01:30Z', trigger: 'auto', pre: 300000, post: 20000 }]);
  assert.deepEqual(s.goal, { met: 1, notMet: 1 });
  assert.equal(s.costUsd, 2.5);
  assert.equal(s.rateLimits, 1); // error: rate_limit
  assert.equal(s.apiErrors, 2); // server_error and authentication_failed
  assert.equal(s.denials, 1);
});

test('no cost-state -> costUsd null', () => {
  assert.equal(summarizeTranscript(read('transcript-sub.jsonl'), []).costUsd, null);
});

test('sessionRecord carries the session, row and settings fields', () => {
  const r = sessionRecord({ session: { name: 'x-i1a', stage: 'implement', id: 'sid', account: 'A1' }, row: { issue: 1, pr: 2 }, settings: { effort: 'xhigh', autocompact: '300k' }, summary: summarizeTranscript(main, []), outcome: 'fact reached' });
  assert.equal(r.task, 1); assert.equal(r.pr, 2); assert.equal(r.effort, 'xhigh'); assert.equal(r.tokens.output, 55); assert.equal(r.outcome, 'fact reached');
});

test('batch summary: mean and median per stage; cost per merged PR', () => {
  const ev = (at, type, task, stage) => ({ at: `2026-01-01T${at}Z`, type, task, stage });
  const events = [
    ev('10:00:00', 'launch', 'i1', 'refine'), ev('10:10:00', 'stage-done', 'i1', 'refine'),
    ev('10:00:00', 'launch', 'i2', 'refine'), ev('10:30:00', 'stage-done', 'i2', 'refine'),
    ev('10:00:00', 'launch', 'i3', 'refine'), ev('11:00:00', 'stage-done', 'i3', 'refine'),
    ev('12:00:00', 'launch', 'i1', 'merge'), ev('12:10:00', 'stage-done', 'i1', 'merge'),
    ev('12:00:00', 'launch', 'i2', 'merge'), ev('12:20:00', 'stage-done', 'i2', 'merge'),
  ];
  const rec = (stage, cost, goal = { met: 0, notMet: 0 }) => ({ stage, costUsd: cost, goal, compactions: [], tokens: { cacheRead: 10 } });
  const s = batchSummary(events, [rec('implement', 10, { met: 1, notMet: 2 }), rec('review', 5), rec('implement', 3)]);
  assert.deepEqual(s.stages.refine, { mean: 2000, median: 1800 });
  assert.deepEqual(s.stages.merge, { mean: 900, median: 900 });
  assert.deepEqual(s.tasks, { i1: { refine: 600, merge: 600 }, i2: { refine: 1800, merge: 1200 }, i3: { refine: 3600 } }); // §16 per task
  assert.equal(s.costPerMergedPr, 9);
  assert.equal(s.measures.implementSessionsGoalMet, 1);
  assert.equal(s.measures.refineToLastMerge.mean, (2 * 3600 + 10 * 60 + 2 * 3600 + 20 * 60) / 2);
});

const merged = [{ at: '2026-01-01T12:10:00Z', type: 'stage-done', task: 41, stage: 'merge' }];
const implement = {
  task: 41, stage: 'implement', name: 's41a', costUsd: 4, goal: { met: 1, notMet: 2 },
  tokens: { cacheRead: 30 }, compactions: [{ trigger: 'auto' }],
};

test('batch summary counts a triplicated implement session once across all measures', () => {
  const session = { ...implement, sessionId: 'a' };
  const review = { task: 41, stage: 'review', sessionId: 'b', costUsd: 3, tokens: { cacheRead: 10 } };
  const summary = batchSummary(merged, [session, { ...session }, { ...session }, review]);
  assert.deepEqual(summary, batchSummary(merged, [session, review]));
  assert.equal(summary.costPerMergedPr, 7);
  assert.equal(summary.measures.implementSessions, 1);
  assert.equal(summary.measures.goalNotMetContinuations, 2);
});

test('batch summary uses the last cost, goal checks and usage for a session ID', () => {
  const first = { ...implement, sessionId: 'a' };
  const last = { ...first, costUsd: 2, goal: { met: 0, notMet: 3 }, tokens: { cacheRead: 50 }, compactions: [] };
  const summary = batchSummary(merged, [first, last]);
  assert.equal(summary.costPerMergedPr, 2);
  assert.equal(summary.measures.implementSessionsGoalMet, 0);
  assert.equal(summary.measures.goalNotMetContinuations, 3);
  assert.deepEqual(summary.measures.costPerSessionByStage, { implement: 2 });
  assert.deepEqual(summary.measures.cacheReadsPerSessionByStage, { implement: 50 });
  assert.equal(summary.measures.compactionsPerImplementSession, 0);
});

test('batch summary groups sessions without IDs by name and keeps IDs separate from names', () => {
  const count = (...records) => batchSummary([], records).measures.implementSessions;
  assert.equal(count(implement, { ...implement, name: 's41b' }), 2);
  assert.equal(count(implement, { ...implement }), 1);
  assert.equal(count(implement, { ...implement, sessionId: '' }), 1);
  assert.equal(count(implement, { ...implement, sessionId: 42 }), 1);
  assert.equal(count(implement, { ...implement, sessionId: implement.name }), 2);
  assert.equal(count({ ...implement, sessionId: 'a' }, { ...implement, sessionId: 'b' }), 2);
});

test('error lines without an error field fall back to the text', () => {
  const line = (text) => JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { model: '<synthetic>', content: [{ type: 'text', text }] } });
  const s = summarizeTranscript([line('API Error: rate limit reached'), line('API Error: boom')], []);
  assert.deepEqual([s.rateLimits, s.apiErrors], [1, 1]);
});

// #58, AC-2: a row's recorded cost is the sum of its non-null costUsd; the median covers every row with one.
const cost = (task, costUsd, name = `s${task}`) => ({ name, stage: 'implement', task, costUsd });
const ABC = [cost(41, 10), cost(43, 10), cost(44, 10)];

test('cost alert ignores eleven copies of a single $2 session', () => {
  const copies = Array.from({ length: 11 }, () => ({ task: 1, sessionId: 'a', costUsd: 2 }));
  assert.deepEqual(costAlerts([...copies, cost(2, 2), cost(3, 2)], 3), []);
});

test('cost alert uses the last cost for a session ID even if its name changed', () => {
  const first = { ...cost(45, 4, 's45a'), sessionId: 'a' };
  const last = { ...cost(45, 9, 's45b'), sessionId: 'a' };
  assert.deepEqual(costAlerts([cost(41, 3), cost(43, 3), cost(44, 3), first, last], 2), [{ task: 45, cost: 9, median: 3 }]);
  const x = { ...cost(50, 31, 's50a'), sessionId: 'x' };
  const y = { ...cost(51, 32), sessionId: 'y' };
  const interleaved = [...ABC, x, y, { ...x, name: 's50b', costUsd: 33 }];
  assert.deepEqual(costAlerts(interleaved, 3), [{ task: 50, cost: 33, median: 10 }, { task: 51, cost: 32, median: 10 }]);
});

test('cost alert counts each line without a usable session ID or name separately', () => {
  const records = [{ task: 45, costUsd: 20 }, { task: 45, costUsd: 11 }];
  assert.deepEqual(costAlerts([...ABC, ...records], 3), [{ task: 45, cost: 31, median: 10 }]);
  for (const name of ['', 42]) {
    assert.deepEqual(costAlerts([...ABC, ...records.map(r => ({ ...r, name }))], 3), [{ task: 45, cost: 31, median: 10 }]);
  }
});

test('cost alert: a row above the multiple of the median alerts once, the others never (AC-2 a)', () => {
  const records = [...ABC, cost(45, 20, 's45a'), cost(45, 11, 's45b')];
  assert.deepEqual(costAlerts(records, 3), [{ task: 45, cost: 31, median: 10 }]);
  assert.deepEqual(costAlerts([...records, cost(45, 11, 's45b')], 3), [{ task: 45, cost: 31, median: 10 }]);
  assert.deepEqual(costAlerts(records, 3, [45]), []); // already alerted
  assert.deepEqual(costAlerts(records, 'off'), []);
});

test('cost alert: exactly the multiple of the median does not pass (AC-2 b)', () => {
  assert.deepEqual(costAlerts([...ABC, cost(45, 30)], 3), []);
});

test('cost alert: the median is over rows, not records (AC-2 a)', () => {
  // Rows 41, 43 and 44 cost $10 each in two records: the row median is $10, so 45's $20 does not pass. Over records it would be $5.
  const two = (task) => [cost(task, 5, `s${task}a`), cost(task, 5, `s${task}b`)];
  assert.deepEqual(costAlerts([...two(41), ...two(43), ...two(44), cost(45, 20)], 3), []);
});

test('cost alert: null costs add nothing, a row with none is left out of the median, a median of 0 alerts nothing (AC-2 d)', () => {
  // 45's null record adds nothing: 31 is still its cost.
  assert.deepEqual(costAlerts([...ABC, cost(45, 20, 's45a'), cost(45, null), cost(45, 11, 's45b')], 3), [{ task: 45, cost: 31, median: 10 }]);
  // 46–49 have only null costs. Counted as 0 they would make the median 5 (0, 0, 0, 0, 10, 10, 10, 16), and 16 would pass.
  const nulls = [46, 47, 48, 49].map((task) => cost(task, null));
  assert.deepEqual(costAlerts([...ABC, cost(45, 16), ...nulls], 3), []);
  assert.deepEqual(costAlerts([...ABC, cost(45, 16), ...nulls.map((r) => ({ ...r, costUsd: 0 }))], 3), [{ task: 45, cost: 16, median: 5 }]);
  assert.deepEqual(costAlerts([cost(41, 0), cost(43, 0), cost(44, 5)], 3), []); // median 0
  assert.deepEqual(costAlerts([cost(41, null)], 3), []);
  assert.deepEqual(costAlerts([], 3), []);
});

// ---- #56 (D9): a v=2 batch keys records by repository and issue; a record without `repo` is the source's ----
const ER = 'example-org/example-repo';
const EL = 'example-org/example-lib';

test('sessionRecord names the row\'s repository in a v=2 batch and none in v=1 (#56 AC1.n, AC2.d)', () => {
  const rec = (row) => sessionRecord({ session: { name: 'el-i7r', stage: 'refine', id: 'sid', account: 'A1' }, row, settings: {}, summary: summarizeTranscript(main, []), outcome: 'fact reached' });
  assert.deepEqual([rec({ repo: EL, issue: 7, pr: null }).task, rec({ repo: EL, issue: 7, pr: null }).repo], [7, EL]);
  assert.equal(Object.hasOwn(rec({ issue: 7, pr: null }), 'repo'), false);
});

test('cost alert by repository and issue: el#7 alone passes twice the batch median (#56 AC1.n)', () => {
  const at = (repo, task, costUsd, attempt = 'a') => ({ name: `${repo}-${task}${attempt}`, stage: 'implement', task, ...(repo !== ER && { repo }), costUsd }); // er's records name no repo
  const records = [at(ER, 7, 1), at(EL, 7, 5), at(ER, 9, 1), at(EL, 9, 1)];
  assert.deepEqual(costAlerts(records, 2, [], ER), [{ task: 7, repo: EL, cost: 5, median: 1 }]);
  assert.deepEqual(costAlerts(records, 2), []); // by issue number alone #7 costs $6 against a median of $4
  assert.deepEqual(costAlerts(records, 2, [`${EL}#7`], ER), []); // already alerted
  // er#7 at $9: costs 9, 5, 1, 1 make the median $3, which $9 passes twice over
  assert.deepEqual(costAlerts([...records, at(ER, 7, 8, 'b')], 2, [`${EL}#7`], ER), [{ task: 7, repo: ER, cost: 9, median: 3 }]);
});

test('batchSummary reports er#7 and el#7 as two tasks with their own stage durations (#56 AC1.n)', () => {
  const ev = (at, type, repo, task, stage) => ({ at: `2026-01-01T${at}Z`, type, task, ...(repo !== ER && { repo }), stage });
  const events = [
    ev('10:00:00', 'launch', ER, 7, 'refine'), ev('10:10:00', 'stage-done', ER, 7, 'refine'),
    ev('10:00:00', 'launch', EL, 7, 'refine'), ev('10:30:00', 'stage-done', EL, 7, 'refine'),
  ];
  assert.deepEqual(batchSummary(events, [], ER).tasks, { [`${ER}#7`]: { refine: 600 }, [`${EL}#7`]: { refine: 1800 } });
});
