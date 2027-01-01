import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as ed25519Sign } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolveCommittedTreeSha } from '../src/adapters/candidate-preservation';
import {
  computeInputsDigest,
  computeProfileDigest,
  type ApprovedProfileManifest,
} from '../src/adapters/verification-profiles';
import { parseSharedInput } from '../src/contracts/shared';
import { newId } from '../src/domain/ids';
import { deriveEffectiveVerificationPolicy } from '../src/domain/placement-rules';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedVerificationGrant,
  type SharedVerificationJobGeneration,
  type SharedVerificationJobRecord,
  type VerificationCheckResult,
} from '../src/domain/shared';
import { FakeProjectResolver } from '../src/services/project-resolver';
import {
  SHARED_REPO_PATHS_ENV,
  buildVerificationAttestationPayload,
  computeVerificationEvidenceDigest,
  computeVerificationReprobeReceiptDigest,
} from '../src/services/shared';
import { FakeSpawner } from '../src/services/spawner';
import { FakeThreadResolver } from '../src/services/thread-resolver';
import { canonicalCrewPayload } from '../src/store/store';
import { FakeWaker } from './helpers';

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
import {
  GitHubFailure,
  GitHubPullRequestCreateConflict,
  type GitHubClient,
  type GitHubIssue,
} from '../src/adapters/github';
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
    listPullRequests: vi.fn<NonNullable<SharedGitHubExtendedApi['listPullRequests']>>(async () =>
      prs.slice(),
    ),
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
  const restartStore = () => {
    if (sqlitePath) {
      input.store.close();
      input.store = new SqliteStore(sqlitePath);
    }
    return input.store;
  };
  return { issues, prs, github, input, retryStore, restartStore };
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
      input.clock.advanceMs(180_000);
      github.listIssues.mockResolvedValueOnce([]);
      await expect(deliverVerifiedPullRequest(github, retry)).rejects.toMatchObject({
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

  describe.each(['memory', 'sqlite'] as const)('PR create recovery on %s', (kind) => {
    const prClaim = `pull-request:postbox/run-${qa.runId}`;
    const remotePr = {
      number: 54,
      url: 'https://github.com/owner/repo/pull/54',
      headBranch: `postbox/run-${qa.runId}`,
      baseBranch: 'main',
      headSha,
    };
    const fixture = () => {
      const current = deliveryFixture(kind);
      const input = { ...current.input, findings: [], qaReport: { ...qa, findings: [] } };
      const run = () => input.store.getSharedRun(tenant, input.runId)!;
      const metadata = () => run().deliveryWriteClaimMetadata?.[prClaim];
      return { ...current, input, run, metadata };
    };
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const transientFailure: NonNullable<SharedGitHubExtendedApi['upsertPullRequest']> = async (
      _scope,
      _pr,
      authorize,
    ) => {
      authorize?.();
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    };

    it('retains attempt metadata and verified cleanup after closing and reopening the store', async () => {
      const { github, input, restartStore } = deliveryFixture(kind);
      const delivery = { ...input, findings: [], qaReport: { ...qa, findings: [] } };
      github.upsertPullRequest.mockImplementationOnce(transientFailure);
      await expect(deliverVerifiedPullRequest(github, delivery)).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
      });
      const persisted = delivery.store.getSharedRun(tenant, input.runId)!;
      const retry = { ...delivery, store: restartStore() };
      expect(retry.store.getSharedRun(tenant, input.runId)).toEqual(persisted);
      await expect(deliverVerifiedPullRequest(github, retry)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      input.clock.advanceMs(60_000);
      await deliverVerifiedPullRequest(github, retry);
      const verified = retry.store.getSharedRun(tenant, input.runId)!;
      expect(verified.deliveryWriteClaimMetadata?.[prClaim]).toMatchObject({
        attempts: 2,
        claimedAt: input.clock.now().toISOString(),
        verifiedAt: input.clock.now().toISOString(),
      });
      expect(verified.deliveryWriteClaims).not.toContain(prClaim);
      const restored = { ...delivery, store: restartStore() };
      expect(restored.store.getSharedRun(tenant, input.runId)).toEqual(verified);
      github.listPullRequests.mockResolvedValueOnce([]);
      input.clock.advanceMs(60_000);
      await expect(deliverVerifiedPullRequest(github, restored)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(2);
    });

    it('persists a transient failure and retries only after the full settle window', async () => {
      const { github, input, run, metadata, retryStore } = fixture();
      const firstTimestamp = input.clock.now().toISOString();
      github.upsertPullRequest.mockImplementationOnce(transientFailure);
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
      });
      expect(run().deliveryWriteClaims).toContain(prClaim);
      expect(metadata()).toMatchObject({ attempts: 1, claimedAt: firstTimestamp });
      expect(metadata()?.verifiedAt).toBeUndefined();
      const retry = { ...input, store: retryStore() };
      expect(retry.store.getSharedRun(tenant, input.runId)?.deliveryWriteClaimMetadata).toEqual(
        run().deliveryWriteClaimMetadata,
      );

      await expect(deliverVerifiedPullRequest(github, retry)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      input.clock.advanceMs(59_999);
      await expect(deliverVerifiedPullRequest(github, retry)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      expect(metadata()).toMatchObject({ attempts: 1, claimedAt: firstTimestamp });

      input.clock.advanceMs(1);
      await expect(deliverVerifiedPullRequest(github, retry)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54, headSha },
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(2);
      expect(github.upsertPullRequest.mock.calls.every(([, pr]) => !pr.number)).toBe(true);
      expect(run().deliveryWriteClaims).not.toContain(prClaim);
      expect(metadata()).toMatchObject({
        attempts: 2,
        claimedAt: input.clock.now().toISOString(),
        verifiedAt: input.clock.now().toISOString(),
      });
    });

    it('adopts a remotely committed create after temporarily empty readback', async () => {
      const { github, input, run, metadata, retryStore } = fixture();
      const create = github.upsertPullRequest.getMockImplementation()!;
      github.upsertPullRequest.mockImplementationOnce(async (...args) => {
        await create(...args);
        throw new Error('response lost after remote PR commit');
      });
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toThrow('response lost');
      const retry = { ...input, store: retryStore() };
      github.listPullRequests.mockResolvedValueOnce([]);
      await expect(deliverVerifiedPullRequest(github, retry)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      input.clock.advanceMs(60_000);
      await expect(deliverVerifiedPullRequest(github, retry)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54 },
      });
      expect(github.upsertPullRequest.mock.calls.map(([, pr]) => pr.number)).toEqual([
        undefined,
        54,
      ]);
      expect(metadata()).toMatchObject({
        attempts: 1,
        verifiedAt: input.clock.now().toISOString(),
      });
      expect(run().deliveryWriteClaims).not.toContain(prClaim);
    });

    it('initializes a legacy PR claim once and preserves unrelated follow-up claims', async () => {
      const { github, input, run, metadata, retryStore } = fixture();
      const followUpClaim = `<!-- postbox-followup:${qa.runId}:${finding.id} -->`;
      input.store.putSharedRun({ ...run(), deliveryWriteClaims: [prClaim, followUpClaim] });
      const initializedAt = input.clock.now().toISOString();
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(metadata()).toMatchObject({ attempts: 1, claimedAt: initializedAt });
      const retry = { ...input, store: retryStore() };
      input.clock.advanceMs(30_000);
      await expect(deliverVerifiedPullRequest(github, retry)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(metadata()).toMatchObject({ attempts: 1, claimedAt: initializedAt });
      expect(run().deliveryWriteClaimMetadata?.[followUpClaim]).toBeUndefined();
      expect(github.upsertPullRequest).not.toHaveBeenCalled();

      input.clock.advanceMs(30_000);
      await expect(deliverVerifiedPullRequest(github, retry)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54 },
      });
      expect(metadata()?.attempts).toBe(2);
      expect(run().deliveryWriteClaims).toEqual([followUpClaim]);
    });

    it('requires successful empty readback before reserving a recovery attempt', async () => {
      const { github, input, metadata } = fixture();
      github.upsertPullRequest.mockImplementationOnce(transientFailure);
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
      });
      const retained = metadata();
      input.clock.advanceMs(60_000);
      github.listPullRequests.mockRejectedValueOnce(
        new GitHubFailure('EXTERNAL_UNAVAILABLE', false),
      );
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      expect(metadata()).toEqual(retained);
      await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54 },
      });
      expect(metadata()?.attempts).toBe(2);
    });

    it('does not recover using an empty readback started before the settle window elapsed', async () => {
      const { github, input, metadata } = fixture();
      github.upsertPullRequest.mockImplementationOnce(transientFailure);
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
      });
      input.clock.advanceMs(30_000);
      const started = deferred<void>();
      const finish = deferred<SharedGitHubPullRequest[]>();
      github.listPullRequests.mockImplementationOnce(async () => {
        started.resolve();
        return finish.promise;
      });
      const pending = deliverVerifiedPullRequest(github, input);
      const rejected = expect(pending).rejects.toMatchObject({ code: 'UNCERTAIN' });
      await started.promise;
      input.clock.advanceMs(30_000);
      finish.resolve([]);
      await rejected;
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      expect(metadata()?.attempts).toBe(1);
      await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54 },
      });
      expect(metadata()?.attempts).toBe(2);
    });

    it.each(['initial', 'recovery'] as const)(
      'prevents concurrent POSTs while an %s create remains in flight past its settle window',
      async (phase) => {
        const { github, input, retryStore, metadata } = fixture();
        if (phase === 'recovery') {
          github.upsertPullRequest.mockImplementationOnce(transientFailure);
          await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
            code: 'EXTERNAL_UNAVAILABLE',
          });
          input.clock.advanceMs(60_000);
        }
        const started = deferred<void>();
        const finish = deferred<void>();
        const create = github.upsertPullRequest.getMockImplementation()!;
        github.upsertPullRequest.mockImplementationOnce(async (...args) => {
          args[2]?.();
          started.resolve();
          await finish.promise;
          return create(...args);
        });
        const pending = deliverVerifiedPullRequest(github, input);
        await started.promise;
        const attempts = phase === 'initial' ? 1 : 2;
        input.clock.advanceMs(60_000);
        await expect(
          deliverVerifiedPullRequest(github, { ...input, store: retryStore() }),
        ).rejects.toMatchObject({ code: 'UNCERTAIN' });
        expect(github.upsertPullRequest).toHaveBeenCalledTimes(attempts);
        expect(metadata()?.attempts).toBe(attempts);
        finish.resolve();
        await expect(pending).resolves.toMatchObject({ deliveryPr: { prNumber: 54 } });
      },
    );

    it.each(['initial', 'recovery'] as const)(
      'fences an old empty readback after another %s claim was reserved',
      async (phase) => {
        const { github, input, retryStore, metadata } = fixture();
        if (phase === 'recovery') {
          github.upsertPullRequest.mockImplementationOnce(transientFailure);
          await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
            code: 'EXTERNAL_UNAVAILABLE',
          });
          input.clock.advanceMs(60_000);
        }
        const readStarted = deferred<void>();
        const emptyReadback = deferred<SharedGitHubPullRequest[]>();
        github.listPullRequests.mockImplementationOnce(async () => {
          readStarted.resolve();
          return emptyReadback.promise;
        });
        const delayed = deliverVerifiedPullRequest(github, input);
        const rejected = expect(delayed).rejects.toMatchObject({ code: 'UNCERTAIN' });
        await readStarted.promise;
        github.upsertPullRequest.mockImplementationOnce(transientFailure);
        await expect(
          deliverVerifiedPullRequest(github, { ...input, store: retryStore() }),
        ).rejects.toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
        input.clock.advanceMs(60_000);
        emptyReadback.resolve([]);
        await rejected;
        const attempts = phase === 'initial' ? 1 : 2;
        expect(github.upsertPullRequest).toHaveBeenCalledTimes(attempts);
        expect(metadata()?.attempts).toBe(attempts);
        await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
          deliveryPr: { prNumber: 54 },
        });
        expect(metadata()?.attempts).toBe(attempts + 1);
      },
    );

    it('retains a verified claim tombstone after cleanup so stale readbacks cannot recreate the PR', async () => {
      const { github, input, retryStore, run, metadata } = fixture();
      const started = deferred<void>();
      const readback = deferred<SharedGitHubPullRequest[]>();
      github.listPullRequests.mockImplementationOnce(async () => {
        started.resolve();
        return readback.promise;
      });
      const delayed = deliverVerifiedPullRequest(github, input);
      const rejected = expect(delayed).rejects.toMatchObject({ code: 'UNCERTAIN' });
      await started.promise;
      await deliverVerifiedPullRequest(github, { ...input, store: retryStore() });
      input.clock.advanceMs(60_000);
      readback.resolve([]);
      await rejected;
      expect(run().deliveryWriteClaims).not.toContain(prClaim);
      expect(metadata()).toMatchObject({ attempts: 1, verifiedAt: expect.any(String) });
      github.listPullRequests.mockResolvedValueOnce([]);
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
    });

    it('verifies a successful create before releasing its in-flight guard to an overlapping recovery', async () => {
      const { github, input, retryStore, metadata } = fixture();
      const started = deferred<void>();
      const response = deferred<SharedGitHubPullRequest>();
      github.upsertPullRequest.mockImplementationOnce((_scope, _pr, authorize) => {
        authorize?.();
        started.resolve();
        return response.promise;
      });
      const first = deliverVerifiedPullRequest(github, input);
      await started.promise;
      input.clock.advanceMs(60_000);

      const emptyReadback = deferred<SharedGitHubPullRequest[]>();
      github.listPullRequests.mockImplementationOnce(() => emptyReadback.promise);
      const delayed = deliverVerifiedPullRequest(github, { ...input, store: retryStore() });
      const rejected = expect(delayed).rejects.toMatchObject({ code: 'UNCERTAIN' });
      // Queue recovery's empty-readback continuation ahead of the successful POST response.
      // Verification must keep the create guarded through both promise continuations.
      emptyReadback.resolve([]);
      response.resolve(remotePr);

      await rejected;
      await expect(first).resolves.toMatchObject({ deliveryPr: { prNumber: 54 } });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      expect(metadata()).toMatchObject({ attempts: 1, verifiedAt: expect.any(String) });
    });

    it('preserves authorization fencing between recovery readback and the next POST', async () => {
      const { github, input, metadata } = fixture();
      github.upsertPullRequest.mockImplementationOnce(transientFailure);
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
      });
      input.clock.advanceMs(60_000);
      const retained = metadata();
      github.listPullRequests.mockImplementationOnce(async () => {
        input.authorize.mockImplementation(() => {
          throw new GitHubFailure('FORBIDDEN', true);
        });
        return [];
      });
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      expect(metadata()).toEqual(retained);
    });

    it('fences a delayed create authorization after another caller adopted the PR', async () => {
      const { github, input, prs, metadata } = fixture();
      const prepared = deferred<void>();
      const authorizeCreate = deferred<void>();
      const posted = vi.fn();
      github.upsertPullRequest.mockImplementationOnce(async (_scope, _pr, authorize) => {
        prepared.resolve();
        await authorizeCreate.promise;
        authorize?.();
        posted();
        return remotePr;
      });
      const delayed = deliverVerifiedPullRequest(github, input);
      const rejected = expect(delayed).rejects.toMatchObject({ code: 'STALE_REVISION' });
      await prepared.promise;
      prs.push(remotePr);
      await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54 },
      });
      authorizeCreate.resolve();
      await rejected;
      expect(posted).not.toHaveBeenCalled();
      expect(metadata()).toMatchObject({ attempts: 1, verifiedAt: expect.any(String) });
    });

    it('reads back a create conflict freshly and PATCHes the uniquely verified existing PR', async () => {
      const { github, input, prs, run, metadata } = fixture();
      github.upsertPullRequest.mockImplementationOnce(async (_scope, _pr, authorize) => {
        authorize?.();
        prs.push(remotePr);
        throw new GitHubPullRequestCreateConflict();
      });
      await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54, headSha },
      });
      expect(github.listPullRequests).toHaveBeenLastCalledWith(
        input.scope,
        remotePr.headBranch,
        'main',
        { fresh: true },
      );
      expect(github.upsertPullRequest.mock.calls.map(([, pr]) => pr.number)).toEqual([
        undefined,
        54,
      ]);
      expect(metadata()).toMatchObject({ attempts: 1, verifiedAt: expect.any(String) });
      expect(run().deliveryWriteClaims).not.toContain(prClaim);
    });

    it('retains the consumed attempt when a conflict has no matching PR in fresh readback', async () => {
      const { github, input, metadata } = fixture();
      const conflict = new GitHubPullRequestCreateConflict();
      github.upsertPullRequest.mockImplementationOnce(async (_scope, _pr, authorize) => {
        authorize?.();
        throw conflict;
      });
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toBe(conflict);
      expect(github.listPullRequests).toHaveBeenCalledTimes(2);
      expect(metadata()).toMatchObject({ attempts: 1 });
      expect(metadata()?.verifiedAt).toBeUndefined();
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      input.clock.advanceMs(60_000);
      await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54 },
      });
      expect(metadata()?.attempts).toBe(2);
    });

    it('does not deliver an unrelated validation failure even when a PR has become visible', async () => {
      const { github, input, prs, metadata } = fixture();
      const validation = new GitHubFailure('UNSUPPORTED_CAPABILITY', true);
      github.upsertPullRequest.mockImplementationOnce(async (_scope, _pr, authorize) => {
        authorize?.();
        prs.push(remotePr);
        throw validation;
      });
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toBe(validation);
      expect(github.listPullRequests).toHaveBeenCalledTimes(1);
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      expect(metadata()?.attempts).toBe(1);
      expect(metadata()?.verifiedAt).toBeUndefined();
    });

    it('keeps verified readback fenced when PATCH fails or returns an unverified response', async () => {
      const { github, input, prs, run, metadata } = fixture();
      prs.push(remotePr);
      github.upsertPullRequest.mockImplementationOnce(transientFailure);
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
      });
      expect(metadata()).toMatchObject({ attempts: 0, verifiedAt: expect.any(String) });
      expect(run().deliveryWriteClaims).not.toContain(prClaim);
      input.clock.advanceMs(60_000);
      github.listPullRequests.mockResolvedValueOnce([]);
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      github.upsertPullRequest.mockImplementationOnce(async (_scope, _pr, authorize) => {
        authorize?.();
        return { ...remotePr, number: 55, headSha: treeSha };
      });
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(github.upsertPullRequest.mock.calls.every(([, pr]) => pr.number === 54)).toBe(true);
      expect(metadata()?.attempts).toBe(0);
      await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54 },
      });
    });

    it.each([
      ['head branch', [{ ...remotePr, headBranch: 'postbox/run-another' }]],
      ['base branch', [{ ...remotePr, baseBranch: 'release' }]],
      ['pinned SHA', [{ ...remotePr, headSha: treeSha }]],
      ['ambiguous identity', [remotePr, { ...remotePr, number: 55 }]],
    ] as const)('rejects conflict readback with mismatched %s', async (_label, readback) => {
      const { github, input, prs, metadata } = fixture();
      github.upsertPullRequest.mockImplementationOnce(async (_scope, _pr, authorize) => {
        authorize?.();
        prs.push(...readback);
        throw new GitHubPullRequestCreateConflict();
      });
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      expect(metadata()?.attempts).toBe(1);
      expect(metadata()?.verifiedAt).toBeUndefined();
      input.clock.advanceMs(60_000);
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
    });

    it('does not adopt or reset the budget for unrelated validation failures', async () => {
      const { github, input, metadata } = fixture();
      github.upsertPullRequest.mockImplementation(async (_scope, _pr, authorize) => {
        authorize?.();
        throw new GitHubFailure('UNSUPPORTED_CAPABILITY', true);
      });
      for (let attempt = 1; attempt <= 3; attempt++) {
        await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
          code: 'UNSUPPORTED_CAPABILITY',
        });
        expect(metadata()?.attempts).toBe(attempt);
        expect(github.listPullRequests).toHaveBeenCalledTimes(attempt);
        input.clock.advanceMs(60_000);
      }
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(metadata()?.attempts).toBe(3);
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(3);
    });

    it('persists exhausted-budget triage across retries and still adopts a later verified PR', async () => {
      const { github, input, prs, retryStore, run, metadata } = fixture();
      const patch = github.upsertPullRequest.getMockImplementation()!;
      github.upsertPullRequest.mockImplementation(transientFailure);
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (attempt > 1) input.clock.advanceMs(60_000);
        await expect(
          deliverVerifiedPullRequest(github, { ...input, store: retryStore() }),
        ).rejects.toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
        expect(metadata()?.attempts).toBe(attempt);
      }
      input.clock.advanceMs(59_999);
      await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
        code: 'UNCERTAIN',
      });
      expect(run().waitReason).not.toBe('waiting_on_operator_triage');
      input.clock.advanceMs(1);
      for (let reconciliation = 0; reconciliation < 3; reconciliation++) {
        await expect(
          deliverVerifiedPullRequest(github, { ...input, store: retryStore() }),
        ).rejects.toMatchObject({ code: 'UNCERTAIN' });
        expect(run().waitReason).toBe('waiting_on_operator_triage');
        expect(metadata()?.attempts).toBe(3);
        input.clock.advanceMs(60_000);
      }
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(3);

      prs.push(remotePr);
      github.upsertPullRequest.mockImplementation(patch);
      await expect(deliverVerifiedPullRequest(github, input)).resolves.toMatchObject({
        deliveryPr: { prNumber: 54, headSha },
      });
      expect(github.upsertPullRequest.mock.calls.map(([, pr]) => pr.number)).toEqual([
        undefined,
        undefined,
        undefined,
        54,
      ]);
      expect(metadata()).toMatchObject({ attempts: 3, verifiedAt: expect.any(String) });
      expect(run().deliveryWriteClaims).not.toContain(prClaim);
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
            ? [
                criteriaChecks[0],
                {
                  criterion: criteriaChecks[1]!.criterion,
                  passed: false,
                  evidence: '  Zero-row export omitted CSV header line.  ',
                },
              ]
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

      const rework = await p.ship(integration, 1, {
        guidance: `${criteriaChecks[1]!.criterion}: Zero-row export omitted CSV header line.\n${qaFinding.severity}: ${qaFinding.filePath}: ${qaFinding.line}: ${qaFinding.title}: ${qaFinding.detail}`,
      });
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

const C5_SANDBOX_BOUNDARY = 'sandbox-c5-qa-runner';
const C5_EXECUTOR_REF = 'exec:c5-qa-runner-v1';
const C5_REPOSITORY_ID = '20';
const C5_PROBE_DIGEST = createHash('sha256').update('c5-qa-probe-v1').digest('hex');

function c5Sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function makeC5ApprovedManifest(checkId: string): ApprovedProfileManifest {
  const inputs = { mode: 'synthetic-qa' };
  const inputsDigest = computeInputsDigest(inputs);
  const body = {
    checkId,
    profileVersion: '1.0.0',
    inputs,
    inputsDigest,
    requiredCapabilities: ['synthetic-qa-runner'],
    resourceBounds: {
      timeoutMs: 10_000,
      memoryMb: 256,
      cpus: 1,
      pidsLimit: 32,
      maxOutputBytes: 16_384,
    },
    isolation: {
      network: 'none' as const,
      readOnlyInput: true as const,
      scratchMode: 'disposable_outside_checkout' as const,
      noGitMetadata: true as const,
      noHostCredentials: true as const,
      sandboxBoundary: C5_SANDBOX_BOUNDARY,
    },
    expectedEvidence: [{ kind: 'junit', requiredDigests: ['summary'] }],
    probeRef: 'synthetic-qa-probe:v1',
    executorRef: C5_EXECUTOR_REF,
  };
  return {
    ...body,
    profileDigest: computeProfileDigest(body),
  };
}

function c5RunGit(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=C5Fixture',
      '-c',
      'user.email=c5@example.test',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

describe('C5 integrated QA recovery contracts and validation', () => {
  it('enforces REVIEWER_MODIFIED_TREE before QA_BLOCKED_VERIFICATION in validateQaSubmission', () => {
    for (const dirty of [
      { worktreeDirty: true },
      { observedTreeSha: headSha },
      { headSha: treeSha },
    ]) {
      expect(() =>
        validateQaSubmission(
          {
            ...submission,
            verdict: 'QA_BLOCKED_VERIFICATION',
            findings: [],
            unavailableCheckIds: ['qa-e2e'],
            ...dirty,
          } as unknown as Parameters<typeof validateQaSubmission>[0],
          treeSha,
        ),
      ).toThrow(expect.objectContaining({ code: 'REVIEWER_MODIFIED_TREE' }));
    }
  });

  it('validates QA_BLOCKED_VERIFICATION and QA_PASS unavailableCheckIds rules on QaSubmitInput', () => {
    const base = {
      ...envelope('c5-schema-1'),
      runId: 'run-one',
      attempt: 0,
      reviewedIntegrationSha: headSha,
      sessionId: 'sess-1',
      generation: 1,
      processInstanceId: 'proc-1',
      assignmentId: 'asgn-1',
      token: 't'.repeat(43),
      headSha,
      observedTreeSha: treeSha,
      worktreeDirty: false,
      criteriaChecks: [{ criterion: 'CSV export works', passed: true }],
      commandEvidence: [],
    };
    expect(() =>
      parseSharedInput('qa_submit', {
        ...base,
        verdict: 'QA_BLOCKED_VERIFICATION',
        findings: [],
        unavailableCheckIds: ['qa-e2e'],
      }),
    ).not.toThrow();
    expect(() =>
      parseSharedInput('qa_submit', {
        ...base,
        verdict: 'QA_BLOCKED_VERIFICATION',
        findings: [finding],
        unavailableCheckIds: ['qa-e2e'],
      }),
    ).toThrow();
    expect(() =>
      parseSharedInput('qa_submit', {
        ...base,
        verdict: 'QA_BLOCKED_VERIFICATION',
        findings: [],
      }),
    ).toThrow();
    expect(() =>
      parseSharedInput('qa_submit', {
        ...base,
        verdict: 'QA_BLOCKED_VERIFICATION',
        findings: [],
        unavailableCheckIds: [],
      }),
    ).toThrow();
    expect(() =>
      parseSharedInput('qa_submit', {
        ...base,
        verdict: 'QA_BLOCKED_VERIFICATION',
        findings: [],
        unavailableCheckIds: ['qa-e2e', 'qa-e2e'],
      }),
    ).toThrow();
    expect(() =>
      parseSharedInput('qa_submit', {
        ...base,
        verdict: 'QA_PASS',
        findings: [],
        commandEvidence: [{ command: 'npm test', exitCode: 0 }],
        unavailableCheckIds: ['qa-e2e'],
      }),
    ).toThrow();
  });

  it('blocks deliverVerifiedPullRequest when pinned QA verification checks are missing or stale', async () => {
    const manifest = makeC5ApprovedManifest('qa-e2e');
    const policy = deriveEffectiveVerificationPolicy(
      {
        policyVersion: 'c5-qa-policy-v1',
        rules: [],
        checks: {
          'qa-e2e': {
            profileVersion: manifest.profileVersion,
            profileDigest: manifest.profileDigest,
            inputsDigest: manifest.inputsDigest,
            requiredCapabilities: [...manifest.requiredCapabilities],
          },
        },
      },
      { issueLabels: [], paths: [] },
    );
    const { github, input } = deliveryFixture();
    const run = input.store.getSharedRun(tenant, qa.runId)!;
    run.effectiveVerificationPolicy = policy;
    run.qaChecks = ['qa-e2e'];
    run.qaState = 'passed';
    run.qaAttempt = qa.attempt;
    run.reviewedIntegrationSha = headSha;
    run.reviewedIntegrationTreeSha = treeSha;
    input.store.putSharedRun(run);

    await expect(deliverVerifiedPullRequest(github, input)).rejects.toMatchObject({
      code: 'DEPENDENCY_BLOCKED',
    });
    expect(github.upsertPullRequest).not.toHaveBeenCalled();

    // qaStage: off with pinned QA checks must stay fail-closed
    await expect(
      deliverVerifiedPullRequest(github, { ...input, qaStage: 'off', qaReport: undefined }),
    ).rejects.toMatchObject({
      code: 'DEPENDENCY_BLOCKED',
    });
    expect(github.upsertPullRequest).not.toHaveBeenCalled();
  });
});

interface C5Options {
  qaChecks?: string[];
  qaStage?: 'required' | 'off';
  withPolicy?: boolean;
  includeChecker?: boolean;
}

async function withC5Harness(
  kind: 'memory' | 'sqlite',
  opts: C5Options,
  fn: (ctx: Awaited<ReturnType<typeof createC5Harness>>) => Promise<void>,
) {
  const ctx = await createC5Harness(kind, opts);
  try {
    await fn(ctx);
  } finally {
    await ctx.cleanup();
  }
}

async function createC5Harness(kind: 'memory' | 'sqlite', opts: C5Options) {
  const savedRepoPaths = process.env[SHARED_REPO_PATHS_ENV];
  const tempDirs: string[] = [];
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c5-qa-')));
  tempDirs.push(root);
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  mkdirSync(repo, { recursive: true });
  c5RunGit(root, ['init', '--bare', '-b', 'main', remote]);
  c5RunGit(repo, ['init', '-b', 'main', '--object-format=sha1']);
  mkdirSync(join(repo, 'plain'), { recursive: true });
  writeFileSync(join(repo, 'plain/source.ts'), 'export const v = 0;\n', 'utf8');
  c5RunGit(repo, ['add', 'plain/source.ts']);
  c5RunGit(repo, ['commit', '-m', 'base']);
  const baseSha = c5RunGit(repo, ['rev-parse', 'HEAD']);
  c5RunGit(repo, ['push', remote, 'main']);

  const runId = 'c5-run-1';
  const headBranch = `postbox/run-${runId}`;
  c5RunGit(repo, ['checkout', '-B', headBranch, baseSha]);
  writeFileSync(join(repo, 'plain/source.ts'), 'export const v = 1;\n', 'utf8');
  c5RunGit(repo, ['add', 'plain/source.ts']);
  c5RunGit(repo, ['commit', '-m', 'integrated-1']);
  const integrated1 = c5RunGit(repo, ['rev-parse', 'HEAD']);
  const tree1 = await resolveCommittedTreeSha(repo, integrated1);
  c5RunGit(repo, ['push', remote, `${integrated1}:refs/heads/${headBranch}`]);

  const commitIntegrated2 = async () => {
    c5RunGit(repo, ['checkout', headBranch]);
    writeFileSync(join(repo, 'plain/source.ts'), 'export const v = 2;\n', 'utf8');
    c5RunGit(repo, ['add', 'plain/source.ts']);
    c5RunGit(repo, ['commit', '-m', 'integrated-2']);
    const sha2 = c5RunGit(repo, ['rev-parse', 'HEAD']);
    const tree2 = await resolveCommittedTreeSha(repo, sha2);
    c5RunGit(repo, ['push', '--force', remote, `${sha2}:refs/heads/${headBranch}`]);
    return { sha2, tree2 };
  };

  const qaChecks = opts.qaChecks ?? ['qa-e2e'];
  const withPolicy = opts.withPolicy ?? true;
  const includeChecker = opts.includeChecker ?? true;
  const manifests = qaChecks.map((id) => makeC5ApprovedManifest(id));
  const profileDigests = [...new Set(manifests.map((m) => m.profileDigest))];
  const verifierKeysPair = generateKeyPairSync('ed25519');
  const verifierKeyId = 'c5-verifier-key-1';
  const verifierPublicKeyPem = verifierKeysPair.publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();

  const operatorToken = 'c5-operator-token';
  const workerToken = 'c5-worker-token';
  const qaToken1 = 'c5-qa-token-1';
  const qaToken2 = 'c5-qa-token-2';
  const checkerToken = 'c5-checker-token';

  const checkerGrant: SharedVerificationGrant = {
    enabled: true,
    stages: ['qa'],
    checkIds: [...qaChecks],
    profileDigests,
    allowBundleRead: true,
    allowBundleUpload: false,
  };

  const repoRef = { installationId: '10', repositoryId: C5_REPOSITORY_ID };
  const wsW = { id: 'ws-w', repositoryId: C5_REPOSITORY_ID, isolation: 'isolated' as const };
  const wsQ1 = { id: 'ws-q1', repositoryId: C5_REPOSITORY_ID, isolation: 'isolated' as const };
  const wsQ2 = { id: 'ws-q2', repositoryId: C5_REPOSITORY_ID, isolation: 'isolated' as const };
  const wsC = { id: 'ws-c', repositoryId: C5_REPOSITORY_ID, isolation: 'isolated' as const };

  const credentials: SharedCredential[] = [
    {
      id: 'cred-operator',
      audience: 'shared-v1',
      tokenHash: c5Sha256(operatorToken),
      userId: 'operator',
      poolId: null,
      scopeIds: ['scope'],
      permissions: ['operator'],
      repositories: [repoRef],
      roles: ['planner', 'worker', 'reviewer', 'qa'],
      capabilities: ['ts', 'qa', 'synthetic-qa-runner'],
      workspaces: [wsW, wsQ1, wsQ2, wsC],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant: checkerGrant,
    },
    {
      id: 'cred-worker',
      audience: 'shared-v1',
      tokenHash: c5Sha256(workerToken),
      userId: 'worker-user',
      poolId: 'pool-w',
      scopeIds: ['scope'],
      permissions: ['plan', 'contribute'],
      repositories: [repoRef],
      roles: ['planner', 'worker'],
      capabilities: ['ts'],
      workspaces: [wsW],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    {
      id: 'cred-qa1',
      audience: 'shared-v1',
      tokenHash: c5Sha256(qaToken1),
      userId: 'qa-user-1',
      poolId: 'pool-q1',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [repoRef],
      roles: ['qa'],
      capabilities: ['ts', 'qa'],
      workspaces: [wsQ1],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    {
      id: 'cred-qa2',
      audience: 'shared-v1',
      tokenHash: c5Sha256(qaToken2),
      userId: 'qa-user-2',
      poolId: 'pool-q2',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [repoRef],
      roles: ['qa'],
      capabilities: ['ts', 'qa'],
      workspaces: [wsQ2],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    ...(includeChecker
      ? [
          {
            id: 'cred-checker',
            audience: 'shared-v1' as const,
            tokenHash: c5Sha256(checkerToken),
            userId: 'checker-user',
            poolId: 'pool-c',
            scopeIds: ['scope'],
            permissions: ['contribute' as const],
            repositories: [repoRef],
            roles: ['worker' as const],
            capabilities: ['synthetic-qa-runner'],
            workspaces: [wsC],
            maxConcurrent: 2,
            expiresAt: '2099-01-01T00:00:00.000Z',
            revokedAt: null,
            verificationGrant: checkerGrant,
          },
        ]
      : []),
  ];

  const clock = new FakeClock(new Date('2026-12-22T10:00:00.000Z'));
  const dbDir =
    kind === 'sqlite' ? realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c5-db-'))) : undefined;
  if (dbDir) tempDirs.push(dbDir);
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(join(dbDir!, 'test.db'));
  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${repo}`;

  const pullRequests: SharedGitHubPullRequest[] = [];
  const parentIssue: GitHubIssue = {
    id: '30',
    number: 1,
    title: 'C5 Integrated QA Recovery',
    body: '## Acceptance Criteria\n- E2E QA verified on exact integrated commit',
    labels: ['postbox'],
    state: 'open',
    pullRequest: false,
    appCreator: false,
  };
  const upsertPullRequest = vi.fn<NonNullable<SharedGitHubExtendedApi['upsertPullRequest']>>(
    async (_scope, input, authorize) => {
      authorize?.();
      const pr: SharedGitHubPullRequest = {
        number: input.number ?? 77,
        url: 'https://github.com/owner/repo/pull/77',
        headBranch: input.headBranch,
        baseBranch: input.baseBranch,
        headSha: input.headSha,
      };
      pullRequests[0] = pr;
      return pr;
    },
  );
  const githubApi: Pick<GitHubClient, 'listIssues' | 'getIssue' | 'createIssue' | 'comments'> &
    SharedGitHubExtendedApi = {
    async listIssues() {
      return [parentIssue];
    },
    async getIssue(_scope, num) {
      expect(num).toBe(1);
      return parentIssue;
    },
    async createIssue(_scope, title, body) {
      return {
        id: '999',
        number: 99,
        title,
        body,
        labels: [],
        state: 'open',
        pullRequest: false,
        appCreator: true,
      };
    },
    async comments() {
      return [];
    },
    async syncIssueLabels(_scope, _num, { add, remove }, authorize) {
      authorize();
      parentIssue.labels = parentIssue.labels.filter((name) => !remove.includes(name));
      parentIssue.labels.push(...add);
    },
    async getIntegrationRevision(_scope, branch) {
      return {
        headSha: c5RunGit(remote, ['rev-parse', `refs/heads/${branch}`]),
        treeSha: c5RunGit(remote, ['rev-parse', `refs/heads/${branch}^{tree}`]),
      };
    },
    async listPullRequests(_scope, head, base) {
      return pullRequests.filter((pr) => pr.headBranch === head && pr.baseBranch === base);
    },
    upsertPullRequest,
  };

  const config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile: 'shared' as const,
    shared: {
      collaborationId: 'collaboration',
      keyId: 'c5-replay-key',
      artifactOrigins: ['https://example.invalid'],
      replayKey: Buffer.alloc(32, 9),
      credentials,
      github: githubApi as unknown as GitHubClient & SharedGitHubExtendedApi,
      verifierKeys: [
        {
          keyId: verifierKeyId,
          publicKey: verifierPublicKeyPem,
          tenantId: tenant,
          scopeId: 'scope',
          poolId: 'pool-c',
          hostId: 'host-c',
          allowedProfileDigests: profileDigests,
          allowedSandboxBoundaryIds: [C5_SANDBOX_BOUNDARY],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      approvedProfileManifests: manifests,
      async verifyRepository(identity: {
        installationId: string;
        repositoryId: string;
        owner: string;
        repository: string;
      }) {
        return identity;
      },
    },
  };

  const services = buildServices(
    config,
    store,
    clock,
    new FakeSpawner(),
    new FakeWaker(),
    new FakeThreadResolver(),
    new FakeProjectResolver(),
  );
  const app = buildApp(services);
  const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  await services.shared?.webhooks.stop();

  const cleanup = async () => {
    if (savedRepoPaths === undefined) delete process.env[SHARED_REPO_PATHS_ENV];
    else process.env[SHARED_REPO_PATHS_ENV] = savedRepoPaths;
    await app.close();
    store.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  };

  const urlFor: Record<string, string> = {
    scope_put: '/v1/shared/scopes/put',
    grant_put: '/v1/shared/grants/put',
    host_register: '/v1/shared/hosts/register',
    inbox: '/v1/shared/inbox',
    claim: '/v1/shared/claims',
    qa_submit: '/v1/shared/qa/verdicts',
    status: '/v1/shared/runs/status',
    verification_inbox: '/v1/shared/verification/inbox',
    verification_claim: '/v1/shared/verification/claim',
    verification_report: '/v1/shared/verification/report',
  };

  async function request(op: string, body: unknown, bearer: string) {
    const res = await fetch(baseUrl + urlFor[op]!, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { raw: text };
    }
    return { status: res.status, body: parsed };
  }

  const nowIso = new Date(clock.now().getTime()).toISOString();
  const policyInput = withPolicy
    ? {
        policyVersion: 'c5-qa-policy-v1',
        rules: [],
        checks: Object.fromEntries(
          manifests.map((m) => [
            m.checkId,
            {
              profileVersion: m.profileVersion,
              profileDigest: m.profileDigest,
              inputsDigest: m.inputsDigest,
              requiredCapabilities: m.requiredCapabilities,
            },
          ]),
        ),
      }
    : undefined;
  const scopeRes = await request(
    'scope_put',
    {
      ...scopeInput('scope-c5-put'),
      allowedPoolIds: ['pool-w', 'pool-q1', 'pool-q2', 'pool-c'],
      plannerPoolIds: ['pool-w'],
      eligibleLabel: 'postbox',
      requiredChecks: ['test'],
      baseBranch: 'main',
      ...(opts.qaStage ? { qaStage: opts.qaStage } : {}),
      ...(policyInput ? { verificationPolicy: policyInput } : {}),
    },
    operatorToken,
  );
  expect(scopeRes.status, JSON.stringify(scopeRes.body)).toBe(200);
  const nowIso2 = nowIso;
  void nowIso2;
  for (const g of [
    {
      userId: 'worker-user',
      roles: ['planner', 'worker'],
      capabilities: ['ts'],
      poolId: 'pool-w',
      ws: wsW,
    },
    { userId: 'qa-user-1', roles: ['qa'], capabilities: ['ts', 'qa'], poolId: 'pool-q1', ws: wsQ1 },
    { userId: 'qa-user-2', roles: ['qa'], capabilities: ['ts', 'qa'], poolId: 'pool-q2', ws: wsQ2 },
    ...(includeChecker
      ? [
          {
            userId: 'checker-user',
            roles: ['worker'],
            capabilities: ['synthetic-qa-runner'],
            poolId: 'pool-c',
            ws: wsC,
            verificationGrant: checkerGrant,
          },
        ]
      : []),
  ]) {
    store.putSharedGrant({
      tenantId: tenant,
      ownerUserId: g.userId,
      scopeId: 'scope',
      poolId: g.poolId,
      roles: g.roles as never,
      capabilities: g.capabilities,
      workspaces: [g.ws],
      enabled: true,
      maxConcurrent: 2,
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(g.verificationGrant ? { verificationGrant: g.verificationGrant } : {}),
    });
  }

  const coordinatorActorId = 'actor-coord-c5';
  const qaMailboxActorId = 'actor-qa-mailbox-c5';
  store.insertActor({
    id: coordinatorActorId,
    tenantId: tenant,
    displayName: 'coord',
    kind: 'agent',
    createdAt: nowIso,
  });
  store.insertActor({
    id: qaMailboxActorId,
    tenantId: tenant,
    displayName: 'qa mailbox',
    kind: 'agent',
    createdAt: nowIso,
  });
  const scopeRec = store.getSharedScope(tenant, 'scope')!;
  scopeRec.mailboxes = {
    worker: coordinatorActorId,
    reviewer: coordinatorActorId,
    qa: qaMailboxActorId,
  };
  store.putSharedScope(scopeRec);

  const policy = withPolicy
    ? deriveEffectiveVerificationPolicy(
        {
          policyVersion: 'c5-qa-policy-v1',
          rules: [],
          checks: Object.fromEntries(
            manifests.map((m) => [
              m.checkId,
              {
                profileVersion: m.profileVersion,
                profileDigest: m.profileDigest,
                inputsDigest: m.inputsDigest,
                requiredCapabilities: [...m.requiredCapabilities],
              },
            ]),
          ),
        },
        { issueLabels: [], paths: [] },
      )
    : undefined;

  store.insertCrewRun({
    id: runId,
    tenantId: tenant,
    brief: 'C5 QA Recovery Run',
    workingContext: { repoPath: repo, isolation: 'shared' },
    config: {
      mode: 'autonomous',
      workerConcurrency: 2,
      reviewIterationCap: 2,
      models: {},
    },
    state: 'executing',
    summary: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const intTaskId = 'task-integration-c5';
  store.insertTask({
    id: intTaskId,
    tenantId: tenant,
    crewRunId: runId,
    description: 'Integrate work',
    dependsOn: [],
    state: 'completed',
    attempt: 0,
    claimedBy: 'mem-worker-c5',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  store.insertCrewMember({
    id: 'mem-worker-c5',
    tenantId: tenant,
    crewRunId: runId,
    role: 'worker',
    bbThreadId: null,
    state: 'finished',
    lastHeartbeatAt: nowIso,
    currentActivity: 'completed',
    createdAt: nowIso,
  });

  const producerAssignmentId = 'asgn-producer-c5';
  const reviewAssignmentId = 'asgn-reviewer-c5';
  const reviewId = 'rev-int-c5';
  const sourceDigest = c5Sha256('src-c5-int-0');
  const outcomeEvidenceDigest = c5Sha256('test-pass-c5');
  const intChecks = [
    { name: 'test', status: 'pass' as const, evidenceDigest: outcomeEvidenceDigest },
  ];
  const checksDigest = c5Sha256(canonicalCrewPayload(intChecks));
  const reviewEvidenceDigest = c5Sha256(
    canonicalCrewPayload({ decision: 'SHIP', sourceDigest, checksDigest }),
  );
  store.insertCrewMember({
    id: 'mem-reviewer-c5',
    tenantId: tenant,
    crewRunId: runId,
    role: 'reviewer',
    bbThreadId: null,
    state: 'finished',
    lastHeartbeatAt: nowIso,
    currentActivity: 'reviewed',
    createdAt: nowIso,
  });
  store.insertReview({
    id: reviewId,
    tenantId: tenant,
    crewRunId: runId,
    taskId: intTaskId,
    attempt: 0,
    reviewerMemberId: 'mem-reviewer-c5',
    decision: 'SHIP',
    feedback: 'looks good',
    findings: [],
    evidenceDigest: reviewEvidenceDigest,
    createdAt: nowIso,
  } as never);
  const invMsgId = `msg-qa-init-${runId}`;
  store.insertMessage({
    id: invMsgId,
    tenantId: tenant,
    senderActorId: coordinatorActorId,
    dest: qaMailboxActorId,
    destKind: 'actor',
    type: 'event',
    body: {
      scopeId: 'scope',
      runId,
      kind: 'qa_available',
      summary: 'Verify integrated run',
      createdAt: nowIso,
      attempt: 0,
      reviewedIntegrationSha: integrated1,
      capabilities: ['qa'],
    },
    correlationId: 'corr-c5-init',
    headers: {},
    idempotencyKey: null,
    replyDeadline: null,
    createdAt: nowIso,
  } as never);
  store.insertDelivery({
    id: `del-${invMsgId}`,
    tenantId: tenant,
    messageId: invMsgId,
    recipientActorId: qaMailboxActorId,
    state: 'pending',
    createdAt: nowIso,
    ackedAt: null,
  });

  store.putSharedRun({
    tenantId: tenant,
    runId,
    scopeId: 'scope',
    parentIssueId: '30',
    projection: {
      parentIssueNumber: 1,
      tasks: {},
      intents: [],
    },
    planningAttempt: 0,
    planningState: 'complete',
    projectionState: 'confirmed',
    qaStage: opts.qaStage ?? 'required',
    baseBranch: 'main',
    ...(policy ? { effectiveVerificationPolicy: policy, qaChecks: [...qaChecks] } : {}),
    qaAttempt: 0,
    qaState: 'in_qa',
    stage: 'in_qa',
    reviewedIntegrationSha: integrated1,
    reviewedIntegrationTreeSha: tree1,
    waitReason: 'waiting_on_qa_slot',
    taskLabels: {
      [intTaskId]: {
        key: 'integration',
        title: 'Integration task',
        capabilities: ['ts'],
        reviewCapabilities: ['ts'],
        integration: true,
      },
    },
    memberIdentities: [
      { memberId: 'mem-worker-c5', sessionId: 'sess-worker-c5', role: 'worker', number: 1 },
    ],
    coordination: {
      coordinatorActorId,
      invitationGeneration: 1,
      invitations: [
        {
          messageId: invMsgId,
          mailboxActorId: qaMailboxActorId,
          kind: 'qa',
          state: 'active',
          eligibilityGeneration: 1,
          attempt: 0,
          reviewedIntegrationSha: integrated1,
        },
      ],
      assignments: [
        {
          assignmentId: producerAssignmentId,
          kind: 'work',
          runId,
          scopeId: 'scope',
          taskId: intTaskId,
          attempt: 0,
          credentialId: 'cred-worker',
          userId: 'worker-user',
          poolId: 'pool-w',
          hostId: 'host-w',
          agentId: 'agent-w',
          sessionId: 'sess-worker-c5',
          generation: 1,
          memberId: 'mem-worker-c5',
          workspaceId: 'ws-w',
          tokenHash: c5Sha256('producer-tok'),
          processInstanceId: 'proc-w',
          leaseRevision: 0,
          renewSequence: 0,
          progressSequence: 0,
          progressDigest: null,
          leaseExpiresAt: '2099-01-01T00:00:00.000Z',
          noProgressDeadlineAt: '2099-01-01T00:00:00.000Z',
          continuousDeadlineAt: '2099-01-01T00:00:00.000Z',
          renewBy: '2099-01-01T00:00:00.000Z',
          state: 'completed',
          createdAt: nowIso,
          updatedAt: nowIso,
          requiredChecks: ['test'],
        } as SharedAssignmentRecord,
        {
          assignmentId: reviewAssignmentId,
          invitationMessageId: 'msg-rev-init-c5',
          kind: 'review',
          runId,
          scopeId: 'scope',
          taskId: intTaskId,
          attempt: 0,
          sourceDigest,
          credentialId: 'cred-qa2',
          userId: 'reviewer-user-c5',
          poolId: 'pool-q2',
          hostId: 'host-rev',
          agentId: 'agent-rev',
          sessionId: 'sess-rev-c5',
          generation: 1,
          memberId: 'mem-reviewer-c5',
          workspaceId: 'ws-q2',
          tokenHash: c5Sha256('rev-tok'),
          processInstanceId: 'proc-rev',
          leaseRevision: 0,
          renewSequence: 0,
          progressSequence: 0,
          progressDigest: null,
          leaseExpiresAt: '2099-01-01T00:00:00.000Z',
          noProgressDeadlineAt: '2099-01-01T00:00:00.000Z',
          continuousDeadlineAt: '2099-01-01T00:00:00.000Z',
          renewBy: '2099-01-01T00:00:00.000Z',
          state: 'reviewed',
          createdAt: nowIso,
          updatedAt: nowIso,
          requiredChecks: [],
        } as SharedAssignmentRecord,
      ],
      outcomes: [
        {
          taskId: intTaskId,
          attempt: 0,
          assignmentId: producerAssignmentId,
          outcome: 'completed',
          summary: 'integrated',
          checks: intChecks,
          artifacts: [
            {
              kind: 'source',
              digest: sourceDigest,
              uri: `${baseUrl}/fixture/source`,
              shareWithTaskIds: [intTaskId],
            },
            {
              kind: 'evidence',
              digest: outcomeEvidenceDigest,
              uri: `${baseUrl}/fixture/evidence`,
              shareWithTaskIds: [intTaskId],
            },
          ],
          sourceDigest,
          evidenceDigest: outcomeEvidenceDigest,
          checksDigest,
          createdAt: nowIso,
        } as never,
      ],
      reviewBindings: [
        {
          reviewId,
          assignmentId: reviewAssignmentId,
          taskId: intTaskId,
          attempt: 0,
          sourceDigest,
          checksDigest,
          evidenceDigest: reviewEvidenceDigest,
          reviewerUserId: 'reviewer-user-c5',
          reviewerMemberId: 'mem-reviewer-c5',
        },
      ],
      quarantines: [],
      recoveries: [],
    },
  });
  store.upsertRunGitState({
    tenantId: tenant,
    crewRunId: runId,
    baseBranch: 'main',
    baseSha,
    integrationBranch: headBranch,
    integrationSha: integrated1,
    updatedAt: nowIso,
  });
  store.upsertTaskAttemptGit({
    tenantId: tenant,
    crewRunId: runId,
    taskId: intTaskId,
    attempt: 0,
    baseSha,
    reviewedSha: integrated1,
    integratedSha: integrated1,
    rescueRef: null,
    updatedAt: nowIso,
  });

  async function registerHost(params: {
    bearer: string;
    poolId: string;
    hostId: string;
    agentId: string;
    workspaceId: string;
    roles: string[];
    capabilities: string[];
    readyChecks?: string[];
  }) {
    const tMs = clock.now().getTime();
    const readiness = params.readyChecks?.length
      ? {
          readiness: manifests
            .filter((m) => params.readyChecks!.includes(m.checkId))
            .map((m) => ({
              scopeId: 'scope',
              checkId: m.checkId,
              profileVersion: m.profileVersion,
              profileDigest: m.profileDigest,
              inputsDigest: m.inputsDigest,
              requiredCapabilities: [...m.requiredCapabilities],
              probedAt: new Date(tMs).toISOString(),
              expiresAt: new Date(tMs + 300_000).toISOString(),
              probeDigest: C5_PROBE_DIGEST,
            })),
        }
      : {};
    const res = await request(
      'host_register',
      {
        ...envelope(`reg-${newId()}`),
        scopeId: 'scope',
        hostId: params.hostId,
        agentId: params.agentId,
        bootId: `boot-${params.agentId}`,
        roles: params.roles,
        capabilities: params.capabilities,
        workspaceIds: [params.workspaceId],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
        ...readiness,
      },
      params.bearer,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return {
      bearer: params.bearer,
      poolId: params.poolId,
      hostId: params.hostId,
      agentId: params.agentId,
      sessionId: res.body.sessionId as string,
      generation: Number(res.body.generation),
      workspaceId: params.workspaceId,
    };
  }

  const qaSession1 = await registerHost({
    bearer: qaToken1,
    poolId: 'pool-q1',
    hostId: 'host-q1',
    agentId: 'agent-q1',
    workspaceId: 'ws-q1',
    roles: ['qa'],
    capabilities: ['ts', 'qa'],
  });
  const qaSession2 = await registerHost({
    bearer: qaToken2,
    poolId: 'pool-q2',
    hostId: 'host-q2',
    agentId: 'agent-q2',
    workspaceId: 'ws-q2',
    roles: ['qa'],
    capabilities: ['ts', 'qa'],
  });
  const checkerSession = includeChecker
    ? await registerHost({
        bearer: checkerToken,
        poolId: 'pool-c',
        hostId: 'host-c',
        agentId: 'agent-c',
        workspaceId: 'ws-c',
        roles: ['worker'],
        capabilities: ['synthetic-qa-runner'],
        readyChecks: qaChecks,
      })
    : undefined;

  async function claimQa(
    session: typeof qaSession1,
    expectedAttempt = 0,
    expectedIntegrationSha = integrated1,
  ) {
    const inb = await request(
      'inbox',
      {
        contractVersion: '1.0',
        correlationId: 'correlation',
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        waitMs: 0,
        limit: 20,
        role: 'qa',
      },
      session.bearer,
    );
    expect(inb.status, JSON.stringify(inb.body)).toBe(200);
    const messages = (inb.body.deliveries ?? []) as Array<Record<string, unknown>>;
    const invite = messages.find(
      (m) =>
        m.kind === 'qa_available' &&
        m.runId === runId &&
        m.attempt === expectedAttempt &&
        m.reviewedIntegrationSha === expectedIntegrationSha,
    );
    expect(invite, JSON.stringify(messages)).toBeDefined();
    const clm = await request(
      'claim',
      {
        ...envelope(`clm-${newId()}`),
        runId,
        kind: 'qa',
        sessionId: session.sessionId,
        generation: session.generation,
        processInstanceId: `proc-qa-${newId()}`,
        invitationMessageId: invite!.messageId as string,
        expectedAttempt,
        expectedIntegrationSha,
      },
      session.bearer,
    );
    expect(clm.status, JSON.stringify(clm.body)).toBe(200);
    return clm.body as {
      assignmentId: string;
      token: string;
      sessionId: string;
      generation: number;
      processInstanceId: string;
      attempt: number;
      reviewedIntegrationSha: string;
    };
  }

  async function ensureQaBundleOnJob(jobId: string) {
    const run = store.getSharedRun(tenant, runId)!;
    const job = run.coordination!.verificationJobs!.find((j) => j.jobId === jobId)!;
    const transferKey = job.transferKey ?? `transfer-c5-${job.jobId}`;
    const bundleDigest = c5Sha256(`bundle-bytes-${transferKey}`);
    job.transferKey = transferKey;
    run.coordination!.verificationBundles ??= [];
    if (!run.coordination!.verificationBundles.some((b) => b.transferKey === transferKey)) {
      run.coordination!.verificationBundles.push({
        transferKey,
        bundleDigest,
        scopeId: 'scope',
        runId,
        stage: 'qa',
        target: job.target,
        createdAt: new Date(clock.now().getTime()).toISOString(),
      });
    }
    store.putSharedRun(run);
    return { transferKey, bundleDigest };
  }

  async function executeQaCheckOnChecker(jobId: string, outcome: 'pass' | 'assertion_failure') {
    expect(checkerSession).toBeDefined();
    const { bundleDigest } = await ensureQaBundleOnJob(jobId);
    const vInbox = await request(
      'verification_inbox',
      {
        ...envelope(`vinbox-${newId()}`),
        scopeId: 'scope',
        sessionId: checkerSession!.sessionId,
        sessionGeneration: checkerSession!.generation,
      },
      checkerToken,
    );
    expect(vInbox.status, JSON.stringify(vInbox.body)).toBe(200);
    const items = (vInbox.body.items ?? []) as Array<Record<string, unknown>>;
    const offered = items.find((j) => j.jobId === jobId);
    expect(offered, JSON.stringify(items)).toBeDefined();
    const claimed = await request(
      'verification_claim',
      {
        ...envelope(`vclaim-${newId()}`),
        runId,
        scopeId: 'scope',
        sessionId: checkerSession!.sessionId,
        sessionGeneration: checkerSession!.generation,
        processInstanceId: `proc-checker-${newId()}`,
        jobId,
        expectedEligibilityGeneration: Number(offered!.eligibilityGeneration),
      },
      checkerToken,
    );
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    const claimBody = claimed.body as {
      jobId: string;
      generation: number;
      leaseId: string;
      token: string;
      claimNonce: string;
      environmentId: string;
      processInstanceId: string;
    };
    const run = store.getSharedRun(tenant, runId)!;
    const job = run.coordination!.verificationJobs!.find(
      (j) => j.jobId === jobId,
    ) as SharedVerificationJobRecord;
    const gen = job.generations.find(
      (g) => g.generation === claimBody.generation,
    ) as SharedVerificationJobGeneration;
    const evidence = [{ kind: 'junit', digests: { summary: c5Sha256(`ev-${jobId}-${outcome}`) } }];
    const evidenceDigest = computeVerificationEvidenceDigest(evidence);
    const nowMs = clock.now().getTime();
    const issuedAt = new Date(nowMs).toISOString();
    const reprobeBody = {
      probeDigest: C5_PROBE_DIGEST,
      probedAt: issuedAt,
      expiresAt: new Date(nowMs + 300_000).toISOString(),
      profileDigest: job.profileDigest,
      inputsDigest: job.inputsDigest,
      status: 'ready' as const,
      outcome: 'pass' as const,
      reason: 'verified_pass' as const,
      trusted: true,
    };
    const reprobe = {
      ...reprobeBody,
      receiptDigest: computeVerificationReprobeReceiptDigest(reprobeBody),
    };
    if (job.target.kind !== 'integrated_qa') {
      throw new Error(`Expected integrated_qa target, got ${job.target.kind}`);
    }
    const result: VerificationCheckResult = {
      checkId: job.checkId,
      stage: 'qa',
      target: job.target,
      profileVersion: job.profileVersion,
      profileDigest: job.profileDigest,
      policyDigest: job.policyDigest,
      inputDigest: job.inputDigest,
      assignmentGeneration: gen.generation,
      requiredChecksDigest: job.requiredChecksDigest,
      outcome,
      reason: outcome === 'pass' ? 'verified_pass' : 'assertion_failed',
      evidenceDigest,
    };
    const payload = buildVerificationAttestationPayload({
      jobId: job.jobId,
      generation: gen.generation,
      leaseId: claimBody.leaseId,
      nonce: claimBody.claimNonce,
      result,
      inputsDigest: job.inputsDigest,
      inputBundleDigest: bundleDigest,
      reprobe,
      executorRef: C5_EXECUTOR_REF,
      sandboxBoundaryId: C5_SANDBOX_BOUNDARY,
      environmentId: claimBody.environmentId,
      evidenceBundleDigest: evidenceDigest,
      issuedAt,
    });
    const canonicalPayload = canonicalCrewPayload(payload);
    const attestationDigest = c5Sha256(canonicalPayload);
    const signature = ed25519Sign(
      null,
      Buffer.from(canonicalPayload),
      verifierKeysPair.privateKey,
    ).toString('base64');

    const rep = await request(
      'verification_report',
      {
        ...envelope(`vreport-${newId()}`),
        runId,
        sessionId: checkerSession!.sessionId,
        generation: gen.generation,
        sessionGeneration: checkerSession!.generation,
        processInstanceId: claimBody.processInstanceId,
        jobId: job.jobId,
        leaseId: claimBody.leaseId,
        token: claimBody.token,
        result,
        reprobe,
        attestation: {
          keyId: verifierKeyId,
          algorithm: 'ed25519',
          nonce: claimBody.claimNonce,
          issuedAt,
          executorRef: C5_EXECUTOR_REF,
          sandboxBoundaryId: C5_SANDBOX_BOUNDARY,
          environmentId: claimBody.environmentId,
          inputBundleDigest: bundleDigest,
          reprobeReceiptDigest: reprobe.receiptDigest,
          evidenceBundleDigest: evidenceDigest,
          attestationDigest,
          signature,
        },
        evidence,
      },
      checkerToken,
    );
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    return { claimBody, rep };
  }

  return {
    store,
    services,
    clock,
    runId,
    intTaskId,
    baseSha,
    integrated1,
    tree1,
    commitIntegrated2,
    pullRequests,
    upsertPullRequest,
    qaSession1,
    qaSession2,
    checkerSession,
    request,
    claimQa,
    executeQaCheckOnChecker,
    cleanup,
  };
}

describe.each(['memory', 'sqlite'] as const)('C5 integrated QA recovery (%s)', (kind) => {
  it('recovers unavailable QA profile via alternate check runner to independent QA_PASS and single PR', async () => {
    await withC5Harness(kind, { qaChecks: ['qa-e2e'] }, async (c) => {
      const a1 = await c.claimQa(c.qaSession1, 0, c.integrated1);

      // Direct QA_PASS before verification checks pass must be blocked
      const premPass = await c.request(
        'qa_submit',
        {
          ...envelope('c5-prem-pass'),
          runId: c.runId,
          sessionId: a1.sessionId,
          generation: a1.generation,
          processInstanceId: a1.processInstanceId,
          assignmentId: a1.assignmentId,
          token: a1.token,
          attempt: 0,
          reviewedIntegrationSha: c.integrated1,
          headSha: c.integrated1,
          observedTreeSha: c.tree1,
          worktreeDirty: false,
          verdict: 'QA_PASS',
          criteriaChecks: [{ criterion: 'E2E', passed: true }],
          commandEvidence: [{ command: 'npm test', exitCode: 0 }],
          findings: [],
        },
        c.qaSession1.bearer,
      );
      expect(premPass.status).toBe(409);
      expect(premPass.body.code).toBe('DEPENDENCY_BLOCKED');

      // Prerequisite-only QA_BLOCKED_VERIFICATION with non-empty findings is rejected
      const badFindings = await c.request(
        'qa_submit',
        {
          ...envelope('c5-bad-findings'),
          runId: c.runId,
          sessionId: a1.sessionId,
          generation: a1.generation,
          processInstanceId: a1.processInstanceId,
          assignmentId: a1.assignmentId,
          token: a1.token,
          attempt: 0,
          reviewedIntegrationSha: c.integrated1,
          headSha: c.integrated1,
          observedTreeSha: c.tree1,
          worktreeDirty: false,
          verdict: 'QA_BLOCKED_VERIFICATION',
          criteriaChecks: [],
          commandEvidence: [],
          findings: [qaFinding],
          unavailableCheckIds: ['qa-e2e'],
        },
        c.qaSession1.bearer,
      );
      expect(badFindings.status).toBe(400);

      // Submit valid prerequisite-only QA_BLOCKED_VERIFICATION
      const blockPayload = {
        ...envelope('c5-block-1'),
        runId: c.runId,
        sessionId: a1.sessionId,
        generation: a1.generation,
        processInstanceId: a1.processInstanceId,
        assignmentId: a1.assignmentId,
        token: a1.token,
        attempt: 0,
        reviewedIntegrationSha: c.integrated1,
        headSha: c.integrated1,
        observedTreeSha: c.tree1,
        worktreeDirty: false,
        verdict: 'QA_BLOCKED_VERIFICATION',
        criteriaChecks: [],
        commandEvidence: [],
        findings: [],
        unavailableCheckIds: ['qa-e2e'],
      };
      const blocked = await c.request('qa_submit', blockPayload, c.qaSession1.bearer);
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
      expect(blocked.body).toMatchObject({
        verdict: 'QA_BLOCKED_VERIFICATION',
        unavailableCheckIds: ['qa-e2e'],
        findings: [],
      });

      // Exact lost-response replay returns cached response even though assignment is fenced & token rotated
      const replayed = await c.request('qa_submit', blockPayload, c.qaSession1.bearer);
      expect(replayed.status).toBe(200);
      expect(replayed.body).toEqual(blocked.body);

      // Late write with different requestId using old token fails with STALE_ASSIGNMENT
      const late = await c.request(
        'qa_submit',
        { ...blockPayload, requestId: 'c5-late-after-fence' },
        c.qaSession1.bearer,
      );
      expect(late.status).toBe(409);
      expect(late.body.code).toBe('STALE_ASSIGNMENT');

      // Run stays in_qa with zero rework, zero qaAttempt burn, zero qaReports, zero quarantines, zero PR
      const afterBlock = c.store.getSharedRun(tenant, c.runId)!;
      expect(afterBlock.qaState).toBe('in_qa');
      expect(afterBlock.qaAttempt).toBe(0);
      expect(afterBlock.reviewedIntegrationSha).toBe(c.integrated1);
      expect(afterBlock.reviewedIntegrationTreeSha).toBe(c.tree1);
      expect(afterBlock.waitReason).toBe('waiting_on_verification_checks');
      expect(afterBlock.qaReports).toBeUndefined();
      expect(afterBlock.coordination!.quarantines).toHaveLength(0);
      expect(c.pullRequests).toHaveLength(0);
      const fencedAsgn = afterBlock.coordination!.assignments.find(
        (a) => a.assignmentId === a1.assignmentId,
      )!;
      expect(fencedAsgn.state).toBe('fenced');
      expect(afterBlock.coordination!.verificationJobs).toHaveLength(1);
      const job = afterBlock.coordination!.verificationJobs![0]!;
      expect(job).toMatchObject({
        stage: 'qa',
        state: 'pending',
        checkId: 'qa-e2e',
        target: {
          kind: 'integrated_qa',
          qaAttempt: 0,
          integratedCommitSha: c.integrated1,
          integratedTreeSha: c.tree1,
        },
      });

      // Alternate check runner completes the QA verification job with Ed25519 attestation
      await c.executeQaCheckOnChecker(job.jobId, 'pass');

      // Passing check alone does NOT waive mandatory QA
      const afterCheck = c.store.getSharedRun(tenant, c.runId)!;
      expect(afterCheck.qaState).toBe('in_qa');
      expect(afterCheck.qaReports).toBeUndefined();
      expect(c.pullRequests).toHaveLength(0);
      const recoveredInv = afterCheck.coordination!.invitations.find(
        (inv) =>
          inv.kind === 'qa' &&
          inv.state === 'active' &&
          inv.stageCheckOutcomeSummary === 'all_passed',
      );
      expect(recoveredInv).toBeDefined();
      expect(recoveredInv!.eligibilityGeneration).toBeGreaterThan(1);
      expect(recoveredInv!.reviewedIntegrationSha).toBe(c.integrated1);
      expect(recoveredInv!.reviewedIntegrationTreeSha).toBe(c.tree1);
      expect(recoveredInv!.verificationJobIds).toEqual([job.jobId]);

      // Independent QA host claims recovered invitation and submits QA_PASS -> single PR delivered
      const a2 = await c.claimQa(c.qaSession2, 0, c.integrated1);
      expect(a2.sessionId).not.toBe(a1.sessionId);
      const passPayload = {
        ...envelope('c5-pass-after-recovery'),
        runId: c.runId,
        sessionId: a2.sessionId,
        generation: a2.generation,
        processInstanceId: a2.processInstanceId,
        assignmentId: a2.assignmentId,
        token: a2.token,
        attempt: 0,
        reviewedIntegrationSha: c.integrated1,
        headSha: c.integrated1,
        observedTreeSha: c.tree1,
        worktreeDirty: false,
        verdict: 'QA_PASS',
        criteriaChecks: [{ criterion: 'E2E', passed: true, evidence: 'verified' }],
        commandEvidence: [{ command: 'qa-e2e', exitCode: 0, evidence: 'ok' }],
        findings: [],
      };
      const passed = await c.request('qa_submit', passPayload, c.qaSession2.bearer);
      expect(passed.status, JSON.stringify(passed.body)).toBe(200);
      expect(passed.body).toMatchObject({
        verdict: 'QA_PASS',
        deliveryPr: { headSha: c.integrated1 },
      });
      expect(c.pullRequests).toHaveLength(1);
      expect(c.upsertPullRequest).toHaveBeenCalledTimes(1);

      // Replay QA_PASS returns identical response with no duplicate PR
      const passReplay = await c.request('qa_submit', passPayload, c.qaSession2.bearer);
      expect(passReplay.status).toBe(200);
      expect(passReplay.body).toEqual(passed.body);
      expect(c.upsertPullRequest).toHaveBeenCalledTimes(1);
    });
  }, 20_000);

  it('publishes assertion_failed QA recovery invitation, blocks QA_PASS, and reopens rework on QA_FAIL', async () => {
    await withC5Harness(kind, { qaChecks: ['qa-e2e'] }, async (c) => {
      const a1 = await c.claimQa(c.qaSession1, 0, c.integrated1);
      const blocked = await c.request(
        'qa_submit',
        {
          ...envelope('c5-fail-block'),
          runId: c.runId,
          sessionId: a1.sessionId,
          generation: a1.generation,
          processInstanceId: a1.processInstanceId,
          assignmentId: a1.assignmentId,
          token: a1.token,
          attempt: 0,
          reviewedIntegrationSha: c.integrated1,
          headSha: c.integrated1,
          observedTreeSha: c.tree1,
          worktreeDirty: false,
          verdict: 'QA_BLOCKED_VERIFICATION',
          criteriaChecks: [],
          commandEvidence: [],
          findings: [],
          unavailableCheckIds: ['qa-e2e'],
        },
        c.qaSession1.bearer,
      );
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
      const jobId = c.store.getSharedRun(tenant, c.runId)!.coordination!.verificationJobs![0]!
        .jobId;

      await c.executeQaCheckOnChecker(jobId, 'assertion_failure');

      const afterFail = c.store.getSharedRun(tenant, c.runId)!;
      expect(afterFail.qaState).toBe('in_qa');
      expect(afterFail.qaReports).toBeUndefined();
      expect(c.pullRequests).toHaveLength(0);
      const failedInv = afterFail.coordination!.invitations.find(
        (inv) =>
          inv.kind === 'qa' &&
          inv.state === 'active' &&
          inv.stageCheckOutcomeSummary === 'assertion_failed',
      );
      expect(failedInv).toBeDefined();
      expect(failedInv!.failedJobIds).toEqual([jobId]);

      const a2 = await c.claimQa(c.qaSession2, 0, c.integrated1);
      const passAttempt = await c.request(
        'qa_submit',
        {
          ...envelope('c5-pass-blocked-on-fail'),
          runId: c.runId,
          sessionId: a2.sessionId,
          generation: a2.generation,
          processInstanceId: a2.processInstanceId,
          assignmentId: a2.assignmentId,
          token: a2.token,
          attempt: 0,
          reviewedIntegrationSha: c.integrated1,
          headSha: c.integrated1,
          observedTreeSha: c.tree1,
          worktreeDirty: false,
          verdict: 'QA_PASS',
          criteriaChecks: [{ criterion: 'E2E', passed: true }],
          commandEvidence: [{ command: 'qa-e2e', exitCode: 0 }],
          findings: [],
        },
        c.qaSession2.bearer,
      );
      expect(passAttempt.status).toBe(409);
      expect(passAttempt.body.code).toBe('DEPENDENCY_BLOCKED');

      const realFail = await c.request(
        'qa_submit',
        {
          ...envelope('c5-real-qa-fail'),
          runId: c.runId,
          sessionId: a2.sessionId,
          generation: a2.generation,
          processInstanceId: a2.processInstanceId,
          assignmentId: a2.assignmentId,
          token: a2.token,
          attempt: 0,
          reviewedIntegrationSha: c.integrated1,
          headSha: c.integrated1,
          observedTreeSha: c.tree1,
          worktreeDirty: false,
          verdict: 'QA_FAIL',
          criteriaChecks: [{ criterion: 'E2E', passed: false, evidence: 'failed on checker' }],
          commandEvidence: [{ command: 'qa-e2e', exitCode: 1, evidence: 'assertion_failed' }],
          findings: [qaFinding],
        },
        c.qaSession2.bearer,
      );
      expect(realFail.status, JSON.stringify(realFail.body)).toBe(200);
      const afterQaFail = c.store.getSharedRun(tenant, c.runId)!;
      expect(afterQaFail.qaState).toBe('failed');
      expect(afterQaFail.qaAttempt).toBe(1);
      expect(afterQaFail.qaReports).toEqual([
        expect.objectContaining({ verdict: 'QA_FAIL', findings: [qaFinding] }),
      ]);
      expect(c.store.getTask(tenant, c.intTaskId)?.state).toBe('ready');
      expect(c.store.getTask(tenant, c.intTaskId)?.attempt).toBe(1);
      expect(c.pullRequests).toHaveLength(0);
    });
  }, 20_000);

  it('supersedes prior qa jobs and blocks prior pass/evidence when integration commit/tree changes', async () => {
    await withC5Harness(kind, { qaChecks: ['qa-e2e'] }, async (c) => {
      const a1 = await c.claimQa(c.qaSession1, 0, c.integrated1);
      const blocked = await c.request(
        'qa_submit',
        {
          ...envelope('c5-sup-block'),
          runId: c.runId,
          sessionId: a1.sessionId,
          generation: a1.generation,
          processInstanceId: a1.processInstanceId,
          assignmentId: a1.assignmentId,
          token: a1.token,
          attempt: 0,
          reviewedIntegrationSha: c.integrated1,
          headSha: c.integrated1,
          observedTreeSha: c.tree1,
          worktreeDirty: false,
          verdict: 'QA_BLOCKED_VERIFICATION',
          criteriaChecks: [],
          commandEvidence: [],
          findings: [],
          unavailableCheckIds: ['qa-e2e'],
        },
        c.qaSession1.bearer,
      );
      expect(blocked.status).toBe(200);
      const oldJobId = c.store.getSharedRun(tenant, c.runId)!.coordination!.verificationJobs![0]!
        .jobId;
      await c.executeQaCheckOnChecker(oldJobId, 'pass');

      // Advance integration branch to a new commit/tree
      const { sha2, tree2 } = await c.commitIntegrated2();
      const oldJobBefore = c.store.getSharedRun(tenant, c.runId)!.coordination!
        .verificationJobs![0]!;
      const prevEligGen = oldJobBefore.eligibilityGeneration;

      // Update run integration pin to simulate changed integration commit/tree
      const run = c.store.getSharedRun(tenant, c.runId)!;
      run.reviewedIntegrationSha = sha2;
      run.reviewedIntegrationTreeSha = tree2;
      c.store.putSharedRun(run);
      c.store.upsertRunGitState({
        tenantId: tenant,
        crewRunId: c.runId,
        baseBranch: 'main',
        baseSha: c.baseSha,
        integrationBranch: `postbox/run-${c.runId}`,
        integrationSha: sha2,
        updatedAt: new Date(c.clock.now().getTime()).toISOString(),
      });

      // Attempting to pass QA for the old integration fails closed
      const staleInb = await c.request(
        'inbox',
        {
          contractVersion: '1.0',
          correlationId: 'correlation',
          scopeId: 'scope',
          sessionId: c.qaSession2.sessionId,
          generation: c.qaSession2.generation,
          waitMs: 0,
          limit: 20,
          role: 'qa',
        },
        c.qaSession2.bearer,
      );
      expect(staleInb.status).toBe(200);
      expect((staleInb.body.deliveries as unknown[]) ?? []).toHaveLength(0);

      // Trigger advanceDelivery via QA_FAIL or direct internal helper check: prior job gets superseded
      // Reset integration sha on run back to integrated1 then submit remote sha2 change via service reconcile/delivery
      const resetRun = c.store.getSharedRun(tenant, c.runId)!;
      resetRun.reviewedIntegrationSha = c.integrated1;
      resetRun.reviewedIntegrationTreeSha = c.tree1;
      c.store.putSharedRun(resetRun);
      await expect(
        (
          c.services.shared as unknown as {
            advanceDelivery: (auth: () => unknown, corr: string, op: string) => Promise<void>;
            reconcileAuthority: (runId: string) => unknown;
          }
        ).advanceDelivery(
          () => ({
            scope: c.store.getSharedScope(tenant, 'scope')!,
            metadata: c.store.getSharedRun(tenant, c.runId)!,
            run: c.store.getCrewRun(tenant, c.runId)!,
            coordination: c.store.getSharedRun(tenant, c.runId)!.coordination!,
          }),
          'c5-drift',
          'reconcile',
        ),
      ).rejects.toMatchObject({ code: 'STALE_REVISION' });
      const afterDrift = c.store.getSharedRun(tenant, c.runId)!;
      const oldJobAfter = afterDrift.coordination!.verificationJobs!.find(
        (j) => j.jobId === oldJobId,
      )!;
      expect(oldJobAfter.state).toBe('superseded');
      expect(oldJobAfter.eligibilityGeneration).toBeGreaterThan(prevEligGen);
      expect(c.pullRequests).toHaveLength(0);
    });
  }, 20_000);

  it('enforces legacy 403 FORBIDDEN for QA_BLOCKED_VERIFICATION without policy and preserves REVIEWER_MODIFIED_TREE quarantine', async () => {
    await withC5Harness(kind, { withPolicy: false, includeChecker: false }, async (c) => {
      const a1 = await c.claimQa(c.qaSession1, 0, c.integrated1);
      // Dirty QA checkout on QA_BLOCKED_VERIFICATION still fences with REVIEWER_MODIFIED_TREE quarantine
      const dirty = await c.request(
        'qa_submit',
        {
          ...envelope('c5-legacy-dirty'),
          runId: c.runId,
          sessionId: a1.sessionId,
          generation: a1.generation,
          processInstanceId: a1.processInstanceId,
          assignmentId: a1.assignmentId,
          token: a1.token,
          attempt: 0,
          reviewedIntegrationSha: c.integrated1,
          headSha: c.integrated1,
          observedTreeSha: c.tree1,
          worktreeDirty: true,
          verdict: 'QA_BLOCKED_VERIFICATION',
          criteriaChecks: [],
          commandEvidence: [],
          findings: [],
          unavailableCheckIds: ['qa-e2e'],
        },
        c.qaSession1.bearer,
      );
      expect(dirty.status).toBe(409);
      expect(dirty.body.message).toContain('REVIEWER_MODIFIED_TREE');
      expect(c.store.getSharedRun(tenant, c.runId)!.coordination!.quarantines).toHaveLength(1);

      // Clean checkout on legacy run without effectiveVerificationPolicy returns 403 FORBIDDEN
      const a2 = await c.claimQa(c.qaSession2, 1, c.integrated1);
      const legacyBlock = await c.request(
        'qa_submit',
        {
          ...envelope('c5-legacy-block'),
          runId: c.runId,
          sessionId: a2.sessionId,
          generation: a2.generation,
          processInstanceId: a2.processInstanceId,
          assignmentId: a2.assignmentId,
          token: a2.token,
          attempt: 1,
          reviewedIntegrationSha: c.integrated1,
          headSha: c.integrated1,
          observedTreeSha: c.tree1,
          worktreeDirty: false,
          verdict: 'QA_BLOCKED_VERIFICATION',
          criteriaChecks: [],
          commandEvidence: [],
          findings: [],
          unavailableCheckIds: ['qa-e2e'],
        },
        c.qaSession2.bearer,
      );
      expect(legacyBlock.status).toBe(403);
      expect(legacyBlock.body.code).toBe('FORBIDDEN');
    });
  }, 20_000);
});
