// Decision helpers for /dev-merge. Exit 0 proceeds, 1 stops, 2 means the check did not run.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { editCli, headings, sectionRange, unfenced } from '../../../scripts/edit-body.mjs';
import { reviewItems } from '../../../scripts/review-items.mjs';
import { prWorktreeRoot, underPrDirectory } from '../../../scripts/worktree-layout.mjs';
import { readSettings } from '../../../scripts/settings.mjs';
import { parse, positiveNumber } from '../../../scripts/target.mjs';

// Keep the original module exports during the edit command's transition release.
export { applyEdits, discussionRunner, headings, runGuardedEdit, sectionRange } from '../../../scripts/edit-body.mjs';

const fail = (reason, detail = '') => ({ ok: false, reason, detail });

// Human-facing text lives in ../locales.json so this file stays English; codes stay English everywhere.
const LOCALES = JSON.parse(readFileSync(new URL('../locales.json', import.meta.url), 'utf8'));

/** Localized text for key with {name} placeholders filled; English, then the key itself, when it is missing. */
export function t(lang, key, vars = {}) {
  // An unknown key must never abort a closeout, so the key stands in for the missing text.
  const text = LOCALES[lang]?.[key] ?? LOCALES.en[key] ?? key;
  return String(text).replace(/\{(\w+)\}/g, (match, name) => String(vars[name] ?? match));
}

/** 'zh' when CJK characters carry the prose (code, markers and links removed), otherwise 'en'; `none` when there is no prose. */
export function detectLang(text = '', none = 'en') {
  // Sample data inside a fence is not prose, whatever fence it uses, so the shared scanner drops those lines first.
  const prose = unfenced(text).replace(/`[^`\n]*`|<!--[\s\S]*?-->|\]\([^)]*\)|https?:\/\/\S+/g, '');
  // Every Han block a body could carry, as in the English-only validator: extension A, the basic range,
  // the compatibility ideographs and all of planes 2-3, so later extensions need no edit here.
  const cjk = (prose.match(/[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{3ffff}]/gu) ?? []).length;
  const latin = (prose.match(/[A-Za-z]/g) ?? []).length;
  if (cjk === 0 && latin === 0) return none;
  // One CJK character reads as roughly one word; an English word averages about five letters.
  return cjk > 0 && cjk * 5 >= latin ? 'zh' : 'en';
}

// ---------- AC-2: arguments ----------

const KEYS = ['mode', 'cleanup', 'issues', 'tracker', 'next'];
const CHOICES = { mode: ['closeout', 'handover'], cleanup: ['stale', 'own', 'none'] };

// Merge has historically accepted decimal identifiers beyond the safe-integer range.
const mergeNumbers = { safeNumbers: false };

function issueList(value) {
  const items = value.split(',').map((item) => positiveNumber(item.trim().replace(/^#/, ''), mergeNumbers));
  return items.includes(null) ? null : [...new Set(items)];
}

function nextTarget(value, repo) {
  const target = parse(value, repo, mergeNumbers);
  if (target.kind === null) return { issue: target.number };
  if (target.repo === repo && target.kind === 'issue' && target.comment?.kind === 'issue-comment') {
    return { issue: target.number, comment: target.comment.id };
  }
  return null;
}

/** Parse `/dev-merge` arguments. Text after a standalone `--` is kept verbatim as owner notes. */
export function parseArgs(text = '', repo = '') {
  const cut = text.match(/(^|\s)--(\s|$)/);
  const head = cut ? text.slice(0, cut.index) : text;
  const notes = cut ? text.slice(cut.index + cut[0].length).trim() : '';
  const tokens = head.trim().split(/\s+/).filter(Boolean);
  const args = { pr: null, mode: 'closeout', cleanup: 'stale', issues: null, tracker: null, next: null, dryRun: false, notes };
  const seen = new Set();
  for (const [index, token] of tokens.entries()) {
    if (token.startsWith('pr=')) {
      if (index !== 0) return fail('usage', 'pr=<n> is accepted only as the first token, once');
      args.pr = positiveNumber(token.slice(3), mergeNumbers);
      if (args.pr === null) return fail('usage', `pr= takes a bare positive number such as pr=<n>, not ${token.slice(3) || 'an empty value'}`);
      continue;
    }
    if (token === 'dry-run') {
      if (args.dryRun) return fail('usage', 'dry-run is repeated');
      args.dryRun = true;
      continue;
    }
    const match = token.match(/^([a-z]+)=(.+)$/);
    if (!match || !KEYS.includes(match[1])) return fail('usage', `unknown argument ${token}; put free text after --`);
    const [, key, value] = match;
    if (seen.has(key)) return fail('usage', `${key}= is repeated`);
    seen.add(key);
    if (CHOICES[key]) {
      if (!CHOICES[key].includes(value)) return fail('usage', `${key}= takes ${CHOICES[key].join(' or ')}, not ${value}`);
      args[key] = value;
    } else if (key === 'next') {
      args.next = nextTarget(value, repo);
      if (!args.next) return fail('usage', `next= takes an issue number or an issue comment link in ${repo}`);
    } else {
      args[key] = issueList(value);
      if (!args[key]) return fail('usage', `${key}= takes issue numbers such as ${key}=<n>,<n>`);
    }
  }
  return { ok: true, args };
}

/** AC-2b: with no pr=, the current branch must have exactly one open PR. */
export function resolvePr(args, branchPrs = []) {
  if (args.pr) return { ok: true, pr: args.pr };
  if (branchPrs.length === 1) return { ok: true, pr: branchPrs[0].number };
  return fail(branchPrs.length ? 'ambiguous-pr' : 'no-pr', `open PRs for this branch: ${branchPrs.map((p) => p.number).join(', ') || 'none'}`);
}

// ---------- AC-3: merge gate ----------

// A review-loop skill (`review-pr` or `<prefix>-review-pr`) marks each full, closing or final review with this first line, and the body
// carries `Reviewed head: [..](…/commit/<sha>)`, `Base: [..](…/commit/<sha>)` and `Verdict: <state>`.
const REVIEW = /^<!-- (?:[a-z0-9]+-)*review-pr: \S+ round=\d+ phase=(?:review|closing-review|final-review) -->$/;
const sha = (text, label) => text.match(new RegExp(`${label}[^\\n]*?/commit/([0-9a-f]{40})`))?.[1] ?? null;
// Anyone may comment on a PR, so evidence counts only from an author the repository itself trusts.
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const trusted = (item) => TRUSTED.has(item?.authorAssociation);
const when = (item) => String(item?.createdAt ?? item?.submittedAt ?? '');
// GitHub keeps one decisive state per reviewer; a COMMENTED review leaves the previous one in place.
const DECISIVE = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
// A position in the array is not a time: both a reviewer's own latest state and the latest approval of all go by submittedAt.
const byTime = (a, b) => (when(a) < when(b) ? -1 : when(a) > when(b) ? 1 : 0);
/** The latest decisive formal review of each reviewer, oldest submission first. */
const currentReviews = (reviews = []) =>
  [...reviews.filter((r) => DECISIVE.has(r.state)).sort(byTime).reduce((map, r) => map.set(r.author?.login ?? '', r), new Map()).values()].sort(byTime);

/**
 * The fields of a marked report, read only outside code fences, or null when the report is ambiguous.
 * A fenced example must never decide the gate, so no verdict line, two of them, or an unclosed fence
 * hiding one all count as no evidence.
 */
function markedFields(body = '') {
  const text = unfenced(body);
  const verdicts = text.split('\n').filter((line) => /^Verdict:/.test(line));
  if (verdicts.length !== 1) return null;
  return { eligible: /^Verdict:\s*approval-eligible\b/.test(verdicts[0]), head: sha(text, 'Reviewed head:'), base: sha(text, 'Base:') };
}

function acceptedEvidence(kind, publication, base) {
  const items = reviewItems([publication]);
  return { ok: true, kind, url: publication.url ?? null, base, ...(items.length && { items }) };
}

/** AC-3d: the latest trusted marked review when it is approval-eligible at the head, or a trusted APPROVED review of the head that is newer than it. */
export function reviewEvidence(pr) {
  const head = pr.headRefOid;
  const marked = (c) => REVIEW.test((c.body ?? '').split('\n')[0]);
  const approves = (r) => r.state === 'APPROVED' && r.commit?.oid === head;
  // A withdrawn approval is no longer evidence: a reviewer's standing CHANGES_REQUESTED blocks until that same
  // reviewer approves again or it is dismissed, and another reviewer's approval does not clear it.
  const current = currentReviews(pr.reviews);
  if (current.some((r) => r.state === 'CHANGES_REQUESTED' && trusted(r))) {
    return fail('review-changes-requested', 'a trusted reviewer requested changes; it takes a new approval from them, or a dismissal, to clear it');
  }
  const terminal = (pr.comments ?? []).filter((c) => marked(c) && trusted(c)).at(-1);
  const report = terminal ? markedFields(terminal.body ?? '') : null;
  if (report?.eligible && report.head === head) {
    return acceptedEvidence('terminal-comment', terminal, report.base);
  }
  const approval = current.filter((r) => approves(r) && trusted(r)).at(-1);
  // A marked review that is not approval-eligible at this head withdraws eligibility; only a later approval overrides it.
  if (approval && (!terminal || when(approval) > when(terminal))) return acceptedEvidence('approved-review', approval, null);
  const untrusted = (pr.comments ?? []).some((c) => marked(c) && !trusted(c)) || current.some((r) => approves(r) && !trusted(r));
  return fail(terminal ? 'review-evidence-stale' : untrusted ? 'review-evidence-untrusted' : 'no-review-evidence',
    'needs a marked review with Verdict: approval-eligible, or an APPROVED review on the current head, from an owner, member or collaborator');
}

const docsOnly = (paths) => paths.every((path) => path.startsWith('docs/') || path.endsWith('.md'));
// A tree the merge can be verified against is a full hex object id, sha-1 or sha-256.
const objectId = (value) => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

// Workflows may be path-filtered, so no single check is required; every check that ran must be green or skipped.
const GREEN = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);

// ---------- #200: plugin versions ----------

const MARKETPLACE = '.claude-plugin/marketplace.json';
const manifestPath = (dir) => (dir ? `${dir}/.claude-plugin/plugin.json` : '.claude-plugin/plugin.json');
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** The marketplace entries whose source is a relative local path, as {name, dir}, or what is wrong with the file. */
function localPlugins(text) {
  if (typeof text !== 'string') return 'is not a regular file';
  let data;
  try { data = JSON.parse(text); } catch { return 'is not valid JSON'; }
  if (!Array.isArray(data?.plugins)) return 'has no plugins list';
  return data.plugins.flatMap((entry) => {
    // Claude Code writes a local source as ./<path>; an object or URL source ships from somewhere else.
    if (typeof entry?.source !== 'string' || !entry.source.startsWith('./')) return [];
    const dir = posix.normalize(entry.source).replace(/\/+$/, '').replace(/^\.$/, '');
    return dir === '..' || dir.startsWith('../') ? [] : [{ name: String(entry.name ?? entry.source), dir }];
  });
}
const touches = (changed, dir) => changed.some((path) => !dir || path.startsWith(`${dir}/`));

/** One git read for the plugin facts: literal pathspecs, objects and parents as stored, raw bytes as strict UTF-8, and any failure throws (CLI exit 2). */
function readGit(spawn, cwd, args) {
  // Replacement refs, grafts, a shallow boundary and a commit-graph could each swap objects or parents under the same IDs. With all four off (-c outlasts inherited config), history Git cannot resolve fails the read.
  const result = spawn('git', ['-c', 'core.commitGraph=false', '--literal-pathspecs', ...args], { cwd, maxBuffer: 1 << 28, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '', GIT_SHALLOW_FILE: '', GIT_TEST_COMMIT_GRAPH: '0' } });
  // A runner can report an I/O error beside status 0, and a signal leaves status null.
  if (result.error || result.status !== 0) throw new Error(`git ${args.join(' ')}: ${String(result.stderr ?? '').trim() || result.error?.message || result.signal || `exit ${result.status}`}`);
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.stdout); } catch { throw new Error(`git ${args.join(' ')}: output is not UTF-8`); }
}

/**
 * The plugin version facts of one snapshot, read from the local repository: the head's marketplace text, the paths changed since
 * the pair's merge base, and each changed local plugin's manifest text at head and at main (each text null when absent, false when not a regular file).
 */
export function collectPlugins({ head, main }, cwd = process.cwd(), spawn = spawnSync) {
  const git = (...args) => readGit(spawn, cwd, args);
  // An ID of another object format would resolve as a ref or an abbreviation, not as the snapshot's commit.
  const size = { sha1: 40, sha256: 64 }[git('rev-parse', '--show-object-format').trim()];
  if (!objectId(head) || !objectId(main) || head.length !== size || main.length !== size) throw new Error('head and main must each be a full commit SHA in the repository\'s object format');
  // Every read names paths from the root (ls-tree --full-tree, diff --no-relative), so no directory or work tree Git resolves adds a prefix.
  // ls-tree tells an absent path from a failed read, so a git failure never passes as a new plugin; only a regular file is read, as its raw blob, so neither a link's target nor Git's rendering of another object passes as a manifest.
  const show = (sha, path) => { const mode = git('ls-tree', '--full-tree', sha, '--', path).split(' ')[0]; return mode ? /^100(644|755)$/.test(mode) && git('cat-file', 'blob', `${sha}:${path}`) : null; };
  const marketplace = show(head, MARKETPLACE);
  // One merge base: several fail the read instead of letting local state pick one. Renames would hide a file moved out of a plugin, and a local submodule-ignore setting a changed gitlink.
  const changed = git('diff', '--no-renames', '--no-relative', '--ignore-submodules=none', '--name-only', '-z', '--merge-base', main, head, '--').split('\0').filter(Boolean);
  // A null prototype keeps a plugin directory named __proto__ as an entry.
  const manifests = Object.create(null);
  const plugins = marketplace === null ? [] : localPlugins(marketplace);
  for (const { dir } of Array.isArray(plugins) ? plugins : []) {
    if (touches(changed, dir)) manifests[dir] = { head: show(head, manifestPath(dir)), base: show(main, manifestPath(dir)) };
  }
  return { head, main, marketplace, changed, manifests };
}

/** #200: a stop when a changed local plugin's head version is not above the base's, or cannot be read; null otherwise. */
function pluginVersionStop({ marketplace, changed, manifests = {} }) {
  if (marketplace === null) return null;
  const plugins = localPlugins(marketplace);
  if (!Array.isArray(plugins)) return { reason: 'plugin-version-unreadable', detail: `${MARKETPLACE} ${plugins}` };
  const unreadable = [];
  const stale = [];
  for (const { name, dir } of plugins) {
    if (!touches(changed, dir)) continue;
    const file = manifestPath(dir);
    const version = (side) => {
      const text = manifests[dir]?.[side];
      if (text === undefined) return { problem: 'was not collected' };
      if (text === null) return side === 'head' ? { problem: 'is missing at head' } : { parts: null };
      if (typeof text !== 'string') return { problem: `is not a regular file at ${side}` };
      let value;
      try { value = JSON.parse(text)?.version; } catch { return { problem: `is not valid JSON at ${side}` }; }
      const parts = typeof value === 'string' && value.match(VERSION)?.slice(1).map(BigInt);
      return parts ? { value, parts } : { problem: `has version ${JSON.stringify(value)} at ${side}, not X.Y.Z` };
    };
    const head = version('head');
    const base = version('base');
    const problem = head.problem ?? base.problem;
    if (problem) { unreadable.push(`${name}: ${file} ${problem}`); continue; }
    // A plugin new at the head has no base version to stay above.
    if (!base.parts) continue;
    // BigInt keeps fields above Number.MAX_SAFE_INTEGER exact.
    const order = head.parts.map((n, i) => n - base.parts[i]).find((d) => d !== 0n) ?? 0n;
    if (order <= 0n) stale.push(`${name}: head ${head.value}, base ${base.value}, next free ${base.parts[0]}.${base.parts[1]}.${base.parts[2] + 1n}`);
  }
  if (unreadable.length) return { reason: 'plugin-version-unreadable', detail: unreadable.join('; ') };
  return stale.length ? { reason: 'plugin-version-not-bumped', detail: stale.join('; ') } : null;
}

/**
 * Decide whether the PR may be merged now. Verdicts: pass (merge), collect (supply mergeTree and
 * mainChanges), verify (run the repository's `AGENTS.md` checks and the matching CI test commands on the merge tree and supply verifyExit), stop.
 */
export function gate(input) {
  const { pr, main } = input;
  // Every comment the skill writes for this PR follows the language of the PR body.
  const lang = detectLang(pr.body ?? '');
  const stop = (reason, detail = '') => ({ verdict: 'stop', reason, detail, head: pr.headRefOid, main, lang });
  // The pre-merge recheck reuses merge-tree facts only for the head and main they were collected on.
  if (input.expected && (input.expected.head !== pr.headRefOid || input.expected.main !== main)) return stop('moved-since-gate');
  if (pr.state !== 'OPEN') return stop('pr-not-open', pr.state);
  if (pr.isDraft) return stop('draft');
  if ((pr.labels ?? []).some((label) => label.name === 'hold')) return stop('hold-label');
  const red = (pr.statusCheckRollup ?? []).filter((check) => !GREEN.has(check.conclusion ?? check.state));
  if (red.length) return stop('checks-not-success', red.map((c) => `${c.name ?? c.context}:${c.conclusion || c.status || c.state}`).join(','));
  const evidence = reviewEvidence(pr);
  if (!evidence.ok) return stop(evidence.reason, evidence.detail);
  if (pr.mergeStateStatus !== 'CLEAN' && pr.mergeStateStatus !== 'BEHIND') return stop(`merge-state-${pr.mergeStateStatus}`);
  // git merge-base --is-ancestor exits 0 for containment, 1 for divergence or a head behind main.
  const { ancestryExit } = input;
  if (ancestryExit !== undefined && ancestryExit !== 0 && ancestryExit !== 1) return stop('ancestry-check-failed', String(ancestryExit));
  // Plugin versions compare against this snapshot's main, so facts from another head or main never count.
  const { plugins } = input;
  if (plugins?.head !== pr.headRefOid || plugins?.main !== main || plugins.marketplace === undefined || !Array.isArray(plugins.changed)) {
    return stop('plugin-versions-missing', 'collect them with `check-merge.mjs plugins` for this head and main');
  }
  const versions = pluginVersionStop(plugins);
  if (versions) return stop(versions.reason, versions.detail);
  const moved = pr.mergeStateStatus === 'BEHIND' || evidence.base !== main || ancestryExit !== 0;
  const { kind, url, items } = evidence;
  const result = { head: pr.headRefOid, main, base: evidence.base, moved, evidence: { kind, url, ...(items && { items }) }, lang };
  // Without the head tree the merge could not be verified afterwards, so the gate stops instead of passing.
  if (!moved) return objectId(input.headTree) ? { verdict: 'pass', reason: 'base-unchanged', expectedTree: input.headTree, ...result } : stop('head-tree-missing');
  if (input.mergeTree?.conflict) return stop('merge-conflict');
  if (!input.mergeTree || !Array.isArray(input.mainChanges)) {
    // Comparing main to itself would hide every base-side change since the branches diverged.
    const mainDiffArgs = evidence.base && evidence.base !== main ? [evidence.base, main] : ['--merge-base', pr.headRefOid, main];
    return { verdict: 'collect', reason: 'main-moved', need: ['mergeTree', 'mainChanges'], mainDiffArgs, ...result };
  }
  const expectedTree = input.mergeTree.tree;
  // The merge tree is what verify-merge checks the squash against, so no path passes or verifies without it.
  if (!objectId(expectedTree)) return stop('merge-tree-missing');
  if (docsOnly(input.mainChanges)) return { verdict: 'pass', reason: 'main-moved-docs-only', expectedTree, ...result };
  if (input.verifyExit === 0) return { verdict: 'pass', reason: 'merge-tree-verified', expectedTree, ...result };
  // A dry-run never creates or removes the verification worktree, so it stops here instead.
  if (input.verifyExit === undefined || input.verifyExit === null) return input.dryRun ? stop('dry-run-no-verify') : { verdict: 'verify', reason: 'main-moved-code', expectedTree, ...result };
  return stop('merge-tree-verify-failed', String(input.verifyExit));
}

// ---------- AC-4: squash body and merged commit ----------

const CLOSING = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+([\w.-]+\/[\w.-]+)?#(\d+)/gi;
// A reference may name another repository, whose numbers say nothing about this one's issues. An
// unqualified reference is always local, and GitHub compares repository names case-insensitively. A full issue
// URL counts as its <owner>/<repo>#<n> form, as GitHub reads it after a closing keyword too.
const shortRefs = (text) => text.replace(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b/gi, '$1#$2');
const repoRefs = (text = '', repo = '', re = CLOSING) =>
  [...shortRefs(text).matchAll(re)].filter((m) => !m[2] || m[2].toLowerCase() === String(repo).toLowerCase());

/** AC-4b: a closing keyword may name only an issue whose acceptance criteria are all delivered. */
export function lintSquashBody(body, issues = [], prBody = '', closingIssues = [], repo = '') {
  const partial = new Set(issues.filter((issue) => !issue.complete).map((issue) => issue.number));
  const findings = repoRefs(body, repo).filter((m) => partial.has(Number(m[3])))
    .map((m) => `#${m[3]} is not complete: write Ref #${m[3]} instead of ${m[1]}`);
  // GitHub also closes what the PR body or a manual link closes, whatever the squash body says.
  const prCloses = new Set([...repoRefs(prBody, repo).map((m) => Number(m[3])), ...closingIssues]);
  for (const n of partial) if (prCloses.has(n)) findings.push(`#${n} is not complete but the PR closes it: change the PR body to Ref #${n} or unlink it`);
  // An issue nobody judged would be closed without its acceptance criteria ever being checked.
  const judged = new Set(issues.map((issue) => issue.number));
  const closes = new Set([...prCloses, ...repoRefs(body, repo).map((m) => Number(m[3]))]);
  for (const n of closes) if (!judged.has(n)) findings.push(`#${n} would be closed but was not judged: add it to issues or unlink it`);
  return findings.length ? { ok: false, reason: 'closing-keyword', findings } : { ok: true };
}

/** AC-4b: GitHub reads closing keywords in the squash subject as well as its body, so both are linted together. */
export function lintSquashMessage({ subject, body = '', issues, prBody, closingIssues, repo }) {
  if (typeof subject !== 'string' || !subject.trim()) return fail('subject-missing', 'lint the squash subject with its body');
  return lintSquashBody(`${subject}\n\n${body}`, issues, prBody, closingIssues, repo);
}

/** AC-4c: the squash commit sits on the pre-merge main and carries the verified tree. */
export function verifyMerge({ parents = [], tree, expectedParent, expectedTree }) {
  if (parents.length !== 1 || parents[0] !== expectedParent) return fail('parent-mismatch', `${parents.join(',')} != ${expectedParent}`);
  if (!expectedTree || tree !== expectedTree) return fail('tree-mismatch', `${tree} != ${expectedTree}`);
  return { ok: true };
}

// ---------- AC-5: cleanup plan ----------

export const inside = (path, root) => path === root || path.startsWith(`${root.replace(/\/$/, '')}/`);
const finished = (state) => state === 'MERGED' || state === 'CLOSED';

/**
 * AC-5: turn a collected inventory into removals and skips. Removal kinds run in this order:
 * move (scratch out of a worktree that goes), worktree, local-branch, remote-branch, scratch, run-dir. The session worktree is reported as
 * exit-worktree for the agent's ExitWorktree call, never run by a script.
 */
export function planCleanup(inv) {
  const n = inv.pr.number;
  const remove = [];
  const skip = [];
  // apply refuses a saved plan whose repository or Git storage differs from the checkout it runs in.
  const bound = { repo: inv.repo, commonDir: inv.commonDir };
  if (inv.mode === 'none') return { ...bound, remove, skip: [{ kind: 'all', target: 'cleanup=none', reason: 'cleanup-not-requested' }] };
  // Without main's commit every ancestry answer is "no", which would misreport merged heads as unmerged.
  if (inv.mainMissing) throw new Error(`main commit ${inv.main} is not in the local repository; fetch main, then plan again`);
  const ownBranch = (name) => name === inv.pr.headRefName || new RegExp(`^pr${n}-w\\d+$`).test(name);
  const prState = (item) => inv.prsByName?.[item.branch ?? item.name]?.state ?? inv.prsByHead?.[item.head]?.state ?? null;
  // A same-named merged PR is not enough: the head itself must be in main, in this PR, or a finished PR's head,
  // otherwise the branch may carry commits that exist nowhere else.
  const safeHead = (item) => Boolean(item.ancestorOfMain || item.containedInPr || item.head === inv.pr.headRefOid ||
    finished(inv.prsByHead?.[item.head]?.state));
  // The worktree this run was launched from is own only when it matches this PR too: an explicit pr=<n>
  // may target another PR, and `own` must never discard an unrelated session checkout.
  const isOwnWorktree = (wt) => underPrDirectory(wt.path, inv.scratchRoot, n) ||
    underPrDirectory(wt.path, prWorktreeRoot(inv.mainCheckout), n) || (wt.branch && ownBranch(wt.branch));
  const kept = new Set();
  for (const wt of inv.worktrees) {
    const own = isOwnWorktree(wt);
    kept.add(wt.branch);
    if (!own && inv.mode === 'own') continue;
    const why = wt.path === inv.mainCheckout ? 'main-checkout'
      : wt.dirty === null || wt.dirty === undefined || wt.hasIgnored === null ? 'state-unknown'
      : wt.dirty ? 'uncommitted-changes'
      : wt.locked ? 'locked'
      // `git worktree remove` and ExitWorktree delete ignored files too (drafts, .env …); keep them for the owner. Scratch
      // is moved first, which needs the plan directory.
      : wt.hasIgnored || (wt.scratchEntries?.length && !inv.moveRoot) ? 'ignored-files'
      : !own && !(finished(prState(wt)) || wt.ancestorOfMain) ? (prState(wt) === 'OPEN' ? 'pr-open' : 'state-unknown')
      : !safeHead(wt) ? 'unmerged-commits'
      // Only the session worktree is known to be idle: this run is the process whose cwd is inside it, so neither
      // a hidden process list nor its own cwd decides anything there. A pr<n> name proves nothing about the others.
      : wt.path === inv.sessionWorktree ? ''
      : inv.processCheck !== 'ok' ? 'process-check-unavailable'
      : wt.busy ? 'busy'
      : '';
    if (why) { skip.push({ kind: 'worktree', target: wt.path, reason: why }); continue; }
    for (const entry of wt.scratchEntries ?? []) {
      const path = entry.replace(/\/$/, '');
      remove.push({ kind: 'move', target: `${wt.path}/${path}`, destination: `${inv.moveRoot}/${wt.path.split('/').pop()}/${path}`, worktree: wt.path });
    }
    // The session worktree's branch stays until ExitWorktree frees it; a second plan run then removes it.
    if (wt.path === inv.sessionWorktree) { remove.push({ kind: 'exit-worktree', target: wt.path }); continue; }
    kept.delete(wt.branch);
    remove.push({ kind: 'worktree', target: wt.path });
  }
  for (const branch of inv.branches) {
    if (branch.name === inv.defaultBranch || kept.has(branch.name)) continue;
    const own = ownBranch(branch.name);
    if (!own && inv.mode === 'own') continue;
    if (!own && !(finished(prState(branch)) || branch.ancestorOfMain)) continue; // live or unknown branches are not stale
    if (!safeHead(branch)) { skip.push({ kind: 'local-branch', target: branch.name, reason: 'unmerged-commits' }); continue; }
    remove.push({ kind: 'local-branch', target: branch.name });
  }
  const remoteName = inv.pr.headRefName;
  if (!inv.remoteHead) skip.push({ kind: 'remote-branch', target: remoteName, reason: 'remote-missing' });
  else if (!inv.pr.sameRepo || remoteName === inv.defaultBranch || inv.pr.state !== 'MERGED') skip.push({ kind: 'remote-branch', target: remoteName, reason: 'not-merged-head' });
  else if (inv.remoteHead !== inv.pr.headRefOid) skip.push({ kind: 'remote-branch', target: remoteName, reason: 'remote-moved' });
  else remove.push({ kind: 'remote-branch', target: remoteName, head: inv.remoteHead });
  // A pr<n> name proves nothing about who created the directory, so a scratch entry goes only when it is a
  // directory holding nothing but worktrees this run removes. An owner's same-named files keep it.
  const goes = new Set(remove.filter((item) => item.kind === 'worktree' || item.kind === 'exit-worktree').map((item) => item.target));
  for (const dir of inv.scratch ?? []) {
    if (!underPrDirectory(dir.path, inv.scratchRoot, n)) continue;
    const why = inv.worktrees.some((wt) => inside(wt.path, dir.path) && skip.some((s) => s.target === wt.path)) ? 'holds-skipped-worktree'
      : dir.directory !== true ? 'not-a-directory'
      : !Array.isArray(dir.entries) ? 'state-unknown'
      : dir.entries.some((entry) => !goes.has(entry)) ? 'holds-other-files'
      : '';
    if (why) { skip.push({ kind: 'scratch', target: dir.path, reason: why }); continue; }
    remove.push({ kind: 'scratch', target: dir.path });
  }
  for (const dir of inv.runDirs ?? []) {
    // Even an unlisted worktree outside "own" or the session awaiting ExitWorktree keeps its directory.
    const keptInside = inv.worktrees.some((wt) => inside(wt.path, dir.path) && (!goes.has(wt.path) || wt.path === inv.sessionWorktree));
    const reason = dir.reason ?? (inv.processCheck !== 'ok' ? 'process-check-unavailable' : keptInside ? 'holds-kept-worktree' : null);
    const item = { kind: 'run-dir', target: dir.path };
    if (reason) skip.push({ ...item, reason });
    else remove.push(item);
  }
  const order = ['move', 'worktree', 'local-branch', 'remote-branch', 'scratch', 'run-dir', 'exit-worktree'];
  remove.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return { ...bound, remove, skip };
}

// ---------- AC-8: related issues, discussions, trackers, next ----------

// The group layout matches CLOSING, so both share the repository filter: 2 = repository, 3 = number.
const REF = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\b:?\s+([\w.-]+\/[\w.-]+)?#(\d+)/gi;
export const isFeatLabel = (name) => /^[^:\s]+:[^:\s]+$/.test(name);
// Next-steps headings of every locale, so a tracker written in any of them is recognized.
const NEXT = new Set(Object.values(LOCALES).flatMap((texts) => texts['next.headings'] ?? []));

// A repository name may hold dots and other metacharacters, which must match literally inside a link pattern.
const escapeRe = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function reviewSteps(gate, existing = '') {
  const steps = [];
  const listed = unfenced(existing);
  for (const { kind, id, url, description } of gate?.evidence?.items ?? []) {
    const link = `[${kind} ${id}](${url})`;
    if (!listed.includes(link)) steps.push(`${link} — ${description}`);
  }
  return steps;
}

export function discoverTargets(input) {
  const warnings = [];
  const body = input.prBody ?? '';
  const tracking = input.tracking ?? [];
  const trackingNumbers = new Set(tracking.map((t) => t.number));
  // Whatever the arguments or the tracking labels say, an issue this PR closes has to be judged.
  const closed = [...new Set([...repoRefs(body, input.repo).map((m) => Number(m[3])), ...(input.closingIssues ?? [])])];
  const referenced = [...new Set([...repoRefs(body, input.repo, REF).map((m) => Number(m[3])), ...closed])];
  const chosen = input.args?.issues ?? referenced.filter((n) => !trackingNumbers.has(n));
  const added = closed.filter((n) => !chosen.includes(n));
  const issues = [...chosen, ...added];
  if (added.length) warnings.push({ code: 'issues-closed-added', issues: added });
  if (!issues.length) warnings.push({ code: 'no-issue' });
  // GitHub reads a link case-insensitively, so a link that cases the host or the repository differently is still local.
  const discussions = [...new Set([...body.matchAll(new RegExp(`https://github\\.com/${escapeRe(input.repo)}/discussions/(\\d+)`, 'gi'))].map((m) => Number(m[1])))];
  if (!discussions.length) warnings.push({ code: 'no-discussion' });
  const prFeat = (input.prLabels ?? []).filter(isFeatLabel);
  const issueFeat = [...new Set(issues.flatMap((n) => (input.issueMeta?.[n]?.labels ?? []).filter(isFeatLabel)))];
  for (const label of issueFeat.filter((label) => !prFeat.includes(label))) warnings.push({ code: 'feat-label-missing', label });
  let trackers = input.args?.tracker;
  if (!trackers) {
    // A mention may name this repository, as a closing keyword may; the groups follow CLOSING (2 = repository, 3 = number), so repoRefs drops every other repository here too.
    const mention = new RegExp(`()(?:(?<![\\w/])([\\w.-]+/[\\w.-]+)?#|https://github\\.com/${escapeRe(input.repo)}/issues/)(\\d+)\\b`, 'gi');
    const mentioned = repoRefs(body, input.repo, mention).map((m) => Number(m[3])).filter((n) => trackingNumbers.has(n));
    const byLabel = [];
    for (const label of prFeat.length ? prFeat : issueFeat) {
      const found = tracking.filter((t) => t.labels.includes(label));
      if (found.length === 1) byLabel.push(found[0].number);
      else warnings.push(found.length ? { code: 'tracker-ambiguous', label, issues: found.map((item) => item.number) } : { code: 'tracker-missing', label });
    }
    trackers = [...new Set([...mentioned, ...byLabel])];
  }
  if (!trackers.length) warnings.push({ code: 'no-tracker' });
  const next = [];
  // A created heading is written into the tracker, so it follows the language every comment of this run uses.
  const lang = input.lang ?? detectLang(body);
  if (input.args?.next) next.push({ ...input.args.next, action: 'update' });
  else {
    for (const tracker of trackers) {
      const trackerBody = input.trackerBodies?.[tracker];
      if (trackerBody === undefined) { warnings.push({ code: 'tracker-unread', issue: tracker }); continue; }
      const found = headings(trackerBody).filter((h) => h.depth >= 2 && h.depth <= 3 && NEXT.has(h.text.trim().toLowerCase()));
      // `was` is the drafting base: a `{section, content}` edit carries it so the helper stops if the section changed since.
      const range = found.length === 1 && sectionRange(trackerBody, found[0].text);
      if (found.length === 1) next.push({ issue: tracker, action: 'update', section: found[0].text, ...(range.ok && { was: trackerBody.slice(range.start, range.end) }) });
      else if (!found.length) next.push({ issue: tracker, action: 'create', section: t(lang, 'next.heading') });
      else warnings.push({ code: 'next-ambiguous', issue: tracker });
    }
  }
  if (!next.length) warnings.push({ code: 'no-next' });
  for (const target of next) {
    const steps = reviewSteps(input.gate, target.was);
    if (!steps.length) continue;
    const content = steps.map(step => `- ${step}`).join('\n');
    if (target.action === 'create') target.reviewEdit = { create: { heading: `## ${target.section}`, content } };
    else if (target.was !== undefined) target.reviewEdit = {
      section: target.section, was: target.was, content: [target.was.replace(/[\r\n]+$/, ''), content].filter(Boolean).join('\n\n'),
    };
    else target.reviewSteps = steps; // An explicit next= target is read when the coordinator drafts its edit.
  }
  return { issues, discussions, trackers, next, warnings };
}

// ---------- AC-7, AC-10, AC-11: rendering ----------

const commit = (repo, value) => (value ? `[${String(value).slice(0, 7)}](https://github.com/${repo}/commit/${value})` : '❓');

function renderRun(run, lang) {
  const link = run.url ? t(lang, 'ci.link', { url: run.url }) : '';
  if (run.status !== 'completed') return t(lang, 'ci.running', { link });
  if (run.conclusion === 'success') return t(lang, 'ci.success', { link });
  if (run.conclusion === 'cancelled' && run.supersededBy) {
    const state = run.supersededBy.status === 'completed' ? run.supersededBy.conclusion : t(lang, 'ci.inProgress');
    return t(lang, 'ci.superseded', { link, state, url: run.supersededBy.url });
  }
  return run.conclusion === 'cancelled' ? t(lang, 'ci.cancelled', { link }) : t(lang, 'ci.failed', { conclusion: run.conclusion, link });
}

/** AC-10: the merge commit's workflow runs as observed at report time; path-filtered workflows may yield none. */
export function renderCi(runs, lang = 'en') {
  if (!runs?.length) return t(lang, 'ci.none');
  return runs.map((run) => `${run.workflowName ? `${run.workflowName} ` : ''}${renderRun(run, lang)}`).join(t(lang, 'semicolon'));
}

export const closeoutMarker = (pr, head) => `<!-- dev-merge:closeout pr=${pr} head=${head} -->`;

/** AC-7b: the existing closeout comment of this login for this PR, if any. */
export function closeoutTarget(comments, pr, login) {
  const mine = comments.filter((c) => (c.author?.login ?? c.author) === login && (c.body ?? '').split('\n')[0].startsWith(`<!-- dev-merge:closeout pr=${pr} `));
  if (mine.length > 1) return fail('ambiguous-closeout', mine.map((c) => c.id).join(','));
  if (!mine.length) return { ok: true, id: null };
  // The REST PATCH needs the numeric id; `gh pr view --json comments` gives a node id and the URL carries the number.
  const id = /^\d+$/.test(String(mine[0].id)) ? Number(mine[0].id) : Number(/#issuecomment-(\d+)$/.exec(mine[0].url ?? '')?.[1]) || null;
  return id ? { ok: true, id } : fail('closeout-id', `no numeric id for ${mine[0].id}`);
}

// A reason is a code from the helpers or free text the agent wrote in the comment's language.
const reasonText = (lang, reason) => (LOCALES[lang]?.[`reason.${reason}`] ?? LOCALES.en[`reason.${reason}`] ?? reason);
const kindText = (lang, kind) => (LOCALES.en[`kind.${kind}`] ? t(lang, `kind.${kind}`) : kind);

/** AC-7c: an outcome renders as done only when its exit code 0 was recorded. */
export function cleanupOutcome(item, lang = 'en') {
  if (item.exit === 0) return { mark: t(lang, 'outcome.done'), owner: false };
  if ((item.exit === undefined || item.exit === null) && item.reason) return { mark: t(lang, 'outcome.skipped', { reason: reasonText(lang, item.reason) }), owner: false };
  if (item.exit === undefined || item.exit === null) return { mark: t(lang, 'outcome.unknown'), owner: true };
  return { mark: item.exit === 'denied' ? t(lang, 'outcome.denied') : t(lang, 'outcome.failed', { exit: item.exit }), owner: true };
}

function cleanupSection(items, lang) {
  const target = (item) => (item.kind === 'move' ? t(lang, 'cleanup.moved', { source: item.target, destination: item.destination }) : `\`${item.target}\``);
  const rows = items.map((item) => `| 🧹 ${kindText(lang, item.kind)} | ${target(item)} | ${cleanupOutcome(item, lang).mark} |`);
  const owner = items.filter((item) => cleanupOutcome(item, lang).owner && item.command);
  const block = owner.length ? `\n\n${t(lang, 'cleanup.owner')}\n\n\`\`\`bash\n${owner.map((item) => item.command).join('\n')}\n\`\`\`` : '';
  return `${t(lang, 'cleanup.columns')}\n| --- | --- | --- |\n${rows.join('\n') || `| 🧹 ${t(lang, 'none')} | — | — |`}${block}`;
}

const list = (items, lang) => (items?.length ? items.map((item) => `- ${item}`).join('\n') : `- ${t(lang, 'none')}`);

/** A warning is a code object from `discover` or free text the agent wrote in the comment's language. */
export function warningText(warning, lang = 'en') {
  if (typeof warning === 'string') return warning;
  const issues = (warning.issues ?? []).map((n) => `#${n}`).join(t(lang, 'sep'));
  // A code no locale knows yet still has to render, so it stands for itself.
  return LOCALES.en[`warning.${warning.code}`] ? t(lang, `warning.${warning.code}`, { ...warning, issues }) : `⚠️ ${warning.code}`;
}

/** AC-7a: the closeout or handover comment in the PR body's language, built only from recorded outcomes. */
export function renderCloseout(input) {
  const { repo, pr, merge, gate: gated, mode } = input;
  const lang = input.lang ?? 'en';
  const reuse = gated.verdict === 'stop' ? t(lang, 'gate.stop', { reason: gated.reason })
    : LOCALES.en[`gate.${gated.reason}`] ? t(lang, `gate.${gated.reason}`) : gated.reason;
  const evidence = gated.evidence ? `[${t(lang, 'evidence.link')}](${gated.evidence.url ?? `https://github.com/${repo}/pull/${pr.number}`})` : t(lang, 'evidence.none');
  const parts = [
    closeoutMarker(pr.number, gated.head),
    t(lang, mode === 'handover' ? 'closeout.titleHandover' : 'closeout.title'),
    '',
    input.dryRun ? t(lang, 'closeout.dryRun', { pr: pr.number }) : t(lang, 'closeout.merged', { pr: pr.number, commit: commit(repo, merge.sha) }),
    '',
    t(lang, 'closeout.checks'),
    '',
    t(lang, 'closeout.columns'),
    '| --- | --- |',
    `| ${t(lang, 'closeout.head')} | ${commit(repo, gated.head)}${t(lang, 'comma')}${evidence} |`,
    `| ${t(lang, 'closeout.parent')} | ${commit(repo, merge.parent)}${t(lang, 'semicolon')}${reuse} |`,
    `| ${t(lang, 'closeout.result')} | ${input.dryRun ? t(lang, 'closeout.notMerged') : merge.verified ? t(lang, 'closeout.verified') : t(lang, 'closeout.mismatch')} |`,
    `| ${t(lang, 'closeout.ci')} | ${renderCi(input.ci, lang)} |`,
    '',
    t(lang, 'closeout.validation'),
    '',
    list(input.validation, lang),
  ];
  if (mode === 'handover') parts.push('', t(lang, 'closeout.handover'), '', list(input.handover, lang));
  const steps = reviewSteps(gated);
  if (steps.length) parts.push('', `### ${t(lang, 'next.heading')}`, '', list(steps, lang));
  parts.push('', t(lang, 'closeout.cleanup'), '', cleanupSection(input.cleanup ?? [], lang));
  if (input.warnings?.length) parts.push('', t(lang, 'closeout.warnings'), '', list(input.warnings.map((w) => warningText(w, lang).replace(/^⚠️\s*/, '')), lang));
  return `${parts.join('\n')}\n`;
}

/** AC-11: the terminal report in the user's language; delivery gaps and warnings come first. */
export function renderReport(input) {
  const lang = input.lang ?? 'en';
  const cleanup = input.cleanup ?? [];
  const gaps = [...(input.gaps ?? []), ...cleanup.filter((item) => cleanupOutcome(item, lang).owner).map((item) => t(lang, 'report.unfinished', { kind: kindText(lang, item.kind), target: item.target }))];
  const owner = cleanup.filter((item) => cleanupOutcome(item, lang).owner && item.command).map((item) => item.command);
  return [
    t(lang, 'report.gaps'),
    '',
    list([...gaps, ...(input.warnings ?? []).map((w) => warningText(w, lang))], lang),
    '',
    t(lang, 'report.merge'),
    '',
    t(lang, 'report.mergeLine', { commit: commit(input.repo, input.merge?.sha), ci: renderCi(input.ci, lang) }),
    '',
    t(lang, 'report.links'),
    '',
    list(input.links, lang),
    '',
    t(lang, 'report.owner'),
    '',
    owner.length ? `\`\`\`bash\n${owner.join('\n')}\n\`\`\`` : `- ${t(lang, 'none')}`,
    '',
    t(lang, 'report.next'),
    '',
    list([...(input.next ?? []), ...reviewSteps(input.gate, (input.next ?? []).join('\n'))], lang),
    '',
  ].join('\n');
}

// ---------- CLI ----------

const COMMANDS = {
  args: (i) => { const parsed = parseArgs(i.text, i.repo); if (!parsed.ok) return parsed; const pr = resolvePr(parsed.args, i.branchPrs); return pr.ok ? { ok: true, args: { ...parsed.args, pr: pr.pr } } : pr; },
  // Exit 1 means stop, so collect and verify, which the procedure continues on, are successful exits.
  gate: (i) => { const g = gate(i); return { ok: g.verdict !== 'stop', ...g }; },
  plugins: (i) => ({ ok: true, ...collectPlugins(i) }),
  'lint-body': (i) => lintSquashMessage(i),
  'verify-merge': (i) => verifyMerge(i),
  plan: (i) => ({ ok: true, ...planCleanup(i) }),
  discover: (i) => ({ ok: true, ...discoverTargets(i) }),
  'closeout-target': (i) => closeoutTarget(i.comments, i.pr, i.login),
  render: (i) => ({ ok: true, markdown: i.kind === 'report' ? renderReport(i) : renderCloseout(i) }),
};

const invoked = () => {
  try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
};
if (invoked()) {
  const [command, flag, file, outFlag, out] = process.argv.slice(2);
  if (command === 'edit') {
    process.exitCode = editCli(process.argv.slice(3), 'check-merge edit', 'check-merge.mjs edit');
  } else if (!COMMANDS[command] || flag !== '--input' || !file || (outFlag && outFlag !== '--out')) {
    console.error(`Usage: node check-merge.mjs <${[...Object.keys(COMMANDS), 'edit'].join('|')}> --input FILE.json [--out FILE]`);
    process.exitCode = 2;
  } else {
    try {
      readSettings();
      const result = COMMANDS[command](JSON.parse(readFileSync(file, 'utf8')));
      if (out && result.markdown !== undefined) writeFileSync(out, result.markdown);
      else if (out) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
      // With --out the file holds the full result; print only a summary so large bodies stay out of the log.
      const summary = { ok: result.ok, out, ...['verdict', 'status', 'reason'].reduce((acc, k) => (result[k] ? { ...acc, [k]: result[k] } : acc), {}) };
      console.log(JSON.stringify(out ? summary : result));
      process.exitCode = result.ok ? 0 : 1;
    } catch (error) {
      console.error(`check-merge ${command}: ${error.message}`);
      process.exitCode = 2;
    }
  }
}
