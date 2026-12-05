import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildIndex } from './planning-index.mjs';
import { run } from './issues-only.mjs';

const repo = 'example-org/example-repo';
const repoView = { id: 'R_example', nameWithOwner: repo, url: 'https://github.com/' + repo };
const issueUrl = n => repoView.url + '/issues/' + n;

// Wire-shaped responses, including a second page. Faults can lose the response after
// GitHub has changed state or interrupt the next write before it happens.
function github() {
  const rows = [], writes = [];
  const api = { rows, writes, repoView, limit: Infinity, loseAt: 0, failRead: false };
  function labelPage(row, after = 0) {
    const ids = row.labelIds ?? [];
    const end = Number(after) + 100;
    return { nodes: ids.slice(Number(after), end).map(name => ({ name })),
      pageInfo: { hasNextPage: ids.length > end, endCursor: String(end) } };
  }
  api.gh = (args, input) => {
    if (args[0] === 'repo') {
      assert.deepEqual(args, ['repo', 'view', '--json', 'id,nameWithOwner,url']);
      return api.repoView;
    }
    assert.deepEqual(args, ['api', '--hostname', 'github.com', 'graphql', '--input', '-']);
    const { query, variables: v } = JSON.parse(input);
    if (query.includes('label(name:')) {
      const label = ['feat', 'story', 'tasks:export'].includes(v.name) ? { id: v.name, name: v.name } : null;
      return { data: { node: { id: v.repo, label } } };
    }
    function issueNode(row) {
      assert.match(query, /\btitle\b/);
      assert.match(query, /labels\(first: 100\)\s*\{\s*nodes\s*\{\s*name\s*\}/);
      const { id, number, url, title, body, parent } = row;
      return structuredClone({ id, number, url, title, body, parent, labels: labelPage(row) });
    }
    if (query.includes('issues(first:')) {
      assert.match(query, /parent\s*\{\s*id\s+url\s*\}/);
      if (api.failRead) throw new Error('listing unavailable');
      assert.equal(v.repo, repoView.id);
      const start = Number(v.after ?? 0);
      const nodes = rows.slice(start, start + 2).map(issueNode);
      const end = start + nodes.length;
      return { data: { node: { id: v.repo, issues: { nodes, totalCount: rows.length,
        pageInfo: { hasNextPage: end < rows.length, endCursor: String(end) } } } } };
    }
    if (query.includes('... on Issue {')) {
      const row = rows.find(r => r.id === v.id);
      return { data: { node: { id: row.id, labels: labelPage(row, v.after) } } };
    }
    if (writes.length >= api.limit) throw new Error('interrupted before mutation');
    let result;
    if (query.includes('createIssue(input:')) {
      assert.equal(v.input.repositoryId, repoView.id);
      const number = rows.length + 1;
      const row = { id: 'I_' + number, number, url: issueUrl(number), parent: null, ...v.input };
      rows.push(row);
      writes.push('create ' + number);
      result = { createIssue: { issue: issueNode(row) } };
    } else {
      assert.ok(query.includes('addSubIssue(input:'));
      const { issueId, subIssueId, replaceParent } = v.input;
      const child = rows.find(r => r.id === subIssueId);
      const parent = rows.find(r => r.id === issueId);
      assert.ok(parent && child && !child.parent && !replaceParent);
      child.parent = { id: parent.id, url: parent.url };
      writes.push('attach ' + child.number);
      result = { addSubIssue: { subIssue: issueNode(child) } };
    }
    api.afterWrite?.(result);
    if (writes.length === api.loseAt) {
      api.failRead = api.loseRead;
      throw new Error('lost write response');
    }
    return { data: result };
  };
  return api;
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issues-only-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q');
  git('-c', 'user.name=Example', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture');
  fs.writeFileSync(path.join(cwd, 'caller.txt'), 'keep');
  const write = (name, data) => fs.writeFileSync(path.join(dir, name), typeof data === 'string' ? data : JSON.stringify(data));
  const config = path.join(dir, 'settings.json');
  write('settings.json', { 'dev-analyse-rp': { mode: 'free' } });
  const index = buildIndex(cwd, 'free');
  assert.deepEqual(index.rows, []);
  const packet = JSON.parse(fs.readFileSync(new URL('./fixtures/valid-direct.json', import.meta.url)));
  packet.baseline.commit = index.commit;
  packet.baseline.planning_index = { counts: index.counts, digest: index.digest };
  packet.homes = [];
  for (const [i, u] of packet.units.entries()) {
    const name = i < 2 ? 'Export' : 'Discovery';
    u.home = { relation: 'new', level: 'feat', key: null, evidence: 'Empty issues-only index.', search: ['Free-mode index'],
      new_feat: { name, label: 'tasks:' + name.toLowerCase(), scope: name + ' scope', approved_by: 'Owner',
        approved_at: '2026-01-01', answer: 'Propose this feature.' } };
  }
  write('proposal.json', packet);
  write('index.json', index);
  write('proposal.md', 'Reviewed task export proposal.');
  write('crosswalk.jsonl', packet.coverage.map(r => JSON.stringify(r)).join('\n'));
  const api = github();
  const call = (command, ...args) => run([command, dir, ...args], { cwd, env: { DEV_SKILLS_CONFIG: config }, gh: api.gh });
  return { api, call, packet, write, git };
}

test('preview and dry-run bind both reviewed artifacts and render every intended issue before permission', t => {
  const { api, call, packet, write } = fixture(t);
  const shown = call('preview');
  assert.deepEqual(call('dry-run'), shown);
  assert.equal(shown.repo, repo);
  assert.deepEqual(shown.issues.map(i => [i.key, i.parent]), [
    ['tasks:export', null], ['tasks:discovery', null], ['U-1', 'tasks:export'], ['U-2', 'tasks:export'], ['U-3', 'tasks:discovery'],
  ]);
  for (const u of packet.units) {
    const body = shown.issues.find(i => i.key === u.id).body;
    for (const text of [...u.scope, ...u.acceptance, packet.baseline.request_pack.origin]) assert.ok(body.includes(text), text);
  }
  assert.match(shown.issues.at(-1).body, /U-3 depends on U-1 \(contract/);
  assert.match(shown.issues.at(-1).body, /U-3 coordinates with U-2/);
  assert.throws(() => call('publish'), /approv/i);
  assert.throws(() => call('publish', '--approve', 'declined'), /approv/i);
  write('proposal.md', 'A changed outcome in the prose');
  assert.throws(() => call('publish', '--approve', shown.approval), /preview/i);
  write('proposal.md', 'Reviewed task export proposal.');
  packet.sources[0].title += ' (changed)';
  write('proposal.json', packet);
  assert.throws(() => call('publish', '--approve', shown.approval), /preview/i);
  assert.deepEqual(api.writes, []);
});

test('both preview and publication enforce review, home, repository and verdict gates', t => {
  const { api, call, packet, write } = fixture(t);
  const approved = call('preview').approval;
  for (const [edit, diagnostic] of [
    [p => { delete p.review; }, /VERDICT_UNSUPPORTED/],
    [p => { delete p.units[0].home.new_feat; }, /HOME_FEAT_UNAPPROVED/],
    [p => { p.units[0].home = { relation: 'extend', key: 'STY_101', level: 'story', evidence: 'Old story' };
      p.homes = [{ key: 'STY_101', level: 'story' }]; }, /HOME_KEY_UNKNOWN/],
    [p => { p.verdict.state = 'analysis_stopped'; }, /verdict/i],
    [p => { p.verdict.state = 'proposal_blocked'; p.review.findings[0].disposition = 'deferred';
      p.review.findings[0].owner = 'Owner'; }, /review|finding/i],
    [p => { p.verdict.state = 'proposal_blocked'; }, /decision/i],
    [p => { p.baseline.repo = 'example-org/another-repo'; }, /repository/i],
  ]) {
    const p = structuredClone(packet);
    edit(p);
    write('proposal.json', p);
    assert.throws(() => call('preview'), diagnostic);
    assert.throws(() => call('publish', '--approve', approved), diagnostic);
  }
  assert.deepEqual(api.writes, []);
});

test('previous creates and interrupted attachments are reconciled across serial invocations', t => {
  const { call, api, git } = fixture(t);
  const shown = call('preview');
  const publish = () => call('publish', '--approve', shown.approval);
  // A title-only match on page one has no claim on the preview.
  api.rows.push({ id: 'unrelated', number: 1, url: issueUrl(1), title: shown.issues[0].title, body: '', parent: null });
  api.limit = 1;
  assert.throws(publish, /issues\/2/);
  assert.equal(api.rows.length, 2);
  api.limit = 3;
  assert.throws(publish, /issues\/4/);
  assert.equal(api.rows[3].parent, null);
  api.limit = Infinity;
  const report = publish();
  assert.deepEqual(report.issues.map(i => i.url), [2, 3, 4, 5, 6].map(issueUrl));
  for (const [i, row] of api.rows.slice(1).entries()) {
    assert.equal(row.body, shown.issues[i].body);
    assert.deepEqual(row.labelIds, i < 2 ? (i === 0 ? ['feat', 'tasks:export'] : ['feat']) :
      (i < 4 ? ['story', 'tasks:export'] : ['story']));
    assert.equal(row.parent?.url ?? null, [null, null, issueUrl(2), issueUrl(2), issueUrl(3)][i]);
  }
  const writes = [...api.writes];
  assert.equal(writes.length, 8);
  const tracker = api.rows[1];
  tracker.body = tracker.body.replaceAll('\n', '\r\n');
  const manualLabels = Array.from({ length: 100 }, (_, i) => 'manual-' + i);
  tracker.labelIds.unshift(...manualLabels);
  assert.deepEqual(publish().issues, report.issues);
  assert.deepEqual(tracker.labelIds, [...manualLabels, 'feat', 'tasks:export']);
  assert.deepEqual(api.writes, writes);
  assert.equal(git('status', '--porcelain'), '?? caller.txt');
  assert.equal(git('rev-list', '--count', '--all'), '1');
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
});

test('retry stops before attaching a marker-bearing child whose approved scope changed', t => {
  const { call, api, packet } = fixture(t);
  const { approval } = call('preview');
  const publish = () => call('publish', '--approve', approval);
  api.limit = 3;
  assert.throws(publish, /interrupted before mutation/);
  const child = api.rows[2];
  const edited = child.body.replace(packet.units[0].scope[0], 'Maintainer scope change.');
  assert.notEqual(edited, child.body);
  child.body = edited;
  api.limit = Infinity;
  assert.throws(publish, e => e.message.includes(child.url) && /body/i.test(e.message));
  assert.equal(child.body, edited);
  assert.equal(child.parent, null);
  assert.deepEqual(api.writes, ['create 1', 'create 2', 'create 3']);
});

test('a lost create response is reconciled immediately, even before the next invocation', t => {
  const { api, call } = fixture(t);
  const approval = call('preview').approval;
  const publish = () => call('publish', '--approve', approval);
  api.loseAt = 1;
  assert.throws(publish, e => e.message.includes(issueUrl(1)) && e.message.includes('tasks:export'));
  assert.deepEqual(api.writes, ['create 1']);
  publish();
  assert.equal(api.rows.length, 5);
});

test('a committed attachment with a lost response is reused on retry', t => {
  const { api, call } = fixture(t);
  const { approval } = call('preview');
  const publish = () => call('publish', '--approve', approval);
  api.loseAt = 4;
  assert.throws(publish, e => e.message.includes('lost write response') && e.message.includes(issueUrl(3)));
  assert.equal(api.rows[2].parent.url, issueUrl(1));
  assert.deepEqual(api.writes, ['create 1', 'create 2', 'create 3', 'attach 3']);
  assert.equal(publish().issues[2].parent, issueUrl(1));
  assert.deepEqual(api.writes, ['create 1', 'create 2', 'create 3', 'attach 3', 'create 4', 'attach 4', 'create 5', 'attach 5']);
});

test('retry checks approved tracker and child fields before continuing a partial publication', t => {
  const { api, call } = fixture(t);
  const { approval } = call('preview');
  const publish = () => call('publish', '--approve', approval);
  api.limit = 3;
  assert.throws(publish, /interrupted before mutation/);
  api.limit = Infinity;
  for (const [index, field, value, reason] of [
    [1, 'body', api.rows[1].body + '\nAdditional scope', /body/i],
    [0, 'title', 'Revised tracker', /title/i],
    [2, 'title', 'Revised child', /title/i],
    [0, 'labelIds', ['feat', 'manual'], /tasks:export/],
    [2, 'labelIds', ['tasks:export', 'manual'], /story/],
    [1, 'parent', { id: 'external', url: issueUrl(99) }, /issues\/99/],
  ]) {
    const row = api.rows[index];
    const original = row[field];
    row[field] = value;
    assert.throws(publish, e => e.message.includes(row.url) && reason.test(e.message));
    assert.deepEqual(row[field], value);
    assert.deepEqual(api.writes, ['create 1', 'create 2', 'create 3']);
    row[field] = original;
  }
});

for (const [stage, writeCount, field, diagnostic] of [
  ['create response', 1, 'title', /title/i],
  ['attachment response', 4, 'body', /body/i],
  ['uncertain write readback', 4, 'body', /reconciliation:.*body/i],
  ['final readback', 8, 'title', /final readback:.*title/i],
]) {
  test(`${stage} stops on an edited issue and reports its link`, t => {
    const { api, call } = fixture(t);
    const { approval } = call('preview');
    const number = writeCount === 1 ? 1 : 3;
    if (stage === 'uncertain write readback') api.loseAt = writeCount;
    api.afterWrite = result => {
      if (api.writes.length !== writeCount) return;
      const row = api.rows[number - 1];
      row[field] += ' (edited)';
      if (stage.endsWith('response')) {
        const response = result.createIssue?.issue ?? result.addSubIssue.subIssue;
        response[field] = row[field];
      }
    };
    assert.throws(() => call('publish', '--approve', approval), e => diagnostic.test(e.message) && e.message.includes(issueUrl(number)));
    assert.equal(api.writes.length, writeCount);
  });
}

test('a reviewed decision-blocked packet exposes its open question on the tracker', t => {
  const { packet, call, write } = fixture(t);
  packet.verdict.state = 'proposal_blocked';
  packet.decisions.push({ id: 'D-1', question: 'Which CSV delimiter?', status: 'needed', owner: null });
  packet.units[0].open_decisions = ['D-1'];
  packet.units[0].blockers = ['D-1'];
  write('proposal.json', packet);
  assert.match(call('preview').issues[0].body, /Which CSV delimiter/);
  packet.units[0].blockers = [packet.decisions[0].question];
  write('proposal.json', packet);
  assert.match(call('preview').issues[0].body, /Which CSV delimiter/);
  packet.units[0].blockers.push('Owner decision outside the packet');
  write('proposal.json', packet);
  assert.throws(() => call('preview'), /decision/i);
});

test('uncertain create with incomplete read stops, then recovers without a second create', t => {
  const { api, call } = fixture(t);
  const approval = call('preview').approval;
  const publish = () => call('publish', '--approve', approval);
  api.loseAt = 3;
  api.loseRead = true;
  assert.throws(publish, e => /U-1/.test(e.message) && /listing unavailable/.test(e.message) && /issues\/1/.test(e.message));
  assert.equal(api.writes.length, 3);
  api.failRead = false;
  publish();
  assert.equal(api.rows.length, 5);
  assert.equal(api.writes.length, 8);
});

test('ambiguous identities and foreign membership stop before any further mutation', t => {
  const { api, call } = fixture(t);
  const approval = call('preview').approval;
  const publish = () => call('publish', '--approve', approval);
  api.limit = 3;
  assert.throws(publish, /interrupted before mutation/);
  api.limit = Infinity;
  const duplicate = { ...api.rows[2], id: 'other', number: 4, url: issueUrl(4) };
  api.rows.push(duplicate);
  assert.throws(publish, e => [issueUrl(3), issueUrl(4)].every(s => e.message.includes(s)));
  assert.equal(api.rows[2].parent, null);
  assert.deepEqual(api.writes, ['create 1', 'create 2', 'create 3']);
  api.rows.pop();
  api.rows[2].parent = { id: 'external', url: issueUrl(99) };
  assert.throws(publish, /issues\/99/);
  assert.deepEqual(api.writes, ['create 1', 'create 2', 'create 3']);
});
