// Removes this run's own detached check and review worktrees once the run has ended (SKILL.md, Terminal approval and report).
// A worktree goes only when it is registered in this repository, detached, unlocked and clean, its head is contained in the
// PR head, and its ignored files are only what dev-merge counts as rebuildable, read through dev-merge's own lists. Anything
// else is kept with a reason for /dev-merge, which also moves scratch; this helper moves nothing. No --force, no retry.
//
//   node "${CLAUDE_SKILL_DIR}/scripts/remove-worktrees.mjs" --pr-head SHA PATH...
// Prints one JSON line per path. Exit 0: each was removed or kept with a reason; 1: a path was refused or a removal failed;
// 2: usage error, or the worktree list could not be read.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandText, dirtyOf, ignoredOf, listsFrom, parseWorktrees } from '../../dev-merge/scripts/apply-cleanup.mjs';

const run = (cmd, args, options) => spawnSync(cmd, args, { encoding: 'utf8', ...options });
const real = (path) => { try { return realpathSync(path); } catch { return null; } };

/** Each path's outcome: `removed`, `kept` or `refused` with a reason, or `failed` with the exit code and the owner's command. */
export function removeWorktrees({ paths, prHead, cwd = process.cwd() }, git = run, lists = listsFrom()) {
  const listed = git('git', ['-C', cwd, 'worktree', 'list', '--porcelain']);
  if (listed.status !== 0) throw new Error(`git worktree list failed: ${(listed.stderr ?? '').trim()}`);
  const worktrees = parseWorktrees(listed.stdout);
  return paths.map((path) => {
    const wt = real(path) && worktrees.find((each) => real(each.path) === real(path));
    if (!wt) return { path, outcome: 'refused', reason: 'not-a-worktree' };
    if (wt === worktrees[0]) return { path, outcome: 'refused', reason: 'main-checkout' };
    const kept = (reason) => ({ path, outcome: 'kept', reason });
    // The writer worktree is on a branch and stays for /dev-merge.
    if (wt.branch) return kept('on-branch');
    if (wt.locked) return kept('locked');
    const dirty = dirtyOf(wt.path, git);
    if (dirty !== false) return kept(dirty ? 'uncommitted-changes' : 'state-unknown');
    const contained = git('git', ['-C', cwd, 'merge-base', '--is-ancestor', wt.head, prHead]).status;
    if (contained !== 0) return kept(contained === 1 ? 'unmerged-commits' : 'state-unknown');
    const ignored = ignoredOf(wt.path, git, lists);
    if (ignored !== false) return kept(ignored ? 'ignored-files' : 'state-unknown');
    const argv = ['git', '-C', cwd, 'worktree', 'remove', wt.path];
    const result = git(argv[0], argv.slice(1));
    if (result.status === 0) return { path, outcome: 'removed' };
    return { path, outcome: 'failed', exit: result.status ?? 'signal', command: commandText(argv), detail: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-400) };
  });
}

const invoked = () => { try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (invoked()) {
  const [flag, prHead, ...paths] = process.argv.slice(2);
  if (flag !== '--pr-head' || !/^[0-9a-f]{40}$/.test(prHead ?? '') || !paths.length || !paths.every((path) => isAbsolute(path))) {
    console.error('Usage: remove-worktrees.mjs --pr-head <full commit SHA> <absolute worktree path>...');
    process.exitCode = 2;
  } else {
    try {
      const results = removeWorktrees({ paths, prHead });
      for (const result of results) console.log(JSON.stringify(result));
      process.exitCode = results.some((result) => result.outcome === 'refused' || result.outcome === 'failed') ? 1 : 0;
    } catch (error) {
      console.error(`remove-worktrees: ${error.message}`);
      process.exitCode = 2;
    }
  }
}
