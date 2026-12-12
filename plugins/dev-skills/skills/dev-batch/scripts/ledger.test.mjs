import assert from 'node:assert/strict';
import test from 'node:test';
import { STATUS, coordinatorHeader, findRegion, foldEarlierList, handWrittenLines, ownerEdits, parseLedger, renderLedger, spliceLedger } from './ledger.mjs';
import { noTable } from './test-helpers.mjs';

const row = (n, issue, over = {}) => ({ n, issue, title: `Task ${issue}`, deps: [], batch: 1, status: 'queued', pr: null, head: null, session: null, next: '', ...over });
const example = () => ({
  header: { coordinator: 'ex-i40c', alias: 'A1', loop: 'running', cap: 4, merge: 'auto', changed: '2026-11-18 10:12 UTC', waiting: 0 },
  authorization: 'Owner authorization (2026-11-18 09:58 UTC, coordinator session `ex-i40c`, owner\'s invocation `/dev-batch init src=40 merge=auto`): for every task in this ledger, refine the issue.',
  rows: [
    row(1, 41, { title: 'Export tasks as CSV', status: 'merged', pr: 52, head: '4f2a9c1', session: 'ex-pr52m' }),
    row(2, 42, { title: 'Import from CSV', deps: [41], batch: 2, status: 'reviewing', pr: 55, head: '9b0e7d3', session: 'ex-pr55', next: 'round 2 of 10' }),
    row(3, 43, { title: 'Bulk delete | with pipe', status: 'owner', session: 'ex-i43r', next: '[decision on #43](https://example.test/x)' }),
  ],
  log: [{ time: '11-18 10:05', event: '#42 review round 1: 3 findings' }],
});

test('round trip', () => {
  const text = renderLedger(example(), { eol: '\n' });
  assert.match(text, /^<!-- dev-batch:ledger v=1 -->\n### Batch ledger\n\nCoordinator: A1 · `ex-i40c` · 🟢 running · cap 4 workers · merge auto · changed 2026-11-18 10:12 UTC\nOwner authorization/);
  assert.match(text, /\nRoll call: 3 tasks · ✅ 1 · 🔄 1 · 👤 1 · ❗ 0 events waiting\n/);
  assert.match(text, /\| 2 \| #42 Import from CSV \| #41 \| B2 \| 🔄 \| #55 · `9b0e7d3` \| ex-pr55 \| round 2 of 10 \|/);
  assert.ok(text.endsWith('<!-- /dev-batch:ledger -->'));
  const { ledger, problems } = parseLedger(text);
  assert.deepEqual(problems, []);
  assert.deepEqual(ledger, example());
});

test('a header-only task table round-trips as an empty ledger', () => {
  const ledger = { ...example(), rows: [], log: [] };
  const text = renderLedger(ledger);
  const parsed = parseLedger(text);
  assert.equal(parsed.refused, undefined);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.ledger, ledger);
  assert.equal(renderLedger(parsed.ledger), text);
  assert.equal(parseLedger(noTable(text)).refused, 'is missing');
  assert.match(parseLedger(text.replace('| Task |', '| Other |')).refused, /lacks the fixed column "Task"/);
});

test('#202 F030: the published prefix ends at the first task table the parser reads', () => {
  const text = renderLedger(example());
  const at = text.indexOf('| # |');
  const prefix = text.slice(0, at).replace('\n', '\r\n');
  const table = text.slice(at).replace('| # |', '#\u00a0|');
  assert.equal(parseLedger(prefix + table, { headerOnly: true }).prefix, prefix);
  assert.equal(parseLedger(prefix + table).ledger.rows.length, 3);
  assert.equal(parseLedger(prefix + '<details><summary>Notes</summary>\n' + table, { headerOnly: true }).prefix, undefined);
});

test('canonical merge settings round-trip and hand-written merge text stays verbatim', () => {
  for (const merge of ['merge auto', 'merge off', 'merge on: /dev-merge once approval-eligible (manual note)', 'merge on: hold ·  manual note']) {
    const text = renderLedger(example()).replace(' · merge auto · ', ` · ${merge} · `);
    const { ledger } = parseLedger(text);
    assert.equal(renderLedger(ledger), text);
  }
});

test('the batch line displays pool order separately from its merge clause', () => {
  for (const accountOrder of ['pool', 'usage']) {
    for (const merge of ['auto', 'off', 'merge with signoff ·  manual note']) {
      const ledger = example();
      ledger.summary = ['Active coordinator: unknown'];
      ledger.header.accountOrder = accountOrder;
      if (merge.startsWith('merge ')) ledger.header.mergeClause = merge;
      else ledger.header.merge = merge;
      for (const changed of ['', '2026-11-18 10:12 UTC']) {
        ledger.header.changed = changed;
        const text = renderLedger(ledger);
        const clause = ledger.header.mergeClause ?? `merge ${merge}`;
        const order = accountOrder === 'pool' ? ' · account order pool' : '';
        const time = changed ? ` · changed ${changed}` : '';
        assert.equal(text.split('\n').find(line => line.startsWith('Batch:')), `Batch: 🟢 running · cap 4 workers · ${clause}${order}${time}`);
        const parsed = parseLedger(text).ledger;
        assert.equal(parsed.header.cap, 4);
        assert.equal(parsed.header.mergeClause, ledger.header.mergeClause);
        assert.equal(parsed.header.merge, ledger.header.mergeClause ? null : merge);
        assert.equal(renderLedger(parsed), text);
      }
    }
  }
});

test('the old `cap N` Coordinator line reads as `cap N workers` and renders in the new form', () => {
  const text = renderLedger(example());
  assert.ok(text.includes('· cap 4 workers ·'));
  const old = parseLedger(text.replace('· cap 4 workers ·', '· cap 4 ·')).ledger;
  const now = parseLedger(text).ledger;
  assert.equal(old.header.cap, 4);
  assert.deepEqual(now.header, old.header);
  assert.ok(renderLedger(old).includes('· cap 4 workers ·'));
  assert.deepEqual(ownerEdits(old, now), []);
});

test('a labelled priority shows in the Batch cell and reads back; none shows nothing', () => {
  const l = example();
  l.rows[0].priority = 0;
  l.rows[1].priority = null;
  const text = renderLedger(l);
  assert.match(text, /\| 1 \| #41 Export tasks as CSV \| — \| B1 · P0 \| ✅ \|/);
  assert.match(text, /\| #41 \| B2 \| 🔄 \|/);
  const { ledger } = parseLedger(text);
  assert.equal(ledger.rows[0].priority, 0);
  assert.equal(ledger.rows[0].batch, 1);
  assert.equal('priority' in ledger.rows[1], false);
});

for (const [input, batch, priority, expected] of [
  ['—', undefined, undefined, '—'],
  ['', undefined, undefined, '—'],
  ['— · P1', undefined, 1, '— · P1'],
  ['BNaN', undefined, undefined, '—'],
  ['BNaN · P1', undefined, 1, '— · P1'],
  ['B3', 3, undefined, 'B3'],
  ['B3 · P1', 3, 1, 'B3 · P1'],
  ['B12 · P1', 12, 1, 'B12 · P1'],
  ['3', 3, undefined, 'B3'],
]) {
  test(`Batch cell "${input}" round-trips as "${expected}"`, () => {
    const source = withCells(renderLedger(example()), 1, { Batch: input });
    const { ledger } = parseLedger(source);
    const rewritten = renderLedger(ledger);
    assert.equal(cellsOf(rowLine(rewritten, 1))[3], expected);
    assert.equal(ledger.rows[0].batch, batch);
    assert.equal(ledger.rows[0].priority, priority);
    assert.equal(renderLedger(parseLedger(rewritten).ledger), rewritten);
  });
}

test('splice keeps every byte outside the region', () => {
  const region = (eol) => renderLedger(example(), { eol });
  const body = 'intro\r\n\r\ntail text  \r\n';
  const old = '<!-- dev-batch:ledger v=1 -->\r\nold\r\n<!-- /dev-batch:ledger -->';
  const full = `${body}${old}\r\n\r\nafter  \r\n`;
  const out = spliceLedger(full, region('\r\n'));
  assert.equal(out, `${body}${region('\r\n')}\r\n\r\nafter  \r\n`);
  assert.ok(!/(?<!\r)\n/.test(out));
  assert.equal(spliceLedger('plain', region('\n')), `plain\n\n${region('\n')}`);
  assert.equal(spliceLedger('plain\r\n', region('\r\n')), `plain\r\n\r\n${region('\r\n')}`);
});

test('a marker in a code fence is not the region', () => {
  const fenced = '```\n<!-- dev-batch:ledger v=1 -->\nx\n<!-- /dev-batch:ledger -->\n```\n';
  assert.equal(findRegion(fenced), null);
  const body = `${fenced}<!-- dev-batch:ledger v=1 -->\nreal\n<!-- /dev-batch:ledger -->\n`;
  const { start, end } = findRegion(body);
  assert.equal(body.slice(start, end), '<!-- dev-batch:ledger v=1 -->\nreal\n<!-- /dev-batch:ledger -->');
  assert.deepEqual(findRegion('<!-- dev-batch:ledger v=1 -->\nx'), { error: 'unclosed' });
  const two = '<!-- dev-batch:ledger v=1 -->\n<!-- /dev-batch:ledger -->\n<!-- dev-batch:ledger v=1 -->\n<!-- /dev-batch:ledger -->';
  assert.deepEqual(findRegion(two), { error: 'multiple' });
});

test('hand-edited table', () => {
  const previous = example();
  const text = renderLedger(previous, { eol: '\r\n' })
    .replace('| 3 | #43 Bulk delete \\| with pipe | — | B1 | 👤 | — | ex-i43r | [decision on #43](https://example.test/x) |',
      '|  3 |   #43 Bulk delete \\| with pipe  |  — | B1  |  🟣 | — |  ex-i43r | [decision on #43](https://example.test/x)');
  assert.ok(text.includes('🟣'));
  const { ledger, problems } = parseLedger(text, { previous });
  assert.deepEqual(problems, [{ row: 3, reason: 'unknown status 🟣' }]);
  assert.equal(ledger.rows.length, 3);
  assert.equal(ledger.rows[2].status, 'owner');
  assert.equal(ledger.rows[2].title, 'Bulk delete | with pipe');
  assert.equal(parseLedger(text).ledger.rows[2].status, null);
});

test('v=1 accepts only a local issue in a Task cell', () => {
  const previous = parseLedger(withExtras(renderLedger(example()))).ledger;
  const text = renderLedger(previous);
  const issue = `https://github.com/${ER}/issues/7`;
  const foreign = `https://github.com/${EL}/issues/7`;
  const pr = `https://github.com/${ER}/pull/7`;
  const read = (cell) => parseLedger(text.replace('#42 Import from CSV', `${cell} Title`)
    .replace('| a-reviewer |', '| changed |').replace('🔄 | #55', '⏸️ | #55'), { repo: ER, previous });
  for (const cell of ['#7', '7', issue, `[#7](${issue})`]) {
    const { ledger, problems } = read(cell);
    assert.deepEqual(problems, [], cell);
    assert.deepEqual([ledger.rows[1].issue, ledger.rows[1].title], [7, 'Title'], cell);
  }
  for (const cell of [foreign, `[#7](${foreign})`, pr, `[#7](${pr})`, `[#9](${issue})`]) {
    const { ledger, problems } = read(cell);
    assert.equal(problems.length, 1, cell);
    assert.equal(problems[0].row, 2);
    assert.match(problems[0].reason, /unreadable task cell/i);
    assert.deepEqual(ledger.rows, previous.rows);
  }
});

test('unreadable task cell keeps the previous row', () => {
  const previous = example();
  const text = renderLedger(previous, { eol: '\n' }).replace('#41 Export tasks as CSV', 'Export tasks as CSV');
  const { ledger, problems } = parseLedger(text, { previous });
  assert.deepEqual(problems, [{ row: 1, reason: 'unreadable task cell' }]);
  assert.deepEqual(ledger.rows[0], previous.rows[0]);
  assert.deepEqual(ownerEdits(previous, ledger), []);
});

test('unreadable task cell with no previous row is kept for inspection', () => {
  const previous = example();
  const text = renderLedger(previous, { eol: '\n' }).replace('| 3 | #43', '| 9 | oops');
  const { ledger, problems } = parseLedger(text, { previous });
  assert.deepEqual(problems, [{ row: 9, reason: 'unreadable task cell' }]);
  assert.ok(renderLedger(ledger).includes('| 9 | oops Bulk delete'));
});

test('a row without its leading pipe is read, and any other table line is reported, never dropped', () => {
  const text = renderLedger(example(), { eol: '\n' }).replace('| 2 | #42 Import', '2 | #42 Import');
  const { ledger, problems } = parseLedger(text);
  assert.deepEqual([problems, ledger.rows.map((r) => [r.n, r.issue, r.status])], [[], [[1, 41, 'merged'], [2, 42, 'reviewing'], [3, 43, 'owner']]]);
  const broken = parseLedger(text.replace('2 | #42 Import from CSV', '2 | Import from CSV'), { previous: example() });
  assert.deepEqual([broken.problems, broken.ledger.rows.map((r) => r.issue)], [[{ row: 2, reason: 'unreadable task cell' }], [41, 42, 43]]);
});

test('owner edits', () => {
  const last = example();
  last.rows.push(row(4, 44, { status: 'blocked' }), row(5, 45, { status: 'implementing' }), row(6, 46, { status: 'hold' }));
  const edit = (fn) => { const c = structuredClone(last); fn(c); return ownerEdits(last, c); };
  assert.deepEqual(edit(() => {}), []);
  assert.deepEqual(edit((c) => c.rows.reverse()).map((e) => e.type), ['order']);
  assert.deepEqual(edit((c) => { c.rows[0].deps = [42]; }), [{ type: 'deps', issue: 41, value: [42] }]);
  assert.deepEqual(edit((c) => { c.rows[0].batch = 3; }), [{ type: 'batch', issue: 41, value: 3 }]);
  assert.deepEqual(edit((c) => { c.rows[4].status = 'hold'; }), [{ type: 'hold', issue: 45 }]);
  assert.deepEqual(edit((c) => { c.rows[2].status = 'queued'; }), [{ type: 'answered', issue: 43 }]);
  assert.deepEqual(edit((c) => { c.rows[3].status = 'queued'; }), [{ type: 'answered', issue: 44 }]);
  assert.deepEqual(edit((c) => { c.rows[5].status = 'queued'; }), [{ type: 'release', issue: 46 }]);
  assert.deepEqual(edit((c) => c.rows.splice(1, 1)), [{ type: 'deleted', issue: 42 }]);
  assert.deepEqual(edit((c) => { c.authorization = null; }).map((e) => e.type), ['authorization']);
  assert.deepEqual(edit((c) => { c.authorization += ' x'; }).map((e) => e.type), ['authorization']);
  assert.deepEqual(edit((c) => {
    Object.assign(c.rows[4], { status: 'reviewing', pr: 9, head: 'abc', session: 's', next: 'n' });
    c.rows[1].status = 'merged'; c.header.waiting = 3;
  }), []);
});

// #100: e1 … eN, logged in that order; and the Log's event cells from the top, as the page shows them.
const events = (n) => Array.from({ length: n }, (_, i) => ({ time: `11-18 10:${String(i + 1).padStart(2, '0')}`, event: `e${i + 1}` }));
const logEvents = (text) => text.slice(text.indexOf('<details>')).split('\n').filter((l) => /^\| \d\d-\d\d /.test(l)).map((l) => /^\| [^|]* \| (.*) \|$/.exec(l)[1]);
const LOG_LINE = '<details><summary>Log, newest first</summary>';

test('log keeps the last 30 rows', () => { // #100 AC2.a
  const l = example();
  l.log = events(35);
  const text = renderLedger(l, { eol: '\n' });
  assert.deepEqual(logEvents(text), events(35).slice(5).reverse().map((e) => e.event)); // e35 … e6
  const { ledger } = parseLedger(text);
  assert.equal(ledger.log.length, 30);
  assert.equal(ledger.log[0].event, 'e6'); // D6: the parsed log stays oldest first
  assert.equal(ledger.log[29].event, 'e35');
  l.log = events(30);
  assert.deepEqual(logEvents(renderLedger(l)), events(30).reverse().map((e) => e.event));
});

test('fold earlier list', () => {
  const region = renderLedger(example(), { eol: '\r\n' });
  const body = spliceLedger('top\r\n', region) + '\r\nmore';
  const out = foldEarlierList(body, '- [ ] #1\r\n- [ ] #2');
  assert.ok(out.includes(`${region}\r\n\r\n<details><summary>Earlier task list</summary>\r\n\r\n- [ ] #1\r\n- [ ] #2\r\n\r\n</details>\r\nmore`));
});

test('STATUS values', () => assert.equal(STATUS.hold, '⏸️'));

// ---- #56: ledger v=2, rows from several repositories ----

const ER = 'example-org/example-repo';
const EL = 'example-org/example-lib';
const LEGEND2 = [{ abbr: 'er', repo: ER, source: true }, { abbr: 'el', repo: EL }];
const row2 = (n, repo, issue, over = {}) => ({ n, repo, ...row(n, issue, over) });
const example2 = () => ({
  version: 2,
  header: { coordinator: 'er-i40c', alias: 'A1', loop: 'running', cap: 4, merge: 'auto', changed: '2026-11-30 10:12 UTC', waiting: 1 },
  authorization: `Owner authorization (2026-11-30 09:58 UTC, coordinator session \`er-i40c\`, owner's invocation \`/dev-batch init src=40\`): for every task in this ledger in ${ER} and ${EL}, refine the issue.`,
  repos: LEGEND2,
  rows: [
    row2(1, ER, 7, { title: 'Export', status: 'merged', pr: 12, head: '4f2a9c1', session: 'er-pr12m' }),
    row2(2, EL, 7, { title: 'Export too', deps: [`${ER}#7`], batch: 2, status: 'reviewing', pr: 12, head: '9b0e7d3', session: 'el-pr12', next: 'round 2 of 10' }),
    row2(3, EL, 9, { title: 'Import', deps: [`${ER}#7`, `${EL}#7`], batch: 3, status: 'queued' }),
  ],
  log: [{ time: '11-30 10:05', event: `${EL}#7 review round 1: 3 findings` }],
});

test('v=2 round trip: legend, qualified Task and Deps cells, er#7 and el#7 stay two rows (#56 AC1.a)', () => {
  const text = renderLedger(example2(), { eol: '\n' });
  assert.match(text, /^<!-- dev-batch:ledger v=2 -->\n### Batch ledger\n\nCoordinator: A1 · `er-i40c` · 🟢 running · cap 4 workers · merge auto · changed 2026-11-30 10:12 UTC\nOwner authorization/);
  assert.match(text, /\nRoll call: 3 tasks · ✅ 1 · 🔄 1 · 🆕 1 · ❗ 1 events waiting\nRepositories: er example-org\/example-repo \(source\) · el example-org\/example-lib\n\n/);
  assert.match(text, /\| 3 \| example-org\/example-lib#9 Import \| example-org\/example-repo#7, example-org\/example-lib#7 \| B3 \| 🆕 \|/);
  const { ledger, problems } = parseLedger(text);
  assert.deepEqual(problems, []);
  assert.deepEqual(ledger, example2());
  assert.equal(renderLedger(ledger, { eol: '\n' }), text);
  assert.deepEqual(ledger.rows.map((r) => `${r.repo}#${r.issue}`), [`${ER}#7`, `${EL}#7`, `${EL}#9`]);
});

test('v=2 Task and Deps cells: owner/repo#N, an issue URL and a bare #N read back as owner/repo#N (#56 AC1.b)', () => {
  const text = renderLedger(example2(), { eol: '\n' })
    .replace(`| 2 | ${EL}#7 Export too | ${ER}#7 |`, `| 2 | https://github.com/${EL}/issues/7 Export too | #7 |`)
    .replace(`| 3 | ${EL}#9 Import | ${ER}#7, ${EL}#7 |`, `| 3 | ${EL.toUpperCase()}#9 Import | https://github.com/${ER}/issues/7#issuecomment-1, ${EL}#7 |`);
  const { ledger, problems } = parseLedger(text);
  assert.deepEqual(problems, []);
  assert.deepEqual(ledger.rows, example2().rows);
  assert.equal(renderLedger(ledger, { eol: '\n' }), renderLedger(example2(), { eol: '\n' }));
});

test('v=2 unreadable cells: a repository absent from the legend, a pull request or discussion URL keep the previous row (#56 AC1.b)', () => {
  const previous = example2();
  const text = renderLedger(previous, { eol: '\n' });
  for (const [from, to, reason] of [
    [`| 2 | ${EL}#7 Export too |`, '| 2 | example-org/other-repo#7 Export too |', 'unreadable task cell'],
    [`| 2 | ${EL}#7 Export too |`, `| 2 | https://github.com/${EL}/pull/7 Export too |`, 'unreadable task cell'],
    [`| 2 | ${EL}#7 Export too |`, `| 2 | https://github.com/${EL}/discussions/7 Export too |`, 'unreadable task cell'],
    [`| 3 | ${EL}#9 Import | ${ER}#7, ${EL}#7 |`, `| 3 | ${EL}#9 Import | example-org/other-repo#7 |`, 'unreadable deps cell'],
    [`| 3 | ${EL}#9 Import | ${ER}#7, ${EL}#7 |`, `| 3 | ${EL}#9 Import | https://github.com/${ER}/pull/7 |`, 'unreadable deps cell'],
  ]) {
    const { ledger, problems } = parseLedger(text.replace(from, to), { previous });
    assert.deepEqual(problems, [{ row: Number(from.slice(2, 3)), reason }], to);
    assert.deepEqual(ledger.rows, previous.rows, to);
  }
});

test('v=2 owner edits are keyed by repository and issue: an edit of el#7 changes nothing of er#7 (#56 AC1.c)', () => {
  const was = example2();
  was.rows[0] = { ...was.rows[0], status: 'owner', pr: null, head: null, session: 'er-i7r' };
  was.rows.push(row2(4, EL, 11, { status: 'hold' }), row2(5, ER, 11, { status: 'blocked' }));
  const now = structuredClone(was);
  Object.assign(now.rows.find((r) => r.repo === EL && r.issue === 7), { deps: [], batch: 5, status: 'hold' });
  now.rows.find((r) => r.repo === EL && r.issue === 11).status = 'queued'; // release
  now.rows.find((r) => r.repo === ER && r.issue === 11).status = 'queued'; // answered
  now.rows = now.rows.filter((r) => !(r.repo === EL && r.issue === 9)); // deleted
  now.rows.reverse();
  const edits = ownerEdits(was, parseLedger(renderLedger(now, { eol: '\n' }), { previous: was }).ledger);
  assert.deepEqual(edits, [
    { type: 'deleted', repo: EL, issue: 9 },
    { type: 'order', value: [`${ER}#11`, `${EL}#11`, `${EL}#7`, `${ER}#7`] },
    { type: 'deps', repo: EL, issue: 7, value: [] },
    { type: 'batch', repo: EL, issue: 7, value: 5 },
    { type: 'hold', repo: EL, issue: 7 },
    { type: 'release', repo: EL, issue: 11 },
    { type: 'answered', repo: ER, issue: 11 },
  ]);
  assert.ok(edits.every((e) => e.type === 'order' || !(e.repo === ER && e.issue === 7)));
});

// ---- #56 AC5 (D12): the owner's extra columns ----

// `Owner` between Task and Deps and, unless notes=false, `Notes` after Next; row 1's Notes cell holds an escaped pipe.
function withExtras(text, { notes = true } = {}) {
  return text.split('\n').map((l) => {
    if (!l.startsWith('| ') || l.startsWith('| Time') || /^\| \d+-\d+ /.test(l)) return l;
    const c = l.slice(2, -2).split(/ (?<!\\)\| /);
    if (c[0] === '#') return `| ${[c[0], c[1], 'Owner', ...c.slice(2), ...(notes ? ['Notes'] : [])].join(' | ')} |`;
    const n = Number(c[0]);
    return `| ${[c[0], c[1], n === 2 ? 'a-reviewer' : '—', ...c.slice(2), ...(notes ? [n === 1 ? 'see a \\| b' : `note ${n}`] : [])].join(' | ')} |`;
  }).join('\n').replace('|---|---|---|---|---|---|---|---|', `|---|---|---|---|---|---|---|---|---|${notes ? '---|' : ''}`);
}

test('extra columns round-trip byte-identically in v=1 and v=2, and the fixed cells read as without them (#56 AC5.a)', () => {
  for (const plain of [renderLedger(example(), { eol: '\n' }), renderLedger(example2(), { eol: '\n' })]) {
    const text = withExtras(plain);
    assert.ok(text.includes('\n| # | Task | Owner | Deps | Batch | Status | PR · head | Session | Next | Notes |\n|---|---|---|---|---|---|---|---|---|---|\n'));
    assert.ok(text.includes('| see a \\| b |'));
    const { ledger, problems } = parseLedger(text);
    assert.deepEqual(problems, []);
    assert.equal(renderLedger(ledger, { eol: '\n' }), text);
    assert.deepEqual(ledger.columns, ['#', 'Task', 'Owner', 'Deps', 'Batch', 'Status', 'PR · head', 'Session', 'Next', 'Notes']);
    assert.deepEqual(ledger.rows.map((r) => r.extra), [{ Owner: '—', Notes: 'see a | b' }, { Owner: 'a-reviewer', Notes: 'note 2' }, { Owner: '—', Notes: 'note 3' }]);
    const { columns, ...rest } = ledger;
    assert.deepEqual({ ...rest, rows: rest.rows.map(({ extra, raw, ...r }) => r) }, parseLedger(plain).ledger);
    // Padding, a tab and a cell without spaces are the owner's bytes too (#56 F005).
    const padded = text.replace('| a-reviewer |', '|   a-reviewer |').replace('| see a \\| b |', '|  see a \\| b\t|').replace('| note 3 |', '|note 3|');
    assert.equal(renderLedger(parseLedger(padded).ledger, { eol: '\n' }), padded);
    const open = parseLedger(padded.replace('| note 2 |', '|  note 2 \t')); // no trailing pipe: the last cell keeps its padding
    assert.deepEqual(open.problems, []);
    assert.equal(renderLedger(open.ledger, { eol: '\n' }), padded.replace('| note 2 |', '|  note 2 \t|'));
  }
});

test('refused header shapes (#56 AC5.e)', () => {
  const text = withExtras(renderLedger(example(), { eol: '\n' }));
  const header = '| # | Task | Owner | Deps | Batch | Status | PR · head | Session | Next | Notes |';
  for (const [shape, refused] of [
    ['| # | Task |  | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'has a column with no name'],
    ['| # | Task | Notes | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'names the extra column "Notes" twice'],
    ['| # | Task | Owner | Deps | Size | Status | PR · head | Session | Next | Notes |', 'lacks the fixed column "Batch"'],
    ['| # | Task | Deps | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'names the fixed column "Deps" twice'],
    ['| # | Task | Owner | Deps | Status | Batch | PR · head | Session | Next | Notes |', 'puts "Status" before "Batch"'],
    ['| Row | Task | Owner | Deps | Batch | Status | PR · head | Session | Next | Notes |', 'lacks the fixed column "#"'], // not read as a row
    ['', 'lacks the fixed column "#"'], // no header row: the first row is not read by the template's positions
  ]) assert.equal(parseLedger(text.replace(header, shape)).refused, refused, shape);
  assert.equal(parseLedger(noTable(text)).refused, 'is missing'); // no task table at all, not every row deleted (F003)
  assert.equal(parseLedger(text).refused, undefined);
});

test('with an extra column after Next a row of another cell count is unreadable; without one Next takes the rest (#56 AC5.e)', () => {
  const previous = parseLedger(withExtras(renderLedger(example(), { eol: '\n' }))).ledger;
  const text = renderLedger(previous, { eol: '\n' });
  for (const changed of [text.replace('| note 2 |', '| note 2 | stray |'), text.replace('| round 2 of 10 | note 2 |', '| round 2 of 10 |')]) {
    const { ledger, problems } = parseLedger(changed, { previous });
    assert.equal(problems.length, 1);
    assert.equal(problems[0].row, 2);
    assert.match(problems[0].reason, /cells where the header has 10/);
    assert.deepEqual(ledger.rows[1], previous.rows[1]);
    assert.equal(renderLedger(ledger, { eol: '\n' }), text); // written back as the previous row
  }
  const ownerOnly = withExtras(renderLedger(example(), { eol: '\n' }), { notes: false });
  const { ledger, problems } = parseLedger(ownerOnly.replace('| round 2 of 10 |', '| round 2 of 10 | and more |'));
  assert.deepEqual(problems, []);
  assert.equal(ledger.rows[1].next, 'round 2 of 10 | and more');
  assert.deepEqual(ledger.rows[1].extra, { Owner: 'a-reviewer' });
});

// ---- #100: the Log runs newest first ----

test('the Log renders newest first under its marker line: e35 at the top down to e6, e3 e2 e1, or no rows, in v=1 and v=2 (#100 AC5.a)', () => {
  for (const make of [example, example2]) {
    const l = make();
    l.log = events(35);
    const text = renderLedger(l);
    assert.ok(text.includes(`\n\n${LOG_LINE}\n\n| Time (UTC) | Event |\n|---|---|\n| 11-18 10:35 | e35 |\n`));
    assert.ok(text.endsWith('\n| 11-18 10:06 | e6 |\n\n</details>\n<!-- /dev-batch:ledger -->'));
    l.log = events(3);
    assert.deepEqual(logEvents(renderLedger(l)), ['e3', 'e2', 'e1']);
    l.log = [];
    assert.ok(renderLedger(l).endsWith(`\n\n${LOG_LINE}\n\n| Time (UTC) | Event |\n|---|---|\n\n</details>\n<!-- /dev-batch:ledger -->`));
  }
});

test('a Log rendered newest first reads back oldest first and renders the same text, with 0, 1, 3 and 30 rows (#100 AC5.b)', () => {
  for (const make of [example, example2]) {
    for (const n of [0, 1, 3, 30]) {
      const l = { ...make(), log: events(n) };
      const text = renderLedger(l);
      const { ledger } = parseLedger(text);
      assert.deepEqual(ledger.log, l.log);
      assert.equal(renderLedger(ledger), text);
    }
  }
});

test('a marked Log and a descending legacy Log read newest first (#100 AC5.c)', () => {
  const text = renderLedger({ ...example(), log: events(3) }); // e3, e2, e1 from the top
  const read = (t) => parseLedger(t).ledger.log.map((e) => e.event);
  assert.deepEqual(read(text), ['e1', 'e2', 'e3']);
  assert.deepEqual(read(text.replace(LOG_LINE, '<details open><summary>Log, newest first</summary>')), ['e1', 'e2', 'e3']);
  // A hand-written v=1 Log carries its order in its timestamps.
  assert.deepEqual(read(text.replace(LOG_LINE, '<details><summary>Log</summary>')), ['e1', 'e2', 'e3']);
  assert.deepEqual(read(text.replace(LOG_LINE, '<details><summary>Events</summary>')), ['e3', 'e2', 'e1']);
});

test('another fold before, inside or after a Log of 30 rows leaves its order, so the next row drops the oldest, in v=1 and v=2 (#100 AC5.c, F001)', () => {
  const notes = '<details><summary>Notes</summary>\n\nThe owner\'s notes, prose only.\n\n</details>';
  const oneLine = '<details><summary>Notes</summary>The owner\'s note.</details>';
  for (const make of [example, example2]) {
    const text = renderLedger({ ...make(), log: events(30) }); // e30 … e1 from the top
    const after = text.replace('</details>\n<!-- /dev-batch:ledger -->', `</details>\n${notes}\n<!-- /dev-batch:ledger -->`);
    const before = text.replace(`\n${LOG_LINE}\n`, `\n${notes}\n\n${LOG_LINE}\n`);
    const inside = text.replace(`\n${LOG_LINE}\n`, `\n${LOG_LINE}\n\n${notes}\n`); // nested, closed before the first row
    const insideOneLine = text.replace(`\n${LOG_LINE}\n`, `\n${LOG_LINE}\n\n${oneLine}\n`);
    const insideIndented = text.replace(`\n${LOG_LINE}\n`, `\n${LOG_LINE}\n\n  ${notes}\n`); // its opener indented, its close not
    const insideCloseAfterProse = text.replace(`\n${LOG_LINE}\n`, `\n${LOG_LINE}\n\n${notes.replace('\n\n</details>', ' </details>')}\n`);
    for (const t of [after, before, inside, insideOneLine, insideIndented, insideCloseAfterProse]) {
      assert.notEqual(t, text);
      const { ledger } = parseLedger(t);
      assert.deepEqual(ledger.log.map((e) => e.event), events(30).map((e) => e.event));
      ledger.log.push({ time: '11-18 11:00', event: 'new' });
      assert.deepEqual(logEvents(renderLedger(ledger)), ['new', ...events(30).slice(1).reverse().map((e) => e.event)]);
    }
  }
});

test('imported descending Log entries survive two rewrites in the active and Earlier log folds', () => {
  for (const n of [25, 35]) {
    const entries = events(n).reverse().map(({ time, event }) => `| ${time} | ${event.toUpperCase()} |`);
    let text = renderLedger(example()).replace(LOG_LINE, '<details><summary>Log</summary>')
      .replace('| 11-18 10:05 | #42 review round 1: 3 findings |', entries.join('\n'));
    for (let i = 0; i < 2; i++) {
      text = renderLedger(parseLedger(text).ledger);
      const [active, earlier = ''] = text.split('<details><summary>Earlier log</summary>');
      const eventLines = (fold) => fold.split('\n').filter((line) => / \| E\d+ \|$/.test(line));
      assert.deepEqual(eventLines(active), entries.slice(0, 30));
      assert.deepEqual(eventLines(earlier), entries.slice(30));
    }
  }
});

test('#127 AC-3 case 1: the Status cell carries the hold and the roll call counts progress once', () => {
  const ledger = example();
  ledger.rows = [
    row(1, 41, { status: 'reviewing', held: true, pr: 50 }),
    row(2, 42, { status: 'owner', held: true, pr: 51 }),
    row(3, 43, { status: 'merging', held: true, pr: 52 }),
    row(4, 44, { status: 'hold' }),
  ];
  const lines = renderLedger(ledger).split('\n');
  const cells = lines.filter((line) => /^\| \d+ \|/.test(line)).map((line) => line.split('|')[5]);
  assert.deepEqual(cells, [' 🔄 ⏸️ ', ' 👤 ⏸️ ', ' 🔀 ⏸️ ', ' ⏸️ ']);
  assert.equal(lines.find((line) => line.startsWith('Roll call:')), 'Roll call: 4 tasks · 🔀 1 · 🔄 1 · 👤 1 · ⏸️ 1 · ❗ 0 events waiting');
});

test('#127 AC-3 case 2: held Status cells parse and render canonically in both ledger versions', () => {
  for (const ledger of [example(), example2()]) {
    ledger.rows = [ledger.version === 2 ? row2(1, LEGEND2[1].repo, 41) : row(1, 41)];
    const text = renderLedger(ledger);
    for (const [cell, status, held, canonical] of [
      ['🔄 ⏸️', 'reviewing', true, '🔄 ⏸️'],
      ['🔄  ⏸️', 'reviewing', true, '🔄 ⏸️'],
      ['🔄⏸️', 'reviewing', true, '🔄 ⏸️'],
      ['👤 ⏸️', 'owner', true, '👤 ⏸️'],
      ['🔀 ⏸️', 'merging', true, '🔀 ⏸️'],
      ['⏸️', 'hold', undefined, '⏸️'],
    ]) {
      const parsed = parseLedger(text.replace('| 🆕 |', `| ${cell} |`));
      assert.deepEqual(parsed.problems, [], cell);
      const [r] = parsed.ledger.rows;
      assert.deepEqual([r.status, r.held], [status, held], cell);
      assert.equal(Object.hasOwn(r, 'held'), held === true, cell);
      const rendered = renderLedger(parsed.ledger);
      assert.equal(rendered.split('\n').find((line) => line.startsWith('| 1 |')).split('|')[5], ` ${canonical} `, cell);
      const again = parseLedger(rendered);
      assert.deepEqual(again.problems, [], cell);
      assert.equal(renderLedger(again.ledger), rendered, cell);
    }
  }
});

test('#127 AC-3 case 3: an unreadable Status keeps the previous progress and hold', () => {
  const text = renderLedger({ ...example(), rows: [row(1, 41, { pr: 50 })] });
  const { ledger: previous } = parseLedger(text.replace('| 🆕 |', '| 🔄  ⏸️ |'));
  for (const cell of ['⏸️ 🔄', '✅ ⏸️', '🆕 ⏸️', '🔄 🔀', '⏸️ ⏸️', '⛔ ⏸️', '🛠️ ⏸️', '🔄 ⏸️ x', '⛔ 🔄 ⏸️']) {
    const { ledger, problems } = parseLedger(text.replace('| 🆕 |', `| ${cell} |`), { previous });
    assert.equal(problems.length, 1, cell);
    assert.equal(problems[0].row, 1, cell);
    assert.match(problems[0].reason, /^unknown status/, cell);
    assert.deepEqual([ledger.rows[0].status, ledger.rows[0].held], ['reviewing', true], cell);
  }
});

test('#127 AC-3 case 4: owner edits distinguish releasing a hold from answering a decision', () => {
  const ledger = (status, held) => ({ authorization: null, rows: [row(1, 41, { status, ...(held && { held: true }) })] });
  for (const [last, current, edit] of [
    [ledger('reviewing', true), ledger('queued'), 'release'],
    [ledger('owner', true), ledger('queued'), 'release'],
    [ledger('reviewing'), ledger('hold'), 'hold'],
    [ledger('reviewing', true), ledger('reviewing'), null],
    [ledger('reviewing', true), ledger('owner', true), null],
    [ledger('hold'), ledger('reviewing', true), null],
    [ledger('hold'), ledger('queued'), 'release'],
    [ledger('owner'), ledger('queued'), 'answered'],
    [ledger('blocked'), ledger('queued'), 'answered'],
  ]) assert.deepEqual(ownerEdits(last, current), edit ? [{ type: edit, issue: 41 }] : []);
});

test('#127 AC-3 case 4: ⏸️ added beside progress holds the row, and other held-to-held changes are no edit', () => {
  const ledger = (status, held) => ({ authorization: null, rows: [row(1, 41, { status, ...(held && { held: true }) })] });
  for (const [last, current, expected] of [
    [ledger('reviewing'), ledger('reviewing', true), [{ type: 'hold', issue: 41 }]],
    [ledger('owner'), ledger('owner', true), [{ type: 'hold', issue: 41 }]],
    [ledger('reviewing', true), ledger('hold'), []],
    [ledger('merging', true), ledger('hold'), []],
  ]) assert.deepEqual(ownerEdits(last, current), expected);
});

// ---- #128: PR · head cells of other repositories ----

const SOURCE20 = '#20 · `abc1234`';
const LIB20 = '[example-org/example-lib#20](https://github.com/example-org/example-lib/issues/20)';
const LIB20_HEAD = LIB20 + ' · `abc1234`';
const LIB21 = '[example-org/example-lib#21](https://github.com/example-org/example-lib/issues/21)';
const SOURCE20_LINK = '[example-org/example-repo#20](https://github.com/example-org/example-repo/issues/20) · `abc1234`';
const example128 = () => ({
  ...example2(),
  rows: [
    row2(1, ER, 7, { status: 'merged', pr: 20, head: 'abc1234' }),
    row2(2, EL, 7, { status: 'merged', pr: 20, head: 'abc1234' }),
    row2(3, EL, 9, { status: 'merged', pr: 21 }),
    row2(4, ER, 11),
    row2(5, EL, 11),
  ],
});
const region128 = () => renderLedger(example128(), { eol: '\n' });
const rowLine = (text, n) => text.split('\n').find((line) => line.startsWith(`| ${n} | `));
const cellsOf = (line) => line.slice(2, -2).split(' | ');
const prCellOf = (text, n) => cellsOf(rowLine(text, n))[5];
function withCells(text, n, edits) {
  const columns = cellsOf(rowLine(text, '#'));
  const line = rowLine(text, n);
  const cells = cellsOf(line);
  for (const [name, value] of Object.entries(edits)) cells[columns.indexOf(name)] = value;
  return text.replace(line, `| ${cells.join(' | ')} |`);
}
const withPrCell = (text, n, cell) => withCells(text, n, { 'PR · head': cell });

function checkUnreadablePr(text, n, cell, options, expectedRows, renderedCell) {
  const { ledger, problems } = parseLedger(withPrCell(text, n, cell), options);
  assert.deepEqual(problems, [{ row: n, reason: `unreadable PR cell: ${cell}` }]);
  assert.deepEqual(ledger.rows, expectedRows);
  assert.equal(prCellOf(renderLedger(ledger), n), renderedCell);
}

test('#128 AC-1 case 1 renders the source PR with its head', () => {
  assert.equal(prCellOf(region128(), 1), SOURCE20);
});

test('#128 AC-1 case 2 links the library PR with its head', () => {
  assert.equal(prCellOf(region128(), 2), LIB20_HEAD);
});

test('#128 AC-1 case 3 links the library PR without a head', () => {
  assert.equal(prCellOf(region128(), 3), LIB21);
});

test('#128 AC-1 case 4 renders a dash for either repository without a PR', () => {
  const text = region128();
  assert.equal(prCellOf(text, 4), '—');
  assert.equal(prCellOf(text, 5), '—');
});

test('#128 AC-2 case 1 round-trips qualified PR cells twice', () => {
  const text = region128();
  const { ledger, problems } = parseLedger(text);
  assert.deepEqual(problems, []);
  assert.deepEqual(ledger, example128());
  const rendered = renderLedger(ledger);
  assert.equal(rendered, text);
  assert.equal(prCellOf(rendered, 2), LIB20_HEAD);
  assert.equal(prCellOf(rendered, 3), LIB21);
  assert.equal(renderLedger(parseLedger(rendered).ledger), text);
});

test('#128 AC-2 case 2 upgrades numeric library PR cells', () => {
  const text = region128();
  const old = withPrCell(withPrCell(text, 2, SOURCE20), 3, '#21');
  const { ledger, problems } = parseLedger(old);
  assert.deepEqual(problems, []);
  assert.deepEqual(ledger.rows.slice(1, 3).map((r) => [r.pr, r.head]), [[20, 'abc1234'], [21, null]]);
  const rendered = renderLedger(ledger);
  assert.equal(prCellOf(rendered, 2), LIB20_HEAD);
  assert.equal(prCellOf(rendered, 3), LIB21);
  assert.equal(rendered, text);
});

test('#128 AC-2 case 3 normalizes hand-edited links to the row\'s own PR', () => {
  for (const [n, cell, pr, head, rendered] of [
    [2, '[example-org/example-lib#20](https://github.com/example-org/example-lib/pull/20) · `abc1234`', 20, 'abc1234', LIB20_HEAD],
    [2, '[EXAMPLE-ORG/Example-Lib#20](https://github.com/example-org/example-lib/issues/20)', 20, null, LIB20],
    [2, '[example-org/example-lib#20](https://github.com/Example-Org/EXAMPLE-LIB/pull/20)', 20, null, LIB20],
    [1, SOURCE20_LINK, 20, 'abc1234', SOURCE20],
  ]) {
    const { ledger, problems } = parseLedger(withPrCell(region128(), n, cell));
    assert.deepEqual(problems, [], cell);
    const row = ledger.rows[n - 1];
    assert.deepEqual([row.pr, row.head], [pr, head], cell);
    assert.equal(prCellOf(renderLedger(ledger), n), rendered, cell);
  }
});

test('#128 AC-2 case 4 reads dashes and empty PR cells in both repositories', () => {
  for (const cell of ['—', '']) {
    const { ledger, problems } = parseLedger(withPrCell(withPrCell(region128(), 4, cell), 5, cell));
    assert.deepEqual(problems, []);
    const rendered = renderLedger(ledger);
    for (const n of [4, 5]) {
      const row = ledger.rows[n - 1];
      assert.deepEqual([row.pr, row.head], [null, null]);
      assert.equal(prCellOf(rendered, n), '—');
    }
  }
});

for (const [label, n, cell] of [
  ['case 1 rejects the source PR on a library row', 2, SOURCE20_LINK],
  ['case 2 rejects the library PR on a source row', 1, LIB20_HEAD],
  ['case 3 rejects a PR outside the legend', 2, '[example-org/other#20](https://github.com/example-org/other/pull/20)'],
  ['case 4 rejects mismatched repositories', 2, '[example-org/example-lib#20](https://github.com/example-org/example-repo/issues/20)'],
  ['case 4 rejects a label of another repository', 2, '[example-org/example-repo#20](https://github.com/example-org/example-lib/issues/20)'],
  ['case 4 rejects mismatched numbers', 2, '[example-org/example-lib#20](https://github.com/example-org/example-lib/issues/21)'],
  ['case 5 rejects plain qualified text', 2, 'example-org/example-repo#20'],
  ['case 5 rejects a path after the PR number', 2, '[example-org/example-lib#20](https://github.com/example-org/example-lib/pull/20/files)'],
  ['rejects text before the link', 2, 'see ' + LIB20],
  ['rejects a link to another host', 2, LIB20.replace('github.com', 'ghe.example.test')],
]) {
  test(`#128 AC-3 ${label}`, () => {
    const expected = example128().rows;
    Object.assign(expected[n - 1], { pr: null, head: null });
    checkUnreadablePr(region128(), n, cell, {}, expected, '—');
  });

  test(`#197 AC-2 keeps the previous PR when #128 ${label}`, () => {
    const text = region128();
    const previous = parseLedger(text).ledger;
    checkUnreadablePr(text, n, cell, { previous }, example128().rows, n === 1 ? SOURCE20 : LIB20_HEAD);
  });
}

test('#128 AC-3 case 6 keeps links in Next and Notes separate from the PR cell', () => {
  const link = '[example-org/example-repo#30](https://github.com/example-org/example-repo/pull/30)';
  const text = withCells(withExtras(region128()), 2, { 'PR · head': SOURCE20, Next: link, Notes: link });
  const { ledger, problems } = parseLedger(text);
  assert.deepEqual(problems, []);
  const row = ledger.rows[1];
  assert.deepEqual([row.pr, row.head, row.next], [20, 'abc1234', link]);
  assert.equal(row.raw.Notes, ` ${link} `);
  const rendered = renderLedger(ledger);
  assert.ok(rowLine(rendered, 2).endsWith(` ${link} |`));
  assert.equal(parseLedger(rendered).ledger.rows[1].raw.Notes, row.raw.Notes);
});

// ---- #197: a PR cell belongs to the task, including in a v=1 ledger ----

const source147 = '#147 · `c5fd623`';
const link147 = `[#147](https://github.com/${ER}/pull/147)`;
const foreign147 = '[#147](https://github.com/example-org/other/pull/147)';
const v1Text = withPrCell(renderLedger(example()), 2, source147);
const v2Text = region128();
const escapedHeadWithProgress = ' · `a\\|b` · round 2/10 · max reopens 1';

for (const [label, text, n, cell, pr, head, renderedCell] of [
  ['v=1 pull link with head', v1Text, 2, link147 + ' · `c5fd623`', 147, 'c5fd623', source147],
  ['v=1 issue link without head', v1Text, 2, `[#147](https://github.com/${ER}/issues/147)`, 147, null, '#147'],
  ['v=1 mixed-case destination', v1Text, 2, '[#147](https://github.com/Example-Org/Example-Repo/pull/147) · `c5fd623`', 147, 'c5fd623', source147],
  ['v=1 qualified label (#128 AC-3 case 7)', v1Text, 2, `[${ER}#147](https://github.com/${ER}/pull/147)`, 147, null, '#147'],
  ['v=2 library pull link', v2Text, 2, `[#20](https://github.com/${EL}/pull/20) · \`abc1234\``, 20, 'abc1234', LIB20_HEAD],
  ['v=2 source issue link', v2Text, 1, `[#20](https://github.com/${ER}/issues/20)`, 20, null, '#20'],
  ['v=1 dash', v1Text, 2, '—', null, null, '—'],
  ['v=1 empty cell', v1Text, 2, '', null, null, '—'],
  ['v=1 bare number', v1Text, 2, '#147', 147, null, '#147'],
  ['v=1 bare number with head', v1Text, 2, source147, 147, 'c5fd623', source147],
  ['v=1 bare number with an escaped pipe in the head', v1Text, 2, '#147' + escapedHeadWithProgress, 147, 'a|b', '#147' + escapedHeadWithProgress],
  ['v=2 library link with an escaped pipe in the head', v2Text, 2, LIB20 + escapedHeadWithProgress, 20, 'a|b', LIB20 + escapedHeadWithProgress],
]) {
  test(`#197 readable PR cell: ${label}`, () => {
    const { ledger, problems } = parseLedger(withPrCell(text, n, cell), { repo: ER });
    assert.deepEqual(problems, []);
    const row = ledger.rows[n - 1];
    assert.deepEqual([row.pr, row.head], [pr, head]);
    const rendered = renderLedger(ledger);
    assert.equal(prCellOf(rendered, n), renderedCell);
    assert.equal(renderLedger(parseLedger(rendered, { repo: ER }).ledger), rendered);
  });
}

for (const [form, cellFor] of [
  ['bare', (digits) => `#${digits}`],
  ['linked', (digits) => `[#${digits}](https://github.com/${ER}/pull/${digits})`],
]) {
  test(`#197 ${form} PR number preserves safe integers and reports overflow`, () => {
    const options = { repo: ER };
    const previous = parseLedger(v1Text, options).ledger;
    const cleared = parseLedger(withPrCell(v1Text, 2, '—'), options).ledger;
    for (const pr of [0, Number.MAX_SAFE_INTEGER]) {
      const { ledger, problems } = parseLedger(withPrCell(v1Text, 2, cellFor(pr)), options);
      assert.deepEqual(problems, []);
      assert.equal(ledger.rows[1].pr, pr);
      assert.equal(prCellOf(renderLedger(ledger), 2), `#${pr}`);
    }
    for (const digits of ['9007199254740992', '1000000000000000000000']) {
      const cell = cellFor(digits);
      checkUnreadablePr(v1Text, 2, cell, { ...options, previous }, previous.rows, source147);
      checkUnreadablePr(v1Text, 2, cell, options, cleared.rows, '—');
    }
  });
}

for (const cell of [
  foreign147,
  `[#147](https://github.com/${ER}/pull/148)`,
  `[${EL}#147](https://github.com/${ER}/pull/147)`,
  'see #147',
  LIB20, // #128 AC-3 case 7: a qualified library link on a v=1 source row
]) {
  test(`#197 AC-2 reports unreadable v=1 PR cell ${cell} with and without a previous copy`, () => {
    const previous = parseLedger(v1Text, { repo: ER }).ledger;
    const expected = example().rows;
    Object.assign(expected[1], { pr: 147, head: 'c5fd623' });
    checkUnreadablePr(v1Text, 2, cell, { repo: ER, previous }, expected, source147);
    Object.assign(expected[1], { pr: null, head: null });
    checkUnreadablePr(v1Text, 2, cell, { repo: ER }, expected, '—');
  });
}

test('#197 AC-2 matches the previous PR by task when rows move and other cells change', () => {
  const previous = parseLedger(v1Text, { repo: ER }).ledger;
  const moved = structuredClone(previous);
  const [first, second] = moved.rows;
  moved.rows.splice(0, 2, { ...second, n: 1, next: 'new note' }, { ...first, n: 2 });
  checkUnreadablePr(renderLedger(moved), 1, foreign147, { repo: ER, previous }, moved.rows, source147);
});

test('#197 AC-2 uses a dash when the previous copy lacks the PR or the task', () => {
  const cleared = parseLedger(withPrCell(v1Text, 2, '—'), { repo: ER }).ledger;
  const missing = { ...cleared, rows: cleared.rows.filter((r) => r.issue !== 42) };
  for (const previous of [cleared, missing]) {
    checkUnreadablePr(v1Text, 2, foreign147, { repo: ER, previous }, cleared.rows, '—');
  }
});

test('#197 AC-2 distinguishes the same issue number in two repositories', () => {
  const text = withPrCell(v2Text, 1, '#99');
  const previous = parseLedger(text).ledger;
  checkUnreadablePr(text, 2, SOURCE20_LINK, { previous }, previous.rows, LIB20_HEAD);
});

test('#197 a v=1 PR link requires the source repository', () => {
  const expected = example().rows;
  Object.assign(expected[1], { pr: null, head: null });
  checkUnreadablePr(v1Text, 2, link147, {}, expected, '—');
});

test('#202 D6 finds hand-written coordinator lines and Batch ledger headings only outside the region', () => {
  const region = renderLedger({ ...example(), summary: ['Active coordinator: Claude · session ex-i40c · Claude account A1'] })
    .replace('### Batch ledger', '### Batch ledger\nCoordinator: inside · **Coordinator:** inside');
  const outside = ['**Coordinator:** old-lead', '   Coordinator: three spaces', '# Batch ledger', '###### Batch ledger ##',
    '```', 'Coordinator: in a code block', '```',
    '    Coordinator: four spaces', '####### Batch ledger', '### Batch ledger notes', '> Coordinator: quoted', 'The Coordinator: inline'];
  for (const eol of ['\n', '\r\n']) {
    const body = ['Intro.', ...outside.slice(0, 4), region, ...outside.slice(4)].join('\n').replaceAll('\n', eol);
    const after = region.split('\n').length + 5;
    assert.deepEqual(handWrittenLines(body, findRegion(body)), [2, 3, 4, 5, after + 2], eol);
    const alone = region.replaceAll('\n', eol);
    assert.deepEqual(handWrittenLines(alone, findRegion(alone)), []);
  }
});

test('#202 F019, F020: coordinatorHeader edits only the header lines, whatever each line ends with', () => {
  const route = { coordinator: 'er-i40b', alias: null };
  const usage = '- Claude usage cap 80% · review usage cap 70%';
  const summary = ['Active coordinator: Claude · session er-i40b · Claude account A1 · model opus[1m] · effort xhigh',
    '- Refine: native Claude · model CLI default', usage + ' · autocompact 200k · coordinator failover on'];
  const region = renderLedger({ ...example(), summary: ['Active coordinator: Claude · session old-lead · Claude account A2', '- Refine: coordinator (Claude)', '- Implement: Claude', usage] });
  const lines = region.split('\n');
  const at = (prefix) => lines.findIndex((l) => l.startsWith(prefix));
  const mixed = (crlf) => lines.map((l, i) => l + (i === lines.length - 1 ? '' : crlf.includes(i) ? '\r\n' : '\n')).join('');
  const kept = (text) => { const { rows, authorization, log } = parseLedger(text).ledger; return { rows, authorization, log }; };
  for (const text of [region, region.replaceAll('\n', '\r\n'), mixed([at('Active coordinator:') - 1, at('<details>') - 1]), mixed([at('| 2 |')])]) {
    const out = coordinatorHeader(text, route, summary);
    assert.deepEqual(findRegion(out), { start: 0, end: out.length });
    assert.deepEqual(kept(out), kept(text));
    assert.deepEqual(kept(out).rows.length, 3);
    assert.deepEqual(parseLedger(out).ledger.summary, [summary[0], summary[1], '- Implement: Claude', summary[2]]);
    assert.deepEqual(out.match(/<!-- dev-batch:routing .* -->/g), ['<!-- dev-batch:routing locator=er-i40b preferred-account=- -->']);
    assert.equal(out.includes('\r\n'), text.includes('\r\n')); // one ending, the region's, as a tick writes it
    assert.doesNotMatch(out.replaceAll('\r\n', ''), /\r/);
  }
  const note = `<details><summary>Owner note</summary>\n\n${usage}\n\n</details>`;
  // A parsed summary bullet can follow Batch. A copy in the folded log is just text.
  const annotated = region.replace(usage + '\n', '').replace('Owner authorization', usage + '\nOwner authorization')
    .replace('</details>', note + '\n</details>');
  const out = coordinatorHeader(annotated, route, summary);
  assert.ok(out.includes(note));
  assert.ok(parseLedger(out).ledger.summary.includes(summary[2]));
  // F020: a deleted Active coordinator line is not guessed back, so the receipt edit's check refuses it (batch.test.mjs).
  for (const eol of ['\n', '\r\n']) {
    const deleted = region.replace(/^Active coordinator: .*\n/m, '').replaceAll('\n', eol);
    const out = coordinatorHeader(deleted, route, summary);
    assert.equal(parseLedger(out).ledger.summary, undefined);
    assert.doesNotMatch(out, /^Active coordinator:/m);
    assert.deepEqual(kept(out), kept(deleted));
  }
});

test('#202 F020 (round 5): converting a legacy header keeps every field the parser read, however metered is padded', () => {
  const route = { coordinator: 'er-i40b', alias: null };
  const summary = ['Active coordinator: Claude · session er-i40b · Claude account A1', '- Refine: native Claude · model CLI default'];
  const legacy = renderLedger(example()); // Coordinator: A1 · `ex-i40c` · 🟢 running · cap 4 workers · merge auto · changed …
  const fields = ({ loop, cap, merge, changed, waiting, mergeClause }) => ({ loop, cap, merge, changed, waiting, mergeClause });
  for (const metered of ['', ' · metered', ' ·  metered', ' · metered ', ' · \tmetered\t']) {
    const text = legacy.replace(/^Coordinator: A1/m, `Coordinator: A1${metered}`);
    const { header } = parseLedger(text).ledger;
    assert.deepEqual([header.metered ?? false, header.coordinator, header.loop, header.cap], [!!metered, 'ex-i40c', 'running', 4], JSON.stringify(metered));
    const out = parseLedger(coordinatorHeader(text, route, summary)).ledger;
    assert.deepEqual([out.summary, out.header.coordinator, out.header.alias], [summary, 'er-i40b', null], JSON.stringify(metered));
    assert.deepEqual(fields(out.header), fields(header), JSON.stringify(metered));
  }
});
