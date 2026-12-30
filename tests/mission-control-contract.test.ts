import { Value } from '@sinclair/typebox/value';
import { afterEach, expect, it, vi } from 'vitest';
import { buildOpenApiDocument } from '../src/contracts/openapi';
import { buildApp } from '../src/http/app';
import { crewTools } from '../src/mcp/tools/crew';
import { buildServices } from '../src/services/container';
import type { CrossCrewDependency, CrossCrewPact } from '../src/domain/cross-crew';
import type { SharedGitHubAdapter, SharedRunRecord } from '../src/domain/shared';
import type { IssueMetadataRecord } from '../src/domain/issue-metadata';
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
  type CrewBoardResponse,
  CrossCrewPeerDisplaySchema,
  CrossCrewSummarySchema,
  ISSUE_METADATA_LIMITS,
  IssueMetadataSchema,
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

it('cached issue preview contracts remain optional and reject unbounded or storage-only display fields', () => {
  const metadata = {
    issueNumber: 7,
    title: 'Cached issue title',
    state: 'open',
    htmlUrl: 'https://github.com/owner/repo/issues/7',
    labels: ['enhancement'],
    bodyExcerpt: 'Cached issue summary.',
    fetchedAt: '2026-01-01T00:00:00.000Z',
  };
  const peerDisplay = {
    runId: 'peer-run',
    repo: 'owner/repo',
    issueNumber: 7,
    issueUrl: metadata.htmlUrl,
    issueMetadata: metadata,
  };
  const summary = {
    pacts: [
      {
        pactId: 'pact-1',
        kind: 'sequence',
        state: 'proposed',
        round: 1,
        peerRunId: 'peer-run',
        expiresAt: metadata.fetchedAt,
      },
    ],
    dependencies: [
      {
        depId: 'dep-1',
        direction: 'upstream',
        peerRunId: 'peer-run',
        gitMode: 'wait_only',
        state: 'waiting',
      },
    ],
    conflictWarnings: [{ peerRunId: 'peer-run', paths: [], reportedAt: metadata.fetchedAt }],
  };
  expect(Value.Check(CrossCrewSummarySchema, summary)).toBe(true);
  expect(
    Value.Check(RunBoardProjectionSchema.properties.github, {
      repo: 'owner/repo',
      issueNumber: 7,
      issueUrl: metadata.htmlUrl,
      prNumber: null,
      prUrl: null,
    }),
  ).toBe(true);
  expect(Value.Check(IssueMetadataSchema, metadata)).toBe(true);
  expect(Value.Check(CrossCrewPeerDisplaySchema, peerDisplay)).toBe(true);
  const withPeer = {
    pacts: summary.pacts.map((entry) => ({ ...entry, peerDisplay })),
    dependencies: summary.dependencies.map((entry) => ({ ...entry, peerDisplay })),
    conflictWarnings: summary.conflictWarnings.map((entry) => ({ ...entry, peerDisplay })),
  };
  expect(Value.Check(CrossCrewSummarySchema, withPeer)).toBe(true);
  const boundary = {
    ...metadata,
    title: 't'.repeat(ISSUE_METADATA_LIMITS.titleLength),
    htmlUrl: 'u'.repeat(ISSUE_METADATA_LIMITS.urlLength),
    labels: Array.from({ length: ISSUE_METADATA_LIMITS.labels }, (_, index) =>
      String(index).padStart(ISSUE_METADATA_LIMITS.labelLength, 'l'),
    ),
    bodyExcerpt: 'b'.repeat(ISSUE_METADATA_LIMITS.bodyExcerptLength),
  };
  expect(Value.Check(IssueMetadataSchema, boundary)).toBe(true);
  const invalidMetadata = [
    { ...metadata, issueNumber: 0 },
    { ...metadata, issueNumber: -1 },
    { ...metadata, issueNumber: 1.5 },
    { ...metadata, issueNumber: Number.MAX_SAFE_INTEGER + 1 },
    { ...metadata, title: '' },
    { ...metadata, title: boundary.title + 't' },
    { ...metadata, state: 'unknown' },
    { ...metadata, htmlUrl: '' },
    { ...metadata, htmlUrl: boundary.htmlUrl + 'u' },
    { ...metadata, labels: [...boundary.labels, 'additional-label'] },
    { ...metadata, labels: ['duplicate', 'duplicate'] },
    { ...metadata, labels: [''] },
    { ...metadata, labels: ['l'.repeat(ISSUE_METADATA_LIMITS.labelLength + 1)] },
    { ...metadata, bodyExcerpt: boundary.bodyExcerpt + 'b' },
    { ...metadata, fetchedAt: 'not-a-timestamp' },
    { ...metadata, fetchedAt: metadata.fetchedAt + 'x' },
  ];
  const privateFields = [
    'tenantId',
    'integrationId',
    'installationId',
    'repositoryId',
    'issueId',
    'nextRefreshAt',
    'terms',
    'reason',
    'satisfiedBranch',
  ];
  for (const field of privateFields) {
    invalidMetadata.push({ ...metadata, [field]: 'PRIVATE_STORAGE_VALUE' });
    expect(
      Value.Check(CrossCrewPeerDisplaySchema, {
        ...peerDisplay,
        [field]: 'PRIVATE_STORAGE_VALUE',
      }),
    ).toBe(false);
  }
  for (const invalid of invalidMetadata) {
    expect(Value.Check(IssueMetadataSchema, invalid)).toBe(false);
    expect(
      Value.Check(CrossCrewPeerDisplaySchema, {
        ...peerDisplay,
        issueMetadata: invalid,
      }),
    ).toBe(false);
  }
  for (const invalid of [
    { ...peerDisplay, runId: 'private prose' },
    { ...peerDisplay, runId: 'r'.repeat(129) },
    { ...peerDisplay, repo: 'owner/..' },
    { ...peerDisplay, repo: 'r'.repeat(ISSUE_METADATA_LIMITS.repoLength + 1) },
    { ...peerDisplay, issueNumber: 0 },
    { ...peerDisplay, issueNumber: 1.5 },
    { ...peerDisplay, issueNumber: Number.MAX_SAFE_INTEGER + 1 },
    { ...peerDisplay, issueUrl: 'u'.repeat(ISSUE_METADATA_LIMITS.urlLength + 1) },
  ]) {
    expect(Value.Check(CrossCrewPeerDisplaySchema, invalid)).toBe(false);
    expect(
      Value.Check(CrossCrewSummarySchema, {
        ...summary,
        pacts: [{ ...summary.pacts[0], peerDisplay: invalid }],
      }),
    ).toBe(false);
  }
});

it('grouped dependency contracts remain optional and strictly bound counts, peer metadata and groups', () => {
  const legacy = { pacts: [], dependencies: [], conflictWarnings: [] };
  const group = {
    peerRunId: 'peer-run',
    direction: 'upstream',
    gitMode: 'wait_only',
    state: 'waiting',
    dependentTaskCount: 2,
    runWideDependencyCount: 1,
    peerDisplay: {
      runId: 'peer-run',
      repo: 'owner/repo',
      issueNumber: 7,
      issueUrl: 'https://github.com/owner/repo/issues/7',
    },
  };
  expect(Value.Check(CrossCrewSummarySchema, legacy)).toBe(true);
  expect(Value.Check(CrossCrewSummarySchema, { ...legacy, dependencyGroups: [group] })).toBe(true);
  expect(
    Value.Check(CrossCrewSummarySchema, {
      ...legacy,
      dependencyGroups: Array.from({ length: 50 }, (_, index) => ({
        ...group,
        peerRunId: `peer-${index}`,
      })),
    }),
  ).toBe(true);
  for (const invalid of [
    { ...group, dependentTaskCount: -1 },
    { ...group, dependentTaskCount: 1.5 },
    { ...group, dependentTaskCount: Number.MAX_SAFE_INTEGER + 1 },
    { ...group, dependentTaskCount: '2' },
    { ...group, dependentTaskCount: undefined },
    { ...group, runWideDependencyCount: -1 },
    { ...group, runWideDependencyCount: 0.5 },
    { ...group, runWideDependencyCount: Number.MAX_SAFE_INTEGER + 1 },
    { ...group, runWideDependencyCount: undefined },
    { ...group, direction: 'sideways' },
    { ...group, gitMode: 'unknown' },
    { ...group, state: 'cancelled' },
    { ...group, peerRunId: 'private prose' },
    { ...group, peerRunId: 'p'.repeat(129) },
    { ...group, depId: 'internal-id' },
    { ...group, dependentTaskIds: ['internal-task'] },
    { ...group, tenantId: 'private-tenant' },
    { ...group, peerDisplay: { ...group.peerDisplay, brief: 'PRIVATE_BRIEF' } },
    { ...group, peerDisplay: { ...group.peerDisplay, issueNumber: 0 } },
  ]) {
    expect(Value.Check(CrossCrewSummarySchema, { ...legacy, dependencyGroups: [invalid] })).toBe(
      false,
    );
  }
  expect(
    Value.Check(CrossCrewSummarySchema, {
      ...legacy,
      dependencyGroups: Array.from({ length: 51 }, () => group),
    }),
  ).toBe(false);
  for (const counts of [
    { dependentTaskCount: 0, runWideDependencyCount: 2 },
    { dependentTaskCount: 2, runWideDependencyCount: 0 },
  ]) {
    expect(
      Value.Check(CrossCrewSummarySchema, {
        ...legacy,
        dependencyGroups: [{ ...group, ...counts }],
      }),
    ).toBe(true);
  }
});

it.each(['memory', 'sqlite'] as const)(
  'grouped dependency HTTP counts distinct tasks and run-wide rows across directions on %s',
  async (backend) => {
    const shared = await crossCrewHttpHarness('scope', backend);
    try {
      shared.dependency('dep-a', { dependentTaskId: 'task-a' });
      shared.dependency('dep-b', { dependentTaskId: 'task-a', upstreamTaskId: 'other-task' });
      shared.dependency('dep-c', { dependentTaskId: 'task-b' });
      shared.dependency('dep-d');
      shared.dependency('dep-e');
      shared.dependency('dep-f', { dependentTaskId: 'task-a', gitMode: 'rebase_onto_peer' });
      shared.dependency('dep-g', { dependentTaskId: 'task-a', state: 'satisfied' });
      shared.dependency('dep-h', { state: 'upstream_failed' });
      shared.dependency('dep-i', {
        dependentRunId: 'summary-peer',
        upstreamRunId: shared.run.runId,
        dependentTaskId: 'task-a',
      });
      shared.dependency('dep-cancelled', { state: 'cancelled' });
      const readDependencies = shared.store.listCrossCrewDependencies.bind(shared.store);
      const rows = [
        ...readDependencies(tenant, 'scope', { dependentRunId: shared.run.runId }),
        ...readDependencies(tenant, 'scope', { upstreamRunId: shared.run.runId }),
      ];
      // Both ledger reads deliberately overlap, including repeated task and run-wide rows.
      const ledger = vi
        .spyOn(shared.store, 'listCrossCrewDependencies')
        .mockReturnValue([...rows, ...rows]);
      const board = await shared.board();
      expect(board.statusCode).toBe(200);
      const summary = board.json().crossCrew;
      expect(summary.dependencies.map(({ depId }: { depId: string }) => depId)).toEqual([
        'dep-a',
        'dep-b',
        'dep-c',
        'dep-d',
        'dep-e',
        'dep-f',
        'dep-g',
        'dep-h',
        'dep-i',
      ]);
      expect(summary.dependencyGroups).toEqual([
        {
          peerRunId: 'summary-peer',
          direction: 'downstream',
          gitMode: 'wait_only',
          state: 'waiting',
          dependentTaskCount: 1,
          runWideDependencyCount: 0,
        },
        {
          peerRunId: 'summary-peer',
          direction: 'upstream',
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
          dependentTaskCount: 1,
          runWideDependencyCount: 0,
        },
        {
          peerRunId: 'summary-peer',
          direction: 'upstream',
          gitMode: 'wait_only',
          state: 'satisfied',
          dependentTaskCount: 1,
          runWideDependencyCount: 0,
        },
        {
          peerRunId: 'summary-peer',
          direction: 'upstream',
          gitMode: 'wait_only',
          state: 'upstream_failed',
          dependentTaskCount: 0,
          runWideDependencyCount: 1,
        },
        {
          peerRunId: 'summary-peer',
          direction: 'upstream',
          gitMode: 'wait_only',
          state: 'waiting',
          dependentTaskCount: 2,
          runWideDependencyCount: 2,
        },
      ]);
      ledger.mockReturnValue([...rows].reverse());
      const reordered = await shared.board();
      expect(reordered.json().crossCrew).toEqual(summary);
      const snapshot = await shared.snapshot();
      expect(
        snapshot
          .json()
          .buckets.active.find(({ runId }: { runId: string }) => runId === shared.run.runId)
          .crossCrew,
      ).toEqual(summary);
      expect(Value.Check(CrossCrewSummarySchema, summary)).toBe(true);
      expect(board.body).not.toContain('dependentTaskId');
      expect(board.body).not.toContain('PRIVATE_DEP_');
    } finally {
      vi.restoreAllMocks();
      await shared.close();
    }
  },
);

it('grouped dependency HTTP counts all rows before independently limiting records and groups', async () => {
  const shared = await crossCrewHttpHarness();
  try {
    for (let index = 59; index >= 0; index--) {
      shared.dependency(`a-dep-${String(index).padStart(3, '0')}`, {
        dependentTaskId: `task-${index}`,
      });
    }
    for (let index = 50; index >= 0; index--) {
      const peerRunId = `z-peer-${String(index).padStart(3, '0')}`;
      shared.seed(peerRunId);
      shared.dependency(`z-dep-${index}`, { upstreamRunId: peerRunId });
    }
    const board = await shared.board();
    expect(board.statusCode).toBe(200);
    const summary = board.json().crossCrew;
    expect(summary.dependencies).toHaveLength(50);
    expect(summary.dependencyGroups).toHaveLength(50);
    expect(summary.dependencyGroups[0]).toEqual({
      peerRunId: 'summary-peer',
      direction: 'upstream',
      gitMode: 'wait_only',
      state: 'waiting',
      dependentTaskCount: 60,
      runWideDependencyCount: 0,
    });
    expect(summary.dependencyGroups.at(-1)).toEqual({
      peerRunId: 'z-peer-048',
      direction: 'upstream',
      gitMode: 'wait_only',
      state: 'waiting',
      dependentTaskCount: 0,
      runWideDependencyCount: 1,
    });
    expect(Value.Check(CrossCrewSummarySchema, summary)).toBe(true);
  } finally {
    await shared.close();
  }
});

it.each(
  (['memory', 'sqlite'] as const).flatMap((backend) =>
    (['fresh', 'stale', 'absent'] as const).map((cacheState) => ({ backend, cacheState })),
  ),
)(
  'cached issue preview HTTP serializes $cacheState store metadata on $backend without refreshing',
  async ({ backend, cacheState }) => {
    const shared = await crossCrewHttpHarness('scope', backend);
    try {
      const fetchedAt = cacheState === 'stale' ? '2020-01-01T00:00:00.000Z' : shared.now;
      const nextRefreshAt =
        cacheState === 'stale' ? '2020-01-02T00:00:00.000Z' : '2099-01-01T00:00:00.000Z';
      const scope = shared.store.getSharedScope(tenant, 'scope')!;
      const records: IssueMetadataRecord[] = [];
      for (const [runId, issueNumber] of [
        [shared.run.runId, 1],
        ['summary-peer', 2],
      ] as const) {
        const metadata = shared.store.getSharedRun(tenant, runId)!;
        shared.store.putSharedRun({
          ...metadata,
          parentIssueId: `issue-id-${issueNumber}`,
          projection: { parentIssueNumber: issueNumber, tasks: {}, intents: [] },
        });
        const record: IssueMetadataRecord = {
          tenantId: tenant,
          integrationId: scope.integrationId,
          installationId: scope.installationId,
          repositoryId: scope.repositoryId,
          issueNumber,
          issueId: `issue-id-${issueNumber}`,
          title: `Cached issue ${issueNumber}`,
          state: issueNumber === 1 ? 'open' : 'closed',
          htmlUrl: `https://github.com/owner/repo/issues/${issueNumber}`,
          labels: ['enhancement', 'ready'],
          bodyExcerpt: `Issue ${issueNumber} description from the stored cache.`,
          fetchedAt,
          nextRefreshAt,
        };
        records.push(record);
        if (cacheState !== 'absent') shared.store.putIssueMetadata(record);
      }
      shared.pact('cached-issue-pact');
      shared.dependency('cached-issue-dependency');
      const own = shared.store.getSharedRun(tenant, shared.run.runId)!;
      shared.store.putSharedRun({
        ...own,
        crossCrewConflictWarnings: [
          { peerRunId: 'summary-peer', paths: ['src/shared.ts'], reportedAt: shared.now },
        ],
      });
      // A peer need not be present in the current snapshot to retain its issue identity.
      const peerRun = shared.store.getCrewRun(tenant, 'summary-peer')!;
      shared.store.updateCrewRun({
        ...peerRun,
        state: 'done',
        updatedAt: '2020-01-01T00:00:00.000Z',
      });
      const githubCall = vi.fn(() => {
        throw new Error('Mission Control must not call GitHub');
      });
      shared.services.config.shared!.github = new Proxy({} as SharedGitHubAdapter, {
        get: () => githubCall,
      });
      const githubIdentityCalls = shared.identityCalls();
      const cacheWrites = vi.spyOn(shared.store, 'putIssueMetadata');
      const refreshReads = vi.spyOn(shared.store, 'listDueIssueMetadata');
      const cacheReads = vi.spyOn(shared.store, 'getIssueMetadata');
      const preview = (record: IssueMetadataRecord) => ({
        issueNumber: record.issueNumber,
        title: record.title,
        state: record.state,
        htmlUrl: record.htmlUrl,
        labels: record.labels,
        bodyExcerpt: record.bodyExcerpt,
        fetchedAt: record.fetchedAt,
      });
      for (let repeat = 0; repeat < 3; repeat++) {
        const boardResponse = await shared.board();
        const snapshotResponse = await shared.snapshot();
        expect(boardResponse.statusCode).toBe(200);
        expect(snapshotResponse.statusCode).toBe(200);
        const board = boardResponse.json<CrewBoardResponse>();
        const snapshot = snapshotResponse.json();
        const snapshotBoard = snapshot.buckets.active.find(
          ({ runId }: CrewBoardResponse) => runId === shared.run.runId,
        ) as CrewBoardResponse;
        expect(snapshotBoard).toEqual(board);
        expect(Value.Check(RunBoardProjectionSchema, board)).toBe(true);
        expect(Value.Check(MissionControlSnapshotSchema, snapshot)).toBe(true);
        expect(board.title).toBe('Cross-crew coordination');
        const expectedPeer = {
          runId: 'summary-peer',
          repo: 'owner/repo',
          issueNumber: 2,
          issueUrl: 'https://github.com/owner/repo/issues/2',
          ...(cacheState !== 'absent' ? { issueMetadata: preview(records[1]!) } : {}),
        };
        if (cacheState === 'absent') {
          expect(board.github).not.toHaveProperty('issueMetadata');
        } else {
          expect(board.github).toHaveProperty('issueMetadata', preview(records[0]!));
        }
        expect(board.crossCrew?.pacts[0]).toHaveProperty('peerDisplay', expectedPeer);
        expect(board.crossCrew?.dependencies[0]).toHaveProperty('peerDisplay', expectedPeer);
        expect(board.crossCrew?.dependencyGroups?.[0]).toHaveProperty('peerDisplay', expectedPeer);
        expect(board.crossCrew?.conflictWarnings[0]).toHaveProperty('peerDisplay', expectedPeer);
        for (const response of [boardResponse, snapshotResponse]) {
          for (const privateValue of [
            'PRIVATE_PACT_TERMS',
            'PRIVATE_DEP_BRANCH',
            'PRIVATE_DEP_SHA',
            'private-token',
            'issue-id-',
            'nextRefreshAt',
            'tenantId',
            'integrationId',
            'installationId',
            'repositoryId',
          ])
            expect(response.body).not.toContain(privateValue);
        }
      }
      for (const record of records) {
        const key = {
          tenantId: record.tenantId,
          integrationId: record.integrationId,
          installationId: record.installationId,
          repositoryId: record.repositoryId,
          issueNumber: record.issueNumber,
        };
        expect(cacheReads).toHaveBeenCalledWith(key);
        expect(shared.store.getIssueMetadata(key)).toEqual(
          cacheState === 'absent' ? undefined : record,
        );
      }
      expect(githubCall).not.toHaveBeenCalled();
      expect(shared.identityCalls()).toBe(githubIdentityCalls);
      expect(cacheWrites).not.toHaveBeenCalled();
      expect(refreshReads).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await shared.close();
    }
  },
);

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
        dependencyGroups: [
          {
            peerRunId: 'summary-peer',
            direction: 'downstream',
            gitMode: 'rebase_onto_peer',
            state: 'satisfied',
            dependentTaskCount: 0,
            runWideDependencyCount: 1,
          },
          {
            peerRunId: 'summary-peer',
            direction: 'upstream',
            gitMode: 'wait_only',
            state: 'upstream_failed',
            dependentTaskCount: 0,
            runWideDependencyCount: 1,
          },
          {
            peerRunId: 'summary-peer',
            direction: 'upstream',
            gitMode: 'wait_only',
            state: 'waiting',
            dependentTaskCount: 0,
            runWideDependencyCount: 1,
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
        dependencyGroups: [],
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
      shared.dependency('visible-dep', { dependentTaskId: 'visible-task' });
      const visible = await shared.board();
      expect(visible.json().crossCrew.dependencyGroups).toEqual([
        {
          peerRunId: 'summary-peer',
          direction: 'upstream',
          gitMode: 'wait_only',
          state: 'waiting',
          dependentTaskCount: 1,
          runWideDependencyCount: 0,
        },
      ]);
      expect(
        visible.json().crossCrew.dependencies.map(({ depId }: { depId: string }) => depId),
      ).toEqual(['visible-dep']);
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
    expect(summary.dependencyGroups).toEqual([
      {
        peerRunId: 'summary-peer',
        direction: 'upstream',
        gitMode: 'wait_only',
        state: 'waiting',
        dependentTaskCount: 0,
        runWideDependencyCount: 60,
      },
    ]);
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
