import { describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  classifyProviderQuota,
  parseProcMeminfo,
  parseVmStat,
  QuotaRamGuard,
  readAvailableMemoryMb,
} from '../src/adapters/quota-ram-guard';
import { FakeClock } from '../src/domain/clock';
import { createPoolBridge } from '../src/cli/pool-mcp';
import { poolInviteContract } from '../src/contracts/runner-pool';
import { buildApp } from '../src/http/app';
import { registerPoolJoinRoutes } from '../src/http/routes/pool-join';
import { buildServices } from '../src/services/container';
import { PoolInvitesService } from '../src/services/pool-invites';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import { coordinationHarness, renewal, type Assignment } from './helpers/shared-026.coordination';
import { tenant, tokens } from './helpers/shared-026';

const now = new Date('2026-11-27T00:00:00.000Z');
const halfHour = '2026-11-27T00:30:00.000Z';
const expiry = '2026-11-27T02:15:00.000Z';

describe.each(['memory', 'sqlite'] as const)('%s coordinator quota release', (kind) => {
  it('fences only the authenticated assignment and lets a healthy contributor reclaim its attempt', async () => {
    const h = await coordinationHarness(kind);
    const database = kind === 'sqlite' ? new Database(h.dbPath) : undefined;
    const store = database ? new SqliteStore(h.dbPath, () => database) : h.store;
    const services =
      store === h.store ? h.services : buildServices(h.services.config, store, h.clock);
    const service = new PoolInvitesService({
      coordinatorUrl: h.baseUrl,
      binaryBaseUrl: 'https://artifacts.example/postbox',
      clock: h.clock,
      shared: h.shared,
      bus: services.bus,
      wakeup: services.wakeup,
      store,
      database,
      verifyGitHubIdentity: async () => null,
    });
    const app = buildApp(services);
    registerPoolJoinRoutes(app, service);
    let mcp: { client: Client; server: ReturnType<typeof createPoolBridge> } | undefined;
    try {
      const session = h.store.getSharedSession(tenant, String(h.a.sessionId))!;
      h.store.putSharedSession({ ...session, provider: 'claude-code' });
      const [invitation] = await h.inbox('a', 'worker');
      const claim = await h.claim('a', invitation!);
      expect(claim.status).toBe(200);
      const assigned = claim.body as unknown as Assignment;
      const createdAt = h.clock.now().toISOString();
      h.store.insertReservation({
        id: 'quota-release-reservation',
        tenantId: tenant,
        path: 'src/change.ts',
        holderActorId: assigned.memberId,
        crewRunId: assigned.runId,
        state: 'held',
        createdAt,
        releasedAt: null,
      });
      const resetsAt = new Date(h.clock.now().getTime() + 30 * 60_000).toISOString();
      const input = {
        scopeId: 'scope',
        runId: h.runId,
        taskId: assigned.taskId,
        attempt: assigned.attempt,
        assignmentId: assigned.assignmentId,
        token: assigned.token,
        processInstanceId: assigned.processInstanceId,
        sessionId: assigned.sessionId,
        generation: assigned.generation,
        provider: 'claude-code',
        resetsAt,
      };
      const { path, tool } = poolInviteContract.quotaRelease;
      const post = (token: string, payload: object) =>
        app.inject({
          method: 'POST',
          url: path,
          headers: { authorization: `Bearer ${token}` },
          payload,
        });
      expect((await post('invalid', input)).statusCode).toBe(401);
      expect((await post(tokens.other, input)).json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
      expect(
        (await post(tokens.contributor, { ...input, processInstanceId: 'wrong' })).json(),
      ).toMatchObject({ code: 'STALE_ASSIGNMENT' });
      expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({ state: 'claimed', attempt: 0 });

      let result: unknown;
      if (kind === 'memory') {
        const response = await post(tokens.contributor, input);
        expect(response.statusCode, response.body).toBe(200);
        result = response.json();
      } else {
        const address = await app.listen({ host: '127.0.0.1', port: 0 });
        const credential = join(h.root, 'quota-release-credential');
        await writeFile(credential, tokens.contributor, { mode: 0o600 });
        const server = createPoolBridge(new URL(address), credential);
        const client = new Client({ name: 'quota-release-test', version: '1.0' });
        mcp = { client, server };
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const call = await client.callTool({ name: tool, arguments: input });
        expect(call.isError, JSON.stringify(call.content)).toBeFalsy();
        result = JSON.parse((call.content as Array<{ text: string }>)[0]!.text) as unknown;
      }
      expect(result).toMatchObject({
        assignmentId: assigned.assignmentId,
        taskId: h.ids.a,
        attempt: 0,
        retryCost: 0,
        taskState: 'ready',
        quota: { provider: 'claude-code', state: 'paused_limit', resetsAt },
      });
      expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({
        state: 'ready',
        attempt: 0,
        claimedBy: null,
      });
      const coordination = h.store.getSharedRun(tenant, h.runId)!.coordination!;
      expect(
        coordination.assignments.find(({ assignmentId }) => assignmentId === assigned.assignmentId)
          ?.state,
      ).toBe('fenced');
      expect(
        coordination.invitations.find(({ messageId }) => messageId === invitation!.messageId)
          ?.state,
      ).toBe('retired');
      expect(h.store.getReservation(tenant, 'quota-release-reservation')?.state).toBe('released');
      expect(
        (await h.request('lease_renew', renewal(assigned, 'fenced'), tokens.contributor)).body,
      ).toMatchObject({ code: 'STALE_ASSIGNMENT' });
      expect((await post(tokens.contributor, input)).statusCode).toBe(409);
      expect(service.quotaState(session.poolId, 'claude-code')).toMatchObject({
        state: 'paused_limit',
        resetsAt,
      });
      if (database) {
        expect(
          database
            .prepare(
              `SELECT state, resets_at FROM slot_quota_state WHERE tenant_id = ? AND node_id = ? AND provider = ?`,
            )
            .get(tenant, session.poolId, 'claude-code'),
        ).toMatchObject({ state: 'paused_limit', resets_at: resetsAt });
      }

      const [replacement] = await h.inbox('b', 'worker');
      expect(replacement).toMatchObject({ taskId: h.ids.a, attempt: 0 });
      expect(replacement?.messageId).not.toBe(invitation?.messageId);
      const next = await h.claim('b', replacement!, 'quota-reclaim');
      expect(next.status, JSON.stringify(next.body)).toBe(200);
      expect(next.body).toMatchObject({ taskId: h.ids.a, attempt: 0 });
    } finally {
      await mcp?.client.close();
      await mcp?.server.close();
      await app.close();
      if (store !== h.store) store.close();
      await h.close();
    }
  });
});

it('reopens an independent review at the same outcome and rejects the original producer as reviewer', async () => {
  const h = await coordinationHarness('memory');
  const app = buildApp(h.services);
  try {
    const service = new PoolInvitesService({
      coordinatorUrl: h.baseUrl,
      binaryBaseUrl: 'https://artifacts.example/postbox',
      clock: h.clock,
      shared: h.shared,
      bus: h.services.bus,
      wakeup: h.services.wakeup,
      store: h.store,
      verifyGitHubIdentity: async () => null,
    });
    registerPoolJoinRoutes(app, service);
    const session = h.store.getSharedSession(tenant, String(h.a.sessionId))!;
    h.store.putSharedSession({ ...session, provider: 'claude-code' });
    const [workInvite] = await h.inbox('b', 'worker');
    const work = await h.claim('b', workInvite!);
    expect(work.status).toBe(200);
    const submitted = await h.request(
      'outcome',
      await h.outcomeInput(work.body as unknown as Assignment),
      tokens.other,
    );
    expect(submitted.status).toBe(200);
    const [reviewInvite] = await h.inbox('a', 'reviewer');
    const review = await h.claim('a', reviewInvite!, 'review-before-quota');
    expect(review.status).toBe(200);
    const assigned = review.body as unknown as Assignment;
    const response = await app.inject({
      method: 'POST',
      url: poolInviteContract.quotaRelease.path,
      headers: { authorization: `Bearer ${tokens.contributor}` },
      payload: {
        scopeId: 'scope',
        runId: h.runId,
        taskId: assigned.taskId,
        attempt: assigned.attempt,
        assignmentId: assigned.assignmentId,
        token: assigned.token,
        processInstanceId: assigned.processInstanceId,
        sessionId: assigned.sessionId,
        generation: assigned.generation,
        provider: 'claude-code',
        resetsAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ attempt: 0, retryCost: 0, taskState: 'completed' });
    const { invitations, assignments } = h.store.getSharedRun(tenant, h.runId)!.coordination!;
    expect(assignments.find((entry) => entry.assignmentId === assigned.assignmentId)?.state).toBe(
      'fenced',
    );
    const reopened = invitations.find(
      (entry) => entry.kind === 'review' && entry.state === 'active',
    );
    expect(reopened).toMatchObject({
      taskId: h.ids.a,
      attempt: 0,
      sourceDigest: reviewInvite!.sourceDigest,
      checksDigest: reviewInvite!.checksDigest,
    });
    expect(reopened?.messageId).not.toBe(reviewInvite?.messageId);
    expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({ state: 'completed', attempt: 0 });
    expect(await h.inbox('b', 'reviewer')).toEqual([]);
  } finally {
    await app.close();
    await h.close();
  }
});

describe('provider quota and RAM limits', () => {
  it('classifies hard window diagnostics, multiple reset formats and missing reset times', () => {
    for (const signal of [
      { error: { code: 'usage_limit_reached', resetsAt: expiry } },
      { status: 429, resets_at: Date.parse(expiry) / 1000 },
      { type: 'rate_limits', resetsAt: Date.parse(expiry) },
      "You've hit your limit. Resets in 135 minutes",
    ]) {
      expect(classifyProviderQuota('claude-code', signal, now)).toMatchObject({
        provider: 'claude-code',
        state: 'paused_limit',
        resetsAt: expiry,
      });
    }
    expect(classifyProviderQuota('codex', 'HTTP 429', now)).toMatchObject({
      provider: 'codex',
      state: 'paused_limit',
      resetsAt: halfHour,
    });
    expect(classifyProviderQuota('codex', 'connection refused', now)).toBeNull();
  });

  it('releases a hard-limited assignment with its original attempt and leaves other providers available', async () => {
    const clock = new FakeClock(now);
    const guard = new QuotaRamGuard({ clock });
    const release = vi.fn();
    const limit = classifyProviderQuota('claude-code', 'HTTP 429', now)!;
    await guard.hibernateAssignment(limit, 2, release);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith({
      provider: 'claude-code',
      attempt: 2,
      retryCost: 0,
      resetsAt: halfHour,
      waitReason: 'quota_hibernating',
    });
    expect(await guard.admit('claude-code', 0)).toMatchObject({
      allowed: false,
      waitReason: 'quota_hibernating',
    });
    expect(await guard.admit('codex', 0)).toEqual({ allowed: true });
    clock.advanceMs(30 * 60_000);
    expect(guard.reconcileQuotaResumes()).toEqual(['claude-code']);
    expect(guard.reconcileQuotaResumes()).toEqual([]);
    expect(await guard.admit('claude-code', 0)).toEqual({ allowed: true });
  });

  it('still releases interrupted work when the reset arrives before the quota report', async () => {
    const clock = new FakeClock(now);
    const guard = new QuotaRamGuard({ clock });
    const limit = classifyProviderQuota('claude-code', 'HTTP 429', now)!;
    clock.advanceMs(31 * 60_000);
    const release = vi.fn();
    await guard.hibernateAssignment(limit, 0, release);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ attempt: 0, retryCost: 0 }));
    expect(await guard.admit('claude-code', 0)).toEqual({ allowed: true });
  });

  it('soft-throttles new turns at 95% and keeps the longer soft window when a hard limit expires', async () => {
    const clock = new FakeClock(now);
    const guard = new QuotaRamGuard({ clock });
    expect(guard.observe('codex', { used_percent: 94, resetsAt: expiry })).toBeNull();
    const soft = guard.observe('codex', { used_percent: 95, resetsAt: expiry });
    expect(soft).toMatchObject({ state: 'soft_throttle', utilizationPct: 95 });
    expect(await guard.admit('codex', 1)).toMatchObject({ allowed: false, quota: soft });
    guard.observe('codex', 'HTTP 429');
    expect(guard.quota('codex')).toMatchObject({ state: 'paused_limit' });
    clock.advanceMs(30 * 60_000);
    expect(guard.reconcileQuotaResumes()).toEqual([]);
    expect(await guard.admit('codex', 0)).toMatchObject({ allowed: false, quota: soft });
    guard.setManuallyPaused(true);
    clock.advanceMs(2 * 60 * 60_000);
    expect(guard.reconcileQuotaResumes()).toEqual([]);
    expect(await guard.admit('codex', 0)).toMatchObject({ allowed: false });
    guard.setManuallyPaused(false);
    expect(await guard.admit('codex', 0)).toEqual({ allowed: true });
  });

  it('reads MemAvailable on Linux and available pages on macOS at the reported page size', async () => {
    const meminfo = 'MemTotal: 8192000 kB\nMemFree: 256000 kB\nMemAvailable: 2097152 kB\n';
    const vmstat =
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 32768.\nPages inactive: 32768.\nPages speculative: 16384.\nPages wired down: 60000.\n';
    expect(parseProcMeminfo(meminfo)).toBe(2048);
    expect(parseProcMeminfo('MemFree: 256000 kB')).toBeNull();
    expect(parseVmStat(vmstat)).toBe(1280);
    expect(parseVmStat('Pages free: 0.')).toBeNull();
    expect(await readAvailableMemoryMb({ platform: 'linux', readMeminfo: () => meminfo })).toBe(
      2048,
    );
    expect(await readAvailableMemoryMb({ platform: 'darwin', readVmStat: () => vmstat })).toBe(
      1280,
    );
    expect(
      await readAvailableMemoryMb({
        platform: 'linux',
        readMeminfo: () => {
          throw new Error('no procfs');
        },
        freeMemoryBytes: () => 754 * 1024 ** 2,
      }),
    ).toBe(754);
  });

  it('exempts slot one, waits at low RAM, and attempts parallel claims when RAM recovers', async () => {
    const memoryProbe = vi.fn().mockResolvedValue(1024);
    const guard = new QuotaRamGuard({ memoryProbe, minFreeMemoryMb: 2048 });
    expect(await guard.admit('bb', 0)).toEqual({ allowed: true });
    expect(memoryProbe).not.toHaveBeenCalled();
    expect(await guard.admit('bb', 1)).toEqual({
      allowed: false,
      waitReason: 'memory_pressure',
      availableMemoryMb: 1024,
      minFreeMemoryMb: 2048,
    });
    memoryProbe.mockResolvedValue(2048);
    expect(await guard.admit('bb', 2)).toEqual({ allowed: true });
  });
});
