import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  coordinationHarness,
  type CoordinationHarness,
  type Assignment,
} from '../helpers/shared-026.coordination';
import { tokens, tenant, envelope, hash, registerInput } from '../helpers/shared-026';
let h: CoordinationHarness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});
describe.each(['memory', 'sqlite'] as const)('%s shared atomic claims and reviews', (kind) => {
  it('discovers through the bus, serializes claims and encrypts exact token replay', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const invitation = (await h.inbox('a', 'worker'))[0]!;
    const input = h.claimInput('a', invitation, 'one');
    const [first, second] = await Promise.all([
      h.request('claim', input, tokens.contributor),
      h.claim('b', invitation, 'competitor'),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const winner = first.status === 200 ? first : second;
    const assigned = winner.body as unknown as Assignment;
    expect(assigned.token).toHaveLength(43);
    const replay =
      first.status === 200
        ? await h.request('claim', input, tokens.contributor)
        : await h.claim('b', invitation, 'competitor');
    expect(replay).toEqual(winner);
    expect(JSON.stringify(h.store.getSharedRun(tenant, h.runId))).not.toContain(assigned.token);
    expect(h.store.getTask(tenant, h.ids.a)?.claimedBy).toBe(assigned.memberId);
    expect(h.spawner.requests).toHaveLength(0);
  });
  it('requires actual immutable outcome evidence and independent current-source review before dependencies become ready', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    expect(work.token).toHaveLength(43);
    const outcome = await h.outcomeInput(work);
    expect((await h.request('outcome', outcome, tokens.contributor)).body.state).toBe(
      'awaiting_review',
    );
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
    expect((await h.inbox('a', 'reviewer')).filter((i) => i.kind === 'review_available')).toEqual(
      [],
    );
    const invite = (await h.inbox('b', 'reviewer')).find((i) => i.kind === 'review_available')!;
    const review = (await h.claim('b', invite, 'review')).body as unknown as Assignment;
    const evidenceDigest = await h.verifyReviewSource(review);
    const input = {
      ...envelope('review-result'),
      runId: review.runId,
      sessionId: review.sessionId,
      generation: review.generation,
      taskId: review.taskId,
      assignmentId: review.assignmentId,
      attempt: review.attempt,
      token: review.token,
      processInstanceId: review.processInstanceId,
      sourceDigest: review.sourceDigest,
      evidenceDigest,
      decision: 'SHIP',
      feedback: 'Verified actual source/check bytes',
    };
    expect(
      (await h.request('review', { ...input, sourceDigest: '0'.repeat(64) }, tokens.other)).status,
    ).toBe(409);
    expect((await h.request('review', input, tokens.other)).body.state).toBe('accepted');
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('ready');
    expect(h.store.listReviewsForTask(h.ids.a)).toMatchObject([{ attempt: 0, decision: 'SHIP' }]);
  });
  it('returns trusted planning design authorization and refuses revocation before cached replay', async () => {
    h = await coordinationHarness(kind, true, { inProcess: true });
    const invitation = (await h.inbox('a', 'planner'))[0]!;
    const input = h.claimInput('a', invitation, 'planning');
    const response = await h.request('claim', input, tokens.contributor);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      kind: 'planning',
      planningAttempt: 0,
      designAuthorization: {
        receiptId: 'design',
        manifestDigest: h.acceptedDesigns[0]!.receipt.manifestDigest,
        registryRevision: 1,
      },
    });
    expect(response.body).not.toHaveProperty('taskId');
    h.acceptedDesigns[0]!.enabled = false;
    expect((await h.request('claim', input, tokens.contributor)).body.code).toBe(
      'DESIGN_NOT_ACCEPTED',
    );
  });
  it('rolls back assignment/member/bus state and capacity together after persistence failure', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const invite = (await h.inbox('a', 'worker'))[0]!;
    const before = JSON.stringify(h.store.getSharedRun(tenant, h.runId));
    const write = vi.spyOn(h.store, 'putSharedRun').mockImplementationOnce(() => {
      throw new Error('claim write failure');
    });
    expect((await h.claim('a', invite)).status).toBe(500);
    write.mockRestore();
    expect(JSON.stringify(h.store.getSharedRun(tenant, h.runId))).toBe(before);
    expect(h.store.listCrewMembers(h.runId)).toEqual([]);
    expect(h.store.getTask(tenant, h.ids.a)?.state).toBe('ready');
    expect((await h.claim('a', invite)).status).toBe(200);
  });
});

describe.each(['memory', 'sqlite'] as const)('%s claim/status authority boundaries', (kind) => {
  it('does not return a cached actionable token after a run is stopped', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const invite = (await h.inbox('a', 'worker'))[0]!;
    const input = h.claimInput('a', invite);
    expect((await h.request('claim', input, tokens.contributor)).status).toBe(200);
    const run = h.store.getCrewRun(tenant, h.runId)!;
    h.store.updateCrewRun({ ...run, state: 'stopped' });
    expect((await h.request('claim', input, tokens.contributor)).body.code).toBe(
      'STALE_ASSIGNMENT',
    );
  });
  it('publishes sanitized lease summaries and marks expiry suspect without requeueing or releasing unsafe state', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const assignment = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    const get = () =>
      h!.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h!.runId });
    const status = (await get()).body;
    expect(status.leases).toMatchObject([
      {
        assignmentId: assignment.assignmentId,
        leaseRevision: 0,
        processInstanceId: assignment.processInstanceId,
        state: 'active',
      },
    ]);
    expect(JSON.stringify(status)).not.toContain(assignment.token);
    expect(JSON.stringify(status)).not.toContain(h.root);
    expect(JSON.stringify(status)).not.toContain('ciphertext');
    h.clock.advanceMs(30_000);
    await h.request(
      'heartbeat',
      {
        ...envelope('alive'),
        scopeId: 'scope',
        sessionId: h.a.sessionId,
        generation: 0,
        activity: 'host alive',
      },
      tokens.contributor,
    );
    h.clock.advanceMs(31_000);
    expect((await get()).body.leases).toMatchObject([
      { assignmentId: assignment.assignmentId, state: 'suspect' },
    ]);
    expect(h.store.getTask(tenant, h.ids.a)?.state).toBe('claimed');
  });
  it('does not accept malformed or changed private design proof on planning claim/replay', async () => {
    h = await coordinationHarness(kind, true, { inProcess: true });
    h.acceptedDesigns[0]!.receipt.manifestDigest = 'not-a-sha256';
    expect((await h.claim('a', (await h.inbox('a', 'planner'))[0]!)).body.code).toBe(
      'DESIGN_NOT_ACCEPTED',
    );
  });
  it('filters matching invitations before applying the page bound, across multiple native runs', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    for (let i = 0; i < 97; i++) h.publishFixtureWork('rust-' + i, ['rust']);
    const second = 'second-' + h.runId;
    for (let i = 0; i < 4; i++) h.publishFixtureWork('extra-rust-' + i, ['rust'], second);
    const desired = h.publishFixtureWork('typescript', ['typescript'], second);
    const deliveries = await h.inbox('b', 'worker');
    expect(deliveries.map((i) => i.taskId)).toContain(desired);
  });
});

describe.each(['memory', 'sqlite'] as const)('%s evidence and capacity boundaries', (kind) => {
  it('denies bad evidence before completion and failed-check SHIP before release; preserves NEEDS_WORK history', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    const input = await h.outcomeInput(work);
    for (const patch of [
      { checks: [] },
      { checks: [...input.checks, ...input.checks] },
      { artifacts: input.artifacts.filter((a) => a.kind !== 'source') },
      { sourceDigest: hash('different source') },
      {
        artifacts: input.artifacts.map((a) => ({
          ...a,
          uri: 'https://unapproved.invalid/artifact',
        })),
      },
    ])
      expect(
        (await h.request('outcome', { ...input, ...patch }, tokens.contributor)).status,
      ).toBeGreaterThanOrEqual(400);
    expect(h.store.getTask(tenant, h.ids.a)?.state).toBe('claimed');
    const failed = { ...input, checks: input.checks.map((c) => ({ ...c, status: 'fail' })) };
    expect((await h.request('outcome', failed, tokens.contributor)).status).toBe(200);
    const review = (await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'review'))
      .body as unknown as Assignment;
    const ship = await h.reviewInput(review);
    expect((await h.request('review', ship, tokens.other)).body.code).toBe('DEPENDENCY_BLOCKED');
    const changes = await h.reviewInput(review, 'NEEDS_WORK', 'changes');
    expect(await h.request('review', changes, tokens.other)).toMatchObject({
      status: 200,
      body: { attempt: 1 },
    });
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
    expect(h.store.listReviewsForTask(h.ids.a).map((r) => r.decision)).toEqual(['NEEDS_WORK']);
    expect(
      h.store
        .getSharedRun(tenant, h.runId)!
        .coordination!.assignments.find((a) => a.assignmentId === work.assignmentId)?.state,
    ).toBe('fenced');
    expect((await h.request('review', ship, tokens.other)).body.code).toBe('STALE_ASSIGNMENT');
    expect((await h.request('outcome', failed, tokens.contributor)).body.code).toBe(
      'STALE_ASSIGNMENT',
    );
    const metadata = h.store.getSharedRun(tenant, h.runId)!;
    metadata.taskLabels[h.ids.a]!.retryGuidance = { attempt: 1, text: 'Cover the regression' };
    h.store.putSharedRun(metadata);
    const next = (
      await h.claim(
        'a',
        (await h.inbox('a', 'worker')).find((i) => i.taskId === h!.ids.a)!,
        'next',
      )
    ).body as unknown as Assignment;
    expect(next.attempt).toBe(1);
    expect(next).toMatchObject({
      context: expect.stringContaining('Operator guidance: Cover the regression'),
    });
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(1);
  });
  it('enforces pool, host and run capacity while unrelated safe work remains claimable', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const second = h.publishFixtureWork('second');
    const third = h.publishFixtureWork('third');
    const first = (
      await h.claim(
        'a',
        (await h.inbox('a', 'worker')).find((i) => i.taskId === h!.ids.a)!,
      )
    ).body as unknown as Assignment;
    expect(first.token).toHaveLength(43);
    expect(
      (
        await h.claim(
          'a',
          (await h.inbox('a', 'worker')).find((i) => i.taskId === second)!,
          'second',
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.claim(
          'a',
          (await h.inbox('a', 'worker')).find((i) => i.taskId === third)!,
          'full-pool',
        )
      ).body.code,
    ).toBe('CAPACITY_EXCEEDED');
    expect(
      (
        await h.claim(
          'b',
          (await h.inbox('b', 'worker')).find((i) => i.taskId === third)!,
          'other-pool',
        )
      ).status,
    ).toBe(200);
    const extra = h.publishFixtureWork('extra');
    expect(
      (
        await h.claim(
          'a',
          (await h.inbox('a', 'worker')).find((i) => i.taskId === extra)!,
          'full-run',
        )
      ).body.code,
    ).toBe('CAPACITY_EXCEEDED');
    expect(h.store.getTask(tenant, extra)?.state).toBe('ready');
    // New process on the same host cannot acquire another root while existing jobs hold its ceiling.
    const host = (
      await h.request(
        'host_register',
        {
          ...registerInput('other-agent'),
          agentId: 'another-agent',
          workspaceIds: ['workspace-a', 'workspace-control'],
          maxConcurrent: 1,
        },
        tokens.contributor,
      )
    ).body;
    expect(
      (
        await h.request(
          'claim',
          {
            ...h.claimInput(
              'a',
              (await h.inbox('a', 'worker')).find((i) => i.taskId === extra)!,
              'host-ceiling',
            ),
            sessionId: host.sessionId,
            generation: host.generation,
          },
          tokens.contributor,
        )
      ).body.code,
    ).toBe('CAPACITY_EXCEEDED');
  });
  it('rechecks grant/credential authority before cached tokens and fails uncertain when its encryption key is lost', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const input = h.claimInput('a', (await h.inbox('a', 'worker'))[0]!);
    const result = await h.request('claim', input, tokens.contributor);
    expect(result.status).toBe(200);
    expect(
      (await h.request('claim', { ...input, processInstanceId: 'conflicting' }, tokens.contributor))
        .body.code,
    ).toBe('CONFLICT');
    const grant = h.store.getSharedGrant(tenant, 'scope', 'pool-a')!;
    h.store.putSharedGrant({ ...grant, enabled: false });
    expect((await h.request('claim', input, tokens.contributor)).status).toBe(403);
    h.store.putSharedGrant(grant);
    h.shared.credentials[1]!.revokedAt = h.clock.now().toISOString();
    expect((await h.request('claim', input, tokens.contributor)).status).toBe(401);
    h.shared.credentials[1]!.revokedAt = null;
    const key = Buffer.from(h.shared.replayKey);
    h.shared.replayKey.fill(0);
    expect((await h.request('claim', input, tokens.contributor)).body.code).toBe('UNCERTAIN');
    key.copy(h.shared.replayKey);
    expect(await h.request('claim', input, tokens.contributor)).toEqual(result);
  });
});

import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
describe.each(['memory', 'sqlite'] as const)('%s source-bound native acceptance', (kind) => {
  it('does not interpret an unbound native SHIP as acceptance', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    await h.request('outcome', await h.outcomeInput(work), tokens.contributor);
    h.store.insertReview({
      id: 'unbound-review',
      tenantId: tenant,
      crewRunId: h.runId,
      taskId: h.ids.a,
      attempt: 0,
      decision: 'SHIP',
      feedback: 'not source-bound',
      createdAt: h.clock.now().toISOString(),
    });
    const status = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    expect(status.tasks).toContainEqual(
      expect.objectContaining({ taskId: h.ids.a, state: 'awaiting_review' }),
    );
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
  });
});
it('races HTTP route claims over separate SQLite connections and reopens exact encrypted replay', async () => {
  h = await coordinationHarness('sqlite', false, { inProcess: true });
  const input = h.claimInput('a', (await h.inbox('a', 'worker'))[0]!);
  const other = h.claimInput('b', (await h.inbox('b', 'worker'))[0]!, 'competitor');
  const connection = new SqliteStore(h.dbPath);
  const services = buildServices(h.services.config, connection, h.clock, h.spawner);
  const app = buildApp(services);
  await app.ready();
  let winner!: { status: number; body: Record<string, unknown> };
  let winnerInput!: typeof input;
  let bearer!: string;
  try {
    const [first, secondResponse] = await Promise.all([
      h.request('claim', input, tokens.contributor),
      app.inject({
        method: 'POST',
        url: '/v1/shared/claims',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens.other },
        payload: other,
      }),
    ]);
    const second = {
      status: secondResponse.statusCode,
      body: secondResponse.json<Record<string, unknown>>(),
    };
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    winner = first.status === 200 ? first : second;
    winnerInput = first.status === 200 ? input : other;
    bearer = first.status === 200 ? tokens.contributor : tokens.other;
    expect(connection.getSharedRun(tenant, h.runId)!.coordination!.assignments).toHaveLength(1);
  } finally {
    await app.close();
    connection.close();
  }
  const reopened = new SqliteStore(h.dbPath);
  const resumed = buildApp(buildServices(h.services.config, reopened, h.clock, h.spawner));
  await resumed.ready();
  try {
    const response = await resumed.inject({
      method: 'POST',
      url: '/v1/shared/claims',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bearer },
      payload: winnerInput,
    });
    expect({ status: response.statusCode, body: response.json() }).toEqual(winner);
  } finally {
    await resumed.close();
    reopened.close();
  }
});

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
describe.each(['memory', 'sqlite'] as const)('%s integration and source handoff', (kind) => {
  it('completes the parent only after every task and the dependent integration receive independent current-source SHIP', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    for (const taskId of [h.ids.a, h.ids.b, h.ids.integration]) {
      const invite = (await h.inbox('a', 'worker')).find((i) => i.taskId === taskId)!;
      expect(invite).toBeDefined();
      const work = (await h.claim('a', invite, 'work-' + taskId)).body as unknown as Assignment;
      expect(
        (
          await h.request(
            'outcome',
            await h.outcomeInput(work, 'outcome-' + taskId),
            tokens.contributor,
          )
        ).status,
      ).toBe(200);
      expect(h.store.getCrewRun(tenant, h.runId)?.state).not.toBe('done');
      const review = (
        await h.claim(
          'b',
          (await h.inbox('b', 'reviewer')).find((i) => i.taskId === taskId)!,
          'review-' + taskId,
        )
      ).body as unknown as Assignment;
      expect(
        (
          await h.request(
            'review',
            await h.reviewInput(review, 'SHIP', 'result-' + taskId),
            tokens.other,
          )
        ).body.state,
      ).toBe('accepted');
    }
    const status = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    expect(status.state).toBe('done');
    expect(status.tasks).toHaveLength(3);
    expect((status.tasks as Array<{ state: string }>).every((t) => t.state === 'accepted')).toBe(
      true,
    );
  });
  it('detects changed source bytes through real artifact HTTP before an independent reviewer can attest', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    await h.request('outcome', await h.outcomeInput(work), tokens.contributor);
    const review = (await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'review'))
      .body as unknown as Assignment;
    const directory = (work.taskId! + '-attempt-' + work.attempt).replaceAll(':', '-');
    await writeFile(join(h.root, directory, 'src/change.ts'), 'tampered source');
    await expect(h.verifyReviewSource(review)).rejects.toThrow('source file digest mismatch');
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
    expect(h.store.listReviewsForTask(h.ids.a)).toEqual([]);
  });
  it.each(['host', 'run'] as const)(
    'enforces the %s limit while other ceilings remain available',
    async (ceiling) => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const nextId = h.publishFixtureWork('next');
      if (ceiling === 'run')
        h.store.putSharedScope({ ...h.store.getSharedScope(tenant, 'scope')!, maxConcurrent: 1 });
      const first = await h.claim(
        'a',
        (await h.inbox('a', 'worker')).find((i) => i.taskId === h!.ids.a)!,
      );
      expect(first.status).toBe(200);
      if (ceiling === 'run') {
        expect(
          (
            await h.claim(
              'b',
              (await h.inbox('b', 'worker')).find((i) => i.taskId === nextId)!,
              'run-limit',
            )
          ).body.code,
        ).toBe('CAPACITY_EXCEEDED');
      } else {
        const otherAgent = (
          await h.request(
            'host_register',
            {
              ...registerInput('host-limit'),
              agentId: 'second-agent',
              maxConcurrent: 1,
              workspaceIds: ['workspace-a', 'workspace-control'],
            },
            tokens.contributor,
          )
        ).body;
        const next = (await h.inbox('a', 'worker')).find((i) => i.taskId === nextId)!;
        expect(
          (
            await h.request(
              'claim',
              {
                ...h.claimInput('a', next, 'host-limit'),
                sessionId: otherAgent.sessionId,
                generation: otherAgent.generation,
              },
              tokens.contributor,
            )
          ).body.code,
        ).toBe('CAPACITY_EXCEEDED');
      }
      expect(h.store.getTask(tenant, nextId)?.state).toBe('ready');
    },
  );
});

import { mcpResult } from '../helpers/shared-026';
describe.each(['memory', 'sqlite'] as const)('%s reviewed artifact boundaries', (kind) => {
  it('returns only task-granted artifacts on HTTP/MCP review result and exact replay', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    const input = await h.outcomeInput(work);
    const restricted = {
      kind: 'evidence',
      uri: new URL('/dependent-only.json', input.artifacts[0]!.uri).href,
      digest: hash('dependent-only'),
      shareWithTaskIds: [h.ids.b],
    };
    expect(
      (
        await h.request(
          'outcome',
          { ...input, artifacts: [...input.artifacts, restricted] },
          tokens.contributor,
        )
      ).status,
    ).toBe(200);
    const review = (await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'review'))
      .body as unknown as Assignment;
    expect(review.artifacts).not.toContainEqual(restricted);
    const request = await h.reviewInput(review);
    const client = await h.loopbackMcp(tokens.other);
    const result = await mcpResult(client, 'review', request);
    expect(result.isError).toBe(false);
    expect(result.body.state).toBe('accepted');
    expect(result.body.artifacts).toEqual(review.artifacts);
    expect(JSON.stringify(result.body)).not.toContain(restricted.uri);
    expect((await h.request('review', request, tokens.other)).body).toEqual(result.body);
    expect((await mcpResult(client, 'review', request)).body).toEqual(result.body);
  });
  it('rejects completion whose required evidence is not shared with the reviewed task before state or invitation writes', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    const input = await h.outcomeInput(work);
    input.artifacts.find((a) => a.kind === 'evidence')!.shareWithTaskIds = [h.ids.b];
    const before = h.store.getSharedRun(tenant, h.runId);
    const http = await h.request('outcome', input, tokens.contributor);
    expect(http.status).toBe(403);
    const client = await h.loopbackMcp(tokens.contributor);
    expect((await mcpResult(client, 'outcome', input)).body.code).toBe(http.body.code);
    expect(h.store.getSharedRun(tenant, h.runId)).toEqual(before);
    expect(h.store.getTask(tenant, h.ids.a)?.state).toBe('claimed');
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
    expect(await h.inbox('b', 'reviewer')).toEqual([]);
    expect(h.store.listReviewsForTask(h.ids.a)).toEqual([]);
  });
});

describe.each(['memory', 'sqlite'] as const)(
  '%s mandatory independent evidence verification',
  (kind) => {
    it('refuses to attest when required evidence references or named check evidence are missing', async () => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      await h.request('outcome', await h.outcomeInput(work), tokens.contributor);
      const review = (await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'review'))
        .body as unknown as Assignment;
      await expect(
        h.verifyReviewSource({
          ...review,
          artifacts: review.artifacts.filter((a) => a.kind !== 'evidence'),
        }),
      ).rejects.toThrow('required check evidence');
      await expect(
        h.verifyReviewSource({ ...review, requiredChecks: ['test', 'lint'] }),
      ).rejects.toThrow('required check evidence');
      expect(h.store.listReviewsForTask(h.ids.a)).toEqual([]);
      expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
    });
  },
);

describe.each(['memory', 'sqlite'] as const)(
  '%s evidence availability through artifact HTTP',
  (kind) => {
    it('does not attest a matching digest from a missing evidence resource', async () => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      const input = await h.outcomeInput(work);
      const reference = input.artifacts.find((a) => a.kind === 'evidence')!;
      reference.uri = new URL('/missing-evidence.json', reference.uri).href;
      reference.digest = hash('');
      input.evidenceDigest = hash('');
      input.checks[0]!.evidenceDigest = hash('');
      // The coordinator validates grants/references without fetching contributor URLs.
      expect((await h.request('outcome', input, tokens.contributor)).status).toBe(200);
      const review = (await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'review'))
        .body as unknown as Assignment;
      await expect(h.reviewInput(review)).rejects.toThrow('check evidence mismatch');
      expect(h.store.listReviewsForTask(h.ids.a)).toEqual([]);
      expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
    });
  },
);

describe.each(['memory', 'sqlite'] as const)('%s outcome replay fencing', (kind) => {
  it('preserves valid lost-response replay on a current completed assignment while rejecting conflicts, revoked authority, stale identity, and fenced/superseded attempts', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    const input = await h.outcomeInput(work, 'replay-fence-outcome');
    const first = await h.request('outcome', input, tokens.contributor);
    expect(first.status).toBe(200);
    expect(first.body.state).toBe('awaiting_review');

    // Identical lost-response replay on still-current completed assignment succeeds with zero duplicates.
    const replay = await h.request('outcome', input, tokens.contributor);
    expect(replay).toEqual(first);
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(1);
    const reviewInvitesBefore = (await h.inbox('b', 'reviewer')).filter(
      (i) => i.kind === 'review_available' && i.taskId === h!.ids.a,
    );
    expect(reviewInvitesBefore).toHaveLength(1);

    // Reused requestId with changed payload on still-current completed assignment fails with CONFLICT.
    expect(
      (await h.request('outcome', { ...input, note: 'changed payload' }, tokens.contributor)).body
        .code,
    ).toBe('CONFLICT');

    // Wrong token / processInstanceId on still-current completed assignment fails with STALE_ASSIGNMENT before replay.
    expect(
      (await h.request('outcome', { ...input, token: 'x'.repeat(43) }, tokens.contributor)).body
        .code,
    ).toBe('STALE_ASSIGNMENT');
    expect(
      (
        await h.request(
          'outcome',
          { ...input, processInstanceId: 'other-process' },
          tokens.contributor,
        )
      ).body.code,
    ).toBe('STALE_ASSIGNMENT');

    // Revoked grant and credential fail before cached completed-outcome replay.
    const grant = h.store.getSharedGrant(tenant, 'scope', 'pool-a')!;
    h.store.putSharedGrant({ ...grant, enabled: false });
    expect((await h.request('outcome', input, tokens.contributor)).status).toBe(403);
    h.store.putSharedGrant(grant);
    h.shared.credentials[1]!.revokedAt = h.clock.now().toISOString();
    expect((await h.request('outcome', input, tokens.contributor)).status).toBe(401);
    h.shared.credentials[1]!.revokedAt = null;

    // NEEDS_WORK fences attempt 0: replaying the completed outcome (exact or changed payload) must return STALE_ASSIGNMENT.
    const review = (await h.claim('b', reviewInvitesBefore[0]!, 'replay-fence-review'))
      .body as unknown as Assignment;
    const needsWork = await h.reviewInput(review, 'NEEDS_WORK', 'replay-fence-nw');
    expect(await h.request('review', needsWork, tokens.other)).toMatchObject({
      status: 200,
      body: { attempt: 1 },
    });
    expect((await h.request('outcome', input, tokens.contributor)).body.code).toBe(
      'STALE_ASSIGNMENT',
    );
    expect(
      (await h.request('outcome', { ...input, note: 'changed payload' }, tokens.contributor)).body
        .code,
    ).toBe('STALE_ASSIGNMENT');

    // Superseded attempt after attempt 1 is claimed still rejects attempt 0 replay with STALE_ASSIGNMENT and zero duplicates.
    const nextInvite = (await h.inbox('a', 'worker')).find((i) => i.taskId === h!.ids.a)!;
    const nextWork = (await h.claim('a', nextInvite, 'replay-fence-next'))
      .body as unknown as Assignment;
    expect(nextWork.attempt).toBe(1);
    expect((await h.request('outcome', input, tokens.contributor)).body.code).toBe(
      'STALE_ASSIGNMENT',
    );
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(1);
  });
});
