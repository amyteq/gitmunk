import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { pendingCount, queueJudgment, wait } from './events.mjs';
import { stubBin, tempDir, withPath } from './test-helpers.mjs';
import { configureWake, invalidateWake, scan } from './wake.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const json = (dir, name) => JSON.parse(readFileSync(join(dir, name)));
const put = (dir, name, data) => writeFileSync(join(dir, name), JSON.stringify(data));
const linux = process.platform === 'linux' ? test : test.skip;

// Regular files also capture the CLI result on hosts that restrict child-process socket pairs.
function run(command, args, cwd, env) {
  const output = join(cwd, randomUUID() + '.log');
  const fd = openSync(output, 'w');
  try {
    const result = spawnSync(command, args, { cwd, env, stdio: ['ignore', fd, fd] });
    if (result.error) throw result.error;
    return { status: result.status, stdout: readFileSync(output, 'utf8') };
  } finally { closeSync(fd); }
}

function fixture() {
  const root = tempDir();
  let now = 1000;
  const server = async (binding, act) => {
    const { rpc } = hosts.get(binding.socket);
    return act(rpc);
  };
  const hosts = new Map();
  async function batch(repo = 'example-repo') {
    const dir = join(root, 'dev-batch', 'example-org', repo, 'i1');
    const cwd = join(root, repo);
    mkdirSync(dir, { recursive: true });
    mkdirSync(cwd);
    put(dir, 'settings.json', { cwd, paused: false, implement: 'claude' });
    put(dir, 'lease.json', { host: hostname(), pid: process.pid });
    const threadId = randomUUID();
    const socket = join(root, repo + '.sock');
    const calls = [];
    const thread = { id: threadId, cwd, status: { type: 'active' } };
    const host = {
      async rpc(method, params) {
        calls.push({ method, params });
        assert.equal(params.threadId, threadId);
        if (method === 'thread/read') return { thread };
        if (method === 'thread/queue/list') return { data: [] };
        if (method !== 'thread/queue/add') throw new Error('unexpected RPC');
        return { queuedSubmission: { id: randomUUID(), clientUserMessageId: params.clientUserMessageId } };
      },
    };
    hosts.set(socket, host);
    await configureWake(dir, { socket }, { threadId, server });
    thread.status.type = 'idle';
    calls.length = 0;
    return { dir, cwd, host, socket, threadId, thread, calls, submissions: () => calls.filter((c) => c.method === 'thread/queue/add') };
  }
  return { root, batch, server, setTime: (time) => { now = time; }, scan: () => scan(join(root, 'dev-batch'), { clock: () => now, server }) };
}

linux('one wake for two judgments across repositories, none for empty or temporary files; wait alone drains once', async () => {
  const f = fixture();
  const a = await f.batch();
  const b = await f.batch('example-lib');
  for (const task of [1, 2]) queueJudgment(a.dir, { type: 'stall', task, detail: 'untrusted event text' });
  mkdirSync(join(b.dir, 'pending'));
  writeFileSync(join(b.dir, 'pending', 'event.json.tmp'), '{}');
  assert.deepEqual((await f.scan()).batches.map((r) => r.status).sort(), ['empty', 'submitted']);
  assert.deepEqual([a.submissions().length, b.calls.length, pendingCount(a.dir), existsSync(join(a.dir, 'delivered'))], [1, 0, 2, false]);
  const [{ params }] = a.submissions();
  assert.deepEqual(Object.keys(params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  assert.equal(params.threadId, a.threadId);
  const [{ text }] = params.input;
  assert.ok(text.includes("B wait --batch '" + a.dir + "' --timeout 0 --wake once"));
  assert.match(text, /authorization rules.*dev-batch:owner.*👤.*without re-arming wait/);
  assert.doesNotMatch(text, /untrusted event text|\bstall\b/);
  const drain = () => run(process.execPath, [join(here, 'batch.mjs'), 'wait', '--batch', a.dir, '--timeout', '0', '--wake'],
    f.root, { ...process.env, CODEX_THREAD_ID: a.threadId });
  const got = drain();
  assert.equal(got.status, 0, got.stdout);
  assert.deepEqual(JSON.parse(got.stdout).events.map((e) => e.task), [1, 2]);
  assert.equal(drain().status, 3);
  assert.deepEqual([readdirSync(join(a.dir, 'delivered')).length, pendingCount(a.dir)], [2, 0]);
  put(a.dir, 'summary.json', {});
  unlinkSync(join(a.dir, 'lease.json'));
  queueJudgment(a.dir, { type: 'batch-complete' });
  f.setTime(301000);
  await f.scan();
  assert.deepEqual([a.submissions().length, pendingCount(a.dir)], [2, 1]);
});

linux('missing flock during first registration leaves manual disable usable', async (t) => {
  const dir = tempDir();
  put(dir, 'settings.json', { cwd: dir });
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, PATH: dir };
  const options = { threadId: randomUUID(), server: () => assert.fail('unexpected server call') };
  await assert.rejects(configureWake(dir, { socket: join(dir, 'absent.sock') }, options), /wake requires Linux flock/);
  assert.deepEqual(await configureWake(dir, { off: true }), { registered: false });
  assert.equal(existsSync(join(dir, 'wake.lock')), false);
});

linux('a transfer invalidates the old wake, opts Claude out and can bind a Codex successor', async () => {
  const f = fixture();
  const a = await f.batch();
  queueJudgment(a.dir, { type: 'stall' });
  invalidateWake(a.dir);
  assert.deepEqual(await f.scan(), { batches: [] });
  const stale = run(process.execPath, [join(here, 'batch.mjs'), 'wait', '--batch', a.dir, '--timeout', '0', '--wake'],
    f.root, { ...process.env, CODEX_THREAD_ID: a.threadId });
  assert.deepEqual([stale.status, JSON.parse(stale.stdout).error, pendingCount(a.dir)], [1, 'stale-wake', 1]);
  const successor = randomUUID();
  const methods = [];
  a.host.rpc = (method, { threadId, clientUserMessageId }) => {
    assert.equal(threadId, successor);
    methods.push(method);
    if (method === 'thread/read') return { thread: { ...a.thread, id: successor } };
    if (method === 'thread/queue/list') return { data: [] };
    return { queuedSubmission: { id: 'receipt', clientUserMessageId } };
  };
  await configureWake(a.dir, { socket: a.socket }, { threadId: successor, server: f.server });
  assert.equal(json(a.dir, 'wake-binding.json').threadId, successor);
  assert.equal((await f.scan()).batches[0].status, 'submitted');
  assert.equal(methods.filter((m) => m === 'thread/queue/add').length, 1);
  assert.equal(a.calls.length, 0);
});

linux('busy, unloaded, wrong ID, wrong checkout and unavailable server defer before submission', async () => {
  const f = fixture();
  const a = await f.batch();
  queueJudgment(a.dir, { type: 'stall' });
  let time = 1000;
  for (const [update, reason] of [
    [() => { a.thread.status.type = 'active'; }, /busy/],
    [() => { a.thread.status.type = 'notLoaded'; }, /not loaded/],
    [() => { a.thread.status.type = 'idle'; a.thread.id = randomUUID(); }, /identity/],
    [() => { a.thread.id = a.threadId; a.thread.cwd = f.root; }, /checkout/],
    [() => { a.host.rpc = () => { throw new Error('server unavailable'); }; }, /unavailable/],
  ]) {
    update();
    f.setTime(time);
    const [out] = (await f.scan()).batches;
    assert.equal(out.status, 'deferred');
    assert.match(out.reason, reason);
    assert.equal(a.submissions().length, 0);
    time += 300000;
  }
  assert.equal(pendingCount(a.dir), 1);
});

linux('two invocations, a slow receipt and the five-minute retry boundary', async () => {
  const f = fixture();
  const a = await f.batch();
  const b = await f.batch('example-lib');
  queueJudgment(a.dir, { type: 'stall' });
  const start = barrier();
  const receipt = barrier();
  const rpc = a.host.rpc;
  a.host.rpc = async (method, params) => {
    const reply = await rpc(method, params);
    if (method === 'thread/queue/add') { start.resolve(); await receipt.promise; }
    return reply;
  };
  const first = f.scan();
  await start.promise;
  queueJudgment(b.dir, { type: 'stall' });
  f.setTime(301001);
  // A separate OS process contends on the real lock even after the cooldown would have expired.
  const other = run(process.execPath, [join(here, 'batch.mjs'), 'wake'], f.root, { ...process.env, XDG_STATE_HOME: f.root });
  assert.equal(other.status, 0, other.stdout);
  const result = JSON.parse(other.stdout).batches;
  assert.equal(result.find((r) => r.dir === a.dir).reason, 'wake in progress');
  assert.equal(result.find((r) => r.dir === b.dir).status, 'deferred'); // reached the unavailable socket
  assert.equal(a.submissions().length, 1);
  receipt.resolve();
  await first;
  // Already past five minutes from start. Finishing the slow attempt does not restart its cooldown.
  await f.scan();
  assert.equal(a.submissions().length, 2);
  f.setTime(601000);
  await f.scan();
  assert.equal(a.submissions().length, 2);
  f.setTime(601001);
  await f.scan();
  assert.equal(a.submissions().length, 3);
});

function barrier() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

linux('a preflight failure can retry; a lost submission receipt holds across scans and re-registration', async () => {
  const f = fixture();
  const a = await f.batch();
  queueJudgment(a.dir, { type: 'stall' });
  const original = a.host.rpc;
  a.host.rpc = () => { throw new Error('offline'); };
  assert.equal((await f.scan()).batches[0].status, 'deferred');
  a.host.rpc = async (method, params) => {
    const result = await original(method, params);
    if (method === 'thread/queue/add') throw new Error('connection closed');
    return result;
  };
  f.setTime(300999);
  assert.equal((await f.scan()).batches[0].status, 'cooldown');
  f.setTime(301000);
  assert.equal((await f.scan()).batches[0].status, 'uncertain');
  assert.equal(json(a.dir, 'wake-attempt.json').status, 'uncertain');
  f.setTime(601000);
  await configureWake(a.dir, { off: true });
  await configureWake(a.dir, { socket: a.socket }, { threadId: a.threadId, server: f.server });
  assert.equal((await f.scan()).batches[0].status, 'uncertain');
  assert.deepEqual([a.submissions().length, pendingCount(a.dir)], [1, 1]);
  await configureWake(a.dir, { reconciled: true });
  a.host.rpc = original;
  assert.equal((await f.scan()).batches[0].status, 'submitted');
});

linux('one loop-not-running per undrained outage or delivered outage, including a restart between scans', async () => {
  const f = fixture();
  const a = await f.batch();
  unlinkSync(join(a.dir, 'lease.json'));
  await f.scan();
  await f.scan();
  assert.deepEqual((await wait(a.dir, { timeoutSeconds: 0 })).events.map((e) => e.type), ['loop-not-running']);
  f.setTime(301000);
  assert.equal((await f.scan()).batches[0].status, 'empty');
  put(a.dir, 'loop-generation.json', randomUUID());
  assert.equal((await f.scan()).batches[0].status, 'submitted');
  assert.deepEqual([a.submissions().length, pendingCount(a.dir)], [2, 1]);
});

linux('a queued server message and a concurrent drain leave zero submissions', async () => {
  const f = fixture();
  const a = await f.batch();
  queueJudgment(a.dir, { type: 'stall' });
  const rpc = a.host.rpc;
  a.host.rpc = (method, params) => method === 'thread/queue/list' ? { data: [{ id: 'queued' }] } : rpc(method, params);
  assert.equal((await f.scan()).batches[0].reason, 'server has queued input');
  f.setTime(301000);
  a.host.rpc = async (method, params) => {
    if (method === 'thread/queue/list') await wait(a.dir, { timeoutSeconds: 0 });
    return rpc(method, params);
  };
  assert.equal((await f.scan()).batches[0].status, 'skipped');
  assert.equal(a.submissions().length, 0);
});

linux('manual wait works without ws and timer enablement reports the missing dependency', () => {
  const home = tempDir();
  put(home, 'settings.json', { cwd: home });
  const loader = join(home, 'without-ws.mjs');
  writeFileSync(loader, `export function resolve(specifier, context, nextResolve) {
    if (specifier === 'ws') throw new Error('ws unavailable in fixture');
    return nextResolve(specifier, context);
  }`);
  stubBin(home, 'systemctl');
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), PATH: withPath(home),
    STUB_LOG: join(home, 'manager.log'), NODE_OPTIONS: '--no-warnings --experimental-loader=' + pathToFileURL(loader).href };
  const manual = run(process.execPath, [join(here, 'batch.mjs'), 'wait', '--batch', home, '--timeout', '0'], home, env);
  assert.equal(manual.status, 3, manual.stdout);
  assert.deepEqual(JSON.parse(manual.stdout), { timeout: true });
  const enable = run('bash', [join(here, 'install-wake-timer.sh'), 'enable'], home, env);
  assert.equal(enable.status, 1, enable.stdout);
  assert.match(enable.stdout, /ws unavailable in fixture/);
  assert.equal(existsSync(env.STUB_LOG), false);
});

linux('installed unit invokes host-wide wake from outside a checkout; opt-in and disable use the user manager', () => {
  const home = tempDir();
  const bin = join(home, 'bin');
  mkdirSync(bin);
  stubBin(bin, 'systemctl');
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: home, XDG_CONFIG_HOME: join(home, 'config'), STUB_LOG: join(home, 'manager.log'), PATH: withPath(bin) };
  const install = (op) => run('bash', [join(here, 'install-wake-timer.sh'), op], home, env);
  assert.equal(install('enable').status, 0);
  const units = join(env.XDG_CONFIG_HOME, 'systemd/user');
  const unit = readFileSync(join(units, 'dev-batch-wake.service'), 'utf8');
  assert.doesNotMatch(unit, /WorkingDirectory/);
  const args = /^ExecStart="([^"]+)" "([^"]+)" (wake)$/m.exec(unit).slice(1).map((a) => a.replace('%h', home));
  const tick = run(args[0], args.slice(1), home, env);
  assert.equal(tick.status, 0, tick.stdout);
  assert.deepEqual(JSON.parse(tick.stdout), { batches: [] });
  assert.match(readFileSync(join(units, 'dev-batch-wake.timer'), 'utf8'), /^OnCalendar=\*:0\/5$/m);
  assert.equal(install('disable').status, 0);
  assert.deepEqual(readFileSync(env.STUB_LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line).argv), [
    ['--user', 'daemon-reload'], ['--user', 'enable', '--now', 'dev-batch-wake.timer'], ['--user', 'disable', '--now', 'dev-batch-wake.timer'],
  ]);
});

async function registeredUnixServer(t) {
  const f = fixture();
  const a = await f.batch();
  const socketDir = join(f.root, 'socket');
  const listenerDir = join(socketDir, 'run');
  mkdirSync(listenerDir, { recursive: true, mode: 0o700 });
  const socket = join(listenerDir, 's');
  const http = createServer();
  try { http.listen(socket); await once(http, 'listening'); }
  catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') return t.skip('sandbox does not permit listening on a Unix socket');
    throw err;
  }
  t.after(() => http.close());
  const { WebSocketServer } = await import('ws');
  const websockets = new WebSocketServer({ server: http });
  t.after(() => websockets.close());
  const received = [];
  websockets.on('connection', (client) => client.on('message', (bytes) => {
    const { id, method, params } = JSON.parse(bytes);
    received.push({ method, params });
    if (method === 'initialized') return;
    let result = {};
    if (method === 'thread/read') result = { thread: a.thread };
    if (method === 'thread/queue/list') result = { data: [] };
    if (method === 'thread/queue/add') {
      // Desktop won after thread/read. The native queue accepts input for the next idle turn.
      a.thread.status.type = 'active';
      result = { queuedSubmission: { id: randomUUID(), clientUserMessageId: params.clientUserMessageId } };
    }
    client.send(JSON.stringify({ id, result }));
  }));
  const { stdout } = await promisify(execFile)(process.execPath, [join(here, 'batch.mjs'), 'wake-config', '--batch', a.dir, '--socket', socket],
    { cwd: f.root, env: { ...process.env, CODEX_THREAD_ID: a.threadId } });
  assert.deepEqual(JSON.parse(stdout), { registered: true });
  assert.equal(json(a.dir, 'wake-binding.json').socket, realpathSync(socket));
  queueJudgment(a.dir, { type: 'stall' });
  return { f, a, socketDir, socket, http, received };
}

linux('native Unix WebSocket reads the loaded thread and queues one separate turn when Desktop wins the race', async (t) => {
  const server = await registeredUnixServer(t);
  if (!server) return;
  const { f, a, received } = server;
  const result = await scan(join(f.root, 'dev-batch'));
  assert.equal(result.batches[0].status, 'submitted');
  assert.deepEqual(received.map((r) => r.method), ['initialize', 'initialized', 'thread/read', 'thread/queue/list',
    'initialize', 'initialized', 'thread/queue/list', 'thread/read', 'thread/queue/add']);
  assert.equal(received.at(-1).params.threadId, a.threadId);
});

async function assertEndpointDeferred({ f, a, received }, reason) {
  const { batches } = await scan(join(f.root, 'dev-batch'));
  assert.deepEqual(batches, [{ dir: a.dir, status: 'deferred', reason }]);
  assert.equal(received.filter(({ method }) => method === 'thread/queue/add').length, 0);
  assert.equal(pendingCount(a.dir), 1);
}

linux('wake defers when the registered socket is re-created at the same path', async (t) => {
  const server = await registeredUnixServer(t);
  if (!server) return;
  const { http, socket } = server;
  renameSync(socket, socket + '.old'); // Keep the registered inode allocated across the restart.
  t.after(() => unlinkSync(socket + '.old'));
  await new Promise((resolve) => http.close(resolve));
  http.listen(socket);
  await once(http, 'listening');
  await assertEndpointDeferred(server, 'registered socket was replaced');
});

linux('wake defers when a registered socket directory becomes group-writable without the sticky bit', async (t) => {
  const server = await registeredUnixServer(t);
  if (!server) return;
  chmodSync(server.socketDir, 0o770);
  try { await assertEndpointDeferred(server, 'socket directory permits another user to replace the endpoint'); }
  finally { chmodSync(server.socketDir, 0o700); }
});

linux('a submitted wake distinguishes turns in the same second, including a thread in systemError', async () => {
  const f = fixture();
  const a = await f.batch();
  put(a.dir, 'settings.json', { cwd: a.cwd, paused: false, coordinator_failover: 'on' });
  put(a.dir, 'coordinator-display.json', { identity: { agent: 'codex' }, selection: randomUUID() });
  const last = { id: 'before', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' }, startedAt: 1 };
  const rpc = a.host.rpc;
  a.host.rpc = (method, params) => method === 'thread/turns/list' ? { data: [last] } : rpc(method, params);
  f.setTime(1234);
  queueJudgment(a.dir, { type: 'stall' });
  assert.equal((await f.scan()).batches[0].status, 'submitted');
  await wait(a.dir, { timeoutSeconds: 0 });
  f.setTime(301234);
  assert.equal((await f.scan()).batches[0].status, 'empty');
  last.id = 'woken';
  a.thread.status.type = 'systemError';
  assert.equal((await f.scan()).batches[0].status, 'usage-limited');
  assert.equal(a.submissions().length, 1);
});

linux('a turn that failed during the pre-submit checks cannot trigger handover', async () => {
  const f = fixture();
  const a = await f.batch();
  put(a.dir, 'settings.json', { cwd: a.cwd, coordinator_failover: 'on' });
  put(a.dir, 'coordinator-display.json', { identity: { agent: 'codex' }, selection: randomUUID() });
  let turns = [];
  const rpc = a.host.rpc;
  a.host.rpc = (method, params) => {
    if (method !== 'thread/turns/list') return rpc(method, params);
    const data = turns;
    // Another turn starts while this read is in flight. The queued input is submitted at 5s.
    turns = [{ id: 'intervening', status: 'failed', startedAt: 3, error: { codexErrorInfo: 'usageLimitExceeded' } }];
    f.setTime(5000);
    return { data };
  };
  queueJudgment(a.dir, { type: 'stall' });
  assert.equal((await f.scan()).batches[0].status, 'submitted');
  await wait(a.dir, { timeoutSeconds: 0 });
  f.setTime(301000);
  assert.equal((await f.scan()).batches[0].status, 'empty');
  assert.equal(json(a.dir, 'wake-binding.json').limitedTurn, undefined);
});
