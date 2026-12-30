import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as guards from '../../src/adapters/git-guards';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import type { WorktreeSlotPool, WorktreeStateStore } from '../../src/adapters/worktree-slots';
import type { PoolGitStateInput } from '../../src/contracts/runner-pool';
import { encodeC3ResumeHeader } from '../../src/domain/c3-headers';
import type { SharedOperation } from '../../src/domain/shared';
import { PoolInvitesService } from '../../src/services/pool-invites';
import type { SharedDelivery } from '../../src/services/shared/shared-delivery';
import type { SharedInvitations } from '../../src/services/shared/shared-invitations';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, hash, registerInput, tenant, tokens } from '../helpers/shared-026';

const execute = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execute(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Peer integration fixture',
      '-c',
      'user.email=peer@example.test',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd, shell: false, timeout: 15_000 },
  );
  return stdout.trim();
}

type Job = Parameters<SharedRunner['startExecution']>[0];
interface Internals {
  session: {
    sessionId: string;
    generation: number;
    roles: string[];
    userId?: string;
    protocolCapabilities?: string[];
  };
  jobs: Map<string, Job>;
  pool: WorktreeSlotPool;
  turnkeyDrivers: Map<string, ProviderDriver>;
  call: SharedRunner['call'];
  startExecution: SharedRunner['startExecution'];
  renew: SharedRunner['renew'];
  peerClaimPreparations: Map<string, { ready: boolean }>;
  claim(invitation: Job['invitation'], profile: Job['profile']): Promise<string>;
}

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture(kind: 'memory' | 'sqlite', conflicting: boolean) {
  const h = await pactHarness(kind);
  cleanup.push(h.close);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-peer-integration-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const work = join(root, 'seed');
  const remote = join(root, 'remote.git');
  await mkdir(work);
  await git(work, 'init', '--bare', '-b', 'main', remote);
  await git(work, 'init', '-b', 'main');
  const commit = async (path: string, text: string) => {
    await writeFile(join(work, path), text);
    await git(work, 'add', '--', path);
    await git(work, 'commit', '-m', `Change ${path}`);
    return git(work, 'rev-parse', 'HEAD');
  };
  const baseSha = await commit('shared.txt', 'original\n');
  await git(work, 'checkout', '-b', 'downstream');
  const downstreamSha = await commit('downstream.txt', 'accepted downstream work\n');
  const priorSha = conflicting
    ? await commit('shared.txt', 'downstream implementation\n')
    : downstreamSha;
  const branch = `postbox/run-${h.newer}`;
  await git(work, 'push', remote, `${priorSha}:refs/heads/${branch}`);
  await git(work, 'checkout', '-b', 'upstream', baseSha);
  await commit('peer.txt', 'required upstream change\n');
  if (conflicting) await commit('shared.txt', 'upstream implementation\n');
  const upstreamSha = await git(work, 'rev-parse', 'HEAD');
  await git(work, 'push', remote, `${upstreamSha}:refs/heads/postbox/run-${h.older}`);
  await git(work, 'checkout', 'main');
  await git(work, 'merge', '--no-ff', '--no-edit', upstreamSha);
  const mergedSha = await git(work, 'rev-parse', 'HEAD');
  await git(work, 'push', remote, 'main');

  const now = h.clock.now().toISOString();
  for (const [runId, integrationSha] of [
    [h.older, upstreamSha],
    [h.newer, priorSha],
  ] as const)
    h.store.upsertRunGitState({
      tenantId: tenant,
      crewRunId: runId,
      baseBranch: 'main',
      baseSha,
      integrationBranch: `postbox/run-${runId}`,
      integrationSha,
      updatedAt: now,
    });
  h.store.putCrossCrewDependency({
    tenantId: tenant,
    scopeId: 'scope',
    depId: 'upstream-delivery',
    dependentRunId: h.newer,
    dependentTaskId: h.taskId(h.newer),
    upstreamRunId: h.older,
    gitMode: 'rebase_onto_peer',
    state: 'waiting',
    createdAt: now,
    updatedAt: now,
  });
  h.store.updateCrewRun({ ...h.store.getCrewRun(tenant, h.older)!, state: 'done' });
  for (const task of h.store.listTasks(h.older))
    h.store.updateTask({ ...task, state: 'completed' });
  h.store.putSharedRun({
    ...h.store.getSharedRun(tenant, h.older)!,
    stage: 'delivered',
    deliveryPr: {
      runId: h.older,
      prNumber: 42,
      prUrl: 'https://github.com/owner/repo/pull/42',
      headBranch: `postbox/run-${h.older}`,
      headSha: upstreamSha,
      baseBranch: 'main',
      updatedAt: now,
    },
  });
  h.config.github!.getPullRequestStatus = async () => ({
    number: 42,
    url: 'https://github.com/owner/repo/pull/42',
    headBranch: `postbox/run-${h.older}`,
    baseBranch: 'main',
    headSha: upstreamSha,
    state: 'closed',
    merged: true,
    mergeCommitSha: mergedSha,
  });
  const credential = h.config.credentials.find((entry) => entry.id === 'operator')!;
  const delivery = (h.service as unknown as { delivery: SharedDelivery }).delivery;
  const merge = () =>
    delivery.reconcileDeliveryPullRequest(() => {
      const metadata = h.store.getSharedRun(tenant, h.older)!;
      return {
        metadata,
        coordination: metadata.coordination!,
        run: h.store.getCrewRun(tenant, h.older)!,
        scope: h.store.getSharedScope(tenant, 'scope')!,
        credential,
      };
    }, 'observe-upstream-merge');
  const pool = new PoolInvitesService({
    coordinatorUrl: 'https://coordinator.invalid',
    binaryBaseUrl: 'https://artifacts.invalid/releases',
    verifyGitHubIdentity: async () => null,
    shared: h.config,
    clock: h.clock,
    store: h.store,
    bus: h.services.bus,
    wakeup: h.services.wakeup,
    publicationRemote: () => remote,
  });
  const config: RunnerConfiguration = {
    coordinatorUrl: 'https://coordinator.invalid',
    credentialFile: join(root, 'credential'),
    scopeId: 'scope',
    hostId: 'host-a',
    agentId: 'agent-a',
    maxConcurrent: 3,
    capabilities: ['typescript'],
    artifactOrigins: [],
    workspaces: h.config.credentials
      .find((entry) => entry.id === 'contributor')!
      .workspaces.map((workspace) => ({ ...workspace, root: join(root, workspace.id) })),
    profiles: [
      {
        role: 'worker',
        provider: 'codex',
        transport: 'cli',
        executable: process.execPath,
        args: [],
        allowedEnvKeys: [],
      },
    ],
  };
  let observed: { peer: string; downstream: string; headSha: string } | undefined;
  const executeTurn = vi.fn<ProviderDriver['executeTurn']>(async ({ cwd }) => {
    observed = {
      peer: await readFile(join(cwd, 'peer.txt'), 'utf8'),
      downstream: await readFile(join(cwd, 'downstream.txt'), 'utf8'),
      headSha: await git(cwd, 'rev-parse', 'HEAD'),
    };
    // This regression ends at the provider's actual checkout, before producing a result.
    for (const job of internal.jobs.values()) job.controller.abort();
    return { kind: 'completed', outcome: {}, sessionId: null };
  });
  const driver: ProviderDriver = {
    id: 'codex',
    detect: async () => process.execPath,
    executeTurn,
    classifyQuotaError: () => null,
  };
  const events: Array<Record<string, unknown>> = [];
  const runner = new SharedRunner(config, {
    now: () => h.clock.now().getTime(),
    onEvent: (event) => events.push(event),
    turnkey: {
      driver,
      postboxHome: join(root, '.postbox'),
      repoScope: 'owner/repo',
      remoteUrl: remote,
      quota: { memoryProbe: () => 8192, clock: h.clock },
      publishArtifacts: async () => {
        throw new Error('Checkout inspection must not publish worker artifacts');
      },
    },
  });
  cleanup.push(() => runner.stop());
  const internal = runner as unknown as Internals;
  internal.session = { ...h.session, roles: ['worker'] };
  internal.turnkeyDrivers.set(driver.id, driver);
  const calls = vi.spyOn(internal, 'call').mockImplementation(async (operation, body) => {
    if (operation === 'git_state')
      return pool.gitState(tokens.contributor, body as PoolGitStateInput);
    if (operation === 'run_charter') return { runId: h.newer, charter: null };
    return (await h.service.execute(
      operation as SharedOperation,
      tokens.contributor,
      body,
    )) as Record<string, unknown>;
  });
  async function invitation() {
    const inbox = (await h.service.execute('inbox', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: 'downstream-inbox',
      scopeId: 'scope',
      ...h.session,
      role: 'worker',
      limit: 100,
      waitMs: 0,
    })) as { deliveries: Job['invitation'][] };
    const found = inbox.deliveries.find((entry) => entry.taskId === h.taskId(h.newer));
    expect(found).toBeDefined();
    return found!;
  }
  return {
    h,
    root,
    config,
    work,
    remote,
    branch,
    baseSha,
    priorSha,
    downstreamSha,
    upstreamSha,
    mergedSha,
    merge,
    commit,
    runner,
    internal,
    coordinatorPool: pool,
    calls,
    events,
    executeTurn,
    invitation,
    profile: config.profiles[0]!,
    observed: () => observed,
    claim: async (...args: Parameters<SharedRunner['claim']>) => {
      const result = await internal.claim(...args);
      await runner.settle();
      return internal.peerClaimPreparations.get(args[0].messageId)?.ready
        ? internal.claim(...args)
        : result;
    },
  };
}

describe.each(['memory', 'sqlite'] as const)('%s two-run peer integration', (kind) => {
  it('lets a losing preparation host claim against the other host’s confirmed merge without losing downstream work', async () => {
    const f = await fixture(kind, false);
    await f.merge();
    const session = (await f.h.service.execute('host_register', tokens.contributor, {
      ...registerInput('second-peer-host'),
      hostId: 'host-b',
      agentId: 'agent-b',
      bootId: 'boot-b',
      roles: ['worker'],
      workspaceIds: f.config.workspaces.map(({ id }) => id),
      maxConcurrent: 3,
    })) as Internals['session'];
    const postboxHome = join(f.root, '.postbox-host-b');
    const configuration = {
      ...f.config,
      hostId: 'host-b',
      agentId: 'agent-b',
      workspaces: f.config.workspaces.map((workspace) => ({
        ...workspace,
        root: join(f.root, 'host-b', workspace.id),
      })),
    };
    let checkout: { peer: string; downstream: string; headSha: string } | undefined;
    const executeTurn = vi.fn<ProviderDriver['executeTurn']>(async ({ cwd }) => {
      checkout = {
        peer: await readFile(join(cwd, 'peer.txt'), 'utf8'),
        downstream: await readFile(join(cwd, 'downstream.txt'), 'utf8'),
        headSha: await git(cwd, 'rev-parse', 'HEAD'),
      };
      for (const job of second.jobs.values()) job.controller.abort();
      return { kind: 'completed', outcome: {}, sessionId: null };
    });
    const driver: ProviderDriver = {
      id: 'codex',
      detect: async () => process.execPath,
      executeTurn,
      classifyQuotaError: () => null,
    };
    const events: Array<Record<string, unknown>> = [];
    const runner = new SharedRunner(configuration, {
      now: () => f.h.clock.now().getTime(),
      onEvent: (event) => events.push(event),
      turnkey: {
        driver,
        postboxHome,
        repoScope: 'owner/repo',
        remoteUrl: f.remote,
        quota: { memoryProbe: () => 8192, clock: f.h.clock },
        publishArtifacts: async () => {
          throw new Error('Checkout inspection must not publish worker artifacts');
        },
      },
    });
    cleanup.push(() => runner.stop());
    const second = runner as unknown as Internals;
    second.session = { ...session, roles: ['worker'] };
    second.turnkeyDrivers.set(driver.id, driver);
    const calls = vi.spyOn(second, 'call').mockImplementation(f.calls.getMockImplementation()!);
    const firstRepository = join(f.root, '.postbox', 'repos', 'owner', 'repo');
    const plan = guards.planReviewedIntegration;
    vi.spyOn(guards, 'planReviewedIntegration').mockImplementation(async (cwd, tip, peer) => {
      const result = await plan(cwd, tip, peer);
      if (result.kind !== 'integrated') return result;
      const tree = await git(cwd, 'rev-parse', `${result.integrationSha}^{tree}`);
      const timestamp = cwd === firstRepository ? '2026-01-01T00:00:00Z' : '2026-01-01T00:00:01Z';
      const { stdout } = await execute(
        'git',
        [
          '-c',
          'user.name=Peer integration fixture',
          '-c',
          'user.email=peer@example.test',
          '-c',
          'commit.gpgSign=false',
          'commit-tree',
          tree,
          '-p',
          tip,
          '-p',
          peer,
          '-m',
          'Concurrent peer merge',
        ],
        { cwd, env: { ...process.env, GIT_AUTHOR_DATE: timestamp, GIT_COMMITTER_DATE: timestamp } },
      );
      return { kind: 'integrated', integrationSha: stdout.trim() };
    });
    let authorized!: () => void;
    const loserAuthorized = new Promise<void>((resolve) => {
      authorized = resolve;
    });
    let release!: () => void;
    const releaseLoser = new Promise<void>((resolve) => {
      release = resolve;
    });
    cleanup.push(() => {
      authorized();
      release();
    });
    let winnerSha: string | undefined;
    let loserSha: string | undefined;
    const publishWinner = f.internal.pool.publishPeerIntegration.bind(f.internal.pool);
    vi.spyOn(f.internal.pool, 'publishPeerIntegration').mockImplementation(
      async (input, authorize) => {
        winnerSha = input.integratedSha;
        await loserAuthorized;
        await publishWinner(input, authorize);
      },
    );
    const publishLoser = second.pool.publishPeerIntegration.bind(second.pool);
    vi.spyOn(second.pool, 'publishPeerIntegration').mockImplementation(async (input, authorize) => {
      loserSha = input.integratedSha;
      await publishLoser(input, async () => {
        await authorize();
        authorized();
        await releaseLoser;
      });
    });
    const invitation = await f.invitation();
    const before = f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes;

    await f.internal.claim(invitation, f.profile);
    await second.claim(invitation, f.profile);
    await loserAuthorized;
    await f.runner.settle();
    expect(winnerSha).toBeDefined();
    expect(loserSha).toBeDefined();
    expect(winnerSha).not.toBe(loserSha);
    expect(f.h.store.getRunGitState(tenant, f.h.newer)).toMatchObject({
      integrationSha: winnerSha,
      peerPreparations: [{ state: 'confirmed', integratedSha: winnerSha }],
    });
    release();
    await runner.settle();
    expect(second.jobs.size).toBe(0);
    expect(events).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: 'peer_preparation_deferred' })]),
    );
    // Consume the rejected preparation, retry discovery, then claim on a later turn.
    for (let turn = 0; turn < 3 && second.jobs.size === 0; turn++) {
      await second.claim(invitation, f.profile);
      await runner.settle();
    }

    expect(executeTurn, JSON.stringify(events)).toHaveBeenCalledOnce();
    expect(checkout).toEqual({
      peer: 'required upstream change\n',
      downstream: 'accepted downstream work\n',
      headSha: winnerSha,
    });
    expect(
      await git(join(postboxHome, 'repos', 'owner', 'repo'), 'rev-parse', `refs/heads/${f.branch}`),
    ).toBe(winnerSha);
    const operations = [...f.calls.mock.calls, ...calls.mock.calls];
    expect(
      operations.filter(
        ([operation, input]) => operation === 'git_state' && input.action === 'confirm_peer',
      ),
    ).toHaveLength(1);
    expect(calls.mock.calls.filter(([operation]) => operation === 'claim')).toHaveLength(1);
    expect(f.calls.mock.calls.filter(([operation]) => operation === 'claim')).toHaveLength(0);
    expect(
      operations.some(([operation]) => ['outcome', 'assignment_failure'].includes(operation)),
    ).toBe(false);
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes).toEqual(before);
    await git(f.remote, 'merge-base', '--is-ancestor', f.downstreamSha, winnerSha!);
    await git(f.remote, 'merge-base', '--is-ancestor', f.mergedSha, winnerSha!);
  });

  it('prepares the upstream merge before claiming and preserves prior downstream commits in the worker checkout', async () => {
    const f = await fixture(kind, false);
    const before = f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes;
    const invitation = await f.invitation();
    await expect(
      f.h.service.execute('claim', tokens.contributor, {
        ...envelope('blocked-before-upstream-merge'),
        ...f.h.session,
        runId: f.h.newer,
        kind: 'work',
        taskId: f.h.taskId(f.h.newer),
        expectedAttempt: 0,
        invitationMessageId: invitation.messageId,
        processInstanceId: 'blocked-before-upstream-merge',
      }),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });

    await f.merge();
    expect(f.h.store.listCrossCrewDependencies(tenant, 'scope')).toMatchObject([
      { state: 'satisfied', satisfiedSha: f.mergedSha, satisfiedBranch: 'main' },
    ]);
    expect(f.h.store.getSharedRun(tenant, f.h.older)!.deliveryPr).toMatchObject({
      mergeCommitSha: f.mergedSha,
      mergedAt: f.h.clock.now().toISOString(),
    });
    const call = f.calls.getMockImplementation()!;
    f.calls.mockImplementation(async (operation, ...args) => {
      if (operation === 'claim') {
        const prepared = f.h.store.getRunGitState(tenant, f.h.newer)!;
        expect(prepared.peerPreparations).toMatchObject([
          { state: 'confirmed', satisfiedSha: f.mergedSha },
        ]);
        expect(await git(f.remote, 'rev-parse', `refs/heads/${f.branch}`)).toBe(
          prepared.integrationSha,
        );
        await git(
          f.remote,
          'merge-base',
          '--is-ancestor',
          f.downstreamSha,
          prepared.integrationSha,
        );
        await git(f.remote, 'merge-base', '--is-ancestor', f.mergedSha, prepared.integrationSha);
      }
      return call(operation, ...args);
    });
    await f.claim(await f.invitation(), f.profile);
    await f.runner.settle();

    expect(f.executeTurn, JSON.stringify(f.events)).toHaveBeenCalledOnce();
    const prepared = f.h.store.getRunGitState(tenant, f.h.newer)!;
    expect(prepared).toMatchObject({
      baseSha: f.baseSha,
      peerPreparations: [
        {
          depId: 'upstream-delivery',
          expectedIntegrationSha: f.priorSha,
          satisfiedSha: f.mergedSha,
          state: 'confirmed',
        },
      ],
    });
    expect(f.observed()).toEqual({
      peer: 'required upstream change\n',
      downstream: 'accepted downstream work\n',
      headSha: prepared.integrationSha,
    });
    expect(await git(f.remote, 'rev-parse', `refs/heads/${f.branch}`)).toBe(
      prepared.integrationSha,
    );
    await git(f.remote, 'merge-base', '--is-ancestor', f.downstreamSha, prepared.integrationSha);
    await git(f.remote, 'merge-base', '--is-ancestor', f.mergedSha, prepared.integrationSha);
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes).toEqual(before);
  });

  it('reports a peer merge conflict for replanning without claiming or fabricating a worker outcome', async () => {
    const f = await fixture(kind, true);
    const before = f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!;
    const task = f.h.store.getTask(tenant, f.h.taskId(f.h.newer));
    await f.merge();
    const signal = vi.spyOn(f.h.services.wakeup, 'signal');

    await f.claim(await f.invitation(), f.profile);
    await f.runner.settle();

    expect(f.calls.mock.calls.some(([operation]) => operation === 'claim')).toBe(false);
    expect(f.executeTurn).not.toHaveBeenCalled();
    expect(f.internal.jobs.size).toBe(0);
    expect(f.h.store.getRunGitState(tenant, f.h.newer)).toMatchObject({
      integrationSha: f.priorSha,
      peerPreparations: [{ state: 'conflict', conflictingPaths: ['shared.txt'] }],
    });
    expect(await git(f.remote, 'rev-parse', `refs/heads/${f.branch}`)).toBe(f.priorSha);
    const metadata = f.h.store.getSharedRun(tenant, f.h.newer)!;
    expect(metadata.reconciliation?.decisions['git-preparation:upstream-delivery']).toContain(
      'shared.txt',
    );
    expect(metadata.pendingBulletins).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'merge_conflict_detected' })]),
    );
    expect(signal).toHaveBeenCalledWith(metadata.coordination!.coordinatorActorId);
    expect(metadata.coordination!.assignments).toEqual(before.assignments);
    expect(metadata.coordination!.outcomes).toEqual(before.outcomes);
    expect(f.h.store.getTask(tenant, f.h.taskId(f.h.newer))).toEqual(task);
  });

  it('rechecks a changed peer revision after claiming and allocates work against the current required SHA', async () => {
    const f = await fixture(kind, false);
    await f.merge();
    const laterSha = await f.commit('later-peer.txt', 'new upstream requirement\n');
    await git(f.work, 'push', f.remote, 'main');
    const call = f.calls.getMockImplementation()!;
    f.calls.mockImplementation(async (operation, ...args) => {
      const result = await call(operation, ...args);
      if (operation === 'claim') {
        const dependency = f.h.store.listCrossCrewDependencies(tenant, 'scope')[0]!;
        f.h.store.putCrossCrewDependency({ ...dependency, satisfiedSha: laterSha });
      }
      return result;
    });
    let observedLater: string | undefined;
    const executeTurn = f.executeTurn.getMockImplementation()!;
    f.executeTurn.mockImplementation(async (turn) => {
      observedLater = await readFile(join(turn.cwd, 'later-peer.txt'), 'utf8');
      return executeTurn(turn);
    });
    const allocate = vi.spyOn(f.internal.pool, 'claimWork');
    const before = f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes;

    await f.claim(await f.invitation(), f.profile);
    await f.runner.settle();

    expect(f.executeTurn, JSON.stringify(f.events)).toHaveBeenCalledOnce();
    expect(allocate).toHaveBeenCalledOnce();
    expect(allocate).toHaveBeenCalledWith(
      expect.objectContaining({ runId: f.h.newer, requiredPeerShas: [laterSha] }),
    );
    const pin = f.h.store.getRunGitState(tenant, f.h.newer)!;
    expect(pin.peerPreparations).toMatchObject([
      { satisfiedSha: laterSha, state: 'confirmed', integratedSha: pin.integrationSha },
    ]);
    expect(observedLater).toBe('new upstream requirement\n');
    expect(f.observed()).toEqual({
      peer: 'required upstream change\n',
      downstream: 'accepted downstream work\n',
      headSha: pin.integrationSha,
    });
    await git(f.remote, 'merge-base', '--is-ancestor', f.downstreamSha, pin.integrationSha);
    await git(f.remote, 'merge-base', '--is-ancestor', laterSha, pin.integrationSha);
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes).toEqual(before);
  });

  it('defers an already claimed worker when a changed peer revision conflicts before allocation', async () => {
    const f = await fixture(kind, false);
    await f.merge();
    const laterSha = await f.commit('downstream.txt', 'conflicting upstream addition\n');
    await git(f.work, 'push', f.remote, 'main');
    let claimedIntegrationSha: string | undefined;
    const call = f.calls.getMockImplementation()!;
    f.calls.mockImplementation(async (operation, ...args) => {
      const result = await call(operation, ...args);
      if (operation === 'claim') {
        claimedIntegrationSha = f.h.store.getRunGitState(tenant, f.h.newer)!.integrationSha;
        const dependency = f.h.store.listCrossCrewDependencies(tenant, 'scope')[0]!;
        f.h.store.putCrossCrewDependency({ ...dependency, satisfiedSha: laterSha });
      }
      return result;
    });
    const allocate = vi.spyOn(f.internal.pool, 'claimWork');
    const before = f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes;
    const invitation = await f.invitation();

    await f.claim(invitation, f.profile);
    await f.runner.settle();

    expect(f.calls.mock.calls.filter(([operation]) => operation === 'claim')).toHaveLength(1);
    expect(allocate).not.toHaveBeenCalled();
    expect(f.executeTurn).not.toHaveBeenCalled();
    expect(f.internal.jobs.get(invitation.messageId)).toMatchObject({
      admissionDeferred: true,
      live: false,
      done: false,
    });
    expect(f.h.store.getRunGitState(tenant, f.h.newer)).toMatchObject({
      integrationSha: claimedIntegrationSha,
      peerPreparations: [
        { satisfiedSha: laterSha, state: 'conflict', conflictingPaths: ['downstream.txt'] },
      ],
    });
    expect(await git(f.remote, 'rev-parse', `refs/heads/${f.branch}`)).toBe(claimedIntegrationSha);
    const metadata = f.h.store.getSharedRun(tenant, f.h.newer)!;
    expect(metadata.reconciliation?.decisions['git-preparation:upstream-delivery']).toContain(
      'downstream.txt',
    );
    expect(metadata.coordination!.outcomes).toEqual(before);
    expect(
      f.calls.mock.calls.some(([operation]) =>
        ['outcome', 'assignment_failure'].includes(operation),
      ),
    ).toBe(false);
  });

  it.each(['none', 'before', 'after'] as const)(
    'defers reviewed rework conflicts and retries acknowledgments (response loss: %s)',
    async (lostAcknowledgment) => {
      const f = await fixture(kind, false);
      await f.merge();
      const taskId = f.h.taskId(f.h.newer);
      await git(f.work, 'checkout', '--detach', f.priorSha);
      const previousReviewedSha = await f.commit('shared.txt', 'reviewed worker edit\n');
      const taskSegment = taskId.includes(':')
        ? `%${Buffer.from(taskId).toString('base64url')}`
        : taskId;
      const previousBranch = `postbox/${f.h.newer}/${taskSegment}/a0`;
      await git(f.work, 'push', f.remote, `${previousReviewedSha}:refs/heads/${previousBranch}`);
      await git(f.work, 'checkout', 'main');
      const satisfiedSha = await f.commit('shared.txt', 'required peer edit\n');
      await git(f.work, 'push', f.remote, 'main');
      const dependency = f.h.store.listCrossCrewDependencies(tenant, 'scope')[0]!;
      f.h.store.putCrossCrewDependency({ ...dependency, satisfiedSha });
      const metadata = f.h.store.getSharedRun(tenant, f.h.newer)!;
      const at = f.h.clock.now().toISOString();
      const sourceDigest = hash('reviewed rework source');
      const evidenceDigest = hash('reviewed rework evidence');
      const producer = {
        ...metadata.coordination!.assignments[0]!,
        assignmentId: 'previous-work',
        kind: 'work' as const,
        taskId,
        attempt: 0,
        state: 'completed' as const,
        sourceDigest,
      };
      metadata.coordination!.assignments.push(producer);
      metadata.coordination!.outcomes.push({
        taskId,
        attempt: 0,
        assignmentId: producer.assignmentId,
        outcome: 'completed',
        sourceDigest,
        evidenceDigest,
        checks: [],
        checksDigest: hash('reviewed rework checks'),
        completedAt: at,
        artifacts: [
          {
            kind: 'source',
            uri: 'https://artifacts.invalid/source',
            digest: sourceDigest,
            shareWithTaskIds: [taskId],
          },
          {
            kind: 'evidence',
            uri: 'https://artifacts.invalid/evidence',
            digest: evidenceDigest,
            shareWithTaskIds: [taskId],
          },
        ],
      });
      f.h.store.putSharedRun(metadata);
      const previousGit = {
        tenantId: tenant,
        crewRunId: f.h.newer,
        taskId,
        attempt: 0,
        baseSha: f.priorSha,
        reviewedSha: previousReviewedSha,
        integratedSha: null,
        rescueRef: null,
        updatedAt: at,
      };
      f.h.store.upsertTaskAttemptGit(previousGit);
      f.h.store.putAttemptSource(tenant, f.h.newer, taskId, 0, {
        assignmentId: producer.assignmentId,
        sourceDigest,
      });
      f.h.store.updateTask({
        ...f.h.store.getTask(tenant, taskId)!,
        state: 'ready',
        attempt: 1,
      });
      const invitations = (f.h.service as unknown as { invitations: SharedInvitations })
        .invitations;
      invitations.publishInvitation(
        f.h.config.credentials.find((entry) => entry.id === 'contributor')!,
        {
          scope: f.h.store.getSharedScope(tenant, 'scope')!,
          run: f.h.store.getCrewRun(tenant, f.h.newer)!,
          metadata,
          coordination: metadata.coordination!,
        },
        'work',
        'reviewed-rework-invitation',
        'review',
        f.h.store.getTask(tenant, taskId)!,
      );
      f.h.store.putSharedRun(metadata);
      const before = structuredClone(metadata.coordination!.outcomes);
      const call = f.calls.getMockImplementation()!;
      let interrupted = false;
      f.calls.mockImplementation(async (operation, body, ...args) => {
        if (
          lostAcknowledgment !== 'none' &&
          !interrupted &&
          operation === 'git_state' &&
          body.action === 'conflict_peer'
        ) {
          interrupted = true;
          if (lostAcknowledgment === 'after') await call(operation, body, ...args);
          throw new Error('conflict acknowledgment unavailable');
        }
        return call(operation, body, ...args);
      });
      const allocate = vi.spyOn(f.internal.pool, 'claimWork');
      const invitation = await f.invitation();
      await f.claim(invitation, f.profile);
      await f.runner.settle();

      const job = f.internal.jobs.get(invitation.messageId)!;
      expect(job, JSON.stringify(f.events)).toMatchObject({
        admissionDeferred: true,
        live: false,
        done: false,
        fenced: false,
      });
      expect(allocate).toHaveBeenCalledOnce();
      expect(allocate).toHaveBeenCalledWith(
        expect.objectContaining({
          previousAttempt: 0,
          previousReviewedSha,
          requiredPeerShas: [satisfiedSha],
        }),
      );
      if (lostAcknowledgment !== 'none') {
        expect(job.peerReworkConflict).toBeDefined();
        f.internal.startExecution(job);
        await f.runner.settle();
        const reports = f.calls.mock.calls.filter(
          ([operation, body]) => operation === 'git_state' && body.action === 'conflict_peer',
        );
        expect(reports).toHaveLength(2);
        expect(reports[0]).toEqual(reports[1]);
        expect(allocate).toHaveBeenCalledOnce();
      }
      expect(job.peerReworkConflict, JSON.stringify(f.events)).toBeUndefined();
      const pin = f.h.store.getRunGitState(tenant, f.h.newer)!;
      expect(pin.peerPreparations).toMatchObject([
        { satisfiedSha, state: 'confirmed', integratedSha: pin.integrationSha },
      ]);
      const conflictReports = () =>
        f.h.store
          .getSharedRun(tenant, f.h.newer)!
          .pendingBulletins!.filter((bulletin) => bulletin.kind === 'merge_conflict_detected');
      expect(conflictReports()).toHaveLength(1);
      expect(
        Object.entries(f.h.store.getSharedRun(tenant, f.h.newer)!.reconciliation!.decisions)
          .filter(([key]) => key.startsWith('git-preparation-rework:'))
          .map(([, value]) => value),
      ).toEqual([expect.stringContaining('shared.txt')]);
      f.internal.startExecution(job);
      await f.runner.settle();
      expect(conflictReports()).toHaveLength(1);
      expect(f.executeTurn).not.toHaveBeenCalled();
      expect(f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes).toEqual(before);
      expect(f.h.store.listTaskAttemptGit(tenant, f.h.newer)).toEqual([previousGit]);
      const local = f.internal.pool as unknown as {
        store: WorktreeStateStore;
        slots: Map<string, unknown>;
      };
      expect(local.slots.size).toBe(0);
      expect(
        local.store.getAttempt({ tenantId: 'scope', runId: f.h.newer, taskId, attempt: 1 }),
      ).toBeUndefined();
      expect(await git(f.remote, 'rev-parse', `refs/heads/${previousBranch}`)).toBe(
        previousReviewedSha,
      );
      expect(
        f.calls.mock.calls.some(([operation]) =>
          ['outcome', 'assignment_failure'].includes(operation),
        ),
      ).toBe(false);
      f.h.clock.advanceMs(20_000);
      await f.internal.renew(job);
      expect(job.assignment.leaseRevision).toBe(1);
      expect(job).toMatchObject({ admissionDeferred: true, fenced: false, done: false });
      expect(f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.quarantines).toEqual([]);
    },
  );

  it.each(['discovery', 'refresh'] as const)(
    'uses current peer pins when another host confirms a new peer during allocation %s',
    async (phase) => {
      const f = await fixture(kind, false);
      await f.merge();
      const laterSha = await f.commit(
        'later-peer.txt',
        'independently confirmed upstream change\n',
      );
      await git(f.work, 'push', f.remote, 'main');
      let claimed = false;
      let discovered = false;
      let confirmedSha: string | undefined;
      const call = f.calls.getMockImplementation()!;
      f.calls.mockImplementation(async (operation, body, ...args) => {
        if (
          claimed &&
          !confirmedSha &&
          operation === 'git_state' &&
          body.action === 'get' &&
          (phase === 'discovery'
            ? body.taskId === f.h.taskId(f.h.newer)
            : discovered && body.taskId === undefined)
        ) {
          const pin = f.h.store.getRunGitState(tenant, f.h.newer)!;
          const dependency = f.h.store.listCrossCrewDependencies(tenant, 'scope')[0]!;
          f.h.store.putCrossCrewDependency({ ...dependency, satisfiedSha: laterSha });
          const binding = {
            scopeId: 'scope',
            ...f.h.session,
            runId: f.h.newer,
            depId: dependency.depId,
            satisfiedSha: laterSha,
            expectedIntegrationSha: pin.integrationSha,
          };
          await f.coordinatorPool.gitState(tokens.contributor, {
            ...binding,
            action: 'prepare_peer',
          });
          await git(f.work, 'fetch', f.remote, `refs/heads/${f.branch}`);
          await git(f.work, 'checkout', '--detach', pin.integrationSha);
          await git(f.work, 'merge', '--no-ff', '--no-edit', laterSha);
          confirmedSha = await git(f.work, 'rev-parse', 'HEAD');
          await git(f.work, 'push', f.remote, `${confirmedSha}:refs/heads/${f.branch}`);
          await f.coordinatorPool.gitState(tokens.contributor, {
            ...binding,
            action: 'confirm_peer',
            integratedSha: confirmedSha,
          });
        }
        const result = await call(operation, body, ...args);
        if (operation === 'claim') claimed = true;
        if (claimed && operation === 'git_state' && body.taskId === f.h.taskId(f.h.newer))
          discovered = true;
        return result;
      });
      let observedLater: string | undefined;
      const executeTurn = f.executeTurn.getMockImplementation()!;
      f.executeTurn.mockImplementation(async (turn) => {
        observedLater = await readFile(join(turn.cwd, 'later-peer.txt'), 'utf8');
        return executeTurn(turn);
      });
      const allocate = vi.spyOn(f.internal.pool, 'claimWork');

      await f.claim(await f.invitation(), f.profile);
      await f.runner.settle();

      expect(confirmedSha).toBeDefined();
      if (phase === 'refresh') {
        const job = [...f.internal.jobs.values()][0]!;
        expect(job).toMatchObject({ admissionDeferred: true, live: false, done: false });
        expect(allocate).not.toHaveBeenCalled();
        expect(f.executeTurn).not.toHaveBeenCalled();
        f.internal.startExecution(job);
        await f.runner.settle();
      }
      expect(f.executeTurn, JSON.stringify(f.events)).toHaveBeenCalledOnce();
      expect(allocate).toHaveBeenCalledWith(
        expect.objectContaining({ requiredPeerShas: [laterSha] }),
      );
      expect(observedLater).toBe('independently confirmed upstream change\n');
      expect(f.observed()?.headSha).toBe(confirmedSha);
    },
  );

  it('defers a preserved verification candidate missing newly required peer history without inventing a worker outcome', async () => {
    const f = await fixture(kind, false);
    await f.merge();
    f.internal.session.userId = 'contributor';
    f.internal.session.protocolCapabilities = ['verification-jobs-v1'];
    const start = vi.spyOn(f.internal, 'startExecution').mockImplementation(() => {});
    const invitation = await f.invitation();
    await f.claim(invitation, f.profile);
    const job = f.internal.jobs.get(invitation.messageId)!;
    expect(job).toBeDefined();
    start.mockRestore();
    const slot = await f.internal.pool.claimWork({
      tenantId: 'scope',
      runId: f.h.newer,
      taskId: job.assignment.taskId!,
      attempt: job.assignment.attempt!,
      requiredPeerShas: [f.mergedSha],
    });
    await writeFile(join(slot.path, 'candidate.txt'), 'preserved worker candidate\n');
    await git(slot.path, 'add', '--', 'candidate.txt');
    await git(slot.path, 'commit', '-m', 'Preserve worker candidate');
    const candidateSha = await git(slot.path, 'rev-parse', 'HEAD');
    const receipt = await f.internal.pool.preserveCandidate(slot, {
      expectedCommitSha: candidateSha,
      repositoryId: '20',
      originalProducerMemberId: job.assignment.memberId,
      originalProducerUserId: 'contributor',
    });
    await f.internal.pool.release(slot, { interrupted: true });
    job.assignment.context = encodeC3ResumeHeader({
      waitingCandidateId: 'preserved-peer-candidate',
      originalAssignmentId: job.assignment.assignmentId,
      resumeState: 'checks_passed',
      baseSha: receipt.candidate.baseSha,
      commitSha: receipt.candidate.commitSha,
      treeSha: receipt.candidate.treeSha,
      sourceDigest: receipt.candidate.sourceDigest,
      policyDigest: hash('policy'),
      requiredChecks: ['test'],
      requiredChecksDigest: hash('test'),
      verificationJobIds: [hash('verification-job')],
      acceptedCheckProofs: [
        {
          checkId: 'test',
          jobId: hash('verification-job'),
          generation: 1,
          evidenceRef: 'verification-proof',
          evidenceDigest: hash('verification-evidence'),
        },
      ],
    });
    const laterSha = await f.commit('later-peer.txt', 'new upstream requirement\n');
    await git(f.work, 'push', f.remote, 'main');
    const dependency = f.h.store.listCrossCrewDependencies(tenant, 'scope')[0]!;
    f.h.store.putCrossCrewDependency({ ...dependency, satisfiedSha: laterSha });
    const allocate = vi.spyOn(f.internal.pool, 'claimPreservedWork');
    const before = f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes;

    f.internal.startExecution(job);
    await f.runner.settle();

    expect(job, JSON.stringify(f.events)).toMatchObject({
      admissionDeferred: true,
      live: false,
      done: false,
    });
    expect(allocate).toHaveBeenCalledOnce();
    expect(allocate).toHaveBeenCalledWith(
      expect.objectContaining({ requiredPeerShas: [laterSha], expectedCommitSha: candidateSha }),
    );
    await expect(stat(slot.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.executeTurn).not.toHaveBeenCalled();
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.coordination!.outcomes).toEqual(before);
    expect(
      f.calls.mock.calls.some(([operation]) =>
        ['outcome', 'assignment_failure'].includes(operation),
      ),
    ).toBe(false);
    expect(
      await f.internal.pool.readPreservedCandidate({
        scopeId: 'scope',
        runId: f.h.newer,
        taskId: job.assignment.taskId!,
        workAttempt: job.assignment.attempt!,
      }),
    ).toEqual(receipt);
  });
});
