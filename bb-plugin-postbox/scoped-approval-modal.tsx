import { useId, useRef, useState, type FormEvent } from 'react';
import type { UiScopedApprovalInput } from '../src/services/crew';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from './components/ui/dialog';
import { commandFor, finishCommand } from './lib/crew-view';
import type { EngineResult } from './server';

export type ScopedApprovalTarget = {
  runId: string;
  taskId: string;
  expectedRevision: number;
  taskKey?: string;
  summary?: string;
} & (
  | {
      kind: 'reopen_review';
      parkedAttempt: number;
      verdict?: string;
      findings?: { p1: number; p2: number; p3: number };
    }
  | { kind: 'resolve_decision'; failureEventId: string }
);

type Approve = (input: UiScopedApprovalInput & { key: string }) => Promise<EngineResult<unknown>>;
const MAX_SCOPE_LENGTH = 2000;

export async function submitScopedApproval(
  target: ScopedApprovalTarget,
  scope: string,
  approve: Approve,
  refresh: () => void,
): Promise<EngineResult<unknown>> {
  const approvedScope = scope.trim();
  if (!approvedScope || approvedScope.length > MAX_SCOPE_LENGTH)
    throw new Error('Enter an approval scope of up to 2,000 characters.');
  const { runId, taskId, expectedRevision } = target;
  const evidence =
    target.kind === 'reopen_review'
      ? { parkedAttempt: target.parkedAttempt }
      : { failureEventId: target.failureEventId };
  const scopeKey = JSON.stringify([runId, taskId, target.kind]);
  const payload = { runId, taskId, expectedRevision, ...evidence, approvedScope };
  const command = commandFor(scopeKey, JSON.stringify(payload), expectedRevision);
  const result = await approve({ ...payload, key: command.key });
  if (result.ok || result.error.status === 409) {
    finishCommand(scopeKey);
    refresh();
  }
  return result;
}

export function ScopedApprovalModal({
  target,
  approve,
  refresh,
}: {
  target: ScopedApprovalTarget;
  approve: Approve;
  refresh: () => void;
}) {
  const [shownTarget, setShownTarget] = useState<ScopedApprovalTarget | null>(null);
  const [scope, setScope] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const submitting = useRef(false);
  const scopeId = useId();
  const inspected = shownTarget ?? target;
  const review = inspected.kind === 'reopen_review';
  const action = review ? 'Reopen review' : 'Resolve decision';
  const taskKey = inspected.taskKey ?? inspected.taskId.replace(`${inspected.runId}:`, '');

  function onOpenChange(open: boolean) {
    if (submitting.current) return;
    setShownTarget(open ? target : null);
    if (open) {
      setScope('');
      setError(null);
      setConflict(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!shownTarget || !scope.trim() || conflict || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await submitScopedApproval(shownTarget, scope, approve, refresh);
      if (result.ok) {
        setShownTarget(null);
      } else if (result.error.status === 409) {
        setConflict(true);
        setError('The run changed. Review the refreshed task and reopen this approval.');
      } else {
        setError(result.error.message);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open={shownTarget !== null} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <button type="button" className="rounded border border-border px-2 py-1 text-sm">
          {action}
        </button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto" hideCloseButton={busy}>
        <DialogHeader>
          <DialogTitle>
            {review ? 'Reopen exhausted review' : 'Resolve worker decision'}
          </DialogTitle>
          <DialogDescription>
            Specify what the worker is authorized to do on the next attempt.
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Run</dt>
          <dd className="break-all">{inspected.runId}</dd>
          <dt className="text-muted-foreground">Task</dt>
          <dd className="break-all">{taskKey}</dd>
          <dt className="text-muted-foreground">Revision</dt>
          <dd>{inspected.expectedRevision}</dd>
          <dt className="text-muted-foreground">{review ? 'Parked attempt' : 'Failure event'}</dt>
          <dd className="break-all">
            {review ? inspected.parkedAttempt : inspected.failureEventId}
          </dd>
          {review && inspected.verdict ? (
            <>
              <dt className="text-muted-foreground">Verdict</dt>
              <dd>{inspected.verdict}</dd>
            </>
          ) : null}
          {review && inspected.findings ? (
            <>
              <dt className="text-muted-foreground">Findings</dt>
              <dd>
                P1 {inspected.findings.p1} · P2 {inspected.findings.p2} · P3 {inspected.findings.p3}
              </dd>
            </>
          ) : null}
        </dl>
        {inspected.summary ? (
          <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded border border-border p-2 text-sm">
            {inspected.summary}
          </p>
        ) : null}
        <form onSubmit={submit} className="space-y-3">
          <label className="block text-sm font-medium" htmlFor={scopeId}>
            Approved scope
          </label>
          <textarea
            id={scopeId}
            value={scope}
            onChange={(event) => setScope(event.target.value)}
            rows={4}
            required
            maxLength={MAX_SCOPE_LENGTH}
            disabled={busy || conflict}
            className="w-full rounded border border-input bg-background p-2 text-sm"
          />
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <DialogClose asChild>
              <button
                type="button"
                disabled={busy}
                className="rounded border border-border px-3 py-2 text-sm"
              >
                {conflict ? 'Close' : 'Cancel'}
              </button>
            </DialogClose>
            <button
              type="submit"
              disabled={busy || conflict || !scope.trim()}
              className="rounded bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {busy ? 'Confirming…' : action}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
