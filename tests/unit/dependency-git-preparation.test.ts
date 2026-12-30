import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CrossCrewDependency } from '../../src/domain/cross-crew';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, hash, tenant, tokens } from '../helpers/shared-026';

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(kind: 'memory' | 'sqlite' = 'memory', runWide = false) {
  const root = await mkdtemp(join(tmpdir(), 'postbox-dependency-preparation-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'data.db');
  const h = await pactHarness(kind === 'sqlite' ? new SqliteStore(dbPath) : 'memory');
  cleanup.push(h.close);
  const work = join(root, 'work');
  const remote = join(root, 'remote.git');
  await mkdir(work);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Preparation test',
        '-c',
        'user.email=test@example.test',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  git('init', '--bare', '-b', 'main', remote);
  git('init', '-b', 'main');
  const commit = (name: string) => {
    git('commit', '--allow-empty', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('base');
  const downstream = commit('prior downstream work');
  git('checkout', '--detach', base);
  const peer = commit('peer work');
  git('checkout', '--detach', downstream);
  git('merge', '--no-ff', '--no-edit', peer);
  const merged = git('rev-parse', 'HEAD');
  git('checkout', '--detach', downstream);
  const concurrent = commit('concurrent downstream publication');
  git('merge', '--no-ff', '--no-edit', merged);
  const all = git('rev-parse', 'HEAD');
  git('push', remote, `${base}:refs/heads/main`, `${peer}:refs/heads/peer`);
  const publish = (sha: string) => git('push', remote, `+${sha}:refs/heads/postbox/run-${h.newer}`);
  publish(downstream);
  const pin = (integrationSha: string) =>
    h.store.upsertRunGitState({
      tenantId: tenant,
      crewRunId: h.newer,
      baseBranch: 'main',
      baseSha: base,
      integrationBranch: `postbox/run-${h.newer}`,
      integrationSha,
      updatedAt: h.clock.now().toISOString(),
    });
  pin(downstream);
  const dependency: CrossCrewDependency = {
    depId: 'dependency',
    tenantId: tenant,
    scopeId: 'scope',
    dependentRunId: h.newer,
    dependentTaskId: runWide ? undefined : h.taskId(h.newer),
    upstreamRunId: h.older,
    gitMode: 'rebase_onto_peer',
    state: 'satisfied',
    satisfiedSha: peer,
    satisfiedBranch: 'peer',
    createdAt: h.clock.now().toISOString(),
    updatedAt: h.clock.now().toISOString(),
  };
  h.store.putCrossCrewDependency(dependency);
  const older = h.store.getSharedRun(tenant, h.older)!;
  for (const assignment of older.coordination!.assignments) assignment.state = 'completed';
  h.store.putSharedRun(older);
  let pool: PoolInvitesService;
  const open = () => {
    pool = new PoolInvitesService({
      coordinatorUrl: 'https://coordinator.example.test',
      binaryBaseUrl: 'https://artifacts.example.test',
      verifyGitHubIdentity: async () => null,
      shared: h.config,
      clock: h.clock,
      store: h.store,
      bus: h.bus,
      wakeup: h.services.wakeup,
      publicationRemote: () => remote,
    });
  };
  open();
  const session = { scopeId: 'scope', runId: h.newer, ...h.session };
  const binding = {
    dependencyId: dependency.depId,
    satisfiedSha: peer,
    expectedIntegrationSha: downstream,
  };
  const state = (input: object, bearer = tokens.contributor) =>
    pool.gitState(bearer, { ...session, ...input });
  const pending = () =>
    pool.gitState(tokens.contributor, {
      scopeId: session.scopeId,
      ...h.session,
      action: 'pending_preparations',
    });
  const prepare = () => state({ ...binding, action: 'prepare_dependency' });
  const confirm = (preparedSha = merged) =>
    state({ ...binding, preparedSha, action: 'confirm_dependency' });
  const conflict = () =>
    state({ ...binding, action: 'conflict_dependency', conflictingPaths: ['src/common'] });
  const inbox = async (role: 'worker' | 'planner') => {
    const result = (await h.service.execute('inbox', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: 'preparation',
      scopeId: 'scope',
      ...h.session,
      role,
      limit: 100,
      waitMs: 0,
    })) as {
      deliveries: Array<{
        messageId: string;
        taskId?: string;
        kind: string;
        planningAttempt?: number;
      }>;
    };
    return result.deliveries.filter(
      (entry) => entry.kind === (role === 'worker' ? 'work_available' : 'planning_request'),
    );
  };
  let sequence = 0;
  const claimWork = async (taskId: string) => {
    const invitation = (await inbox('worker')).find((entry) => entry.taskId === taskId);
    expect(invitation, 'preparation-triggering invitation remains discoverable').toBeDefined();
    return h.service.execute('claim', tokens.contributor, {
      ...envelope(`work-${++sequence}`),
      ...h.session,
      runId: h.newer,
      kind: 'work',
      taskId,
      expectedAttempt: h.store.getTask(tenant, taskId)!.attempt,
      invitationMessageId: invitation!.messageId,
      processInstanceId: `work-${sequence}`,
    });
  };
  const publishAcceptedTask = (taskId = h.taskId(h.newer, 'independent')) => {
    const task = h.store.getTask(tenant, taskId)!;
    h.store.updateTask({ ...task, state: 'completed' });
    const metadata = h.store.getSharedRun(tenant, h.newer)!;
    const template = metadata.coordination!.assignments[0]!;
    const sourceDigest = hash('sibling source');
    const evidenceDigest = hash('sibling checks');
    const checksDigest = hash('test passed');
    const producerId = 'sibling-producer';
    const reviewId = 'sibling-review';
    const assignmentId = 'sibling-reviewer';
    metadata.coordination!.assignments.push(
      {
        ...template,
        assignmentId: producerId,
        kind: 'work',
        taskId,
        attempt: task.attempt,
        state: 'completed',
        userId: 'producer',
        memberId: 'producer-member',
      },
      {
        ...template,
        assignmentId,
        kind: 'review',
        taskId,
        attempt: task.attempt,
        state: 'reviewed',
        sourceDigest,
        userId: 'reviewer',
        memberId: 'reviewer-member',
      },
    );
    metadata.coordination!.outcomes.push({
      taskId,
      attempt: task.attempt,
      assignmentId: producerId,
      outcome: 'completed',
      sourceDigest,
      evidenceDigest,
      checksDigest,
      checks: [{ name: 'test', status: 'pass', evidenceDigest }],
      artifacts: [
        {
          kind: 'source',
          uri: 'https://artifacts.example.test/source',
          digest: sourceDigest,
          shareWithTaskIds: [taskId],
        },
        {
          kind: 'evidence',
          uri: 'https://artifacts.example.test/evidence',
          digest: evidenceDigest,
          shareWithTaskIds: [taskId],
        },
      ],
      completedAt: h.clock.now().toISOString(),
    });
    metadata.coordination!.reviewBindings.push({
      reviewId,
      assignmentId,
      taskId,
      attempt: task.attempt,
      sourceDigest,
      checksDigest,
      evidenceDigest,
      reviewerUserId: 'reviewer',
      reviewerMemberId: 'reviewer-member',
    });
    h.store.putSharedRun(metadata);
    h.store.insertReview({
      id: reviewId,
      tenantId: tenant,
      crewRunId: h.newer,
      taskId,
      attempt: task.attempt,
      decision: 'SHIP',
      feedback: 'Accepted sibling',
      createdAt: h.clock.now().toISOString(),
    });
    h.store.putPublication(tenant, {
      scopeId: 'scope',
      runId: h.newer,
      taskId,
      attempt: task.attempt,
      assignmentId,
      sourceDigest,
      baseSha: downstream,
      reviewedSha: concurrent,
      integratedSha: null,
      state: 'intent',
      updatedAt: h.clock.now().toISOString(),
    });
    return pool.publication(tokens.contributor, {
      ...session,
      taskId,
      attempt: task.attempt,
      sourceDigest,
      reviewedSha: concurrent,
      integratedSha: all,
      action: 'confirm',
    });
  };
  const restart = () => {
    if (kind === 'sqlite') {
      h.store.close();
      h.restart(new SqliteStore(dbPath));
    } else h.restart();
    open();
  };
  return {
    h,
    pending,
    publishAcceptedTask,
    state,
    prepare,
    confirm,
    conflict,
    binding,
    dependency,
    publish,
    pin,
    restart,
    inbox,
    claimWork,
    base,
    peer,
    downstream,
    merged,
    concurrent,
    all,
  };
}

describe.each(['memory', 'sqlite'] as const)('dependency Git preparation (%s)', (kind) => {
  it('does not authorize satisfied rebase dependencies until Git is confirmed and leaves independent work ready', async () => {
    const f = await fixture(kind);
    await expect(f.claimWork(f.h.taskId(f.h.newer))).rejects.toMatchObject({
      code: 'DEPENDENCY_BLOCKED',
    });
    const initial = await f.state({ action: 'get' });
    expect(initial.preparations).toEqual([
      expect.objectContaining({ ...f.binding, state: 'required' }),
    ]);
    expect(initial.preparations![0]!.affectedTaskIds.sort()).toEqual(
      [f.h.taskId(f.h.newer), f.h.taskId(f.h.newer, 'integration')].sort(),
    );
    await expect(f.claimWork(f.h.taskId(f.h.newer, 'independent'))).resolves.toMatchObject({
      kind: 'work',
    });
    await f.prepare();
    await expect(f.claimWork(f.h.taskId(f.h.newer))).rejects.toMatchObject({
      code: 'DEPENDENCY_BLOCKED',
    });
    f.publish(f.merged);
    await f.confirm();
    await expect(f.claimWork(f.h.taskId(f.h.newer))).resolves.toMatchObject({ kind: 'work' });
  });

  it('keeps ordinary dependent work blocked while its bounded conflict repair awaits planning', async () => {
    const f = await fixture(kind);
    await f.prepare();
    await f.conflict();
    await f.inbox('planner');
    const repair = f.h.store.getSharedRun(tenant, f.h.newer)!.gitPreparations![0]!.recoveryTaskId!;
    expect(repair).toBeTruthy();
    await expect(f.claimWork(f.h.taskId(f.h.newer))).rejects.toMatchObject({
      code: 'DEPENDENCY_BLOCKED',
    });
    expect(f.h.store.getTask(tenant, repair)?.state).toBe('blocked');
  });

  it('allows a scoped QA-only session to prepare and confirm peer history', async () => {
    const f = await fixture(kind);
    const token = 'qa-only-preparation';
    const contributor = f.h.config.credentials.find((entry) => entry.id === 'contributor')!;
    f.h.config.credentials.push({
      ...contributor,
      id: 'qa-only',
      tokenHash: hash(token),
      permissions: ['contribute'],
      roles: ['qa'],
    });
    const grant = f.h.store.getSharedGrant(tenant, 'scope', 'pool-a')!;
    f.h.store.putSharedGrant({ ...grant, roles: [...grant.roles, 'qa'] });
    const registered = (await f.h.service.execute('host_register', token, {
      ...envelope('register-qa-preparation'),
      scopeId: 'scope',
      hostId: 'qa-host',
      agentId: 'qa-agent',
      bootId: 'qa-boot',
      roles: ['qa'],
      capabilities: ['typescript'],
      workspaceIds: [contributor.workspaces[0]!.id],
      maxConcurrent: 1,
      runnerType: 'cli',
      provider: 'fake',
    })) as { sessionId: string; generation: number };
    const qa = { sessionId: registered.sessionId, generation: registered.generation };
    expect(f.h.store.getSharedSession(tenant, qa.sessionId)?.roles).toEqual(['qa']);
    await f.state({ ...qa, action: 'pin_run', baseBranch: 'main', baseSha: f.base }, token);
    const prepared = await f.state({ ...qa, ...f.binding, action: 'prepare_dependency' }, token);
    expect(prepared.preparations![0]!.state).toBe('preparing');
    f.publish(f.merged);
    const confirmed = await f.state(
      { ...qa, ...f.binding, action: 'confirm_dependency', preparedSha: f.merged },
      token,
    );
    expect(confirmed.preparations![0]!.state).toBe('confirmed');
    await expect(
      f.state({ ...qa, scopeId: 'other-scope', ...f.binding, action: 'prepare_dependency' }, token),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('schedules a fresh bounded repair after the previous repair was accepted and published', async () => {
    const f = await fixture(kind);
    await f.prepare();
    await f.conflict();
    await f.inbox('planner');
    const first = f.h.store.getSharedRun(tenant, f.h.newer)!.gitPreparations![0]!.recoveryTaskId!;
    const count = f.h.store.listTasks(f.h.newer).length;
    f.publish(f.all);
    await expect(f.publishAcceptedTask(first)).resolves.toMatchObject({
      state: 'published',
      integratedSha: f.all,
    });
    const accepted = f.h.store.getTask(tenant, first)!;
    expect(accepted.state).toBe('completed');
    const rebound = { ...f.binding, expectedIntegrationSha: f.all };
    await f.state({ ...rebound, action: 'prepare_dependency' });
    await f.state({ ...rebound, action: 'conflict_dependency', conflictingPaths: ['src/common'] });
    await f.inbox('planner');
    const next = f.h.store.getSharedRun(tenant, f.h.newer)!.gitPreparations![0]!;
    expect(next.recoveryTaskId).toBeTruthy();
    expect(next.recoveryTaskId).not.toBe(first);
    expect(next.recoveryTaskIds).toContain(first);
    expect(f.h.store.listTasks(f.h.newer)).toHaveLength(count + 1);
    expect(f.h.store.getTask(tenant, first)).toEqual(accepted);
    await f.inbox('planner');
    expect(f.h.store.listTasks(f.h.newer)).toHaveLength(count + 1);
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.gitPreparations![0]!.recoveryTaskId).toBe(
      next.recoveryTaskId,
    );
  });

  it('keeps wait_only dependencies immediately claimable', async () => {
    const f = await fixture(kind);
    f.h.store.putCrossCrewDependency({ ...f.dependency, gitMode: 'wait_only' });
    expect((await f.state({ action: 'get' })).preparations ?? []).toEqual([]);
    await expect(f.claimWork(f.h.taskId(f.h.newer))).resolves.toMatchObject({ kind: 'work' });
  });

  it('verifies peer and prior downstream history on the remote before confirming', async () => {
    const f = await fixture(kind);
    await f.prepare();
    for (const sha of [f.peer, f.downstream]) {
      f.publish(sha);
      await expect(f.confirm(sha)).rejects.toMatchObject({ code: 'CONFLICT' });
    }
    f.publish(f.merged);
    const confirmed = await f.confirm();
    expect(confirmed.preparations).toEqual([
      expect.objectContaining({ ...f.binding, state: 'confirmed', preparedSha: f.merged }),
    ]);
    expect(await f.confirm()).toEqual(confirmed);
    f.restart();
    expect((await f.state({ action: 'get' })).preparations).toEqual(confirmed.preparations);
    expect((await f.pending()).preparationRunIds).toEqual([]);
    await expect(f.claimWork(f.h.taskId(f.h.newer))).resolves.toMatchObject({ kind: 'work' });
  });

  it('rejects confirmations after either the satisfied SHA or expected downstream tip changes', async () => {
    const f = await fixture(kind);
    await f.prepare();
    f.publish(f.all);
    f.h.store.putCrossCrewDependency({ ...f.dependency, satisfiedSha: f.concurrent });
    await expect(f.confirm()).rejects.toMatchObject({ code: 'CONFLICT' });
    f.h.store.putCrossCrewDependency(f.dependency);
    f.pin(f.concurrent);
    await expect(f.confirm()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.h.store.getRunGitState(tenant, f.h.newer)?.integrationSha).toBe(f.concurrent);
    const binding = { ...f.binding, expectedIntegrationSha: f.concurrent };
    await f.state({ ...binding, action: 'prepare_dependency' });
    await f.state({ ...binding, action: 'confirm_dependency', preparedSha: f.all });
    expect(f.h.store.getRunGitState(tenant, f.h.newer)?.integrationSha).toBe(f.all);
  });

  it('rechecks authority when a sibling publication confirms during remote verification', async () => {
    const f = await fixture(kind);
    await f.prepare();
    f.publish(f.all);
    const verify = f.h.config.verifyRepository;
    let advanced = false;
    f.h.config.verifyRepository = async (scope) => {
      if (!advanced) {
        advanced = true;
        await expect(f.publishAcceptedTask()).resolves.toMatchObject({
          state: 'published',
          integratedSha: f.all,
        });
      }
      return verify(scope);
    };
    await expect(f.confirm()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(advanced).toBe(true);
    expect(f.h.store.getRunGitState(tenant, f.h.newer)?.integrationSha).toBe(f.all);
    expect((await f.state({ action: 'get' })).preparations).not.toContainEqual(
      expect.objectContaining({ state: 'confirmed' }),
    );
  });
  it('reopens bounded planning authority and schedules repair work after a late conflict on a completed run', async () => {
    const f = await fixture(kind);
    const tasks = f.h.store.listTasks(f.h.newer);
    for (const task of tasks) f.h.store.updateTask({ ...task, state: 'completed' });
    const metadata = f.h.store.getSharedRun(tenant, f.h.newer)!;
    for (const assignment of metadata.coordination!.assignments) assignment.state = 'completed';
    metadata.planningState = 'complete';
    metadata.stage = 'delivered';
    metadata.deliveryPr = {
      runId: f.h.newer,
      prNumber: 42,
      prUrl: 'https://github.com/owner/repo/pull/42',
      headBranch: `postbox/run-${f.h.newer}`,
      headSha: f.downstream,
      baseBranch: 'main',
      updatedAt: f.h.clock.now().toISOString(),
    };
    f.h.store.putSharedRun(metadata);
    f.h.store.updateCrewRun({ ...f.h.store.getCrewRun(tenant, f.h.newer)!, state: 'done' });
    await f.prepare();
    const conflicted = await f.conflict();
    expect(conflicted.preparations).toEqual([
      expect.objectContaining({ state: 'conflict', conflictingPaths: ['src/common'] }),
    ]);
    f.restart();
    expect((await f.state({ action: 'get' })).preparations).toEqual(conflicted.preparations);
    expect((await f.pending()).preparationRunIds).toEqual([f.h.newer]);
    await f.inbox('planner');
    const recovered = f.h.store.getSharedRun(tenant, f.h.newer)!;
    const recoveryTaskId = recovered.gitPreparations![0]!.recoveryTaskId!;
    expect(recoveryTaskId).toBeTruthy();
    expect(f.h.store.getCrewRun(tenant, f.h.newer)?.state).toBe('executing');
    expect(f.h.store.listTasks(f.h.newer)).toHaveLength(tasks.length + 1);
    for (const task of tasks) expect(f.h.store.getTask(tenant, task.id)?.state).toBe('completed');
    await f.conflict();
    await f.inbox('planner');
    expect(f.h.store.listTasks(f.h.newer)).toHaveLength(tasks.length + 1);
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.gitPreparations![0]!.recoveryTaskId).toBe(
      recoveryTaskId,
    );
    expect(
      (await f.inbox('planner')).some(
        (entry) => entry.planningAttempt === recovered.planningAttempt,
      ),
    ).toBe(true);
    const planner = await f.h.claim(f.h.claimInput(f.h.newer, 'claim-recovery-planner'));
    const change = (await f.h.service.execute('change_request', tokens.contributor, {
      ...envelope('request-preparation-repair'),
      runId: f.h.newer,
      blocker: {
        classification: 'in_scope_prerequisite',
        reason: 'Resolve the persisted peer preparation conflict',
        affectedTaskIds: [recoveryTaskId],
        evidenceDigest: hash('conflict evidence'),
      },
    })) as { requestId: string };
    await f.h.service.execute('change_amend', tokens.contributor, {
      ...envelope('amend-preparation-repair'),
      ...f.h.session,
      runId: f.h.newer,
      assignmentId: planner.assignmentId,
      token: planner.token,
      processInstanceId: planner.processInstanceId,
      planningAttempt: planner.planningAttempt,
      expectedRevision: f.h.store.getCrewRevision(tenant, f.h.newer),
      designManifestDigest: hash('accepted design'),
      designReviewReceiptId: 'design',
      expectedDesignRegistryRevision: 1,
      changeRequestId: change.requestId,
      newTasks: [
        {
          key: 'resolve-peer-conflict',
          territory: ['src/common'],
          contracts: ['API.v1'],
          title: 'Resolve peer conflict',
          description: 'Merge peer and downstream histories and resolve the recorded conflict',
          dependsOn: [],
          substantial: false,
          integration: false,
          role: 'worker',
          capabilities: [],
          reviewCapabilities: [],
        },
      ],
      addDependencies: [{ taskId: recoveryTaskId, dependsOn: ['resolve-peer-conflict'] }],
    });
    const resolver = f.h.taskId(f.h.newer, 'resolve-peer-conflict');
    // A repair exemption applies only to its own exact dependency tuple.
    const otherDependency = {
      ...f.dependency,
      depId: 'other-dependency',
      dependentTaskId: undefined,
      satisfiedSha: f.concurrent,
    };
    f.h.store.putCrossCrewDependency(otherDependency);
    await expect(f.claimWork(resolver)).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
    f.h.store.putCrossCrewDependency({ ...otherDependency, state: 'cancelled' });
    f.pin(f.concurrent);
    await expect(f.claimWork(resolver)).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
    const stale = (await f.state({ action: 'get' })).preparations![0]!;
    expect(stale.recoveryTaskId).toBeUndefined();
    expect(stale.recoveryTaskIds).toBeUndefined();
    const rebound = { ...f.binding, expectedIntegrationSha: f.concurrent };
    await f.state({ ...rebound, action: 'prepare_dependency' });
    await expect(f.claimWork(resolver)).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
    await f.state({ ...rebound, action: 'conflict_dependency', conflictingPaths: ['src/common'] });
    await f.inbox('planner');
    expect(f.h.store.listTasks(f.h.newer)).toHaveLength(tasks.length + 2);
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.gitPreparations![0]!.recoveryTaskId).toBe(
      recoveryTaskId,
    );
    await expect(f.claimWork(resolver)).resolves.toMatchObject({ kind: 'work', taskId: resolver });
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.gitPreparations![0]!.state).toBe('conflict');
    expect(f.h.store.getRunGitState(tenant, f.h.newer)?.integrationSha).toBe(f.concurrent);
    for (const task of tasks) expect(f.h.store.getTask(tenant, task.id)?.state).toBe('completed');
  });
  it('schedules one bounded repair graph for two current run-wide conflicts', async () => {
    const f = await fixture(kind, true);
    const tasks = f.h.store.listTasks(f.h.newer);
    for (const task of tasks) f.h.store.updateTask({ ...task, state: 'completed' });
    const metadata = f.h.store.getSharedRun(tenant, f.h.newer)!;
    for (const assignment of metadata.coordination!.assignments) assignment.state = 'completed';
    metadata.planningState = 'complete';
    metadata.stage = 'delivered';
    metadata.deliveryPr = {
      runId: f.h.newer,
      prNumber: 42,
      prUrl: 'https://github.com/owner/repo/pull/42',
      headBranch: `postbox/run-${f.h.newer}`,
      headSha: f.downstream,
      baseBranch: 'main',
      updatedAt: f.h.clock.now().toISOString(),
    };
    f.h.store.putSharedRun(metadata);
    f.h.store.updateCrewRun({ ...f.h.store.getCrewRun(tenant, f.h.newer)!, state: 'done' });
    const second = {
      ...f.dependency,
      depId: 'second-peer',
      dependentTaskId: undefined,
      satisfiedSha: f.concurrent,
    };
    f.h.store.putCrossCrewDependency(second);
    await f.prepare();
    await f.conflict();
    const secondBinding = {
      ...f.binding,
      dependencyId: second.depId,
      satisfiedSha: second.satisfiedSha,
    };
    await f.state({ ...secondBinding, action: 'prepare_dependency' });
    const conflicted = await f.state({
      ...secondBinding,
      action: 'conflict_dependency',
      conflictingPaths: ['src/common'],
    });
    expect(conflicted.preparations).toHaveLength(2);
    expect(conflicted.preparations!.every((entry) => entry.state === 'conflict')).toBe(true);
    f.restart();
    expect((await f.state({ action: 'get' })).preparations).toEqual(conflicted.preparations);
    await f.inbox('planner');
    const recovered = f.h.store.getSharedRun(tenant, f.h.newer)!;
    const recoveryTaskId = recovered.gitPreparations![0]!.recoveryTaskId!;
    expect(recoveryTaskId).toBeTruthy();
    expect(new Set(recovered.gitPreparations!.map((entry) => entry.recoveryTaskId))).toEqual(
      new Set([recoveryTaskId]),
    );
    expect(
      recovered.coordination!.invitations.filter(
        (entry) => entry.kind === 'planning' && entry.state === 'active',
      ),
    ).toHaveLength(1);
    expect(f.h.store.getCrewRun(tenant, f.h.newer)?.state).toBe('executing');
    expect(f.h.store.listTasks(f.h.newer)).toHaveLength(tasks.length + 1);
    for (const task of tasks) expect(f.h.store.getTask(tenant, task.id)?.state).toBe('completed');
    await f.conflict();
    await f.inbox('planner');
    expect(f.h.store.listTasks(f.h.newer)).toHaveLength(tasks.length + 1);
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.gitPreparations![0]!.recoveryTaskId).toBe(
      recoveryTaskId,
    );
    expect(
      (await f.inbox('planner')).some(
        (entry) => entry.planningAttempt === recovered.planningAttempt,
      ),
    ).toBe(true);
    const planner = await f.h.claim(f.h.claimInput(f.h.newer, 'claim-recovery-planner'));
    const change = (await f.h.service.execute('change_request', tokens.contributor, {
      ...envelope('request-preparation-repair'),
      runId: f.h.newer,
      blocker: {
        classification: 'in_scope_prerequisite',
        reason: 'Resolve the persisted peer preparation conflict',
        affectedTaskIds: [recoveryTaskId],
        evidenceDigest: hash('conflict evidence'),
      },
    })) as { requestId: string };
    await f.h.service.execute('change_amend', tokens.contributor, {
      ...envelope('amend-preparation-repair'),
      ...f.h.session,
      runId: f.h.newer,
      assignmentId: planner.assignmentId,
      token: planner.token,
      processInstanceId: planner.processInstanceId,
      planningAttempt: planner.planningAttempt,
      expectedRevision: f.h.store.getCrewRevision(tenant, f.h.newer),
      designManifestDigest: hash('accepted design'),
      designReviewReceiptId: 'design',
      expectedDesignRegistryRevision: 1,
      changeRequestId: change.requestId,
      newTasks: [
        {
          key: 'resolve-peer-conflict',
          territory: ['src/common'],
          contracts: ['API.v1'],
          title: 'Resolve peer conflict',
          description: 'Merge peer and downstream histories and resolve the recorded conflict',
          dependsOn: [],
          substantial: false,
          integration: false,
          role: 'worker',
          capabilities: [],
          reviewCapabilities: [],
        },
      ],
      addDependencies: [{ taskId: recoveryTaskId, dependsOn: ['resolve-peer-conflict'] }],
    });
    const resolver = f.h.taskId(f.h.newer, 'resolve-peer-conflict');
    expect(
      f.h.store
        .getSharedRun(tenant, f.h.newer)!
        .gitPreparations!.every((entry) => entry.recoveryTaskIds?.includes(resolver)),
    ).toBe(true);
    await expect(f.claimWork(resolver)).resolves.toMatchObject({ kind: 'work', taskId: resolver });
    expect(f.h.store.getSharedRun(tenant, f.h.newer)!.gitPreparations![0]!.state).toBe('conflict');
    expect(f.h.store.getRunGitState(tenant, f.h.newer)?.integrationSha).toBe(f.downstream);
    for (const task of tasks) expect(f.h.store.getTask(tenant, task.id)?.state).toBe('completed');
  });
});
