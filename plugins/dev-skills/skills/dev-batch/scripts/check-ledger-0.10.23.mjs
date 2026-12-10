// Run with the frozen dev-skills directory described in references/ledger.md.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const revision = 'f6f96b6ac29c11154b2bc03d1a6dc497e83c4d34';
assert.ok(process.argv[2], 'Pass the dev-skills directory from ' + revision);
const scripts = resolve(process.argv[2], 'skills/dev-batch/scripts');
const parser = resolve(scripts, 'ledger.mjs');
assert.equal(createHash('sha256').update(readFileSync(parser)).digest('hex'),
  'b93eab53cae15c14782e0fc6ee75086a5d614607fe8e178a79100553afc0f9fb', 'expected the frozen 0.10.23 parser');
const { parseLedger } = await import(pathToFileURL(parser));
const fixture = 'fixtures/golden-v1.json';
const before = JSON.parse(readFileSync(resolve(scripts, fixture), 'utf8'));
const after = JSON.parse(readFileSync(new URL(fixture, import.meta.url), 'utf8'));

function fixedLines(text) {
  const lines = text.split('\n');
  const batch = lines.findIndex(line => line.startsWith('Batch: '));
  assert.ok(batch > 0);
  return lines.filter((line, i) => i >= batch || !(line.startsWith('Active coordinator:') || line.startsWith('- Claude usage cap ')));
}

for (const [key, merge, cap, count] of [['init', 'auto', 2, 2], ['tick', 'off', 3, 4]]) {
  // The golden test masks timestamps. Give the pinned parser a literal changed timestamp.
  const regions = [before, after].map(golden => golden[key].replaceAll('YYYY-MM-DD HH:MM', '2026-11-18 10:12'));
  assert.notEqual(regions[0], regions[1], key + ' must exercise the extended summary');
  assert.deepEqual(fixedLines(regions[0]), fixedLines(regions[1]), key + ' markers, heading, Batch line, task table and folded log');
  const rows = regions.map(text => {
    const { ledger, problems } = parseLedger(text);
    assert.deepEqual(problems, []);
    assert.deepEqual([ledger.header.loop, ledger.header.cap, ledger.header.merge], ['running', cap, merge]);
    assert.equal(Object.hasOwn(ledger.header, 'mergeClause'), false);
    assert.equal(ledger.rows.length, count);
    return ledger.rows;
  });
  assert.deepEqual(rows[0], rows[1], key + ' ordered rows');
  console.log(`${revision.slice(0, 7)} ${key} before/after match · running · cap ${cap} · merge ${merge} · no mergeClause · ${count} ordered rows`);
}
