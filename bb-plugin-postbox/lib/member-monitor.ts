import type { BbPluginApi, PluginTurnFailedEvent } from '@get-bb/plugin-sdk';
import type { MemberFailureCause } from '../../src/domain/crew-input';
import type { MemberMonitor } from '../../src/services/member-health';
import { readUntilAbort } from './engine-service';

type ErrorInfo = PluginTurnFailedEvent['errorInfo'];
type Row = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>[number];

// Only the classification crosses into the engine. Provider messages may contain private data.
export function classifyFailure(info: ErrorInfo, message: string): MemberFailureCause {
  const text = `${info?.providerCode ?? ''} ${message.slice(0, 4096)}`.replace(/[_-]/g, ' ');
  if (
    info?.category === 'billing' ||
    info?.category === 'budget-exceeded' ||
    /insufficient quota|(?:monthly|third party|spend|credit|billing).{0,100}(?:allowance|quota|limit|exhausted)|(?:exhausted|used up|exceeded).{0,100}(?:monthly|allowance|credits)|(?:quota|allowance) (?:is )?exhausted/i.test(
      text,
    )
  )
    return 'quota_exhausted';
  if (
    info?.category === 'rate-limit' ||
    info?.httpStatusCode === 429 ||
    /\b429\b|rate limit|too many requests/i.test(text)
  )
    return 'throttled';
  if (
    ['overloaded', 'connection-failed', 'stream-disconnected'].includes(info?.category ?? '') ||
    (info?.httpStatusCode ?? 0) >= 500
  )
    return 'provider_unavailable';
  return 'turn_failed';
}

// Events are hints, not authority. Re-read the current terminal boundary, never an old
// provider/error by itself (including an in-turn retry or a nested agent failure).
function terminal(rows: Row[], hint?: PluginTurnFailedEvent) {
  const latest = rows.find((row) => row.type !== 'provider/error');
  if (!latest) return;
  if (latest.type === 'client/turn/rejected') {
    const { message, reason, requestId } = latest.data;
    return {
      seq: latest.seq,
      requestId,
      cause: classifyFailure(
        hint?.requestId === requestId ? hint.errorInfo : null,
        `${reason} ${message}`,
      ),
    };
  }
  if (latest.type !== 'turn/completed') return;
  const { seq, scope } = latest;
  if (latest.data.status === 'completed') return { seq };
  if (latest.data.status !== 'failed') return;
  const matched = scope.kind === 'turn' && hint?.turnId === scope.turnId ? hint : undefined;
  const prior = rows.filter((row) => row.seq < seq);
  const boundary = prior.find((row) => row.type !== 'provider/error');
  const error = prior.find(
    (row) =>
      row.type === 'provider/error' &&
      !row.data.willRetry &&
      (!boundary || row.seq > boundary.seq) &&
      (row.scope.kind === 'thread' || (scope.kind === 'turn' && row.scope.turnId === scope.turnId)),
  );
  const provider = error?.type === 'provider/error' ? error.data : undefined;
  const request = prior.find((row) => row.type !== 'provider/error' && row.type !== 'turn/started');
  const requestId =
    matched?.requestId ??
    (request?.type === 'client/turn/requested' && request.data.target?.kind !== 'steer'
      ? request.data.requestId
      : undefined);
  return {
    seq,
    requestId,
    cause: classifyFailure(
      provider?.errorInfo ?? matched?.errorInfo ?? null,
      `${provider?.message ?? ''} ${provider?.detail ?? ''} ${latest.data.error?.message ?? ''}`,
    ),
  };
}

/** Register listeners once at plugin load; each embedded service epoch owns its own scan. */
export function createMemberMonitor(bb: BbPluginApi) {
  let notify: ((threadId: string, hint?: PluginTurnFailedEvent) => void) | undefined;
  bb.events.on('turn.failed', (event) => notify?.(event.threadId, event));
  bb.events.on('thread.failed', ({ thread }) => notify?.(thread.id));
  bb.events.on('thread.idle', ({ thread }) => notify?.(thread.id));

  return (health: MemberMonitor, signal: AbortSignal) => {
    const threads = bb.sdk.threads;
    const pending = new Map<string, PluginTurnFailedEvent | undefined>();
    const busy = new Set<string>();
    let cursor = '';
    let stopped = false;
    let scanning = false;
    const lifetime = new AbortController();
    const deadline = () => AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(5000)]);
    async function check(threadId: string, hint?: PluginTurnFailedEvent) {
      const target = health.lookup(threadId);
      if (!target) return;
      const signal = deadline();
      const thread = await readUntilAbort(threads.get({ threadId, signal }), signal);
      if (
        thread.id !== threadId ||
        thread.archivedAt !== null ||
        thread.projectId !== target.run.workingContext.bbProject
      )
        return;
      if (thread.status !== 'error' && !(target.blocked && thread.status === 'idle')) return;
      const rows = await readUntilAbort(
        threads.events.list({
          threadId,
          signal,
          order: 'desc',
          limit: '12',
          types: [
            'turn/completed',
            'turn/started',
            'provider/error',
            'client/turn/rejected',
            'client/turn/requested',
          ],
        }),
        signal,
      );
      const observation = terminal(
        rows.filter((row) => row.threadId === threadId).sort((a, b) => b.seq - a.seq),
        hint,
      );
      if (!observation || !!observation.cause !== (thread.status === 'error')) return;
      signal.throwIfAborted();
      const ref = { projectId: thread.projectId, threadId, seq: observation.seq };
      health.observe(
        observation.cause ? { ...ref, ...observation, queued: thread.queuedMessageCount > 0 } : ref,
      );
    }
    function pump() {
      if (stopped || signal.aborted) return;
      for (const [id, hint] of pending) {
        if (busy.size >= 6) break;
        if (busy.has(id)) continue;
        busy.add(id);
        pending.delete(id);
        void check(id, hint)
          .catch(() => {
            /* The next bounded scan retries lost reads. */
          })
          .finally(() => {
            busy.delete(id);
            pump();
          });
      }
    }
    function enqueue(id: string, hint?: PluginTurnFailedEvent) {
      if (stopped || signal.aborted || pending.size >= 256 || !health.lookup(id)) return;
      pending.set(id, hint ?? pending.get(id));
      pump();
    }
    async function scan() {
      if (scanning || stopped || signal.aborted) return;
      scanning = true;
      try {
        const page = health.page(cursor, 32);
        cursor = page.length === 32 ? page.at(-1)! : '';
        const threadIds = page.filter((id) => health.lookup(id));
        if (!threadIds.length) return;
        const readSignal = deadline();
        const list = await readUntilAbort(
          threads.list({ threadIds, includeHidden: true, limit: 32, signal: readSignal }),
          readSignal,
        );
        for (const thread of list) {
          if (
            threadIds.includes(thread.id) &&
            (thread.status === 'error' || health.lookup(thread.id)?.blocked)
          )
            enqueue(thread.id);
        }
      } catch {
        /* A missing host must not stop other pages. */
      } finally {
        scanning = false;
      }
    }
    notify = enqueue;
    health.onBound(check);
    const timer = setInterval(() => void scan(), 15_000);
    timer.unref();
    void scan();
    return () => {
      stopped = true;
      clearInterval(timer);
      lifetime.abort();
      health.onBound(undefined);
      pending.clear();
      if (notify === enqueue) notify = undefined;
    };
  };
}
