import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedDefinition } from '../../src/contracts/shared';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewBulletin, CrossCrewBulletinAggregate } from '../../src/domain/cross-crew';
import { BusService } from '../../src/services/bus';
import {
  BULLETIN_MAX_BYTES,
  type CrossCrewMilestone,
} from '../../src/services/cross-crew-bulletins';
import { SharedMilestones } from '../../src/services/shared/shared-milestones';
import { WakeupRegistry } from '../../src/services/wakeup';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { now, scopeId, seedRun, tenantId } from '../helpers/cross-crew-bulletins';

const automaticKinds = [
  'peer_planned',
  'peer_contract_changed',
  'peer_shipped_task',
  'peer_pr_merged',
  'peer_failed',
] as const;
const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const singleAggregate = (bulletin: CrossCrewBulletin): CrossCrewBulletinAggregate => ({
  entries: [bulletin],
  summary: bulletin.summary,
  paths: bulletin.paths,
  updatedAt: bulletin.createdAt,
});

describe.each(['memory', 'sqlite'] as const)('%s automatic milestone payloads', (adapter) => {
  let directory: string;
  let store: Store;
  let clock: FakeClock;
  let milestones: SharedMilestones;

  function connect() {
    const bus = new BusService(store, clock, new WakeupRegistry(), 65_536);
    milestones = new SharedMilestones(store, clock, bus, tenantId, {
      sweepTimeouts: vi.fn(),
      observeLeases: vi.fn(),
      sweepRecovery: vi.fn(),
      failDependencies: vi.fn(() => false),
      notify: vi.fn(),
    });
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'postbox-milestone-payload-'));
    store = adapter === 'memory' ? new MemoryStore() : new SqliteStore(join(directory, 'db'));
    clock = new FakeClock(new Date(now));
    connect();
  });

  afterEach(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const metadata = (runId: string) => store.getSharedRun(tenantId, runId)!;
  const inbox = (runId: string) =>
    store.listPendingInbox(tenantId, metadata(runId).coordination!.coordinatorActorId, 100);
  const input = (overrides: Partial<CrossCrewMilestone> = {}): CrossCrewMilestone => ({
    scopeId,
    sourceRunId: 'source',
    milestoneId: 'transition:1',
    kind: 'peer_planned',
    summary: 'Peer plan accepted',
    paths: ['src/common/api.ts'],
    ...overrides,
  });

  function expectConsistentPublication(runId: string) {
    const target = metadata(runId);
    const aggregate = target.bulletins!;
    expect(aggregate.entries).toHaveLength(1);
    expect(serializedBytes(aggregate)).toBeLessThanOrEqual(BULLETIN_MAX_BYTES);
    expect(Value.Check(sharedDefinition('CrossCrewBulletinAggregate'), aggregate)).toBe(true);
    const bulletin = aggregate.entries[0]!;
    expect(aggregate).toEqual(singleAggregate(bulletin));
    expect(target.pendingBulletins).toEqual([bulletin]);
    expect(inbox(runId).map((entry) => entry.message.body)).toEqual([bulletin]);
    return bulletin;
  }

  it.each(automaticKinds)(
    'bounds %s while routing by full declarations and retaining replay identity',
    (kind) => {
      const paths = Array.from(
        { length: 100 },
        (_, index) => `src/${String(index).padStart(3, '0')}-${'路径🛠"'.repeat(24)}.ts`,
      );
      const source = seedRun(store, 'source', { territory: paths, contracts: ['API'] });
      const sourceRun = store.getCrewRun(tenantId, 'source');
      seedRun(store, 'early-peer', { territory: [paths[0]!] });
      seedRun(store, 'late-peer', { territory: [paths.at(-1)!] });
      seedRun(store, 'contract-peer', { territory: ['src/contract'], contracts: ['API'] });
      seedRun(store, 'unrelated', { territory: ['src/unrelated'] });
      seedRun(store, 'foreign-scope', { scopeId: 'elsewhere', territory: paths });
      seedRun(store, 'foreign-tenant', { tenantId: 'shared:foreign', territory: paths });
      const milestone = input({ kind, paths: [...paths].reverse().concat(paths[0]!) });
      const originalInput = structuredClone(milestone);
      milestones.publish(milestone);

      const recipients = ['early-peer', 'late-peer', 'contract-peer'];
      const beforeReplay = recipients.map((runId) => {
        const bulletin = expectConsistentPublication(runId);
        expect(bulletin).toMatchObject({ kind, sourceRunId: 'source', targetRunId: runId });
        expect(bulletin.paths.length).toBeGreaterThan(0);
        expect(bulletin.paths.length).toBeLessThan(paths.length);
        expect(bulletin.paths).toEqual(paths.slice(0, bulletin.paths.length));
        expect(bulletin.paths).not.toContain(paths.at(-1));
        expect(bulletin.summary).toContain(
          `${paths.length - bulletin.paths.length} paths omitted; consult the peer declarations.`,
        );
        return structuredClone(metadata(runId));
      });
      expect(milestone).toEqual(originalInput);
      expect(metadata('source')).toEqual(source);
      expect(store.getCrewRun(tenantId, 'source')).toEqual(sourceRun);
      expect(metadata('unrelated').bulletins).toBeUndefined();
      expect(metadata('foreign-scope').bulletins).toBeUndefined();
      expect(store.getSharedRun('shared:foreign', 'foreign-tenant')!.bulletins).toBeUndefined();

      if (adapter === 'sqlite') {
        store.close();
        store = new SqliteStore(join(directory, 'db'));
      }
      connect();
      clock.advanceMs(1000);
      milestones.publish({ ...milestone, paths, summary: 'Replayed with changed prose' });
      milestones.publish({ ...milestone, paths: ['src/different.ts'], summary: 'Changed payload' });
      expect(recipients.map((runId) => metadata(runId))).toEqual(beforeReplay);
      for (const runId of recipients) expect(inbox(runId)).toHaveLength(1);
      expect(metadata('source')).toEqual(source);
    },
  );

  it('retains the exact byte limit and bounds the first overflowing recipient envelope', () => {
    seedRun(store, 'source');
    seedRun(store, 'probe');
    milestones.publish(input({ milestoneId: 'probe' }));
    const template = metadata('probe').bulletins!.entries[0]!;
    const summary = 'Boundary "路径🛠"\nready';
    const prefix = 'src/common/路径🛠"line\t';
    let targetRunId = 'exact';
    const prospective = (path: string, target = targetRunId) =>
      singleAggregate({ ...template, summary, paths: [path], targetRunId: target });
    // Each path occurs twice; adjust the recipient length to make the remaining
    // byte budget even, then fill it with ASCII without estimating JSON escaping.
    if ((BULLETIN_MAX_BYTES - serializedBytes(prospective(prefix))) % 2 !== 0) targetRunId += 'x';
    const padding = (BULLETIN_MAX_BYTES - serializedBytes(prospective(prefix))) / 2;
    expect(padding).toBeGreaterThan(0);
    const path = prefix + 'x'.repeat(padding);
    const overflowTarget = targetRunId + 'x';
    expect(serializedBytes(prospective(path))).toBe(BULLETIN_MAX_BYTES);
    expect(serializedBytes(prospective(path, overflowTarget))).toBe(BULLETIN_MAX_BYTES + 1);
    seedRun(store, targetRunId);
    seedRun(store, overflowTarget);

    milestones.publish(input({ milestoneId: 'boundary', summary, paths: [path] }));

    const exact = expectConsistentPublication(targetRunId);
    expect(exact.summary).toBe(summary);
    expect(exact.paths).toEqual([path]);
    expect(serializedBytes(metadata(targetRunId).bulletins)).toBe(BULLETIN_MAX_BYTES);
    const overflow = expectConsistentPublication(overflowTarget);
    expect(overflow.paths).toEqual([]);
    expect(overflow.summary).toBe(summary + '\n1 paths omitted; consult the peer declarations.');
  });

  it('omits a single oversized path without changing its routing declaration', () => {
    const path = `src/${'路径🛠"'.repeat(BULLETIN_MAX_BYTES)}.ts`;
    const source = seedRun(store, 'source', { territory: [path] });
    seedRun(store, 'target', { territory: [path] });
    milestones.publish(input({ paths: [path] }));
    const bulletin = expectConsistentPublication('target');
    expect(bulletin.paths).toEqual([]);
    expect(bulletin.summary).toContain('1 paths omitted; consult the peer declarations.');
    expect(metadata('source')).toEqual(source);
  });

  it('preserves the milestone kind when a legacy summary alone exceeds the budget', () => {
    seedRun(store, 'source');
    seedRun(store, 'target');
    milestones.publish(
      input({ kind: 'peer_shipped_task', summary: '🛠"'.repeat(BULLETIN_MAX_BYTES), paths: [] }),
    );
    const bulletin = expectConsistentPublication('target');
    expect(bulletin).toMatchObject({ kind: 'peer_shipped_task', paths: [] });
    expect(bulletin.summary).toContain('peer_shipped_task');
    expect(bulletin.summary).toContain('summary omitted');
  });

  it('routes removed amendment intersections even when those paths are omitted from awareness', () => {
    const oldPaths = Array.from(
      { length: 100 },
      (_, index) => `old/${String(index).padStart(3, '0')}-${'旧路径'.repeat(80)}`,
    );
    const source = seedRun(store, 'source', { territory: ['src/current'], contracts: ['Current'] });
    seedRun(store, 'removed-path', { territory: [oldPaths.at(-1)!] });
    seedRun(store, 'removed-contract', { territory: ['src/other'], contracts: ['Removed'] });
    const milestone = input({
      kind: 'peer_contract_changed',
      paths: [...oldPaths, 'src/current'],
      declarations: { territory: oldPaths, contracts: ['Removed'] },
    });
    const originalInput = structuredClone(milestone);
    milestones.publish(milestone);
    for (const runId of ['removed-path', 'removed-contract']) {
      const bulletin = expectConsistentPublication(runId);
      expect(bulletin.kind).toBe('peer_contract_changed');
      expect(bulletin.paths).not.toContain(oldPaths.at(-1));
      expect(bulletin.summary).toContain('paths omitted');
    }
    expect(metadata('source')).toEqual(source);
    expect(milestone).toEqual(originalInput);
  });
});
