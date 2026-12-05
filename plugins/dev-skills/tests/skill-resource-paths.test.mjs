import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fromMarkdown } from 'mdast-util-from-markdown';

function linkTargets(node) {
  if (node.type === 'link') return [node.url];
  return (node.children ?? []).flatMap(linkTargets);
}

function resolveResources(skillDir, targets) {
  const instructions = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
  assert.ok(!instructions.includes('${CLAUDE_SKILL_DIR}'), `Skill directory placeholder in ${skillDir}`);
  const links = linkTargets(fromMarkdown(instructions));
  return targets.map(target => {
    const href = links.find(link => link === target);
    assert.ok(href, `Missing link to ${target} in ${skillDir}/SKILL.md`);
    const path = resolve(skillDir, href);
    assert.ok(statSync(path).isFile(), path);
    return path;
  });
}

test('billing and scheduling helpers resolve from installed skills in a different working directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'skill-resources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installed = join(root, 'installed skills');
  symlinkSync(new URL('../skills', import.meta.url), installed, 'dir');
  const cwd = join(root, 'caller');
  mkdirSync(cwd);

  const [bills] = resolveResources(join(installed, 'dev-cloud-bills'), ['scripts/bills.py', 'README.md']);
  const [scheduler] = resolveResources(join(installed, 'dev-schedule'), ['scripts/schedule.mjs']);
  const options = { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' };
  const help = execFileSync('python3', [bills, '--help'], options);
  assert.match(help, /usage: dev-cloud-bills/);
  execFileSync(process.execPath, ['--check', scheduler], options);
});
