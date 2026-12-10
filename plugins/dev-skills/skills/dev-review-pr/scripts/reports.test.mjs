import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
const reports = readFileSync(new URL('../references/reports.md', import.meta.url), 'utf8');

test('step 4 permits a batch default at either design stop only after publication', () => {
  const step = skill.split('<a id="round-step-4"></a>')[1].split('5. **Fix/disposition.**')[0];
  const rule = step.split('**Batch review defaults.**')[1].split('\n')[0];
  assert.match(rule, /repeated-invariant P1 stop/);
  assert.match(rule, /excess-growth stop when a writer would otherwise run/);
  assert.match(rule, /publish `<!-- dev-review-pr:default Fnnn -->`.*in the authorized PR comment/);
  assert.match(rule, /Confirm the published marker, then apply the existing writer routing and phase budget/);
  assert.match(rule, /If publication is refused or cannot be confirmed, end with `state=owner` and launch no writer/);
  assert.match(step, /standalone review.*writer stopped until an explicit owner answer/);
  assert.match(step, /Only the owner may change an approved criterion or grant a growth exception/);
});

test('terminal report, signed review and approval-eligible note name the choices still in use', () => {
  const link = 'https://github.com/example-org/example-repo/pull/2#issuecomment-4';
  const choice = `[F004](${link}) — use one queue for both read paths`;
  assert.match(reports, /With no active defaults, write `Defaults in use: none`/);
  for (const heading of ['## Terminal report', '## Reviewer', '### Approval-eligible note']) {
    const template = reports.split(`\n${heading}\n`)[1].match(/```markdown\n([\s\S]*?)\n```/)[1];
    for (const defaults of [choice, 'none']) {
      const output = template.replace('DEFAULTS', defaults);
      assert.deepEqual(output.split('\n').filter(line => line.startsWith('Defaults in use:')), [`Defaults in use: ${defaults}`]);
      assert.doesNotMatch(output, /<!-- dev-review-pr:default/);
    }
    if (heading === '### Approval-eligible note') assert.match(template, /approval-eligible; formal approval blocked: REASON; residual: RESIDUAL/);
  }
});
