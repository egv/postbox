import { Value } from '@sinclair/typebox/value';
import { afterEach, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../src/contracts/openapi';
import { buildApp } from '../src/http/app';
import { crewTools } from '../src/mcp/tools/crew';
import { buildServices } from '../src/services/container';
import { makeHarness, type TestHarness } from './helpers';
import {
  envelope,
  grantInput,
  hash,
  mcpResult,
  registerInput,
  tenant,
  tokens,
} from './helpers/shared-026';
import { coordinationHarness, renewal, type Assignment } from './helpers/shared-026.coordination';
import { githubHarness } from './helpers/shared-026.github';
import {
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
} from '../src/contracts/mission-control';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.app.close();
  h = undefined;
});

it('makes the GitHub dashboard link visible to a watcher without exposing another scope', async () => {
  const shared = await githubHarness();
  const services = buildServices(
    { ...shared.services.config, missionControlUrl: 'https://coord.example/control' },
    shared.store,
    shared.clock,
    shared.spawner,
  );
  const app = buildApp(services);
  const authorization = `Bearer ${tokens.contributor}`;
  try {
    await shared.bootstrap();
    const admission = (await services.shared!.execute('admit', tokens.operator, {
      ...envelope('mission-control-admit'),
      scopeId: 'scope',
      parentIssueId: '30',
      parentIssueNumber: 1,
    })) as { runId: string };
    const runId = admission.runId;
    await services.shared!.execute('reconcile', tokens.operator, {
      ...envelope('mission-control-project'),
      runId,
    });
    const comment = String(shared.comments[0]?.body);
    expect(comment).toContain(
      `[Mission Control](<https://coord.example/control/mission-control?run=${runId}>)`,
    );
    expect(comment).toContain('| Stage | Wave | Shipped | Contributors |');
    const scope = shared.store.getSharedScope(tenant, 'scope')!;
    shared.store.putSharedScope({ ...scope, scopeId: 'private-scope' });
    shared.store.insertCrewRun({
      ...shared.store.getCrewRun(tenant, runId)!,
      id: 'private-run',
      brief: 'PRIVATE_SCOPE_CANARY',
    });
    shared.store.putSharedRun({
      ...shared.store.getSharedRun(tenant, runId)!,
      runId: 'private-run',
      scopeId: 'private-scope',
    });
    expect((await app.inject('/v1/crew/now')).statusCode).toBe(401);
    const now = await app.inject({ url: '/v1/crew/now', headers: { authorization } });
    expect(now.statusCode).toBe(200);
    expect(now.body).not.toContain('PRIVATE_SCOPE_CANARY');
    expect(now.json().buckets.active).toMatchObject([{ runId, sourceKind: 'shared_github' }]);
    const board = await app.inject({
      url: `/v1/crew/runs/${runId}/board`,
      headers: { authorization },
    });
    expect(board.json().github).toMatchObject({ repo: 'owner/repo', issueNumber: 1 });
    shared.store.putSharedRun({
      ...shared.store.getSharedRun(tenant, runId)!,
      planningState: 'suspect',
    });
    const held = await app.inject({ url: '/v1/crew/now', headers: { authorization } });
    expect(held.json().buckets.needsAttention).toMatchObject([
      { runId, waitReason: 'waiting_on_operator_triage' },
    ]);
    expect(held.json().buckets.active).toHaveLength(0);
    expect(
      (await app.inject({ url: '/v1/crew/runs/private-run/board', headers: { authorization } }))
        .statusCode,
    ).toBe(404);
  } finally {
    await app.close();
    await shared.close();
  }
});

it('shows authorized idle sessions before admission and after the last run finishes', async () => {
  const shared = await githubHarness();
  const headers = { authorization: `Bearer ${tokens.contributor}` };
  const now = (query = '') => shared.app.inject({ url: '/v1/crew/now' + query, headers });
  try {
    await shared.bootstrap();
    expect((await shared.request('grant_put', grantInput(), tokens.contributor)).status).toBe(200);
    const registered = await shared.request('host_register', registerInput(), tokens.contributor);
    expect(registered.status).toBe(200);
    const session = shared.store.getSharedSession(tenant, String(registered.body.sessionId))!;
    const scope = shared.store.getSharedScope(tenant, 'scope')!;
    shared.store.putSharedScope({ ...scope, scopeId: 'private-scope' });
    shared.store.putSharedSession({
      ...session,
      sessionId: 'private-session',
      scopeId: 'private-scope',
      userId: 'PRIVATE_SCOPE_NODE',
    });
    const expected = [
      {
        nodeId: session.sessionId,
        state: 'online',
        busySlots: 0,
        maxSlots: 2,
        activeAssignments: [],
      },
    ];
    expect((await now()).json()).toMatchObject({
      contributorPool: expected,
      buckets: { active: [] },
    });
    expect((await now('?projectPath=owner%2Frepo')).json().contributorPool).toMatchObject(expected);
    expect((await now('?projectPath=owner%2Fanother')).json().contributorPool).toEqual([]);

    const admitted = await shared.admit();
    expect(admitted.status).toBe(200);
    const run = shared.store.getCrewRun(tenant, String(admitted.body.runId))!;
    shared.store.updateCrewRun({ ...run, state: 'done' });
    expect((await now()).json()).toMatchObject({
      contributorPool: expected,
      buckets: { active: [], recentCompleted: [{ runId: run.id }] },
    });
    shared.store.putSharedScope({ ...scope, enabled: false });
    expect((await now()).json().contributorPool).toEqual([]);
  } finally {
    await shared.close();
  }
});

it.each(['memory', 'sqlite'] as const)(
  '%s retains per-slot shared progress through replay and flags silence during lease-only renewals',
  async (backend) => {
    const shared = await coordinationHarness(backend);
    try {
      const another = shared.publishFixtureWork('parallel-work');
      const invitations = await shared.inbox('a', 'worker');
      const claim = async (taskId: string, key: string) => {
        const response = await shared.claim(
          'a',
          invitations.find((invite) => invite.taskId === taskId)!,
          key,
        );
        expect(response.status).toBe(200);
        return response.body as unknown as Assignment;
      };
      const first = await claim(shared.ids.a, 'claim-first');
      const second = await claim(another, 'claim-second');
      const tracked = shared.clock.now().toISOString();
      const testing = {
        phase: 'testing',
        summary: 'Running the isolated tests',
        lastProgressAt: tracked,
      };
      const editing = { phase: 'editing', summary: 'Updating src/consumer.ts' };
      const digests = [hash('first checkpoint'), hash('second checkpoint')];
      const version = { progressSequence: 1, progressDigest: digests[0] };
      const input = { ...renewal(first, 'report-first'), ...version, ...testing };
      const client = await shared.loopbackMcp(tokens.contributor);
      const report = await mcpResult(client, 'lease_renew', input);
      expect(report.isError).toBe(false);
      expect((await shared.request('lease_renew', input, tokens.contributor)).body).toEqual(
        report.body,
      );
      expect(
        (
          await shared.request(
            'lease_renew',
            { ...input, summary: 'Changed replay' },
            tokens.contributor,
          )
        ).body.code,
      ).toBe('CONFLICT');
      expect(
        (
          await shared.request(
            'lease_renew',
            {
              ...renewal(first, 'no-new-progress', 1),
              ...version,
              summary: 'Changed without checkpoint',
            },
            tokens.contributor,
          )
        ).body.code,
      ).toBe('CONFLICT');
      for (const bad of [
        { phase: 'guessing' },
        { summary: 'x'.repeat(121) },
        { lastProgressAt: 'invalid' },
      ]) {
        expect(
          (await shared.request('lease_renew', { ...input, ...bad }, tokens.contributor)).body.code,
        ).toBe('BAD_REQUEST');
      }
      expect(
        (
          await shared.request(
            'lease_renew',
            {
              ...renewal(second, 'report-second'),
              progressSequence: 1,
              progressDigest: digests[1],
              ...editing,
            },
            tokens.contributor,
          )
        ).status,
      ).toBe(200);

      const read = async () => {
        const response = await shared.app.inject({
          url: '/v1/crew/now',
          headers: { authorization: `Bearer ${tokens.operator}` },
        });
        expect(response.statusCode).toBe(200);
        return response.json();
      };
      expect((await read()).contributorPool).toContainEqual(
        expect.objectContaining({
          nodeId: first.sessionId,
          busySlots: 2,
          activeAssignments: [
            expect.objectContaining({
              taskId: first.taskId,
              pulse: expect.objectContaining({ ...testing, isSilent: false }),
            }),
            expect.objectContaining({
              taskId: second.taskId,
              pulse: expect.objectContaining({ ...editing, isSilent: false }),
            }),
          ],
        }),
      );
      for (let revision = 1; revision <= 20; revision++) {
        shared.clock.advanceMs(15_000);
        expect(
          (
            await shared.request(
              'heartbeat',
              {
                ...envelope(`host-${revision}`),
                scopeId: 'scope',
                sessionId: shared.a.sessionId,
                generation: 0,
                activity: 'Host remains online',
              },
              tokens.contributor,
            )
          ).status,
        ).toBe(200);
        for (const [index, assignment] of [first, second].entries()) {
          const freshSecond = index === 1 && revision === 20;
          expect(
            (
              await shared.request(
                'lease_renew',
                {
                  ...renewal(assignment, `renew-${index}-${revision}`, revision),
                  progressSequence: freshSecond ? 2 : 1,
                  progressDigest: freshSecond ? hash('fresh second checkpoint') : digests[index],
                },
                tokens.contributor,
              )
            ).status,
          ).toBe(200);
        }
      }
      const snapshot = await read();
      expect(snapshot.attentionCounts.silentSlots).toBe(1);
      expect(snapshot.contributorPool).toContainEqual(
        expect.objectContaining({
          nodeId: first.sessionId,
          busySlots: 2,
          activeAssignments: [
            expect.objectContaining({
              taskId: first.taskId,
              pulse: expect.objectContaining({ ...testing, isSilent: true, silentSeconds: 300 }),
            }),
            expect.objectContaining({
              taskId: second.taskId,
              pulse: expect.objectContaining({ ...editing, isSilent: false, silentSeconds: 0 }),
            }),
          ],
        }),
      );
      const board = await shared.app.inject({
        url: `/v1/crew/runs/${first.runId}/board`,
        headers: { authorization: `Bearer ${tokens.operator}` },
      });
      expect(board.json().tasks).toContainEqual(
        expect.objectContaining({
          taskId: first.taskId,
          assignee: expect.objectContaining({ pulse: expect.objectContaining(testing) }),
        }),
      );
    } finally {
      await shared.close();
    }
  },
);

it('publishes the now, stats, and board contracts and keeps legacy HTTP and MCP results in sync', async () => {
  h = await makeHarness();
  const caller = { tenantId: 'default', actorId: 'operator' };
  const run = await h.services.crew.start(caller, {
    brief: 'Observe work',
    workingContext: { repoPath: '/tmp/project' },
  });
  const paths = buildOpenApiDocument().paths;
  expect(paths).toMatchObject({
    '/crew/now': { get: { operationId: 'postbox_crew_now' } },
    '/crew/stats': { get: { operationId: 'postbox_crew_stats' } },
    '/crew/runs/{id}/board': { get: { operationId: 'postbox_crew_board' } },
  });
  for (const [path, name, args] of [
    ['/v1/crew/now', 'postbox_crew_now', {}],
    ['/v1/crew/stats', 'postbox_crew_stats', {}],
    [`/v1/crew/runs/${run.id}/board`, 'postbox_crew_board', { crewRunId: run.id }],
  ] as const) {
    const http = await h.app.inject(path);
    expect(http.statusCode).toBe(200);
    const mcp = crewTools.find((entry) => entry.name === name)!;
    expect(await mcp.handler(h.services, caller, args)).toEqual(http.json());
    if (name === 'postbox_crew_now')
      expect(Value.Check(MissionControlSnapshotSchema, http.json())).toBe(true);
    if (name === 'postbox_crew_board')
      expect(Value.Check(RunBoardProjectionSchema, http.json())).toBe(true);
  }
  expect((await h.app.inject('/v1/crew/now?recentHours=-1')).statusCode).toBe(400);
  expect((await h.app.inject('/v1/crew/runs/unknown/board')).statusCode).toBe(404);
});
