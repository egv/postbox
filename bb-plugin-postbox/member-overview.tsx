import type { ContributorPoolNodeView, SlotProgressPulse } from '../src/domain/wave1-types';
import type { ActivityItem, RunDetail } from './server';
import {
  currentAssignments,
  latestMemberActivity,
  type createIdentityRegistry,
} from './member-model';
import { runtimeForMember, type RuntimeObservation } from './member-runtime';
import { openCrewMember } from './member-navigation';
import { ProgressPulse, shortTaskId } from './mission-control-board';

type Registry = ReturnType<typeof createIdentityRegistry>;
type Member = RunDetail['members'][number] & {
  pulse?: SlotProgressPulse | null;
  createdAt?: string;
};
type Props = {
  members: Member[];
  tasks: RunDetail['tasks'];
  events: ActivityItem[] | null;
  activityStatus: 'loading' | 'ok' | 'error';
  runStale?: boolean;
  identities: Registry;
  runtime: ReadonlyMap<string, RuntimeObservation>;
  nav: { toThread(id: string, options: { split: true }): void };
  contributorPool?: readonly ContributorPoolNodeView[];
  nowMs?: number;
};

const memberGrid =
  'grid max-h-[min(38vh,18rem)] grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2 overflow-y-auto px-4 py-2';
const cardClass = 'min-w-0 space-y-1 rounded border border-border p-2 text-sm';

function shortTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? value
    : date.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
}

function renderNativeMemberCard({
  key,
  member,
  node,
  tasks,
  events,
  activityStatus,
  identities,
  runtime,
  nav,
  nowMs,
}: Pick<
  Props,
  'tasks' | 'events' | 'activityStatus' | 'identities' | 'runtime' | 'nav' | 'nowMs'
> & { key: string; member: Member; node?: ContributorPoolNodeView }) {
  const assignment = currentAssignments(member, tasks);
  const assignmentText = assignment.length
    ? assignment.map((task) => task.description).join(' · ')
    : 'No task claimed';
  const latest = events ? latestMemberActivity(member.id, events) : undefined;
  const observation = member.bbThreadId ? runtime.get(member.bbThreadId) : undefined;
  const status = runtimeForMember(member, runtime);
  const ended = member.state === 'dead' || member.state === 'finished';
  const pulse = node?.activeAssignments[0]?.pulse ?? member.pulse;
  return (
    <li key={key} className={cardClass}>
      <div className="flex flex-wrap items-center gap-2">
        {member.bbThreadId ? (
          <button
            type="button"
            className="min-w-0 break-words font-medium underline"
            onClick={() => openCrewMember(nav, member.bbThreadId)}
          >
            {identities.label(member.id)}
          </button>
        ) : (
          <span className="font-medium">{identities.label(member.id)} (thread unavailable)</span>
        )}
        <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium">{status}</span>
        {member.host && (
          <span className="rounded border border-border px-1.5 py-0.5 font-mono text-xs">
            {member.host}
          </span>
        )}
        {ended && (
          <span className="rounded border border-border px-1.5 py-0.5 text-xs">
            {member.state === 'dead' ? 'Membership ended' : 'Membership finished'}
          </span>
        )}
        {observation?.kind === 'observed' &&
          observation.queued &&
          observation.status !== 'queued' && (
            <span className="rounded bg-muted px-1.5 py-0.5 text-xs">Work queued</span>
          )}
      </div>
      {node && (
        <p className="break-words text-xs text-muted-foreground">
          {[node.hostLabel, ...node.providers, `${node.busySlots}/${node.maxSlots} busy`]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
      {observation?.kind === 'observed' && observation.background && (
        <p className="text-xs">
          Background: {observation.background.commands} commands, {observation.background.agents}{' '}
          agents, {observation.background.workflows} workflows
        </p>
      )}
      <p className="line-clamp-2 break-words" title={assignmentText}>
        {assignmentText}
      </p>
      {pulse && !ended ? (
        <ProgressPulse pulse={pulse} nowMs={nowMs} startedAt={member.createdAt} />
      ) : (
        member.currentActivity && (
          <p
            className="line-clamp-1 break-words text-xs text-muted-foreground"
            title={member.currentActivity}
          >
            Last reported: {member.currentActivity}
          </p>
        )
      )}
      <p className="line-clamp-2 break-words text-xs text-muted-foreground" title={latest?.summary}>
        {activityStatus === 'loading' ? (
          'Loading activity…'
        ) : activityStatus === 'error' ? (
          'Activity unavailable'
        ) : latest ? (
          <>
            Latest activity: {latest.summary}{' '}
            <time dateTime={latest.createdAt} title={latest.createdAt}>
              {shortTime(latest.createdAt)}
            </time>
          </>
        ) : (
          'No activity yet'
        )}
      </p>
    </li>
  );
}

function ContributorCard({ node, nowMs }: { node: ContributorPoolNodeView; nowMs: number }) {
  const state =
    node.state === 'paused_limit'
      ? 'Hibernating'
      : node.state === 'memory_throttled'
        ? 'Memory throttled'
        : node.state;
  return (
    <li className={cardClass}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="break-words font-medium">@{node.githubLogin ?? node.userId}</span>
        <span className="rounded bg-muted px-1.5 py-0.5 text-xs capitalize">{state}</span>
      </div>
      <p className="break-words text-xs text-muted-foreground">
        {[node.hostLabel, ...node.providers, `${node.busySlots}/${node.maxSlots} busy`]
          .filter(Boolean)
          .join(' · ')}
      </p>
      {node.roles.length > 0 && (
        <p className="break-words text-xs">
          {[...node.roles, ...(node.capabilities ?? []).filter((c) => c !== 'qa')].join(', ')}
        </p>
      )}
      {node.activeAssignments.length > 0 && (
        <ul aria-label="Contributor assignments" className="space-y-1">
          {node.activeAssignments.map((slot, index) => (
            <li key={`${slot.runId}:${slot.taskId ?? slot.role}:${index}`} className="space-y-0.5">
              <p className="break-words text-xs">
                {[slot.runId, slot.taskId && shortTaskId(slot.taskId, slot.runId), slot.role]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
              <ProgressPulse pulse={slot.pulse} nowMs={nowMs} />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export function MemberOverview({
  members,
  runStale,
  contributorPool = [],
  nowMs = Date.now(),
  ...props
}: Props) {
  const historical = members.filter(
    (member) => member.state === 'finished' || member.state === 'dead',
  );
  const live = members.filter((member) => member.state !== 'finished' && member.state !== 'dead');
  const online = contributorPool.filter((node) => node.state !== 'offline');
  const liveIds = new Set(live.map(({ id }) => id));
  const external = online.filter(({ nodeId }) => !liveIds.has(nodeId));
  return (
    <section aria-label="Crew members" className="shrink-0 border-b border-border">
      <h3 className="px-4 pt-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        Live Contributor Pool
      </h3>
      {runStale && (
        <p role="status" className="px-4 pt-1 text-xs text-amber-600">
          Crew data may be out of date: refresh failed.
        </p>
      )}
      {live.length || external.length ? (
        <ul className={memberGrid} aria-label="Member overview">
          {live.map((member) =>
            renderNativeMemberCard({
              key: member.id,
              member,
              node: online.find(({ nodeId }) => nodeId === member.id),
              nowMs,
              ...props,
            }),
          )}
          {external.map((node) => (
            <ContributorCard key={node.nodeId} node={node} nowMs={nowMs} />
          ))}
        </ul>
      ) : (
        <p className="px-4 py-2 text-sm">
          {historical.length ? 'No active members' : 'No members yet'}
        </p>
      )}
      {historical.length > 0 && (
        <details className="pb-2">
          <summary className="mx-4 w-fit cursor-pointer rounded border border-border px-2 py-1 text-xs text-muted-foreground">
            +{historical.length} finished
          </summary>
          <ul className={memberGrid} aria-label="Finished crew members">
            {historical.map((member) =>
              renderNativeMemberCard({ key: member.id, member, ...props }),
            )}
          </ul>
        </details>
      )}
    </section>
  );
}
