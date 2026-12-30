import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { resolveSettings } from './config.mjs';
import { digest, marker, readReceipts, recheckName } from './decisions.mjs';
import { queueJudgment, takeLease, wait } from './events.mjs';
import { findRegion, parseLedger, renderLedger } from './ledger.mjs';
import { askingStage, reconcile, run, tick } from './loop.mjs';
import { reviewRun } from './prompts.mjs';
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
      body: `<!-- dev-review-pr: RUN1 round=1 phase=final-review -->\nReviewed head: [x](https://github.com/${repo}/commit/${p.reviewedHead ?? head})\nBase: [y](https://github.com/${repo}/commit/${BASE})\nVerdict: approval-eligible`,
      authorAssociation: 'OWNER', createdAt: '2026-11-19T10:00:00Z', url: `https://github.com/${repo}/pull/${p.number}#issuecomment-1`, author: { login: LOGIN },
    }] : [];
    return {
      labels: { nodes: (p.labels ?? []).map((name) => ({ name })), totalCount: p.labels?.length ?? 0 },
      number: p.number, state: closed ? 'CLOSED' : merged ? 'MERGED' : 'OPEN', merged, headRefOid: head, author: { login: author },
      createdAt: p.createdAt ?? '2026-11-19T10:05:00Z', mergedAt: merged ? (p.mergedAt ?? '2026-11-19T10:19:00Z') : null, baseRepository: { nameWithOwner: base },
      commits: { nodes: [{ commit: { committedDate: '2026-11-19T10:00:00Z', statusCheckRollup: { state: p.checks ?? 'SUCCESS' } } }] }, reviews: { nodes: [] },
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
      const vars = Object.fromEntries(args.filter((a, i) => args[i - 1] === '-f' && !a.startsWith('query=')).map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
      if (!query.includes('repo_0: repository(')) return ok({ data: { repository: nodes(`${vars.owner}/${vars.name}`, query) } });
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
    if (args[1] === `repos/${REPO}/issues/40`) { w.reads++; w.onRead?.(w.reads); return ok({ body: w.body, updated_at: w.editedAt }); }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  w.claude = (cmd, args, { env, cwd }) => {
    const cfg = env.CLAUDE_CONFIG_DIR;
    const list = w.agents[cfg];
    w.claudeCalls.push({ cfg, args, cwd });
    if (args[0] === 'agents') return w.unreadable.has(cfg) ? { code: 1, stdout: '', stderr: 'not logged in' } : ok(list);
    if (args[0] === 'auth') return w.auth[cfg] ?? ok({ loggedIn: true });
    if (args[0] === 'logs') return { code: 0, stdout: w.logs[args[1]] ?? '', stderr: '' };
    if (args[0] === 'stop') {
      if (w.stopFails) return { code: 1, stdout: '', stderr: 'stop failed' };
      const a = list.find(x => x.id === args[1]);
      if (a) {
        a.state = 'stopped';
        w.onStop?.(a);
      }
      return { code: a ? 0 : 1, stdout: '', stderr: '' };
    }
    if (args[0] === '--bg' && args[1] === '--resume') {
      const a = list.find(x => x.sessionId === args[2]);
      if (a?.state !== 'stopped') return { code: 1, stderr: 'expected a stopped session' };
      const receipt = w.onResume?.(a);
      if (receipt) return receipt;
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
  w.usage = (index, five, seven, reset) => writeFileSync(join(w.accts[index].dir, 'dev-batch-usage.json'),
    JSON.stringify({ five_hour: { used_percentage: five, resets_at: reset && reset / 1000 }, seven_day: { used_percentage: seven, resets_at: reset && reset / 1000 } }));
  // An agent listed by `claude agents`; `record` also puts it in the batch's sessions.json.
  w.agent = (name, { alias = 'A1', state = 'done', status, record = true, stage, issue, repo, pr = null, attempt = 1, cwd = repo && repo !== REPO ? checkouts[repo] : '/w' } = {}) => {
    const id = (0xb0000000 + ++ids).toString(16);
    w.agents[acct(alias).dir].push({ id, sessionId: `session-${id}`, name, state, status, cwd, startedAt: '' });
    if (record) {
      w.records.push({ name, stage, issue, ...(repo && { repo }), pr, ...reviewRun(stage, settings), attempt, account: alias, id, sessionId: `session-${id}`, startedAt: new Date(T(10)).toISOString(), endedAt: null, state });
      writeFileSync(join(dir, 'sessions.json'), JSON.stringify(w.records));
    }
    return id;
  };
  w.set = (name, state) => { Object.values(w.agents).flat().find((a) => a.name === name).state = state; };
  w.ctx = (now) => ({ dir, procRoot: w.procRoot, settings: JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')), gh: w.gh, claude: w.claude, now, host: 'test-host', pid: process.pid });
  w.tick = (now) => {
    const result = tick(w.ctx(now));
    if (result.wrote && w.editedAt) w.editedAt = new Date(now).toISOString();
    return result;
  };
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

function writeTranscript(account, sessionId, entries) {
  const project = join(account.dir, 'projects', 'example-repo');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${sessionId}.jsonl`), entries.map(entry => JSON.stringify({ sessionId, ...entry })).join('\n'));
}

function refiningWorker(status) {
  const name = 'er-i41r';
  const w = world({ rows: [row(1, 41, { status: 'refining', session: name })], cap: 1 });
  w.agent(name, { stage: 'refine', issue: 41, state: 'working', status });
  return w;
}

const verdict41 = (state, at, revision = 1) => ask(`<!-- dev-batch:verdict issue=41 revision=${revision} state=${state} -->`, new Date(at).toISOString());

test('#263 AC-1 AC-2 idle refine with a ready verdict releases its slot before stall', () => {
  const w = refiningWorker('idle');
  w.issues[41] = { refined: true, comments: [verdict41('ready', T(10, 1))] };
  const { stopped, launched } = w.tick(T(10, 5));
  const status = w.status()[41];
  w.tick(T(14, 1)); // Four hours after the last GitHub activity.
  assert.deepEqual({ stopped, launched, status, atFourHours: w.status()[41], judgments: w.pending().map(e => e.type) }, {
    stopped: ['er-i41r'], launched: ['er-i41a'], status: 'implementing', atFourHours: 'implementing', judgments: [],
  });
  assert.deepEqual(w.events().filter(e => e.type === 'stop').map(e => e.session), ['er-i41r']);
});

for (const [verdict, status] of [['owner', 'owner'], ['not-ready', 'blocked']]) {
  test(`#263 AC-2 idle refine stops on a current ${verdict} verdict`, () => {
    const w = refiningWorker('idle');
    w.issues[41] = { refined: true, comments: [verdict41(verdict, T(10, 1))] };
    const { stopped, launched } = w.tick(T(10, 5));
    assert.deepEqual([stopped, launched, w.status()[41]], [['er-i41r'], [], status]);
    if (verdict === 'not-ready') assert.deepEqual(w.pending().map(e => e.type), ['refine-not-ready']);
  });
}

const promptOrDone = [['idle', { state: 'working', status: 'idle' }], ['done', { state: 'done' }]];
for (const [verdict, expected, actions] of [
  ['ready', { status: 'implementing', session: 'er-i41a' }, { launched: ['er-i41a'], events: ['stop', 'launch', 'stage-done'] }],
  ['owner', { status: 'owner', next: 'decision needed on #41' }, { events: ['stop', 'owner-question'] }],
  ['not-ready', { status: 'blocked', next: 'refine: not ready' }, { events: ['stop', 'refine-not-ready'], judgments: ['refine-not-ready'] }],
]) {
  for (const [state, listing] of promptOrDone) {
    const tag = state === 'idle' ? '#263 AC-2' : '#265 AC-4 case 3';
    test(`${tag} a refiner that needed input returns ${state} with the ${verdict} verdict`, () => {
      const w = refiningWorker();
      w.set('er-i41r', 'blocked');
      checkTick(w, T(10, 1), [row(1, 41, { status: 'blocked', session: 'er-i41r', next: 'er-i41r needs input' })],
        { events: ['session-blocked'], judgments: ['session-blocked'] });

      Object.assign(w.agents[w.accts[0].dir][0], listing);
      w.issues[41] = { refined: true, comments: [verdict41(verdict, T(10, 2))] };
      checkTick(w, T(10, 5), [row(1, 41, { session: 'er-i41r', ...expected })], { stopped: ['er-i41r'], ...actions });
      assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['fact reached']);
    });
  }
}

test('#263 AC-2 requeuing after a failed stop releases the finished refiner before relaunch', () => {
  const w = refiningWorker('idle');
  w.issues[41] = { refined: true, comments: [verdict41('owner', T(10, 1))] };
  w.stopFails = true;
  const failed = w.tick(T(10, 5));
  assert.deepEqual([failed.launched, w.status()[41], w.sessions()[0].state], [[], 'owner', 'working']);
  assert.deepEqual(failed.events.filter(e => e.type === 'stop-failed').map(e => e.session), ['er-i41r']);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')), []);

  w.edit(l => { l.rows[0].status = 'queued'; });
  w.stopFails = false;
  const { stopped, launched } = w.tick(T(10, 10));
  assert.deepEqual([stopped, launched, w.ledger().rows[0].session], [['er-i41r'], ['er-i41r2'], 'er-i41r2']);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => [m.name, m.outcome]), [['er-i41r', 'fact reached']]);
});

test('#263 AC-2 releasing a hold stops a finished refiner at most once per tick after a usage limit', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold', session: 'er-i41r' })], cap: 1, accounts: ['A1', 'A2'] });
  w.agent('er-i41r', { stage: 'refine', issue: 41, state: 'working', status: 'idle' });
  writeTranscript(w.accts[0], w.records[0].sessionId, [graceNote, turnEnd]);
  w.issues[41] = { refined: true, comments: [verdict41('not-ready', T(10, 1))] };
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.stopFails = true;
  const failed = w.tick(T(10, 5));
  assert.deepEqual(failed.events.filter(e => e.type === 'stop-failed').map(e => e.session), ['er-i41r']);
  assert.deepEqual(failed.launched, []);
  w.stopFails = false;
  const { stopped, launched } = w.tick(T(10, 10));
  assert.deepEqual([stopped, launched], [['er-i41r'], ['er-i41r2']]);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['fact reached']);
});

test('#263 AC-2 an open task PR releases an idle refiner without a verdict', () => {
  const w = refiningWorker('idle');
  w.issues[41] = { pr: { number: 50 } };
  const { stopped, launched } = w.tick(T(10, 10));
  assert.deepEqual([stopped, launched, w.status()[41]], [['er-i41r'], ['er-pr50'], 'reviewing']);
});

function relaunchedRefiner(verdict, cap = 1) {
  const w = world({ rows: [row(1, 41)], cap });
  w.agent('er-i41r', { stage: 'refine', issue: 41, state: 'stopped' });
  w.issues[41] = { refined: true, verdict };
  assert.deepEqual(tick({ ...w.ctx(T(11)), refine: 41 }).launched, ['er-i41r2']);
  return w;
}

test('#267 AC-6 a new question takes precedence over the native launch verdict during owner selection', () => {
  const w = relaunchedRefiner('ready');
  w.set('er-i41r2', 'done');
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'unknown' }));
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['waiting', 'select --refine-owner coordinator or native at takeover', 'er-i41r2']);
  assert.deepEqual(w.pending().map(e => e.type), ['refine-owner-unknown']);

  const question = ask(question41().body, new Date(T(11, 6)).toISOString());
  w.issues[41].comments = [question];
  assert.deepEqual(w.tick(T(11, 10)).launched, []);
  assert.equal(w.status()[41], 'owner');
  assert.equal(w.ledger().rows[0].next, `[decision on #41](${question.url})`);
  assert.deepEqual(w.pending().map(e => e.type), ['refine-owner-unknown', 'owner-question']);
});

for (const verdict of ['owner', 'not-ready', 'ready']) {
  test(`#265 AC-3 case 1 done refiner retries past the old ${verdict} verdict`, () => {
    const w = relaunchedRefiner(verdict);
    w.set('er-i41r2', 'done');
    assert.deepEqual(w.tick(T(11, 5)).launched, ['er-i41r3']);
    assert.equal(w.sessions().at(-1).attempt, 2);
    assert.equal(w.status()[41], 'refining');
    assert.deepEqual(w.pending(), []);
  });

  test(`#265 AC-3 case 2 blocked refiner needs input despite the old ${verdict} verdict`, () => {
    const w = relaunchedRefiner(verdict);
    w.set('er-i41r2', 'blocked');
    const { launched, stopped } = w.tick(T(11, 5));
    const [r] = w.ledger().rows;
    assert.deepEqual([r.status, r.next], ['blocked', 'er-i41r2 needs input']);
    assert.deepEqual([launched, stopped], [[], []]);
    assert.deepEqual(w.tick(T(11, 10)).stopped, []);
    assert.deepEqual(w.pending().map(e => e.type), ['session-blocked']);
  });

  test(`#263 AC-2 a relaunched idle refiner waits past an older ${verdict} verdict on the same revision`, () => {
    const w = relaunchedRefiner(verdict);
    w.agents[w.accts[0].dir].at(-1).status = 'idle';
    const waiting = w.tick(T(11, 5));
    assert.deepEqual([waiting.stopped, waiting.launched, w.status()[41]], [[], [], 'refining']);

    w.issues[41].comments = [verdict41('ready', T(11, 6))];
    const done = w.tick(T(11, 10));
    assert.deepEqual([done.stopped, done.launched, w.status()[41]], [['er-i41r2'], ['er-i41a'], 'implementing']);
  });
}

test('#265 AC-3 requeuing after an owner reply launches a refiner despite the old ready verdict', () => {
  const w = relaunchedRefiner('ready');
  w.issues[41].comments = [ask(question41().body, new Date(T(11, 1)).toISOString())];
  w.set('er-i41r2', 'done');
  assert.deepEqual(w.tick(T(11, 5)).stopped, ['er-i41r2']);
  assert.equal(w.status()[41], 'owner');

  w.issues[41].comments.push(ask('Use CSV.', new Date(T(11, 6)).toISOString()));
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11, 10)).launched, ['er-i41r3']);
  assert.equal(w.status()[41], 'refining');
});

test('#265 AC-3 requeuing after input keeps the working refiner despite the old ready verdict', () => {
  const w = relaunchedRefiner('ready', 2);
  w.set('er-i41r2', 'blocked');
  w.tick(T(11, 5));
  assert.deepEqual(rowOf(w, 41), ['blocked', 'er-i41r2 needs input', 'er-i41r2']);

  w.set('er-i41r2', 'working');
  w.edit(l => { l.rows[0].status = 'queued'; });
  const { launched, stopped } = w.tick(T(11, 10));
  assert.deepEqual([launched, stopped], [[], []]);
  assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r2']);
});

test('#265 AC-3 restoring authorization retries refinement despite the old ready verdict', () => {
  const w = relaunchedRefiner('ready');
  w.set('er-i41r2', 'done');
  w.edit(l => { l.authorization = null; });
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', "waiting for the owner's authorization", 'er-i41r2']);
  w.edit(l => { l.authorization = AUTH; });
  assert.deepEqual(w.tick(T(11, 10)).launched, ['er-i41r3']);
});

test('#265 AC-3 case 4 two ended refiners without a new verdict exhaust the attempts', () => {
  const w = relaunchedRefiner('ready');
  w.set('er-i41r2', 'done');
  assert.deepEqual(w.tick(T(11, 5)).launched, ['er-i41r3']);
  w.set('er-i41r3', 'done');
  assert.deepEqual(w.tick(T(11, 10)).launched, []);
  const [r] = w.ledger().rows;
  assert.deepEqual([r.status, r.next], ['blocked', 'refine failed 2 attempts (er-i41r3)']);
  assert.deepEqual(w.pending().map(e => e.type), ['stage-failed']);
});

test('#265 AC-3 requeuing after two failed attempts starts refinement despite the old ready verdict', () => {
  const w = relaunchedRefiner('ready');
  w.set('er-i41r2', 'done');
  assert.deepEqual(w.tick(T(11, 5)).launched, ['er-i41r3']);
  w.set('er-i41r3', 'done');
  w.tick(T(11, 10));
  assert.deepEqual(rowOf(w, 41), ['blocked', 'refine failed 2 attempts (er-i41r3)', 'er-i41r3']);
  assert.deepEqual(w.tick(T(11, 12)).stopped, []);
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11, 15)).launched, ['er-i41r4']);
  assert.equal(w.sessions().at(-1).attempt, 1);
});

for (const state of ['done', 'blocked']) {
  for (const [verdict, status] of [['ready', 'implementing'], ['owner', 'owner'], ['not-ready', 'blocked']]) {
    test(`#265 AC-3 case 5 a new ${verdict} verdict decides a ${state} refiner`, () => {
      const w = relaunchedRefiner(verdict); // Same revision and state, different comment.
      w.issues[41].comments = [verdict41(verdict, T(11, 1))];
      w.set('er-i41r2', state);
      const { stopped, launched } = w.tick(T(11, 5));
      assert.deepEqual([stopped, launched, w.status()[41]], [['er-i41r2'], verdict === 'ready' ? ['er-i41a'] : [], status]);
      if (verdict === 'not-ready') assert.equal(w.ledger().rows[0].next, 'refine: not ready');
    });
  }
}

for (const method of ['takeover', 'tick']) {
  test(`#265 AC-3 case 6 a refiner adopted by ${method} accepts a verdict predating adoption`, () => {
    const name = 'er-i41r';
    const w = world({ rows: [row(1, 41, method === 'takeover' ? { status: 'refining', session: name } : {})] });
    w.issues[41] = { refined: true };
    w.agent(name, { record: false, state: 'working' });
    if (method === 'takeover') assert.deepEqual(reconcile(w.ctx(T(11))).adopted, [name]);
    else assert.deepEqual(tick({ ...w.ctx(T(11)), refine: 41 }).events.filter(e => e.type === 'adopt').map(e => e.session), [name]);
    w.set(name, 'done');
    assert.deepEqual(w.tick(T(11, 5)).launched, ['er-i41a']);
  });
}

test('#265 AC-3 case 7 a legacy refine record still accepts the current verdict', () => {
  const w = refiningWorker();
  w.issues[41] = { refined: true };
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(11)).launched, ['er-i41a']);
});

test('#265 AC-3 case 8 the task PR takes precedence over the launch verdict', () => {
  const w = relaunchedRefiner('owner');
  w.issues[41].pr = { number: 50 };
  w.set('er-i41r2', 'done');
  assert.deepEqual(w.tick(T(11, 5)).launched, ['er-pr50']);
  assert.equal(w.status()[41], 'reviewing');
});

test('#265 AC-3 a closed issue stops refinement despite the unchanged launch verdict', () => {
  const w = relaunchedRefiner('ready');
  w.issues[41].closed = 'NOT_PLANNED';
  w.set('er-i41r2', 'done');
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['blocked', 'issue closed (not planned) without a merged PR of this batch', 'er-i41r2']);
  assert.deepEqual(w.pending().map(e => e.type), ['issue-closed']);
});

for (const [name, revision, minute] of [
  ['#263 AC-1 AC-2 a ready verdict timestamped at launch keeps the slot until stall', 1, 0],
  ['#263 AC-2 an idle refiner with only a stale verdict holds its slot until stall', 2, 1],
]) {
  test(name, () => {
    const w = refiningWorker('idle');
    const node = issueNode(41, { refined: true });
    node.comments.nodes[1] = verdict41('ready', T(10, minute), revision);
    w.targets[REPO + '#41'] = node;
    const stall = T(14, minute);
    for (const [at, status] of [[T(10, 5), 'refining'], [stall - 60_000, 'refining'], [stall, 'blocked']]) {
      const { stopped, launched } = w.tick(at);
      assert.deepEqual([stopped, launched, w.status()[41]], [[], [], status]);
    }
    assert.deepEqual(w.pending().map(e => e.type), ['stall']);
  });
}

test('#263 AC-2 a ready verdict leaves a working refiner alone without idle status', () => {
  const w = refiningWorker();
  w.issues[41] = { refined: true, comments: [verdict41('ready', T(10, 1))] };
  const { stopped, launched } = w.tick(T(10, 5));
  assert.deepEqual([stopped, launched, w.status()[41]], [[], [], 'refining']);
});

for (const [stage, name, status, next, successor] of [
  ['implement', 'er-i41a', 'implementing', 'reviewing', 'er-pr50'],
  ['review', 'er-pr50', 'reviewing', 'merging', 'er-pr50m'],
  ['merge', 'er-pr50m', 'merging', 'merged', null],
]) {
  test(`an idle/working ${stage} worker stops once on its stage fact and the row reaches ${next} in one tick`, () => {
    const pr = stage === 'implement' ? null : 50;
    const w = world({ rows: [row(1, 41, { status, pr, session: name })], cap: 1 });
    w.issues[41] = { refined: true, pr: { number: 50, approved: stage !== 'implement', merged: stage === 'merge' } };
    const id = w.agent(name, { stage, pr, issue: 41, state: 'working', status: 'idle' });

    const result = w.tick(T(14, 5));
    assert.deepEqual(w.claudeCalls.filter(c => c.args[0] === 'stop').map(c => c.args), [['stop', id]]);
    assert.deepEqual(result.stopped, [name]);
    assert.deepEqual(result.events.filter(e => e.type === 'stop').map(e => e.session), [name]);
    assert.deepEqual(result.launched, successor ? [successor] : []);
    assert.equal(w.status()[41], next);
    assert.equal(w.ledger().rows[0].pr, 50);
    if (successor) assert.match(w.launches()[0].args.at(-1), stage === 'implement' ? /^\/dev-review-pr pr=50 / : /^\/dev-merge pr=50 /);

    w.set(name, 'working'); // The CLI can still show the same idle prompt after a successful stop.
    w.tick(T(14, 6));
    assert.equal(w.events().filter(e => e.type === 'stop' && e.session === name).length, 1);
  });
}

for (const state of ['blocked', 'stopped', 'failed']) {
  for (const [n, stage, session, issue, status, launches] of [
    [1, 'implement', 'er-i41a', () => ({ pr: { number: 50 } }), 'reviewing', ['er-pr50']],
    [2, 'review', 'er-pr50', () => ({ pr: { number: 50, approved: true } }), 'merging', ['er-pr50m']],
    [3, 'refine', 'er-i41r', () => ({ comments: [verdict41('ready', T(10, 1))] }), 'implementing', ['er-i41a']],
    [4, 'implement', 'er-i41a', () => ({ pr: { number: 50 }, comments: [question41()] }), 'owner', []],
  ]) {
    test(`#267 AC-2 case ${n} ${state} ${stage} leaves the input wait for ${status}`, () => {
      const pr = stage === 'review' ? 50 : null;
      const w = world({ rows: [row(1, 41, { status: 'blocked', session, pr, next: `${session} needs input` })], cap: 1 });
      w.issues[41] = { refined: true, ...issue() };
      w.agent(session, { stage, issue: 41, pr, state });
      const { stopped, launched } = w.tick(T(11));
      assert.equal(w.status()[41], status);
      assert.deepEqual(launched, launches);
      assert.deepEqual(stopped, state === 'blocked' ? [session] : []);
      assert.deepEqual(w.pending().map(e => e.type), status === 'owner' ? ['owner-question'] : []);
    });
  }
}

test('#267 AC-2 a limited implementer with an open PR leaves the input wait for review', () => {
  const w = world({ rows: [row(1, 41, inputWait)], accounts: ['A1', 'A2'], cap: 1 });
  w.issues[41] = { refined: true, pr: { number: 50 } };
  const id = w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'blocked' });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
  const { stopped, launched } = w.tick(T(11));
  assert.equal(w.sessions()[0].limited, true);
  assert.deepEqual([stopped, launched], [['er-i41a'], ['er-pr50']]);
  assert.deepEqual(rowOf(w, 41), ['reviewing', '', 'er-pr50']);
  assert.deepEqual(w.pending(), []);
});

for (const state of ['blocked', 'stopped', 'failed', 'done', 'unknown', 'working']) {
  test(`#267 AC-2 case 5 ${state} implementer ${state === 'working' ? 'returns to work' : 'keeps the input wait'}`, () => {
    const w = world({ rows: [row(1, 41, inputWait)] });
    const hasPr = state === 'unknown' || state === 'working';
    w.issues[41] = { refined: true, pr: hasPr ? { number: 50 } : null };
    w.agent('er-i41a', { stage: 'implement', issue: 41, state: state === 'unknown' ? 'blocked' : state });
    if (state === 'unknown') w.unreadable.add(w.accts[0].dir);
    const { launched, stopped } = w.tick(T(11));
    assert.deepEqual([launched, stopped], [[], []]);
    assert.deepEqual(rowOf(w, 41).slice(0, 2), state === 'working' ? ['implementing', ''] : ['blocked', inputWait.next]);
  });
}

for (const [state, listing] of promptOrDone) {
  for (const [n, stage, session, next, successor] of [
    [1, 'implement', 'er-i41a', 'reviewing', 'er-pr50'],
    [2, 'review', 'er-pr50', 'merging', 'er-pr50m'],
  ]) {
    test(`#265 AC-4 case ${n} ${state} ${stage} worker clears the input wait and launches ${successor}`, () => {
      const pr = stage === 'review' ? 50 : null;
      const w = world({ rows: [row(1, 41, { status: 'blocked', session, pr, next: `${session} needs input` })], cap: 1 });
      w.issues[41] = { refined: true, pr: { number: 50, approved: stage === 'review' } };
      w.agent(session, { stage, issue: 41, pr, ...listing });
      const { stopped, launched } = w.tick(T(11));
      assert.deepEqual([stopped, launched, w.status()[41]], [[session], [successor], next]);
      assert.deepEqual(w.pending(), []);
    });
  }

  for (const reason of ['cap', 'hold']) {
    test(`#265 AC-4 case 4 ${reason} defers review after the ${state} implementer clears the input wait`, () => {
      const rows = [row(1, 41, inputWait)];
      if (reason === 'cap') rows.push(row(2, 42, { status: 'refining', session: 'er-i42r' }));
      const w = world({ rows, cap: 1 });
      w.issues[41] = { refined: true, pr: { number: 50 }, labels: reason === 'hold' ? ['hold'] : [] };
      w.agent('er-i41a', { stage: 'implement', issue: 41, ...listing });
      if (reason === 'cap') w.agent('er-i42r', { stage: 'refine', issue: 42, state: 'working' });
      const { stopped, launched } = w.tick(T(11));
      assert.deepEqual([stopped, launched, w.status()[41]], [['er-i41a'], [], 'implementing']);
      assert.doesNotMatch(w.ledger().rows[0].next, /needs input/);
    });
  }
}

for (const state of ['done', 'blocked']) {
  test(`#265 AC-4 case 5 a ${state} implementer without a PR keeps the input wait`, () => {
    const w = world({ rows: [row(1, 41, inputWait)] });
    w.issues[41] = { refined: true };
    w.agent('er-i41a', { stage: 'implement', issue: 41, state });
    const { stopped, launched } = w.tick(T(11));
    const [r] = w.ledger().rows;
    assert.deepEqual([stopped, launched, r.status, r.next], [[], [], 'blocked', 'er-i41a needs input']);
  });
}

for (const merged of [false, true]) {
  test(`#265 AC-4 case 5 a merge worker at its prompt leaves the input wait, merged=${merged}`, () => {
    const session = 'er-pr50m';
    const w = world({ rows: [row(1, 41, { status: 'blocked', session, pr: 50, next: `${session} needs input` })] });
    w.issues[41] = { refined: true, pr: { number: 50, approved: true, merged } };
    w.agent(session, { stage: 'merge', issue: 41, pr: 50, state: 'working', status: 'idle' });
    const { stopped, launched } = w.tick(T(11));
    const [r] = w.ledger().rows;
    assert.deepEqual([stopped, launched, r.status, r.next], [merged ? [session] : [], [], merged ? 'merged' : 'merging', '']);
  });
}

test('an idle relaunched implementer releases its slot when a new task PR replaces its closed PR', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', pr: 49, session: 'er-i41a' })], cap: 1 });
  const closed = { number: 49, closed: true };
  w.issues[41] = { refined: true, pr: closed };
  w.agent('er-i41a', { stage: 'implement', issue: 41, pr: 49, state: 'stopped' });
  assert.deepEqual(w.tick(T(10, 5)).launched, ['er-i41a2']);
  const worker = w.sessions().at(-1);
  assert.equal(worker.pr, closed.number);

  w.issues[41] = { refined: true, pr: { number: 50 }, mention: closed };
  w.agents[w.accts[0].dir].find(a => a.id === worker.id).status = 'idle';
  const result = w.tick(T(10, 10));
  assert.deepEqual([result.stopped, result.launched], [['er-i41a2'], ['er-pr50']]);
  assert.deepEqual(result.events.filter(e => e.type === 'stop').map(e => e.session), ['er-i41a2']);
  assert.equal(w.status()[41], 'reviewing');
});

for (const graceNote of [false, true]) {
  const outcome = graceNote ? 'keeps its limited slot through four hours' : 'keeps its slot until stall';
  test(`an idle/working implementation without its PR ${outcome} (grace note=${graceNote})`, () => {
    const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 42)], cap: 1 });
    w.issues[41] = { refined: true };
    const id = w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'working', status: 'idle' });
    if (graceNote) {
      writeTranscript(w.accts[0], `session-${id}`, [
        { type: 'user', isMeta: true, usageLimitNote: 'wrap_up' }, { type: 'system', subtype: 'turn_duration' },
      ]);
      for (const now of [T(13, 59), T(14)]) {
        const result = w.tick(now);
        assert.deepEqual(w.events().filter(e => e.type === 'limit').map(e => e.session), ['er-i41a']);
        assert.deepEqual(w.loop().cooling, { A1: T(14, 59) });
        assert.deepEqual(w.sessions().map(s => [s.id, s.state, s.limited, s.attempt]), [[id, 'limited', 'grace', 1]]);
        assert.deepEqual([result.stopped, result.launched], [[], []]);
        assert.deepEqual(w.status(), { 41: 'implementing', 42: 'queued' });
        assert.equal(w.pending().some(e => e.type === 'stall'), false);
      }
      return;
    }
    for (const [now, status, judgments] of [[T(13, 59), 'implementing', []], [T(14), 'blocked', ['stall']]]) {
      const result = w.tick(now);
      assert.deepEqual([result.stopped, result.launched], [[], []]);
      assert.deepEqual(w.sessions().map(s => [s.id, s.state, s.attempt]), [[id, 'working', 1]]);
      assert.deepEqual(w.status(), { 41: status, 42: 'queued' });
      assert.deepEqual(w.pending().map(e => e.type), judgments);
      assert.deepEqual(w.loop().cooling, {});
    }
  });
}

test('an idle/working reviewer keeps its slot when its approval names an older head', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' })], cap: 1 });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true, reviewedHead: 'c'.repeat(40) } };
  w.agent('er-pr50', { stage: 'review', pr: 50, issue: 41, state: 'working', status: 'idle' });
  const result = w.tick(T(13, 59));
  assert.deepEqual([result.stopped, result.launched], [[], []]);
  assert.equal(w.status()[41], 'reviewing');
  assert.deepEqual(w.sessions().map(s => [s.state, s.attempt]), [['working', 1]]);
});

test('a failed stop of an idle/working implementer holds the last slot until the stop succeeds', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })], cap: 1 });
  w.issues[41] = { refined: true, pr: { number: 50 } };
  w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'working', status: 'idle' });
  w.stopFails = true;
  const failed = w.tick(T(11));
  assert.deepEqual([failed.stopped, failed.launched, w.sessions()[0].state], [[], [], 'working']);
  w.stopFails = false;
  const retried = w.tick(T(11, 5));
  assert.deepEqual([retried.stopped, retried.launched], [['er-i41a'], ['er-pr50']]);
});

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

for (const end of ['done', 'stopped']) test(`#171 #228 resumed Claude work has one complete metrics record after ${end}`, () => {
  const { w, sessionId, metrics, attempts, poll } = finishedImplementation();
  const project = join(w.accts[0].dir, 'projects', 'fixture');
  mkdirSync(project, { recursive: true });
  const transcript = join(project, `${sessionId}.jsonl`);
  const request = (id, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens) => ({
    type: 'assistant', message: { id, usage: { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens } },
  });
  const compact = (timestamp, trigger, preTokens, postTokens) => ({
    type: 'system', subtype: 'compact_boundary', timestamp, compactMetadata: { trigger, preTokens, postTokens },
  });
  const append = (...entries) => fs.appendFileSync(transcript, entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  const before = new Date(T(10, 2)).toISOString(), after = new Date(T(10, 12)).toISOString();
  append(request('first', 2, 3, 5, 7), compact(before, 'auto', 100, 40), { type: 'cost-state', totalCostUSD: 0.25 });
  poll(5, 'done', 'stop');
  const original = metrics();
  assert.deepEqual(original.map(m => m.requests), [1]);
  assert.deepEqual(original[0].tokens, { input: 2, output: 3, cacheWrite: 5, cacheRead: 7 });
  const firstBoundary = { at: before, trigger: 'auto', pre: 100, post: 40 };
  assert.deepEqual(original[0].compactions, [firstBoundary]);
  assert.equal(original[0].costUsd, 0.25);

  const journal = join(w.dir, 'metrics.jsonl');
  const other = { ...original[0], sessionId: 'another-session' };
  fs.appendFileSync(journal, JSON.stringify(other) + '\n');
  const resumed = poll(10, 'working');
  assert.deepEqual([resumed.state, resumed.endedAt, attempts()], ['working', null, 1]);
  assert.deepEqual(metrics(), original);
  append(request('second', 11, 13, 17, 19), compact(after, 'manual', 140, 55), { type: 'cost-state', totalCostUSD: 0.75 });
  const finished = poll(15, end, end === 'done' ? 'stop' : undefined);
  assert.deepEqual([finished.state, finished.endedAt], ['stopped', new Date(T(10, 15)).toISOString()]);
  const final = metrics();
  assert.deepEqual(final.map(m => m.requests), [2]);
  assert.deepEqual(final[0].tokens, { input: 13, output: 16, cacheWrite: 22, cacheRead: 26 });
  assert.deepEqual(final[0].compactions, [firstBoundary, { at: after, trigger: 'manual', pre: 140, post: 55 }]);
  assert.equal(final[0].costUsd, 0.75);
  assert.deepEqual(lines(journal), [final[0], other]);
  assert.deepEqual(poll(20, 'done'), finished);
  assert.equal(attempts(), end === 'done' ? 2 : 1);
  assert.deepEqual(lines(journal), [final[0], other]);
});

test('a resumed Claude session replaces only its last metrics line in a journal with duplicates', () => {
  const { w, sessionId, poll } = finishedImplementation();
  const first = { type: 'cost-state', totalCostUSD: 0.25 };
  writeTranscript(w.accts[0], sessionId, [first]);
  poll(5, 'done', 'stop');
  const journal = join(w.dir, 'metrics.jsonl');
  const original = readFileSync(journal, 'utf8');
  const other = '{"sessionId": "another-session", "costUsd": 1}\n';
  fs.appendFileSync(journal, other + original);

  poll(10, 'working');
  writeTranscript(w.accts[0], sessionId, [first, { type: 'cost-state', totalCostUSD: 0.75 }]);
  poll(15, 'done', 'stop');
  const updated = readFileSync(journal, 'utf8');
  assert.ok(updated.startsWith(original + other));
  const last = JSON.parse(updated.slice(original.length + other.length));
  assert.equal(last.sessionId, sessionId);
  assert.equal(last.costUsd, 0.75);
});

test('#228 a resumed Claude session keeps its first metrics row when its transcript is missing', () => {
  const { w, sessionId, metrics, poll } = finishedImplementation();
  const project = join(w.accts[0].dir, 'projects', 'fixture');
  mkdirSync(project, { recursive: true });
  const transcript = join(project, `${sessionId}.jsonl`);
  const usage = { input_tokens: 2, output_tokens: 3, cache_creation_input_tokens: 5, cache_read_input_tokens: 7 };
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { id: 'first', usage } }) + '\n');
  poll(5, 'done', 'stop');
  const firstStop = metrics();
  assert.deepEqual(firstStop.map(m => m.requests), [1]);
  assert.deepEqual(firstStop[0].tokens, { input: 2, output: 3, cacheWrite: 5, cacheRead: 7 });

  assert.equal(poll(10, 'working').state, 'working');
  rmSync(transcript);
  const ended = poll(15, 'stopped');
  assert.deepEqual([ended.endedAt, ended.metrics], [new Date(T(10, 15)).toISOString(), true]);
  assert.deepEqual(metrics(), firstStop, 'the missing transcript preserves the first-stop row');
  assert.deepEqual(poll(20, 'done'), ended);
  assert.deepEqual(metrics(), firstStop);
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

test('C1: a merged mention after implementation starts cannot release a dependent or finish a batch', () => {
  const task = row(1, 41, { status: 'reviewing', pr: 50 });
  const dependent = row(2, 42, { deps: [41], batch: 2, status: 'waiting' });
  for (const rows of [[task, dependent], [task]]) {
    const w = world({ rows });
    w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'stopped' });
    w.issues[41] = { mention: { number: 50, merged: true } };
    const tick = w.tick(T(11));
    assert.deepEqual(tick.launched, []);
    assert.equal(w.status()[42], rows.length === 2 ? 'waiting' : undefined);
    assert.ok(!w.events().some(e => e.type === 'batch-complete'));
    const { status, next, pr } = w.ledger().rows[0];
    assert.deepEqual([status, next, pr], ['merging', 'merged; waiting for the issue to close', 50]);
  }
});

for (const [name, status, next] of [['A', 'merging', 'merged; waiting for the issue to close'], ['B', 'reviewing', '']]) {
  test(`#261 AC-1 case ${name}: completing the issue from ${status} releases the dependent in the same tick`, () => {
    const task = row(1, 41, { status, next, pr: 50, head: 'bbbbbbb' });
    const dependent = row(2, 42, { deps: [41], batch: 2, status: 'waiting' });
    const w = world({ rows: [task, dependent] });
    w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'stopped' });
    if (status === 'reviewing') w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50, state: 'done' });
    w.issues[41] = { closed: 'COMPLETED', mention: { number: 50, merged: true } };
    const tick = w.tick(T(11));
    const [done, dispatched] = w.ledger().rows;
    assert.deepEqual([done.status, done.pr, done.head, done.next, w.pending().map(e => e.type)], ['merged', 50, 'aaaaaaa', '', []]);
    assert.deepEqual([dispatched.status, tick.launched], ['refining', ['er-i42r']]);
    assert.deepEqual(tick.stopped, status === 'reviewing' ? ['er-pr50m'] : []);
  });
}

test('#261 AC-2 case 4: a row blocked at issue-closed recovers without an owner edit', () => {
  const next = 'issue closed (completed) without a merged PR of this batch';
  const w = world({ rows: [row(1, 41, { status: 'blocked', next, pr: 50, head: 'bbbbbbb' })] });
  w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'stopped' });
  w.issues[41] = { closed: 'COMPLETED', mention: { number: 50, merged: true } };
  w.tick(T(11));
  const [done] = w.ledger().rows;
  assert.deepEqual([done.status, done.pr, done.head, done.next], ['merged', 50, 'aaaaaaa', '']);
  assert.ok(!w.pending().some(e => e.type === 'issue-closed'));
});

for (const [name, closed, merged, pr, reason] of [
  ['case 1: not planned', 'NOT_PLANNED', true, null, 'not planned'],
  ['case 1: duplicate', 'DUPLICATE', true, null, 'duplicate'],
  ['case 2: open PR', 'COMPLETED', false, null, 'completed'],
  ['case 4: another login’s merged closing PR', 'COMPLETED', true, { number: 51, author: 'someone-else', merged: true }, 'completed'],
]) {
  test(`#261 AC-4 ${name} blocks the row and keeps its dependent waiting`, () => {
    const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50 }), row(2, 42, { deps: [41], batch: 2 })] });
    w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'stopped' });
    w.issues[41] = { closed, mention: { number: 50, merged }, pr };
    assert.deepEqual(w.tick(T(11)).launched, []);
    assert.deepEqual(w.status(), { 41: 'blocked', 42: 'waiting' });
    assert.equal(w.ledger().rows[0].next, `issue closed (${reason}) without a merged PR of this batch`);
    assert.deepEqual(w.pending().map(e => [e.type, e.task]), [['issue-closed', 41]]);
  });
}

test('C1: a body edit drops the PR from review without launching another review or merge', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' })] });
  w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50, state: 'working' });
  w.issues[41] = { refined: true, pr: { number: 50 } };
  w.tick(T(11));
  assert.equal(w.ledger().rows[0].pr, 50);

  w.set('er-pr50', 'done');
  w.issues[41] = { refined: true, mention: { number: 50 } };
  const tick = w.tick(T(11, 5));
  const { pr, head } = w.ledger().rows[0];
  assert.deepEqual([pr, head, tick.launched], [null, null, ['er-i41a']]);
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

function otherBatchMerge(state) {
  const w = world({ rows: [row(1, 42)], accounts: ['A1', 'A2'] });
  w.issues[42] = { pr: { number: 51, approved: true } };
  const other = join(dirname(w.dir), 'i99');
  mkdirSync(other);
  const startedAt = new Date(T(9)).toISOString();
  writeFileSync(w.lock, JSON.stringify({ key: 'i99', issue: 7, at: startedAt }));
  writeFileSync(join(other, 'settings.json'), JSON.stringify({ accounts: w.accts, repo: REPO, cwd: '/w' }));
  writeFileSync(join(other, 'sessions.json'), '[]');
  const failedMerges = state === 'failedMerges is not a list' ? {} : [{ issue: 7, pr: 70, name: 'er-pr70m', account: 'A1', startedAt }];
  if (state !== 'no file') writeFileSync(join(other, 'loop.json'),
    state === 'invalid' ? '{' : state === 'no entries' ? '{}' : JSON.stringify({ failedMerges }));
  if (state === 'unreadable') w.unreadable.add(w.accts[0].dir);
  if (['working', 'blocked', 'done'].includes(state)) w.agent('er-pr70m', { state, record: false });
  return w;
}

for (const [n, state] of [[1, 'working'], [1, 'blocked'], [2, 'unreadable'], [4, 'invalid'], [4, 'failedMerges is not a list']]) {
  test(`#298 AC-4 case ${n} i99 keeps the lock (${state})`, () => {
    const w = otherBatchMerge(state);
    assert.deepEqual(w.tick(T(10)).launched, []);
    assert.equal(lockIn(w, REPO).key, 'i99');
    assert.deepEqual(rowOf(w, 42), waitingForLock);
  });
}

for (const [n, state] of [[3, 'done'], [3, 'absent'], [5, 'no file'], [5, 'no entries']]) {
  test(`#298 AC-4 case ${n} i99 releases the lock (${state})`, () => {
    const w = otherBatchMerge(state);
    assert.deepEqual(w.tick(T(10)).launched, ['er-pr51m']);
    assert.equal(lockIn(w, REPO).key, 'i40');
  });
}

test('#298 AC-4 case 1 in v=2 i99 keeps only the second repository’s lock while el-pr70m runs', () => {
  const w = v2world([row2(1, LIB, 42)]);
  w.issues[lib(42)] = { pr: { number: 51, approved: true } };
  const other = join(dirname(w.dir), 'i99');
  mkdirSync(other);
  const startedAt = new Date(T(9)).toISOString();
  const lock = { key: 'i99', issue: 7, at: startedAt };
  writeFileSync(w.lock, JSON.stringify(lock));
  mkdirSync(dirname(lockOf(w, LIB)), { recursive: true });
  writeFileSync(lockOf(w, LIB), JSON.stringify({ ...lock, home: REPO }));
  writeFileSync(join(other, 'settings.json'), JSON.stringify({ accounts: w.accts, repo: REPO, repos: w.ctx().settings.repos }));
  writeFileSync(join(other, 'sessions.json'), '[]');
  const merge = { repo: LIB, issue: 7, pr: 70, name: 'el-pr70m', account: 'A1', startedAt };
  writeFileSync(join(other, 'loop.json'), JSON.stringify({ failedMerges: [merge] }));
  w.agent('el-pr70m', { repo: LIB, state: 'working', record: false });
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.equal(lockIn(w, LIB)?.key, 'i99');
  assert.equal(lockIn(w, REPO), null);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
  w.set('el-pr70m', 'done');
  assert.deepEqual(w.tick(T(10, 5)).launched, ['el-pr51m']);
});

test('#298 AC-4 case 3 i99 gets two minutes for its remembered merge to appear', () => {
  const w = otherBatchMerge('absent');
  assert.deepEqual(w.tick(T(9, 1)).launched, []);
  assert.equal(lockIn(w, REPO).key, 'i99');
  assert.deepEqual(w.tick(T(9, 2)).launched, ['er-pr51m']);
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

const melbourneLimit = "You've hit your 5-hour limit · resets 8am (Australia/Melbourne)";
const limitEntry = (timestamp, text) => ({
  type: 'assistant', timestamp, isApiErrorMessage: true,
  message: { content: [{ type: 'text', text }] },
});

test('rereading a blocked worker’s time-only reset expires only that message’s cooling', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })] });
  w.issues[41] = { refined: true };
  const id = w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'blocked' });
  const sessionId = `session-${id}`;
  const otherLimit = melbourneLimit.replace('5-hour', 'weekly');
  w.logs[id] = `${melbourneLimit}\n${otherLimit}\nResumed\n⎿  ${melbourneLimit}\n`;
  const previous = limitEntry('2026-12-08T19:36:00Z', melbourneLimit);
  const original = limitEntry('2026-12-09T19:36:00Z', melbourneLimit);
  writeTranscript(w.accts[0], sessionId, [previous, original]);
  const first = w.tick(Date.parse('2026-12-09T19:40:00Z'));
  assert.deepEqual(w.loop().cooling, { A1: Date.parse('2026-12-09T21:00:00Z') });
  assert.equal(w.sessions()[0].state, 'limited');
  assert.equal(first.events.find(e => e.type === 'limit')?.detail, 'usage limit; A1 cools until 2026-12-09T21:00:00.000Z');

  const later = '2026-12-09T21:12:00Z';
  writeTranscript(w.accts[0], sessionId, [previous, original, limitEntry(later, otherLimit),
    { ...limitEntry(later, melbourneLimit), sessionId: 'another-session' }, { type: 'system', timestamp: later }]);
  const retry = w.tick(Date.parse('2026-12-09T21:17:00Z'));
  assert.deepEqual(w.loop().cooling, {});
  assert.ok(!w.pending().some(e => e.type === 'session-blocked'));
  assert.deepEqual([retry.stopped, retry.launched], [['er-i41a'], ['er-i41a2']]);
  assert.deepEqual([w.status()[41], w.sessions().at(-1).attempt], ['implementing', 1]);
  assert.equal(w.events().filter(e => e.type === 'limit').length, 1);
});

for (const observed of ['21:00', '21:17']) {
  test(`a limit first observed at ${observed} reports its 21:00 reset and preserves independent cooling`, () => {
    const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })] });
    w.issues[41] = { refined: true };
    const id = w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'blocked' });
    w.logs[id] = melbourneLimit;
    writeTranscript(w.accts[0], `session-${id}`, [limitEntry('2026-12-09T19:36:00Z', melbourneLimit)]);
    const independent = { A1: Date.parse('2026-12-09T22:00:00Z') };
    writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ cooling: independent }));
    const result = w.tick(Date.parse(`2026-12-09T${observed}:00Z`));
    assert.deepEqual(w.loop().cooling, independent);
    assert.equal(result.events.find(e => e.type === 'limit')?.detail, 'usage limit reset at 2026-12-09T21:00:00.000Z');
  });
}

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

test('a blocked usage-limit stop is retried when a failed log read still reports the limit', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })], accounts: ['A1', 'A2'] });
  w.issues[41] = { refined: true };
  const id = w.agent('er-i41a', { state: 'blocked', stage: 'implement', issue: 41 });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
  w.stopFails = true;
  const first = w.tick(T(12));
  assert.deepEqual(first.events.filter(e => e.type === 'stop-failed').map(e => e.session), ['er-i41a']);
  assert.equal(w.sessions()[0].limited, true);

  w.stopFails = false;
  const ctx = w.ctx(T(12, 5));
  ctx.claude = (cmd, args, opts) => args[0] === 'logs' && args[1] === id
    ? { code: 1, stdout: w.logs[id], stderr: 'read failed' } : w.claude(cmd, args, opts);
  const { stopped, launched } = tick(ctx);
  assert.deepEqual([stopped, launched], [['er-i41a'], ['er-i41a2']]);
  const [current] = w.ledger().rows;
  const replacement = w.sessions().at(-1);
  assert.deepEqual([current.status, current.session], ['implementing', 'er-i41a2']);
  assert.deepEqual([replacement.account, replacement.attempt], ['A2', 1]);
});

const graceNote = { type: 'user', isMeta: true, usageLimitNote: 'wrap_up' };
const turnEnd = { type: 'system', subtype: 'turn_duration' };
const resetText = "You've hit your 5-hour limit · resets 2:10am (Australia/Melbourne)";
const graceTurn = [graceNote, { type: 'assistant', message: { content: 'Checking progress.' } },
  { type: 'user', message: { content: [{ type: 'tool_result', content: resetText }] } }, turnEnd];
const inputWait = { status: 'blocked', session: 'er-i41a', next: 'er-i41a needs input' };

function graceWorld({ accounts, rows, cap, entries = graceTurn } = {}) {
  const w = world({ accounts, rows: rows ?? [row(1, 41, { status: 'implementing', session: 'er-i41a' })], cap });
  w.issues[41] = { refined: true };
  w.id = w.agent('er-i41a', { state: 'working', stage: 'implement', issue: 41 });
  w.records[0].startedAt = new Date(T(13)).toISOString();
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.listed = w.agents[w.accts[0].dir][0];
  const project = join(w.accts[0].dir, 'projects', 'example-checkout');
  mkdirSync(project, { recursive: true });
  w.transcript = (...entries) => writeFileSync(join(project, w.listed.sessionId + '.jsonl'),
    entries.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry)).join('\n') + '\n');
  if (entries) w.transcript(...entries);
  w.limits = () => w.events().filter(e => e.type === 'limit').map(e => e.session);
  return w;
}

test('AC-1a,b and AC-2a: a completed grace turn cools once, keeps its slot, and relaunches at reset', () => {
  const w = graceWorld({ rows: [row(1, 42), row(2, 41, { status: 'implementing', session: 'er-i41a' })], cap: 1 });
  for (const now of [T(13, 45), T(13, 50), T(15, 5)]) {
    const result = w.tick(now);
    assert.deepEqual([result.launched, result.stopped, w.sessions()[0].state, w.loop().cooling, w.limits()],
      [[], [], 'limited', { A1: T(15, 10) }, ['er-i41a']]);
    assert.equal(w.status()[42], 'queued');
  }
  const result = w.tick(T(15, 10));
  assert.deepEqual([result.stopped, result.launched], [['er-i41a'], ['er-i41a2']]);
  assert.deepEqual(w.sessions().map(s => [s.account, s.attempt]), [['A1', 1], ['A1', 1]]);
  assert.deepEqual(w.events().filter(e => ['stop', 'launch'].includes(e.type)).map(e => [e.type, e.task]), [['stop', 41], ['launch', 41]]);
});

for (const [name, entries, snapshot, until] of [
  ['AC-1c bookkeeping after the turn end', [...graceTurn, { type: 'pr-link' }, { type: 'system', subtype: 'bridge_status' }], {}, T(15, 10)],
  ['AC-1d latest saturated window', [graceNote, turnEnd], {
    five_hour: { used_percentage: 100, resets_at: T(16) / 1000 }, seven_day: { used_percentage: 100, resets_at: T(17) / 1000 },
  }, T(17)],
  ['AC-1e one hour from observation', [graceNote, turnEnd], { five_hour: { used_percentage: 99, resets_at: T(16) / 1000 } }, T(14, 45)],
]) {
  test(name, () => {
    const w = graceWorld({ entries });
    writeFileSync(join(w.accts[0].dir, 'dev-batch-usage.json'), JSON.stringify(snapshot));
    w.tick(T(13, 45));
    assert.deepEqual([w.sessions()[0].state, w.limits(), w.loop().cooling.A1], ['limited', ['er-i41a'], until]);
  });
}

test('AC-2b: an eligible second account takes the grace-stopped worker at the same attempt immediately', () => {
  const w = graceWorld({ accounts: ['A1', 'A2'] });
  const result = w.tick(T(13, 45));
  assert.deepEqual([result.stopped, result.launched, w.limits()], [['er-i41a'], ['er-i41a2'], ['er-i41a']]);
  assert.deepEqual(w.sessions().map(s => [s.account, s.attempt, s.state]), [['A1', 1, 'stopped'], ['A2', 1, 'working']]);
});

test('a grace-limited worker holds the cap even when another stage could use an available account', () => {
  const w = graceWorld({ accounts: ['A1', 'A2'], cap: 1,
    rows: [row(1, 42), row(2, 41, { status: 'implementing', session: 'er-i41a' })] });
  const ctx = w.ctx(T(13, 45));
  ctx.settings.roleAccounts = { impl: ['A1'] };
  assert.deepEqual(tick(ctx).launched, []);
  ctx.settings.cap = 2;
  assert.deepEqual(tick({ ...ctx, now: T(13, 50) }).launched, ['er-i42r']);
  assert.deepEqual(w.sessions().map(s => [s.state, s.account]), [['limited', 'A1'], ['working', 'A2']]);
});

for (const [name, entries, condition] of [
  ['AC-3a later user entry', [...graceTurn, { type: 'user' }]],
  ['AC-3b later assistant entry', [...graceTurn, { type: 'assistant' }]],
  ['AC-3c open grace turn', graceTurn.slice(0, -1)],
  ['AC-3d metered worker', graceTurn, 'metered'],
  ['AC-3e missing transcript', null],
  ['AC-3e unreadable transcript', null, 'unreadable'],
  ['no native session in the listing', graceTurn, 'missing ID'],
  ['non-entry inside grace turn', [graceNote, 'null', turnEnd]],
  ['blank line inside grace turn', [graceNote, ' ', turnEnd]],
  ['blank line after turn end', [...graceTurn, '']],
  ['partial entry after turn end', [...graceTurn, '{"type":']],
]) {
  test(name, () => {
    const w = graceWorld({ entries });
    if (condition === 'metered') w.auth[w.accts[0].dir] = ok({ loggedIn: true, apiProvider: 'bedrock' });
    if (condition === 'missing ID') delete w.listed.sessionId;
    if (condition === 'unreadable') mkdirSync(join(w.accts[0].dir, 'projects', 'example-checkout', w.listed.sessionId + '.jsonl'));
    const result = w.tick(T(13, 45));
    assert.deepEqual([result.launched, result.stopped, w.sessions()[0].state, w.loop().cooling, w.limits()], [[], [], 'working', {}, []]);
  });
}

test('AC-3f: work after a recorded grace stop clears the worker limit and preserves the account reset', () => {
  for (const type of ['user', 'assistant']) {
    const w = graceWorld();
    w.tick(T(13, 45));
    w.transcript(...graceTurn, { type });
    for (const [now, cooling] of [[T(13, 50), { A1: T(15, 10) }], [T(15, 10), {}]]) {
      const result = w.tick(now);
      assert.deepEqual([result.stopped, result.launched, w.sessions()[0].state, w.sessions()[0].limited, w.loop().cooling, w.limits()],
        [[], [], 'working', undefined, cooling, ['er-i41a']]);
    }
  }
});

test('a note is handled once per native session across restarts, including an anonymous note', () => {
  const w = graceWorld();
  const a = w.listed.sessionId;
  w.tick(T(13, 45));
  rmSync(join(w.dir, 'loop.json'));
  w.listed.sessionId = 'native-B';
  w.transcript({ ...graceNote, uuid: 'note-2' }, turnEnd);
  w.tick(T(13, 50));
  w.listed.sessionId = a;
  w.tick(T(13, 55));
  assert.deepEqual([w.limits(), w.loop().cooling, w.sessions()[0].graceNotes.length],
    [['er-i41a', 'er-i41a'], { A1: T(15, 10) }, 2]);
  w.set('er-i41a', 'blocked');
  w.logs[w.id] = "You've hit your session limit · resets 4pm (UTC)";
  w.tick(T(14));
  rmSync(join(w.dir, 'loop.json'));
  w.set('er-i41a', 'working');
  w.tick(T(14, 5));
  assert.deepEqual([w.sessions()[0].coolUntil, w.loop().cooling, w.limits().length], [T(16), { A1: T(16) }, 2]);
});

test('the note timestamp anchors a past reset and an invalid entry bounds the start of its turn', () => {
  for (const [boundary, expected] of [[[], T(15, 10)], [['42'], T(17)], [[''], T(17)], [[turnEnd], T(17)]]) {
    const w = graceWorld({ entries: [
      { type: 'assistant', message: { content: resetText } }, ...boundary,
      { ...graceNote, timestamp: new Date(T(13)).toISOString() }, turnEnd,
    ] });
    w.tick(T(16));
    assert.equal(w.sessions()[0].coolUntil, expected);
    assert.deepEqual(w.loop().cooling, expected === T(15, 10) ? {} : { A1: expected });
    assert.equal(w.sessions().length, expected === T(15, 10) ? 2 : 1);
  }
});

test('the grace limit event reports whether the stated reset has passed', () => {
  const entries = [{ ...graceNote, timestamp: new Date(T(13)).toISOString() }, ...graceTurn.slice(1)];
  for (const [now, detail] of [
    [T(13, 45), 'A1 cools until 2026-11-19T15:10:00.000Z'],
    [T(15, 10), 'A1 has passed its stated reset'],
    [T(16), 'A1 has passed its stated reset'],
  ]) {
    const w = graceWorld({ entries });
    const limit = w.tick(now).events.find(e => e.type === 'limit');
    assert.equal(limit.detail, `usage-limit grace stop; ${detail}`);
  }
});

test('a stop for a completed stage checkpoints the grace note before stopping the worker', () => {
  const w = graceWorld();
  w.issues[41].pr = { number: 50 };
  const run = w.claude;
  w.claude = (cmd, args, opts) => {
    if (args[0] === 'stop') {
      w.transcript(...graceTurn, { type: 'assistant' }); // new work after reconciliation
      throw new Error('interrupted at stop');
    }
    return run(cmd, args, opts);
  };
  assert.throws(() => w.tick(T(13, 45)), /interrupted at stop/);
  const [saved] = w.sessions();
  assert.deepEqual([saved.state, saved.coolUntil, saved.graceNotes.length, w.limits()], ['limited', T(15, 10), 1, []]);
  w.claude = run;
  w.tick(T(13, 50));
  assert.deepEqual([w.sessions()[0].state, w.loop().cooling], ['working', { A1: T(15, 10) }]);
});

test('after an interrupted stop the same grace note returns an input row to its stage on the other account', () => {
  const w = graceWorld({ accounts: ['A1', 'A2'], rows: [row(1, 41, inputWait)] });
  const ctx = w.ctx(T(13, 45));
  ctx.claude = (cmd, args, opts) => {
    if (args[0] === 'stop') throw new Error('interrupted before stop');
    return w.claude(cmd, args, opts);
  };
  assert.throws(() => tick(ctx), /interrupted before stop/);
  const [saved] = w.sessions();
  assert.deepEqual([saved.limited, saved.graceNotes.length, w.ledger().rows[0].next], ['grace', 1, inputWait.next]);

  const result = w.tick(T(13, 50));
  assert.deepEqual([result.stopped, result.launched], [['er-i41a'], ['er-i41a2']]);
  const [current] = w.ledger().rows;
  const replacement = w.sessions().at(-1);
  assert.deepEqual([current.status, current.session, replacement.account, replacement.attempt], ['implementing', 'er-i41a2', 'A2', 1]);
});

function interruptedGraceStop() {
  const w = graceWorld({ accounts: ['A1', 'A2'], entries: null });
  w.listed.state = 'blocked';
  w.logs[w.id] = 'Which format should I use?';
  w.tick(T(13, 40));
  assert.equal(w.ledger().rows[0].next, inputWait.next);

  w.listed.state = 'working';
  w.transcript({ ...graceNote, timestamp: new Date(T(13, 44)).toISOString() }, ...graceTurn.slice(1));
  const ctx = w.ctx(T(13, 45));
  ctx.claude = (cmd, args, opts) => {
    if (args[0] === 'stop') throw new Error('interrupted before stop');
    return w.claude(cmd, args, opts);
  };
  assert.throws(() => tick(ctx), /interrupted before stop/);
  assert.deepEqual([w.sessions()[0].limited, w.ledger().rows[0].next], ['grace', inputWait.next]);

  // Only A1 can take the retry now. Its worker may list a different native session.
  w.unreadable.add(w.accts[1].dir);
  return w;
}

test('an older grace note from another native session cannot restore a cleared input wait after an interrupted stop', () => {
  for (const olderNote of [false, true]) {
    const w = interruptedGraceStop();
    if (olderNote) {
      w.listed.sessionId = 'native-B';
      w.transcript({ ...graceNote, timestamp: new Date(T(13, 35)).toISOString() }, ...graceTurn.slice(1));
    }
    assert.deepEqual(w.tick(T(13, 50)).launched, []);
    const [worker] = w.sessions();
    assert.equal(worker.graceNotes.length, olderNote ? 2 : 1);
    assert.equal(worker.limited, 'grace');
    assert.deepEqual(w.tick(T(15, 10)).launched, ['er-i41a2']);
    assert.equal(w.status()[41], 'implementing');
    assert.deepEqual(w.sessions().map(s => [s.account, s.attempt]), [['A1', 1], ['A1', 1]]);
  }
});

test('an older grace note from another native session keeps a new prompt after an interrupted stop', () => {
  const w = interruptedGraceStop();
  w.listed.state = 'blocked';
  w.logs[w.id] = 'Which version should I use?';
  w.tick(T(13, 50));
  const [asking] = w.sessions();
  assert.deepEqual([asking.promptAt, asking.limited], [new Date(T(13, 50)).toISOString(), true]);

  Object.assign(w.listed, { state: 'working', sessionId: 'native-B' });
  w.transcript({ ...graceNote, timestamp: new Date(T(13, 47)).toISOString() }, ...graceTurn.slice(1));
  assert.deepEqual(w.tick(T(13, 55)).launched, []);
  const [worker] = w.sessions();
  assert.deepEqual([worker.graceNotes.length, worker.limited], [2, true]);
  assert.deepEqual(w.tick(T(15, 10)).launched, []);
  const [current] = w.ledger().rows;
  assert.deepEqual([current.status, current.next], ['blocked', inputWait.next]);
});

test('a grace stop keeps the owner-answer window open until the observed end', () => {
  const w = graceWorld();
  const comments = w.issues[41].comments = [ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', new Date(T(13, 30)).toISOString())];
  w.stopFails = true;
  w.tick(T(13, 45));
  const [worker] = w.sessions();
  assert.deepEqual([worker.idleAt, worker.endedAt, w.status()[41]], [null, null, 'owner']);
  comments.push(ask('I can produce either format.', new Date(T(13, 46)).toISOString()));
  w.stopFails = false;
  w.tick(T(13, 50));
  w.tick(T(13, 51));
  assert.equal(w.pending().some(e => e.type === 'owner-reply'), false);
  comments.push(ask('Use CSV.', new Date(T(13, 52)).toISOString()));
  w.tick(T(13, 55));
  assert.equal(w.pending().filter(e => e.type === 'owner-reply').length, 1);
});

test('a readable prompt on a grace-marked input row adds no judgment or duplicate Log entry', () => {
  const log = [{ time: '11-19 13:40', event: '#41: er-i41a needs input' }];
  const w = world({ rows: [row(1, 41, inputWait)], log });
  w.issues[41] = { refined: true };
  const id = w.agent('er-i41a', { state: 'blocked', stage: 'implement', issue: 41 });
  w.logs[id] = 'Which format should I use?';
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify([{ ...w.records[0], state: 'limited', limited: 'grace' }]));
  w.tick(T(13, 45));
  w.tick(T(13, 50));
  const judgments = w.pending().filter(e => e.type === 'session-blocked');
  assert.deepEqual([judgments.length, w.ledger().log], [0, log]);
});

test('a failed read of a grace-marked blocked worker preserves its identity and input wait, like a failed listing', () => {
  for (const failure of ['listing', 'log', 'auth', 'logged out', 'metered']) {
    const w = graceWorld({ accounts: ['A1', 'A2'], rows: [row(1, 41, { ...inputWait, session: 'previous' }), row(2, 42)] });
    const original = w.listed.sessionId;
    // Simulate a restart at the pre-stop checkpoint, before the old input row was rewritten.
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify([{ ...w.records[0], limited: 'grace', state: 'limited', idleAt: null }]));
    const account = w.accts[0].dir;
    Object.assign(w.listed, { state: 'blocked', sessionId: 'restarted' });
    const run = w.claude;
    if (failure === 'listing') w.unreadable.add(account);
    if (failure === 'log') w.claude = (cmd, args, opts) => args[0] === 'logs'
      ? { code: 1, stdout: resetText, stderr: 'read failed' } : run(cmd, args, opts);
    if (failure === 'auth') w.auth[account] = { code: 1 };
    if (failure === 'logged out') w.auth[account] = ok({ loggedIn: false });
    if (failure === 'metered') w.auth[account] = ok({ loggedIn: true, apiProvider: 'bedrock' });
    w.tick(T(13, 45));
    const [unknown, next] = w.sessions();
    assert.deepEqual([unknown.state, unknown.sessionId, unknown.idleAt, next.account], ['unknown', original, null, 'A2'], failure);
    assert.equal(w.ledger().rows[0].next, inputWait.next, failure);
    w.unreadable.clear();
    w.claude = run;
    delete w.auth[account];
    w.logs[w.id] = resetText;
    w.tick(T(13, 50));
    assert.deepEqual(w.sessions().at(-1).name, 'er-i41a2', failure);
    assert.equal(w.ledger().rows[0].status, 'implementing', failure);
  }
});

for (const [failure, command, response] of [
  ['failed log read', 'logs', { code: 1, stdout: '' }],
  ['logged-out account', 'auth', ok({ loggedIn: false })],
]) {
  test(`a ${failure} preserves the prompt cutoff before the first grace stop`, () => {
    const w = graceWorld({ accounts: ['A1', 'A2'], entries: null });
    const cutoff = new Date(T(13, 47)).toISOString();
    w.listed.state = 'blocked';
    w.tick(T(13, 47));
    assert.deepEqual([w.sessions()[0].promptAt, w.ledger().rows[0].next], [cutoff, inputWait.next]);

    const ctx = w.ctx(T(13, 50));
    ctx.claude = (cmd, args, opts) => args[0] === command && opts.env.CLAUDE_CONFIG_DIR === w.accts[0].dir
      ? response : w.claude(cmd, args, opts);
    tick(ctx);

    w.listed.state = 'working';
    w.transcript({ ...graceNote, timestamp: new Date(T(13, 49)).toISOString() }, turnEnd);
    const { stopped, launched } = w.tick(T(13, 55));
    const [worker, replacement] = w.sessions();
    assert.deepEqual([worker.promptAt, worker.limited], [cutoff, 'grace']);
    assert.deepEqual([stopped, launched], [['er-i41a'], ['er-i41a2']]);
    assert.equal(w.ledger().rows[0].status, 'implementing');
    assert.deepEqual([replacement.account, replacement.attempt], ['A2', 1]);
  });
}

for (const failure of ['ledger reread', 'ledger PATCH', 'late label read']) {
  test(`a ${failure} failure keeps the completed prompt even after the session checkpoint`, () => {
    const w = graceWorld({ entries: null, accounts: ['A1', 'A2'],
      rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' }), row(2, 42)] });
    const native = w.listed.sessionId;
    w.listed.state = 'blocked';
    w.issues[42] = { labels: ['hold'] };
    w.tick(T(13, 47));
    assert.deepEqual([w.sessions()[0].promptIn, w.ledger().rows[0].next], [native, inputWait.next]);
    w.issues[42].labels = [];
    w.listed.sessionId = 'native-B';
    const gh = w.gh;
    let reads = 0;
    w.gh = args => {
      const fail = failure === 'late label read' ? args[1] === '--paginate' : failure === 'ledger PATCH'
        ? args[2] === 'PATCH' : args[1] === `repos/${REPO}/issues/40` && ++reads === 2;
      return fail ? { code: 1, stderr: failure } : gh(args);
    };
    assert.equal(w.tick(T(13, 50)).githubDown, true);
    const [worker] = w.sessions();
    assert.deepEqual([worker.sessionId, worker.promptIn, worker.promptAt], ['native-B', native, new Date(T(13, 47)).toISOString()]);
    w.gh = gh;
    Object.assign(w.listed, { state: 'working', sessionId: native });
    w.transcript({ ...graceNote, timestamp: new Date(T(13, 49)).toISOString() }, turnEnd);
    w.tick(T(13, 55));
    assert.deepEqual(w.sessions().filter(s => s.issue === 41).map(s => [s.attempt, s.account]), [[1, 'A1'], [1, 'A2']]);
  });
}

// A merge session of #41 on A1 that hit its usage limit (A2 is free).
function limitedMerge(over = {}) {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' })], accounts: ['A1', 'A2'], ...over });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true } };
  const id = w.agent('er-pr50m', { alias: 'A1', state: 'blocked', stage: 'merge', issue: 41, pr: 50 });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)\n";
  return w;
}

test('#269 AC-6 a blocked review report leaves a limited merge running until an account is free', () => {
  const w = limitedMerge({ accounts: ['A1'] });
  const node = issueNode(41, w.issues[41]);
  const report = publishedRound('later', 1, 'blocked');
  node.closedByPullRequestsReferences.nodes[0].reviews.nodes.push({ ...report, state: 'COMMENTED', submittedAt: report.createdAt });
  w.targets[`${REPO}#41`] = node;
  w.records[0].runId = 'later'; // Match the report to isolate the stage check.
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  const { stopped, launched } = w.tick(T(11));
  assert.deepEqual([stopped, launched], [[], []]);
  assert.deepEqual([w.status()[41], w.sessions()[0].state], ['merging', 'limited']);
});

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

test('without a recorded PR, a closed issue needs its own merged closing PR and completed closure (C30)', () => {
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

function pausedTick(w, now) {
  const ctx = w.ctx(now);
  ctx.settings.paused = true;
  return tick(ctx);
}

for (const [n, state] of [[1, 'done'], [2, 'blocked'], [2, 'done']]) {
  test(`#269 AC-2 case ${n} stopping a ${state} implementer preserves the reply after idle`, () => {
    const w = world({ rows: [row(1, 41, n === 1 ? { status: 'implementing', session: 'er-i41a' } : inputWait)] });
    w.issues[41] = { refined: true };
    w.agent('er-i41a', { state, stage: 'implement', issue: 41 });
    const poll = now => n === 1 ? pausedTick(w, now) : w.tick(now);
    assert.deepEqual(poll(T(10, 15)).launched, []);
    assert.equal(w.sessions()[0].idleAt, new Date(T(10, 15)).toISOString());
    w.issues[41].comments = [question41(), ask('Use CSV.', '2026-11-19T10:45:00Z')];
    if (n === 2) w.issues[41].pr = { number: 50 };
    assert.deepEqual(poll(T(11)).stopped, ['er-i41a']);
    assert.equal(w.status()[41], 'owner');
    assert.deepEqual(w.pending(), []);
    for (const now of [T(11, 5), T(11, 10)]) {
      poll(now);
      assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
    }
  });
}

test('#269 AC-2 case 3 a reply before the first idle observation stays inside the session', () => {
  const w = asked();
  w.issues[41].comments.push(ask('Use CSV.', '2026-11-19T10:45:00Z'));
  assert.deepEqual(w.tick(T(11)).stopped, ['er-i41a']);
  for (const now of [T(11, 5), T(11, 10)]) {
    w.tick(now);
    assert.equal(w.status()[41], 'owner');
    assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  }
});

for (const [n, minute, reply] of [[1, 40, false], [2, 40, false], [3, 20, true], [4, 50, true], [5, 40, true], [6, 40, true]]) {
  test(`#271 AC-3 case ${n} comment at 10:${minute} ${reply ? 'answers' : 'does not answer'} the question`, () => {
    const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })] });
    w.agent('er-i41a', { state: 'done', stage: 'implement', issue: 41 });
    const comments = n === 1 ? [] : [ask(question41().body, '2026-11-19T10:10:00Z')];
    w.issues[41] = { refined: true, comments };
    w.stopFails = n !== 1;
    pausedTick(w, T(10, 15));
    assert.equal(w.sessions()[0].idleAt, new Date(T(10, 15)).toISOString());
    if (n === 6) {
      w.stopFails = false;
      assert.deepEqual(pausedTick(w, T(10, 20)).stopped, ['er-i41a']);
    }
    if (n !== 5) writeTranscript(w.accts[0], w.records[0].sessionId, [
      { type: 'user', timestamp: '2026-11-19T10:25:00Z' },
      { type: 'assistant', timestamp: '2026-11-19T10:46:00Z' },
    ]);
    if (n === 1) comments.push(question41());
    comments.push(ask('A comment.', new Date(T(10, minute)).toISOString()));
    for (const now of [T(11), T(11, 5)]) {
      pausedTick(w, now);
      assert.equal(w.status()[41], 'owner');
      assert.deepEqual(w.pending().map(e => e.type), reply ? ['owner-question', 'owner-reply'] : ['owner-question']);
    }
    if (n === 1) {
      comments.push(ask('Use CSV.', '2026-11-19T11:08:00Z'));
      pausedTick(w, T(11, 10));
      assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply']);
    }
  });
}

for (const state of ['stopped', 'failed']) {
  for (const minute of [40, 50]) {
    const n = minute === 50 ? 3 : state === 'stopped' ? 1 : 2;
    test(`#279 AC-3 case ${n} comment at 10:${minute} with a newly ${state} worker`, () => {
      const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })] });
      w.agent('er-i41a', { state: 'done', stage: 'implement', issue: 41 });
      w.issues[41] = { refined: true };
      pausedTick(w, T(10, 15));
      const [worker] = w.sessions();
      assert.deepEqual([Date.parse(worker.idleAt), worker.endedAt], [T(10, 15), null]);
      writeTranscript(w.accts[0], worker.sessionId, [
        { type: 'user', timestamp: '2026-11-19T10:25:00Z' },
        { type: 'assistant', timestamp: '2026-11-19T10:46:00Z' },
      ]);
      const q = question41();
      w.issues[41].comments = [q, ask('A comment.', new Date(T(10, minute)).toISOString())];
      w.set(worker.name, state);
      for (const now of [T(11), T(11, 5), T(11, 10)]) {
        assert.deepEqual(w.tick(now).launched, []);
        const replied = minute === 50 && now > T(11);
        assert.deepEqual(rowOf(w, 41), ['owner', `${replied ? 'owner replied: ' : ''}[decision on #41](${q.url})`, worker.name]);
        assert.deepEqual(w.pending().map(e => e.type), minute === 40 ? ['owner-question'] : replied ? ['owner-reply'] : []);
      }
    });
  }
}

test('#271 AC-3 separate bursts of unseen work leave an idle gap for an owner reply', () => {
  const w = asked({ stopFails: true });
  w.issues[41].comments = [ask(question41().body, '2026-11-19T10:10:00Z')];
  pausedTick(w, T(10, 15));
  const entry = at => ({ type: 'assistant', timestamp: new Date(at).toISOString() });
  const entries = [entry(T(10, 25)), entry(T(10, 30))];
  writeTranscript(w.accts[0], w.records[0].sessionId, entries);
  w.issues[41].comments.push(ask('Working on it.', '2026-11-19T10:28:00Z'));
  pausedTick(w, T(10, 35));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  entries.push({ ...entry(T(10, 37)), isSidechain: true }, entry(T(10, 45)), entry(T(10, 50)));
  writeTranscript(w.accts[0], w.records[0].sessionId, entries);
  w.issues[41].comments.push(ask('Use CSV.', '2026-11-19T10:40:00Z'));
  pausedTick(w, T(11));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply']);
});

test('#271 AC-3 comments in both unseen bursts stay inside the worker’s intervals', () => {
  const w = asked({ stopFails: true });
  w.issues[41].comments = [ask(question41().body, '2026-11-19T10:10:00Z')];
  pausedTick(w, T(10, 15));
  const entries = [];
  for (const start of [25, 45]) {
    const time = delta => new Date(T(10, start + delta)).toISOString();
    entries.push({ type: 'user', timestamp: time(0) }, { type: 'assistant', timestamp: time(5) });
    writeTranscript(w.accts[0], w.records[0].sessionId, entries);
    w.issues[41].comments.push(ask('Working on it.', time(3)));
    pausedTick(w, T(10, start + 10));
    assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  }
});

test('#271 AC-3 a tick that sees the session working starts a new idle window', () => {
  const w = asked({ stopFails: true });
  w.issues[41].comments = [ask(question41().body, '2026-11-19T10:10:00Z')];
  pausedTick(w, T(10, 15));
  const entries = [];
  const worked = minute => {
    entries.push({ type: 'assistant', timestamp: new Date(T(10, minute)).toISOString() });
    writeTranscript(w.accts[0], w.records[0].sessionId, entries);
  };
  worked(25);
  pausedTick(w, T(10, 30));
  worked(40);
  w.set('er-i41a', 'working');
  pausedTick(w, T(10, 42));
  w.set('er-i41a', 'done');
  pausedTick(w, T(10, 45));
  w.issues[41].comments.push(ask('Use CSV.', '2026-11-19T10:50:00Z'));
  worked(55);
  pausedTick(w, T(11));
  assert.equal(w.pending().at(-1).type, 'owner-reply');
});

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

test('C1: releasing a held row after a mention-only merge refines the issue again', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold', pr: 50 })] });
  w.issues[41] = { refined: true, verdict: 'not-ready', mention: { number: 50, merged: true } };
  w.tick(T(11));
  assert.match(w.body, /\| 🔀 ⏸️ \|/);
  w.body = w.body.replace('| 🔀 ⏸️ |', '| 🆕 |');

  const tick = w.tick(T(11, 5));
  const { status, pr, head } = w.ledger().rows[0];
  assert.deepEqual([status, pr, head, tick.launched], ['refining', null, null, ['er-i41r']]);
  w.tick(T(11, 10));
  const next = w.ledger().rows[0];
  assert.deepEqual([next.pr, next.head], [null, null]);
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

function adoptWithQuestion(status, session, { takeover = true, comment = false, editedAt, other = [] } = {}) {
  const review = status === 'reviewing';
  const w = world({ rows: [row(1, 41, { status, session: takeover ? session : null, pr: review ? 50 : null }), ...other] });
  const q = ask(question41().body, '2026-11-19T10:10:00Z');
  const comments = [q];
  if (comment) comments.push(ask('Working on it.', '2026-11-19T10:12:00Z'));
  w.issues[41] = { refined: session !== 'er-i41r', pr: review ? { number: 50 } : null, comments };
  w.agent(session, { state: 'working', record: false });
  w.agents[w.accts[0].dir][0].startedAt = T(10, 5);
  w.editedAt = editedAt;
  const result = takeover ? reconcile(w.ctx(T(10, 15))) : w.tick(T(10, 15));
  assert.deepEqual(result.launched, []);
  assert.deepEqual(result.adopted ?? result.events.filter(e => e.type === 'adopt').map(e => e.session), [session]);
  w.set(session, 'done');
  return { w, comments, decision: `[decision on #41](${q.url})` };
}

for (const [status, session] of [['refining', 'er-i41r'], ['implementing', 'er-i41a'], ['reviewing', 'er-pr50']]) {
  for (const comment of [false, true]) {
    test(`#279 AC-4 case ${comment ? 2 : 1} takeover during ${status} preserves the earlier question`, () => {
      const { w, comments, decision } = adoptWithQuestion(status, session, { comment });
      for (const now of [T(10, 20), T(10, 25)]) {
        assert.deepEqual(w.tick(now).launched, []);
        assert.deepEqual(rowOf(w, 41), ['owner', decision, session]);
        assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
      }
      if (comment) {
        comments.push(ask('Use CSV.', '2026-11-19T10:30:00Z'));
        w.tick(T(10, 35));
        assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply']);
      }
    });
  }
}

test('#279 AC-4 case 3 a tick adopts the implementer as refinement ends', () => {
  const { w, decision } = adoptWithQuestion('refining', 'er-i41a', { takeover: false });
  assert.equal(w.status()[41], 'implementing');
  assert.deepEqual(w.tick(T(10, 20)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', decision, 'er-i41a']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
});

for (const status of ['queued', 'waiting']) {
  test(`#279 AC-4 case 8 adoption from ${status} dismisses the existing question`, () => {
    const { w } = adoptWithQuestion(status, 'er-i41a', { takeover: false });
    assert.deepEqual(w.tick(T(10, 20)).launched, ['er-i41a2']);
    assert.deepEqual(w.pending(), []);
  });
}

function resetAdoptedImplementer(status, { limited = false, stopFails = true } = {}) {
  const { w, comments } = adoptWithQuestion(status, 'er-i41a', { takeover: false });
  const second = question41();
  comments.push(second);
  w.set('er-i41a', 'blocked');
  if (limited) w.logs[w.sessions()[0].id] = "You've hit your session limit · resets 4pm (UTC)";
  w.stopFails = stopFails;
  const tick = w.tick(T(10, 35));
  assert.deepEqual(rowOf(w, 41), ['owner', `[decision on #41](${second.url})`, 'er-i41a']);
  assert.deepEqual(tick.launched, []);
  if (stopFails) assert.ok(tick.events.some(e => e.type === 'stop-failed'));
  else assert.deepEqual(tick.stopped, ['er-i41a']);
  w.edit(l => { l.rows[0].status = 'queued'; });
  return w;
}

for (const status of ['queued', 'waiting']) {
  test(`#281 AC-3 case 1 reset answers the second question at an input wait (adopted from ${status})`, () => {
    const w = resetAdoptedImplementer(status);
    for (const minute of [40, 45, 50]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['blocked', 'er-i41a needs input', 'er-i41a']);
      assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply', 'session-blocked']);
      w.stopFails = false;
    }
  });

  test(`#281 AC-3 cases 2 and 3 reset at a limit leaves the third question open (adopted from ${status})`, () => {
    const w = resetAdoptedImplementer(status, { limited: true });
    const ownerEvents = () => w.pending().map(e => e.type).filter(type => type.startsWith('owner-'));
    for (const minute of [40, 45, 50]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.equal(w.status()[41], 'queued');
      assert.deepEqual(ownerEvents(), ['owner-question', 'owner-reply']);
      w.stopFails = false;
    }
    const third = ask(question41().body, new Date(T(10, 51)).toISOString());
    w.issues[41].comments.push(third);
    assert.deepEqual(w.tick(T(10, 55)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', `[decision on #41](${third.url})`, 'er-i41a']);
    assert.deepEqual(ownerEvents(), ['owner-question', 'owner-reply', 'owner-question']);
  });
}

function checkInputReset(w, count) {
  const question = question41();
  w.issues[41].comments.push(question);
  w.set('er-i41a', 'blocked');
  w.stopFails = true;
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', `[decision on #41](${question.url})`, 'er-i41a']);
  w.edit(l => { l.rows[0].status = 'queued'; });
  for (const minute of [40, 45]) {
    assert.deepEqual(w.tick(T(10, minute)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['blocked', 'er-i41a needs input', 'er-i41a']);
    assert.deepEqual(w.sessions().map(worker => worker.resetQuestion), Array(count).fill(question.url));
  }
}

test('#281 AC-3 case 1 reset answers the middle worker and refreshes all three marked workers', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })] });
  const first = ask(question41().body, '2026-11-19T10:10:00Z');
  w.issues[41] = { refined: true, comments: [first] };
  w.agent('er-i41r', { stage: 'refine', issue: 41, state: 'stopped' });
  w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'working' });
  w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50, state: 'stopped' });
  for (const worker of w.records) worker.resetQuestion = first.url;
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  checkInputReset(w, 3);
});

test('#281 AC-3 case 1 a second reset answers a question after a reset without one', () => {
  const { w, comments } = adoptWithQuestion('queued', 'er-i41a', { takeover: false });
  comments.length = 0;
  w.set('er-i41a', 'blocked');
  assert.deepEqual(w.tick(T(10, 20)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['blocked', 'er-i41a needs input', 'er-i41a']);
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.set('er-i41a', 'working');
  assert.deepEqual(w.tick(T(10, 25)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a']);
  assert.equal(w.sessions()[0].resetQuestion, null);
  checkInputReset(w, 1);
});

test('#281 AC-3 case 4 reset relaunches after a successful stop', () => {
  const w = resetAdoptedImplementer('queued', { stopFails: false });
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-i41a2']);
  const native = asked();
  assert.deepEqual(native.tick(T(11)).stopped, ['er-i41a']);
  native.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(native.tick(T(11, 5)).launched, ['er-i41a2']);
  assert.equal(native.sessions()[0].resetQuestion, question41().url);
});

function resetStalledWorker(session, state, { adopted = false, edit = T(14, 20), other = [] } = {}) {
  const w = adopted ? adoptWithQuestion('queued', session, { takeover: false }).w : world({ rows: [row(1, 41), ...other] });
  if (adopted) {
    assert.equal(w.sessions()[0].resetQuestion, w.issues[41].comments[0].url);
    w.set(session, 'working');
  } else {
    const pr = session.startsWith('er-pr') ? { number: 50, approved: session === 'er-pr50m' } : null;
    w.issues[41] = { refined: session !== 'er-i41r', pr, comments: [] };
    assert.deepEqual(w.tick(T(10, 15)).launched, [session]);
    assert.equal(w.sessions()[0].resetQuestion, undefined);
  }
  w.tick(T(14, 15));
  assert.deepEqual(rowOf(w, 41), ['blocked', `stalled: no GitHub progress for 4 h (${session})`, session]);
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.editedAt = new Date(edit).toISOString();
  w.issues[41].comments.push(ask(question41().body, new Date(T(14, 21)).toISOString()));
  w.set(session, state === 'limited' ? 'blocked' : state);
  if (state === 'limited') w.logs[w.sessions()[0].id] = "You've hit your session limit · resets 4pm (UTC)";
  return w;
}

const resetStalledImplementer = (state, options) => resetStalledWorker('er-i41a', state, options);

function checkLateQuestion(w, session, now) {
  const q = w.issues[41].comments.at(-1);
  const decision = `[decision on #41](${q.url})`;
  for (const at of [now, now + 60_000]) {
    const { launched } = w.tick(at);
    assert.deepEqual(rowOf(w, 41), ['owner', decision, session]);
    assert.deepEqual(launched, []);
    assert.deepEqual(w.pending().filter(e => e.type === 'owner-question').map(e => e.detail), [`#41: ${decision}`]);
  }
}

for (const state of ['working', 'done']) {
  test(`#283 AC-2 case ${state === 'working' ? 1 : 2} adopted implementer is ${state} at reset`, () => {
    const w = resetStalledImplementer(state, { adopted: true });
    if (state === 'working') {
      assert.deepEqual(w.tick(T(14, 25)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a']);
      w.set('er-i41a', 'done');
    }
    checkLateQuestion(w, 'er-i41a', T(14, 30));
    assert.equal(w.sessions()[0].resetQuestion, w.issues[41].comments[0].url);
  });

  test(`#283 AC-2 case 5 reviewer is ${state} at reset after a failed stop`, () => {
    const w = resetAfterFailedStop();
    w.editedAt = new Date(T(11)).toISOString();
    questionAfterReport(w, false);
    w.set('er-pr50', state);
    if (state === 'working') {
      assert.deepEqual(w.tick(T(11, 5)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['reviewing', '', 'er-pr50']);
      w.set('er-pr50', 'done');
    }
    checkLateQuestion(w, 'er-pr50', T(11, 10));
  });
}

for (const state of ['done', 'stopped', 'limited', 'blocked']) {
  test(`#283 AC-2 case 3 loop-launched implementer is ${state} at reset`, () => {
    const w = resetStalledImplementer(state);
    checkLateQuestion(w, 'er-i41a', T(14, 25));
    assert.equal(w.sessions()[0].resetQuestion, null);
  });
}

for (const status of ['queued', 'waiting']) {
  test(`#283 AC-2 case 4 adoption from ${status} keeps a late question`, () => {
    const { w } = adoptWithQuestion(status, 'er-i41a', { takeover: false, editedAt: new Date(T(10, 9)).toISOString() });
    checkLateQuestion(w, 'er-i41a', T(10, 20));
  });
}

test('#283 AC-2 case 6 late question survives an unreadable listing at reset', () => {
  const w = resetStalledImplementer('done');
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(14, 25)).launched, []);
  assert.equal(w.status()[41], 'queued');
  w.unreadable.clear();
  checkLateQuestion(w, 'er-i41a', T(14, 30));
});

test('#283 AC-2 case 7 a second reset after the late question answers it', () => {
  const w = resetStalledImplementer('working', { adopted: true });
  assert.deepEqual(w.tick(T(14, 25)).launched, []);
  w.stopFails = true;
  w.set('er-i41a', 'done');
  checkLateQuestion(w, 'er-i41a', T(14, 30));
  assert.ok(w.events().some(e => e.type === 'stop-failed'));
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.editedAt = new Date(T(14, 32)).toISOString();
  w.stopFails = false;
  assert.deepEqual(w.tick(T(14, 35)).launched, ['er-i41a2']);
  assert.equal(w.status()[41], 'implementing');
  assert.equal(w.sessions()[0].resetQuestion, w.issues[41].comments.at(-1).url);
  assert.equal(w.pending().filter(e => e.type === 'owner-question').length, 1);
});

for (const edit of [T(14, 21), T(14, 22)]) {
  test(`#283 AC-2 case 8 reset dismisses a question ${edit === T(14, 21) ? 'at' : 'before'} the edit time`, () => {
    const w = resetStalledImplementer('done', { adopted: true, edit });
    assert.deepEqual(w.tick(T(14, 25)).launched, ['er-i41a2']);
    assert.equal(w.sessions()[0].resetQuestion, w.issues[41].comments.at(-1).url);
    assert.ok(!w.pending().some(e => e.type === 'owner-question'));
  });
}

function checkLaunchAfterReset(w, now, session, status) {
  for (const at of [now, now + 60_000]) {
    assert.deepEqual(w.tick(at).launched, at === now ? [session] : []);
    assert.deepEqual(rowOf(w, 41), [status, '', session]);
    assert.ok(!w.pending().some(e => e.type === 'owner-question'));
  }
}

for (const [scenario, session, pr, next, status] of [
  ['refiner', 'er-i41r', null, 'er-i41r2', 'refining'],
  ['reviewer without a result', 'er-pr50', null, 'er-pr502', 'reviewing'],
  ['merge worker', 'er-pr50m', null, 'er-pr50m2', 'merging'],
  ['implementer with an open PR', 'er-i41a', {}, 'er-pr50', 'reviewing'],
  ['reviewer with approval', 'er-pr50', { approved: true }, 'er-pr50m', 'merging'],
  ['reviewer with approval and pending checks', 'er-pr50', { approved: true, checks: 'PENDING' }, 'er-pr50m', 'merging'],
]) {
  for (const late of [true, false]) {
    test(`#283 AC-2 loop-launched ${scenario} is done at reset, question ${late ? 'after' : 'before'} the edit`, () => {
      const w = resetStalledWorker(session, 'done', { edit: T(14, late ? 20 : 22) });
      if (pr) w.issues[41].pr = { number: 50, ...pr };
      if (pr?.checks === 'PENDING') {
        if (late) checkLateQuestion(w, session, T(14, 25));
        else {
          assert.deepEqual(w.tick(T(14, 25)).launched, []);
          assert.deepEqual(rowOf(w, 41), ['reviewing', 'waiting for checks to finish', session]);
        }
        w.issues[41].pr.checks = 'SUCCESS';
      }
      if (late) checkLateQuestion(w, session, T(14, 30));
      else checkLaunchAfterReset(w, T(14, 30), next, status);
    });
  }
}

test('#283 AC-2 a working implementer with an open PR raises the late question before review', () => {
  const w = resetStalledImplementer('working');
  w.issues[41].pr = { number: 50 };
  checkLateQuestion(w, 'er-i41a', T(14, 25));
  assert.equal(w.sessions()[0].state, 'working');
  w.set('er-i41a', 'done');
  checkLateQuestion(w, 'er-i41a', T(14, 30));
});

for (const status of ['queued', 'waiting']) {
  for (const late of [true, false]) {
    test(`#283 AC-2 first question seen while ${status} after reset, posted ${late ? 'after' : 'before'} the loop write`, () => {
      const w = resetStalledImplementer(status === 'waiting' ? 'limited' : 'working', { other: [row(2, 42, { status: 'blocked' })] });
      w.issues[41].comments = [];
      if (status === 'waiting') w.edit(l => { l.rows[0].deps = [42]; });
      else w.unreadable.add(w.accts[0].dir);
      assert.deepEqual(w.tick(T(14, 25)).launched, []);
      assert.deepEqual(rowOf(w, 41), [status, '', 'er-i41a']);
      assert.equal(w.editedAt, new Date(T(14, 25)).toISOString());

      w.set('er-i41a', 'done');
      w.issues[41].comments.push(ask(question41().body, new Date(T(14, late ? 26 : 24)).toISOString()));
      w.unreadable.add(w.accts[0].dir);
      w.issues[42] = { closed: 'COMPLETED', pr: { number: 51, merged: true } };
      assert.deepEqual(w.tick(T(14, 30)).launched, []);
      assert.deepEqual(rowOf(w, 41), [status, '', 'er-i41a']);
      assert.equal(w.status()[42], 'merged');
      assert.equal(w.editedAt, new Date(T(14, 30)).toISOString());
      w.unreadable.clear();
      if (!late) return checkLaunchAfterReset(w, T(16, 5), 'er-i41a2', 'implementing');
      checkLateQuestion(w, 'er-i41a', T(16, 5));
      assert.equal(w.sessions()[0].resetQuestion, null);
      w.edit(l => { l.rows[0].status = 'queued'; });
      w.editedAt = new Date(T(16, 7)).toISOString();
      assert.deepEqual(w.tick(T(16, 10)).launched, ['er-i41a2']);
      assert.equal(w.sessions()[0].resetQuestion, w.issues[41].comments[0].url);
      assert.equal(w.pending().filter(e => e.type === 'owner-question').length, 1);
    });
  }
}

for (const [wait, next, status] of [
  ['checks', 'waiting for checks to finish', 'reviewing'],
  ['lock', 'waiting for the merge lock', 'reviewing'],
  ['merge', 'waiting for merge authorization', 'owner'],
  ['authorization', "waiting for the owner's authorization", 'owner'],
]) {
  test(`#283 AC-2 the reviewer asks after reset while ${next}`, () => {
    const w = resetStalledWorker('er-pr50', 'working');
    const pr = w.issues[41].pr;
    pr.approved = true;
    w.issues[41].comments = [];
    if (wait === 'checks') pr.checks = 'PENDING';
    if (wait === 'lock') writeFileSync(w.lock, '{}');
    if (wait === 'merge') configure(w, { merge: 'off' });
    if (wait === 'authorization') w.edit(l => { l.authorization = null; });
    assert.deepEqual(w.tick(T(14, 25)).launched, []);
    assert.deepEqual(rowOf(w, 41), [status, next, 'er-pr50']);
    w.issues[41].comments.push(ask(question41().body, new Date(T(14, 26)).toISOString()));
    w.set('er-pr50', 'done');
    checkLateQuestion(w, 'er-pr50', T(14, 30));
    if (wait === 'checks') pr.checks = 'SUCCESS';
    if (wait === 'lock') rmSync(w.lock);
    if (wait === 'merge') configure(w, { merge: 'auto' });
    if (wait === 'authorization') w.edit(l => { l.authorization = AUTH; });
    checkLateQuestion(w, 'er-pr50', T(14, 35));
  });
}

test('#283 AC-2 a late worker question precedes an explicit refinement request at reset', () => {
  const w = resetStalledImplementer('done');
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  const result = tick({ ...w.ctx(T(14, 25)), refine: 41 });
  assert.deepEqual(result.launched, []);
  assert.ok(!w.pending().some(e => e.type === 'coordinator-refine'));
  checkLateQuestion(w, 'er-i41a', T(14, 30));
});

for (const fresh of [false, true]) {
  test(`#283 AC-2 an account wait ${fresh ? 'keeps a new question open' : 'does not reopen the answered question'}`, () => {
    const w = resetStalledImplementer('limited', { edit: T(14, 22) });
    for (const minute of [25, 30]) {
      assert.deepEqual(w.tick(T(14, minute)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['queued', '', 'er-i41a']);
      assert.equal(w.sessions()[0].state, 'limited');
    }
    w.set('er-i41a', 'done');
    if (!fresh) return checkLaunchAfterReset(w, T(16, 5), 'er-i41a2', 'implementing');
    w.issues[41].comments.push(ask(question41().body, new Date(T(16, 1)).toISOString()));
    checkLateQuestion(w, 'er-i41a', T(16, 5));
  });
}

test('#283 AC-2 an answered question stays dismissed through a slot wait and unreadable ticks', () => {
  const w = resetStalledImplementer('done', { edit: T(14, 22), other: [row(2, 42, { status: 'blocked', session: 'er-i42a' })] });
  configure(w, { slots: 'e2e=1' });
  w.issues[41].labels = ['slot:e2e'];
  w.issues[42] = { refined: true };
  w.records = w.sessions();
  holder(w, 'er-i42a', { stage: 'implement', issue: 42 });
  w.ghDown = true;
  assert.equal(w.tick(T(14, 23)).githubDown, true);
  w.ghDown = false;
  w.unreadable.add(w.accts[0].dir);
  for (const minute of [25, 30]) {
    assert.deepEqual(w.tick(T(14, minute)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['queued', '', 'er-i41a']);
    w.unreadable.clear();
  }
  w.issues[42].pr = { number: 51, merged: true };
  w.set('er-i42a', 'done');
  checkLaunchAfterReset(w, T(14, 35), 'er-i41a2', 'implementing');
});

test('#283 AC-2 a question during implementation leaves an active row without a reset mark', () => {
  const w = asked();
  w.editedAt = new Date(T(10, 25)).toISOString();
  checkLateQuestion(w, 'er-i41a', T(10, 35));
  assert.equal(w.sessions()[0].resetQuestion, undefined);
});

test('#283 AC-2 a reset marks only the latest of two reviewers with announced results', () => {
  const w = world({ rows: [row(1, 41, { status: 'blocked', next: 'review ended blocked', session: 'er-pr502', pr: 50 })] });
  w.issues[41] = { pr: { number: 50 } };
  for (const name of ['er-pr50', 'er-pr502']) {
    w.agent(name, { stage: 'review', issue: 41, pr: 50, state: 'stopped' });
    const reviewer = w.records.at(-1);
    reviewer.announcedReview = publishedRound(reviewer.runId, w.records.length, 'blocked').url;
  }
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.edit(l => { l.rows[0].status = 'queued'; l.authorization = null; });
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.deepEqual(w.sessions().map(r => r.resetQuestion), [undefined, null]);
});

test('#283 AC-2 the owner reply still permits explicit refinement from the decision row', () => {
  const { w, comments } = adoptWithQuestion('queued', 'er-i41a', { takeover: false });
  comments.push(question41());
  checkLateQuestion(w, 'er-i41a', T(10, 35));
  comments.push(ask('Use CSV.', new Date(T(10, 40)).toISOString()));
  w.tick(T(10, 45));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply']);
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  tick({ ...w.ctx(T(10, 50)), refine: 41 });
  assert.equal(w.status()[41], 'refining');
  assert.equal(w.pending().at(-1).type, 'coordinator-refine');
});

function implementerQuestion({ adopted = false, answer = true, other = [] } = {}) {
  const w = adopted ? adoptWithQuestion('queued', 'er-i41a', { takeover: false, other }).w : resetStalledImplementer('done', { other });
  const { comments } = w.issues[41];
  if (adopted) comments.push(question41());
  checkLateQuestion(w, 'er-i41a', T(14, 25));
  assert.equal(w.sessions()[0].resetQuestion, adopted ? comments[0].url : null);
  if (answer) {
    comments.push(ask('Use CSV.', new Date(T(14, 28)).toISOString()));
    assert.deepEqual(w.tick(T(14, 30)).launched, []);
    assert.deepEqual(w.pending().slice(-2).map(e => e.type), ['owner-question', 'owner-reply']);
  }
  return w;
}

const interviewAnswer = time => `\n\n### Decisions (dev-interview)\n\n| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n| 2026-11-19 ${time} UTC | Q1 | CSV | — | — |`;

function refineAfterInterview(w) {
  const q = w.issues[41].comments.at(-1);
  q.body += interviewAnswer('14:42');
  assert.deepEqual(w.tick(T(14, 43)).launched, []);
  assert.equal(w.pending().at(-1).type, 'owner-interview');
  assert.deepEqual(rowOf(w, 41).slice(0, 2), ['owner', `[decision on #41](${q.url})`]);
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  const result = tick({ ...w.ctx(T(14, 45)), refine: 41 });
  assert.deepEqual(result.launched, []);
  assert.deepEqual(result.events.filter(e => e.type === 'coordinator-refine').map(e => e.detail.question), [q.url]);
  assert.deepEqual(rowOf(w, 41), ['refining', 'awaiting coordinator refinement requested 2026-11-19T14:45:00.000Z', null]);
}

test('#283 AC-2 an interview answer without a reply permits explicit refinement from the decision row', () => {
  refineAfterInterview(implementerQuestion({ adopted: true, answer: false }));
});

function coordinatorQuestion() {
  const w = implementerQuestion({ adopted: true, other: [row(2, 42, { status: 'blocked' })] });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  assert.deepEqual(tick({ ...w.ctx(T(14, 35)), refine: 41 }).launched, []);
  assert.equal(w.pending().at(-1).type, 'coordinator-refine');
  const q = ask(question41().body, new Date(T(14, 38)).toISOString());
  w.issues[41].comments.push(q);
  for (const minute of [40, 41]) {
    assert.deepEqual(w.tick(T(14, minute)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', `[decision on #41](${q.url})`, null]);
  }
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply', 'coordinator-refine', 'owner-question']);
  refineAfterInterview(w);
  assert.deepEqual(w.tick(T(14, 46)).launched, []);
  assert.equal(w.status()[41], 'refining');
  assert.equal(w.sessions()[0].resetQuestion, w.issues[41].comments[0].url);
  return w;
}

const readyVerdict = () => ask('<!-- dev-batch:verdict issue=41 revision=1 state=ready -->', new Date(T(14, 48)).toISOString());

for (const wait of ['dependency', 'authorization']) {
  test(`#283 AC-2 waiting for ${wait === 'dependency' ? 'a dependency' : 'authorization'} after a ready verdict keeps the coordinator's interview answer`, () => {
    const w = coordinatorQuestion();
    const pending = w.pending();
    w.issues[41].comments.push(readyVerdict());
    if (wait === 'dependency') w.edit(l => { l.rows[0].deps = [42]; });
    else w.edit(l => { l.authorization = null; });
    for (const minute of [50, 51]) {
      assert.deepEqual(w.tick(T(14, minute)).launched, []);
      assert.deepEqual(rowOf(w, 41), wait === 'dependency' ? ['waiting', '', null] : ['owner', "waiting for the owner's authorization", null]);
      assert.deepEqual(w.pending(), pending);
    }
    if (wait === 'dependency') w.issues[42] = { closed: 'COMPLETED', pr: { number: 51, merged: true } };
    else w.edit(l => { l.authorization = AUTH; });
    for (const minute of [55, 56]) {
      assert.deepEqual(w.tick(T(14, minute)).launched, minute === 55 ? ['er-i41a2'] : []);
      assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a2']);
      assert.deepEqual(w.pending(), pending);
    }
  });
}

test('#283 AC-2 a verdict during a deferred handover updates only marked workers once refinement settles', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a' })] });
  const q = question41();
  w.issues[41] = { refined: true, comments: [q] };
  w.agent('er-i41r', { stage: 'refine', issue: 41, state: 'stopped' });
  w.records[0].resetQuestion = null;
  w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'done' });
  assert.deepEqual(w.tick(T(11)).stopped, ['er-i41a']);
  refineAfterInterview(w);
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator', selection: 'next' }));
  w.edit(l => { l.authorization = null; });
  assert.deepEqual(w.tick(T(14, 46)).launched, []);
  assert.equal(w.loop().refineWaits[REPO + '#41'].question, q.url);
  assert.deepEqual(w.sessions().map(r => r.resetQuestion), [null, undefined]);
  w.issues[41].comments.push(readyVerdict());
  assert.deepEqual(w.tick(T(14, 50)).launched, []);
  assert.deepEqual(w.sessions().map(r => r.resetQuestion), [q.url, undefined]);
  w.edit(l => { l.authorization = AUTH; });
  assert.deepEqual(w.tick(T(14, 55)).launched, ['er-i41a2']);
});

test('#283 AC-2 a new unanswered question survives the wait after coordinator refinement', () => {
  const w = coordinatorQuestion();
  const pending = w.pending().length;
  w.edit(l => { l.authorization = null; });
  w.editedAt = new Date(T(14, 46)).toISOString();
  const q = ask(question41().body, new Date(T(14, 49)).toISOString());
  w.issues[41].comments.push(readyVerdict(), q);
  assert.deepEqual(w.tick(T(14, 50)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', "waiting for the owner's authorization", null]);
  assert.equal(w.sessions()[0].resetQuestion, w.issues[41].comments[0].url);
  w.edit(l => { l.authorization = AUTH; });
  for (const minute of [55, 56]) {
    assert.deepEqual(w.tick(T(14, minute)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', `[decision on #41](${q.url})`, null]);
    assert.deepEqual(w.pending().slice(pending).map(e => e.type), ['owner-question']);
  }
});

function releaseHold(w) {
  w.edit(l => { l.rows[0].status = 'hold'; });
  assert.deepEqual(w.tick(T(14, 35)).launched, []);
  assert.equal(w.status()[41], 'hold');
  w.edit(l => { l.rows[0].status = 'queued'; });
  if (w.editedAt) w.editedAt = new Date(T(14, 39)).toISOString();
}

for (const adopted of [true, false]) {
  test(`#283 AC-2 releasing a hold respects a comment answer with resetQuestion set to ${adopted ? 'an earlier URL' : 'null'}`, () => {
    const w = implementerQuestion({ adopted });
    releaseHold(w);
    const pending = w.pending();
    for (const minute of [40, 45]) {
      assert.deepEqual(w.tick(T(14, minute)).launched, minute === 40 ? ['er-i41a2'] : []);
      assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a2']);
      assert.deepEqual(w.pending(), pending);
    }
  });
}

test('#283 AC-2 releasing a hold keeps an unanswered question visible', () => {
  const w = implementerQuestion({ adopted: true, answer: false });
  releaseHold(w);
  checkLateQuestion(w, 'er-i41a', T(14, 40));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
});

function reviewAfterReply({ stopFails = false } = {}) {
  const w = implementerQuestion();
  // A second reset would mark the implementer's question answered on its record.
  assert.deepEqual(tick({ ...w.ctx(T(14, 35)), refine: 41 }).launched, ['er-i41r']);
  w.set('er-i41r', 'done');
  w.issues[41].pr = { number: 50 };
  assert.deepEqual(w.tick(T(14, 40)).launched, ['er-pr50']);
  w.stopFails = stopFails;
  w.set('er-pr50', 'done');
  Object.assign(w.issues[41].pr, { approved: true, checks: 'PENDING' });
  assert.deepEqual(w.tick(T(14, 45)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['reviewing', 'waiting for checks to finish', 'er-pr50']);
  return w;
}

test('#283 AC-2 the latest session lets the merge launch after checks even if the reply to the implementer disappears', () => {
  const w = reviewAfterReply();
  const pending = w.pending();
  w.issues[41].comments.pop();
  assert.deepEqual(w.tick(T(14, 50)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['reviewing', 'waiting for checks to finish', 'er-pr50']);
  w.issues[41].pr.checks = 'SUCCESS';
  assert.deepEqual(w.tick(T(14, 55)).launched, ['er-pr50m']);
  assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m']);
  assert.deepEqual(w.pending(), pending);
});

for (const state of ['working', 'done']) {
  test(`#283 AC-2 a second late question and plain comment during checks block automatic merge with the reviewer ${state}`, () => {
    const w = reviewAfterReply({ stopFails: true });
    assert.ok(w.events().some(e => e.type === 'stop-failed' && e.session === 'er-pr50'));
    w.stopFails = false;
    w.set('er-pr50', state);
    const q = ask(question41().body, new Date(T(14, 46)).toISOString());
    w.issues[41].comments.push(q, ask('Working on it.', new Date(T(14, 47)).toISOString()));
    w.issues[41].pr.checks = 'SUCCESS';
    const pending = w.pending().length;
    assert.deepEqual(w.tick(T(14, 50)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', `[decision on #41](${q.url})`, 'er-pr50']);
    assert.deepEqual(w.tick(T(14, 55)).launched, []);
    assert.equal(w.status()[41], 'owner');
    assert.deepEqual(w.pending().slice(pending).map(e => e.type), [state === 'working' ? 'owner-question' : 'owner-reply']);
  });
}

// A worker in the checkout asked after the ledger edit, before the loop could record it.
function unrecordedQuestion({ name = 'er-i41a', state = 'working', cwd, pr, previous, wait, other = [] } = {}) {
  const task = wait === 'dependency' ? { status: 'waiting', deps: [42] } : { session: previous?.name ?? null };
  const w = world({ rows: [row(1, 41, task), ...other], cap: wait === 'cap' ? 1 : 4 });
  w.issues[41] = { refined: name !== 'er-i41r', pr, comments: [question41()] };
  if (previous) w.agent(previous.name, { ...previous, issue: 41, state: 'done' });
  w.agent(name, { state, cwd, record: false });
  w.agents[w.accts[0].dir].at(-1).startedAt = T(10, 20);
  w.editedAt = new Date(T(10, 25)).toISOString();
  return w;
}

const questionDecision = q => `[decision on #41](${q.url})`;
const pendingQuestions = w => w.pending().filter(e => e.type === 'owner-question').map(e => e.detail);

function lateQuestionDuring(wait) {
  const w = unrecordedQuestion({ wait, other: [row(2, 42, { status: 'blocked' })] });
  if (wait === 'authorization') w.edit(l => { l.authorization = null; });
  if (wait === 'cap') w.agent('er-i42a', { stage: 'implement', issue: 42, state: 'working' });
  if (wait === 'unreadable') w.unreadable.add(w.accts[0].dir);
  if (wait === 'hold') w.issues[41].labels = ['hold'];
  const ticks = [];
  function poll(minute) {
    const now = T(10, minute);
    const result = wait === 'pause' && minute < 45 ? pausedTick(w, now) : w.tick(now);
    ticks.push({ row: rowOf(w, 41), launched: result.launched, questions: pendingQuestions(w) });
    if (minute === 35) w.editedAt = new Date(now).toISOString(); // Late on the first read only.
  }
  poll(35);
  poll(40);
  if (wait === 'dependency') w.issues[42] = { closed: 'COMPLETED', pr: { number: 51, merged: true } };
  if (wait === 'authorization') w.edit(l => { l.authorization = AUTH; });
  if (wait === 'cap') w.set('er-i42a', 'done');
  w.unreadable.clear();
  w.issues[41].labels = [];
  poll(45);
  w.set('er-i41a', 'done');
  poll(50);
  return { w, ticks };
}

for (const wait of ['dependency', 'authorization', 'cap', 'pause', 'unreadable', 'hold']) {
  test(`#285 AC-2 case 1 late question survives ${wait}`, () => {
    const { w, ticks } = lateQuestionDuring(wait);
    const decision = questionDecision(question41());
    for (const [index, tick] of ticks.entries()) {
      const session = wait === 'unreadable' && index < 2 ? null : 'er-i41a';
      assert.deepEqual(tick.row, ['owner', decision, session]);
      assert.deepEqual(tick.launched, []);
      assert.deepEqual(tick.questions, wait === 'hold' && index < 2 ? [] : [`#41: ${decision}`]);
    }
    assert.deepEqual(w.events().filter(e => e.type === 'adopt').map(e => e.session), ['er-i41a']);
  });

  test(`#285 AC-2 case 2 the owner reset releases implementation after ${wait}`, () => {
    const { w, ticks } = lateQuestionDuring(wait);
    w.edit(l => { l.rows[0].status = 'queued'; });
    w.editedAt = new Date(T(10, 52)).toISOString();
    assert.deepEqual(w.tick(T(10, 55)).launched, ['er-i41a2']);
    // Clearing the wait alone must not resume implementation before the owner answers.
    assert.deepEqual([...ticks.slice(2).map(t => t.row[0]), w.status()[41]], ['owner', 'owner', 'implementing']);
    assert.deepEqual(w.tick(T(11)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a2']);
    assert.equal(w.launches().length, 1);
    assert.equal(pendingQuestions(w).length, 1);
  });
}

test('#285 AC-2 case 1 an unreadable listing defers adoption until the owner reset', () => {
  const w = unrecordedQuestion();
  w.unreadable.add(w.accts[0].dir);
  checkLateQuestion(w, null, T(10, 35));
  w.unreadable.clear();
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a']);
  assert.deepEqual(w.sessions().map(r => [r.name, r.resetQuestion]), [['er-i41a', question41().url]]);
});

test('#285 AC-2 case 3 a missing worker leaves the late question open', () => {
  const w = unrecordedQuestion();
  w.agents[w.accts[0].dir] = [];
  checkLateQuestion(w, null, T(10, 35));
  assert.deepEqual(w.sessions(), []);
});

for (const [scenario, opts] of [
  ['#285 AC-2 case 3 and #285 AC-5 case 6 ended worker', { state: 'done' }],
  ['#285 AC-5 case 6 worker in another checkout', { cwd: '/other' }],
]) {
  test(`${scenario} leaves the late question open without adoption`, () => {
    const w = unrecordedQuestion(opts);
    checkLateQuestion(w, null, T(10, 35));
    assert.deepEqual(w.sessions(), []);
    assert.ok(!w.events().some(e => e.type === 'adopt'));
  });
}

test('#285 AC-2 case 4 adoption dismisses a question before the edit', () => {
  const w = unrecordedQuestion();
  w.editedAt = new Date(T(10, 31)).toISOString();
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a']);
  assert.equal(w.sessions()[0].resetQuestion, question41().url);
  w.set('er-i41a', 'done');
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-i41a2']);
  assert.deepEqual(w.pending(), []);
});

for (const [first, last] of [
  ['hold', 'dependency'], ['hold', 'authorization'], ['capacity', 'authorization'],
  ['between ticks', 'dependency'], ['between ticks', 'authorization'],
]) {
  for (const adopted of [false, true]) {
    test(`#285 AC-3 case 1 settled interview, ${first} then ${last}, resetQuestion=${adopted ? 'URL' : 'null'}`, () => {
      const w = implementerQuestion({ adopted, other: [row(2, 42, { status: 'blocked' })] });
      writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
      assert.deepEqual(tick({ ...w.ctx(T(14, 35)), refine: 41 }).launched, []);
      assert.equal(w.pending().at(-1).type, 'coordinator-refine');
      const q = ask(question41().body, new Date(T(14, 38)).toISOString());
      w.issues[41].comments.push(q);
      if (first === 'between ticks') q.body += interviewAnswer('14:42');
      else {
        w.tick(T(14, 40));
        assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(q), null]);
        refineAfterInterview(w);
      }
      const pending = w.pending().length;
      w.issues[41].comments.push(readyVerdict());
      if (first !== 'between ticks') {
        if (first === 'hold') w.issues[41].labels = ['hold'];
        else w.usage(0, 100, 100, T(16));
        assert.deepEqual(w.tick(T(14, 50)).launched, []);
        assert.deepEqual(rowOf(w, 41), ['refining', 'ready verdict for revision 1', null]);
        w.issues[41].labels = [];
        w.usage(0, 10, 10);
      }
      if (last === 'dependency') w.edit(l => { l.rows[0].deps = [42]; });
      else w.edit(l => { l.authorization = null; });
      for (const minute of [51, 52]) {
        assert.deepEqual(w.tick(T(14, minute)).launched, []);
        assert.deepEqual(rowOf(w, 41), last === 'dependency' ? ['waiting', '', null] : ['owner', "waiting for the owner's authorization", null]);
      }
      if (last === 'dependency') w.issues[42] = { closed: 'COMPLETED', pr: { number: 51, merged: true } };
      else w.edit(l => { l.authorization = AUTH; });
      assert.deepEqual(w.tick(T(14, 55)).launched, ['er-i41a2']);
      assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a2']);
      assert.deepEqual(w.pending().slice(pending).map(e => e.type), first === 'capacity' ? ['accounts-at-cap'] : []);
    });
  }
}

test('#285 AC-3 case 2 the native refiner asks before its own ready verdict', () => {
  const w = world({ rows: [row(1, 41)] });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  w.issues[41] = { refined: true, comments: [question41(), readyVerdict()] };
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(14, 50)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-i41r']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
});

for (const [n, hold] of [[1, 'label after reset'], [2, 'label at reset'], [3, 'paused row']]) {
  for (const second of [false, true]) {
    test(`#285 AC-4 case ${second ? 4 : n} ${hold} ${second ? 'preserves a new question' : 'keeps the answer'}`, () => {
      const w = world({ rows: [row(1, 41)] });
      const pr = { number: 50 };
      const comments = [question41()];
      w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'done' });
      w.issues[41] = { pr };
      assert.deepEqual(w.tick(T(10)).launched, ['er-pr50']);
      w.stopFails = true;
      w.set('er-pr50', 'done');
      Object.assign(pr, { approved: true, checks: 'PENDING' });
      w.issues[41].comments = comments;
      assert.ok(w.tick(T(10, 35)).events.some(e => e.type === 'stop-failed'));
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(comments[0]), 'er-pr50']);
      w.edit(l => { l.rows[0].status = 'queued'; });
      w.editedAt = new Date(T(10, 38)).toISOString();
      if (n === 2) w.issues[41].labels = ['hold'];
      assert.deepEqual(w.tick(T(10, 40)).launched, []);
      assert.equal(w.status()[41], 'reviewing');
      if (n === 3) w.edit(l => { l.rows[0].status = 'hold'; });
      else w.issues[41].labels = ['hold'];
      if (second) comments.push(ask(question41().body, new Date(T(10, 42)).toISOString()));
      pr.checks = 'SUCCESS';
      assert.deepEqual(w.tick(T(10, 45)).launched, []);
      if (!second) assert.notEqual(w.status()[41], 'owner');
      if (n === 3) w.edit(l => { l.rows[0].status = 'queued'; });
      else w.issues[41].labels = [];
      if (second) {
        assert.deepEqual(w.tick(T(10, 50)).launched, []);
        assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(comments[1]), 'er-pr50']);
      } else {
        assert.deepEqual(w.tick(T(10, 50)).launched, ['er-pr50m']);
        assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m']);
        assert.deepEqual(w.sessions().slice(0, 2).map(r => r.resetQuestion), [comments[0].url, comments[0].url]);
      }
    });
  }
}

test('#285 AC-4 case 5 resetting a stall does not answer an unseen question', () => {
  const w = resetStalledImplementer('working', { edit: T(14, 22) });
  assert.deepEqual(w.tick(T(14, 25)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a']);
  w.set('er-i41a', 'done');
  checkLateQuestion(w, 'er-i41a', T(14, 30));
});

const previousAttempt = { name: 'er-i41a', stage: 'implement' };
const lateImplementer = (state = 'working') => unrecordedQuestion({ name: 'er-i41a2', state, previous: previousAttempt });

function checkAdoption(w, stage, name, state = 'working') {
  const result = w.tick(T(10, 35));
  assert.deepEqual(result.launched, []);
  assert.deepEqual(result.events.filter(e => e.type === 'adopt').map(e => [e.stage, e.session]), [[stage, name]]);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), name]);
  const records = w.sessions().filter(r => r.name === name);
  assert.deepEqual(records.map(r => [r.stage, r.state, r.resetQuestion]), [[stage, state, null]]);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
}

for (const state of ['working', 'blocked']) {
  test(`#285 AC-5 case 1 adopt a ${state} implementer beside its late question`, () => {
    checkAdoption(lateImplementer(state), 'implement', 'er-i41a2', state);
  });
}

test('#285 AC-5 case 2 a later worker comment is not an owner reply', () => {
  const w = lateImplementer();
  w.tick(T(10, 35));
  w.issues[41].comments.push(ask('Still working.', new Date(T(10, 38)).toISOString()));
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  w.set('er-i41a2', 'done');
  assert.deepEqual(w.tick(T(10, 45)).stopped, ['er-i41a2']);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-i41a2']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
});

for (const state of ['working', 'done']) {
  test(`#285 AC-5 case 3 reset when the adopted implementer is ${state}`, () => {
    const w = lateImplementer();
    checkAdoption(w, 'implement', 'er-i41a2');
    w.set('er-i41a2', state);
    w.edit(l => { l.rows[0].status = 'queued'; });
    w.editedAt = new Date(T(10, 38)).toISOString();
    assert.deepEqual(w.tick(T(10, 40)).launched, state === 'working' ? [] : ['er-i41a3']);
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['implementing', '', state === 'working' ? 'er-i41a2' : 'er-i41a3']);
  });
}

test('#285 AC-5 case 4 a late merge question holds the repository lock even against a higher priority', () => {
  const w = unrecordedQuestion({ name: 'er-pr50m', previous: { name: 'er-pr50', stage: 'review', pr: 50 },
    pr: { number: 50, approved: true }, other: [row(2, 42)] });
  w.issues[42] = { labels: ['P0'], pr: { number: 51, approved: true } };
  for (const minute of [35, 40]) {
    assert.deepEqual(w.tick(T(10, minute)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-pr50m']);
    assert.deepEqual(rowOf(w, 42), ['reviewing', 'waiting for the merge lock', null]);
    assert.equal(JSON.parse(readFileSync(w.lock, 'utf8')).issue, 41);
  }
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
  assert.equal(w.status()[41], 'owner');
});

for (const [stage, name, pr] of [
  ['review', 'er-pr50', { number: 50 }],
  ['merge', 'er-pr50m', { number: 50, approved: true }],
  ['refine', 'er-i41r', null],
]) {
  test(`#285 AC-5 case 5 first record adopts the ${stage} worker with its late question`, () => {
    const w = unrecordedQuestion({ name, pr });
    checkAdoption(w, stage, name);
  });
}

test('#285 AC-3 case 3 an unrecorded refiner’s owner verdict leaves its late question open', () => {
  const w = unrecordedQuestion({ name: 'er-i41r', state: 'done' });
  w.issues[41].refined = true;
  w.issues[41].comments.push(ask('<!-- dev-batch:verdict issue=41 revision=1 state=owner -->', new Date(T(10, 33)).toISOString()));
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
});

test('#285 AC-3 case 1 a ready verdict settles an interview during a dependency wait without records', () => {
  const w = world({ rows: [row(1, 41, { status: 'waiting', deps: [42] }), row(2, 42, { status: 'blocked' })] });
  const q = question41();
  q.body += interviewAnswer('10:40');
  w.issues[41] = { refined: true, comments: [q, readyVerdict()] };
  w.editedAt = new Date(T(10, 25)).toISOString();
  assert.deepEqual(w.tick(T(14, 50)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['waiting', '', null]);
  assert.deepEqual(w.pending(), []);
});

for (const second of [false, true]) {
  const scenario = second ? 'case 5 a reset on the first decision leaves a second question open' : 'case 1 resetting owner replied keeps the decision closed';
  test(`#285 AC-4 ${scenario} after a label hold`, () => {
    const w = world({ rows: [row(1, 41, { status: 'reviewing', session: 'er-pr50', pr: 50 })] });
    const pr = { number: 50, approved: true, checks: 'PENDING' };
    const comments = [question41()];
    w.issues[41] = { pr, comments };
    w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50 });
    w.stopFails = true;
    assert.ok(w.tick(T(10, 35)).events.some(e => e.type === 'stop-failed'));
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(comments[0]), 'er-pr50']);
    comments.push(ask(second ? question41().body : 'Use CSV.', new Date(T(10, 36)).toISOString()));
    if (!second) {
      w.tick(T(10, 37));
      assert.equal(rowOf(w, 41)[1], `owner replied: ${questionDecision(comments[0])}`);
    }
    w.edit(l => { l.rows[0].status = 'queued'; });
    w.editedAt = new Date(T(10, 38)).toISOString();
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    w.issues[41].labels = ['hold'];
    pr.checks = 'SUCCESS';
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    w.issues[41].labels = [];
    assert.deepEqual(w.tick(T(10, 50)).launched, second ? [] : ['er-pr50m']);
    assert.deepEqual(rowOf(w, 41), second ? ['owner', questionDecision(comments[1]), 'er-pr50'] : ['merging', '', 'er-pr50m']);
  });
}

const progressComment = () => ask('Still working.', new Date(T(10, 32)).toISOString());

test('#285 AC-5 case 1 a comment before paused adoption still gives one judgment across a failed write', () => {
  const w = unrecordedQuestion();
  w.issues[41].comments.push(progressComment());
  w.writeFails = true;
  assert.equal(pausedTick(w, T(10, 35)).githubDown, true);
  assert.ok(existsSync(join(w.dir, 'ledger.next.md')));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  w.writeFails = false;
  for (const minute of [40, 45]) {
    assert.deepEqual(w.tick(T(10, minute)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-i41a']);
    assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  }
  assert.equal(existsSync(join(w.dir, 'ledger.next.md')), false);
});

test('#285 AC-5 case 2 the decision receipt keeps the adopted stage for interview pickup', () => {
  const w = unrecordedQuestion();
  checkAdoption(w, 'implement', 'er-i41a');
  w.tick(T(10, 40));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  w.set('er-i41a', 'done');
  w.issues[41].comments[0].body += interviewAnswer('10:42');
  for (const minute of [45, 50]) {
    w.tick(T(10, minute));
    assert.deepEqual(w.pending().map(e => [e.type, e.stage]), [['owner-question', undefined], ['owner-interview', 'implement']]);
  }
});

function checkInterviewStage(w, stage) {
  const { rows, decisions } = w.ledger();
  const receipt = readReceipts(decisions)[digest(question41().url.toLowerCase())];
  assert.equal(receipt?.stage, stage);
  assert.equal(askingStage(rows[0], receipt, w.sessions()), stage);
  return receipt;
}

for (const [ac, stage, name, pr, previous] of [
  ['#285 AC-2 case 3', 'implement', 'er-i41a'],
  ['#285 AC-5 case 6', 'review', 'er-pr50', { number: 50 }],
  ['#285 AC-5 case 6', 'merge', 'er-pr50m', { number: 50, approved: true }, { name: 'er-pr50', stage: 'review', pr: 50 }],
]) {
  test(`${ac} a late question keeps the ${stage} stage for interview pickup after the worker ends`, () => {
    const w = unrecordedQuestion({ name, pr, previous, state: 'done' });
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), previous?.name ?? null]);
    assert.ok(!w.sessions().some(r => r.name === name));
    assert.equal(checkInterviewStage(w, stage).question, digest(question41().body));
    w.issues[41].comments[0].body += interviewAnswer('10:38');
    for (const minute of [40, 45]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.deepEqual(w.pending().map(e => [e.type, e.stage]), [['owner-question', undefined], ['owner-interview', stage]]);
      checkInterviewStage(w, stage);
    }
  });
}

test('#285 AC-5 case 6 the recorded reviewer keeps the interview when merge workers ran elsewhere or started later', () => {
  const w = v2world([row2(1, REPO, 41, { session: 'er-pr50' }), row2(2, LIB, 42, { status: 'blocked' })]);
  w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50 });
  w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50 });
  w.agent('er-pr50m2', { repo: LIB, record: false });
  w.agent('er-pr50m3', { record: false });
  w.agents[w.accts[0].dir].at(-1).startedAt = T(10, 32);
  const q = question41();
  q.body += interviewAnswer('10:33');
  w.issues[41] = { pr: { number: 50, approved: true }, comments: [q] };
  w.editedAt = new Date(T(10, 25)).toISOString();
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(w.pending().map(e => [e.type, e.stage]), [['owner-interview', 'review']]);
  checkInterviewStage(w, 'review');
});

test('#285 AC-5 case 6 a published review receipt takes precedence over a pending merge receipt', () => {
  const w = unrecordedQuestion({ name: 'er-pr50m', state: 'done', pr: { number: 50, approved: true } });
  w.writeFails = true;
  assert.equal(w.tick(T(10, 35)).githubDown, true);
  w.writeFails = false;
  const q = w.issues[41].comments[0];
  const published = { stage: 'review', question: digest(q.body) };
  w.edit(l => { l.decisions = marker({ [digest(q.url.toLowerCase())]: published }); });
  q.body += interviewAnswer('10:38');
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(w.pending().filter(e => e.type === 'owner-interview').map(e => e.stage), ['review']);
  assert.equal(checkInterviewStage(w, 'review').question, published.question);
});

test('#285 AC-2 case 3 the ended implementer’s interview keeps the stage after a failed ledger write', () => {
  const w = unrecordedQuestion({ state: 'done' });
  w.agent('er-i41a', { cwd: '/other', record: false });
  w.writeFails = true;
  assert.equal(w.tick(T(10, 35)).githubDown, true);
  w.writeFails = false;
  assert.equal(w.tick(T(10, 36)).wrote, true);
  const q = w.issues[41].comments[0];
  const original = q.body;
  q.body += ' CSV or JSON?';
  w.tick(T(10, 37));
  assert.equal(checkInterviewStage(w, 'implement').question, digest(original));
  q.body = original + interviewAnswer('10:38');
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(w.pending().map(e => [e.type, e.stage]), [['owner-question', undefined], ['owner-interview', 'implement']]);
  checkInterviewStage(w, 'implement');
});

test('#285 AC-2 case 3 an unreadable local receipt does not hide the ended implementer’s first interview', () => {
  const w = unrecordedQuestion({ state: 'done' });
  const last = w.ledger();
  last.decisions = '<!-- dev-batch:decisions { -->';
  writeFileSync(join(w.dir, 'ledger.last.md'), renderLedger(last));
  w.issues[41].comments[0].body += interviewAnswer('10:33');
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(w.pending().map(e => [e.type, e.stage]), [['owner-interview', 'implement']]);
  checkInterviewStage(w, 'implement');
});

test('#285 AC-2 case 3 a pause defers an interview already in the ended implementer’s late question', () => {
  const w = unrecordedQuestion({ state: 'done' });
  delete w.agents[w.accts[0].dir][0].startedAt;
  w.issues[41].comments[0].body += interviewAnswer('10:33');
  assert.deepEqual(pausedTick(w, T(10, 35)).launched, []);
  assert.deepEqual(w.pending(), []);
  assert.deepEqual(checkInterviewStage(w, 'implement'), { stage: 'implement' });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(w.pending().map(e => [e.type, e.stage]), [['owner-interview', 'implement']]);
  assert.equal(checkInterviewStage(w, 'implement').question, undefined);
});

for (const scenario of ['ended worker', 'missing start']) {
  test(`#285 AC-2 case 3 a comment outside known work gives only owner-reply with ${scenario}`, () => {
    const w = unrecordedQuestion({ state: scenario === 'ended worker' ? 'done' : 'working' });
    if (scenario === 'missing start') delete w.agents[w.accts[0].dir][0].startedAt;
    w.issues[41].comments.push(progressComment());
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    assert.equal(rowOf(w, 41)[1], questionDecision(question41()));
    assert.deepEqual(w.pending(), []);
    for (const minute of [40, 45]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
    }
  });
}

for (const state of ['working', 'done']) {
  test(`#285 AC-2 case 1 a label defers the judgment for a late question and comment when the worker is ${state}`, () => {
    const w = unrecordedQuestion({ state });
    w.issues[41].labels = ['hold'];
    w.issues[41].comments.push(progressComment());
    for (const minute of [35, 40, 45, 50]) {
      if (minute === 45) w.issues[41].labels = [];
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.equal(w.status()[41], 'owner');
      assert.deepEqual(w.pending().map(e => e.type), minute < 45 ? [] : [state === 'working' ? 'owner-question' : 'owner-reply']);
    }
  });
}

test('#285 AC-5 case 1 a comment at the listed start after an earlier attempt gives one question judgment', () => {
  const w = lateImplementer();
  w.records[0].endedAt = new Date(T(10, 15)).toISOString();
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.agents[w.accts[0].dir].at(-1).startedAt = T(10, 32);
  w.issues[41].comments.push(progressComment(), ask('More progress.', new Date(T(10, 33)).toISOString()));
  checkAdoption(w, 'implement', 'er-i41a2');
  w.tick(T(10, 40));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
});

test('#285 AC-5 case 4 an earlier reviewer question during checks keeps its session when a merge is listed later', () => {
  const w = unrecordedQuestion({ name: 'er-pr50m', previous: { name: 'er-pr50', stage: 'review', pr: 50 },
    pr: { number: 50, approved: true, checks: 'PENDING' } });
  w.records[0].resetQuestion = null;
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.editedAt = new Date(T(10, 31)).toISOString();
  w.agents[w.accts[0].dir].at(-1).startedAt = T(10, 32);
  checkLateQuestion(w, 'er-pr50', T(10, 35));
});

for (const [stage, state, name] of [['review', 'working', 'er-pr50'], ['merge', 'done', 'er-pr50m']]) {
  test(`#285 AC-5 case 4 a ${state} ${stage} record does not outrank a P0 merge`, () => {
    const w = unrecordedQuestion({ name: 'er-pr50m2', state: 'done', previous: { name, stage, pr: 50 },
      pr: { number: 50, approved: true }, other: [row(2, 42)] });
    w.set(name, state);
    w.issues[42] = { labels: ['P0'], pr: { number: 51, approved: true } };
    assert.deepEqual(w.tick(T(10, 35)).launched, ['er-pr51m']);
    assert.equal(lockIn(w, REPO).issue, 42);
  });
}

function lateMerge(other = []) {
  const w = unrecordedQuestion({ name: 'er-pr50m', pr: { number: 50, approved: true }, other: [row(2, 42), ...other] });
  w.issues[42] = { labels: ['P0'], pr: { number: 51, approved: true } };
  return w;
}

for (const wait of ['pending checks', 'merge off']) {
  test(`#285 AC-5 case 4 a late question adopts a running merge during ${wait}`, () => {
    const w = lateMerge();
    if (wait === 'pending checks') w.issues[41].pr.checks = 'PENDING';
    else configure(w, { merge: 'off' });
    checkAdoption(w, 'merge', 'er-pr50m');
    assert.equal(lockIn(w, REPO).issue, 41);
    configure(w, { merge: 'auto' });
    w.issues[41].pr.checks = 'SUCCESS';
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.deepEqual(rowOf(w, 42), ['reviewing', 'waiting for the merge lock', null]);
    w.set('er-pr50m', 'done');
    assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
  });
}

test('#285 AC-5 case 4 a late question during checks without a merge worker leaves the lock free', () => {
  const w = lateMerge();
  w.set('er-pr50m', 'done');
  w.issues[41].pr.checks = 'PENDING';
  w.issues[42].labels = [];
  assert.deepEqual(w.tick(T(10, 35)).launched, ['er-pr51m']);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
  assert.equal(lockIn(w, REPO).issue, 42);
});

function otherBatchLock(w) {
  const other = join(dirname(w.dir), 'i99');
  mkdirSync(other);
  const lease = join(other, 'lease.json');
  writeFileSync(lease, JSON.stringify({ host: 'test-host', pid: process.pid }));
  writeFileSync(w.lock, JSON.stringify({ key: 'i99', issue: 41 }));
  return lease;
}

for (const status of ['open', 'answered', 'held', 'unreadable after reset']) {
  test(`#285 AC-5 case 4 adopt under another batch’s lock and take it when free with the question ${status}`, () => {
    const w = lateMerge();
    const lease = otherBatchLock(w);
    checkAdoption(w, 'merge', 'er-pr50m');
    assert.deepEqual(lockIn(w, REPO), { key: 'i99', issue: 41 });
    w.issues[41].comments.push(ask('Still working.', new Date(T(10, 36)).toISOString()));
    if (status === 'held') w.edit(l => { l.rows[0].status = 'hold'; });
    if (status === 'answered' || status === 'unreadable after reset') w.edit(l => { l.rows[0].status = 'queued'; });
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.deepEqual(lockIn(w, REPO), { key: 'i99', issue: 41 });
    if (status === 'open') assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
    if (status === 'answered') assert.equal(w.status()[41], 'merging');
    if (status === 'unreadable after reset') w.unreadable.add(w.accts[0].dir);
    rmSync(lease);
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(rowOf(w, 42), ['reviewing', 'waiting for the merge lock', null]);
    assert.equal(lockIn(w, REPO).issue, 41);
    assert.equal(lockIn(w, REPO).key, 'i40');
    w.unreadable.clear();
    w.set('er-pr50m', 'done');
    assert.deepEqual(w.tick(T(10, 50)).launched, ['er-pr51m']);
    assert.equal(lockIn(w, REPO).issue, 42);
  });
}

test('#285 AC-5 case 4 another row releases its lock to the adopted worker before a higher priority merge', () => {
  const w = lateMerge([row(3, 43, { status: 'merging', pr: 52, session: 'er-pr52m' })]);
  w.issues[43] = { pr: { number: 52, approved: true } };
  w.agent('er-pr52m', { stage: 'merge', issue: 43, pr: 52, state: 'working' });
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 43 }));
  checkAdoption(w, 'merge', 'er-pr50m');
  assert.deepEqual(lockIn(w, REPO), { key: 'i40', issue: 43 });
  w.issues[43].pr.merged = true;
  w.set('er-pr52m', 'done');
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(w.status()[41], 'merging');
  assert.equal(lockIn(w, REPO).issue, 41);
  assert.deepEqual(rowOf(w, 42), ['reviewing', 'waiting for the merge lock', null]);
});

const questionStages = [
  { stage: 'refine', name: 'er-i41r' },
  { stage: 'implement', name: 'er-i41a', previous: { stage: 'refine', name: 'er-i41r', status: 'refining' } },
  { stage: 'review', name: 'er-pr50', pr: { number: 50 }, previous: { ...previousAttempt, status: 'implementing' } },
  { stage: 'merge', name: 'er-pr50m', pr: { number: 50, approved: true }, previous: { stage: 'review', name: 'er-pr50', status: 'reviewing', pr: 50 } },
];

const adoptions = w => w.events().filter(e => e.type === 'adopt').map(e => e.session);

for (const { stage, name, pr } of questionStages) {
  test(`#289 AC-2 case 1 adopt ${stage} on the third tick`, () => {
    const w = unrecordedQuestion({ name, pr });
    w.unreadable.add(w.accts[0].dir);
    for (const minute of [35, 40, 45]) {
      if (minute === 45) w.unreadable.clear();
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), minute === 45 ? name : null]);
      assert.deepEqual(pendingQuestions(w), [`#41: ${questionDecision(question41())}`]);
    }
    assert.deepEqual(adoptions(w), [name]);
    assert.deepEqual(w.sessions().map(r => [r.stage, r.name]), [[stage, name]]);
  });
}

test('#289 AC-2 case 2 keep the ended implementer until reset', () => {
  const { w, ticks } = lateQuestionDuring('unreadable');
  assert.deepEqual(ticks.at(-1).row, ['owner', questionDecision(question41()), 'er-i41a']);
  assert.deepEqual(adoptions(w), ['er-i41a']);
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.editedAt = new Date(T(10, 52)).toISOString();
  assert.deepEqual(w.tick(T(10, 55)).launched, ['er-i41a2']);
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.equal(w.launches().length, 1);
  assert.equal(pendingQuestions(w).length, 1);
});

test('#289 AC-2 a later implementer cannot have asked the late question', () => {
  const w = unrecordedQuestion();
  w.agents[w.accts[0].dir][0].startedAt = T(10, 31);
  checkLateQuestion(w, null, T(10, 35));
  assert.deepEqual(adoptions(w), []);
});

// The first account has the previous stage's record. The next worker runs on the second.
function transitionQuestion({ name, pr, previous }, { state = 'working', competing = false, reviewerAsked = false } = {}) {
  const rows = [row(1, 41, { status: previous.status, session: previous.name, pr: previous.pr })];
  if (competing) rows.push(row(2, 42));
  const w = world({ rows, accounts: ['A1', 'A2'] });
  w.issues[41] = { refined: true, pr, comments: [question41()] };
  if (competing) w.issues[42] = { labels: ['P0'], pr: { number: 51, approved: true } };
  w.agent(previous.name, { issue: 41, stage: previous.stage, pr: previous.pr });
  if (!reviewerAsked) {
    w.records[0].idleAt = new Date(T(10, 15)).toISOString();
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  }
  w.agent(name, { alias: 'A2', state, record: false });
  w.agents[w.accts[1].dir][0].startedAt = T(10, reviewerAsked ? 32 : 20);
  w.editedAt = new Date(T(10, 25)).toISOString();
  return w;
}

const mergeQuestion = questionStages.find(s => s.stage === 'merge');
const waitingForLock = ['reviewing', 'waiting for the merge lock', null];

for (const [n, scenario] of [[3, 'working'], [4, 'with a comment'], [5, 'already done']]) {
  test(`#289 AC-2 case ${n} unseen merge ${scenario}`, () => {
    const w = transitionQuestion(mergeQuestion, { competing: true });
    w.unreadable.add(w.accts[1].dir);
    for (const minute of [35, 40]) {
      if (n === 4 && minute === 40) w.issues[41].comments.push(ask('Still working.', new Date(T(10, 38)).toISOString()));
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.deepEqual(rowOf(w, 42), waitingForLock);
      assert.equal(lockIn(w, REPO).issue, 41);
    }
    w.unreadable.clear();
    if (n === 5) w.set('er-pr50m', 'done');
    else {
      assert.deepEqual(w.tick(T(10, 45)).launched, []);
      assert.deepEqual(rowOf(w, 42), waitingForLock);
      assert.equal(rowOf(w, 41)[2], 'er-pr50m');
      w.set('er-pr50m', 'done');
    }
    assert.deepEqual(w.tick(T(10, n === 5 ? 45 : 50)).launched, ['er-pr51m']);
    assert.deepEqual(adoptions(w), n === 5 ? [] : ['er-pr50m']);
    assert.equal(lockIn(w, REPO).issue, 42);
  });
}

for (const [n, change] of [[3, 'hold'], [8, 'hold'], [8, 'lost approval'], [8, 'deletion']]) {
  test(`#289 AC-2 case ${n} the merge lock survives ${change} until the worker ends`, () => {
    const w = transitionQuestion(mergeQuestion, { competing: true, reviewerAsked: n === 8 });
    if (n === 3) w.unreadable.add(w.accts[1].dir);
    else w.issues[41].pr = { ...mergeQuestion.pr, checks: 'PENDING' };
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    assert.equal(lockIn(w, REPO).issue, 41);
    if (change === 'hold') w.edit(l => { l.rows[0].held = true; });
    if (change === 'lost approval') w.issues[41].pr.approved = false;
    if (change === 'deletion') {
      w.edit(l => { l.rows.shift(); });
      w.set('er-pr50m', 'blocked');
    }
    for (const minute of [40, 45]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.equal(lockIn(w, REPO).issue, 41);
      assert.deepEqual(rowOf(w, 42), waitingForLock);
    }
    assert.deepEqual(adoptions(w), []);
    w.unreadable.clear();
    w.set('er-pr50m', 'done');
    assert.deepEqual(w.tick(T(10, 50)).launched, ['er-pr51m']);
  });
}

function listedDuringChecks(question = true) {
  const w = transitionQuestion(mergeQuestion, { competing: true, reviewerAsked: true });
  w.issues[41].pr = { ...mergeQuestion.pr, checks: 'PENDING' };
  if (!question) w.issues[41].comments = [];
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.equal(lockIn(w, REPO).issue, 41);
  return w;
}

function checkMergeWait(w, minute) {
  assert.deepEqual(w.tick(T(10, minute)).launched, []);
  assert.equal(lockIn(w, REPO).issue, 41);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
  assert.deepEqual(adoptions(w), []);
}

for (const closed of ['NOT_PLANNED', 'COMPLETED']) {
  for (const [held, question] of [[false, false], [false, true], [true, false], [true, true]]) {
    test(`#289 AC-2 a listed merge keeps the lock after issue closure (${closed}, held=${held}, question=${question})`, () => {
      const w = listedDuringChecks(question);
      w.issues[41].closed = closed;
      if (held) w.edit(l => { l.rows[0].held = true; });
      checkMergeWait(w, 40);
      w.set('er-pr50m', 'blocked');
      checkMergeWait(w, 45);
      w.edit(l => { Object.assign(l.rows[0], { status: 'queued', held: false }); });
      checkMergeWait(w, 50);
      assert.equal(w.status()[41], 'blocked');
      w.set('er-pr50m', 'done');
      w.agent('er-pr52m', { state: 'working', record: false });
      workerPr(w, 52, true);
      assert.deepEqual(w.tick(T(10, 55)).launched, ['er-pr51m']);
      assert.equal(lockIn(w, REPO).issue, 42);
    });
  }
}

function failedMerge(during = false) {
  const w = world({ rows: [row(1, 41), row(2, 42)], accounts: ['A1', 'A2'] });
  w.issues[41] = { pr: { number: 50, approved: true } };
  w.issues[42] = { pr: { number: 51, approved: true } };
  w.launchFails = true;
  if (during) w.onLaunch = () => w.unreadable.add(w.accts[0].dir);
  const failed = w.tick(T(10, 35));
  assert.deepEqual(failed.events.filter(e => e.type === 'launch-failed').map(e => [e.session, e.account]), [['er-pr50m', 'A1']]);
  assert.deepEqual(w.sessions(), []);
  w.launchFails = false;
  delete w.onLaunch;
  if (!during) w.unreadable.add(w.accts[0].dir);
  return w;
}

function checkDeletedMergeLock(w, minute) {
  assert.deepEqual(w.tick(T(10, minute)).launched, []);
  assert.equal(w.status()[41], 'removed');
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
}

function secondBatch(w) {
  const other = world({ root: w.root, key: 'i99', rows: [row(1, 43)], accounts: [] });
  writeFileSync(join(other.dir, 'settings.json'), JSON.stringify({ ...other.ctx().settings, accounts: w.accts }));
  other.claude = w.claude;
  other.issues[43] = { pr: { number: 60, approved: true } };
  return other;
}

test('#300 AC-2 case 1 a failed launch keeps the lock against a second batch', () => {
  const w = failedMerge();
  w.unreadable.clear();
  w.agent('er-pr50m', { state: 'working', record: false });
  const lock = lockIn(w, REPO);
  assert.equal(lock?.issue, 41);
  assert.deepEqual(secondBatch(w).tick(T(10, 36)).launched, []);
  assert.deepEqual(lockIn(w, REPO), lock);
});

const mergeStart = new Date(T(10, 35)).toISOString();
const rememberedMerge = { issue: 41, pr: 50, name: 'er-pr50m', account: 'A1', startedAt: mergeStart };

function recordedMerge({ single = false, library = false, extraSourceRows = [] } = {}) {
  const name = library ? 'el-pr50m' : 'er-pr50m';
  const merging = { status: 'merging', pr: 50, session: name };
  const accounts = ['A1', 'A2'];
  const rows = [row(1, 41, merging)];
  if (!single) rows.push(row(2, 42));
  const w = library
    ? v2world([...rows.map(r => ({ ...r, repo: LIB })), row2(3, REPO, 41), ...extraSourceRows], { accounts })
    : world({ rows, accounts });
  const repo = library ? LIB : REPO;
  w.issues[41] = { pr: { number: 50, approved: true } };
  if (library) w.issues[lib(41)] = { pr: { number: 50, approved: true } };
  w.issues[library ? lib(42) : 42] = { pr: { number: 51, approved: true } };
  w.agent(name, { stage: 'merge', issue: 41, pr: 50, repo: library ? LIB : undefined, state: 'working', status: 'busy' });
  mkdirSync(dirname(lockOf(w, repo)), { recursive: true });
  writeFileSync(lockOf(w, repo), JSON.stringify({ key: 'i40', ...(library && { home: REPO }), issue: 41, at: mergeStart }));
  return w;
}

function closeThrough52(w, repo = REPO) {
  const issue = repo === REPO ? 41 : lib(41);
  w.prs[`${repo}#50`] = issueNode(41, w.issues[issue], repo).closedByPullRequestsReferences.nodes[0];
  w.issues[issue] = { closed: 'COMPLETED', pr: { number: 52, merged: true } };
}

for (const end of ['worker done', 'PR 50 merged']) {
  test(`#302 AC-2 cases 1 and 2 PR 52 closes the issue, PR 50 keeps the lock until ${end}`, () => {
    const w = recordedMerge();
    closeThrough52(w);
    const before = lockIn(w, REPO);
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.equal(w.status()[41], 'merged');
    assert.deepEqual(lockIn(w, REPO), before);
    assert.deepEqual(rowOf(w, 42), waitingForLock);
    assert.equal(w.queries.length, 1);
    w.tick(T(10, 42));
    assert.deepEqual(lockIn(w, REPO), before);
    if (end === 'worker done') w.set('er-pr50m', 'done');
    else w.prs[`${REPO}#50`].merged = true;
    assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
    assert.equal(lockIn(w, REPO)?.issue, 42);
  });
}

test('#302 AC-2 case 3 a second batch waits for the last row’s recorded merge', () => {
  const w = recordedMerge({ single: true });
  closeThrough52(w);
  w.tick(T(10, 40));
  assert.equal(w.status()[41], 'merged');
  const other = secondBatch(w);
  assert.deepEqual(other.tick(T(10, 41)).launched, []);
  w.set('er-pr50m', 'done');
  w.tick(T(10, 45));
  assert.deepEqual(other.tick(T(10, 46)).launched, ['er-pr60m']);
});

test('#302 AC-2 case 4 a failed separate read of PR 50 keeps the lock', () => {
  const w = recordedMerge();
  closeThrough52(w);
  w.tick(T(10, 40));
  w.prs[`${REPO}#50`] = null;
  const result = w.tick(T(10, 45));
  assert.ok(!result.githubDown);
  assert.deepEqual(result.launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.match(w.queries.at(-1), /pr_50: pullRequest/);
});

test('#302 AC-2 case 5 a recorded library merge leaves the source free to merge the same PR number', () => {
  const w = recordedMerge({ library: true });
  closeThrough52(w, LIB);
  const before = lockIn(w, LIB);
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m']);
  assert.equal(at2(w)['el#41'][0], 'merged');
  assert.deepEqual(lockIn(w, LIB), before);
  assert.equal(lockIn(w, REPO)?.issue, 41);
});

test('#302 AC-2 a takeover record without an account does not keep the lock of a ✅ row', () => {
  const w = recordedMerge();
  closeThrough52(w);
  Object.assign(w.records[0], { account: null, id: null, sessionId: null, state: 'unknown' });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.agents[w.accts[0].dir] = [];
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
  assert.equal(w.status()[41], 'merged');
  assert.equal(lockIn(w, REPO)?.issue, 42);
});

test('#302 AC-2 a finished library merge takes no lock in the source repository', () => {
  const w = recordedMerge({ library: true });
  closeThrough52(w, LIB);
  w.issues[41] = { closed: 'COMPLETED', pr: { number: 50, merged: true } };
  for (const now of [T(10, 40), T(10, 45)]) w.tick(now);
  assert.equal(lockIn(w, LIB)?.issue, 41);
  assert.equal(lockIn(w, REPO), null);
});

test('#302 AC-2 case 5 the PRs 50 of two repositories are checked apart', () => {
  const w = recordedMerge({ library: true });
  w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50, state: 'working', status: 'busy' });
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41, at: mergeStart }));
  for (const repo of [REPO, LIB]) closeThrough52(w, repo);
  w.tick(T(10, 40));
  assert.deepEqual([REPO, LIB].map(repo => lockIn(w, repo)?.issue), [41, 41]);
  w.prs[`${LIB}#50`].merged = true;
  assert.deepEqual(w.tick(T(10, 45)).launched, ['el-pr51m']);
  assert.deepEqual([REPO, LIB].map(repo => lockIn(w, repo)?.issue), [41, 42]);
});

test('#302 AC-2 a recorded merge without a PR number keeps the lock until it ends', () => {
  const w = recordedMerge();
  w.records[0].pr = null;
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  closeThrough52(w);
  for (const now of [T(10, 40), T(10, 45)]) assert.deepEqual(w.tick(now).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 50)).launched, ['er-pr51m']);
});

test('#302 AC-2 a running review of a ✅ row does not keep the lock', () => {
  const w = stoppedMerge({});
  w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50, state: 'working', status: 'busy' });
  closeThrough52(w);
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
});

const mergeReports = w => w.pending().filter(e => e.session === 'er-pr50m').map(e => [e.type, e.task, e.session, e.account]);

test('#302 AC-2 case 6 report a stall four hours after PR 50 took the lock', () => {
  const w = recordedMerge();
  closeThrough52(w);
  w.tick(T(10, 40));
  w.tick(T(14, 34));
  assert.deepEqual(mergeReports(w), []);
  w.tick(T(14, 35));
  assert.deepEqual(mergeReports(w), [['stall', 41, 'er-pr50m', 'A1']]);
});

test('#302 AC-2 a limited merge keeps a ✅ row’s lock and stalls once at four hours if the stop fails', () => {
  const w = recordedMerge();
  closeThrough52(w);
  w.set('er-pr50m', 'blocked');
  w.logs[w.records[0].id] = "You've hit your session limit · resets 4pm (UTC)\n";
  w.stopFails = true;
  const before = lockIn(w, REPO);
  for (const now of [T(10, 40), T(14, 34), T(14, 35), T(15)]) {
    const result = w.tick(now);
    assert.equal(w.status()[41], 'merged');
    assert.equal(w.sessions()[0].state, 'limited');
    assert.ok(result.events.some(e => e.type === 'stop-failed' && e.session === 'er-pr50m'));
    assert.deepEqual(result.launched, []);
    assert.deepEqual(lockIn(w, REPO), before);
    assert.deepEqual(mergeReports(w), now < T(14, 35) ? [] : [['stall', 41, 'er-pr50m', 'A1']]);
  }
});

for (const state of ['blocked', 'done']) {
  test(`#302 AC-2 case 7 stop a ${state} merge when PR 52 closes the issue`, () => {
    const w = recordedMerge();
    closeThrough52(w);
    w.set('er-pr50m', state);
    const first = w.tick(T(10, 40));
    assert.deepEqual(first.stopped, ['er-pr50m']);
    assert.deepEqual([...first.launched, ...w.tick(T(10, 45)).launched], ['er-pr51m']);
  });
}

test('#302 AC-2 case 8 PR 50 itself closes the issue while its worker is busy', () => {
  const w = recordedMerge();
  w.issues[41] = { closed: 'COMPLETED', pr: { number: 50, merged: true } };
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
  assert.equal(lockIn(w, REPO)?.issue, 42);
});

function stoppedMerge(options = { single: true }) {
  const w = recordedMerge(options);
  w.set(w.records[0].name, 'stopped');
  Object.assign(w.records[0], { state: 'stopped', limited: true, endedAt: mergeStart });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  return w;
}

// A PR outside the row's current links, read separately by the loop.
function workerPr(w, number, merged, repo = REPO) {
  w.prs[`${repo}#${number}`] = issueNode(41, { pr: { number, merged } }, repo).closedByPullRequestsReferences.nodes[0];
}

function unrecordedMerge(state, name = 'er-pr70m', cwd) {
  const w = world({ rows: [row(1, 41), row(2, 42)] });
  w.issues[41] = { pr: { number: 50, approved: true } };
  w.issues[42] = { pr: { number: 51, approved: true } };
  w.agent(name, { state, cwd, record: false });
  workerPr(w, 70, false);
  return w;
}

for (const [state, end] of [['working', 'done'], ['blocked', 'PR merged']]) {
  test(`#304 AC-2 cases 1 and 2 both rows wait without a lock for er-pr70m (${state} until ${end})`, () => {
    const w = unrecordedMerge(state);
    for (const now of [T(10, 40), T(10, 45)]) {
      assert.deepEqual(w.tick(now).launched, []);
      assert.equal(lockIn(w, REPO), null);
      for (const issue of [41, 42]) assert.deepEqual(rowOf(w, issue), waitingForLock);
    }
    assert.equal(w.queries.filter(q => q.includes('pr_70: pullRequest')).length, 2);
    if (end === 'done') w.set('er-pr70m', 'done');
    else workerPr(w, 70, true);
    assert.deepEqual(w.tick(T(10, 50)).launched, ['er-pr50m']);
    assert.equal(lockIn(w, REPO)?.issue, 41);
  });
}

test('#304 AC-2 case 3 an unrelated blocked merge prevents a retry under its own lock', () => {
  const w = stoppedMerge({});
  w.agent('er-pr70m', { state: 'blocked', record: false });
  workerPr(w, 70, false);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(lockIn(w, REPO), null);
});

for (const [state, type] of [['blocked', 'session-blocked'], ['working', 'stall']]) {
  test(`#304 AC-2 case 4 report er-pr70m once (${type})`, () => {
    const w = unrecordedMerge(state);
    w.agents[w.accts[0].dir][0].startedAt = T(6, 35);
    if (state === 'working') {
      w.tick(T(10, 34));
      assert.deepEqual(w.pending(), []);
    }
    for (const now of [T(10, 40), T(10, 45), T(19)]) {
      w.tick(now);
      const reports = w.pending().filter(e => e.session === 'er-pr70m');
      assert.deepEqual(reports.map(e => [e.type, e.account]), [[type, 'A1']]);
      assert.ok([41, 42].includes(reports[0].task));
      assert.deepEqual(rowOf(w, reports[0].task), waitingForLock);
      w.set('er-pr70m', state === 'blocked' ? 'working' : 'blocked');
    }
    assert.equal(w.claudeCalls.some(c => c.args[0] === 'stop'), false);
  });
}

test('#304 AC-2 an unreadable PR shared by two unrecorded attempts is checked once per tick', () => {
  const w = unrecordedMerge('working');
  w.agent('er-pr70m2', { state: 'working', record: false });
  w.prs[`${REPO}#70`] = null;
  const result = w.tick(T(10, 40));
  assert.ok(!result.githubDown);
  assert.deepEqual(result.launched, []);
  assert.equal(lockIn(w, REPO), null);
  assert.equal(w.queries.filter(q => q.includes('pr_70: pullRequest')).length, 1);
  workerPr(w, 70, true);
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m']);
});

test('#304 AC-2 an unmatched worker leaves a free lock for a recorded merge already running', () => {
  const w = recordedMerge();
  rmSync(w.lock);
  w.agent('er-pr70m', { state: 'working', record: false });
  workerPr(w, 70, false);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
});

test('#304 AC-2 case 4 keep one judgment across an interrupted ledger write', () => {
  const w = unrecordedMerge('blocked');
  w.onRead = n => { if (n === 2) throw new Error('interrupted before ledger write'); };
  assert.throws(() => w.tick(T(10, 40)), /interrupted before ledger write/);
  assert.deepEqual(w.pending().map(e => e.session), ['er-pr70m']);
  w.tick(T(10, 45));
  assert.deepEqual(w.pending().map(e => e.session), ['er-pr70m']);
});

test('#304 AC-2 case 4 a listing without a start time is never a stall', () => {
  const w = unrecordedMerge('working');
  delete w.agents[w.accts[0].dir][0].startedAt;
  w.tick(T(19));
  assert.deepEqual(w.pending(), []);
});

test('#304 AC-2 case 4 the judgment names a waiting task of the worker’s repository', () => {
  const w = v2world([row2(1, REPO, 41), row2(2, LIB, 42)]);
  w.issues[41] = { pr: { number: 50, approved: true } };
  w.issues[lib(42)] = { pr: { number: 51, approved: true } };
  w.agent('el-pr70m', { repo: LIB, state: 'blocked', record: false });
  workerPr(w, 70, false, LIB);
  w.tick(T(10, 40));
  assert.deepEqual(w.pending().map(e => [e.type, e.repo, e.task, e.session]), [['session-blocked', LIB, 42, 'el-pr70m']]);
});

test('#304 AC-2 case 5 only the library waits for el-pr70m', () => {
  const w = v2world([row2(1, LIB, 41), row2(2, REPO, 41)]);
  for (const issue of [lib(41), 41]) w.issues[issue] = { pr: { number: 50, approved: true } };
  w.agent('el-pr70m', { repo: LIB, state: 'working', record: false });
  workerPr(w, 70, false, LIB);
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m']);
  assert.equal(lockIn(w, LIB), null);
  assert.equal(lockIn(w, REPO)?.issue, 41);
});

test('#304 AC-2 only the source waits when the library’s PR 70 has merged', () => {
  const w = v2world([row2(1, REPO, 41), row2(2, LIB, 41)]);
  for (const issue of [41, lib(41)]) w.issues[issue] = { pr: { number: 50, approved: true } };
  w.agent('er-pr70m', { state: 'working', record: false });
  w.agent('el-pr70m', { repo: LIB, state: 'working', record: false });
  workerPr(w, 70, false);
  workerPr(w, 70, true, LIB);
  assert.deepEqual(w.tick(T(10, 40)).launched, ['el-pr50m']);
  assert.equal(lockIn(w, REPO), null);
  assert.equal(lockIn(w, LIB)?.issue, 41);
});

for (const [name, state, cwd] of [['er-pr70m', 'done'], ['er-pr70m', 'working', '/other'], ['er-pr70', 'working']]) {
  test(`#304 AC-2 case 6 ignore ${name} ${state}${cwd ? ' elsewhere' : ''}`, () => {
    const w = unrecordedMerge(state, name, cwd);
    assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m']);
    assert.equal(lockIn(w, REPO)?.issue, 41);
  });
}

// Stage judgments name the worker in the detail. Merge waits carry the stage, session and account.
const mergeWaits = w => w.pending().filter(e => e.stage === 'merge').map(e => [e.type, e.task, e.session, e.account]);
const blockedRetry = ['session-blocked', 41, 'er-pr50m2', 'A1'];
// Row 41 with the recorded er-pr50m and a later recorded worker, which the row names.
function laterWorker(name, worker, over) {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: name, ...over }), row(2, 42)] });
  w.issues[41] = { pr: { number: 50, approved: true } };
  w.issues[42] = { pr: { number: 51, approved: true } };
  for (const [n, o] of [['er-pr50m', {}], [name, worker]]) w.agent(n, { stage: 'merge', issue: 41, pr: 50, state: 'working', status: 'busy', ...o });
  return w;
}

test('#306 AC-2 case 1 blocked retry', () => {
  const w = unrecordedMerge('blocked', 'er-pr50m2');
  for (const now of [T(10, 40), T(10, 45), T(19)]) {
    assert.deepEqual(w.tick(now).launched, []);
    assert.equal(lockIn(w, REPO)?.issue, 41);
    assert.deepEqual(rowOf(w, 42), waitingForLock);
    assert.deepEqual(adoptions(w), []);
    assert.deepEqual(mergeWaits(w), [blockedRetry]);
  }
});

test('#306 AC-2 case 1 blocked library retry', () => {
  const w = v2world([row2(1, LIB, 41), row2(2, LIB, 42), row2(3, REPO, 41)]);
  for (const issue of [lib(41), 41]) w.issues[issue] = { pr: { number: 50, approved: true } };
  w.issues[lib(42)] = { pr: { number: 51, approved: true } };
  w.agent('el-pr50m2', { repo: LIB, state: 'blocked', record: false });
  for (const now of [T(10, 40), T(19)]) {
    assert.deepEqual(w.tick(now).launched, now === T(10, 40) ? ['er-pr50m'] : []);
    assert.equal(lockIn(w, LIB)?.issue, 41);
    assert.deepEqual(rowOf(w, 42), waitingForLock);
    assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'el-pr50m2', 'A1']]);
    assert.equal(w.pending()[0].repo, LIB);
  }
});

for (const reason of ['row held', 'batch paused', 'cap full', 'merge off', 'check pending']) {
  test(`#306 AC-2 case 2 no adoption (${reason})`, () => {
    const rows = [row(1, 41, { pr: 50 }), row(2, 42)];
    if (reason === 'cap full') rows.push(row(3, 43, { status: 'implementing', session: 'er-i43a' }));
    const w = world({ rows, cap: 1, accounts: ['A1', 'A2'] });
    w.issues[41] = { pr: { number: 50, approved: true } };
    w.issues[42] = { pr: { number: 51, approved: true } };
    w.agent('er-pr50m', { state: 'blocked', record: false });
    if (reason === 'row held') w.edit(l => { l.rows[0].status = 'hold'; });
    if (reason === 'cap full') {
      w.issues[43] = { refined: true };
      w.agent('er-i43a', { alias: 'A2', issue: 43, stage: 'implement', state: 'working' });
    }
    if (reason === 'merge off') writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...w.ctx().settings, merge: 'off' }));
    if (reason === 'check pending') w.issues[41].pr.checks = 'PENDING';
    for (const now of [T(10, 40), T(19)]) {
      if (reason === 'batch paused') pausedTick(w, now);
      else w.tick(now);
      assert.equal(lockIn(w, REPO)?.issue, 41);
      assert.deepEqual(adoptions(w), []);
      assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
    }
  });
}

test('#306 AC-2 a merging row without a record of its worker', () => {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' })] });
  w.issues[41] = { pr: { number: 50, approved: true } };
  w.agent('er-pr50m', { state: 'blocked', record: false });
  for (const now of [T(10, 40), T(19)]) {
    pausedTick(w, now);
    assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m']);
    assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
  }
});

test('#306 AC-2 case 3 only the lock holder', () => {
  const w = unrecordedMerge('blocked', 'er-pr50m2');
  w.agent('er-pr51m2', { state: 'blocked', record: false });
  for (const now of [T(10, 40), T(10, 45)]) {
    w.tick(now);
    assert.equal(lockIn(w, REPO)?.issue, 41);
    assert.deepEqual(mergeWaits(w), [blockedRetry]);
  }
  w.set('er-pr50m2', 'done');
  for (const now of [T(10, 50), T(19)]) {
    w.tick(now);
    assert.equal(lockIn(w, REPO)?.issue, 42);
    assert.deepEqual(mergeWaits(w), [blockedRetry, ['session-blocked', 42, 'er-pr51m2', 'A1']]);
  }
});

test('#306 AC-3 case 1 four hours on the lock', () => {
  const w = unrecordedMerge('working', 'er-pr50m2');
  w.agents[w.accts[0].dir][0].startedAt = T(6);
  for (const now of [T(10, 40), T(14, 35), T(14, 45), T(23)]) {
    w.tick(now);
    assert.equal(lockIn(w, REPO)?.at, new Date(T(10, 40)).toISOString());
    assert.deepEqual(mergeWaits(w), now < T(14, 45) ? [] : [['stall', 41, 'er-pr50m2', 'A1']]);
  }
});

for (const [state, later, type] of [['working', 'blocked', 'stall'], ['blocked', 'working', 'session-blocked']]) {
  test(`#306 AC-3 case 2 ${state} then ${later}`, () => {
    const w = unrecordedMerge(state, 'er-pr50m2');
    w.tick(T(10, 40));
    if (state === 'working') w.tick(T(14, 45));
    const expected = [[type, 41, 'er-pr50m2', 'A1']];
    assert.deepEqual(mergeWaits(w), expected);
    w.set('er-pr50m2', later);
    for (const now of [T(14, 50), T(23)]) {
      w.tick(now);
      assert.deepEqual(mergeWaits(w), expected);
    }
  });
}

test('#306 AC-3 case 3 interrupted before saving loop.json', () => {
  const w = unrecordedMerge('blocked', 'er-pr50m2');
  w.onRead = n => { if (n === 2) throw new Error('interrupted before ledger write'); };
  assert.throws(() => w.tick(T(10, 40)), /interrupted before ledger write/);
  assert.deepEqual(mergeWaits(w), [blockedRetry]);
  assert.ok(!existsSync(join(w.dir, 'loop.json')) || !w.loop().reportedMergeWorkers);
  for (const now of [T(10, 45), T(19)]) {
    w.tick(now);
    assert.deepEqual(mergeWaits(w), [blockedRetry]);
  }
});

for (const [state, type] of [['blocked', 'session-blocked'], ['working', 'stall']]) {
  test(`#306 AC-4 case 1 held row (${state})`, () => {
    const w = recordedMerge();
    const lock = lockIn(w, REPO);
    w.edit(l => { l.rows[0].held = true; });
    w.set('er-pr50m', state);
    for (const now of [T(10, 40), T(14, 34), T(14, 35), T(23)]) {
      w.tick(now);
      assert.deepEqual(lockIn(w, REPO), lock);
      assert.deepEqual(mergeWaits(w), state === 'working' && now < T(14, 35) ? [] : [[type, 41, 'er-pr50m', 'A1']]);
    }
  });
}

for (const reason of ['lost approval', 'check pending']) {
  test(`#306 AC-4 case 2 recorded worker (${reason})`, () => {
    const w = recordedMerge();
    w.set('er-pr50m', 'blocked');
    if (reason === 'lost approval') w.issues[41].pr.approved = false;
    else w.issues[41].pr.checks = 'PENDING';
    for (const now of [T(10, 40), T(19)]) {
      w.tick(now);
      assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
    }
  });
}

test('#306 AC-4 case 3 blocked retry beside the watched worker', () => {
  const w = recordedMerge();
  w.agent('er-pr50m2', { state: 'blocked', record: false });
  for (const now of [T(10, 40), T(19)]) {
    w.tick(now);
    assert.deepEqual(mergeWaits(w), [blockedRetry]);
  }
});

test('#306 AC-2 two listed attempts both report an input wait', () => {
  const w = unrecordedMerge('blocked', 'er-pr50m2');
  w.agent('er-pr50m3', { state: 'blocked', record: false });
  for (const now of [T(10, 40), T(19)]) {
    assert.deepEqual(w.tick(now).launched, []);
    assert.deepEqual(mergeWaits(w), [blockedRetry, ['session-blocked', 41, 'er-pr50m3', 'A1']]);
  }
});

test('#306 AC-4 a limited worker stalls when the only account is cooling', () => {
  const w = limitedMerge({ accounts: ['A1'] });
  w.logs[w.records[0].id] = "You've hit your session limit · resets Nov 20, 4pm (UTC)\n";
  for (const now of [T(10, 40), T(14, 39), T(14, 40), T(23)]) {
    assert.deepEqual(w.tick(now).launched, []);
    assert.equal(w.status()[41], 'merging');
    assert.equal(w.sessions()[0].state, 'limited');
    assert.equal(lockIn(w, REPO).at, new Date(T(10, 40)).toISOString());
    assert.deepEqual(mergeWaits(w), now < T(14, 40) ? [] : [['stall', 41, 'er-pr50m', 'A1']]);
  }
  assert.ok(!w.claudeCalls.some(c => c.args[0] === 'stop'));
});

test('#306 AC-4 an earlier worker stalls after the latest merge ended', () => {
  const w = laterWorker('er-pr50m2', { state: 'stopped' });
  for (const now of [T(10, 40), T(14, 40), T(23)]) {
    w.tick(now);
    assert.equal(w.status()[41], 'merging');
    assert.deepEqual(mergeWaits(w), now < T(14, 40) ? [] : [['stall', 41, 'er-pr50m', 'A1']]);
  }
});

test('#306 AC-4 a held row reports both recorded merge workers', () => {
  const w = laterWorker('er-pr50m2', { state: 'blocked' });
  w.edit(l => { l.rows[0].status = 'hold'; });
  for (const now of [T(10, 40), T(14, 40), T(23)]) {
    w.tick(now);
    assert.deepEqual(mergeWaits(w), now < T(14, 40) ? [blockedRetry] : [blockedRetry, ['stall', 41, 'er-pr50m', 'A1']]);
  }
});

for (const library of [false, true]) {
  test(`#306 AC-4 failed stops preserve the limited worker’s lock until replacement (${library ? 'library' : 'source'})`, () => {
    const w = recordedMerge({ library });
    const repo = library ? LIB : REPO;
    const before = lockIn(w, repo);
    const { name, id } = w.records[0];
    w.set(name, 'blocked');
    w.logs[id] = "You've hit your session limit · resets Nov 20, 4pm (UTC)\n";
    w.stopFails = true;
    for (const now of [T(10, 40), T(14, 34), T(14, 35), T(23)]) {
      const result = w.tick(now);
      assert.ok(result.events.some(e => e.type === 'stop-failed' && e.session === name));
      assert.deepEqual(result.launched, library && now === T(10, 40) ? ['er-pr50m'] : []);
      assert.deepEqual(lockIn(w, repo), before);
      assert.deepEqual(mergeWaits(w), now < T(14, 35) ? [] : [['stall', 41, name, 'A1']]);
    }
    w.stopFails = false;
    const result = w.tick(T(23, 5));
    assert.deepEqual([result.stopped, result.launched], [[name], [name + '2']]);
    assert.equal(lockIn(w, repo).at, new Date(T(23, 5)).toISOString());
  });
}

for (const race of ['busy guard', 'different holder']) {
  test(`#306 AC-4 a replacement waits if the lock cannot be renewed after the stop (${race})`, () => {
    const w = limitedMerge();
    w.issues[41].pr.checks = 'PENDING';
    w.tick(T(10, 55));
    w.issues[41].pr.checks = 'SUCCESS';
    const other = { key: 'i99', issue: 7, at: mergeStart };
    w.onStop = () => {
      if (race === 'busy guard') writeFileSync(`${w.lock}.guard`, '');
      else writeFileSync(w.lock, JSON.stringify(other));
    };
    const result = w.tick(T(11));
    assert.deepEqual([result.stopped, result.launched], [['er-pr50m'], []]);
    assert.deepEqual(rowOf(w, 41), ['reviewing', 'waiting for checks to finish', 'er-pr50m']);
    if (race === 'different holder') assert.deepEqual(lockIn(w, REPO), other);
    else rmSync(`${w.lock}.guard`);
    assert.deepEqual(w.tick(T(11, 5)).launched, ['er-pr50m2']);
    assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m2']);
  });
}

test('#306 AC-4 a fresh lock is taken before stopping a limited worker of a merged PR', () => {
  const w = limitedMerge();
  workerPr(w, 50, true);
  w.issues[41].pr = { number: 52, approved: true };
  let atStop;
  w.onStop = () => { atStop = lockIn(w, REPO); };
  assert.deepEqual(w.tick(T(11)).launched, ['er-pr52m']);
  assert.equal(atStop.issue, 41);
  assert.deepEqual(lockIn(w, REPO), atStop);
});

test('#306 AC-4 a replacement that may have started keeps its renewed lock', () => {
  const w = stoppedMerge();
  w.launchFails = true;
  w.tick(T(11));
  assert.deepEqual(w.loop().failedMerges.map(x => x.name), ['er-pr50m2']);
  assert.equal(lockIn(w, REPO).at, new Date(T(11)).toISOString());
});

for (const library of [false, true]) {
  test(`#306 AC-4 a replacement and its retry keep the earlier worker’s lock time when neither starts (${library ? 'library' : 'source'})`, () => {
    const w = recordedMerge({ single: true, library });
    const { name, repo } = w.records[0];
    const id = w.agent(name + '2', { repo, stage: 'merge', issue: 41, pr: 50, state: 'blocked' });
    w.logs[id] = "You've hit your session limit · resets 4pm (UTC)\n";
    const cli = w.claude;
    w.claude = (cmd, args, opts) => args[0] === '--bg' && args.includes(name + '3') ? { code: null, error: { code: 'ENOENT' } } : cli(cmd, args, opts);
    for (const now of [T(14, 35), T(14, 40)]) {
      const result = w.tick(now);
      assert.deepEqual(result.stopped, now === T(14, 35) ? [name + '2'] : []);
      assert.ok(result.events.some(e => e.type === 'launch-failed' && e.session === name + '3'));
      assert.deepEqual(result.launched, library && now === T(14, 35) ? ['er-pr50m'] : []);
      const lock = lockIn(w, repo ?? REPO);
      assert.deepEqual([lock?.issue, lock?.at], [41, mergeStart]);
      assert.ok(lock.id);
      assert.deepEqual(mergeWaits(w), [['stall', 41, name, 'A1']]);
    }
  });
}

function failedSkippedMerge({ library = false, retry = false } = {}) {
  const w = library ? v2world([row2(1, LIB, 41), row2(2, REPO, 41)]) : world({ rows: [row(1, 41, retry
    ? { status: 'merging', pr: 50, session: 'er-pr50m2' } : {})] });
  w.issues[library ? lib(41) : 41] = { pr: { number: 50, approved: true } };
  if (library) w.issues[41] = { pr: { number: 50, approved: true, checks: 'PENDING' } };
  if (retry) {
    w.agent('er-pr50m2', { stage: 'merge', issue: 41, pr: 50, state: 'stopped', attempt: 2 });
    Object.assign(w.records[0], { limited: true, endedAt: mergeStart });
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  }
  const session = library ? 'el-pr50m' : retry ? 'er-pr50m3' : 'er-pr50m';
  queueJudgment(w.dir, { type: 'session-blocked', task: 41, ...(library && { repo: LIB }), stage: 'merge', session, account: 'A1' }, T(10, 35));
  w.launchFails = true;
  w.tick(T(10, 40));
  w.launchFails = false;
  assert.deepEqual(w.launches().map(nameOf), [library ? 'el-pr50m2' : retry ? 'er-pr50m4' : 'er-pr50m2']);
  return w;
}

for (const library of [false, true]) {
  test(`#308 AC-2 case ${library ? 2 : 1} adopt ${library ? 'el-pr50m2 beside er-pr50m' : 'er-pr50m2'} after a launch error`, () => {
    const w = failedSkippedMerge({ library });
    const repo = library ? LIB : REPO;
    const name = library ? 'el-pr50m2' : 'er-pr50m2';
    w.agent(name, { repo, record: false, state: 'working' });
    if (library) {
      w.issues[41].pr.checks = 'SUCCESS';
      w.agent('er-pr50m', { state: 'working', record: false });
    }
    assert.deepEqual(w.tick(T(10, 41)).launched, []);
    const expected = library ? [[LIB, name], [REPO, 'er-pr50m']] : [[REPO, name]];
    assert.deepEqual(w.sessions().map(r => [r.repo ?? REPO, r.name, r.attempt, r.account]).sort(),
      expected.map(([repo, name]) => [repo, name, 1, 'A1']).sort());
    assert.deepEqual(w.ledger().rows.map(r => [r.repo ?? REPO, r.session]), expected);
    for (const [repo] of expected) assert.equal(lockIn(w, repo)?.issue, 41);
    w.set(name, 'done');
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(w.pending().filter(e => e.type === 'merge-stopped').map(e => [e.repo ?? REPO, e.task]), [[repo, 41]]);
    assert.equal(w.launches().length, 1);
  });
}

test('#308 AC-2 case 3 adopt er-pr50m4 as attempt 2', () => {
  const w = failedSkippedMerge({ retry: true });
  w.agent('er-pr50m4', { record: false, state: 'working' });
  assert.deepEqual(w.tick(T(10, 41)).launched, []);
  assert.deepEqual(w.sessions().map(r => [r.name, r.attempt]), [['er-pr50m2', 2], ['er-pr50m4', 2]]);
  assert.equal(w.ledger().rows[0].session, 'er-pr50m4');
  assert.equal(lockIn(w, REPO)?.issue, 41);
});

test('#308 AC-2 case 4 adopt only er-pr52m when the row changes PR', () => {
  const w = failedSkippedMerge();
  workerPr(w, 50, false);
  w.issues[41].pr = { number: 52, approved: true };
  for (const name of ['er-pr50m2', 'er-pr52m']) w.agent(name, { state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 41)).launched, []);
  assert.deepEqual(w.sessions().map(r => [r.pr, r.name]), [[52, 'er-pr52m']]);
  assert.equal(w.ledger().rows[0].session, 'er-pr52m');
});

function twoFailedMerges() {
  const w = failedMerge();
  const st = w.loop();
  writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ ...st, failedMerges: [...st.failedMerges,
    { issue: 41, pr: 50, name: 'er-pr50m2', account: 'A2', startedAt: new Date(T(10, 38)).toISOString() }] }));
  return w;
}

test('#308 AC-2 adopt the latest of two remembered launches', () => {
  const w = twoFailedMerges();
  w.agent('er-pr50m2', { alias: 'A2', state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(w.sessions().map(r => [r.name, r.account]), [['er-pr50m2', 'A2']]);
});

test('#308 AC-2 adopt the latest when both remembered workers are working and keep the lock while the earlier one runs', () => {
  const w = twoFailedMerges();
  w.unreadable.clear();
  w.agent('er-pr50m', { state: 'working', record: false });
  w.agent('er-pr50m2', { alias: 'A2', state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(w.sessions().map(r => [r.name, r.account]), [['er-pr50m2', 'A2']]);
  assert.equal(w.ledger().rows[0].session, 'er-pr50m2');
  assert.equal(lockIn(w, REPO)?.issue, 41);
  w.set('er-pr50m2', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(adoptions(w), ['er-pr50m2']);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
});

for (const [later, minute, setup] of [
  ['is unreadable', 40, w => w.unreadable.add(w.accts[1].dir)],
  ['does not list the worker yet', 39],
  ['lists the name only in another checkout', 39, w => w.agent('er-pr50m2', { alias: 'A2', state: 'working', record: false, cwd: '/other' })],
]) {
  test(`#308 AC-2 adopt the earlier launch when the later account ${later}`, () => {
    const w = twoFailedMerges();
    w.issues[42].pr.checks = 'PENDING';
    w.unreadable.clear();
    setup?.(w);
    w.agent('er-pr50m', { state: 'working', record: false });
    assert.deepEqual(w.tick(T(10, minute)).launched, []);
    assert.deepEqual(w.sessions().map(r => [r.name, r.account]), [['er-pr50m', 'A1']]);
    assert.equal(w.ledger().rows[0].session, 'er-pr50m');
    assert.equal(lockIn(w, REPO)?.issue, 41);
    w.set('er-pr50m', 'done');
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(w.pending().filter(e => e.type === 'merge-stopped').map(e => e.task), [41]);
  });
}

function listMergeWorker(w, name, state, minute, alias = 'A1') {
  w.agent(name, { alias, state, record: false });
  w.agents[w.accts.find(a => a.alias === alias).dir].at(-1).startedAt = T(10, minute);
}

function adoptEarlierMerge() {
  const w = twoFailedMerges();
  w.unreadable.clear();
  w.unreadable.add(w.accts[1].dir);
  listMergeWorker(w, 'er-pr50m', 'working', 36);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(adoptions(w), ['er-pr50m']);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  w.set('er-pr50m', 'done');
  return w;
}

function waitForLaterMerge(w, now) {
  assert.deepEqual(w.tick(now).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
}

test('#310 AC-2 case 1 wait until the later worker ends', () => {
  const w = adoptEarlierMerge();
  waitForLaterMerge(w, T(10, 45));
  waitForLaterMerge(w, T(10, 50));
  w.unreadable.clear();
  listMergeWorker(w, 'er-pr50m2', 'working', 39, 'A2');
  waitForLaterMerge(w, T(10, 55));
  waitForLaterMerge(w, T(11));
  w.set('er-pr50m2', 'done');
  assert.deepEqual(w.tick(T(11, 5)).launched, ['er-pr51m']);
});

test('#310 AC-2 case 2 resume when the later worker is absent', () => {
  const w = adoptEarlierMerge();
  waitForLaterMerge(w, T(10, 45));
  w.unreadable.clear();
  assert.deepEqual(w.tick(T(10, 50)).launched, ['er-pr51m']);
});

test('#310 AC-2 case 3 resume when PR 50 merges despite unreadable A2', () => {
  const w = adoptEarlierMerge();
  w.issues[41].pr.merged = true;
  w.issues[41].closed = 'COMPLETED';
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
});

function askMergeQuestion(w, at = T(10, 37)) {
  w.unreadable.clear();
  w.editedAt = mergeStart;
  const question = ask(question41().body, new Date(at).toISOString());
  w.issues[41].comments = [question];
  return question;
}

for (const [n, scenario, state, reviewed, questionAt] of [
  [1, 'adopt the blocked asker', 'blocked', false],
  [1, 'adopt the asker when the question falls between the launch and start of er-pr50m2', 'blocked', false, T(10, 38) + 30_000],
  [2, 'record the merge stage after review', 'blocked', true],
  [3, 'record the ended asker’s merge stage', 'done', true],
]) {
  test(`#310 AC-3 case ${n} ${scenario}`, () => {
    const w = twoFailedMerges();
    const question = askMergeQuestion(w, questionAt);
    if (reviewed) {
      w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50, state: 'stopped' });
      w.records[0].endedAt = mergeStart;
      writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
    }
    listMergeWorker(w, 'er-pr50m', state, 36);
    listMergeWorker(w, 'er-pr50m2', 'working', 39, 'A2');
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    const receipt = readReceipts(w.ledger().decisions)[digest(question.url.toLowerCase())];
    assert.deepEqual({ adopted: adoptions(w), stage: receipt?.stage }, { adopted: state === 'done' ? [] : ['er-pr50m'], stage: 'merge' });
    assert.equal(lockIn(w, REPO)?.issue, 41);
    if (state === 'blocked') {
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question), 'er-pr50m']);
      assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
    }
  });
}

for (const [n, later] of [[4, true], [5, false]]) {
  test(`#310 AC-3 case ${n} adopt er-pr50m3 across a gap ${later ? 'with' : 'without'} er-pr50m4`, () => {
    const w = twoFailedMerges();
    askMergeQuestion(w);
    const st = w.loop();
    Object.assign(st.failedMerges[0], { name: 'er-pr50m3', startedAt: new Date(T(10, 36)).toISOString() });
    if (later) st.failedMerges[1].name = 'er-pr50m4';
    else st.failedMerges.pop();
    writeFileSync(join(w.dir, 'loop.json'), JSON.stringify(st));
    listMergeWorker(w, 'er-pr50m', 'done', 35);
    queueJudgment(w.dir, { type: 'session-blocked', task: 41, stage: 'merge', session: 'er-pr50m2', account: 'A1' }, T(10, 35));
    listMergeWorker(w, 'er-pr50m3', 'blocked', 36);
    if (later) listMergeWorker(w, 'er-pr50m4', 'working', 39, 'A2');
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.deepEqual(adoptions(w), ['er-pr50m3']);
  });
}

test('#308 AC-2 fall back to el-pr50m when only the source checkout lists el-pr50m2', () => {
  const w = failedSkippedMerge({ library: true });
  w.agent('el-pr50m2', { state: 'working', record: false });
  w.agent('el-pr50m', { repo: LIB, state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 41)).launched, []);
  assert.deepEqual(adoptions(w), ['el-pr50m']);
  assert.equal(lockIn(w, LIB)?.issue, 41);
});

test('#308 AC-2 adopt er-pr50m2 with an open owner question without reporting it as blocked', () => {
  const w = failedSkippedMerge();
  const question = ask(question41().body, new Date(T(10, 41)).toISOString());
  w.editedAt = new Date(T(10, 40)).toISOString();
  w.issues[41].comments = [question];
  w.agent('er-pr50m2', { record: false, state: 'blocked' });
  w.agents[w.accts[0].dir][0].startedAt = T(10, 40);
  assert.deepEqual(w.tick(T(10, 42)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question), 'er-pr50m2']);
  assert.deepEqual(adoptions(w), ['er-pr50m2']);
  assert.equal(pendingQuestions(w).length, 1);
  assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
});

for (const [attempt, name] of [[2, 'er-pr50m'], [3, 'er-pr50m2']]) {
  test(`#308 AC-2 adopt ${name} below attempt ${attempt} after a manual launch error`, () => {
    const session = 'er-pr50m' + attempt;
    const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session })] });
    w.issues[41] = { pr: { number: 50, approved: true } };
    // B launch stopped the limited worker from takeover before trying the first free name.
    w.agent(session, { stage: 'merge', issue: 41, pr: 50, state: 'stopped', attempt });
    w.records[0].limited = true;
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
    if (attempt === 3) queueJudgment(w.dir, { type: 'stall', stage: 'merge', task: 41, session: 'er-pr50m', account: 'A1' }, T(10));
    writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41, at: mergeStart }));
    writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ failedMerges: [{ ...rememberedMerge, name }] }));
    w.agent(name, { record: false, state: 'working' });
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.deepEqual(w.sessions().map(r => [r.name, r.attempt]), [[session, attempt], [name, attempt]]);
    assert.equal(w.ledger().rows[0].session, name);
    w.set(name, 'done');
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(w.pending().filter(e => e.type === 'merge-stopped').map(e => e.task), [41]);
  });
}

test('#308 AC-4 case 1 only judgments remember an unreadable then stalled worker', () => {
  const w = recordedMerge({ single: true });
  closeThrough52(w);
  w.unreadable.add(w.accts[0].dir);
  const unknown = ['session-unknown', 41, 'er-pr50m', 'A1'];
  const snapshots = [];
  for (const now of [T(10, 40), T(10, 45), T(14, 34), T(14, 35), T(19)]) {
    if (now === T(14, 34)) w.unreadable.clear();
    assert.deepEqual(w.tick(now).launched, []);
    assert.deepEqual(mergeWaits(w), now < T(14, 35) ? [unknown] : [unknown, ['stall', 41, 'er-pr50m', 'A1']]);
    assert.equal(lockIn(w, REPO)?.issue, 41);
    snapshots.push(w.loop());
  }
  for (const state of snapshots) {
    assert.ok(!Object.hasOwn(state, 'reportedUnknown'));
    assert.ok(!Object.hasOwn(state, 'reportedMergeWorkers'));
  }
});

test('#308 AC-4 a remembered launch can be reported again if its judgment is removed', () => {
  const w = failedMerge();
  w.tick(T(10, 40));
  const expected = [['session-unknown', 41, 'er-pr50m', 'A1']];
  assert.deepEqual(mergeWaits(w), expected);
  const pending = join(w.dir, 'pending');
  const [report] = readdirSync(pending);
  rmSync(join(pending, report));
  w.tick(T(10, 45));
  assert.deepEqual(mergeWaits(w), expected);
});

test('#308 AC-4 an earlier unreadable launch does not hide a later worker with the same name', () => {
  const w = failedMerge();
  w.tick(T(10, 40));
  const unknown = ['session-unknown', 41, 'er-pr50m', 'A1'];
  assert.deepEqual(mergeWaits(w), [unknown]);
  w.unreadable.clear();
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m']);
  closeThrough52(w);
  w.unreadable.add(w.accts[0].dir);
  for (const now of [T(10, 50), T(10, 55)]) {
    w.tick(now);
    assert.deepEqual(mergeWaits(w), [unknown, unknown]);
  }
});

for (const [other, report] of [
  ['another worker', { session: 'er-pr51m' }],
  ['the same name on another account', { account: 'A2' }],
  ['the same worker while it was readable', { type: 'stall' }],
]) {
  test(`#308 AC-4 a report of ${other} does not hide an unreadable worker`, () => {
    const w = recordedMerge({ single: true });
    closeThrough52(w);
    w.unreadable.add(w.accts[0].dir);
    queueJudgment(w.dir, { type: 'session-unknown', task: 41, stage: 'merge', session: 'er-pr50m', account: 'A1', ...report }, T(10, 38));
    const before = mergeWaits(w);
    for (const now of [T(10, 40), T(10, 45)]) {
      w.tick(now);
      assert.deepEqual(mergeWaits(w), [...before, ['session-unknown', 41, 'er-pr50m', 'A1']]);
    }
  });
}

test('#308 AC-5 case 1 a status-only hold leaves the worker with an open question unwatched', () => {
  const question = question41();
  const w = world({ rows: [row(1, 41, { status: 'owner', pr: 50, session: 'er-pr50m', next: questionDecision(question) })] });
  w.issues[41] = { pr: { number: 50, approved: true }, comments: [question] };
  w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50, state: 'blocked' });
  w.edit(l => { l.rows[0].status = 'hold'; });
  w.tick(T(10, 40));
  assert.equal(w.ledger().rows[0].next, questionDecision(question));
  assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
});

for (const [n, worker] of [[2, 'an unmatched listing'], [3, 'a record without an account'], [4, 'a worker whose own PR merged']]) {
  test(`#308 AC-5 case ${n} a finished row skips ${worker}`, () => {
    const w = recordedMerge({ single: true });
    closeThrough52(w);
    w.tick(T(10, 40));
    assert.equal(w.status()[41], 'merged');
    if (n === 2) {
      w.agent('er-pr70m', { state: 'blocked', record: false });
      workerPr(w, 70, false);
    } else if (n === 3) {
      const unassigned = { ...w.records[0], name: 'er-pr50m2', attempt: 2, account: null, id: null, sessionId: null, state: 'unknown' };
      writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify([...w.sessions(), unassigned]));
    } else {
      w.agent('er-pr53m', { stage: 'merge', issue: 41, pr: 53, state: 'working' });
      workerPr(w, 53, true);
    }
    w.tick(T(14, 35));
    assert.deepEqual(mergeWaits(w), [['stall', 41, 'er-pr50m', 'A1']]);
  });
}

test('#308 AC-5 case 5 a same-name worker on A2 does not match the remembered launch on A1', () => {
  const w = failedMerge();
  w.issues[41].pr = { number: 52, approved: true, checks: 'PENDING' };
  workerPr(w, 50, false);
  w.agent('er-pr50m', { alias: 'A2', state: 'blocked', record: false });
  w.tick(T(10, 40));
  assert.equal(w.ledger().rows[0].pr, 52);
  assert.deepEqual(mergeWaits(w), [['session-unknown', 41, 'er-pr50m', 'A1']]);
});

test('#308 AC-5 case 6 a retry under its own lock waits for an unmatched worker', () => {
  const w = stoppedMerge();
  w.agent('er-pr70m', { record: false, state: 'blocked' });
  workerPr(w, 70, false);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr70m', 'A1']]);
});

test('#306 AC-3 a merge skips a name reported before an interrupted loop.json save', () => {
  const w = unrecordedMerge('blocked', 'er-pr50m');
  w.onRead = n => { if (n === 2) throw new Error('interrupted before ledger write'); };
  assert.throws(() => pausedTick(w, T(10, 40)), /interrupted before ledger write/);
  assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
  assert.ok(!existsSync(join(w.dir, 'loop.json')) || !w.loop().reportedMergeWorkers);
  w.agents[w.accts[0].dir].length = 0;
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m2']);
});

test('#306 AC-4 a new merge skips a reported name and gets its own input judgment', () => {
  const w = unrecordedMerge('blocked', 'er-pr50m');
  pausedTick(w, T(10, 40));
  const first = ['session-blocked', 41, 'er-pr50m', 'A1'];
  assert.deepEqual(mergeWaits(w), [first]);
  w.agents[w.accts[0].dir].length = 0;
  w.agent('er-pr50m2', { state: 'working', record: false });
  w.tick(T(10, 42));
  assert.deepEqual(adoptions(w), []);
  w.agents[w.accts[0].dir].length = 0;
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m2']);
  assert.equal(w.sessions()[0].attempt, 1);
  w.edit(l => { l.rows[0].status = 'hold'; });
  w.set('er-pr50m2', 'blocked');
  for (const now of [T(10, 50), T(19)]) {
    w.tick(now);
    assert.deepEqual(mergeWaits(w), [first, blockedRetry]);
  }
});

test('#306 AC-4 a held row that discovers its implementer’s merged PR ignores an unrelated merge worker', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold', session: 'er-i41a' })] });
  w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50, state: 'working' });
  w.agent('er-i41a', { stage: 'implement', issue: 41 });
  w.issues[41] = { closed: 'COMPLETED', pr: { number: 52, merged: true }, mention: { number: 50 } };
  w.agent('er-pr70m', { state: 'blocked', record: false });
  w.tick(T(10, 50));
  const { status, pr } = w.ledger().rows[0];
  assert.deepEqual([status, pr, lockIn(w, REPO)?.issue], ['merged', 52, 41]);
  assert.deepEqual(mergeWaits(w), []);
});

test('#306 AC-4 a hold after an input judgment leaves the recorded worker unwatched', () => {
  const w = recordedMerge();
  w.set('er-pr50m', 'blocked');
  w.tick(T(10, 40));
  assert.deepEqual(w.pending().map(e => e.detail), ['#41: er-pr50m needs input']);
  w.edit(l => { l.rows[0].status = 'hold'; });
  for (const now of [T(10, 45), T(19)]) {
    w.tick(now);
    assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
  }
});

test('#306 AC-4 a held row that shows the worker’s question does not watch it', () => {
  const w = recordedMerge();
  w.issues[41].comments = [question41()];
  w.edit(l => { l.rows[0].held = true; });
  for (const now of [T(10, 40), T(14, 34), T(14, 35), T(23)]) {
    w.tick(now);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-pr50m']);
    assert.deepEqual(mergeWaits(w), now < T(14, 35) ? [] : [['stall', 41, 'er-pr50m', 'A1']]);
  }
});

for (const [name, state, status, next] of [['progressing', 'working', 'reviewing', ''],
  ['stalled', 'working', 'blocked', 'stalled: no GitHub progress for 4 h (er-pr50)'], ['blocked', 'blocked', 'blocked', 'er-pr50 needs input'],
  ['asking', 'blocked', 'owner']]) {
  test(`#306 AC-4 a recorded worker beside a review (${name})`, () => {
    const w = laterWorker('er-pr50', { stage: 'review', state }, { status: 'reviewing' });
    w.issues[41].pr.approved = false;
    if (name === 'progressing') w.issues[41].comments = [ask('Round 1 published.', new Date(T(14)).toISOString())];
    if (name === 'asking') w.issues[41].comments = [question41()];
    for (const now of [T(10, 40), T(14, 39), T(14, 40)]) {
      w.tick(now);
      assert.deepEqual(mergeWaits(w), now < T(14, 40) ? [] : [['stall', 41, 'er-pr50m', 'A1']]);
    }
    assert.deepEqual(rowOf(w, 41), [status, next ?? questionDecision(question41()), 'er-pr50']);
  });
}

test('#306 AC-4 a row waiting for the owner’s authorization does not watch its recorded worker', () => {
  const w = recordedMerge();
  w.set('er-pr50m', 'blocked');
  w.issues[41].pr.approved = false;
  w.issues[41].comments = [ask('<!-- dev-batch:owner issue=41 -->\nWhich format?', '2026-11-19T09:00:00Z')];
  w.edit(l => { l.authorization = null; });
  for (const now of [T(10, 40), T(19)]) {
    w.tick(now);
    assert.deepEqual(rowOf(w, 41).slice(0, 2), ['owner', 'waiting for the owner\'s authorization']);
    assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
  }
});

test('#306 AC-4 a recorded worker whose own PR has merged is not reported under the lock of the next PR', () => {
  const w = laterWorker('er-pr52m', { pr: 52 }, { pr: 52 });
  w.set('er-pr50m', 'blocked');
  workerPr(w, 50, true);
  w.issues[41].pr = { number: 52, approved: true };
  w.tick(T(10, 40));
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr52m']);
  assert.deepEqual(w.pending(), []);
});

test('#306 AC-4 an unreadable account on a held row keeps the lock without a report', () => {
  const w = recordedMerge();
  w.edit(l => { l.rows[0].status = 'hold'; });
  w.unreadable.add(w.accts[0].dir);
  for (const now of [T(10, 40), T(19)]) {
    w.tick(now);
    assert.equal(lockIn(w, REPO)?.issue, 41);
    assert.deepEqual(w.pending(), []);
  }
});

test('#306 AC-2 the lock still names a remembered merge after the task switches PRs', () => {
  const w = failedMerge();
  w.unreadable.clear();
  workerPr(w, 50, false);
  w.issues[41].pr = { number: 52, approved: true };
  w.agent('er-pr50m', { state: 'blocked', record: false });
  for (const now of [T(10, 40), T(19)]) {
    assert.deepEqual(w.tick(now).launched, []);
    assert.equal(lockIn(w, REPO)?.issue, 41);
    assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
  }
});

test('#306 AC-4 a deferred review leaves the old merge in Session but does not watch it', () => {
  const w = recordedMerge();
  w.set('er-pr50m', 'blocked');
  w.issues[41].pr.approved = false;
  for (const now of [T(10, 40), T(19)]) {
    pausedTick(w, now);
    assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m']);
    assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
  }
});

test('#306 AC-5 case 1 adopted on this tick', () => {
  const w = unrecordedMerge('blocked', 'er-pr50m');
  w.tick(T(10, 40));
  assert.deepEqual(adoptions(w), ['er-pr50m']);
  assert.deepEqual(w.pending(), []);
  for (const now of [T(10, 45), T(19)]) {
    w.tick(now);
    assert.deepEqual(w.pending().map(e => [e.type, e.detail]), [['session-blocked', '#41: er-pr50m needs input']]);
  }
});

test('#306 AC-5 the stage keeps its input judgment after a report while paused', () => {
  const w = unrecordedMerge('blocked', 'er-pr50m');
  pausedTick(w, T(10, 40));
  assert.deepEqual(mergeWaits(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
  w.tick(T(10, 45));
  assert.deepEqual(adoptions(w), ['er-pr50m']);
  for (const now of [T(10, 50), T(19)]) {
    w.tick(now);
    assert.deepEqual(w.pending().map(e => e.type), ['session-blocked', 'session-blocked']);
    assert.equal(w.pending()[1].detail, '#41: er-pr50m needs input');
  }
});

test('#306 AC-5 the row shows the merge worker’s owner question even if its stop fails', () => {
  const w = recordedMerge();
  w.set('er-pr50m', 'blocked');
  w.issues[41].comments = [question41()];
  w.stopFails = true;
  for (const now of [T(10, 40), T(19)]) {
    w.tick(now);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-pr50m']);
    assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  }
});

for (const name of ['er-pr50m', 'er-pr50m2']) {
  test(`#306 AC-5 recent progress keeps the watched ${name} quiet past four hours on the lock`, () => {
    const w = name === 'er-pr50m' ? recordedMerge() : laterWorker(name, { attempt: 2 });
    if (name === 'er-pr50m2') w.set('er-pr50m', 'done');
    w.tick(T(10, 40));
    w.issues[41].comments = [ask('Still working.', new Date(T(14)).toISOString())];
    w.tick(T(14, 40));
    assert.deepEqual(rowOf(w, 41), ['merging', '', name]);
    assert.deepEqual(w.pending(), []);
    w.tick(T(18));
    assert.deepEqual(w.pending().map(e => e.detail), [`#41: stalled: no GitHub progress for 4 h (${name})`]);
  });
}

for (const paused of [false, true]) {
  for (const [state, type, detail] of [['blocked', 'session-blocked', '#41: er-pr50m needs input'],
    ['working', 'stall', '#41: stalled: no GitHub progress for 4 h (er-pr50m)']]) {
    test(`#306 AC-5 case 2 watched worker (${state}, paused=${paused})`, () => {
      const w = recordedMerge();
      w.set('er-pr50m', state);
      for (const now of [T(10, 40), T(14, 40), T(23)]) {
        if (paused) pausedTick(w, now);
        else w.tick(now);
        assert.deepEqual(w.pending().map(e => [e.type, e.detail]), state === 'working' && now < T(14, 40) ? [] : [[type, detail]]);
      }
    });
  }
}

for (const [name, state, cwd] of [['er-pr50m2', 'done'], ['er-pr50m2', 'blocked', '/other'], ['er-pr50', 'blocked']]) {
  test(`#306 AC-5 case 3 ignore ${name} ${state}${cwd ? ' elsewhere' : ''}`, () => {
    const w = unrecordedMerge(state, name, cwd);
    assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m']);
    assert.deepEqual(w.pending(), []);
  });
}

// A merged mention counts for an open issue only after its implementation started.
function mergedMention(w, issue, number, repo = REPO) {
  const library = repo === LIB;
  w.issues[library ? lib(issue) : issue] = { mention: { number, merged: true } };
  w.records.unshift({ name: `${library ? 'el' : 'er'}-i${issue}a`, stage: 'implement', issue, ...(library && { repo }),
    account: 'A1', state: 'stopped', startedAt: new Date(T(10)).toISOString(), endedAt: new Date(T(10, 10)).toISOString() });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
}

function otherPrMerged(held = false, repo = REPO) {
  const w = recordedMerge({ library: repo === LIB });
  if (held) {
    closeThrough52(w);
    w.edit(l => { l.rows[0].status = 'hold'; });
  } else {
    workerPr(w, 50, false, repo);
    mergedMention(w, 41, 52, repo);
  }
  return w;
}

for (const held of [false, true]) {
  for (const end of ['worker done', 'PR 50 merged']) {
    test(`#304 AC-3 cases 1 and 2 ${held ? 'held' : 'open'} issue keeps the lock until ${end}`, () => {
      const w = otherPrMerged(held);
      const before = lockIn(w, REPO);
      assert.deepEqual(w.tick(T(10, 40)).launched, []);
      assert.deepEqual(lockIn(w, REPO), before);
      if (held) assert.equal(w.status()[41], 'hold');
      else assert.equal(rowOf(w, 41)[1], 'merged; waiting for the issue to close');
      if (end === 'worker done') w.set('er-pr50m', 'done');
      else workerPr(w, 50, true);
      assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
      assert.equal(lockIn(w, REPO)?.issue, 42);
    });
  }
}

test('#304 AC-3 case 3 a failed separate read of PR 50 keeps the open issue’s lock', () => {
  const w = otherPrMerged();
  w.tick(T(10, 40)); // The ledger now names PR 52.
  assert.equal(w.ledger().rows[0].pr, 52);
  w.prs[`${REPO}#50`] = null;
  w.queries.length = 0;
  const result = w.tick(T(10, 45));
  assert.ok(!result.githubDown);
  assert.deepEqual(result.launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.equal(w.queries.filter(q => q.includes('pr_50: pullRequest')).length, 1);
});

for (const type of ['session-unknown', 'session-blocked', 'stall']) {
  test(`#304 AC-3 case 4 report er-pr50m once on the open issue (${type})`, () => {
    const w = otherPrMerged();
    if (type === 'session-unknown') w.unreadable.add(w.accts[0].dir);
    if (type === 'session-blocked') {
      w.set('er-pr50m', 'blocked');
      w.stopFails = true;
    }
    if (type === 'stall') {
      w.tick(T(14, 34));
      assert.deepEqual(mergeReports(w), []);
    }
    for (const now of [type === 'stall' ? T(14, 35) : T(10, 40), T(15), T(19)]) {
      const result = w.tick(now);
      assert.deepEqual(mergeReports(w), [[type, 41, 'er-pr50m', 'A1']]);
      assert.deepEqual(result.launched, []);
      assert.equal(lockIn(w, REPO)?.issue, 41);
    }
  });
}

test('#304 AC-3 case 4 a stray worker does not hold the lock of the open issue', () => {
  const w = otherPrMerged();
  w.agent('er-pr70m', { state: 'blocked', record: false });
  workerPr(w, 70, false);
  w.tick(T(10, 40));
  assert.deepEqual(w.pending(), []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
});

for (const held of [false, true]) {
  test(`#304 AC-3 a remembered merge of ${held ? 'a held row' : 'an open issue'} keeps the lock after PR 52 merges`, () => {
    const w = otherPrMerged(held);
    // The launch of er-pr50m reported an error, so the batch only remembers it.
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records.filter(r => r.name !== 'er-pr50m')));
    writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ failedMerges: [rememberedMerge] }));
    w.set('er-pr50m', 'blocked');
    for (const now of [T(10, 40), T(10, 45)]) {
      assert.deepEqual(w.tick(now).launched, []);
      assert.equal(lockIn(w, REPO)?.issue, 41);
      assert.deepEqual(mergeReports(w), [['session-blocked', 41, 'er-pr50m', 'A1']]);
    }
    assert.deepEqual(secondBatch(w).tick(T(10, 46)).launched, []);
    w.set('er-pr50m', 'done');
    assert.deepEqual(w.tick(T(10, 50)).launched, ['er-pr51m']);
    assert.equal(lockIn(w, REPO)?.issue, 42);
  });
}

test('#304 AC-3 a listed library merge is forgotten when its own PR merges after PR 52', () => {
  const w = otherPrMerged(false, LIB);
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records.filter(r => r.name !== 'el-pr50m')));
  writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ failedMerges: [{ ...rememberedMerge, repo: LIB, name: 'el-pr50m' }] }));
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m']);
  w.prs[`${LIB}#50`] = null;
  const unreadable = w.tick(T(10, 45));
  assert.ok(!unreadable.githubDown);
  assert.deepEqual(unreadable.launched, []);
  assert.equal(w.loop().failedMerges[0].name, 'el-pr50m');
  assert.equal(lockIn(w, LIB)?.issue, 41);
  workerPr(w, 50, true, LIB);
  w.queries.length = 0;
  assert.deepEqual(w.tick(T(10, 50)).launched, ['el-pr51m']);
  assert.deepEqual(w.loop().failedMerges, []);
  assert.equal(w.queries.filter(q => q.includes('pr_50: pullRequest') && !q.includes('repo_0: repository')).length, 1);
  assert.equal(lockIn(w, LIB)?.issue, 42);
});

test('#304 AC-3 a deleted row’s remembered worker cannot reclaim a free lock after its PR merges', () => {
  const w = finishedMergeWorker('remembered', 'working');
  rmSync(w.lock);
  workerPr(w, 50, true);
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
  assert.deepEqual(w.loop().failedMerges, []);
  assert.equal(lockIn(w, REPO)?.issue, 42);
});

test('#304 AC-3 case 5 a library merge keeps its lock while the source starts its own merge', () => {
  const w = otherPrMerged(false, LIB);
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m']);
  assert.equal(at2(w)['el#41'][1], 'merged; waiting for the issue to close');
  assert.equal(lockIn(w, LIB)?.issue, 41);
  assert.equal(lockIn(w, REPO)?.issue, 41);
});

for (const state of ['blocked', 'idle']) {
  test(`#304 AC-3 case 6 stop the ${state} merge when PR 52 merges`, () => {
    const w = otherPrMerged();
    if (state === 'blocked') w.set('er-pr50m', 'blocked');
    else w.agents[w.accts[0].dir][0].status = 'idle';
    const first = w.tick(T(10, 40));
    assert.deepEqual(first.stopped, ['er-pr50m']);
    assert.deepEqual([...first.launched, ...w.tick(T(10, 45)).launched], ['er-pr51m']);
  });
}

function competingRetry() {
  const w = stoppedMerge({});
  w.agent('er-pr51m', { stage: 'merge', issue: 42, pr: 51, state: 'working', status: 'busy' });
  return w;
}

test('#304 AC-3 a retry waits for row 42’s recorded merge after another PR of that row merges', () => {
  const w = competingRetry();
  workerPr(w, 51, false);
  mergedMention(w, 42, 52);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 42);
});

test('#304 AC-4 an unseen merge keeps its lock beside a recorded merge', () => {
  const w = unseenMergeHolder();
  w.agent('er-pr51m', { stage: 'merge', issue: 42, pr: 51, state: 'working', status: 'busy' });
  const before = lockIn(w, REPO);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(lockIn(w, REPO), before);
});

test('#304 AC-4 a listed merge keeps its lock beside a recorded merge while paused', () => {
  const w = competingRetry();
  w.agent('er-pr50m2', { state: 'working', record: false });
  const before = lockIn(w, REPO);
  assert.deepEqual(pausedTick(w, T(10, 40)).launched, []);
  assert.deepEqual(lockIn(w, REPO), before);
});

test('#304 AC-4 a moved library lock keeps the source as home', () => {
  const w = stoppedMerge({ library: true });
  w.agent('el-pr51m', { repo: LIB, stage: 'merge', issue: 42, pr: 51, state: 'working', status: 'busy' });
  assert.deepEqual(pausedTick(w, T(10, 40)).launched, []);
  const lock = lockIn(w, LIB);
  assert.equal(lock?.issue, 42);
  assert.equal(lock.home, REPO);
  assert.equal(lock.at, new Date(T(10, 40)).toISOString());
});

for (const scenario of ['working', 'paused', 'unreadable']) {
  test(`#304 AC-4 case 1 the lock moves from the retry to row 42 (${scenario})`, () => {
    const w = competingRetry();
    if (scenario === 'unreadable') w.unreadable.add(w.accts[0].dir);
    const result = scenario === 'paused' ? pausedTick(w, T(10, 40)) : w.tick(T(10, 40));
    assert.deepEqual(result.launched, []);
    assert.equal(lockIn(w, REPO)?.issue, 42);
  });
}

test('#304 AC-4 case 2 a second batch without A1 waits on row 42 after the first loop stops', () => {
  const w = competingRetry();
  w.tick(T(10, 40));
  const other = secondBatch(w);
  writeFileSync(join(other.dir, 'settings.json'), JSON.stringify({ ...other.ctx().settings, accounts: [w.accts[1]] }));
  assert.deepEqual(other.tick(T(10, 45)).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 42);
});

test('#304 AC-4 case 3 row 41 retries once PR 51 merges', () => {
  const w = competingRetry();
  w.tick(T(10, 40));
  w.issues[42] = { closed: 'COMPLETED', pr: { number: 51, merged: true } };
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m2']);
  assert.equal(lockIn(w, REPO)?.issue, 41);
});

function questionAfterMerge(w, repo = REPO, number = 50) {
  mergedMention(w, 41, number, repo);
  const issue = w.issues[repo === LIB ? lib(41) : 41];
  issue.mention.approved = true;
  issue.comments = [question41()];
  w.editedAt = new Date(T(10, 25)).toISOString();
  w.unreadable.add(w.accts[1].dir);
}

test('#304 AC-6 a question after PR 50 merged leaves row 42 free to merge with A2 unreadable', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], accounts: ['A1', 'A2'] });
  questionAfterMerge(w);
  w.issues[42] = { pr: { number: 51, approved: true } };
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
  assert.equal(rowOf(w, 41)[1], 'merged; waiting for the issue to close');
  assert.equal(lockIn(w, REPO)?.issue, 42);
});

test('#304 AC-6 a held row keeps its question for open PR 50 after PR 52 merges', () => {
  const w = world({ rows: [row(1, 41, { status: 'hold', pr: 50 }), row(2, 42)], accounts: ['A1', 'A2'] });
  questionAfterMerge(w, REPO, 52);
  workerPr(w, 50, false);
  w.issues[41].comments.push(ask('Still working.', new Date(T(10, 38)).toISOString()));
  w.issues[42] = { pr: { number: 51, approved: true } };
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
  assert.equal(rowOf(w, 41)[1], questionDecision(question41()));
  assert.equal(w.ledger().rows[0].held, true);
});

test('#304 AC-6 a finished library row cannot hand its lock to an unseen merge of a merged PR', () => {
  const w = v2world([row2(1, LIB, 41), row2(2, LIB, 42), row2(3, REPO, 41)], { accounts: ['A1', 'A2'] });
  questionAfterMerge(w, LIB);
  w.issues[lib(42)] = { closed: 'COMPLETED', pr: { number: 51, merged: true } };
  w.issues[41] = { pr: { number: 50, approved: true } };
  mkdirSync(dirname(lockOf(w, LIB)), { recursive: true });
  writeFileSync(lockOf(w, LIB), JSON.stringify({ key: 'i40', home: REPO, issue: 42, at: mergeStart }));
  assert.deepEqual(pausedTick(w, T(10, 40)).launched, []);
  assert.equal(at2(w)['el#42'][0], 'merged');
  assert.equal(lockIn(w, LIB), null);
});

test('#304 AC-6 a recorded worker for merged PR 50 releases the lock while PR 52 is open', () => {
  const w = recordedMerge();
  workerPr(w, 50, true);
  w.issues[41] = { pr: { number: 52, approved: true } };
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
  assert.equal(lockIn(w, REPO)?.issue, 42);
});

test('#304 AC-6 case 1 a merged PR 51 leaves the released lock to row 43', () => {
  const w = world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' }), row(2, 42), row(3, 43)] });
  w.issues[41] = { closed: 'COMPLETED', pr: { number: 50, merged: true } };
  w.issues[43] = { pr: { number: 52, approved: true } };
  mergedMention(w, 42, 51);
  w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50, state: 'working', status: 'busy' });
  w.agent('er-pr51m', { stage: 'merge', issue: 42, pr: 51, state: 'working', status: 'busy' });
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41, at: mergeStart }));
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr52m']);
  assert.equal(lockIn(w, REPO)?.issue, 43);
  assert.equal(rowOf(w, 42)[1], 'merged; waiting for the issue to close');
});

test('#304 AC-6 case 2 a merged PR 51 leaves no lock in a paused batch', () => {
  const w = competingRetry();
  mergedMention(w, 42, 51);
  assert.deepEqual(pausedTick(w, T(10, 40)).launched, []);
  assert.equal(lockIn(w, REPO), null);
  assert.equal(rowOf(w, 42)[1], 'merged; waiting for the issue to close');
});

for (const resume of [false, true]) {
  test(`#302 AC-3 case ${resume ? 3 : 1} paused after a limit, ${resume ? 'resume and reclaim' : 'let another batch merge'}`, () => {
    const w = stoppedMerge();
    assert.deepEqual(pausedTick(w, T(10, 40)).launched, []);
    assert.equal(lockIn(w, REPO), null);
    if (!resume) return assert.deepEqual(secondBatch(w).tick(T(10, 41)).launched, ['er-pr60m']);
    assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m2']);
    assert.equal(lockIn(w, REPO)?.issue, 41);
  });
}

test('#302 AC-3 case 2 no free account after a limit releases the lock', () => {
  const w = stoppedMerge();
  for (const index of [0, 1]) w.usage(index, 100, 100, T(12));
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(w.loop().atCap, true);
  assert.equal(lockIn(w, REPO), null);
});

test('#302 AC-3 case 4 a retry that cannot start releases the existing lock', () => {
  const w = stoppedMerge();
  const cli = w.claude;
  w.claude = (cmd, args, opts) => args[0] === '--bg' ? { code: null, error: { code: 'ENOENT' } } : cli(cmd, args, opts);
  assert.deepEqual(w.tick(T(10, 40)).events.filter(e => e.type === 'launch-failed').map(e => e.session), ['er-pr50m2']);
  assert.deepEqual(w.loop().failedMerges, []);
  assert.equal(lockIn(w, REPO), null);
});

for (const state of ['working', 'blocked', 'limited', 'unknown']) {
  test(`#302 AC-3 case 5 a paused batch keeps the lock while the merge is ${state}`, () => {
    const w = recordedMerge();
    if (state === 'blocked' || state === 'limited') w.set('er-pr50m', 'blocked');
    if (state === 'limited') w.logs[w.records[0].id] = "You've hit your session limit · resets 4pm (UTC)\n";
    if (state === 'unknown') w.unreadable.add(w.accts[0].dir);
    const before = lockIn(w, REPO);
    assert.deepEqual(pausedTick(w, T(10, 40)).launched, []);
    assert.equal(w.sessions()[0].state, state);
    assert.deepEqual(lockIn(w, REPO), before);
  });
}

for (const [stage, name, issue] of [['merge', 'er-pr51m', 42], ['review', 'er-pr51', undefined]]) {
  test(`#302 AC-3 case 6 a recorded ${stage} of row 42 ${issue ? 'keeps' : 'does not keep'} the lock of a paused batch`, () => {
    const w = stoppedMerge({});
    w.agent(name, { stage, issue: 42, pr: 51, state: 'working', status: 'busy' });
    pausedTick(w, T(10, 40));
    assert.equal(lockIn(w, REPO)?.issue, issue);
  });
}

test('#302 AC-3 case 6 a library merge does not keep the lock of the source repository', () => {
  const w = recordedMerge({ library: true });
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41, at: mergeStart }));
  pausedTick(w, T(10, 40));
  assert.equal(lockIn(w, REPO), null);
  assert.equal(lockIn(w, LIB)?.issue, 41);
});

for (const finish of ['is deleted', 'closes through PR 52']) {
  test(`#302 AC-3 a resumed merge keeps the batch lock when the stopped worker’s row ${finish}`, () => {
    const w = world({ rows: [row(1, 41), row(2, 42)] });
    w.issues[41] = { pr: { number: 50, approved: true, checks: 'PENDING' } };
    w.issues[42] = { pr: { number: 51, approved: true } };
    assert.deepEqual(w.tick(T(10, 30)).launched, ['er-pr51m']);
    w.set('er-pr51m', 'done');
    w.issues[41].pr.checks = 'SUCCESS';
    assert.deepEqual(w.tick(T(10, 35)).launched, ['er-pr50m']);
    assert.equal(lockIn(w, REPO)?.issue, 41);
    w.set('er-pr51m', 'working');
    if (finish === 'is deleted') w.edit(l => { l.rows.shift(); });
    else closeThrough52(w);
    w.set('er-pr50m', 'blocked');
    assert.deepEqual(w.tick(T(10, 40)).stopped, ['er-pr50m']);
    assert.equal(w.status()[41], finish === 'is deleted' ? 'removed' : 'merged');
    const lock = lockIn(w, REPO);
    assert.equal(lock?.key, 'i40');
    const other = secondBatch(w);
    assert.deepEqual(other.tick(T(10, 41)).launched, []);
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.equal(lockIn(w, REPO)?.issue, 42);
    assert.deepEqual(lockIn(w, REPO), lock);
    w.set('er-pr51m', 'done');
    assert.deepEqual(other.tick(T(10, 46)).launched, ['er-pr60m']);
  });
}

for (const library of [false, true]) {
  test(`#302 AC-3 stopping a deleted library row’s worker ${library ? 'keeps the lock for a library merge' : 'releases the lock despite a source merge'}`, () => {
    const w = recordedMerge({ library: true, extraSourceRows: [row2(4, REPO, 42)] });
    w.issues[42] = { pr: { number: 51, approved: true } };
    w.agent(library ? 'el-pr51m' : 'er-pr51m', { repo: library ? LIB : REPO, issue: 42, pr: 51, stage: 'merge', state: 'working', status: 'busy' });
    w.edit(l => { l.rows.shift(); });
    w.set('el-pr50m', 'blocked');
    assert.deepEqual(pausedTick(w, T(10, 40)).stopped, ['el-pr50m']);
    assert.equal(at2(w)['el#41'][0], 'removed');
    if (library) assert.equal(lockIn(w, LIB)?.key, 'i40');
    else assert.equal(lockIn(w, LIB), null);
  });
}

for (const kind of ['recorded', 'remembered']) {
  test(`#302 AC-3 stopping a deleted row’s worker hands the lock to another finished row’s ${kind} merge`, () => {
    const w = recordedMerge();
    const merge = { ...rememberedMerge, issue: 42, pr: 51, name: 'er-pr51m' };
    if (kind === 'remembered') writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ failedMerges: [merge] }));
    w.agent(merge.name, { ...merge, stage: 'merge', state: 'working', status: 'busy', record: kind === 'recorded' });
    w.edit(l => { l.rows.length = 0; });
    w.set('er-pr50m', 'blocked');
    const result = w.tick(T(10, 40));
    assert.deepEqual(result.stopped, ['er-pr50m']);
    assert.equal(result.complete, kind === 'remembered');
    assert.equal(lockIn(w, REPO)?.issue, 42);
    const other = secondBatch(w);
    assert.deepEqual(other.tick(T(10, 41)).launched, []);
    w.set('er-pr51m', 'done');
    assert.deepEqual(other.tick(T(10, 42)).launched, ['er-pr60m']);
  });
}

test('#302 AC-3 stopping a finished library merge releases only its lock in the same tick', () => {
  const w = recordedMerge({ library: true });
  w.agent('er-pr50m', { alias: 'A2', stage: 'merge', issue: 41, pr: 50, state: 'working' });
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41, at: mergeStart }));
  w.unreadable.add(w.accts[1].dir);
  for (const repo of [REPO, LIB]) closeThrough52(w, repo);
  w.tick(T(10, 40));
  assert.deepEqual([REPO, LIB].map(repo => lockIn(w, repo)?.issue), [41, 41]);
  w.set('el-pr50m', 'blocked');
  assert.deepEqual(w.tick(T(10, 45)).stopped, ['el-pr50m']);
  assert.equal(lockIn(w, LIB), null);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.deepEqual(w.tick(T(10, 50)).launched, ['el-pr51m']);
});

function pausedLibraryRetry() {
  const w = recordedMerge({ library: true });
  w.agent('el-pr51m', { stage: 'merge', repo: LIB, issue: 42, pr: 51, state: 'stopped' });
  Object.assign(w.records[1], { limited: true, endedAt: mergeStart });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  writeFileSync(lockOf(w, LIB), JSON.stringify({ ...lockIn(w, LIB), issue: 42 }));
  return w;
}

test('#302 AC-3 a paused batch releases the library lock for an issue absent from the source', () => {
  const w = pausedLibraryRetry();
  pausedTick(w, T(10, 40));
  assert.equal(lockIn(w, LIB)?.issue, 41);
  w.set('el-pr50m', 'done');
  pausedTick(w, T(10, 45));
  assert.equal(lockIn(w, LIB), null);
});

test('#302 AC-3 a deleted library row takes over a paused retry’s lock until its merge ends', () => {
  const w = pausedLibraryRetry();
  w.edit(l => { l.rows.shift(); });
  assert.deepEqual(pausedTick(w, T(10, 40)).launched, []);
  assert.equal(at2(w)['el#41'][0], 'removed');
  assert.equal(lockIn(w, LIB)?.issue, 41);
  assert.equal(lockIn(w, REPO), null);
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m']);
  assert.equal(lockIn(w, LIB)?.issue, 41);
  w.set('el-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 50)).launched, ['el-pr51m2']);
  assert.equal(lockIn(w, LIB)?.issue, 42);
});

test('#302 AC-3 a deleted row regains a free lock only once an account lists its recorded worker', () => {
  const w = recordedMerge();
  w.edit(l => { l.rows.shift(); });
  Object.assign(w.records[0], { account: null, id: null, sessionId: null, state: 'unknown' });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.agents[w.accts[0].dir] = [];
  pausedTick(w, T(10, 40));
  assert.equal(lockIn(w, REPO), null);
  assert.deepEqual(mergeReports(w), []);
  w.agent('er-pr50m', { record: false, state: 'working', status: 'busy' });
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  w.issues[41].pr.merged = true;
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(10, 50)).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.deepEqual(mergeReports(w), [['session-unknown', 41, 'er-pr50m', 'A1']]);
  w.unreadable.clear();
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 55)).launched, ['er-pr51m']);
});

test('#302 AC-3 a tick leaves another batch’s lock for the same issue number alone', () => {
  const w = stoppedMerge();
  writeFileSync(join(secondBatch(w).dir, 'lease.json'), JSON.stringify({ host: 'elsewhere', pid: 1 }));
  const lock = { key: 'i99', issue: 41, at: mergeStart };
  writeFileSync(w.lock, JSON.stringify(lock));
  pausedTick(w, T(10, 40));
  assert.deepEqual(lockIn(w, REPO), lock);
});

for (const recovery of ['working', 'done']) {
  test(`#302 AC-4 cases 1–3 report a deleted row’s unreadable worker once, then see it ${recovery}`, () => {
    const w = recordedMerge();
    w.edit(l => { l.rows.shift(); });
    w.unreadable.add(w.accts[0].dir);
    const expected = [['session-unknown', 41, 'er-pr50m', 'A1']];
    for (const now of [T(10, 40), T(10, 45), T(19)]) {
      assert.deepEqual(w.tick(now).launched, []);
      assert.deepEqual(mergeReports(w), expected);
      assert.equal(lockIn(w, REPO)?.issue, 41);
      assert.deepEqual(rowOf(w, 42), waitingForLock);
    }
    w.unreadable.clear();
    w.set('er-pr50m', recovery);
    assert.deepEqual(w.tick(T(19, 5)).launched, recovery === 'done' ? ['er-pr51m'] : []);
    if (recovery === 'working') expected.push(['stall', 41, 'er-pr50m', 'A1']);
    assert.deepEqual(mergeReports(w), expected);
  });
}

test('#302 AC-4 case 4 report an unreadable recorded worker when PR 52 closes the issue', () => {
  const w = recordedMerge();
  closeThrough52(w);
  w.unreadable.add(w.accts[0].dir);
  for (const now of [T(10, 40), T(19)]) {
    const result = w.tick(now);
    assert.deepEqual(mergeReports(w), [['session-unknown', 41, 'er-pr50m', 'A1']]);
    assert.deepEqual(result.launched, []);
    assert.equal(w.status()[41], 'merged');
    assert.equal(lockIn(w, REPO)?.issue, 41);
  }
});

for (const [issue, pr, name] of [[42, 51, 'er-pr51m'], [41, 50, 'er-pr50m2']]) {
  test(`#302 AC-4 an earlier session-unknown does not hide another worker of ${issue === 41 ? 'the same' : 'a different'} task`, () => {
    const w = recordedMerge();
    w.agent(name, { alias: 'A2', issue, pr, stage: 'merge', state: 'working', status: 'busy' });
    w.edit(l => { l.rows.shift(); });
    w.unreadable.add(w.accts[0].dir);
    w.tick(T(10, 40));
    const reports = () => w.pending().filter(e => e.type === 'session-unknown').map(e => [e.task, e.session, e.account]);
    const first = [41, 'er-pr50m', 'A1'];
    assert.deepEqual(reports(), [first]);
    w.unreadable.clear();
    w.set('er-pr50m', 'stopped');
    if (issue === 42) w.edit(l => { l.rows.pop(); });
    w.unreadable.add(w.accts[1].dir);
    w.tick(T(10, 45));
    assert.deepEqual(reports(), [first, [issue, name, 'A2']]);
  });
}

test('#302 AC-4 a failed merge launch saves no mark for a judgment interrupted before queuing', () => {
  const w = recordedMerge({ library: true });
  w.edit(l => { l.rows.shift(); });
  w.unreadable.add(w.accts[0].dir);
  const log = join(w.dir, 'events.jsonl');
  w.launchFails = true;
  w.onLaunch = () => mkdirSync(log);
  assert.throws(() => w.tick(T(10, 40)), { code: 'EISDIR' });
  assert.deepEqual(w.loop().failedMerges.map(x => x.name), ['er-pr50m']);
  assert.ok(!w.loop().reportedUnknown?.includes('el-pr50m'));
  assert.deepEqual(w.pending(), []);
  rmSync(log, { recursive: true });
  delete w.onLaunch;
  w.launchFails = false;
  w.tick(T(10, 45));
  assert.deepEqual(w.pending().filter(e => e.type === 'session-unknown').map(e => [e.repo, e.task, e.session, e.account]),
    [[LIB, 41, 'el-pr50m', 'A1']]);
});

test('#302 AC-4 interruptions before and after queuing leave one session-unknown judgment', () => {
  const w = recordedMerge();
  w.edit(l => { l.rows.shift(); });
  w.unreadable.add(w.accts[0].dir);
  w.issues[42] = {};
  const log = join(w.dir, 'events.jsonl');
  w.onLaunch = () => mkdirSync(log);
  assert.throws(() => w.tick(T(10, 40)), { code: 'EISDIR' });
  rmSync(log, { recursive: true });
  delete w.onLaunch;
  assert.equal(w.launches().length, 1);
  assert.deepEqual(mergeReports(w), []);
  const interrupt = w.reads + 2;
  w.onRead = n => { if (n === interrupt) throw new Error('interrupted before ledger write'); };
  assert.throws(() => w.tick(T(10, 45)), /interrupted before ledger write/);
  const expected = [['session-unknown', 41, 'er-pr50m', 'A1']];
  assert.deepEqual(mergeReports(w), expected);
  for (const now of [T(10, 50), T(19)]) {
    w.tick(now);
    assert.deepEqual(mergeReports(w), expected);
  }
  assert.ok(!Object.hasOwn(w.loop(), 'reportedUnknown'));
});

test('#302 AC-4 case 6 no unreadable worker judgment for an active merge', () => {
  const w = recordedMerge();
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(mergeReports(w), []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
});

test('#300 AC-2 case 3 a launch that cannot start leaves neither a lock nor a remembered merge', () => {
  const w = world({ rows: [row(1, 41)] });
  w.issues[41] = { pr: { number: 50, approved: true } };
  const cli = w.claude;
  w.claude = (cmd, args, opts) => args[0] === '--bg' ? { code: null, error: { code: 'ENOENT' } } : cli(cmd, args, opts);
  assert.ok(w.tick(T(10)).events.some(e => e.type === 'launch-failed'));
  assert.equal(lockIn(w, REPO), null);
  assert.deepEqual(w.loop().failedMerges, []);
});

for (const [seconds, reason] of [[30, 'done'], [300, 'absent'], [120, 'absent'], [30, 'merged'], [30, 'account removed']]) {
  test(`#300 AC-2 case 4 and AC-4 cases 3–4 release the lock at ${seconds}s (${reason})`, () => {
    const w = failedMerge();
    w.unreadable.clear();
    w.issues[41].pr.checks = 'PENDING';
    if (reason === 'done') w.agent('er-pr50m', { state: 'done', record: false });
    if (reason === 'merged') w.issues[41].pr.merged = true;
    const ctx = w.ctx(T(10, 35) + seconds * 1000);
    if (reason === 'account removed') ctx.settings.accounts.shift();
    assert.deepEqual(tick(ctx).launched, ['er-pr51m']);
    assert.equal(lockIn(w, REPO).issue, 42);
    assert.deepEqual(w.loop().failedMerges, []);
  });
}

test('#300 AC-2 a claim replaces only the expired lock it was given and is new', async () => {
  const { claimLock } = await import('./loop.mjs');
  const w = world({ rows: [row(1, 41)] });
  const expired = claimLock(w.dir, 41, T(10)).lock;
  assert.equal(claimLock(w.dir, 42, T(11)), null);
  const claim = claimLock(w.dir, 42, T(11), undefined, expired);
  assert.equal(claim.fresh, true);
  assert.deepEqual(lockIn(w, REPO), claim.lock);
  assert.equal(claimLock(w.dir, 43, T(12), undefined, expired), null);
});

for (const reason of ['done', 'absent']) {
  test(`#300 AC-2 a paused batch frees the lock once the wait ends (${reason})`, () => {
    const w = failedMerge();
    w.unreadable.clear();
    if (reason === 'done') w.agent('er-pr50m', { state: 'done', record: false });
    const ctx = now => {
      const c = w.ctx(now);
      c.settings.paused = true;
      return c;
    };
    if (reason === 'absent') {
      tick(ctx(T(10, 36)));
      assert.equal(lockIn(w, REPO)?.issue, 41);
    }
    assert.deepEqual(tick(ctx(T(10, 40))).launched, []);
    assert.equal(lockIn(w, REPO), null);
    assert.deepEqual(secondBatch(w).tick(T(10, 41)).launched, ['er-pr60m']);
  });
}

for (const [when, worker] of [
  ['despite an unrelated worker', 'er-pr70m'],
  ['after another worker on the same PR ends', 'er-pr50m2'],
  ['after a busy guard clears', null],
]) {
  test(`#300 AC-2 a paused batch releases the expired lock ${when}`, () => {
    const w = failedMerge();
    w.unreadable.clear();
    writeFileSync(join(w.dir, 'lease.json'), JSON.stringify({ host: 'test-host', pid: process.pid }));
    const before = lockIn(w, REPO);
    const guard = `${w.lock}.guard`;
    if (worker) w.agent(worker, { state: 'working', record: false });
    else writeFileSync(guard, '');
    assert.deepEqual(pausedTick(w, T(10, 40)).launched, []);
    if (worker !== 'er-pr70m') {
      assert.equal(before?.issue, 41);
      assert.deepEqual(lockIn(w, REPO), before);
      if (worker) w.set(worker, 'done');
      else {
        rmSync(guard);
        w.unreadable.add(w.accts[0].dir);
      }
      assert.deepEqual(pausedTick(w, T(10, 45)).launched, []);
    }
    assert.equal(lockIn(w, REPO), null);
    assert.deepEqual(w.loop().failedMerges, []);
    const other = secondBatch(w);
    if (worker === 'er-pr70m') {
      assert.deepEqual(other.tick(T(10, 45)).launched, []);
      w.set(worker, 'done');
    }
    assert.deepEqual(other.tick(T(10, 46)).launched, ['er-pr60m']);
  });
}

test('#300 AC-2 a failed start leaves neither repository locked', () => {
  const w = onePerRepo();
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 7, at: mergeStart }));
  const cli = w.claude;
  w.claude = (cmd, args, opts) => args[0] === '--bg' ? { code: null, error: { code: 'ENOENT' } } : cli(cmd, args, opts);
  const result = w.tick(T(10, 40));
  assert.deepEqual(result.events.filter(e => e.type === 'launch-failed').map(e => e.session), ['er-pr12m', 'el-pr12m']);
  assert.equal(lockIn(w, REPO), null);
  assert.equal(lockIn(w, LIB), null);
  assert.deepEqual(w.loop().failedMerges, []);
});

test('#300 AC-2 a paused batch releases only the expired lock in the second repository', () => {
  const w = onePerRepo();
  w.launchFails = true;
  w.tick(T(10, 35));
  w.launchFails = false;
  assert.deepEqual(w.loop().failedMerges.map(x => x.name), ['er-pr12m', 'el-pr12m']);
  const source = lockIn(w, REPO);
  const second = lockIn(w, LIB);
  assert.equal(source?.issue, 7);
  assert.equal(second?.issue, 7);
  w.agent('er-pr12m', { repo: REPO, state: 'working', record: false });
  for (const now of [T(10, 40), T(10, 45)]) {
    assert.deepEqual(pausedTick(w, now).launched, []);
    assert.deepEqual(lockIn(w, REPO), source);
    assert.equal(lockIn(w, LIB), null);
    assert.ok(!w.loop().pendingMergeReleases?.includes(second.id));
  }
});

test('#300 AC-2 an approved row leaves no lock while no account is free', async () => {
  const { claimLock } = await import('./loop.mjs');
  const w = world({ rows: [row(1, 42)] });
  w.issues[42] = { pr: { number: 51, approved: true } };
  const { lock } = claimLock(w.dir, 42, T(10, 35));
  w.usage(0, 100, 100, T(12));
  for (const now of [T(10, 40), T(10, 45), T(10, 50)]) {
    assert.deepEqual(w.tick(now).launched, []);
    assert.equal(w.loop().atCap, true);
    assert.equal(lockIn(w, REPO), null, `release lock ${lock.id}`);
  }
});

for (const n of [1, 2, 4]) {
  test(`#300 AC-3 case ${n} PR 51 merges ${n === 1 ? 'with checks pending on row 43' : 'on the last tick'}${n === 4 ? ' without a remembered merge' : ''}`, () => {
    const rows = [row(1, 41, { pr: 50 }), row(2, 42, { status: 'merging', pr: 51, session: 'er-pr51m' })];
    if (n === 1) rows.push(row(3, 43));
    const w = world({ rows });
    w.edit(l => { l.rows.shift(); });
    if (n !== 4) {
      writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ failedMerges: [rememberedMerge] }));
      w.agent('er-pr50m', { state: 'working', record: false });
    }
    w.issues[42] = { closed: 'COMPLETED', pr: { number: 51, merged: true } };
    w.issues[43] = { pr: { number: 60, approved: true, checks: 'PENDING' } };
    w.agent('er-pr51m', { stage: 'merge', issue: 42, pr: 51, state: 'done' });
    writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 42, at: mergeStart }));
    const result = w.tick(T(10, 40));
    assert.equal(result.complete, n !== 1);
    assert.equal(w.status()[42], 'merged');
    if (n === 4) return assert.equal(lockIn(w, REPO), null);
    assert.equal(lockIn(w, REPO)?.issue, 41);
    if (n === 2) {
      const other = secondBatch(w);
      assert.deepEqual(other.tick(T(10, 41)).launched, []);
      w.set('er-pr50m', 'done');
      assert.deepEqual(other.tick(T(10, 42)).launched, ['er-pr60m']);
    }
  });
}

function finishedMergeWorker(source, state, status) {
  const w = world({ rows: [row(1, 41, { pr: 50 }), row(2, 42)] });
  w.issues[42] = { pr: { number: 51, approved: true } };
  if (source === 'merged') {
    w.prs[`${REPO}#50`] = issueNode(41, { pr: { number: 50, approved: true } }).closedByPullRequestsReferences.nodes[0];
    w.issues[41] = { closed: 'COMPLETED', pr: { number: 52, merged: true } };
  } else w.edit(l => { l.rows.shift(); });
  if (source === 'merged' || source === 'remembered')
    writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ failedMerges: [rememberedMerge] }));
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41, at: mergeStart }));
  w.agent('er-pr50m', { state, status, record: source === 'recorded', stage: 'merge', issue: 41, pr: 50 });
  return w;
}

test('#300 AC-3 case 3 closing through PR 52 keeps the lock for PR 50', () => {
  const w = finishedMergeWorker('merged', 'working');
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(w.status()[41], 'merged');
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.equal(lockIn(w, REPO).at, mergeStart);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
});

test('#300 AC-3 the merge of a deleted row takes a lock that is already free', () => {
  const w = finishedMergeWorker('remembered', 'working');
  rmSync(w.lock);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
});

function deletedLibMerge() {
  const w = v2world([row2(1, LIB, 41), row2(2, REPO, 41, { status: 'hold', pr: 50 })]);
  w.edit(l => { l.rows.shift(); });
  w.issues[41] = { pr: { number: 50, approved: true } };
  const merge = { ...rememberedMerge, repo: LIB, name: 'el-pr50m' };
  writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ failedMerges: [merge] }));
  w.agent(merge.name, { repo: LIB, state: 'working', record: false });
  return w;
}

test('#300 AC-3 a deleted row takes another batch’s lock for the same issue in the second repository', () => {
  const w = deletedLibMerge();
  mkdirSync(dirname(lockOf(w, LIB)), { recursive: true });
  writeFileSync(lockOf(w, LIB), JSON.stringify({ key: 'i99', issue: 41, at: mergeStart }));
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  const { key, home, issue } = lockIn(w, LIB);
  assert.deepEqual({ key, home, issue }, { key: 'i40', home: REPO, issue: 41 });
  assert.equal(lockIn(w, REPO), null);
});

test('#300 AC-3 the oldest finished merge takes the lock and hands it on when it ends', () => {
  const w = world({ rows: [row(1, 41), row(2, 42), row(3, 43)] });
  w.edit(l => { l.rows.splice(0, 2); });
  w.issues[43] = { pr: { number: 60, approved: true } };
  const later = { ...rememberedMerge, issue: 42, pr: 51, name: 'er-pr51m', startedAt: new Date(T(10, 36)).toISOString() };
  writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ failedMerges: [rememberedMerge, later] }));
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 42, at: later.startedAt }));
  w.agent('er-pr50m', { state: 'working', record: false });
  w.agent('er-pr51m', { state: 'blocked', record: false });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  assert.deepEqual(w.pending(), []);
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 42);
  assert.deepEqual(w.pending().map(e => [e.type, e.task, e.session]), [['session-blocked', 42, 'er-pr51m']]);
});

for (const [seconds, deleted, elsewhere] of [[30, false, false], [90, true, false], [90, false, true]]) {
  test(`#300 AC-4 case 1 wait ${seconds}s for a missing merge (deleted=${deleted}, elsewhere=${elsewhere})`, () => {
    const w = failedMerge();
    w.unreadable.clear();
    if (deleted) w.edit(l => { l.rows.shift(); });
    if (elsewhere) w.agent('er-pr50m', { state: 'working', record: false, cwd: '/elsewhere' });
    assert.deepEqual(w.tick(T(10, 35) + seconds * 1000).launched, []);
    assert.equal(lockIn(w, REPO)?.issue, 41);
    assert.deepEqual(w.loop().failedMerges.map(x => x.name), ['er-pr50m']);
  });
}

for (const source of ['remembered', 'unrecorded', 'recorded', 'merged']) {
  for (const status of ['idle', 'busy', 'blocked']) {
    const blocked = status === 'blocked';
    if (blocked && ['recorded', 'merged'].includes(source)) continue;
    test(`#300 AC-5 case ${blocked ? 1 : 2} and case 3 report the ${source} ${status} merge once`, () => {
      const w = finishedMergeWorker(source, blocked ? 'blocked' : 'working', status);
      const reports = () => w.pending().map(e => [e.type, e.task, e.session, e.account]);
      if (!blocked) {
        assert.deepEqual(w.tick(T(10, 40)).launched, []);
        assert.deepEqual(w.tick(T(14, 34)).launched, []);
        assert.deepEqual(reports(), []);
      }
      assert.deepEqual(w.tick(blocked ? T(10, 40) : T(14, 35)).launched, []);
      const expected = [[blocked ? 'session-blocked' : 'stall', 41, 'er-pr50m', 'A1']];
      assert.deepEqual(reports(), expected);
      assert.deepEqual(rowOf(w, 42), waitingForLock);
      w.set('er-pr50m', 'working');
      for (const now of [T(15), T(19)]) {
        assert.deepEqual(w.tick(now).launched, []);
        assert.deepEqual(reports(), expected);
      }
    });
  }
}

for (const source of ['remembered', 'merged']) {
  test(`#300 AC-5 name only the ${source} merge that keeps the lock`, () => {
    const w = finishedMergeWorker(source, 'working', 'busy');
    w.agent('er-pr50', { state: 'working', stage: 'review', issue: 41, pr: 50 });
    w.agent('er-pr50m0', { state: 'stopped', stage: 'merge', issue: 41, pr: 50 });
    if (source === 'merged') w.agent('er-pr70m', { state: 'blocked', record: false });
    assert.deepEqual(w.tick(T(14, 40)).launched, []);
    assert.deepEqual(w.pending().filter(e => e.task === 41).map(e => [e.type, e.session]), [['stall', 'er-pr50m']]);
  });
}

test('#300 AC-5 a batch does not report the worker behind another batch\'s lock', () => {
  const w = failedMerge();
  w.unreadable.clear();
  w.agent('er-pr50m', { state: 'blocked', record: false });
  const other = secondBatch(w);
  for (const now of [T(10, 36), T(15)]) assert.deepEqual(other.tick(now).launched, []);
  assert.deepEqual(other.pending(), []);
});

test('#300 AC-5 both repositories report their own worker and the deleted row releases the library lock', () => {
  const w = deletedLibMerge();
  w.agent('er-pr50m', { repo: REPO, issue: 41, pr: 50, stage: 'merge', state: 'working' });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(lockIn(w, LIB)?.home, REPO);
  assert.equal(lockIn(w, LIB)?.issue, 41);
  const source = lockIn(w, REPO);
  assert.equal(source?.issue, 41);
  assert.deepEqual(w.tick(T(14, 40)).launched, []);
  assert.deepEqual(w.pending().map(e => [e.type, e.repo, e.task, e.session]), [
    ['stall', REPO, 41, 'er-pr50m'], ['stall', LIB, 41, 'el-pr50m'],
  ]);
  w.set('el-pr50m', 'done');
  assert.deepEqual(w.tick(T(14, 45)).launched, []);
  assert.equal(lockIn(w, LIB), null);
  assert.deepEqual(lockIn(w, REPO), source);
});

test('#300 AC-5 case 4 stop a recorded blocked merge without a judgment', () => {
  const w = finishedMergeWorker('recorded', 'blocked');
  assert.deepEqual(w.tick(T(10, 40)).stopped, ['er-pr50m']);
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
  assert.deepEqual(w.pending(), []);
});

test('#300 AC-5 case 5 an unreadable account gets only session-unknown', () => {
  const w = failedMerge();
  w.edit(l => { l.rows.shift(); });
  for (const now of [T(10, 40), T(19)]) {
    assert.deepEqual(w.tick(now).launched, []);
    assert.deepEqual(w.pending().map(e => [e.type, e.task, e.session, e.account]), [['session-unknown', 41, 'er-pr50m', 'A1']]);
  }
});

for (const [n, state] of [[1, 'working'], [1, 'blocked'], [2, 'working']]) {
  test(`#298 AC-6 case ${n} deleted row keeps the lock for ${state} er-pr50m`, () => {
    const w = failedMerge();
    w.edit(l => { l.rows.shift(); });
    if (n === 1) {
      checkDeletedMergeLock(w, 40);
      const lock = lockIn(w, REPO);
      checkDeletedMergeLock(w, 42);
      assert.deepEqual(lockIn(w, REPO), lock);
    }
    w.unreadable.clear();
    w.agent('er-pr50m', { state, record: false });
    checkDeletedMergeLock(w, 45);
    assert.equal(w.pending().filter(e => e.type === 'session-unknown').length, n === 1 ? 1 : 0);
  });
}

test('#298 AC-6 case 2 in v=2 deleting issue 41 keeps only the lock for the checkout running el-pr50m', () => {
  const w = v2world([row2(1, LIB, 41), row2(2, LIB, 42), row2(3, REPO, 41)]);
  w.issues[lib(41)] = { pr: { number: 50, approved: true } };
  w.issues[lib(42)] = { pr: { number: 51, approved: true, checks: 'PENDING' } };
  w.issues[41] = { pr: { number: 50, approved: true, checks: 'PENDING' } };
  w.launchFails = true;
  assert.ok(w.tick(T(10, 35)).events.some(e => e.type === 'launch-failed' && e.session === 'el-pr50m'));
  w.launchFails = false;

  w.edit(l => { l.rows.shift(); });
  w.agent('el-pr50m', { repo: LIB, state: 'working', record: false });
  w.issues[lib(42)].pr.checks = 'SUCCESS';
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(at2(w)['el#41'][0], 'removed');
  assert.deepEqual(w.loop().failedMerges.map(x => [x.repo, x.name]), [[LIB, 'el-pr50m']]);
  assert.equal(lockIn(w, LIB)?.issue, 41);
  assert.equal(lockIn(w, REPO), null);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
  assert.deepEqual(w.pending().filter(e => e.type === 'session-unknown'), []);

  w.issues[41].pr.checks = 'SUCCESS';
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m']);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  w.set('er-pr50m', 'done');
  w.edit(l => { l.rows.pop(); });
  assert.deepEqual(w.tick(T(10, 50)).launched, []);
  assert.equal(lockIn(w, REPO), null);
  assert.equal(lockIn(w, LIB)?.issue, 41);
  assert.deepEqual(w.loop().failedMerges.map(x => x.name), ['el-pr50m']);

  w.issues[41].pr.merged = true;
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(10, 55)).launched, []);
  assert.deepEqual(w.loop().failedMerges.map(x => x.name), ['el-pr50m']);
  w.unreadable.clear();
  w.set('el-pr50m', 'done');
  assert.deepEqual(w.tick(T(11)).launched, ['el-pr51m']);
  assert.equal(lockIn(w, LIB)?.issue, 42);
  assert.deepEqual(w.loop().failedMerges, []);
});

for (const end of ['done', 'done and merged', 'merged while unreadable']) {
  test(`#298 AC-6 case 3 deleted row releases the lock immediately (${end})`, () => {
    const w = failedMerge();
    w.edit(l => { l.rows.shift(); });
    if (end !== 'merged while unreadable') {
      w.unreadable.clear();
      w.agent('er-pr50m', { state: 'working', record: false });
    }
    checkDeletedMergeLock(w, 40);
    if (end !== 'merged while unreadable') w.set('er-pr50m', 'done');
    if (end !== 'done') w.issues[41].pr.merged = true;
    assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
    assert.equal(lockIn(w, REPO).issue, 42);
    assert.deepEqual(w.loop().failedMerges, []);
  });
}

test('#298 AC-6 an active row stops waiting when PR 50 merges while er-pr50m is still working', () => {
  const w = failedMerge();
  assert.deepEqual(w.loop().failedMerges.map(x => x.name), ['er-pr50m']);
  w.unreadable.clear();
  w.agent('er-pr50m', { state: 'working', record: false });
  w.issues[41].pr.merged = true;
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
  assert.equal(w.status()[41], 'merged');
  assert.equal(lockIn(w, REPO).issue, 42);
  assert.deepEqual(w.loop().failedMerges, []);
});

test('#298 AC-6 case 3 er-pr50m in another checkout does not keep the lock of a deleted row', () => {
  const w = failedMerge();
  w.edit(l => { l.rows.shift(); });
  checkDeletedMergeLock(w, 40);
  w.unreadable.clear();
  w.agent('er-pr50m', { state: 'working', record: false, cwd: '/elsewhere' });
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
});

for (const during of [false, true]) {
  test(`#296 AC-3 case 1 A1 unreadable ${during ? 'during' : 'after'} a failed merge launch stops both merges`, () => {
    const w = failedMerge(during);
    if (during) w.issues[42].labels = ['P0'];
    for (const now of [T(10, 40), T(10, 45), T(19)]) {
      assert.deepEqual(w.tick(now).launched, []);
      const unknown = w.pending().filter(e => e.type === 'session-unknown');
      assert.deepEqual(unknown.map(e => [e.task, e.session, e.account]), [[41, 'er-pr50m', 'A1']]);
      assert.match(unknown[0].detail, /er-pr50m.*A1/);
      assert.equal(lockIn(w, REPO).issue, 41);
      w.issues[41].labels = ['hold']; // the lock stays even when the row itself can no longer merge
    }
    assert.equal(w.launches().length, 1);
  });
}

test('#296 AC-3 case 2 A1 lists the failed launch and its worker takes the lock', () => {
  const w = failedMerge();
  w.agent('er-pr50m', { state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  w.unreadable.clear();
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(adoptions(w), ['er-pr50m']);
  assert.equal(lockIn(w, REPO).issue, 41);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
});

test('#296 AC-3 case 3 A1 recovers without the worker and the merge retries', () => {
  const w = failedMerge();
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  w.unreadable.clear();
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m']);
});

test('#296 AC-3 case 4 PR 50 merges while A1 remains unreadable', () => {
  const w = failedMerge();
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  w.issues[41].pr.merged = true;
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
  assert.equal(w.status()[41], 'merged');
  assert.equal(lockIn(w, REPO).issue, 42);
  assert.equal(w.queries.length, 3); // One facts query per tick while the PR stays on the row.
});

test('#296 AC-3 after row deletion the remembered PR alone holds up the next merge until it merges', () => {
  const w = failedMerge();
  w.edit(l => { l.rows.shift(); });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(w.status()[41], 'removed');
  assert.equal(w.loop().failedMerges[0].pr, 50);
  w.issues[41].pr.merged = true;
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
  assert.deepEqual(w.loop().failedMerges, []);
});

test('#296 AC-3 a different merged PR on the same row cannot clear the wait for PR 50', () => {
  const w = failedMerge();
  w.prs[`${REPO}#50`] = issueNode(41, w.issues[41]).closedByPullRequestsReferences.nodes[0];
  w.issues[41] = { closed: 'COMPLETED', pr: { number: 52, merged: true } };
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(w.status()[41], 'merged');
  assert.equal(w.queries.length, 2); // The second tick already read the recorded PR.
  assert.equal(w.loop().failedMerges[0].pr, 50);
  w.prs[`${REPO}#50`].merged = true;
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
});

test('#296 AC-3 unexpected errors propagate when checking a removed row’s PR', () => {
  const w = failedMerge();
  w.edit(l => { l.rows.shift(); });
  const gh = w.gh;
  w.gh = args => {
    if (args.some(arg => arg.includes('pr_50: pullRequest'))) throw new Error('unexpected read error');
    return gh(args);
  };
  assert.throws(() => w.tick(T(10, 40)), /unexpected read error/);
});

test('#296 AC-3 a missing PR in a removed repository row leaves other rows running and is checked again', () => {
  const w = v2world([row2(1, LIB, 41), row2(2, REPO, 42)], { accounts: ['A1', 'A2'] });
  w.issues[lib(41)] = { pr: { number: 50, approved: true } };
  w.issues[42] = { labels: ['hold'] };
  w.launchFails = true;
  assert.ok(w.tick(T(10, 35)).events.some(e => e.type === 'launch-failed' && e.session === 'el-pr50m'));
  w.launchFails = false;
  w.unreadable.add(w.accts[0].dir);
  w.edit(l => { l.rows.shift(); });
  delete w.issues[lib(41)];
  w.issues[42] = { pr: { number: 50, approved: true } };
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m']);
  assert.equal(w.loop().failedMerges?.[0]?.repo, LIB);
  w.issues[lib(41)] = { pr: { number: 50, merged: true } };
  w.tick(T(10, 45));
  assert.deepEqual(w.loop().failedMerges, []);
});

for (const [reason, issue, stage, minute] of [
  ['an earlier merge', 41, 'merge', 30], ['a later merge of another row', 42, 'merge', 37], ['a later review', 41, 'review', 37],
]) {
  test(`#296 AC-3 ${reason} cannot end the wait for a failed merge`, () => {
    const w = failedMerge();
    const pr = issue === 41 ? 50 : 51;
    w.agent(`er-pr${pr}${stage === 'merge' ? 'm' : ''}2`, { alias: 'A2', issue, stage, pr, state: 'stopped' });
    const records = w.sessions();
    records[0].startedAt = new Date(T(10, minute)).toISOString();
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(records));
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.deepEqual(w.pending().map(e => [e.type, e.session]), [['session-unknown', 'er-pr50m']]);
  });
}

test('#296 AC-3 case 6 a later merge of the row ends the wait without a judgment', () => {
  const w = failedMerge();
  w.agent('er-pr50m2', { alias: 'A2', stage: 'merge', issue: 41, state: 'working' });
  const records = w.sessions();
  records.at(-1).startedAt = new Date(T(10, 37)).toISOString();
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(records));
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(JSON.parse(readFileSync(join(w.dir, 'loop.json'), 'utf8')).failedMerges, []);
  assert.deepEqual(w.pending(), []);
});

test('#296 AC-3 removing A1 from the pool ends the wait', () => {
  const w = failedMerge();
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  const ctx = w.ctx(T(10, 45));
  ctx.settings.accounts.shift();
  assert.deepEqual(tick(ctx).launched, ['er-pr50m']);
});

test('#296 AC-3 a failed launch of another stage creates no wait', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], accounts: ['A1', 'A2'] });
  w.issues[41] = { pr: { number: 50 } };
  w.issues[42] = { pr: { number: 51 } };
  w.launchFails = true;
  assert.ok(w.tick(T(10, 35)).events.some(e => e.type === 'launch-failed' && e.stage === 'review' && e.account === 'A1'));
  w.launchFails = false;
  w.unreadable.add(w.accts[0].dir);
  w.issues[42].pr.approved = true;
  assert.ok(w.tick(T(10, 40)).launched.includes('er-pr51m'));
});

test('#296 AC-3 the wait leaves merges of another repository alone', () => {
  const w = v2world([row2(1, REPO, 41), row2(2, LIB, 42)], { accounts: ['A1', 'A2'] });
  w.issues[41] = { pr: { number: 50, approved: true } };
  w.issues[lib(42)] = { pr: { number: 51 }, labels: ['hold'] };
  w.launchFails = true;
  assert.ok(w.tick(T(10, 35)).events.some(e => e.type === 'launch-failed' && e.session === 'er-pr50m'));
  w.launchFails = false;
  w.unreadable.add(w.accts[0].dir);
  w.issues[lib(42)] = { pr: { number: 51, approved: true } };
  assert.deepEqual(w.tick(T(10, 40)).launched, ['el-pr51m']);
});

test('#296 AC-3 a launch that could not start creates no wait', () => {
  const w = world({ rows: [row(1, 41)], accounts: ['A1', 'A2'] });
  w.issues[41] = { pr: { number: 50, approved: true } };
  const cli = w.claude;
  w.claude = (cmd, args, opts) => args[0] === '--bg' ? { code: null, error: { code: 'ENOENT' } } : cli(cmd, args, opts);
  assert.ok(w.tick(T(10, 35)).events.some(e => e.type === 'launch-failed' && e.account === 'A1'));
  w.claude = cli;
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m']);
  assert.deepEqual(w.pending(), []);
});

test('#289 AC-2 a merge that started despite a launch error takes the lock after issue closure', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)] });
  w.issues[41] = { pr: mergeQuestion.pr };
  w.issues[42] = { pr: { number: 51, approved: true } };
  w.onLaunch = name => w.agent(name, { state: 'working', record: false });
  w.launchFails = true;
  assert.ok(w.tick(T(10, 35)).events.some(e => e.type === 'launch-failed' && e.session === 'er-pr50m'));
  assert.deepEqual(w.sessions(), []);
  assert.equal(lockIn(w, REPO).issue, 41);
  w.launchFails = false;
  delete w.onLaunch;
  w.issues[41].closed = 'NOT_PLANNED';
  w.issues[42].labels = ['P0'];
  checkMergeWait(w, 40);
  checkMergeWait(w, 45);
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 50)).launched, ['er-pr51m']);
  assert.equal(lockIn(w, REPO).issue, 42);
});

test('#289 AC-2 a lost closing link keeps the lock while any unrecorded merge runs in this checkout', () => {
  const w = listedDuringChecks();
  w.issues[41].mention = w.issues[41].pr;
  delete w.issues[41].pr;
  checkMergeWait(w, 40);
  assert.equal(w.ledger().rows[0].pr, null);
  checkMergeWait(w, 45);
  w.set('er-pr50m', 'done');
  w.agent('er-pr52m', { state: 'blocked', record: false });
  checkMergeWait(w, 50);
  w.set('er-pr52m', 'done');
  assert.deepEqual(w.tick(T(10, 55)).launched, ['er-pr51m']);
  assert.equal(lockIn(w, REPO).issue, 42);
});

test('#289 AC-2 a row without a PR or lock leaves another merge free to launch', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], accounts: ['A1', 'A2'] });
  w.issues[41] = { closed: 'NOT_PLANNED', comments: [question41()] };
  w.editedAt = new Date(T(10, 25)).toISOString();
  w.unreadable.add(w.accts[1].dir);
  w.issues[42] = { pr: { number: 51, approved: true } };
  w.agent('er-pr52m', { state: 'working', record: false });
  workerPr(w, 52, true);
  assert.deepEqual(w.tick(T(10, 35)).launched, ['er-pr51m']);
  assert.equal(lockIn(w, REPO).issue, 42);
});

test('#289 AC-2 the recorded PR merging releases the lock even if the issue closed as not planned', () => {
  const w = listedDuringChecks();
  w.issues[41].closed = 'NOT_PLANNED';
  w.issues[41].pr.merged = true;
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
  assert.equal(lockIn(w, REPO).issue, 42);
});

test('#289 AC-2 a lock holder cannot launch beside a listed merge on a closed issue', () => {
  const w = transitionQuestion(mergeQuestion, { competing: true });
  w.unreadable.add(w.accts[1].dir);
  checkMergeWait(w, 35);
  w.unreadable.clear();
  w.set('er-pr50m', 'done');
  w.agent('er-pr51m', { state: 'working', record: false });
  w.issues[42].closed = 'COMPLETED';
  w.edit(l => { l.rows[0].status = 'queued'; });
  for (const minute of [40, 45]) {
    assert.deepEqual(w.tick(T(10, minute)).launched, []);
    assert.equal(lockIn(w, REPO).issue, 42);
  }
  w.set('er-pr51m', 'done');
  assert.deepEqual(w.tick(T(10, 50)).launched, ['er-pr50m2']);
});

test('#289 AC-2 a lost closing link in v=2 keeps only that repository’s lock', () => {
  const w = v2world([row2(1, LIB, 41), row2(2, LIB, 42), row2(3, REPO, 41)]);
  w.issues[lib(41)] = { pr: { ...mergeQuestion.pr, checks: 'PENDING' } };
  w.issues[lib(42)] = { pr: { number: 51, approved: true } };
  w.issues[41] = { labels: ['hold'] };
  w.agent('el-pr50m', { repo: LIB, state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  w.issues[lib(41)] = { mention: mergeQuestion.pr, labels: ['hold'] };
  w.issues[41] = { pr: mergeQuestion.pr };
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m']);
  assert.equal(w.ledger().rows[0].pr, null);
  assert.equal(lockIn(w, LIB).issue, 41);
  assert.equal(lockIn(w, REPO).issue, 41);
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.equal(lockIn(w, LIB).issue, 41);
  w.set('el-pr50m', 'done');
  w.agent('el-pr52m', { state: 'working', record: false });
  w.agent('er-pr52m', { repo: LIB, state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 50)).launched, ['el-pr51m']);
  assert.equal(lockIn(w, LIB).issue, 42);
});

test('#289 AC-2 a listed merge of the current PR takes the lock even if the previous PR merged', () => {
  const w = world({ rows: [row(1, 41, { pr: 49 }), row(2, 42)] });
  w.issues[41] = { pr: { ...mergeQuestion.pr, checks: 'PENDING' }, mention: { number: 49, merged: true } };
  w.issues[42] = { labels: ['P0'], pr: { number: 51, approved: true } };
  w.agent('er-pr50m', { state: 'working', record: false });
  checkMergeWait(w, 35);
  assert.equal(w.ledger().rows[0].pr, 50);
});

test('#289 AC-2 an implementer starting after the first apparent reply cannot have written it', () => {
  const w = unrecordedQuestion();
  w.agents[w.accts[0].dir][0].startedAt = T(10, 32);
  w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 31)).toISOString()));
  w.issues[41].comments.push(ask('Any update?', new Date(T(10, 33)).toISOString()));
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(adoptions(w), []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
});

test('#289 AC-2 a search after a listing failure skips an implementer that started between question and reply', () => {
  const w = unrecordedQuestion();
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  w.unreadable.clear();
  w.agents[w.accts[0].dir][0].startedAt = T(10, 36);
  w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(adoptions(w), []);
  assert.deepEqual(rowOf(w, 41), ['owner', `owner replied: ${questionDecision(question41())}`, null]);
});

test('#289 AC-2 a comment after the question does not qualify a later merge for adoption', () => {
  const w = lateMerge();
  w.agents[w.accts[0].dir][0].startedAt = T(10, 31);
  w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 33)).toISOString()));
  checkMergeWait(w, 35);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
});

test('#289 AC-2 an unknown reviewer after a failed stop cannot leave an unseen merge unlocked', () => {
  const w = transitionQuestion(mergeQuestion, { competing: true });
  w.issues[41].comments = [];
  w.issues[41].labels = w.issues[42].labels = ['hold'];
  w.agents[w.accts[1].dir] = [];
  w.stopFails = true;
  assert.ok(w.tick(T(10, 25)).events.some(e => e.type === 'stop-failed'));
  w.issues[41].comments.push(question41());
  w.issues[41].labels = [];
  w.issues[42].labels = ['P0'];
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.equal(w.status()[41], 'reviewing');
  assert.equal(lockIn(w, REPO).issue, 41);
  w.unreadable.clear();
  w.stopFails = false;
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
  assert.equal(w.status()[41], 'owner');
});

test('#289 AC-2 case 10 a listed merge without a question takes the lock before P0', () => {
  const w = transitionQuestion(mergeQuestion, { competing: true });
  w.issues[41].comments = [];
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(adoptions(w), ['er-pr50m']);
  assert.equal(lockIn(w, REPO).issue, 41);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
});

test('#289 AC-2 case 8 a merged PR releases the lock even while the worker is listed', () => {
  const w = transitionQuestion(mergeQuestion, { competing: true, reviewerAsked: true });
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  w.issues[41].pr = { ...mergeQuestion.pr, merged: true };
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
});

test('#289 AC-2 an answered question gives no priority over a P0 merge during a listing failure', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], accounts: ['A1', 'A2'] });
  w.issues[41] = { labels: ['P3'], comments: [question41()] };
  w.issues[42] = { labels: ['hold'] };
  w.editedAt = new Date(T(10, 25)).toISOString();
  w.tick(T(10, 35));
  assert.equal(w.status()[41], 'owner');
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.issues[41].pr = { number: 50, approved: true, checks: 'PENDING' };
  w.tick(T(10, 40));
  w.issues[41].pr.checks = 'SUCCESS';
  w.issues[42] = { labels: ['P0'], pr: { number: 51, approved: true } };
  w.unreadable.add(w.accts[1].dir);
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
});

test('#289 AC-2 case 3 answering during checks releases the unseen merge lock', () => {
  const w = transitionQuestion(mergeQuestion, { competing: true });
  w.unreadable.add(w.accts[1].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.issues[41].pr = { ...mergeQuestion.pr, checks: 'PENDING' };
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
});

test('#289 AC-2 case 3 a first question older than the last ledger edit still takes the lock', () => {
  const w = transitionQuestion(mergeQuestion, { competing: true });
  w.editedAt = new Date(T(10, 33)).toISOString();
  w.unreadable.add(w.accts[1].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.equal(w.status()[41], 'owner');
  assert.equal(lockIn(w, REPO).issue, 41);
});

for (const worker of ['working on another row', 'ended before the question']) {
  test(`#289 AC-2 case 3 a record ${worker} cannot rule out an unseen merge`, () => {
    const w = transitionQuestion(mergeQuestion, { competing: true });
    if (worker === 'working on another row') w.agent('er-i43a', { issue: 43, stage: 'implement', state: 'working' });
    else {
      w.set('er-pr50', 'stopped');
      delete w.records[0].idleAt;
      w.records[0].endedAt = new Date(T(10, 15)).toISOString();
      writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
    }
    w.unreadable.add(w.accts[1].dir);
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    assert.deepEqual(rowOf(w, 42), waitingForLock);
    assert.equal(lockIn(w, REPO).issue, 41);
  });
}

test('#289 AC-2 a newer record of another row cannot hide a first question during a listing failure', () => {
  const w = transitionQuestion(mergeQuestion, { competing: true });
  w.editedAt = new Date(T(10, 33)).toISOString();
  w.agent('er-i43a', { issue: 43, stage: 'implement' });
  w.records.at(-1).startedAt = new Date(T(10, 31)).toISOString();
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.unreadable.add(w.accts[1].dir);
  checkMergeWait(w, 35);
  assert.equal(w.status()[41], 'owner');
});

for (const reviewerAsked of [true, false]) {
  test(`#289 AC-2 a hold preserves the reply when a later merge is listed (${reviewerAsked ? 'reviewer asked' : 'another account unreadable'})`, () => {
    const w = transitionQuestion(mergeQuestion, { reviewerAsked });
    const merge = w.agents[w.accts[1].dir].pop();
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 37)).toISOString()));
    w.agents[w.accts[1].dir].push({ ...merge, startedAt: T(10, 39) });
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.equal(rowOf(w, 41)[1], `owner replied: ${questionDecision(question41())}`);
    if (!reviewerAsked) w.unreadable.add(w.accts[0].dir);
    w.edit(l => { l.rows[0].held = true; });
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['reviewing', '', 'er-pr50']);
    assert.equal(lockIn(w, REPO)?.issue, 41);
    w.unreadable.clear();
    w.edit(l => { Object.assign(l.rows[0], { status: 'queued', held: false }); });
    assert.deepEqual(w.tick(T(10, 50)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m']);
    assert.deepEqual(adoptions(w), ['er-pr50m']);
    assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply']);
  });
}

test('#289 AC-2 case 4 an unseen worker without records keeps the lock through a comment and hold', () => {
  const w = world({ rows: [row(1, 41), row(2, 42)], accounts: ['A1', 'A2'] });
  w.issues[41] = { pr: mergeQuestion.pr, comments: [question41()] };
  w.issues[42] = { labels: ['P0'], pr: { number: 51, approved: true } };
  w.editedAt = new Date(T(10, 25)).toISOString();
  w.unreadable.add(w.accts[1].dir);
  for (const minute of [35, 40, 45, 50]) {
    if (minute === 40) w.issues[41].comments.push(ask('Still working.', new Date(T(10, 38)).toISOString()));
    if (minute === 45) w.edit(l => { l.rows[0].held = true; });
    assert.deepEqual(w.tick(T(10, minute)).launched, []);
    assert.equal(lockIn(w, REPO).issue, 41);
    if (minute === 40) assert.equal(rowOf(w, 41)[1], `owner replied: ${questionDecision(question41())}`);
  }
  w.unreadable.clear();
  assert.deepEqual(w.tick(T(10, 55)).launched, ['er-pr51m']);
});

for (const [timing, commentTick, recovery] of [['before the hold', 40, 50], ['during the hold', 50, 55], ['before a hold at recovery', 40, 45]]) {
  test(`#289 AC-2 a merge comment ${timing} keeps the question open through recovery and release`, () => {
    const w = transitionQuestion(mergeQuestion, { competing: true });
    if (recovery === 45) w.agents[w.accts[1].dir][0].startedAt = T(10, 30);
    const decision = questionDecision(question41());
    w.unreadable.add(w.accts[1].dir);
    for (const minute of [35, 40, 45, 50, 55, 56, 57]) {
      if (minute === 45) w.edit(l => { l.rows[0].held = true; });
      if (minute === recovery) w.unreadable.clear();
      if (minute === commentTick) w.issues[41].comments.push(ask('Still working.', new Date(T(10, minute - 2)).toISOString()));
      checkMergeWait(w, minute);
      const next = minute === 40 && commentTick === 40 ? `owner replied: ${decision}` : decision;
      assert.deepEqual(rowOf(w, 41), ['owner', next, 'er-pr50']);
      assert.equal(!!w.ledger().rows[0].held, minute >= 45);
    }
    checkInterviewStage(w, 'merge');
    w.edit(l => { Object.assign(l.rows[0], { status: 'queued', held: false }); });
    for (const minute of [58, 59]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['owner', decision, 'er-pr50m']);
      assert.equal(w.sessions().at(-1).resetQuestion, null);
      assert.deepEqual(adoptions(w), ['er-pr50m']);
      assert.equal(lockIn(w, REPO).issue, 41);
      assert.deepEqual(rowOf(w, 42), waitingForLock);
    }
    w.set('er-pr50m', 'done');
    assert.deepEqual(w.tick(T(11)).launched, ['er-pr51m']);
    assert.equal(lockIn(w, REPO).issue, 42);
    assert.deepEqual(rowOf(w, 41), ['owner', decision, 'er-pr50m']);
    assert.deepEqual(w.pending().map(e => e.type), commentTick === 40 ? ['owner-question', 'owner-reply'] : ['owner-question']);
    w.issues[41].comments[0].body += interviewAnswer('11:02');
    assert.deepEqual(w.tick(T(11, 5)).launched, []);
    assert.deepEqual(w.pending().filter(e => e.type === 'owner-interview').map(e => e.stage), ['merge']);
    checkInterviewStage(w, 'merge');
  });
}

test('#289 AC-2 a second reset confirms an unmarked answer to a held merge question', () => {
  const w = lateMerge();
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.equal(lockIn(w, REPO)?.issue, 41);
  w.edit(l => { l.rows[0].held = true; });
  w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
  checkMergeWait(w, 40);
  w.unreadable.clear();
  checkMergeWait(w, 45);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
  w.edit(l => { Object.assign(l.rows[0], { status: 'queued', held: false }); });
  assert.deepEqual(w.tick(T(10, 50)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-pr50m']);
  w.edit(l => { l.rows[0].status = 'queued'; });
  for (const minute of [55, 56]) {
    assert.deepEqual(w.tick(T(10, minute)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m']);
    assert.equal(w.sessions()[0].resetQuestion, question41().url);
    assert.equal(lockIn(w, REPO).issue, 41);
  }
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply']);
});

for (const start of [33, 39]) {
  test(`#289 AC-2 a merge starting after the held question and ${start === 33 ? 'before' : 'after'} the reply respects the answer`, () => {
    const w = transitionQuestion(mergeQuestion);
    w.agents[w.accts[1].dir][0].startedAt = T(10, start);
    if (start === 33) {
      w.agent('er-pr50m2', { alias: 'A2', state: 'done', record: false });
      w.agents[w.accts[1].dir].at(-1).startedAt = T(10, 20);
    }
    w.unreadable.add(w.accts[1].dir);
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
    w.edit(l => { l.rows[0].held = true; });
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-pr50']);
    w.unreadable.clear();
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['reviewing', '', 'er-pr50']);
    assert.equal(lockIn(w, REPO).issue, 41);
    w.edit(l => { Object.assign(l.rows[0], { status: 'queued', held: false }); });
    assert.deepEqual(w.tick(T(10, 50)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m']);
    assert.equal(w.sessions().at(-1).resetQuestion, question41().url);
    assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  });
}

test('#289 AC-2 a listed merge leaves an answer alone when Next has no question on the held row', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, held: true })] });
  w.issues[41] = { pr: mergeQuestion.pr, comments: [question41(), ask('Use CSV.', new Date(T(10, 38)).toISOString())] };
  w.agent('er-pr50m', { state: 'working', record: false });
  w.agents[w.accts[0].dir][0].startedAt = T(10, 20);
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['reviewing', '', null]);
  assert.deepEqual(w.pending(), []);
});

test('#289 AC-2 without a hold the reply still appears on the tick that adopts the merge worker', () => {
  const w = transitionQuestion(mergeQuestion);
  w.unreadable.add(w.accts[1].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
  w.unreadable.clear();
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', `owner replied: ${questionDecision(question41())}`, 'er-pr50m']);
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-pr50m']);
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 50)).launched, []);
  w.issues[41].comments.push(ask('Use JSON instead.', new Date(T(10, 53)).toISOString()));
  assert.deepEqual(w.tick(T(10, 55)).launched, []);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply', 'owner-reply']);
});

test('#289 AC-2 a lock without a PR number cannot make another merge the asker on the held row', () => {
  const w = world({ rows: [row(1, 41, { status: 'owner', held: true, next: questionDecision(question41()) })] });
  w.issues[41] = { comments: [question41(), ask('Use CSV.', new Date(T(10, 38)).toISOString())] };
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41 }));
  w.agent('er-pr51m', { state: 'working', record: false });
  w.agents[w.accts[0].dir][0].startedAt = T(10, 20);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  checkInterviewStage(w, 'refine');
  assert.equal(lockIn(w, REPO)?.issue, 41);
  w.edit(l => { Object.assign(l.rows[0], { status: 'queued', held: false }); });
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', `owner replied: ${questionDecision(question41())}`, null]);
});

for (const before of [true, false]) {
  test(`#289 AC-2 a merge ending on hold keeps the link and reports a comment ${before ? 'before' : 'during'} the hold once`, () => {
    const w = transitionQuestion(mergeQuestion, { competing: true });
    w.unreadable.add(w.accts[1].dir);
    checkMergeWait(w, 35);
    if (!before) w.edit(l => { l.rows[0].held = true; });
    w.issues[41].comments.push(ask('Still working.', new Date(T(10, 38)).toISOString()));
    checkMergeWait(w, 40);
    if (before) w.edit(l => { l.rows[0].held = true; });
    checkMergeWait(w, 45);
    w.unreadable.clear();
    checkMergeWait(w, 50);
    w.set('er-pr50m', 'done');
    assert.deepEqual(w.tick(T(10, 55)).launched, ['er-pr51m']);
    assert.equal(lockIn(w, REPO).issue, 42);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-pr50']);
    w.edit(l => { Object.assign(l.rows[0], { status: 'queued', held: false }); });
    for (const minute of [56, 57]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['owner', `owner replied: ${questionDecision(question41())}`, 'er-pr50']);
      assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply']);
      assert.deepEqual(adoptions(w), []);
      checkInterviewStage(w, 'merge');
    }
  });
}

for (const later of [false, true]) {
  test(`#289 AC-2 an old ended merge cannot reopen a reported reply on hold ${later ? 'beside a later worker' : 'by itself'}`, () => {
    const w = transitionQuestion(mergeQuestion, { state: 'done' });
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 37)).toISOString()));
    if (later) {
      w.agent('er-pr50m2', { alias: 'A2', state: 'working', record: false });
      w.agents[w.accts[1].dir].at(-1).startedAt = T(10, 39);
    }
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.equal(rowOf(w, 41)[1], `owner replied: ${questionDecision(question41())}`);
    w.edit(l => { l.rows[0].held = true; });
    for (const minute of [45, 46]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['reviewing', '', 'er-pr50']);
      assert.equal(lockIn(w, REPO)?.issue, later ? 41 : undefined);
    }
    w.edit(l => { Object.assign(l.rows[0], { status: 'queued', held: false }); });
    assert.deepEqual(w.tick(T(10, 50)).launched, later ? [] : ['er-pr50m2']);
    assert.deepEqual(w.tick(T(10, 55)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m2']);
    assert.deepEqual(adoptions(w), later ? ['er-pr50m2'] : []);
    assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply']);
  });
}

const releaseQuestion = w => w.edit(l => { Object.assign(l.rows[0], { status: 'queued', held: false }); });
const repliesToQuestion = w => w.pending().filter(e => e.type === 'owner-reply').map(e => e.detail);

for (const [n, target, first, during] of [
  [1, 'issue', true, true], [2, 'PR', true, true], [3, 'issue', true, false], [4, 'issue', false, true],
]) {
  test(`#296 AC-4 case ${n} lifting the ${target} hold reports only a new reply`, () => {
    const merge = target === 'PR';
    const w = merge ? world({ rows: [row(1, 41, { status: 'merging', pr: 50, session: 'er-pr50m' })] }) : asked();
    if (merge) {
      w.issues[41] = { pr: { number: 50, approved: true }, comments: [question41()] };
      w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50 });
    }
    const issue = w.issues[41];
    const held = merge ? issue.pr : issue;
    w.tick(T(10, 35));
    assert.equal(rowOf(w, 41)[1], questionDecision(question41()));
    if (first) issue.comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
    w.tick(T(10, 40));
    held.labels = ['hold'];
    w.tick(T(10, 45));
    if (during) issue.comments.push(ask('Use UTF-8.', new Date(T(10, 48)).toISOString()));
    w.tick(T(10, 50));
    assert.equal(repliesToQuestion(w).length, first ? 1 : 0);
    held.labels = [];
    const reply = `owner replied: ${questionDecision(question41())}`;
    for (const now of [T(10, 55), T(11)]) {
      w.tick(now);
      assert.deepEqual(rowOf(w, 41).slice(0, 2), ['owner', reply]);
      assert.deepEqual(repliesToQuestion(w), Array(first && during ? 2 : 1).fill(`#41: ${reply}`));
    }
  });
}

test('#296 AC-4 case 3 a deferred check cannot repeat a reply on later label releases', () => {
  const w = asked();
  w.tick(T(10, 35));
  const issue = w.issues[41];
  issue.labels = ['hold'];
  w.tick(T(10, 40));
  writeFileSync(join(w.dir, recheckName(question41().url)), question41().url);
  issue.comments.push(ask('Use CSV.', new Date(T(10, 43)).toISOString()));
  for (const minute of [45, 50, 55]) {
    issue.labels = [];
    w.tick(T(10, minute));
    assert.equal(repliesToQuestion(w).length, 1);
    issue.labels = ['hold'];
    w.tick(T(10, minute + 1));
  }
  issue.comments.push(ask('Use UTF-8.', new Date(T(10, 57)).toISOString()));
  issue.labels = [];
  w.tick(T(11));
  assert.equal(repliesToQuestion(w).length, 2);
});

test('#296 AC-4 a label release still announces the reply when a different question leaves Next', () => {
  const w = asked();
  w.tick(T(10, 35));
  const issue = w.issues[41];
  writeFileSync(join(w.dir, recheckName(question41().url)), question41().url);
  issue.comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
  w.tick(T(10, 40));
  assert.equal(repliesToQuestion(w).length, 1);
  const other = ask(question41().body, new Date(T(10, 42)).toISOString());
  issue.comments.push(other);
  w.tick(T(10, 45));
  issue.labels = ['hold'];
  issue.comments.pop();
  w.tick(T(10, 50));
  assert.equal(rowOf(w, 41)[1], questionDecision(other));
  issue.labels = [];
  w.tick(T(10, 55));
  assert.equal(repliesToQuestion(w).length, 2);
});

test('#296 AC-4 a deferred check still requeues the reply on release of a manual hold', () => {
  const w = transitionQuestion(mergeQuestion);
  w.unreadable.add(w.accts[1].dir);
  w.tick(T(10, 35));
  w.issues[41].comments.push(ask('Still working.', new Date(T(10, 38)).toISOString()));
  w.tick(T(10, 40));
  assert.equal(repliesToQuestion(w).length, 1);
  w.edit(l => { l.rows[0].held = true; });
  w.tick(T(10, 45));
  writeFileSync(join(w.dir, recheckName(question41().url)), question41().url);
  releaseQuestion(w);
  w.tick(T(10, 50));
  w.tick(T(10, 55));
  assert.equal(repliesToQuestion(w).length, 2);
});

for (const [n, scenario] of [[1, 'ends unseen'], [1, 'listed working first'], [2, 'no new comment']]) {
  test(`#292 AC-2 cases ${n} and 3 report a reply on release and merge on the next reset (${scenario})`, () => {
    const w = transitionQuestion(mergeQuestion);
    w.unreadable.add(w.accts[1].dir);
    w.tick(T(10, 35));
    w.issues[41].comments.push(ask('Still working.', new Date(T(10, 38)).toISOString()));
    w.tick(T(10, 40));
    const reply = `owner replied: ${questionDecision(question41())}`;
    assert.deepEqual(repliesToQuestion(w), [`#41: ${reply}`]);
    w.edit(l => { l.rows[0].held = true; });
    w.tick(T(10, 45));
    if (scenario !== 'ends unseen') {
      w.unreadable.clear();
      w.tick(T(10, 50));
    }
    w.set('er-pr50m', 'done');
    if (n === 1) w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 53)).toISOString()));
    w.unreadable.clear();
    w.tick(T(10, 55));
    assert.equal(rowOf(w, 41)[1], questionDecision(question41()));
    assert.equal(repliesToQuestion(w).length, 1);
    releaseQuestion(w);
    for (const minute of [56, 57]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.equal(rowOf(w, 41)[1], reply);
      assert.deepEqual(repliesToQuestion(w), Array(n === 1 ? 2 : 1).fill(`#41: ${reply}`));
    }
    w.edit(l => { l.rows[0].status = 'queued'; });
    assert.deepEqual(w.tick(T(10, 58)).launched, ['er-pr50m2']);
  });
}

for (const newer of [false, true]) {
  test(`#292 AC-2 release while the merge listing is unreadable ${newer ? 'reports a new reply' : 'does not repeat a reply'}`, () => {
    const w = transitionQuestion(mergeQuestion);
    w.unreadable.add(w.accts[1].dir);
    w.tick(T(10, 35));
    w.issues[41].comments.push(ask('Still working.', new Date(T(10, 38)).toISOString()));
    w.tick(T(10, 40));
    assert.equal(repliesToQuestion(w).length, 1);
    w.edit(l => { l.rows[0].held = true; });
    w.tick(T(10, 45));
    if (newer) w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 48)).toISOString()));
    releaseQuestion(w);
    for (const minute of [50, 55]) {
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.equal(rowOf(w, 41)[1], `owner replied: ${questionDecision(question41())}`);
      assert.equal(repliesToQuestion(w).length, newer ? 2 : 1);
    }
  });
}

test('#292 AC-2 releasing a closed issue with a deleted question still reports the closure', () => {
  const w = world({ rows: [row(1, 41, { status: 'owner', held: true, next: questionDecision(question41()) })] });
  w.issues[41] = { closed: 'NOT_PLANNED' };
  queueJudgment(w.dir, { type: 'issue-closed', task: 41, detail: 'Previously closed' }, T(10));
  releaseQuestion(w);
  w.tick(T(10, 55));
  assert.deepEqual(w.pending().map(e => e.type), ['issue-closed', 'issue-closed']);
});

test('#292 AC-2 an unheld row still announces a reply after the question becomes current again', () => {
  const w = asked();
  w.tick(T(10, 35));
  const reply = ask('Use CSV.', new Date(T(10, 38)).toISOString());
  w.issues[41].comments.push(reply);
  w.tick(T(10, 40));
  const other = ask(question41().body, new Date(T(10, 42)).toISOString());
  w.issues[41].comments.push(other);
  w.tick(T(10, 45));
  assert.equal(rowOf(w, 41)[1], questionDecision(other));
  w.issues[41].comments.pop();
  w.tick(T(10, 50));
  assert.equal(repliesToQuestion(w).length, 2);
});

// The recorded worker started at 10:00. The unrecorded one also started before Q (10:30).
function overlappingWorkers(target, { idle = false, newer = false, undated = false, other = false, state = 'done' } = {}) {
  const w = transitionQuestion(target, { reviewerAsked: !idle, state, competing: other });
  if (other) w.agent('er-pr51', { issue: 42, stage: 'review', pr: 51 });
  w.agents[w.accts[1].dir][0].startedAt = undated ? undefined : newer ? T(10, 20) : T(9, 55);
  return w;
}

for (const [n, previous, next] of [
  [1, mergeQuestion.previous, 'er-pr50m2'],
  [2, { stage: 'merge', name: 'er-pr50m2', pr: 50, status: 'merging' }, 'er-pr50m3'],
]) {
  test(`#292 AC-3 case ${n} release the recorded ${previous.stage} worker’s answer past an older ended merge`, () => {
    const w = overlappingWorkers({ ...mergeQuestion, previous });
    w.tick(T(10, 35));
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), previous.name]);
    w.edit(l => { l.rows[0].held = true; });
    w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
    w.tick(T(10, 40));
    releaseQuestion(w);
    assert.deepEqual(w.tick(T(10, 45)).launched, [next]);
    assert.deepEqual(repliesToQuestion(w), []);
  });
}

for (const [n, scenario, opts] of [
  [3, 'idle reviewer', { idle: true }], [3, 'earlier reviewer', { newer: true }],
  [3, 'another row’s reviewer', { idle: true, other: true }], [4, 'working merge', { state: 'working' }],
]) {
  test(`#292 AC-3 case ${n} keep the held question with a possible merge asker (${scenario})`, () => {
    const w = overlappingWorkers(mergeQuestion, opts);
    if (n === 4) w.unreadable.add(w.accts[1].dir); // The working merge first appears during the hold.
    w.tick(T(10, 35));
    w.unreadable.clear();
    w.edit(l => { l.rows[0].held = true; });
    w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
    w.tick(T(10, 40));
    assert.equal(rowOf(w, 41)[1], questionDecision(question41()));
    releaseQuestion(w);
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    const link = questionDecision(question41());
    assert.equal(rowOf(w, 41)[1], n === 3 ? `owner replied: ${link}` : link);
  });
}

for (const target of questionStages.slice(1)) {
  for (const [n, scenario, opts] of [
    [1, 'later', {}], [1, 'only dated', { undated: true }], [2, 'idle', { idle: true }], [2, 'earlier', { newer: true }],
    [2, 'earlier but adopted later', { newer: true, adopted: true }],
  ]) {
    test(`#292 AC-4 case ${n} interview after ${target.previous.stage} (${scenario} recorded worker) and ended ${target.stage}`, () => {
      const w = overlappingWorkers(target, opts);
      if (opts.adopted) {
        const [worker] = w.records;
        worker.listedStart = worker.startedAt;
        worker.startedAt = new Date(T(10, 25)).toISOString();
        writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
      }
      assert.deepEqual(w.tick(T(10, 35)).launched, []);
      assert.deepEqual(adoptions(w), []);
      const stage = n === 1 ? target.previous.stage : target.stage;
      checkInterviewStage(w, stage);
      answerAndCheckStage(w, stage);
    });
  }
}

for (const [n, state, judgments] of [
  [1, 'working', []], [1, 'blocked', []], [2, 'done', ['coordinator-refine']], [3, 'working', ['owner-question']],
]) {
  test(`#292 AC-5 case ${n} coordinator refinement with a native refiner (${state})`, () => {
    const w = unrecordedQuestion({ name: 'er-i41r', state });
    if (n !== 3) w.issues[41].comments = [];
    writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    assert.deepEqual(adoptions(w), n === 1 ? ['er-i41r'] : []);
    assert.equal(rowOf(w, 41)[2], n === 1 ? 'er-i41r' : null);
    assert.deepEqual(w.pending().map(e => e.type), judgments);
  });
}

function answeredRefiner(state, answer, other) {
  const w = unrecordedQuestion({ name: 'er-i41r', state, other });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  const issue = w.issues[41];
  if (answer === 'owner-interview') Object.assign(issue, { refined: true, verdict: 'owner' });
  w.tick(T(10, 35));
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
  if (answer === 'owner-interview') issue.comments[0].body += interviewAnswer('10:38');
  else issue.comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
  w.tick(T(10, 40));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question', answer]);
  return w;
}

function listedRefiner({ state = 'working', idle = false, verdict, delay } = {}) {
  const task = row(1, 41, { status: 'owner', next: questionDecision(question41()) });
  const rows = [task];
  if (delay === 'dependency') {
    task.deps = [42];
    rows.push(row(2, 42, { status: 'blocked' }));
  }
  if (delay === 'cap') rows.push(row(2, 42, { status: 'refining', session: 'er-i42r' }));
  const w = world({ rows, cap: delay === 'cap' ? 1 : 4 });
  if (delay === 'cap') w.agent('er-i42r', { stage: 'refine', issue: 42, state: 'working' });
  w.issues[41] = { refined: !!verdict, verdict, comments: [question41()] };
  w.agent('er-i41r', { state, status: idle ? 'idle' : undefined, record: false });
  w.agents[w.accts[0].dir].at(-1).startedAt = T(10, 20);
  return w;
}

function resetRecordedRefiner(verdict, attempt = 1) {
  const session = attempt === 2 ? 'er-i41r2' : 'er-i41r';
  const w = world({ rows: [row(1, 41, { status: 'owner', next: questionDecision(question41()), session })] });
  w.agent(session, { stage: 'refine', issue: 41, state: 'working', attempt });
  w.issues[41] = { refined: true, verdict, comments: [question41(), ask('Use CSV.', new Date(T(10, 37)).toISOString())] };
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 38)).toISOString();
  return w;
}

for (const [n, session, retry] of [[1, 'er-i41r2', 'er-i41r3'], [2, 'er-i41r2', null], [3, 'er-i41r', 'er-i41r2']]) {
  for (const verdict of ['owner', 'not-ready']) {
    test(`#298 AC-3 case ${n} reset counts ${session} as the first attempt after ${verdict}`, () => {
      const w = resetRecordedRefiner(verdict, n === 3 ? 1 : 2);
      if (!retry) writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
      assert.deepEqual(w.tick(T(10, 40)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['refining', '', session]);
      w.set(session, 'done');
      assert.deepEqual(w.tick(T(10, 45)).launched, retry ? [retry] : []);
      if (!retry) {
        assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'coordinator-refine']);
        return;
      }
      assert.deepEqual(rowOf(w, 41), ['refining', '', retry]);
      assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
      w.set(retry, 'done');
      assert.deepEqual(w.tick(T(10, 50)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['blocked', `refine failed 2 attempts (${retry})`, retry]);
      assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'stage-failed']);
    });
  }
}

test('#298 AC-3 case 4 no reset leaves attempt two at the limit', () => {
  const w = world({ rows: [row(1, 41, { status: 'refining', session: 'er-i41r2' })] });
  w.agent('er-i41r2', { stage: 'refine', issue: 41, state: 'working', attempt: 2 });
  w.tick(T(10, 40));
  w.set('er-i41r2', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.equal(w.status()[41], 'blocked');
  assert.deepEqual(w.pending().map(e => e.type), ['stage-failed']);
});

for (const [n, mode] of [[1, 'native'], [2, 'coordinator'], [3, 'paused']]) {
  for (const earlier of ['owner', 'none']) {
    test(`#298 AC-5 case ${n} ended refiner’s new not-ready counts (${mode}, earlier ${earlier})`, () => {
      const w = resetRecordedRefiner(earlier);
      w.issues[41].comments.push(verdict41('not-ready', T(10, 39)));
      if (earlier === 'none') {
        const node = w.targets[`${REPO}#41`] = issueNode(41, w.issues[41]);
        node.comments.nodes.splice(1, 1); // Keep the task but omit the initial verdict.
        node.comments.totalCount--;
      }
      w.set('er-i41r', 'done');
      if (mode === 'coordinator') writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: mode }));
      if (mode === 'paused') writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...w.ctx().settings, paused: true }));
      for (const now of [T(10, 40), T(10, 45)]) {
        assert.deepEqual(w.tick(now).launched, []);
        assert.deepEqual(rowOf(w, 41), ['blocked', 'refine: not ready', 'er-i41r']);
        assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'refine-not-ready']);
      }
    });
  }
}

test('#298 AC-5 case 1 an unreadable listing cannot set aside a new not-ready', () => {
  const w = resetRecordedRefiner('owner');
  w.issues[41].comments.push(verdict41('not-ready', T(10, 39)));
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(w.status()[41], 'blocked');
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'refine-not-ready']);
});

test('#298 AC-5 case 1 the new not-ready of an ended refiner without a record counts', () => {
  const w = listedRefiner({ verdict: 'owner' });
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 38)).toISOString();
  w.issues[41].comments.push(verdict41('not-ready', T(10, 39)));
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(rowOf(w, 41).slice(0, 2), ['blocked', 'refine: not ready']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'refine-not-ready']);
});

for (const [state, attempt, session] of [['working', 1, 'er-i41r'], ['working', 2, 'er-i41r2'], ['blocked', 1, 'er-i41r']]) {
  test(`#298 AC-5 case 4 recorded ${state} ${session} defers a new not-ready until done`, () => {
    const w = resetRecordedRefiner('owner', attempt);
    w.set(session, state);
    w.issues[41].comments.push(verdict41('not-ready', T(10, 39)));
    const pending = state === 'blocked' ? ['owner-reply', 'session-blocked'] : ['owner-reply'];
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.deepEqual(rowOf(w, 41), state === 'blocked' ? ['blocked', `${session} needs input`, session] : ['refining', '', session]);
    assert.deepEqual(w.pending().map(e => e.type), pending);
    assert.equal(w.sessions()[0].attempt, 1);
    w.set(session, 'done');
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['blocked', 'refine: not ready', session]);
    assert.deepEqual(w.pending().map(e => e.type), [...pending, 'refine-not-ready']);
  });
}

test('#298 AC-5 case 4 in v=2 a listed refiner in the second checkout defers its new not-ready until done', () => {
  const comments = [question41(), ask('Use CSV.', new Date(T(10, 37)).toISOString()), verdict41('not-ready', T(10, 39))]
    .map(c => ({ ...c, url: c.url.replace(REPO, LIB) }));
  const next = `[decision on ${lib(41)}](${comments[0].url})`;
  const w = v2world([row2(1, LIB, 41, { status: 'owner', next })]);
  w.issues[lib(41)] = { refined: true, verdict: 'owner', comments };
  w.agent('el-i41r', { repo: LIB, state: 'working', record: false });
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 38)).toISOString();
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['refining', '', 'el-i41r']);
  assert.deepEqual(adoptions(w), ['el-i41r']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
  w.set('el-i41r', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['blocked', 'refine: not ready', 'el-i41r']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'refine-not-ready']);
});

test('#298 AC-5 case 4 a listed blocked refiner is adopted before its new not-ready counts', () => {
  const w = listedRefiner({ verdict: 'owner', state: 'blocked' });
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 38)).toISOString();
  w.issues[41].comments.push(verdict41('not-ready', T(10, 39)));
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(adoptions(w), ['er-i41r']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
  w.set('er-i41r', 'done');
  w.tick(T(10, 45));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'refine-not-ready']);
});

for (const [n, verdict, minute, launch] of [
  [5, 'not-ready', 37, 'er-i41r2'], [5, 'not-ready', 38, 'er-i41r2'],
  [7, 'owner', 39, 'er-i41r2'], [7, 'ready', 39, 'er-i41a'],
]) {
  test(`#298 AC-5 case ${n} ended refiner’s ${verdict} at 10:${minute} leads to ${launch}`, () => {
    const w = resetRecordedRefiner('owner');
    w.issues[41].comments.push(verdict41(verdict, T(10, minute)));
    w.set('er-i41r', 'done');
    assert.deepEqual(w.tick(T(10, 40)).launched, [launch]);
    assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
  });
}

test('#298 AC-5 case 6 a question after reset takes precedence over not-ready', () => {
  const w = resetRecordedRefiner('owner');
  const question = ask(question41().body, new Date(T(10, 40)).toISOString());
  w.issues[41].comments.push(verdict41('not-ready', T(10, 39)), question);
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question), 'er-i41r']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'owner-question']);
});

for (const action of ['owner-reply', 'owner-interview', 'reset']) {
  test(`#296 AC-2 case 1 ${action} requests coordinator refinement past an idle refiner`, () => {
    const reset = action === 'reset';
    const w = reset ? listedRefiner() : answeredRefiner('working', action);
    if (reset) {
      writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
      releaseQuestion(w);
    }
    w.agents[w.accts[0].dir][0].status = 'idle';
    let claims = 0;
    const claimPickup = action === 'owner-interview' ? () => { claims++; } : null;
    const result = reset ? w.tick(T(10, 45)) : tick({ ...w.ctx(T(10, 45)), refine: 41, claimPickup });
    assert.equal(claims, claimPickup ? 1 : 0);
    assert.deepEqual(result.launched, []);
    const requests = () => w.pending().filter(e => e.type === 'coordinator-refine');
    assert.equal(requests().length, 1);
    assert.deepEqual(rowOf(w, 41), ['refining', `awaiting coordinator refinement requested ${requests()[0].at}`, null]);
    w.tick(T(10, 50));
    assert.equal(requests().length, 1);
    assert.deepEqual(adoptions(w), []);
    assert.ok(!w.claudeCalls.some(c => c.args[0] === 'stop'));
  });
}

test('#296 AC-2 case 2 reset launches native refinement past an idle refiner', () => {
  const w = listedRefiner({ idle: true });
  releaseQuestion(w);
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-i41r2']);
  assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r2']);
  assert.deepEqual(adoptions(w), []);
  assert.ok(!w.claudeCalls.some(c => c.args[0] === 'stop'));
});

for (const state of ['working', 'blocked']) {
  test(`#296 AC-2 case 3 reset adopts a ${state} refiner before requesting coordinator refinement`, () => {
    const w = listedRefiner({ state, idle: state === 'blocked' });
    writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
    releaseQuestion(w);
    w.tick(T(10, 45));
    assert.deepEqual(adoptions(w), ['er-i41r']);
    assert.ok(!w.pending().some(e => e.type === 'coordinator-refine'));
  });
}

test('#296 AC-2 an idle worker of another stage is still adopted', () => {
  const w = world({ rows: [row(1, 41)] });
  w.issues[41] = { pr: { number: 50 } };
  w.agent('er-pr50', { state: 'working', status: 'idle', record: false });
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(adoptions(w), ['er-pr50']);
});

test('#296 AC-2 case 4 an open question still adopts the idle native refiner that asked', () => {
  const w = listedRefiner({ idle: true });
  w.tick(T(10, 35));
  assert.deepEqual(adoptions(w), ['er-i41r']);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-i41r']);
});

test('#296 AC-2 an idle refiner does not hide a later working refiner after a launch error', () => {
  const w = listedRefiner({ idle: true });
  releaseQuestion(w);
  w.launchFails = true;
  assert.ok(w.tick(T(10, 40)).events.some(e => e.type === 'launch-failed' && e.session === 'er-i41r2'));
  w.launchFails = false;
  w.agent('er-i41r2', { state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(adoptions(w), ['er-i41r2']);
});

test('#296 AC-5 a verdict tied with the reset marks only the live refiner', () => {
  const w = listedRefiner({ verdict: 'owner' });
  w.agent('er-i41r2', { issue: 41, stage: 'refine', state: 'stopped' });
  w.agent('er-i41a', { issue: 41, stage: 'implement', state: 'working' });
  w.tick(T(10, 35));
  w.issues[41].comments.push(verdict41('owner', T(10, 38)));
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 38)).toISOString();
  w.tick(T(10, 40));
  assert.deepEqual(w.sessions().filter(r => r.launchVerdict).map(r => r.name), ['er-i41r']);
});

test('#296 AC-5 a ready verdict at reset still starts implementation', () => {
  const w = listedRefiner({ verdict: 'owner' });
  w.tick(T(10, 35));
  w.issues[41].comments.push(verdict41('ready', T(10, 37)));
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 38)).toISOString();
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-i41a']);
  assert.equal(w.sessions()[0].launchVerdict, undefined);
});

test('#296 AC-5 a reset cannot set a launch verdict on an adopted reviewer', () => {
  const w = listedRefiner({ verdict: 'owner' });
  w.issues[41].pr = { number: 50 };
  w.agent('er-pr50', { state: 'working', record: false });
  releaseQuestion(w);
  w.tick(T(10, 40));
  assert.deepEqual(adoptions(w), ['er-pr50']);
  assert.equal(w.sessions()[0].launchVerdict, undefined);
});

test('#296 AC-5 a new question after reset keeps the asker separate from the new refinement', () => {
  const w = listedRefiner({ verdict: 'owner' });
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 38)).toISOString();
  const second = ask(question41().body, new Date(T(10, 39)).toISOString());
  w.issues[41].comments.push(second);
  w.tick(T(10, 40));
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(second), 'er-i41r']);
  assert.equal(w.sessions()[0].launchVerdict, undefined);
});

for (const [when, minute, coordinator] of [
  ['before', 39], ['on', 39], ['on', 39, true], ['pause', 39], ['pause', 39, true],
  ['cap', 43], ['dependency', 39], ['unreadable account', 43],
]) {
  const timing = ['before', 'on'].includes(when) ? `${when} the reset tick` : `after a delay (${when})`;
  test(`#296 AC-5 case 2 adoption ${timing} keeps the 10:${minute} verdict (${coordinator ? 'coordinator' : 'native'})`, () => {
    const w = listedRefiner({ verdict: 'not-ready', delay: when });
    if (coordinator) writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
    if (when === 'before') w.tick(T(10, 35));
    w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
    releaseQuestion(w);
    w.editedAt = new Date(T(10, 38)).toISOString();
    const fresh = verdict41('not-ready', T(10, minute));
    if (minute < 40) w.issues[41].comments.push(fresh);
    if (when === 'unreadable account') w.unreadable.add(w.accts[0].dir);
    if (when === 'pause') writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...w.ctx().settings, paused: true }));
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.equal(w.editedAt, new Date(T(10, 40)).toISOString());
    if (minute < 40) assert.equal(w.loop().resetVerdicts?.[REPO + '#41'], undefined);
    if (minute > 40) w.issues[41].comments.push(fresh);
    if (!['before', 'on'].includes(when)) {
      assert.deepEqual(adoptions(w), []);
      w.unreadable.clear();
      if (when === 'pause') writeFileSync(join(w.dir, 'settings.json'), JSON.stringify({ ...w.ctx().settings, paused: false }));
      if (when === 'cap') w.set('er-i42r', 'done');
      if (when === 'dependency' || when === 'cap') w.issues[42] = { closed: 'COMPLETED', pr: { number: 51, merged: true } };
      assert.deepEqual(w.tick(T(10, 45)).launched, []);
    }
    assert.deepEqual(adoptions(w), ['er-i41r']);
    if (minute < 40) assert.equal(w.sessions().find(r => r.issue === 41).launchVerdict, undefined);
    assert.equal(w.loop().resetVerdicts?.[REPO + '#41'], undefined);
    w.set('er-i41r', 'done');
    for (const now of [T(10, 50), T(10, 55)]) {
      assert.deepEqual(w.tick(now).launched, []);
      assert.equal(w.status()[41], 'blocked');
      assert.deepEqual(w.pending().filter(e => e.task === 41).map(e => e.type), ['owner-reply', 'refine-not-ready']);
    }
  });
}

for (const owner of ['native', 'coordinator']) {
  test(`#296 AC-5 a failed first launch without a reset keeps its verdict on ${owner} adoption`, () => {
    const w = world({ rows: [row(1, 41)] });
    w.launchFails = true;
    assert.ok(w.tick(T(10, 35)).events.some(e => e.type === 'launch-failed' && e.session === 'er-i41r'));
    w.launchFails = false;
    if (owner === 'coordinator') writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: owner }));
    w.agent('er-i41r', { state: 'working', record: false });
    w.issues[41] = { refined: true, comments: [verdict41('not-ready', T(10, 39))] };
    w.editedAt = new Date(T(10, 40)).toISOString();
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(adoptions(w), ['er-i41r']);
    w.set('er-i41r', 'done');
    assert.deepEqual(w.tick(T(10, 50)).launched, []);
    assert.equal(w.status()[41], 'blocked');
    assert.deepEqual(w.pending().map(e => e.type), ['refine-not-ready']);
  });
}

for (const when of ['before', 'on']) {
  for (const [n, verdict, fresh, next, status] of [
    [1, 'owner', null, 'er-i41r2', 'refining'], [1, 'not-ready', null, 'er-i41r2', 'refining'],
    [2, 'not-ready', 'not-ready', null, 'blocked'], [2, 'owner', 'ready', 'er-i41a', 'implementing'],
    [3, null, null, 'er-i41r2', 'refining'],
  ]) {
    test(`#296 AC-5 case ${n} adopted ${when} reset with ${verdict}, new verdict ${fresh}`, () => {
      const w = listedRefiner({ verdict });
      if (when === 'before') w.tick(T(10, 35));
      assert.deepEqual(adoptions(w), when === 'before' ? ['er-i41r'] : []);
      w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
      releaseQuestion(w);
      assert.deepEqual(w.tick(T(10, 40)).launched, []);
      assert.deepEqual(adoptions(w), ['er-i41r']);
      assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r']);
      if (fresh) w.issues[41].comments.push(verdict41(fresh, T(10, 43)));
      w.set('er-i41r', 'done');
      assert.deepEqual(w.tick(T(10, 45)).launched, next ? [next] : []);
      assert.equal(w.status()[41], status);
      assert.deepEqual(w.tick(T(10, 50)).launched, []);
      assert.equal(w.status()[41], status);
      assert.deepEqual(w.pending().map(e => e.type), fresh === 'not-ready' ? ['owner-reply', 'refine-not-ready'] : ['owner-reply']);
    });
  }
}

for (const verdict of ['owner', 'not-ready']) {
  test(`#296 AC-5 case 1 adopted once a pause ends after the reset, with ${verdict}`, () => {
    const w = listedRefiner({ verdict });
    w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
    releaseQuestion(w);
    const paused = w.ctx(T(10, 40));
    tick({ ...paused, settings: { ...paused.settings, paused: true } });
    assert.deepEqual(adoptions(w), []);
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.deepEqual(adoptions(w), ['er-i41r']);
    w.set('er-i41r', 'done');
    assert.deepEqual(w.tick(T(10, 50)).launched, ['er-i41r2']);
    assert.equal(w.status()[41], 'refining');
    assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
  });
}

for (const owner of ['native', 'coordinator']) {
  test(`#296 AC-5 releasing a hold on an answered row keeps the answer under ${owner} refinement`, () => {
    const w = world({ rows: [row(1, 41, { status: 'owner', next: questionDecision(question41()) })] });
    if (owner === 'coordinator') writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: owner }));
    w.issues[41] = { refined: true, comments: [question41(), verdict41('owner', T(10, 31)), ask('Use CSV.', new Date(T(10, 33)).toISOString())] };
    w.tick(T(10, 35));
    assert.equal(rowOf(w, 41)[1], `owner replied: ${questionDecision(question41())}`);
    w.edit(l => { l.rows[0].status = 'hold'; });
    w.tick(T(10, 40));
    w.agent('er-i41r', { state: 'working', record: false });
    w.agents[w.accts[0].dir][0].startedAt = T(10, 20);
    releaseQuestion(w);
    w.editedAt = new Date(T(10, 43)).toISOString();
    w.tick(T(10, 45));
    assert.deepEqual(adoptions(w), ['er-i41r']);
    w.set('er-i41r', 'done');
    assert.deepEqual(w.tick(T(10, 50)).launched, owner === 'native' ? ['er-i41r2'] : []);
    assert.deepEqual(w.tick(T(10, 55)).launched, []);
    assert.equal(w.status()[41], 'refining');
    assert.deepEqual(w.pending().map(e => e.type), owner === 'native' ? ['owner-reply'] : ['owner-reply', 'coordinator-refine']);
  });
}

test('#296 AC-5 releasing a hold back to the question leaves the asking refiner without a launch verdict', () => {
  const w = listedRefiner({ verdict: 'owner' });
  w.tick(T(10, 35));
  w.edit(l => { l.rows[0].held = true; });
  w.tick(T(10, 40));
  releaseQuestion(w);
  w.tick(T(10, 45));
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-i41r']);
  assert.equal(w.sessions()[0].launchVerdict, undefined);
  assert.equal(w.loop().resetVerdicts?.[REPO + '#41'], undefined);
});

test('#296 AC-5 a second reset on release replaces the live refiner’s first launch verdict', () => {
  const w = listedRefiner({ verdict: 'owner' });
  releaseQuestion(w);
  w.tick(T(10, 35));
  assert.deepEqual(adoptions(w), ['er-i41r']);
  w.edit(l => { l.rows[0].status = 'hold'; });
  w.tick(T(10, 40));
  w.issues[41].comments.push(verdict41('not-ready', T(10, 42)));
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 43)).toISOString();
  w.tick(T(10, 45));
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(10, 50)).launched, ['er-i41r2']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
});

test('#296 AC-5 a second reset after a hold updates a pending coordinator baseline before adoption', () => {
  const w = listedRefiner({ verdict: 'owner' });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 34)).toISOString();
  pausedTick(w, T(10, 35));
  w.edit(l => { l.rows[0].status = 'hold'; });
  w.tick(T(10, 40));
  assert.equal(w.status()[41], 'hold');
  w.issues[41].comments.push(verdict41('not-ready', T(10, 42)));
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 43)).toISOString();
  w.tick(T(10, 45));
  assert.deepEqual(adoptions(w), ['er-i41r']);
  w.set('er-i41r', 'done');
  for (const at of [T(10, 50), T(10, 55)]) {
    w.tick(at);
    assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'coordinator-refine']);
  }
});

for (const [when, minute, result] of [['before', 19, 'coordinator-refine'], ['at', 20, 'refine-not-ready']]) {
  test(`#296 AC-5 coordinator adoption without a reset handles a verdict ${when} the listed start`, () => {
    const w = world({ rows: [row(1, 41)] });
    writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
    w.agent('er-i41r', { state: 'working', record: false });
    w.agents[w.accts[0].dir][0].startedAt = T(10, 20);
    w.issues[41] = { refined: true, comments: [verdict41('not-ready', T(10, minute))] };
    w.tick(T(10, 35));
    assert.deepEqual(adoptions(w), ['er-i41r']);
    w.set('er-i41r', 'done');
    for (const at of [T(10, 40), T(10, 45)]) {
      w.tick(at);
      assert.deepEqual(w.pending().map(e => e.type), [result]);
    }
  });
}

for (const state of ['blocked', 'idle']) {
  test(`#296 AC-5 the replaced verdict cannot finish a refiner that becomes ${state} after reset`, () => {
    const w = listedRefiner({ verdict: 'owner' });
    w.tick(T(10, 35));
    w.issues[41].comments.push(verdict41('owner', T(10, 36)), ask('Use CSV.', new Date(T(10, 38)).toISOString()));
    releaseQuestion(w);
    w.editedAt = new Date(T(10, 39)).toISOString();
    w.tick(T(10, 40));
    if (state === 'idle') w.agents[w.accts[0].dir][0].status = 'idle';
    else w.set('er-i41r', 'blocked');
    for (const now of [T(10, 45), T(10, 50)]) {
      const result = w.tick(now);
      assert.deepEqual([result.launched, result.stopped], [[], []]);
      assert.equal(w.status()[41], state === 'idle' ? 'refining' : 'blocked');
      assert.deepEqual(w.pending().map(e => e.type), state === 'idle' ? ['owner-reply'] : ['owner-reply', 'session-blocked']);
    }
    if (state === 'blocked') w.issues[41].pr = { number: 50 };
    else w.issues[41].comments.push(verdict41('not-ready', T(10, 53)));
    const done = w.tick(T(10, 55));
    assert.deepEqual(done.stopped, ['er-i41r']);
    assert.deepEqual(done.launched, state === 'blocked' ? ['er-pr50'] : []);
    assert.equal(w.pending().at(-1).type, state === 'blocked' ? 'session-blocked' : 'refine-not-ready');
  });
}

test('#296 AC-5 an interrupted ledger write preserves the reset key until adoption', () => {
  const w = listedRefiner({ verdict: 'owner' });
  releaseQuestion(w);
  w.onRead = n => { if (n === 2) throw new Error('interrupted before ledger write'); };
  assert.throws(() => pausedTick(w, T(10, 35)), /interrupted before ledger write/);
  assert.ok(existsSync(join(w.dir, 'ledger.next.md')));
  w.onRead = null;
  w.tick(T(10, 40));
  assert.deepEqual(adoptions(w), ['er-i41r']);
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-i41r2']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
});

test('#296 AC-5 a missing verdict at adoption cannot erase the pending coordinator baseline', () => {
  const w = world({ rows: [row(1, 41)] });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.issues[41] = { refined: true, verdict: 'not-ready' };
  pausedTick(w, T(10, 30));
  w.issues[41].refined = false;
  w.agent('er-i41r', { state: 'working', record: false });
  w.agents[w.accts[0].dir][0].startedAt = T(10, 20);
  w.tick(T(10, 35));
  assert.deepEqual(adoptions(w), ['er-i41r']);
  w.issues[41].refined = true;
  w.set('er-i41r', 'done');
  w.tick(T(10, 40));
  assert.deepEqual(w.pending().map(e => e.type), ['coordinator-refine']);
});

test('#296 AC-5 an interrupted second reset saves the adopted coordinator refiner’s updated baseline', () => {
  const w = listedRefiner({ verdict: 'owner' });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  releaseQuestion(w);
  w.tick(T(10, 35));
  w.set('er-i41r', 'blocked');
  w.tick(T(10, 40));
  assert.equal(rowOf(w, 41)[1], 'er-i41r needs input');
  w.issues[41].comments.push(verdict41('not-ready', T(10, 42)));
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 43)).toISOString();
  w.set('er-i41r', 'working');
  const interrupt = w.reads + 2;
  w.onRead = n => { if (n === interrupt) throw new Error('interrupted before ledger write'); };
  assert.throws(() => w.tick(T(10, 45)), /interrupted before ledger write/);
  w.onRead = null;
  w.set('er-i41r', 'done');
  w.tick(T(10, 50));
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'session-blocked', 'owner-reply', 'coordinator-refine']);
});

test('#296 AC-5 a failed stop before reset leaves one input judgment until the refiner repeats its verdict', () => {
  const w = listedRefiner({ verdict: 'not-ready' });
  w.tick(T(10, 35));
  w.issues[41].comments.push(verdict41('not-ready', T(10, 36)));
  w.set('er-i41r', 'blocked');
  w.stopFails = true;
  assert.ok(w.tick(T(10, 40)).events.some(e => e.type === 'stop-failed'));
  w.stopFails = false;
  w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 42)).toISOString()));
  releaseQuestion(w);
  w.editedAt = new Date(T(10, 43)).toISOString();
  for (const at of [T(10, 45), T(10, 50)]) {
    assert.deepEqual(w.tick(at).stopped, []);
    assert.equal(rowOf(w, 41)[1], 'er-i41r needs input');
    assert.equal(w.pending().filter(e => e.type === 'session-blocked').length, 1);
  }
  w.issues[41].comments.push(verdict41('not-ready', T(10, 53)));
  assert.deepEqual(w.tick(T(10, 55)).stopped, ['er-i41r']);
  assert.equal(w.pending().at(-1).type, 'refine-not-ready');
});

for (const state of ['working', 'blocked']) {
  for (const answer of ['owner-reply', 'owner-interview']) {
    test(`#292 AC-5 coordinator pickup of ${answer} waits for the ${state} refiner and keeps the answer`, () => {
      const w = answeredRefiner(state, answer);
      const interview = answer === 'owner-interview';
      let claims = 0;
      const pickup = tick({ ...w.ctx(T(10, 45)), refine: 41, claimPickup: interview ? () => { claims++; } : null });
      assert.deepEqual(pickup.launched, []);
      assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r']);
      assert.equal(claims, interview ? 1 : 0);
      for (const minute of [50, 55]) assert.deepEqual(w.tick(T(10, minute)).launched, []);
      const expected = ['owner-question', answer];
      if (state === 'blocked') expected.push('session-blocked');
      assert.deepEqual(w.pending().map(e => e.type), expected);
      w.set('er-i41r', 'done');
      for (const minute of [0, 5]) {
        assert.deepEqual(w.tick(T(11, minute)).launched, []);
        assert.equal(w.status()[41], 'refining');
        assert.deepEqual(w.pending().map(e => e.type), [...expected, 'coordinator-refine']);
        assert.equal(w.pending().at(-1).detail.question, question41().url);
      }
      w.issues[41].refined = true;
      w.issues[41].comments.push(verdict41('ready', T(11, 8)));
      assert.deepEqual(w.tick(T(11, 10)).launched, ['er-i41a']);
    });
  }

  test(`#292 AC-5 a new verdict from the ${state} refiner settles pickup without a second refinement`, () => {
    const w = answeredRefiner(state, 'owner-reply');
    tick({ ...w.ctx(T(10, 45)), refine: 41, claimPickup: null });
    w.tick(T(10, 50));
    w.issues[41].refined = true;
    w.issues[41].comments.push(verdict41('ready', T(10, 53)));
    w.set('er-i41r', 'done');
    assert.deepEqual(w.tick(T(10, 55)).launched, ['er-i41a']);
    assert.deepEqual(w.tick(T(11)).launched, []);
    assert.ok(!w.pending().some(e => e.type === 'coordinator-refine'));
  });
}

for (const [state, answer, result, next] of [
  ['working', 'owner-reply', 'ready verdict', 'er-i41a'], ['blocked', 'owner-interview', 'task PR', 'er-pr50'],
]) {
  test(`#292 AC-5 after ${answer} pickup a ${result} from the ${state} refiner survives a deferred launch`, () => {
    const w = answeredRefiner(state, answer);
    tick({ ...w.ctx(T(10, 45)), refine: 41, claimPickup: answer === 'owner-interview' ? () => {} : null });
    w.tick(T(10, 50));
    if (result === 'task PR') w.issues[41].pr = { number: 50 };
    else {
      w.issues[41].refined = true;
      w.issues[41].comments.push(verdict41('ready', T(10, 53)));
    }
    w.set('er-i41r', 'done');
    assert.deepEqual(pausedTick(w, T(10, 55)).launched, []);
    assert.deepEqual(w.tick(T(11)).launched, [next]);
    assert.deepEqual(w.tick(T(11, 5)).launched, []);
    assert.equal(rowOf(w, 41)[2], next);
  });
}

test('#292 AC-5 after pickup the reply to the refiner’s second question is announced once', () => {
  const w = answeredRefiner('working', 'owner-interview');
  tick({ ...w.ctx(T(10, 45)), refine: 41, claimPickup: () => {} });
  const second = ask(question41().body, new Date(T(10, 48)).toISOString());
  w.issues[41].comments.push(second);
  w.set('er-i41r', 'done');
  w.tick(T(10, 50));
  assert.equal(rowOf(w, 41)[1], questionDecision(second));
  w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 53)).toISOString()));
  for (const at of [T(10, 55), T(11)]) {
    w.tick(at);
    assert.deepEqual(repliesToQuestion(w), [`#41: owner replied: ${questionDecision(second)}`]);
  }
});

test('#292 AC-5 an interrupted pickup leaves another worker’s input wait intact', () => {
  const w = world({ rows: [row(1, 41, inputWait)] });
  w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'done' });
  w.agent('er-i41r', { state: 'working', record: false });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  const temp = join(w.dir, `ledger.next.md.${process.pid}.tmp`);
  mkdirSync(temp);
  assert.throws(() => tick({ ...w.ctx(T(10, 45)), refine: 41 }), { code: 'EISDIR' });
  rmSync(temp, { recursive: true });
  w.tick(T(10, 50));
  assert.deepEqual(rowOf(w, 41), ['blocked', 'er-i41a needs input', 'er-i41a']);
});

test('#292 AC-5 a new input wait after a deferred coordinator request belongs to the resumed refiner', () => {
  const w = answeredRefiner('working', 'owner-interview');
  tick({ ...w.ctx(T(10, 45)), refine: 41, claimPickup: () => {} });
  w.set('er-i41r', 'done');
  pausedTick(w, T(10, 50));
  w.set('er-i41r', 'blocked');
  w.tick(T(10, 55));
  assert.equal(w.pending().at(-1).type, 'session-blocked');
  w.set('er-i41r', 'done');
  w.tick(T(11));
  assert.deepEqual(rowOf(w, 41), ['blocked', 'er-i41r needs input', 'er-i41r']);
});

function notReadyWithoutQuestion(state) {
  const w = world({ rows: [row(1, 41, { status: 'refining' })] });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.issues[41] = { refined: true, comments: [verdict41('not-ready', T(10, 30))] };
  w.tick(T(10, 35));
  assert.equal(rowOf(w, 41)[1], 'refine: not ready');
  if (state) {
    w.agent('er-i41r', { state, record: false });
    w.agents[w.accts[0].dir][0].startedAt = T(10, 20);
  }
  return w;
}

function checkQueuedRefinement(w, question, ...afterReset) {
  const expected = [...w.pending().map(e => e.type), 'owner-reply', ...afterReset];
  releaseQuestion(w);
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r']);
  assert.deepEqual(w.tick(T(10, 50)).launched, []);
  assert.deepEqual(w.pending().map(e => e.type), expected);
  w.set('er-i41r', 'done');
  for (const at of [T(10, 55), T(11)]) {
    assert.deepEqual(w.tick(at).launched, []);
    assert.deepEqual(rowOf(w, 41), ['refining', 'awaiting coordinator refinement requested 2026-11-19T10:55:00.000Z', null]);
    assert.deepEqual(w.pending().map(e => e.type), [...expected, 'coordinator-refine']);
    assert.equal(w.pending().at(-1).detail.question, question);
  }
}

test('#292 AC-5 a queued reset retries refinement once when the working refiner leaves not-ready unchanged', () => {
  checkQueuedRefinement(notReadyWithoutQuestion('working'), null);
});

test('#292 AC-5 a queued reset after an owner verdict keeps the answer when the working refiner ends', () => {
  const w = unrecordedQuestion({ name: 'er-i41r' });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.issues[41].refined = true;
  w.issues[41].comments.push(verdict41('owner', T(10, 31)));
  w.tick(T(10, 35));
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
  w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
  checkQueuedRefinement(w, question41().url);
});

test('#292 AC-5 a queued reset ends the input wait and requests refinement once after the blocked refiner ends', () => {
  const w = answeredRefiner('blocked', 'owner-reply');
  checkQueuedRefinement(w, question41().url, 'session-blocked');
});

for (const state of ['working', 'blocked']) {
  test(`#292 AC-5 pickup without a question waits for the ${state} refiner then requests refinement once`, () => {
    const w = notReadyWithoutQuestion(state);
    tick({ ...w.ctx(T(10, 40)), refine: 41 });
    for (const minute of [45, 50]) w.tick(T(10, minute));
    const expected = ['refine-not-ready'];
    if (state === 'blocked') expected.push('session-blocked');
    assert.deepEqual(w.pending().map(e => e.type), expected);
    assert.equal(w.sessions()[0].resetQuestion, undefined);
    w.set('er-i41r', 'done');
    for (const at of [T(10, 55), T(11)]) {
      w.tick(at);
      assert.deepEqual(w.pending().map(e => e.type), [...expected, 'coordinator-refine']);
      assert.equal(w.pending().at(-1).detail.question, null);
    }
  });
}

test('#292 AC-5 pickup without a question or listed refiner requests coordinator refinement immediately', () => {
  const w = notReadyWithoutQuestion();
  tick({ ...w.ctx(T(10, 40)), refine: 41 });
  assert.deepEqual(w.pending().map(e => e.type), ['refine-not-ready', 'coordinator-refine']);
  w.tick(T(10, 45));
  assert.deepEqual(w.pending().map(e => e.type), ['refine-not-ready', 'coordinator-refine']);
});

test('#292 AC-5 a repeated refinement request after a ready verdict adopts the listed implementer', () => {
  const w = notReadyWithoutQuestion();
  tick({ ...w.ctx(T(10, 40)), refine: 41 });
  w.issues[41].comments.push(verdict41('ready', T(10, 43)));
  w.agent('er-i41a', { state: 'working', record: false });
  assert.deepEqual(tick({ ...w.ctx(T(10, 45)), refine: 41 }).launched, []);
  assert.deepEqual(rowOf(w, 41), ['implementing', '', 'er-i41a']);
  assert.deepEqual(w.pending().map(e => e.type), ['refine-not-ready', 'coordinator-refine']);
});

test('#292 AC-5 a refused interview pickup leaves the question open beside a listed refiner', () => {
  const w = answeredRefiner('working', 'owner-interview');
  const claimPickup = () => { throw new Error('decision-deferred'); };
  assert.throws(() => tick({ ...w.ctx(T(10, 45)), refine: 41, claimPickup }), /decision-deferred/);
  w.tick(T(10, 50));
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
  assert.deepEqual(adoptions(w), []);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-interview']);
});

test('#292 AC-5 an interview claim applies only to its own row during coordinator refinement', () => {
  const w = answeredRefiner('working', 'owner-interview', [row(2, 42, { status: 'blocked' })]);
  w.edit(l => { l.rows[1].status = 'queued'; });
  let claims = 0;
  tick({ ...w.ctx(T(10, 45)), refine: 41, claimPickup: () => { claims++; } });
  assert.equal(claims, 1);
  assert.deepEqual(w.pending().filter(e => e.type === 'coordinator-refine').map(e => e.task), [42]);
});

function checkAdoptedReady(w, expected) {
  assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r']);
  w.tick(T(10, 50));
  w.issues[41].refined = true;
  w.issues[41].comments.push(verdict41('ready', T(10, 53)));
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(10, 55)).launched, ['er-i41a']);
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question', 'owner-reply', ...expected]);
}

test('#292 AC-5 a reply pickup delayed by a failed label read keeps the answer through adoption and a ready verdict', () => {
  const w = answeredRefiner('blocked', 'owner-reply');
  w.onLabels = () => ({ code: 1, stderr: 'unavailable' });
  assert.equal(tick({ ...w.ctx(T(10, 42)), refine: 41 }).githubDown, true);
  assert.deepEqual(adoptions(w), []);
  w.onLabels = null;
  w.tick(T(10, 45));
  checkAdoptedReady(w, ['session-blocked']);
});

function takeoverWithRefiner(refineOwner, w = answeredRefiner('working', 'owner-reply')) {
  w.unreadable.add(w.accts[0].dir);
  tick({ ...w.ctx(T(10, 42)), refine: 41 });
  assert.equal(w.pending().at(-1).type, 'coordinator-refine');
  assert.equal(w.pending().at(-1).detail.question, question41().url);
  w.unreadable.clear();
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner, selection: 'next' }));
  return w;
}

test('#292 AC-5 coordinator takeover adopts the newly listed refiner and keeps the answer through a ready verdict', () => {
  const w = takeoverWithRefiner('coordinator');
  reconcile(w.ctx(T(10, 45)));
  checkAdoptedReady(w, ['coordinator-refine']);
});

test('#292 AC-5 native takeover adopts the listed refiner without claiming coordinator pickup', () => {
  const w = takeoverWithRefiner('native');
  reconcile(w.ctx(T(10, 45)));
  assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r']);
  w.tick(T(10, 50));
  assert.equal(w.loop().refineWaits[REPO + '#41'], undefined);
});

test('#292 AC-5 an explicit request during native takeover still picks up the pending answer', () => {
  const w = takeoverWithRefiner('native');
  tick({ ...w.ctx(T(10, 45)), refine: 41 });
  checkAdoptedReady(w, ['coordinator-refine']);
});

test('#292 AC-5 an explicit request during native takeover claims only its own row', () => {
  const w = answeredRefiner('working', 'owner-reply', [row(2, 42, { status: 'blocked' })]);
  tick({ ...w.ctx(T(10, 41)), refine: 42 });
  assert.deepEqual(w.pending().filter(e => e.type === 'coordinator-refine').map(e => e.task), [42]);
  takeoverWithRefiner('native', w);
  w.agent('er-i42r', { state: 'working', record: false });
  tick({ ...w.ctx(T(10, 45)), refine: 42 });
  w.tick(T(10, 50));
  assert.deepEqual(adoptions(w).sort(), ['er-i41r', 'er-i42r']);
  assert.deepEqual(Object.keys(w.loop().refineWaits), [REPO + '#42']);
});

function unseenMergeHolder() {
  const w = transitionQuestion(mergeQuestion, { competing: true });
  w.unreadable.add(w.accts[1].dir);
  checkMergeWait(w, 35);
  return w;
}

for (const [n, scenario] of [[1, 'working'], [1, 'blocked'], [2, 'pending checks'], [2, 'on hold']]) {
  test(`#292 AC-6 case ${n} pass the lock to the listed merge (${scenario})`, () => {
    const w = unseenMergeHolder();
    w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 38)).toISOString()));
    w.edit(l => {
      l.rows[0].status = 'queued';
      if (scenario === 'on hold') l.rows[1].held = true;
    });
    if (scenario === 'pending checks') w.issues[42].pr.checks = 'PENDING';
    w.set('er-pr50m', 'done');
    w.unreadable.clear();
    w.agent('er-pr51m', { state: n === 1 ? scenario : 'working', record: false });
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.equal(lockIn(w, REPO).issue, 42);
    assert.equal(rowOf(w, 41)[1], 'waiting for the merge lock');
    assert.deepEqual(adoptions(w), n === 1 ? ['er-pr51m'] : []);
    assert.equal(rowOf(w, 42)[2], n === 1 ? 'er-pr51m' : null);
    if (n === 1) {
      const blocked = scenario === 'blocked';
      assert.deepEqual(w.tick(blocked ? T(10, 45) : T(14, 40)).launched, []);
      assert.deepEqual(w.pending().filter(e => e.task === 42).map(e => e.type), [blocked ? 'session-blocked' : 'stall']);
      assert.equal(lockIn(w, REPO).issue, 42);
    }
    w.set('er-pr51m', 'done');
    assert.deepEqual(w.tick(T(14, 45)).launched, ['er-pr50m2']);
    assert.equal(lockIn(w, REPO).issue, 41);
  });
}

for (const recorded of [true, false]) {
  test(`#292 AC-6 case 3 keep the lock for a ${recorded ? 'recorded working' : 'still unseen'} merge`, () => {
    const w = unseenMergeHolder();
    if (recorded) {
      w.unreadable.clear();
      w.tick(T(10, 40));
      assert.deepEqual(adoptions(w), ['er-pr50m']);
    }
    w.agent('er-pr51m', { state: 'working', record: false });
    assert.deepEqual(w.tick(T(10, 45)).launched, []);
    assert.equal(lockIn(w, REPO).issue, 41);
    assert.deepEqual(rowOf(w, 42), waitingForLock);
  });
}

for (const [holder, issue] of [['another batch', 41], ['a deleted row', 41], ['an approved row beside an unseen merge', 42]]) {
  test(`#292 AC-6 case 3 leave the lock with ${holder}`, () => {
    const w = unseenMergeHolder();
    if (issue === 42) {
      writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue }));
    } else {
      w.set('er-pr50m', 'done');
      w.unreadable.clear();
      w.agent('er-pr51m', { state: 'working', record: false });
      if (holder === 'another batch') otherBatchLock(w);
      else w.edit(l => { l.rows.shift(); });
    }
    const before = lockIn(w, REPO);
    assert.deepEqual(w.tick(T(10, 40)).launched, []);
    assert.deepEqual(lockIn(w, REPO), before);
    assert.equal(before.issue, issue);
  });
}

test('#292 AC-6 case 4 a listed merge in another repository leaves the answered row its lock', () => {
  const w = v2world([row2(1, REPO, 41), row2(2, LIB, 42, { status: 'hold', pr: 51 })], { accounts: ['A1', 'A2'] });
  w.issues[41] = { pr: mergeQuestion.pr, comments: [question41()] };
  w.issues[lib(42)] = { pr: { number: 51, approved: true } };
  w.editedAt = new Date(T(10, 25)).toISOString();
  w.agent('er-pr50m', { alias: 'A2', state: 'working', record: false });
  w.unreadable.add(w.accts[1].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.equal(lockIn(w, REPO).issue, 41);
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.set('er-pr50m', 'done');
  w.unreadable.clear();
  w.agent('el-pr51m', { repo: LIB, state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr50m2']);
  assert.equal(lockIn(w, REPO).issue, 41);
  assert.equal(lockIn(w, LIB).issue, 42);
});

test('#292 AC-6 case 1 pass the lock of a second repository to its listed merge', () => {
  const w = v2world([row2(1, LIB, 41), row2(2, LIB, 42)]);
  w.issues[lib(41)] = { pr: { number: 50, approved: true } };
  w.issues[lib(42)] = { pr: { number: 51, approved: true } };
  mkdirSync(dirname(lockOf(w, LIB)), { recursive: true });
  writeFileSync(lockOf(w, LIB), JSON.stringify({ key: 'i40', home: REPO, issue: 41 }));
  w.agent('el-pr51m', { repo: LIB, state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  const { key, home, issue } = lockIn(w, LIB);
  assert.deepEqual({ key, home, issue }, { key: 'i40', home: REPO, issue: 42 });
  assert.deepEqual(adoptions(w), ['el-pr51m']);
  w.set('el-pr51m', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, ['el-pr50m']);
  assert.equal(lockIn(w, LIB).issue, 41);
});

test('#292 AC-6 case 1 the listed merge holds the lock before the previous reviewer stops', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' }), row(2, 42)] });
  w.issues[41] = { pr: { number: 50, approved: true } };
  w.issues[42] = { pr: { number: 51, approved: true } };
  w.agent('er-pr50', { issue: 41, stage: 'review', pr: 50 });
  w.agent('er-pr51m', { state: 'working', record: false });
  writeFileSync(w.lock, JSON.stringify({ key: 'i40', issue: 41 }));
  const seen = [];
  w.onStop = agent => seen.push([agent.name, lockIn(w, REPO)?.issue]);
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(seen, [['er-pr50', 42]]);
  assert.deepEqual(adoptions(w), ['er-pr51m']);
});

test('#292 AC-6 the lock transfer waits for the guard and retries on the next tick', () => {
  const w = unseenMergeHolder();
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.set('er-pr50m', 'done');
  w.unreadable.clear();
  w.agent('er-pr51m', { state: 'working', record: false });
  const original = lockIn(w, REPO);
  writeFileSync(`${w.lock}.guard`, '');
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(lockIn(w, REPO), original);
  assert.deepEqual(adoptions(w), []);
  rmSync(`${w.lock}.guard`);
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.equal(lockIn(w, REPO).issue, 42);
  assert.deepEqual(adoptions(w), ['er-pr51m']);
});

test('#289 AC-2 an unapproved PR has no unseen merge to wait for', () => {
  const w = transitionQuestion({ ...mergeQuestion, pr: { number: 50 } }, { competing: true });
  w.unreadable.add(w.accts[1].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, ['er-pr51m']);
  assert.equal(w.status()[41], 'owner');
});

test('#289 AC-2 case 10 a dependency wait keeps a listed merge locked without a question', () => {
  const w = lateMerge([row(3, 43, { status: 'blocked' })]);
  w.issues[41].comments = [];
  w.edit(l => { l.rows[0].deps = [43]; });
  assert.deepEqual(w.tick(T(10, 30)).launched, []);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.equal(lockIn(w, REPO).issue, 41);
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
});

for (const scenario of ['reset now', 'reset before', 'before review', 'legacy wait', 'reply', 'still open']) {
  test(`#289 AC-2 an unreadable listing respects the question at a merge wait (${scenario})`, () => {
    const reset = scenario === 'reset now';
    const open = scenario === 'still open';
    const waiting = ['legacy wait', 'reply', 'still open'].includes(scenario);
    const next = reset ? questionDecision(question41()) : waiting ? 'waiting for checks to finish' : '';
    const r = row(1, 41, { status: reset ? 'owner' : 'reviewing', pr: 50, session: 'er-pr50', next });
    const w = world({ rows: [r, row(2, 42)], accounts: ['A1', 'A2'] });
    w.issues[41] = { pr: mergeQuestion.pr, comments: [question41()] };
    w.issues[42] = { labels: ['P0'], pr: { number: 51, approved: true } };
    w.agent('er-pr50', { issue: 41, stage: 'review', pr: 50 });
    const [review] = w.records;
    review.idleAt = new Date(T(10, 15)).toISOString();
    if (scenario === 'before review') review.startedAt = new Date(T(10, 31)).toISOString();
    if (scenario !== 'legacy wait') review.resetQuestion = scenario === 'reset before' ? question41().url : null;
    if (scenario === 'reply') w.issues[41].comments.push(ask('Use CSV.', new Date(T(10, 32)).toISOString()));
    if (reset) w.edit(l => { l.rows[0].status = 'queued'; });
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
    w.editedAt = new Date(T(10, 34)).toISOString();
    w.unreadable.add(w.accts[1].dir);
    assert.deepEqual(w.tick(T(10, 35)).launched, open ? [] : ['er-pr51m']);
    assert.equal(lockIn(w, REPO).issue, open ? 41 : 42);
  });
}

test('#289 AC-2 a merge waiting for a dependency without a worker leaves the lock free', () => {
  const w = world({ rows: [row(1, 41, { deps: [43] }), row(2, 42), row(3, 43, { status: 'blocked' })] });
  w.issues[41] = { labels: ['P0'], pr: mergeQuestion.pr };
  w.issues[42] = { pr: { number: 51, approved: true } };
  assert.deepEqual(w.tick(T(10, 35)).launched, ['er-pr51m']);
  assert.equal(w.status()[41], 'waiting');
});

test('#289 AC-2 a paused launch without a worker does not reserve the lock on disk', () => {
  const w = world({ rows: [row(1, 41)] });
  w.issues[41] = { pr: mergeQuestion.pr };
  assert.deepEqual(pausedTick(w, T(10, 35)).launched, []);
  assert.equal(lockIn(w, REPO), null);
});

test('#289 AC-2 case 10 a listed merge across a name gap prevents a second merge launch', () => {
  const w = lateMerge();
  w.issues[41].comments = [];
  w.agents[w.accts[0].dir][0].name = 'er-pr50m2';
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.equal(lockIn(w, REPO).issue, 41);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
});

test('#289 AC-2 a listed worker blocks merges but permits review after approval lapses', () => {
  const w = lateMerge();
  w.issues[41].comments = [];
  w.issues[41].pr.approved = false;
  assert.deepEqual(w.tick(T(10, 35)).launched, ['er-pr50']);
  assert.equal(lockIn(w, REPO).issue, 41);
  assert.deepEqual(rowOf(w, 42), waitingForLock);
});

test('#289 AC-5 case 1 a deleted row keeps its lock only for a merge listed in this checkout', () => {
  const w = v2world([row2(1, LIB, 41, { status: 'merging', session: 'el-pr50m', pr: 50 }), row2(2, LIB, 42)]);
  w.issues[lib(41)] = { pr: mergeQuestion.pr };
  w.issues[lib(42)] = { pr: { number: 51, approved: true } };
  assert.deepEqual(reconcile(w.ctx(T(10, 35))).launched, []);
  assert.equal(w.sessions()[0].account, null);
  w.edit(l => { l.rows.shift(); });
  w.agent('el-pr50m2', { repo: LIB, state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.equal(lockIn(w, LIB).issue, 41);
  w.set('el-pr50m2', 'done');
  w.agent('el-pr50m3', { cwd: '/other', state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 45)).launched, ['el-pr51m']);
});

test('#289 AC-2 an answered lock holder cannot launch beside another listed merge', () => {
  const w = transitionQuestion(mergeQuestion, { competing: true });
  w.unreadable.add(w.accts[1].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.equal(lockIn(w, REPO).issue, 41);
  w.set('er-pr50m', 'done');
  w.agent('er-pr51m', { state: 'working', record: false });
  w.unreadable.clear();
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(w.tick(T(10, 41)).launched, []);
  w.set('er-pr51m', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr50m2']);
});

test('#289 AC-2 case 10 a listed merge leaves another repository free to merge', () => {
  const w = v2world([row2(1, REPO, 41), row2(2, LIB, 42)]);
  w.issues[41] = { pr: mergeQuestion.pr };
  w.issues[lib(42)] = { pr: { number: 51, approved: true } };
  w.agent('er-pr50m', { state: 'working', record: false });
  assert.deepEqual(w.tick(T(10, 35)).launched, ['el-pr51m']);
  assert.deepEqual(adoptions(w), ['er-pr50m']);
  assert.equal(lockIn(w, REPO).issue, 41);
  assert.equal(lockIn(w, LIB).issue, 42);
});

for (const verdict of ['owner', 'not-ready']) {
  test(`#289 AC-2 case 1 a refiner with verdict ${verdict} is adopted after recovery`, () => {
    const w = unrecordedQuestion({ name: 'er-i41r', previous: previousAttempt, state: verdict === 'owner' ? 'working' : 'blocked' });
    w.issues[41].refined = true;
    w.issues[41].comments.push(verdict41(verdict, T(10, 32)));
    w.unreadable.add(w.accts[0].dir);
    for (const minute of [35, 40, 45]) {
      if (minute === 45) w.unreadable.clear();
      assert.deepEqual(w.tick(T(10, minute)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), minute === 45 ? 'er-i41r' : previousAttempt.name]);
    }
    assert.deepEqual(adoptions(w), ['er-i41r']);
    assert.equal(pendingQuestions(w).length, 1);
    checkInterviewStage(w, 'refine');
  });
}

for (const owner of ['native', 'coordinator']) {
  test(`#289 AC-4 a ${owner} owner verdict takes precedence over an older implementer`, () => {
    const w = unrecordedQuestion({ name: 'er-i41r', previous: previousAttempt });
    w.issues[41].refined = true;
    w.issues[41].comments.push(verdict41('owner', T(10, 32)));
    writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: owner }));
    if (owner === 'native') w.agents[w.accts[0].dir].pop();
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), previousAttempt.name]);
    answerAndCheckStage(w, 'refine');
    assert.deepEqual(adoptions(w), []);
  });
}

function listedAfterReady(name = 'er-i41r', state = 'working') {
  const w = unrecordedQuestion({ name, state });
  w.issues[41].refined = true;
  w.issues[41].comments.push(readyVerdict());
  return w;
}

for (const mismatch of ['started after the question', 'runs in another checkout', 'belongs to another issue']) {
  test(`#289 AC-3 case 4 a ready verdict settles the question when the refiner ${mismatch}`, () => {
    const w = listedAfterReady();
    const worker = w.agents[w.accts[0].dir][0];
    if (mismatch === 'runs in another checkout') worker.cwd = '/other';
    else if (mismatch === 'belongs to another issue') worker.name = 'er-i42r';
    else worker.startedAt = T(10, 31);
    assert.deepEqual(w.tick(T(14, 50)).launched, ['er-i41a']);
    assert.deepEqual(adoptions(w), []);
    assert.deepEqual(w.pending(), []);
  });
}

test('#289 AC-3 an older recorded refiner cannot reopen a question settled by a ready verdict', () => {
  const w = world({ rows: [row(1, 41, { session: previousAttempt.name })] });
  w.issues[41] = { refined: true, comments: [question41(), readyVerdict()] };
  w.editedAt = new Date(T(10, 25)).toISOString();
  w.agent('er-i41r', { stage: 'refine', issue: 41 });
  w.agents[w.accts[0].dir][0].startedAt = T(10);
  w.agent(previousAttempt.name, { ...previousAttempt, issue: 41 });
  assert.deepEqual(w.tick(T(14, 50)).launched, ['er-i41a2']);
  assert.deepEqual(w.pending(), []);
});

test('#289 AC-3 a ready verdict with a task PR does not revive an earlier refiner’s question', () => {
  const w = listedAfterReady();
  w.issues[41].pr = { number: 50 };
  assert.deepEqual(w.tick(T(14, 50)).launched, ['er-pr50']);
  assert.deepEqual(adoptions(w), []);
  assert.deepEqual(w.pending(), []);
});

for (const idle of ['at adoption', 'after adoption']) {
  test(`#289 AC-3 a refiner at its prompt ${idle} shows its question and never stalls`, () => {
    const w = listedAfterReady();
    if (idle === 'after adoption') {
      assert.deepEqual(w.tick(T(14, 50)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r']);
    }
    w.agents[w.accts[0].dir][0].status = 'idle';
    for (const time of [T(14, 51), T(14, 55), T(19)]) {
      assert.deepEqual(w.tick(time).launched, []);
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-i41r']);
      assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
      checkInterviewStage(w, 'refine');
    }
    assert.equal(w.sessions()[0].state, 'stopped');
    w.edit(l => { l.rows[0].status = 'queued'; });
    assert.deepEqual(w.tick(T(19, 5)).launched, ['er-i41a']);
  });
}

for (const first of ['absent', 'done', 'blocked', 'idle']) {
  test(`#289 AC-3 case 1 adopt the working second refiner when the first is ${first}`, () => {
    const w = listedAfterReady('er-i41r', ['absent', 'idle'].includes(first) ? 'working' : first);
    if (first === 'idle') w.agents[w.accts[0].dir][0].status = 'idle';
    if (first === 'absent') w.agents[w.accts[0].dir].pop();
    w.agent('er-i41r2', { record: false, state: 'working' });
    w.agents[w.accts[0].dir].at(-1).startedAt = T(10, 21);
    assert.deepEqual(w.tick(T(14, 50)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r2']);
    assert.deepEqual(adoptions(w), ['er-i41r2']);
    w.set('er-i41r2', 'done');
    assert.deepEqual(w.tick(T(14, 55)).launched, []);
    assert.equal(w.status()[41], 'owner');
    assert.deepEqual(pendingQuestions(w), [`#41: ${questionDecision(question41())}`]);
  });
}

test('#289 AC-3 case 2 an ended refiner after a gap still identifies the open question', () => {
  const w = listedAfterReady('er-i41r2', 'done');
  for (const minute of [50, 55]) {
    assert.deepEqual(w.tick(T(14, minute)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
    assert.deepEqual(pendingQuestions(w), [`#41: ${questionDecision(question41())}`]);
    checkInterviewStage(w, 'refine');
  }
  assert.deepEqual(adoptions(w), []);
});

test('#289 AC-3 case 2 a blocked refiner takes precedence over an ended one across a gap', () => {
  const w = listedAfterReady('er-i41r', 'done');
  w.agent('er-i41r3', { record: false, state: 'blocked' });
  w.agents[w.accts[0].dir].at(-1).startedAt = T(10, 21);
  assert.deepEqual(w.tick(T(14, 50)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-i41r3']);
  assert.deepEqual(adoptions(w), ['er-i41r3']);
});

test('#289 AC-3 case 1 the selected refiner and its record identify the same account', () => {
  const w = world({ rows: [row(1, 41)], accounts: ['A1', 'A2'] });
  w.issues[41] = { refined: true, comments: [question41(), readyVerdict()] };
  w.editedAt = new Date(T(10, 25)).toISOString();
  for (const { alias, dir } of w.accts) {
    w.agent('er-i41r', { alias, record: false, state: 'working' });
    w.agents[dir][0].startedAt = T(10, alias === 'A1' ? 20 : 31);
  }
  assert.deepEqual(w.tick(T(14, 50)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r']);
  assert.equal(w.sessions()[0].account, 'A1');
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(14, 55)).launched, []);
  assert.equal(w.status()[41], 'owner');
});

test('#289 AC-3 a prompt without an open question still needs a verdict after adoption', () => {
  const w = refiningWorker('idle');
  w.records[0].listedStart = new Date(T(9)).toISOString();
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.issues[41] = { refined: true, comments: [verdict41('ready', T(9, 30))] };
  assert.deepEqual(w.tick(T(10, 5)).stopped, []);
  assert.equal(w.status()[41], 'refining');
});

test('#289 AC-2 case 1 coordinator refinement still allows adoption of an implementer', () => {
  const w = unrecordedQuestion();
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  checkAdoption(w, 'implement', 'er-i41a');
});

test('#289 AC-4 coordinator refinement ignores a refiner that posts ready before recovery', () => {
  const w = unrecordedQuestion({ name: 'er-i41r' });
  writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: 'coordinator' }));
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  w.issues[41].refined = true;
  w.issues[41].comments.push(verdict41('ready', T(10, 37)));
  w.unreadable.clear();
  assert.deepEqual(w.tick(T(10, 40)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
  assert.deepEqual(adoptions(w), []);
  answerAndCheckStage(w, 'implement');
});

test('#289 AC-4 an implementer keeps its question when no refine verdict or refiner matches', () => {
  const w = unrecordedQuestion({ name: 'er-i41r', previous: previousAttempt });
  w.agents[w.accts[0].dir].pop();
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  answerAndCheckStage(w, 'implement');
});

test('#289 AC-3 a question after the ready verdict searches for the implementer', () => {
  const w = unrecordedQuestion();
  w.agent('er-i41r', { record: false, state: 'working' });
  w.agents[w.accts[0].dir].at(-1).startedAt = T(10, 10);
  checkAdoption(w, 'implement', 'er-i41a');
});

test('#289 AC-2 case 1 an owner verdict shows the working refiner’s question immediately', () => {
  const w = unrecordedQuestion({ name: 'er-i41r' });
  w.issues[41].refined = true;
  w.issues[41].comments.push(verdict41('owner', T(10, 32)));
  checkAdoption(w, 'refine', 'er-i41r');
});

function answerAndCheckStage(w, stage) {
  w.issues[41].comments[0].body += interviewAnswer('10:42');
  assert.deepEqual(w.tick(T(10, 45)).launched, []);
  assert.deepEqual(w.pending().filter(e => e.type === 'owner-interview').map(e => e.stage), [stage]);
  checkInterviewStage(w, stage);
}

for (const target of questionStages.slice(1)) {
  const { stage, name, pr, previous } = target;
  for (const state of ['working', 'blocked']) {
    test(`#289 AC-2 case 6 adopt ${state} ${stage} during progress`, () => {
      const w = transitionQuestion(target, { state, competing: stage === 'merge' });
      checkAdoption(w, stage, name, state);
      if (stage === 'merge') {
        assert.deepEqual(rowOf(w, 42), waitingForLock);
        assert.equal(lockIn(w, REPO).issue, 41);
        w.set(name, 'done');
        assert.deepEqual(w.tick(T(10, 40)).launched, ['er-pr51m']);
      }
    });
  }

  if (pr) test(`#289 AC-2 case 7 identify ended ${stage} during progress`, () => {
    const w = transitionQuestion(target, { state: 'done' });
    assert.deepEqual(w.tick(T(10, 35)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), previous.name]);
    assert.deepEqual(adoptions(w), []);
    assert.equal(pendingQuestions(w).length, 1);
    answerAndCheckStage(w, stage);
  });

  for (const listing of ['unreadable', 'absent', 'other checkout']) {
    test(`#289 AC-4 case 1 ${stage} interview with ${listing} listing`, () => {
      const w = unrecordedQuestion({ name, pr, cwd: listing === 'other checkout' ? '/other' : '/w' });
      if (listing === 'unreadable') w.unreadable.add(w.accts[0].dir);
      if (listing === 'absent') w.agents[w.accts[0].dir] = [];
      assert.deepEqual(w.tick(T(10, 35)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), null]);
      w.unreadable.clear();
      assert.deepEqual(w.tick(T(10, 40)).launched, []);
      answerAndCheckStage(w, stage);
    });
  }

  for (const state of ['working', 'done']) {
    test(`#289 AC-4 case 3 identify ${state} ${stage} after recovery`, () => {
      const w = transitionQuestion(target, { state });
      w.unreadable.add(w.accts[1].dir);
      assert.deepEqual(w.tick(T(10, 35)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), previous.name]);
      const first = readReceipts(w.ledger().decisions)[digest(question41().url.toLowerCase())];
      assert.deepEqual(first, { question: digest(question41().body) });
      w.unreadable.clear();
      assert.deepEqual(w.tick(T(10, 40)).launched, []);
      checkInterviewStage(w, stage);
      answerAndCheckStage(w, stage);
    });
  }
}

test('#289 AC-2 case 8 a later merge holds the lock during checks without adoption', () => {
  const w = transitionQuestion({ ...mergeQuestion, pr: { ...mergeQuestion.pr, checks: 'PENDING' } }, { competing: true, reviewerAsked: true });
  for (const minute of [35, 40]) {
    assert.deepEqual(w.tick(T(10, minute)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-pr50']);
    assert.deepEqual(rowOf(w, 42), waitingForLock);
    assert.deepEqual(adoptions(w), []);
    checkInterviewStage(w, 'review');
  }
  w.set('er-pr50m', 'done');
  assert.deepEqual(w.tick(T(10, 45)).launched, ['er-pr51m']);
});

test('#289 AC-2 case 9 a recorded reviewer question leaves the lock free', () => {
  const w = transitionQuestion(mergeQuestion, { competing: true, reviewerAsked: true });
  w.agents[w.accts[1].dir] = [];
  w.unreadable.add(w.accts[1].dir);
  assert.deepEqual(w.tick(T(10, 35)).launched, ['er-pr51m']);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-pr50']);
});

test('#289 AC-2 case 10 only adopt in this checkout, including without a question', () => {
  const elsewhere = unrecordedQuestion({ cwd: '/other' });
  checkLateQuestion(elsewhere, null, T(10, 35));
  assert.deepEqual(adoptions(elsewhere), []);
  const w = transitionQuestion(mergeQuestion);
  w.issues[41].comments = [];
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(adoptions(w), ['er-pr50m']);
  assert.deepEqual(rowOf(w, 41), ['merging', '', 'er-pr50m']);
});

test('#289 AC-4 case 2 ended merge during pending checks', () => {
  const w = unrecordedQuestion({ name: 'er-pr50m', state: 'done', pr: { number: 50, approved: true, checks: 'PENDING' } });
  assert.deepEqual(w.tick(T(10, 35)).launched, []);
  assert.deepEqual(adoptions(w), []);
  answerAndCheckStage(w, 'merge');
});

test('#289 AC-3 a refiner can ask at its listed start', () => {
  const w = unrecordedQuestion({ name: 'er-i41r' });
  w.agents[w.accts[0].dir][0].startedAt = T(10, 30);
  w.issues[41].refined = true;
  w.issues[41].comments.push(readyVerdict());
  assert.deepEqual(w.tick(T(14, 50)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r']);
  w.set('er-i41r', 'done');
  assert.deepEqual(w.tick(T(14, 51)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-i41r']);
});

for (const previous of [undefined, previousAttempt]) {
  const history = previous ? 'after implementation' : 'without records';
  function readyAfterQuestion(state) {
    const w = unrecordedQuestion({ name: 'er-i41r', previous, state });
    w.issues[41].refined = true;
    w.issues[41].comments.push(readyVerdict());
    return w;
  }

  for (const state of ['working', 'blocked', 'done']) {
    test(`#289 AC-4 identify the ${state} refiner when ready precedes listing recovery ${history}`, () => {
      const name = previous ? 'er-i41r2' : 'er-i41r';
      const w = unrecordedQuestion({ name, previous });
      w.issues[41].refined = false;
      w.unreadable.add(w.accts[0].dir);
      assert.deepEqual(w.tick(T(10, 35)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), previous?.name ?? null]);
      w.issues[41].refined = true;
      w.issues[41].comments.push(verdict41('ready', T(10, 37)));
      w.set(name, state);
      w.unreadable.clear();
      assert.deepEqual(w.tick(T(10, 40)).launched, []);
      checkInterviewStage(w, 'refine');
      const session = state === 'done' ? previous?.name ?? null : name;
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), session]);
      assert.deepEqual(adoptions(w), state === 'done' ? [] : [name]);
      assert.equal(pendingQuestions(w).length, 1);
      answerAndCheckStage(w, 'refine');
    });
  }

  test(`#289 AC-3 case 1 working refiner ${history}`, () => {
    const w = readyAfterQuestion('working');
    assert.deepEqual(w.tick(T(14, 50)).launched, []);
    assert.deepEqual(adoptions(w), ['er-i41r']);
    assert.deepEqual(rowOf(w, 41), ['refining', '', 'er-i41r']);
    assert.deepEqual(w.pending(), []);
    w.set('er-i41r', 'done');
    assert.deepEqual(w.tick(T(14, 51)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), 'er-i41r']);
    assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
    checkInterviewStage(w, 'refine');
    w.edit(l => { l.rows[0].status = 'queued'; });
    assert.deepEqual(w.tick(T(14, 55)).launched, [previous ? 'er-i41a2' : 'er-i41a']);
    assert.deepEqual(w.tick(T(14, 56)).launched, []);
    assert.equal(w.launches().length, 1);
  });

  for (const state of ['done', 'blocked']) {
    test(`#289 AC-3 case 2 ${state} refiner ${history}`, () => {
      const w = readyAfterQuestion(state);
      assert.deepEqual(w.tick(T(14, 50)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['owner', questionDecision(question41()), state === 'blocked' ? 'er-i41r' : previous?.name ?? null]);
      assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
      assert.deepEqual(adoptions(w), state === 'blocked' ? ['er-i41r'] : []);
      checkInterviewStage(w, 'refine');
    });
  }

  for (const [n, owner, listed] of [[3, 'coordinator', true], [3, 'coordinator', false], [4, 'native', false]]) {
    test(`#289 AC-3 case ${n} ${owner} settles the question ${history}, listed=${listed}`, () => {
      const w = readyAfterQuestion('done');
      writeFileSync(join(w.dir, 'coordinator-display.json'), JSON.stringify({ refineOwner: owner }));
      if (!listed) w.agents[w.accts[0].dir].pop();
      assert.deepEqual(w.tick(T(14, 50)).launched, [previous ? 'er-i41a2' : 'er-i41a']);
      assert.deepEqual(w.pending(), []);
    });
  }
}

for (const [n, account] of [[1, null], [2, 'A2']]) {
  test(`#289 AC-5 case ${n} and case 3 delete unknown merge with account=${account}`, () => {
    const w = world({ rows: [row(1, 41, { status: 'merging', session: 'er-pr50m', pr: 50 }), row(2, 42)], accounts: ['A1', 'A2'] });
    w.issues[41] = { pr: { number: 50, approved: true } };
    w.issues[42] = { pr: { number: 51, approved: true } };
    if (account) {
      w.agent('er-pr50m', { issue: 41, stage: 'merge', pr: 50, alias: account, state: 'working' });
      w.unreadable.add(w.accts[1].dir);
    }
    assert.deepEqual(reconcile(w.ctx(T(10, 35))).launched, []);
    assert.deepEqual(w.sessions().map(r => [r.state, r.account]), [['unknown', account]]);
    assert.equal(lockIn(w, REPO).issue, 41);
    assert.deepEqual(rowOf(w, 42), waitingForLock);
    w.edit(l => { l.rows.shift(); });
    assert.deepEqual(w.tick(T(10, 40)).launched, account ? [] : ['er-pr51m']);
    assert.equal(lockIn(w, REPO).issue, account ? 41 : 42);
  });
}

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

// metrics.jsonl lines as step 6 appends them.
const writeCosts = (w, costs) => writeFileSync(join(w.dir, 'metrics.jsonl'),
  costs.map(([task, costUsd, sessionId = null]) => `${JSON.stringify({ name: `s${task}`, sessionId, stage: 'refine', task, costUsd })}\n`).join(''), { flag: 'a' });
const FOUR = () => [row(1, 41), row(2, 43), row(3, 44), row(4, 45)];
const alerts = (w) => w.events().filter((e) => e.type === 'cost-alert');

test('ten copies of one session in the journal raise no cost alert on a tick', () => {
  const w = world({ rows: FOUR() });
  configure(w, { cost_alert: '3' });
  writeCosts(w, [...Array(10).fill([41, 10, 'a']), [43, 10], [44, 10], [45, 10]]);
  w.tick(T(10));
  assert.deepEqual(alerts(w), []);
  assert.deepEqual(w.pending().filter(e => e.type === 'cost-alert'), []);
});

test('cost alert: one judgment for the row above 3× the median, never a second; the row goes on as without it (#58 AC-2 a, c, e)', () => {
  const COSTS = [[41, 10], [43, 10], [44, 10], [45, 20, 'a'], [45, 11, 'b']];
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
    if (listed?.name === 'er-pr60m') workerPr(w, 60, true);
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

test('a failed merge launch beside its row\'s working review session keeps the merge lock (#58 AC-1 b)', () => {
  const w = world({ rows: [row(1, 41, { status: 'owner', next: 'waiting for merge authorization', pr: 50, session: 'er-pr50' })] });
  w.issues[41] = { refined: true, pr: { number: 50, approved: true } };
  w.agent('er-pr50', { state: 'working', stage: 'review', issue: 41, pr: 50 }); // the owner released the merge while the review session still runs
  w.launchFails = true;
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.deepEqual([w.launches().length, lockIn(w, REPO).issue], [1, 41]);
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
  const cost = (repo, task, costUsd, attempt = 'a') => writeFileSync(join(w.dir, 'metrics.jsonl'), `${JSON.stringify({ name: `${repo}-${task}${attempt}`, stage: 'refine', task, ...(repo !== REPO && { repo }), costUsd })}\n`, { flag: 'a' });
  cost(REPO, 7, 1); cost(LIB, 7, 5); cost(REPO, 9, 1); cost(LIB, 9, 1);
  w.tick(T(10));
  const raised = w.pending().filter((e) => e.type === 'cost-alert');
  assert.deepEqual(raised.map((e) => [e.task, e.repo]), [[7, LIB]]);
  assert.match(raised[0].detail, /^example-org\/example-lib#7: recorded cost \$5\.00 is above 2× the batch median \$1\.00/);
  mkdirSync(join(w.dir, 'delivered'), { recursive: true }); // `wait` delivered it
  for (const n of readdirSync(join(w.dir, 'pending'))) { writeFileSync(join(w.dir, 'delivered', n), readFileSync(join(w.dir, 'pending', n))); rmSync(join(w.dir, 'pending', n)); }
  w.tick(T(10, 5));
  assert.deepEqual(alerts(w).map((e) => [e.task, e.repo]), [[7, LIB]]);
  cost(REPO, 7, 8, 'b'); // er#7 at $9: costs 9, 5, 1, 1 make the median $3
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

function publishedRound(run, round, verdict = 'continue', head = HEAD) {
  const report = roundReport(REPO, 50, round, round);
  report.body = `<!-- dev-review-pr: ${run} round=${round} phase=review -->
## Review — ${round} / 10
Base: [base](https://github.com/${REPO}/commit/${BASE}) · Reviewed head: [head](https://github.com/${REPO}/commit/${head})
Ledger: none
Verdict: ${verdict}`;
  return report;
}

function reviewInputWait(verdict, state, stage = 'review') {
  const session = stage === 'review' ? 'er-pr50' : 'er-pr50m';
  const w = world({ rows: [row(1, 41, { status: 'blocked', session, pr: 50, next: `${session} needs input` })] });
  w.agent(session, { stage, issue: 41, pr: 50, state });
  const run = w.records[0].runId ?? 'previous';
  const reports = verdict ? [publishedRound(run, 1)] : [];
  if (verdict && verdict !== 'continue') reports.push(publishedRound(run, 2, verdict));
  w.issues[41] = { pr: { number: 50, reports } };
  return w;
}

for (const [n, verdict] of [[1, 'blocked'], [2, 'budget-exhausted']]) {
  for (const state of ['done', 'stopped', 'failed']) {
    test(`#267 AC-3 case ${n} ${state} reviewer announces ${verdict} once from the input wait`, () => {
      const w = reviewInputWait(verdict, state);
      for (const now of [T(11), T(11, 5)]) {
        assert.deepEqual(w.tick(now).launched, []);
        assert.deepEqual(rowOf(w, 41).slice(0, 2), ['blocked', `review ended ${verdict}`]);
        assert.deepEqual(w.pending().map(e => e.type), [`review-${verdict}`]);
      }
    });
  }

  for (const [stage, state] of [['review', 'blocked'], ['merge', 'done'], ['merge', 'stopped']]) {
    test(`#267 AC-3 case 3 ${state} ${stage} keeps the input wait after ${verdict}`, () => {
      const w = reviewInputWait(verdict, state, stage);
      const before = rowOf(w, 41);
      assert.deepEqual(w.tick(T(11)).launched, []);
      assert.deepEqual(rowOf(w, 41), before);
      assert.deepEqual(w.pending(), []);
    });
  }
}

for (const state of ['done', 'stopped', 'failed']) {
  for (const verdict of ['continue', null]) {
    test(`#267 AC-3 ${state} reviewer keeps the input wait with ${verdict ?? 'no report'}`, () => {
      const w = reviewInputWait(verdict, state);
      assert.deepEqual(w.tick(T(11)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['blocked', 'er-pr50 needs input', 'er-pr50']);
      assert.deepEqual(w.pending(), []);
    });
  }
}

function reviewerAtLimit({ verdict, rowState, input = false, grace = false, accounts = ['A1', 'A2'], attempt = 1 }) {
  const session = 'er-pr50';
  const wait = input ? { status: 'blocked', next: `${session} needs input` } : { status: 'reviewing' };
  const w = world({ accounts, rows: [row(1, 41, { ...wait, ...rowState, session, pr: 50 })] });
  const listing = grace ? { state: 'working', status: 'idle' } : { state: 'blocked' };
  const id = w.agent(session, { stage: 'review', issue: 41, pr: 50, ...listing });
  w.records[0].attempt = attempt;
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  if (grace) writeTranscript(w.accts[0], w.records[0].sessionId, [graceNote, turnEnd]);
  else w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
  const run = w.records[0].runId;
  const reports = verdict ? [publishedRound(run, 1), publishedRound(run, 2, verdict)] : [];
  w.issues[41] = { pr: { number: 50, reports } };
  return w;
}

function checkReviewEnd(w, verdict, now, stopped) {
  const result = w.tick(now);
  assert.deepEqual(rowOf(w, 41), ['blocked', `review ended ${verdict}`, 'er-pr50']);
  assert.deepEqual(result.stopped, stopped);
  assert.deepEqual(result.launched, []);
  assert.deepEqual(w.pending().map(e => e.type), [`review-${verdict}`]);
  if (stopped.length) assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['judgment']);
}

for (const verdict of ['blocked', 'budget-exhausted']) {
  for (const grace of [false, true]) {
    for (const accounts of [['A1'], ['A1', 'A2']]) {
      test(`#269 AC-3 case 1 limited reviewer announces ${verdict} once (${grace ? 'grace' : 'blocked'}, accounts=${accounts.length})`, () => {
        const w = reviewerAtLimit({ verdict, grace, accounts });
        checkReviewEnd(w, verdict, T(11), ['er-pr50']);
        assert.equal(w.sessions()[0].limited, grace ? 'grace' : true);
        checkReviewEnd(w, verdict, T(11, 5), []);
        checkReviewEnd(w, verdict, T(17), []);
      });
    }
  }

  test(`#269 AC-3 case 2 limited reviewer leaves the input wait for ${verdict}`, () => {
    const w = reviewerAtLimit({ verdict, input: true });
    checkReviewEnd(w, verdict, T(11), ['er-pr50']);
    checkReviewEnd(w, verdict, T(11, 5), []);
    checkReviewEnd(w, verdict, T(17), []);
  });
}

test('#269 AC-3 case 3 retry a failed reviewer stop without repeating the judgment', () => {
  const w = reviewerAtLimit({ verdict: 'blocked' });
  w.stopFails = true;
  checkReviewEnd(w, 'blocked', T(11), []);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')), []);
  assert.equal(w.sessions()[0].state, 'limited');
  assert.ok(w.events().some(e => e.type === 'stop-failed'));
  w.stopFails = false;
  checkReviewEnd(w, 'blocked', T(11, 5), ['er-pr50']);
});

test('#269 AC-3 case 4 requeuing after a limited reviewer starts a new run at attempt 1', () => {
  const w = reviewerAtLimit({ verdict: 'budget-exhausted', attempt: 2 });
  checkReviewEnd(w, 'budget-exhausted', T(11), ['er-pr50']);
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11, 5)).launched, ['er-pr502']);
  const reviewer = w.sessions().at(-1);
  assert.deepEqual([reviewer.stage, reviewer.attempt], ['review', 1]);
  assert.ok(reviewer.runId && reviewer.runId !== w.records[0].runId);
});

for (const verdict of ['blocked', 'budget-exhausted']) {
  for (const next of ['stalled: no GitHub progress for 4 h (er-pr50)', 'review failed 2 attempts (er-pr50)', 'review not launched: missing budget']) {
    test(`#271 AC-2 case 1 announces ${verdict} from ${next}`, () => {
      const w = reviewerAtLimit({ verdict, rowState: { status: 'blocked', next } });
      checkReviewEnd(w, verdict, T(11), ['er-pr50']);
      checkReviewEnd(w, verdict, T(11, 5), []);
    });
  }

  test(`#271 AC-2 case 2 announces ${verdict} after the owner replied`, () => {
    const question = question41();
    const next = `owner replied: [decision on #41](${question.url})`;
    const w = reviewerAtLimit({ verdict, rowState: { status: 'owner', next } });
    w.records[0].idleAt = new Date(T(10, 15)).toISOString();
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
    w.issues[41].comments = [question, ask('Use CSV.', '2026-11-19T10:45:00Z')];
    checkReviewEnd(w, verdict, T(11), ['er-pr50']);
    checkReviewEnd(w, verdict, T(11, 5), []);
  });

  test(`#271 AC-5 case 1 keeps the reset after ${verdict} until the reviewer stops`, () => {
    const w = reviewerAtLimit({ verdict, attempt: 2 });
    w.stopFails = true;
    checkReviewEnd(w, verdict, T(11), []);
    w.edit(l => { l.rows[0].status = 'queued'; });
    const expected = [`review-${verdict}`, 'owner-reply'];
    for (const now of [T(11, 5), T(11, 10)]) {
      const result = w.tick(now);
      assert.equal(w.status()[41], 'queued');
      assert.deepEqual([result.stopped, result.launched], [[], []]);
      assert.deepEqual(w.pending().map(e => e.type), expected);
    }
    assert.equal(w.events().filter(e => e.type === 'stop-failed').length, 3);
    w.stopFails = false;
    const { stopped, launched } = w.tick(T(11, 15));
    assert.deepEqual([stopped, launched], [['er-pr50'], ['er-pr502']]);
    const reviewer = w.sessions().at(-1);
    assert.deepEqual([reviewer.stage, reviewer.attempt], ['review', 1]);
    assert.ok(reviewer.runId && reviewer.runId !== w.records[0].runId);
    assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['judgment']);
    assert.deepEqual(w.tick(T(11, 20)).launched, []);
    assert.deepEqual(w.pending().map(e => e.type), expected);
  });
}

for (const [n, next, verdict] of [[3, 'stalled: no GitHub progress for 4 h (er-pr50)', 'continue'], [4, 'er-pr50m needs input', 'blocked']]) {
  test(`#271 AC-2 case ${n} keeps ${next} after ${verdict}`, () => {
    const w = reviewerAtLimit({ verdict, rowState: { status: 'blocked', next } });
    if (n === 4) w.agent('er-pr50m', { stage: 'merge', issue: 41, pr: 50, state: 'blocked' });
    const { stopped, launched } = w.tick(T(11));
    assert.deepEqual(rowOf(w, 41), ['blocked', next, 'er-pr50']);
    assert.deepEqual([stopped, launched, w.pending()], [[], [], []]);
  });
}

test('#271 AC-2 case 5 the unanswered question takes precedence over the review result', () => {
  const w = reviewerAtLimit({ verdict: 'blocked' });
  const question = question41();
  w.issues[41].comments = [question];
  for (const now of [T(11), T(11, 5)]) {
    assert.deepEqual(w.tick(now).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', `[decision on #41](${question.url})`, 'er-pr50']);
    assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
    assert.equal(w.pending()[0].detail, `#41: [decision on #41](${question.url})`);
  }
});

function checkFreshReview(w, now, judgments) {
  assert.deepEqual(w.tick(now).launched, ['er-pr502']);
  const replacement = w.sessions().at(-1);
  assert.deepEqual([replacement.stage, replacement.attempt], ['review', 1]);
  assert.ok(replacement.runId && replacement.runId !== w.records[0].runId);
  assert.deepEqual(w.tick(now + 300000).launched, []);
  assert.deepEqual(w.pending().map(e => e.type), judgments);
}

for (const start of ['unanswered', 'stalled', 'reviewing', 'failed stop']) {
  test(`#271 AC-2 the reply precedes the review judgment after a question (${start})`, () => {
    const question = question41();
    const link = `[decision on #41](${question.url})`;
    const rowState = start === 'stalled' ? { status: 'blocked', next: 'stalled: no progress' }
      : start === 'failed stop' ? { status: 'owner', next: link } : {};
    const w = reviewerAtLimit({ verdict: 'blocked', rowState, grace: start === 'unanswered', attempt: 2 });
    w.issues[41].comments = [question];
    const expected = [];
    if (start === 'failed stop') w.stopFails = true;
    if (start === 'stalled' || start === 'reviewing') {
      w.records[0].idleAt = new Date(T(10, 15)).toISOString();
      writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
      w.issues[41].comments.push(ask('Use CSV.', '2026-11-19T10:45:00Z'));
    } else if (start === 'unanswered') expected.push('owner-question');
    const check = (minute, status, next, stops = []) => {
      const { launched, stopped } = w.tick(T(11, minute));
      assert.deepEqual([launched, stopped], [[], stops]);
      assert.deepEqual(rowOf(w, 41), [status, next, 'er-pr50']);
      assert.deepEqual(w.pending().map(e => e.type), expected);
    };
    check(0, 'owner', link, w.stopFails ? [] : ['er-pr50']);
    if (w.stopFails) assert.ok(w.events().some(e => e.type === 'stop-failed'));
    if (w.issues[41].comments.length === 1) w.issues[41].comments.push(ask('Use CSV.', '2026-11-19T11:02:00Z'));
    expected.push('owner-reply');
    check(5, 'owner', `owner replied: ${link}`);
    w.stopFails = false;
    expected.push('review-blocked');
    check(10, 'blocked', 'review ended blocked', start === 'failed stop' ? ['er-pr50'] : []);
    check(15, 'blocked', 'review ended blocked');
    assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), [start === 'failed stop' ? 'judgment' : 'fact reached']);
    w.edit(l => { l.rows[0].status = 'queued'; });
    checkFreshReview(w, T(11, 20), [...expected, 'owner-reply']);
  });
}

for (const point of ['stop', 'event flush', 'ledger write']) {
  test(`#271 AC-2 an interruption during the ${point} leaves the review to announce`, () => {
    const w = reviewerAtLimit({ verdict: 'blocked' });
    if (point === 'stop') {
      w.onStop = () => { throw new Error('interrupted'); };
      assert.throws(() => w.tick(T(11)), /interrupted/);
      w.onStop = null;
    } else {
      const path = join(w.dir, point === 'event flush' ? 'events.jsonl' : `ledger.next.md.${process.pid}.tmp`);
      mkdirSync(path);
      assert.throws(() => w.tick(T(11)), { code: 'EISDIR' });
      rmSync(path, { recursive: true });
    }
    assert.equal(w.sessions()[0].announcedReview, undefined);
    assert.equal(existsSync(join(w.dir, 'ledger.next.md')), false);
    assert.deepEqual(w.pending().map(e => e.type), point === 'ledger write' ? ['review-blocked'] : []);
    checkReviewEnd(w, 'blocked', T(11, 5), []);
    assert.equal(w.sessions()[0].announcedReview, w.issues[41].pr.reports.at(-1).url);
    assert.equal(w.sessions()[0].reviewStop, undefined);
    assert.equal(w.pending()[0].detail, `#41: review ended blocked [report](${w.issues[41].pr.reports.at(-1).url})`);
    w.edit(l => { l.rows[0].status = 'queued'; });
    checkFreshReview(w, T(11, 10), ['review-blocked', 'owner-reply']);
  });
}

test('#271 AC-2 a delivered judgment survives an interrupted ledger write and failed stop', async () => {
  const w = reviewerAtLimit({ verdict: 'budget-exhausted' });
  w.stopFails = true;
  const path = join(w.dir, `ledger.next.md.${process.pid}.tmp`);
  mkdirSync(path);
  assert.throws(() => w.tick(T(11)), { code: 'EISDIR' });
  rmSync(path, { recursive: true });
  assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events.map(e => e.type), ['review-budget-exhausted']);
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['blocked', 'review ended budget-exhausted', 'er-pr50']);
  assert.deepEqual(w.pending(), []);
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.stopFails = false;
  checkFreshReview(w, T(11, 10), ['owner-reply']);
});

test('#271 AC-5 a failed GitHub write keeps the staged review and its reset across a failed stop', () => {
  const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next: 'stalled: no progress' } });
  w.stopFails = w.writeFails = true;
  assert.equal(w.tick(T(11)).githubDown, true);
  assert.equal(w.sessions()[0].reviewStop, undefined);
  assert.match(readFileSync(join(w.dir, 'ledger.next.md'), 'utf8'), /review ended blocked/);
  assert.equal(w.sessions()[0].announcedReview, w.issues[41].pr.reports.at(-1).url);
  w.edit(l => { l.rows[0].status = 'queued'; });
  w.writeFails = false;
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.equal(w.status()[41], 'queued');
  w.stopFails = false;
  checkFreshReview(w, T(11, 10), ['review-blocked', 'owner-reply']);
});

for (const reset of [false, true]) {
  test(`#271 AC-2 a stopped reviewer can finish announcing from a stall (reset=${reset})`, () => {
    const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next: 'stalled: no progress' } });
    const path = join(w.dir, 'events.jsonl');
    mkdirSync(path);
    assert.throws(() => w.tick(T(11)), { code: 'EISDIR' });
    assert.throws(() => w.tick(T(11, 2)), { code: 'EISDIR' });
    rmSync(path, { recursive: true });
    assert.equal(w.sessions()[0].state, 'stopped');
    if (reset) w.edit(l => { l.rows[0].status = 'queued'; });
    assert.deepEqual(w.tick(T(11, 5)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['blocked', 'review ended blocked', 'er-pr50']);
    assert.deepEqual(w.pending().map(e => e.type), [...(reset ? ['owner-reply'] : []), 'review-blocked']);
  });
}

for (const [n, change, next = 'stalled: no progress'] of [
  [1, 'approval'], [2, 'closed'], [3, 'continue'],
  [4, 'approval', 'review failed 2 attempts (er-pr50)'], [4, 'approval', 'review not launched: x'],
  [5, 'unchanged'], [5, 'queued'],
]) {
  test(`#279 AC-2 case ${n} interrupted review stop with ${change} from ${next}`, () => {
    const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next } });
    const path = join(w.dir, 'events.jsonl');
    mkdirSync(path);
    assert.throws(() => w.tick(T(11)), { code: 'EISDIR' });
    rmSync(path, { recursive: true });
    assert.equal(w.sessions()[0].reviewStop, true);
    assert.equal(existsSync(join(w.dir, 'ledger.next.md')), false);
    const { pr } = w.issues[41];
    if (change === 'approval') pr.reports.push({ ...publishedRound('later', 3, 'approval-eligible'), createdAt: new Date(T(11, 2)).toISOString() });
    if (change === 'closed') pr.closed = true;
    if (change === 'continue') pr.reports[1] = publishedRound(w.records[0].runId, 2);
    if (change === 'queued') w.edit(l => { l.rows[0].status = 'queued'; });
    const judgments = change === 'queued' ? ['owner-reply', 'review-blocked'] : n === 5 ? ['review-blocked'] : [];
    for (const now of [T(11, 5), T(11, 10)]) {
      const { launched } = w.tick(now);
      assert.deepEqual(rowOf(w, 41), ['blocked', n === 5 ? 'review ended blocked' : next, 'er-pr50']);
      assert.deepEqual(launched, []);
      assert.deepEqual(w.pending().map(e => e.type), judgments);
    }
  });
}

function interruptedReviewer(rowState = { status: 'blocked', next: 'stalled: no progress' }) {
  const w = reviewerAtLimit({ verdict: 'blocked', rowState });
  w.onStop = () => { throw new Error('interrupted'); };
  assert.throws(() => w.tick(T(11)), /interrupted/);
  w.onStop = null;
  const [saved] = w.sessions();
  assert.deepEqual([saved.state, saved.reviewStop], ['limited', true]);
  return w;
}

function laterReview(w, verdict, minute) {
  w.issues[41].pr.reports.push({ ...publishedRound('later', 3, verdict), createdAt: new Date(T(11, minute)).toISOString() });
}

function checkStalledReview(w, minute) {
  assert.deepEqual(w.tick(T(11, minute)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['blocked', 'stalled: no progress', 'er-pr50']);
  assert.deepEqual(w.pending(), []);
}

function reviewerAtPrompt({ unreadable = false } = {}) {
  const w = interruptedReviewer();
  if (unreadable) {
    w.unreadable.add(w.accts[0].dir);
    checkStalledReview(w, 2);
    w.unreadable.clear();
  }
  w.set('er-pr50', 'blocked');
  delete w.logs[w.records[0].id];
  return w;
}

test('#283 AC-4 case 1 a prompt after an interrupted stop keeps the stall', () => {
  const w = reviewerAtPrompt();
  checkStalledReview(w, 5);
  assert.equal(w.sessions()[0].reviewStop, true);
});

for (const unreadable of [false, true]) {
  test(`#283 AC-4 case ${unreadable ? 3 : 2} approval after a prompt cannot release the stall (unreadable=${unreadable})`, () => {
    const w = reviewerAtPrompt({ unreadable });
    const rows = [];
    for (const [minute, state] of [[5, 'blocked'], [10, 'working'], [15, 'done'], [20, 'done']]) {
      if (minute === 15) laterReview(w, 'approval-eligible', 12);
      w.set('er-pr50', state);
      assert.deepEqual(w.tick(T(11, minute)).launched, []);
      rows.push(rowOf(w, 41));
    }
    assert.deepEqual(rows, Array(4).fill(['blocked', 'stalled: no progress', 'er-pr50']));
    assert.deepEqual(w.pending(), []);
  });
}

for (const state of ['done', 'stopped']) {
  test(`#283 AC-4 case 4 a reviewer ${state} after a prompt announces only the blocked report`, () => {
    const w = reviewerAtPrompt();
    assert.deepEqual(w.tick(T(11, 5)).launched, []);
    w.set('er-pr50', state);
    checkReviewEnd(w, 'blocked', T(11, 10), []);
    checkReviewEnd(w, 'blocked', T(11, 15), []);
  });
}

test('#283 AC-4 case 5 reset at a prompt shows the input wait and permits a later merge', () => {
  const w = reviewerAtPrompt();
  checkStalledReview(w, 5);
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11, 10)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['blocked', 'er-pr50 needs input', 'er-pr50']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'session-blocked']);
  w.set('er-pr50', 'working');
  assert.deepEqual(w.tick(T(11, 15)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['reviewing', '', 'er-pr50']);
  laterReview(w, 'approval-eligible', 17);
  w.set('er-pr50', 'done');
  assert.deepEqual(w.tick(T(11, 20)).launched, ['er-pr50m']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'session-blocked']);
});

for (const marked of [false, true]) {
  test(`#283 AC-4 case 6 a prompt in review needs input (marked=${marked})`, () => {
    const w = marked ? interruptedReviewer({ status: 'reviewing' }) : reviewerAtLimit({ verdict: 'blocked' });
    w.set('er-pr50', 'blocked');
    delete w.logs[w.records[0].id];
    assert.deepEqual(w.tick(T(11, 5)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['blocked', 'er-pr50 needs input', 'er-pr50']);
    assert.deepEqual(w.pending().map(e => e.type), ['session-blocked']);
  });
}

test('#281 AC-2 case 1 a working reviewer leaves the stall in place', () => {
  const w = interruptedReviewer();
  w.set('er-pr50', 'working');
  checkStalledReview(w, 5);
});

test('#281 AC-2 case 2 approval after resuming cannot release the stall', () => {
  const w = interruptedReviewer();
  w.set('er-pr50', 'working');
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  laterReview(w, 'approval-eligible', 7);
  w.set('er-pr50', 'done');
  checkStalledReview(w, 10);
  checkStalledReview(w, 15);
});

for (const report of ['same', 'newer']) {
  test(`#281 AC-2 case 3 the resumed reviewer announces the ${report} blocked report once`, () => {
    const w = interruptedReviewer();
    w.set('er-pr50', 'working');
    checkStalledReview(w, 5);
    if (report === 'newer') laterReview(w, 'blocked', 7);
    w.set('er-pr50', 'done');
    checkReviewEnd(w, 'blocked', T(11, 10), []);
    checkReviewEnd(w, 'blocked', T(11, 15), []);
    assert.equal(w.sessions()[0].announcedReview, w.issues[41].pr.reports.at(-1).url);
  });
}

test('#281 AC-2 case 4 reset while working allows a later approval to launch the merge', () => {
  const w = interruptedReviewer();
  w.set('er-pr50', 'working');
  checkStalledReview(w, 5);
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11, 10)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['reviewing', '', 'er-pr50']);
  laterReview(w, 'approval-eligible', 12);
  w.set('er-pr50', 'done');
  assert.deepEqual(w.tick(T(11, 15)).launched, ['er-pr50m']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
});

for (const [ticks, reset] of [[1, false], [2, false], [1, true], [2, true]]) {
  test(`#281 AC-2 case ${reset ? 6 : 5} announce after unreadable listings (ticks=${ticks}, reset=${reset})`, () => {
    const w = interruptedReviewer();
    w.unreadable.add(w.accts[0].dir);
    if (ticks === 2) checkStalledReview(w, 5);
    if (reset) {
      w.edit(l => { l.rows[0].status = 'queued'; });
      assert.deepEqual(w.tick(T(11, 10)).launched, []);
      assert.equal(w.status()[41], 'queued');
      assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
    } else checkStalledReview(w, 10);
    w.unreadable.clear();
    for (const minute of [15, 20]) {
      assert.deepEqual(w.tick(T(11, minute)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['blocked', 'review ended blocked', 'er-pr50']);
      assert.deepEqual(w.pending().map(e => e.type), reset ? ['owner-reply', 'review-blocked'] : ['review-blocked']);
    }
  });
}

for (const change of ['approval', 'closed']) {
  test(`#281 AC-2 case 7 ${change} during an unreadable listing leaves the stall in place`, () => {
    const w = interruptedReviewer();
    w.unreadable.add(w.accts[0].dir);
    checkStalledReview(w, 5);
    if (change === 'approval') laterReview(w, 'approval-eligible', 7);
    else w.issues[41].pr.closed = true;
    w.unreadable.clear();
    checkStalledReview(w, 10);
    checkStalledReview(w, 15);
  });
}

test('#281 AC-2 case 8 announce after an unreadable listing and a working reviewer', () => {
  const w = interruptedReviewer();
  w.unreadable.add(w.accts[0].dir);
  checkStalledReview(w, 5);
  w.unreadable.clear();
  w.set('er-pr50', 'working');
  checkStalledReview(w, 10);
  w.set('er-pr50', 'done');
  checkReviewEnd(w, 'blocked', T(11, 15), []);
  checkReviewEnd(w, 'blocked', T(11, 20), []);
});

for (const [failed, immediate] of [[false, false], [false, true], [true, true]]) {
  test(`#271 AC-5 a reset after interruption between ledger and session saves (stop failed=${failed}, immediate=${immediate})`, t => {
    const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next: 'stalled: no progress' } });
    w.stopFails = failed;
    const rename = fs.renameSync;
    const writes = t.mock.method(fs, 'renameSync', (src, dest) => {
      if (dest === join(w.dir, 'sessions.json') && existsSync(join(w.dir, 'ledger.next.md'))) throw new Error('interrupted');
      return rename(src, dest);
    });
    syncBuiltinESMExports();
    try {
      w.issues[41].pr.reports = [publishedRound(w.records[0].runId, 1)];
      assert.equal(pausedTick(w, T(10, 55)).wrote, true);
      w.issues[41].pr.reports.push(publishedRound(w.records[0].runId, 2, 'blocked'));
      assert.throws(() => w.tick(T(11)), /interrupted/);
    } finally { writes.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(w.sessions()[0].announcedReview, undefined);
    assert.match(readFileSync(join(w.dir, 'ledger.next.md'), 'utf8'), /review ended blocked/);
    assert.deepEqual(w.pending().map(e => e.type), ['review-blocked']);
    if (!immediate) {
      checkReviewEnd(w, 'blocked', T(11, 3), []);
      assert.equal(w.sessions()[0].reviewStop, undefined);
      assert.equal(w.ledger().log.filter(l => l.event.includes('review ended blocked')).length, 1);
    }
    w.edit(l => { l.rows[0].status = 'queued'; });
    const now = failed ? T(11, 10) : T(11, 5);
    if (failed) {
      assert.deepEqual(w.tick(T(11, 5)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['blocked', 'review ended blocked', 'er-pr50']);
      w.edit(l => { l.rows[0].status = 'queued'; });
    }
    w.stopFails = false;
    checkFreshReview(w, now, failed ? ['review-blocked', 'owner-reply', 'owner-reply'] : ['review-blocked', 'owner-reply']);
  });
}

test('#271 AC-2 removing the row during an interrupted review stop takes precedence', () => {
  const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next: 'stalled: no progress' } });
  w.onStop = () => { throw new Error('interrupted'); };
  assert.throws(() => w.tick(T(11)), /interrupted/);
  w.edit(l => { l.rows = []; });
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.equal(w.status()[41], 'removed');
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['removed']);
});

test('#271 AC-2 launching a sibling before the flush cannot save a review announcement', () => {
  const w = reviewerAtLimit({ verdict: 'blocked' });
  w.edit(l => { l.rows.push(row(2, 42)); });
  const { start, end } = findRegion(w.body);
  writeFileSync(join(w.dir, 'ledger.last.md'), w.body.slice(start, end));
  let saved;
  w.onLaunch = () => { saved = w.sessions(); };
  w.onRead = n => { if (n === 2) throw new Error('interrupted'); };
  assert.throws(() => w.tick(T(11)), /interrupted/);
  assert.equal(saved[0].announcedReview, undefined);
  assert.equal(w.sessions()[0].announcedReview, w.issues[41].pr.reports.at(-1).url);
  checkReviewEnd(w, 'blocked', T(11, 5), []);
});

function resetAfterFailedStop() {
  const w = reviewerAtLimit({ verdict: 'blocked', attempt: 2 });
  w.logs[w.records[0].id] = "You've hit your session limit · resets 12pm (UTC)";
  w.stopFails = true;
  checkReviewEnd(w, 'blocked', T(11), []);
  w.edit(l => { l.rows[0].status = 'queued'; });
  return w;
}

function questionAfterReport(w, answered) {
  const q = ask(question41().body, new Date(T(11, 1)).toISOString());
  w.issues[41].comments = [q];
  if (answered) w.issues[41].comments.push(ask('Use CSV.', new Date(T(11, 2)).toISOString()));
  return q;
}

test('#271 AC-5 a new implementation head does not reopen the answered review question', () => {
  const w = reviewerAtLimit({ verdict: 'blocked' });
  checkReviewEnd(w, 'blocked', T(11), ['er-pr50']);
  questionAfterReport(w, true);
  w.edit(l => { Object.assign(l.rows[0], { status: 'implementing', session: 'er-i41a' }); });
  const { start, end } = findRegion(w.body);
  writeFileSync(join(w.dir, 'ledger.last.md'), w.body.slice(start, end));
  w.records = w.sessions();
  w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'done' });
  w.records.at(-1).startedAt = new Date(T(11, 3)).toISOString();
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  w.issues[41].pr.head = 'c'.repeat(40);
  checkFreshReview(w, T(11, 5), ['review-blocked']);
});

test('#271 AC-5 restoring authorization does not reopen the answered review question', () => {
  const w = reviewerAtLimit({ verdict: 'blocked' });
  checkReviewEnd(w, 'blocked', T(11), ['er-pr50']);
  questionAfterReport(w, true);
  w.edit(l => { l.rows[0].status = 'queued'; l.authorization = null; });
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.equal(rowOf(w, 41)[1], "waiting for the owner's authorization");
  w.edit(l => { l.authorization = AUTH; });
  checkFreshReview(w, T(11, 10), ['review-blocked', 'owner-reply']);
});

for (const question of ['open', 'answered', 'new']) {
  test(`#271 AC-5 the resumed reviewer ends with a question (${question})`, () => {
    const w = resetAfterFailedStop();
    const old = questionAfterReport(w, question === 'answered');
    assert.ok(w.tick(T(11, 5)).events.some(e => e.type === 'stop-failed'));
    assert.equal(w.status()[41], 'queued');
    w.set('er-pr50', 'working');
    assert.deepEqual(w.tick(T(12)).launched, []);
    assert.equal(w.sessions()[0].resetQuestion, old.url);
    const fresh = ask(old.body, new Date(T(12, 1)).toISOString());
    if (question === 'new') w.issues[41].comments.push(fresh);
    w.stopFails = false;
    w.set('er-pr50', 'done');
    if (question !== 'new') return checkFreshReview(w, T(12, 5), ['review-blocked', 'owner-reply']);
    assert.deepEqual(w.tick(T(12, 5)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', `[decision on #41](${fresh.url})`, 'er-pr50']);
    assert.deepEqual(w.pending().map(e => e.type), ['review-blocked', 'owner-reply', 'owner-question']);
  });
}

for (const prior of [false, true]) {
  test(`#271 AC-5 a new question while the reset waits takes precedence (old question=${prior})`, () => {
    const w = resetAfterFailedStop();
    if (prior) questionAfterReport(w, false);
    assert.deepEqual(w.tick(T(11, 5)).launched, []);
    assert.equal(w.status()[41], 'queued');
    const fresh = ask(question41().body, new Date(T(11, 6)).toISOString());
    (w.issues[41].comments ??= []).push(fresh);
    w.set('er-pr50', 'done');
    w.stopFails = false;
    assert.deepEqual(w.tick(T(11, 10)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['owner', `[decision on #41](${fresh.url})`, 'er-pr50']);
    assert.deepEqual(w.pending().map(e => e.type), ['review-blocked', 'owner-reply', 'owner-question']);
  });
}

test('#271 AC-5 releasing a hold does not replace the question recorded on reset', () => {
  const w = resetAfterFailedStop();
  const old = questionAfterReport(w, false);
  w.tick(T(11, 5));
  w.edit(l => { l.rows[0].status = 'hold'; });
  w.tick(T(11, 10));
  w.issues[41].comments.push(ask(old.body, new Date(T(11, 11)).toISOString()));
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11, 15)).launched, []);
  assert.equal(w.sessions()[0].resetQuestion, old.url);
  assert.equal(w.status()[41], 'owner');
});

test('#271 AC-5 a repeated stall still gets its own judgment', () => {
  const w = resumeAfterReset();
  const detail = '#41: stalled: no GitHub progress for 4 h (er-pr50)';
  queueJudgment(w.dir, { type: 'stall', task: 41, detail }, T(12, 5));
  assert.deepEqual(w.tick(T(16)).launched, []);
  assert.deepEqual(w.pending().filter(e => e.type === 'stall').map(e => e.detail), [detail, detail]);
});

test('#271 AC-5 removing a row after a failed reviewer stop records removal', () => {
  const w = resetAfterFailedStop();
  w.edit(l => { l.rows = []; });
  w.stopFails = false;
  assert.deepEqual(w.tick(T(11, 5)).stopped, ['er-pr50']);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['removed']);
});

test('#271 AC-5 the reset survives an unreadable account and a local takeover', () => {
  const w = resetAfterFailedStop();
  w.unreadable.add(w.accts[0].dir);
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.equal(w.sessions()[0].state, 'unknown');
  assert.equal(w.status()[41], 'queued');
  w.unreadable.clear();
  const disposition = publishedRound(w.records[0].runId, 3);
  disposition.body = disposition.body.replace('phase=review', 'phase=writer');
  w.issues[41].pr.reports.push(disposition);
  const result = reconcile(w.ctx(T(11, 10)));
  assert.deepEqual([result.adopted, result.unknown, result.launched], [[], [], []]);
  assert.ok(result.events.some(e => e.type === 'stop-failed'));
  assert.equal(w.status()[41], 'queued');
  assert.deepEqual(w.pending().map(e => e.type), ['review-blocked', 'owner-reply']);
  w.stopFails = false;
  checkFreshReview(w, T(11, 15), ['review-blocked', 'owner-reply']);
  assert.equal(w.sessions()[0].state, 'stopped');
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['judgment']);
});

function resumeAfterReset() {
  const w = resetAfterFailedStop();
  assert.ok(w.tick(T(11, 5)).events.some(e => e.type === 'stop-failed'));
  assert.equal(w.status()[41], 'queued');
  w.set('er-pr50', 'working');
  assert.deepEqual(w.tick(T(12)).launched, []);
  assert.equal(w.sessions()[0].state, 'working');
  return w;
}

test('#271 AC-5 an edited approval at the same URL replaces the dismissed verdict in metrics', () => {
  const w = resumeAfterReset();
  w.stopFails = false;
  w.issues[41].pr.reports.at(-1).body = publishedRound(w.records[0].runId, 2, 'approval-eligible').body;
  w.set('er-pr50', 'stopped');
  assert.deepEqual(w.tick(T(12, 5)).launched, ['er-pr50m']);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['fact reached']);
});

test('#271 AC-5 a newly stopped reviewer with a different blocked report keeps the question stop outcome', () => {
  const w = resumeAfterReset();
  w.stopFails = false;
  w.issues[41].pr.reports.push({ ...publishedRound(w.records[0].runId, 3, 'blocked'), createdAt: new Date(T(12, 1)).toISOString() });
  w.issues[41].comments = [ask(question41().body, new Date(T(12, 2)).toISOString())];
  w.set('er-pr50', 'done');
  assert.deepEqual(w.tick(T(12, 5)).stopped, ['er-pr50']);
  assert.equal(w.status()[41], 'owner');
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['fact reached']);
});

test('#271 AC-5 a resumed reviewer whose newest run reaches approval records the merge handoff', () => {
  const w = resumeAfterReset();
  w.stopFails = false;
  w.issues[41].pr.reports.push({ ...publishedRound('later', 3, 'approval-eligible'), createdAt: new Date(T(12, 2)).toISOString() });
  w.set('er-pr50', 'done');
  assert.deepEqual(w.tick(T(12, 5)).launched, ['er-pr50m']);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['fact reached']);
});

for (const state of ['done', 'stopped']) {
  test(`#271 AC-5 a later run also gets its own judgment with a ${state} reviewer without a usage limit`, () => {
    const w = reviewerAtLimit({ verdict: 'blocked' });
    w.set('er-pr50', state);
    checkReviewEnd(w, 'blocked', T(11), []);
    assert.equal(w.sessions()[0].limited, undefined);
    const report = { ...publishedRound('later', 3, 'blocked'), createdAt: new Date(T(11, 1)).toISOString() };
    w.issues[41].pr.reports.push(report);
    w.edit(l => { l.rows[0].status = 'queued'; });
    assert.deepEqual(w.tick(T(11, 5)).launched, []);
    assert.deepEqual(rowOf(w, 41), ['blocked', 'review ended blocked', 'er-pr50']);
    assert.equal(w.sessions()[0].announcedReview, report.url);
    w.edit(l => { l.rows[0].status = 'queued'; });
    checkFreshReview(w, T(11, 10), ['review-blocked', 'owner-reply', 'review-blocked', 'owner-reply']);
  });
}

test('#271 AC-5 dismissing a report does not dismiss a later four-hour stall', () => {
  const w = resumeAfterReset();
  assert.deepEqual(w.tick(T(16)).launched, []);
  const stalled = rowOf(w, 41);
  assert.match(stalled[1], /^stalled:/);
  w.stopFails = false;
  w.set('er-pr50', 'blocked');
  assert.deepEqual(w.tick(T(16, 5)).launched, []);
  assert.deepEqual(rowOf(w, 41), stalled);
  assert.deepEqual(w.pending().map(e => e.type), ['review-blocked', 'owner-reply', 'stall']);
  w.edit(l => { l.rows[0].status = 'queued'; });
  checkFreshReview(w, T(16, 10), ['review-blocked', 'owner-reply', 'stall', 'owner-reply']);
});

for (const state of ['done', 'stopped', 'blocked']) {
  test(`#271 AC-5 a resumed reviewer with no new report ends ${state} after the reset`, () => {
    const w = resumeAfterReset();
    w.stopFails = false;
    w.set('er-pr50', state);
    checkFreshReview(w, T(12, 5), ['review-blocked', 'owner-reply']);
    w.set('er-pr50', 'stopped');
    w.tick(T(12, 15));
    assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['judgment']);
  });
}

for (const state of ['done', 'blocked']) {
  for (const timing of ['before reset', 'queued', 'resumed']) {
    test(`#271 AC-5 a new terminal report is announced once (${timing}, ${state})`, () => {
      const w = timing === 'resumed' ? resumeAfterReset() : resetAfterFailedStop();
      if (timing === 'queued') assert.ok(w.tick(T(11, 5)).events.some(e => e.type === 'stop-failed'));
      const verdict = timing === 'queued' ? 'budget-exhausted' : 'blocked';
      const report = { ...publishedRound(w.records[0].runId, 3, verdict), createdAt: new Date(T(12, 2)).toISOString() };
      w.issues[41].pr.reports.push(report);
      w.set('er-pr50', state);
      const expected = ['review-blocked', 'owner-reply', `review-${verdict}`];
      for (const now of [T(12, 5), T(12, 10)]) {
        assert.deepEqual(w.tick(now).launched, []);
        assert.deepEqual(rowOf(w, 41), ['blocked', `review ended ${verdict}`, 'er-pr50']);
        assert.deepEqual(w.pending().map(e => e.type), expected);
      }
      assert.equal(w.sessions()[0].announcedReview, report.url);
      w.stopFails = false;
      w.edit(l => { l.rows[0].status = 'queued'; });
      checkFreshReview(w, T(12, 15), [...expected, 'owner-reply']);
    });
  }

  for (const verdict of ['continue', 'approval-eligible']) {
    test(`#271 AC-5 a resumed reviewer reports ${verdict} and is listed ${state}`, () => {
      const w = resumeAfterReset();
      w.stopFails = false;
      w.issues[41].pr.reports.push({ ...publishedRound(w.records[0].runId, 3, verdict), createdAt: new Date(T(12, 2)).toISOString() });
      w.set('er-pr50', state);
      const { launched } = w.tick(T(12, 5));
      if (verdict === 'approval-eligible') assert.deepEqual(launched, ['er-pr50m']);
      else if (state === 'blocked') {
        assert.deepEqual(launched, ['er-pr502']);
        assert.equal(w.sessions().at(-1).runId, w.records[0].runId);
        assert.equal(w.sessions().at(-1).attempt, 2);
      } else {
        assert.deepEqual(launched, []);
        assert.equal(rowOf(w, 41)[1], 'review failed 2 attempts (er-pr50)');
      }
      if (launched.length) assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome),
        [verdict === 'approval-eligible' ? 'fact reached' : 'retried']);
      assert.deepEqual(w.pending().map(e => e.type), ['review-blocked', 'owner-reply',
        ...(!launched.length ? ['stage-failed'] : [])]);
    });
  }
}

for (const reset of [false, true]) {
  test(`#271 AC-5 metrics follow the announcement of a second blocked report (reset=${reset})`, () => {
    const w = reviewerAtLimit({ verdict: 'blocked' });
    w.stopFails = true;
    checkReviewEnd(w, 'blocked', T(11), []);
    w.issues[41].pr.reports.push({ ...publishedRound(w.records[0].runId, 3, 'blocked'), createdAt: new Date(T(11, 1)).toISOString() });
    if (reset) w.edit(l => { l.rows[0].status = 'queued'; });
    w.stopFails = false;
    assert.deepEqual(w.tick(T(11, 5)).stopped, ['er-pr50']);
    assert.equal(w.pending().filter(e => e.type === 'review-blocked').length, reset ? 2 : 1);
    assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), [reset ? 'judgment' : 'fact reached']);
  });
}

test('#271 AC-5 a limited reviewer stopped on a legacy result row keeps its judgment outcome', () => {
  const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next: 'review ended blocked' } });
  w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'done' });
  assert.deepEqual(w.tick(T(11)).stopped, ['er-pr50', 'er-i41a']);
  assert.deepEqual(w.pending(), []);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['judgment', 'fact reached']);
});

test('#271 AC-5 a stopped reviewer without an announcement URL still accepts a reset', () => {
  const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next: 'review ended blocked' } });
  w.set('er-pr50', 'stopped');
  w.edit(l => { l.rows[0].status = 'queued'; });
  checkFreshReview(w, T(11), ['owner-reply']);
});

test('#271 AC-5 a reset after a new continue report from a done reviewer resumes at attempt one', () => {
  const w = resetAfterFailedStop();
  w.set('er-pr50', 'done');
  w.issues[41].pr.reports.push({ ...publishedRound(w.records[0].runId, 3), createdAt: new Date(T(11, 1)).toISOString() });
  assert.deepEqual(w.tick(T(11, 5)).launched, ['er-pr502']);
  const replacement = w.sessions().at(-1);
  assert.deepEqual([replacement.runId, replacement.attempt], [w.records[0].runId, 1]);
  assert.deepEqual(w.pending().map(e => e.type), ['review-blocked', 'owner-reply']);
});

test('#271 AC-5 a limited reviewer without an announcement URL shows the result on the first reset', () => {
  const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next: 'review ended blocked' } });
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.deepEqual(rowOf(w, 41), ['blocked', 'review ended blocked', 'er-pr50']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'review-blocked']);
  w.edit(l => { l.rows[0].status = 'queued'; });
  checkFreshReview(w, T(11, 5), ['owner-reply', 'review-blocked', 'owner-reply']);
});

test('#271 AC-5 retries the stop after a reset even while the only account cools', () => {
  const w = reviewerAtLimit({ verdict: 'blocked', accounts: ['A1'] });
  w.stopFails = true;
  checkReviewEnd(w, 'blocked', T(11), []);
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.ok(w.tick(T(11, 5)).events.some(e => e.type === 'stop-failed'));
  assert.equal(w.status()[41], 'queued');
  w.stopFails = false;
  const { stopped, launched } = w.tick(T(11, 10));
  assert.deepEqual([stopped, launched], [['er-pr50'], []]);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['judgment']);
  assert.deepEqual(w.tick(T(17)).launched, ['er-pr502']);
});

test('#271 AC-5 case 2 a reset before the announcement still shows the result', () => {
  const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next: 'stalled: no progress' } });
  w.edit(l => { l.rows[0].status = 'queued'; });
  const { stopped, launched } = w.tick(T(11));
  assert.deepEqual([stopped, launched], [['er-pr50'], []]);
  assert.deepEqual(rowOf(w, 41), ['blocked', 'review ended blocked', 'er-pr50']);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'review-blocked']);
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11, 5)).launched, ['er-pr502']);
});

test('#271 AC-5 a reset before the first announcement does not set a reviewer question baseline', () => {
  const w = reviewerAtLimit({ verdict: 'blocked', rowState: { status: 'blocked', next: 'stalled: no progress' } });
  w.issues[41].comments = [question41()];
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11)).stopped, ['er-pr50']);
  assert.equal(w.sessions()[0].resetQuestion, undefined);
  assert.deepEqual(w.pending().map(e => e.type), ['owner-reply', 'review-blocked']);
});

test('#271 AC-2 a report without a URL cannot match an unannounced reviewer at a question stop', () => {
  const w = reviewerAtLimit({ verdict: 'blocked' });
  delete w.issues[41].pr.reports.at(-1).url;
  w.issues[41].comments = [question41()];
  assert.deepEqual(w.tick(T(11)).stopped, ['er-pr50']);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['fact reached']);
});

function adoptedReviewerAtLimit({ input = false, reports = [publishedRound('previous', 1, 'blocked')] } = {}) {
  const w = world({ accounts: ['A1', 'A2'], rows: [row(1, 41)] });
  w.issues[41] = { pr: { number: 50, reports } };
  const id = w.agent('er-pr50', { state: 'working', record: false });
  assert.ok(w.tick(T(10, 15)).events.some(e => e.type === 'adopt' && e.session === 'er-pr50'));
  assert.equal(w.sessions()[0].runId, undefined);
  w.set('er-pr50', 'blocked');
  if (input) {
    w.logs[id] = 'Which option should I use?';
    w.tick(T(10, 30));
    assert.deepEqual(rowOf(w, 41), ['blocked', 'er-pr50 needs input', 'er-pr50']);
  }
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
  return w;
}

for (const listedStart of [true, false]) {
  test(`#271 AC-4 case 1 done adoption ignores an earlier blocked run (listed start=${listedStart})`, () => {
    const w = world({ rows: [row(1, 41)] });
    w.issues[41] = { pr: { number: 50, reports: [publishedRound('previous', 1, 'blocked')] } };
    w.agent('er-pr50', { state: 'working', record: false });
    if (listedStart) w.agents[w.accts[0].dir][0].startedAt = T(10, 5);
    assert.ok(w.tick(T(10, 15)).events.some(e => e.type === 'adopt'));
    w.set('er-pr50', 'done');
    assert.deepEqual(w.tick(T(11)).launched, ['er-pr502']);
    const replacement = w.sessions().at(-1);
    assert.ok(replacement.runId && replacement.runId !== 'previous');
    assert.deepEqual(w.pending(), []);
  });
}

for (const takeover of [false, true]) {
  for (const before of [true, false]) {
    test(`#271 AC-4 case 2 limited reviewer blocked ${before ? 'before' : 'after'} adoption by ${takeover ? 'takeover' : 'tick'}`, () => {
      const start = takeover ? { status: 'reviewing', session: 'er-pr50', pr: 50 } : {};
      const w = world({ accounts: ['A1', 'A2'], rows: [row(1, 41, start)] });
      const reports = [{ ...publishedRound('adopted', 1), createdAt: new Date(T(10, 10)).toISOString() }];
      const end = { ...publishedRound('adopted', 2, 'blocked'), createdAt: new Date(T(10, before ? 12 : 45)).toISOString() };
      if (before) reports.push(end);
      w.issues[41] = { pr: { number: 50, reports } };
      const id = w.agent('er-pr50', { state: 'working', record: false });
      w.agents[w.accts[0].dir][0].startedAt = T(10, 5);
      if (takeover) assert.deepEqual(reconcile(w.ctx(T(10, 15))).adopted, ['er-pr50']);
      else assert.ok(w.tick(T(10, 15)).events.some(e => e.type === 'adopt'));
      assert.equal(w.sessions()[0].startedAt, new Date(T(10, 15)).toISOString());
      if (!before) reports.push(end);
      w.set('er-pr50', 'blocked');
      w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
      checkReviewEnd(w, 'blocked', T(11), ['er-pr50']);
    });
  }
}

for (const limited of [true, false]) {
  test(`#271 AC-4 match a ${limited ? 'limited' : 'done'} reviewer after a failed listing at takeover`, () => {
    const w = world({ accounts: ['A1', 'A2'], rows: [row(1, 41, { status: 'reviewing', session: 'er-pr50', pr: 50 })] });
    const report = { ...publishedRound('adopted', 1, 'blocked'), createdAt: new Date(T(10, 12)).toISOString() };
    w.issues[41] = { pr: { number: 50, reports: [report] } };
    const id = w.agent('er-pr50', { state: limited ? 'blocked' : 'done', record: false });
    if (limited) w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
    w.agents[w.accts[0].dir][0].startedAt = T(10, 5);
    w.unreadable.add(w.accts[0].dir);
    assert.deepEqual(reconcile(w.ctx(T(10, 15))).unknown, ['er-pr50']);
    assert.equal(w.sessions()[0].state, 'unknown');
    w.unreadable.clear();
    w.agent('er-pr50', { alias: 'A2', state: 'working', record: false });
    const { launched, stopped } = w.tick(T(11));
    assert.deepEqual([launched, stopped], [[], limited ? ['er-pr50'] : []]);
    const [adopted] = w.sessions();
    assert.deepEqual([adopted.id, Date.parse(adopted.listedStart), Date.parse(adopted.startedAt)], [id, T(10, 5), T(10, 15)]);
    assert.deepEqual(rowOf(w, 41), ['blocked', 'review ended blocked', 'er-pr50']);
    assert.deepEqual(w.tick(T(11, 5)).launched, []);
    assert.deepEqual(w.pending().map(e => e.type), ['session-unknown', 'review-blocked']);
  });

  test(`#271 AC-4 an adopted ${limited ? 'limited' : 'done'} reviewer that resumed an older run announces its own result`, () => {
    const w = world({ accounts: ['A1', 'A2'], rows: [row(1, 41)] });
    w.issues[41] = { pr: { number: 50, reports: [
      { ...publishedRound('resumed', 1), createdAt: new Date(T(9)).toISOString() },
      { ...publishedRound('resumed', 2, 'blocked'), createdAt: new Date(T(10, 12)).toISOString() }] } };
    const id = w.agent('er-pr50', { state: 'working', record: false });
    w.agents[w.accts[0].dir][0].startedAt = T(10, 5);
    assert.ok(w.tick(T(10, 15)).events.some(e => e.type === 'adopt'));
    w.set('er-pr50', limited ? 'blocked' : 'done');
    if (limited) w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
    checkReviewEnd(w, 'blocked', T(11), limited ? ['er-pr50'] : []);
  });
}

test('#271 AC-4 after an owner reset the ended own run gives way to a later unfinished run', () => {
  const w = reviewerAtLimit({ verdict: 'blocked' });
  w.issues[41].pr.reports.push({ ...publishedRound('later', 1), createdAt: new Date(T(10, 20)).toISOString() });
  checkReviewEnd(w, 'blocked', T(11), ['er-pr50']);
  assert.equal(w.pending()[0].detail, `#41: review ended blocked [report](${w.issues[41].pr.reports[1].url})`);
  w.edit(l => { l.rows[0].status = 'queued'; });
  assert.deepEqual(w.tick(T(11, 5)).launched, []);
  assert.match(JSON.stringify(w.pending().find(e => e.type === 'launch-refused')?.detail), /later/); // its roles are not on record
});

for (const [n, later] of [['3', 'blocked'], ['4', null], ['5a', 'continue'], ['5b', 'approval-eligible'], ['8', 'blocked']]) {
  test(`#271 AC-4 case ${n} replace a limited reviewer with ${later ? `a later ${later} run` : 'no published run'}`, () => {
    const w = later ? reviewerAtLimit({ verdict: 'continue' }) : adoptedReviewerAtLimit({ reports: [] });
    if (later) w.issues[41].pr.reports.push({ ...publishedRound('later', 1, later, BASE), createdAt: new Date(T(10, 20)).toISOString() });
    configure(w, { rounds: '12' });
    if (n === '3' || n === '4') {
      w.launchFails = true;
      const first = w.tick(T(11));
      assert.deepEqual([first.stopped, first.launched], [['er-pr50'], []]);
      assert.ok(first.events.some(e => e.type === 'launch-failed'));
      w.launchFails = false;
    }
    assert.deepEqual(w.tick(T(11, 5)).launched, ['er-pr502']);
    const replacement = w.sessions().at(-1);
    if (later) assert.deepEqual([replacement.runId, replacement.rounds], [w.records[0].runId, 10]);
    else assert.ok(replacement.runId);
    assert.deepEqual(w.pending(), []);
  });
}

for (const [n, input] of [[1, false], [2, true]]) {
  test(`#269 AC-3 case ${n} limited reviewer announces a run first reported at or after adoption`, async () => {
    const w = adoptedReviewerAtLimit({ input });
    if (input) assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events.map(e => e.type), ['session-blocked']);
    const first = input ? T(10, 35) : T(10, 15);
    w.issues[41].pr.reports.push(
      { ...publishedRound('adopted', 1), createdAt: new Date(first).toISOString() },
      { ...publishedRound('adopted', 2, 'budget-exhausted'), createdAt: new Date(T(10, 45)).toISOString() });
    checkReviewEnd(w, 'budget-exhausted', T(11), ['er-pr50']);
    checkReviewEnd(w, 'budget-exhausted', T(11, 5), []);
    checkReviewEnd(w, 'budget-exhausted', T(17), []);
  });

  for (const verdict of ['blocked', 'budget-exhausted']) {
    test(`#269 AC-3 case ${n} resumed reviewer announces ${verdict} once at its next usage limit`, async () => {
      const w = reviewerAtLimit({ attempt: 2, accounts: ['A1', 'A2', 'A3'] });
      const first = w.records[0];
      const reports = w.issues[41].pr.reports;
      reports.push({ ...publishedRound(first.runId, 1, 'continue'), createdAt: new Date(T(10, 30)).toISOString() });
      const { stopped, launched } = w.tick(T(11));
      assert.deepEqual([stopped, launched], [['er-pr50'], ['er-pr502']]);
      const resumed = w.sessions().at(-1);
      assert.deepEqual([resumed.runId, resumed.attempt], [first.runId, 2]);
      assert.ok(Date.parse(reports[0].createdAt) < Date.parse(resumed.startedAt));
      assert.deepEqual(rowOf(w, 41), ['reviewing', '', 'er-pr502']);

      w.set('er-pr502', 'blocked');
      if (input) {
        assert.deepEqual(w.tick(T(11, 5)).launched, []);
        assert.deepEqual(rowOf(w, 41), ['blocked', 'er-pr502 needs input', 'er-pr502']);
        assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events.map(e => e.type), ['session-blocked']);
      }
      reports.push({ ...publishedRound(resumed.runId, 2, verdict), createdAt: new Date(T(11, 10)).toISOString() });
      w.logs[resumed.id] = "You've hit your session limit · resets 4pm (UTC)";
      for (const [now, stops] of [[T(11, 15), ['er-pr502']], [T(11, 20), []], [T(17), []]]) {
        const result = w.tick(now);
        assert.deepEqual(rowOf(w, 41), ['blocked', `review ended ${verdict}`, 'er-pr502']);
        assert.deepEqual([result.stopped, result.launched], [stops, []]);
        assert.deepEqual(w.pending().map(e => [e.task, e.type]), [[41, `review-${verdict}`]]);
      }
      assert.equal(w.sessions().at(-1).limited, true);
      assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => [m.name, m.outcome]), [['er-pr50', 'retried'], ['er-pr502', 'judgment']]);
    });
  }

  for (const later of ['blocked', 'budget-exhausted', 'continue']) {
    test(`#269 AC-3 case ${n} limited reviewer announces its own blocked run despite a later ${later} report`, () => {
      const w = reviewerAtLimit({ verdict: 'blocked', input });
      w.issues[41].pr.reports.push({ ...publishedRound('later', 1, later), createdAt: new Date(T(10, 15)).toISOString() });
      checkReviewEnd(w, 'blocked', T(11), ['er-pr50']);
      checkReviewEnd(w, 'blocked', T(11, 5), []);
      checkReviewEnd(w, 'blocked', T(17), []);
    });
  }
}

test('#269 AC-3 case 5 an adopted limited reviewer with no published run starts a fresh run', () => {
  const w = world({ accounts: ['A1', 'A2'], rows: [row(1, 41)] });
  w.issues[41] = { pr: { number: 50 } };
  const id = w.agent('er-pr50', { state: 'working', record: false });
  assert.ok(w.tick(T(10, 15)).events.some(e => e.type === 'adopt'));
  w.set('er-pr50', 'blocked');
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
  const { stopped, launched } = w.tick(T(11));
  assert.deepEqual([stopped, launched], [['er-pr50'], ['er-pr502']]);
  const replacement = w.sessions().at(-1);
  assert.ok(replacement.runId);
  assert.equal(replacement.attempt, 1);
  assert.deepEqual(w.pending(), []);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['retried']);
});

test('#269 AC-3 case 5 an adopted limited reviewer without a run ID ignores an earlier blocked run', () => {
  const w = adoptedReviewerAtLimit();
  const { stopped, launched } = w.tick(T(11));
  assert.deepEqual([stopped, launched], [['er-pr50'], ['er-pr502']]);
  const replacement = w.sessions().at(-1);
  assert.deepEqual([replacement.stage, replacement.attempt], ['review', 1]);
  assert.ok(replacement.runId && replacement.runId !== 'previous');
  assert.deepEqual(w.pending(), []);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['retried']);
});

test('#269 AC-3 an earlier blocked run cannot clear an adopted reviewer’s input wait at its limit', () => {
  const w = adoptedReviewerAtLimit({ input: true });
  const { stopped, launched } = w.tick(T(11));
  assert.deepEqual([stopped, launched], [[], []]);
  assert.deepEqual(rowOf(w, 41), ['blocked', 'er-pr50 needs input', 'er-pr50']);
  assert.deepEqual(w.pending().map(e => e.type), ['session-blocked']);
});

for (const report of ['no report', 'continue', 'earlier run blocked', 'continue before a later blocked run']) {
  test(`#269 AC-3 case 5 limited reviewer resumes the same run and attempt (${report})`, () => {
    const w = reviewerAtLimit({ verdict: report.startsWith('continue') ? 'continue' : null, attempt: 2 });
    if (report === 'earlier run blocked') {
      const older = publishedRound('previous', 1, 'blocked');
      older.createdAt = new Date(T(9)).toISOString();
      w.issues[41].pr.reports.push(older);
    } else if (report === 'continue before a later blocked run') {
      w.issues[41].pr.reports.push({ ...publishedRound('later', 1, 'blocked'), createdAt: new Date(T(10, 15)).toISOString() });
    }
    const { stopped, launched } = w.tick(T(11));
    assert.deepEqual([stopped, launched], [['er-pr50'], ['er-pr502']]);
    const replacement = w.sessions().at(-1);
    assert.deepEqual([replacement.runId, replacement.attempt], [w.records[0].runId, 2]);
    assert.deepEqual(w.pending(), []);
    assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['retried']);
  });
}

function replacedReview(over = {}) {
  const w = world({ accounts: ['A1', 'A2'], rows: [row(1, 41, { status: 'reviewing', session: 'er-pr49', pr: 49, ...over })] });
  const id = w.agent('er-pr49', { stage: 'review', issue: 41, pr: 49, state: 'blocked' });
  w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
  w.issues[41] = { pr: { number: 50 }, mention: { number: 49, closed: true } };
  return w;
}

for (const from of ['reviewing', 'the input wait']) {
  for (const verdict of ['blocked', 'budget-exhausted']) {
    test(`#269 AC-3 done reviewer announces ${verdict} from ${from} despite a limited reviewer of the replaced PR`, () => {
      const w = replacedReview();
      w.unreadable.add(w.accts[0].dir);
      assert.deepEqual(w.tick(T(10, 10)).launched, []);
      w.unreadable.clear();
      assert.deepEqual(w.tick(T(10, 15)).launched, ['er-pr50']);
      w.set('er-pr49', 'blocked'); // The old account lists the retired reviewer at its limit again.
      if (from === 'the input wait') {
        w.set('er-pr50', 'blocked');
        w.tick(T(10, 20));
        assert.deepEqual(rowOf(w, 41), ['blocked', 'er-pr50 needs input', 'er-pr50']);
      }
      const before = w.pending().length;
      w.set('er-pr50', 'done');
      const report = publishedRound(w.sessions().at(-1).runId, 1, verdict);
      w.issues[41].pr.reports = [{ ...report, createdAt: new Date(T(10, 25)).toISOString() }];
      for (const now of [T(11), T(11, 5)]) {
        const { launched, stopped } = w.tick(now);
        assert.deepEqual(rowOf(w, 41), ['blocked', `review ended ${verdict}`, 'er-pr50']);
        assert.deepEqual([launched, stopped], [[], []]);
        assert.equal(w.sessions()[0].state, 'limited');
        assert.deepEqual(w.pending().slice(before).map(e => e.type), [`review-${verdict}`]);
      }
    });
  }
}

for (const state of ['done', 'limited']) {
  test(`#269 AC-3 a ${state} reviewer’s result keeps the input wait naming the limited reviewer of the replaced PR`, () => {
    const w = replacedReview({ status: 'blocked', next: 'er-pr49 needs input', session: 'er-pr50', pr: 50 });
    const id = w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50, alias: 'A2', state: state === 'limited' ? 'blocked' : state });
    if (state === 'limited') w.logs[id] = "You've hit your session limit · resets 4pm (UTC)";
    w.issues[41].pr.reports = [publishedRound(w.records[1].runId, 1, 'blocked')];
    const { stopped, launched } = w.tick(T(11));
    assert.deepEqual([stopped, launched], [[], []]);
    assert.deepEqual(rowOf(w, 41), ['blocked', 'er-pr49 needs input', 'er-pr50']);
    assert.deepEqual(w.pending(), []);
  });
}

test('#269 AC-3 case 5 a limited reviewer of the replaced PR ignores the new PR’s blocked run', () => {
  const w = replacedReview();
  w.issues[41].pr.reports = [publishedRound('other', 1, 'blocked')];
  const { stopped, launched } = w.tick(T(11));
  assert.deepEqual([stopped, launched], [['er-pr49'], ['er-pr50']]);
  const replacement = w.sessions().at(-1);
  assert.deepEqual([replacement.pr, replacement.attempt], [50, 1]);
  assert.ok(replacement.runId && replacement.runId !== 'other');
  assert.deepEqual(w.pending(), []);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['retried']);
});

test('#269 AC-3 case 6 an unanswered owner question precedes a limited reviewer’s blocked report', () => {
  const w = reviewerAtLimit({ verdict: 'blocked' });
  w.issues[41].comments = [question41()];
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.equal(w.status()[41], 'owner');
  assert.deepEqual(w.pending().map(e => e.type), ['owner-question']);
  assert.deepEqual(lines(join(w.dir, 'metrics.jsonl')).map(m => m.outcome), ['fact reached']);
});

function limitedReviewer() {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', session: 'er-pr50', pr: 50 })] });
  w.agent('er-pr50', { stage: 'review', issue: 41, pr: 50, state: 'working' });
  w.issues[41] = { pr: { number: 50, reports: [publishedRound(w.records[0].runId, 1)] } };
  writeTranscript(w.accts[0], w.records[0].sessionId, [graceNote, turnEnd]);
  assert.deepEqual(w.tick(T(11)).launched, []);
  assert.deepEqual([w.status()[41], w.sessions()[0].state], ['reviewing', 'limited']);
  return w;
}

for (const [from, state, verdict] of [['the input wait', 'done', 'blocked'], ['reviewing', 'stopped', 'budget-exhausted']]) {
  test(`#267 AC-3 ${state} reviewer announces ${verdict} once from ${from} after a usage limit`, () => {
    const w = limitedReviewer();
    if (from === 'the input wait') {
      w.set('er-pr50', 'blocked');
      w.logs[w.records[0].id] = 'Which option should I use?';
      assert.deepEqual(w.tick(T(11, 5)).launched, []);
      assert.deepEqual(rowOf(w, 41), ['blocked', 'er-pr50 needs input', 'er-pr50']);
    }
    const before = w.pending().length;
    w.set('er-pr50', state);
    w.issues[41].pr.reports.push(publishedRound(w.records[0].runId, 2, verdict));
    for (const now of [T(11, 10), T(12)]) {
      assert.deepEqual(w.tick(now).launched, []);
      assert.deepEqual(rowOf(w, 41), ['blocked', `review ended ${verdict}`, 'er-pr50']);
      assert.deepEqual(w.pending().slice(before).map(e => e.type), [`review-${verdict}`]);
    }
  });
}

test('#267 AC-3 a usage limit after continue preserves the review run and attempt', () => {
  const w = limitedReviewer();
  w.set('er-pr50', 'stopped');
  assert.deepEqual(w.tick(T(12)).launched, ['er-pr502']);
  const retry = w.sessions().at(-1);
  assert.deepEqual([retry.attempt, retry.runId], [1, w.records[0].runId]);
});

test('automatic review relaunch passes the unfinished ID and original budget, and rotates after a terminal review', () => {
  for (const [verdict, legacy] of [['continue', false], ['continue', true], ['approval-eligible', false]]) {
    const w = world({ rows: [row(1, 41)] });
    configure(w, { reviewer_model: 'example-model', reviewer_effort: 'high' });
    const pr = { number: 50 };
    w.issues[41] = { pr };
    assert.deepEqual(w.tick(T(10)).launched, ['er-pr50']);
    const original = w.sessions()[0].runId;
    if (legacy) {
      const records = w.sessions();
      delete records[0].reviewConfig; // the launch event still has the delivered role settings
      writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(records));
    }
    pr.reports = [publishedRound(original, 1, verdict, BASE)];
    if (verdict === 'continue') {
      const writer = publishedRound(original, 1, 'blocked');
      writer.body = writer.body.replace('phase=review', 'phase=writer');
      pr.reports.push(writer);
    }
    configure(w, { rounds: '12' });
    w.set('er-pr50', 'stopped');
    assert.deepEqual(w.tick(T(11)).launched, ['er-pr502']);
    const { runId, rounds } = w.sessions().at(-1);
    assert.equal(runId === original, verdict === 'continue');
    assert.equal(rounds, verdict === 'continue' ? 10 : 12);
    const args = w.launches().at(-1).args;
    assert.ok(args.at(-2).includes(`Use ${runId} as the run ID`));
    assert.equal(args.at(-1), `/dev-review-pr pr=50 ${rounds} codex claude`);
  }
});

test('review-long counts distinct published rounds across runs on the same PR', () => {
  const w = world({ rows: [
    row(1, 41, { status: 'reviewing', pr: 50, session: 'er-pr50' }),
    row(2, 42, { status: 'reviewing', pr: 51, session: 'er-pr51' }),
  ] });
  for (const [issue, pr] of [[41, 50], [42, 51]]) w.agent(`er-pr${pr}`, { stage: 'review', issue, pr, state: 'working' });
  const reports = [1, 2, 3].map(r => publishedRound('first', r));
  const publish = (run, round, phase) => {
    const report = publishedRound(run, round);
    report.body = report.body.replace('phase=review', `phase=${phase}`);
    report.createdAt = new Date(T(10, reports.length + 1)).toISOString();
    report.url = `https://github.com/${REPO}/pull/50#issuecomment-${reports.length + 1}`;
    reports.push(report);
    return report.url;
  };
  publish('second', 1, 'review');
  publish('second', 1, 'writer');
  w.issues[41] = { pr: { number: 50, reports } };
  w.issues[42] = { pr: { number: 51, reports: [roundReport(REPO, 51, 1, 5)] } };
  configure(w, { review_long_round: '5' });
  w.tick(T(11));
  assert.deepEqual(w.pending(), []);
  const crossing = publish('second', 2, 'review');
  publish('second', 2, 'writer');
  w.tick(T(11, 1));
  w.tick(T(11, 2));
  assert.deepEqual(w.pending().map(e => [e.type, e.detail.run, e.detail.round, e.detail.publishedRounds, e.detail.url]),
    [['review-long', 'second', 2, 5, crossing]]);
  assert.equal(w.status()[41], 'reviewing');
  assert.deepEqual(w.launches(), []);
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

test('a new proposal and beyond-AC fix each reach the owner once while auto merge proceeds', async () => {
  const w = reviewWorld();
  const calls = [];
  const gh = w.gh;
  w.gh = args => { calls.push(args); return gh(args); };
  w.report(1, 'Reviewed the change.\n| F001 | fixed-pending-review | — | Restore accepted behaviour. |');
  w.tick(T(11));
  assert.deepEqual(w.pending(), []);

  const proposal = w.report(1, '| Scope proposal S1 | Offer a preview? |');
  w.tick(T(11, 1));
  assert.equal(w.pending().length, 1);
  const [notice] = w.pending();
  assert.deepEqual([notice.type, notice.task, notice.detail], ['review-item', 41,
    { pr: 50, kind: 'Scope proposal', id: 'S1', description: 'Offer a preview?', url: proposal.url }]);
  w.tick(T(11, 2));
  assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events, [notice]);
  assert.equal(w.events().filter(e => e.type === 'review-item').length, 1);

  const fix = w.report(1, '| F001 | fixed-pending-review | beyond-AC B1 | Missing input exits with code 2. | narrow | test | verify |', { phase: 'writer' });
  w.tick(T(11, 3));
  assert.deepEqual(w.pending().map(e => e.detail), [
    { pr: 50, kind: 'beyond-AC', id: 'B1', description: 'Missing input exits with code 2.', url: fix.url },
  ]);
  w.report(2, [
    `Base: [base](https://github.com/${REPO}/commit/${BASE}) · Reviewed head: [head](https://github.com/${REPO}/commit/${HEAD})`,
    `| Scope proposal [S1](${proposal.url}) | Offer a preview? |`,
    `| beyond-AC [B1](${fix.url}) | Missing input exits with code 2. |`,
    'Verdict: approval-eligible',
  ].join('\n'), { phase: 'final-review' });
  w.set('er-pr50', 'done');
  assert.deepEqual(w.tick(T(11, 4)).launched, ['er-pr50m']);
  assert.equal(w.status()[41], 'merging');
  assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events.map(e => e.type), ['review-item']);
  assert.equal(w.events().filter(e => e.type === 'review-item').length, 2);
  assert.equal(w.events().some(e => e.type === 'owner-question'), false);
  assert.ok(calls.every(args => args[0] === 'api' && !args.includes('POST') && !args.some(arg => arg.includes('createIssue'))));
});

test('two new proposals in the same approval reach the queue on the merge launch tick', () => {
  const w = reviewWorld();
  const approval = w.report(1, [
    `Base: [base](https://github.com/${REPO}/commit/${BASE}) · Reviewed head: [head](https://github.com/${REPO}/commit/${HEAD})`,
    '| Scope proposal S1 | Offer previews? |',
    '| Scope proposal S2 | Include archived entries? |',
    'Verdict: approval-eligible',
  ].join('\n'));
  w.set('er-pr50', 'done');
  assert.deepEqual(w.tick(T(11)).launched, ['er-pr50m']);
  assert.deepEqual(w.pending().map(e => [e.type, e.detail.id, e.detail.url]),
    [['review-item', 'S1', approval.url], ['review-item', 'S2', approval.url]]);
});

test('one tick publishes each marked choice in the ledger and one owner notice linking the PR comment', async () => {
  const w = reviewWorld();
  const marked = w.report(1, '<!-- dev-review-pr:default F003 -->\nUse one queue.\n\n<!-- dev-review-pr:default F004 -->\nKeep the input order.');
  w.report(2, 'F005: default in use until the owner changes it.'); // prose alone never announces a default
  const notices = () => w.events().filter(e => e.type === 'review-default');
  const entries = () => w.ledger().log.map(e => e.event).filter(line => line.includes(marked.url));
  w.tick(T(11));
  assert.equal(w.ledger().rows[0].status, 'reviewing');
  assert.deepEqual(entries(), [
    `#41 review default [F003](${marked.url}) — Use one queue.`,
    `#41 review default [F004](${marked.url}) — Keep the input order.`,
  ]);
  assert.doesNotMatch(w.body, /F005/);
  assert.equal(w.pending().length, 1);
  const [notice] = w.pending();
  assert.deepEqual([notice.type, notice.task, notice.stage, notice.detail], ['review-default', 41, 'review',
    { url: marked.url, choices: [{ id: 'F003', choice: 'Use one queue.' }, { id: 'F004', choice: 'Keep the input order.' }] }]);
  assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events, [notice]);
  w.tick(T(11, 5));
  assert.deepEqual([entries().length, notices().length, w.pending().length], [2, 1, 0]);

  marked.body += '\n\n<!-- dev-review-pr:default F006 -->\nReuse the queue.';
  w.tick(T(11, 10));
  assert.deepEqual([entries().length, notices().length, w.pending()[0].detail.choices],
    [3, 2, [{ id: 'F006', choice: 'Reuse the queue.' }]]);
});

test('a failed ledger write retries the selected PR default even as the row reaches merge', () => {
  const w = world({ rows: [row(1, 41, { status: 'reviewing', pr: 50 })] });
  const marked = roundReport(REPO, 50, 2, 1);
  marked.body += '\n<!-- dev-review-pr:default F004 -->\nKeep the input order.';
  const other = roundReport(REPO, 51, 1, 1);
  other.body += '\n<!-- dev-review-pr:default F005 -->\nSort the inputs.';
  // The terminal verdict can share the comment that declares a default.
  marked.body += `\nReviewed head: [head](https://github.com/${REPO}/commit/${HEAD})\nBase: [base](https://github.com/${REPO}/commit/${BASE})\nVerdict: approval-eligible`;
  w.issues[41] = { pr: { number: 50, reports: [marked] }, mention: { number: 51, reports: [other] } };
  w.writeFails = true;
  assert.equal(w.tick(T(11)).wrote, false);
  assert.deepEqual(w.pending().map(e => e.type), ['review-default']);
  w.writeFails = false;
  assert.equal(w.tick(T(11, 5)).wrote, true);
  assert.equal(w.ledger().rows[0].status, 'merging');
  assert.equal(w.ledger().log.filter(e => e.event.includes(marked.url)).length, 1);
  assert.doesNotMatch(w.body, /F005/);
  assert.equal(w.events().filter(e => e.type === 'review-default').length, 1);
});

test('a delivered default still reaches the ledger after an interrupted local snapshot', async () => {
  const w = reviewWorld();
  const marked = w.report(1, '<!-- dev-review-pr:default F004 -->\nKeep the input order.');
  const temp = join(w.dir, `ledger.next.md.${process.pid}.tmp`);
  mkdirSync(temp);
  assert.throws(() => w.tick(T(11)), { code: 'EISDIR' });
  assert.deepEqual((await wait(w.dir, { timeoutSeconds: 0 })).events.map(e => e.type), ['review-default']);
  rmSync(temp, { recursive: true });
  const lastTemp = join(w.dir, `ledger.last.md.${process.pid}.tmp`);
  mkdirSync(lastTemp);
  assert.throws(() => w.tick(T(11, 2)), { code: 'EISDIR' });
  const publishedCount = () => w.ledger().log.filter(e => e.event.includes(marked.url)).length;
  assert.equal(publishedCount(), 1, 'the default reached the source ledger before the local snapshot failed');
  rmSync(lastTemp, { recursive: true });
  w.tick(T(11, 5));
  assert.equal(publishedCount(), 1, 'recovery keeps one published default');
  assert.equal(Object.hasOwn(w.loop(), 'pendingDefaultLog'), false);
  assert.equal(w.events().filter(e => e.type === 'review-default').length, 1);
});

test('each long-review threshold fires independently on the first qualifying observation', () => {
  for (const [round, count, settings, alerts] of [
    [5, 0, {}, 1], [3, 2, {}, 1], [4, 1, {}, 0], [7, null, {}, 1],
    [5, 2, { review_long_round: 6, review_long_reopens: 3 }, 0],
    [6, 2, { review_long_round: 6, review_long_reopens: 3 }, 1],
    [5, 3, { review_long_round: 6, review_long_reopens: 3 }, 1],
  ]) {
    const w = reviewWorld(settings);
    for (let r = 1; r < round; r++) w.report(r, '');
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

test('account order routes each new Claude worker through the first available subscription', () => {
  const w = world({ rows: [41, 42, 43, 44].map((issue, i) => row(i + 1, issue)), accounts: ['A2', 'A1'] });
  configure(w, { account_order: 'pool', usage_cap: '95' });
  w.usage(1, 10, 10);
  for (const [index, [five, seven, cooling, expected]] of [
    [40, 40, false, 'A2'], [95, 40, false, 'A1'], [40, 40, true, 'A1'], [30, 30, false, 'A2'],
  ].entries()) {
    configure(w, { cap: String(index + 1) }); // Admit one new worker per tick.
    w.usage(0, five, seven);
    if (cooling) writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ ...w.loop(), cooling: { A2: T(13) } }));
    assert.deepEqual(w.tick(T(10 + index)).launched, [`er-i${41 + index}r`]);
    assert.equal(w.sessions().at(-1).account, expected);
  }
});

test('pool ordered reviews apply both usage windows and the reviewer account list', () => {
  for (const [five, seven, restricted, expected] of [
    [40, 40, false, 'A2'], [75, 75, false, 'A1'], [40, null, false, 'A1'], [40, 40, true, 'A1'],
  ]) {
    const w = world({ rows: [row(1, 41)], accounts: ['A2', 'A1'] });
    w.issues[41] = { pr: { number: 50 } };
    configure(w, { account_order: 'pool', reviewer: 'claude', usage_cap: '95', review_usage_cap: '70' });
    w.usage(0, five, seven);
    w.usage(1, 50, 50);
    const ctx = w.ctx(T(10));
    if (restricted) ctx.settings.roleAccounts = { reviewer: ['A1'] };
    assert.deepEqual(tick(ctx).launched, ['er-pr50']);
    assert.equal(w.sessions()[0].account, expected);
  }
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
    ['review-long', REPO, 41, 'review', { pr: 50, run: 'example', round: 3, phase: 'review', budget: 8, reopens: 2, publishedRounds: 1, url: first.url }]);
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
    pr: { number: 50, reports: [publishedRound('earlier', 6, 'budget-exhausted')] },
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
  const { runId } = w.sessions()[0];
  w.issues[41] = { pr: { number: 50, reports: [1, 2, 3, 4, 5].map(r => publishedRound(runId, r)) } };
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
  assert.deepEqual([r.labelHolds, r.reviewProgress], [[prHold(50)], 'round 5/10 · max reopens 0']);

  delete w.onLabels;
  usage(70);
  assert.deepEqual(w.tick(T(11, 10)).launched, []);
  assert.deepEqual(w.pending(), notices);
  usage(69);
  const released = w.tick(T(11, 15));
  assert.deepEqual([released.stopped, released.launched], [['er-pr50'], ['er-pr502']]);
  assert.deepEqual([w.sessions().at(-1).account, w.ledger().rows[0].reviewProgress], ['A2', 'round 5/10 · max reopens 0']);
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

function dependencyWorld(issue, extra = []) {
  const w = world({ rows: [row(1, 41), row(2, 42, { status: 'blocked', pr: 51, next: 'review ended blocked' }), ...extra] });
  w.issues[41] = issue;
  w.issues[42] = { pr: { number: 51 } };
  return w;
}

function checkDependencyWait(w, stage, attempt, judgments) {
  const before = w.pending().length;
  for (const now of [T(11), T(11, 5), T(11, 10)]) {
    assert.deepEqual(w.tick(now).launched, []);
    assert.equal(w.status()[41], 'waiting');
    assert.deepEqual(w.pending().slice(before).map(e => e.type), judgments);
  }
  w.issues[42].pr.merged = true;
  checkLaunch(w, T(11, 15), stage, attempt);
}

for (const [n, stage, issue, first, retry] of [
  [1, 'refine', {}, 'er-i41r', 'er-i41r2'],
  [2, 'implement', { refined: true }, 'er-i41a', 'er-i41a2'],
  [3, 'refine', { refined: true }, 'er-i41r2', 'er-i41r3'],
  [4, 'review', { pr: { number: 50 } }, 'er-pr50', null],
]) {
  test(`#267 AC-4 case ${n} requeuing ${stage} keeps attempt 1 across a dependency wait`, () => {
    const w = dependencyWorld(issue);
    if (n === 3) w.agent('er-i41r', { stage, issue: 41, state: 'stopped' });
    const start = n === 3 ? tick({ ...w.ctx(T(10)), refine: 41 }) : w.tick(T(10));
    assert.deepEqual(start.launched, [first]);
    w.set(first, 'done');
    if (retry) {
      assert.deepEqual(w.tick(T(10, 5)).launched, [retry]);
      w.set(retry, 'done');
    } else {
      issue.pr.reports = [publishedRound(w.sessions()[0].runId, 1, 'blocked')];
    }
    w.edit(l => { l.rows[0].deps = [42]; });
    w.tick(T(10, 10));
    const reason = retry ? `${stage} failed 2 attempts (${retry})` : 'review ended blocked';
    assert.deepEqual(rowOf(w, 41), ['blocked', reason, retry ?? first]);
    w.edit(l => { l.rows[0].status = 'queued'; });
    checkDependencyWait(w, stage, 1, ['owner-reply']);
  });
}

test('#267 AC-4 case 5 lifting a label hold keeps attempt 2 across a dependency wait', () => {
  const w = dependencyWorld({ refined: true });
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41a']);
  w.issues[41].labels = ['hold'];
  w.set('er-i41a', 'stopped');
  w.edit(l => { l.rows[0].deps = [42]; });
  assert.deepEqual(w.tick(T(10, 5)).launched, []);
  assert.deepEqual(w.ledger().rows[0].labelHolds, [issueHold(41)]);
  w.issues[41].labels = [];
  checkDependencyWait(w, 'implement', 2, []);
});

function waitingRetry(stage, busy = false) {
  const issue = { refined: stage === 'implement', pr: stage === 'review' ? { number: 50 } : null };
  const w = dependencyWorld(issue, busy ? [row(3, 43, { status: 'implementing', session: 'er-i43a' })] : []);
  if (busy) {
    w.issues[43] = { refined: true };
    w.agent('er-i43a', { issue: 43, stage: 'implement', state: 'working' });
  }
  const { launched } = w.tick(T(10));
  assert.equal(launched.length, 1);
  issue.labels = ['hold'];
  w.set(launched[0], 'stopped');
  w.edit(l => { l.rows.find(r => r.issue === 41).deps = [42]; });
  assert.deepEqual(w.tick(T(10, 5)).launched, []);
  assert.deepEqual(w.ledger().rows.find(r => r.issue === 41).labelHolds, [issueHold(41)]);
  issue.labels = [];
  assert.deepEqual(w.tick(T(10, 10)).launched, []);
  assert.equal(w.status()[41], 'waiting');
  w.issues[42].pr.merged = true;
  return w;
}

function checkLaunch(w, now, stage, attempt) {
  const { launched } = w.tick(now);
  assert.equal(launched.length, 1);
  const worker = w.sessions().at(-1);
  assert.deepEqual(launched, [worker.name]);
  assert.deepEqual([worker.issue, worker.stage, worker.attempt], [41, stage, attempt]);
}

for (const stage of ['refine', 'implement', 'review']) {
  for (const obstacle of ['paused', 'cap full', 'no account']) {
    test(`#269 AC-4 case 1 ${stage} keeps attempt 2 while waiting (${obstacle})`, () => {
      const w = waitingRetry(stage, obstacle === 'cap full');
      if (obstacle === 'cap full') configure(w, { cap: '1' });
      if (obstacle === 'no account') w.usage(0, 100, 100, T(12));
      const statuses = [];
      for (const now of [T(11), T(11, 5)]) {
        const result = obstacle === 'paused' ? pausedTick(w, now) : w.tick(now);
        assert.deepEqual(result.launched, []);
        statuses.push(w.status()[41]);
      }
      if (obstacle === 'cap full') configure(w, { cap: '2' });
      if (obstacle === 'no account') w.usage(0, 10, 10);
      checkLaunch(w, T(11, 10), stage, 2);
      assert.deepEqual(statuses, ['waiting', 'waiting']);
    });
  }
}

test('#269 AC-4 case 2 a failed launch keeps implementation attempt 2', () => {
  const w = waitingRetry('implement');
  w.launchFails = true;
  assert.ok(w.tick(T(11)).events.some(e => e.type === 'launch-failed'));
  w.launchFails = false;
  checkLaunch(w, T(11, 5), 'implement', 2);
});

for (const cause of ['usage limit', 'no session ID']) {
  test(`#269 AC-4 case 3 resume replaces attempt 2 after ${cause}`, () => {
    const session = 'er-i41a2';
    const w = world({ rows: [row(1, 41, { status: 'waiting', session })] });
    w.issues[41] = { refined: true };
    w.agent(session, { issue: 41, stage: 'implement', state: 'stopped' });
    w.agents[w.accts[0].dir] = [];
    Object.assign(w.records[0], { attempt: 2, endedAt: new Date(T(10, 5)).toISOString() },
      cause === 'usage limit' ? { limited: true } : { id: null, sessionId: null });
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
    assert.deepEqual(pausedTick(w, T(11)).launched, []);
    checkLaunch(w, T(11, 5), 'implement', 2);
  });
}

test('#269 AC-4 case 4 holding then requeuing a waiting retry resets the attempt', () => {
  const w = waitingRetry('implement');
  assert.deepEqual(pausedTick(w, T(11)).launched, []);
  for (const [minute, status] of [[5, 'hold'], [10, 'queued']]) {
    w.edit(l => { l.rows.find(r => r.issue === 41).status = status; });
    assert.deepEqual(pausedTick(w, T(11, minute)).launched, []);
    assert.equal(w.status()[41], status);
  }
  checkLaunch(w, T(11, 15), 'implement', 1);
});

test('#269 AC-4 case 5 a first launch returns to queued once dependencies clear during a pause', () => {
  const w = dependencyWorld({ refined: true });
  w.edit(l => { l.rows.find(r => r.issue === 41).deps = [42]; });
  assert.deepEqual(w.tick(T(10)).launched, []);
  assert.equal(w.status()[41], 'waiting');
  w.issues[42].pr.merged = true;
  assert.deepEqual(pausedTick(w, T(11)).launched, []);
  assert.equal(w.status()[41], 'queued');
  checkLaunch(w, T(11, 5), 'implement', 1);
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

function revisedTask() {
  const revised = issueNode(41, { refined: true });
  revised.body = revised.body.replace('revision 1', 'revision 2');
  for (const comment of revised.comments.nodes) comment.body = comment.body.replace('revision=1', 'revision=2');
  revised.comments.nodes[1].createdAt = new Date(T(10, 30)).toISOString();
  return revised;
}

function codexHandoff({ status = 'blocked', dependency = false, attempt = 2, commentId = 1, revision = 2 }) {
  const name = attempt === 1 ? 'er-i41a' : 'er-i41a2';
  const session = status === 'refining' ? 'er-i41r' : name;
  const next = status === 'blocked' ? `implement failed 2 attempts (${name})` : '';
  const rows = [row(1, 41, { status, session, next, deps: dependency ? [42] : [] })];
  if (dependency) rows.push(row(2, 42, { status: 'blocked', pr: 51, next: 'review ended blocked' }));
  const w = world({ rows });
  w.targets[`${REPO}#41`] = revisedTask();
  if (dependency) w.issues[42] = { pr: { number: 51 } };
  w.records.push({ name, stage: 'implement', issue: 41, repo: REPO, transport: 'codex', attempt, commentId, revision,
    id: '10000000-0000-4000-a000-000000000001', state: 'stopped', exitCode: 0, handoff: true,
    startedAt: new Date(T(9)).toISOString(), endedAt: new Date(T(9, 30)).toISOString() });
  writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify(w.records));
  if (status === 'refining') w.agent(session, { issue: 41, stage: 'refine', state: 'done' });
  if (status === 'blocked') w.edit(l => { l.rows.find(r => r.issue === 41).status = 'queued'; });
  return w;
}

function waitForDependency(w) {
  for (const now of [T(11), T(11, 5)]) {
    assert.deepEqual(w.tick(now).launched, []);
    assert.equal(w.status()[41], 'waiting');
    assert.deepEqual(w.pending().map(e => e.type), ['owner-reply']);
  }
  w.issues[42].pr.merged = true;
}

for (const [field, oldValue] of [['commentId', 9], ['revision', 1]]) {
  for (const [n, status] of [[1, 'blocked'], [2, 'blocked'], [3, 'refining']]) {
    test(`#269 AC-5 case ${n} restart implementation at attempt 1 after a handoff with an old ${field}`, () => {
      const w = codexHandoff({ status, dependency: n === 2, [field]: oldValue });
      if (n === 2) waitForDependency(w);
      checkLaunch(w, T(11, 10), 'implement', 1);
      assert.deepEqual(w.pending().map(e => e.type), n === 3 ? [] : ['owner-reply']);
    });
  }
}

test('#269 AC-5 a waiting row ignores an outdated handoff even without an owner reset', () => {
  const w = codexHandoff({ status: 'waiting', revision: 1 });
  checkLaunch(w, T(11), 'implement', 1);
  assert.deepEqual(w.pending(), []);
});

for (const dependency of [false, true]) {
  test(`#269 AC-5 case 4 deliver the current handoff once after requeue (dependency=${dependency})`, () => {
    const w = codexHandoff({ dependency });
    if (dependency) waitForDependency(w);
    for (const now of [T(11, 10), T(11, 15)]) {
      assert.deepEqual(w.tick(now).launched, []);
      assert.equal(rowOf(w, 41)[1], 'coordinator PR handoff for er-i41a2');
      assert.deepEqual(w.pending().map(e => e.type).sort(), ['implement-handoff', 'owner-reply']);
    }
  });
}

test('#269 AC-5 case 5 an old handoff still counts within the implement stage', () => {
  const first = codexHandoff({ status: 'implementing', attempt: 1, revision: 1 });
  checkLaunch(first, T(11), 'implement', 2);
  const second = codexHandoff({ status: 'implementing', attempt: 2, revision: 1 });
  assert.deepEqual(second.tick(T(11)).launched, []);
  assert.deepEqual(rowOf(second, 41), ['blocked', 'implement failed 2 attempts (er-i41a2)', 'er-i41a2']);
  assert.deepEqual(second.pending().map(e => e.type), ['stage-failed']);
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
  const other = { ...q, url: q.url.replace(REPO, LIB), body: q.body + interviewAnswer('10:40') };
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
        launchCodex: (dir, checkout, rec, opts) => {
          w.lastScope = opts.scope;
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

function checkRelaunch(scope, earlier) {
  const lines = scope.split('\n').filter(line => /check the issue, branches, PRs and worktrees.*before starting/i.test(line));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(earlier));
}

test('#263 AC-5 Claude relaunch after failure names only the latest worker of this row and stage', () => {
  const w = world({ rows: [row(1, 41, { status: 'implementing', session: 'er-i41a2' })] });
  w.issues[41] = { refined: true };
  w.agent('er-i41a', { stage: 'implement', issue: 41, state: 'stopped' });
  w.agent('er-i41a2', { stage: 'implement', issue: 41, state: 'failed' });
  w.agent('er-i42a', { stage: 'implement', issue: 42, state: 'stopped' });
  assert.deepEqual(w.tick(T(11)).launched, ['er-i41a3']);
  assert.equal(w.sessions().at(-1).attempt, 2);
  const { args } = w.launches()[0];
  checkRelaunch(args.at(-2), 'er-i41a2');
  assert.doesNotMatch(args.at(-2), /er-i41a\b|er-i42a/);
  assert.equal(args.at(-1), '/goal Execute from https://github.com/example-org/example-repo/issues/41#issuecomment-1. Deliver the change. Continue until done.');
});

test('#263 AC-5 a Claude usage limit names the previous worker on the same attempt', () => {
  const w = graceWorld({ accounts: ['A1', 'A2'] });
  assert.deepEqual(w.tick(T(13, 45)).launched, ['er-i41a2']);
  assert.equal(w.sessions().at(-1).attempt, 1);
  checkRelaunch(w.launches()[0].args.at(-2), 'er-i41a');
});

test('#263 AC-5 first launch ignores other rows and stages, Codex retry names its predecessor', () => {
  const { w, run } = codexProfileWorld();
  w.agent('er-i41r', { stage: 'refine', issue: 41, state: 'stopped' });
  w.agent('er-i42a', { stage: 'implement', issue: 42, state: 'stopped' });
  assert.deepEqual(run(T(10), null, 'azure').launched, ['er-i41a']);
  assert.doesNotMatch(w.lastScope, /er-i41r|er-i42a|worktrees/);
  assert.deepEqual(run(T(10, 5), null, 'azure').launched, ['er-i41a2']);
  checkRelaunch(w.lastScope, 'er-i41a');
});

function markCodexLimit(w) {
  const file = join(w.dir, 'codex', w.sessions().at(-1).id + '.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), rateLimitSign: true }));
}

function checkCodexWaits(w, ...times) {
  const waits = w.pending().filter(e => e.type === 'accounts-at-cap').map(e => e.detail);
  assert.deepEqual(waits.map(detail => detail.match(/\d{4}-\d\d-\d\dT\S+/)?.[0]), times.map(t => new Date(t).toISOString()));
  assert.deepEqual(w.ledger().log.map(entry => entry.event).filter(line => waits.includes(line)), waits);
}

test('#265 AC-5 case 1 a second fixed profile limit after the first wait is announced once', { skip: process.platform !== 'linux' }, () => {
  const { w, run } = codexProfileWorld(2);
  const poll = now => run(now, null, 'azure');
  assert.deepEqual(poll(T(10)).launched, ['er-i41a', 'er-i42a']);
  const [a, b] = w.sessions().map(rec => join(w.dir, 'codex', rec.id + '.json'));
  writeFileSync(a, JSON.stringify({ ...JSON.parse(readFileSync(a)), rateLimitSign: true }));
  // Keep the second journal live until its own exit at 13:00.
  const second = JSON.parse(readFileSync(b));
  const birth = readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1).split(' ')[19];
  writeFileSync(b, JSON.stringify({ id: second.id, attempt: second.attempt, pid: process.pid, birth,
    supervisor: process.pid, supervisorBirth: birth, namespace: fs.readlinkSync('/proc/self/ns/pid'),
    boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() }));
  poll(T(10, 5));
  checkCodexWaits(w, T(11));
  w.edit(l => { l.rows[0].status = 'hold'; });
  writeFileSync(b, JSON.stringify({ ...second, endedAt: new Date(T(13)).toISOString(), rateLimitSign: true }));
  poll(T(13));
  checkCodexWaits(w, T(11), T(14));
  poll(T(13, 5));
  checkCodexWaits(w, T(11), T(14));
});

test('#265 AC-5 case 2 a later subscription reset after the announced wait is announced once', () => {
  const { w, run } = codexProfileWorld();
  const poll = (now, reset) => run(now, codexReading(70, reset), ['chatgpt']);
  poll(T(10), T(11));
  checkCodexWaits(w, T(11));
  poll(T(11, 1), T(16));
  checkCodexWaits(w, T(11), T(16));
  poll(T(11, 6), T(16));
  poll(T(15, 59), T(16));
  checkCodexWaits(w, T(11), T(16));
});

for (const profile of ['azure', null, ['chatgpt']]) {
  test(`#265 AC-5 case 3 repeated ticks before reset stay quiet for ${JSON.stringify(profile)}`, () => {
    const { w, run } = codexProfileWorld();
    if (!Array.isArray(profile)) {
      run(T(10), null, profile);
      markCodexLimit(w);
    }
    for (const now of [T(10, 1), T(10, 5), T(10, 59)]) run(now, codexReading(70, T(11)), profile);
    checkCodexWaits(w, T(11));
  });
}

test('#265 AC-5 case 4 a past reset is announced only once', () => {
  const { w, run } = codexProfileWorld();
  for (const now of [T(10), T(10, 5), T(10, 10)]) run(now, codexReading(70, T(9)), ['chatgpt']);
  checkCodexWaits(w, T(9));
});

test('#265 AC-5 case 5 a legacy cap flag stays quiet after at most one notice during cooldown', () => {
  const { w, run } = codexProfileWorld();
  writeFileSync(join(w.dir, 'loop.json'), JSON.stringify({ codexAtCap: true, codexCooling: { azure: T(11) } }));
  for (const now of [T(10), T(10, 5), T(10, 10)]) assert.deepEqual(run(now, null, 'azure').launched, []);
  assert.ok(w.pending().filter(e => e.type === 'accounts-at-cap').length <= 1);
});

test('#265 AC-5 switching to an eligible profile announces its limit before the previous wait expires', () => {
  const { w, run } = codexProfileWorld();
  run(T(10), null, 'azure');
  markCodexLimit(w);
  run(T(10, 5), null, 'azure');
  checkCodexWaits(w, T(11));
  assert.deepEqual(run(T(10, 10), null, 'azure2').launched, ['er-i41a2']);
  markCodexLimit(w);
  run(T(10, 15), null, 'azure2');
  checkCodexWaits(w, T(11), T(11, 10));
});

test('#265 AC-5 a missing reset time renews the estimate at most once an hour', () => {
  const { w, run } = codexProfileWorld();
  for (const now of [T(10), T(10, 5), T(10, 59), T(11), T(11, 5)]) {
    run(now, { windows: [{ name: 'primary', usedPercent: 70, resetsAt: null }] }, ['chatgpt']);
  }
  checkCodexWaits(w, T(11), T(12));
});

test('#263 AC-1 AC-3 two rate limits on fixed azure preserve attempt 1', () => {
  const { w, run } = codexProfileWorld();
  run(T(10), null, 'azure');
  markCodexLimit(w);
  run(T(11, 1), null, 'azure');
  markCodexLimit(w);
  run(T(11, 2), null, 'azure');
  const [{ status, next }] = w.ledger().rows;
  const limits = w.events().filter(e => e.type === 'limit').length;
  const failures = w.pending().filter(e => e.type === 'stage-failed').length;
  assert.deepEqual({ status, limits, failures, attempts: w.sessions().map(r => r.attempt) },
    { status: 'implementing', limits: 2, failures: 0, attempts: [1, 1] }, next);
});

for (const profile of ['azure', 'chatgpt', null]) {
  const label = profile ?? 'default Codex profile';
  test(`#263 AC-3 ${label} waits one hour from a limit without reading usage`, () => {
    const { w, run, calls } = codexProfileWorld();
    run(T(10), null, profile);
    markCodexLimit(w);
    for (const now of [T(10, 5), T(10, 59)]) {
      assert.deepEqual(run(now, null, profile).launched, []);
      assert.equal(w.status()[41], 'implementing');
    }
    const until = '2026-11-19T11:00:00.000Z';
    assert.deepEqual(w.events().filter(e => e.type === 'limit').map(e => e.detail), [{ profile, until }]);
    assert.deepEqual(w.pending().map(e => e.type), ['accounts-at-cap']);
    assert.deepEqual(w.loop().codexCooling, { [profile ?? '(default)']: T(11) });
    const { rows, log } = w.ledger();
    assert.match(rows[0].next, /rate limit/);
    assert.ok(rows[0].next.includes(label) && rows[0].next.includes(until));
    assert.equal(log.filter(entry => entry.event === rows[0].next).length, 1);
    assert.deepEqual(run(T(11, 1), null, profile).launched, ['er-i41a2']);
    assert.deepEqual(w.sessions().map(r => r.attempt), [1, 1]);
    assert.equal(calls(), 0);
  });
}

test('#263 AC-3 two ordinary fixed profile failures exhaust the attempts', () => {
  const { w, run } = codexProfileWorld();
  for (const now of [T(10), T(10, 5), T(10, 10)]) run(now, null, 'azure');
  assert.equal(w.status()[41], 'blocked');
  assert.match(w.ledger().rows[0].next, /implement failed 2 attempts/);
  assert.deepEqual(w.pending().map(e => e.type), ['stage-failed']);
});

test('#263 AC-3 switching fixed profiles during cooldown keeps the attempt', () => {
  const { w, run } = codexProfileWorld();
  run(T(10), null, 'azure');
  markCodexLimit(w);
  assert.deepEqual(run(T(10, 5), null, 'azure').launched, []);
  assert.deepEqual(run(T(10, 6), null, 'azure2').launched, ['er-i41a2']);
  assert.deepEqual(w.sessions().map(r => [r.profile, r.attempt]), [['azure', 1], ['azure2', 1]]);
});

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

test('#269 AC-5 a re-refined task stays refining until implementation attempt 1 launches', () => {
  const { w, run, records } = codexProfileWorld();
  assert.deepEqual(run(T(9), codexReading(65), ['chatgpt']).launched, ['er-i41a']);
  const [first] = records();
  writeFileSync(join(w.dir, 'codex', first.id + '.json'), JSON.stringify({ id: first.id,
    attempt: { ...first, commentId: 1, revision: 1 }, endedAt: new Date(T(9, 30)).toISOString(), exitCode: 0, handoff: true, named: true }));

  w.issues[41].refined = false;
  assert.deepEqual(w.tick(T(10)).launched, ['er-i41r']);
  w.set('er-i41r', 'done');
  w.targets[`${REPO}#41`] = revisedTask();

  const wait = run(T(11), codexReading(75), ['chatgpt']);
  assert.deepEqual(wait.launched, []);
  assert.equal(w.status()[41], 'refining');
  assert.ok(!wait.events.some(e => e.type === 'stage-done'));

  assert.deepEqual(run(T(13, 1), codexReading(65), ['chatgpt']).launched, ['er-i41a2']);
  assert.deepEqual(records().filter(r => r.stage === 'implement').map(r => r.attempt), [1, 1]);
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
  w.procRoot = join(w.root, 'proc');
  mkdirSync(w.procRoot);
  w.process = (pid, parent, args) => {
    const path = join(w.procRoot, String(pid));
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'stat'), pid + ' (name with ) spaces) S ' + parent + ' 0 0 0\n');
    writeFileSync(join(path, 'cmdline'), args.join('\0') + '\0');
  };
  w.put('lease.json', { host: 'test-host', pid: process.pid, nonce: 'original', coordinator: 'er-i40c', alias: 'A1' });
  if (accounts.length > 1) w.usage(1, 40, 40);
  if (accounts.length > 2) w.usage(2, 20, 20);
  w.handoffs = () => w.launches().filter(c => c.args.at(-1).startsWith('/dev-batch takeover '));
  return w;
}

test('failover follows account order among eligible alternatives to the limited coordinator', () => {
  for (const [order, usage, cooling, target] of [
    ['usage', 60, false, 'A3'], ['pool', 60, false, 'A2'], ['pool', 95, false, 'A3'], ['pool', 60, true, 'A3'],
  ]) {
    const w = failoverWorld();
    configure(w, { account_order: order, usage_cap: '95' });
    w.usage(0, 100, 10, T(14));
    w.usage(1, usage, usage);
    if (cooling) w.put('loop.json', { cooling: { A2: T(14) } });
    w.tick(T(10));
    assert.deepEqual(w.handoffs().map(c => c.cfg), [w.accts.find(a => a.alias === target).dir]);
    assert.equal(w.get('coordinator.json').alias, target);
  }
});

test('a failed worker read excludes its account from every automatic handover target selection', () => {
  for (const source of ['Claude', 'extended window', 'Codex wake']) {
    const w = failoverWorld({ accounts: ['A1', 'A2'] });
    const route = w.get('coordinator.json');
    const state = { cooling: { A1: T(16) } };
    if (source === 'extended window') state.failover = { windows: {}, retired: [], retry: {
      source: w.accts[0].dir, selection: 'old', name: route.coordinator, windowEnd: T(12), at: T(12), failures: 0,
    } };
    if (source === 'Codex wake') {
      w.put('coordinator-display.json', { identity: { agent: 'codex', label: 'lead' }, selection: 'codex' });
      w.put('wake-binding.json', { host: hostname(), threadId: '00000000-0000-4000-8000-000000000001', limitedTurn: 'last' });
    }
    w.put('loop.json', state);
    const id = w.agent('er-i41a', { alias: 'A2', stage: 'implement', issue: 41, state: 'blocked' });
    const sibling = w.agent('er-i42a', { alias: 'A2', stage: 'implement', issue: 42, state: 'working' });
    w.records[0].limited = 'grace';
    w.put('sessions.json', w.records);
    w.agents[w.accts[1].dir].find(a => a.id === sibling).state = 'done';
    const run = w.claude;
    w.claude = (cmd, args, opts) => args[0] === 'logs' && args[1] === id ? { code: 1 } : run(cmd, args, opts);
    w.tick(T(12));
    assert.deepEqual(w.handoffs(), [], source);
    assert.ok(w.loop().failover.retry.at > T(12), source);
    assert.equal(w.get('coordinator.json').coordinator, route.coordinator);
    assert.deepEqual(w.sessions().map(r => r.state), ['unknown', 'done'], source);
  }
});

test('a blocked coordinator rereading an expired time-only reset leaves its account available', () => {
  const w = failoverWorld();
  const id = w.agent('er-i40c', { record: false, state: 'blocked' });
  w.logs[id] = melbourneLimit;
  writeTranscript(w.accts[0], `session-${id}`, [limitEntry('2026-12-09T19:36:00Z', melbourneLimit)]);
  for (const time of ['21:00', '21:17']) {
    w.tick(Date.parse(`2026-12-09T${time}:00Z`));
    assert.deepEqual(w.loop().cooling, {});
    assert.deepEqual(w.handoffs(), []);
  }
});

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
    assert.equal(w.ledger().summary[0], 'Active coordinator: Claude · session er-i40c2 · Claude account A3 · model opus · effort xhigh');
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
  // #202 D4: the coordinator's own directory is outside the pool, so the stale alias A1 neither routes nor fails over.
  assert.deepEqual([w.handoffs().length, w.get('coordinator.json').alias, w.get('lease.json').alias], [0, null, null]);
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
  // The fake stop takes effect immediately, even if the fixture PID is live on the host.
  const ctx = w.ctx;
  w.ctx = now => ({ ...ctx(now), resumeWait: { alive: () => false } });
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
  w.callsAfter = trigger => [
    { cfg, cwd: '/w', args: ['stop', id] },
    { cfg, cwd: '/w', args: ['--bg', '--resume', agent.sessionId, '--',
      `The dev-batch loop resumed this session after ${trigger}. Check delivered/ and the ledger rows for unfinished judgments, then re-arm your background wait.`] },
  ];
  w.resumeCalls = w.callsAfter(`the usage limit reset at ${resetIso}`);
  w.changes = () => w.events().filter(e => e.type !== 'ledger-write');
  w.entry = (at, type, extra) => fs.appendFileSync(w.transcript, JSON.stringify({ timestamp: new Date(at).toISOString(), type, ...extra }) + '\n');
  w.live = (status, pid = 100) => {
    const path = join(cfg, 'sessions');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, pid + '.json'), JSON.stringify({ pid, status, sessionId: agent.sessionId }));
    writeFileSync(join(path, pid + '.hash.key'), 'not JSON');
    w.process(pid, 1, ['claude']);
  };
  w.arm = (args = ['--batch', w.dir], parent = 100) => {
    w.process(110, parent, ['sh']);
    w.process(120, 110, ['node', '/plugin/scripts/batch.mjs', 'wait', ...args, '--selection', 'old']);
  };
  return w;
}

// The listing and live record reflect the stop before the process actually exits.
function liveResumeWorld(runningProbes, timeoutMs, error = false) {
  const w = error ? errorWorld() : resumeWorld();
  const cfg = w.accts[0].dir;
  const agent = w.agents[cfg][0];
  const dir = join(cfg, 'sessions');
  mkdirSync(dir);
  w.record = { sessionId: agent.sessionId, pid: 1234, status: 'idle' };
  w.file = join(dir, '1234.json');
  writeFileSync(w.file, JSON.stringify(w.record));
  writeFileSync(join(dir, '1234.hash.key'), 'not JSON');
  w.running = runningProbes > 0;
  w.onStop = a => {
    if (a === agent) rmSync(w.file, { force: true });
  };
  w.onResume = a => {
    if (!w.running) return;
    const copy = 'c0000001';
    w.agents[cfg].push({ ...a, id: copy, sessionId: 'session-copy', state: 'working' });
    return { code: 0, stdout: `backgrounded · ${copy} · ${a.name}\n` };
  };
  w.probes = [];
  const alive = pid => {
    assert.equal(existsSync(w.file), false);
    assert.deepEqual(w.actions(), w.resumeCalls.slice(0, 1));
    w.probes.push(pid);
    w.running = w.probes.length <= runningProbes;
    return w.running;
  };
  w.tick = now => tick({ ...w.ctx(now), resumeWait: { alive, timeoutMs, intervalMs: 1 } });
  if (!error) w.tick(T(10));
  return w;
}

const connection = { apiError: 'connection_failed', apiErrorStatus: null };
function apiError(w, at, fields = connection) {
  w.entry(at, 'assistant', { isApiErrorMessage: true, error: 'server_error', message: { model: '<synthetic>' }, ...fields });
}

function errorWorld(fields = connection, options = {}) {
  const w = resumeWorld({ setting: 'off', ...options });
  w.usage(0, 10, 10);
  apiError(w, reset - 1, fields);
  w.resumeCalls = w.callsAfter(`API error ${fields.apiError ?? fields.apiErrorStatus}`);
  return w;
}

test('#263 AC-5 coordinator resumes with the reset time or API error and recovery instructions', () => {
  for (const w of [retryWorld('reset'), retryWorld('error')]) {
    w.tick(reset);
    assert.deepEqual(w.actions(), w.resumeCalls);
  }
});

function checkErrorResume(w, kind = 'connection_failed') {
  assert.deepEqual(w.actions(), w.resumeCalls);
  const events = w.events().filter(e => e.type === 'coordinator-resumed');
  assert.deepEqual(events.map(e => [e.account, e.session]), [['A1', 'er-i40c']]);
  const line = events[0].detail;
  assert.ok(line.includes('er-i40c') && line.includes(kind));
  assert.deepEqual(w.ledger().log.filter(l => l.event.includes('er-i40c')).map(l => l.event), [line]);
  assert.deepEqual(w.pending(), []);
}

test('#259 AC-1: resume a connection failure on the first healthy tick with either failover setting', () => {
  for (const setting of ['off', 'on']) {
    const w = setting === 'off' ? errorWorld() : errorWorld(connection, { setting, accounts: ['A1', 'A2'] });
    const before = w.coordinatorFiles();
    w.tick(reset);
    checkErrorResume(w);
    assert.deepEqual(w.coordinatorFiles(), before);
  }
});

function retryWorld(trigger) {
  if (trigger === 'error') return errorWorld();
  const w = resumeWorld({ setting: 'off' });
  apiError(w, reset - 1);
  w.tick(T(10));
  return w;
}

const resumeFailures = w => w.events().filter(e => e.type === 'coordinator-resume-failed');

test('#259 AC-1: wait for the recorded PID before resuming after a connection error', () => {
  const w = liveResumeWorld(2, undefined, true);
  w.tick(reset);
  assert.deepEqual(w.probes, [1234, 1234, 1234]);
  checkErrorResume(w);
});

test('#259 AC-2: resume stream timeouts and integer 5xx responses', () => {
  for (const kind of ['stream_idle_timeout', 500, 503, 529, 599]) {
    const w = errorWorld(typeof kind === 'number' ? { apiErrorStatus: kind } : { apiError: kind });
    w.set('er-i40c', kind === 500 ? 'blocked' : 'idle');
    w.tick(reset);
    checkErrorResume(w, String(kind));
  }
});

const usageError = { error: 'rate_limit', apiError: 'usage_limit_reached', apiErrorStatus: 429 };
test('#259 AC-2: ignore other errors, unmarked entries and superseded errors', () => {
  for (const fields of [
    usageError, { ...usageError, apiErrorStatus: 503 }, { error: 'unknown' }, { error: 'invalid_request', apiErrorStatus: 400 },
    { error: 'authentication_failed' }, { error: undefined }, { ...connection, isApiErrorMessage: false },
    ...[499, 600, 500.5, '503'].map(apiErrorStatus => ({ apiErrorStatus })), 'assistant', 'user',
  ]) {
    const w = errorWorld(typeof fields === 'string' ? connection : fields);
    if (typeof fields === 'string') w.entry(reset, fields);
    w.tick(reset);
    assert.deepEqual(w.actions(), [], JSON.stringify(fields));
    assert.deepEqual(w.changes(), []);
    assert.deepEqual(w.ledger().log, []);
  }
});

test('#259 AC-3: recheck a busy, working, armed or unreadable coordinator without counting a failure', () => {
  for (const hold of ['busy', 'working', 'armed', 'equals', 'malformed', 'bad stat', 'no procfs', 'transcript']) {
    const w = errorWorld();
    if (hold === 'working') w.set('er-i40c', 'working');
    else if (hold === 'transcript') fs.appendFileSync(w.transcript, '{');
    else {
      preventStop(w, hold);
      if (hold === 'equals') w.arm(['--batch=' + w.dir]);
    }
    w.tick(reset);
    assert.deepEqual(w.actions(), [], hold);
    assert.deepEqual(w.changes(), []);
    assert.deepEqual(w.ledger().log, []);
    w.set('er-i40c', 'done');
    if (hold === 'transcript') fs.truncateSync(w.transcript, fs.statSync(w.transcript).size - 1);
    w.live('idle');
    w.process(120, 110, ['other']);
    w.tick(reset + 1);
    checkErrorResume(w);
  }
});

test('#259 AC-3: require a safe listing, subscription, authorization and no pending limit reset', () => {
  for (const hold of ['stopped', 'failed', 'unknown', 'duplicate', 'invalid ID', 'missing checkout', 'other checkout',
    'paused', 'authorization', 'metered', 'logged out', 'cooling', 'saturated', 'pending']) {
    const w = errorWorld(connection, { paused: hold === 'paused' });
    const cfg = w.accts[0].dir;
    switch (hold) {
      case 'duplicate': w.agent('er-i40c', { record: false }); break;
      case 'invalid ID': w.agents[cfg][0].id = 12345678; break;
      case 'missing checkout': w.agent('er-i40c', { record: false, cwd: null }); break;
      case 'other checkout': w.agents[cfg][0].cwd = '/elsewhere'; break;
      case 'paused': break;
      case 'authorization': w.edit(l => { l.authorization = AUTH.replace('09:00', '11:59'); }); break;
      case 'metered': w.auth[cfg] = ok({ loggedIn: true, apiProvider: 'foundry' }); break;
      case 'logged out': w.auth[cfg] = ok({ loggedIn: false }); break;
      case 'cooling': w.put('loop.json', { cooling: { A1: T(14) } }); break;
      case 'saturated': w.usage(0, 10, 100, T(14)); break;
      case 'pending':
        w.usage(0, 100, 10, T(14));
        w.tick(T(11));
        w.usage(0, 10, 10);
        break;
      default: w.set('er-i40c', hold);
    }
    w.tick(reset);
    assert.deepEqual(w.actions(), [], hold);
    assert.deepEqual(resumeFailures(w), []);
    assert.equal(w.loop().failover?.errorRetry, undefined);
  }
});

test('#259 AC-3: a reset takes priority during error backoff and a takeover cancels the pending wake', () => {
  for (const takeover of [false, true]) {
    const w = errorWorld();
    w.stopFails = true;
    w.tick(reset);
    w.stopFails = false;
    w.usage(0, 100, 10, T(12, 3));
    w.tick(T(12, 1));
    assert.equal(w.loop().failover.errorRetry, undefined);
    assert.equal(w.loop().failover.retry.at, T(12, 3));
    if (takeover) w.put('coordinator-display.json', { ...w.get('coordinator-display.json'), selection: 'new' });
    w.tick(T(12, 3));
    w.tick(T(12, 5));
    assert.deepEqual(w.actions().slice(1), takeover ? [] : w.callsAfter('the usage limit reset at 2026-11-19T12:03:00.000Z'));
    assert.equal(w.pending().length, takeover ? 0 : 1);
  }
});

test('#259 AC-1 and #259 AC-4: attempt only after both source and facts reads succeed', () => {
  for (const facts of [false, true]) {
    const w = errorWorld(connection, { rows: facts ? [row(1, 41, { status: 'hold' })] : [] });
    if (facts) w.onRead = () => { w.ghDown = true; };
    else w.ghDown = true;
    for (const now of facts ? [reset] : [reset, reset + 1]) {
      assert.ok(w.tick(now).githubDown);
      assert.equal(w.events().at(-1).type, 'github-unavailable');
      assert.deepEqual(w.actions(), []);
    }
    Object.assign(w, { ghDown: false, onRead: null });
    w.tick(reset + 2);
    checkErrorResume(w);
  }
});

test('#259 AC-4: GitHub failure preserves a due retry and postpones classification of a failed turn', () => {
  for (const trigger of ['reset', 'error']) {
    const w = retryWorld(trigger);
    w.stopFails = true;
    w.tick(reset);
    const before = w.loop().failover;
    w.stopFails = false;
    w.ghDown = true;
    assert.ok(w.tick(T(12, 5)).githubDown);
    assert.deepEqual(w.loop().failover, before);
    assert.deepEqual(w.actions(), [w.resumeCalls[0]]);
    w.ghDown = false;
    w.tick(T(12, 6));
    assert.deepEqual(w.actions().slice(1), w.resumeCalls);
    apiError(w, T(12, 7));
    w.set('er-i40c', 'done');
    w.ghDown = true;
    assert.ok(w.tick(T(12, 7)).githubDown);
    assert.equal(resumeFailures(w).length, 1);
    w.ghDown = false;
    w.tick(T(12, 8));
    w.tick(T(12, 9));
    assert.equal(resumeFailures(w).length, 2);
    assert.match(resumeFailures(w).at(-1).detail, /resumed turn failed/);
  }
});

for (const trigger of ['reset', 'error']) {
  test(`#259 AC-5: failed stops after ${trigger} retry through minute 350 and log one final failure`, () => {
    const w = retryWorld(trigger);
    w.stopFails = true;
    const due = [0, 5, 15, 30, 50, 70, 90, 110, 130, 150, 170, 190, 210, 230, 250, 270, 290, 310, 330, 350];
    for (const [i, minutes] of due.entries()) {
      const now = reset + minutes * 60_000;
      if (i > 0) w.tick(now - 1);
      assert.equal(w.actions().length, i);
      w.tick(now);
      assert.deepEqual(w.actions(), Array(i + 1).fill(w.resumeCalls[0]));
      const failures = resumeFailures(w);
      assert.equal(failures.length, i + 1);
      const line = failures.at(-1).detail;
      assert.ok(line.includes('er-i40c') && line.includes(trigger === 'error' ? 'connection_failed' : resetIso));
      assert.equal(w.ledger().log.filter(l => l.event === line).length, 1);
      if (i === due.length - 1) assert.match(line, /no further resume/);
      else assert.ok(line.includes(new Date(reset + due[i + 1] * 60_000).toISOString()));
    }
    const before = w.changes();
    for (const now of [T(18, 10), T(20)]) w.tick(now);
    assert.deepEqual(w.changes(), before);
    assert.equal(w.actions().length, 20);
    assert.equal(w.ledger().log.filter(l => /no further resume/.test(l.event)).length, 1);
  });

  test(`#259 AC-5: count API-only and unanswered ${trigger} turns once, from the first non-working tick`, () => {
    for (const reply of [true, false]) {
      const w = retryWorld(trigger);
      let now = reset;
      w.tick(now);
      for (const [i, delay] of [5, 10, 15, 20, 20].entries()) {
        w.tick(now + 1);
        assert.equal(resumeFailures(w).length, i);
        endResume(w, now + 2, false);
        if (reply) apiError(w, now + 3);
        now += 60_000;
        w.tick(now);
        assert.equal(resumeFailures(w).length, i + 1);
        const line = resumeFailures(w).at(-1).detail;
        if (trigger === 'error') assert.ok(line.includes('connection_failed'));
        assert.equal(w.ledger().log.filter(l => l.event === line).length, 1);
        now += delay * 60_000;
        w.tick(now - 1);
        assert.equal(resumeFailures(w).length, i + 1);
        assert.equal(w.launches().length, i + 1);
        w.tick(now);
        assert.deepEqual(w.actions(), Array(i + 2).fill(w.resumeCalls).flat());
      }
    }
  });

  test(`#259 AC-5: failed ${trigger} stop and failed turn share a count and an inclusive six-hour deadline`, () => {
    for (const late of [0, 1]) {
      const w = retryWorld(trigger);
      w.stopFails = true;
      w.tick(reset);
      assert.equal(w.loop().failover.errorRetry?.stopped, undefined);
      w.stopFails = false;
      w.tick(T(12, 5));
      endResume(w, T(12, 6), false);
      apiError(w, T(12, 7));
      w.tick(T(12, 8));
      assert.equal(resumeFailures(w).length, 2);
      assert.ok(resumeFailures(w).at(-1).detail.includes('12:18:00'));
      w.tick(T(12, 18) - 1);
      assert.deepEqual(w.actions(), [w.resumeCalls[0], ...w.resumeCalls]);
      w.stopFails = true;
      w.tick(T(18) + late);
      w.tick(T(19));
      assert.equal(w.actions().length, late ? 3 : 4);
      assert.equal(resumeFailures(w).length, 3);
      assert.match(resumeFailures(w).at(-1).detail, /no further resume/);
    }
  });
}

for (const failure of ['an exit timeout', 'a missing resume receipt']) {
  test(`#259 AC-5: five minutes after ${failure}, retry the session the loop stopped`, () => {
    const timeout = failure === 'an exit timeout';
    const w = timeout ? liveResumeWorld(Infinity, 1, true) : errorWorld();
    if (!timeout) w.onResume = () => ({ code: 0, stdout: '' });
    w.tick(reset);
    assert.equal(w.agents[w.accts[0].dir][0].state, 'stopped');
    const calls = w.actions();
    assert.deepEqual(calls, timeout ? w.resumeCalls.slice(0, 1) : w.resumeCalls);
    assert.equal(resumeFailures(w).length, 1);
    assert.match(resumeFailures(w)[0].detail, /connection_failed.*12:05:00/);
    w.onResume = null;
    w.running = false;
    w.tick(T(12, 5) - 1);
    assert.deepEqual(w.actions(), calls);
    w.tick(T(12, 5));
    assert.deepEqual(w.actions().slice(calls.length), w.resumeCalls);
    assert.deepEqual(w.changes().map(e => e.type), ['coordinator-resume-failed', 'coordinator-resumed']);
  });
}

test('#259 AC-5: respect an owner stop during backoff after a confirmed resume', () => {
  const w = errorWorld();
  w.tick(reset);
  checkErrorResume(w);
  endResume(w, reset + 1, false);
  apiError(w, reset + 2);
  w.tick(T(12, 1));
  assert.match(resumeFailures(w)[0].detail, /resumed turn failed.*12:06:00/);
  const log = w.ledger().log;
  w.set('er-i40c', 'stopped');
  w.tick(T(12, 6));
  assert.deepEqual(w.actions(), w.resumeCalls);
  assert.equal(resumeFailures(w).length, 1);
  assert.deepEqual(w.ledger().log, log);
});

test('#259 AC-5: a fresh error cannot inherit the previous stop while the session is still stopped', () => {
  const w = liveResumeWorld(Infinity, 1, true);
  w.tick(reset);
  w.entry(reset + 1, 'user');
  apiError(w, reset + 2);
  w.tick(T(12, 5));
  assert.deepEqual(w.actions(), [w.resumeCalls[0]]);
  assert.equal(w.loop().failover.errorRetry, undefined);
});

test('#259 AC-5: a model reply or a different failure ends the API error episode silently', () => {
  for (const reply of [{}, usageError, { isApiErrorMessage: true, error: 'unknown' }]) {
    const w = errorWorld();
    w.tick(reset);
    endResume(w, reset, false);
    w.entry(reset + 1, 'assistant', reply);
    w.tick(reset + 2);
    w.tick(T(13));
    checkErrorResume(w);
    assert.deepEqual(resumeFailures(w), []);
    assert.equal(w.loop().failover.errorRetry, undefined);
  }
});

test('#259 AC-5: owner activity during backoff clears the retry and a fresh error acts immediately', () => {
  for (const nextError of [false, true]) {
    const w = errorWorld();
    w.stopFails = true;
    w.tick(reset);
    w.stopFails = false;
    w.entry(reset + 1, 'user');
    if (nextError) apiError(w, reset + 2);
    else w.entry(reset + 2, 'assistant');
    w.tick(reset + 3);
    assert.deepEqual(w.actions().slice(1), nextError ? w.resumeCalls : []);
    w.tick(T(12, 5));
    assert.equal(resumeFailures(w).length, 1);
    assert.equal(w.launches().length, Number(nextError));
  }
});

test('#259 AC-5: a new selection or replacement coordinator cannot inherit an error retry', () => {
  for (const change of ['selection', 'id', 'sessionId', 'takeover']) {
    const w = errorWorld();
    w.stopFails = true;
    w.tick(reset);
    const display = w.get('coordinator-display.json');
    if (change === 'selection') w.put('coordinator-display.json', { ...display, selection: 'new' });
    else if (change === 'takeover') w.put('coordinator-display.json', { identity: { agent: 'codex', label: 'lead' } });
    else {
      const agent = w.agents[w.accts[0].dir][0];
      agent[change] = 'b0000002';
      if (change === 'sessionId') fs.copyFileSync(w.transcript, join(dirname(w.transcript), agent.sessionId + '.jsonl'));
    }
    w.tick(T(12, 5));
    w.tick(T(12, 6));
    assert.deepEqual(w.actions(), [w.resumeCalls[0]], change);
    assert.equal(w.loop().failover.errorRetry, undefined);
  }
});

function assertResumed(w, now) {
  const line = `resumed coordinator er-i40c after the limit reset at ${resetIso}`;
  assert.deepEqual(w.events().filter(e => e.type === 'coordinator-resumed').map(e => e.detail), [line]);
  assert.deepEqual(w.ledger().log.filter(l => l.event.startsWith('resumed ')).map(l => l.event), [line]);
  const retry = w.loop().failover.retry;
  assert.equal(retry.resumedAt, now);
  assert.equal(retry.awaitingTurn, true);
  assert.equal(retry.failures, 0);
  assert.equal(retry.resumeFailures ?? 0, resumeFailures(w).length);
}

test('#259 AC-5: a confirmed reset resume clears the failed successor launch count', () => {
  const w = resetWorld('on');
  w.launchFails = true;
  w.tick(T(10));
  assert.equal(w.loop().failover.retry.failures, 1);
  w.tick(reset);
  assertResumed(w, reset);
});

test('#251 AC-1: resume the original session after a delayed exit or an already stale PID', () => {
  for (const [now, runningProbes] of [[reset, 2], [T(14), 2], [reset, 0]]) {
    const w = liveResumeWorld(runningProbes);
    w.tick(now);
    assert.deepEqual(w.actions(), w.resumeCalls);
    assert.deepEqual(w.probes, runningProbes ? [1234, 1234, 1234] : [1234]);
    assertResumed(w, now);
  }
});

test('#251 AC-1: no sessions directory or only an unrelated record needs no probe', () => {
  for (const missing of [true, false]) {
    const w = liveResumeWorld(0);
    if (missing) rmSync(dirname(w.file), { recursive: true });
    else {
      rmSync(w.file);
      writeFileSync(join(dirname(w.file), '5678.json'), JSON.stringify({ sessionId: 'other', pid: 5678 }));
    }
    w.tick(reset);
    assert.deepEqual(w.actions(), w.resumeCalls);
    assert.deepEqual(w.probes, []);
    assertResumed(w, reset);
  }
});

function assertResumeBackoff(w) {
  const line = `resume failed for coordinator er-i40c after the limit reset at ${resetIso}, retry at 2026-11-19T12:05:00.000Z`;
  assert.deepEqual(w.events().filter(e => e.type === 'coordinator-resume-failed').map(e => e.detail), [line]);
  assert.deepEqual(w.ledger().log.filter(l => l.event.startsWith('resume failed')).map(l => l.event), [line]);
  assert.equal(w.loop().failover.retry.at, T(12, 5));
  assert.equal(w.loop().failover.retry.resumeFailures, 1);
}

test('#251 AC-2: a process still running at timeout defers the resume until the next retry', () => {
  const w = liveResumeWorld(Infinity, 25);
  w.tick(reset);
  assert.deepEqual(w.actions(), w.resumeCalls.slice(0, 1));
  assertResumeBackoff(w);
  assert.ok(w.probes.length > 1);
  const probes = w.probes.length;
  w.tick(T(12, 1));
  w.tick(T(12, 5) - 1);
  assert.deepEqual(w.actions(), w.resumeCalls.slice(0, 1));
  assertResumeBackoff(w);
  w.running = false;
  w.tick(T(12, 5));
  assert.deepEqual(w.actions().slice(1), w.resumeCalls);
  assert.equal(w.probes.length, probes);
  assertResumed(w, T(12, 5));
});

test('#251 AC-2: unreadable, ambiguous or invalid live records clear the retry before stopping', () => {
  for (const invalid of ['malformed', 'invalid UTF-8', 'duplicate', 0, -1, 1.5, '1234', 2 ** 53]) {
    const w = liveResumeWorld(0);
    const other = join(dirname(w.file), '5678.json');
    if (invalid === 'malformed') writeFileSync(other, '{');
    else if (invalid === 'invalid UTF-8') writeFileSync(other, '{"sessionId":"\xff"}', 'latin1');
    else if (invalid === 'duplicate') writeFileSync(other, JSON.stringify({ ...w.record, pid: 5678 }));
    else writeFileSync(w.file, JSON.stringify({ ...w.record, pid: invalid }));
    w.tick(reset);
    assert.deepEqual(w.actions(), [], String(invalid));
    assert.deepEqual(w.probes, []);
    assert.equal(w.loop().failover.retry, undefined);
    assert.deepEqual(w.events().filter(e => e.type === 'coordinator-resume-failed'), []);
    const line = `coordinator er-i40c after the limit reset at ${resetIso}: coordinator activity could not be read`;
    assert.equal(w.ledger().log.filter(l => l.event === line).length, 1);
  }
});

const resetWorld = (setting = 'off') => resumeWorld({ setting, accounts: ['A1', 'A2'] });

function checkReset(w, at = resetIso) {
  const events = w.changes().filter(e => e.type === 'coordinator-reset');
  assert.deepEqual(events.map(e => [e.session, e.detail.selection, e.detail.reset]), [['er-i40c', 'old', at]]);
  assert.deepEqual(w.pending(), events);
  assert.equal(w.ledger().log.filter(l => l.event.includes('er-i40c') && l.event.includes(at) && !/resumed|failed|could not/.test(l.event)).length, 1);
}

test('#252 AC-1: off and legacy batches quietly wait for reset, then resume in place once', () => {
  for (const setting of ['legacy', 'off']) for (const first of [reset, T(14)]) {
    const w = resetWorld(setting);
    if (first === reset) {
      w.usage(0, 10, 10);
      w.put('loop.json', { cooling: { A1: reset } });
    }
    const before = w.coordinatorFiles();
    for (const now of [T(10), reset - 1]) {
      w.tick(now);
      assert.deepEqual(w.actions(), []);
      assert.deepEqual(w.changes(), []);
      assert.deepEqual(w.ledger().log, []);
    }
    w.tick(first);
    checkReset(w);
    assert.deepEqual(w.actions(), w.resumeCalls);
    assert.deepEqual(w.changes().map(e => e.type), ['coordinator-reset', 'coordinator-resumed']);
    assert.equal(w.ledger().log.length, 2);
    assert.ok(w.ledger().log.some(l => /resumed.*er-i40c/.test(l.event) && l.event.includes(resetIso)));
    w.entry(first, 'assistant');
    w.set('er-i40c', 'done');
    for (const delay of [5, 60]) w.tick(first + delay * 60_000);
    assert.equal(w.loop().failover.retry, undefined);
    assert.deepEqual(w.coordinatorFiles(), before);
    assert.deepEqual(w.actions(), w.resumeCalls);
    assert.equal(w.changes().length, 2);
  }
});

test('#252 AC-1: off tracks the later reset without choosing a target or stopping a retired session', () => {
  const w = resetWorld();
  const name = 'er-i40c2';
  const id = w.agent(name, { record: false, alias: 'A2' });
  w.put('loop.json', { failover: { windows: {}, retired: [{ alias: 'A2', dir: w.accts[1].dir, id, name }] } });
  w.tick(T(10));
  w.usage(0, 100, 10, T(14));
  w.tick(reset);
  assert.deepEqual(w.actions(), []);
  assert.deepEqual(w.changes(), []);
  assert.deepEqual(w.ledger().log, []);
  w.entry(reset, 'assistant');
  w.tick(T(14));
  assert.deepEqual(w.actions(), w.callsAfter('the usage limit reset at 2026-11-19T14:00:00.000Z'));
  checkReset(w, '2026-11-19T14:00:00.000Z');
  assert.deepEqual(w.changes().map(e => e.type), ['coordinator-reset', 'coordinator-resumed']);
  assert.ok(!w.claudeCalls.some(c => c.cfg === w.accts[1].dir && c.args[0] === 'auth'));
});

test('#252 AC-1: switching failover from off to on hands over before the reset', () => {
  const w = resetWorld();
  w.tick(T(10));
  assert.equal(w.loop().failover.retry.resetOnly, true);
  assert.deepEqual(w.handoffs(), []);
  w.put('settings.json', { ...w.get('settings.json'), coordinator_failover: 'on' });
  w.tick(T(11));
  assert.deepEqual(w.handoffs().map(handoff => handoff.cfg), [w.accts[1].dir]);
});

test('#252 AC-1: off respects pause, authorization and the source subscription', () => {
  for (const hold of ['paused', 'authorization', 'metered', 'logged out']) {
    const w = resetWorld();
    w.tick(T(10));
    const grant = AUTH.replace('09:00', '11:59');
    if (hold === 'paused') w.put('settings.json', { ...w.get('settings.json'), paused: true });
    else if (hold === 'authorization') w.edit(l => { l.authorization = grant; });
    else w.auth[w.accts[0].dir] = ok({ loggedIn: hold === 'metered', apiProvider: 'foundry' });
    w.tick(reset);
    assert.deepEqual(w.actions(), []);
    assert.deepEqual(w.pending(), []);
    if (hold === 'paused' || hold === 'authorization') {
      w.put('settings.json', { ...w.get('settings.json'), paused: false, authorization: w.ledger().authorization });
      w.tick(T(13));
      assert.deepEqual(w.actions(), w.resumeCalls);
      checkReset(w);
    } else {
      assert.equal(w.loop().failover.retry, undefined);
      assert.equal(w.ledger().log.filter(l => l.event.includes('cannot resume the coordinator') && l.event.includes(resetIso)).length, 1);
    }
  }
});

test('#252 AC-2: a descendant wait wakes once and a successor cannot claim its reset', async () => {
  for (const takeover of [false, true]) {
    const w = resetWorld();
    w.live('idle');
    w.arm(takeover ? ['--batch=' + w.dir] : ['--batch', w.dir]);
    w.tick(T(10));
    w.tick(reset);
    checkReset(w);
    assert.equal(w.loop().failover.retry, undefined);
    if (takeover) w.put('coordinator-display.json', { ...w.get('coordinator-display.json'), selection: 'new' });
    const result = await wait(w.dir, { selection: takeover ? 'new' : 'old', timeoutSeconds: 0 });
    assert.deepEqual(result, takeover ? { code: 3 } : { code: 0, events: w.changes() });
    w.tick(T(12, 5));
    w.tick(T(13));
    assert.deepEqual(w.actions(), []);
    assert.equal(w.changes().length, 1);
    assert.equal(w.ledger().log.length, 1);
  }
});

test('#252 AC-2/3: only this session’s descendant wait for this absolute batch directory blocks a resume', () => {
  for (const condition of ['idle', 'shell', 'other batch', 'unrelated', 'relative', 'other command', 'echo']) {
    const w = resetWorld();
    w.live(condition === 'shell' ? 'shell' : 'idle');
    if (condition === 'other batch') w.arm(['--batch', w.dir + '0']);
    if (condition === 'unrelated') w.arm(undefined, 101);
    if (condition === 'relative') w.arm(['--batch', 'i40']);
    if (condition === 'other command') w.process(120, 100, ['node', 'batch.mjs', 'status', '--batch', w.dir, 'wait']);
    if (condition === 'echo') w.process(120, 100, ['echo', 'batch.mjs', 'wait', '--batch', w.dir]);
    w.tick(T(10));
    w.tick(reset);
    assert.deepEqual(w.actions(), w.resumeCalls, condition);
    checkReset(w);
  }
});

for (const [entry, code, resume] of [
  ['stat', 'ENOENT', true], ['stat', 'ESRCH', true], ['record', 'ENOENT', true],
  ['stat', 'EACCES', false], ['record', 'ESRCH', false],
]) {
  test(`#252 AC-2/3: ${code} reading an unrelated ${entry} during the reset scan`, (t) => {
    const w = resetWorld();
    w.live('idle');
    w.tick(T(10));
    w.process(300, 1, ['other']);
    const record = join(w.accts[0].dir, 'sessions', '300.json');
    writeFileSync(record, JSON.stringify({ pid: 300, sessionId: 'other', status: 'idle' }));
    const target = entry === 'stat' ? join(w.procRoot, '300', 'stat') : record;
    const real = fs.readFileSync;
    const reads = t.mock.method(fs, 'readFileSync', (path, ...rest) => {
      if (path === target) {
        if (code !== 'ENOENT') throw Object.assign(new Error(code), { code });
        rmSync(path); // The directory scan already listed this file.
      }
      return real(path, ...rest);
    });
    syncBuiltinESMExports();
    t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
    w.tick(reset);
    assert.ok(reads.mock.calls.some(call => call.arguments[0] === target));
    checkReset(w);
    assert.deepEqual(w.actions(), resume ? w.resumeCalls : []);
    assert.equal(w.ledger().log.some(l => l.event.includes('could not be read')), !resume);
  });
}

function preventStop(w, condition) {
  w.live(condition === 'busy' ? 'busy' : 'idle');
  if (condition === 'armed') w.arm();
  if (condition === 'duplicate') w.live('idle', 101);
  if (condition === 'malformed') writeFileSync(join(w.accts[0].dir, 'sessions', '100.json'), '{');
  if (condition === 'no procfs') rmSync(w.procRoot, { recursive: true });
  if (condition === 'bad stat') writeFileSync(join(w.procRoot, '100', 'stat'), 'incomplete');
  if (condition === 'unreadable arguments') {
    w.arm();
    rmSync(join(w.procRoot, '120', 'cmdline'));
  }
}

test('#252 AC-3: busy or unreadable activity leaves the coordinator running after the judgment', () => {
  for (const condition of ['busy', 'malformed', 'duplicate', 'no procfs', 'bad stat', 'unreadable arguments']) {
    const w = resetWorld();
    preventStop(w, condition);
    w.tick(T(10));
    for (const now of [reset, T(12, 5), T(13)]) {
      w.tick(now);
      assert.equal(w.loop().failover?.retry, undefined, condition);
      assert.deepEqual(w.actions(), [], condition);
    }
    checkReset(w);
    assert.equal(w.changes().length, 1);
    assert.equal(w.ledger().log.filter(l => l.event.includes(resetIso) && /activity could not be read/.test(l.event)).length, condition === 'busy' ? 0 : 1);
  }
});

function endResume(w, at, apiError = true) {
  w.entry(at, 'user', { message: { content: 'continue' } });
  if (apiError) w.entry(at, 'assistant', { isApiErrorMessage: true });
  w.set('er-i40c', 'done');
}

test('#252 AC-4: API-only turns stop retrying when the next delay exceeds six hours', () => {
  const w = resetWorld();
  w.tick(T(10));
  let now = reset;
  for (const [index, delay] of [5, 10, 15, ...Array(15).fill(20), null].entries()) {
    w.tick(now);
    const count = index + 1;
    assert.deepEqual(w.actions(), Array(count).fill(w.resumeCalls).flat());
    assert.equal(w.changes().filter(e => e.type === 'coordinator-resumed').length, count);
    if (index === 0) checkReset(w); // The ledger keeps only the last 30 lines.
    assert.equal(w.changes().filter(e => e.type === 'coordinator-reset').length, 1);
    endResume(w, now);
    now += 60_000;
    const actions = w.actions();
    w.tick(now);
    assert.deepEqual(w.actions(), actions);
    const failures = w.changes().filter(e => e.type === 'coordinator-resume-failed');
    assert.equal(failures.length, count);
    const line = failures.at(-1).detail;
    assert.ok(line.includes('er-i40c') && line.includes(resetIso));
    assert.equal(w.ledger().log.filter(l => l.event === line).length, 1);
    const events = w.changes();
    if (delay !== null) {
      now += delay * 60_000;
      assert.ok(line.includes(new Date(now).toISOString()));
      w.tick(now - 1);
    } else {
      assert.match(line, /no further resume.*this window/);
      assert.equal(w.loop().failover.retry, undefined);
      w.tick(T(19));
      w.tick(T(20));
    }
    assert.deepEqual(w.changes(), events);
    assert.deepEqual(w.actions(), actions);
  }
});

test('#252 AC-4: wait while working, count a missing assistant, accept an owner turn during backoff', () => {
  for (const success of ['resumed', 'owner']) {
    const w = resumeWorld(); // failover on, no handover target
    w.tick(T(10));
    w.tick(reset);
    const before = w.changes();
    w.tick(T(12, 1));
    assert.deepEqual(w.changes(), before);
    assert.ok(w.loop().failover.retry);
    endResume(w, reset, false);
    if (success === 'resumed') w.entry(reset, 'assistant', { isApiErrorMessage: false });
    w.tick(T(12, 2));
    if (success === 'owner') {
      assert.equal(w.changes().at(-1).type, 'coordinator-resume-failed');
      w.entry(T(12, 3), 'assistant');
      w.tick(T(12, 4));
    }
    assert.equal(w.loop().failover.retry, undefined);
    w.tick(T(12, 7));
    assert.equal(w.changes().length, before.length + Number(success === 'owner'));
    assert.deepEqual(w.actions(), w.resumeCalls);
  }
});

test('#252 AC-4: every later stop rechecks activity, without another reset judgment', () => {
  for (const condition of ['armed', 'busy', 'malformed', 'no procfs', 'transcript']) {
    const w = resetWorld();
    w.tick(T(10));
    w.tick(reset);
    endResume(w, reset);
    if (condition === 'transcript') rmSync(w.transcript);
    w.tick(T(12, 1));
    if (condition !== 'transcript') {
      assert.equal(w.changes().at(-1)?.type, 'coordinator-resume-failed');
      preventStop(w, condition);
    }
    w.tick(T(12, 6));
    assert.equal(w.loop().failover.retry, undefined);
    w.tick(T(13));
    checkReset(w);
    assert.deepEqual(w.actions(), w.resumeCalls);
    const unreadable = !['armed', 'busy'].includes(condition);
    assert.equal(w.ledger().log.filter(l => l.event.includes(resetIso) && /activity could not be read/.test(l.event)).length, Number(unreadable));
  }
});

test('#252 AC-4: never retry against a replacement with the same name in the same checkout', () => {
  const w = resetWorld();
  w.tick(T(10));
  w.tick(reset);
  endResume(w, reset);
  w.tick(T(12, 1));
  w.agents[w.accts[0].dir] = [];
  const other = w.agent('er-i40c', { record: false });
  writeTranscript(w.accts[0], 'session-' + other, [{ timestamp: '2026-11-19T11:59:00Z' }]);
  w.tick(T(12, 6));
  assert.deepEqual(w.actions(), w.resumeCalls);
  assert.equal(w.loop().failover.retry, undefined);
  assert.ok(w.ledger().log.some(l => /activity could not be read/.test(l.event)));
});

test('#252 AC-4: classify the resumed turn before moving to a new usage window', () => {
  const w = resetWorld();
  w.tick(T(10));
  w.tick(reset);
  w.usage(0, 100, 10, T(14));
  w.tick(T(12, 1));
  endResume(w, reset);
  w.tick(T(12, 2));
  assert.equal(w.changes().at(-1)?.type, 'coordinator-resume-failed');
  w.tick(T(12, 7));
  assert.deepEqual(w.actions(), w.resumeCalls);
  w.tick(T(14));
  assert.deepEqual(w.actions(), [...w.resumeCalls, ...w.callsAfter('the usage limit reset at 2026-11-19T14:00:00.000Z')]);
  assert.deepEqual(w.pending().map(e => e.detail.reset), [resetIso, '2026-11-19T14:00:00.000Z']);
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
  for (const activity of ['2026-11-19T12:01:00Z', resetIso, 'working', 'API error']) {
    const w = resumeWorld();
    w.tick(T(10));
    if (activity === 'working') w.set('er-i40c', 'working');
    else if (activity === 'API error') w.entry(reset, 'assistant', { isApiErrorMessage: true });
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
    assert.ok(!w.events().some(e => e.type === 'coordinator-reset'));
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
    assert.ok(w.loop().failover.retry);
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
    assert.deepEqual(claimed.events.map(e => e.type), ['coordinator-reset', 'stall']);
    w.entry(firstTick, 'assistant');
    w.set('er-i40c', 'done');
    for (const delay of [5, 60]) w.tick(firstTick + delay * 60_000);
    assert.deepEqual(w.actions(), w.resumeCalls);
    assert.equal(w.loop().failover.retry, undefined);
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
    assert.equal(!!w.loop().failover.retry, !accepted);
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
  assert.ok(w.loop().failover.retry);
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

test('#203 AC-7f: failed stops, failed resumes and copy receipts back off to twenty minutes', () => {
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
    for (const [index, delay] of [5, 10, 15, 20, 20, 20].entries()) {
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
    assert.ok(w.loop().failover.retry);
    assert.equal(w.events().filter(e => e.type === 'coordinator-reset').length, 1);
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
  assert.deepEqual(w.actions(), w.callsAfter('the usage limit reset at 2026-11-19T14:00:00.000Z'));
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
    assert.ok(!w.events().some(e => e.type === 'coordinator-reset'));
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

for (const [repo, abbr, expected] of [[REPO, undefined, 'er'], [REPO, 'xy', 'xy'], [LIB, 'er', 'el']]) {
  test(`#291 AC-2.6 loop passes the row abbreviation ${expected} to review`, () => {
    const w = repo === LIB ? v2world([row2(1, LIB, 7)]) : world({ rows: [row(1, 7)] });
    w.issues[repo === LIB ? lib(7) : 7] = { refined: true, pr: { number: 55 } };
    const ctx = w.ctx(T(10));
    ctx.settings.abbr = abbr;
    const launches = [];
    ctx.claude = (cmd, args, opts) => {
      if (args[0] === '--bg') launches.push(opts.env.DEV_REVIEW_PR_ABBR);
      return w.claude(cmd, args, opts);
    };
    assert.deepEqual(tick(ctx).launched, [expected + '-pr55']);
    assert.deepEqual(launches, [expected]);
  });
}

test('#291 AC-2.7 a tick neither adopts the background reviewer nor takes it for the merge worker', () => {
  const w = world({ rows: [row(1, 41, { pr: 55, status: 'reviewing' })] });
  w.issues[41] = { refined: true, pr: { number: 55, approved: true } };
  w.agent('er-pr55r2', { state: 'working', record: false });
  assert.deepEqual(w.tick(T(11)).launched, ['er-pr55m']);
  assert.deepEqual(w.sessions().map(r => r.name), ['er-pr55m']);
});
