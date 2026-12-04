import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { GithubUnavailable, parse, resolve } from '../scripts/target.mjs';

const repo = 'example-org/example-repo';
const base = `https://github.com/${repo}`;
const json = (value, code = 0) => ({ code, stdout: JSON.stringify(value), stderr: '' });

test('the shipped parser identifies parent and comment offline and refuses malformed targets', (t) => {
  const reads = t.mock.method(childProcess, 'spawnSync', () => assert.fail('parse called gh'));
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
  for (const [text, kind, anchor] of [
    ['7', null], ['#7', null], [`${base}/issues/7`, 'issue'], [`${base}/pull/7`, 'pull'], [`${base}/discussions/7`, 'discussion'],
    [`${base}/issues/7#issuecomment-17`, 'issue', 'issue-comment'], [`${base}/pull/7#issuecomment-17`, 'pull', 'issue-comment'],
    [`${base}/pull/7#discussion_r17`, 'pull', 'review-comment'], [`${base}/discussions/7#discussioncomment-17`, 'discussion', 'discussion-comment'],
  ]) {
    const fragment = anchor && text.slice(text.indexOf('#'));
    assert.deepEqual(parse(text, repo), { repo, kind, number: 7, comment: anchor ? { kind: anchor, id: 17 } : null, ...(fragment && { fragment }) }, text);
  }
  for (const [text, reason] of [['#0', 'bad-number'], ['7x', 'bad-target'], [`${base}/issues/x`, 'bad-target'],
    [`https://example.com/${repo}/issues/7`, 'bad-target'], ['https://github.com/example-org/example-lib/issues/7', 'foreign-repo']]) {
    assert.equal(parse(text, repo).reason, reason, text);
  }
  assert.equal(reads.mock.callCount(), 0);
});

// The runner serves only queries for this repository and parent, and records every gh call.
function queries(...responses) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    assert.deepEqual(args.slice(0, 2), ['api', 'graphql']);
    assert.match(args.find((arg) => arg.startsWith('query=')), /^query=query\(/);
    for (const field of ['owner=example-org', 'name=example-repo', 'number=7']) assert.ok(args.includes(field), field);
    assert.ok(responses.length, 'unexpected GitHub read');
    return responses.shift();
  };
  return { calls, gh };
}

test('a bare number resolves to the issue or PR node despite the other lookup returning NOT_FOUND', () => {
  for (const [typename, kind, nodeId] of [['Issue', 'issue', 'I_7'], ['PullRequest', 'pull', 'PR_7']]) {
    const repository = { issueOrPullRequest: { __typename: typename, id: nodeId }, discussion: null };
    const reader = queries(json({ data: { repository }, errors: [{ type: 'NOT_FOUND' }] }, 1));
    const target = parse('#7', repo);
    assert.deepEqual(resolve(target, reader.gh), { ...target, kind, nodeId });
    assert.equal(reader.calls.length, 1);
    assert.match(reader.calls[0].find((arg) => arg.startsWith('query=')), /issueOrPullRequest\(number: \$number\).*\{ id \}/);
  }
});

test('a discussion and its comment resolve in the named parent, including a later comment page', () => {
  const discussion = parse(`${base}/discussions/7`, repo);
  const reader = queries(json({ data: { repository: { discussion: { id: 'D_7' } } } }));
  assert.deepEqual(resolve(discussion, reader.gh), { ...discussion, nodeId: 'D_7' });
  const page = (nodes, endCursor) => json({ data: { repository: { discussion: { comments: {
    nodes, pageInfo: { hasNextPage: Boolean(endCursor), endCursor },
  } } } } });
  const pages = queries(page([{ id: 'DC_1', databaseId: 1 }], 'page-two'), page([{ id: 'DC_17', databaseId: 17 }], null));
  const comment = parse(`${base}/discussions/7#discussioncomment-17`, repo);
  assert.deepEqual(resolve(comment, pages.gh), { ...comment, nodeId: 'DC_17' });
  assert.deepEqual(pages.calls.map((args) => args.find((x) => x.startsWith('after='))), [undefined, 'after=page-two']);
  assert.match(pages.calls[0].find((arg) => arg.startsWith('query=')), /discussion\(number: \$number\).*comments\(first: 100, after: \$after\)/s);
});

test('conversation and review comment node IDs must belong to the named parent', () => {
  for (const [path, typename, collection, field] of [
    ['issues/7#issuecomment-17', 'Issue', 'issues', 'issue_url'],
    ['pull/7#issuecomment-17', 'PullRequest', 'issues', 'issue_url'],
    ['pull/7#discussion_r17', 'PullRequest', 'pulls', 'pull_request_url'],
  ]) {
    const target = parse(`${base}/${path}`, repo);
    for (const parent of [7, 8]) {
      const reader = queries(json({ data: { repository: { issueOrPullRequest: { __typename: typename, id: 'PARENT' } } } }));
      const answer = resolve(target, (args) => {
        if (args[1] === 'graphql') return reader.gh(args);
        assert.deepEqual(args, ['api', `repos/${repo}/${collection}/comments/17`]);
        return json({ node_id: 'COMMENT', [field]: `https://api.github.com/repos/${repo}/${collection}/${parent}` });
      });
      assert.deepEqual(answer, parent === 7 ? { ...target, nodeId: 'COMMENT' } : { reason: 'not-found' });
    }
  }
});

test('a missing target is distinct from an unavailable read', () => {
  const target = parse('7', repo);
  const missing = queries(json({ data: { repository: { issueOrPullRequest: null, discussion: null } }, errors: [{ type: 'NOT_FOUND' }] }, 1));
  assert.deepEqual(resolve(target, missing.gh), { reason: 'not-found' });
  for (const response of [{ code: 1, stdout: '', stderr: 'HTTP 502' },
    json({ data: { repository: null }, errors: [{ type: 'RATE_LIMITED' }] }, 1)]) {
    assert.throws(() => resolve(target, queries(response).gh), GithubUnavailable);
  }
});
