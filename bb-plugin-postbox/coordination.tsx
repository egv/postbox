import { useEffect, useRef, useState } from "react";
import type { ChangeDecisionBody, ChangeRequestBody, EngineResult, RunDetail } from "./server";
import {
  commandFor,
  coordinationItems,
  finishCommand,
  taskStateLabel,
  type CoordinationItem,
} from "./lib/crew-view";

type Task = RunDetail["tasks"][number];
type ActionResult = EngineResult<unknown>;
type RequestAction = (body: ChangeRequestBody) => Promise<ActionResult>;
type DecisionAction = (body: ChangeDecisionBody) => Promise<ActionResult>;
const terminalStates = new Set(["done", "stopped", "failed"]);
const box = "w-full rounded border border-border bg-background px-2 py-1 text-sm";
const action =
  "rounded border border-border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50";
const unavailableTask = (task: Task): boolean =>
  ["completed", "claimed", "in_progress"].includes(task.state);
const selectionAvailable = (tasks: Task[], selected: string[]): boolean =>
  selected.every((id) => tasks.some((task) => task.id === id && !unavailableTask(task)));
const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

export function TaskStateLabel({ task, detail }: { task: Task; detail?: RunDetail }) {
  return (
    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs font-medium">
      {taskStateLabel(task, detail)}
    </span>
  );
}

function TaskChoices({
  tasks,
  selected,
  onChange,
}: {
  tasks: Task[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <fieldset className="space-y-1">
      <legend className="text-xs font-medium">Affected tasks</legend>
      {tasks.map((task) => {
        const unavailable = unavailableTask(task);
        return (
          <label key={task.id} className="flex items-start gap-2 text-xs">
            <input
              type="checkbox"
              aria-label={`Affected task ${task.id}`}
              checked={selected.includes(task.id)}
              disabled={unavailable && !selected.includes(task.id)}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...selected, task.id]
                    : selected.filter((id) => id !== task.id),
                )
              }
            />
            <span className="min-w-0 break-all">
              {task.description || task.id}{" "}
              <span className="text-muted-foreground">({task.id})</span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

function RequestForm({
  detail,
  onRequest,
  onChanged,
}: {
  detail: RunDetail;
  onRequest: RequestAction;
  onChanged: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [scopeRationale, setScope] = useState("");
  const [references, setReferences] = useState("");
  const [evidence, setEvidence] = useState("");
  const [requiresDecision, setRequiresDecision] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const scope = JSON.stringify([detail.id, "request"]);
  const submit = async () => {
    if (
      !selected.length ||
      !selectionAvailable(detail.tasks, selected) ||
      !reason.trim() ||
      !scopeRationale.trim() ||
      busy
    )
      return;
    const payload = {
      affectedTaskIds: selected,
      reason: reason.trim(),
      scopeRationale: scopeRationale.trim(),
      references: lines(references),
      evidence: lines(evidence),
      requiresDecision,
    };
    const command = commandFor(scope, JSON.stringify(payload));
    setBusy(true);
    setMessage("");
    try {
      const response = await onRequest({ ...payload, key: command.key });
      if (!response.ok) {
        if (response.error.status === 409) {
          finishCommand(scope);
          onChanged();
        }
        setMessage(response.error.message);
        return;
      }
      finishCommand(scope);
      setSelected([]);
      setReason("");
      setScope("");
      setReferences("");
      setEvidence("");
      setRequiresDecision(false);
      setMessage("Change requested.");
      onChanged();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      aria-label="Request graph change"
      className="mt-2 space-y-2 rounded border border-border p-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <TaskChoices tasks={detail.tasks} selected={selected} onChange={setSelected} />
      <label className="block text-xs">
        Reason
        <input
          aria-label="Reason for change"
          className={box}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      <label className="block text-xs">
        Scope rationale
        <input
          aria-label="Scope rationale"
          className={box}
          value={scopeRationale}
          onChange={(event) => setScope(event.target.value)}
        />
      </label>
      <label className="block text-xs">
        References (one per line)
        <textarea
          aria-label="Change references"
          className={box}
          value={references}
          onChange={(event) => setReferences(event.target.value)}
        />
      </label>
      <label className="block text-xs">
        Evidence (one per line)
        <textarea
          aria-label="Change evidence"
          className={box}
          value={evidence}
          onChange={(event) => setEvidence(event.target.value)}
        />
      </label>
      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={requiresDecision}
          onChange={(event) => setRequiresDecision(event.target.checked)}
        />
        Needs owner decision
      </label>
      <button
        className={action}
        type="submit"
        disabled={
          busy ||
          !selected.length ||
          !selectionAvailable(detail.tasks, selected) ||
          !reason.trim() ||
          !scopeRationale.trim()
        }
      >
        Submit request
      </button>
      {message ? (
        <p
          role={message === "Change requested." ? "status" : "alert"}
          className="break-words text-xs"
        >
          {message}
        </p>
      ) : null}
    </form>
  );
}

function DecisionForm({
  detail,
  item,
  onDecision,
  onChanged,
}: {
  detail: RunDetail;
  item: CoordinationItem;
  onDecision: DecisionAction;
  onChanged: () => void;
}) {
  const [guidance, setGuidance] = useState("");
  const [selected, setSelected] = useState<string[]>(item.affectedTaskIds);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");
  const scope = JSON.stringify([detail.id, "decision", item.id]);
  const submit = async (decision: "authorize" | "decline") => {
    if (
      !guidance.trim() ||
      !selected.length ||
      !selectionAvailable(detail.tasks, selected) ||
      detail.revision === undefined ||
      busy ||
      submitted
    )
      return;
    const payload = {
      requestId: item.id,
      decision,
      guidance: guidance.trim(),
      affectedTaskIds: selected,
    };
    const command = commandFor(scope, JSON.stringify(payload), detail.revision);
    setBusy(true);
    setError("");
    try {
      const response = await onDecision({
        ...payload,
        key: command.key,
        expectedRevision: command.revision!,
      });
      if (!response.ok) {
        if (response.error.status === 409) {
          finishCommand(scope);
          onChanged();
        }
        setError(response.error.message);
        return;
      }
      finishCommand(scope);
      setSubmitted(true);
      setGuidance("");
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2 space-y-2 border-t border-border pt-2">
      <TaskChoices tasks={detail.tasks} selected={selected} onChange={setSelected} />
      <label className="block text-xs">
        Decision guidance
        <textarea
          aria-label={`Decision guidance for ${item.id}`}
          className={box}
          value={guidance}
          onChange={(event) => setGuidance(event.target.value)}
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          className={action}
          type="button"
          disabled={
            busy ||
            submitted ||
            !guidance.trim() ||
            !selected.length ||
            !selectionAvailable(detail.tasks, selected) ||
            detail.revision === undefined
          }
          onClick={() => void submit("authorize")}
        >
          Authorize
        </button>
        <button
          className={action}
          type="button"
          disabled={
            busy ||
            submitted ||
            !guidance.trim() ||
            !selected.length ||
            !selectionAvailable(detail.tasks, selected) ||
            detail.revision === undefined
          }
          onClick={() => void submit("decline")}
        >
          Decline
        </button>
      </div>
      {submitted ? (
        <p role="status" className="text-xs">
          Decision submitted.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="break-words text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function CoordinationPanel({
  detail,
  compact = false,
  onRequest,
  onDecision,
  onChanged,
}: {
  detail: RunDetail;
  compact?: boolean;
  onRequest: RequestAction;
  onDecision: DecisionAction;
  onChanged: () => void;
}) {
  const [showRequest, setShowRequest] = useState(false);
  const [expanded, setExpanded] = useState(!compact);
  const detailsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showRequest) detailsRef.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input:not([type=checkbox]), textarea')?.focus();
  }, [showRequest]);
  const items = coordinationItems(detail);
  const waitCounts = new Map<string, number>();
  for (const item of items) {
    if (
      item.needsDecision ||
      ["Planner updating graph", "Waiting for planner", "Waiting for dependency"].includes(
        item.label,
      )
    ) {
      waitCounts.set(item.label, (waitCounts.get(item.label) ?? 0) + 1);
    }
  }
  const terminal = terminalStates.has(detail.state);
  return (
    <section
      aria-label="Dependencies and decisions"
      className={compact ? "flex min-h-0 shrink-0 flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3" : "mb-3 space-y-2 rounded-lg border border-border bg-muted/20 p-3"}
      style={compact ? { maxHeight: "min(24rem, calc(100% - 5rem))" } : undefined}
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Dependencies and decisions
        </h3>
        {compact ? <button type="button" className={action} aria-expanded={expanded} aria-controls={`coordination-details-${detail.id}`} onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Hide coordination details" : "Show coordination details"}
        </button> : null}
        <button
          type="button"
          className={action}
          disabled={terminal || detail.revision === undefined}
          onClick={() => { setExpanded(true); setShowRequest((value) => !value); }}
        >
          {showRequest ? "Close request" : "Request change"}
        </button>
      </div>
      {waitCounts.size > 0 ? (
        <div
          role="status"
          aria-label="Current coordination waits"
          className="flex flex-wrap gap-1.5 text-xs"
        >
          {[...waitCounts].map(([label, count]) => (
            <span key={label} className="rounded border border-border bg-card px-2 py-1">
              {label} · {count}
            </span>
          ))}
        </div>
      ) : null}
      {detail.revision === undefined ? (
        <p className="text-xs text-muted-foreground">
          This engine does not provide dependency changes.
        </p>
      ) : null}
      <div ref={detailsRef} id={`coordination-details-${detail.id}`} hidden={!expanded} className={!expanded ? "hidden" : compact ? "min-h-0 flex-1 space-y-2 overflow-y-auto" : "space-y-2"}>
      {showRequest && !terminal ? (
        <RequestForm key={detail.id} detail={detail} onRequest={onRequest} onChanged={onChanged} />
      ) : null}
      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground">No dependency changes.</p>
      ) : (
        <div className={compact ? "space-y-2" : "max-h-80 space-y-2 overflow-y-auto"}>
          {items.map((item) => (
            <article
              key={item.id}
              className="space-y-1 rounded border border-border bg-card p-2 text-sm"
            >
              <div className="flex flex-wrap items-center gap-2">
                <strong>{item.label}</strong>
                <span className="break-all text-xs text-muted-foreground">{item.id}</span>
              </div>
              {item.kind ? (
                <p className="text-xs text-muted-foreground">{item.kind.replaceAll("_", " ")}</p>
              ) : null}
              {item.reason ? (
                <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words">
                  {item.reason}
                </p>
              ) : null}
              {item.suggestedPrerequisite ? (
                <p className="whitespace-pre-wrap break-words text-xs">
                  <strong>Suggested prerequisite:</strong> {item.suggestedPrerequisite}
                </p>
              ) : null}
              {item.references.length ? (
                <p className="whitespace-pre-wrap break-all text-xs">
                  <strong>References:</strong> {item.references.join(", ")}
                </p>
              ) : null}
              {item.evidence.length ? (
                <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-xs">
                  <strong>Evidence:</strong> {item.evidence.join("; ")}
                </p>
              ) : null}
              {item.affectedTaskIds.map((id) => {
                const task = item.tasks.find((entry) => entry.id === id);
                return (
                  <p key={id} className="break-all text-xs">
                    <strong>Affected:</strong> {id}
                    {task?.dependsOn.length ? (
                      <>
                        {" "}
                        · <strong>Depends on:</strong> {task.dependsOn.join(", ")}
                      </>
                    ) : null}
                  </p>
                );
              })}
              <p className="break-all text-xs text-muted-foreground">
                {[
                  item.requester && `Requester: ${item.requester}`,
                  item.planner && `Planner: ${item.planner}`,
                  item.applier && `Applier: ${item.applier}`,
                  item.decisionActor && `Decision: ${item.decisionActor}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {item.guidance ? (
                <p className="whitespace-pre-wrap break-words text-xs">
                  <strong>Guidance:</strong> {item.guidance}
                </p>
              ) : null}
              {item.needsDecision && !terminal ? (
                <DecisionForm
                  key={`${detail.id}:${item.id}`}
                  detail={detail}
                  item={item}
                  onDecision={onDecision}
                  onChanged={onChanged}
                />
              ) : null}
            </article>
          ))}
        </div>
      )}
      </div>
    </section>
  );
}
