// Guarded edits to GitHub issue, PR and discussion bodies and comments.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSettings } from './settings.mjs';

const fail = (reason, detail = '') => ({ ok: false, reason, detail });

/** One pass over a body: { lines, fenced, unclosed, headings, offset }, so heading and marker lookups agree on what is inside a fence. */
// CommonMark fences: 0-3 spaces then three or more backticks or tildes, a backtick opener's info
// string holding no backtick. Only the same character, at least as long and alone on its line
// closes it, so a shorter or foreign fence inside stays content and an unclosed one runs to the end.
// An ATX heading may be indented 0-3 spaces; four or more make it an indented code block, not a heading.
function scan(body) {
  const lines = body.split('\n');
  const fenced = [];
  const found = [];
  let open = null;
  lines.forEach((line, index) => {
    const [, run, rest] = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/) ?? [];
    const was = open;
    if (run && !open && (run[0] === '~' || !rest.includes('`'))) open = run;
    else if (run && open && run[0] === open[0] && run.length >= open.length && !rest.trim()) open = null;
    fenced.push(Boolean(was || open));
    const match = !open && line.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (match) found.push({ depth: match[1].length, text: match[2], line: index });
  });
  const offset = (line) => lines.slice(0, line).reduce((sum, text) => sum + text.length + 1, 0);
  return { lines, fenced, unclosed: Boolean(open), headings: found, offset };
}

/** ATX headings outside code fences: { depth, text, line }. */
export const headings = (body) => scan(body).headings;

/** The body without its fenced lines, so prose and field lookups never read an example; an unclosed fence hides the rest. */
export const unfenced = (body = '') => { const doc = scan(body); return doc.lines.filter((line, index) => !doc.fenced[index]).join('\n'); };

const AUTO_BEGIN = '<!-- AUTO:BEGIN -->';

/** Byte range of the named section (heading line excluded), or a stop reason when it is not exactly one or the body is unsafe to edit. */
export function sectionRange(body, title) {
  const doc = scan(body);
  // An unclosed fence swallows every heading and marker after its opener, so no range in this body can be trusted.
  if (doc.unclosed) return { ok: false, reason: 'unclosed-fence' };
  const hits = doc.headings.filter((h) => h.depth >= 2 && h.depth <= 3 && h.text.trim() === title);
  if (hits.length !== 1) return { ok: false, reason: hits.length ? 'section-duplicate' : 'section-missing' };
  const [hit] = hits;
  const nextHeading = doc.headings.find((h) => h.line > hit.line && h.depth <= hit.depth);
  // Only the real AUTO region ends the section; a marker inside an example is owner content and stays whole.
  const autoLine = doc.lines.findIndex((line, index) => index > hit.line && !doc.fenced[index] && line.trim() === AUTO_BEGIN);
  const endLine = Math.min(nextHeading?.line ?? doc.lines.length, autoLine === -1 ? doc.lines.length : autoLine);
  return { ok: true, start: doc.offset(hit.line + 1), end: Math.min(doc.offset(endLine), body.length) };
}

/**
 * Apply edits to a body. Each edit is one of:
 *   { section, find, replace }  exact-once replacement inside the section (whole body without section)
 *   { section, content, was }   replace the section's content, only while it still equals `was` (the text it was drafted from)
 *   { create: { heading, content } }  new section before the first AUTO region, or at the end
 * `{{now}}` in new text becomes the write-time stamp.
 */
export function applyEdits(body, edits, now) {
  let text = body;
  for (const edit of edits) {
    const fill = (value) => String(value).replaceAll('{{now}}', now);
    if (edit.create) {
      const title = edit.create.heading.replace(/^#+\s*/, '');
      const doc = scan(text);
      if (doc.unclosed) return fail('unclosed-fence', title);
      if (doc.headings.some((h) => h.text.trim() === title)) return fail('section-exists', title);
      const block = `${edit.create.heading}\n\n${fill(edit.create.content).replace(/\n*$/, '\n')}`;
      // The new section goes before the real AUTO region; a marker inside an example is not one, so it is appended after it.
      const marker = doc.lines.findIndex((line, index) => !doc.fenced[index] && line.trim() === AUTO_BEGIN);
      const at = marker <= 0 ? marker : doc.offset(marker) - 1;
      let next;
      if (at === 0) next = `${block}\n${text}`;
      else next = at === -1 ? `${text.replace(/\n*$/, '')}\n\n${block}` : `${text.slice(0, at).replace(/\n*$/, '')}\n\n${block}\n${text.slice(at)}`;
      // A heading that landed inside a fence, or twice, is not a section: stop before writing.
      if (scan(next).headings.filter((h) => h.text.trim() === title).length !== 1) return fail('create-unverified', title);
      text = next;
      continue;
    }
    const range = edit.section ? sectionRange(text, edit.section) : { ok: true, start: 0, end: text.length };
    if (!range.ok) return fail(range.reason, edit.section);
    const part = text.slice(range.start, range.end);
    let replaced;
    // A whole-section replacement would drop anything added since its draft, so a changed section stops for redrafting.
    if (edit.content !== undefined && (edit.was === undefined || part.trim() !== String(edit.was).trim())) return fail(edit.was === undefined ? 'base-missing' : 'section-changed', edit.section);
    if (edit.content !== undefined) replaced = `\n${fill(edit.content).replace(/^\n*/, '').replace(/\n*$/, '\n')}\n`;
    else {
      const count = part.split(edit.find).length - 1;
      if (count !== 1) return fail(count ? 'anchor-duplicate' : 'anchor-missing', edit.find.slice(0, 80));
      replaced = part.replace(edit.find, () => fill(edit.replace));
    }
    const next = text.slice(0, range.start) + replaced + text.slice(range.end);
    if (next.slice(0, range.start) !== text.slice(0, range.start) || next.slice(range.start + replaced.length) !== text.slice(range.end)) return fail('outside-bytes-changed');
    text = next;
  }
  return { ok: true, body: text };
}

// GitHub and `gh --jq` may add or drop one trailing newline; nothing else counts as equal.
const sameBody = (a, b) => a === b || a === `${b}\n` || `${a}\n` === b;

/**
 * AC-9: read, plan, re-read for freshness, write, read back. The freshness read and the write are
 * sequential by construction. `gh.get()` returns { body, updated_at }; `gh.patch(body)` writes.
 */
export function runGuardedEdit({ edits, gh, now = () => new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC', retries = 2, dryRun = false }) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const first = gh.get();
    const planned = applyEdits(first.body ?? '', edits, now());
    if (!planned.ok) return planned;
    if (planned.body === first.body) return { ok: true, status: 'unchanged', attempts: attempt + 1 };
    if (dryRun) return { ok: true, status: 'planned', attempts: attempt + 1, body: planned.body, before: first.body };
    const fresh = gh.get();
    if (fresh.updated_at !== first.updated_at || fresh.body !== first.body) continue;
    gh.patch(planned.body);
    const back = gh.get();
    if (!sameBody(back.body ?? '', planned.body)) return fail('readback-mismatch');
    return { ok: true, status: 'written', attempts: attempt + 1, body: planned.body };
  }
  return fail('drift', `the target kept changing across ${retries + 1} attempts`);
}

const ghRun = (args) => {
  const result = spawnSync('gh', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`gh ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
};

// Keep the JSON private for the lifetime of the synchronous gh call.
function runWithInput(run, args, payload) {
  const dir = mkdtempSync(join(tmpdir(), 'gitmunk-edit-body-'));
  const file = join(dir, 'input.json');
  try {
    writeFileSync(file, JSON.stringify(payload));
    return run([...args, '--input', file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function ghRunner(path, run) {
  return {
    get: () => { const data = JSON.parse(run(['api', path])); return { body: data.body ?? '', updated_at: data.updated_at }; },
    patch: (body) => runWithInput(run, ['api', '-X', 'PATCH', path], { body }),
  };
}

/** The same get/patch pair for a discussion body (`discussion: N`) or comment (`discussionComment: node id`), through GraphQL. */
export function discussionRunner({ repo, discussion, discussionComment }, run = ghRun) {
  const graphql = (query, variables) => {
    const reply = JSON.parse(runWithInput(run, ['api', 'graphql'], { query, variables }));
    if (reply.errors?.length || !reply.data) throw new Error(`GraphQL failed: ${JSON.stringify(reply.errors ?? reply)}`);
    return reply.data;
  };
  const [owner, name] = repo.split('/');
  let id = discussionComment;
  return {
    get: () => {
      const node = discussionComment
        ? graphql('query($id: ID!) { node(id: $id) { ... on DiscussionComment { body updatedAt } } }', { id }).node
        : graphql('query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { discussion(number: $n) { id body updatedAt } } }',
          { owner, name, n: discussion }).repository?.discussion;
      if (typeof node?.body !== 'string') throw new Error(`no discussion ${discussionComment ? `comment ${discussionComment}` : `#${discussion}`}`);
      if (!discussionComment) id = node.id;
      return { body: node.body, updated_at: node.updatedAt };
    },
    patch: (body) => graphql(discussionComment
      ? 'mutation($id: ID!, $body: String!) { updateDiscussionComment(input: {commentId: $id, body: $body}) { comment { id } } }'
      : 'mutation($id: ID!, $body: String!) { updateDiscussion(input: {discussionId: $id, body: $body}) { discussion { id } } }', { id, body }),
  };
}

export function editBody(input, run = ghRun) {
  const { repo, issue, comment, discussion, discussionComment } = input;
  const gh = discussion || discussionComment
    ? discussionRunner(input, run)
    : ghRunner(comment ? `repos/${repo}/issues/comments/${comment}` : `repos/${repo}/issues/${issue}`, run);
  return runGuardedEdit({ edits: input.edits, gh, dryRun: Boolean(input.dryRun) });
}

export function editCli(args, command = 'edit-body.mjs', usage = command) {
  const [flag, file, outFlag, out] = args;
  if (flag !== '--input' || !file || (outFlag && outFlag !== '--out')) {
    console.error(`Usage: node ${usage} --input FILE.json [--out FILE]`);
    return 2;
  }
  try {
    readSettings();
    const result = editBody(JSON.parse(readFileSync(file, 'utf8')));
    if (out) {
      writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
      console.log(JSON.stringify({ ok: result.ok, out, status: result.status, reason: result.reason }));
    } else {
      console.log(JSON.stringify(result));
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`${command}: ${error.message}`);
    return 2;
  }
}

const invoked = () => {
  try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
};
if (invoked()) process.exitCode = editCli(process.argv.slice(2));
