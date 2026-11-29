import type { ActivityItem, RunDetail } from '../server';
import type { BoardTaskCardView, DecisionClass } from '../../src/domain/wave1-types';

type Task = RunDetail['tasks'][number];
export interface CoordinationItem {
  id: string;
  label: string;
  reason: string;
  kind: string;
  references: string[];
  evidence: string[];
  suggestedPrerequisite: string;
  requester: string;
  planner: string;
  applier: string;
  decisionActor: string;
  guidance: string;
  affectedTaskIds: string[];
  tasks: Task[];
  needsDecision: boolean;
}
const stringValue = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const objectValue = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function taskStateLabel(task: Task, detail?: RunDetail): string {
  if (task.state === 'completed') {
    if (task.accepted === true) return 'Shipped';
    if (task.awaitingReview === true) return 'Awaiting review';
    return 'Review status unavailable';
  }
  if (detail && (task.state === 'blocked' || task.state === 'needs_human')) {
    const relevant = coordinationItems(detail).filter((item) =>
      item.affectedTaskIds.includes(task.id),
    );
    const decision = relevant.find((item) => item.needsDecision);
    if (decision) return decision.label;
    const planning = relevant.find(
      (item) => item.label === 'Planner updating graph' || item.label === 'Waiting for planner',
    );
    if (planning) return planning.label;
  }
  if (task.state === 'needs_human') return 'Needs attention';
  if (task.state === 'blocked') return 'Waiting for dependency';
  return task.state;
}

export function coordinationItems(detail: RunDetail): CoordinationItem[] {
  const changes = detail.changes ?? [];
  const items = (detail.requests ?? []).map((request) => {
    const payload = request.payload ?? {};
    const decision = objectValue(request.result?.decision);
    const decisionIds = strings(decision.affectedTaskIds);
    const ids = decisionIds.length ? decisionIds : strings(payload.affectedTaskIds);
    const tasks = detail.tasks.filter((task) => ids.includes(task.id));
    const blocker = changes.find(
      (change) => change.kind === 'blocker' && change.key === payload.blockerId,
    );
    const amendment = changes.find(
      (change) => change.kind === 'amendment' && change.payload?.requestId === request.key,
    );
    const kind = stringValue(blocker?.payload?.kind);
    const status = stringValue(request.result?.status);
    let label = 'Status unavailable';
    if (status === 'needs_decision')
      label =
        kind === 'execution_failure' ? 'Execution failure · Needs decision' : 'Needs decision';
    else if (status === 'pending') {
      const livePlanner = detail.members.some(
        (member) =>
          member.role === 'planner' && (member.state === 'active' || member.state === 'spawning'),
      );
      label = livePlanner ? 'Planner updating graph' : 'Waiting for planner';
    } else if (status === 'declined') label = 'Decision declined';
    else if (status === 'applied') {
      if (tasks.some((task) => task.state === 'blocked')) label = 'Waiting for dependency';
      else if (tasks.some((task) => task.state === 'needs_human')) label = 'Needs attention';
      else if (tasks.some((task) => task.state === 'claimed' || task.state === 'in_progress'))
        label = 'Work in progress';
      else if (tasks.some((task) => task.state === 'ready')) label = 'Ready to resume';
      else if (tasks.length && tasks.every((task) => task.accepted === true)) label = 'Shipped';
      else if (tasks.some((task) => task.awaitingReview === true)) label = 'Awaiting review';
      else label = 'Review status unavailable';
    }
    return {
      id: request.key,
      label,
      kind,
      reason: stringValue(payload.reason) || stringValue(blocker?.payload?.reason),
      references: strings(payload.references),
      evidence: strings(payload.evidence),
      suggestedPrerequisite: stringValue(blocker?.payload?.suggestedPrerequisite),
      requester: stringValue(payload.requester) || stringValue(blocker?.payload?.reporter),
      planner: stringValue(amendment?.payload?.planner),
      applier: stringValue(amendment?.payload?.applier),
      decisionActor: stringValue(decision.actorId),
      guidance: stringValue(decision.guidance),
      affectedTaskIds: ids,
      tasks,
      needsDecision: status === 'needs_decision',
    };
  });
  const priority = (item: CoordinationItem): number =>
    item.needsDecision
      ? 0
      : item.label === 'Planner updating graph' || item.label === 'Waiting for planner'
        ? 1
        : item.label === 'Waiting for dependency'
          ? 2
          : item.label === 'Decision declined' || item.label === 'Shipped'
            ? 4
            : 3;
  return items.sort((a, b) => priority(a) - priority(b));
}

type DetailField = { label: string; value: string };
type Verdict = 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK';

const milestoneTitles: Record<string, string> = {
  run_started: 'Run started',
  plan_submitted: 'Plan accepted',
  plan_accepted: 'Plan accepted',
  question_asked: 'Question asked',
  question_answered: 'Question answered',
  task_claimed: 'Work started',
  task_completed: 'Development complete',
  dev_commit_ready: 'Dev commit ready',
  task_failed: 'Task needs attention',
  task_reopened: 'Task reopened',
  review: 'Review verdict',
  review_submitted: 'Review verdict',
  decision: 'Decision recorded',
  task_decision: 'Decision recorded',
  qa_result: 'QA result',
  pr_opened: 'PR opened',
  run_paused: 'Run paused',
  run_resumed: 'Run resumed',
  run_cancelled: 'Run cancelled',
  run_complete: 'Run complete',
  member_joined: 'Member joined',
  member_dead: 'Membership ended',
  territory_overlap: 'Overlapping work',
  guidance: 'Guidance',
};

function sentenceLabel(value: string): string {
  const words = value.replace(/[_-]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Format an explicit set of fields and keep existing plain-text activity readable. */
export function formatMilestone(event: ActivityItem) {
  const raw = event.detail?.trim() ?? '';
  const structured =
    raw.startsWith('{') || /^\[\s*(?:[{"\]\d-]|true\b|false\b|null\b|\[)/.test(raw);
  let detail: Record<string, unknown> = {};
  if (structured) {
    try {
      detail = objectValue(JSON.parse(raw));
    } catch {
      // Historical activity is free form. Keep the summary when a blob cannot be decoded.
    }
  }
  const text = structured ? '' : raw;
  const details = Object.entries({
    Question: detail.question,
    Choice: detail.choice,
    Rationale: detail.rationale,
    Answer: detail.answer,
    Guidance: detail.guidance,
    Reason: detail.reason,
    'Suggested prerequisite': detail.suggestedPrerequisite,
    'Base commit': detail.baseSha,
    'Reviewed commit': detail.reviewedSha,
    'Integrated commit': detail.integratedSha,
    'Head commit': detail.headSha,
    Commit: detail.commitSha ?? detail.sha,
    Feedback: detail.feedback,
  }).flatMap(([label, value]): DetailField[] =>
    typeof value === 'string' && value.trim() ? [{ label, value }] : [],
  );
  for (const [label, values] of [
    ['References', detail.references],
    ['Evidence', detail.evidence],
    ['Affected tasks', detail.affectedTaskIds],
    ['Alternatives considered', detail.alternativesRejected],
  ] as const) {
    const entries = strings(values);
    if (entries.length) details.push({ label, value: entries.join('\n') });
  }
  if (text) details.push({ label: 'Notes', value: text });

  const review = event.kind === 'review' || event.kind === 'review_submitted';
  const verdict = review
    ? ((stringValue(detail.verdict || detail.decision) || event.summary).match(
        /\b(SHIP|NEEDS_WORK|MAJOR_RETHINK)\b/,
      )?.[1] as Verdict | undefined)
    : undefined;
  const reportedClass = detail.decisionClass ?? detail.class;
  const decisionClass: DecisionClass | undefined =
    reportedClass === 'A' || reportedClass === 'B' || reportedClass === 'C'
      ? reportedClass
      : undefined;
  const findings: BoardTaskCardView['findingsSummary'] = { p1: 0, p2: 0, p3: 0 };
  if (Array.isArray(detail.findings)) {
    for (const record of detail.findings) {
      const { severity, title, detail: explanation, filePath, line } = objectValue(record);
      if (severity !== 'P1' && severity !== 'P2' && severity !== 'P3') continue;
      if (severity === 'P1') findings.p1++;
      else if (severity === 'P2') findings.p2++;
      else findings.p3++;
      const location =
        typeof filePath === 'string'
          ? `${filePath}${typeof line === 'number' ? `:${line}` : ''}`
          : '';
      const value = [stringValue(title), location, stringValue(explanation)]
        .filter(Boolean)
        .join(' · ');
      if (value) details.push({ label: severity, value });
    }
  } else {
    const counts = objectValue(detail.findingsSummary);
    for (const severity of ['p1', 'p2', 'p3'] as const) {
      const count = counts[severity];
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)
        findings[severity] = count;
    }
    if (review && !detail.findingsSummary) {
      for (const match of text.matchAll(
        /^[ \t]*(?:[-*+][ \t]+|\d+\.[ \t]+)?\[?\*{0,2}P([123])(?=[: \t\]–*-]|$)/gm,
      )) {
        if (match[1] === '1') findings.p1++;
        else if (match[1] === '2') findings.p2++;
        else findings.p3++;
      }
    }
  }

  const title =
    event.kind === 'task_completed' && (detail.commitSha || detail.sha || detail.headSha)
      ? 'Dev commit ready'
      : (milestoneTitles[event.kind] ?? sentenceLabel(event.kind));
  const summary = review && verdict && /^reviewed .*: /.test(event.summary) ? '' : event.summary;
  return { title, summary, verdict, decisionClass, findings, details };
}

export function formatRunSummary(summary?: RunDetail['summary']): DetailField[] {
  if (!summary) return [];
  const fields: DetailField[] = [];
  for (const [key, label] of [
    ['shipped', 'Shipped'],
    ['needsHuman', 'Needs attention'],
    ['blocked', 'Blocked'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
  ] as const) {
    const value = summary[key];
    if (typeof value === 'number') fields.push({ label, value: String(value) });
  }
  if (typeof summary.reason === 'string')
    fields.push({ label: 'Reason', value: sentenceLabel(summary.reason) });
  if (typeof summary.note === 'string') fields.push({ label: 'Note', value: summary.note });
  return fields;
}

interface PendingCommand {
  fingerprint: string;
  key: string;
  revision?: number;
}
const commands = new Map<string, PendingCommand>();
let fallbackCounter = 0;
/** Keep the first envelope for identical retries, even when polling advances the revision. */
export function commandFor(scope: string, fingerprint: string, revision?: number): PendingCommand {
  const old = commands.get(scope);
  if (old?.fingerprint === fingerprint) return old;
  const key = globalThis.crypto?.randomUUID?.() ?? `postbox-${Date.now()}-${++fallbackCounter}`;
  const next = { fingerprint, key, ...(revision === undefined ? {} : { revision }) };
  commands.set(scope, next);
  return next;
}
export function finishCommand(scope: string): void {
  commands.delete(scope);
}
