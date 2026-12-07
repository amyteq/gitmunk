// The writer owns Markdown editing. Here we only recognize its decision table and explicit question labels.
import { createHash } from 'node:crypto';
import { headings, sectionRange, unfenced } from '../../../scripts/edit-body.mjs';

export const digest = text => createHash('sha256').update(text).digest('hex');
// Pagination can change editor metadata without changing the question or answers.
export const editKey = q => digest(JSON.stringify([q.url, q.at, q.body, q.replies.map(r => [r.url, r.body])]));
const linkedRows = q => q.replies.some(r => /^\s*\|/m.test(r.body) && r.body.split(/[\s()<>{}]+/).includes(q.url));
export const hasInterview = (q, attempt) => attempt?.mode === 'interview' || attempt?.seen
  || (q && (interviewHeadings(q.body).length || linkedRows(q)));
export const interviewHeadings = body => headings(body).filter(h => h.text.endsWith('(dev-interview)'));

const label = /^(?:#{1,6} |[-*+] |\d+[.)] )?(?:\[[ x]\] |[⏳❓⚠🔄✅]️? )?(?:\*\*|`)?([A-Z]+\d+)\b/u;
export function requestedIds(text, managed) {
  const ids = [];
  const unlabelled = [];
  const lines = unfenced(text).split('\n').slice(1);
  for (const line of lines) {
    if (/^(?: {4}|\s*[>|]|\s*Examples?\b)/i.test(line)) continue;
    const matches = line.match(/\b[A-Z]+\d+\b/gi);
    if (matches?.some(id => id !== id.toUpperCase())) return [];
    if (!matches) {
      if (line.trim()) unlabelled.push(line.trim());
      continue;
    }
    const plain = line.trim().replaceAll('**', '').replaceAll('`', '');
    if (matches.length === 1 && label.test(plain)) ids.push(matches[0]);
    else if (/^(?:(?:please )?(?:decide|confirm|resolve|choose)|(?:requested )?decisions?[: ]+)\s*[A-Z]+\d+(?:(?:,\s*(?:and )?| and )[A-Z]+\d+)+[.?:]?$/i.test(plain)) ids.push(...matches);
    else return [];
  }
  // Older managed interviews used Q1 for an otherwise unlabelled single question.
  const [question, ...options] = unlabelled.join('\n').split(/(?<=[?？])\s+|\n/);
  if (ids.length && /[?？]/.test(unlabelled.join(''))) return [];
  const option = /^(?:(?:[-*+]|[A-D1-4][.)]|Options?:) [^?？]+|\S+ or \S+[?？]?)$/i;
  if (!ids.length && managed && question && options.every(line => option.test(line))) return ['Q1'];
  return new Set(ids).size === ids.length ? ids : [];
}

// Only status marks on labelled question lines can change during a guarded interview edit.
export function questionKey(text) {
  return digest(text.trimEnd().split('\n').map(line => label.test(line.trim())
    ? line.replace(/\[[ x]\]|[⏳❓⚠🔄✅]️?/u, 'STATUS') : line).join('\n'));
}

const cells = line => /^\|.*\|$/.test(line) ? line.slice(1, -1).split(/(?<!\\)\|/).map(x => x.trim()) : [];
function utcStamp(value) {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d UTC$/.test(value)) return false;
  const iso = value.slice(0, 16).replace(' ', 'T') + ':00.000Z';
  return Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString() === iso;
}

function parseRows(lines, planned) {
  const rows = [];
  for (const line of lines) {
    const values = cells(line);
    const [date, id, answer] = values;
    if (values.length !== 5 || values.some(x => !x) || !/^[A-Z]+\d+$/.test(id)
      || (planned ? !line.startsWith('| {{now}} |') : !utcStamp(date))) return null;
    rows.push({ id, hash: digest(line.replace(/^\| [^|]+ \|/, '| {{now}} |')),
      partial: /^[*_]*(?:partial\b|部分|待定|—$|-$|TBD\b|pending\b)/i.test(answer) });
  }
  return rows;
}

export const plannedRows = body => parseRows(body.split('\n'), true);

export function interview(q, login) {
  const { body, attempt, replies } = q;
  const managed = attempt?.mode === 'interview';
  const sections = interviewHeadings(body);
  const [heading] = sections;
  const range = heading && sectionRange(body, heading.text);
  const text = range?.ok ? body.split('\n').slice(0, heading.line).join('\n').trimEnd() + body.slice(range.end) : body;
  const requested = requestedIds(text, managed);
  const fingerprint = digest(JSON.stringify([editKey(q), q.editedAt, q.editor, replies]));
  const evidence = { url: q.url, requested, recorded: [], missing: [...requested], fingerprint };
  const wait = reason => ({ ...evidence, status: 'reconcile', reason });
  const [reply] = replies;
  const fallback = !heading && replies.length === 1 && linkedRows(q) && (!managed || reply.author === login);
  if (reply && !fallback) return { ...wait('Check conflicting reply evidence'), replies: replies.map(r => r.url) };
  if (!requested.length) return wait('Ambiguous requested decision IDs');
  if (attempt?.question ? questionKey(text) !== attempt.question : attempt?.source && digest(text) !== attempt.source)
    return wait('Question text changed');
  let rows;
  if (fallback) {
    rows = parseRows(unfenced(reply.body).split('\n').filter(line => /^\| \d{4}-/.test(line)), false);
  } else {
    if (sections.length !== 1 || !range.ok || heading.depth !== 3) return wait('Missing or ambiguous interview section');
    const [header, divider, ...lines] = body.slice(range.start, range.end).trim().split('\n');
    if (cells(header).length !== 5 || cells(divider ?? '').length !== 5 || !cells(divider).every(x => /^:?-{3,}:?$/.test(x)))
      return wait('Unsupported interview table');
    rows = parseRows(lines, false);
  }
  if (!rows?.length) return wait('Missing or unsupported interview rows');
  evidence.recorded = rows.map(r => r.id);
  const completed = new Set();
  for (const { id, partial } of rows) {
    if (!requested.includes(id)) return wait(`Unexpected decision ${id}`);
    if (completed.has(id)) return wait(`Conflicting records for ${id}`);
    if (!partial) completed.add(id);
  }
  evidence.missing = requested.filter(id => !completed.has(id));
  if (managed) {
    const reserved = attempt.records ?? [attempt.record];
    if (reserved.length !== rows.length || !reserved.every((hash, i) => rows[i].hash === hash))
      return wait('Recorded rows do not match the reservation');
  }
  if (attempt?.mode === 'reply') return wait('Conflicting reply reservation');
  const attributed = q.editor === login && Date.parse(q.editedAt) >= Date.parse(q.at);
  const verified = attempt?.confirmed === evidence.fingerprint || (managed && (fallback || attributed));
  if (!verified && (managed || !evidence.missing.length))
    return { ...wait('Confirm the current edit attribution, original question and each recorded owner choice'), confirmable: true };
  if (evidence.missing.length) {
    const partial = rows.find(r => r.partial && evidence.missing.includes(r.id));
    const reason = partial ? `Partial answer for ${partial.id}` : `Missing ${evidence.missing.join(', ')}`;
    return { ...wait(reason), canContinue: managed && !reply };
  }
  return { ...evidence, status: 'verified', url: reply?.url ?? q.url, pickup: reply ? 'owner-reply' : 'launch' };
}
