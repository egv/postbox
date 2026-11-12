import type { RunDetail } from "../server";

type Task = RunDetail["tasks"][number];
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
const stringValue = (value: unknown): string => (typeof value === "string" ? value : "");
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const objectValue = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function taskStateLabel(task: Task, detail?: RunDetail): string {
  if (task.state === "completed") {
    if (task.accepted === true) return "Shipped";
    if (task.awaitingReview === true) return "Awaiting review";
    return "Review status unavailable";
  }
  if (detail && (task.state === "blocked" || task.state === "needs_human")) {
    const relevant = coordinationItems(detail).filter((item) =>
      item.affectedTaskIds.includes(task.id),
    );
    const decision = relevant.find((item) => item.needsDecision);
    if (decision) return decision.label;
    const planning = relevant.find(
      (item) => item.label === "Planner updating graph" || item.label === "Waiting for planner",
    );
    if (planning) return planning.label;
  }
  if (task.state === "needs_human") return "Needs attention";
  if (task.state === "blocked") return "Waiting for dependency";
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
      (change) => change.kind === "blocker" && change.key === payload.blockerId,
    );
    const amendment = changes.find(
      (change) => change.kind === "amendment" && change.payload?.requestId === request.key,
    );
    const kind = stringValue(blocker?.payload?.kind);
    const status = stringValue(request.result?.status);
    let label = "Status unavailable";
    if (status === "needs_decision")
      label =
        kind === "execution_failure" ? "Execution failure · Needs decision" : "Needs decision";
    else if (status === "pending") {
      const livePlanner = detail.members.some(
        (member) =>
          member.role === "planner" && (member.state === "active" || member.state === "spawning"),
      );
      label = livePlanner ? "Planner updating graph" : "Waiting for planner";
    } else if (status === "declined") label = "Decision declined";
    else if (status === "applied") {
      if (tasks.some((task) => task.state === "blocked")) label = "Waiting for dependency";
      else if (tasks.some((task) => task.state === "needs_human")) label = "Needs attention";
      else if (tasks.some((task) => task.state === "claimed" || task.state === "in_progress"))
        label = "Work in progress";
      else if (tasks.some((task) => task.state === "ready")) label = "Ready to resume";
      else if (tasks.length && tasks.every((task) => task.accepted === true)) label = "Shipped";
      else if (tasks.some((task) => task.awaitingReview === true)) label = "Awaiting review";
      else label = "Review status unavailable";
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
      needsDecision: status === "needs_decision",
    };
  });
  const priority = (item: CoordinationItem): number =>
    item.needsDecision
      ? 0
      : item.label === "Planner updating graph" || item.label === "Waiting for planner"
        ? 1
        : item.label === "Waiting for dependency"
          ? 2
          : item.label === "Decision declined" || item.label === "Shipped"
            ? 4
            : 3;
  return items.sort((a, b) => priority(a) - priority(b));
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
