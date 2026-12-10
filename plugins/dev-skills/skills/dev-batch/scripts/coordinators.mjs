import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { coordinatorName } from '../../../scripts/session.mjs';
import { batchDirectories } from './config.mjs';
import { pidAlive } from './events.mjs';
import { sourceUrl } from './facts.mjs';
import { parseLedger } from './ledger.mjs';
import { poolAlias, publicName } from './summary.mjs';

function inspect(dir) {
  const unreadable = [];
  function record(file, parse = JSON.parse, optional = false) {
    try {
      const value = parse(readFileSync(join(dir, file), 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch (err) {
      if (!optional || err.code !== 'ENOENT') unreadable.push(file);
      return null;
    }
  }
  const settings = record('settings.json');
  const repo = settings?.repo ?? basename(dirname(dirname(dir))) + '/' + basename(dirname(dir));
  function ledger(text) {
    const parsed = parseLedger(text, { repo });
    if (parsed.refused || parsed.logProblem) throw new Error();
    return parsed.ledger;
  }
  const last = record('ledger.last.md', ledger);
  const latest = record('ledger.next.md', ledger, true) ?? last;
  if (latest && !unreadable.includes('ledger.next.md') && !latest.preserved?.length
    && latest.rows.every(r => ['merged', 'removed'].includes(r.status))) return null;
  const route = record('coordinator.json');
  const identity = record('coordinator-display.json', JSON.parse, !!route?.identity)?.identity ?? route?.identity;
  const lease = record('lease.json', JSON.parse, true);
  const binding = record('wake-binding.json', JSON.parse, true);
  const agent = identity?.agent ?? (binding ? 'codex' : null);
  const session = identity?.locator ?? identity?.label ?? null;
  const accounts = Array.isArray(settings?.accounts) ? settings.accounts.filter(a => typeof a?.dir === 'string') : [];
  const alias = poolAlias(identity, accounts); // #202 D3: as the Active coordinator line resolves it
  const conflicts = [];
  function compare(field, records) {
    const values = Object.fromEntries(Object.entries(records).filter(([, v]) => v != null));
    if (new Set(Object.values(values)).size > 1) conflicts.push({ field, values });
  }
  const active = /^Active coordinator: (\w+) · session (\S+)(?: · Claude account (\S+))?/.exec(last?.summary?.[0]);
  const summary = value => value && value !== 'unknown' ? value : null;
  const names = { 'coordinator.json': route?.coordinator, 'lease.json': lease?.coordinator, 'ledger.last.md': last?.header.coordinator };
  const aliases = { 'coordinator.json': route?.alias, 'lease.json': lease?.alias, 'ledger.last.md': last?.header.alias };
  const displayNames = { 'coordinator-display.json': session, 'ledger.last.md (Active coordinator)': summary(active?.[2]) };
  // Init keeps the batch locator for routing even when the session has its own label.
  const source = settings?.src?.kind === 'comment' ? settings.src.parent : settings?.src;
  const routeName = route?.coordinator ?? last?.header.coordinator ?? lease?.coordinator;
  // After config changes the abbreviation, the route still carries the original prefix.
  const abbr = settings?.sources?.abbr === 'config' ? /^([a-z0-9]+)-/i.exec(routeName)?.[1] : settings?.abbr;
  const initialLocator = abbr && ['issue', 'discussion'].includes(source?.kind) && coordinatorName({ abbr, src: source });
  const separateNames = agent !== 'claude' || (identity?.label && initialLocator && routeName === initialLocator);
  if (separateNames) compare('session', displayNames);
  else Object.assign(names, displayNames);
  if (agent === 'claude') {
    aliases['coordinator-display.json'] = alias ?? (settings && identity?.accountDir);
    if (active) aliases['ledger.last.md (Active coordinator)'] = summary(active[3]);
  }
  compare(separateNames ? 'locator' : 'session', names);
  compare(agent === 'claude' ? 'account' : 'preferred account', aliases);
  if (active) compare('agent', { 'coordinator-display.json': agent, 'ledger.last.md': summary(active[1].toLowerCase()) });
  const running = lease && !lease.holder && lease.host === hostname() && Number.isInteger(lease.pid) && lease.pid > 0 && pidAlive(lease.pid);
  return { dir, repo, source: settings?.src ? sourceUrl(repo, settings.src) : null, agent,
    ...(agent === 'claude' ? { session: session ?? ('locator' in identity || 'label' in identity ? null : route?.coordinator ?? null), account: publicName(alias) ?? (identity?.accountDir ? null : route?.alias) ?? null }
      : { threadId: binding?.threadId ?? null }),
    loop: running ? { state: 'running', pid: lease.pid } : { state: 'stopped' }, paused: settings?.paused ?? false, conflicts, unreadable };
}

export function coordinators(root) {
  return { batches: batchDirectories(root).sort().map(inspect).filter(Boolean) };
}

export function coordinatorsText({ batches }) {
  return batches.flatMap(b => {
    const fields = { dir: b.dir, repo: b.repo, source: b.source, agent: b.agent,
      ...(b.agent === 'claude' ? { session: b.session, account: b.account } : { thread: b.threadId }),
      loop: b.loop.state, ...(b.loop.pid && { pid: b.loop.pid }), paused: b.paused,
      ...(b.unreadable.length && { unreadable: b.unreadable }) };
    return [Object.entries(fields).map(([key, value]) => key + '=' + JSON.stringify(value)).join(' '),
      ...b.conflicts.map(c => '  ' + c.field + ' conflict ' + JSON.stringify(c.values))];
  }).join('\n');
}
