import {
  GitHubFailure,
  GitHubPullRequestCreateConflict,
  type GitHubClient,
  type GitHubIssue,
} from '../adapters/github';
import { GitGuardError, sanitizeSubtaskMessage } from '../adapters/git-guards';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import type {
  DeliveryPullRequest,
  FollowUpIssueRecord,
  QaVerificationReport,
  SharedCheck,
  SharedGitHubExtendedApi,
  SharedGitHubPullRequest,
  SharedOutcomeRecord,
  SharedQaSubmitInput,
  SharedRepositoryIdentity,
  SharedRunRecord,
  VerificationCheckResult,
} from '../domain/shared';
import type { ReviewFinding, TaskDecisionRecord } from '../domain/wave1-types';
import type { Store } from '../store/store';
import { escapeMarkdown } from './shared-github';

type QaSubmission = QaVerificationReport &
  Pick<SharedQaSubmitInput, 'headSha' | 'observedTreeSha' | 'worktreeDirty'>;

function blockingFinding(finding: ReviewFinding): boolean {
  return (
    finding.severity === 'P1' ||
    (finding.severity === 'P2' && (finding.inDiff || finding.disposition === 'blocking'))
  );
}

export function assertQaVerificationCoordinates(
  submission: Pick<QaSubmission, 'runId' | 'attempt' | 'reviewedIntegrationSha'> & {
    verificationResults?: readonly VerificationCheckResult[];
  },
  scopeId: string,
  expectedTreeSha: string,
): void {
  const results = submission.verificationResults;
  if (!results || results.length === 0) return;
  for (const result of results) {
    if (
      result.stage !== 'qa' ||
      result.target.kind !== 'integrated_qa' ||
      result.target.scopeId !== scopeId ||
      result.target.runId !== submission.runId ||
      result.target.qaAttempt !== submission.attempt ||
      result.target.integratedCommitSha !== submission.reviewedIntegrationSha ||
      result.target.integratedTreeSha !== expectedTreeSha
    ) {
      throw new PostboxError(
        'CONFLICT',
        'verification result coordinates do not match QA envelope',
      );
    }
  }
}

export function validateQaSubmission(
  submission: QaSubmission,
  expectedTreeSha: string,
): QaVerificationReport {
  const {
    runId,
    attempt,
    reviewedIntegrationSha,
    verdict,
    criteriaChecks,
    commandEvidence,
    findings,
  } = submission;
  if (
    submission.worktreeDirty ||
    submission.headSha !== reviewedIntegrationSha ||
    submission.observedTreeSha !== expectedTreeSha
  ) {
    throw new GitGuardError(
      'REVIEWER_MODIFIED_TREE',
      'QA changed the worktree or its pinned integration commit',
    );
  }
  const failedCriterion = criteriaChecks.some((check) => !check.passed);
  const hasBlocker = findings.some(blockingFinding);
  if (verdict === 'QA_PASS') {
    if (
      criteriaChecks.length === 0 ||
      failedCriterion ||
      commandEvidence.length === 0 ||
      commandEvidence.some(({ exitCode }) => exitCode !== 0) ||
      hasBlocker
    )
      throw new PostboxError(
        'BAD_REQUEST',
        'QA_PASS requires passing criteria and commands with no blocking findings',
      );
  } else if (!failedCriterion && !hasBlocker) {
    throw new PostboxError(
      'BAD_REQUEST',
      'QA_FAIL requires a failed criterion or a blocking finding',
    );
  }
  return {
    runId,
    attempt,
    reviewedIntegrationSha,
    verdict,
    criteriaChecks,
    commandEvidence,
    findings,
  };
}

type OutcomeDecisions = Pick<SharedOutcomeRecord, 'taskId' | 'attempt' | 'outcome' | 'decisions'>;

export function buildSharedDecisionsDigest(
  records: readonly TaskDecisionRecord[],
  outcomes: readonly OutcomeDecisions[],
): TaskDecisionRecord[] {
  const latestByTask = new Map<string, OutcomeDecisions>();
  for (const outcome of outcomes) {
    const prior = latestByTask.get(outcome.taskId);
    if (!prior || prior.attempt < outcome.attempt) latestByTask.set(outcome.taskId, outcome);
  }
  const key = (
    taskId: string | null,
    choice: string,
    rationale: string,
    alternatives: readonly string[],
  ) => JSON.stringify([taskId, choice, rationale, alternatives]);
  const activeKeys = new Set<string>();
  for (const outcome of latestByTask.values()) {
    if (outcome.outcome !== 'completed') continue;
    for (const decision of outcome.decisions ?? []) {
      activeKeys.add(key(outcome.taskId, decision.what, decision.why, [decision.alternative]));
    }
  }
  // The ledger has no attempt column. The winning outcome carries the exact tactical choices.
  const winning = new Map<string, TaskDecisionRecord>();
  const recordKey = (record: TaskDecisionRecord) =>
    key(record.taskId, record.choice, record.rationale, record.alternativesRejected);
  for (const record of records) {
    if (record.decisionClass !== 'B') continue;
    const id = recordKey(record);
    const prior = winning.get(id);
    if (activeKeys.has(id) && (!prior || record.createdAt >= prior.createdAt))
      winning.set(id, record);
  }
  return records.filter(
    (record) => record.decisionClass === 'C' || winning.get(recordKey(record)) === record,
  );
}

const markdown = (text: string) =>
  escapeMarkdown(sanitizeSubtaskMessage(text).trim().replace(/\s+/g, ' '));

export function renderDecisionsAndAssumptionsMarkdown(
  decisions: readonly TaskDecisionRecord[],
): string {
  const lines = decisions.map(
    ({ taskId, decisionClass, choice, rationale, alternativesRejected, decidedBy }) => {
      const label = `[${markdown(taskId ?? 'Run')} · ${decisionClass}]`;
      const alternatives = alternativesRejected.length
        ? ` (alt: ${alternativesRejected.map(markdown).join(', ')})`
        : '';
      const actor = decisionClass === 'C' ? ` — ${markdown(decidedBy)}` : '';
      return `- ${label} ${markdown(choice)} — ${markdown(rationale)}${alternatives}${actor}`;
    },
  );
  return [
    '## Decisions & Assumptions',
    '',
    ...(lines.length ? lines : ['No recorded decisions.']),
  ].join('\n');
}

export function sanitizeSubtaskClosureKeywords(
  text: string,
  parentIssueNumber: number,
  scope: Pick<SharedRepositoryIdentity, 'owner' | 'repository'>,
): string {
  const repository = `${scope.owner}/${scope.repository}`.toLowerCase();
  return text.replace(
    /\b(?:clos(?:e|es|ed)|fix(?:es|ed)?|resolv(?:e|es|ed))(?::)?\s+((?:([\w.-]+\/[\w.-]+))?#([1-9]\d*))\b/gi,
    (match, reference: string, qualifier: string | undefined, issueNumber: string) =>
      issueNumber === String(parentIssueNumber) &&
      (!qualifier || qualifier.toLowerCase() === repository)
        ? `Refs ${reference}`
        : match,
  );
}

interface DeliveryBodyInput {
  summary: string;
  parentIssueNumber: number;
  childIssueNumbers?: readonly number[];
  qaReport?: QaVerificationReport;
  checks?: readonly SharedCheck[];
  decisions: readonly TaskDecisionRecord[];
  followUpIssues: readonly FollowUpIssueRecord[];
}

export function renderDeliveryPrBody(input: DeliveryBodyInput): string {
  const { qaReport, decisions, followUpIssues } = input;
  const childClosureLines = [
    ...new Set(
      (input.childIssueNumbers ?? []).filter(
        (value) => Number.isSafeInteger(value) && value > 0 && value !== input.parentIssueNumber,
      ),
    ),
  ]
    .sort((a, b) => a - b)
    .map((childIssueNumber) => `Closes #${childIssueNumber}`);
  const recordedEvidence = (evidence: string | undefined) =>
    evidence ? ` — ${markdown(evidence)}` : '';
  const verification = (input.checks ?? []).map(
    ({ name, status }) => `- ${markdown(name)} — ${status}`,
  );
  if (qaReport) {
    verification.push(
      `${qaReport.verdict} on ${markdown(qaReport.reviewedIntegrationSha)} (attempt ${qaReport.attempt})`,
      '',
      ...qaReport.criteriaChecks.map(
        ({ criterion, passed, evidence }) =>
          `- ${markdown(criterion)} — ${passed ? 'passed' : 'failed'}${recordedEvidence(evidence)}`,
      ),
      ...qaReport.commandEvidence.map(
        ({ command, exitCode, evidence }) =>
          `- ${markdown(command)} — exit ${exitCode}${recordedEvidence(evidence)}`,
      ),
    );
  } else {
    verification.push('QA stage disabled for this run. Delivery follows Code Review SHIP.');
  }
  return [
    '## Summary',
    '',
    markdown(input.summary),
    '',
    '## Verification & QA',
    '',
    ...verification,
    '',
    renderDecisionsAndAssumptionsMarkdown(decisions),
    '',
    '## Follow-Up Issues',
    '',
    ...(followUpIssues.length
      ? followUpIssues.map(({ issueNumber }) => `- #${issueNumber}`)
      : ['None.']),
    '',
    `Closes #${input.parentIssueNumber}`,
    ...childClosureLines,
  ].join('\n');
}

type DeliveryGitHub = Pick<GitHubClient, 'listIssues' | 'createIssue'> &
  Pick<SharedGitHubExtendedApi, 'listPullRequests' | 'upsertPullRequest'>;

interface DeliveryInput extends Omit<DeliveryBodyInput, 'followUpIssues'> {
  scope: SharedRepositoryIdentity & { scopeId: string };
  tenantId: string;
  store: Store;
  runId: string;
  title: string;
  baseBranch: string;
  headSha: string;
  findings: readonly ReviewFinding[];
  qaStage?: 'required' | 'off';
  verifiedQaChecksDigest?: string;
  clock: Clock;
  authorize: () => void;
}

const markerId = /^[A-Za-z0-9_-]{1,128}$/;
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const issueNumber = (value: number) => Number.isSafeInteger(value) && value > 0;

function updateWriteClaim(input: DeliveryInput, key: string, action: 'claim' | 'release'): boolean {
  const { store, tenantId, runId, scope } = input;
  return store.transaction(() => {
    if (action === 'claim') input.authorize();
    const run = store.getSharedRun(tenantId, runId);
    if (!run || run.scopeId !== scope.scopeId)
      throw new PostboxError('STALE_REVISION', 'GitHub delivery run or scope changed');
    const claims = run.deliveryWriteClaims ?? [];
    const claimed = claims.includes(key);
    if (action === 'claim' && claimed) return false;
    run.deliveryWriteClaims =
      action === 'claim' ? [...claims, key] : claims.filter((claim) => claim !== key);
    store.putSharedRun(run);
    return true;
  });
}

async function createOnce<T>(
  input: DeliveryInput,
  key: string,
  create: (authorize: () => void) => Promise<T>,
): Promise<T> {
  if (!updateWriteClaim(input, key, 'claim'))
    throw new PostboxError('UNCERTAIN', 'waiting for GitHub readback of an earlier create');
  let writeAuthorized = false;
  try {
    return await create(() => {
      input.authorize();
      writeAuthorized = true;
    });
  } catch (error) {
    // Once the request can have reached GitHub, missing readback does not prove absence.
    if (!writeAuthorized || (error instanceof GitHubFailure && error.definitive))
      updateWriteClaim(input, key, 'release');
    throw error;
  }
}

const PR_CREATE_SETTLE_MS = 60_000;
const PR_CREATE_MAX_ATTEMPTS = 3;
type PrWriteClaim = NonNullable<SharedRunRecord['deliveryWriteClaimMetadata']>[string];
interface PrClaimSnapshot {
  claimed: boolean;
  metadata?: PrWriteClaim;
}
interface PrClaimReadback extends PrClaimSnapshot {
  startedAt: number;
}
// Persisted attempt IDs let separate Store instances share this guard. On restart,
// readback and the settle window govern recovery of requests whose result was lost.
const activePrCreates = new Set<string>();

function deliveryRun(input: DeliveryInput): SharedRunRecord {
  const run = input.store.getSharedRun(input.tenantId, input.runId);
  if (!run || run.scopeId !== input.scope.scopeId)
    throw new PostboxError('STALE_REVISION', 'GitHub delivery run or scope changed');
  return run;
}

function prClaimSnapshot(run: SharedRunRecord, key: string): PrClaimSnapshot {
  const metadata = run.deliveryWriteClaimMetadata?.[key];
  return {
    claimed: run.deliveryWriteClaims?.includes(key) ?? false,
    ...(metadata ? { metadata: { ...metadata } } : {}),
  };
}

function samePrClaim(left: PrClaimSnapshot, right: PrClaimSnapshot): boolean {
  return (
    left.claimed === right.claimed &&
    left.metadata?.claimedAt === right.metadata?.claimedAt &&
    left.metadata?.attempts === right.metadata?.attempts &&
    left.metadata?.attemptId === right.metadata?.attemptId &&
    left.metadata?.verifiedAt === right.metadata?.verifiedAt
  );
}

function preparePrReadback(input: DeliveryInput, key: string): PrClaimReadback {
  return input.store.transaction(() => {
    input.authorize();
    const run = deliveryRun(input);
    if (run.deliveryWriteClaims?.includes(key) && !run.deliveryWriteClaimMetadata?.[key]) {
      // Old claims have no known request time. Start one conservative settle window,
      // consuming the original attempt, and persist it before any asynchronous read.
      run.deliveryWriteClaimMetadata = {
        ...run.deliveryWriteClaimMetadata,
        [key]: { attempts: 1, claimedAt: input.clock.now().toISOString() },
      };
      input.store.putSharedRun(run);
    }
    return { ...prClaimSnapshot(run, key), startedAt: input.clock.now().getTime() };
  });
}

function reservePrCreate(
  input: DeliveryInput,
  key: string,
  readbackClaim: PrClaimReadback,
): PrWriteClaim {
  const reservation = input.store.transaction(() => {
    input.authorize();
    const run = deliveryRun(input);
    const current = prClaimSnapshot(run, key);
    const metadata = current.metadata;
    if (
      run.deliveryPr ||
      metadata?.verifiedAt ||
      !samePrClaim(current, readbackClaim) ||
      (metadata?.attemptId && activePrCreates.has(metadata.attemptId))
    )
      return undefined;
    const now = input.clock.now();
    if (metadata) {
      const settlesAt = Date.parse(metadata.claimedAt) + PR_CREATE_SETTLE_MS;
      // An empty read started before settling cannot establish absence afterward.
      if (!(now.getTime() >= settlesAt && readbackClaim.startedAt >= settlesAt)) return undefined;
      if (metadata.attempts >= PR_CREATE_MAX_ATTEMPTS) {
        run.waitReason = 'waiting_on_operator_triage';
        input.store.putSharedRun(run);
        return undefined;
      }
    }
    const next: PrWriteClaim = {
      attempts: (metadata?.attempts ?? 0) + 1,
      claimedAt: now.toISOString(),
      attemptId: newId(),
    };
    run.deliveryWriteClaimMetadata = { ...run.deliveryWriteClaimMetadata, [key]: next };
    if (!current.claimed) run.deliveryWriteClaims = [...(run.deliveryWriteClaims ?? []), key];
    input.store.putSharedRun(run);
    return next;
  });
  // Throw outside the transaction so an exhausted budget's triage state is committed.
  if (!reservation)
    throw new PostboxError('UNCERTAIN', 'waiting for GitHub readback of an earlier PR create');
  return reservation;
}

async function createPullRequestOnce(
  input: DeliveryInput,
  key: string,
  readbackClaim: PrClaimReadback,
  create: (authorize: () => void) => Promise<SharedGitHubPullRequest>,
): Promise<SharedGitHubPullRequest> {
  const reservation = reservePrCreate(input, key, readbackClaim);
  activePrCreates.add(reservation.attemptId!);
  try {
    return await create(() => {
      input.authorize();
      const run = deliveryRun(input);
      if (
        run.deliveryPr ||
        !samePrClaim(prClaimSnapshot(run, key), { claimed: true, metadata: reservation })
      )
        throw new PostboxError('STALE_REVISION', 'GitHub PR create claim changed');
    });
  } finally {
    // Every reserved attempt remains consumed, including definitive validation errors.
    activePrCreates.delete(reservation.attemptId!);
  }
}

function verifyPrClaim(input: DeliveryInput, key: string): void {
  input.store.transaction(() => {
    input.authorize();
    const run = deliveryRun(input);
    const now = input.clock.now().toISOString();
    const metadata = run.deliveryWriteClaimMetadata?.[key];
    run.deliveryWriteClaimMetadata = {
      ...run.deliveryWriteClaimMetadata,
      [key]: {
        ...(metadata ?? { attempts: 0, claimedAt: now }),
        verifiedAt: metadata?.verifiedAt ?? now,
      },
    };
    run.deliveryWriteClaims = (run.deliveryWriteClaims ?? []).filter((claim) => claim !== key);
    input.store.putSharedRun(run);
  });
}

function matchingPullRequest(
  matches: SharedGitHubPullRequest[],
  headBranch: string,
  baseBranch: string,
  headSha: string,
): SharedGitHubPullRequest | undefined {
  if (matches.length > 1)
    throw new PostboxError('CONFLICT', 'multiple pull requests for the run branch');
  const existing = matches[0];
  if (
    existing &&
    (!issueNumber(existing.number) ||
      !existing.url ||
      existing.headBranch !== headBranch ||
      existing.baseBranch !== baseBranch ||
      existing.headSha !== headSha)
  )
    throw new PostboxError(
      'CONFLICT',
      'existing pull request does not match the verified integration commit',
    );
  return existing;
}

function verifyDeliveryPullRequest(
  input: DeliveryInput,
  pr: SharedGitHubPullRequest,
  headBranch: string,
  expectedNumber?: number,
): void {
  input.authorize();
  if (
    !issueNumber(pr.number) ||
    !pr.url ||
    pr.headBranch !== headBranch ||
    pr.headSha !== input.headSha ||
    pr.baseBranch !== input.baseBranch ||
    (expectedNumber !== undefined && pr.number !== expectedNumber)
  )
    throw new PostboxError(
      'UNCERTAIN',
      'pull request does not match the verified integration commit',
    );
  verifyPrClaim(input, `pull-request:${headBranch}`);
}

async function deliverFollowUps(
  github: DeliveryGitHub,
  input: DeliveryInput,
): Promise<FollowUpIssueRecord[]> {
  const { authorize, scope, runId, parentIssueNumber } = input;
  const findings = new Map<string, ReviewFinding>();
  for (const finding of [...input.findings, ...(input.qaReport?.findings ?? [])]) {
    if (finding.severity === 'P2' && !finding.inDiff && !blockingFinding(finding))
      findings.set(finding.id, finding);
  }
  if (findings.size === 0) return [];

  authorize();
  const issues = await github.listIssues(scope);
  authorize();
  const result: FollowUpIssueRecord[] = [];
  for (const [findingId, finding] of findings) {
    const markerFindingId = markerId.test(findingId)
      ? findingId
      : `%${Buffer.from(findingId, 'utf16le').toString('base64url')}`;
    const marker = `<!-- postbox-followup:${runId}:${markerFindingId} -->`;
    const matchesMarker = (issue: GitHubIssue) =>
      issue.appCreator &&
      !issue.pullRequest &&
      issue.number !== parentIssueNumber &&
      issue.body.split(/\r?\n/, 1)[0] === marker;
    const matches = issues.filter(matchesMarker);
    if (matches.length > 1) throw new PostboxError('CONFLICT', 'multiple App follow-up markers');
    let issue = matches[0];
    if (!issue) {
      const location = finding.filePath
        ? `Location ${markdown(finding.filePath)}${finding.line ? `, line ${finding.line}` : ''}`
        : '';
      const body = [
        marker,
        '',
        markdown(finding.detail),
        '',
        ...(location ? [location, ''] : []),
        `Refs #${parentIssueNumber}`,
      ].join('\n');
      issue = await createOnce(input, marker, (authorizeWrite) =>
        github.createIssue(scope, sanitizeSubtaskMessage(finding.title), body, authorizeWrite),
      );
      authorize();
    } else {
      updateWriteClaim(input, marker, 'claim');
    }
    if (!matchesMarker(issue) || !issueNumber(issue.number))
      throw new PostboxError('UNCERTAIN', 'follow-up issue identity could not be verified');
    result.push({
      findingId,
      issueId: issue.id,
      issueNumber: issue.number,
      issueUrl: `https://github.com/${encodeURIComponent(scope.owner)}/${encodeURIComponent(scope.repository)}/issues/${issue.number}`,
    });
  }
  return result;
}

/** The caller fences remote writes to the current delivery attempt using authorize. */
export async function deliverVerifiedPullRequest(
  github: DeliveryGitHub,
  input: DeliveryInput,
): Promise<{ deliveryPr: DeliveryPullRequest; followUpIssues: FollowUpIssueRecord[] }> {
  const { scope, authorize, runId, baseBranch, headSha, qaReport } = input;
  if (!markerId.test(runId) || !issueNumber(input.parentIssueNumber) || !sha.test(headSha))
    throw new PostboxError('BAD_REQUEST', 'invalid GitHub delivery identity');
  if (
    qaReport
      ? qaReport.verdict !== 'QA_PASS' ||
        qaReport.runId !== runId ||
        qaReport.reviewedIntegrationSha !== headSha
      : input.qaStage !== 'off'
  )
    throw new PostboxError(
      'CONFLICT',
      'delivery requires QA_PASS for the pinned integration commit',
    );
  const runRecord = input.store.getSharedRun(input.tenantId, runId);
  if (runRecord?.effectiveVerificationPolicy) {
    const policy = runRecord.effectiveVerificationPolicy;
    const pinnedQa = [
      ...new Set([...(runRecord.qaChecks ?? []), ...(policy.stageChecks?.qa ?? [])]),
    ];
    const hasPathQaRules = policy.rules.some(
      (rule) =>
        Boolean(rule.requireChecks?.length) &&
        Boolean(rule.match.paths?.length) &&
        (!rule.match.roles?.length || rule.match.roles.includes('qa')),
    );
    const qaVerificationRequired = pinnedQa.length > 0 || hasPathQaRules;
    if (qaVerificationRequired) {
      if (input.qaStage === 'off') {
        throw new PostboxError(
          'DEPENDENCY_BLOCKED',
          'cannot deliver PR when QA verification checks apply and qaStage is off',
        );
      }
      if (
        !qaReport ||
        runRecord.qaState !== 'passed' ||
        runRecord.reviewedIntegrationSha !== headSha ||
        !runRecord.reviewedIntegrationTreeSha
      ) {
        throw new PostboxError(
          'CONFLICT',
          'verified QA integration commit or tree does not match delivery commit',
        );
      }
      const matchingJobs = (runRecord.coordination?.verificationJobs ?? []).filter(
        (job) =>
          job.stage === 'qa' &&
          job.state !== 'superseded' &&
          job.scopeId === scope.scopeId &&
          job.runId === runId &&
          job.policyDigest === policy.policyDigest &&
          job.target.kind === 'integrated_qa' &&
          job.target.qaAttempt === qaReport.attempt &&
          job.target.integratedCommitSha === headSha &&
          job.target.integratedTreeSha === runRecord.reviewedIntegrationTreeSha,
      );
      if (
        matchingJobs.length === 0 ||
        matchingJobs.some((job) => job.state !== 'passed') ||
        pinnedQa.some(
          (checkId) =>
            !matchingJobs.some((job) => job.checkId === checkId && job.state === 'passed'),
        ) ||
        (input.verifiedQaChecksDigest !== undefined &&
          matchingJobs.some((job) => job.requiredChecksDigest !== input.verifiedQaChecksDigest))
      ) {
        throw new PostboxError(
          'DEPENDENCY_BLOCKED',
          'delivery requires passing QA verification checks for the exact integration commit and tree',
        );
      }
    }
  }
  authorize();
  if (!github.listPullRequests || !github.upsertPullRequest)
    throw new PostboxError('UNSUPPORTED_CAPABILITY', 'GitHub pull request delivery is unavailable');

  const headBranch = `postbox/run-${runId}`;
  const prClaim = `pull-request:${headBranch}`;
  const readbackClaim = preparePrReadback(input, prClaim);
  const matches = await github.listPullRequests(scope, headBranch, baseBranch, { fresh: true });
  authorize();
  let existing = matchingPullRequest(matches, headBranch, baseBranch, headSha);
  const retained = deliveryRun(input).preparationDeliveryPr;
  if (retained && (!existing || existing.number !== retained.prNumber))
    throw new PostboxError(
      'UNCERTAIN',
      'waiting for the original preparation recovery PR readback',
    );
  if (existing) verifyPrClaim(input, prClaim);

  const followUpIssues = await deliverFollowUps(github, input);
  authorize();
  const pullRequest = {
    title: sanitizeSubtaskMessage(input.title.trim().replace(/\s+/g, ' ')),
    body: renderDeliveryPrBody({ ...input, followUpIssues }),
    headBranch,
    headSha,
    baseBranch,
  };
  let pr: SharedGitHubPullRequest;
  if (existing) {
    pr = await github.upsertPullRequest(
      scope,
      { ...pullRequest, number: existing.number },
      authorize,
    );
  } else {
    try {
      pr = await createPullRequestOnce(input, prClaim, readbackClaim, async (authorizeWrite) => {
        const created = await github.upsertPullRequest!(scope, pullRequest, authorizeWrite);
        // Keep the live-call guard until successful verification has fenced every
        // delayed empty readback, including when the POST outlived its settle window.
        verifyDeliveryPullRequest(input, created, headBranch);
        return created;
      });
    } catch (error) {
      if (!(error instanceof GitHubPullRequestCreateConflict)) throw error;
      authorize();
      const readback = await github.listPullRequests(scope, headBranch, baseBranch, {
        fresh: true,
      });
      authorize();
      existing = matchingPullRequest(readback, headBranch, baseBranch, headSha);
      if (!existing) throw error;
      verifyPrClaim(input, prClaim);
      pr = await github.upsertPullRequest(
        scope,
        { ...pullRequest, number: existing.number },
        authorize,
      );
    }
  }
  authorize();
  if (existing) verifyDeliveryPullRequest(input, pr, headBranch, existing.number);
  const deliveryPr = {
    runId,
    prNumber: pr.number,
    prUrl: pr.url,
    headBranch,
    headSha,
    baseBranch,
    updatedAt: input.clock.now().toISOString(),
  };
  return { deliveryPr, followUpIssues };
}
