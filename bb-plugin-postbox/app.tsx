// bb-plugin-postbox — frontend entry (the Postbox sidebar panel).
//
// Renders natively in bb desktop/web/mobile. Talks ONLY to the plugin server
// RPC (no engine URL or token here). Views: crew-run list and run detail (a
// chat-first conversation with compact controls + a steer composer). Data is
// kept current by periodic polling (≤5s).
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { definePluginApp, useRpc, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type {
  ActivityItem,
  EngineResult,
  RunDetail,
  RunSummary,
  rpcContract,
} from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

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
    let stop = false;
    const tick = async () => {
      const res = (await loadRef.current()) as EngineResult<T>;
      if (stop) return;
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
    };
    void tick();
    const timer = setInterval(() => void tick(), POLL_MS);
    return () => {
      stop = true;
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
        state === "paused" && "bg-amber-500/15 text-amber-600",
        (state === "executing" || state === "reviewing" || state === "planning") &&
          "bg-blue-500/15 text-blue-600",
      )}
    >
      {state}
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
  return (
    <span
      role="img"
      aria-label={state}
      title={state}
      className={cn("size-2.5 shrink-0 rounded-full", color)}
    />
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {children}
    </div>
  );
}

const WORKING_STATES = new Set(["planning", "executing", "reviewing", "paused"]);

/** Split runs into Working / Finished groups, newest-first within each (FR-003). */
function groupRuns(runs: RunSummary[]): Array<{ title: string; runs: RunSummary[] }> {
  const byNewest = (a: RunSummary, b: RunSummary) => b.createdAt.localeCompare(a.createdAt);
  const working = runs.filter((r) => WORKING_STATES.has(r.state)).sort(byNewest);
  const finished = runs.filter((r) => !WORKING_STATES.has(r.state)).sort(byNewest);
  return [
    { title: "Working", runs: working },
    { title: "Finished", runs: finished },
  ].filter((group) => group.runs.length > 0);
}

function RunRow({ run, onOpen }: { run: RunSummary; onOpen: (id: string) => void }) {
  return (
    <li>
      <button
        className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm hover:bg-muted/50"
        onClick={() => onOpen(run.id)}
      >
        <StatusDot state={run.state} />
        <span className="min-w-0 flex-1 truncate">{run.title}</span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {run.counts.shipped}/{run.counts.tasks}
        </span>
        <Icon name="ChevronRight" className="size-4 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function RunList({ rpc, onOpen }: { rpc: Rpc; onOpen: (id: string) => void }) {
  const { data, status } = usePoll<RunSummary[]>(() => rpc.call("listRuns", null), []);
  if (status !== "ok" && !data)
    return status === "loading" ? <Empty>Loading crew runs…</Empty> : <StatusNote status={status} />;
  if (!data || data.length === 0) return <Empty>No crew runs yet.</Empty>;
  return (
    <div className="space-y-4">
      {groupRuns(data).map((group) => (
        <Section key={group.title} title={group.title}>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {group.runs.map((run) => (
              <RunRow key={run.id} run={run} onOpen={onOpen} />
            ))}
          </ul>
        </Section>
      ))}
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
        <p className="px-1 text-xs text-muted-foreground">
          This run has ended; you can no longer steer the crew.
        </p>
      ) : null}
    </div>
  );
}

/** Display metadata per crew role: label, avatar initial, and bubble accent. */
function roleMeta(role: string | null): { label: string; initial: string; accent: string } {
  switch (role) {
    case "planner":
      return { label: "Planner", initial: "P", accent: "bg-indigo-500/15 text-indigo-600" };
    case "worker":
      return { label: "Worker", initial: "W", accent: "bg-blue-500/15 text-blue-600" };
    case "reviewer":
      return { label: "Reviewer", initial: "R", accent: "bg-purple-500/15 text-purple-600" };
    case "operator":
      return { label: "You", initial: "Y", accent: "bg-green-500/15 text-green-600" };
    default:
      return { label: "System", initial: "·", accent: "bg-muted text-muted-foreground" };
  }
}

function shortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** One chat entry. Operator ("You") is right-aligned like your own messages;
 *  clicking an agent entry opens that member's bb thread (if we know it). */
function ChatBubble({
  event,
  threadId,
  onOpenThread,
}: {
  event: ActivityItem;
  threadId: string | null;
  onOpenThread: (threadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const meta = roleMeta(event.role);
  const mine = event.role === "operator";
  const system = event.role === "system" || event.role === null;
  const clickable = threadId !== null;

  if (system) {
    return (
      <div className="my-2 flex justify-center">
        <span className="rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground">
          {event.summary} · {shortTime(event.createdAt)}
        </span>
      </div>
    );
  }

  return (
    <div className={cn("flex gap-2", mine ? "flex-row-reverse" : "flex-row")}>
      <span
        className={cn(
          "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
          meta.accent,
        )}
      >
        {meta.initial}
      </span>
      <div className={cn("flex min-w-0 max-w-[85%] flex-col", mine && "items-end")}>
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <button
            type="button"
            disabled={!clickable}
            onClick={() => threadId && onOpenThread(threadId)}
            className={cn("font-medium", clickable && "text-foreground hover:underline")}
            title={clickable ? "Open this agent's bb thread" : undefined}
          >
            {meta.label}
          </button>
          <span>{shortTime(event.createdAt)}</span>
        </div>
        <button
          type="button"
          onClick={() => event.detail && setOpen((v) => !v)}
          className={cn(
            "mt-0.5 rounded-lg px-3 py-1.5 text-left text-sm",
            mine ? "bg-primary/10" : "bg-card border border-border",
            event.detail ? "cursor-pointer" : "cursor-default",
          )}
        >
          <span className="break-words">{event.summary}</span>
          {event.detail ? (
            <span className="ml-1 text-xs text-muted-foreground">{open ? "▲" : "▼"}</span>
          ) : null}
          {open && event.detail ? (
            <pre className="mt-1.5 max-w-full overflow-x-auto whitespace-pre-wrap border-t border-border/50 pt-1.5 text-xs text-muted-foreground">
              {event.detail}
            </pre>
          ) : null}
        </button>
      </div>
    </div>
  );
}

/** The conversation view — the run as a readable group chat. */
function Conversation({
  rpc,
  runId,
  active,
  threadFor,
  onOpenThread,
}: {
  rpc: Rpc;
  runId: string;
  active: boolean;
  threadFor: (actorId: string | null) => string | null;
  onOpenThread: (threadId: string) => void;
}) {
  const { data, status } = usePoll<ActivityItem[]>(
    () => rpc.call("getActivity", { runId }),
    [runId],
    active,
  );
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [data?.length]);

  if (status !== "ok" && !data)
    return status === "loading" ? (
      <Empty>Loading conversation…</Empty>
    ) : (
      <StatusNote status={status} />
    );
  if (!data || data.length === 0)
    return <Empty>No activity yet — the crew is getting started.</Empty>;
  return (
    <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3">
      {data.map((e) => (
        <ChatBubble
          key={e.id}
          event={e}
          threadId={threadFor(e.actorId)}
          onOpenThread={onOpenThread}
        />
      ))}
      <div ref={endRef} />
    </div>
  );
}

function RunDetailView({ rpc, runId, onBack }: { rpc: Rpc; runId: string; onBack: () => void }) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const nav = useBbNavigate();
  const { data, status } = usePoll<RunDetail>(() => rpc.call("getRun", { runId }), [runId]);

  // Resolve an activity author (actor id) to its bb thread, so chat entries and
  // member rows can open the agent's actual thread in bb.
  const threadFor = useCallback(
    (actorId: string | null): string | null =>
      (actorId && data?.members.find((m) => m.id === actorId)?.bbThreadId) || null,
    [data],
  );
  const openThread = useCallback(
    (threadId: string) => nav.toThread(threadId, { split: true }),
    [nav],
  );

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
  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <IconControl label="Back to runs" icon="ChevronLeft" variant="ghost" onClick={onBack} />
        {data ? <StateChip state={data.state} /> : null}
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
          {runId}
        </span>
        {data ? (
          <div className="flex items-center gap-1">
            <IconControl
              label="Pause run"
              icon="Pause"
              disabled={busy || terminal}
              onClick={() => void act(() => rpc.call("pauseRun", { runId }))}
            />
            <IconControl
              label="Resume run"
              icon="Play"
              disabled={busy || data.state !== "paused"}
              onClick={() => void act(() => rpc.call("resumeRun", { runId }))}
            />
            <IconControl
              label="Cancel run"
              icon="X"
              disabled={busy || terminal}
              onClick={() => {
                if (confirm("Cancel this crew run?")) {
                  void act(() => rpc.call("cancelRun", { runId }));
                }
              }}
            />
            <IconControl
              label={showDetails ? "Hide run details" : "Show run details"}
              icon="PanelRightOpen"
              pressed={showDetails}
              onClick={() => setShowDetails((v) => !v)}
            />
          </div>
        ) : null}
      </div>

      {actionError ? (
        <p role="alert" className="shrink-0 text-sm text-destructive">
          {actionError}
        </p>
      ) : null}

      {status !== "ok" && !data ? (
        status === "loading" ? (
          <Empty>Loading run…</Empty>
        ) : (
          <StatusNote status={status} />
        )
      ) : data ? (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <Conversation
              rpc={rpc}
              runId={runId}
              active={!!data}
              threadFor={threadFor}
              onOpenThread={openThread}
            />
          </div>

          {showDetails ? (
            <div className="max-h-64 shrink-0 space-y-3 overflow-y-auto rounded-lg border border-border bg-muted/20 p-3">
              <Section title="Tasks">
                {data.tasks.length === 0 ? (
                  <Empty>No tasks yet (planner working).</Empty>
                ) : (
                  <ul className="divide-y divide-border rounded-lg border border-border bg-card">
                    {data.tasks.map((t) => (
                      <li key={t.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                        <StateChip state={t.state} />
                        <span className="min-w-0 flex-1 truncate">{t.description || t.id}</span>
                        {t.attempt > 0 ? (
                          <span className="text-xs text-muted-foreground">a{t.attempt}</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              <Section title="Members">
                <ul className="divide-y divide-border rounded-lg border border-border bg-card">
                  {data.members.map((m) => {
                    const canOpen = !!m.bbThreadId;
                    return (
                      <li key={m.id}>
                        <button
                          type="button"
                          disabled={!canOpen}
                          onClick={() => m.bbThreadId && openThread(m.bbThreadId)}
                          className={cn(
                            "flex w-full items-center gap-3 px-3 py-2 text-left text-sm",
                            canOpen && "hover:bg-muted/50",
                          )}
                          title={canOpen ? "Open this agent's bb thread" : undefined}
                        >
                          <span className="w-16 text-xs font-medium text-muted-foreground">
                            {m.role}
                          </span>
                          <span className="min-w-0 flex-1 truncate">
                            {m.currentActivity ?? m.state}
                          </span>
                          {canOpen ? (
                            <span className="flex items-center gap-1 text-xs text-blue-600">
                              Open <Icon name="ChevronRight" className="size-4" />
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </Section>

              {data.summary ? (
                <Section title="Summary">
                  <pre className="overflow-x-auto rounded-lg border border-border bg-card p-3 text-xs">
                    {JSON.stringify(data.summary, null, 2)}
                  </pre>
                </Section>
              ) : null}
            </div>
          ) : null}

          <Composer
            busy={busy}
            terminal={terminal}
            onSend={(g) => void act(() => rpc.call("steerRun", { runId, guidance: g }))}
          />
        </>
      ) : null}
    </div>
  );
}

function PostboxPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [openRun, setOpenRun] = useState<string | null>(null);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="mx-auto box-border flex min-h-0 w-full max-w-3xl flex-1 flex-col px-4 pb-4 pt-3 md:px-5 md:pt-4">
        {openRun ? (
          <RunDetailView rpc={rpc} runId={openRun} onBack={() => setOpenRun(null)} />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <RunList rpc={rpc} onOpen={setOpenRun} />
          </div>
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
});
