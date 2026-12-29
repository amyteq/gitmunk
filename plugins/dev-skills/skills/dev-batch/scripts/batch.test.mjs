import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runGuardedEdit } from '../../../scripts/edit-body.mjs';
import { savedSettings } from './config.mjs';
import { digest, recheckName } from './decisions.mjs';
import { queueJudgment } from './events.mjs';
import { configureWake, scan } from './wake.mjs';
import { findRegion, parseLedger, renderLedger } from './ledger.mjs';
import { tick as batchTick } from './loop.mjs';
import { noTable, stubBin, tempDir, withPath } from './test-helpers.mjs';

const BATCH = fileURLToPath(new URL('./batch.mjs', import.meta.url));
const REPO = 'example-org/example-repo';
const LOGIN = 'bot-user';
const AUTH = "Owner authorization (2026-11-19 09:00 UTC, coordinator session `er-i40c`, owner's invocation `/dev-batch init src=40`): for every task in this ledger, refine, implement, review, and squash merge each approval-eligible PR.";
const ISSUE = `repos/${REPO}/issues/40`;
const PLAIN = { __typename: 'Issue', labels: { totalCount: 0, nodes: [] }, body: 'Plain issue.', comments: { totalCount: 0, nodes: [] }, closedByPullRequestsReferences: { nodes: [] }, timelineItems: { nodes: [] } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const lines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// The detached worker and app server can read the world or a thread during any write.
function saveJson(path, value) {
  const tmp = path + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, path);
}

// gh answers from the world file (STUB_FIXTURE) and writes source edits and new comments back into it.
const GH = `
${saveJson}
const w = fixture();
const save = () => saveJson(env.STUB_FIXTURE, w);
const out = (v) => process.stdout.write(JSON.stringify(v));
const q = argv.find((a) => a.startsWith('query=')) ?? '';
const field = (k) => argv.find((a) => a.startsWith(k + '='))?.slice(k.length + 1);
const body = () => fs.readFileSync(field('body').slice(1), 'utf8');
const named = field('owner') && \`\${field('owner')}/\${field('name')}\`; // #56: another repository's issues are keyed "owner/repo#N"
// Arm the selected failure only inside the interview claim. Preflight reads facts too.
if (w.pickup && argv[1] === 'user') {
  w.claiming = true; save();
  if (w.pickup === 'refusal') { out({ login: 'other-user' }); return; }
}
if (w.claiming && ((w.pickup === 'user' && argv[1] === 'user')
  || (w.pickup === 'facts' && q.includes(': issueOrPullRequest(number'))
  || (w.pickup === 'receipt' && argv.includes('PATCH')))) {
  w.failed = w.pickup; w.claiming = false; save();
  process.stderr.write('HTTP 502: pickup ' + w.failed); process.exit(1);
}
const nodeOf = (repo, n) => w.nodes?.[repo + '#' + n] ?? w.node;
const prOf = (repo, n) => w.prs?.[repo + '#' + n] ?? nodeOf(repo, n).closedByPullRequestsReferences.nodes.find((p) => p.number === Number(n));
const nodes = (repo, text) => Object.fromEntries([
  ...[...text.matchAll(/issue_(\\d+): issueOrPullRequest/g)].map((m) => ['issue_' + m[1], nodeOf(repo, m[1])]),
  ...[...text.matchAll(/pr_(\\d+): pullRequest/g)].map((m) => ['pr_' + m[1], prOf(repo, m[1])]),
]);
if (argv[1] === '--paginate') {
  if (w.requireLaunchLease) {
    const lease = JSON.parse(fs.readFileSync(env.XDG_STATE_HOME + '/dev-batch/' + w.repo + '/i40/lease.json', 'utf8'));
    require('node:assert/strict').equal(lease.holder, 'cli');
  }
  const [repo, n] = argv.at(-1).slice(6).split('/issues/');
  const number = n.split('/')[0];
  out(w.labelPages?.[repo + '#' + number] ?? [(prOf(repo, number) ?? nodeOf(repo, number)).labels.nodes]);
}
else if (argv[0] === 'repo') out({ nameWithOwner: w.repo });
else if (argv[1] === 'user') out({ login: w.login });
else if (/^repos\\/[^/]+\\/[^/]+$/.test(argv[1] ?? '')) {
  const v = w.repoInfo?.[argv[1].slice(6)];
  if (v) out(v); else { process.stderr.write('HTTP 404: Not Found'); process.exitCode = 1; }
} else if (q.includes('issueOrPullRequest') && !q.includes('issue_')) {
  const t = w.kinds[named && named !== w.repo ? named + '#' + field('number') : field('number')];
  out({ data: { repository: { issueOrPullRequest: t && t !== 'Discussion' ? { __typename: t, id: t + '_' + field('number') } : null, discussion: t === 'Discussion' ? { id: 'D_1' } : null } }, errors: [{ type: 'NOT_FOUND' }] });
  process.exitCode = 1;
} else if (w.discussionComment && q.includes('comments(first: 100') && named === w.repo && field('number') === '9') {
  out({ data: { repository: { discussion: { comments: { nodes: [w.discussionComment], pageInfo: { hasNextPage: false } } } } } });
} else if (w.discussionComment && field('id') === w.discussionComment.id && q.includes('node(id:')) {
  out({ data: { node: w.discussionComment } });
} else if (w.discussionComment && field('id') === w.discussionComment.id && q.includes('updateDiscussionComment')) {
  w.discussionComment.body = body(); save(); out({ data: { updateDiscussionComment: { comment: w.discussionComment } } });
} else if (w.discussion && q.includes('discussion(number: $number) { id body') && field('number') === String(w.discussion.number)) { // #202 F045: a discussion body source
  const e = w.editOnRead; // only the reads of a command run with STUB_TAG set to \`tag\`, when it is given
  if (e && (e.tag === undefined || e.tag === env.STUB_TAG)) { if (--e.after === 0) w.discussion.body = e.body ?? w.discussion.body + e.text; save(); }
  out({ data: { repository: { discussion: w.discussion } } });
} else if (w.discussion && q.includes('updateDiscussion(input') && field('id') === w.discussion.id) {
  w.discussion.body = body(); w.writes?.push(w.discussion.body); save(); out({ data: { updateDiscussion: { discussion: { id: w.discussion.id } } } });
} else if (q.includes(': issueOrPullRequest(number') && w.factsDown) process.exitCode = 1;
else if (q.includes(': repository(owner: $owner_')) {
  out({ data: Object.fromEntries(q.split(/(?=repo_\\d+: repository)/).slice(1).map((part) => {
    const i = part.match(/^repo_(\\d+)/)[1];
    const repo = field('owner_' + i) + '/' + field('name_' + i);
    return ['repo_' + i, nodes(repo, part)];
  })) });
}
else if (q.includes(': issueOrPullRequest(number') || q.includes(': pullRequest(number')) out({ data: { repository: nodes(named, q) } });
else if (argv.includes('POST')) {
  w.comments.push(body());
  if (argv[3] === 'repos/' + w.repo + '/issues/41/comments' && !w.lostReply) {
    w.node.comments.nodes.push({ databaseId: null, body: body(), author: { login: w.login }, authorAssociation: 'OWNER',
      url: 'https://github.com/' + w.repo + '/issues/41#issuecomment-900', createdAt: '2026-01-02T00:00:00Z' });
    w.node.comments.totalCount++;
  }
  save(); out({ id: 900 });
}
else if (argv.includes('PATCH')) {
  w.sources[argv[3]].body = body();
  if (w.duringPatch) {
    const { path, text } = w.duringPatch;
    if (text === undefined) fs.rmSync(path, { force: true }); else fs.writeFileSync(path, text);
    delete w.duringPatch;
  }
  if (w.disableLauncher) fs.chmodSync(w.disableLauncher, 0o644);
  w.writes?.push(w.sources[argv[3]].body);
  if (w.afterPatch) { // #202 F041: an owner edit between the PATCH and the read after it, once
    const p = w.afterPatch;
    w.sources[argv[3]].body = p.append == null ? w.sources[argv[3]].body.replace(new RegExp(p.pattern, 'm'), p.replacement) : w.sources[argv[3]].body + p.append;
    delete w.afterPatch;
  }
  save(); out({});
}
else if (w.sources[argv[1]]) {
  if (w.editOnRead) { if (--w.editOnRead.after === 0) w.sources[argv[1]].body = w.editOnRead.body ?? w.sources[argv[1]].body + w.editOnRead.text; save(); } // #202 D14, F040: an edit, or another host's publication, between two reads
  out(w.sources[argv[1]]);
}
else { process.stderr.write('unexpected gh ' + argv.join(' ')); process.exitCode = 1; }
`;
// git: the checkout's top level and its origin, from the world file.
const GIT = `
const w = fixture();
if (argv.join(' ') === 'rev-parse --show-toplevel' && w.checkout) process.stdout.write(w.checkout + '\\n');
else if (argv.join(' ') === 'remote get-url origin') process.stdout.write(w.origin + '\\n');
else if (argv[0] === '-C' && argv.slice(2).join(' ') === 'remote get-url origin' && w.origins?.[argv[1]]) process.stdout.write(w.origins[argv[1]] + '\\n');
else process.exitCode = 128;
`;
// claude: login per config directory, the agents listed per directory, and a launch that always starts.
const CLAUDE = `
const w = fixture();
const cfg = env.CLAUDE_CONFIG_DIR;
if (argv[0] === 'auth') process.stdout.write(JSON.stringify({ loggedIn: !w.loggedOut.includes(cfg), apiProvider: w.providers?.[cfg] }));
else if (argv[0] === 'agents' && w.agentsFail?.includes(cfg)) process.exit(1);
else if (argv[0] === 'agents' && w.agentsHang?.includes(cfg)) setTimeout(() => process.exit(1), 60_000);
else if (argv[0] === 'agents') {
  if (w.releaseDuringListing) {
    fs.rmSync(w.releaseDuringListing);
    delete w.releaseDuringListing;
    fs.writeFileSync(env.STUB_FIXTURE, JSON.stringify(w));
  }
  // #202 F033: a file another command writes while takeover resolves its identity
  if (w.duringListing) { fs.mkdirSync(require('node:path').dirname(w.duringListing.path), { recursive: true }); fs.writeFileSync(w.duringListing.path, w.duringListing.text); }
  process.stdout.write(JSON.stringify(w.agents[cfg] ?? []));
}
else if (argv[0] === 'stop' && w.stopFails) process.exit(1);
else if (argv[0] === 'stop' && w.afterStop) {
  w.agents[cfg].find(agent => agent.id === argv[1]).state = w.afterStop;
  w.agents[cfg] = w.agents[cfg].filter(agent => agent.state !== 'gone');
  fs.writeFileSync(env.STUB_FIXTURE, JSON.stringify(w));
}
else if (argv[0] === '--bg') {
  if (w.launchFails) process.exit(1);
  if (w.noReceipt) process.exit(0);
  // what the batch had recorded when the launch ran
  try { fs.copyFileSync(env.XDG_STATE_HOME + '/dev-batch/example-org/example-repo/i40/sessions.json', env.STUB_FIXTURE + '.launch'); } catch {}
  try { fs.copyFileSync(env.XDG_STATE_HOME + '/dev-batch/example-org/example-repo/merge.lock', env.STUB_FIXTURE + '.lock'); } catch {}
  process.stdout.write('Started background session c0ffee01\\n');
}
`;

// A repository with issue #40 (and #50) as possible sources, stub gh and claude on PATH, and accounts A1… in a temp dir.
function world({ association = 'OWNER', body = 'Intro text.\n', accounts = ['A1'] } = {}) {
  const root = tempDir();
  const bin = join(root, 'bin');
  mkdirSync(bin);
  stubBin(bin, 'gh', GH);
  stubBin(bin, 'claude', CLAUDE);
  stubBin(bin, 'git', GIT);
  const checkout = join(root, 'checkout');
  mkdirSync(checkout);
  const accts = accounts.map((alias) => { const dir = join(root, alias); mkdirSync(dir); return { alias, dir }; });
  const file = join(root, 'world.json');
  const log = join(root, 'stub.log');
  const source = (text) => ({ body: text, user: { login: 'owner-user' }, author_association: association });
  writeFileSync(file, JSON.stringify({ repo: REPO, login: LOGIN, checkout, origin: `git@github.com:${REPO}.git`, kinds: { 40: 'Issue', 50: 'Issue', 9: 'Discussion', 77: 'PullRequest' }, node: PLAIN,
    comments: [], agents: {}, loggedOut: [], sources: { [ISSUE]: source(body), [`repos/${REPO}/issues/50`]: source('Second tracker.\n') } }));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:DEV_BATCH_|CLAUDE_|DEV_SKILLS_CONFIG$)/.test(k))),
    PATH: withPath(bin), HOME: root, XDG_STATE_HOME: join(root, 'state'), CLAUDE_CONFIG_DIR: accts[0].dir,
    DEV_BATCH_ACCOUNTS: JSON.stringify(accts.map((a) => a.dir)), STUB_FIXTURE: file, STUB_LOG: log };
  const w = {
    root, accts, env, checkout, dir: join(root, 'state', 'dev-batch', 'example-org', 'example-repo', 'i40'),
    cli: (...args) => {
      const r = spawnSync(process.execPath, [BATCH, ...args], { cwd: root, env: w.env, encoding: 'utf8' });
      let out = null;
      try { out = JSON.parse(r.stdout); } catch { /* checked by the caller */ }
      return { code: r.status, out, text: r.stdout + r.stderr };
    },
    get: () => json(file),
    set: (fn) => { const v = json(file); fn(v); saveJson(file, v); },
    calls: (name, first) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
      .filter((c) => c.name === name && (first === undefined || c.argv[0] === first)),
    tasks: (list) => { const p = join(root, `tasks-${Math.random()}.json`); writeFileSync(p, JSON.stringify(list)); return p; },
    body: () => json(file).sources[ISSUE].body,
    ledger: () => { const b = w.body(); const r = findRegion(b); return parseLedger(b.slice(r.start, r.end)).ledger; },
    file: (name) => join(w.dir, name),
    init: (src = '40', ...identity) => w.cli('init', '--src', src, '--tasks', w.tasks([{ issue: 41, title: 'Export', deps: [] }, { issue: 42, title: 'Import', deps: [41] }]),
      '--settings', '{"cap":"2"}', '--authorization', AUTH, ...identity),
    // #202: a session's transcript with its `agent-name` entries, oldest first.
    transcript: (dir, sessionId, names) => {
      const folder = join(dir, 'projects', '-checkout');
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, sessionId + '.jsonl'), names.map((agentName) => JSON.stringify({ type: 'agent-name', agentName, sessionId }) + '\n').join(''));
    },
    // #202: the helper runs as a new session that its transcript in CLAUDE_CONFIG_DIR names `name`.
    own: (name) => {
      w.env.CLAUDE_CODE_SESSION_ID = randomUUID();
      w.transcript(w.env.CLAUDE_CONFIG_DIR, w.env.CLAUDE_CODE_SESSION_ID, [name]);
    },
  };
  return w;
}

const activeSummary = (body) => region(body).split(/^Owner authorization|^Roll call:/m)[0];

function stateFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).sort()
    .filter((name) => statSync(join(dir, name)).isFile())
    .map((name) => [name, readFileSync(join(dir, name))]);
}

test('a missing explicit settings file stops init, config, takeover and their previews before any writes or gh calls', (t) => {
  const w = world();
  t.after(() => rmSync(w.root, { recursive: true, force: true }));
  const state = w.env.XDG_STATE_HOME;
  const missing = join(w.root, 'missing.json');
  function refused(run) {
    const before = stateFiles(state), calls = w.calls('gh').length;
    const result = run();
    assert.equal(result.code, 2, result.text);
    assert.ok(result.text.includes(missing), result.text);
    assert.deepEqual(stateFiles(state), before);
    assert.equal(w.calls('gh').length, calls);
  }
  w.env.DEV_SKILLS_CONFIG = missing;
  refused(() => w.init());
  assert.equal(existsSync(state), false);

  w.env.DEV_SKILLS_CONFIG = join(w.root, 'valid.json');
  writeFileSync(w.env.DEV_SKILLS_CONFIG, '{}');
  const init = w.init();
  assert.equal(init.code, 0, init.text);
  w.env.DEV_SKILLS_CONFIG = missing;
  for (const args of [['config', 'cap=5'], ['takeover', 'src=40'], ['ask', 'init'],
    ['ask', 'config', 'cap=5'], ['ask', 'takeover', 'src=40']]) {
    refused(() => w.cli(...args));
  }
});

for (const abbr of ['sk', 'rk']) {
  test(`generated ${abbr} coordinator survives named handover, successor and routing-marker rebuild`, async () => {
    const w = world({ accounts: ['A1', 'A2'] });
    w.env.DEV_BATCH_ABBR = abbr;
    const first = `${abbr}-i40c`;
    w.own(first);
    const init = w.cli('init', '--src', '40', '--tasks', w.tasks([T41]), '--settings', '{}',
      '--coordinator', 'claude', '--session-label', first, '--claude-account', 'A1');
    assert.equal(init.code, 0, init.text);
    const initial = w.ledger();
    if (abbr === 'rk') w.set((v) => { v.agents[w.accts[1].dir] = Array.from({ length: 8 }, (_, i) => ({ name: first + (i + 2) })); });
    const hand = w.cli('handover', '--acct', 'A2');
    assert.equal(hand.code, 0, hand.text);
    const name = hand.out.session;
    assert.equal(name, first + (abbr === 'sk' ? '2' : '10'));
    const handed = w.ledger();
    if (abbr === 'rk') { // An older confirmed handover saved its target directory, but masked the label.
      const path = w.file('coordinator-display.json');
      const receipt = json(path);
      receipt.identity = { agent: 'claude', label: 'unknown', accountDir: w.accts[1].dir };
      writeFileSync(path, JSON.stringify(receipt));
      assert.equal(w.cli('tick', '--batch', w.dir).code, 0);
      assert.equal(w.ledger().summary[0], `Active coordinator: Claude · session ${name} · Claude account A2 · model unknown · effort unknown`);
    }
    w.env.CLAUDE_CONFIG_DIR = w.accts[1].dir;
    w.own(name);
    const take = w.cli('takeover', '--coordinator', 'claude', '--session-label', name);
    assert.equal(take.code, 0, take.text);
    await stopLoopOf(w, w.dir, take);
    const successor = w.ledger();
    rmSync(join(w.root, 'state'), { recursive: true });
    delete w.env.DEV_BATCH_ABBR; // a v=1 rebuild need not know the original custom abbreviation
    // #202: a takeover records its own records' name; a key-shaped one passes only as the route rebuilt from the marker.
    const rebuild = w.cli('takeover', 'src=40', '--force', '--coordinator', 'claude');
    assert.equal(rebuild.code, 0, rebuild.text);
    await stopLoopOf(w, w.dir, rebuild);
    assert.deepEqual([initial.header.coordinator, handed.header.coordinator, successor.header.coordinator, w.ledger().header.coordinator],
      [first, name, name, name]);
    assert.equal(initial.summary[0], `Active coordinator: Claude · session ${first} · Claude account A1 · model unknown · effort unknown`);
    assert.equal(handed.summary[0], `Active coordinator: Claude · session ${name} · Claude account A2 · model opus · effort xhigh`);
    assert.equal(successor.summary[0], `Active coordinator: Claude · session ${name} · Claude account A2 · model unknown · effort unknown`);
    assert.equal(parseLedger(renderLedger(handed)).ledger.header.coordinator, name);
    assert.equal(w.cli('status', `session=${name}`).out.coordinator, name);
    assert.equal(w.ledger().summary[0], successor.summary[0]);
    assert.equal(rebuild.out.authorization, 'needs-owner');
  });
}

test('key-shaped labels, profiles, aliases and malformed imported locators stay private', () => {
  const w = world();
  const lookalike = 'sk-i40c2';
  w.env.DEV_BATCH_ACCOUNTS = JSON.stringify([{ alias: lookalike, dir: w.accts[0].dir }]);
  const init = w.cli('init', '--src', '40', '--tasks', w.tasks([T41]), '--settings',
    JSON.stringify({ impl: 'codex', impl_profile: 'rk-d9c10', fixer_model: 'sk-x' }),
    '--coordinator', 'claude', '--session-label', lookalike, '--claude-account', lookalike);
  assert.equal(init.code, 0, init.text);
  assert.equal(w.ledger().summary[0], 'Active coordinator: Claude · session unknown · Claude account unknown · model unknown · effort unknown');
  assert.doesNotMatch(w.body(), /sk-i40c2|rk-d9c10|sk-x/);
  for (const secret of ['sk-x', 'rk-test-synthetic-key', 'sk-i40c1', 'rk-i40c02', 'sk-i0c', 'sk-i40c2extra',
    'sk_i40c2', 'sk-i40a2', 'sk-I40C2', 'rk-i40c9007199254740992', 'sk-i94c2', 'rk-d40c2', 'ghp_fixture', 'thread-id-test']) {
    const imported = region(w.body()).replace('locator=er-i40c preferred-account=-', `locator=${secret} preferred-account=${secret}`);
    assert.ok(imported.includes(secret));
    const { ledger } = parseLedger(imported, { src: { kind: 'issue', number: 40 } });
    const marker = renderLedger(ledger).split('\n').find((line) => line.startsWith('<!-- dev-batch:routing'));
    assert.equal(marker, '<!-- dev-batch:routing locator=- preferred-account=- -->', secret);
  }
});

test('an imported route cannot fill the missing name in an old handover receipt', async () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.env.DEV_BATCH_ABBR = 'rk';
  assert.equal(w.cli('init', '--src', '40', '--tasks', w.tasks([T41]), '--settings', '{}').code, 0);
  assert.equal(w.cli('handover', '--acct', 'A2').code, 0);
  const display = json(w.file('coordinator-display.json'));
  display.identity = { agent: 'claude', label: 'unknown', accountDir: w.accts[1].dir };
  writeFileSync(w.file('coordinator-display.json'), JSON.stringify(display));
  rmSync(w.file('coordinator.json'));
  const edited = w.body().replace('locator=rk-i40c2', 'locator=rk-i40c7');
  w.set((v) => { v.sources[ISSUE].body = edited; });
  writeFileSync(w.file('ledger.last.md'), region(edited));
  assert.equal(w.cli('tick').code, 0);
  assert.equal(w.ledger().header.coordinator, 'rk-i40c7');
  assert.equal(w.ledger().summary[0], 'Active coordinator: Claude · session unknown · Claude account A2 · model unknown · effort unknown');
  w.env.CLAUDE_CONFIG_DIR = w.accts[1].dir;
  const take = w.cli('takeover', '--coordinator', 'claude', '--session-label', 'rk-i40c7');
  assert.equal(take.code, 0, take.text);
  await stopLoopOf(w, w.dir, take);
  // #202: the account comes from CLAUDE_CONFIG_DIR; no record confirms the label.
  assert.equal(w.ledger().summary[0], 'Active coordinator: Claude · session unknown · Claude account A2 · model unknown · effort unknown');
  assert.match(take.out.warnings.join('\n'), /--session-label could not be confirmed/);
});

test('public summary follows an explicit coordinator across direct takeover, restart and named handover', async (t) => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.own('er-i40c');
  const init = w.cli('init', '--src', '40', '--tasks', w.tasks([T41]), '--settings', '{}', '--authorization', AUTH,
    '--coordinator', 'claude', '--session-label', 'er-i40c', '--claude-account', 'A1');
  assert.equal(init.code, 0, init.text);
  assert.match(activeSummary(w.body()), /^Active coordinator: Claude · session er-i40c · Claude account A1 · model unknown · effort unknown$/m);
  // The coordinator has already supplied the current ready verdict. Only implementation needs a worker.
  w.set((v) => { v.node = refinedNode(REPO, 41); v.node.closedByPullRequestsReferences.nodes = []; });
  const take = w.cli('takeover', '--coordinator', 'codex', '--session-label', 'batch-lead', '--refine-owner', 'coordinator');
  assert.equal(take.code, 0, take.text);
  t.after(() => { try { process.kill(take.out.loop.pid); } catch { /* already stopped */ } });
  assert.deepEqual(take.out.tick.launched, ['er-i41a']);
  await stopLoopOf(w, w.dir, take);
  assert.equal(w.cli('tick').code, 0);
  const summary = activeSummary(w.body());
  assert.match(summary, /^Active coordinator: Codex · session batch-lead · profile unknown$/m);
  assert.match(summary, /Refine: coordinator \(Codex\)/);
  assert.doesNotMatch(summary, /er-i40c|Claude account A1/);
  const hand = w.cli('handover', '--acct', 'A2');
  assert.equal(hand.code, 0, hand.text);
  // #202 D5: the route names the Codex session, so successor numbering starts again from the batch locator.
  assert.equal(hand.out.session, 'er-i40c');
  assert.match(activeSummary(w.body()), /^Active coordinator: Claude · session er-i40c · Claude account A2 · model opus · effort xhigh$/m);
  assert.match(activeSummary(w.body()), /Refine: owner unknown/);
  // A different account can have a session with the same public name; the records show its own account.
  w.own(hand.out.session);
  const other = w.cli('takeover', '--coordinator', 'claude', '--session-label', hand.out.session);
  assert.equal(other.code, 0, other.text);
  t.after(() => { try { process.kill(other.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, other);
  assert.match(activeSummary(w.body()), /Active coordinator: Claude · session er-i40c · Claude account A1/);
});

test('takeover joins the running local loop during its metered refresh and the next tick retains the coordinator', async (t) => {
  const w = world();
  const init = w.init('40', '--coordinator', 'claude', '--session-label', 'first-lead', '--claude-account', 'A1');
  assert.equal(init.code, 0, init.text);
  // The previous layout stored display evidence alongside the loop's metered snapshot.
  const route = w.file('coordinator.json');
  writeFileSync(route, JSON.stringify({ ...json(route), identity: { agent: 'claude', label: 'first-lead', accountDir: w.accts[0].dir }, refineOwner: 'native' }));
  rmSync(w.file('coordinator-display.json'), { force: true });
  assert.equal(w.cli('pause').code, 0);
  if (process.platform === 'linux') await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
  const settings = json(w.file('settings.json'));
  w.set((v) => {
    v.providers = { [w.accts[0].dir]: 'metered' };
    v.sources[ISSUE].body = v.sources[ISSUE].body.replace('| 🆕 |', '| ⏸️ |');
  });
  // The real loop has read the old coordinator. Join it before its provider probe returns.
  stubBin(join(w.root, 'bin'), 'claude', `
if (argv[0] === 'auth' && !fs.existsSync(env.STUB_FIXTURE + '.release')) {
  fs.writeFileSync(env.STUB_FIXTURE + '.probing', '');
  const end = Date.now() + 15000;
  while (!fs.existsSync(env.STUB_FIXTURE + '.release') && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
}
${CLAUDE}`);
  const start = w.cli('start');
  assert.equal(start.code, 0, start.text);
  t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
  const probing = w.env.STUB_FIXTURE + '.probing';
  for (let i = 0; i < 200 && !existsSync(probing); i++) await sleep(50);
  assert.ok(existsSync(probing));
  const lease = json(w.file('lease.json'));
  const takeover = w.cli('takeover', '--batch', w.dir, '--coordinator', 'codex', '--session-label', 'joined-lead', '--refine-owner', 'coordinator');
  writeFileSync(w.env.STUB_FIXTURE + '.release', '');
  for (let i = 0; i < 200 && !existsSync(w.file('loop.json')); i++) await sleep(50);
  assert.ok(existsSync(w.file('loop.json')));
  assert.match(activeSummary(w.body()), /^Active coordinator: Codex · session joined-lead · profile unknown$/m);
  assert.equal(takeover.code, 0, takeover.text);
  assert.deepEqual(takeover.out.loop, { started: false, pid: start.out.pid });
  assert.deepEqual(json(w.file('settings.json')), settings);
  assert.equal(existsSync(w.file('wake-binding.json')), false);
  // A settings change wakes the same loop for a subsequent tick.
  assert.equal(w.cli('config', 'cap=3').code, 0);
  for (let i = 0; i < 300 && !readFileSync(w.file('ledger.last.md'), 'utf8').includes('cap 3 workers'); i++) await sleep(100);
  const summary = activeSummary(w.body());
  assert.match(summary, /Batch: 🟡 paused · cap 3 workers/);
  assert.match(summary, /session joined-lead · profile unknown\n\n- Refine: coordinator \(Codex\)/);
  // #202 D5: a Codex coordinator's route holds its label and no worker preference; the metered refresh keeps them.
  assert.deepEqual(json(w.file('lease.json')), { ...lease, alias: null, coordinator: 'joined-lead' });
  assert.deepEqual([w.ledger().header.coordinator, w.cli('status').out.account], ['joined-lead', null]);
  assert.equal(w.ledger().rows[0].status, 'hold');
  assert.equal(w.ledger().authorization, AUTH);
  assert.deepEqual(w.calls('claude', '--bg'), []);
  assert.equal(w.cli('stop').out.exited, true);
});

test('stage summary uses effective roles and pools and ignores inherited coordinator and private data', () => {
  const w = world({ accounts: ['A1', 'A2', 'A3'] });
  delete w.env.DEV_BATCH_ACCOUNTS;
  w.env.CODEX_THREAD_ID = '12345678-abcd-4abc-9abc-123456789abc';
  w.env.DEV_SKILLS_CONFIG = join(w.root, 'roles.json');
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts: w.accts, roles: {
    coordinator: { agent: 'claude', accounts: ['A3'] },
    impl: { agent: 'codex', profile: 'build', model: 'gpt-5', effort: 'low' },
    fixer: { agent: 'codex', profile: 'fix', effort: 'medium' },
    reviewer: { agent: 'claude', accounts: ['A2', 'A3'], model: 'sonnet', effort: 'high' },
  } }));
  const init = w.cli('init', '--src', '40', '--tasks', w.tasks([{ issue: 41, title: 'Example' }]), '--settings',
    JSON.stringify({ cap: 3, rounds: 7, usage_cap: 80, review_usage_cap: 65, model: 'opus[1m]',
      mcp: '/private/path-sentinel.json', extra: 'instruction sentinel', fixer_model: 'sk-test-synthetic-key' }));
  assert.equal(init.code, 0, init.text);
  const summary = activeSummary(w.body());
  assert.match(summary, /Active coordinator: unknown · session unknown · Claude account unknown/);
  assert.match(summary, /cap 3 workers · merge auto/);
  assert.match(summary, /Refine: native Claude.*model opus\[1m\].*effort xhigh.*pool A1, A2, A3/);
  assert.match(summary, /Implement: Codex.*model gpt-5.*effort low.*profile build/);
  assert.match(summary, /Review session: Claude.*pool A2, A3.*selection pending.*7 rounds/);
  assert.match(summary, /Reviewer: independent Claude.*model sonnet.*effort high/);
  assert.match(summary, /Fixer: Codex.*model unknown.*effort medium.*profile fix/);
  assert.match(summary, /Merge: Claude/);
  assert.match(summary, /usage cap 80%.*review usage cap 65%/);
  assert.doesNotMatch(summary, /path-sentinel|12345678|sk-test|instruction sentinel/);
  assert.equal(w.cli('config', 'reviewer=codex', 'reviewer_profile=second',
    'impl_model=/private/path-sentinel', 'fixer_effort=instruction sentinel').code, 0);
  assert.equal(w.cli('tick').code, 0);
  assert.match(activeSummary(w.body()), /Reviewer: independent Codex.*profile second/);
  assert.match(activeSummary(w.body()), /Review session: Claude.*pool A1, A2, A3/);
  assert.doesNotMatch(activeSummary(w.body()), /path-sentinel|instruction sentinel/);
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.error, 'not-authorized');
  assert.deepEqual(w.calls('claude', '--bg'), []);
});

test('a private native ID and a reassigned Claude account alias cannot identify the coordinator', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  const id = '12345678-abcd-4abc-9abc-123456789abc';
  w.own(id);
  const r = w.cli('init', '--src', '40', '--tasks', w.tasks([]), '--settings', '{}',
    '--coordinator', 'claude', '--session-label', id, '--claude-account', 'A1');
  assert.equal(r.code, 0, r.text);
  assert.match(activeSummary(w.body()), /Active coordinator: Claude · session unknown · Claude account A1/);
  assert.equal(w.cli('config', `accounts=${JSON.stringify([{ alias: 'A1', dir: w.accts[1].dir }])}`).code, 0);
  assert.equal(w.cli('tick').code, 0);
  assert.match(activeSummary(w.body()), /Active coordinator: Claude · session unknown · Claude account unknown/);
  assert.doesNotMatch(activeSummary(w.body()), /12345678/);
});

test('ask init without src', () => {
  const w = world();
  const r = w.cli('ask', 'init', 'merge=off');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.out.questions.map((q) => q.key), ['src', 'cap', 'model_effort']);
  assert.deepEqual([r.out.settings.merge, r.out.sources.merge, r.out.sources.cap, r.out.sources.accounts], ['off', 'argument', 'default', 'environment']);
  assert.equal(w.cli('ask', 'init confirm=no').code, 2); // a required source with the questions skipped
  assert.equal(w.cli('ask', 'init confirm=maybe src=40').code, 2);
});

test('init writes the region and settings', () => {
  const w = world({ body: 'Intro text.\n\n- [ ] #41 Export\n- [x] #42 Import\n\nOutro.\n' });
  const r = w.init();
  assert.equal(r.code, 0, r.text);
  assert.equal(r.out.dir, w.dir);
  const body = w.body();
  // The region replaces the task list, which is kept folded right after it; no other text changes.
  assert.ok(body.startsWith('Intro text.\n\n<!-- dev-batch:ledger v=1 -->\n'), body);
  assert.ok(body.endsWith('<!-- /dev-batch:ledger -->\n\n<details><summary>Earlier task list</summary>\n\n- [ ] #41 Export\n- [x] #42 Import\n\n</details>\n\nOutro.\n'), body);
  const l = w.ledger();
  assert.equal(l.authorization, AUTH);
  assert.deepEqual(l.rows.map((x) => [x.n, x.issue, x.title, x.deps, x.batch, x.status]), [[1, 41, 'Export', [], 1, 'queued'], [2, 42, 'Import', [41], 2, 'queued']]);
  assert.deepEqual([l.header.cap, l.header.merge], [2, 'auto']);
  assert.match(activeSummary(body), /Active coordinator: unknown · session unknown · Claude account unknown/);
  const s = json(w.file('settings.json'));
  assert.deepEqual([s.cap, s.repo, s.login, s.abbr, s.authorization, s.paused, s.extra], [2, REPO, LOGIN, 'er', AUTH, false, null]);
  assert.deepEqual([s.sources.cap, s.sources.merge, s.sources.accounts], ['argument', 'default', 'environment']);
  assert.deepEqual(s.src, { kind: 'issue', number: 40 });
  assert.equal(s.cwd, w.checkout); // I9: the checkout the loop and every claude call run in
  const { start, end } = findRegion(body);
  assert.equal(readFileSync(w.file('ledger.last.md'), 'utf8'), body.slice(start, end));

  const again = w.init();
  assert.deepEqual([again.code, again.out.error], [1, 'batch-exists']);
  assert.equal(w.body(), body);
});

test("init on an untrusted author's issue writes a comment", () => {
  const w = world({ association: 'NONE' });
  const r = w.init();
  assert.equal(r.code, 0, r.text);
  assert.equal(r.out.movedToComment, `https://github.com/${REPO}/issues/40#issuecomment-900`);
  const { sources, comments } = w.get();
  assert.equal(sources[ISSUE].body, 'Intro text.\n');
  assert.equal(comments.length, 1);
  assert.ok(comments[0].startsWith('<!-- dev-batch:ledger v=1 -->\n'));
  const dir = join(dirname(w.dir), 'c900');
  assert.equal(r.out.dir, dir);
  assert.deepEqual(json(join(dir, 'settings.json')).src, { kind: 'comment', id: 900, parent: { kind: 'issue', number: 40 } });
  assert.equal(existsSync(w.dir), false);
  assert.equal(w.cli('status', 'src=40').out.dir, dir); // the issue still names the batch
});

test('init refuses state-unwritable before any GitHub write when the state directory cannot be written (I6)', () => {
  const w = world();
  writeFileSync(join(w.root, 'not-a-dir'), '');
  w.env = { ...w.env, XDG_STATE_HOME: join(w.root, 'not-a-dir') };
  const r = w.init();
  assert.deepEqual([r.code, r.out?.error], [1, 'state-unwritable'], r.text);
  assert.equal(w.body(), 'Intro text.\n');
  assert.deepEqual([w.calls('gh').filter((c) => c.argv.includes('PATCH') || c.argv.includes('POST')), w.get().comments], [[], []]);
});

for (const authorization of [AUTH, null]) {
  test(`empty init and first add ${authorization ? 'with' : 'without'} authorization`, () => {
    const intro = '- [ ] Document #overview\n';
    const w = world({ body: intro });
    const empty = w.tasks([]);
    const init = w.cli('init', '--src', '40', '--tasks', empty, '--settings', '{"cap":"2","model":"sonnet"}',
      ...(authorization ? ['--authorization', authorization] : []));
    assert.equal(init.code, 0, init.text);
    assert.deepEqual([init.out.tasks, init.out.batches], [0, {}]);
    assert.ok(w.body().startsWith(intro + '\n<!-- dev-batch:ledger'));
    assert.match(w.body(), /^Roll call: 0 tasks · ❗ 0 events waiting$/m);
    assert.match(w.body(), /\| # \| Task \| Deps \| Batch \| Status \| PR · head \| Session \| Next \|\n\|(?:---\|){8}\n\n/);
    assert.equal(w.ledger().authorization, authorization);
    const saved = json(w.file('settings.json'));
    assert.deepEqual([saved.cap, saved.authorization], [2, authorization]);
    const status = w.cli('status').out;
    assert.deepEqual([status.coordinator, status.rollCall, status.rows, status.sessions, status.loop.complete],
      ['er-i40c', { tasks: 0 }, [], [], false]);
    assert.equal(w.calls('claude', '--bg').length, 0);

    assert.equal(w.cli('add', '--tasks', empty).out.error, 'no-tasks');
    const added = w.cli('add', '--tasks', w.tasks([{ issue: 41, title: 'First issue' }]));
    assert.equal(added.code, 0, added.text);
    const [first] = w.ledger().rows;
    const state = authorization ? 'refining' : 'owner';
    assert.deepEqual([first.n, first.issue, first.batch, first.status], [1, 41, 1, state]);
    assert.deepEqual(w.cli('status').out.rollCall, { tasks: 1, [state]: 1 });
    const models = w.calls('claude', '--bg').map(({ argv }) => argv[argv.indexOf('--model') + 1]);
    assert.deepEqual(models, authorization ? ['sonnet'] : []);
  });
}

test('init with a cycle exits 1 naming it', () => {
  const w = world();
  const tasks = [{ issue: 41, title: 'A', deps: [43] }, { issue: 42, title: 'B', deps: [] }, { issue: 43, title: 'C', deps: [41] }];
  const r = w.cli('init', '--src', '40', '--tasks', w.tasks(tasks), '--settings', '{}');
  assert.deepEqual([r.code, r.out.error, r.out.cycle], [1, 'cycle', [41, 43]]);
  assert.match(r.out.detail, /#41.*#43/);
  assert.equal(w.body(), 'Intro text.\n');
  assert.equal(existsSync(join(w.root, 'state')), false);
});

test('init refuses a pull request, another repository and a malformed source', () => {
  const w = world();
  for (const src of ['77', '61', `https://github.com/other-org/other-repo/issues/40`, '../40', `https://github.com/${REPO}/pull/40`, `https://github.com/${REPO}/issues/40#discussioncomment-1`]) {
    const r = w.cli('init', '--src', src, '--tasks', w.tasks([{ issue: 41, title: 'A', deps: [] }]), '--settings', '{}');
    assert.deepEqual([r.code, r.out?.error], [1, 'bad-source'], `${src}: ${r.text}`);
  }
  assert.equal(existsSync(join(w.root, 'state')), false);
});

test('source refusals check the repository and fragment before numeric IDs, and the comment ID before its parent', () => {
  const w = world();
  const foreign = 'https://github.com/example-org/example-lib/issues/0';
  for (const [src, detail] of [
    [foreign, `not an issue, discussion or comment of ${REPO}: ${foreign}`],
    [`https://github.com/${REPO}/issues/000#issuecomment-00`, 'not a number: 00'],
    [`https://github.com/${REPO}/issues/000#issuecomment-7`, 'not a number: 000'],
  ]) {
    const r = w.cli('status', `src=${src}`);
    assert.deepEqual([r.code, r.out], [1, { error: 'bad-source', detail }]);
  }
});

test('init uses the discussion comment as its source and keeps the parent number', () => {
  const w = world();
  w.env.DEV_BATCH_ABBR = 'rk';
  w.set((v) => { v.discussionComment = { id: 'DC_456', databaseId: 456, body: 'Comment.', authorAssociation: 'OWNER', author: { login: LOGIN } }; });
  w.own('rk-d9c');
  const r = w.init(`HTTPS://GITHUB.COM/${REPO.toUpperCase()}/discussions/009#discussioncomment-0456`, '--coordinator', 'claude', '--session-label', 'rk-d9c');
  assert.equal(r.code, 0, r.text);
  assert.equal(r.out.src, `https://github.com/${REPO}/discussions/9#discussioncomment-456`);
  assert.deepEqual(json(join(r.out.dir, 'settings.json')).src,
    { kind: 'comment', id: 456, nodeId: 'DC_456', parent: { kind: 'discussion', number: 9 } });
  assert.match(w.get().discussionComment.body, /dev-batch:ledger/);
  assert.match(w.get().discussionComment.body, /Active coordinator: Claude · session rk-d9c · Claude account A1/);
  assert.match(w.get().discussionComment.body, /locator=rk-d9c preferred-account=A1/);
});

test('the batch is found by src=, session= or as the only active one', () => {
  const w = world();
  w.init();
  for (const words of [[], ['src=40'], ['src=#40'], [`src=https://github.com/${REPO}/issues/40`], ['session=er-i40c'], ['--batch', w.dir]]) {
    assert.equal(w.cli('status', ...words).out?.dir, w.dir, words.join(' '));
  }
  const s = w.cli('status').out;
  assert.deepEqual([s.rollCall, s.pending, s.loop.alive, s.loop.paused], [{ tasks: 2, queued: 2 }, 0, false, false]);
  assert.deepEqual([w.cli('status', 'session=nope').code, w.cli('status', 'session=nope').out.error], [1, 'no-batch']);

  w.init('50');
  const several = w.cli('status');
  assert.deepEqual([several.code, several.out.error, several.out.candidates.length], [1, 'several-batches', 2]);
  assert.equal(w.cli('status', 'src=50').out.dir, join(dirname(w.dir), 'i50'));
});

test('config prints sources', () => {
  const w = world();
  w.init();
  let r = w.cli('config');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.out.settings.cap, r.out.sources.cap, r.out.sources.rounds, r.out.sources.accounts], [2, 'argument', 'default', 'environment']);
  r = w.cli('config', 'cap=6', 'extra=be brief', 'model_effort=opus high');
  assert.equal(r.code, 0, r.text);
  r = w.cli('config');
  assert.deepEqual([r.out.settings.cap, r.out.sources.cap, r.out.settings.extra, r.out.settings.effort, r.out.sources.rounds], [6, 'config', 'be brief', 'high', 'default']);
  assert.equal(w.cli('config', 'cap=0').code, 2);
  assert.equal(json(w.file('settings.json')).cap, 6);

  // §11: the owner deleted the authorization line; config re-records it and restores it in the region.
  w.set((x) => { x.sources[ISSUE].body = x.sources[ISSUE].body.replace(`${AUTH}\n`, ''); });
  const again = AUTH.replace('init src=40', 'config merge=auto');
  r = w.cli('config', '--authorization', again);
  assert.equal(r.code, 0, r.text);
  assert.equal(w.ledger().authorization, again);
  assert.equal(json(w.file('settings.json')).authorization, again);
  assert.equal(w.cli('config', '--authorization', 'merge everything').code, 2);
});

test('config from a file previews and writes only the routing differences from the saved batch', (t) => {
  const w = multi({ accounts: ['A1', 'A2'] });
  t.after(() => rmSync(w.root, { recursive: true, force: true }));
  delete w.env.DEV_BATCH_ACCOUNTS;
  const claude = { agent: 'claude', model: 'opus', effort: 'high' };
  const codex = { agent: 'codex', model: 'gpt-5', effort: 'medium', profile: 'azure' };
  w.env.DEV_SKILLS_CONFIG = join(w.root, 'initial.json');
  saveJson(w.env.DEV_SKILLS_CONFIG, { accounts: w.accts, 'dev-batch': { abbr: 'er', merge: 'off' },
    roles: { coordinator: claude, impl: codex, fixer: codex, reviewer: claude } });
  saveJson(join(w.root, 'next route.json'), { accounts: [w.accts[1]], model_auto_compact_token_limit: 200000,
    'dev-batch': { abbr: 'next', merge: 'auto', impl: 'claude' },
    roles: { coordinator: claude, impl: claude, fixer: claude, reviewer: codex } });
  const init = w.initWith([T41, EL7]);
  assert.equal(init.code, 0, init.text);
  const edit = w.cli('config', 'rounds=7', 'extra=Use the saved rules.');
  assert.equal(edit.code, 0, edit.text);
  const before = edit.out;
  assert.deepEqual(before.repos, { [LIB]: { cwd: w.lib, abbr: 'el' } });
  const snapshot = stateFiles(w.dir);
  Object.assign(w.env, { DEV_BATCH_IMPL: 'codex', DEV_BATCH_REVIEWER_PROFILE: 'env-profile', DEV_BATCH_ROUNDS: '9',
    DEV_BATCH_ACCOUNTS: JSON.stringify(w.accts) });
  const same = w.cli('ask', '--batch', w.dir, 'config from=~/initial.json');
  assert.equal(same.code, 0, same.text);
  assert.deepEqual(same.out.changes, []);
  assert.deepEqual(stateFiles(w.dir), snapshot);

  const preview = w.cli('ask', 'config', '--batch', w.dir, 'from=next route.json');
  assert.equal(preview.code, 0, preview.text);
  const updates = {
    impl: ['claude', 'file'], fixer: ['claude', 'shared'], reviewer: ['codex', 'shared'],
    impl_model: ['opus', 'shared'], impl_effort: ['high', 'shared'], impl_profile: [null, 'default'],
    fixer_model: ['opus', 'shared'], fixer_effort: ['high', 'shared'], fixer_profile: [null, 'default'],
    reviewer_model: ['gpt-5', 'shared'], reviewer_effort: ['medium', 'shared'], reviewer_profile: ['azure', 'shared'],
    accounts: [[w.accts[1]], 'shared'], model_auto_compact_token_limit: [200000, 'shared'], merge: ['auto', 'file'],
  };
  const byKey = (a, b) => a.key.localeCompare(b.key);
  assert.deepEqual(preview.out.changes.sort(byKey), Object.entries(updates)
    .map(([key, [value, source]]) => ({ key, saved: before.settings[key], value, source })).sort(byKey));
  assert.deepEqual(preview.out.questions, []);
  assert.deepEqual(stateFiles(w.dir), snapshot);

  const apply = w.cli('config', '--batch', w.dir, 'from=next route.json');
  assert.equal(apply.code, 0, apply.text);
  assert.deepEqual(apply.out.changed.sort(), Object.keys(updates).sort());
  const shown = w.cli('config', '--batch', w.dir);
  assert.equal(shown.code, 0, shown.text);
  for (const [key, saved] of Object.entries(before.settings)) {
    assert.deepEqual([shown.out.settings[key], shown.out.sources[key]], updates[key] ?? [saved, before.sources[key]], key);
  }
  assert.deepEqual(shown.out.repos, before.repos);
  const written = stateFiles(w.dir);
  assert.deepEqual(w.cli('config', '--batch', w.dir, 'from=next route.json').out.changed, []);
  assert.deepEqual(stateFiles(w.dir), written);
});

test('config from a file applies explicit keys first and validates the resulting Claude account lists', (t) => {
  const w = world({ accounts: ['A1', 'A2'] });
  t.after(() => rmSync(w.root, { recursive: true, force: true }));
  assert.equal(w.init().code, 0);
  assert.equal(w.cli('config', 'cap=4', 'fixer_accounts=A2').code, 0);
  const path = join(w.root, 'routes.json');
  const file = { accounts: w.accts, 'dev-batch': { cap: 5 }, roles: { reviewer: { agent: 'claude', accounts: ['A2'] } } };
  saveJson(path, file);
  const before = stateFiles(w.dir);
  const args = ['from=routes.json', 'cap=2'];
  const preview = w.cli('ask', 'config', '--batch', w.dir, ...args);
  assert.equal(preview.code, 0, preview.text);
  assert.deepEqual(preview.out.changes.find((c) => c.key === 'cap'), { key: 'cap', saved: 4, value: 2, source: 'config' });
  assert.deepEqual(preview.out.changes.find((c) => c.key === 'reviewer_accounts'),
    { key: 'reviewer_accounts', saved: null, value: ['A2'], source: 'shared' });
  assert.deepEqual(stateFiles(w.dir), before);
  const applied = w.cli('config', ...args);
  assert.equal(applied.code, 0, applied.text);
  const { settings, sources } = w.cli('config').out;
  assert.deepEqual([settings.cap, sources.cap, settings.reviewer, settings.reviewer_accounts, sources.reviewer_accounts,
    settings.fixer_accounts, sources.fixer_accounts], [2, 'config', 'claude', ['A2'], 'shared', ['A2'], 'config']);

  file.roles.reviewer.accounts = ['A1'];
  saveJson(path, file);
  const unchanged = stateFiles(w.dir);
  for (const command of [['ask', 'config'], ['config']]) {
    const denied = w.cli(...command, 'from=routes.json');
    assert.equal(denied.code, 2, denied.text);
    assert.match(denied.out.detail, /review: no batch account satisfies reviewer_accounts and fixer_accounts/);
    assert.deepEqual(stateFiles(w.dir), unchanged);
  }
});

test('config from a file pins an explicit review cap even when its value stays the same', (t) => {
  const w = world();
  t.after(() => rmSync(w.root, { recursive: true, force: true }));
  assert.equal(w.init().code, 0);
  saveJson(join(w.root, 'routes.json'), { 'dev-batch': { review_usage_cap: 60 } });
  const args = ['from=routes.json', 'review_usage_cap=80'];
  const saved = json(w.file('settings.json'));
  assert.deepEqual([saved.review_usage_cap, saved.sources.review_usage_cap], [80, 'default']);
  const before = stateFiles(w.dir);
  const events = lines(w.file('events.jsonl'));
  const preview = w.cli('ask', 'config', '--batch', w.dir, ...args);
  assert.equal(preview.code, 0, preview.text);
  assert.deepEqual(preview.out.changes, [{ key: 'review_usage_cap', saved: 80, value: 80, source: 'config' }]);
  assert.deepEqual(stateFiles(w.dir), before);

  const applied = w.cli('config', ...args);
  assert.equal(applied.code, 0, applied.text);
  assert.deepEqual(applied.out.changed, ['review_usage_cap']);
  assert.deepEqual(json(w.file('settings.json')), { ...saved, sources: { ...saved.sources, review_usage_cap: 'config' } });
  const after = lines(w.file('events.jsonl'));
  assert.deepEqual(after.slice(0, -1), events);
  assert.deepEqual([after.at(-1).type, after.at(-1).detail], ['setting-change', 'config: review_usage_cap']);
  const otherFiles = (files) => files.filter(([name]) => name !== 'settings.json' && name !== 'events.jsonl');
  assert.deepEqual(otherFiles(stateFiles(w.dir)), otherFiles(before));

  const later = w.cli('config', 'usage_cap=70');
  assert.equal(later.code, 0, later.text);
  assert.deepEqual([later.out.settings.review_usage_cap, later.out.sources.review_usage_cap], [80, 'config']);
});

test('config from a file preserves every state file after a read error or a refused merge', (t) => {
  const w = world();
  t.after(() => rmSync(w.root, { recursive: true, force: true }));
  const line = AUTH.replace(', and squash merge each approval-eligible PR.', '.');
  const init = w.cli('init', '--src', '40', '--tasks', w.tasks([T41]), '--settings', '{"merge":"off"}', '--authorization', line);
  assert.equal(init.code, 0, init.text);
  const before = stateFiles(w.dir);
  const file = join(w.root, 'routes.json');
  for (const content of [undefined, '{']) {
    if (content !== undefined) writeFileSync(file, content);
    for (const command of [['ask', 'config', '--batch', w.dir], ['config']]) {
      const missing = w.cli(...command, 'from=routes.json');
      assert.deepEqual([missing.code, missing.out.error], [2, 'usage'], missing.text);
      assert.ok(missing.out.detail.includes(file), missing.text);
      assert.deepEqual(stateFiles(w.dir), before);
    }
  }
  saveJson(file, { 'dev-batch': { merge: 'auto', cap: 1 } });
  const denied = w.cli('config', '--batch', w.dir, 'from=routes.json');
  assert.deepEqual([denied.code, denied.out.error], [1, 'merge-not-authorized'], denied.text);
  assert.deepEqual(stateFiles(w.dir), before);
});

function accountOrderWorld() {
  const w = world({ accounts: ['A1', 'A2'] });
  w.env.DEV_BATCH_ACCOUNTS = JSON.stringify([w.accts[1], w.accts[0]]);
  w.env.DEV_BATCH_USAGE_CAP = '95';
  reviewSnapshot(w.accts[0].dir, 10, 10);
  reviewSnapshot(w.accts[1].dir, 40, 40);
  return w;
}

test('account order defaults on a saved batch and config takes effect on the next tick', () => {
  const w = accountOrderWorld();
  const init = w.init();
  assert.equal(init.code, 0, init.text);
  const path = w.file('settings.json');
  const saved = json(path);
  delete saved.account_order;
  delete saved.sources.account_order;
  saveJson(path, saved);
  const config = w.cli('config').out;
  assert.deepEqual([config.settings.account_order, config.sources.account_order, w.cli('status').out.account_order], ['usage', 'default', 'usage']);
  const state = () => readdirSync(w.dir, { recursive: true }).sort()
    .map(name => [name, statSync(w.file(name)).isFile() ? readFileSync(w.file(name)) : null]);
  const before = state();
  const refused = w.cli('config', 'account_order=first');
  assert.equal(refused.code, 2, refused.text);
  assert.deepEqual(state(), before);

  // A new stage for the same issue lets the next tick choose again.
  assert.equal(w.cli('tick').code, 0);
  assert.deepEqual(w.calls('claude', '--bg').map(c => c.env.CLAUDE_CONFIG_DIR), [w.accts[0].dir]);
  const [refiner] = json(w.file('sessions.json'));
  w.set(v => {
    v.nodes = { [REPO + '#41']: refinedNode(REPO, 41) };
    v.agents[w.accts[0].dir] = [{ id: refiner.id, name: refiner.name, cwd: w.checkout, state: 'done' }];
  });
  const changed = w.cli('config', 'account_order=pool');
  assert.equal(changed.code, 0, changed.text);
  assert.deepEqual([changed.out.settings.account_order, changed.out.sources.account_order, w.cli('status').out.account_order], ['pool', 'config', 'pool']);
  assert.equal(w.cli('tick').code, 0);
  assert.deepEqual(w.calls('claude', '--bg').map(c => c.env.CLAUDE_CONFIG_DIR), [w.accts[0].dir, w.accts[1].dir]);
  assert.equal(w.ledger().header.accountOrder, 'pool');
});

test('account order from init settings controls explicit launches', () => {
  for (const [order, source, expected] of [['pool', 'file', 'A2'], ['pool', 'environment', 'A2'], ['usage', 'file', 'A1']]) {
    const w = accountOrderWorld();
    w.env.DEV_SKILLS_CONFIG = join(w.root, 'dev-skills.json');
    saveJson(w.env.DEV_SKILLS_CONFIG, { 'dev-batch': { account_order: source === 'environment' ? 'usage' : order } });
    if (source === 'environment') w.env.DEV_BATCH_ACCOUNT_ORDER = order;
    const init = w.init();
    assert.equal(init.code, 0, init.text);
    const saved = json(w.file('settings.json'));
    assert.deepEqual([saved.account_order, saved.sources.account_order], [order, source]);
    assert.equal(w.ledger().header.accountOrder, order === 'pool' ? 'pool' : undefined);
    assert.equal(w.cli('pause').code, 0);
    const launch = w.cli('launch', '--task', '41', '--stage', 'refine');
    assert.equal(launch.code, 0, launch.text);
    assert.equal(launch.out.account, expected);
    assert.deepEqual(w.calls('claude', '--bg').map(c => c.env.CLAUDE_CONFIG_DIR), [w.accts.find(a => a.alias === expected).dir]);
  }
});

test('config checks a Codex profile against the batch\'s stored roles, not the environment\'s defaults (#103 AC2)', () => {
  const w = world();
  w.init();
  assert.equal(w.cli('config', 'writer_profile=azure-x').code, 2); // the batch's writer is claude
  assert.equal(json(w.file('settings.json')).fixer_profile ?? null, null);
  let r = w.cli('config', 'writer=codex', 'writer_profile=azure-x');
  assert.equal(r.code, 0, r.text);
  r = w.cli('config', 'writer_effort=high'); // writer=codex is stored; the environment's default (claude) must not refuse this
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.out.settings.fixer, r.out.settings.fixer_profile, r.out.sources.fixer_profile], ['codex', 'azure-x', 'config']);
  assert.equal(w.cli('config', 'writer=claude').code, 2);
  assert.equal(json(w.file('settings.json')).fixer, 'codex');
  r = w.cli('config', 'writer=claude', 'writer_profile=none');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.out.settings.fixer, r.out.settings.fixer_profile], ['claude', null]);
});

test('init refuses an invalid profile; ask config checks a profile against the batch config targets, passes on a lookup failure, and keep names a profile (#103 AC1, AC2, F001, F002, F004, F006, F007, F009, F010)', () => {
  const w = world();
  let r;
  // F009, F010: init refuses a profile that is not a JSON string, an invalid name and a profile for a Claude role, with usage and before it writes anything.
  for (const [role, value] of [['writer', null], ['writer', true], ['writer', 17], ['reviewer', null], ['writer', 'a.b'], ['reviewer', '_x.v1']]) {
    r = w.cli('init', '--src', '40', '--tasks', w.tasks([{ issue: 41, title: 'Export', deps: [] }]), '--settings', JSON.stringify({ [role]: 'codex', [`${role}_profile`]: value }), '--authorization', AUTH);
    assert.deepEqual([r.code, r.out?.error, r.text.includes(`${role}_profile`)], [2, 'usage', true], `${role} ${JSON.stringify(value)}`);
  }
  for (const settings of [{ writer_profile: 'x' }, { reviewer: 'claude', reviewer_profile: 'x' }]) {
    r = w.cli('init', '--src', '40', '--tasks', w.tasks([{ issue: 41, title: 'Export', deps: [] }]), '--settings', JSON.stringify(settings), '--authorization', AUTH);
    assert.deepEqual([r.code, r.out?.error, /_profile needs (fixer|reviewer)=codex/.test(r.text)], [2, 'usage', true], JSON.stringify(settings));
  }
  r = w.cli('ask', 'config writer_profile=azure-x'); // no batch: nothing was written, and ask exits as config would, not on the environment's defaults
  assert.deepEqual([r.code, r.out?.error], [1, 'no-batch'], r.text);
  w.env.DEV_BATCH_WRITER_PROFILE = 'env-p';
  r = w.cli('init', '--src', '40', '--tasks', w.tasks([{ issue: 41, title: 'Export', deps: [] }]), '--settings', '{"writer":"codex","writer_profile":"keep"}', '--authorization', AUTH);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([json(w.file('settings.json')).fixer_profile, json(w.file('settings.json')).sources.fixer_profile], ['keep', 'argument']); // F004: not the environment's
  delete w.env.DEV_BATCH_WRITER_PROFILE;
  w.env.DEV_BATCH_WRITER = 'claude';
  // The documented flow: ask, then config, against the stored writer=codex.
  r = w.cli('ask', 'config writer_profile=azure-x');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.out.args, r.out.settings.fixer, r.out.sources.fixer, r.out.sources.fixer_profile], [{ fixer_profile: 'azure-x' }, 'codex', 'stored', 'argument']); // F006
  assert.equal(w.cli('config', 'writer_profile=azure-x').code, 0);
  const saved = readFileSync(w.file('settings.json'), 'utf8');
  for (const sub of [['ask', 'config writer=claude'], ['config', 'writer=claude']]) {
    r = w.cli(...sub); // the stored writer_profile refuses it at ask and at config
    assert.deepEqual([r.code, /fixer_profile needs fixer=codex/.test(r.text)], [2, true], sub.join(' '));
  }
  assert.equal(readFileSync(w.file('settings.json'), 'utf8'), saved);
  for (const name of ['keep', '_x', '-x']) {
    assert.equal(w.cli('ask', `config writer_profile=${name}`).code, 0, name);
    r = w.cli('config', `writer_profile=${name}`);
    assert.deepEqual([r.code, json(w.file('settings.json')).fixer_profile], [0, name], r.text);
  }
  r = w.cli('config', 'cap=keep'); // keep still keeps every other setting
  assert.deepEqual([r.code, json(w.file('settings.json')).cap], [0, JSON.parse(saved).cap], r.text);

  // A second active batch with the stored roles claude: ask follows config's --batch, and refuses as config does for both roles.
  r = w.cli('init', '--src', '50', '--tasks', w.tasks([{ issue: 51, title: 'Other', deps: [] }]), '--settings', '{"reviewer":"claude"}', '--authorization', AUTH);
  assert.equal(r.code, 0, r.text);
  const other = r.out.dir;
  assert.equal(w.cli('ask', 'config cap=3').out?.error, 'several-batches');
  for (const key of ['reviewer_profile', 'fixer_profile']) {
    for (const cmd of [['ask', '--batch', other, `config ${key}=example-p`], ['config', '--batch', other, `${key}=example-p`]]) {
      r = w.cli(...cmd);
      assert.deepEqual([r.code, new RegExp(`${key} needs`).test(r.text)], [2, true], cmd.join(' '));
    }
  }
  assert.equal(w.cli('ask', '--batch', w.dir, 'config writer_profile=example-p').code, 0); // the first batch's writer is codex
  w.env.PATH = withPath(dirname(stubBin(tempDir(), 'gh', 'process.exit(1);')), w.env.PATH); // gh unavailable, as in a sandbox that denies it
  assert.equal(w.cli('ask', 'config src=40 writer_profile=example-p').out?.error, 'github-unavailable');
  assert.equal(w.cli('ask', '--batch', w.dir, 'config writer_profile=example-p').code, 0); // --batch needs no gh
  for (const argv of [['--batch'], ['--batch', 'config cap=3'], ['--batch', '', 'config cap=3'], ['--batch', w.dir], ['--batch', w.dir, 'takeover src=50']]) {
    r = w.cli('ask', ...argv); // F007: --batch takes a directory, and only before a config invocation
    assert.deepEqual([r.code, r.out?.error], [2, 'usage'], argv.join(' '));
  }

  const v = world();
  v.init(); // writer claude, no profiles stored
  Object.assign(v.env, { DEV_BATCH_WRITER_PROFILE: 'env-p', DEV_BATCH_REVIEWER_PROFILE: 'env-p' });
  assert.equal(v.cli('ask', 'config cap=3').code, 0);
  assert.equal(v.cli('config', 'cap=3').code, 0);
  r = v.cli('config', 'reviewer=claude');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.out.settings.reviewer, r.out.settings.reviewer_profile, r.out.settings.fixer_profile], ['claude', null, null]);
  const p = v.file('settings.json'); // a settings.json written before 0.7.2 has no profile keys
  const s = savedSettings(json(p)); delete s.reviewer_profile; delete s.fixer_profile; writeFileSync(p, JSON.stringify(s));
  assert.equal(v.cli('ask', 'config writer_effort=high').code, 0);
  r = v.cli('config', 'writer_effort=high');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.out.settings.fixer_effort, r.out.settings.fixer_profile], ['high', null]);
});

test('config, pause and resume record a setting-change event; showing the settings records none (I10)', () => {
  const w = world();
  w.init();
  const changes = () => lines(w.file('events.jsonl')).filter((e) => e.type === 'setting-change').map((e) => e.detail);
  w.cli('config');
  assert.deepEqual(changes(), []);
  assert.equal(w.cli('config', 'cap=3', 'extra=be brief').code, 0);
  assert.equal(w.cli('pause').code, 0);
  assert.equal(w.cli('resume').code, 0);
  assert.deepEqual(changes(), ['config: cap, extra', 'paused', 'resumed']);
});

test('wait through the CLI wakes on a judgment a tick queues, and records the wake (I10, M14)', async () => {
  const w = world();
  w.init();
  const waiting = spawn(process.execPath, [BATCH, 'wait', '--timeout', '60'], { cwd: w.root, env: w.env });
  let out = '';
  waiting.stdout.on('data', (d) => { out += d; });
  const exited = new Promise((done) => waiting.on('exit', done));
  await sleep(300);
  w.set((v) => { v.sources[ISSUE].body = 'The region is gone.\n'; }); // the next tick raises ledger-region
  assert.equal(w.cli('tick').code, 0);
  assert.equal(await exited, 0);
  assert.deepEqual(JSON.parse(out).events.map((e) => e.type), ['ledger-region']);
  const wakes = lines(w.file('events.jsonl')).filter((e) => e.type === 'wake');
  assert.deepEqual(wakes.map((e) => e.detail), ['ledger-region']);
  assert.deepEqual([w.cli('wait', '--timeout', '0').code, lines(w.file('events.jsonl')).filter((e) => e.type === 'wake').length], [3, 1]);
});

test('merge=auto needs the merge clause in the authorization line: init, config and launch refuse it (I1)', () => {
  const w = world();
  const line = AUTH.replace(', and squash merge each approval-eligible PR.', '.');
  const init = (settings) => w.cli('init', '--src', '40', '--tasks', w.tasks([{ issue: 41, title: 'Export', deps: [] }]), '--settings', settings, '--authorization', line);
  const refused = init('{}');
  assert.deepEqual([refused.code, refused.out.error], [1, 'merge-not-authorized'], refused.text);
  assert.equal(w.body(), 'Intro text.\n');
  assert.equal(existsSync(join(w.root, 'state')), false);

  assert.equal(init('{"merge":"off"}').code, 0);
  assert.equal(w.cli('config', 'merge=auto').out.error, 'merge-not-authorized');
  assert.equal(json(w.file('settings.json')).merge, 'off');
  assert.equal(w.cli('config', 'merge=auto', '--authorization', AUTH).code, 0); // granted with the clause in one call
  assert.equal(w.cli('config', '--authorization', line).out.error, 'merge-not-authorized');
  assert.deepEqual([json(w.file('settings.json')).authorization, w.ledger().authorization], [AUTH, AUTH]);

  // A batch whose recorded line lacks the clause (edited by hand) never launches a merge.
  w.set((x) => { x.sources[ISSUE].body = x.sources[ISSUE].body.replace(AUTH, line); });
  writeFileSync(w.file('settings.json'), JSON.stringify({ ...json(w.file('settings.json')), authorization: line }));
  const launch = w.cli('launch', '--task', '41', '--stage', 'merge');
  assert.deepEqual([launch.code, launch.out.error], [1, 'merge-not-authorized'], launch.text);
  assert.deepEqual(w.calls('claude', '--bg'), []);
});

test('a command that starts the loop or a session refuses checkout-missing once the checkout is gone (I9)', () => {
  const w = world();
  w.init();
  rmSync(w.checkout, { recursive: true });
  for (const args of [['start'], ['tick'], ['takeover', '--coordinator', 'codex'], ['launch', '--task', '41', '--stage', 'refine'], ['add', '--tasks', w.tasks([{ issue: 43, title: 'X', deps: [] }])]]) {
    const r = w.cli(...args);
    assert.deepEqual([r.code, r.out?.error], [1, 'checkout-missing'], `${args[0]}: ${r.text}`);
  }
  assert.equal(existsSync(w.file('loop.log')), false);
  assert.deepEqual([w.cli('status').code, w.cli('pause').code], [0, 0]); // reading and pausing still work
});

test('start refuses while the lease is held', () => {
  const w = world();
  w.init();
  writeFileSync(w.file('lease.json'), JSON.stringify({ pid: process.pid, host: hostname(), nonce: 'n1' }));
  const r = w.cli('start');
  assert.deepEqual([r.code, r.out.error], [1, 'lease-held']);
  assert.equal(json(w.file('lease.json')).nonce, 'n1');
  assert.equal(existsSync(w.file('loop.log')), false);
});

test('a command never signals another command that holds the lease', () => {
  const w = world();
  w.init();
  // This test process stands in for a running `add`: a SIGTERM to it would end the test run.
  writeFileSync(w.file('lease.json'), JSON.stringify({ pid: process.pid, host: hostname(), holder: 'cli', nonce: 'n1' }));
  for (const args of [['add', '--tasks', w.tasks([{ issue: 43, title: 'X', deps: [] }])], ['stop'], ['rm', '--task', '41']]) {
    const r = w.cli(...args);
    assert.deepEqual([r.code, r.out.error], [1, 'lease-held'], args[0]);
  }
  assert.equal(json(w.file('lease.json')).nonce, 'n1');

  // A loop's lease whose pid now belongs to another process (recycled after a restart) is never signalled either;
  // stop drops it.
  writeFileSync(w.file('lease.json'), JSON.stringify({ pid: process.pid, host: hostname(), nonce: 'n2' }));
  assert.deepEqual([w.cli('rm', '--task', '41').code, w.cli('rm', '--task', '41').out.error], [1, 'lease-held']);
  const r = w.cli('stop');
  assert.deepEqual([r.code, r.out.stopped], [0, false], r.text);
  assert.equal(existsSync(w.file('lease.json')), false);
});

for (const setup of ['empty', 'explicitly paused']) {
  test(`an ${setup} batch starts the detached loop, stays idle and releases its lease on stop`, async (t) => {
    const w = world();
    if (setup === 'empty') {
      const init = w.cli('init', '--src', '40', '--tasks', w.tasks([]), '--settings', '{}', '--authorization', AUTH);
      assert.equal(init.code, 0, init.text);
    } else {
      w.init();
      w.cli('pause');
    }
    const r = w.cli('start');
    assert.equal(r.code, 0, r.text);
    t.after(() => { try { process.kill(r.out.pid); } catch { /* already gone */ } });
    for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100); // its first tick is done
    assert.ok(existsSync(w.file('loop.json')));
    assert.equal(json(w.file('lease.json')).pid, r.out.pid);
    const s = w.cli('stop');
    assert.deepEqual([s.code, s.out.stopped, s.out.exited], [0, true, true], s.text);
    assert.equal(existsSync(w.file('lease.json')), false);
    assert.match(readFileSync(w.file('loop.log'), 'utf8'), /"stopped":"SIGTERM"/);
    const again = w.cli('tick');
    assert.equal(again.code, 0, again.text);
    assert.deepEqual(w.calls('claude', '--bg'), []);
    const status = w.cli('status').out;
    assert.deepEqual([status.pending, status.loop.complete, existsSync(w.file('summary.json'))], [0, false, false]);
    assert.ok(!lines(w.file('events.jsonl')).some((e) => e.type === 'batch-complete'));
  });
}

// The coordinator registers while it is active. No turn or worker launch belongs to registration.
async function registerCoordinator(w, threadId, { loseReceipt = false } = {}) {
  const socket = join(w.root, 'server.sock');
  const body = w.body();
  const settings = json(w.file('settings.json'));
  const methods = [];
  const queued = [];
  const thread = { id: threadId, cwd: w.checkout, status: { type: 'active' } };
  const server = (binding, act) => act((method, params) => {
    methods.push(method);
    assert.equal(params.threadId, threadId);
    if (method === 'thread/read') return { thread };
    if (method === 'thread/queue/list') return { data: [] };
    assert.equal(method, 'thread/queue/add');
    queued.push(params);
    if (loseReceipt) throw new Error('connection closed after queueing');
    return { queuedSubmission: { id: 'queued-wake', clientUserMessageId: params.clientUserMessageId } };
  }, { socket, socketId: '1:2' });
  assert.deepEqual(await configureWake(w.dir, { socket }, { threadId, server }), { registered: true });
  assert.deepEqual(json(w.file('wake-binding.json')), { threadId, cwd: w.checkout, socket, socketId: '1:2', host: hostname() });
  assert.deepEqual(methods, ['thread/read', 'thread/queue/list']);
  assert.equal(w.body(), body);
  assert.deepEqual(json(w.file('settings.json')), settings);
  thread.status.type = 'idle';
  return { queued, scanAt: (now) => scan(join(w.env.XDG_STATE_HOME, 'dev-batch'), { clock: () => now, server }) };
}

for (const [successor, status] of [['claude', 'submitted'], ['codex', 'uncertain']]) {
  test(`same-host takeover by ${successor} retires the queued wake and preserves its ${status} attempt`, { skip: process.platform !== 'linux' }, async (t) => {
    const w = world();
    const init = w.init('40', '--coordinator', 'codex', '--session-label', 'first-lead');
    assert.equal(init.code, 0, init.text);
    assert.equal(w.cli('pause').code, 0);
    const start = w.cli('start');
    assert.equal(start.code, 0, start.text);
    t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
    for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100);
    assert.ok(existsSync(w.file('loop.json')));

    const oldThread = '00000000-0000-4000-8000-000000000001';
    const prior = await registerCoordinator(w, oldThread, { loseReceipt: status === 'uncertain' });
    queueJudgment(w.dir, { type: 'stall', task: 41 }, 1000, 'prior-judgment.json');
    const pending = json(w.file('pending/prior-judgment.json'));
    assert.equal((await prior.scanAt(1000)).batches[0].status, status);
    const attempt = json(w.file('wake-attempt.json'));
    if (status === 'submitted') assert.equal(attempt.receipt, 'queued-wake');
    assert.deepEqual(prior.queued.map((q) => q.clientUserMessageId), [attempt.messageId]);

    const take = w.cli('takeover', '--batch', w.dir, '--coordinator', successor, '--session-label', 'next-lead');
    assert.equal(take.code, 0, take.text);
    assert.deepEqual(take.out.loop, { started: false, pid: start.out.pid });
    const wait = ['wait', '--batch', w.dir, '--timeout', '0'];
    w.env.CODEX_THREAD_ID = prior.queued[0].threadId;
    const stale = w.cli(...wait, '--wake');
    assert.deepEqual([stale.code, stale.out?.error], [1, 'stale-wake']);
    assert.deepEqual(await prior.scanAt(301000), { batches: [] });
    assert.equal(prior.queued.length, 1);
    delete w.env.CODEX_THREAD_ID;
    if (successor === 'codex') {
      w.env.CODEX_THREAD_ID = '00000000-0000-4000-8000-000000000002';
      const replacement = await registerCoordinator(w, w.env.CODEX_THREAD_ID);
      assert.equal((await replacement.scanAt(301000)).batches[0].status, 'uncertain');
      assert.equal(replacement.queued.length, 0);
      wait.push('--wake');
    }
    assert.deepEqual(json(w.file('wake-attempt.json')), attempt);
    assert.deepEqual(w.cli(...wait).out.events, [pending]);
    assert.equal(w.cli('stop').out.exited, true);
  });
}

test("takeover refuses unverified local holders, needs --force for another host's lease, then reconciles and starts", async (t) => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.init();
  assert.deepEqual(w.cli('wake').out, { batches: [] });
  if (process.platform === 'linux') await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
  w.cli('pause');
  const before = json(w.file('coordinator-display.json'));
  const binding = process.platform === 'linux' && json(w.file('wake-binding.json'));
  writeFileSync(w.file('loop-generation.json'), JSON.stringify('n1')); // the recorded PID now belongs to this test process
  for (const [host, holder] of [[hostname()], [hostname(), 'cli'], [hostname(), 'unknown'], ['other-host']]) {
    const lease = { pid: process.pid, host, nonce: 'n1', ...(holder && { holder }) };
    writeFileSync(w.file('lease.json'), JSON.stringify(lease));
    const r = w.cli('takeover', '--coordinator', 'codex', '--session-label', 'refused-lead', '--refine-owner', 'coordinator');
    assert.deepEqual([r.code, r.out.error], [1, host === hostname() ? 'lease-held' : 'lease-foreign']);
    if (host === hostname()) assert.match(r.out.detail, holder === 'cli' ? /another command/ : /ask the owner to identify it/);
    assert.deepEqual(json(w.file('coordinator-display.json')), before);
    if (binding) assert.deepEqual(json(w.file('wake-binding.json')), binding);
    assert.deepEqual(json(w.file('lease.json')), lease);
  }

  w.set((v) => { v.loggedOut = [w.accts[1].dir]; });
  const r = w.cli('takeover', '--force');
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already gone */ } });
  assert.deepEqual(w.cli('wake').out, { batches: [] });
  assert.deepEqual([r.out.adopted, r.out.unknown, r.out.loop.started], [[], [], true]);
  // I10: every configured account is checked; the loop skips one that is not logged in.
  assert.deepEqual(r.out.warnings, ['account A2 is not logged in: no session launches in it until it is (config shows its directory)']); // #202 F009
  const holder = () => (existsSync(w.file('lease.json')) ? json(w.file('lease.json')).pid : null);
  for (let i = 0; i < 100 && holder() !== r.out.loop.pid; i++) await sleep(100);
  assert.equal(holder(), r.out.loop.pid);
  assert.equal(w.cli('stop').out.exited, true);
  if (process.platform === 'linux') await registerCoordinator(w, '00000000-0000-4000-8000-000000000002');
});

// Another machine: the region on GitHub exists, the local state directory does not.
function elsewhere(opts) {
  const w = world(opts);
  assert.equal(w.init().code, 0);
  rmSync(join(w.root, 'state'), { recursive: true, force: true });
  w.set((v) => { v.factsDown = true; }); // the started loop's ticks stop before any write, so the rebuilt files stay as written
  return w;
}
async function stopLoopOf(w, dir, r) {
  const holder = () => (existsSync(join(dir, 'lease.json')) ? json(join(dir, 'lease.json')).pid : null);
  for (let i = 0; i < 100 && holder() !== r.out.loop.pid; i++) await sleep(100);
  assert.equal(holder(), r.out.loop.pid);
  assert.equal(w.cli('stop', '--batch', dir).out.exited, true);
}

test('takeover src= without --force refuses lease-foreign before it rebuilds anything (I2)', () => {
  const w = elsewhere();
  const reads = () => w.calls('gh').filter((c) => c.argv[0] === 'api' && c.argv[1] === ISSUE).length;
  const before = reads();
  const r = w.cli('takeover', 'src=40');
  assert.deepEqual([r.code, r.out.error], [1, 'lease-foreign'], r.text);
  assert.equal(existsSync(join(w.root, 'state')), false);
  assert.equal(reads(), before); // the source was not even read
});

test('rebuild replaces a published identity and stage summary using only local evidence', async (t) => {
  const w = elsewhere({ accounts: ['A1', 'A2'] });
  w.set((v) => {
    v.factsDown = false;
    v.sources[ISSUE].body = v.sources[ISSUE].body
      .replace(/^Active coordinator:.*$/m, 'Active coordinator: Claude · session prior-session · Claude account A2')
      .replace(/^- Implement:.*$/m, '- Implement: Codex · profile prior-profile');
  });
  const r = w.cli('takeover', 'src=40', '--force');
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, r);
  const summary = activeSummary(w.body());
  assert.match(summary, /Active coordinator: unknown · session unknown · Claude account unknown/);
  assert.match(summary, /Refine: owner unknown/);
  assert.match(summary, /Implement: Claude/);
  assert.doesNotMatch(summary, /prior-session|prior-profile/);
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.error, 'not-authorized');
  assert.deepEqual(w.calls('claude', '--bg'), []);
  reviewSnapshot(w.accts[0].dir, 40, 40);
  reviewSnapshot(w.accts[1].dir, 5, 5);
  assert.equal(w.cli('config', '--authorization', AUTH).code, 0);
  const launch = () => w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.equal(launch().out.error, 'refine-owner-unknown');
  w.cli('pause');
  const native = w.cli('takeover', '--coordinator', 'claude', '--refine-owner', 'native'); // #202 D4: A1 is its pool account
  assert.equal(native.code, 0, native.text);
  await stopLoopOf(w, w.dir, native);
  assert.equal(launch().out.account, 'A1');
});

test('takeover src= on a machine without the state directory rebuilds it from the region and starts the loop', async (t) => {
  const w = elsewhere({ body: 'Intro text.\r\n' });
  const before = region(w.body());
  const r = w.cli('takeover', `src=https://github.com/${REPO}/issues/40`, 'merge=off', '--force');
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already gone */ } });
  assert.deepEqual([r.out.rebuilt, r.out.authorization, r.out.extra, r.out.loop.started], [w.dir, 'needs-owner', 'unrecovered', true]);
  const s = json(w.file('settings.json'));
  assert.deepEqual([s.cap, s.sources.cap, s.merge, s.sources.merge, s.sources.accounts], [2, 'ledger', 'off', 'argument', 'environment']);
  assert.deepEqual([s.repo, s.login, s.abbr, s.authorization, s.extra, s.paused, s.cwd], [REPO, LOGIN, 'er', null, null, false, w.checkout]);
  assert.deepEqual(s.src, { kind: 'issue', number: 40 });
  assert.deepEqual(json(w.file('sessions.json')), []);
  assert.ok(before.includes('\r\n'));
  const last = readFileSync(w.file('ledger.last.md'), 'utf8');
  const published = region(w.body());
  assert.equal(last, published.slice(0, published.indexOf('| # |')) + taskTable(before).replace(/\r\n/g, '\n'));
  assert.ok(last.includes('\r\n<!-- dev-batch:routing locator=- preferred-account=- -->\r\n'));
  assert.equal(w.body().includes('<!-- dev-batch:routing locator=- preferred-account=- -->\r\n'), true);
  await stopLoopOf(w, w.dir, r);
  assert.equal(w.cli('takeover', 'session=nobody').out.error, 'no-batch'); // without src= there is nothing to rebuild from
  assert.equal(w.cli('takeover', 'src=40', 'cap=3').code, 2); // a local batch changes its settings with config
  assert.equal(json(w.file('settings.json')).cap, 2);
});

test('takeover with no local state preserves legacy rows, merge text and every imported event', async (t) => {
  const w = elsewhere();
  const clause = 'merge on: /dev-merge once approval-eligible · only after owner sign-off';
  const tasks = ['PR #7 Title', `[#7](https://github.com/${REPO}/pull/7) Title`, '[#7](https://github.com/example-org/example-lib/issues/7) Title'];
  const unreadable = tasks.map((task, i) => `| ${i + 2} | ${task} |  note ${i}  | — | B1 | 🔄 | #7 | er-pr7 | inspect |`);
  const entries = Array.from({ length: 35 }, (_, i) => `| 11-18 10:${String(35 - i).padStart(2, '0')} | E${35 - i} |`);
  const original = w.body();
  const { start, end } = findRegion(original);
  const legacy = original.slice(start, end)
    .replace(/^Active coordinator:[\s\S]*?^Batch: (.*?) · merge auto · changed .*$/m,
      `Coordinator: A2 · \`er-i40c2\` · $1 · ${clause}`)
    .replace(/^<!-- dev-batch:routing .* -->\n/m, '')
    .replace('| Task | Deps |', '| Task | Notes | Deps |').replace('|---|', '|---|---|')
    .replace('| #41 Export |', '| #41 Export | first |')
    .replace('| 2 | #42 Import |', `${unreadable.join('\n')}\n| 5 | https://github.com/${REPO}/issues/42 Import | last |`)
    .replace(/<details><summary>Log, newest first<\/summary>[\s\S]*?<\/details>/,
      ['<details><summary>Log</summary>', '', '| Time (UTC) | Event |', '|---|---|', ...entries, '', '</details>'].join('\n'));
  w.set((v) => { v.prs = { [REPO + '#7']: { ...refinedNode(REPO, 41).closedByPullRequestsReferences.nodes[0], number: 7 } }; v.factsDown = false; v.writes = []; v.sources[ISSUE].body = `Before.\n\n${legacy}\n\nAfter.  \n`; });
  w.env.DEV_BATCH_MERGE = 'auto'; // a default cannot answer the owner's question
  const r = w.cli('takeover', 'src=40', '--force');
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, r);
  assert.ok(r.out.tick.wrote);
  assert.match(JSON.stringify(r.out), /merge=auto.*merge=off/);
  assert.equal(json(w.file('settings.json')).merge, 'off');
  assert.deepEqual(r.out.adopted, []);
  assert.deepEqual(r.out.unknown, []);
  const status = w.cli('status').out;
  assert.equal(status.rollCall.tasks, 5);
  const diagnostics = lines(w.file('events.jsonl')).filter((e) => e.type === 'ledger-unreadable-row');
  for (const n of [2, 3, 4]) assert.ok(diagnostics.some((e) => e.detail.startsWith(`row ${n}: unreadable task cell`)));
  assert.equal(w.cli('pause').code, 0);
  assert.equal(w.cli('tick').out.wrote, true);
  const writes = w.get().writes;
  const withoutSelection = text => text.replace(/^<!-- dev-batch:decisions .* -->$/m, '');
  // #202: the receipt edit publishes the takeover's identity in the header; the rest of the legacy body stays.
  const upgraded = /^Active coordinator: unknown · session unknown · Claude account unknown\n\n[\s\S]*?^Batch: /m;
  assert.match(writes[0], upgraded);
  assert.equal(withoutSelection(writes[0]).replace(upgraded, 'Coordinator: A2 · `er-i40c2` · ').replace('<!-- dev-batch:routing locator=- preferred-account=- -->\n', ''),
    withoutSelection(`Before.\n\n${legacy}\n\nAfter.  \n`));
  for (const body of [writes[1], writes.at(-1)]) {
    assert.ok(body.startsWith('Before.\n\n') && body.endsWith('\n\nAfter.  \n'));
    assert.ok(body.includes(` · ${clause} · changed`));
    assert.match(activeSummary(body), /Active coordinator: unknown · session unknown · Claude account unknown/);
    assert.match(activeSummary(body), /Refine: owner unknown/);
    assert.match(activeSummary(body), /Merge: Claude.*configured off/);
    const rows = body.split('\n').filter((line) => /^\| \d+ \|/.test(line));
    assert.equal(rows.length, 5);
    assert.match(rows[0], /^\| 1 \| #41 Export \| first \|/);
    assert.deepEqual(rows.slice(1, 4), unreadable);
    assert.match(rows[4], /^\| 5 \| #42 Import \| last \|/);
    for (const n of [2, 3, 4]) assert.match(body, new RegExp(`row ${n}: unreadable task cell`));
    const [active, earlier] = body.split('<details><summary>Earlier log</summary>');
    const eventRows = (fold) => fold.split('\n').filter((line) => /^\| \d\d-\d\d /.test(line));
    const recent = eventRows(active);
    assert.equal(recent.length, 30);
    assert.ok(recent.some((line) => !entries.includes(line))); // the takeover logs its own events
    assert.deepEqual([...recent.filter((line) => entries.includes(line)), ...eventRows(earlier)], entries);
  }
  const queries = w.calls('gh').flatMap((c) => c.argv.filter((arg) => arg.includes(': issueOrPullRequest(number')));
  const queried = new Set(queries.flatMap((q) => [...q.matchAll(/issue_(\d+): issue/g)].map((m) => m[1])));
  assert.deepEqual(queried, new Set(['41', '42']));
  assert.deepEqual(w.calls('claude', '--bg'), []);
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.error, 'not-authorized');
  assert.equal(w.cli('launch', '--task', '7', '--stage', 'review').out.error, 'no-such-task');
  assert.equal(w.cli('add', '--tasks', w.tasks([{ issue: 8, title: 'Inserted' }]), '--pos', '3').code, 0);
  const inserted = w.cli('status').out.rows;
  assert.deepEqual(inserted.map((r) => r.issue ?? r.reason), [41, 'unreadable task cell (pull request)', 8,
    'unreadable task cell (pull request)', 'unreadable task cell (outside the source repository)', 42]);
  assert.deepEqual(inserted.map((r) => r.n), [1, 2, 3, 4, 5, 6]);
  assert.equal(w.cli('config', '--authorization', AUTH).code, 0);
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'merge').out.error, 'merge-off');
  assert.equal(w.cli('config', 'merge=auto').code, 0);
  assert.equal(json(w.file('settings.json')).merge, 'auto');
  assert.ok(w.body().includes(` · ${clause} · changed`));
});

test('takeover src= rebuilds only from a trusted source with a valid region, else exits 1 and writes nothing', async (t) => {
  const w = elsewhere();
  const state = join(w.root, 'state');
  const original = w.body();
  const take = (...words) => w.cli('takeover', ...words, '--force');
  w.set((v) => { v.origin = 'https://github.com/other-org/example-repo.git'; }); // I9: a checkout of another repository
  assert.deepEqual([take('src=40').code, take('src=40').out.error], [1, 'checkout-missing']);
  w.set((v) => { v.origin = `https://github.com/${REPO}`; v.sources[ISSUE].author_association = 'NONE'; });
  assert.deepEqual([take('src=40').code, take('src=40').out.error], [1, 'untrusted-source']);
  w.set((v) => { v.sources[ISSUE].author_association = 'OWNER'; v.sources[ISSUE].body = 'No region here.\n'; });
  assert.deepEqual([take('src=40').code, take('src=40').out.error], [1, 'ledger-region']);
  assert.equal(existsSync(state), false);

  // A comment: trusted when its author is the signed-in account, whatever its association.
  const COMMENT = `repos/${REPO}/issues/comments/900`;
  const { start, end } = findRegion(original);
  w.set((v) => { v.sources[COMMENT] = { body: `Notes.\n${original.slice(start, end)}\n`, user: { login: 'someone' }, author_association: 'NONE' }; });
  const url = `src=https://github.com/${REPO}/issues/40#issuecomment-900`;
  assert.deepEqual([take(url).code, take(url).out.error], [1, 'untrusted-source']);
  assert.equal(existsSync(state), false);
  w.set((v) => { v.sources[COMMENT].user.login = LOGIN; });
  const r = take(url);
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already gone */ } });
  const dir = join(dirname(w.dir), 'c900');
  assert.equal(r.out.rebuilt, dir);
  assert.deepEqual(json(join(dir, 'settings.json')).src, { kind: 'comment', id: 900, parent: { kind: 'issue', number: 40 } });
  await stopLoopOf(w, dir, r);
});

test('stop keeps the lease and says loop-busy while the loop is still in a tick', async (t) => {
  const w = world();
  w.init();
  // A sleeper that ignores SIGTERM stands in for a loop in a long tick; its arguments look like the loop's.
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)", 'run', '--batch', w.dir],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((ready) => child.stdout.once('data', ready));
  writeFileSync(w.file('lease.json'), JSON.stringify({ pid: child.pid, host: hostname(), nonce: 'n1' }));
  const r = w.cli('stop');
  assert.deepEqual([r.code, r.out.error], [1, 'loop-busy'], r.text);
  assert.equal(json(w.file('lease.json')).nonce, 'n1');
  assert.deepEqual([w.cli('takeover').code, w.cli('takeover').out.error], [1, 'lease-held']); // no second loop meanwhile
});

test('a command waiting on a live lease lock times out and names the lock', () => {
  const w = world();
  assert.equal(w.init().code, 0);
  const lock = w.file('lease.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'pid'), String(process.pid));
  const fastClock = 'let now = 0; Object.defineProperty(performance, "now", { value: () => now += 60_000 });';
  for (const command of ['pause', 'takeover']) {
    const r = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(fastClock), BATCH, command, '--batch', w.dir],
      { cwd: w.root, env: w.env, encoding: 'utf8', timeout: 5000 });
    assert.equal(r.status, 1, r.error?.message ?? r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { error: 'lease-lock-busy', lock });
  }
  assert.equal(json(w.file('settings.json')).paused, false);
  assert.equal(readFileSync(join(lock, 'pid'), 'utf8'), String(process.pid));
});

test('handover to the current or a logged-out account warns and changes nothing', () => {
  const w = world({ accounts: ['A1', 'A2', 'A3'] });
  w.init();
  w.set((x) => { x.loggedOut = [w.accts[1].dir]; });
  const files = () => ['settings.json', 'ledger.last.md'].map((f) => readFileSync(w.file(f), 'utf8'));
  const before = files();
  const body = w.body();
  for (const acct of ['A1', w.accts[0].dir, 'A2', 'A9', '']) {
    const r = w.cli('handover', '--acct', acct);
    assert.equal(r.code, 1, `${acct}: ${r.text}`);
    assert.ok(r.out.warning, acct);
  }
  assert.deepEqual(files(), before);
  assert.equal(w.body(), body);
  assert.equal(existsSync(w.file('ledger.next.md')), false);
  assert.deepEqual(w.calls('claude', '--bg'), []);
});

test('a failed handover keeps the verified coordinator and the batch paused', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  assert.equal(w.init('40', '--coordinator', 'codex', '--session-label', 'batch-lead').code, 0);
  w.set((v) => { v.launchFails = true; });
  assert.equal(w.cli('handover', '--acct', 'A2').out.error, 'launch-failed');
  assert.equal(w.ledger().header.loop, 'paused');
  assert.match(activeSummary(w.body()), /Active coordinator: Codex · session batch-lead/);
});

test('automatic handover records the lowest-usage eligible alternative', () => {
  const w = world({ accounts: ['A1', 'A2', 'A3'] });
  w.init();
  for (const [i, usage] of [5, 40, 20].entries()) reviewSnapshot(w.accts[i].dir, usage, usage);
  const r = w.cli('handover', '--batch', w.dir);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.out.handedOver, 'A3');
  assert.equal(json(w.file('coordinator.json')).alias, 'A3');
  assert.deepEqual(w.calls('claude', '--bg').map((c) => c.env.CLAUDE_CONFIG_DIR), [w.accts[2].dir]);
});

test('handover without a target follows account order and skips capped or cooling subscriptions', () => {
  for (const [order, usage, cooling, target] of [
    ['usage', 60, false, 'A3'], ['pool', 60, false, 'A2'], ['pool', 95, false, 'A3'], ['pool', 60, true, 'A3'],
  ]) {
    const w = world({ accounts: ['A1', 'A2', 'A3'] });
    w.env.DEV_BATCH_ACCOUNT_ORDER = order;
    w.env.DEV_BATCH_USAGE_CAP = '95';
    const init = w.init();
    assert.equal(init.code, 0, init.text);
    for (const [index, value] of [100, usage, 20].entries()) reviewSnapshot(w.accts[index].dir, value, value);
    if (cooling) saveJson(w.file('loop.json'), { cooling: { A2: Date.now() + 60_000 } });
    const result = w.cli('handover');
    assert.equal(result.code, 0, result.text);
    assert.equal(result.out.handedOver, target);
    assert.deepEqual(w.calls('claude', '--bg').map(c => c.env.CLAUDE_CONFIG_DIR), [w.accts.find(a => a.alias === target).dir]);
  }
});

test('manual handover records the metered fallback and skips occupied successor names across the pool', () => {
  const w = world({ accounts: ['A1', 'A2', 'A3'] });
  assert.equal(w.init('40', '--coordinator', 'claude', '--claude-account', 'A1').code, 0);
  saveJson(w.file('coordinator.json'), { alias: 'A1', coordinator: 'er-i40c4', metered: false });
  reviewSnapshot(w.accts[1].dir, 85, 10);
  w.set(v => {
    v.providers = { [w.accts[2].dir]: 'metered' };
    for (const [i, account] of w.accts.entries()) v.agents[account.dir] = [{ name: 'er-i40c' + (i + 5) }];
  });
  const r = w.cli('handover', '--batch', w.dir);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.out.handedOver, r.out.session], ['A3', 'er-i40c8']);
  assert.deepEqual(json(w.file('coordinator.json')), { alias: 'A3', coordinator: 'er-i40c8', metered: true });
  assert.equal(w.ledger().log.at(-1).event, 'handover: A1 → A3, coordinator er-i40c8');
});

test('automatic handover leaves the batch running when alternatives are capped, cooling or logged out', () => {
  const w = world({ accounts: ['A1', 'A2', 'A3'] });
  w.init();
  w.set((v) => { v.loggedOut = [w.accts[2].dir]; });
  reviewSnapshot(w.accts[0].dir, 10, 10);
  reviewSnapshot(w.accts[1].dir, 85, 10);
  const state = () => [w.body(), ...['settings.json', 'ledger.last.md'].map((f) => readFileSync(w.file(f), 'utf8'))];
  const before = state();
  for (const cooling of [false, true]) {
    if (cooling) {
      reviewSnapshot(w.accts[1].dir, 20, 20);
      saveJson(w.file('loop.json'), { cooling: { A2: Date.now() + 60_000 } });
    }
    const r = w.cli('handover', '--batch', w.dir);
    assert.equal(r.code, 1, r.text);
    assert.match(r.out.warning, /eligible|cap/i);
    assert.deepEqual(state(), before);
    assert.deepEqual(w.calls('claude', '--bg'), []);
  }
});

test('explicit handover warns on a capped reading and accepts a low or unknown reading quietly', () => {
  for (const [five, seven, expectWarning] of [
    [85, 10, true], [10, 85, true], [10, 20, false], [null, null, false],
  ]) {
    const w = world({ accounts: ['A1', 'A2'] });
    w.init();
    if (five !== null) reviewSnapshot(w.accts[1].dir, five, seven);
    const r = w.cli('handover', '--acct', 'A2');
    assert.equal(r.code, 0, r.text);
    assert.equal(r.out.handedOver, 'A2');
    if (expectWarning) assert.match(r.out.warning, /A2.*85%.*80%/);
    else assert.equal(r.out.warning, undefined);
  }
});

test('handover pauses, records the new coordinator in the region and launches it in the target account', async () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.init();
  if (process.platform === 'linux') await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
  const r = w.cli('handover', '--acct', 'A2');
  assert.equal(r.code, 0, r.text);
  assert.equal(r.out.session, 'er-i40c2');
  assert.deepEqual(w.cli('wake').out, { batches: [] });
  assert.equal(existsSync(w.file('wake-binding.json')), false);
  assert.equal(json(w.file('settings.json')).paused, 'handover');
  const l = w.ledger();
  assert.match(activeSummary(w.body()), /Active coordinator: Claude · session er-i40c2 · Claude account A2/);
  assert.equal(l.header.loop, 'paused');
  assert.match(l.log.at(-1).event, /handover: unknown → A2/);
  const [launch] = w.calls('claude', '--bg');
  assert.equal(launch.env.CLAUDE_CONFIG_DIR, w.accts[1].dir);
  assert.equal(launch.cwd, w.checkout);
  assert.deepEqual(launch.argv.slice(0, -2), ['--bg', '--name', 'er-i40c2', '--model', 'opus', '--effort', 'xhigh',
    '--autocompact', '320k', '--permission-mode', 'auto', '--remote-control', 'er-i40c2', '--append-system-prompt']);
  assert.ok(launch.argv.at(-2).includes(AUTH));
  assert.match(launch.argv.at(-2), /Never block on an owner question/);
  assert.equal(launch.argv.at(-1), `/dev-batch takeover src=https://github.com/${REPO}/issues/40`);
});

test('handover then the target account\'s takeover lifts the handover pause and starts the loop there; an owner\'s pause stays (M14)', async (t) => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.init();
  assert.equal(w.cli('handover', '--acct', 'A2').code, 0);
  w.env = { ...w.env, CLAUDE_CONFIG_DIR: w.accts[1].dir }; // the new coordinator runs in A2
  w.own('er-i40c2');
  const r = w.cli('takeover', '--coordinator', 'claude', '--session-label', 'er-i40c2');
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already gone */ } });
  assert.equal(json(w.file('settings.json')).paused, false);
  assert.match(activeSummary(w.body()), /Active coordinator: Claude · session er-i40c2 · Claude account A2/);
  await stopLoopOf(w, w.dir, r);

  assert.equal(w.cli('pause').code, 0); // the owner's pause survives the next handover and takeover
  w.env = { ...w.env, CLAUDE_CONFIG_DIR: w.accts[1].dir };
  assert.equal(w.cli('handover', '--acct', 'A1').code, 0);
  w.env = { ...w.env, CLAUDE_CONFIG_DIR: w.accts[0].dir };
  const back = w.cli('takeover');
  assert.equal(back.code, 0, back.text);
  t.after(() => { try { process.kill(back.out.loop.pid); } catch { /* already gone */ } });
  assert.equal(json(w.file('settings.json')).paused, true);
  await stopLoopOf(w, w.dir, back);
});

test('add puts rows where asked and holds follow-ups; rm removes a row; both write the region', () => {
  const w = world();
  w.init();
  w.cli('pause');
  let r = w.cli('add', '--tasks', w.tasks([{ issue: 43, title: 'Bulk delete', deps: [] }]), '--pos', '1');
  assert.equal(r.code, 0, r.text);
  r = w.cli('add', '--tasks', w.tasks([{ issue: 44, title: 'Follow-up', deps: [42] }]), '--hold', 'follow-up, not queued');
  assert.equal(r.code, 0, r.text);
  const rows = w.ledger().rows;
  assert.deepEqual(rows.map((x) => [x.n, x.issue, x.batch, x.status]), [[1, 43, 1, 'queued'], [2, 41, 1, 'queued'], [3, 42, 2, 'waiting'], [4, 44, 3, 'hold']]);
  assert.equal(rows[3].next, 'follow-up, not queued');
  assert.equal(w.cli('add', '--tasks', w.tasks([{ issue: 41, title: 'Again', deps: [] }])).out.error, 'already-in-ledger');
  assert.equal(w.cli('add', '--tasks', w.tasks([{ issue: 45, title: 'X', deps: [] }]), '--pos', '9').code, 2);

  r = w.cli('rm', '--task', '43');
  assert.equal(r.code, 0, r.text);
  assert.equal(w.ledger().rows[0].status, 'removed');
  assert.equal(w.cli('rm', '--task', '99').out.error, 'no-such-task');
  assert.equal(existsSync(w.file('ledger.next.md')), false);
  assert.equal(existsSync(w.file('lease.json')), false);
});

test('rm --stop keeps the stopped session, so its metrics are recorded (§16)', () => {
  const w = world();
  w.init();
  w.cli('pause');
  writeFileSync(w.file('sessions.json'), JSON.stringify([{ name: 'er-i41r', stage: 'refine', issue: 41, pr: null, attempt: 1, account: 'A1', id: 'er-i41r',
    sessionId: 'session-41', startedAt: '2026-11-19T09:00:00.000Z', endedAt: null, state: 'working' }]));
  w.set((x) => { x.agents[w.accts[0].dir] = [{ id: 'er-i41r', name: 'er-i41r', state: 'stopped', cwd: w.checkout }]; }); // as listed once stopped
  const r = w.cli('rm', '--task', '41', '--stop');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.out.stopped, ['er-i41r']);
  assert.deepEqual(json(w.file('sessions.json')).map((x) => [x.name, x.state, x.metrics]), [['er-i41r', 'stopped', true]]);
  assert.deepEqual(readFileSync(w.file('metrics.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.name, m.outcome]), [['er-i41r', 'removed']]);
});

test('add refuses an issue that is already closed and writes nothing (NB1)', () => {
  const w = world();
  w.init();
  const [body, ledger] = [w.body(), readFileSync(w.file('ledger.last.md'), 'utf8')];
  w.set((v) => { v.node = { ...v.node, state: 'CLOSED' }; });
  const r = w.cli('add', '--tasks', w.tasks([{ issue: 43, title: 'Done already', deps: [] }]));
  assert.deepEqual([r.code, r.out?.error, r.out?.issues], [1, 'issue-closed', [43]], r.text);
  assert.deepEqual([w.body(), readFileSync(w.file('ledger.last.md'), 'utf8')], [body, ledger]);
});

test('explicit coordinator refinement is idempotent across a tick and honors pause', () => {
  const w = world();
  w.init('40', '--coordinator', 'codex', '--session-label', 'lead', '--refine-owner', 'coordinator');
  const launch = () => w.cli('launch', '--task', '41', '--stage', 'refine');
  const first = launch();
  assert.equal(first.out.assignment, 'coordinator-refine');
  const guide = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8').split('\n').find(line => line.includes('`coordinator-refine`') && line.includes('B config')) ?? '';
  assert.equal(w.cli('config', 'extra=Keep the example in plain text.').code, 0);
  const { settings } = w.cli('config', '--batch', w.dir).out;
  assert.deepEqual(Array.from(guide.matchAll(/`settings\.(\w+)`/g), ([, key]) => settings[key]), [AUTH, 'Keep the example in plain text.']);
  assert.ok(guide.includes('references/prompts.md#appended-scope') && guide.includes('B config --batch <dir>'));
  assert.deepEqual(w.cli('wait', '--timeout', '0').out.events, [first.out.receipt]);
  assert.deepEqual(launch().out.receipt, first.out.receipt);
  assert.equal(lines(w.file('events.jsonl')).filter(e => e.type === 'coordinator-refine').length, 1);
  assert.deepEqual(w.calls('claude', '--bg'), []);
  w.set(v => { v.labelPages = { [REPO + '#41']: [[{ name: 'hold' }]] }; });
  assert.equal(launch().out.error, 'hold-label');
  w.set(v => { delete v.labelPages; });
  w.cli('pause');
  assert.equal(launch().out.error, 'batch-paused');
});

test('explicit refinement recovers an unmatched receipt and reports an already published revision', () => {
  const w = world();
  assert.equal(w.init('40', '--refine-owner', 'coordinator').code, 0);
  const launch = () => w.cli('launch', '--task', '41', '--stage', 'refine');
  const first = launch().out.receipt;
  const pending = w.file('pending');
  const [name] = readdirSync(pending);
  writeFileSync(join(pending, name), JSON.stringify({ ...first, task: 99 }));
  const replacement = launch().out.receipt;
  assert.equal(replacement?.task, 41);
  assert.notEqual(replacement.at, first.at);
  assert.deepEqual(launch().out.receipt, replacement);
  w.set(v => { v.node = { ...refinedNode(REPO, 41), closedByPullRequestsReferences: { nodes: [] } }; });
  const settled = launch().out;
  assert.deepEqual([settled.reconciled, settled.status, settled.tick.launched], [41, 'implementing', ['er-i41a']]);
  assert.equal(lines(w.file('events.jsonl')).filter(e => e.type === 'coordinator-refine').length, 2);
});

for (const [delivery, owner, settled] of [
  ['claimed', 'coordinator', false], ['pending', 'coordinator', false],
  ['claimed', 'native', false], ['pending', 'native', true], ['claimed', 'unknown', false],
]) {
  test(`takeover reconciles a ${delivery} assignment at cap one with owner=${owner}, settled=${settled}`, async () => {
    const w = world();
    const init = w.cli('init', '--src', '40', '--tasks', w.tasks([T41]), '--settings', '{"cap":"1"}',
      '--authorization', AUTH, '--coordinator', 'codex', '--refine-owner', 'coordinator');
    assert.equal(init.code, 0, init.text);
    const wait = () => w.cli('wait', '--timeout', '0');
    w.set(v => {
      v.node = { ...refinedNode(REPO, 41), closedByPullRequestsReferences: { nodes: [] } };
      const verdict = v.node.comments.nodes[1];
      verdict.body = verdict.body.replace('state=ready', 'state=owner');
    });
    assert.equal(w.cli('tick').code, 0);
    if (delivery === 'claimed') {
      assert.deepEqual(wait().out.events.map(e => e.detail.command), ['$dev-refine-issue 41']);
      const restart = w.cli('start');
      assert.equal(restart.code, 0, restart.text);
      await stopLoopOf(w, w.dir, { out: { loop: restart.out } });
      assert.equal(wait().code, 3);
    }
    queueJudgment(w.dir, { type: 'cost-alert', task: 41, detail: 'existing judgment' });
    if (settled) w.set(v => {
      const [task, verdict] = v.node.comments.nodes;
      v.node.body = v.node.body.replaceAll('#issuecomment-1', '#issuecomment-3').replaceAll('revision 1', 'revision 2');
      v.node.comments.nodes.push({ ...task, databaseId: 3, body: task.body.replace('revision=1', 'revision=2') },
        { ...verdict, databaseId: 4, body: verdict.body.replace('revision=1 state=owner', 'revision=2 state=ready') },
        { ...verdict, databaseId: 5 }); // a late publication for revision 1
      v.node.comments.totalCount = v.node.comments.nodes.length;
    });
    const flags = owner === 'unknown' ? [] : ['--refine-owner', owner];
    const take = w.cli('takeover', '--coordinator', 'claude', '--session-label', 'successor', ...flags);
    assert.equal(take.code, 0, take.text);
    await stopLoopOf(w, w.dir, take);
    assert.equal(w.cli('tick').code, 0);
    const events = wait().out.events;
    assert.ok(events.some(e => e.detail === 'existing judgment'));
    const requests = events.filter(e => e.type === 'coordinator-refine');
    assert.deepEqual(requests.map(e => e.detail.command), owner === 'coordinator' ? ['/dev-refine-issue 41'] : []);
    const names = w.calls('claude', '--bg').map(c => c.argv[c.argv.indexOf('--name') + 1]);
    assert.deepEqual(names, settled ? ['er-i41a'] : owner === 'native' ? ['er-i41r'] : []);
    assert.equal(wait().code, 3);
    if (owner === 'unknown') {
      assert.match(activeSummary(w.body()), /^- Refine: owner unknown$/m);
      assert.ok(events.some(e => e.type === 'refine-owner-unknown'));
      assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.error, 'refine-owner-unknown');
      const selected = w.cli('takeover', '--refine-owner', 'coordinator');
      assert.equal(selected.code, 0, selected.text);
      await stopLoopOf(w, w.dir, selected);
      assert.deepEqual(wait().out.events.map(e => e.type), ['coordinator-refine']);
    }
  });
}

test('explicit coordinator refinement requires live authorization, dependencies and a released hold', () => {
  const w = world();
  assert.equal(w.init('40', '--refine-owner', 'coordinator').code, 0);
  const launch = issue => w.cli('launch', '--task', String(issue), '--stage', 'refine');
  assert.equal(launch(42).out.error, 'row-inactive');
  w.set(v => { v.node.labels = { totalCount: 1, nodes: [{ name: 'hold' }] }; });
  assert.equal(launch(41).out.error, 'hold-label');
  w.set(v => { v.node.labels = PLAIN.labels; v.sources[ISSUE].body = v.sources[ISSUE].body.replace(AUTH, ''); });
  assert.equal(launch(41).out.error, 'not-authorized');
  assert.deepEqual(lines(w.file('events.jsonl')).filter(e => e.type === 'coordinator-refine'), []);
});

test('local takeover retains an original native selection', async () => {
  const w = world();
  assert.equal(w.init().code, 0);
  const take = w.cli('takeover', '--coordinator', 'codex');
  assert.equal(take.code, 0, take.text);
  await stopLoopOf(w, w.dir, take);
  assert.deepEqual(take.out.tick.launched, ['er-i41r']);
  assert.match(activeSummary(w.body()), /^- Refine: native Claude /m);
  assert.equal(w.cli('wait', '--timeout', '0').code, 3);
});

const decisionComment = (databaseId, body, repo = REPO) => ({
  databaseId, body, authorAssociation: 'OWNER', author: { login: LOGIN },
  url: `https://github.com/${repo}/issues/41#issuecomment-${databaseId}`,
  createdAt: new Date(Date.UTC(2026, 0, 1, 10, databaseId)).toISOString(),
});
const question = (id, repo) => decisionComment(id, '<!-- dev-batch:owner issue=41 -->\nWhich format? CSV or JSON?', repo);

function decisionBatch(refineOwner = 'coordinator', node = PLAIN, options) {
  const w = world(options);
  if (node !== PLAIN) reviewSnapshot(w.accts[0].dir, 10, 10);
  w.set(v => { v.node = node; });
  const init = w.init('40', '--coordinator', 'codex', '--refine-owner', refineOwner);
  assert.equal(init.code, 0, init.text);
  w.selection = init.out.selection;
  w.tick = () => assert.equal(w.cli('tick').code, 0);
  w.wait = (...args) => w.cli('wait', '--timeout', '0', ...args);
  w.tick();
  w.comments = (...nodes) => w.set(v => { v.node.comments = { totalCount: nodes.length, nodes }; });
  w.beforeQuestion = w.body();
  w.ask = () => {
    w.comments(question(10));
    w.tick();
    assert.equal(w.ledger().rows[0].status, 'owner');
  };
  if (refineOwner === 'native') {
    const [worker] = json(w.file('sessions.json'));
    worker.startedAt = '2026-01-01T10:00:00Z';
    saveJson(w.file('sessions.json'), [worker]);
    w.set(v => { v.agents[w.accts[0].dir] = [{ ...worker, cwd: w.checkout, state: 'done' }]; });
  } else {
    assert.equal(w.wait().out.events[0].type, 'coordinator-refine');
    w.ask();
  }
  w.decision = (action, ...args) => w.cli('decision', '--selection', w.selection, '--task', '41', '--comment', '10', '--action', action, ...args).out;
  w.show = () => {
    const check = w.decision('check');
    assert.equal(check.status, 'prompt', JSON.stringify(check));
    assert.equal(check.body, question(10).body);
    assert.equal(w.decision('shown', '--fingerprint', check.fingerprint).status, 'shown');
  };
  return w;
}

for (const gate of ['manual hold', 'label hold', 'pause', 'worker']) {
  test(`a delivered decision survives a ${gate} and prompts once after release`, () => {
    const w = decisionBatch();
    assert.equal(w.wait().out.events[0].type, 'owner-question');
    const status = value => w.set(v => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/\| (👤|⏸️) \|/, `| ${value} |`); });
    const labels = nodes => w.set(v => { v.node.labels = { nodes, totalCount: nodes.length }; });
    if (gate === 'manual hold') status('⏸️');
    if (gate === 'label hold') labels([{ name: 'hold' }]);
    if (gate === 'pause') w.cli('pause');
    if (gate === 'worker') saveJson(w.file('sessions.json'), [{ issue: 41, state: 'working' }]);
    const error = gate === 'pause' ? 'batch-paused' : gate === 'worker' ? 'session-working' : 'decision-deferred';
    const result = w.decision('check');
    assert.equal(result.error, error);
    assert.equal(result.recheckScheduled, gate === 'worker' ? undefined : true);
    const retry = w.file(recheckName(question(10).url.toUpperCase()));
    assert.equal(existsSync(retry), gate !== 'worker');
    if (gate !== 'worker') {
      w.tick();
      assert.ok(existsSync(retry));
    }
    if (gate === 'manual hold') status('🆕');
    if (gate === 'label hold') labels([]);
    if (gate === 'pause') w.cli('resume');
    if (gate === 'worker') saveJson(w.file('sessions.json'), []);
    w.tick();
    assert.equal(existsSync(retry), false);
    if (gate !== 'worker') assert.deepEqual(w.wait().out.events?.map(e => e.type), ['owner-question']);
    w.show();
    w.tick();
    assert.equal(w.decision('check').status, 'shown');
    assert.equal(w.wait().code, 3);
  });
}

test('a GitHub reply drained with its question retires the question after pickup', () => {
  const w = decisionBatch();
  const reply = decisionComment(11, 'CSV.');
  w.comments(question(10), reply);
  w.tick();
  assert.deepEqual(w.wait().out.events.map(e => e.type), ['owner-reply', 'owner-question']);
  assert.deepEqual(w.decision('check'), { status: 'answered', url: reply.url });
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.assignment, 'coordinator-refine');
  assert.deepEqual(w.decision('check'), { status: 'stale' });
});

test('an owner reset of the published decision retires it before and after the tick', () => {
  const w = decisionBatch();
  w.wait();
  w.set(v => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace('| 👤 |', '| 🆕 |'); });
  assert.equal(w.decision('check').status, 'stale');
  w.tick();
  assert.equal(w.decision('check').status, 'stale');
  assert.ok(w.wait().out.events.some(e => e.type === 'owner-reply'));
});

for (const shown of [false, true]) {
  test(`forced rebuild fences the old host and retains a ${shown ? 'shown' : 'claimed'} decision`, async () => {
    const w = decisionBatch();
    w.wait();
    if (shown) w.show();
    else assert.equal(w.decision('check').status, 'prompt');
    assert.equal(w.decision('check').status, shown ? 'shown' : 'reconcile');
    w.tick();
    const old = w.env.XDG_STATE_HOME;
    w.env.XDG_STATE_HOME = join(w.root, 'rebuilt');
    const take = w.cli('takeover', 'src=40', '--force', '--coordinator', 'claude', '--refine-owner', 'coordinator');
    assert.equal(take.code, 0, take.text);
    await stopLoopOf(w, take.out.rebuilt, take);
    assert.equal(w.cli('config', '--authorization', AUTH).code, 0);
    w.tick();
    w.env.XDG_STATE_HOME = old;
    assert.equal(w.decision('check').error, 'inactive-coordinator');
    w.env.XDG_STATE_HOME = join(w.root, 'rebuilt');
    w.selection = take.out.selection;
    assert.equal(w.decision('check').status, shown ? 'shown' : 'reconcile');
    assert.deepEqual(w.get().comments, []);
  });
}

test('a stale tick after selection rotation blocks both sessions until a fresh takeover preserves shown', async () => {
  const w = decisionBatch();
  w.wait();
  w.show();
  const prior = w.ledger().decisions;
  const take = async () => {
    const result = w.cli('takeover', '--coordinator', 'codex', '--refine-owner', 'coordinator');
    assert.equal(result.code, 0, result.text);
    await stopLoopOf(w, w.dir, result);
    return result.out.selection;
  };
  const joined = await take();
  // Simulate the older tick's write landing after the new selection passed readback.
  w.set(v => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(w.ledger().decisions, prior); });
  assert.equal(w.decision('check').error, 'inactive-coordinator');
  w.selection = joined;
  assert.equal(w.decision('check').error, 'inactive-coordinator');
  w.selection = await take();
  assert.equal(w.decision('check').status, 'shown');
  assert.deepEqual(w.get().comments, []);
});

test('invalid answer files cannot reserve a write and later owner clarifications remain available for pickup', () => {
  const w = decisionBatch();
  w.wait();
  w.show();
  const file = join(w.root, 'answer.md');
  writeFileSync(file, '| {{now}} | Q1 | CSV | — | — |\nAnother row');
  assert.equal(w.decision('interview', '--body-file', file).status, 'rejected');
  assert.equal(w.decision('check').status, 'shown');
  writeFileSync(file, '<!-- dev-batch:owner issue=41 -->\nCSV.');
  assert.equal(w.decision('reply', '--body-file', file).status, 'rejected');
  assert.equal(w.decision('check').status, 'shown');
  writeFileSync(file, 'CSV.');
  assert.equal(w.decision('reply', '--body-file', file).status, 'verified');
  const clarification = decisionComment(12, 'CSV with a header.');
  w.comments(...w.get().node.comments.nodes, clarification);
  const check = w.decision('check');
  assert.equal(check.status, 'reconcile');
  assert.ok(check.replies.includes(clarification.url));
  assert.equal(w.get().comments.length, 1);
  w.tick();
  assert.equal(w.wait().out.events[0].type, 'owner-reply');
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.assignment, 'coordinator-refine');
});

test('an armed B wait receives the ended worker’s question and its source permalink once', async () => {
  const w = decisionBatch('native');
  const child = spawn(process.execPath, [BATCH, 'wait', '--batch', w.dir, '--timeout', '10'], { cwd: w.root, env: w.env });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const closed = new Promise(resolve => child.on('close', resolve));
  for (let i = 0; i < 100 && !existsSync(w.file('delivered')); i++) await sleep(20);
  assert.ok(existsSync(w.file('delivered')));
  w.ask();
  assert.equal(await closed, 0);
  const { events } = JSON.parse(output);
  assert.deepEqual(events.map(e => [e.type, e.task]), [['owner-question', 41]]);
  assert.ok(events[0].detail.includes(question(10).url));
  assert.equal(w.wait().code, 3);
});

test('a configured Codex wake drains the question once and leaves presentation to the active coordinator', { skip: process.platform !== 'linux' }, async () => {
  const w = decisionBatch('native');
  w.env.CODEX_THREAD_ID = '00000000-0000-4000-8000-000000000001';
  const wake = await registerCoordinator(w, w.env.CODEX_THREAD_ID);
  w.ask();
  assert.equal(w.ledger().header.waiting, 1);
  assert.equal((await wake.scanAt(1000)).batches[0].status, 'submitted');
  assert.equal(wake.queued.length, 1);
  assert.match(wake.queued[0].input[0].text, /owner-question.*reuse/i);
  const events = w.wait('--wake').out.events;
  assert.deepEqual(events.map(e => [e.type, e.task, 'repo' in e]), [['owner-question', 41, false]]);
  assert.ok(events[0].detail.includes(question(10).url));
  assert.equal(w.wait('--wake').code, 3);
  // Step 8 can wake a coordinator before step 9 publishes the new row.
  const published = w.body();
  w.set(v => { v.sources[ISSUE].body = w.beforeQuestion; });
  assert.deepEqual(w.decision('check'), { error: 'decision-deferred' });
  assert.equal(existsSync(w.file(recheckName(question(10).url))), false);
  w.set(v => { v.sources[ISSUE].body = published; v.factsDown = true; });
  assert.equal(w.decision('check').error, 'github-unavailable');
  w.set(v => { v.factsDown = false; v.node.labels = { totalCount: 1, nodes: [{ name: 'hold' }] }; });
  assert.equal(w.decision('check').error, 'decision-deferred');
  w.tick();
  assert.equal(w.wait('--wake').code, 3);
  w.set(v => { v.node.labels = PLAIN.labels; });
  w.tick();
  assert.equal((await wake.scanAt(301000)).batches[0].status, 'submitted');
  assert.deepEqual(w.wait('--wake').out.events.map(e => e.type), ['owner-question']);
  w.show();
  assert.equal(w.cli('pause').code, 0);
  assert.equal(w.decision('check').error, 'batch-paused');
  w.tick();
  assert.equal(w.wait('--wake').code, 3);
  assert.equal(w.cli('resume').code, 0);
  w.tick();
  assert.deepEqual(w.wait('--wake').out.events.map(e => e.type), ['owner-question']);
  w.tick();
  assert.equal(w.wait('--wake').code, 3);
  assert.equal(w.decision('check').status, 'shown');
  const take = w.cli('takeover', '--coordinator', 'claude', '--refine-owner', 'coordinator');
  assert.equal(take.code, 0, take.text);
  await stopLoopOf(w, w.dir, take);
  assert.equal(w.decision('check').error, 'inactive-coordinator');
  w.selection = take.out.selection;
  assert.equal(w.decision('check').status, 'shown');
  assert.deepEqual(w.get().comments, []);
  w.comments(question(10), question(11));
  w.tick();
  assert.equal(w.decision('check').status, 'stale');
  assert.equal(w.cli('decision', '--selection', w.selection, '--task', '41', '--comment', '11', '--action', 'check').out.status, 'prompt');
  assert.deepEqual(w.wait().out.events.map(e => e.type), ['owner-question']);
});

test('v2 keeps identical issue and comment numbers in separate repositories independent', () => {
  const w = multi();
  w.set(v => { v.kinds[LIB + '#41'] = 'Issue'; });
  assert.equal(w.initWith([T41, { repo: LIB, issue: 41, title: 'Parser', deps: [] }],
    [...w.checkouts([EL7]), '--coordinator', 'codex', '--refine-owner', 'coordinator']).code, 0);
  const wait = () => w.cli('wait', '--timeout', '0').out.events;
  assert.equal(w.cli('tick').code, 0);
  wait();
  w.set(v => {
    for (const repo of [REPO, LIB]) {
      const node = { ...PLAIN, comments: { totalCount: 1, nodes: [question(10, repo)] } };
      if (repo === REPO) v.node = node;
      else v.nodes[LIB + '#41'] = node;
    }
  });
  assert.equal(w.cli('tick').code, 0);
  const events = wait();
  assert.deepEqual(events.map(e => [e.type, e.repo, e.task]), [['owner-question', REPO, 41], ['owner-question', LIB, 41]]);
  for (const e of events) {
    const args = ['decision', '--selection', json(w.file('coordinator-display.json')).selection, '--task', e.repo + '#41', '--comment', '10', '--action'];
    if (e.repo === LIB) {
      assert.equal(w.cli('config', '--authorization', AUTH).code, 0);
      assert.equal(w.cli(...args, 'check').out.error, 'not-authorized');
      assert.equal(w.cli('launch', '--task', LIB + '#41', '--stage', 'refine').out.error, 'not-authorized');
      assert.equal(w.cli('config', '--authorization', AUTH2).code, 0);
    }
    const check = w.cli(...args, 'check').out;
    assert.equal(check.status, 'prompt');
    assert.equal(check.url, question(10, e.repo).url);
    assert.ok(e.detail.includes(check.url));
    assert.equal(w.cli(...args, 'shown', '--fingerprint', check.fingerprint).out.status, 'shown');
  }
});

test('an eligible GitHub answer suppresses both a delivered prompt and a racing chat write', () => {
  const w = decisionBatch();
  w.wait();
  w.comments({ ...question(10), authorAssociation: 'NONE', author: { login: 'visitor' } });
  assert.equal(w.decision('check').status, 'stale');
  w.comments(question(10), decisionComment(11, 'CSV.'));
  assert.equal(w.decision('check').status, 'answered');
  w.comments({ ...question(10), body: question(10).body + '\n### Decisions (dev-interview)\n\n| Q1 | CSV |' });
  assert.equal(w.decision('check').status, 'reconcile');
  w.comments(question(10));
  w.show();
  w.comments(question(10), decisionComment(11, 'JSON.'));
  const file = join(w.root, 'answer.md');
  writeFileSync(file, 'CSV.');
  assert.equal(w.decision('reply', '--body-file', file).status, 'answered');
  assert.deepEqual(w.get().comments, []);
});

for (const interview of [false, true]) {
  test(`${interview ? 'interview edit' : 'direct reply'} records once and the authorized stage picks up the answer`, () => {
    const w = decisionBatch();
    w.wait();
    w.show();
    const file = join(w.root, 'answer.md');
    const row = '| {{now}} | Q1 | Use CSV | — | — |';
    writeFileSync(file, interview ? row : `Use CSV for [this question](${question(10).url}).`);
    const record = () => w.decision(interview ? 'interview' : 'reply', '--body-file', file);
    if (interview) {
      assert.equal(record().status, 'reserved');
      assert.equal(record().status, 'reconcile');
      assert.equal(w.decision('reply', '--body-file', file).status, 'reconcile');
      const edit = runGuardedEdit({
        gh: {
          get: () => w.get().node.comments.nodes[0],
          patch: body => w.comments({ ...question(10), body, editor: { login: LOGIN }, lastEditedAt: '2026-01-02T00:00:00Z' }),
        },
        edits: [{ create: { heading: '### Decisions (dev-interview)', content: '| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n' + row } }],
      });
      assert.equal(edit.status, 'written');
      assert.equal(w.decision('check').status, 'verified');
      const published = w.body();
      w.set(v => { v.sources[ISSUE].body = w.beforeQuestion.replace(/<!-- dev-batch:decisions .* -->/, w.ledger().decisions); });
      assert.equal(w.decision('check').error, 'decision-deferred');
      w.set(v => { v.sources[ISSUE].body = published; });
    } else assert.equal(record().status, 'verified');
    assert.equal(record().status, 'verified');
    writeFileSync(file, 'Actually, JSON.');
    assert.equal(record().status, 'reconcile');
    assert.equal(w.get().comments.length, interview ? 0 : 1);
    assert.equal(w.get().node.comments.nodes.filter(c => c.body.includes('Use CSV')).length, 1);
    w.tick();
    assert.deepEqual(w.wait().out.events?.map(e => e.type) ?? [], interview ? [] : ['owner-reply']);
    const pickup = interview ? ['--selection', w.selection, '--comment', '10'] : [];
    assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine', ...pickup).out.assignment, 'coordinator-refine');
    assert.deepEqual(w.wait().out.events.map(e => e.detail.command), ['$dev-refine-issue 41']);
    assert.deepEqual(w.decision('check'), { status: 'stale' });
  });
}

test('explicit Claude launch combines saved alias and worker deadlines inside the role pool', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.set(v => { v.node = refinedNode(REPO, 41); v.node.closedByPullRequestsReferences.nodes = []; });
  assert.equal(w.init().code, 0);
  const settings = json(w.file('settings.json'));
  const future = Date.now() + 3600_000;
  const history = [{ issue: 43, stage: 'review', account: 'A1', name: 'er-pr51', state: 'stopped', coolUntil: future }];
  saveJson(w.file('sessions.json'), history);
  saveJson(w.file('loop.json'), { cooling: { A2: future } });
  const launch = () => w.cli('launch', '--task', '41', '--stage', 'implement').out;
  assert.equal(launch().error, 'no-account');
  saveJson(w.file('loop.json'), { cooling: {} }); // interrupted before the alias checkpoint
  saveJson(w.file('settings.json'), { ...settings, roleAccounts: { impl: ['A1'] } });
  assert.equal(launch().error, 'no-account');
  saveJson(w.file('settings.json'), settings);
  assert.equal(launch().launched, 'er-i41a');
  assert.equal(w.calls('claude', '--bg')[0].env.CLAUDE_CONFIG_DIR, w.accts[1].dir);
});

for (const pickup of ['user', 'facts', 'receipt', 'success', 'refusal']) {
  test(`interview pickup (${pickup}) commits the asking session and grace-only login only on a completed tick`, () => {
    const w = decisionBatch('coordinator', PLAIN, { accounts: ['A1', 'A2'] });
    const [a1, a2] = w.accts.map(a => a.dir);
    reviewSnapshot(a2, 10, 10);
    const q = question(10);
    q.body += '\n\n### Decisions (dev-interview)\n\n| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n| 2026-01-02 10:10 UTC | Q1 | CSV | — | — |';
    w.comments(q);
    w.tick();
    const check = w.decision('check');
    assert.equal(w.decision('confirm', '--fingerprint', check.fingerprint).status, 'verified');
    const at = hm => '2026-11-19T' + hm + ':00.000Z';
    const clock = join(w.root, 'clock.cjs');
    writeFileSync(clock, 'Date.now = () => Date.parse(process.env.STUB_NOW);');
    w.env.NODE_OPTIONS = [w.env.NODE_OPTIONS, '--import=' + pathToFileURL(clock).href].filter(Boolean).join(' ');
    const worker = { issue: 42, stage: 'implement', name: 'er-i42a', state: 'blocked', account: 'A1', attempt: 2,
      id: 'abcdef01', sessionId: 'native-A', startedAt: at('13:00'), endedAt: null };
    const sibling = { ...worker, issue: 43, name: 'er-i43a', state: 'working', account: 'A2', id: 'abcdef02', sessionId: 'other' };
    saveJson(w.file('sessions.json'), [worker, sibling]);
    const settings = json(w.file('settings.json'));
    saveJson(w.file('settings.json'), { ...settings, cap: 4 });
    const ledger = w.ledger();
    Object.assign(ledger.rows[1], { deps: [], status: 'implementing', session: worker.name, next: '' });
    const region = renderLedger(ledger);
    writeFileSync(w.file('ledger.last.md'), region);
    const facts = refinedNode(REPO, 42);
    facts.closedByPullRequestsReferences.nodes = [];
    facts.timelineItems.nodes = [];
    w.set(v => Object.assign(v, { nodes: { [REPO + '#42']: facts }, sources: { [ISSUE]: { ...v.sources[ISSUE], body: region } },
      agents: { [a1]: [{ ...worker, cwd: w.checkout }], [a2]: [{ ...sibling, cwd: w.checkout }] }, afterStop: 'gone' }));
    w.env.STUB_NOW = at('13:47');
    w.tick(); // A completed tick observes the first prompt in A.
    const [asked, other] = json(w.file('sessions.json'));
    assert.deepEqual([asked.promptAt, asked.promptIn], [at('13:47'), 'native-A']);
    assert.equal(w.ledger().rows[1].next, 'er-i42a needs input');
    saveJson(w.file('sessions.json'), [{ ...asked, limited: 'grace' }, other]); // a prior pre-stop checkpoint
    const loop = json(w.file('loop.json'));
    const metered = { dir: a2, at: Date.parse(at('13:47')), loggedIn: true, apiProvider: 'vertex' };
    loop.login.A2 = metered;
    saveJson(w.file('loop.json'), loop);
    const note = { type: 'user', isMeta: true, usageLimitNote: 'wrap_up' };
    const end = { type: 'system', subtype: 'turn_duration' };
    const transcript = (dir, id, ...entries) => {
      const p = join(dir, 'projects', 'example');
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, id + '.jsonl'), entries.map(e => JSON.stringify(e)).join('\n'));
    };
    transcript(a2, 'other', note, end);
    w.set(v => { v.pickup = pickup; v.agents[a1][0].sessionId = 'native-B'; v.loggedOut = [a2]; });
    w.env.STUB_NOW = at('13:50');
    const run = w.cli('launch', '--task', '41', '--stage', 'refine', '--comment', '10', '--selection', w.selection);
    const completed = ['success', 'refusal'].includes(pickup);
    assert.equal(run.out?.assignment ?? run.out?.error,
      pickup === 'success' ? 'coordinator-refine' : pickup === 'refusal' ? 'account-changed' : 'github-unavailable', run.text);
    if (!completed) assert.equal(w.get().failed, pickup);
    const saved = json(w.file('sessions.json'))[0];
    assert.deepEqual([saved.promptAt, saved.promptIn, saved.limited], completed
      ? [at('13:50'), 'native-B', true] : [at('13:47'), 'native-A', 'grace']);
    const status = w.cli('status', '--batch', w.dir).out;
    assert.equal(status.sessions.find(s => s.name === sibling.name).account, completed ? 'A2' : 'A2 metered');
    assert.equal(w.ledger().rows[1].next, 'er-i42a needs input'); // B's prompt applied inside this tick.

    // Retry from precisely this checkpoint with each ordering. Only a demonstrably
    // newer stop may interrupt the input wait.
    const checkpoint = join(w.root, 'pickup-checkpoint');
    fs.cpSync(w.dir, checkpoint, { recursive: true });
    const after = w.get();
    for (const native of ['native-A', 'native-B']) {
      if (native === 'native-B') {
        rmSync(w.dir, { recursive: true });
        fs.cpSync(checkpoint, w.dir, { recursive: true });
        saveJson(w.env.STUB_FIXTURE, after);
      }
      transcript(a1, native, native === 'native-A' ? { ...note, timestamp: at('13:49') } : note, end);
      transcript(a2, 'other', { type: 'assistant' });
      w.set(v => { v.loggedOut = []; Object.assign(v.agents[a1][0], { state: 'working', sessionId: native }); });
      w.env.STUB_NOW = at('13:55');
      w.tick();
      const replaced = (native === 'native-B') === completed;
      const row = w.ledger().rows[1];
      assert.deepEqual([row.status, row.next], replaced ? ['implementing', ''] : ['blocked', 'er-i42a needs input'], native);
      const replacements = json(w.file('sessions.json')).filter(s => s.issue === 42 && s.name !== worker.name);
      assert.deepEqual(replacements.map(s => [s.account, s.attempt]), replaced ? [['A2', 2]] : [], native);
    }
  });
}

test('uncertain direct publication and a changed question never cause another write', () => {
  const w = decisionBatch();
  w.wait();
  w.show();
  const file = join(w.root, 'answer.md');
  writeFileSync(file, 'CSV.');
  const reply = () => w.decision('reply', '--body-file', file);
  w.comments({ ...question(10), body: question(10).body + ' Or XML?' });
  assert.equal(reply().status, 'reconcile');
  assert.deepEqual(w.get().comments, []);
  w.comments(question(10));
  w.set(v => { v.lostReply = true; });
  assert.equal(reply().status, 'reconcile');
  writeFileSync(file, '');
  assert.equal(reply().status, 'reconcile');
  writeFileSync(file, 'CSV.');
  assert.equal(reply().status, 'reconcile');
  const confirmation = decisionComment(11, 'Confirmed CSV, including a header.');
  w.comments({ ...question(10), body: question(10).body + ' Or XML?' }, confirmation);
  assert.deepEqual(w.decision('check'), { status: 'reconcile', replies: [confirmation.url] });
  assert.equal(reply().status, 'reconcile');
  w.tick();
  assert.equal(w.wait().out.events[0].type, 'owner-reply');
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.assignment, 'coordinator-refine');
  assert.deepEqual(w.get().comments, ['CSV.']);
});

test('a coordinator receives the owner reply before explicit re-refinement in the row checkout', () => {
  const w = multi();
  w.set(v => { v.kinds[LIB + '#41'] = 'Issue'; });
  const init = w.initWith([T41, { repo: LIB, issue: 41, title: 'Parser', deps: [] }],
    [...w.checkouts([EL7]), '--coordinator', 'codex', '--refine-owner', 'coordinator']);
  assert.equal(init.code, 0, init.text);
  assert.equal(w.cli('tick').code, 0);
  const wait = () => w.cli('wait', '--timeout', '0').out.events;
  assert.deepEqual(wait().map(e => [e.repo, e.detail.command]), [[REPO, '$dev-refine-issue 41'], [LIB, '$dev-refine-issue 41']]);
  assert.match(activeSummary(w.body()), /^- Refine: coordinator \(Codex\)$/m);
  const comment = (id, body) => ({ body, authorAssociation: 'OWNER', author: { login: LOGIN },
    url: `https://github.com/${LIB}/issues/41#issuecomment-${id}`, createdAt: `2026-11-19T11:0${id}:00Z` });
  w.set(v => { v.nodes[LIB + '#41'] = { ...PLAIN, comments: { totalCount: 2, nodes: [
    comment(1, '<!-- dev-batch:owner issue=41 -->\nChoose a format.'), comment(2, 'Use plain text.'),
  ] } }; });
  assert.equal(w.cli('tick').code, 0);
  assert.deepEqual(w.ledger().rows.map(r => [r.status, r.session]), [['refining', null], ['owner', null]]);
  assert.equal(w.cli('tick').code, 0);
  assert.deepEqual(wait().map(e => [e.repo, e.type]), [[LIB, 'owner-reply']]);
  assert.deepEqual(lines(w.file('events.jsonl')).filter(e => e.type.startsWith('owner-')).map(e => e.type), ['owner-question', 'owner-reply']);
  const launch = () => w.cli('launch', '--task', LIB + '#41', '--stage', 'refine');
  assert.equal(launch().out.assignment, 'coordinator-refine');
  assert.equal(launch().out.assignment, 'coordinator-refine');
  assert.deepEqual(wait().map(e => [e.repo, e.task]), [[LIB, 41]]);
  assert.deepEqual(w.calls('claude', '--bg'), []);
});

test('launch refuses a closed issue and launches nothing (NB1 follow-up)', () => {
  const w = world();
  w.init();
  w.set((v) => { v.node = { ...v.node, state: 'CLOSED', stateReason: 'NOT_PLANNED' }; });
  const r = w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.deepEqual([r.code, r.out?.error], [1, 'issue-closed'], r.text);
  assert.deepEqual(w.calls('claude', '--bg'), []);
});

test('#265 AC-3 case 3 launch --stage refine retries past the old ready verdict', () => {
  const w = world();
  const init = w.init();
  assert.equal(init.code, 0, init.text);
  saveJson(w.file('sessions.json'), [{ name: 'er-i41r', stage: 'refine', issue: 41, attempt: 1, account: 'A1',
    startedAt: '2026-01-01T09:00:00Z', endedAt: '2026-01-01T11:01:00Z', state: 'stopped' }]);
  w.set(v => { v.node = refinedNode(REPO, 41); v.node.closedByPullRequestsReferences.nodes = []; });
  const launch = w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.equal(launch.out?.launched, 'er-i41r2', launch.text);
  w.set(v => { v.agents[w.accts[0].dir] = [{ name: 'er-i41r2', id: 'c0ffee01', state: 'done', cwd: w.checkout }]; });
  const tick = w.cli('tick');
  assert.equal(tick.code, 0, tick.text);
  assert.deepEqual(tick.out.launched, ['er-i41r3']);
  assert.equal(json(w.file('sessions.json')).at(-1).attempt, 2);
  assert.equal(w.ledger().rows[0].status, 'refining');
});

test('launch replaces a stuck unknown session record and relaunches the stage', () => {
  const w = world();
  w.init();
  w.cli('pause');
  writeFileSync(w.file('sessions.json'), JSON.stringify([{ name: 'er-i41r', stage: 'refine', issue: 41, pr: null, attempt: 1, account: null, id: null,
    sessionId: null, startedAt: '2026-11-19T09:00:00.000Z', endedAt: null, state: 'unknown' }]));
  const r = w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.equal(r.code, 0, r.text);
  assert.equal(r.out.launched, 'er-i41r2');
  // The stuck record is retired, not deleted, so its name stays taken.
  assert.deepEqual(json(w.file('sessions.json')).map((x) => [x.name, x.state, x.account]), [['er-i41r', 'stopped', null], ['er-i41r2', 'working', 'A1']]);
  // R9: the new session was recorded before `claude --bg` ran.
  assert.deepEqual(json(join(w.root, 'world.json.launch')).map((x) => [x.name, x.state]), [['er-i41r', 'unknown'], ['er-i41r2', 'working']]);
  const [launch] = w.calls('claude', '--bg');
  assert.equal(launch.env.CLAUDE_CONFIG_DIR, w.accts[0].dir);
  assert.deepEqual(launch.argv.slice(0, -2), ['--bg', '--name', 'er-i41r2', '--model', 'opus', '--effort', 'xhigh',
    '--autocompact', '320k', '--permission-mode', 'auto', '--remote-control', 'er-i41r2', '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}', '--append-system-prompt']);
  assert.ok(launch.argv.at(-2).includes(AUTH));
  assert.match(launch.argv.at(-2), /dev-batch:verdict issue=41/);
  assert.match(launch.argv.at(-1), /^\/dev-refine-issue 41\n/);
  assert.equal(launch.cwd, w.checkout); // I9: wherever the command was run from
  assert.deepEqual([w.ledger().rows[0].status, w.ledger().rows[0].session], ['refining', 'er-i41r2']);
  assert.equal(w.cli('launch', '--task', '42', '--stage', 'review').out.error, 'no-pr');
});

function failedCoordinatorMerge(otherRepo = false, task = '41') {
  const w = multi({ accounts: ['A1', 'A2'] });
  const init = otherRepo ? w.initWith([T41, { ...EL7, deps: [] }]) : w.initWith([T41, { issue: 42, title: 'Import', deps: [] }], [], AUTH);
  assert.equal(init.code, 0, init.text);
  w.set(v => {
    v.prs = {};
    for (const [repo, issue] of [[REPO, 41], otherRepo ? [LIB, 7] : [REPO, 42]]) {
      const node = v.nodes[`${repo}#${issue}`] = refinedNode(repo, issue);
      const [pr] = node.closedByPullRequestsReferences.nodes;
      pr.number = issue === 41 ? 50 : 51;
      v.prs[`${repo}#${pr.number}`] = pr;
      const commit = `https://github.com/${repo}/commit/`;
      pr.comments.nodes.push(decisionComment(1500, `<!-- dev-review-pr: RUN1 round=1 phase=final-review -->\nReviewed head: [x](${commit}${pr.headRefOid})\nBase: [y](${commit}${'b'.repeat(40)})\nVerdict: approval-eligible`));
    }
    v.launchFails = true;
  });
  const failed = w.cli('launch', '--task', task, '--stage', 'merge');
  assert.equal(failed.out?.error, 'launch-failed', failed.text);
  const [call] = w.calls('claude', '--bg');
  assert.equal(call.env.CLAUDE_CONFIG_DIR, w.accts[0].dir);
  assert.equal(call.argv[call.argv.indexOf('--name') + 1], task === '41' ? 'er-pr50m' : 'el-pr51m');
  w.set(v => { v.launchFails = false; v.agentsFail = [w.accts[0].dir]; });
  return w;
}

const earlierMerge = '2026-01-02T09:00:00.000Z';

function manualMerge({ library = false, issue = 41, state = 'limited' } = {}) {
  const w = multi({ accounts: ['A1', 'A2'] });
  const repo = library ? LIB : REPO;
  const name = library ? 'el-pr50m' : 'er-pr50m';
  if (library) w.set(v => { v.kinds[`${LIB}#41`] = 'Issue'; });
  const init = library ? w.initWith([{ ...T41, repo }]) : w.init();
  assert.equal(init.code, 0, init.text);
  w.set(v => {
    const node = v.nodes[`${repo}#41`] = refinedNode(repo, 41);
    const [pr] = node.closedByPullRequestsReferences.nodes;
    v.prs = { [`${repo}#50`]: pr };
    const commit = `https://github.com/${repo}/commit/`;
    pr.comments.nodes.push(decisionComment(1500, `<!-- dev-review-pr: RUN1 round=1 phase=final-review -->\nReviewed head: [x](${commit}${pr.headRefOid})\nBase: [y](${commit}${'b'.repeat(40)})\nVerdict: approval-eligible`, repo));
  });
  const lock = join(w.env.XDG_STATE_HOME, 'dev-batch', repo, 'merge.lock');
  mkdirSync(dirname(lock), { recursive: true });
  if (issue) saveJson(lock, { key: 'i40', ...(library && { home: REPO }), issue, at: earlierMerge, id: 'prior' });
  if (issue === 42) saveJson(w.file('loop.json'), { failedMerges: [
    { issue, pr: 51, name: 'er-pr51m', account: 'A1', startedAt: earlierMerge },
  ] });
  if (state) saveJson(w.file('sessions.json'), [
    { name, stage: 'merge', issue: 41, ...(library && { repo }), pr: 50, attempt: 1, account: 'A1', id: 'c0ffee50', startedAt: earlierMerge, state },
  ]);
  const launch = () => w.cli('launch', '--task', library ? `${LIB}#41` : '41', '--stage', 'merge');
  return { w, lock, name, launch };
}

for (const [n, library, issue] of [[1, false, 41], [1, true, 41], [2, false, 42]]) {
  test(`#308 AC-3 case ${n} preserve the ${library ? 'library' : 'source'} lock on ${issue} until the stop succeeds`, () => {
    const { w, lock, name, launch } = manualMerge({ library, issue });
    const before = readFileSync(lock, 'utf8');
    w.set(v => { v.stopFails = true; });
    assert.equal(launch().out.error, 'stop-failed');
    assert.deepEqual(w.calls('claude', '--bg'), []);
    assert.equal(readFileSync(lock, 'utf8'), before);
    w.set(v => { v.stopFails = false; });
    assert.equal(launch().out.launched, name + '2');
    assert.equal(json(lock).issue, 41);
    assert.equal(json(lock).at, json(w.file('sessions.json')).at(-1).startedAt);
    assert.notEqual(json(lock).at, earlierMerge);
  });
}

test('#308 AC-3 retain a fresh lock when the limited worker cannot be stopped', () => {
  const { w, lock, launch } = manualMerge({ issue: null });
  w.set(v => { v.stopFails = true; });
  assert.equal(launch().out.error, 'stop-failed');
  assert.deepEqual(w.calls('claude', '--bg'), []);
  const held = json(lock);
  assert.deepEqual([held.key, held.issue], ['i40', 41]);
});

for (const race of ['busy guard', 'different holder']) {
  test(`#308 AC-3 case 3 refuse renewal after the stop (${race})`, () => {
    const { w, lock, launch } = manualMerge();
    const other = { key: 'i99', issue: 7, at: earlierMerge, id: 'other' };
    const busy = race === 'busy guard';
    const expected = busy ? json(lock) : other;
    w.set(v => { v.duringStop = { path: busy ? lock + '.guard' : lock, text: busy ? '' : JSON.stringify(other) }; });
    stubBin(join(w.root, 'bin'), 'claude', CLAUDE + "\nif (argv[0] === 'stop') fs.writeFileSync(w.duringStop.path, w.duringStop.text);");
    const result = launch();
    assert.deepEqual([result.code, result.out?.error], [1, 'merge-lock-held'], result.text);
    assert.deepEqual(w.calls('claude', '--bg'), []);
    assert.deepEqual(json(lock), expected);
    assert.deepEqual(json(w.file('sessions.json')).map(r => [r.name, r.state]), [['er-pr50m', 'stopped']]);
  });
}

// Leave the fake CLI available for account checks and any stop. Disable it just before launch.
function cannotStartMerge(w, launch, limited) {
  const bin = join(w.root, 'bin');
  if (limited) stubBin(bin, 'claude', CLAUDE + "\nif (argv[0] === 'stop') fs.chmodSync(w.disableLauncher, 0o644);");
  else stubBin(bin, 'gh', GH + "\nif (argv[1] === '--paginate') fs.chmodSync(w.disableLauncher, 0o644);");
  const failed = preventSpawn(w, launch);
  assert.deepEqual([failed.code, failed.out?.error], [1, 'launch-failed'], failed.text);
  assert.deepEqual(w.calls('claude', '--bg'), []);
}

for (const [state, library] of [['limited', false], ['stopped', false], ['limited', true]]) {
  test(`#308 AC-3 case 4 restore the earlier lock time on a certain non-start (${library ? 'library, ' : ''}${state})`, () => {
    const { w, lock, launch } = manualMerge({ library, state });
    cannotStartMerge(w, launch, state === 'limited');
    const restored = json(lock);
    assert.deepEqual([restored.issue, restored.at], [41, earlierMerge]);
    assert.ok(restored.id && restored.id !== 'prior');
    if (library) assert.equal(existsSync(join(dirname(w.dir), 'merge.lock')), false);
    assert.equal(json(w.file('sessions.json'))[0].state, 'stopped');
  });
}

for (const library of [false, true]) {
  for (const [folder, type] of [['pending', 'session-blocked'], ['delivered', 'stall']]) {
    test(`#308 AC-3 case 5 skip the ${library ? 'library' : 'source'} name reported by ${folder}/${type}`, () => {
      const { w, name, launch } = manualMerge({ library, issue: null, state: null });
      queueJudgment(w.dir, { type, stage: 'merge', task: 41, ...(library && { repo: LIB }), session: name, account: 'A1' }, 1000, 'merge.json');
      if (folder === 'delivered') {
        mkdirSync(w.file(folder), { recursive: true });
        fs.renameSync(w.file('pending/merge.json'), w.file('delivered/merge.json'));
      }
      assert.equal(launch().out.launched, name + '2');
    });
  }
}

test('#308 AC-3 case 6 a certain non-start releases a fresh lock', () => {
  const { w, lock, launch } = manualMerge({ issue: null, state: null });
  cannotStartMerge(w, launch, false);
  assert.equal(existsSync(lock), false);
});

test('#308 AC-3 case 6 a certain non-start releases a claim taken from an expired launch', () => {
  const { w, lock, launch } = manualMerge({ issue: 42 });
  cannotStartMerge(w, launch, true);
  assert.equal(existsSync(lock), false);
});

test('#308 AC-3 case 7 a possible start retains the renewed lock', () => {
  const { w, lock, launch } = manualMerge();
  w.set(v => { v.launchFails = true; });
  assert.equal(launch().out.error, 'launch-failed');
  assert.equal(json(w.file('sessions.json'))[0].state, 'stopped');
  const [merge] = json(w.file('loop.json')).failedMerges;
  assert.equal(merge.name, 'er-pr50m2');
  assert.deepEqual([json(lock).issue, json(lock).at], [41, merge.startedAt]);
  assert.notEqual(json(lock).at, earlierMerge);
});

function listedCoordinatorMerge(state, elsewhere = false) {
  const w = failedCoordinatorMerge();
  w.set(v => {
    v.agentsFail = [];
    v.agents[w.accts[0].dir] = [{ id: 'c0ffee50', name: 'er-pr50m', state, cwd: elsewhere ? w.lib : w.checkout }];
  });
  return w;
}

for (const [n, name, state, account, elsewhere, unreadable] of [
  [1, 'er-pr50m2', 'working', 0],
  [1, 'er-pr50m2', 'blocked', 0],
  [1, 'er-pr50m2', 'working', 1],
  [1, 'er-pr70m', 'working', 0],
  [2, 'er-pr50m2', 'done', 0],
  [2, 'er-pr50m2', 'working', 0, true],
  [2, 'er-pr50', 'working', 0],
  [2, 'er-pr50m2', 'done', 0, false, true],
]) {
  test(`#302 AC-5 case ${n} manual takeover with ${name} ${state} on A${account + 1}${elsewhere ? ' elsewhere' : ''}${unreadable ? ' and A2 unreadable' : ''}`, () => {
    const w = listedCoordinatorMerge('done');
    if (unreadable) w.set(v => { v.agentsFail = [w.accts[1].dir]; });
    w.set(v => {
      (v.agents[w.accts[account].dir] ??= []).push({ id: 'c0ffee52', name, state, cwd: elsewhere ? w.lib : w.checkout });
    });
    const lock = join(dirname(w.dir), 'merge.lock');
    const before = json(lock);
    assert.equal(before.issue, 41);
    const result = w.cli('launch', '--task', '42', '--stage', 'merge');
    if (n === 1) {
      assert.deepEqual([result.code, result.out?.error], [1, 'merge-lock-held'], result.text);
      assert.equal(w.calls('claude', '--bg').length, 1); // Only the original failed launch.
      assert.deepEqual(json(lock), before);
    } else {
      assert.deepEqual([result.code, result.out?.launched], [0, 'er-pr51m'], result.text);
      assert.equal(json(lock).issue, 42);
    }
  });
}

for (const [n, name, state, account, elsewhere] of [
  [1, 'er-pr50m2', 'working', 0],
  [1, 'er-pr50m2', 'blocked', 0],
  [1, 'er-pr50m2', 'working', 1],
  [1, 'er-pr70m', 'working', 0],
  [2, 'er-pr50m2', 'working', 0],
  [2, 'er-pr50m2', 'blocked', 0],
  [2, 'er-pr70m', 'working', 0],
  [3, 'er-pr50m2', 'done', 0],
  [3, 'er-pr50m2', 'working', 0, true],
  [3, 'er-pr50', 'working', 0],
]) {
  test(`#304 AC-5 case ${n} manual merge with ${name} ${state} on A${account + 1}${elsewhere ? ' elsewhere' : ''}`, () => {
    const w = listedCoordinatorMerge('done');
    // Keep the two approved PRs but forget the failed launch and, except in case 1, its lock.
    const stateFile = w.file('loop.json');
    saveJson(stateFile, { ...json(stateFile), failedMerges: [] });
    const lock = join(dirname(w.dir), 'merge.lock');
    if (n !== 1) rmSync(lock);
    const before = existsSync(lock) && json(lock);
    w.set(v => {
      v.agents[w.accts[account].dir] = [{ id: 'c0ffee52', name, state, cwd: elsewhere ? w.lib : w.checkout }];
    });
    const result = w.cli('launch', '--task', n === 1 ? '41' : '42', '--stage', 'merge');
    if (n === 3) {
      assert.deepEqual([result.code, result.out?.launched], [0, 'er-pr51m'], result.text);
      assert.equal(json(lock).issue, 42);
    } else {
      assert.deepEqual([result.code, result.out?.error], [1, 'session-working'], result.text);
      for (const field of [name, state, w.accts[account].alias]) assert.ok(result.out.detail.includes(field), result.text);
      assert.equal(w.calls('claude', '--bg').length, 1); // Only the fixture's failed launch.
      assert.deepEqual(existsSync(lock) && json(lock), before);
    }
  });
}

test('#304 AC-5 a manual library merge checks listings even if another batch releases its lock', () => {
  const w = failedCoordinatorMerge(true);
  const lock = join(w.env.XDG_STATE_HOME, 'dev-batch', LIB, 'merge.lock');
  mkdirSync(dirname(lock), { recursive: true });
  const held = { key: 'i99', issue: 41, id: 'other' };
  saveJson(lock, held);
  w.set(v => {
    v.agentsFail = [];
    v.releaseDuringListing = lock;
    v.agents[w.accts[0].dir] = [{ id: 'c0ffee70', name: 'el-pr70m', state: 'working', cwd: w.lib }];
  });
  const launch = () => w.cli('launch', '--task', `${LIB}#7`, '--stage', 'merge');
  const refused = launch();
  assert.deepEqual([refused.code, refused.out?.error], [1, 'merge-lock-held'], refused.text);
  assert.deepEqual(refused.out.lock, held);
  assert.equal(existsSync(lock), false);
  assert.equal(w.calls('claude', '--bg').length, 1);
  saveJson(lock, held);
  w.set(v => { v.releaseDuringListing = lock; v.agents[w.accts[0].dir] = []; });
  const retry = launch();
  assert.deepEqual([retry.code, retry.out?.launched], [0, 'el-pr51m'], retry.text);
  assert.equal(json(lock).issue, 7);
});

test('#302 AC-5 a library launch checks the library checkout and session prefix', () => {
  const w = failedCoordinatorMerge(true);
  const st = json(w.file('loop.json'));
  st.failedMerges.push({ ...st.failedMerges[0], repo: LIB, name: 'el-pr50m' });
  saveJson(w.file('loop.json'), st);
  const lock = join(w.env.XDG_STATE_HOME, 'dev-batch', LIB, 'merge.lock');
  mkdirSync(dirname(lock), { recursive: true });
  const held = { key: 'i40', home: REPO, issue: 41, id: 'held' };
  saveJson(lock, held);
  w.set(v => {
    v.agentsFail = [];
    v.agents[w.accts[0].dir] = [
      { id: 'c0ffee50', name: 'el-pr50m', state: 'done', cwd: w.lib },
      { id: 'c0ffee52', name: 'el-pr50m2', state: 'working', cwd: w.lib },
      { id: 'c0ffee70', name: 'el-pr70m', state: 'working', cwd: w.checkout },
    ];
  });
  const launch = () => w.cli('launch', '--task', `${LIB}#7`, '--stage', 'merge');
  const refused = launch();
  assert.deepEqual([refused.code, refused.out?.error], [1, 'merge-lock-held'], refused.text);
  assert.deepEqual(refused.out.lock, held);
  assert.deepEqual(json(lock), held);
  assert.equal(w.calls('claude', '--bg').length, 1);
  w.set(v => { v.agents[w.accts[0].dir][1].name = 'er-pr50m2'; });
  const retry = launch();
  assert.deepEqual([retry.code, retry.out?.launched], [0, 'el-pr51m'], retry.text);
  assert.equal(json(lock).issue, 7);
});

test('#300 AC-2 case 2 a failed manual launch keeps the lock', () => {
  const w = world();
  assert.equal(w.init().code, 0);
  w.set(v => { v.node = refinedNode(REPO, 41); v.launchFails = true; });
  const result = w.cli('launch', '--task', '41', '--stage', 'merge');
  assert.deepEqual([result.code, result.out?.error], [1, 'launch-failed'], result.text);
  assert.deepEqual(json(w.file('loop.json')).failedMerges.map(x => x.name), ['er-pr50m']);
  assert.equal(json(join(dirname(w.dir), 'merge.lock')).issue, 41);
});

function ageFailedMerge(w, seconds) {
  const st = json(w.file('loop.json'));
  st.failedMerges[0].startedAt = new Date(Date.now() - seconds * 1000).toISOString();
  saveJson(w.file('loop.json'), st);
  return new Date(Date.parse(st.failedMerges[0].startedAt) + 120_000).toISOString();
}

test('#300 AC-2 case 3 a manual launch that cannot start leaves no lock or wait', () => {
  const { w, pick } = reviewInterview('merge');
  assert.equal(preventSpawn(w, pick).retryable, true);
  assert.equal(existsSync(join(dirname(w.dir), 'merge.lock')), false);
  assert.deepEqual(json(w.file('loop.json')).failedMerges ?? [], []);
});

test('#300 AC-2 case 5 manual merge takes over a finished launch before another tick', () => {
  const w = listedCoordinatorMerge('done');
  const lock = join(dirname(w.dir), 'merge.lock');
  assert.equal(json(lock).issue, 41);
  const result = w.cli('launch', '--task', '42', '--stage', 'merge');
  assert.equal(result.out?.launched, 'er-pr51m', result.text);
  assert.equal(json(lock).issue, 42);
});

test('#300 AC-2 a manual merge cannot replace a lock renewed during the listing', () => {
  const w = listedCoordinatorMerge('done');
  const lock = join(dirname(w.dir), 'merge.lock');
  const renewed = { ...json(lock), id: 'renewed' };
  w.set(v => { v.duringListing = { path: lock, text: JSON.stringify(renewed) }; });
  const result = w.cli('launch', '--task', '42', '--stage', 'merge');
  assert.deepEqual([result.code, result.out?.error], [1, 'merge-lock-held'], result.text);
  assert.deepEqual(json(lock), renewed);
  assert.equal(w.calls('claude', '--bg').length, 1);
});

for (const [owner, key, issue] of [['another issue', 'i40', 42], ['another batch on the same issue', 'i99', 41]]) {
  test(`#300 AC-2 manual merge protects the lock of ${owner} after a failed launch ends`, () => {
    const w = listedCoordinatorMerge('done');
    const lock = join(dirname(w.dir), 'merge.lock');
    const held = { key, issue, id: 'other' };
    saveJson(lock, held);
    const result = w.cli('launch', '--task', '41', '--stage', 'merge');
    assert.deepEqual([result.code, result.out?.error], [1, 'merge-lock-held'], result.text);
    assert.deepEqual(json(lock), held);
    assert.equal(w.calls('claude', '--bg').length, 1);
  });
}

test('#300 AC-2 manual merge protects a running merge on the same issue only in its own repository', () => {
  const w = failedCoordinatorMerge(true);
  w.set(v => { v.agentsFail = []; });
  const st = json(w.file('loop.json'));
  const ended = { ...st.failedMerges[0], repo: LIB, name: 'el-pr50m', startedAt: new Date(0).toISOString() };
  saveJson(w.file('loop.json'), { ...st, failedMerges: [...st.failedMerges, ended] });
  const lock = join(w.env.XDG_STATE_HOME, 'dev-batch', LIB, 'merge.lock');
  mkdirSync(dirname(lock), { recursive: true });
  const held = { key: 'i40', home: REPO, issue: 41, id: 'held' };
  saveJson(lock, held);
  const worker = { repo: LIB, issue: 41, pr: 50, name: 'el-pr50m2', stage: 'merge', account: 'A1', state: 'working' };
  saveJson(w.file('sessions.json'), [worker]);
  const launch = () => w.cli('launch', '--task', `${LIB}#7`, '--stage', 'merge');
  const result = launch();
  assert.deepEqual([result.code, result.out?.error], [1, 'merge-lock-held'], result.text);
  assert.deepEqual(json(lock), held);
  assert.equal(w.calls('claude', '--bg').length, 1);
  saveJson(w.file('sessions.json'), [{ ...worker, repo: REPO, name: 'er-pr50m2' }]);
  const retry = launch();
  assert.equal(retry.out?.launched, 'el-pr51m', retry.text);
});

for (const [task, seconds, elsewhere] of [['42', 30, false], ['41', 90, false], ['42', 90, true]]) {
  test(`#300 AC-4 case 2 manual merge of ${task} waits at ${seconds}s (elsewhere=${elsewhere})`, () => {
    const w = listedCoordinatorMerge('working', elsewhere);
    if (!elsewhere) w.set(v => { v.agents[w.accts[0].dir] = []; });
    const retry = ageFailedMerge(w, seconds);
    const result = w.cli('launch', '--task', task, '--stage', 'merge');
    assert.deepEqual([result.code, result.out?.error], [1, 'session-unknown'], result.text);
    assert.match(result.out.detail, /er-pr50m.*A1/);
    assert.ok(result.out.detail.includes(retry), result.text);
    assert.equal(w.calls('claude', '--bg').length, 1);
    assert.equal(json(join(dirname(w.dir), 'merge.lock')).issue, 41);
  });
}

function adoptedBlockedMerge() {
  const w = listedCoordinatorMerge('blocked');
  const tick = w.cli('tick');
  assert.equal(tick.code, 0, tick.text);
  const [worker] = json(w.file('sessions.json'));
  assert.deepEqual([worker.name, worker.state], ['er-pr50m', 'blocked']);
  return w;
}

test('#300 AC-6 case 1 manual merge refuses a recorded blocked worker', () => {
  const w = adoptedBlockedMerge();
  const lock = join(dirname(w.dir), 'merge.lock');
  const before = [json(w.file('sessions.json')), json(lock)];
  const result = w.cli('launch', '--task', '41', '--stage', 'merge');
  assert.deepEqual([result.code, result.out?.error], [1, 'session-working'], result.text);
  assert.match(result.out.detail, /er-pr50m/);
  assert.equal(w.calls('claude', '--bg').length, 1);
  assert.deepEqual([json(w.file('sessions.json')), json(lock)], before);
});

for (const [n, state] of [[2, 'stopped'], [3, 'limited']]) {
  test(`#300 AC-6 case ${n} manual merge replaces a ${state} worker`, () => {
    const w = adoptedBlockedMerge();
    if (state === 'stopped') {
      w.set(v => {
        v.agents[w.accts[0].dir][0].state = 'stopped';
        v.nodes[`${REPO}#42`].labels = { totalCount: 1, nodes: [{ name: 'hold' }] };
      });
      const tick = w.cli('tick');
      assert.deepEqual(tick.out?.launched, [], tick.text);
      assert.equal(json(w.file('sessions.json'))[0].state, 'stopped');
    } else {
      const records = json(w.file('sessions.json'));
      records[0].state = 'limited';
      saveJson(w.file('sessions.json'), records);
      w.set(v => { v.afterStop = 'stopped'; });
    }
    const result = w.cli('launch', '--task', '41', '--stage', 'merge');
    assert.deepEqual([result.code, result.out?.launched], [0, 'er-pr50m2'], result.text);
  });
}

for (const [n, task] of [[1, '42'], [2, '41']]) {
  for (const state of ['working', 'blocked']) {
    test(`#298 AC-2 case ${n} manual merge of task ${task} waits for ${state} er-pr50m`, () => {
      const w = listedCoordinatorMerge(state);
      const result = w.cli('launch', '--task', task, '--stage', 'merge');
      assert.deepEqual([result.code, result.out?.error], [1, 'session-working'], result.text);
      assert.match(result.out.detail, /er-pr50m.*A1/);
      assert.equal(w.calls('claude', '--bg').length, 1); // Only the failed launch.
      const lock = join(dirname(w.dir), 'merge.lock');
      assert.ok(!existsSync(lock) || json(lock).issue !== 42);
    });
  }
}

test('#298 AC-2 case 2 in v=2 a manual retry waits for el-pr51m in the second checkout', () => {
  const task = `${LIB}#7`;
  const w = failedCoordinatorMerge(true, task);
  w.set(v => {
    v.agentsFail = [];
    v.agents[w.accts[0].dir] = [{ id: 'c0ffee51', name: 'el-pr51m', state: 'working', cwd: w.lib }];
  });
  const result = w.cli('launch', '--task', task, '--stage', 'merge');
  assert.deepEqual([result.code, result.out?.error], [1, 'session-working'], result.text);
  assert.match(result.out.detail, /el-pr51m.*A1/);
  assert.equal(w.calls('claude', '--bg').length, 1);
});

for (const where of ['done', 'another checkout', 'not listed']) {
  test(`#298 AC-2 case 3 manual merge proceeds with er-pr50m ${where}`, () => {
    const w = listedCoordinatorMerge(where === 'done' ? 'done' : 'working', where === 'another checkout');
    if (where === 'not listed') w.set(v => { v.agents[w.accts[0].dir] = []; });
    if (where !== 'done') ageFailedMerge(w, 120);
    const result = w.cli('launch', '--task', '42', '--stage', 'merge');
    assert.equal(result.out?.launched, 'er-pr51m', result.text);
  });
}

test('#298 AC-2 case 4 the lock refuses the manual merge after adoption', () => {
  const w = listedCoordinatorMerge('working');
  const tick = w.cli('tick');
  assert.equal(tick.code, 0, tick.text);
  assert.equal(w.ledger().rows[0].session, 'er-pr50m');
  const result = w.cli('launch', '--task', '42', '--stage', 'merge');
  assert.deepEqual([result.code, result.out?.error], [1, 'merge-lock-held'], result.text);
  assert.equal(w.calls('claude', '--bg').length, 1);
});

test('#298 AC-2 case 1 manual merge waits even after the remembered row is deleted', () => {
  const w = listedCoordinatorMerge('working');
  w.set(v => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/^\| 1 \| .*\n/m, ''); });
  const tick = w.cli('tick');
  assert.equal(tick.code, 0, tick.text);
  assert.equal(w.ledger().rows[0].status, 'removed');
  const loop = json(w.file('loop.json')), earlier = { ...loop.failedMerges[0], issue: 43, pr: 52, name: 'er-pr52m' };
  saveJson(w.file('loop.json'), { ...loop, failedMerges: [earlier, ...loop.failedMerges] });
  const result = w.cli('launch', '--task', '42', '--stage', 'merge');
  assert.deepEqual([result.code, result.out?.error], [1, 'session-working'], result.text);
  assert.match(result.out.detail, /er-pr50m.*A1/);
  assert.equal(w.calls('claude', '--bg').length, 1);
});

test('#296 AC-3 case 5 a failed coordinator merge on unreadable A1 stops both merges', () => {
  const w = failedCoordinatorMerge();
  for (let i = 0; i < 2; i++) {
    const tick = w.cli('tick');
    assert.equal(tick.code, 0, tick.text);
    assert.equal(tick.out.githubDown, undefined, tick.text);
    assert.deepEqual(tick.out.launched, []);
    const wait = w.cli('wait', '--timeout', '0');
    assert.equal(wait.code, i ? 3 : 0, wait.text);
    if (!i) assert.deepEqual(wait.out.events.map(e => [e.type, e.task, e.session, e.account]), [['session-unknown', 41, 'er-pr50m', 'A1']]);
  }
  assert.equal(w.calls('claude', '--bg').length, 1);
});

test('#296 AC-3 case 6 the coordinator retries on A2 under a fresh name and ends the wait', () => {
  const w = failedCoordinatorMerge();
  const retry = w.cli('launch', '--task', '41', '--stage', 'merge');
  assert.equal(retry.code, 0, retry.text);
  assert.deepEqual([retry.out.launched, retry.out.account], ['er-pr50m2', 'A2']);
  assert.ok(!lines(w.file('events.jsonl')).some(e => e.type === 'session-unknown'));
});

test('#296 AC-3 a manual launch for a different PR waits only while A1 is unreadable', () => {
  const w = failedCoordinatorMerge();
  const other = w.cli('launch', '--task', '42', '--stage', 'merge');
  assert.equal(other.out?.error, 'session-unknown', other.text);
  assert.equal(w.calls('claude', '--bg').length, 1);
  w.set(v => { v.agentsFail = []; });
  ageFailedMerge(w, 120);
  const readable = w.cli('launch', '--task', '42', '--stage', 'merge');
  assert.equal(readable.out?.launched, 'er-pr51m', readable.text);
});

for (const [limit, stage, name] of [
  ['another repository', 'merge', 'el-pr51m'], ['a departed account', 'merge', 'er-pr51m'], ['another stage', 'review', 'er-pr51'],
]) {
  test(`#296 AC-3 a manual launch is free of the merge wait for ${limit}`, () => {
    const otherRepo = limit === 'another repository';
    const w = failedCoordinatorMerge(otherRepo);
    if (limit === 'a departed account') {
      const settings = json(w.file('settings.json'));
      settings.accounts.shift();
      saveJson(w.file('settings.json'), settings);
    }
    if (stage === 'review') reviewSnapshot(w.accts[1].dir, 10, 10);
    const result = w.cli('launch', '--task', otherRepo ? `${LIB}#7` : '42', '--stage', stage);
    assert.equal(result.out?.launched, name, result.text);
  });
}

test('#296 AC-3 a failed manual review creates no merge wait', () => {
  const w = world();
  assert.equal(w.init().code, 0);
  reviewSnapshot(w.accts[0].dir, 10, 10);
  w.set(v => { v.node = refinedNode(REPO, 41); v.launchFails = true; });
  const result = w.cli('launch', '--task', '41', '--stage', 'review');
  assert.equal(result.out?.error, 'launch-failed', result.text);
  const state = w.file('loop.json');
  assert.ok(!existsSync(state) || !json(state).failedMerges?.length);
});

test('#296 AC-3 a manual merge that could not start creates no merge wait', () => {
  const { w, pick } = reviewInterview('merge');
  assert.equal(preventSpawn(w, pick).retryable, true);
  assert.deepEqual(json(w.file('loop.json')).failedMerges ?? [], []);
});

test('#296 AC-3 a tick frees manual launches after the removed row’s PR merges', () => {
  const w = failedCoordinatorMerge();
  w.set(v => {
    v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/^\| 1 \| .*\n/m, '');
    v.nodes[`${REPO}#42`].labels = { totalCount: 1, nodes: [{ name: 'hold' }] };
    Object.assign(v.prs[`${REPO}#50`], { state: 'MERGED', merged: true });
  });
  const tick = w.cli('tick');
  assert.equal(tick.out.githubDown, undefined, tick.text);
  assert.equal(w.ledger().rows[0].status, 'removed');
  w.set(v => { v.nodes[`${REPO}#42`].labels = PLAIN.labels; });
  const result = w.cli('launch', '--task', '42', '--stage', 'merge');
  assert.equal(result.out?.launched, 'er-pr51m', result.text);
});

test('a merge launch claims the merge lock as the loop does: renews its own, refused while another batch holds it (R9)', () => {
  const w = world();
  w.init();
  w.cli('pause');
  const l = parseLedger(readFileSync(w.file('ledger.last.md'), 'utf8')).ledger;
  w.set((v) => { v.node = refinedNode(REPO, 41); });
  l.rows[0].pr = 50;
  writeFileSync(w.file('ledger.last.md'), renderLedger(l));
  const lock = join(dirname(w.dir), 'merge.lock');
  writeFileSync(lock, JSON.stringify({ key: 'i99', issue: 7, at: '2026-11-19T09:00:00.000Z' }));
  let r = w.cli('launch', '--task', '41', '--stage', 'merge');
  assert.deepEqual([r.code, r.out?.error, r.out?.lock?.key], [1, 'merge-lock-held', 'i99'], r.text);
  assert.deepEqual(w.calls('claude', '--bg'), []);
  const own = { key: 'i40', issue: 41, at: '2026-11-19T09:00:00.000Z' };
  writeFileSync(lock, JSON.stringify(own));
  r = w.cli('launch', '--task', '41', '--stage', 'merge');
  assert.equal(r.code, 0, r.text);
  const [{ argv }] = w.calls('claude', '--bg');
  assert.equal(argv[argv.indexOf('--autocompact') + 1], '320k');
  const atLaunch = json(join(w.root, 'world.json.lock'));
  assert.deepEqual([atLaunch.key, atLaunch.issue], ['i40', 41]);
  assert.notEqual(atLaunch.at, own.at); // renewed, so a reclaimer that read it before never removes it
  assert.ok(atLaunch.id);
});

test('launch stops the row\'s limited session before it launches, and refuses while that stop fails (§12, R9)', () => {
  const w = world();
  w.init();
  w.cli('pause');
  writeFileSync(w.file('sessions.json'), JSON.stringify([{ name: 'er-i41r', stage: 'refine', issue: 41, pr: null, attempt: 1, account: 'A1', id: 'er-i41r',
    sessionId: null, startedAt: '2026-11-19T09:00:00.000Z', endedAt: null, state: 'limited' }]));
  w.set((x) => { x.stopFails = true; });
  let r = w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.deepEqual([r.code, r.out?.error], [1, 'stop-failed'], r.text);
  assert.deepEqual(w.calls('claude', '--bg'), []);
  w.set((x) => { x.stopFails = false; });
  r = w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(w.calls('claude', 'stop').map((c) => c.argv[1]), ['er-i41r', 'er-i41r']);
  // Stopped before `claude --bg` ran, so it can never resume beside its replacement.
  assert.deepEqual(json(join(w.root, 'world.json.launch')).map((x) => [x.name, x.state]), [['er-i41r', 'stopped'], ['er-i41r2', 'working']]);
});

test('init validates and persists the configured first-party provider', () => {
  const w = world();
  w.env.DEV_BATCH_FIRST_PARTY_PROVIDER = 'windowed';
  w.set((x) => { x.providers = { [w.accts[0].dir]: 'keep' }; });
  const init = (value) => w.cli('init', '--src', '40', '--tasks', w.tasks([{ issue: 41, title: 'Task', deps: [] }]),
    '--settings', JSON.stringify({ first_party_provider: value }), '--authorization', AUTH);
  assert.equal(init({ provider: 'keep' }).code, 2);
  assert.equal(init('keep').code, 0);
  assert.equal(json(w.file('settings.json')).first_party_provider, 'keep');
  assert.equal(w.cli('status').out.account, 'A1');
  w.cli('config', 'first_party_provider=windowed');
  w.cli('pause');
  assert.equal(w.cli('tick').code, 0);
  assert.equal(w.cli('status').out.account, 'A1 metered');
});

test('explicit launch selects subscriptions first and reserves a metered slot across CLI calls', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.set((x) => { x.providers = { [w.accts[0].dir]: 'foundry', [w.accts[1].dir]: 'firstParty' }; });
  w.init();
  w.cli('pause');
  const launch = (issue) => w.cli('launch', '--task', String(issue), '--stage', 'refine').out;
  const snapshot = (dir, used_percentage) => writeFileSync(join(dir, 'dev-batch-usage.json'), JSON.stringify({ five_hour: { used_percentage } }));
  snapshot(w.accts[0].dir, 10); // old subscription window on the coordinator
  snapshot(w.accts[1].dir, 20);
  assert.equal(launch(41).account, 'A2');
  snapshot(w.accts[1].dir, 80);
  assert.equal(launch(42).account, 'A1');
  w.cli('config', 'cap=3');
  const records = json(w.file('sessions.json'));
  records[0].state = 'stopped';
  writeFileSync(w.file('sessions.json'), JSON.stringify(records));
  assert.equal(launch(41).error, 'no-account');
  assert.equal(w.calls('claude', '--bg').length, 2);
  records[1].state = 'stopped';
  writeFileSync(w.file('sessions.json'), JSON.stringify(records));
  assert.equal(launch(41).account, 'A1');
  assert.equal(w.calls('claude', '--bg').length, 3);
});

test('explicit launch respects a listed metered worker and reuses its slot after it stops', () => {
  const w = world();
  const dir = w.accts[0].dir;
  const worker = { id: '00000041', name: 'er-i41r', state: 'blocked', cwd: w.checkout };
  w.set((x) => { x.providers = { [dir]: 'vertex' }; x.agents[dir] = [worker]; });
  w.init();
  w.cli('pause');
  const launch = () => w.cli('launch', '--task', '42', '--stage', 'refine').out;
  assert.equal(launch().error, 'no-account');
  assert.equal(w.calls('claude', '--bg').length, 0);
  w.set((x) => { x.agents[dir][0].state = 'stopped'; });
  assert.equal(launch().account, 'A1');
  assert.equal(w.calls('claude', '--bg').length, 1);
});

test('AC-2 case 3: explicit Claude implement launch refuses a 4001-unit goal before claude --bg', () => {
  const w = world();
  const ready = refinedNode(REPO, 41);
  const original = ready.body.split('\n').find((line) => line.startsWith('/goal '));
  const line = original.padEnd('/goal '.length + 4001, 'x');
  ready.body = ready.body.replace(original, line);
  const condition = ready.body.split('\n').find((row) => row.startsWith('/goal ')).slice('/goal '.length).trim();
  assert.equal(condition.length, 4001);
  w.set((v) => { v.node = { ...ready, closedByPullRequestsReferences: { nodes: [] } }; });

  const init = w.init();
  assert.equal(init.code, 0, init.text);
  const result = w.cli('launch', '--task', '41', '--stage', 'implement');
  assert.deepEqual([result.code, result.out?.error], [1, 'launch-refused'], result.text);
  assert.match(result.out.detail, /\b4001\b/);
  assert.equal(w.calls('claude', '--bg').length, 0);
});

test('switching to Codex keeps a blocked metered implement worker until it stops', () => {
  const w = world();
  const dir = w.accts[0].dir;
  w.set((v) => {
    v.node = { ...refinedNode(REPO, 41), closedByPullRequestsReferences: { nodes: [] } };
    v.providers = { [dir]: 'vertex' };
  });
  assert.equal(w.init().code, 0);
  const launch = () => w.cli('launch', '--task', '41', '--stage', 'implement');
  assert.equal(launch().out.account, 'A1');
  const [worker] = json(w.file('sessions.json'));
  w.set((v) => { v.agents[dir] = [{ ...worker, cwd: w.checkout, state: 'blocked' }]; });
  assert.equal(w.cli('config', 'implement=codex').code, 0);
  assert.equal(w.cli('tick').code, 0);
  const refused = launch();
  assert.deepEqual([refused.code, refused.out.error], [1, 'session-working'], refused.text);
  assert.deepEqual(w.cli('status').out.sessions.map((r) => [r.name, r.account, r.state]), [[worker.name, 'A1 metered', 'blocked']]);
});

test('status and ledger identify a metered coordinator and preserve its scheduling alias', () => {
  for (const [provider, label] of [['custom-route', 'A1 metered'], ['firstParty', 'A1']]) {
    const w = world();
    w.set((x) => { x.providers = { [w.accts[0].dir]: provider }; });
    assert.equal(w.init('40', '--coordinator', 'claude', '--claude-account', 'A1').code, 0);
    assert.equal(w.cli('status').out.account, label);
    const line = w.body().split('\n').find((l) => l.startsWith('Active coordinator:'));
    const account = provider === 'firstParty' ? 'A1' : 'A1 (metered)';
    assert.equal(line, `Active coordinator: Claude · session unknown · Claude account ${account} · model unknown · effort unknown`);
    assert.ok(!line.includes('%'));
    w.cli('pause');
    assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.account, 'A1');
    assert.equal(w.cli('status').out.sessions.at(-1).account, label);
  }
});

test('#228 status reports stale subscription usage for an idle account until its snapshot is refreshed', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  const now = Date.UTC(2026, 10, 19, 10);
  const day = 86_400_000;
  const clock = join(w.root, 'clock.mjs');
  writeFileSync(clock, `Date.now = () => ${now};\n`);
  w.env.NODE_OPTIONS = `--import=${pathToFileURL(clock).href}`;
  delete w.env.CLAUDE_CONFIG_DIR; // Neither account hosts the coordinator.
  const init = w.init();
  assert.equal(init.code, 0, init.text);
  saveJson(w.file('loop.json'), { login: { A1: { apiProvider: 'firstParty' }, A2: { apiProvider: 'bedrock' } } });
  const snapshot = (account, at) => saveJson(join(account.dir, 'dev-batch-usage.json'), {
    at, five_hour: { used_percentage: 48, resets_at: now / 1000 - 2 }, seven_day: { used_percentage: 24, resets_at: now / 1000 - 1 },
  });
  const status = () => {
    const result = w.cli('status', '--batch', w.dir);
    assert.equal(result.code, 0, result.text);
    return result.out;
  };

  snapshot(w.accts[1], now - 8 * day);
  snapshot(w.accts[0], now - 7 * day - 1);
  const stale = status();
  assert.deepEqual(stale.sessions, []);
  assert.deepEqual(stale.warnings, ['A1 usage unknown (stale snapshot, over seven days old)']);
  assert.doesNotMatch(JSON.stringify(stale), /0%/);
  for (const at of [now, now - 7 * day, String(now - 8 * day), null]) {
    snapshot(w.accts[0], at);
    assert.deepEqual(status().warnings, [], `snapshot at ${at}`);
  }
});

test('launch keeps the cap and adds no second session to an account of unknown usage', () => {
  const w = world(); // A1 has no usage snapshot
  w.init(); // cap 2
  const rec = (name, issue) => ({ name, stage: 'refine', issue, pr: null, attempt: 1, account: 'A1', id: null, sessionId: null, startedAt: '2026-11-19T09:00:00.000Z', endedAt: null, state: 'working' });
  writeFileSync(w.file('sessions.json'), JSON.stringify([rec('er-i43r', 43)]));
  let r = w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.deepEqual([r.code, r.out?.error], [1, 'no-account'], r.text);
  writeFileSync(w.file('sessions.json'), JSON.stringify([rec('er-i43r', 43), rec('er-i44r', 44)]));
  r = w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.deepEqual([r.code, r.out?.error], [1, 'at-cap'], r.text);
  assert.deepEqual(w.calls('claude', '--bg'), []);
});

test('clear stops only idle sessions whose stage is finished, and binds an id-less record only in its checkout (C29)', () => {
  const w = world();
  w.init();
  const last = parseLedger(readFileSync(w.file('ledger.last.md'), 'utf8')).ledger;
  last.rows[0].status = 'implementing';
  last.rows[1].status = 'implementing'; // #42's refine is finished, but the idle er-i42r listed is another checkout's
  writeFileSync(w.file('ledger.last.md'), renderLedger(last));
  const rec = (name, stage, issue) => ({ name, stage, issue, pr: null, attempt: 1, account: 'A1', id: name, sessionId: null, startedAt: '2026-11-19T09:00:00.000Z', endedAt: null, state: 'done' });
  writeFileSync(w.file('sessions.json'), JSON.stringify([rec('er-i41r', 'refine', 41), rec('er-i41a', 'implement', 41), { ...rec('er-i42r', 'refine', 42), id: null }]));
  w.set((x) => { x.agents[w.accts[0].dir] = [['er-i41r', 'done'], ['er-i41a', 'working'], ['er-i42r', 'done'], ['er-i40c', 'done']].map(([name, state]) => ({ id: name, name, state, cwd: name === 'er-i42r' ? '/other' : w.checkout })); });
  const r = w.cli('clear');
  assert.deepEqual([r.code, r.out], [0, { stopped: 1 }]);
  assert.deepEqual(w.calls('claude', 'stop').map((c) => c.argv[1]), ['er-i41r']);
});

test('setup without --apply writes nothing', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  writeFileSync(join(w.accts[0].dir, 'settings.json'), '{"theme":"dark"}');
  const r = w.cli('setup', 'cap=6');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.out.accounts.map((a) => [a.alias, a.applied]), [['A1', false], ['A2', false]]);
  assert.ok(r.out.accounts[0].changes.includes('env DEV_BATCH_CAP=6'));
  assert.equal(readFileSync(join(w.accts[0].dir, 'settings.json'), 'utf8'), '{"theme":"dark"}');
  assert.deepEqual(readdirSync(w.accts[0].dir), ['settings.json']);
  assert.deepEqual(readdirSync(w.accts[1].dir), []);

  writeFileSync(join(w.accts[1].dir, 'settings.json'), '{oops');
  const bad = w.cli('setup', '--apply', '--acct', 'A2');
  assert.deepEqual([bad.code, bad.out.error], [1, 'unreadable-settings']);
  assert.deepEqual(readdirSync(w.accts[1].dir), ['settings.json']);
});

test('bad flags exit 2', () => {
  const w = world();
  w.init();
  for (const args of [['frobnicate'], [], ['init', '--nope'], ['init', '--src', '40'], ['wait', '--timeout', 'soon'], ['config', 'bogus=1'],
    ['rm', '--task', 'x'], ['status', 'stray'], ['launch', '--task', '41', '--stage', 'deploy'], ['stop', '--force=yes']]) {
    const r = w.cli(...args);
    assert.deepEqual([r.code, r.out?.error], [2, 'usage'], `${args.join(' ')}: ${r.text}`);
  }
  assert.deepEqual([w.cli('wait', '--timeout', '0').code, w.cli('wait', '--timeout', '0').out], [3, { timeout: true }]);
});

// #58: named slots and the cost alert.
test('launch refuses slot-full naming the slot and its holders; its retired records and the row\'s limited sessions hold none (#58 AC-1 i)', () => {
  const w = world();
  w.init(); // cap 2
  w.cli('pause');
  assert.equal(w.cli('config', 'slots=e2e=1').code, 0);
  const refined = json(fileURLToPath(new URL('./fixtures/facts-base.json', import.meta.url))).data.repository.issue_41; // task comment, ready, /goal line
  w.set((v) => { v.node = { ...refined, labels: { totalCount: 1, nodes: [{ name: 'slot:e2e' }] } }; });
  const rec = (name, stage, issue, state, id = null) => ({ name, stage, issue, pr: null, attempt: 1, account: id && 'A1', id, sessionId: null,
    startedAt: '2026-11-19T09:00:00.000Z', endedAt: null, state, slots: ['e2e'] });
  // #41's earlier implement record (retired by the launch) and its limited refine session (stopped by it) each hold e2e too.
  const records = [rec('er-i43a', 'implement', 43, 'working'), rec('er-i41a', 'implement', 41, 'blocked'), rec('er-i41r', 'refine', 41, 'limited', 'er-i41r')];
  writeFileSync(w.file('sessions.json'), JSON.stringify(records));
  const before = readFileSync(w.file('sessions.json'), 'utf8');
  let r = w.cli('launch', '--task', '41', '--stage', 'implement');
  assert.deepEqual([r.code, r.out?.error, r.out?.slot, r.out?.holders], [1, 'slot-full', 'e2e', ['er-i43a']], r.text);
  assert.match(r.out.detail, /slot e2e \(1\): er-i43a hold it/);
  assert.equal(readFileSync(w.file('sessions.json'), 'utf8'), before);
  assert.deepEqual([w.calls('claude', '--bg'), w.calls('claude', 'stop')], [[], []]);
  // Once #43's session is done, only #41's own records hold e2e: the launch goes ahead and its session holds the slot.
  writeFileSync(w.file('sessions.json'), JSON.stringify([{ ...records[0], state: 'done' }, ...records.slice(1)]));
  r = w.cli('launch', '--task', '41', '--stage', 'implement');
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(json(w.file('sessions.json')).filter((x) => x.issue === 41).map((x) => [x.name, x.state, x.slots]), [['er-i41a', 'stopped', ['e2e']],
    ['er-i41r', 'stopped', ['e2e']], [r.out.launched, 'working', ['e2e']]]);
});

test('launch counts a session adopted at takeover, its labels not yet read, as holding every slot (#58 AC-1 i)', () => {
  const w = world();
  w.init();
  w.cli('pause');
  assert.equal(w.cli('config', 'slots=e2e=1').code, 0);
  const refined = json(fileURLToPath(new URL('./fixtures/facts-base.json', import.meta.url))).data.repository.issue_41;
  w.set((v) => { v.node = { ...refined, labels: { totalCount: 1, nodes: [{ name: 'slot:e2e' }] } }; });
  writeFileSync(w.file('sessions.json'), JSON.stringify([{ name: 'er-i43a', stage: 'implement', issue: 43, pr: null, attempt: 1, account: 'A1', id: 'er-i43a',
    sessionId: null, startedAt: '2026-11-19T09:00:00.000Z', endedAt: null, state: 'working', slots: null }]));
  const r = w.cli('launch', '--task', '41', '--stage', 'implement');
  assert.deepEqual([r.code, r.out?.error, r.out?.holders], [1, 'slot-full', ['er-i43a']], r.text);
});

test('launch refuses slot-full before it stops a running loop or takes its lease (#58 AC-1 i)', async (t) => {
  const w = world();
  w.init();
  w.cli('pause');
  assert.equal(w.cli('config', 'slots=e2e=1').code, 0);
  const refined = json(fileURLToPath(new URL('./fixtures/facts-base.json', import.meta.url))).data.repository.issue_41;
  w.set((v) => { v.node = { ...refined, labels: { totalCount: 1, nodes: [{ name: 'slot:e2e' }] } }; });
  writeFileSync(w.file('sessions.json'), JSON.stringify([{ name: 'er-i43a', stage: 'implement', issue: 43, pr: null, attempt: 1, account: 'A1', id: 'er-i43a',
    sessionId: null, startedAt: '2026-11-19T09:00:00.000Z', endedAt: null, state: 'working', slots: ['e2e'] }]));
  const before = readFileSync(w.file('sessions.json'), 'utf8');
  // A sleeper whose arguments look like the loop's stands in for a running loop: stopping it would take its lease.
  const child = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)", 'run', '--batch', w.dir], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((ready) => child.stdout.once('data', ready));
  writeFileSync(w.file('lease.json'), JSON.stringify({ pid: child.pid, host: hostname(), nonce: 'n1' }));
  const r = w.cli('launch', '--task', '41', '--stage', 'implement');
  assert.deepEqual([r.code, r.out?.error, r.out?.holders], [1, 'slot-full', ['er-i43a']], r.text);
  assert.deepEqual([json(w.file('lease.json')).nonce, readFileSync(w.file('sessions.json'), 'utf8'), w.calls('claude', '--bg')], ['n1', before, []]);
});

test('ask and config refuse an invalid slots or cost_alert with exit 2 naming the key; settings.json is unchanged (#58 AC-3 b)', () => {
  const w = world();
  w.init();
  const settings = readFileSync(w.file('settings.json'), 'utf8');
  for (const word of ['review_long_round=0', 'review_long_reopens=1.5', 'review_long_round=9007199254740992', 'review_usage_cap=101', 'slots==1', `slots=${'a'.repeat(33)}=1`, 'slots=E2E=1', 'slots=e2e_x=1', 'slots=e2e', 'slots=e2e=0', 'slots=e2e=1.5', 'slots=e2e=x',
    'slots=e2e=1,e2e=2', 'slots=e2e=1:deploy', 'cost_alert=lots', 'cost_alert=1', 'cost_alert=0.5', 'cost_alert=-3']) {
    const key = word.slice(0, word.indexOf('='));
    for (const args of [['ask', `config ${word}`], ['config', word]]) {
      const r = w.cli(...args);
      assert.deepEqual([r.code, r.out?.error], [2, 'usage'], `${args.join(' ')}: ${r.text}`);
      assert.ok(r.out.detail.startsWith(`${key} `), r.out.detail);
    }
  }
  assert.equal(readFileSync(w.file('settings.json'), 'utf8'), settings);
});

// ---- #56: rows from several repositories (ledger v=2) ----

const LIB = 'example-org/example-lib';
const PRIV = 'example-org/example-private';
const AUTH2 = AUTH.replace('for every task in this ledger,', `for every task in this ledger in ${REPO} and ${LIB},`);
const T41 = { issue: 41, title: 'Export', deps: [] };
const EL7 = { repo: LIB, issue: 7, title: 'Parser', deps: [41] };
const P3 = { repo: PRIV, issue: 3, title: 'Keys', deps: [] };
// The refined facts fixture as another issue's: its task comment, `ready` verdict and /goal line name that issue.
const refinedNode = (repo, n, labels = []) => ({
  ...JSON.parse(JSON.stringify(json(fileURLToPath(new URL('./fixtures/facts-base.json', import.meta.url))).data.repository.issue_41).replaceAll(REPO, repo).replaceAll('/issues/41', `/issues/${n}`).replaceAll('issue=41', `issue=${n}`)),
  labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
});

// world() plus checkouts of example-lib and example-private, the visibility of each repository and their issues' kinds.
function multi(opts) {
  const w = world(opts);
  const lib = join(w.root, 'lib');
  const priv = join(w.root, 'private');
  mkdirSync(lib);
  mkdirSync(priv);
  w.set((v) => {
    v.origins = { [lib]: `https://github.com/${LIB}.git`, [priv]: `git@github.com:${PRIV}.git` };
    v.repoInfo = Object.fromEntries([[REPO, 'public'], [LIB, 'public'], [PRIV, 'private']].map(([r, visibility]) => [r, { full_name: r, visibility }]));
    Object.assign(v.kinds, { [`${LIB}#7`]: 'Issue', [`${LIB}#9`]: 'Issue', [`${LIB}#12`]: 'PullRequest', [`${LIB}#13`]: 'Discussion', [`${PRIV}#3`]: 'Issue', [`${PRIV}#4`]: 'Issue' });
    v.nodes = {};
  });
  // --checkout for each repository new to the batch that `tasks` name
  const checkouts = (tasks) => [...new Set(tasks.map((t) => t.repo).filter(Boolean))].flatMap((r) => ['--checkout', `${r}=${r === LIB ? lib : priv}`]);
  return Object.assign(w, {
    lib, priv, checkouts,
    initWith: (tasks, flags = checkouts(tasks), authorization = AUTH2) => w.cli('init', '--src', '40', '--tasks', w.tasks(tasks), '--settings', '{"cap":"2"}', '--authorization', authorization, ...flags),
  });
}
const region = (body) => { const { start, end } = findRegion(body); return body.slice(start, end); };

test('init with another repository\'s issue records its checkout and abbreviation and writes a v=2 region (#56 AC1.i)', () => {
  const w = multi();
  const r = w.initWith([T41, EL7]);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.out.warnings, []);
  assert.ok(w.body().includes('<!-- dev-batch:ledger v=2 -->'));
  assert.ok(w.body().includes(`\nRepositories: er ${REPO} (source) · el ${LIB}\n`));
  assert.deepEqual(w.ledger().rows.map((x) => [x.repo, x.issue, x.deps]), [[REPO, 41, []], [LIB, 7, [`${REPO}#41`]]]);
  assert.deepEqual(json(w.file('settings.json')).repos, { [LIB]: { cwd: w.lib, abbr: 'el' } });
  assert.equal(readFileSync(w.file('ledger.last.md'), 'utf8'), region(w.body()));
});

test('adding a repository keeps imported foreign and PR rows available only for inspection', () => {
  const w = multi();
  assert.equal(w.initWith([T41], [], AUTH).code, 0);
  w.cli('pause');
  const old = region(w.body());
  const rows = [`| 2 | https://github.com/${LIB}/issues/7 Title | — | B1 | 🆕 | — | — | — |`,
    '| 3 | PR #7 Title | — | B1 | 🔄 | #7 | er-pr7 | — |'];
  const edited = old.replace('\n<details>', `\n${rows.join('\n')}\n\n<details>`);
  w.set((v) => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(old, edited); });
  assert.equal(w.cli('tick').code, 0);
  const r = w.cli('add', '--tasks', w.tasks([EL7]), ...w.checkouts([EL7]));
  assert.equal(r.code, 0, r.text);
  assert.equal(w.cli('tick').code, 0);
  assert.deepEqual(w.cli('status').out.rows.map((r) => r.line ?? `${r.repo}#${r.issue}`), [`${REPO}#41`, ...rows, `${LIB}#7`]);
});

test('add switches a v=1 region to v=2 and keeps its authorization line, so the new row waits; config --authorization naming both repositories lets the next tick launch it (#56 AC1.i, AC1.l)', () => {
  const w = multi({ accounts: ['A1', 'A2'] }); // an account of unknown usage takes one session at a time
  assert.equal(w.initWith([T41], [], AUTH).code, 0);
  w.cli('pause');
  const r = w.cli('add', '--tasks', w.tasks([{ ...EL7, deps: [] }]), '--checkout', `${LIB}=${w.lib}`, '--repo-abbr', `${LIB}=lib`);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.out.added, [`${LIB}#7`]);
  assert.ok(w.body().includes('<!-- dev-batch:ledger v=2 -->'));
  assert.ok(w.body().includes(`\nRepositories: er ${REPO} (source) · lib ${LIB}\n`));
  // add's own tick, paused, already holds the new row: the recorded line names no repository, so it covers only the source (D7)
  assert.deepEqual(w.ledger().rows.map((x) => [x.repo, x.issue, x.deps, x.status, x.next]), [[REPO, 41, [], 'queued', ''], [LIB, 7, [], 'owner', "waiting for the owner's authorization"]]);
  assert.deepEqual(json(w.file('settings.json')).repos, { [LIB]: { cwd: w.lib, abbr: 'lib' } });
  assert.ok(w.body().includes(`\n${AUTH}\n`));
  assert.equal(json(w.file('settings.json')).authorization, AUTH);

  w.cli('resume');
  assert.equal(w.cli('tick').code, 0);
  assert.deepEqual(w.ledger().rows.map((x) => [x.status, x.next]), [['refining', w.ledger().rows[0].next], ['owner', "waiting for the owner's authorization"]]);
  assert.deepEqual(w.calls('claude', '--bg').map((c) => c.cwd), [w.checkout]);
  const judged = readdirSync(w.file('pending')).map((n) => json(join(w.file('pending'), n))).filter((e) => e.type === 'authorization-missing');
  assert.deepEqual(judged.map((e) => [e.task, e.repo]), [[7, LIB]]);

  assert.equal(w.cli('config', '--authorization', AUTH2).code, 0);
  assert.ok(w.body().includes(`\n${AUTH2}\n`));
  assert.equal(w.cli('tick').code, 0);
  const launched = w.calls('claude', '--bg').at(-1);
  assert.deepEqual([launched.argv[launched.argv.indexOf('--name') + 1], launched.cwd], ['lib-i7r', w.lib]);
  assert.deepEqual(w.ledger().rows[1].status, 'refining');
});

// Each refusal of AC1.i: [error, (w) => [tasks besides the source's, flags]].
const REFUSALS = [
  ['checkout-missing', () => [[EL7], []]],
  ['checkout-missing', (w) => [[EL7], ['--checkout', `${LIB}=${join(w.root, 'gone')}`]]],
  ['checkout-origin', (w) => [[EL7], ['--checkout', `${LIB}=${w.priv}`]]],
  ['abbr-taken', (w) => [[EL7], ['--checkout', `${LIB}=${w.lib}`, '--repo-abbr', `${LIB}=er`]]],
  ['not-an-issue', (w) => [[{ ...EL7, issue: 12 }], ['--checkout', `${LIB}=${w.lib}`]]],
  ['not-an-issue', (w) => [[{ ...EL7, issue: 13 }], ['--checkout', `${LIB}=${w.lib}`]]],
  ['issue-closed', (w) => { w.set((v) => { v.nodes[`${LIB}#7`] = { ...PLAIN, state: 'CLOSED' }; }); return [[EL7], ['--checkout', `${LIB}=${w.lib}`]]; }],
  ['visibility-unknown', (w) => { w.set((v) => { delete v.repoInfo[LIB]; }); return [[EL7], ['--checkout', `${LIB}=${w.lib}`]]; }],
];

test('init refuses a new repository without a checkout of it, a taken abbreviation, a pull request or discussion, a closed issue or unknown visibility, and writes nothing (#56 AC1.i)', () => {
  for (const [error, input] of REFUSALS) {
    const w = multi();
    const before = w.body();
    const [tasks, flags] = input(w);
    const r = w.initWith([T41, ...tasks], flags);
    assert.deepEqual([r.code, r.out?.error], [1, error], r.text);
    assert.deepEqual([w.body(), w.get().comments, existsSync(join(w.root, 'state'))], [before, [], false], error);
  }
});

test('add refuses the same and writes nothing to GitHub or the state directory (#56 AC1.i)', () => {
  for (const [error, input] of REFUSALS) {
    const w = multi();
    assert.equal(w.initWith([T41], [], AUTH).code, 0);
    w.cli('pause');
    const files = () => readdirSync(w.dir).sort().map((n) => [n, statSync(join(w.dir, n)).isFile() ? readFileSync(join(w.dir, n), 'utf8') : 'dir']);
    const before = [w.body(), files()];
    const [tasks, flags] = input(w);
    const r = w.cli('add', '--tasks', w.tasks(tasks), ...flags);
    assert.deepEqual([r.code, r.out?.error], [1, error], r.text);
    assert.deepEqual([w.body(), files()], before, error);
  }
});

test('a private or internal repository\'s row in a public source\'s ledger is added with one warning naming what it publishes; other rows add none (#56 AC1.i, OD3 = B)', () => {
  const warned = (source, tasks, privacy = 'private') => {
    const w = multi();
    w.set((v) => { v.repoInfo[REPO].visibility = source; v.repoInfo[PRIV].visibility = privacy; });
    const r = w.initWith([T41, ...tasks]);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(w.ledger().rows.map((x) => x.issue), [41, ...tasks.map((t) => t.issue)]);
    return r.out.warnings;
  };
  const warning = (privacy) => `private-row-in-public-ledger: ${PRIV} is ${privacy}, and this public ledger now publishes ${PRIV}#3 "Keys", ${PRIV}#4 "Tokens"`;
  const two = [P3, { ...P3, issue: 4, title: 'Tokens' }];
  assert.deepEqual(warned('public', [EL7, ...two]), [warning('private')]);
  assert.deepEqual(warned('public', two, 'internal'), [warning('internal')]);
  assert.deepEqual(warned('public', [EL7]), []);
  assert.deepEqual(warned('private', two), []);
  assert.deepEqual(warned('internal', two), []);

  const w = multi();
  assert.equal(w.initWith([T41], [], AUTH).code, 0);
  w.cli('pause');
  const r = w.cli('add', '--tasks', w.tasks(two), ...w.checkouts(two));
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.out.warnings, [warning('private')]);
});

test('rm and launch take owner/repo#N, or a number for the source\'s issue, in a v=2 batch, and a number alone in v=1 (#56 D11, AC2.d)', () => {
  const w = multi();
  assert.equal(w.initWith([{ issue: 7, title: 'Core', deps: [] }, { ...EL7, deps: [] }, { repo: LIB, issue: 9, title: 'Lexer', deps: [] }]).code, 0);
  w.cli('pause');
  assert.deepEqual(w.cli('rm', '--task', '7').out.removed, `${REPO}#7`);
  assert.deepEqual(w.cli('rm', '--task', `${LIB}#9`).out.removed, `${LIB}#9`);
  assert.deepEqual(w.ledger().rows.map((x) => [x.repo, x.issue, x.status]), [[REPO, 7, 'removed'], [LIB, 7, 'queued'], [LIB, 9, 'removed']]);
  assert.equal(w.cli('rm', '--task', `${LIB}#99`).out.error, 'no-such-task');
  assert.equal(w.cli('rm', '--task', 'el#7').code, 2);
  const r = w.cli('launch', '--task', `${LIB}#7`, '--stage', 'refine');
  assert.equal(r.code, 0, r.text);
  const [call] = w.calls('claude', '--bg');
  assert.deepEqual([r.out.launched, call.cwd], ['el-i7r', w.lib]);
  assert.deepEqual(json(w.file('sessions.json')).map((x) => [x.name, x.issue, x.repo]), [['el-i7r', 7, LIB]]);
  assert.deepEqual(lines(w.file('events.jsonl')).filter((e) => e.type === 'launch').map((e) => [e.task, e.repo]), [[7, LIB]]);

  const v1 = world();
  v1.init();
  v1.cli('pause');
  assert.equal(v1.cli('rm', '--task', `${REPO}#41`).code, 2);
  assert.equal(v1.cli('launch', '--task', '41', '--stage', 'refine').code, 0);
  for (const x of [...json(v1.file('sessions.json')), ...lines(v1.file('events.jsonl'))]) assert.equal(Object.hasOwn(x, 'repo'), false, JSON.stringify(x));
});

test('launch --task example-org/example-lib#7 reads el#7\'s labels in example-lib: slot-full while they carry slot:e2e, else it launches in el\'s checkout (#56 AC1.m)', () => {
  const w = multi({ accounts: ['A1', 'A2'] }); // er-i7a takes A1, whose usage is unknown
  assert.equal(w.initWith([{ issue: 7, title: 'Core', deps: [] }, { ...EL7, deps: [] }]).code, 0);
  w.cli('pause');
  assert.equal(w.cli('config', 'slots=e2e=1').code, 0);
  writeFileSync(w.file('sessions.json'), JSON.stringify([{ name: 'er-i7a', stage: 'implement', issue: 7, pr: null, attempt: 1, account: 'A1', id: 'er-i7a', sessionId: null,
    startedAt: '2026-11-19T09:00:00.000Z', endedAt: null, state: 'working', slots: ['e2e'] }]));
  w.set((v) => { v.node = refinedNode(REPO, 7, ['slot:e2e']); v.nodes[`${LIB}#7`] = refinedNode(LIB, 7, ['slot:e2e']); });
  let r = w.cli('launch', '--task', `${LIB}#7`, '--stage', 'implement');
  assert.deepEqual([r.code, r.out?.error, r.out?.slot, r.out?.holders], [1, 'slot-full', 'e2e', ['er-i7a']], r.text);
  assert.deepEqual(w.calls('claude', '--bg'), []);
  w.set((v) => { v.nodes[`${LIB}#7`] = refinedNode(LIB, 7); }); // the label only on example-repo#7
  r = w.cli('launch', '--task', `${LIB}#7`, '--stage', 'implement');
  assert.equal(r.code, 0, r.text);
  const [call] = w.calls('claude', '--bg');
  assert.deepEqual([r.out.launched, call.cwd], ['el-i7a', w.lib]);
  assert.match(call.argv.at(-1), new RegExp(`^/goal .*${LIB}/issues/7#issuecomment-`));
  assert.deepEqual(json(w.file('sessions.json')).map((x) => [x.name, x.repo ?? null, x.slots ?? []]), [['er-i7a', null, ['e2e']], ['el-i7a', LIB, []]]);
});

// ---- #56 AC5 (D12): the owner's extra columns ----

const COLUMNS = ['#', 'Task', 'Owner', 'Deps', 'Batch', 'Status', 'PR · head', 'Session', 'Next', 'Notes'];
// The owner adds `Owner` after Task and `Notes` after Next on GitHub.
function addExtras(w) {
  const body = w.body();
  const { start, end } = findRegion(body);
  const l = parseLedger(body.slice(start, end)).ledger;
  l.columns = COLUMNS;
  for (const r of l.rows) r.extra = { Owner: `owner of ${r.issue}`, Notes: `note | ${r.issue}` };
  w.set((v) => { v.sources[ISSUE].body = body.slice(0, start) + renderLedger(l) + body.slice(end); });
}

test('add inserts a row with — in every extra column; rm turns a row ⏭️ removed with its extra cells unchanged (#56 AC5.c)', () => {
  const w = world();
  w.init();
  w.cli('pause');
  addExtras(w);
  assert.equal(w.cli('add', '--tasks', w.tasks([{ issue: 43, title: 'Bulk delete', deps: [] }])).code, 0);
  assert.deepEqual(w.ledger().columns, COLUMNS);
  assert.deepEqual(w.ledger().rows.map((x) => [x.issue, x.extra]), [[41, { Owner: 'owner of 41', Notes: 'note | 41' }], [42, { Owner: 'owner of 42', Notes: 'note | 42' }], [43, { Owner: '—', Notes: '—' }]]);
  assert.equal(w.cli('rm', '--task', '41').code, 0);
  assert.deepEqual([w.ledger().rows[0].status, w.ledger().rows[0].extra], ['removed', { Owner: 'owner of 41', Notes: 'note | 41' }]);
  assert.equal(readFileSync(w.file('ledger.last.md'), 'utf8'), region(w.body()));
});

test('init on a source whose older region has extra columns writes the template\'s columns and folds the older region unchanged (#56 AC5.c)', () => {
  const w = world({ body: 'Intro text.\n' });
  w.init();
  addExtras(w);
  const older = region(w.body());
  rmSync(join(w.root, 'state'), { recursive: true, force: true }); // another machine
  const r = w.init();
  assert.equal(r.code, 0, r.text);
  assert.equal(w.ledger().columns, undefined);
  assert.ok(region(w.body()).includes('\n| # | Task | Deps | Batch | Status | PR · head | Session | Next |\n'));
  assert.ok(w.body().includes(`<details><summary>Earlier task list</summary>\n\n${older.split('\n').slice(1, -1).join('\n')}\n\n</details>`), w.body());
});

test('takeover src= refuses ledger-region on a refused task table header and writes no state (#56 AC5.e)', () => {
  const headers = [
    ['| # | Task |  | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'has a column with no name'],
    ['| # | Task | Notes | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'names the extra column "Notes" twice'],
    ['| # | Task | Owner | Deps | Size | Status | PR · head | Session | Next | Notes |', 'lacks the fixed column "Batch"'],
    ['| # | Task | Deps | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'names the fixed column "Deps" twice'],
    ['| # | Task | Owner | Deps | Status | Batch | PR · head | Session | Next | Notes |', 'puts "Status" before "Batch"'],
    ['| Row | Task | Owner | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'lacks the fixed column "#"'],
    [null, 'is missing'], // no task table at all (F003)
  ];
  for (const [header, shape] of headers) {
    const w = elsewhere();
    addExtras(w);
    w.set((v) => { v.sources[ISSUE].body = header ? v.sources[ISSUE].body.replace(`| ${COLUMNS.join(' | ')} |`, header) : noTable(v.sources[ISSUE].body); });
    const r = w.cli('takeover', 'src=40', '--force');
    assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], r.text);
    assert.ok(r.out.detail.includes(shape), r.out.detail);
    assert.equal(existsSync(join(w.root, 'state')), false);
  }
});

test('launch and config --authorization refuse ledger-region on a refused or missing task table header and change nothing (#56 AC5.e, F003)', () => {
  for (const [change, shape] of [[(b) => b.replace('| # | Task | Owner |', '| Row | Task | Owner |'), 'lacks the fixed column "#"'], [noTable, 'is missing']]) {
    const w = world();
    w.init();
    w.cli('pause');
    addExtras(w);
    w.set((v) => { v.sources[ISSUE].body = change(v.sources[ISSUE].body); });
    const body = w.body();
    const settings = readFileSync(w.file('settings.json'), 'utf8');
    for (const args of [['launch', '--task', '41', '--stage', 'refine'], ['config', '--authorization', AUTH.replace('2026-11-19 09:00 UTC', '2026-11-20 09:00 UTC')]]) {
      const r = w.cli(...args);
      assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], r.text);
      assert.ok(r.out.detail.includes(`the task table header of the ledger region ${shape}`), r.out.detail);
    }
    assert.deepEqual(w.calls('claude', '--bg'), []);
    assert.equal(w.body(), body);
    assert.equal(readFileSync(w.file('settings.json'), 'utf8'), settings);
    assert.equal(existsSync(w.file('sessions.json')), false); // no session recorded
  }
});

test('launch --task of an el row refuses not-authorized while the owner\'s line names example-lib only inside a URL (#56 F001, D7)', () => {
  for (const url of [`https://github.com/${LIB}/issues/9`, `[the library search](https://github.com/search?q=${LIB})`]) {
    const w = multi();
    const line = AUTH.replace('approval-eligible PR.', `approval-eligible PR; see ${url}.`);
    assert.equal(w.initWith([T41, { ...EL7, deps: [] }], undefined, line).code, 0);
    w.cli('pause');
    const r = w.cli('launch', '--task', `${LIB}#7`, '--stage', 'refine');
    assert.deepEqual([r.code, r.out?.error], [1, 'not-authorized'], r.text);
    assert.deepEqual(w.calls('claude', '--bg'), []);
  }
});

// Full v1 CLI output across rewrites, checking the random selection separately and masking timestamps.
const GOLDEN = fileURLToPath(new URL('./fixtures/golden-v1.json', import.meta.url));
test('a batch whose rows are all in the source writes the v1 region at init, add, rm, config and tick', () => {
  const w = world({ body: 'Intro text.\n\n- [ ] #41 Export\n- [x] #42 Import\n\nOutro.\n' });
  w.own('er-i40c');
  const init = w.init('40', '--coordinator', 'claude');
  assert.equal(init.code, 0);
  const active = `<!-- dev-batch:decisions {"active":"${digest(init.out.selection)}"} -->\n`;
  const mask = () => {
    const text = region(w.body());
    assert.ok(text.includes(active));
    return text.replace(active, '').replace(/\d{4}-\d\d-\d\d/g, 'YYYY-MM-DD').replace(/\b\d\d-\d\d (?=\d\d:\d\d)/g, 'MM-DD ').replace(/\b\d\d:\d\d\b/g, 'HH:MM');
  };
  const got = { init: mask() };
  w.cli('pause');
  assert.equal(w.cli('add', '--tasks', w.tasks([{ issue: 43, title: 'Bulk delete', deps: [] }]), '--pos', '1').code, 0);
  assert.equal(w.cli('add', '--tasks', w.tasks([{ issue: 44, title: 'Follow-up', deps: [42] }]), '--hold', 'follow-up, not queued').code, 0);
  got.add = mask();
  assert.equal(w.cli('rm', '--task', '43').code, 0);
  got.rm = mask();
  assert.equal(w.cli('config', 'cap=3', 'merge=off').code, 0);
  got.config = mask();
  w.cli('resume');
  assert.equal(w.cli('tick').code, 0);
  got.tick = mask();
  if (process.env.DEV_BATCH_GOLDEN === 'write') writeFileSync(GOLDEN, `${JSON.stringify(got, null, 2)}\n`);
  assert.deepEqual(got, json(GOLDEN));
});

test('a takeover rebuild records only the source\'s checkout; config --checkout records another repository\'s once its origin matches (#56 D5, AC1.h)', async (t) => {
  const w = multi();
  assert.equal(w.initWith([T41, { ...EL7, deps: [] }]).code, 0);
  rmSync(join(w.root, 'state'), { recursive: true, force: true }); // another machine
  w.set((v) => { v.factsDown = true; }); // the started loop's ticks stop before any write
  const r = w.cli('takeover', 'src=40', '--force');
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already gone */ } });
  assert.deepEqual([r.out.checkouts, json(w.file('settings.json')).repos], ['needed', { [LIB]: { abbr: 'el' } }]);
  await stopLoopOf(w, w.dir, r);
  assert.deepEqual([w.cli('config', '--checkout', `${LIB}=${w.priv}`).out?.error, json(w.file('settings.json')).repos], ['checkout-origin', { [LIB]: { abbr: 'el' } }]);
  assert.equal(w.cli('config', '--checkout', `${REPO}=${w.checkout}`).code, 2); // the source's checkout is the recorded cwd
  assert.equal(w.cli('config', '--checkout', `${LIB}=${w.lib}`).code, 0);
  assert.deepEqual(json(w.file('settings.json')).repos, { [LIB]: { abbr: 'el', cwd: w.lib } });
});

// ---- #128: PR · head cells of other repositories ----

const SOURCE20 = '#20 · `abc1234`';
const LIB20_HEAD = '[example-org/example-lib#20](https://github.com/example-org/example-lib/issues/20) · `abc1234`';
const rowLine = (text, n) => text.split('\n').find((line) => line.startsWith(`| ${n} | `));
const cellsOf = (line) => line.slice(2, -2).split(' | ');
const prCellOf = (text, n) => cellsOf(rowLine(text, n))[5];
function withPrCell(text, n, cell) {
  const line = rowLine(text, n);
  const cells = cellsOf(line);
  cells[5] = cell;
  return text.replace(line, `| ${cells.join(' | ')} |`);
}

test('#128 AC-4 case 4 rebuilds both repositories\' PR cells from the source on takeover', async (t) => {
  const w = multi();
  w.set((v) => { v.kinds[7] = 'Issue'; });
  const init = w.initWith([{ issue: 7, title: 'Export', deps: [] }, { repo: LIB, issue: 7, title: 'Parser', deps: [] }]);
  assert.equal(init.code, 0, init.text);
  w.set((v) => {
    const body = v.sources[ISSUE].body;
    const before = region(body);
    v.sources[ISSUE].body = body.replace(before, withPrCell(withPrCell(before, 1, SOURCE20), 2, LIB20_HEAD));
  });
  rmSync(join(w.root, 'state'), { recursive: true, force: true });
  w.set((v) => { v.factsDown = true; });
  const r = w.cli('takeover', 'src=40', '--force');
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already gone */ } });
  await stopLoopOf(w, w.dir, r);

  const text = readFileSync(w.file('ledger.last.md'), 'utf8');
  const { ledger, problems } = parseLedger(text);
  assert.deepEqual(problems, []);
  for (const [repo, cell] of [[REPO, SOURCE20], [LIB, LIB20_HEAD]]) {
    const row = ledger.rows.find((r) => r.repo === repo && r.issue === 7);
    assert.ok(row, `${repo}#7`);
    assert.equal(prCellOf(text, row.n), cell);
    assert.deepEqual([row.pr, row.head], [20, 'abc1234'], repo);
  }
});

test('config --authorization replaces the one authorization line in place and keeps no earlier line (#100 AC1.a)', () => {
  const w = world();
  assert.equal(w.init().code, 0);
  const before = w.body();
  const was = findRegion(before);
  const L2 = AUTH.replace('init src=40', 'config merge=auto');
  assert.equal(w.cli('config', '--authorization', L2).code, 0);
  const after = w.body();
  const now = findRegion(after);
  const [old, cur] = [before.slice(was.start, was.end).split('\n'), after.slice(now.start, now.end).split('\n')];
  assert.deepEqual(cur.filter((l) => l.startsWith('Owner authorization')), [L2]);
  assert.equal(cur.indexOf(L2), old.indexOf(AUTH));
  assert.deepEqual([after.slice(0, now.start), after.slice(now.end)], [before.slice(0, was.start), before.slice(was.end)]);
});

test('after handover the first Log row of the region its tick writes is the handover row, above the rows logged before (#100 AC5.e)', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  assert.equal(w.init().code, 0);
  assert.equal(w.cli('tick').code, 0); // logs "#41 refine: er-i41r on A1"
  assert.equal(w.cli('handover', '--acct', 'A2').code, 0);
  const rows = w.body().split('\n').filter((x) => /^\| \d\d-\d\d \d\d:\d\d \| /.test(x));
  assert.deepEqual(rows.map((x) => /\| ([^|]*) \|$/.exec(x)[1]), ['handover: unknown → A2, coordinator er-i40c2', '#41 refine: er-i41r on A1']);
});

test('implement settings use arguments, environment and stored values through the public commands', () => {
  const w = world();
  const config = join(w.root, 'implement-settings.json');
  w.env.DEV_SKILLS_CONFIG = config;
  const file = (values) => writeFileSync(config, JSON.stringify({ 'dev-batch': values }));
  file({ implement: 'codex', implement_profile: 'file-profile' });
  const fromFile = w.cli('ask', 'init').out;
  assert.deepEqual([fromFile.settings.impl, fromFile.settings.impl_profile,
    fromFile.sources.impl, fromFile.sources.impl_profile], ['codex', 'file-profile', 'file', 'file']);
  w.env.DEV_BATCH_IMPLEMENT = 'codex';
  w.env.DEV_BATCH_IMPLEMENT_PROFILE = 'batch-1';
  for (const [args, expected] of [
    ['', ['codex', 'batch-1']],
    ['implement=claude implement_profile=none', ['claude', null]],
  ]) {
    const { out } = w.cli('ask', 'init', args);
    assert.deepEqual([out.settings.impl, out.settings.impl_profile], expected);
  }
  assert.equal(w.init().code, 0);
  for (const value of ['_writer', 'none', 'writer']) {
    const r = w.cli('config', `implement_profile=${value}`);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.out.settings.impl_profile, value === 'none' ? null : value);
  }
  const before = readFileSync(w.file('settings.json'), 'utf8');
  for (const arg of ['implement=other', 'implement_profile=bad.name', 'implement=claude']) {
    assert.equal(w.cli('config', arg).code, 2);
    assert.equal(readFileSync(w.file('settings.json'), 'utf8'), before);
  }
  const stored = savedSettings(JSON.parse(before));
  delete stored.impl;
  delete stored.impl_profile;
  writeFileSync(w.file('settings.json'), JSON.stringify(stored));
  assert.equal(w.cli('config').out.settings.impl, 'claude');
  assert.equal(w.cli('config', 'implement_profile=writer').code, 2);
  file({ implement_profile: 'invalid.profile' });
  assert.equal(w.cli('ask', 'init', 'implement_profile=none').code, 2);
  assert.equal(w.calls('claude', '--bg').length, 0);
});

function waitForAttempt(w, id, field) {
  const file = w.file(`codex/${id}.json`);
  const deadline = Date.now() + 5000;
  for (;;) {
    const record = json(file);
    if (record[field]) return record;
    assert.ok(Date.now() < deadline, `timed out waiting for ${field}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

// Run a scheduled tick with a controlled clock and the same isolated providers as the CLI.
function scheduledTick(w, now) {
  const previous = process.env;
  try {
    process.env = w.env;
    const call = (exe, args, options = {}) => {
      const r = spawnSync(exe, args, { env: { ...w.env, ...options.env }, cwd: w.root, encoding: 'utf8' });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    return batchTick({ dir: w.dir, settings: json(w.file('settings.json')), gh: args => call('gh', args), claude: call, now });
  } finally { process.env = previous; }
}

function fixtureGit(w, checkout, args) {
  const r = spawnSync('git', args, { cwd: checkout, env: { HOME: w.root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const processTest = process.platform === 'linux' ? test : test.skip;

const reviewSnapshot = (dir, five, seven) => writeFileSync(join(dir, 'dev-batch-usage.json'),
  JSON.stringify({ five_hour: { used_percentage: five }, seven_day: { used_percentage: seven } }));

test('saved batch config inherits its general cap on upgrade and can set all three review controls', () => {
  const w = world();
  assert.equal(w.init().code, 0);
  const file = w.file('settings.json');
  const older = json(file);
  for (const key of ['review_long_round', 'review_long_reopens', 'review_usage_cap']) {
    delete older[key];
    delete older.sources[key];
  }
  writeFileSync(file, JSON.stringify({ ...older, usage_cap: 65 }));
  const show = () => w.cli('config').out.settings;
  const migrated = show();
  assert.deepEqual([migrated.review_usage_cap, migrated.review_long_round, migrated.review_long_reopens], [65, 5, 2]);
  assert.equal(w.cli('config', 'usage_cap=75').out.settings.review_usage_cap, 75);
  assert.equal(w.cli('config', 'review_usage_cap=70', 'review_long_round=6', 'review_long_reopens=3').code, 0);
  assert.equal(w.cli('config', 'usage_cap=80').code, 0);
  const s = show();
  assert.deepEqual([s.review_usage_cap, s.review_long_round, s.review_long_reopens], [70, 6, 3]);
});

test('explicit review checks both windows before a subscription or metered fallback can launch', () => {
  const w = world({ accounts: ['A1', 'A2', 'A3'] });
  w.env.DEV_BATCH_REVIEW_USAGE_CAP = '70';
  w.set((v) => { v.node = refinedNode(REPO, 41); v.providers = { [w.accts[2].dir]: 'metered' }; });
  assert.equal(w.init().code, 0);
  w.cli('pause');
  const launch = () => w.cli('launch', '--task', '41', '--stage', 'review');
  reviewSnapshot(w.accts[0].dir, 70, 0);
  for (const seven of [undefined, 70]) {
    reviewSnapshot(w.accts[1].dir, 69, seven);
    const refusal = launch().out;
    assert.equal(refusal.error, 'no-account');
    if (seven === undefined) {
      assert.equal(refusal.none, 'review-usage-unknown');
      assert.match(refusal.detail, /five-hour and seven-day usage/);
    } else {
      assert.equal(refusal.none, 'all-at-cap');
    }
    assert.deepEqual(w.calls('claude', '--bg'), []);
  }
  reviewSnapshot(w.accts[1].dir, 69, 69);
  assert.equal(launch().out.account, 'A2');
  const rec = json(w.file('sessions.json')).at(-1);
  assert.equal(rec.rounds, 10);
  assert.ok(rec.runId && w.calls('claude', '--bg')[0].argv.at(-2).includes(rec.runId));
});

function reviewLaunchWorld() {
  const w = world();
  w.set(v => { v.node = refinedNode(REPO, 41); });
  const init = w.init();
  assert.equal(init.code, 0, init.text);
  w.cli('pause');
  reviewSnapshot(w.accts[0].dir, 10, 10);
  return w;
}

for (const [n, later] of [['6a', 'continue'], ['6b', 'blocked'], ['7', null], ['9', 'continue']]) {
  test(`#271 AC-4 case ${n} B launch after a stopped reviewer (${later ?? 'no published run'})`, () => {
    const w = reviewLaunchWorld();
    const launch = () => w.cli('launch', '--task', '41', '--stage', 'review');
    const first = launch();
    assert.ok(first.out?.launched, first.text);
    const records = json(w.file('sessions.json'));
    const reviewer = records.at(-1);
    reviewer.state = 'stopped';
    if (n !== '9') reviewer.limited = true;
    if (!later) delete reviewer.runId;
    saveJson(w.file('sessions.json'), records);
    if (later) w.set(v => {
      const pr = v.node.closedByPullRequestsReferences.nodes[0];
      const report = (run, verdict, offset) => ({
        author: { login: LOGIN }, authorAssociation: 'OWNER', createdAt: new Date(Date.parse(reviewer.startedAt) + offset).toISOString(),
        url: `https://github.com/${REPO}/pull/50#issuecomment-${offset}`,
        body: `<!-- dev-review-pr: ${run} round=1 phase=review -->
## Review — 1 / 10
Base: [base](https://github.com/${REPO}/commit/${'b'.repeat(40)}) · Reviewed head: [head](https://github.com/${REPO}/commit/${'a'.repeat(40)})
Ledger: none
Verdict: ${verdict}`,
      });
      pr.comments.nodes.push(report(reviewer.runId, 'continue', 1), report('later', later, 2));
    });
    const result = launch();
    if (n === '9') {
      assert.equal(result.out?.error, 'launch-refused', result.text);
      assert.match(result.out.detail, /review run later/);
      return;
    }
    assert.ok(result.out?.launched, result.text);
    const replacement = json(w.file('sessions.json')).at(-1);
    if (later) assert.equal(replacement.runId, reviewer.runId);
    else assert.ok(replacement.runId);
    assert.ok(w.calls('claude', '--bg').at(-1).argv.at(-2).includes(`Use ${replacement.runId} as the run ID`));
  });
}

test('coordinator launch resumes an interrupted review unless the owner requests a fresh run', () => {
  const w = reviewLaunchWorld();
  const launch = (...flags) => {
    const result = w.cli('launch', '--task', '41', '--stage', 'review', ...flags);
    assert.ok(result.out?.launched, result.text);
    const record = json(w.env.STUB_FIXTURE + '.launch').at(-1);
    const args = w.calls('claude', '--bg').at(-1).argv;
    assert.ok(args.at(-2).includes(`Use ${record.runId} as the run ID`));
    assert.equal(args.at(-1), `/dev-review-pr pr=50 ${record.rounds} codex claude`);
    // No live worker remains when the coordinator requests the next launch.
    const records = json(w.file('sessions.json'));
    records.at(-1).state = 'stopped';
    saveJson(w.file('sessions.json'), records);
    return record;
  };
  const first = launch();
  w.set(v => {
    const pr = v.node.closedByPullRequestsReferences.nodes[0];
    pr.comments.nodes.push({ author: { login: LOGIN }, authorAssociation: 'OWNER', createdAt: new Date().toISOString(),
      url: `https://github.com/${REPO}/pull/50#issuecomment-10`,
      body: `<!-- dev-review-pr: ${first.runId} round=1 phase=review -->
## Review — 1 / 10
Base: [base](https://github.com/${REPO}/commit/${'b'.repeat(40)}) · Reviewed head: [head](https://github.com/${REPO}/commit/${'a'.repeat(40)})
Ledger: none
Verdict: continue` });
  });
  assert.equal(w.cli('config', 'rounds=12').code, 0);
  const resumed = launch();
  assert.deepEqual([resumed.runId, resumed.rounds], [first.runId, 10]);
  const fresh = launch('--fresh-run');
  assert.notEqual(fresh.runId, first.runId);
  assert.equal(fresh.rounds, 12);
});

function codexWorld() {
  const w = multi();
  const fixtureKeys = ['HOME', 'PATH', 'STUB_FIXTURE', 'STUB_LOG', 'XDG_STATE_HOME', 'CLAUDE_CONFIG_DIR', 'DEV_BATCH_ACCOUNTS'];
  w.env = { ...Object.fromEntries(fixtureKeys.map((key) => [key, w.env[key]])),
    TMPDIR: w.root, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' };
  for (const checkout of [w.checkout, w.lib]) {
    for (const args of [['init', '-q'], ['-c', 'user.name=Example', '-c', 'user.email=bot@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Fixture']]) {
      fixtureGit(w, checkout, args);
    }
  }
  stubBin(join(w.root, 'bin'), 'git', `
if (argv[0] === '-c') {
  const r = require('node:child_process').spawnSync('git', argv, { stdio: 'inherit', env: { ...env, PATH: env.PATH.split(':').slice(1).join(':') } });
  process.exit(r.status);
}
${GIT}`);
  const config = join(w.root, 'codex-home');
  mkdirSync(config);
  w.env.CODEX_HOME = config;
  w.env.DEV_BATCH_IMPLEMENT = 'codex';
  w.env.DEV_BATCH_IMPLEMENT_PROFILE = 'batch';
  writeFileSync(join(config, 'config.toml'), '[model_providers.test-provider]\nname = "Example"\nbase_url = "https://example.invalid/api"\nenv_key = "TEST_PROVIDER_KEY"\n');
  w.profile = (mode) => writeFileSync(join(config, 'batch.config.toml'), `model = "test-model"\nmodel_provider = "test-provider"\nsandbox_mode = "${mode}"\n`);
  w.profile('workspace-write');
  stubBin(join(w.root, 'bin'), 'codex', `
${saveJson}
if (argv.join(' ') === 'debug models --bundled') { console.log(JSON.stringify({ models: fixture().catalog ?? [] })); process.exit(0); }
if (argv[0] === 'sandbox') process.exit(fixture().probeFails ? 1 : 0);
if (argv[0] === 'app-server') {
  const threads = () => fs.readdirSync(env.CODEX_HOME).filter(f => f.endsWith('.thread'))
    .map(f => JSON.parse(fs.readFileSync(env.CODEX_HOME + '/' + f)));
  const rl = require('node:readline').createInterface({ input: process.stdin });
  rl.on('line', line => {
    const { id, method, params: p } = JSON.parse(line);
    if (method === 'initialized') return;
    let result = {}, error;
    const t = threads().find(t => t.id === p.threadId);
    if (method === 'initialize') result.userAgent = 'fixture';
    else if (method === 'account/rateLimits/read') {
      fs.appendFileSync(env.STUB_FIXTURE + '.reads', 'read\\n');
      if (fixture().readingError === 'exit') process.exit(1);
      if (fixture().readingError === 'timeout') return;
      result = { rateLimits: fixture().reading };
    }
    else if (method === 'thread/list') result = { data: threads().filter(t => t.archived === p.archived
      && p.includedThreadIds.includes(t.id) && p.sourceKinds.includes('exec')), nextCursor: null };
    else if (!t || fixture().failMethod === method) error = { code: -1, message: 'fixture refusal' };
    else if (method === 'thread/read') result.thread = t;
    else if (method === 'thread/turns/list') result.data = t.turns.slice(0, p.limit);
    else if (method === 'thread/name/set' || method === 'thread/archive') {
      if (method === 'thread/archive' && t.archived) throw new Error('already archived');
      if (method === 'thread/name/set') t.name = p.name; else t.archived = true;
      saveJson(env.CODEX_HOME + '/' + t.id + '.thread', t);
    } else throw new Error('unexpected RPC ' + method);
    console.log(JSON.stringify(error ? { id, error } : { id, result }));
  });
  return;
}
if (argv[0] !== 'exec') process.exit(2);
const id = require('node:crypto').randomUUID();
const thread = { id, name: null, cwd: process.cwd(), source: 'exec', archived: false, turns: [{ text: argv.at(-1) }] };
saveJson(env.CODEX_HOME + '/' + id + '.thread', thread);
fs.writeFileSync(env.STUB_FIXTURE + '.' + id + '.task', fs.readFileSync(0));
fs.writeFileSync(env.STUB_FIXTURE + '.' + id, require('node:child_process').execFileSync('ps', ['-o', 'sid=', '-p', String(process.pid)], { stdio: ['ignore', 'pipe', 'pipe'] }));
if (!fixture().missingIdentity) console.log(JSON.stringify({ type: 'thread.started', thread_id: id }));
if (fixture().otherId) console.log(JSON.stringify({ type: 'thread.started', thread_id: fixture().otherId }));
const end = Date.now() + 30000;
const timer = setInterval(() => {
  const world = fixture();
  if (Date.now() >= end || world.finish?.includes(id)) {
    if (world.readyForHandoff) {
      const run = require('node:child_process').spawnSync('python3', ['-I', env.STUB_BOUNDED_EDIT], {
        env: { HOME: env.HOME, PATH: env.PATH.split(':').slice(1).join(':'), GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' },
        stdio: ['ignore', 'inherit', 'inherit']
      });
      if (run.status !== 0) process.exit(1);
      fs.writeFileSync(argv[argv.indexOf('-o') + 1], 'READY FOR PR\\nfeature.txt');
    }
    if (world.limitMessage) console.log(JSON.stringify({ type: 'error', message: world.limitMessage }));
    if (world.limitStderr) console.error(world.limitStderr);
    process.exitCode = world.exitCode ?? 0;
    clearInterval(timer);
  }
}, 30);
`);
  const ready = (repo) => ({ ...refinedNode(repo, 41), closedByPullRequestsReferences: { nodes: [] } });
  w.set((v) => {
    v.node = ready(REPO);
    v.kinds[`${LIB}#41`] = 'Issue';
    v.nodes[`${LIB}#41`] = ready(LIB);
  });
  return w;
}

function boundedProfileWorld({ selection = 'batch', namedPolicy = true, hostSettings = '', profileSettings = '' } = {}) {
  const w = codexWorld();
  delete w.env.DEV_BATCH_IMPLEMENT_PROFILE;
  if (selection === 'batch') w.env.DEV_BATCH_IMPL_PROFILE = 'batch';
  writeFileSync(join(w.env.CODEX_HOME, 'config.toml'), [
    ...(selection === 'user' ? ['profile = "batch"'] : []),
    ...(namedPolicy ? ['default_permissions = "host-policy"'] : []),
    'sandbox_workspace_write.writable_roots = ["/extra-root"]', 'sandbox_workspace_write.network_access = true', hostSettings,
  ].join('\n'));
  writeFileSync(join(w.env.CODEX_HOME, 'batch.config.toml'), `model = "test-model"\n${profileSettings}\n`);
  const init = w.initWith([T41]);
  assert.equal(init.code, 0, init.text);
  return w;
}

for (const network of [false, true]) {
  processTest(`explicit batch profile launches with network_access=${network} on probe and exec`, () => {
    const w = boundedProfileWorld({ namedPolicy: !network,
      profileSettings: network ? '[sandbox_workspace_write]\nnetwork_access = true' : '' });
    const launch = network ? w.cli('tick') : w.cli('launch', '--task', '41', '--stage', 'implement');
    assert.equal(launch.code, 0, launch.text);
    const [attempt] = json(w.file('sessions.json'));
    const { sessionId } = waitForAttempt(w, attempt.id, 'sessionId');
    w.set((v) => { v.finish = [sessionId]; });
    waitForAttempt(w, attempt.id, 'endedAt');

    const calls = w.calls('codex').filter(c => !['debug', 'app-server'].includes(c.argv[0]));
    assert.deepEqual(calls.map(({ argv }) => argv[0]), ['sandbox', 'exec']);
    const bounds = ['sandbox_mode="workspace-write"', 'approval_policy="never"',
      'sandbox_workspace_write.exclude_slash_tmp=true', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
      `sandbox_workspace_write.network_access=${network}`];
    for (const { argv, cwd } of calls) {
      assert.equal(cwd, w.file(`worktrees/${REPO}/41`));
      const args = argv.slice(0, argv.indexOf('--'));
      assert.doesNotMatch(args.join(' '), /host-policy|extra-root/);
      const overrides = args.filter((arg, i) => args[i - 1] === '-c');
      const expected = argv[0] === 'exec' ? [...bounds, 'model="test-model"', 'model_auto_compact_token_limit=320000'] : [...bounds];
      assert.deepEqual(overrides.sort(), expected.sort());
    }
  });
}

function projectConfig(w, contents, shape) {
  const dir = join(w.checkout, '.codex');
  const target = shape === 'directory-link' ? join(w.checkout, 'policy') : dir;
  mkdirSync(target);
  const path = join(target, shape === 'file-link' ? 'target' : 'config.toml');
  if (shape === 'directory') {
    mkdirSync(path);
    writeFileSync(join(path, '.keep'), ''); // Track the directory in the worker checkout.
  } else writeFileSync(path, contents);
  if (shape === 'file-link') symlinkSync('target', join(dir, 'config.toml'));
  if (shape === 'directory-link') symlinkSync('policy', dir);
  fixtureGit(w, w.checkout, ['add', '.codex', ...(shape === 'directory-link' ? ['policy'] : [])]);
  fixtureGit(w, w.checkout, ['-c', 'user.name=Example', '-c', 'user.email=bot@example.invalid', 'commit', '-qm', 'Project config']);
}

for (const [profileNetwork, projectNetwork] of [[true, false], [false, true], [true, true], [false, undefined]]) {
  processTest(`project policy and worker profile intersect with profile=${profileNetwork}, project=${projectNetwork}`, () => {
    const w = boundedProfileWorld({ namedPolicy: !profileNetwork,
      profileSettings: `sandbox_workspace_write.network_access = ${profileNetwork}` });
    const config = projectNetwork === undefined ? 'sandbox_mode = "workspace-write"'
      : [`approval_policy = "${profileNetwork && projectNetwork ? 'never' : 'on-request'}"`, 'approvals_reviewer = "auto_review"', 'sandbox_mode = "workspace-write"',
        `sandbox_workspace_write.network_access = ${projectNetwork}`].join('\n');
    projectConfig(w, config);
    const r = w.cli('launch', '--task', '41', '--stage', 'implement');
    assert.equal(r.code, 0, r.text);
    const [attempt] = json(w.file('sessions.json'));
    const { sessionId } = waitForAttempt(w, attempt.id, 'sessionId');
    w.set((v) => { v.finish = [sessionId]; });
    waitForAttempt(w, attempt.id, 'endedAt');
    for (const command of ['sandbox', 'exec']) {
      const [{ argv, cwd }] = w.calls('codex', command);
      assert.ok(argv.includes('approval_policy="never"') && argv.includes('sandbox_mode="workspace-write"'));
      assert.equal(argv.includes('approvals_reviewer="auto_review"'), projectNetwork !== undefined);
      assert.deepEqual(argv.filter(arg => arg.startsWith('sandbox_workspace_write.network_access=')),
        [`sandbox_workspace_write.network_access=${profileNetwork && projectNetwork !== false}`]);
      assert.equal(readFileSync(join(cwd, '.codex', 'config.toml'), 'utf8'), config);
    }
  });
}

for (const [problem, contents, shape, reason = /project config/] of [
  ['read-only project', 'sandbox_mode = "read-only"'],
  ['full project access', 'sandbox_mode = "danger-full-access"'],
  ['project roots', 'sandbox_workspace_write.writable_roots=["/extra"]'],
  ['invalid network setting', 'sandbox_workspace_write.network_access=1'],
  ['invalid workspace section', 'sandbox_workspace_write=false'],
  ['unknown reviewer', 'approvals_reviewer="other"'],
  ['unsupported project approval', 'approval_policy="untrusted"'],
  ['unknown project field', 'example_setting = true'],
  ['linked project policy', '', 'file-link'],
  ['linked project directory', 'sandbox_mode = "workspace-write"', 'directory-link'],
  ['a directory at .codex/config.toml', '', 'directory', /non-regular project config/],
  ['malformed project TOML', 'sandbox_mode =', undefined, /invalid value/i],
]) {
  processTest(`Codex refuses ${problem} before probing`, () => {
    const w = boundedProfileWorld();
    projectConfig(w, contents, shape);
    const r = w.cli('launch', '--task', '41', '--stage', 'implement');
    assert.equal(r.code, 1, r.text);
    assert.equal(r.out.error, 'launch-failed');
    assert.match(r.out.detail, reason);
    assert.deepEqual(w.calls('codex'), []);
  });
}

for (const [problem, options, reason] of [
  ['extra profile roots', { profileSettings: '[sandbox_workspace_write]\nwritable_roots = ["/profile-root"]' }, /filesystem access outside the worktree/],
  ['full profile access', { profileSettings: 'sandbox_mode = "danger-full-access"' }, /bounded workspace/],
  ['conflicting profile network access', { profileSettings: '[sandbox_workspace_write]\nnetwork_access = true' }, /network access conflicts/],
  ['a read-only host', { hostSettings: 'sandbox_mode = "read-only"' }, /bounded workspace/],
  ['an unknown host workspace setting', { hostSettings: 'sandbox_workspace_write.unknown_setting = true' }, /filesystem access outside the worktree/],
  ['a named policy in the batch profile', { profileSettings: 'default_permissions = "profile-policy"' }, /bounded workspace/],
  ['an unsupported host permissions value', { namedPolicy: false, hostSettings: 'default_permissions = { mode = "custom" }' }, /bounded workspace/],
  ['no selected profile', { selection: 'none' }, /bounded workspace/],
  ['only a user-selected profile', { selection: 'user' }, /bounded workspace/],
]) {
  processTest(`Codex implement launch refuses ${problem}`, () => {
    const w = boundedProfileWorld(options);
    const launch = w.cli('launch', '--task', '41', '--stage', 'implement');
    assert.equal(launch.code, 1, launch.text);
    assert.equal(launch.out.error, 'launch-failed');
    assert.match(launch.out.detail, reason);
    assert.deepEqual(w.calls('codex'), []);
  });
}

processTest('Codex dispatch survives ticks, holds cap, and explicit relaunch and stop target one attempt', () => {
  const w = codexWorld();
  delete w.env.DEV_BATCH_IMPLEMENT;
  delete w.env.DEV_BATCH_IMPLEMENT_PROFILE;
  w.env.DEV_SKILLS_CONFIG = join(w.root, 'shared.json');
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({
    roles: { impl: { agent: 'codex', profile: 'batch', model: 'impl-model', effort: 'high' } },
  }));
  const libTask = { ...T41, repo: LIB };
  const init = w.initWith([T41, libTask]);
  assert.equal(init.code, 0, init.text);
  assert.equal(w.cli('config', 'cap=1').code, 0);
  writeFileSync(join(w.accts[0].dir, 'dev-batch-usage.json'), JSON.stringify({ five_hour: { used_percentage: 100 } }));
  const tick = () => { const r = w.cli('tick'); assert.equal(r.code, 0, r.text); return r.out; };
  const records = () => json(w.file('sessions.json'));
  assert.equal(tick().launched.length, 1);
  waitForAttempt(w, records()[0].id, 'sessionId');
  assert.equal(tick().launched.length, 0);
  const [first] = records();
  const checkLaunch = (rec, call) => {
    assert.equal(call.cwd, rec.worktree);
    assert.equal(rec.transport, 'codex');
    assert.equal(rec.profile, 'batch');
    assert.ok(call.argv.includes('--json'));
    assert.ok(call.argv.includes('model="impl-model"'));
    assert.ok(call.argv.includes('model_reasoning_effort="high"'));
    assert.equal(rec.effort, 'high');
    assert.ok(call.argv.includes('model_provider="test-provider"'));
    assert.ok(call.argv.some((arg) => arg.startsWith('model_providers.test-provider=') && arg.includes('https://example.invalid/api')));
    assert.equal(Number(readFileSync(join(w.root, `world.json.${rec.sessionId}`), 'utf8')), rec.pid);
    assert.ok(call.argv.includes('approval_policy="never"'));
    assert.ok(call.argv.includes('--ignore-user-config') && call.argv.includes('--ignore-rules'));
    assert.ok(call.argv.at(-1).startsWith(`/goal Execute from https://github.com/${rec.repo}/issues/41#issuecomment-1.`));
    assert.ok(call.argv.at(-1).includes(AUTH2));
    assert.match(rec.sessionId, /^[0-9a-f-]{36}$/);
    assert.ok(Date.parse(rec.lastActivity));
  };
  assert.equal(first.repo, REPO);
  checkLaunch(first, w.calls('codex', 'exec')[0]);
  const launch = (task) => w.cli('launch', '--task', task, '--stage', 'implement');
  assert.equal(launch(`${LIB}#41`).out.error, 'at-cap');
  assert.equal(launch('41').out.error, 'session-working');
  const stopped = w.cli('rm', '--task', '41', '--stop');
  assert.deepEqual(stopped.out?.stopped, [first.name], stopped.text);
  assert.equal(w.calls('codex', 'exec').length, 2);
  tick();
  const second = records().at(-1);
  assert.equal(second.repo, LIB);
  assert.equal(second.name, 'el-i41a');
  const named = waitForAttempt(w, second.id, 'named');
  assert.equal(json(join(w.env.CODEX_HOME, named.sessionId + '.thread')).name, 'el-i41a');
  assert.notEqual(second.worktree, first.worktree);
  assert.equal(w.calls('codex', 'exec')[1].cwd, second.worktree);
  const running = waitForAttempt(w, second.id, 'sessionId');
  w.set((v) => { v.finish = [running.sessionId]; });
  assert.equal(w.cli('pause').code, 0);
  waitForAttempt(w, second.id, 'endedAt');
  const r = launch(`${LIB}#41`);
  assert.equal(r.code, 0, r.text);
  tick();
  const replacement = records().at(-1);
  const native = waitForAttempt(w, replacement.id, 'sessionId');
  checkLaunch({ ...replacement, ...native }, w.calls('codex', 'exec')[2]);
  assert.notEqual(replacement.id, second.id);
  assert.equal(replacement.worktree, second.worktree);
  assert.equal(replacement.state, 'working');
  assert.equal(records().find((x) => x.id === second.id).exitCode, 0);
  assert.equal(w.calls('codex', 'exec').length, 3);
  assert.deepEqual(w.cli('rm', '--task', `${LIB}#41`, '--stop').out.stopped, [replacement.name]);
});

processTest('Codex launches refuse untrusted goals, missing authorization and unavailable bounds', () => {
  for (const problem of ['goal', 'authorization', 'policy', 'read-only', 'approval', 'project', 'probe', 'mcp']) {
    const w = codexWorld();
    assert.equal(w.initWith([T41]).code, 0);
    if (problem === 'goal') w.set((v) => { v.node.authorAssociation = 'NONE'; });
    if (problem === 'authorization') w.set((v) => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(AUTH2, ''); });
    if (problem === 'policy') w.profile('danger-full-access');
    if (problem === 'read-only') w.profile('read-only');
    if (problem === 'approval') writeFileSync(join(w.env.CODEX_HOME, 'batch.config.toml'), 'approval_policy = "bypass"');
    if (problem === 'project') {
      mkdirSync(join(w.checkout, '.codex'));
      writeFileSync(join(w.checkout, '.codex', 'config.toml'), '[mcp_servers.example]\ncommand = "example-tool"\n');
      for (const args of [['add', '.codex/config.toml'], ['-c', 'user.name=Example', '-c', 'user.email=bot@example.invalid', 'commit', '-qm', 'Project tools']]) {
        fixtureGit(w, w.checkout, args);
      }
    }
    if (problem === 'probe') w.set((v) => { v.probeFails = true; });
    if (problem === 'mcp') w.cli('config', 'mcp=tools.json');
    const t = w.cli('tick');
    assert.deepEqual(t.out.launched, [], problem);
    const r = w.cli('launch', '--task', '41', '--stage', 'implement');
    assert.equal(r.code, 1, r.text);
    assert.equal(w.calls('codex', 'exec').length, 0, problem);
    assert.equal(w.calls('claude', '--bg').length, 0, problem);
  }
});

processTest('an ambiguous Codex worker cannot be signalled or replaced', () => {
  const w = codexWorld();
  assert.equal(w.initWith([T41]).code, 0);
  assert.equal(w.cli('tick').out.launched.length, 1);
  const [record] = json(w.file('sessions.json'));
  const file = w.file(`codex/${record.id}.json`);
  // After the native thread event, the fixture is silent until explicitly finished.
  const identity = waitForAttempt(w, record.id, 'named');
  writeFileSync(file, JSON.stringify({ ...identity, birth: 'different-process' }));
  assert.deepEqual(w.cli('tick').out.launched, []);
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'implement').out.error, 'session-unknown');
  assert.deepEqual(w.cli('rm', '--task', '41', '--stop').out.stopFailed, [record.name]);
  assert.equal(existsSync(w.file(`codex/${record.id}.stop`)), false);
  assert.equal(w.calls('codex', 'exec').length, 1);
  process.kill(identity.pid, 0);
  writeFileSync(file, JSON.stringify(identity));
  assert.deepEqual(w.cli('rm', '--task', '41', '--stop').out.stopped, [record.name]);
});

processTest('Codex retries once through a linked batch state directory, then queues one failure judgment', () => {
  const w = codexWorld();
  const storage = join(w.root, 'state-storage');
  mkdirSync(storage);
  symlinkSync(storage, w.env.XDG_STATE_HOME, 'dir');
  assert.equal(w.initWith([T41]).code, 0);
  const tick = () => w.cli('tick').out;
  const first = tick().launched[0];
  const saved = json(w.file('sessions.json'))[0].worktree;
  assert.equal(saved, join(w.dir, 'worktrees', REPO, '41'));
  writeFileSync(join(saved, 'draft'), 'retain on retry');
  const finish = (exitCode) => {
    const record = json(w.file('sessions.json')).at(-1);
    const running = waitForAttempt(w, record.id, 'sessionId');
    w.set((v) => { v.finish = [running.sessionId]; v.exitCode = exitCode; });
    assert.equal(waitForAttempt(w, record.id, 'endedAt').exitCode, exitCode);
    return tick();
  };
  w.set(v => { v.agents[w.accts[0].dir] = [{ name: 'er-i41a2', id: 'cafefeed', state: 'working', cwd: w.checkout }]; });
  const retry = finish(0).launched[0];
  assert.deepEqual([first, retry], ['er-i41a', 'er-i41a3']);
  assert.equal(json(w.file('sessions.json')).at(-1).worktree, saved);
  assert.equal(readFileSync(join(saved, 'draft'), 'utf8'), 'retain on retry');
  assert.ok(finish(7).events.some((e) => e.type === 'stage-failed'));
  tick();
  assert.deepEqual(json(w.file('sessions.json')).map((x) => [x.attempt, x.exitCode]), [[1, 0], [2, 7]]);
  assert.equal(lines(w.file('events.jsonl')).filter((e) => e.type === 'stage-failed').length, 1);
  assert.equal(w.calls('claude', '--bg').length, 0);
  w.set(v => { v.node = mergedTask(); });
  assert.equal(tick().complete, true);
  for (const rec of json(w.file('sessions.json'))) {
    assert.equal(json(join(w.env.CODEX_HOME, rec.sessionId + '.thread')).archived, false);
  }
});

function mergedTask(repo = REPO) {
  const node = refinedNode(repo, 41);
  Object.assign(node, { state: 'CLOSED', stateReason: 'COMPLETED' });
  Object.assign(node.closedByPullRequestsReferences.nodes[0], { state: 'MERGED', merged: true, mergedAt: new Date().toISOString() });
  return node;
}

processTest('automatic and explicit launches respect a live managed name in another batch', () => {
  const w = codexWorld();
  assert.equal(w.initWith([T41]).code, 0);
  const tick = () => w.cli('tick', '--batch', w.dir).out;
  assert.deepEqual(tick().launched, ['er-i41a']);
  const [first] = json(w.file('sessions.json'));
  const own = waitForAttempt(w, first.id, 'named');
  const second = w.cli('init', '--src', '50', '--tasks', w.tasks([T41]), '--settings', '{}', '--authorization', AUTH2);
  assert.equal(second.code, 0, second.text);
  const dir = second.out.dir;
  assert.deepEqual(w.cli('tick', '--batch', dir).out.launched, ['er-i41a2']);
  const [rec] = json(join(dir, 'sessions.json'));
  assert.equal(w.cli('stop', '--attempt', rec.id, '--batch', dir).code, 0);
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'implement', '--batch', dir).out.launched, 'er-i41a3');
  assert.equal(json(join(w.env.CODEX_HOME, own.sessionId + '.thread')).name, 'er-i41a');
  assert.equal(w.cli('stop', '--attempt', first.id, '--batch', w.dir).code, 0);
  assert.equal(w.cli('stop', '--attempt', json(join(dir, 'sessions.json')).at(-1).id, '--batch', dir).code, 0);
});

processTest('a Codex exit hands a matching open PR to review once', () => {
  const w = codexWorld();
  reviewSnapshot(w.accts[0].dir, 10, 10);
  assert.equal(w.initWith([T41]).code, 0);
  assert.equal(w.cli('tick').out.launched.length, 1);
  w.set((v) => { v.node = refinedNode(REPO, 41); });
  assert.deepEqual(w.cli('tick').out.launched, []);
  const [rec] = json(w.file('sessions.json'));
  const running = waitForAttempt(w, rec.id, 'sessionId');
  w.set((v) => { v.finish = [running.sessionId]; });
  waitForAttempt(w, rec.id, 'endedAt');
  w.cli('tick');
  w.cli('tick');
  assert.deepEqual(w.calls('claude', '--bg').map((c) => c.argv.at(-1)), ['/dev-review-pr pr=50 10 codex claude']);
  assert.equal(w.calls('codex', 'exec').length, 1);
});

processTest('bounded edits reach the coordinator for a task-branch commit, push and PR', () => {
  const w = codexWorld();
  reviewSnapshot(w.accts[0].dir, 10, 10);
  w.env.STUB_BOUNDED_EDIT = fileURLToPath(new URL('./fixtures/bounded-edit.py', import.meta.url));
  fixtureGit(w, w.checkout, ['config', 'user.name', 'Fixture']);
  fixtureGit(w, w.checkout, ['config', 'user.email', 'fixture@example.invalid']);
  const base = fixtureGit(w, w.checkout, ['branch', '--show-current']);
  const grant = AUTH2.replace('implement,', 'implement on a task branch, commit, push it and open a PR,');
  w.set((v) => { v.node.comments.nodes[0].body += '\n' + '例'.repeat(45000); });
  assert.equal(w.initWith([T41], [], grant).code, 0);
  assert.equal(w.cli('tick').out.launched.length, 1);
  const [rec] = json(w.file('sessions.json'));
  const running = waitForAttempt(w, rec.id, 'sessionId');
  assert.equal(w.cli('status').out.sessions[0].state, 'working');
  const [{ argv }] = w.calls('codex', 'exec');
  const account = w.env.CODEX_HOME;
  const threadPath = join(account, running.sessionId + '.thread');
  const otherId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const other = { ...json(threadPath), id: otherId, name: 'user session' };
  saveJson(join(account, otherId + '.thread'), other);
  waitForAttempt(w, rec.id, 'named');
  assert.equal(json(threadPath).name, rec.name);
  assert.equal(w.ledger().rows[0].session, rec.name);
  assert.equal(json(threadPath).turns[0].text.split('\n')[0], w.get().node.body.split('\n').find(l => l.startsWith('/goal ')));
  const policy = Object.fromEntries(argv.filter((value, i) => argv[i - 1] === '-c').map((value) => {
    const eq = value.indexOf('=');
    return [value.slice(0, eq), value.slice(eq + 1)];
  }));
  assert.equal(policy.sandbox_mode, '"workspace-write"');
  assert.equal(policy.approval_policy, '"never"');
  assert.equal(policy['sandbox_workspace_write.network_access'], 'false');
  assert.equal(policy['sandbox_workspace_write.exclude_slash_tmp'], 'true');
  assert.equal(policy['sandbox_workspace_write.exclude_tmpdir_env_var'], 'true');
  assert.equal(policy['sandbox_workspace_write.writable_roots'], undefined);
  assert.equal(readFileSync(join(w.root, `world.json.${running.sessionId}.task`), 'utf8'), w.get().node.comments.nodes[0].body);
  w.set((v) => { v.finish = [running.sessionId]; v.readyForHandoff = true; });
  const ended = waitForAttempt(w, rec.id, 'endedAt');
  assert.deepEqual([ended.exitCode, ended.handoff], [0, true], readFileSync(w.file(`codex/${rec.id}.stderr`), 'utf8'));
  const event = w.cli('tick').out.events.find((e) => e.type === 'implement-handoff');
  assert.equal(event.task, 41);
  assert.ok(event.detail.includes(rec.name));
  assert.ok(w.cli('wait', '--timeout', '1').out.events.some((e) => e.at === event.at && e.type === event.type));
  assert.deepEqual(w.cli('tick').out.launched, []);
  assert.equal(w.ledger().rows[0].status, 'implementing');
  assert.equal(lines(w.file('events.jsonl')).filter((e) => e.type === 'implement-handoff').length, 1);
  assert.equal(w.calls('codex', 'exec').length, 1);

  assert.equal(json(threadPath).archived, false);
  // Perform the documented coordinator handoff. Only the two hosting commands are faked.
  const git = (...args) => fixtureGit(w, rec.worktree, args);
  assert.equal(readFileSync(join(rec.worktree, '.git'), 'utf8').trimEnd(), 'gitdir: ' + rec.gitDir);
  assert.equal(readFileSync(join(rec.gitDir, 'gitdir'), 'utf8').trimEnd(), join(rec.worktree, '.git'));
  assert.equal(git('rev-parse', 'HEAD'), rec.startHead);
  const branch = 'task-41';
  git('switch', '-c', branch);
  git('add', '--', 'feature.txt');
  git('commit', '-m', 'Implement fixture task');
  const head = git('rev-parse', 'HEAD');
  assert.equal(git('show', 'HEAD:feature.txt'), 'ready for review');
  assert.equal(git('rev-parse', 'HEAD^'), rec.startHead);
  assert.equal(fixtureGit(w, w.checkout, ['rev-parse', base]), rec.startHead);
  w.set((v) => { v.expectedPR = refinedNode(REPO, 41); });
  stubBin(join(w.root, 'bin'), 'git', `
${saveJson}
if (argv[0] === 'push') {
  require('node:assert/strict').deepEqual(argv, ['push', 'origin', '${head}:refs/heads/${branch}']);
  const v = fixture(); v.remoteHead = '${head}'; saveJson(env.STUB_FIXTURE, v);
} else { ${GIT} }`);
  stubBin(join(w.root, 'bin'), 'gh', `
if (argv[0] === 'pr') {
  ${saveJson}
  const v = fixture();
  require('node:assert/strict').deepEqual(argv, ['pr', 'create', '--repo', '${REPO}', '--base', '${base}', '--head', '${branch}', '--title', 'Fixture', '--body-file', env.STUB_PR_BODY]);
  require('node:assert/strict').equal(fs.readFileSync(env.STUB_PR_BODY, 'utf8'), 'Closes #41');
  require('node:assert/strict').equal(v.remoteHead, '${head}');
  v.node = v.expectedPR; v.node.closedByPullRequestsReferences.nodes[0].headRefOid = v.remoteHead;
  saveJson(env.STUB_FIXTURE, v);
} else { ${GH} }`);
  w.env.STUB_PR_BODY = join(w.root, 'pr.md');
  writeFileSync(w.env.STUB_PR_BODY, 'Closes #41');
  const hosting = (cmd, args) => {
    const r = spawnSync(join(w.root, 'bin', cmd), args, { cwd: rec.worktree, env: w.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  hosting('git', ['push', 'origin', head + ':refs/heads/' + branch]);
  hosting('gh', ['pr', 'create', '--repo', REPO, '--base', base, '--head', branch, '--title', 'Fixture', '--body-file', w.env.STUB_PR_BODY]);
  assert.equal(w.cli('pause').code, 0);
  w.cli('tick');
  assert.equal(json(threadPath).archived, false);
  w.set(v => { v.node.labels = { totalCount: 1, nodes: [{ name: 'hold' }] }; });
  assert.equal(w.cli('resume').code, 0);
  w.cli('tick');
  assert.equal(json(threadPath).archived, false);
  w.set(v => { v.node.labels = { totalCount: 0, nodes: [] }; });
  w.env.CODEX_HOME = w.root; // A restarted loop must still use the launch account.
  w.set(v => { v.failMethod = 'thread/archive'; });
  assert.ok(w.cli('tick').out.events.some(e => e.type === 'codex-thread-error' && /archive/.test(e.detail)));
  assert.equal(json(threadPath).archived, false);
  w.set(v => { delete v.failMethod; });
  const index = w.file('sessions.json');
  const beforeAck = json(index);
  w.cli('tick');
  assert.equal(json(threadPath).archived, true);
  assert.deepEqual(json(threadPath).turns, other.turns);
  writeFileSync(index, JSON.stringify(beforeAck)); // Lost the successful closeout acknowledgement.
  w.cli('tick');
  assert.equal(json(index).find(r => r.id === rec.id).archived, true);
  assert.deepEqual(json(join(account, otherId + '.thread')), other);
  assert.deepEqual(w.calls('claude', '--bg').map((c) => c.argv.at(-1)), ['/dev-review-pr pr=50 10 codex claude']);
});

processTest('a tick retries a failed native rename in its launch account while the same attempt runs', () => {
  const w = codexWorld();
  w.set(v => { v.failMethod = 'thread/name/set'; });
  assert.equal(w.initWith([T41]).code, 0);
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'implement').code, 0);
  const [rec] = json(w.file('sessions.json'));
  const running = waitForAttempt(w, rec.id, 'renameError');
  const file = join(w.env.CODEX_HOME, running.sessionId + '.thread');
  const other = { ...json(file), id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', name: 'user session' };
  const otherPath = join(w.env.CODEX_HOME, other.id + '.thread');
  saveJson(otherPath, other);
  w.env.CODEX_HOME = w.root;
  assert.equal(json(file).name, null);
  w.cli('tick');
  assert.equal(lines(w.file('events.jsonl')).filter(e => e.type === 'codex-thread-error' && /name/.test(e.detail)).length, 1);
  const now = Date.now();
  scheduledTick(w, now);
  const calls = w.calls('codex', 'app-server').length;
  scheduledTick(w, now + 300_000);
  assert.equal(w.calls('codex', 'app-server').length, calls);
  w.set(v => { delete v.failMethod; });
  scheduledTick(w, now + 3600_000);
  assert.equal(json(file).name, 'er-i41a');
  assert.deepEqual(json(otherPath), other);
  assert.equal(w.calls('codex', 'exec').length, 1);
  assert.equal(w.cli('stop', '--attempt', rec.id).code, 0);
  assert.equal(json(file).archived, false);
});

for (const problem of ['missing', 'ambiguous']) {
  processTest('a completed job with ' + problem + ' native identity reports the blocker', () => {
    const w = codexWorld();
    const otherId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
    w.set(v => { if (problem === 'missing') v.missingIdentity = true; else v.otherId = otherId; });
    const mixed = problem === 'ambiguous';
    assert.equal(w.initWith(mixed ? [T41, { ...T41, repo: LIB }] : [T41]).code, 0);
    assert.equal(w.cli('config', 'cap=1').code, 0);
    assert.equal(w.cli('tick').out.launched.length, 1);
    const [rec] = json(w.file('sessions.json'));
    const account = w.env.CODEX_HOME;
    const until = Date.now() + 5000;
    let file;
    while (!(file = readdirSync(account).find(f => f.endsWith('.thread')))) {
      assert.ok(Date.now() < until);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    const own = json(join(account, file));
    const other = { ...own, id: otherId, name: 'user session' };
    saveJson(join(account, otherId + '.thread'), other);
    w.set(v => { v.finish = [own.id]; v.node = mergedTask(); });
    waitForAttempt(w, rec.id, 'endedAt');
    w.set(v => { delete v.otherId; });
    const tick = () => w.cli('tick', '--batch', w.dir).out;
    const closed = tick();
    assert.ok(closed.events.some(e => e.type === 'codex-thread-error' && e.detail.includes(problem)));
    if (mixed) {
      assert.deepEqual(closed.launched, ['el-i41a']);
      const next = json(w.file('sessions.json')).at(-1);
      const { sessionId } = waitForAttempt(w, next.id, 'named');
      w.set(v => { v.finish = [sessionId]; v.nodes[LIB + '#41'] = mergedTask(LIB); });
      waitForAttempt(w, next.id, 'endedAt');
      assert.equal(tick().complete, true);
      assert.equal(json(join(account, sessionId + '.thread')).archived, true);
    }
    assert.equal(tick().complete, true);
    assert.ok(existsSync(w.file('summary.json')));
    const [ended] = json(w.file('sessions.json'));
    assert.ok(!ended.archivePending && ended.archiveBlocked.includes(problem));
    assert.equal(lines(w.file('events.jsonl')).filter(e => e.type === 'codex-thread-error').length, 1);
    assert.equal(json(join(account, file)).archived, false);
    assert.deepEqual(json(join(account, otherId + '.thread')), other);
  });
}

for (const outcome of ['recovered', 'unavailable', 'removed']) {
  processTest('a pending archive on a terminal row is ' + outcome, () => {
    const w = codexWorld();
    assert.equal(w.initWith([T41]).code, 0);
    const tick = () => w.cli('tick', '--batch', w.dir).out;
    assert.equal(tick().launched.length, 1);
    const [rec] = json(w.file('sessions.json'));
    const { sessionId } = waitForAttempt(w, rec.id, 'named');
    w.set(v => {
      v.finish = [sessionId];
      v.node = outcome === 'removed' ? refinedNode(REPO, 41) : mergedTask();
      v.failMethod = 'thread/archive';
    });
    waitForAttempt(w, rec.id, 'endedAt');
    assert.equal(tick().complete, false);
    assert.equal(json(w.file('sessions.json'))[0].archivePending, true);
    if (outcome === 'removed') {
      assert.equal(w.cli('rm', '--task', '41').code, 0);
    } else {
      if (outcome === 'unavailable') assert.equal(tick().complete, true);
      w.set(v => { delete v.failMethod; });
    }
    assert.equal(tick().complete, true);
    assert.ok(existsSync(w.file('summary.json')));
    assert.ok(!json(w.file('sessions.json'))[0].archivePending);
    assert.equal(json(join(w.env.CODEX_HOME, sessionId + '.thread')).archived, outcome !== 'removed');
    assert.equal(lines(w.file('events.jsonl')).filter(e => e.type === 'codex-thread-error').length, 1);
  });
}

processTest('a merge while the worker runs waits for its exit and the issue hold to clear', () => {
  const w = codexWorld();
  assert.equal(w.initWith([T41]).code, 0);
  const tick = () => w.cli('tick', '--batch', w.dir).out;
  assert.deepEqual(tick().launched, ['er-i41a']);
  const [rec] = json(w.file('sessions.json'));
  const { sessionId } = waitForAttempt(w, rec.id, 'named');
  const thread = () => json(join(w.env.CODEX_HOME, sessionId + '.thread'));
  w.set(v => { v.node = mergedTask(); v.node.labels = { totalCount: 1, nodes: [{ name: 'hold' }] }; });
  assert.equal(tick().complete, false);
  assert.equal(w.ledger().rows[0].status, 'merged');
  assert.equal(thread().archived, false);
  w.set(v => { v.finish = [sessionId]; });
  waitForAttempt(w, rec.id, 'endedAt');
  assert.equal(tick().complete, false);
  assert.equal(thread().archived, false);
  w.set(v => { v.node.labels = { totalCount: 0, nodes: [] }; });
  assert.equal(tick().complete, true);
  assert.equal(thread().archived, true);
});

processTest('failed Codex startup without a native thread gets the ordinary stage retry and failure', () => {
  const w = codexWorld();
  stubBin(join(w.root, 'bin'), 'codex', "if (argv[0] === 'exec') process.exit(7);");
  assert.equal(w.initWith([T41]).code, 0);
  for (const name of ['er-i41a', 'er-i41a2']) {
    assert.deepEqual(w.cli('tick').out.launched, [name]);
    const rec = json(w.file('sessions.json')).at(-1);
    assert.equal(waitForAttempt(w, rec.id, 'endedAt').exitCode, 7);
  }
  assert.ok(w.cli('tick').out.events.some(e => e.type === 'stage-failed'));
  assert.ok(!lines(w.file('events.jsonl')).some(e => e.type === 'codex-thread-error'));
});

processTest('a failed Codex executable launch records the existing launch failure', () => {
  const w = codexWorld();
  stubBin(join(w.root, 'bin'), 'codex', "if (argv[0] === 'sandbox') fs.unlinkSync(process.argv[1]);");
  assert.equal(w.initWith([T41]).code, 0);
  const result = w.cli('tick').out;
  assert.deepEqual(result.launched, []);
  assert.equal(result.events.filter((e) => e.type === 'launch-failed').length, 1);
  assert.equal(w.calls('codex', 'exec').length, 0);
});

processTest('a running Codex attempt with four hours of unchanged GitHub facts raises one stall', () => {
  const w = codexWorld();
  assert.equal(w.initWith([T41]).code, 0);
  assert.equal(w.cli('tick').out.launched.length, 1);
  const records = json(w.file('sessions.json'));
  const start = Date.parse(records[0].startedAt);
  assert.ok(!scheduledTick(w, start + 4 * 3600_000 - 1).events.some((e) => e.type === 'stall'));
  assert.ok(scheduledTick(w, start + 4 * 3600_000).events.some((e) => e.type === 'stall'));
  assert.ok(!scheduledTick(w, start + 5 * 3600_000).events.some((e) => e.type === 'stall'));
  assert.deepEqual(w.cli('rm', '--task', '41', '--stop').out.stopped, [records[0].name]);
});

test('Claude remains the default implement worker and handles refine when Codex implements', () => {
  for (const transport of [undefined, 'claude', 'codex']) {
    const w = world();
    assert.equal(w.init().code, 0);
    const s = savedSettings(json(w.file('settings.json')));
    if (transport) s.impl = transport;
    else { delete s.impl; delete s.impl_profile; }
    writeFileSync(w.file('settings.json'), JSON.stringify(s));
    if (transport !== 'codex') w.set((v) => { v.node = { ...refinedNode(REPO, 41), closedByPullRequestsReferences: { nodes: [] } }; });
    const result = w.cli('tick');
    assert.equal(result.code, 0, result.text);
    const [call] = w.calls('claude', '--bg');
    assert.equal(call.cwd, w.checkout);
    assert.match(call.argv.at(-1), transport === 'codex' ? /^\/dev-refine-issue 41/ : /^\/goal Execute from /);
    assert.match(activeSummary(w.body()), /Refine: native Claude/);
  }
});

processTest('takeover keeps the live Codex attempt and a late stop targets only its original ID', async () => {
  const w = codexWorld();
  assert.equal(w.initWith([T41]).code, 0);
  assert.equal(w.cli('tick').out.launched.length, 1);
  w.cli('pause');
  writeFileSync(w.file('sessions.json'), '[]'); // the per-attempt journal still identifies the worker on this host
  const takeover = w.cli('takeover');
  assert.equal(takeover.code, 0, takeover.text);
  await stopLoopOf(w, w.dir, takeover);
  const [active] = w.cli('status').out.sessions;
  assert.equal(active.transport, 'codex');
  assert.match(active.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(w.calls('codex', 'exec').length, 1);
  const [beforeExit] = json(w.file('sessions.json'));
  const retired = w.cli('stop', '--attempt', active.id);
  assert.equal(retired.code, 0, retired.text);
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'implement').code, 0);
  const [next] = w.cli('status').out.sessions;
  assert.notEqual(active.id, next.id);
  // Reconcile the old exit after the replacement started, as with a delayed observation of the first attempt.
  const index = w.file('sessions.json');
  writeFileSync(index, JSON.stringify(json(index).map((r) => r.id === active.id ? beforeExit : r)));
  assert.deepEqual(w.cli('tick').out.launched, []);
  assert.deepEqual(json(index).map((r) => [r.id, r.state]), [[active.id, 'stopped'], [next.id, 'working']]);
  assert.equal(w.cli('stop', '--attempt', active.id).code, 0);
  assert.equal(w.cli('status').out.sessions[0].id, next.id);
  assert.equal(w.cli('stop', '--attempt', next.id).code, 0);
});

processTest('AC-2 case 3 counterpart: explicit Codex implement launch sends a 4001-unit goal to codex exec', () => {
  const w = codexWorld();
  const original = w.get().node.body.split('\n').find((line) => line.startsWith('/goal '));
  const goal = original.padEnd('/goal '.length + 4001, 'x');
  assert.equal(goal.slice('/goal '.length).trim().length, 4001);
  w.set((v) => { v.node.body = v.node.body.replace(original, goal); });
  const init = w.initWith([T41]);
  assert.equal(init.code, 0, init.text);

  const result = w.cli('launch', '--task', '41', '--stage', 'implement');
  assert.equal(result.code, 0, result.text);
  const [attempt] = json(w.file('sessions.json'));
  const { sessionId } = waitForAttempt(w, attempt.id, 'sessionId');
  w.set((v) => { v.finish = [sessionId]; });

  const calls = w.calls('codex', 'exec');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].argv.at(-1).split('\n').includes(goal));
  assert.equal(w.calls('claude', '--bg').length, 0);
  assert.ok(!lines(w.file('events.jsonl')).some((event) => event.type === 'launch-refused'));
});

test('explicit Codex implementation requires a current ready verdict and an issue awaiting its PR', () => {
  for (const problem of ['stale', 'pr']) {
    const w = codexWorld();
    assert.equal(w.initWith([T41]).code, 0);
    w.set((v) => {
      if (problem === 'pr') v.node = refinedNode(REPO, 41);
      else v.node.comments.nodes[1].body = v.node.comments.nodes[1].body.replace('state=ready', 'state=owner');
    });
    assert.equal(w.cli('launch', '--task', '41', '--stage', 'implement').code, 1, problem);
    assert.equal(w.calls('codex', 'exec').length, 0);
  }
});

test('malformed stored implement settings cannot launch a fallback worker', () => {
  for (const pair of [{ impl: 'other' }, { impl: 'claude', impl_profile: 'batch' }, { impl_profile: 'not/valid' }]) {
    const w = codexWorld();
    assert.equal(w.initWith([T41]).code, 0);
    const s = savedSettings(json(w.file('settings.json')));
    writeFileSync(w.file('settings.json'), JSON.stringify({ ...s, ...pair }));
    assert.deepEqual(w.cli('tick').out.launched, []);
    assert.equal(w.cli('launch', '--task', '41', '--stage', 'implement').code, 1);
    assert.equal(w.calls('codex', 'exec').length + w.calls('claude', '--bg').length, 0);
  }
});

test('shared settings supply stored values and sources but cannot authorize a launch', () => {
  const w = world();
  w.env.DEV_SKILLS_CONFIG = fileURLToPath(new URL('../../../tests/settings.json', import.meta.url));
  const init = (...flags) => w.cli('init', '--src', '40', '--tasks', w.tasks([{ issue: 41, title: 'Example', deps: [] }]),
    '--settings', '{}', ...flags);
  const refused = init('--authorization', AUTH.replace(', and squash merge each approval-eligible PR.', '.'));
  assert.deepEqual([refused.code, refused.out.error], [1, 'merge-not-authorized'], refused.text);
  assert.equal(w.body(), 'Intro text.\n');
  assert.equal(existsSync(w.dir), false);
  const created = init();
  assert.equal(created.code, 0, created.text);
  w.env.DEV_BATCH_CAP = '8';
  const view = w.cli('config');
  assert.equal(view.code, 0, view.text);
  assert.deepEqual([view.out.settings.cap, view.out.sources.cap], [3, 'file']);
  assert.equal(view.out.sources.merge, 'file');
  const ask = w.cli('ask', 'config');
  assert.equal(ask.code, 0, ask.text);
  assert.equal(ask.out.settings.cap, 3);
  assert.equal(view.out.settings.model, '$(touch sentinel)');
  assert.equal(existsSync(join(w.root, 'sentinel')), false);
  const launch = w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.deepEqual([launch.code, launch.out.error], [1, 'not-authorized'], launch.text);
  assert.deepEqual(w.calls('claude', '--bg'), []);

  assert.equal(w.cli('config', '--authorization', AUTH).code, 0);
  const started = w.cli('launch', '--task', '41', '--stage', 'refine');
  assert.equal(started.code, 0, started.text);
  const [{ argv }] = w.calls('claude', '--bg');
  assert.equal(argv[argv.indexOf('--model') + 1], '$(touch sentinel)');
  assert.equal(existsSync(join(w.checkout, 'sentinel')), false);
});

test('shared Claude routes use eligible role accounts and leave the active coordinator in place', () => {
  for (const stage of ['implement', 'review']) {
    const w = world({ accounts: ['A1', 'A2', 'A3'] });
    delete w.env.DEV_BATCH_ACCOUNTS;
    if (stage === 'review') for (const a of w.accts) reviewSnapshot(a.dir, 10, 10);
    w.env.DEV_SKILLS_CONFIG = join(w.root, 'roles.json');
    writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts: w.accts, roles: {
      coordinator: { agent: 'claude', accounts: ['A3'] },
      impl: { agent: 'claude', accounts: ['A2', 'A3'], model: 'build-model', effort: 'low' },
      reviewer: { agent: 'claude', accounts: ['A2', 'A3'], model: 'check-model', effort: 'high' },
      fixer: { agent: 'codex', profile: 'fix-profile', effort: 'medium' },
    } }));
    w.set((v) => {
      v.loggedOut = [w.accts[1].dir, w.accts[2].dir];
      v.node = refinedNode(REPO, 41);
      if (stage === 'implement') v.node.closedByPullRequestsReferences.nodes = [];
    });
    assert.equal(w.init().code, 0);
    const stored = json(w.file('settings.json'));
    assert.deepEqual([stored.impl, stored.fixer, stored.roleAccounts.impl, stored.sources.accounts],
      ['claude', 'codex', ['A2', 'A3'], 'shared']);
    assert.match(activeSummary(w.body()), /Active coordinator: unknown · session unknown · Claude account unknown/);
    assert.equal(w.cli('handover').code, 1);
    w.set((v) => { v.loggedOut = [w.accts[1].dir]; }); // A3 signs in before the stage launches.
    writeFileSync(w.env.DEV_SKILLS_CONFIG, '{}');
    assert.equal(w.cli('tick').code, 0);
    const [call] = w.calls('claude', '--bg');
    assert.equal(call.env.CLAUDE_CONFIG_DIR, w.accts[2].dir);
    if (stage === 'implement') {
      assert.equal(call.argv[call.argv.indexOf('--model') + 1], 'build-model');
      assert.equal(call.argv[call.argv.indexOf('--effort') + 1], 'low');
    } else {
      assert.match(call.argv.at(-1), /10 claude codex$/);
      assert.deepEqual([call.env.DEV_REVIEW_PR_FIXER_PROFILE, call.env.DEV_REVIEW_PR_FIXER_EFFORT,
        call.env.DEV_REVIEW_PR_REVIEWER_MODEL], ['fix-profile', 'medium', 'check-model']);
    }
  }
});

test('config follows a provider switch for inherited role fields and preserves explicit overrides', () => {
  const w = world();
  w.env.DEV_SKILLS_CONFIG = join(w.root, 'roles.json');
  const claude = { agent: 'claude', model: 'opus', effort: 'high' };
  const roles = { reviewer: claude, impl: claude, fixer: { agent: 'codex', profile: 'fix' } };
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ roles, 'dev-batch': { impl_effort: 'low' } }));
  assert.equal(w.init().code, 0);
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ roles }));
  const args = ['reviewer=codex', 'impl=codex', 'fixer=claude', 'fixer_model=custom'];
  for (const argv of [['ask', 'config', ...args], ['config', ...args], ['config']]) {
    const r = w.cli(...argv);
    assert.equal(r.code, 0, r.text);
    const { settings: s, sources } = r.out;
    assert.deepEqual([s.reviewer_model, s.reviewer_effort, s.impl_model, s.fixer_profile], [null, null, null, null]);
    assert.deepEqual([sources.reviewer_model, sources.reviewer_effort, s.impl_effort, sources.impl_effort, s.fixer_model],
      ['default', 'default', 'low', 'file', 'custom']);
  }
  const back = w.cli('config', 'reviewer=claude', 'reviewer_effort=medium');
  assert.equal(back.code, 0, back.text);
  assert.deepEqual([back.out.settings.reviewer_model, back.out.sources.reviewer_model, back.out.settings.reviewer_effort, back.out.sources.reviewer_effort],
    ['opus', 'shared', 'medium', 'config']);
});

test('init and config refuse an empty Claude account intersection before writing settings', () => {
  const w = world({ accounts: ['Alpha', 'Beta'] });
  delete w.env.DEV_BATCH_ACCOUNTS;
  w.env.DEV_SKILLS_CONFIG = join(w.root, 'roles.json');
  const beta = { agent: 'claude', accounts: ['Beta'] };
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts: w.accts, roles: {
    impl: beta, reviewer: beta, fixer: { agent: 'claude', accounts: ['Alpha'] },
  } }));
  const refused = (result, reason) => {
    assert.equal(result.code, 2, result.text);
    assert.match(result.out.detail, reason);
  };
  const review = /review:.*roles\.reviewer\.accounts and roles\.fixer\.accounts/;
  const impl = /implement:.*roles\.impl\.accounts/;
  refused(w.init(), review);
  w.env.DEV_BATCH_REVIEWER = 'codex';
  w.env.DEV_BATCH_ACCOUNTS = JSON.stringify([w.accts[0]]);
  refused(w.init(), impl);
  assert.equal(existsSync(w.dir), false);
  delete w.env.DEV_BATCH_ACCOUNTS;
  assert.equal(w.init().code, 0);
  const path = w.file('settings.json');
  const before = readFileSync(path, 'utf8');
  writeFileSync(w.env.DEV_SKILLS_CONFIG, '{}');
  // #201 D5: on config the refusal names the batch's config keys.
  refused(w.cli('ask', 'config reviewer=claude'), /review:.*reviewer_accounts and fixer_accounts/);
  refused(w.cli('config', 'reviewer=claude'), /review:.*reviewer_accounts and fixer_accounts/);
  const pool = `accounts=${JSON.stringify([w.accts[0]])}`;
  refused(w.cli('config', pool), /implement:.*impl_accounts/);
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal(w.cli('config', pool, 'impl=codex').code, 0);
});

const ROLE_LISTS = ['impl_accounts', 'reviewer_accounts', 'fixer_accounts'];
const roleLists = (out) => ROLE_LISTS.map((key) => [key, out.settings[key], out.sources[key]]);

test('#201 AC-1, AC-3 and AC-5: a saved reviewer list narrows review launches until config reviewer_accounts=none clears it', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  delete w.env.DEV_BATCH_ACCOUNTS;
  for (const a of w.accts) reviewSnapshot(a.dir, 10, 10);
  w.env.DEV_SKILLS_CONFIG = join(w.root, 'roles.json');
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts: w.accts, roles: { reviewer: { agent: 'claude', accounts: ['A2'] } } }));
  w.set((v) => { v.loggedOut = [w.accts[1].dir]; v.node = refinedNode(REPO, 41); }); // the only listed reviewer account is ineligible
  assert.equal(w.init().code, 0);
  writeFileSync(w.env.DEV_SKILLS_CONFIG, '{}');
  const path = w.file('settings.json');
  assert.deepEqual([json(path).roleAccounts, json(path).sources.reviewer_accounts], [{ reviewer: ['A2'] }, 'shared']);
  assert.deepEqual(roleLists(w.cli('config').out),
    [['impl_accounts', null, 'default'], ['reviewer_accounts', ['A2'], 'shared'], ['fixer_accounts', null, 'default']]);
  const saved = json(path); // as saved before #201: the list without its source
  delete saved.sources.reviewer_accounts;
  writeFileSync(path, JSON.stringify(saved));
  assert.deepEqual(roleLists(w.cli('config').out)[1], ['reviewer_accounts', ['A2'], 'stored']);
  assert.equal(w.cli('tick').code, 0);
  assert.match(activeSummary(w.body()), /Review session: Claude .*Claude pool A2 \(/);
  assert.deepEqual(w.calls('claude', '--bg'), []);

  const before = lines(w.file('events.jsonl')).length;
  const cleared = w.cli('config', 'reviewer_accounts=none');
  assert.equal(cleared.code, 0, cleared.text);
  assert.deepEqual(roleLists(cleared.out)[1], ['reviewer_accounts', null, 'config']);
  assert.deepEqual([json(path).roleAccounts, json(path).sources.reviewer_accounts], [{}, 'config']);
  assert.deepEqual(lines(w.file('events.jsonl')).slice(before).map((e) => [e.type, e.detail]), [['setting-change', 'config: reviewer_accounts']]);
  assert.deepEqual(roleLists(w.cli('config').out)[1], ['reviewer_accounts', null, 'config']); // a new process reads the clear back
  assert.equal(w.cli('tick').code, 0);
  assert.match(activeSummary(w.body()), /Review session: Claude .*Claude pool A1, A2 \(/);
  const [call] = w.calls('claude', '--bg');
  assert.match(call.argv.at(-1), /10 claude claude$/);
  assert.equal(call.env.CLAUDE_CONFIG_DIR, w.accts[0].dir);
});

test('#201 AC-3 and AC-5: an unrelated config edit leaves the role lists and sources of a batch saved before #201 as they were', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  assert.equal(w.init().code, 0);
  const path = w.file('settings.json');
  const edit = (fn) => { const s = json(path); fn(s); writeFileSync(path, JSON.stringify(s)); };
  const roleFields = () => { const s = json(path); return [s.roleAccounts, ROLE_LISTS.filter((key) => key in s.sources), s.sources.cap]; };
  const unset = (key) => [key, null, 'default'];
  // As saved before #201: no role sources, and either no roleAccounts or a hand-maintained list for one role.
  for (const [roleAccounts, shown] of [[undefined, ROLE_LISTS.map(unset)],
    [{ reviewer: ['A2'] }, [unset('impl_accounts'), ['reviewer_accounts', ['A2'], 'stored'], unset('fixer_accounts')]]]) {
    edit((s) => { for (const key of ROLE_LISTS) delete s.sources[key]; s.roleAccounts = roleAccounts; });
    const r = w.cli('config', 'cap=3');
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(roleFields(), [roleAccounts, [], 'config']);
    assert.deepEqual(roleLists(r.out), shown);
    for (const sub of ['pause', 'resume']) assert.equal(w.cli(sub).code, 0); // other settings writes leave them too
    assert.deepEqual(roleFields(), [roleAccounts, [], 'config']);
    assert.deepEqual(roleLists(w.cli('config').out), shown);
  }
  edit((s) => { delete s.roleAccounts.reviewer; }); // a hand removal after the edit reads as one before it
  assert.deepEqual(roleLists(w.cli('config').out)[1], unset('reviewer_accounts'));
});

test('#201 AC-2 and AC-4: config and its ask set role account lists from the pool after the edit and refuse anything else without a change', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  assert.equal(w.init().code, 0);
  const path = w.file('settings.json');
  const log = w.file('events.jsonl');
  const bytes = () => [readFileSync(path, 'utf8'), existsSync(log) && readFileSync(log, 'utf8')];
  const lists = () => json(path).roleAccounts;
  const set = (...args) => {
    const asked = w.cli('ask', 'config', ...args);
    assert.equal(asked.code, 0, asked.text);
    const r = w.cli('config', ...args);
    assert.equal(r.code, 0, r.text);
    return r.out;
  };
  const refused = (args, detail, askArgs = args) => {
    const before = bytes();
    for (const r of [w.cli('ask', 'config', ...askArgs), w.cli('config', ...args)]) {
      assert.equal(r.code, 2, r.text);
      assert.equal(r.out.detail, detail);
    }
    assert.deepEqual(bytes(), before);
  };
  const pool = (aliases) => `reviewer_accounts must be none or aliases of the batch pool (${aliases}) separated by commas: `;
  // D2: a list needs the role on claude after the edit; none is accepted for every role.
  refused(['reviewer_accounts=A1'], 'reviewer_accounts requires reviewer=claude: reviewer is codex');
  refused(['impl=codex', 'impl_accounts=A1'], 'impl_accounts requires impl=claude: impl is codex');
  set('impl_accounts=none', 'reviewer_accounts=none', 'fixer_accounts=none');
  assert.deepEqual(lists(), {});
  const fresh = () => roleLists(w.cli('config').out); // AC-3: a new process reads each list and source back from disk
  assert.deepEqual(fresh(), ROLE_LISTS.map((key) => [key, null, 'config']));
  const one = set('reviewer=claude', 'reviewer_accounts=A1');
  assert.deepEqual([lists(), json(path).sources.reviewer_accounts, one.settings.reviewer_accounts, one.sources.reviewer_accounts],
    [{ reviewer: ['A1'] }, 'config', ['A1'], 'config']);
  set('reviewer_accounts=A1,A2');
  set('impl_accounts=A2', 'fixer_accounts=A2,A1');
  assert.deepEqual(lists(), { reviewer: ['A1', 'A2'], impl: ['A2'], fixer: ['A2', 'A1'] });
  assert.deepEqual(['impl_accounts', 'fixer_accounts'].map((k) => json(path).sources[k]), ['config', 'config']);
  assert.deepEqual(fresh(), [['impl_accounts', ['A2'], 'config'], ['reviewer_accounts', ['A1', 'A2'], 'config'], ['fixer_accounts', ['A2', 'A1'], 'config']]);
  // D4: anything but none or distinct pool aliases.
  for (const value of ['A3', '', 'A1,', 'a1']) refused([`reviewer_accounts=${value}`], pool('A1, A2') + value);
  refused(['reviewer_accounts=A1,A1'], 'reviewer_accounts repeats an alias: A1,A1');
  // D9: `keep` is a role list value like any other, so the cap edit beside it is not written either.
  for (const key of ROLE_LISTS) refused(['cap=3', `${key}=keep`], `${key} must be none or aliases of the batch pool (A1, A2) separated by commas: keep`);
  refused(['reviewer_accounts=A1, A2'], pool('A1, A2') + 'A1, A2', ['reviewer_accounts="A1, A2"']); // ask's double quotes keep the space
  // D3: aliases are checked against the pool after this invocation's accounts= edit.
  const a1 = `accounts=${JSON.stringify([w.accts[0]])}`;
  refused([a1, 'impl_accounts=none', 'fixer_accounts=none', 'reviewer_accounts=A2'], pool('A1') + 'A2');
  const added = [...w.accts, { alias: 'A3', dir: join(w.root, 'A3') }]; // and an alias added by the same invocation is accepted
  mkdirSync(added[2].dir);
  set(`accounts=${JSON.stringify(added)}`, 'fixer_accounts=none', 'reviewer_accounts=A3');
  assert.deepEqual([json(path).accounts.map((a) => a.alias), lists()], [['A1', 'A2', 'A3'], { reviewer: ['A3'], impl: ['A2'] }]);
  // AC-4, D5: the refusal names the config keys that leave the stage without an account.
  set('impl_accounts=none', 'reviewer_accounts=A2', 'fixer_accounts=A2');
  refused([a1], 'review: no batch account satisfies reviewer_accounts and fixer_accounts');
  set('fixer_accounts=none');
  refused([a1], 'review: no batch account satisfies reviewer_accounts');
  const before = lines(log).length;
  const both = set(a1, 'reviewer_accounts=none');
  assert.deepEqual([json(path).accounts.map((a) => a.alias), lists(), both.sources.accounts, both.sources.reviewer_accounts], [['A1'], {}, 'config', 'config']);
  assert.deepEqual(lines(log).slice(before).map((e) => [e.type, e.detail]), [['setting-change', 'config: accounts, reviewer_accounts']]);
  // D9: a pool alias named `keep` reaches both paths.
  const named = [`accounts=${JSON.stringify([w.accts[0], { alias: 'keep', dir: w.accts[1].dir }])}`, 'reviewer_accounts=keep'];
  assert.deepEqual(w.cli('ask', 'config', ...named).out.settings.roleAccounts, { reviewer: ['keep'] });
  assert.deepEqual(set(...named).settings.reviewer_accounts, ['keep']);
  assert.deepEqual(lists(), { reviewer: ['keep'] });
  // An alias with a space and a double quote: config takes it as one argument, ask inside double quotes with \".
  assert.equal(w.cli('config', `accounts=${JSON.stringify([w.accts[0], { alias: 'Team "Blue"', dir: w.accts[1].dir }])}`, 'reviewer_accounts=none').code, 0);
  const asked = w.cli('ask', 'config', String.raw`reviewer_accounts="A1,Team \"Blue\""`);
  assert.deepEqual([asked.code, asked.out.args?.reviewer_accounts, asked.out.settings?.roleAccounts], [0, 'A1,Team "Blue"', { reviewer: ['A1', 'Team "Blue"'] }]);
  const team = w.cli('config', `reviewer_accounts=${asked.out.args.reviewer_accounts}`);
  assert.deepEqual([team.code, team.out.settings.reviewer_accounts, lists()], [0, ['A1', 'Team "Blue"'], { reviewer: ['A1', 'Team "Blue"'] }]);
  // Glued to other text, the quoted word is read as before #201, so ask refuses it as config does instead of also setting cap.
  const glued = w.cli('ask', 'config', String.raw`reviewer_accounts="Team \"Blue\""cap=7`);
  assert.deepEqual([glued.code, glued.out.detail, glued.out.args], [2, String.raw`expected key=value, got "Blue\""cap=7"`, undefined]);
  assert.equal(w.cli('config', 'reviewer_accounts=Team "Blue"cap=7').code, 2);
  // Only \" and \\ are escapes, so an alias with another backslash reaches both paths as written, beside one without it.
  const acme = String.raw`ACME\Blue Team`;
  assert.equal(w.cli('config', `accounts=${JSON.stringify([w.accts[0], { alias: acme, dir: w.accts[1].dir }, { alias: 'ACMEBlue Team', dir: added[2].dir }])}`, 'reviewer_accounts=none').code, 0);
  for (const spelled of [String.raw`reviewer_accounts="ACME\Blue Team"`, String.raw`reviewer_accounts="ACME\\Blue Team"`]) {
    const r = w.cli('ask', 'config', spelled);
    assert.deepEqual([r.code, r.out.args?.reviewer_accounts], [0, acme], spelled);
    assert.equal(w.cli('config', 'reviewer_accounts=none').code, 0);
    assert.deepEqual([w.cli('config', `reviewer_accounts=${r.out.args.reviewer_accounts}`).out.settings?.reviewer_accounts, lists()], [[acme], { reviewer: [acme] }]);
  }
  assert.deepEqual(w.cli('config', `reviewer_accounts=${acme}`).out.settings.reviewer_accounts, [acme]);
});

test('init refuses from in --settings before writing state', (t) => {
  const w = world();
  t.after(() => rmSync(w.root, { recursive: true, force: true }));
  const result = w.cli('init', '--src', '40', '--tasks', w.tasks([T41]), '--settings', '{"from":"x.json"}', '--authorization', AUTH);
  assert.deepEqual([result.code, result.out.detail], [2, 'unknown key "from"'], result.text);
  assert.equal(existsSync(w.env.XDG_STATE_HOME), false);
});

test('#201 AC-5 D6: init refuses the role account keys and creates no batch', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  for (const key of ROLE_LISTS) {
    const asked = w.cli('ask', `init src=40 ${key}=A1`);
    assert.deepEqual([asked.code, asked.out.detail], [2, `unknown key "${key}"`]);
    const r = w.cli('init', '--src', '40', '--tasks', w.tasks([T41]), '--settings', JSON.stringify({ reviewer: 'claude', [key]: 'A1' }), '--authorization', AUTH);
    assert.deepEqual([r.code, r.out.detail], [2, `unknown key "${key}"`]);
    assert.equal(existsSync(w.dir), false);
    assert.equal(w.body(), 'Intro text.\n');
  }
});

test('config, pause and resume preserve the settings read by a pre-upgrade loop', () => {
  const w = world();
  assert.equal(w.init().code, 0);
  const saved = json(w.file('settings.json'));
  for (const key of ['impl', 'impl_profile', 'fixer', 'fixer_profile', 'fixer_model', 'fixer_effort']) {
    delete saved[key];
    delete saved.sources[key];
  }
  Object.assign(saved, { implement: 'codex', implement_profile: 'legacy-impl', writer: 'codex', writer_profile: 'legacy-fix',
    writer_model: 'fix-model', writer_effort: 'high' });
  saved.sources.writer = 'argument';
  writeFileSync(w.file('settings.json'), JSON.stringify(saved));
  for (const args of [['pause'], ['config', 'fixer_effort=low'], ['resume']]) {
    const result = w.cli(...args);
    assert.equal(result.code, 0, result.text);
    const disk = json(w.file('settings.json'));
    const view = w.cli('config').out;
    const effort = args[0] === 'pause' ? 'high' : 'low';
    assert.deepEqual([disk.implement, disk.implement_profile, disk.writer, disk.writer_profile, disk.writer_model, disk.writer_effort],
      ['codex', 'legacy-impl', 'codex', 'legacy-fix', 'fix-model', effort]);
    assert.deepEqual([view.settings.impl, view.settings.fixer, view.settings.fixer_effort, view.sources.fixer], ['codex', 'codex', effort, 'argument']);
    assert.equal(disk.sources.writer_effort, view.sources.fixer_effort);
  }
});

test('#74 AC-1 and AC-4 CLI launch checks all four stages under its lease before replacing any attempt', () => {
  for (const stage of ['refine', 'implement', 'review', 'merge']) {
    const w = world();
    if (stage === 'review') reviewSnapshot(w.accts[0].dir, 10, 10); // Reach the final label read.
    const init = w.init();
    assert.equal(init.code, 0, init.text);
    const pr = ['merge', 'review'].includes(stage);
    w.set((v) => {
      const ready = refinedNode(REPO, 41);
      if (!pr) ready.closedByPullRequestsReferences.nodes = [];
      v.node = stage === 'refine' ? PLAIN : ready;
      v.requireLaunchLease = true;
      // The initial snapshot is clear. The paginated launch-boundary read sees the label.
      v.labelPages = { [REPO + '#' + (pr ? 50 : 41)]: [[{ name: 'hold' }]] };
    });
    const name = { refine: 'er-i41r', implement: 'er-i41a', review: 'er-pr50', merge: 'er-pr50m' }[stage];
    const records = [{ name, issue: 41, stage, pr: pr ? 50 : null, account: 'A1', attempt: 2, id: 'feed0001',
      sessionId: 'fixture-session', state: stage === 'refine' ? 'stopped' : 'limited', slots: ['build'], startedAt: '2026-11-19T09:00:00Z' }];
    writeFileSync(w.file('sessions.json'), JSON.stringify(records));
    const result = w.cli('launch', '--task', '41', '--stage', stage);
    assert.deepEqual([result.code, result.out?.error, result.out?.detail], [1, 'hold-label', `${pr ? 'PR' : 'issue'} ${REPO}#${pr ? 50 : 41}`], result.text);
    assert.deepEqual(json(w.file('sessions.json')), records);
    assert.deepEqual([w.calls('claude', '--bg'), w.calls('claude', 'stop')], [[], []]);
    assert.equal(existsSync(join(dirname(w.dir), 'merge.lock')), false);
  }
});

test('#74 AC-1 CLI refuses incomplete label reads and a recorded-only PR cannot authorize review', () => {
  const w = world();
  const init = w.init();
  assert.equal(init.code, 0, init.text);
  const l = w.ledger();
  l.rows[0].pr = 51;
  writeFileSync(w.file('ledger.last.md'), renderLedger(l));
  const rec = { ...refinedNode(REPO, 41).closedByPullRequestsReferences.nodes[0], number: 51 };
  w.set((v) => { v.prs = { [REPO + '#51']: { ...rec, labels: null } }; });
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'review').out.error, 'github-unavailable');
  w.set((v) => { v.prs[REPO + '#51'] = rec; });
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'review').out.error, 'no-pr');
  w.set((v) => { v.labelPages = { [REPO + '#41']: [null] }; });
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.error, 'github-unavailable');
  assert.deepEqual([w.calls('claude', '--bg'), w.calls('claude', 'stop')], [[], []]);
});

processTest('automatic and explicit Codex implementation dispatch apply compaction inside the bounded worktree', () => {
  const provider = '[model_providers.test-provider]\nname = "Example"\nbase_url = "https://example.invalid/api"\nenv_key = "TEST_PROVIDER_KEY"\n';
  for (const [automatic, shared, profileLimit, stage, want, native] of [
    [true, undefined, undefined, undefined, 320000, 320000],
    [false, 320000, 368000, undefined, 368000, 360000],
    [true, 320000, 368000, 0, 0, null],
    [false, -1, undefined, undefined, -1, null],
  ]) {
    const w = codexWorld();
    w.env.DEV_SKILLS_CONFIG = join(w.root, 'preset.json');
    w.env.TEST_PROVIDER_KEY = 'private-fixture-value';
    writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ model_auto_compact_token_limit: shared,
      'dev-batch': { model_auto_compact_token_limit: stage } }));
    writeFileSync(join(w.env.CODEX_HOME, 'config.toml'), 'model = "parent"\nmodel_context_window = 128000\n' + provider);
    writeFileSync(join(w.env.CODEX_HOME, 'batch.config.toml'), 'model = "large"\nmodel_provider = "test-provider"\n'
      + 'model_context_window = 400000\n' + (profileLimit === undefined ? '' : `model_auto_compact_token_limit = ${profileLimit}\n`));
    const init = w.initWith([T41]);
    assert.equal(init.code, 0, init.text);
    const run = automatic ? w.cli('tick') : w.cli('launch', '--task', '41', '--stage', 'implement');
    assert.equal(run.code, 0, run.text);
    const [rec] = json(w.file('sessions.json'));
    const { sessionId } = waitForAttempt(w, rec.id, 'sessionId');
    w.set(v => { v.finish = [sessionId]; });
    const journal = waitForAttempt(w, rec.id, 'endedAt');
    const [call] = w.calls('codex', 'exec');
    assert.equal(call.cwd, w.file(`worktrees/${REPO}/41`));
    assert.ok(call.argv.includes('sandbox_workspace_write.network_access=false'));
    assert.equal(call.providerKeyPresent, true);
    assert.ok(call.argv.some(a => a.includes('"env_key"="TEST_PROVIDER_KEY"')));
    assert.deepEqual(call.argv.filter(a => /^model_(auto_compact_token_limit|context_window)=/.test(a)).sort(),
      want > 0 ? [`model_auto_compact_token_limit=${want}`, 'model_context_window=400000'] : []);
    assert.equal(journal.attempt.compaction.requested, want);
    assert.equal(journal.attempt.compaction.nativeLimit, native);
    assert.deepEqual(rec.compaction, journal.attempt.compaction);
    if (want <= 0) assert.match(rec.compaction.note, /native Codex may still compact/i);
    for (const text of [JSON.stringify(call.argv), JSON.stringify(journal), w.body(), run.text]) assert.ok(!text.includes(w.env.TEST_PROVIDER_KEY));
  }
});

test('batch Claude stage and handover keep compaction local to the selected account', () => {
  for (const [value, legacy, automatic, window] of [[undefined, undefined, true, '320k'], [0, '368k', false, '368k'],
    [320000, 'auto', true, 'auto'], [0, undefined, true, null], [-1, undefined, false, null], [64, undefined, false, '100k']]) {
    const w = world({ accounts: ['A1', 'A2'] });
    w.env.DEV_SKILLS_CONFIG = join(w.root, 'settings.json');
    w.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '900000';
    writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ model_auto_compact_token_limit: value, 'dev-batch': { autocompact: legacy } }));
    const settings = join(w.accts[1].dir, 'settings.json');
    writeFileSync(settings, '{"example":true}');
    assert.equal(w.init().code, 0);
    const run = automatic ? w.cli('tick') : w.cli('launch', '--task', '41', '--stage', 'refine');
    assert.equal(run.code, 0, run.text);
    const handover = w.cli('handover', '--acct', 'A2');
    assert.equal(handover.code, 0, handover.text);
    const calls = w.calls('claude', '--bg');
    assert.ok(calls.some(c => c.argv.at(-1).startsWith('/dev-refine-issue')));
    assert.equal(calls.at(-1).env.CLAUDE_CONFIG_DIR, w.accts[1].dir);
    for (const { argv, env } of calls) {
      assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
      assert.equal(env.DISABLE_AUTO_COMPACT, window === null ? '1' : undefined);
      assert.equal(env.DISABLE_COMPACT, undefined);
      assert.equal(argv.includes('--autocompact'), window !== null);
      if (window !== null) assert.equal(argv[argv.indexOf('--autocompact') + 1], window);
      assert.equal(argv[argv.indexOf('--remote-control') + 1], argv[argv.indexOf('--name') + 1]);
    }
    assert.equal(readFileSync(settings, 'utf8'), '{"example":true}');
    assert.equal(w.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '900000');
  }
});

processTest('subscription implement sizing follows the selected child model after a stage override', () => {
  const w = codexWorld();
  w.env.DEV_BATCH_IMPL_MODEL = 'small';
  writeFileSync(join(w.env.CODEX_HOME, 'batch.config.toml'), 'model = "parent"\nmodel_context_window = 400000\n');
  w.set(v => { v.catalog = [{ slug: 'small', context_window: 128000, max_context_window: 128000 }]; });
  const init = w.initWith([T41]);
  assert.equal(init.code, 0, init.text);
  const run = w.cli('tick');
  assert.equal(run.code, 0, run.text);
  const [attempt] = json(w.file('sessions.json'));
  const { sessionId } = waitForAttempt(w, attempt.id, 'sessionId');
  w.set(v => { v.finish = [sessionId]; });
  waitForAttempt(w, attempt.id, 'endedAt');
  const [{ argv }] = w.calls('codex', 'exec');
  for (const arg of ['model="small"', 'model_context_window=128000', 'model_auto_compact_token_limit=320000']) assert.ok(argv.includes(arg));
  assert.deepEqual(attempt.compaction, { requested: 320000, contextWindow: 128000, nativeLimit: 115200 });
});

function reviewInterview(askingStage = 'review', options) {
  const node = json(fileURLToPath(new URL('./fixtures/facts-base.json', import.meta.url))).data.repository.issue_41;
  if (askingStage === 'merge') {
    const [pr] = node.closedByPullRequestsReferences.nodes;
    const commit = `https://github.com/${REPO}/commit/`;
    pr.comments.nodes.push(decisionComment(9, `<!-- dev-review-pr: RUN1 round=1 phase=final-review -->\nReviewed head: [x](${commit}${pr.headRefOid})\nBase: [y](${commit}${'b'.repeat(40)})\nVerdict: approval-eligible`));
  }
  const w = decisionBatch('native', node, options);
  if (askingStage === 'merge') w.set(v => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/(\| #42 Import \| #41 \| B2 \| )[^|]+( \|)/, '$1⏸️$2'); });
  const q = decisionComment(10, '<!-- dev-batch:owner issue=41 -->\nF004: Format?\nF005: Encoding?');
  w.comments(q);
  w.tick();
  assert.deepEqual(w.wait().out.events.map(e => e.type), ['owner-question']);
  const launches = () => w.calls('claude', '--bg').length;
  assert.equal(launches(), 1);
  w.set(v => { v.agents[w.accts[0].dir] = []; });
  const pick = (selection = w.selection, stage = askingStage) =>
    w.cli('launch', '--task', '41', '--stage', stage, '--comment', '10', '--selection', selection).out;
  q.body += '\n\n### Decisions (dev-interview)\n\n| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n| 2026-01-02 10:10 UTC | F004 | CSV | — | — |\n| 2026-01-02 10:10 UTC | F005 | UTF-8 | — | — |';
  w.comments(q);
  w.tick();
  w.tick();
  assert.deepEqual(w.wait().out.events.map(e => [e.type, e.detail.url]), [['owner-interview', q.url]]);
  const check = w.decision('check');
  assert.equal(check.status, 'reconcile');
  assert.equal(pick().error, 'decision-deferred');
  assert.equal(w.decision('confirm', '--fingerprint', check.fingerprint).status, 'verified');
  return { w, pick, q, launches };
}

test('#279 AC-4 cases 6 and 7 interview pickup checks the listed start of every session', () => {
  const { w, pick } = reviewInterview();
  const path = w.file('sessions.json');
  const [reviewer] = json(path);
  reviewer.startedAt = '2026-01-01T10:15:00Z';
  reviewer.listedStart = '2026-01-01T10:05:00Z';
  const later = { ...reviewer, name: 'er-i41a', stage: 'implement', id: 'abcdef01', listedStart: '2026-01-01T10:12:00Z' };
  saveJson(path, [later, reviewer]);
  assert.equal(pick().error, 'decision-deferred');
  saveJson(path, [reviewer]);
  const result = pick();
  assert.equal(result.launched, 'er-pr502', JSON.stringify(result));
  assert.equal(json(path).at(-1).stage, 'review');
});

test('#263 AC-5 explicit review relaunch names the earlier review in scope', () => {
  const { w, pick } = reviewInterview();
  assert.equal(pick().launched, 'er-pr502');
  const args = w.calls('claude', '--bg').at(-1).argv;
  assert.match(args.at(-2), /er-pr50\b.*check the issue, branches, PRs and worktrees.*before starting/i);
  assert.match(args.at(-1), /^\/dev-review-pr pr=50 /);
});

function refusedPickup(w, stage, error, detail) {
  const { code, out, text } = w.cli('launch', '--task', '41', '--stage', stage, '--comment', '10', '--selection', w.selection);
  assert.deepEqual([code, out?.error], [1, error], text);
  assert.match(out.detail, detail);
}

test('#263 AC-6 interview pickup identifies unreadable accounts, working sessions and unconfirmed launches', () => {
  const { w, pick } = reviewInterview('review', { accounts: ['A1', 'A2'] });
  w.set(v => { v.agentsFail = [w.accts[1].dir]; });
  refusedPickup(w, 'review', 'session-unknown', /session list.*A2/);
  const [old] = json(w.file('sessions.json'));
  w.set(v => {
    delete v.agentsFail;
    v.agents[w.accts[0].dir] = [{ ...old, cwd: w.checkout, state: 'working' }];
  });
  refusedPickup(w, 'review', 'session-working', /er-pr50 is still working/);
  w.set(v => { delete v.agents[w.accts[0].dir][0].name; });
  refusedPickup(w, 'review', 'session-working', /er-pr50 is still working/);
  w.set(v => { v.agents[w.accts[0].dir][0].state = 'blocked'; });
  refusedPickup(w, 'review', 'session-working', /er-pr50 is still blocked on #41/);
  w.set(v => { v.agents[w.accts[0].dir] = []; });
  assert.equal(preventSpawn(w, pick).retryable, true);
  w.set(v => { v.agents[w.accts[0].dir] = [{ name: old.name + '2', state: 'done' }]; });
  refusedPickup(w, 'review', 'session-unknown', /unconfirmed.*er-pr502.*listed/);
});

test('#263 AC-6 interview pickup explains unreadable decision receipts', () => {
  const w = decisionBatch();
  w.set(v => { v.sources[ISSUE].body = w.body().replace(w.ledger().decisions, '<!-- dev-batch:decisions broken -->'); });
  refusedPickup(w, 'refine', 'decision-deferred', /cannot read.*ledger.*decision receipts/i);
});

test('#263 AC-6 interview pickup explains an outstanding coordinator refinement', () => {
  const w = world();
  w.selection = w.init('40', '--refine-owner', 'coordinator').out.selection;
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.assignment, 'coordinator-refine');
  refusedPickup(w, 'refine', 'decision-deferred', /coordinator refinement.*already requested/i);
});

test('merge lock contention leaves the pickup available and a refused claim drops only a fresh lock', () => {
  const { w, pick, launches } = reviewInterview('merge');
  const lock = join(dirname(w.dir), 'merge.lock');
  const receipts = w.ledger().decisions;
  saveJson(lock, { key: 'i99', issue: 7 });
  for (let i = 0; i < 2; i++) {
    assert.equal(pick().error, 'merge-lock-held');
    assert.equal(w.ledger().decisions, receipts);
  }
  rmSync(lock);
  assert.equal(pick('former').error, 'inactive-coordinator');
  assert.equal(existsSync(lock), false);
  saveJson(lock, { key: 'i40', issue: 41 });
  assert.equal(pick('former').error, 'inactive-coordinator');
  assert.equal(json(lock).key, 'i40');
  assert.equal(launches(), 1);
  assert.ok(pick().launched);
  assert.equal(json(w.file('sessions.json')).at(-1).stage, 'merge');
  assert.equal(launches(), 2);
});

test('repeated limited-session stop failures leave the review pickup available', () => {
  const { w, pick, launches } = reviewInterview();
  const file = w.file('sessions.json');
  const [old] = json(file);
  const receipts = w.ledger().decisions;
  const limited = { ...old, state: 'limited', endedAt: null };
  saveJson(file, [limited]);
  const stops = w.calls('claude', 'stop').length;
  const listing = (state, id = old.id) => w.set(v => { v.agents[w.accts[0].dir] = [{ ...old, state, id, cwd: w.checkout }]; });
  listing('working');
  assert.equal(pick().error, 'session-working');
  listing('blocked', 'another-worker');
  assert.equal(pick().error, 'session-working');
  listing('blocked');
  saveJson(file, [limited, { ...old, name: 'unobserved-worker', state: 'unknown' }]);
  assert.equal(pick().error, 'decision-deferred');
  saveJson(file, [limited]);
  assert.equal(pick('former').error, 'inactive-coordinator');
  assert.equal(w.calls('claude', 'stop').length, stops);
  w.set(v => { v.stopFails = true; });
  for (let i = 0; i < 2; i++) {
    assert.equal(pick().error, 'stop-failed');
    assert.equal(w.ledger().decisions, receipts);
  }
  assert.equal(w.calls('claude', 'stop').length, stops + 2);
  assert.equal(launches(), 1);
  w.set(v => { v.stopFails = false; v.afterStop = 'working'; });
  assert.equal(pick().error, 'session-working');
  assert.equal(w.ledger().decisions, receipts);
  assert.equal(json(file)[0].state, 'stopped');
  saveJson(file, [limited]);
  listing('blocked');
  w.set(v => { v.afterStop = 'gone'; });
  assert.ok(pick().launched);
  assert.equal(json(join(w.root, 'world.json.launch'))[0].state, 'stopped');
  assert.equal(launches(), 2);
});

function preventSpawn(w, pick) {
  const bin = join(w.root, 'bin');
  const launcher = join(bin, 'claude');
  if (!existsSync(join(bin, 'node'))) symlinkSync(process.execPath, join(bin, 'node'));
  const path = w.env.PATH;
  w.env.PATH = bin;
  w.set(v => { v.disableLauncher = launcher; });
  try { return pick(); }
  finally {
    fs.chmodSync(launcher, 0o755);
    w.env.PATH = path;
    w.set(v => { delete v.disableLauncher; });
  }
}

test('only the current coordinator can retry a proven review non-start after rechecking every live gate', async () => {
  const { w, pick, q, launches } = reviewInterview();
  assert.equal(preventSpawn(w, pick).retryable, true);
  assert.equal(launches(), 1);
  const ledger = w.body();
  const setBody = body => w.set(v => { v.sources[ISSUE].body = body; });
  const records = json(w.file('sessions.json'));
  const sessions = (...extra) => saveJson(w.file('sessions.json'), [...records, ...extra]);
  const working = issue => ({ state: 'working', stage: 'implement', issue, name: 'worker' + issue });
  assert.equal(pick('former').error, 'inactive-coordinator');
  assert.equal(pick(w.selection, 'refine').error, 'decision-deferred');
  assert.equal(w.cli('pause').out.paused, true);
  assert.equal(pick().error, 'batch-paused');
  assert.equal(w.cli('resume').out.paused, false);
  w.set(v => { v.factsDown = true; });
  assert.equal(pick().error, 'github-unavailable');
  w.set(v => { v.factsDown = false; v.node.labels = { totalCount: 1, nodes: [{ name: 'hold' }] }; });
  assert.equal(pick().error, 'hold-label');
  w.set(v => { v.node.labels = PLAIN.labels; });
  setBody(ledger.replace('| 👤 |', '| ⏸️ |'));
  assert.equal(pick().error, 'row-inactive');
  setBody(ledger.replace(AUTH, ''));
  assert.equal(pick().error, 'not-authorized');
  setBody(ledger.replace('#41 Export | —', '#41 Export | #42'));
  assert.equal(pick().error, 'row-inactive');
  setBody(ledger);
  w.set(v => { v.agents[w.accts[0].dir] = [{ ...records[0], cwd: w.checkout, state: 'working' }]; });
  assert.equal(pick().error, 'session-working');
  w.set(v => { v.agents[w.accts[0].dir] = [{ name: records[0].name + '2', state: 'done' }]; });
  assert.equal(pick().error, 'session-unknown');
  w.set(v => { v.agents[w.accts[0].dir] = []; });
  sessions(working(41));
  assert.equal(pick().error, 'session-working');
  sessions(working(43), working(44));
  assert.equal(pick().error, 'at-cap');
  sessions({ ...working(41), state: 'stopped', startedAt: '2026-01-03T00:00:00Z', endedAt: '2026-01-03T00:01:00Z' });
  assert.equal(pick().error, 'decision-deferred');
  sessions();
  w.comments({ ...q, body: q.body.replace('UTF-8', 'ASCII') });
  assert.equal(pick().error, 'decision-deferred');
  w.comments(q, question(11));
  assert.equal(pick().error, 'decision-deferred');
  w.comments(q, { ...decisionComment(11, 'Use JSON.'), createdAt: new Date(Date.now() + 1000).toISOString() });
  assert.equal(pick().error, 'decision-deferred');
  w.comments(q);
  assert.equal(launches(), 1);
  assert.ok(pick().launched);
  assert.equal(json(w.file('sessions.json')).at(-1).stage, 'review');
  assert.equal(pick().launched, undefined);
  const take = w.cli('takeover', '--coordinator', 'codex', '--refine-owner', 'native');
  assert.equal(take.code, 0, take.text);
  await stopLoopOf(w, w.dir, take);
  assert.equal(pick(take.out.selection).launched, undefined);
  w.selection = take.out.selection;
  assert.equal(w.decision('check').status, 'stale');
  assert.equal(launches(), 2);
  assert.deepEqual(w.get().comments, []);
});

test('a tick between managed reservation and readback never authorizes a second edit or partial pickup', () => {
  const w = decisionBatch('native');
  const q = decisionComment(10, '<!-- dev-batch:owner issue=41 -->\nF004: Format?\nF005: Encoding?');
  w.comments(q);
  w.tick();
  w.wait();
  const check = () => w.decision('check');
  assert.equal(w.decision('shown', '--fingerprint', check().fingerprint).status, 'shown');
  const file = join(w.root, 'answer.md');
  const reserve = () => w.decision('interview', '--body-file', file).status;
  const first = '| {{now}} | F004 | CSV | — | — |';
  const second = '| {{now}} | F005 | UTF-8 | — | — |';
  writeFileSync(file, first + '\n' + second);
  assert.equal(reserve(), 'reserved');
  w.tick();
  assert.equal(reserve(), 'reconcile');
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine', '--comment', '10', '--selection', w.selection).out.error, 'decision-deferred');
  let writes = 0;
  const edit = runGuardedEdit({
    gh: {
      get: () => w.get().node.comments.nodes[0],
      patch: body => {
        writes++;
        w.comments({ ...q, body, editor: { login: LOGIN }, lastEditedAt: '2026-01-02T00:00:00Z' });
        w.tick();
      },
    },
    edits: [{ create: { heading: '### Decisions (dev-interview)', content: '| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n' + first + '\n' + second } }],
  });
  assert.equal(edit.status, 'written');
  assert.equal(reserve(), 'verified');
  assert.deepEqual(check().recorded, ['F004', 'F005']);
  assert.deepEqual(w.wait().out.events.map(e => e.type), ['owner-interview']);
  w.tick();
  assert.equal(w.wait().code, 3);
  assert.equal(w.cli('launch', '--task', '41', '--stage', 'refine').out.error, 'decision-deferred');
  assert.deepEqual([writes, w.calls('claude', '--bg').length, w.get().comments], [1, 1, []]);
});

test('a second proven review non-start exhausts the single retry across replay', () => {
  const { w, pick, launches } = reviewInterview();
  assert.equal(preventSpawn(w, pick).retryable, true);
  const last = preventSpawn(w, pick);
  assert.equal(last.error, 'launch-failed');
  assert.ok(!last.retryable);
  assert.equal(pick().error, 'decision-deferred');
  assert.equal(launches(), 1);
  assert.deepEqual(w.get().comments, []);
});

for (const failure of ['launchFails', 'noReceipt']) {
  test('a sent review launch keeps its claim after ' + failure, () => {
    const { w, pick, launches } = reviewInterview();
    w.set(v => { v[failure] = true; });
    assert.equal(pick().error, 'launch-failed');
    w.set(v => { v[failure] = false; });
    assert.equal(pick().error, 'session-working');
    const records = json(w.file('sessions.json'));
    const pending = records.at(-1);
    assert.equal(pending.id, null);
    w.set(v => { v.agents[w.accts[0].dir] = [{ name: pending.name, id: 'aabbccdd', cwd: w.checkout, state: 'working' }]; });
    w.tick();
    assert.equal(json(w.file('sessions.json')).at(-1).id, 'aabbccdd');
    assert.equal(w.decision('check').status, 'stale');
    assert.equal(pick().error, 'session-working');
    assert.equal(launches(), 2);
    assert.deepEqual(w.get().comments, []);
  });
}

for (const [error, pages] of [['github-unavailable', []], ['hold-label', [[{ name: 'hold' }]]]]) {
  test('coordinator refinement remains recoverable after a final ' + error, () => {
    const w = decisionBatch();
    w.wait();
    w.show();
    const file = join(w.root, 'answer.md');
    const row = '| {{now}} | Q1 | CSV | — | — |';
    writeFileSync(file, row);
    assert.equal(w.decision('interview', '--body-file', file).status, 'reserved');
    const q = question(10);
    q.body += '\n\n### Decisions (dev-interview)\n\n| Date | ID | Decision | Words | Follow-ups |\n|---|---|---|---|---|\n' + row.replace('{{now}}', '2026-01-02 10:10 UTC');
    w.comments({ ...q, lastEditedAt: '2026-01-02T10:10:00Z', editor: { login: LOGIN } });
    assert.equal(w.decision('check').status, 'verified');
    const pick = () => w.cli('launch', '--task', '41', '--stage', 'refine', '--comment', '10', '--selection', w.selection).out;
    w.set(v => { v.labelPages = { [REPO + '#41']: pages }; });
    assert.equal(pick().error, error);
    w.set(v => { delete v.labelPages; });
    w.tick();
    assert.equal(w.wait().code, 3);
    assert.equal(w.decision('check').status, 'verified');
    assert.equal(pick().assignment, 'coordinator-refine');
    assert.deepEqual(w.wait().out.events.map(e => e.type), ['coordinator-refine']);
    assert.equal(pick().error, 'decision-deferred');
    assert.equal(w.wait().code, 3);
    assert.equal(w.decision('check').status, 'stale');
    assert.deepEqual(w.get().comments, []);
  });
}

test('standalone fallback cannot launch as an ordinary reply or skip the outstanding ID', () => {
  const w = decisionBatch('native');
  const q = decisionComment(10, '<!-- dev-batch:owner issue=41 -->\nF004: Format?\nF005: Encoding?');
  w.comments(q);
  w.tick();
  w.wait();
  w.set(v => { v.agents[w.accts[0].dir] = []; });
  const reply = decisionComment(11, q.url + '\n| 2026-01-02 10:10 UTC | F004 | CSV | — | — |');
  reply.createdAt = new Date(Date.now() + 1000).toISOString();
  const pick = (...flags) => w.cli('launch', '--task', '41', '--stage', 'refine', ...flags).out;
  const flags = ['--comment', '10', '--selection', w.selection];
  w.comments(q, reply);
  w.tick();
  assert.deepEqual(w.wait().out.events.map(e => e.type), ['owner-interview']);
  assert.deepEqual(w.decision('check').missing, ['F005']);
  assert.equal(pick().error, 'decision-deferred');
  assert.equal(pick(...flags).error, 'decision-deferred');
  reply.body += '\n| 2026-01-02 10:12 UTC | F005 | UTF-8 | — | — |';
  w.comments(q, reply);
  w.tick();
  assert.deepEqual(w.wait().out.events.map(e => e.type), ['owner-interview']);
  assert.equal(w.decision('confirm', '--fingerprint', w.decision('check').fingerprint).status, 'verified');
  assert.ok(pick(...flags).launched);
  assert.equal(pick(...flags).launched, undefined);
  assert.deepEqual(w.get().comments, []);
});

function implementationRoutes(profile, percent) {
  const w = codexWorld();
  delete w.env.DEV_BATCH_IMPLEMENT_PROFILE;
  w.env.DEV_BATCH_IMPL_PROFILE = profile;
  w.env.DEV_BATCH_CODEX_USAGE_CAP = '70';
  writeFileSync(join(w.env.CODEX_HOME, 'chatgpt.config.toml'), 'model="plan-model"\n');
  writeFileSync(join(w.env.CODEX_HOME, 'azure.config.toml'), 'model="api-model"\nmodel_provider="test-provider"\n');
  w.set(v => { v.reading = { primary: { usedPercent: percent, resetsAt: Math.floor(Date.now() / 1000) + 7200 } }; });
  const init = w.initWith([T41]);
  assert.equal(init.code, 0, init.text);
  w.readCount = () => {
    const file = w.env.STUB_FIXTURE + '.reads';
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0;
  };
  return w;
}

for (const [command, percent, profile] of [['launch', 65, 'chatgpt'], ['tick', 75, 'azure']]) {
  processTest(command + ' runs the selected implementation profile and records the same route', () => {
    const w = implementationRoutes('chatgpt,azure', percent);
    const args = command === 'launch' ? ['--task', '41', '--stage', 'implement'] : [];
    const r = w.cli(command, ...args);
    assert.equal(r.code, 0, r.text);
    const [rec] = json(w.file('sessions.json'));
    const journal = waitForAttempt(w, rec.id, 'sessionId');
    w.set(v => { v.finish = [journal.sessionId]; });
    waitForAttempt(w, rec.id, 'endedAt');
    assert.deepEqual([rec.profile, journal.attempt.profile], [profile, profile]);
    assert.equal(w.readCount(), 1);
    assert.equal(lines(w.file('events.jsonl')).find(e => e.type === 'launch').detail.profile, profile);
    const [call] = w.calls('codex', 'exec');
    assert.ok(call.argv.includes('model="' + (profile === 'azure' ? 'api-model' : 'plan-model') + '"'));
    const status = w.cli('status').out;
    assert.match(status.codexUsage, command === 'launch' ? /none taken/ : /primary 75% at /);
    assert.equal(w.readCount(), 1);
  });
}
processTest('failed usage readings appear in status and the worker recognizes JSON and stderr limit diagnostics', () => {
  for (const [field, message] of [['limitMessage', "You've hit your usage limit"], ['limitStderr', 'HTTP 429 Too Many Requests']]) {
    const w = implementationRoutes('chatgpt,azure', 65);
    w.set(v => { v.readingError = 'exit'; });
    w.cli('tick');
    const [first] = json(w.file('sessions.json'));
    const start = waitForAttempt(w, first.id, 'sessionId');
    assert.match(w.cli('status').out.codexUsage, /no reading \(app-server read failed\) at /);
    w.set(v => { v.finish = [start.sessionId]; v.exitCode = 1; v[field] = message; });
    const end = waitForAttempt(w, first.id, 'endedAt');
    assert.equal(end.rateLimitSign, true);
    const retry = w.cli('tick');
    assert.equal(retry.code, 0, retry.text);
    assert.equal(w.readCount(), 2);
    const [old, next] = json(w.file('sessions.json'));
    assert.deepEqual([old.limited, next.profile, next.attempt], [true, 'azure', 1]);
    assert.equal(w.cli('status').out.codexCooling.chatgpt, Date.parse(end.endedAt) + 3600000);
    const running = waitForAttempt(w, next.id, 'sessionId');
    w.set(v => { v.finish.push(running.sessionId); });
    waitForAttempt(w, next.id, 'endedAt');
  }
});
for (const profile of ['chatgpt', 'azure']) {
  processTest(`#263 AC-3 fixed ${profile} worker waits on a limit and refuses explicit launch`, () => {
    const w = implementationRoutes(profile, 100);
    assert.equal(w.cli('tick').code, 0);
    const [rec] = json(w.file('sessions.json'));
    assert.deepEqual([rec.attempt, rec.profile, rec.codex_usage], [1, profile, undefined]);
    const running = waitForAttempt(w, rec.id, 'sessionId');
    w.set(v => {
      v.finish = [running.sessionId];
      v.exitCode = 1;
      if (profile === 'chatgpt') v.limitMessage = "You've hit your usage limit";
      else v.limitStderr = 'HTTP 429 Too Many Requests';
    });
    const end = waitForAttempt(w, rec.id, 'endedAt');
    assert.equal(end.rateLimitSign, true);
    const until = Date.parse(end.endedAt) + 3600000;
    assert.deepEqual(w.cli('tick').out.launched, []);
    assert.deepEqual(w.cli('status').out.codexCooling, { [profile]: until });
    const { code, out } = w.cli('launch', '--task', '41', '--stage', 'implement');
    assert.deepEqual([code, out.error], [1, 'no-account']);
    assert.match(out.detail, /rate limit/);
    assert.ok(out.detail.includes(profile) && out.detail.includes(new Date(until).toISOString()));
    assert.equal(w.readCount(), 0);
    assert.equal(w.calls('codex', 'exec').length, 1);
    assert.equal(w.ledger().rows[0].status, 'implementing');
    assert.deepEqual(lines(w.file('events.jsonl')).filter(e => ['limit', 'stage-failed'].includes(e.type)).map(e => e.type), ['limit']);
  });
}

test('config persists coordinator_failover and refuses invalid values without changing settings', () => {
  const w = world();
  w.env.DEV_SKILLS_CONFIG = join(w.root, 'dev-skills.json');
  saveJson(w.env.DEV_SKILLS_CONFIG, { 'dev-batch': { coordinator_failover: 'on' } });
  assert.equal(w.init().code, 0);
  assert.equal(json(w.file('settings.json')).coordinator_failover, 'on');
  w.env.DEV_BATCH_COORDINATOR_FAILOVER = 'off';
  assert.equal(w.init('50').code, 0);
  assert.equal(json(join(dirname(w.dir), 'i50', 'settings.json')).coordinator_failover, 'off');
  for (const value of ['off', 'on']) {
    const result = w.cli('config', '--batch', w.dir, 'coordinator_failover=' + value);
    assert.equal(result.code, 0, result.text);
    assert.equal(json(w.file('settings.json')).coordinator_failover, value);
  }
  const saved = json(w.file('settings.json'));
  assert.equal(w.cli('config', '--batch', w.dir, 'coordinator_failover=yes').code, 2);
  assert.deepEqual(json(w.file('settings.json')), saved);
});

test('joined takeover publishes its account and session, preserves the lease and fences the old wait', async (t) => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.own('first');
  const init = w.init('40', '--coordinator', 'claude', '--claude-account', 'A1', '--session-label', 'first');
  assert.equal(init.code, 0, init.text);
  assert.equal(w.cli('pause').code, 0);
  const start = w.cli('start');
  t.after(() => { try { process.kill(start.out.pid); } catch {} });
  for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100);
  const initial = json(w.file('lease.json'));
  w.env.CLAUDE_CONFIG_DIR = w.accts[1].dir;
  for (const [name, pause, args] of [['second', true, ['--claude-account', 'A2']], ['er-i40c2', 'handover', []]]) {
    if (!args.length) {
      saveJson(w.file('settings.json'), { ...json(w.file('settings.json')), paused: pause });
      saveJson(w.file('coordinator.json'), { alias: 'A2', coordinator: name, metered: false });
      saveJson(w.file('coordinator-display.json'), { handedOver: true, identity: { agent: 'claude', locator: name, accountDir: w.accts[1].dir } });
    }
    w.own(name);
    const take = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude', '--session-label', name, ...args);
    assert.equal(take.code, 0, take.text);
    assert.deepEqual(take.out.loop, { started: false, pid: initial.pid });
    const route = json(w.file('coordinator.json'));
    const { identity } = json(w.file('coordinator-display.json'));
    assert.deepEqual([route.alias, route.coordinator, identity.accountDir, identity.locator ?? identity.label],
      ['A2', name, w.accts[1].dir, name]);
    assert.deepEqual(json(w.file('lease.json')), { ...initial, alias: 'A2', coordinator: name });
    assert.equal(json(w.file('settings.json')).paused, pause === true);
    queueJudgment(w.dir, { type: 'stall' });
    const drain = selection => w.cli('wait', '--batch', w.dir, '--timeout', '0', '--selection', selection);
    const stale = drain(init.out.selection);
    assert.deepEqual([stale.code, stale.out.error], [1, 'inactive-coordinator']);
    assert.ok(drain(take.out.selection).out.events.some(e => e.type === 'stall'));
    const list = w.cli('coordinators');
    assert.deepEqual(list.out.batches[0].conflicts, [], list.text);
    assert.match(activeSummary(w.body()), new RegExp('Active coordinator: Claude · session ' + name + ' · Claude account A2'));
    if (!args.length) {
      const retry = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude', '--session-label', name);
      assert.equal(retry.code, 0, retry.text);
      assert.equal(json(w.file('coordinator-display.json')).identity.accountDir, w.accts[1].dir);
    }
  }
  assert.equal(w.cli('stop').out.exited, true);
});

test('takeover joins the running loop from a different plugin cache and Node executable', async (t) => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.own('first');
  const init = w.init('40', '--coordinator', 'claude', '--claude-account', 'A1', '--session-label', 'first');
  assert.equal(init.code, 0, init.text);
  assert.equal(w.cli('pause').code, 0);
  const start = w.cli('start');
  assert.equal(start.code, 0, start.text);
  t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
  for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100);
  const lease = json(w.file('lease.json'));

  const cache = join(w.accts[1].dir, 'dev-skills');
  const node = join(w.root, 'node');
  t.after(() => rmSync(w.root, { recursive: true, force: true }));
  fs.cpSync(new URL('../../../', import.meta.url), cache, { recursive: true });
  fs.copyFileSync(process.execPath, node);
  const helper = join(cache, 'skills/dev-batch/scripts/batch.mjs');
  w.env.CLAUDE_CONFIG_DIR = w.accts[1].dir;
  w.own('second');
  const take = spawnSync(node, [helper, 'takeover', '--batch', w.dir, '--coordinator', 'claude', '--session-label', 'second', '--claude-account', 'A2'],
    { cwd: w.root, env: w.env, encoding: 'utf8' });
  assert.equal(take.status, 0, take.stdout + take.stderr);
  assert.deepEqual(JSON.parse(take.stdout).loop, { started: false, pid: start.out.pid });
  assert.deepEqual(json(w.file('coordinator.json')), { alias: 'A2', coordinator: 'second', metered: false });
  assert.deepEqual(json(w.file('coordinator-display.json')).identity, { agent: 'claude', locator: 'second', accountDir: w.accts[1].dir, account: null }); // #202: a pool alias is not stored
  assert.deepEqual(json(w.file('lease.json')), { ...lease, alias: 'A2', coordinator: 'second' });
  assert.equal(w.cli('stop').out.exited, true);
});

test('takeover and stop reject a reused PID with extra text after the batch directory', () => {
  const w = world();
  const init = w.init();
  assert.equal(init.code, 0, init.text);
  saveJson(w.file('loop-generation.json'), 'n1');
  for (const args of [[w.dir + '0'], [w.dir, 'x']]) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'run', '--batch', ...args], { stdio: 'ignore' });
    try {
      saveJson(w.file('lease.json'), { pid: child.pid, host: hostname(), nonce: 'n1' });
      const take = w.cli('takeover', '--batch', w.dir);
      assert.deepEqual([take.code, take.out?.error], [1, 'lease-held'], take.text);
      const stop = w.cli('stop', '--batch', w.dir);
      assert.deepEqual([stop.code, stop.out?.stopped], [0, false], stop.text);
      assert.equal(existsSync(w.file('lease.json')), false);
      assert.ok(child.kill(0));
    } finally { child.kill(); }
  }
});

test('a same-account takeover keeps worker preference with failover off', async () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.own('first');
  const init = w.init('40', '--coordinator', 'claude', '--session-label', 'first', '--claude-account', 'A1');
  assert.equal(init.code, 0, init.text);
  assert.equal(json(w.file('settings.json')).coordinator_failover, 'off');
  reviewSnapshot(w.accts[0].dir, 30, 30);
  reviewSnapshot(w.accts[1].dir, 10, 10);
  w.own('second');
  const take = w.cli('takeover', '--coordinator', 'claude', '--session-label', 'second');
  assert.equal(take.code, 0, take.text);
  await stopLoopOf(w, w.dir, take);
  const [worker] = w.calls('claude', '--bg');
  assert.deepEqual([worker.argv[worker.argv.indexOf('--name') + 1], worker.env.CLAUDE_CONFIG_DIR], ['er-i41r', w.accts[0].dir]);
  assert.equal(json(w.file('coordinator.json')).alias, 'A1');
  assert.equal(w.cli('status').out.account, 'A1');
  assert.match(w.body(), /preferred-account=A1 -->/);
  const { identity } = json(w.file('coordinator-display.json'));
  assert.deepEqual([identity.locator, identity.accountDir], ['second', w.accts[0].dir]);
});

test('a takeover from another account keeps its selection when the predecessor account is cooling', async () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.env.DEV_BATCH_COORDINATOR_FAILOVER = 'on';
  w.own('first');
  const init = w.init('40', '--coordinator', 'claude', '--session-label', 'first', '--claude-account', 'A1');
  assert.equal(init.code, 0, init.text);
  saveJson(w.file('loop.json'), { cooling: { A1: Date.now() + 3_600_000 } });
  reviewSnapshot(w.accts[1].dir, 20, 20);
  w.env.CLAUDE_CONFIG_DIR = w.accts[1].dir;
  w.own('second');
  const take = w.cli('takeover', '--coordinator', 'claude', '--session-label', 'second');
  assert.equal(take.code, 0, take.text);
  await stopLoopOf(w, w.dir, take);
  assert.equal(w.calls('claude', '--bg').filter(c => c.argv.at(-1).startsWith('/dev-batch takeover ')).length, 0);
  assert.deepEqual(json(w.file('coordinator.json')), { alias: 'A2', coordinator: 'second', metered: false });
  assert.equal(json(w.file('coordinator-display.json')).selection, take.out.selection);
  const [listed] = w.cli('coordinators').out.batches;
  assert.deepEqual([listed.session, listed.account, listed.conflicts], ['second', 'A2', []]);
});

test('coordinators distinguishes the initial batch locator from the session label', () => {
  const w = world();
  w.own('first');
  const init = w.init('40', '--coordinator', 'claude', '--session-label', 'first', '--claude-account', 'A1');
  assert.equal(init.code, 0, init.text);
  const listed = () => w.cli('coordinators').out.batches[0];
  const batch = listed();
  assert.equal(batch.session, 'first');
  assert.deepEqual(batch.conflicts, []);

  const config = w.cli('config', 'abbr=zz');
  assert.equal(config.code, 0, config.text);
  assert.deepEqual(listed().conflicts, []);

  const display = json(w.file('coordinator-display.json'));
  display.identity.label = 'other';
  saveJson(w.file('coordinator-display.json'), display);
  saveJson(w.file('lease.json'), { coordinator: 'er-i40c2', alias: 'A1' });
  const conflicts = listed().conflicts;
  assert.deepEqual(conflicts.find(c => c.field === 'session')?.values,
    { 'coordinator-display.json': 'other', 'ledger.last.md (Active coordinator)': 'first' });
  assert.deepEqual(conflicts.find(c => c.field === 'locator')?.values,
    { 'coordinator.json': 'er-i40c', 'lease.json': 'er-i40c2', 'ledger.last.md': 'er-i40c' });
});

test('coordinators reports a successor route that disagrees with the displayed session', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.own('first');
  const init = w.init('40', '--coordinator', 'claude', '--session-label', 'first', '--claude-account', 'A1');
  assert.equal(init.code, 0, init.text);
  const handover = w.cli('handover', '--acct', 'A2');
  assert.equal(handover.code, 0, handover.text);
  // An older joined takeover could update the display alone.
  saveJson(w.file('coordinator-display.json'), { identity: { agent: 'claude', label: 'third', accountDir: w.accts[1].dir } });
  const tick = w.cli('tick', '--batch', w.dir);
  assert.equal(tick.code, 0, tick.text);
  const [batch] = w.cli('coordinators').out.batches;
  assert.deepEqual(batch.conflicts.find(c => c.field === 'session')?.values, {
    'coordinator.json': 'er-i40c2', 'ledger.last.md': 'er-i40c2',
    'coordinator-display.json': 'third', 'ledger.last.md (Active coordinator)': 'third',
  });
});

test('coordinators lists both batches when one comment has no usable parent', () => {
  const w = world();
  w.own('first');
  const init = w.init('40', '--coordinator', 'claude', '--session-label', 'first', '--claude-account', 'A1');
  assert.equal(init.code, 0, init.text);
  const other = w.init('50');
  assert.equal(other.code, 0, other.text);
  const settings = json(w.file('settings.json'));
  settings.src = { kind: 'comment', id: 5, parent: { kind: 'comment', id: 6 } };
  saveJson(w.file('settings.json'), settings);
  const list = w.cli('coordinators');
  assert.equal(list.code, 0, list.text);
  assert.deepEqual(list.out.batches.map(b => b.dir), [w.dir, other.out.dir]);
  const conflict = list.out.batches[0].conflicts.find(c => c.field === 'session');
  assert.equal(conflict?.values['coordinator.json'], 'er-i40c');
  assert.equal(conflict?.values['coordinator-display.json'], 'first');
});

test('coordinators reads unfinished batches outside a checkout and reports conflicts and unreadable records', () => {
  const w = world();
  stubBin(join(w.root, 'bin'), 'codex');
  // Construct host records directly so the listing has no login, checkout or CLI dependency.
  const root = dirname(w.dir);
  const source = { kind: 'issue', number: 40 };
  const threadId = '00000000-0000-4000-8000-000000000001';
  const files = [];
  for (const [i, agent, status] of [[40, 'claude', 'queued'], [41, 'codex', 'owner'], [42, 'claude', 'merged'], [43, 'claude', 'removed']]) {
    const dir = join(root, 'i' + i);
    mkdirSync(dir, { recursive: true });
    const file = (name, contents) => { const p = join(dir, name); writeFileSync(p, contents); files.push(p); };
    file('settings.json', JSON.stringify({ repo: REPO, src: { ...source, number: i }, accounts: w.accts, paused: i === 41 }));
    file('coordinator.json', JSON.stringify({ alias: 'A1', coordinator: 'route' }));
    file('coordinator-display.json', JSON.stringify({ identity: { agent, label: 'shown', accountDir: w.accts[0].dir } }));
    if (agent === 'claude') file('lease.json', JSON.stringify({ host: hostname(), pid: process.pid, coordinator: 'leased', alias: 'A2' }));
    if (agent === 'codex') file('wake-binding.json', JSON.stringify({ threadId, host: hostname() }));
    file('ledger.last.md', renderLedger({ header: { coordinator: 'ledger', alias: 'A3', loop: 'running', cap: 1, merge: 'off' },
      ...(i === 40 && { summary: ['Active coordinator: Claude · session header-name · Claude account A4'] }),
      rows: [{ n: 1, issue: 10, title: 'Task', batch: 1, status, deps: [] }], log: [] }));
  }
  writeFileSync(join(root, 'i41', 'coordinator.json'), '{');
  const snapshot = () => [readdir(root), ...files.map(p => [p, statSync(p).mtimeMs, readFileSync(p, 'utf8')])];
  function readdir(dir) { return fs.readdirSync(dir, { recursive: true }).sort(); }
  const before = snapshot();
  const result = w.cli('coordinators');
  assert.equal(result.code, 0, result.text);
  const [claude, codex] = result.out.batches;
  assert.equal(result.out.batches.length, 2);
  assert.deepEqual([claude.dir, claude.repo, claude.source, claude.agent, claude.session, claude.account, claude.loop, claude.paused],
    [w.dir, REPO, 'https://github.com/' + REPO + '/issues/40', 'claude', 'shown', 'A1', { state: 'running', pid: process.pid }, false]);
  for (const record of ['coordinator.json', 'coordinator-display.json', 'lease.json', 'ledger.last.md']) {
    assert.ok(claude.conflicts.some(c => Object.hasOwn(c.values, record)));
  }
  assert.deepEqual(claude.conflicts.find(c => c.field === 'account').values,
    { 'coordinator.json': 'A1', 'coordinator-display.json': 'A1', 'lease.json': 'A2', 'ledger.last.md': 'A3', 'ledger.last.md (Active coordinator)': 'A4' });
  assert.equal(claude.conflicts.find(c => c.field === 'session').values['ledger.last.md (Active coordinator)'], 'header-name');
  assert.deepEqual([codex.agent, codex.threadId, codex.loop, codex.paused, codex.unreadable],
    ['codex', threadId, { state: 'stopped' }, true, ['coordinator.json']]);
  const output = w.cli('coordinators', '--text');
  assert.equal(output.code, 0, output.text);
  assert.equal(output.text.trimEnd().split('\n').filter(line => !line.startsWith('  ')).length, 2);
  assert.equal(output.text.trimEnd().split('\n').filter(line => line.startsWith('  ')).length, claude.conflicts.length + codex.conflicts.length);
  for (const value of [w.dir, REPO, claude.source, threadId, 'shown', 'A1', String(process.pid), 'running', 'stopped', 'paused', 'coordinator.json']) {
    assert.ok(output.text.includes(value), value);
  }
  assert.deepEqual(snapshot(), before);
  for (const name of ['claude', 'codex', 'git', 'gh']) assert.deepEqual(w.calls(name), []);
  const moved = join(w.root, 'previous-account-dir');
  saveJson(w.file('coordinator-display.json'), { identity: { agent: 'claude', label: 'shown', accountDir: moved } });
  const [stale] = w.cli('coordinators').out.batches;
  assert.equal(stale.conflicts.find(c => c.field === 'account').values['coordinator-display.json'], moved);
});

test('manual handover leaves the old listed Claude coordinator running with failover enabled', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.env.DEV_BATCH_COORDINATOR_FAILOVER = 'on';
  const initialized = w.init('40', '--coordinator', 'claude', '--session-label', 'er-i40c', '--claude-account', 'A1');
  assert.equal(initialized.code, 0, initialized.text);
  w.set(v => { v.agents[w.accts[0].dir] = [{ name: 'er-i40c', id: 'c0000001', state: 'done', cwd: w.checkout }]; });
  const transferred = w.cli('handover', '--batch', w.dir, '--acct', 'A2');
  assert.equal(transferred.code, 0, transferred.text);
  assert.equal(w.cli('resume', '--batch', w.dir).code, 0);
  assert.equal(w.cli('tick', '--batch', w.dir).code, 0);
  assert.ok(!w.calls('claude', 'stop').some(c => c.argv[1] === 'c0000001'));
});

// ---- #202: the coordinator's session and account come from the invoking session's own records ----

const SID = '20200000-0000-4000-8000-000000000202';
const SID2 = '20200000-0000-4000-8000-000000000203';
const identityWarnings = (r) => (r.out?.warnings ?? []).filter((x) => x.startsWith('coordinator-identity:'));
const lineWarnings = (r) => (r.out?.warnings ?? []).filter((x) => x.startsWith('hand-written-coordinator-line:'))
  .map((x) => Number(/line (\d+)/.exec(x)[1]));

// Case 1 of #202 with neutral names: pool [A2], a settings file that declares A1 and A2, a route that init left at
// er-i40c (no session holds it), and session SID running in A1 as er-i40b while an A2 session has that name too.
function identityWorld({ pool = ['A2'], failover = false, atInit = false, discussion = false } = {}) {
  const w = world({ accounts: ['A1', 'A2'] });
  if (discussion) { // #202 F045: the ledger in discussion #9's body
    w.set((v) => { v.discussion = { id: 'D_1', number: 9, body: 'Intro text.\n', authorAssociation: 'OWNER', author: { login: 'owner-user' } }; });
    w.dir = join(dirname(w.dir), 'd9');
    w.body = () => w.get().discussion.body;
  }
  w.env.DEV_BATCH_ACCOUNTS = JSON.stringify(w.accts.filter((a) => pool.includes(a.alias)));
  w.env.DEV_SKILLS_CONFIG = join(w.root, 'dev-skills.json');
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts: w.accts }));
  if (failover) w.env.DEV_BATCH_COORDINATOR_FAILOVER = 'on';
  w.listed = (dir, sessionId, name) => w.set((v) => {
    v.agents[dir] = name == null ? [] : [{ id: sessionId.slice(0, 8), sessionId, name, state: 'working', cwd: w.checkout }];
  });
  w.listed(w.accts[0].dir, SID, 'er-i40b');
  w.listed(w.accts[1].dir, SID2, 'er-i40b');
  if (atInit) w.env.CLAUDE_CODE_SESSION_ID = SID;
  w.initResult = w.init(discussion ? '9' : '40', '--coordinator', 'claude', ...(atInit ? ['--session-label', 'er-i40b', '--claude-account', 'A1'] : []));
  assert.equal(w.initResult.code, 0, w.initResult.text);
  w.env.CLAUDE_CODE_SESSION_ID = SID;
  return w;
}

// The records of #202 Expected item 4; `lease` is the one a started loop held.
function identityRecords(w, lease = null) {
  const lines = region(w.body()).split(/\r?\n/);
  return { route: json(w.file('coordinator.json')), lease, display: json(w.file('coordinator-display.json')).identity,
    line: lines.find((l) => l.startsWith('Active coordinator:')), marker: lines.find((l) => l.startsWith('<!-- dev-batch:routing ')) };
}

async function takeoverRecords(w, ...args) {
  const take = w.cli('takeover', ...args);
  assert.equal(take.code, 0, take.text);
  const held = () => existsSync(w.file('lease.json')) && json(w.file('lease.json')).pid === take.out.loop.pid;
  for (let i = 0; i < 100 && !held(); i++) await sleep(100);
  const lease = json(w.file('lease.json'));
  assert.equal(w.cli('stop', '--batch', w.dir).out.exited, true);
  return { take, ...identityRecords(w, lease) };
}

function assertClaude(r, { name, account, preferred = null, dir, model = 'unknown', effort = 'unknown' }) {
  assert.deepEqual([r.route.coordinator, r.route.alias], [name, preferred]);
  if (r.lease) assert.deepEqual([r.lease.coordinator, r.lease.alias], [name, preferred]);
  assert.deepEqual([r.display.agent, r.display.locator, r.display.accountDir], ['claude', name, dir]);
  assert.equal(r.line, `Active coordinator: Claude · session ${name ?? 'unknown'} · Claude account ${account ?? 'unknown'} · model ${model} · effort ${effort}`);
  assert.equal(r.marker, `<!-- dev-batch:routing locator=${name ?? '-'} preferred-account=${preferred ?? '-'} -->`);
  assert.doesNotMatch(JSON.stringify([r.route, r.lease, r.display, r.line, r.marker]), /\ber-i40c\b/); // the previous route
}

test('#202 AC-1: a takeover without flags records the session\'s own name and settings-file account, and the next write keeps them', async () => {
  const w = identityWorld();
  assert.equal(json(w.file('coordinator.json')).coordinator, 'er-i40c');
  const r = await takeoverRecords(w, '--coordinator', 'claude');
  assert.deepEqual(r.take.out.warnings, []);
  const expected = { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir };
  assertClaude(r, expected);
  assert.equal(r.display.account, 'A1');
  assert.equal(w.cli('pause').code, 0);
  assert.equal(w.cli('tick').code, 0); // the loop's next write
  assert.match(region(w.body()), /^Batch: .* paused · /m);
  assertClaude(identityRecords(w), expected);
  const last = readFileSync(w.file('ledger.last.md'), 'utf8').split('\n');
  assert.ok(last.includes(r.line) && last.includes(r.marker));
  const [listed] = w.cli('coordinators').out.batches;
  assert.deepEqual([listed.session, listed.account, listed.conflicts], ['er-i40b', 'A1', []]);
});

test('#202 AC-1, AC-2, AC-7: a takeover that joins the running loop records the same identity and returns its warnings', async (t) => {
  const w = identityWorld();
  w.set((v) => { v.sources[ISSUE].body = '**Coordinator:** old-lead · A1\n' + v.sources[ISSUE].body; });
  assert.equal(w.cli('pause').code, 0);
  const start = w.cli('start');
  assert.equal(start.code, 0, start.text);
  t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
  for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100);
  const lease = json(w.file('lease.json'));
  // The loop's ticks now stop before writing, so a pending write stays pending through the join.
  w.set((v) => { v.factsDown = true; });
  for (const name of ['ledger.next.md', 'ledger.seen.md']) writeFileSync(w.file(name), readFileSync(w.file('ledger.last.md')));
  const take = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude',
    '--session-label', 'other-lead', '--claude-account', 'A2', '--claude-account', 'A9');
  assert.equal(take.code, 0, take.text);
  assert.deepEqual(take.out.loop, { started: false, pid: start.out.pid });
  assert.equal(identityWarnings(take).length, 3, take.text);
  assert.deepEqual(lineWarnings(take), [1]);
  const expected = { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir };
  assertClaude(identityRecords(w, json(w.file('lease.json'))), expected); // the decision-receipt edit
  assert.deepEqual(json(w.file('lease.json')), { ...lease, alias: null, coordinator: 'er-i40b' });
  for (const name of ['ledger.last.md', 'ledger.next.md']) {
    const lines = readFileSync(w.file(name), 'utf8').split('\n');
    assert.ok(lines.includes('Active coordinator: Claude · session er-i40b · Claude account A1 · model unknown · effort unknown'), name);
    assert.ok(lines.includes('<!-- dev-batch:routing locator=er-i40b preferred-account=- -->'), name);
  }
  assert.equal(w.cli('stop').out.exited, true);
  w.set((v) => { v.factsDown = false; });
  assert.equal(w.cli('resume').code, 0);
  assert.equal(w.cli('tick').code, 0); // the loop's next write
  assert.match(region(w.body()), /^Batch: .* running · /m);
  assertClaude(identityRecords(w), expected);
  assert.deepEqual(w.cli('coordinators').out.batches[0].conflicts, []);
});

test('#202 AC-2: on the loop-starting path each mismatched flag gives one warning and the session\'s records win', async () => {
  const w = identityWorld();
  for (const [args, count] of [
    [['--session-label', 'other-lead'], 1], [['--claude-account', 'A2'], 1], [['--claude-account', 'A9'], 1],
    [['--session-label', 'other-lead', '--claude-account', 'A2', '--claude-account', 'A9'], 3],
    [['--session-label', 'er-i40b', '--claude-account', 'A1'], 0],
  ]) {
    const r = await takeoverRecords(w, '--coordinator', 'claude', ...args);
    assert.equal(identityWarnings(r.take).length, count, args.join(' '));
    assert.equal(r.take.out.warnings.length, count, r.take.text);
    assertClaude(r, { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir });
  }
});

test('#202 AC-3: without a listing entry the transcript names the session; without either it stays unknown', async () => {
  const w = identityWorld();
  const a1 = w.accts[0].dir;
  const expect = async (name, warnings, ...args) => {
    const r = await takeoverRecords(w, '--coordinator', 'claude', ...args);
    assert.equal(identityWarnings(r.take).length, warnings, r.take.text);
    assertClaude(r, { name, account: 'A1', dir: a1 });
  };
  w.listed(a1, SID, null);
  w.transcript(a1, SID, ['first-name', 'er-i40d']);
  await expect('er-i40d', 0);
  const copy = join(a1, 'projects', 'second-checkout');
  mkdirSync(copy);
  writeFileSync(join(copy, SID + '.jsonl'), JSON.stringify({ type: 'agent-name', sessionId: SID, agentName: 'other-lead' }));
  await expect(null, 0); // F048: neither conflicting name becomes the session or locator
  rmSync(copy, { recursive: true });
  w.set((v) => { v.agentsFail = [a1]; });
  await expect('er-i40d', 0);
  w.set((v) => { v.agentsFail = []; });
  w.listed(a1, SID, 'er-i40b'); // the listing is read first
  await expect('er-i40b', 0);
  w.listed(a1, SID, 'abcdef012345'); // a recorded name that fails the public-name check
  await expect(null, 0);
  delete w.env.CLAUDE_CODE_SESSION_ID;
  await expect(null, 0);
  await expect(null, 1, '--session-label', 'er-i40b');
  w.env.CLAUDE_CODE_SESSION_ID = SID;
  w.listed(a1, SID, null);
  rmSync(join(a1, 'projects'), { recursive: true });
  await expect(null, 0);
  await expect(null, 1, '--session-label', 'er-i40b');
});

test('#202 AC-4: the account is the pool alias, else the settings-file alias, else unknown with one warning', async () => {
  const w = identityWorld();
  const nowhere = join(w.root, 'A3');
  mkdirSync(nowhere);
  for (const [dir, account, preferred, warnings] of [[nowhere, null, null, 1], [w.accts[1].dir, 'A2', 'A2', 0], [w.accts[0].dir, 'A1', null, 0]]) {
    w.env.CLAUDE_CONFIG_DIR = dir;
    w.listed(dir, SID, 'er-i40b');
    const r = await takeoverRecords(w, '--coordinator', 'claude');
    assert.equal(identityWarnings(r.take).length, warnings, r.take.text);
    assert.equal(r.take.out.warnings.length, warnings, r.take.text);
    assertClaude(r, { name: 'er-i40b', account, preferred, dir });
  }
});

test('#202 AC-5: a Codex coordinator shows its profile, ignores the Claude variables, and --codex-profile needs Codex', async () => {
  const w = identityWorld();
  const codex = async (...args) => {
    const r = await takeoverRecords(w, '--coordinator', 'codex', ...args);
    assert.deepEqual(r.take.out.warnings, []);
    return r;
  };
  const shown = (r) => [r.line, r.marker, r.route.coordinator, r.route.alias, r.lease.coordinator, r.lease.alias, r.display];
  const withClaude = await codex('--session-label', 'batch-lead', '--codex-profile', 'azure');
  assert.equal(withClaude.line, 'Active coordinator: Codex · session batch-lead · profile azure');
  assert.equal(withClaude.marker, '<!-- dev-batch:routing locator=batch-lead preferred-account=- -->');
  assert.deepEqual(shown(withClaude).slice(2, 6), ['batch-lead', null, 'batch-lead', null]);
  assert.deepEqual(withClaude.display, { agent: 'codex', locator: 'batch-lead', profile: 'azure' });
  assert.equal(w.cli('pause').code, 0);
  assert.equal(w.cli('tick').code, 0); // the loop's next write keeps the profile
  assert.match(region(w.body()), /^Batch: .* paused · /m);
  assert.equal(identityRecords(w).line, withClaude.line);
  delete w.env.CLAUDE_CONFIG_DIR;
  delete w.env.CLAUDE_CODE_SESSION_ID;
  assert.deepEqual(shown(await codex('--session-label', 'batch-lead', '--codex-profile', 'azure')), shown(withClaude));
  for (const profile of [[], ['--codex-profile', '0123456789ab']]) {
    const r = await codex(...profile);
    assert.equal(r.line, 'Active coordinator: Codex · session unknown · profile unknown');
    assert.equal(r.marker, '<!-- dev-batch:routing locator=- preferred-account=- -->');
  }
  const files = () => readdirSync(w.dir, { recursive: true }).sort()
    .map((f) => [f, statSync(join(w.dir, f)).isFile() ? readFileSync(join(w.dir, f), 'utf8') : null]);
  const before = [w.body(), files()];
  for (const args of [['takeover', '--coordinator', 'claude', '--codex-profile', 'azure'], ['takeover', '--codex-profile', 'azure'],
    ['init', '--src', '50', '--tasks', w.tasks([]), '--settings', '{}', '--codex-profile', 'azure']]) {
    const r = w.cli(...args);
    assert.deepEqual([r.code, r.out?.error], [2, 'usage'], r.text);
  }
  assert.deepEqual([w.body(), files()], before);
  assert.equal(existsSync(join(dirname(w.dir), 'i50')), false);
});

for (const automatic of [false, true]) {
  test(`#202 AC-6: after ${automatic ? 'an automatic failover' : 'a handover'} the successor's takeover records its launched name and target alias`, async () => {
    const w = identityWorld({ pool: ['A1', 'A2'], failover: automatic });
    const [a1, a2] = w.accts.map((a) => a.dir);
    assert.equal(w.cli('config', 'model=opus[1m]').code, 0);
    if (automatic) {
      const reset = (Date.now() + 3_600_000) / 1000;
      const usage = (dir, used) => writeFileSync(join(dir, 'dev-batch-usage.json'),
        JSON.stringify({ five_hour: { used_percentage: used, resets_at: reset }, seven_day: { used_percentage: used, resets_at: reset } }));
      usage(a1, 100);
      usage(a2, 40);
      const tick = w.cli('tick');
      assert.equal(tick.code, 0, tick.text);
    } else {
      const hand = w.cli('handover', '--acct', 'A2');
      assert.equal(hand.code, 0, hand.text);
    }
    const launch = w.calls('claude', '--bg').find((c) => c.argv.at(-1).startsWith('/dev-batch takeover '));
    assert.deepEqual([launch.env.CLAUDE_CONFIG_DIR, launch.argv[launch.argv.indexOf('--name') + 1]], [a2, 'er-i40c2']);
    assert.match(launch.argv[launch.argv.indexOf('--append-system-prompt') + 1], /--session-label er-i40c2 /);
    // Between the launch and its takeover, the records name the launched session and the target account.
    const expected = { name: 'er-i40c2', account: 'A2', preferred: 'A2', dir: a2, model: 'opus[1m]', effort: 'xhigh' };
    assertClaude(identityRecords(w), expected);
    assert.equal(w.cli('config', 'model=sonnet', 'effort=low').code, 0);
    w.env.CLAUDE_CONFIG_DIR = a2;
    w.env.CLAUDE_CODE_SESSION_ID = SID2;
    w.listed(a2, SID2, 'er-i40c2');
    w.set(v => { v.agents[a2][0].id = 'c0ffee01'; }); // the background launch receipt
    const r = await takeoverRecords(w, '--coordinator', 'claude', '--session-label', 'er-i40c2');
    assert.deepEqual(identityWarnings(r.take), []);
    assertClaude(r, expected);
    assert.equal(w.cli('tick').code, 0);
    assertClaude(identityRecords(w), expected);
    // A different session under the same public name in the target account has no launch record.
    w.env.CLAUDE_CODE_SESSION_ID = SID;
    w.listed(a2, SID, 'er-i40c2');
    const other = await takeoverRecords(w, '--coordinator', 'claude');
    assertClaude(other, { ...expected, model: 'unknown', effort: 'unknown' });
  });
}

test('#207: an ambiguous launch receipt cannot supply another session’s settings', async () => {
  const w = identityWorld({ pool: ['A1', 'A2'] });
  const hand = w.cli('handover', '--acct', 'A2');
  assert.equal(hand.code, 0, hand.text);
  const dir = w.accts[1].dir;
  const name = hand.out.session;
  w.env.CLAUDE_CONFIG_DIR = dir;
  w.env.CLAUDE_CODE_SESSION_ID = SID2;
  w.set(v => { v.agents[dir] = [SID, SID2].map(sessionId => ({ id: hand.out.id, sessionId, name, state: 'working', cwd: w.checkout })); });
  assertClaude(await takeoverRecords(w, '--coordinator', 'claude'), { name, account: 'A2', preferred: 'A2', dir });
});

test('#207: init and takeover show each session’s own settings and the effective batch settings', async () => {
  const w = world();
  w.own('batch-lead');
  w.env.DEV_BATCH_MODEL_AUTO_COMPACT_TOKEN_LIMIT = '200000';
  w.env.DEV_BATCH_COORDINATOR_FAILOVER = 'on';
  w.env.DEV_BATCH_REVIEW_USAGE_CAP = '70';
  const init = w.init('40', '--coordinator', 'claude');
  assert.equal(init.code, 0, init.text);
  const claude = 'Active coordinator: Claude · session batch-lead · Claude account A1';
  const cap = '- Claude usage cap 80% · review usage cap 70%';
  assert.equal(w.ledger().summary[0], claude + ' · model unknown · effort unknown');
  assert.equal(w.ledger().summary.at(-1), cap + ' · autocompact 200k · coordinator failover on');

  // An older published summary, and only the takeover’s receipt edit can write.
  w.set(v => { v.factsDown = true; v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/^- Claude usage cap .*$/m, cap); });
  const id = w.env.CLAUDE_CODE_SESSION_ID;
  const transcript = join(w.accts[0].dir, 'projects', '-checkout', id + '.jsonl');
  const assistant = { type: 'assistant', sessionId: id, message: { model: 'claude-opus', content: [{ type: 'text', text: 'effort high' }] } };
  fs.appendFileSync(transcript, [assistant, { ...assistant, sessionId: SID2, message: { model: 'another-session' } },
    { ...assistant, isSidechain: true, message: { model: 'subagent' } }].map(e => JSON.stringify(e)).join('\n'));
  const withModel = await takeoverRecords(w, '--coordinator', 'claude');
  assert.equal(withModel.line, claude + ' · model claude-opus · effort unknown');
  assert.equal(w.ledger().summary.at(-1), cap + ' · autocompact 200k · coordinator failover on');
  fs.appendFileSync(transcript, '\n' + JSON.stringify({ ...assistant, message: { model: 'abcdef012345[1m]' } }));
  const privateModel = await takeoverRecords(w, '--coordinator', 'claude');
  assert.equal(privateModel.line, claude + ' · model unknown · effort unknown');

  assert.equal(w.cli('config', 'autocompact=auto', 'coordinator_failover=off').code, 0);
  const codex = await takeoverRecords(w, '--coordinator', 'codex', '--session-label', 'batch-lead', '--codex-profile', 'build');
  assert.equal(codex.line, 'Active coordinator: Codex · session batch-lead · profile build');
  assert.equal(w.ledger().summary.at(-1), cap + ' · autocompact auto · coordinator failover off');
  assert.equal(w.cli('config', 'autocompact=0').code, 0);
  const missing = await takeoverRecords(w, '--coordinator', 'codex', '--session-label', 'batch-lead');
  assert.equal(missing.line, 'Active coordinator: Codex · session batch-lead · profile unknown');
  assert.equal(w.ledger().summary.at(-1), cap + ' · autocompact off · coordinator failover off');
});

test('#202 AC-7: takeover reports hand-written coordinator lines outside the region and keeps every byte around it', async () => {
  const w = identityWorld();
  const current = w.body();
  const found = findRegion(current);
  const ledger = current.slice(found.start, found.end);
  for (const [above, below, expected] of [
    ['**Coordinator:** old-lead · A1\n', '', [2]],
    ['Coordinator: Codex · old-lead\n   ### Batch ledger\n', '\n  **Coordinator:** below\n', [2, 3, 6 + ledger.split('\n').length]],
    ['    Coordinator: indented code\n####### Batch ledger\n#### Batch ledger notes\n> Coordinator: quoted\n', '', []],
  ]) {
    const body = `Intro text.\n${above}\n${ledger}\n${below}`;
    w.set((v) => { v.sources[ISSUE].body = body; });
    const r = await takeoverRecords(w, '--coordinator', 'claude');
    assert.deepEqual(lineWarnings(r.take), expected, r.take.text);
    assert.deepEqual(identityWarnings(r.take), []);
    const after = w.body();
    const region2 = findRegion(after);
    const start = body.indexOf(ledger);
    assert.deepEqual([after.slice(0, region2.start), after.slice(region2.end)], [body.slice(0, start), body.slice(start + ledger.length)]);
  }
});

test('#202 D7: init displays the session\'s own name and account and keeps the batch locator for routing', () => {
  const w = identityWorld({ atInit: true });
  assert.deepEqual(w.initResult.out.warnings, []);
  const r = identityRecords(w);
  assert.equal(r.line, 'Active coordinator: Claude · session er-i40b · Claude account A1 · model unknown · effort unknown');
  assert.equal(r.marker, '<!-- dev-batch:routing locator=er-i40c preferred-account=- -->');
  assert.deepEqual(r.display, { agent: 'claude', accountDir: w.accts[0].dir, account: 'A1', label: 'er-i40b' });
  assert.deepEqual(w.cli('coordinators').out.batches[0].conflicts, []);
});

// ---- #202 round 1 review findings ----

test('#202 F001: a takeover without --coordinator records no previous locator, alias or metered state', async () => {
  const w = identityWorld({ pool: ['A1', 'A2'] });
  w.set((v) => { v.providers = { [w.accts[0].dir]: 'bedrock' }; }); // init's route: A1, metered
  assert.equal(w.cli('pause').code, 0);
  assert.equal(w.cli('tick').code, 0);
  assert.deepEqual(json(w.file('coordinator.json')), { alias: 'A1', coordinator: 'er-i40c', metered: true });
  const r = await takeoverRecords(w);
  assert.deepEqual(r.route, { alias: null, coordinator: null, metered: false });
  assert.deepEqual([r.lease.coordinator, r.lease.alias], [null, null]);
  assert.deepEqual(r.display, { agent: null, locator: null });
  assert.equal(r.line, 'Active coordinator: unknown · session unknown · Claude account unknown');
  assert.equal(r.marker, '<!-- dev-batch:routing locator=- preferred-account=- -->');
});

test('#202 F002: the receipt edit publishes the new identity when the started loop cannot write, on a rebuild too', async (t) => {
  const w = identityWorld();
  const published = w.body(); // names init's route, er-i40c
  w.set((v) => { v.factsDown = true; });
  const expected = { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir };
  const check = (r) => {
    assert.equal(r.take.out.tick.githubDown, true, r.take.text);
    assertClaude(r, expected);
    const last = readFileSync(w.file('ledger.last.md'), 'utf8').split('\n');
    assert.ok(last.includes(r.line) && last.includes(r.marker));
    assert.deepEqual(w.cli('coordinators').out.batches[0].conflicts, []);
  };
  check(await takeoverRecords(w, '--coordinator', 'claude'));
  // Another host: the same takeover rebuilds the state from the region, which still names er-i40c.
  rmSync(join(w.root, 'state'), { recursive: true });
  w.set((v) => { v.sources[ISSUE].body = `Coordinator: old-lead\n${published}`; });
  const rebuild = w.cli('takeover', 'src=40', '--force', '--coordinator', 'claude', '--session-label', 'other-lead');
  assert.equal(rebuild.code, 0, rebuild.text);
  t.after(() => { try { process.kill(rebuild.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, rebuild);
  check({ take: rebuild, ...identityRecords(w) });
  // #202 F027 (D6): the rebuild path returns one warning per identity mismatch and per hand-written line.
  assert.deepEqual(identityWarnings(rebuild), ["coordinator-identity: --session-label does not match this session's own name er-i40b, which the records keep"]);
  assert.deepEqual(lineWarnings(rebuild), [1]);
});

test('#202 F003: a handover whose paused tick cannot reach GitHub launches no successor and changes no record', () => {
  const w = identityWorld({ pool: ['A1', 'A2'] });
  const before = [w.body(), json(w.file('coordinator.json')), json(w.file('coordinator-display.json'))];
  w.set((v) => { v.factsDown = true; });
  const hand = w.cli('handover', '--acct', 'A2');
  assert.deepEqual([hand.code, hand.out?.error], [1, 'github-unavailable'], hand.text);
  assert.deepEqual(w.calls('claude', '--bg'), []);
  assert.deepEqual([w.body(), json(w.file('coordinator.json')), json(w.file('coordinator-display.json'))], before);
  assert.equal(json(w.file('settings.json')).paused, 'handover'); // as after launch-failed: takeover continues
});

test('#202 F005: after a pool change the worker preference follows the coordinator\'s own directory', async () => {
  const w = identityWorld();
  const [a1, a2] = w.accts.map((a) => a.dir);
  await takeoverRecords(w, '--coordinator', 'claude'); // A1 outside the pool: preferred-account=-
  const pool = (accounts) => assert.equal(w.cli('config', `accounts=${JSON.stringify(accounts)}`).code, 0);
  const after = async (account, preferred) => { // the started loop's first write, its lease and the listing
    assert.equal(w.cli('pause').code, 0);
    rmSync(w.file('loop.json'), { force: true });
    const start = w.cli('start');
    assert.equal(start.code, 0, start.text);
    for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100);
    const records = identityRecords(w, json(w.file('lease.json')));
    assert.equal(records.lease.pid, start.out.pid);
    const [listed] = w.cli('coordinators').out.batches;
    assert.equal(w.cli('stop').out.exited, true);
    assertClaude(records, { name: 'er-i40b', account, preferred, dir: a1 });
    assert.deepEqual([listed.account, listed.conflicts], [account, []]);
  };
  pool([{ alias: 'Lead', dir: a1 }, { alias: 'A2', dir: a2 }]);
  await after('Lead', 'Lead');
  // A1's alias now names another directory, and the coordinator's directory leaves the pool.
  pool([{ alias: 'A1', dir: a2 }]);
  assert.equal(w.cli('coordinators').out.batches[0].account, null); // before the loop's next write too
  await after(null, null);
});

for (const declared of [true, false]) {
  test(`#202 F006: a pool alias is not kept once the directory leaves the pool (${declared ? 'settings-file alias' : 'undeclared'})`, async () => {
    const w = identityWorld();
    const [a1, a2] = w.accts.map((a) => a.dir);
    writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts: declared ? [{ alias: 'FileName', dir: a1 }] : [{ alias: 'A2', dir: a2 }] }));
    assert.equal(w.cli('config', `accounts=${JSON.stringify([{ alias: 'PoolOnly', dir: a1 }, { alias: 'A2', dir: a2 }])}`).code, 0);
    const r = await takeoverRecords(w, '--coordinator', 'claude');
    assertClaude(r, { name: 'er-i40b', account: 'PoolOnly', preferred: 'PoolOnly', dir: a1 });
    assert.equal(w.cli('config', `accounts=${JSON.stringify([{ alias: 'A2', dir: a2 }])}`).code, 0);
    const shown = declared ? 'FileName' : null;
    assert.equal(w.cli('coordinators').out.batches[0].account, shown, 'before the tick clears PoolOnly');
    assert.equal(w.cli('pause').code, 0);
    assert.equal(w.cli('tick').code, 0);
    assertClaude(identityRecords(w), { name: 'er-i40b', account: shown, dir: a1 });
    assert.equal(w.cli('coordinators').out.batches[0].account, shown);
  });
}

test('#202 F007: a relative CLAUDE_CONFIG_DIR is resolved where the helper was invoked, not in the batch checkout', async () => {
  const w = identityWorld();
  const other = join(w.checkout, 'A1'); // the same relative path from the checkout, declared as another account
  mkdirSync(other);
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts: [...w.accts, { alias: 'Other', dir: other }] }));
  w.listed(other, SID, 'other-lead');
  w.env.CLAUDE_CONFIG_DIR = 'A1'; // w.cli runs in w.root, which holds A1
  const r = await takeoverRecords(w, '--coordinator', 'claude');
  assert.deepEqual(r.take.out.warnings, []);
  assertClaude(r, { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir });
});

test('#202 F008: a key-shaped name passes only as the batch\'s own routing locator, for Claude and Codex', async () => {
  const w = identityWorld();
  w.listed(w.accts[0].dir, SID, 'sk-i40c2'); // the generated shape for #40, but of another abbreviation
  const claude = await takeoverRecords(w, '--coordinator', 'claude');
  assertClaude(claude, { name: null, account: 'A1', dir: w.accts[0].dir });
  const codex = await takeoverRecords(w, '--coordinator', 'codex', '--session-label', 'sk-i40c2');
  assert.equal(codex.line, 'Active coordinator: Codex · session unknown · profile unknown');
  assert.equal(codex.marker, '<!-- dev-batch:routing locator=- preferred-account=- -->');
  assert.doesNotMatch(JSON.stringify([w.body(), claude.route, codex.route, codex.display]), /sk-i40c2/);
});

test('#202 F010: an unreadable transcript is no name evidence and leaks nothing', { skip: process.getuid?.() === 0 && 'root reads any file' }, async () => {
  const w = identityWorld();
  const a1 = w.accts[0].dir;
  w.listed(a1, SID, null);
  w.transcript(a1, SID, ['er-i40d']);
  const file = join(a1, 'projects', '-checkout', `${SID}.jsonl`);
  for (const locked of [file, join(a1, 'projects')]) { // reading, then discovery
    fs.chmodSync(locked, 0o000);
    try {
      const r = await takeoverRecords(w, '--coordinator', 'claude');
      assertClaude(r, { name: null, account: 'A1', dir: a1 });
      assert.doesNotMatch(r.take.text, new RegExp(`${SID}|${a1}`));
    } finally { fs.chmodSync(locked, 0o700); }
  }
});

test('#202 F011: a latest agent-name entry without a string name leaves the session unknown', async () => {
  const w = identityWorld();
  const a1 = w.accts[0].dir;
  w.listed(a1, SID, null);
  const folder = join(a1, 'projects', '-checkout');
  mkdirSync(folder, { recursive: true });
  const entry = (agentName) => JSON.stringify({ type: 'agent-name', agentName, sessionId: SID });
  writeFileSync(join(folder, `${SID}.jsonl`), `${entry('old-lead')}\r\n{"type":"agent-name",\r\n${entry(null)}`);
  assertClaude(await takeoverRecords(w, '--coordinator', 'claude'), { name: null, account: 'A1', dir: a1 });
});

test('#202 F012: a stalled listing gives way to the transcript within a bounded time', async () => {
  const w = identityWorld();
  const a1 = w.accts[0].dir;
  w.transcript(a1, SID, ['er-i40d']);
  w.set((v) => { v.agentsHang = [a1]; });
  const started = Date.now();
  const r = await takeoverRecords(w, '--coordinator', 'claude');
  assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
  assertClaude(r, { name: 'er-i40d', account: 'A1', dir: a1 });
});

test('#202 F013: a repeated singleton identity flag is a usage error that changes nothing', () => {
  const w = identityWorld();
  const before = [w.body(), json(w.file('coordinator.json'))];
  for (const args of [['--coordinator', 'claude', '--session-label', 'other-lead', '--session-label', 'er-i40b'],
    ['--coordinator', 'claude', '--coordinator', 'claude'], ['--coordinator', 'codex', '--codex-profile', 'a', '--codex-profile=b'],
    ['--coordinator', 'claude', '--refine-owner', 'native', '--refine-owner', 'native']]) {
    const r = w.cli('takeover', ...args);
    assert.deepEqual([r.code, r.out?.error], [2, 'usage'], r.text);
    assert.match(r.out.detail, /may be given only once/);
  }
  assert.deepEqual([w.body(), json(w.file('coordinator.json'))], before);
});

test('#202 F014: only the listing entry whose sessionId is this session names it', async () => {
  const w = identityWorld();
  const a1 = w.accts[0].dir;
  const other = { id: 'other000', sessionId: '20200000-0000-4000-8000-000000000204', name: 'other-lead', state: 'working', cwd: w.checkout };
  w.transcript(a1, SID, ['er-i40d']);
  w.set((v) => { v.agents[a1] = [other, { id: SID.slice(0, 8), sessionId: SID, name: 'er-i40b', state: 'working', cwd: w.checkout }]; });
  assertClaude(await takeoverRecords(w, '--coordinator', 'claude'), { name: 'er-i40b', account: 'A1', dir: a1 });
  w.set((v) => { v.agents[a1] = [other]; }); // only another session listed: the transcript names this one
  assertClaude(await takeoverRecords(w, '--coordinator', 'claude'), { name: 'er-i40d', account: 'A1', dir: a1 });
});

test('#202 F015: a join with only --coordinator claude records the session\'s own identity everywhere', async (t) => {
  const w = identityWorld();
  assert.equal(w.cli('pause').code, 0);
  const start = w.cli('start');
  assert.equal(start.code, 0, start.text);
  t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
  for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100);
  const lease = json(w.file('lease.json'));
  w.set((v) => { v.factsDown = true; });
  writeFileSync(w.file('ledger.next.md'), readFileSync(w.file('ledger.last.md')));
  const take = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude');
  assert.equal(take.code, 0, take.text);
  assert.deepEqual([take.out.loop, take.out.warnings], [{ started: false, pid: start.out.pid }, []]);
  const expected = { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir };
  assertClaude(identityRecords(w, json(w.file('lease.json'))), expected); // the decision-receipt edit
  assert.deepEqual(json(w.file('lease.json')), { ...lease, alias: null, coordinator: 'er-i40b' });
  for (const name of ['ledger.last.md', 'ledger.next.md']) {
    const lines = readFileSync(w.file(name), 'utf8').split('\n');
    assert.ok(lines.includes('Active coordinator: Claude · session er-i40b · Claude account A1 · model unknown · effort unknown'), name);
    assert.ok(lines.includes('<!-- dev-batch:routing locator=er-i40b preferred-account=- -->'), name);
  }
  // #202 F015 (round 2): a cap change wakes the joined PID, and its own next write keeps the identity.
  w.set((v) => { v.factsDown = false; });
  assert.equal(w.cli('config', 'cap=3').code, 0);
  for (let i = 0; i < 300 && !w.body().includes('cap 3 workers'); i++) await sleep(100);
  assert.match(region(w.body()), /^Batch: 🟡 paused · cap 3 workers/m);
  assert.equal(json(w.file('lease.json')).pid, start.out.pid);
  assertClaude(identityRecords(w, json(w.file('lease.json'))), expected);
  assert.deepEqual(json(w.file('lease.json')), { ...lease, alias: null, coordinator: 'er-i40b' });
  assert.deepEqual(w.cli('coordinators').out.batches[0].conflicts, []);
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F016: dev-batch.accounts precedes the top-level accounts for the same directory', async () => {
  const w = identityWorld();
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ 'dev-batch': { accounts: [{ alias: 'Skill', dir: w.accts[0].dir }] }, accounts: w.accts }));
  const r = await takeoverRecords(w, '--coordinator', 'claude');
  assert.deepEqual(r.take.out.warnings, []);
  assertClaude(r, { name: 'er-i40b', account: 'Skill', dir: w.accts[0].dir });
});

// ---- #202 round 2 review findings ----

test('#202 F003 (round 2): a handover whose paused tick cannot read or write the ledger launches nothing', () => {
  for (const shape of ['refused header', 'broken before the write']) {
    const w = identityWorld({ pool: ['A1', 'A2'] });
    if (shape === 'refused header') w.set((v) => { v.sources[ISSUE].body = noTable(v.sources[ISSUE].body); });
    else { // The tick reads a sound region, which a second marker breaks before its write.
      stubBin(join(w.root, 'bin'), 'gh', `
if (argv[0] === 'api' && argv[1] === ${JSON.stringify(ISSUE)} && argv.length === 2) {
  const reads = (fs.existsSync(env.STUB_FIXTURE + '.reads') ? fs.readFileSync(env.STUB_FIXTURE + '.reads', 'utf8') : '') + 'x';
  fs.writeFileSync(env.STUB_FIXTURE + '.reads', reads);
  if (reads.length === 2) { const v = fixture(); v.sources[argv[1]].body += '\\n<!-- dev-batch:ledger v=1 -->\\n'; fs.writeFileSync(env.STUB_FIXTURE, JSON.stringify(v)); }
}
${GH}`);
    }
    const before = [json(w.file('coordinator.json')), json(w.file('coordinator-display.json'))];
    const hand = w.cli('handover', '--acct', 'A2');
    assert.deepEqual([hand.code, hand.out?.error], [1, 'ledger-region'], `${shape}: ${hand.text}`);
    assert.equal(hand.out.tick.wrote, false);
    assert.deepEqual(w.calls('claude', '--bg'), [], shape);
    assert.deepEqual([json(w.file('coordinator.json')), json(w.file('coordinator-display.json'))], before, shape);
    assert.doesNotMatch(w.body(), /er-i40c2/, shape);
    assert.equal(json(w.file('settings.json')).paused, 'handover'); // as after launch-failed: takeover continues
  }
});

test('#202 F031: the handover recovery step leads to Takeover step 2, whose coordinator flags record the session\'s own identity', async () => {
  const guide = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8').split('\n');
  const recovery = guide.find((l) => l.startsWith('4. On `launch-failed`')) ?? '';
  assert.match(recovery, /continue in this session with Takeover step 2 below/);
  assert.doesNotMatch(recovery, /`B takeover`/); // a bare takeover would record an unknown coordinator
  assert.match(guide.find((l) => l.startsWith('2. Run `B takeover')) ?? '', /^2\. Run `B takeover [^`]*` with the \[coordinator flags\]\(#init\)\./);
  const w = identityWorld({ pool: ['A1', 'A2'] });
  const body = w.body();
  w.set((v) => { v.sources[ISSUE].body = noTable(body); });
  const hand = w.cli('handover', '--acct', 'A2');
  assert.deepEqual([hand.code, hand.out?.error], [1, 'ledger-region'], hand.text);
  w.set((v) => { v.sources[ISSUE].body = body; }); // the owner restores the region
  const r = await takeoverRecords(w, '--coordinator', 'claude'); // step 2, with the coordinator flags
  assertClaude(r, { name: 'er-i40b', account: 'A1', preferred: 'A1', dir: w.accts[0].dir });
  assert.equal(json(w.file('settings.json')).paused, false);
});

test('#202 F008 (round 2): a legacy header\'s raw locator lets no rejected name through, for Claude and Codex', async (t) => {
  const w = identityWorld();
  const legacy = w.body().replace(/^Active coordinator:[\s\S]*?^Batch: /m, 'Coordinator: A1 · `abcdef012345` · ').replace(/^<!-- dev-batch:routing .*\n/m, '');
  assert.match(legacy, /^Coordinator: A1 · `abcdef012345` · .* cap 2 workers/m);
  w.listed(w.accts[0].dir, SID, 'abcdef012345');
  for (const [args, line, warnings] of [
    [['--coordinator', 'claude', '--session-label', 'other-lead'], 'Active coordinator: Claude · session unknown · Claude account A1 · model unknown · effort unknown', 1],
    [['--coordinator', 'codex', '--session-label', 'abcdef012345'], 'Active coordinator: Codex · session unknown · profile unknown', 0],
  ]) {
    rmSync(join(w.root, 'state'), { recursive: true });
    w.set((v) => { v.sources[ISSUE].body = legacy; });
    const take = w.cli('takeover', 'src=40', '--force', ...args);
    assert.equal(take.code, 0, take.text);
    t.after(() => { try { process.kill(take.out.loop.pid); } catch { /* already stopped */ } });
    for (let i = 0; i < 100 && !(existsSync(w.file('lease.json')) && json(w.file('lease.json')).pid === take.out.loop.pid); i++) await sleep(100);
    const r = identityRecords(w, json(w.file('lease.json')));
    assert.equal(w.cli('stop', '--batch', w.dir).out.exited, true);
    assert.deepEqual([r.route.coordinator, r.lease.coordinator, r.display.locator], [null, null, null]);
    assert.deepEqual([r.line, r.marker], [line, '<!-- dev-batch:routing locator=- preferred-account=- -->']);
    assert.equal(identityWarnings(take).length, warnings, take.text);
    assert.doesNotMatch(JSON.stringify([take.out, r, w.body()]), /abcdef012345/);
  }
});

test('#202 F009: the login warnings of init and takeover name the account by its public alias, never its directory', async () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.set((v) => { v.loggedOut = [w.accts[1].dir]; });
  const warning = 'account A2 is not logged in: no session launches in it until it is (config shows its directory)';
  const init = w.init();
  assert.equal(init.code, 0, init.text);
  assert.deepEqual(init.out.warnings, [warning]);
  const take = w.cli('takeover', '--coordinator', 'codex');
  assert.equal(take.code, 0, take.text);
  await stopLoopOf(w, w.dir, take);
  assert.deepEqual(take.out.warnings, [warning]);
});

test('#202 F012 (round 2): a listing that outlasts the bound names nothing: one that handles SIGTERM is killed, one whose pipe stays open is unavailable', async () => {
  const w = identityWorld();
  const a1 = w.accts[0].dir;
  w.transcript(a1, SID, ['er-i40d']);
  const late = JSON.stringify([{ id: 'late0000', sessionId: SID, name: 'late-lead', state: 'working' }]);
  for (const [shape, listing] of [
    ['handles SIGTERM', `process.on('SIGTERM', () => setTimeout(() => { process.stdout.write(${JSON.stringify(late)}); process.exit(0); }, 15000));
  setInterval(() => {}, 1000);`],
    // exit 0 with the full listing at once, while a child process keeps its stdout open past the bound
    ['leaves its pipe open', `process.stdout.write(${JSON.stringify(late)});
  require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 14000)'], { stdio: 'inherit', detached: true }).unref();`],
  ]) {
    stubBin(join(w.root, 'bin'), 'claude', `
if (argv[0] === 'agents' && env.CLAUDE_CONFIG_DIR === ${JSON.stringify(a1)}) {
  ${listing}
} else {
${CLAUDE}
}`);
    const started = Date.now();
    const r = await takeoverRecords(w, '--coordinator', 'claude');
    assert.ok(Date.now() - started < 20_000, `${shape}: took ${Date.now() - started} ms`);
    assertClaude(r, { name: 'er-i40d', account: 'A1', dir: a1 });
  }
});

test('#202 F019: a receipt edit of a region with mixed line endings keeps every row and line, and writes nothing outside it', async () => {
  const w = identityWorld();
  const body = w.body();
  const { start, end } = findRegion(body);
  const lines = body.slice(start, end).split('\n');
  const at = (prefix) => lines.findIndex((l) => l.startsWith(prefix));
  const mixed = (crlf) => body.slice(0, start) + lines.map((l, i) => l + (i === lines.length - 1 ? '' : crlf.includes(i) ? '\r\n' : '\n')).join('') + body.slice(end);
  const kept = (text) => { const { rows, authorization, log } = parseLedger(region(text)).ledger; return { rows, authorization, log }; };
  // An LF block bracketed by CRLF before the Active coordinator line and before the Log; then one CRLF in a task row.
  for (const crlf of [[at('Active coordinator:') - 1, at('<details>') - 1], [at('| 2 |')]]) {
    const before = mixed(crlf);
    w.set((v) => { v.sources[ISSUE].body = before; v.factsDown = true; }); // the started loop cannot write: the receipt edit is what is published
    const r = await takeoverRecords(w, '--coordinator', 'claude');
    assertClaude(r, { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir });
    const after = w.body();
    const [found, was] = [findRegion(after), findRegion(before)];
    assert.deepEqual([after.slice(0, found.start), after.slice(found.end)], [before.slice(0, was.start), before.slice(was.end)]);
    assert.deepEqual(kept(after), kept(before));
    assert.equal(kept(after).rows.length, 2);
    assert.equal(kept(after).authorization, AUTH);
    assert.equal(after.split('<!-- dev-batch:routing ').length, 2);
  }
  // A header without its Batch and Roll call lines leaves the routing marker no place inside the region: nothing is written.
  const bare = body.replace(/^Batch: .*\n/m, '').replace(/^Roll call: .*\n/m, '').replace(/^<!-- dev-batch:routing .*\n/m, '');
  w.set((v) => { v.sources[ISSUE].body = bare; });
  const refused = w.cli('takeover', '--coordinator', 'claude');
  assert.deepEqual([refused.code, refused.out?.error], [1, 'ledger-region'], refused.text);
  assert.equal(w.body(), bare);
});

// #202 F020, F030 (D14): header shapes whose receipt edit would not read as exactly the new Active coordinator and Refine
// lines, decision receipt and routing values: a header line missing, duplicated or misplaced.
const unplaceable = (body) => {
  const below = (line) => body.replace(line, '').replace(/^\| 2 \|.*\n/m, (row) => row + line);
  const [marker, refine] = [/^<!-- dev-batch:routing .*\n/m, /^- Refine: .*\n/m].map((re) => re.exec(body)[0]);
  return [
    ['no Active coordinator line', body.replace(/^Active coordinator: .*\n/m, '')],
    ['no Active coordinator or Refine line', body.replace(/^Active coordinator: .*\n/m, '').replace(/^- Refine: .*\n/m, '')],
    ['no stage summary', body.replace(/^Active coordinator: [^]*?\n(?=Batch: )/m, '')],
    ['the routing marker below the task table', below(marker)],
    ['two identical Active coordinator lines', body.replace(/^Active coordinator: .*\n/m, (line) => line + line)], // F020 (round 4)
    ['two identical decision receipts', body.replace(/^<!-- dev-batch:decisions .*\n/m, (line) => line + line)], // F030 (round 4)
    ['no Refine line in the header, and a matching note below the task table', below(refine)],
  ];
};

test('#202 F020: a takeover whose receipt edit would not show its Active coordinator line and routing values refuses and changes nothing, joined or not', async (t) => {
  const w = identityWorld();
  const body = w.body();
  const records = () => ['coordinator.json', 'coordinator-display.json', 'lease.json', 'ledger.last.md'].map((name) => existsSync(w.file(name)) && readFileSync(w.file(name), 'utf8'));
  const refuses = (label, shape, ...args) => {
    w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; });
    const before = records();
    const r = w.cli('takeover', '--coordinator', 'claude', ...args);
    assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], `${label}: ${r.text}`);
    assert.match(r.out.detail, /a header line is missing, duplicated or misplaced: nothing changed/);
    assert.deepEqual(w.get().writes, [], label); // no source write
    assert.equal(w.body(), shape, label);
    assert.deepEqual(records(), before, label);
  };
  const shapes = unplaceable(body);
  assert.equal(new Set([body, ...shapes.map(([, shape]) => shape)]).size, 8);
  for (const [label, shape] of shapes) assert.notEqual(shape, body, label);
  for (const [label, shape] of shapes) refuses(`loop-starting, ${label}`, shape);
  assert.equal(w.cli('pause').code, 0);
  const start = w.cli('start');
  assert.equal(start.code, 0, start.text);
  t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
  for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100);
  w.set((v) => { v.factsDown = true; }); // the loop's ticks write nothing, so only the takeover could
  for (const [label, shape] of shapes) refuses(`joining, ${label}`, shape, '--batch', w.dir);
  // An unknown session in a pool account: the misplaced marker would hide only the preferred account.
  const [session, configDir] = [w.env.CLAUDE_CODE_SESSION_ID, w.env.CLAUDE_CONFIG_DIR];
  delete w.env.CLAUDE_CODE_SESSION_ID;
  w.env.CLAUDE_CONFIG_DIR = w.accts[1].dir;
  refuses('joining, an unknown session in A2 with the routing marker below the task table', unplaceable(body)[3][1], '--batch', w.dir);
  Object.assign(w.env, { CLAUDE_CODE_SESSION_ID: session, CLAUDE_CONFIG_DIR: configDir });
  // A header with every line in place still joins, and its edit shows the new line and marker.
  w.set((v) => { v.sources[ISSUE].body = body; });
  const take = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude');
  assert.equal(take.code, 0, take.text);
  assert.deepEqual(take.out.loop, { started: false, pid: start.out.pid });
  assertClaude(identityRecords(w, json(w.file('lease.json'))), { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir });
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F030: a refused takeover leaves the selected Codex coordinator\'s wake registration in place, joined or not', { skip: process.platform !== 'linux' }, async (t) => {
  const w = world();
  const init = w.init('40', '--coordinator', 'codex', '--session-label', 'first-lead');
  assert.equal(init.code, 0, init.text);
  const prior = await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
  const binding = json(w.file('wake-binding.json'));
  const display = json(w.file('coordinator-display.json'));
  const body = w.body();
  const { start: from, end: to } = findRegion(body);
  const shapes = [
    ['Roll call and routing lines removed', body.replace(/^Roll call: .*\n/m, '').replace(/^<!-- dev-batch:routing .*\n/m, '')], // the probe's shape
    unplaceable(body)[0], // the F020 check
    unplaceable(body)[4], // F020 (round 4): the first of two identical Active coordinator lines
    unplaceable(body)[5], // F030 (round 4): the first of two identical receipts, while the parser reads the second
    ['two valid decision receipts with different selections', body.replace(/^<!-- dev-batch:decisions (.*) -->\n/m, (line, data) => // F030 (round 5): the edit replaces the second
      `<!-- dev-batch:decisions ${JSON.stringify({ ...JSON.parse(data), active: digest('stale-selection') })} -->\n${line}`)],
    ['no ledger region', body.slice(0, from) + body.slice(to)], // refused while reading the receipts
  ];
  const refused = (path, ...args) => {
    for (const [label, shape] of shapes) {
      w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; });
      const r = w.cli('takeover', '--coordinator', 'claude', ...args);
      assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], `${path}, ${label}: ${r.text}`);
      assert.deepEqual(json(w.file('wake-binding.json')), binding, `${path}, ${label}`);
      assert.deepEqual(json(w.file('coordinator-display.json')), display, `${path}, ${label}`);
      assert.deepEqual([w.body(), w.get().writes], [shape, []], `${path}, ${label}`);
    }
  };
  refused('loop-starting');
  assert.equal(w.cli('pause').code, 0);
  const start = w.cli('start');
  assert.equal(start.code, 0, start.text);
  t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
  for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100);
  w.set((v) => { v.factsDown = true; });
  refused('joining', '--batch', w.dir);
  // A newly queued judgment still wakes the coordinator that stays selected.
  queueJudgment(w.dir, { type: 'stall', task: 41 }, 1000, 'after-refusal.json');
  const woken = await prior.scanAt(1000);
  assert.deepEqual([woken.batches.length, woken.batches[0]?.status], [1, 'submitted'], JSON.stringify(woken));
  assert.equal(prior.queued.length, 1);
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F032 (D14): a forced rebuild whose receipt edit is refused leaves no batch state, so the retry after the repair rebuilds again', async (t) => {
  const w = identityWorld();
  const body = w.body();
  rmSync(join(w.root, 'state'), { recursive: true }); // another host
  for (const [label, shape] of unplaceable(body)) {
    w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; });
    const r = w.cli('takeover', 'src=40', 'cap=3', '--force', '--coordinator', 'claude');
    assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], `${label}: ${r.text}`);
    assert.deepEqual([w.body(), w.get().writes], [shape, []], label);
    assert.deepEqual(existsSync(w.dir) ? readdirSync(w.dir) : [], [], label); // no settings.json, sessions.json or ledger.last.md
  }
  w.set((v) => { v.sources[ISSUE].body = body; }); // the owner repairs the header
  const retry = w.cli('takeover', 'src=40', 'cap=3', '--force', '--coordinator', 'claude');
  assert.equal(retry.code, 0, retry.text);
  t.after(() => { try { process.kill(retry.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, retry);
  assert.deepEqual([retry.out.rebuilt, retry.out.authorization, json(w.file('settings.json')).cap], [w.dir, 'needs-owner', 3]);
  assert.equal(json(w.file('coordinator-display.json')).refineOwner, 'unknown');
  assert.match(region(w.body()), /^- Refine: owner unknown$/m);
});

// ---- #202 round 5 review findings: the takeover validates its whole edited header before any change (D14) ----

const LEGACY_AFTER_MARKER = 'Coordinator: unknown · `abcdef012345` · 🟢 running · cap 2 workers · merge off';

test('#202 F020 (round 5): a legacy Coordinator line restored after the routing marker refuses, as the edited header would still route to it', async (t) => {
  const w = identityWorld();
  const body = w.body();
  const restored = body.replace(/^<!-- dev-batch:routing .*\n/m, (line) => `${line}${LEGACY_AFTER_MARKER}\n`);
  const { coordinator, alias } = parseLedger(region(restored)).ledger.header;
  assert.deepEqual([coordinator, alias], ['abcdef012345', 'unknown']); // what the parser routes to
  const records = () => ['coordinator.json', 'coordinator-display.json', 'lease.json', 'ledger.last.md'].map((name) => existsSync(w.file(name)) && readFileSync(w.file(name), 'utf8'));
  const refuses = (label, ...args) => {
    w.set((v) => { v.sources[ISSUE].body = restored; v.writes = []; });
    const before = records();
    const r = w.cli('takeover', ...args);
    assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], `${label}: ${r.text}`);
    assert.deepEqual([w.body(), w.get().writes], [restored, []], label);
    assert.deepEqual(records(), before, label);
  };
  // The probe: a Codex takeover without a label intends locator=- preferred-account=-, which a public-name filter cannot tell from the restored line.
  for (const args of [['--coordinator', 'codex'], ['--coordinator', 'claude']]) refuses(`loop-starting, ${args[1]}`, ...args);
  assert.equal(w.cli('pause').code, 0);
  const start = w.cli('start');
  assert.equal(start.code, 0, start.text);
  t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
  for (let i = 0; i < 100 && !existsSync(w.file('loop.json')); i++) await sleep(100);
  w.set((v) => { v.factsDown = true; });
  for (const args of [['--coordinator', 'codex'], ['--coordinator', 'claude']]) refuses(`joining, ${args[1]}`, '--batch', w.dir, ...args);
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F020 (round 5): converting a readable legacy header keeps its parsed loop state, cap and merge policy, or refuses', async (t) => {
  const w = identityWorld();
  const body = w.body();
  const legacy = (line) => body.replace(/^Active coordinator:[\s\S]*?^Batch: .*\n/m, `${line}\n`).replace(/^<!-- dev-batch:routing .*\n/m, '');
  const header = (text) => { const { loop, cap, merge, mergeClause } = parseLedger(region(text)).ledger.header; return { loop, cap, merge, mergeClause }; };
  const kept = { loop: 'paused', cap: 2, merge: 'auto', mergeClause: undefined };
  // An extra space before metered: the parser reads the field as metered, so the Batch line keeps the fields after the locator.
  const spaced = legacy('Coordinator: A1 ·  metered · `er-i40c` · 🟡 paused · cap 2 workers · merge auto');
  assert.deepEqual(header(spaced), kept);
  rmSync(join(w.root, 'state'), { recursive: true }); // another host: the rebuild converts the header on the loop-starting path
  w.set((v) => { v.sources[ISSUE].body = spaced; v.writes = []; v.factsDown = true; }); // the started loop cannot write: the receipt edit is what is published
  const take = w.cli('takeover', 'src=40', '--force', '--coordinator', 'claude');
  assert.equal(take.code, 0, take.text);
  t.after(() => { try { process.kill(take.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, take);
  assert.equal(w.get().writes.length, 1);
  assert.deepEqual(header(w.body()), kept);
  assert.match(region(w.body()), /^Active coordinator: Claude · session er-i40b · Claude account A1 · model unknown · effort unknown\n[\s\S]*^Batch: 🟡 paused · cap 2 workers · merge auto$/m);
  // A locator holding a middle dot: the conversion would drop the loop state, cap and merge, so nothing is written.
  rmSync(join(w.root, 'state'), { recursive: true });
  const dotted = legacy('Coordinator: A1 · `er·i40c` · 🟡 paused · cap 2 workers · merge auto');
  assert.deepEqual(header(dotted), kept);
  w.set((v) => { v.sources[ISSUE].body = dotted; v.writes = []; });
  const refused = w.cli('takeover', 'src=40', '--force', '--coordinator', 'claude');
  assert.deepEqual([refused.code, refused.out?.error], [1, 'ledger-region'], refused.text);
  assert.deepEqual([w.body(), w.get().writes, existsSync(w.dir)], [dotted, [], false]);
});

test('#202 D14: a header with neither a routing marker nor a Roll call line refuses rather than write the marker above the region', async () => {
  const w = identityWorld();
  const body = w.body().replace(/^<!-- dev-batch:routing .*\n/m, '').replace(/^Roll call:.*\n/m, '');
  w.set((v) => { v.sources[ISSUE].body = body; v.writes = []; });
  const records = ['coordinator.json', 'coordinator-display.json', 'wake-binding.json'].map((name) => existsSync(w.file(name)) && readFileSync(w.file(name), 'utf8'));
  for (const args of [['--coordinator', 'codex'], ['--coordinator', 'claude']]) {
    const r = w.cli('takeover', ...args);
    assert.deepEqual([r.code, r.out?.error, w.body(), w.get().writes], [1, 'ledger-region', body, []], `${args[1]}: ${r.text}`);
  }
  assert.deepEqual(['coordinator.json', 'coordinator-display.json', 'wake-binding.json'].map((name) => existsSync(w.file(name)) && readFileSync(w.file(name), 'utf8')), records);
});

test('#202 D14: a receipt\'s text inside the Active line, or a routing marker only in the log, refuses and changes nothing', async () => {
  const w = identityWorld();
  const body = w.body();
  const receipt = /^<!-- dev-batch:decisions .*$/m.exec(body)[0];
  const inActive = body.replace(/^Active coordinator: .*$/m, (l) => `${l} ${receipt}`);
  const inLog = body.replace(/^<!-- dev-batch:routing .*\n/m, '').replace(/(<summary>Log, newest first<\/summary>\n\n.*\n\|---\|---\|\n)/, '$1<!-- dev-batch:routing locator=- preferred-account=- --> | an owner\'s note |\n');
  assert.equal(region(inActive).split(receipt).length, 3);
  assert.deepEqual([/^<!-- dev-batch:routing /m.test(region(inLog).split('<details>')[0]), parseLedger(region(inLog)).ledger.log[0]?.event], [false, 'an owner\'s note']);
  for (const [label, shape, args] of [['the receipt repeated in the Active line', inActive, ['--coordinator', 'claude']], ['the routing marker as a log row', inLog, ['--coordinator', 'codex']]]) {
    w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; });
    const r = w.cli('takeover', ...args);
    assert.deepEqual([r.code, r.out?.error, w.body(), w.get().writes], [1, 'ledger-region', shape, []], `${label}: ${r.text}`);
  }
});

test('#202 D14: a pool alias that is key-shaped routes to no preferred account, and the takeover is not refused for it', async (t) => {
  const w = identityWorld({ pool: ['A1', 'A2'] });
  const settings = json(w.file('settings.json'));
  writeFileSync(w.file('settings.json'), JSON.stringify({ ...settings, accounts: settings.accounts.map((a) => (a.dir === w.accts[0].dir ? { ...a, alias: 'sk-i40c2' } : a)) }));
  w.set((v) => { v.factsDown = true; }); // the receipt edit is what is published
  const r = w.cli('takeover', '--coordinator', 'claude');
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already stopped */ } });
  assert.deepEqual([json(w.file('coordinator.json')).alias, parseLedger(region(w.body())).ledger.header.alias], ['sk-i40c2', null]);
  assert.match(region(w.body()), /^<!-- dev-batch:routing locator=er-i40b preferred-account=- -->$/m);
  assert.doesNotMatch(w.body(), /sk-i40c2/);
  await stopLoopOf(w, w.dir, r);
});

test('#202 F033: a refused rebuild writes no batch file and removes none that another command or host left', () => {
  const w = identityWorld();
  const shape = unplaceable(w.body())[4][1]; // two identical Active coordinator lines
  rmSync(join(w.root, 'state'), { recursive: true }); // another host
  const refused = (label) => {
    w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; });
    const r = w.cli('takeover', 'src=40', 'cap=3', '--force', '--coordinator', 'claude');
    assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], `${label}: ${r.text}`);
    assert.deepEqual([w.body(), w.get().writes], [shape, []], label);
  };
  refused('fresh host');
  assert.equal(existsSync(w.dir), false); // validated before the state directory exists
  // A partial restore: the other host's sessions.json and ledger.last.md, without settings.json.
  mkdirSync(w.dir, { recursive: true });
  const kept = { 'sessions.json': JSON.stringify([{ name: 'er-i41a', task: 41, stage: 'implement', state: 'working' }]), 'ledger.last.md': 'a copy from the other host\n' };
  for (const [name, text] of Object.entries(kept)) writeFileSync(w.file(name), text);
  refused('partial restore');
  assert.deepEqual(Object.fromEntries(readdirSync(w.dir).sort().map((name) => [name, readFileSync(w.file(name), 'utf8')])), kept);
  // An owner config saved while the takeover runs, in the window where the round 4 rebuild had already written settings.json.
  const config = JSON.stringify({ cap: 7, extra: 'the owner\'s instructions' });
  w.set((v) => { v.duringListing = { path: w.file('settings.json'), text: config }; });
  refused('config while the identity resolves');
  assert.equal(readFileSync(w.file('settings.json'), 'utf8'), config);
  assert.deepEqual(Object.fromEntries(Object.keys(kept).map((name) => [name, readFileSync(w.file(name), 'utf8')])), kept);
});

test('#202 F034: a forced takeover that refuses its header leaves the other host\'s lease in place', async (t) => {
  const w = identityWorld();
  const body = w.body();
  const foreign = JSON.stringify({ pid: 4242, host: 'other-host.example', alias: null, coordinator: 'er-i40c', holder: null, nonce: 'other-nonce', startedAt: '2026-12-01T00:00:00.000Z' });
  writeFileSync(w.file('lease.json'), foreign);
  const unforced = () => {
    const r = w.cli('takeover', '--coordinator', 'claude');
    assert.deepEqual([r.code, r.out?.error], [1, 'lease-foreign'], r.text);
    assert.equal(readFileSync(w.file('lease.json'), 'utf8'), foreign);
  };
  unforced();
  const shape = unplaceable(body)[4][1]; // two identical Active coordinator lines
  w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; });
  const forced = w.cli('takeover', '--force', '--coordinator', 'claude');
  assert.deepEqual([forced.code, forced.out?.error], [1, 'ledger-region'], forced.text);
  assert.deepEqual([w.body(), w.get().writes], [shape, []]);
  assert.equal(readFileSync(w.file('lease.json'), 'utf8'), foreign);
  w.set((v) => { v.sources[ISSUE].body = body; }); // the owner repairs the header
  unforced(); // still the other host's batch until --force
  const take = w.cli('takeover', '--force', '--coordinator', 'claude');
  assert.equal(take.code, 0, take.text);
  t.after(() => { try { process.kill(take.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, take);
});

test('#202 F035: an Active-only header stays Active-only when the refinement owner does not change, joined or not', async (t) => {
  const w = identityWorld();
  const body = w.body();
  const activeOnly = `- Refine: an owner's note outside the ledger region\n${body.replace(/^- Refine: .*\n/m, '')}`; // only the region's lines count
  assert.doesNotMatch(region(activeOnly), /^- Refine:/m);
  const before = parseLedger(region(activeOnly)).ledger.summary;
  const joins = (label, r) => {
    assert.equal(r.code, 0, `${label}: ${r.text}`);
    const after = region(w.body());
    assert.doesNotMatch(after, /^- Refine:/m, label);
    assert.deepEqual(parseLedger(after).ledger.summary, ['Active coordinator: Claude · session er-i40b · Claude account A1 · model unknown · effort unknown', ...before.slice(1)], label);
  };
  w.set((v) => { v.sources[ISSUE].body = activeOnly; v.writes = []; v.factsDown = true; }); // the receipt edit is what is published
  const started = w.cli('takeover', '--coordinator', 'claude');
  joins('loop-starting', started);
  t.after(() => { try { process.kill(started.out.loop.pid); } catch { /* already stopped */ } });
  const held = () => existsSync(w.file('lease.json')) && json(w.file('lease.json')).pid === started.out.loop.pid && existsSync(w.file('loop-generation.json'));
  for (let i = 0; i < 100 && !held(); i++) await sleep(100);
  assert.ok(held(), 'the first loop acquired its lease and recorded its generation');
  w.set((v) => { v.sources[ISSUE].body = activeOnly; v.writes = []; });
  const joined = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude');
  joins('joining', joined);
  assert.deepEqual(joined.out.loop, { started: false, pid: started.out.loop.pid });
  // A display record from before refinement owners: takeover reads its owner as native, so nothing changes.
  const { refineOwner, ...display } = json(w.file('coordinator-display.json'));
  assert.equal(refineOwner, 'native');
  writeFileSync(w.file('coordinator-display.json'), JSON.stringify(display));
  w.set((v) => { v.sources[ISSUE].body = activeOnly; v.writes = []; });
  joins('joining, no refinement owner on record', w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude'));
  // A misplaced Refine line is never edited: it refuses. Only --refine-owner adds a Refine line (F035, round 7).
  for (const [label, shape, args] of [['a Refine line below the task table', unplaceable(body)[6][1], []]]) {
    w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; });
    const r = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude', ...args);
    assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], `${label}: ${r.text}`);
    assert.deepEqual([w.body(), w.get().writes], [shape, []], label);
  }
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 D14: a source edited between the validation read and the publish refuses decision-deferred and keeps the wake registration', { skip: process.platform !== 'linux' }, async () => {
  const w = world();
  const init = w.init('40', '--coordinator', 'codex', '--session-label', 'first-lead');
  assert.equal(init.code, 0, init.text);
  await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
  const [binding, display, route, body] = [json(w.file('wake-binding.json')), json(w.file('coordinator-display.json')), json(w.file('coordinator.json')), w.body()];
  w.set((v) => { v.writes = []; v.editOnRead = { after: 2, text: 'An owner edit.\n' }; }); // the validation read, then the locked re-read
  const r = w.cli('takeover', '--coordinator', 'claude');
  assert.deepEqual([r.code, r.out?.error], [1, 'decision-deferred'], r.text);
  assert.deepEqual([w.body(), w.get().writes, w.get().editOnRead.after], [body + 'An owner edit.\n', [], 0]);
  assert.deepEqual([json(w.file('wake-binding.json')), json(w.file('coordinator-display.json')), json(w.file('coordinator.json'))], [binding, display, route]);
  // The limit D14 accepts: an edit after the locked re-read is refused at the publish, and the locked step's changes stand.
  w.set((v) => { v.sources[ISSUE].body = body; v.writes = []; v.editOnRead = { after: 3, text: 'A later edit.\n' }; }); // the validation read, the locked re-read, then the publish's read
  const late = w.cli('takeover', '--coordinator', 'claude');
  assert.deepEqual([late.code, late.out?.error, w.get().writes, w.get().editOnRead.after], [1, 'decision-deferred', [], 0], late.text);
  assert.deepEqual([existsSync(w.file('wake-binding.json')), json(w.file('coordinator-display.json')), json(w.file('coordinator.json'))], [false, display, route]);
});

test('#202 D14: settings that an owner saves after the takeover validated stay when it lifts a handover pause', async (t) => {
  const w = identityWorld();
  const settings = { ...json(w.file('settings.json')), paused: 'handover' };
  writeFileSync(w.file('settings.json'), JSON.stringify(settings));
  w.set((v) => { v.duringPatch = { path: w.file('settings.json'), text: JSON.stringify({ ...settings, cap: 7, extra: 'the owner\'s instructions' }) }; });
  const take = w.cli('takeover', '--coordinator', 'claude');
  assert.equal(take.code, 0, take.text);
  t.after(() => { try { process.kill(take.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, take);
  const after = json(w.file('settings.json'));
  assert.deepEqual([after.cap, after.extra, after.paused], [7, 'the owner\'s instructions', false]);
});

// ---- #202 round 7 review findings: one locked commit step, a fixed header shape and a kept receipt (D14) ----

const belowTable = (body, line) => body.replace(/^\| 2 \|.*\n/m, (row) => `${row}${line}\n`);
const lineOf = (body, start) => body.split('\n').find((l) => l.startsWith(start));
const unrouted = (body) => body.replace(/^<!-- dev-batch:routing .*\n/m, '');
const receiptOf = (body) => JSON.parse(/^<!-- dev-batch:decisions (.*) -->$/m.exec(region(body))[1]);

test('#202 F020 (round 7): a duplicated, stale or misplaced Active, Refine or routing line refuses a join by the same coordinator; a placeable header still joins', async (t) => {
  const w = identityWorld();
  w.set((v) => { v.factsDown = true; }); // the loop's ticks write nothing, so only the takeovers could
  const first = w.cli('takeover', '--coordinator', 'claude'); // the coordinator whose lines the joins below repeat
  assert.equal(first.code, 0, first.text);
  t.after(() => { try { process.kill(first.out.loop.pid); } catch { /* already stopped */ } });
  const held = () => existsSync(w.file('lease.json')) && json(w.file('lease.json')).pid === first.out.loop.pid && existsSync(w.file('loop-generation.json'));
  for (let i = 0; i < 100 && !held(); i++) await sleep(100);
  const records = () => ['coordinator.json', 'coordinator-display.json', 'lease.json', 'ledger.last.md'].map((name) => existsSync(w.file(name)) && readFileSync(w.file(name), 'utf8'));
  const body = w.body();
  const [claude, codex] = [['--coordinator', 'claude'], ['--coordinator', 'codex']]; // a Codex without a label routes to neither a locator nor an account
  const noRollCall = unrouted(body).replace(/^Roll call: .*\n/m, '');
  for (const [label, shape, args] of [
    ['two identical Active coordinator lines', body.replace(/^Active coordinator: .*\n/m, (l) => l + l), claude],
    ['two identical Refine lines', body.replace(/^- Refine: .*\n/m, (l) => l + l), claude],
    ['a stale Active coordinator line below the task table', belowTable(body, 'Active coordinator: Claude · session obsolete-lead · Claude account A1'), claude],
    ['a stale Refine line below the task table', belowTable(body, '- Refine: owner unknown'), claude],
    ['the Refine line above the Active coordinator line', body.replace(/^- Refine: .*\n/m, '').replace(/^Active coordinator: /m, `${lineOf(body, '- Refine:')}\nActive coordinator: `), claude],
    ['two identical routing markers', body.replace(/^<!-- dev-batch:routing .*\n/m, (l) => l + l), claude],
    ['a stale routing marker below the task table', belowTable(body, lineOf(body, '<!-- dev-batch:routing ')), claude],
    ['no routing marker, and the Roll call line below the task table', belowTable(noRollCall, lineOf(body, 'Roll call:')), codex],
    ['no routing marker, and the Roll call line above the Batch line', noRollCall.replace(/^Batch: /m, `${lineOf(body, 'Roll call:')}\nBatch: `), codex],
  ]) {
    assert.notEqual(shape, body, label);
    w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; });
    const before = records();
    const r = w.cli('takeover', '--batch', w.dir, ...args);
    assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], `${label}: ${r.text}`);
    assert.deepEqual([w.body(), w.get().writes], [shape, []], label);
    assert.deepEqual(records(), before, label);
  }
  // The same coordinator joins a header with every line in place, and a header without a routing marker gains it after the Roll call line.
  w.set((v) => { v.sources[ISSUE].body = body; v.writes = []; });
  const same = w.cli('takeover', '--batch', w.dir, ...claude);
  assert.equal(same.code, 0, same.text);
  assert.deepEqual([same.out.loop, w.get().writes.length], [{ started: false, pid: first.out.loop.pid }, 1]);
  w.set((v) => { v.sources[ISSUE].body = unrouted(v.sources[ISSUE].body); v.writes = []; });
  const routed = w.cli('takeover', '--batch', w.dir, ...codex);
  assert.equal(routed.code, 0, routed.text);
  assert.equal(w.get().writes.length, 1);
  assert.match(region(w.body()).split(/^\| # \|/m)[0], /^Roll call: .*\n<!-- dev-batch:routing locator=- preferred-account=- -->$/m);
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F030 (round 7): a takeover refuses a source whose decision receipt is gone while the last written ledger has one, and keeps the wake registration', { skip: process.platform !== 'linux' }, async (t) => {
  const w = decisionBatch();
  // Owner decisions are not held to the takeover's header shape: with a doubled Active line the question still shows.
  w.set((v) => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/^Active coordinator: .*\n/m, (l) => l + l); });
  w.show();
  w.set((v) => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/^(Active coordinator: .*\n)\1/m, '$1'); });
  w.tick();
  assert.equal(w.decision('check').status, 'shown');
  assert.ok(parseLedger(readFileSync(w.file('ledger.last.md'), 'utf8')).ledger.decisions);
  await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
  const files = ['wake-binding.json', 'coordinator-display.json', 'coordinator.json'];
  const before = files.map((name) => readFileSync(w.file(name), 'utf8'));
  const body = w.body();
  const deleted = body.replace(/^<!-- dev-batch:decisions .*\n/m, '');
  w.set((v) => { v.sources[ISSUE].body = deleted; v.writes = []; });
  const r = w.cli('takeover', '--coordinator', 'claude');
  assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], r.text);
  assert.match(r.out.detail, /lacks the decision receipt that the last written ledger has: nothing changed/);
  assert.deepEqual([w.body(), w.get().writes], [deleted, []]);
  assert.deepEqual(files.map((name) => readFileSync(w.file(name), 'utf8')), before);
  // Restored, the receipt still shows the question as shown to the coordinator that stays selected.
  w.set((v) => { v.sources[ISSUE].body = body; });
  assert.equal(w.decision('check').status, 'shown');
  // A successor that joins the running loop retires that registration in its locked step.
  assert.equal(w.cli('pause').code, 0);
  const start = w.cli('start');
  assert.equal(start.code, 0, start.text);
  t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
  const held = () => existsSync(w.file('lease.json')) && json(w.file('lease.json')).pid === start.out.pid && existsSync(w.file('loop-generation.json'));
  for (let i = 0; i < 100 && !held(); i++) await sleep(100);
  w.set((v) => { v.factsDown = true; });
  assert.ok(existsSync(w.file('wake-binding.json')));
  const joined = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude');
  assert.equal(joined.code, 0, joined.text);
  assert.deepEqual([joined.out.loop, existsSync(w.file('wake-binding.json'))], [{ started: false, pid: start.out.pid }, false]);
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F030 (round 7): a ledger whose last written copy has no decision receipt either still gets one, on a takeover and a rebuild', async (t) => {
  const w = identityWorld();
  const strip = (text) => text.replace(/^<!-- dev-batch:decisions .*\n/m, '');
  const withReceipt = readFileSync(w.file('ledger.last.md'), 'utf8');
  for (const name of ['ledger.last.md', 'ledger.next.md']) if (existsSync(w.file(name))) writeFileSync(w.file(name), strip(readFileSync(w.file(name), 'utf8')));
  w.set((v) => { v.sources[ISSUE].body = strip(v.sources[ISSUE].body); v.factsDown = true; });
  assert.equal(/^<!-- dev-batch:decisions /m.test(w.body()), false);
  const take = w.cli('takeover', '--coordinator', 'claude');
  assert.equal(take.code, 0, take.text);
  t.after(() => { try { process.kill(take.out.loop.pid); } catch { /* already stopped */ } });
  assert.deepEqual(receiptOf(w.body()), { active: digest(take.out.selection) });
  await stopLoopOf(w, w.dir, take);
  // A rebuild has no local ledger, whatever partial copy another host left: its receipt is new too.
  rmSync(join(w.root, 'state'), { recursive: true });
  mkdirSync(w.dir, { recursive: true });
  writeFileSync(w.file('ledger.last.md'), withReceipt);
  w.set((v) => { v.sources[ISSUE].body = strip(v.sources[ISSUE].body); });
  const rebuilt = w.cli('takeover', 'src=40', '--force', '--coordinator', 'claude');
  assert.equal(rebuilt.code, 0, rebuilt.text);
  t.after(() => { try { process.kill(rebuilt.out.loop.pid); } catch { /* already stopped */ } });
  assert.deepEqual(receiptOf(w.body()), { active: digest(rebuilt.out.selection) });
  await stopLoopOf(w, w.dir, rebuilt);
});

test('#202 F032 (round 7): a fresh-host rebuild whose locked re-read sees an owner edit refuses and leaves no batch state, so the same rebuild runs again', async (t) => {
  const w = identityWorld();
  const body = w.body();
  rmSync(join(w.root, 'state'), { recursive: true }); // another host
  w.set((v) => { v.writes = []; v.editOnRead = { after: 2, text: 'An owner edit.\n' }; }); // the rebuild's read, which it also validates (F040), then the locked re-read
  const r = w.cli('takeover', 'src=40', 'cap=3', '--force', '--coordinator', 'claude');
  assert.deepEqual([r.code, r.out?.error], [1, 'decision-deferred'], r.text);
  assert.deepEqual([w.body(), w.get().writes, w.get().editOnRead.after], [`${body}An owner edit.\n`, [], 0]);
  assert.deepEqual(existsSync(w.dir) ? readdirSync(w.dir) : [], []); // no settings.json, sessions.json, ledger.last.md or lease
  w.set((v) => { delete v.editOnRead; v.sources[ISSUE].body = body; }); // the owner repairs the source
  const retry = w.cli('takeover', 'src=40', 'cap=3', '--force', '--coordinator', 'claude');
  assert.equal(retry.code, 0, retry.text);
  t.after(() => { try { process.kill(retry.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, retry);
  assert.deepEqual([retry.out.rebuilt, json(w.file('settings.json')).cap], [w.dir, 3]);
});

test('#202 F033 (round 7): a forced rebuild that finds the batch installed, or its lease held, replaces no file, the owner\'s saved configuration included', () => {
  const w = identityWorld();
  const body = w.body();
  const installed = { 'ledger.last.md': readFileSync(w.file('ledger.last.md'), 'utf8'), 'sessions.json': '[]',
    'settings.json': JSON.stringify({ ...json(w.file('settings.json')), cap: 7, extra: 'the owner\'s instructions' }) };
  const files = () => Object.fromEntries(readdirSync(w.dir).sort().map((name) => [name, readFileSync(w.file(name), 'utf8')]));
  // The other rebuild's files, and its settings.json with the config the owner saved, land while this one resolves its identity.
  const race = (label, shape, error) => {
    rmSync(join(w.root, 'state'), { recursive: true, force: true });
    mkdirSync(w.dir, { recursive: true });
    for (const name of ['ledger.last.md', 'sessions.json']) writeFileSync(w.file(name), installed[name]);
    w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; v.duringListing = { path: w.file('settings.json'), text: installed['settings.json'] }; });
    const r = w.cli('takeover', 'src=40', 'cap=3', '--force', '--coordinator', 'claude');
    assert.deepEqual([r.code, r.out?.error], [1, error], `${label}: ${r.text}`);
    assert.deepEqual([w.body(), w.get().writes, files()], [shape, [], installed], label);
    return r;
  };
  assert.match(race('a valid header', body, 'lease-held').out.detail, /another takeover installed this batch first: nothing changed/);
  race('a header its own validation refuses', unplaceable(body)[4][1], 'ledger-region');
  // A partial restore without settings.json whose lease a live process of this host holds: the held lease refuses before any install.
  rmSync(join(w.root, 'state'), { recursive: true });
  mkdirSync(w.dir, { recursive: true });
  const partial = { 'lease.json': JSON.stringify({ pid: process.pid, host: hostname(), holder: null, nonce: 'held-nonce', startedAt: '2026-12-01T00:00:00.000Z' }),
    'ledger.last.md': 'a copy from the other host\n', 'sessions.json': JSON.stringify([{ name: 'er-i41a', task: 41, stage: 'implement', state: 'working' }]) };
  for (const [name, text] of Object.entries(partial)) writeFileSync(w.file(name), text);
  w.set((v) => { v.sources[ISSUE].body = body; v.writes = []; delete v.duringListing; });
  const held = w.cli('takeover', 'src=40', 'cap=3', '--force', '--coordinator', 'claude');
  assert.deepEqual([held.code, held.out?.error], [1, 'lease-held'], held.text);
  assert.deepEqual([w.get().writes, files()], [[], partial]);
});

test('#202 F034 (round 7): a forced takeover whose locked re-read sees a source edit leaves another host\'s lease, or a stale one of this host, as it was', () => {
  const w = identityWorld();
  const body = w.body();
  const foreign = JSON.stringify({ pid: 4242, host: 'other-host.example', alias: null, coordinator: 'er-i40c', holder: null, nonce: 'other-nonce', startedAt: '2026-12-01T00:00:00.000Z' });
  // The lease check comes first: another host's lease refuses an unforced takeover before its header is checked.
  writeFileSync(w.file('lease.json'), foreign);
  w.set((v) => { v.sources[ISSUE].body = unplaceable(body)[4][1]; });
  const first = w.cli('takeover', '--coordinator', 'claude');
  assert.deepEqual([first.code, first.out?.error], [1, 'lease-foreign'], first.text);
  const stale = JSON.stringify({ pid: 4194305, host: hostname(), alias: null, coordinator: 'er-i40c', holder: 'cli', nonce: 'stale-nonce', startedAt: '2026-12-01T00:00:00.000Z' }); // above any pid_max
  for (const [label, lease] of [['another host', foreign], ['a stale lease of this host', stale]]) {
    writeFileSync(w.file('lease.json'), lease);
    w.set((v) => { v.sources[ISSUE].body = body; v.writes = []; v.editOnRead = { after: 2, text: 'An owner edit.\n' }; }); // the validation read, then the locked re-read
    const r = w.cli('takeover', '--force', '--coordinator', 'claude');
    assert.deepEqual([r.code, r.out?.error, w.get().editOnRead.after], [1, 'decision-deferred', 0], `${label}: ${r.text}`);
    assert.deepEqual([w.body(), w.get().writes], [`${body}An owner edit.\n`, []], label);
    assert.equal(readFileSync(w.file('lease.json'), 'utf8'), lease, label);
  }
  // After the repair the batch is still the other host's until --force.
  writeFileSync(w.file('lease.json'), foreign);
  w.set((v) => { delete v.editOnRead; v.sources[ISSUE].body = body; });
  const unforced = w.cli('takeover', '--coordinator', 'claude');
  assert.deepEqual([unforced.code, unforced.out?.error], [1, 'lease-foreign'], unforced.text);
  assert.equal(readFileSync(w.file('lease.json'), 'utf8'), foreign);
});

test('#202 F035 (round 7): without --refine-owner a takeover or forced rebuild keeps an Active-only header Active-only; --refine-owner adds the Refine line', async (t) => {
  const w = identityWorld();
  const activeOnly = () => w.set((v) => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/^- Refine: .*\n/m, ''); v.factsDown = true; });
  const take = async (label, ...args) => {
    const r = w.cli('takeover', ...args);
    assert.equal(r.code, 0, `${label}: ${r.text}`);
    t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already stopped */ } });
    await stopLoopOf(w, w.dir, r);
    const lines = region(w.body()).split('\n');
    const at = lines.findIndex((l) => l.startsWith('Active coordinator:'));
    return { refine: lines.filter((l) => l.startsWith('- Refine:')), next: lines[at + 1] };
  };
  // A takeover after a coordinator-owned refinement, which shows the owner as unknown where the header has a Refine line.
  writeFileSync(w.file('coordinator-display.json'), JSON.stringify({ ...json(w.file('coordinator-display.json')), refineOwner: 'coordinator' }));
  activeOnly();
  assert.deepEqual((await take('takeover', '--coordinator', 'claude')).refine, []);
  rmSync(join(w.root, 'state'), { recursive: true }); // a rebuild on another host, which knows no refinement owner
  assert.deepEqual((await take('forced rebuild', 'src=40', '--force', '--coordinator', 'claude')).refine, []);
  rmSync(join(w.root, 'state'), { recursive: true });
  const native = await take('forced rebuild with --refine-owner native', 'src=40', '--force', '--coordinator', 'claude', '--refine-owner', 'native');
  assert.equal(native.refine.length, 1);
  assert.match(native.next, /^- Refine: native Claude · /);
  activeOnly();
  const owned = await take('takeover with --refine-owner coordinator', '--coordinator', 'claude', '--refine-owner', 'coordinator');
  assert.deepEqual([owned.refine, owned.next], [['- Refine: coordinator (Claude)'], '- Refine: coordinator (Claude)']);
  // A header that has a Refine line keeps one, replaced in place.
  const replaced = await take('takeover with --refine-owner native over a Refine line', '--coordinator', 'claude', '--refine-owner', 'native');
  assert.equal(replaced.refine.length, 1);
  assert.match(replaced.next, /^- Refine: native Claude · /);
});

test('#202 F037: a rebuild run from a subdirectory of the checkout makes every listing and login check in the checkout root', async (t) => {
  const w = identityWorld();
  rmSync(join(w.root, 'state'), { recursive: true }); // another host
  const sub = join(w.checkout, 'docs');
  mkdirSync(sub);
  const from = w.calls('claude').length;
  const r = spawnSync(process.execPath, [BATCH, 'takeover', 'src=40', '--force', '--coordinator', 'claude'], { cwd: sub, env: w.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  t.after(() => { try { process.kill(out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, { out });
  const calls = w.calls('claude').slice(from).filter((c) => ['agents', 'auth'].includes(c.argv[0]));
  assert.deepEqual([calls.some((c) => c.argv[0] === 'agents'), calls.some((c) => c.argv[0] === 'auth')], [true, true]);
  assert.deepEqual([...new Set(calls.map((c) => c.cwd))], [w.checkout]);
});

test('#202 F038: a transcript entry that names another session is no name evidence', async () => {
  const w = identityWorld();
  const a1 = w.accts[0].dir;
  w.listed(a1, SID, null);
  w.transcript(a1, SID, []);
  writeFileSync(join(a1, 'projects', '-checkout', `${SID}.jsonl`), `${JSON.stringify({ type: 'agent-name', agentName: 'other-lead', sessionId: SID2 })}\n`);
  assertClaude(await takeoverRecords(w, '--coordinator', 'claude'), { name: null, account: 'A1', dir: a1 });
});

test('#202 F023: a Codex takeover reads neither Claude variable', async () => {
  const w = identityWorld();
  const trace = join(w.root, 'env-reads');
  const preload = join(w.root, 'trace-env.mjs');
  // Only the takeover process: a read of either variable is logged; a copy of the environment (for a child) never lists them.
  writeFileSync(preload, `import { appendFileSync } from 'node:fs';
if (process.argv[1]?.endsWith('batch.mjs') && process.argv.includes('takeover')) {
  const traced = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SESSION_ID']);
  process.env = new Proxy({ ...process.env }, {
    get: (target, key) => { if (traced.has(key)) appendFileSync(${JSON.stringify(trace)}, key + '\\n'); return target[key]; },
    ownKeys: (target) => Reflect.ownKeys(target).filter((key) => !traced.has(key)),
  });
}
`);
  w.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
  const read = () => (existsSync(trace) ? readFileSync(trace, 'utf8') : '');
  const codex = await takeoverRecords(w, '--coordinator', 'codex', '--codex-profile', 'azure');
  assert.equal(codex.line, 'Active coordinator: Codex · session unknown · profile azure');
  assert.equal(read(), '');
  const claude = await takeoverRecords(w, '--coordinator', 'claude'); // the trace sees the reads it is looking for
  assertClaude(claude, { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir });
  assert.deepEqual([...new Set(read().trim().split('\n'))].sort(), ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR']);
});

test('#202 F024: an account mismatch warning names the account as the records show it', async () => {
  const w = identityWorld();
  const [a1, a2] = w.accts.map((a) => a.dir);
  assert.equal(w.cli('config', `accounts=${JSON.stringify([{ alias: 'A1', dir: a2 }])}`).code, 0); // the pool gives A1 to another directory
  const r = await takeoverRecords(w, '--coordinator', 'claude', '--claude-account', 'A1');
  assertClaude(r, { name: 'er-i40b', account: null, dir: a1 });
  assert.deepEqual(identityWarnings(r.take), ["coordinator-identity: --claude-account A1 is not this session's CLAUDE_CONFIG_DIR, so the records name unknown"]);
});

test('#202 F025: B coordinators shows a settings-file alias that the line rejects as unknown too', async () => {
  const w = identityWorld();
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts: [{ alias: 'abcdef012345', dir: w.accts[0].dir }, w.accts[1]] }));
  const r = await takeoverRecords(w, '--coordinator', 'claude');
  assert.deepEqual(r.take.out.warnings, []);
  assertClaude(r, { name: 'er-i40b', account: null, dir: w.accts[0].dir });
  const [listed] = w.cli('coordinators').out.batches;
  assert.deepEqual([listed.session, listed.account, listed.conflicts], ['er-i40b', null, []]);
});

test('#202 F026 (D1): listing entries that give this session different names leave the name to the transcript', async () => {
  const w = identityWorld();
  const a1 = w.accts[0].dir;
  w.transcript(a1, SID, ['er-i40d']);
  const entry = (id, name) => ({ id, sessionId: SID, name, state: 'working', cwd: w.checkout });
  w.set((v) => { v.agents[a1] = [entry(SID.slice(0, 8), 'er-i40b'), entry('second00', 'other-lead')]; });
  assertClaude(await takeoverRecords(w, '--coordinator', 'claude'), { name: 'er-i40d', account: 'A1', dir: a1 });
  w.set((v) => { v.agents[a1] = [entry(SID.slice(0, 8), 'er-i40b'), entry('second00', 'er-i40b')]; }); // one name twice still names it
  assertClaude(await takeoverRecords(w, '--coordinator', 'claude'), { name: 'er-i40b', account: 'A1', dir: a1 });
});

// ---- #202 round 8 review findings: one source revision, one header grammar, the last written receipt, wake after lease ----

const withoutReceipt = (text) => text.replace(/^<!-- dev-batch:decisions .*\n/m, '');

const taskTable = (text) => text.slice(text.indexOf('| # |'));
const localBaseline = (text) => withoutReceipt(region(text)).replace('#41 Export', '#41 Local baseline').replace(/(\| 1 \|[^\n]*)\n/, '$1\r\n');

for (const path of ['join', 'loop-starting takeover', 'rebuild']) {
  for (const missing of [false, true]) {
    test(`#202 F030 (round 10): ${path} records the published header and shown receipt with a ${missing ? 'missing' : 'receipt-less'} last ledger`, { skip: process.platform !== 'linux' }, async (t) => {
      const w = decisionBatch();
      w.show();
      w.tick();
      const body = w.body(), last = w.file('ledger.last.md');
      const baseline = localBaseline(body);
      const sourceReceipt = receiptOf(body);
      assert.ok(sourceReceipt[digest(question(10).url.toLowerCase())]);
      w.set(v => { v.factsDown = true; });
      let pid;
      t.after(() => { if (pid) try { process.kill(pid); } catch { /* already stopped */ } });
      const held = async () => {
        for (let i = 0; i < 100; i++) {
          const lease = existsSync(w.file('lease.json')) && json(w.file('lease.json'));
          if (lease.pid === pid && existsSync(w.file('loop-generation.json')) && json(w.file('loop-generation.json')) === lease.nonce) return;
          await sleep(100);
        }
        assert.fail('loop did not acquire the lease');
      };
      if (path === 'join') {
        const r = w.cli('start');
        assert.equal(r.code, 0, r.text);
        pid = r.out.pid;
        await held();
      }
      if (path === 'rebuild') {
        rmSync(w.dir, { recursive: true });
        mkdirSync(w.dir);
      }
      if (missing) rmSync(last, { force: true });
      else writeFileSync(last, withoutReceipt(region(body)));
      // The publisher must read the installed baseline again, inside its lock, even on a rebuild.
      w.set(v => { v.writes = []; v.duringPatch = { path: last, ...(missing ? {} : { text: baseline }) }; });
      const args = path === 'rebuild' ? ['--force', 'src=40'] : ['--batch', w.dir];
      const first = w.cli('takeover', ...args, '--coordinator', 'codex', '--session-label', 'next-lead');
      assert.equal(first.code, 0, first.text);
      assert.equal(first.out.loop.started, path !== 'join');
      if (path === 'join') assert.equal(first.out.loop.pid, pid);
      pid = first.out.loop.pid;
      await held();
      const [published] = w.get().writes;
      assert.equal(w.get().writes.length, 1);
      assert.deepEqual(receiptOf(published), { ...sourceReceipt, active: digest(first.out.selection) });
      const saved = readFileSync(last, 'utf8');
      const expected = region(published);
      assert.equal(saved, missing ? expected : expected.slice(0, expected.indexOf('| # |')) + taskTable(baseline));
      if (path === 'join') {
        w.selection = first.out.selection;
        w.set(v => { v.factsDown = false; });
        const check = w.decision('check');
        w.set(v => { v.factsDown = true; });
        assert.equal(check.status, 'shown', JSON.stringify(check));
        pid = check.loop.pid;
        await held();
        assert.deepEqual(w.get().writes, [published]);
      }
      await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
      const wake = readFileSync(w.file('wake-binding.json'), 'utf8');
      const deleted = withoutReceipt(w.body());
      w.set(v => { v.sources[ISSUE].body = deleted; v.writes = []; });
      const second = w.cli('takeover', '--batch', w.dir, '--coordinator', 'codex');
      assert.deepEqual([second.code, second.out?.error], [1, 'ledger-region'], second.text);
      assert.deepEqual([w.body(), w.get().writes, readFileSync(w.file('wake-binding.json'), 'utf8')], [deleted, [], wake]);
      assert.equal(w.cli('stop').out.exited, true);
      pid = null;
    });
  }
}

for (const missing of [false, true]) {
  test(`#202 F030 (round 10): an owner decision records its verified receipt with a ${missing ? 'missing' : 'different'} last ledger`, () => {
    const w = decisionBatch();
    const last = w.file('ledger.last.md'), body = w.body();
    writeFileSync(w.file('ledger.next.md'), region(body));
    const baseline = localBaseline(body).replace(/^Active coordinator: .*/m, 'Active coordinator: unknown');
    if (missing) rmSync(last);
    else writeFileSync(last, baseline);
    const check = w.decision('check');
    assert.equal(check.status, 'prompt', JSON.stringify(check));
    const expected = region(w.body());
    assert.equal(readFileSync(last, 'utf8'), missing ? expected : expected.slice(0, expected.indexOf('| # |')) + taskTable(baseline));
    assert.equal(w.decision('shown', '--fingerprint', check.fingerprint).status, 'shown');
    assert.equal(parseLedger(readFileSync(last, 'utf8')).ledger.decisions, w.ledger().decisions);
  });
}

for (const step of ['reserve', 'release']) {
  test(`#202 F030 (round 10): pickup ${step} records its receipt before another tick`, () => {
    const { w, pick, q } = reviewInterview();
    if (step === 'release') assert.equal(preventSpawn(w, pick).retryable, true);
    else {
      w.set(v => { v.noReceipt = true; });
      assert.equal(pick().error, 'launch-failed');
    }
    const published = receiptOf(w.body());
    assert.equal(!!published[digest(q.url.toLowerCase())].picked, step === 'reserve');
    assert.deepEqual(receiptOf(readFileSync(w.file('ledger.last.md'), 'utf8')), published);
  });
}

test('#202 F030 (round 10): recording an owner decision preserves a last ledger behind an inaccessible directory', { skip: process.platform !== 'linux' || process.getuid() === 0 }, () => {
  const w = decisionBatch();
  const last = w.file('ledger.last.md'), folder = join(w.root, 'archived');
  mkdirSync(folder);
  const original = readFileSync(last, 'utf8');
  writeFileSync(w.file('ledger.next.md'), original);
  fs.renameSync(last, join(folder, 'last'));
  symlinkSync(join(folder, 'last'), last);
  fs.chmodSync(folder, 0);
  try {
    w.set(v => { v.writes = []; });
    assert.match(w.decision('check').detail, /EACCES/);
    assert.equal(w.get().writes.length, 1);
    assert.ok(fs.lstatSync(last).isSymbolicLink());
  } finally { fs.chmodSync(folder, 0o700); }
  assert.equal(readFileSync(last, 'utf8'), original);
});

test('#202 F020 (round 8): the header check counts a line wherever the parser would read it, with a nonbreaking space in the task-table header or an indented duplicate', async (t) => {
  const w = identityWorld();
  w.set((v) => { v.factsDown = true; }); // the loop's ticks write nothing, so only the takeovers could
  const first = w.cli('takeover', '--coordinator', 'claude');
  assert.equal(first.code, 0, first.text);
  t.after(() => { try { process.kill(first.out.loop.pid); } catch { /* already stopped */ } });
  const held = () => existsSync(w.file('lease.json')) && json(w.file('lease.json')).pid === first.out.loop.pid && existsSync(w.file('loop-generation.json'));
  for (let i = 0; i < 100 && !held(); i++) await sleep(100);
  const records = () => ['coordinator.json', 'coordinator-display.json', 'lease.json', 'ledger.last.md', 'ledger.next.md'].map((name) => existsSync(w.file(name)) && readFileSync(w.file(name), 'utf8'));
  const body = w.body();
  const nbsp = body.replace(/^\| # \|/m, '| # |'); // the parser trims the nonbreaking space from the cell and still finds the table
  assert.notEqual(nbsp, body);
  assert.deepEqual(parseLedger(region(nbsp)).ledger.rows.map((r) => r.issue), [41, 42]);
  const [refine, marker] = [lineOf(body, '- Refine:'), lineOf(body, '<!-- dev-batch:routing ')];
  const codex = ['--coordinator', 'codex']; // without a label: no locator and no account, so the routing values are those of no marker
  for (const [label, shape] of [
    ['a nonbreaking space after # and the Refine line below the tasks', belowTable(nbsp.replace(`${refine}\n`, ''), refine)],
    ['a nonbreaking space after # and the only routing marker below the tasks', belowTable(nbsp.replace(`${marker}\n`, ''), marker)],
    ['an indented duplicate Active coordinator line', body.replace(/^Active coordinator: .*\n/m, (l) => `${l}  ${l}`)],
    ['a tab-indented duplicate Refine line', body.replace(/^- Refine: .*\n/m, (l) => `${l}\t${l}`)],
    ['a duplicate Refine line with two spaces after its dash', body.replace(/^- Refine: .*\n/m, (l) => `${l}${l.replace('- ', '-  ')}`)],
    ['a duplicate routing marker indented by a nonbreaking space', body.replace(/^<!-- dev-batch:routing .*\n/m, (l) => `${l} ${l}`)],
    ['an indented duplicate decision receipt', body.replace(/^<!-- dev-batch:decisions .*\n/m, (l) => `${l} ${l}`)],
    ['an indented stale Active coordinator line below the tasks', belowTable(body, '   Active coordinator: Claude · session obsolete-lead · Claude account A1')],
  ]) {
    assert.notEqual(shape, body, label);
    w.set((v) => { v.sources[ISSUE].body = shape; v.writes = []; });
    const before = records();
    const r = w.cli('takeover', '--batch', w.dir, ...codex);
    assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], `${label}: ${r.text}`);
    assert.match(r.out.detail, /a header line is missing, duplicated or misplaced: nothing changed/, label);
    assert.deepEqual([w.body(), w.get().writes], [shape, []], label);
    assert.deepEqual(records(), before, label);
  }
  // The same nonbreaking-space header with every line in place joins.
  w.set((v) => { v.sources[ISSUE].body = nbsp; v.writes = []; });
  const placed = w.cli('takeover', '--batch', w.dir, ...codex);
  assert.equal(placed.code, 0, placed.text);
  assert.deepEqual([placed.out.loop, w.get().writes.length], [{ started: false, pid: first.out.loop.pid }, 1]);
  assert.match(region(w.body()), /^<!-- dev-batch:routing locator=- preferred-account=- -->$/m);
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F020 (round 8): a legacy Coordinator header converts on a ledger with an extra column and an earlier Log', async () => {
  const w = identityWorld();
  const legacy = w.body()
    .replace(/^Active coordinator: [^]*?\nBatch: (.*)\n/m, 'Coordinator: A1 · `er-i40c` · $1\n')
    .replace(/^<!-- dev-batch:routing .*\n/m, '')
    .replace(/^(\| # \|.*\| Next) \|$/m, '$1 | Owner note |').replace(/^(\|---(?:\|---)*)\|$/m, '$1|---|').replace(/^(\| [12] \|.*) \|$/gm, '$1 | — |')
    .replace(/^<!-- \/dev-batch:ledger -->$/m, '\n<details><summary>Earlier log</summary>\n\n| Time (UTC) | Event |\n|---|---|\n| 11-01 09:00 | An earlier entry |\n\n</details>\n<!-- /dev-batch:ledger -->');
  const parsed = parseLedger(region(legacy)).ledger;
  assert.deepEqual([parsed.summary, parsed.routing, parsed.columns?.at(-1), parsed.earlierLog?.length, parsed.header.coordinator], [undefined, undefined, 'Owner note', 1, 'er-i40c']);
  w.set((v) => { v.sources[ISSUE].body = legacy; v.factsDown = true; });
  const r = await takeoverRecords(w, '--coordinator', 'claude');
  assertClaude(r, { name: 'er-i40b', account: 'A1', dir: w.accts[0].dir });
  const converted = parseLedger(region(w.body())).ledger;
  assert.deepEqual([converted.routing, converted.columns, converted.earlierLog], [true, parsed.columns, parsed.earlierLog]);
});

test('#202 F030 (round 8): a takeover reads the receipt from ledger.last.md, not a pending ledger.next.md that lacks it, and keeps the wake registration', { skip: process.platform !== 'linux' }, async () => {
  const w = world();
  const init = w.init('40', '--coordinator', 'codex', '--session-label', 'first-lead');
  assert.equal(init.code, 0, init.text);
  assert.ok(parseLedger(readFileSync(w.file('ledger.last.md'), 'utf8')).ledger.decisions);
  await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
  writeFileSync(w.file('ledger.next.md'), withoutReceipt(readFileSync(w.file('ledger.last.md'), 'utf8'))); // pending after a failed tick
  const files = ['wake-binding.json', 'coordinator-display.json', 'coordinator.json', 'ledger.last.md', 'ledger.next.md'];
  const before = files.map((name) => readFileSync(w.file(name), 'utf8'));
  const deleted = withoutReceipt(w.body());
  w.set((v) => { v.sources[ISSUE].body = deleted; v.writes = []; });
  const r = w.cli('takeover', '--coordinator', 'claude');
  assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], r.text);
  assert.match(r.out.detail, /lacks the decision receipt that the last written ledger has: nothing changed/);
  assert.deepEqual([w.body(), w.get().writes], [deleted, []]);
  assert.deepEqual(files.map((name) => readFileSync(w.file(name), 'utf8')), before);
});

test('#202 F030 (round 8): a batch whose ledger.last.md has no receipt gets one, whatever a pending ledger.next.md holds', async (t) => {
  const w = identityWorld();
  const last = readFileSync(w.file('ledger.last.md'), 'utf8');
  assert.ok(parseLedger(last).ledger.decisions);
  writeFileSync(w.file('ledger.last.md'), withoutReceipt(last));
  writeFileSync(w.file('ledger.next.md'), last); // a pending copy that still has one
  w.set((v) => { v.sources[ISSUE].body = withoutReceipt(v.sources[ISSUE].body); v.factsDown = true; v.writes = []; });
  const take = w.cli('takeover', '--coordinator', 'claude');
  assert.equal(take.code, 0, take.text);
  t.after(() => { try { process.kill(take.out.loop.pid); } catch { /* already stopped */ } });
  assert.deepEqual([w.get().writes.length, receiptOf(w.body())], [1, { active: digest(take.out.selection) }]);
  await stopLoopOf(w, w.dir, take);
});

test('#202 F040: a rebuild validates and installs the one source revision it staged; a publication before its locked step refuses, and the retry keeps it', async (t) => {
  const w = identityWorld();
  const staged = w.body();
  // The previous host publishes a raised cap and an added task.
  assert.equal(w.cli('config', 'cap=7').code, 0);
  assert.equal(w.cli('add', '--tasks', w.tasks([{ issue: 43, title: 'Report', deps: [] }])).code, 0);
  assert.equal(w.cli('tick').code, 0);
  const published = w.body();
  const kept = (text) => [/^Batch: .* · cap 7 workers · /m.test(region(text)), /^\| 3 \| #43 Report \|/m.test(region(text))];
  assert.deepEqual([kept(staged), kept(published)], [[false, false], [true, true]]);
  rmSync(join(w.root, 'state'), { recursive: true }); // the rebuild runs on another host
  w.set((v) => { v.sources[ISSUE].body = staged; v.writes = []; v.editOnRead = { after: 2, body: published }; }); // the rebuild's read, then the locked re-read
  const r = w.cli('takeover', 'src=40', '--force', '--coordinator', 'claude');
  assert.deepEqual([r.code, r.out?.error], [1, 'decision-deferred'], r.text);
  assert.deepEqual([w.body(), w.get().writes, w.get().editOnRead.after], [published, [], 0]);
  assert.deepEqual(existsSync(w.dir) ? readdirSync(w.dir) : [], []); // no settings.json, sessions.json, ledger.last.md or lease
  w.set((v) => { delete v.editOnRead; });
  const retry = w.cli('takeover', 'src=40', '--force', '--coordinator', 'claude');
  assert.equal(retry.code, 0, retry.text);
  t.after(() => { try { process.kill(retry.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, retry);
  const writes = w.get().writes;
  assert.ok(writes.length >= 2, `the receipt write and the reconciliation write: ${writes.length}`);
  assert.deepEqual(writes.map(kept), writes.map(() => [true, true]));
  assert.equal(json(w.file('settings.json')).cap, 7);
});

test('#202 F041: an owner edit between the takeover\'s PATCH and the read after it refuses decision-deferred, with no local write after that read', async (t) => {
  const w = identityWorld();
  const files = ['coordinator.json', 'coordinator-display.json', 'ledger.last.md', 'ledger.next.md', 'settings.json', 'sessions.json'];
  const snapshot = () => files.map((name) => existsSync(w.file(name)) && readFileSync(w.file(name), 'utf8'));
  const body = w.body();
  const edits = [
    ['the Active coordinator line', { pattern: '^Active coordinator: .*$', replacement: 'Active coordinator: Claude · session other-lead · Claude account A1' }],
    ['the routing marker', { pattern: '^<!-- dev-batch:routing .*$', replacement: '<!-- dev-batch:routing locator=other-lead preferred-account=- -->' }],
    ['a deleted row', { pattern: '^\\| 2 \\|.*\\n', replacement: '' }],
    ['text added outside the region', { append: '\n\nAn owner note.\n' }],
    ['the region terminator', { pattern: '^<!-- /dev-batch:ledger -->$', replacement: '' }],
  ];
  const refused = (label, ...args) => {
    const before = snapshot();
    const r = w.cli('takeover', ...args, '--coordinator', 'claude');
    assert.deepEqual([r.code, r.out?.error], [1, 'decision-deferred'], `${label}: ${r.text}`);
    assert.equal(w.get().writes.length, 1, label);
    assert.notEqual(w.body(), w.get().writes[0], label);
    assert.deepEqual(snapshot(), before, label);
  };
  for (const [label, edit] of edits) {
    w.set((v) => { v.sources[ISSUE].body = body; v.writes = []; v.afterPatch = edit; });
    refused(label);
  }
  // A takeover that joins the running loop: the same refusal, and its route, display and ledger copies stay.
  w.set((v) => { v.sources[ISSUE].body = body; v.factsDown = true; });
  const first = w.cli('takeover', '--coordinator', 'claude');
  assert.equal(first.code, 0, first.text);
  t.after(() => { try { process.kill(first.out.loop.pid); } catch { /* already stopped */ } });
  const held = () => existsSync(w.file('lease.json')) && json(w.file('lease.json')).pid === first.out.loop.pid && existsSync(w.file('loop-generation.json'));
  for (let i = 0; i < 100 && !held(); i++) await sleep(100);
  w.listed(w.accts[0].dir, SID, 'er-i40d');
  w.set((v) => { v.writes = []; v.afterPatch = edits[0][1]; });
  refused('a join, the Active coordinator line', '--batch', w.dir);
  // Unedited, the same join succeeds.
  w.set((v) => { v.writes = []; });
  const joined = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude');
  assert.equal(joined.code, 0, joined.text);
  assert.deepEqual([joined.out.loop, w.get().writes.length, json(w.file('coordinator.json')).coordinator], [{ started: false, pid: first.out.loop.pid }, 1, 'er-i40d']);
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F041: an owner decision\'s receipt write still checks only its receipt, so an edit outside the region after its PATCH does not refuse it', () => {
  const w = decisionBatch();
  const check = w.decision('check');
  assert.equal(check.status, 'prompt', JSON.stringify(check));
  w.set((v) => { v.writes = []; v.afterPatch = { append: '\n\nAn owner note.\n' }; });
  assert.equal(w.decision('shown', '--fingerprint', check.fingerprint).status, 'shown');
  assert.equal(w.get().writes.length, 1);
  assert.equal(w.body(), `${w.get().writes[0]}\n\nAn owner note.\n`);
});

test('#202 F042: a takeover whose new lease cannot be written keeps the lease, the selection and the wake registration it found', { skip: process.platform !== 'linux' }, async () => {
  const w = world();
  const init = w.init('40', '--coordinator', 'codex', '--session-label', 'first-lead');
  assert.equal(init.code, 0, init.text);
  await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
  // Only the takeover process: the new lease's temporary file fails as a full disk quota would.
  const preload = join(w.root, 'lease-quota.mjs');
  writeFileSync(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (process.argv[1]?.endsWith('batch.mjs') && process.argv.includes('takeover')) {
  const write = fs.writeFileSync;
  fs.writeFileSync = (path, ...rest) => {
    if (/lease\\.json\\.[0-9a-f-]{36}\\.tmp$/.test(String(path))) throw Object.assign(new Error('EDQUOT: disk quota exceeded, write'), { code: 'EDQUOT' });
    return write(path, ...rest);
  };
  syncBuiltinESMExports();
}
`);
  w.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
  const files = ['wake-binding.json', 'coordinator-display.json', 'coordinator.json', 'ledger.last.md'];
  const before = files.map((name) => readFileSync(w.file(name), 'utf8'));
  const body = w.body();
  const foreign = JSON.stringify({ pid: 4242, host: 'other-host.example', alias: null, coordinator: 'er-i40c', holder: null, nonce: 'other-nonce', startedAt: '2026-12-01T00:00:00.000Z' });
  const stale = JSON.stringify({ pid: 4194305, host: hostname(), alias: null, coordinator: 'er-i40c', holder: 'cli', nonce: 'stale-nonce', startedAt: '2026-12-01T00:00:00.000Z' }); // above any pid_max
  for (const [label, lease] of [['another host', foreign], ['a stale lease of this host', stale]]) {
    writeFileSync(w.file('lease.json'), lease);
    w.set((v) => { v.writes = []; });
    const r = w.cli('takeover', '--force', '--coordinator', 'claude');
    assert.notEqual(r.code, 0, `${label}: ${r.text}`);
    assert.match(r.text, /EDQUOT/, label);
    assert.deepEqual([w.body(), w.get().writes], [body, []], label);
    assert.equal(readFileSync(w.file('lease.json'), 'utf8'), lease, label);
    assert.deepEqual(files.map((name) => readFileSync(w.file(name), 'utf8')), before, label);
  }
  delete w.env.NODE_OPTIONS;
});

test('#202 F043: init run from a subdirectory of the checkout makes every listing and login check in the checkout root; a relative CLAUDE_CONFIG_DIR resolves where it ran', () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.env.DEV_BATCH_ACCOUNTS = JSON.stringify([w.accts[1]]);
  w.env.DEV_SKILLS_CONFIG = join(w.root, 'dev-skills.json');
  writeFileSync(w.env.DEV_SKILLS_CONFIG, JSON.stringify({ accounts: w.accts }));
  w.set((v) => { v.agents[w.accts[0].dir] = [{ id: SID.slice(0, 8), sessionId: SID, name: 'er-i40b', state: 'working', cwd: w.checkout }]; });
  const sub = join(w.checkout, 'docs');
  mkdirSync(sub);
  w.env.CLAUDE_CODE_SESSION_ID = SID;
  w.env.CLAUDE_CONFIG_DIR = relative(sub, w.accts[0].dir); // from the checkout root it names no account directory
  const tasks = w.tasks([{ issue: 41, title: 'Export', deps: [] }, { issue: 42, title: 'Import', deps: [41] }]);
  const r = spawnSync(process.execPath, [BATCH, 'init', '--src', '40', '--tasks', tasks, '--settings', '{"cap":"2"}', '--authorization', AUTH, '--coordinator', 'claude'], { cwd: sub, env: w.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).warnings, []);
  const calls = w.calls('claude').filter((c) => ['agents', 'auth'].includes(c.argv[0]));
  assert.deepEqual([calls.some((c) => c.argv[0] === 'agents'), calls.some((c) => c.argv[0] === 'auth')], [true, true]);
  assert.deepEqual([...new Set(calls.map((c) => c.cwd))], [w.checkout]);
  assert.equal(json(w.file('settings.json')).cwd, w.checkout);
  assert.deepEqual(json(w.file('coordinator-display.json')).identity, { agent: 'claude', accountDir: w.accts[0].dir, account: 'A1', label: 'er-i40b' });
  assert.equal(identityRecords(w).line, 'Active coordinator: Claude · session er-i40b · Claude account A1 · model unknown · effort unknown');
});

test('#202 F030 (round 8): the route that vouches for a key-shaped own name is coordinator.json, also while ledger.last.md still names the previous coordinator', async () => {
  const w = world({ accounts: ['A1', 'A2'] });
  w.env.DEV_BATCH_ABBR = 'sk';
  w.own('sk-i40c');
  const init = w.cli('init', '--src', '40', '--tasks', w.tasks([T41]), '--settings', '{}', '--coordinator', 'claude', '--session-label', 'sk-i40c', '--claude-account', 'A1');
  assert.equal(init.code, 0, init.text);
  const [body, last] = [w.body(), readFileSync(w.file('ledger.last.md'), 'utf8')];
  const hand = w.cli('handover', '--acct', 'A2');
  assert.deepEqual([hand.code, hand.out?.session], [0, 'sk-i40c2'], hand.text);
  // The post-launch tick wrote nothing (D13 (a)): the source and ledger.last.md still name the previous coordinator, coordinator.json the launched one.
  w.set((v) => { v.sources[ISSUE].body = body; });
  writeFileSync(w.file('ledger.last.md'), last);
  rmSync(w.file('ledger.next.md'), { force: true });
  assert.deepEqual([json(w.file('coordinator.json')).coordinator, parseLedger(last).ledger.header.coordinator], ['sk-i40c2', 'sk-i40c']);
  w.env.CLAUDE_CONFIG_DIR = w.accts[1].dir;
  w.own('sk-i40c2');
  const take = w.cli('takeover', '--coordinator', 'claude');
  assert.equal(take.code, 0, take.text);
  await stopLoopOf(w, w.dir, take);
  assert.deepEqual([json(w.file('coordinator.json')).coordinator, json(w.file('coordinator-display.json')).identity.locator], ['sk-i40c2', 'sk-i40c2']);
  assert.match(region(w.body()), /^Active coordinator: Claude · session sk-i40c2 · Claude account A2 · model unknown · effort unknown$/m);
});

test('#202 F045: a takeover of a discussion body refuses decision-deferred when its publish\'s node-ID lookup reads an owner edit, and keeps the edit, on an existing batch, a forced rebuild and a join', async (t) => {
  const w = identityWorld({ discussion: true });
  // The reads: the validation read (a rebuild's own read), the locked re-read, the publish's re-read, then its node-ID lookup.
  const refused = (label, ...args) => {
    const body = w.body();
    w.set((v) => { v.writes = []; v.editOnRead = { after: 4, text: '\nAn owner note.\n', tag: label }; });
    const r = w.cli('takeover', ...args, '--coordinator', 'claude');
    assert.deepEqual([r.code, r.out?.error, w.get().editOnRead.after], [1, 'decision-deferred', 0], `${label}: ${r.text}`);
    assert.deepEqual([w.body(), w.get().writes], [`${body}\nAn owner note.\n`, []], label);
  };
  const tagged = (label, ...args) => { w.env.STUB_TAG = label; try { refused(label, ...args); } finally { delete w.env.STUB_TAG; } };
  tagged('an existing-batch takeover');
  // No read lies between the compared lookup and the write: an edit at the next read, the one after the write, is refused and kept too.
  w.set((v) => { v.writes = []; v.editOnRead = { after: 5, text: '\nAn owner note.\n', tag: 'next read' }; });
  w.env.STUB_TAG = 'next read';
  const late = w.cli('takeover', '--coordinator', 'claude');
  delete w.env.STUB_TAG;
  t.after(() => { try { process.kill(late.out.loop.pid); } catch { /* refused, or already stopped */ } });
  assert.deepEqual([late.code, late.out?.error, w.get().editOnRead.after, w.get().writes.length], [1, 'decision-deferred', 0, 1], late.text);
  assert.equal(w.body(), `${w.get().writes[0]}\nAn owner note.\n`);
  rmSync(join(w.root, 'state'), { recursive: true }); // another host
  tagged('a forced rebuild', 'src=9', '--force');
  // The unedited control publishes once (factsDown keeps the reconciliation from writing).
  w.set((v) => { delete v.editOnRead; v.factsDown = true; v.writes = []; });
  const first = w.cli('takeover', '--coordinator', 'claude');
  assert.equal(first.code, 0, first.text);
  t.after(() => { try { process.kill(first.out.loop.pid); } catch { /* already stopped */ } });
  assert.equal(w.get().writes.length, 1);
  assert.match(region(w.body()), /^Active coordinator: Claude · session er-i40b · Claude account A1 · model unknown · effort unknown$/m);
  const held = () => existsSync(w.file('lease.json')) && json(w.file('lease.json')).pid === first.out.loop.pid && existsSync(w.file('loop-generation.json'));
  for (let i = 0; i < 100 && !held(); i++) await sleep(100);
  tagged('a join', '--batch', w.dir); // the running loop's own reads are not counted
  w.set((v) => { delete v.editOnRead; v.writes = []; });
  const joined = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude');
  assert.equal(joined.code, 0, joined.text);
  assert.deepEqual([joined.out.loop, w.get().writes.length], [{ started: false, pid: first.out.loop.pid }, 1]);
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F045: the loop does not write a discussion body whose node-ID lookup reads an owner edit, keeps its write pending, and writes it on top of the edit next tick', () => {
  const w = identityWorld({ discussion: true });
  assert.equal(w.cli('config', 'cap=7').code, 0);
  const body = w.body();
  w.set((v) => { v.writes = []; v.editOnRead = { after: 3, text: '\nAn owner note.\n' }; }); // the tick's read, its re-read before the write, then the node-ID lookup
  const tick = w.cli('tick');
  assert.equal(tick.code, 0, tick.text);
  assert.deepEqual([w.body(), w.get().writes, w.get().editOnRead.after], [`${body}\nAn owner note.\n`, [], 0]);
  assert.ok(existsSync(w.file('ledger.next.md')));
  w.set((v) => { delete v.editOnRead; });
  assert.equal(w.cli('tick').code, 0);
  assert.equal(w.get().writes.length, 1);
  assert.match(w.body(), /^Batch: .* · cap 7 workers · /m);
  assert.ok(w.body().endsWith('\nAn owner note.\n'));
  assert.equal(existsSync(w.file('ledger.next.md')), false);
});

test('#202 F030 (round 9): a takeover refuses before its locked step when ledger.last.md exists but cannot be read, on the loop-starting and the joining path; a missing one is still legacy', { skip: process.platform !== 'linux' }, async (t) => {
  const w = decisionBatch();
  w.show();
  w.tick();
  const last = w.file('ledger.last.md');
  assert.equal(Object.keys(JSON.parse(/^<!-- dev-batch:decisions (.*) -->$/m.exec(readFileSync(last, 'utf8'))[1])).length > 1, true); // the shown question's receipt too
  await registerCoordinator(w, '00000000-0000-4000-8000-000000000001');
  const intact = w.body(), deleted = withoutReceipt(intact);
  const files = ['wake-binding.json', 'coordinator-display.json', 'coordinator.json', 'lease.json', 'settings.json', 'ledger.next.md'];
  const snapshot = () => files.map((name) => existsSync(w.file(name)) && readFileSync(w.file(name), 'utf8'));
  const unreadable = [
    ...(process.getuid?.() === 0 ? [] : [['mode 000', () => fs.chmodSync(last, 0), () => fs.chmodSync(last, 0o644)]]), // root reads it anyway
    ['a directory in its place', () => { fs.renameSync(last, `${last}.kept`); mkdirSync(last); }, () => { rmSync(last, { recursive: true }); fs.renameSync(`${last}.kept`, last); }],
  ];
  const refused = (label, ...args) => {
    for (const [how, make, restore] of unreadable) {
      for (const body of [deleted, intact]) {
        w.set((v) => { v.sources[ISSUE].body = body; v.writes = []; });
        const before = [snapshot(), readFileSync(last, 'utf8')];
        make();
        const r = w.cli('takeover', ...args, '--coordinator', 'claude');
        restore();
        assert.deepEqual([r.code, r.out?.error], [1, 'ledger-region'], `${label}, ${how}: ${r.text}`);
        assert.match(r.out.detail, /^ledger\.last\.md could not be read \(E[A-Z]+\): nothing changed/);
        assert.deepEqual([w.body(), w.get().writes], [body, []], `${label}, ${how}`);
        assert.deepEqual([snapshot(), readFileSync(last, 'utf8')], before, `${label}, ${how}`);
      }
    }
  };
  refused('a loop-starting takeover');
  assert.equal(w.cli('pause').code, 0);
  w.set((v) => { v.factsDown = true; });
  const start = w.cli('start');
  assert.equal(start.code, 0, start.text);
  t.after(() => { try { process.kill(start.out.pid); } catch { /* already stopped */ } });
  const held = () => existsSync(w.file('lease.json')) && json(w.file('lease.json')).pid === start.out.pid && existsSync(w.file('loop-generation.json'));
  for (let i = 0; i < 100 && !held(); i++) await sleep(100);
  refused('a join', '--batch', w.dir);
  // A missing ledger.last.md is a legacy batch: the join publishes a new receipt and retires the old wake.
  rmSync(last);
  w.set((v) => { v.sources[ISSUE].body = deleted; v.writes = []; });
  const joined = w.cli('takeover', '--batch', w.dir, '--coordinator', 'claude');
  assert.equal(joined.code, 0, joined.text);
  assert.deepEqual([joined.out.loop, w.get().writes.length, existsSync(w.file('wake-binding.json'))], [{ started: false, pid: start.out.pid }, 1, false]);
  assert.deepEqual(Object.keys(receiptOf(w.body())), ['active']);
  assert.equal(w.cli('stop').out.exited, true);
});

test('#202 F030 (round 9): a rebuild checks the receipt of the region it staged, never a ledger.last.md that an interrupted install left', async (t) => {
  const w = identityWorld();
  const last = readFileSync(w.file('ledger.last.md'), 'utf8');
  assert.ok(parseLedger(last).ledger.decisions);
  rmSync(join(w.root, 'state'), { recursive: true }); // another host
  mkdirSync(w.dir, { recursive: true });
  writeFileSync(w.file('ledger.last.md'), last); // written before settings.json, which makes the directory a batch
  w.set((v) => { v.sources[ISSUE].body = withoutReceipt(v.sources[ISSUE].body); v.factsDown = true; v.writes = []; });
  const r = w.cli('takeover', 'src=40', '--force', '--coordinator', 'claude');
  assert.equal(r.code, 0, r.text);
  t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already stopped */ } });
  assert.deepEqual([w.get().writes.length, Object.keys(receiptOf(w.body()))], [1, ['active']]);
  await stopLoopOf(w, w.dir, r);
});

test('#202 F035 (round 9): the takeover\'s reconciliation write and later loop writes keep an Active header\'s Refine line absent or present; only --refine-owner adds one', async (t) => {
  const w = identityWorld();
  const refines = (text) => region(text).split('\n').filter((l) => l.startsWith('- Refine:'));
  const writes = () => w.get().writes.map(refines);
  const take = async (label, ...args) => {
    w.set((v) => { v.writes = []; });
    const r = w.cli('takeover', '--coordinator', 'claude', ...args);
    assert.equal(r.code, 0, `${label}: ${r.text}`);
    t.after(() => { try { process.kill(r.out.loop.pid); } catch { /* already stopped */ } });
    await stopLoopOf(w, w.dir, r);
    assert.deepEqual([r.out.tick.wrote, w.get().writes.length], [true, 2], label); // the receipt write, then the reconciliation write
    return writes();
  };
  const cap = (n) => assert.equal(w.cli('config', `cap=${n}`).code, 0); // a change for the reconciliation to write
  const native = /^- Refine: native Claude · /;
  // A header that has a Refine line keeps it.
  cap(3);
  const kept = await take('takeover over a Refine line');
  assert.match(kept[0][0], native);
  assert.deepEqual(kept.map((l) => l.length), [1, 1]);
  assert.equal(kept[1][0], kept[0][0]);
  // An Active-only header stays Active-only on both writes and on the loop's later writes.
  w.set((v) => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/^- Refine: .*\n/m, ''); });
  cap(4);
  assert.deepEqual(await take('takeover of an Active-only header'), [[], []]);
  cap(5);
  w.set((v) => { v.writes = []; });
  assert.equal(w.cli('tick').code, 0);
  assert.deepEqual(writes(), [[]]);
  rmSync(join(w.root, 'state'), { recursive: true }); // a rebuild on another host, which knows no refinement owner
  assert.deepEqual(await take('forced rebuild of an Active-only header', 'src=40', '--force', 'cap=6'), [[], []]);
  // --refine-owner adds one, and the loop keeps updating it.
  cap(7);
  assert.deepEqual(await take('takeover with --refine-owner coordinator', '--refine-owner', 'coordinator'), [['- Refine: coordinator (Claude)'], ['- Refine: coordinator (Claude)']]);
  cap(8);
  assert.deepEqual(await take('a later takeover, which shows the owner as unknown'), [['- Refine: owner unknown'], ['- Refine: owner unknown']]);
});

test('#202 F046: an owner decision counts receipts as written, so one quoted indented in the folded Earlier log does not refuse it; a takeover still refuses that line', async (t) => {
  const w = decisionBatch();
  const receipt = /^<!-- dev-batch:decisions .* -->$/m.exec(w.body())[0];
  const quoted = `    ${receipt}`;
  w.set((v) => {
    v.sources[ISSUE].body = v.sources[ISSUE].body.replace(/^<!-- \/dev-batch:ledger -->$/m,
      () => `\n<details><summary>Earlier log</summary>\n\n| Time (UTC) | Event |\n|---|---|\n| 11-01 09:00 | A receipt, quoted below |\n\n${quoted}\n\n</details>\n<!-- /dev-batch:ledger -->`);
  });
  assert.equal(parseLedger(region(w.body())).ledger.decisions, receipt);
  const check = w.decision('check');
  assert.equal(check.status, 'prompt', JSON.stringify(check));
  assert.equal(w.decision('shown', '--fingerprint', check.fingerprint).status, 'shown');
  assert.ok(w.body().includes(`\n${quoted}\n`));
  w.set((v) => { v.writes = []; });
  const r = w.cli('takeover', '--coordinator', 'claude');
  assert.deepEqual([r.code, r.out?.error, w.get().writes], [1, 'ledger-region', []], r.text);
  assert.match(r.out.detail, /a header line is missing, duplicated or misplaced/);
  // Without the quoted line the same takeover publishes.
  w.set((v) => { v.sources[ISSUE].body = v.sources[ISSUE].body.replace(`\n${quoted}\n`, ''); });
  const ok = w.cli('takeover', '--coordinator', 'claude');
  assert.equal(ok.code, 0, ok.text);
  t.after(() => { try { process.kill(ok.out.loop.pid); } catch { /* already stopped */ } });
  await stopLoopOf(w, w.dir, ok);
});

test('#202 F047: B coordinators shows a Claude init\'s unknown session as unknown, with no conflict; a record without session identity still shows the route', () => {
  const w = world();
  assert.equal(w.env.CLAUDE_CODE_SESSION_ID, undefined);
  const init = w.init('40', '--coordinator', 'claude');
  assert.equal(init.code, 0, init.text);
  const display = json(w.file('coordinator-display.json'));
  assert.deepEqual([display.identity.label, 'locator' in display.identity, json(w.file('coordinator.json')).coordinator], [null, false, 'er-i40c']);
  assert.match(region(w.body()), /^Active coordinator: Claude · session unknown · Claude account A1 · model unknown · effort unknown$/m);
  const listed = () => w.cli('coordinators').out.batches[0];
  assert.deepEqual([listed().session, listed().conflicts], [null, []]);
  // A takeover's unknown session (`locator: null`) stays unknown too, whatever the route names.
  const accountDir = display.identity.accountDir;
  saveJson(w.file('coordinator-display.json'), { ...display, identity: { agent: 'claude', locator: null, accountDir } });
  assert.equal(listed().session, null);
  // A record from before the session fields: the route.
  saveJson(w.file('coordinator-display.json'), { ...display, identity: { agent: 'claude', accountDir } });
  assert.equal(listed().session, 'er-i40c');
});

for (const [repo, abbr, expected] of [[REPO, undefined, 'er'], [REPO, 'xy', 'xy'], [LIB, 'er', 'el']]) {
  test(`#291 AC-2.6 B launch passes the row abbreviation ${expected} to review`, () => {
    const w = multi();
    const task = repo === LIB ? LIB + '#7' : '41';
    w.set(v => { v.node = refinedNode(repo, repo === LIB ? 7 : 41); });
    const init = w.initWith(repo === LIB ? [T41, { ...EL7, deps: [] }] : [T41]);
    assert.equal(init.code, 0, init.text);
    w.cli('pause');
    const path = w.file('settings.json');
    saveJson(path, { ...json(path), abbr });
    reviewSnapshot(w.accts[0].dir, 10, 10);
    const result = w.cli('launch', '--task', task, '--stage', 'review');
    assert.equal(result.code, 0, result.text);
    assert.equal(w.calls('claude', '--bg')[0].env.DEV_REVIEW_PR_ABBR, expected);
  });
}
