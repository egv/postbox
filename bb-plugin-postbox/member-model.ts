import type { ActivityItem, RunDetail } from './server';

export type Member = RunDetail['members'][number];
type Task = Pick<RunDetail['tasks'][number], 'id' | 'description' | 'state' | 'claimedBy'>;

function roleName(role: string): string {
  return role.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Run-view scoped registry; never reallocates an existing ordinal. */
export function createIdentityRegistry() {
  const entries = new Map<string, { role: string; ordinal: number }>();
  return {
    update(members: readonly Member[], events: readonly ActivityItem[]) {
      const joined = new Map<string, string>();
      for (const event of events) {
        if (event.actorId && (event.kind === 'member_joined' || event.kind === 'member_dead')) {
          const previous = joined.get(event.actorId);
          if (!previous || event.createdAt < previous) joined.set(event.actorId, event.createdAt);
        }
      }
      const order = (a: Member, b: Member) => {
        const timestamp = (id: string) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(id) ? id.slice(0, 10).toUpperCase() : '';
        return timestamp(a.id).localeCompare(timestamp(b.id)) ||
          (joined.get(a.id) ?? '').localeCompare(joined.get(b.id) ?? '') || a.id.localeCompare(b.id);
      };
      for (const member of [...members].sort(order)) {
        if (entries.has(member.id)) continue;
        const ordinal = [...entries.values()].filter((entry) => entry.role === member.role).length + 1;
        entries.set(member.id, { role: member.role, ordinal });
      }
    },
    label(id: string): string | undefined {
      const entry = entries.get(id);
      if (!entry) return undefined;
      const count = [...entries.values()].filter((other) => other.role === entry.role).length;
      return `${roleName(entry.role)}${count > 1 ? ` ${entry.ordinal}` : ''}`;
    },
    actorLabel(id: string | null, role: string | null): string {
      if (id) return this.label(id) ?? `${role ? roleName(role) : 'Unknown actor'} (${id})`;
      return role ? `${roleName(role)} (unknown)` : 'System';
    },
  };
}

export function currentAssignments(member: Member, tasks: readonly Task[]): Task[] {
  return tasks.filter((task) => task.state === 'claimed' && task.claimedBy === member.id);
}

export function latestMemberActivity(memberId: string, events: readonly ActivityItem[]): ActivityItem | undefined {
  return events.filter((event) => event.actorId === memberId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
}
