import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CrossCrewDependency } from '../../src/domain/cross-crew';
import type {
  SharedBulletinBatchIdentity,
  SharedCredential,
  SharedRunRecord,
} from '../../src/domain/shared';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { coordinationHarness, type Assignment } from '../helpers/shared-026.coordination';
import { envelope, tenant, tokens } from '../helpers/shared-026';

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(kind: 'memory' | 'sqlite') {
  const h = await coordinationHarness(kind, false, { inProcess: true });
  cleanup.push(h.close);
  const work = join(h.root, 'preparation-work');
  const remote = join(h.root, 'preparation-remote.git');
  await mkdir(work);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Preparation test',
        '-c',
        'user.email=postbox@example.test',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  const commit = (message: string) => {
    git('commit', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--bare', '-b', 'main', remote);
  git('init', '-b', 'main');
  const base = commit('base');
  const downstream = commit('prior downstream work');
  git('checkout', '--detach', base);
  const peer = commit('peer work');
  git('checkout', '--detach', downstream);
  git('merge', '--no-ff', '--no-edit', peer);
  const merged = git('rev-parse', 'HEAD');
  const concurrent = commit('concurrent publication');
  const branch = `postbox/run-${h.runId}`;
  const publish = (sha: string) => git('push', remote, `+${sha}:refs/heads/${branch}`);
  git('push', remote, `${base}:refs/heads/main`);
  publish(downstream);
  h.publishFixtureWork('peer-task', ['typescript'], 'peer');
  h.store.upsertRunGitState({
    tenantId: tenant,
    crewRunId: h.runId,
    baseBranch: 'main',
    baseSha: base,
    integrationBranch: branch,
    integrationSha: downstream,
    updatedAt: h.clock.now().toISOString(),
  });
  const dependency: CrossCrewDependency = {
    tenantId: tenant,
    scopeId: 'scope',
    depId: 'peer-dependency',
    dependentRunId: h.runId,
    dependentTaskId: h.ids.a,
    upstreamRunId: 'peer',
    gitMode: 'rebase_onto_peer',
    state: 'satisfied',
    satisfiedBranch: 'peer-branch',
    satisfiedSha: peer,
    createdAt: h.clock.now().toISOString(),
    updatedAt: h.clock.now().toISOString(),
  };
  h.store.putCrossCrewDependency(dependency);
  const open = (store: Store = h.store) =>
    new PoolInvitesService({
      coordinatorUrl: 'https://coordinator.example',
      binaryBaseUrl: 'https://artifacts.example/releases',
      verifyGitHubIdentity: async () => null,
      shared: h.shared,
      clock: h.clock,
      store,
      bus: h.services.bus,
      wakeup: h.services.wakeup,
      publicationRemote: () => remote,
    });
  let pool = open();
  const session = {
    scopeId: 'scope',
    runId: h.runId,
    sessionId: h.a.sessionId,
    generation: h.a.generation,
  };
  const binding = {
    depId: dependency.depId,
    satisfiedSha: peer,
    expectedIntegrationSha: downstream,
  };
  const state = (input: object = { action: 'get' }) =>
    pool.gitState(tokens.contributor, { ...session, ...input });
  const transition = (action: string, extra: object = {}) =>
    state({ ...binding, action, ...extra });
  return {
    h,
    base,
    downstream,
    peer,
    merged,
    concurrent,
    dependency,
    session,
    binding,
    publish,
    state,
    transition,
    async restart() {
      const store = new SqliteStore(h.dbPath);
      cleanup.push(() => store.close());
      pool = open(store);
      return store;
    },
    open,
  };
}

async function reworkFixture(kind: 'memory' | 'sqlite') {
  const f = await fixture(kind);
  await f.transition('prepare_peer');
  f.publish(f.merged);
  await f.transition('confirm_peer', { integratedSha: f.merged });
  const workClaim = await f.h.claim('a', (await f.h.inbox('a', 'worker'))[0]!, 'original-work');
  expect(workClaim.status).toBe(200);
  const work = workClaim.body as unknown as Assignment;
  const outcome = await f.h.outcomeInput(work);
  expect((await f.h.request('outcome', outcome, tokens.contributor)).status).toBe(200);
  f.h.store.upsertTaskAttemptGit({
    tenantId: tenant,
    crewRunId: f.h.runId,
    taskId: f.h.ids.a,
    attempt: 0,
    baseSha: f.base,
    reviewedSha: f.concurrent,
    integratedSha: null,
    rescueRef: null,
    updatedAt: f.h.clock.now().toISOString(),
  });
  f.h.store.putAttemptSource(tenant, f.h.runId, f.h.ids.a, 0, {
    assignmentId: work.assignmentId,
    sourceDigest: outcome.sourceDigest,
  });
  const review = await f.h.claim('b', (await f.h.inbox('b', 'reviewer'))[0]!, 'original-review');
  expect(review.status).toBe(200);
  expect(
    (
      await f.h.request(
        'review',
        await f.h.reviewInput(review.body as unknown as Assignment, 'NEEDS_WORK'),
        tokens.other,
      )
    ).status,
  ).toBe(200);
  const next = await f.h.claim('a', (await f.h.inbox('a', 'worker'))[0]!, 'rework');
  expect(next.status).toBe(200);
  const assignment = next.body as unknown as Assignment;
  const rework = {
    assignmentId: assignment.assignmentId,
    processInstanceId: assignment.processInstanceId,
    token: assignment.token,
    taskId: assignment.taskId!,
    attempt: assignment.attempt!,
    previousAttempt: 0,
    previousReviewedSha: f.concurrent,
    integrationSha: f.merged,
  };
  const conflict = (changes: Partial<typeof rework> = {}, paths = ['src/change.ts']) =>
    f.transition('conflict_peer', { rework: { ...rework, ...changes }, conflictingPaths: paths });
  return { ...f, rework, conflict };
}

describe.each(['memory', 'sqlite'] as const)('%s peer Git preparation coordinator', (kind) => {
  it('records a reviewed rework conflict once while preserving confirmed peer history and worker outcomes', async () => {
    const f = await reworkFixture(kind);
    const pin = f.h.store.getRunGitState(tenant, f.h.runId);
    const outcomes = structuredClone(
      f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes,
    );
    const signal = vi.spyOn(f.h.services.wakeup, 'signal');
    const result = await f.conflict();
    expect(result.preparationRequirements).toMatchObject([{ state: 'confirmed' }]);
    const metadata = f.h.store.getSharedRun(tenant, f.h.runId)!;
    expect(Object.keys(metadata.reconciliation!.decisions)).toEqual([
      expect.stringContaining(`git-preparation-rework:${f.dependency.depId}:${f.h.ids.a}:1:`),
    ]);
    expect(Object.values(metadata.reconciliation!.decisions)[0]).toContain('src/change.ts');
    expect(metadata.pendingBulletins).toMatchObject([
      { kind: 'merge_conflict_detected', paths: ['src/change.ts'] },
    ]);
    expect(signal).toHaveBeenCalledWith(metadata.coordination!.coordinatorActorId);
    f.h.clock.advanceMs(1000);
    f.h.store.putCrossCrewDependency({ ...f.dependency, updatedAt: f.h.clock.now().toISOString() });
    expect(await f.conflict()).toEqual(result);
    expect(f.h.store.getSharedRun(tenant, f.h.runId)!.pendingBulletins).toEqual(
      metadata.pendingBulletins,
    );
    expect(f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes).toEqual(outcomes);
    expect(f.h.store.getRunGitState(tenant, f.h.runId)).toEqual(pin);
    expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ state: 'claimed', attempt: 1 });
    await expect(f.conflict({}, ['different.ts'])).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('replays a reviewed rework conflict after completed planning requires operator triage', async () => {
    const f = await reworkFixture(kind);
    f.h.publishFixtureWork('existing-work');
    const invitation = (await f.h.inbox('b', 'worker')).find(
      (entry) => entry.taskId === `${f.h.runId}:existing-work`,
    );
    expect(invitation).toBeDefined();
    f.h.store.putSharedRun({
      ...f.h.store.getSharedRun(tenant, f.h.runId)!,
      planningState: 'complete',
      deliveryPr: {
        runId: f.h.runId,
        prNumber: 42,
        prUrl: 'https://github.com/owner/repo/pull/42',
        headBranch: `postbox/run-${f.h.runId}`,
        headSha: f.merged,
        baseBranch: 'main',
        updatedAt: f.h.clock.now().toISOString(),
      },
    });
    const result = await f.conflict();
    const metadata = f.h.store.getSharedRun(tenant, f.h.runId)!;
    expect(metadata.waitReason).toBe('waiting_on_operator_triage');
    expect(metadata.ownerNeeded).toBe(true);
    expect(Object.keys(metadata.reconciliation!.decisions)).toEqual([
      expect.stringContaining(`git-preparation-rework:${f.dependency.depId}:${f.h.ids.a}:1:`),
    ]);
    expect(Object.values(metadata.reconciliation!.decisions)[0]).toContain('operator recovery');
    const internal = f.h.services.shared! as unknown as {
      reconcileVerificationOwnerNeededInTx(metadata: SharedRunRecord): boolean;
    };
    f.h.store.transaction(() => {
      expect(internal.reconcileVerificationOwnerNeededInTx(metadata)).toBe(false);
      expect(metadata.ownerNeeded).toBe(true);
      f.h.store.putSharedRun(metadata);
    });
    // The operator hold also fences invitations fetched before the rework conflict.
    const claim = await f.h.claim('b', invitation!, 'held-rework-claim');
    expect(claim.status, JSON.stringify(claim.body)).toBe(403);
    expect(claim.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(f.h.store.getTask(tenant, invitation!.taskId!)?.state).toBe('ready');
    expect(f.h.store.getSharedRun(tenant, f.h.runId)?.ownerNeeded).toBe(true);
    expect(await f.conflict()).toEqual(result);
    expect(f.h.store.getSharedRun(tenant, f.h.runId)!.pendingBulletins).toEqual(
      metadata.pendingBulletins,
    );
  });

  it('fences reviewed rework conflict reports against current assignment, source, tip and dependency authority', async () => {
    const f = await reworkFixture(kind);
    await f.conflict();
    const before = structuredClone(f.h.store.getSharedRun(tenant, f.h.runId));
    for (const changes of [
      { assignmentId: 'stale' },
      { processInstanceId: 'stale' },
      { token: 'z'.repeat(43) },
      { taskId: f.h.ids.b },
      { attempt: 2 },
      { previousAttempt: 1 },
      { previousReviewedSha: f.base },
      { integrationSha: f.downstream },
    ])
      await expect(f.conflict(changes)).rejects.toMatchObject({
        code: expect.stringMatching(/CONFLICT|STALE_ASSIGNMENT/),
      });
    f.h.store.putCrossCrewDependency({
      ...f.dependency,
      depId: 'unrelated',
      dependentTaskId: f.h.ids.b,
    });
    const pin = f.h.store.getRunGitState(tenant, f.h.runId)!;
    f.h.store.upsertRunGitState({
      ...pin,
      peerPreparations: [
        ...pin.peerPreparations!,
        { ...pin.peerPreparations![0]!, depId: 'unrelated' },
      ],
    });
    await expect(
      f.transition('conflict_peer', {
        depId: 'unrelated',
        rework: f.rework,
        conflictingPaths: ['src/change.ts'],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    f.h.store.upsertRunGitState({
      ...f.h.store.getRunGitState(tenant, f.h.runId)!,
      integrationSha: f.concurrent,
    });
    await expect(f.conflict()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.h.store.getSharedRun(tenant, f.h.runId)).toEqual(before);
  });

  it('prepares a late peer dependency for a done run with an open delivery PR without reopening work', async () => {
    const f = await fixture(kind);
    f.h.store.putCrossCrewDependency({ ...f.dependency, state: 'waiting' });
    for (const task of f.h.store.listTasks(f.h.runId))
      f.h.store.updateTask({ ...task, state: 'completed' });
    const run = { ...f.h.store.getCrewRun(tenant, f.h.runId)!, state: 'done' as const };
    f.h.store.updateCrewRun(run);
    const deliveryPr = {
      runId: f.h.runId,
      prNumber: 42,
      prUrl: 'https://github.com/owner/repo/pull/42',
      headBranch: `postbox/run-${f.h.runId}`,
      headSha: f.downstream,
      baseBranch: 'main',
      updatedAt: f.h.clock.now().toISOString(),
    };
    f.h.store.putSharedRun({ ...f.h.store.getSharedRun(tenant, f.h.runId)!, deliveryPr });
    f.h.store.putCrossCrewDependency(f.dependency);
    const tasks = f.h.store.listTasks(f.h.runId);
    expect(await f.transition('prepare_peer')).toMatchObject({
      preparationRequirements: [{ state: 'prepared' }],
    });
    f.publish(f.merged);
    const confirmed = await f.transition('confirm_peer', { integratedSha: f.merged });
    expect(confirmed).toMatchObject({
      run: { integrationSha: f.merged },
      preparationRequirements: [{ state: 'confirmed', integratedSha: f.merged }],
    });
    const confirmedPin = f.h.store.getRunGitState(tenant, f.h.runId);
    f.h.clock.advanceMs(1000);
    expect(await f.transition('confirm_peer', { integratedSha: f.merged })).toEqual(confirmed);
    expect(await f.transition('prepare_peer')).toEqual(confirmed);
    expect(f.h.store.getRunGitState(tenant, f.h.runId)).toEqual(confirmedPin);
    expect(f.h.store.getCrewRun(tenant, f.h.runId)).toEqual(run);
    expect(f.h.store.listTasks(f.h.runId)).toEqual(tasks);
    expect(f.h.store.getSharedRun(tenant, f.h.runId)).toMatchObject({
      deliveryPr: { ...deliveryPr, headSha: f.merged },
      deliveryRevalidationSha: f.merged,
    });
  });

  it('scopes preparation requirements to task ancestry and excludes wait-only dependencies', async () => {
    const f = await fixture(kind);
    const independent = f.h.publishFixtureWork('independent');
    f.h.store.putCrossCrewDependency({ ...f.dependency, depId: 'wait-only', gitMode: 'wait_only' });
    for (const taskId of [f.h.ids.a, f.h.ids.b, f.h.ids.integration]) {
      expect(await f.state({ action: 'get', taskId })).toMatchObject({
        run: { integrationSha: f.downstream },
        preparationRequirements: [{ ...f.binding, state: 'required', dependentTaskId: f.h.ids.a }],
      });
    }
    expect(await f.state({ action: 'get', taskId: independent })).toMatchObject({
      preparationRequirements: [],
    });
    await expect(f.state({ action: 'get', taskId: 'other-run:task' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('requires preparation and verifies both peer and prior downstream history before confirmation', async () => {
    const f = await fixture(kind);
    f.publish(f.merged);
    await expect(f.transition('confirm_peer', { integratedSha: f.merged })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    const prepared = await f.transition('prepare_peer');
    expect(prepared).toMatchObject({
      preparationRequirements: [{ ...f.binding, state: 'prepared' }],
    });
    f.h.clock.advanceMs(1000);
    expect(await f.transition('prepare_peer')).toEqual(prepared);
    for (const invalid of [f.peer, f.downstream]) {
      f.publish(invalid);
      await expect(f.transition('confirm_peer', { integratedSha: invalid })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(f.h.store.getRunGitState(tenant, f.h.runId)?.integrationSha).toBe(f.downstream);
    }
    f.publish(f.merged);
    await expect(
      f.transition('confirm_peer', { integratedSha: f.downstream }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const confirmed = await f.transition('confirm_peer', { integratedSha: f.merged });
    expect(confirmed).toMatchObject({
      run: { integrationSha: f.merged },
      preparationRequirements: [{ state: 'confirmed', integratedSha: f.merged }],
    });
    expect(await f.transition('confirm_peer', { integratedSha: f.merged })).toEqual(confirmed);
    expect(f.h.store.getRunGitState(tenant, f.h.runId)).toMatchObject({
      integrationSha: f.merged,
      peerPreparations: [{ ...f.binding, state: 'confirmed', integratedSha: f.merged }],
    });
    const invitation = (await f.h.inbox('a', 'worker')).find((entry) => entry.taskId === f.h.ids.a);
    expect(invitation).toBeDefined();
    const claim = await f.h.claim('a', invitation!, 'prepared-peer-claim');
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    f.publish(f.concurrent);
    f.h.store.upsertRunGitState({
      ...f.h.store.getRunGitState(tenant, f.h.runId)!,
      integrationSha: f.concurrent,
    });
    expect(await f.transition('confirm_peer', { integratedSha: f.merged })).toMatchObject({
      run: { integrationSha: f.concurrent },
      preparationRequirements: [{ state: 'confirmed', integratedSha: f.merged }],
    });
    await expect(
      f.transition('prepare_peer', { expectedIntegrationSha: f.concurrent }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      f.transition('confirm_peer', { integratedSha: f.concurrent }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    f.publish(f.peer);
    await expect(f.transition('confirm_peer', { integratedSha: f.merged })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(f.h.store.getRunGitState(tenant, f.h.runId)?.integrationSha).toBe(f.concurrent);
  });

  it('rejects stale exact peer and downstream bindings without changing durable preparation', async () => {
    const f = await fixture(kind);
    await f.transition('prepare_peer');
    f.publish(f.concurrent);
    const prepared = f.h.store.getRunGitState(tenant, f.h.runId);
    f.h.store.putCrossCrewDependency({ ...f.dependency, satisfiedSha: f.base });
    await expect(f.transition('confirm_peer', { integratedSha: f.merged })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(f.h.store.getRunGitState(tenant, f.h.runId)).toEqual(prepared);
    f.h.store.putCrossCrewDependency(f.dependency);
    f.h.store.upsertRunGitState({ ...prepared!, integrationSha: f.concurrent });
    await expect(f.transition('confirm_peer', { integratedSha: f.merged })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(f.h.store.getRunGitState(tenant, f.h.runId)?.integrationSha).toBe(f.concurrent);
    expect(await f.state()).toMatchObject({
      preparationRequirements: [{ state: 'required', expectedIntegrationSha: f.concurrent }],
    });
    await f.transition('prepare_peer', { expectedIntegrationSha: f.concurrent });
    await f.transition('confirm_peer', {
      expectedIntegrationSha: f.concurrent,
      integratedSha: f.concurrent,
    });
  });

  it.each(['downstream publication', 'peer revision'] as const)(
    'rechecks authority when %s changes during remote verification',
    async (changed) => {
      const f = await fixture(kind);
      await f.transition('prepare_peer');
      f.publish(f.concurrent);
      const verify = f.h.shared.verifyRepository;
      let advance!: () => void;
      const entered = new Promise<void>((resolve) => {
        advance = resolve;
      });
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(f.h.shared, 'verifyRepository').mockImplementationOnce(async () => {
        advance();
        await blocked;
        return verify();
      });
      const confirmation = f.transition('confirm_peer', { integratedSha: f.merged });
      const rejection = expect(confirmation).rejects.toMatchObject({ code: 'CONFLICT' });
      await entered;
      if (changed === 'downstream publication') {
        f.h.store.upsertRunGitState({
          ...f.h.store.getRunGitState(tenant, f.h.runId)!,
          integrationSha: f.concurrent,
        });
      } else {
        f.h.store.putCrossCrewDependency({ ...f.dependency, satisfiedSha: f.concurrent });
      }
      release();
      await rejection;
      expect(f.h.store.getRunGitState(tenant, f.h.runId)).toMatchObject({
        integrationSha: changed === 'downstream publication' ? f.concurrent : f.downstream,
        peerPreparations: [{ state: 'prepared' }],
      });
    },
  );

  it('persists replayable conflicts and wakes coordinator replanning', async () => {
    const f = await fixture(kind);
    await f.transition('prepare_peer');
    const signal = vi.spyOn(f.h.services.wakeup, 'signal');
    const conflict = await f.transition('conflict_peer', { conflictingPaths: ['src/change.ts'] });
    expect(conflict).toMatchObject({
      preparationRequirements: [{ state: 'conflict', conflictingPaths: ['src/change.ts'] }],
    });
    expect(f.h.store.getRunGitState(tenant, f.h.runId)).toMatchObject({
      integrationSha: f.downstream,
      peerPreparations: [{ ...f.binding, state: 'conflict', conflictingPaths: ['src/change.ts'] }],
    });
    const metadata = f.h.store.getSharedRun(tenant, f.h.runId)!;
    expect(metadata.reconciliation?.decisions[`git-preparation:${f.dependency.depId}`]).toContain(
      'src/change.ts',
    );
    expect(signal).toHaveBeenCalledWith(metadata.coordination!.coordinatorActorId);
    expect(metadata.pendingBulletins).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'merge_conflict_detected' })]),
    );
    f.h.clock.advanceMs(1000);
    expect(await f.transition('conflict_peer', { conflictingPaths: ['src/change.ts'] })).toEqual(
      conflict,
    );
    expect(f.h.store.getSharedRun(tenant, f.h.runId)?.pendingBulletins).toEqual(
      metadata.pendingBulletins,
    );
    expect(await f.state()).toMatchObject({ preparationRequirements: [{ state: 'conflict' }] });
    expect(await f.transition('prepare_peer')).toEqual(conflict);
    f.publish(f.merged);
    expect(await f.transition('confirm_peer', { integratedSha: f.merged })).toMatchObject({
      preparationRequirements: [{ state: 'confirmed' }],
    });
    expect(
      f.h.store.getSharedRun(tenant, f.h.runId)?.reconciliation?.decisions[
        `git-preparation:${f.dependency.depId}`
      ],
    ).toBeUndefined();
    await expect(
      f.transition('conflict_peer', { conflictingPaths: ['src/change.ts'] }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it.each(['direct', 'scheduled'] as const)(
    'routes a completed-run preparation conflict to bounded operator triage after %s preparation',
    async (trigger) => {
      const f = await fixture(kind);
      const internal = f.h.services.shared! as unknown as {
        boundRun(credential: SharedCredential, runId: string): SharedRunContext;
        reconcileVerificationOwnerNeededInTx(metadata: SharedRunRecord): boolean;
        publishInvitation(
          credential: SharedCredential,
          context: SharedRunContext,
          kind: 'planning',
          correlationId: string,
          operation: 'reconcile',
        ): void;
      };
      const planner = f.h.shared.credentials.find((entry) => entry.id === 'contributor')!;
      f.h.store.transaction(() => {
        const context = internal.boundRun(planner, f.h.runId);
        internal.publishInvitation(planner, context, 'planning', 'prior-planner', 'reconcile');
        f.h.store.putSharedRun(context.metadata);
      });
      const planningInvite = (await f.h.inbox('a', 'planner')).find(
        (entry) => entry.kind === 'planning_request',
      )!;
      expect(planningInvite).toBeDefined();
      const priorClaim = await f.h.claim('a', planningInvite, 'prior-planner');
      expect(priorClaim.status, JSON.stringify(priorClaim.body)).toBe(200);
      const metadata = f.h.store.getSharedRun(tenant, f.h.runId)!;
      metadata.coordination!.assignments.find(
        (entry) => entry.assignmentId === priorClaim.body.assignmentId,
      )!.state = 'completed';
      metadata.planningState = 'complete';
      metadata.stage = 'delivered';
      metadata.deliveryPr = {
        runId: f.h.runId,
        prNumber: 42,
        prUrl: 'https://github.com/owner/repo/pull/42',
        headBranch: `postbox/run-${f.h.runId}`,
        headSha: f.downstream,
        baseBranch: 'main',
        updatedAt: f.h.clock.now().toISOString(),
      };
      f.h.store.putSharedRun(metadata);
      f.h.store.updateCrewRun({ ...f.h.store.getCrewRun(tenant, f.h.runId)!, state: 'done' });
      for (const task of f.h.store.listTasks(f.h.runId))
        f.h.store.updateTask({ ...task, state: 'completed' });
      const tasks = f.h.store.listTasks(f.h.runId);

      await f.transition('prepare_peer');
      const invitations = trigger === 'scheduled' ? await f.h.inbox('a', 'planner') : [];
      const recovery = invitations.find((entry) => entry.kind === 'coordination_request') as
        ((typeof invitations)[number] & { bulletinBatch: SharedBulletinBatchIdentity }) | undefined;
      if (trigger === 'scheduled') {
        expect(recovery).toBeDefined();
        expect(f.h.store.getCrewRun(tenant, f.h.runId)?.state).toBe('executing');
      }
      const conflict = await f.transition('conflict_peer', { conflictingPaths: ['src/change.ts'] });
      expect(f.h.store.getCrewRun(tenant, f.h.runId)?.state).toBe('paused');
      const triage = f.h.store.getSharedRun(tenant, f.h.runId)!;
      expect(triage).toMatchObject({
        planningState: 'complete',
        stage: 'in_dev',
        ownerNeeded: true,
        waitReason: 'waiting_on_operator_triage',
        deliveryPr: metadata.deliveryPr,
      });
      expect(triage.reconciliation?.decisions[`git-preparation:${f.dependency.depId}`]).toContain(
        'operator recovery',
      );
      expect(internal.reconcileVerificationOwnerNeededInTx(triage)).toBe(false);
      expect(triage.ownerNeeded).toBe(true);
      const invitationCount = triage.coordination!.invitations.length;
      for (let turn = 0; turn < 2; turn++) {
        expect(await f.h.inbox('a', 'planner')).toEqual([]);
        expect(f.h.store.getSharedRun(tenant, f.h.runId)?.coordination!.invitations).toHaveLength(
          invitationCount,
        );
      }
      if (recovery) {
        // Pausing must also reject the invitation already fetched before the conflict.
        const claim = await f.h.request(
          'claim',
          {
            ...envelope('recover-preparation'),
            runId: f.session.runId,
            sessionId: f.session.sessionId,
            generation: f.session.generation,
            kind: 'coordination',
            coordinationKind: 'bulletin',
            bulletinBatch: recovery.bulletinBatch,
            invitationMessageId: recovery.messageId,
            processInstanceId: 'recover-preparation',
          },
          tokens.contributor,
        );
        expect(claim.status, JSON.stringify(claim.body)).toBe(403);
        expect(claim.body).toMatchObject({ code: 'FORBIDDEN' });
      }
      expect(f.h.store.listTasks(f.h.runId)).toEqual(tasks);
      expect(
        f.h.store
          .getSharedRun(tenant, f.h.runId)!
          .coordination!.assignments.find(
            (entry) => entry.assignmentId === priorClaim.body.assignmentId,
          )?.state,
      ).toBe('completed');
      if (kind === 'sqlite') {
        const restarted = await f.restart();
        expect(restarted.getCrewRun(tenant, f.h.runId)?.state).toBe('paused');
        expect(restarted.getSharedRun(tenant, f.h.runId)).toMatchObject({
          ownerNeeded: true,
          waitReason: 'waiting_on_operator_triage',
        });
      }
      f.h.clock.advanceMs(1000);
      expect(await f.transition('conflict_peer', { conflictingPaths: ['src/change.ts'] })).toEqual(
        conflict,
      );
      expect(await f.transition('prepare_peer')).toEqual(conflict);
      expect(f.h.store.getRunGitState(tenant, f.h.runId)?.integrationSha).toBe(f.downstream);
      expect(f.h.store.getSharedRun(tenant, f.h.runId)?.pendingBulletins).toEqual(
        triage.pendingBulletins,
      );
      expect(f.h.store.getCrewRun(tenant, f.h.runId)?.state).toBe('paused');
    },
  );

  it.each(['absent', 'merged', 'closed'] as const)(
    'rejects completed-run conflict recovery when its delivery PR is %s',
    async (status) => {
      const f = await fixture(kind);
      await f.transition('prepare_peer');
      const metadata = f.h.store.getSharedRun(tenant, f.h.runId)!;
      if (status !== 'absent')
        metadata.deliveryPr = {
          runId: f.h.runId,
          prNumber: 42,
          prUrl: 'https://github.com/owner/repo/pull/42',
          headBranch: `postbox/run-${f.h.runId}`,
          headSha: f.downstream,
          baseBranch: 'main',
          updatedAt: f.h.clock.now().toISOString(),
          ...(status === 'merged'
            ? { mergedAt: f.h.clock.now().toISOString() }
            : { closedAt: f.h.clock.now().toISOString() }),
        };
      f.h.store.putSharedRun(metadata);
      f.h.store.updateCrewRun({ ...f.h.store.getCrewRun(tenant, f.h.runId)!, state: 'done' });
      const run = f.h.store.getCrewRun(tenant, f.h.runId);
      const pin = f.h.store.getRunGitState(tenant, f.h.runId);
      const signal = vi.spyOn(f.h.services.wakeup, 'signal');
      await expect(
        f.transition('conflict_peer', { conflictingPaths: ['src/change.ts'] }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.h.store.getCrewRun(tenant, f.h.runId)).toEqual(run);
      expect(f.h.store.getRunGitState(tenant, f.h.runId)).toEqual(pin);
      expect(f.h.store.getSharedRun(tenant, f.h.runId)).toEqual(metadata);
      expect(signal).not.toHaveBeenCalled();

      // An old conflict receipt cannot bypass the terminal recovery boundary on replay.
      f.h.store.upsertRunGitState({
        ...pin!,
        peerPreparations: [
          {
            ...f.binding,
            state: 'conflict',
            conflictingPaths: ['src/change.ts'],
            updatedAt: f.h.clock.now().toISOString(),
          },
        ],
      });
      const conflictPin = f.h.store.getRunGitState(tenant, f.h.runId);
      await expect(
        f.transition('conflict_peer', { conflictingPaths: ['src/change.ts'] }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.h.store.getRunGitState(tenant, f.h.runId)).toEqual(conflictPin);
      expect(f.h.store.getSharedRun(tenant, f.h.runId)).toEqual(metadata);
      expect(signal).not.toHaveBeenCalled();
    },
  );

  it('rejects preparation outside the session run or for a dependency without peer Git work', async () => {
    const f = await fixture(kind);
    for (const [index, patch] of [
      { dependentRunId: 'peer' },
      { gitMode: 'wait_only' as const },
      { state: 'waiting' as const },
      { state: 'cancelled' as const },
    ].entries()) {
      const depId = `invalid-dependency-${index}`;
      f.h.store.putCrossCrewDependency({ ...f.dependency, depId, ...patch });
      await expect(f.transition('prepare_peer', { depId })).rejects.toMatchObject({
        code: expect.stringMatching(/CONFLICT|NOT_FOUND/),
      });
    }
    await expect(
      f.open().gitState(tokens.other, { ...f.session, ...f.binding, action: 'prepare_peer' }),
    ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
  });
});

it('retains preparation, confirmation, and conflict receipts across coordinator restart', async () => {
  const f = await fixture('sqlite');
  await f.transition('prepare_peer');
  await f.restart();
  expect(await f.state()).toMatchObject({ preparationRequirements: [{ state: 'prepared' }] });
  f.publish(f.merged);
  await f.transition('confirm_peer', { integratedSha: f.merged });
  const restarted = await f.restart();
  expect(await f.state()).toMatchObject({
    run: { integrationSha: f.merged },
    preparationRequirements: [{ state: 'confirmed' }],
  });
  const conflictDependency = {
    ...f.dependency,
    depId: 'second-peer-dependency',
    satisfiedSha: f.concurrent,
  };
  restarted.putCrossCrewDependency(conflictDependency);
  const second = {
    depId: conflictDependency.depId,
    satisfiedSha: f.concurrent,
    expectedIntegrationSha: f.merged,
  };
  await f.transition('prepare_peer', second);
  await f.transition('conflict_peer', { ...second, conflictingPaths: ['src/second.ts'] });
  await f.restart();
  expect(await f.state()).toMatchObject({
    preparationRequirements: expect.arrayContaining([
      expect.objectContaining({ depId: f.dependency.depId, state: 'confirmed' }),
      expect.objectContaining({
        ...second,
        state: 'conflict',
        conflictingPaths: ['src/second.ts'],
      }),
    ]),
  });
});
