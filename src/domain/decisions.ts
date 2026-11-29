import { PostboxError } from './errors';
import type { Task } from './types';
import type { TaskDecisionEntry, TaskDecisionRecord } from './wave1-types';

export const classCReasonCategories = [
  'spec_contradiction',
  'architecture_or_schema_boundary',
  'security_or_auth_policy',
  'user_behavior_scope',
  'missing_external_prerequisite',
  'class_a_boundary_change',
  'missing_capability_or_secret',
] as const;

export class ClassBAutonomyRequiredError extends PostboxError {
  constructor() {
    super(
      'INVALID_BODY',
      'CLASS_B_AUTONOMOUS_REQUIRED: Only Class C may escalate with a valid reasonCategory. Decide tactical Class B choices autonomously and log them in decisions.',
    );
  }
}

export function validateClassCEscalation(
  { escalationClass, reasonCategory }: { escalationClass?: unknown; reasonCategory?: unknown },
  required = false,
): void {
  if (!required && escalationClass === undefined && reasonCategory === undefined) return;
  if (
    escalationClass !== 'C' ||
    !classCReasonCategories.some((reason) => reason === reasonCategory)
  )
    throw new ClassBAutonomyRequiredError();
}

export interface WorkerDecision {
  what: string;
  why: string;
  alternative: string;
}

function decisionText(value: unknown, field: keyof WorkerDecision): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || Array.from(trimmed).length > 512)
    throw new PostboxError('INVALID_BODY', `Decision ${field} must be 1–512 characters`);
  return trimmed;
}

export function validateWorkerDecisions(input: unknown): WorkerDecision[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 12)
    throw new PostboxError('INVALID_BODY', 'decisions must be an array of at most 12 items');
  return Array.from(input, (entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new PostboxError('INVALID_BODY', 'Each decision must have what, why, and alternative');
    const { what, why, alternative } = entry as Partial<Record<keyof WorkerDecision, unknown>>;
    return {
      what: decisionText(what, 'what'),
      why: decisionText(why, 'why'),
      alternative: decisionText(alternative, 'alternative'),
    };
  });
}

type DecisionContext = Pick<
  TaskDecisionRecord,
  'id' | 'tenantId' | 'crewRunId' | 'taskId' | 'decidedBy' | 'createdAt'
> & { attempt?: number };

// The shared ledger columns are fixed. Tag the record ID so the original decision text stays intact.
const scopedId = (id: string, attempt: number | undefined) =>
  attempt === undefined ? id : `attempt:${attempt}:${id}`;

export function decisionAttempt({ id }: Pick<TaskDecisionRecord, 'id'>): number | undefined {
  const match = /^attempt:(\d+):/.exec(id);
  return match ? Number(match[1]) : undefined;
}

export function recordWorkerDecisions(
  { attempt, id, ...context }: DecisionContext & { taskId: string; attempt: number },
  decisions: readonly WorkerDecision[],
): TaskDecisionEntry[] {
  return decisions.map(({ what, why, alternative }, index) => ({
    ...context,
    id: scopedId(`${id}:${index}`, attempt),
    decisionClass: 'B',
    question: what,
    choice: what,
    rationale: why,
    alternativesRejected: [alternative],
  }));
}

export function recordOwnerDecision(
  { attempt, id, ...context }: DecisionContext,
  ruling: Pick<TaskDecisionRecord, 'question' | 'choice' | 'rationale'>,
): TaskDecisionEntry {
  return {
    ...context,
    ...ruling,
    id: scopedId(id, attempt),
    decisionClass: 'C',
    alternativesRejected: [],
  };
}

export type DecisionsDigest = TaskDecisionRecord[];

export function buildDecisionsDigest(
  tasks: readonly Pick<Task, 'id' | 'attempt'>[],
  entries: readonly TaskDecisionRecord[],
): DecisionsDigest {
  const attempts = new Map(tasks.map(({ id, attempt }) => [id, attempt]));
  return entries.filter((entry) => {
    if (entry.decisionClass === 'C') return true;
    if (entry.decisionClass !== 'B' || entry.taskId === null) return false;
    const attempt = decisionAttempt(entry);
    return attempt !== undefined && attempts.get(entry.taskId) === attempt;
  });
}

function markdownText(value: string): string {
  return value
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/[\\`*_\[\]<>~&]/gu, '\\$&');
}

function decisionBullet(entry: TaskDecisionRecord, showQuestion = false): string {
  const prefix = `${entry.crewRunId}:`;
  const task = entry.taskId?.startsWith(prefix)
    ? entry.taskId.slice(prefix.length)
    : (entry.taskId ?? 'run');
  const question =
    showQuestion && entry.decisionClass === 'C' ? `${markdownText(entry.question)} → ` : '';
  const rationale = entry.rationale ? ` — ${markdownText(entry.rationale)}` : '';
  const alternatives = entry.alternativesRejected.map(markdownText).join(', ');
  const alternative = alternatives ? ` (alt: ${alternatives})` : '';
  return `- [${markdownText(task)} · ${entry.decisionClass}] ${question}${markdownText(entry.choice)}${rationale}${alternative}`;
}

export function formatDecisionsMarkdown(entries: readonly TaskDecisionRecord[]): string {
  const bullets = entries.map((entry) => decisionBullet(entry));
  return bullets.length ? `## Decisions\n\n${bullets.join('\n')}` : '';
}

export function formatDecisionsForReview(entries: readonly TaskDecisionRecord[]): string {
  if (!entries.length) return '';
  const guidance =
    'Respect documented Class B choices and Class C owner rulings unless they violate a spec requirement or introduce a P1/P2 defect.';
  return `## Decisions\n\n${guidance}\n\n${entries.map((entry) => decisionBullet(entry, true)).join('\n')}`;
}
