import { useState, type ReactNode } from 'react';
import type { CrewBoardResponse, MissionControlResponse } from '../src/contracts/mission-control';
import type {
  PipelineStage,
  SlotProgressPulse,
  TurnTokenUsage,
  BoardAttention,
  BoardWaitReason,
} from '../src/domain/wave1-types';

type TaskCardData = CrewBoardResponse['tasks'][number];

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const stages: Array<{ key: PipelineStage; label: string }> = [
  { key: 'clarifying', label: 'Clarifying' },
  { key: 'queued', label: 'Queued' },
  { key: 'in_dev', label: 'In Dev' },
  { key: 'in_review', label: 'Code Review' },
  { key: 'in_qa', label: 'QA' },
  { key: 'delivered', label: 'Delivered' },
];

const stageLabels: Record<PipelineStage, string> = {
  clarifying: 'Clarifying',
  queued: 'Queued',
  in_dev: 'In Dev',
  in_review: 'Code Review',
  in_qa: 'QA',
  delivered: 'Delivered',
};

const waitLabels: Record<BoardWaitReason, string> = {
  waiting_on_supervisor: 'Needs Supervisor',
  input_deferred: 'Deferred',
  input_overdue: 'Overdue',
  none: '',
  waiting_on_planner: 'Waiting for planner',
  waiting_on_github_author: 'Needs Author',
  waiting_on_operator_triage: 'Needs Triage',
  waiting_on_dependencies: 'Waiting on dependencies',
  waiting_on_peer_pact: 'Waiting for a peer pact',
  waiting_on_peer_run: 'Waiting for a peer run',
  waiting_on_worker_slot: 'Waiting for worker capacity',
  waiting_on_reviewer_slot: 'Waiting for reviewer capacity',
  waiting_on_qa_slot: 'Waiting for QA capacity',
  quota_hibernating: 'Hibernating',
  memory_pressure: 'Waiting for host memory',
  integration_conflict: 'Integration conflict',
  silent_member: 'Waiting for member activity',
};

export function shortTaskId(id: string, runId: string): string {
  return id.startsWith(`${runId}:`) ? id.slice(runId.length + 1) : id;
}

export function formatActorLabel(actorId: string, role?: string | null): string {
  if (ULID_RE.test(actorId)) {
    return `${role ? `${role} ` : ''}#${actorId.slice(-6)}`;
  }
  return actorId;
}

export function formatSlotRunLabel(runId: string, runTitle?: string): string {
  if (!ULID_RE.test(runId)) return runId;
  const trimmed = runTitle?.trim();
  if (!trimmed) return `#${runId.slice(-6)}`;
  const shortTitle = trimmed.length > 34 ? `${trimmed.slice(0, 31).trimEnd()}…` : trimmed;
  return `${shortTitle} (#${runId.slice(-6)})`;
}

export function distinctSubtitle(title: string, description?: string | null): string | null {
  const cleanDesc = description?.trim();
  if (!cleanDesc) return null;
  const cleanTitle = title.trim();
  if (!cleanTitle || cleanDesc === cleanTitle) return null;
  const stem = cleanTitle.replace(/(?:…|\.{3})\s*$/, '').trim();
  if (stem.length >= 20) {
    const prefix = stem.slice(0, Math.max(20, stem.length - 4));
    if (cleanDesc.startsWith(prefix)) return null;
  }
  return cleanDesc;
}

function defaultInspectTask(tasks: ReadonlyArray<TaskCardData>): TaskCardData | undefined {
  return (
    tasks.find((task) => task.ownerNeeded) ??
    tasks.find(
      (task) => task.state === 'needs_human' || task.attention?.some((a) => a.kind !== 'deferred'),
    ) ??
    tasks.find((task) => task.stage === 'in_dev') ??
    tasks.find((task) => task.stage === 'in_review' || task.stage === 'in_qa') ??
    tasks.find((task) => task.stage !== 'delivered') ??
    tasks[0]
  );
}

function duration(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  if (value < 60) return `${value}s`;
  if (value < 3600) return `${Math.floor(value / 60)}m`;
  const minutes = Math.floor((value % 3600) / 60);
  return `${Math.floor(value / 3600)}h${minutes ? ` ${minutes}m` : ''}`;
}

function age(timestamp: string | null, nowMs: number): string | null {
  const time = timestamp === null ? NaN : Date.parse(timestamp);
  return Number.isFinite(time) && Number.isFinite(nowMs) ? duration((nowMs - time) / 1000) : null;
}

const attentionNames = {
  needsAuthor: 'Needs Author',
  needsSupervisor: 'Needs Supervisor',
  deferred: 'Deferred',
  overdue: 'Overdue',
};

export function AttentionBadges({
  items,
  compact = false,
}: {
  items?: BoardAttention[];
  compact?: boolean;
}) {
  return items?.map(({ kind, reason, deferredUntil }, index) => {
    if (compact && items.findIndex((a) => a.kind === kind) !== index) return null;
    const why =
      reason === 'technical'
        ? 'Technical coordination'
        : reason === 'approval'
          ? 'Approval required'
          : 'Author decision';
    const when = deferredUntil ? ` until ${deferredUntil.replace('T', ' ').slice(0, 16)} UTC` : '';
    const detail = why + when + (kind === 'overdue' ? ' · Reminders exhausted' : '');
    const tone =
      kind === 'deferred'
        ? 'bg-muted text-muted-foreground'
        : 'bg-amber-500/15 text-amber-700 dark:text-amber-400';
    return (
      <span
        key={`${kind}:${reason}`}
        className={`rounded px-1.5 py-0.5 text-xs ${tone}`}
        title={detail}
      >
        <strong>{attentionNames[kind]}</strong>
        {!compact && ` · ${detail}`}
      </span>
    );
  });
}

function WaitBadge({ reason, detail }: { reason: BoardWaitReason; detail?: string }) {
  const label = detail || waitLabels[reason];
  if (!label) return null;
  const tone =
    reason === 'waiting_on_github_author' ||
    reason === 'waiting_on_operator_triage' ||
    reason === 'integration_conflict'
      ? 'bg-amber-500/15 font-medium text-amber-700 dark:text-amber-400'
      : 'bg-muted text-muted-foreground';
  return <span className={`rounded px-1.5 py-0.5 text-xs ${tone}`}>{label}</span>;
}

function TaskAttempt({ task }: { task: TaskCardData }) {
  return task.maxAttempts > 0 ? (
    <span className="tabular-nums text-muted-foreground">
      Attempt {task.attempt + 1}/{task.maxAttempts}
    </span>
  ) : null;
}

function blockingDependencies(task: TaskCardData, tasksById?: ReadonlyMap<string, TaskCardData>) {
  if (task.stage === 'delivered') return [];
  return (
    task.waitDiagnostic?.dependencyIds ??
    task.dependsOn.filter((id) => tasksById?.get(id)?.stage !== 'delivered')
  );
}

const tokenFormat = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
});
const costFormat = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 6,
  useGrouping: false,
});
const telemetryPill = 'rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums';

function TokenUsagePills({ usage }: { usage: TurnTokenUsage }) {
  return (
    <>
      <span className={telemetryPill}>{tokenFormat.format(usage.totalTokens)} tokens</span>
      {usage.estimatedCostUsd !== null && (
        <span className={telemetryPill}>≈${costFormat.format(usage.estimatedCostUsd)}</span>
      )}
    </>
  );
}

function stepDuration(ms: number | null): string {
  if (ms === null) return 'In progress';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${Math.round(ms / 100) / 10}s`;
  return duration(ms / 1000);
}

function StepTimeline({
  recentSteps,
  stepCount = 0,
}: Pick<SlotProgressPulse, 'recentSteps' | 'stepCount'>) {
  if (!recentSteps?.length) {
    return stepCount > 0 ? (
      <span className={telemetryPill}>
        {stepCount} {stepCount === 1 ? 'step' : 'steps'}
      </span>
    ) : null;
  }
  const count =
    stepCount > recentSteps.length ? `${recentSteps.length} of ${stepCount}` : recentSteps.length;
  return (
    <details className="basis-full">
      <summary className="cursor-pointer break-words">
        Live step timeline · {count} {count === 1 ? 'step' : 'steps'}
      </summary>
      <ol className="mt-1 space-y-0.5 border-l border-border pl-2">
        {recentSteps.map((step) => (
          <li key={step.index} className="flex flex-wrap gap-x-1.5 break-words">
            <span className="capitalize">{step.category}</span>
            <span className="text-foreground">{step.label}</span>
            <span className="tabular-nums">{stepDuration(step.durationMs)}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

/** A progress update is distinct from the lease heartbeat. */
export function ProgressPulse({
  pulse,
  nowMs,
  startedAt,
}: {
  pulse: SlotProgressPulse;
  nowMs?: number;
  startedAt?: string;
}) {
  const elapsed = nowMs === undefined || !startedAt ? null : age(startedAt, nowMs);
  const progressAge = nowMs === undefined ? null : age(pulse.lastProgressAt, nowMs);
  const silentMinutes = Math.floor(pulse.silentSeconds / 60);
  const subagents = pulse.activeSubagents ?? 0;
  return (
    <div className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span className="break-words capitalize">{pulse.phase}</span>
      {pulse.summary && <span className="break-words">{pulse.summary}</span>}
      {elapsed ? (
        <span>{elapsed} elapsed</span>
      ) : (
        progressAge && <span>Progress {progressAge} ago</span>
      )}
      {pulse.silentSeconds >= 300 && (
        <span
          className="rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-400"
          title={`${pulse.silentSeconds} seconds since last progress`}
        >
          Silent {silentMinutes}m
        </span>
      )}
      <WaitBadge reason={pulse.waitReason} />
      {subagents > 0 && (
        <span className={telemetryPill}>
          {subagents} {subagents === 1 ? 'subagent' : 'subagents'}
        </span>
      )}
      {pulse.tokenUsage && <TokenUsagePills usage={pulse.tokenUsage} />}
      <StepTimeline recentSteps={pulse.recentSteps} stepCount={pulse.stepCount} />
    </div>
  );
}

export function NowPulseStrip({ snapshot }: { snapshot: MissionControlResponse }) {
  const runs = [...snapshot.buckets.needsAttention, ...snapshot.buckets.active];
  const runsById = new Map(runs.map((run) => [run.runId, run]));
  const nodes = snapshot.contributorPool.filter((node) => node.state !== 'offline');
  const waiting = runs.flatMap((run) =>
    run.tasks
      .filter(
        (task) =>
          task.attention?.length ||
          ['ready', 'blocked', 'needs_human', 'queued'].includes(task.state) ||
          task.stage === 'queued',
      )
      .filter((task) => task.waitReason !== 'none')
      .map((task) => ({ run, task })),
  );
  if (!runs.length && !nodes.some((node) => node.activeAssignments.length)) return null;

  const nowMs = Date.parse(snapshot.generatedAt);
  const tasksByRun = new Map(
    runs.map((run) => [run.runId, new Map(run.tasks.map((task) => [task.taskId, task]))]),
  );
  const { needsAuthor, needsTriage } = snapshot.attentionCounts;
  const activeSlotCount = nodes.reduce((sum, node) => sum + node.activeAssignments.length, 0);
  return (
    <section
      aria-label="Now Pulse"
      className="space-y-2 rounded-lg border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <h3 className="mr-auto text-sm font-semibold">Now</h3>
        {activeSlotCount > 0 && (
          <span className="rounded bg-blue-500/15 px-1.5 py-0.5 font-medium text-blue-700 dark:text-blue-400">
            {activeSlotCount} active
          </span>
        )}
        {needsAuthor > 0 && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-400">
            Needs Author {needsAuthor}
          </span>
        )}
        {(['needsSupervisor', 'deferred', 'overdue'] as const).map(
          (kind) =>
            (snapshot.attentionCounts[kind] ?? 0) > 0 && (
              <span key={kind} className="rounded bg-muted px-1.5 py-0.5 font-medium">
                {attentionNames[kind]} {snapshot.attentionCounts[kind]}
              </span>
            ),
        )}
        {needsTriage > 0 && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-400">
            Needs Triage {needsTriage}
          </span>
        )}
      </div>
      <ul aria-label="Active slots" className="max-h-32 space-y-1.5 overflow-y-auto text-xs">
        {nodes.flatMap((node) =>
          node.activeAssignments.map((slot, index) => {
            const runBoard = runsById.get(slot.runId);
            const task = slot.taskId ? tasksByRun.get(slot.runId)?.get(slot.taskId) : undefined;
            return (
              <li
                key={`${node.nodeId}:${slot.runId}:${slot.taskId ?? slot.role}:${index}`}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded border border-border/60 bg-muted/20 px-2 py-1"
              >
                <span className="break-words font-medium">
                  {[
                    formatSlotRunLabel(slot.runId, runBoard?.title),
                    slot.taskId && shortTaskId(slot.taskId, slot.runId),
                    slot.role,
                    node.providers.join(', '),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                {task && <TaskAttempt task={task} />}
                <ProgressPulse pulse={slot.pulse} nowMs={nowMs} startedAt={task?.updatedAt} />
              </li>
            );
          }),
        )}
      </ul>
      {waiting.length > 0 && (
        <ul aria-label="Waiting tasks" className="max-h-24 space-y-1 overflow-y-auto text-xs">
          {waiting.map(({ run, task }) => {
            const blockers =
              task.waitReason === 'waiting_on_dependencies'
                ? blockingDependencies(task, tasksByRun.get(run.runId))
                : [];
            return (
              <li key={`${run.runId}:${task.taskId}`} className="flex flex-wrap items-center gap-2">
                <span className="break-words">
                  {run.title} · {shortTaskId(task.taskId, run.runId)}
                </span>
                {task.attention?.length ? (
                  <AttentionBadges items={task.attention} />
                ) : (
                  <WaitBadge
                    reason={task.waitReason}
                    detail={blockers.length ? undefined : task.waitDiagnostic?.detail}
                  />
                )}
                {blockers.length > 0 && (
                  <span className="break-words text-muted-foreground">
                    {blockers.map((id) => shortTaskId(id, run.runId)).join(', ')}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function FindingBadges({ task }: { task: TaskCardData }) {
  const { p1, p2, p3 } = task.findingsSummary;
  const hasFindings = p1 > 0 || p2 > 0 || p3 > 0;
  return (
    <>
      {task.stage === 'delivered' && p1 === 0 && p2 === 0 && (
        <span className="rounded bg-green-500/15 px-1.5 py-0.5 font-medium text-green-700 dark:text-green-400">
          SHIP
        </span>
      )}
      {hasFindings &&
        (['p1', 'p2', 'p3'] as const)
          .filter((severity) => task.findingsSummary[severity] > 0)
          .map((severity) => {
            const tone =
              severity === 'p1'
                ? 'bg-destructive/15 font-medium text-destructive'
                : severity === 'p2'
                  ? 'bg-amber-500/15 font-medium text-amber-700 dark:text-amber-400'
                  : 'bg-muted text-muted-foreground';
            return (
              <span key={severity} className={`rounded px-1.5 py-0.5 ${tone}`}>
                {severity.toUpperCase()} {task.findingsSummary[severity]}
              </span>
            );
          })}
    </>
  );
}

function TaskCard({
  task,
  runId,
  tasksById,
  terminalLabel,
  selected,
  onSelect,
  children,
}: {
  task: TaskCardData;
  runId: string;
  tasksById: ReadonlyMap<string, TaskCardData>;
  terminalLabel: string | null;
  selected: boolean;
  onSelect: () => void;
  children?: ReactNode;
}) {
  const blockers = terminalLabel ? [] : blockingDependencies(task, tasksById);
  const detail =
    task.waitReason === 'waiting_on_dependencies' && blockers.length
      ? undefined
      : task.waitDiagnostic?.detail;
  const titleText = task.title || shortTaskId(task.taskId, runId);
  const subtitle = distinctSubtitle(titleText, task.description);
  const shortKey = shortTaskId(task.taskId, runId);
  return (
    <li
      onClick={onSelect}
      className={`min-w-0 cursor-pointer space-y-1.5 rounded-md border p-2.5 text-sm transition-colors ${
        selected
          ? 'border-blue-500/60 bg-blue-500/5'
          : 'border-border bg-card hover:border-border/90 hover:bg-muted/20'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="line-clamp-2 min-w-0 flex-1 break-words font-medium leading-snug">
          {titleText}
        </p>
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
          {shortKey}
        </span>
      </div>
      {subtitle && (
        <p className="line-clamp-2 break-words text-xs text-muted-foreground" title={subtitle}>
          {subtitle}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <TaskAttempt task={task} />
        {task.host && (
          <span className="rounded border border-border px-1.5 py-0.5 font-mono">{task.host}</span>
        )}
        {terminalLabel ? (
          task.stage !== 'delivered' && (
            <span className="rounded bg-muted px-1.5 py-0.5">{terminalLabel}</span>
          )
        ) : task.attention?.length ? (
          <AttentionBadges items={task.attention} />
        ) : (
          <>
            {task.ownerNeeded && <WaitBadge reason="waiting_on_github_author" />}
            {(!task.ownerNeeded || task.waitReason !== 'waiting_on_github_author' || detail) && (
              <WaitBadge reason={task.waitReason} detail={detail} />
            )}
          </>
        )}
        <FindingBadges task={task} />
        {task.decisionsCount > 0 && (
          <span className="text-muted-foreground">
            {task.decisionsCount} {task.decisionsCount === 1 ? 'decision' : 'decisions'}
          </span>
        )}
      </div>
      {blockers.length > 0 && (
        <ul
          aria-label="Blocking dependencies"
          className="space-y-0.5 text-xs text-amber-700 dark:text-amber-400"
        >
          {blockers.map((id) => {
            const blocker = tasksById.get(id);
            const key = shortTaskId(id, runId);
            return (
              <li key={id} className="break-words">
                Waiting on{' '}
                {blocker?.title && blocker.title !== key ? `${blocker.title} (${key})` : key}
                {blocker?.stage === 'in_review' && ' review'}
              </li>
            );
          })}
        </ul>
      )}
      {task.assignee && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/50 pt-1.5 text-xs">
          <span className="break-words font-mono text-[11px] text-foreground/90">
            {task.assignee.githubLogin
              ? `@${task.assignee.githubLogin}`
              : formatActorLabel(task.assignee.actorId, task.role)}
          </span>
          {task.assignee.provider && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
              {task.assignee.provider}
            </span>
          )}
          {task.assignee.host && <span className="font-mono">{task.assignee.host}</span>}
          {!terminalLabel && task.assignee.pulse && <ProgressPulse pulse={task.assignee.pulse} />}
        </div>
      )}
      {children && (
        <div
          onClick={(event) => {
            event.stopPropagation();
          }}
        >
          {children}
        </div>
      )}
    </li>
  );
}

function TaskXRayInspector({
  task,
  runId,
  tasksById,
  terminalLabel,
  actions,
}: {
  task: TaskCardData;
  runId: string;
  tasksById: ReadonlyMap<string, TaskCardData>;
  terminalLabel: string | null;
  actions?: ReactNode;
}) {
  const shortKey = shortTaskId(task.taskId, runId);
  const pulse = task.assignee?.pulse;
  const steps = pulse?.recentSteps ?? [];
  const blockers = terminalLabel ? [] : blockingDependencies(task, tasksById);
  const fullBrief = task.description?.trim() || task.title || shortKey;
  return (
    <aside
      aria-label="Task X-Ray"
      className="space-y-2 rounded-md border border-border bg-muted/20 p-3 text-xs"
    >
      {!terminalLabel && task.attention?.some((item) => item.reason !== 'approval') && (
        <p className="text-muted-foreground">
          {task.attention.some((item) => item.reason === 'owner_decision')
            ? 'The supervisor can relay the decision from its private Postbox inbox.'
            : 'The crew supervisor handles this technical hold. No author decision is required for it.'}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded bg-blue-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-400">
          Task X-Ray
        </span>
        {!terminalLabel && <AttentionBadges items={task.attention} />}
        <span className="font-mono font-medium text-foreground">{shortKey}</span>
        <span className="rounded border border-border bg-card px-1.5 py-0.5">
          {terminalLabel && task.stage !== 'delivered' ? terminalLabel : stageLabels[task.stage]}
        </span>
        <span className="text-muted-foreground">Wave {task.waveIndex}</span>
        {task.maxAttempts > 0 && (
          <span className="tabular-nums text-muted-foreground">
            Cycle {task.attempt + 1} of {task.maxAttempts}
          </span>
        )}
        {task.reviewedSha && (
          <span className="rounded bg-card px-1.5 py-0.5 font-mono">
            reviewed {task.reviewedSha.slice(0, 8)}
          </span>
        )}
        {task.integratedSha && (
          <span className="rounded bg-green-500/15 px-1.5 py-0.5 font-mono text-green-700 dark:text-green-400">
            integrated {task.integratedSha.slice(0, 8)}
          </span>
        )}
        {pulse?.tokenUsage && <TokenUsagePills usage={pulse.tokenUsage} />}
      </div>
      <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90">
        {fullBrief}
      </p>
      {blockers.length > 0 && (
        <p className="text-amber-700 dark:text-amber-400">
          Blocked by: {blockers.map((id) => shortTaskId(id, runId)).join(', ')}
        </p>
      )}
      {steps.length > 0 && (
        <div className="space-y-1 border-t border-border/60 pt-2">
          <div className="flex items-center justify-between text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            <span>Step Stream</span>
            <span>
              {pulse?.stepCount && pulse.stepCount > steps.length
                ? `${steps.length} of ${pulse.stepCount}`
                : steps.length}{' '}
              recorded
            </span>
          </div>
          <ol className="space-y-1 font-mono text-[11px]">
            {steps.map((step) => (
              <li
                key={step.index}
                className="flex flex-wrap items-center justify-between gap-2 rounded bg-card/80 px-2 py-1"
              >
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="rounded bg-muted px-1 py-0.5 uppercase text-muted-foreground">
                    {step.category}
                  </span>
                  <span className="break-words text-foreground">{step.label}</span>
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {terminalLabel && step.durationMs === null
                    ? 'Duration not recorded'
                    : stepDuration(step.durationMs)}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {actions ? <div className="border-t border-border pt-2">{actions}</div> : null}
    </aside>
  );
}

export function ContributorPoolView({
  nodes,
  filter,
}: {
  nodes: MissionControlResponse['contributorPool'];
  filter: 'active' | 'all';
}) {
  const visible = nodes.filter((node) =>
    filter === 'all' ? true : node.activeAssignments.length > 0 || node.state === 'paused_limit',
  );
  if (visible.length === 0) {
    return (
      <p className="rounded-md border border-dashed border-border p-4 text-xs text-muted-foreground">
        No matching contributor nodes.
      </p>
    );
  }
  return (
    <ul aria-label="Contributor pool nodes" className="space-y-2">
      {visible.map((node) => (
        <li
          key={node.nodeId}
          className="rounded-md border border-border bg-card p-3 text-xs space-y-1.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono font-medium text-foreground">{node.nodeId}</span>
            <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[11px]">
              {node.state}
            </span>
          </div>
          {node.activeAssignments.length === 0 ? (
            <p className="text-muted-foreground">Idle — no active assignments</p>
          ) : (
            <ul className="space-y-1">
              {node.activeAssignments.map((slot, idx) => (
                <li
                  key={`${node.nodeId}:${slot.runId}:${slot.taskId ?? idx}`}
                  className="flex flex-wrap items-center gap-2 rounded bg-muted/30 px-2 py-1"
                >
                  <span className="font-mono">{slot.taskId ?? slot.runId}</span>
                  <span className="text-muted-foreground">({slot.role})</span>
                  {slot.pulse.isSilent ? (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                      Silent
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

export function PipelineBoard({
  board,
  renderTaskActions,
  splitInspector = false,
}: {
  board: CrewBoardResponse;
  renderTaskActions?: (task: TaskCardData) => ReactNode;
  splitInspector?: boolean;
}) {
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [waveFilter, setWaveFilter] = useState<number | 'all'>('all');
  const { currentWave, totalWaves, horizon } = board;
  const terminalLabel =
    board.state === 'stopped'
      ? board.terminal?.kind === 'cancelled'
        ? 'Cancelled'
        : 'Stopped'
      : null;
  const displayStages: Array<{ key: PipelineStage | 'stopped'; label: string }> = terminalLabel
    ? [
        { key: 'stopped', label: terminalLabel },
        { key: 'delivered', label: 'Delivered' },
      ]
    : stages;
  const displayStage = (task: TaskCardData) =>
    terminalLabel && task.stage !== 'delivered' ? 'stopped' : task.stage;
  const tasksById = new Map(board.tasks.map((task) => [task.taskId, task]));
  const waves = new Map<number, TaskCardData[]>();
  for (const task of board.tasks) {
    const wave = waves.get(task.waveIndex) ?? [];
    wave.push(task);
    waves.set(task.waveIndex, wave);
  }
  const sortedWaves = [...waves].sort(([a], [b]) => a - b);
  const visibleWaves =
    waveFilter === 'all' || !waves.has(waveFilter)
      ? sortedWaves
      : sortedWaves.filter(([wave]) => wave === waveFilter);
  const inspectedTask =
    (selectedTaskId ? tasksById.get(selectedTaskId) : undefined) ?? defaultInspectTask(board.tasks);

  return (
    <section aria-label="Task pipeline" className="space-y-3 rounded-lg border border-border p-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">Task pipeline</h3>
          {!terminalLabel && (
            <AttentionBadges items={board.attention} compact={board.tasks.length > 0} />
          )}
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
            {board.counts.shippedTasks}/{board.counts.totalTasks} shipped
          </span>
        </div>
        {board.tokenUsage && (
          <div className="flex flex-wrap items-baseline gap-1">
            <TokenUsagePills usage={board.tokenUsage} />
          </div>
        )}
        {totalWaves > 0 && (
          <p className="text-xs text-muted-foreground">
            Wave {currentWave} of {totalWaves}
            {!terminalLabel &&
              (horizon.calibrating
                ? ' (calibrating)'
                : horizon.estimatedRemainingSeconds !== null &&
                  ` · ${duration(horizon.estimatedRemainingSeconds)} remaining`)}
          </p>
        )}
      </header>
      {terminalLabel && (
        <div
          role="status"
          className="space-y-1 rounded border border-border bg-muted/30 p-2 text-sm"
        >
          <p>
            <strong>{terminalLabel}</strong>
            {' · '}
            {board.terminal?.reason || 'Reason not recorded'}
            {' · '}
            {(!board.terminal || board.terminal.timestampSource === 'run_updated_at') &&
              'Last updated '}
            {board.terminal?.at || board.updatedAt}
          </p>
          {(!board.terminal || board.terminal.timestampSource === 'run_updated_at') && (
            <p className="text-xs text-muted-foreground">
              Timestamp uses the last recorded run update, which may be later than the stop.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Inspect retained results and delivery evidence. Start a new run for unfinished work.
          </p>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ol aria-label="Pipeline stages" className="flex flex-wrap gap-1 text-xs">
          {displayStages.map(({ key, label }) => {
            const timing =
              !terminalLabel && horizon.stageTelemetry.find((entry) => entry.stage === key);
            const currentStage =
              terminalLabel && board.stage !== 'delivered' ? 'stopped' : board.stage;
            return (
              <li
                key={key}
                aria-current={currentStage === key ? 'step' : undefined}
                className={`rounded border border-border px-1.5 py-0.5 ${currentStage === key ? 'bg-muted font-medium' : ''}`}
              >
                {label}
                {timing && timing.sampleCount >= 3 && timing.medianSeconds !== null && (
                  <span className="ml-1 font-normal text-muted-foreground">
                    Median {duration(timing.medianSeconds)}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
        {sortedWaves.length > 1 && (
          <div aria-label="Wave filter" className="flex flex-wrap items-center gap-1 text-xs">
            <button
              type="button"
              onClick={() => setWaveFilter('all')}
              className={`rounded border px-2 py-0.5 ${
                waveFilter === 'all'
                  ? 'border-blue-500/60 bg-blue-500/10 font-medium text-foreground'
                  : 'border-border text-muted-foreground hover:bg-muted/40'
              }`}
            >
              All waves
            </button>
            {sortedWaves.map(([wave]) => (
              <button
                key={wave}
                type="button"
                onClick={() => setWaveFilter(wave)}
                className={`rounded border px-2 py-0.5 ${
                  waveFilter === wave
                    ? 'border-blue-500/60 bg-blue-500/10 font-medium text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted/40'
                }`}
              >
                W{wave}
              </button>
            ))}
          </div>
        )}
      </div>
      <div
        className="min-h-0"
        style={
          splitInspector && inspectedTask
            ? {
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) minmax(280px, 360px)',
                gap: '0.75rem',
                alignItems: 'start',
              }
            : { display: 'flex', flexDirection: 'column', gap: '0.75rem' }
        }
      >
        <div className="min-w-0 space-y-3">
          {waves.size === 0 && (
            <p className="text-sm text-muted-foreground">
              {terminalLabel
                ? `${terminalLabel} before a task plan was created.`
                : 'No tasks in the pipeline yet.'}
            </p>
          )}
          {visibleWaves.map(([wave, tasks]) => {
            const activeStages = displayStages
              .map(({ key, label }) => ({
                key,
                label,
                cards: tasks.filter((task) => displayStage(task) === key),
              }))
              .filter((entry) => entry.cards.length > 0);
            const deliveredInWave = tasks.filter((task) => task.stage === 'delivered').length;
            return (
              <section
                key={wave}
                aria-label={`Wave ${wave} of ${totalWaves}`}
                className="space-y-2 border-t border-border pt-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-semibold">
                    Wave {wave} of {totalWaves}
                  </h4>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {deliveredInWave}/{tasks.length} delivered
                  </span>
                </div>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(215px, 1fr))',
                    gap: '0.625rem',
                    alignItems: 'start',
                  }}
                >
                  {activeStages.map(({ key, label, cards }) => (
                    <section
                      key={key}
                      aria-label={label}
                      className="min-w-0 space-y-1.5 rounded-md border border-border/80 bg-muted/20 p-2"
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <h5 className="text-xs font-medium text-muted-foreground">{label}</h5>
                        <span className="rounded bg-card px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                          {cards.length}
                        </span>
                      </div>
                      <ul className="space-y-1.5">
                        {cards.map((task) => (
                          <TaskCard
                            key={task.taskId}
                            task={task}
                            runId={board.runId}
                            tasksById={tasksById}
                            terminalLabel={terminalLabel}
                            selected={inspectedTask?.taskId === task.taskId}
                            onSelect={() => setSelectedTaskId(task.taskId)}
                          >
                            {!terminalLabel && renderTaskActions?.(task)}
                          </TaskCard>
                        ))}
                      </ul>
                    </section>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
        {inspectedTask && (
          <TaskXRayInspector
            key={`${board.runId}:${inspectedTask.taskId}:${inspectedTask.attempt}`}
            task={inspectedTask}
            runId={board.runId}
            tasksById={tasksById}
            terminalLabel={terminalLabel}
            actions={!terminalLabel && renderTaskActions?.(inspectedTask)}
          />
        )}
      </div>
    </section>
  );
}
