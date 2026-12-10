import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { resolveSettings } from './config.mjs';
import { queueJudgment, takeLease, wait } from './events.mjs';
import { findRegion, parseLedger, renderLedger } from './ledger.mjs';
import { askingStage, reconcile, run, tick } from './loop.mjs';
import { noTable, stubBin, tempDir, withPath } from './test-helpers.mjs';
import { scan } from './wake.mjs';

const REPO = 'example-org/example-repo';
const LOGIN = 'bot-user';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const T = (h, m = 0) => Date.parse(`2026-11-19T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
const AUTH = "Owner authorization (2026-11-19 09:00 UTC, coordinator session `er-i40c`, owner's invocation `/dev-batch init src=40`): for every task in this ledger, refine, implement, review, and squash merge each approval-eligible PR.";
const FIXTURE = readFileSync(new URL('./fixtures/facts-base.json', import.meta.url), 'utf8');
const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
const lines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const row = (n, issue, over = {}) => ({ n, issue, title: `Task ${issue}`, deps: [], batch: 1, status: 'queued', pr: null, head: null, session: null, next: '', ...over });

// The issue as GitHub's facts query returns it: plain, or refined (task comment + verdict), with an optional PR.
// `repo` (#56): the repository the issue is in, so its links, PR base and review report name it.
function issueNode(n, { refined = false, verdict = 'ready', pr = null, mention = null, comments = [], closed = null, labels = null, goal = 'Execute' } = {}, repo = REPO) {
  const node = JSON.parse(FIXTURE.replaceAll('example-org/example-repo', repo).replaceAll('issues/41', `issues/${n}`).replaceAll('issue=41', `issue=${n}`)
    .replaceAll('/goal Execute', `/goal ${goal}`)).data.repository.issue_41;
  if (!refined) Object.assign(node, { body: 'Plain issue.', comments: { totalCount: 0, nodes: [] } });
  node.comments.nodes[1] &&= { ...node.comments.nodes[1], body: node.comments.nodes[1].body.replace('state=ready', `state=${verdict}`) };
  node.comments.nodes.push(...comments);
  node.comments.totalCount = node.comments.nodes.length;
  const prNode = ({ author = LOGIN, head = HEAD, closed = false, base = repo, reports = [], ...p }) => {
    const merged = !closed && !!p.merged;
    const approval = p.approved ? [{
      body: `<!-- dev-review-pr: RUN1 round=1 phase=final-review -->\nReviewed head: [x](https://github.com/${repo}/commit/${head})\nBase: [y](https://github.com/${repo}/commit/${BASE})\nVerdict: approval-eligible`,
      authorAssociation: 'OWNER', createdAt: '2026-11-19T10:00:00Z', url: `https://github.com/${repo}/pull/${p.number}#issuecomment-1`, author: { login: LOGIN },
    }] : [];
    return {
      labels: { nodes: (p.labels ?? []).map((name) => ({ name })), totalCount: p.labels?.length ?? 0 },
      number: p.number, state: closed ? 'CLOSED' : merged ? 'MERGED' : 'OPEN', merged, headRefOid: head, author: { login: author },
      createdAt: p.createdAt ?? '2026-11-19T10:05:00Z', mergedAt: merged ? (p.mergedAt ?? '2026-11-19T10:19:00Z') : null, baseRepository: { nameWithOwner: base },
      commits: { nodes: [{ commit: { committedDate: '2026-11-19T10:00:00Z', statusCheckRollup: { state: 'SUCCESS' } } }] }, reviews: { nodes: [] },
      comments: { nodes: [...approval, ...reports] },
    };
  };
  node.closedByPullRequestsReferences.nodes = pr ? [prNode(pr)] : [];
  node.timelineItems.nodes = mention ? [{ willCloseTarget: false, source: prNode(mention) }] : []; // a PR that only mentions #n
  if (closed) Object.assign(node, { state: 'CLOSED', stateReason: closed });
  if (labels) node.labels = { totalCount: labels.length, nodes: labels.map((name) => ({ name })) };
  return node;
}

// A batch on issue #40 with its state directory, a stub `gh` (source body + facts) and a stub `claude` (agents per account).
// `v2` (#56): { repos (the legend), checkouts: { [repo]: dir } } makes the region `v=2`; another repository's checkout
// defaults to `<root>/lib`, created, and `checkouts: { [repo]: null }` records none. `log` and `render` (#100): the Log
// rows of the region and `ledger.last.md`, and the function that renders them.
function world({ rows, accounts = ['A1'], cap = 4, root = tempDir(), key = 'i40', v2 = null, authorization = AUTH, log = [], render = renderLedger }) {
  const dir = join(root, 'state', 'example-org', 'example-repo', key);
  mkdirSync(dir, { recursive: true });
  const checkouts = v2 && Object.fromEntries(v2.repos.filter((r) => !r.source).map((r) => [r.repo, v2.checkouts && Object.hasOwn(v2.checkouts, r.repo) ? v2.checkouts[r.repo] : join(root, 'lib')]));
  for (const d of Object.values(checkouts ?? {})) if (d && d.startsWith(root)) mkdirSync(d, { recursive: true });
  const accts = accounts.map((alias) => {
    const d = join(root, alias);
    mkdirSync(d);
    writeFileSync(join(d, 'dev-batch-usage.json'), JSON.stringify({ at: 0, five_hour: { used_percentage: 10 }, seven_day: { used_percentage: 10 } }));
    return { alias, dir: d };
  });
  const settings = { ...resolveSettings({ cap: String(cap) }, { HOME: root }).values, accounts: accts, abbr: 'er', repo: REPO, src: { kind: 'issue', number: 40 }, login: LOGIN, authorization, cwd: '/w',
    ...(v2 && { repos: Object.fromEntries(v2.repos.filter((r) => !r.source).map((r) => [r.repo, { ...(checkouts[r.repo] && { cwd: checkouts[r.repo] }), abbr: r.abbr }])) }) };
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
  const region = render({ ...(v2 && { version: 2, repos: v2.repos }), header: { coordinator: 'er-i40c', alias: 'A1', loop: 'running', cap, merge: 'auto', changed: '2026-11-19 09:00 UTC', waiting: 0 }, authorization, rows, log });
  writeFileSync(join(dir, 'ledger.last.md'), region);
  let ids = 0;
  const w = {
    root, dir, accts, lock: join(dirname(dir), 'merge.lock'), body: `Intro text.\n\n${region}\n\nOutro text.\n`, issues: {},
    agents: Object.fromEntries(accts.map((a) => [a.dir, []])), records: [], logs: {}, auth: {},
    ghDown: false, writeFails: false, launchFails: false, stopFails: false, hideLaunches: false, unreadable: new Set(), reads: 0, onRead: null, edits: [], claudeCalls: [],
    checkouts, queries: [], graphqlErrors: null,
  };
  // #56: `issues` keys another repository's issue as `owner/repo#N`; the source's as its number.
  const issueOf = (repo, n) => issueNode(Number(n), w.issues[repo === REPO ? n : `${repo}#${n}`], repo);
  w.prs = {};
  w.targets = {};
  const prOf = (repo, n) => {
    if (Object.hasOwn(w.prs, `${repo}#${n}`)) return w.prs[`${repo}#${n}`];
    for (const key of Object.keys(w.issues)) {
      if ((key.includes('#') ? key.split('#')[0] : REPO) !== repo) continue;
      const node = issueOf(repo, key.split('#').at(-1));
      const pr = [...node.closedByPullRequestsReferences.nodes, ...node.timelineItems.nodes.map((t) => t.source)]
        .find((p) => p.number === Number(n) && p.baseRepository.nameWithOwner === repo);
      if (pr) return pr;
    }
    return null;
  };
  const nodes = (repo, text) => Object.fromEntries([
    ...[...text.matchAll(/issue_(\d+): issueOrPullRequest/g)].map((m) => [`issue_${m[1]}`, w.targets[`${repo}#${m[1]}`] ?? issueOf(repo, m[1])]),
    ...[...text.matchAll(/pr_(\d+): pullRequest/g)].map((m) => [`pr_${m[1]}`, prOf(repo, m[1])]),
  ]);
  w.gh = (args) => {
    if (w.ghDown) return { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
    if (args[1] === '--paginate') {
      const [, repo, number] = /^repos\/(.+)\/issues\/(\d+)\/labels\?per_page=100$/.exec(args.at(-1));
      if (w.onLabels) return w.onLabels(repo, Number(number));
      return ok([(prOf(repo, number) ?? issueOf(repo, number)).labels.nodes]);
    }
    if (args[1] === 'graphql') {
      const query = args.find((a) => a.startsWith('query='));
      w.queries.push(query);
      if (w.graphqlErrors) return ok({ data: null, errors: w.graphqlErrors });
      if (!query.includes('repo_0: repository(')) return ok({ data: { repository: nodes(REPO, query) } });
      const vars = Object.fromEntries(args.filter((a, i) => args[i - 1] === '-f' && !a.startsWith('query=')).map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
      const parts = query.split(/repo_(\d+): repository/);
      const data = {};
      for (let i = 1; i < parts.length; i += 2) data[`repo_${parts[i]}`] = nodes(`${vars[`owner_${parts[i]}`]}/${vars[`name_${parts[i]}`]}`, parts[i + 1]);
      return ok({ data });
    }
    if (args[2] === 'PATCH') {
      if (w.writeFails) return { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      w.body = readFileSync(args.at(-1).slice('body=@'.length), 'utf8');
      w.edits.push(w.body);
      return ok({});
    }
    if (args[1] === `repos/${REPO}/issues/40`) { w.reads++; w.onRead?.(w.reads); return ok({ body: w.body }); }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  w.claude = (cmd, args, { env, cwd }) => {
    const cfg = env.CLAUDE_CONFIG_DIR;
    const list = w.agents[cfg];
    w.claudeCalls.push({ cfg, args, cwd });
    if (args[0] === 'agents') return w.unreadable.has(cfg) ? { code: 1, stdout: '', stderr: 'not logged in' } : ok(list);
    if (args[0] === 'auth') return w.auth[cfg] ?? ok({ loggedIn: true });
    if (args[0] === 'logs') return { code: 0, stdout: w.logs[args[1]] ?? '', stderr: '' };
    if (args[0] === 'stop') { if (w.stopFails) return { code: 1, stdout: '', stderr: 'stop failed' }; const a = list.find((x) => x.id === args[1]); if (a) a.state = 'stopped'; return { code: a ? 0 : 1, stdout: '', stderr: '' }; }
    if (args[0] === '--bg' && args[1] === '--resume') {
      const a = list.find(x => x.sessionId === args[2]);
      if (a?.state !== 'stopped') return { code: 1, stderr: 'expected a stopped session' };
      if (w.onResume) return w.onResume(a);
      a.state = 'working';
      return { code: 0, stdout: `note: woke session ${a.id} with its saved options\nbackgrounded · ${a.id} · ${a.name}\n` };
    }
    if (args[0] === '--bg') {
      w.onLaunch?.(args[args.indexOf('--name') + 1]);
      if (w.launchFails) return { code: 1, stdout: '', stderr: 'launch failed' };
      const id = (0xa0000000 + ++ids).toString(16);
      if (!w.hideLaunches) list.push({ id, sessionId: `session-${id}`, name: args[args.indexOf('--name') + 1], state: 'working', cwd: cwd ?? '/w', startedAt: '' });
      return { code: 0, stdout: `Started background session ${id}\n`, stderr: '' };
    }
    throw new Error(`unexpected claude ${args.join(' ')}`);
  };
  const acct = (alias) => accts.find((a) => a.alias === alias);
  // An agent listed by `claude agents`; `record` also puts it in the batch's sessions.json.
  w.agent = (name, { alias = 'A1', state = 'done', record = true, stage, issue, repo, pr = null, cwd = repo && repo !== REPO ? checkouts[repo] : '/w' } = {}) => {
    const id = (0xb0000000 + ++ids).toString(16);
    w.agents[acct(alias).dir].push({ id, sessionId: `session-${id}`, name, state, cwd, startedAt: '' });
    if (record) {
      w.records.push({ name, stage, issue, ...(repo && { repo }), pr, attempt: 1, account: alias, id, sessionId: `session-${id}`, startedAt: new Date(T(10)).toISOString(), endedAt: null, state });
      writeFileSync(join(dir, 'sessions.json'), JSON.stringify(w.records));
    }
    return id;
  };
  w.set = (name, state) => { Object.values(w.agents).flat().find((a) => a.name === name).state = state; };
  w.ctx = (now) => ({ dir, settings: JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')), gh: w.gh, claude: w.claude, now, host: 'test-host', pid: process.pid });
  w.tick = (now) => tick(w.ctx(now));
  w.ledger = () => { const r = findRegion(w.body); return parseLedger(w.body.slice(r.start, r.end)).ledger; };
  // The owner edits the region in the body: `fn` changes the parsed ledger, which is rendered back in place.
  w.edit = (fn) => { const { start, end } = findRegion(w.body); const l = w.ledger(); fn(l); w.body = w.body.slice(0, start) + renderLedger(l, { eol: '\n' }) + w.body.slice(end); };
  w.status = () => Object.fromEntries(w.ledger().rows.map((r) => [r.issue, r.status]));
  w.sessions = () => JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8'));
  w.events = () => lines(join(dir, 'events.jsonl'));
  w.pending = () => (existsSync(join(dir, 'pending')) ? readdirSync(join(dir, 'pending')).sort().map((n) => JSON.parse(readFileSync(join(dir, 'pending', n), 'utf8'))) : []);
  w.launches = () => w.claudeCalls.filter((c) => c.args[0] === '--bg');
  w.loop = () => JSON.parse(readFileSync(join(dir, 'loop.json'), 'utf8'));
  // Runs the loop; `clock(sleeps)` gives the time, and the run ends (`lost`) once `stopAt(sleeps)` drops the lease.
  w.run = async ({ clock = () => T(10), stopAt = () => false, onSleep = () => {} } = {}) => {
    const waits = [];
    const ticks = [];
    const r = await run({ dir, gh: w.gh, claude: w.claude, host: 'test-host', pid: process.pid, clock: () => clock(waits.length), log: (x) => ticks.push(x),
      sleep: async (ms) => { waits.push(ms); onSleep(waits.length); if (stopAt(waits.length)) rmSync(join(dir, 'lease.json')); } });
    return { r, waits, ticks };
  };
  return w;
}

test('coordinator refinement delivers one numbered judgment and follows its published verdict', () => {
  const w = world({ rows: [row(1, 41)] });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ identity: { agent: 'codex', label: 'lead' }, refineOwner: 'coordinator' }));
  w.tick(T(9));
  w.tick(T(9, 1));
  assert.deepEqual(w.launches(), []);
  assert.deepEqual(w.pending().map(e => [e.type, e.task]), [['coordinator-refine', 41]]);
  assert.equal(w.status()[41], 'refining');
  w.issues[41] = { refined: true };
  w.tick(T(14)); // The current verdict takes precedence even after four quiet hours.
  assert.equal(w.status()[41], 'implementing');
  assert.equal(w.pending().length, 1);
});

test('outstanding coordinator assignments retain capacity until the current question or verdict', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], cap: 1 });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ identity: { agent: 'codex', label: 'lead' }, refineOwner: 'coordinator' }));
  w.issues[41] = { refined: true, verdict: 'owner' };
  w.tick(T(10));
  w.tick(T(11));
  assert.deepEqual(w.pending().map(e => e.task), [41]);
  assert.deepEqual(w.status(), { 41: 'refining', 42: 'queued' });
  w.issues[41].comments = [{ body: '<!-- dev-batch:owner issue=41 -->\nPlease select a policy.', authorAssociation: 'OWNER', author: { login: LOGIN }, createdAt: '2026-11-19T11:05:00Z', url: 'https://github.com/example-org/example-repo/issues/41#issuecomment-90' }];
  w.tick(T(12));
  assert.deepEqual(w.status(), { 41: 'owner', 42: 'refining' });
  assert.deepEqual(w.launches(), []);
});

test('a re-refinement accepts a new verdict in the same second on the current trusted task', () => {
  const w = world({ rows: [row(1, 41)], cap: 1 });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.issues[41] = { refined: true, verdict: 'owner' };
  w.tick(T(10));
  w.tick(T(11));
  assert.equal(w.status()[41], 'refining');
  const prior = issueNode(41, w.issues[41]).comments.nodes[1];
  w.issues[41].comments = [{ ...prior, databaseId: 3, body: prior.body.replace('state=owner', 'state=ready') }];
  assert.deepEqual(w.tick(T(12)).launched, ['er-i41a']);
  assert.deepEqual(w.tick(T(12, 1)).launched, []);
});

for (const newVerdict of [false, true]) {
  test(`owner selection preserves an answered verdict baseline, newer verdict=${newVerdict}`, () => {
    const w = world({ rows: [row(1, 41)], cap: 1 });
    const display = join(w.dir, 'coordinator-display.json');
    w.issues[41] = { refined: true, verdict: 'not-ready' };
    writeFileSync(display, JSON.stringify({ refineOwner: 'unknown' }));
    w.tick(T(10));
    assert.equal(w.status()[41], 'waiting');
    w.tick(T(11));
    assert.deepEqual(w.pending().map(e => e.type), ['refine-owner-unknown']);
    if (newVerdict) {
      const prior = issueNode(41, w.issues[41]).comments.nodes[1];
      w.issues[41].comments = [{ ...prior, databaseId: 3 }];
    }
    writeFileSync(display, JSON.stringify({ refineOwner: 'coordinator', selection: 'next' }));
    w.tick(T(12));
    w.tick(T(12, 1));
    assert.deepEqual(w.pending().map(e => e.type), ['refine-owner-unknown', newVerdict ? 'refine-not-ready' : 'coordinator-refine']);
    assert.equal(w.status()[41], newVerdict ? 'blocked' : 'refining');
  });
}

test('a claimed coordinator refinement stalls once, frees capacity and accepts an explicit retry', async () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], cap: 1 });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.issues[41] = { refined: true, verdict: 'owner' };
  w.tick(T(10));
  assert.equal((await wait(w.dir, { timeoutSeconds: 0 })).events[0].task, 41);
  assert.equal(w.tick(T(13, 59)).events.some(e => e.type === 'stall'), false);
  w.issues[41].comments = [{ body: 'Still refining.', createdAt: new Date(T(13)).toISOString() }];
  w.tick(T(16, 59));
  assert.deepEqual(w.status(), { 41: 'refining', 42: 'queued' });
  w.tick(T(17));
  assert.deepEqual(w.status(), { 41: 'blocked', 42: 'refining' });
  w.tick(T(17, 1));
  assert.deepEqual(w.pending().filter(e => e.type === 'stall').map(e => e.task), [41]);
  w.issues[42] = { refined: true, verdict: 'not-ready' };
  tick({ ...w.ctx(T(18)), refine: 41 });
  tick({ ...w.ctx(T(18, 1)), refine: 41 });
  assert.deepEqual(w.events().filter(e => e.type === 'coordinator-refine').map(e => e.task), [41, 42, 41]);
  assert.deepEqual(w.status(), { 41: 'refining', 42: 'blocked' });
});

test('a refused refinement pickup preserves the other row’s stop, metrics and event across ticks', () => {
  const q = question41();
  const next = `[decision on #41](${q.url})`;
  const w = world({ rows: [row(1, 41, { status: 'owner', next }), row(2, 42, { status: 'removed' })] });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.issues[41] = { comments: [q] };
  w.agent('er-i42r', { stage: 'refine', issue: 42, state: 'done' });
  const error = new Error('decision-deferred');
  for (const minute of [1, 2]) {
    const ctx = { ...w.ctx(T(11, minute)), refine: 41, claimPickup: () => { throw error; } };
    assert.throws(() => tick(ctx), e => e === error);
  }
  const [stopped] = w.sessions();
  assert.deepEqual([stopped.state, stopped.metrics, lines(join(w.dir, 'metrics.jsonl')).length], ['stopped', true, 1]);
  assert.equal(w.events().filter(e => e.type === 'stop' && e.task === 42).length, 1);
  assert.deepEqual([w.status()[41], w.ledger().rows[0].next], ['owner', next]);
  assert.ok(!w.loop().refineWaits?.[REPO + '#41']);
  assert.ok(!w.events().some(e => e.type === 'coordinator-refine'));
});

test('takeover releases a stale assignment while its new dependency waits', async () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], cap: 1 });
  const display = join(w.dir, 'coordinator-display.json');
  writeFileSync(display, JSON.stringify({ refineOwner: 'coordinator', selection: 'first' }));
  w.issues[41] = { refined: true, verdict: 'owner' };
  w.tick(T(10));
  await wait(w.dir, { timeoutSeconds: 0 });
  w.edit(l => { l.rows[0].deps = [42]; });
  writeFileSync(display, JSON.stringify({ refineOwner: 'coordinator', selection: 'next' }));
  w.tick(T(11));
  assert.deepEqual(w.status(), { 41: 'waiting', 42: 'refining' });
  assert.deepEqual(w.pending().map(e => e.task), [42]);
  w.tick(T(12));
  assert.deepEqual(w.pending().map(e => e.task), [42]);
  const prior = issueNode(41, w.issues[41]).comments.nodes[1];
  w.issues[41].comments = [{ ...prior, databaseId: 3 }];
  w.tick(T(13));
  assert.equal(w.status()[41], 'owner');
  assert.deepEqual(w.pending().map(e => e.task), [42]);
});

test('a settled request releases its checkpoint when the implementation launch is deferred', () => {
  const w = world({ rows: [row(1, 41)], cap: 1 });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.tick(T(10));
  w.issues[41] = { refined: true };
  w.agent('er-i42a', { issue: 42, stage: 'implement', state: 'working' });
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.equal(w.ledger().rows[0].next, 'ready verdict for revision 1');
  w.set('er-i42a', 'stopped');
  assert.deepEqual(w.tick(T(12)).launched, ['er-i41a']);
});

async function claimedAfterNativeQuestion() {
  const w = world({ rows: [row(1, 41)], cap: 1 });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  w.issues[41] = { refined: true, verdict: 'owner', comments: [question41()] };
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(11)).stopped, ['er-i41r']);
  assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events.map(e => e.type), ['owner-question']);
  w.issues[41].comments.push(ask('Use CSV.', new Date(T(11, 10)).toISOString()));
  w.tick(T(11, 15));
  assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events.map(e => e.type), ['owner-reply']);
  const select = (refineOwner, selection) => writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner, selection }));
  select('coordinator', 'first');
  tick({ ...w.ctx(T(11, 20)), refine: 41 });
  const [receipt] = (await wait(w.dir, { timeoutSeconds: 0 })).events;
  assert.equal(receipt.detail.command, '/dev-refine-issue 41');
  assert.equal(w.ledger().rows[0].session, null);
  return { w, select };
}

test('a deferred ready verdict advances past the answered native question when capacity frees', async () => {
  const { w } = await claimedAfterNativeQuestion();
  w.issues[41].comments.push(ask('<!-- dev-batch:verdict issue=41 revision=1 state=ready -->', new Date(T(11, 59)).toISOString()));
  w.records = w.sessions();
  w.agent('er-i42a', { issue: 42, stage: 'implement', state: 'working' });
  assert.deepEqual(w.tick(T(12)).launched, []);
  const [row] = w.ledger().rows;
  assert.deepEqual([row.status, row.next, row.session], ['refining', 'ready verdict for revision 1', null]);
  w.set('er-i42a', 'stopped');
  assert.deepEqual(w.tick(T(12, 5)).launched, ['er-i41a']);
  assert.deepEqual(w.tick(T(12, 10)).launched, []);
  assert.equal(w.status()[41], 'implementing');
});

test('an unknown native worker suspends the outstanding refinement until its account answers', () => {
  const w = world({ rows: [row(1, 41)] });
  const display = join(w.dir, 'coordinator-display.json');
  w.issues[41] = { refined: true, verdict: 'owner' };
  writeFileSync(display, JSON.stringify({ refineOwner: 'unknown' }));
  w.tick(T(10));
  assert.equal(w.status()[41], 'waiting');
  writeFileSync(display, JSON.stringify({ refineOwner: 'coordinator', selection: 'successor' }));
  w.agent('er-i41r', { issue: 41, stage: 'refine', state: 'working' });
  w.unreadable.add(w.accts[0].dir);
  for (const t of [T(11), T(11, 5)]) {
    assert.deepEqual(w.tick(t).launched, []);
    assert.equal(w.status()[41], 'waiting');
  }
  w.unreadable.clear();
  w.set('er-i41r', 'stopped');
  w.tick(T(12));
  w.tick(T(12, 5));
  assert.deepEqual(w.pending().map(e => e.type), ['refine-owner-unknown', 'coordinator-refine']);
  assert.deepEqual(w.launches(), []);
});

test('a live native refiner is adopted and its ended attempt retries once', () => {
  const w = world({ rows: [row(1, 41, { status: 'refining' })] });
  w.agent('er-i41r', { issue: 41, stage: 'refine', state: 'working' });
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.equal(w.ledger().rows[0].session, 'er-i41r');
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(11, 5)).launched, ['er-i41r2']);
  w.set('er-i41r2', 'done');
  assert.deepEqual(w.tick(T(11, 10)).launched, []);
  assert.equal(w.sessions()[1].attempt, 2);
  assert.deepEqual(w.pending().map(e => e.type), ['stage-failed']);
});

test('an already running native replacement prevents a duplicate retry while the ledger names the ended worker', () => {
  const w = world({ rows: [row(1, 41, { status: 'refining', session: 'er-i41r' })] });
  w.agent('er-i41r', { issue: 41, stage: 'refine', state: 'stopped' });
  w.agent('er-i41r2', { issue: 41, stage: 'refine', state: 'working' });
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.equal(w.status()[41], 'refining');
});

for (const state of ['blocked', 'stopped']) {
  test(`the assigned native refiner owns the stall clock when another attempt is ${state}`, () => {
    const w = world({ rows: [row(1, 41, { status: 'refining', session: 'er-i41r' })] });
    w.agent('er-i41r', { issue: 41, stage: 'refine', state: 'working' });
    w.agent('er-i41r2', { issue: 41, stage: 'refine', state });
    w.records[1].attempt = 2;
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
    w.tick(T(13, 59));
    assert.equal(w.status()[41], 'refining');
    w.tick(T(14));
    assert.deepEqual(w.pending().map(e => e.type), ['stall']);
    assert.match(w.ledger().rows[0].next, /\(er-i41r\)$/);
    assert.deepEqual(w.launches(), []);
  });
}

for (const [gate, owner] of [['pause', 'native'], ['hold', 'coordinator']]) {
  test(`a retired receipt resumes once under ${owner} after ${gate}`, async () => {
    const { w, select } = await claimedAfterNativeQuestion();
    select(owner, 'successor');
    const suspend = on => {
      if (gate === 'hold') w.issues[41].labels = on ? ['hold'] : [];
      else writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...w.ctx(T(12)).settings, paused: on }));
    };
    suspend(true);
    for (const t of [T(12), T(12, 5)]) {
      assert.deepEqual(w.tick(t).launched, []);
      assert.equal(w.status()[41], 'refining');
      assert.deepEqual(w.pending(), []);
    }
    suspend(false);
    assert.deepEqual(w.tick(T(12, 10)).launched, owner === 'native' ? ['er-i41r2'] : []);
    if (owner === 'native') assert.equal(w.sessions().at(-1).attempt, 1);
    assert.deepEqual(w.tick(T(12, 15)).launched, []);
    assert.deepEqual(w.pending().map(e => [e.detail.selection, e.detail.command]),
      owner === 'coordinator' ? [['successor', '/dev-refine-issue 41']] : []);
    assert.equal(w.status()[41], 'refining');
  });
}

test('two dependent issues run to merge', () => {
  const w = world({ rows: [row(1, 41), row(2, 42, { deps: [41], batch: 2 })] });
  let r = w.tick(T(10));
  assert.deepEqual(r.launched, ['er-i41r']);
  assert.deepEqual(w.status(), { 41: 'refining', 42: 'waiting' });

  w.issues[41] = { refined: true };
  w.set('er-i41r', 'done');
  r = w.tick(T(10, 5));
  assert.deepEqual([r.stopped, r.launched], [['er-i41r'], ['er-i41a']]);
  assert.deepEqual(w.status(), { 41: 'implementing', 42: 'waiting' });
  assert.match(w.launches().at(-1).args.at(-1), /^\/goal Execute from https:\/\/github\.com\/example-org\/example-repo\/issues\/41#issuecomment-1\./);

  w.issues[41].pr = { number: 50 };
  w.set('er-i41a', 'done');
  r = w.tick(T(10, 10));
  assert.deepEqual([r.stopped, r.launched], [['er-i41a'], ['er-pr50']]);
  assert.deepEqual([w.status()[41], w.ledger().rows[0].pr], ['reviewing', 50]);

  w.issues[41].pr.approved = true;
  w.set('er-pr50', 'done');
  r = w.tick(T(10, 15));
  assert.deepEqual([r.stopped, r.launched], [['er-pr50'], ['er-pr50m']]);
  assert.equal(w.status()[41], 'merging');
  assert.deepEqual((({ key, issue }) => ({ key, issue }))(JSON.parse(readFileSync(w.lock, 'utf8'))), { key: 'i40', issue: 41 });
  const merge = w.launches().at(-1).args;
  for (const { args } of w.launches()) {
    assert.equal(args[args.indexOf('--autocompact') + 1], '320k', args[2]);
  }
  assert.ok(merge.at(-1).startsWith('/dev-merge pr=50 issues=41 cleanup=own -- ') && merge.at(-1).includes(AUTH));

  w.issues[41].pr.merged = true;
  w.set('er-pr50m', 'done');
  r = w.tick(T(10, 20));
  assert.deepEqual([r.stopped, r.launched], [['er-pr50m'], ['er-i42r']]);
  assert.deepEqual(w.status(), { 41: 'merged', 42: 'refining' });
  assert.equal(existsSync(w.lock), false);
  assert.deepEqual(w.events().filter((e) => e.type === 'stage-done').map((e) => `${e.task} ${e.stage}`), ['41 refine', '41 implement', '41 review', '41 merge']);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map((m) => `${m.name} ${m.outcome}`), ['er-i41r fact reached', 'er-i41a fact reached', 'er-pr50 fact reached', 'er-pr50m fact reached']);
});

function finishedImplementation() {
  const name = 'er-i41a';
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: name })] });
  w.issues[41] = { refined: true, pr: { number: 50 } };
  const id = w.agent(name, { stage: 'implement', issue: 41 });
  const record = () => w.sessions().find(s => s.id === id);
  const { sessionId } = record();
  const metrics = () => lines(join(w.dir, 'metrics.jsonl')).filter(m => m.sessionId === sessionId);
  const attempts = () => w.claudeCalls.filter(c => c.args[0] === 'stop' && c.args[1] === id).length;
  function poll(minute, state, expectedEvent) {
    w.set(name, state); // A successful fake stop changes the listing to stopped. Recreate each CLI observation.
    const result = w.tick(T(10, minute));
    assert.equal(result.stopped.includes(name), expectedEvent === 'stop');
    assert.deepEqual(result.events.filter(e => e.session === name && e.type.startsWith('stop')).map(e => e.type),
      expectedEvent ? [expectedEvent] : []);
    return record();
  }
  return { w, sessionId, metrics, attempts, poll };
}

test('#171 AC-1 repeated done listings preserve the original Claude stop and metrics', () => {
  const { sessionId, metrics, attempts, poll } = finishedImplementation();
  const first = poll(5, 'done', 'stop');
  assert.deepEqual([first.sessionId, first.state, first.endedAt, first.metrics], [sessionId, 'stopped', new Date(T(10, 5)).toISOString(), true]);
  const original = metrics();
  assert.equal(original.length, 1);
  for (const minute of [10, 15]) {
    assert.deepEqual(poll(minute, 'done'), first);
    assert.deepEqual(metrics(), original);
  }
  assert.equal(attempts(), 1);
});

test('#171 AC-2 resumed Claude work stops again without recounting the transcript', () => {
  const { w, sessionId, metrics, attempts, poll } = finishedImplementation();
  const project = join(w.accts[0].dir, 'projects', 'fixture');
  mkdirSync(project, { recursive: true });
  const request = id => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 10 } } }) + '\n';
  const transcript = join(project, `${sessionId}.jsonl`);
  writeFileSync(transcript, request('first'));
  poll(5, 'done', 'stop');
  const original = metrics();
  assert.deepEqual(original.map(m => m.requests), [1]);
  const resumed = poll(10, 'working');
  assert.deepEqual([resumed.state, resumed.endedAt, attempts()], ['working', null, 1]);
  writeFileSync(transcript, request('second'), { flag: 'a' });
  const finished = poll(15, 'done', 'stop');
  assert.deepEqual([finished.state, finished.endedAt], ['stopped', new Date(T(10, 15)).toISOString()]);
  assert.deepEqual(metrics(), original);
  assert.deepEqual(poll(20, 'done'), finished);
  assert.equal(attempts(), 2);
  assert.deepEqual(metrics(), original);
});

test('#171 AC-3 a failed Claude stop retries until the first success', () => {
  const { w, metrics, attempts, poll } = finishedImplementation();
  w.stopFails = true;
  const failed = poll(5, 'done', 'stop-failed');
  assert.deepEqual([failed.state, failed.endedAt, !!failed.metrics, metrics(), attempts()], ['done', null, false, [], 1]);
  w.stopFails = false;
  const stopped = poll(10, 'done', 'stop');
  assert.deepEqual([stopped.state, stopped.endedAt, stopped.metrics], ['stopped', new Date(T(10, 10)).toISOString(), true]);
  assert.deepEqual(poll(15, 'done'), stopped);
  assert.deepEqual([attempts(), metrics().length], [2, 1]);
});

test('a finished row keeps separate receipts for distinct native Claude sessions', () => {
  const { w, sessionId, attempts, poll } = finishedImplementation();
  const first = poll(5, 'done', 'stop');
  w.issues[41].pr.merged = true;
  assert.deepEqual(poll(10, 'done'), first);
  w.agents[w.accts[0].dir].find(a => a.id === first.id).sessionId = 'another-session';
  const next = poll(15, 'done', 'stop');
  assert.deepEqual(poll(20, 'done'), next);
  assert.equal(attempts(), 2);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).filter(m => m.name === first.name).map(m => m.sessionId),
    [sessionId, 'another-session']);
});

function setReadyGoal(w, units) {
  const goalLineOf = (node) => node.body.split('\n').find((line) => line.startsWith('/goal '));
  const ready = issueNode(41, { refined: true });
  // issueNode substitutes only "Execute", leaving the rest of the fixture line after the padding.
  const suffix = goalLineOf(ready).slice('/goal Execute'.length);
  const goal = `Execute from ${ready.comments.nodes[0].url}. Read `.padEnd(units - suffix.length, 'x');
  w.issues[41] = { refined: true, goal };
  return goalLineOf(issueNode(41, w.issues[41]));
}

test('AC-2 case 1: the loop blocks a 4001-unit Claude goal and queues one launch-refused judgment across two ticks', () => {
  const w = world({ rows: [row(1, 41)] });
  const line = setReadyGoal(w, 4001);
  const condition = line.slice('/goal '.length).trim();
  assert.equal(condition.length, 4001);

  w.tick(T(10));
  assert.equal(w.launches().length, 0);
  const [blocked] = w.ledger().rows;
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.next, /\b4001\b/);
  const pending = w.pending();
  assert.deepEqual(pending.map((event) => event.type), ['launch-refused']);
  assert.match(pending[0].detail, /#41\b/);
  assert.match(pending[0].detail, /\b4001\b/);

  w.tick(T(10, 5));
  assert.equal(w.launches().length, 0);
  assert.deepEqual(w.pending(), pending);
});

test('AC-2 case 2: the loop launches Claude implement with the 4000-unit /goal line verbatim', () => {
  const w = world({ rows: [row(1, 41)] });
  const line = setReadyGoal(w, 4000);
  const condition = line.slice('/goal '.length).trim();
  assert.equal(condition.length, 4000);

  assert.deepEqual(w.tick(T(10)).launched, ['er-i41a']);
  assert.deepEqual(w.launches().map((call) => call.args.at(-1)), [line]);
});

test('a merged PR that only mentions the issue never marks its row merged (C1)', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })] });
  w.issues[41] = { refined: true, mention: { number: 30, merged: true, createdAt: '2026-11-18T08:00:00Z', mergedAt: '2026-11-18T09:00:00Z' } };
  w.agent('er-i41a', { stage: 'implement', issue: 41 });
  const r = w.tick(T(11));
  assert.deepEqual([w.status()[41], w.ledger().rows[0].pr], ['implementing', null]);
  assert.deepEqual(r.launched, ['er-i41a2']); // the session ended without its PR: the stage is retried, not marked done
});

test('a never-launched row whose issue our merged PR closed turns merged without a launch, and its dependent dispatches (NB1)', () => {
  const w = world({ rows: [row(1, 41), row(2, 42, { deps: [41], batch: 2 })] });
  w.issues[41] = { closed: 'COMPLETED', pr: { number: 50, merged: true, mergedAt: '2026-11-18T09:00:00Z' } };
  const r = w.tick(T(10));
  assert.deepEqual([w.status(), w.ledger().rows[0].pr], [{ 41: 'merged', 42: 'refining' }, 50]);
  assert.deepEqual(r.launched, ['er-i42r']);
});

test('a closed issue without a merged PR of ours raises issue-closed once and launches nothing (NB1)', () => {
  const w = world({ rows: [row(1, 41)] });
  w.issues[41] = { refined: true, closed: 'NOT_PLANNED' };
  const r = w.tick(T(10));
  assert.deepEqual([r.launched, w.status()[41]], [[], 'blocked']);
  assert.deepEqual(w.pending().map((e) => [e.type, e.task]), [['issue-closed', 41]]);
  assert.deepEqual(w.tick(T(10, 5)).launched, []);
  assert.equal(w.pending().length, 1);
});

test('no write when nothing changed', () => {
  const w = world({ rows: [row(1, 41)] });
  assert.equal(w.tick(T(10)).wrote, true);
  const again = w.tick(T(10, 5));
  assert.deepEqual([again.wrote, again.launched], [false, []]);
  assert.equal(w.edits.length, 1);
  assert.equal(w.events().filter((e) => e.type === 'ledger-write').length, 1); // I10: one event per write of the region
});

for (const [labels, expected] of [[[], '—'], [['P1'], '— · P1']]) {
  test(`the first write after takeover and a later status change keep Batch "${expected}"`, () => {
    const w = world({
      rows: [row(1, 41, { status: 'hold' }), row(2, 42)],
      render: (ledger) => renderLedger(ledger).replace('| B1 | ⏸️ |', '| — | ⏸️ |'),
    });
    w.issues[41] = { labels };
    assert.equal(w.tick(T(10)).wrote, true);
    assert.equal(cellsOf(rowLine(w.body, 1))[3], expected);

    w.issues[42] = { closed: 'COMPLETED', pr: { number: 50, merged: true } };
    assert.equal(w.tick(T(11)).wrote, true);
    assert.equal(w.status()[42], 'merged');
    assert.equal(cellsOf(rowLine(w.body, 1))[3], expected);
  });
}

test('concurrent body edit survives (Review Focus 2)', () => {
  const w = world({ rows: [row(1, 41)] });
  w.onRead = (n) => { if (n === 2) w.body = w.body.replace('Outro text.', 'Outro text.\nAn owner line added mid-tick.'); };
  w.tick(T(10));
  assert.equal(w.edits.length, 1);
  const { start, end } = findRegion(w.body);
  assert.equal(w.body.slice(0, start), 'Intro text.\n\n');
  assert.equal(w.body.slice(end), '\n\nOutro text.\nAn owner line added mid-tick.\n');
  assert.equal(w.status()[41], 'refining');
});

test('an owner edit inside the region during the tick is applied next tick, not overwritten', () => {
  const w = world({ rows: [row(1, 41), row(2, 43)], cap: 1 });
  w.onRead = (n) => { if (n === 2) w.edit((l) => { l.rows[1].status = 'hold'; }); }; // the owner holds #43 between the tick's two reads
  const r = w.tick(T(10));
  assert.deepEqual([r.launched, r.wrote, w.edits.length], [['er-i41r'], false, 0]);
  assert.equal(w.status()[43], 'hold');
  assert.ok(existsSync(join(w.dir, 'ledger.next.md')));
  const again = w.tick(T(10, 5));
  assert.deepEqual([again.launched, again.wrote], [[], true]);
  assert.deepEqual(w.status(), { 41: 'refining', 43: 'hold' });
  assert.equal(w.ledger().rows[0].session, 'er-i41r');
  assert.deepEqual(w.events().filter((e) => e.type === 'owner-edit').map((e) => e.detail), ['hold #43']);
});

test('an owner edit seen at read 1 and reverted before read 2 ends as the owner left it', () => {
  const w = world({ rows: [row(1, 41, { status: 'refining', session: 'er-i41r' }), row(2, 43)], cap: 1 });
  w.agent('er-i41r', { state: 'working', stage: 'refine', issue: 41 });
  w.edit((l) => { l.rows[1].status = 'hold'; });
  w.onRead = (n) => { if (n === 2) w.edit((l) => { l.rows[1].status = 'queued'; }); };
  assert.equal(w.tick(T(9)).wrote, false);
  // Same minute and no Log line: the result renders exactly as ledger.last.md, and is still written to clear the saved decisions.
  assert.equal(w.tick(T(9)).wrote, true);
  assert.equal(existsSync(join(w.dir, 'ledger.next.md')), false);
  w.tick(T(9, 5));
  assert.deepEqual(w.status(), { 41: 'refining', 43: 'queued' });
  assert.deepEqual(w.events().filter((e) => e.type === 'owner-edit').map((e) => e.detail), ['hold #43', 'release #43']);
});

test('an owner edit seen at read 1 is applied once across a skipped write', () => {
  const skipped = world({ rows: [row(1, 41, { status: 'blocked', next: 'refine: not ready' }), row(2, 43)], cap: 1 });
  skipped.edit((l) => { l.rows[0].status = 'queued'; }); // the owner answers #41 before the tick
  skipped.onRead = (n) => { if (n === 2) skipped.edit((l) => { l.rows[1].status = 'hold'; }); };
  skipped.tick(T(10));
  assert.equal(skipped.tick(T(10, 5)).wrote, true);
  assert.deepEqual(skipped.status(), { 41: 'refining', 43: 'hold' });
  assert.deepEqual(skipped.events().filter((e) => e.type === 'owner-edit').map((e) => e.detail), ['answered #41', 'hold #43']);
  assert.deepEqual(skipped.pending().map((e) => e.type), ['owner-reply']);
});

test('an owner edit seen before a failed write is applied once', () => {
  const failed = world({ rows: [row(1, 41, { status: 'blocked', next: 'refine: not ready' })] });
  failed.edit((l) => { l.rows[0].status = 'queued'; });
  failed.writeFails = true;
  failed.tick(T(10));
  failed.writeFails = false;
  assert.equal(failed.tick(T(10, 5)).wrote, true);
  assert.equal(failed.status()[41], 'refining');
  assert.deepEqual(failed.events().filter((e) => e.type === 'owner-edit').map((e) => e.detail), ['answered #41']);
  assert.deepEqual(failed.pending().map((e) => e.type), ['owner-reply']);
});

test('an unreadable account (Review Focus 3)', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 43)], accounts: ['A1', 'A2'] });
  w.issues[41] = { refined: true };
  w.agent('er-i41a', { alias: 'A2', state: 'done', stage: 'implement', issue: 41 });
  w.unreadable.add(w.accts[1].dir);
  for (const at of [T(10), T(10, 5)]) {
    const r = w.tick(at);
    assert.deepEqual(r.stopped, []);
    assert.ok(!r.launched.some((n) => n.startsWith('er-i41')));
  }
  assert.deepEqual(w.launches().map((c) => [c.args[c.args.indexOf('--name') + 1], c.cfg]), [['er-i43r', w.accts[0].dir]]);
  assert.equal(w.sessions().find((s) => s.name === 'er-i41a').state, 'unknown');
  assert.deepEqual(w.status(), { 41: 'implementing', 43: 'refining' });
  assert.deepEqual(w.events().filter((e) => e.type === 'account-unreadable').map((e) => e.account), ['A2']); // once, not every tick
});

test('github unavailable (Review Focus 5)', () => {
  const w = world({ rows: [row(1, 41)] });
  w.ghDown = true;
  for (const [i, at] of [T(10), T(10, 5), T(10, 10)].entries()) {
    const r = w.tick(at);
    assert.deepEqual([r.wrote, r.launched, r.githubDown, r.events.map((e) => e.type)], [false, [], true, ['github-unavailable']]);
    assert.equal(w.events().length, i + 1);
    assert.equal(w.pending().length, i === 2 ? 1 : 0); // only the third in a row is a judgment
  }
  assert.deepEqual([w.claudeCalls.length, w.edits.length], [0, 0]);
  w.ghDown = false;
  assert.deepEqual(w.tick(T(10, 15)).launched, ['er-i41r']);
  assert.equal(w.loop().githubFailures, 0);

  // A failing write counts the same: the reads succeed, and the third failed tick in a row is the judgment.
  const v = world({ rows: [row(1, 41)] });
  v.writeFails = true;
  for (const [i, at] of [T(10), T(10, 5), T(10, 10)].entries()) {
    const r = v.tick(at);
    assert.deepEqual([r.wrote, r.githubDown, r.events.at(-1).type], [false, true, 'github-unavailable']);
    assert.equal(v.pending().length, i === 2 ? 1 : 0);
  }
  assert.equal(v.launches().length, 1); // launched once; only the write is retried
});

test('while GitHub is down, run waits the full interval and wakes early only for a settings change', async () => {
  const w = world({ rows: [row(1, 41, { status: 'refining', session: 'er-i41r' })] });
  w.agent('er-i41r', { state: 'working', stage: 'refine', issue: 41 });
  w.ghDown = true;
  const settings = join(w.dir, 'settings.json');
  const { r, waits, ticks } = await w.run({
    onSleep: (n) => {
      if (n === 1) w.set('er-i41r', 'done'); // would wake a healthy loop at the first check
      if (n === 21) writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, 'utf8')), cap: 3 }));
    },
    stopAt: (n) => n === 21,
  });
  assert.deepEqual(r, { lost: true });
  assert.deepEqual([ticks.length, waits.length], [2, 21]); // 20 checks of 15 s, then the settings change wakes it at once
  assert.ok(ticks.every((t) => t.githubDown));
  assert.equal(w.pending().length, 0); // two failures in ten minutes: no judgment yet
});

test('adopt, don\'t relaunch (Review Focus 4)', () => {
  const w = world({ rows: [row(1, 41)] });
  w.issues[41] = { refined: true };
  w.agent('er-i41a', { state: 'working', record: false }); // launched before a restart lost the record
  const r = w.tick(T(10));
  assert.deepEqual([r.launched, w.launches().length], [[], 0]);
  assert.deepEqual(w.sessions().map((s) => [s.name, s.stage, s.issue, s.account, s.state]), [['er-i41a', 'implement', 41, 'A1', 'working']]);
  assert.deepEqual([w.status()[41], w.ledger().rows[0].session], ['implementing', 'er-i41a']);
});

test('cap and one merge at a time', () => {
  const a = world({ rows: [row(1, 41), row(2, 43)], cap: 1 });
  assert.deepEqual(a.tick(T(10)).launched, ['er-i41r']);
  assert.deepEqual(a.tick(T(10, 5)).launched, []);
  assert.deepEqual(a.status(), { 41: 'refining', 43: 'queued' });

  const b = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
  b.issues[41] = { refined: true, pr: { number: 50, approved: true } };
  b.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  b.agent('er-pr50', { stage: 'review', issue: 41, pr: 50 });
  b.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  assert.deepEqual(b.tick(T(10)).launched, ['er-pr50m']);
  assert.deepEqual(b.ledger().rows.map((r) => [r.status, r.next]), [['merging', ''], ['reviewing', 'waiting for the merge lock']]);
  b.issues[41].pr.merged = true;
  b.set('er-pr50m', 'done');
  assert.deepEqual(b.tick(T(10, 5)).launched, ['er-pr51m']);
  assert.equal(JSON.parse(readFileSync(b.lock, 'utf8')).issue, 43);
  assert.deepEqual(b.status(), { 41: 'merged', 43: 'merging' });
});

test('two rows ready to merge: the lock goes to the higher priority, then the lower Batch, not the first row (Q1)', () => {
  for (const [first, labels41, labels43] of [[{}, ['P3'], ['P0']], [{ batch: 2 }, null, null]]) {
    const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50', ...first }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
    w.issues[41] = { refined: true, labels: labels41, pr: { number: 50, approved: true } };
    w.issues[43] = { refined: true, labels: labels43, pr: { number: 51, approved: true } };
    w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50 });
    w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
    assert.deepEqual(w.tick(T(10)).launched, ['er-pr51m']);
    assert.deepEqual(w.ledger().rows.map((r) => [r.status, r.next]), [['reviewing', 'waiting for the merge lock'], ['merging', '']]);
  }
});

test('a removed priority label ranks P2 for the merge lock, not the rank the ledger last showed (Q1)', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50', priority: 0 }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true } }; // its P0 label was removed since the last tick
  w.issues[43] = { refined: true, labels: ['P1'], pr: { number: 51, approved: true } };
  w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50 });
  w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  assert.deepEqual(w.tick(T(10)).launched, ['er-pr51m']);
  assert.deepEqual(w.ledger().rows.map((r) => [r.issue, r.priority, r.next]), [[41, undefined, 'waiting for the merge lock'], [43, 1, '']]);
});

test('a removed row whose merge session still runs keeps the merge lock until the session ends (R9)', () => {
  const w = world({ rows: [row(1, 41, { status: 'removed', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41, at: '2026-11-19T10:00:00.000Z' }));
  w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  w.agent('er-pr50m', { state: 'working', stage: 'merge', issue: 41, pr: 50 });
  w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).issue, 41);
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 5)).launched, ['er-pr51m']);
});

test('another batch\'s merge lock stays held while its merge session runs, even with its loop stopped (R9)', () => {
  const w = world({ rows: [row(1, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
  const other = join(dirname(w.dir), 'i99'); // stopped: no lease
  mkdirSync(other);
  const id = w.agent('er-pr70m', { state: 'working', record: false });
  writeFileSync(join(other, 'settings.json'), JSON.stringify({ accounts: w.accts }));
  writeFileSync(join(other, 'sessions.json'), JSON.stringify([{ name: 'er-pr70m', stage: 'merge', issue: 7, pr: 70, account: 'A1', id, state: 'working' }]));
  writeFileSync(w.lock, JSON.stringify({ key: 'i99', issue: 7, at: '2026-11-19T10:00:00.000Z' }));
  w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).key, 'i99');
  w.set('er-pr70m', 'done');
  assert.deepEqual(w.tick(T(10, 5)).launched, ['er-pr51m']);
  assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).key, 'i40');
});

test('a merge session is recorded before it launches; another batch\'s recorded one keeps the lock until its account shows it ended (R9)', () => {
  const w = world({ rows: [row(1, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
  const other = join(dirname(w.dir), 'i99'); // stopped right after launching er-pr70m: recorded, not yet listed
  mkdirSync(other);
  writeFileSync(join(other, 'settings.json'), JSON.stringify({ accounts: w.accts }));
  writeFileSync(join(other, 'sessions.json'), JSON.stringify([{ name: 'er-pr70m', stage: 'merge', issue: 7, pr: 70, account: 'A1', id: null,
    startedAt: new Date(T(10)).toISOString(), state: 'working' }]));
  writeFileSync(w.lock, JSON.stringify({ key: 'i99', issue: 7, at: '2026-11-19T10:00:00.000Z' }));
  w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  assert.deepEqual(w.tick(T(10, 1)).launched, []); // still registering
  w.agent('er-pr70m', { state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 5)).launched, []);
  w.set('er-pr70m', 'done');
  const atLaunch = [];
  w.onLaunch = (name) => atLaunch.push(w.sessions().find((x) => x.name === name)?.state);
  assert.deepEqual(w.tick(T(10, 10)).launched, ['er-pr51m']);
  assert.deepEqual(atLaunch, ['working']); // on disk before `claude --bg` ran
});

test('a reclaim removes only the exact lock it judged free, never the one a faster batch took meanwhile (R9)', () => {
  const w = world({ rows: [row(1, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
  const other = join(dirname(w.dir), 'i99'); // stopped, its merge session ended
  const b1 = join(other, 'B1');
  mkdirSync(b1, { recursive: true });
  w.agents[b1] = [{ id: 'b1', sessionId: 'session-b1', name: 'er-pr70m', state: 'done', cwd: '/w', startedAt: '' }];
  writeFileSync(join(other, 'settings.json'), JSON.stringify({ accounts: [{ alias: 'B1', dir: b1 }] }));
  writeFileSync(join(other, 'sessions.json'), JSON.stringify([{ name: 'er-pr70m', stage: 'merge', issue: 7, pr: 70, account: 'B1', id: 'b1', state: 'done' }]));
  writeFileSync(w.lock, JSON.stringify({ key: 'i99', issue: 7, at: '2026-11-19T10:00:00.000Z' }));
  mkdirSync(join(dirname(w.dir), 'i77')); // the faster batch, still running
  writeFileSync(join(dirname(w.dir), 'i77', 'lease.json'), JSON.stringify({ host: 'test-host', pid: process.pid }));
  const replacement = { key: 'i77', issue: 9, at: '2026-11-19T10:00:30.000Z' };
  const { claude } = w;
  let raced = false; // i77 reclaims i99's lock and takes its own while this batch still reads i99's accounts
  w.claude = (cmd, args, opts) => {
    if (args[0] === 'agents' && opts.env.CLAUDE_CONFIG_DIR === b1 && !raced) { raced = true; rmSync(w.lock); writeFileSync(w.lock, JSON.stringify(replacement)); }
    return claude(cmd, args, opts);
  };
  w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.deepEqual([raced, JSON.parse(readFileSync(w.lock, 'utf8')), existsSync(`${w.lock}.reclaim`)], [true, replacement, false]);
  assert.deepEqual(w.ledger().rows.map((r) => [r.status, r.next]), [['reviewing', 'waiting for the merge lock']]);
});

test('a stopped batch that restarts and launches a merge under its own lock keeps it from a reclaimer that judged it earlier (R9)', () => {
  const w = world({ rows: [row(1, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
  // i99 stopped after recording its merge session and before launching it: no lease, the record unlisted and past its grace.
  const z = world({ rows: [row(1, 7, { status: 'reviewing', pr: 70, session: 'er-pr70' })], root: w.root, key: 'i99', accounts: ['B1'] });
  z.issues[7] = { refined: true, pr: { number: 70, approved: true } };
  z.records.push({ name: 'er-pr70m', stage: 'merge', issue: 7, pr: 70, attempt: 1, account: 'B1', id: null, sessionId: null,
    startedAt: new Date(T(9)).toISOString(), endedAt: null, state: 'working' });
  writeFileSync(join(z.dir, 'sessions.json'), JSON.stringify(z.records));
  writeFileSync(w.lock, JSON.stringify({ key: 'i99', issue: 7, at: new Date(T(9)).toISOString() }));
  const { claude } = w;
  let restarted = null; // i99 restarts and ticks while this batch still reads i99's account
  w.claude = (cmd, args, opts) => {
    if (opts.env.CLAUDE_CONFIG_DIR !== z.accts[0].dir) return claude(cmd, args, opts);
    if (args[0] === 'agents' && !restarted) {
      writeFileSync(join(z.dir, 'lease.json'), JSON.stringify({ host: 'test-host', pid: process.pid }));
      restarted = z.tick(T(10));
    }
    return z.claude(cmd, args, opts);
  };
  w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.equal(restarted.launched.length, 1);
  assert.deepEqual([JSON.parse(readFileSync(w.lock, 'utf8')).key, existsSync(`${w.lock}.guard`)], ['i99', false]);
  assert.deepEqual(w.ledger().rows.map((r) => [r.status, r.next]), [['reviewing', 'waiting for the merge lock']]);
});

test('a higher-priority issue takes the free slot before a lower Batch, and the ledger shows its priority', () => {
  const w = world({ rows: [row(1, 41), row(2, 43, { batch: 2 })], cap: 1 });
  w.issues[43] = { labels: ['enhancement', 'priority:P0'] };
  assert.deepEqual(w.tick(T(10)).launched, ['er-i43r']);
  assert.deepEqual(w.ledger().rows.map((r) => [r.issue, r.status, r.batch, r.priority]), [[41, 'queued', 1, undefined], [43, 'refining', 2, 0]]);
});

test('three failed launches pause the batch', () => {
  const w = world({ rows: [row(1, 41), row(2, 43), row(3, 44)] });
  w.launchFails = true;
  const r = w.tick(T(10));
  assert.deepEqual([r.launched, w.launches().length], [[], 3]);
  assert.deepEqual(w.pending().map((e) => e.type), ['batch-paused']);
  assert.equal(JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8')).paused, true);
  assert.equal(w.ledger().header.loop, 'paused');
  assert.deepEqual(w.status(), { 41: 'queued', 43: 'queued', 44: 'queued' });
  w.launchFails = false;
  assert.deepEqual(w.tick(T(10, 5)).launched, []);
  assert.equal(w.launches().length, 3);
});

test('metered accounts reserve one worker each across dispatches and reloads', () => {
  for (const accounts of [['A1'], ['A1', 'A2']]) {
    const w = world({ rows: [row(1, 41), row(2, 42), row(3, 43)], accounts, cap: 3 });
    for (const a of w.accts) w.auth[a.dir] = ok({ loggedIn: true, apiProvider: 'foundry' });
    // A recent login-only cache from before provider detection.
    writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ login: { A1: { at: T(10), ok: true } } }));
    const expected = accounts.length === 1 ? ['er-i41r'] : ['er-i41r', 'er-i42r'];
    assert.deepEqual(w.tick(T(10)).launched, expected);
    assert.deepEqual(w.sessions().map((r) => r.account), accounts);
    assert.equal(w.ledger().rows.filter((r) => r.status === 'queued').length, 3 - accounts.length);
    assert.deepEqual(w.tick(T(10, 5)).launched, []);
    w.set('er-i41r', 'stopped');
    w.issues[41] = { closed: 'NOT_PLANNED' };
    assert.deepEqual(w.tick(T(10, 10)).launched, [accounts.length === 1 ? 'er-i42r' : 'er-i43r']);
    assert.equal(w.sessions().at(-1).account, 'A1');
    assert.equal(w.launches().length, accounts.length + 1);
  }
});

test('a listed metered worker holds its slot before its row is adopted', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)] });
  w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'vertex' });
  w.agent('er-i42r', { state: 'working', record: false });
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.deepEqual(w.sessions().map((r) => [r.account, r.name]), [['A1', 'er-i42r']]);
});

test('a free metered account waits for both the batch cap and an applicable named slot', () => {
  for (const [cap, slots] of [[1, 'none'], [3, 'heavy=1:refine']]) {
    const w = world({ rows: [row(1, 41), row(2, 42)], accounts: ['A1', 'A2'], cap });
    for (const a of w.accts) w.auth[a.dir] = ok({ loggedIn: true, apiProvider: 'vertex' });
    configure(w, { slots });
    w.issues[41] = w.issues[42] = { labels: ['slot:heavy'] };
    assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
    assert.equal(w.status()[42], 'queued');
    configure(w, { cap: '3', slots: 'none' });
    assert.deepEqual(w.tick(T(10, 5)).launched, ['er-i42r']);
    assert.equal(w.sessions().at(-1).account, 'A2');
  }
});

test('provider selection skips stale metered windows and probes unknown subscriptions first', () => {
  const w = world({ rows: [row(1, 41), row(2, 42), row(3, 43)], accounts: ['A1', 'A2'] });
  w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'vertex' });
  writeFileSync(join(w.accts[0].dir, 'dev-batch-usage.json'), JSON.stringify({ five_hour: { used_percentage: 100 } }));
  rmSync(join(w.accts[1].dir, 'dev-batch-usage.json'));
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r', 'er-i42r']);
  assert.deepEqual(w.sessions().map((r) => r.account), ['A2', 'A1']);
});

test('switching a live subscription account to metered between ticks prevents a second worker', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], cap: 1 });
  const dir = w.accts[0].dir;
  w.auth[dir] = ok({ loggedIn: true, apiProvider: 'firstParty' });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  w.auth[dir] = ok({ loggedIn: true, apiProvider: 'vertex' });
  configure(w, { cap: '3' });
  assert.deepEqual(w.tick(T(10, 5)).launched, []);
  assert.equal(JSON.parse(readFileSync(join(w.dir, 'coordinator.json'))).metered, true);
});

test('the configured first-party provider gets subscription windows and every other provider gets one slot', () => {
  for (const [provider, args, env, count] of [
    ['firstParty', {}, {}, 2], ['foundry', {}, {}, 1], ['bedrock', {}, {}, 1], ['vertex', {}, {}, 1],
    ['custom-route', {}, {}, 1], ['custom-route', {}, { DEV_BATCH_FIRST_PARTY_PROVIDER: 'custom-route' }, 2],
    ['custom-route', { first_party_provider: 'windowed' }, { DEV_BATCH_FIRST_PARTY_PROVIDER: 'custom-route' }, 1],
    [undefined, {}, {}, 2],
  ]) {
    const w = world({ rows: [row(1, 41), row(2, 42)] });
    w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: provider });
    const ctx = w.ctx(T(10));
    Object.assign(ctx.settings, { first_party_provider: resolveSettings(args, env).values.first_party_provider });
    assert.equal(tick(ctx).launched.length, count, JSON.stringify([provider, args, env]));
  }
});

test('failed, malformed and logged-out auth probes cannot schedule a worker', () => {
  for (const probe of [{ ...ok({ loggedIn: true, apiProvider: 'foundry' }), code: 1 },
    { code: 0, stdout: '{' }, ok({ loggedIn: false, apiProvider: 'vertex' })]) {
    const w = world({ rows: [row(1, 41)] });
    w.auth[w.accts[0].dir] = probe;
    assert.deepEqual(w.tick(T(10)).launched, []);
  }
});

test('a limit message leaves a metered worker blocked and occupying its account', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 42)] });
  w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'bedrock' });
  w.issues[41] = { refined: true };
  const id = w.agent('er-i41a', { state: 'blocked', stage: 'implement', issue: 41 });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
  assert.deepEqual(w.tick(T(12)).launched, []);
  assert.equal(w.sessions()[0].state, 'blocked');
  assert.equal(w.status()[41], 'blocked');
  assert.deepEqual(w.loop().cooling, {});
  assert.ok(w.pending().some((e) => e.type === 'session-blocked'));
});

test('a usage-limited session moves to the other account', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })], accounts: ['A1', 'A2'] });
  w.issues[41] = { refined: true };
  const id = w.agent('er-i41a', { alias: 'A1', state: 'blocked', stage: 'implement', issue: 41 });
  w.logs[id] = "Working…\nYou've hit your session limit · resets 4pm (UTC)\n";
  const r = w.tick(T(12));
  assert.deepEqual([r.launched, r.stopped], [['er-i41a2'], ['er-i41a']]);
  assert.equal(w.launches()[0].cfg, w.accts[1].dir);
  assert.equal(w.loop().cooling.A1, T(16));
  assert.deepEqual(w.sessions().map((s) => [s.name, s.account, s.attempt, s.state]), [['er-i41a', 'A1', 1, 'stopped'], ['er-i41a2', 'A2', 1, 'working']]);
  assert.deepEqual(w.events().filter((e) => e.type === 'limit').map((e) => e.session), ['er-i41a']);
  assert.equal(lines(join(w.dir, 'metrics.jsonl'))[0].outcome, 'retried');
  assert.equal(w.ledger().rows[0].session, 'er-i41a2');
});

// A merge session of #41 on A1 that hit its usage limit (A2 is free).
function limitedMerge(over = {}) {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' })], accounts: ['A1', 'A2'], ...over });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true } };
  const id = w.agent('er-pr50m', { alias: 'A1', state: 'blocked', stage: 'merge', issue: 41, pr: 50 });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)\n";
  return w;
}

test('a limited session is stopped before its replacement launches; while the stop fails nothing launches (§12, R9)', () => {
  const w = limitedMerge();
  w.stopFails = true;
  for (const m of [0, 5]) assert.deepEqual(w.tick(T(12, m)).launched, []); // retried every tick, never launched beside it
  assert.deepEqual(w.events().filter((e) => e.type === 'stop-failed').map((e) => e.session), ['er-pr50m', 'er-pr50m']);
  w.stopFails = false;
  const r = w.tick(T(12, 10));
  assert.deepEqual([r.stopped, r.launched], [['er-pr50m'], ['er-pr50m2']]);
  assert.deepEqual(w.sessions().map((s) => [s.name, s.state, s.attempt]), [['er-pr50m', 'stopped', 1], ['er-pr50m2', 'working', 1]]);
  assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).issue, 41);
});

test('a replacement that fails to launch after its limited session stopped is relaunched at the same attempt (§12)', () => {
  const w = limitedMerge();
  w.launchFails = true;
  assert.deepEqual(w.tick(T(12)).stopped, ['er-pr50m']);
  w.launchFails = false;
  assert.deepEqual(w.tick(T(12, 5)).launched, ['er-pr50m2']); // not `merge-stopped`: a usage limit is not a failed attempt
  assert.deepEqual(w.ledger().rows.map((x) => [x.status, x.session]), [['merging', 'er-pr50m2']]);
});

// The loop dies at `crash` ('stop': right after stopping the limited session; 'launch': after recording the replacement,
// before `claude --bg`), then restarts once the registration grace is over.
for (const crash of ['stop', 'launch']) {
  for (const stage of ['implement', 'merge']) {
    test(`a crash at the ${crash} of a usage-limit handoff still relaunches the ${stage} at the same attempt (§12)`, () => {
      const w = stage === 'merge' ? limitedMerge() : world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })], accounts: ['A1', 'A2'] });
      if (stage === 'implement') {
        w.issues[41] = { refined: true };
        w.logs[w.agent('er-i41a', { alias: 'A1', state: 'blocked', stage: 'implement', issue: 41 })] = "You've hit your session limit · resets 4pm (UTC)\n";
      }
      const claude = w.claude;
      if (crash === 'stop') {
        w.claude = (cmd, args, o) => { const r = claude(cmd, args, o); if (args[0] === 'stop') throw new Error('crash'); return r; };
        assert.throws(() => w.tick(T(12)), /crash/);
        w.claude = claude;
      } else { // what was on disk as `claude --bg` started, which never started a session
        let disk = null;
        Object.assign(w, { launchFails: true, onLaunch: () => { disk = readFileSync(join(w.dir, 'sessions.json'), 'utf8'); } });
        w.tick(T(12));
        writeFileSync(join(w.dir, 'sessions.json'), disk);
        Object.assign(w, { launchFails: false, onLaunch: null });
      }
      const r = w.tick(T(12, 5));
      assert.equal(r.launched.length, 1, JSON.stringify(w.ledger().rows));
      assert.deepEqual([w.sessions().at(-1).attempt, w.ledger().rows[0].status], [1, stage === 'merge' ? 'merging' : 'implementing']);
      assert.deepEqual(w.events().filter((e) => e.type === 'merge-stopped' || e.type === 'stage-failed'), []);
    });
  }
}

test('a restart within the registration grace keeps the usage-limit mark of a session stopped and no longer listed (§12)', () => {
  for (const stage of ['implement', 'merge']) {
    const w = stage === 'merge' ? limitedMerge() : world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })], accounts: ['A1', 'A2'] });
    if (stage === 'implement') {
      w.issues[41] = { refined: true };
      w.logs[w.agent('er-i41a', { alias: 'A1', state: 'blocked', stage: 'implement', issue: 41 })] = "You've hit your session limit · resets 4pm (UTC)\n";
    }
    const claude = w.claude;
    w.claude = (cmd, args, o) => { const r = claude(cmd, args, o); if (args[0] === 'stop') throw new Error('crash'); return r; };
    assert.throws(() => w.tick(T(10) + 30_000), /crash/); // the limit 30 s after its launch (10:00), stopped, then the loop dies
    w.claude = claude;
    for (const list of Object.values(w.agents)) list.length = 0; // the stopped session is no longer listed
    assert.deepEqual(w.tick(T(10) + 45_000).launched, []); // still within its grace: not yet taken as gone
    const r = w.tick(T(10, 5));
    assert.deepEqual([stage, r.launched.length, w.sessions().at(-1).attempt], [stage, 1, 1]);
    assert.deepEqual(w.events().filter((e) => e.type === 'merge-stopped' || e.type === 'stage-failed'), []);
  }
});

test('a session rm --stop stopped is measured before completion even while its account cannot be read (§16)', () => {
  const w = world({ rows: [row(1, 41, { status: 'removed' })] });
  w.agent('er-i41r', { state: 'working', stage: 'refine', issue: 41 });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records.map((x) => ({ ...x, state: 'stopped' })))); // as `rm --stop` leaves it
  w.unreadable.add(w.accts[0].dir);
  assert.equal(w.tick(T(11)).complete, true);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map((m) => [m.name, m.outcome]), [['er-i41r', 'removed']]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(w.dir, 'summary.json'), 'utf8')).measures.costPerSessionByStage), ['refine']); // in the summary
});

test('a limited session keeps its cap slot until it is stopped for its replacement (§8, §12)', () => {
  const w = world({ rows: [row(1, 43), row(2, 41, { status: 'implementing', session: 'er-i41a' })], accounts: ['A1', 'A2'], cap: 1 });
  w.issues[41] = { refined: true };
  const id = w.agent('er-i41a', { alias: 'A1', state: 'blocked', stage: 'implement', issue: 41 });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)\n";
  const r = w.tick(T(12)); // #43 comes first, but the slot is #41's: only its replacement takes it
  assert.deepEqual([r.stopped, r.launched], [['er-i41a'], ['er-i41a2']]);
  assert.deepEqual(w.status(), { 43: 'queued', 41: 'implementing' });
});

// #204: the transcript of a worker that Claude Code stopped with its usage-limit grace note, still listed `working`.
// `reset`: the turn quotes "hit your … limit" in a tool result; `end`: the turn ended (`turn_duration`, at `ended` if set); `after`: later entries.
const GRACE_LIMIT = "You've hit your 5-hour limit · resets 2:10am (Australia/Melbourne)"; // 15:10 UTC on 2026-11-19
// The note has the AC-1 shape: no `uuid` (known by its line) and no `timestamp` (its reset is read after the tick), unless set.
const graceTranscript = ({ reset = true, end = true, after = [], note = null, timestamp = null, limit = GRACE_LIMIT, ended = null } = {}) => [
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Reviewing the diff.' }] } },
  { type: 'user', isMeta: true, usageLimitNote: 'wrap_up', ...(note && { uuid: note }), ...(timestamp && { timestamp }),
    message: { content: '[Usage limit reached; a short grace allowance remains, then this turn is cut off without warning.]' } },
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'gh pr view 50' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: reset ? `Error: ${limit}` : 'PR 50 open' }] } },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Stopping here.' }] } },
  ...(end ? [{ type: 'system', subtype: 'turn_duration', durationMs: 34000, ...(ended && { timestamp: ended }) }] : []),
  ...after,
].map((e) => `${JSON.stringify(e)}\n`).join('');
const userEntry = { type: 'user', message: { content: 'Go on.' } };
const assistantEntry = { type: 'assistant', message: { content: [{ type: 'text', text: 'Continuing.' }] } };

// #41's implement worker er-i41a (or `name`, of `stage`) on the first account (A1), launched at 13:00 and listed `working`, wrote `transcript` (null: no file).
function graceWorker(transcript, { accounts = ['A1'], rows = [row(1, 41, { status: 'implementing', session: 'er-i41a' })], cap = 4, name = 'er-i41a', stage = 'implement', pr = null } = {}) {
  const w = world({ rows, accounts, cap });
  w.issues[41] = { refined: true };
  const id = w.agent(name, { alias: accounts[0], state: 'working', stage, issue: 41, pr });
  w.records[0].startedAt = new Date(T(13)).toISOString(); // the 4-hour stall clock stays out of these timelines
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  const project = join(w.accts[0].dir, 'projects', 'fixture');
  mkdirSync(project, { recursive: true });
  w.transcript = join(project, `session-${id}.jsonl`);
  if (transcript !== null) writeFileSync(w.transcript, transcript);
  w.limits = () => w.events().filter((e) => e.type === 'limit');
  w.worker = () => w.sessions().find((s) => s.name === name);
  return w;
}

test('#204 AC-1 (a) a grace-stopped worker turns limited once and cools its account until the stated reset', () => {
  const w = graceWorker(graceTranscript());
  const r = w.tick(T(13, 45));
  assert.deepEqual([r.stopped, r.launched], [[], []]);
  assert.deepEqual(w.limits().map((e) => [e.session, e.account]), [['er-i41a', 'A1']]);
  assert.deepEqual([w.worker().state, w.worker().limited], ['limited', 'grace']);
  assert.deepEqual(w.loop().cooling, { A1: T(15, 10) });
});

test('#204 AC-1 (b) before the reset the limited worker keeps its cap slot, and nothing stops, launches or cools again', () => {
  const w = graceWorker(graceTranscript(), { rows: [row(1, 43), row(2, 41, { status: 'implementing', session: 'er-i41a' })], cap: 1 });
  w.tick(T(13, 45));
  for (const [h, m] of [[13, 50], [15, 5]]) {
    const r = w.tick(T(h, m));
    assert.deepEqual([r.stopped, r.launched], [[], []]);
    assert.deepEqual([w.worker().state, w.limits().length], ['limited', 1]);
    assert.deepEqual(w.loop().cooling, { A1: T(15, 10) });
    assert.deepEqual(w.status(), { 43: 'queued', 41: 'implementing' }); // #43 waits: the limited worker holds the one slot
  }
  assert.deepEqual(w.launches(), []);
});

test('#204 AC-1 (c) bookkeeping entries after the grace turn still count as a grace stop', () => {
  const w = graceWorker(graceTranscript({ after: [{ type: 'pr-link', prNumber: 50 }, { type: 'system', subtype: 'bridge_status', content: 'connected' }] }));
  assert.deepEqual(w.tick(T(13, 45)).stopped, []);
  assert.deepEqual(w.limits().map((e) => e.session), ['er-i41a']);
  assert.equal(w.worker().state, 'limited');
  assert.deepEqual(w.loop().cooling, { A1: T(15, 10) });
});

test('#204 AC-1 (d) without a stated reset the account cools until the latest future reset of a window at 100%', () => {
  const w = graceWorker(graceTranscript({ reset: false }));
  writeFileSync(join(w.accts[0].dir, 'dev-batch-usage.json'), JSON.stringify({ at: 0,
    five_hour: { used_percentage: 100, resets_at: T(16, 30) / 1000 }, seven_day: { used_percentage: 60, resets_at: T(23) / 1000 } }));
  w.tick(T(13, 45));
  assert.deepEqual([w.worker().state, w.limits().length], ['limited', 1]);
  assert.deepEqual(w.loop().cooling, { A1: T(16, 30) });
});

test('#204 AC-1 (e) without a stated reset or a full window the account cools for one hour', () => {
  const w = graceWorker(graceTranscript({ reset: false }));
  w.tick(T(13, 45));
  assert.deepEqual([w.worker().state, w.limits().length], ['limited', 1]);
  assert.deepEqual(w.loop().cooling, { A1: T(14, 45) });
});

test('#204 AC-2 (a) in a one-account pool the first tick at the reset stops the worker and relaunches at the same attempt', () => {
  const w = graceWorker(graceTranscript());
  for (const [h, m] of [[13, 45], [13, 50], [15, 5]]) assert.deepEqual(w.tick(T(h, m)).launched, []);
  const r = w.tick(T(15, 10));
  assert.deepEqual([r.stopped, r.launched], [['er-i41a'], ['er-i41a2']]);
  assert.equal(w.launches()[0].cfg, w.accts[0].dir);
  assert.deepEqual(w.sessions().map((s) => [s.name, s.account, s.attempt, s.state]), [['er-i41a', 'A1', 1, 'stopped'], ['er-i41a2', 'A1', 1, 'working']]);
  const row41 = w.events().filter((e) => e.task === 41);
  assert.deepEqual(['stop', 'launch'].map((t) => row41.filter((e) => e.type === t).map((e) => e.session)), [['er-i41a'], ['er-i41a2']]);
  assert.deepEqual(w.ledger().rows.map((x) => [x.status, x.session]), [['implementing', 'er-i41a2']]);
});

test('#204 AC-2 (b) with another eligible account the replacement launches there at once, at the same attempt', () => {
  const w = graceWorker(graceTranscript(), { accounts: ['A1', 'A2'] });
  const r = w.tick(T(13, 45));
  assert.deepEqual([r.stopped, r.launched], [['er-i41a'], ['er-i41a2']]);
  assert.equal(w.launches()[0].cfg, w.accts[1].dir);
  assert.equal(w.loop().cooling.A1, T(15, 10));
  assert.deepEqual(w.sessions().map((s) => [s.name, s.account, s.attempt, s.state]), [['er-i41a', 'A1', 1, 'stopped'], ['er-i41a2', 'A2', 1, 'working']]);
  assert.deepEqual(w.limits().map((e) => e.session), ['er-i41a']);
});

const notLimited = {
  '(a) a user entry after the grace turn ended': (w) => writeFileSync(w.transcript, graceTranscript({ after: [userEntry] })),
  '(b) an assistant entry after the grace turn ended': (w) => writeFileSync(w.transcript, graceTranscript({ after: [assistantEntry] })),
  '(c) a grace turn that has not ended': (w) => writeFileSync(w.transcript, graceTranscript({ end: false })),
  '(d) a metered account': (w) => { w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'vertex' }); },
  '(e) a transcript that cannot be found': (w) => rmSync(w.transcript),
  '(e) a transcript that cannot be read': (w) => { rmSync(w.transcript); mkdirSync(w.transcript); },
  '(e) a projects directory that cannot be read': (w) => { rmSync(join(w.accts[0].dir, 'projects'), { recursive: true }); writeFileSync(join(w.accts[0].dir, 'projects'), ''); },
  '(a) a user entry still being written after the grace turn ended': (w) => writeFileSync(w.transcript, `${graceTranscript()}{"type":"user","message":{"con`),
  '(a) JSON that is not an entry (42) after the grace turn ended': (w) => writeFileSync(w.transcript, `${graceTranscript()}42\n`),
  '(a) JSON that is not an entry ({}) after the grace turn ended': (w) => writeFileSync(w.transcript, `${graceTranscript()}{}\n`),
  '(e) a working listing without a native session ID': (w) => { delete w.agents[w.accts[0].dir][0].sessionId; },
  '(c) JSON that is not an entry (42) between the grace note and its turn end': (w) => writeFileSync(w.transcript, `${graceTranscript({ end: false })}42\n${JSON.stringify({ type: 'system', subtype: 'turn_duration' })}\n`), // F015
};
for (const [shape, setUp] of Object.entries(notLimited)) {
  test(`#204 AC-3 ${shape} is not a grace stop`, () => {
    const w = graceWorker(graceTranscript());
    setUp(w);
    const r = w.tick(T(13, 45));
    assert.deepEqual([r.stopped, r.launched], [[], []]);
    assert.deepEqual([w.worker().state, w.worker().limited, w.limits()], ['working', undefined, []]);
    assert.deepEqual(w.loop().cooling, {});
  });
}

test('#204 AC-3 (f) a limited worker that writes again is working, is not relaunched at the reset, and its cooling stays', () => {
  const w = graceWorker(graceTranscript());
  w.tick(T(13, 45));
  assert.equal(w.worker().state, 'limited');
  writeFileSync(w.transcript, `${JSON.stringify(assistantEntry)}\n`, { flag: 'a' });
  assert.deepEqual(w.tick(T(13, 50)).stopped, []);
  assert.deepEqual([w.worker().state, w.worker().limited, w.limits().length], ['working', undefined, 1]);
  assert.deepEqual(w.loop().cooling, { A1: T(15, 10) });
  const r = w.tick(T(15, 10));
  assert.deepEqual([r.stopped, r.launched, w.worker().state], [[], [], 'working']);
});

test('#204 F002 a grace stop seen again after its account could not be listed logs no second limit and keeps its reset', () => {
  const w = graceWorker(graceTranscript());
  w.tick(T(13, 45));
  w.unreadable.add(w.accts[0].dir);
  w.tick(T(15, 5));
  assert.equal(w.worker().state, 'unknown');
  w.unreadable.clear();
  const r = w.tick(T(15, 10)); // the stated reset has passed: read again, it would roll to the next day
  assert.deepEqual([r.stopped, r.launched, w.limits().length], [['er-i41a'], ['er-i41a2'], 1]);
  assert.deepEqual(w.loop().cooling, {});
});

test('#204 F002 a newer grace stop of the same worker logs a limit and cools until its own reset', () => {
  const later = "You've hit your session limit · resets 4pm (UTC)";
  const w = graceWorker(graceTranscript());
  w.tick(T(13, 45));
  writeFileSync(w.transcript, graceTranscript({ note: 'note-2', limit: later }), { flag: 'a' }); // resumed, and stopped again
  assert.deepEqual(w.tick(T(13, 50)).launched, []);
  assert.deepEqual([w.worker().state, w.limits().length], ['limited', 2]);
  assert.deepEqual(w.loop().cooling, { A1: T(16) });
  assert.deepEqual(w.tick(T(15, 10)).launched, []);
  assert.deepEqual(w.tick(T(16)).launched, ['er-i41a2']);
});

test('#204 F002 a grace stop in a new native session of the same worker counts as a new stop', () => {
  const w = graceWorker(graceTranscript());
  w.tick(T(13, 45));
  const agent = w.agents[w.accts[0].dir][0];
  agent.sessionId = 'session-native-2';
  writeFileSync(join(dirname(w.transcript), 'session-native-2.jsonl'), graceTranscript({ note: 'note-2', limit: "You've hit your session limit · resets 4pm (UTC)" }));
  assert.deepEqual(w.tick(T(13, 50)).launched, []);
  assert.deepEqual([w.worker().state, w.limits().length], ['limited', 2]);
  assert.deepEqual(w.loop().cooling, { A1: T(16) });
});

test('#204 F003 a grace stop recorded before its cooling reached loop.json still cools the account after a restart', () => {
  const w = graceWorker(graceTranscript());
  w.tick(T(13, 45));
  writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ ...w.loop(), cooling: {} })); // the tick stopped before loop.json
  const r = w.tick(T(13, 50));
  assert.deepEqual([r.stopped, r.launched, w.limits().length], [[], [], 1]);
  assert.deepEqual(w.loop().cooling, { A1: T(15, 10) });
});

test('#204 F004 a reset stated before the newest grace note in its turn is the stated reset', () => {
  const said = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't0', content: `Error: ${GRACE_LIMIT}` }] } };
  const w = graceWorker(`${JSON.stringify(said)}\n${graceTranscript({ reset: false })}`);
  w.tick(T(13, 45));
  assert.deepEqual(w.loop().cooling, { A1: T(15, 10) });
  const control = graceWorker(`${JSON.stringify(said)}\n${JSON.stringify({ type: 'system', subtype: 'turn_duration' })}\n${graceTranscript({ reset: false })}`);
  control.tick(T(13, 45));
  assert.deepEqual(control.loop().cooling, { A1: T(14, 45) }); // a reset stated in an earlier turn is history
});

test('#204 F006 a blocked limit, then a grace stop with a later reset: the account cools until the later reset', () => {
  const w = graceWorker(graceTranscript());
  w.set('er-i41a', 'blocked');
  w.logs[w.worker().id] = "You've hit your session limit · resets 2pm (UTC)\n";
  w.tick(T(13, 45));
  assert.deepEqual([w.worker().state, w.loop().cooling], ['limited', { A1: T(14) }]);
  w.set('er-i41a', 'working');
  w.tick(T(13, 50));
  assert.deepEqual([w.worker().state, w.limits().length, w.loop().cooling], ['limited', 2, { A1: T(15, 10) }]);
  assert.deepEqual(w.tick(T(14)).launched, []);
  assert.deepEqual(w.tick(T(15, 10)).launched, ['er-i41a2']);
});

test('#204 F002 a worker listed with native sessions A, B, then A again logs one limit per note and relaunches at the reset', () => {
  const w = graceWorker(graceTranscript({ timestamp: '2026-11-19T13:44:00.000Z' })); // native session A
  const agent = w.agents[w.accts[0].dir][0];
  const a = agent.sessionId;
  writeFileSync(join(dirname(w.transcript), 'session-native-b.jsonl'), graceTranscript()); // B: its note is on the same line as A's
  for (const [h, m, session] of [[13, 45, a], [13, 50, 'session-native-b'], [15, 5, a]]) {
    agent.sessionId = session;
    assert.deepEqual(w.tick(T(h, m)).launched, []);
  }
  assert.deepEqual([w.limits().length, w.loop().cooling], [2, { A1: T(15, 10) }]);
  const r = w.tick(T(15, 10)); // still A: its handled note neither logs again nor rolls its reset to the next day
  assert.deepEqual([r.stopped, r.launched, w.limits().length], [['er-i41a'], ['er-i41a2'], 2]);
  assert.deepEqual(w.sessions().map((s) => [s.name, s.account, s.attempt, s.state]), [['er-i41a', 'A1', 1, 'stopped'], ['er-i41a2', 'A1', 1, 'working']]);
});

test('#204 F003 a restart after any session checkpoint of the handoff keeps the grace deadline', () => {
  for (const at of ['stop', 'launch', 'end']) {
    const w = graceWorker(graceTranscript(), { accounts: ['A1', 'A2'] });
    const claude = w.claude;
    let checkpoint;
    w.claude = (cmd, args, opts) => { // killed right after the checkpoint before the stop or the launch: nothing else reaches disk
      if (args[0] === { stop: 'stop', launch: '--bg' }[at]) checkpoint ??= readFileSync(join(w.dir, 'sessions.json'), 'utf8');
      if (at === 'stop' && args[0] === 'stop') throw new Error('killed');
      return claude(cmd, args, opts);
    };
    w.launchFails = at === 'launch';
    if (at === 'stop') assert.throws(() => w.tick(T(13, 45)), /killed/);
    else w.tick(T(13, 45));
    writeFileSync(join(w.dir, 'sessions.json'), checkpoint ?? readFileSync(join(w.dir, 'sessions.json'), 'utf8'));
    rmSync(join(w.dir, 'loop.json'), { force: true });
    rmSync(join(w.dir, 'events.jsonl'), { force: true }); // the tick's limit event is lost with its stop and launch events
    w.claude = claude;
    w.launchFails = false;
    w.tick(T(13, 50));
    assert.deepEqual([w.loop().cooling.A1, w.limits().length], [T(15, 10), 0], at);
    assert.equal(w.worker().graceNotes.length, 1, at);
  }
});

// Decision 11: the 13:45 tick stops the grace-limited worker for a reason other than its replacement; `killed`: the loop dies
// right after that stop. In the one-account pool, nothing launches on A1 (#41's review or #43's refinement) before 15:10.
const otherStops = {
  'its stage is finished': () => [row(1, 41, { status: 'implementing', session: 'er-i41a' }), { refined: true, pr: { number: 50 } }],
  'its row is on hold': () => [row(1, 41, { status: 'hold', session: 'er-i41a' }), { refined: true, pr: { number: 50 } }],
  'it asked the owner': () => [row(1, 41, { status: 'implementing', session: 'er-i41a' }), { refined: true, comments: [ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T13:30:00Z')] }],
  'its row was removed': () => [row(1, 41, { status: 'removed', session: 'er-i41a' }), { refined: true }],
  'its row is merged': () => [row(1, 41, { status: 'merged', pr: 50, session: 'er-i41a' }), { refined: true, pr: { number: 50, merged: true } }],
};
for (const [why, rowAndIssue] of Object.entries(otherStops)) {
  test(`#204 F003 a grace-limited worker stopped because ${why} keeps its deadline when the loop dies right after the stop`, () => {
    for (const killed of [false, true]) {
      const [own, issue] = rowAndIssue(); // `ask` is declared further down
      const w = graceWorker(graceTranscript(), { rows: [own, row(2, 43)] });
      w.issues[41] = issue;
      const claude = w.claude;
      w.claude = (cmd, args, opts) => { const r = claude(cmd, args, opts); if (killed && args[0] === 'stop') throw new Error('killed'); return r; };
      if (killed) assert.throws(() => w.tick(T(13, 45)), /killed/);
      else assert.deepEqual(w.tick(T(13, 45)).launched, []);
      w.claude = claude;
      assert.deepEqual(w.claudeCalls.filter((c) => c.args[0] === 'stop').map((c) => c.args[1]), [w.worker().id], why);
      const r = w.tick(T(13, 50));
      assert.deepEqual([r.launched, w.loop().cooling, w.worker().coolUntil], [[], { A1: T(15, 10) }, T(15, 10)], `${why}, killed: ${killed}`);
      assert.notDeepEqual(w.tick(T(15, 10)).launched, [], why);
    }
  });
}

test('#204 F003 a grace stop whose tick GitHub aborted, read again after its stated reset, cools nothing and relaunches', () => {
  const w = graceWorker(graceTranscript({ timestamp: '2026-11-19T13:44:00.000Z' }));
  w.issues[41] = { refined: true, pr: { number: 50 } };
  const gh = w.gh;
  w.gh = (args) => { // step 5's label read of PR 50 fails: the tick keeps loop.json's cooling, not its events or sessions.json
    const r = gh(args);
    const data = args[1] === 'graphql' && JSON.parse(r.stdout);
    const pr = data && data.data.repository?.issue_41?.closedByPullRequestsReferences.nodes[0];
    if (pr) pr.labels.totalCount = 1;
    return pr ? ok(data) : r;
  };
  w.onLabels = () => ok([null]);
  const records = readFileSync(join(w.dir, 'sessions.json'), 'utf8');
  assert.equal(w.tick(T(13, 45)).githubDown, true);
  assert.deepEqual([w.loop().cooling, w.worker().graceNotes, w.limits(), readFileSync(join(w.dir, 'sessions.json'), 'utf8')], [{ A1: T(15, 10) }, undefined, [], records]); // decisions 7, 25: an aborted tick keeps only its cooling
  w.gh = gh;
  delete w.onLabels;
  const r = w.tick(T(15, 10)); // after downtime: the same note gives the same reset, which has passed
  assert.deepEqual(w.loop().cooling, {});
  assert.deepEqual(w.limits().map((e) => e.detail), [`usage-limit grace stop; A1 cools until ${new Date(T(15, 10)).toISOString()}`]);
  assert.deepEqual([r.stopped, r.launched.length, w.launches()[0]?.cfg], [['er-i41a'], 1, w.accts[0].dir]);
});

test('#204 F006 a blocked reset later than the grace reset survives a restart before loop.json', () => {
  const w = graceWorker(graceTranscript(), { accounts: ['A1', 'A2'] });
  w.auth[w.accts[1].dir] = ok({ loggedIn: false }); // A2 cannot take the replacement yet
  w.tick(T(13, 45));
  assert.deepEqual([w.worker().state, w.loop().cooling], ['limited', { A1: T(15, 10) }]);
  const before = readFileSync(join(w.dir, 'loop.json'), 'utf8');
  w.set('er-i41a', 'blocked');
  w.logs[w.worker().id] = "You've hit your session limit · resets 4pm (UTC)\n";
  delete w.auth[w.accts[1].dir];
  assert.deepEqual(w.tick(T(13, 50)).launched, ['er-i41a2']); // replaced on A2; A1 cools until 16:00
  assert.equal(w.loop().cooling.A1, T(16));
  writeFileSync(join(w.dir, 'loop.json'), before); // the tick stopped before loop.json
  w.tick(T(14));
  assert.equal(w.loop().cooling.A1, T(16));
});

test('#204 F011 a working listing without a native session ID is not a grace stop of the session the record kept', () => {
  const w = graceWorker(graceTranscript({ note: 'note-1' }), { accounts: ['A1', 'A2'] }); // the record keeps the native session of this transcript
  delete w.agents[w.accts[0].dir][0].sessionId; // the same job now works in a native session the listing does not name
  const r = w.tick(T(13, 45));
  assert.deepEqual([r.stopped, r.launched, w.limits(), w.worker().state, w.loop().cooling], [[], [], [], 'working', {}]);
});

test('#204 F012 the grace limit event names the account\'s effective cooling end, a later blocked reset included', () => {
  const w = graceWorker(graceTranscript());
  w.set('er-i41a', 'blocked');
  w.logs[w.worker().id] = "You've hit your session limit · resets 4pm (UTC)\n";
  w.tick(T(13, 45));
  w.set('er-i41a', 'working'); // resumed, then stopped by the grace note, whose turn states 15:10
  w.tick(T(13, 50));
  assert.deepEqual(w.limits().map((e) => e.detail), ['usage limit; A1 cools until 2026-11-19T16:00:00.000Z',
    'usage-limit grace stop; A1 cools until 2026-11-19T16:00:00.000Z']);
  assert.deepEqual(w.loop().cooling, { A1: T(16) });
  // Another record's deadline that loop.json lost counts too, though that record comes later in sessions.json.
  const other = graceWorker(graceTranscript(), { rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 43, { status: 'implementing', session: 'er-i43a' })] });
  other.records.push({ name: 'er-i43a', stage: 'implement', issue: 43, pr: null, attempt: 1, account: 'A1', id: 'c0000001', sessionId: 'session-c0000001',
    startedAt: new Date(T(12)).toISOString(), endedAt: new Date(T(12, 30)).toISOString(), state: 'stopped', limited: true, coolUntil: T(16) });
  writeFileSync(join(other.dir, 'sessions.json'), JSON.stringify(other.records));
  other.tick(T(13, 45));
  assert.deepEqual(other.limits().map((e) => e.detail), ['usage-limit grace stop; A1 cools until 2026-11-19T16:00:00.000Z']);
});

test('#204 F012 a grace event names the cooling that a later record of the same tick sets for its account', () => {
  const later = "You've hit your session limit · resets 4pm (UTC)";
  for (const kind of ['blocked', 'grace']) {
    const w = graceWorker(graceTranscript(), { rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 43, { status: 'implementing', session: 'er-i43a' })] });
    w.issues[43] = { refined: true };
    const id = w.agent('er-i43a', { alias: 'A1', state: kind === 'blocked' ? 'blocked' : 'working', stage: 'implement', issue: 43 }); // after er-i41a in sessions.json
    w.records[1].startedAt = new Date(T(13)).toISOString();
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
    if (kind === 'blocked') w.logs[id] = `${later}\n`;
    else writeFileSync(join(dirname(w.transcript), `session-${id}.jsonl`), graceTranscript({ note: 'note-43', limit: later }));
    w.tick(T(13, 45));
    const until = 'cools until 2026-11-19T16:00:00.000Z';
    assert.deepEqual(w.limits().map((e) => [e.session, e.detail]), [['er-i41a', `usage-limit grace stop; A1 ${until}`],
      ['er-i43a', `${kind === 'blocked' ? 'usage limit' : 'usage-limit grace stop'}; A1 ${until}`]], kind);
    assert.deepEqual(w.loop().cooling, { A1: T(16) }, kind);
  }
});

test('#204 F012 a grace event names the cooling that automatic coordinator handover sets for its account later in the tick', () => {
  const w = graceWorker(graceTranscript({ timestamp: '2026-11-19T13:44:00.000Z' })); // its stated reset, 15:10, has passed at 15:11
  w.put = (file, value) => writeFileSync(join(w.dir, file), JSON.stringify(value));
  w.put('settings.json', { ...JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8')), coordinator_failover: 'on' });
  w.put('coordinator.json', { coordinator: 'er-i40c', alias: 'A1', metered: false });
  w.put('coordinator-display.json', { identity: { agent: 'claude', locator: 'er-i40c', accountDir: w.accts[0].dir }, selection: 'old' });
  w.logs[w.agent('er-i40c', { record: false, state: 'blocked' })] = "You've hit your session limit · resets 4pm (UTC)\n"; // the coordinator, on A1
  const r = w.tick(T(15, 11));
  assert.deepEqual(w.limits().map((e) => e.detail), ['usage-limit grace stop; A1 cools until 2026-11-19T16:00:00.000Z']);
  assert.deepEqual([w.loop().cooling, w.worker().coolUntil, r.launched], [{ A1: T(16) }, T(15, 10), []]);
});

test('#204 F015 a torn turn end inside the grace turn is no grace stop, also after later work ends a complete turn', () => {
  for (const sep of ['', '\n']) { // the next entry continues the torn line, or starts a line of its own
    const w = graceWorker(`${graceTranscript({ end: false })}{"type":"system","subtype":"turn_dur`, { accounts: ['A1', 'A2'] });
    for (const at of [T(13, 45), T(13, 50)]) {
      const r = w.tick(at);
      assert.deepEqual([r.stopped, r.launched, w.limits(), w.worker().state, w.loop().cooling], [[], [], [], 'working', {}], JSON.stringify(sep));
      writeFileSync(w.transcript, `${sep}${[userEntry, assistantEntry, { type: 'system', subtype: 'turn_duration' }].map((e) => `${JSON.stringify(e)}\n`).join('')}`, { flag: 'a' });
    }
  }
});

test('#204 F015 a damaged turn end before the grace note bounds its turn: a reset stated before it is history', () => {
  const said = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't0', content: `Error: ${GRACE_LIMIT}` }] } };
  for (const boundary of [JSON.stringify({ type: 'system', subtype: 'turn_duration' }), '{"type":"system","subtype":"turn_dur', '42']) { // intact, torn, no entry
    const w = graceWorker(`${JSON.stringify(said)}\n${boundary}\n${graceTranscript({ reset: false })}`);
    w.tick(T(13, 45));
    assert.deepEqual([w.worker().state, w.limits().length, w.loop().cooling], ['limited', 1, { A1: T(14, 45) }], boundary); // the one-hour fallback
  }
});

test('#204 F015 a transcript line that is not UTF-8 bounds the grace turn before the note, and is no grace stop inside or after it', () => {
  const said = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't0', content: `Error: ${GRACE_LIMIT}` }] } };
  const entry = (type, text) => Buffer.concat([Buffer.from(`{"type":"${type}","text":"a `), text, Buffer.from(' b"}\n')]); // complete JSON around `text`
  const end = `${JSON.stringify({ type: 'system', subtype: 'turn_duration' })}\n`;
  for (const [text, ok] of [[[0xff], false], [[0xe2, 0x80], false], [[0xe2, 0x80, 0xa6], true]].map(([b, ok]) => [Buffer.from(b), ok])) { // the last: '…', a control
    const before = graceWorker(Buffer.concat([Buffer.from(`${JSON.stringify(said)}\n`), entry('assistant', text), Buffer.from(graceTranscript({ reset: false }))]));
    before.tick(T(13, 45));
    assert.deepEqual([before.worker().state, before.loop().cooling], ['limited', { A1: ok ? T(15, 10) : T(14, 45) }], text.toString('hex')); // else the one-hour fallback
    for (const transcript of [Buffer.concat([Buffer.from(graceTranscript({ end: false })), entry('assistant', text), Buffer.from(end)]), Buffer.concat([Buffer.from(graceTranscript()), entry('pr-link', text)])]) {
      const w = graceWorker(transcript, { accounts: ['A1', 'A2'] });
      const r = w.tick(T(13, 45));
      assert.deepEqual([r.stopped, r.launched, w.worker().state, w.limits().length], ok ? [['er-i41a'], ['er-i41a2'], 'stopped', 1] : [[], [], 'working', 0], text.toString('hex'));
    }
  }
});

test('#204 F016 a grace stop first read after its stated reset keeps that reset on its record and cools nothing', () => {
  for (const before of [undefined, T(14)]) { // no deadline yet, or an older one from the blocked path
    const w = graceWorker(graceTranscript({ timestamp: '2026-11-19T13:44:00.000Z' }));
    w.records[0].coolUntil = before;
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
    const r = w.tick(T(15, 11));
    assert.deepEqual([w.worker().coolUntil, w.loop().cooling, w.limits().length], [T(15, 10), {}, 1], String(before));
    assert.deepEqual([r.stopped, r.launched], [['er-i41a'], ['er-i41a2']], String(before));
  }
});

test('#204 F016 a grace stop whose stated reset is at or before the Unix epoch keeps that reset on its record and in its event', () => {
  for (const [timestamp, until] of [['1969-12-31T12:00:00.000Z', 0], ['1969-12-30T12:00:00.000Z', -86400000]]) { // the next 12am UTC after the note
    const w = graceWorker(graceTranscript({ timestamp, limit: "You've hit your 5-hour limit · resets 12am (UTC)" }));
    const r = w.tick(T(13, 45));
    assert.deepEqual([w.worker().coolUntil, w.loop().cooling, w.limits().map((e) => e.detail)],
      [until, {}, [`usage-limit grace stop; A1 cools until ${new Date(until).toISOString()}`]], timestamp);
    assert.deepEqual([r.stopped, r.launched], [['er-i41a'], ['er-i41a2']], timestamp);
  }
});

test('#204 F022 an account alias that names an Object.prototype key cools until its own reset, and its grace event names it', () => {
  for (const alias of ['constructor', '__proto__']) {
    const pending = graceWorker(graceTranscript(), { accounts: [alias] });
    let r = pending.tick(T(13, 45));
    assert.deepEqual([r.stopped, r.launched, pending.loop().cooling, pending.limits().map((e) => e.detail)],
      [[], [], { [alias]: T(15, 10) }, [`usage-limit grace stop; ${alias} cools until 2026-11-19T15:10:00.000Z`]], alias);
    const passed = graceWorker(graceTranscript({ timestamp: '2026-11-19T13:44:00.000Z' }), { accounts: [alias] }); // first read after its reset
    r = passed.tick(T(15, 11));
    assert.deepEqual([r.stopped, r.launched, passed.loop().cooling, passed.limits().map((e) => e.detail)],
      [['er-i41a'], ['er-i41a2'], {}, [`usage-limit grace stop; ${alias} cools until 2026-11-19T15:10:00.000Z`]], alias);
  }
});

test('#204 a worker found grace-stopped at reconciliation is replaced in that tick, even if it writes before the stop', () => {
  const w = graceWorker(graceTranscript(), { accounts: ['A1', 'A2'] });
  Object.defineProperty(w.auth, w.accts[1].dir, { get: () => { writeFileSync(w.transcript, `${JSON.stringify(userEntry)}\n`, { flag: 'a' }); return ok({ loggedIn: true }); } });
  const r = w.tick(T(13, 45));
  assert.deepEqual([r.stopped, r.launched], [['er-i41a'], ['er-i41a2']]);
  assert.ok(readFileSync(w.transcript, 'utf8').endsWith(`${JSON.stringify(userEntry)}\n`)); // it wrote after reconciliation
});

// F025: #41's worker needed input at 13:35 (listed `blocked`, no limit stated); its prompt was then cleared, and the 13:45 tick
// finds it grace-stopped.
function neededInput(accounts, { name = 'er-i41a', issue = { refined: true }, others = {}, ...opts } = {}) {
  const w = graceWorker(graceTranscript(), { accounts, name, ...opts });
  Object.assign(w.issues, structuredClone(others), { 41: issue });
  w.set(name, 'blocked');
  w.tick(T(13, 35));
  assert.deepEqual(w.ledger().rows.filter((x) => x.issue === 41).map((x) => [x.status, x.next]), [['blocked', `${name} needs input`]]);
  w.set(name, 'working');
  return w;
}

test('#204 F025 a grace stop after the row needed input is replaced at the same attempt: at once on A2, or at the reset on A1', () => {
  const two = neededInput(['A1', 'A2']);
  let r = two.tick(T(13, 45));
  assert.deepEqual([r.stopped, r.launched, two.launches()[0]?.cfg], [['er-i41a'], ['er-i41a2'], two.accts[1].dir]);
  assert.deepEqual(two.sessions().map((s) => [s.name, s.account, s.attempt, s.state]), [['er-i41a', 'A1', 1, 'stopped'], ['er-i41a2', 'A2', 1, 'working']]);
  assert.deepEqual(two.ledger().rows.map((x) => [x.status, x.session]), [['implementing', 'er-i41a2']]);
  const one = neededInput(['A1']);
  for (const [h, m] of [[13, 45], [13, 50], [15, 5]]) {
    r = one.tick(T(h, m));
    assert.deepEqual([r.stopped, r.launched, one.worker().state, one.loop().cooling], [[], [], 'limited', { A1: T(15, 10) }]);
  }
  r = one.tick(T(15, 10));
  assert.deepEqual([r.stopped, r.launched, one.launches()[0]?.cfg], [['er-i41a'], ['er-i41a2'], one.accts[0].dir]);
  assert.deepEqual(one.sessions().map((s) => [s.name, s.account, s.attempt, s.state]), [['er-i41a', 'A1', 1, 'stopped'], ['er-i41a2', 'A1', 1, 'working']]);
  const row41 = one.events().filter((e) => e.task === 41);
  assert.deepEqual(['stop', 'launch'].map((t) => row41.filter((e) => e.type === t).map((e) => e.session)), [['er-i41a'], ['er-i41a2']]);
  assert.deepEqual(one.ledger().rows.map((x) => [x.status, x.session]), [['implementing', 'er-i41a2']]);
});

test('#204 F025 the stopped grace-stopped worker of a row that needed input is replaced after a failed launch or a restart, its row back in its stage (decision 19)', () => {
  for (const fail of ['launch', 'killed']) { // the replacement fails to launch after the stop, or the loop dies right after it
    const w = neededInput(['A1', 'A2']);
    const claude = w.claude;
    w.claude = (cmd, args, opts) => { const r = claude(cmd, args, opts); if (fail === 'killed' && args[0] === 'stop') throw new Error('killed'); return r; };
    w.launchFails = fail === 'launch';
    if (fail === 'killed') assert.throws(() => w.tick(T(13, 45)), /killed/);
    else assert.deepEqual(w.tick(T(13, 45)).stopped, ['er-i41a']);
    Object.assign(w, { claude, launchFails: false });
    const row41 = fail === 'launch' ? ['implementing', ''] : ['blocked', 'er-i41a needs input']; // a killed loop wrote no ledger
    assert.deepEqual([w.ledger().rows.map((x) => [x.status, x.next])[0], w.claudeCalls.filter((c) => c.args[0] === 'stop').length], [row41, 1], fail);
    const r = w.tick(T(13, 50));
    assert.deepEqual([r.stopped, r.launched, w.launches().at(-1).cfg, w.sessions().at(-1).attempt], [[], ['er-i41a2'], w.accts[1].dir, 1], fail);
    assert.deepEqual(w.ledger().rows.map((x) => [x.status, x.session]), [['implementing', 'er-i41a2']], fail);
  }
});

// F026: the 13:45 tick finds #41's worker limited, by a grace stop whose turn ended at 13:44:30 or by a blocked limit. Before
// 13:50 it resumes, posts `posted` and is grace-stopped again at 13:49, in the same or a new native session. `owner`: comments
// posted meanwhile by others. In a one-account pool nothing launches before 15:10.
function stoppedAgain({ first, session, posted, owner = [], comments = [], stopFails = false }) {
  const w = graceWorker(graceTranscript({ ended: '2026-11-19T13:44:30.000Z' }));
  w.issues[41] = { refined: true, comments };
  w.stopFails = stopFails;
  if (first === 'blocked') {
    w.set('er-i41a', 'blocked');
    w.logs[w.worker().id] = "You've hit your session limit · resets 3pm (UTC)\n";
  }
  w.tick(T(13, 45));
  assert.deepEqual([w.worker().state, w.worker().idleAt], ['limited', first === 'blocked' ? new Date(T(13, 45)).toISOString() : null]);
  w.set('er-i41a', 'working');
  w.issues[41].comments.push(...posted, ...owner);
  const again = graceTranscript({ note: 'note-2', ended: '2026-11-19T13:49:00.000Z' });
  if (session === 'new') {
    w.agents[w.accts[0].dir][0].sessionId = 'session-native-2';
    writeFileSync(join(dirname(w.transcript), 'session-native-2.jsonl'), again);
  } else writeFileSync(w.transcript, again, { flag: 'a' });
  w.tick(T(13, 50));
  assert.equal(w.worker().idleAt, null); // grace-limited: running for owner answers (decision 15)
  return w;
}
const question = () => ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T13:30:00Z');

test('#204 F026 a worker comment in a new grace turn after a failed stop for the owner question is not an owner reply', () => {
  for (const first of ['grace', 'blocked']) {
    for (const session of ['same', 'new']) {
      const w = stoppedAgain({ first, session, comments: [question()], stopFails: true, posted: [ask('Tests pass; still waiting.', '2026-11-19T13:48:00Z')] });
      assert.deepEqual([w.status()[41], w.ledger().rows[0].next, w.pending().map((e) => e.type)],
        ['owner', `[decision on #41](${question().url})`, ['owner-question']], `${first}, ${session}`);
      w.tick(T(13, 55)); // the same stop read again: still running
      assert.deepEqual([w.worker().idleAt, w.pending().map((e) => e.type)], [null, ['owner-question']], `${first}, ${session}`);
    }
  }
});

test('#204 decision 15: a worker that a tick finds grace-limited has no idle time, whether or not its turn end has a timestamp', () => {
  for (const ended of ['2026-11-19T13:44:30.000Z', null]) {
    const w = graceWorker(graceTranscript({ ended }));
    for (const m of [45, 50, 55]) {
      w.tick(T(13, m));
      assert.deepEqual([w.worker().state, w.worker().idleAt, w.worker().endedAt], ['limited', null, null], `${ended}, 13:${m}`);
    }
  }
});

test('#204 F026 an owner reply after a new grace turn ended is not seen while the worker is grace-limited; one after its stop counts', () => {
  for (const session of ['same', 'new']) {
    const w = stoppedAgain({ first: 'grace', session, comments: [question()], stopFails: true, posted: [], owner: [ask('Take CSV.', '2026-11-19T13:49:30Z')] });
    assert.deepEqual(w.pending().map((e) => e.type), ['owner-question'], session); // decision 15: posted before the worker's end
    w.stopFails = false;
    assert.deepEqual(w.tick(T(13, 55)).stopped, ['er-i41a'], session);
    assert.deepEqual(w.pending().map((e) => e.type), ['owner-question'], session);
    w.issues[41].comments.push(ask('Take CSV, as I said.', '2026-11-19T13:56:00Z'));
    w.tick(T(14));
    assert.deepEqual(w.pending().map((e) => e.type), ['owner-question', 'owner-reply'], session);
    assert.match(w.ledger().rows[0].next, /^owner replied: /, session);
  }
});

test('#204 F026 an owner question asked in a new grace turn is pending, also on the next tick', () => {
  for (const session of ['same', 'new']) {
    const w = stoppedAgain({ first: 'grace', session, posted: [ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T13:47:00Z'), ask('Asked the owner.', '2026-11-19T13:48:00Z')] });
    assert.deepEqual([w.status()[41], w.claudeCalls.filter((c) => c.args[0] === 'stop').length], ['owner', 1], session);
    w.tick(T(13, 55));
    assert.deepEqual(w.pending().map((e) => e.type).filter((t) => t.startsWith('owner-')), ['owner-question'], session); // not answered by its own comment
  }
});

// F028: #41's issue is closed as not planned while its row waits on input from er-i41a, which the 13:45 tick finds grace-stopped, and
// #43's worker er-i43a is grace-stopped in the same tick (reset 16:00). `asked`: er-i41a also asked the owner at 13:40.
test('#204 F028 a closed issue ends a needs-input row of a grace-stopped worker at issue-closed, and the tick goes on for another worker', () => {
  for (const asked of [false, true]) {
    const w = graceWorker(graceTranscript(), { rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 43, { status: 'implementing', session: 'er-i43a' })] });
    w.issues[43] = { refined: true };
    const other = w.agent('er-i43a', { state: 'working', stage: 'implement', issue: 43 });
    const otherTranscript = join(dirname(w.transcript), `session-${other}.jsonl`);
    writeFileSync(otherTranscript, `${JSON.stringify(assistantEntry)}\n`);
    w.set('er-i41a', 'blocked');
    w.tick(T(13, 35));
    assert.equal(w.ledger().rows[0].next, 'er-i41a needs input');
    w.set('er-i41a', 'working');
    w.issues[41] = { refined: true, closed: 'NOT_PLANNED', comments: asked ? [ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T13:40:00Z')] : [] };
    writeFileSync(otherTranscript, graceTranscript({ note: 'note-43', limit: "You've hit your session limit · resets 4pm (UTC)" }));
    for (const m of [45, 50]) {
      assert.deepEqual(w.tick(T(13, m)).launched, [], `asked: ${asked}, 13:${m}`);
      assert.deepEqual(w.ledger().rows.map((x) => [x.status, x.next]),
        [['blocked', 'issue closed (not planned) without a merged PR of this batch'], ['implementing', '']], `asked: ${asked}, 13:${m}`);
      assert.deepEqual(w.limits().map((e) => e.session), ['er-i41a', 'er-i43a'], `asked: ${asked}, 13:${m}`);
      assert.deepEqual([w.sessions().find((x) => x.name === 'er-i43a').state, w.loop().cooling], ['limited', { A1: T(16) }], `asked: ${asked}, 13:${m}`);
    }
    assert.deepEqual(w.pending().filter((e) => e.task === 41).map((e) => e.type), ['session-blocked', 'issue-closed'], `asked: ${asked}`);
  }
});

const lostStop = {
  'a listing without a native session ID': (w) => { const a = w.agents[w.accts[0].dir][0], id = a.sessionId; delete a.sessionId; return () => { a.sessionId = id; }; },
  'a transcript that cannot be found': (w) => { renameSync(w.transcript, `${w.transcript}.away`); return () => renameSync(`${w.transcript}.away`, w.transcript); },
  'a last line still being written': (w) => { writeFileSync(w.transcript, '{"type":"system","subtype":"bridge_st', { flag: 'a' }); return () => writeFileSync(w.transcript, 'atus"}\n', { flag: 'a' }); },
};
// How a grace-limited worker ends: the loop stops it, or `claude agents` lists it ended or no longer lists it.
const workerEnds = {
  'the loop stops it': (w) => { w.stopFails = false; },
  ...Object.fromEntries(['done', 'failed', 'stopped'].map((state) => [`it is listed ${state}`, (w) => w.set('er-i41a', state)])),
  'it is no longer listed': (w) => { w.agents[w.accts[0].dir] = []; },
};

// F026, F029 (decision 15): #41's worker asked the owner at 13:30 and the 13:45 tick finds it grace-stopped; its stop fails. The 13:47 tick
// cannot read that stop (`lost`) and the owner answers at 13:48; by 13:50 the worker ends (`end`). The owner answers again at 13:52.
test('#204 F026 F029 an owner answer posted before a grace-limited worker ends is not seen; one posted after its stop or listed end counts', () => {
  for (const ended of ['2026-11-19T13:44:30.000Z', null]) {
    for (const [lost, setUp] of Object.entries(lostStop)) {
      for (const [end, finish] of Object.entries(workerEnds)) {
        const at = `${lost}, ${end}, turn end ${ended}`;
        const w = graceWorker(graceTranscript({ ended }));
        w.issues[41] = { refined: true, comments: [question()] };
        w.stopFails = true;
        w.tick(T(13, 45));
        assert.deepEqual([w.status()[41], w.worker().state, w.worker().idleAt], ['owner', 'limited', null], at);
        const restore = setUp(w);
        w.tick(T(13, 47));
        assert.deepEqual([w.worker().state, w.worker().idleAt], ['working', null], at); // decision 6
        restore();
        w.issues[41].comments.push(ask('Take CSV.', '2026-11-19T13:48:00Z'));
        finish(w);
        for (const m of [50, 51]) {
          w.tick(T(13, m));
          assert.deepEqual([w.pending().map((e) => e.type), w.ledger().rows[0].next], [['owner-question'], `[decision on #41](${question().url})`], `${at}, 13:${m}`);
        }
        assert.ok(['stopped', 'done', 'failed'].includes(w.worker().state), at);
        w.issues[41].comments.push(ask('Take CSV, as I said.', '2026-11-19T13:52:00Z'));
        w.tick(T(13, 55));
        assert.deepEqual(w.pending().map((e) => e.type), ['owner-question', 'owner-reply'], at);
        assert.match(w.ledger().rows[0].next, /^owner replied: /, at);
      }
    }
  }
});

// F029 (decision 15): #41's worker asks the owner at 13:47 inside its grace turn, which ends at 13:49; the 13:50 tick finds it grace-stopped and
// stops it for the question. The owner answers at `at`, which the 13:55 tick reads.
test('#204 F029 an owner reply posted before the loop stops a grace-limited worker is not seen; one after the stop counts', () => {
  for (const [at, seen] of [['13:49:30', false], ['13:50:00', false], ['13:50:30', true]]) {
    const w = graceWorker(graceTranscript({ ended: '2026-11-19T13:49:00.000Z' }));
    w.issues[41] = { refined: true, comments: [ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T13:47:00Z'), ask('Asked the owner.', '2026-11-19T13:48:00Z')] };
    assert.deepEqual(w.tick(T(13, 50)).stopped, ['er-i41a'], at);
    assert.deepEqual([w.worker().state, w.worker().idleAt, w.worker().endedAt], ['stopped', null, new Date(T(13, 50)).toISOString()], at); // the stop's own time
    w.issues[41].comments.push(ask('Take CSV.', `2026-11-19T${at}Z`));
    w.tick(T(13, 55));
    assert.equal(w.pending().map((e) => e.type).at(-1), seen ? 'owner-reply' : 'owner-question', at);
    assert.equal(/^owner replied: /.test(w.ledger().rows[0].next), seen, at);
  }
});

// F030 (decision 15): #41's worker asked the owner at 13:30, and the 13:45 tick finds it grace-stopped in native session A (`handled`, its turn
// ended at 13:44:30) or no tick read that stop (its turn ended at 13:35); its stop fails. At 13:47 it is listed working in native session B and
// comments at 13:48. At 13:50 it is listed with A again, whose transcript cannot be found until 13:55. At 14:00 the loop stops it for the question.
test('#204 F030 after a return to an older native session whose transcript cannot be read, the other session\'s worker comment is no owner answer', () => {
  for (const handled of [true, false]) {
    const w = graceWorker(graceTranscript({ ended: handled ? '2026-11-19T13:44:30.000Z' : '2026-11-19T13:35:00.000Z' }));
    w.issues[41] = { refined: true, comments: [question()] };
    w.stopFails = true;
    const agent = w.agents[w.accts[0].dir][0], first = agent.sessionId;
    if (handled) w.tick(T(13, 45));
    agent.sessionId = 'session-native-2';
    writeFileSync(join(dirname(w.transcript), 'session-native-2.jsonl'), `${JSON.stringify(assistantEntry)}\n`);
    w.tick(T(13, 47));
    w.issues[41].comments.push(ask('Still checking the parser.', '2026-11-19T13:48:00Z'));
    agent.sessionId = first;
    renameSync(w.transcript, `${w.transcript}.away`);
    for (const [h, m, state] of [[13, 50, 'working'], [13, 55, 'limited'], [14, 0, 'stopped'], [14, 5, 'stopped']]) {
      if (h === 13 && m === 55) renameSync(`${w.transcript}.away`, w.transcript);
      if (h === 14) w.stopFails = false;
      w.tick(T(h, m));
      assert.deepEqual([w.worker().state, w.pending().map((e) => e.type), w.ledger().rows[0].next], [state, handled || h === 14 || m === 55 ? ['owner-question'] : [],
        handled || h === 14 || m === 55 ? `[decision on #41](${question().url})` : ''], `handled: ${handled}, ${h}:${m}`); // asked once a tick finds it idle
    }
  }
});

// F032 (decision 15): #41's worker asked the owner at 13:30 and the 13:45 tick finds it grace-stopped; its stop fails. Before 13:50 it resumes in
// the same or another native session, comments at 13:48 and ends its turn; the 13:50 tick finds it listed `end`, or no longer listed.
test('#204 F032 a grace-limited worker that resumes, comments and ends between ticks gives no owner answer', () => {
  const work = [userEntry, assistantEntry, { type: 'system', subtype: 'turn_duration', timestamp: '2026-11-19T13:49:00.000Z' }].map((e) => `${JSON.stringify(e)}\n`).join('');
  for (const session of ['same', 'new']) {
    for (const end of ['done', 'failed', 'stopped', 'gone']) {
      if (session === 'new' && end === 'gone') continue; // a session no longer listed names no native session
      const at = `${session}, ${end}`;
      const w = graceWorker(graceTranscript({ ended: '2026-11-19T13:44:30.000Z' }));
      w.issues[41] = { refined: true, comments: [question()] };
      w.stopFails = true;
      w.tick(T(13, 45));
      if (session === 'new') {
        w.agents[w.accts[0].dir][0].sessionId = 'session-native-2';
        writeFileSync(join(dirname(w.transcript), 'session-native-2.jsonl'), work);
      } else writeFileSync(w.transcript, work, { flag: 'a' });
      w.issues[41].comments.push(ask('Tests pass; still waiting.', '2026-11-19T13:48:00Z'));
      if (end === 'gone') w.agents[w.accts[0].dir] = [];
      else w.set('er-i41a', end);
      for (const m of [50, 55]) {
        w.tick(T(13, m));
        assert.deepEqual([w.status()[41], w.ledger().rows[0].next, w.pending().map((e) => e.type)], ['owner', `[decision on #41](${question().url})`, ['owner-question']], `${at}, 13:${m}`);
      }
    }
  }
});

// Decision 19: #41's worker `name` of `stage` on A1, which the 13:45 tick finds grace-stopped. In the `input` world its row waits on input since 13:35
// (`neededInput`); in the `ordinary` world the row is an ordinary row of that stage, and its worker was still working at 13:35. `issue` is #41's issue
// until 13:45, and `others` other rows' issues. Each world's `mark` counts its events and judgments before 13:45.
const inputStages = {
  refine: ['er-i41r', 'refining', null, {}],
  implement: ['er-i41a', 'implementing', null, { refined: true }],
  review: ['er-pr50', 'reviewing', 50, { refined: true, pr: { number: 50 } }],
  merge: ['er-pr50m', 'merging', 50, { refined: true, pr: { number: 50, approved: true } }],
};
function inputAndOrdinary(stage, { accounts = ['A1', 'A2'], rows = [], cap = 4, others = {} } = {}) {
  const [name, status, pr, issue] = inputStages[stage];
  const opts = { name, stage, pr, cap, rows: [row(1, 41, { status, pr, session: name }), ...rows] };
  const input = neededInput(accounts, { ...opts, others, issue: structuredClone(issue) });
  const ordinary = graceWorker(null, { accounts, ...opts });
  Object.assign(ordinary.issues, structuredClone(others), { 41: structuredClone(issue) });
  ordinary.tick(T(13, 35));
  writeFileSync(ordinary.transcript, graceTranscript());
  for (const w of [input, ordinary]) w.mark = [w.events().length, w.pending().length];
  return { input, ordinary, name, status, both: (fn) => [input, ordinary].forEach(fn) };
}
// The events since `mark` as [type, task, session], without a ledger write (only the input row's text changes), and the judgments queued since as [type, task].
const since = (w) => [w.events().slice(w.mark[0]).filter((e) => e.type !== 'ledger-write').map((e) => [e.type, e.task, e.session ?? null]),
  w.pending().slice(w.mark[1]).map((e) => [e.type, e.task])];
// What a tick did and left: its launches and stops, every row, the events and judgments since `mark`, and every record.
const observed = (w, r) => [r.launched, r.stopped, w.ledger().rows.map((x) => [x.issue, x.status, x.session, x.next, x.deps]), ...since(w),
  w.sessions().map((x) => [x.name, x.stage, x.attempt, x.account, x.state])];
// Both worlds tick at `now`: the input row's world sees what the ordinary row's world sees (decision 19). Returns that.
const tickBoth = (ws, now, at) => {
  const [input, ordinary] = [ws.input, ws.ordinary].map((w) => observed(w, w.tick(now)));
  assert.deepEqual(input, ordinary, at);
  return input;
};
// The loop dies in the 13:45 tick of `w` before the ledger names what it launched: once `claude --bg` accepted it (`launch`), once sessions.json kept
// its ID (`saved`), or as it called `claude --bg`, which never ran (`reservation`). Only sessions.json as it was then reaches disk; the ledger stays.
function diesBeforeLedger(w, crash) {
  const [claude, gh, body, last] = [w.claude, w.gh, w.body, readFileSync(join(w.dir, 'ledger.last.md'), 'utf8')];
  let checkpoint;
  const save = () => { checkpoint ??= readFileSync(join(w.dir, 'sessions.json'), 'utf8'); };
  w.claude = (cmd, args, opts) => {
    if (args[0] !== '--bg') return claude(cmd, args, opts);
    if (crash === 'reservation') { save(); return { code: 1, stdout: '', stderr: 'killed' }; }
    const r = claude(cmd, args, opts);
    if (crash === 'launch') save();
    return r;
  };
  w.gh = (args) => { if (args[2] === 'PATCH') save(); return gh(args); };
  w.tick(T(13, 45));
  Object.assign(w, { claude, gh, body });
  writeFileSync(join(w.dir, 'sessions.json'), checkpoint);
  writeFileSync(join(w.dir, 'ledger.last.md'), last);
  for (const f of ['ledger.next.md', 'ledger.seen.md']) rmSync(join(w.dir, f), { force: true });
}
const pause = (w, on) => writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...w.ctx(T(12)).settings, paused: on }));
const capOf = (w, cap) => writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...w.ctx(T(12)).settings, cap }));
// How a tick defers a launch, and how that clears before the next one. The last account is the only one not cooling.
const deferrals = {
  'an early hold': (w, on) => { w.issues[41].labels = on ? ['hold'] : null; },
  'a late hold': (w, on) => { if (on) w.onLabels = () => ok([[{ name: 'hold' }]]); else delete w.onLabels; },
  'a paused batch': pause,
  'a full cap': (w, on) => { // cap 1, whose slot #43's worker holds
    capOf(w, on ? 1 : 4);
    if (!on) return;
    const id = w.agent('er-i43a', { alias: 'A1', state: 'working', record: false });
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify([...w.sessions(), { name: 'er-i43a', stage: 'implement', issue: 43, pr: null, attempt: 1, account: 'A1', id,
      sessionId: `session-${id}`, startedAt: new Date(T(13)).toISOString(), endedAt: null, state: 'working' }]));
  },
  'no eligible account': (w, on) => { if (on) w.auth[w.accts.at(-1).dir] = ok({ loggedIn: false }); else delete w.auth[w.accts.at(-1).dir]; },
  'a failed launch': (w, on) => { w.launchFails = on; },
  'a revoked authorization': (w, on) => { w.body = on ? w.body.replace(`${AUTH}\n`, '') : w.body.replace('Roll call:', `${AUTH}\nRoll call:`); },
  'no refine owner': (w, on) => { if (on) writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'unknown' })); else rmSync(join(w.dir, 'coordinator-display.json')); },
};
const raisedBy = { 'a revoked authorization': 'authorization-missing', 'no refine owner': 'refine-owner-unknown' }; // F040

test('#204 decision 19: the first tick returns a needs-input row of a grace-stopped worker to its stage, whose replacement launches at the same attempt, at once on A2 or at the reset on A1, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const accounts of [['A1', 'A2'], ['A1']]) {
      const ws = inputAndOrdinary(stage, { accounts });
      const { name, status } = ws;
      for (const [h, m] of accounts.length > 1 ? [[13, 45]] : [[13, 45], [13, 50], [15, 5], [15, 10]]) {
        const at = `${stage}, ${accounts.join('+')}, ${h}:${m}`;
        const [launched, stopped, rows] = tickBoth(ws, T(h, m), at);
        const replaced = accounts.length > 1 || h === 15 && m === 10;
        assert.deepEqual([launched, stopped, rows[0].slice(1, 4)], [replaced ? [`${name}2`] : [], replaced ? [name] : [], [status, replaced ? `${name}2` : name, '']], at);
      }
      assert.deepEqual(ws.input.sessions().map((x) => [x.name, x.account, x.attempt, x.state]), [[name, 'A1', 1, 'stopped'], [`${name}2`, accounts.at(-1), 1, 'working']], stage);
    }
  }
});

test('#204 decision 19: F034 F040 a hold, a pause, the cap, no account, a failed launch, a missing authorization or refine owner defers the returned row as an ordinary row of its stage, never left blocked, and it relaunches at the same attempt, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const [history, defer] of Object.entries(deferrals)) {
      if (history === 'no refine owner' && stage !== 'refine') continue; // it defers only a refiner
      const at = `${stage}, ${history}`;
      const ws = inputAndOrdinary(stage);
      ws.both((w) => defer(w, true));
      for (const m of [45, 47]) {
        const [launched, , rows] = tickBoth(ws, T(13, m), `${at}, 13:${m}`);
        assert.deepEqual([launched, rows[0][1] === 'blocked'], [[], false], `${at}, 13:${m}`);
      }
      if (raisedBy[history]) assert.deepEqual(since(ws.input)[0].filter((e) => e[0] === raisedBy[history]).map((e) => e[1]), [41], at); // once, not withheld
      ws.both((w) => defer(w, false));
      const [launched, , rows, , , records] = tickBoth(ws, T(13, 50), at);
      assert.deepEqual([launched, rows[0].slice(1, 4), records.at(-1).slice(2, 4)], [[`${ws.name}2`], [ws.status, `${ws.name}2`, ''], [1, 'A2']], at);
    }
  }
});

test('#204 decision 19: a restart before the ledger names the replacement launches no second worker, in every stage and pool; a refining row names the live refiner it follows', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const cap of [4, 1]) {
      for (const crash of ['launch', 'saved']) {
        const at = `${stage}, cap ${cap}, ${crash}`;
        const ws = inputAndOrdinary(stage, { cap });
        ws.both((w) => diesBeforeLedger(w, crash));
        assert.deepEqual([ws.input.ledger().rows[0].next, ws.input.launches().length], [`${ws.name} needs input`, 1], at);
        const [launched, stopped, rows, , , records] = tickBoth(ws, T(13, 50), at);
        assert.deepEqual([launched, stopped, ws.input.launches().length], [[], [], 1], at);
        assert.deepEqual(rows[0].slice(1, 4), [ws.status, stage === 'refine' ? `${ws.name}2` : ws.name, ''], at); // `develop` names only an adopted refiner
        assert.deepEqual(records.map((x) => [x[0], x[2], x[4]]), [[ws.name, 1, 'stopped'], [`${ws.name}2`, 1, 'working']], at);
      }
    }
  }
});

test('#204 decision 19: F036 a replacement saved before its launch holds its slot while it registers, and the retry launches at its attempt, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const paused of [false, true]) {
      const at = `${stage}, paused: ${paused}`;
      const ws = inputAndOrdinary(stage);
      ws.both((w) => { diesBeforeLedger(w, 'reservation'); pause(w, paused); });
      const [launched, , rows, , , records] = tickBoth(ws, T(13, 45) + 60_000, at);
      assert.deepEqual([launched, records.map((x) => [x[0], x[4]])], [[], [[ws.name, 'stopped'], [`${ws.name}2`, 'working']]], at); // it holds its slot
      assert.deepEqual(rows[0].slice(1, 4), [ws.status, stage === 'refine' ? `${ws.name}2` : ws.name, ''], at);
      ws.both((w) => pause(w, false));
      const [again, , after, , , later] = tickBoth(ws, T(13, 50), at);
      assert.deepEqual([again, later.at(-1).slice(2, 4), after[0].slice(1, 4)], [[`${ws.name}3`], [1, 'A2'], [ws.status, `${ws.name}3`, '']], at);
    }
  }
});

test('#204 decision 19: F025 after a restart, a deferred relaunch for the returned row launches on a later tick, at the attempt of the worker its stage follows', () => {
  const histories = { // what the 13:50 tick finds, and how its launch is deferred
    'a reservation whose launch never ran, then a failed launch': ['reservation', null, (w, on) => { w.launchFails = on; }],
    'a finished replacement, then a failed launch': ['saved', 'done', (w, on) => { w.launchFails = on; }],
    'a finished replacement, then a paused batch': ['saved', 'done', pause],
  };
  for (const stage of ['refine', 'implement', 'review']) {
    for (const [history, [crash, ended, defer]] of Object.entries(histories)) {
      const at = `${stage}, ${history}`;
      const ws = inputAndOrdinary(stage);
      ws.both((w) => { diesBeforeLedger(w, crash); if (ended) w.set(`${ws.name}2`, ended); defer(w, true); });
      const [launched, , rows] = tickBoth(ws, T(13, 50), at);
      assert.deepEqual([launched, rows[0][1], rows[0][3]], [[], ws.status, ''], at);
      ws.both((w) => defer(w, false));
      const [again, , after, , , records] = tickBoth(ws, T(13, 55), at);
      // A refining row follows the refiner it names (`develop`'s refining branch); the other stages follow their newest record.
      const attempt = ended && stage !== 'refine' ? 2 : 1;
      assert.deepEqual([again, records.at(-1).slice(2, 4), after[0].slice(1, 4)], [[`${ws.name}3`], [attempt, 'A2'], [ws.status, `${ws.name}3`, '']], at);
    }
  }
});

// F025: #41's implementer er-i41a needed input, and the 13:45 tick finds it grace-stopped while the issue asks for a new refinement. That tick stops
// er-i41a and launches the refiner er-i41r on A2, and the loop dies before the ledger names er-i41r. By 13:50 er-i41r is grace-stopped too.
test('#204 decision 19: F025 a refiner replacement for the returned row of a grace-stopped implementer is deferred as for an ordinary row, then launches at its attempt', () => {
  for (const [history, defer] of [['launched at once', null], ...Object.entries(deferrals)]) {
    const ws = inputAndOrdinary('implement', { accounts: ['A1', 'A2', 'A3'] });
    ws.both((w) => {
      w.issues[41] = {};
      diesBeforeLedger(w, 'saved');
      const project = join(w.accts[1].dir, 'projects', 'fixture');
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, `session-${w.sessions().find((x) => x.name === 'er-i41r').id}.jsonl`), graceTranscript());
      defer?.(w, true);
    });
    const [launched, , rows] = tickBoth(ws, T(13, 50), history);
    assert.deepEqual([ws.input.sessions().find((x) => x.name === 'er-i41r').limited, ws.input.loop().cooling], ['grace', { A1: T(15, 10), A2: T(15, 10) }], history);
    if (defer) {
      assert.deepEqual([launched, rows[0][1] === 'blocked'], [[], false], history);
      if (raisedBy[history]) assert.deepEqual(since(ws.input)[0].filter((e) => e[0] === raisedBy[history]).map((e) => e[1]), [41], history); // F040
      ws.both((w) => defer(w, false));
      assert.deepEqual(tickBoth(ws, T(13, 55), history)[0], ['er-i41r2'], history);
    } else assert.deepEqual(launched, ['er-i41r2'], history);
    assert.deepEqual([ws.input.sessions().at(-1).attempt, ws.input.sessions().at(-1).account], [1, 'A3'], history);
    assert.deepEqual(ws.input.ledger().rows.map((x) => [x.status, x.session, x.next]), [['refining', 'er-i41r2', '']], history);
  }
});

// PR #50's checks still run (`on`), or are done.
const checksRun = (w, on) => {
  if (!on) { delete w.targets[`${REPO}#41`]; delete w.prs[`${REPO}#50`]; return; }
  const node = issueNode(41, w.issues[41]), pr = node.closedByPullRequestsReferences.nodes[0];
  pr.commits.nodes[0].commit.statusCheckRollup.state = 'PENDING';
  Object.assign(w, { targets: { ...w.targets, [`${REPO}#41`]: node }, prs: { ...w.prs, [`${REPO}#50`]: pr } });
};
// F035: #41's reviewer er-pr50 is grace-stopped once PR #50 is approved, and the owner has made #41 depend on #43, which is blocked elsewhere. At 13:45
// the PR's checks still run, or the batch's merge is off; that clears before 13:50.
test('#204 decision 19: F035 a returned row waits for its checks or merge=auto, then launches its merge before a dependency added meanwhile, as an ordinary reviewing row does', () => {
  const waits = {
    'its checks': [checksRun, 'waiting for checks to finish'],
    'merge=auto': [(w, on) => writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...w.ctx(T(12)).settings, merge: on ? 'off' : 'auto' })), 'waiting for merge authorization'],
  };
  for (const [wait, [set, next]] of Object.entries(waits)) {
    const ws = inputAndOrdinary('review', { rows: [row(2, 43, { status: 'blocked', next: 'waiting elsewhere' })] });
    ws.both((w) => { w.issues[41] = { refined: true, pr: { number: 50, approved: true } }; w.edit((l) => { l.rows[0].deps = [43]; }); set(w, true); });
    const [launched, stopped, rows] = tickBoth(ws, T(13, 45), wait);
    assert.deepEqual([launched, stopped, rows[0].slice(1, 5)], [[], ['er-pr50'], [wait === 'its checks' ? 'reviewing' : 'owner', 'er-pr50', next, [43]]], wait);
    ws.both((w) => set(w, false));
    assert.deepEqual(tickBoth(ws, T(13, 50), wait)[0], ['er-pr50m'], wait); // `develop` checks a row's dependencies only before it starts
  }
});

// F038: #41's merger er-pr50m holds the merge lock and is grace-stopped, and its replacement fails to launch at 13:45. The owner then makes #41 depend on
// #43, whose PR #60 is approved and waits for the lock.
test('#204 decision 19: F038 a returned merging row keeps its lock and relaunches its merger, and its new dependency waits for the lock, as for an ordinary merging row', () => {
  const ws = inputAndOrdinary('merge', { rows: [row(2, 43, { status: 'reviewing', pr: 60 })], others: { 43: { refined: true, pr: { number: 60, approved: true } } } });
  ws.both((w) => { w.launchFails = true; });
  const [launched, stopped, rows] = tickBoth(ws, T(13, 45));
  assert.deepEqual([launched, stopped, rows.map((x) => x.slice(1, 4))], [[], ['er-pr50m'], [['merging', 'er-pr50m', ''], ['reviewing', null, 'waiting for the merge lock']]]);
  ws.both((w) => { w.launchFails = false; w.edit((l) => { l.rows[0].deps = [43]; }); });
  const [again, , after] = tickBoth(ws, T(13, 50));
  assert.deepEqual([again, after.map((x) => x.slice(1, 4))], [['er-pr50m2'], [['merging', 'er-pr50m2', ''], ['reviewing', null, 'waiting for the merge lock']]]);
  assert.equal(JSON.parse(readFileSync(ws.input.lock, 'utf8')).issue, 41);
});

test('#204 decision 19: F039 a returned row queues a coordinator refinement as an ordinary row does, once its worker is stopped', () => {
  const ws = inputAndOrdinary('implement');
  ws.both((w) => { writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' })); w.issues[41] = {}; });
  const [launched, stopped, rows, , judgments] = tickBoth(ws, T(13, 45));
  assert.deepEqual([launched, stopped, rows[0].slice(1, 3), judgments], [[], ['er-i41a'], ['refining', null], [['coordinator-refine', 41]]]);
  assert.match(rows[0][3], /^awaiting coordinator refinement requested /);
});

test('#204 decision 19: F041 a returned row whose prompt is refused queues one launch-refused judgment across ticks, as an ordinary row does', () => {
  const ws = inputAndOrdinary('implement');
  ws.both((w) => setReadyGoal(w, 4001));
  for (const m of [45, 50, 55]) tickBoth(ws, T(13, m), `13:${m}`);
  assert.deepEqual(ws.input.pending().filter((e) => e.task === 41).map((e) => e.type), ['session-blocked', 'launch-refused']);
  assert.match(ws.input.ledger().rows[0].next, /^implement not launched: /);
});

// F042: the 13:45 tick saves #41's replacement er-i41a2 on A2 and dies before it launches. From 13:46 `claude agents` lists a session with that name,
// checkout and a native session ID, but no background job ID, `working` or `blocked`.
test('#204 decision 19: F042 a listed replacement without a job ID is decided as for an ordinary row: a stall judgment while it works, its own input wait when blocked', () => {
  for (const state of ['working', 'blocked']) {
    const ws = inputAndOrdinary('implement');
    ws.both((w) => { diesBeforeLedger(w, 'reservation'); w.agents[w.accts[1].dir].push({ sessionId: 'session-listed', name: 'er-i41a2', state, cwd: '/w', startedAt: '' }); });
    tickBoth(ws, T(13, 46), state);
    const [, , rows, events] = tickBoth(ws, T(17, 50), state);
    const [next, kind] = state === 'working' ? ['stalled: no GitHub progress for 4 h (er-i41a2)', 'stall'] : ['er-i41a2 needs input', 'session-blocked'];
    assert.deepEqual([rows[0].slice(1, 4), events.filter((e) => e[0] === kind).length], [['blocked', 'er-i41a', next], 1], state);
  }
});

// F045: the owner holds or deletes #41's row while it still reads `er-i41a needs input`, after the loop saved er-i41a's grace mark and before it
// published the row back in its stage: before the 13:45 tick that first finds the stop, or after a restart from that tick's session checkpoint. An edit
// during that tick's ledger write or after its publication is the control. #43 is held, so the batch stays open.
test('#204 decision 19: F045 a hold or deletion of the needs-input row of a grace-stopped worker keeps the owner\'s status and clears Next, as for an ordinary row', () => {
  const edits = { hold: (l) => { l.rows[0].status = 'hold'; }, deletion: (l) => { l.rows.splice(0, 1); } };
  for (const [edit, fn] of Object.entries(edits)) {
    for (const when of ['before the tick', 'after a restart', 'during the ledger write', 'after publication']) {
      const at = `${edit}, ${when}`;
      const ws = inputAndOrdinary('implement', { accounts: ['A1'], rows: [row(2, 43, { status: 'hold' })] });
      if (when === 'before the tick') ws.both((w) => w.edit(fn));
      if (when === 'during the ledger write') ws.both((w) => { const n = w.reads + 2; w.onRead = (k) => { if (k === n) w.edit(fn); }; });
      if (when === 'after a restart') ws.both((w) => diesBeforeLedger(w, 'saved'));
      else if (when === 'during the ledger write') ws.both((w) => w.tick(T(13, 45))); // GitHub keeps the owner's edit until the next write
      else tickBoth(ws, T(13, 45), `${at}, 13:45`);
      if (when === 'after a restart' || when === 'after publication') ws.both((w) => w.edit(fn));
      for (const m of [50, 55]) {
        const [, , rows] = tickBoth(ws, T(13, m), `${at}, 13:${m}`);
        assert.deepEqual(rows[0].slice(0, 4), [41, edit === 'hold' ? 'hold' : 'removed', 'er-i41a', ''], `${at}, 13:${m}`);
      }
    }
  }
});

// Decision 20: #41's implementer er-i41a on A1, the only account. In `input` its row waits on input since 13:35, and the 13:45 tick finds it grace-stopped
// (`neededInput`). In `ordinary`, as on `develop`, the worker of its implementing row is listed `blocked` on a usage limit at 13:45, with the same reset.
// Before 13:50 each worker resumes and asks something new: listed `blocked`, with no limit in its log. Each world's `mark` counts from then.
function askedAgain() {
  const input = neededInput(['A1']);
  const ordinary = graceWorker(null, { accounts: ['A1'] });
  ordinary.set('er-i41a', 'blocked');
  ordinary.logs[ordinary.worker().id] = "You've hit your session limit · resets 3:10pm (UTC)\n";
  const ws = { input, ordinary, both: (fn) => [input, ordinary].forEach(fn) };
  ws.both((w) => w.tick(T(13, 45)));
  assert.deepEqual([input, ordinary].map((w) => [w.worker().state, w.loop().cooling, w.ledger().rows[0].status, w.ledger().rows[0].next]),
    [['limited', { A1: T(15, 10) }, 'implementing', ''], ['limited', { A1: T(15, 10) }, 'implementing', '']]);
  ws.both((w) => { w.set('er-i41a', 'blocked'); w.logs[w.worker().id] = 'Which output format should I use?\n'; w.mark = [w.events().length, w.pending().length]; });
  return ws;
}

test('#204 decision 20: F043 a grace-stopped worker that asks again waits on input as an ordinary row: one judgment, and no launch or extra stop when it ends, gains a PR or asks the owner', () => {
  const histories = { // what changes after the 13:50 tick showed the new prompt
    'nothing more': () => {},
    'a done listing': (w) => w.set('er-i41a', 'done'),
    'a new PR': (w) => { w.issues[41] = { refined: true, pr: { number: 50 } }; },
    'an owner question': (w) => { w.issues[41].comments = [ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T13:52:00Z')]; },
  };
  for (const [history, then] of Object.entries(histories)) {
    const ws = askedAgain();
    const [, , rows] = tickBoth(ws, T(13, 50), `${history}, 13:50`);
    assert.deepEqual([rows[0].slice(1, 4), ws.input.worker().limited], [['blocked', 'er-i41a', 'er-i41a needs input'], true], history);
    ws.both(then);
    for (const [h, m] of [[13, 55], [14, 0], [15, 10]]) {
      const [launched, , after] = tickBoth(ws, T(h, m), `${history}, ${h}:${m}`); // a PR finishes the implement stage: `develop` stops the blocked worker
      assert.deepEqual([launched, after[0].slice(1, 4)], [[], ['blocked', 'er-i41a', 'er-i41a needs input']], `${history}, ${h}:${m}`);
    }
    assert.deepEqual(since(ws.input)[1].filter(([type]) => type === 'session-blocked'), [['session-blocked', 41]], history);
  }
});

// Decision 21: #41's worker `name` of `stage` on A1 needed input at 13:35, and the 13:45 tick found it grace-stopped in its native session A while A2 was
// logged out: its row went back to its stage, and nothing launched. Before 13:50 A2 is back, and the worker asks something new, listed `blocked` with no
// limit in its log, in native session `prompt` (A, or B): the 13:50 tick narrows its mark, and its row waits on input. With `prompt` 'B after work', a 13:48
// tick lists it `working` in B, which has no grace stop, so its mark ends there and the 13:50 prompt narrows nothing. Then it is listed `working` in A.
function askedAgainIn(stage, prompt) {
  const [name, status, pr, issue] = inputStages[stage];
  const w = neededInput(['A1', 'A2'], { name, stage, pr, rows: [row(1, 41, { status, pr, session: name })], issue: structuredClone(issue) });
  w.auth[w.accts[1].dir] = ok({ loggedIn: false });
  const r = w.tick(T(13, 45));
  assert.deepEqual([r.launched, w.worker().limited, w.ledger().rows[0].status], [[], 'grace', status], stage);
  delete w.auth[w.accts[1].dir];
  const listed = w.agents[w.accts[0].dir].find((a) => a.name === name), native = listed.sessionId;
  if (prompt !== 'A') listed.sessionId = 'session-native-2';
  if (prompt === 'B after work') w.tick(T(13, 48));
  w.set(name, 'blocked');
  w.logs[listed.id] = 'Which output format should I use?\n';
  w.tick(T(13, 50));
  assert.deepEqual([w.worker().limited, w.ledger().rows[0].status, w.ledger().rows[0].next], [prompt === 'B after work' ? undefined : true, 'blocked', `${name} needs input`], stage);
  listed.sessionId = native;
  w.set(name, 'working');
  w.mark = [w.events().length, w.pending().length];
  return { w, name, status };
}
const stops = (w) => w.claudeCalls.filter((c) => c.args[0] === 'stop').length;

test('#204 decision 21: F043 after a new prompt, the grace stop already handled leaves the row waiting on input, in the same native session or back from another, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const prompt of ['A', 'B', 'B after work']) {
      const at = `${stage}, the prompt in ${prompt}`;
      const { w, name } = askedAgainIn(stage, prompt);
      for (const [h, m] of [[13, 55], [14, 0], [15, 10]]) {
        const r = w.tick(T(h, m));
        assert.deepEqual([r.launched, r.stopped, w.ledger().rows[0].status, w.ledger().rows[0].next, w.worker().state, w.worker().limited],
          [[], [], 'blocked', `${name} needs input`, 'limited', true], `${at}, ${h}:${m}`);
      }
      assert.deepEqual([since(w)[0].filter(([type]) => type === 'limit'), stops(w), w.loop().cooling], [[], 0, {}], at); // its 15:10 reset has passed
    }
  }
});

test('#204 decision 21: F043 F049 after a new prompt, a grace note first seen is one limit, and returns the row to its stage only when dated after the tick that saw the prompt, in every stage', () => {
  const limit = "You've hit your session limit · resets 4pm (UTC)";
  for (const stage of Object.keys(inputStages)) {
    for (const timestamp of ['2026-11-19T13:48:00.000Z', '2026-11-19T13:50:00.000Z', null, '2026-11-19T13:54:00.000Z']) { // before the 13:50 tick, at it, undated, after it
      const at = `${stage}, a note at ${timestamp}`;
      const { w, name, status } = askedAgainIn(stage, 'B');
      writeFileSync(w.transcript, graceTranscript({ note: 'n2', timestamp, limit }), { flag: 'a' }); // A's next grace turn, unseen until now
      const later = timestamp?.startsWith('2026-11-19T13:54');
      for (const [h, m] of later ? [[13, 55]] : [[13, 55], [14, 0]]) {
        const r = w.tick(T(h, m));
        assert.deepEqual([since(w)[0].filter(([type]) => type === 'limit'), w.loop().cooling], [[['limit', 41, name]], { A1: T(16) }], `${at}, ${h}:${m}`);
        assert.deepEqual([r.stopped, r.launched, w.ledger().rows[0].status, w.ledger().rows[0].next],
          later ? [[name], [`${name}2`], status, ''] : [[], [], 'blocked', `${name} needs input`], `${at}, ${h}:${m}`);
      }
      assert.deepEqual(w.sessions().map((x) => [x.name, x.account, x.attempt, x.limited ?? null]),
        later ? [[name, 'A1', 1, 'grace'], [`${name}2`, 'A2', 1, null]] : [[name, 'A1', 1, true]], at);
    }
  }
});

// F046 (decision 21): the 13:45 tick of `inputAndOrdinary` saves the grace mark, and is killed inside `claude stop` for the replacement, before the stop
// takes effect. On restart the worker is listed `blocked`, its log stating the limit. Each world retries the stop and replaces it on A2 at the same attempt.
test('#204 decision 21: F046 a restart inside the stop of a grace-stopped worker then listed blocked on a usage limit replaces it at the same attempt, as for an ordinary row, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    const ws = inputAndOrdinary(stage);
    const { name, status } = ws;
    ws.both((w) => {
      const claude = w.claude;
      w.claude = (cmd, args, opts) => { if (args[0] === 'stop') throw new Error('killed'); return claude(cmd, args, opts); };
      assert.throws(() => w.tick(T(13, 45)), /killed/);
      w.claude = claude;
      assert.deepEqual([w.worker().state, w.worker().limited], ['limited', 'grace'], stage); // its checkpoint
      w.set(name, 'blocked');
      w.logs[w.worker().id] = "You've hit your 5-hour limit · resets 3:10pm (UTC)\n";
    });
    assert.deepEqual(['status', 'next'].map((k) => ws.input.ledger().rows[0][k]), ['blocked', `${name} needs input`], stage); // a killed loop wrote no ledger
    const [launched, stopped, rows] = tickBoth(ws, T(13, 50), stage);
    assert.deepEqual([launched, stopped, rows[0].slice(1, 4)], [[`${name}2`], [name], [status, `${name}2`, '']], stage);
    assert.deepEqual(ws.input.sessions().map((x) => [x.name, x.account, x.attempt, x.state]), [[name, 'A1', 1, 'stopped'], [`${name}2`, 'A2', 1, 'working']], stage);
  }
});

// Decision 22 (F050): #41's worker `name` of `stage` on A1, with A2 eligible, is listed `working` in its native session A with no grace stop at 13:45, and asks
// for input at 13:50, listed `blocked` with no limit in its log, in native session B (or A, with `inB` false): no grace mark, and its row waits on input. Then it is listed `working` in A.
function askedFirst(stage, inB = true) {
  const [name, status, pr, issue] = inputStages[stage];
  const w = graceWorker(null, { accounts: ['A1', 'A2'], name, stage, pr, rows: [row(1, 41, { status, pr, session: name })] });
  w.issues[41] = structuredClone(issue);
  w.tick(T(13, 45));
  const listed = w.agents[w.accts[0].dir].find((a) => a.name === name), native = listed.sessionId;
  if (inB) listed.sessionId = 'session-native-2';
  w.set(name, 'blocked');
  w.logs[listed.id] = 'Which output format should I use?\n';
  w.tick(T(13, 50));
  assert.deepEqual([w.worker().limited, w.ledger().rows[0].status, w.ledger().rows[0].next], [undefined, 'blocked', `${name} needs input`], stage);
  listed.sessionId = native;
  w.set(name, 'working');
  w.mark = [w.events().length, w.pending().length];
  return { w, name, status };
}
const SESSION_LIMIT = "You've hit your session limit · resets 4pm (UTC)";
// After the prompt, ticks at each [h, m] find a grace note first seen, logged once with A1 cooling until 16:00, and the row still waiting on input, as an ordinary input row on `develop`.
function keepsWait(w, name, times, at) {
  for (const [h, m] of times) {
    const r = w.tick(T(h, m));
    assert.deepEqual([r.stopped, r.launched, w.ledger().rows[0].status, w.ledger().rows[0].next, w.worker().limited], [[], [], 'blocked', `${name} needs input`, true], `${at}, ${h}:${m}`);
    assert.deepEqual([since(w)[0].filter(([type]) => type === 'limit'), w.loop().cooling], [[['limit', 41, name]], { A1: T(16) }], `${at}, ${h}:${m}`);
  }
}

test('#204 decision 22: F050 a prompt seen without a grace mark, before any grace stop or after work ended it, keeps the wait against a returning session\'s unseen note dated before it, at it or undated, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const before of ['no grace stop', 'work that ended the mark']) {
      for (const timestamp of ['2026-11-19T13:47:00.000Z', '2026-11-19T13:50:00.000Z', null]) {
        const at = `${stage}, ${before}, a note at ${timestamp}`;
        const { w, name } = before === 'no grace stop' ? askedFirst(stage) : askedAgainIn(stage, 'B after work');
        assert.equal(w.worker().promptAt, new Date(T(13, 50)).toISOString(), at);
        writeFileSync(w.transcript, graceTranscript({ note: 'n2', timestamp, limit: SESSION_LIMIT }), { flag: 'a' }); // native session A's next grace turn, unseen until now
        keepsWait(w, name, [[13, 55], [14, 0]], at);
      }
    }
  }
});

test('#204 decision 22: F050 a later prompt moves the cutoff: after a narrowed prompt, work and a second prompt, a returning note dated between them or at the second keeps the wait, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const timestamp of ['2026-11-19T13:53:00.000Z', '2026-11-19T13:55:00.000Z']) {
      const at = `${stage}, a note at ${timestamp}`;
      const { w, name, status } = askedAgainIn(stage, 'B'); // narrowed at 13:50 in B
      const listed = w.agents[w.accts[0].dir].find((a) => a.name === name), native = listed.sessionId;
      listed.sessionId = 'session-native-2'; // B works on the answer, which hands the row back to its stage ...
      assert.deepEqual([w.tick(T(13, 52)).launched, w.ledger().rows[0].status, w.worker().limited], [[], status, undefined], at);
      w.set(name, 'blocked'); // ... and asks again
      w.logs[listed.id] = 'Which test runner should I use?\n';
      w.tick(T(13, 55));
      assert.deepEqual([w.ledger().rows[0].status, w.ledger().rows[0].next, w.worker().promptAt], ['blocked', `${name} needs input`, new Date(T(13, 55)).toISOString()], at);
      listed.sessionId = native;
      w.set(name, 'working');
      writeFileSync(w.transcript, graceTranscript({ note: 'n2', timestamp, limit: SESSION_LIMIT }), { flag: 'a' });
      keepsWait(w, name, [[14, 0], [14, 5]], at);
    }
  }
});

test('#204 decision 22: F050 the native session that asked, asking anew between polls, moves the cutoff: its note dated before the second poll keeps the wait, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const timestamp of ['2026-11-19T13:52:00.000Z', '2026-11-19T13:55:00.000Z']) {
      const at = `${stage}, a note at ${timestamp}`;
      const { w, name } = askedAgainIn(stage, 'A'); // narrowed at 13:50 in A
      w.set(name, 'blocked'); // still listed `blocked` at 13:55, with another question in its log
      w.logs[w.worker().id] = 'Which test runner should I use?\n';
      w.tick(T(13, 55));
      assert.deepEqual([w.ledger().rows[0].next, w.worker().promptAt], [`${name} needs input`, new Date(T(13, 55)).toISOString()], at);
      w.set(name, 'working');
      writeFileSync(w.transcript, graceTranscript({ note: 'n2', timestamp, limit: SESSION_LIMIT }), { flag: 'a' });
      keepsWait(w, name, [[14, 0], [14, 5]], at);
    }
  }
});

test('#204 decision 22: F050 an undated note first seen in the native session the loop saw asking ends the wait: the row returns to its stage and relaunches at the same attempt, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const before of ['a narrowed prompt', 'a prompt without a grace mark']) {
      const at = `${stage}, ${before}`;
      const { w, name, status } = before === 'a narrowed prompt' ? askedAgainIn(stage, 'A') : askedFirst(stage, false);
      writeFileSync(w.transcript, graceTranscript({ note: 'n2', limit: SESSION_LIMIT }), { flag: 'a' }); // undated, in A, which asked
      const r = w.tick(T(13, 55));
      assert.deepEqual([r.stopped, r.launched, w.ledger().rows[0].status, w.ledger().rows[0].next], [[name], [`${name}2`], status, ''], at);
      assert.deepEqual(w.sessions().map((x) => [x.name, x.account, x.attempt, x.limited ?? null]), [[name, 'A1', 1, 'grace'], [`${name}2`, 'A2', 1, null]], at);
      assert.deepEqual([since(w)[0].filter(([type]) => type === 'limit'), w.loop().cooling], [[['limit', 41, name]], { A1: T(16) }], at);
    }
  }
});

// Decision 22 (F051): at one tick, reading the log of a worker listed `blocked` fails: `claude logs` exits nonzero (`logs`), or its account's auth probe does
// (`auth`), or the account is `logged out` or `metered` (decision 23). `agents`, the reference, fails that account's `claude agents` listing instead. Returns the function that ends the fault.
function readFault(w, fault) {
  const [claude, dir] = [w.claude, w.accts[0].dir];
  if (fault === 'agents') w.unreadable.add(dir);
  if (fault === 'auth') w.auth[dir] = { code: 1, stdout: '', stderr: 'auth status failed' };
  if (fault === 'logged out' || fault === 'metered') w.auth[dir] = ok(fault === 'metered' ? { loggedIn: true, apiProvider: 'vertex' } : { loggedIn: false });
  if (fault === 'logs') w.claude = (cmd, args, opts) => (args[0] === 'logs' ? { code: 1, stdout: '', stderr: 'logs failed' } : claude(cmd, args, opts));
  return () => { w.unreadable.delete(dir); delete w.auth[dir]; w.claude = claude; };
}
// The tick at `now` of each world, under its fault: what it did and left, as `observed`, without the events, and the record's state, mark and cutoff.
const faultTick = (ws, faults, now) => ws.map((w, i) => {
  const clear = readFault(w, faults[i]);
  const r = w.tick(now);
  clear();
  return [r.launched, r.stopped, w.ledger().rows.map((x) => [x.issue, x.status, x.session, x.next]), w.sessions().map((x) => [x.name, x.attempt, x.state, x.limited ?? null, x.promptAt ?? null])];
});
// F046's history: the 13:45 tick saves the grace mark and is killed inside `claude stop`; on restart the worker is listed `blocked`, its log stating the limit.
function killedInStop(w, name) {
  const claude = w.claude;
  w.claude = (cmd, args, opts) => { if (args[0] === 'stop') throw new Error('killed'); return claude(cmd, args, opts); };
  assert.throws(() => w.tick(T(13, 45)), /killed/);
  w.claude = claude;
  w.set(name, 'blocked');
  w.logs[w.worker().id] = "You've hit your 5-hour limit · resets 3:10pm (UTC)\n";
}

test('#204 decision 22: F051 after a restart inside the stop, a failed log read or auth probe decides nothing, as a failed listing, and the tick that reads the log replaces the worker or launches the next stage, in every stage', () => {
  for (const stage of [...Object.keys(inputStages), 'implement with its PR open']) {
    for (const fault of ['logs', 'auth']) {
      const at = `${stage}, a failed ${fault}`;
      const opened = stage === 'implement with its PR open';
      const ws = inputAndOrdinary(opened ? 'implement' : stage), ref = inputAndOrdinary(opened ? 'implement' : stage);
      const { name, status } = ws;
      for (const w of [ws.input, ws.ordinary, ref.input]) {
        killedInStop(w, name);
        if (opened) w.issues[41] = { refined: true, pr: { number: 50 } }; // the review's `er-pr50` history
      }
      const [input, ordinary, failedListing] = faultTick([ws.input, ws.ordinary, ref.input], [fault, fault, 'agents'], T(13, 50));
      assert.deepEqual(input, failedListing, at);
      assert.deepEqual([input[0], input[1], input[3][0].slice(2)], [[], [], ['unknown', 'grace', new Date(T(13, 35)).toISOString()]], at); // the cutoff of its 13:35 prompt stays
      assert.deepEqual(ordinary[3][0].slice(2), ['unknown', 'grace', null], at);
      const [launched, stopped, rows] = tickBoth(ws, T(13, 55), at);
      assert.deepEqual([launched, stopped, rows[0].slice(1, 4)], opened ? [['er-pr50'], [name], ['reviewing', 'er-pr50', '']] : [[`${name}2`], [name], [status, `${name}2`, '']], at);
    }
  }
});

test('#204 decision 22: F051 a new prompt behind a failed log read or auth probe waits on input from the tick that reads the log, whose cutoff a note dated in between does not pass, in every stage', () => {
  for (const stage of Object.keys(inputStages)) {
    for (const fault of ['logs', 'auth']) {
      const at = `${stage}, a failed ${fault}`;
      const [w, ref] = [0, 1].map(() => {
        const [name, status, pr, issue] = inputStages[stage];
        const x = neededInput(['A1', 'A2'], { name, stage, pr, rows: [row(1, 41, { status, pr, session: name })], issue: structuredClone(issue) });
        x.auth[x.accts[1].dir] = ok({ loggedIn: false });
        x.tick(T(13, 45)); // grace-stopped: its row back in its stage, with no account for the replacement
        delete x.auth[x.accts[1].dir];
        x.set(name, 'blocked'); // it asks something new
        x.logs[x.worker().id] = 'Which output format should I use?\n';
        return x;
      });
      const [name, status] = inputStages[stage];
      const [failed, failedListing] = faultTick([w, ref], [fault, 'agents'], T(13, 50));
      assert.deepEqual(failed, failedListing, at);
      assert.deepEqual([failed[0], failed[1], failed[2][0].slice(1), failed[3][0].slice(2)], [[], [], [status, name, ''], ['unknown', 'grace', new Date(T(13, 35)).toISOString()]], at);
      const r = w.tick(T(13, 55));
      assert.deepEqual([r.launched, r.stopped, w.ledger().rows[0].status, w.ledger().rows[0].next, w.worker().limited, w.worker().promptAt],
        [[], [], 'blocked', `${name} needs input`, true, new Date(T(13, 55)).toISOString()], at);
      w.set(name, 'working');
      w.mark = [w.events().length, w.pending().length];
      writeFileSync(w.transcript, graceTranscript({ note: 'n2', timestamp: '2026-11-19T13:52:00.000Z', limit: SESSION_LIMIT }), { flag: 'a' }); // after the failed read, before the read prompt
      keepsWait(w, name, [[14, 0]], at);
    }
  }
});

test('#204 decision 22: F051 a worker without a grace mark listed blocked behind a failed log read or auth probe is decided as on develop: it waits on input, and the failed read sets no cutoff', () => {
  for (const fault of ['logs', 'auth']) {
    for (const before of ['working', 'a blocked limit']) {
      const at = `${before}, a failed ${fault}`;
      const w = graceWorker(null);
      if (before === 'a blocked limit') {
        w.set('er-i41a', 'blocked');
        w.logs[w.worker().id] = "You've hit your session limit · resets 3pm (UTC)\n";
      }
      w.tick(T(13, 45));
      w.set('er-i41a', 'blocked');
      w.logs[w.worker().id] = "You've hit your session limit · resets 4pm (UTC)\n"; // not read
      const [[launched, stopped, rows, records]] = faultTick([w], [fault], T(13, 50));
      assert.deepEqual([launched, stopped, rows, records], [[], [], [[41, 'blocked', 'er-i41a', 'er-i41a needs input']],
        [['er-i41a', 1, 'blocked', before === 'working' ? null : true, null]]], at);
      assert.deepEqual([w.loop().cooling, w.pending().map((e) => [e.type, e.task])], [before === 'working' ? {} : { A1: T(15) }, [...before === 'working' ? [] : [['accounts-at-cap', undefined]], ['session-blocked', 41]]], at); // its 13:45 limit left no account
    }
  }
});

// Decision 23 (F052): #41's implementer asked the owner at 13:30, and the 13:45 tick finds it grace-stopped; its stop fails. At 13:50 it is listed `blocked`
// and its log is not read (`fault`); the failed-listing world fails A1's `claude agents` instead. It comments at 13:52, and at 13:55 its log states a limit.
test('#204 decision 23: F052 a failed read of a grace-marked worker sets no idle time, as a failed listing: its later comment is no owner answer', () => {
  for (const fault of ['logs', 'auth', 'logged out', 'metered']) {
    const [read, listing] = [fault, 'agents'].map((f) => {
      const w = graceWorker(graceTranscript());
      w.issues[41] = { refined: true, comments: [question()] };
      w.stopFails = true;
      w.tick(T(13, 45));
      assert.deepEqual([w.worker().state, w.worker().limited, w.worker().idleAt, w.pending().map((e) => e.type)], ['limited', 'grace', null, ['owner-question']], f);
      w.set('er-i41a', 'blocked');
      w.logs[w.worker().id] = "You've hit your session limit · resets 4pm (UTC)\n";
      faultTick([w], [f], T(13, 50));
      const at50 = [w.worker().state, w.worker().idleAt];
      w.issues[41].comments.push(ask('Tests passed; still checking.', '2026-11-19T13:52:00Z'));
      w.tick(T(13, 55));
      return [at50, w.worker().state, w.worker().idleAt, w.status()[41], w.ledger().rows[0].next, w.pending().map((e) => e.type)];
    });
    assert.deepEqual(read, listing, fault);
    assert.deepEqual(read, [['unknown', null], 'limited', new Date(T(13, 55)).toISOString(), 'owner', `[decision on #41](${question().url})`, ['owner-question']], fault);
  }
});

// Decision 23 (F053): the 13:45 tick stops #41's grace-stopped implementer on A1, records its metrics, and fails to launch the replacement on A2. At 13:50
// the job is listed `blocked`, in its native session or in another, and its log is not read; the failed-listing world fails A1's `claude agents` instead.
// At 13:55 it is listed `stopped` in its own native session again.
test('#204 decision 23: F053 a failed read keeps a recorded stop, as a failed listing: the replacement launches on A2 at the same attempt, and the stop is measured once', () => {
  for (const fault of ['logs', 'auth', 'logged out', 'metered']) {
    for (const native of ['its own', 'another']) {
      const at = `${fault}, ${native} native session`;
      const [read, listing] = [fault, 'agents'].map((f) => {
        const w = graceWorker(graceTranscript(), { accounts: ['A1', 'A2'] });
        w.launchFails = true;
        assert.deepEqual([w.tick(T(13, 45)).stopped, w.worker().state, w.worker().limited], [['er-i41a'], 'stopped', 'grace'], at);
        w.launchFails = false;
        const listed = w.agents[w.accts[0].dir][0], own = listed.sessionId;
        Object.assign(listed, { state: 'blocked', ...(native === 'another' && { sessionId: 'session-native-2' }) });
        const [[launched, stopped, rows, records]] = faultTick([w], [f], T(13, 50));
        Object.assign(listed, { state: 'stopped', sessionId: own });
        const r = w.tick(T(13, 55));
        return [launched, stopped, rows, records.map((x) => x.slice(0, 4)), r.launched, r.stopped,
          lines(join(w.dir, 'metrics.jsonl')).map((m) => [m.name, m.sessionId === own])];
      });
      assert.deepEqual(read, listing, at);
      assert.deepEqual(read, [['er-i41a2'], [], [[41, 'implementing', 'er-i41a2', '']], [['er-i41a', 1, 'stopped', 'grace'], ['er-i41a2', 1, 'working', null]], [], [],
        [['er-i41a', true]]], at);
    }
  }
});

// Decision 23 (F053): `launch` stopped #41's grace-stopped worker, which awaits its end and metrics, and the owner then removed its row. At 13:50 the
// job is listed `blocked` and its log is not read; the failed-listing world fails A1's `claude agents` instead.
test('#204 decision 23: F053 a failed read ends a stopped record that awaits its first metrics, as a failed listing: the batch completes', () => {
  for (const fault of ['logs', 'auth']) {
    const [read, listing] = [fault, 'agents'].map((f) => {
      const w = graceWorker(graceTranscript());
      w.tick(T(13, 45));
      writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.sessions().map((x) => ({ ...x, state: 'stopped' })))); // as `launch` leaves it
      w.edit((l) => { l.rows.splice(0, 1); });
      w.set('er-i41a', 'blocked');
      const clear = readFault(w, f);
      const r = w.tick(T(13, 50));
      clear();
      return [r.complete, w.worker().state, w.worker().endedAt, lines(join(w.dir, 'metrics.jsonl')).map((m) => [m.name, m.outcome])];
    });
    assert.deepEqual(read, listing, fault);
    assert.deepEqual(read, [true, 'stopped', new Date(T(13, 50)).toISOString(), [['er-i41a', 'removed']]], fault);
  }
});

// Decision 23 (F051): F046's restart inside the stop of #41's implementer, whose row still waits on input, then `history` changes the facts. At 13:50 its
// log is not read, or A1's `claude agents` fails; by 13:55 its log asks a question. The control world skips the 13:50 tick.
test('#204 decision 23: F051 an input row stays as it is while its grace-marked worker is unknown: a question read later keeps the wait, under every fact history, as without the failed tick', () => {
  const histories = {
    'unchanged facts': () => {},
    'an open PR': (w) => { w.issues[41] = { refined: true, pr: { number: 50 } }; },
    'a new refinement': (w) => { w.issues[41] = {}; },
    'an owner question': (w) => { w.issues[41] = { refined: true, comments: [ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T13:47:00Z')] }; },
    'a closed issue': (w) => { w.issues[41] = { refined: true, closed: 'NOT_PLANNED' }; },
  };
  for (const [history, change] of Object.entries(histories)) {
    for (const fault of ['logs', 'auth', 'agents']) {
      const at = `${history}, a failed ${fault}`;
      const [failed, control] = [0, 1].map(() => { const w = inputAndOrdinary('implement').input; killedInStop(w, 'er-i41a'); change(w); return w; });
      const [[launched, stopped, rows, records]] = faultTick([failed], [fault], T(13, 50));
      assert.deepEqual([launched, stopped, rows, records.map((x) => x.slice(0, 4))], [[], [], [[41, 'blocked', 'er-i41a', 'er-i41a needs input']], [['er-i41a', 1, 'unknown', 'grace']]], at);
      const [a, b] = [failed, control].map((w) => {
        w.logs[w.worker().id] = 'Which output format should I use?\n';
        const r = w.tick(T(13, 55));
        return [r.launched, r.stopped, w.ledger().rows.map((x) => [x.status, x.session, x.next]), since(w)[1], w.sessions().map((x) => [x.name, x.state, x.limited ?? null])];
      });
      assert.deepEqual(a, b, at);
      assert.deepEqual([a[0], a[2]], [[], [['blocked', 'er-i41a', 'er-i41a needs input']]], at);
    }
  }
});

// Decision 23 (F054): #41's worker `name` of `stage` is replaced at 13:45 by `name`2 on A2, and the loop dies once `claude --bg` accepted it or once
// sessions.json kept its ID, before the ledger names it (`diesBeforeLedger`): Session still names `name`. At 13:52 `name`2 asks for input, and by 13:55 it
// is listed `working` again, its transcript ending in a grace stop dated 13:53. A3 is eligible.
test('#204 decision 23: F054 the worker Next names is the one waited on: a replacement grace-stopped after its prompt relaunches at the same attempt while Session names the earlier worker, in every stage', () => {
  for (const stage of ['implement', 'review', 'merge']) {
    for (const crash of ['launch', 'saved']) {
      const at = `${stage}, ${crash}`;
      const ws = inputAndOrdinary(stage, { accounts: ['A1', 'A2', 'A3'] });
      const { name, status } = ws;
      ws.both((w) => diesBeforeLedger(w, crash));
      assert.deepEqual(tickBoth(ws, T(13, 50), `${at}, 13:50`)[2][0].slice(1, 4), [status, name, ''], at);
      const replacement = (w) => w.agents[w.accts[1].dir].find((a) => a.name === `${name}2`);
      ws.both((w) => { replacement(w).state = 'blocked'; w.logs[replacement(w).id] = 'Which output format should I use?\n'; });
      assert.deepEqual(tickBoth(ws, T(13, 52), `${at}, 13:52`)[2][0].slice(1, 4), ['blocked', name, `${name}2 needs input`], at);
      ws.both((w) => {
        const project = join(w.accts[1].dir, 'projects', 'fixture');
        mkdirSync(project, { recursive: true });
        writeFileSync(join(project, `${replacement(w).sessionId}.jsonl`), graceTranscript({ note: 'n2', timestamp: '2026-11-19T13:53:00.000Z', limit: SESSION_LIMIT }));
        replacement(w).state = 'working';
      });
      const [launched, stopped, rows, , , records] = tickBoth(ws, T(13, 55), `${at}, 13:55`);
      assert.deepEqual([launched, stopped, rows[0].slice(1, 4), ws.input.launches().at(-1).cfg], [[`${name}3`], [`${name}2`], [status, `${name}3`, ''], ws.input.accts[2].dir], at);
      assert.deepEqual(records.map((x) => [x[0], x[2], x[3], x[4]]), [[name, 1, 'A1', 'stopped'], [`${name}2`, 1, 'A2', 'stopped'], [`${name}3`, 1, 'A3', 'working']], at);
    }
  }
});

// GitHub fails `w`'s next tick after reconciliation, at step 5's label read of #41's (or `issue`'s) closing PR (as in F003). Returns the function that ends the failure.
function labelReadFails(w, issue = 41) {
  const gh = w.gh;
  w.gh = (args) => {
    const r = gh(args);
    const data = args[1] === 'graphql' && JSON.parse(r.stdout);
    const closing = data && data.data.repository?.[`issue_${issue}`]?.closedByPullRequestsReferences.nodes[0];
    if (closing) closing.labels.totalCount = 1;
    return closing ? ok(data) : r;
  };
  w.onLabels = () => ok([null]);
  return () => { w.gh = gh; delete w.onLabels; };
}
// Decision 25: #41's worker `name` of `stage` on A1, with A2 eligible and no grace mark, asks for input at 13:47, which the ledger shows. At 13:50 it is listed
// `blocked` with the same prompt, in a tick that GitHub aborts after reconciliation (`aborted`) or that completes. Each world's `mark` counts from 13:45, and
// `saved` is sessions.json before 13:50. `rows` are other rows, and `others` their issues.
function promptShown(stage, aborted, { rows = [], others = {} } = {}) {
  const [name, status, pr, issue] = inputStages[stage];
  const w = graceWorker(null, { accounts: ['A1', 'A2'], name, stage, pr, rows: [row(1, 41, { status, pr, session: name }), ...rows] });
  Object.assign(w.issues, structuredClone(others), { 41: structuredClone(issue) });
  w.tick(T(13, 45));
  w.mark = [w.events().length, w.pending().length];
  w.set(name, 'blocked');
  w.logs[w.worker().id] = 'Which test runner should I use?\n';
  w.tick(T(13, 47));
  assert.deepEqual([w.ledger().rows[0].status, w.ledger().rows[0].next], ['blocked', `${name} needs input`], stage);
  w.saved = readFileSync(join(w.dir, 'sessions.json'), 'utf8');
  const end = aborted ? labelReadFails(w) : () => {};
  assert.equal(!!w.tick(T(13, 50)).githubDown, aborted, stage);
  end();
  return w;
}
// A tick's launches and stops, its rows, and the judgments queued since `mark`.
const outcome = (w, r) => [r.launched, r.stopped, w.ledger().rows.map((x) => [x.status, x.session, x.next]), since(w)[1]];

test('#204 decision 25: F003 a tick that GitHub aborts after it read a prompt leaves sessions.json as it was, with or without a grace mark', () => {
  for (const stage of ['review', 'merge']) {
    const plain = promptShown(stage, true); // no grace mark
    assert.equal(readFileSync(join(plain.dir, 'sessions.json'), 'utf8'), plain.saved, stage); // decisions 7, 25: it keeps nothing of the prompt it read
    const [name, status, pr, issue] = inputStages[stage];
    const w = neededInput(['A1'], { name, stage, pr, rows: [row(1, 41, { status, pr, session: name })], issue: structuredClone(issue) });
    w.tick(T(13, 45)); // the grace stop returns the row to its stage, with nothing to launch on: A1 cools
    assert.deepEqual([w.worker().limited, w.ledger().rows[0].status], ['grace', status], stage);
    w.set(name, 'blocked');
    w.logs[w.worker().id] = 'Which test runner should I use?\n'; // a prompt, which a completed tick would narrow the mark for
    const records = readFileSync(join(w.dir, 'sessions.json'), 'utf8');
    const end = labelReadFails(w);
    assert.equal(w.tick(T(13, 50)).githubDown, true, stage);
    end();
    assert.equal(readFileSync(join(w.dir, 'sessions.json'), 'utf8'), records, stage);
  }
});

test('#204 decision 25: F060 after an aborted tick read the prompt the ledger showed, the owner\'s 🆕 reset relaunches the stage as on develop, in two stages', () => {
  for (const stage of ['review', 'merge']) {
    const [name, status] = inputStages[stage];
    const [aborted, completed] = [true, false].map((x) => {
      const w = promptShown(stage, x);
      w.edit((l) => { l.rows[0].status = 'queued'; }); // 🆕
      w.set(name, 'done');
      return outcome(w, w.tick(T(13, 55)));
    });
    assert.deepEqual(aborted, completed, stage);
    assert.deepEqual(aborted, [[`${name}2`], [], [[status, `${name}2`, '']], [['session-blocked', 41], ['owner-reply', 41]]], stage);
  }
});

test('#204 decision 25: F061 after an aborted tick read the prompt the ledger showed, the worker\'s owner question and the owner\'s reply reach the ledger and the queue as on develop, in two stages', () => {
  for (const stage of ['review', 'merge']) {
    const [name] = inputStages[stage];
    const q = ask('<!-- dev-batch:owner issue=41 -->\nWhich runner?', '2026-11-19T13:51:00Z');
    const [aborted, completed] = [true, false].map((x) => {
      const w = promptShown(stage, x);
      w.issues[41].comments = [q];
      w.set(name, 'done');
      const asked = outcome(w, w.tick(T(13, 55)));
      w.issues[41].comments.push(ask('Use the built-in runner.', '2026-11-19T13:56:00Z'));
      return [asked, outcome(w, w.tick(T(14)))];
    });
    assert.deepEqual(aborted, completed, stage);
    const [[, , [asked], judged], [, , [replied], answered]] = aborted;
    assert.deepEqual([asked, judged], [['owner', name, `[decision on #41](${q.url})`], [['session-blocked', 41], ['owner-question', 41]]], stage);
    assert.deepEqual([replied.slice(0, 2), /^owner replied: /.test(replied[2]), answered], [['owner', name], true, [['session-blocked', 41], ['owner-question', 41], ['owner-reply', 41]]], stage);
  }
});

test('#204 decision 25: F063 after an aborted tick read the prompt the ledger showed, an approval sends no stop to the reviewer listed ended, which keeps its state, as on develop', () => {
  for (const ended of ['failed', 'stopped']) {
    const [aborted, completed] = [true, false].map((x) => {
      const w = promptShown('review', x);
      w.issues[41].pr.approved = true;
      w.set('er-pr50', ended);
      const r = w.tick(T(13, 55));
      return [...outcome(w, r), w.worker().state, w.events().filter((e) => e.type === 'stop-failed').length];
    });
    assert.deepEqual(aborted, completed, ended);
    assert.deepEqual(aborted, [[], [], [['blocked', 'er-pr50', 'er-pr50 needs input']], [['session-blocked', 41]], ended, 0], ended);
  }
});

// Decision 25 (F064): #43's approved PR 51 waits for the merge lock that #41's merger holds, as `promptShown` runs. By 13:55 the merger is listed ended.
test('#204 decision 25: F064 after an aborted tick read the merger\'s prompt the ledger showed, its end releases the merge lock at the next tick, as on develop', () => {
  for (const ended of ['done', 'failed', 'stopped']) {
    const [aborted, completed] = [true, false].map((x) => {
      const w = promptShown('merge', x, { rows: [row(2, 43, { status: 'reviewing', pr: 51 })], others: { 43: { refined: true, pr: { number: 51, approved: true } } } });
      assert.equal(w.ledger().rows[1].next, 'waiting for the merge lock', ended);
      w.set('er-pr50m', ended);
      return [...outcome(w, w.tick(T(13, 55))), JSON.parse(readFileSync(w.lock, 'utf8')).issue];
    });
    assert.deepEqual(aborted, completed, ended);
    assert.deepEqual([aborted[0], aborted[2][1], aborted[4]], [['er-pr51m'], ['merging', 'er-pr51m', ''], 43], ended);
  }
});

// Decision 25 (F065): #41's implementer er-i41a on A1 (A2 eligible) opens PR 50 and is listed `done` at 13:45, and the reviewer er-pr50 launches. At 13:50 the
// old implementer is listed `blocked` with a prompt in its log, in a tick that GitHub aborts after reconciliation or that completes. By 13:55 PR 50 is closed
// unmerged, the reviewer is listed `done` and the implementer `ended`.
test('#204 decision 25: F065 a previous stage\'s worker listed blocked in an aborted tick strands no row: the implement stage relaunches as on develop', () => {
  for (const ended of ['done', 'failed']) {
    const [aborted, completed] = [true, false].map((x) => {
      const w = graceWorker(null, { accounts: ['A1', 'A2'] });
      w.issues[41] = { refined: true, pr: { number: 50 } };
      w.set('er-i41a', 'done');
      assert.deepEqual(w.tick(T(13, 45)).launched, ['er-pr50'], ended);
      w.mark = [w.events().length, w.pending().length];
      w.set('er-i41a', 'blocked');
      w.logs[w.worker().id] = 'Which test runner should I use?\n';
      const end = x ? labelReadFails(w) : () => {};
      assert.equal(!!w.tick(T(13, 50)).githubDown, x, ended);
      end();
      assert.deepEqual(w.ledger().rows.map((r) => [r.status, r.session, r.next]), [['reviewing', 'er-pr50', '']], ended);
      w.issues[41].pr = { number: 50, closed: true };
      w.set('er-pr50', 'done');
      w.set('er-i41a', ended);
      return outcome(w, w.tick(T(13, 55)));
    });
    assert.deepEqual(aborted, completed, ended);
    assert.deepEqual(aborted, [['er-i41a2'], [], [['implementing', 'er-i41a2', '']], []], ended);
  }
});

// Decision 25's accepted limitation (F055's history), pinned, not guarded: #41's worker `name` of `stage` on A1 (A2 eligible), never grace-stopped, asks for
// input at 13:50 in native session B, a tick that GitHub aborts; so no completed tick saw the prompt. By 13:55 it is listed `working` in native session A,
// whose next grace note, unseen until now, is dated 13:48, before the prompt. The completed control keeps the wait; the aborted history relaunches the stage.
test('#204 decision 25: accepted limitation: a grace note older than a prompt only an aborted tick read stops the worker, and its stage relaunches at the same attempt, in two stages', () => {
  for (const stage of ['review', 'merge']) {
    const [name, status, pr, issue] = inputStages[stage];
    const [aborted, completed] = [true, false].map((x) => {
      const w = graceWorker(null, { accounts: ['A1', 'A2'], name, stage, pr, rows: [row(1, 41, { status, pr, session: name })] });
      w.issues[41] = structuredClone(issue);
      w.tick(T(13, 45));
      const listed = w.agents[w.accts[0].dir].find((a) => a.name === name), native = listed.sessionId;
      Object.assign(listed, { sessionId: 'session-native-2', state: 'blocked' });
      w.logs[listed.id] = 'Which test runner should I use?\n';
      const end = x ? labelReadFails(w) : () => {};
      assert.equal(!!w.tick(T(13, 50)).githubDown, x, stage);
      end();
      Object.assign(listed, { sessionId: native, state: 'working' });
      writeFileSync(w.transcript, graceTranscript({ note: 'n2', timestamp: '2026-11-19T13:48:00.000Z', limit: SESSION_LIMIT }));
      const r = w.tick(T(13, 55));
      return [r.launched, r.stopped, w.ledger().rows.map((y) => [y.status, y.session, y.next]), w.sessions().map((y) => [y.name, y.attempt, y.account]), w.limits().length];
    });
    assert.deepEqual(completed, [[], [], [['blocked', name, `${name} needs input`]], [[name, 1, 'A1']], 1], stage);
    assert.deepEqual(aborted, [[`${name}2`], [name], [[status, `${name}2`, '']], [[name, 1, 'A1'], [`${name}2`, 1, 'A2']], 1], stage);
  }
});

// Decision 27 (F068): #41's implementer er-i41a on A1 (A2 eligible), never grace-stopped, asks for input at 13:47 in native session A, and a completed tick
// shows it. At 13:50 it asks in native session B, and so does #42's reviewer er-pr52 on A1, so the tick writes the ledger. That tick fails at its second read of
// the source (`reread`), its ledger PATCH (`patch`) or (`late`) the label read of #43, whose hold is lifted for that tick only; `early` fails at its first read, and
// `none` completes. By 13:55 the worker is listed `working` in native session `in`, whose transcript ends in a grace note not yet handled, dated `at` or not.
// Returns the worker's prompt on disk after 13:50 and what the 13:55 tick did for #41.
function promptMoved(abort, { in: native, at }) {
  const w = graceWorker(null, { accounts: ['A1', 'A2'], rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 42, { status: 'reviewing', pr: 52, session: 'er-pr52' }), row(3, 43)] });
  Object.assign(w.issues, { 42: { refined: true, pr: { number: 52 } }, 43: { refined: true, labels: ['hold'] } });
  const reviewer = w.agent('er-pr52', { alias: 'A1', state: 'working', stage: 'review', issue: 42, pr: 52 });
  w.tick(T(13, 45));
  const listed = w.agents[w.accts[0].dir].find((a) => a.name === 'er-i41a'), sessions = { A: listed.sessionId, B: 'session-native-2' };
  listed.state = 'blocked';
  w.logs[listed.id] = 'Which test runner should I use?\n';
  w.tick(T(13, 47));
  assert.deepEqual([w.ledger().rows[0].status, w.ledger().rows[0].next], ['blocked', 'er-i41a needs input'], abort);
  listed.sessionId = sessions.B;
  w.set('er-pr52', 'blocked');
  w.logs[reviewer] = 'Which runner should the review use?\n';
  if (abort === 'late') w.issues[43] = { refined: true };
  const gh = w.gh;
  let reads = 0;
  const fails = { early: (args) => args[1] === `repos/${REPO}/issues/40` && ++reads === 1, reread: (args) => args[1] === `repos/${REPO}/issues/40` && ++reads === 2,
    patch: (args) => args[2] === 'PATCH', late: (args) => args.at(-1).includes('/issues/43/labels'), none: () => false }[abort];
  w.gh = (args) => (fails(args) ? { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' } : gh(args));
  assert.equal(!!w.tick(T(13, 50)).githubDown, abort !== 'none', abort);
  w.gh = gh;
  w.issues[43] = { refined: true, labels: ['hold'] };
  const { promptAt, promptIn, limited } = w.worker();
  Object.assign(listed, { sessionId: sessions[native], state: 'working' });
  writeFileSync(join(dirname(w.transcript), `${sessions[native]}.jsonl`), graceTranscript({ note: 'n1', timestamp: at }));
  const r = w.tick(T(13, 55));
  const own = (names) => names.filter((n) => n.startsWith('er-i41a'));
  return [[promptAt, promptIn === sessions.B ? 'B' : promptIn === sessions.A ? 'A' : promptIn, limited], own(r.launched), own(r.stopped),
    w.ledger().rows[0].status, w.ledger().rows[0].next, w.sessions().filter((x) => x.issue === 41).map((x) => [x.name, x.attempt, x.account, x.state]), w.limits().length];
}

test('#204 decision 27: F068 a tick that GitHub aborts at the ledger reread, the PATCH or a later label read keeps no prompt: the next grace note is ordered against the last completed tick\'s, as an early abort', () => {
  const replaced = [['er-i41a2'], ['er-i41a'], 'implementing', '', [['er-i41a', 1, 'A1', 'stopped'], ['er-i41a2', 1, 'A2', 'working']], 1];
  const waits = [[], [], 'blocked', 'er-i41a needs input', [['er-i41a', 1, 'A1', 'limited']], 1];
  const notes = { 'A, 13:49': { in: 'A', at: '2026-11-19T13:49:00.000Z' }, 'A, undated': { in: 'A', at: null }, 'B, undated': { in: 'B', at: null }, 'B, 13:49': { in: 'B', at: '2026-11-19T13:49:00.000Z' } };
  // After an abort the prompt of 13:47 in A governs (decisions 22, 25, 27); after the completed tick, the prompt of 13:50 in B.
  const kept = { 'A, 13:49': replaced, 'A, undated': replaced, 'B, undated': waits, 'B, 13:49': replaced };
  const completed = { 'A, 13:49': waits, 'A, undated': waits, 'B, undated': replaced, 'B, 13:49': waits };
  for (const [note, opts] of Object.entries(notes)) {
    for (const abort of ['early', 'reread', 'patch', 'late', 'none']) {
      const at = `${abort}, a note in ${note}`;
      const [prompt, ...outcome] = promptMoved(abort, opts);
      assert.deepEqual(prompt, abort === 'none' ? [new Date(T(13, 50)).toISOString(), 'B', undefined] : [new Date(T(13, 47)).toISOString(), 'A', undefined], at);
      assert.deepEqual(outcome, (abort === 'none' ? completed : kept)[note], at);
    }
  }
});

// Decision 27: #41's worker on A1, a one-account pool, is grace-stopped at 13:45. At 13:50 it is listed `blocked` with a prompt, in a tick whose ledger reread
// or PATCH fails: the narrowed mark stays off disk with the prompt. The 13:52 tick completes and saves all three.
test('#204 decision 27: F068 a tick that GitHub aborts after its session checkpoint keeps a grace mark the prompt it read narrows; the next completed tick saves the narrowed mark with the prompt', () => {
  for (const abort of ['reread', 'patch']) {
    const w = graceWorker(graceTranscript());
    w.tick(T(13, 45));
    assert.deepEqual([w.worker().state, w.worker().limited, w.ledger().rows[0].status], ['limited', 'grace', 'implementing'], abort);
    w.set('er-i41a', 'blocked');
    w.logs[w.worker().id] = 'Which test runner should I use?\n';
    const gh = w.gh;
    let reads = 0;
    const fails = { reread: (args) => args[1] === `repos/${REPO}/issues/40` && ++reads === 2, patch: (args) => args[2] === 'PATCH' }[abort];
    w.gh = (args) => (fails(args) ? { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' } : gh(args));
    assert.equal(w.tick(T(13, 50)).githubDown, true, abort);
    w.gh = gh;
    const fields = () => [w.worker().state, w.worker().limited, w.worker().promptAt];
    assert.deepEqual(fields(), ['blocked', 'grace', undefined], abort); // the checkpoint saved the listing, not the prompt
    w.tick(T(13, 52));
    assert.deepEqual([...fields(), w.ledger().rows[0].next], ['blocked', true, new Date(T(13, 52)).toISOString(), 'er-i41a needs input'], abort);
  }
});

// Decision 27, within the tick: #41's worker `name` of `stage` needs input at 13:35 in a one-account pool (`neededInput`). The 13:45 tick finds it grace-stopped,
// and the loop dies after its session checkpoint, before ledger.next.md (a crash at the PATCH, without the files it wrote first): its record keeps the grace
// mark while the ledger still shows the wait. At 13:50 it asks again,
// and #41 is open or `closed`. The prompt that tick read decides the row before it reaches disk: it keeps waiting on input, with no further judgment.
test('#204 decision 27: the prompt a tick read decides its rows before it reaches disk: a narrowed grace mark keeps the needs-input row waiting, in two stages', () => {
  for (const stage of ['implement', 'review']) {
    for (const closed of [false, true]) {
      const at = `${stage}, ${closed ? 'closed' : 'open'}`;
      const [name, status, pr, issue] = inputStages[stage];
      const w = neededInput(['A1'], { name, stage, pr, rows: [row(1, 41, { status, pr, session: name })], issue: structuredClone(issue) });
      const gh = w.gh;
      w.gh = (args) => { if (args[2] === 'PATCH') throw new Error('killed'); return gh(args); };
      assert.throws(() => w.tick(T(13, 45)), /killed/, at);
      w.gh = gh;
      for (const f of ['ledger.next.md', 'ledger.seen.md']) rmSync(join(w.dir, f), { force: true }); // not yet written when the loop died
      assert.deepEqual([w.worker().limited, w.ledger().rows[0].status, w.ledger().rows[0].next], ['grace', 'blocked', `${name} needs input`], at);
      w.set(name, 'blocked');
      w.logs[w.worker().id] = 'Which test runner should I use?\n';
      if (closed) w.issues[41].closed = 'NOT_PLANNED';
      w.mark = [w.events().length, w.pending().length];
      const r = w.tick(T(13, 50));
      assert.deepEqual([r.launched, r.stopped, w.ledger().rows.map((x) => [x.status, x.session, x.next]), w.worker().limited, ...since(w)], [[], [], [['blocked', name, `${name} needs input`]], true, [], []], at);
    }
  }
});

// `status --batch`'s account of each session in `w`.
function statusAccounts(w) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DEV_BATCH_|CLAUDE_|DEV_SKILLS_)/.test(k))), HOME: w.root };
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./batch.mjs', import.meta.url)), 'status', '--batch', w.dir], { cwd: w.root, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout).sessions.map((x) => [x.name, x.account]);
}

// F066: #41's implementer er-i41a runs on A2, a metered account, beside #42's reviewer er-pr52, listed `blocked` there; the coordinator's account is A1.
// The 13:47 tick shows A2 metered. At 13:50 er-i41a is listed `working`, its transcript holds a grace note (`grace`) or not, A2's auth probe fails,
// and #42's PR label read aborts the tick. er-pr52 is listed `working` again, so only a grace check probes A2, or `blocked`, which probes A2 on develop too.
test('#204 F066 a tick that GitHub aborts keeps no auth probe only a grace check made: status --batch still shows A2 metered, as on develop', () => {
  for (const reviewer of ['working', 'blocked']) {
    for (const grace of [true, false]) { // false: no grace check, as on develop
      const at = `er-pr52 ${reviewer}, ${grace ? 'a' : 'no'} grace note`;
      const w = graceWorker(null, { accounts: ['A2', 'A1'], rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 42, { status: 'reviewing', pr: 52, session: 'er-pr52' })] });
      w.issues[42] = { refined: true, pr: { number: 52 } };
      w.agent('er-pr52', { alias: 'A2', state: 'blocked', stage: 'review', issue: 42, pr: 52 });
      w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'vertex' });
      const accounts = () => statusAccounts(w);
      assert.equal(!!w.tick(T(13, 47)).githubDown, false, at);
      assert.deepEqual(accounts(), [['er-i41a', 'A2 metered'], ['er-pr52', 'A2 metered']], at);
      if (grace) writeFileSync(w.transcript, graceTranscript());
      w.set('er-pr52', reviewer);
      w.auth[w.accts[0].dir] = { code: 1, stdout: '', stderr: 'auth status failed' };
      const end = labelReadFails(w, 42);
      const probes = () => w.claudeCalls.filter((c) => c.args[0] === 'auth' && c.cfg === w.accts[0].dir).length, before = probes();
      assert.equal(w.tick(T(13, 50)).githubDown, true, at);
      end();
      assert.equal(probes() - before, grace || reviewer === 'blocked' ? 1 : 0, at); // one auth probe per account per tick
      const label = reviewer === 'working' ? 'A2 metered' : 'A2'; // a `blocked` listing's probe reaches loop.json on develop as well
      assert.deepEqual(accounts(), [['er-i41a', label], ['er-pr52', label]], at);
      assert.deepEqual([w.worker().state, w.limits(), w.loop().cooling], ['working', [], {}], at);
    }
  }
});

// F066, the coordinator's ledger: #41's implementer er-i41a runs on A1, the coordinator's metered account, which the 13:47 tick shows; #42's reviewer
// er-pr52 runs on A2. At 13:50 er-i41a's transcript holds a grace note (`grace`) or not, A1's auth probe fails, and #42's PR label read aborts the tick.
// er-i41a then writes again, so the healthy 13:55 poll probes no account, and its ledger shows A1 from the probe that loop.json kept.
test('#204 F066 after a tick that GitHub aborts, the next healthy poll still shows the coordinator\'s account metered, as on develop', () => {
  for (const grace of [true, false]) { // false: no grace check, as on develop
    const w = graceWorker(null, { accounts: ['A1', 'A2'], rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 42, { status: 'reviewing', pr: 52, session: 'er-pr52' })] });
    w.issues[42] = { refined: true, pr: { number: 52 } };
    w.agent('er-pr52', { alias: 'A2', state: 'working', stage: 'review', issue: 42, pr: 52 });
    writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ identity: { agent: 'claude', locator: 'er-i40c', accountDir: w.accts[0].dir } }));
    w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'vertex' });
    const shown = () => [JSON.parse(readFileSync(join(w.dir, 'coordinator.json'), 'utf8')).metered, w.ledger().summary.some((l) => l.includes('Claude account A1 (metered)'))];
    w.tick(T(13, 47));
    assert.deepEqual(shown(), [true, true], String(grace));
    if (grace) writeFileSync(w.transcript, graceTranscript());
    w.auth[w.accts[0].dir] = { code: 1, stdout: '', stderr: 'auth status failed' };
    const end = labelReadFails(w, 42);
    assert.equal(w.tick(T(13, 50)).githubDown, true, String(grace));
    end();
    writeFileSync(w.transcript, `${JSON.stringify(userEntry)}\n`, { flag: 'a' });
    assert.equal(w.tick(T(13, 55)).githubDown, undefined, String(grace));
    assert.deepEqual([...shown(), w.worker().state, w.limits(), w.loop().cooling], [true, true, 'working', [], {}], String(grace));
  }
});

// F066, a display cache hit: as above, but at 13:50 #42's reviewer er-pr52 on A2 asks for input, so both worlds write the ledger, and the tick's second read
// of the source (`reread`) or its ledger PATCH (`patch`) fails after the coordinator display has read A1, which only a grace check probed; or (`late`) #43,
// held by its label until then and refined by the coordinator, launches and its hold-label read fails, which the tick reports after its ledger write.
test('#204 F066 a display cache hit after a grace check\'s auth probe keeps the coordinator\'s account metered when the ledger reread, the PATCH or a later label read aborts the tick, as on develop', () => {
  for (const abort of ['reread', 'patch', 'late']) {
    const [graced, control] = [true, false].map((grace) => { // false: no grace check, as on develop
      const w = graceWorker(null, { accounts: ['A1', 'A2'], rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 42, { status: 'reviewing', pr: 52, session: 'er-pr52' }), ...(abort === 'late' ? [row(3, 43)] : [])] });
      Object.assign(w.issues, { 42: { refined: true, pr: { number: 52 } }, 43: { labels: ['hold'] } });
      const reviewer = w.agent('er-pr52', { alias: 'A2', state: 'working', stage: 'review', issue: 42, pr: 52 });
      writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ identity: { agent: 'claude', locator: 'er-i40c', accountDir: w.accts[0].dir }, ...(abort === 'late' && { refineOwner: 'coordinator' }) }));
      w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'vertex' });
      const shown = () => [JSON.parse(readFileSync(join(w.dir, 'coordinator.json'), 'utf8')).metered, w.ledger().summary.some((l) => l.includes('Claude account A1 (metered)'))];
      w.tick(T(13, 47));
      assert.deepEqual(shown(), [true, true], abort);
      w.issues[43] = {};
      if (grace) writeFileSync(w.transcript, graceTranscript());
      w.auth[w.accts[0].dir] = { code: 1, stdout: '', stderr: 'auth status failed' };
      w.set('er-pr52', 'blocked');
      w.logs[reviewer] = 'Which test runner should I use?\n';
      const [gh, edits] = [w.gh, w.edits.length];
      let reads = 0;
      const fails = { reread: (args) => args[1] === `repos/${REPO}/issues/40` && ++reads === 2, patch: (args) => args[2] === 'PATCH', late: (args) => args.at(-1).includes('/issues/43/labels') }[abort];
      w.gh = (args) => (fails(args) ? { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' } : gh(args));
      assert.equal(w.tick(T(13, 50)).githubDown, true, abort);
      w.gh = gh;
      const aborted = [w.edits.length - edits, ...shown(), statusAccounts(w)];
      writeFileSync(w.transcript, `${JSON.stringify(userEntry)}\n`, { flag: 'a' });
      assert.equal(w.tick(T(13, 55)).githubDown, undefined, abort);
      return [...aborted, ...shown(), w.ledger().rows.map((r) => [r.issue, r.status, r.next]), w.worker().state, w.limits(), w.loop().cooling];
    });
    assert.deepEqual(graced, control, abort);
    assert.deepEqual(graced.slice(0, 6), [abort === 'late' ? 1 : 0, true, true, [['er-i41a', 'A1 metered'], ['er-pr52', 'A2']], true, true], abort); // `late` wrote the ledger
  }
});

// Decision 24 (F057 – F059): the 15:10 reset tick stops #41's grace-stopped worker on A1 (`name` of `stage`), and its replacement fails to launch. Then
// `change` alters the world, and at 15:15 A1 lists the stopped job in native session B as `blocked`, its log not read (`fault`, `readFault`'s). A2 is offline
// (its `claude agents` fails) until 15:15, then as `a2` says (`none`: a one-account pool). Returns `faultTick`'s view of that tick, the accounts of its
// launches, and the issue that holds the merge lock.
function failedReadAfterStop(fault, { a2 = 'offline', issues = () => {}, change = () => {}, ...opts } = {}) {
  const name = opts.name ?? 'er-i41a';
  const w = graceWorker(graceTranscript(), { accounts: a2 === 'none' ? ['A1'] : ['A1', 'A2'], ...opts });
  issues(w);
  if (a2 !== 'none') w.unreadable.add(w.accts[1].dir);
  w.tick(T(13, 45));
  w.launchFails = true;
  assert.deepEqual(w.tick(T(15, 10)).stopped, [name], fault);
  w.launchFails = false;
  if (a2 === 'eligible') w.unreadable.delete(w.accts[1].dir);
  change(w);
  Object.assign(w.agents[w.accts[0].dir].find((a) => a.name === name), { state: 'blocked', sessionId: 'session-native-2' });
  const before = w.launches().length;
  const [observed] = faultTick([w], [fault], T(15, 15));
  return [...observed, w.launches().slice(before).map((c) => w.accts.find((x) => x.dir === c.cfg).alias), existsSync(w.lock) ? JSON.parse(readFileSync(w.lock, 'utf8')).issue : null];
}
const FAULTS = ['logs', 'metered', 'auth', 'logged out'];

test('#204 decision 24: F057 after a failed read, the replacement of the stopped worker launches on no account that lists it, as a failed listing: none with one account or A2 offline, on A2 once it is eligible', () => {
  for (const a2 of ['none', 'offline', 'eligible']) {
    for (const fault of FAULTS) {
      const at = `A2 ${a2}, a failed ${fault}`;
      const [read, listing] = [fault, 'agents'].map((f) => failedReadAfterStop(f, { a2 }));
      assert.deepEqual(read, listing, at);
      assert.deepEqual([read[0], read[1], read[2], read[4]], a2 === 'eligible' ? [['er-i41a2'], [], [[41, 'implementing', 'er-i41a2', '']], ['A2']]
        : [[], [], [[41, 'implementing', 'er-i41a', '']], []], at);
      assert.deepEqual(read[3][0].slice(0, 4), ['er-i41a', 1, 'stopped', 'grace'], at);
    }
  }
});

test('#204 decision 24: F058 after a failed read, no other row launches on the account that lists the stopped worker, as a failed listing, under a batch cap of one', () => {
  for (const fault of FAULTS) {
    const opts = { cap: 1, rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 43)],
      issues: (w) => { w.issues[43] = { refined: true, labels: ['hold'] }; }, // #43 is held until 15:15
      change: (w) => { w.issues[41] = { refined: true, labels: ['hold'] }; w.issues[43] = { refined: true }; } }; // then #41 is held and #43 released
    const [read, listing] = [fault, 'agents'].map((f) => failedReadAfterStop(f, opts));
    assert.deepEqual(read, listing, fault);
    assert.deepEqual([read[0], read[1], read[4]], [[], [], []], fault);
    assert.deepEqual(read[2].map((x) => x.slice(0, 3)), [[41, 'implementing', 'er-i41a'], [43, 'queued', null]], fault);
  }
});

test('#204 decision 24: F059 after a failed read, no merger launches on the account that lists the stopped merger, as a failed listing, once its row is held or removed', () => {
  for (const holder of ['held', 'removed']) {
    for (const fault of FAULTS) {
      const at = `${holder}, a failed ${fault}`;
      const opts = { name: 'er-pr50m', stage: 'merge', pr: 50, rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'reviewing', pr: 51 })],
        issues: (w) => { w.issues[41] = { refined: true, pr: { number: 50, approved: true } }; w.issues[43] = { refined: true, pr: { number: 51, approved: true } }; },
        change: (w) => {
          assert.deepEqual(w.ledger().rows.map((x) => [x.issue, x.status, x.next]), [[41, 'merging', ''], [43, 'reviewing', 'waiting for the merge lock']], at);
          if (holder === 'held') w.issues[41].labels = ['hold'];
          else w.edit((l) => { l.rows.splice(0, 1); });
        } };
      const [read, listing] = [fault, 'agents'].map((f) => failedReadAfterStop(f, opts));
      assert.deepEqual(read, listing, at);
      assert.deepEqual([read[0], read[1], read[4]], [[], [], []], at);
    }
  }
});

// Decision 26 (F067): #41's worker er-i41a on A1 is grace-stopped at 13:45, and A1 cools until 15:10. A2, the coordinator's account, is above the cap, so the
// worker keeps its slot. At 15:11 A1 lists the worker `blocked` and reading it fails (`fault`, `readFault`'s; `agents` is the failed-listing control), and A2 is
// at 100% until 16:00. `path`: `transfer`, the Claude coordinator on A2 hands over at once; `retry`, it was deferred at 13:45 to A2's window end at 15:05,
// which 15:11 finds extended; `codex`, a Codex coordinator's wake is usage-limited at 15:11. Returns `faultTick`'s view of 15:11, the accounts of its
// takeover launches, its `coordinator-failover-deferred` events and whether the coordinator route is unchanged.
function handoverAfterFailedRead(fault, path) {
  const w = graceWorker(graceTranscript(), { accounts: ['A1', 'A2'] });
  const file = (name) => join(w.dir, name);
  const put = (name, value) => writeFileSync(file(name), JSON.stringify(value));
  const a2 = (five, reset) => writeFileSync(join(w.accts[1].dir, 'dev-batch-usage.json'), JSON.stringify({ five_hour: { used_percentage: five, resets_at: reset / 1000 }, seven_day: { used_percentage: 10 } }));
  const deferred = () => w.events().filter((e) => e.type === 'coordinator-failover-deferred').length;
  put('settings.json', { ...JSON.parse(readFileSync(file('settings.json'), 'utf8')), coordinator_failover: 'on' });
  put('coordinator.json', { coordinator: 'er-i40c', alias: 'A2', metered: false });
  put('coordinator-display.json', { identity: path === 'codex' ? { agent: 'codex', label: 'lead' } : { agent: 'claude', locator: 'er-i40c', accountDir: w.accts[1].dir }, selection: 'old' });
  a2(path === 'retry' ? 100 : 90, T(15, 5));
  w.tick(T(13, 45));
  assert.deepEqual([w.worker().state, w.loop().cooling.A1, deferred(), w.launches().length], ['limited', T(15, 10), path === 'retry' ? 1 : 0, 0], path);
  a2(100, T(16));
  if (path === 'codex') put('wake-binding.json', { host: hostname(), cwd: w.root, threadId: '00000000-0000-4000-8000-000000000001', socket: join(w.root, 'socket'), limitedTurn: 'limited' });
  w.set('er-i41a', 'blocked');
  const [route, before] = [readFileSync(file('coordinator.json'), 'utf8'), deferred()];
  const [observed] = faultTick([w], [fault], T(15, 11));
  return [...observed, w.launches().map((c) => w.accts.find((x) => x.dir === c.cfg).alias), deferred() - before, readFileSync(file('coordinator.json'), 'utf8') === route];
}

test('#204 decision 26: F067 after a failed read, automatic coordinator handover launches no coordinator on that account, as a failed listing: it defers and keeps the route, on a transfer, an extended retry and a Codex wake', () => {
  for (const path of ['transfer', 'retry', 'codex']) {
    for (const fault of FAULTS) {
      const at = `${path}, a failed ${fault}`;
      const [read, listing] = [fault, 'agents'].map((f) => handoverAfterFailedRead(f, path));
      assert.deepEqual(read, listing, at);
      assert.deepEqual([read[0], read[1], read[2], read[4], read[5], read[6]], [[], [], [[41, 'implementing', 'er-i41a', '']], [], 1, true], at);
      assert.deepEqual(read[3][0].slice(0, 4), ['er-i41a', 1, 'unknown', 'grace'], at);
    }
  }
});

test('metrics report the effort and autocompact a session launched with, not later settings (§16)', () => {
  const w = world({ rows: [row(1, 41)] });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  const settings = JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8'));
  writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...settings, effort: 'high', autocompact: '200k' }));
  w.set('er-i41r', 'stopped');
  w.tick(T(10, 5));
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map((m) => [m.name, m.effort, m.autocompact]), [['er-i41r', 'xhigh', '320k']]);
});

test('owner revokes the authorization line', () => {
  const w = world({ rows: [row(1, 41), row(2, 43)], cap: 1 });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  w.body = w.body.replace(`${AUTH}\n`, '');
  w.issues[41] = { refined: true };
  w.set('er-i41r', 'done');
  const r = w.tick(T(10, 5));
  assert.deepEqual([r.launched, r.stopped], [[], ['er-i41r']]);
  assert.deepEqual(w.ledger().rows.map((x) => [x.status, x.next]), [['owner', "waiting for the owner's authorization"], ['owner', "waiting for the owner's authorization"]]);
  assert.ok(!w.body.includes('Owner authorization')); // the loop never writes a revoked line back
  w.body = w.body.replace('Roll call:', `${AUTH}\nRoll call:`); // restored
  assert.deepEqual(w.tick(T(10, 10)).launched, ['er-i41a']);
});

test('merge=auto under a line without the merge clause waits for merge authorization (I1)', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' })] });
  const line = AUTH.replace(', and squash merge each approval-eligible PR.', '.');
  writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8')), authorization: line }));
  w.body = w.body.replace(AUTH, line);
  w.issues[41] = { refined: true, pr: { number: 50, approved: true } };
  w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50 });
  const r = w.tick(T(10));
  assert.deepEqual([r.launched, existsSync(w.lock)], [[], false]);
  assert.deepEqual(w.ledger().rows.map((x) => [x.status, x.next]), [['owner', 'waiting for merge authorization']]);
});

test('a usage-limited merge session is not replaced once merge is no longer authorized (C24)', () => {
  for (const revoke of ['merge=off', 'a line without the merge clause']) {
    const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' })], accounts: ['A1', 'A2'] });
    const settings = JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8'));
    if (revoke === 'merge=off') settings.merge = 'off';
    else w.body = w.body.replace(AUTH, settings.authorization = AUTH.replace(', and squash merge each approval-eligible PR.', '.'));
    writeFileSync(join(w.dir, 'settings.json'), JSON.stringify(settings));
    w.issues[41] = { refined: true, pr: { number: 50, approved: true } };
    const id = w.agent('er-pr50m', { alias: 'A1', state: 'blocked', stage: 'merge', issue: 41, pr: 50 });
    w.logs[id] = "You've hit your session limit · resets 4pm (UTC)\n";
    assert.deepEqual([revoke, w.tick(T(12)).launched], [revoke, []]);
    assert.deepEqual(w.ledger().rows.map((x) => [x.status, x.next]), [['owner', 'waiting for merge authorization']]);
  }
});

test('a closed issue is done only through its own merged closing PR, closed as completed (C30)', () => {
  // Closed as completed while our merged PR only mentions it; closed as not planned although our closing PR merged.
  for (const issue of [{ closed: 'COMPLETED', mention: { number: 50, merged: true } }, { closed: 'NOT_PLANNED', pr: { number: 50, merged: true } }]) {
    const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 42, { deps: [41], batch: 2 })] });
    w.issues[41] = { refined: true, ...issue };
    w.agent('er-i41a', { stage: 'implement', issue: 41 });
    const r = w.tick(T(11));
    assert.deepEqual([issue.closed, r.launched, w.status()], [issue.closed, [], { 41: 'blocked', 42: 'waiting' }]);
    assert.deepEqual(w.pending().map((e) => [e.type, e.task]), [['issue-closed', 41]]);
  }
});

// A worker asks the owner on #41 at 10:30 and goes idle; the owner answers by comment at 11:10.
const ask = (body, at) => ({ databaseId: Date.parse(at) / 1000, body, authorAssociation: 'OWNER', createdAt: at, url: `https://github.com/${REPO}/issues/41#issuecomment-${Date.parse(at) / 1000}`, author: { login: LOGIN } });
function asked({ stopFails = false, other = [] } = {}) {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), ...other] });
  w.issues[41] = { refined: true, comments: [ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T10:30:00Z')] };
  w.agent('er-i41a', { state: 'working', stage: 'implement', issue: 41 });
  w.stopFails = stopFails;
  w.set('er-i41a', 'done');
  return w;
}

test('a worker question wakes an armed wait once per source while another row proceeds', async () => {
  const w = asked({ other: [row(2, 42)] });
  const armed = wait(w.dir, { timeoutSeconds: 1, pollMs: 5 });
  const result = w.tick(T(11));
  assert.deepEqual([w.status(), result.launched], [{ 41: 'owner', 42: 'refining' }, ['er-i42r']]);
  assert.equal(w.ledger().header.waiting, 1);
  const first = await armed;
  assert.deepEqual(first.events.map(e => [e.type, e.task, 'repo' in e]), [['owner-question', 41, false]]);
  assert.ok(first.events[0].detail.includes(w.issues[41].comments[0].url));
  w.tick(T(11, 1));
  reconcile(w.ctx(T(11, 2)));
  assert.deepEqual(w.pending(), []);
  const next = ask('<!-- dev-batch:owner issue=41 -->\nWhich encoding?', '2026-11-19T11:03:00Z');
  w.issues[41].comments.push(next);
  w.tick(T(11, 4));
  w.tick(T(11, 5));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  assert.ok(w.pending()[0].detail.includes(next.url));
  assert.ok(w.ledger().rows[0].next.includes(next.url));
});

for (const refineOwner of ['native', 'coordinator']) {
  test(`a queued reset retires the old question through a markerless ${refineOwner} verdict and rebuild`, () => {
    const old = question41();
    const w = world({ rows: [row(1, 41, { status: 'owner', next: `[decision on #41](${old.url})` })] });
    writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner, selection: 'active' }));
    w.issues[41] = { refined: true, verdict: 'owner', comments: [old] };
    w.edit(l => { l.rows[0].status = 'queued'; });
    const [worker] = w.tick(T(11)).launched;
    assert.equal(w.status()[41], 'refining');
    assert.ok(w.pending().some(e => e.type === 'owner-reply'));
    if (refineOwner === 'native') w.set(worker, 'done');
    else assert.equal(w.ledger().rows[0].session, null);
    w.issues[41].comments.push(ask('<!-- dev-batch:verdict issue=41 revision=1 state=owner -->', new Date(T(11, 5)).toISOString()));
    w.tick(T(11, 6));
    const [generic] = w.ledger().rows;
    assert.deepEqual([generic.status, generic.next], ['owner', 'decision needed on #41']);
    w.tick(T(11, 7));
    assert.equal(w.ledger().rows[0].next, generic.next);
    assert.equal(w.pending().some(e => e.type === 'owner-question'), false);

    const rebuilt = world({ rows: [generic] });
    rebuilt.issues[41] = w.issues[41];
    reconcile(rebuilt.ctx(T(12)));
    assert.equal(rebuilt.ledger().rows[0].next, generic.next);
    assert.deepEqual(rebuilt.pending(), []);
    const next = ask(old.body, new Date(T(12, 1)).toISOString());
    rebuilt.issues[41].comments.push(next);
    rebuilt.tick(T(12, 2));
    rebuilt.tick(T(12, 3));
    assert.deepEqual(rebuilt.pending().map(e => e.type), ['owner-question']);
    assert.ok(rebuilt.ledger().rows[0].next.includes(next.url));
  });
}

test('the published refinement checkpoint alone retires an old question before a markerless owner verdict', () => {
  const w = world({ rows: [row(1, 41)] });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.issues[41] = { refined: true, verdict: 'owner', comments: [question41()] };
  w.tick(T(11));
  const [checkpoint] = w.ledger().rows;
  assert.equal(checkpoint.next, 'awaiting coordinator refinement requested 2026-11-19T11:00:00.000Z');
  const rebuilt = world({ rows: [checkpoint] });
  rebuilt.issues[41] = w.issues[41];
  rebuilt.issues[41].comments.push(ask('<!-- dev-batch:verdict issue=41 revision=1 state=owner -->', new Date(T(11, 2)).toISOString()));
  reconcile(rebuilt.ctx(T(11, 3)));
  const [generic] = rebuilt.ledger().rows;
  assert.deepEqual([generic.status, generic.next], ['owner', 'decision needed on #41']);
  rebuilt.tick(T(11, 4));
  assert.equal(rebuilt.ledger().rows[0].next, generic.next);
  assert.deepEqual(rebuilt.pending(), []);
});

test('a new coordinator question preceding its owner verdict survives the next tick', () => {
  const w = world({ rows: [row(1, 41)] });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.issues[41] = { refined: true, verdict: 'owner', comments: [question41()] };
  w.tick(T(11));
  const rebuilt = world({ rows: w.ledger().rows });
  rebuilt.issues[41] = w.issues[41];
  const next = ask(question41().body, new Date(T(11, 1)).toISOString());
  w.issues[41].comments.push(next, ask('<!-- dev-batch:verdict issue=41 revision=1 state=owner -->', new Date(T(11, 2)).toISOString()));
  w.tick(T(11, 3));
  w.tick(T(11, 4));
  assert.deepEqual(w.pending().map(e => e.type), ['coordinator-refine', 'owner-question']);
  assert.ok(w.ledger().rows[0].next.includes(next.url));
  reconcile(rebuilt.ctx(T(11, 5))); // Only the published checkpoint survives, with no assignment receipt or native session.
  assert.deepEqual(rebuilt.pending().map(e => e.type), ['owner-question']);
  assert.ok(rebuilt.ledger().rows[0].next.includes(next.url));
});

test('a session idle after its owner question is stopped, and a later comment is the answer (I4)', () => {
  const w = asked();
  const r = w.tick(T(11));
  assert.deepEqual([w.status()[41], r.stopped], ['owner', ['er-i41a']]);
  w.issues[41].comments.push(ask('Take CSV.', '2026-11-19T11:10:00Z'));
  w.tick(T(11, 15));
  assert.deepEqual(w.pending().map((e) => e.type), ['owner-question', 'owner-reply']);
  assert.match(w.ledger().rows[0].next, /^owner replied: /);
});

test('when the asking session cannot be stopped, its window closes when it left working (I4)', () => {
  const w = asked({ stopFails: true });
  const r = w.tick(T(11));
  assert.deepEqual([w.status()[41], r.stopped, w.events().filter((e) => e.type === 'stop-failed').length], ['owner', [], 1]);
  assert.equal(w.sessions()[0].idleAt, new Date(T(11)).toISOString());
  w.issues[41].comments.push(ask('Take CSV.', '2026-11-19T11:10:00Z'));
  w.tick(T(11, 15));
  assert.deepEqual(w.pending().map((e) => e.type), ['owner-question', 'owner-reply']);
});

test('owner edits: order, hold and a deleted row', () => {
  const w = world({ rows: [row(1, 41), row(2, 43), row(3, 44), row(4, 45)], cap: 1 });
  const { start, end } = findRegion(w.body);
  const edited = w.ledger();
  edited.rows = [edited.rows[3], edited.rows[0], { ...edited.rows[2], status: 'hold' }]; // #45 to the top, #44 held, #43 deleted
  w.body = w.body.slice(0, start) + renderLedger(edited, { eol: '\n' }).replace('| 1 | #45', '|  1 | #45 ') + w.body.slice(end);
  assert.deepEqual(w.tick(T(10)).launched, ['er-i45r']);
  assert.deepEqual(w.ledger().rows.map((r) => [r.n, r.issue, r.status]), [[1, 45, 'refining'], [2, 43, 'removed'], [3, 41, 'queued'], [4, 44, 'hold']]);
  assert.deepEqual(w.events().filter((e) => e.type === 'owner-edit').map((e) => e.detail.split(' ')[0]).sort(), ['deleted', 'hold', 'order']);
});

test('the owner releases a held row', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold' })] });
  assert.deepEqual(w.tick(T(10)).launched, []);
  w.body = w.body.replace('| ⏸️ |', '| 🆕 |');
  assert.deepEqual(w.tick(T(10, 5)).launched, ['er-i41r']);
  assert.equal(w.status()[41], 'refining');
  assert.deepEqual(w.events().filter((e) => e.type === 'owner-edit').map((e) => e.detail), ['release #41']);
});

test('a hand-edited CRLF table with an unknown emoji keeps the row and is rewritten once', () => {
  const w = world({ rows: [row(1, 41, { status: 'refining', session: 'er-i41r' })] });
  w.agent('er-i41r', { state: 'working', stage: 'refine', issue: 41 });
  w.body = w.body.replace('| 🔍 |', '| 🟣 |').replaceAll('\n', '\r\n');
  const r = w.tick(T(10));
  assert.deepEqual(r.events.filter((e) => e.type === 'ledger-unreadable-row').map((e) => e.detail), ['row 1: unknown status 🟣']);
  assert.equal(r.wrote, true);
  assert.equal(w.status()[41], 'refining');
  assert.ok(!/(?<!\r)\n/.test(w.body)); // still CRLF throughout
  assert.equal(w.tick(T(10, 5)).wrote, false);
});

// ---- #206: each unreadable-row problem is logged once, until it changes or clears ----

const unreadableOf = (events) => events.filter((e) => e.type === 'ledger-unreadable-row').map((e) => e.detail);
const UNREADABLE = ['row 1: unreadable task cell (pull request)', 'row 2: unreadable task cell'];
const OTHER_PR = '[#65](https://github.com/example-org/other-repo/pull/65) Inspect'; // outside the source: no inspection read
// Rows 1 and 2 have Task cells the parser cannot read, so every tick keeps their lines as they are and reads them again.
function unreadableWorld(rows = []) {
  const w = world({ rows: [row(1, 41, { status: 'hold' }), row(2, 43, { status: 'hold' }), ...rows],
    render: (l) => renderLedger(l).replace('#41 Task 41', 'PR #50 Inspect').replace('#43 Task 43', 'Inspect 43') });
  w.prs[`${REPO}#50`] = issueNode(41, { pr: { number: 50 } }).closedByPullRequestsReferences.nodes[0];
  return w;
}

test('#206 AC-1 and AC-2 an unreadable row is logged once, and again only when its reason changes or it returns after a fix', () => {
  const w = unreadableWorld();
  assert.deepEqual(unreadableOf(w.tick(T(10)).events), UNREADABLE);
  for (let i = 1; i < 10; i++) w.tick(T(10, i * 5));
  assert.deepEqual(unreadableOf(w.events()), UNREADABLE); // AC-1: ten ticks, both events from the first
  w.body = w.body.replace('| Inspect 43 |', `| ${OTHER_PR} |`); // AC-2 (a): row 2's reason changes
  assert.deepEqual(unreadableOf(w.tick(T(11)).events), ['row 2: unreadable task cell (pull request)']);
  assert.deepEqual(unreadableOf(w.tick(T(11, 5)).events), []);
  w.body = w.body.replace(`| ${OTHER_PR} |`, '| #43 Task 43 |'); // AC-2 (b): fixed, then broken the same way again
  assert.deepEqual(unreadableOf(w.tick(T(11, 10)).events), []);
  w.body = w.body.replace('| #43 Task 43 |', `| ${OTHER_PR} |`);
  assert.deepEqual(unreadableOf(w.tick(T(11, 15)).events), ['row 2: unreadable task cell (pull request)']);
  assert.equal(unreadableOf(w.events()).length, 4);
});

test('#206 AC-4 a row with an unknown status and an unreadable PR cell logs two problems, both once', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold' })] });
  w.body = w.body.replace('| ⏸️ | — |', '| 🟣 | PR? |');
  assert.deepEqual(unreadableOf(w.tick(T(10)).events), ['row 1: unknown status 🟣', 'row 1: unreadable PR cell: PR?']);
  w.tick(T(10, 5));
  w.tick(T(10, 10));
  assert.equal(unreadableOf(w.events()).length, 2);
});

test('#206 AC-5 a tick GitHub aborts before its events are written leaves the reported set as it was', () => {
  const w = unreadableWorld([row(3, 42, { status: 'hold' })]); // an active row, so the facts query runs
  w.onRead = () => { w.ghDown = true; }; // the facts query fails after the source was read
  assert.ok(w.tick(T(10)).githubDown);
  assert.deepEqual(unreadableOf(w.events()), []);
  Object.assign(w, { ghDown: false, onRead: null });
  assert.deepEqual(unreadableOf(w.tick(T(10, 5)).events), UNREADABLE);
  assert.deepEqual(unreadableOf(w.tick(T(10, 10)).events), []);
  // A failed ledger write aborts the tick after its events were written, so those stay reported.
  w.body = w.body.replace('| Inspect 43 |', `| ${OTHER_PR} |`);
  w.writeFails = true;
  const failed = w.tick(T(10, 15));
  assert.deepEqual([failed.githubDown, unreadableOf(failed.events)], [true, ['row 2: unreadable task cell (pull request)']]);
  w.writeFails = false;
  assert.deepEqual(unreadableOf(w.tick(T(10, 20)).events), []);
});

test('#206 a tick stopped after writing its events has saved their problems, so they are not logged again', () => {
  const w = unreadableWorld();
  w.onRead = (n) => { if (n === 2) throw new Error('killed'); }; // the ledger write's fresh read, after step 8 wrote the events
  assert.throws(() => w.tick(T(10)), /killed/);
  assert.deepEqual([unreadableOf(w.events()), w.loop().unreadableRows], [UNREADABLE, UNREADABLE]);
  w.onRead = null;
  for (let i = 1; i < 10; i++) w.tick(T(10, i * 5));
  assert.deepEqual(unreadableOf(w.events()), UNREADABLE);
});

test('#206 a tick whose event drain fails saves none of its problems, so the next tick logs them again rather than losing them', () => {
  const w = unreadableWorld();
  const log = join(w.dir, 'events.jsonl');
  mkdirSync(log); // appending the tick's first event fails
  assert.throws(() => w.tick(T(10)), /EISDIR/);
  rmSync(log, { recursive: true });
  assert.deepEqual(unreadableOf(w.tick(T(10, 5)).events), UNREADABLE);
});

test('#206 a problem the loop repaired is logged again when the owner puts it back before the next tick', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold' })] });
  const purple = () => { w.body = w.body.replace('| ⏸️ |', '| 🟣 |'); };
  purple();
  w.writeFails = true;
  assert.deepEqual(unreadableOf(w.tick(T(10)).events), ['row 1: unknown status 🟣']);
  w.writeFails = false;
  const repaired = w.tick(T(10, 5)); // still reported, so no event; the write restores the row's previous status
  assert.deepEqual([unreadableOf(repaired.events), repaired.wrote, w.status()[41], w.loop().unreadableRows], [[], true, 'hold', []]);
  purple();
  assert.deepEqual(unreadableOf(w.tick(T(10, 10)).events), ['row 1: unknown status 🟣']);
  assert.equal(unreadableOf(w.events()).length, 2);
});

test('#206 a fix the ledger write\'s fresh read shows is forgotten even when the write is skipped, so its return is logged', () => {
  // `stops`: a launch's GitHub read failed and the tick's final event append fails, so its final save never runs, after the fresh read saved the set.
  for (const stops of [false, true]) {
    const w = world({ rows: [row(1, 41, { status: 'hold' }), ...(stops ? [row(2, 42)] : [])] });
    if (stops) w.onLabels = () => ({ code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' });
    const purple = () => { w.body = w.body.replace('| ⏸️ |', '| 🟣 |'); };
    purple();
    w.writeFails = true;
    assert.deepEqual(unreadableOf(w.tick(T(10)).events), ['row 1: unknown status 🟣']);
    w.writeFails = false;
    const fresh = w.reads + 2;
    w.onRead = (n) => { if (n === fresh) w.body = w.body.replace('| 🟣 |', '| ⏸️ |'); }; // the owner fixes the row after the tick's first read
    const log = join(w.dir, 'events.jsonl');
    const kept = readFileSync(log);
    if (stops) { rmSync(log); mkdirSync(log); }
    if (stops) assert.throws(() => w.tick(T(10, 5)), /EISDIR/);
    else assert.deepEqual(unreadableOf(w.tick(T(10, 5)).events), []);
    assert.deepEqual([w.reads, w.edits.length, w.loop().unreadableRows], [fresh, 0, []]); // the write was skipped
    if (stops) { rmSync(log, { recursive: true }); writeFileSync(log, kept); }
    w.onRead = null;
    purple();
    assert.deepEqual(unreadableOf(w.tick(T(10, 10)).events), ['row 1: unknown status 🟣']);
    assert.equal(unreadableOf(w.events()).length, 2);
  }
});

test('#206 a fresh read whose task table header is refused leaves the reported set as it was', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold' })] });
  w.body = w.body.replace('| ⏸️ |', '| 🟣 |');
  w.writeFails = true;
  w.tick(T(10));
  w.writeFails = false;
  const fresh = w.reads + 2;
  w.onRead = (n) => { if (n === fresh) w.body = w.body.replace('| # | Task |', '| No | Task |'); }; // the owner renames "#" after the first read
  w.tick(T(10, 5));
  assert.deepEqual([w.reads, w.edits.length, w.loop().unreadableRows], [fresh, 0, ['row 1: unknown status 🟣']]);
  w.onRead = null;
  w.body = w.body.replace('| No | Task |', '| # | Task |');
  assert.deepEqual(unreadableOf(w.tick(T(10, 10)).events), []);
});

test('#206 a fresh read whose ambiguous legacy Log hides the task table leaves the reported set as it was', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold' })] });
  w.body = w.body.replace('| ⏸️ |', '| 🟣 |');
  w.writeFails = true;
  w.tick(T(10));
  w.writeFails = false;
  const fresh = w.reads + 2;
  const opener = '<details><summary>Log</summary>\n\n';
  w.onRead = (n) => { if (n === fresh) w.body = w.body.replace('| # | Task |', `${opener}| # | Task |`); }; // the owner moves a Log opener above the table
  w.tick(T(10, 5));
  assert.deepEqual([w.reads, w.edits.length, w.loop().unreadableRows], [fresh, 0, ['row 1: unknown status 🟣']]);
  w.onRead = null;
  w.body = w.body.replace(opener, '');
  assert.deepEqual(unreadableOf(w.tick(T(10, 10)).events), []);
});

test('#206 the fresh read reads the rows as the next tick will, so a v=2 region without its legend keeps the reported set', () => {
  const w = v2world([row2(1, REPO, 41, { status: 'hold' })]);
  w.body = w.body.replace('| ⏸️ |', '| 🟣 |').replace(/^Repositories:.*\n/m, ''); // rows are read with the last written legend
  w.writeFails = true;
  assert.deepEqual(unreadableOf(w.tick(T(10)).events), ['row 1: unknown status 🟣']);
  assert.deepEqual([unreadableOf(w.tick(T(10, 5)).events), w.loop().unreadableRows], [[], ['row 1: unknown status 🟣']]);
});

test('#206 a fix the loop wrote to GitHub is saved before any other write to the batch\'s state, so its return is logged after a later failure', () => {
  // ledger.last.md: the first batch-state write after the GitHub write fails. events.jsonl: the `ledger-write` event fails, so
  // the tick's final loop.json save never runs.
  for (const fails of ['ledger.last.md', 'events.jsonl']) {
    const w = world({ rows: [row(1, 41, { status: 'hold' })] });
    const purple = () => { w.body = w.body.replace('| ⏸️ |', '| 🟣 |'); };
    purple();
    w.writeFails = true;
    assert.deepEqual(unreadableOf(w.tick(T(10)).events), ['row 1: unknown status 🟣']);
    w.writeFails = false;
    const path = join(w.dir, fails);
    const kept = readFileSync(path);
    const gh = w.gh;
    w.gh = (args) => { const r = gh(args); if (args[2] === 'PATCH') { rmSync(path); mkdirSync(path); } return r; };
    assert.throws(() => w.tick(T(10, 5)), /EISDIR/);
    assert.deepEqual([w.edits.length, w.status()[41], w.loop().unreadableRows], [1, 'hold', []]); // the repair reached GitHub
    w.gh = gh;
    rmSync(path, { recursive: true });
    writeFileSync(path, kept);
    purple();
    assert.deepEqual(unreadableOf(w.tick(T(10, 10)).events), ['row 1: unknown status 🟣'], fails);
  }
});

test('#206 saving the reported set saves no other field of the tick early, so a retried tick still publishes its capacity line', () => {
  const w = unreadableWorld([row(3, 42)]);
  w.auth[w.accts[0].dir] = ok({ loggedIn: false }); // no account is free, so the tick sets atCap
  writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ githubFailures: 1 })); // the last saved state, from a failed tick
  const seen = join(w.dir, 'ledger.seen.md');
  mkdirSync(seen); // the ledger write's first local step fails after step 8 saved the set
  assert.throws(() => w.tick(T(10)), /EISDIR/);
  assert.deepEqual(w.loop(), { githubFailures: 1, unreadableRows: UNREADABLE });
  rmSync(seen, { recursive: true });
  assert.deepEqual(unreadableOf(w.tick(T(10, 5)).events), []);
  assert.ok(w.ledger().log.some((e) => e.event === 'no account is free: launches wait'));
});

test('#206 a loop.json that exists but cannot be read or holds no object is not replaced by the reported set, so its other fields survive a stopped tick', () => {
  const NO_OBJECT = ['true', '2', '"two"', '[2]', 'null']; // valid JSON, but no state object to merge the set into
  for (const variant of ['invalid', ...NO_OBJECT, ...(process.getuid?.() === 0 ? [] : ['unreadable'])]) { // root reads a mode-000 file
    const w = unreadableWorld();
    const path = join(w.dir, 'loop.json');
    const saved = JSON.stringify({ githubFailures: 2, atCap: true });
    writeFileSync(path, saved);
    const broken = { invalid: saved.slice(0, -1), unreadable: saved }[variant] ?? variant;
    w.onRead = (n) => {
      if (n === 1) { writeFileSync(path, broken); if (variant === 'unreadable') chmodSync(path, 0o000); } // after the tick loaded it
      if (n === 2) throw new Error('killed'); // the ledger write's fresh read, after step 8 wrote the events
    };
    assert.throws(() => w.tick(T(10)), /killed/);
    if (variant === 'unreadable') chmodSync(path, 0o644);
    assert.deepEqual([unreadableOf(w.events()), readFileSync(path, 'utf8')], [UNREADABLE, broken], variant);
    if (variant !== 'unreadable') { // still no state: the next tick starts from no set, and its final save writes the set
      w.onRead = null;
      assert.deepEqual(unreadableOf(w.tick(T(10, 5)).events), UNREADABLE);
      assert.deepEqual([unreadableOf(w.tick(T(10, 10)).events), w.loop().unreadableRows], [[], UNREADABLE]);
      continue;
    }
    Object.assign(w, { onRead: null, ghDown: true }); // readable again: the next GitHub failure is the third in a row
    assert.match(w.tick(T(10, 5)).events.at(-1).detail, /\(3 in a row\)$/);
    assert.deepEqual(w.pending().map((e) => e.type), ['github-unavailable']);
  }
});

// `fs.readFileSync` is patched to change loop.json after the tick loaded it, just before the row save reads it: the save
// takes its fallback from that read, so a file that cannot be read stays as it is and a missing one gets the set.
test('#206 the reported set\'s save picks its fallback from its own read of loop.json, so a file that changed just before is neither replaced nor left without the set', (t) => {
  const real = fs.readFileSync;
  let before = null; // [path, change]: `change` runs once, just before the next read of `path`
  const reads = t.mock.method(fs, 'readFileSync', (path, ...rest) => {
    if (before?.[0] === path) { const [, change] = before; before = null; change(); }
    return real(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
  const saved = JSON.stringify({ githubFailures: 2, atCap: true });
  for (const variant of ['removed', 'invalid', ...(process.getuid?.() === 0 ? [] : ['unreadable'])]) { // root reads a mode-000 file
    const w = unreadableWorld();
    const path = join(w.dir, 'loop.json');
    if (variant === 'removed') writeFileSync(path, saved); // the tick loads it; it is gone when the save reads it
    const appeared = variant === 'invalid' ? saved.slice(0, -1) : saved; // missing when the tick loaded it, there when the save reads it
    const change = variant === 'removed' ? () => rmSync(path) : () => { writeFileSync(path, appeared); if (variant === 'unreadable') chmodSync(path, 0o000); };
    w.onRead = (n) => {
      if (n === 1) before = [path, change]; // the tick has loaded loop.json: its next read is the save after step 8 wrote the events
      if (n === 2) throw new Error('killed'); // the ledger write's fresh read
    };
    assert.throws(() => w.tick(T(10)), /killed/);
    assert.equal(before, null, `${variant}: the save read loop.json`);
    if (variant === 'unreadable') chmodSync(path, 0o644);
    assert.deepEqual(unreadableOf(w.events()), UNREADABLE, variant);
    if (variant !== 'removed') { assert.equal(readFileSync(path, 'utf8'), appeared, variant); continue; }
    assert.deepEqual(existsSync(path) && w.loop(), { unreadableRows: UNREADABLE }); // a missing file starts empty and gets the set
    w.onRead = null;
    assert.deepEqual(unreadableOf(w.tick(T(10, 5)).events), []);
  }
});

test('#206 a tick with no unreadable row that stops after its events were written has not touched loop.json', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold' })] });
  w.onRead = (n) => { if (n === 2) throw new Error('killed'); }; // the ledger write's fresh read
  assert.throws(() => w.tick(T(10)), /killed/);
  assert.equal(existsSync(join(w.dir, 'loop.json')), false);
});

test('a failed ledger write does not raise the same judgment twice', () => {
  const w = world({ rows: [row(1, 41, { status: 'refining', session: 'er-i41r' })] });
  w.issues[41] = { refined: true, verdict: 'not-ready' };
  w.agent('er-i41r', { stage: 'refine', issue: 41 });
  w.writeFails = true;
  assert.equal(w.tick(T(10)).wrote, false);
  w.writeFails = false;
  assert.equal(w.tick(T(10, 5)).wrote, true);
  assert.deepEqual(w.pending().map((e) => e.type), ['refine-not-ready']);
  assert.deepEqual(w.ledger().rows.map((r) => [r.status, r.next]), [['blocked', 'refine: not ready']]);
});

test('a complete batch whose final roll call fails to write is not complete until it is written', () => {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'removed' })] });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true, merged: true } };
  w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50 });
  w.writeFails = true;
  let r = w.tick(T(10));
  assert.deepEqual([r.complete, r.wrote], [false, false]);
  assert.deepEqual([w.pending(), existsSync(join(w.dir, 'summary.json'))], [[], false]); // nothing says complete yet
  w.writeFails = false;
  r = w.tick(T(10, 5));
  assert.deepEqual([r.complete, r.wrote], [true, true]);
  assert.equal(w.ledger().header.loop, 'stopped');
  assert.match(w.ledger().log.at(-1).event, /^batch complete: 1 PRs merged/);
  assert.equal(w.ledger().log.filter((l) => l.event.startsWith('batch complete')).length, 1);
  assert.deepEqual(w.pending().map((e) => e.type), ['batch-complete']); // raised once
  assert.ok(existsSync(join(w.dir, 'summary.json')));
});

test('a final roll call skipped for an owner edit made during the tick completes only once it is written', () => {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'removed' })] });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true, merged: true } };
  w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50 });
  w.onRead = (n) => { if (n === 2) w.edit((l) => { l.rows[1].deps = [41]; }); };
  let r = w.tick(T(10));
  assert.deepEqual([r.complete, r.wrote, w.pending(), existsSync(join(w.dir, 'summary.json'))], [false, false, [], false]);
  r = w.tick(T(10, 5));
  assert.deepEqual([r.complete, r.wrote], [true, true]);
  assert.deepEqual([w.ledger().rows[1].deps, w.pending().map((e) => e.type)], [[41], ['batch-complete']]);
});

test('the last merge session still in its closeout keeps the batch open until it is stopped and measured (I8)', () => {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' })] });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true, merged: true } };
  w.agent('er-pr50m', { state: 'working', stage: 'merge', issue: 41, pr: 50 });
  let r = w.tick(T(10));
  assert.deepEqual([r.complete, w.status()[41], w.ledger().header.loop, existsSync(join(w.dir, 'summary.json'))], [false, 'merged', 'running', false]);
  w.set('er-pr50m', 'done');
  r = w.tick(T(10, 5));
  assert.deepEqual([r.complete, r.stopped], [true, ['er-pr50m']]);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map((m) => `${m.name} ${m.outcome}`), ['er-pr50m fact reached']);
  assert.deepEqual(w.pending().map((e) => e.type), ['batch-complete']);
});

test('the batch stays open while its last session is unknown or its stop failed, until it is stopped and measured (I8)', () => {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'removed', session: 'er-i43a' })] });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true, merged: true } };
  w.agent('er-pr50m', { state: 'working', stage: 'merge', issue: 41, pr: 50 });
  // Only another machine listed er-i43a at takeover: no account here can show it or its metrics, so it does not hold the batch.
  w.records.push({ name: 'er-i43a', stage: 'implement', issue: 43, pr: null, attempt: 1, account: null, id: null, sessionId: null,
    startedAt: new Date(T(9)).toISOString(), endedAt: null, state: 'unknown' });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  const summary = join(w.dir, 'summary.json');
  assert.equal(w.tick(T(10)).complete, false);
  w.unreadable.add(w.accts[0].dir);
  let r = w.tick(T(10, 5));
  assert.deepEqual([r.complete, w.sessions()[0].state, existsSync(summary)], [false, 'unknown', false]);
  w.unreadable.clear();
  w.set('er-pr50m', 'done');
  w.stopFails = true;
  r = w.tick(T(10, 10));
  assert.deepEqual([r.complete, r.stopped, w.sessions()[0].state, existsSync(summary)], [false, [], 'done', false]);
  w.stopFails = false;
  r = w.tick(T(10, 15));
  assert.deepEqual([r.complete, r.stopped], [true, ['er-pr50m']]);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map((m) => `${m.name} ${m.outcome}`), ['er-pr50m fact reached']);
  assert.deepEqual(w.pending().map((e) => e.type), ['batch-complete']);
});

test('the loop stops idle sessions of merged and removed rows, never a working one (I8)', () => {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'removed', session: 'er-i43a' }),
    row(3, 44, { status: 'removed', session: 'er-i44r' }), row(4, 45)] });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true, merged: true } };
  w.agent('er-pr50m', { state: 'working', stage: 'merge', issue: 41, pr: 50 }); // still in its closeout when the merge is seen
  w.agent('er-i43a', { stage: 'implement', issue: 43 });
  w.agent('er-i44r', { state: 'working', stage: 'refine', issue: 44 });
  assert.deepEqual(w.tick(T(10)).stopped, ['er-i43a']);
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 5)).stopped, ['er-pr50m']);
  assert.equal(w.sessions().find((x) => x.name === 'er-i44r').state, 'working');
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map((m) => `${m.name} ${m.outcome}`), ['er-i43a removed', 'er-pr50m fact reached']);
});

test('a session launched under 120 s ago and not yet listed stays working', () => {
  const w = world({ rows: [row(1, 41)] });
  w.hideLaunches = true; // `claude agents` has not registered the new session yet
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  const r = w.tick(T(10, 1));
  assert.deepEqual([r.launched, r.stopped], [[], []]);
  assert.equal(w.sessions()[0].state, 'working');
  w.tick(T(10, 2)); // two minutes and still not listed: gone
  assert.equal(w.sessions()[0].state, 'stopped');
});

test('a session recorded before its launch and found by name gets its id, so the 15 s check does not tick early', async () => {
  const w = world({ rows: [row(1, 41, { status: 'refining', session: 'er-i41r' })] });
  const id = w.agent('er-i41r', { state: 'working', stage: 'refine', issue: 41 });
  w.records[0].id = null; // the loop stopped after the launch, before it recorded the id
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  const { ticks } = await w.run({ clock: (n) => T(10, 5) + n * 15_000, stopAt: (n) => n === 4 });
  assert.equal(ticks.length, 1);
  assert.equal(w.sessions()[0].id, id);
});

test('the 15 s check does not count a session still registering as left working', async () => {
  const w = world({ rows: [row(1, 41)] });
  w.hideLaunches = true;
  const { waits, ticks } = await w.run({ clock: (n) => T(10) + n * 15_000, stopAt: (n) => n === 8 });
  assert.deepEqual(ticks.map((t) => t.launched), [['er-i41r']]);
  assert.equal(waits.length, 8); // woken once the launch is 120 s old and still not listed
});

test('reconcile for takeover adopts listed sessions and keeps unlisted ones unknown', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
  rmSync(join(w.dir, 'ledger.last.md')); // another machine: nothing local
  w.issues[41] = { refined: true };
  w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  w.agent('er-pr51', { state: 'done', record: false });
  const r = reconcile(w.ctx(T(11)));
  assert.deepEqual([r.adopted, r.unknown], [['er-pr51'], ['er-i41a']]);
  assert.deepEqual([r.stopped, r.launched], [['er-pr51'], ['er-pr51m']]); // an approval with no merge gets a merge
  assert.deepEqual(w.status(), { 41: 'implementing', 43: 'merging' }); // nothing relaunched over the unknown session
  assert.deepEqual(w.pending().map((e) => [e.type, e.session]), [['session-unknown', 'er-i41a']]);
});

test('a session of another checkout under the same name is never adopted, bound or stopped by this batch (C29)', () => {
  const w = world({ rows: [row(1, 41), row(2, 43, { status: 'refining', session: 'er-i43r' })] });
  // Another repository sharing the account and the abbreviation runs er-i41r (working) and er-i43r (idle).
  w.agent('er-i41r', { state: 'working', record: false, cwd: '/other' });
  w.agent('er-i43r', { state: 'done', record: false, cwd: '/other' });
  // This batch recorded its own er-i43r before launching it, then stopped before the launch returned.
  w.records.push({ name: 'er-i43r', stage: 'refine', issue: 43, pr: null, attempt: 1, account: 'A1', id: null, sessionId: null,
    startedAt: new Date(T(9)).toISOString(), endedAt: null, state: 'working' });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.issues[43] = { refined: true }; // this batch's refine fact, which would stop a bound idle session
  const r = w.tick(T(10));
  assert.deepEqual([r.launched, r.stopped], [['er-i41r2', 'er-i43a'], []]); // its own refine fact moves #43 on
  assert.deepEqual(w.claudeCalls.filter((c) => c.args[0] === 'stop'), []);
  assert.deepEqual(w.sessions().map((x) => [x.name, x.id, x.state]).slice(0, 1), [['er-i43r', null, 'stopped']]);
  assert.deepEqual(w.events().filter((e) => e.type === 'adopt'), []);
});

test('reconcile adopts a session the ledger names only from this batch\'s checkout (C29)', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })] });
  rmSync(join(w.dir, 'ledger.last.md'));
  w.issues[41] = { refined: true };
  w.agent('er-i41a', { state: 'working', record: false, cwd: '/other' });
  const r = reconcile(w.ctx(T(11)));
  assert.deepEqual([r.adopted, r.unknown, r.launched], [[], ['er-i41a'], []]);
  assert.deepEqual(w.sessions().map((x) => [x.name, x.account, x.state]), [['er-i41a', null, 'unknown']]);
});

test('reconcile keeps a session of an unreadable account matchable until the account answers', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })], accounts: ['A1', 'A2'] });
  rmSync(join(w.dir, 'ledger.last.md'));
  w.issues[41] = { refined: true };
  w.agent('er-i41a', { alias: 'A2', state: 'working', record: false });
  w.unreadable.add(w.accts[1].dir);
  assert.deepEqual(reconcile(w.ctx(T(11))).unknown, ['er-i41a']);
  w.unreadable.clear();
  const r = w.tick(T(11, 5));
  assert.deepEqual([r.launched, r.stopped], [[], []]);
  assert.deepEqual(w.sessions().map((s) => [s.name, s.account, s.state]), [['er-i41a', 'A2', 'working']]); // adopted once A2 answers
  w.issues[41].pr = { number: 50 };
  w.set('er-i41a', 'done');
  assert.deepEqual(w.tick(T(11, 10)).stopped, ['er-i41a']); // and seen as finished
});

test('run ticks, wakes early when a session leaves working, and ends the complete batch', async () => {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'removed' })] });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true } };
  w.agent('er-pr50m', { state: 'working', stage: 'merge', issue: 41, pr: 50 });
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); w.issues[41].pr.merged = true; w.set('er-pr50m', 'done'); };
  const ctx = { dir: w.dir, gh: w.gh, claude: w.claude, host: 'test-host', pid: process.pid, clock: () => T(10, sleeps.length), sleep };
  assert.deepEqual(await run(ctx), { complete: true });
  assert.deepEqual(sleeps, [15_000]); // the first 15 s check saw er-pr50m leave working
  assert.deepEqual(w.status(), { 41: 'merged', 43: 'removed' });
  assert.equal(w.ledger().header.loop, 'stopped');
  assert.match(w.ledger().log.at(-1).event, /^batch complete: 1 PRs merged/);
  assert.equal(JSON.parse(readFileSync(join(w.dir, 'summary.json'), 'utf8')).measures.mergedPrs, 1);
  assert.deepEqual(w.pending().map((e) => e.type), ['batch-complete']);
  assert.equal(existsSync(join(w.dir, 'lease.json')), false); // released
  assert.equal(existsSync(w.lock), false);
});

test('run refuses while the lease holder is alive', async () => {
  const w = world({ rows: [row(1, 41)] });
  takeLease(w.dir, { pid: process.pid, host: 'test-host' });
  const r = await run({ dir: w.dir, gh: w.gh, claude: w.claude, host: 'test-host', pid: 1, clock: () => T(10), sleep: async () => {} });
  assert.equal(r.held.pid, process.pid);
  assert.equal(w.reads, 0);
});

// ---- #58: named slots and the cost alert ----

// Settings changed as `config` changes them; `forget` drops both, as in a settings.json written before they existed.
function configure(w, args) {
  const path = join(w.dir, 'settings.json');
  const { values } = resolveSettings(args, {});
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...Object.fromEntries(Object.keys(args).map((k) => [k, values[k]])) }));
}
function forget(w) {
  const path = join(w.dir, 'settings.json');
  const { slots, cost_alert: costAlert, ...rest } = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual([slots, costAlert], ['none', 'off']);
  writeFileSync(path, JSON.stringify(rest));
}
// A listed session recorded as holding `e2e`, as a launch that needed it records it.
function holder(w, name, opts) {
  const id = w.agent(name, { state: 'working', ...opts });
  w.records.at(-1).slots = ['e2e'];
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  return id;
}
const slotsOf = (w, name) => w.sessions().find((s) => s.name === name).slots;
const rowOf = (w, issue) => { const r = w.ledger().rows.find((x) => x.issue === issue); return [r.status, r.next, r.session]; };
const A_HOLDS = (over = {}) => row(1, 41, { status: 'implementing', session: 'er-i41a', ...over });

test('a stage whose slot is full waits as at the cap, and a later row that needs no slot launches (#58 AC-1 a, b)', () => {
  const setup = (w) => {
    w.issues[41] = { refined: true, labels: ['slot:e2e'] };
    w.issues[43] = { labels: ['slot:e2e'] };
    holder(w, 'er-i41a', { stage: 'implement', issue: 41 });
  };
  const w = world({ rows: [A_HOLDS(), row(2, 43), row(3, 44)] });
  configure(w, { slots: 'e2e=1' });
  setup(w);
  assert.deepEqual(w.tick(T(10)).launched, ['er-i44r']);
  assert.deepEqual(w.status(), { 41: 'implementing', 43: 'queued', 44: 'refining' });
  const atCap = world({ rows: [A_HOLDS(), row(2, 43)], cap: 1 }); // the same row held back by a full cap instead
  setup(atCap);
  assert.deepEqual(atCap.tick(T(10)).launched, []);
  assert.deepEqual(rowOf(w, 43), rowOf(atCap, 43));
});

test('the waiting row launches and holds the slot once its holder leaves the four states; an adopted session holds it too (#58 AC-1 c)', () => {
  const w = world({ rows: [row(1, 43), A_HOLDS({ n: 2 })] });
  configure(w, { slots: 'e2e=1' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'] };
  w.issues[43] = { labels: ['slot:e2e'] };
  holder(w, 'er-i41a', { stage: 'implement', issue: 41 });
  assert.deepEqual(w.tick(T(10)).launched, []);
  w.set('er-i41a', 'done');
  assert.ok(w.tick(T(10, 5)).launched.includes('er-i43r'));
  assert.deepEqual(slotsOf(w, 'er-i43r'), ['e2e']);

  const a = world({ rows: [row(1, 41), row(2, 43)] });
  configure(a, { slots: 'e2e=1' });
  a.issues[41] = { refined: true, labels: ['slot:e2e'] };
  a.issues[43] = { labels: ['slot:e2e'] };
  a.agent('er-i41a', { state: 'working', record: false }); // launched before a restart lost the record
  assert.deepEqual(a.tick(T(10)).launched, []);
  assert.deepEqual(a.sessions().map((s) => [s.name, s.slots]), [['er-i41a', ['e2e']]]);
  assert.deepEqual(a.status(), { 41: 'implementing', 43: 'queued' });
});

test('a slot with room still waits for a full cap (#58 AC-1 d)', () => {
  const w = world({ rows: [A_HOLDS(), row(2, 44, { status: 'implementing', session: 'er-i44a' }), row(3, 43)], cap: 2 });
  configure(w, { slots: 'e2e=2' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'] };
  w.issues[44] = { refined: true };
  w.issues[43] = { labels: ['slot:e2e'] };
  holder(w, 'er-i41a', { stage: 'implement', issue: 41 });
  w.agent('er-i44a', { state: 'working', stage: 'implement', issue: 44 });
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.equal(w.status()[43], 'queued');
  configure(w, { cap: '3' }); // e2e had room: the cap alone held it back
  assert.deepEqual(w.tick(T(10, 5)).launched, ['er-i43r']);
  assert.deepEqual(slotsOf(w, 'er-i43r'), ['e2e']);
});

test('a stage outside the slot\'s stage list needs no slot (#58 AC-1 e)', () => {
  const w = world({ rows: [A_HOLDS(), row(2, 43)] });
  configure(w, { slots: 'e2e=1:implement' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'] };
  w.issues[43] = { labels: ['slot:e2e'] };
  holder(w, 'er-i41a', { stage: 'implement', issue: 41 });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i43r']);
  assert.equal(slotsOf(w, 'er-i43r'), undefined);
});

test('a row\'s own limited session frees its slot for the replacement, which holds it (#58 AC-1 f)', () => {
  const w = world({ rows: [row(1, 43), A_HOLDS({ n: 2 })], accounts: ['A1', 'A2'] });
  configure(w, { slots: 'e2e=1' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'] };
  w.issues[43] = { labels: ['slot:e2e'] };
  const id = holder(w, 'er-i41a', { alias: 'A1', state: 'blocked', stage: 'implement', issue: 41 });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)\n";
  const r = w.tick(T(12)); // #43 comes first, but the slot is #41's: only its replacement takes it
  assert.deepEqual([r.stopped, r.launched], [['er-i41a'], ['er-i41a2']]);
  assert.deepEqual(w.sessions().map((s) => [s.name, s.state, s.slots]), [['er-i41a', 'stopped', ['e2e']], ['er-i41a2', 'working', ['e2e']]]);
  assert.deepEqual(w.status(), { 43: 'queued', 41: 'implementing' });
});

test('a label naming a slot that is not configured needs no slot; the cap alone applies (#58 AC-1 g)', () => {
  const w = world({ rows: [A_HOLDS(), row(2, 43), row(3, 44)], cap: 2 });
  configure(w, { slots: 'e2e=1' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'] };
  w.issues[43] = { labels: ['slot:gpu'] };
  w.issues[44] = { labels: ['slot:gpu'] };
  holder(w, 'er-i41a', { stage: 'implement', issue: 41 });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i43r']); // #44 waits for the cap only
  assert.equal(slotsOf(w, 'er-i43r'), undefined);
  assert.equal(w.status()[44], 'queued');
});

test('a session keeps its slot after its label is removed, until it leaves the four states (#58 AC-1 h)', () => {
  const w = world({ rows: [A_HOLDS(), row(2, 43)] });
  configure(w, { slots: 'e2e=1' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'] };
  w.issues[43] = { labels: ['Slot:E2E'] }; // compared without regard to case
  holder(w, 'er-i41a', { stage: 'implement', issue: 41 });
  w.issues[41].labels = ['enhancement'];
  for (const m of [0, 5]) assert.deepEqual(w.tick(T(10, m)).launched, []);
  w.set('er-i41a', 'blocked');
  assert.deepEqual(w.tick(T(10, 10)).launched, []);
  w.set('er-i41a', 'done');
  assert.ok(w.tick(T(10, 15)).launched.includes('er-i43r'));
  assert.deepEqual(slotsOf(w, 'er-i43r'), ['e2e']);
});

// metrics.jsonl lines as step 6 appends them; only `task` and `costUsd` count for the alert.
const writeCosts = (w, costs) => writeFileSync(join(w.dir, 'metrics.jsonl'),
  costs.map(([task, costUsd]) => `${JSON.stringify({ name: `s${task}`, stage: 'refine', task, costUsd })}\n`).join(''), { flag: 'a' });
const FOUR = () => [row(1, 41), row(2, 43), row(3, 44), row(4, 45)];
const alerts = (w) => w.events().filter((e) => e.type === 'cost-alert');

test('cost alert: one judgment for the row above 3× the median, never a second; the row goes on as without it (#58 AC-2 a, c, e)', () => {
  const COSTS = [[41, 10], [43, 10], [44, 10], [45, 20], [45, 11]];
  const w = world({ rows: FOUR() });
  configure(w, { cost_alert: '3' });
  writeCosts(w, COSTS);
  const plain = world({ rows: FOUR() });
  writeCosts(plain, COSTS);
  const r = w.tick(T(10));
  const detail = '#45: recorded cost $31.00 is above 3× the batch median $10.00';
  assert.deepEqual(w.pending().filter((e) => e.type === 'cost-alert').map((e) => [e.task, e.detail]), [[45, detail]]);
  assert.deepEqual(alerts(w).map((e) => [e.task, e.detail]), [[45, detail]]);
  // AC-2 (e): the same launches, statuses and Next as without the alert.
  assert.deepEqual(r.launched, plain.tick(T(10)).launched);
  assert.ok(r.launched.includes('er-i45r'));
  for (const issue of [41, 43, 44, 45]) assert.deepEqual(rowOf(w, issue), rowOf(plain, issue));
  assert.deepEqual(alerts(plain), []);
  // AC-2 (c): later ticks, with the cost unchanged and then higher, raise no second one.
  w.tick(T(10, 5));
  writeCosts(w, [[45, 50]]);
  w.tick(T(10, 10));
  assert.deepEqual(alerts(w).map((e) => e.task), [45]);
});

test('with the default slots, rows labelled slot:e2e launch as without the label (#58 AC-3 c)', () => {
  for (const old of [false, true]) { // the defaults, and a settings.json written before the setting existed
    const rows = [A_HOLDS(), row(2, 43), row(3, 44)];
    const labelled = world({ rows });
    const plain = world({ rows });
    if (old) forget(labelled);
    labelled.issues[41] = { refined: true, labels: ['slot:e2e'] };
    for (const issue of [43, 44]) labelled.issues[issue] = { labels: ['slot:e2e'] };
    plain.issues[41] = { refined: true };
    holder(labelled, 'er-i41a', { stage: 'implement', issue: 41 });
    plain.agent('er-i41a', { state: 'working', stage: 'implement', issue: 41 });
    const r = labelled.tick(T(10));
    assert.deepEqual(r.launched, ['er-i43r', 'er-i44r']);
    assert.deepEqual(r.launched, plain.tick(T(10)).launched);
    assert.deepEqual(labelled.status(), plain.status());
  }
});

test('with the default cost_alert, a row far above the median raises no cost alert (#58 AC-3 c)', () => {
  for (const old of [false, true]) {
    const w = world({ rows: FOUR() });
    if (old) forget(w);
    writeCosts(w, [[41, 10], [43, 10], [44, 10], [45, 1000]]);
    w.tick(T(10));
    w.tick(T(10, 5));
    assert.deepEqual(alerts(w), []);
  }
});

test('a stage that needs two slots waits while either is full (#58 AC-1 a)', () => {
  const w = world({ rows: [row(1, 43), A_HOLDS({ n: 2 })] });
  configure(w, { slots: 'heavy=2,e2e=1' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'] };
  w.issues[43] = { labels: ['slot:heavy', 'slot:e2e'] };
  holder(w, 'er-i41a', { stage: 'implement', issue: 41 }); // e2e is full, heavy has room
  assert.deepEqual(w.tick(T(10)).launched, []);
  w.set('er-i41a', 'done');
  assert.ok(w.tick(T(10, 5)).launched.includes('er-i43r'));
  assert.deepEqual(slotsOf(w, 'er-i43r'), ['heavy', 'e2e']);
});

test('a merge that waits for a full slot leaves the merge lock to a later row that needs none (#58 AC-1 b)', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' }),
    row(3, 44, { status: 'implementing', session: 'er-i44a' })] });
  configure(w, { slots: 'e2e=1' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'], pr: { number: 50, approved: true } };
  w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  w.issues[44] = { refined: true, labels: ['slot:e2e'] };
  w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50 });
  w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  holder(w, 'er-i44a', { stage: 'implement', issue: 44 });
  assert.deepEqual(w.tick(T(10)).launched, ['er-pr51m']);
  assert.deepEqual(w.ledger().rows.map((r) => [r.status, r.next]), [['reviewing', ''], ['merging', ''], ['implementing', '']]);
  assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).issue, 43);
});

test('takeover: a session reconcile adopts holds the slots its stage needs from the first tick (#58 AC-1 c)', () => {
  const w = world({ rows: [A_HOLDS(), row(2, 43), row(3, 44)] });
  rmSync(join(w.dir, 'ledger.last.md')); // another machine: nothing local
  configure(w, { slots: 'e2e=1,gpu=1:refine' });
  w.issues[41] = { refined: true, labels: ['slot:e2e', 'slot:gpu'] }; // its implement stage needs e2e, not gpu
  w.issues[43] = { labels: ['slot:e2e'] };
  w.agent('er-i41a', { state: 'working', record: false });
  const r = reconcile(w.ctx(T(11)));
  assert.deepEqual([r.adopted, r.launched], [['er-i41a'], ['er-i44r']]);
  assert.deepEqual(w.sessions().map((s) => [s.name, s.slots]), [['er-i41a', ['e2e']], ['er-i44r', undefined]]);
  assert.equal(w.status()[43], 'queued');
});

test('takeover: an adopted session whose row is no longer active holds every slot while it runs (#58 AC-1 c)', () => {
  const w = world({ rows: [row(1, 41, { status: 'removed', session: 'er-i41a' }), row(2, 43)] });
  configure(w, { slots: 'e2e=1' });
  w.issues[43] = { labels: ['slot:e2e'] };
  w.agent('er-i41a', { state: 'working', stage: 'implement', issue: 41 });
  w.records.at(-1).slots = null; // adopted at takeover; the owner removed the row before a tick read its labels
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.deepEqual([slotsOf(w, 'er-i41a'), w.status()[43]], [null, 'queued']);
});

test('cost alert: a tick cut short after writing its events raises no second alert (#58 AC-2 c)', () => {
  const w = world({ rows: FOUR() });
  configure(w, { cost_alert: '3' });
  w.tick(T(10)); // every row has launch events before it has a cost
  writeCosts(w, [[41, 10], [43, 10], [44, 10], [45, 31]]);
  const reads = w.reads;
  w.onRead = (n) => { if (n === reads + 2) throw new Error('killed'); }; // the ledger write's fresh read, after step 8 wrote the events
  assert.throws(() => w.tick(T(10, 5)), /killed/);
  assert.deepEqual(alerts(w).map((e) => e.task), [45]);
  w.onRead = null;
  w.tick(T(10, 10));
  assert.deepEqual(alerts(w).map((e) => e.task), [45]);
  assert.deepEqual(w.pending().filter((e) => e.type === 'cost-alert').map((e) => e.task), [45]);
});

test('cost alert: an alert whose loop died before its judgment file was written is raised again; a delivered one never is (#58 AC-2 c)', () => {
  const w = world({ rows: FOUR() });
  configure(w, { cost_alert: '3' });
  w.tick(T(10));
  mkdirSync(join(w.dir, 'delivered')); // an earlier judgment of #45 of another type is no record of its alert
  writeFileSync(join(w.dir, 'delivered', '0000000000000-00000000.json'), JSON.stringify({ type: 'session-blocked', task: 45 }));
  writeCosts(w, [[41, 10], [43, 10], [44, 10], [45, 31]]);
  // The loop died between the alert's line in events.jsonl and its file in pending/.
  const log = join(w.dir, 'events.jsonl');
  writeFileSync(log, `${readFileSync(log, 'utf8')}${JSON.stringify({ at: new Date(T(10, 5)).toISOString(), type: 'cost-alert', task: 45, detail: '#45' })}\n`);
  w.tick(T(10, 10));
  w.tick(T(10, 15));
  assert.deepEqual(w.pending().filter((e) => e.type === 'cost-alert').map((e) => e.task), [45]);
  // `wait` hands it over by moving its file to delivered/, which records it from then on.
  const pending = join(w.dir, 'pending');
  for (const n of readdirSync(pending)) { writeFileSync(join(w.dir, 'delivered', n), readFileSync(join(pending, n))); rmSync(join(pending, n)); }
  w.tick(T(10, 20));
  assert.deepEqual([w.pending(), alerts(w).map((e) => e.task)], [[], [45, 45]]);
});

test('a limited merge whose replacement waits for a full slot keeps the merge lock, on disk too, from a later merge of this or another batch (#58 AC-1 b)', async () => {
  const { claimLock } = await import('./loop.mjs');
  for (const onDisk of [false, true]) { // no lock on disk (a takeover whose facts query failed), or the lock its merge session claimed
    const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' }),
      row(3, 44, { status: 'implementing', session: 'er-i44a' })], accounts: ['A1', 'A2'] });
    configure(w, { slots: 'e2e=1' });
    w.issues[41] = { refined: true, labels: ['slot:e2e'], pr: { number: 50, approved: true } };
    w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
    w.issues[44] = { refined: true, labels: ['slot:e2e'] };
    const id = w.agent('er-pr50m', { alias: 'A1', state: 'blocked', stage: 'merge', issue: 41, pr: 50 });
    w.logs[id] = "You've hit your session limit · resets 4pm (UTC)\n";
    w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
    holder(w, 'er-i44a', { stage: 'implement', issue: 44 }); // e2e is full
    if (onDisk) writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41, at: new Date(T(10)).toISOString(), id: 'claimed-at-launch' }));
    assert.deepEqual(w.tick(T(12)).launched, [], `on disk: ${onDisk}`); // #41's limited merge can still resume, so #43 waits for the lock
    assert.deepEqual(w.sessions().filter((s) => s.stage === 'merge').map((s) => [s.name, s.state]), [['er-pr50m', 'limited']]);
    assert.deepEqual(rowOf(w, 43).slice(0, 2), ['reviewing', 'waiting for the merge lock']);
    // The lock is on disk for #41, so another batch of the repository cannot claim it for a merge of its own.
    assert.deepEqual(JSON.parse(readFileSync(w.lock, 'utf8')).issue, 41);
    assert.equal(claimLock(join(dirname(w.dir), 'i99'), 7, T(12)), null);
  }
});

test('a merge that waits for a full slot leaves the merge lock to a later merge while its row\'s blocked or limited review session is stopped (#58 AC-1 b)', () => {
  for (const limit of [false, true]) {
    const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' }),
      row(3, 44, { status: 'implementing', session: 'er-i44a' })], accounts: ['A1', 'A2'] }); // A1 cools after a usage limit
    configure(w, { slots: 'e2e=1' });
    w.issues[41] = { refined: true, labels: ['slot:e2e'], pr: { number: 50, approved: true } };
    w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
    w.issues[44] = { refined: true, labels: ['slot:e2e'] };
    const id = w.agent('er-pr50', { alias: 'A1', state: 'blocked', stage: 'review', issue: 41, pr: 50 });
    if (limit) w.logs[id] = "You've hit your session limit · resets 4pm (UTC)\n";
    w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
    holder(w, 'er-i44a', { stage: 'implement', issue: 44 });
    assert.deepEqual(w.tick(T(10)).launched, ['er-pr51m'], `limited: ${limit}`);
    assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).issue, 43);
  }
});

test('a merge whose earlier merge session was stopped at a usage limit leaves the lock to a later merge while its replacement waits for a full slot (#58 AC-1 b)', () => {
  // Also with a listed session no record knows that cannot merge for #41: one that has ended, or a merge of another PR.
  for (const listed of [null, { name: 'er-pr50m2', state: 'done' }, { name: 'er-pr60m', state: 'working' }]) {
    const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' }),
      row(3, 44, { status: 'implementing', session: 'er-i44a' })] });
    configure(w, { slots: 'e2e=1' });
    w.issues[41] = { refined: true, labels: ['slot:e2e'], pr: { number: 50, approved: true } };
    w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
    w.issues[44] = { refined: true, labels: ['slot:e2e'] };
    w.agent('er-pr50m', { state: 'stopped', stage: 'merge', issue: 41, pr: 50 });
    Object.assign(w.records.at(-1), { limited: true, endedAt: new Date(T(11)).toISOString() }); // stopped for a replacement that never launched: it cannot merge
    w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
    holder(w, 'er-i44a', { stage: 'implement', issue: 44 });
    if (listed) w.agent(listed.name, { state: listed.state, record: false });
    assert.deepEqual(w.tick(T(12)).launched, ['er-pr51m'], JSON.stringify(listed));
    assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).issue, 43);
  }
});

test('a limited merge whose replacement failed to launch gives up its merge lock, on disk too, once that replacement waits for a full slot (#58 AC-1 b)', () => {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' }),
    row(3, 44, { status: 'implementing' })], accounts: ['A1', 'A2'] });
  configure(w, { slots: 'e2e=1' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'], pr: { number: 50, approved: true } };
  w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  w.issues[44] = { refined: true, labels: ['slot:e2e'] };
  const id = w.agent('er-pr50m', { alias: 'A1', state: 'blocked', stage: 'merge', issue: 41, pr: 50 });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)\n";
  w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  // No lock is on disk: step 6 writes it for the limited merge, which is then stopped, and its replacement fails to launch.
  w.onLaunch = (name) => { w.launchFails = name.startsWith('er-pr50m'); };
  assert.deepEqual(w.tick(T(12)).launched, ['er-i44a']); // #44 now holds e2e
  assert.deepEqual([w.sessions().find((s) => s.name === 'er-pr50m').state, JSON.parse(readFileSync(w.lock, 'utf8')).issue], ['stopped', 41]);
  w.onLaunch = null;
  w.launchFails = false;
  assert.deepEqual(w.tick(T(12, 5)).launched, ['er-pr51m']);
  assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).issue, 43);
});

test('a merge launch beside its row\'s working review session that fails to launch leaves no merge lock (#58 AC-1 b)', () => {
  const w = world({ rows: [row(1, 41, { status: 'owner', next: 'waiting for merge authorization', pr: 50, session: 'er-pr50' })] });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true } };
  w.agent('er-pr50', { state: 'working', stage: 'review', issue: 41, pr: 50 }); // the owner released the merge while the review session still runs
  w.launchFails = true;
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.deepEqual([w.launches().length, existsSync(w.lock)], [1, false]);
});

test('a merge session that started although its launch reported an error keeps the merge lock while its slot is full, and is adopted (#58 AC-1 b)', () => {
  for (const limited of [true, false]) { // the replacement of a limited merge, or the row's first merge
    const w = world({ rows: [row(1, 41, limited ? { status: 'merging', pr: 50, session: 'er-pr50m' } : { status: 'reviewing', pr: 50, session: 'er-pr50' }),
      row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' }), row(3, 44, { status: 'implementing' })], accounts: ['A1', 'A2'] });
    configure(w, { slots: 'e2e=1' });
    w.issues[41] = { refined: true, labels: ['slot:e2e'], pr: { number: 50, approved: true } };
    w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
    w.issues[44] = { refined: true, labels: ['slot:e2e'] };
    if (limited) w.logs[w.agent('er-pr50m', { alias: 'A1', state: 'blocked', stage: 'merge', issue: 41, pr: 50 })] = "You've hit your session limit · resets 4pm (UTC)\n";
    w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
    const claude = w.claude;
    w.claude = (cmd, args, opts) => { // #41's merge starts and is listed, but its launch reports an error, so no record knows it
      const name = args[0] === '--bg' ? args[args.indexOf('--name') + 1] : '';
      if (!name.startsWith('er-pr50m')) return claude(cmd, args, opts);
      w.agents[opts.env.CLAUDE_CONFIG_DIR].push({ id: 'c0ffee', sessionId: 'session-c0ffee', name, state: 'working', cwd: '/w', startedAt: '' });
      return { code: 1, stdout: '', stderr: 'launch reported an error' };
    };
    assert.deepEqual(w.tick(T(12)).launched, ['er-i44a'], `limited: ${limited}`); // #44 now holds e2e
    w.claude = claude;
    const merge = limited ? 'er-pr50m2' : 'er-pr50m';
    assert.equal(w.sessions().some((s) => s.name === merge), false);
    for (const at of [T(12, 5), T(12, 10)]) {
      assert.deepEqual(w.tick(at).launched, [], `limited: ${limited}`); // #43 does not merge beside #41's running merge
      assert.deepEqual(rowOf(w, 43).slice(0, 2), ['reviewing', 'waiting for the merge lock']);
    }
    assert.deepEqual(w.sessions().filter((s) => s.name === merge).map((s) => [s.state, s.slots]), [['working', ['e2e']]]); // adopted with its slot
    assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).issue, 41);
  }
});

// ---- #56: ledger v=2, rows from several repositories ----

const LIB = 'example-org/example-lib';
const LEGEND = [{ abbr: 'er', repo: REPO, source: true }, { abbr: 'el', repo: LIB }];
const AUTH2 = AUTH.replace('for every task in this ledger,', `for every task in this ledger in ${REPO} and ${LIB},`);
const AUTH_ER = AUTH.replace('for every task in this ledger,', `for every task in this ledger in ${REPO},`);
const row2 = (n, repo, issue, over = {}) => ({ ...row(n, issue, over), repo });
const lib = (n) => `${LIB}#${n}`; // a `w.issues` key of example-lib's issue
const v2world = (rows, { checkouts, ...opts } = {}) => world({ rows, v2: { repos: LEGEND, checkouts }, authorization: AUTH2, ...opts });
const at2 = (w) => Object.fromEntries(w.ledger().rows.map((r) => [`${r.repo === LIB ? 'el' : 'er'}#${r.issue}`, [r.status, r.next]]));
const nameOf = (c) => c.args[c.args.indexOf('--name') + 1];
const cwdOf = (w) => Object.fromEntries(w.launches().map((c) => [nameOf(c), c.cwd]));
const promptOf = (w, name) => w.launches().find((c) => nameOf(c) === name).args.at(-1);
const lockOf = (w, repo) => (repo === REPO ? w.lock : join(w.root, 'state', ...repo.split('/'), 'merge.lock'));
const lockIn = (w, repo) => (existsSync(lockOf(w, repo)) ? JSON.parse(readFileSync(lockOf(w, repo), 'utf8')) : null);
const setAuthorization = (w, from, to) => {
  const path = join(w.dir, 'settings.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), authorization: to }));
  w.body = w.body.replace(from, to);
};

test('v=2 facts: one request with one repository alias per repository that has an active row; each row gets its own facts (#56 AC1.d)', () => {
  const w = v2world([row2(1, REPO, 7), row2(2, LIB, 7), row2(3, LIB, 9)]);
  w.issues[lib(7)] = { refined: true }; // er#7 is plain: refine; el#7 is refined and ready: implement
  assert.deepEqual(w.tick(T(10)).launched, ['er-i7r', 'el-i7a', 'el-i9r']);
  assert.equal(w.queries.length, 1);
  assert.equal(w.queries[0].match(/: repository\(/g).length, 2);
  const only = v2world([row2(1, REPO, 7), row2(2, LIB, 9, { status: 'merged', pr: 12 })]);
  only.tick(T(10));
  assert.deepEqual([only.queries.length, only.queries[0].match(/: repository\(/g).length], [1, 1]);
  assert.doesNotMatch(only.queries[0], /issue_9:/);
});

test('v=2 facts: an error anywhere in the request makes the tick GitHub-unavailable as in v=1 (#56 AC1.d, D6)', () => {
  const down = (w) => {
    w.graphqlErrors = [{ type: 'NOT_FOUND', path: ['repo_1'], message: 'Could not resolve to a Repository' }];
    const before = w.body;
    const r = w.tick(T(10));
    return [r.githubDown, r.launched, w.body === before, w.events().map((e) => e.type)];
  };
  const v1 = down(world({ rows: [row(1, 7)] }));
  assert.deepEqual(v1.slice(0, 3), [true, [], true]);
  assert.deepEqual(down(v2world([row2(1, REPO, 7), row2(2, LIB, 7)])), v1);
});

test('v=2 launch: each stage session starts in its row\'s checkout and is named with its repository\'s abbreviation (#56 AC1.f)', () => {
  const w = v2world([row2(1, REPO, 7), row2(2, LIB, 7)]);
  w.tick(T(10));
  assert.deepEqual(cwdOf(w), { 'er-i7r': '/w', 'el-i7r': w.checkouts[LIB] });
  assert.equal(JSON.parse(readFileSync(join(w.dir, 'coordinator.json'))).coordinator, 'er-i40c');
  const m = v2world([row2(1, LIB, 7, { status: 'implementing', session: 'el-i7a' })]);
  m.issues[lib(7)] = { refined: true, pr: { number: 12 } };
  m.agent('el-i7a', { stage: 'implement', issue: 7, repo: LIB });
  assert.deepEqual(m.tick(T(10)).launched, ['el-pr12']);
  m.issues[lib(7)].pr.approved = true;
  m.set('el-pr12', 'done');
  assert.deepEqual(m.tick(T(10, 5)).launched, ['el-pr12m']);
  assert.deepEqual(cwdOf(m), { 'el-pr12': m.checkouts[LIB], 'el-pr12m': m.checkouts[LIB] });
});

test('v=2 binding: a session matched by name binds only inside its row\'s repository\'s checkout (#56 AC1.g)', () => {
  for (const inLib of [false, true]) {
    const w = v2world([row2(1, LIB, 7)]);
    w.agent('el-i7r', { state: 'working', record: false, cwd: inLib ? w.checkouts[LIB] : '/w' });
    assert.deepEqual(w.tick(T(10)).launched, inLib ? [] : ['el-i7r2']);
    assert.equal(w.sessions().some((s) => s.name === 'el-i7r'), inLib);
  }
});

test('v=2 takeover: a Session cell that is not its row\'s own name is not adopted, even in the row\'s checkout; the tick binds the row\'s own session (#56 F004, AC1.g)', () => {
  const w = v2world([row2(1, LIB, 7, { status: 'refining', session: 'er-i7r' })]);
  rmSync(join(w.dir, 'ledger.last.md')); // another machine: nothing local
  w.agent('er-i7r', { state: 'done', record: false, cwd: w.checkouts[LIB] }); // another batch's finished session in the lib checkout
  w.agent('el-i7r', { state: 'working', record: false, cwd: w.checkouts[LIB] });
  const r = reconcile(w.ctx(T(11)));
  assert.deepEqual([r.adopted, r.unknown, r.launched, r.stopped], [[], [], [], []]);
  assert.deepEqual(w.sessions().map((x) => [x.name, x.repo, x.state]), [['el-i7r', LIB, 'working']]);
  w.issues[lib(7)] = { refined: true };
  w.set('el-i7r', 'done');
  const next = w.tick(T(11, 5));
  assert.deepEqual([next.stopped, next.launched], [['el-i7r'], ['el-i7a']]);
  assert.equal(w.agents[w.accts[0].dir].find((x) => x.name === 'er-i7r').state, 'done'); // never stopped
});

test('v=2 missing checkout: a row of a repository without one waits with one checkout-missing judgment; the other repository advances (#56 AC1.h)', () => {
  for (const checkout of [null, '/nonexistent/example-lib']) {
    const w = v2world([row2(1, REPO, 7), row2(2, LIB, 7)], { checkouts: { [LIB]: checkout } });
    assert.deepEqual(w.tick(T(10)).launched, ['er-i7r']);
    assert.deepEqual(at2(w)['el#7'], ['queued', '']);
    w.tick(T(10, 5));
    const raised = w.pending().filter((e) => e.type === 'checkout-missing');
    assert.deepEqual(raised.map((e) => e.repo), [LIB]);
    assert.match(raised[0].detail, /^example-org\/example-lib: /);
    assert.doesNotMatch(raised[0].detail, /nonexistent/);
  }
});

test('v=2 dependencies: el#9 waits for er#7, not for el#7; one that is not a row counts as met (#56 AC1.j)', () => {
  const w = v2world([row2(1, REPO, 7), row2(2, LIB, 7, { status: 'merged', pr: 12 }), row2(3, LIB, 9, { deps: [`${REPO}#7`], batch: 2 }), row2(4, LIB, 11, { deps: [lib(99)] })]);
  assert.deepEqual(w.tick(T(10)).launched, ['er-i7r', 'el-i11r']);
  assert.deepEqual(at2(w)['el#9'], ['waiting', '']);
  const done = v2world([row2(1, REPO, 7, { status: 'merged', pr: 12 }), row2(2, LIB, 9, { deps: [`${REPO}#7`], batch: 2 })]);
  assert.deepEqual(done.tick(T(10)).launched, ['el-i9r']);
});

test('v=2 end to end: both refine sessions, then both implement sessions with their own /goal lines; cap 1 counts every repository (#56 AC1.k)', () => {
  const w = v2world([row2(1, REPO, 7), row2(2, LIB, 7)]);
  assert.deepEqual(w.tick(T(10)).launched, ['er-i7r', 'el-i7r']);
  assert.deepEqual(cwdOf(w), { 'er-i7r': '/w', 'el-i7r': w.checkouts[LIB] });
  w.issues[7] = { refined: true };
  w.issues[lib(7)] = { refined: true, goal: 'Build' };
  w.set('er-i7r', 'done');
  w.set('el-i7r', 'done');
  assert.deepEqual(w.tick(T(10, 5)).launched, ['er-i7a', 'el-i7a']);
  assert.match(promptOf(w, 'er-i7a'), /^\/goal Execute from https:\/\/github\.com\/example-org\/example-repo\/issues\/7#issuecomment-1\./);
  assert.match(promptOf(w, 'el-i7a'), /^\/goal Build from https:\/\/github\.com\/example-org\/example-lib\/issues\/7#issuecomment-1\./);
  assert.deepEqual(cwdOf(w)['el-i7a'], w.checkouts[LIB]);
  const one = v2world([row2(1, REPO, 7), row2(2, LIB, 7)], { cap: 1 });
  assert.deepEqual(one.tick(T(10)).launched, ['er-i7r']);
  assert.deepEqual(at2(one)['el#7'], ['queued', '']);
});

test('v=2 authorization: a line naming both repositories launches a row of each, Markdown emphasis or a list without spaces, of names or links, included (#56 AC1.l, F006, F007)', () => {
  const naming = (names) => AUTH.replace('for every task in this ledger,', `for every task in this ledger in ${names},`);
  const emphasis = (mark) => naming(`${REPO} and ${mark}${LIB}${mark}`);
  for (const authorization of [AUTH2, emphasis('_'), emphasis('__'), emphasis('**'), emphasis('`'), naming(`${REPO},${LIB}`), naming(`${REPO};${LIB}`),
    naming(`[${REPO}](https://github.com/${REPO}),[${LIB}](https://github.com/${LIB})`), naming(`[${REPO}](https://github.com/${REPO}),[${LIB}](https://github.com/${LIB}/tree/feature(parser)/src)`),
    naming(`${REPO} and [${LIB}][library]`), naming(`${REPO} and [\`${LIB}\`][library]`), naming(`${REPO} and [**${LIB}**][library]`)]) {
    assert.deepEqual(v2world([row2(1, REPO, 7), row2(2, LIB, 7)], { authorization }).tick(T(10)).launched, ['er-i7r', 'el-i7r'], authorization);
  }
});

test('v=2 authorization: a line naming only the source, none, el by its abbreviation, or el only inside a URL or path keeps el\'s row at 👤 with one authorization-missing judgment (#56 AC1.l)', () => {
  const also = (text) => AUTH_ER.replace('approval-eligible PR.', `approval-eligible PR, ${text}.`);
  for (const line of [AUTH_ER, AUTH, also('el included'), also(`see https://github.com/${LIB}/issues/9`), also(`see ${LIB}/issues/9`), also(`see git@github.com:${LIB}.git`),
    also(`see the [library search](https://github.com/search?q=${LIB})`), also(`see https://github.com/search?type=code&q=a,${LIB}`), also(`see example.test/?q=a,${LIB}`),
    also(`see example-org/search,${LIB}?q=9`), also(`see [search](<https://example.test/search?q=(a) ${LIB}>)`),
    also(`see docs/<!--comment-->${LIB}`), also(`see https://github.com/<!-- -->${LIB}`), also(`see \`${LIB}][docs/file]\``), also(`see ${LIB}][docs/file]`),
    also(`see \\[${LIB}][docs/file]`), also(`see [${LIB}]\\[docs/file]`), also(`see &#91;${LIB}][docs/file]`)]) {
    const w = v2world([row2(1, REPO, 7), row2(2, LIB, 7)], { authorization: line });
    assert.deepEqual(w.tick(T(10)).launched, ['er-i7r']);
    assert.deepEqual(at2(w)['el#7'], ['owner', "waiting for the owner's authorization"]);
    w.tick(T(10, 5));
    assert.deepEqual(w.pending().filter((e) => e.type === 'authorization-missing').map((e) => [e.task, e.repo, e.detail]), [[7, LIB, `${LIB}#7: the authorization line does not name ${LIB}`]]);
  }
});

test('v=2 authorization: merge=auto under a line naming only the source, or el only in a link\'s query, merges er\'s row, not el\'s (#56 AC1.l, F001)', () => {
  const see = (text) => AUTH_ER.replace('approval-eligible PR.', `approval-eligible PR; see ${text}.`);
  for (const authorization of [AUTH_ER, see(`the [library search](https://github.com/search?q=${LIB})`), see(`example.test/?q=a,${LIB}`), see(`example-org/search,${LIB}?q=9`),
    see(`[search](<https://example.test/search?q=(a) ${LIB}>)`), see(`docs/<!--comment-->${LIB}`), see(`docs/![](x.png)${LIB}`),
    see(`\`${LIB}][docs/file]\``), see(`\\[${LIB}][docs/file]`)]) {
    const w = v2world([row2(1, REPO, 7, { status: 'reviewing', pr: 12, session: 'er-pr12' }), row2(2, LIB, 7, { status: 'reviewing', pr: 12, session: 'el-pr12' })], { authorization });
    w.issues[7] = { refined: true, pr: { number: 12, approved: true } };
    w.issues[lib(7)] = { refined: true, pr: { number: 12, approved: true } };
    w.agent('er-pr12', { stage: 'review', issue: 7, pr: 12 });
    w.agent('el-pr12', { stage: 'review', issue: 7, repo: LIB, pr: 12 });
    assert.deepEqual(w.tick(T(10)).launched, ['er-pr12m']);
    assert.deepEqual(at2(w)['el#7'], ['owner', "waiting for the owner's authorization"]);
    assert.equal(lockIn(w, LIB), null);
  }
});

test('v=2 authorization: once the owner\'s config names both repositories, the next tick launches the waiting el row (#56 AC1.l)', () => {
  const w = v2world([row2(1, REPO, 7), row2(2, LIB, 7)], { authorization: AUTH_ER });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i7r']);
  setAuthorization(w, AUTH_ER, AUTH2);
  assert.deepEqual(w.tick(T(10, 5)).launched, ['el-i7r']);
  assert.ok(w.body.includes(AUTH2));
});

test('v=2 named slots: er-i7a holds e2e, so el#9 labelled in example-lib waits while el#7 without the label launches (#56 AC1.m)', () => {
  const w = v2world([row2(1, REPO, 7, { status: 'implementing', session: 'er-i7a' }), row2(2, LIB, 9), row2(3, LIB, 7)]);
  configure(w, { slots: 'e2e=1' });
  w.issues[7] = { refined: true, labels: ['slot:e2e'] };
  w.issues[lib(9)] = { refined: true, labels: ['slot:e2e'] };
  w.issues[lib(7)] = { refined: true };
  holder(w, 'er-i7a', { stage: 'implement', issue: 7 }); // its record names no repository: the source's
  assert.deepEqual(w.tick(T(10)).launched, ['el-i7a']);
  assert.deepEqual(at2(w)['el#9'], ['queued', '']);
});

test('v=2 named slots: an adopted el-i7a takes its slots from example-lib#7\'s labels, so er#7 launches holding e2e (#56 AC1.m)', () => {
  const w = v2world([row2(1, LIB, 7, { status: 'implementing', session: 'el-i7a' }), row2(2, REPO, 7)]);
  configure(w, { slots: 'e2e=1' });
  w.issues[7] = { refined: true, labels: ['slot:e2e'] };
  w.issues[lib(7)] = { refined: true };
  w.agent('el-i7a', { state: 'working', stage: 'implement', issue: 7, repo: LIB });
  w.records.at(-1).slots = null; // adopted at takeover, before a tick read its labels
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  assert.deepEqual(w.tick(T(10)).launched, ['er-i7a']);
  assert.deepEqual(w.sessions().map((s) => [s.name, s.slots ?? []]), [['el-i7a', []], ['er-i7a', ['e2e']]]);
});

test('v=2 records: el#7\'s session record, launch event, metrics record and judgment name example-lib beside issue 7 (#56 AC1.n)', () => {
  const w = v2world([row2(1, LIB, 7)]);
  w.tick(T(10));
  w.issues[lib(7)] = { refined: true };
  w.set('el-i7r', 'done');
  w.tick(T(10, 5));
  const rec = w.sessions().find((s) => s.name === 'el-i7r');
  assert.deepEqual([rec.issue, rec.repo], [7, LIB]);
  assert.deepEqual(w.events().filter((e) => e.type === 'launch').map((e) => [e.task, e.repo, e.session]), [[7, LIB, 'el-i7r'], [7, LIB, 'el-i7a']]);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map((m) => [m.name, m.task, m.repo]), [['el-i7r', 7, LIB]]);
  w.issues[lib(7)] = { refined: true, closed: 'NOT_PLANNED' };
  w.tick(T(10, 10));
  const judged = w.pending().filter((e) => e.task === 7);
  assert.ok(judged.length > 0);
  assert.ok(judged.every((e) => e.repo === LIB));
});

test('v=2 cost alert: one judgment for el#7 against the batch median, never a second; er#7 later gets its own (#56 AC1.n)', () => {
  const w = v2world([row2(1, REPO, 7), row2(2, LIB, 7), row2(3, REPO, 9), row2(4, LIB, 9)]);
  configure(w, { cost_alert: '2' });
  const cost = (repo, task, costUsd) => writeFileSync(join(w.dir, 'metrics.jsonl'), `${JSON.stringify({ name: `s${task}`, stage: 'refine', task, ...(repo !== REPO && { repo }), costUsd })}\n`, { flag: 'a' });
  cost(REPO, 7, 1); cost(LIB, 7, 5); cost(REPO, 9, 1); cost(LIB, 9, 1);
  w.tick(T(10));
  const raised = w.pending().filter((e) => e.type === 'cost-alert');
  assert.deepEqual(raised.map((e) => [e.task, e.repo]), [[7, LIB]]);
  assert.match(raised[0].detail, /^example-org\/example-lib#7: recorded cost \$5\.00 is above 2× the batch median \$1\.00/);
  mkdirSync(join(w.dir, 'delivered'), { recursive: true }); // `wait` delivered it
  for (const n of readdirSync(join(w.dir, 'pending'))) { writeFileSync(join(w.dir, 'delivered', n), readFileSync(join(w.dir, 'pending', n))); rmSync(join(w.dir, 'pending', n)); }
  w.tick(T(10, 5));
  assert.deepEqual(alerts(w).map((e) => [e.task, e.repo]), [[7, LIB]]);
  cost(REPO, 7, 8); // er#7 at $9: costs 9, 5, 1, 1 make the median $3
  w.tick(T(10, 10));
  assert.deepEqual(alerts(w).map((e) => [e.task, e.repo]), [[7, LIB], [7, REPO]]);
});

test('a base settings.json with no repositories loads, and the batch launches in its recorded cwd (#56 AC2.c)', () => {
  const w = world({ rows: [row(1, 41)] });
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8')), 'repos'), false);
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  assert.deepEqual(cwdOf(w), { 'er-i41r': '/w' });
});

test('a v=1 batch writes the base\'s fields: no repository in records, events, judgments, metrics or the merge lock (#56 AC2.d)', () => {
  const w = world({ rows: [row(1, 41), row(2, 43, { status: 'reviewing', pr: 51, session: 'er-pr51' })] });
  w.issues[43] = { refined: true, pr: { number: 51, approved: true } };
  w.agent('er-pr51', { stage: 'review', issue: 43, pr: 51 });
  w.tick(T(10));
  assert.equal(Object.hasOwn(lockIn(w, REPO), 'home'), false);
  w.issues[41] = { refined: true };
  w.set('er-i41r', 'done');
  w.tick(T(10, 5));
  w.issues[41] = { refined: true, closed: 'NOT_PLANNED' };
  w.tick(T(10, 10));
  const metrics = lines(join(w.dir, 'metrics.jsonl'));
  assert.ok(w.pending().length > 0 && metrics.length > 0);
  for (const x of [...w.sessions(), ...w.events(), ...w.pending(), ...metrics]) assert.equal(Object.hasOwn(x, 'repo'), false, JSON.stringify(x));
});

const reviewed = (w, repo, issue, pr) => {
  w.issues[repo === REPO ? issue : `${repo}#${issue}`] = { refined: true, pr: { number: pr, approved: true } };
  w.agent(`${repo === REPO ? 'er' : 'el'}-pr${pr}`, { stage: 'review', issue, ...(repo !== REPO && { repo }), pr });
};

test('v=2 merge lock: two approval-eligible example-lib rows merge one at a time (#56 AC3.a)', () => {
  const w = v2world([row2(1, LIB, 7, { status: 'reviewing', pr: 12, session: 'el-pr12' }), row2(2, LIB, 9, { status: 'reviewing', pr: 13, session: 'el-pr13' })]);
  reviewed(w, LIB, 7, 12);
  reviewed(w, LIB, 9, 13);
  assert.deepEqual(w.tick(T(10)).launched, ['el-pr12m']);
  assert.deepEqual(at2(w)['el#9'], ['reviewing', 'waiting for the merge lock']);
  assert.deepEqual([lockIn(w, LIB).issue, lockIn(w, LIB).home, lockIn(w, REPO)], [7, REPO, null]);
  w.issues[lib(7)].pr.merged = true;
  w.set('el-pr12m', 'done');
  assert.deepEqual(w.tick(T(10, 5)).launched, ['el-pr13m']);
  assert.equal(lockIn(w, LIB).issue, 9);
});

const onePerRepo = () => {
  const w = v2world([row2(1, REPO, 7, { status: 'reviewing', pr: 12, session: 'er-pr12' }), row2(2, LIB, 7, { status: 'reviewing', pr: 12, session: 'el-pr12' })]);
  reviewed(w, REPO, 7, 12);
  reviewed(w, LIB, 7, 12);
  return w;
};

test('v=2 merge lock: one approval-eligible row of each repository merges in the same tick, each under its own lock (#56 AC3.b)', () => {
  const w = onePerRepo();
  assert.deepEqual(w.tick(T(10)).launched, ['er-pr12m', 'el-pr12m']);
  assert.deepEqual([lockIn(w, REPO).issue, lockIn(w, REPO).home, lockIn(w, LIB).issue, lockIn(w, LIB).home], [7, undefined, 7, REPO]);
  assert.deepEqual(cwdOf(w), { 'er-pr12m': '/w', 'el-pr12m': w.checkouts[LIB] });
});

test('v=2 merge lock: a merged row releases only its own repository\'s lock (#56 AC3.d)', () => {
  const w = onePerRepo();
  w.tick(T(10));
  w.issues[7].pr.merged = true;
  w.set('er-pr12m', 'done');
  w.tick(T(10, 5));
  assert.deepEqual([lockIn(w, REPO), lockIn(w, LIB)?.issue], [null, 7]);
  assert.deepEqual(at2(w), { 'er#7': ['merged', ''], 'el#7': ['merging', ''] });
});

test('v=2 merge lock: el#7 shares example-lib\'s lock with a batch whose source is in example-lib, reclaimed once its merge ends (#56 AC3.c)', () => {
  const w = v2world([row2(1, LIB, 7, { status: 'reviewing', pr: 12, session: 'el-pr12' })]);
  const other = join(w.root, 'state', 'example-org', 'example-lib', 'i5'); // stopped: no lease
  mkdirSync(other, { recursive: true });
  const id = w.agent('el-pr70m', { state: 'working', record: false, cwd: w.checkouts[LIB] });
  writeFileSync(join(other, 'settings.json'), JSON.stringify({ accounts: w.accts }));
  writeFileSync(join(other, 'sessions.json'), JSON.stringify([{ name: 'el-pr70m', stage: 'merge', issue: 3, pr: 70, account: 'A1', id, state: 'working' }]));
  writeFileSync(lockOf(w, LIB), JSON.stringify({ key: 'i5', issue: 3, at: '2026-11-19T10:00:00.000Z' }));
  reviewed(w, LIB, 7, 12);
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.deepEqual(at2(w)['el#7'], ['reviewing', 'waiting for the merge lock']);
  assert.equal(lockIn(w, LIB).key, 'i5');
  w.set('el-pr70m', 'done');
  assert.deepEqual(w.tick(T(10, 5)).launched, ['el-pr12m']);
  assert.deepEqual((({ key, home, issue }) => ({ key, home, issue }))(lockIn(w, LIB)), { key: 'i40', home: REPO, issue: 7 });
});

// AC3.e: slots=e2e=1 held by er-i9a, the implement session of er#9 labelled slot:e2e.
function slotHeld(rows) {
  const w = v2world([row2(1, REPO, 9, { status: 'implementing', session: 'er-i9a' }), ...rows]);
  configure(w, { slots: 'e2e=1' });
  w.issues[9] = { refined: true, labels: ['slot:e2e'] };
  holder(w, 'er-i9a', { stage: 'implement', issue: 9 });
  return w;
}

test('v=2 slot wait: el#7 waiting for the slot leaves example-lib\'s lock to el#9; er#7 keeps example-repo\'s (#56 AC3.e)', () => {
  const w = slotHeld([row2(2, REPO, 7, { status: 'reviewing', pr: 12, session: 'er-pr12' }), row2(3, LIB, 7, { status: 'reviewing', pr: 12, session: 'el-pr12' }),
    row2(4, LIB, 9, { status: 'reviewing', pr: 13, session: 'el-pr13' })]);
  reviewed(w, REPO, 7, 12);
  reviewed(w, LIB, 7, 12);
  reviewed(w, LIB, 9, 13);
  w.issues[lib(7)].labels = ['slot:e2e'];
  writeFileSync(lockOf(w, REPO), JSON.stringify({ key: 'i40', issue: 7, at: '2026-11-19T09:50:00.000Z' }));
  mkdirSync(dirname(lockOf(w, LIB)), { recursive: true });
  writeFileSync(lockOf(w, LIB), JSON.stringify({ key: 'i40', home: REPO, issue: 7, at: '2026-11-19T09:50:00.000Z' }));
  assert.deepEqual(w.tick(T(10)).launched, ['er-pr12m', 'el-pr13m']);
  assert.deepEqual([lockIn(w, REPO).issue, lockIn(w, LIB).issue], [7, 9]);
  assert.deepEqual(at2(w)['el#7'], ['reviewing', '']);
});

test('v=2 slot wait: a listed merge session keeps el#7\'s lock only when it is el\'s, in el\'s checkout (#56 AC3.e)', () => {
  for (const [name, cwd, kept] of [['er-pr12m', '/w', false], ['el-pr12m', null, true]]) {
    const w = slotHeld([row2(2, LIB, 7, { status: 'reviewing', pr: 12, session: 'el-pr12' })]);
    reviewed(w, LIB, 7, 12);
    w.issues[lib(7)].labels = ['slot:e2e'];
    mkdirSync(dirname(lockOf(w, LIB)), { recursive: true });
    writeFileSync(lockOf(w, LIB), JSON.stringify({ key: 'i40', home: REPO, issue: 7, at: '2026-11-19T09:50:00.000Z' }));
    w.agent(name, { state: 'working', record: false, cwd: cwd ?? w.checkouts[LIB] });
    assert.deepEqual(w.tick(T(10)).launched, []);
    assert.equal(lockIn(w, LIB)?.issue ?? null, kept ? 7 : null, name);
    assert.equal(w.sessions().some((s) => s.name === name), kept, name); // adopted in the same tick
  }
});

// ---- #128: PR · head cells of other repositories ----

const PR128 = () => [
  row2(1, REPO, 7, { status: 'merged', pr: 20, head: 'abc1234' }),
  row2(2, LIB, 7, { status: 'merged', pr: 20, head: 'abc1234' }),
  row2(3, LIB, 9, { status: 'merged', pr: 21 }),
  row2(4, LIB, 11, { status: 'merged' }),
];
const SOURCE20 = '#20 · `abc1234`';
const LIB20_HEAD = '[example-org/example-lib#20](https://github.com/example-org/example-lib/issues/20) · `abc1234`';
const LIB21 = '[example-org/example-lib#21](https://github.com/example-org/example-lib/issues/21)';
const rowLine = (text, n) => text.split('\n').find((line) => line.startsWith(`| ${n} | `));
const cellsOf = (line) => line.slice(2, -2).split(' | ');
const prCellOf = (text, n) => cellsOf(rowLine(text, n))[5];
function withPrCell(text, n, cell) {
  const line = rowLine(text, n);
  const cells = cellsOf(line);
  cells[5] = cell;
  return text.replace(line, `| ${cells.join(' | ')} |`);
}

function kept128(w) {
  const { start, end } = findRegion(w.body);
  for (const text of [w.body.slice(start, end), readFileSync(join(w.dir, 'ledger.last.md'), 'utf8')]) {
    assert.deepEqual([1, 2, 3, 4].map((n) => prCellOf(text, n)), [SOURCE20, LIB20_HEAD, LIB21, '—']);
  }
  assert.deepEqual(w.ledger().rows.map((r) => [r.repo, r.issue, r.pr, r.head]), [
    [REPO, 7, 20, 'abc1234'], [LIB, 7, 20, 'abc1234'], [LIB, 9, 21, null], [LIB, 11, null, null],
  ]);
}

test('#128 AC-4 case 1 keeps qualified PR cells at the next tick', () => {
  const w = v2world(PR128());
  w.tick(T(10));
  kept128(w);
});

test('#128 AC-4 case 2 upgrades numeric library PR cells at the next tick', () => {
  const w = v2world(PR128());
  const legacy = (text) => withPrCell(withPrCell(text, 2, SOURCE20), 3, '#21');
  w.body = legacy(w.body);
  const last = join(w.dir, 'ledger.last.md');
  writeFileSync(last, legacy(readFileSync(last, 'utf8')));
  w.tick(T(10));
  kept128(w);
  assert.equal(prCellOf(w.body, 1), SOURCE20);
  assert.doesNotMatch(rowLine(w.body, 3), /\| #21 \|/);
});

test('#128 AC-4 case 3 keeps qualified PR cells after losing the local ledger', () => {
  const w = v2world(PR128());
  rmSync(join(w.dir, 'ledger.last.md'));
  w.tick(T(10));
  kept128(w);
});

test('#197 the first tick after takeover keeps a finished v=1 row\'s linked PR and head', () => {
  const w = world({
    rows: [row(1, 41, { status: 'merged' })],
    render: (ledger) => withPrCell(renderLedger(ledger), 1, '[#147](https://github.com/example-org/example-repo/pull/147) · `c5fd623`'),
  });
  assert.equal(w.tick(T(10)).wrote, true);
  for (const text of [w.body, readFileSync(join(w.dir, 'ledger.last.md'), 'utf8')]) {
    assert.equal(prCellOf(text, 1), '#147 · `c5fd623`');
  }
});

// ---- #56 AC5 (D12): the owner's extra columns ----

const COLUMNS = ['#', 'Task', 'Owner', 'Deps', 'Batch', 'Status', 'PR · head', 'Session', 'Next', 'Notes'];
const HEADER = '| # | Task | Owner | Deps | Batch | Status | PR · head | Session | Next | Notes |';
// The owner's extra columns, `Owner` after Task and `Notes` after Next, in the region on GitHub and as the loop last wrote it.
function extras(w, cells = (r) => ({ Owner: `owner of ${r.issue}`, Notes: `note | ${r.issue}` })) {
  const { start, end } = findRegion(w.body);
  const l = w.ledger();
  l.columns = COLUMNS;
  for (const r of l.rows) r.extra = cells(r);
  const text = renderLedger(l, { eol: '\n' });
  w.body = w.body.slice(0, start) + text + w.body.slice(end);
  writeFileSync(join(w.dir, 'ledger.last.md'), text);
}
// The same rows in a v=1 region, or in a v=2 one where the first row is example-lib's.
function pair(v2, rows) {
  const w = v2 ? v2world(rows.map((r, i) => ({ ...r, repo: i ? REPO : LIB }))) : world({ rows });
  return Object.assign(w, { first: (issue) => (v2 ? lib(issue) : issue), firstRepo: v2 ? { repo: LIB } : {} });
}

test('a summary refresh keeps active markers, archive bytes, owner cells and the authorization in both ledger versions', () => {
  let common;
  for (const v2 of [false, true]) for (const heading of ['', '## Issues ledger\r\n\r\n']) {
    const w = pair(v2, [row(1, 41, { status: 'hold' })]);
    extras(w);
    const archive = '\r\n\r\n<details><summary>Archive</summary>\r\n\r\n```markdown\r\n<!-- dev-batch:ledger v=1 -->\r\n| 1 | old row |  \r\n<!-- /dev-batch:ledger -->\r\n```\r\n\r\n</details>\r\n';
    const prefix = `Intro.  \r\n\r\n${heading}`;
    const { start, end } = findRegion(w.body);
    w.body = prefix + w.body.slice(start, end).replaceAll('\n', '\r\n').replace('| note \\| 41 |', '|  owner edit \\| kept\t|') + archive;
    const ctx = w.ctx(T(10));
    ctx.settings.impl = 'codex';
    ctx.settings.impl_profile = 'build';
    assert.equal(tick(ctx).wrote, true);
    const active = findRegion(w.body);
    assert.deepEqual([w.body.slice(0, active.start), w.body.slice(active.end)], [prefix, archive]);
    const text = w.body.slice(active.start, active.end);
    assert.ok(text.startsWith(`<!-- dev-batch:ledger v=${v2 ? 2 : 1} -->`));
    assert.ok(text.includes('|  owner edit \\| kept\t|'));
    const { ledger, problems } = parseLedger(text);
    assert.deepEqual(problems, []);
    assert.equal(ledger.authorization, ctx.settings.authorization);
    assert.match(ledger.summary.join('\n'), /Implement: Codex.*profile build/);
    common ??= ledger.summary;
    assert.deepEqual(ledger.summary, common);
    const rendered = renderLedger(ledger, { eol: '\r\n' });
    assert.equal(rendered, text);
    assert.deepEqual(findRegion(prefix + rendered + archive), active);
    assert.deepEqual(parseLedger(rendered).ledger.summary, common);
    w.body = w.body.replace('profile build', 'profile forged');
    assert.equal(tick(ctx).wrote, true);
    assert.equal(w.body, prefix + rendered + archive);
  }
});

test('extra columns: a tick that changes a row\'s Status, PR · head and Next keeps its Owner and Notes cells (#56 AC5.b)', () => {
  for (const v2 of [false, true]) {
    const w = pair(v2, [row(1, 41, { status: 'implementing', session: 'er-i41a', next: 'started at 10:00' }), row(2, 43)]);
    w.agent('er-i41a', { stage: 'implement', issue: 41, ...w.firstRepo });
    w.issues[w.first(41)] = { refined: true, pr: { number: 50 } };
    extras(w);
    const cellsOf41 = ['|   owner of 41 |', '|  note \\| 41\t|', '|  note \\| 43 \t|']; // the owner's padding, kept byte for byte (#56 F005)
    w.body = w.body.replace('| owner of 41 |', cellsOf41[0]).replace('| note \\| 41 |', cellsOf41[1]).replace('| note \\| 43 |', '|  note \\| 43 \t'); // 43's row without its trailing pipe
    w.tick(T(10));
    const l = w.ledger();
    assert.deepEqual([l.rows[0].status, l.rows[0].pr, l.rows[0].head, l.rows[0].next], ['reviewing', 50, HEAD.slice(0, 7), '']);
    assert.deepEqual(l.columns, COLUMNS);
    assert.deepEqual(l.rows.map((r) => r.extra), [{ Owner: 'owner of 41', Notes: 'note | 41' }, { Owner: 'owner of 43', Notes: 'note | 43' }]);
    for (const cell of cellsOf41) assert.ok(w.body.includes(cell), cell);
  }
});

test('extra columns: an owner\'s edit to an extra cell after the last write survives the next rewrite (#56 AC5.b)', () => {
  for (const v2 of [false, true]) {
    const w = pair(v2, [row(1, 41), row(2, 43)]);
    extras(w);
    w.edit((l) => { l.rows[1].extra.Notes = 'edited by the owner'; });
    w.tick(T(10));
    assert.equal(w.edits.length, 1);
    assert.deepEqual(w.ledger().rows.map((r) => r.extra.Notes), ['note | 41', 'edited by the owner']);
  }
});

test('extra columns: an owner\'s reorder of the rows moves each row\'s extra cells with it (#56 AC5.b)', () => {
  for (const v2 of [false, true]) {
    const w = pair(v2, [row(1, 41), row(2, 43)]);
    extras(w);
    w.edit((l) => { l.rows.reverse(); });
    w.tick(T(10));
    assert.deepEqual(w.ledger().rows.map((r) => [r.issue, r.extra.Owner]), [[43, 'owner of 43'], [41, 'owner of 41']]);
  }
});

test('extra columns: a column the owner adds, renames or removes stays so at the next rewrite, with no judgment (#56 AC5.b)', () => {
  const changes = [
    [(l) => { l.columns = [...l.columns, 'Size']; for (const r of l.rows) r.extra.Size = 'S'; }, [...COLUMNS, 'Size']],
    [(l) => { l.columns = l.columns.map((c) => (c === 'Notes' ? 'Remarks' : c)); for (const r of l.rows) { r.extra.Remarks = r.extra.Notes; delete r.extra.Notes; } }, COLUMNS.map((c) => (c === 'Notes' ? 'Remarks' : c))],
    [(l) => { l.columns = l.columns.filter((c) => c !== 'Owner'); for (const r of l.rows) delete r.extra.Owner; }, COLUMNS.filter((c) => c !== 'Owner')],
    [(l) => { delete l.columns; for (const r of l.rows) delete r.extra; }, undefined],
  ];
  for (const v2 of [false, true]) {
    for (const [change, columns] of changes) {
      const w = pair(v2, [row(1, 41), row(2, 43)]);
      extras(w);
      w.edit(change);
      const wanted = w.ledger().rows.map((r) => r.extra);
      w.tick(T(10));
      assert.equal(w.edits.length, 1);
      assert.deepEqual(w.ledger().columns, columns);
      assert.deepEqual(w.ledger().rows.map((r) => r.extra), wanted);
      assert.deepEqual([w.pending(), w.events().filter((e) => e.type.startsWith('ledger') && e.type !== 'ledger-write')], [[], []]);
    }
  }
});

test('extra columns: a row add inserts shows — in every extra column, kept so by the next rewrite (#56 AC5.c)', () => {
  for (const v2 of [false, true]) {
    const w = pair(v2, [row(1, 41), row(2, 43)]);
    extras(w);
    const l = parseLedger(readFileSync(join(w.dir, 'ledger.last.md'), 'utf8')).ledger; // as `add` changes the decided rows
    l.rows.push({ ...row(3, 44), ...(v2 && { repo: REPO }) });
    writeFileSync(join(w.dir, 'ledger.next.md'), renderLedger(l));
    w.tick(T(10));
    assert.deepEqual(w.ledger().rows.map((r) => r.extra.Owner), ['owner of 41', 'owner of 43', '—']);
    w.tick(T(10, 5));
    assert.deepEqual(w.ledger().rows[2].extra, { Owner: '—', Notes: '—' });
  }
});

test('extra columns: a row the owner deletes comes back at its place as ⏭️ removed with the extra cells it had at the last write (#56 AC5.c)', () => {
  for (const v2 of [false, true]) {
    const w = pair(v2, [row(1, 41), row(2, 43), row(3, 44)]);
    extras(w);
    w.edit((l) => { l.rows = l.rows.filter((r) => r.issue !== 43); });
    w.tick(T(10));
    const back = w.ledger().rows[1];
    assert.deepEqual([back.issue, back.status, back.extra], [43, 'removed', { Owner: 'owner of 43', Notes: 'note | 43' }]);
  }
});

test('extra cells never decide: #12 and ✅ in them change no Deps, Status, launch or judgment (#56 AC5.d)', () => {
  const run = (cells) => {
    const w = world({ rows: [row(1, 12, { status: 'implementing', session: 'er-i12a' }), row(2, 41)] });
    w.agent('er-i12a', { state: 'working', stage: 'implement', issue: 12 });
    w.issues[12] = { refined: true };
    extras(w, (r) => (r.issue === 41 ? cells : { Owner: '—', Notes: '—' }));
    const r = w.tick(T(10));
    return [r.launched, w.ledger().rows.map((x) => [x.deps, x.status, x.next, x.session]), w.pending().map((e) => [e.type, e.task])];
  };
  const plain = run({ Owner: '—', Notes: '—' });
  assert.deepEqual(plain[0], ['er-i41r']);
  assert.deepEqual(run({ Owner: '#12', Notes: '✅' }), plain);
});

const REFUSED = [
  ['| # | Task |  | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'has a column with no name'],
  ['| # | Task | Notes | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'names the extra column "Notes" twice'],
  ['| # | Task | Owner | Deps | Size | Status | PR · head | Session | Next | Notes |', 'lacks the fixed column "Batch"'],
  ['| # | Task | Deps | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'names the fixed column "Deps" twice'],
  ['| # | Task | Owner | Deps | Status | Batch | PR · head | Session | Next | Notes |', 'puts "Status" before "Batch"'],
  ['| Row | Task | Owner | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'lacks the fixed column "#"'],
];

test('a refused header: one ledger-region judgment naming the shape, nothing launched, nothing written (#56 AC5.e)', () => {
  for (const [header, shape] of REFUSED) {
    const w = world({ rows: [row(1, 41)] });
    extras(w);
    w.body = w.body.replace(HEADER, header);
    const last = readFileSync(join(w.dir, 'ledger.last.md'), 'utf8');
    assert.deepEqual([w.tick(T(10)).launched, w.tick(T(10, 5)).launched], [[], []]);
    assert.deepEqual(w.edits, []);
    assert.equal(readFileSync(join(w.dir, 'ledger.last.md'), 'utf8'), last);
    assert.equal(existsSync(join(w.dir, 'ledger.next.md')), false);
    const judged = w.pending().filter((e) => e.type === 'ledger-region');
    assert.equal(judged.length, 1, shape);
    assert.ok(judged[0].detail.includes(`the task table header ${shape}`), judged[0].detail);
  }
});

test('a ledger region with no task table at all: one ledger-region judgment, no row removed, nothing launched or written, in v=1 and v=2 (#56 D12, F003)', () => {
  for (const w of [world({ rows: [row(1, 41)] }), v2world([row2(1, REPO, 7), row2(2, LIB, 7)])]) {
    w.body = noTable(w.body);
    const last = readFileSync(join(w.dir, 'ledger.last.md'), 'utf8');
    assert.deepEqual([w.tick(T(10)).launched, w.tick(T(10, 5)).launched], [[], []]);
    assert.deepEqual(w.edits, []);
    assert.equal(readFileSync(join(w.dir, 'ledger.last.md'), 'utf8'), last);
    assert.equal(existsSync(join(w.dir, 'ledger.next.md')), false);
    const judged = w.pending().filter((e) => e.type === 'ledger-region');
    assert.equal(judged.length, 1);
    assert.ok(judged[0].detail.includes('the task table header is missing'), judged[0].detail);
  }
});

test('a refused header: reconcile adopts nothing from it (#56 AC5.e)', () => {
  const w = world({ rows: [row(1, 41, { status: 'refining', session: 'er-i41r' })] });
  extras(w);
  w.body = w.body.replace(HEADER, REFUSED[2][0]);
  rmSync(join(w.dir, 'ledger.last.md')); // another machine: nothing local
  w.agent('er-i41r', { state: 'working', record: false });
  const r = reconcile(w.ctx(T(10)));
  assert.deepEqual([r.adopted, r.unknown, r.launched], [[], [], []]);
});

test('with Notes after Next, a row of one cell more or fewer keeps its previous row, raises one ledger-unreadable-row event and is written back (#56 AC5.e)', () => {
  for (const change of [(t) => t.replace('| note \\| 43 |', '| note \\| 43 | stray |'), (t) => t.replace(' note \\| 43 |', '')]) {
    const w = world({ rows: [row(1, 41, { status: 'hold' }), row(2, 43, { status: 'hold' })] }); // on hold: the tick changes nothing else
    extras(w);
    const previous = w.ledger().rows;
    w.body = change(w.body);
    assert.notDeepEqual(w.ledger().rows, previous);
    w.tick(T(10));
    assert.deepEqual(w.events().filter((e) => e.type === 'ledger-unreadable-row').map((e) => e.detail.replace(/\d+ cells/, 'N cells')), ['row 2: N cells where the header has 10']);
    assert.deepEqual(w.ledger().rows, previous);
  }
});

// ---- #100: the Log keeps the newest 30 rows, newest first ----

const LOG_LINE = '<details><summary>Log, newest first</summary>';
const events = (n) => Array.from({ length: n }, (_, i) => ({ time: `11-19 09:${String(i + 1).padStart(2, '0')}`, event: `e${i + 1}` }));
const logEvents = (text) => text.slice(text.indexOf('<details>')).split('\n').filter((l) => /^\| \d\d-\d\d /.test(l)).map((l) => /^\| [^|]* \| (.*) \|$/.exec(l)[1]);
// The region as the base (before #100) wrote it: the Log under `<details><summary>Log</summary>`, oldest row first.
const baseRender = (l) => renderLedger({ ...l, log: [] }).replace(`${LOG_LINE}\n\n| Time (UTC) | Event |\n|---|---|`,
  ['<details><summary>Log</summary>', '', '| Time (UTC) | Event |', '|---|---|', ...l.log.map((e) => `| ${e.time} | ${e.event} |`)].join('\n'));

test('a tick that logs one line on a Log of 30 rows writes 30: the new one at the top, the oldest dropped at the bottom (#100 AC2.b)', () => {
  const w = world({ rows: [row(1, 41)], log: events(30) });
  assert.equal(w.tick(T(10)).wrote, true);
  assert.deepEqual(logEvents(w.body), ['#41 refine: er-i41r on A1', ...events(30).slice(1).reverse().map((e) => e.event)]);
});

test('a Log the base wrote turns newest first at its next write with no row dropped; a quiet tick writes it once, the next one nothing (#100 AC5.d)', () => {
  let w = world({ rows: [row(1, 41), row(2, 42)], log: events(20), render: baseRender });
  assert.ok(w.body.includes('<details><summary>Log</summary>\n\n| Time (UTC) | Event |\n|---|---|\n| 11-19 09:01 | e1 |\n'));
  w.tick(T(10)); // logs l1, then l2
  assert.ok(w.body.includes(`${LOG_LINE}\n\n| Time (UTC) | Event |\n|---|---|\n| 11-19 10:00 | #42 refine: er-i42r on A1 |\n`));
  assert.deepEqual(logEvents(w.body), ['#42 refine: er-i42r on A1', '#41 refine: er-i41r on A1', ...events(20).reverse().map((e) => e.event)]);

  w = world({ rows: [row(1, 41, { status: 'hold' })], log: events(20), render: baseRender });
  let r = w.tick(T(10));
  assert.deepEqual([r.wrote, w.edits.length, w.events().filter((e) => e.type !== 'ledger-write')], [true, 1, []]); // D7: one write, nothing logged
  assert.ok(w.body.includes(`${LOG_LINE}\n\n| Time (UTC) | Event |\n|---|---|\n| 11-19 09:20 | e20 |\n`));
  assert.deepEqual(logEvents(w.body), events(20).reverse().map((e) => e.event));
  r = w.tick(T(10, 5));
  assert.deepEqual([r.wrote, w.edits.length], [false, 1]);
});

test('selecting Codex for implementation preserves the Claude review roles and merge command', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)] });
  const settings = w.ctx(T(10)).settings;
  writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...settings, impl: 'codex', reviewer_profile: 'test-review' }));
  w.issues[41] = { pr: { number: 50 } };
  w.issues[42] = { pr: { number: 51, approved: true } };
  w.tick(T(10));
  const [review, merge] = w.launches();
  assert.equal(review.args.at(-1), '/dev-review-pr pr=50 10 codex claude');
  assert.ok(review.args.at(-2).includes('reviewer codex: profile test-review'));
  assert.match(merge.args.at(-1), /^\/dev-merge pr=51 issues=42 /);
});

test('AC-2 case 4: the loop launches Codex implement with the 4001-unit /goal line in its prompt', { skip: process.platform !== 'linux' }, async () => {
  const w = world({ rows: [row(1, 41)] });
  const line = setReadyGoal(w, 4001);
  const condition = line.slice('/goal '.length).trim();
  assert.equal(condition.length, 4001);

  // Give the worker a linked worktree and stub executables so we can inspect the actual codex exec prompt.
  const checkout = join(realpathSync(w.root), 'checkout');
  const common = join(checkout, '.git');
  const admin = join(common, 'worktrees', '41');
  const worktree = join(realpathSync(w.dir), 'worktrees', REPO, '41');
  mkdirSync(admin, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, '.git'), `gitdir: ${admin}\n`);
  writeFileSync(join(admin, 'gitdir'), `${worktree}/.git\n`);
  const bin = join(w.root, 'bin');
  mkdirSync(bin);
  stubBin(bin, 'git', `
if (argv.at(-1) === '--git-common-dir') console.log(${JSON.stringify(common)});
else if (argv.at(-1) === 'HEAD') console.log('${HEAD}');
else process.exitCode = 1;`);
  stubBin(bin, 'codex');
  const settings = w.ctx(T(10)).settings;
  writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...settings, impl: 'codex', cwd: checkout }));
  const log = join(w.root, 'calls.jsonl');
  const env = process.env;
  try {
    process.env = { HOME: w.root, TMPDIR: w.root, PATH: withPath(bin), STUB_LOG: log };
    const result = w.tick(T(10));
    assert.deepEqual(result.launched, ['er-i41a'], JSON.stringify(result.events));
  } finally {
    process.env = env;
  }
  const deadline = Date.now() + 5000;
  const execCall = () => lines(log).find((call) => call.name === 'codex' && call.argv[0] === 'exec');
  while (!execCall() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  const call = execCall();
  assert.ok(call, 'expected a codex exec call');
  assert.ok(call.argv.at(-1).split('\n').includes(line));
  assert.equal(w.launches().length, 0);
  assert.ok(!w.pending().some((event) => event.type === 'launch-refused'));
});

test('a hand-written merge clause keeps the recorded setting and authorization gate', () => {
  const clause = 'merge on: /dev-merge once approval-eligible (manual note)';
  for (const [merge, authorization, launches] of [
    ['auto', AUTH, ['er-pr50m']], ['off', AUTH, []], ['auto', AUTH.replace(', and squash merge each approval-eligible PR.', '.'), []],
  ]) {
    const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50 })], authorization });
    w.body = w.body.replace('merge auto · changed', `${clause} · changed`);
    const ctx = w.ctx(T(10));
    ctx.settings.merge = merge;
    w.issues[41] = { refined: true, pr: { number: 50, approved: true } };
    assert.deepEqual(reconcile(ctx).launched, launches);
    assert.ok(w.body.includes(` · ${clause} · changed`));
  }
});

test('conflicting legacy Log times keep the source intact and report the ambiguous order', () => {
  const w = world({ rows: [row(1, 41)], log: [events(3)[1], events(3)[0], events(3)[2]], render: baseRender });
  const before = w.body;
  const r = w.tick(T(10));
  assert.deepEqual([w.body, r.launched], [before, []]);
  assert.ok(r.events.some((e) => /log.*order/i.test(e.detail)));
});

test('correcting a preserved legacy Task cell restores that row in place', () => {
  const w = world({ rows: [row(1, 41), row(2, 7, { pr: 7, status: 'reviewing', session: 'er-pr7' })],
    render: (l) => renderLedger(l).replace('#7 Task 7', 'PR #7 Title') });
  w.prs[`${REPO}#7`] = issueNode(41, { pr: { number: 7 } }).closedByPullRequestsReferences.nodes[0];
  const r = reconcile(w.ctx(T(10)));
  assert.deepEqual([r.launched, r.adopted, r.unknown], [['er-i41r'], [], []]);
  assert.deepEqual([...w.queries[0].matchAll(/(\w+): issueOrPullRequest\(number/g)].map((m) => m[1]), ['issue_41']);
  w.body = w.body.replace('PR #7 Title', '#9 Corrected');
  w.tick(T(11));
  assert.deepEqual(w.ledger().rows.map((r) => [r.issue, r.title]), [[41, 'Task 41'], [9, 'Corrected']]);
});

test('an import retried after a failed write preserves entries displaced on both ticks', () => {
  const w = world({ rows: [row(1, 41), row(2, 42, { status: 'hold' })], log: events(35).reverse(), render: baseRender });
  w.writeFails = true;
  assert.equal(w.tick(T(10)).wrote, false);
  w.writeFails = false;
  w.body = w.body.replace('| #42 Task 42 | — | B1 | ⏸️ |', '| #42 Task 42 | — | B1 | 🆕 |');
  assert.equal(w.tick(T(11)).wrote, true);
  assert.deepEqual(logEvents(w.body), ['#42 refine: er-i42r on A1', '#41 refine: er-i41r on A1', ...events(35).reverse().map((e) => e.event)]);
});

const head55 = 'd'.repeat(40);
const head20 = 'c'.repeat(40);
const head21 = 'e'.repeat(40);
const roundReport = (repo, pr, round, minute) => ({
  body: `<!-- dev-review-pr: RUN${round} round=${round} phase=review -->`,
  authorAssociation: 'OWNER', author: { login: LOGIN }, createdAt: new Date(T(10, minute)).toISOString(),
  url: `https://github.com/${repo}/pull/${pr}#issuecomment-${round}`,
});

function reviewWorld(options = {}) {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' })] });
  w.agent('er-pr50', { state: 'working', stage: 'review', issue: 41, pr: 50 });
  const reports = [];
  w.issues[41] = { pr: { number: 50, reports } };
  writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...w.ctx(T(10)).settings, ...options }));
  w.report = (round, ledger, { run = 'example', phase = 'review', budget = 10 } = {}) => {
    const report = roundReport(REPO, 50, round, reports.length + 1);
    report.url = `https://github.com/${REPO}/pull/50#issuecomment-${reports.length + 1}`;
    report.body = `<!-- dev-review-pr: ${run} round=${round} phase=${phase} -->\n## Review — ${round} / ${budget}\n${ledger}`;
    reports.push(report);
    return report;
  };
  return w;
}

test('each long-review threshold fires independently on the first qualifying observation', () => {
  for (const [round, count, settings, alerts] of [
    [5, 0, {}, 1], [3, 2, {}, 1], [4, 1, {}, 0], [7, null, {}, 1],
    [5, 2, { review_long_round: 6, review_long_reopens: 3 }, 0],
    [6, 2, { review_long_round: 6, review_long_reopens: 3 }, 1],
    [5, 3, { review_long_round: 6, review_long_reopens: 3 }, 1],
  ]) {
    const w = reviewWorld(settings);
    w.report(round, count == null ? '' : count === 0 ? 'Ledger: none' : `Ledger: F001 reopens=${count}`);
    const tick = w.tick(T(11));
    assert.deepEqual([tick.launched, tick.stopped, w.pending().length], [[], [], alerts]);
    assert.equal(w.ledger().rows[0].reviewProgress, `round ${round}/10 · max reopens ${count ?? 'unknown'}`);
    assert.equal(w.ledger().rows[0].status, 'reviewing');
    if (alerts) assert.equal(w.pending()[0].type, 'review-long');
  }
});

test('a held review shows its final budget and counts beside the head without waking the coordinator', () => {
  const w = reviewWorld({ rounds: 12 });
  w.edit((ledger) => { ledger.rows[0].held = true; });
  w.report(8, 'Ledger: F001 reopens=2 resolved', { phase: 'final-review', budget: 8 });
  const tick = w.tick(T(11));
  const [r] = w.ledger().rows;
  assert.deepEqual([r.status, r.held, r.reviewProgress], ['reviewing', true, 'round 8/8 · max reopens 2']);
  assert.deepEqual([tick.launched, tick.stopped, w.pending()], [[], [], []]);
});

test('automatic review uses one metered-only slot while the next review waits', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)] });
  w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'metered' });
  w.issues[41] = { pr: { number: 50 } };
  w.issues[42] = { pr: { number: 51 } };
  assert.deepEqual(w.tick(T(10)).launched, ['er-pr50']);
  assert.deepEqual(w.tick(T(10, 5)).launched, []);
  assert.deepEqual(w.status(), { 41: 'reviewing', 42: 'queued' });
});

test('automatic review defers for missing subscription windows', () => {
  const w = world({ rows: [row(1, 41)] });
  w.issues[41] = { pr: { number: 50 } };
  rmSync(join(w.accts[0].dir, 'dev-batch-usage.json'));
  assert.deepEqual(w.tick(T(10)).launched, []);
  const judgment = w.pending().find((e) => e.type === 'accounts-at-cap');
  assert.match(judgment.detail, /five-hour and seven-day usage/);
});

test('review headroom queues one judgment across an implement launch and rearms after recovery', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)] });
  w.issues[41] = { pr: { number: 50 } };
  w.issues[42] = { refined: true };
  configure(w, { review_usage_cap: '70', usage_cap: '80' });
  const usageUntil = (reset) => writeFileSync(join(w.accts[0].dir, 'dev-batch-usage.json'),
    JSON.stringify({ five_hour: { used_percentage: 72, resets_at: reset / 1000 }, seven_day: { used_percentage: 10 } }));
  usageUntil(T(10, 10));

  const first = w.tick(T(10));
  assert.deepEqual(first.events.filter((e) => ['accounts-at-cap', 'launch'].includes(e.type)).map((e) => e.type), ['accounts-at-cap', 'launch']);
  assert.deepEqual(first.launched, ['er-i42a']);
  const retry = w.tick(T(10, 5));
  assert.deepEqual(retry.launched, []);
  assert.equal(w.pending().length, 1, 'the same deferred review should still have one pending judgment');
  const [judgment] = w.pending();
  assert.match(judgment.detail, /review.*70%/);
  assert.ok(judgment.detail.includes(new Date(T(10, 10)).toISOString()));
  assert.ok(logEvents(w.body).includes(judgment.detail));

  assert.deepEqual(w.tick(T(10, 10)).launched, ['er-pr50']);
  w.issues[42].pr = { number: 51 };
  w.set('er-i42a', 'done');
  usageUntil(T(11));
  assert.deepEqual(w.tick(T(10, 15)).launched, []);
  const native = w.ledger().rows.find((r) => r.issue === 42);
  assert.deepEqual([native.status, native.pr, native.head, native.session, native.next],
    ['reviewing', 51, HEAD.slice(0, 7), null, 'waiting for independent review capacity']);
  assert.equal(w.pending().filter((e) => e.type === 'accounts-at-cap').length, 2);
});

function redeliverAfterClosure(number) {
  const w = world({ rows: [row(1, 41)] });
  w.issues[41] = { refined: true, pr: { number: 50 } };
  assert.deepEqual(w.tick(T(10)).launched, ['er-pr50']);
  w.set('er-pr50', 'stopped');
  assert.deepEqual(w.tick(T(10, 5)).launched, ['er-pr502']);
  w.set('er-pr502', 'stopped');
  w.issues[41].pr.closed = true;
  assert.deepEqual(w.tick(T(10, 10)).launched, ['er-i41a']);

  w.set('er-i41a', 'done');
  if (number === 50) w.issues[41].pr.closed = false;
  else w.issues[41] = { refined: true, mention: w.issues[41].pr, pr: { number } };
  configure(w, { review_usage_cap: '10' });
  assert.deepEqual(w.tick(T(10, 15)).launched, []);
  const [waiting] = w.ledger().rows;
  assert.deepEqual([waiting.status, waiting.pr, waiting.session, waiting.next],
    ['reviewing', number, null, 'waiting for independent review capacity']);
  assert.deepEqual(w.tick(T(10, 20)).events, []);
  assert.deepEqual(w.ledger().rows[0], waiting);

  configure(w, { review_usage_cap: '70' });
  return w;
}

test('a replacement PR waiting for capacity starts review at attempt one after the old PR closed', () => {
  const w = redeliverAfterClosure(51);
  assert.deepEqual(w.tick(T(10, 25)).launched, ['er-pr51']);
  assert.deepEqual(w.sessions().filter((s) => s.stage === 'review').map((s) => [s.pr, s.attempt]), [[50, 1], [50, 2], [51, 1]]);
});

test('a reopened PR starts review at attempt one after fresh delivery and a capacity wait', () => {
  const w = redeliverAfterClosure(50);
  assert.deepEqual(w.tick(T(10, 25)).launched, ['er-pr503']);
  assert.equal(w.sessions().at(-1).attempt, 1);
  w.set('er-pr503', 'stopped');
  assert.deepEqual(w.tick(T(10, 30)).launched, ['er-pr504']);
  assert.equal(w.sessions().at(-1).attempt, 2);
});

test('a reopened PR adopts a live reviewer when capacity returns', () => {
  const w = redeliverAfterClosure(50);
  w.agent('er-pr503', { state: 'working', record: false });
  const result = w.tick(T(10, 25));
  assert.deepEqual(result.launched, []);
  assert.ok(result.events.some((e) => e.type === 'adopt' && e.session === 'er-pr503'));
  assert.equal(w.ledger().rows[0].session, 'er-pr503');
  assert.deepEqual(w.tick(T(10, 30)).launched, []);
});

test('a logged-out account keeps the shared general-cap judgment across a legacy loop restart', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)] });
  w.issues[41] = { pr: { number: 50 } };
  w.issues[42] = { refined: true };
  w.auth[w.accts[0].dir] = ok({ loggedIn: false });
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.deepEqual(w.pending().map((e) => e.type), ['accounts-at-cap']);
  writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ atCap: true }));
  assert.deepEqual(w.tick(T(10, 5)).events, []);
});

test('long-review judgment survives pending and delivered restarts and links the first crossing', async () => {
  const w = reviewWorld({ rounds: 12 });
  w.report(3, 'Ledger: F001 reopens=1 open · F002 reopens=2 resolved', { budget: 8 });
  const first = w.issues[41].pr.reports[0];
  w.report(3, 'Ledger: F001 reopens=9', { phase: 'writer', budget: 8 });
  w.tick(T(11));
  assert.equal(w.ledger().rows[0].reviewProgress, 'round 3/8 · max reopens 2');
  assert.equal(w.pending().length, 1);
  const [event] = w.pending();
  assert.deepEqual([event.type, event.repo, event.task, event.stage, event.detail],
    ['review-long', REPO, 41, 'review', { pr: 50, run: 'example', round: 3, phase: 'review', budget: 8, reopens: 2, url: first.url }]);
  const restart = () => {
    rmSync(join(w.dir, 'loop.json'));
    return w.tick(T(11, 5));
  };
  assert.deepEqual(restart().events, []);
  w.report(8, 'Ledger: F001 reopens=1 · F002 reopens=2', { phase: 'final-review', budget: 8 });
  w.tick(T(11, 6));
  assert.equal(w.ledger().rows[0].reviewProgress, 'round 8/8 · max reopens 2');
  assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events, [event]);
  restart();
  assert.deepEqual(w.pending(), []);
  w.report(5, 'Ledger: F003 reopens=2', { run: 'another' });
  w.tick(T(11, 10));
  assert.equal(w.pending().length, 1);
  assert.equal(w.pending()[0].detail.run, 'another');
  assert.equal(w.events().filter((e) => e.type === 'review-long').length, 2);
});

test('review replacement waits for headroom and a successful stop before taking the released slot', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', session: 'er-pr50', pr: 50 })], accounts: ['A1', 'A2', 'A3'], cap: 1 });
  w.issues[41] = { pr: { number: 50 }, labels: ['slot:reviews'] };
  const id = w.agent('er-pr50', { state: 'blocked', stage: 'review', issue: 41, pr: 50 });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
  const set = w.ctx(T(10)).settings;
  writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...set, review_usage_cap: 70, slots: [{ name: 'reviews', count: 1, stages: ['review'] }] }));
  w.auth[w.accts[2].dir] = ok({ loggedIn: true, apiProvider: 'metered' });
  const snapshot = (pct) => writeFileSync(join(w.accts[1].dir, 'dev-batch-usage.json'),
    JSON.stringify({ five_hour: { used_percentage: 69 }, seven_day: { used_percentage: pct } }));
  snapshot(70);
  const deferred = w.tick(T(12));
  assert.deepEqual([deferred.launched, deferred.stopped], [[], []]);
  assert.ok(w.pending().some((e) => e.type === 'accounts-at-cap'));
  snapshot(69);
  w.stopFails = true;
  assert.deepEqual(w.tick(T(12, 5)).launched, []);
  assert.ok(w.events().some((e) => e.type === 'stop-failed'));
  w.stopFails = false;
  const replaced = w.tick(T(12, 10));
  assert.deepEqual([replaced.stopped, replaced.launched], [['er-pr50'], ['er-pr502']]);
  const session = w.sessions().at(-1);
  assert.deepEqual([session.account, session.slots, session.rounds], ['A2', ['reviews'], 10]);
  assert.ok(session.runId && w.launches()[0].args.at(-2).includes(session.runId));
});
const question41 = () => ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T10:30:00Z');

const pick = (r) => Object.fromEntries(['n', 'repo', 'issue', 'deps', 'batch', 'status', 'held', 'pr', 'head', 'reviewProgress', 'session', 'next'].map((key) => [key, r[key]]));
function checkTick(w, now, rows, { wrote = true, launched = [], stopped = [], events = [], judgments = [], adopted, allowStageDone = false } = {}) {
  const before = w.events().length;
  const pending = w.pending();
  const result = adopted === undefined ? w.tick(now) : reconcile(w.ctx(now));
  const parsed = w.ledger().rows;
  assert.equal(parsed.length, rows.length);
  assert.deepEqual(parsed.map(pick), rows.map(pick));
  assert.deepEqual([result.wrote, result.launched, result.stopped], [wrote, launched, stopped]);
  if (adopted !== undefined) assert.deepEqual([result.adopted, result.unknown], [adopted, []]);
  const appended = w.events().slice(before).map((e) => e.type);
  const types = allowStageDone ? appended.filter((type) => type !== 'stage-done') : appended;
  assert.deepEqual(types.sort(), [...events, ...(wrote ? ['ledger-write'] : [])].sort());
  const after = w.pending();
  assert.deepEqual(after.slice(0, pending.length), pending);
  assert.deepEqual(after.slice(pending.length).map(e => e.type), judgments);
}

const blocked55 = row(1, 41, { status: 'blocked', pr: 55, head: 'bbbbbbb', session: 'er-pr55', next: 'er-pr55 needs input' });
const reviewing55 = { ...blocked55, status: 'reviewing', head: head55.slice(0, 7), reviewProgress: 'round 2/? · max reopens unknown', next: '' };
function needsInputWorld(state = 'working') {
  const w = world({ rows: [blocked55] });
  w.issues[41] = { refined: true, comments: [], pr: { number: 55, head: head55, reports: [
    roundReport(REPO, 55, 1, 10), roundReport(REPO, 55, 2, 40),
  ] } };
  w.agent('er-pr55', { state, stage: 'review', issue: 41, pr: 55 });
  return w;
}

test('#127 AC-2 case 1: the resumed review writes its new head and latest round together', () => {
  checkTick(needsInputWorld(), T(11), [reviewing55]);
});

test('#127 AC-2 case 2: the second tick leaves the resumed review alone', () => {
  const w = needsInputWorld();
  checkTick(w, T(11), [reviewing55]);
  checkTick(w, T(11, 1), [reviewing55], { wrote: false });
});

test('#127 AC-2 case 3: takeover keeps the recorded resumed review', () => {
  const w = needsInputWorld();
  checkTick(w, T(11), [reviewing55]);
  checkTick(w, T(11, 1), [reviewing55], { adopted: [], wrote: false });
});

test('#127 AC-2 case 4: later activity cannot clear a session still listed blocked', () => {
  const w = needsInputWorld('blocked');
  w.issues[41].pr.reports.push(roundReport(REPO, 55, 3, 45));
  w.issues[41].comments.push({ ...ask('New activity.', '2026-11-19T10:50:00Z'), authorAssociation: 'NONE', author: { login: 'other-dev' } });
  const rows = [{ ...blocked55, head: head55.slice(0, 7), reviewProgress: 'round 3/? · max reopens unknown' }];
  checkTick(w, T(11), rows);
  checkTick(w, T(11, 1), rows, { wrote: false });
  assert.deepEqual(w.pending(), []);
});

test('#127 AC-2 case 5: the resumed review ends with one owner question and one stop', () => {
  const w = needsInputWorld();
  checkTick(w, T(11), [reviewing55]);
  const q = question41();
  w.issues[41].comments.push(q);
  w.set('er-pr55', 'done');
  const rows = [{ ...reviewing55, status: 'owner', next: `[decision on #41](${q.url})` }];
  checkTick(w, T(11, 1), rows, { stopped: ['er-pr55'], events: ['stop', 'owner-question'], judgments: ['owner-question'] });
  checkTick(w, T(11, 2), rows, { wrote: false });
});

const sourceHold = row2(2, REPO, 7, { status: 'hold' });
const dependent = row2(3, REPO, 9, { status: 'waiting', deps: [lib(7)], batch: 2 });
const libReview = row2(1, LIB, 7, { status: 'reviewing', held: true, pr: 20, head: head20.slice(0, 7) });
const openDependencyRows = [libReview, sourceHold, dependent];
const mergedDependencyRows = [{ ...libReview, status: 'merging', next: 'merged; waiting for the issue to close' }, sourceHold, dependent];
const completedDependencyRows = [
  row2(1, LIB, 7, { status: 'merged', pr: 20, head: head20.slice(0, 7) }), sourceHold,
  { ...dependent, status: 'refining', session: 'er-i9r' },
];
function heldDependencyWorld() {
  const w = v2world([row2(1, LIB, 7, { status: 'hold', pr: 20 }), sourceHold, dependent]);
  w.issues[lib(7)] = { mention: { number: 20, author: 'other-dev', head: head20 } };
  w.issues[7] = { pr: { number: 20 } };
  return w;
}

const dependencySteps = [
  (w) => checkTick(w, T(11), openDependencyRows),
  (w) => {
    w.issues[lib(7)].mention.merged = true;
    checkTick(w, T(11, 10), mergedDependencyRows, { allowStageDone: true });
  },
  (w) => {
    w.issues[lib(7)].closed = 'COMPLETED';
    checkTick(w, T(11, 20), completedDependencyRows, { launched: ['er-i9r'], events: ['launch'], allowStageDone: true });
  },
];

for (const [i, name] of [
  '#127 AC-5 case 1: only the held row with the recorded cross-reference shows review',
  '#127 AC-5 case 2: the merged cross-reference waits for its own issue',
  '#127 AC-5 case 3: issue completion releases the dependent in the same tick',
].entries()) {
  test(name, () => {
    const w = heldDependencyWorld();
    for (const step of dependencySteps.slice(0, i + 1)) step(w);
  });
}

test('#127 AC-5 case 4: repeating each dependency transition leaves the ledger and events alone', () => {
  const w = heldDependencyWorld();
  const rows = [openDependencyRows, mergedDependencyRows, completedDependencyRows];
  for (const [i, step] of dependencySteps.entries()) {
    step(w);
    checkTick(w, T(11, i * 10 + 1), rows[i], { wrote: false });
  }
});

function forgetRowsAndSessions(w) {
  rmSync(join(w.dir, 'ledger.last.md'));
  rmSync(join(w.dir, 'sessions.json'));
}

test('#127 AC-5 case 5: takeover preserves an open or merged held cross-reference after a rebuild', () => {
  for (const [i, rows] of [openDependencyRows, mergedDependencyRows].entries()) {
    const w = heldDependencyWorld();
    for (const step of dependencySteps.slice(0, i + 1)) step(w);
    checkTick(w, T(11, 21), rows, { adopted: [], wrote: false });
    forgetRowsAndSessions(w);
    checkTick(w, T(11, 22), rows, { adopted: [], wrote: true });
  }
});

const botReview = row2(1, LIB, 7, {
  status: 'reviewing', held: true, pr: 21, head: head21.slice(0, 7), session: 'el-pr21', reviewProgress: 'round 1/? · max reopens unknown',
});
const libComment = (body, at) => {
  const c = ask(body, at);
  return { ...c, url: `https://github.com/${LIB}/issues/7#issuecomment-${c.databaseId}` };
};
const botQuestion = libComment('<!-- dev-batch:owner issue=7 -->\nWhich format?', '2026-11-19T10:30:00Z');
const botDecision = { ...botReview, status: 'owner', next: `[decision on ${lib(7)}](${botQuestion.url})` };
function heldBotWorld() {
  const w = v2world([row2(1, LIB, 7, { status: 'hold', pr: 21, session: 'el-pr21' })]);
  w.issues[lib(7)] = { comments: [], pr: { number: 21, author: 'example-bot[bot]', head: head21, reports: [roundReport(LIB, 21, 1, 10)] } };
  w.agent('el-pr21', { state: 'working', stage: 'review', issue: 7, repo: LIB, pr: 21 });
  return w;
}

const botSteps = [
  (w) => checkTick(w, T(10, 20), [botReview]),
  (w) => {
    w.issues[lib(7)].comments.push(botQuestion);
    w.set('el-pr21', 'done');
    checkTick(w, T(10, 35), [botDecision], { events: ['owner-question'] });
    assert.deepEqual(w.claudeCalls.filter((c) => c.args[0] === 'stop'), []);
  },
  (w) => {
    w.issues[lib(7)].comments.push(libComment('Use CSV.', '2026-11-19T10:40:00Z'));
    checkTick(w, T(10, 45), [botReview]);
    assert.deepEqual(w.pending().filter((e) => e.type === 'owner-reply'), []);
  },
  (w) => {
    // The final round-one report now supplies the approval at this head.
    Object.assign(w.issues[lib(7)].pr, { approved: true, reports: [] });
    checkTick(w, T(10, 55), [botReview], { wrote: false });
    assert.equal(existsSync(lockOf(w, LIB)), false);
  },
];

for (const [i, name] of [
  '#127 AC-6 case 1: a held bot PR shows its head and round and keeps its review session',
  '#127 AC-6 case 2: the held decision raises one question and keeps its idle asker',
  '#127 AC-6 case 3: the owner answer restores held review progress without a judgment',
  '#127 AC-6 case 4: approval of the held bot PR takes no merge lock',
].entries()) {
  test(name, () => {
    const w = heldBotWorld();
    for (const step of botSteps.slice(0, i + 1)) step(w);
  });
}

test('a question first seen on manual hold is delivered once on release', async () => {
  const w = heldBotWorld();
  botSteps[0](w);
  botSteps[1](w);
  assert.deepEqual(w.pending(), []);
  w.edit(l => { l.rows[0].status = 'queued'; delete l.rows[0].held; });
  w.tick(T(10, 40));
  const { events } = await wait(w.dir, { timeoutSeconds: 0 });
  assert.deepEqual(events?.map(e => [e.type, e.repo, e.task]), [['owner-question', LIB, 7]]);
  assert.ok(events[0].detail.includes(botQuestion.url));
  w.tick(T(10, 45));
  assert.deepEqual(w.pending(), []);
});

test('#127 AC-6 case 5: the next tick at each held review transition is silent', () => {
  const w = heldBotWorld();
  const repeats = [[21, botReview], [36, botDecision], [46, botReview], [56, botReview]];
  for (const [i, step] of botSteps.entries()) {
    step(w);
    const [minute, expected] = repeats[i];
    checkTick(w, T(10, minute), [expected], { wrote: false });
  }
});

test('#127 AC-6 case 6: rebuild adopts the held review session only while the row shows review', () => {
  for (const [i, expected] of [botReview, botDecision].entries()) {
    const w = heldBotWorld();
    for (const step of botSteps.slice(0, i + 1)) step(w);
    checkTick(w, T(11), [expected], { adopted: [], wrote: false });
    forgetRowsAndSessions(w);
    checkTick(w, T(11, 1), [expected], { adopted: i === 0 ? ['el-pr21'] : [], wrote: true });
  }
});

test('#127 AC-7 case 1: a new head, report and agent or untrusted comments cannot answer a decision', () => {
  const q = question41();
  const owner = row(1, 41, { status: 'owner', pr: 55, head: 'aaaaaaa', next: `[decision on #41](${q.url})` });
  const w = world({ rows: [owner] });
  w.issues[41] = { refined: true, pr: { number: 55, head: head55, reports: [roundReport(REPO, 55, 2, 40)] }, comments: [
    q,
    { ...ask('Use CSV.', '2026-11-19T10:45:00Z'), authorAssociation: 'NONE', author: { login: 'other-dev' } },
    ask('<!-- dev-review-pr: RUN2 round=2 phase=review -->\nReview update.', '2026-11-19T10:50:00Z'),
  ] };
  checkTick(w, T(11), [{ ...owner, head: head55.slice(0, 7), reviewProgress: 'round 2/? · max reopens unknown' }]);
  assert.deepEqual(w.pending().filter((e) => e.type === 'owner-reply'), []);
});

test('#127 AC-7 case 2: holding a review suppresses a retry until the owner releases it', () => {
  const review = row(1, 41, { status: 'reviewing', pr: 55, head: 'aaaaaaa', session: 'er-pr55' });
  const w = world({ rows: [review] });
  w.issues[41] = { refined: true, pr: { number: 55 } };
  w.agent('er-pr55', { state: 'working', stage: 'review', issue: 41, pr: 55 });
  w.edit((l) => { l.rows[0].status = 'hold'; });
  const held = [{ ...review, held: true }];
  checkTick(w, T(11), held, { events: ['owner-edit'] });
  const editDetails = () => w.events().filter((e) => e.type === 'owner-edit').map((e) => e.detail);
  assert.deepEqual(editDetails(), ['hold #41']);
  w.set('er-pr55', 'done');
  checkTick(w, T(11, 5), held, { wrote: false });

  w.edit((l) => { l.rows[0].status = 'queued'; delete l.rows[0].held; });
  const before = w.events().length;
  const released = w.tick(T(11, 10));
  assert.equal(released.launched.length, 1);
  const [name] = released.launched;
  assert.match(name, /^er-pr55/);
  assert.equal(w.sessions().find((s) => s.name === name).stage, 'review');
  assert.deepEqual([released.wrote, released.stopped, w.ledger().rows], [true, [], [{ ...review, session: name }]]);
  assert.deepEqual(w.events().slice(before).map((e) => e.type).sort(), ['launch', 'ledger-write', 'owner-edit']);
  assert.deepEqual(editDetails(), ['hold #41', 'release #41']);
  assert.deepEqual(w.pending(), []);
});

test('#127 AC-7 case 3: held and resumed progress still update when authorization is removed', () => {
  for (const [make, rows] of [[heldDependencyWorld, openDependencyRows], [needsInputWorld, [reviewing55]]]) {
    const w = make();
    w.edit((l) => { l.authorization = null; });
    checkTick(w, T(11), rows, { events: ['owner-edit'] });
    assert.deepEqual(w.events().filter((e) => e.type === 'authorization-missing'), []);
    assert.deepEqual(w.pending(), []);
  }
});

const issueHold = (n) => `issue ${REPO}#${n}`;
const prHold = (n) => `PR ${REPO}#${n}`;

test('a PR label pins the recorded PR and its own review progress across ticks', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 51, head: BASE.slice(0, 7) })] });
  const report = roundReport(REPO, 51, 3, 5);
  report.body += '\n## Review — 3 / 8\nLedger: F001 reopens=2';
  w.issues[41] = {
    mention: { number: 51, author: 'other-dev', head: BASE, reports: [report] },
    pr: { number: 50, reports: [roundReport(REPO, 50, 6, 10)] },
  };
  w.onLabels = (_repo, n) => ok([n === 51 ? [{ name: 'hold' }] : []]);
  assert.deepEqual(w.tick(T(11)).launched, []);
  const [held] = w.ledger().rows;
  assert.deepEqual([held.pr, held.head, held.reviewProgress, held.labelHolds, held.next],
    [51, BASE.slice(0, 7), 'round 3/8 · max reopens 2', [prHold(51)], 'awaiting review of PR #50']);
  assert.deepEqual(w.pending(), []);
  delete w.onLabels;
  w.issues[41].mention.labels = ['hold'];
  assert.deepEqual(w.tick(T(11, 5)).events, []);
  w.issues[41].mention.labels = [];
  assert.deepEqual(w.tick(T(11, 10)).launched, ['er-pr50']);
  assert.equal(w.ledger().rows[0].pr, 50);
});

test('a late review hold preserves the limited worker and the outstanding headroom judgment', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' })], accounts: ['A1', 'A2'], cap: 1 });
  const id = w.agent('er-pr50', { state: 'blocked', stage: 'review', issue: 41, pr: 50 });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
  w.issues[41] = { pr: { number: 50, reports: [roundReport(REPO, 50, 5, 5)] } };
  configure(w, { review_usage_cap: '70' });
  const usage = (pct) => writeFileSync(join(w.accts[1].dir, 'dev-batch-usage.json'),
    JSON.stringify({ five_hour: { used_percentage: 10 }, seven_day: { used_percentage: pct } }));
  usage(70);
  assert.deepEqual(w.tick(T(11)).launched, []);
  const notices = w.pending();
  assert.deepEqual(notices.map((e) => e.type).sort(), ['accounts-at-cap', 'review-long']);

  usage(69);
  w.onLabels = (_repo, n) => ok([n === 50 ? [{ name: 'hold' }] : []]);
  const held = w.tick(T(11, 5));
  assert.deepEqual([held.launched, held.stopped], [[], []]);
  assert.deepEqual(w.sessions().map((s) => [s.id, s.state]), [[id, 'limited']]);
  const [r] = w.ledger().rows;
  assert.deepEqual([r.labelHolds, r.reviewProgress], [[prHold(50)], 'round 5/? · max reopens unknown']);

  delete w.onLabels;
  usage(70);
  assert.deepEqual(w.tick(T(11, 10)).launched, []);
  assert.deepEqual(w.pending(), notices);
  usage(69);
  const released = w.tick(T(11, 15));
  assert.deepEqual([released.stopped, released.launched], [['er-pr50'], ['er-pr502']]);
  assert.deepEqual([w.sessions().at(-1).account, w.ledger().rows[0].reviewProgress], ['A2', undefined]);
  assert.deepEqual(w.tick(T(11, 20)).events, []);
});

test('#74 AC-1 queued and ready issues, a new task PR and an unrelated reference', () => {
  const w = world({ rows: [41, 42, 43, 44].map((n, i) => row(i + 1, n)) });
  w.issues[41] = { labels: ['hold'] };
  w.issues[42] = { refined: true, labels: ['hold'] };
  w.issues[43] = { refined: true, pr: { number: 50, labels: ['hold'] } };
  w.issues[44] = { mention: { number: 51, labels: ['hold'] } };
  assert.deepEqual(w.tick(T(10)).launched, ['er-i44r']);
  assert.deepEqual(w.ledger().rows.map((r) => [r.issue, r.pr, r.labelHolds]), [
    [41, null, [issueHold(41)]], [42, null, [issueHold(42)]], [43, 50, [prHold(50)]], [44, null, undefined],
  ]);
  w.issues[43].pr.approved = true;
  assert.deepEqual(w.tick(T(10, 5)).launched, []);
  assert.match(w.queries.at(-1), /pr_50: pullRequest\(number: 50\)/);
  assert.equal(existsSync(w.lock), false);
  assert.deepEqual(w.launches().map(nameOf), ['er-i44r']);
});

test('#74 AC-1 a recorded PR outside the references holds dispatch without granting review authority', () => {
  const w = world({ rows: [row(1, 41, { pr: 51 })] });
  w.prs[`${REPO}#51`] = issueNode(41, { pr: { number: 51, labels: ['hold'] } }).closedByPullRequestsReferences.nodes[0];
  w.issues[41] = { pr: { number: 50 } };
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.deepEqual([w.ledger().rows[0].pr, w.ledger().rows[0].labelHolds], [51, [prHold(51)]]);
  assert.deepEqual(w.tick(T(11)).launched, []);
  w.prs[`${REPO}#51`].labels = { nodes: [], totalCount: 0 };
  assert.deepEqual(w.tick(T(12)).launched, ['er-pr50']);
  assert.deepEqual(w.launches().map(nameOf), ['er-pr50']);
});

test('#74 AC-1 an imported PR keeps its original line and inspection note through label removal', () => {
  const w = world({ rows: [row(1, 41)], render: (l) => renderLedger(l).replace('#41 Task 41', 'PR #50 Inspect') });
  const original = w.body.split('\n').find((line) => line.includes('PR #50 Inspect'));
  const pr = issueNode(41, { pr: { number: 50, labels: ['hold'] } }).closedByPullRequestsReferences.nodes[0];
  const clear = { ...pr, labels: { nodes: [], totalCount: 0 } };
  for (const observed of [pr, null, pr, clear]) {
    w.prs[`${REPO}#50`] = observed;
    const tick = reconcile(w.ctx(T(10)));
    assert.ok(!tick.githubDown);
    assert.deepEqual(tick.launched, []);
    const [inspected] = w.ledger().preserved;
    assert.deepEqual([inspected.line, inspected.labelHolds], [original, observed === clear ? undefined : [prHold(50)]]);
    assert.match(w.body, /- Inspect row 1: unreadable task cell \(pull request\)/);
    assert.deepEqual(w.ledger().rows, []);
    assert.match(w.queries.at(-1), /pr_50: pullRequest\(number: 50\)/);
  }
  assert.equal(w.launches().length, 0);
});

test('#74 AC-2 and AC-4 a working or unknown implementation holds its slot until the PR checkpoint', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], cap: 1 });
  configure(w, { slots: 'e2e=1:implement' });
  w.issues[41] = { refined: true, labels: ['slot:e2e'] };
  w.issues[42] = { refined: true, labels: ['slot:e2e'] };
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41a']);
  const [first] = w.sessions();
  w.issues[41].labels.push('hold');
  w.issues[41].pr = { number: 50 };
  for (const state of ['working', 'unknown']) {
    if (state === 'unknown') w.unreadable.add(w.accts[0].dir);
    const poll = w.tick(T(10, 5));
    assert.deepEqual([poll.launched, poll.stopped], [[], []]);
    assert.deepEqual(w.sessions().map((s) => [s.id, s.state, s.slots]), [[first.id, state, ['e2e']]]);
  }
  w.unreadable.clear();
  w.set(first.name, 'done');
  const checkpoint = w.tick(T(10, 10));
  assert.deepEqual([checkpoint.stopped, checkpoint.launched], [[first.name], ['er-i42a']]);
  const [finished, working] = w.sessions();
  assert.deepEqual([finished.id, finished.sessionId, finished.attempt, finished.state], [first.id, `session-${first.id}`, 1, 'stopped']);
  assert.deepEqual([working.name, working.state, working.slots], ['er-i42a', 'working', ['e2e']]);
  const [held] = w.ledger().rows;
  assert.deepEqual([held.pr, held.head, held.session, held.labelHolds], [50, HEAD.slice(0, 7), first.name, [issueHold(41)]]);
  w.issues[41].labels = [];
  assert.deepEqual(w.tick(T(10, 15)).launched, []);
  w.issues[42].pr = { number: 52, labels: ['hold'] };
  w.set(working.name, 'done');
  assert.deepEqual(w.tick(T(10, 20)).launched, ['er-pr50']);
  assert.deepEqual(w.tick(T(10, 25)).launched, []);
  assert.deepEqual(w.launches().map(nameOf), ['er-i41a', 'er-i42a', 'er-pr50']);
  assert.deepEqual(w.sessions()[0], finished);
});

test('#74 AC-2 refinement verdict and approval at the reviewed head survive their held checkpoints', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)] });
  w.issues[42] = { pr: { number: 50 } };
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r', 'er-pr50']);
  w.issues[41] = { refined: true, labels: ['hold'] };
  Object.assign(w.issues[42].pr, { approved: true, labels: ['hold'] });
  for (const s of w.sessions()) w.set(s.name, 'done');
  const done = w.tick(T(10, 5));
  assert.deepEqual([done.stopped, done.launched], [['er-i41r', 'er-pr50'], []]);
  assert.deepEqual(w.ledger().rows.map((r) => [r.session, r.next, r.labelHolds]), [
    ['er-i41r', 'ready verdict for revision 1', [issueHold(41)]], ['er-pr50', `approval at ${HEAD}`, [prHold(50)]],
  ]);
  assert.equal(existsSync(w.lock), false);
  assert.deepEqual(w.launches().map(nameOf), ['er-i41r', 'er-pr50']);
});

test('#74 AC-3 two label sources round-trip and release independently of a pending dependency', () => {
  const w = world({ rows: [row(1, 41, { deps: [42], pr: 50 }), row(2, 42, { status: 'hold' })] });
  w.issues[41] = { labels: ['hold'], pr: { number: 50, labels: [] } };
  const first = w.issues[41];
  for (const [issueLabels, prLabels, reasons] of [
    [['hold'], [], [issueHold(41)]], [['hold'], ['hold'], [issueHold(41), prHold(50)]],
    [[], ['hold'], [prHold(50)]], [[], [], undefined],
  ]) {
    first.labels = issueLabels;
    first.pr.labels = prLabels;
    assert.deepEqual(w.tick(T(10)).launched, []);
    const before = w.body;
    assert.deepEqual(w.ledger().rows[0].labelHolds, reasons);
    assert.deepEqual(w.tick(T(10)).launched, []);
    assert.equal(w.body, before);
  }
  assert.equal(w.ledger().rows[0].status, 'waiting');
  w.edit((l) => { l.rows[0].deps = []; });
  assert.deepEqual(w.tick(T(10, 5)).launched, ['er-pr50']);
});

test('#74 AC-3 the owner can set and release a manual hold in either order with the issue label', () => {
  for (const manualFirst of [true, false]) {
    const w = world({ rows: [row(1, 41)] });
    w.issues[41] = { labels: [] };
    const manual = (on) => w.edit((l) => { l.rows[0].status = on ? 'hold' : 'queued'; });
    const label = (on) => { w.issues[41].labels = on ? ['hold'] : []; };
    const [one, two] = manualFirst ? [manual, label] : [label, manual];
    one(true); w.tick(T(10));
    two(true); w.tick(T(11));
    assert.deepEqual([w.status()[41], w.ledger().rows[0].labelHolds], ['hold', [issueHold(41)]]);
    one(false); w.tick(T(12));
    assert.deepEqual([w.status()[41], w.ledger().rows[0].labelHolds], manualFirst ? ['queued', [issueHold(41)]] : ['hold', undefined]);
    assert.equal(w.launches().length, 0);
    two(false);
    assert.deepEqual(w.tick(T(13)).launched, ['er-i41r']);
  }
});

test('#74 AC-4 a held retry preserves the ended attempt across ticks and takeover', () => {
  const w = world({ rows: [row(1, 41)] });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  const [original] = w.sessions();
  w.set(original.name, 'stopped');
  w.issues[41] = { labels: ['hold'] };
  for (const poll of [() => w.tick(T(11)), () => w.tick(T(12)), () => reconcile(w.ctx(T(13)))]) {
    const result = poll();
    assert.deepEqual([result.launched, result.stopped], [[], []]);
    assert.deepEqual(w.sessions().map((s) => [s.name, s.id, s.attempt, s.state]), [[original.name, original.id, 1, 'stopped']]);
    assert.deepEqual(w.ledger().rows[0].labelHolds, [issueHold(41)]);
  }
  w.issues[41].labels = [];
  assert.deepEqual(w.tick(T(14)).launched, ['er-i41r2']);
  assert.equal(w.sessions()[1].attempt, 2);
});

function heldCodexHandoff() {
  const name = 'er-i41a';
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: name })] });
  w.issues[41] = { refined: true, labels: ['hold'] };
  const id = '10000000-0000-4000-a000-000000000001';
  const rec = { name, id, stage: 'implement', transport: 'codex', issue: 41, repo: REPO, account: null,
    attempt: 1, startedAt: new Date(T(10)).toISOString(), worktree: join(w.root, 'task'), commentId: 1, revision: 1 };
  mkdirSync(rec.worktree);
  writeFileSync(join(rec.worktree, 'change.txt'), 'pending task edit\n');
  mkdirSync(join(w.dir, 'codex'));
  writeFileSync(join(w.dir, 'codex', id + '.json'), JSON.stringify({ id, attempt: rec, endedAt: new Date(T(11)).toISOString(),
    exitCode: 0, handoff: true, sessionId: 'fixture-thread' }));
  return { w, rec, checkpoint: `coordinator PR handoff for ${name}` };
}

function deliveredCodexHandoff() {
  const { w, checkpoint } = heldCodexHandoff();
  w.issues[41].labels = [];
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.equal(w.ledger().rows[0].next, checkpoint);
  assert.deepEqual(w.pending().map((e) => e.type), ['implement-handoff']);
  w.issues[41].pr = { number: 50 };
  return w;
}

function redeliverArchivedHandoff(number) {
  const w = deliveredCodexHandoff();
  assert.deepEqual(w.tick(T(11, 5)).launched, ['er-pr50']);
  const records = w.sessions();
  Object.assign(records[0], { managedThread: true, named: true, archived: true });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(records));
  w.set('er-pr50', 'stopped');
  assert.deepEqual(w.tick(T(11, 10)).launched, ['er-pr502']);
  w.set('er-pr502', 'stopped');
  w.issues[41].pr.closed = true;
  assert.deepEqual(w.tick(T(11, 15)).launched, []);
  assert.equal(w.ledger().rows[0].next, 'coordinator PR handoff for er-i41a');
  assert.deepEqual(w.sessions().map((s) => [s.stage, s.attempt]), [['implement', 1], ['review', 1], ['review', 2]]);

  if (number === 50) w.issues[41].pr.closed = false;
  else w.issues[41] = { refined: true, mention: w.issues[41].pr, pr: { number } };
  configure(w, { review_usage_cap: '10' });
  assert.deepEqual(w.tick(T(11, 20)).launched, []);
  const [waiting] = w.ledger().rows;
  assert.deepEqual([waiting.status, waiting.pr, waiting.session, waiting.next],
    ['reviewing', number, null, 'waiting for independent review capacity']);
  return w;
}

for (const [number, kind] of [[51, 'replacement'], [50, 'reopened']]) {
  test(`an owner question during the capacity wait stops review of a ${kind} PR from an archived Codex handoff`, () => {
    const w = redeliverArchivedHandoff(number);
    const q = ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T11:22:00Z');
    w.issues[41].comments = [q];
    configure(w, { review_usage_cap: '70' });
    const owner = row(1, 41, { status: 'owner', pr: number, head: HEAD.slice(0, 7), next: `[decision on #41](${q.url})` });
    checkTick(w, T(11, 25), [owner], { events: ['owner-question'], judgments: ['owner-question'] });
    checkTick(w, T(11, 30), [owner], { wrote: false });
    assert.equal(w.launches().length, 2);
  });

  test(`a ${kind} PR from an archived Codex handoff starts at attempt one and keeps its retry after a wait`, () => {
    const w = redeliverArchivedHandoff(number);
    assert.deepEqual(w.tick(T(11, 25)).events, []);
    configure(w, { review_usage_cap: '70' });
    const name = number === 50 ? 'er-pr503' : 'er-pr51';
    assert.deepEqual(w.tick(T(11, 30)).launched, [name]);
    assert.equal(w.sessions().at(-1).attempt, 1);

    w.set(name, 'stopped');
    configure(w, { review_usage_cap: '10' });
    assert.deepEqual(w.tick(T(11, 35)).launched, []);
    assert.equal(w.ledger().rows[0].session, name);
    configure(w, { review_usage_cap: '70' });
    assert.deepEqual(w.tick(T(11, 40)).launched, [number === 50 ? 'er-pr504' : 'er-pr512']);
    assert.equal(w.sessions().at(-1).attempt, 2);
  });
}

function assertReviewLaunched(w, result) {
  assert.deepEqual(result.launched, ['er-pr50']);
  assert.equal(result.events.some((e) => e.type === 'implement-handoff' || e.type === 'accounts-at-cap'), false);
  assert.deepEqual(w.launches().map((c) => c.args.at(-1)), ['/dev-review-pr pr=50 10 codex claude']);
  const reviews = w.sessions().filter((s) => s.stage === 'review');
  assert.deepEqual(reviews.map((s) => [s.pr, s.name, s.state]), [[50, 'er-pr50', 'working']]);
  const [r] = w.ledger().rows;
  assert.deepEqual([r.status, r.pr, r.head, r.session, r.next], ['reviewing', 50, HEAD.slice(0, 7), reviews[0].name, '']);
}

test('a delivered Codex handoff waits once for review capacity and launches one reviewer on recovery', () => {
  const w = deliveredCodexHandoff();
  const usage = (pct) => writeFileSync(join(w.accts[0].dir, 'dev-batch-usage.json'),
    JSON.stringify({ five_hour: { used_percentage: 10 }, seven_day: { used_percentage: pct } }));
  usage(98);
  const first = w.tick(T(11, 5));
  const [waiting] = w.ledger().rows;
  assert.deepEqual([waiting.status, waiting.pr, waiting.head, waiting.session, waiting.next],
    ['reviewing', 50, HEAD.slice(0, 7), null, 'waiting for independent review capacity']);
  assert.deepEqual(first.launched, []);
  assert.deepEqual(first.events.map((e) => e.type).filter((type) => ['implement-handoff', 'accounts-at-cap'].includes(type)), ['accounts-at-cap']);

  const repeat = w.tick(T(11, 10));
  assert.deepEqual(w.ledger().rows[0], waiting);
  assert.deepEqual(repeat.launched, []);
  assert.deepEqual(repeat.events, []);
  assert.deepEqual(w.launches(), []);
  assert.deepEqual(w.pending().map((e) => e.type).sort(), ['accounts-at-cap', 'implement-handoff']);

  usage(10);
  assertReviewLaunched(w, w.tick(T(11, 15)));
  assert.deepEqual(w.tick(T(11, 20)).launched, []);
  assert.deepEqual(w.sessions().map((s) => [s.name, s.state]), [['er-i41a', 'stopped'], ['er-pr50', 'working']]);
});

test('an unanswered owner question during the first review capacity wait stops launch on recovery', () => {
  const w = deliveredCodexHandoff();
  configure(w, { review_usage_cap: '10' });
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.equal(w.ledger().rows[0].next, 'waiting for independent review capacity');

  const q = ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T11:07:00Z');
  w.issues[41].comments = [q];
  configure(w, { review_usage_cap: '70' });
  const owner = row(1, 41, { status: 'owner', pr: 50, head: HEAD.slice(0, 7), next: `[decision on #41](${q.url})` });
  checkTick(w, T(11, 10), [owner], { events: ['owner-question'], judgments: ['owner-question'] });
  checkTick(w, T(11, 15), [owner], { wrote: false });
  assert.deepEqual(w.launches(), []);
});

test('a delivered Codex handoff launches review immediately with eligible usage', () => {
  const w = deliveredCodexHandoff();
  assertReviewLaunched(w, w.tick(T(11, 5)));
});

test('#74 AC-4 takeover defers the saved Codex PR handoff and reconciles an existing PR on release', () => {
  for (const existingPr of [false, true]) {
    const { w, rec, checkpoint } = heldCodexHandoff();
    const assertSavedAttempt = () => {
      const attempts = w.sessions().filter((s) => s.stage === 'implement');
      assert.deepEqual(attempts.map((s) => [s.id, s.attempt, s.worktree, s.sessionId, s.exitCode, s.handoff]),
        [[rec.id, 1, rec.worktree, 'fixture-thread', 0, true]]);
      assert.equal(readFileSync(join(attempts[0].worktree, 'change.txt'), 'utf8'), 'pending task edit\n');
    };
    const handover = w.ctx(T(12));
    handover.settings.paused = 'handover';
    for (const poll of [() => w.tick(T(11)), () => tick(handover), () => {
      rmSync(join(w.dir, 'sessions.json')); // recover the ended attempt from its journal on takeover
      return reconcile(w.ctx(T(13)));
    }]) {
      const result = poll();
      assert.deepEqual(result.launched, []);
      assert.deepEqual(w.pending().filter((e) => e.type === 'implement-handoff'), []);
      assert.deepEqual([w.ledger().rows[0].next, w.ledger().rows[0].labelHolds], [checkpoint, [issueHold(41)]]);
      assertSavedAttempt();
    }
    if (existingPr) {
      w.issues[41].pr = { number: 50 };
      assert.deepEqual(w.tick(T(13, 5)).launched, []);
      assert.equal(w.ledger().rows[0].next, checkpoint);
      assertSavedAttempt();
    }
    w.issues[41].labels = [];
    const released = reconcile(w.ctx(T(14)));
    assert.deepEqual(released.launched, existingPr ? ['er-pr50'] : []);
    assertSavedAttempt();
    assert.deepEqual(w.tick(T(14, 5)).launched, []);
    assertSavedAttempt();
    assert.equal(w.pending().filter((e) => e.type === 'implement-handoff').length, existingPr ? 0 : 1);
  }
});

test('#74 AC-4 clearing the last label while paused queues the saved handoff once after resume', () => {
  for (const paused of [true, 'handover']) {
    const { w, checkpoint } = heldCodexHandoff();
    const handoffs = () => w.pending().filter((e) => e.type === 'implement-handoff');
    assert.deepEqual(w.tick(T(11)).launched, []);
    assert.deepEqual([w.ledger().rows[0].next, w.ledger().rows[0].labelHolds], [checkpoint, [issueHold(41)]]);

    const settingsFile = join(w.dir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    writeFileSync(settingsFile, JSON.stringify({ ...settings, paused }));
    w.issues[41].labels = [];
    for (const now of [T(12), T(12, 5)]) {
      assert.deepEqual(w.tick(now).launched, []);
      const [row] = w.ledger().rows;
      assert.deepEqual([row.next, row.labelHolds], [`${checkpoint} (batch paused)`, undefined]);
      assert.deepEqual(handoffs(), []);
    }

    writeFileSync(settingsFile, JSON.stringify(settings));
    assert.deepEqual(w.tick(T(13)).launched, []);
    assert.equal(w.ledger().rows[0].next, checkpoint);
    const resumed = handoffs();
    assert.deepEqual(resumed.map((e) => [e.task, e.detail]), [[41, `#41: ${checkpoint}`]]);
    assert.deepEqual(w.tick(T(13, 5)).launched, []);
    assert.deepEqual(handoffs(), resumed);
  }
});

test('#74 AC-1 and AC-4 a late PR label or unavailable read prevents a usage-limit replacement and merge lock', () => {
  for (const unavailable of [false, true]) {
    const w = world({ rows: [row(1, 41, { status: 'merging', session: 'er-pr50m', pr: 50 })], accounts: ['A1', 'A2'] });
    w.issues[41] = { pr: { number: 50, approved: true } };
    const id = w.agent('er-pr50m', { stage: 'merge', pr: 50, issue: 41, state: 'blocked' });
    w.logs[id] = "You've hit your limit · resets 6pm";
    const lock = { key: 'i40', issue: 41, id: 'original' };
    writeFileSync(w.lock, JSON.stringify(lock));
    const queried = [];
    w.onLabels = (repo, n) => {
      queried.push([repo, n]);
      return ok(n === 50 ? unavailable ? [null] : [[{ name: 'hold' }]] : [[]]);
    };
    const result = w.tick(T(11));
    assert.deepEqual(queried, [[REPO, 41], [REPO, 50]]);
    assert.deepEqual([result.launched, result.stopped], [[], []]);
    assert.deepEqual(w.sessions().map((s) => [s.id, s.attempt, s.state]), [[id, 1, 'limited']]);
    assert.deepEqual(JSON.parse(readFileSync(w.lock, 'utf8')), lock);
    assert.equal(Boolean(result.githubDown), unavailable);
    if (!unavailable) assert.deepEqual(w.ledger().rows[0].labelHolds, [prHold(50)]);
  }
});

test('#74 AC-1 a numeric ledger target resolved as a PR stays inspection-only', () => {
  const w = world({ rows: [row(1, 41)] });
  const target = { __typename: 'PullRequest', labels: { nodes: [{ name: 'hold' }], totalCount: 1 } };
  w.targets[`${REPO}#41`] = target;
  for (const held of [true, false]) {
    if (!held) target.labels = { nodes: [], totalCount: 0 };
    assert.deepEqual(w.tick(T(10)).launched, []);
    assert.deepEqual([w.ledger().rows[0].labelHolds, w.ledger().rows[0].next], [held ? [prHold(41)] : undefined, 'inspect PR #41 (PR task)']);
  }
});

test('#74 AC-3 released rows compete by current priority, batch and row order', () => {
  const w = world({ rows: [row(1, 41), row(2, 42, { batch: 2 }), row(3, 43), row(4, 44)], cap: 1 });
  for (const n of [41, 42, 43, 44]) w.issues[n] = { labels: ['hold'] };
  assert.deepEqual(w.tick(T(10)).launched, []);
  for (const n of [41, 42, 43, 44]) w.issues[n].labels = n === 41 ? [] : ['P1'];
  assert.deepEqual(w.tick(T(11)).launched, ['er-i43r']);
  assert.deepEqual(w.sessions().map((s) => s.issue), [43]);
});

test('#74 AC-2 a held owner question keeps its link through takeover', () => {
  const w = world({ rows: [row(1, 41)] });
  const [name] = w.tick(T(10)).launched;
  const q = question41();
  w.issues[41] = { labels: ['hold'], comments: [q] };
  w.set(name, 'done');
  const result = w.tick(T(11));
  assert.deepEqual([result.launched, result.stopped], [[], [name]]);
  const [owner] = w.ledger().rows;
  assert.deepEqual([owner.status, owner.labelHolds, owner.next], ['owner', [issueHold(41)], `[decision on #41](${q.url})`]);
  assert.deepEqual(reconcile(w.ctx(T(12))).launched, []);
  assert.deepEqual(w.ledger().rows[0], owner);
  assert.deepEqual(w.pending(), []);
  w.issues[41].labels = [];
  assert.deepEqual(w.tick(T(13)).launched, []);
  assert.equal(w.ledger().rows[0].next, owner.next);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
});

test('#74 AC-1 a second label page holds a ready issue and an incomplete page defers dispatch', () => {
  const w = world({ rows: [row(1, 41)] });
  const first = Array.from({ length: 100 }, (_, i) => ({ name: `label-${i}` }));
  const node = issueNode(41, { refined: true });
  node.labels = { totalCount: 101, nodes: first };
  w.targets[`${REPO}#41`] = node;
  const page = [{ name: 'hold' }];
  const reads = [];
  w.onLabels = (repo, n) => { reads.push([repo, n]); return ok([first, page]); };
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.deepEqual([w.ledger().rows[0].labelHolds, reads], [[issueHold(41)], [[REPO, 41]]]);
  page.pop();
  const unavailable = w.tick(T(11));
  assert.equal(unavailable.githubDown, true);
  assert.deepEqual(w.ledger().rows[0].labelHolds, [issueHold(41)]);
  assert.equal(w.launches().length, 0);
});

test('#74 AC-3 releasing a PR label preserves the batch pause, authorization and repository merge lock', () => {
  const w = world({ rows: [row(1, 41)] });
  w.issues[41] = { pr: { number: 50, approved: true, labels: ['hold'] } };
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.equal(existsSync(w.lock), false);
  w.issues[41].pr.labels = [];
  const ctx = w.ctx(T(11));
  ctx.settings.paused = true;
  assert.deepEqual(tick(ctx).launched, []);
  w.edit((l) => { l.authorization = null; });
  assert.deepEqual(w.tick(T(12)).launched, []);
  assert.deepEqual(rowOf(w, 41).slice(0, 2), ['owner', "waiting for the owner's authorization"]);
  w.edit((l) => { l.authorization = AUTH; });
  writeFileSync(w.lock, '{}'); // an unverifiable lock remains occupied
  assert.deepEqual(w.tick(T(13)).launched, []);
  assert.equal(w.ledger().rows[0].next, 'waiting for the merge lock');
  rmSync(w.lock);
  assert.deepEqual(w.tick(T(14)).launched, ['er-pr50m']);
});

test('an edited interview wakes the linked row once per change across ticks and ledger recovery', async () => {
  const w = asked();
  const [q] = w.issues[41].comments;
  q.body += '\nF004: Format?\nF005: Encoding?';
  w.tick(T(11));
  const drain = async world => (await wait(world.dir, { timeoutSeconds: 0 })).events ?? [];
  assert.deepEqual((await drain(w)).map(e => e.type), ['owner-question']);
  q.body += '\n\n### Decisions (dev-interview)\n\n| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n| 2026-11-19 11:01 UTC | F004 | CSV | — | — |';
  w.tick(T(11, 2));
  w.tick(T(11, 3));
  const edit = await drain(w);
  assert.deepEqual(edit.map(e => [e.type, e.task, e.detail.url]), [['owner-interview', 41, q.url]]);
  const rebuilt = world({ rows: w.ledger().rows });
  rebuilt.body = w.body;
  rebuilt.issues = w.issues;
  reconcile(rebuilt.ctx(T(11, 4)));
  rebuilt.tick(T(11, 5));
  assert.deepEqual(await drain(rebuilt), []);
  q.body += '\n| 2026-11-19 11:06 UTC | F005 | UTF-8 | — | — |';
  rebuilt.tick(T(11, 7));
  rebuilt.tick(T(11, 8));
  assert.deepEqual((await drain(rebuilt)).map(e => e.type), ['owner-interview']);
  rebuilt.issues[41].comments.push(ask('<!-- dev-batch:owner issue=41 -->\nNew question?', '2026-11-19T11:09:00Z'));
  rebuilt.tick(T(11, 10));
  q.body += '\nold edit';
  rebuilt.tick(T(11, 11));
  assert.deepEqual((await drain(rebuilt)).map(e => e.type), ['owner-question']);
});

test('v2 first observation of an interview replaces the prompt only in its own repository', () => {
  const q = ask('<!-- dev-batch:owner issue=41 -->\nQ1: Format?', '2026-11-19T10:30:00Z');
  const other = { ...q, url: q.url.replace(REPO, LIB), body: q.body +
    '\n\n### Decisions (dev-interview)\n\n| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n| 2026-11-19 10:40 UTC | Q1 | CSV | — | — |' };
  const w = v2world([REPO, LIB].map((repo, i) => row2(i + 1, repo, 41, { status: 'owner' })));
  w.issues[41] = { comments: [q] };
  w.issues[lib(41)] = { comments: [other] };
  w.tick(T(11));
  w.tick(T(11, 1));
  assert.deepEqual(w.pending().map(e => [e.type, e.repo, e.task]), [['owner-question', REPO, 41], ['owner-interview', LIB, 41]]);
  assert.equal(w.pending()[1].detail.url, other.url);
});

test('unreadable decision receipts never break polling for other rows or overwrite the marker', () => {
  const w = asked({ other: [row(2, 42)] });
  const broken = '<!-- dev-batch:decisions { -->';
  w.edit(l => { l.decisions = broken; });
  assert.deepEqual(w.tick(T(11)).launched, ['er-i42r']);
  assert.equal(w.ledger().decisions, broken);
});

test('crossing 100 comments preserves the interview event identity without trusting REST attribution', () => {
  const w = asked();
  const { comments } = w.issues[41];
  const [q] = comments;
  q.body += '\nQ1: Format?\n\n### Decisions (dev-interview)\n\n| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n| 2026-11-19 10:40 UTC | Q1 | CSV | — | — |';
  q.editor = { login: LOGIN };
  q.lastEditedAt = '2026-11-19T10:40:00Z';
  while (comments.length < 98) comments.push(ask('Older text', '2026-11-19T09:00:00Z'));
  w.tick(T(11));
  assert.deepEqual(w.pending().map(e => [e.type, e.stage]), [['owner-interview', 'implement']]);
  const gh = w.gh;
  w.gh = args => args.at(-1).endsWith('/comments') ? ok([issueNode(41, w.issues[41]).comments.nodes.map(c => ({
    id: c.databaseId, html_url: c.url, body: c.body, user: c.author, author_association: c.authorAssociation,
    created_at: c.createdAt, updated_at: '2026-11-19T10:45:00Z',
  }))]) : gh(args);
  comments.push(ask('Another old comment', '2026-11-19T09:01:00Z'));
  w.tick(T(11, 1));
  assert.equal(w.pending().length, 1);
  q.body = q.body.replace('CSV', 'JSON');
  w.tick(T(11, 2));
  assert.equal(w.pending().length, 2);
});

test('polling and pickup resolve the asking stage from the same evidence', () => {
  const owner = row(1, 41, { status: 'owner' });
  const reviewing = { ...owner, pr: 50, session: 'er-pr50' };
  const history = [{ name: 'er-pr50', stage: 'review' }];
  assert.equal(askingStage(owner, null, []), 'refine');
  assert.equal(askingStage(reviewing, null, []), null);
  assert.equal(askingStage({ ...reviewing, status: 'reviewing' }, null, []), 'review');
  assert.equal(askingStage(reviewing, null, history), 'review');
  assert.equal(askingStage(reviewing, { stage: 'merge' }, history), 'merge');
});

function codexProfileWorld(count = 1) {
  const w = world({ rows: Array.from({ length: count }, (_, i) => row(i + 1, i + 41)) });
  for (let i = 0; i < count; i++) w.issues[41 + i] = { refined: true };
  const home = join(w.root, '.codex');
  mkdirSync(home);
  writeFileSync(join(home, 'config.toml'), [
    '[profiles.chatgpt]', 'model="plan"', '[profiles.azure]', 'model_provider="deployment"',
    '[profiles.azure2]', 'model_provider="deployment"', '[model_providers.deployment]', 'env_key="EXAMPLE_KEY"',
  ].join('\n'));
  let calls = 0;
  const run = (now, usage, names = ['chatgpt', 'azure']) => {
    const ctx = w.ctx(now);
    Object.assign(ctx.settings, { impl: 'codex', impl_profile: names, codex_usage_cap: 70 });
    const previous = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = home;
      return tick({ ...ctx, readCodexUsage: () => { calls++; return { at: new Date(now).toISOString(), ...usage }; },
        launchCodex: (dir, checkout, rec) => {
          mkdirSync(join(dir, 'codex'), { recursive: true });
          writeFileSync(join(dir, 'codex', rec.id + '.json'), JSON.stringify({ id: rec.id, attempt: rec, endedAt: new Date(now).toISOString(), exitCode: 1 }));
          return { id: rec.id };
        } });
    } finally { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; }
  };
  return { w, run, calls: () => calls, records: () => JSON.parse(readFileSync(join(w.dir, 'sessions.json'))),
    state: () => JSON.parse(readFileSync(join(w.dir, 'loop.json'))) };
}
const codexReading = (percent, at = T(13)) => ({ windows: [{ name: 'primary', usedPercent: percent, resetsAt: at / 1000 }] });

test('a missing implementation profile keeps its path in the local refusal', () => {
  const { w, run } = codexProfileWorld();
  run(T(10), codexReading(65), ['chatgpt', 'missing']);
  const refusal = w.pending().find(event => event.type === 'launch-refused');
  assert.ok(refusal.detail.includes(join(w.root, '.codex', 'missing.config.toml')));
  const [row] = w.ledger().rows;
  assert.equal(row.status, 'blocked');
  assert.ok(!w.body.includes(w.root), 'the published ledger contains the profile path');
  assert.match(row.next, /impl_profile/);
});

test('a profile wait hides private names in both Next and Log', () => {
  const { w, run } = codexProfileWorld();
  const privateName = 'sk-example-profile';
  writeFileSync(join(w.root, '.codex', privateName + '.config.toml'), 'model="plan"');
  run(T(10), codexReading(75), ['chatgpt', privateName]);
  const { rows, log } = w.ledger();
  assert.match(rows[0].next, /Codex profiles chatgpt, unknown at cap 70%/);
  assert.ok(log.some(entry => entry.event === rows[0].next));
  assert.ok(!w.body.includes(privateName));
});

test('the stage summary renders each public profile in list order', () => {
  const { w, run } = codexProfileWorld();
  run(T(10), codexReading(65), ['azure', 'sk-example-profile', 'chatgpt']);
  const implement = w.ledger().summary.find(line => line.startsWith('- Implement:'));
  assert.match(implement, /profile azure, unknown, chatgpt$/);
});

test('two implementation launches share a reading and record the route in session, journal and launch event', () => {
  for (const [usage, profile, reason] of [[codexReading(65), 'chatgpt', 'under-cap'], [codexReading(75), 'azure', 'metered'],
    [codexReading(70), 'azure', 'metered'], ...['timeout', 'app-server read failed', 'malformed answer'].map(error => [{ error }, 'chatgpt', 'no-reading'])]) {
    const { w, run, calls, records, state } = codexProfileWorld(2);
    const result = run(T(10), usage);
    assert.equal(result.launched.length, 2, JSON.stringify(result.events));
    assert.equal(calls(), 1);
    assert.equal(state().codexUsage.at, new Date(T(10)).toISOString());
    for (const rec of records()) {
      assert.equal(rec.profile, profile);
      assert.equal(rec.codex_usage.reason, reason);
      assert.equal(JSON.parse(readFileSync(join(w.dir, 'codex', rec.id + '.json'))).attempt.profile, profile);
      assert.equal(result.events.find(e => e.type === 'launch' && e.session === rec.name).detail.profile, profile);
    }
    assert.equal(w.launches().length, 0);
  }
});

test('a limit end and retry share a reading, retain the attempt and expire cooling', () => {
  for (const [usage, sign, until] of [[codexReading(100), true, T(13)], [{ error: 'exit' }, true, T(11)],
    [{ ...codexReading(100), rateLimitReachedType: 'weekly' }, false, T(13)]]) {
    const { w, run, calls, records, state } = codexProfileWorld();
    run(T(10), codexReading(65));
    const [rec] = records();
    const file = join(w.dir, 'codex', rec.id + '.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), rateLimitSign: sign }));
    const retry = run(T(10, 1), usage);
    assert.equal(calls(), 2);
    assert.equal(state().codexCooling.chatgpt, until);
    assert.deepEqual(records().map(r => [r.profile, r.attempt]), [['chatgpt', 1], ['azure', 1]]);
    const limit = retry.events.filter(e => e.type === 'limit');
    assert.equal(limit.length, 1);
    assert.deepEqual(limit[0].detail, { profile: 'chatgpt', until: new Date(until).toISOString() });
    assert.ok(!retry.events.some(e => e.type === 'stage-failed'));
    run(until + 1, codexReading(65));
    assert.equal(state().codexCooling.chatgpt, undefined);
    assert.equal(records().at(-1).profile, 'chatgpt');
  }
});

test('no eligible profile waits without an attempt and raises one judgment across repeated ticks', () => {
  for (const list of [['chatgpt', 'azure'], ['chatgpt']]) {
    const { w, run, records, state, calls } = codexProfileWorld();
    writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ codexCooling: { azure: T(12) } }));
    const wait = run(T(10), codexReading(75), list);
    const until = list.length === 2 ? T(12) : T(13);
    assert.equal(wait.events.filter(e => e.type === 'accounts-at-cap').length, 1);
    assert.ok(w.body.includes(new Date(until).toISOString()));
    assert.deepEqual(records(), []);
    assert.ok(!run(T(11), codexReading(75), list).events.some(e => e.type === 'accounts-at-cap'));
    run(until + 1, codexReading(list.length === 2 ? 75 : 65), list);
    assert.deepEqual(records().map(r => [r.profile, r.attempt]), [[list.at(-1), 1]]);
    assert.equal(state().codexCooling.azure, undefined);
    assert.equal(calls(), 3);
    assert.deepEqual(w.launches(), []);
  }
});

test('a profile wait records refine completion once when implementation launches', () => {
  const { w, run } = codexProfileWorld();
  w.issues[41].refined = false;
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  w.set('er-i41r', 'done');
  w.issues[41].refined = true;

  const wait = run(T(11), codexReading(75), ['chatgpt']);
  assert.deepEqual(wait.launched, []);
  assert.ok(!wait.events.some(e => e.type === 'stage-done'));

  assert.deepEqual(run(T(13), codexReading(65), ['chatgpt']).launched, ['er-i41a']);
  assert.deepEqual(w.events().filter(e => e.type === 'stage-done').map(e => [e.task, e.stage]), [[41, 'refine']]);
});

test('a re-refined task stays refining until implementation attempt 2 launches', () => {
  const { w, run, records } = codexProfileWorld();
  assert.deepEqual(run(T(9), codexReading(65), ['chatgpt']).launched, ['er-i41a']);
  const [first] = records();
  writeFileSync(join(w.dir, 'codex', first.id + '.json'), JSON.stringify({ id: first.id,
    attempt: { ...first, commentId: 1, revision: 1 }, endedAt: new Date(T(9, 30)).toISOString(), exitCode: 0, handoff: true, named: true }));

  w.issues[41].refined = false;
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  w.set('er-i41r', 'done');
  const revised = issueNode(41, { refined: true });
  revised.body = revised.body.replace('revision 1', 'revision 2');
  for (const comment of revised.comments.nodes) comment.body = comment.body.replace('revision=1', 'revision=2');
  w.targets[`${REPO}#41`] = revised;

  const wait = run(T(11), codexReading(75), ['chatgpt']);
  assert.deepEqual(wait.launched, []);
  assert.equal(w.status()[41], 'refining');
  assert.ok(!wait.events.some(e => e.type === 'stage-done'));

  assert.deepEqual(run(T(13, 1), codexReading(65), ['chatgpt']).launched, ['er-i41a2']);
  assert.deepEqual(records().filter(r => r.stage === 'implement').map(r => r.attempt), [1, 2]);
  assert.deepEqual(w.events().filter(e => e.type === 'stage-done' && e.stage === 'refine').map(e => e.at), [new Date(T(13, 1)).toISOString()]);
});

for (const limited of [false, true]) {
  const cause = limited ? 'a rate-limited second attempt' : 'a failed first attempt';
  test(`a profile wait and pause preserve attempt 2 after ${cause}`, () => {
    const { w, run, records } = codexProfileWorld();
    const tick = (now, usage) => run(now, usage, ['chatgpt']);
    tick(T(9), codexReading(65));
    if (limited) tick(T(10), codexReading(65));
    const usage = limited ? { ...codexReading(100), rateLimitReachedType: 'weekly' } : codexReading(75);
    assert.deepEqual(tick(T(11), usage).launched, []);
    assert.ok(w.ledger().rows[0].next.includes(new Date(T(13)).toISOString()));

    const settings = join(w.dir, 'settings.json');
    const original = readFileSync(settings);
    writeFileSync(settings, JSON.stringify({ ...JSON.parse(original), paused: true }));
    assert.deepEqual(tick(T(13), codexReading(65)).launched, []);
    writeFileSync(settings, original);

    tick(T(13, 1), codexReading(65));
    assert.deepEqual(records().map(r => r.attempt), limited ? [1, 2, 2] : [1, 2]);
    const end = tick(T(13, 2), codexReading(65));
    assert.deepEqual(end.launched, []);
    assert.equal(end.events.filter(e => e.type === 'stage-failed').length, 1);
  });
}

test('fixed and metered-only routes skip the reader, and an ordinary failure spends an attempt', () => {
  for (const list of ['chatgpt', ['azure'], ['chatgpt', 'azure']]) {
    const { run, calls, records, state } = codexProfileWorld();
    run(T(10), codexReading(65), list);
    run(T(11), codexReading(65), list);
    const failed = run(T(12), codexReading(65), list);
    assert.equal(failed.events.filter(e => e.type === 'stage-failed').length, 1);
    assert.deepEqual(records().map(r => r.attempt), [1, 2]);
    assert.deepEqual(state().codexCooling, {});
    const previous = calls();
    const last = state().codexUsage;
    run(T(13), {}, list);
    assert.equal(calls(), previous);
    assert.deepEqual(state().codexUsage, last);
    if (!Array.isArray(list) || list.length === 1) assert.equal(previous, 0);
  }
});

test('a metered-only implementation list advances past a cooling profile without reading the login', () => {
  const { w, run, calls, records } = codexProfileWorld();
  const list = ['azure', 'azure2'];
  run(T(10), {}, list);
  const [rec] = records();
  const file = join(w.dir, 'codex', rec.id + '.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), rateLimitSign: true }));
  run(T(10, 1), {}, list);
  assert.deepEqual(records().map(r => [r.profile, r.attempt]), [['azure', 1], ['azure2', 1]]);
  assert.equal(calls(), 0);
});

test('a malformed saved cooldown stops dispatch before the loop can discard it', () => {
  const { w, run, calls, records } = codexProfileWorld();
  const file = join(w.dir, 'loop.json');
  const cooling = { azure: 'later' };
  writeFileSync(join(w.dir, 'sessions.json'), '[]');
  writeFileSync(file, JSON.stringify({ codexCooling: cooling }));
  assert.throws(() => run(T(10), codexReading(75)), /cooling/);
  assert.deepEqual(JSON.parse(readFileSync(file)).codexCooling, cooling);
  assert.deepEqual(records(), []);
  assert.equal(calls(), 0);
});

function failoverWorld({ setting = 'on', rows = [], paused = false, accounts = ['A1', 'A2', 'A3'] } = {}) {
  const w = world({ rows, accounts });
  w.put = (file, value) => writeFileSync(join(w.dir, file), JSON.stringify(value));
  w.get = file => JSON.parse(readFileSync(join(w.dir, file)));
  const settings = w.get('settings.json');
  if (setting === 'legacy') delete settings.coordinator_failover;
  else settings.coordinator_failover = setting;
  w.put('settings.json', { ...settings, paused });
  w.source = () => {
    w.put('coordinator.json', { coordinator: 'er-i40c', alias: 'A1', metered: false });
    w.put('coordinator-display.json', { identity: { agent: 'claude', locator: 'er-i40c', accountDir: w.accts[0].dir }, selection: 'old' });
  };
  w.source();
  w.put('lease.json', { host: 'test-host', pid: process.pid, nonce: 'original', coordinator: 'er-i40c', alias: 'A1' });
  w.usage = (index, five, seven, reset) => writeFileSync(join(w.accts[index].dir, 'dev-batch-usage.json'),
    JSON.stringify({ five_hour: { used_percentage: five, resets_at: reset && reset / 1000 }, seven_day: { used_percentage: seven, resets_at: reset && reset / 1000 } }));
  if (accounts.length > 1) w.usage(1, 40, 40);
  if (accounts.length > 2) w.usage(2, 20, 20);
  w.handoffs = () => w.launches().filter(c => c.args.at(-1).startsWith('/dev-batch takeover '));
  return w;
}

for (const setting of ['legacy', 'off']) {
  test('a limited coordinator leaves no failover traces with ' + setting + ' settings', () => {
    const w = failoverWorld({ setting });
    w.put('loop.json', { cooling: { A1: T(13) } });
    w.usage(0, 100, 100, T(13));
    w.tick(T(10));
    assert.deepEqual(w.handoffs(), []);
    assert.equal(w.loop().failover, undefined);
    assert.ok(!w.events().some(e => /failover|handover/.test(e.type)));
    assert.ok(!w.ledger().log.some(e => /failover|handover/.test(e.event)));
  });
}

for (const trigger of ['worker limit', 'coordinator limit', '5h', '7d']) {
  test('automatic coordinator handover within the tick of a ' + trigger, () => {
    const w = failoverWorld({ rows: [row(1, 41)] });
    const id = w.agent('er-i40c', { record: false, state: trigger === 'coordinator limit' ? 'blocked' : 'done' });
    if (trigger === 'worker limit') {
      const worker = w.agent('er-i42r', { issue: 42, stage: 'refine', state: 'blocked' });
      w.logs[worker] = "You've hit your session limit · resets 2pm (UTC)";
    } else if (trigger === 'coordinator limit') w.logs[id] = "You've hit your session limit · resets 2pm (UTC)";
    else w.usage(0, trigger === '5h' ? 100 : 3, trigger === '7d' ? 100 : 3, T(14));
    w.tick(T(10));
    const handoffs = w.handoffs();
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].cfg, w.accts[2].dir);
    assert.equal(handoffs[0].args.at(-1), '/dev-batch takeover src=https://github.com/example-org/example-repo/issues/40');
    assert.match(handoffs[0].args.join(' '), /--name er-i40c2 .*--remote-control er-i40c2 .*--session-label er-i40c2/s);
    assert.equal(w.launches().length, 2, 'the queued worker also launched');
    assert.deepEqual(w.get('coordinator.json'), { alias: 'A3', coordinator: 'er-i40c2', metered: false });
    const display = w.get('coordinator-display.json');
    assert.deepEqual([display.handedOver, display.identity.locator, display.identity.accountDir], [true, 'er-i40c2', w.accts[2].dir]);
    assert.deepEqual(w.get('lease.json'), { host: 'test-host', pid: process.pid, nonce: 'original', coordinator: 'er-i40c2', alias: 'A3' });
    assert.equal(w.get('settings.json').paused, false);
    assert.equal(w.ledger().summary[0], 'Active coordinator: Claude · session er-i40c2 · Claude account A3');
    assert.equal(w.ledger().log.filter(l => l.event === 'handover: A1 → A3, coordinator er-i40c2 (automatic)').length, 1);
    assert.equal(w.events().filter(e => e.type === 'coordinator-stopped').length, 1);
    assert.ok(w.claudeCalls.some(c => c.cfg === w.accts[0].dir && c.args.join(' ') === 'stop ' + id));
    if (trigger.endsWith('limit')) assert.equal(w.loop().cooling.A1, T(14));
    w.source(); // manual takeover back into the limited account
    w.tick(T(11));
    assert.equal(w.handoffs().length, 1);
  });
}

test('only a future reset on a saturated window triggers failover, after an owner pause lifts', () => {
  const w = failoverWorld({ paused: true });
  for (const [pct, reset, paused] of [[100, T(13), true], [99, T(13), false], [100, T(9), false], [100, null, false]]) {
    w.put('settings.json', { ...w.get('settings.json'), paused });
    w.usage(0, pct, 0, reset);
    w.tick(T(10));
    assert.equal(w.handoffs().length, 0);
  }
  w.usage(0, 100, 0, T(13));
  w.tick(T(10));
  assert.equal(w.handoffs().length, 1);
});

test('no target reports once and retries at the earliest reset, or in one hour', () => {
  for (const target of ['cooling', 'metered', 'capped']) {
    const w = failoverWorld();
    w.put('loop.json', { cooling: { A1: T(14), ...(target === 'cooling' && { A2: T(10, 20) }) } });
    if (target === 'cooling') w.auth[w.accts[2].dir] = ok({ loggedIn: false });
    else {
      w.usage(1, null, null);
      if (target === 'metered') w.auth[w.accts[2].dir] = ok({ loggedIn: true, apiProvider: 'metered' });
      else w.usage(2, 10, 85);
    }
    w.tick(T(10));
    assert.equal(w.handoffs().length, 0);
    const reports = () => w.events().filter(e => e.type === 'coordinator-failover-deferred');
    assert.equal(reports().length, 1);
    assert.equal(w.ledger().log.filter(l => /no eligible/i.test(l.event)).length, 1);
    w.usage(1, 10, 10);
    const due = target === 'cooling' ? T(10, 20) : T(11);
    w.tick(due - 1);
    assert.equal(w.handoffs().length, 0);
    assert.equal(reports().length, 1);
    w.tick(due);
    assert.equal(w.handoffs().length, 1);
  }
});

test('renaming the source account during its limit window does not allow a second handover', () => {
  const w = failoverWorld();
  w.usage(0, 100, 10, T(14));
  w.tick(T(10));
  assert.equal(w.handoffs().length, 1);
  const settings = w.get('settings.json');
  settings.accounts[0].alias = 'renamed';
  w.put('settings.json', settings);
  w.source();
  w.put('coordinator.json', { ...w.get('coordinator.json'), alias: 'renamed' });
  w.tick(T(11));
  assert.equal(w.handoffs().length, 1);
});

test('failed coordinator launches keep all identities and back off to sixty minutes', () => {
  const w = failoverWorld();
  w.put('loop.json', { cooling: { A1: T(23) } });
  w.launchFails = true;
  const files = ['coordinator.json', 'coordinator-display.json', 'lease.json'];
  const before = files.map(w.get);
  let now = T(10);
  for (const [i, delay] of [5, 10, 20, 40, 60, 60].entries()) {
    w.tick(now);
    assert.equal(w.handoffs().length, i + 1);
    assert.deepEqual(files.map(w.get), before);
    assert.equal(w.events().filter(e => e.type === 'coordinator-launch-failed').length, i + 1);
    assert.equal(w.ledger().log.filter(l => /handover.*failed/i.test(l.event)).length, i + 1);
    now += delay * 60_000;
    w.tick(now - 1);
    assert.equal(w.handoffs().length, i + 1);
  }
  w.launchFails = false;
  w.tick(now);
  assert.equal(w.get('coordinator.json').alias, 'A3');
});

test('automatic handover stops only one listed old session and waits while it works', () => {
  for (const state of ['working', 'missing', 'ambiguous', 'unreadable', 'manual']) {
    const w = failoverWorld();
    const old = w.agent('er-i40c', { record: false, state: state === 'working' ? 'working' : 'done' });
    if (state === 'missing') w.agents[w.accts[0].dir] = [];
    if (state === 'ambiguous') w.agent('er-i40c', { record: false });
    if (state === 'unreadable') w.unreadable.add(w.accts[0].dir);
    if (state !== 'manual') w.put('loop.json', { cooling: { A1: T(14) } });
    else {
      w.put('coordinator.json', { alias: 'A2', coordinator: 'er-i40c2' });
      w.put('coordinator-display.json', { handedOver: true, identity: { agent: 'claude', locator: 'er-i40c2', accountDir: w.accts[1].dir } });
    }
    w.tick(T(10));
    assert.equal(w.handoffs().length, state === 'manual' ? 0 : 1);
    const stops = () => w.claudeCalls.filter(c => c.args[0] === 'stop');
    assert.deepEqual(stops(), []);
    if (state === 'working') w.set('er-i40c', 'done');
    w.tick(T(10, 5));
    w.tick(T(10, 10));
    assert.deepEqual(stops().map(c => c.args[1]), state === 'working' ? [old] : []);
  }
});

test('a coordinator that resumes during the successor launch is stopped only after it finishes', () => {
  const w = failoverWorld();
  const id = w.agent('er-i40c', { record: false, state: 'blocked' });
  w.put('loop.json', { cooling: { A1: T(14) } });
  w.onLaunch = () => w.set('er-i40c', 'working');
  w.tick(T(10));
  const stops = () => w.claudeCalls.filter(c => c.args[0] === 'stop').map(c => c.args[1]);
  assert.equal(w.handoffs().length, 1);
  assert.deepEqual(stops(), []);
  w.set('er-i40c', 'done');
  w.tick(T(10, 5));
  assert.deepEqual(stops(), [id]);
});

test('a reassigned account alias cannot identify a same-named session for retirement', () => {
  const w = failoverWorld();
  w.put('coordinator-display.json', { identity: { agent: 'claude', locator: 'er-i40c', accountDir: join(w.root, 'previous-dir') } });
  const unrelated = w.agent('er-i40c', { state: 'done', record: false });
  w.put('loop.json', { cooling: { A1: T(14) } });
  w.tick(T(10));
  assert.equal(w.handoffs().length, 1);
  assert.ok(!w.claudeCalls.some(c => c.args[0] === 'stop' && c.args[1] === unrelated));
});

test('a same-named coordinator in another checkout stays outside retirement', () => {
  const w = failoverWorld();
  const id = w.agent('er-i40c', { record: false, state: 'blocked', cwd: '/other' });
  w.logs[id] = "You've hit your session limit · resets 2pm (UTC)";
  w.tick(T(10));
  assert.equal(w.handoffs().length, 0);
  w.put('loop.json', { cooling: { A1: T(14) } });
  w.tick(T(10, 5));
  assert.equal(w.handoffs().length, 1);
  assert.deepEqual(w.loop().failover.retired, []);
  assert.deepEqual(w.claudeCalls.filter(c => c.args[0] === 'stop'), []);
});

test('retirement rechecks the checkout before stopping a previously listed coordinator', () => {
  const w = failoverWorld();
  const id = w.agent('er-i40c', { record: false, state: 'working' });
  w.put('loop.json', { cooling: { A1: T(14) } });
  w.tick(T(10));
  assert.deepEqual(w.loop().failover.retired.map(s => s.id), [id]);
  Object.assign(w.agents[w.accts[0].dir][0], { cwd: '/other', state: 'done' });
  w.tick(T(10, 5));
  assert.deepEqual(w.claudeCalls.filter(c => c.args[0] === 'stop'), []);
  assert.deepEqual(w.loop().failover.retired, []);
});

const reset = T(12);
const resetIso = '2026-11-19T12:00:00.000Z';
const coordinatorFiles = ['coordinator.json', 'coordinator-display.json', 'lease.json'];

function resumeWorld(options = {}) {
  const w = failoverWorld({ accounts: ['A1'], ...options });
  const cfg = w.accts[0].dir;
  const id = w.agent('er-i40c', { record: false });
  const agent = w.agents[cfg][0];
  const project = join(cfg, 'projects', 'checkout');
  mkdirSync(project, { recursive: true });
  w.transcript = join(project, agent.sessionId + '.jsonl');
  writeFileSync(w.transcript, JSON.stringify({ timestamp: '2026-11-19T11:59:00Z' }) + '\n');
  w.usage(0, 100, 10, reset);
  w.actions = () => w.claudeCalls.filter(c => c.args[0] === 'stop' || c.args[0] === '--bg');
  w.coordinatorFiles = () => coordinatorFiles.map(file => readFileSync(join(w.dir, file), 'utf8'));
  w.resumeCalls = [
    { cfg, cwd: '/w', args: ['stop', id] },
    { cfg, cwd: '/w', args: ['--bg', '--resume', agent.sessionId, '--', 'continue'] },
  ];
  return w;
}

test('#203 AC-1: off and legacy batches do nothing across the only account’s reset', () => {
  for (const setting of ['off', 'legacy']) {
    const w = resumeWorld({ setting });
    const before = w.coordinatorFiles();
    for (const now of [T(10), reset, T(13)]) {
      w.tick(now);
      assert.deepEqual(w.coordinatorFiles(), before);
      assert.equal(Object.hasOwn(w.loop(), 'failover'), false);
    }
    assert.deepEqual(w.actions(), []);
    assert.ok(!w.events().some(e => /failover|handover|resum/i.test(e.type)));
    assert.ok(!w.ledger().log.some(l => /failover|handover|resum/i.test(l.event)));
  }
});

test('#203 AC-2: a one-account deferral is logged once and stays quiet until the reset', () => {
  const w = resumeWorld();
  for (const now of [T(10), T(11), reset - 1]) {
    w.tick(now);
    assert.deepEqual(w.actions(), []);
    const reports = w.events().filter(e => e.type === 'coordinator-failover-deferred');
    assert.equal(reports.length, 1);
    assert.ok(reports[0].detail.includes(resetIso));
    assert.equal(w.ledger().log.length, 1);
    assert.ok(w.ledger().log[0].event.includes(resetIso));
    assert.equal(w.loop().failover.retry.at, reset);
  }
});

test('#203 AC-2: an earlier target reset keeps its handover, a later one is capped at the source reset', () => {
  for (const otherReset of [T(11), T(13)]) {
    const w = resumeWorld({ accounts: ['A1', 'A2'] });
    w.usage(1, 100, 10, otherReset);
    w.tick(T(10));
    assert.equal(w.loop().failover.retry.at, Math.min(otherReset, reset));
    if (otherReset < reset) {
      w.edit(l => { l.authorization = null; });
      w.tick(otherReset);
      assert.deepEqual(w.actions(), []);
      w.edit(l => { l.authorization = AUTH; });
      w.tick(otherReset + 1);
      assert.equal(w.handoffs().length, 1);
      assert.equal(w.handoffs()[0].cfg, w.accts[1].dir);
    } else {
      w.tick(reset);
      assert.deepEqual(w.actions(), w.resumeCalls);
    }
  }
});

test('#203 D2: a later source window still hands over at the earlier target reset', () => {
  const w = resumeWorld({ accounts: ['A1', 'A2'] });
  w.put('loop.json', { cooling: { A1: reset } });
  w.usage(0, 100, 10, T(15));
  w.usage(1, 100, 10, T(13));
  w.tick(T(10));
  w.tick(reset);
  assert.deepEqual(w.actions(), []);
  assert.equal(w.loop().failover.retry.at, T(13));
  w.tick(T(13, 1));
  assert.deepEqual(w.handoffs().map(c => c.cfg), [w.accts[1].dir]);
});

test('#203 D2: a failed handover at the old reset backs off within the later source window', () => {
  const w = resumeWorld({ accounts: ['A1', 'A2'] });
  w.usage(1, 100, 10, reset);
  w.tick(T(10));
  w.put('loop.json', { ...w.loop(), cooling: { A1: T(15) } });
  w.launchFails = true;
  w.tick(reset);
  assert.equal(w.handoffs().length, 1);
  assert.equal(w.loop().failover.retry.at, T(12, 5));
  w.tick(T(12, 4));
  assert.equal(w.handoffs().length, 1);
  w.launchFails = false;
  w.tick(T(12, 5));
  assert.equal(w.get('coordinator.json').alias, 'A2');
});

test('#203 AC-4: a timestamp at or after reset or a working coordinator clears the retry silently', () => {
  for (const activity of ['2026-11-19T12:01:00Z', resetIso, 'working']) {
    const w = resumeWorld();
    w.tick(T(10));
    if (activity === 'working') w.set('er-i40c', 'working');
    else fs.appendFileSync(w.transcript, JSON.stringify({ timestamp: activity }) + '\n{"type":"metadata"}\n');
    const before = w.events();
    for (const now of [activity === 'working' ? reset : T(12, 1), T(12, 5), T(13)]) {
      w.tick(now);
      assert.equal(w.loop().failover.retry, undefined);
    }
    assert.deepEqual(w.actions(), []);
    assert.deepEqual(w.events(), before);
  }
});

test('#203 AC-6: unreadable coordinator activity clears once and leaves every session alone', () => {
  for (const condition of ['unlisted', 'duplicate', 'missing checkout', 'failed listing', 'other checkout', 'missing transcript', 'malformed transcript', 'missing sessionId', 'invalid ID', 'unknown state']) {
    const w = resumeWorld();
    const cfg = w.accts[0].dir;
    const agent = w.agents[cfg][0];
    w.tick(T(10));
    switch (condition) {
      case 'unlisted': w.agents[cfg] = []; break;
      case 'duplicate': w.agent(agent.name, { record: false }); break;
      case 'missing checkout': w.agent(agent.name, { record: false, cwd: null }); break;
      case 'failed listing': w.unreadable.add(cfg); break;
      case 'other checkout': agent.cwd = '/elsewhere'; break;
      case 'missing transcript': rmSync(w.transcript); break;
      case 'malformed transcript': fs.appendFileSync(w.transcript, '{'); break;
      case 'missing sessionId': delete agent.sessionId; break;
      case 'invalid ID': agent.id = 12345678; break;
      case 'unknown state': agent.state = 'unknown'; break;
    }
    w.tick(reset);
    assert.equal(w.loop().failover.retry, undefined, condition);
    w.tick(T(13));
    assert.deepEqual(w.actions(), [], condition);
    const lines = w.ledger().log.filter(l => l.event.includes('activity could not be read'));
    assert.equal(lines.length, 1, condition);
    assert.ok(lines[0].event.includes(resetIso), condition);
  }
});

test('#203 AC-7a–d: stop and resume the same selected session once, including on a late tick', async () => {
  for (const firstTick of [reset, T(14)]) {
    const w = resumeWorld();
    w.tick(T(10));
    const before = w.coordinatorFiles();
    const start = w.claudeCalls.length;
    w.tick(firstTick);
    assert.equal(w.claudeCalls.slice(start).filter(c => c.args[0] === 'agents').length, 1);
    assert.equal(w.loop().failover.retry, undefined);
    assert.deepEqual(w.actions(), w.resumeCalls);
    assert.deepEqual(w.coordinatorFiles(), before);
    const event = w.events().filter(e => e.type === 'coordinator-resumed');
    assert.equal(event.length, 1);
    assert.equal(event[0].session, 'er-i40c');
    assert.ok(event[0].detail.includes(resetIso));
    const log = w.ledger().log.filter(l => l.event.includes('er-i40c') && /resumed/.test(l.event));
    assert.equal(log.length, 1);
    assert.ok(log[0].event.includes(resetIso));
    queueJudgment(w.dir, { type: 'stall', task: 41 });
    const claimed = await wait(w.dir, { selection: 'old', timeoutSeconds: 0 });
    assert.equal(claimed.code, 0);
    assert.deepEqual(claimed.events.map(e => e.type), ['stall']);
    w.set('er-i40c', 'done');
    for (const delay of [5, 60]) w.tick(firstTick + delay * 60_000);
    assert.deepEqual(w.actions(), w.resumeCalls);
  }
});

test('#203 AC-7: an interrupted resume recovers from the listed session state on the next tick', () => {
  for (const accepted of [false, true]) {
    const w = resumeWorld();
    w.tick(T(10));
    w.onResume = agent => {
      if (accepted) agent.state = 'working';
      throw new Error('interrupted at resume');
    };
    assert.throws(() => w.tick(reset), /interrupted at resume/);
    assert.equal(w.loop().failover.retry?.at, reset);
    const calls = w.actions().length;
    w.onResume = null;
    w.tick(T(12, 1));
    w.tick(T(12, 5));
    assert.deepEqual(w.actions().slice(calls), accepted ? [] : w.resumeCalls);
    assert.equal(w.loop().failover.retry, undefined);
  }
});

test('#203 AC-7e: a retry stays due until the edited authorization is re-recorded', () => {
  const w = resumeWorld();
  w.tick(T(10));
  const grant = AUTH.replace('09:00', '11:59');
  w.edit(l => { l.authorization = grant; });
  w.tick(reset - 1); // The tick records the owner edit independently of failover.
  const before = w.events();
  for (const now of [reset, T(13)]) {
    w.tick(now);
    assert.deepEqual(w.actions(), []);
    assert.deepEqual(w.events(), before);
    assert.ok(w.loop().failover.retry.at <= now);
  }
  // config --authorization saves the grant in settings and publishes the same line in the ledger.
  w.put('settings.json', { ...w.get('settings.json'), authorization: grant });
  assert.equal(w.ledger().authorization, grant);
  w.tick(T(13, 1));
  assert.deepEqual(w.actions(), w.resumeCalls);
  assert.equal(w.loop().failover.retry, undefined);
});

test('#203 AC-7e: the metered marker follows the account during an authorization hold', () => {
  const w = resumeWorld();
  w.tick(T(10));
  w.edit(l => { l.authorization = null; });
  w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'foundry' });
  w.tick(reset);
  assert.equal(w.get('coordinator.json').metered, true);
  assert.equal(w.loop().failover.retry.at, reset);
  assert.deepEqual(w.actions(), []);
});

test('#203 AC-7f: failed stops, failed resumes and copy receipts back off to one hour', () => {
  for (const failure of ['stop', 'resume', 'copy', 'missing receipt']) {
    const w = resumeWorld();
    w.tick(T(10));
    const cfg = w.accts[0].dir;
    const copy = 'c0000001';
    if (failure === 'stop') w.stopFails = true;
    if (failure === 'resume') w.onResume = a => ({ code: 1, stdout: 'backgrounded · ' + a.id });
    if (failure === 'missing receipt') w.onResume = () => ({ code: 0, stdout: 'note: woke session without a receipt' });
    if (failure === 'copy') w.onResume = a => {
      w.agents[cfg].push({ ...a, id: copy, sessionId: 'session-copy', state: 'working' });
      return { code: 0, stdout: `backgrounded · ${copy} · ${a.name}\n` };
    };
    const expected = failure === 'stop' ? w.resumeCalls.slice(0, 1) : [...w.resumeCalls];
    if (failure === 'copy') expected.push({ cfg, cwd: '/w', args: ['stop', copy] });
    let now = reset;
    for (const [index, delay] of [5, 10, 20, 40, 60, 60].entries()) {
      const calls = w.actions().length;
      w.tick(now);
      assert.deepEqual(w.actions().slice(calls), expected, failure);
      // Each retry starts with just the original in the listing (AC-6 covers a copy still listed).
      if (failure === 'copy') assert.equal(w.agents[cfg].pop().state, 'stopped');
      now += delay * 60_000;
      assert.equal(w.loop().failover.retry.at, now);
      const iso = new Date(now).toISOString();
      const events = w.events().filter(e => e.type === 'coordinator-resume-failed');
      assert.equal(events.length, index + 1);
      assert.ok(events.at(-1).detail.includes(iso));
      assert.equal(w.ledger().log.filter(l => l.event.includes(iso) && /failed/i.test(l.event)).length, 1);
      w.tick(now - 1);
      assert.deepEqual(w.actions().slice(calls), expected);
    }
    w.stopFails = false;
    w.onResume = null;
    const calls = w.actions().length;
    w.tick(now);
    assert.deepEqual(w.actions().slice(calls), w.resumeCalls);
    assert.equal(w.loop().failover.retry, undefined);
  }
});

test('#203 AC-7f: a failed stop does not save partial tick state ahead of its event', () => {
  const w = resumeWorld();
  w.tick(T(10));
  const before = w.loop();
  w.stopFails = true;
  const journal = join(w.dir, 'events.jsonl');
  rmSync(journal);
  mkdirSync(journal);
  assert.throws(() => w.tick(reset), { code: 'EISDIR' });
  assert.deepEqual(w.loop(), before);
});

test('#203 AC-7g: a later saturated window defers once and moves the activity cutoff', () => {
  const w = resumeWorld();
  w.tick(T(10));
  w.usage(0, 100, 10, T(14));
  fs.appendFileSync(w.transcript, JSON.stringify({ timestamp: resetIso }) + '\n');
  for (const now of [reset, T(13)]) {
    w.tick(now);
    assert.deepEqual(w.actions(), []);
    const reports = w.events().filter(e => e.type === 'coordinator-failover-deferred');
    assert.equal(reports.length, 2);
    assert.ok(reports[1].detail.includes('2026-11-19T14:00:00.000Z'));
    assert.equal(w.ledger().log.filter(l => l.event.includes('2026-11-19T14:00:00.000Z')).length, 1);
  }
  w.tick(T(14));
  assert.deepEqual(w.actions(), w.resumeCalls);
  assert.ok(w.events().find(e => e.type === 'coordinator-resumed').detail.includes('2026-11-19T14:00:00.000Z'));
});

test('#203 AC-7h: a logged-out or metered source clears the retry with a ledger entry', () => {
  for (const auth of [{ loggedIn: false }, { loggedIn: true, apiProvider: 'foundry' }]) {
    const w = resumeWorld();
    w.tick(T(10));
    w.auth[w.accts[0].dir] = ok(auth);
    w.tick(reset);
    assert.deepEqual(w.actions(), []);
    assert.equal(w.loop().failover.retry, undefined);
    const log = w.ledger().log.filter(l => l.event.includes('cannot resume the coordinator'));
    assert.equal(log.length, 1);
    assert.ok(log[0].event.includes(resetIso));
  }
});

test('#203 AC-7i: a takeover cancels the old coordinator’s retry', () => {
  for (const sameName of [false, true]) {
    const w = resumeWorld();
    w.tick(T(10));
    const display = w.get('coordinator-display.json');
    display.selection = 'new';
    if (!sameName) display.identity.locator = 'er-i40c2';
    w.put('coordinator-display.json', display);
    w.put('coordinator.json', { ...w.get('coordinator.json'), coordinator: display.identity.locator });
    w.tick(reset - 1);
    assert.equal(w.loop().failover.retry, undefined);
    w.tick(reset);
    assert.deepEqual(w.actions(), []);
    assert.equal(w.loop().failover.retry, undefined);
  }
});

function codexFailoverWorld(setting) {
  const w = failoverWorld({ setting });
  const threadId = '00000000-0000-4000-8000-000000000001';
  w.put('coordinator-display.json', { identity: { agent: 'codex', label: 'lead' }, selection: 'codex' });
  w.put('settings.json', { ...w.get('settings.json'), cwd: w.root });
  w.put('lease.json', { ...w.get('lease.json'), host: hostname() });
  w.put('wake-binding.json', { host: hostname(), cwd: w.root, threadId, socket: join(w.root, 'socket') });
  w.put('wake-attempt.json', { status: 'submitted', startedAt: T(10), threadId });
  return { w, threadId };
}

test('wake scan hands only a failed usage-limited wake to the loop, even after the queue was drained', async () => {
  for (const [code, start, status, setting, eligible, expected] of [
    ['usageLimitExceeded', 0, 'failed', 'on', true, 'handed'],
    ['usageLimitExceeded', 0, 'failed', 'on', false, 'deferred'],
    ['usageLimitExceeded', -1, 'failed', 'on', true, 'unchanged'],
    ['usageLimitExceeded', 0, 'completed', 'on', true, 'unchanged'],
    ['usageLimitExceeded', 0, 'failed', 'off', true, 'unchanged'],
    ...['rateLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded', 'other', null]
      .map(error => [error, 0, 'failed', 'on', true, 'unchanged']),
  ]) {
    const { w, threadId } = codexFailoverWorld(setting);
    for (const [i] of w.accts.entries()) w.usage(i, eligible && i === 2 ? 20 : 90, 10);
    const calls = [];
    const server = (binding, action) => action((method, params) => {
      calls.push(method);
      assert.equal(params.threadId, threadId);
      if (method === 'thread/read') return { thread: { id: threadId, cwd: w.root, status: { type: 'idle' } } };
      assert.equal(method, 'thread/turns/list');
      assert.equal(params.limit, 1);
      return { data: [{ id: 'latest', status, startedAt: T(10) / 1000 + start, error: { codexErrorInfo: code } }] };
    });
    await scan(join(w.root, 'state'), { clock: () => T(10, 5), server });
    w.tick(T(10, 5));
    w.tick(T(10, 10));
    assert.equal(w.handoffs().length, expected === 'handed' ? 1 : 0, JSON.stringify({ code, start, status, setting, expected }));
    assert.equal(w.events().filter(e => e.type === 'coordinator-failover-deferred').length, expected === 'deferred' ? 1 : 0);
    assert.equal(existsSync(join(w.dir, 'wake-binding.json')), expected !== 'handed');
    assert.ok(!calls.includes('thread/archive'));
    if (setting === 'off') assert.deepEqual(calls, []);
    if (expected === 'handed') assert.equal(w.get('coordinator.json').alias, 'A3');
  }
});

function scanWake(w, threadId, now, turn, onSubmit) {
  const server = (binding, action) => action((method, params) => {
    if (method === 'thread/read') return { thread: { id: threadId, cwd: w.root, status: { type: 'idle' } } };
    if (method === 'thread/turns/list') return { data: [turn] };
    if (method === 'thread/queue/list') return { data: [] };
    assert.equal(method, 'thread/queue/add');
    onSubmit?.();
    return { queuedSubmission: { id: 'retry', clientUserMessageId: params.clientUserMessageId } };
  });
  return scan(join(w.root, 'state'), { clock: () => now, server });
}

test('five-minute wake scans hand over on the first failed turn without another submission', async () => {
  const { w, threadId } = codexFailoverWorld('on');
  w.usage(0, 90, 90);
  rmSync(join(w.dir, 'wake-attempt.json'));
  queueJudgment(w.dir, { type: 'stall' }, T(10));
  const submissions = [];
  let turn = null;
  for (const now of [T(10), T(10, 5)]) {
    await scanWake(w, threadId, now, turn, () => {
      submissions.push(now);
      turn = { id: 'failed-' + now, status: 'failed', startedAt: now / 1000, error: { codexErrorInfo: 'usageLimitExceeded' } };
    });
    w.tick(now);
  }
  assert.deepEqual(submissions, [T(10)]);
  assert.equal(w.handoffs().length, 1);
  assert.equal(w.get('coordinator.json').alias, 'A3');
  assert.equal(existsSync(join(w.dir, 'wake-binding.json')), false);
});

test('Codex wakes resume after the cooldown when no Claude target is eligible', async () => {
  const { w, threadId } = codexFailoverWorld('on');
  for (const [i] of w.accts.entries()) w.usage(i, 90, 90, T(14));
  let turn = { id: 'limited', status: 'failed', startedAt: T(10) / 1000, error: { codexErrorInfo: 'usageLimitExceeded' } };
  let submissions = 0;
  const scanAt = now => scanWake(w, threadId, now, turn, () => submissions++);
  queueJudgment(w.dir, { type: 'stall' }, T(10));
  await scanAt(T(10, 1));
  w.tick(T(10, 1));
  assert.equal(w.events().filter(e => e.type === 'coordinator-failover-deferred').length, 1);
  await scanAt(T(10, 4));
  assert.equal(submissions, 0);
  assert.equal((await scanAt(T(10, 5))).batches[0].status, 'submitted');
  assert.equal(submissions, 1);
  assert.equal(w.get('wake-binding.json').limitedTurn, undefined);
  turn = { id: 'recovered', status: 'completed', startedAt: T(10, 5) / 1000 };
  await scanAt(T(10, 6));
  assert.equal(w.get('wake-binding.json').limitedTurn, undefined);
  assert.equal(w.handoffs().length, 0);
});

test('a submitted wake supersedes the failed turn before the next loop tick', async () => {
  const { w, threadId } = codexFailoverWorld('on');
  const limited = { id: 'limited', status: 'failed', startedAt: T(10) / 1000, error: { codexErrorInfo: 'usageLimitExceeded' } };
  queueJudgment(w.dir, { type: 'stall' }, T(10));
  assert.equal((await scanWake(w, threadId, T(10, 1), limited)).batches[0].status, 'usage-limited');
  assert.equal(w.get('wake-binding.json').limitedTurn, 'limited');
  assert.equal((await scanWake(w, threadId, T(10, 5), limited)).batches[0].status, 'submitted');
  w.tick(T(10, 6));
  assert.equal(w.handoffs().length, 0);
  assert.equal(w.get('coordinator-display.json').identity.agent, 'codex');

  const newer = { ...limited, id: 'limited-again', startedAt: T(10, 5) / 1000 };
  assert.equal((await scanWake(w, threadId, T(10, 7), newer)).batches[0].status, 'usage-limited');
  assert.equal(w.get('wake-binding.json').limitedTurn, 'limited-again');
  w.tick(T(10, 7));
  assert.equal(w.handoffs().length, 1);
});
