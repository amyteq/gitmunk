// Role worktree identity. Cleanup decisions about merged PRs, processes and saved attempts stay with each consumer.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { layout, prRole, prWorktreeRoot } from './worktree-layout.mjs';

const positive = (value) => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
const exists = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

export function issueWorktree(batch, repo, issue) {
  if (!isAbsolute(batch) || !positive(issue) || !/^[\w.-]+\/[\w.-]+$/.test(repo)
      || repo.split('/').some((part) => part === '.' || part === '..')) throw new Error('invalid batch, repository or issue');
  return join(batch, 'worktrees', repo, String(issue));
}

// Never follow a changed parent into another worktree or a different batch state directory.
function directory(root, relative) {
  let path = root;
  for (const part of relative.split('/')) {
    path = join(path, part);
    if (!exists(path)) {
      try { mkdirSync(path); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('worktree directory is not at its expected physical path');
  }
}

// Check both registration pointers before executing Git inside a linked checkout.
export function registration(git, path) {
  const dotGit = join(path, '.git');
  const pointer = lstatSync(dotGit).isFile() && /^gitdir: (.+)\n?$/.exec(readFileSync(dotGit, 'utf8'))?.[1];
  const admin = pointer && resolve(path, pointer);
  const common = realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  if (realpathSync(path) !== path || !admin || dirname(admin) !== join(common, 'worktrees') || realpathSync(admin) !== admin
      || !lstatSync(join(admin, 'gitdir')).isFile() || resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd()) !== dotGit) {
    throw new Error('the worktree does not belong to the recorded checkout');
  }
  return admin;
}

export function addIssueWorktree({ batch, repo, issue, path, ref = 'HEAD', run }, git) {
  const root = realpathSync(batch);
  const expected = issueWorktree(root, repo, issue);
  if (path !== undefined && path !== expected) throw new Error('the saved Codex worktree does not match the issue');
  directory(root, 'worktrees/' + repo);
  const create = !exists(expected);
  if (create) {
    // An explicitly owned checkout stays locked until its run receipt is in Git's admin directory.
    const lock = run ? ['--lock', '--reason', 'recording worktree owner'] : [];
    git(['worktree', 'add', '--detach', ...lock, expected, ref]);
  }
  const gitDir = registration(git, expected);
  if (create && run) {
    recordOwner(gitDir, run, expected);
    git(['worktree', 'unlock', expected]);
  }
  if (owner(gitDir, expected) !== (run ?? null) || exists(join(gitDir, 'locked'))) throw new Error('issue worktree belongs to a different run or is locked');
  const head = git(['-C', expected, 'rev-parse', 'HEAD']);
  if (ref !== 'HEAD' && head !== ref) throw new Error('existing issue worktree has a different head');
  return { path: expected, gitDir, head };
}

function gitAt(cwd) {
  return (args) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.error?.message || r.stderr.trim() || 'git command failed');
    return r.stdout.trimEnd();
  };
}

function recordOwner(admin, run, path) {
  writeFileSync(join(admin, 'gitmunk-worktree-run'), JSON.stringify({ run, path }), { flag: 'wx', mode: 0o600 });
}

function owner(admin, path) {
  const marker = join(admin, 'gitmunk-worktree-run');
  if (!exists(marker)) return null;
  if (!lstatSync(marker).isFile()) throw new Error('invalid worktree owner record');
  const receipt = JSON.parse(readFileSync(marker, 'utf8'));
  if (receipt.path !== path || typeof receipt.run !== 'string') throw new Error('worktree owner record no longer matches ' + path);
  return receipt.run;
}

// With these index flags Git status cannot prove that tracked files are clean.
function hasHiddenEntries(git, path) {
  return git(['-C', path, 'ls-files', '-v', '-z']).split('\0').some(entry => /^[a-zS] /.test(entry));
}

function hasChanges(git, path, extra = []) {
  return hasHiddenEntries(git, path) || Boolean(git(['-C', path, '-c', 'core.ignoreCase=false', 'status',
    '--porcelain', '--untracked-files=all', '--ignore-submodules=none', ...extra]));
}

function addPr(git, main, head, { pr, role, run }) {
  // check-ignore resolves the repository's own exclude rules even before this directory exists.
  git(['-C', main, 'check-ignore', '-q', '--', layout.prDirectory + '/']);
  directory(main, layout.prDirectory);
  const root = prWorktreeRoot(main);
  for (let k = 1; ; k++) {
    const name = 'pr' + pr + '-' + role + (k > 1 ? '-' + k : '');
    const path = join(root, name);
    try {
      mkdirSync(path);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (!lstatSync(path).isDirectory()) throw new Error('unexpected path at ' + name);
      if (!exists(join(path, '.git'))) continue;
      const admin = registration(git, path);
      if (owner(admin, path) !== run || exists(join(admin, 'locked'))) continue;
      const detached = git(['-C', path, 'rev-parse', '--abbrev-ref', 'HEAD']) === 'HEAD';
      if ((detached || role === 'writer') && git(['-C', path, 'rev-parse', 'HEAD']) === head
          && !hasChanges(git, path, ['--ignored=matching'])) {
        return { path, head, reused: true };
      }
      continue;
    }
    try { git(['worktree', 'add', '--detach', path, head]); }
    catch (err) {
      try { rmdirSync(path); } catch { /* Preserve a partial checkout for inspection. */ }
      throw err;
    }
    const admin = registration(git, path);
    recordOwner(admin, run, path);
    return { path, head, reused: false };
  }
}

async function removeOwned(git, path, head, run) {
  if (owner(registration(git, path), path) !== run) return { path, outcome: 'kept', reason: 'different-run' };
  if (hasChanges(git, path)) {
    return { path, outcome: 'kept', reason: 'uncommitted-changes' };
  }
  const { removeWorktrees } = await import('../skills/dev-review-pr/scripts/remove-worktrees.mjs');
  return removeWorktrees({ paths: [path], prHead: head })[0];
}

async function removePr(git, main, list, { pr, role, ref, run }) {
  const root = prWorktreeRoot(main);
  if (exists(root) && realpathSync(root) !== root) throw new Error('unexpected PR worktree directory');
  const names = exists(root) ? readdirSync(root) : [];
  const paths = new Set([...list.map(wt => wt.path), ...names.map(name => join(root, name))]);
  const results = [];
  const owned = [];
  for (const path of paths) {
    const actualRole = prRole(basename(path), pr);
    if (dirname(path) !== root || !actualRole || (role && actualRole !== role)) continue;
    if (!list.some(wt => wt.path === path) || !exists(path)) {
      results.push({ path, outcome: 'refused', reason: 'not-a-worktree' });
    } else if (owner(registration(git, path), path) !== run) {
      results.push({ path, outcome: 'kept', reason: 'different-run' });
    } else if (actualRole === 'writer') {
      results.push({ path, outcome: 'kept', reason: 'merge-cleanup' });
    } else {
      owned.push(path);
    }
  }
  if (results.some(r => r.outcome === 'refused')) {
    return results.concat(owned.map(path => ({ path, outcome: 'kept', reason: 'preflight-refused' })));
  }
  for (const path of owned) results.push(await removeOwned(git, path, ref, run));
  return results;
}

async function runCli(argv) {
  const [command, ...args] = argv;
  const options = Object.fromEntries(['pr', 'issue', 'role', 'ref', 'run', 'batch', 'repo'].map((k) => [k, { type: 'string' }]));
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  if (tokens.length !== Object.keys(values).length || !['add', 'remove'].includes(command)
      || ('pr' in values) === ('issue' in values) || !positive(values.pr ?? values.issue)) throw new Error('select one PR or issue');
  if (values.ref !== undefined && !/^[a-f0-9]{40}$/.test(values.ref)) throw new Error('--ref requires a full commit SHA');
  const git = gitAt(process.cwd());
  if ('run' in values && (!/^[\w.-]{1,64}$/.test(values.run) || ['.', '..'].includes(values.run))) throw new Error('invalid run ID');
  if ('issue' in values) {
    if ((values.role ?? (command === 'remove' ? 'implement' : '')) !== 'implement') throw new Error('expected issue role implement');
    const { batch, repo, issue, ref, run } = values;
    const path = issueWorktree(realpathSync(batch), repo, issue);
    if (command === 'add') return addIssueWorktree({ batch, repo, issue, path, ref, run }, git);
    const receipt = owner(registration(git, path), path);
    if (!receipt) return [{ path, outcome: 'kept', reason: 'batch-recovery' }];
    if (receipt !== run) return [{ path, outcome: 'kept', reason: 'different-run' }];
    if (!ref) throw new Error('issue removal requires the retained commit in --ref');
    git(['rev-parse', '--verify', ref + '^{commit}']);
    return [await removeOwned(git, path, ref, run)];
  }
  if (values.batch !== undefined || values.repo !== undefined || !values.run || (command === 'add' || 'role' in values) && !layout.prRoles.includes(values.role)) {
    throw new Error('expected a review --run and PR role check, review or writer');
  }
  const head = git(['rev-parse', '--verify', (values.ref ?? 'HEAD') + '^{commit}']);
  const { parseWorktrees } = await import('../skills/dev-merge/scripts/apply-cleanup.mjs');
  const list = parseWorktrees(git(['worktree', 'list', '--porcelain']));
  const main = realpathSync(list[0].path);
  if (command === 'add') return addPr(git, main, head, values);
  if (!values.ref) throw new Error('PR removal requires the reviewed head in --ref');
  return removePr(git, main, list, values);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runCli(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (Array.isArray(result) && result.some((r) => ['failed', 'refused'].includes(r.outcome))) process.exitCode = 1;
  } catch (error) {
    console.error('worktree: ' + error.message);
    process.exitCode = 1;
  }
}
