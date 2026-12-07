// The host acknowledges display separately from queue delivery. Both answer routes share one ledger reservation.
import { createHash } from 'node:crypto';
import { looksLikeReviewPayload, publicationFindings } from '../../../scripts/check-publication.mjs';
import { headings, sectionRange, unfenced } from '../../../scripts/edit-body.mjs';
import { createComment, sourceUrl, unmarked } from './facts.mjs';

export const digest = text => createHash('sha256').update(text).digest('hex');
const reconcile = { status: 'reconcile' };
const normalize = text => text.replaceAll('\r\n', '\n').trim();
const rowDigest = line => digest(line.trim().replace(/^\| \d{4}-\d\d-\d\d \d\d:\d\d UTC \|/, '| {{now}} |'));
const hasRow = (body, record) => unfenced(body).split('\n').filter(line => rowDigest(line) === record).length === 1;
const interviewHeadings = body => headings(body).filter(h => h.text.endsWith('(dev-interview)'));

function verify(q, attempt, login) {
  if (q.replies.length > 1) return reconcile;
  const [reply] = q.replies;
  const sections = interviewHeadings(q.body);
  if (reply) {
    if (sections.length || reply.author !== login || digest(q.body) !== attempt.source) return reconcile;
    if (attempt.mode === 'reply') {
      if (digest(normalize(reply.body)) !== attempt.record) return reconcile;
    } else if (!reply.body.includes(q.url) || !hasRow(reply.body, attempt.record)) return reconcile;
    return { status: 'verified', url: reply.url, pickup: 'owner-reply' };
  }
  if (attempt.mode !== 'interview' || sections.length !== 1) return reconcile;
  const range = sectionRange(q.body, sections[0].text);
  if (!range.ok || !hasRow(q.body.slice(range.start, range.end), attempt.record)) return reconcile;
  return { status: 'verified', url: q.url, pickup: 'launch' };
}

export function decision({ repo, parent, login, gh, fresh, action, fingerprint, input }) {
  const q = fresh();
  if (!q) return { status: 'stale' };
  const { attempt, url, replies } = q;
  const source = digest(q.body);
  const body = input && normalize(input);
  if (replies.length > 1) return { ...reconcile, replies: replies.map(r => r.url) };
  if (attempt?.record) {
    if (action !== 'check' && (action !== attempt.mode || !body || digest(body) !== attempt.record)) return reconcile;
    const result = verify(q, attempt, login);
    return result === reconcile && replies.length ? { ...reconcile, replies: [replies[0].url] } : result;
  }
  if (interviewHeadings(q.body).length) return reconcile;
  if (replies.length) return { status: 'answered', url: replies[0].url };
  if (attempt && attempt.source !== source) return reconcile;
  if (action === 'shown' && attempt && fingerprint === source) {
    q.reserve({ source, mode: 'shown' });
    return { status: 'shown' };
  }
  if (attempt && attempt.mode !== 'shown') return reconcile;
  if (action === 'check') {
    if (!attempt) q.reserve({ source, mode: 'presenting' });
    return { status: attempt ? 'shown' : 'prompt', url, body: q.body, fingerprint: source };
  }
  if (!attempt || action === 'shown' || !body || !unmarked(body) || looksLikeReviewPayload(body) || publicationFindings(body).length) return reconcile;
  const interview = action === 'interview';
  if (interview && (!body.startsWith('| {{now}} |') || body.includes('\n'))) return reconcile;
  const write = { mode: action, source, record: digest(body) };
  q.reserve(write);
  if (interview) return { status: 'reserved', url };
  const result = createComment({ repo, parent, body, gh });
  const back = fresh();
  if (back?.replies[0]?.url?.toLowerCase() !== sourceUrl(repo, result).toLowerCase()) return reconcile;
  return verify(back, write, login);
}
