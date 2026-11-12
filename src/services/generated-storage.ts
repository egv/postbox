import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Config } from '../config/config';
import type { Clock } from '../domain/clock';
import type { Caller, CrewMember, CrewRun } from '../domain/types';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import { canonicalCrewPayload, type Store } from '../store/store';
import { GeneratedStorageFilesystem, type WorkspaceIdentity } from '../storage/filesystem';
import type {
  GeneratedStorageRegistry,
  StorageAcquire,
  StorageAcquisition,
  StorageLease,
  StoragePinInput,
  StoragePinResult,
  StorageRelease,
  StorageReleaseResult,
  StorageRequest,
  StorageWorkspace,
  StorageWorkspaceResolver,
} from '../storage/types';

export const STORAGE_DEFAULTS = Object.freeze({
  poolBytes: 8 * 1024 ** 3,
  tenantBytes: 32 * 1024 ** 3,
  maxPools: 64,
  maxRecords: 4096,
  retentionMs: 24 * 60 * 60 * 1000,
  leaseMs: 2 * 60 * 60 * 1000,
});
export type StorageLimits = { [K in keyof typeof STORAGE_DEFAULTS]: number };
export interface GeneratedStorageOptions {
  resolveWorkspace?: StorageWorkspaceResolver;
  filesystem?: GeneratedStorageFilesystem;
  limits?: Partial<StorageLimits>;
}

function sameWorkspace(a: WorkspaceIdentity, b: WorkspaceIdentity): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino && a.uid === b.uid;
}
function contains(parent: string, child: string): boolean {
  const value = relative(parent, child);
  return value === '' || (!value.startsWith('..' + sep) && value !== '..' && !isAbsolute(value));
}
function conflict(message: string): never {
  throw new PostboxError('CONFLICT', message);
}

/** New owned pools only. No removal or unsafe capability override exists. */
export class GeneratedStorageService {
  private readonly fs: GeneratedStorageFilesystem;
  private readonly limits: StorageLimits;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Config,
    private readonly options: GeneratedStorageOptions = {},
  ) {
    this.fs = options.filesystem ?? new GeneratedStorageFilesystem();
    this.limits = { ...STORAGE_DEFAULTS, ...options.limits };
    for (const key of Object.keys(STORAGE_DEFAULTS) as Array<keyof StorageLimits>) {
      if (
        !Number.isSafeInteger(this.limits[key]) ||
        this.limits[key] <= 0 ||
        this.limits[key] > STORAGE_DEFAULTS[key]
      )
        throw new Error('invalid storage policy limit');
    }
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
  status(_caller: Caller) {
    return {
      configured: Boolean(this.config.storageRoot && this.config.storageHostId),
      workspaceResolver: this.options.resolveWorkspace ? 'available' : 'unsupported',
      registryRevision: this.store.getGeneratedStorageRegistry()?.revision ?? 0,
      capability: 'unsupported_host_fence' as const,
      automaticDeletion: false,
      supportedKinds: ['go-build-cache'],
      defaults: { ...this.limits },
      processProof: 'unverified',
      budgetGuarantee: 'soft admission observations; not a filesystem quota',
      readEffects: 'no explicit writes; ordinary kernel access times may change',
    };
  }
  private operator(caller: Caller): void {
    if (this.store.getCrewMember(caller.tenantId, caller.actorId))
      throw new PostboxError('FORBIDDEN', 'crew members cannot act as storage operator');
  }
  private member(
    caller: Caller,
    runId: string,
    memberId?: string,
    live = true,
  ): { run: CrewRun; member: CrewMember } {
    const run = this.store.getCrewRun(caller.tenantId, runId);
    if (!run) throw new PostboxError('NOT_FOUND', 'unknown storage run');
    const callingMember = this.store.getCrewMember(caller.tenantId, caller.actorId);
    if (
      callingMember &&
      (callingMember.crewRunId !== run.id ||
        (memberId !== undefined && memberId !== callingMember.id))
    )
      throw new PostboxError('FORBIDDEN', 'storage member scope mismatch');
    const selected = callingMember?.id ?? memberId;
    if (!selected) throw new PostboxError('INVALID_BODY', 'operator acquisition requires memberId');
    const member = this.store.getCrewMember(caller.tenantId, selected);
    if (!member || member.crewRunId !== run.id || !member.bbThreadId)
      throw new PostboxError('FORBIDDEN', 'unknown storage member');
    if (
      live &&
      (!['planning', 'executing', 'reviewing'].includes(run.state) ||
        !['spawning', 'active'].includes(member.state))
    )
      throw new PostboxError('FORBIDDEN', 'storage run/member is not live');
    return { run, member };
  }
  private configuration(): { rootPath: string; hostId: string } {
    const rootPath = this.config.storageRoot,
      hostId = this.config.storageHostId;
    if (!rootPath || !hostId) conflict('storage root and local host are not configured');
    if (
      !isAbsolute(rootPath) ||
      resolve(rootPath) !== rootPath ||
      rootPath === sep ||
      rootPath.includes('\0')
    )
      conflict('unsafe storage root');
    if (
      this.config.dbPath !== ':memory:' &&
      isAbsolute(this.config.dbPath) &&
      contains(rootPath, this.config.dbPath)
    )
      conflict('storage root overlaps protected database');
    return { rootPath, hostId };
  }
  private registry(): GeneratedStorageRegistry {
    const config = this.configuration();
    const value = this.store.getGeneratedStorageRegistry();
    if (value && (value.rootPath !== config.rootPath || value.hostId !== config.hostId))
      conflict('storage ownership configuration changed');
    return (
      value ?? {
        revision: 0,
        ...config,
        ownerNonce: randomUUID(),
        pools: [],
        leases: [],
        pins: [],
        requests: [],
      }
    );
  }
  private async workspace(
    member: CrewMember,
  ): Promise<{ environment: StorageWorkspace; workspace: WorkspaceIdentity }> {
    if (!this.options.resolveWorkspace) conflict('unsupported actual-workspace resolver');
    let environment: StorageWorkspace;
    try {
      environment = await this.options.resolveWorkspace(member.bbThreadId!);
    } catch {
      conflict('actual member environment is unavailable or unverified');
    }
    const config = this.configuration();
    if (
      !environment ||
      environment.hostId !== config.hostId ||
      !environment.environmentId ||
      !environment.path ||
      !isAbsolute(environment.path)
    )
      conflict('unverified or foreign workspace host');
    let workspace: WorkspaceIdentity;
    try {
      workspace = await this.fs.workspace(environment.path);
    } catch {
      conflict('actual workspace filesystem identity is unavailable');
    }
    if (contains(config.rootPath, workspace.path) || contains(workspace.path, config.rootPath))
      conflict('storage root and workspace overlap');
    return { environment, workspace };
  }
  private async ensure(input: Parameters<GeneratedStorageFilesystem['ensure']>[0]) {
    try {
      return await this.fs.ensure(input);
    } catch {
      conflict('storage filesystem ownership proof unavailable; any allocated intent is retained');
    }
  }
  private request(
    registry: GeneratedStorageRegistry,
    caller: Caller,
    key: string,
    operation: StorageRequest['operation'],
    payload: string,
  ): StorageRequest | undefined {
    const previous = registry.requests.find((r) => r.tenantId === caller.tenantId && r.key === key);
    if (!previous) return;
    if (previous.actorId !== caller.actorId)
      throw new PostboxError('FORBIDDEN', 'storage request belongs to another actor');
    if (previous.operation !== operation || previous.payload !== payload)
      conflict('storage idempotency conflict');
    return previous;
  }
  private capacity(
    registry: GeneratedStorageRegistry,
    additionalSlots: number,
    newLease = false,
    newPin = false,
  ): void {
    const releaseSlots = registry.leases.filter((lease) => !lease.releasedAt).length;
    const pendingSlots = registry.requests.filter(
      (request) => request.operation === 'acquire' && request.state === 'pending',
    ).length;
    if (
      registry.requests.length + releaseSlots + pendingSlots + additionalSlots >
        this.limits.maxRecords ||
      (newLease && registry.leases.length >= this.limits.maxRecords) ||
      (newPin && registry.pins.length >= this.limits.maxRecords)
    )
      conflict('storage metadata capacity reached; release slots and history retained');
  }
  private async scan(registry: GeneratedStorageRegistry, tenantId: string) {
    const pools = registry.pools.filter(
      (p) => p.tenantId === tenantId && p.state === 'ready' && p.identity,
    );
    if (!pools.length)
      return {
        startedAt: this.clock.now().toISOString(),
        finishedAt: this.clock.now().toISOString(),
        availableBytes: null,
        pools: [],
      };
    if (!registry.rootIdentity) conflict('unknown storage root identity');
    return this.fs.scan({
      rootPath: registry.rootPath,
      ownerNonce: registry.ownerNonce,
      rootIdentity: registry.rootIdentity,
      targets: pools.map((p) => ({
        id: p.id,
        relativeName: p.relativeName,
        ownerNonce: p.ownerNonce,
        identity: p.identity!,
      })),
      knownPoolNames: registry.pools.map((p) => p.relativeName),
    });
  }
  private async budget(
    registry: GeneratedStorageRegistry,
    tenantId: string,
    poolId: string,
    recovering?: string,
  ): Promise<void> {
    if (
      registry.pools.some(
        (p) => p.tenantId === tenantId && p.state === 'allocating' && p.id !== recovering,
      )
    )
      conflict('incomplete pending allocation accounting');
    const measurement = await this.scan(registry, tenantId);
    if (measurement.pools.some((p) => !p.complete || p.logicalBytes === null))
      conflict('incomplete storage accounting; admission refused');
    const total = measurement.pools.reduce((sum, p) => sum + p.logicalBytes!, 0);
    const pool = measurement.pools.find((p) => p.id === poolId);
    if (total >= this.limits.tenantBytes || (pool?.logicalBytes ?? 0) >= this.limits.poolBytes)
      conflict('storage soft admission budget exceeded');
  }
  acquire(caller: Caller, input: StorageAcquire): Promise<StorageAcquisition> {
    return this.serial(async () => {
      if (input.kind !== 'go-build-cache')
        throw new PostboxError('INVALID_BODY', 'only reusable Go caches are supported');
      const payload = canonicalCrewPayload(input);
      const access = this.member(caller, input.runId, input.memberId);
      const observed = await this.workspace(access.member);
      let registry = this.registry();
      const previous = this.request(registry, caller, input.key, 'acquire', payload);
      if (!previous && registry.revision !== input.expectedRevision)
        conflict('stale storage revision');
      const id = createHash('sha256')
        .update(
          JSON.stringify([
            caller.tenantId,
            registry.hostId,
            observed.workspace.path,
            observed.workspace.dev,
            observed.workspace.ino,
            input.kind,
          ]),
        )
        .digest('hex');
      if (previous?.poolId !== undefined && previous.poolId !== id)
        conflict('acquisition workspace identity changed');
      if (previous?.state === 'complete') {
        const saved = previous.result as StorageAcquisition;
        const lease = registry.leases.find((l) => l.id === saved.lease.id);
        if (!lease || lease.releasedAt || Date.parse(lease.expiresAt) <= this.clock.now().getTime())
          conflict('acquisition is released or expired; use a new key');
        if (
          lease.threadId !== access.member.bbThreadId ||
          canonicalCrewPayload(lease.environment) !== canonicalCrewPayload(observed.environment)
        )
          conflict('acquisition environment changed; use a new key');
        const pool = registry.pools.find((p) => p.id === id)!;
        await this.ensure({
          rootPath: registry.rootPath,
          ownerNonce: registry.ownerNonce,
          relativeName: pool.relativeName,
          poolNonce: pool.ownerNonce,
          expectedRoot: registry.rootIdentity,
          expectedPool: pool.identity,
        });
        const current = await this.workspace(access.member);
        if (
          !sameWorkspace(current.workspace, observed.workspace) ||
          canonicalCrewPayload(current.environment) !== canonicalCrewPayload(observed.environment)
        )
          conflict('workspace changed during acquisition replay');
        await this.ensure({
          rootPath: registry.rootPath,
          ownerNonce: registry.ownerNonce,
          relativeName: pool.relativeName,
          poolNonce: pool.ownerNonce,
          expectedRoot: registry.rootIdentity,
          expectedPool: pool.identity,
        });
        return this.store.transaction(() => {
          const finalAccess = this.member(caller, input.runId, input.memberId);
          if (finalAccess.member.bbThreadId !== access.member.bbThreadId)
            conflict('member thread changed during acquisition replay');
          if ((this.store.getGeneratedStorageRegistry()?.revision ?? 0) !== registry.revision)
            conflict('stale storage revision');
          return structuredClone(saved);
        });
      }
      await this.budget(registry, caller.tenantId, id, previous?.poolId);
      this.capacity(registry, previous ? 0 : 2, true);
      const existing = registry.pools.find((p) => p.id === id);
      if (
        !existing &&
        registry.pools.filter((p) => p.tenantId === caller.tenantId).length >= this.limits.maxPools
      )
        conflict('storage pool capacity reached');
      if (!previous) {
        registry = this.store.transaction(() => {
          this.member(caller, input.runId, input.memberId);
          const now = this.clock.now().toISOString();
          const next = structuredClone(registry);
          if (!existing)
            next.pools.push({
              id,
              tenantId: caller.tenantId,
              hostId: next.hostId,
              workspace: observed.workspace,
              kind: 'go-build-cache',
              relativeName: `pool-${id}`,
              ownerNonce: randomUUID(),
              state: 'allocating',
              createdAt: now,
              lastUsedAt: now,
            });
          next.requests.push({
            key: input.key,
            tenantId: caller.tenantId,
            actorId: caller.actorId,
            operation: 'acquire',
            payload,
            poolId: id,
            state: 'pending',
          });
          return this.store.saveGeneratedStorageRegistry(registry.revision, next);
        });
      }
      const pool = registry.pools.find((p) => p.id === id)!;
      const proof = await this.ensure({
        rootPath: registry.rootPath,
        ownerNonce: registry.ownerNonce,
        relativeName: pool.relativeName,
        poolNonce: pool.ownerNonce,
        expectedRoot: registry.rootIdentity,
        expectedPool: pool.identity,
      });
      const current = await this.workspace(access.member);
      if (
        !sameWorkspace(current.workspace, observed.workspace) ||
        canonicalCrewPayload(current.environment) !== canonicalCrewPayload(observed.environment)
      )
        conflict('workspace changed during allocation; owned intent retained');
      await this.ensure({
        rootPath: registry.rootPath,
        ownerNonce: registry.ownerNonce,
        relativeName: pool.relativeName,
        poolNonce: pool.ownerNonce,
        expectedRoot: proof.root,
        expectedPool: proof.pool,
      });
      return this.store.transaction(() => {
        const finalAccess = this.member(caller, input.runId, input.memberId);
        if (finalAccess.member.bbThreadId !== access.member.bbThreadId)
          conflict('member thread changed during allocation; owned intent retained');
        if ((this.store.getGeneratedStorageRegistry()?.revision ?? 0) !== registry.revision)
          conflict('stale final storage revision; owned intent retained');
        const next = structuredClone(registry),
          now = this.clock.now().toISOString();
        next.rootIdentity = proof.root;
        const target = next.pools.find((p) => p.id === id)!;
        target.state = 'ready';
        target.identity = proof.pool;
        target.lastUsedAt = now;
        const lease: StorageLease = {
          id: newId(),
          poolId: id,
          tenantId: caller.tenantId,
          runId: input.runId,
          actorId: caller.actorId,
          memberId: access.member.id,
          threadId: access.member.bbThreadId!,
          environment: current.environment,
          createdAt: now,
          expiresAt: new Date(this.clock.now().getTime() + this.limits.leaseMs).toISOString(),
          releasedAt: null,
          processProof: 'unverified',
        };
        next.leases.push(lease);
        const result: StorageAcquisition = {
          pool: { ...target, path: proof.path },
          lease,
          registryRevision: registry.revision + 1,
          environment: { GOCACHE: proof.path },
        };
        const request = next.requests.find(
          (r) => r.key === input.key && r.tenantId === caller.tenantId,
        )!;
        request.state = 'complete';
        request.result = result;
        this.store.saveGeneratedStorageRegistry(registry.revision, next);
        return structuredClone(result);
      });
    });
  }
  release(caller: Caller, input: StorageRelease): Promise<StorageReleaseResult> {
    return this.serial(async () =>
      this.store.transaction(() => {
        const registry = this.registry(),
          lease = registry.leases.find(
            (l) => l.tenantId === caller.tenantId && l.id === input.leaseId,
          );
        if (!lease) throw new PostboxError('NOT_FOUND', 'unknown storage lease');
        if (lease.actorId !== caller.actorId) this.operator(caller);
        const payload = canonicalCrewPayload(input),
          previous = this.request(registry, caller, input.key, 'release', payload);
        if (previous?.state === 'complete')
          return structuredClone(previous.result) as StorageReleaseResult;
        if (registry.revision !== input.expectedRevision) conflict('stale storage revision');
        this.capacity(registry, lease.releasedAt ? 1 : 0);
        lease.releasedAt ??= this.clock.now().toISOString();
        registry.pools.find((p) => p.id === lease.poolId)!.lastUsedAt = lease.releasedAt;
        const result = { lease, registryRevision: registry.revision + 1 };
        registry.requests.push({
          key: input.key,
          tenantId: caller.tenantId,
          actorId: caller.actorId,
          operation: 'release',
          payload,
          state: 'complete',
          result,
        });
        this.store.saveGeneratedStorageRegistry(registry.revision, registry);
        return structuredClone(result);
      }),
    );
  }
  pin(caller: Caller, input: StoragePinInput): Promise<StoragePinResult> {
    return this.serial(async () =>
      this.store.transaction(() => {
        const registry = this.registry(),
          run = this.store.getCrewRun(caller.tenantId, input.runId);
        if (!run) throw new PostboxError('NOT_FOUND', 'unknown storage run');
        const member = this.store.getCrewMember(caller.tenantId, caller.actorId);
        if (member && member.crewRunId !== run.id)
          throw new PostboxError('FORBIDDEN', 'pin belongs to another run');
        const pool = registry.pools.find(
          (p) => p.id === input.poolId && p.tenantId === caller.tenantId,
        );
        if (!pool || !registry.leases.some((l) => l.poolId === pool.id && l.runId === run.id))
          throw new PostboxError('FORBIDDEN', 'run has no ownership of this pool');
        const payload = canonicalCrewPayload(input),
          previous = this.request(registry, caller, input.key, 'pin', payload);
        if (previous?.state === 'complete')
          return structuredClone(previous.result) as StoragePinResult;
        if (registry.revision !== input.expectedRevision) conflict('stale storage revision');
        this.capacity(registry, 1, false, true);
        const pin = {
          id: newId(),
          poolId: pool.id,
          tenantId: caller.tenantId,
          runId: run.id,
          actorId: caller.actorId,
          reference: input.reference,
          reason: input.reason,
          createdAt: this.clock.now().toISOString(),
        };
        registry.pins.push(pin);
        const result = { pin, registryRevision: registry.revision + 1 };
        registry.requests.push({
          key: input.key,
          tenantId: caller.tenantId,
          actorId: caller.actorId,
          operation: 'pin',
          payload,
          state: 'complete',
          result,
        });
        this.store.saveGeneratedStorageRegistry(registry.revision, registry);
        return structuredClone(result);
      }),
    );
  }
  async inventory(caller: Caller) {
    const status = this.status(caller),
      registry = this.store.getGeneratedStorageRegistry();
    if (!status.configured || !registry)
      return {
        ...status,
        pools: [],
        availableBytes: null,
        scanStartedAt: null,
        scanFinishedAt: null,
        accounting: 'no registered pools',
      };
    this.registry();
    let measured: Awaited<ReturnType<GeneratedStorageFilesystem['scan']>>;
    try {
      measured = await this.scan(registry, caller.tenantId);
    } catch {
      measured = {
        startedAt: this.clock.now().toISOString(),
        finishedAt: this.clock.now().toISOString(),
        availableBytes: null,
        pools: [],
      };
    }
    const changed = this.store.getGeneratedStorageRegistry()?.revision !== registry.revision;
    const pools = registry.pools
      .filter((p) => p.tenantId === caller.tenantId)
      .map((pool) => {
        const measurement = measured.pools.find((p) => p.id === pool.id);
        const leases = registry.leases.filter((l) => l.poolId === pool.id),
          pins = registry.pins.filter((p) => p.poolId === pool.id);
        const blockers = ['unsupported_host_fence', 'unverified_native_and_process_settlement'];
        if (pool.state !== 'ready') blockers.push('pending_ownership_intent');
        if (!measurement?.complete || changed)
          blockers.push(changed ? 'registry_changed_during_scan' : 'incomplete_accounting');
        if (leases.some((l) => !l.releasedAt)) blockers.push('use_lease_held');
        if (pins.length) blockers.push('artifact_pin');
        for (const runId of new Set(leases.map((l) => l.runId))) {
          const run = this.store.getCrewRun(caller.tenantId, runId);
          if (!run || !['done', 'stopped'].includes(run.state)) blockers.push('run_not_terminal');
          if (
            this.store
              .listTasks(runId)
              .some((t) => t.state === 'claimed' || t.state === 'in_progress')
          )
            blockers.push('current_claim');
          if (
            this.store
              .listCrewMembers(runId)
              .some((m) => m.state === 'active' || m.state === 'spawning')
          )
            blockers.push('live_members');
          if (this.store.listHeldReservations(caller.tenantId).some((r) => r.crewRunId === runId))
            blockers.push('held_reservation');
        }
        const ageMs = Math.max(0, this.clock.now().getTime() - Date.parse(pool.lastUsedAt));
        if (ageMs < this.limits.retentionMs) blockers.push('retention_not_due');
        return {
          ...pool,
          logicalBytes: measurement?.logicalBytes ?? null,
          files: measurement?.files ?? 0,
          measurementComplete: Boolean(measurement?.complete && !changed),
          measurementReason: measurement?.reason ?? null,
          ageMs,
          retainUntil: new Date(
            Date.parse(pool.lastUsedAt) + this.limits.retentionMs,
          ).toISOString(),
          useLeases: leases.length,
          unreleasedLeases: leases.filter((l) => !l.releasedAt).length,
          expiredUnreleasedLeases: leases.filter(
            (l) => !l.releasedAt && Date.parse(l.expiresAt) <= this.clock.now().getTime(),
          ).length,
          artifactPins: pins.length,
          blockers: [...new Set(blockers)],
        };
      });
    return {
      ...status,
      registryRevision: registry.revision,
      pools,
      availableBytes: measured.availableBytes,
      scanStartedAt: measured.startedAt,
      scanFinishedAt: measured.finishedAt,
      accounting:
        'logical bytes observed over an interval; free space is independent; no physical savings claimed',
    };
  }
  async preview(caller: Caller) {
    this.operator(caller);
    return { ...(await this.inventory(caller)), deleted: 0, reclaimedBytes: null };
  }
  async cleanup(caller: Caller) {
    return this.preview(caller);
  }
}
