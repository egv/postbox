import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../../src/config/config';
import {
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
} from '../../src/contracts/mission-control';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedAssignmentRecord,
  SharedCredential,
  SharedRunRecord,
  SharedScopeRecord,
  SharedSessionRecord,
} from '../../src/domain/shared';
import type { CrewRun } from '../../src/domain/types';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const tenantId = 'shared:indexed-queries';
const token = 'observability-operator';
const now = '2026-01-01T00:00:00.000Z';
const future = '2026-01-01T01:00:00.000Z';
const past = '2025-12-01T00:00:00.000Z';
const scopes = new Set(['alpha', 'beta']);
const stores: SqliteStore[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

function fixture() {
  const store = new SqliteStore(':memory:');
  stores.push(store);
  const clock = new FakeClock();
  const credential: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    tokenHash: createHash('sha256').update(token).digest('hex'),
    userId: 'operator',
    poolId: null,
    scopeIds: ['alpha', 'beta', 'repository-denied'],
    permissions: ['operator', 'audit'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const config: Config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile: 'shared',
    shared: {
      collaborationId: 'indexed-queries',
      keyId: 'indexed-queries-key',
      replayKey: Buffer.alloc(32, 7),
      credentials: [credential],
      verifyRepository: vi.fn(async (identity) => identity),
    },
  };
  const services = buildServices(config, store, clock);
  store.insertTenant({ id: tenantId, name: tenantId, createdAt: now });
  for (const scopeId of ['alpha', 'beta', 'hidden', 'repository-denied']) {
    const scope: SharedScopeRecord = {
      tenantId,
      scopeId,
      revision: 1,
      integrationId: 'integration',
      installationId: '10',
      repositoryId: scopeId === 'repository-denied' ? '99' : '20',
      owner: 'owner',
      repository: scopeId,
      eligibleLabel: 'crew',
      allowedPoolIds: ['pool'],
      plannerPoolIds: ['pool'],
      requiredChecks: [],
      maxConcurrent: 4,
      enabled: true,
      acceptedDesignReceiptId: 'design',
      createdAt: now,
      updatedAt: now,
    };
    store.putSharedScope(scope);
    addSession(store, `${scopeId}-runner`, scopeId);
  }
  const factory = new FactoryOperatorService(services);
  return {
    store,
    clock,
    credential,
    mission: services.missionControl,
    factory,
    runners: (scopeId?: string) =>
      factory.execute(
        'factory_runners_list',
        token,
        scopeId === undefined ? {} : { scopeId },
        'indexed-queries',
      ),
  };
}

function addSession(
  store: SqliteStore,
  sessionId: string,
  scopeId = 'alpha',
  overrides: Partial<SharedSessionRecord> = {},
): SharedSessionRecord {
  const session: SharedSessionRecord = {
    tenantId,
    sessionId,
    scopeId,
    actorId: `actor-${sessionId}`,
    credentialId: 'runner',
    userId: 'contributor',
    poolId: 'pool',
    generation: 1,
    hostId: `host-${sessionId}`,
    agentId: 'agent',
    bootId: 'boot',
    roles: ['planner', 'worker', 'reviewer'],
    capabilities: [],
    workspaceIds: ['workspace'],
    maxConcurrent: 8,
    runnerType: 'cli',
    provider: 'codex',
    status: 'active',
    expiresAt: future,
    activity: 'Ready',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  store.putSharedSession(session);
  return session;
}

function assignment(
  runId: string,
  sessionId = 'alpha-runner',
  scopeId = 'alpha',
  state: SharedAssignmentRecord['state'] = 'active',
): SharedAssignmentRecord {
  return {
    assignmentId: `lease-${runId}`,
    kind: 'work',
    runId,
    scopeId,
    taskId: `${runId}-task`,
    attempt: 0,
    credentialId: 'runner',
    userId: 'contributor',
    poolId: 'pool',
    hostId: `host-${sessionId}`,
    agentId: 'agent',
    sessionId,
    generation: 1,
    memberId: `member-${runId}`,
    workspaceId: 'workspace',
    tokenHash: 'lease-hash',
    processInstanceId: 'process',
    leaseRevision: 1,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: future,
    renewBy: future,
    noProgressDeadlineAt: future,
    continuousDeadlineAt: future,
    state,
    requiredChecks: [],
    createdAt: now,
    updatedAt: now,
    invitationMessageId: `invitation-${runId}`,
  };
}

function addRun(
  store: SqliteStore,
  runId: string,
  scopeId = 'alpha',
  state: CrewRun['state'] = 'executing',
  assignments: SharedAssignmentRecord[] = [],
  updatedAt = now,
): SharedRunRecord {
  store.insertCrewRun({
    id: runId,
    tenantId,
    brief: `Run ${runId}`,
    workingContext: { repoPath: '/tmp/observability', isolation: 'worktree' },
    config: { mode: 'autonomous', workerConcurrency: 8, reviewIterationCap: 3, models: {} },
    state,
    summary: null,
    createdAt: updatedAt,
    updatedAt,
  });
  const metadata: SharedRunRecord = {
    tenantId,
    runId,
    scopeId,
    parentIssueId: runId,
    planningAttempt: 0,
    planningState: 'planned',
    projectionState: 'confirmed',
    taskLabels: {},
    memberIdentities: [],
    coordination: {
      coordinatorActorId: 'coordinator',
      invitations: [],
      assignments,
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 0,
    },
  };
  store.putSharedRun(metadata);
  for (const lease of assignments) {
    store.insertCrewMember({
      id: lease.memberId,
      tenantId,
      crewRunId: runId,
      role: 'worker',
      bbThreadId: null,
      state: 'active',
      lastHeartbeatAt: now,
      currentActivity: 'Working',
      createdAt: now,
    });
  }
  store.insertTask({
    id: `${runId}-task`,
    tenantId,
    crewRunId: runId,
    description: 'Implement the change',
    dependsOn: [],
    state: assignments.length ? 'in_progress' : 'ready',
    claimedBy: assignments[0]?.memberId ?? null,
    attempt: 0,
    createdAt: updatedAt,
    updatedAt,
  });
  return metadata;
}

function addHistory(store: SqliteStore, count: number) {
  const terminalStates = ['done', 'stopped', 'failed'] as const;
  for (let index = 0; index < count; index++) {
    const scopeId = index % 2 ? 'alpha' : 'hidden';
    const id = `history-${index}`;
    addRun(
      store,
      id,
      scopeId,
      terminalStates[index % terminalStates.length]!,
      [assignment(id, `${scopeId}-runner`, scopeId, 'completed')],
      index % 3 ? now : past,
    );
  }
}

describe('Mission Control indexed session projections', () => {
  it.each([0, 25, 100])(
    'bounds lookups with %i terminal runs and repeated scope leases',
    (size) => {
      const { store, mission } = fixture();
      addHistory(store, size);
      for (let index = 0; index < 6 + size; index++) {
        const scopeId = index % 2 ? 'beta' : 'alpha';
        const id = `live-${index}`;
        addRun(store, id, scopeId, 'executing', [assignment(id, `${scopeId}-runner`, scopeId)]);
      }
      const active = vi.spyOn(store, 'listActiveSharedSessions');
      const all = vi.spyOn(store, 'listSharedSessions');
      const individual = vi.spyOn(store, 'getSharedSession');
      const snapshot = mission.getNow(tenantId, {}, scopes);
      expect(active).toHaveBeenCalledTimes(1);
      expect(active).toHaveBeenCalledWith(tenantId, now);
      expect(all.mock.calls.sort()).toEqual([
        [tenantId, 'alpha'],
        [tenantId, 'beta'],
      ]);
      expect(individual).not.toHaveBeenCalled();
      expect(snapshot.contributorPool.map((node) => [node.nodeId, node.busySlots])).toEqual([
        ['alpha-runner', Math.ceil((6 + size) / 2)],
        ['beta-runner', Math.floor((6 + size) / 2)],
      ]);
      expect(Value.Check(MissionControlSnapshotSchema, snapshot)).toBe(true);
    },
  );

  it('uses the full-session fallback once per scope with identical snapshot and board payloads', () => {
    const { store, mission } = fixture();
    for (const scopeId of scopes) {
      addRun(store, `${scopeId}-one`, scopeId);
      addRun(store, `${scopeId}-two`, scopeId);
    }
    addSession(store, 'suspect', 'alpha', { status: 'suspect' });
    addSession(store, 'expired-busy', 'alpha', { expiresAt: past });
    addSession(store, 'expired-idle', 'alpha', { expiresAt: past });
    addSession(store, 'fenced', 'alpha', { status: 'fenced' });
    addRun(store, 'expired-work', 'alpha', 'executing', [
      assignment('expired-work', 'expired-busy'),
    ]);
    addRun(store, 'fenced-work', 'alpha', 'executing', [assignment('fenced-work', 'fenced')]);
    const linkedBoards = ['expired-work', 'fenced-work'].map((runId) =>
      mission.getBoard(tenantId, runId, scopes),
    );
    for (const board of linkedBoards) {
      expect(board.tasks[0]?.assignee).toMatchObject({ provider: 'codex', memberState: 'active' });
    }
    const indexedSnapshot = mission.getNow(tenantId, {}, scopes);
    const indexedBoard = mission.getBoard(tenantId, 'alpha-one', scopes);
    expect(indexedSnapshot.contributorPool.map((node) => node.nodeId).sort()).toEqual([
      'alpha-runner',
      'beta-runner',
      'expired-busy',
      'suspect',
    ]);
    expect(
      indexedSnapshot.contributorPool.find((node) => node.nodeId === 'expired-busy'),
    ).toMatchObject({
      busySlots: 1,
      state: 'suspect',
    });
    Reflect.set(store, 'listActiveSharedSessions', undefined);
    const all = vi.spyOn(store, 'listSharedSessions');
    expect(mission.getNow(tenantId, {}, scopes)).toEqual(indexedSnapshot);
    expect(all.mock.calls.sort()).toEqual([
      [tenantId, 'alpha'],
      [tenantId, 'beta'],
    ]);
    all.mockClear();
    expect(mission.getBoard(tenantId, 'alpha-one', scopes)).toEqual(indexedBoard);
    expect(all.mock.calls).toEqual([[tenantId, 'alpha']]);
    expect(Value.Check(RunBoardProjectionSchema, indexedBoard)).toBe(true);
    for (const board of linkedBoards) {
      all.mockClear();
      expect(mission.getBoard(tenantId, board.runId, scopes)).toEqual(board);
      expect(all.mock.calls).toEqual([[tenantId, 'alpha']]);
    }
  });

  it('refreshes session capacity and pool visibility on every snapshot and board pass', () => {
    const { store, mission, clock } = fixture();
    const metadata = addRun(store, 'capacity');
    metadata.taskLabels['capacity-task'] = {
      key: 'capacity-task',
      title: 'Specialist task',
      capabilities: ['specialist'],
      reviewCapabilities: [],
      integration: false,
    };
    store.putSharedRun(metadata);
    addSession(store, 'alpha-runner', 'alpha', { capabilities: ['specialist'] });
    const active = vi.spyOn(store, 'listActiveSharedSessions');
    const all = vi.spyOn(store, 'listSharedSessions');
    const first = mission.getNow(tenantId, {}, new Set(['alpha']));
    expect(first.contributorPool.map((node) => node.nodeId)).toEqual(['alpha-runner']);
    const before = mission.getBoard(tenantId, 'capacity', scopes);
    addSession(store, 'alpha-runner', 'alpha', { status: 'fenced' });
    clock.advanceMs(1000);
    const after = mission.getBoard(tenantId, 'capacity', scopes);
    expect(after.tasks[0]?.waitDiagnostic).not.toEqual(before.tasks[0]?.waitDiagnostic);
    expect(mission.getNow(tenantId, {}, new Set(['alpha'])).contributorPool).toEqual([]);
    addSession(store, 'replacement');
    expect(
      mission.getNow(tenantId, {}, new Set(['alpha'])).contributorPool.map((node) => node.nodeId),
    ).toEqual(['replacement']);
    clock.advanceMs(3_600_000);
    expect(mission.getNow(tenantId, {}, new Set(['alpha'])).contributorPool).toEqual([]);
    expect(active).toHaveBeenCalledTimes(6);
    expect(all).toHaveBeenCalledTimes(4);
  });

  it('isolates cached session keys across scopes and tenants and preserves board authorization', () => {
    const { store, mission } = fixture();
    addRun(store, 'visible');
    addRun(store, 'hidden-run', 'hidden');
    const otherTenant = 'shared:other';
    store.insertTenant({ id: otherTenant, name: otherTenant, createdAt: now });
    store.putSharedScope({ ...store.getSharedScope(tenantId, 'alpha')!, tenantId: otherTenant });
    addSession(store, 'other-runner', 'alpha', { tenantId: otherTenant });
    expect(
      mission.getNow(tenantId, {}, new Set(['alpha'])).contributorPool.map((node) => node.nodeId),
    ).toEqual(['alpha-runner']);
    expect(() => mission.getNow(otherTenant, {}, new Set(['alpha']))).toThrow(
      'shared Mission Control requires scope authorization',
    );
    expect(() => mission.getBoard(tenantId, 'hidden-run', scopes)).toThrow('run not found');
    expect(mission.getNow(tenantId, {}, new Set()).contributorPool).toEqual([]);
  });
});

describe('Factory Operator scoped assignment projections', () => {
  it.each([0, 25, 100])(
    'bounds scoped run and assignment lookups with %i terminal runs',
    async (size) => {
      const { store, runners } = fixture();
      addHistory(store, size);
      addRun(store, 'live', 'alpha', 'executing', [assignment('live')]);
      addRun(store, 'other-live', 'beta', 'executing', [
        assignment('other-live', 'beta-runner', 'beta'),
      ]);
      const scoped = vi.spyOn(store, 'listSharedRunsByScope');
      const broad = vi.spyOn(store, 'listSharedRuns');
      const sessions = vi.spyOn(store, 'listSharedSessions');
      const individual = vi.spyOn(store, 'getSharedSession');
      const result = await runners('alpha');
      expect(scoped.mock.calls).toEqual([[tenantId, 'alpha']]);
      expect(broad).not.toHaveBeenCalled();
      expect(sessions.mock.calls).toEqual([[tenantId, 'alpha']]);
      expect(individual).not.toHaveBeenCalled();
      expect(result.runners).toEqual([
        {
          nodeId: 'alpha-runner',
          scopeId: 'alpha',
          hostId: 'host-alpha-runner',
          hostLabel: 'host-alpha-runner',
          githubLogin: null,
          providers: ['codex'],
          roles: ['planner', 'worker', 'reviewer'],
          busySlots: 1,
          maxSlots: 8,
          ramAvailableMb: null,
          state: 'online',
          draining: false,
          quotaStates: [],
          activeAssignments: [{ runId: 'live', taskId: 'live-task', role: 'worker' }],
          lastHeartbeatAt: now,
        },
      ]);
    },
  );

  it.each([
    [0, 0],
    [4, 25],
    [16, 250],
  ])(
    'fetches sessions once for %i additional scopes and %i historical sessions',
    async (additionalScopes, historySize) => {
      const { store, credential, factory, runners } = fixture();
      const expectedScopeIds = ['alpha', 'beta'];
      const template = store.getSharedScope(tenantId, 'alpha')!;
      for (let index = 0; index < additionalScopes; index++) {
        const scopeId = `authorized-${index}`;
        credential.scopeIds.push(scopeId);
        expectedScopeIds.push(scopeId);
        store.putSharedScope({ ...template, scopeId, repository: scopeId });
        addSession(store, `${scopeId}-runner`, scopeId);
      }
      for (let index = 0; index < historySize; index++) {
        const authorized = index % 2 === 0;
        addSession(store, `historical-${index}`, authorized ? 'alpha' : 'hidden', {
          status: authorized ? 'fenced' : 'active',
          expiresAt: past,
        });
      }
      const sessions = vi.spyOn(store, 'listSharedSessions');
      const quotas = vi.spyOn(store, 'listSlotQuotaStates');
      const expectedNodeIds = expectedScopeIds.map((scopeId) => `${scopeId}-runner`).sort();

      const result = await runners();
      expect(sessions.mock.calls).toEqual([[tenantId, undefined]]);
      expect(result.runners.map((runner) => runner.nodeId)).toEqual(expectedNodeIds);
      expect(result.runners.every((runner) => expectedScopeIds.includes(runner.scopeId))).toBe(
        true,
      );
      expect(quotas.mock.calls.map(([, nodeId]) => nodeId).sort()).toEqual(expectedNodeIds);
      expect(quotas.mock.calls.every(([tenant]) => tenant === tenantId)).toBe(true);

      sessions.mockClear();
      quotas.mockClear();
      const overview = await factory.execute('factory_overview', token, {}, 'overview-test');
      expect(sessions.mock.calls).toEqual([[tenantId, undefined]]);
      expect(overview.scopes).toEqual({
        total: expectedScopeIds.length,
        enabled: expectedScopeIds.length,
      });
      expect(overview.runners).toMatchObject({ online: expectedNodeIds.length, offline: 0 });
      expect(quotas.mock.calls.map(([, nodeId]) => nodeId).sort()).toEqual(expectedNodeIds);

      sessions.mockClear();
      quotas.mockClear();
      expect((await runners('alpha')).runners.map((runner) => runner.nodeId)).toEqual([
        'alpha-runner',
      ]);
      expect(sessions.mock.calls).toEqual([[tenantId, 'alpha']]);
      expect(quotas.mock.calls).toEqual([[tenantId, 'alpha-runner']]);

      sessions.mockClear();
      quotas.mockClear();
      credential.scopeIds = [];
      expect(await runners()).toEqual({ runners: [] });
      expect(sessions).not.toHaveBeenCalled();
      expect(quotas).not.toHaveBeenCalled();
    },
  );

  it('limits drain response assignments to the runner scope and refreshes subsequent views', async () => {
    const { store, factory, runners } = fixture();
    addRun(store, 'live', 'alpha', 'executing', [assignment('live')]);
    addRun(store, 'other-live', 'beta', 'executing', [
      assignment('other-live', 'beta-runner', 'beta'),
    ]);
    const scoped = vi.spyOn(store, 'listSharedRunsByScope');
    const result = await factory.execute(
      'factory_runner_drain',
      token,
      { nodeId: 'alpha-runner', draining: true, correlationId: 'drain-test' },
      'drain-test',
    );
    expect(scoped.mock.calls).toEqual([[tenantId, 'alpha']]);
    expect(result).toMatchObject({ state: 'draining', draining: true, busySlots: 1, maxSlots: 8 });
    expect((await runners('alpha')).runners).toEqual([result]);
  });

  it('retains active and suspect leases on terminal runs and omits settled assignments', async () => {
    const { store, runners } = fixture();
    for (const state of ['done', 'stopped', 'failed'] as const) {
      for (const leaseState of ['active', 'suspect', 'completed', 'reviewed', 'fenced'] as const) {
        const id = `${state}-${leaseState}`;
        addRun(store, id, 'alpha', state, [assignment(id, 'alpha-runner', 'alpha', leaseState)]);
      }
    }
    const result = await runners('alpha');
    expect(result.runners[0]?.busySlots).toBe(6);
    expect(result.runners[0]?.activeAssignments.map((slot) => slot.runId)).toEqual([
      'done-active',
      'done-suspect',
      'failed-active',
      'failed-suspect',
      'stopped-active',
      'stopped-suspect',
    ]);
  });

  it('queries only authorized scopes and preserves output with the optional scoped query absent', async () => {
    const { store, runners } = fixture();
    for (const scopeId of ['alpha', 'beta', 'hidden', 'repository-denied']) {
      const id = `${scopeId}-work`;
      addRun(store, id, scopeId, 'executing', [assignment(id, `${scopeId}-runner`, scopeId)]);
    }
    const scoped = vi.spyOn(store, 'listSharedRunsByScope');
    const sessions = vi.spyOn(store, 'listSharedSessions');
    const indexed = await runners();
    expect(scoped.mock.calls).toEqual([
      [tenantId, 'alpha'],
      [tenantId, 'beta'],
    ]);
    expect(sessions.mock.calls).toEqual([[tenantId, undefined]]);
    expect(indexed.runners.map((runner) => runner.scopeId)).toEqual(['alpha', 'beta']);
    const indexedAlpha = await runners('alpha');
    Reflect.set(store, 'listSharedRunsByScope', undefined);
    const broad = vi.spyOn(store, 'listSharedRuns');
    expect(await runners()).toEqual(indexed);
    expect(broad).toHaveBeenCalledTimes(1);
    expect(broad).toHaveBeenCalledWith(tenantId);
    expect(await runners('alpha')).toEqual(indexedAlpha);
    expect(broad).toHaveBeenCalledTimes(2);
  });

  it('filters fallback metadata before inspecting assignments and refuses unauthorized scopes', async () => {
    const { store, runners, credential } = fixture();
    addRun(store, 'visible', 'alpha', 'executing', [assignment('visible')]);
    const hidden = addRun(store, 'hidden-work', 'hidden');
    Reflect.set(store, 'listSharedRunsByScope', undefined);
    const readHiddenAssignments = vi.fn(() => {
      throw new Error('unauthorized assignments were inspected');
    });
    Object.defineProperty(hidden, 'coordination', { get: readHiddenAssignments });
    const list = store.listSharedRuns(tenantId).filter((run) => run.scopeId !== 'hidden');
    const broad = vi.spyOn(store, 'listSharedRuns').mockReturnValue([...list, hidden]);
    expect((await runners('alpha')).runners[0]?.busySlots).toBe(1);
    expect(readHiddenAssignments).not.toHaveBeenCalled();
    broad.mockClear();
    await expect(runners('hidden')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(runners('repository-denied')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(runners('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(broad).not.toHaveBeenCalled();
    credential.scopeIds = [];
    expect(await runners()).toEqual({ runners: [] });
    expect(broad).not.toHaveBeenCalled();
  });
});
