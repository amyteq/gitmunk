#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { setTimeout } from 'node:timers/promises';

const WINDOW_MS = 60_000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TIME = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d{1,3})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const jobFile = 'job.json';
const claimFile = 'claim.json';
const resultFile = 'result.json';
const unsupportedSession = 'Existing-session dispatch is unsupported because background resume can send the prompt to a copy.';

function appointment(at) {
  const parts = TIME.exec(at);
  const due = Date.parse(at);
  if (!parts || !Number.isFinite(due) ||
      new Date(parts[1] + 'Z').toISOString().slice(0, 19) !== parts[1]) {
    throw new Error('Use a valid RFC 3339 date and time with Z or a numeric UTC offset.');
  }
  return { due, timezone: parts[3] };
}

function directory(path) {
  const real = realpathSync(path);
  if (!statSync(real).isDirectory()) throw new Error('Worktree and profile must name directories.');
  return real;
}

function validTarget({ name, session }) {
  return session === undefined
    ? typeof name === 'string' && name.trim() && !/[\x00-\x1f\x7f]/.test(name) && !name.startsWith('-')
    : name === undefined && UUID.test(session);
}

function readPrompt(file) {
  const prompt = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
  if (!prompt.trim() || prompt.includes('\0')) throw new Error('Provide a nonempty UTF-8 prompt without NUL bytes.');
  return prompt;
}

function createJob(args) {
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(['at', 'worktree', 'profile', 'prompt-file', 'name', 'session']
      .map((key) => [key, { type: 'string' }])),
  });
  const { at, name, session } = values;
  if (!at || !values.worktree || !values.profile || !values['prompt-file']) {
    throw new Error('Provide --at, --worktree, --profile and --prompt-file.');
  }
  if (session !== undefined) throw new Error(unsupportedSession);
  const target = { name };
  if (!validTarget(target)) throw new Error('Provide a valid --name for a fresh background session.');
  const { due } = appointment(at);
  if (due <= Date.now()) throw new Error('The scheduled time must be in the future.');
  const worktree = directory(values.worktree);
  const profile = directory(values.profile);
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: worktree, encoding: 'utf8' });
  if (git.status !== 0 || git.stdout !== worktree + '\n') throw new Error('Use the root of a Git worktree.');
  const prompt = readPrompt(values['prompt-file']);
  if (due <= Date.now()) throw new Error('The scheduled time must be in the future.');
  const stateRoot = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  if (!isAbsolute(stateRoot)) throw new Error('XDG_STATE_HOME must be an absolute path.');
  const jobs = join(stateRoot, 'dev-schedule');
  mkdirSync(jobs, { recursive: true, mode: 0o700 });
  const path = mkdtempSync(join(jobs, 'job-'));
  writeFileSync(join(path, 'prompt.txt'), prompt, { mode: 0o600 });
  writeFileSync(join(path, jobFile), JSON.stringify({ at, worktree, profile, target }), { mode: 0o600 });
  return path;
}

function readJson(dir, file) {
  return JSON.parse(readFileSync(join(dir, file), 'utf8'));
}

function readJob(dir) {
  const job = readJson(dir, jobFile);
  const { due, timezone } = appointment(job.at);
  if (!isAbsolute(job.worktree) || !isAbsolute(job.profile) || !validTarget(job.target)) {
    throw new Error('Invalid scheduler record.');
  }
  return { ...job, due, timezone, dir };
}

function status(job) {
  const { dir, at, due, timezone, worktree, profile, target } = job;
  const identity = { job: dir, at, timezone, worktree, profile, target };
  if (existsSync(join(dir, resultFile))) return { ...identity, ...readJson(dir, resultFile) };
  if (existsSync(join(dir, claimFile))) {
    let expectedSessionId;
    try { ({ expectedSessionId } = readJson(dir, claimFile)); } catch {}
    return { ...identity, state: 'uncertain', expectedSessionId, reason: 'A dispatch claim has no final receipt.' };
  }
  return { ...identity, state: Date.now() - due >= WINDOW_MS ? 'missed' : 'waiting' };
}

function dispatch(job, expectedSessionId) {
  const blocked = (reason) => ({ state: 'blocked', reason });
  if (job.target.session !== undefined) return blocked(unsupportedSession);
  try {
    if (directory(job.worktree) !== job.worktree || directory(job.profile) !== job.profile) {
      return blocked('The worktree or profile path has changed.');
    }
  } catch {
    return blocked('The worktree or profile is unavailable.');
  }
  const env = { ...process.env, CLAUDE_CONFIG_DIR: job.profile };
  // The scheduler can be started by a Claude Code skill, but dispatch is a separate CLI invocation.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SESSION_ID;
  const claude = (args) => spawnSync('claude', args, {
    cwd: job.worktree, env, encoding: 'utf8', timeout: 30_000,
  });
  const authResult = claude(['auth', 'status', '--json']);
  if (authResult.error?.code === 'ENOENT') return blocked('Claude Code is unavailable on PATH.');
  let auth;
  try { if (authResult.status === 0) auth = JSON.parse(authResult.stdout); } catch {}
  if (!auth?.loggedIn || auth.authMethod !== 'claude.ai' || auth.apiProvider !== 'firstParty') {
    return blocked('The selected profile did not report a first-party Claude subscription login.');
  }
  const prompt = readPrompt(join(job.dir, 'prompt.txt'));
  if (Date.now() - job.due >= WINDOW_MS) return { state: 'missed' };
  const result = claude(['--bg', '--name', job.target.name, '--session-id', expectedSessionId, '--', prompt]);
  writeFileSync(join(job.dir, 'launch.json'),
    JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr }), { flag: 'wx', mode: 0o600 });
  // The CLI colors the printed id.
  const [stdout, stderr] = [result.stdout ?? '', result.stderr ?? ''].map(stripVTControlCharacters);
  const attachId = /^backgrounded · ([a-f0-9]{8})(?: · |$)/m.exec(stdout)?.[1];
  if (result.status === 0 && attachId && !/^note:/im.test(stdout) && !/^note:/im.test(stderr)) {
    if (attachId === expectedSessionId.slice(0, 8)) return { state: 'submitted', sessionId: expectedSessionId, attachId };
    // `--bg` can start the session under its own ID. Match the printed id, never the name, which `/rename` changes.
    const listing = claude(['agents', '--json', '--all']);
    let matches = [];
    try { if (listing.status === 0) matches = JSON.parse(listing.stdout).filter((entry) => entry?.id === attachId); } catch {}
    const sessionId = matches.length === 1 ? matches[0].sessionId : undefined;
    if (typeof sessionId === 'string' && UUID.test(sessionId) && sessionId.startsWith(attachId)) {
      return { state: 'submitted', sessionId, attachId };
    }
    return { state: 'uncertain', expectedSessionId, attachId,
      reason: 'Claude Code started a session under its own ID, and its agents listing did not identify it.' };
  }
  if (result.status === 1 && !attachId && /^Workspace not trusted\./.test(stderr)) {
    return blocked('Claude Code has not been granted workspace trust in the selected profile.');
  }
  return { state: 'uncertain', expectedSessionId, reason: 'Claude Code did not confirm dispatch to the expected session.' };
}

async function wait(job) {
  let current = status(job);
  while (current.state === 'waiting' && Date.now() < job.due) {
    await setTimeout(Math.min(1000, Math.max(1, job.due - Date.now())));
    current = status(job);
  }
  if (current.state !== 'waiting' && current.state !== 'missed') return current;
  let claim;
  try {
    claim = openSync(join(job.dir, claimFile), 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') return status(job);
    throw error;
  }
  const expectedSessionId = job.target.session || randomUUID();
  try {
    writeFileSync(claim, JSON.stringify({ expectedSessionId }));
    fsyncSync(claim);
  } finally {
    closeSync(claim);
  }
  const dir = openSync(job.dir, 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }

  let result;
  try {
    result = Date.now() - job.due >= WINDOW_MS ? { state: 'missed' } : dispatch(job, expectedSessionId);
  } catch {
    result = { state: 'uncertain', expectedSessionId, reason: 'Dispatch stopped without a final receipt.' };
  }
  const temporary = join(job.dir, 'result.tmp');
  writeFileSync(temporary, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
  renameSync(temporary, join(job.dir, resultFile));
  return status(job);
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'schedule' || (['wait', 'status'].includes(command) && args.length === 1)) {
    const job = readJob(realpathSync(command === 'schedule' ? createJob(args) : args[0]));
    if (command !== 'wait') console.log(JSON.stringify(status(job)));
    if (command !== 'status') {
      const result = await wait(job);
      console.log(JSON.stringify(result));
      process.exitCode = result.state === 'submitted' ? 0 : 1;
    }
  } else {
    throw new Error('Usage: schedule --at TIME --worktree DIR --profile DIR --prompt-file FILE --name NAME | wait JOB | status JOB');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
