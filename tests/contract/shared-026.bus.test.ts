import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharedHarness, type SharedHarness } from '../helpers/shared-026';
let h: SharedHarness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});
describe.each(['memory', 'sqlite'] as const)('%s bus transaction effects', (kind) => {
  it('does not wake a receiver when message/delivery transaction rolls back', async () => {
    h = await sharedHarness(kind);
    const actor = h.services.actors.register('default', { displayName: 'receiver', kind: 'agent' });
    const signal = vi.spyOn(h.services.wakeup, 'signal');
    expect(() =>
      h!.store.transaction(() => {
        h!.services.bus.send(
          { tenantId: 'default', actorId: actor.id },
          { destKind: 'actor', dest: actor.id, body: 'transactional' },
        );
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(h.store.listPendingInbox('default', actor.id, 100)).toEqual([]);
    expect(signal).not.toHaveBeenCalled();
  });
});

import {
  renewal,
  coordinationHarness,
  type CoordinationHarness,
  type Assignment,
} from '../helpers/shared-026.coordination';
import { tokens, envelope, mcpResult, tenant } from '../helpers/shared-026';
let c: CoordinationHarness | undefined;
afterEach(async () => {
  await c?.close();
  c = undefined;
});
describe.each(['memory', 'sqlite'] as const)('%s real HTTP/MCP coordination bus', (kind) => {
  it('retains invitations and assignment delivery until durable outcome, then acknowledges through actual loopback MCP', async () => {
    c = await coordinationHarness(kind);
    const client = await c.loopbackMcp(tokens.contributor);
    const inbox = {
      contractVersion: '1.0',
      correlationId: 'inbox',
      scopeId: 'scope',
      sessionId: c.a.sessionId,
      generation: 0,
      role: 'worker',
      waitMs: 0,
      limit: 100,
    };
    const http = await c.request('inbox', inbox, tokens.contributor);
    expect((await mcpResult(client, 'inbox', inbox)).body).toEqual(http.body);
    const invitation = (await c.inbox('a', 'worker'))[0]!;
    const input = c.claimInput('a', invitation);
    const assigned = await mcpResult(client, 'claim', input);
    expect(assigned.isError).toBe(false);
    expect((await c.request('claim', input, tokens.contributor)).body).toEqual(assigned.body);
    const assignment = assigned.body as unknown as Assignment;
    const messages = (await c.inbox('a', 'worker')).map((i) => i.messageId);
    expect(messages).toHaveLength(2);
    const ack = {
      ...envelope('ack'),
      scopeId: 'scope',
      sessionId: c.a.sessionId,
      generation: 0,
      role: 'worker',
      messageIds: messages,
    };
    expect((await mcpResult(client, 'inbox_ack', ack)).body.code).toBe('CONFLICT');
    expect(
      (await c.request('inbox_ack', { ...ack, sessionId: c.b.sessionId }, tokens.other)).status,
    ).toBeGreaterThanOrEqual(400);
    const outcome = await c.outcomeInput(assignment);
    const result = await mcpResult(client, 'outcome', outcome);
    expect(result.body.state).toBe('awaiting_review');
    expect((await c.request('outcome', outcome, tokens.contributor)).body).toEqual(result.body);
    expect((await mcpResult(client, 'inbox_ack', ack)).body.acknowledged).toEqual(messages);
    expect((await c.request('inbox_ack', ack, tokens.contributor)).body.acknowledged).toEqual(
      messages,
    );
    expect(await c.inbox('a', 'worker')).toEqual([]);
    expect(c.store.getTask(tenant, c.ids.b)?.state).toBe('blocked');
    expect(
      (
        await mcpResult(client, 'inbox_ack', {
          ...ack,
          requestId: 'forged',
          messageIds: ['unknown'],
        })
      ).body.code,
    ).toBe('FORBIDDEN');
  });
  it('keeps task-free planning requests pending until an authoritative plan is durable', async () => {
    c = await coordinationHarness(kind, true);
    const client = await c.loopbackMcp(tokens.contributor);
    const invite = (await c.inbox('a', 'planner'))[0]!;
    expect(invite).not.toHaveProperty('taskId');
    const assignment = (await mcpResult(client, 'claim', c.claimInput('a', invite))).body;
    expect(assignment).not.toHaveProperty('taskId');
    const ack = {
      ...envelope('plan-ack'),
      scopeId: 'scope',
      sessionId: c.a.sessionId,
      generation: 0,
      role: 'planner',
      messageIds: [invite.messageId],
    };
    expect((await mcpResult(client, 'inbox_ack', ack)).body.code).toBe('STALE_ASSIGNMENT');
    // S3 owns plan ingress. This component fixture represents its already durable plan only.
    const run = c.store.getSharedRun(tenant, c.runId)!;
    c.store.putSharedRun({ ...run, planningState: 'planned' });
    expect((await mcpResult(client, 'inbox_ack', ack)).body.acknowledged).toEqual([
      invite.messageId,
    ]);
    expect(await c.inbox('a', 'planner')).toEqual([]);
  });
});

describe.each(['memory', 'sqlite'] as const)('%s long-poll and operation parity', (kind) => {
  it('wakes an actual waiting reviewer after committed outcome and executes renewal/review/recovery through loopback MCP', async () => {
    c = await coordinationHarness(kind);
    const client = await c.loopbackMcp(tokens.other);
    const work = (await c.claim('a', (await c.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const original = c.services.wakeup.wait.bind(c.services.wakeup);
    vi.spyOn(c.services.wakeup, 'wait').mockImplementation((...args) => {
      const result = original(...args);
      started();
      return result;
    });
    const pending = mcpResult(client, 'inbox', {
      contractVersion: '1.0',
      correlationId: 'waiting',
      scopeId: 'scope',
      sessionId: c.b.sessionId,
      generation: 0,
      role: 'reviewer',
      limit: 100,
      waitMs: 25000,
    });
    await waiting;
    expect(
      (await c.request('outcome', await c.outcomeInput(work), tokens.contributor)).status,
    ).toBe(200);
    const delivered = await pending;
    expect(delivered.isError).toBe(false);
    expect(delivered.body.deliveries).toMatchObject([
      { kind: 'review_available', taskId: work.taskId },
    ]);
    const review = (
      await mcpResult(
        client,
        'claim',
        c.claimInput('b', (await c.inbox('b', 'reviewer'))[0]!, 'review'),
      )
    ).body as unknown as Assignment;
    const renewInput = renewal(review, 'renew-review');
    const renewed = await mcpResult(client, 'lease_renew', renewInput);
    expect(renewed.isError).toBe(false);
    expect((await c.request('lease_renew', renewInput, tokens.other)).body).toEqual(renewed.body);
    const input = await c.reviewInput(review);
    const accepted = await mcpResult(client, 'review', input);
    expect(accepted.body.state).toBe('accepted');
    expect((await c.request('review', input, tokens.other)).body).toEqual(accepted.body);
    const messages = (await c.inbox('b', 'reviewer')).map((i) => i.messageId);
    expect(
      (
        await mcpResult(client, 'inbox_ack', {
          ...envelope('review-ack'),
          scopeId: 'scope',
          sessionId: c.b.sessionId,
          generation: 0,
          role: 'reviewer',
          messageIds: messages,
        })
      ).body.acknowledged,
    ).toEqual(messages);
    const next = (
      await c.claim(
        'a',
        (await c.inbox('a', 'worker')).find((i) => i.taskId === c!.ids.b)!,
        'next',
      )
    ).body as unknown as Assignment;
    const status = (
      await c.request('status', { contractVersion: '1.0', correlationId: 'status', runId: c.runId })
    ).body;
    const recovery = {
      ...envelope('mcp-recovery'),
      runId: c.runId,
      expectedRevision: status.revision,
      assignmentId: next.assignmentId,
      expectedLeaseRevision: 0,
      proofKind: 'isolated_workspace',
      replacementWorkspaceId: 'workspace-b',
      proofEvidenceDigest: '1'.repeat(64),
      note: 'Authenticated operator verifies isolation; synthetic component',
    };
    const operator = await c.loopbackMcp(tokens.operator);
    const recovered = await mcpResult(operator, 'recover', recovery);
    expect(recovered.isError).toBe(false);
    expect((await c.request('recover', recovery)).body).toEqual(recovered.body);
  });
});

describe.each(['memory', 'sqlite'] as const)(
  '%s conditional renewal transport contract',
  (kind) => {
    it('rejects cross-kind fields, unknown fields and waiting execution before effects through HTTP and MCP', async () => {
      c = await coordinationHarness(kind);
      const assignment = (await c.claim('a', (await c.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      const client = await c.loopbackMcp(tokens.contributor);
      for (const patch of [
        { planningAttempt: 0 },
        { processState: 'waiting' },
        { processState: 'exited' },
        { unknown: true },
        { progressSequence: 1 },
        { progressSequence: -1 },
        { token: 'short' },
      ]) {
        const input = { ...renewal(assignment, 'bad-' + JSON.stringify(patch)), ...patch };
        expect((await c.request('lease_renew', input, tokens.contributor)).body.code).toBe(
          'BAD_REQUEST',
        );
        expect((await mcpResult(client, 'lease_renew', input)).body.code).toBe('BAD_REQUEST');
      }
      expect(
        c.store.getSharedRun(tenant, c.runId)!.coordination!.assignments[0]!.leaseRevision,
      ).toBe(0);
    });
  },
);
