#!/usr/bin/env node
// dev-export: write one local zip (format dev-export, version 1; see ../references/archive.md) of this account's
// Claude Code session records. It only reads transcripts and settings files and opens no connection.
// Usage: export.mjs <session id> [arguments file]. Prints the archive path, a blank line and the report's summary.
import { readSettings, settingsPath } from '../../../scripts/settings.mjs';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { summarizeTranscript } from '../../dev-batch/scripts/metrics.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const BRANCH = /^[A-Za-z0-9_./-]{1,255}$/;
const PR_LINK = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SUBAGENT = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.jsonl$/; // also a safe zip entry name: no `/`, `\` or leading `.`
// The SECRET_VALUE_RE families of plugins/dev-hooks/hooks/audit_event.py: JWT-like, sk-, and KEY/SECRET/TOKEN/PASSWORD assignments.
// The JWT-like family also takes the token's dot-separated parts, so a whole JWT becomes one replacement.
const TOKEN_RE = /(eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)*)|(sk-[A-Za-z0-9]{8,})|([A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD)[A-Za-z0-9_]*\s*=\s*\S+)/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const ENV_MIN = 8; // shorter env values such as `1` would garble the text (OD-3 A)
const RULES = ['token', 'env', 'email', 'home', 'label'];

class Stop extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const usage = (m) => new Stop(2, m); // usage errors exit 2
const guard = (m) => new Stop(1, m); // content guards exit 1

const home = homedir();
const expand = (p) => (p === '~' || p.startsWith('~/') ? join(home, p.slice(1)) : p);
const within = (base, p) => { const r = relative(base, p); return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`)); };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alt = (xs, flags) => (xs.length ? new RegExp([...xs].sort((a, b) => b.length - a.length).map(esc).join('|'), flags) : null);
const add = (counts, k) => { counts[k] = (counts[k] ?? 0) + 1; };
const one = (s) => JSON.stringify(String(s)); // user text in a one-line message

function parseArgs(text) {
  const tokens = (text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((t) => t.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
  const a = {};
  for (const t of tokens) {
    const m = /^(project|since|out|transcripts)=(.+)$/s.exec(t);
    const key = t === 'all' ? 'all' : m?.[1];
    if (!key || (key === 'transcripts' && !/^(?:yes|no)$/.test(m[2]))) throw usage(`unknown argument ${one(t)}; use project=, since=, all, transcripts=yes or out=`);
    if (key in a) throw usage(`${key} is given twice`);
    a[key] = key === 'all' ? true : m[2];
  }
  if (a.all && (a.project || a.since)) throw usage('all combines with neither project= nor since=');
  const sinceMs = a.since && Date.parse(`${a.since}T00:00:00Z`);
  if (a.since && !(/^\d{4}-\d{2}-\d{2}$/.test(a.since) && !Number.isNaN(sinceMs) && new Date(sinceMs).toISOString().startsWith(a.since))) throw usage(`since= takes a date YYYY-MM-DD, not ${one(a.since)}`);
  return { ...a, sinceMs, transcripts: a.transcripts === 'yes' };
}

// DEV_EXPORT_LABELS: comma-separated `<path or owner/repo>=<label>` pairs.
function parseLabels(text = '') {
  return text.split(',').map((s) => s.trim()).filter(Boolean).map((pair, n) => {
    const i = pair.lastIndexOf('=');
    const key = expand(pair.slice(0, i).trim()), label = pair.slice(i + 1).trim();
    const path = isAbsolute(key);
    if (i < 1 || !(path || REPO.test(key)) || !NAME.test(label)) throw usage(`DEV_EXPORT_LABELS entry ${n + 1} is not <absolute path or owner/repo>=<label>`);
    return { key: path ? resolve(key) : key, label, path };
  });
}

export function exportLabels(env, file) {
  let labels = [];
  if (file?.labels !== undefined) {
    try { labels = parseLabels(file.labels); }
    catch (error) { throw usage(`${settingsPath(env)}: dev-export.labels: ${error.message}`); }
  }
  return env.DEV_EXPORT_LABELS === undefined ? labels : parseLabels(env.DEV_EXPORT_LABELS);
}

// One line per array entry, decoded line by line, so a transcript larger than the biggest string still reads.
function readLines(file) {
  const buf = readFileSync(file), lines = [];
  for (let i = 0, j; i < buf.length; i = j + 1) {
    j = buf.indexOf(10, i);
    if (j < 0) j = buf.length;
    lines.push(buf.toString('utf8', i, j));
  }
  return lines;
}
function* records(lines) {
  for (const l of lines) { try { const o = JSON.parse(l); if (o && typeof o === 'object') yield o; } catch { /* a truncated last line is skipped */ } }
}

// Main transcripts are `projects/<slug>/<session id>.jsonl`; subagent transcripts sit in `<session id>/subagents/`.
// Below `projects/` only regular files and real folders count, so no symlink there is followed; `projects/` itself may be a link.
const isDir = (p) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
const listFiles = (dir, ok) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && ok(e.name)).map((e) => e.name).sort();
function mainTranscripts(configDir) {
  const root = join(configDir, 'projects');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name)).flatMap((d) =>
    listFiles(join(root, d.name), (f) => f.endsWith('.jsonl') && UUID.test(f.slice(0, -6))).map((f) => {
      const id = f.slice(0, -6), subDir = join(root, d.name, id, 'subagents');
      const subs = isDir(join(root, d.name, id)) && isDir(subDir) ? listFiles(subDir, (s) => SUBAGENT.test(s)) : [];
      return { id, file: join(root, d.name, f), subs: subs.map((s) => ({ name: s, file: join(subDir, s) })) };
    }));
}

// The record fields that summarizeTranscript does not give: names as Claude Code records them, and counts.
function sessionFacts(main, subs) {
  const f = { cwd: null, title: null, titles: [], models: [], branches: [], prLinks: [], claudeCodeVersion: null, entrypoint: null, skills: {}, tools: {}, toolErrors: {}, permissions: [] };
  const toolNames = new Map(), perms = new Map();
  for (const [n, lines] of [main, ...subs].entries()) for (const o of records(lines)) {
    if (n === 0) {
      f.cwd ??= typeof o.cwd === 'string' ? o.cwd : null;
      if (o.type === 'custom-title' && typeof o.customTitle === 'string') {
        f.title = o.customTitle;
        if (!f.titles.includes(f.title)) f.titles.push(f.title);
      }
      if (typeof o.version === 'string') f.claudeCodeVersion = o.version;
      if (typeof o.entrypoint === 'string') f.entrypoint = o.entrypoint;
    }
    const m = o.message?.model; // every model a record names, `<synthetic>` included; the record's `models` stays summarizeTranscript's
    if (typeof m === 'string' && m && !f.models.includes(m)) f.models.push(m);
    if (typeof o.gitBranch === 'string' && o.gitBranch && !f.branches.includes(o.gitBranch)) f.branches.push(o.gitBranch);
    if (o.type === 'pr-link' && typeof o.prUrl === 'string' && !f.prLinks.includes(o.prUrl)) f.prLinks.push(o.prUrl);
    const p = o.permissionDecision;
    if (p) {
      const [decision, source, reasonCode] = (typeof p === 'object' ? [p.decision, p.source, p.reasonCode] : [p]).map((v) => (v == null ? null : String(v)));
      const key = JSON.stringify([decision, source, reasonCode]);
      if (!perms.has(key)) perms.set(key, { decision, source, reasonCode, count: 0 });
      perms.get(key).count++;
    }
    const c = o.message?.content;
    if (o.type === 'assistant' && Array.isArray(c)) for (const b of c) {
      if (b?.type !== 'tool_use' || typeof b.name !== 'string' || (b.id && toolNames.has(b.id))) continue;
      if (b.id) toolNames.set(b.id, b.name);
      add(f.tools, b.name);
      if (b.name === 'Skill' && typeof b.input?.skill === 'string') add(f.skills, b.input.skill);
    }
    if (o.type === 'user') {
      const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b?.type === 'text' ? b.text : '')).join('') : '';
      const cmd = /^\s*<command-(?:name|message)>/.test(t) ? /<command-name>\/?([^<]*)<\/command-name>/.exec(t)?.[1].trim() : ''; // a slash command
      if (cmd) add(f.skills, cmd);
      if (Array.isArray(c)) for (const b of c) if (b?.type === 'tool_result' && b.is_error && toolNames.has(b.tool_use_id)) add(f.toolErrors, toolNames.get(b.tool_use_id));
    }
  }
  f.permissions = [...perms.values()];
  return f;
}

// AC-3 (d): every string and key has its field's shape, so no free text slips into a record.
function checkShape(r) {
  const bad = (field) => guard(`session ${r.sessionId}: field ${field} holds a value of an unexpected shape; no archive written`);
  const ok = (s) => UUID.test(s) || ISO.test(s) || NAME.test(s);
  const walk = (v, field) => {
    if (typeof v === 'string') { if (!ok(v)) throw bad(field); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (!Array.isArray(v) && !ok(k)) throw bad(field); walk(x, field); }
  };
  for (const [field, v] of Object.entries(r)) {
    if (field === 'title') { if (v !== null && (typeof v !== 'string' || [...v].length > 200 || /[\r\n\p{Zl}\p{Zp}]/u.test(v))) throw bad(field); }
    else if (field === 'branches') { if (!v.every((b) => BRANCH.test(b))) throw bad(field); }
    else if (field === 'prLinks') { if (!v.every((u) => PR_LINK.test(u))) throw bad(field); }
    else walk(v, field);
  }
}

// OD-3 A, in this order: env values, tokens, email addresses, DEV_EXPORT_LABELS names, the home directory.
// `used` collects the labels the redaction wrote, for report.md.
function redactor(envValues, labels, used) {
  const homeRe = home && home !== sep;
  // A labelled path below the home directory is also written `~/…` in transcripts.
  const keys = labels.flatMap((l) => [[l.key, l.label], ...(l.path && homeRe && l.key !== home && within(home, l.key) ? [[`~${l.key.slice(home.length)}`, l.label]] : [])]);
  const byKey = new Map(keys.map(([k, label]) => [k.toLowerCase(), label]));
  const rules = [
    ['env', alt(envValues, 'g'), () => '[REDACTED:env]'],
    ['token', TOKEN_RE, () => '[REDACTED:token]'],
    ['email', EMAIL_RE, () => '[REDACTED:email]'],
    ['label', alt(keys.map(([k]) => k), 'gi'), (m) => { const label = byKey.get(m.toLowerCase()); used.add(label); return label; }],
    ['home', homeRe ? new RegExp(`${esc(home)}(?![A-Za-z0-9_.-])`, 'g') : null, () => '~'],
  ].filter(([, re]) => re);
  const deep = (v, f) => (typeof v === 'string' ? f(v) : Array.isArray(v) ? v.map((x) => deep(x, f))
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [f(k), deep(x, f)])) : v);
  return (lines, counts) => {
    const out = [];
    for (const l of lines) {
      let o;
      try { o = JSON.parse(l); } catch { continue; } // a truncated line cannot be redacted as JSON and is left out
      // Redact decoded strings, not JSON text: an assignment's `\S+` would otherwise swallow the JSON punctuation.
      const red = deep(o, (s) => rules.reduce((t, [name, re, to]) => t.replace(re, (m) => { counts[name]++; return to(m); }), s));
      deep(red, (s) => { // AC-5 (e): scan the redacted text again with every rule
        for (const [name, re] of rules) { re.lastIndex = 0; if (re.test(s)) throw guard(`the redacted transcripts still match the ${name} rule; no archive written`); }
        return s;
      });
      out.push(JSON.stringify(red));
    }
    return out;
  };
}
const jsonl = (lines) => Buffer.from(lines.length ? `${lines.join('\n')}\n` : '');

function envValues(files) {
  const values = new Set();
  for (const file of files) {
    if (!existsSync(file)) continue;
    let env;
    try { env = JSON.parse(readFileSync(file, 'utf8'))?.env ?? {}; } catch { throw guard(`cannot read the env values of a settings file (${file}), so they cannot be redacted; no archive written`); }
    for (const v of Object.values(env)) if (String(v).length >= ENV_MIN) values.add(String(v));
  }
  return [...values];
}

const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// A minimal deflate zip writer.
// shortcut: no Zip64, so an archive or entry of 4 GiB or more, or 65,535 entries, stops the export; add Zip64 when real exports get there.
function zipWriter(fd, date) {
  const time = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  const day = ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const central = [];
  let offset = 0;
  const write = (b) => { for (let n = 0; n < b.length;) n += writeSync(fd, b, n); offset += b.length; };
  const tooBig = () => guard('the archive would reach the 4 GiB zip limit; narrow the scope; no archive written');
  const header = (sig, size) => { const h = Buffer.alloc(size); h.writeUInt32LE(sig, 0); return h; };
  return {
    add(name, data) {
      const body = deflateRawSync(data), n = Buffer.from(name), crc = crc32(data);
      if (data.length >= 0xffffffff || offset + 30 + n.length + body.length >= 0xffffffff || central.length >= 0xfffe) throw tooBig();
      const h = header(0x04034b50, 30);
      h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8); h.writeUInt16LE(time, 10); h.writeUInt16LE(day, 12);
      h.writeUInt32LE(crc, 14); h.writeUInt32LE(body.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
      central.push({ n, crc, c: body.length, u: data.length, at: offset });
      write(h); write(n); write(body);
    },
    end() {
      const start = offset;
      for (const e of central) {
        const c = header(0x02014b50, 46);
        c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10); c.writeUInt16LE(time, 12); c.writeUInt16LE(day, 14);
        c.writeUInt32LE(e.crc, 16); c.writeUInt32LE(e.c, 20); c.writeUInt32LE(e.u, 24); c.writeUInt16LE(e.n.length, 28); c.writeUInt32LE(e.at, 42);
        write(c); write(e.n);
      }
      if (offset >= 0xffffffff) throw tooBig();
      const z = header(0x06054b50, 22);
      z.writeUInt16LE(central.length, 8); z.writeUInt16LE(central.length, 10); z.writeUInt32LE(offset - start, 12); z.writeUInt32LE(start, 16);
      write(z);
    },
  };
}

// `seen` adds the names the redacted transcripts hold (every custom title and model, not only the last title or the models with usage) and the labels the redaction wrote.
function report({ createdAt, plugin, scope, scopeText, recs, seen, contents, redactions }) {
  const all = [...recs.map((r) => ({ ...r, projects: [r.project], titles: r.title === null ? [] : [r.title] })), ...seen];
  const distinct = (f) => [...new Set(all.flatMap((r) => f(r) ?? []))];
  const names = [
    ['Project labels', distinct((r) => r.projects)],
    ['Session titles', distinct((r) => r.titles)],
    ['Branches', distinct((r) => r.branches)],
    ['PR links', distinct((r) => r.prLinks)],
    ['Models', distinct((r) => r.models)],
    ['Skills', distinct((r) => r.skills && Object.keys(r.skills))],
    ['Tools', distinct((r) => r.tools && Object.keys(r.tools))],
  ];
  const times = recs.flatMap((r) => [r.startedAt, r.endedAt]).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
  const totals = Object.fromEntries(RULES.map((k) => [k, redactions.reduce((a, r) => a + r.counts[k], 0)]));
  const summary = [
    '| Item | Value |', '| --- | --- |',
    `| Written | ${createdAt}, on this machine; nothing was uploaded |`,
    `| Plugin | ${plugin} |`,
    `| Scope | ${scopeText} |`,
    `| Sessions | ${recs.length} |`,
    `| First timestamp | ${times[0] ?? 'none'} |`,
    `| Last timestamp | ${times.at(-1) ?? 'none'} |`,
    `| Contents | ${contents.join(', ')} |`,
    ...names.map(([title, xs]) => `| ${title} | ${xs.length} |`),
    `| Redactions | ${scope.transcripts ? RULES.map((k) => `${k} ${totals[k]}`).join(', ') : 'none: no transcripts' } |`,
  ].join('\n');
  const text = [
    '# dev-export report', '',
    'This archive was written on this machine by `/dev-export` and was not uploaded. Read this report before you share the archive: it lists every name the archive holds.', '',
    scope.transcripts
      ? 'It holds metrics and redacted transcripts. Tokens, env values from the settings files, email addresses, the home directory and the `DEV_EXPORT_LABELS` names were replaced by pattern; pattern redaction cannot prove that free text, file contents or command output hold nothing private, so read the transcripts too. The metrics keep their branches and PR links as recorded, repository names included.'
      : 'It holds metrics only: counts, Claude Code\'s own names, session titles, git branches and PR links, and no message text.',
    '', '## Summary', '', summary, '', '## Names in the archive',
    ...names.flatMap(([title, xs]) => ['', `### ${title}`, '', ...(xs.length ? xs.map((x) => `- ${x}`) : ['- none'])]),
    ...(scope.transcripts ? ['', '## Redactions per session', '', `| Session | ${RULES.join(' | ')} |`, `| --- |${' --- |'.repeat(RULES.length)}`,
      ...redactions.map((r) => `| ${r.sessionId} | ${RULES.map((k) => r.counts[k]).join(' | ')} |`)] : []),
    '',
  ].join('\n');
  return { text, summary };
}

function main(sessionId, argsText) {
  const file = readSettings()['dev-export'] ?? {};
  const a = parseArgs(argsText);
  const labels = exportLabels(process.env, file);
  const configDir = resolve(expand(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')));
  const now = new Date(), createdAt = now.toISOString();
  const fileName = `dev-export-${createdAt.replace(/[-:]/g, '').replace(/\.\d+/, '')}.zip`;
  const given = a.out ?? process.env.DEV_EXPORT_OUT ?? file.out;
  let out = resolve(expand(given || join(configDir, 'exports')));
  if (!given || given.endsWith('/') || (existsSync(out) && statSync(out).isDirectory())) out = join(out, fileName);
  if (existsSync(out)) throw usage(`${out} already exists; it is kept unchanged; pass another out= path`);

  const kind = a.all ? 'all' : a.project || a.since ? 'filter' : 'session';
  let candidates = mainTranscripts(configDir);
  if (kind === 'session') {
    if (!sessionId) throw usage('no session id and no scope argument; pass project=, since= or all');
    candidates = candidates.filter((t) => t.id === sessionId).slice(0, 1);
    if (!candidates.length) throw usage(`no transcript for session ${one(sessionId)} in ${join(configDir, 'projects')}`);
  }
  const projectPath = a.project && resolve(expand(a.project));
  const sessions = [];
  for (const t of candidates) {
    const main = readLines(t.file), subs = t.subs.map((s) => readLines(s.file));
    const s = summarizeTranscript(main, subs), f = sessionFacts(main, subs);
    if (projectPath && !(f.cwd && within(projectPath, f.cwd))) continue;
    if (a.since && !(Date.parse(s.endedAt) >= a.sinceMs)) continue;
    sessions.push({ t, s, f });
  }
  if (!sessions.length) throw usage('the scope selects no session; no archive written');
  const start = (x) => (x.s.startedAt ? Date.parse(x.s.startedAt) : Infinity);
  sessions.sort((x, y) => start(x) - start(y) || x.t.id.localeCompare(y.t.id));

  // AC-3 (b): the DEV_EXPORT_LABELS label of the cwd or a folder above it, else project-<n> by start time.
  const pathLabels = labels.filter((l) => l.path).sort((x, y) => y.key.length - x.key.length);
  const numbered = new Map();
  const labelOf = (p) => (p && pathLabels.find((l) => within(l.key, p))?.label)
    ?? numbered.get(p) ?? numbered.set(p, `project-${numbered.size + 1}`).get(p);
  const recs = sessions.map(({ t, s, f }) => ({
    sessionId: t.id, project: labelOf(f.cwd), title: f.title, branches: f.branches, prLinks: f.prLinks,
    claudeCodeVersion: f.claudeCodeVersion, entrypoint: f.entrypoint,
    models: s.models, startedAt: s.startedAt, endedAt: s.endedAt, activeSeconds: s.activeSeconds, requests: s.requests, tokens: s.tokens,
    costUsd: s.costUsd, peakContext: s.peakContext, compactions: s.compactions, goal: s.goal, rateLimits: s.rateLimits, apiErrors: s.apiErrors, denials: s.denials,
    subagents: t.subs.length, skills: f.skills, tools: f.tools, toolErrors: f.toolErrors, permissions: f.permissions,
  }));
  recs.forEach(checkShape);
  const scope = { kind, project: projectPath ? labelOf(projectPath) : null, since: a.since ?? null };
  const scopeText = kind === 'session' ? `this session (${recs[0].sessionId})` : kind === 'all' ? 'all sessions of this account'
    : `filter: ${[scope.project && `project ${scope.project}`, scope.since && `since ${scope.since}`].filter(Boolean).join(', ')}`;
  const contents = a.transcripts ? ['metrics', 'transcripts'] : ['metrics'];
  const used = new Set();
  const redact = a.transcripts && redactor(envValues([join(configDir, 'settings.json'),
    ...new Set(sessions.flatMap(({ f }) => (f.cwd ? [join(f.cwd, '.claude', 'settings.json'), join(f.cwd, '.claude', 'settings.local.json')] : [])))]), labels, used);
  const plugin = `dev-skills ${JSON.parse(readFileSync(new URL('../../../.claude-plugin/plugin.json', import.meta.url), 'utf8')).version}`;

  mkdirSync(dirname(out), { recursive: true });
  const tmp = join(dirname(out), `.${basename(out)}.${process.pid}.tmp`);
  let fd = openSync(tmp, 'wx');
  try {
    const zip = zipWriter(fd, now), files = [];
    const put = (path, data) => { zip.add(path, data); files.push({ path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }); };
    const redactions = [], seen = [];
    if (redact) for (const { t } of sessions) {
      const counts = Object.fromEntries(RULES.map((k) => [k, 0]));
      const mainLines = redact(readLines(t.file), counts), subLines = t.subs.map((s) => redact(readLines(s.file), counts));
      put(`transcripts/${t.id}.jsonl`, jsonl(mainLines));
      t.subs.forEach((s, i) => put(`transcripts/${t.id}/subagents/${s.name}`, jsonl(subLines[i])));
      redactions.push({ sessionId: t.id, counts });
      seen.push(sessionFacts(mainLines, subLines));
    }
    seen.push({ projects: [...used] });
    put('metrics.jsonl', Buffer.from(recs.map((r) => `${JSON.stringify(r)}\n`).join('')));
    const { text, summary } = report({ createdAt, plugin, scope: { ...scope, transcripts: a.transcripts }, scopeText, recs, seen, contents, redactions });
    put('report.md', Buffer.from(text));
    zip.add('manifest.json', Buffer.from(`${JSON.stringify({ format: 'dev-export', version: 1, createdAt, plugin, scope, contents, sessions: recs.length, files }, null, 2)}\n`));
    zip.end();
    closeSync(fd);
    fd = null;
    try { linkSync(tmp, out); } catch (e) { // a hard link never replaces a file that appeared meanwhile
      if (e.code === 'EEXIST') throw usage(`${out} already exists; it is kept unchanged; pass another out= path`);
      throw e;
    }
    return `${out}\n\n${summary}\n`;
  } finally {
    if (fd !== null) closeSync(fd);
    rmSync(tmp, { force: true });
  }
}

export { checkShape, mainTranscripts, readLines, sessionFacts, within };

const direct = process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
if (direct) {
  try {
    process.stdout.write(main(process.argv[2] ?? '', process.argv[3] ? readFileSync(process.argv[3], 'utf8') : ''));
  } catch (e) {
    process.stderr.write(`dev-export: ${String(e?.message ?? e).split('\n')[0]}\n`);
    process.exitCode = e instanceof Stop ? e.code : 1;
  }
}
