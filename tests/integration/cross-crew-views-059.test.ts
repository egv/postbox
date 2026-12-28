import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { parseSharedInput, sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { FakeClock } from '../../src/domain/clock';
import type {
  CrossCrewDeclarations,
  CrossCrewDependency,
  CrossCrewPact,
} from '../../src/domain/cross-crew';
import type {
  SharedAssignmentRecord,
  SharedConfiguration,
  SharedOutcomeRecord,
  SharedRunRecord,
} from '../../src/domain/shared';
import type { TaskDecisionRecord } from '../../src/domain/wave1-types';
import { createSharedBridge } from '../../src/mcp/shared-bridge';
import { buildServices } from '../../src/services/container';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import {
  envelope,
  grantInput,
  hash,
  mcpResult,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';

const now = '2026-12-20T12:00:00.000Z';
const declarations: CrossCrewDeclarations = {
  territory: ['src/consumer'],
  contracts: ['PeerAPI'],
  peerRelations: [{ kind: 'sequence', targetRunId: 'peer', reason: 'Consume the peer API' }],
};
const dependency = (patch: Partial<CrossCrewDependency> = {}): CrossCrewDependency => ({
  depId: 'dependency',
  tenantId: tenant,
  scopeId: 'scope',
  dependentRunId: 'local',
  dependentTaskId: 'local:selected',
  upstreamRunId: 'peer',
  upstreamTaskId: 'peer:selected',
  gitMode: 'wait_only',
  state: 'waiting',
  createdAt: now,
  updatedAt: now,
  ...patch,
});
const pact = (): CrossCrewPact => ({
  pactId: 'pact',
  tenantId: tenant,
  scopeId: 'scope',
  proposerRunId: 'local',
  targetRunId: 'peer',
  arbiterMode: 'hybrid',
  kind: 'sequence',
  state: 'accepted',
  round: 1,
  expiresAt: '2026-12-20T12:10:00.000Z',
  decidedBy: 'cross-crew:hybrid',
  terms: {
    reason: 'Consume the peer API first',
    dependencies: [
      {
        dependentRunId: 'local',
        dependentTaskId: 'local:selected',
        upstreamRunId: 'peer',
        upstreamTaskId: 'peer:selected',
        gitMode: 'wait_only',
      },
    ],
  },
  createdAt: now,
  updatedAt: now,
});
const decision = (id: string, patch: Partial<TaskDecisionRecord> = {}): TaskDecisionRecord => ({
  id,
  tenantId: tenant,
  crewRunId: 'local',
  taskId: 'local:selected',
  decisionClass: 'B',
  question: 'How should this work coordinate?',
  choice: 'Sequence behind peer',
  rationale: 'Reuse the peer API',
  alternativesRejected: ['Implement independently'],
  decidedBy: 'cross-crew:hybrid',
  createdAt: now,
  ...patch,
});
const outcome = (patch: Partial<SharedOutcomeRecord> = {}): SharedOutcomeRecord => ({
  taskId: 'local:selected',
  attempt: 0,
  assignmentId: 'producer',
  outcome: 'completed',
  sourceDigest: hash('source'),
  evidenceDigest: hash('evidence'),
  checks: [{ name: 'test', status: 'pass', evidenceDigest: hash('evidence') }],
  checksDigest: hash('checks'),
  artifacts: [
    { kind: 'source' as const, digest: hash('source') },
    { kind: 'evidence' as const, digest: hash('evidence') },
  ].map((artifact) => ({
    ...artifact,
    uri: `https://artifacts.example/${artifact.kind}`,
    shareWithTaskIds: ['local:selected'],
  })),
  completedAt: now,
  ...patch,
});

/** Exercise the production bridge validator without opening a network listener. */
async function bridgeStatus(view: unknown) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cross-crew-views-059-')));
  const credentialFile = join(root, 'credential');
  const client = new Client({ name: 'cross-crew-views-059', version: '1.0' });
  const server = createSharedBridge({
    coordinatorUrl: 'https://coordinator.invalid',
    credentialFile,
    scopeId: 'scope',
    hostId: 'host',
    agentId: 'agent',
    maxConcurrent: 1,
    workspaces: [],
    profiles: [],
    artifactOrigins: [],
  });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async () =>
        new Response(JSON.stringify(view), { headers: { 'content-type': 'application/json' } }),
    );
  try {
    await writeFile(credentialFile, tokens.operator, { mode: 0o600 });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return await mcpResult(client, 'status', {
      contractVersion: '1.0',
      correlationId: 'views-059',
      runId: 'local',
    });
  } finally {
    fetch.mockRestore();
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}

const declarationLevels = ['run', 'task', 'relation', 'task relation'] as const;
function planWithContracts(level: (typeof declarationLevels)[number], contracts: unknown) {
  const fields = level.endsWith('relation')
    ? { peerRelations: [{ kind: 'sequence', targetRunId: 'peer', contracts }] }
    : { contracts };
  const taskScoped = level.startsWith('task');
  return {
    ...envelope('unicode-plan'),
    runId: 'local',
    expectedRevision: 0,
    sessionId: 'session',
    generation: 0,
    assignmentId: 'assignment',
    token: 't'.repeat(43),
    processInstanceId: 'planner',
    planningAttempt: 0,
    designManifestDigest: hash('design'),
    designReviewReceiptId: 'receipt',
    expectedDesignRegistryRevision: 0,
    ...(!taskScoped ? fields : {}),
    tasks: [
      {
        key: 'selected',
        title: 'Selected task',
        description: 'Implement the selected task',
        dependsOn: [],
        substantial: false,
        integration: true,
        role: 'worker',
        capabilities: [],
        reviewCapabilities: [],
        ...(taskScoped ? fields : {}),
      },
    ],
  };
}

async function harness(store: Store) {
  const clock = new FakeClock(new Date(now));
  const credentials: SharedConfiguration['credentials'] = ['operator', 'contributor'].map((id) => ({
    id,
    audience: 'shared-v1',
    tokenHash: hash(tokens[id as 'operator' | 'contributor']),
    userId: id,
    poolId: id === 'operator' ? null : 'pool-a',
    scopeIds: id === 'operator' ? ['scope', 'other-scope'] : ['scope'],
    permissions: id === 'operator' ? ['operator', 'audit'] : ['contribute', 'plan'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    roles: ['planner', 'worker', 'reviewer'],
    capabilities: ['typescript'],
    workspaces: [workspace],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  }));
  const services = buildServices(
    {
      ...loadConfig({ AUTH_MODE: 'local' }),
      listenerProfile: 'shared',
      shared: {
        collaborationId: 'collaboration',
        keyId: 'test-key',
        replayKey: Buffer.alloc(32, 7),
        credentials,
        artifactOrigins: ['https://artifacts.example'],
        verifyRepository: async () => ({
          installationId: '10',
          repositoryId: '20',
          owner: 'owner',
          repository: 'repo',
        }),
      },
    },
    store,
    clock,
  );
  const service = services.shared!;
  await service.execute('scope_put', tokens.operator, scopeInput());
  await service.execute('scope_put', tokens.operator, {
    ...scopeInput('other-scope'),
    scopeId: 'other-scope',
  });
  await service.execute('grant_put', tokens.contributor, grantInput());
  const { sessionId, generation } = (await service.execute(
    'host_register',
    tokens.contributor,
    registerInput(),
  )) as {
    sessionId: string;
    generation: number;
  };
  const session = { sessionId, generation };
  store.insertActor({
    id: 'coordinator',
    tenantId: tenant,
    kind: 'agent',
    displayName: 'Coordinator',
    createdAt: now,
  });
  function seed(runId: string, scopeId = 'scope', tenantId = tenant) {
    if (!store.getTenant(tenantId))
      store.insertTenant({ id: tenantId, name: tenantId, createdAt: now });
    store.insertCrewRun({
      id: runId,
      tenantId,
      brief: `Run ${runId}`,
      workingContext: { repoPath: '/tmp/views-059', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    const metadata: SharedRunRecord & CrossCrewDeclarations = {
      tenantId,
      runId,
      scopeId,
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
      coordination: {
        coordinatorActorId: 'coordinator',
        invitations: [],
        assignments: [],
        outcomes: [],
        reviewBindings: [],
        quarantines: [],
        recoveries: [],
        invitationGeneration: 0,
      },
    };
    for (const key of ['selected', 'unrelated']) {
      const taskId = `${runId}:${key}`;
      store.insertTask({
        id: taskId,
        tenantId,
        crewRunId: runId,
        description: key,
        dependsOn: [],
        state: key === 'selected' ? 'blocked' : 'ready',
        claimedBy: null,
        attempt: 0,
        createdAt: now,
        updatedAt: now,
      });
      metadata.taskLabels[taskId] = {
        key,
        title: key,
        capabilities: [],
        reviewCapabilities: [],
        integration: false,
      };
    }
    store.putSharedRun(metadata);
    return metadata;
  }
  seed('local');
  seed('peer');
  const status = async (runId = 'local', bearer = tokens.operator, withSession = false) =>
    (await service.execute('status', bearer, {
      contractVersion: '1.0',
      correlationId: 'views-059',
      runId,
      ...(withSession ? session : {}),
    })) as Record<string, unknown>;
  async function review(taskId = 'local:selected') {
    const metadata = store.getSharedRun(tenant, 'local')!;
    const task = store.getTask(tenant, taskId)!;
    store.updateTask({ ...task, state: 'completed' });
    const producer: SharedAssignmentRecord = {
      assignmentId: 'producer',
      kind: 'work',
      runId: 'local',
      scopeId: 'scope',
      taskId: task.id,
      attempt: 0,
      credentialId: 'worker',
      userId: 'worker',
      poolId: 'worker-pool',
      hostId: 'worker-host',
      agentId: 'worker-agent',
      sessionId: 'worker-session',
      generation: 1,
      memberId: 'worker-member',
      workspaceId: 'worker-workspace',
      tokenHash: hash('worker-token'),
      processInstanceId: 'worker-process',
      leaseRevision: 0,
      renewSequence: 0,
      progressSequence: 0,
      progressDigest: null,
      leaseExpiresAt: now,
      renewBy: now,
      noProgressDeadlineAt: now,
      continuousDeadlineAt: now,
      state: 'completed',
      requiredChecks: ['test'],
      createdAt: now,
      updatedAt: now,
      invitationMessageId: 'worker-invitation',
    };
    metadata.coordination!.assignments.push(producer);
    metadata.coordination!.outcomes.push(
      outcome({
        taskId,
        artifacts: outcome().artifacts.map((artifact) => ({
          ...artifact,
          shareWithTaskIds: [taskId],
        })),
      }),
    );
    metadata.coordination!.invitations.push({
      messageId: 'review-invitation',
      mailboxActorId: 'coordinator',
      kind: 'review',
      taskId: task.id,
      attempt: 0,
      sourceDigest: hash('source'),
      checksDigest: hash('checks'),
      state: 'active',
      eligibilityGeneration: 0,
    });
    store.putSharedRun(metadata);
    return (await service.execute('claim', tokens.contributor, {
      ...envelope('claim-review'),
      ...session,
      runId: 'local',
      taskId: task.id,
      kind: 'review',
      invitationMessageId: 'review-invitation',
      expectedAttempt: 0,
      expectedSourceDigest: hash('source'),
      processInstanceId: 'review-process',
    })) as Record<string, unknown>;
  }
  return { service, session, seed, status, review };
}

describe.each(['memory', 'sqlite'] as const)('%s cross-crew shared views', (kind) => {
  let store: Store;
  afterEach(() => store?.close());
  const setup = async () => {
    store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    return harness(store);
  };

  it('exposes accepted pacts to both endpoints with coordination settings and declarations', async () => {
    const h = await setup();
    const metadata = store.getSharedRun(tenant, 'local')!;
    Object.assign(metadata, declarations);
    Object.assign(metadata.taskLabels['local:selected']!, declarations);
    store.putSharedRun(metadata);
    const accepted = pact();
    store.putCrossCrewPact(accepted);
    for (const runId of ['local', 'peer']) {
      const view = await h.status(runId);
      expect(view.pacts).toEqual([accepted]);
      expect(view).toMatchObject({ coordinationMode: 'hybrid', pactTimeoutSeconds: 600 });
      expect(conforms(sharedDefinition('StatusView'), view)).toBe(true);
      expect(conforms(sharedDefinition('RunView'), view)).toBe(true);
    }
    expect(await h.status()).toMatchObject({
      ...declarations,
      tasks: expect.arrayContaining([
        expect.objectContaining({ taskId: 'local:selected', ...declarations }),
      ]),
    });
  });

  it.each(declarationLevels)(
    'preserves accepted Unicode %s contracts through the MCP bridge',
    async (level) => {
      const h = await setup();
      const contracts = [
        '🔧'.repeat(256),
        'a'.repeat(128) + '🔧'.repeat(128),
        'a'.repeat(255) + '\n',
        '\ud800'.repeat(256),
      ];
      const input = planWithContracts(level, contracts);
      const parsed = parseSharedInput('plan', input);
      expect(parsed).toEqual(input);
      const metadata = store.getSharedRun(tenant, 'local')!;
      const taskScoped = level.startsWith('task');
      const source = taskScoped ? parsed.tasks[0]! : parsed;
      const fields = level.endsWith('relation')
        ? { peerRelations: source.peerRelations }
        : { contracts: source.contracts };
      Object.assign(taskScoped ? metadata.taskLabels['local:selected']! : metadata, fields);
      store.putSharedRun(metadata);
      const view = await h.status();
      expect(view).toMatchObject(
        taskScoped
          ? {
              tasks: expect.arrayContaining([
                expect.objectContaining({ taskId: 'local:selected', ...fields }),
              ]),
            }
          : fields,
      );
      for (const name of ['RunView', 'StatusView']) {
        expect(conforms(sharedDefinition(name), view)).toBe(true);
      }
      expect(await bridgeStatus(view)).toEqual({ isError: false, body: view });
      for (const name of ['RunView', 'StatusView']) {
        expect(Value.Check(sharedDefinition(name), view)).toBe(true);
      }
    },
  );

  it.each(declarationLevels)(
    'retains the input and bridge bounds for invalid %s contracts',
    async (level) => {
      const h = await setup();
      for (const contracts of [
        ['🔧'.repeat(257)],
        ['a'.repeat(257)],
        ['a'.repeat(128) + '🔧'.repeat(129)],
        ['🔧'.repeat(256) + '\n'],
        ['\ud800'.repeat(257)],
        [''],
        [' \n\t'],
        [42],
        Array.from({ length: 33 }, () => 'API'),
      ]) {
        const input = planWithContracts(level, contracts);
        expect(() => parseSharedInput('plan', input)).toThrowError(
          expect.objectContaining({ code: 'BAD_REQUEST' }),
        );
        const metadata = store.getSharedRun(tenant, 'local')!;
        const fields = level.endsWith('relation')
          ? { peerRelations: [{ kind: 'sequence', targetRunId: 'peer', contracts }] }
          : { contracts };
        Object.assign(
          level.startsWith('task') ? metadata.taskLabels['local:selected']! : metadata,
          fields,
        );
        store.putSharedRun(metadata);
        const view = await h.status();
        for (const name of ['RunView', 'StatusView']) {
          expect(conforms(sharedDefinition(name), view)).toBe(false);
          expect(Value.Check(sharedDefinition(name), view)).toBe(false);
        }
        await expect(bridgeStatus(view)).rejects.toThrow('coordinator response unknown');
      }
    },
  );

  it('exposes waiting dependencies from either endpoint without changing readiness or ledger state', async () => {
    const h = await setup();
    const waiting = dependency();
    store.putCrossCrewDependency(waiting);
    const before = store.getSharedRun(tenant, 'local');
    for (const runId of ['local', 'peer']) {
      const view = await h.status(runId);
      expect(view.dependencies).toEqual([waiting]);
      expect(conforms(sharedDefinition('StatusView'), view)).toBe(true);
    }
    expect(await h.status()).toMatchObject({
      tasks: expect.arrayContaining([
        expect.objectContaining({ taskId: 'local:selected', state: 'blocked' }),
        expect.objectContaining({ taskId: 'local:unrelated', state: 'ready' }),
      ]),
    });
    expect(store.getSharedRun(tenant, 'local')).toEqual(before);
    expect(store.getCrossCrewDependency(tenant, 'scope', waiting.depId)).toEqual(waiting);
  });

  it('round-trips durable pact variants and dependency states without imposing declaration limits', async () => {
    const h = await setup();
    const base = pact();
    const records: CrossCrewPact[] = [
      base,
      {
        ...base,
        pactId: 'deduplicate',
        kind: 'deduplicate',
        terms: {
          reason: 'Reuse peer work',
          taskIds: ['local:selected'],
        },
      },
      {
        ...base,
        pactId: 'partition',
        kind: 'partition',
        state: 'proposed',
        decidedBy: undefined,
        terms: {
          reason: 'Split ownership',
          partitions: [
            { runId: 'local', territory: ['src/local'] },
            { runId: 'peer', taskIds: ['peer:selected'], territory: ['src/peer'] },
          ],
        },
      },
      {
        ...base,
        pactId: 'shared-contract',
        kind: 'shared_contract',
        state: 'countered',
        round: 2,
        terms: {
          reason: 'Combined contract inventory',
          contracts: Array.from({ length: 33 }, (_, index) => `${index}:${'x'.repeat(257)}`),
        },
      },
      {
        ...base,
        pactId: 'escalation',
        kind: 'escalate',
        state: 'escalated',
        terms: {
          reason: 'Resolve a product boundary',
          reasonCategory: 'user_behavior_scope',
          question: 'Which public behavior is required?',
          impactedBoundary: 'Peer API',
        },
      },
    ];
    records.forEach((record) => store.putCrossCrewPact(record));
    const dependencies = (['waiting', 'satisfied', 'upstream_failed', 'cancelled'] as const).map(
      (state) =>
        dependency({
          depId: `dependency-${state}`,
          state,
          dependentTaskId: undefined,
          upstreamTaskId: undefined,
          ...(state === 'satisfied'
            ? {
                gitMode: 'rebase_onto_peer',
                satisfiedBranch: 'postbox/run-peer',
                satisfiedSha: 'a'.repeat(40),
              }
            : {}),
        }),
    );
    dependencies.forEach((record) => store.putCrossCrewDependency(record));
    const view = await h.status();
    expect(view.pacts).toEqual(
      expect.arrayContaining(records.map((record) => JSON.parse(JSON.stringify(record)))),
    );
    expect(view.dependencies).toEqual(
      expect.arrayContaining(dependencies.map((record) => JSON.parse(JSON.stringify(record)))),
    );
    expect(conforms(sharedDefinition('StatusView'), view)).toBe(true);
    expect(conforms(sharedDefinition('CrossCrewPact'), { ...base, kind: 'partition' })).toBe(false);
    expect(
      conforms(sharedDefinition('CrossCrewDependency'), { ...dependency(), state: 'unknown' }),
    ).toBe(false);
  });

  it.each(['hybrid', 'team_lead'] as const)(
    'keeps %s coordinator Class B decisions in the digest without worker outcomes',
    async (mode) => {
      const h = await setup();
      const records = [
        decision('task-coordination', { decidedBy: `cross-crew:${mode}` }),
        decision('run-coordination', { taskId: null, decidedBy: `cross-crew:${mode}` }),
      ];
      records.forEach((record) => store.insertTaskDecision(record));
      expect((await h.status()).decisionsDigest).toEqual(expect.arrayContaining(records));
      expect((await h.status()).decisionsDigest).toHaveLength(2);
    },
  );

  it.each([false, true])(
    'includes run-level coordination in reviewer context (task decision: %s)',
    async (taskScoped) => {
      const h = await setup();
      const runDecision = decision('run-coordination', { taskId: null });
      const selected = decision('selected-coordination');
      const unrelated = decision('unrelated-coordination', { taskId: 'local:unrelated' });
      const peer = decision('peer-coordination', { crewRunId: 'peer', taskId: null });
      const workerRunDecision = decision('worker-run', {
        taskId: null,
        decidedBy: 'worker-member',
      });
      [runDecision, unrelated, peer, workerRunDecision, ...(taskScoped ? [selected] : [])].forEach(
        (record) => store.insertTaskDecision(record),
      );
      const assignment = await h.review();
      expect(assignment.decisions).toEqual(
        expect.arrayContaining(taskScoped ? [runDecision, selected] : [runDecision]),
      );
      expect(assignment.decisions).toHaveLength(taskScoped ? 2 : 1);
      expect(assignment.context).toContain(
        'Reopen them only for a requirement violation or a substantive defect',
      );
      expect(conforms(sharedDefinition('AssignmentView'), assignment)).toBe(true);
      expect((await h.status('local', tokens.contributor, true)).decisionsDigest).toContainEqual(
        runDecision,
      );
    },
  );

  it('preserves latest worker outcome filtering and task-scoped reviewer history', async () => {
    const h = await setup();
    const old = decision('old-worker', { choice: 'Old choice', decidedBy: 'worker-member' });
    const current = decision('current-worker', {
      choice: 'New choice',
      decidedBy: 'worker-member',
    });
    const coordinator = decision('coordinator', {
      ...current,
      id: 'coordinator',
      decidedBy: 'cross-crew:hybrid',
      createdAt: '2026-12-20T12:00:01.000Z',
    });
    const classC = decision('class-c', {
      decisionClass: 'C',
      taskId: null,
      decidedBy: 'github:@owner',
    });
    const unknownAuthor = decision('unknown-author', { decidedBy: 'cross-crew:unknown' });
    [old, current, coordinator, classC, unknownAuthor].forEach((record) =>
      store.insertTaskDecision(record),
    );
    const metadata = store.getSharedRun(tenant, 'local')!;
    metadata.coordination!.outcomes = [old, current].map((record, attempt) =>
      outcome({
        attempt,
        decisions: [
          {
            what: record.choice,
            why: record.rationale,
            alternative: record.alternativesRejected[0]!,
          },
        ],
      }),
    );
    store.putSharedRun(metadata);
    const digest = (await h.status()).decisionsDigest;
    expect(digest).toEqual(expect.arrayContaining([current, coordinator, classC]));
    expect(digest).toHaveLength(3);
    const assignment = await h.review();
    expect(assignment.decisions).toEqual(
      expect.arrayContaining([old, current, coordinator, classC, unknownAuthor]),
    );
    expect(assignment.decisions).toHaveLength(5);
    const failed = store.getSharedRun(tenant, 'local')!;
    failed.coordination!.outcomes.push(outcome({ attempt: 2, outcome: 'failed' }));
    store.putSharedRun(failed);
    expect((await h.status()).decisionsDigest).toEqual(
      expect.arrayContaining([coordinator, classC]),
    );
    expect((await h.status()).decisionsDigest).toHaveLength(2);
  });

  it('isolates records by tenant, scope, run participation and related endpoints', async () => {
    const h = await setup();
    h.seed('unrelated');
    h.seed('foreign-scope', 'other-scope');
    h.seed('foreign-tenant', 'scope', 'shared:foreign');
    store.putCrossCrewPact(pact());
    store.putCrossCrewDependency(dependency());
    for (const [suffix, patch] of [
      ['tenant', { tenantId: 'shared:foreign' }],
      ['scope', { scopeId: 'other-scope' }],
      ['unrelated', { proposerRunId: 'unrelated', targetRunId: 'peer' }],
    ] as const)
      store.putCrossCrewPact({ ...pact(), ...patch, pactId: `pact-${suffix}` });
    for (const [suffix, patch] of [
      ['tenant', { tenantId: 'shared:foreign' }],
      ['scope', { scopeId: 'other-scope' }],
      ['unrelated', { dependentRunId: 'unrelated', upstreamRunId: 'peer' }],
    ] as const)
      store.putCrossCrewDependency(dependency({ ...patch, depId: `dep-${suffix}` }));
    expect(await h.status()).toMatchObject({ pacts: [pact()], dependencies: [dependency()] });
    await expect(h.status('local', tokens.contributor)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(h.status('local', tokens.contributor, true)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(h.status('foreign-scope', tokens.contributor, true)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(h.status('foreign-tenant')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // A reviewer of independent work can observe this run's waiting dependency
    // without inheriting its hold or gaining access to foreign records.
    await h.review('local:unrelated');
    expect(await h.status('local', tokens.contributor, true)).toMatchObject({
      pacts: [pact()],
      dependencies: [dependency()],
    });
  });

  it('keeps new fields optional for legacy responses and omits absent declarations and ledgers', async () => {
    const h = await setup();
    const scope = store.getSharedScope(tenant, 'scope')!;
    delete scope.coordinationMode;
    delete scope.pactTimeoutSeconds;
    store.putSharedScope(scope);
    const view = await h.status();
    expect(view).toMatchObject({ coordinationMode: 'hybrid', pactTimeoutSeconds: 600 });
    for (const field of [
      'territory',
      'contracts',
      'peerRelations',
      'pacts',
      'dependencies',
      'decisionsDigest',
    ])
      expect(view).not.toHaveProperty(field);
    const legacy = { ...view };
    delete legacy.coordinationMode;
    delete legacy.pactTimeoutSeconds;
    expect(conforms(sharedDefinition('StatusView'), legacy)).toBe(true);
    expect(conforms(sharedDefinition('RunView'), legacy)).toBe(true);
    expect(store.getSharedScope(tenant, 'scope')).toEqual(scope);
  });
});
