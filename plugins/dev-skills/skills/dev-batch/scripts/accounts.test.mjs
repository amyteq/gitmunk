import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { chooseAccount, fullWindowReset, graceStop, limitCooling, readSnapshot } from './accounts.mjs';
import { tempDir } from './test-helpers.mjs';

const now = Date.parse('2026-11-19T10:00:00Z');
const sec = (ms) => Math.floor(ms / 1000);
const accounts = [{ alias: 'A1', dir: '/a1', loggedIn: true }, { alias: 'A2', dir: '/a2', loggedIn: true }, { alias: 'A3', dir: '/a3', loggedIn: true }];
const snap = (five, seven = 0, fiveResetsAt = now + 3600_000) => ({ at: now, five, seven, fiveResetsAt, sevenResetsAt: now + 86400_000 });
const base = { accounts, usageCap: 80, now, cooling: new Map() };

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
test('limitCooling takes the last stated reset, and only a limit message in the last 20 lines of the log (I5)', () => {
  const evening = Date.parse('2026-11-19T20:00:00Z');
  const limit = (at) => `You've hit your session limit · resets ${at} (UTC)`;
  assert.equal(limitCooling(`${limit('3pm')}\nresumed\n${limit('9pm')}\n`, evening), Date.parse('2026-11-19T21:00:00Z'));
  // A blocked session can resume after its reset: an old limit line followed by other work is history, not a limit now.
  const later = Array.from({ length: 20 }, (_, i) => `step ${i}`).join('\n');
  assert.equal(limitCooling(`${limit('9pm')}\n${later}\nDo you want to allow this command?\n`, evening), null);
  assert.equal(limitCooling(`${later}\n${limit('9pm')}\n\n`, evening), Date.parse('2026-11-19T21:00:00Z'));
});

test('graceStop reads a usage-limit grace stop and the reset its turn states from a transcript (#204)', () => {
  const at = Date.parse('2026-11-19T13:45:00Z');
  const jsonl = (...entries) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
  const note = { type: 'user', isMeta: true, usageLimitNote: 'wrap_up', uuid: 'n1', message: { content: '[Usage limit reached; a short grace allowance remains…]' } };
  const said = { type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: "log\nYou've hit your 5-hour limit · resets 2:10am (Australia/Melbourne)" }] }] } };
  const end = { type: 'system', subtype: 'turn_duration' };
  const work = { type: 'assistant', message: { content: [{ type: 'text', text: 'Next step.' }] } };
  assert.deepEqual(graceStop(jsonl(note, said, end), at), { note: 'n1', reset: Date.parse('2026-11-19T15:10:00Z'), idle: at });
  assert.deepEqual(graceStop(`not json\n${jsonl(note, work, end, { type: 'pr-link' })}`, at), { note: 'n1', reset: null, idle: at });
  assert.deepEqual(graceStop(jsonl(said, end, note, end), at), { note: 'n1', reset: null, idle: at }); // a limit line in an earlier turn is history
  assert.equal(graceStop(jsonl(note, said, end, work), at), null);
  assert.equal(graceStop(jsonl(note, said), at), null); // still inside its grace allowance
  assert.equal(graceStop(jsonl(said, end), at), null); // no grace note
  assert.equal(graceStop(jsonl(note, end, { type: 'user', message: { content: 'Go on.' } }, note, said), at), null); // the newest note counts
  assert.equal(graceStop(jsonl({ ...note, isMeta: false }, end), at), null);
});

test('graceStop takes the reset from the whole turn of the newest note, before or after it (#204 F004)', () => {
  const at = Date.parse('2026-11-19T13:45:00Z');
  const jsonl = (...entries) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
  const note = (uuid) => ({ type: 'user', isMeta: true, usageLimitNote: 'wrap_up', uuid, message: { content: '[Usage limit reached…]' } });
  const said = { type: 'user', message: { content: [{ type: 'tool_result', content: "You've hit your 5-hour limit · resets 2:10am (Australia/Melbourne)" }] } };
  const end = { type: 'system', subtype: 'turn_duration' };
  const reset = Date.parse('2026-11-19T15:10:00Z');
  assert.deepEqual(graceStop(jsonl(said, note('n1'), end), at), { note: 'n1', reset, idle: at }); // the turn starts at the transcript start
  assert.deepEqual(graceStop(jsonl(note('n1'), said, note('n2'), end), at), { note: 'n2', reset, idle: at }); // between two notes of one turn
  assert.deepEqual(graceStop(jsonl(end, said, note('n1'), end), at), { note: 'n1', reset, idle: at }); // after the previous turn end
});

test('graceStop needs a suffix of decodable entries and a boolean isMeta; a note without a uuid is known by its line (#204 F005, F009, F010, F013)', () => {
  const at = Date.parse('2026-11-19T13:45:00Z');
  const jsonl = (...entries) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
  const note = { type: 'user', isMeta: true, usageLimitNote: 'wrap_up', uuid: 'n1', message: { content: '[Usage limit reached…]' } };
  const end = { type: 'system', subtype: 'turn_duration' };
  const stop = { note: 'n1', reset: null, idle: at };
  assert.equal(graceStop(`${jsonl(note, end)}{"type":"user","message":{"con`, at), null); // an entry still being written
  assert.equal(graceStop(`${jsonl(note, end)}not json\n${jsonl({ type: 'pr-link' })}`, at), null);
  for (const notEntry of [42, {}, null, [], 'pr-link', { type: 7 }]) assert.equal(graceStop(jsonl(note, end, notEntry), at), null, JSON.stringify(notEntry)); // F013
  assert.deepEqual(graceStop(jsonl(note, end, { type: 'pr-link' }).trimEnd(), at), stop); // a final record needs no newline
  assert.deepEqual(graceStop(jsonl(note, end).replaceAll('\n', '\r\n\r\n  \n'), at), stop); // CRLF and blank lines
  assert.equal(graceStop(jsonl({ ...note, isMeta: 'false' }, end), at), null);
  // F010: without a uuid the note is known by its line in the append-only transcript, blank lines included.
  const { uuid, ...anonymous } = note;
  assert.deepEqual(graceStop(jsonl(anonymous, end), at), { note: 'line 1', reset: null, idle: at });
  assert.deepEqual(graceStop(jsonl({ ...note, uuid: '' }, end), at), { note: 'line 1', reset: null, idle: at });
  assert.deepEqual(graceStop(jsonl({ ...note, uuid: 7 }, end), at), { note: 'line 1', reset: null, idle: at });
  assert.deepEqual(graceStop(jsonl(end, anonymous, end).replaceAll('\n', '\n\n'), at), { note: 'line 3', reset: null, idle: at });
  assert.deepEqual(graceStop(jsonl(note, end, { type: 'user', message: { content: 'Go on.' } }, anonymous, end), at), { note: 'line 4', reset: null, idle: at }); // the newest note counts
});

test('graceStop reads the stated reset after the note\'s timestamp, else after now (#204 F003)', () => {
  const jsonl = (...entries) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
  const note = (timestamp) => ({ type: 'user', isMeta: true, usageLimitNote: 'wrap_up', timestamp, message: { content: '[Usage limit reached…]' } });
  const said = { type: 'user', message: { content: [{ type: 'tool_result', content: "You've hit your 5-hour limit · resets 2:10am (Australia/Melbourne)" }] } };
  const end = { type: 'system', subtype: 'turn_duration' };
  const reset = Date.parse('2026-11-19T15:10:00Z');
  const stamped = jsonl(note('2026-11-19T13:44:10.123Z'), said, end);
  for (const at of ['2026-11-19T13:45:00Z', '2026-11-19T15:10:00Z', '2026-11-21T09:00:00Z']) assert.equal(graceStop(stamped, Date.parse(at)).reset, reset, at); // read again: the same
  const later = Date.parse('2026-11-19T15:10:00Z');
  for (const timestamp of [undefined, 'soon', 2026]) assert.equal(graceStop(jsonl(note(timestamp), said, end), later).reset, Date.parse('2026-11-20T15:10:00Z'), String(timestamp)); // after now
});

test('graceStop: a line that is no entry ends no grace turn and bounds the start of one (#204 F015)', () => {
  const at = Date.parse('2026-11-19T13:45:00Z');
  const jsonl = (...entries) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
  const note = { type: 'user', isMeta: true, usageLimitNote: 'wrap_up', uuid: 'n1', message: { content: '[Usage limit reached…]' } };
  const said = { type: 'user', message: { content: [{ type: 'tool_result', content: "You've hit your 5-hour limit · resets 2:10am (Australia/Melbourne)" }] } };
  const end = { type: 'system', subtype: 'turn_duration' };
  const work = [{ type: 'user', message: { content: 'Go on.' } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'Next step.' }] } }];
  for (const line of ['{"type":"system","subtype":"turn_dur', '42', '{}', 'not json']) {
    assert.equal(graceStop(`${jsonl(note, said)}${line}\n${jsonl(end)}`, at), null, line); // between the note and its turn end
    assert.equal(graceStop(`${jsonl(note, said)}${line}${jsonl(...work, end)}`, at), null, line); // the next entry written on that line
    assert.equal(graceStop(`${jsonl(note, said)}${line}\n${jsonl(...work, end)}`, at), null, line);
    assert.deepEqual(graceStop(`${jsonl(said)}${line}\n${jsonl(note, end)}`, at), { note: 'n1', reset: null, idle: at }, line); // before the note: the turn starts after it
  }
  assert.deepEqual(graceStop(jsonl(said, note, end), at), { note: 'n1', reset: Date.parse('2026-11-19T15:10:00Z'), idle: at }); // control
});

test('graceStop reads the stated reset after a timestamp at the Unix epoch, not after now (#204 F017)', () => {
  const jsonl = (...entries) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
  const note = { type: 'user', isMeta: true, usageLimitNote: 'wrap_up', timestamp: '1970-01-01T00:00:00Z', message: { content: '[Usage limit reached…]' } };
  const said = { type: 'user', message: { content: [{ type: 'tool_result', content: "You've hit your session limit · resets 3:10pm (UTC)" }] } };
  const end = { type: 'system', subtype: 'turn_duration' };
  assert.equal(graceStop(jsonl(note, said, end), Date.parse('2026-11-19T13:45:00Z')).reset, Date.parse('1970-01-01T15:10:00Z'));
});

test('graceStop gives the time its turn ended, at most now (#204 F026)', () => {
  const at = Date.parse('2026-11-19T13:50:00Z');
  const jsonl = (...entries) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
  const note = { type: 'user', isMeta: true, usageLimitNote: 'wrap_up', uuid: 'n1', timestamp: '2026-11-19T13:48:00Z', message: { content: '[Usage limit reached…]' } };
  const end = (timestamp) => ({ type: 'system', subtype: 'turn_duration', timestamp });
  assert.equal(graceStop(jsonl(note, end('2026-11-19T13:49:00Z')), at).idle, Date.parse('2026-11-19T13:49:00Z'));
  for (const timestamp of [undefined, 'soon', 2026, '2026-11-19T13:51:00Z']) assert.equal(graceStop(jsonl(note, end(timestamp)), at).idle, at, String(timestamp)); // none, or after now
});

test('graceStop reads bytes as strict UTF-8 by line: a line that is not UTF-8 is no entry (#204 F015)', () => {
  const at = Date.parse('2026-11-19T13:45:00Z');
  const line = (e) => Buffer.from(`${JSON.stringify(e)}\n`);
  const { uuid, ...anonymous } = { type: 'user', isMeta: true, usageLimitNote: 'wrap_up', uuid: 'n1', message: { content: '[Usage limit reached…]' } };
  const note = line({ ...anonymous, uuid });
  const said = line({ type: 'user', message: { content: [{ type: 'tool_result', content: "You've hit your 5-hour limit · resets 2:10am (Australia/Melbourne)" }] } });
  const end = line({ type: 'system', subtype: 'turn_duration' });
  const entry = (type, text) => Buffer.concat([Buffer.from(`{"type":"${type}","text":"a `), text, Buffer.from(' b"}\n')]); // complete JSON around `text`
  const stop = { note: 'n1', reset: null, idle: at }, reset = Date.parse('2026-11-19T15:10:00Z');
  for (const bad of [[0xff], [0xe2, 0x80], [0xed, 0xa0, 0x80]].map((b) => Buffer.from(b))) { // an invalid byte, an incomplete character, a surrogate
    assert.equal(graceStop(Buffer.concat([note, entry('assistant', bad), end]), at), null, bad.toString('hex')); // between the note and its turn end
    assert.equal(graceStop(Buffer.concat([note, end, entry('pr-link', bad)]), at), null, bad.toString('hex')); // after it
    assert.deepEqual(graceStop(Buffer.concat([said, entry('assistant', bad), note, end]), at), stop, bad.toString('hex')); // before the note: the turn starts after it
    assert.equal(graceStop(Buffer.concat([said, entry('assistant', bad), line(anonymous), end]), at).note, 'line 3', bad.toString('hex')); // line numbers stay
  }
  const valid = Buffer.from('…'); // controls: the same lines in UTF-8
  assert.deepEqual(graceStop(Buffer.concat([note, entry('assistant', valid), end]), at), stop);
  assert.deepEqual(graceStop(Buffer.concat([note, end, entry('pr-link', valid)]), at), stop);
  assert.deepEqual(graceStop(Buffer.concat([said, entry('assistant', valid), note, end]), at), { ...stop, reset });
  assert.deepEqual(graceStop(Buffer.concat([note, said, end]), at), graceStop(Buffer.concat([note, said, end]).toString(), at));
});

test('fullWindowReset is the latest future reset of a window at 100% (#204)', () => {
  assert.equal(fullWindowReset(snap(100, 100), now), now + 86400_000);
  assert.equal(fullWindowReset(snap(100, 99), now), now + 3600_000);
  assert.equal(fullWindowReset(snap(100, 0, now), now), 0); // the reset is not in the future
  assert.equal(fullWindowReset(null, now), 0);
});
