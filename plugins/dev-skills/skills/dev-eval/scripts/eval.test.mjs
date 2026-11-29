import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { evaluate, LIMITS, localRecords, readArchive } from './eval.mjs';

const { spawnSync } = childProcess; // taken before any isolation, so the tests' own runs are never blocked
const SCRIPT = new URL('./eval.mjs', import.meta.url).pathname;
const EXPORT = new URL('../../dev-export/scripts/export.mjs', import.meta.url).pathname;
const BASELINES = new URL('../references/baselines.json', import.meta.url).pathname;

// Synthetic values only: made-up session ids, a /home/example working directory and example-org/example-repo.
const CWD = '/home/example/work/example-repo';
const REPO = 'example-org/example-repo';
const P = `repos/${REPO}`;
const id = (n) => `0e7a1000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const COORD = id(7);

const write = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const jsonl = (objs) => objs.map((o) => `${JSON.stringify(o)}\n`).join('');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const usage = (i, o, w, r) => ({ input_tokens: i, output_tokens: o, cache_creation_input_tokens: w, cache_read_input_tokens: r });

// One main transcript. `requests`: [second, input, output, cacheWrite, cacheRead]; the first request makes the tool calls.
function transcript(sessionId, { day = 1, skills = [], slash = null, requests = [[10, 1, 1, 1, 10]], cost = null, end = 50, compactions = 0, noPost = 0,
  goal = [0, 0], rateLimits = 0, apiErrors = 0, failed = 0, denied = 0, accepted = 0 }) {
  const t = (sec) => new Date(Date.UTC(2026, 0, day, 9) + sec * 1000).toISOString();
  const b = { sessionId, cwd: CWD, gitBranch: 'feature/example', version: '2.1.0', entrypoint: 'cli' };
  const n = (k) => Array.from({ length: k }, (_, i) => i);
  const tools = [
    ...skills.map((skill, i) => ({ id: `toolu_skill_${i}`, name: 'Skill', input: { skill } })),
    ...n(failed).map((i) => ({ id: `toolu_fail_${i}`, name: 'Bash', input: { command: 'false' }, result: 'Exit code 1', error: true })),
    ...n(denied).map((i) => ({ id: `toolu_deny_${i}`, name: 'Bash', input: { command: 'rm -r build' }, result: 'Permission to use Bash has been denied.', error: true, decision: 'reject' })),
    ...n(accepted).map((i) => ({ id: `toolu_ok_${i}`, name: 'Read', input: { file_path: 'README.md' }, result: 'ok', decision: 'accept' })),
  ];
  const synthetic = (error, text) => ({ ...b, type: 'assistant', timestamp: t(end - 2), isApiErrorMessage: true, error, message: { model: '<synthetic>', content: [{ type: 'text', text }] } });
  return [
    { ...b, type: 'user', timestamp: t(0), message: { role: 'user', content: slash ? `<command-message>${slash}</command-message>\n<command-name>/${slash}</command-name>` : 'Start the example task' } },
    ...requests.map(([sec, i, o, w, r], k) => ({ ...b, type: 'assistant', timestamp: t(sec), message: { id: `msg_${k}`, model: 'claude-example-1', usage: usage(i, o, w, r),
      content: k ? [{ type: 'text', text: 'Working on it' }] : tools.map(({ id: toolId, name, input }) => ({ type: 'tool_use', id: toolId, name, input })) } })),
    ...tools.filter((x) => x.result).map((x) => ({ ...b, type: 'user', timestamp: t(requests[0][0] + 1),
      ...(x.decision ? { permissionDecision: { decision: x.decision, source: 'rule', reasonCode: 'rule' } } : {}),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: x.id, content: x.result, ...(x.error ? { is_error: true } : {}) }] } })),
    ...n(compactions).map((i) => ({ type: 'system', subtype: 'compact_boundary', timestamp: t(end - 2), // the first `noPost` lack postTokens, as Claude Code writes some
      compactMetadata: { trigger: 'auto', preTokens: 100000, ...(i < noPost ? {} : { postTokens: 10000 }) } })),
    ...[...n(goal[0]).map(() => true), ...n(goal[1]).map(() => false)].map((met) => ({ type: 'attachment', timestamp: t(end - 2), attachment: { type: 'goal_status', met } })),
    ...n(rateLimits).map(() => synthetic('rate_limit', 'Rate limit reached')),
    ...n(apiErrors).map(() => synthetic('server_error', 'API Error: 529 Overloaded')),
    cost === null ? { ...b, type: 'user', timestamp: t(end), message: { role: 'user', content: 'Done' } } : { type: 'cost-state', timestamp: t(end), totalCostUSD: cost },
  ];
}

// AC-4: four sessions that ran dev-review-pr (bare or prefixed), one dev-merge only, one without a skill.
const REVIEW_SESSIONS = {
  [id(1)]: { day: 1, skills: ['dev-skills:dev-review-pr'], requests: [[10, 50, 20, 30, 1000]], cost: 1, end: 80, goal: [1, 0], accepted: 1 },
  [id(2)]: { day: 2, slash: 'dev-review-pr', requests: [[10, 100, 50, 50, 2000], [70, 0, 0, 0, 2000]], end: 100, compactions: 1, goal: [0, 2], rateLimits: 1, failed: 1 },
  [id(3)]: { day: 3, skills: ['dev-skills:dev-review-pr', 'dev-merge'], requests: [[10, 200, 100, 100, 3000], [400, 0, 0, 0, 3000], [460, 0, 0, 0, 3000]], cost: 2, end: 500,
    compactions: 2, noPost: 1, goal: [1, 3], apiErrors: 1, denied: 1, accepted: 2 },
  [id(4)]: { day: 4, skills: ['dev-skills:dev-review-pr'], requests: [[10, 800, 400, 400, 5000]], cost: 6, end: 1000, failed: 2, denied: 1, rateLimits: 2 },
  [id(5)]: { day: 5, skills: ['dev-merge'], cost: 0.1 },
  [id(6)]: { day: 6 },
};

// AC-5: batch sessions. `p` primary (input) tokens, `c` cache reads; B9 has no transcript in the source.
const B = (k) => id(100 + k);
const BATCH = [
  { sid: B(1), stage: 'refine', task: 11, pr: null, p: 1000, c: 10000, cost: 1 },
  { sid: B(6), stage: 'refine', task: 12, pr: null, p: 3000, c: 30000, cost: 3 },
  { sid: B(2), stage: 'implement', task: 11, pr: 21, p: 5000, c: 50000, cost: 5, compactions: 1, goal: [1, 0] },
  { sid: B(7), stage: 'implement', task: 12, pr: 22, p: 7000, c: 70000, cost: null, goal: [0, 2] },
  { sid: B(3), stage: 'review', task: 11, pr: 21, p: 2000, c: 20000, cost: 2 },
  { sid: B(4), stage: 'review', task: 11, pr: 21, p: 1000, c: 5000, cost: 1 },
  { sid: B(8), stage: 'review', task: 12, pr: 22, p: 4000, c: 40000, cost: 4 },
  { sid: B(5), stage: 'merge', task: 11, pr: 21, p: 500, c: 5000, cost: 0.5 },
  { sid: B(9), stage: 'merge', task: 12, pr: 22, p: 600, c: 6000, cost: 0.6, absent: true },
];
const ACTIVE = [{ sid: B(10), stage: 'refine', task: 31, pr: null, p: 800, c: 8000, cost: 0.8 }];
const H = (h) => new Date(Date.UTC(2026, 0, 10) + h * 3600e3).toISOString();
const ev = (h, type, task, stage, detail) => ({ at: H(h), type, ...(task ? { task } : {}), ...(stage ? { stage } : {}), ...(detail ? { detail } : {}) });
const EVENTS = [
  ev(0, 'launch', 11, 'refine'), ev(0.5, 'owner-question', 11), ev(1, 'launch', 12, 'refine'), { at: H(1), type: 'wake', detail: 'launch' },
  ev(1.5, 'owner-reply', 11), ev(2, 'stage-done', 11, 'refine'), ev(2, 'stage-done', 12, 'refine'),
  ev(2, 'launch', 11, 'implement'), ev(2, 'launch', 12, 'implement'), ev(3, 'owner-question', 12),
  ev(4, 'authorization-missing', 11), ev(4.1, 'owner-question', 11), ev(4.25, 'owner-edit', 11, null, 'answered #11 "queued"'),
  ev(4, 'stage-done', 12, 'implement'), ev(4, 'launch', 12, 'review'), ev(5, 'stage-done', 11, 'implement'), ev(5, 'launch', 11, 'review'),
  ev(5.5, 'launch', 11, 'review'), ev(5, 'stage-done', 12, 'review'), ev(5, 'launch', 12, 'merge'), ev(5.5, 'stage-done', 12, 'merge'),
  ev(6, 'stage-done', 11, 'review'), ev(6, 'launch', 11, 'merge'), ev(6.5, 'stage-done', 11, 'merge'), ev(6.5, 'batch-complete'),
];
const ACTIVE_EVENTS = [ev(0, 'launch', 31, 'refine'), ev(1, 'stage-done', 31, 'refine'), ev(1, 'launch', 31, 'implement')];
const batchRecord = (s) => ({
  name: `ex-${s.stage}-${s.task}`, stage: s.stage, task: s.task, pr: s.pr, account: 'A1', sessionId: s.sid, models: ['claude-example-1'], effort: 'xhigh',
  autocompact: '300k', startedAt: H(0), endedAt: H(1), activeSeconds: 60, requests: 1, tokens: { input: s.p, output: 0, cacheWrite: 0, cacheRead: s.c },
  costUsd: s.cost, peakContext: s.p + s.c, compactions: s.compactions ? [{ at: H(0.5), trigger: 'auto', pre: 100000, post: 10000 }] : [],
  goal: { met: s.goal?.[0] ?? 0, notMet: s.goal?.[1] ?? 0 }, rateLimits: 0, apiErrors: 0, denials: 0, outcome: 'fact reached',
});

// Stub GitHub: PR 21 has three review rounds (one in a review body), two writer phases and a second comments page.
const page = (path, n = 1) => `${path}?per_page=100&page=${n}`;
const marker = (run, round, phase, association = 'OWNER', login = 'example-owner') =>
  ({ body: `<!-- dev-review-pr: ${run} round=${round} phase=${phase} -->\n## Report`, author_association: association, user: { login } });
const plain = (k) => ({ body: `Comment ${k}`, author_association: 'NONE', user: { login: 'example-reader' } });
const GH = {
  [`${P}/pulls/21`]: { number: 21, created_at: '2026-01-10T03:00:00Z', merged_at: '2026-01-10T06:30:00Z' },
  [`${P}/pulls/22`]: { number: 22, created_at: '2026-01-10T03:30:00Z', merged_at: '2026-01-10T05:30:00Z' },
  [page(`${P}/issues/21/comments`)]: [...Array.from({ length: 96 }, (_, k) => plain(k)), marker('run-a', 1, 'review'), marker('run-a', 1, 'writer'),
    marker('run-a', 1, 'writer'), marker('run-a', 9, 'review', 'NONE', 'example-other')], // a republished writer report; an untrusted marker
  [page(`${P}/issues/21/comments`, 2)]: [marker('run-a', 2, 'review', 'MEMBER'), marker('run-a', 2, 'final-review', 'COLLABORATOR'),
    { ...plain(97), body: 'Quoting:\n<!-- dev-review-pr: run-a round=7 phase=review -->' }],
  [page(`${P}/pulls/21/reviews`)]: [marker('run-a', 3, 'closing-review', 'NONE', 'example-bot'), marker('run-a', 3, 'closing-writer', 'NONE', 'example-bot')],
  [page(`${P}/issues/22/comments`)]: [marker('run-b', 1, 'review'), plain(1)],
  [page(`${P}/pulls/22/reviews`)]: [],
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dev-eval-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home', 'example'), c1 = join(home, '.claude'), c2 = join(home, '.claude-two');
  const state = join(root, 'state'), out = join(root, 'archives');
  const put = (dir, sid, spec) => write(join(dir, 'projects', CWD.replace(/[^A-Za-z0-9]/g, '-'), `${sid}.jsonl`), jsonl(transcript(sid, spec)));
  for (const [sid, spec] of Object.entries(REVIEW_SESSIONS)) put(c1, sid, spec);
  put(c1, COORD, { day: 10, skills: ['dev-skills:dev-batch'], requests: [[10, 9000, 0, 0, 900000]], cost: 9 });
  for (const s of [...BATCH, ...ACTIVE]) if (!s.absent) put(c1, s.sid, { day: 10, requests: [[10, s.p, 0, 0, s.c]], cost: s.cost, compactions: s.compactions ?? 0, goal: s.goal });
  put(c2, id(201), { day: 2, slash: 'dev-review-pr', requests: [[10, 10, 0, 0, 100]], cost: 0.5 });
  put(c2, id(202), { day: 4, skills: ['dev-skills:dev-review-pr'], requests: [[10, 20, 0, 0, 200]], cost: 0.25 });
  const repo = join(state, 'dev-batch', 'example-org', 'example-repo');
  const settings = JSON.stringify({ repo: REPO, login: 'example-bot', cap: 3 });
  write(join(repo, 'i1', 'settings.json'), settings);
  write(join(repo, 'i1', 'events.jsonl'), jsonl(EVENTS));
  write(join(repo, 'i1', 'metrics.jsonl'), jsonl(BATCH.map(batchRecord)));
  write(join(repo, 'i1', 'summary.json'), '{}\n');
  write(join(repo, 'i2', 'settings.json'), settings);
  write(join(repo, 'i2', 'events.jsonl'), `${jsonl(ACTIVE_EVENTS)}{"at":"2026-01-10T0`); // a truncated last line
  write(join(repo, 'i2', 'metrics.jsonl'), jsonl(ACTIVE.map(batchRecord)));
  write(join(repo, 'c77', 'settings.json'), settings); // no events.jsonl: not a batch view
  write(join(repo, 'merge.lock'), '');
  mkdirSync(out);
  return { root, home, c1, c2, state, out };
}

function snapshot(dir, out = new Map()) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { out.set(p, 'dir'); snapshot(p, out); } else out.set(p, sha(readFileSync(p)));
  }
  return out;
}
const baseEnv = (fx) => ({ HOME: fx.home, CLAUDE_CONFIG_DIR: fx.c1, XDG_STATE_HOME: fx.state, PATH: process.env.PATH });

// AC-7 (b): every run leaves the fixture trees byte-identical, with no new file or folder.
function unchanged(fx, fn) {
  const roots = [fx.c1, fx.c2, fx.state, fx.out], before = roots.map((r) => snapshot(r));
  try { return fn(); } finally { roots.forEach((r, i) => assert.deepEqual(snapshot(r), before[i], `${r} changed`)); }
}

function stubs({ emails, gh = GH, failOn = null } = {}) {
  const calls = [];
  const run = (cmd, args, { env }) => {
    calls.push([cmd, ...args]);
    if (cmd === 'claude') return { code: 0, stdout: JSON.stringify({ loggedIn: true, email: emails?.[env.CLAUDE_CONFIG_DIR] ?? null }), stderr: '' };
    if (cmd === 'gh' && args[0] === 'api' && args[1] in gh && !(failOn && args[1].startsWith(failOn))) return { code: 0, stdout: JSON.stringify(gh[args[1]]), stderr: '' };
    return { code: 1, stdout: '', stderr: `HTTP 502: stub has no answer for ${args[1]}\nsecond line` };
  };
  return { run, calls };
}
const noRun = () => { throw new Error('no process may start'); };
const inProcess = (fx, text, { env = {}, run = noRun } = {}) => unchanged(fx, () => evaluate(text, { env: { ...baseEnv(fx), ...env }, run }));
const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return 0; };

// AC-2 (d): process starts and network calls throw while `fn` runs.
function isolated(fn) {
  const saved = [];
  const block = (o, k) => { saved.push([o, k, o[k]]); o[k] = () => { throw new Error(`blocked ${k}`); }; };
  for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) block(childProcess, k);
  for (const k of ['connect', 'createConnection']) block(net, k);
  block(net.Socket.prototype, 'connect');
  block(tls, 'connect');
  block(dgram, 'createSocket');
  for (const m of [http, https]) { block(m, 'request'); block(m, 'get'); }
  block(globalThis, 'fetch');
  syncBuiltinESMExports();
  try { return fn(); } finally {
    for (const [o, k, v] of saved.reverse()) o[k] = v;
    syncBuiltinESMExports();
  }
}

function cli(fx, text, env = {}) {
  const argsFile = join(fx.root, 'args.txt');
  writeFileSync(argsFile, text);
  const r = unchanged(fx, () => spawnSync(process.execPath, [SCRIPT, argsFile], { encoding: 'utf8', env: { ...baseEnv(fx), ...env } }));
  if (r.status !== 0) {
    assert.equal(r.stdout, '', 'no result on failure');
    assert.equal(r.stderr.trimEnd().split('\n').length, 1, `one stderr line: ${r.stderr}`);
    assert.match(r.stderr, /^dev-eval: /);
  }
  return { ...r, result: r.status === 0 ? JSON.parse(r.stdout) : null };
}

let exports = 0;
function exportArchive(fx, args) {
  const argsFile = join(fx.root, 'export-args.txt'), file = join(fx.out, `export-${++exports}.zip`);
  writeFileSync(argsFile, args);
  const r = spawnSync(process.execPath, [EXPORT, '', argsFile], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: fx.home, CLAUDE_CONFIG_DIR: fx.c1, DEV_EXPORT_OUT: file } });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

// A reader and a writer for altered copies of dev-export's archives.
function unzipAll(file) {
  const b = readFileSync(file), entries = new Map();
  const eocd = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  for (let i = 0, p = b.readUInt32LE(eocd + 16); i < b.readUInt16LE(eocd + 10); i++) {
    const csize = b.readUInt32LE(p + 20), nlen = b.readUInt16LE(p + 28), local = b.readUInt32LE(p + 42);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    entries.set(b.toString('utf8', p + 46, p + 46 + nlen), zlib.inflateRawSync(b.subarray(start, start + csize)));
    p += 46 + nlen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return entries;
}
const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc32 = (b) => { let c = ~0; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return ~c >>> 0; };
function zipOf(entries) { // [{ name, data, method, raw (compressed bytes as given), usize (declared size) }]
  const parts = [], central = [];
  let at = 0;
  for (const { name, data = Buffer.alloc(0), method = 8, raw, usize = data.length } of entries) {
    const body = raw ?? (method === 8 ? zlib.deflateRawSync(data) : data), n = Buffer.from(name), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(method, 8); h.writeUInt32LE(crc32(data), 14);
    h.writeUInt32LE(body.length, 18); h.writeUInt32LE(usize, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(method, 10); c.writeUInt32LE(crc32(data), 16);
    c.writeUInt32LE(body.length, 20); c.writeUInt32LE(usize, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    parts.push(h, n, body); central.push(c, n);
    at += 30 + n.length + body.length;
  }
  const cd = Buffer.concat(central), z = Buffer.alloc(22);
  z.writeUInt32LE(0x06054b50, 0); z.writeUInt16LE(entries.length, 8); z.writeUInt16LE(entries.length, 10); z.writeUInt32LE(cd.length, 12); z.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, cd, z]);
}
// A copy of `name`'s local entry as the end comment, its central offset pointing there and `other`'s at the end of the file.
function inComment(z, name, other) {
  const e = z.length - 22, central = new Map();
  for (let p = z.readUInt32LE(e + 16); p < e; p += 46 + z.readUInt16LE(p + 28)) central.set(z.toString('utf8', p + 46, p + 46 + z.readUInt16LE(p + 28)), p);
  const c = central.get(name), at = z.readUInt32LE(c + 42), copy = z.subarray(at, at + 30 + z.readUInt16LE(c + 28) + z.readUInt32LE(c + 20));
  const out = Buffer.concat([z, copy]);
  out.writeUInt16LE(copy.length, e + 20); out.writeUInt32LE(z.length, c + 42); out.writeUInt32LE(out.length, central.get(other) + 42);
  return out;
}
const list = (m, extra = {}) => [...m].map(([name, data]) => ({ name, data, ...extra[name] }));
const withManifest = (m, f) => { const x = JSON.parse(m.get('manifest.json')); f(x); return new Map(m).set('manifest.json', Buffer.from(JSON.stringify(x))); };
const withMetrics = (m, recs) => { // a consistent copy: bytes, sha256 and sessions match the new metrics.jsonl
  const data = Buffer.from(recs.map((r) => `${JSON.stringify(r)}\n`).join(''));
  return withManifest(new Map(m).set('metrics.jsonl', data), (x) => {
    Object.assign(x.files.find((f) => f.path === 'metrics.jsonl'), { bytes: data.length, sha256: sha(data) });
    x.sessions = recs.length;
  });
};
const recsOf = (m) => m.get('metrics.jsonl').toString().trimEnd().split('\n').map((l) => JSON.parse(l));

test('AC-1 (a)-(e), (g): sources and since= resolve as D2 says', (t) => {
  const fx = fixture(t);
  const { run, calls } = stubs({ emails: { [fx.c1]: 'one@example.com', [fx.c2]: 'two@example.com' } });
  const c1 = inProcess(fx, 'dev-review-pr'); // (a)
  assert.deepEqual(c1.source, { kind: 'local', via: 'current', account: null, since: null, records: 16 });
  assert.equal(c1.sessionView.sessions, 4);
  const c2 = inProcess(fx, `dev-review-pr ${fx.c2}`); // (b)
  assert.deepEqual([c2.source.via, c2.source.records, c2.sessionView.sessions], ['path', 2, 2]);
  assert.equal(c2.sessionView.measures.costUsd.sum, 0.75);
  const accounts = JSON.stringify([fx.c1, { alias: 'two', dir: fx.c2 }]);
  const byEmail = inProcess(fx, 'dev-review-pr TWO@Example.COM', { env: { DEV_EVAL_ACCOUNTS: accounts }, run }); // (c)
  assert.deepEqual(byEmail.source, { kind: 'local', via: 'email', account: 'two', since: null, records: 2 });
  assert.deepEqual(byEmail.sessionView, c2.sessionView);
  assert.deepEqual(calls.map((c) => c.join(' ')), ['claude auth status --json', 'claude auth status --json']);
  const fallback = inProcess(fx, 'dev-review-pr two@example.com', { env: { DEV_BATCH_ACCOUNTS: `${fx.c1},${fx.c2}` }, run });
  assert.deepEqual([fallback.source.account, fallback.source.records], ['A2', 2]);
  const both = stubs({ emails: { [fx.c1]: 'two@example.com', [fx.c2]: 'two@example.com' } });
  for (const [email, r] of [['nobody@example.com', run], ['two@example.com', both.run]])
    assert.equal(codeOf(() => inProcess(fx, `dev-review-pr ${email}`, { env: { DEV_EVAL_ACCOUNTS: accounts }, run: r })), 2, email);
  assert.equal(codeOf(() => inProcess(fx, 'dev-review-pr two@example.com', { env: { DEV_EVAL_ACCOUNTS: '[1]' }, run })), 2);

  const zip = exportArchive(fx, 'all');
  const archive = isolated(() => inProcess(fx, `dev-review-pr ${zip}`)); // (d)
  assert.deepEqual(archive.source, { kind: 'archive', via: null, account: null, since: null, records: 16 });
  const since = inProcess(fx, 'dev-review-pr since=2026-01-03'); // (e): endedAt on or after the UTC date
  assert.deepEqual([since.source.records, since.sessionView.sessions], [14, 2]);
  assert.deepEqual(isolated(() => inProcess(fx, `dev-review-pr ${zip} since=2026-01-03`)).sessionView, since.sessionView);
  const empty = cli(fx, 'dev-unused'); // (g)
  assert.equal(empty.status, 0);
  assert.equal(empty.result.sessionView.sessions, 0);
  for (const s of Object.values(empty.result.sessionView.measures)) assert.deepEqual(s, { n: 0, sum: null, mean: null, median: null, p90: null, missing: 0 });
});

test('AC-1 (f): usage errors exit 2 with one stderr line and no result', (t) => {
  const fx = fixture(t);
  const cases = ['', 'dev review', 'dev-review-pr!', `dev-review-pr ${fx.home}`, `dev-review-pr ${fx.root}/missing.zip`, 'dev-review-pr since=2026-02-30',
    'dev-review-pr since=yesterday', 'dev-review-pr since=2026-01-01 since=2026-01-02', 'dev-review-pr bogus=1', `dev-review-pr ${fx.c1} ${fx.c2}`];
  for (const text of cases) assert.equal(cli(fx, text).status, 2, text);
});

test('AC-2 (a), (c), (d): both archive kinds give one result; only manifest.json and metrics.jsonl are inflated', (t) => {
  const fx = fixture(t);
  const metricsOnly = exportArchive(fx, 'all'), withTranscripts = exportArchive(fx, 'all transcripts=yes');
  const full = unzipAll(withTranscripts);
  const name = [...full.keys()].find((n) => n.startsWith('transcripts/'));
  const corrupt = join(fx.out, 'corrupt.zip');
  writeFileSync(corrupt, zipOf(list(full, { [name]: { raw: Buffer.from('this is not deflate data') } })));
  for (const skill of ['dev-review-pr', 'dev-skills:dev-review-pr', 'dev-merge', 'dev-batch']) {
    const a = isolated(() => inProcess(fx, `${skill} ${metricsOnly}`));
    assert.deepEqual(isolated(() => inProcess(fx, `${skill} ${withTranscripts}`)), a);
    assert.deepEqual(isolated(() => inProcess(fx, `${skill} ${corrupt}`)), a);
  }
  assert.equal(cli(fx, `dev-review-pr ${corrupt}`).status, 0); // (c) holds for the CLI too: `unchanged` checks every run
});

test('AC-2 (b): archive guards exit 1 with one stderr line naming the reason', (t) => {
  const fx = fixture(t);
  const base = unzipAll(exportArchive(fx, 'all'));
  const recs = recsOf(base);
  const metricsFile = (x) => x.files.find((f) => f.path === 'metrics.jsonl');
  const pad = (x) => { x.pad = 'x'.repeat(LIMITS.manifest); };
  const cases = [
    ['not a zip', /not a zip/, null],
    ['format', /format is "other"/, list(withManifest(base, (x) => { x.format = 'other'; }))],
    ['version', /version 2 is newer/, list(withManifest(base, (x) => { x.version = 2; }))],
    ['bytes', /bytes and sha256/, list(withManifest(base, (x) => { metricsFile(x).bytes += 1; }))],
    ['sha256', /bytes and sha256/, list(withManifest(base, (x) => { metricsFile(x).sha256 = '0'.repeat(64); }))],
    ['line count', /16 lines, manifest.json sessions says 17/, list(withManifest(base, (x) => { x.sessions += 1; }))],
    ['skills key', /line 2 does not have archive.md's record shape/, list(withMetrics(base, recs.map((r, i) => (i === 1 ? { ...r, skills: { 'two words': 1 } } : r))))],
    ['extra key', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, prompt: 'text' } : r))))],
    ['title', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, title: 'one\ntwo' } : r))))],
    ['count type', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, requests: '3' } : r))))],
    ['session id', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, sessionId: 'not-a-uuid' } : r))))],
    ['started at', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, startedAt: 'not-a-date' } : r))))],
    ['tokens key', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, tokens: { ...r.tokens, extra: 1 } } : r))))],
    ['empty compaction', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, compactions: [{}] } : r))))],
    ['compaction types', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, compactions: [{ at: 12, trigger: [], pre: 'text', post: false }] } : r))))],
    ['compaction trigger', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, compactions: [{ at: r.startedAt, trigger: 'example', pre: 5 }] } : r))))],
    ['permission key', /record shape/, list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, permissions: [{ decision: null, source: null, reasonCode: null, count: 1, note: 'x' }] } : r))))],
    ['local method', /local header differs/, ((z) => { z.writeUInt16LE(0, 8); return z; })(zipOf(list(base)))], // the first entry's local header says stored, its central entry deflate
    ['local name', /local header differs/, ((z) => { z.write('../secret.txt', 30); return z; })(zipOf(list(base)))], // as long as "metrics.jsonl"
    ['local extra', /does not end before the next entry/, ((z) => { z.writeUInt16LE(4, 28); return z; })(zipOf(list(base)))], // the first entry's data would end 4 bytes into the second
    ['after the central directory', /does not end before the next entry/, inComment(zipOf(list(base)), 'metrics.jsonl', 'report.md')],
    ['entry name', /outside the dev-export version 1 layout/, [...list(base), { name: 'notes/extra.txt', data: Buffer.from('x') }]],
    ['entry path', /outside the dev-export version 1 layout/, [...list(base), { name: 'transcripts/../x.jsonl', data: Buffer.from('x') }]],
    ['method', /compression method 12/, list(base, { 'report.md': { method: 12, raw: Buffer.from('xx') } })],
    ['manifest size', /manifest.json is larger than 1048576/, list(withManifest(base, pad))],
    ['manifest size, inflating', /manifest.json is larger than 1048576/, list(withManifest(base, pad), { 'manifest.json': { usize: 100 } })],
    ['metrics size', /metrics.jsonl is larger than 268435456/, list(base, { 'metrics.jsonl': { usize: LIMITS.metrics + 1 } })],
  ];
  for (const [label, reason, entries] of cases) {
    const file = join(fx.out, `${label.replace(/\W+/g, '-')}.zip`);
    writeFileSync(file, Buffer.isBuffer(entries) ? entries : entries ? zipOf(entries) : 'plain text, not a zip');
    const r = cli(fx, `dev-review-pr ${file}`);
    assert.equal(r.status, 1, label);
    assert.match(r.stderr, reason, label);
    assert.equal(codeOf(() => isolated(() => inProcess(fx, `dev-review-pr ${file}`))), 1, label); // (d)
  }
  // Claude Code records postTokens only on some compactions, so a compaction without `post` is a valid record.
  const noPost = join(fx.out, 'no-post.zip');
  writeFileSync(noPost, zipOf(list(withMetrics(base, recs.map((r, i) => (i === 0 ? { ...r, compactions: [{ at: r.startedAt, trigger: 'manual', pre: 5 }] } : r))))));
  assert.equal(cli(fx, `dev-review-pr ${noPost}`).status, 0);
  // The caps hold while inflating, whatever size the header declares; the defaults are AC-2 (b)'s.
  assert.deepEqual(LIMITS, { manifest: 2 ** 20, metrics: 256 * 2 ** 20 });
  const lying = join(fx.out, 'lying.zip');
  writeFileSync(lying, zipOf(list(base, { 'metrics.jsonl': { usize: 10 } })));
  const cap = zlib.deflateRawSync(base.get('metrics.jsonl')).length; // passes the header checks; only inflating can exceed it
  assert.throws(() => readArchive(lying, { manifest: LIMITS.manifest, metrics: cap }), (e) => e.code === 1 && e.message === `metrics.jsonl is larger than ${cap} bytes uncompressed`);
  assert.equal(readArchive(lying).length, 16);
});

test('AC-3: a local source gives the records and the view of /dev-export', (t) => {
  const fx = fixture(t);
  const env = { ...baseEnv(fx), DEV_EXPORT_LABELS: `${CWD}=P1` };
  const exportWith = (args) => {
    const file = join(fx.out, `labelled-${++exports}.zip`), argsFile = join(fx.root, 'export-args.txt');
    writeFileSync(argsFile, args);
    const r = spawnSync(process.execPath, [EXPORT, '', argsFile], { encoding: 'utf8', env: { ...env, DEV_EXPORT_OUT: file } });
    assert.equal(r.status, 0, r.stderr);
    return file;
  };
  for (const [args, since] of [['all', undefined], ['since=2026-01-03', Date.parse('2026-01-03T00:00:00Z')]]) { // (a)
    const file = exportWith(args);
    const local = unchanged(fx, () => localRecords(fx.c1, since, env));
    assert.deepEqual(local, recsOf(unzipAll(file)), args);
    assert.equal(local[0].project, 'P1');
    for (const skill of ['dev-review-pr', 'dev-batch']) { // (b)
      const text = `${skill}${since ? ' since=2026-01-03' : ''}`;
      assert.deepEqual(inProcess(fx, `${text} ${file}`).sessionView, inProcess(fx, text, { env, run: stubs().run }).sessionView, text);
    }
  }
  assert.equal(unchanged(fx, () => localRecords(fx.c1, undefined, baseEnv(fx)))[0].project, 'project-1');
  // A record /dev-export refuses (a branch with `+`, outside archive.md's branch shape) stops a local source too.
  const c3 = join(fx.home, '.claude-three'), argsFile = join(fx.root, 'export-args.txt');
  write(join(c3, 'projects', CWD.replace(/[^A-Za-z0-9]/g, '-'), `${id(301)}.jsonl`),
    jsonl(transcript(id(301), { skills: ['dev-skills:dev-review-pr'] }).map((l) => ({ ...l, gitBranch: 'feature/example+fix' }))));
  writeFileSync(argsFile, 'all');
  const refused = spawnSync(process.execPath, [EXPORT, '', argsFile], { encoding: 'utf8', env: { ...env, CLAUDE_CONFIG_DIR: c3, DEV_EXPORT_OUT: join(fx.root, 'refused.zip') } });
  assert.equal(refused.status, 1, refused.stderr);
  assert.throws(() => localRecords(c3, undefined, env), (e) => e.code === 1 && /field branches/.test(e.message));
  const r = cli(fx, `dev-review-pr ${c3}`);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /field branches .*, which \/dev-export refuses too$/m);
  // A record /dev-export writes but the archive reader refuses (a compaction trigger other than auto or manual) stops both sources.
  const c4 = join(fx.home, '.claude-four'), odd = join(fx.root, 'odd-trigger.zip');
  write(join(c4, 'projects', CWD.replace(/[^A-Za-z0-9]/g, '-'), `${id(302)}.jsonl`), jsonl(transcript(id(302), { skills: ['dev-skills:dev-review-pr'], compactions: 1 })
    .map((l) => (l.compactMetadata ? { ...l, compactMetadata: { ...l.compactMetadata, trigger: 'example' } } : l))));
  const written = spawnSync(process.execPath, [EXPORT, '', argsFile], { encoding: 'utf8', env: { ...env, CLAUDE_CONFIG_DIR: c4, DEV_EXPORT_OUT: odd } });
  assert.equal(written.status, 0, written.stderr);
  for (const source of [odd, c4]) {
    const x = cli(fx, `dev-review-pr ${source}`);
    assert.equal(x.status, 1, source);
    assert.match(x.stderr, /record shape/, source);
  }
});

test('AC-4: the session view of a skill', (t) => {
  const fx = fixture(t);
  const zip = exportArchive(fx, 'all');
  const view = inProcess(fx, 'dev-review-pr').sessionView;
  assert.deepEqual(isolated(() => inProcess(fx, `dev-review-pr ${zip}`)).sessionView, view);
  // (a): bare names match any plugin prefix, prefixed names only themselves; a session with two skills counts for both.
  const n = (skill) => inProcess(fx, skill).sessionView.sessions;
  assert.deepEqual([n('dev-review-pr'), n('dev-skills:dev-review-pr'), n('dev-merge'), n('dev-skills:dev-merge'), n('dev-skills:dev-batch')], [4, 3, 2, 0, 1]);
  const s = (n2, sum, mean, median, p90, missing = 0) => ({ n: n2, sum, mean, median, p90, missing });
  assert.deepEqual(view.measures, { // (b): per session R1..R4 as listed in REVIEW_SESSIONS
    primaryTokens: s(4, 2300, 575, 300, 1600), // 100, 200, 400, 1600
    cacheRead: s(4, 19000, 4750, 4500, 9000), // 1000, 4000, 9000, 5000
    totalTokens: s(4, 21300, 5325, 5400, 9400),
    costUsd: s(3, 9, 3, 2, 6, 1), // 1, null, 2, 6
    activeSeconds: s(4, 420, 105, 30, 360), // 0, 60, 300 + 60, 0
    wallSeconds: s(4, 1680, 420, 300, 1000), // 80, 100, 500, 1000
    requests: s(4, 7, 1.75, 1.5, 3),
    compactions: s(4, 3, 0.75, 0.5, 2),
    goalNotMet: s(4, 5, 1.25, 1, 3),
    rateLimits: s(4, 3, 0.75, 0.5, 2),
    apiErrors: s(4, 1, 0.25, 0, 1),
    denials: s(4, 2, 0.5, 0.5, 1),
    toolErrors: s(4, 5, 1.25, 1, 3), // failed plus denied calls: 0, 1, 1, 3
    permissions: s(4, 5, 1.25, 1, 3), // permission decisions: 1, 0, 3, 1
  });
  assert.deepEqual([view.goalMetSessions, view.goalCheckedSessions], [2, 3]); // (c)
  assert.equal(view.baselines, undefined); // AC-6 (b): no baseline for another skill
});

test('AC-5, AC-6 (b): the dev-batch view per batch and stage, with baselines', (t) => {
  const fx = fixture(t);
  const emails = { [fx.c1]: 'one@example.com', [fx.c2]: 'two@example.com' };
  const env = { DEV_EVAL_ACCOUNTS: JSON.stringify([fx.c1, fx.c2]) };
  const { run, calls } = stubs({ emails });
  const r = isolated(() => inProcess(fx, 'dev-batch ONE@example.com', { env, run })); // (i), (j): only the stub can start a command
  assert.deepEqual(r.sessionView.baselines, [ // AC-6 (b): the coordinator values sit on the session view
    { id: 'BL-5', source: 'S1', measure: 'totalTokens per session, mean / median (n)', unit: 'million tokens',
      baseline: { coordinator: { mean: 232.3, median: 206.7, n: 4 } }, current: { coordinator: { mean: 0.909, median: 0.909, n: 1 } } },
    { id: 'BL-6', source: 'S1', measure: 'costUsd per session, mean / median (n)', unit: 'USD',
      baseline: { coordinator: { mean: 50.6, median: 47.7, n: 3 } }, current: { coordinator: { mean: 9, median: 9, n: 1 } } },
  ]);
  const [done, active] = r.batchView.batches; // (a)
  assert.deepEqual(r.batchView.batches.map((b) => [b.batch, b.repo, b.finished]), [[`${REPO}/i1`, REPO, true], [`${REPO}/i2`, REPO, false]]);
  assert.deepEqual(done.stages.refine.tasks, { // (b)
    11: { elapsedSeconds: 7200, ownerWaitSeconds: 3600, workSeconds: 3600, ownerQuestions: 1 },
    12: { elapsedSeconds: 3600, ownerWaitSeconds: 0, workSeconds: 3600, ownerQuestions: 0 },
  });
  assert.deepEqual(done.stages.implement.tasks, { // a question inside an open wait is the same wait; a wait ends at the span's end
    11: { elapsedSeconds: 10800, ownerWaitSeconds: 900, workSeconds: 9900, ownerQuestions: 1 },
    12: { elapsedSeconds: 7200, ownerWaitSeconds: 3600, workSeconds: 3600, ownerQuestions: 1 },
  });
  assert.deepEqual(Object.keys(done.stages), ['refine', 'implement', 'review', 'merge']);
  assert.deepEqual(Object.keys(active.stages), ['refine']); // implement has no stage-done
  assert.deepEqual(done.stages.review.time.workSeconds, { n: 2, sum: 7200, mean: 3600, median: 3600, p90: 3600, missing: 0 });
  const st = done.stages; // (c), (e)
  assert.deepEqual(['refine', 'implement', 'review', 'merge'].map((k) => [st[k].sessions, st[k].notInSource, st[k].extraSessions, st[k].view.sessions]),
    [[2, 0, 0, 2], [2, 0, 0, 2], [3, 0, 1, 3], [2, 1, 0, 1]]);
  assert.deepEqual(st.review.view.measures.primaryTokens, { n: 3, sum: 7000, mean: 7000 / 3, median: 2000, p90: 4000, missing: 0 });
  assert.deepEqual(st.implement.view.measures.costUsd, { n: 1, sum: 5, mean: 5, median: 5, p90: 5, missing: 1 });
  assert.deepEqual(st.review.perTask.primaryTokens, { n: 2, sum: 7000, mean: 3500, median: 3500, p90: 4000, missing: 0 }); // (d): 2000 + 1000, 4000
  assert.deepEqual(st.review.perTask.totalTokens, { n: 2, sum: 72000, mean: 36000, median: 36000, p90: 44000, missing: 0 });
  assert.deepEqual(st.merge.perTask.costUsd, { n: 1, sum: 0.5, mean: 0.5, median: 0.5, p90: 0.5, missing: 1 }); // task 12's merge has no record in the source
  assert.deepEqual(st.implement.perTask.costUsd, { n: 1, sum: 5, mean: 5, median: 5, p90: 5, missing: 1 });
  assert.deepEqual(done.github.prs, [ // (e), (f)
    { number: 21, task: 11, reviewRounds: 3, writerPhases: 2, openToMergeSeconds: 12600 },
    { number: 22, task: 12, reviewRounds: 1, writerPhases: 0, openToMergeSeconds: 7200 },
  ]);
  const { prs, ...gh } = done.github;
  assert.deepEqual(gh, {
    mergedPrs: 2, reviewRounds: { n: 2, sum: 4, mean: 2, median: 2, p90: 3, missing: 0 }, oneRoundPrs: 1, oneRoundShare: 0.5,
    writerPhases: { n: 2, sum: 2, mean: 1, median: 1, p90: 2, missing: 0 }, openToMergeSeconds: { n: 2, sum: 19800, mean: 9900, median: 9900, p90: 12600, missing: 0 },
    rounds: 4, reviewedPrs: 2, reviewPrimaryTokensPerRound: 1750,
  });
  assert.equal(done.githubError, null);
  const { costPerMergedPr, ...summary } = done.summary; // (g)
  assert.ok(Math.abs(costPerMergedPr - 17.1 / 2) < 1e-9);
  assert.deepEqual(summary, {
    mergedPrs: 2, refineToFirstMerge: { mean: 19800, median: 19800, n: 2 }, refineToLastMerge: { mean: 19800, median: 19800, n: 2 },
    totalTokensPerMergedPr: 130050, implementSessions: 2, implementSessionsGoalMet: 1, goalNotMetContinuations: 2,
    compactionsPerImplementSession: 0.5, goalMetRateWithCompaction: 1, goalMetRateWithoutCompaction: 0,
  });
  const current = Object.fromEntries(done.baselines.map((b) => [b.id, b.current])); // AC-6 (b)
  assert.deepEqual(done.baselines.map((b) => b.id), Array.from({ length: 12 }, (_, i) => `BL-${i + 1}`));
  assert.deepEqual(done.baselines.find((b) => b.id === 'BL-5').baseline, { refine: { mean: 14.3, median: 11.4, n: 39 }, implement: { mean: 37.8, median: 36.0, n: 42 },
    review: { mean: 39.2, median: 35.5, n: 39 }, merge: { mean: 10.0, median: 9.5, n: 34 } });
  assert.deepEqual(current['BL-1'], { rate: 0.5, count: 1, n: 2 });
  assert.deepEqual(current['BL-2'], { mean: 1, sum: 2, n: 2 });
  assert.deepEqual(current['BL-3'], { mean: 0.5, sum: 1, n: 2 });
  assert.deepEqual(current['BL-4'], { withCompaction: { rate: 1, count: 1, n: 1 }, withoutCompaction: { rate: 0, count: 0, n: 1 } });
  assert.deepEqual(current['BL-5'], { refine: { mean: 0.022, median: 0.022, n: 2 }, implement: { mean: 0.066, median: 0.066, n: 2 },
    review: { mean: 0.024, median: 0.022, n: 3 }, merge: { mean: 0.0055, median: 0.0055, n: 1 } });
  assert.deepEqual(current['BL-6'], { refine: { mean: 2, median: 2, n: 2 }, implement: { mean: 5, median: 5, n: 1 }, review: { mean: 7 / 3, median: 2, n: 3 },
    merge: { mean: 0.5, median: 0.5, n: 1 } });
  assert.ok(Math.abs(current['BL-7'].costUsd - 8.55) < 1e-9);
  assert.deepEqual({ ...current['BL-7'], costUsd: 8.55 }, { totalTokensMillions: 0.13005, costUsd: 8.55, n: 2 });
  assert.deepEqual(current['BL-8'], { firstMerge: { mean: 5.5, median: 5.5 }, lastMerge: { mean: 5.5, median: 5.5 }, n: 2 });
  assert.deepEqual(current['BL-9'], { reviewRoundsMean: 2, oneRoundShare: 0.5, oneRoundCount: 1, writerPhasesMean: 1, writerPhasesSum: 2, n: 2 });
  assert.deepEqual(current['BL-10'], { mean: 2.75, median: 2.75, n: 2 });
  assert.deepEqual(current['BL-11'], { review: { target: 'PR', mean: 3500, median: 3500, n: 2, cacheReadMean: 32500 },
    refine: { target: 'issue', mean: 2000, median: 2000, n: 2, cacheReadMean: 20000 }, merge: { target: 'PR', mean: 500, median: 500, n: 1, cacheReadMean: 5000 } });
  assert.deepEqual(current['BL-12'], { value: 1750, rounds: 4, prs: 2 });
  // A measure without a value keeps its baseline with current null.
  const activeCurrent = Object.fromEntries(active.baselines.map((b) => [b.id, b.current]));
  for (const k of ['BL-1', 'BL-2', 'BL-3', 'BL-4', 'BL-7', 'BL-8', 'BL-9', 'BL-10', 'BL-12']) assert.equal(activeCurrent[k], null, k);
  assert.deepEqual(activeCurrent['BL-5'], { refine: { mean: 0.0088, median: 0.0088, n: 1 }, implement: null, review: null, merge: null });
  assert.deepEqual(active.github, { prs: [], mergedPrs: 0, reviewRounds: { n: 0, sum: null, mean: null, median: null, p90: null, missing: 0 }, oneRoundPrs: 0,
    oneRoundShare: null, writerPhases: { n: 0, sum: null, mean: null, median: null, p90: null, missing: 0 },
    openToMergeSeconds: { n: 0, sum: null, mean: null, median: null, p90: null, missing: 0 }, rounds: 0, reviewedPrs: 0, reviewPrimaryTokensPerRound: null });
  // (i): two account checks, then each PR's pull, comments and reviews pages, all plain `gh api <path>` reads.
  assert.deepEqual(calls.map((c) => c.join(' ')), [
    'claude auth status --json', 'claude auth status --json',
    `gh api ${P}/pulls/21`, `gh api ${page(`${P}/issues/21/comments`)}`, `gh api ${page(`${P}/issues/21/comments`, 2)}`, `gh api ${page(`${P}/pulls/21/reviews`)}`,
    `gh api ${P}/pulls/22`, `gh api ${page(`${P}/issues/22/comments`)}`, `gh api ${page(`${P}/pulls/22/reviews`)}`,
  ]);
  for (const c of calls) assert.ok(c[0] === 'claude' || (c.length === 3 && c[1] === 'api' && !/^-/.test(c[2])), c.join(' '));

  // (h): one failing call nulls that batch's GitHub facts and keeps every other measure.
  const failing = stubs({ emails, failOn: `${P}/pulls/22/reviews` });
  const f = isolated(() => inProcess(fx, 'dev-batch ONE@example.com', { env, run: failing.run })).batchView.batches[0];
  assert.equal(f.github, null);
  assert.equal(f.githubError, `gh api ${page(`${P}/pulls/22/reviews`)} failed: HTTP 502: stub has no answer for ${page(`${P}/pulls/22/reviews`)}`);
  assert.deepEqual([f.stages, f.summary], [done.stages, done.summary]);
  const fc = Object.fromEntries(f.baselines.map((b) => [b.id, b.current]));
  assert.deepEqual([fc['BL-9'], fc['BL-10'], fc['BL-12'], fc['BL-1']], [null, null, null, current['BL-1']]);
  // (a): an archive source, or another skill, has no batch view.
  assert.equal(inProcess(fx, `dev-batch ${exportArchive(fx, 'all')}`).batchView, null);
  assert.equal(inProcess(fx, 'dev-review-pr').batchView, null);
});

test('AC-5 (i): through the CLI, the only commands are the stubbed gh api reads and claude auth status', (t) => {
  const fx = fixture(t);
  const bin = join(fx.root, 'bin'), answers = join(fx.root, 'answers'), log = join(fx.root, 'calls.log');
  for (const [path, body] of Object.entries(GH)) write(join(answers, `${path.replace(/[/?=&]/g, '_')}.json`), JSON.stringify(body));
  write(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "gh $*" >> "${log}"\nf="${answers}/$(printf '%s' "$2" | tr '/?=&' '____').json"\n[ "$1" = api ] && [ -f "$f" ] && exec cat "$f"\necho "stub: no answer" >&2\nexit 1\n`);
  write(join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\n' "claude $*" >> "${log}"\ncase "$CLAUDE_CONFIG_DIR" in *-two) echo '{"loggedIn":true,"email":"two@example.com"}';; *) echo '{"loggedIn":true,"email":"one@example.com"}';; esac\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'claude'), 0o755);
  const r = cli(fx, 'dev-batch one@example.com', { PATH: `${bin}:${process.env.PATH}`, DEV_EVAL_ACCOUNTS: `${fx.c1},${fx.c2}` });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.result.batchView.batches[0].github.prs.map((p) => p.reviewRounds), [3, 1]);
  assert.equal(r.result.batchView.batches[0].summary.costPerMergedPr, 8.55); // the CLI rounds to 4 decimals
  const lines = readFileSync(log, 'utf8').trimEnd().split('\n');
  assert.deepEqual(lines.slice(0, 2), ['claude auth status --json', 'claude auth status --json']);
  assert.equal(lines.length, 9);
  for (const l of lines.slice(2)) assert.match(l, /^gh api repos\/example-org\/example-repo\/(?:pulls|issues)\/\d+(?:\/(?:comments|reviews)\?per_page=100&page=\d)?$/);
});

test('AC-6 (a): baselines.json holds exactly the anonymised table', () => {
  const text = readFileSync(BASELINES, 'utf8');
  const b = JSON.parse(text);
  assert.deepEqual(Object.keys(b.sources), ['S1', 'S2']);
  assert.match(b.sources.S1.description, /230 Claude sessions on two accounts, 27 issues and 36 merged PRs/);
  assert.deepEqual([b.sources.S1.from, b.sources.S1.to, b.sources.S2.from, b.sources.S2.to], ['2026-11-07T07:40Z', '2026-11-13T04:00Z', '2026-11-23T07:00Z', '2026-11-25T08:30Z']);
  assert.match(b.sources.S2.description, /from its load to the next user input or skill load/);
  const v = (x) => x.values;
  const byId = Object.fromEntries(b.baselines.map((x) => [x.id, x]));
  assert.deepEqual(Object.keys(byId), Array.from({ length: 12 }, (_, i) => `BL-${i + 1}`));
  assert.deepEqual(b.baselines.map((x) => x.source), [...Array(10).fill('S1'), 'S2', 'S2']);
  assert.deepEqual(v(byId['BL-1']), { rate: 0.452, count: 19, n: 42 });
  assert.deepEqual(v(byId['BL-2']), { mean: 8.0, sum: 336, n: 42 });
  assert.deepEqual(v(byId['BL-3']), { mean: 1.21, sum: 51, n: 42 });
  assert.deepEqual(v(byId['BL-4']), { withCompaction: { rate: 0.536, count: 15, n: 28 }, withoutCompaction: { rate: 0.333, count: 4, n: 12 } });
  assert.deepEqual(v(byId['BL-5']), { implement: { mean: 37.8, median: 36.0, n: 42 }, review: { mean: 39.2, median: 35.5, n: 39 }, refine: { mean: 14.3, median: 11.4, n: 39 },
    merge: { mean: 10.0, median: 9.5, n: 34 }, coordinator: { mean: 232.3, median: 206.7, n: 4 } });
  assert.deepEqual(v(byId['BL-6']), { implement: { mean: 17.0, median: 15.6, n: 42 }, review: { mean: 15.8, median: 14.0, n: 39 }, refine: { mean: 8.9, median: 6.8, n: 39 },
    merge: { mean: 3.9, median: 3.8, n: 34 }, coordinator: { mean: 50.6, median: 47.7, n: 3 } });
  assert.deepEqual(v(byId['BL-7']), { totalTokensMillions: 152.7, costUsd: 63.0, n: 36 });
  assert.deepEqual(v(byId['BL-8']), { firstMerge: { mean: 13.3, median: 6.2 }, lastMerge: { mean: 17.3, median: 10.8 }, n: 27 });
  assert.deepEqual(v(byId['BL-9']), { reviewRoundsMean: 2.3, oneRoundShare: 0.194, oneRoundCount: 7, writerPhasesMean: 1.33, writerPhasesSum: 48, n: 36 });
  assert.deepEqual(v(byId['BL-10']), { mean: 3.7, median: 1.9, n: 36 });
  assert.deepEqual(v(byId['BL-11']), { review: { target: 'PR', mean: 563987, median: 478085, n: 28, cacheReadMean: 30044738 },
    refine: { target: 'issue', mean: 206904, median: 181050, n: 20, cacheReadMean: 5697866 }, merge: { target: 'PR', mean: 139018, median: 134103, n: 23, cacheReadMean: 6088230 } });
  assert.deepEqual(v(byId['BL-12']), { value: 181513, rounds: 87, prs: 28 });
  assert.deepEqual(b.baselines.map((x) => x.unit), ['share of implement sessions', 'checks per session', 'compactions per session', 'share of implement sessions',
    'million tokens', 'USD', 'million tokens; USD', 'hours', 'rounds; share of merged PRs; writer phases', 'hours', 'tokens', 'tokens per round']);
  assert.doesNotMatch(text, /https?:|www\.|github\.com|\/home\/|\/Users\/|[A-Za-z]:\\|@|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/); // no URL, repository, path or address
});

test('AC-7 (a): the non-test scripts write no file and open no connection', () => {
  const dir = new URL('./', import.meta.url).pathname;
  const sources = readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));
  assert.deepEqual(sources, ['eval.mjs']);
  for (const f of sources) {
    const text = readFileSync(join(dir, f), 'utf8');
    assert.doesNotMatch(text, /\b(?:writeFile|appendFile|mkdir|mkdtemp|rename|rm|rmdir|unlink|copyFile|cp|symlink|truncate|chmod|chown|utimes)(?:Sync)?\b|createWriteStream/, f);
    assert.doesNotMatch(text, /node:(?:http|https|net|tls|dgram)\b|\bfetch\(/, f);
  }
});
