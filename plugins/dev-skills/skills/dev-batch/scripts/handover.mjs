import { isAbsolute, resolve } from 'node:path';
import { coordinatorName, nextFreeName } from '../../../scripts/session.mjs';
import { chooseAccount, readSnapshot, saturatedUntil } from './accounts.mjs';
import { stageCompaction } from './config.mjs';
import { sourceUrl } from './facts.mjs';
import { appendedScope } from './prompts.mjs';
import * as sessions from './sessions.mjs';
import { recordRoute, saveDisplay } from './state.mjs';
import { coordinatorOptions, publicAccount, publicLocator, publicName } from './summary.mjs';
import { invalidateWake, withLimitedWake } from './wake.mjs';

const HOUR = 3_600_000;
const nextLaunchAttempt = (now, failures) => now + Math.min(5 * 2 ** failures, 60) * 60_000;

export function launchSuccessor({ dir, settings: s, route, display, agents, target, metered, cli, automatic = false }) {
  const first = coordinatorName(s);
  const current = route.coordinator ?? '';
  const suffix = current.slice(first.length);
  const k = current.startsWith(first) && /^\d*$/.test(suffix) ? Number(suffix || 1) : 0;
  const listed = new Set(Object.values(agents).filter(Array.isArray).flat().map(a => a.name));
  const name = nextFreeName(first, listed, k + 1);
  const compaction = stageCompaction(s, false);
  const options = { model: s.model, effort: s.effort };
  const launched = sessions.launch({ ...cli, cwd: s.cwd }, { name, ...options, compaction, mcp: 'inherit',
    scope: appendedScope({ settings: s, authorization: s.authorization, extra: s.extra, coordinator: true })
      + `\n\nFor this named handover, pass --coordinator claude --session-label ${name} to the takeover helper.`,
    prompt: `/dev-batch takeover src=${sourceUrl(s.repo, s.src)}` });
  if (launched.error) return launched;
  if (automatic && display.identity?.agent === 'claude') invalidateWake(dir);
  const identity = { agent: 'claude', locator: name, accountDir: resolve(target.dir), launch: { id: launched.id, ...coordinatorOptions(options) } };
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
    const until = sessions.blockedUntil(cli(alias), listed, now);
    if (until > now) {
      st.cooling[alias] = until;
      return until;
    }
  }
  return saturatedUntil(account.dir, now);
}

function retryAfterReset(ctx, retry, alias, listed) {
  const { agents, accountStatus, settings, st, ev } = ctx;
  const session = publicLocator(retry.name, settings.src) ?? 'unknown';
  const reset = new Date(retry.windowEnd).toISOString();
  function clear(reason) {
    delete st.failover.retry;
    if (reason) ev(null, `coordinator ${session} after the limit reset at ${reset}: ${reason}`);
  }
  if (agents[alias]) {
    const auth = accountStatus(alias, true);
    if (!auth.loggedIn || auth.metered) return clear('the account cannot resume the coordinator');
  }
  const unreadable = 'coordinator activity could not be read';
  if (!listed || (retry.sessionId && (retry.sessionId !== listed.sessionId || retry.id !== listed.id))) return clear(unreadable);
  const resumed = retry.resumedAt != null;
  if (resumed && listed.state === 'working') return;
  const active = sessions.activeSince(retry.source, listed, retry.resumedAt ?? retry.windowEnd, resumed);
  if (active === null) return clear(unreadable);
  if (active) return clear();

  if (!retry.sessionId) {
    ev({ type: 'coordinator-reset', account: alias, session, detail: { selection: retry.selection, reset }, judgment: true },
      `coordinator ${session} usage limit reset at ${reset}`);
    retry.sessionId = listed.sessionId;
    retry.id = listed.id;
  }
  resumeCoordinator(ctx, retry, alias, listed);
}

function errorKind(entry) {
  const { apiError, apiErrorStatus: status } = entry;
  if (entry.type !== 'assistant' || entry.isApiErrorMessage !== true
    || entry.error === 'rate_limit' || apiError === 'usage_limit_reached' || status === 429) return null;
  if (apiError === 'connection_failed' || apiError === 'stream_idle_timeout') return apiError;
  return Number.isInteger(status) && status >= 500 && status <= 599 ? String(status) : null;
}

// A selection change or a usage window supersedes the episode. Do not rediscover
// its last error on the next tick if the transcript has not moved.
function cancelErrorRetry(state) {
  if (!state?.errorRetry) return;
  state.lastErrorKey = state.errorRetry.key;
  delete state.errorRetry;
}

function retryAfterError(ctx, account, listed) {
  const state = ctx.st.failover;
  let retry = state?.errorRetry;
  const stoppedByLoop = listed?.state === 'stopped' && retry?.stopped;
  if (!stoppedByLoop && !['idle', 'done', 'blocked'].includes(listed?.state)) return;
  if (typeof listed.id !== 'string' || !/^[a-f0-9]{8}$/.test(listed.id)) return;
  const auth = ctx.accountStatus(account.alias, true);
  if (!auth.loggedIn || auth.metered) return;
  const entry = sessions.lastMainEntry(account.dir, listed.sessionId);
  if (!entry) return;
  const kind = errorKind(entry);
  if (retry?.awaitingTurn) {
    // A lone resume prompt is a failed turn. Other replies end this episode.
    if (!kind && entry.type !== 'user') {
      delete state.errorRetry;
      return;
    }
    retry.kind = kind ?? retry.kind;
    retry.key = entry.key;
  } else if (retry && retry.key !== entry.key) {
    // Owner activity ends the backoff. A fresh error cannot inherit the previous stop.
    delete state.errorRetry;
    if (stoppedByLoop) return;
    retry = null;
  }
  if (!retry) {
    if (!kind || state?.lastErrorKey === entry.key) return;
    retry = { source: account.dir, name: listed.name, selection: ctx.display.selection,
      sessionId: listed.sessionId, id: listed.id, kind, key: entry.key };
  }
  resumeCoordinator(ctx, retry, account.alias, listed);
}

function resumeCoordinator(ctx, retry, alias, listed) {
  const { cli, now, settings, st, ev } = ctx;
  const session = publicLocator(retry.name, settings.src) ?? 'unknown';
  const reset = retry.windowEnd != null;
  const resetAt = reset && new Date(retry.windowEnd).toISOString();
  const trigger = reset ? `the limit reset at ${resetAt}` : `API error ${retry.kind}`;
  const detail = `coordinator ${session} after ${trigger}`;
  const reason = reset ? `the usage limit reset at ${resetAt}` : trigger;
  const message = `The dev-batch loop resumed this session after ${reason}. Check delivered/ and the ledger rows for unfinished judgments, then re-arm your background wait.`;
  const deadline = (retry.firstFailureAt ?? now) + 6 * HOUR;

  function failed(cause) {
    // The successor launch count (failures) is independent, including on older saved retries.
    const resumeFailures = (retry.resumeFailures ?? 0) + 1;
    const at = now + Math.min(5 * resumeFailures, 20) * 60_000;
    const final = at > deadline;
    if (final) {
      // A reset turn can itself have ended in a qualifying API error.
      st.failover.lastErrorKey = reset ? sessions.lastMainEntry(retry.source, listed.sessionId)?.key : retry.key;
      delete st.failover[reset ? 'retry' : 'errorRetry'];
    } else {
      retry.firstFailureAt ??= now;
      Object.assign(retry, { resumeFailures, at, awaitingTurn: false });
    }
    const next = final ? `no further resume in this ${reset ? 'window' : 'episode'}` : `retry at ${new Date(at).toISOString()}`;
    const line = `${cause} for ${detail}, ${next}`;
    ev({ type: 'coordinator-resume-failed', account: alias, session, detail: line }, line);
  }

  if (!retry.awaitingTurn && now < retry.at) return;
  // The reset path classifies a completed turn before checking whether another stop is safe.
  if (reset && retry.awaitingTurn) return failed('resumed turn failed');
  const safe = sessions.canStopCoordinator(retry.source, listed.sessionId, ctx.dir, ctx.procRoot);
  if (!safe) {
    if (reset) {
      delete st.failover.retry;
      if (safe === null) ev(null, `${detail}: coordinator activity could not be read`);
    }
    return;
  }
  if (!reset) {
    const state = st.failover ??= { windows: {}, retired: [] };
    state.errorRetry = retry;
    if (retry.awaitingTurn) return failed('resumed turn failed');
  }
  if (now > deadline) return failed('resume deadline passed');
  const accountCli = { ...cli(alias), cwd: settings.cwd };
  // The stop can remove the live record before the process exits. Resuming then starts a copy.
  const stopped = sessions.stop(accountCli, listed.id);
  if (stopped && !reset) retry.stopped = true;
  if (stopped && (safe.pid === null || sessions.waitForExit(safe.pid, ctx.resumeWait))
    && sessions.resume(accountCli, listed, message)) {
    delete retry.stopped;
    Object.assign(retry, { resumedAt: now, awaitingTurn: true, failures: 0 });
    const line = `resumed ${detail}`;
    ev({ type: 'coordinator-resumed', account: alias, session, detail: line }, line);
    return;
  }
  failed('resume failed');
}

function targetChoice({ settings: s, now, st, accountStatus, failedWorkers }, sourceAlias) {
  const snapshots = Object.create(null);
  const accounts = [];
  for (const a of s.accounts) {
    if (a.alias === sourceAlias || failedWorkers.has(a.alias)) continue;
    const auth = accountStatus(a.alias, true);
    if (!auth.loggedIn || auth.metered) continue;
    const reading = readSnapshot(a.dir, now);
    if (st.cooling[a.alias] > now || (reading?.five != null && reading.seven != null)) {
      snapshots[a.alias] = reading;
      accounts.push({ ...a, ...auth });
    }
  }
  return chooseAccount({ accounts, snapshots, cooling: new Map(Object.entries(st.cooling)), usageCap: s.usage_cap, order: s.account_order, now });
}

function stopRetired({ settings, cli, ev }, state, current) {
  state.retired = state.retired.filter(old => {
    if (!settings.accounts.some(a => a.alias === old.alias && a.dir === old.dir)) return false;
    if (current.alias === old.alias && current.coordinator === old.name) return false;
    // The old session can resume while the successor is starting.
    const account = cli(old.alias);
    const listing = sessions.listAgents(account);
    if (!Array.isArray(listing)) return false;
    const named = listing.filter(a => a.name === old.name && sessions.inCheckout(settings.cwd, a));
    if (named.length !== 1 || named[0].id !== old.id || !named[0].state
      || (old.sessionId && old.sessionId !== named[0].sessionId)) return false;
    if (named[0].state === 'working' || !sessions.stop(account, old.id)) return true;
    ev({ type: 'coordinator-stopped', account: old.alias, session: old.name, detail: 'stopped after automatic handover' });
    return false;
  });
}

// Called after limited workers have updated cooling, before worker dispatch. A Codex signal
// belongs to the registered thread and is consumed under the wake lock only on a successful launch.
export function automaticHandover(ctx) {
  const { dir, settings, route, display, agents, accountStatus, cli, now, st, ev } = ctx;
  const failover = settings.coordinator_failover === 'on';
  const claude = display.identity?.agent === 'claude';
  const alias = claude ? route.alias : null;
  const account = settings.accounts.find(a => a.alias === alias);
  const name = display.identity?.locator ?? display.identity?.label;
  const sameAccount = !display.identity?.accountDir || display.identity.accountDir === account?.dir;
  const named = name && sameAccount && agents[alias]?.filter(a => a.name === name && sessions.inCheckout(settings.cwd, a));
  const listed = named?.length === 1 ? named[0] : null;
  const resumable = claude && !!account && display.identity.accountDir === account.dir && typeof name === 'string' && !!name && name !== 'unknown';
  const unknownCheckout = agents[alias]?.some(a => a.name === name && (typeof a.cwd !== 'string' || !isAbsolute(a.cwd)));
  const errorRetry = st.failover?.errorRetry;
  const replaced = errorRetry && (!resumable || errorRetry.source !== account.dir || errorRetry.name !== name
    || errorRetry.selection !== display.selection || (listed && (listed.sessionId !== errorRetry.sessionId || listed.id !== errorRetry.id)));
  if (replaced) cancelErrorRetry(st.failover);
  const pending = st.failover?.retry;
  if (pending?.windowEnd && (!resumable || pending.source !== account.dir || pending.name !== name || pending.selection !== display.selection)) {
    // A takeover during the same window must not bind the canceled retry to its new selection.
    if (pending.windowEnd > now) st.failover.windows[pending.source] = pending.windowEnd;
    delete st.failover.retry;
  }
  const retry = st.failover?.retry;
  let current = route;

  function transfer(source, windowEnd) {
    const state = st.failover ??= { windows: {}, retired: [] };
    if (state.windows[source] > now) return false;
    const previous = state.retry?.source === source ? state.retry : null;
    if (previous?.at > now && !(failover && previous.resetOnly && now < previous.windowEnd)) return false;
    if (resumable && previous && !ctx.lineOk) return false;
    const failures = previous?.failures ?? 0;
    const window = resumable ? { windowEnd, name, selection: display.selection } : {};
    if (!failover) {
      state.retry = { source, ...window, at: windowEnd, failures, resetOnly: true };
      return false;
    }
    const choice = targetChoice(ctx, alias);
    if (!choice.alias) {
      let retry = { source, at: choice.waitUntil ?? now + HOUR, failures };
      if (resumable) {
        const at = settings.accounts.length === 1 ? windowEnd : Math.min(retry.at, windowEnd);
        retry = { ...retry, at, ...window };
      }
      state.retry = retry;
      const detail = `coordinator handover: no eligible Claude account, retry at ${new Date(retry.at).toISOString()}`;
      ev({ type: 'coordinator-failover-deferred', detail }, detail);
      return false;
    }
    const target = settings.accounts.find(a => a.alias === choice.alias);
    const launch = launchSuccessor({ dir, settings, route, display, agents, target, metered: false, cli: cli(target.alias), automatic: true });
    if (launch.error) {
      state.retry = { ...window, source, failures: failures + 1, at: Math.min(nextLaunchAttempt(now, failures), window.windowEnd ?? Infinity) };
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

  if (retry?.windowEnd != null && now >= retry.windowEnd) {
    if (ctx.lineOk && (now >= retry.at || retry.resumedAt != null)) {
      // Finish observing a confirmed turn even if it has already hit a new limit.
      const later = retry.awaitingTurn ? 0 : Math.max(st.cooling[alias] ?? 0, saturatedUntil(retry.source, now));
      if (later > now) transfer(account.dir, later);
      else retryAfterReset(ctx, retry, alias, unknownCheckout ? null : listed);
    }
  } else if (claude && (failover || resumable)) {
    const until = sourceWindow({ alias, account, now, st, cli, listed, accountStatus });
    if (until) {
      cancelErrorRetry(st.failover);
      transfer(account.dir, until);
    } else if (resumable && ctx.lineOk && !pending?.windowEnd && !replaced && !unknownCheckout) {
      retryAfterError(ctx, account, listed);
    }
  } else if (failover && display.identity?.agent === 'codex') {
    withLimitedWake(dir, (binding) => transfer(binding.threadId, null));
  }
  if (failover && st.failover?.retired.length) stopRetired(ctx, st.failover, current);
  return current;
}
