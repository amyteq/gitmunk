import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { chooseAccount, hasListedWorker, limitCooling, readSnapshot } from './accounts.mjs';
import { tempDir } from './test-helpers.mjs';

const now = Date.parse('2026-11-19T10:00:00Z');
const sec = (ms) => Math.floor(ms / 1000);
const accounts = [{ alias: 'A1', dir: '/a1', loggedIn: true }, { alias: 'A2', dir: '/a2', loggedIn: true }, { alias: 'A3', dir: '/a3', loggedIn: true }];
const snap = (five, seven = 0, fiveResetsAt = now + 3600_000) => ({ at: now, five, seven, fiveResetsAt, sevenResetsAt: now + 86400_000 });
const base = { accounts, usageCap: 80, now, cooling: new Map() };

test('account order ranks eligible subscriptions after the cap and cooling checks', () => {
  const options = { ...base, accounts: [accounts[1], accounts[0]], coordinatorAlias: 'A1', usageCap: 95,
    snapshots: { A2: snap(40, 40), A1: snap(10, 10) } };
  assert.deepEqual(chooseAccount(options), { alias: 'A1' });
  assert.deepEqual(chooseAccount({ ...options, order: 'usage' }), { alias: 'A1' });
  const pool = () => chooseAccount({ ...options, order: 'pool' });
  assert.deepEqual(pool(), { alias: 'A2' });
  const unreadFirst = { ...options, accounts: [accounts[2], ...options.accounts], order: 'pool' };
  assert.deepEqual(chooseAccount(unreadFirst), { alias: 'A2' });
  assert.deepEqual(chooseAccount({ ...unreadFirst, occupied: new Set(['A3']) }), { alias: 'A2' });
  options.snapshots.A2 = snap(40, 95);
  assert.deepEqual(pool(), { alias: 'A1' });
  options.snapshots.A2 = snap(40, 40);
  options.cooling = new Map([['A2', now + 60_000]]);
  assert.deepEqual(pool(), { alias: 'A1' });
  options.cooling.clear();
  options.snapshots.A2 = snap(30, 30);
  assert.deepEqual(pool(), { alias: 'A2' });
});

test('account order preserves review fallbacks when no subscription qualifies', () => {
  const options = { ...base, accounts: [accounts[0], { ...accounts[1], metered: true }],
    usageCap: 95, reviewUsageCap: 70 };
  for (const reading of [snap(95, 10), snap(50, null)]) {
    const choose = order => chooseAccount({ ...options, order, snapshots: { A1: reading } });
    const result = choose('pool');
    assert.deepEqual(result, choose('usage'));
    if (reading.seven === null) assert.equal(result.none, 'review-usage-unknown');
    else assert.equal(result.alias, 'A2');
  }
});

test('review headroom requires both observed windows and preserves existing metered slots', () => {
  const metered = { ...accounts[2], metered: true };
  const pool = [accounts[0], metered];
  const choose = (snapshots, over = {}) => chooseAccount({ ...base, accounts: pool, reviewUsageCap: 70, snapshots, ...over });
  assert.equal(choose({ A1: snap(69, 69) }).alias, 'A1');
  for (const s of [snap(70, 69), snap(69, 70), snap(null, 30), snap(30, null), null]) {
    assert.equal(choose({ A1: s }).alias, undefined);
    assert.equal(choose({ A1: s }, { reviewUsageCap: null }).alias, 'A1');
    assert.equal(choose({ A1: s, A2: snap(69, 69) }, { accounts: [...pool, accounts[1]] }).alias, 'A2');
  }
  assert.equal(choose({ A1: snap(80) }, { accounts: [accounts[0]], reviewUsageCap: 90 }).alias, undefined);
  assert.equal(choose({}, { accounts: [metered] }).alias, 'A3');
  assert.equal(choose({}, { accounts: [metered], occupied: new Set(['A3']) }).alias, undefined);
  assert.equal(choose({}, { accounts: [{ ...metered, listedWorker: true }] }).alias, undefined);
});

test('missing review windows are distinct from a known cap or reset', () => {
  const choose = (pool, snapshots) => chooseAccount({ ...base, accounts: pool, snapshots, reviewUsageCap: 80 });
  const [a1, a2] = accounts;
  for (const missing of [null, snap(null, 30), snap(30, null)]) {
    for (const pool of [[a1], [a1, a2]]) {
      const choice = choose(pool, { A1: missing, A2: snap(80) });
      assert.equal(choice.none, 'review-usage-unknown');
      assert.match(choice.detail, /A1 needs both five-hour and seven-day usage/);
      assert.equal(choice.waitUntil, undefined);
    }
  }
  assert.deepEqual(choose([a1], { A1: snap(80, null) }), { waitUntil: now + 3600_000 });
  assert.deepEqual(choose([a1], { A1: snap(80, 0, null) }), { none: 'all-at-cap' });
});

test("coordinator's account first when below the cap", () => {
  assert.deepEqual(chooseAccount({ ...base, coordinatorAlias: 'A2', snapshots: { A1: snap(10), A2: snap(50), A3: snap(20) } }), { alias: 'A2' });
});
test('otherwise the lowest known below the cap', () => {
  assert.deepEqual(chooseAccount({ ...base, coordinatorAlias: 'A2', snapshots: { A1: snap(30), A2: snap(90), A3: snap(20, 40) } }), { alias: 'A1' });
});
test('an unknown account only when no known one is below the cap, one session at a time', () => {
  const snapshots = { A1: snap(90), A2: snap(85) };
  assert.deepEqual(chooseAccount({ ...base, snapshots }), { alias: 'A3' });
  assert.deepEqual(chooseAccount({ ...base, snapshots: { A1: snap(10) } }), { alias: 'A1' });
  const busy = chooseAccount({ ...base, snapshots, occupied: new Set(['A3']) });
  assert.ok(busy.waitUntil);
});
test('a metered coordinator follows available subscriptions, including when it has an old window', () => {
  const s = { ...base, accounts: [{ ...accounts[0], metered: true }, accounts[1]], coordinatorAlias: 'A1' };
  const snapshots = { A1: snap(1), A2: snap(65) };
  assert.deepEqual(chooseAccount({ ...s, snapshots }), { alias: 'A2' });
  assert.deepEqual(chooseAccount({ ...s, snapshots, cooling: new Map([['A2', now + 1000]]) }), { alias: 'A1' });
  snapshots.A2 = snap(80);
  assert.deepEqual(chooseAccount({ ...s, snapshots }), { alias: 'A1' });
  assert.deepEqual(chooseAccount({ ...s, snapshots, occupied: new Set(['A1']) }), { waitUntil: now + 3600_000 });
});

test('all at cap waits until the earliest resets_at', () => {
  const snapshots = { A1: snap(90, 0, now + 7200_000), A2: snap(85, 0, now + 1800_000), A3: snap(99, 0, now + 3600_000) };
  assert.deepEqual(chooseAccount({ ...base, snapshots }), { waitUntil: now + 1800_000 });
  assert.deepEqual(chooseAccount({ ...base, accounts: [accounts[0]], snapshots: { A1: { ...snap(90), fiveResetsAt: null } } }), { none: 'all-at-cap' });
});
test('a passed reset counts as 0%', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'dev-batch-usage.json'), JSON.stringify({ at: now, five_hour: { used_percentage: 95, resets_at: sec(now) - 10 }, seven_day: { used_percentage: 30, resets_at: sec(now) + 100 } }));
  const s = readSnapshot(dir, now);
  assert.equal(s.five, 0);
  assert.equal(s.seven, 30);
  assert.equal(chooseAccount({ ...base, reviewUsageCap: 70, snapshots: { A1: s } }).alias, 'A1');
  assert.equal(readSnapshot(tempDir(), now), null);
});
test('a cooling or logged-out account is skipped', () => {
  const snapshots = { A1: snap(10), A2: snap(20), A3: snap(30) };
  assert.deepEqual(chooseAccount({ ...base, snapshots, cooling: new Map([['A1', now + 1000]]) }), { alias: 'A2' });
  assert.deepEqual(chooseAccount({ ...base, snapshots, accounts: [{ ...accounts[0], loggedIn: false }, accounts[1]] }), { alias: 'A2' });
  assert.equal(chooseAccount({ ...base, snapshots, cooling: new Map(accounts.map((a) => [a.alias, now + 5000])) }).waitUntil, now + 5000);
});

test('limitCooling parses the stated reset in the named zone', () => {
  assert.equal(limitCooling("You've hit your session limit · resets 4:50pm (UTC)", now), Date.parse('2026-11-19T16:50:00Z'));
  assert.equal(limitCooling("You've hit your session limit · resets 4pm (Europe/Berlin)", now), Date.parse('2026-11-19T15:00:00Z'));
  // 9am Berlin is 08:00Z, already past at 10:00Z, so tomorrow.
  assert.equal(limitCooling("You've hit your 5-hour limit · resets 9am (Europe/Berlin)", now), Date.parse('2026-11-20T08:00:00Z'));
  assert.equal(limitCooling("You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your weekly limit resets Nov 24, 12:30am (UTC)", now), Date.parse('2026-11-24T00:30:00Z'));
  assert.equal(limitCooling("You've hit your weekly limit · resets Nov 1, 9am (UTC)", now), Date.parse('2027-11-01T09:00:00Z'));
});
test('limitCooling falls back to one hour, and ignores other text', () => {
  assert.equal(limitCooling("You've hit your monthly spend limit. /model to switch models.", now), now + 3600_000);
  assert.equal(limitCooling("You've hit your session limit · resets 4pm (Not/AZone)", now), now + 3600_000);
  assert.equal(limitCooling('tests failed', now), null);
});
test('a time-only reset expires relative to its matching limit entry', () => {
  const log = "You've hit your 5-hour limit · resets 8am (Australia/Melbourne)";
  const written = () => Date.parse('2026-12-09T19:36:00Z');
  const reset = Date.parse('2026-12-09T21:00:00Z');
  for (const [time, choice] of [['19:40', { waitUntil: reset }], ['21:00', { alias: 'A1' }], ['21:17', { alias: 'A1' }]]) {
    const now = Date.parse(`2026-12-09T${time}:00Z`);
    const until = limitCooling(log, now, written);
    assert.equal(until, reset);
    assert.deepEqual(chooseAccount({ ...base, accounts: [accounts[0]], now, cooling: new Map([['A1', until]]) }), choice);
  }
});
test('limitCooling takes the last stated reset, and only a limit message in the last 20 lines of the log (I5)', () => {
  const evening = Date.parse('2026-11-19T20:00:00Z');
  const limit = (at) => `You've hit your session limit · resets ${at} (UTC)`;
  assert.equal(limitCooling(`${limit('3pm')}\nresumed\n${limit('9pm')}\n`, evening), Date.parse('2026-11-19T21:00:00Z'));
  // A blocked worker may have resumed since the earlier limit message.
  const later = Array.from({ length: 20 }, (_, i) => `step ${i}`).join('\n');
  assert.equal(limitCooling(`${limit('9pm')}\n${later}\nDo you want to allow this command?\n`, evening), null);
  assert.equal(limitCooling(`${later}\n${limit('9pm')}\n\n`, evening), Date.parse('2026-11-19T21:00:00Z'));
});

test('#291 AC-2.7 a background reviewer does not occupy a batch worker slot', () => {
  const agent = { id: 'abcd1234', name: 'er-pr55r2', state: 'working', cwd: '/w' };
  assert.equal(hasListedWorker([agent], new Set()), false);
  assert.equal(hasListedWorker([{ ...agent, name: 'er-pr55' }], new Set()), true);
});
