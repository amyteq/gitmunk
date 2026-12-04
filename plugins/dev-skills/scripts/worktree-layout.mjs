import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const layout = JSON.parse(readFileSync(new URL('./worktree-layout.json', import.meta.url), 'utf8'));
export const prWorktreeRoot = (main) => join(main, layout.prDirectory);

// Includes older names and nested scratch checkouts such as pr7/check. A longer PR number is a different owner.
export function underPrDirectory(path, root, pr) {
  if (!root || !/^[1-9]\d*$/.test(String(pr))) return false;
  const prefix = root.replace(/\/$/, '') + '/';
  return path.startsWith(prefix) && new RegExp('^pr' + pr + '(?![0-9])').test(path.slice(prefix.length));
}

export function prRole(name, pr) {
  const match = /^pr([1-9]\d*)-([a-z]+)(?:-([1-9]\d*))?$/.exec(name);
  if (match?.[1] !== String(pr) || !layout.prRoles.includes(match[2]) || match[3] === '1') return null;
  return match[2];
}
