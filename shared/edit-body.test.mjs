import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyEdits, discussionRunner, editBody, runGuardedEdit } from './edit-body.mjs';

const REPO = 'example-org/example-repo';
const NEXT_WAS = '\n| # | Step |\n| --- | --- |\n| 1 | a |\n\n';
const NEXT_BODY = `## Current work\n\n- x\n\n## Next steps\n${NEXT_WAS}## Open questions\n`;

function fakeGh(bodies) {
  const state = { reads: 0, writes: [], bodies: [...bodies] };
  return {
    state,
    get: () => { const value = state.bodies[Math.min(state.reads, state.bodies.length - 1)]; state.reads += 1; return value; },
    patch: (body) => { state.writes.push(body); state.bodies.splice(state.reads, 0, { body: `${body}\n`, updated_at: 'w' }); },
  };
}

test('AC-9a unchanged target: exact-once section replace, write, newline-tolerant readback', () => {
  const gh = fakeGh([{ body: NEXT_BODY, updated_at: 't1' }, { body: NEXT_BODY, updated_at: 't1' }]);
  const result = runGuardedEdit({ edits: [{ section: 'Next steps', find: '| 1 | a |', replace: '| 1 | b（{{now}}） |' }], gh, now: () => 'NOW' });
  assert.equal(result.status, 'written');
  assert.ok(gh.state.writes[0].includes('| 1 | b（NOW） |'));
});

test('AC-9a a wrong readback or dry-run never counts as written', () => {
  const edits = [{ section: 'Next steps', find: '| 1 | a |', replace: '| 1 | b {{now}} |' }];
  const lying = { reads: 0, get() { this.reads += 1; return this.reads < 3 ? { body: NEXT_BODY, updated_at: 't' } : { body: 'other', updated_at: 'w' }; }, patch() {} };
  assert.equal(runGuardedEdit({ edits, gh: lying }).reason, 'readback-mismatch');
  const never = { get: () => ({ body: NEXT_BODY, updated_at: 't' }), patch: () => assert.fail('must not write') };
  const planned = runGuardedEdit({ edits, gh: never, dryRun: true });
  assert.equal(planned.status, 'planned');
  assert.match(planned.body, /\| 1 \| b \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \|/);
});

test('AC-9b drift rebuilds on the fresh body and stops after two retries', () => {
  const edits = [{ section: 'Next steps', find: '| 1 | a |', replace: '| 1 | b |' }];
  const recovered = fakeGh([{ body: NEXT_BODY, updated_at: 't1' }, { body: NEXT_BODY, updated_at: 't2' }, { body: NEXT_BODY, updated_at: 't2' }, { body: NEXT_BODY, updated_at: 't2' }]);
  assert.equal(runGuardedEdit({ edits, gh: recovered }).attempts, 2);
  let tick = 0;
  const moving = { get: () => ({ body: NEXT_BODY, updated_at: `t${tick += 1}` }), patch: () => assert.fail('must not write') };
  assert.equal(runGuardedEdit({ edits, gh: moving }).reason, 'drift');
});

test('AC-9b a section replacement keeps human edits made since its draft: it stops instead of retrying over them', () => {
  const edits = [{ section: 'Next steps', content: '| 1 | done |', was: NEXT_WAS }];
  const added = NEXT_BODY.replace('| 1 | a |\n', '| 1 | a |\n| 2 | human |\n');
  // The follow-up lands during the freshness read; the retry must not write the stale draft over it.
  const raced = fakeGh([{ body: NEXT_BODY, updated_at: 't1' }, { body: added, updated_at: 't2' }, { body: added, updated_at: 't2' }]);
  assert.equal(runGuardedEdit({ edits, gh: raced }).reason, 'section-changed');
  assert.deepEqual(raced.state.writes, []);
  // The same holds when the change landed before the first read.
  assert.equal(runGuardedEdit({ edits, gh: fakeGh([{ body: added, updated_at: 't2' }]) }).reason, 'section-changed');
  assert.equal(applyEdits(NEXT_BODY, [{ section: 'Next steps', content: 'x' }], 'n').reason, 'base-missing');
  const written = runGuardedEdit({ edits, gh: fakeGh([{ body: NEXT_BODY, updated_at: 't1' }, { body: NEXT_BODY, updated_at: 't1' }]) });
  assert.equal(written.status, 'written');
  assert.ok(written.body.includes('| 1 | done |'));
});

// A fake `gh api graphql --input FILE` holding one discussion body or comment.
function fakeGraphql({ drift = false, lie = false } = {}) {
  const state = { body: NEXT_BODY, updatedAt: 't1', reads: 0, writes: [], calls: [] };
  const run = (args) => {
    assert.deepEqual(args.slice(0, 3), ['api', 'graphql', '--input']);
    const { query, variables } = JSON.parse(readFileSync(args[3], 'utf8'));
    if (query.startsWith('mutation')) {
      state.calls.push('patch');
      state.writes.push({ id: variables.id, update: /updateDiscussion\w*/.exec(query)[0] });
      state.body = lie ? 'other' : variables.body;
      state.updatedAt = 'w';
      return JSON.stringify({ data: { done: true } });
    }
    state.calls.push('get');
    if (variables.n) assert.deepEqual(variables, { owner: 'example-org', name: 'example-repo', n: 7 });
    else assert.deepEqual(variables, { id: 'DC_1' });
    state.reads += 1;
    if (drift) state.updatedAt = `t${state.reads}`;
    const node = { id: 'D_1', body: state.body, updatedAt: state.updatedAt };
    return JSON.stringify({ data: variables.n ? { repository: { discussion: node } } : { node } });
  };
  return { state, run };
}

test('AC-9 a discussion body or comment goes through the same guarded sequence over GraphQL', () => {
  const edits = [{ section: 'Next steps', find: '| 1 | a |', replace: '| 1 | b |' }];
  for (const [target, id, update] of [[{ discussion: 7 }, 'D_1', 'updateDiscussion'], [{ discussionComment: 'DC_1' }, 'DC_1', 'updateDiscussionComment']]) {
    const input = { repo: REPO, ...target, edits };
    let { state, run } = fakeGraphql();
    assert.equal(editBody(input, run).status, 'written');
    assert.deepEqual(state.calls, ['get', 'get', 'patch', 'get']);
    assert.deepEqual(state.writes, [{ id, update }]);
    assert.ok(state.body.includes('| 1 | b |'));
    ({ state, run } = fakeGraphql({ drift: true }));
    assert.equal(editBody(input, run).reason, 'drift');
    assert.deepEqual(state.writes, []);
    ({ state, run } = fakeGraphql({ lie: true }));
    assert.equal(editBody(input, run).reason, 'readback-mismatch');
    ({ state, run } = fakeGraphql());
    assert.equal(editBody({ ...input, dryRun: true }, run).status, 'planned');
    assert.deepEqual(state.writes, []);
  }
  // A missing node or a GraphQL error is a failed read, never an empty body.
  assert.throws(() => discussionRunner({ repo: REPO, discussionComment: 'X' }, () => '{"data":{"node":null}}').get(), /no discussion comment X/);
  assert.throws(() => discussionRunner({ repo: REPO, discussion: 7 }, () => '{"errors":[{"message":"nope"}]}').get(), /GraphQL failed/);
});

test('REST bodies and comments route their guarded reads and write to the same target', () => {
  for (const [target, path] of [[{ issue: 7 }, 'issues/7'], [{ comment: 15 }, 'issues/comments/15']]) {
    const endpoint = `repos/${REPO}/${path}`;
    const calls = [];
    let body = 'first';
    const run = (args) => {
      if (args.includes('PATCH')) {
        assert.deepEqual(args.slice(0, -1), ['api', '-X', 'PATCH', endpoint, '--input']);
        assert.deepEqual(JSON.parse(readFileSync(args.at(-1), 'utf8')), { body: 'third' });
        calls.push('patch');
        body = 'third';
        return '{}';
      }
      assert.deepEqual(args, ['api', endpoint]);
      calls.push('get');
      return JSON.stringify({ body, updated_at: 't' });
    };
    const input = { repo: REPO, ...target, edits: [{ find: 'first', replace: 'second' }, { find: 'second', replace: 'third' }] };
    assert.equal(editBody(input, run).status, 'written');
    assert.deepEqual(calls, ['get', 'get', 'patch', 'get']);
    calls.length = 0;
    assert.equal(editBody({ ...input, edits: [{ find: 'third', replace: 'third' }] }, run).status, 'unchanged');
    assert.deepEqual(calls, ['get']);
  }
});

test('AC-9c a missing or repeated anchor, or a missing section, stops without writing', () => {
  assert.equal(applyEdits(NEXT_BODY, [{ section: 'Next steps', find: 'zzz', replace: 'y' }], 'n').reason, 'anchor-missing');
  assert.equal(applyEdits(NEXT_BODY, [{ section: 'Next steps', find: '|', replace: 'y' }], 'n').reason, 'anchor-duplicate');
  assert.equal(applyEdits(NEXT_BODY, [{ section: 'Nope', find: 'a', replace: 'y' }], 'n').reason, 'section-missing');
  assert.equal(applyEdits('## A\n\n## A\n', [{ section: 'A', content: 'x' }], 'n').reason, 'section-duplicate');
});

test('AC-9d the freshness read happens before the write and never alongside it', () => {
  const calls = [];
  const gh = { get: () => { calls.push('get'); return { body: NEXT_BODY, updated_at: 't' }; }, patch: () => calls.push('patch') };
  runGuardedEdit({ edits: [{ section: 'Next steps', find: '| 1 | a |', replace: '| 1 | b |' }], gh });
  assert.deepEqual(calls, ['get', 'get', 'patch', 'get']);
});

test('AC-9e bytes outside the edited section, including <details> history, stay identical', () => {
  const body = '## Current work\n\n<details><summary>History</summary>\n\nold\n\n</details>\n\n## Next steps\n\nold table\n\n## Open questions\n\n- q\n\n<!-- AUTO:BEGIN -->\nx\n<!-- AUTO:END -->\n';
  const result = applyEdits(body, [{ section: 'Next steps', content: 'new table', was: 'old table' }], 'n');
  const [before, after] = body.split('old table');
  assert.ok(result.body.startsWith(before.replace(/\n+$/, '')));
  assert.ok(result.body.endsWith(after.replace(/^\n+/, '')));
  assert.ok(result.body.includes('new table'));
  const created = applyEdits('## Current work\n\n- x\n\n<!-- AUTO:BEGIN -->\nx\n<!-- AUTO:END -->\n', [{ create: { heading: '## Next steps', content: '| # |' } }], 'n').body;
  assert.ok(created.indexOf('## Next steps') < created.indexOf('<!-- AUTO:BEGIN -->'));
  assert.ok(created.endsWith('<!-- AUTO:BEGIN -->\nx\n<!-- AUTO:END -->\n'));
});

test('AC-9g a heading inside a code fence is never a section, so owner content survives', () => {
  // A ~~~ line inside a backtick fence is content, not a close, so the heading under it is not real.
  const nested = '## Current work\n\n```md\n~~~\n## Next steps\n~~~\n```\n\nOwner notes.\n';
  assert.equal(applyEdits(nested, [{ section: 'Next steps', content: 'x' }], 'n').reason, 'section-missing');
  // A longer opener is not closed by a shorter fence; an unclosed one runs to the end and makes the body unsafe to edit at all.
  assert.equal(applyEdits('````\n```\n## Next steps\n````\n', [{ section: 'Next steps', content: 'x' }], 'n').reason, 'section-missing');
  assert.equal(applyEdits('```\n## Next steps\n', [{ section: 'Next steps', content: 'x' }], 'n').reason, 'unclosed-fence');
  // A closed example before the real section still leaves that section editable, fence bytes intact.
  const real = `${nested}\n## Next steps\n\n| 1 | a |\n`;
  const edited = applyEdits(real, [{ section: 'Next steps', find: '| 1 | a |', replace: '| 1 | b |' }], 'n');
  assert.ok(edited.ok);
  assert.ok(edited.body.startsWith(nested), 'the code block and the owner notes stay byte-for-byte');
  assert.ok(edited.body.endsWith('## Next steps\n\n| 1 | b |\n'));
});

test('AC-9g an ATX heading indented up to three spaces is the same section, so nothing is duplicated', () => {
  const body = '## Current work\n\n- x\n\n  ## Next steps\n\n| 1 | a |\n';
  const edited = applyEdits(body, [{ section: 'Next steps', find: '| 1 | a |', replace: '| 1 | b |' }], 'n');
  assert.ok(edited.ok);
  assert.equal(edited.body, body.replace('| 1 | a |', '| 1 | b |'), 'the section is edited in place, indentation and all');
  assert.equal(applyEdits(body, [{ create: { heading: '## Next steps', content: '| # |' } }], 'n').reason, 'section-exists');
  // Four spaces is an indented code block, not a heading.
  assert.equal(applyEdits('## A\n\n    ## Next steps\n', [{ section: 'Next steps', content: 'x' }], 'n').reason, 'section-missing');
});

test('AC-9h an AUTO:BEGIN inside a code fence bounds no section and takes no insertion', () => {
  const fenced = '## Next steps\n\n| 1 | a |\n\n```md\n<!-- AUTO:BEGIN -->\nexample\n<!-- AUTO:END -->\n```\n\n## Open questions\n\n- q\n';
  // The example marker must not end the section, so a replacement never cuts the fence in half.
  const replaced = applyEdits(fenced, [{ section: 'Next steps', content: 'new', was: fenced.slice(14, fenced.indexOf('## Open')) }], 'n');
  assert.ok(replaced.ok);
  assert.ok(replaced.body.endsWith('## Open questions\n\n- q\n'));
  assert.ok(!replaced.body.includes('```'), 'no orphaned half of the fenced example survives');
  const anchored = applyEdits(fenced, [{ section: 'Next steps', find: '| 1 | a |', replace: '| 1 | b |' }], 'n');
  assert.equal(anchored.body, fenced.replace('| 1 | a |', '| 1 | b |'), 'the fenced example stays byte-for-byte');

  // With no real marker, the created section is appended after the example and is a real one, so a second run sees it.
  const example = '## Current work\n\n```md\n<!-- AUTO:BEGIN -->\nexample\n<!-- AUTO:END -->\n```\n';
  const created = applyEdits(example, [{ create: { heading: '## Next steps', content: '| # |' } }], 'n');
  assert.ok(created.body.startsWith(example) && created.body.endsWith('## Next steps\n\n| # |\n'));
  assert.equal(applyEdits(created.body, [{ create: { heading: '## Next steps', content: '| # |' } }], 'n').reason, 'section-exists');
  // The real marker still bounds the insertion, below the example that merely mentions one.
  const placed = applyEdits(`${example}\n<!-- AUTO:BEGIN -->\nreal\n<!-- AUTO:END -->\n`, [{ create: { heading: '## Next steps', content: '| # |' } }], 'n');
  assert.ok(placed.body.indexOf('## Next steps') > placed.body.indexOf('```md'));
  assert.ok(placed.body.endsWith('<!-- AUTO:BEGIN -->\nreal\n<!-- AUTO:END -->\n'));

  // A body that ends inside an open fence hides whatever follows, so neither an edit nor a creation touches it.
  const unclosed = '## Next steps\n\n| 1 | a |\n\n```md\n<!-- AUTO:BEGIN -->\n';
  assert.equal(applyEdits(unclosed, [{ section: 'Next steps', content: 'x' }], 'n').reason, 'unclosed-fence');
  assert.equal(applyEdits(unclosed, [{ create: { heading: '## Later', content: 'x' } }], 'n').reason, 'unclosed-fence');
  // Whatever the placement, the created heading has to end up as exactly one real section.
  assert.equal(applyEdits('## Current work\n\n- x\n', [{ create: { heading: '## Next steps', content: '## Next steps\n\n- y' } }], 'n').reason, 'create-unverified');
});

test('AC-9f the {{now}} stamp is taken at write time, once per attempt', () => {
  let n = 0;
  const gh = fakeGh([{ body: NEXT_BODY, updated_at: 't1' }, { body: NEXT_BODY, updated_at: 't1' }]);
  runGuardedEdit({ edits: [{ section: 'Next steps', find: '| 1 | a |', replace: '{{now}}' }], gh, now: () => `S${n += 1}` });
  assert.ok(gh.state.writes[0].includes('S1'));
});
