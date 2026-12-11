import { unfenced } from './edit-body.mjs';

// A disposition has two leading cells (finding ID and state). A proposal or recap
// starts with the mark itself. The neighboring cell describes one observable item.
const MARK = /^(Scope proposal(?: resolved)?|beyond-AC) (?:([BS]\d+)|\[([BS]\d+)\]\(([^)]+)\))$/;
const PERMALINK = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+#(?:issuecomment|pullrequestreview)-\d+$/i;

export const reviewItemKey = ({ kind, id, url }) => `${url.toLowerCase()}#${kind}#${id}`;

/** Read trusted publications in chronological order. A recap links its ID to the original publication. */
export function reviewItems(publications) {
  const items = new Map();
  for (const publication of publications) {
    for (const line of unfenced((publication.body ?? '').replace(/\r\n?/g, '\n')).split('\n')) {
      if (!line.startsWith('|')) continue;
      const cells = line.slice(1).split(/(?<!\\)\|/).map(cell => cell.trim());
      const column = /^F\d+$/.test(cells[0]) ? 2 : 0;
      const mark = MARK.exec(cells[column]);
      const description = cells[column + 1];
      if (!mark || !description) continue;
      const [, label, localId, linkedId, source] = mark;
      const url = source ?? publication.url;
      if (!PERMALINK.test(url)) continue;
      const kind = label === 'beyond-AC' ? label : 'Scope proposal';
      const item = { kind, id: localId ?? linkedId, description: description.replaceAll('\\|', '|'), url };
      const key = reviewItemKey(item);
      // A later recap can repeat an older description or even a closed question.
      if (label === 'Scope proposal resolved') items.set(key, null);
      else if (!items.has(key)) items.set(key, item);
    }
  }
  return [...items.values()].filter(Boolean);
}
