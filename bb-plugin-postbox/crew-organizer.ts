import type { RunDetail, RunSummary } from './server';

export type RunSource = { listRuns(): Promise<RunSummary[]>; getRun(id: string): Promise<RunDetail>; refreshRun?(id: string): Promise<RunDetail> };
export type CrewThreadVisibility = 'hidden' | 'visible';
export const DEFAULT_HIDE_CREW_THREADS = true;
export type ThreadView = { visibility?: CrewThreadVisibility; id: string; title: string | null; parentThreadId: string | null; archivedAt: number | null; deletedAt: number | null; pinnedAt: number | null; status: string; runtimeStatus: string; background: number; queued: number; environmentId: string | null };
export type Field = 'title' | 'parent';
export type Management = { version: 1; runId: string; memberId: string; title?: string | null; parent?: string | null; pending?: { field: Field; old: string | null; desired: string | null } };
export type NativeAdapter = {
  get(id: string): Promise<ThreadView>;
  setVisibility?(id: string, visibility: CrewThreadVisibility): Promise<void>;
  metadata(id: string): Promise<unknown>;
  setMetadata(id: string, value: Management): Promise<void>;
  update(id: string, field: Field, value: string | null): Promise<void>;
  safe(id: string): Promise<string | null>;
  descendants(id: string): Promise<string[]>;
  archive(id: string): Promise<string[]>;
};
export type Entry = { runId: string; memberId: string; threadId: string; outcome: 'eligible' | 'updated' | 'archived' | 'skipped' | 'error'; reason: string };
export type OrganizationResult = { version: 1; examined: number; eligible: number; updated: number; archived: number; skipped: number; errors: number; entries: Entry[]; omitted: number };
function empty(): OrganizationResult {
  return { version: 1, examined: 0, eligible: 0, updated: 0, archived: 0, skipped: 0, errors: 0, entries: [], omitted: 0 };
}
function record(result: OrganizationResult, entry: Entry): void {
  if (entry.outcome === 'eligible') result.eligible++;
  if (entry.outcome === 'updated') result.updated++;
  if (entry.outcome === 'archived') result.archived++;
  if (entry.outcome === 'skipped') result.skipped++;
  if (entry.outcome === 'error') result.errors++;
  if (result.entries.length < 100) result.entries.push(entry); else result.omitted++;
}
function validMetadata(value: unknown, runId: string, memberId: string): Management | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const field = (x: unknown) => x === null || typeof x === 'string';
  if (v.version !== 1 || v.runId !== runId || v.memberId !== memberId || (v.title !== undefined && !field(v.title)) || (v.parent !== undefined && !field(v.parent))) return null;
  if (v.pending !== undefined) {
    if (!v.pending || typeof v.pending !== 'object') return null;
    const p = v.pending as Record<string, unknown>;
    if ((p.field !== 'title' && p.field !== 'parent') || !field(p.old) || !field(p.desired)) return null;
  }
  return value as Management;
}
function titleFor(run: RunDetail, member: RunDetail['members'][number], ordinal: number): string {
  const clean = (s: string) => s.replace(/^Crew tag:\s*crew\//i, '').replace(/\s+/g, ' ').trim();
  const task = run.tasks.find(t => t.claimedBy === member.id && (t.state === 'claimed' || t.state === 'in_progress'));
  const tag = run.title.match(/^\s*Crew tag:\s*crew\/([\w-]+)/i)?.[1];
  const crew = (tag ?? clean(run.title)).slice(0, 24);
  const role = (member.role === 'planner' || member.role === 'coordinator' ? 'Coordinator' : `${member.role} ${ordinal}`).slice(0, 22);
  const description = task ? clean(task.description) : '';
  const issue = description.match(/#\d+/)?.[0];
  const taskLabel = description.slice(0, 80 - crew.length - role.length - 6 - (issue ? issue.length + 1 : 0)).trim();
  return [crew, role, [taskLabel, issue && !taskLabel.includes(issue) ? issue : ''].filter(Boolean).join(' ')].filter(Boolean).join(' · ').slice(0, 80);
}
class MembershipChanged extends Error {}
export function createCrewOrganizer(runs: RunSource, native: NativeAdapter, desiredVisibility?: CrewThreadVisibility) {
  async function reconcile(): Promise<OrganizationResult> {
    const result = empty();
    for (const summary of await runs.listRuns()) {
      const run = await runs.getRun(summary.id);
      const root = run.members.find(m => m.role === 'planner' || m.role === 'coordinator');
      let rootUsable = false;
      if (root?.bbThreadId) { try { const t = await native.get(root.bbThreadId); rootUsable = !t.deletedAt && !t.archivedAt; } catch { /* report below */ } }
      const ordinals = new Map<string, number>();
      for (const member of run.members) {
        const id = member.bbThreadId; if (!id) continue;
        result.examined++; const base = { runId: run.id, memberId: member.id, threadId: id };
        const ordinal = (ordinals.get(member.role) ?? 0) + 1; ordinals.set(member.role, ordinal);
        let changed = false;
        try {
          const thread = await native.get(id);
          if (thread.deletedAt || thread.archivedAt) { record(result, { ...base, outcome: 'skipped', reason: 'Thread unavailable' }); continue; }
          let authorized = false;
          const authorize = async () => {
            if (authorized) return;
            const current = await (runs.refreshRun ? runs.refreshRun(run.id) : runs.getRun(run.id));
            if (!current.members.some(m => m.id === member.id && m.bbThreadId === id)) throw new MembershipChanged();
            authorized = true;
          };
          const setMetadata = async (value: Management) => { await authorize(); await native.setMetadata(id, value); };
          const update = async (field: Field, value: string | null) => { await authorize(); await native.update(id, field, value); };
          if (desiredVisibility !== undefined && thread.visibility !== desiredVisibility) {
            if (!native.setVisibility) throw new Error('Visibility update unavailable');
            await authorize();
            await native.setVisibility(id, desiredVisibility);
            changed = true;
          }
          const raw = await native.metadata(id); let meta = validMetadata(raw, run.id, member.id);
          if (raw !== null && raw !== undefined && !meta) { if (changed) record(result, { ...base, outcome: 'updated', reason: 'Organization partially updated' }); record(result, { ...base, outcome: 'skipped', reason: 'Invalid management metadata' }); continue; }
          const generic = thread.title === `postbox ${member.role} ${run.id}`;
          if (!meta) { meta = { version: 1, runId: run.id, memberId: member.id, ...(generic ? { title: thread.title } : {}), ...(thread.parentThreadId === null ? { parent: null } : {}) }; await setMetadata(meta); }
          if (meta.pending) {
            const pending = meta.pending;
            const current = pending.field === 'title' ? thread.title : thread.parentThreadId;
            if (current === pending.desired) meta[pending.field] = pending.desired;
            else if (current !== pending.old) delete meta[pending.field];
            delete meta.pending; await setMetadata(meta);
          }
          for (const field of ['title', 'parent'] as const) {
            if (field === 'parent' && member.id === root?.id) continue;
            if (field === 'parent' && !rootUsable) { record(result, { ...base, outcome: 'skipped', reason: 'Coordinator unavailable' }); continue; }
            const current = field === 'title' ? thread.title : thread.parentThreadId;
            let desired = field === 'title' ? titleFor(run, member, ordinal) : root!.bbThreadId;
            const hasClaim = run.tasks.some(t => t.claimedBy === member.id && (t.state === 'claimed' || t.state === 'in_progress'));
            if (field === 'title' && !hasClaim && typeof meta.title === 'string' && typeof desired === 'string' && meta.title.startsWith(`${desired} · `)) desired = meta.title;
            if (meta[field] !== undefined && current !== meta[field]) { delete meta[field]; await setMetadata(meta); continue; }
            if (meta[field] === undefined || current === desired) continue;
            meta.pending = { field, old: current, desired }; await setMetadata(meta);
            await update(field, desired); changed = true;
            meta[field] = desired; delete meta.pending; await setMetadata(meta);
          }
          if (changed) record(result, { ...base, outcome: 'updated', reason: 'Organization updated' });
        } catch (error) { if (changed) record(result, { ...base, outcome: 'updated', reason: 'Organization partially updated' }); record(result, error instanceof MembershipChanged ? { ...base, outcome: 'skipped', reason: 'Run or membership changed' } : { ...base, outcome: 'error', reason: 'Could not organize thread' }); }
      }
    }
    return result;
  }
  async function cleanup(apply: boolean): Promise<OrganizationResult> {
    const result = empty();
    for (const summary of await runs.listRuns()) {
      const initial = await runs.getRun(summary.id);
      if (initial.state !== 'done' && initial.state !== 'stopped') continue;
      const members = [...initial.members].sort((a, b) => Number(a.role === 'planner' || a.role === 'coordinator') - Number(b.role === 'planner' || b.role === 'coordinator'));
      for (const member of members) {
        const id = member.bbThreadId; if (!id) continue;
        result.examined++; const base = { runId: initial.id, memberId: member.id, threadId: id };
        try {
          const run = await runs.getRun(initial.id);
          if ((run.state !== 'done' && run.state !== 'stopped') || !run.members.some(m => m.id === member.id && m.bbThreadId === id)) { record(result, { ...base, outcome: 'skipped', reason: 'Run or membership changed' }); continue; }
          const thread = await native.get(id);
          if (thread.archivedAt || thread.deletedAt) continue;
          let reason = await native.safe(id);
          const descendants = await native.descendants(id);
          for (const child of descendants) {
            const childMember = run.members.find(m => m.bbThreadId === child);
            if (!childMember) { reason = 'Foreign descendant'; break; }
            const childThread = await native.get(child);
            if (!childThread.archivedAt) { reason = await native.safe(child) ?? 'Unarchived descendant'; break; }
          }
          if (reason) { record(result, { ...base, outcome: 'skipped', reason }); continue; }
          if (!apply) { record(result, { ...base, outcome: 'eligible', reason: 'Eligible for archive' }); continue; }
          const refreshed = await runs.getRun(initial.id);
          if ((refreshed.state !== 'done' && refreshed.state !== 'stopped') || !refreshed.members.some(m => m.id === member.id && m.bbThreadId === id)) { record(result, { ...base, outcome: 'skipped', reason: 'Run or membership changed' }); continue; }
          const refreshedSafety = await native.safe(id);
          if (refreshedSafety) { record(result, { ...base, outcome: 'skipped', reason: refreshedSafety }); continue; }
          const finalDescendants = await native.descendants(id);
          let cascadeReason: string | null = null;
          for (const child of finalDescendants) {
            if (!refreshed.members.some(m => m.bbThreadId === child)) { cascadeReason = 'Foreign descendant'; break; }
            const childThread = await native.get(child);
            if (!childThread.archivedAt) { cascadeReason = await native.safe(child) ?? 'Unarchived descendant'; break; }
          }
          if (cascadeReason) { record(result, { ...base, outcome: 'skipped', reason: cascadeReason }); continue; }
          const finalSafety = await native.safe(id);
          if (finalSafety) { record(result, { ...base, outcome: 'skipped', reason: finalSafety }); continue; }
          const finalRun = await (runs.refreshRun ? runs.refreshRun(initial.id) : runs.getRun(initial.id));
          if ((finalRun.state !== 'done' && finalRun.state !== 'stopped') || !finalRun.members.some(m => m.id === member.id && m.bbThreadId === id) || finalDescendants.some(child => !finalRun.members.some(m => m.bbThreadId === child))) { record(result, { ...base, outcome: 'skipped', reason: 'Run or membership changed' }); continue; }
          const archived = await native.archive(id);
          if (!archived.includes(id)) throw new Error('Archive did not include target');
          record(result, { ...base, outcome: 'archived', reason: 'Archived' });
        } catch { record(result, { ...base, outcome: 'error', reason: 'Could not inspect or archive thread' }); }
      }
    }
    return result;
  }
  return { reconcile, previewCleanup: () => cleanup(false), cleanup: () => cleanup(true) };
}
