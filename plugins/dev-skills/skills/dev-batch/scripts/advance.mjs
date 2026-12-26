// Dependency layers and dispatch order (§7), and the per-stage state machine (§9–§12). Pure functions, no I/O.
import { isHeld } from './ledger.mjs';

// B1 = no deps inside the batch; a dependency outside the batch counts as met. A cycle is named by its members.
// `issue` and `deps` hold row keys: issue numbers, or `owner/repo#N` in a `v=2` ledger (#56).
export function layers(tasks) {
  const known = new Set(tasks.map((t) => t.issue));
  const deps = new Map(tasks.map((t) => [t.issue, t.deps.filter((d) => known.has(d))]));
  const batches = new Map();
  while (batches.size < deps.size) {
    const ready = [...deps].filter(([i, ds]) => !batches.has(i) && ds.every((d) => batches.has(d)));
    if (!ready.length) {
      // Every unplaced task has an unplaced dep, so walking deps must revisit one: that loop is the cycle.
      const seen = [];
      let at = [...deps.keys()].find((i) => !batches.has(i));
      while (!seen.includes(at)) { seen.push(at); at = deps.get(at).find((d) => !batches.has(d)); }
      return { cycle: seen.slice(seen.indexOf(at)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) }; // numbers, or `owner/repo#N` keys (#56)
    }
    // A task lands one layer above its deepest dep. Placing this round's `ready` together is safe: none depends on another.
    for (const [i, ds] of ready) batches.set(i, Math.max(0, ...ds.map((d) => batches.get(d))) + 1);
  }
  return { batches };
}

// Queued or waiting, and every dep met: merged, or with no row in the batch (same rule as layers).
export function dependenciesMet(row, rowsByIssue, mergedIssues) {
  return row.deps.every((d) => mergedIssues.has(d) || !rowsByIssue.has(d) || rowsByIssue.get(d).status === 'merged');
}
export function dispatchable(row, rowsByIssue, mergedIssues) {
  return (row.status === 'queued' || row.status === 'waiting') && dependenciesMet(row, rowsByIssue, mergedIssues);
}

// Highest issue priority first (unlabelled ranks as P2). Within a priority, numbered layers sort lowest first,
// followed by rows without a finite layer. The stable sort keeps ledger order for ties.
const rank = (priority) => priority ?? 2;
function compareLayers(a, b) {
  if (!Number.isFinite(a)) return Number.isFinite(b) ? 1 : 0;
  if (!Number.isFinite(b)) return -1;
  return a - b;
}
export const dispatchOrder = (rows) => [...rows].sort((a, b) => rank(a.priority) - rank(b.priority) || compareLayers(a.batch, b.batch));

// ---- The stage state machine ----

const STATUS_OF = { refine: 'refining', implement: 'implementing', review: 'reviewing', merge: 'merging' };
const STAGE_OF = Object.fromEntries(Object.entries(STATUS_OF).map(([stage, status]) => [status, stage]));
// How far GitHub's facts have got (see `wanted`); a session's stage is finished once this rank is past it.
const RANK = { refine: 0, implement: 1, 'no-goal': 1, owner: 1, 'not-ready': 1, review: 2, checks: 3, merge: 3, 'await-close': 4, merged: 4 };
const LIVE = new Set(['working', 'blocked', 'limited', 'unknown']);
const IDLE = new Set(['done', 'blocked', 'limited']); // stoppable once the stage's fact is in; never working or unknown
const JUDGMENT = new Set(['refine-not-ready', 'refine-owner-unknown', 'owner-reply', 'implement-handoff', 'review-blocked', 'review-budget-exhausted', 'stall', 'stage-failed', 'merge-stopped', 'session-blocked', 'issue-closed']);
const ATTEMPTS = 2;
const STALL_MS = 4 * 60 * 60 * 1000;

// Next texts that are waits, not decisions: a row showing one re-reads GitHub every tick.
const WAITING = {
  authorization: "waiting for the owner's authorization",
  merge: 'waiting for merge authorization',
  lock: 'waiting for the merge lock',
  checks: 'waiting for checks to finish',
  closure: 'merged; waiting for the issue to close',
};
export const awaitingLaunch = row => ['queued', 'waiting'].includes(row.status)
  || [WAITING.checks, WAITING.lock, WAITING.merge, WAITING.authorization].includes(row.next);

// For a closed issue, issueFacts selects a PR only when the issue was completed.
export const mergeCompletesRow = (f) => f?.pr?.merged && (f.pr.closesIssue || !!f.closedAs);

// A merge finishes the worker's stage even when the row must wait for the issue to close.
function wanted(f) {
  if (mergeCompletesRow(f)) return 'merged';
  if (f.pr?.merged) return 'await-close';
  if (f.closedAs) return 'closed';
  if (f.pr) return !f.pr.evidence.ok ? 'review' : f.pr.checks === 'pending' ? 'checks' : 'merge';
  const state = f.task?.action === 'use-current' && f.verdict?.revision === f.task.revision ? f.verdict.state : null;
  if (state === 'ready') return f.goal ? 'implement' : 'no-goal'; // the implement prompt is the /goal line verbatim
  return state ?? 'refine';
}

export const stageReached = (stage, facts) => RANK[stage] < RANK[wanted(facts)];
// A prompt after an interrupted stop still leaves the reviewer's result pending.
export const awaitingReviewer = reviewer => ['working', 'blocked', 'unknown'].includes(reviewer?.state);
// A worker can ask before adoption. The stall clock still starts at startedAt.
export const questionStart = session => session?.listedStart ?? session?.startedAt;
// A question found at adoption can have the same timestamp as the listed start.
const afterStart = (q, s) => Date.parse(q.at) > Date.parse(questionStart(s))
  || (s?.resetQuestion === null && Date.parse(q.at) === Date.parse(s.listedStart));

export const checkpoint = (at) => `awaiting coordinator refinement requested ${at}`;
export const selectOwner = 'select --refine-owner coordinator or native at takeover';
export const verdictKey = ({ task, verdict }) => verdict && [task?.commentId, task?.revision, verdict.revision, verdict.state, verdict.id ?? verdict.at].join('/');
export const refineBaseline = facts => ({ verdict: verdictKey(facts), question: facts.ownerQuestion?.url ?? null });

export function refinements(rows, receipts, source, display) {
  return rows.filter(r => r.status === 'refining' && r.next?.startsWith(checkpoint(''))).map(row => {
    const matches = receipts.filter(e => e?.type === 'coordinator-refine' && (e.repo ?? source) === (row.repo ?? source) && e.task === row.issue && checkpoint(e.at) === row.next);
    const event = matches.find(e => e.detail?.selection === display.selection) ?? matches.at(-1);
    const active = event?.detail?.command && display.refineOwner === 'coordinator' && event.detail.selection === display.selection;
    return { ...row, stage: 'refine', name: `coordinator #${row.issue}`, startedAt: event?.at, state: active ? 'working' : 'stopped', slots: event?.detail?.slots ?? null, event };
  });
}

// A suspended launch leaves the row at its current stage, so an ended attempt keeps its retry number.
export function deferLaunch(row, facts) {
  const step = wanted(facts);
  const checkpoint = step === 'merge' ? `approval at ${facts.pr.head}`
    : step === 'review' ? `awaiting review of PR #${facts.pr.number}`
    : step === 'implement' ? `ready verdict for revision ${facts.verdict.revision}` : '';
  return { status: row.status, next: row.status === 'owner' || row.next.startsWith('coordinator PR handoff for ') ? row.next : checkpoint };
}

// A grace stop can interrupt an input wait. Keep owner edits to the status and the
// original Session cell, even when Next names a different worker of the same row.
export function recoverInputRow(row, workers, prior = row, prompts) {
  if (prior.status !== 'blocked') return row;
  const worker = workers.findLast(r => row.next === `${r.name} needs input`);
  if (worker?.limited !== 'grace' || worker.state === 'unknown' || prompts?.has(worker)) return row;
  return { ...row, status: row.status === 'blocked' ? STATUS_OF[worker.stage] : row.status, next: '' };
}

const keep = (row) => ({ status: row.status, ...(row.held && { held: true }), pr: row.pr, head: row.head, next: row.next, actions: [] });

/**
 * One row's next status and the actions for the loop. `sessions` are the row's session records in launch order;
 * `mergeLock` is 'free', 'mine' (this row holds it) or 'held' (another row does); `now` is an ISO time or a Date.
 * Launch actions carry the stage and attempt; naming the session and choosing the account are the loop's.
 * An event is raised only when the row's status or Next changes, so repeating a tick raises nothing new.
 */
export function advance({ row, facts, sessions, settings, authorized, mergeLock, now, assignment, refineOwner, requestRefine, refineWait }) {
  if (!row.status || row.status === 'removed') return keep(row);
  if (facts.directPr) return { ...keep(row), next: `inspect PR #${row.issue} (PR task)` };
  const baseline = assignment ? assignment.event?.detail : refineWait; // Retire the exact question known at dispatch.
  const last = sessions.at(-1);
  const source = assignment ? { startedAt: row.next.slice(checkpoint('').length) } : last;
  let q = baseline && !isHeld(row) && baseline.question === facts.ownerQuestion?.url ? null : facts.ownerQuestion;
  if (q && !baseline && row.status === 'refining' && (questionStart(source) ? !afterStart(q, source) : q.beforeVerdict)) q = null;
  if (q?.beforeVerdict && row.status === 'owner' && row.next.startsWith('decision needed on ') && !isHeld(row)) q = null;
  const ref = row.repo ? `${row.repo}#${row.issue}` : `#${row.issue}`; // #56: a `v=2` row names its repository
  const decision = q ? `[decision on ${ref}](${q.url})` : `decision needed on ${ref}`;
  const to = (status, next = '', ...actions) => ({ status, next, actions });
  const pendingQuestion = !!q?.url && !facts.ownerAnswer && !isHeld(row) && !facts.labelHolds?.length;
  const judgment = kind => kind === 'owner-question' ? pendingQuestion : JUDGMENT.has(kind);
  const halt = (status, next, kind) => to(status, next, { type: 'event', kind, judgment: judgment(kind), detail: `${ref}: ${next}` });
  const currentHandoff = s => s.handoff && s.commentId === facts.task?.commentId && s.revision === facts.task?.revision;
  function hasQuestion(s, answered = false) {
    if (!q) return false;
    if (!s) return true;
    if (s.resetQuestion === undefined ? answered : q.url === s.resetQuestion) return false;
    return afterStart(q, s);
  }
  // The owner's manual pause retains the legacy progress display for its recorded PR.
  function manualProgress() {
    const implement = sessions.findLast((s) => s.stage === 'implement');
    let recorded = row.pr == null ? null : facts.recorded;
    if (row.pr == null && implement && implement.name === row.session && !['working', 'unknown'].includes(implement.state)) {
      recorded = facts.pr;
      if (!recorded && currentHandoff(implement)) {
        return { ...keep(row), next: `coordinator PR handoff for ${implement.name}` };
      }
    }
    if (!recorded) return keep(row);
    const pr = { pr: recorded.number, head: recorded.head.slice(0, 7) };
    if (facts.closedAs) return facts.completed && recorded.merged ? { ...pr, ...to('merged') } : keep(row);
    if (recorded.merged) return { ...pr, held: true, ...to('merging', WAITING.closure) };
    if (recorded.state !== 'OPEN') return keep(row);
    if (!facts.ownerAnswer && hasQuestion(sessions.at(-1))) {
      const raised = row.status === 'owner' && row.next === decision;
      return { ...pr, held: true, ...(raised ? to('owner', decision) : halt('owner', decision, 'owner-question')) };
    }
    return { ...pr, held: true, ...to('reviewing') };
  }
  const liveMerge = !facts.pr?.merged && sessions.some(s => s.stage === 'merge' && LIVE.has(s.state));
  const lock = needed => needed && mergeLock === 'free' ? [{ type: 'lock' }] : !needed && mergeLock === 'mine' ? [{ type: 'unlock' }] : [];
  if (isHeld(row)) {
    const progress = manualProgress();
    for (const s of sessions) {
      if (IDLE.has(s.state) && stageReached(s.stage, facts)) progress.actions.push({ type: 'stop', session: s.name });
    }
    progress.actions.push(...lock(liveMerge));
    return { ...progress, refineWait };
  }

  const answered = row.status === 'queued' || (row.status === 'waiting' && row.next !== selectOwner);
  const replied = row.status === 'owner' && facts.ownerAnswer && q && row.next === `owner replied: ${decision}`;
  const nativeRefiner = sessions.findLast(s => s.stage === 'refine' && s.name === row.session);
  let want = wanted(facts);
  // The owner answered or unblocked (👤/⛔ → 🆕): refine again with the answer instead of stopping on the old verdict.
  if (baseline && !facts.pr && !facts.closedAs) {
    if (want === 'refine' || baseline.verdict === verdictKey(facts)) want = q && q.url !== baseline.question ? 'owner' : 'refine';
  } else if (answered && (want === 'owner' || want === 'not-ready')) want = 'refine';
  // A native refiner must produce its own result. Adopted and older records have no launch verdict.
  if (!baseline && !facts.pr && !facts.closedAs && nativeRefiner?.launchVerdict
      && nativeRefiner.launchVerdict === verdictKey(facts)) want = 'refine';
  const latest = (stage) => sessions.filter((s) => s.stage === stage).at(-1);
  const liveRefiner = sessions.findLast(s => s.stage === 'refine' && LIVE.has(s.state));
  const launch = (stage, attempt) => to(STATUS_OF[stage], '', { type: 'launch', stage, attempt });

  // Move to what GitHub asks for, adopting a live session of that stage instead of starting a second one.
  function goTo(step) {
    if (step === 'checks') return to('reviewing', WAITING.checks);
    if (step === 'owner') return halt('owner', decision, 'owner-question');
    if (step === 'not-ready') return halt('blocked', 'refine: not ready', 'refine-not-ready');
    if (step === 'no-goal') return halt('blocked', 'ready verdict without a /goal line', 'stage-failed');
    const s = step === 'refine' ? liveRefiner ?? (baseline ? null : nativeRefiner) : latest(step);
    // A held retry keeps its attempt across a dependency wait. An owner reset starts at attempt 1.
    const retry = s && !s.handoff && row.status === 'waiting' && s.name === row.session && !s.requeued;
    if (s && (LIVE.has(s.state) || currentHandoff(s) || retry || (answered && s.announcedReview && facts.pr?.reviewEnded))) {
      const adopted = inStage(step, s);
      return step === 'refine' && adopted ? { ...adopted, session: s.name } : adopted;
    }
    if (step !== 'merge') return launch(step, 1);
    if (settings.merge !== 'auto') return to('owner', WAITING.merge);
    return mergeLock === 'held' ? to('reviewing', WAITING.lock) : launch('merge', 1);
  }

  // The row is in `stage`, whose latest session is `s` (if any).
  function inStage(stage, s) {
    if (s?.state === 'unknown') return null; // Review Focus 3: never relaunch or stop what cannot be seen
    if (s?.state === 'working') {
      // The stall clock starts at the newest GitHub activity, but never before the session itself started.
      const since = Math.max(Date.parse(facts.lastActivity) || 0, Date.parse(s.startedAt) || 0);
      if (since && +new Date(now) - since >= STALL_MS) return halt('blocked', `stalled: no GitHub progress for 4 h (${s.name})`, 'stall');
      return to(STATUS_OF[stage], s === assignment ? row.next : '');
    }
    // §11: a worker that needs the owner posts its question and ends.
    if (s && !replied && hasQuestion(s, answered)) return halt('owner', decision, 'owner-question');
    if (want !== stage || !s) return goTo(want);
    if (stage === 'implement' && currentHandoff(s)) {
      return halt('implementing', `coordinator PR handoff for ${s.name}`, 'implement-handoff');
    }
    if (s.state === 'blocked') return halt('blocked', `${s.name} needs input`, 'session-blocked');
    const ended = stage === 'review' && s.id && facts.pr.reviewEnded;
    if (ended && announced) return launch(stage, 1);
    if (ended) return halt('blocked', `review ended ${ended}`, `review-${ended}`);
    // §12: a usage limit, even once stopped, is not a failed attempt; nor is a record that never got a session id
    // (recorded before its launch, then never launched or listed: a crash in between).
    if (s.state === 'limited' || s.limited || !s.id) return launch(stage, s.attempt);
    // Idle or ended without the stage's fact.
    if (stage === 'merge') return halt('merging', `merge stopped: ${s.name} ended without merging`, 'merge-stopped'); // no retry without a new fact
    if (s.attempt >= ATTEMPTS) return halt('blocked', `${stage} failed ${s.attempt} attempts (${s.name})`, 'stage-failed');
    return launch(stage, s.attempt + 1);
  }

  // A limit can arrive while the row is waiting on an earlier judgment.
  const reviewer = latest('review');
  const announced = reviewer?.announcedReview && reviewer.announcedReview === facts.pr?.reviewUrl;
  const stopped = replied && reviewer?.state === 'stopped' && reviewer.limited;
  const standing = replied || (row.status === 'blocked' && !announced && !row.next.startsWith('review ended ') && !row.next.endsWith(' needs input'));
  const limited = standing && (reviewer?.state === 'limited' || stopped);
  // An interrupted stop can retry the announcement only while the review still needs one.
  const interrupted = reviewer?.reviewStop && !awaitingReviewer(reviewer)
    && ['blocked', 'queued'].includes(row.status) && !(row.resetFrom ?? row.next).startsWith('review ended ');
  let out;
  if (want === 'review' && reviewer?.id && facts.pr.reviewEnded && (interrupted || limited)) out = inStage('review', reviewer);
  else if (want === 'merged') out = to('merged');
  else if (want === 'await-close') out = to('merging', WAITING.closure);
  else if (requestRefine && !assignment && !facts.pr && !facts.closedAs) out = refineWait ? goTo(want) : launch('refine', 1);
  else if (row.status === 'blocked' && row.session && row.next === `${row.session} needs input`) {
    const s = sessions.findLast((x) => x.name === row.session);
    if (s?.state === 'working') out = inStage(s.stage, s);
    else if (s?.state === 'done' && !facts.ownerAnswer && hasQuestion(s)) out = halt('owner', decision, 'owner-question');
    else out = to(row.status, row.next);
  } else if (row.status === 'merged' || row.status === 'blocked') out = to(row.status, row.next);
  else if (want === 'closed') out = halt('blocked', `issue closed (${facts.closedAs}) without a merged PR of this batch`, 'issue-closed');
  else if (assignment) {
    out = want === 'refine' && assignment.state === 'working' ? inStage('refine', assignment) : goTo(want);
  } else if (row.status === 'refining') {
    out = nativeRefiner && (!liveRefiner || LIVE.has(nativeRefiner.state)) ? inStage('refine', nativeRefiner) : goTo(want);
  } else if (!refineWait && row.status === 'owner' && row.next !== WAITING.authorization && row.next !== WAITING.merge) {
    out = !q ? to('owner', row.next) : facts.ownerAnswer ? halt('owner', `owner replied: ${decision}`, 'owner-reply') : goTo('owner');
  } else if (STAGE_OF[row.status] && row.next !== WAITING.checks && row.next !== WAITING.lock) {
    const stage = STAGE_OF[row.status];
    const s = latest(stage);
    // Only the first capacity wait clears Session. A reused handoff can predate the last review.
    const pendingReview = stage === 'review' && !row.session && facts.pr && !LIVE.has(s?.state);
    const delivery = pendingReview && latest('implement');
    if (delivery) out = inStage('implement', delivery);
    else out = inStage(stage, s);
  } else out = goTo(want); // queued, waiting, and the waits above
  const previous = facts.droppedPr === row.pr ? { ...row, pr: null, head: null } : row;
  if (!out) return { ...keep(previous), actions: lock(liveMerge), refineWait };

  const settled = q?.beforeVerdict && facts.verdict?.state === 'ready' && last?.stage !== 'refine' && !facts.listedRefiner;
  // Remember a late question before the next ledger write, even if a worker comment looks like an answer.
  const proposed = out.actions.find(a => a.type === 'launch');
  if (!baseline && !settled && awaitingLaunch(row) && (proposed || awaitingLaunch(out))
      && (facts.lateQuestion || (last && !facts.ownerAnswer)) && hasQuestion(last, true)) {
    out = facts.listedRefiner === 'working' ? to('refining') : halt('owner', decision, 'owner-question');
    if (facts.listedRefiner) out.adopt = { stage: 'refine', attempt: 1, search: true };
    else if (proposed) out.adopt = proposed;
  }
  // A question can also arrive as the previous stage ends. Keep searching on every
  // owner tick, even when a comment by an unseen worker looks like a reply.
  if (!out.adopt && q && out.status === 'owner' && out.next.endsWith(`(${q.url})`)) {
    const stage = want === 'checks' ? 'merge' : want;
    if (STATUS_OF[stage]) out.adopt = { stage, attempt: 1, search: true };
  }
  let { status, next, actions } = out;
  const refineLaunch = actions.some(a => a.type === 'launch' && a.stage === 'refine');
  const pending = refineLaunch && (assignment || refineWait || refineOwner === 'unknown' || refineOwner === 'coordinator');
  const waiting = pending || (baseline && status === 'blocked' && next.startsWith('stalled:'));
  const { verdict, question } = baseline ?? refineBaseline(facts);
  // §11: without the owner's authorization line nothing new launches, merges included; running sessions go on.
  if (!facts.labelHolds?.length && settings.paused && actions.some((a) => a.kind === 'implement-handoff')) {
    next = `${next} (batch paused)`;
    actions = [];
  }
  if (facts.labelHolds?.length) {
    if (actions.some(a => a.kind === 'owner-reply')) ({ next, actions } = keep(row));
    if (actions.some((a) => a.type === 'launch')) ({ status, next } = deferLaunch(row, facts));
    actions = actions.filter((a) => a.type !== 'launch' && a.kind !== 'implement-handoff');
  }
  if (!authorized && actions.some((a) => a.type === 'launch' || a.kind === 'implement-handoff')) ({ status, next, actions } = halt('owner', WAITING.authorization, 'authorization-missing'));
  if (refineOwner === 'unknown' && actions.some(a => a.type === 'launch' && a.stage === 'refine')) ({ status, next, actions } = halt('waiting', selectOwner, 'refine-owner-unknown'));
  // C24: every merge launch, a limited merge session's replacement included, needs merge=auto under the merge clause.
  if (settings.merge !== 'auto' && actions.some((a) => a.type === 'launch' && a.stage === 'merge')) ({ status, next, actions } = to('owner', WAITING.merge));
  if (status === row.status && next === row.next) {
    const released = (row.released || row.labelHolds?.length) && !facts.labelHolds?.length;
    actions = actions.filter(a => a.type !== 'event' || (a.kind === 'owner-question' && (released || row.recheck)) || (released && a.kind === 'implement-handoff'));
  }
  // One merge per repository: a merge launch or a live merge session holds the lock, until the PR is merged.
  const possibleMerge = out.adopt?.stage === 'merge' && (facts.listedMerge || facts.unseenMerge);
  const needsLock = liveMerge || possibleMerge || actions.some(a => a.type === 'launch' && a.stage === 'merge');
  // §11: without idleAt, stopping the worker that asked lets later comments count as owner replies.
  const asked = status === 'owner' && next === decision;
  // Retry a failed reviewer stop even after the row has announced the result.
  const stops = sessions.filter(s => IDLE.has(s.state) && (RANK[s.stage] < RANK[want] || asked
    || (s === reviewer && s.state === 'limited' && facts.pr?.reviewEnded && (announced || next.startsWith('review ended '))))).map(s => ({ type: 'stop', session: s.name }));
  return { ...out, status, pr: facts.pr?.number ?? previous.pr, head: facts.pr?.head?.slice(0, 7) ?? previous.head, next, refineWait: waiting ? { verdict, question } : undefined, actions: [...stops, ...lock(needsLock), ...actions] };
}
