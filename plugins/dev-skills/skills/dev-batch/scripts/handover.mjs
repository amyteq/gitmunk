import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { coordinatorName, nextFreeName } from '../../../scripts/session.mjs';
import { chooseAccount, limitCooling, readSnapshot } from './accounts.mjs';
import { stageCompaction } from './config.mjs';
import { sourceUrl } from './facts.mjs';
import { appendedScope } from './prompts.mjs';
import * as sessions from './sessions.mjs';
import { read, recordRoute, saveDisplay } from './state.mjs';
import { publicAccount, publicName } from './summary.mjs';
import { invalidateWake, withLimitedWake } from './wake.mjs';

const HOUR = 3_600_000;

export function launchSuccessor({ dir, settings: s, route, display, agents, target, metered, cli, automatic = false }) {
  const first = coordinatorName(s);
  const current = route.coordinator ?? '';
  const suffix = current.slice(first.length);
  const k = current.startsWith(first) && /^\d*$/.test(suffix) ? Number(suffix || 1) : 0;
  const listed = new Set(Object.values(agents).filter(Array.isArray).flat().map(a => a.name));
  const name = nextFreeName(first, listed, k + 1);
  const compaction = stageCompaction(s, false);
  const launched = sessions.launch({ ...cli, cwd: s.cwd }, { name, model: s.model, effort: s.effort, compaction, mcp: 'inherit',
    scope: appendedScope({ settings: s, authorization: s.authorization, extra: s.extra, coordinator: true })
      + `\n\nFor this named handover, pass --coordinator claude --session-label ${name} to the takeover helper.`,
    prompt: `/dev-batch takeover src=${sourceUrl(s.repo, s.src)}` });
  if (launched.error) return launched;
  if (automatic && display.identity?.agent === 'claude') invalidateWake(dir);
  const identity = { agent: 'claude', locator: name, accountDir: resolve(target.dir) };
  const next = { alias: target.alias, coordinator: name, metered };
  recordRoute(dir, next);
  saveDisplay(dir, { identity, handedOver: true, refineOwner: display.refineOwner === 'coordinator' ? 'unknown' : display.refineOwner });
  const from = automatic ? (display.identity?.agent === 'codex' ? 'Codex' : publicName(route.alias))
    : publicAccount(display.identity, s.accounts);
  const line = `handover: ${from ?? 'unknown'} → ${publicAccount(identity, s.accounts) ?? 'unknown'}, coordinator ${name}${automatic ? ' (automatic)' : ''}`;
  return { name, id: launched.id, compaction, line, route: next };
}

function sourceWindow({ alias, account, now, st, cli, listed, accountStatus }) {
  if (!account) return null;
  const auth = accountStatus(alias, true);
  if (auth.metered) return null;
  if (st.cooling[alias] > now) return st.cooling[alias];
  if (listed?.id && listed.state === 'blocked' && auth.loggedIn) {
    const until = limitCooling(sessions.logs(cli(alias), listed.id), now);
    if (until) {
      st.cooling[alias] = until;
      return until;
    }
  }
  const s = readSnapshot(account.dir, now);
  if (!s) return null;
  return Math.max(0, ...[['five', 'fiveResetsAt'], ['seven', 'sevenResetsAt']]
    .filter(([w, reset]) => s[w] === 100 && s[reset] > now).map(([, reset]) => s[reset]));
}

function targetChoice({ settings: s, now, st, accountStatus }, sourceAlias) {
  const snapshots = Object.create(null);
  const accounts = [];
  for (const a of s.accounts) {
    if (a.alias === sourceAlias) continue;
    const auth = accountStatus(a.alias, true);
    if (!auth.loggedIn || auth.metered) continue;
    const reading = readSnapshot(a.dir, now);
    if (st.cooling[a.alias] > now || (reading?.five != null && reading.seven != null)) {
      snapshots[a.alias] = reading;
      accounts.push({ ...a, ...auth });
    }
  }
  return chooseAccount({ accounts, snapshots, cooling: new Map(Object.entries(st.cooling)), usageCap: s.usage_cap, now });
}

function stopRetired({ settings, route, display, cli, ev }, state, current, seen = new Set(), real = (dir) => { try { return realpathSync(dir); } catch { return dir; } }) {
  state.retired = state.retired.filter(old => {
    if (!settings.accounts.some(a => a.alias === old.alias && a.dir === old.dir)) return false;
    if (current.coordinator === old.name && real((current === route && display.identity?.accountDir) || settings.accounts.find(a => a.alias === current.alias)?.dir || old.dir) === real(old.dir)) return false; // #203: never the selected coordinator: its name in the directory this tick launched it in, else the one its display records, else its alias's, else old's (D4), compared as physical directories (F033)
    // The old session can resume while the successor is starting.
    const account = cli(old.alias);
    const listing = sessions.listAgents(account);
    if (!Array.isArray(listing)) return false;
    const named = listing.filter(a => a.name === old.name && sessions.inCheckout(settings.cwd, a));
    if (named.length !== 1 || named[0].id !== old.id || !named[0].state
      || (old.sessionId && old.sessionId !== named[0].sessionId) || seen.size === seen.add(`${real(old.dir)}\n${old.id}`).size) return false; // #203: a session saved twice, by its physical directory and CLI ID, is stopped once, and one receipt stays while it works or after a failed stop (F035)
    if (named[0].state === 'working' || !sessions.stop(account, old.id)) return true;
    ev({ type: 'coordinator-stopped', account: old.alias, session: old.name, detail: 'stopped after automatic handover' });
    return false;
  });
}

// Called after limited workers have updated cooling, before worker dispatch. A Codex signal
// belongs to the registered thread and is consumed under the wake lock only on a successful launch.
export function automaticHandover(ctx) {
  const { dir, settings, route, display, agents, accountStatus, cli, now, st, ev } = ctx;
  const claude = display.identity?.agent === 'claude';
  const alias = claude ? route.alias : null;
  const account = settings.accounts.find(a => a.alias === alias);
  const name = display.identity?.locator ?? display.identity?.label;
  const sameAccount = !display.identity?.accountDir || display.identity.accountDir === account?.dir;
  const named = account && name && sameAccount && agents[alias]?.filter(a => a.name === name && sessions.inCheckout(settings.cwd, a));
  const listed = named?.length === 1 ? named[0] : null;
  let current = route;
  const own = claude && sameAccount && !!display.identity.accountDir; // #203: only a recorded directory gets the same-account rule (D13); an identity without one takes develop's path alone
  const pending = st.failover?.retry?.until ? st.failover.retry : null, selection = display.selection ?? ''; // a retry belongs to the selection that deferred it, '' when the display records none (D14), while the pool gives the display's directory under the route alias (D13); otherwise it is canceled, and its window stays suppressed until its end
  const retry = own && (pending?.selection ?? selection) === selection ? pending : null;
  if (pending && (!sameAccount || (pending.selection ?? selection) !== selection)) { st.failover.windows[pending.source] = pending.until; delete st.failover.retry; if (claude && !sameAccount) ev(null, `coordinator handover: no restart of coordinator ${name ?? 'unknown'} after ${new Date(pending.until).toISOString()}, its account is no longer the pool's ${publicName(alias) ?? 'unknown'}`); }

  function transfer(source, windowEnd, until, fixed) {
    const state = st.failover ??= { windows: {}, retired: [] };
    const kept = until && { until, selection }; // a Claude retry keeps its window's end and selection; one written before #203 takes the end of a window it sees (D10)
    if (kept && state.retry?.source === source && !state.retry.until) Object.assign(state.retry, kept, { at: Math.min(state.retry.at, until) });
    if (state.windows[source] > now || (state.retry?.source === source && state.retry.at > now)) return false;
    const failures = state.retry?.source === source ? state.retry.failures : 0;
    const choice = fixed || targetChoice(ctx, alias);
    if (!choice.alias) {
      const at = until && settings.accounts.length === 1 ? until : Math.min(choice.waitUntil ?? now + HOUR, until || Infinity);
      const detail = fixed ? `coordinator handover: limit now ends ${new Date(until).toISOString()}, the coordinator's account cannot be checked now` : `coordinator handover: no eligible Claude account, retry at ${new Date(at).toISOString()}${until > at ? `, limit ends ${new Date(until).toISOString()}` : ''}`;
      state.retry = { source, at, failures, ...kept };
      ev({ type: 'coordinator-failover-deferred', detail }, detail);
      return false;
    }
    const target = settings.accounts.find(a => a.alias === choice.alias);
    if (state.retry?.until < until) { const detail = `coordinator handover: limit now ends ${new Date(until).toISOString()}, trying ${publicName(target.alias) ?? 'unknown'}`; ev({ type: 'coordinator-failover-deferred', detail }, detail); } // D9's later end, once whatever the launch's outcome
    if (retry && !ctx.lineOk) return void Object.assign(retry, kept); // #203: no launch from a retry this version wrote while the authorization line does not match; it stays due, a later end recorded once
    const launch = launchSuccessor({ dir, settings, route, display, agents, target, metered: false, cli: cli(target.alias), automatic: true });
    if (launch.error) {
      state.retry = { source, failures: failures + 1, at: Math.min(now + Math.min(5 * 2 ** failures, 60) * 60_000, until > now ? until : Infinity), ...kept };
      const line = `coordinator handover to ${publicName(target.alias) ?? 'unknown'} failed, retry at ${new Date(state.retry.at).toISOString()}`;
      ev({ type: 'coordinator-launch-failed', account: target.alias, detail: launch.error }, line);
      return false;
    }
    current = launch.route;
    if (windowEnd) state.windows = { ...state.windows, [source]: windowEnd };
    delete state.retry;
    if (listed?.id) state.retired.push({ alias, dir: account.dir, name, id: listed.id, sessionId: listed.sessionId });
    ev({ type: 'coordinator-handover', account: target.alias, session: launch.name, detail: launch.line }, launch.line);
    return true;
  }

  function resume({ until }) { // #203: once a deferred retry's window has ended, restart the coordinator in its own account unless its transcript has an entry since then; unreadable activity or an ineligible account is left to the owner
    let text = null;
    try { const path = listed?.sessionId && sessions.transcriptPath(account.dir, listed.sessionId); if (path) text = read(path); } catch { /* an unreadable `projects` directory */ }
    const idle = text !== null && !text.split('\n').some(line => { try { return Date.parse(JSON.parse(line).timestamp) >= until; } catch { return false; } });
    const { loggedIn, metered, authMethod } = accountStatus(alias, true);
    if (idle && loggedIn && !metered && authMethod !== 'api_key') return transfer(account.dir, null, until, { alias });
    delete st.failover.retry;
    if (idle || text === null) ev(null, `coordinator handover: no restart of coordinator ${name ?? 'unknown'} after ${new Date(until).toISOString()}, ${idle ? 'its account is not a logged-in Claude subscription' : 'its activity could not be read'}`);
  }

  if (claude && sameAccount) { // D15: develop's detection decides a transfer before the end, and its result is the suppression a success stores. D9: a retry's end is the latest of cooling, a blocked coordinator's log, read behind live cooling too, and the snapshot, read whatever the login state; once recorded, only the snapshot moves it (a stale "resets 2pm" reads as tomorrow).
    const full = sourceWindow({ alias, account, now, st: { cooling: {} }, accountStatus: () => ({}) });
    const log = own && !retry && st.cooling[alias] > now && sourceWindow({ alias, account, now, st: { cooling: {} }, cli, listed, accountStatus });
    const win = (!retry || Math.max(retry.until, full) > now) && sourceWindow({ alias, account, now, st, cli, listed, accountStatus });
    const until = retry ? Math.max(retry.until, full) : Math.max(win, full, log);
    if (retry?.until < until) retry.at = now; // D6: a later full window comes before the transcript, whatever it shows; the pool is checked now (only the end is recorded without a transfer window) and the retry keeps the new end
    if ((win || retry?.until < until) && until > now) transfer(account.dir, win, own && until, !win && { waitUntil: now });
    else if (until <= now && retry?.at <= now) resume(retry);
  } else if (display.identity?.agent === 'codex') {
    withLimitedWake(dir, (binding) => transfer(binding.threadId, null));
  }
  if (st.failover?.retired.length) stopRetired(ctx, st.failover, current);
  return current;
}
