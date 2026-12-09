// The writer owns Markdown editing. Here we only recognize its decision table and explicit question labels.
import { createHash } from 'node:crypto';
import { headings, sectionRange, unfenced } from '../../../scripts/edit-body.mjs';

export const digest = text => createHash('sha256').update(text).digest('hex');
// Pagination can change editor metadata without changing the question or answers.
export const editKey = q => digest(JSON.stringify([q.url, q.at, q.body, q.replies.map(r => [r.url, r.body])]));
export const questionKey = text => digest(text.trimEnd().replace(/[⏳❓⚠🔄✅]️?/gu, '✅').replaceAll('[ ]', '[x]'));
const linkedRows = q => q.replies.some(r => /^\s*\|/m.test(r.body) && r.body.split(/[\s()<>{}]+/).includes(q.url));
export const hasInterview = (q, attempt) => attempt?.mode === 'interview' || attempt?.seen
  || (q && (interviewHeadings(q.body).length || linkedRows(q)));
export const interviewHeadings = body => headings(body).filter(h => h.text.endsWith('(dev-interview)'));

const requestList = /^(?:((?:please )?(?:decide|confirm|resolve|choose) |(?:requested )?decisions?[: ]+)\s*)?([A-Z]+\d+(?:(?:,\s*(?:(?:and|or) )?| (?:and|or) |\s*[/&+]\s*)[A-Z]+\d+)*)[.?？:]?$/i;
export function requestedIds(text) {
  const labels = [], questions = [];
  let listed, hasLabelledQuestion = false;
  for (const line of unfenced(text).split('\n').slice(1)) {
    if (/^\s*(?:[>|]|Examples?\b)/i.test(line)) continue;
    const content = line.trim().replace(/^(?:[\s#*+_`-]|\d+[.)]|\[[ xX]\]|\p{Extended_Pictographic}\uFE0F?)*/u, '');
    const list = content.replaceAll('**', '').replaceAll('`', '').match(requestList);
    if (list && /\b[A-Z]+\d+\b/.test(list[2]) && (list[1] || /[ ,/&+]/.test(list[2]))) {
      if (listed || !list[1] || /\bor\b|[/&+]/i.test(list[2])) return [];
      listed = list[2].match(/[A-Z]+\d+/gi);
    } else {
      const asked = content.replace(/https?:\/\/[^\s<>)`]*[^\s<>)`?？]/gi, 'URL').split(/[?？]/).slice(0, -1);
      const id = content.match(/^([A-Z]+\d+)(?=[*_`]*\s*(?:[:：·]|[.—–-][*_`]*(?:\s|$))|[*_`]+(?:\s|$)|\*\*|`)/)?.[1] ?? (asked.length ? undefined : content.match(/^[^\p{L}\p{N}]*([A-Z]+\d+)(?![\w-])[\]*_`)]*(?:\s*\([^)]*\))*\s*(?:[^\p{L}\p{N}\s]|$)/u)?.[1]);
      if (id) labels.push(id);
      if (id && asked.length) hasLabelledQuestion = true;
      questions.push(...asked.slice(id ? 1 : 0));
    }
  }
  if (listed && labels.length && listed.toSorted().join() !== labels.toSorted().join()) return [];
  const ids = listed ?? (hasLabelledQuestion ? labels : []);
  if (ids.length) return !questions.length && new Set(ids).size === ids.length && ids.every(id => id === id.toUpperCase()) ? ids : [];
  const choices = /^\s*\S+ or \S+\s*$/i;
  if (questions.length === 2 && !choices.test(questions[0]) && choices.test(questions[1])) questions.pop();
  return !labels.length && questions.length === 1 && questions[0].trim() ? ['Q1'] : [];
}

const cells = line => /^\|.*\|$/.test(line) ? line.slice(1, -1).split(/(?<!\\)\|/).map(x => x.trim()) : [];
function utcStamp(value) {
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d UTC$/.test(value)) return false;
  const iso = value.slice(0, 16).replace(' ', 'T') + ':00.000Z';
  return Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString() === iso;
}

export function parseRows(lines, planned) {
  const rows = [];
  for (const line of lines) {
    const values = cells(line);
    const [date, id, answer] = values;
    if (values.length !== 5 || values.some(x => !x) || !/^[A-Z]+\d+$/.test(id)
      || (planned ? !line.startsWith('| {{now}} |') : !utcStamp(date))) return null;
    rows.push({ id, hash: digest(line.replace(/^\| [^|]+ \|/, '| {{now}} |')),
      partial: /^[*_]*(?:[\p{L}\p{M}]+(?:[ -][\p{L}\p{M}]+){0,2}[*_]*\s*[:：](?!\/\/)|partial\b|部分|待定|—$|-$|TBD\b|pending\b)/iu.test(answer) });
  }
  return rows;
}

export function interview(q, login) {
  const { body, attempt, replies } = q;
  const managed = attempt?.mode === 'interview';
  const sections = interviewHeadings(body);
  const [heading] = sections;
  const range = heading && sectionRange(body, heading.text);
  const text = range?.ok ? body.split('\n').slice(0, heading.line).join('\n').trimEnd() + body.slice(range.end) : body;
  const requested = requestedIds(text);
  const fingerprint = digest(JSON.stringify([editKey(q), q.editedAt, q.editor, replies]));
  const evidence = { url: q.url, requested, recorded: [], missing: [...requested], fingerprint };
  const wait = reason => ({ ...evidence, status: 'reconcile', reason });
  const [reply] = replies;
  const fallback = !heading && replies.length === 1 && linkedRows(q) && (!managed || reply.author === login);
  if (reply && !fallback) return { ...wait('Check conflicting reply evidence'), replies: replies.map(r => r.url) };
  if (!requested.length) return wait('Ambiguous requested decision IDs');
  if ((managed || attempt?.question) && questionKey(text) !== attempt.question) return wait('Question text changed');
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
  if (managed && (attempt.records?.length !== rows.length || rows.some((r, i) => r.hash !== attempt.records[i])))
    return wait('Recorded rows do not match the reservation');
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
