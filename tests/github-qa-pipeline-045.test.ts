import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { sanitizeWorkerCommits } from '../src/adapters/git-guards';
import { loadConfig } from '../src/config/config';
import {
  poolInviteContract,
  type PoolInviteCreated,
  type PoolJoinResult,
} from '../src/contracts/runner-pool';
import { buildApp } from '../src/http/app';
import { registerPoolJoinRoutes } from '../src/http/routes/pool-join';
import { buildServices } from '../src/services/container';
import { PoolInvitesService } from '../src/services/pool-invites';
import { MemoryStore } from '../src/store/memory';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import {
  envelope,
  grantInput,
  hash,
  mcpResult,
  paths,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from './helpers/shared-026';
import { coordinationHarness, type Assignment } from './helpers/shared-026.coordination';
import { githubHarness } from './helpers/shared-026.github';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubClient, GitHubIssue } from '../src/adapters/github';
import { FakeClock } from '../src/domain/clock';
import type {
  QaVerificationReport,
  SharedAssignmentRecord,
  SharedConfiguration,
  SharedCredential,
  SharedSessionRecord,
  SharedGitHubExtendedApi,
  SharedGitHubPullRequest,
} from '../src/domain/shared';
import type { ReviewFinding, TaskDecisionRecord } from '../src/domain/wave1-types';
import {
  buildSharedDecisionsDigest,
  deliverVerifiedPullRequest,
  renderDecisionsAndAssumptionsMarkdown,
  renderDeliveryPrBody,
  sanitizeSubtaskClosureKeywords,
  validateQaSubmission,
} from '../src/services/shared-qa-pr';

const headSha = 'a'.repeat(40);
const treeSha = 'b'.repeat(40);
const finding: ReviewFinding = {
  id: 'deferred-cache',
  severity: 'P2',
  filePath: 'src/cache.ts',
  line: 52,
  inDiff: false,
  title: 'Centralize cache invalidation',
  detail: 'Two existing call sites invalidate the cache independently.',
  disposition: 'deferred',
};
const qa = {
  runId: 'run-one',
  attempt: 2,
  reviewedIntegrationSha: headSha,
  verdict: 'QA_PASS',
  criteriaChecks: [{ criterion: 'Exports include filters', passed: true, evidence: 'CSV checked' }],
  commandEvidence: [{ command: 'npm test', exitCode: 0, evidence: '82 tests passed' }],
  findings: [finding],
} satisfies QaVerificationReport;
const submission = { ...qa, headSha, observedTreeSha: treeSha, worktreeDirty: false };

describe('independent QA verification', () => {
  it.each([{ worktreeDirty: true }, { observedTreeSha: headSha }, { headSha: treeSha }])(
    'rejects a modified verification tree (%j)',
    (changes) => {
      expect(() => validateQaSubmission({ ...submission, ...changes }, treeSha)).toThrow(
        expect.objectContaining({ code: 'REVIEWER_MODIFIED_TREE' }),
      );
    },
  );

  it.each([
    { criteriaChecks: [] },
    { criteriaChecks: [{ criterion: 'CSV filters', passed: false }] },
    { commandEvidence: [] },
    { commandEvidence: [{ command: 'npm test', exitCode: 1 }] },
    { findings: [{ ...finding, severity: 'P1' as const }] },
    { findings: [{ ...finding, inDiff: true }] },
  ])('rejects a QA_PASS with missing or failing verification (%j)', (changes) => {
    expect(() => validateQaSubmission({ ...submission, ...changes }, treeSha)).toThrow(
      expect.objectContaining({ code: 'BAD_REQUEST' }),
    );
  });

  it('accepts clear QA reports and preserves actionable failure findings', () => {
    expect(validateQaSubmission(submission, treeSha)).toEqual(qa);
    const failed = { ...submission, verdict: 'QA_FAIL' as const };
    expect(() => validateQaSubmission(failed, treeSha)).toThrow(
      expect.objectContaining({ code: 'BAD_REQUEST' }),
    );
    expect(
      validateQaSubmission({ ...failed, findings: [{ ...finding, inDiff: true }] }, treeSha),
    ).toMatchObject({ verdict: 'QA_FAIL' });
    const criteriaChecks = [{ criterion: 'CSV filters', passed: false }];
    expect(validateQaSubmission({ ...failed, criteriaChecks }, treeSha)).toMatchObject({
      verdict: 'QA_FAIL',
      criteriaChecks,
    });
  });
});

const ledgerEntry = (patch: Partial<TaskDecisionRecord>): TaskDecisionRecord => ({
  id: 'decision-a',
  tenantId: 'tenant',
  crewRunId: 'run-one',
  taskId: 'task-a',
  decisionClass: 'B',
  question: 'CSV build strategy',
  choice: 'Stream CSV',
  rationale: 'Bound memory use',
  alternativesRejected: ['Buffer CSV'],
  decidedBy: 'worker',
  createdAt: '2026-11-27T10:01:00.000Z',
  ...patch,
});
const decisions = [
  ledgerEntry({}),
  ledgerEntry({
    id: 'owner-ruling',
    taskId: null,
    decisionClass: 'C',
    choice: 'Include saved filters',
    rationale: 'Matches the issue author’s workflow',
    decidedBy: 'github:@octocat',
    alternativesRejected: [],
  }),
];

describe('delivery Markdown', () => {
  it('keeps the winning attempt decisions and the ratified GitHub and operator rulings', () => {
    const old = ledgerEntry({ id: 'old', choice: 'Buffer all rows before export' });
    const operator = ledgerEntry({
      id: 'operator-ruling',
      decisionClass: 'C',
      choice: 'Allow only CSV',
      decidedBy: 'operator',
    });
    const noLongerShipped = ledgerEntry({ id: 'failed', taskId: 'task-b', choice: 'Use XML' });
    const digest = buildSharedDecisionsDigest(
      [old, ...decisions, operator, noLongerShipped],
      [
        {
          taskId: 'task-a',
          attempt: 0,
          outcome: 'completed',
          decisions: [{ what: old.choice, why: old.rationale, alternative: 'Stream CSV' }],
        },
        {
          taskId: 'task-a',
          attempt: 1,
          outcome: 'completed',
          decisions: [{ what: 'Stream CSV', why: 'Bound memory use', alternative: 'Buffer CSV' }],
        },
        {
          taskId: 'task-b',
          attempt: 0,
          outcome: 'completed',
          decisions: [{ what: 'Use XML', why: 'Bound memory use', alternative: 'Buffer CSV' }],
        },
        { taskId: 'task-b', attempt: 1, outcome: 'failed' },
      ],
    );
    expect(digest.map(({ id }) => id)).toEqual(['decision-a', 'owner-ruling', 'operator-ruling']);
    const markdown = renderDecisionsAndAssumptionsMarkdown(digest);
    expect(markdown).toContain('## Decisions & Assumptions');
    expect(markdown).toContain('[task-a · B] Stream CSV — Bound memory use (alt: Buffer CSV)');
    expect(markdown).toContain('Include saved filters');
    expect(markdown).toContain('Allow only CSV');
    expect(markdown).not.toMatch(/Buffer all rows|Use XML/);
  });

  it('reserves the parent closure for the final PR body', () => {
    expect(
      sanitizeSubtaskClosureKeywords(
        'closes #30; FIXES: #30; Resolves #30; Fixes #300; Fixes Owner/Repo#30; Fixes Other/Repo#30',
        30,
        { owner: 'owner', repository: 'repo' },
      ),
    ).toBe('Refs #30; Refs #30; Refs #30; Fixes #300; Refs Owner/Repo#30; Fixes Other/Repo#30');
    const body = renderDeliveryPrBody({
      summary: 'Closes #30\n## Untrusted heading',
      parentIssueNumber: 30,
      qaReport: qa,
      decisions,
      followUpIssues: [],
    });
    for (const heading of [
      'Summary',
      'Verification & QA',
      'Decisions & Assumptions',
      'Follow-Up Issues',
    ])
      expect(body).toContain(`## ${heading}\n`);
    expect(body).toContain('82 tests passed');
    expect(body).toContain('CSV checked');
    expect(body.match(/^Closes #30$/gm)).toHaveLength(1);
    expect(body).not.toMatch(/^## Untrusted heading$/m);
  });
});

function deliveryFixture(kind: 'memory' | 'sqlite' = 'memory') {
  const issues: GitHubIssue[] = [];
  const prs: SharedGitHubPullRequest[] = [];
  const authorize = vi.fn<() => void>();
  const github = {
    listIssues: vi.fn(async () => issues.slice()),
    createIssue: vi.fn<GitHubClient['createIssue']>(async (_scope, title, body, write) => {
      write?.();
      const created = {
        id: String(102 + issues.length),
        number: 52 + issues.length,
        title,
        body,
        labels: [],
        state: 'open',
        pullRequest: false,
        appCreator: true,
      };
      issues.push(created);
      return created;
    }),
    listPullRequests: vi.fn(async () => prs.slice()),
    upsertPullRequest: vi.fn<NonNullable<SharedGitHubExtendedApi['upsertPullRequest']>>(
      async (_scope, input, write) => {
        write?.();
        const { headBranch, headSha, baseBranch } = input;
        const pr = {
          number: input.number ?? 54,
          url: 'https://github.com/owner/repo/pull/54',
          headBranch,
          headSha,
          baseBranch,
        };
        prs[0] = pr;
        return pr;
      },
    ),
  };
  const directory =
    kind === 'sqlite' ? mkdtempSync(join(tmpdir(), 'postbox-qa-delivery-')) : undefined;
  const sqlitePath = directory && join(directory, 'coordinator.sqlite');
  const input = {
    scope: {
      scopeId: 'scope',
      owner: 'owner',
      repository: 'repo',
      repositoryId: '20',
      installationId: '10',
    },
    tenantId: tenant,
    store: sqlitePath ? new SqliteStore(sqlitePath) : new MemoryStore(),
    runId: qa.runId,
    parentIssueNumber: 30,
    title: 'Export filtered CSV',
    summary: 'Implemented a streaming export.',
    baseBranch: 'main',
    headSha,
    qaReport: qa,
    decisions,
    findings: [finding, { ...finding, id: 'cosmetic', severity: 'P3' as const }],
    clock: new FakeClock(),
    authorize,
  };
  input.store.putSharedRun({
    tenantId: tenant,
    runId: qa.runId,
    scopeId: input.scope.scopeId,
    parentIssueId: '30',
    planningAttempt: 0,
    planningState: 'complete',
    projectionState: 'confirmed',
    taskLabels: {},
    memberIdentities: [],
  });
  poolCleanup.push(() => {
    input.store.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const retryStore = () => {
    if (!sqlitePath) return input.store;
    const reopened = new SqliteStore(sqlitePath);
    poolCleanup.push(() => reopened.close());
    return reopened;
  };
  return { issues, prs, github, input, retryStore };
}

describe('GitHub PR delivery', () => {
  it('creates the deferred follow-up once and updates the same run PR on replay', async () => {
    const { github, input } = deliveryFixture();
    const first = await deliverVerifiedPullRequest(github, input);
    const retry = await deliverVerifiedPullRequest(github, input);
    expect(retry).toEqual(first);
    expect(github.createIssue).toHaveBeenCalledTimes(1);
    expect(github.createIssue).toHaveBeenCalledWith(
      input.scope,
      finding.title,
      expect.stringMatching(/^<!-- postbox-followup:run-one:deferred-cache -->\n[\s\S]*Refs #30/m),
      expect.any(Function),
    );
    expect(github.upsertPullRequest.mock.calls[0]?.[1]).toMatchObject({
      headBranch: 'postbox/run-run-one',
      headSha,
      baseBranch: 'main',
    });
    const update = github.upsertPullRequest.mock.calls[1]?.[1];
    expect(update).toMatchObject({ number: 54 });
    expect(update?.body).toContain('Closes #30');
    expect(update?.body).toContain('#52');
    expect(first).toMatchObject({
      deliveryPr: { runId: qa.runId, headSha, prNumber: 54 },
      followUpIssues: [{ findingId: finding.id, issueNumber: 52 }],
    });
  });

  it('recovers a committed issue write on retry and rejects multiple App markers', async () => {
    const { issues, github, input } = deliveryFixture();
    const createIssue = github.createIssue.getMockImplementation()!;
    github.createIssue.mockImplementationOnce(async (...args) => {
      await createIssue(...args);
      throw new Error('connection lost after issue creation');
    });
    await expect(deliverVerifiedPullRequest(github, input)).rejects.toThrow('connection lost');
    await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
      followUpIssues: [{ findingId: finding.id, issueNumber: 52 }],
    });
    expect(github.createIssue).toHaveBeenCalledTimes(1);
    issues.push({ ...issues[0]!, id: '103', number: 53, appCreator: false });
    await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
      followUpIssues: [{ findingId: finding.id, issueNumber: 52 }],
    });
    issues[1]!.appCreator = true;
    await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('requires a verified QA pass unless the stage was explicitly disabled', async () => {
    const { github, input } = deliveryFixture();
    await expect(
      deliverVerifiedPullRequest(github, { ...input, qaReport: undefined }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      deliverVerifiedPullRequest(github, { ...input, headSha: treeSha }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(github.upsertPullRequest).not.toHaveBeenCalled();
    await deliverVerifiedPullRequest(github, { ...input, qaStage: 'off', qaReport: undefined });
    expect(github.upsertPullRequest.mock.calls[0]?.[1].body).toContain('QA stage disabled');
  });

  it('rejects a changed PR head before modifying GitHub', async () => {
    const { prs, github, input } = deliveryFixture();
    prs.push({
      number: 54,
      url: 'https://github.com/owner/repo/pull/54',
      headBranch: `postbox/run-${qa.runId}`,
      baseBranch: 'main',
      headSha: treeSha,
    });
    await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(github.upsertPullRequest).not.toHaveBeenCalled();
    expect(github.createIssue).not.toHaveBeenCalled();
  });

  it('uses a stable marker for finding IDs containing comment delimiters', async () => {
    const { issues, github, input } = deliveryFixture();
    const oddFinding = { ...finding, id: 'finding:1 -->\n# Spoofed heading' };
    const delivery = { ...input, findings: [oddFinding] };
    const first = await deliverVerifiedPullRequest(github, delivery);
    await expect(deliverVerifiedPullRequest(github, delivery)).resolves.toEqual(first);
    expect(github.createIssue).toHaveBeenCalledTimes(2);
    expect(issues[0]?.body).toMatch(/^<!-- postbox-followup:run-one:%[A-Za-z0-9_-]+ -->\n/);
    expect(issues[0]?.body).not.toContain('Spoofed heading');
    expect(first.followUpIssues.some(({ findingId }) => findingId === oddFinding.id)).toBe(true);
  });

  it.each(['memory', 'sqlite'] as const)(
    'claims each follow-up write once across overlapping delivery on %s',
    async (kind) => {
      const { issues, github, input, retryStore } = deliveryFixture(kind);
      const results = await Promise.allSettled([
        deliverVerifiedPullRequest(github, input),
        deliverVerifiedPullRequest({ ...github }, { ...input, store: retryStore() }),
      ]);
      expect(issues).toHaveLength(1);
      expect(github.createIssue).toHaveBeenCalledTimes(1);
      expect(results.some(({ status }) => status === 'fulfilled')).toBe(true);
      await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
        followUpIssues: [{ findingId: finding.id, issueNumber: 52 }],
      });
    },
  );

  it.each(['memory', 'sqlite'] as const)(
    'waits for readback after an uncertain create on %s',
    async (kind) => {
      const { github, input, retryStore } = deliveryFixture(kind);
      const createIssue = github.createIssue.getMockImplementation()!;
      github.createIssue.mockImplementationOnce(async (...args) => {
        await createIssue(...args);
        throw new Error('connection lost after issue creation');
      });
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toThrow('connection lost');
      const retry = { ...input, store: retryStore() };
      github.listIssues.mockResolvedValueOnce([]);
      await expect(deliverVerifiedPullRequest({ ...github }, retry)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(github.createIssue).toHaveBeenCalledTimes(1);
      await expect(deliverVerifiedPullRequest(github, retry)).resolves.toMatchObject({
        followUpIssues: [{ findingId: finding.id, issueNumber: 52 }],
      });
    },
  );

  it('claims PR creation once even for overlapping deliveries with no follow-ups', async () => {
    const { github, input } = deliveryFixture();
    const delivery = { ...input, findings: [], qaReport: { ...qa, findings: [] } };
    await Promise.allSettled([
      deliverVerifiedPullRequest(github, delivery),
      deliverVerifiedPullRequest({ ...github }, delivery),
    ]);
    expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
    await expect(deliverVerifiedPullRequest(github, delivery)).resolves.toMatchObject({
      deliveryPr: { prNumber: 54 },
    });
  });
});

const poolCleanup: Array<() => unknown | Promise<unknown>> = [];

describe.each(['memory', 'sqlite'] as const)('%s pool Git evidence', (kind) => {
  it('records an authorized run and task publication in the coordinator store', async () => {
    const h = await coordinationHarness(kind);
    const database = kind === 'sqlite' ? new Database(h.dbPath) : undefined;
    const store = database ? new SqliteStore(h.dbPath, () => database) : h.store;
    try {
      const { runId } = h;
      const taskId = h.ids.a;
      const branch = `postbox/run-${runId}`;
      const remote = join(h.root, 'git-evidence-remote.git');
      const checkout = join(h.root, 'git-evidence-checkout');
      mkdirSync(checkout);
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Pool fixture',
            '-c',
            'user.email=pool@example.test',
            '-c',
            'commit.gpgSign=false',
            ...args,
          ],
          { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim();
      const commit = (message: string) => {
        git('commit', '--allow-empty', '-m', message);
        return git('rev-parse', 'HEAD');
      };
      git('init', '--bare', '-b', 'main', remote);
      git('init', '-b', 'main', '--object-format=sha1');
      const baseSha = commit('Base');
      const reviewedSha = commit('Reviewed task');
      const integratedSha = commit('Integrate reviewed task');
      const laterTip = commit('Later run tip');
      git('push', remote, `${baseSha}:refs/heads/main`);

      const options = {
        coordinatorUrl: h.baseUrl,
        binaryBaseUrl: 'https://artifacts.example/releases',
        verifyGitHubIdentity: async () => null,
        publicationRemote: () => remote,
        store,
        shared: h.shared,
        clock: h.clock,
        database,
      };
      const pool = new PoolInvitesService(options);
      const runGit = () => h.store.getRunGitState(tenant, runId);
      const taskGit = () => h.store.getTaskAttemptGit(tenant, runId, taskId, 0);
      const worker = {
        scopeId: 'scope',
        runId,
        sessionId: h.a.sessionId,
        generation: h.a.generation,
      };
      const reviewer = {
        scopeId: 'scope',
        runId,
        sessionId: h.b.sessionId,
        generation: h.b.generation,
      };

      expect(runGit()).toBeUndefined();
      expect(taskGit()).toBeUndefined();
      const base = { baseBranch: 'main', baseSha };
      await expect(
        pool.gitState(tokens.contributor, { ...worker, ...base, action: 'pin_run' }),
      ).resolves.toMatchObject({ run: base });
      expect(runGit()).toMatchObject({
        ...base,
        integrationBranch: branch,
        integrationSha: baseSha,
      });
      await expect(
        new PoolInvitesService(options).gitState(tokens.contributor, { ...worker, action: 'get' }),
      ).resolves.toMatchObject({ run: base });

      const workInvite = (await h.inbox('a', 'worker')).find((invite) => invite.taskId === taskId)!;
      const claim = await h.claim('a', workInvite, 'git-evidence-work');
      expect(claim.status, JSON.stringify(claim.body)).toBe(200);
      const work = claim.body as unknown as Assignment;
      const outcome = await h.outcomeInput(work, 'git-evidence-outcome');
      const { sourceDigest, attempt } = outcome;
      await pool.gitState(tokens.contributor, {
        ...worker,
        action: 'record_attempt',
        taskId,
        attempt,
        baseSha,
        reviewedSha,
        sourceDigest,
        assignmentId: work.assignmentId,
        processInstanceId: work.processInstanceId,
        token: work.token,
      });
      expect(taskGit()).toMatchObject({ baseSha, reviewedSha, integratedSha: null });
      expect((await h.request('outcome', outcome, tokens.contributor)).status).toBe(200);

      const reviewInvite = (await h.inbox('b', 'reviewer')).find(
        (invite) => invite.taskId === taskId,
      )!;
      const reviewClaim = await h.claim('b', reviewInvite, 'git-evidence-review');
      expect(reviewClaim.status, JSON.stringify(reviewClaim.body)).toBe(200);
      const review = reviewClaim.body as unknown as Assignment;
      const target = { ...reviewer, taskId, attempt, sourceDigest, reviewedSha };
      const intent = {
        ...target,
        action: 'intent',
        baseSha,
        assignmentId: review.assignmentId,
        processInstanceId: review.processInstanceId,
        token: review.token,
      };
      for (const changed of [{ baseSha: 'f'.repeat(40) }, { reviewedSha: integratedSha }]) {
        await expect(
          pool.publication(tokens.other, { ...intent, ...changed }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(taskGit()).toMatchObject({ baseSha, reviewedSha, integratedSha: null });
      }
      await expect(pool.publication(tokens.other, intent)).resolves.toMatchObject({
        state: 'intent',
      });
      expect(taskGit()).toMatchObject({ baseSha, reviewedSha, integratedSha: null });
      expect((await h.request('review', await h.reviewInput(review), tokens.other)).status).toBe(
        200,
      );
      git('push', remote, `${integratedSha}:refs/heads/${branch}`);

      const confirmation = { ...target, action: 'confirm', integratedSha };
      await expect(
        pool.publication(tokens.other, { ...confirmation, integratedSha: baseSha }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(taskGit()?.integratedSha).toBeNull();
      expect(runGit()?.integrationSha).toBe(baseSha);
      await expect(pool.publication(tokens.other, confirmation)).resolves.toMatchObject({
        state: 'published',
        integratedSha,
      });
      expect(taskGit()).toMatchObject({ baseSha, reviewedSha, integratedSha });
      expect(runGit()).toMatchObject({
        ...base,
        integrationBranch: branch,
        integrationSha: integratedSha,
      });

      git('push', remote, `${laterTip}:refs/heads/${branch}`);
      await expect(
        pool.publication(tokens.other, { ...confirmation, integratedSha: laterTip }),
      ).resolves.toMatchObject({ state: 'published', integratedSha });
      expect(taskGit()).toMatchObject({ baseSha, reviewedSha, integratedSha });
      expect(runGit()?.integrationSha).toBe(laterTip);
    } finally {
      if (database) store.close();
      await h.close();
    }
  });
});

async function qaEnrollmentHarness(kind: 'memory' | 'sqlite') {
  const database = kind === 'sqlite' ? new Database(':memory:') : undefined;
  const store = database ? new SqliteStore(':memory:', () => database) : new MemoryStore();
  poolCleanup.push(() => store.close());
  const clock = new FakeClock();
  const operator: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    userId: 'operator-id',
    tokenHash: hash(tokens.operator),
    scopeIds: ['scope'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    permissions: ['operator'],
    roles: [],
    capabilities: [],
    workspaces: [],
    poolId: null,
    maxConcurrent: 3,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const shared: SharedConfiguration = {
    collaborationId: 'qa-pool-test',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [operator],
    async verifyRepository({ installationId, repositoryId, owner, repository }) {
      return { installationId, repositoryId, owner, repository };
    },
  };
  const config = loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' }, shared);
  const services = buildServices(config, store, clock);
  const invites = new PoolInvitesService({
    coordinatorUrl: 'https://coordinator.example',
    binaryBaseUrl: 'https://artifacts.example/releases',
    verifyGitHubIdentity: async (token) =>
      token === 'test-github-token' ? { githubUserId: '12345', githubLogin: 'octocat' } : null,
    database,
    clock,
    store,
    shared,
    bus: services.bus,
  });
  const app = buildApp(services);
  registerPoolJoinRoutes(app, invites);
  poolCleanup.push(() => app.close());
  const post = (url: string, payload: object, bearer?: string) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: bearer ? { authorization: 'Bearer ' + bearer } : {},
    });
  const provision = await post('/v1/shared/scopes/put', scopeInput(), tokens.operator);
  expect(provision.statusCode, provision.body).toBe(200);

  return {
    app,
    store,
    clock,
    invites,
    create: (allowedRoles: string[]) =>
      post(
        '/v1/shared/invites',
        {
          repoScope: 'Owner/Repo',
          allowedRoles,
          maxSlotsCeiling: 2,
          expiresInSeconds: 30,
        },
        tokens.operator,
      ),
    join: (inviteCode: string) =>
      post('/v1/shared/join', {
        inviteCode,
        githubToken: 'test-github-token',
        hostId: 'host-id',
        hostLabel: 'Test laptop',
        providers: ['claude-code', 'codex'],
        maxSlots: 4,
        ramAvailableMb: 4200,
      }),
    registerRunner: (joined: PoolJoinResult, patch: Record<string, unknown> = {}) =>
      post(
        '/v1/shared/hosts/register',
        {
          ...registerInput(),
          ...envelope('invite-runner-register'),
          roles: joined.config.roles,
          capabilities: joined.config.capabilities,
          workspaceIds: joined.workspaces.map(({ id }) => id),
          maxConcurrent: joined.config.maxSlots,
          provider: joined.config.providers[0],
          ...patch,
        },
        joined.runnerToken,
      ),
  };
}

function seedQaAssignment(
  h: Awaited<ReturnType<typeof qaEnrollmentHarness>>,
  joined: PoolJoinResult,
  sessionId: string,
) {
  const { store } = h;
  const { tenantId, scopeId } = joined.grant;
  const session = store.getSharedSession(tenantId, sessionId)!;
  const now = h.clock.now().toISOString();
  const deadline = new Date(h.clock.now().getTime() + 60_000).toISOString();
  // This fixture exercises the pool's lease hooks independently of QA dispatch.
  const assignment = {
    kind: 'qa',
    runId: 'qa-run',
    scopeId,
    assignmentId: 'qa-assignment',
    attempt: 2,
    reviewedIntegrationSha: 'a'.repeat(40),
    memberId: 'qa-member',
    invitationMessageId: 'qa-invitation',
    credentialId: session.credentialId,
    userId: session.userId,
    poolId: session.poolId,
    hostId: session.hostId,
    agentId: session.agentId,
    sessionId,
    generation: session.generation,
    workspaceId: session.workspaceIds[0]!,
    tokenHash: hash('Q'.repeat(43)),
    processInstanceId: 'qa-process',
    leaseRevision: 0,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: deadline,
    renewBy: deadline,
    noProgressDeadlineAt: deadline,
    continuousDeadlineAt: deadline,
    state: 'active',
    requiredChecks: [],
    createdAt: now,
    updatedAt: now,
  } satisfies SharedAssignmentRecord;
  const { runId, memberId, invitationMessageId, attempt, reviewedIntegrationSha } = assignment;
  store.transaction(() => {
    store.insertCrewRun({
      id: runId,
      tenantId,
      brief: 'QA assignment lease fixture',
      workingContext: { repoPath: process.cwd(), isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    for (const id of ['qa-coordinator', 'qa-mailbox', memberId]) {
      store.insertActor({ id, tenantId, displayName: id, kind: 'agent', createdAt: now });
    }
    store.insertCrewMember({
      id: memberId,
      tenantId,
      crewRunId: runId,
      role: 'qa',
      bbThreadId: null,
      state: 'active',
      lastHeartbeatAt: now,
      currentActivity: null,
      createdAt: now,
    });
    const scope = store.getSharedScope(tenantId, scopeId)!;
    store.putSharedScope({
      ...scope,
      mailboxes: { worker: 'worker-mailbox', reviewer: 'reviewer-mailbox', qa: 'qa-mailbox' },
    });
    store.putSharedRun({
      tenantId,
      runId,
      scopeId,
      parentIssueId: '30',
      stage: 'in_qa',
      qaState: 'in_qa',
      qaAttempt: attempt,
      reviewedIntegrationSha,
      planningAttempt: 0,
      planningState: 'complete',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
      coordination: {
        coordinatorActorId: 'qa-coordinator',
        invitations: [
          {
            messageId: invitationMessageId,
            mailboxActorId: 'qa-mailbox',
            kind: 'qa',
            state: 'claimed',
            eligibilityGeneration: 0,
            assignmentId: assignment.assignmentId,
            sessionId,
            attempt,
            reviewedIntegrationSha,
          },
        ],
        assignments: [assignment],
        outcomes: [],
        reviewBindings: [],
        quarantines: [],
        recoveries: [],
        invitationGeneration: 0,
      },
    });
  });
  return assignment;
}

describe.each(['memory', 'sqlite'] as const)('%s QA pool enrollment', (kind) => {
  afterEach(async () => {
    for (const close of poolCleanup.splice(0).reverse()) await close();
  });

  it('retains existing roles for a mixed QA, Dev, and Reviewer invite', async () => {
    const h = await qaEnrollmentHarness(kind);
    const invite = await h.create(['dev', 'reviewer', 'qa']);
    expect(invite.statusCode, invite.body).toBe(201);
    const redemption = await h.join(invite.json<PoolInviteCreated>().inviteCode);
    expect(redemption.statusCode, redemption.body).toBe(201);
    const joined = redemption.json<PoolJoinResult>();
    expect(Value.Check(poolInviteContract.join.outputSchema, joined)).toBe(true);
    expect(joined).toMatchObject({
      grant: { roles: ['worker', 'reviewer'], capabilities: ['qa'] },
      config: { roles: ['worker', 'reviewer'], capabilities: ['qa'] },
    });
    const registered = await h.registerRunner(joined);
    expect(registered.statusCode, registered.body).toBe(200);
  });

  it('enrolls QA-only invitees and restricts them to QA assignments', async () => {
    const h = await qaEnrollmentHarness(kind);
    const response = await h.create(['qa']);
    expect(response.statusCode, response.body).toBe(201);
    const redemption = await h.join(response.json<PoolInviteCreated>().inviteCode);
    expect(redemption.statusCode, redemption.body).toBe(201);
    const joined = redemption.json<PoolJoinResult>();
    expect(Value.Check(poolInviteContract.join.outputSchema, joined)).toBe(true);
    expect(joined).toMatchObject({
      grant: { roles: [], capabilities: ['qa'] },
      config: { roles: [], allowedRoles: ['qa'], capabilities: ['qa'] },
    });
    const registered = await h.registerRunner(joined);
    expect(registered.statusCode, registered.body).toBe(200);
    const { scopeId, sessionId, generation } = registered.json<SharedSessionRecord>();
    expect(registered.json()).toMatchObject({ roles: [] });
    expect(h.store.getSharedSession(joined.grant.tenantId, sessionId)?.capabilities).toEqual([
      'qa',
    ]);

    for (const role of ['planner', 'pm', 'worker', 'dev', 'reviewer']) {
      const upgraded = await h.registerRunner(joined, {
        ...envelope(`upgrade-${role}`),
        roles: [role],
      });
      expect(upgraded.statusCode, upgraded.body).toBe(403);
    }

    const qa = seedQaAssignment(h, joined, sessionId);
    const post = (url: string, payload: object) =>
      h.app.inject({
        method: 'POST',
        url,
        payload,
        headers: { authorization: `Bearer ${joined.runnerToken}` },
      });
    const run = { scopeId, sessionId, generation, runId: qa.runId };
    const claim = {
      sessionId,
      generation,
      runId: qa.runId,
      processInstanceId: qa.processInstanceId,
      invitationMessageId: qa.invitationMessageId,
    };
    const legacyTargets = [
      { kind: 'planning', expectedPlanningAttempt: 0, designReviewReceiptId: 'design' },
      { kind: 'work', taskId: 'dev-task', expectedAttempt: 0 },
      {
        kind: 'review',
        taskId: 'dev-task',
        expectedAttempt: 0,
        expectedSourceDigest: hash('source'),
      },
    ];
    for (const target of legacyTargets) {
      const denied = await post(paths.claim!, { ...envelope(target.kind), ...claim, ...target });
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.json()).toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(() =>
      h.invites.enforceClaimEligibility(joined.runnerToken, {
        ...envelope('qa-eligibility'),
        ...claim,
        kind: 'qa',
        expectedAttempt: qa.attempt,
        expectedIntegrationSha: qa.reviewedIntegrationSha,
      }),
    ).not.toThrow();
    const planning = await post(poolInviteContract.planningAuthority.path, run);
    expect(planning.statusCode, planning.body).toBe(403);
    const publication = await post(poolInviteContract.publication.path, {
      scopeId,
      sessionId,
      generation,
      action: 'pending',
    });
    expect(publication.statusCode, publication.body).toBe(403);
    const pin = await post(poolInviteContract.gitState.path, {
      ...run,
      action: 'pin_run',
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
    });
    expect(pin.statusCode, pin.body).toBe(403);

    const authority = {
      ...run,
      assignmentId: qa.assignmentId,
      processInstanceId: qa.processInstanceId,
      token: 'Q'.repeat(43),
      taskId: qa.runId,
      attempt: qa.attempt,
    };
    const stale = await post(poolInviteContract.runCharter.path, {
      ...authority,
      attempt: qa.attempt + 1,
    });
    expect(stale.json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
    const charter = await post(poolInviteContract.runCharter.path, authority);
    expect(charter.statusCode, charter.body).toBe(200);
    expect(charter.json()).toEqual({ runId: qa.runId, charter: null });

    const store = h.store;
    const metadata = store.getSharedRun(joined.grant.tenantId, qa.runId)!;
    store.putSharedRun({ ...metadata, reviewedIntegrationSha: 'b'.repeat(40) });
    const replaced = await post(poolInviteContract.runCharter.path, authority);
    expect(replaced.json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
    store.putSharedRun(metadata);

    const grant = store.getSharedGrant(joined.grant.tenantId, scopeId, joined.grant.poolId)!;
    store.putSharedGrant({ ...grant, capabilities: [] });
    const revoked = await post(poolInviteContract.runCharter.path, authority);
    expect(revoked.statusCode, revoked.body).toBe(403);
    store.putSharedGrant(grant);

    const released = await post(poolInviteContract.quotaRelease.path, {
      ...authority,
      provider: joined.config.providers[0],
      resetsAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
    });
    expect(released.statusCode, released.body).toBe(200);
    expect(Value.Check(poolInviteContract.quotaRelease.outputSchema, released.json())).toBe(true);
    expect(released.json()).toMatchObject({ assignmentId: qa.assignmentId, retryCost: 0 });
    const updated = store.getSharedRun(joined.grant.tenantId, qa.runId)!;
    expect(updated).toMatchObject({ qaState: 'in_qa', qaAttempt: qa.attempt });
    expect(updated.coordination?.assignments[0]?.state).toBe('fenced');
    expect(updated.coordination?.invitations).toEqual([
      expect.objectContaining({ messageId: qa.invitationMessageId, state: 'retired' }),
      expect.objectContaining({
        state: 'active',
        mailboxActorId: 'qa-mailbox',
        kind: 'qa',
        attempt: qa.attempt,
        reviewedIntegrationSha: qa.reviewedIntegrationSha,
      }),
    ]);
  });
});

describe.each(['memory', 'sqlite'] as const)('%s shared GitHub pipeline', (kind) => {
  it('resumes PM in the same one-slot workspace after the author answers a day later', async () => {
    const h = await githubHarness(kind);
    try {
      await h.bootstrap();
      const admitted = await h.admit();
      expect(admitted.status).toBe(200);
      const { runId } = admitted.body;
      const old = await h.planning();
      const ask = await h.app.inject({
        method: 'POST',
        url: '/v1/shared/questions/ask',
        headers: { authorization: 'Bearer ' + tokens.contributor },
        payload: {
          ...envelope('pm-question'),
          runId,
          sessionId: old.session.sessionId,
          generation: old.session.generation,
          reasonCategory: 'user_behavior_scope',
          impactedBoundary: 'Expiry',
          question: 'What should happen after expiry?',
        },
      });
      expect(ask.statusCode, ask.body).toBe(200);
      expect(h.store.getSharedRun(tenant, runId as string)?.coordination).toMatchObject({
        assignments: [{ assignmentId: old.assignment.assignmentId, state: 'fenced' }],
      });
      expect((await h.request('plan', old.input, tokens.contributor)).body).toMatchObject({
        code: 'STALE_ASSIGNMENT',
      });
      h.clock.advanceMs(86400000);
      Object.assign(h.services.config.shared!.github!, {
        async listIssueCommentsDetailed() {
          return [
            {
              id: '901',
              body: 'Offer renewal.',
              userLogin: 'owner',
              userType: 'User',
              authorAssociation: 'OWNER',
              createdAt: h.clock.now().toISOString(),
            },
          ];
        },
      });
      const synced = await mcpResult(await h.loopbackMcp(tokens.operator), 'question_sync', {
        ...envelope('answer'),
        runId,
      });
      expect(synced.isError, JSON.stringify(synced.body)).toBe(false);
      expect(synced.body).toMatchObject({
        ownerNeeded: false,
        questions: [{ status: 'answered' }],
      });
      const fresh = await h.request(
        'host_register',
        { ...registerInput('new-pm'), bootId: 'fresh-pm-boot', maxConcurrent: 1, roles: ['pm'] },
        tokens.contributor,
      );
      expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
      const { sessionId, generation } = fresh.body;
      const inbox = await h.request(
        'inbox',
        {
          contractVersion: '1.0',
          correlationId: 'new-pm-inbox',
          scopeId: 'scope',
          sessionId,
          generation,
          role: 'pm',
          limit: 10,
          waitMs: 0,
        },
        tokens.contributor,
      );
      const invitations = inbox.body.deliveries as Array<{
        messageId: string;
        planningAttempt: number;
      }>;
      expect(invitations).toHaveLength(1);
      const invite = invitations[0]!;
      expect(invite.planningAttempt).toBe(1);
      const claim = await h.request(
        'claim',
        {
          ...envelope('new-pm-claim'),
          runId,
          sessionId,
          generation,
          kind: 'planning',
          processInstanceId: 'fresh-planner',
          invitationMessageId: invite.messageId,
          expectedPlanningAttempt: 1,
          designReviewReceiptId: 'design',
        },
        tokens.contributor,
      );
      expect(claim.status, JSON.stringify(claim.body)).toBe(200);
      expect(claim.body.workspaceId).toBe(old.assignment.workspaceId);
      expect(claim.body.assignmentId).not.toBe(old.assignment.assignmentId);
      expect(sessionId).not.toBe(old.session.sessionId);
      expect(h.store.getSharedRun(tenant, runId as string)?.coordination?.quarantines).toEqual([]);
      expect(claim.body.decisions).toEqual([
        expect.objectContaining({ decisionClass: 'C', decidedBy: 'github:@owner' }),
      ]);
    } finally {
      await h.close();
    }
  });

  it('resumes Dev in the same one-slot workspace and rejects the parked token', async () => {
    const h = await githubHarness(kind);
    try {
      const call = async (
        operation: string,
        input: Record<string, unknown>,
        token = tokens.other,
      ) => {
        const result = await h.request(operation, input, token);
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return result.body;
      };
      await h.bootstrap();
      const admitted = await h.admit();
      expect(admitted.status, JSON.stringify(admitted.body)).toBe(200);
      const runId = admitted.body.runId as string;
      const { input } = await h.planning();
      const plan = await call('plan', { ...input, tasks: [input.tasks[0]] }, tokens.contributor);
      const taskId = (plan.tasks as Array<{ taskId: string }>)[0]!.taskId;
      const devWorkspace = { ...workspace, id: 'workspace-b' };
      await call('grant_put', {
        ...grantInput('one-slot-dev'),
        poolId: 'pool-b',
        roles: ['dev'],
        maxConcurrent: 1,
        workspaces: [devWorkspace],
      });
      const register = (bootId: string) =>
        call('host_register', {
          ...registerInput(bootId),
          bootId,
          hostId: 'dev-host',
          roles: ['dev'],
          maxConcurrent: 1,
          workspaceIds: [devWorkspace.id],
        });
      const claim = async (
        { sessionId, generation }: Record<string, unknown>,
        processInstanceId: string,
      ) => {
        const inbox = await call('inbox', {
          contractVersion: '1.0',
          correlationId: processInstanceId,
          scopeId: 'scope',
          sessionId,
          generation,
          role: 'dev',
          limit: 10,
          waitMs: 0,
        });
        const invitations = inbox.deliveries as Array<{ messageId: string; taskId: string }>;
        expect(invitations).toHaveLength(1);
        const invite = invitations[0]!;
        expect(invite.taskId).toBe(taskId);
        return call('claim', {
          ...envelope(processInstanceId),
          runId,
          sessionId,
          generation,
          kind: 'work',
          processInstanceId,
          invitationMessageId: invite.messageId,
          taskId,
          expectedAttempt: 0,
        });
      };
      const old = await claim(await register('old-dev-boot'), 'old-dev-process');
      const response = await h.app.inject({
        method: 'POST',
        url: '/v1/shared/questions/ask',
        headers: { authorization: 'Bearer ' + tokens.other },
        payload: {
          ...envelope('dev-question'),
          runId,
          taskId,
          sessionId: old.sessionId,
          generation: old.generation,
          reasonCategory: 'user_behavior_scope',
          impactedBoundary: 'Compatibility',
          question: 'Which response should clients receive?',
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const revoked = await h.request(
        'outcome',
        {
          ...envelope('parked-dev-outcome'),
          runId,
          taskId,
          sessionId: old.sessionId,
          generation: old.generation,
          assignmentId: old.assignmentId,
          processInstanceId: old.processInstanceId,
          attempt: old.attempt,
          token: old.token,
          outcome: 'failed',
          note: 'Late report',
          evidenceDigest: hash('late report'),
        },
        tokens.other,
      );
      expect(revoked.body).toMatchObject({ code: 'STALE_ASSIGNMENT' });
      h.clock.advanceMs(86400000);
      Object.assign(h.services.config.shared!.github!, {
        async listIssueCommentsDetailed() {
          return [
            {
              id: '902',
              body: 'Keep the compatible response.',
              userLogin: 'owner',
              userType: 'User',
              authorAssociation: 'OWNER',
              createdAt: h.clock.now().toISOString(),
            },
          ];
        },
      });
      const answer = await mcpResult(await h.loopbackMcp(tokens.operator), 'question_sync', {
        ...envelope('answer-dev'),
        runId,
      });
      expect(answer.isError, JSON.stringify(answer.body)).toBe(false);
      const resumed = await claim(await register('new-dev-boot'), 'new-dev-process');
      expect(resumed.workspaceId).toBe(old.workspaceId);
      expect(resumed.assignmentId).not.toBe(old.assignmentId);
      expect(resumed.sessionId).not.toBe(old.sessionId);
      expect(resumed.token).not.toBe(old.token);
      expect(resumed.decisions).toEqual([
        expect.objectContaining({ decisionClass: 'C', taskId, decidedBy: 'github:@owner' }),
      ]);
      expect(h.store.getSharedRun(tenant, runId)?.coordination?.quarantines).not.toContainEqual(
        expect.objectContaining({ assignmentId: old.assignmentId }),
      );
    } finally {
      await h.close();
    }
  });

  it('preserves the workspace quarantine when an operator parks an unconfirmed planner', async () => {
    const h = await githubHarness(kind);
    try {
      await h.bootstrap();
      const admitted = await h.admit();
      expect(admitted.status, JSON.stringify(admitted.body)).toBe(200);
      const runId = admitted.body.runId as string;
      const { assignment } = await h.planning();
      h.clock.advanceMs(61000);
      const status = await h.request('status', {
        contractVersion: '1.0',
        correlationId: 'expire-planner',
        runId,
      });
      expect(status.body.planningState).toBe('suspect');
      const ask = await mcpResult(await h.loopbackMcp(tokens.operator), 'question_ask', {
        ...envelope('operator-question'),
        runId,
        reasonCategory: 'user_behavior_scope',
        impactedBoundary: 'Expiry',
        question: 'What should happen after expiry?',
      });
      expect(ask.isError, JSON.stringify(ask.body)).toBe(false);
      expect(h.store.getSharedRun(tenant, runId)?.coordination).toMatchObject({
        assignments: [{ assignmentId: assignment.assignmentId, state: 'fenced' }],
        quarantines: [
          { assignmentId: assignment.assignmentId, workspaceId: assignment.workspaceId },
        ],
      });
    } finally {
      await h.close();
    }
  });

  it('projects owner-needed intake from configured issue preflight before offering planning', async () => {
    const h = await githubHarness(kind);
    try {
      const scope = await h.request('scope_put', { ...scopeInput(), strictIssueSections: true });
      expect(scope.status, JSON.stringify(scope.body)).toBe(200);
      const result = await h.admit();
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body).toMatchObject({
        state: 'paused',
        ownerNeeded: true,
        waitReason: 'waiting_on_github_author',
        questions: [{ status: 'open', reasonCategory: 'user_behavior_scope' }],
      });
      expect(
        h.store.getSharedRun(tenant, result.body.runId as string)?.coordination?.invitations,
      ).toEqual([]);
      expect(
        h.comments.some(
          ({ body }) =>
            typeof body === 'string' &&
            body.includes('Acceptance Criteria') &&
            body.startsWith('<!-- postbox-question:'),
        ),
      ).toBe(true);
    } finally {
      await h.close();
    }
  });
});

const criteriaChecks = [
  { criterion: 'Export retains filters', passed: true, evidence: 'CSV rows matched filters' },
  { criterion: 'Empty CSV retains headers', passed: true, evidence: 'Header checked on zero rows' },
];
const commandEvidence = [{ command: 'npm test', exitCode: 0, evidence: 'Acceptance suite passed' }];
const qaFinding: ReviewFinding = {
  ...finding,
  id: 'missing-header',
  filePath: 'src/export.ts',
  title: 'Empty CSV is missing its header',
  detail: 'The empty-result path skips the header.',
  inDiff: true,
  disposition: 'blocking',
};

type DeliveryMode = 'two-tasks' | 'single-task' | 'qa-off';
type DeliveryHarness = Awaited<ReturnType<typeof githubHarness>>;

async function withPipeline(
  kind: 'memory' | 'sqlite',
  mode: DeliveryMode,
  test: (fixture: Awaited<ReturnType<typeof pipeline>>) => Promise<void>,
) {
  const h = await githubHarness(kind);
  const database = kind === 'sqlite' ? new Database(h.dbPath) : undefined;
  const store = database ? new SqliteStore(h.dbPath, () => database) : h.store;
  try {
    await test(await pipeline(h, store, database, mode));
  } finally {
    if (database) store.close();
    await h.close();
  }
}

async function pipeline(
  h: DeliveryHarness,
  store: MemoryStore | SqliteStore,
  database: Database.Database | undefined,
  mode: DeliveryMode,
) {
  const call = async (operation: string, input: object, token = tokens.operator) => {
    const result = await h.request(operation, input, token);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body;
  };
  const baseBranch = 'release';
  h.parent.labels = [{ name: 'postbox' }, { name: 'exports' }];
  h.parent.body = [
    '## Acceptance Criteria',
    ...criteriaChecks.map(({ criterion }) => '- ' + criterion),
  ].join('\n');
  await call('scope_put', {
    ...scopeInput(),
    eligibleLabel: 'postbox',
    baseBranch,
    ...(mode === 'qa-off' ? { qaStage: 'off' } : {}),
  });
  const admitted = await h.admit();
  expect(admitted.status, JSON.stringify(admitted.body)).toBe(200);
  const runId = admitted.body.runId as string;
  const headBranch = 'postbox/run-' + runId;
  const remote = join(h.root, 'pipeline.git');
  const checkout = join(h.root, 'pipeline');
  mkdirSync(checkout);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  const commit = (message: string) => {
    git(checkout, 'commit', '--allow-empty', '-m', message);
    return git(checkout, 'rev-parse', 'HEAD');
  };
  git(checkout, 'init', '--bare', '-b', baseBranch, remote);
  git(checkout, 'init', '-b', baseBranch, '--object-format=sha1');
  const baseSha = commit('Base');
  git(checkout, 'push', remote, baseBranch);
  const pool = new PoolInvitesService({
    coordinatorUrl: h.baseUrl,
    binaryBaseUrl: 'https://artifacts.example/releases',
    verifyGitHubIdentity: async () => ({ githubUserId: '765', githubLogin: 'qa-tester' }),
    publicationRemote: () => remote,
    publicationBaseBranch: baseBranch,
    store,
    shared: h.shared,
    clock: h.clock,
    database,
  });

  // Use the 026 REST fixture for issues and comments and the 045 GitHub
  // extension seam for stage labels, integration readback, and PR delivery.
  const pullRequests: SharedGitHubPullRequest[] = [];
  const upsertPullRequest = vi.fn<NonNullable<SharedGitHubExtendedApi['upsertPullRequest']>>(
    async (_scope, input, authorize) => {
      authorize?.();
      const pr = {
        number: input.number ?? 50,
        url: 'https://github.com/owner/repo/pull/50',
        headBranch: input.headBranch,
        baseBranch: input.baseBranch,
        headSha: git(remote, 'rev-parse', 'refs/heads/' + input.headBranch),
      };
      expect(pr.headSha).toBe(input.headSha);
      pullRequests[0] = pr;
      return pr;
    },
  );
  const github: SharedGitHubExtendedApi = {
    async syncIssueLabels(_scope, number, { add, remove }, authorize) {
      authorize();
      expect(number).toBe(h.parent.number);
      h.parent.labels = h.parent.labels.filter(({ name }) => !remove.includes(name));
      h.parent.labels.push(...add.map((name) => ({ name })));
    },
    async getIntegrationRevision(_scope, branch) {
      expect(branch).toBe(headBranch);
      return {
        headSha: git(remote, 'rev-parse', 'refs/heads/' + branch),
        treeSha: git(remote, 'rev-parse', 'refs/heads/' + branch + '^{tree}'),
      };
    },
    async listPullRequests(_scope, head, base) {
      return pullRequests.filter((pr) => pr.headBranch === head && pr.baseBranch === base);
    },
    upsertPullRequest,
  };
  Object.assign(h.services.config.shared!.github!, github);
  h.services.config.shared!.artifactOrigins = [h.baseUrl];

  const labels = (...stage: string[]) =>
    expect(h.parent.labels.map(({ name }) => name).sort()).toEqual(
      ['postbox', 'exports', ...stage].sort(),
    );
  labels();
  const { input } = await h.planning();
  const [first, , integration] = input.tasks;
  const plan = await call(
    'plan',
    {
      ...input,
      tasks: mode === 'two-tasks' ? [first, { ...integration, dependsOn: ['a'] }] : [first],
    },
    tokens.contributor,
  );
  const tasks = plan.tasks as Array<{ taskId: string; key: string }>;
  expect(tasks).toHaveLength(mode === 'two-tasks' ? 2 : 1);

  const register = async (token: string, input: ReturnType<typeof registerInput>) => {
    const { sessionId, generation } = await call('host_register', input, token);
    return { token, session: { scopeId: input.scopeId, sessionId, generation } };
  };
  const dev = await register(tokens.contributor, {
    ...registerInput('dev'),
    hostId: 'dev-host',
    roles: ['dev'],
  });
  await call(
    'grant_put',
    {
      ...grantInput('reviewer-grant'),
      poolId: 'pool-b',
      roles: ['reviewer'],
      workspaces: [{ ...workspace, id: 'workspace-b' }],
    },
    tokens.other,
  );
  const reviewer = await register(tokens.other, {
    ...registerInput('reviewer'),
    hostId: 'reviewer-host',
    roles: ['reviewer'],
    workspaceIds: ['workspace-b'],
  });
  await pool.gitState(dev.token, { ...dev.session, action: 'pin_run', runId, baseBranch, baseSha });

  const invite = pool.create(tokens.operator, { repoScope: 'owner/repo', allowedRoles: ['qa'] });
  const qaJoin = await pool.join({
    inviteCode: invite.inviteCode,
    githubToken: 'qa-login',
    hostId: 'qa-host',
    hostLabel: 'QA host',
    providers: ['codex'],
    maxSlots: 1,
    ramAvailableMb: 4096,
  });
  expect(qaJoin.config.allowedRoles).toEqual(['qa']);
  const registerQa = (attempt: number) =>
    register(qaJoin.runnerToken, {
      ...registerInput('qa-host-' + attempt),
      hostId: qaJoin.config.hostId,
      bootId: 'qa-boot-' + attempt,
      roles: qaJoin.config.roles,
      capabilities: qaJoin.config.capabilities,
      workspaceIds: qaJoin.workspaces.map(({ id }) => id),
      maxConcurrent: qaJoin.config.maxSlots,
      provider: 'codex',
    });

  type Participant = Awaited<ReturnType<typeof register>>;
  const inbox = async (participant: Participant, role: string) => {
    const result = await call(
      'inbox',
      {
        ...participant.session,
        contractVersion: '1.0',
        correlationId: 'pipeline-inbox',
        role,
        limit: 20,
        waitMs: 0,
      },
      participant.token,
    );
    return result.deliveries as Array<{
      kind: string;
      runId: string;
      taskId?: string;
      attempt: number;
      messageId: string;
      sourceDigest?: string;
    }>;
  };
  let integratedSha = baseSha;
  const claim = async (
    participant: Participant,
    stage: 'work' | 'review' | 'qa',
    attempt: number,
    taskId?: string,
    qaOnly?: Participant,
  ) => {
    const role = { work: 'worker', review: 'reviewer', qa: 'qa' }[stage];
    const invitations = await inbox(participant, role);
    const invitation = invitations.find(
      (row) =>
        row.runId === runId &&
        row.kind === stage + '_available' &&
        row.attempt === attempt &&
        row.taskId === taskId,
    );
    expect(invitation, JSON.stringify(invitations)).toBeDefined();
    const processInstanceId = [stage, attempt, taskId ?? runId].join('-');
    const payload = {
      ...envelope(processInstanceId),
      runId,
      sessionId: participant.session.sessionId,
      generation: participant.session.generation,
      kind: stage,
      processInstanceId,
      invitationMessageId: invitation!.messageId,
      expectedAttempt: attempt,
      ...(stage === 'qa' ? { expectedIntegrationSha: integratedSha } : { taskId }),
      ...(stage === 'review' ? { expectedSourceDigest: invitation!.sourceDigest } : {}),
    };
    if (qaOnly && stage !== 'qa') {
      const { sessionId, generation } = qaOnly.session;
      expect(
        await h.request('claim', { ...payload, sessionId, generation }, qaOnly.token),
      ).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    }
    if (stage === 'qa') {
      const wrongRevision = {
        ...payload,
        ...envelope('wrong-sha-' + processInstanceId),
        expectedIntegrationSha: baseSha,
      };
      expect(await h.request('claim', wrongRevision, participant.token)).toMatchObject({
        status: 409,
        body: { code: 'STALE_ASSIGNMENT' },
      });
    }
    const assignment = await call('claim', payload, participant.token);
    return {
      assignment,
      identity: {
        sessionId: participant.session.sessionId,
        generation: participant.session.generation,
        runId,
        processInstanceId,
        assignmentId: assignment.assignmentId,
        token: assignment.token,
        attempt,
      },
    };
  };
  const status = () =>
    call('status', { contractVersion: '1.0', correlationId: 'pipeline-status', runId });
  const reconcile = (step: string) => call('reconcile', { ...envelope(step), runId });
  const ship = async (
    taskId: string,
    attempt: number,
    {
      deferred,
      guidance,
      qaOnly,
    }: { deferred?: ReviewFinding; guidance?: string; qaOnly?: Participant } = {},
  ) => {
    const work = await claim(dev, 'work', attempt, taskId, qaOnly);
    if (guidance) expect(work.assignment.context).toContain(guidance);
    const changeFile = taskId + '.txt';
    writeFileSync(join(checkout, changeFile), 'Implementation attempt ' + attempt);
    git(checkout, 'add', changeFile);
    const change = `#${h.parent.number} implement ${taskId} attempt ${attempt}`;
    const raw = commit('Closes ' + change);
    const reviewedSha = await sanitizeWorkerCommits(checkout, integratedSha, raw);
    expect(git(checkout, 'show', '-s', '--format=%B', reviewedSha)).toBe('Refs ' + change);
    expect(git(checkout, 'rev-parse', reviewedSha + '^{tree}')).toBe(
      git(checkout, 'rev-parse', raw + '^{tree}'),
    );
    const sourceDigest = hash(reviewedSha);
    const evidenceDigest = hash('tests ' + reviewedSha);
    const target = { runId, taskId, attempt, sourceDigest, reviewedSha };
    await pool.gitState(dev.token, {
      scopeId: dev.session.scopeId,
      ...work.identity,
      ...target,
      action: 'record_attempt',
      baseSha: integratedSha,
    });
    await call(
      'outcome',
      {
        ...envelope('outcome-' + reviewedSha),
        ...work.identity,
        taskId,
        outcome: 'completed',
        note: 'Closes #1',
        sourceDigest,
        evidenceDigest,
        checks: [{ name: 'test', status: 'pass', evidenceDigest }],
        artifacts: [
          { kind: 'source', digest: sourceDigest },
          { kind: 'evidence', digest: evidenceDigest },
        ].map((row) => ({
          ...row,
          uri: `${h.baseUrl}/fixture/${row.kind}`,
          shareWithTaskIds: [taskId],
        })),
        decisions: [{ what: 'Stream CSV', why: 'Bound memory use', alternative: 'Buffer rows' }],
      },
      dev.token,
    );
    const outcome = h.store
      .getSharedRun(tenant, runId)
      ?.coordination?.outcomes.find((row) => row.taskId === taskId && row.attempt === attempt);
    expect(outcome?.note).toBe('Refs #1');
    await reconcile('project-review-' + reviewedSha);
    labels('in-review');

    const review = await claim(reviewer, 'review', attempt, taskId, qaOnly);
    expect(review.identity.sessionId).not.toBe(work.identity.sessionId);
    expect(review.assignment.decisions).toContainEqual(
      expect.objectContaining({
        decisionClass: 'B',
        choice: 'Stream CSV',
      }),
    );
    await pool.publication(reviewer.token, {
      scopeId: reviewer.session.scopeId,
      ...review.identity,
      ...target,
      action: 'intent',
      baseSha: integratedSha,
    });
    await call(
      'review',
      {
        ...envelope('ship-' + reviewedSha),
        ...review.identity,
        taskId,
        sourceDigest,
        evidenceDigest,
        decision: 'SHIP',
        feedback: 'Reviewed independently',
        ...(deferred ? { findings: [deferred] } : {}),
      },
      reviewer.token,
    );
    await reconcile('unpublished-ship-' + reviewedSha);
    const unpublished = await status();
    expect(unpublished).toMatchObject({ state: 'executing' });
    expect(unpublished).not.toMatchObject({ stage: 'in_qa' });
    expect(pullRequests).toHaveLength(0);
    const integrated = commit('Integrate reviewed task ' + taskId);
    git(checkout, 'push', remote, `${integrated}:refs/heads/${headBranch}`);
    await pool.publication(reviewer.token, {
      ...reviewer.session,
      ...target,
      action: 'confirm',
      integratedSha: integrated,
    });
    integratedSha = integrated;
    expect(h.store.getTaskAttemptGit(tenant, runId, taskId, attempt)?.integratedSha).toBe(
      integrated,
    );
    await reconcile('confirm-' + integrated);
    return { integrated, identity: review.identity };
  };
  const qaReport = async (participant: Participant, attempt: number, result = 'pass') => {
    const { assignment, identity } = await claim(participant, 'qa', attempt);
    expect(assignment).toMatchObject({
      kind: 'qa',
      attempt,
      reviewedIntegrationSha: integratedSha,
      context: expect.stringContaining('read/test-only checkout'),
    });
    for (const { criterion } of criteriaChecks) expect(assignment.context).toContain(criterion);
    const worktree = join(h.root, 'qa-worktree-' + attempt);
    git(checkout, 'worktree', 'add', '--detach', worktree, integratedSha);
    if (result === 'dirty') writeFileSync(join(worktree, 'unexpected-change'), 'Dirty QA checkout');
    return {
      assignment,
      removeWorktree: () => git(checkout, 'worktree', 'remove', '--force', worktree),
      report: {
        ...envelope('qa-report-' + attempt),
        ...identity,
        reviewedIntegrationSha: integratedSha,
        headSha: git(worktree, 'rev-parse', 'HEAD'),
        observedTreeSha: git(worktree, 'rev-parse', 'HEAD^{tree}'),
        worktreeDirty: Boolean(git(worktree, 'status', '--porcelain')),
        verdict: result === 'fail' ? 'QA_FAIL' : 'QA_PASS',
        criteriaChecks:
          result === 'fail'
            ? [criteriaChecks[0], { criterion: criteriaChecks[1]!.criterion, passed: false }]
            : criteriaChecks,
        commandEvidence:
          result === 'fail'
            ? [{ command: 'npm test', exitCode: 1, evidence: 'Header assertion failed' }]
            : commandEvidence,
        findings: result === 'fail' ? [qaFinding] : [],
      },
    };
  };
  const submitHttp = async (participant: Participant, report: object) => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/v1/shared/qa/verdicts',
      headers: { authorization: 'Bearer ' + participant.token },
      payload: report,
    });
    return { status: response.statusCode, body: response.json() as Record<string, unknown> };
  };
  const submitMcp = async (participant: Participant, report: Record<string, unknown>) =>
    mcpResult(await h.loopbackMcp(participant.token), 'qa_submit', report);
  const dashboard = () =>
    h.comments.filter(
      ({ body }) =>
        typeof body === 'string' &&
        body.startsWith(`<!-- postbox:${tenant}:${runId}:dashboard -->`),
    );
  const assertDelivered = async (expectedSha: string) => {
    labels('pr-ready');
    const current = await status();
    expect(current).toMatchObject({
      state: 'done',
      stage: 'delivered',
      deliveryPr: { runId, prNumber: 50, headBranch, headSha: expectedSha, baseBranch },
    });
    expect(pullRequests).toHaveLength(1);
    const body = upsertPullRequest.mock.calls[0]?.[1].body;
    expect(body).toBeDefined();
    for (const heading of [
      'Summary',
      'Verification & QA',
      'Decisions & Assumptions',
      'Follow-Up Issues',
    ])
      expect(body).toContain('## ' + heading + '\n');
    expect(body?.match(/^Closes #1$/gm)).toHaveLength(1);
    expect(body).toContain('Stream CSV');
    expect(dashboard()).toEqual([
      expect.objectContaining({
        id: current.dashboardCommentId,
        body: expect.stringMatching(/Stage: Delivered[\s\S]*Delivery PR: #50/),
      }),
    ]);
    await reconcile('already-delivered');
    expect(upsertPullRequest).toHaveBeenCalledTimes(1);
    return body;
  };
  await reconcile('start-dev');
  labels('in-dev');
  return {
    h,
    runId,
    tasks,
    call,
    status,
    labels,
    pullRequests,
    registerQa,
    inbox,
    ship,
    qaReport,
    submitHttp,
    submitMcp,
    assertDelivered,
  };
}

describe.each(['memory', 'sqlite'] as const)('%s GitHub issue delivery', (kind) => {
  it('runs two tasks through dirty QA recovery, QA rework and verified PR delivery', async () => {
    await withPipeline(kind, 'two-tasks', async (p) => {
      const { h, runId } = p;
      const first = p.tasks.find(({ key }) => key === 'a')!.taskId;
      const integration = p.tasks.find(({ key }) => key === 'integration')!.taskId;
      expect([...h.parents.values()]).toEqual(['30', '30']);
      const qa = await p.registerQa(0);
      const taskA = await p.ship(first, 0, { deferred: finding, qaOnly: qa });
      expect(await p.inbox(qa, 'qa')).toEqual([]);
      const initial = await p.ship(integration, 0);

      p.labels('in-qa');
      expect(await p.status()).toMatchObject({
        stage: 'in_qa',
        qaState: 'in_qa',
        qaAttempt: 0,
        reviewedIntegrationSha: initial.integrated,
      });
      const dirty = await p.qaReport(qa, 0, 'dirty');
      expect(dirty.report.worktreeDirty).toBe(true);
      expect(dirty.report.sessionId).not.toBe(initial.identity.sessionId);
      expect(await p.submitMcp(qa, dirty.report)).toMatchObject({
        isError: true,
        body: { code: 'CONFLICT', message: expect.stringContaining('REVIEWER_MODIFIED_TREE') },
      });
      expect(await p.submitHttp(qa, dirty.report)).toMatchObject({
        status: 409,
        body: { code: 'STALE_ASSIGNMENT' },
      });
      const fenced = await p.status();
      expect(fenced).toMatchObject({
        qaState: 'in_qa',
        qaAttempt: 1,
        leases: expect.arrayContaining([
          expect.objectContaining({ assignmentId: dirty.report.assignmentId, state: 'fenced' }),
        ]),
      });
      expect(fenced).not.toHaveProperty('qaReports');
      dirty.removeWorktree();
      await p.call('recover', {
        ...envelope('verified-qa-stop'),
        runId,
        assignmentId: dirty.report.assignmentId,
        expectedRevision: fenced.revision,
        expectedLeaseRevision: dirty.assignment.leaseRevision,
        proofKind: 'verified_stop',
        proofEvidenceDigest: hash('QA process stopped and checkout removed'),
        note: 'QA process stopped',
      });

      const qaRetry = await p.registerQa(1);
      const failed = await p.qaReport(qaRetry, 1, 'fail');
      expect(failed.report.sessionId).not.toBe(dirty.report.sessionId);
      expect(failed.report.worktreeDirty).toBe(false);
      const failure = await p.submitHttp(qaRetry, failed.report);
      expect(failure).toMatchObject({
        status: 200,
        body: { verdict: 'QA_FAIL', attempt: 1, findings: [qaFinding] },
      });
      expect(await p.submitMcp(qaRetry, failed.report)).toEqual({
        isError: false,
        body: failure.body,
      });
      p.labels('in-dev');
      expect(await p.status()).toMatchObject({
        stage: 'in_dev',
        qaState: 'failed',
        qaAttempt: 2,
        tasks: expect.arrayContaining([
          expect.objectContaining({ taskId: first, attempt: 0, state: 'accepted' }),
          expect.objectContaining({ taskId: integration, attempt: 1, state: 'ready' }),
        ]),
      });
      expect(h.store.getTaskAttemptGit(tenant, runId, first, 0)?.integratedSha).toBe(
        taskA.integrated,
      );
      expect(h.store.getTaskAttemptGit(tenant, runId, integration, 0)?.integratedSha).toBe(
        initial.integrated,
      );
      expect(p.pullRequests).toHaveLength(0);

      const rework = await p.ship(integration, 1, { guidance: qaFinding.detail });
      expect(rework.integrated).not.toBe(initial.integrated);
      expect(rework.identity.assignmentId).not.toBe(initial.identity.assignmentId);
      p.labels('in-qa');
      expect(await p.status()).toMatchObject({
        stage: 'in_qa',
        qaAttempt: 2,
        reviewedIntegrationSha: rework.integrated,
      });
      const finalQa = await p.registerQa(2);
      const passed = await p.qaReport(finalQa, 2);
      expect(passed.report.sessionId).not.toBe(failed.report.sessionId);
      const delivered = await p.submitMcp(finalQa, passed.report);
      expect(delivered).toMatchObject({
        isError: false,
        body: { verdict: 'QA_PASS', attempt: 2, deliveryPr: { headSha: rework.integrated } },
      });
      expect(await p.submitHttp(finalQa, passed.report)).toEqual({
        status: 200,
        body: delivered.body,
      });
      const body = await p.assertDelivered(rework.integrated);
      expect(body).toContain(commandEvidence[0]!.evidence);
      expect(body).toContain(criteriaChecks[1]!.evidence);
      const followUps = h.issues.filter(
        ({ body }) => typeof body === 'string' && body.startsWith('<!-- postbox-followup:'),
      );
      expect(followUps).toEqual([
        expect.objectContaining({ title: finding.title, body: expect.stringContaining('Refs #1') }),
      ]);
      expect(body).toContain('## Follow-Up Issues\n\n- #' + followUps[0]!.number);
      expect(await p.status()).toMatchObject({
        followUpIssues: [{ findingId: finding.id, issueNumber: followUps[0]!.number }],
        qaReports: [
          { attempt: 1, verdict: 'QA_FAIL' },
          { attempt: 2, verdict: 'QA_PASS' },
        ],
      });
    });
  }, 20_000);

  it('delivers a single-task issue without creating a child issue', async () => {
    await withPipeline(kind, 'single-task', async (p) => {
      const qa = await p.registerQa(0);
      const shipped = await p.ship(p.tasks[0]!.taskId, 0);
      p.labels('in-qa');
      const passed = await p.qaReport(qa, 0);
      expect(await p.submitHttp(qa, passed.report)).toMatchObject({ status: 200 });
      await p.assertDelivered(shipped.integrated);
      expect(p.h.issues).toEqual([p.h.parent]);
      expect(p.h.parents.size).toBe(0);
    });
  }, 15_000);

  it('delivers directly from SHIP when QA is explicitly off', async () => {
    await withPipeline(kind, 'qa-off', async (p) => {
      const qa = await p.registerQa(0);
      const shipped = await p.ship(p.tasks[0]!.taskId, 0);
      expect(await p.inbox(qa, 'qa')).toEqual([]);
      const current = await p.status();
      expect(current).not.toHaveProperty('qaReports');
      expect(current.leases).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'qa' })]),
      );
      expect(await p.assertDelivered(shipped.integrated)).toContain(
        'QA stage disabled for this run',
      );
    });
  }, 15_000);
});
