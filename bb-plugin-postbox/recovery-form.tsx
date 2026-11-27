import { useState } from 'react';
import type { FormEvent } from 'react';
import type { EngineResult } from './server';
import { commandFor, finishCommand } from './lib/crew-view';

interface RecoveryInput {
  runId: string;
  taskId: string;
  guidance: string;
  description?: string;
  autoResume: boolean;
  key: string;
  expectedRevision: number;
}

export function RecoveryForm({
  runId,
  taskId,
  revision = 0,
  retry,
  refresh,
}: {
  runId: string;
  taskId: string;
  revision?: number;
  retry: (input: RecoveryInput) => Promise<unknown>;
  refresh: () => void;
}) {
  const [guidance, setGuidance] = useState('');
  const [description, setDescription] = useState('');
  const [autoResume, setAutoResume] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!guidance.trim() || busy) return;
    if (description && !description.trim()) {
      setError('Revised description must not be blank.');
      return;
    }
    setBusy(true);
    setError(null);
    const scope = JSON.stringify([runId, taskId, 'retry']);
    const command = commandFor(
      scope,
      JSON.stringify({ guidance, description, autoResume }),
      revision,
    );
    try {
      const result = (await retry({
        runId,
        taskId,
        guidance,
        autoResume,
        key: command.key,
        expectedRevision: command.revision!,
        ...(description.trim() ? { description } : {}),
      })) as EngineResult<unknown>;
      if (!result.ok) {
        if (result.error.status === 409) {
          finishCommand(scope);
          refresh();
        }
        setError(result.error.message);
        return;
      }
      finishCommand(scope);
      refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-2 border-t border-border px-3 py-2">
      <textarea
        aria-label="Recovery guidance"
        placeholder="Guidance for the worker (required)"
        value={guidance}
        onChange={(event) => setGuidance(event.target.value)}
        className="w-full rounded border border-input bg-background p-2 text-sm"
        rows={2}
        required
      />
      <textarea
        aria-label="Revised description (optional)"
        placeholder="Revised description (optional)"
        value={description}
        onChange={(event) => setDescription(event.target.value)}
        className="w-full rounded border border-input bg-background p-2 text-sm"
        rows={2}
      />
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          aria-label="Auto-resume paused run"
          checked={autoResume}
          disabled={busy}
          onChange={(event) => setAutoResume(event.target.checked)}
        />
        Auto-resume paused run
      </label>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={busy || !guidance.trim()}
        className="rounded border border-border px-2 py-1 text-sm disabled:opacity-50"
      >
        {busy ? 'Retrying…' : 'Retry task'}
      </button>
    </form>
  );
}
