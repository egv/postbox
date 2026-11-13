import { afterEach, describe, expect, it } from 'vitest';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';
import {
  scopeInput,
  envelope,
  tokens,
  tenant,
  mcpResult,
  grantInput,
  registerInput,
  hash,
} from '../helpers/shared-026';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
let h: GitHubHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});
describe.each(['memory', 'sqlite'] as const)(
  '%s actual GitHub admission/planning/projection',
  (kind) => {
    it('races authenticated watchers into one native run and retained task-free planner invitation', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      const results = await Promise.all([
        h.admit('watch-a', tokens.contributor),
        h.admit('watch-b', tokens.other),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(results[0]!.body.runId).toBe(results[1]!.body.runId);
      expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
      const operator = await h.loopbackMcp(tokens.operator);
      const throughMcp = await mcpResult(operator, 'admit', {
        ...envelope('mcp-admission'),
        scopeId: 'scope',
        parentIssueId: '30',
        parentIssueNumber: 1,
      });
      expect(throughMcp.isError).toBe(false);
      expect(throughMcp.body).toEqual(results[0]!.body);
      const planner = await h.planning();
      expect(planner.invitation.kind).toBe('planning_request');
      expect(planner.invitation).not.toHaveProperty('taskId');
      expect(planner.assignment).not.toHaveProperty('taskId');
      expect(h.spawner.requests).toEqual([]);
    });
    it('plans under current control/design and projects native numeric children/dependencies and one coalesced dashboard', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      const admitted = await h.admit();
      expect(admitted.status).toBe(200);
      const planner = await h.planning();
      const client = await h.loopbackMcp(tokens.contributor);
      const planned = await mcpResult(client, 'plan', planner.input);
      expect(planned.isError).toBe(false);
      expect((await h.request('plan', planner.input, tokens.contributor)).body).toEqual(
        planned.body,
      );
      expect(h.store.listTasks(String(admitted.body.runId))).toHaveLength(3);
      const reconcile = { ...envelope('project'), runId: admitted.body.runId };
      const projected = await h.request('reconcile', reconcile);
      expect(projected.body.uncertain).toBe(0);
      const operator = await h.loopbackMcp(tokens.operator);
      const throughMcp = await mcpResult(operator, 'reconcile', reconcile);
      expect(throughMcp.isError).toBe(false);
      expect(throughMcp.body).toEqual(projected.body);
      expect(h.issues).toHaveLength(4);
      expect(h.parents.size).toBe(3);
      expect(h.dependencies.size).toBe(2);
      const native = h.calls.filter((c) => c.path.endsWith('/sub_issues') && c.method === 'POST');
      expect(native).toHaveLength(3);
      expect(
        native.every((c) => typeof c.body.sub_issue_id === 'number' && c.body.sub_issue_id > 30),
      ).toBe(true);
      expect(h.comments).toHaveLength(1);
      expect(String(h.comments[0]!.body)).toContain('user-a');
      expect(String(h.comments[0]!.body)).not.toContain(String(planner.assignment.token));
      const writes = h.calls.filter(
        (c) => c.path.startsWith('/repos/') && (c.method === 'POST' || c.method === 'PATCH'),
      ).length;
      await h.request('reconcile', { ...reconcile, requestId: 'no-change' });
      expect(
        h.calls.filter(
          (c) => c.path.startsWith('/repos/') && (c.method === 'POST' || c.method === 'PATCH'),
        ).length,
      ).toBe(writes);
    });
    it('rejects PR/opt-out/wrong parent identity before local admission effects', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      h.parent.labels = [];
      expect((await h.admit()).status).toBe(403);
      expect(h.store.listSharedRuns(tenant)).toEqual([]);
      h.parent.labels = [{ name: 'crew' }];
      Object.assign(h.parent, { pull_request: { url: 'fake' } });
      expect((await h.admit('pr')).status).toBe(403);
      expect(h.store.listSharedRuns(tenant)).toEqual([]);
    });
    it('retains unknown create intent across retries and adopts only its uniquely verified App marker', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      const admitted = await h.admit();
      expect(admitted.status).toBe(200);
      const planner = await h.planning();
      expect((await h.request('plan', planner.input, tokens.contributor)).status).toBe(200);
      h.faults.loseIssue = true;
      h.faults.hideCreated = true;
      const first = await h.request('reconcile', {
        ...envelope('lost'),
        runId: admitted.body.runId,
      });
      expect(Number(first.body.uncertain)).toBeGreaterThan(0);
      const creates = () =>
        h!.calls.filter((c) => c.path === '/repos/owner/repo/issues' && c.method === 'POST').length;
      const count = creates();
      await h.request('reconcile', { ...envelope('still-unknown'), runId: admitted.body.runId });
      expect(creates()).toBe(count);
      h.faults.hideCreated = false;
      const adopted = await h.request('reconcile', {
        ...envelope('readback'),
        runId: admitted.body.runId,
      });
      expect(adopted.body.uncertain).toBe(0);
      expect(creates()).toBe(3);
      expect(h.comments).toHaveLength(1);
    });
  },
);

describe.each(['memory', 'sqlite'] as const)(
  '%s current authority and exact projection retries',
  (kind) => {
    it('rechecks immutable authenticated identity after remote admission reads', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      h.faults.beforeIssueRead = () => {
        h!.shared.credentials[0]!.userId = 'different-user';
      };
      expect((await h.admit()).status).toBe(403);
      expect(h.store.listSharedRuns(tenant)).toEqual([]);
      expect(h.comments).toEqual([]);
    });
    it('replays reconcile without projecting later changes under the old request ID', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      const admitted = await h.admit();
      expect(admitted.status).toBe(200);
      const planner = await h.planning();
      await h.request('plan', planner.input, tokens.contributor);
      const input = { ...envelope('stable-project'), runId: admitted.body.runId };
      const first = await h.request('reconcile', input);
      expect(first.status).toBe(200);
      const metadata = h.store.getSharedRun(tenant, String(admitted.body.runId))!;
      const member = h.store.getCrewMember(tenant, String(planner.assignment.memberId))!;
      h.store.updateCrewMember({ ...member, currentActivity: 'Later activity' });
      const writes = h.calls.filter(
        (c) => c.path.startsWith('/repos/') && (c.method === 'POST' || c.method === 'PATCH'),
      ).length;
      expect(await h.request('reconcile', input)).toEqual(first);
      expect(
        h.calls.filter(
          (c) => c.path.startsWith('/repos/') && (c.method === 'POST' || c.method === 'PATCH'),
        ).length,
      ).toBe(writes);
      expect(
        h.store.getSharedRun(tenant, String(admitted.body.runId))!.coordination!.outcomes,
      ).toEqual(metadata.coordination!.outcomes);
    });
  },
);

describe.each(['memory', 'sqlite'] as const)('%s App consent and native identity', (kind) => {
  it.each([
    { app_id: 2 },
    { suspended_at: '2026-01-01T00:00:00Z' },
    { permissions: { issues: 'read', metadata: 'read' } },
  ])(
    'denies wrong/suspended/insufficient App installation before scope writes: %j',
    async (patch) => {
      h = await githubHarness(kind);
      Object.assign(h.faults.installationOverrides, patch);
      const result = await h.request('scope_put', scopeInput());
      expect(result.status).toBe(403);
      expect(h.store.getSharedScope(tenant, 'scope')).toBeUndefined();
      expect(h.store.getTenant(tenant)).toBeUndefined();
    },
  );
  it('rejects repository transfer, partial installation enumeration and credential-forwarding redirects', async () => {
    h = await githubHarness(kind);
    h.faults.repositoryOverrides.owner = { login: 'transferred' };
    expect((await h.request('scope_put', scopeInput())).status).toBe(403);
    delete h.faults.repositoryOverrides.owner;
    h.faults.partialRepositories = true;
    expect((await h.request('scope_put', scopeInput())).body.code).toBe('UNCERTAIN');
    h.faults.partialRepositories = false;
    h.faults.redirectRepository = true;
    expect((await h.request('scope_put', scopeInput())).status).toBeGreaterThanOrEqual(400);
    expect(h.calls.some((c) => c.path === '/untrusted')).toBe(false);
    expect(h.store.getSharedScope(tenant, 'scope')).toBeUndefined();
  });
  it('preserves large raw numeric GitHub IDs and never substitutes issue numbers for native IDs', async () => {
    h = await githubHarness(kind);
    await h.bootstrap();
    h.faults.numericIds = true;
    h.parent.id = '9007199254740993';
    const admitted = await h.request('admit', {
      ...envelope('large-parent'),
      scopeId: 'scope',
      parentIssueId: h.parent.id,
      parentIssueNumber: 1,
    });
    expect(admitted).toMatchObject({ status: 200, body: { parentIssueId: '9007199254740993' } });
    const native = h.calls.filter((c) => c.path.endsWith('/access_tokens'));
    expect(
      native.every((c) => Array.isArray(c.body.repository_ids) && c.body.repository_ids[0] === 20),
    ).toBe(true);
  });
  it('attaches an eligible existing issue without changing its human title/body or making a replacement issue', async () => {
    h = await githubHarness(kind);
    await h.bootstrap();
    await h.admit();
    const issue = {
      id: '77',
      number: 2,
      title: 'Human title',
      body: 'Human authored body',
      state: 'open',
      labels: [],
      repository_url: h.baseUrl + '/repos/owner/repo',
      user: { login: 'human', type: 'User' },
    };
    h.issues.push(issue);
    const planner = await h.planning();
    Object.assign(planner.input.tasks[0]!, { existingIssueId: '77' });
    expect((await h.request('plan', planner.input, tokens.contributor)).status).toBe(200);
    expect(
      (await h.request('reconcile', { ...envelope('attach'), runId: planner.input.runId })).body
        .uncertain,
    ).toBe(0);
    expect(
      h.calls.filter((c) => c.path === '/repos/owner/repo/issues' && c.method === 'POST'),
    ).toHaveLength(2);
    expect(issue.title).toBe('Human title');
    expect(issue.body).toBe('Human authored body');
    expect(h.parents.get('77')).toBe('30');
    expect(h.calls.some((c) => c.method === 'PATCH' && !c.path.includes('/comments/'))).toBe(false);
  });
  it('requires all bounded marker pages before creating and can resume after an incomplete initial scan', async () => {
    h = await githubHarness(kind);
    await h.bootstrap();
    await h.admit();
    const planner = await h.planning();
    await h.request('plan', planner.input, tokens.contributor);
    h.faults.partial = true;
    const first = await h.request('reconcile', {
      ...envelope('partial'),
      runId: planner.input.runId,
    });
    expect(first.status).toBe(200);
    expect(
      h.calls.filter((c) => c.path === '/repos/owner/repo/issues' && c.method === 'POST'),
    ).toEqual([]);
    h.faults.partial = false;
    const next = await h.request('reconcile', {
      ...envelope('complete'),
      runId: planner.input.runId,
    });
    expect(next.body.uncertain).toBe(0);
    expect(h.issues).toHaveLength(4);
  });
});
describe.each(['memory', 'sqlite'] as const)('%s fenced planning validation', (kind) => {
  it('rejects invalid integration/cycle and registry-revoked replay without replacing graph or source', async () => {
    h = await githubHarness(kind);
    await h.bootstrap();
    await h.admit();
    const planner = await h.planning();
    const before = h.store.getSharedRun(tenant, String(planner.input.runId));
    const cyclic = structuredClone(planner.input);
    cyclic.tasks[0]!.dependsOn = ['b'];
    expect((await h.request('plan', cyclic, tokens.contributor)).body.code).toBe('BAD_REQUEST');
    const missing = structuredClone(planner.input);
    missing.tasks[2]!.dependsOn = ['a'];
    expect((await h.request('plan', missing, tokens.contributor)).body.code).toBe('BAD_REQUEST');
    expect(h.store.getSharedRun(tenant, String(planner.input.runId))).toEqual(before);
    expect(h.store.listTasks(String(planner.input.runId))).toEqual([]);
    expect((await h.request('plan', planner.input, tokens.contributor)).status).toBe(200);
    const committed = h.store.getSharedRun(tenant, String(planner.input.runId));
    h.acceptedDesigns[0]!.enabled = false;
    expect((await h.request('plan', planner.input, tokens.contributor)).body.code).toBe(
      'DESIGN_NOT_ACCEPTED',
    );
    expect(h.store.getSharedRun(tenant, String(planner.input.runId))).toEqual(committed);
  });
});

describe.each(['memory', 'sqlite'] as const)('%s declared shared unavailable response', (kind) => {
  it('returns the accepted OpenAPI503 and equivalent MCP error without scope effects', async () => {
    h = await githubHarness(kind);
    h.faults.unavailable = true;
    const result = await h.request('scope_put', scopeInput());
    expect(result.status).toBe(503);
    expect(result.body.code).toBe('EXTERNAL_UNAVAILABLE');
    const client = await h.loopbackMcp(tokens.operator);
    expect((await mcpResult(client, 'scope_put', scopeInput())).body).toEqual(result.body);
    expect(h.store.getSharedScope(tenant, 'scope')).toBeUndefined();
  });
});

import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
describe.each(['memory', 'sqlite'] as const)(
  '%s durable dashboard/native projection boundaries',
  (kind) => {
    it('adopts a lost dashboard response and blocks deleted or ownership-edited dashboards without comment spam', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      await h.admit();
      const planner = await h.planning();
      await h.request('plan', planner.input, tokens.contributor);
      h.faults.loseComment = true;
      const first = await h.request('reconcile', {
        ...envelope('lost-dashboard'),
        runId: planner.input.runId,
      });
      expect(Number(first.body.uncertain)).toBeGreaterThan(0);
      expect(h.comments).toHaveLength(1);
      const adopted = await h.request('reconcile', {
        ...envelope('adopt-dashboard'),
        runId: planner.input.runId,
      });
      expect(adopted.body.uncertain).toBe(0);
      expect(h.comments).toHaveLength(1);
      const known = h.comments[0]!;
      known.body = 'Human removed ownership marker';
      const member = h.store.getCrewMember(tenant, String(planner.assignment.memberId))!;
      h.store.updateCrewMember({ ...member, currentActivity: 'new activity' });
      const blocked = await h.request('reconcile', {
        ...envelope('edited-dashboard'),
        runId: planner.input.runId,
      });
      expect(Number(blocked.body.blocked)).toBeGreaterThan(0);
      expect(h.comments).toHaveLength(1);
      expect(known.body).toBe('Human removed ownership marker');
    });
    it('blocks unsupported native relationships visibly instead of emulating them with labels/body edits', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      await h.admit();
      const planner = await h.planning();
      await h.request('plan', planner.input, tokens.contributor);
      h.faults.unsupported = true;
      const result = await h.request('reconcile', {
        ...envelope('unsupported'),
        runId: planner.input.runId,
      });
      expect(Number(result.body.blocked)).toBeGreaterThan(0);
      expect(String(h.comments[0]!.body)).toContain('UNSUPPORTED_CAPABILITY');
      expect(h.calls.some((c) => c.method === 'PATCH' && !c.path.includes('/comments/'))).toBe(
        false,
      );
      expect(h.parent.body).toBe('Implement scoped work');
    });
    it('keeps small tasks as checklists while substantial tasks retain native hierarchy/dependencies', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      await h.admit();
      const planner = await h.planning();
      planner.input.tasks[0]!.substantial = false;
      expect((await h.request('plan', planner.input, tokens.contributor)).status).toBe(200);
      expect(
        (await h.request('reconcile', { ...envelope('checklists'), runId: planner.input.runId }))
          .body.blocked,
      ).toBe(0);
      expect(h.issues).toHaveLength(3);
      expect(h.parents.size).toBe(2);
      expect(String(h.comments[0]!.body)).toContain('- [ ] A');
    });
    it('refuses an existing issue owned by another parent before local graph/intent writes', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      await h.admit();
      h.issues.push({
        id: '77',
        number: 2,
        title: 'Existing',
        body: 'Human body',
        state: 'open',
        labels: [],
        repository_url: h.baseUrl + '/repos/owner/repo',
        user: { login: 'human', type: 'User' },
      });
      h.issues.push({
        id: '88',
        number: 3,
        title: 'Other parent',
        body: 'Other scope',
        state: 'open',
        labels: [],
        repository_url: h.baseUrl + '/repos/owner/repo',
        user: { login: 'human', type: 'User' },
      });
      h.parents.set('77', '88');
      const planner = await h.planning();
      Object.assign(planner.input.tasks[0]!, { existingIssueId: '77' });
      const before = h.store.getSharedRun(tenant, String(planner.input.runId));
      expect((await h.request('plan', planner.input, tokens.contributor)).body.code).toBe(
        'CONFLICT',
      );
      expect(h.store.getSharedRun(tenant, String(planner.input.runId))).toEqual(before);
      expect(h.store.listTasks(String(planner.input.runId))).toEqual([]);
      expect(h.parents.get('77')).toBe('88');
    });
  },
);
it('races admission/projection over two real SQLite HTTP instances and reopens stable IDs/outbox/replay', async () => {
  h = await githubHarness('sqlite');
  await h.bootstrap();
  const connection = new SqliteStore(h.dbPath);
  const replica = buildApp(buildServices(h.services.config, connection, h.clock, h.spawner));
  const url = await replica.listen({ port: 0, host: '127.0.0.1' });
  const request = async (operation: string, input: unknown) => {
    const response = await fetch(url + operation, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens.operator },
      body: JSON.stringify(input),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  let runId: string;
  try {
    const [a, b] = await Promise.all([
      h.admit('first-instance'),
      request('/v1/shared/admissions', {
        ...envelope('second-instance'),
        scopeId: 'scope',
        parentIssueId: '30',
        parentIssueNumber: 1,
      }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.runId).toBe(b.body.runId);
    runId = String(a.body.runId);
    const planner = await h.planning();
    await h.request('plan', planner.input, tokens.contributor);
    const pair = await Promise.all([
      h.request('reconcile', { ...envelope('first-projector'), runId }),
      request('/v1/shared/reconcile', { ...envelope('second-projector'), runId }),
    ]);
    expect(pair.some((r) => r.status === 200)).toBe(true);
    for (const result of pair) {
      expect([200, 409]).toContain(result.status);
      if (result.status === 409) expect(result.body.code).toBe('CONFLICT');
    }
    expect((await h.request('reconcile', { ...envelope('settle'), runId })).body.uncertain).toBe(0);
    expect(
      h.calls.filter((c) => c.path === '/repos/owner/repo/issues' && c.method === 'POST'),
    ).toHaveLength(3);
    expect(h.comments).toHaveLength(1);
    expect(connection.listSharedRuns(tenant)).toHaveLength(1);
  } finally {
    await replica.close();
    connection.close();
  }
  const reopened = new SqliteStore(h.dbPath);
  const server = buildApp(buildServices(h.services.config, reopened, h.clock, h.spawner));
  const resumed = await server.listen({ port: 0, host: '127.0.0.1' });
  try {
    const before = h.calls.filter(
      (c) => c.path.startsWith('/repos/') && (c.method === 'POST' || c.method === 'PATCH'),
    ).length;
    const response = await fetch(resumed + '/v1/shared/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens.operator },
      body: JSON.stringify({ ...envelope('after-reopen'), runId: runId! }),
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { uncertain: number }).uncertain).toBe(0);
    expect(
      h.calls.filter(
        (c) => c.path.startsWith('/repos/') && (c.method === 'POST' || c.method === 'PATCH'),
      ).length,
    ).toBe(before);
    expect(reopened.getSharedRun(tenant, runId!)!.dashboardCommentId).toBe(
      String(h.comments[0]!.id),
    );
  } finally {
    await server.close();
    reopened.close();
  }
});

describe.each(['memory', 'sqlite'] as const)(
  '%s durable intent audit and rate scheduling',
  (kind) => {
    it('persists payload hashes and desired native revision before remote projection', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      await h.admit();
      const planner = await h.planning();
      await h.request('plan', planner.input, tokens.contributor);
      const projection = h.store.getSharedRun(tenant, String(planner.input.runId))!.projection!;
      expect(projection.intents.length).toBeGreaterThan(3);
      for (const intent of projection.intents) {
        expect(intent.payloadHash).toMatch(/^[a-f0-9]{64}$/);
        expect(
          (intent as unknown as { desiredRevision: number }).desiredRevision,
        ).toBeGreaterThanOrEqual(0);
      }
      expect(
        h.calls.filter((c) => c.path === '/repos/owner/repo/issues' && c.method === 'POST'),
      ).toEqual([]);
    });
    it('honors durable GitHub rate-reset schedule without sleeping or retrying writes early', async () => {
      h = await githubHarness(kind);
      await h.bootstrap();
      await h.admit();
      const planner = await h.planning();
      await h.request('plan', planner.input, tokens.contributor);
      const reset = h.clock.now().getTime() + 120000;
      h.faults.rateLimitIssueReset = String(Math.floor(reset / 1000));
      await h.request('reconcile', { ...envelope('rate-limit'), runId: planner.input.runId });
      const pending = h.store
        .getSharedRun(tenant, String(planner.input.runId))!
        .projection!.intents.filter((i) => i.kind === 'issue');
      expect(pending.every((i) => i.state === 'pending')).toBe(true);
      expect(pending.some((i) => i.nextAttemptAt === new Date(reset).toISOString())).toBe(true);
      expect(h.store.getSharedReconcileLease(tenant, 'integration')!.nextAttemptAt).toBe(
        new Date(reset).toISOString(),
      );
      const creates = () =>
        h!.calls.filter((c) => c.path === '/repos/owner/repo/issues' && c.method === 'POST').length;
      const before = creates();
      h.faults.rateLimitIssueReset = undefined;
      h.clock.advanceMs(119999);
      await h.request('reconcile', { ...envelope('too-early'), runId: planner.input.runId });
      expect(creates()).toBe(before);
      h.clock.advanceMs(1);
      expect(
        (await h.request('reconcile', { ...envelope('due'), runId: planner.input.runId })).body
          .pending,
      ).toBe(0);
      expect(h.issues).toHaveLength(4);
    });
  },
);

const deferred = () => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
describe.each(['memory', 'sqlite'] as const)('%s dashboard current projection', (kind) => {
  it.each(['GET', 'PATCH'] as const)(
    'fences a delayed %s sender and converges after coordinator restart',
    async (stage) => {
      h = await githubHarness(kind);
      const f = h;
      await f.bootstrap();
      expect((await f.admit()).status).toBe(200);
      const p = await f.planning();
      expect((await f.request('plan', p.input, tokens.contributor)).status).toBe(200);
      const runId = String(p.input.runId);
      const reconcile = (id: string) => f.request('reconcile', { ...envelope(id), runId });
      expect((await reconcile('dashboard-baseline')).status).toBe(200);
      const member = f.store.getCrewMember(tenant, String(p.assignment.memberId))!;
      const activity = (currentActivity: string) =>
        f.store.updateCrewMember({ ...member, currentActivity });
      activity('older-dashboard-activity');
      const held = deferred();
      const release = deferred();
      const applied = deferred();
      const responseRelease = deferred();
      const original = globalThis.fetch;
      let intercepted = false;
      globalThis.fetch = async (input, options) => {
        const target = String(input).startsWith(f.baseUrl + '/repos/owner/repo/issues/comments/');
        if (!intercepted && target && (options?.method ?? 'GET') === stage) {
          intercepted = true;
          if (stage === 'GET') {
            const response = await original(input, options);
            const bytes = await response.arrayBuffer();
            held.resolve();
            await release.promise;
            return new Response(bytes, { status: response.status, headers: response.headers });
          }
          // Delay the already dispatched PATCH before the fake remote applies it.
          held.resolve();
          await release.promise;
          const response = await original(input, options);
          const bytes = await response.arrayBuffer();
          applied.resolve();
          await responseRelease.promise;
          return new Response(bytes, { status: response.status, headers: response.headers });
        }
        return original(input, options);
      };
      const oldSender = reconcile('delayed-sender');
      try {
        await held.promise;
        // A live integration lease rejects another projector. Advance only the
        // injected clock to exercise a replacement while the old I/O is in flight.
        expect((await reconcile('current-leader-busy')).status).toBe(409);
        f.clock.advanceMs(31000);
        expect((await reconcile('readback-observer')).status).toBe(200);
        activity('newest-dashboard-activity');
        expect((await reconcile('new-desired-generation')).status).toBe(200);
        const desired = f.store
          .getSharedRun(tenant, runId)!
          .projection!.intents.find((i) => i.kind === 'dashboard')!;
        expect(String(f.comments[0]!.body)).toContain('newest-dashboard-activity');
        release.resolve();
        if (stage === 'PATCH') {
          await applied.promise;
          // The original process has not received its dispatched response. A
          // fresh instance must verify remote content even while local state
          // still claims the newer generation is confirmed.
          expect(
            f.store
              .getSharedRun(tenant, runId)!
              .projection!.intents.find((i) => i.kind === 'dashboard')!.state,
          ).toBe('confirmed');
          const observed = kind === 'sqlite' ? new SqliteStore(f.dbPath) : f.store;
          const fresh = buildApp(buildServices(f.services.config, observed, f.clock, f.spawner));
          const endpoint = await fresh.listen({ port: 0, host: '127.0.0.1' });
          try {
            const result = await original(endpoint + '/v1/shared/reconcile', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: 'Bearer ' + tokens.operator,
              },
              body: JSON.stringify({ ...envelope('restart-with-response-unobserved'), runId }),
            });
            expect(result.status).toBe(200);
            expect(String(f.comments[0]!.body)).toContain('newest-dashboard-activity');
          } finally {
            await fresh.close();
            if (observed !== f.store) observed.close();
          }
        }
        responseRelease.resolve();
        expect((await oldSender).status).toBe(409);
        const after = f.store
          .getSharedRun(tenant, runId)!
          .projection!.intents.find((i) => i.kind === 'dashboard')!;
        expect(after.generation).toBeGreaterThanOrEqual(desired.generation);
        expect(after.body).toBe(desired.body);
        expect(after.payloadHash).toBe(desired.payloadHash);
        expect(after.desiredRevision).toBe(desired.desiredRevision);
        if (stage === 'PATCH') expect(after.state).toBe('uncertain');
      } finally {
        release.resolve();
        responseRelease.resolve();
        await oldSender;
        globalThis.fetch = original;
      }
      const beforeRestart = f.store
        .getSharedRun(tenant, runId)!
        .projection!.intents.find((i) => i.kind === 'dashboard')!;
      const generation = beforeRestart.generation;
      // A fresh service/process view must not trust a stale local confirmed bit.
      const connection = kind === 'sqlite' ? new SqliteStore(f.dbPath) : f.store;
      const server = buildApp(buildServices(f.services.config, connection, f.clock, f.spawner));
      const url = await server.listen({ port: 0, host: '127.0.0.1' });
      try {
        const response = await fetch(url + '/v1/shared/reconcile', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + tokens.operator,
          },
          body: JSON.stringify({ ...envelope('restart-convergence'), runId }),
        });
        expect(response.status).toBe(200);
        const intent = connection
          .getSharedRun(tenant, runId)!
          .projection!.intents.find((i) => i.kind === 'dashboard')!;
        expect(intent.generation).toBeGreaterThanOrEqual(generation);
        expect(intent.state).toBe('confirmed');
        expect(intent.body).toContain('newest-dashboard-activity');
        expect(String(f.comments[0]!.body)).toContain('newest-dashboard-activity');
        expect(String(f.comments[0]!.body)).not.toContain('older-dashboard-activity');
        expect(f.comments).toHaveLength(1);
        expect(
          f.calls.filter((c) => c.path === '/repos/owner/repo/issues' && c.method === 'POST'),
        ).toHaveLength(3);
      } finally {
        await server.close();
        if (connection !== f.store) connection.close();
      }
    },
  );

  it('publishes current MCP heartbeat/time and only explicitly shared safe outcome references', async () => {
    h = await githubHarness(kind);
    const f = h;
    const artifacts = createServer(async (req, res) => {
      try {
        res.end(
          await readFile(
            join(f.root, req.url === '/source.json' ? 'source.json' : 'evidence.json'),
          ),
        );
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    artifacts.listen(0, '127.0.0.1');
    await once(artifacts, 'listening');
    const address = artifacts.address();
    if (!address || typeof address === 'string') throw new Error('fixture listener missing');
    const origin = `http://127.0.0.1:${address.port}`;
    Object.assign(f.shared, { artifactOrigins: [origin] });
    try {
      await f.bootstrap();
      expect((await f.admit()).status).toBe(200);
      const p = await f.planning();
      expect((await f.request('plan', p.input, tokens.contributor)).status).toBe(200);
      const runId = String(p.input.runId);
      const reconcile = (id: string) => f.request('reconcile', { ...envelope(id), runId });
      expect((await reconcile('content-baseline')).status).toBe(200);
      f.clock.advanceMs(1000);
      const planner = await f.loopbackMcp(tokens.contributor);
      expect(
        (
          await mcpResult(planner, 'heartbeat', {
            ...envelope('live-planner-activity'),
            scopeId: 'scope',
            sessionId: p.session.sessionId,
            generation: p.session.generation,
            activity: 'inspecting [current] @team',
          })
        ).isError,
      ).toBe(false);
      expect((await reconcile('after-live-heartbeat')).status).toBe(200);
      expect.soft(String(f.comments[0]!.body)).toContain('inspecting \\[current\\] \\@team');
      expect.soft(String(f.comments[0]!.body)).toContain('Updated: ' + f.clock.now().toISOString());
      f.clock.advanceMs(1000);
      expect(
        (
          await f.request(
            'lease_renew',
            {
              ...envelope('planner-lease-after-heartbeat'),
              runId,
              sessionId: p.assignment.sessionId,
              generation: p.assignment.generation,
              assignmentId: p.assignment.assignmentId,
              kind: 'planning',
              token: p.assignment.token,
              processInstanceId: p.assignment.processInstanceId,
              planningAttempt: p.assignment.planningAttempt,
              expectedLeaseRevision: 0,
              renewSequence: 1,
              progressSequence: 0,
              processState: 'waiting',
            },
            tokens.contributor,
          )
        ).status,
      ).toBe(200);
      expect((await reconcile('after-lease-renewal')).status).toBe(200);
      expect.soft(String(f.comments[0]!.body)).toContain('inspecting \\[current\\] \\@team');
      expect(
        (
          await f.request(
            'grant_put',
            {
              ...grantInput('grant-evidence-worker'),
              poolId: 'pool-b',
              roles: ['worker', 'reviewer'],
              workspaces: [{ id: 'workspace-b', repositoryId: '20', isolation: 'isolated' }],
            },
            tokens.other,
          )
        ).status,
      ).toBe(200);
      const registration = await f.request(
        'host_register',
        {
          ...registerInput('register-evidence-worker'),
          hostId: 'host-b',
          agentId: 'agent-b',
          roles: ['worker', 'reviewer'],
          workspaceIds: ['workspace-b'],
        },
        tokens.other,
      );
      expect(registration.status).toBe(200);
      const session = registration.body;
      const inbox = await f.request(
        'inbox',
        {
          contractVersion: '1.0',
          correlationId: 'discover',
          scopeId: 'scope',
          sessionId: session.sessionId,
          generation: session.generation,
          role: 'worker',
          limit: 100,
          waitMs: 0,
        },
        tokens.other,
      );
      expect(inbox.status).toBe(200);
      const invitation = (inbox.body.deliveries as Record<string, unknown>[]).find(
        (i) => i.kind === 'work_available',
      )!;
      expect(invitation).toBeDefined();
      const claim = await f.request(
        'claim',
        {
          ...envelope('evidence-work'),
          runId,
          taskId: invitation.taskId,
          sessionId: session.sessionId,
          generation: session.generation,
          kind: 'work',
          processInstanceId: 'worker-process',
          invitationMessageId: invitation.messageId,
          expectedAttempt: invitation.attempt,
        },
        tokens.other,
      );
      expect(claim.status).toBe(200);
      const a = claim.body;
      const taskId = String(a.taskId);
      const source = JSON.stringify({ format: 'postbox-source-v1', files: [] });
      const evidence = JSON.stringify({
        test: 'pass',
        sourceDigest: hash(source),
        privateOutput: 'PRIVATE-FILE-BYTES',
      });
      await writeFile(join(f.root, 'source.json'), source);
      await writeFile(join(f.root, 'evidence.json'), evidence);
      const refs = [
        {
          kind: 'source',
          uri: origin + '/source.json',
          digest: hash(source),
          shareWithTaskIds: [taskId],
        },
        {
          kind: 'evidence',
          uri: origin + '/evidence.json',
          digest: hash(evidence),
          shareWithTaskIds: [taskId],
        },
        { kind: 'pr', uri: origin + '/pull/77', digest: hash('pr77'), shareWithTaskIds: [taskId] },
        {
          kind: 'evidence',
          uri: origin + '/PRIVATE-NOT-SHARED',
          digest: hash('private'),
          shareWithTaskIds: [],
        },
        {
          kind: 'evidence',
          uri: origin + '/PRIVATE-QUERY?token=PRIVATE-QUERY',
          digest: hash('private-query'),
          shareWithTaskIds: [taskId],
        },
      ];
      f.clock.advanceMs(1000);
      const outcome = await f.request(
        'outcome',
        {
          ...envelope('completed-with-evidence'),
          runId,
          taskId,
          sessionId: a.sessionId,
          generation: a.generation,
          assignmentId: a.assignmentId,
          attempt: a.attempt,
          token: a.token,
          processInstanceId: a.processInstanceId,
          outcome: 'completed',
          sourceDigest: hash(source),
          evidenceDigest: hash(evidence),
          checks: [{ name: 'test', status: 'pass', evidenceDigest: hash(evidence) }],
          artifacts: refs,
          note: 'PRIVATE-OUTCOME-NOTE',
        },
        tokens.other,
      );
      expect(outcome.status).toBe(200);
      expect((await reconcile('after-shared-outcome')).status).toBe(200);
      const remote = String(f.comments[0]!.body);
      for (const value of [refs[0]!.uri, refs[1]!.uri, refs[2]!.uri, hash(source), hash(evidence)])
        expect.soft(remote).toContain(value);
      expect.soft(remote).toContain('Updated: ' + f.clock.now().toISOString());
      expect(remote).not.toContain('PRIVATE-');
      expect(remote).not.toContain(String(a.token));
      expect(remote).not.toContain(f.root);
      expect(f.comments).toHaveLength(1);
    } finally {
      artifacts.closeAllConnections();
      await new Promise<void>((resolve) => artifacts.close(() => resolve()));
    }
  });
});
