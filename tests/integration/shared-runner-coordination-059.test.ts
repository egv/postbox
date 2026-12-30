import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeDriver } from '../../src/adapters/providers/claude-code';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import type { WorktreeSlot, WorktreeSlotPool } from '../../src/adapters/worktree-slots';
import { loadConfig } from '../../src/config/config';
import { poolInviteContract } from '../../src/contracts/runner-pool';
import { sharedCatalog } from '../../src/contracts/shared';
import { FakeClock } from '../../src/domain/clock';
import type { SharedConfiguration, SharedPlannerProposal } from '../../src/domain/shared';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { CrossCrewBulletins } from '../../src/services/cross-crew-bulletins';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { sharedServiceAccess } from '../../src/services/shared-access';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { installPactQuestionProjection } from '../helpers/cross-crew-pact-059';
import {
  envelope,
  grantInput,
  hash,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';

type RunnerInternals = {
  pool: WorktreeSlotPool;
  prepareTurnkeyRun: SharedRunner['prepareTurnkeyRun'];
  jobs: Map<string, Parameters<SharedRunner['startExecution']>[0]>;
  peerClaimPreparations: Map<string, { settled: boolean; ready: boolean }>;
  renew: SharedRunner['renew'];
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function harness(kind: 'memory' | 'sqlite', oneSlotPerHost = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-runner-coordination-')));
  const store: Store = kind === 'memory' ? new MemoryStore() : new SqliteStore(join(root, 'db'));
  const clock = new FakeClock(new Date('2026-12-20T12:00:00.000Z'));
  const workspaces = [workspace, { ...workspace, id: 'planner-2' }, { ...workspace, id: 'worker' }];
  const manifestDigest = hash('accepted design');
  const identity = { installationId: '10', repositoryId: '20', owner: 'owner', repository: 'repo' };
  // Admission reads only these methods; no network or listener is used.
  const github: Pick<
    NonNullable<SharedConfiguration['github']>,
    'verifyRepository' | 'getIssue'
  > = {
    verifyRepository: async () => identity,
    getIssue: async (_scope, number) => ({
      id: String(number),
      number,
      title: number === 30 ? 'Billing schema' : 'Billing consumer',
      body: 'Private full issue context',
      labels: ['crew'],
      state: 'open',
      pullRequest: false,
      appCreator: false,
    }),
  };
  const config: SharedConfiguration = {
    collaborationId: 'collaboration',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    credentials: (['operator', 'contributor'] as const).map((id) => ({
      id,
      audience: 'shared-v1',
      tokenHash: hash(tokens[id]),
      userId: id,
      poolId: id === 'operator' ? null : 'pool-a',
      scopeIds: id === 'operator' ? ['scope', 'other-scope'] : ['scope'],
      permissions: id === 'operator' ? ['operator', 'audit'] : ['contribute', 'plan'],
      repositories: [{ installationId: '10', repositoryId: '20' }],
      roles: ['planner', 'worker', 'reviewer'],
      capabilities: ['typescript'],
      workspaces,
      maxConcurrent: 3,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    })),
    acceptedDesigns: [
      {
        receiptId: 'design',
        registryRevision: 1,
        enabled: true,
        authorizedScopeIds: ['scope'],
        receipt: {
          id: 'design',
          runId: 'design-run',
          taskId: 'design-task',
          attempt: 0,
          authorMemberId: 'design-author',
          reviewerMemberId: 'design-reviewer',
          reviewerUserId: 'design-review-user',
          manifestDigest,
          decision: 'SHIP',
          proofEvidenceDigest: hash('proof'),
          validatedByOperatorId: 'operator',
        },
      },
    ],
    verifyRepository: async () => identity,
    github: github as SharedConfiguration['github'],
  };
  const services = buildServices(
    { ...loadConfig({ AUTH_MODE: 'local' }), listenerProfile: 'shared', shared: config },
    store,
    clock,
  );
  const service = services.shared!;
  await service.execute('scope_put', tokens.operator, scopeInput());
  await service.execute('scope_put', tokens.operator, {
    ...scopeInput('other-scope'),
    scopeId: 'other-scope',
  });
  await service.execute('grant_put', tokens.contributor, {
    ...grantInput(),
    workspaces,
    maxConcurrent: 3,
  });
  await service.webhooks.stop();
  const app = buildApp(services);
  const pool = new PoolInvitesService({
    store,
    shared: config,
    clock,
    bus: services.bus,
    coordinatorUrl: 'https://coordinator.invalid',
    binaryBaseUrl: 'https://artifacts.invalid',
    verifyGitHubIdentity: async () => null,
  });
  app.post(
    poolInviteContract.quotaRelease.path,
    { schema: { response: { 200: poolInviteContract.quotaRelease.outputSchema } } },
    (request) => pool.releaseQuota(tokens.contributor, request.body),
  );
  app.post(
    poolInviteContract.gitState.path,
    { schema: { response: { 200: poolInviteContract.gitState.outputSchema } } },
    (request) => pool.gitState(tokens.contributor, request.body),
  );
  await app.ready();
  const requests: Array<{ operation: string; body: Record<string, unknown> }> = [];
  let loseNextResponse = false;
  let loseNextCompletion = false;
  // Exercise the real HTTP schemas and services in process; never bind a socket.
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://coordinator.invalid') throw new Error('unexpected network request');
    const operation =
      url.pathname === poolInviteContract.quotaRelease.path
        ? 'quota_release'
        : url.pathname === poolInviteContract.gitState.path
          ? 'git_state'
          : sharedCatalog
              .find((tool) => tool.http.path === url.pathname)
              ?.name.slice('postbox_shared_'.length);
    if (!operation) throw new Error('unexpected coordinator path: ' + url.pathname);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ operation, body });
    const response = await app.inject({
      method: 'POST',
      url: url.pathname,
      headers: { authorization: `Bearer ${tokens.contributor}` },
      payload: body,
    });
    if (operation === 'pact_respond' && response.statusCode === 200 && loseNextResponse) {
      loseNextResponse = false;
      throw new Error('simulated response lost after durable commit');
    }
    if (
      operation === 'coordination_complete' &&
      response.statusCode === 200 &&
      loseNextCompletion
    ) {
      loseNextCompletion = false;
      throw new Error('simulated completion lost after durable commit');
    }
    return new Response(response.body, {
      status: response.statusCode,
      headers: { 'content-type': 'application/json' },
    });
  });
  const queuePath = join(root, 'provider-queue.json');
  const logPath = join(root, 'provider-turns.jsonl');
  const executable = join(root, 'fake-claude');
  await writeFile(queuePath, '[]');
  await writeFile(logPath, '');
  await writeFile(
    executable,
    String.raw`#!${process.execPath}
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
const queue = JSON.parse(fs.readFileSync(${JSON.stringify(queuePath)}, 'utf8'));
const result = queue.shift();
fs.writeFileSync(${JSON.stringify(queuePath)}, JSON.stringify(queue));
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({prompt, args: process.argv.slice(2)}) + '\n');
if (!result) { process.stderr.write('Unexpected provider turn'); process.exit(2); }
fs.writeSync(1, JSON.stringify({type:'result', subtype:'success', session_id:'fixture-provider', structured_output:result}) + '\n');
`,
  );
  await chmod(executable, 0o700);
  const credentialFile = join(root, 'credential');
  await writeFile(credentialFile, tokens.contributor, { mode: 0o600 });
  const driver = new ClaudeCodeDriver({ executable });
  const runProvider = driver.executeTurn.bind(driver);
  const executeTurn = vi.spyOn(driver, 'executeTurn');
  const events: Array<Readonly<Record<string, unknown>>> = [];
  function makeRunner(hostId: string, workspaceIds: string[]) {
    const runnerConfig: RunnerConfiguration = {
      coordinatorUrl: 'https://coordinator.invalid',
      credentialFile,
      scopeId: 'scope',
      hostId,
      agentId: 'agent-a',
      maxConcurrent: oneSlotPerHost ? 1 : 3,
      capabilities: ['typescript'],
      acceptedDesignReceiptId: 'design',
      artifactOrigins: [],
      workspaces: workspaces
        .filter((row) => workspaceIds.includes(row.id))
        .map((row) => ({ ...row, root: join(root, row.id) })),
      profiles: [
        {
          role: 'planner',
          provider: driver.id,
          transport: 'cli',
          executable,
          args: [],
          allowedEnvKeys: [],
        },
      ],
    };
    const runner = new SharedRunner(runnerConfig, {
      now: () => clock.now().getTime(),
      onEvent: (event) => events.push(event),
      turnkey: {
        driver,
        postboxHome: join(root, 'pool'),
        repoScope: 'owner/repo',
        remoteUrl: join(root, 'remote.git'),
        loadCharter: async () => null,
        quota: { memoryProbe: () => 8192, clock },
      },
    });
    const internal = runner as unknown as RunnerInternals;
    // Git workspace setup is unrelated to negotiation. Keep actual runner scheduling,
    // provider spawning/parsing, schemas, claims, leases, durable pacts and bus delivery.
    const baseSha = 'a'.repeat(40);
    vi.spyOn(internal, 'prepareTurnkeyRun').mockImplementation(async (runId) => ({
      crewRunId: runId,
      tenantId: 'scope',
      baseBranch: 'fixture',
      baseSha,
      integrationBranch: 'fixture',
      integrationSha: baseSha,
      updatedAt: clock.now().toISOString(),
    }));
    vi.spyOn(internal.pool, 'claimWork').mockImplementation(
      async (input): Promise<WorktreeSlot> => ({
        ...input,
        leaseId: 'slot-' + input.taskId,
        path: root,
        repositoryPath: root,
        role: 'worker',
        branch: 'fixture',
        baseSha,
        reviewedSha: null,
      }),
    );
    vi.spyOn(internal.pool, 'verifySlot').mockResolvedValue(undefined);
    vi.spyOn(internal.pool, 'recordProviderProcess').mockImplementation(() => {});
    vi.spyOn(internal.pool, 'recordBbDispatch').mockImplementation(() => {});
    vi.spyOn(internal.pool, 'release').mockResolvedValue(null);
    return runner;
  }
  const runner = makeRunner(
    'host-a',
    oneSlotPerHost ? [workspace.id] : workspaces.map((row) => row.id),
  );
  const runners = [runner];
  let selectedRunner = runner;
  const projection = installPactQuestionProjection(config);
  cleanups.push(async () => {
    await Promise.all(runners.map((item) => item.stop()));
    await app.close();
    await service.webhooks.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const enqueue = async (outcome: object) => {
    const queue = JSON.parse(await readFile(queuePath, 'utf8')) as unknown[];
    queue.push(outcome);
    await writeFile(queuePath, JSON.stringify(queue));
  };
  async function admit(number: number) {
    return (
      (await service.execute('admit', tokens.operator, {
        ...envelope('admit-' + number),
        scopeId: 'scope',
        parentIssueId: String(number),
        parentIssueNumber: number,
      })) as { runId: string }
    ).runId;
  }
  const metadata = (runId: string) => store.getSharedRun(tenant, runId)!;
  const taskId = (runId: string, key: string) =>
    Object.entries(metadata(runId).taskLabels).find(([, label]) => label.key === key)![0];
  const pact = () => store.listCrossCrewPacts(tenant, 'scope')[0]!;
  const turn = async () => {
    const target = oneSlotPerHost && pact()?.round === 2 ? runners[1]! : selectedRunner;
    await target.step();
    await target.settle();
    const internal = target as unknown as RunnerInternals;
    if (
      [...internal.peerClaimPreparations.values()].some((entry) => entry.settled && entry.ready)
    ) {
      await target.step();
      await target.settle();
    }
  };
  const logs = async () =>
    (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { prompt: string; args: string[] });
  const older = await admit(30);
  await enqueue(plan(older));
  await turn();
  expect(metadata(older).planningState, JSON.stringify(events)).toBe('planned');
  clock.advanceMs(1000);
  const newer = await admit(31);
  if (oneSlotPerHost) {
    selectedRunner = makeRunner('host-b', ['planner-2']);
    runners.push(selectedRunner);
  }
  const proposal = plan(newer);
  proposal.tasks[0]!.peerRelations = [
    { kind: 'partition', targetRunId: older, territory: ['src/newer'] },
  ];
  await enqueue(proposal);
  await turn();
  expect(metadata(newer).planningState, JSON.stringify(events)).toBe('planned');
  expect(pact(), JSON.stringify(events)).toMatchObject({
    state: 'proposed',
    round: 1,
    proposerRunId: newer,
    targetRunId: older,
  });
  selectedRunner = runner;
  return {
    runner,
    service,
    store,
    clock,
    bus: services.bus,
    events,
    requests,
    loseNextPactResponse: () => {
      loseNextResponse = true;
    },
    loseNextCompletion: () => {
      loseNextCompletion = true;
    },
    publishBulletin: (milestoneId: string) =>
      sharedServiceAccess(
        { credentialId: 'operator', userId: 'operator', poolId: null, tenantId: tenant },
        'scope',
        'reconcile',
      )(() =>
        new CrossCrewBulletins(store, clock, services.bus, tenant).publish({
          scopeId: 'scope',
          sourceRunId: newer,
          milestoneId,
          kind: 'peer_contract_changed',
          summary: `Review peer milestone ${milestoneId}`,
          paths: ['src/common/api.ts'],
        }),
      )[0]!,
    executeTurn,
    runProvider,
    logs,
    enqueue,
    turn,
    older,
    newer,
    metadata,
    taskId,
    pact,
    projection,
  };
}

function plan(runId: string): SharedPlannerProposal {
  const task = {
    key: 'schema',
    title: 'Shared schema',
    description: 'Implement billing schema',
    dependsOn: [],
    substantial: false,
    integration: false,
    role: 'worker' as const,
    capabilities: [],
    reviewCapabilities: [],
    territory: ['src/common'],
    contracts: ['API.v1'],
  };
  return {
    territory: ['src/common'],
    contracts: ['API.v1'],
    tasks: [
      task,
      {
        ...task,
        key: 'independent',
        title: 'Independent documentation',
        territory: ['docs/independent/' + runId],
        contracts: [],
      },
      {
        ...task,
        key: 'integration',
        title: 'Integrate',
        integration: true,
        dependsOn: ['schema', 'independent'],
        territory: ['src/integration/' + runId],
        contracts: [],
      },
    ],
  };
}

function coordinationInvitation(h: Awaited<ReturnType<typeof harness>>, runId: string) {
  return h
    .metadata(runId)
    .coordination!.invitations.find(
      (row) => row.kind === 'coordination' && row.state === 'active',
    )!;
}

function expectAcknowledged(
  h: Awaited<ReturnType<typeof harness>>,
  invitation: ReturnType<typeof coordinationInvitation>,
) {
  expect(
    h.store.getDeliveryForMessageAndRecipient(
      tenant,
      invitation.messageId,
      invitation.mailboxActorId,
    )?.state,
  ).toBe('acknowledged');
  const respond = h.requests.findIndex(({ operation, body }) =>
    invitation.coordinationKind === 'bulletin'
      ? operation === 'coordination_complete' && body.assignmentId === invitation.assignmentId
      : operation === 'pact_respond' && body.expectedRound === invitation.pactRound,
  );
  const ack = h.requests.findIndex(
    ({ operation, body }) =>
      operation === 'inbox_ack' &&
      Array.isArray(body.messageIds) &&
      body.messageIds.includes(invitation.messageId),
  );
  expect(respond).toBeGreaterThan(-1);
  expect(ack).toBeGreaterThan(respond);
}

describe.each(['memory', 'sqlite'] as const)(
  '%s runner pact lifecycle through actual provider',
  (kind) => {
    it('presents the claimed bulletin snapshot to the pact Planner before consuming it', async () => {
      const h = await harness(kind);
      const bulletin = h.publishBulletin('attached-to-pact');
      await h.enqueue({ action: 'accept' });
      await h.turn();
      expect(h.pact().state).toBe('accepted');
      const prompt = (await h.logs()).at(-1)!.prompt;
      expect(prompt).toContain(bulletin.summary);
      expect(prompt).toContain(bulletin.bulletinId);
      expect(prompt).toContain('src/common/api.ts');
      expect(h.metadata(h.older).pendingBulletins).toEqual([]);
    });

    it('completes and retries a bulletin-only turn, renews its snapshot and unblocks a queued pact', async () => {
      const h = await harness(kind);
      await h.enqueue({ action: 'accept' });
      await h.turn();
      const first = h.publishBulletin('bulletin-only');
      let originalTasks = h.store.listTasks(h.older);
      const originalReservations = h.store.listHeldReservations(tenant);
      const internal = h.runner as unknown as RunnerInternals;
      let secondPactId: string | undefined;
      let laterId: string | undefined;
      h.executeTurn.mockImplementationOnce(async (input) => {
        const job = [...internal.jobs.values()].find(
          (row) => row.assignment.kind === 'coordination' && !row.done && !row.fenced,
        )!;
        await internal.renew(job);
        expect(job.fenced, JSON.stringify(h.events)).toBe(false);
        const later = h.publishBulletin('arrived-during-execution');
        laterId = later.bulletinId;
        const planner = [...internal.jobs.values()].find(
          (row) => row.assignment.kind === 'planning' && row.assignment.runId === h.newer,
        )!.assignment;
        const pact = (await h.service.execute('pact_propose', tokens.contributor, {
          ...envelope('pact-behind-bulletin'),
          sessionId: planner.sessionId,
          generation: planner.generation,
          runId: planner.runId,
          assignmentId: planner.assignmentId,
          processInstanceId: planner.processInstanceId,
          token: planner.token,
          expectedRevision: h.store.getCrewRevision(tenant, h.newer),
          targetRunId: h.older,
          proposal: {
            kind: 'shared_contract',
            terms: { reason: 'Confirm the shared API', contracts: ['API.v1'] },
          },
        })) as { pactId: string };
        secondPactId = pact.pactId;
        originalTasks = h.store.listTasks(h.older);
        expect(
          h
            .metadata(h.older)
            .coordination!.invitations.filter(
              (row) => row.kind === 'coordination' && row.state !== 'retired',
            ),
        ).toHaveLength(1);
        expect(input.prompt).toContain(first.summary);
        expect(input.prompt).not.toContain(later.summary);
        return h.runProvider(input);
      });
      h.loseNextCompletion();
      await h.enqueue({ action: 'no_action' });
      await h.turn();
      const completions = h.requests.filter(
        ({ operation }) => operation === 'coordination_complete',
      );
      expect(completions, JSON.stringify(h.events)).toHaveLength(2);
      expect(completions[1]!.body).toEqual(completions[0]!.body);
      const completed = h
        .metadata(h.older)
        .coordination!.assignments.find(
          (row) => row.assignmentId === completions[0]!.body.assignmentId,
        )!;
      expect(completed).toMatchObject({ state: 'completed', coordinationKind: 'bulletin' });
      expect(completed.bulletinBatch?.bulletinIds).toEqual([first.bulletinId]);
      expect(h.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: 'lease_renew',
            body: expect.objectContaining({
              assignmentId: completed.assignmentId,
              coordinationKind: 'bulletin',
              bulletinBatch: completed.bulletinBatch,
            }),
          }),
        ]),
      );
      const invitation = h
        .metadata(h.older)
        .coordination!.invitations.find((row) => row.assignmentId === completed.assignmentId)!;
      expectAcknowledged(h, invitation);
      expect(h.metadata(h.older).pendingBulletins?.map((row) => row.bulletinId)).toEqual([laterId]);
      expect(h.store.listTasks(h.older)).toEqual(originalTasks);
      expect(h.store.listHeldReservations(tenant)).toEqual(originalReservations);
      expect(coordinationInvitation(h, h.older).pactId).toBe(secondPactId);
      await h.enqueue({ action: 'accept' });
      await h.turn();
      expect(h.store.getCrossCrewPact(tenant, 'scope', secondPactId!)?.state).toBe('accepted');
      expect((await h.logs()).at(-1)!.prompt).toContain('arrived-during-execution');
      expect(h.metadata(h.older).pendingBulletins).toEqual([]);
    });

    it('reclaims a quota-released bulletin with later arrivals after the provider cooldown', async () => {
      const h = await harness(kind);
      await h.enqueue({ action: 'accept' });
      await h.turn();
      const first = h.publishBulletin('before-quota');
      const internal = h.runner as unknown as RunnerInternals;
      const planners = [...internal.jobs.values()].filter(
        (job) => job.assignment.kind === 'planning',
      );
      const tasks = h.store.listTasks(h.older);
      const reservations = h.store.listHeldReservations(tenant);
      let laterId: string | undefined;
      h.executeTurn.mockImplementationOnce(async () => {
        laterId = h.publishBulletin('during-quota').bulletinId;
        return {
          kind: 'quota',
          sessionId: null,
          quota: {
            provider: 'claude-code',
            state: 'paused_limit',
            utilizationPct: null,
            resetsAt: new Date(h.clock.now().getTime() + 1000).toISOString(),
            reason: 'Quota exhausted',
            updatedAt: h.clock.now().toISOString(),
          },
        };
      });
      await h.turn();
      const releases = h.requests.filter(({ operation }) => operation === 'quota_release');
      expect(releases, JSON.stringify(h.events)).toHaveLength(1);
      const released = h
        .metadata(h.older)
        .coordination!.assignments.find(
          (row) => row.assignmentId === releases[0]!.body.assignmentId,
        )!;
      expect(released).toMatchObject({ state: 'fenced', coordinationKind: 'bulletin' });
      expect(releases[0]!.body).toMatchObject({
        assignmentId: released.assignmentId,
        coordinationKind: 'bulletin',
        bulletinBatch: { bulletinIds: [first.bulletinId] },
      });
      expect(h.requests.filter(({ operation }) => operation === 'coordination_complete')).toEqual(
        [],
      );
      expect(h.metadata(h.older).pendingBulletins?.map((row) => row.bulletinId)).toEqual([
        first.bulletinId,
        laterId,
      ]);
      const turnsBeforeCooldown = h.executeTurn.mock.calls.length;
      await h.turn();
      expect(h.executeTurn).toHaveBeenCalledTimes(turnsBeforeCooldown);
      h.clock.advanceMs(1000);
      await h.enqueue({ action: 'no_action' });
      await h.turn();
      const completed = h
        .metadata(h.older)
        .coordination!.assignments.find(
          (row) => row.coordinationKind === 'bulletin' && row.state === 'completed',
        )!;
      expect(completed, JSON.stringify(h.events)).toBeDefined();
      expect(completed.assignmentId).not.toBe(released.assignmentId);
      expect(completed.bulletinBatch?.bulletinIds).toEqual([first.bulletinId, laterId]);
      expectAcknowledged(
        h,
        h
          .metadata(h.older)
          .coordination!.invitations.find((row) => row.assignmentId === completed.assignmentId)!,
      );
      expect(h.metadata(h.older).pendingBulletins).toEqual([]);
      expect(h.store.listTasks(h.older)).toEqual(tasks);
      expect(h.store.listHeldReservations(tenant)).toEqual(reservations);
      for (const planner of planners) {
        expect(planner.waiting).toBe(true);
        expect(planner.controller.signal.aborted).toBe(false);
      }
    });

    it('fences a recovered bulletin turn and completes its replacement with later arrivals', async () => {
      const h = await harness(kind);
      await h.enqueue({ action: 'accept' });
      await h.turn();
      const first = h.publishBulletin('before-recovery');
      const internal = h.runner as unknown as RunnerInternals;
      const tasks = h.store.listTasks(h.older);
      const reservations = h.store.listHeldReservations(tenant);
      let recoveredJob: Parameters<SharedRunner['startExecution']>[0] | undefined;
      let laterId: string | undefined;
      h.executeTurn.mockImplementationOnce(async (input) => {
        recoveredJob = [...internal.jobs.values()].find(
          (job) => job.assignment.coordinationKind === 'bulletin' && !job.done && !job.fenced,
        )!;
        laterId = h.publishBulletin('during-recovery').bulletinId;
        const { assignment } = recoveredJob;
        await h.service.execute('recover', tokens.operator, {
          ...envelope('recover-runner-bulletin'),
          runId: h.older,
          assignmentId: assignment.assignmentId,
          expectedRevision: h.store.getCrewRevision(tenant, h.older),
          expectedLeaseRevision: assignment.leaseRevision,
          proofKind: 'verified_stop',
          replacementWorkspaceId: 'worker',
          proofEvidenceDigest: hash('coordination provider stopped'),
          note: 'Recover the interrupted bulletin turn',
        });
        return h.runProvider(input);
      });
      await h.enqueue({ action: 'no_action' });
      await h.turn();
      expect(recoveredJob).toBeDefined();
      expect(recoveredJob!.controller.signal.aborted, JSON.stringify(h.events)).toBe(true);
      expect(recoveredJob!.fenced).toBe(true);
      expect(h.requests.filter(({ operation }) => operation === 'coordination_complete')).toEqual(
        [],
      );
      expect(h.metadata(h.older).pendingBulletins?.map((row) => row.bulletinId)).toEqual([
        first.bulletinId,
        laterId,
      ]);
      await h.enqueue({ action: 'no_action' });
      await h.turn();
      const completed = h
        .metadata(h.older)
        .coordination!.assignments.find(
          (row) => row.coordinationKind === 'bulletin' && row.state === 'completed',
        )!;
      expect(completed, JSON.stringify(h.events)).toBeDefined();
      expect(completed.assignmentId).not.toBe(recoveredJob!.assignment.assignmentId);
      expect(completed.bulletinBatch?.bulletinIds).toEqual([first.bulletinId, laterId]);
      expectAcknowledged(
        h,
        h
          .metadata(h.older)
          .coordination!.invitations.find((row) => row.assignmentId === completed.assignmentId)!,
      );
      expect(h.metadata(h.older).pendingBulletins).toEqual([]);
      expect(h.store.listTasks(h.older)).toEqual(tasks);
      expect(h.store.listHeldReservations(tenant)).toEqual(reservations);
    });

    it('proposes from a real plan, counters, accepts and durably acknowledges both rounds', async () => {
      const h = await harness(kind);
      const first = coordinationInvitation(h, h.older);
      expect(h.store.getMessage(tenant, first.messageId)?.body).toMatchObject({
        kind: 'coordination_request',
        pactId: h.pact().pactId,
        pactRound: 1,
      });
      expect(h.store.getTask(tenant, h.taskId(h.newer, 'schema'))?.state).toBe('blocked');
      h.loseNextPactResponse();
      await h.enqueue({
        action: 'counter',
        proposal: {
          kind: 'shared_contract',
          terms: { reason: 'One versioned billing API', contracts: ['API.v2'] },
        },
      });
      await h.turn();
      expect(h.pact(), JSON.stringify(h.events)).toMatchObject({ state: 'countered', round: 2 });
      expectAcknowledged(h, first);
      const retries = h.requests.filter(({ operation }) => operation === 'pact_respond');
      expect(retries).toHaveLength(2);
      expect(retries[1]!.body).toEqual(retries[0]!.body);
      const second = coordinationInvitation(h, h.newer);
      expect(second).toMatchObject({ pactRound: 2, pactId: first.pactId });
      await h.enqueue({ action: 'accept' });
      await h.turn();
      expect(h.pact(), JSON.stringify(h.events)).toMatchObject({
        state: 'accepted',
        round: 2,
        kind: 'shared_contract',
        terms: { contracts: ['API.v2'] },
      });
      expectAcknowledged(h, second);
      for (const runId of [h.older, h.newer]) {
        expect(h.store.getTask(tenant, h.taskId(runId, 'schema'))?.state).toBe('ready');
        expect(h.metadata(runId).waitReason).toBe('none');
        expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(1);
      }
      expect(h.executeTurn.mock.calls.map(([turn]) => turn.mode)).toEqual([
        undefined,
        undefined,
        'coordination',
        'coordination',
      ]);
      const logs = await h.logs();
      expect(logs).toHaveLength(4);
      for (const log of logs.slice(2)) {
        expect(log.args).toContain('--json-schema');
        expect(log.prompt).toContain('API.v1');
        expect(log.prompt).not.toContain(tokens.contributor);
      }
      await h.turn();
      expect(await h.logs()).toHaveLength(4);
    });

    it('coordinates with a parked Planner at maxConcurrent=1 and processes its later planning wake', async () => {
      const h = await harness(kind, true);
      const planner = h
        .metadata(h.older)
        .coordination!.assignments.find((row) => row.kind === 'planning')!;
      expect(h.store.getSharedSession(tenant, planner.sessionId)?.maxConcurrent).toBe(1);
      const invitation = coordinationInvitation(h, h.older);
      await h.enqueue({ action: 'accept' });
      await h.turn();
      expect(h.pact(), JSON.stringify(h.events)).toMatchObject({ state: 'accepted' });
      expectAcknowledged(h, invitation);
      expect(
        h
          .metadata(h.older)
          .coordination!.assignments.find((row) => row.assignmentId === planner.assignmentId),
      ).toMatchObject({ state: 'active', processState: 'waiting' });
      expect(h.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: 'lease_renew',
            body: expect.objectContaining({
              assignmentId: planner.assignmentId,
              kind: 'planning',
              processState: 'waiting',
            }),
          }),
        ]),
      );
      const change = (await h.service.execute('change_request', tokens.contributor, {
        ...envelope('wake-after-pact'),
        runId: h.older,
        blocker: {
          classification: 'in_scope_prerequisite',
          reason: 'Prepare independent documentation before implementation',
          affectedTaskIds: [h.taskId(h.older, 'independent')],
          evidenceDigest: hash('missing local documentation prerequisite'),
        },
      })) as { requestId: string };
      await h.enqueue({
        tasks: [
          {
            ...plan(h.older).tasks[1]!,
            key: 'prepare-docs',
            title: 'Prepare documentation prerequisite',
            description: 'Add the prerequisite documentation.',
            territory: ['docs/prerequisite/' + h.older],
          },
        ],
      });
      await h.turn();
      expect(h.requests, JSON.stringify(h.events)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: 'change_amend',
            body: expect.objectContaining({
              assignmentId: planner.assignmentId,
              planningAttempt: planner.planningAttempt,
              changeRequestId: change.requestId,
            }),
          }),
        ]),
      );
      const prerequisite = h.taskId(h.older, 'prepare-docs');
      expect(h.store.getTask(tenant, h.taskId(h.older, 'independent'))?.dependsOn).toContain(
        prerequisite,
      );
      expect(
        h
          .metadata(h.older)
          .coordination!.assignments.find((row) => row.assignmentId === planner.assignmentId)
          ?.state,
      ).toBe('active');
      expect(h.executeTurn.mock.calls.map(([turn]) => turn.mode)).toEqual([
        undefined,
        undefined,
        'coordination',
        undefined,
      ]);
      expect(await h.logs()).toHaveLength(4);
    });

    it('uses the deterministic sequence fallback after a provider rejects the counter', async () => {
      const h = await harness(kind);
      const first = coordinationInvitation(h, h.older);
      await h.enqueue({
        action: 'counter',
        proposal: {
          kind: 'shared_contract',
          terms: { reason: 'One versioned billing API', contracts: ['API.v2'] },
        },
      });
      await h.turn();
      expect(h.pact()).toMatchObject({ state: 'countered', round: 2 });
      expectAcknowledged(h, first);
      const invitation = coordinationInvitation(h, h.newer);
      await h.enqueue({ action: 'reject' });
      await h.turn();
      expect(h.pact(), JSON.stringify(h.events)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expectAcknowledged(h, invitation);
      const dependencies = h.store.listCrossCrewDependencies(tenant, 'scope');
      expect(dependencies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            dependentRunId: h.newer,
            upstreamRunId: h.older,
            state: 'waiting',
          }),
        ]),
      );
      expect(h.store.getTask(tenant, h.taskId(h.newer, 'schema'))?.state).toBe('blocked');
      expect(h.store.getTask(tenant, h.taskId(h.newer, 'independent'))?.state).toBe('ready');
      expect(h.metadata(h.newer).ownerNeeded).toBe(false);
    });

    it('escalates an architecture question once and keeps the affected work held', async () => {
      const h = await harness(kind);
      const invitation = coordinationInvitation(h, h.older);
      await h.enqueue({
        action: 'escalate',
        escalation: {
          reason: 'Parents disagree on the billing API',
          reasonCategory: 'architecture_or_schema_boundary',
          question: 'Which billing schema should both crews use?',
          impactedBoundary: 'Shared billing schema',
        },
      });
      await h.turn();
      expect(h.pact(), JSON.stringify(h.events)).toMatchObject({ state: 'escalated' });
      expectAcknowledged(h, invitation);
      for (const runId of [h.older, h.newer]) expect(h.metadata(runId).ownerNeeded).toBe(true);
      const owner = h.metadata(h.newer);
      expect(owner.questions).toHaveLength(1);
      expect(owner.questions![0]).toMatchObject({
        question: expect.stringContaining('Which billing schema should both crews use?'),
        status: 'open',
      });
      expect(h.store.getTask(tenant, h.taskId(h.newer, 'schema'))?.state).toBe('blocked');
      await h.turn();
      expect(h.metadata(h.newer).questions).toHaveLength(1);
      expect(await h.logs()).toHaveLength(3);
    });
  },
);
