import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { summarizeTranscript } from '../../dev-batch/scripts/metrics.mjs';

const SCRIPT = new URL('./export.mjs', import.meta.url).pathname;
const SKILL_DIR = new URL('../', import.meta.url).pathname;

// Synthetic values only: made-up ids, example.com addresses and example-org/example-repo.
const S1 = '0a1b2c3d-0000-4000-8000-000000000001';
const S2 = '0a1b2c3d-0000-4000-8000-000000000002';
const S3 = '0a1b2c3d-0000-4000-8000-000000000003';
const ACCOUNT = '5e1f0000-aaaa-4bbb-8ccc-0000000000ac';
const ORG = '5e1f0000-aaaa-4bbb-8ccc-00000000000c';
const AGENT = 'example-agent-name';
const PROMPT = 'Plan the quarterly widget review';
const ASSISTANT_TEXT = 'Assistant reply about the widget plan';
const EMAIL = 'someone@example.com';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJleGFtcGxlIn0.c2lnbmF0dXJl';
const SK = 'sk-EXAMPLEexample0000';
const ASSIGN = 'EXAMPLE_TOKEN=example-assigned-value';
const ENV_USER = 'user-env-value-0001';
const ENV_PROJECT = 'project-env-value-0002';
const ENV_SHORT = 'short7c'; // 7 characters: below the 8-character floor, so it stays
const PR = 'https://github.com/example-org/example-repo/pull/7';
const ENTRIES = ['manifest.json', 'metrics.jsonl', 'report.md'];

const at = (day, min, sec = 0) => `2026-01-0${day}T${String(9 + Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}:${String(sec).padStart(2, '0')}.000Z`;
const usage = (i, o, w, r) => ({ input_tokens: i, output_tokens: o, cache_creation_input_tokens: w, cache_read_input_tokens: r });
const toolUse = (base, min, msg, id, name, input = {}) => ({ ...base, type: 'assistant', timestamp: at(1, min), message: { id: msg, model: 'claude-example-1', usage: usage(10, 5, 0, 100), content: [{ type: 'tool_use', id, name, input }] } });
const result = (base, min, id, content, extra = {}) => ({ ...base, type: 'user', timestamp: at(1, min), ...extra, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(extra.is_error ? { is_error: true } : {}) }] } });

function fixture(t, { s1Extra = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dev-export-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home', 'example'), config = join(home, '.claude');
  const A = join(home, 'work', 'example-repo'), A2 = join(A, 'packages', 'web'), B = join(home, 'work', 'other-repo');
  const write = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
  const jsonl = (objs) => objs.map((o) => `${JSON.stringify(o)}\n`).join('');
  const transcript = (cwd, id) => join(config, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
  const fileText = `# Notes\nAPI_KEY=abc123example\ncontact ${EMAIL}\nconfig at ${home}/.example\nbase ${ENV_USER}\nline six of the file`;
  const bashOut = `deploy key ${SK}\nproject ${ENV_PROJECT}\nowner ${EMAIL}\nlog at ${home}/logs/run.log\nexit 0`;
  const b = { sessionId: S1, cwd: A, gitBranch: 'feature/one', version: '2.1.0', entrypoint: 'cli', userType: 'external' };
  const s1 = [
    { type: 'agent-name', agentName: AGENT, sessionId: S1 },
    { type: 'custom-title', customTitle: 'First title', sessionId: S1 },
    { ...b, type: 'user', timestamp: at(1, 0), message: { role: 'user', content: '<command-message>goal</command-message>\n<command-name>/goal</command-name>\n<command-args>finish the plan</command-args>' } },
    { ...b, type: 'user', timestamp: at(1, 1), message: { role: 'user', content: `${PROMPT}. Mail ${EMAIL}; notes in ${home}/notes.txt; keys ${JWT} ${SK} ${ASSIGN}; base ${ENV_USER}; project ${ENV_PROJECT}; short ${ENV_SHORT}; repo example-org/example-repo in ${A}.` } },
    { ...b, type: 'assistant', timestamp: at(1, 2), message: { id: 'msg_01', model: 'claude-example-1', usage: usage(100, 10, 50, 1000), content: [{ type: 'text', text: ASSISTANT_TEXT }] } },
    { ...b, type: 'assistant', timestamp: at(1, 2, 5), message: { id: 'msg_01', model: 'claude-example-1', usage: usage(100, 20, 50, 1000), content: [{ type: 'tool_use', id: 'toolu_skill', name: 'Skill', input: { skill: 'dev-skills:dev-example' } }] } },
    toolUse(b, 3, 'msg_02', 'toolu_read', 'Read', { file_path: `${A}/notes.md` }),
    result(b, 4, 'toolu_read', fileText, { permissionDecision: { decision: 'accept', source: 'rule', reasonCode: 'rule' } }),
    toolUse(b, 5, 'msg_03', 'toolu_bash', 'Bash', { command: `cat ${home}/.example/config` }),
    { ...result(b, 6, 'toolu_bash', [{ type: 'text', text: bashOut }], { permissionDecision: { decision: 'accept', source: 'user_temporary', grantScope: 'once', reasonCode: 'hook:PreToolUse' } }), toolUseResult: { stdout: bashOut, stderr: '' } },
    toolUse(b, 7, 'msg_04', 'toolu_mcp', 'mcp__example__lookup', { q: 'widgets' }),
    result(b, 8, 'toolu_mcp', 'ok', { permissionDecision: { decision: 'accept', source: 'rule', reasonCode: 'rule' } }),
    toolUse(b, 9, 'msg_05', 'toolu_fail', 'Bash', { command: 'false' }),
    result(b, 10, 'toolu_fail', 'Exit code 1', { is_error: true }),
    toolUse(b, 11, 'msg_06', 'toolu_denied', 'Bash', { command: 'rm -r build' }),
    result(b, 12, 'toolu_denied', 'Permission to use Bash has been denied.', { is_error: true, permissionDecision: { decision: 'reject', source: 'user_temporary', grantScope: 'once', reasonCode: 'hook:PreToolUse' } }),
    { type: 'system', subtype: 'compact_boundary', timestamp: at(1, 13), compactMetadata: { trigger: 'auto', preTokens: 150000, postTokens: 12000 } },
    { type: 'attachment', timestamp: at(1, 14), attachment: { type: 'goal_status', met: true } },
    { ...b, type: 'assistant', timestamp: at(1, 15), isApiErrorMessage: true, error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Rate limit reached' }] } },
    { ...b, type: 'assistant', timestamp: at(1, 16), isApiErrorMessage: true, error: 'server_error', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 529 Overloaded' }] } },
    { type: 'system', subtype: 'informational', timestamp: at(1, 17), oauthAccount: { accountUuid: ACCOUNT, organizationUuid: ORG, emailAddress: EMAIL } },
    { type: 'pr-link', timestamp: at(1, 18), sessionId: S1, prNumber: 7, prUrl: PR, prRepository: 'example-org/example-repo' },
    { ...b, gitBranch: 'main', version: '2.1.2', type: 'user', timestamp: at(1, 19), message: { role: 'user', content: 'Thanks' } },
    { type: 'pr-link', timestamp: at(1, 20), sessionId: S1, prNumber: 7, prUrl: PR, prRepository: 'example-org/example-repo' },
    { type: 'custom-title', customTitle: 'Second title', sessionId: S1 },
    { type: 'cost-state', timestamp: at(1, 21), totalCostUSD: 1.25 },
    { type: 'last-prompt', lastPrompt: PROMPT, sessionId: S1 },
    ...s1Extra,
  ];
  const sb = { sessionId: S1, cwd: A, gitBranch: 'main', isSidechain: true, agentId: 'a1b2c3d4' };
  const sub = [
    { ...sb, type: 'user', timestamp: at(1, 5, 1), message: { role: 'user', content: `Search ${A} for widgets` } },
    { ...sb, type: 'assistant', timestamp: at(1, 5, 10), message: { id: 'msg_sub1', model: 'claude-example-2', usage: usage(30, 5, 0, 200), content: [{ type: 'tool_use', id: 'toolu_grep', name: 'Grep', input: { pattern: 'widget' } }] } },
    { ...sb, type: 'user', timestamp: at(1, 5, 20), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_grep', content: 'no matches' }] } },
  ];
  const simple = (id, cwd, day, branch, prompt) => [
    { sessionId: id, cwd, gitBranch: branch, version: '2.1.1', entrypoint: 'cli', type: 'user', timestamp: at(day, 0), message: { role: 'user', content: prompt } },
    { sessionId: id, cwd, gitBranch: branch, type: 'assistant', timestamp: at(day, 10), message: { id: `msg_${day}`, model: 'claude-example-1', usage: usage(5, 5, 0, 50), content: [{ type: 'tool_use', id: `toolu_${day}`, name: 'Read', input: { file_path: `${cwd}/README.md` } }] } },
  ];
  const s1File = transcript(A, S1), subFile = join(dirname(s1File), S1, 'subagents', 'agent-a1b2c3d4.jsonl');
  write(s1File, `${jsonl(s1)}{"type":"user","timest`); // a truncated last line
  write(subFile, jsonl(sub));
  write(transcript(A2, S2), jsonl(simple(S2, A2, 3, 'feature/two', 'Second session prompt')));
  write(transcript(B, S3), jsonl(simple(S3, B, 5, 'main', 'Third session prompt')));
  write(join(config, 'settings.json'), JSON.stringify({ env: { EXAMPLE_BASE: ENV_USER, EXAMPLE_FLAG: '1', EXAMPLE_SHORT: ENV_SHORT } }));
  write(join(A, '.claude', 'settings.json'), JSON.stringify({ env: { EXAMPLE_PROJECT: ENV_PROJECT } }));
  return { root, home, config, A, A2, B, s1File, subFile, fileText, bashOut };
}

function snapshot(dir, out = new Map()) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) snapshot(p, out);
    else if (e.isFile()) out.set(p, createHash('sha256').update(readFileSync(p)).digest('hex')); // a symlink's target is checked where it lives
  }
  return out;
}

// Reads a zip back: central directory, local headers, inflate, CRC.
function unzip(file) {
  const b = readFileSync(file);
  const eocd = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const entries = new Map();
  for (let i = 0, p = b.readUInt32LE(eocd + 16); i < b.readUInt16LE(eocd + 10); i++) {
    assert.equal(b.readUInt32LE(p), 0x02014b50);
    const csize = b.readUInt32LE(p + 20), usize = b.readUInt32LE(p + 24), nlen = b.readUInt16LE(p + 28), local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nlen);
    assert.equal(b.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const data = zlib.inflateRawSync(b.subarray(start, start + csize));
    assert.equal(data.length, usize);
    if (zlib.crc32) assert.equal(zlib.crc32(data), b.readUInt32LE(p + 16));
    entries.set(name, data.toString('utf8'));
    p += 46 + nlen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return entries;
}

// Every run checks AC-6 (a): the fixture stays byte-identical and the only new file is the archive (none on failure).
// Each run gets its own DEV_EXPORT_OUT, since default names repeat within one second; the AC-2 (d) test unsets it.
let runs = 0;
function run(fx, args = '', { session = S1, env = {} } = {}) {
  const argsFile = join(fx.root, 'args.txt');
  writeFileSync(argsFile, args);
  const before = snapshot(fx.root);
  const r = spawnSync(process.execPath, [SCRIPT, session, argsFile], {
    cwd: fx.root, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: fx.home, CLAUDE_CONFIG_DIR: fx.config, DEV_EXPORT_OUT: join(fx.root, 'out', `${++runs}.zip`), ...env },
  });
  const after = snapshot(fx.root);
  for (const [p, h] of before) assert.equal(after.get(p), h, `${p} changed`);
  const added = [...after.keys()].filter((p) => !before.has(p));
  if (r.status !== 0) {
    assert.deepEqual(added, [], 'a failed run leaves no file');
    assert.equal(r.stderr.trimEnd().split('\n').length, 1, `one stderr line: ${r.stderr}`);
    assert.match(r.stderr, /^dev-export: /);
    return r;
  }
  const out = r.stdout.split('\n')[0];
  assert.ok(isAbsolute(out));
  assert.deepEqual(added, [out]);
  const entries = unzip(out);
  return { ...r, out, entries, manifest: JSON.parse(entries.get('manifest.json')), recs: entries.get('metrics.jsonl').trimEnd().split('\n').map((l) => JSON.parse(l)) };
}
const ids = (r) => r.recs.map((x) => x.sessionId);
const lines = (file) => readFileSync(file, 'utf8').split('\n');

test('#90 AC-1: the scope selects sessions; this session by default', (t) => {
  const fx = fixture(t);
  assert.deepEqual(ids(run(fx)), [S1]); // (a)
  assert.deepEqual(ids(run(fx, '', { session: S3 })), [S3]);
  const project = run(fx, `project=${fx.A}`); // (b): the path and a folder below it
  assert.deepEqual(ids(project), [S1, S2]);
  assert.deepEqual(project.manifest.scope, { kind: 'filter', project: 'project-1', since: null });
  assert.deepEqual(ids(run(fx, `project=${fx.A2}`)), [S2]);
  assert.deepEqual(ids(run(fx, 'since=2026-01-03')), [S2, S3]); // (c): on or after the UTC date
  const both = run(fx, `project=${fx.A} since=2026-01-03`); // (d)
  assert.deepEqual(ids(both), [S2]);
  assert.deepEqual(both.manifest.scope, { kind: 'filter', project: 'project-2', since: '2026-01-03' });
  const all = run(fx, 'all', { session: '' }); // (e)
  assert.deepEqual(ids(all), [S1, S2, S3]);
  assert.deepEqual(all.manifest.scope, { kind: 'all', project: null, since: null });
});

test('#90 AC-1 (f): usage errors exit 2 with one stderr line and write no file', (t) => {
  const fx = fixture(t);
  const cases = [
    [`all project=${fx.A}`], ['all since=2026-01-01'], ['since=2026-02-30'], ['since=yesterday'], ['bogus=1'], ['transcripts=maybe'], ['all all'],
    ['', ''], // no scope argument and an empty session id
    ['', '0a1b2c3d-0000-4000-8000-0000000000ff'], // a session id with no transcript
    ['since=2027-01-01'], [`project=${fx.home}/work/missing`], // scopes that select no session
  ];
  for (const [args, session = S1] of cases) assert.equal(run(fx, args, { session }).status, 2, `${args} / ${session}`);
  assert.equal(run(fx, '', { env: { DEV_EXPORT_LABELS: 'not-a-pair' } }).status, 2);
});

test('#90 AC-2: a zip in format dev-export version 1', (t) => {
  const fx = fixture(t);
  const r = run(fx);
  assert.deepEqual([...r.entries.keys()].sort(), ENTRIES); // (a)
  const m = r.manifest; // (b)
  assert.deepEqual(Object.keys(m), ['format', 'version', 'createdAt', 'plugin', 'scope', 'contents', 'sessions', 'files']);
  assert.equal(m.format, 'dev-export');
  assert.equal(m.version, 1);
  assert.match(m.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const version = JSON.parse(readFileSync(new URL('../../../.claude-plugin/plugin.json', import.meta.url), 'utf8')).version;
  assert.equal(m.plugin, `dev-skills ${version}`);
  assert.deepEqual(m.scope, { kind: 'session', project: null, since: null });
  assert.deepEqual(m.contents, ['metrics']);
  assert.equal(m.sessions, 1);
  assert.deepEqual(m.files.map((f) => f.path), ['metrics.jsonl', 'report.md']);
  for (const f of m.files) {
    const data = Buffer.from(r.entries.get(f.path));
    assert.equal(f.bytes, data.length);
    assert.equal(f.sha256, createHash('sha256').update(data).digest('hex'));
  }
  const doc = readFileSync(join(SKILL_DIR, 'references', 'archive.md'), 'utf8'); // (g): the reader's contract names every entry and field
  for (const k of [...ENTRIES, 'transcripts/<sessionId>.jsonl', ...Object.keys(m), ...Object.keys(m.scope).map((k) => `scope.${k}`), ...Object.keys(r.recs[0])]) assert.ok(doc.includes(`\`${k}\``), k);
  assert.match(doc, /Stop, without reading further, when `format` is not `"dev-export"` or when `version` is greater/);
  assert.equal(r.recs.length, m.sessions); // (c)
  assert.equal(run(fx, 'all', { session: '' }).recs.length, 3);
  const py = spawnSync('python3', ['-I', '-m', 'zipfile', '-t', r.out], { encoding: 'utf8' });
  if (!py.error) assert.equal(py.status, 0, py.stderr); // an independent zip reader accepts the archive
});

test('#90 AC-2 (d): out=, then DEV_EXPORT_OUT, then <config dir>/exports/', (t) => {
  const fx = fixture(t);
  const stamp = /dev-export-\d{8}T\d{6}Z\.zip$/;
  assert.equal(run(fx, `out=${fx.root}/given/a.zip`, { env: { DEV_EXPORT_OUT: `${fx.root}/env.zip` } }).out, `${fx.root}/given/a.zip`);
  assert.equal(run(fx, 'out=rel.zip').out, `${fx.root}/rel.zip`);
  const dir = run(fx, `out=${fx.root}/folder/`).out; // a folder gets the default file name
  assert.equal(dirname(dir), `${fx.root}/folder`);
  assert.match(dir, stamp);
  assert.equal(run(fx, '', { env: { DEV_EXPORT_OUT: `${fx.root}/env.zip` } }).out, `${fx.root}/env.zip`);
  const alt = join(fx.root, 'alt-config');
  cpSync(fx.config, alt, { recursive: true });
  const viaConfig = run(fx, '', { env: { CLAUDE_CONFIG_DIR: alt, DEV_EXPORT_OUT: undefined } }).out;
  assert.equal(dirname(viaConfig), join(alt, 'exports'));
  assert.match(viaConfig, stamp);
  const viaHome = run(fx, '', { env: { CLAUDE_CONFIG_DIR: undefined, DEV_EXPORT_OUT: undefined } }).out;
  assert.equal(dirname(viaHome), join(fx.home, '.claude', 'exports'));
  assert.match(viaHome, stamp);
});

test('#90 AC-2 (e) and (f): an existing file is kept; failures leave nothing', (t) => {
  const fx = fixture(t);
  writeFileSync(join(fx.root, 'exists.zip'), 'keep me');
  const r = run(fx, `out=${fx.root}/exists.zip`); // run() checks the file is byte-identical and nothing else appeared
  assert.equal(r.status, 2);
  assert.equal(readFileSync(join(fx.root, 'exists.zip'), 'utf8'), 'keep me');
});

test('#90 AC-3: the metrics record', (t) => {
  const fx = fixture(t);
  const [rec] = run(fx).recs;
  assert.deepEqual(Object.keys(rec), ['sessionId', 'project', 'title', 'branches', 'prLinks', 'claudeCodeVersion', 'entrypoint', 'models', 'startedAt', 'endedAt',
    'activeSeconds', 'requests', 'tokens', 'costUsd', 'peakContext', 'compactions', 'goal', 'rateLimits', 'apiErrors', 'denials', 'subagents', 'skills', 'tools', 'toolErrors', 'permissions']);
  const summary = JSON.parse(JSON.stringify(summarizeTranscript(lines(fx.s1File), [lines(fx.subFile)])));
  for (const k of Object.keys(summary)) assert.deepEqual(rec[k], summary[k], k);
  assert.equal(Object.keys(summary).length, 13);
  assert.deepEqual({ requests: rec.requests, denials: rec.denials, rateLimits: rec.rateLimits, apiErrors: rec.apiErrors, goal: rec.goal, costUsd: rec.costUsd, compactions: rec.compactions.length },
    { requests: 7, denials: 1, rateLimits: 1, apiErrors: 1, goal: { met: 1, notMet: 0 }, costUsd: 1.25, compactions: 1 });
  assert.deepEqual(rec.models, ['claude-example-1', 'claude-example-2']);
  assert.equal(rec.startedAt, at(1, 0));
  assert.equal(rec.endedAt, at(1, 21));
  assert.deepEqual(Object.fromEntries(Object.entries(rec).filter(([k]) => !(k in summary))), {
    sessionId: S1, project: 'project-1', title: 'Second title', branches: ['feature/one', 'main'], prLinks: [PR], // (e)
    claudeCodeVersion: '2.1.2', entrypoint: 'cli', subagents: 1,
    skills: { goal: 1, 'dev-skills:dev-example': 1 },
    tools: { Skill: 1, Read: 1, Bash: 3, mcp__example__lookup: 1, Grep: 1 },
    toolErrors: { Bash: 2 },
    permissions: [
      { decision: 'accept', source: 'rule', reasonCode: 'rule', count: 2 },
      { decision: 'accept', source: 'user_temporary', reasonCode: 'hook:PreToolUse', count: 1 },
      { decision: 'reject', source: 'user_temporary', reasonCode: 'hook:PreToolUse', count: 1 },
    ],
  });
});

test('#90 AC-3 (b): project labels from DEV_EXPORT_LABELS, else project-<n> by start time', (t) => {
  const fx = fixture(t);
  assert.deepEqual(run(fx, 'all').recs.map((r) => r.project), ['project-1', 'project-2', 'project-3']);
  const labelled = run(fx, 'all', { env: { DEV_EXPORT_LABELS: '~/work/example-repo=P1, example-org/example-repo=P2' } });
  assert.deepEqual(labelled.recs.map((r) => r.project), ['P1', 'P1', 'project-1']); // S2's cwd is below the labelled path
  assert.deepEqual(run(fx, `project=${fx.A}`, { env: { DEV_EXPORT_LABELS: `${fx.A}=P1` } }).manifest.scope.project, 'P1');
});

test('#90 AC-3 (c): a metrics-only archive holds no private fixture text', (t) => {
  const fx = fixture(t);
  for (const args of ['', 'all']) {
    const text = [...run(fx, args).entries.values()].join('\n');
    for (const s of [AGENT, fx.A, fx.home, ACCOUNT, ORG, PROMPT, EMAIL, ASSISTANT_TEXT, 'Second session prompt', 'finish the plan']) assert.ok(!text.includes(s), s);
  }
});

test('#90 AC-3 (d): a value of the wrong shape stops the export with exit 1', (t) => {
  const bad = [
    ...['bad/tool', 'bad@tool', 'bad~tool', 'bad tool'].map((name) => [toolUse({}, 30, 'msg_bad', 'toolu_bad', name), 'tools']),
    [{ type: 'user', timestamp: at(1, 30), gitBranch: 'bad branch', message: { role: 'user', content: 'x' } }, 'branches'],
    [{ type: 'pr-link', timestamp: at(1, 30), prUrl: 'https://gitlab.example.com/example-org/example-repo/-/merge_requests/1' }, 'prLinks'],
    [{ type: 'custom-title', customTitle: 'line one\nline two' }, 'title'],
  ];
  for (const [line, field] of bad) {
    const r = run(fixture(t, { s1Extra: [line] }));
    assert.equal(r.status, 1, field);
    assert.ok(r.stderr.includes(S1) && r.stderr.includes(`field ${field} `), r.stderr);
  }
});

test('#90 AC-4: report.md lists every name and says the archive stays local', (t) => {
  const fx = fixture(t);
  const r = run(fx, 'all', { session: '' });
  const report = r.entries.get('report.md');
  for (const s of ['all sessions of this account', '| Sessions | 3 |', `| First timestamp | ${at(1, 0)} |`, `| Last timestamp | ${at(5, 10)} |`]) assert.ok(report.includes(s), s);
  const values = new Set(r.recs.flatMap((x) => [x.project, x.title, ...x.branches, ...x.prLinks, ...x.models, ...Object.keys(x.skills), ...Object.keys(x.tools)]).filter(Boolean));
  for (const v of values) assert.ok(report.includes(`- ${v}\n`), v); // (a)
  assert.ok(!report.includes('First title')); // an earlier title is not in a metrics-only archive, so not in its report
  assert.match(report, /written on this machine .* and was not uploaded\. Read this report before you share the archive/); // (b)
  assert.ok(!report.includes('Redactions per session'));
  const archived = run(fx, 'all transcripts=yes', { session: '', env: { DEV_EXPORT_LABELS: 'example-org/example-repo=P2' } });
  const withTranscripts = archived.entries.get('report.md'); // (c)
  // (a) with transcripts: also the names only the transcripts hold, an earlier title, a label used only there and every archived model
  const models = new Set([...archived.entries].filter(([k]) => k.startsWith('transcripts/'))
    .flatMap(([, v]) => v.trimEnd().split('\n').map((l) => JSON.parse(l).message?.model)).filter((m) => typeof m === 'string'));
  assert.ok(models.has('<synthetic>')); // the fixture's API-error records, which the metrics leave out
  for (const v of [...values, ...models, 'First title', 'P2', 'https://github.com/P2/pull/7']) assert.ok(withTranscripts.includes(`- ${v}\n`), v);
  assert.ok(withTranscripts.includes('| Session | token | env | email | home | label |'));
  const row = withTranscripts.split('\n').find((l) => l.startsWith(`| ${S1} |`)).split('|').slice(2, -1).map((x) => Number(x));
  assert.equal(row.length, 5);
  assert.equal(row[2], 5); // the fixture's five email addresses in S1
  assert.ok(row.slice(0, 4).every((n) => n > 0));
  for (const s of [S2, S3]) assert.ok(withTranscripts.includes(`| ${s} |`));
});

test('#90 AC-5: transcripts only with transcripts=yes, redacted', (t) => {
  const fx = fixture(t);
  const env = { DEV_EXPORT_LABELS: `${fx.A}=P1,example-org/example-repo=P2` };
  assert.ok(![...run(fx, 'all', { env }).entries.keys()].some((k) => k.startsWith('transcripts/'))); // (a)
  assert.ok(![...run(fx, 'all transcripts=no', { env }).entries.keys()].some((k) => k.startsWith('transcripts/')));
  const r = run(fx, 'all transcripts=yes', { env });
  const names = [`transcripts/${S1}.jsonl`, `transcripts/${S1}/subagents/agent-a1b2c3d4.jsonl`, `transcripts/${S2}.jsonl`, `transcripts/${S3}.jsonl`];
  assert.deepEqual([...r.entries.keys()].sort(), [...ENTRIES, ...names].sort()); // (b)
  assert.deepEqual(r.manifest.contents, ['metrics', 'transcripts']);
  assert.deepEqual(r.manifest.files.map((f) => f.path), [...names, 'metrics.jsonl', 'report.md']);
  const all = names.map((n) => r.entries.get(n)).join('\n');
  for (const s of [JWT, SK, 'example-assigned-value', ENV_USER, ENV_PROJECT, EMAIL, fx.home, 'example-org/example-repo', 'abc123example']) assert.ok(!all.includes(s), s); // (c)
  const s1 = r.entries.get(names[0]).trimEnd().split('\n').map((l) => JSON.parse(l));
  assert.equal(s1.length, lines(fx.s1File).length - 1); // the truncated last line is left out
  const prompt = s1.find((o) => o.timestamp === at(1, 1));
  assert.equal(prompt.message.content, `${PROMPT}. Mail [REDACTED:email]; notes in ~/notes.txt; keys [REDACTED:token] [REDACTED:token] [REDACTED:token] base [REDACTED:env]; project [REDACTED:env]; short ${ENV_SHORT}; repo P2 in P1.`);
  assert.equal(prompt.cwd, 'P1');
  assert.equal(JSON.parse(r.entries.get(`transcripts/${S2}.jsonl`).split('\n')[0]).cwd, 'P1/packages/web');
  assert.equal(JSON.parse(r.entries.get(`transcripts/${S3}.jsonl`).split('\n')[0]).cwd, '~/work/other-repo');
  assert.ok(r.entries.get(names[1]).includes('Search P1 for widgets'));
  // (f): a file's contents and a command's output are kept, with each of the four replaced
  const read = s1.find((o) => o.message?.content?.[0]?.tool_use_id === 'toolu_read').message.content[0].content;
  assert.equal(read, '# Notes\n[REDACTED:token]\ncontact [REDACTED:email]\nconfig at ~/.example\nbase [REDACTED:env]\nline six of the file');
  const bash = s1.find((o) => o.message?.content?.[0]?.tool_use_id === 'toolu_bash');
  const bashRedacted = 'deploy key [REDACTED:token]\nproject [REDACTED:env]\nowner [REDACTED:email]\nlog at ~/logs/run.log\nexit 0';
  assert.equal(bash.message.content[0].content[0].text, bashRedacted);
  assert.equal(bash.toolUseResult.stdout, bashRedacted);
  // metrics keep branches and PR links as recorded (AC-3 (e))
  assert.deepEqual(r.recs[0].prLinks, [PR]);
});

test('#90 AC-5 (c): a labelled path below home is also replaced in its ~/ spelling', (t) => {
  const fx = fixture(t, { s1Extra: [{ type: 'user', timestamp: at(1, 30), message: { role: 'user', content: 'see ~/work/example-repo/notes.md' } }] });
  for (const label of ['~/work/example-repo=P1', `${fx.A}=P1`]) {
    const text = run(fx, 'transcripts=yes', { env: { DEV_EXPORT_LABELS: label } }).entries.get(`transcripts/${S1}.jsonl`);
    assert.ok(text.includes('see P1/notes.md'), label);
    assert.ok(!text.includes('work/example-repo'), label);
  }
});

test('#90 AC-5 (e): a match left after redaction stops the export with exit 1', (t) => {
  // The label turns `<path>=on` into `MYTOKEN=on`, which the token rule matches when the redacted text is scanned again.
  const fx = fixture(t, { s1Extra: [{ type: 'user', timestamp: at(1, 30), message: { role: 'user', content: '/srv/example/planted=on' } }] });
  const env = { DEV_EXPORT_LABELS: '/srv/example/planted=MYTOKEN' };
  assert.equal(run(fx, '', { env }).status, 0); // metrics only: no transcript text is written or scanned
  const r = run(fx, 'transcripts=yes', { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /still match the token rule/);
});

test('#90 AC-6: no transcript is read through a symlink, and subagent names are safe zip entries', (t) => {
  const fx = fixture(t);
  const outside = join(fx.root, 'outside'), subs = join(dirname(fx.s1File), S1, 'subagents');
  mkdirSync(join(outside, 'subagents'), { recursive: true });
  writeFileSync(join(outside, 'session.jsonl'), readFileSync(fx.subFile));
  writeFileSync(join(outside, 'subagents', 'agent-out.jsonl'), readFileSync(fx.subFile));
  mkdirSync(join(fx.config, 'projects', 'linked'));
  symlinkSync(join(outside, 'session.jsonl'), join(fx.config, 'projects', 'linked', '0a1b2c3d-0000-4000-8000-000000000004.jsonl')); // a main transcript
  symlinkSync(join(outside, 'session.jsonl'), join(subs, 'agent-linked.jsonl')); // a subagent transcript
  symlinkSync(outside, join(fx.config, 'projects', fx.B.replace(/[^A-Za-z0-9]/g, '-'), S3)); // a session folder
  writeFileSync(join(subs, 'agent-x\\..\\..\\escape.jsonl'), readFileSync(fx.subFile)); // backslashes: a path on Windows
  const r = run(fx, 'all transcripts=yes', { session: '' });
  assert.deepEqual(ids(r), [S1, S2, S3]);
  assert.deepEqual(r.recs.map((x) => x.subagents), [1, 0, 0]);
  const names = [`transcripts/${S1}.jsonl`, `transcripts/${S1}/subagents/agent-a1b2c3d4.jsonl`, `transcripts/${S2}.jsonl`, `transcripts/${S3}.jsonl`];
  assert.deepEqual([...r.entries.keys()].sort(), [...ENTRIES, ...names].sort());
});

test('#90 AC-6 (b): the scripts open no connection and start no process', () => {
  const dir = new URL('./', import.meta.url).pathname;
  const sources = readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));
  assert.ok(sources.includes('export.mjs'));
  for (const f of sources) {
    const text = readFileSync(join(dir, f), 'utf8');
    for (const s of ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dgram', 'node:child_process', 'fetch(']) assert.ok(!text.includes(s), `${f}: ${s}`);
  }
  assert.ok(statSync(join(dir, 'export.mjs')).isFile());
});

test('#90 AC-7 (a): SKILL.md frontmatter', () => {
  const text = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const front = text.split('\n---\n')[0];
  assert.match(front, /^---\nname: dev-export\n/);
  assert.match(front, /\ndescription: \S/);
  const hint = /\nargument-hint: (.*)/.exec(front)[1];
  for (const s of ['project=', 'since=', 'all', 'transcripts=yes', 'out=', 'defaults']) assert.ok(hint.includes(s), s);
  assert.ok(text.includes('${CLAUDE_SESSION_ID}'));
});
