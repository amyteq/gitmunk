import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ignoredEntries, listsFrom } from '../../dev-merge/scripts/apply-cleanup.mjs';
import { IGNORED_FIXTURES, git, populate, tempRepo } from '../../dev-merge/scripts/ignored-fixtures.mjs';
import { removeWorktrees } from './remove-worktrees.mjs';
import { planCleanup } from '../../dev-merge/scripts/check-merge.mjs';

// Every worktree here lives in a temporary repository; the helper is never pointed at this checkout.
const quiet = () => {};
const lists = (env = {}) => listsFrom(env, quiet);
function setup() {
  const { root, repo, head } = tempRepo('review-pr-87-');
  const add = (name, ...args) => { const path = join(root, 'pr7', name); git(repo, 'worktree', 'add', '-q', ...args, path, head); return path; };
  const remove = (path, env, runner, prHead = head) => removeWorktrees({ paths: [path], prHead, cwd: repo }, runner, lists(env))[0];
  const listed = (path) => git(repo, 'worktree', 'list', '--porcelain').split('\n').includes(`worktree ${path}`);
  return { root, repo, head, add, remove, listed };
}

test('#87 AC-2a a clean detached worktree in the PR head holding only rebuildable output is removed without --force', () => {
  const s = setup();
  try {
    const check = s.add('check', '--detach');
    populate(s.repo, check, { exclude: ['dist/', 'node_modules/', 'out/'], files: ['dist/x.js', 'node_modules/p/index.js', 'out/y'] });
    assert.deepEqual(s.remove(check, { DEV_MERGE_REBUILDABLE: 'out/' }), { path: check, outcome: 'removed' });
    assert.equal(existsSync(check), false);
    assert.equal(s.listed(check), false);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('#87 AC-2b-d untracked, modified, kept-ignored or scratch files keep the worktree with the files intact', () => {
  const s = setup();
  try {
    const shapes = [
      ['untracked', { exclude: ['dist/'], files: ['dist/x.js', 'notes.txt'] }, 'uncommitted-changes', 'notes.txt'],
      ['env', { exclude: ['dist/', '.env'], files: ['dist/x.js', '.env'] }, 'ignored-files', '.env'],
      ['local', { exclude: ['dist/', '.local/'], files: ['dist/x.js', '.local/notes.md'] }, 'ignored-files', '.local/notes.md'],
    ];
    for (const [name, fixture, reason, file] of shapes) {
      const path = s.add(name, '--detach');
      populate(s.repo, path, fixture);
      assert.deepEqual(s.remove(path), { path, outcome: 'kept', reason }, name);
      assert.equal(readFileSync(join(path, file), 'utf8'), `${file}\n`, name);
    }
    const modified = s.add('modified', '--detach');
    writeFileSync(join(modified, 'README.md'), 'changed\n');
    assert.deepEqual(s.remove(modified), { path: modified, outcome: 'kept', reason: 'uncommitted-changes' });
    assert.equal(readFileSync(join(modified, 'README.md'), 'utf8'), 'changed\n');
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('#87 AC-2e-h a branch, a lock, an unregistered path, the main checkout or an unpushed head keep or refuse', () => {
  const s = setup();
  try {
    const writer = s.add('writer', '-b', 'pr7-w1');
    assert.deepEqual(s.remove(writer), { path: writer, outcome: 'kept', reason: 'on-branch' });
    const locked = s.add('locked', '--detach');
    git(s.repo, 'worktree', 'lock', locked);
    assert.deepEqual(s.remove(locked), { path: locked, outcome: 'kept', reason: 'locked' });
    const plain = join(s.root, 'pr7', 'plain');
    mkdirSync(plain);
    assert.deepEqual(s.remove(plain), { path: plain, outcome: 'refused', reason: 'not-a-worktree' });
    assert.deepEqual(s.remove(join(s.root, 'missing')).reason, 'not-a-worktree');
    assert.deepEqual(s.remove(s.repo), { path: s.repo, outcome: 'refused', reason: 'main-checkout' });
    const ahead = s.add('ahead', '--detach');
    git(ahead, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'unpushed');
    assert.deepEqual(s.remove(ahead), { path: ahead, outcome: 'kept', reason: 'unmerged-commits' });
    for (const path of [writer, locked, plain, ahead, s.repo]) assert.ok(existsSync(path), path);
    assert.ok(s.listed(writer) && s.listed(locked) && s.listed(ahead));
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('#87 AC-2i for every AC-1 and AC-6 fixture the helper removes exactly what dev-merge removes without a move', () => {
  const s = setup();
  try {
    IGNORED_FIXTURES.forEach((fixture, index) => {
      const path = s.add(`fixture-${index}`, '--detach');
      populate(s.repo, path, fixture);
      const found = ignoredEntries(path, undefined, lists(fixture.env));
      // A fixture's committed links are part of the PR head.
      const result = s.remove(path, fixture.env, undefined, git(path, 'rev-parse', 'HEAD'));
      // dev-merge removes a scratch fixture only after moving it; this helper moves nothing, so it keeps that one.
      assert.equal(result.outcome, found.keep || found.scratch.length ? 'kept' : 'removed', fixture.name);
      assert.equal(result.outcome, fixture.expect === 'removable' ? 'removed' : 'kept', fixture.name);
      if (result.outcome === 'kept') assert.equal(result.reason, 'ignored-files', fixture.name);
      for (const file of result.outcome === 'kept' ? fixture.files : []) assert.equal(readFileSync(join(path, file), 'utf8'), `${file}\n`, fixture.name);
    });
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('#87 AC-1a AC-2a an index listing over 1 MiB still lets a worktree holding only dist/ go, in both helpers', () => {
  const s = setup();
  try {
    const blob = git(s.repo, 'hash-object', '-w', 'README.md');
    const input = Array.from({ length: 8000 }, (_, i) => `100644 ${blob} 0\tsrc/${'d'.repeat(120)}/${i}.js\n`).join('');
    assert.equal(spawnSync('git', ['-C', s.repo, 'update-index', '--index-info'], { input }).status, 0);
    git(s.repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'many files');
    const head = git(s.repo, 'rev-parse', 'HEAD');
    const big = join(s.root, 'pr7', 'big');
    git(s.repo, 'worktree', 'add', '-q', '--detach', big, head);
    populate(s.repo, big, { exclude: ['dist/'], files: ['dist/x.js'] });
    assert.ok(spawnSync('git', ['-C', big, 'ls-files', '-s', '-z'], { maxBuffer: Infinity }).stdout.length > 1024 * 1024);
    assert.deepEqual(ignoredEntries(big, undefined, lists()), { keep: false, scratch: [] }, 'dev-merge classifies it');
    assert.deepEqual(s.remove(big, {}, undefined, head), { path: big, outcome: 'removed' });
    assert.equal(existsSync(big), false);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('#87 AC-2k a refused removal is reported failed with its exit code and exact command, once and never with --force', () => {
  const s = setup();
  try {
    const review = s.add('review', '--detach');
    const removals = [];
    const sandboxed = (cmd, args) => {
      if (args.includes('remove')) { removals.push(args); return { status: 128, stdout: '', stderr: 'fatal: Read-only file system' }; }
      return spawnSync(cmd, args, { encoding: 'utf8' });
    };
    assert.deepEqual(s.remove(review, {}, sandboxed), {
      path: review, outcome: 'failed', exit: 128, command: `git -C ${s.repo} worktree remove ${review}`, detail: 'fatal: Read-only file system',
    });
    assert.deepEqual(removals, [['-C', s.repo, 'worktree', 'remove', review]]);
    assert.ok(existsSync(review) && s.listed(review));
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('#87 AC-2j SKILL.md removes the run\'s check and review worktrees once at its terminal state and leaves the writer worktree', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const step = skill.slice(skill.indexOf('**End-of-run cleanup.**'));
  assert.ok(skill.includes('**End-of-run cleanup.**'));
  for (const text of ['scripts/remove-worktrees.mjs', 'once', 'terminal state', 'after the last phase', 'final report', 'writer worktree', '`/dev-merge`', '`--force`']) {
    assert.ok(step.includes(text), text);
  }
});

const NAMES = ['pr<n>-writer', 'pr<n>-check', 'pr<n>-review'];
const SUFFIX = '-<k>';
const WORKTREE_DIR = '.claude/worktrees/';
const paths = [...NAMES, NAMES[2] + SUFFIX].map((name) =>
  `/repo/${WORKTREE_DIR}${name.replace('<n>', '7').replace('<k>', '2')}`);

test('#123 AC-3 case 1 step 4 states the worktree directory, names and suffix', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const from = skill.indexOf('4. Use a dedicated worktree');
  const step = skill.slice(from, skill.indexOf('\n## ', from));
  assert.ok(from > 0);
  assert.ok(step.length > 0);
  const roleNames = NAMES.map((name) => '`' + name + '`');
  for (const text of [WORKTREE_DIR, ...roleNames, SUFFIX]) assert.ok(step.includes(text), text);
});

function ownReviewPlan(number) {
  const H = 'a'.repeat(40);
  return planCleanup({
    mode: 'own', repo: 'example-org/example-repo', commonDir: '/repo/.git', defaultBranch: 'main',
    mainCheckout: '/repo', sessionWorktree: null, scratchRoot: '/tmp/claude-1000', processCheck: 'ok',
    remoteHead: null, prsByName: {}, prsByHead: {}, branches: [], scratch: [],
    pr: { number, state: 'MERGED', headRefName: 'fix/example', headRefOid: H, sameRepo: true },
    worktrees: [
      { path: '/repo', branch: 'main', head: 'c'.repeat(40), dirty: false },
      ...paths.map((path) => ({ path, branch: null, head: H, dirty: false })),
    ],
  });
}

test('#123 AC-3 case 2 PR 7 removes all four named worktrees', () => {
  const plan = ownReviewPlan(7);
  const targets = plan.remove.filter((item) => item.kind === 'worktree').map((item) => item.target);
  assert.deepEqual(targets, paths);
});

test('#123 AC-3 case 3 PR 70 ignores the same four worktrees', () => {
  const plan = ownReviewPlan(70);
  for (const path of paths) {
    assert.ok(!plan.remove.some((item) => item.target === path), path);
    assert.ok(!plan.skip.some((item) => item.target === path), path);
  }
});
