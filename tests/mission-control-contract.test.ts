import { Value } from '@sinclair/typebox/value';
import { afterEach, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../src/contracts/openapi';
import { buildApp } from '../src/http/app';
import { crewTools } from '../src/mcp/tools/crew';
import { buildServices } from '../src/services/container';
import type { CrossCrewDependency, CrossCrewPact } from '../src/domain/cross-crew';
import type { SharedRunRecord } from '../src/domain/shared';
import { makeHarness, type TestHarness } from './helpers';
import {
  envelope,
  grantInput,
  hash,
  mcpResult,
  registerInput,
  scopeInput,
  sharedHarness,
  tenant,
  tokens,
} from './helpers/shared-026';
import { coordinationHarness, renewal, type Assignment } from './helpers/shared-026.coordination';
import { githubHarness } from './helpers/shared-026.github';
import {
  CrossCrewSummarySchema,
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
} from '../src/contracts/mission-control';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.app.close();
  h = undefined;
});

/** These projections use in-process HTTP and seeded ledgers, without GitHub or listeners. */
async function crossCrewHttpHarness(
  currentScopeId = 'scope',
  backend: 'memory' | 'sqlite' = 'memory',
) {
  const shared = await sharedHarness(backend, { inProcess: true });
  for (const credential of shared.shared.credentials) credential.scopeIds = [currentScopeId];
  await shared.services.shared!.execute('scope_put', tokens.operator, {
    ...scopeInput(),
    scopeId: currentScopeId,
  });
  const now = shared.clock.now().toISOString();
  function seed(runId: string, scopeId = currentScopeId, tenantId = tenant) {
    if (!shared.store.getTenant(tenantId))
      shared.store.insertTenant({ id: tenantId, name: tenantId, createdAt: now });
    shared.store.insertCrewRun({
      id: runId,
      tenantId,
      brief: 'Cross-crew coordination',
      workingContext: { repoPath: '/tmp/project', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    const metadata: SharedRunRecord = {
      tenantId,
      runId,
      scopeId,
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
    };
    shared.store.putSharedRun(metadata);
    return metadata;
  }
  const run = seed('summary-run');
  seed('summary-peer');
  function pact(pactId: string, overrides: Partial<CrossCrewPact> = {}) {
    const record = {
      pactId,
      tenantId: tenant,
      scopeId: currentScopeId,
      proposerRunId: run.runId,
      targetRunId: 'summary-peer',
      kind: 'sequence',
      terms: { reason: 'PRIVATE_PACT_TERMS Bearer private-token', dependencies: [] },
      arbiterMode: 'hybrid',
      state: 'proposed',
      round: 1,
      expiresAt: now,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    } as CrossCrewPact;
    shared.store.putCrossCrewPact(record);
  }
  function dependency(depId: string, overrides: Partial<CrossCrewDependency> = {}) {
    shared.store.putCrossCrewDependency({
      depId,
      tenantId: tenant,
      scopeId: currentScopeId,
      dependentRunId: run.runId,
      upstreamRunId: 'summary-peer',
      gitMode: 'wait_only',
      state: 'waiting',
      satisfiedBranch: 'PRIVATE_DEP_BRANCH',
      satisfiedSha: 'PRIVATE_DEP_SHA',
      createdAt: now,
      updatedAt: now,
      ...overrides,
    });
  }
  const headers = { authorization: `Bearer ${tokens.operator}` };
  const board = () => shared.app.inject({ url: `/v1/crew/runs/${run.runId}/board`, headers });
  const snapshot = () => shared.app.inject({ url: '/v1/crew/now', headers });
  return { ...shared, now, run, seed, pact, dependency, headers, board, snapshot };
}

it.each(['scope', 'owner/repository'])(
  'cross-crew summary HTTP preserves states, directions and safe warning metadata in now and board under %s',
  async (scopeId) => {
    const shared = await crossCrewHttpHarness(scopeId);
    try {
      const stale = new Date(Date.parse(shared.now) - 24 * 3_600_000 - 1).toISOString();
      const cutoff = new Date(Date.parse(shared.now) - 24 * 3_600_000).toISOString();
      for (const [index, state] of (
        ['proposed', 'countered', 'accepted', 'rejected', 'escalated', 'superseded'] as const
      ).entries()) {
        shared.pact(`pact-${index}`, {
          state,
          round: state === 'countered' ? 2 : 1,
          expiresAt: stale,
          updatedAt: state === 'accepted' ? stale : cutoff,
        });
      }
      shared.pact('old-terminal', { state: 'rejected', updatedAt: stale });
      shared.dependency('dep-a');
      shared.dependency('dep-b', {
        dependentRunId: 'summary-peer',
        upstreamRunId: shared.run.runId,
        state: 'satisfied',
        gitMode: 'rebase_onto_peer',
      });
      shared.dependency('dep-c', { state: 'upstream_failed' });
      shared.dependency('cancelled-dependency', { state: 'cancelled' });
      const metadata: Omit<SharedRunRecord, 'crossCrewConflictWarnings'> & {
        crossCrewConflictWarnings: unknown;
      } = {
        ...shared.run,
        crossCrewConflictWarnings: [
          {
            peerRunId: 'summary-peer',
            paths: [
              'src/z.ts',
              'src/a.ts',
              'src/a.ts',
              '../private',
              '/home/private',
              'Bearer token',
            ],
            reportedAt: shared.now,
            message: 'PRIVATE_WARNING_PROSE',
            credential: 'ghp_private-warning',
          },
          { peerRunId: 'missing-peer', paths: ['src/hidden.ts'], reportedAt: shared.now },
          { peerRunId: 'summary-peer', paths: ['src/bad-time.ts'], reportedAt: 'bad time' },
        ],
      };
      shared.store.putSharedRun(metadata as SharedRunRecord);
      const board = await shared.board();
      const snapshot = await shared.snapshot();
      expect(board.statusCode).toBe(200);
      expect(snapshot.statusCode).toBe(200);
      const summary = board.json().crossCrew;
      expect(board.json()).not.toHaveProperty('crossCrewSummary');
      expect(summary).toEqual({
        pacts: ['proposed', 'countered', 'accepted', 'rejected', 'escalated', 'superseded'].map(
          (state, index) => ({
            pactId: `pact-${index}`,
            kind: 'sequence',
            state,
            round: state === 'countered' ? 2 : 1,
            peerRunId: 'summary-peer',
            expiresAt: stale,
          }),
        ),
        dependencies: [
          {
            depId: 'dep-a',
            direction: 'upstream',
            peerRunId: 'summary-peer',
            gitMode: 'wait_only',
            state: 'waiting',
          },
          {
            depId: 'dep-b',
            direction: 'downstream',
            peerRunId: 'summary-peer',
            gitMode: 'rebase_onto_peer',
            state: 'satisfied',
          },
          {
            depId: 'dep-c',
            direction: 'upstream',
            peerRunId: 'summary-peer',
            gitMode: 'wait_only',
            state: 'upstream_failed',
          },
        ],
        conflictWarnings: [
          { peerRunId: 'summary-peer', paths: ['src/a.ts', 'src/z.ts'], reportedAt: shared.now },
        ],
      });
      expect(
        snapshot
          .json()
          .buckets.active.find((entry: { runId: string }) => entry.runId === shared.run.runId)
          .crossCrew,
      ).toEqual(summary);
      expect(Value.Check(CrossCrewSummarySchema, summary)).toBe(true);
      expect(Value.Check(RunBoardProjectionSchema, board.json())).toBe(true);
      expect(Value.Check(MissionControlSnapshotSchema, snapshot.json())).toBe(true);
      for (const forbidden of [
        'PRIVATE_',
        'private-token',
        '/home/private',
        '../private',
        'Bearer token',
        'missing-peer',
        'old-terminal',
        'cancelled-dependency',
      ]) {
        expect(board.body).not.toContain(forbidden);
        expect(snapshot.body).not.toContain(forbidden);
      }
    } finally {
      await shared.close();
    }
  },
);

it.each(['memory', 'sqlite'] as const)(
  'cross-crew summary HTTP preserves a persisted private-path-only conflict on %s',
  async (backend) => {
    const shared = await crossCrewHttpHarness('scope', backend);
    try {
      const rawWarning = {
        peerRunId: 'summary-peer',
        paths: ['.env', '.ssh/id_rsa', '/private/absolute.ts'],
        reportedAt: shared.now,
        message: 'PRIVATE_PEER_PROSE',
      };
      const metadata: Omit<SharedRunRecord, 'crossCrewConflictWarnings'> & {
        crossCrewConflictWarnings: unknown;
      } = {
        ...shared.run,
        crossCrewConflictWarnings: [rawWarning],
      };
      shared.store.putSharedRun(metadata as SharedRunRecord);
      expect(shared.store.getSharedRun(tenant, shared.run.runId)).toMatchObject({
        crossCrewConflictWarnings: [rawWarning],
      });
      const board = await shared.board();
      const snapshot = await shared.snapshot();
      expect(board.statusCode).toBe(200);
      expect(snapshot.statusCode).toBe(200);
      const expected = {
        pacts: [],
        dependencies: [],
        conflictWarnings: [{ peerRunId: 'summary-peer', paths: [], reportedAt: shared.now }],
      };
      expect(board.json().crossCrew).toEqual(expected);
      const own = snapshot
        .json()
        .buckets.active.find((entry: { runId: string }) => entry.runId === shared.run.runId);
      expect(own.crossCrew).toEqual(expected);
      expect(board.json()).not.toHaveProperty('crossCrewSummary');
      expect(own).not.toHaveProperty('crossCrewSummary');
      expect(Value.Check(CrossCrewSummarySchema, expected)).toBe(true);
      expect(Value.Check(RunBoardProjectionSchema, board.json())).toBe(true);
      expect(Value.Check(MissionControlSnapshotSchema, snapshot.json())).toBe(true);
      for (const response of [board, snapshot])
        for (const privateValue of [...rawWarning.paths, rawWarning.message])
          expect(response.body).not.toContain(privateValue);
    } finally {
      await shared.close();
    }
  },
);

it.each(['scope', 'owner/repository'])(
  'cross-crew summary HTTP isolates tenant, scope and participating peers and omits no-activity summaries under %s',
  async (scopeId) => {
    const shared = await crossCrewHttpHarness(scopeId);
    try {
      const before = (await shared.board()).json();
      expect(before).not.toHaveProperty('crossCrew');
      const scope = shared.store.getSharedScope(tenant, scopeId)!;
      shared.store.putSharedScope({ ...scope, scopeId: 'private-scope' });
      shared.seed('private-scope-peer', 'private-scope');
      shared.seed('private-tenant-peer', scopeId, 'shared:other');
      shared.seed('uninvolved-peer');
      shared.pact('wrong-ledger-tenant', { tenantId: 'shared:other' });
      shared.pact('wrong-ledger-scope', { scopeId: 'private-scope' });
      shared.pact('wrong-peer-scope', { targetRunId: 'private-scope-peer' });
      shared.pact('wrong-peer-tenant', { targetRunId: 'private-tenant-peer' });
      shared.pact('missing-peer', { targetRunId: 'unregistered-peer' });
      shared.pact('uninvolved-pact', {
        proposerRunId: 'summary-peer',
        targetRunId: 'uninvolved-peer',
      });
      shared.dependency('wrong-dep-tenant', { tenantId: 'shared:other' });
      shared.dependency('wrong-dep-scope', { scopeId: 'private-scope' });
      shared.dependency('wrong-dep-peer', { upstreamRunId: 'private-scope-peer' });
      shared.dependency('uninvolved-dep', {
        dependentRunId: 'summary-peer',
        upstreamRunId: 'uninvolved-peer',
      });
      const metadata: Omit<SharedRunRecord, 'crossCrewConflictWarnings'> & {
        crossCrewConflictWarnings: unknown;
      } = {
        ...shared.run,
        crossCrewConflictWarnings: [
          { peerRunId: 'private-scope-peer', paths: ['src/private.ts'], reportedAt: shared.now },
          { peerRunId: 'private-tenant-peer', paths: ['src/private.ts'], reportedAt: shared.now },
        ],
      };
      shared.store.putSharedRun(metadata as SharedRunRecord);
      expect((await shared.board()).json()).toEqual(before);
      const snapshot = await shared.snapshot();
      const own = snapshot
        .json()
        .buckets.active.find((entry: { runId: string }) => entry.runId === shared.run.runId);
      expect(own).toEqual(before);
      expect(snapshot.body).not.toContain('private-scope-peer');
      expect(snapshot.body).not.toContain('private-tenant-peer');
      expect(
        (
          await shared.app.inject({
            url: '/v1/crew/runs/private-scope-peer/board',
            headers: shared.headers,
          })
        ).statusCode,
      ).toBe(404);
      for (const malformed of [undefined, null, {}, 'private prose', [null, 7, {}]]) {
        metadata.crossCrewConflictWarnings = malformed;
        shared.store.putSharedRun(metadata as SharedRunRecord);
        expect((await shared.board()).json()).toEqual(before);
      }
    } finally {
      await shared.close();
    }
  },
);

it('cross-crew summary HTTP bounds arrays, paths and strings and publishes a strict summary schema', async () => {
  const shared = await crossCrewHttpHarness();
  try {
    for (let index = 59; index >= 0; index--) {
      const suffix = String(index).padStart(3, '0');
      shared.pact(`pact-${suffix}`);
      shared.dependency(`dep-${suffix}`);
    }
    const paths = Array.from(
      { length: 30 },
      (_, index) => `src/file-${String(index).padStart(3, '0')}.ts`,
    );
    const metadata: Omit<SharedRunRecord, 'crossCrewConflictWarnings'> & {
      crossCrewConflictWarnings: unknown;
    } = {
      ...shared.run,
      crossCrewConflictWarnings: Array.from({ length: 60 }, (_, index) => ({
        peerRunId: 'summary-peer',
        paths: [...paths, `src/${'a'.repeat(241)}`, 'src/API_TOKEN=secret.ts'],
        reportedAt: new Date(Date.parse(shared.now) - index * 1000).toISOString(),
      })),
    };
    shared.store.putSharedRun(metadata as SharedRunRecord);
    shared.pact('x'.repeat(129));
    shared.dependency('y'.repeat(129));
    const summary = (await shared.board()).json().crossCrew;
    expect(summary).toBeDefined();
    expect(summary.pacts).toHaveLength(50);
    expect(summary.dependencies).toHaveLength(50);
    expect(summary.conflictWarnings).toHaveLength(50);
    expect(summary.pacts[0].pactId).toBe('pact-000');
    expect(summary.dependencies[0].depId).toBe('dep-000');
    for (const warning of summary.conflictWarnings)
      expect(warning.paths).toEqual(paths.slice(0, 20));
    expect(JSON.stringify(summary)).not.toContain('secret');
    expect(Value.Check(CrossCrewSummarySchema, summary)).toBe(true);
    const pact = summary.pacts[0];
    const warning = summary.conflictWarnings[0];
    const invalid = [
      { ...summary, terms: 'private' },
      { ...summary, pacts: [...summary.pacts, pact] },
      { ...summary, pacts: [{ ...pact, pactId: 'x'.repeat(129) }] },
      { ...summary, pacts: [{ ...pact, peerRunId: 'private prose' }] },
      { ...summary, pacts: [{ ...pact, kind: 'unknown' }] },
      { ...summary, pacts: [{ ...pact, state: 'unknown' }] },
      { ...summary, pacts: [{ ...pact, round: 3 }] },
      { ...summary, pacts: [{ ...pact, expiresAt: 'not-a-timestamp' }] },
      { ...summary, pacts: [{ ...pact, terms: 'private' }] },
      { ...summary, dependencies: [{ ...summary.dependencies[0], direction: 'sideways' }] },
      { ...summary, dependencies: [{ ...summary.dependencies[0], gitMode: 'unknown' }] },
      { ...summary, dependencies: [{ ...summary.dependencies[0], state: 'cancelled' }] },
      { ...summary, conflictWarnings: [{ ...warning, reportedAt: 'invalid' }] },
      { ...summary, conflictWarnings: [{ ...warning, paths: paths.slice(0, 21) }] },
      { ...summary, conflictWarnings: [{ ...warning, paths: ['a'.repeat(241)] }] },
    ];
    for (const value of invalid) expect(Value.Check(CrossCrewSummarySchema, value)).toBe(false);
  } finally {
    await shared.close();
  }
});

it('cross-crew summary HTTP keeps local responses unchanged without coordination activity', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(
    { tenantId: 'default', actorId: 'operator' },
    {
      brief: 'Local work',
      workingContext: { repoPath: '/tmp/project' },
    },
  );
  const board = await h.app.inject(`/v1/crew/runs/${run.id}/board`);
  const snapshot = await h.app.inject('/v1/crew/now');
  expect(board.statusCode).toBe(200);
  expect(board.json()).not.toHaveProperty('crossCrew');
  expect(board.json()).toEqual(h.services.missionControl.getBoard('default', run.id));
  expect(snapshot.statusCode).toBe(200);
  expect(snapshot.body).not.toContain('crossCrew');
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
