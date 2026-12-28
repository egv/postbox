import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubComment } from '../../src/adapters/github';
import { GitHubFailure } from '../../src/adapters/github';
import type { CrossCrewDependency, CrossCrewPact } from '../../src/domain/cross-crew';
import { PostboxError } from '../../src/domain/errors';
import type {
  SharedGitHubAdapter,
  SharedRunRecord,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { SharedGitHubProjector } from '../../src/services/shared-github';
import { canonicalCrewPayload } from '../../src/store/store';
import { hash, sharedHarness, tenant } from '../helpers/shared-026';

const heading = '### Cross-Crew Coordination';
const baseBody = '### Crew dashboard\n\nOriginal renderer output.\n';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) await close();
});

async function dashboardHarness(kind: 'memory' | 'sqlite') {
  const h = await sharedHarness(kind, { inProcess: true });
  cleanups.push(h.close);
  const now = h.clock.now().toISOString();
  const scope: SharedScopeRecord = {
    tenantId: tenant,
    scopeId: 'scope',
    revision: 1,
    integrationId: 'integration',
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool-a'],
    plannerPoolIds: ['pool-a'],
    requiredChecks: ['test'],
    maxConcurrent: 3,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    createdAt: now,
    updatedAt: now,
  };
  h.store.putSharedScope(scope);
  const seed = (runId: string, scopeId = 'scope', tenantId = tenant) => {
    if (!h.store.getTenant(tenantId))
      h.store.insertTenant({ id: tenantId, name: tenantId, createdAt: now });
    h.store.insertCrewRun({
      id: runId,
      tenantId,
      brief: 'PRIVATE_BRIEF',
      workingContext: { repoPath: '/private/worktree', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    const metadata: SharedRunRecord = {
      tenantId,
      scopeId,
      runId,
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
      projection: { parentIssueNumber: 1, tasks: {}, intents: [] },
    };
    h.store.putSharedRun(metadata);
    return metadata;
  };
  const run = seed('current-run');
  seed('peer_run');
  const pact = (pactId = 'pact_a', overrides: Partial<CrossCrewPact> = {}) =>
    ({
      pactId,
      tenantId: tenant,
      scopeId: 'scope',
      proposerRunId: run.runId,
      targetRunId: 'peer_run',
      kind: 'sequence',
      terms: { reason: 'PRIVATE_TERMS Bearer hidden', dependencies: [] },
      arbiterMode: 'hybrid',
      state: 'proposed',
      round: 1,
      expiresAt: '2099-01-01T00:00:00.000Z',
      createdAt: now,
      updatedAt: now,
      decidedBy: 'PRIVATE_DECIDER',
      ...overrides,
    }) as CrossCrewPact;
  const dependency = (
    depId = 'dep_a',
    overrides: Partial<CrossCrewDependency> = {},
  ): CrossCrewDependency => ({
    depId,
    tenantId: tenant,
    scopeId: 'scope',
    dependentRunId: run.runId,
    upstreamRunId: 'peer_run',
    gitMode: 'wait_only',
    state: 'waiting',
    createdAt: now,
    updatedAt: now,
    satisfiedBranch: 'PRIVATE_BRANCH',
    satisfiedSha: 'PRIVATE_SHA',
    ...overrides,
  });
  const metadata = () => h.store.getSharedRun(tenant, run.runId)!;
  const warnings = (values: unknown) =>
    h.store.putSharedRun({
      ...metadata(),
      crossCrewConflictWarnings: values,
    } as SharedRunRecord);
  const comments: GitHubComment[] = [];
  const calls: Array<{ method: 'POST' | 'PATCH'; body: string }> = [];
  const faults = { loseWrite: false };
  const github = {
    getIssue: vi.fn(async () => ({
      id: '30',
      number: 1,
      title: 'Parent',
      body: '',
      labels: ['crew'],
      state: 'open',
      pullRequest: false,
      appCreator: false,
    })),
    comments: vi.fn(async () => structuredClone(comments)),
    getComment: vi.fn(async (_scope: SharedScopeRecord, id: string) =>
      structuredClone(comments.find((c) => c.id === id)!),
    ),
    writeComment: vi.fn(
      async (
        _scope: SharedScopeRecord,
        _number: number,
        body: string,
        id?: string,
        authorize?: () => void,
      ) => {
        authorize?.();
        calls.push({ method: id ? 'PATCH' : 'POST', body });
        const comment = { id: id ?? String(500 + comments.length), body, appCreator: true };
        const index = comments.findIndex((c) => c.id === comment.id);
        if (index < 0) comments.push(comment);
        else comments[index] = comment;
        if (faults.loseWrite) {
          faults.loseWrite = false;
          throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
        }
        return structuredClone(comment);
      },
    ),
    parent: vi.fn(async () => ({ id: '30' })),
    relation: vi.fn(async () => ['31']),
  };
  const authorize = vi.fn(() => {});
  const render = vi.fn(() => baseBody);
  const projector = new SharedGitHubProjector(
    h.store,
    h.clock,
    github as unknown as SharedGitHubAdapter,
    tenant,
  );
  const reconcile = () => projector.reconcile(run.runId, authorize, render);
  const body = () => comments[0]!.body;
  const dashboard = () => metadata().projection!.intents.find((i) => i.kind === 'dashboard')!;
  const marker = `<!-- postbox:${tenant}:${run.runId}:dashboard -->`;
  return {
    ...h,
    run,
    seed,
    pact,
    dependency,
    metadata,
    warnings,
    comments,
    calls,
    faults,
    github,
    authorize,
    render,
    reconcile,
    body,
    dashboard,
    marker,
    now,
  };
}

describe.each(['memory', 'sqlite'] as const)('%s cross-crew dashboard projection', (kind) => {
  it.each([
    ['proposed', 'Proposed', 'waiting', 'Waiting'],
    ['countered', 'Countered', 'satisfied', 'Satisfied'],
    ['accepted', 'Accepted', 'upstream_failed', 'Upstream failed'],
  ] as const)(
    'projects %s pacts with their dependency state and escaped public metadata',
    async (pactState, pactLabel, depState, depLabel) => {
      const h = await dashboardHarness(kind);
      h.store.putCrossCrewPact(h.pact('pact_a', { state: pactState }));
      h.store.putCrossCrewDependency(
        h.dependency('dep_a', {
          state: depState,
          gitMode: 'rebase_onto_peer',
          upstreamRunId: h.run.runId,
          dependentRunId: 'peer_run',
        }),
      );
      await h.reconcile();
      expect(h.body()).toContain(heading);
      expect(h.body()).toContain(`Pact pact\\_a: ${pactLabel}`);
      expect(h.body()).toContain(`Dependency dep\\_a: ${depLabel}`);
      expect(h.body()).toContain('Downstream');
      expect(h.body()).toContain('rebase\\_onto\\_peer');
      expect(h.body()).toContain('peer\\_run');
      expect(h.body()).not.toContain('PRIVATE_');
      expect(h.body()).not.toContain('Bearer');
      expect(h.body().startsWith(h.marker + '\n' + baseBody)).toBe(true);
      expect(h.dashboard().payloadHash).toBe(hash(canonicalCrewPayload({ body: h.body() })));
      expect(h.render).toHaveBeenCalledTimes(2);
      expect(h.authorize).toHaveBeenCalled();
    },
  );

  it('preserves the exact existing output without eligible activity and performs no unchanged PATCH', async () => {
    const h = await dashboardHarness(kind);
    await h.reconcile();
    expect(h.body()).toBe(h.marker + '\n' + baseBody);
    await h.reconcile();
    expect(h.calls.map((c) => c.method)).toEqual(['POST']);
    expect(h.comments).toHaveLength(1);
  });

  it('replaces state changes and removes the section using fresh output, once per comment', async () => {
    const h = await dashboardHarness(kind);
    h.store.putCrossCrewPact(h.pact());
    h.store.putCrossCrewDependency(h.dependency());
    await h.reconcile();
    expect(h.body()).toContain('Proposed');
    expect(h.body()).toContain('Upstream');
    expect(h.body()).toContain('wait\\_only');
    h.store.putCrossCrewPact(h.pact('pact_a', { state: 'accepted' }));
    h.store.putCrossCrewDependency(h.dependency('dep_a', { state: 'satisfied' }));
    await h.reconcile();
    expect(h.body()).toContain('Accepted');
    expect(h.body()).toContain('Satisfied');
    expect(h.body()).not.toContain('Proposed');
    expect(h.body().split(heading)).toHaveLength(2);
    await h.reconcile();
    expect(h.calls.map((c) => c.method)).toEqual(['POST', 'PATCH']);
    h.store.putCrossCrewPact(h.pact('pact_a', { state: 'rejected' }));
    h.store.putCrossCrewDependency(h.dependency('dep_a', { state: 'cancelled' }));
    await h.reconcile();
    expect(h.body()).toBe(h.marker + '\n' + baseBody);
    expect(h.calls.map((c) => c.method)).toEqual(['POST', 'PATCH', 'PATCH']);
    expect(h.comments).toHaveLength(1);
    expect(h.dashboard().body).toBe(baseBody);
  });

  it('renders conflict-only activity and removes stale persisted and remote content', async () => {
    const h = await dashboardHarness(kind);
    h.warnings([{ peerRunId: 'peer_run', paths: ['src/@team/a_file.ts'], reportedAt: h.now }]);
    await h.reconcile();
    expect(h.body()).toContain(heading);
    expect(h.body()).toContain('Conflict warning');
    expect(h.body()).toContain('src/\\@team/a\\_file\\.ts');
    h.comments[0]!.body += '\nREMOTE_STALE\n' + heading;
    const run = h.metadata();
    run.projection!.intents.find((i) => i.kind === 'dashboard')!.body +=
      '\nPERSISTED_STALE\n' + heading;
    h.store.putSharedRun(run);
    h.warnings([]);
    await h.reconcile();
    expect(h.body()).toBe(h.marker + '\n' + baseBody);
    expect(h.comments).toHaveLength(1);
  });

  it('retains a persisted private-path-only conflict warning until it is cleared', async () => {
    const h = await dashboardHarness(kind);
    const paths = ['.env', '.ssh/id_rsa', '.aws/config', 'cert.pem'];
    h.warnings([{ peerRunId: 'peer_run', paths, reportedAt: h.now }]);
    expect(h.metadata()).toHaveProperty('crossCrewConflictWarnings', [
      { peerRunId: 'peer_run', paths, reportedAt: h.now },
    ]);
    await h.reconcile();
    expect(h.body()).toContain(heading);
    expect(h.body()).toContain('- Conflict warning: peer peer\\_run — paths withheld.');
    for (const path of paths) expect(h.body()).not.toContain(path);
    expect(h.body()).not.toContain('- Pact ');
    expect(h.body()).not.toContain('- Dependency ');
    await h.reconcile();
    expect(h.calls.map((call) => call.method)).toEqual(['POST']);
    h.warnings([]);
    await h.reconcile();
    expect(h.body()).toBe(h.marker + '\n' + baseBody);
    expect(h.calls.map((call) => call.method)).toEqual(['POST', 'PATCH']);
  });

  it('does not expose malformed, private, foreign tenant or foreign scope activity', async () => {
    const h = await dashboardHarness(kind);
    h.seed('foreign-scope-peer', 'other-scope');
    h.seed('foreign-tenant-peer', 'scope', 'shared:other');
    const peers = ['foreign-scope-peer', 'foreign-tenant-peer', 'absent-peer', h.run.runId];
    vi.spyOn(h.store, 'listCrossCrewPacts').mockReturnValue([
      h.pact('wrong-tenant', { tenantId: 'shared:other' }),
      h.pact('wrong-scope', { scopeId: 'other-scope' }),
      h.pact('secret-pact'),
      h.pact('invalid-pact', { state: 'bad' as CrossCrewPact['state'] }),
      ...peers.map((targetRunId, n) => h.pact(`foreign-${n}`, { targetRunId })),
    ]);
    vi.spyOn(h.store, 'listCrossCrewDependencies').mockReturnValue([
      h.dependency('wrong-tenant', { tenantId: 'shared:other' }),
      h.dependency('wrong-scope', { scopeId: 'other-scope' }),
      h.dependency('secret-dependency'),
      h.dependency('invalid-mode', { gitMode: 'bad' as CrossCrewDependency['gitMode'] }),
      ...peers.map((upstreamRunId, n) => h.dependency(`foreign-${n}`, { upstreamRunId })),
    ]);
    h.warnings([
      null,
      {
        peerRunId: 'peer_run',
        paths: ['.env', '.ssh/id_rsa', '/private/path', '../escape', 'secret.ts'],
        reportedAt: h.now,
      },
      { peerRunId: 'peer_run', paths: ['src/a.ts'], reportedAt: 'invalid' },
      ...peers.map((peerRunId) => ({ peerRunId, paths: ['src/foreign.ts'], reportedAt: h.now })),
    ]);
    await h.reconcile();
    expect(h.body()).toContain('- Conflict warning: peer peer\\_run — paths withheld.');
    expect(h.body().match(/^- Conflict warning:/gm)).toHaveLength(1);
    for (const privateValue of [
      ...peers.filter((peerRunId) => peerRunId !== h.run.runId),
      '.env',
      'id_rsa',
      '/private',
      '../escape',
      'secret',
      'src/foreign',
      '- Pact ',
      '- Dependency ',
    ])
      expect(h.body()).not.toContain(privateValue);
  });

  it('bounds rows and paths, reports omissions and stays deterministic without a PATCH', async () => {
    const h = await dashboardHarness(kind);
    const pacts = Array.from({ length: 8 }, (_, n) => h.pact(`pact-${n}`));
    const dependencies = Array.from({ length: 8 }, (_, n) => h.dependency(`dep-${n}`));
    const pactRead = vi.spyOn(h.store, 'listCrossCrewPacts').mockReturnValue([...pacts].reverse());
    const depRead = vi
      .spyOn(h.store, 'listCrossCrewDependencies')
      .mockReturnValue([...dependencies].reverse());
    const warnings = Array.from({ length: 8 }, (_, n) => ({
      peerRunId: 'peer_run',
      paths: Array.from({ length: 6 }, (_, p) => `src/${n}-${p}.ts`).reverse(),
      reportedAt: new Date(Date.parse(h.now) + n * 1000).toISOString(),
    }));
    h.warnings([...warnings].reverse());
    await h.reconcile();
    expect(h.body().match(/^- Pact /gm)).toHaveLength(5);
    expect(h.body().match(/^- Dependency /gm)).toHaveLength(5);
    expect(h.body().match(/^- Conflict warning:/gm)).toHaveLength(5);
    expect(h.body()).toMatch(/3 .*pacts.*omitted/i);
    expect(h.body()).toMatch(/3 .*dependencies.*omitted/i);
    expect(h.body()).toMatch(/3 .*conflict warnings.*omitted/i);
    expect(h.body()).toMatch(/3 .*paths.*omitted/i);
    expect(h.body()).not.toContain('src/0-3');
    expect(h.body().length).toBeLessThan(12_000);
    pactRead.mockReturnValue(pacts);
    depRead.mockReturnValue(dependencies);
    h.warnings(warnings);
    await h.reconcile();
    expect(h.calls.map((c) => c.method)).toEqual(['POST']);
  });

  it('refreshes coordination at both render calls around native relationship readback', async () => {
    const h = await dashboardHarness(kind);
    h.render
      .mockReturnValueOnce('Initial renderer output.')
      .mockReturnValue('Latest renderer output.');
    h.store.putCrossCrewPact(h.pact());
    const metadata = h.metadata();
    metadata.projection!.tasks.child = {
      substantial: true,
      marker: 'child',
      issueId: '31',
      issueNumber: 2,
    };
    metadata.projection!.intents.push({
      key: 'child',
      kind: 'child',
      taskId: 'child',
      marker: 'child',
      state: 'pending',
      generation: 0,
      retries: 0,
      desiredRevision: 0,
      payloadHash: hash(''),
    });
    h.store.putSharedRun(metadata);
    h.github.relation.mockImplementationOnce(async () => {
      expect(h.dashboard().body).toContain('Initial renderer output.');
      expect(h.dashboard().body).toContain(heading);
      expect(h.dashboard().body).toContain('Proposed');
      h.store.putCrossCrewPact(h.pact('pact_a', { state: 'accepted' }));
      return ['31'];
    });
    await h.reconcile();
    expect(h.github.relation).toHaveBeenCalledTimes(1);
    expect(h.body().startsWith(h.marker + '\nLatest renderer output.')).toBe(true);
    expect(h.body()).not.toContain('Initial renderer output.');
    expect(h.body()).toContain('Accepted');
    expect(h.body()).not.toContain('Proposed');
    expect(h.body().split(heading)).toHaveLength(2);
    expect(h.dashboard().payloadHash).toBe(hash(canonicalCrewPayload({ body: h.body() })));
  });

  it('retains the unknown create and adopts its marked comment before projecting changed state', async () => {
    const h = await dashboardHarness(kind);
    h.store.putCrossCrewPact(h.pact());
    h.faults.loseWrite = true;
    await h.reconcile();
    expect(h.dashboard().state).toBe('uncertain');
    h.store.putCrossCrewPact(h.pact('pact_a', { state: 'accepted' }));
    await h.reconcile();
    expect(h.calls.map((c) => c.method)).toEqual(['POST']);
    await h.reconcile();
    expect(h.calls.map((c) => c.method)).toEqual(['POST', 'PATCH']);
    expect(h.body()).toContain('Accepted');
    expect(h.body().split(heading)).toHaveLength(2);
    expect(h.comments).toHaveLength(1);
    expect(h.dashboard().state).toBe('confirmed');
  });

  it('keeps App ownership, authorization and generation fencing around dashboard updates', async () => {
    const h = await dashboardHarness(kind);
    h.store.putCrossCrewPact(h.pact());
    await h.reconcile();
    h.store.putCrossCrewPact(h.pact('pact_a', { state: 'accepted' }));
    h.github.getComment.mockImplementationOnce(async () => {
      const metadata = h.metadata();
      metadata.projection!.intents.find((i) => i.kind === 'dashboard')!.generation++;
      h.store.putSharedRun(metadata);
      return structuredClone(h.comments[0]!);
    });
    await expect(h.reconcile()).rejects.toMatchObject({ code: 'STALE_REVISION' });
    expect(h.calls).toHaveLength(1);
    h.comments[0]!.appCreator = false;
    await h.reconcile();
    expect(h.dashboard().state).toBe('blocked');
    expect(h.calls).toHaveLength(1);
    h.authorize.mockImplementation(() => {
      throw new PostboxError('FORBIDDEN', 'revoked');
    });
    await expect(h.reconcile()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.calls).toHaveLength(1);
  });
});
