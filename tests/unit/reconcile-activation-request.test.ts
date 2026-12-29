import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { SharedReconciler } from '../../src/services/shared-reconcile';
import { MemoryStore } from '../../src/store/memory';

const tenantId = 'shared:activation-request';
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

async function fixture() {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'reconcile-activation-'));
  const token = 'activation-automation';
  const automationCredentialFile = join(root, 'automation.token');
  await writeFile(automationCredentialFile, token, { mode: 0o600 });
  const store = new MemoryStore();
  const clock = new FakeClock();
  const credential: SharedCredential = {
    id: 'automation',
    audience: 'shared-v1',
    tokenHash: createHash('sha256').update(token).digest('hex'),
    userId: 'automation',
    poolId: null,
    scopeIds: [],
    permissions: ['watch', 'reconcile'],
    repositories: [],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 1,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const github = {
    verifyRepository: vi.fn(async (scope: SharedScopeRecord) => scope),
    scanEligibleIssues: vi.fn(async (_scope: SharedScopeRecord) => ({ issues: [] })),
  };
  const config: SharedConfiguration = {
    collaborationId: 'activation-request',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [credential],
    automationCredentialFile,
    discoveryScanIntervalMs: 60_000,
    verifyRepository: async (identity) => identity,
    github: github as unknown as NonNullable<SharedConfiguration['github']>,
  };
  const observe = vi.fn();
  const reconciler = new SharedReconciler(store, clock, config, {
    observe,
    authorize(bearer, scopeId) {
      expect(bearer).toBe(token);
      return { credential, scope: store.getSharedScope(tenantId, scopeId)! };
    },
    async admit() {
      throw new Error('unexpected admission');
    },
    async project() {
      throw new Error('unexpected projection');
    },
  });
  cleanups.push(async () => {
    await reconciler.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const addScope = (scopeId: string, enabled = true) => {
    const now = clock.now().toISOString();
    const scope: SharedScopeRecord = {
      tenantId,
      scopeId,
      revision: 1,
      integrationId: 'integration',
      installationId: '10',
      repositoryId: scopeId === 'seed' ? '20' : '21',
      owner: 'owner',
      repository: scopeId,
      eligibleLabel: 'ready',
      allowedPoolIds: ['pool'],
      plannerPoolIds: ['pool'],
      requiredChecks: ['test'],
      maxConcurrent: 1,
      enabled,
      acceptedDesignReceiptId: 'design',
      createdAt: now,
      updatedAt: now,
    };
    store.putSharedScope(scope);
    return scope;
  };
  return { store, clock, config, reconciler, github, observe, addScope };
}

describe('post-commit reconciliation requests', () => {
  it('coalesces a burst into one deferred bounded pass on an active coordinator', async () => {
    const h = await fixture();
    h.addScope('seed');
    h.reconciler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
    h.clock.advanceMs(1000);
    h.addScope('onboarded');
    h.observe.mockClear();
    for (let index = 0; index < 100; index++) h.reconciler.request('integration');
    expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.github.scanEligibleIssues.mock.calls.map(([scope]) => scope.scopeId)).toEqual([
      'seed',
      'onboarded',
    ]);
    expect(h.observe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('retains a one-shot request across an existing GitHub backoff without moving its deadline', async () => {
    const h = await fixture();
    h.addScope('onboarded');
    const deadline = new Date(h.clock.now().getTime() + 5000).toISOString();
    h.store.putSharedReconcileLease({
      tenantId,
      integrationId: 'integration',
      holder: 'previous-leader',
      generation: 4,
      expiresAt: h.clock.now().toISOString(),
      nextAttemptAt: deadline,
      lastError: 'RATE_LIMITED',
      retries: 3,
    });
    h.reconciler.request('integration');
    await vi.advanceTimersByTimeAsync(0);
    for (let second = 0; second < 4; second++) {
      h.clock.advanceMs(1000);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(h.github.scanEligibleIssues).not.toHaveBeenCalled();
    expect(h.store.getSharedReconcileLease(tenantId, 'integration')).toMatchObject({
      generation: 4,
      nextAttemptAt: deadline,
      lastError: 'RATE_LIMITED',
      retries: 3,
    });
    h.clock.advanceMs(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
    expect(
      h.store.getSharedReconcileLease(tenantId, 'integration')?.watch?.onboarded,
    ).toMatchObject({ scanComplete: true, scopeRevision: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps requests arriving during a running pass without starting a concurrent pass', async () => {
    const h = await fixture();
    h.addScope('seed');
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.github.scanEligibleIssues.mockImplementationOnce(async () => {
      await blocked;
      return { issues: [] };
    });
    try {
      h.reconciler.request('integration');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
      h.addScope('onboarded');
      for (let index = 0; index < 25; index++) h.reconciler.request('integration');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.observe).toHaveBeenCalledTimes(1);
      expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(0);
      h.clock.advanceMs(1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(h.github.scanEligibleIssues.mock.calls.map(([scope]) => scope.scopeId)).toEqual([
        'seed',
        'onboarded',
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
    }
  });

  it('does not steal an unexpired integration lease when a scope requests activation', async () => {
    const h = await fixture();
    h.addScope('onboarded');
    h.store.putSharedReconcileLease({
      tenantId,
      integrationId: 'integration',
      holder: 'other-leader',
      generation: 7,
      expiresAt: new Date(h.clock.now().getTime() + 2000).toISOString(),
      retries: 0,
    });
    h.reconciler.request('integration');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.github.scanEligibleIssues).not.toHaveBeenCalled();
    expect(h.store.getSharedReconcileLease(tenantId, 'integration')).toMatchObject({
      holder: 'other-leader',
      generation: 7,
    });
    h.clock.advanceMs(2000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
    expect(h.store.getSharedReconcileLease(tenantId, 'integration')?.generation).toBeGreaterThan(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs one requested pass without starting continuous polling', async () => {
    const h = await fixture();
    h.addScope('onboarded');
    h.reconciler.request('integration');
    expect(h.github.scanEligibleIssues).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    h.clock.advanceMs(120_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.observe).toHaveBeenCalledTimes(1);
  });

  it('retains a request after an observer failure without an immediate retry loop', async () => {
    const h = await fixture();
    h.addScope('onboarded');
    h.observe.mockImplementationOnce(() => {
      throw new Error('temporary observer failure');
    });
    h.reconciler.request('integration');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.observe).toHaveBeenCalledTimes(1);
    expect(h.github.scanEligibleIssues).not.toHaveBeenCalled();
    h.clock.advanceMs(999);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.observe).toHaveBeenCalledTimes(1);
    expect(h.github.scanEligibleIssues).not.toHaveBeenCalled();
    h.clock.advanceMs(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.observe).toHaveBeenCalledTimes(2);
    expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares an in-flight scheduled pass with direct runOnce callers', async () => {
    const h = await fixture();
    h.addScope('onboarded');
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.github.scanEligibleIssues.mockImplementationOnce(async () => {
      await blocked;
      return { issues: [] };
    });
    try {
      h.reconciler.request('integration');
      await vi.advanceTimersByTimeAsync(0);
      const first = h.reconciler.runOnce();
      const second = h.reconciler.runOnce();
      expect(second).toBe(first);
      expect(h.observe).toHaveBeenCalledTimes(1);
      expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
      release();
      await Promise.all([first, second]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
    }
  });

  it('fences a stopped in-flight pass before it can persist its discovery result', async () => {
    const h = await fixture();
    h.addScope('onboarded');
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.github.scanEligibleIssues.mockImplementationOnce(async () => {
      await blocked;
      return { issues: [] };
    });
    try {
      h.reconciler.request('integration');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
      const stopped = h.reconciler.stop();
      release();
      await stopped;
      expect(h.store.getSharedReconcileLease(tenantId, 'integration')?.watch).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
    }
  });

  it('limits a one-shot request to its integration', async () => {
    const h = await fixture();
    h.addScope('onboarded');
    const unrelated = h.addScope('unrelated');
    h.store.putSharedScope({ ...unrelated, integrationId: 'other-integration' });
    h.reconciler.request('integration');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.github.scanEligibleIssues.mock.calls.map(([scope]) => scope.scopeId)).toEqual([
      'onboarded',
    ]);
    expect(h.store.getSharedReconcileLease(tenantId, 'other-integration')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not revive a stopped pass when a new activation arrives before it drains', async () => {
    const h = await fixture();
    h.addScope('onboarded');
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.github.scanEligibleIssues.mockImplementationOnce(async () => {
      await blocked;
      return { issues: [] };
    });
    try {
      h.reconciler.request('integration');
      await vi.advanceTimersByTimeAsync(0);
      const stopped = h.reconciler.stop();
      h.reconciler.request('integration');
      release();
      await stopped;
      expect(h.store.getSharedReconcileLease(tenantId, 'integration')?.watch).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
    }
  });

  it('cancels a queued request on stop and can activate again later', async () => {
    const h = await fixture();
    h.addScope('onboarded');
    h.reconciler.request('integration');
    await h.reconciler.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.github.scanEligibleIssues).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    h.reconciler.request('integration');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.github.scanEligibleIssues).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not queue work without configured automation credentials or an enabled scope', async () => {
    const h = await fixture();
    h.addScope('onboarded', false);
    h.reconciler.request('integration');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.github.scanEligibleIssues).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    h.addScope('enabled');
    delete h.config.automationCredentialFile;
    h.reconciler.request('integration');
    expect(vi.getTimerCount()).toBe(0);
  });
});
