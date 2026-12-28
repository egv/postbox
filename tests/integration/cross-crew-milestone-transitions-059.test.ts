import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import type { SharedCredential, SharedReviewInput } from '../../src/domain/shared';
import { BULLETIN_MAX_BYTES } from '../../src/services/cross-crew-bulletins';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { seedRun } from '../helpers/cross-crew-bulletins';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, grantInput, hash, registerInput, tenant, tokens } from '../helpers/shared-026';

type Assignment = { assignmentId: string; token: string; processInstanceId: string };

describe.each(['memory', 'sqlite'] as const)('%s lifecycle milestone producers', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  let sequence = 0;
  let directory: string;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'postbox-milestones-'));
    h = await pactHarness(kind === 'sqlite' ? new SqliteStore(join(directory, 'db')) : kind);
    sequence = 0;
  });
  afterEach(async () => {
    await h?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const restart = () => {
    if (kind === 'sqlite') {
      h.store.close();
      h.restart(new SqliteStore(join(directory, 'db')));
    } else h.restart();
  };

  const metadata = (runId: string) => h.store.getSharedRun(tenant, runId)!;
  const bulletins = (runId: string, milestone: 'peer_failed' | 'peer_shipped_task') =>
    metadata(runId).bulletins?.entries.filter((entry) => entry.kind === milestone) ?? [];
  const inbox = () =>
    h.service.execute('inbox', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: 'milestone-inbox',
      scopeId: 'scope',
      ...h.session,
      role: 'planner',
      waitMs: 0,
      limit: 100,
    });
  const activeCoordination = (runId: string) =>
    metadata(runId).coordination!.invitations.filter(
      (entry) => entry.kind === 'coordination' && entry.state !== 'retired',
    );
  async function claimWork(runId: string, key: string) {
    const taskId = h.taskId(runId, key);
    const invitation = metadata(runId).coordination!.invitations.find(
      (entry) => entry.kind === 'work' && entry.taskId === taskId && entry.state === 'active',
    )!;
    return (await h.service.execute('claim', tokens.contributor, {
      ...envelope(`work-claim-${++sequence}`),
      ...h.session,
      runId,
      taskId,
      kind: 'work',
      expectedAttempt: 0,
      invitationMessageId: invitation.messageId,
      processInstanceId: `work-${sequence}`,
    })) as Assignment;
  }
  function peers() {
    const older = metadata(h.older);
    older.taskLabels[h.taskId(h.older)]!.contracts = [];
    h.store.putSharedRun(older);
    for (const [runId, territory, contracts] of [
      ['contract-peer', [], ['API.v1']],
      ['pact-peer', ['src/pact'], []],
      ['dependency-peer', ['src/dependency'], []],
      ['unrelated', ['src/unrelated'], []],
    ] as const)
      seedRun(h.store, runId, {
        tenantId: tenant,
        territory: [...territory],
        contracts: [...contracts],
      });
    seedRun(h.store, 'foreign-scope', {
      tenantId: tenant,
      scopeId: 'other-scope',
      territory: ['src/common'],
      contracts: ['API.v1'],
    });
    seedRun(h.store, 'foreign-tenant', {
      tenantId: 'shared:foreign',
      territory: ['src/common'],
      contracts: ['API.v1'],
    });
    const now = h.clock.now().toISOString();
    h.store.putCrossCrewPact({
      pactId: 'milestone-pact',
      tenantId: tenant,
      scopeId: 'scope',
      proposerRunId: h.newer,
      targetRunId: 'pact-peer',
      kind: 'shared_contract',
      terms: { reason: 'Existing shared agreement', contracts: ['Separate.contract'] },
      state: 'accepted',
      arbiterMode: 'hybrid',
      round: 1,
      expiresAt: '2026-12-21T12:00:00.000Z',
      createdAt: now,
      updatedAt: now,
    } as CrossCrewPact);
    h.store.putCrossCrewDependency({
      depId: 'milestone-dependency',
      tenantId: tenant,
      scopeId: 'scope',
      upstreamRunId: h.newer,
      dependentRunId: 'dependency-peer',
      state: 'satisfied',
      gitMode: 'wait_only',
      createdAt: now,
      updatedAt: now,
    });
    return [h.older, 'contract-peer', 'pact-peer', 'dependency-peer'];
  }
  function expectIsolated() {
    expect(metadata('unrelated').bulletins).toBeUndefined();
    expect(metadata('foreign-scope').bulletins).toBeUndefined();
    expect(h.store.getSharedRun('shared:foreign', 'foreign-tenant')!.bulletins).toBeUndefined();
  }

  it('bounds large failure milestones without aborting other observations or replaying after restart', async () => {
    peers();
    await claimWork(h.older, 'independent');
    const leases = metadata(h.older).coordination!.assignments;
    const paths = Array.from(
      { length: 125 },
      (_, index) => `src/common/${String(index).padStart(3, '0')}/${'component'.repeat(10)}.ts`,
    );
    const source = metadata(h.newer);
    for (const label of Object.values(source.taskLabels)) label.territory = paths;
    h.store.putSharedRun(source);
    seedRun(h.store, 'last-path-peer', { tenantId: tenant, territory: [paths.at(-1)!] });
    seedRun(h.store, 'other-failure', { tenantId: tenant, territory: ['src/common'] });
    for (const runId of [h.newer, 'other-failure'])
      h.store.updateCrewRun({ ...h.store.getCrewRun(tenant, runId)!, state: 'failed' });

    await h.service.webhooks.runOnce();
    const events = metadata('last-path-peer').pendingBulletins!;
    expect(events).toHaveLength(2);
    expect(new Set(events.map((entry) => entry.sourceRunId))).toEqual(
      new Set([h.newer, 'other-failure']),
    );
    const large = events.find((entry) => entry.sourceRunId === h.newer)!;
    expect(large.paths.length).toBeGreaterThan(0);
    expect(large.paths.length).toBeLessThan(paths.length);
    expect(large.paths.every((path) => paths.includes(path))).toBe(true);
    expect(large.paths).not.toContain(paths.at(-1));
    expect(large.summary).toContain(`${paths.length - large.paths.length} paths omitted`);
    expect(
      Buffer.byteLength(JSON.stringify(metadata('last-path-peer').bulletins)),
    ).toBeLessThanOrEqual(BULLETIN_MAX_BYTES);
    expect(metadata(h.newer).taskLabels).toEqual(source.taskLabels);
    expect(metadata(h.newer).failureMilestone?.revision).toBe(1);
    await inbox();
    restart();
    await h.service.webhooks.runOnce();
    await h.service.webhooks.runOnce();
    expect(metadata('last-path-peer').pendingBulletins).toEqual(events);
    expect(metadata(h.newer).failureMilestone?.revision).toBe(1);
    expect(metadata(h.older).coordination!.assignments).toEqual(leases);
    expect(activeCoordination(h.older)).toHaveLength(1);
    expectIsolated();
  });

  it.each(['failed', 'stopped', 'quarantined'] as const)(
    'publishes %s to every relevance route without waiting dependencies, once across reconciliation',
    async (transition) => {
      const recipients = peers();
      await claimWork(h.older, 'independent');
      const leases = metadata(h.older).coordination!.assignments;
      const reservations = h.store.listHeldReservations(tenant);
      expect(h.store.listCrossCrewDependencies(tenant, 'scope', { state: 'waiting' })).toEqual([]);
      if (transition === 'quarantined') {
        const source = metadata(h.newer);
        source.reconciliation = { blocked: 'repository_revoked', decisions: {} };
        h.store.putSharedRun(source);
      } else {
        h.store.updateCrewRun({
          ...h.store.getCrewRun(tenant, h.newer)!,
          state: transition,
          updatedAt: h.clock.now().toISOString(),
        });
      }
      await h.service.webhooks.runOnce();
      for (const runId of recipients) {
        expect(bulletins(runId, 'peer_failed')).toHaveLength(1);
        expect(bulletins(runId, 'peer_failed')[0]).toMatchObject({ sourceRunId: h.newer });
      }
      const before = recipients.map((runId) => bulletins(runId, 'peer_failed'));
      await inbox();
      restart();
      h.clock.advanceMs(1000);
      await h.service.webhooks.runOnce();
      await h.service.webhooks.runOnce();
      await inbox();
      expect(recipients.map((runId) => bulletins(runId, 'peer_failed'))).toEqual(before);
      for (const runId of recipients) expect(activeCoordination(runId)).toHaveLength(1);
      expect(metadata(h.older).coordination!.assignments).toEqual(leases);
      expect(h.store.listHeldReservations(tenant)).toEqual(reservations);
      expectIsolated();
    },
  );

  it('distinguishes recovered failure transitions without replaying old events to newly relevant runs', async () => {
    peers();
    const source = h.store.getCrewRun(tenant, h.newer)!;
    h.store.updateCrewRun({ ...source, state: 'failed' });
    await h.service.webhooks.runOnce();
    expect(bulletins(h.older, 'peer_failed')).toHaveLength(1);
    seedRun(h.store, 'late-peer', { tenantId: tenant, territory: ['src/common'] });
    restart();
    await h.service.webhooks.runOnce();
    expect(bulletins('late-peer', 'peer_failed')).toEqual([]);
    // Recovery and recurrence happen at the same clock instant: timestamps alone
    // cannot identify the second transition.
    h.store.updateCrewRun({ ...source, state: 'executing' });
    await h.service.webhooks.runOnce();
    h.store.updateCrewRun({ ...source, state: 'failed' });
    await h.service.webhooks.runOnce();
    expect(bulletins(h.older, 'peer_failed')).toHaveLength(2);
    expect(bulletins('late-peer', 'peer_failed')).toHaveLength(1);
    expect(new Set(bulletins(h.older, 'peer_failed').map((entry) => entry.bulletinId)).size).toBe(
      2,
    );
  });

  it('observes quarantine transitions without changing active work, review, or QA leases in peers', async () => {
    peers();
    const worker = await claimWork(h.older, 'independent');
    const target = metadata(h.older);
    const activeWorker = target.coordination!.assignments.find(
      (entry) => entry.assignmentId === worker.assignmentId,
    )!;
    for (const kind of ['review', 'qa'] as const)
      target.coordination!.assignments.push({
        ...activeWorker,
        assignmentId: `held-${kind}`,
        kind,
        workspaceId: `held-${kind}`,
        invitationMessageId: `held-${kind}-invitation`,
      });
    h.store.putSharedRun(target);
    const leases = metadata(h.older).coordination!.assignments;
    const source = metadata(h.newer);
    source.coordination!.assignments[0]!.leaseExpiresAt = h.clock.now().toISOString();
    h.store.putSharedRun(source);
    await h.service.webhooks.runOnce();
    expect(metadata(h.newer).coordination!.quarantines).toHaveLength(1);
    expect(bulletins(h.older, 'peer_failed')).toHaveLength(1);
    await inbox();
    restart();
    await h.service.webhooks.runOnce();
    expect(bulletins(h.older, 'peer_failed')).toHaveLength(1);
    expect(metadata(h.older).coordination!.assignments).toEqual(leases);
    expect(activeCoordination(h.older)).toHaveLength(1);
    const recovered = metadata(h.newer);
    recovered.coordination!.quarantines = [];
    recovered.coordination!.assignments[0]!.state = 'active';
    recovered.coordination!.assignments[0]!.leaseExpiresAt = '2026-12-20T13:00:00.000Z';
    h.store.putSharedRun(recovered);
    await h.service.webhooks.runOnce();
    const expiredAgain = metadata(h.newer);
    expiredAgain.coordination!.assignments[0]!.leaseExpiresAt = h.clock.now().toISOString();
    h.store.putSharedRun(expiredAgain);
    await h.service.webhooks.runOnce();
    expect(bulletins(h.older, 'peer_failed')).toHaveLength(2);
    expect(metadata(h.older).coordination!.assignments).toEqual(leases);
    expect(activeCoordination(h.older)).toHaveLength(1);
  });

  it('records partial quarantine recovery without reporting another failure', async () => {
    peers();
    const source = metadata(h.newer);
    const assignment = source.coordination!.assignments[0]!;
    source.coordination!.quarantines = ['blocked-work', 'blocked-review'].map((assignmentId) => ({
      assignmentId,
      scopeId: assignment.scopeId,
      poolId: assignment.poolId,
      hostId: assignment.hostId,
      workspaceId: assignment.workspaceId,
      reason: 'Execution requires verified recovery',
    }));
    h.store.putSharedRun(source);
    await h.service.webhooks.runOnce();
    const first = bulletins(h.older, 'peer_failed');
    expect(first).toHaveLength(1);
    const partial = metadata(h.newer);
    partial.coordination!.quarantines = partial.coordination!.quarantines.slice(1);
    h.store.putSharedRun(partial);
    await h.service.webhooks.runOnce();
    restart();
    await h.service.webhooks.runOnce();
    expect(bulletins(h.older, 'peer_failed')).toEqual(first);
    const recurrence = metadata(h.newer);
    recurrence.coordination!.quarantines.push(source.coordination!.quarantines[0]!);
    h.store.putSharedRun(recurrence);
    await h.service.webhooks.runOnce();
    expect(bulletins(h.older, 'peer_failed')).toHaveLength(2);
    expect(new Set(bulletins(h.older, 'peer_failed').map((entry) => entry.bulletinId)).size).toBe(
      2,
    );
  });

  it('retains earlier publications when a later source changes leases in the same sweep', async () => {
    peers();
    seedRun(h.store, 'sweep-peer', { tenantId: tenant, territory: ['src/common'] });
    h.store.updateCrewRun({ ...h.store.getCrewRun(tenant, h.older)!, state: 'failed' });
    const later = metadata(h.newer);
    later.coordination!.assignments[0]!.leaseExpiresAt = h.clock.now().toISOString();
    h.store.putSharedRun(later);
    await h.service.webhooks.runOnce();
    expect(metadata(h.newer).coordination!.quarantines).toHaveLength(1);
    expect(bulletins(h.newer, 'peer_failed')).toEqual([
      expect.objectContaining({ sourceRunId: h.older }),
    ]);
    const events = bulletins('sweep-peer', 'peer_failed');
    expect(events).toHaveLength(2);
    expect(new Set(events.map((entry) => entry.sourceRunId))).toEqual(new Set([h.older, h.newer]));
    restart();
    await h.service.webhooks.runOnce();
    expect(bulletins('sweep-peer', 'peer_failed')).toEqual(events);
    expect(bulletins(h.newer, 'peer_failed')).toHaveLength(1);
  });

  async function reviewer() {
    h.config.artifactOrigins = ['https://artifacts.invalid'];
    const credential: SharedCredential = {
      ...h.config.credentials.find((entry) => entry.id === 'contributor')!,
      id: 'other',
      tokenHash: hash(tokens.other),
      userId: 'independent-reviewer',
      poolId: 'pool-b',
      roles: ['reviewer'],
      permissions: ['contribute'],
      workspaces: [{ id: 'reviewer', repositoryId: '20', isolation: 'isolated' }],
    };
    h.config.credentials.push(credential);
    await h.service.execute('grant_put', tokens.other, {
      ...grantInput('reviewer-grant'),
      poolId: 'pool-b',
      roles: credential.roles,
      workspaces: credential.workspaces,
    });
    const session = (await h.service.execute('host_register', tokens.other, {
      ...registerInput('reviewer-register'),
      hostId: 'reviewer-host',
      agentId: 'reviewer-agent',
      bootId: 'reviewer-boot',
      roles: credential.roles,
      workspaceIds: ['reviewer'],
    })) as { sessionId: string; generation: number };
    return { sessionId: session.sessionId, generation: session.generation };
  }

  it('emits SHIP only after authoritative acceptance and coalesces replay-safe task bursts', async () => {
    const recipients = peers();
    const reviewSession = await reviewer();
    const reviews: SharedReviewInput[] = [];
    for (const key of ['schema', 'independent']) {
      const worker = await claimWork(h.newer, key);
      const taskId = h.taskId(h.newer, key);
      const sourceDigest = hash(`source-${taskId}`);
      const evidenceDigest = hash(`evidence-${taskId}`);
      await h.service.execute('outcome', tokens.contributor, {
        ...envelope(`outcome-${++sequence}`),
        ...h.session,
        assignmentId: worker.assignmentId,
        token: worker.token,
        processInstanceId: worker.processInstanceId,
        runId: h.newer,
        taskId,
        attempt: 0,
        outcome: 'completed',
        sourceDigest,
        evidenceDigest,
        checks: [{ name: 'test', status: 'pass', evidenceDigest }],
        artifacts: [
          {
            uri: `https://artifacts.invalid/${taskId}/source`,
            digest: sourceDigest,
            kind: 'source',
            shareWithTaskIds: [taskId],
          },
          {
            uri: `https://artifacts.invalid/${taskId}/evidence`,
            digest: evidenceDigest,
            kind: 'evidence',
            shareWithTaskIds: [taskId],
          },
        ],
      });
      for (const runId of recipients)
        expect(bulletins(runId, 'peer_shipped_task')).toHaveLength(reviews.length);
      const invitation = metadata(h.newer).coordination!.invitations.find(
        (entry) => entry.kind === 'review' && entry.taskId === taskId && entry.state === 'active',
      )!;
      const assignment = (await h.service.execute('claim', tokens.other, {
        ...envelope(`review-claim-${++sequence}`),
        ...reviewSession,
        runId: h.newer,
        taskId,
        kind: 'review',
        expectedAttempt: 0,
        expectedSourceDigest: sourceDigest,
        invitationMessageId: invitation.messageId,
        processInstanceId: `review-${sequence}`,
      })) as Assignment;
      const input: SharedReviewInput = {
        ...envelope(`review-${++sequence}`),
        contractVersion: '1.0',
        ...reviewSession,
        assignmentId: assignment.assignmentId,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        runId: h.newer,
        taskId,
        attempt: 0,
        sourceDigest,
        evidenceDigest,
        decision: 'SHIP',
        feedback: 'Verified required checks against the submitted source.',
      };
      await expect(
        h.service.execute('review', tokens.other, {
          ...input,
          ...envelope(`invalid-review-${sequence}`),
          sourceDigest: hash('wrong-source'),
        }),
      ).rejects.toBeDefined();
      for (const runId of recipients)
        expect(bulletins(runId, 'peer_shipped_task')).toHaveLength(reviews.length);
      await h.service.execute('review', tokens.other, input);
      reviews.push(input);
      for (const runId of recipients)
        expect(bulletins(runId, 'peer_shipped_task')).toHaveLength(reviews.length);
      await h.service.execute('review', tokens.other, input);
    }
    await claimWork(h.older, 'independent');
    const leases = metadata(h.older).coordination!.assignments;
    const before = recipients.map((runId) => bulletins(runId, 'peer_shipped_task'));
    restart();
    await h.service.webhooks.runOnce();
    await inbox();
    for (const input of reviews) await h.service.execute('review', tokens.other, input);
    expect(recipients.map((runId) => bulletins(runId, 'peer_shipped_task'))).toEqual(before);
    for (const runId of recipients) expect(activeCoordination(runId)).toHaveLength(1);
    expect(metadata(h.older).coordination!.assignments).toEqual(leases);
    expectIsolated();
  });
});
