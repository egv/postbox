import { createHash } from 'node:crypto';
import type { Clock } from '../domain/clock';
import type {
  CrossCrewBulletin,
  CrossCrewBulletinAggregate,
  CrossCrewBulletinKind,
  CrossCrewDeclarations,
} from '../domain/cross-crew';
import { PostboxError } from '../domain/errors';
import type { SharedRunRecord } from '../domain/shared';
import { territoryOverlap } from '../domain/territory';
import type { CrewRun } from '../domain/types';
import type { Store } from '../store/store';
import type { BusService } from './bus';

export const BULLETIN_MAX_ENTRIES = 32;
export const BULLETIN_MAX_BYTES = 16_384;

export interface CrossCrewMilestone {
  scopeId: string;
  sourceRunId: string;
  /** Durable caller-owned identity, e.g. plan revision or task ID/attempt/SHIP SHA. */
  milestoneId: string;
  kind: CrossCrewBulletinKind;
  summary: string;
  paths: string[];
  /** Additional effective declarations from before an amendment removed an intersection. */
  declarations?: Pick<CrossCrewDeclarations, 'territory' | 'contracts'>;
}

type BulletinRun = SharedRunRecord & CrossCrewDeclarations;
interface Participant {
  metadata: BulletinRun;
  run: CrewRun;
}

const kinds: readonly CrossCrewBulletinKind[] = [
  'peer_planned',
  'peer_shipped_task',
  'peer_contract_changed',
  'merge_conflict_detected',
  'peer_pr_merged',
  'peer_failed',
];
const unique = (values: readonly string[]) => [...new Set(values)];
const bytes = (value: CrossCrewBulletinAggregate) =>
  Buffer.byteLength(JSON.stringify(value), 'utf8');

function valid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new PostboxError('BAD_REQUEST', message);
}

function aggregate(entries: CrossCrewBulletin[], updatedAt: string): CrossCrewBulletinAggregate {
  return {
    entries,
    summary: unique(entries.map((entry) => entry.summary)).join('\n'),
    paths: unique(entries.flatMap((entry) => entry.paths)).sort(),
    updatedAt,
  };
}

/** Automatic awareness must not reject an accepted transition because its plan is large. */
function boundPayload(bulletin: CrossCrewBulletin): CrossCrewBulletin {
  const fits = (value: CrossCrewBulletin) =>
    bytes(aggregate([value], value.createdAt)) <= BULLETIN_MAX_BYTES;
  if (fits(bulletin)) return bulletin;

  let summary = bulletin.summary;
  const candidate = (count: number): CrossCrewBulletin => ({
    ...bulletin,
    summary:
      summary +
      (count < bulletin.paths.length
        ? `\n${bulletin.paths.length - count} paths omitted; consult the peer declarations.`
        : ''),
    paths: bulletin.paths.slice(0, count),
  });
  // Native producers use short summaries; retain the event kind even for legacy
  // metadata with an oversized title. No filename is ever partially retained.
  if (!fits(candidate(0))) {
    summary = `Peer milestone: ${bulletin.kind} (summary omitted)`;
    // The full list has no omission suffix, so check it before searching prefixes.
    const full = candidate(bulletin.paths.length);
    if (fits(full)) return full;
  }
  let low = 0;
  let high = bulletin.paths.length;
  while (low < high) {
    const count = Math.ceil((low + high) / 2);
    if (fits(candidate(count))) low = count;
    else high = count - 1;
  }
  return candidate(low);
}

function append(
  previous: CrossCrewBulletinAggregate | undefined,
  bulletin: CrossCrewBulletin,
): CrossCrewBulletinAggregate {
  valid(
    bytes(aggregate([bulletin], bulletin.createdAt)) <= BULLETIN_MAX_BYTES,
    `A bulletin aggregate must fit within ${BULLETIN_MAX_BYTES} bytes`,
  );
  const entries = [...(previous?.entries ?? []), bulletin].slice(-BULLETIN_MAX_ENTRIES);
  let result = aggregate(entries, bulletin.createdAt);
  // Whole-entry eviction preserves exact filenames and keeps the summaries and paths
  // consistent with the retained milestones. Individual strings are never clipped.
  while (bytes(result) > BULLETIN_MAX_BYTES) {
    entries.shift();
    result = aggregate(entries, bulletin.createdAt);
  }
  return result;
}

/**
 * Publishes coordinator-owned milestones under the caller's existing shared access.
 * Uses the complete native task and coordination ledgers, never the bounded blackboard.
 * Assignment scheduling and milestone observation belong to callers; publication only
 * records awareness and bus events, atomically, without touching active assignments.
 */
export class CrossCrewBulletins {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly bus: BusService,
    private readonly tenantId: string,
  ) {}

  /** Returns newly published bulletins; replayed target/milestone pairs are no-ops. */
  publish(
    input: CrossCrewMilestone,
    options: { boundPayload?: boolean } = {},
  ): CrossCrewBulletin[] {
    valid(
      [input.scopeId, input.sourceRunId, input.milestoneId, input.summary].every(
        (value) => typeof value === 'string' && value.trim().length > 0,
      ) &&
        kinds.includes(input.kind) &&
        Array.isArray(input.paths) &&
        input.paths.every((path) => typeof path === 'string' && path.length > 0),
      'Invalid cross-crew milestone',
    );
    return this.store.transaction(() => {
      const source = this.participant(
        input.scopeId,
        this.store.getSharedRun(this.tenantId, input.sourceRunId),
      );
      if (!source || source.run.id !== input.sourceRunId)
        throw new PostboxError('CONFLICT', 'Cross-crew source is unavailable in this scope');

      const pacts = this.store.listCrossCrewPacts(this.tenantId, input.scopeId);
      const dependencies = this.store.listCrossCrewDependencies(this.tenantId, input.scopeId);
      const currentDeclarations = this.declarations(source);
      const sourceDeclarations = {
        territory: unique([
          ...currentDeclarations.territory,
          ...(input.declarations?.territory ?? []),
        ]),
        contracts: unique([
          ...currentDeclarations.contracts,
          ...(input.declarations?.contracts ?? []),
        ]),
      };
      const published: CrossCrewBulletin[] = [];
      const connects = (first: string, second: string, target: string) =>
        (first === input.sourceRunId && second === target) ||
        (second === input.sourceRunId && first === target);

      for (const metadata of this.store.listSharedRuns(this.tenantId)) {
        // Check both native and metadata boundaries before inspecting relevance.
        const target = this.participant(input.scopeId, metadata);
        if (
          !target ||
          target.run.id === input.sourceRunId ||
          target.metadata.reconciliation?.blocked ||
          !['planning', 'executing', 'reviewing', 'paused'].includes(target.run.state)
        )
          continue;

        const related =
          pacts.some(
            (pact) =>
              pact.tenantId === this.tenantId &&
              pact.scopeId === input.scopeId &&
              ['proposed', 'countered', 'accepted'].includes(pact.state) &&
              connects(pact.proposerRunId, pact.targetRunId, target.run.id),
          ) ||
          dependencies.some(
            (dependency) =>
              dependency.tenantId === this.tenantId &&
              dependency.scopeId === input.scopeId &&
              // Satisfied and upstream_failed dependencies still require peer recovery
              // and merge coordination; only cancellation removes the relationship.
              ['waiting', 'satisfied', 'upstream_failed'].includes(dependency.state) &&
              connects(dependency.upstreamRunId, dependency.dependentRunId, target.run.id),
          );
        if (!related) {
          const targetDeclarations = this.declarations(target);
          if (
            !sourceDeclarations.contracts.some((contract) =>
              targetDeclarations.contracts.includes(contract),
            ) &&
            territoryOverlap(sourceDeclarations.territory, targetDeclarations.territory).length ===
              0
          )
            continue;
        }

        const bulletin = this.publishTo(source, target, input, options.boundPayload);
        if (bulletin) published.push(bulletin);
      }
      return published;
    });
  }

  /** A verified conflict addresses both participants even after a SHIP completes a run. */
  publishConflict(input: {
    scopeId: string;
    firstRunId: string;
    secondRunId: string;
    milestoneId: string;
    paths: string[];
  }): CrossCrewBulletin[] {
    return this.store.transaction(() => {
      const first = this.participant(
        input.scopeId,
        this.store.getSharedRun(this.tenantId, input.firstRunId),
      );
      const second = this.participant(
        input.scopeId,
        this.store.getSharedRun(this.tenantId, input.secondRunId),
      );
      if (!first || !second || first.run.id === second.run.id)
        throw new PostboxError('CONFLICT', 'Cross-crew conflict participants are unavailable');
      const result: CrossCrewBulletin[] = [];
      for (const [source, target] of [
        [first, second],
        [second, first],
      ] as const) {
        const bulletin = this.publishTo(
          source,
          target,
          {
            scopeId: input.scopeId,
            sourceRunId: source.run.id,
            milestoneId: input.milestoneId,
            kind: 'merge_conflict_detected',
            summary: 'Merge conflict detected with a peer run',
            paths: input.paths,
          },
          true,
        );
        if (bulletin) result.push(bulletin);
      }
      return result;
    });
  }

  private publishTo(
    source: Participant,
    target: Participant,
    input: CrossCrewMilestone,
    bounded = false,
  ): CrossCrewBulletin | undefined {
    const bulletinId = `cross-crew-bulletin-${createHash('sha256')
      .update(
        JSON.stringify([
          this.tenantId,
          input.scopeId,
          input.sourceRunId,
          target.run.id,
          input.kind,
          input.milestoneId,
        ]),
      )
      .digest('hex')}`;
    // The bus ledger outlives the bounded aggregate, including after reload or ack.
    if (this.store.getMessageByIdempotencyKey(this.tenantId, bulletinId)) return undefined;
    let bulletin: CrossCrewBulletin = {
      bulletinId,
      scopeId: input.scopeId,
      sourceRunId: input.sourceRunId,
      targetRunId: target.run.id,
      kind: input.kind,
      summary: input.summary,
      paths: unique(input.paths).sort(),
      createdAt: this.clock.now().toISOString(),
    };
    if (bounded) bulletin = boundPayload(bulletin);
    const sender = source.metadata.coordination?.coordinatorActorId;
    const recipient = target.metadata.coordination?.coordinatorActorId;
    if (!sender || !recipient)
      throw new PostboxError('CONFLICT', 'Cross-crew planner mailbox is unavailable');
    this.store.putSharedRun({
      ...target.metadata,
      bulletins: append(target.metadata.bulletins, bulletin),
      pendingBulletins: [
        ...(target.metadata.pendingBulletins ?? target.metadata.bulletins?.entries ?? []),
        bulletin,
      ],
    });
    this.bus.send(
      { tenantId: this.tenantId, actorId: sender },
      {
        destKind: 'actor',
        dest: recipient,
        body: bulletin,
        type: 'event',
        idempotencyKey: bulletinId,
      },
    );
    return bulletin;
  }

  private participant(scopeId: string, metadata: BulletinRun | undefined): Participant | undefined {
    if (!metadata || metadata.tenantId !== this.tenantId || metadata.scopeId !== scopeId)
      return undefined;
    const run = this.store.getCrewRun(this.tenantId, metadata.runId);
    if (!run || run.tenantId !== this.tenantId || run.id !== metadata.runId) return undefined;
    return { metadata, run };
  }

  private declarations({ metadata, run }: Participant) {
    const tasks = this.store
      .listTasks(run.id)
      .filter((task) => task.tenantId === this.tenantId && task.crewRunId === run.id);
    const fallback = {
      territory: metadata.territory ?? run.territory ?? [],
      contracts: metadata.contracts ?? [],
    };
    const declarations = tasks.length
      ? tasks.map((task) => {
          const label = metadata.taskLabels[task.id] as CrossCrewDeclarations | undefined;
          return {
            territory: label?.territory ?? fallback.territory,
            contracts: label?.contracts ?? fallback.contracts,
          };
        })
      : [fallback];
    return {
      territory: unique(declarations.flatMap((entry) => entry.territory)),
      contracts: unique(declarations.flatMap((entry) => entry.contracts)),
    };
  }
}
