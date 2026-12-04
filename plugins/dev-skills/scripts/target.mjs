import { spawnSync } from 'node:child_process';

const TARGET_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull|discussions)\/(\d+)(#\S*)?$/;
const PATH_KIND = { issues: 'issue', pull: 'pull', discussions: 'discussion' };
const COMMENT_KIND = { 'issuecomment-': 'issue-comment', 'discussioncomment-': 'discussion-comment', discussion_r: 'review-comment' };

/** Parse a decimal identifier with the caller's historical spelling and range limits. */
export function positiveNumber(digits, { leadingZeros = false, safeNumbers = true } = {}) {
  if (typeof digits !== 'string' || !/^\d+$/.test(digits) || (!leadingZeros && digits.startsWith('0'))) return null;
  const n = Number(digits);
  return n > 0 && (!safeNumbers || Number.isSafeInteger(n)) ? n : null;
}

/** Split a token offline, retaining digit spelling for callers that diagnose IDs after checking source scope. */
export function parseParts(text, repo) {
  const url = TARGET_URL.exec(text);
  const digits = url?.[3] ?? /^#?(\d+)$/.exec(text)?.[1];
  if (!digits) return null;
  const fragment = url?.[4];
  const anchor = fragment && /^#(issuecomment-|discussioncomment-|discussion_r)(\d+)$/.exec(fragment);
  const comment = anchor ? { kind: COMMENT_KIND[anchor[1]], digits: anchor[2] } : null;
  return { repo: url?.[1] ?? repo, kind: url ? PATH_KIND[url[2]] : null, digits, comment, ...(fragment && { fragment }) };
}

/** Parse a repository-local target unless allowForeign is explicit. Callers decide which fragments to use. */
export function parse(text, repo, options = {}) {
  const parts = parseParts(text, repo);
  if (!parts) return { reason: 'bad-target' };
  const number = positiveNumber(parts.digits, options);
  if (number === null) return { reason: 'bad-number', digits: parts.digits };
  if (parts.kind && !options.allowForeign && parts.repo.toLowerCase() !== repo.toLowerCase()) {
    return { reason: 'foreign-repo', repo: parts.repo };
  }
  const id = parts.comment && positiveNumber(parts.comment.digits, options);
  const comment = id ? { kind: parts.comment.kind, id } : null;
  return { repo: parts.repo, kind: parts.kind, number, comment, ...(parts.fragment && { fragment: parts.fragment }) };
}

/** Invocation kind used by explain, interview, reply and compact before their GitHub reads. */
export const threadKind = (kind) => kind === null ? 'any' : kind === 'discussion' ? kind : 'issue-or-pr';

export class GithubUnavailable extends Error {}

function runGh(args) {
  const { status, stdout, stderr, error } = spawnSync('gh', args, { encoding: 'utf8' });
  return { code: status ?? 1, stdout, stderr: error?.message ?? stderr };
}

const PARENTS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) { __typename ... on Node { id } }
    discussion(number: $number) { id }
  }
}`;
const COMMENTS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) {
      comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id databaseId } }
    }
  }
}`;

function readRepository({ repo, number }, query, gh, after) {
  const [owner, name] = repo.split('/');
  const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
  if (after) args.push('-f', `after=${after}`);
  const { code, stdout, stderr } = gh(args);
  let result;
  try { result = JSON.parse(stdout); } catch { /* report the gh failure below */ }
  // GitHub returns partial data and exit 1 when the other kind does not exist at this number.
  const errors = result?.errors ?? [];
  const missing = errors.length > 0 && errors.every((e) => e.type === 'NOT_FOUND');
  const usable = missing && (query === PARENTS || !result?.data?.repository?.discussion);
  if (!result?.data || ((code !== 0 || errors.length) && !usable)) {
    throw new GithubUnavailable(`gh api graphql exited ${code}: ${stderr?.trim() || JSON.stringify(result?.errors ?? 'no data')}`);
  }
  return result.data.repository;
}

const notFound = () => ({ reason: 'not-found' });

function discussionComment(target, gh) {
  let after;
  const cursors = new Set();
  for (;;) {
    const discussion = readRepository(target, COMMENTS, gh, after)?.discussion;
    if (!discussion) return { reason: 'not-found', missing: 'parent' };
    const page = discussion.comments;
    if (!Array.isArray(page?.nodes) || !page.pageInfo) throw new GithubUnavailable('unreadable discussion comment page');
    const hit = page.nodes.find((n) => n?.databaseId === target.comment.id);
    if (hit && !hit.id) throw new GithubUnavailable('missing discussion comment node ID');
    if (hit) return { ...target, nodeId: hit.id };
    if (!page.pageInfo.hasNextPage) return notFound();
    const next = page.pageInfo.endCursor;
    if (!next || cursors.has(next)) throw new GithubUnavailable('missing or repeated discussion comment cursor');
    cursors.add(next);
    after = next;
  }
}

function conversationComment(target, gh) {
  const review = target.comment.kind === 'review-comment';
  const collection = review ? 'pulls' : 'issues';
  const { code, stdout, stderr } = gh(['api', `repos/${target.repo}/${collection}/comments/${target.comment.id}`]);
  let item;
  try { item = JSON.parse(stdout); } catch { /* report the gh failure below */ }
  if (code !== 0 && (item?.status === '404' || /\bHTTP 404\b/.test(stderr))) return notFound();
  if (code !== 0 || !item?.node_id) throw new GithubUnavailable(`gh api comment: ${stderr?.trim() || 'no node ID'}`);
  const parent = review ? item.pull_request_url : item.issue_url;
  if (parent?.toLowerCase() !== `https://api.github.com/repos/${target.repo}/${collection}/${target.number}`.toLowerCase()) return notFound();
  return { ...target, nodeId: item.node_id };
}

/** Resolve the parent kind and the node ID of the named object. Missing objects return a refusal,
 * and unavailable reads throw GithubUnavailable. The injectable runner takes gh argv and returns { code, stdout, stderr }. */
export function resolve(target, gh = runGh) {
  if (target.reason) return target;
  const { kind, comment } = target;
  if (!Number.isSafeInteger(target.number) || target.number < 1) return { reason: 'bad-number' };
  if (comment?.kind === 'discussion-comment') return kind === 'discussion' ? discussionComment(target, gh) : notFound();
  const repository = readRepository(target, PARENTS, gh);
  const thread = repository?.issueOrPullRequest;
  const discussion = repository?.discussion;
  if (kind === 'discussion' || (!thread && discussion && kind === null)) {
    return discussion?.id && !comment ? { ...target, kind: 'discussion', nodeId: discussion.id } : notFound();
  }
  if (!thread || (kind === 'pull' && thread.__typename !== 'PullRequest')) return notFound();
  const actualKind = { Issue: 'issue', PullRequest: 'pull' }[thread.__typename];
  if (!actualKind || !thread.id) throw new GithubUnavailable('missing issue or pull request node ID');
  if (!comment) return { ...target, kind: actualKind, nodeId: thread.id };
  if (comment.kind === 'review-comment' && kind !== 'pull') return notFound();
  return conversationComment({ ...target, kind: actualKind }, gh);
}
