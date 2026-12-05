import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const checkpoint = (at) => `awaiting coordinator refinement requested ${at}`;
export function refinementEvent(row, facts, slots) {
  return { type: 'coordinator-refine', task: row.issue, ...(row.repo && { repo: row.repo }), stage: 'refine',
    detail: { command: `/dev-refine-issue ${row.issue}`, verdict: facts.verdict?.at ?? null, question: facts.ownerQuestion?.url ?? null, slots } };
}

// Pending and delivered requests remain recoverable after the coordinator changes sessions.
export function refinements(dir, rows) {
  const waiting = rows.filter(r => r.status === 'refining' && r.next?.startsWith('awaiting coordinator refinement requested '));
  if (!waiting.length) return [];
  const log = join(dir, 'events.jsonl');
  const events = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }) : [];
  return waiting.map(row => {
    const event = events.findLast(e => e.type === 'coordinator-refine' && e.repo === row.repo && e.task === row.issue && checkpoint(e.at) === row.next);
    return { ...row, stage: 'refine', name: `coordinator #${row.issue}`, state: 'working', slots: event?.detail.slots ?? null, event };
  });
}
