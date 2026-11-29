import { PostboxError } from './errors';
import type { TaskState } from './taskgraph';
import type {
  FindingSeverity,
  ReviewFinding,
  ReviewFindingClass,
  ReviewFindingDisposition,
} from './wave1-types';

export type ReviewDecision = 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK';

export class ContradictoryVerdictError extends PostboxError {
  constructor(reason: string) {
    super('CONFLICT', `CONTRADICTORY_VERDICT: ${reason}`);
  }
}

export type ReviewFindingInput =
  | (Omit<ReviewFinding, 'inDiff'> & { inDiff?: boolean })
  | {
      severity: FindingSeverity;
      file: string;
      line?: number;
      summary: string;
      inDiff?: boolean;
      class?: ReviewFindingClass;
    };

export interface StepbackFollowup {
  description: string;
  dependsOn: string[];
  origin: 'stepback_followup';
}

export interface ReviewOutcome {
  state: TaskState;
  attempt: number;
}

/**
 * Apply a review decision to a completed task attempt (FR-022, SC-003).
 * SHIP completes the attempt. NEEDS_WORK requeues until the ordinary cap unless
 * this is the final recovery attempt. MAJOR_RETHINK parks immediately.
 */
export function applyReview(
  decision: ReviewDecision,
  attempt: number,
  reviewIterationCap: number,
  { finalAttempt = false }: { finalAttempt?: boolean } = {},
): ReviewOutcome {
  if (decision === 'SHIP') return { state: 'completed', attempt };
  const nextAttempt = attempt + 1;
  if (decision === 'MAJOR_RETHINK' || finalAttempt || nextAttempt >= reviewIterationCap)
    return { state: 'needs_human', attempt: nextAttempt };
  return { state: 'ready', attempt: nextAttempt };
}

function normalizeReviewFindings(findings: readonly ReviewFindingInput[]): ReviewFinding[] {
  return findings.map((finding, index) => {
    if ('filePath' in finding) return { ...finding, inDiff: finding.inDiff ?? false };
    return {
      id: `finding-${index + 1}`,
      severity: finding.severity,
      filePath: finding.file,
      line: finding.line ?? null,
      inDiff: finding.inDiff ?? false,
      title: finding.summary,
      detail: '',
      ...(finding.class === undefined ? {} : { class: finding.class }),
    };
  });
}

export function isStepbackBlocking(
  finding: Pick<ReviewFinding, 'severity' | 'inDiff' | 'class'>,
): boolean {
  const criticalClass =
    finding.class === 'security' || finding.class === 'data_loss' || finding.class === 'auth';
  return (
    finding.severity === 'P1' || (finding.severity === 'P2' && (finding.inDiff || criticalClass))
  );
}

function classifyFindings(
  decision: ReviewDecision,
  input: readonly ReviewFindingInput[],
  isBlocking: (finding: ReviewFinding) => boolean,
): ReviewFinding[] {
  const findings = normalizeReviewFindings(input).map((finding) => {
    let disposition: ReviewFindingDisposition = 'advisory';
    if (isBlocking(finding)) disposition = 'blocking';
    else if (finding.severity === 'P2') disposition = 'deferred';
    return { ...finding, disposition };
  });
  const hasBlocker = findings.some((finding) => finding.disposition === 'blocking');
  if (decision === 'SHIP' && hasBlocker)
    throw new ContradictoryVerdictError('SHIP has a blocking finding');
  if (decision !== 'SHIP' && !hasBlocker)
    throw new ContradictoryVerdictError(`${decision} requires a blocking finding`);
  return findings;
}

export function validateReviewVerdict(
  decision: ReviewDecision,
  findings?: readonly ReviewFindingInput[],
): ReviewFinding[] | undefined {
  if (findings === undefined) return undefined;
  return classifyFindings(decision, findings, (finding) => finding.severity !== 'P3');
}

export function evaluateStepbackReview(
  decision: ReviewDecision,
  input: readonly ReviewFindingInput[] | undefined,
  { taskId, followUpDepth = 0 }: { taskId: string; followUpDepth?: number },
): { findings: ReviewFinding[]; followups: StepbackFollowup[] } {
  if (!input) throw new PostboxError('INVALID_BODY', 'Step-Back review requires findings');
  if (input.some((finding) => typeof finding.inDiff !== 'boolean'))
    throw new PostboxError('INVALID_BODY', 'Step-Back review requires inDiff on each finding');
  const findings = classifyFindings(decision, input, isStepbackBlocking);
  if (decision !== 'SHIP' || followUpDepth >= 1) return { findings, followups: [] };

  const groups = new Map<string, string[]>();
  for (const finding of findings) {
    if (finding.disposition !== 'deferred') continue;
    const group = finding.filePath === null ? `topic:${finding.title}` : `file:${finding.filePath}`;
    let items = groups.get(group);
    if (!items) {
      if (groups.size >= 5) continue;
      items = [];
      groups.set(group, items);
    }
    const location =
      finding.filePath && finding.line !== null
        ? `${finding.filePath}:${finding.line}`
        : finding.filePath;
    const detail =
      finding.detail && finding.detail !== finding.title ? `\n  ${finding.detail}` : '';
    items.push(`- ${[location, finding.title].filter(Boolean).join(' — ')}${detail}`);
  }
  const followups: StepbackFollowup[] = [...groups.values()].map((items) => ({
    description: ['Resolve deferred Step-Back review findings.', ...items].join('\n'),
    dependsOn: [taskId],
    origin: 'stepback_followup',
  }));
  return { findings, followups };
}
