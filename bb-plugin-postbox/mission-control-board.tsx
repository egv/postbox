import type { ReactNode } from 'react';
import type { CrewBoardResponse, MissionControlResponse } from '../src/contracts/mission-control';
import type {
  PipelineStage,
  SlotProgressPulse,
  TurnTokenUsage,
  WaitReason,
} from '../src/domain/wave1-types';

type TaskCardData = CrewBoardResponse['tasks'][number];

const stages: Array<{ key: PipelineStage; label: string }> = [
  { key: 'clarifying', label: 'Clarifying' },
  { key: 'queued', label: 'Queued' },
  { key: 'in_dev', label: 'In Dev' },
  { key: 'in_review', label: 'Code Review' },
  { key: 'in_qa', label: 'QA' },
  { key: 'delivered', label: 'Delivered' },
];

const waitLabels: Record<WaitReason, string> = {
  none: '',
  waiting_on_planner: 'Waiting for planner',
  waiting_on_github_author: 'Needs Author',
  waiting_on_operator_triage: 'Needs Triage',
  waiting_on_dependencies: 'Waiting on dependencies',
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

function WaitBadge({ reason, detail }: { reason: WaitReason; detail?: string }) {
  const label = detail || waitLabels[reason];
  return label ? <span className="rounded bg-muted px-1.5 py-0.5 text-xs">{label}</span> : null;
}

function TaskAttempt({ task }: { task: TaskCardData }) {
  return task.maxAttempts > 0 ? (
    <span>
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
    stepCount > recentSteps.length
      ? `${recentSteps.length} of ${stepCount}`
      : recentSteps.length;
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
  const nodes = snapshot.contributorPool.filter((node) => node.state !== 'offline');
  const waiting = runs.flatMap((run) =>
    run.tasks
      .filter(
        (task) =>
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
  return (
    <section
      aria-label="Now Pulse"
      className="space-y-2 rounded-lg border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <h3 className="mr-auto text-sm font-semibold">Now</h3>
        {needsAuthor > 0 && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5">Needs Author {needsAuthor}</span>
        )}
        {needsTriage > 0 && (
          <span className="rounded bg-muted px-1.5 py-0.5">Needs Triage {needsTriage}</span>
        )}
      </div>
      <ul aria-label="Active slots" className="max-h-28 space-y-1 overflow-y-auto text-xs">
        {nodes.flatMap((node) =>
          node.activeAssignments.map((slot, index) => {
            const task = slot.taskId ? tasksByRun.get(slot.runId)?.get(slot.taskId) : undefined;
            return (
              <li
                key={`${node.nodeId}:${slot.runId}:${slot.taskId ?? slot.role}:${index}`}
                className="flex flex-wrap items-center gap-x-2 gap-y-1"
              >
                <span className="break-words font-medium">
                  {[
                    slot.runId,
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
                <WaitBadge
                  reason={task.waitReason}
                  detail={blockers.length ? undefined : task.waitDiagnostic?.detail}
                />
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

function TaskCard({
  task,
  runId,
  tasksById,
  children,
}: {
  task: TaskCardData;
  runId: string;
  tasksById: ReadonlyMap<string, TaskCardData>;
  children?: ReactNode;
}) {
  const blockers = blockingDependencies(task, tasksById);
  const detail =
    task.waitReason === 'waiting_on_dependencies' && blockers.length
      ? undefined
      : task.waitDiagnostic?.detail;
  return (
    <li className="min-w-0 space-y-1 rounded border border-border bg-card p-2 text-sm">
      <p className="break-words font-medium">{task.title || shortTaskId(task.taskId, runId)}</p>
      {task.description && task.description !== task.title && (
        <p
          className="line-clamp-2 break-words text-xs text-muted-foreground"
          title={task.description}
        >
          {task.description}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <TaskAttempt task={task} />
        {task.host && (
          <span className="rounded border border-border px-1.5 py-0.5 font-mono">
            {task.host}
          </span>
        )}
        {task.ownerNeeded && <WaitBadge reason="waiting_on_github_author" />}
        {(!task.ownerNeeded || task.waitReason !== 'waiting_on_github_author' || detail) && (
          <WaitBadge reason={task.waitReason} detail={detail} />
        )}
        {(['p1', 'p2', 'p3'] as const).map((severity) => (
          <span key={severity} className="rounded bg-muted px-1.5 py-0.5">
            {severity.toUpperCase()} {task.findingsSummary[severity]}
          </span>
        ))}
        {task.decisionsCount > 0 && (
          <span>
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
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="break-words">
            {task.assignee.githubLogin ? `@${task.assignee.githubLogin}` : task.assignee.actorId}
          </span>
          {task.assignee.provider && <span>{task.assignee.provider}</span>}
          {task.assignee.host && <span className="font-mono">{task.assignee.host}</span>}
          {task.assignee.pulse && <ProgressPulse pulse={task.assignee.pulse} />}
        </div>
      )}
      {children}
    </li>
  );
}

export function PipelineBoard({
  board,
  renderTaskActions,
}: {
  board: CrewBoardResponse;
  renderTaskActions?: (task: TaskCardData) => ReactNode;
}) {
  const { currentWave, totalWaves, horizon } = board;
  const tasksById = new Map(board.tasks.map((task) => [task.taskId, task]));
  const waves = new Map<number, TaskCardData[]>();
  for (const task of board.tasks) {
    const wave = waves.get(task.waveIndex) ?? [];
    wave.push(task);
    waves.set(task.waveIndex, wave);
  }
  return (
    <section aria-label="Task pipeline" className="space-y-3 rounded-lg border border-border p-3">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">Task pipeline</h3>
        {board.tokenUsage && (
          <div className="flex flex-wrap items-baseline gap-1">
            <TokenUsagePills usage={board.tokenUsage} />
          </div>
        )}
        {totalWaves > 0 && (
          <p className="text-xs text-muted-foreground">
            Wave {currentWave} of {totalWaves}
            {horizon.calibrating
              ? ' (calibrating)'
              : horizon.estimatedRemainingSeconds !== null &&
                ` · ${duration(horizon.estimatedRemainingSeconds)} remaining`}
          </p>
        )}
      </header>
      <ol aria-label="Pipeline stages" className="flex flex-wrap gap-1 text-xs">
        {stages.map(({ key, label }) => {
          const timing = horizon.stageTelemetry.find((entry) => entry.stage === key);
          return (
            <li
              key={key}
              aria-current={board.stage === key ? 'step' : undefined}
              className={`rounded border border-border px-1.5 py-0.5 ${board.stage === key ? 'bg-muted font-medium' : ''}`}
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
      {waves.size === 0 && (
        <p className="text-sm text-muted-foreground">No tasks in the pipeline yet.</p>
      )}
      {[...waves]
        .sort(([a], [b]) => a - b)
        .map(([wave, tasks]) => (
          <section
            key={wave}
            aria-label={`Wave ${wave} of ${totalWaves}`}
            className="space-y-2 border-t border-border pt-2"
          >
            <h4 className="text-xs font-semibold">
              Wave {wave} of {totalWaves}
            </h4>
            {stages.map(({ key, label }) => {
              const cards = tasks.filter((task) => task.stage === key);
              return (
                cards.length > 0 && (
                  <section key={key} aria-label={label} className="space-y-1">
                    <h5 className="text-xs text-muted-foreground">{label}</h5>
                    <ul className="space-y-1">
                      {cards.map((task) => (
                        <TaskCard
                          key={task.taskId}
                          task={task}
                          runId={board.runId}
                          tasksById={tasksById}
                        >
                          {renderTaskActions?.(task)}
                        </TaskCard>
                      ))}
                    </ul>
                  </section>
                )
              );
            })}
          </section>
        ))}
    </section>
  );
}
