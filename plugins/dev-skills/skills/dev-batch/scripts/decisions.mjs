// The host acknowledges display separately from queue delivery. Both answer routes share one ledger reservation.
import { looksLikeReviewPayload, publicationFindings } from '../../../scripts/check-publication.mjs';
import { createComment, sourceUrl, unmarked } from './facts.mjs';
import { digest, editKey, hasInterview, interview, interviewHeadings, plannedRows, questionKey, requestedIds } from './interviews.mjs';

export { digest };
export const recheckName = url => `recheck-${digest(url.toLowerCase())}`;
export const marker = receipts => `<!-- dev-batch:decisions ${JSON.stringify(receipts)} -->`;
export function readReceipts(line) {
  if (!line) return {};
  try {
    const data = JSON.parse(line.slice('<!-- dev-batch:decisions '.length, -4));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch { return null; }
}
const reconcile = { status: 'reconcile' };
const normalize = text => text.replaceAll('\r\n', '\n').trim();
const publishable = body => body && unmarked(body) && !looksLikeReviewPayload(body) && !publicationFindings(body).length;

function verifyReply(q, attempt, login) {
  const [reply] = q.replies;
  if (!reply) return reconcile;
  if (digest(normalize(reply.body)) !== attempt.record || interviewHeadings(q.body).length
    || q.replies.length !== 1 || reply.author !== login || digest(q.body) !== attempt.source)
    return { ...reconcile, replies: q.replies.map(r => r.url) };
  return { status: 'verified', url: reply.url, pickup: 'owner-reply' };
}

function reserveInterview(q, body, allowed) {
  const rows = publishable(body) && plannedRows(body);
  if (!rows?.length || new Set(rows.map(r => r.id)).size !== rows.length) return { status: 'rejected' };
  if (rows.some(r => !allowed.includes(r.id))) return q.attempt.record ? reconcile : { status: 'rejected' };
  const { attempt } = q;
  const prior = attempt.records ?? (attempt.record ? [attempt.record] : []);
  if (rows.some(r => prior.includes(r.hash))) return reconcile;
  q.reserve({ ...attempt, mode: 'interview', record: digest(body), records: [...prior, ...rows.map(r => r.hash)] });
  return { status: 'reserved', url: q.url };
}

export function decision({ repo, parent, login, gh, fresh, action, fingerprint, input }) {
  const q = fresh();
  if (!q) return { status: 'stale' };
  const { attempt, url, replies } = q;
  const source = digest(q.body);
  const body = input && normalize(input);
  if (hasInterview(q, attempt)) {
    const seen = editKey(q);
    const result = interview(q, login);
    if (action === 'confirm' && result.confirmable && fingerprint === result.fingerprint) {
      const confirmed = { ...attempt, confirmed: fingerprint, seen };
      q.reserve(confirmed);
      return interview({ ...q, attempt: confirmed }, login);
    }
    if (action === 'interview' && result.canContinue && body && digest(body) !== attempt.record) {
      return reserveInterview(q, body, result.missing);
    }
    if (action !== 'check' && !(action === 'interview' && body && digest(body) === attempt?.record)) return reconcile;
    if (result.status === 'verified' && attempt?.seen !== seen) q.reserve({ ...attempt, seen });
    return result;
  }
  if (action === 'confirm') return reconcile;
  if (replies.length > 1) return { ...reconcile, replies: replies.map(r => r.url) };
  if (attempt?.record) {
    if (action !== 'check' && (action !== attempt.mode || !body || digest(body) !== attempt.record)) return reconcile;
    return verifyReply(q, attempt, login);
  }
  if (replies.length) return { status: 'answered', url: replies[0].url };
  if ((attempt?.source && attempt.source !== source) || (attempt?.question && attempt.question !== questionKey(q.body)))
    return { ...reconcile, reason: 'Question text changed' };
  if (action === 'shown' && attempt?.mode && fingerprint === source) {
    q.reserve({ ...attempt, mode: 'shown' });
    return { status: 'shown' };
  }
  if (attempt?.mode && attempt.mode !== 'shown') return reconcile;
  if (action === 'check') {
    if (!attempt?.mode) q.reserve({ ...attempt, source, question: questionKey(q.body), mode: 'presenting' });
    return { status: attempt?.mode ? 'shown' : 'prompt', url, body: q.body, fingerprint: source };
  }
  if (!attempt?.mode || action === 'shown') return reconcile;
  if (action === 'interview') return reserveInterview(q, body, requestedIds(q.body, true));
  if (!publishable(body)) return { status: 'rejected' };
  const write = { ...attempt, mode: action, source, record: digest(body) };
  q.reserve(write);
  const result = createComment({ repo, parent, body, gh });
  const back = fresh();
  if (back?.replies[0]?.url?.toLowerCase() !== sourceUrl(repo, result).toLowerCase()) return reconcile;
  return verifyReply(back, write, login);
}
