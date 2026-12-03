import { randomBytes } from 'node:crypto';
import { InputError, isInputId } from '../contracts/crew-input';
import type { InputAudience, NativeOperation } from '../domain/crew-input';
import type { Clock } from '../domain/clock';
import { supervisorOriginKey, type SupervisorOrigin } from '../domain/supervision';
import { DEFAULT_TENANT, type Caller, type CrewMember } from '../domain/types';
import type { Store } from '../store/store';
import type { NativeSupervisorContext, SupervisorBridge } from './supervisor-proof';

export type AdoptionCheck = (scope: {
  tenantId: string;
  runId: string;
  threadId: string;
  projectId: string;
}) => boolean;
export type NativeRegistration = { actorId: string; proof: string; runId?: string; close(): void };
export type RegisterNativeInput = (
  context: NativeSupervisorContext,
  audience: InputAudience,
  operation: NativeOperation,
) => NativeRegistration;
export type NativeOutputScope = {
  operation: 'plan' | 'outcome' | 'review';
  taskId?: string;
  hasContinuation: boolean;
};
export type ResolveConventionalOutput = (
  context: NativeSupervisorContext,
  scope: NativeOutputScope,
) => { actorId: string; runId: string } | undefined;
export type InputPrincipal = SupervisorOrigin & { audience: InputAudience; restricted: boolean };

export type HostThreadSnapshot = {
  id: string;
  title?: string | null;
  titleFallback?: string | null;
  crewManaged?: boolean;
};

/**
 * Identify BB threads spawned for Postbox crew members across initial spawn
 * titles, built-in role prompt fallbacks, and organizer-managed metadata.
 */
export function isPostboxCrewThreadMarker(thread: {
  title?: string | null;
  titleFallback?: string | null;
  crewManaged?: boolean;
}): boolean {
  if (thread.crewManaged) return true;
  const title = (thread.title ?? '').trim();
  if (/^postbox\s+[A-Za-z0-9_.:-]+\s+[A-Za-z0-9_.:-]+$/i.test(title)) return true;
  const fallback = (thread.titleFallback ?? '').trimStart();
  return /^You are part of (?:a )?Postbox crew\b/.test(fallback);
}

export interface NativeInputBridge extends SupervisorBridge {
  nativeInput: true;
  authorize(
    caller: Caller,
    proof: string | undefined,
    audience: InputAudience,
    operation: NativeOperation,
  ): InputPrincipal;
  signal(caller: Caller, proof: string, operation: NativeOperation): AbortSignal;
  adoptionGranted: AdoptionCheck;
  identifiedMember(context: NativeSupervisorContext): CrewMember;
}

const deny = () => new InputError('FORBIDDEN');
export const pendingIdentity = (store: Store) =>
  store.listInput('identity', {
    tenantId: DEFAULT_TENANT,
    index: 'unresolved',
    limit: 1,
  })[0];

/** A routing alias materialized later does not change the date of an original binding. */
export function hasPriorInputBinding(store: Store, origin: SupervisorOrigin, runId?: string) {
  const index = supervisorOriginKey(origin);
  const pending = pendingIdentity(store);
  const entries = store.listInput('binding', {
    tenantId: origin.tenantId,
    runId,
    index,
    through: pending ? pending.sequence - 1 : undefined,
    limit: 1,
  });
  if (entries.length) return true;

  return store.listSupervisionRecords(origin.tenantId, { origin }).some((row) => {
    if (row.kind !== 'origin' || (runId && row.runId !== runId)) return false;
    const overlay = store.input('binding', origin.tenantId, row.runId, 'owner')?.value;
    return (
      !overlay ||
      (overlay.type === 'original' &&
        !overlay.native &&
        supervisorOriginKey(overlay.origin) === index)
    );
  });
}

export function createInputAuthority(
  store: Store,
  clock: Clock,
  wake: SupervisorBridge['wake'],
  adoptionGranted: AdoptionCheck = () => false,
) {
  const registrations = new Map<
    string,
    {
      origin: SupervisorOrigin;
      audience: InputAudience;
      operation: NativeOperation;
      signal: AbortSignal;
      deadline: number;
      close: () => void;
    }
  >();
  let closed = false;

  function requireContext(context: NativeSupervisorContext) {
    if (
      closed ||
      !context.signal ||
      context.signal.aborted ||
      !isInputId(context.threadId) ||
      !isInputId(context.projectId)
    )
      throw deny();
  }

  function identifiedMember(context: NativeSupervisorContext): CrewMember {
    requireContext(context);
    const tenantId = DEFAULT_TENANT;
    const { threadId, projectId } = context;
    const mapped = store.getUniqueCrewMemberByThreadId(tenantId, threadId);
    if (!mapped || !['active', 'spawning'].includes(mapped.state)) throw deny();

    const indexed = store.input('thread', tenantId, '', threadId)?.value;
    const identity = store.input('identity', tenantId, mapped.crewRunId, mapped.id)?.value;
    const run = store.getCrewRun(tenantId, mapped.crewRunId);
    if (
      (indexed && (indexed.quarantined || indexed.owner || indexed.memberId !== mapped.id)) ||
      (identity && (identity.state !== 'settled' || identity.threadId !== threadId)) ||
      store.hasSupervisionThread(tenantId, threadId) ||
      store
        .listInput('identity', { tenantId, index: 'unresolved' })
        .some(({ value }) => value.threadId === threadId) ||
      !run ||
      run.workingContext.bbProject !== projectId ||
      ['done', 'stopped', 'failed'].includes(run.state)
    )
      throw deny();
    return mapped;
  }

  function identity(context: NativeSupervisorContext, audience: InputAudience): SupervisorOrigin {
    requireContext(context);
    const tenantId = DEFAULT_TENANT;
    const indexed = store.input('thread', tenantId, '', context.threadId)?.value;
    if (audience === 'member') {
      const mapped = identifiedMember(context);
      if (!store.attributableCrewIdentity || !indexed) throw deny();
      return {
        tenantId,
        actorId: mapped.id,
        threadId: context.threadId,
        projectId: context.projectId,
      };
    }
    const mapped = store.getCrewMemberByThreadId(tenantId, context.threadId);
    if (mapped || indexed?.memberId || (indexed?.quarantined && !indexed.owner)) throw deny();
    return {
      tenantId,
      actorId: `postbox-supervisor:${context.threadId}`,
      threadId: context.threadId,
      projectId: context.projectId,
    };
  }

  restoreLegacyIdentities(store);

  function restricted() {
    return !store.attributableCrewIdentity || !!pendingIdentity(store);
  }
  function allowOperation(audience: InputAudience, op: NativeOperation) {
    if (audience === 'owner' && restricted() && op !== 'query' && op !== 'supervision-query')
      throw deny();
  }

  function needsHostReconciliation(): boolean {
    if (closed) return false;
    if (!store.attributableCrewIdentity) return true;
    return store
      .listInput('identity', { tenantId: DEFAULT_TENANT, index: 'unresolved' })
      .some(
        (entry) =>
          entry.value.state === 'ambiguous' &&
          store.getCrewMember(DEFAULT_TENANT, entry.key)?.state !== 'spawning',
      );
  }

  /**
   * Reconcile an inherited database or settled ambiguous spawn against the
   * complete host thread inventory. Active in-flight (`pending`) spawns are
   * never cleared here so a live child spawn window remains fail-closed.
   */
  function reconcileHostThreads(threads: ReadonlyArray<HostThreadSnapshot>): void {
    if (closed) return;
    store.transaction(() => {
      const tenantId = DEFAULT_TENANT;
      const knownMemberThreads = new Set<string>();
      for (const run of store.listCrewRuns(tenantId)) {
        for (const member of store.listCrewMembers(run.id)) {
          if (member.bbThreadId) knownMemberThreads.add(member.bbThreadId);
        }
      }
      const quarantineUnmapped = (threadId: string, memberId?: string) => {
        if (
          !isInputId(threadId) ||
          knownMemberThreads.has(threadId) ||
          store.hasSupervisionThread(tenantId, threadId)
        )
          return;
        const existing = store.input('thread', tenantId, '', threadId)?.value;
        if (existing?.owner) return;
        store.saveInput({
          kind: 'thread',
          tenantId,
          runId: '',
          key: threadId,
          value: {
            ...existing,
            quarantined: true,
            ...(memberId && !existing?.memberId ? { memberId } : {}),
          },
        });
      };

      for (const thread of threads) {
        if (isPostboxCrewThreadMarker(thread)) {
          quarantineUnmapped(thread.id);
        }
      }

      for (const entry of store.listInput('identity', { tenantId, index: 'unresolved' })) {
        if (entry.value.state !== 'ambiguous') continue;
        if (store.getCrewMember(tenantId, entry.key)?.state === 'spawning') continue;
        if (entry.value.threadId) {
          quarantineUnmapped(entry.value.threadId, entry.key);
        }
        store.saveInput({
          kind: 'identity',
          tenantId: entry.tenantId,
          runId: entry.runId,
          key: entry.key,
          value: {
            ...entry.value,
            state: entry.value.threadId ? 'quarantined' : 'no-child',
          },
        });
      }

      if (!pendingIdentity(store)) {
        store.blessCrewIdentityLineage();
      }
    });
  }

  const register: RegisterNativeInput = (context, audience, operation) => {
    const origin = identity(context, audience);
    allowOperation(audience, operation);
    if (audience === 'owner' && restricted() && !hasPriorInputBinding(store, origin)) throw deny();
    const proof = randomBytes(32).toString('base64url');
    const remove = () => {
      registrations.delete(proof);
      context.signal.removeEventListener('abort', remove);
    };
    registrations.set(proof, {
      origin,
      audience,
      operation,
      signal: context.signal,
      deadline: clock.now().getTime() + 60_000,
      close: remove,
    });
    context.signal.addEventListener('abort', remove, { once: true });
    return {
      actorId: origin.actorId,
      proof,
      close: remove,
      ...(audience === 'member'
        ? { runId: store.getCrewMember(origin.tenantId, origin.actorId)?.crewRunId }
        : {}),
    };
  };

  const authorize: NativeInputBridge['authorize'] = (caller, proof, audience, operation) => {
    const invocation = proof && registrations.get(proof);
    if (
      !invocation ||
      invocation.signal.aborted ||
      invocation.deadline <= clock.now().getTime() ||
      invocation.audience !== audience ||
      invocation.operation !== operation
    )
      throw deny();
    const origin = identity({ ...invocation.origin, signal: invocation.signal }, audience);
    if (caller.actorId !== origin.actorId || caller.tenantId !== origin.tenantId) throw deny();
    allowOperation(audience, operation);
    if (audience === 'owner' && restricted() && !hasPriorInputBinding(store, origin)) throw deny();
    return { ...origin, audience, restricted: audience === 'owner' && restricted() };
  };

  const bridge: NativeInputBridge = {
    nativeInput: true,
    authorize,
    adoptionGranted,
    identifiedMember,
    wake,
    signal(caller, proof, operation) {
      authorize(caller, proof, 'owner', operation);
      return registrations.get(proof)!.signal;
    },
    verify(caller, proof, operation) {
      if (!operation) throw deny();
      return authorize(caller, proof, 'owner', operation);
    },
  };
  return {
    register,
    bridge,
    needsHostReconciliation,
    reconcileHostThreads,
    close() {
      closed = true;
      for (const registration of registrations.values()) registration.close();
    },
  };
}

/** Attribute inherited evidence without blessing the database's lineage. */
function restoreLegacyIdentities(store: Store) {
  store.transaction(() => {
    for (const run of store.listCrewRuns(DEFAULT_TENANT)) {
      const records = store
        .listCrewRecords(run.tenantId, run.id)
        .filter((record) => record.kind === 'review_recovery_dispatch');
      const byKey = new Map(records.map((record) => [record.key, record]));
      const members = new Map(store.listCrewMembers(run.id).map((member) => [member.id, member]));
      const evidenced = new Set<string>();
      const put = (
        key: string,
        state: 'no-child' | 'ambiguous' | 'quarantined' | 'settled',
        threadId?: string,
      ) =>
        store.saveInput({
          kind: 'identity',
          tenantId: run.tenantId,
          runId: run.id,
          key,
          index: state === 'ambiguous' ? 'unresolved' : undefined,
          value: { state, threadId },
        });

      for (const intent of records.filter((record) => record.payload.type === 'intent')) {
        const memberId = String(intent.payload.memberId ?? '');
        const member = members.get(memberId);
        const observed = store.input('identity', run.tenantId, run.id, memberId)?.value;
        if (observed?.attributed) continue;
        const settlement = byKey.get(`${intent.key}:settled`);
        const late = byKey.get(`${intent.key}:late`);
        const candidate = late?.result.bbThreadId ?? settlement?.result.bbThreadId;
        const threadId =
          typeof candidate === 'string' && isInputId(candidate) ? candidate : undefined;
        const key = `legacy-intent:${intent.key}`;
        if (settlement?.result.status === 'failed') {
          if (member) evidenced.add(member.id);
          put(key, 'no-child');
          continue;
        }
        if (
          settlement?.result.status === 'joined' &&
          member?.bbThreadId &&
          (!threadId || member.bbThreadId === threadId) &&
          !store.hasSupervisionThread(run.tenantId, member.bbThreadId)
        ) {
          evidenced.add(member.id);
          put(key, 'settled', member.bbThreadId);
          continue;
        }
        if (
          threadId &&
          !store.hasSupervisionThread(run.tenantId, threadId) &&
          !store.getCrewMemberByThreadId(run.tenantId, threadId) &&
          !store.input('thread', run.tenantId, '', threadId)?.value.owner
        ) {
          if (member) evidenced.add(member.id);
          store.saveInput({
            kind: 'thread',
            tenantId: run.tenantId,
            runId: '',
            key: threadId,
            value: { quarantined: true, ...(member ? { memberId: member.id } : {}) },
          });
          put(key, 'quarantined', threadId);
          continue;
        }
        put(key, 'ambiguous', threadId);
      }

      for (const member of members.values()) {
        if (
          member.bbThreadId ||
          evidenced.has(member.id) ||
          store.input('identity', run.tenantId, run.id, member.id)?.value.attributed
        )
          continue;
        // No journal is required for inherited conventional dispatch, even
        // among finished members. Absence of evidence cannot clear it.
        put(member.id, 'ambiguous');
      }
    }
  });
}

export function nativeBridge(bridge?: SupervisorBridge): NativeInputBridge | undefined {
  return bridge && 'nativeInput' in bridge ? (bridge as NativeInputBridge) : undefined;
}
