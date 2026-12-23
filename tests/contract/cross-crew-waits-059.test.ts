import { Value } from '@sinclair/typebox/value';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FactoryRunSummarySchema } from '../../src/contracts/factory-operator';
import { RunBoardProjectionSchema } from '../../src/contracts/mission-control';
import { sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { FakeClock } from '../../src/domain/clock';
import type { SharedConfiguration } from '../../src/domain/shared';
import type { WaitReason } from '../../src/domain/wave1-types';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { hash, scopeInput, tenant, tokens } from '../helpers/shared-026';

const peerWaits = [
  'waiting_on_peer_pact',
  'waiting_on_peer_run',
] as const satisfies readonly WaitReason[];
const runId = 'waiting-run';
const taskId = `${runId}:task`;

async function harness(store: Store, waitReason: WaitReason) {
  const clock = new FakeClock(new Date('2026-12-20T12:00:00.000Z'));
  const shared: SharedConfiguration = {
    collaborationId: 'collaboration',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    credentials: [
      {
        id: 'operator',
        audience: 'shared-v1',
        tokenHash: hash(tokens.operator),
        userId: 'operator',
        poolId: null,
        scopeIds: ['scope'],
        permissions: ['operator', 'audit'],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: [],
        capabilities: [],
        workspaces: [],
        maxConcurrent: 1,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    verifyRepository: async () => ({
      installationId: '10',
      repositoryId: '20',
      owner: 'owner',
      repository: 'repo',
    }),
  };
  const services = buildServices(
    { ...loadConfig({ AUTH_MODE: 'local' }), listenerProfile: 'shared', shared },
    store,
    clock,
  );
  await services.shared!.execute('scope_put', tokens.operator, scopeInput());
  const now = clock.now().toISOString();
  store.insertCrewRun({
    id: runId,
    tenantId: tenant,
    brief: 'Wait for peer coordination',
    workingContext: { repoPath: '/tmp', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
    state: 'executing',
    summary: null,
    createdAt: now,
    updatedAt: now,
  });
  store.putSharedRun({
    tenantId: tenant,
    runId,
    scopeId: 'scope',
    parentIssueId: '30',
    planningAttempt: 0,
    planningState: 'planned',
    projectionState: 'confirmed',
    stage: 'queued',
    waitReason,
    ownerNeeded: false,
    taskLabels: {
      [taskId]: {
        key: 'task',
        title: 'Peer-dependent work',
        capabilities: [],
        reviewCapabilities: [],
        integration: false,
      },
    },
    memberIdentities: [],
  });
  store.insertTask({
    id: taskId,
    tenantId: tenant,
    crewRunId: runId,
    description: 'Peer-dependent work',
    dependsOn: [],
    state: 'blocked',
    claimedBy: null,
    attempt: 0,
    createdAt: now,
    updatedAt: now,
  });
  const factory = new FactoryOperatorService(services);
  return {
    board: () => services.missionControl.getBoard(tenant, runId, new Set(['scope'])),
    status: () =>
      services.shared!.execute('status', tokens.operator, {
        contractVersion: '1.0',
        correlationId: 'status',
        runId,
      }),
    runs: () =>
      factory.execute(
        'factory_runs_list',
        tokens.operator,
        { correlationId: 'peer-waits', scopeId: 'scope' },
        'peer-waits',
      ),
  };
}

describe.each(
  ['memory', 'sqlite'].flatMap((kind) => peerWaits.map((waitReason) => ({ kind, waitReason }))),
)('059 $kind forward-compatible $waitReason', ({ kind, waitReason }) => {
  let store: Store;
  let h: Awaited<ReturnType<typeof harness>>;
  beforeEach(async () => {
    store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    h = await harness(store, waitReason);
  });
  afterEach(() => store?.close());

  it('accepts shared status and run views without an owner question', async () => {
    const view = await h.status();
    expect(view).toMatchObject({ waitReason, ownerNeeded: false });
    expect(view).not.toHaveProperty('questions');
    for (const name of ['RunView', 'StatusView']) {
      expect(conforms(sharedDefinition(name), view)).toBe(true);
      expect(Value.Check(sharedDefinition(name), view)).toBe(true);
    }
  });

  it('accepts a question-sync view with no owner question', () => {
    const view = { runId, waitReason, ownerNeeded: false, questions: [] };
    expect(conforms(sharedDefinition('QuestionSyncView'), view)).toBe(true);
    expect(Value.Check(sharedDefinition('QuestionSyncView'), view)).toBe(true);
  });

  it.each(['run', 'task', 'run diagnostic', 'task diagnostic', 'pulse'] as const)(
    'accepts the reason in the Mission Control %s contract',
    (location) => {
      const board = h.board();
      expect(Value.Check(RunBoardProjectionSchema, board)).toBe(true);
      const card = board.tasks[0]!;
      const diagnostic = { code: waitReason, detail: 'Waiting for peer coordination' };
      const view = {
        ...board,
        ...(location === 'run' ? { waitReason } : {}),
        ...(location === 'run diagnostic' ? { waitDiagnostic: diagnostic } : {}),
        tasks: [
          {
            ...card,
            ...(location === 'task' ? { waitReason } : {}),
            ...(location === 'task diagnostic' ? { waitDiagnostic: diagnostic } : {}),
            ...(location === 'pulse'
              ? {
                  assignee: {
                    actorId: 'worker',
                    githubLogin: null,
                    provider: null,
                    memberState: 'active',
                    pulse: {
                      phase: 'idle',
                      summary: null,
                      lastProgressAt: null,
                      silentSeconds: 0,
                      isSilent: false,
                      waitReason,
                    },
                  },
                }
              : {}),
          },
        ],
      };
      expect(Value.Check(RunBoardProjectionSchema, view)).toBe(true);
    },
  );

  it('accepts the reason in the factory summary contract', async () => {
    const { runs } = await h.runs();
    expect(Value.Check(FactoryRunSummarySchema, { ...runs[0], waitReason })).toBe(true);
  });

  it('preserves the reason in the factory projection without requiring the owner', async () => {
    const { runs } = await h.runs();
    expect(runs).toMatchObject([
      { runId, waitReason, ownerNeeded: false, counts: { needsAuthorTasks: 0 } },
    ]);
  });

  it('does not infer needs-author attention or create a question from the wait', async () => {
    const before = store.getSharedRun(tenant, runId);
    expect(h.board()).toMatchObject({
      ownerNeeded: false,
      attention: [],
      counts: { needsAuthorTasks: 0 },
      tasks: [{ taskId, ownerNeeded: false, attention: [] }],
    });
    await h.status();
    await h.runs();
    expect(store.listInput('question', { tenantId: tenant, runId })).toEqual([]);
    expect(store.getSharedRun(tenant, runId)).toEqual(before);
    expect(store.getTask(tenant, taskId)).toMatchObject({ state: 'blocked', dependsOn: [] });
  });
});
