import type { Member } from './member-model';

import type { PluginBrowserBbSdk } from '@get-bb/plugin-sdk/app';

type SdkThread = Awaited<ReturnType<PluginBrowserBbSdk['threads']['list']>>[number];
type ThreadObservation = Pick<SdkThread, 'id' | 'archivedAt' | 'status' | 'runtime' | 'queuedWork' | 'hasPendingInteraction'> & Partial<Pick<SdkThread, 'activity'>>;
type ListArgs = { threadIds: readonly string[]; includeHidden: boolean; archived: boolean; limit: number };
type ListThreads = { list(args: ListArgs): Promise<readonly ThreadObservation[]> };
export type RuntimeStatus = 'running' | 'queued' | 'waiting for input' | 'idle' | 'error' | 'archived' | 'starting' | 'ending' | 'ended' | 'unknown';
export type RuntimeObservation =
  | { kind: 'observed'; status: RuntimeStatus; queued: boolean; background: { agents: number; commands: number; workflows: number } | null }
  | { kind: 'missing' | 'error' };

function project(thread: ThreadObservation): RuntimeObservation {
  const display = thread.runtime.displayStatus;
  let status: RuntimeStatus = 'unknown';
  if (thread.archivedAt !== null) status = 'archived';
  else if (display === 'error' || thread.status === 'error' || thread.queuedWork === 'failed') status = 'error';
  else if (thread.hasPendingInteraction) status = 'waiting for input';
  else if (display === 'active') status = 'running';
  else if (['pending', 'provisioning', 'starting', 'waiting-for-host'].includes(display)) status = 'starting';
  else if (display === 'stopping') status = 'ending';
  else if (thread.queuedWork === 'waiting') status = 'queued';
  else if (display === 'idle') status = 'idle';
  const activity = thread.activity;
  const background = activity && (activity.activeBackgroundAgentCount || activity.activeBackgroundCommandCount || activity.activeWorkflowCount)
    ? { agents: activity.activeBackgroundAgentCount, commands: activity.activeBackgroundCommandCount, workflows: activity.activeWorkflowCount }
    : null;
  return { kind: 'observed', status, queued: thread.queuedWork === 'waiting', background };
}

/** Read only the supplied thread IDs, including hidden and archived threads. */
export async function readMemberRuntime(threads: ListThreads, ids: readonly string[]): Promise<Map<string, RuntimeObservation>> {
  const unique = [...new Set(ids)];
  const result = new Map<string, RuntimeObservation>();
  for (let offset = 0; offset < unique.length; offset += 200) {
    const threadIds = unique.slice(offset, offset + 200);
    const reads = await Promise.allSettled([false, true].map((archived) =>
      threads.list({ threadIds, includeHidden: true, archived, limit: 200 })));
    for (const id of threadIds) result.set(id, { kind: reads.some((read) => read.status === 'rejected') ? 'error' : 'missing' });
    for (const read of reads) if (read.status === 'fulfilled') {
      for (const thread of read.value) if (threadIds.includes(thread.id)) result.set(thread.id, project(thread));
    }
  }
  return result;
}

export function runtimeForMember(member: Member, observations: ReadonlyMap<string, RuntimeObservation>): RuntimeStatus {
  if (!member.bbThreadId) return member.state === 'spawning' ? 'starting' : ['finished', 'dead'].includes(member.state) ? 'ended' : 'unknown';
  const observation = observations.get(member.bbThreadId);
  return observation?.kind === 'observed' ? observation.status : 'unknown';
}
