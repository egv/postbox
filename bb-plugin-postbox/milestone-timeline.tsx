import { formatMilestone, formatRunSummary } from './lib/crew-view';
import type { ActivityItem, RunDetail } from './server';

export function MilestoneTimeline({
  events,
  summary,
  status = 'ok',
  actorLabel,
  threadFor,
  onOpenThread,
}: {
  events: readonly ActivityItem[] | null;
  summary?: RunDetail['summary'];
  status?: 'loading' | 'ok' | 'error';
  actorLabel?: (actorId: string | null, role: string | null) => string;
  threadFor?: (actorId: string | null) => string | null;
  onOpenThread?: (threadId: string) => void;
}) {
  const summaryFields = formatRunSummary(summary);
  const milestones = [...(events ?? [])].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );
  return (
    <section aria-label="Crew activity" className="space-y-2">
      <h3 className="text-sm font-semibold">Milestones</h3>
      {summaryFields.length > 0 && (
        <dl
          aria-label="Run summary"
          className="flex flex-wrap gap-x-3 gap-y-2 rounded border border-border bg-card p-2 text-xs"
        >
          {summaryFields.map(({ label, value }) => (
            <div key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="break-words font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {status === 'error' && (
        <p role="status" className="text-xs text-amber-700 dark:text-amber-400">
          {milestones.length
            ? 'Activity refresh failed. Showing previous milestones.'
            : 'Activity unavailable.'}
        </p>
      )}
      {milestones.length === 0 && status !== 'error' && (
        <p className="text-sm text-muted-foreground">
          {status === 'loading' ? 'Loading milestones…' : 'No activity yet.'}
        </p>
      )}
      {milestones.length > 0 && (
        <ol className="space-y-2">
          {milestones.map((event) => {
            const item = formatMilestone(event);
            const threadId = threadFor?.(event.actorId);
            const actor = actorLabel?.(event.actorId, event.role) ?? event.role;
            const date = new Date(event.createdAt);
            const task = event.taskId?.split(':').at(-1);
            return (
              <li key={event.id} className="space-y-1 rounded border border-border bg-card p-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <h4 className="font-semibold">{item.title}</h4>
                  {item.verdict && (
                    <span className="rounded bg-muted px-1.5 py-0.5 font-medium">
                      {item.verdict}
                    </span>
                  )}
                  {item.decisionClass && (
                    <span className="rounded bg-muted px-1.5 py-0.5">
                      Class {item.decisionClass}
                    </span>
                  )}
                  {(['p1', 'p2', 'p3'] as const)
                    .filter((severity) => item.findings[severity] > 0)
                    .map((severity) => (
                      <span key={severity} className="rounded bg-muted px-1.5 py-0.5">
                        {severity.toUpperCase()} {item.findings[severity]}
                      </span>
                    ))}
                </div>
                <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                  {actor &&
                    (threadId && onOpenThread ? (
                      <button
                        type="button"
                        className="underline"
                        onClick={() => onOpenThread(threadId)}
                      >
                        {actor}
                      </button>
                    ) : (
                      <span>{actor}</span>
                    ))}
                  {task && <span className="break-words">{task}</span>}
                  {!Number.isNaN(date.valueOf()) && (
                    <time dateTime={event.createdAt} title={event.createdAt}>
                      {date.toLocaleString(undefined, {
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                      })}
                    </time>
                  )}
                </div>
                {item.summary && <p className="break-words text-sm">{item.summary}</p>}
                {item.details.length > 0 && (
                  <details className="text-xs">
                    <summary className="cursor-pointer text-muted-foreground">Details</summary>
                    <dl className="mt-1 space-y-1 border-l border-border pl-2">
                      {item.details.map(({ label, value }, index) => (
                        <div key={`${label}:${index}`}>
                          <dt className="font-medium">{label}</dt>
                          <dd className="whitespace-pre-wrap break-words">{value}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
