#!/usr/bin/env node
// Find and manage the dev-batch coordinators on this host, from outside Claude and Codex.
//
//   node scripts/coordinators.mjs [list] [--json]
//   node scripts/coordinators.mjs switch <alias> [--from <alias|codex>]... [--batch <batch>]... [--stop-old] [--apply]
//   node scripts/coordinators.mjs add <batch> <alias> [--apply]
//   node scripts/coordinators.mjs stop <batch>... [--apply]
//   node scripts/coordinators.mjs remove <batch>... [--apply]
//   node scripts/coordinators.mjs b <batch> status|pause|resume|clear|start
//   node scripts/coordinators.mjs attach <batch>
//
// <batch> is a state directory, owner/repo/src as `list` prints it, or a unique coordinator name. switch, add, stop and
// remove only print their plan unless --apply is given. --helper <batch.mjs> overrides the dev-batch helper that is run.
//
// list    Rebuilds <state root>/dev-batch/coordinators.json. The state root is XDG_STATE_HOME or ~/.local/state.
//         coordinator-display.json identifies the agent. Name and account disagreements with coordinator.json or the
//         live session appear under `conflicts`. A live Claude session of the recorded name in the batch's checkout
//         decides the account. Similar names in that checkout are advisory candidates when the recorded session is gone.
//         The ledger's Active coordinator line is copied into `ledger` for reference.
// switch  Runs dev-batch's `handover` for each selected batch: it pauses launches, stops the loop and launches the new
//         coordinator in <alias>, whose takeover restarts the loop. By default it moves the Claude coordinators of every
//         other account; Codex coordinators move only with --from codex. Batches the owner paused are skipped.
//         --stop-old stops the old coordinator when it is an idle Claude background session.
// add     Starts a coordinator in <alias> for a batch whose coordinator is gone, with the same `handover`.
// stop    Pauses the batch, stops its loop, turns off its Codex wake and stops its coordinator: a Claude background
//         session listed as idle, or a Codex thread, which is archived. `add` brings a coordinator back, and the
//         owner resumes the batch from it.
// remove  Stops the batch as `stop` does, then moves its state to <state root>/dev-batch-removed/, where dev-batch no
//         longer sees it. Moving it back restores the batch.
// b       Runs one owner-safe dev-batch subcommand at once, with the helper the batch's loop runs (else the newest
//         installed), so no versioned path is typed. The other subcommands need the coordinator's judgment.
//         A loop stopped from outside without a pause does not stay stopped: the coordinator restarts it.
// attach  Opens the coordinator's Claude background session in this terminal, from the account it runs in.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { inCheckout } from '../plugins/dev-skills/skills/dev-batch/scripts/sessions.mjs';

const env = process.env;
const HOME = env.HOME || homedir();
const expand = (p) => (p === '~' || p?.startsWith('~/') ? join(HOME, p.slice(1)) : p);
const root = join(env.XDG_STATE_HOME || join(HOME, '.local', 'state'), 'dev-batch');
const readJson = (file, fallback = null) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };
const readJsonText = (text) => { try { return JSON.parse(text); } catch { return null; } };
const dirs = (dir) => { try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)); } catch { return []; } };
const known = (v) => (v && v !== 'unknown' ? v : null);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const live = (s) => s != null && s.state !== 'stopped' && s.state !== 'failed' && (s.state !== 'done' || !!s.pid);
const idle = (s) => live(s) && (s.kind ?? 'background') === 'background' && ['done', 'blocked', 'limited'].includes(s.state) && s.status !== 'busy';
const dirOf = (accounts, alias) => accounts.find((a) => a.alias === alias)?.dir ?? null;

function loopOf(pid, dir) { // the batch's loop, and the helper it runs
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return { pid, alive: false }; }
  let args;
  // shortcut: without /proc (macOS) a reused PID counts as the loop; compare the command line there too if that bites.
  try { args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { return { pid, alive: true }; }
  return args.includes(dir) ? { pid, alive: true, helper: args.find((a) => a.endsWith('batch.mjs')) ?? null } : { pid, alive: false };
}

function agents(dir) { // Claude background sessions of one account, including stopped ones
  // Claude's sandbox can report live sessions as failed when it cannot reach the daemon.
  if (env.SANDBOX_RUNTIME === '1') return null;
  const r = spawnSync('claude', ['agents', '--json', '--all'], { env: { ...env, CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8', timeout: 30000 });
  const list = readJsonText(r.stdout);
  return r.status === 0 && Array.isArray(list) && list.every((x) => typeof x?.id === 'string') ? list : null;
}

// shortcut: reads Codex's thread index, since no Codex command lists threads by name; switch when one does.
function codexThread(name, batch, sharedName) {
  const home = expand(env.CODEX_HOME) || join(HOME, '.codex');
  const ids = new Set();
  try {
    for (const line of readFileSync(join(home, 'session_index.jsonl'), 'utf8').split('\n')) {
      const e = readJsonText(line);
      if (e?.thread_name === name && e.id) ids.add(e.id);
    }
  } catch { return null; }
  if (!ids.size) return null;
  let [id] = ids;
  const binding = readJson(join(batch.dir, 'wake-binding.json'));
  if (sharedName || ids.size > 1 || binding?.threadId) {
    if (binding?.host !== hostname() || !inCheckout(batch.checkout, binding) || !ids.has(binding.threadId)) return { ambiguous: true };
    id = binding.threadId;
  }
  let archived = false;
  try { archived = readdirSync(join(home, 'archived_sessions')).some((f) => f.includes(id)); } catch { /* none archived */ }
  return { id, archived };
}

function collect() {
  const batches = [];
  for (const dir of dirs(root).flatMap(dirs).flatMap(dirs)) {
    const s = readJson(join(dir, 'settings.json'));
    if (!s || existsSync(join(dir, 'summary.json'))) continue;
    const route = readJson(join(dir, 'coordinator.json'), {});
    const id = readJson(join(dir, 'coordinator-display.json'), {})?.identity ?? {};
    const accounts = (s.accounts ?? []).map((a) => ({ alias: a.alias, dir: resolve(expand(a.dir)) }));
    const agent = id.agent ?? null;
    const r = { name: known(route.coordinator), account: known(route.alias) };
    const accountDir = agent === 'claude' ? (id.accountDir ? resolve(expand(id.accountDir)) : dirOf(accounts, r.account)) : null;
    const account = accounts.find((a) => a.dir === accountDir)?.alias ?? null;
    const d = { name: known(id.locator) ?? known(id.label), account: id.accountDir ? account : null };
    let ledger = null;
    try { ledger = readFileSync(join(dir, 'ledger.last.md'), 'utf8').match(/^Active coordinator: (.*)$/m)?.[1] ?? null; } catch { /* not written yet */ }
    const lease = readJson(join(dir, 'lease.json'));
    batches.push({
      dir, batch: dir.slice(root.length + 1), checkout: s.cwd ?? null, paused: s.paused ?? false, accounts,
      loop: lease?.pid ? loopOf(lease.pid, dir) : null,
      coordinator: {
        agent, name: d.name ?? r.name, account, accountDir, ledger,
        conflicts: ['name', 'account'].filter((k) => r[k] && d[k] && r[k] !== d[k])
          .map((k) => `${k}: coordinator.json ${r[k]}, coordinator-display.json ${d[k]}`),
        session: null, thread: null,
      },
    });
  }
  // A coordinator may run outside its batch's pool, so look in every account any batch knows. A live session wins over
  // the records; when none runs under the recorded name, live sessions named like it in the checkout become candidates.
  const folders = [...new Set(batches.flatMap((b) => [...b.accounts.map((a) => a.dir), b.coordinator.accountDir]).filter(Boolean))];
  const listings = folders.map((dir) => ({ dir, entries: agents(dir) }));
  for (const b of batches) {
    const { coordinator: c, checkout, accounts } = b;
    if (c.agent !== 'claude' && c.name) c.thread = codexThread(c.name, b, batches.some((other) => other !== b && other.coordinator.name === c.name));
    if (c.agent === 'codex') continue;
    if (listings.some((a) => !a.entries)) { c.sessionUnknown = true; continue; }
    if (!c.name) continue;
    const local = listings.flatMap(({ dir, entries }) => entries.filter((x) => inCheckout(checkout, x))
      .map((x) => ({ ...x, dir, account: accounts.find((a) => a.dir === dir)?.alias ?? null })));
    const best = local.filter((x) => x.name === c.name).sort((p, q) => (live(q) - live(p))
      || ((q.dir === c.accountDir) - (p.dir === c.accountDir)) || ((q.startedAt ?? 0) - (p.startedAt ?? 0)))[0];
    if (best) {
      const { dir, account, id, state, status, pid, kind } = best;
      c.session = { dir, account, id, state, status, pid, kind };
      if (live(best) && dir !== c.accountDir) {
        c.conflicts.push(`account: recorded ${c.account ?? 'unknown'}, session runs in ${account ?? dir}`);
        c.account = account;
        c.accountDir = dir;
      }
    }
    const stem = c.name.match(/^(.*-[id]\d+)[a-z]\d*$/)?.[1]; // <abbr>-<i|d><N> of a coordinator name such as xx-d34c2
    if (stem && !live(best)) {
      c.candidates = local
        .filter((x) => live(x) && x.name !== c.name && x.name?.startsWith(stem) && /^[a-z]\d*$/.test(x.name.slice(stem.length))
          && !/-i\d+[ar]\d*$/.test(x.name))
        .map(({ account, dir, name, id, state }) => ({ account, dir, name, id, state }));
    }
  }
  return batches;
}

function save(batches) {
  const file = join(root, 'coordinators.json');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ generatedAt: new Date().toISOString(), batches }, null, 2)}\n`);
  renameSync(tmp, file);
  return file;
}

function show(b) {
  const c = b.coordinator;
  const session = c.sessionUnknown ? 'session listing unavailable' : c.session ? `session ${c.session.state ?? c.session.status}` : 'no background session';
  const where = !c.agent ? `unknown coordinator agent (${c.name ?? 'unknown'})`
    : c.agent === 'codex' ? `codex ${c.name ?? 'unknown'}, ${c.thread?.ambiguous ? 'ambiguous Codex thread' : c.thread ? `thread ${c.thread.id}${c.thread.archived ? ' (archived)' : ''}` : 'thread not found'}`
      : `claude ${c.name ?? 'unknown'}@${c.account ?? '?'}, ${session}`;
  const loop = b.loop ? (b.loop.alive ? `loop ${b.loop.pid}` : 'loop stopped') : 'no loop';
  console.log(`${b.batch}  ${where}  ${loop}${b.paused ? `  paused(${b.paused})` : ''}`);
  for (const x of c.conflicts) console.log(`  ! ${x}`);
  showCandidates(c);
}

function showCandidates(c) {
  for (const x of c.candidates ?? []) console.log(`  ? maybe the old coordinator: ${x.name} (${x.account ?? x.dir} ${x.state}, id ${x.id})`);
}

function newestHelper(accountDir) { // the newest dev-skills installed in that account, which its takeover will run
  const found = dirs(join(accountDir, 'plugins', 'cache')).flatMap((m) => dirs(join(m, 'dev-skills')))
    .map((v) => join(v, 'skills', 'dev-batch', 'scripts', 'batch.mjs')).filter((p) => existsSync(p));
  const ver = (p) => p.split(/[\\/]/).at(-5).split('.').map(Number);
  return found.sort((a, b) => { const x = ver(a); const y = ver(b); return (y[0] - x[0]) || (y[1] - x[1]) || (y[2] - x[2]); })[0] ?? null;
}

function helper(B, b, [sub, ...rest], caller) { // → { json } or { error }
  if (!B) return { error: 'no dev-skills helper is installed in this batch\'s accounts: pass --helper <batch.mjs>' };
  let r;
  for (let i = 0; i < 3; i += 1) {
    r = spawnSync(process.execPath, [B, sub, '--batch', b.dir, ...rest], { env: { ...env, CLAUDE_CONFIG_DIR: caller }, encoding: 'utf8' });
    if (r.status === 0 || !/loop-busy|lease-held/.test(`${r.stdout}${r.stderr}`)) break;
    if (i < 2) sleep(10_000); // let the loop finish its current tick before the next attempt
  }
  return r.status === 0 ? { json: readJsonText(r.stdout) } : { error: `${r.stdout}${r.stderr}`.trim() || `exit ${r.status}` };
}

function cli(cmd, args, accountDir) {
  const r = spawnSync(cmd, args, { env: accountDir ? { ...env, CLAUDE_CONFIG_DIR: accountDir } : env, encoding: 'utf8' });
  return r.status === 0 ? {} : { error: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() || r.error?.message || `exit ${r.status}` };
}

function stopIdle(b) {
  // Handover or pause may have waited for the lease since collect() observed this session.
  const { dir, id } = b.coordinator.session;
  const current = agents(dir)?.find((x) => x.id === id && x.name === b.coordinator.name && inCheckout(b.checkout, x));
  return idle(current) ? cli('claude', ['stop', id], dir) : { error: 'cannot confirm this session is still idle in the checkout' };
}

// switch and add: dev-batch's handover launches the coordinator in <target> and records it.
function handover(b, target, { helper: B0, stopOld, apply }) {
  const c = b.coordinator;
  const to = b.accounts.find((a) => a.alias === target);
  if (!to) return skip(b, `${target} is not in this batch's accounts (${b.accounts.map((a) => a.alias).join(', ')})`);
  const B = B0 ?? newestHelper(to.dir);
  if (!B) return skip(b, `no dev-skills is installed in ${to.dir}`);
  console.log(`${apply ? 'handover' : 'plan'} ${b.batch}: ${c.agent ?? 'no'} coordinator ${c.name ?? 'unknown'}${c.account ? ` (${c.account})` : ''} -> ${target}`);
  if (b.paused === true) console.log('  the batch stays paused: resume it from the new coordinator with /dev-batch resume');
  if (!apply) return true;
  // handover refuses when the caller's own account is the target, so call it from the old or another account.
  const caller = c.accountDir && c.accountDir !== to.dir ? c.accountDir : b.accounts.find((a) => a.dir !== to.dir)?.dir;
  const r = helper(B, b, ['handover', '--acct', target], caller ?? join(HOME, '.claude'));
  if (r.error) { console.log(`  failed: ${r.error}`); return false; }
  console.log(`  new coordinator ${r.json?.session ?? '(see the ledger)'} in ${target}`);
  if (c.thread?.id && !c.thread.archived) console.log(`  old Codex thread left open: codex archive ${c.thread.id}`);
  showCandidates(c);
  const s = c.session;
  if (!live(s)) return true;
  if (stopOld && idle(s)) return report('stop the old coordinator', stopIdle(b));
  console.log(`  old coordinator still open: ${c.name} (${s.account ?? s.dir}, id ${s.id})`);
  return true;
}

// The helper the batch's loop runs, else the newest one installed in its accounts; called from the coordinator's account.
const ownHelper = (b, B0) => B0 ?? b.loop?.helper ?? b.accounts.map((a) => newestHelper(a.dir)).find(Boolean) ?? null;
const callerOf = (b) => b.coordinator.accountDir ?? b.accounts[0]?.dir ?? join(HOME, '.claude');
const openThread = (c) => c.agent === 'codex' && c.thread && !c.thread.ambiguous && !c.thread.archived;

const FORWARD = ['status', 'pause', 'resume', 'clear', 'start'];
function forward(b, sub, { helper: B0 }) {
  if (!FORWARD.includes(sub)) { console.log(`b runs only ${FORWARD.join(', ')}; ask the coordinator to run ${sub}`); return false; }
  const B = ownHelper(b, B0);
  if (!B) { console.log('no dev-skills helper is installed in this batch\'s accounts: pass --helper <batch.mjs>'); return false; }
  const c = b.coordinator;
  if (sub === 'start' && !c.sessionUnknown && !live(c.session) && !openThread(c)) {
    console.log(`${b.batch} has no running coordinator: its judgment events wait until one is added`);
  }
  return spawnSync(process.execPath, [B, sub, '--batch', b.dir], { env: { ...env, CLAUDE_CONFIG_DIR: callerOf(b) }, stdio: 'inherit' }).status === 0;
}

function attach(b) {
  const c = b.coordinator;
  const s = c.session;
  if (c.sessionUnknown) return report(b.batch, { error: 'session listing unavailable: run from a shell with access to the Claude daemon' });
  if (live(s)) return spawnSync('claude', ['attach', s.id], { env: { ...env, CLAUDE_CONFIG_DIR: s.dir }, stdio: 'inherit' }).status === 0;
  if (openThread(c)) { console.log(`${b.batch}: Codex coordinator ${c.name}: codex resume ${c.thread.id}`); return true; }
  const maybe = c.candidates?.length ? `; maybe ${c.candidates.map((x) => `${x.name} (${x.account ?? x.dir})`).join(', ')}` : '';
  console.log(`${b.batch}: no running background session for ${c.name ?? 'its coordinator'}${maybe}`);
  return false;
}

function stopBatch(b, { helper: B0, apply }) {
  const c = b.coordinator;
  const B = ownHelper(b, B0);
  const caller = callerOf(b);
  const steps = [];
  if (b.paused !== true) steps.push(['pause the batch', () => helper(B, b, ['pause'], caller)]);
  if (b.loop?.alive) steps.push([`stop loop ${b.loop.pid}`, () => helper(B, b, ['stop'], caller)]);
  if (existsSync(join(b.dir, 'wake-binding.json'))) steps.push(['turn off the Codex wake', () => helper(B, b, ['wake-config', '--off'], caller)]);
  const s = c.session;
  if (live(s)) {
    if (idle(s)) steps.push([`stop ${c.name} (${s.account ?? s.dir}, ${s.state})`, () => stopIdle(b)]);
    else console.log(`  ${c.name} is ${s.status === 'busy' ? 'busy' : s.state ?? 'unknown'}: stop it later from its session (id ${s.id})`);
  } else if (c.agent === 'claude') console.log(`  no background session runs ${c.name ?? 'the coordinator'}: close an interactive one yourself`);
  if (c.agent === 'codex' && c.thread && !c.thread.archived) steps.push([`archive Codex thread ${c.thread.id}`, () => cli('codex', ['archive', c.thread.id])]);
  showCandidates(c);
  if (!steps.length) console.log('  nothing to stop');
  for (const [label, act] of steps) {
    if (!apply) console.log(`  ${label}`);
    else if (!report(label, act())) return false;
  }
  return true;
}

function removeBatch(b, opts) {
  if (!stopBatch(b, opts)) return false;
  let to = join(`${root}-removed`, b.batch);
  if (existsSync(to)) to += `-${Date.now()}`;
  if (!opts.apply) { console.log(`  move the state to ${to}`); return true; }
  mkdirSync(dirname(to), { recursive: true });
  renameSync(b.dir, to);
  console.log(`  moved the state to ${to}; move it back to restore the batch`);
  return true;
}

function skip(b, why) { console.log(`skip ${b.batch}: ${why}`); return true; }
function report(label, r) { console.log(`  ${label}: ${r.error ? `failed: ${r.error}` : 'done'}`); return !r.error; }
function select(batches, names) {
  const selected = new Set();
  for (const name of names) {
    const path = resolve(expand(name));
    const exact = batches.find((b) => b.dir === path || b.batch === name);
    const matches = exact ? [exact] : batches.filter((b) => b.coordinator.name === name);
    if (matches.length !== 1) {
      console.log(matches.length ? `ambiguous ${name}: ${matches.map((b) => b.batch).join(', ')}` : `no unfinished batch matches ${name}`);
      return null;
    }
    selected.add(matches[0]);
  }
  return selected;
}

function manageBatch(b, cmd, opts) {
  const c = b.coordinator;
  const [target] = opts.words;
  if (cmd === 'switch') {
    const inAccount = (alias) => c.accountDir && c.accountDir === dirOf(b.accounts, alias);
    const from = c.agent === 'codex' ? opts.from.includes('codex')
      : c.agent === 'claude' && (!opts.from.length || opts.from.some((alias) => alias !== 'codex' && inAccount(alias)));
    if (!from) return true;
    if (inAccount(target)) return skip(b, `already in ${target}`);
    if (b.paused && b.paused !== 'handover') return skip(b, 'paused by the owner');
  }
  if (c.sessionUnknown && (cmd !== 'switch' || opts.stopOld)) {
    return report(b.batch, { error: 'session listing unavailable: run from a shell with access to the Claude daemon' });
  }
  if (cmd === 'switch') return handover(b, target, opts);
  if (c.thread?.ambiguous) return report(b.batch, { error: 'ambiguous Codex thread: check the batch wake binding' });
  if (cmd === 'add') {
    if (live(c.session)) return skip(b, `${c.name} still runs in ${c.session.account ?? c.session.dir}: use switch`);
    if (c.thread && !c.thread.archived) return skip(b, `Codex thread ${c.thread.id} is still open: use switch --from codex`);
    return handover(b, opts.words[1], { ...opts, stopOld: false });
  }
  console.log(`${opts.apply ? cmd : `plan ${cmd}`} ${b.batch}`);
  return cmd === 'stop' ? stopBatch(b, opts) : removeBatch(b, opts);
}

function manage(cmd, opts) {
  const batches = collect();
  const names = cmd === 'switch' ? opts.only : ['add', 'b', 'attach'].includes(cmd) ? opts.words.slice(0, 1) : opts.words;
  const picked = names.length ? select(batches, names) : batches;
  if (!picked) return 1;
  if (cmd === 'b' || cmd === 'attach') { // no registry line: `b <batch> status` prints JSON that may be piped
    const [b] = picked;
    return (cmd === 'b' ? forward(b, opts.words[1], opts) : attach(b)) ? 0 : 1;
  }
  let failed = false;
  for (const b of picked) if (!manageBatch(b, cmd, opts)) failed = true;
  console.log(`registry: ${save(opts.apply ? collect() : batches)}`);
  return failed ? 1 : 0;
}

const USAGE = `usage: coordinators.mjs [list] [--json]
       coordinators.mjs switch <alias> [--from <alias|codex>]... [--batch <batch>]... [--stop-old] [--apply]
       coordinators.mjs add <batch> <alias> [--apply]
       coordinators.mjs stop|remove <batch>... [--apply]
       coordinators.mjs b <batch> status|pause|resume|clear|start
       coordinators.mjs attach <batch>
  <batch>: state directory, owner/repo/src or unique coordinator name; --helper <batch.mjs> overrides the dev-batch helper`;
const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith('--') ? args.shift() : 'list';
const opts = { words: [], from: [], only: [], helper: null, stopOld: false, apply: false, json: false };
const fail = () => { console.error(USAGE); process.exit(2); };
const value = () => args.shift() ?? fail();
while (args.length) {
  const a = args.shift();
  if (a === '--from') opts.from.push(value());
  else if (a === '--batch') opts.only.push(value());
  else if (a === '--helper') opts.helper = resolve(expand(value()));
  else if (a === '--stop-old') opts.stopOld = true;
  else if (a === '--apply') opts.apply = true;
  else if (a === '--json') opts.json = true;
  else if (!a.startsWith('--')) opts.words.push(a);
  else fail();
}
const arity = { list: [0, 0], switch: [1, 1], add: [2, 2], stop: [1, Infinity], remove: [1, Infinity], b: [2, 2], attach: [1, 1] }[cmd];
if (!arity || opts.words.length < arity[0] || opts.words.length > arity[1]) fail();
if (!existsSync(root) && (cmd === 'list' || (cmd === 'switch' && !opts.only.length))) {
  console.log(`no dev-batch state in ${root}`); process.exit(0);
}
if (cmd === 'list') {
  const batches = collect();
  const file = save(batches);
  if (opts.json) console.log(readFileSync(file, 'utf8').trimEnd());
  else { batches.forEach(show); console.log(`registry: ${file}`); }
} else process.exitCode = manage(cmd, opts);
