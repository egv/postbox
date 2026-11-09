// bb-plugin-postbox — frontend entry (the Postbox sidebar panel).
//
// Renders natively in bb desktop/web/mobile. Talks ONLY to the plugin server
// RPC (no engine URL or token here). Views: crew-run list and run detail (a
// chat-first conversation with compact controls + a steer composer). Data is
// kept current by periodic polling (≤5s).
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode, TextareaHTMLAttributes } from "react";
import { definePluginApp, useRpc, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type {
  ActivityItem,
  EngineResult,
  ProjectSettingsView,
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
        <span
          className="min-w-0 flex-1 truncate text-sm font-medium"
          title={data?.title ?? runId}
        >
          {data?.title ?? "Loading…"}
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
 * Load roles + models once, with a manual reload — settings edits are stateful
 * so we deliberately do not poll and clobber in-progress typing. Feature 009
 * (FR-004): `scope` is "" for the global defaults or a project path; a project
 * scope returns the MERGED/effective roles and also fetches the global roles as
 * the baseline so the editor can show override/revert state.
 */
function useRolesAndModels(
  rpc: Rpc,
  scope: string,
  nonce: number,
): {
  roles: RoleDef[] | null;
  globalRoles: RoleDef[];
  models: string[];
  status: PollStatus;
} {
  const [roles, setRoles] = useState<RoleDef[] | null>(null);
  const [globalRoles, setGlobalRoles] = useState<RoleDef[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [status, setStatus] = useState<PollStatus>("loading");
  useEffect(() => {
    let stop = false;
    void (async () => {
      const [rolesRes, modelsRes, globalRes] = (await Promise.all([
        rpc.call("listRoles", scope ? { projectPath: scope } : null),
        rpc.call("listModels", null),
        scope ? rpc.call("listRoles", null) : Promise.resolve(null),
      ])) as [
        EngineResult<{ roles: RoleDef[] }>,
        EngineResult<{ models: string[] }>,
        EngineResult<{ roles: RoleDef[] }> | null,
      ];
      if (stop) return;
      if (rolesRes.ok) {
        setRoles(rolesRes.data.roles);
        setGlobalRoles(
          scope ? (globalRes && globalRes.ok ? globalRes.data.roles : []) : rolesRes.data.roles,
        );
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
  }, [rpc, scope, nonce]);
  return { roles, globalRoles, models, status };
}

/** True when two role definitions carry identical editable fields (feature 009:
 *  used to tell a project override apart from the inherited global value). */
function roleEquals(a: RoleDef, b: RoleDef): boolean {
  return (
    a.label === b.label &&
    a.kind === b.kind &&
    a.description === b.description &&
    a.prompt === b.prompt &&
    (a.model ?? "") === (b.model ?? "") &&
    a.tags.length === b.tags.length &&
    a.tags.every((t, i) => t === b.tags[i])
  );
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
              <span
                key={t}
                className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 font-mono text-xs"
              >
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
 * Edit one role: label/description/prompt/model/tags. In the global scope, Save
 * writes the global default and custom roles can be deleted. In a project scope
 * (feature 009 FR-004), Save writes an override for that project and "Revert to
 * global" removes it; a badge marks roles overridden in the current scope.
 */
function RoleEditor({
  rpc,
  role,
  scope,
  globalRole,
  onChanged,
}: {
  rpc: Rpc;
  role: RoleDef;
  scope: string;
  globalRole?: RoleDef | undefined;
  onChanged: () => void;
}) {
  const [label, setLabel] = useState(role.label);
  const [description, setDescription] = useState(role.description);
  const [prompt, setPrompt] = useState(role.prompt);
  const [model, setModel] = useState(role.model ?? "");
  const [tags, setTags] = useState<string[]>(role.tags);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const builtin = BUILTIN_ROLE_KEYS.has(role.key);
  // In a project scope, a role is "overridden" when its effective value differs
  // from the global baseline, or it exists only in the project (no global row).
  const overridden = scope !== "" && (!globalRole || !roleEquals(role, globalRole));

  const run = useCallback(
    async (fn: () => Promise<unknown>, after: () => void) => {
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
    },
    [],
  );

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
          tags,
          ...(scope ? { projectPath: scope } : {}),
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

  const revert = () => {
    if (!confirm(`Revert "${role.label}" to the global default for this project?`)) return;
    void run(() => rpc.call("deleteRole", { key: role.key, projectPath: scope }), onChanged);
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
        {overridden ? (
          <span className="rounded bg-amber-500/15 px-2 py-0.5 text-xs text-amber-600">
            overridden
          </span>
        ) : null}
      </div>
      <Field label="Label">
        <Input value={label} onChange={(e) => setLabel(e.target.value)} className="h-9" />
      </Field>
      <Field label="Description">
        <Input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="h-9"
        />
      </Field>
      <Field label="Prompt">
        <TextArea value={prompt} onChange={setPrompt} rows={8} />
      </Field>
      <Field label="Model">
        <ModelInput value={model} onChange={setModel} />
      </Field>
      <TagsField tags={tags} onChange={setTags} />
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" disabled={busy || label.trim() === ""} onClick={save}>
          {scope ? "Save override" : "Save"}
        </Button>
        {scope ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || !overridden}
            onClick={revert}
          >
            Revert to global
          </Button>
        ) : !builtin ? (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={remove}>
            Delete
          </Button>
        ) : null}
        {saved ? <span className="text-xs text-green-600">Saved</span> : null}
      </div>
    </div>
  );
}

/** Create a new custom (worker- or reviewer-kind) role at the current scope. */
function AddRoleForm({
  rpc,
  scope,
  onAdded,
}: {
  rpc: Rpc;
  scope: string;
  onAdded: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<RoleKind>("worker");
  const [description, setDescription] = useState("");
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");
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
        tags,
        ...(scope ? { projectPath: scope } : {}),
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
        <Icon name="Plus" className="mr-1 size-4" />{" "}
        {scope ? "Add project role" : "Add custom role"}
      </Button>
    );
  }
  return (
    <div className="space-y-3 rounded-lg border border-dashed border-border bg-card p-4">
      <h3 className="text-sm font-semibold">
        {scope ? "New project role" : "New custom role"}
      </h3>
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
        <Input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="h-9"
        />
      </Field>
      <Field label="Prompt">
        <TextArea value={prompt} onChange={setPrompt} rows={8} />
      </Field>
      <Field label="Model">
        <ModelInput value={model} onChange={setModel} />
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

/** Load the known project paths (feature 009 FR-004) for the scope picker. */
function useProjects(rpc: Rpc, nonce: number): ProjectSettingsView[] {
  const [projects, setProjects] = useState<ProjectSettingsView[]>([]);
  useEffect(() => {
    let stop = false;
    void (async () => {
      const res = (await rpc.call("listProjects", null)) as EngineResult<{
        projects: ProjectSettingsView[];
      }>;
      if (!stop && res.ok) setProjects(res.data.projects);
    })();
    return () => {
      stop = true;
    };
  }, [rpc, nonce]);
  return projects;
}

/**
 * The scope picker (feature 009 FR-004): choose Global defaults, a known project,
 * or add a new project path. The chosen scope drives which roles/settings edit.
 */
function ScopePicker({
  scope,
  projects,
  onScope,
}: {
  scope: string;
  projects: ProjectSettingsView[];
  onScope: (scope: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  // Include the current scope even if it is not (yet) a saved project.
  const known = projects.map((p) => p.projectPath);
  const paths = known.includes(scope) || scope === "" ? known : [...known, scope];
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
          {paths.map((p) => (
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
          <Icon name="Plus" className="mr-1 size-4" /> Add project path
        </Button>
      )}
    </div>
  );
}

/** Per-project max parallel workers (feature 009 FR-004). Blank = the global
 *  default; the effective value is shown for reference. */
function ProjectMaxWorkers({
  rpc,
  scope,
  nonce,
  onChanged,
}: {
  rpc: Rpc;
  scope: string;
  nonce: number;
  onChanged: () => void;
}) {
  const [settings, setSettings] = useState<ProjectSettingsView | null>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let stop = false;
    void (async () => {
      const res = (await rpc.call("getProjectSettings", {
        projectPath: scope,
      })) as EngineResult<ProjectSettingsView>;
      if (stop) return;
      if (res.ok) {
        setSettings(res.data);
        setValue(res.data.maxParallelWorkers === null ? "" : String(res.data.maxParallelWorkers));
      }
    })();
    return () => {
      stop = true;
    };
  }, [rpc, scope, nonce]);

  const save = async () => {
    const trimmed = value.trim();
    const max = trimmed === "" ? null : Number.parseInt(trimmed, 10);
    if (max !== null && (!Number.isInteger(max) || max < 1)) {
      setError("Enter a positive whole number, or leave blank for the global default.");
      return;
    }
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = (await rpc.call("setProjectSettings", {
        projectPath: scope,
        maxParallelWorkers: max,
      })) as EngineResult<ProjectSettingsView>;
      if (res.ok) {
        setSettings(res.data);
        setSaved(true);
        onChanged();
      } else {
        setError(res.error.message);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-4">
      <Field label="Max parallel workers (blank = global default)">
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          inputMode="numeric"
          placeholder={
            settings ? `Effective: ${settings.effectiveMaxWorkers}` : "Global default"
          }
          className="h-9"
        />
      </Field>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" disabled={busy} onClick={() => void save()}>
          Save
        </Button>
        {settings ? (
          <span className="text-xs text-muted-foreground">
            Effective: {settings.effectiveMaxWorkers}
          </span>
        ) : null}
        {saved ? <span className="text-xs text-green-600">Saved</span> : null}
      </div>
    </div>
  );
}

/** Settings shown INSIDE the Postbox panel (FR-004) — opened by the header gear,
 *  not a separate nav panel. A scope picker (Global defaults or a project path)
 *  drives role prompt/model/tag edits; a project scope adds override/revert plus
 *  a per-project max-workers field. */
function SettingsView({ rpc, onBack }: { rpc: Rpc; onBack: () => void }) {
  const [scope, setScope] = useState("");
  const [nonce, setNonce] = useState(0);
  const reload = () => setNonce((n) => n + 1);
  const { roles, globalRoles, models, status } = useRolesAndModels(rpc, scope, nonce);
  const projects = useProjects(rpc, nonce);
  const globalByKey = new Map(globalRoles.map((r) => [r.key, r]));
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
            ? "Edit each role's prompt, pinned model, and tags. Built-in roles can be tuned but not removed; add custom worker/reviewer roles the planner can assign work to."
            : "Editing this project's overrides. Each role shows its effective value (global unless overridden); Save writes an override and Revert restores the global default."}
        </p>
        <ScopePicker scope={scope} projects={projects} onScope={setScope} />
        {scope !== "" ? (
          <ProjectMaxWorkers rpc={rpc} scope={scope} nonce={nonce} onChanged={reload} />
        ) : null}
        <datalist id={MODELS_DATALIST_ID}>
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        {status !== "ok" && !roles ? (
          status === "loading" ? (
            <Empty>Loading roles…</Empty>
          ) : (
            <StatusNote status={status} />
          )
        ) : roles ? (
          <>
            {roles.map((role) => (
              <RoleEditor
                key={`${scope}:${role.key}`}
                rpc={rpc}
                role={role}
                scope={scope}
                globalRole={globalByKey.get(role.key)}
                onChanged={reload}
              />
            ))}
            <AddRoleForm rpc={rpc} scope={scope} onAdded={reload} />
          </>
        ) : null}
      </div>
    </div>
  );
}

function PostboxPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="mx-auto box-border flex min-h-0 w-full max-w-3xl flex-1 flex-col px-4 pb-4 pt-3 md:px-5 md:pt-4">
        {showSettings ? (
          <SettingsView rpc={rpc} onBack={() => setShowSettings(false)} />
        ) : openRun ? (
          <RunDetailView rpc={rpc} runId={openRun} onBack={() => setOpenRun(null)} />
        ) : (
          <>
            <div className="mb-3 flex items-center justify-between">
              <span className="text-sm font-semibold">Crew runs</span>
              <IconControl
                label="Settings"
                icon="Settings"
                variant="ghost"
                onClick={() => setShowSettings(true)}
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <RunList rpc={rpc} onOpen={setOpenRun} />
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
});
