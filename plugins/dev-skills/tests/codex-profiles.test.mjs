import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as profiles from '../scripts/codex-profiles.mjs';

const now = Date.UTC(2026, 0, 1);
const reset = now + 7200000;
const subs = [{ name: 'chatgpt', metered: false }];
const routes = [{ name: 'azure', metered: true }, ...subs];
const reading = (first, second) => ({ at: new Date(now).toISOString(), windows: [
  { name: 'primary', usedPercent: first, resetsAt: reset / 1000 },
  { name: 'secondary', usedPercent: second, resetsAt: (reset + 1000) / 1000 }], rateLimitReachedType: null });
const choose = (list, usage, cooling = {}) => profiles.chooseProfile(list, 70, usage, cooling, now);

test('a subscription has priority until any window reaches the cap or the login reports a limit', () => {
  assert.deepEqual(choose(routes, reading(65, 65)), { profile: 'chatgpt', reason: 'under-cap' });
  for (const usage of [reading(75, 65), reading(65, 70), { ...reading(5, 5), rateLimitReachedType: 'weekly' }])
    assert.deepEqual(choose(routes, usage), { profile: 'azure', reason: 'metered' });
  assert.deepEqual(choose(routes, { error: 'timeout' }), { profile: 'chatgpt', reason: 'no-reading' });
  assert.equal(choose(routes, { error: 'timeout' }, { chatgpt: reset }).profile, 'azure');
  assert.equal(choose(routes, reading(65, 65), { chatgpt: now }).profile, 'chatgpt');
});

test('the first possible launch satisfies both profile cooling and every exceeded window', () => {
  assert.deepEqual(choose(subs, reading(70, 80), { chatgpt: reset - 1 }), { waitUntil: reset + 1000 });
  assert.deepEqual(choose(routes, reading(80, 10), { azure: reset - 123 }), { waitUntil: reset - 123 });
  const metered = [...routes.slice(0, 1), { name: 'azure2', metered: true }];
  assert.equal(choose(metered, null, { azure: reset }).profile, 'azure2');
});

test('invalid choice inputs identify the value that prevents selection', () => {
  assert.throws(() => choose([], null), /profile list/);
  assert.throws(() => choose([{ name: 'chatgpt' }], null), /profile list/);
  assert.throws(() => choose(routes, {}), /reading/);
  assert.throws(() => choose(routes, { ...reading(65, 65), error: 'timeout' }), /reading/);
  assert.throws(() => choose(routes, { ...reading(65, 65), rateLimitReachedType: { type: 'weekly' } }), /reading/);
  assert.throws(() => choose(routes, null, { chatgpt: 'tomorrow' }), /cooling/);
  assert.throws(() => profiles.chooseProfile(routes, 101, null, {}, now), /codex_usage_cap/);
});

test('only a subscription uses the login limit or its latest exceeded reset for cooling', () => {
  const usage = { ...reading(95, 80), rateLimitReachedType: 'weekly' };
  assert.equal(profiles.coolUntil(false, false, usage, 70, now), reset + 1000);
  assert.equal(profiles.coolUntil(false, false, reading(100, 80), 70, now), null);
  for (const sign of ["You've hit your usage limit.", 'HTTP 429', 'unexpected status 429 Too Many Requests', 'Too Many Requests']) {
    assert.ok(profiles.rateLimitSign(sign), sign);
    assert.equal(profiles.coolUntil(true, false, { error: 'exit' }, 70, now), now + 3600000);
    assert.equal(profiles.coolUntil(true, true, usage, 70, now), now + 3600000);
  }
  assert.equal(profiles.coolUntil(false, true, usage, 70, now), null);
});

test('the usage reader completes the handshake and reports each window or a timed failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = join(dir, 'codex');
  writeFileSync(exe, `#!/usr/bin/env python3
import json, os, sys, time
assert sys.argv[1:] == ["app-server", "--listen", "stdio://"]
def receive(method):
    request = json.loads(input())
    assert request["method"] == method
    return request.get("id")
def reply(i, result):
    print(json.dumps({"id": i, "result": result}), flush=True)
reply(receive("initialize"), {})
receive("initialized")
i = receive("account/rateLimits/read")
mode = os.environ["FIXTURE"]
if mode == "timeout": time.sleep(5)
elif mode == "exit": sys.exit(1)
elif mode == "malformed": print("?", flush=True)
else: reply(i, json.loads(mode))
`, { mode: 0o755 });
  const at = new Date(now).toISOString();
  const read = value => profiles.readCodexUsage(exe, { ...process.env, CODEX_HOME: dir, FIXTURE: value }, now, value === 'timeout' ? 200 : 2000);
  const primary = { usedPercent: 25, resetsAt: reset / 1000 };
  const limit = { primary, secondary: null, rateLimitReachedType: null };
  assert.deepEqual(read(JSON.stringify({ rateLimits: limit, rateLimitsByLimitId: { codex: limit,
    extra: { primary: null, secondary: { ...primary, usedPercent: 75 }, rateLimitReachedType: 'weekly' } } })),
  { at, windows: [{ name: 'primary', ...primary }, { name: 'extra.secondary', ...primary, usedPercent: 75 }], rateLimitReachedType: 'weekly' });
  for (const [input, error] of [['exit', 'app-server read failed'], ['timeout', 'timeout'], ['malformed', 'malformed answer'],
    ['{"rateLimits":{"primary":{"usedPercent":"65"}}}', 'malformed answer']]) assert.deepEqual(read(input), { at, error });
});

test('a usage timeout stops the server child that ignores stdin EOF', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = join(dir, 'codex');
  writeFileSync(exe, `#!/usr/bin/env python3
import fcntl, os, sys, time
if sys.argv[1] == "probe":
    with open("server.lock") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
elif os.fork():
    os.wait()
else:
    with open("server.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        while os.path.exists("server.lock"):
            time.sleep(0.05)
`, { mode: 0o755 });
  const result = profiles.readCodexUsage(exe, { ...process.env, CODEX_HOME: dir }, now, 1000);
  assert.equal(result.error, 'timeout');
  // Only the server child holds the lock. A surviving child keeps the probe blocked.
  execFileSync(exe, ['probe'], { cwd: dir, stdio: 'ignore', timeout: 1000 });
});
