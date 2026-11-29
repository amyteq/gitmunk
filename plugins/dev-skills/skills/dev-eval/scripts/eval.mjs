#!/usr/bin/env node
// dev-eval: evaluate one skill from Claude Code session records in archive format dev-export version 1 (see
// ../references/method.md). A local source goes through dev-export's own extractor; a /dev-export zip is read in memory.
// For dev-batch with a local source it adds a per-stage view of every batch in the dev-batch state root, with
// read-only `gh api` facts. It prints one JSON result and writes no file. Usage: eval.mjs <arguments file>
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { SETTINGS } from '../../dev-batch/scripts/config.mjs';
import { batchSummary, summarizeTranscript } from '../../dev-batch/scripts/metrics.mjs';

// dev-export's extractor, run as it is. export.mjs ends by calling its CLI, which writes an archive, and this skill may
// only add `export` keywords there, so its functions load from its source without that last statement.
// shortcut: relies on export.mjs ending in `try { process.stdout.write(main(…` ; an import guard there would make this a plain import.
const X = await (async () => {
  const src = readFileSync(new URL('../../dev-export/scripts/export.mjs', import.meta.url), 'utf8');
  const cut = src.search(/\r?\ntry \{\r?\n {2}process\.stdout\.write\(main\(/);
  const dep = "'../../dev-batch/scripts/metrics.mjs'"; // a data: module resolves only absolute specifiers
  if (cut < 0 || !src.includes(dep)) throw new Error('dev-export/scripts/export.mjs no longer has the shape dev-eval loads');
  const body = `${src.slice(0, cut).replace(dep, JSON.stringify(new URL('../../dev-batch/scripts/metrics.mjs', import.meta.url).href))}
export { checkShape, mainTranscripts, parseLabels, readLines, sessionFacts, within };\n`;
  return import(`data:text/javascript;base64,${Buffer.from(body).toString('base64')}`);
})();

const BASELINES = JSON.parse(readFileSync(new URL('../references/baselines.json', import.meta.url), 'utf8'));
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const LAYOUT = new RegExp(`^(?:manifest\\.json|metrics\\.jsonl|report\\.md|transcripts/${UUID}\\.jsonl|transcripts/${UUID}/subagents/[A-Za-z0-9][A-Za-z0-9_.-]*\\.jsonl)$`);
const SKILL = /^(?:[A-Za-z0-9._-]+:)?[A-Za-z0-9._-]+$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MARKER = /^<!-- dev-review-pr: (\S+) round=(\d+) phase=([a-z-]+) -->$/;
const REVIEW = new Set(['review', 'closing-review', 'final-review']);
const WRITER = new Set(['writer', 'closing-writer']);
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']); // as dev-batch's facts: others' markers do not count
const STAGES = ['refine', 'implement', 'review', 'merge'];
export const LIMITS = { manifest: 1 << 20, metrics: 256 << 20 }; // uncompressed bytes (AC-2 (b))

class Stop extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
class GhError extends Error {}
const usage = (m) => new Stop(2, m); // usage errors exit 2
const guard = (m) => new Stop(1, m); // archive guards and records /dev-export refuses exit 1
const one = (s) => JSON.stringify(String(s));
const firstLine = (s) => String(s ?? '').split(/\r\n|\n|\r/)[0].trim();

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const str = (v) => typeof v === 'string';
const strOrNull = (v) => v === null || str(v);
const strs = (v) => Array.isArray(v) && v.every(str);
const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const counts = (v) => obj(v) && Object.values(v).every(num);
const uuid = (v) => str(v) && new RegExp(`^${UUID}$`).test(v);
const time = (v) => str(v) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v)); // dev-export's ISO shape
const timeOrNull = (v) => v === null || time(v);
// An object with every key of `req`, any of `opt` and no other, each value of its shape.
const shaped = (req, opt = {}) => {
  const all = new Map(Object.entries({ ...opt, ...req }));
  return (v) => obj(v) && Object.keys(req).every((k) => Object.hasOwn(v, k)) && Object.entries(v).every(([k, x]) => all.get(k)?.(x) === true);
};
// The value types of archive.md's record, key by key and in its order; checkShape adds the string shapes.
const SHAPES = {
  sessionId: uuid, project: str, title: strOrNull, branches: strs, prLinks: strs, claudeCodeVersion: strOrNull, entrypoint: strOrNull,
  models: strs, startedAt: timeOrNull, endedAt: timeOrNull, activeSeconds: num, requests: num,
  tokens: shaped({ input: num, output: num, cacheWrite: num, cacheRead: num }),
  costUsd: (v) => v === null || num(v), peakContext: num,
  // Claude Code records postTokens only on some compactions, and JSON drops the missing value, so `post` may be absent.
  compactions: (v) => Array.isArray(v) && v.every(shaped({ at: time, trigger: (t) => t === 'auto' || t === 'manual', pre: num }, { post: num })),
  goal: shaped({ met: num, notMet: num }), rateLimits: num, apiErrors: num, denials: num, subagents: num,
  skills: counts, tools: counts, toolErrors: counts,
  permissions: (v) => Array.isArray(v) && v.every(shaped({ decision: strOrNull, source: strOrNull, reasonCode: strOrNull, count: num })),
};
const FIELDS = Object.keys(SHAPES).join();
const recordShaped = (r) => obj(r) && Object.keys(r).join() === FIELDS && Object.entries(SHAPES).every(([k, ok]) => ok(r[k]));

function parseArgs(text) {
  const tokens = (text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((t) => t.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
  const a = {};
  for (const t of tokens) {
    const m = /^([A-Za-z_]+)=(.*)$/s.exec(t);
    if (m && m[1] !== 'since') throw usage(`unknown argument ${one(t)}; use <skill> [<source>] [since=YYYY-MM-DD]`);
    if (m && 'since' in a) throw usage('since= is given twice');
    if (m) a.since = m[2];
    else if (!('skill' in a)) a.skill = t;
    else if (!('source' in a)) a.source = t;
    else throw usage(`two sources, ${one(a.source)} and ${one(t)}; give one`);
  }
  if (!('skill' in a)) throw usage('no <skill>; use <skill> [<source>] [since=YYYY-MM-DD]');
  if (!SKILL.test(a.skill)) throw usage(`skill ${one(a.skill)} is not a name of letters, digits, ".", "_" and "-", optionally prefixed by <plugin>:`);
  const sinceMs = 'since' in a ? Date.parse(`${a.since}T00:00:00Z`) : undefined;
  if ('since' in a && !(/^\d{4}-\d{2}-\d{2}$/.test(a.since) && !Number.isNaN(sinceMs) && new Date(sinceMs).toISOString().startsWith(a.since)))
    throw usage(`since= takes a date YYYY-MM-DD, not ${one(a.since)}`);
  return { ...a, sinceMs };
}

const kindOf = (p) => { try { const s = statSync(p); return s.isFile() ? 'file' : s.isDirectory() ? 'dir' : null; } catch { return null; } };

// D2: absent → the current config dir; `….zip` → an archive; one `@` → an email of a listed account; else a config dir.
function resolveSource(source, env, run) {
  const home = env.HOME || homedir();
  const expand = (p) => resolve(p === '~' || p.startsWith('~/') ? join(home, p.slice(1)) : p);
  if (source === undefined) return { kind: 'local', via: 'current', dir: expand(env.CLAUDE_CONFIG_DIR || join(home, '.claude')) };
  if (source.endsWith('.zip')) {
    if (kindOf(expand(source)) !== 'file') throw usage(`${one(source)} is not a .zip file`);
    return { kind: 'archive', file: expand(source) };
  }
  if (source.split('@').length === 2) {
    const name = ['DEV_EVAL_ACCOUNTS', 'DEV_BATCH_ACCOUNTS'].find((k) => env[k]);
    const setting = SETTINGS.find((s) => s.key === 'accounts'); // dev-batch's account list format and default
    let accounts;
    try { accounts = name ? setting.parse(env[name]) : setting.default(env); } catch (e) { throw usage(`${name}: ${e.message}`); }
    const hits = accounts.filter(({ dir }) => {
      let r;
      try { r = run('claude', ['auth', 'status', '--json'], { env: { ...env, CLAUDE_CONFIG_DIR: expand(dir) } }); } catch { return false; }
      try { return r.code === 0 && String(JSON.parse(r.stdout).email ?? '').toLowerCase() === source.toLowerCase(); } catch { return false; }
    });
    const list = name ?? 'the current config dir';
    if (hits.length !== 1) throw usage(hits.length ? `${hits.length} config dirs of ${list} report that email; list only one` : `no config dir of ${list} reports that email`);
    return { kind: 'local', via: 'email', account: hits[0].alias, dir: expand(hits[0].dir) };
  }
  if (kindOf(join(expand(source), 'projects')) !== 'dir') throw usage(`${one(source)} is neither a .zip file nor a config dir containing projects/`);
  return { kind: 'local', via: 'path', dir: expand(source) };
}

// OD-3: the records dev-export would write for this config dir (`all`, or `since=`), built by its own functions.
export function localRecords(configDir, sinceMs, env = process.env) {
  let labels;
  try { labels = X.parseLabels(env.DEV_EXPORT_LABELS); } catch (e) { throw usage(e.message); }
  const sessions = [];
  for (const t of X.mainTranscripts(configDir)) { // one transcript at a time, as dev-export reads them
    const main = X.readLines(t.file), subs = t.subs.map((s) => X.readLines(s.file));
    const s = summarizeTranscript(main, subs), f = X.sessionFacts(main, subs);
    if (sinceMs !== undefined && !(Date.parse(s.endedAt) >= sinceMs)) continue;
    sessions.push({ t, s, f });
  }
  // As dev-export's main(): order by start, label each working directory, assemble the record in archive.md's key order.
  const start = (x) => (x.s.startedAt ? Date.parse(x.s.startedAt) : Infinity);
  sessions.sort((x, y) => start(x) - start(y) || x.t.id.localeCompare(y.t.id));
  const pathLabels = labels.filter((l) => l.path).sort((x, y) => y.key.length - x.key.length);
  const numbered = new Map();
  const labelOf = (p) => (p && pathLabels.find((l) => X.within(l.key, p))?.label)
    ?? numbered.get(p) ?? numbered.set(p, `project-${numbered.size + 1}`).get(p);
  const recs = sessions.map(({ t, s, f }) => ({
    sessionId: t.id, project: labelOf(f.cwd), title: f.title, branches: f.branches, prLinks: f.prLinks,
    claudeCodeVersion: f.claudeCodeVersion, entrypoint: f.entrypoint,
    models: s.models, startedAt: s.startedAt, endedAt: s.endedAt, activeSeconds: s.activeSeconds, requests: s.requests, tokens: s.tokens,
    costUsd: s.costUsd, peakContext: s.peakContext, compactions: s.compactions, goal: s.goal, rateLimits: s.rateLimits, apiErrors: s.apiErrors, denials: s.denials,
    subagents: t.subs.length, skills: f.skills, tools: f.tools, toolErrors: f.toolErrors, permissions: f.permissions,
  }));
  return recs.map((r) => { // a record /dev-export or the archive reader refuses stops this source too, so both sources hold the same records
    try { X.checkShape(r); } catch (e) { throw guard(`${firstLine(e?.message).replace(/; no archive written$/, '')}, which /dev-export refuses too`); }
    const line = JSON.parse(JSON.stringify(r)); // as its metrics.jsonl line reads back: JSON drops a missing value, such as a compaction's `post`
    if (!recordShaped(line)) throw guard(`session ${r.sessionId}: its record does not have archive.md's record shape, which an archive of it fails too`);
    return line;
  });
}

// D8: read only manifest.json and metrics.jsonl, in memory, through the central directory; nothing is extracted.
export function readArchive(file, limits = LIMITS) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const read = (pos, len) => {
      const b = Buffer.alloc(len);
      let n = 0;
      for (let k; n < len && (k = readSync(fd, b, n, len - n, pos + n)); n += k);
      return b.subarray(0, n);
    };
    const notZip = () => guard('the source is not a zip file');
    const tailLen = Math.min(size, 22 + 0xffff); // the end record, after at most a 64 KiB comment
    const tail = read(size - tailLen, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0 && e < 0; i--) if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) e = i;
    if (e < 0) throw notZip();
    const count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdAt = tail.readUInt32LE(e + 16);
    if (cdAt + cdSize > size - tailLen + e) throw notZip();
    const cd = read(cdAt, cdSize), entries = new Map();
    for (let i = 0, p = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw notZip();
      const method = cd.readUInt16LE(p + 10), n = cd.readUInt16LE(p + 28);
      const name = cd.toString('utf8', p + 46, p + 46 + n);
      if (!LAYOUT.test(name) || entries.has(name)) throw guard(`entry ${one(name)} is outside the dev-export version 1 layout`);
      if (method !== 0 && method !== 8) throw guard(`entry ${one(name)} uses compression method ${method}; only stored and deflate are read`);
      entries.set(name, { method, csize: cd.readUInt32LE(p + 20), usize: cd.readUInt32LE(p + 24), at: cd.readUInt32LE(p + 42) });
      p += 46 + n + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
    }
    const starts = [...[...entries.values()].map((x) => x.at), cdAt].sort((a, b) => a - b); // where each entry's bytes must end
    const inflate = (name, cap) => {
      const en = entries.get(name);
      if (!en) throw guard(`the archive has no ${name}`);
      const tooBig = () => guard(`${name} is larger than ${cap} bytes uncompressed`);
      // Deflate adds at most 5 bytes per 64 KiB block, so a larger compressed size cannot hold `cap` bytes or fewer.
      if (en.usize > cap || en.csize > cap + (cap >> 13) + 1024) throw tooBig();
      const h = read(en.at, 30);
      if (h.length < 30 || h.readUInt32LE(0) !== 0x04034b50) throw notZip();
      const n = h.readUInt16LE(26);
      if (h.readUInt16LE(8) !== en.method || read(en.at + 30, n).toString('utf8') !== name) throw guard(`entry ${one(name)}: its local header differs from the central directory`);
      const from = en.at + 30 + n + h.readUInt16LE(28), end = starts.find((s) => s > en.at); // cdAt is in `starts`: an entry before it ends by it
      if (en.at >= cdAt || from + en.csize > end) throw guard(`entry ${one(name)}: its data does not end before the next entry and the central directory`);
      const data = read(from, en.csize);
      if (data.length < en.csize) throw notZip();
      if (en.method === 0) { if (data.length > cap) throw tooBig(); return data; }
      try { return inflateRawSync(data, { maxOutputLength: cap }); } catch (err) { // the cap holds while inflating, whatever the header says
        throw err?.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError ? tooBig() : guard(`${name} cannot be inflated`);
      }
    };
    let manifest;
    try { manifest = JSON.parse(inflate('manifest.json', limits.manifest).toString('utf8')); } catch (err) { throw err instanceof Stop ? err : guard('manifest.json is not JSON'); }
    if (!obj(manifest) || manifest.format !== 'dev-export') throw guard(`manifest.json format is ${one(manifest?.format)}, not "dev-export"`);
    if (!Number.isInteger(manifest.version) || manifest.version < 1) throw guard('manifest.json version is not a positive integer');
    if (manifest.version > 1) throw guard(`manifest.json version ${manifest.version} is newer than version 1, the one this reader knows`);
    if (!Number.isInteger(manifest.sessions) || manifest.sessions < 0) throw guard('manifest.json sessions is not a count');
    const listed = Array.isArray(manifest.files) ? manifest.files.find((f) => f?.path === 'metrics.jsonl') : undefined;
    if (!listed) throw guard('manifest.json files lists no metrics.jsonl');
    const metrics = inflate('metrics.jsonl', limits.metrics);
    if (metrics.length !== listed.bytes || createHash('sha256').update(metrics).digest('hex') !== listed.sha256)
      throw guard('metrics.jsonl differs from the bytes and sha256 that manifest.json lists');
    const lines = metrics.length ? metrics.toString('utf8').replace(/\n$/, '').split('\n') : [];
    if (lines.length !== manifest.sessions) throw guard(`metrics.jsonl has ${lines.length} lines, manifest.json sessions says ${manifest.sessions}`);
    return lines.map((l, i) => {
      const bad = () => guard(`metrics.jsonl line ${i + 1} does not have archive.md's record shape`);
      let r;
      try { r = JSON.parse(l); } catch { throw bad(); }
      if (!recordShaped(r)) throw bad();
      try { X.checkShape(r); } catch { throw bad(); }
      return r;
    });
  } finally {
    closeSync(fd);
  }
}

// n, sum, mean, median (mean of the two middle values for an even n), p90 (the ⌈0.9 n⌉-th smallest); nulls skipped and counted.
export function stats(values) {
  const xs = values.filter((v) => v !== null && v !== undefined).sort((a, b) => a - b), n = xs.length, missing = values.length - n;
  if (!n) return { n: 0, sum: null, mean: null, median: null, p90: null, missing };
  const sum = xs.reduce((a, b) => a + b, 0), h = n >> 1;
  return { n, sum, mean: sum / n, median: n % 2 ? xs[h] : (xs[h - 1] + xs[h]) / 2, p90: xs[Math.ceil((9 * n) / 10) - 1], missing }; // 0.9 * 30 is 27.000000000000004 in floating point

}
const total = (xs) => xs.reduce((a, b) => a + b, 0);
const primary = (r) => r.tokens.input + r.tokens.cacheWrite + r.tokens.output;
export const MEASURES = {
  primaryTokens: primary,
  cacheRead: (r) => r.tokens.cacheRead,
  totalTokens: (r) => primary(r) + r.tokens.cacheRead,
  costUsd: (r) => r.costUsd,
  activeSeconds: (r) => r.activeSeconds,
  wallSeconds: (r) => { const s = (Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000; return Number.isFinite(s) ? s : null; },
  requests: (r) => r.requests,
  compactions: (r) => r.compactions.length,
  goalNotMet: (r) => r.goal.notMet,
  rateLimits: (r) => r.rateLimits,
  apiErrors: (r) => r.apiErrors,
  denials: (r) => r.denials,
  toolErrors: (r) => total(Object.values(r.toolErrors)),
  permissions: (r) => total(r.permissions.map((p) => p.count)),
};
const sessionView = (rs) => ({
  sessions: rs.length,
  goalMetSessions: rs.filter((r) => r.goal.met > 0).length,
  goalCheckedSessions: rs.filter((r) => r.goal.met + r.goal.notMet > 0).length,
  measures: Object.fromEntries(Object.entries(MEASURES).map(([k, f]) => [k, stats(rs.map(f))])),
});

// D7: a baseline sits only next to the measure method.md maps it to; `current` is in the baseline's unit, or null.
const BL = Object.fromEntries(BASELINES.baselines.map((b) => [b.id, b]));
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const someValue = (o) => (Object.values(o).some((v) => v !== null) ? o : null);
const compare = (id, parts, current) => ({
  id, source: BL[id].source, measure: BL[id].measure, unit: BL[id].unit,
  baseline: parts ? pick(BL[id].values, parts) : BL[id].values, current: current ?? null,
});
const scaled = (s, f) => (s?.n ? { mean: s.mean / f, median: s.median / f, n: s.n } : null);
const goalRate = (rs) => {
  const count = rs.filter((r) => r.goal.met > 0).length;
  return rs.length ? { rate: count / rs.length, count, n: rs.length } : null;
};

function github({ repo, login, runs, env, run }) {
  if (!str(repo) || !REPO.test(repo)) return { prs: null, githubError: 'settings.json names no repository' };
  const prs = new Map();
  for (const r of runs) if (/^[1-9]\d*$/.test(String(r.pr)) && !prs.has(Number(r.pr))) prs.set(Number(r.pr), r.task ?? null);
  const gh = (path) => { // only reads: `gh api <path>`, never a method, field or input flag
    let r, v;
    try { r = run('gh', ['api', path], { env }); } catch (e) { r = { code: 1, stderr: e?.message }; }
    if (r.code === 0) try { v = JSON.parse(r.stdout); } catch { /* reported below */ }
    if (v === undefined) throw new GhError(`gh api ${path} failed: ${firstLine(r.stderr).slice(0, 200) || `exit ${r.code}`}`);
    return v;
  };
  const pages = (path) => {
    const all = [];
    for (let page = 1; ; page++) {
      const xs = gh(`${path}?per_page=100&page=${page}`);
      if (!Array.isArray(xs)) throw new GhError(`gh api ${path} did not return a list`);
      all.push(...xs);
      if (xs.length < 100) return all;
    }
  };
  try {
    return {
      prs: [...prs].map(([number, task]) => {
        const pr = gh(`repos/${repo}/pulls/${number}`);
        const markers = [...pages(`repos/${repo}/issues/${number}/comments`), ...pages(`repos/${repo}/pulls/${number}/reviews`)]
          .filter((c) => TRUSTED.has(c?.author_association) || (login && c?.user?.login === login))
          .map((c) => MARKER.exec(firstLine(c.body))).filter(Boolean);
        const distinct = (phases, key) => new Set(markers.filter((m) => phases.has(m[3])).map(key)).size;
        const open = (Date.parse(pr?.merged_at) - Date.parse(pr?.created_at)) / 1000;
        return {
          number, task, reviewRounds: distinct(REVIEW, (m) => `${m[1]} ${m[2]}`), writerPhases: distinct(WRITER, (m) => `${m[1]} ${m[2]} ${m[3]}`),
          openToMergeSeconds: str(pr?.merged_at) && Number.isFinite(open) ? open : null,
        };
      }),
      githubError: null,
    };
  } catch (e) {
    if (e instanceof GhError) return { prs: null, githubError: e.message };
    throw e;
  }
}

const readJsonl = (p) => {
  let text;
  try { text = readFileSync(p, 'utf8'); } catch { return []; }
  return text.split('\n').flatMap((l) => { try { const o = JSON.parse(l); return obj(o) ? [o] : []; } catch { return []; } });
};
const isFile = (p) => { try { return lstatSync(p).isFile(); } catch { return false; } };
const subdirs = (p) => { try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return []; } };

// D5, D6, AC-5: one batch directory, stage by stage, joined to the source's records by sessionId.
function batch({ dir, name, byId, env, run }) {
  let settings = null;
  try { settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')); } catch { /* no repository: GitHub facts become null */ }
  const events = readJsonl(join(dir, 'events.jsonl')).filter((e) => str(e.at) && !Number.isNaN(Date.parse(e.at)))
    .sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  const runs = readJsonl(join(dir, 'metrics.jsonl')).filter((r) => str(r.stage) && SHAPES.tokens(r.tokens) && SHAPES.goal(r.goal) && Array.isArray(r.compactions));
  const sum = batchSummary(events, runs);

  const span = {}; // task -> stage -> { from: first launch, to: first stage-done }, keyed exactly as batchSummary keys them
  for (const e of events) if (e.type === 'launch' || e.type === 'stage-done') {
    const s = ((span[e.task] ??= {})[e.stage] ??= { from: null, to: null });
    if (e.type === 'launch') s.from ??= Date.parse(e.at); else s.to ??= Date.parse(e.at);
  }
  // An owner wait: from a question or a missing authorization of the task to its next answer or launch, else the span's end.
  const ends = (e) => e.type === 'owner-reply' || e.type === 'launch' || (e.type === 'owner-edit' && str(e.detail) && /^answered\b/.test(e.detail));
  const waits = (task, { from, to }) => {
    const evs = events.filter((e) => String(e.task) === task);
    let seconds = 0, questions = 0, open = -Infinity;
    evs.forEach((e, i) => {
      const t = Date.parse(e.at);
      if ((e.type !== 'owner-question' && e.type !== 'authorization-missing') || t < from || t >= to || t < open) return;
      const end = evs.slice(i + 1).find(ends);
      open = Math.min(end ? Date.parse(end.at) : to, to);
      seconds += (open - t) / 1000;
      questions++;
    });
    return { seconds, questions };
  };

  const stages = {};
  for (const stage of [...STAGES, ...Object.keys(sum.stages).filter((s) => !STAGES.includes(s))].filter((s) => sum.stages[s])) {
    const tasks = {};
    for (const [task, done] of Object.entries(sum.tasks)) if (stage in done) {
      const w = waits(task, span[task][stage]);
      tasks[task] = { elapsedSeconds: done[stage], ownerWaitSeconds: w.seconds, workSeconds: done[stage] - w.seconds, ownerQuestions: w.questions };
    }
    const own = runs.filter((r) => r.stage === stage && String(r.task) in tasks).map((r) => ({ task: String(r.task), rec: byId.get(r.sessionId) }));
    const joined = own.filter((x) => x.rec).map((x) => x.rec);
    const perTask = Object.keys(tasks).map((task) => {
      const rs = own.filter((x) => x.task === task && x.rec).map((x) => x.rec);
      const costs = rs.map((r) => r.costUsd).filter((c) => c !== null);
      return rs.length ? { primaryTokens: total(rs.map(MEASURES.primaryTokens)), cacheRead: total(rs.map(MEASURES.cacheRead)),
        totalTokens: total(rs.map(MEASURES.totalTokens)), costUsd: costs.length ? total(costs) : null } : {};
    });
    const times = (k) => stats(Object.values(tasks).map((t) => t[k]));
    stages[stage] = {
      tasks,
      time: { elapsedSeconds: times('elapsedSeconds'), ownerWaitSeconds: times('ownerWaitSeconds'), workSeconds: times('workSeconds') },
      sessions: own.length,
      notInSource: own.length - joined.length,
      extraSessions: own.length - new Set(own.map((x) => x.task)).size,
      view: sessionView(joined),
      perTask: Object.fromEntries(['primaryTokens', 'cacheRead', 'totalTokens', 'costUsd'].map((k) => [k, stats(perTask.map((p) => p[k] ?? null))])),
    };
  }

  const { prs, githubError } = github({ repo: settings?.repo, login: settings?.login, runs, env, run });
  let gh = null;
  if (prs) {
    const merged = prs.filter((p) => p.openToMergeSeconds !== null), rounds = total(prs.map((p) => p.reviewRounds));
    const reviewTokens = stages.review?.view.measures.primaryTokens.sum ?? null;
    gh = {
      prs,
      mergedPrs: merged.length,
      reviewRounds: stats(merged.map((p) => p.reviewRounds)),
      oneRoundPrs: merged.filter((p) => p.reviewRounds === 1).length,
      oneRoundShare: merged.length ? merged.filter((p) => p.reviewRounds === 1).length / merged.length : null,
      writerPhases: stats(merged.map((p) => p.writerPhases)),
      openToMergeSeconds: stats(merged.map((p) => p.openToMergeSeconds)),
      rounds,
      reviewedPrs: prs.filter((p) => p.reviewRounds > 0).length,
      reviewPrimaryTokensPerRound: rounds && reviewTokens !== null ? reviewTokens / rounds : null,
    };
  }

  const m = sum.measures, impl = runs.filter((r) => r.stage === 'implement');
  const mergeN = Object.values(span).filter((s) => s.refine?.from != null && s.merge?.to != null).length;
  const tokens = total(runs.map((r) => r.tokens.input + r.tokens.output + r.tokens.cacheWrite + r.tokens.cacheRead));
  const summary = {
    mergedPrs: m.mergedPrs,
    refineToFirstMerge: { ...m.refineToFirstMerge, n: mergeN },
    refineToLastMerge: { ...m.refineToLastMerge, n: mergeN },
    costPerMergedPr: sum.costPerMergedPr,
    totalTokensPerMergedPr: m.mergedPrs ? tokens / m.mergedPrs : null,
    implementSessions: m.implementSessions,
    implementSessionsGoalMet: m.implementSessionsGoalMet,
    goalNotMetContinuations: m.goalNotMetContinuations,
    compactionsPerImplementSession: m.compactionsPerImplementSession,
    goalMetRateWithCompaction: m.goalMetRateWithCompaction,
    goalMetRateWithoutCompaction: m.goalMetRateWithoutCompaction,
  };
  const hours = (s) => (s.n ? { mean: s.mean / 3600, median: s.median / 3600 } : null);
  const perTarget = (stage) => {
    const p = stages[stage]?.perTask;
    return p?.primaryTokens.n ? { target: BL['BL-11'].values[stage].target, mean: p.primaryTokens.mean, median: p.primaryTokens.median, n: p.primaryTokens.n, cacheReadMean: p.cacheRead.mean } : null;
  };
  const byStage = (k, f) => someValue(Object.fromEntries(STAGES.map((s) => [s, scaled(stages[s]?.view.measures[k], f)])));
  const baselines = [
    compare('BL-1', null, goalRate(impl)),
    compare('BL-2', null, impl.length ? { mean: m.goalNotMetContinuations / impl.length, sum: m.goalNotMetContinuations, n: impl.length } : null),
    compare('BL-3', null, impl.length ? { mean: m.compactionsPerImplementSession, sum: total(impl.map((r) => r.compactions.length)), n: impl.length } : null),
    compare('BL-4', null, someValue({ withCompaction: goalRate(impl.filter((r) => r.compactions.length)), withoutCompaction: goalRate(impl.filter((r) => !r.compactions.length)) })),
    compare('BL-5', STAGES, byStage('totalTokens', 1e6)),
    compare('BL-6', STAGES, byStage('costUsd', 1)),
    compare('BL-7', null, m.mergedPrs ? { totalTokensMillions: summary.totalTokensPerMergedPr / 1e6, costUsd: summary.costPerMergedPr, n: m.mergedPrs } : null),
    compare('BL-8', null, mergeN ? { firstMerge: hours(summary.refineToFirstMerge), lastMerge: hours(summary.refineToLastMerge), n: mergeN } : null),
    compare('BL-9', null, gh?.mergedPrs ? { reviewRoundsMean: gh.reviewRounds.mean, oneRoundShare: gh.oneRoundShare, oneRoundCount: gh.oneRoundPrs,
      writerPhasesMean: gh.writerPhases.mean, writerPhasesSum: gh.writerPhases.sum, n: gh.mergedPrs } : null),
    compare('BL-10', null, gh?.mergedPrs ? scaled(gh.openToMergeSeconds, 3600) : null),
    compare('BL-11', null, someValue({ review: perTarget('review'), refine: perTarget('refine'), merge: perTarget('merge') })),
    compare('BL-12', null, gh?.reviewPrimaryTokensPerRound != null ? { value: gh.reviewPrimaryTokensPerRound, rounds: gh.rounds, prs: gh.reviewedPrs } : null),
  ];
  return { batch: name, repo: str(settings?.repo) && REPO.test(settings.repo) ? settings.repo : null, finished: isFile(join(dir, 'summary.json')),
    stages, github: gh, githubError, summary, baselines };
}

const spawnRun = (cmd, args, { env } = {}) => {
  const r = spawnSync(cmd, args, { env, encoding: 'utf8', maxBuffer: 64 << 20 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.error ? String(r.error.message) : (r.stderr ?? '') };
};

export function evaluate(text, { env = process.env, run = spawnRun } = {}) {
  const a = parseArgs(text);
  const src = resolveSource(a.source, env, run);
  const records = src.kind === 'archive'
    ? readArchive(src.file).filter((r) => a.sinceMs === undefined || Date.parse(r.endedAt) >= a.sinceMs)
    : localRecords(src.dir, a.sinceMs, env);
  const bare = !a.skill.includes(':'); // D4: a bare name also matches <plugin>:<name>
  const view = sessionView(records.filter((r) => Object.keys(r.skills).some((k) => (bare ? k.slice(k.indexOf(':') + 1) : k) === a.skill)));
  const isBatch = a.skill === 'dev-batch' || a.skill === 'dev-skills:dev-batch';
  if (isBatch) view.baselines = [
    compare('BL-5', ['coordinator'], someValue({ coordinator: scaled(view.measures.totalTokens, 1e6) })),
    compare('BL-6', ['coordinator'], someValue({ coordinator: scaled(view.measures.costUsd, 1) })),
  ];
  let batchView = null;
  if (isBatch && src.kind === 'local') {
    const root = join(env.XDG_STATE_HOME || join(env.HOME || homedir(), '.local', 'state'), 'dev-batch');
    const byId = new Map(records.map((r) => [r.sessionId, r]));
    batchView = { batches: [] };
    for (const owner of subdirs(root)) for (const repo of subdirs(join(root, owner))) for (const key of subdirs(join(root, owner, repo))) {
      const dir = join(root, owner, repo, key);
      if (isFile(join(dir, 'events.jsonl'))) batchView.batches.push(batch({ dir, name: `${owner}/${repo}/${key}`, byId, env, run }));
    }
  }
  return {
    skill: a.skill,
    source: { kind: src.kind, via: src.via ?? null, account: src.account ?? null, since: a.since ?? null, records: records.length },
    sessionView: view,
    batchView,
  };
}

const self = (() => { try { return pathToFileURL(realpathSync(process.argv[1])).href; } catch { return null; } })();
if (self === import.meta.url) {
  try {
    const result = evaluate(process.argv[2] ? readFileSync(process.argv[2], 'utf8') : '');
    process.stdout.write(`${JSON.stringify(result, (k, v) => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 1e4) / 1e4 : v))}\n`);
  } catch (e) {
    process.stderr.write(`dev-eval: ${firstLine(e?.message ?? e)}\n`);
    process.exitCode = e instanceof Stop ? e.code : 1;
  }
}
