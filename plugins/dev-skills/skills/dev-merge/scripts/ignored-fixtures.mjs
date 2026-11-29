// Ignored-file shapes for #87, shared by dev-merge's and dev-review-pr's tests so both classify the same fixtures.
// Each names the patterns written to the repository's info/exclude, the files created, the variables set and what
// dev-merge decides: removable, kept (ignored-files) or scratch (removable once its `scratch` entries are moved).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const VARS = { DEV_MERGE_REBUILDABLE: 'out/, *.log' };
export const IGNORED_FIXTURES = [
  ...['dist/', 'build/', '.next/', '.astro/', '.turbo/', '.cache/', 'coverage/', 'test-results/', 'playwright-report/']
    .map((dir) => ({ name: `AC-1a ${dir}`, exclude: [dir], files: [`${dir}out.js`], expect: 'removable' })),
  { name: 'AC-1a app.tsbuildinfo', exclude: ['*.tsbuildinfo'], files: ['app.tsbuildinfo'], expect: 'removable' },
  { name: 'AC-1a .claude/.cc-writes/', exclude: ['.claude/.cc-writes/'], files: ['.claude/.cc-writes/x'], expect: 'removable' },
  { name: 'AC-1a nested packages/web/dist/', exclude: ['dist/'], files: ['packages/web/dist/x.js'], expect: 'removable' },
  { name: 'AC-1b the existing caches', exclude: ['__pycache__/', '*.pyc', '.venv/', 'node_modules/'],
    files: ['scripts/__pycache__/a.cpython-312.pyc', 'b.pyc', '.venv/x', 'node_modules/p/index.js'], expect: 'removable' },
  ...[['.env', '.env'], ['.env.local', '.env.local'], ['temp/', 'temp/draft.md'], ['.claude/settings.local.json', '.claude/settings.local.json'],
    ['distribution/', 'distribution/x'], ['build.log', 'build.log'], ['my.local/', 'my.local/x']]
    .map(([exclude, file]) => ({ name: `AC-1c ${file}`, exclude: [exclude], files: [file], expect: 'kept' })),
  { name: 'AC-1d dist/ with .env', exclude: ['dist/', '.env'], files: ['dist/x.js', '.env'], expect: 'kept' },
  { name: 'AC-6a out/', exclude: ['out/'], files: ['out/x'], env: VARS, expect: 'removable' },
  { name: 'AC-6a logs/run.log', exclude: ['*.log'], files: ['logs/run.log'], env: VARS, expect: 'removable' },
  { name: 'AC-6a .env beside out/', exclude: ['out/', '.env'], files: ['out/x', '.env'], env: VARS, expect: 'kept' },
  { name: 'AC-6b notes/ as scratch', exclude: ['notes/'], files: ['notes/a.md'], env: { DEV_MERGE_SCRATCH: 'notes/' }, expect: 'scratch', scratch: ['notes/'] },
  { name: 'AC-6e DEV_MERGE_REBUILDABLE=.env', exclude: ['.env'], files: ['.env'], env: { DEV_MERGE_REBUILDABLE: '.env' }, expect: 'kept' },
  { name: 'AC-6e DEV_MERGE_SCRATCH=.env', exclude: ['.env'], files: ['.env'], env: { DEV_MERGE_SCRATCH: '.env' }, expect: 'kept' },
  { name: 'AC-6e .claude/ ignored whole', exclude: ['.claude/'], files: ['.claude/settings.local.json'], env: { DEV_MERGE_REBUILDABLE: '.claude/' }, expect: 'kept' },
  { name: 'AC-6e .env.test inside scratch', exclude: ['notes/'], files: ['notes/sub/.env.test'], env: { DEV_MERGE_SCRATCH: 'notes/' }, expect: 'kept' },
  { name: 'AC-6f notes/ in both variables', exclude: ['notes/'], files: ['notes/a.md'], env: { DEV_MERGE_REBUILDABLE: 'notes/', DEV_MERGE_SCRATCH: 'notes/' },
    expect: 'scratch', scratch: ['notes/'] },
  { name: 'AC-6g out/ with both variables empty', exclude: ['out/'], files: ['out/x'], env: { DEV_MERGE_REBUILDABLE: '', DEV_MERGE_SCRATCH: ' ' }, expect: 'kept' },
  { name: 'AC-7a .local/ with dist/', exclude: ['.local/', 'dist/'], files: ['.local/notes.md', 'dist/x.js'], expect: 'scratch', scratch: ['.local/'] },
];

export const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

/** A temporary repository with one commit; the caller removes `root`. */
export function tempRepo(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'fixture\n');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return { root, repo, head: git(repo, 'rev-parse', 'HEAD') };
}

/** Writes the fixture's ignore patterns into the repository's shared info/exclude and its files into the worktree. */
export function populate(repo, worktree, fixture) {
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  writeFileSync(join(repo, '.git', 'info', 'exclude'), `${fixture.exclude.join('\n')}\n`);
  for (const file of fixture.files) {
    mkdirSync(dirname(join(worktree, file)), { recursive: true });
    writeFileSync(join(worktree, file), `${file}\n`);
  }
}

/** Removes everything but Git's own entry and the committed README from a checkout. */
export function clear(worktree) {
  for (const name of readdirSync(worktree)) if (name !== '.git' && name !== 'README.md') rmSync(join(worktree, name), { recursive: true, force: true });
}
