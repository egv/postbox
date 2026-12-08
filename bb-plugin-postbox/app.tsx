import { fieldsOf, rowToPatch, type RoleFields, type RoleRow } from './lib/project-role-patch';
import { groupRuns, runAttention } from './lib/crew-list';
import { buildProjectFileConfig, projectEditorFingerprint } from './lib/project-file-config';
import { openCrewMember } from "./member-navigation";
import { createIdentityRegistry } from "./member-model";
import { readMemberRuntime, type RuntimeObservation } from "./member-runtime";
import { MemberOverview } from "./member-overview";
import { createPollController, taskReviewLabel } from "./member-poll";
import { NowPulseStrip, PipelineBoard } from './mission-control-board';
import { MilestoneTimeline } from './milestone-timeline';
import { ScopedApprovalModal, type ScopedApprovalTarget } from './scoped-approval-modal';
import { NewCrewDrawer, type ProjectSpecsPreview } from './new-crew-drawer';
import type { CrewBoardResponse, MissionControlResponse } from '../src/contracts/mission-control';
// bb-plugin-postbox — frontend entry (the Postbox sidebar panel).
//
// Renders natively in bb desktop/web/mobile. Talks ONLY to the plugin server
// RPC (no engine URL or token here). Views: crew-run list and run detail (a
// task pipeline with compact controls, milestones and a steer composer). Data is
// kept current by periodic polling (≤5s).
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode, TextareaHTMLAttributes } from "react";
import { definePluginApp, useRpc, useBbContext, useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import type {
  ActivityItem,
  EngineResult,
  ProjectConfigView,
  RolePatch,
  RoleDef,
  RoleKind,
  RunDetail,
  RunSummary,
  rpcContract,
} from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { RecoveryForm } from "./recovery-form";
import { CleanupAction } from "./cleanup-action";
import { CoordinationPanel, TaskStateLabel } from "./coordination";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type PollStatus = "loading" | "ok" | "unreachable" | "unauthorized" | "error";
const POLL_MS = 3000;
const TERMINAL = new Set(["done", "stopped", "failed"]);

/** Poll an EngineResult-returning RPC on an interval; expose data + a typed
 *  connection status so views can render explicit states (FR-013, SC-002/006). */
function usePoll<T>(
  load: () => Promise<unknown>,
  deps: ReadonlyArray<unknown>,
  active = true,
): { data: T | null; status: PollStatus } {
  const [data, setData] = useState<T | null>(null);
  const [status, setStatus] = useState<PollStatus>("loading");
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (!active) return undefined;
    const poll = createPollController(
      async () => (await loadRef.current()) as EngineResult<T>,
      (res) => {
        if (res.ok) {
          setData(res.data);
          setStatus("ok");
        } else {
          setStatus(
            res.error.code === "unreachable"
              ? "unreachable"
              : res.error.code === "unauthorized"
                ? "unauthorized"
                : "error",
          );
        }
      },
      () => setStatus("error"),
    );
    void poll.tick();
    const timer = setInterval(() => void poll.tick(), POLL_MS);
    return () => {
      poll.stop();
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, ...deps]);
  return { data, status };
}

function StatusNote({ status }: { status: PollStatus }) {
  const text =
    status === "unreachable"
      ? "Can't reach the Postbox engine. Check it's running and the base URL in settings."
      : status === "unauthorized"
        ? "The engine rejected the credential. Set a valid token in plugin settings."
        : "Something went wrong talking to the engine.";
  return (
    <div
      role="alert"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {text}
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function StateChip({ state }: { state: string }) {
  return (
    <span
      className={cn(
        "rounded px-1.5 py-0.5 text-xs font-medium",
        state === "done" && "bg-green-500/15 text-green-600",
        state === "failed" && "bg-destructive/15 text-destructive",
        state === "stopped" && "bg-muted text-muted-foreground",
        (state === "paused" || state === "paused_limit") && "bg-amber-500/15 text-amber-600",
        (state === "executing" || state === "reviewing" || state === "planning") && "bg-blue-500/15 text-blue-600",
      )}
    >
      {state === "needs_human" ? "needs help" : state === 'paused_limit' ? 'Hibernating' : state}
    </span>
  );
}

/** Compact color-coded status dot for the run list (FR-002). */
function StatusDot({ state }: { state: string }) {
  const color =
    state === "done"
      ? "bg-green-500"
      : state === "paused"
        ? "bg-amber-500"
        : state === "failed"
          ? "bg-destructive"
          : state === "stopped"
            ? "bg-muted-foreground"
            : "bg-blue-500"; // executing / planning / reviewing
  return <span role="img" aria-label={state} title={state} className={cn("size-2.5 shrink-0 rounded-full", color)} />;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </div>
  );
}

function RunRow({
  run,
  onOpen,
  selected = false,
}: {
  run: RunSummary;
  onOpen: (id: string) => void;
  selected?: boolean;
}) {
  const attention = runAttention(run);
  return (
    <li>
      <button
        aria-current={selected ? 'true' : undefined}
        className={cn(
          "flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm transition-colors hover:bg-muted/50",
          selected && "bg-blue-500/10 font-medium",
        )}
        onClick={() => onOpen(run.id)}
      >
        <StatusDot state={run.state} />
        <span className="min-w-0 flex-1 truncate">{run.title}</span>
        {attention ? <span className="shrink-0 text-xs font-medium text-amber-700 dark:text-amber-400">
          {attention.ownerNeeded ? 'Needs Author' : 'Needs Triage'}
        </span> : run.state === 'paused_limit' ? <span className="shrink-0 text-xs text-muted-foreground">Hibernating</span> : null}
        <span className="shrink-0 text-xs text-muted-foreground">
          {run.counts.shipped}/{run.counts.tasks}
        </span>
        <Icon name="ChevronRight" className="size-4 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function mergeRunSummaries(
  runs: RunSummary[],
  snapshot: MissionControlResponse | null,
): RunSummary[] {
  if (!snapshot) return runs;
  const { needsAttention, active, recentCompleted } = snapshot.buckets;
  const boards = [...needsAttention, ...active, ...recentCompleted];
  const visible = new Set(boards.map(({ runId }) => runId));
  const summaries = new Map(
    runs.map((run) => [
      run.id,
      {
        ...run,
        ...(run.state === 'failed' && !visible.has(run.id) ? { acknowledged: true } : {}),
      },
    ]),
  );
  for (const board of boards) {
    const summary = summaries.get(board.runId);
    summaries.set(board.runId, {
      ...summary,
      id: board.runId,
      title: summary?.title ?? board.title,
      state: board.state,
      createdAt: board.createdAt,
      updatedAt: board.updatedAt,
      ownerNeeded: board.ownerNeeded,
      counts: summary?.counts ?? {
        tasks: board.counts.totalTasks,
        shipped: board.counts.shippedTasks,
        needsHuman: board.counts.needsAuthorTasks + board.counts.needsTriageTasks,
        failed: board.tasks.filter(({ state }) => state === 'failed').length,
        blocked: board.counts.blockedTasks,
      },
    });
  }
  return [...summaries.values()];
}

export function CrewRunSections({
  runs,
  snapshot,
  onOpen,
  activeRunId,
}: {
  runs: RunSummary[];
  snapshot: MissionControlResponse | null;
  onOpen: (id: string) => void;
  activeRunId?: string | null;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const groups = groupRuns(mergeRunSummaries(runs, snapshot), showHistory, {
    nowMs: snapshot ? Date.parse(snapshot.generatedAt) : Date.now(),
  });
  const historyCount = Math.max(groups.historyCount, snapshot?.buckets.historyCount ?? 0);
  const history = groups.find(({ bucket }) => bucket === 'history');
  const visible = groups.filter(({ bucket }) => bucket !== 'history');
  const rows = (items: RunSummary[]) => (
    <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
      {items.map((run) => (
        <RunRow key={run.id} run={run} onOpen={onOpen} selected={activeRunId === run.id} />
      ))}
    </ul>
  );
  return (
    <div className="space-y-4">
      {snapshot ? <NowPulseStrip snapshot={snapshot} /> : null}
      {visible.length === 0 && !historyCount ? <Empty>No crew runs yet.</Empty> : null}
      {visible.map((group) => (
        <Section key={group.bucket} title={group.title}>
          {rows(group.runs)}
        </Section>
      ))}
      {historyCount > 0 ? (
        <div className="space-y-2">
          <Button
            variant="outline"
            size="sm"
            aria-expanded={showHistory}
            onClick={() => setShowHistory((value) => !value)}
          >
            History ({historyCount})
          </Button>
          {showHistory ? (
            history ? (
              rows(history.runs)
            ) : (
              <Empty>History is available in web Mission Control.</Empty>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RunList({
  rpc,
  onOpen,
  snapshot,
  missionStatus,
  activeRunId,
}: {
  rpc: Rpc;
  onOpen: (id: string) => void;
  snapshot: MissionControlResponse | null;
  missionStatus: PollStatus;
  activeRunId?: string | null;
}) {
  const { data, status } = usePoll<RunSummary[]>(() => rpc.call('listRuns', null), []);
  if (!snapshot && !data) {
    if (status === 'loading' || missionStatus === 'loading')
      return <Empty>Loading crew runs…</Empty>;
    return <StatusNote status={status} />;
  }
  return (
    <div className="space-y-2">
      {snapshot && missionStatus !== 'ok' ? (
        <p role="status" className="text-xs text-amber-700 dark:text-amber-400">
          Mission Control refresh failed. Showing the last view.
        </p>
      ) : null}
      <CrewRunSections
        runs={data ?? []}
        snapshot={snapshot}
        onOpen={onOpen}
        activeRunId={activeRunId}
      />
    </div>
  );
}

/** A compact header control: an icon button with an accessible label + tooltip. */
function IconControl({
  label,
  icon,
  onClick,
  disabled,
  variant = "outline",
  pressed,
}: {
  label: string;
  icon: string;
  onClick: () => void;
  disabled?: boolean;
  variant?: "outline" | "ghost";
  pressed?: boolean;
}) {
  return (
    <span title={label}>
      <Button
        type="button"
        size="icon"
        variant={variant}
        className="size-8"
        disabled={disabled}
        aria-label={label}
        aria-pressed={pressed}
        onClick={onClick}
      >
        <Icon name={icon} className="size-4" />
      </Button>
    </span>
  );
}

/** Bottom message composer — sending steers the crew (FR-005). Disabled with a
 *  hint when the run is terminal. */
function Composer({
  busy,
  terminal,
  onSend,
}: {
  busy: boolean;
  terminal: boolean;
  onSend: (guidance: string) => void;
}) {
  const [text, setText] = useState("");
  const disabled = busy || terminal;
  return (
    <div className="shrink-0 space-y-1 pt-1">
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const g = text.trim();
          if (g) {
            onSend(g);
            setText("");
          }
        }}
      >
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={terminal ? "Run ended — steering disabled" : "Message the crew…"}
          disabled={disabled}
          className="h-9 flex-1"
        />
        <Button
          size="icon"
          type="submit"
          className="size-9"
          disabled={disabled || text.trim() === ""}
          aria-label="Send guidance"
        >
          <Icon name="Send" className="size-4" />
        </Button>
      </form>
      {terminal ? (
        <p className="px-1 text-xs text-muted-foreground">This run has ended; you can no longer steer the crew.</p>
      ) : null}
    </div>
  );
}

type DetailSectionTab = 'all' | 'board' | 'pool' | 'decisions';

export function RunDetailView({
  rpc,
  runId,
  onBack,
  snapshot,
  splitOpen,
  onToggleSplit,
}: {
  rpc: Rpc;
  runId: string;
  onBack: () => void;
  snapshot?: MissionControlResponse | null;
  splitOpen?: boolean;
  onToggleSplit?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [sectionTab, setSectionTab] = useState<DetailSectionTab>('all');
  const nav = useBbNavigate();
  const sdk = useSdk();
  const identities = useRef(createIdentityRegistry()).current;
  const [runtime, setRuntime] = useState<ReadonlyMap<string, RuntimeObservation>>(new Map());
  const { data, status } = usePoll<RunDetail>(
    () => rpc.call('getRun', { runId }),
    [runId, refreshKey],
  );
  const { data: fetchedBoard, status: boardStatus } = usePoll<CrewBoardResponse>(
    () => rpc.call('getRunBoard', { runId }),
    [runId, refreshKey],
  );
  const board = fetchedBoard?.runId === runId ? fetchedBoard : null;

  const { data: events, status: activityStatus } = usePoll<ActivityItem[]>(
    () => rpc.call('getActivity', { runId }),
    [runId, refreshKey],
    !!data,
  );
  identities.update(data?.members ?? [], events ?? []);
  const threadIdsKey = JSON.stringify(
    [...new Set((data?.members ?? []).flatMap((m) => (m.bbThreadId ? [m.bbThreadId] : [])))].sort(),
  );
  useEffect(() => {
    const ids = JSON.parse(threadIdsKey) as string[];
    setRuntime(new Map());
    const poll = createPollController(
      () => readMemberRuntime(sdk.threads, ids),
      setRuntime,
      () => setRuntime(new Map()),
    );
    void poll.tick();
    const timer = setInterval(() => void poll.tick(), POLL_MS);
    return () => {
      poll.stop();
      clearInterval(timer);
    };
  }, [sdk.threads, threadIdsKey, runId]);

  // Resolve an activity author (actor id) to its bb thread, so chat entries and
  // member rows can open the agent's actual thread in bb.
  const threadFor = useCallback(
    (actorId: string | null): string | null =>
      (actorId && data?.members.find((m) => m.id === actorId)?.bbThreadId) || null,
    [data],
  );
  const openThread = useCallback((threadId: string) => openCrewMember(nav, threadId), [nav]);

  const act = useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      const res = (await fn()) as EngineResult<unknown>;
      if (!res.ok) setActionError(res.error.message);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, []);

  const terminal = data ? TERMINAL.has(data.state) : true;
  const refresh = () => setRefreshKey((value) => value + 1);
  const runNodes =
    snapshot?.contributorPool.filter((node) => {
      return (
        node.activeAssignments.some((assignment) => assignment.runId === runId) ||
        data?.members.some((member) => member.id === node.nodeId)
      );
    }) ?? [];
  const activityState =
    activityStatus === 'ok' ? 'ok' : activityStatus === 'loading' ? 'loading' : 'error';
  const runState = board?.state ?? data?.state;
  const runTitle = data?.title ?? board?.title;

  function taskActions(
    task: RunDetail['tasks'][number],
    findings?: CrewBoardResponse['tasks'][number]['findingsSummary'],
  ) {
    if (
      !data ||
      task.state !== 'needs_human' ||
      (data.state !== 'paused' && data.state !== 'executing')
    )
      return null;
    const review = data.reviewRecoveries?.find(
      (entry) =>
        entry.taskId === task.id &&
        entry.attempt === task.attempt &&
        entry.status === 'needs_operator',
    );
    const failure = task.workerFailureProof;
    const base = { runId, taskId: task.id, expectedRevision: data.revision ?? 0 };
    let target: ScopedApprovalTarget | undefined;
    if (data.revision !== undefined && review) {
      target = {
        ...base,
        kind: 'reopen_review',
        parkedAttempt: review.attempt,
        verdict: 'NEEDS_WORK',
        summary: review.feedback,
        findings,
      };
    } else if (data.revision !== undefined && failure) {
      const event = events?.find((item) => item.id === failure);
      target = {
        ...base,
        kind: 'resolve_decision',
        failureEventId: failure,
        summary: event?.detail ?? event?.summary,
      };
    }
    const recovery = (
      <RecoveryForm
        runId={runId}
        taskId={task.id}
        revision={data.revision ?? 0}
        retry={(input) => rpc.call('retryTask', input)}
        refresh={refresh}
      />
    );
    return target ? (
      <div className="space-y-2 pt-2">
        <ScopedApprovalModal
          target={target}
          refresh={refresh}
          approve={({ parkedAttempt, failureEventId, ...input }) => {
            if (parkedAttempt !== undefined)
              return rpc.call('reopenReviewFromUi', { ...input, parkedAttempt }) as Promise<
                EngineResult<unknown>
              >;
            if (failureEventId === undefined) throw new Error('Missing worker refusal event.');
            return rpc.call('resolveWorkerDecisionFromUi', { ...input, failureEventId }) as Promise<
              EngineResult<unknown>
            >;
          }}
        />
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">Retry options</summary>
          {recovery}
        </details>
      </div>
    ) : (
      recovery
    );
  }

  const tasksById = new Map(data?.tasks.map((task) => [task.id, task]));
  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <IconControl label="Back to runs" icon="ChevronLeft" variant="ghost" onClick={onBack} />
        {onToggleSplit ? (
          <IconControl
            label={splitOpen ? 'Hide run rail' : 'Show split console'}
            icon="PanelLeft"
            variant="ghost"
            pressed={splitOpen}
            onClick={onToggleSplit}
          />
        ) : null}
        {runState ? <StateChip state={runState} /> : null}
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={runTitle ?? runId}>
          {runTitle ?? 'Loading…'}
        </span>
        {data ? (
          <div className="flex items-center gap-1">
            <IconControl
              label="Pause run"
              icon="Pause"
              disabled={busy || terminal}
              onClick={() => void act(() => rpc.call('pauseRun', { runId }))}
            />
            <IconControl
              label="Resume run"
              icon="Play"
              disabled={busy || data.state !== 'paused'}
              onClick={() => void act(() => rpc.call('resumeRun', { runId }))}
            />
            <IconControl
              label="Cancel run"
              icon="X"
              disabled={busy || terminal}
              onClick={() => {
                if (confirm('Cancel this crew run?')) {
                  void act(() => rpc.call('cancelRun', { runId }));
                }
              }}
            />
          </div>
        ) : null}
      </div>

      {actionError ? (
        <p role="alert" className="shrink-0 text-sm text-destructive">
          {actionError}
        </p>
      ) : null}

      {!data && !board ? (
        status === 'loading' || boardStatus === 'loading' ? (
          <Empty>Loading run…</Empty>
        ) : (
          <StatusNote status={status} />
        )
      ) : (
        <>
          <div
            aria-label="Console view tabs"
            className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border pb-2 text-xs"
          >
            {(
              [
                ['all', 'All panes'],
                ['board', 'Kanban & X-Ray'],
                ['pool', 'Contributor Pool'],
                ['decisions', 'Decisions & Log'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={sectionTab === key}
                onClick={() => setSectionTab(key)}
                className={cn(
                  'rounded-md border px-2.5 py-1 transition-colors',
                  sectionTab === key
                    ? 'border-blue-500/60 bg-blue-500/10 font-medium text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted/40',
                )}
              >
                {label}
              </button>
            ))}
            {board?.github?.issueUrl ? (
              <a
                href={board.github.issueUrl}
                target="_blank"
                rel="noreferrer"
                className="ml-auto text-xs underline"
              >
                GitHub issue
              </a>
            ) : null}
          </div>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
            {(sectionTab === 'all' || sectionTab === 'board') &&
              (board ? (
                <PipelineBoard
                  board={board}
                  renderTaskActions={(card) => {
                    const task = tasksById.get(card.taskId);
                    return task ? taskActions(task, card.findingsSummary) : null;
                  }}
                />
              ) : data ? (
                <Section title="Tasks">
                  {data.tasks.length === 0 ? (
                    <Empty>No tasks yet.</Empty>
                  ) : (
                    <ul className="divide-y divide-border rounded-lg border border-border bg-card">
                      {data.tasks.map((task) => (
                        <li key={task.id}>
                          <div className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
                            <TaskStateLabel task={task} detail={data} />
                            <span className="min-w-0 flex-1">{task.description || task.id}</span>
                            {task.claimedBy ? (
                              <span className="text-xs text-muted-foreground">
                                {identities.actorLabel(task.claimedBy, null)}
                              </span>
                            ) : null}
                            {task.state === 'completed' &&
                            task.awaitingReview !== true &&
                            task.accepted === undefined &&
                            taskReviewLabel(task) ? (
                              <span className="text-xs text-muted-foreground">
                                {taskReviewLabel(task)}
                              </span>
                            ) : null}
                          </div>
                          {taskActions(task)}
                        </li>
                      ))}
                    </ul>
                  )}
                </Section>
              ) : null)}
            {(sectionTab === 'all' || sectionTab === 'pool') && (
              <MemberOverview
                runStale={data ? status !== 'ok' && status !== 'loading' : boardStatus !== 'ok'}
                members={data?.members ?? []}
                tasks={data?.tasks ?? []}
                events={events}
                activityStatus={activityState}
                identities={identities}
                runtime={runtime}
                nav={nav}
                contributorPool={runNodes}
                nowMs={snapshot ? Date.parse(snapshot.generatedAt) : Date.now()}
              />
            )}
            {(sectionTab === 'all' || sectionTab === 'decisions') && data ? (
              <CoordinationPanel
                compact
                key={runId}
                detail={data}
                onRequest={(body) =>
                  rpc.call('requestChange', { runId, ...body }) as Promise<EngineResult<unknown>>
                }
                onDecision={(body) =>
                  rpc.call('decideChange', { runId, ...body }) as Promise<EngineResult<unknown>>
                }
                onChanged={refresh}
              />
            ) : null}
            {(sectionTab === 'all' || sectionTab === 'decisions') && data ? (
              <MilestoneTimeline
                events={events}
                status={activityState}
                summary={data.summary}
                actorLabel={(actorId, role) =>
                  role === 'operator' ? 'You' : identities.actorLabel(actorId, role)
                }
                threadFor={threadFor}
                onOpenThread={openThread}
              />
            ) : null}
          </div>

          {data ? (
            <Composer
              busy={busy}
              terminal={terminal}
              onSend={(g) => void act(() => rpc.call('steerRun', { runId, guidance: g }))}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

// ---- Feature 006: role & model settings -----------------------------------

/** The built-in roles the engine seeds; their kind/key cannot change and they
 *  cannot be deleted (only label/description/prompt/model are editable). */
const BUILTIN_ROLE_KEYS = new Set(["planner", "worker", "reviewer"]);
const MODELS_DATALIST_ID = "postbox-model-suggestions";

/** A multi-line text field styled like {@link Input} (no Textarea in the kit). */
function TextArea({
  value,
  onChange,
  rows = 6,
  ...props
}: {
  value: string;
  onChange: (v: string) => void;
  rows?: number;
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  return (
    <textarea
      value={value}
      rows={rows}
      onChange={(e) => onChange(e.target.value)}
      className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
      {...props}
    />
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1 text-sm">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

/** A pinned-model picker: free text with the engine's models as suggestions. */
function ModelInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      list={MODELS_DATALIST_ID}
      placeholder="Run/default model (leave blank)"
      className="h-9"
    />
  );
}

/**
 * Load the GLOBAL roles + models once, with a manual reload — settings edits are
 * stateful so we deliberately do not poll and clobber in-progress typing. The
 * global roles are the DB defaults (feature 006); per-project overrides are
 * file-backed and edited separately (feature 010 FR-004/FR-005).
 */
function useRolesAndModels(
  rpc: Rpc,
  nonce: number,
): {
  roles: RoleDef[] | null;
  models: string[];
  status: PollStatus;
} {
  const [roles, setRoles] = useState<RoleDef[] | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [status, setStatus] = useState<PollStatus>("loading");
  useEffect(() => {
    let stop = false;
    void (async () => {
      const [rolesRes, modelsRes] = (await Promise.all([
        rpc.call("listRoles", null),
        rpc.call("listModels", null),
      ])) as [EngineResult<{ roles: RoleDef[] }>, EngineResult<{ models: string[] }>];
      if (stop) return;
      if (rolesRes.ok) {
        setRoles(rolesRes.data.roles);
        setModels(modelsRes.ok ? modelsRes.data.models : []);
        setStatus("ok");
      } else {
        setStatus(
          rolesRes.error.code === "unreachable"
            ? "unreachable"
            : rolesRes.error.code === "unauthorized"
              ? "unauthorized"
              : "error",
        );
      }
    })();
    return () => {
      stop = true;
    };
  }, [rpc, nonce]);
  return { roles, models, status };
}

/** Client-side mirror of the engine's safe-token rule for a tag slug. */
function isSafeTag(slug: string): boolean {
  return /^[A-Za-z0-9._:/-]+$/.test(slug) && !slug.startsWith("-");
}

/**
 * Edit a role's capability tags (feature 007 FR-004): removable chips plus an
 * add-tag input that trims, safe-slugs, and dedupes client-side. The engine
 * re-validates/dedupes on write; tags only inform the planner's routing.
 */
function TagsField({ tags, onChange }: { tags: string[]; onChange: (next: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const addTag = () => {
    const slug = draft.trim();
    setDraft("");
    if (!isSafeTag(slug) || tags.includes(slug)) return;
    onChange([...tags, slug]);
  };
  return (
    <div className="block space-y-1 text-sm">
      <span className="text-xs font-medium text-muted-foreground">Tags</span>
      <div className="space-y-2">
        {tags.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {tags.map((t) => (
              <span key={t} className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 font-mono text-xs">
                {t}
                <button
                  type="button"
                  aria-label={`Remove tag ${t}`}
                  onClick={() => onChange(tags.filter((x) => x !== t))}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Icon name="X" className="size-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addTag();
            }
          }}
          onBlur={addTag}
          placeholder="Add a tag, press Enter"
          className="h-9"
        />
      </div>
    </div>
  );
}

/**
 * Edit one GLOBAL role: label/description/prompt/model/tags. Save writes the
 * global default; custom roles can be deleted. Per-project overrides are
 * file-backed (feature 010) and edited in the project scope, not here.
 */
function RoleEditor({ rpc, role, onChanged }: { rpc: Rpc; role: RoleDef; onChanged: () => void }) {
  const [label, setLabel] = useState(role.label);
  const [description, setDescription] = useState(role.description);
  const [prompt, setPrompt] = useState(role.prompt);
  const [model, setModel] = useState(role.model ?? "");
  const [host, setHost] = useState(role.host ?? "");
  const [tags, setTags] = useState<string[]>(role.tags);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const builtin = BUILTIN_ROLE_KEYS.has(role.key);

  const run = useCallback(async (fn: () => Promise<unknown>, after: () => void) => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = (await fn()) as EngineResult<unknown>;
      if (res.ok) after();
      else setError(res.error.message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, []);

  const save = () =>
    void run(
      () =>
        rpc.call("upsertRole", {
          key: role.key,
          label: label.trim(),
          kind: role.kind,
          description,
          prompt,
          model: model.trim() === "" ? null : model.trim(),
          host: host.trim() === "" ? null : host.trim(),
          tags,
        }),
      () => {
        setSaved(true);
        onChanged();
      },
    );

  const remove = () => {
    if (!confirm(`Delete custom role "${role.label}"?`)) return;
    void run(() => rpc.call("deleteRole", { key: role.key }), onChanged);
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-4">
      <div className="flex items-center gap-2">
        <span className="rounded bg-muted px-2 py-0.5 font-mono text-xs">{role.key}</span>
        <span className="text-xs text-muted-foreground">{role.kind}</span>
        {builtin ? (
          <span className="text-xs text-muted-foreground">(built-in)</span>
        ) : (
          <span className="rounded bg-blue-500/15 px-2 py-0.5 text-xs text-blue-600">custom</span>
        )}
      </div>
      <Field label="Label">
        <Input value={label} onChange={(e) => setLabel(e.target.value)} className="h-9" />
      </Field>
      <Field label="Description">
        <Input value={description} onChange={(e) => setDescription(e.target.value)} className="h-9" />
      </Field>
      <Field label="Prompt">
        <TextArea value={prompt} onChange={setPrompt} rows={8} />
      </Field>
      <Field label="Model">
        <ModelInput value={model} onChange={setModel} />
      </Field>
      <Field label="Host (optional BB host ID or machine name)">
        <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="Default project host" className="h-9" />
      </Field>
      <TagsField tags={tags} onChange={setTags} />
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" disabled={busy || label.trim() === ""} onClick={save}>
          Save
        </Button>
        {!builtin ? (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={remove}>
            Delete
          </Button>
        ) : null}
        {saved ? <span className="text-xs text-green-600">Saved</span> : null}
      </div>
    </div>
  );
}

/** Create a new custom (worker- or reviewer-kind) GLOBAL role. */
function AddRoleForm({ rpc, onAdded }: { rpc: Rpc; onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<RoleKind>("worker");
  const [description, setDescription] = useState("");
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");
  const [host, setHost] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setKey("");
    setLabel("");
    setKind("worker");
    setDescription("");
    setPrompt("");
    setModel("");
    setHost("");
    setTags([]);
    setError(null);
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = (await rpc.call("upsertRole", {
        key: key.trim(),
        label: label.trim(),
        kind,
        description,
        prompt,
        model: model.trim() === "" ? null : model.trim(),
        ...(host.trim() ? { host: host.trim() } : {}),
        tags,
      })) as EngineResult<unknown>;
      if (res.ok) {
        reset();
        setOpen(false);
        onAdded();
      } else {
        setError(res.error.message);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Icon name="Plus" className="mr-1 size-4" /> Add custom role
      </Button>
    );
  }
  return (
    <div className="space-y-3 rounded-lg border border-dashed border-border bg-card p-4">
      <h3 className="text-sm font-semibold">New custom role</h3>
      <Field label="Key (safe slug, e.g. security-reviewer)">
        <Input value={key} onChange={(e) => setKey(e.target.value)} className="h-9" />
      </Field>
      <Field label="Label">
        <Input value={label} onChange={(e) => setLabel(e.target.value)} className="h-9" />
      </Field>
      <Field label="Kind">
        <select
          value={kind}
          onChange={(e) => setKind(e.target.value as RoleKind)}
          className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <option value="worker">worker</option>
          <option value="reviewer">reviewer</option>
        </select>
      </Field>
      <Field label="Description">
        <Input value={description} onChange={(e) => setDescription(e.target.value)} className="h-9" />
      </Field>
      <Field label="Prompt">
        <TextArea value={prompt} onChange={setPrompt} rows={8} />
      </Field>
      <Field label="Model">
        <ModelInput value={model} onChange={setModel} />
      </Field>
      <Field label="Host (optional BB host ID or machine name)">
        <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="Default project host" className="h-9" />
      </Field>
      <TagsField tags={tags} onChange={setTags} />
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy || key.trim() === "" || label.trim() === ""}
          onClick={() => void create()}
        >
          Create
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            reset();
            setOpen(false);
          }}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

/**
 * The Settings scope: "" = the global DB defaults, or an absolute repo path whose
 * `.postbox/crew.yaml` is edited (feature 010 FR-004). Repo paths are remembered
 * client-side only (there is no DB project list anymore — the file is the source
 * of truth); the chosen scope drives which editor renders.
 */
function ScopePicker({ scope, paths, onScope }: { scope: string; paths: string[]; onScope: (scope: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const options = scope === "" || paths.includes(scope) ? paths : [...paths, scope];
  const add = () => {
    const path = draft.trim();
    setDraft("");
    setAdding(false);
    if (path !== "") onScope(path);
  };
  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-3">
      <Field label="Scope">
        <select
          value={scope}
          onChange={(e) => onScope(e.target.value)}
          className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <option value="">Global defaults</option>
          {options.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </Field>
      {adding ? (
        <div className="flex items-center gap-2">
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
            placeholder="Absolute repo path, e.g. /Users/me/project"
            className="h-9"
          />
          <Button type="button" size="sm" onClick={add}>
            Use
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setAdding(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button type="button" size="sm" variant="outline" onClick={() => setAdding(true)}>
          <Icon name="Plus" className="mr-1 size-4" /> Add project repo path
        </Button>
      )}
    </div>
  );
}

/** One role's fields in the project (file) editor. */
function ProjectRoleFields({
  row,
  onChange,
  onRemove,
}: {
  row: RoleRow;
  onChange: (fields: RoleFields) => void;
  onRemove: (() => void) | undefined;
}) {
  const f = row.fields;
  const overridden = !row.global || rowToPatch(row) !== null;
  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-4">
      <div className="flex items-center gap-2">
        <span className="rounded bg-muted px-2 py-0.5 font-mono text-xs">{row.key}</span>
        <span className="text-xs text-muted-foreground">{row.kind}</span>
        {row.global ? null : <span className="rounded bg-blue-500/15 px-2 py-0.5 text-xs text-blue-600">custom</span>}
        {overridden ? (
          <span className="rounded bg-amber-500/15 px-2 py-0.5 text-xs text-amber-600">overridden</span>
        ) : null}
        {onRemove ? (
          <button
            type="button"
            aria-label={`Remove role ${row.key}`}
            onClick={onRemove}
            className="ml-auto text-muted-foreground hover:text-foreground"
          >
            <Icon name="Trash2" className="size-4" />
          </button>
        ) : null}
      </div>
      <Field label="Label">
        <Input value={f.label} onChange={(e) => onChange({ ...f, label: e.target.value })} className="h-9" />
      </Field>
      <Field label="Description">
        <Input
          value={f.description}
          onChange={(e) => onChange({ ...f, description: e.target.value })}
          className="h-9"
        />
      </Field>
      <Field label="Prompt">
        <TextArea value={f.prompt} onChange={(prompt) => onChange({ ...f, prompt })} rows={8} />
      </Field>
      <Field label="Model">
        <ModelInput value={f.model} onChange={(model) => onChange({ ...f, model })} />
      </Field>
      <Field label="Host (optional BB host ID or machine name)">
        <Input
          value={f.host}
          onChange={(e) => onChange({ ...f, host: e.target.value })}
          placeholder="Default project host"
          className="h-9"
        />
      </Field>
      <TagsField tags={f.tags} onChange={(tags) => onChange({ ...f, tags })} />
    </div>
  );
}

/** Add a file-only custom (worker/reviewer) role to the project editor draft. */
function AddProjectRole({ onAdd }: { onAdd: (key: string, kind: RoleKind) => string | null }) {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [kind, setKind] = useState<RoleKind>("worker");
  const [error, setError] = useState<string | null>(null);
  if (!open) {
    return (
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Icon name="Plus" className="mr-1 size-4" /> Add project role
      </Button>
    );
  }
  const create = () => {
    const err = onAdd(key.trim(), kind);
    if (err) {
      setError(err);
      return;
    }
    setKey("");
    setKind("worker");
    setError(null);
    setOpen(false);
  };
  return (
    <div className="space-y-3 rounded-lg border border-dashed border-border bg-card p-4">
      <h3 className="text-sm font-semibold">New project role</h3>
      <Field label="Key (safe slug, e.g. security-reviewer)">
        <Input value={key} onChange={(e) => setKey(e.target.value)} className="h-9" />
      </Field>
      <Field label="Kind">
        <select
          value={kind}
          onChange={(e) => setKind(e.target.value as RoleKind)}
          className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <option value="worker">worker</option>
          <option value="reviewer">reviewer</option>
        </select>
      </Field>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" disabled={key.trim() === ""} onClick={create}>
          Add
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/**
 * The PROJECT scope editor (feature 010 FR-004): reads and writes the repo's
 * `.postbox/crew.yaml` through the config RPCs — the single source of truth, no DB
 * copy. The whole file is assembled from the edits and written on one Save (an
 * uncommitted change the operator commits). Only fields that differ from the
 * global role are written, so the file stays a minimal patch.
 */
export function ProjectConfigEditor({ rpc, repoPath }: { rpc: Rpc; repoPath: string }) {
  const [view, setView] = useState<ProjectConfigView | null>(null);
  const [status, setStatus] = useState<PollStatus>("loading");
  const [maxWorkers, setMaxWorkers] = useState("");
  const [rows, setRows] = useState<RoleRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [baselineChanged, setBaselineChanged] = useState(false);
  const baseline = useRef<{ rpc: Rpc; repoPath: string; nonce: number; fingerprint: string } | null>(null);
  const draftEdited = useRef(false);

  useEffect(() => {
    let stop = false;
    setStatus("loading");
    setSaved(false);
    setBaselineChanged(false);
    void (async () => {
      try {
        const result = (await rpc.call("getProjectConfig", { repoPath, withRoleBaseline: true })) as EngineResult<ProjectConfigView>;
        if (stop) return;
        if (!result.ok) {
          setStatus(result.error.code === "unreachable" ? "unreachable" : result.error.code === "unauthorized" ? "unauthorized" : "error");
          setError(result.error.message);
          return;
        }
        const next = result.data;
        if (!Array.isArray(next.globalRoles)) throw new Error("Global role settings are unavailable.");
        const fingerprint = projectEditorFingerprint(next);
        if (draftEdited.current && baseline.current?.fingerprint !== fingerprint) {
          setBaselineChanged(true);
          throw new Error("Settings changed since this draft was opened. Reload to review the current file before saving.");
        }
        if (!draftEdited.current) {
          const globalByKey = new Map(next.globalRoles.map((role) => [role.key, role]));
          setView(next);
          setMaxWorkers(next.config.maxParallelWorkers === undefined ? "" : String(next.config.maxParallelWorkers));
          setRows(next.roles.map((role) => ({
            key: role.key, kind: role.kind, global: globalByKey.get(role.key), fields: fieldsOf(role),
          })));
        }
        baseline.current = { rpc, repoPath, nonce, fingerprint };
        setStatus("ok");
        setError(null);
      } catch (cause) {
        if (!stop) {
          setStatus("error");
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    })();
    return () => {
      stop = true;
    };
  }, [rpc, repoPath, nonce]);

  const canSave = () => {
    const loaded = baseline.current;
    return status === "ok" && !busy && view !== null && loaded?.rpc === rpc && loaded.repoPath === repoPath && loaded.nonce === nonce;
  };
  const retrySettings = () => {
    setStatus("loading");
    setNonce((n) => n + 1);
  };
  const updateRow = (key: string, fields: RoleFields) => {
    draftEdited.current = true;
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, fields } : r)));
  };
  const removeRow = (key: string) => {
    draftEdited.current = true;
    setRows((rs) => rs.filter((r) => r.key !== key));
  };

  const addRow = (key: string, kind: RoleKind): string | null => {
    if (rows.some((r) => r.key === key)) return `a role named "${key}" already exists`;
    draftEdited.current = true;
    setRows((rs) => [
      ...rs,
      {
        key,
        kind,
        global: undefined,
        fields: { label: key, description: "", prompt: "", model: "", tags: [], provider: "", reasoningLevel: "", host: "" },
      },
    ]);
    return null;
  };

  const save = async () => {
    if (!canSave() || !view) return;
    const trimmed = maxWorkers.trim();
    const max = trimmed === "" ? undefined : Number.parseInt(trimmed, 10);
    if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
      setError("Max parallel workers must be a positive whole number, or blank for the default.");
      return;
    }
    const roles: Record<string, RolePatch> = {};
    for (const row of rows) {
      const patch = rowToPatch(row, view.config.roles?.[row.key]);
      if (patch) roles[row.key] = patch;
    }
    const config = buildProjectFileConfig({}, max, roles);
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = (await rpc.call("setProjectConfig", {
        repoPath,
        config,
      })) as EngineResult<unknown>;
      if (res.ok) {
        draftEdited.current = false;
        setSaved(true);
        retrySettings();
      } else {
        if (res.error.code === "engineNotReady" || res.error.code === "engineResponseUncertain") setStatus("error");
        setError(res.error.message);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const retryButton = status !== "ok" && status !== "loading" && (
    <Button type="button" size="sm" variant="outline" onClick={retrySettings}>Retry settings</Button>
  );
  if (!view) {
    return status === "loading" ? <Empty>Loading project config…</Empty> : (
      <>
        <StatusNote status={status} />
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        {retryButton}
      </>
    );
  }
  return (
    <>
      <div className="space-y-1 rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
        <p>
          This project scope is <span className="font-medium text-foreground">file-backed</span>: Save writes the
          repo&apos;s crew config file (an uncommitted change you commit).
        </p>
        {view ? <p className="break-all font-mono">{view.configPath}</p> : null}
      </div>
      <fieldset disabled={!canSave()} className="m-0 min-w-0 space-y-3 border-0 p-0">
      <div className="space-y-2 rounded-lg border border-border bg-card p-4">
        <Field label="Max parallel workers (blank = global default)">
          <Input
            value={maxWorkers}
            onChange={(e) => {
              draftEdited.current = true;
              setMaxWorkers(e.target.value);
            }}
            inputMode="numeric"
            placeholder="Global default"
            className="h-9"
          />
        </Field>
      </div>
      {rows.map((row) => (
        <ProjectRoleFields
          key={row.key}
          row={row}
          onChange={(fields) => updateRow(row.key, fields)}
          onRemove={row.global ? undefined : () => removeRow(row.key)}
        />
      ))}
      <AddProjectRole onAdd={addRow} />
      </fieldset>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" disabled={!canSave()} onClick={() => void save()}>
          Save file
        </Button>
        {retryButton}
        {baselineChanged && status !== "loading" ? (
          <Button type="button" size="sm" variant="outline" onClick={() => {
            draftEdited.current = false;
            retrySettings();
          }}>Discard draft and reload</Button>
        ) : null}
        {saved ? <span className="text-xs text-green-600">Saved</span> : null}
      </div>
    </>
  );
}

/** Settings shown INSIDE the Postbox panel (FR-004) — opened by the header gear.
 *  A scope picker chooses the Global DB defaults or a project repo whose
 *  `.postbox/crew.yaml` is edited (feature 010 FR-004/FR-005). */
function SettingsView({ rpc, onBack }: { rpc: Rpc; onBack: () => void }) {
  const [scope, setScope] = useState("");
  const [paths, setPaths] = useState<string[]>([]);
  const [nonce, setNonce] = useState(0);
  const reload = () => setNonce((n) => n + 1);
  const { roles, models, status } = useRolesAndModels(rpc, nonce);
  const chooseScope = (next: string) => {
    if (next !== "" && !paths.includes(next)) setPaths((p) => [...p, next]);
    setScope(next);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-3 flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <Icon name="ChevronLeft" className="size-4" /> Runs
        </Button>
        <span className="text-sm font-semibold">Settings</span>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
        <p className="text-xs text-muted-foreground">
          {scope === ""
            ? "Edit each global role's prompt, pinned model, and tags. Built-in roles can be tuned but not removed; add custom worker/reviewer roles the planner can assign work to."
            : "Editing this project's .postbox/crew.yaml. Each role shows its effective value (global unless overridden); Save writes the file, which you then commit."}
        </p>
        <ScopePicker scope={scope} paths={paths} onScope={chooseScope} />
        <datalist id={MODELS_DATALIST_ID}>
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        {scope !== "" ? (
          <ProjectConfigEditor key={scope} rpc={rpc} repoPath={scope} />
        ) : status !== "ok" && !roles ? (
          status === "loading" ? (
            <Empty>Loading roles…</Empty>
          ) : (
            <StatusNote status={status} />
          )
        ) : roles ? (
          <>
            {roles.map((role) => (
              <RoleEditor key={role.key} rpc={rpc} role={role} onChanged={reload} />
            ))}
            <AddRoleForm rpc={rpc} onAdded={reload} />
          </>
        ) : null}
      </div>
    </div>
  );
}

function PostboxPage() {
  const rpc = useRpc<typeof rpcContract>();
  const { projectId } = useBbContext();
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [splitConsole, setSplitConsole] = useState(
    () => typeof window !== 'undefined' && window.innerWidth >= 960,
  );
  const { data: snapshot, status: missionStatus } = usePoll<MissionControlResponse>(
    () => rpc.call('getMissionControlNow', {}),
    [],
    !showSettings,
  );
  const [project, setProject] = useState<{
    bbProject: string;
    repoPath: string;
    name: string;
  } | null>(null);
  useEffect(() => {
    let current = true;
    if (projectId) {
      void rpc
        .call('getLaunchProject', { bbProject: projectId })
        .then((value) => {
          const result = value as EngineResult<NonNullable<typeof project>>;
          if (current) setProject(result.ok ? result.data : null);
        })
        .catch(() => {
          if (current) setProject(null);
        });
    }
    return () => {
      current = false;
    };
  }, [projectId, rpc]);
  const launchProject = project?.bbProject === projectId ? project : null;
  const runRailHeader = (
    <div className="mb-3 flex items-center justify-between gap-2">
      <span className="text-sm font-semibold">Crew runs</span>
      <div className="flex items-center gap-1.5">
        {launchProject ? (
          <NewCrewDrawer
            project={launchProject}
            loadSpecs={(scope) =>
              rpc.call('listProjectSpecs', scope) as Promise<EngineResult<ProjectSpecsPreview>>
            }
            start={(input) =>
              rpc.call('startCrewFromUi', input) as Promise<EngineResult<{ id: string }>>
            }
            onLaunched={setOpenRun}
          />
        ) : null}
        <IconControl
          label="Settings"
          icon="Settings"
          variant="ghost"
          onClick={() => setShowSettings(true)}
        />
      </div>
    </div>
  );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className={cn(
          'mx-auto box-border flex min-h-0 w-full flex-1 flex-col px-4 pb-4 pt-3 md:px-5 md:pt-4',
          openRun ? 'max-w-7xl' : 'max-w-4xl',
        )}
      >
        {showSettings ? (
          <SettingsView rpc={rpc} onBack={() => setShowSettings(false)} />
        ) : openRun && splitConsole ? (
          <div
            className="min-h-0 flex-1"
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(240px, 290px) minmax(0, 1fr)',
              gap: '1rem',
            }}
          >
            <aside
              aria-label="Crew runs rail"
              className="flex min-h-0 flex-col border-r border-border pr-3"
            >
              {runRailHeader}
              <div className="min-h-0 flex-1 overflow-y-auto">
                <RunList
                  rpc={rpc}
                  onOpen={setOpenRun}
                  snapshot={snapshot}
                  missionStatus={missionStatus}
                  activeRunId={openRun}
                />
              </div>
            </aside>
            <RunDetailView
              key={openRun}
              rpc={rpc}
              runId={openRun}
              onBack={() => setOpenRun(null)}
              snapshot={snapshot}
              splitOpen={splitConsole}
              onToggleSplit={() => setSplitConsole((value) => !value)}
            />
          </div>
        ) : openRun ? (
          <RunDetailView
            key={openRun}
            rpc={rpc}
            runId={openRun}
            onBack={() => setOpenRun(null)}
            snapshot={snapshot}
            splitOpen={splitConsole}
            onToggleSplit={() => setSplitConsole((value) => !value)}
          />
        ) : (
          <>
            {runRailHeader}
            <div className="min-h-0 flex-1 overflow-y-auto">
              <CleanupAction
                preview={() => rpc.call('previewFinishedCrewThreads', null)}
                audit={() => rpc.call('auditCrewThreadCoverage', null)}
              />
              <RunList
                rpc={rpc}
                onOpen={setOpenRun}
                snapshot={snapshot}
                missionStatus={missionStatus}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "postbox",
    title: "Postbox",
    icon: "./assets/postbox.svg",
    path: "postbox",
    component: PostboxPage,
  });

  // Feature 012 (FR-004): a `/crew` composer command. SPIKE outcome (see
  // specs/012-start-crew-from-chat/research.md): the run handler can read the
  // thread id (composer.scope) and the draft (composer.text), but it has NO
  // imperative RPC client — `useRpc` is a React hook, uncallable from a run()
  // callback, and the handler ctx exposes only `{ composer }` — so it cannot
  // start the crew directly. Fallback path: rewrite the draft into a
  // ready-to-send prompt the chatting agent runs via the `postbox_start_crew`
  // tool (FR-003), which resolves THIS thread's repo from ctx.threadId. The user
  // reviews the prompt and presses Enter (a live operator check, not a blocker).
  app.composer.experimental_registerCommand({
    id: "crew",
    title: "Start a Postbox crew for this repo",
    run({ composer }) {
      const brief = composer.text.trim();
      const prompt = brief
        ? `Start a Postbox crew for this repo using the postbox_start_crew tool with this brief: ${brief}`
        : "Start a Postbox crew for this repo using the postbox_start_crew tool. Ask me for the brief first.";
      composer.replace({ text: prompt, mentions: [] });
    },
  });
});
