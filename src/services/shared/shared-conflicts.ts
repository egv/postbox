import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { CROSS_CREW_SUMMARY_LIMITS, CrossCrewSummarySchema } from '../../contracts/mission-control';
import type { Clock } from '../../domain/clock';
import { isPublicCrossCrewPath, isPublicCrossCrewText } from '../../domain/cross-crew-display';
import { PostboxError } from '../../domain/errors';
import type { SharedCrossCrewConflictWarning, SharedRunRecord } from '../../domain/shared';
import type { Store } from '../../store/store';
import type { BusService } from '../bus';
import { CrossCrewBulletins } from '../cross-crew-bulletins';

const warningSchema = CrossCrewSummarySchema.properties.conflictWarnings.items;
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

function publicPaths(paths: readonly unknown[]): string[] {
  return [
    ...new Set(
      paths.filter(
        (path): path is string =>
          Value.Check(warningSchema.properties.paths.items, path) && isPublicCrossCrewPath(path),
      ),
    ),
  ]
    .sort(compare)
    .slice(0, CROSS_CREW_SUMMARY_LIMITS.paths);
}

/** Persists awareness only; callers establish reporting and publication authority. */
export class SharedConflicts {
  private readonly bulletins: CrossCrewBulletins;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    bus: BusService,
    private readonly tenantId: string,
  ) {
    this.bulletins = new CrossCrewBulletins(store, clock, bus, tenantId);
  }

  report(input: {
    scopeId: string;
    runId: string;
    /** Immutable publication coordinates constructed from authoritative coordinator records. */
    publicationId: string;
    conflicts: Array<{ peerRunId: string; paths: string[] }>;
  }): { conflicts: SharedCrossCrewConflictWarning[] } {
    return this.store.transaction(() => {
      this.participant(input.scopeId, input.runId);
      const grouped = new Map<string, string[]>();
      // Validate every participant before any mutation, including native run membership.
      for (const { peerRunId, paths } of input.conflicts) {
        if (peerRunId === input.runId)
          throw new PostboxError('BAD_REQUEST', 'a conflict requires distinct runs');
        this.participant(input.scopeId, peerRunId);
        grouped.set(peerRunId, [...(grouped.get(peerRunId) ?? []), ...paths]);
      }
      const conflicts: SharedCrossCrewConflictWarning[] = [];
      for (const [peerRunId, rawPaths] of grouped) {
        const paths = publicPaths(rawPaths);
        const milestoneId = `conflict:${createHash('sha256')
          .update(JSON.stringify([input.runId, peerRunId, input.publicationId, paths]))
          .digest('hex')}`;
        const published = this.bulletins.publishConflict({
          scopeId: input.scopeId,
          firstRunId: input.runId,
          secondRunId: peerRunId,
          milestoneId,
          paths,
        });
        const source = this.participant(input.scopeId, input.runId);
        const previous: unknown = source.crossCrewConflictWarnings;
        const existing = Array.isArray(previous)
          ? previous.find(
              (row: unknown): row is SharedCrossCrewConflictWarning =>
                Value.Check(warningSchema, row) &&
                row.peerRunId === peerRunId &&
                isPublicCrossCrewText(row.peerRunId) &&
                row.paths.every(isPublicCrossCrewPath),
            )
          : undefined;
        const reportedAt = published.length
          ? this.clock.now().toISOString()
          : (existing?.reportedAt ?? this.clock.now().toISOString());
        const warning = { peerRunId, paths, reportedAt };
        // Replay of a historical publication never replaces a newer pair warning.
        if (published.length) {
          this.putWarning(source, warning);
          this.putWarning(this.participant(input.scopeId, peerRunId), {
            peerRunId: input.runId,
            paths,
            reportedAt,
          });
        }
        conflicts.push(published.length ? warning : (existing ?? warning));
      }
      return { conflicts };
    });
  }

  private participant(scopeId: string, runId: string): SharedRunRecord {
    if (!Value.Check(warningSchema.properties.peerRunId, runId) || !isPublicCrossCrewText(runId))
      throw new PostboxError('BAD_REQUEST', 'conflict run identifier is not publishable');
    const metadata = this.store.getSharedRun(this.tenantId, runId);
    const run = this.store.getCrewRun(this.tenantId, runId);
    if (
      !metadata ||
      !run ||
      metadata.tenantId !== this.tenantId ||
      metadata.scopeId !== scopeId ||
      metadata.runId !== runId ||
      run.tenantId !== this.tenantId ||
      run.id !== runId
    )
      throw new PostboxError('NOT_FOUND', 'conflict run not found in scope');
    return metadata;
  }

  private putWarning(metadata: SharedRunRecord, warning: SharedCrossCrewConflictWarning): void {
    const previous: unknown = metadata.crossCrewConflictWarnings;
    const rows = new Map<string, SharedCrossCrewConflictWarning>();
    if (Array.isArray(previous)) {
      for (const row of previous) {
        if (
          !row ||
          typeof row !== 'object' ||
          Array.isArray(row) ||
          !Value.Check(warningSchema.properties.peerRunId, row.peerRunId) ||
          !isPublicCrossCrewText(row.peerRunId) ||
          row.peerRunId === metadata.runId ||
          !Array.isArray(row.paths) ||
          !Value.Check(warningSchema.properties.reportedAt, row.reportedAt) ||
          !Number.isFinite(Date.parse(row.reportedAt))
        )
          continue;
        const peer = this.store.getSharedRun(this.tenantId, row.peerRunId);
        const run = this.store.getCrewRun(this.tenantId, row.peerRunId);
        if (
          peer?.tenantId !== this.tenantId ||
          peer.scopeId !== metadata.scopeId ||
          run?.tenantId !== this.tenantId ||
          run.id !== peer.runId
        )
          continue;
        rows.set(row.peerRunId, {
          peerRunId: row.peerRunId,
          paths: publicPaths(row.paths),
          reportedAt: row.reportedAt,
        });
      }
    }
    rows.delete(warning.peerRunId);
    rows.set(warning.peerRunId, warning);
    this.store.putSharedRun({
      ...metadata,
      crossCrewConflictWarnings: [...rows.values()].slice(-CROSS_CREW_SUMMARY_LIMITS.entries),
    });
  }
}
