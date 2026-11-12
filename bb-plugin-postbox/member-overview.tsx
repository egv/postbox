import type { ActivityItem, RunDetail } from './server';
import { currentAssignments, latestMemberActivity, type createIdentityRegistry } from './member-model';
import { runtimeForMember, type RuntimeObservation } from './member-runtime';
import { openCrewMember } from './member-navigation';

type Registry = ReturnType<typeof createIdentityRegistry>;
type Props = {
  members: RunDetail['members'];
  tasks: RunDetail['tasks'];
  events: ActivityItem[] | null;
  activityStatus: 'loading' | 'ok' | 'error';
  runStale?: boolean;
  identities: Registry;
  runtime: ReadonlyMap<string, RuntimeObservation>;
  nav: { toThread(id: string, options: { split: true }): void };
};

function shortTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function MemberOverview({ members, tasks, events, activityStatus, runStale, identities, runtime, nav }: Props) {
  return <section aria-label="Crew members" className="shrink-0 border-b border-border">
    <h3 className="px-4 pt-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Crew members</h3>
    {runStale && <p role="status" className="px-4 pt-1 text-xs text-amber-600">Crew data may be out of date: refresh failed.</p>}
    {members.length === 0 ? <p className="px-4 py-2 text-sm">No members yet</p> :
      <ul className="grid max-h-[min(38vh,18rem)] grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2 overflow-y-auto px-4 py-2" aria-label="Member overview">
        {members.map((member) => {
          const assignment = currentAssignments(member, tasks);
          const assignmentText = assignment.length ? assignment.map((task) => task.description).join('; ') : 'No task claimed';
          const latest = events ? latestMemberActivity(member.id, events) : undefined;
          const observation = member.bbThreadId ? runtime.get(member.bbThreadId) : undefined;
          const status = runtimeForMember(member, runtime);
          return <li key={member.id} className="min-w-0 rounded border border-border p-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              {member.bbThreadId ? <button type="button" className="min-w-0 break-words font-medium underline" onClick={() => openCrewMember(nav, member.bbThreadId)}>{identities.label(member.id)}</button>
                : <span className="font-medium">{identities.label(member.id)} (thread unavailable)</span>}
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium">{status}</span>
              {(member.state === 'dead' || member.state === 'finished') && <span className="rounded border border-border px-1.5 py-0.5 text-xs">{member.state === 'dead' ? 'Membership ended' : 'Membership finished'}</span>}
              {observation?.kind === 'observed' && observation.queued && observation.status !== 'queued' && <span className="rounded bg-muted px-1.5 text-xs">Work queued</span>}
            </div>
            {observation?.kind === 'observed' && observation.background && <p className="text-xs">Background: {observation.background.commands} commands, {observation.background.agents} agents, {observation.background.workflows} workflows</p>}
            <p className="line-clamp-2 break-words" title={assignmentText}>{assignmentText}</p>
            {member.currentActivity && <p className="line-clamp-1 break-words text-xs text-muted-foreground" title={member.currentActivity}>Last reported: {member.currentActivity}</p>}
            <p className="line-clamp-2 break-words text-xs text-muted-foreground" title={latest?.summary}>{activityStatus === 'loading' ? 'Loading activity…' : activityStatus === 'error' ? 'Activity unavailable' : latest ? <>Latest activity: {latest.summary} <time dateTime={latest.createdAt} title={latest.createdAt}>{shortTime(latest.createdAt)}</time></> : 'No activity yet'}</p>
          </li>;
        })}
      </ul>}
  </section>;
}
