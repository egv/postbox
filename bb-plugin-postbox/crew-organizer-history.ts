import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { RunSource, ThreadView } from './crew-organizer';
import type { RunDetail, RunSummary } from './server';

const id = z.string().min(1).max(256).refine(s => s.trim() === s);
const member = z.object({ id, role: id, state: z.enum(['spawning', 'active', 'dead', 'finished']), bbThreadId: id.nullable(), currentActivity: z.string().nullable() }).strict();
const task = z.object({ id, description: z.string(), dependsOn: z.array(id), state: z.enum(['blocked', 'ready', 'claimed', 'in_progress', 'completed', 'failed', 'needs_human']), claimedBy: id.nullable(), attempt: z.number().int().nonnegative().safe() }).strict();
const run = z.object({ id, title: z.string().min(1), state: z.enum(['done', 'stopped']), createdAt: z.string().datetime({ offset: true }).refine(s => Number.isFinite(Date.parse(s))), summary: z.record(z.string(), z.unknown()).nullable(), members: z.array(member), tasks: z.array(task) }).strict();
const catalogSchema = z.object({ version: z.literal(1), source: z.object({ databasePath: z.string().min(1), sha256: z.string().regex(/^[a-fA-F0-9]{64}$/), capturedAt: z.string().datetime({ offset: true }) }).strict(), runs: z.array(run) }).strict();
export type HistoricalCatalog = { version: 1; source: { databasePath: string; sha256: string; capturedAt: string }; runs: RunDetail[] };

/** Validate the complete snapshot before using any membership. */
export function parseHistoricalCatalog(value: unknown): HistoricalCatalog {
  const catalog = catalogSchema.parse(value);
  const runs = new Set<string>(), members = new Set<string>(), threads = new Set<string>();
  for (const item of catalog.runs) {
    if (runs.has(item.id)) throw new Error('Duplicate historical run identity');
    runs.add(item.id);
    const tasks = new Set<string>();
    for (const m of item.members) {
      if (members.has(m.id)) throw new Error('Duplicate historical member identity');
      members.add(m.id);
      if (m.bbThreadId !== null) {
        if (threads.has(m.bbThreadId)) throw new Error('Duplicate historical thread identity');
        threads.add(m.bbThreadId);
      }
    }
    for (const t of item.tasks) {
      if (tasks.has(t.id)) throw new Error('Duplicate historical task identity');
      tasks.add(t.id);
    }
  }
  return catalog;
}

/** ENOENT is the only normal absence; invalid or unreadable files fail visibly. */
export async function loadHistoricalCatalog(path: string): Promise<HistoricalCatalog | null> {
  let contents: string;
  try { contents = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return parseHistoricalCatalog(JSON.parse(contents) as unknown);
}

/** Each listRuns refreshes the collision index; live getRun reads its own run afresh. */
export function createHistoricalRunSource(live: RunSource, input: HistoricalCatalog | null): RunSource {
  const history = input === null ? [] : parseHistoricalCatalog(input).runs;
  if (history.length === 0) return live;
  const historic = new Map(history.map(r => [r.id, r]));
  let liveDetails: Map<string, RunDetail> | null = null;
  async function index(): Promise<RunSummary[]> {
    const summaries = await live.listRuns();
    const next = new Map<string, RunDetail>();
    for (const summary of summaries) next.set(summary.id, await live.getRun(summary.id));
    liveDetails = next;
    return summaries;
  }
  function historicalView(original: RunDetail, details: Map<string, RunDetail>): RunDetail {
    const members = new Set<string>(), threads = new Set<string>();
    for (const detail of details.values()) for (const m of detail.members) {
      members.add(m.id);
      if (m.bbThreadId) threads.add(m.bbThreadId);
    }
    const result = structuredClone(original);
    result.members = result.members.filter(m => !members.has(m.id) && (!m.bbThreadId || !threads.has(m.bbThreadId)));
    return result;
  }
  const source: RunSource = {
    async listRuns() {
      const summaries = await index();
      const ids = liveDetails!;
      return [...summaries, ...history.filter(r => !ids.has(r.id)).map(detail => ({ id: detail.id, title: detail.title, state: detail.state, createdAt: detail.createdAt, counts: { tasks: detail.tasks.length, shipped: 0, needsHuman: 0, failed: 0, blocked: 0 } }))];
    },
    async getRun(id) {
      if (!liveDetails) await index();
      if (liveDetails!.has(id)) {
        const detail = await live.getRun(id);
        liveDetails!.set(id, detail);
        return detail;
      }
      const detail = historic.get(id);
      if (!detail) throw new Error(`Run not found: ${id}`);
      return historicalView(detail, liveDetails!);
    },
    async refreshRun(id) {
      if (historic.has(id)) await index();
      return source.getRun(id);
    },
  };
  return source;
}

export type CrewCoverage = { version: 1; scope: 'visible unarchived Postbox-looking threads'; candidates: number; matched: number; unmatched: number; entries: Array<{ id: string; title: string }>; omitted: number };
/** Candidates are evidence for an audit only and never authorize mutation. */
export async function auditCrewCoverage(source: RunSource, visibleThreads: readonly Pick<ThreadView, 'id' | 'title' | 'archivedAt' | 'deletedAt'>[]): Promise<CrewCoverage> {
  const ids = new Set<string>();
  for (const summary of await source.listRuns()) for (const m of (await source.getRun(summary.id)).members) if (m.bbThreadId) ids.add(m.bbThreadId);
  const result: CrewCoverage = { version: 1, scope: 'visible unarchived Postbox-looking threads', candidates: 0, matched: 0, unmatched: 0, entries: [], omitted: 0 };
  for (const t of visibleThreads) {
    if (t.archivedAt !== null || t.deletedAt !== null || !t.title || !/^postbox\s/i.test(t.title)) continue;
    result.candidates++;
    if (ids.has(t.id)) { result.matched++; continue; }
    result.unmatched++;
    if (result.entries.length < 100) result.entries.push({ id: t.id, title: t.title.slice(0, 200) }); else result.omitted++;
  }
  return result;
}
