import { GitHubFailure, type GitHubClient, type GitHubIssue } from '../adapters/github';
import { GitGuardError, sanitizeSubtaskMessage } from '../adapters/git-guards';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import type {
  DeliveryPullRequest,
  FollowUpIssueRecord,
  QaVerificationReport,
  SharedCheck,
  SharedGitHubExtendedApi,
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

interface DeliveryRun extends SharedRunRecord {
  /** A retained claim requires readback before any caller can publish this identity again. */
  deliveryWriteClaims?: string[];
}

function updateWriteClaim(input: DeliveryInput, key: string, action: 'claim' | 'release'): boolean {
  const { store, tenantId, runId, scope } = input;
  return store.transaction(() => {
    if (action === 'claim') input.authorize();
    const run: DeliveryRun | undefined = store.getSharedRun(tenantId, runId);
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
  const matches = await github.listPullRequests(scope, headBranch, baseBranch);
  authorize();
  if (matches.length > 1)
    throw new PostboxError('CONFLICT', 'multiple pull requests for the run branch');
  const existing = matches[0];
  if (
    existing &&
    (existing.headBranch !== headBranch ||
      existing.baseBranch !== baseBranch ||
      existing.headSha !== headSha)
  )
    throw new PostboxError(
      'CONFLICT',
      'existing pull request does not match the verified integration commit',
    );

  const followUpIssues = await deliverFollowUps(github, input);
  authorize();
  const pullRequest = {
    title: sanitizeSubtaskMessage(input.title.trim().replace(/\s+/g, ' ')),
    body: renderDeliveryPrBody({ ...input, followUpIssues }),
    headBranch,
    headSha,
    baseBranch,
    ...(existing ? { number: existing.number } : {}),
  };
  const prClaim = `pull-request:${headBranch}`;
  if (existing) updateWriteClaim(input, prClaim, 'claim');
  const pr = existing
    ? await github.upsertPullRequest(scope, pullRequest, authorize)
    : await createOnce(input, prClaim, (authorizeWrite) =>
        github.upsertPullRequest!(scope, pullRequest, authorizeWrite),
      );
  authorize();
  if (
    !issueNumber(pr.number) ||
    !pr.url ||
    pr.headBranch !== headBranch ||
    pr.headSha !== headSha ||
    pr.baseBranch !== baseBranch ||
    (existing && pr.number !== existing.number)
  )
    throw new PostboxError(
      'UNCERTAIN',
      'pull request does not match the verified integration commit',
    );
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
