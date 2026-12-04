import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const helper = fileURLToPath(new URL('../scripts/worktree.mjs', import.meta.url));
const asyncExec = promisify(execFile);
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'role-worktree-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const batch = join(dir, 'batch');
  mkdirSync(batch);
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q');
  writeFileSync(join(repo, '.gitignore'), '.claude/worktrees/\n.env\n');
  git(repo, 'add', '.gitignore');
  git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const head = git(repo, 'rev-parse', 'HEAD');
  const call = (...args) => JSON.parse(execFileSync(process.execPath, [helper, ...args], { cwd: repo, encoding: 'utf8' }));
  const refuse = (...args) => {
    const r = spawnSync(process.execPath, [helper, ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr || r.error);
  };
  return { dir, repo, batch, head, git, call, refuse };
}

test('PR roles can reuse their own clean checkout; concurrent runs get different registered paths', async (t) => {
  const { repo, head, git, call } = fixture(t);
  const args = ['add', '--pr', '7', '--role', 'review', '--ref', head, '--run'];
  const parallel = await Promise.all(['first', 'second'].map(async run =>
    JSON.parse((await asyncExec(process.execPath, [helper, ...args, run], { cwd: repo })).stdout)));
  assert.deepEqual(parallel.map(r => r.head), [head, head]);
  assert.deepEqual(parallel.map(r => r.path).sort(), ['pr7-review', 'pr7-review-2'].map(n => join(repo, '.claude/worktrees', n)));
  const owned = parallel[0].path;
  assert.deepEqual(call(...args, 'first'), { path: owned, head, reused: true });
  writeFileSync(join(owned, 'draft'), 'keep');
  const fresh = call(...args, 'first');
  assert.match(fresh.path, /pr7-review-3$/);
  const check = call('add', '--pr', '7', '--role', 'check', '--run', 'first').path;
  const writer = call('add', '--pr', '7', '--role', 'writer', '--run', 'first').path;
  git(writer, 'switch', '-qc', 'task-writer');
  assert.equal(call('add', '--pr', '7', '--role', 'writer', '--run', 'first').path, writer);
  assert.equal(git(writer, 'branch', '--show-current'), 'task-writer');
  const otherPr = call('add', '--pr', '70', '--role', 'check', '--run', 'first').path;
  const result = call('remove', '--pr', '7', '--ref', head, '--run', 'first');
  const outcome = (path) => result.find(r => r.path === path);
  assert.equal(outcome(check).outcome, 'removed');
  assert.equal(outcome(fresh.path).outcome, 'removed');
  assert.equal(outcome(writer).reason, 'merge-cleanup');
  assert.equal(outcome(owned).reason, 'uncommitted-changes');
  assert.equal(outcome(parallel[1].path).reason, 'different-run');
  assert.equal(outcome(otherPr), undefined);
  assert.equal(readFileSync(join(owned, 'draft'), 'utf8'), 'keep');
  assert.ok(existsSync(otherPr) && existsSync(writer) && existsSync(parallel[1].path));
});

test('issue recovery keeps a registered path and edits, distinguishes repositories and verifies the backlink', (t) => {
  const { dir, repo, batch, head, git, call, refuse } = fixture(t);
  const spec = ['--issue', '7', '--repo', 'example-org/example-repo', '--batch', batch];
  const expected = join(batch, 'worktrees', 'example-org', 'example-repo', '7');
  const added = call('add', ...spec, '--role', 'implement', '--ref', head);
  assert.equal(added.path, expected);
  assert.equal(git(expected, 'branch', '--show-current'), '');
  assert.equal(added.head, head);
  writeFileSync(join(expected, 'draft'), 'keep me');
  assert.deepEqual(call('add', ...spec, '--role', 'implement'), added);
  assert.equal(readFileSync(join(expected, 'draft'), 'utf8'), 'keep me');
  assert.equal(call('remove', ...spec, '--ref', head)[0].reason, 'batch-recovery');

  const other = ['--issue', '7', '--repo', 'example-org/example-lib', '--batch', batch, '--run', 'job'];
  const owned = call('add', ...other, '--role', 'implement').path;
  assert.notEqual(owned, expected);
  writeFileSync(join(owned, '.env'), 'keep');
  assert.equal(call('remove', ...other, '--ref', head)[0].reason, 'ignored-files');
  rmSync(join(owned, '.env'));
  assert.equal(call('remove', ...other, '--ref', head)[0].outcome, 'removed');
  assert.ok(existsSync(expected));

  for (const args of [
    ['--pr', '7', ...spec, '--role', 'implement'],
    ['--role', 'review', '--run', 'job'],
    ['--pr', '7', '--role', '../other', '--run', 'job'],
    ['--issue', '7', '--repo', '../other', '--batch', batch, '--role', 'implement'],
  ]) refuse('add', ...args);

  const wrong = join(dir, 'foreign');
  mkdirSync(wrong);
  git(wrong, 'init', '-q');
  const different = spawnSync(process.execPath, [helper, 'add', ...spec, '--role', 'implement'], { cwd: wrong });
  assert.equal(different.status, 1);
  writeFileSync(join(added.gitDir, 'gitdir'), join(repo, '.git') + '\n');
  refuse('add', ...spec, '--role', 'implement');
  assert.equal(readFileSync(join(expected, 'draft'), 'utf8'), 'keep me');
});

test('a redirected parent is refused before an add reaches its target', t => {
  const { dir, repo, refuse } = fixture(t);
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  const name = join(repo, '.claude', 'worktrees');
  mkdirSync(dirname(name));
  symlinkSync(outside, name, 'dir');
  refuse('add', '--pr', '7', '--role', 'check', '--run', 'job');
  assert.equal(existsSync(join(outside, 'pr7-check')), false);
});

test('an index entry hidden from status prevents reuse and removal', t => {
  const { head, git, call } = fixture(t);
  const args = ['--pr', '7', '--role', 'check', '--run', 'one', '--ref', head];
  const previous = call('add', ...args).path;
  git(previous, 'update-index', '--assume-unchanged', '.gitignore');
  writeFileSync(join(previous, '.gitignore'), 'local draft');
  const next = call('add', ...args);
  assert.notEqual(next.path, previous);
  const result = call('remove', ...args);
  assert.equal(result.find(row => row.path === previous).reason, 'uncommitted-changes');
  assert.equal(readFileSync(join(previous, '.gitignore'), 'utf8'), 'local draft');
});

test('unregistered candidates stop removal before an owned sibling is touched', t => {
  const { repo, head, call } = fixture(t);
  const kept = call('add', '--pr', '7', '--role', 'review', '--run', 'one').path;
  const orphan = join(dirname(kept), 'pr7-check');
  mkdirSync(orphan);
  const r = spawnSync(process.execPath, [helper, 'remove', '--pr', '7', '--run', 'one', '--ref', head], { cwd: repo, encoding: 'utf8' });
  assert.equal(r.status, 1);
  const outcomes = JSON.parse(r.stdout);
  assert.deepEqual(outcomes.find(item => item.path === orphan), { path: orphan, outcome: 'refused', reason: 'not-a-worktree' });
  assert.equal(outcomes.find(item => item.path === kept).reason, 'preflight-refused');
  assert.ok(existsSync(kept) && existsSync(orphan));
});
