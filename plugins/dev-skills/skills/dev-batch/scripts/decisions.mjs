// Chat delivery belongs to the host. Keep its acknowledgment separate from the queue claim,
// and share one durable write reservation between the direct and dev-interview paths.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { looksLikeReviewPayload, publicationFindings } from '../../../scripts/check-publication.mjs';
import { headings, sectionRange, unfenced } from '../../../scripts/edit-body.mjs';
import { createComment, sourceUrl } from './facts.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const reconcile = { status: 'reconcile' };
const normalize = text => text.replaceAll('\r\n', '\n').trim();
const rowDigest = line => digest(line.trim().replace(/^\| \d{4}-\d\d-\d\d \d\d:\d\d UTC \|/, '| {{now}} |'));

function reserve(path, value) {
  try {
    writeFileSync(path, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return false;
  }
}

const interviewHeadings = body => headings(body).filter(h => h.text.endsWith('(dev-interview)'));

function verify(q, attempt, login) {
  if (!q || !attempt || q.replies.length > 1) return reconcile;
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

function hasRow(body, record) {
  return unfenced(body).split('\n').filter(line => rowDigest(line) === record).length === 1;
}

export function decision({ dir, repo, issue, comment, login, gh, fresh, action, fingerprint, file }) {
  const parent = { kind: 'issue', number: issue };
  const url = sourceUrl(repo, { kind: 'comment', parent, id: comment });
  const folder = join(dir, 'decisions');
  const key = join(folder, digest(url.toLowerCase()));
  const shown = key + '.shown';
  const writing = key + '.recording';
  mkdirSync(folder, { recursive: true });
  // Save the exact read the coordinator displayed, even if GitHub is unavailable after display.
  if (action === 'shown') {
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) return reconcile;
    reserve(shown, fingerprint);
    return { status: 'shown' };
  }
  const read = () => {
    const q = fresh();
    return q?.url?.toLowerCase() === url.toLowerCase() && (q.id == null || q.id === comment) ? q : null;
  };
  const interview = action === 'interview';
  const body = file && normalize(readFileSync(file, 'utf8'));
  const q = read();
  if (!q) return { status: 'stale' };
  if (existsSync(writing)) {
    const attempt = JSON.parse(readFileSync(writing, 'utf8'));
    if (action !== 'check' && (action !== attempt.mode || !body || digest(body) !== attempt.record)) return reconcile;
    return verify(q, attempt, login);
  }
  const source = digest(q.body);
  const seen = existsSync(shown) && JSON.parse(readFileSync(shown, 'utf8'));
  if (interviewHeadings(q.body).length || q.replies.length > 1) return reconcile;
  if (q.replies.length) return { status: 'answered', url: q.replies[0].url };
  if (seen && seen !== source) return reconcile;
  if (action === 'check') return { status: seen ? 'shown' : 'prompt', url, body: q.body, fingerprint: source };
  if (!seen || !body || /<!-- dev-[a-z-]+/.test(body) || looksLikeReviewPayload(body) || publicationFindings(body).length) return reconcile;
  if (interview && (!body.startsWith('| {{now}} |') || body.includes('\n'))) return reconcile;
  const attempt = { mode: action, source, record: digest(body) };
  // Never expire an uncertain write. A lost response may mean the comment was published.
  if (!reserve(writing, attempt)) return reconcile;
  if (interview) return { status: 'reserved', url };
  const result = createComment({ repo, parent, body, gh });
  const back = read();
  if (back?.replies[0]?.url?.toLowerCase() !== sourceUrl(repo, result).toLowerCase()) return reconcile;
  return verify(back, attempt, login);
}
