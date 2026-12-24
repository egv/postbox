import { describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedGrantRecord,
  SharedReadinessCheckHistory,
  SharedScopeRecord,
  SharedSessionRecord,
  SharedVerificationReadinessOffer,
} from '../../src/domain/shared';
import {
  MAX_READINESS_CLOCK_SKEW_MS,
  MAX_READINESS_TTL_MS,
} from '../../src/domain/verification-eligibility';
import {
  SharedPlacement,
  advanceReadinessHistory,
  fenceReadinessHistory,
  mergeReadinessBoundaryAtMs,
  mergeReadinessHistories,
} from '../../src/services/shared/shared-placement';

const tenantId = 'shared:test';
const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const capabilities = ['linux', 'native'];
const offer = (
  patch: Partial<SharedVerificationReadinessOffer> = {},
): SharedVerificationReadinessOffer => ({
  scopeId: 'scope',
  checkId: 'test',
  profileVersion: '1',
  profileDigest: 'a'.repeat(64),
  inputsDigest: 'b'.repeat(64),
  requiredCapabilities: [...capabilities],
  probedAt: iso(nowMs - 1_000),
  expiresAt: iso(nowMs + 60_000),
  probeDigest: 'c'.repeat(64),
  ...patch,
});

function fixture() {
  const credential: SharedCredential = {
    id: 'credential',
    audience: 'shared-v1',
    tokenHash: 'token-hash',
    userId: 'user',
    poolId: 'pool',
    scopeIds: ['scope'],
    permissions: ['contribute'],
    repositories: [{ installationId: '1', repositoryId: '2' }],
    roles: ['worker'],
    capabilities: [...capabilities],
    workspaces: [],
    maxConcurrent: 1,
    expiresAt: iso(nowMs + 60_000),
    revokedAt: null,
  };
  const grant: SharedGrantRecord = {
    tenantId,
    scopeId: 'scope',
    poolId: 'pool',
    ownerUserId: 'user',
    roles: ['worker'],
    capabilities: [...capabilities],
    workspaces: [],
    maxConcurrent: 1,
    enabled: true,
    revision: 1,
    createdAt: iso(nowMs),
    updatedAt: iso(nowMs),
  };
  const pin = {
    profileVersion: '1',
    profileDigest: 'a'.repeat(64),
    inputsDigest: 'b'.repeat(64),
    requiredCapabilities: [...capabilities],
  };
  const scope: SharedScopeRecord = {
    tenantId,
    scopeId: 'scope',
    installationId: '1',
    repositoryId: '2',
    owner: 'owner',
    repository: 'repository',
    integrationId: 'integration',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool'],
    plannerPoolIds: [],
    requiredChecks: [],
    maxConcurrent: 1,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: iso(nowMs),
    updatedAt: iso(nowMs),
    verificationPolicy: { rules: [], checks: { test: pin, lint: pin } },
  };
  const config: SharedConfiguration = {
    collaborationId: 'test',
    keyId: 'key',
    replayKey: new Uint8Array(32),
    credentials: [credential],
    verifyRepository: async (repository) => repository,
  };
  const unused = () => {
    throw new Error('readiness validation must not call orchestration');
  };
  const placement = new SharedPlacement(
    {
      getCrewRun: vi.fn(() => undefined),
      listSharedSessions: vi.fn(() => []),
      listTasks: vi.fn(() => []),
      getTask: vi.fn(() => undefined),
    },
    new FakeClock(new Date(nowMs)),
    config,
    tenantId,
    {
      repositoryPaths: () => new Map(),
      repositoryConfigReader: unused,
      currentSession: unused,
      grant: unused,
      held: unused,
      leaseExpired: unused,
      questionBlocks: unused,
      prerequisites: unused,
      accepted: unused,
      outcomeFor: unused,
      workspaceKey: unused,
      independentQa: unused,
      waitingCandidateBaseContext: unused,
    },
  );
  const validate = (
    offers: SharedVerificationReadinessOffer[] | undefined,
    history?: Record<string, SharedReadinessCheckHistory>,
    boundary?: number,
    context: { kind: 'register' | 'heartbeat'; sessionId?: string; generation: number } = {
      kind: 'register',
      generation: 1,
    },
    atMs = nowMs,
    sessionCapabilities = capabilities,
  ) =>
    placement.validateReadinessOffers(
      credential,
      grant,
      scope,
      sessionCapabilities,
      offers,
      history,
      boundary,
      context,
      atMs,
    );
  return { placement, credential, grant, scope, validate };
}

const session = (patch: Partial<SharedSessionRecord>): SharedSessionRecord => ({
  tenantId,
  scopeId: 'scope',
  actorId: 'actor',
  sessionId: 'session',
  credentialId: 'credential',
  userId: 'user',
  poolId: 'pool',
  hostId: 'host',
  agentId: 'agent',
  bootId: 'boot',
  generation: 1,
  roles: ['worker'],
  capabilities: [...capabilities],
  workspaceIds: [],
  maxConcurrent: 1,
  runnerType: 'cli',
  provider: 'test',
  expiresAt: iso(nowMs + 60_000),
  status: 'active',
  activity: 'idle',
  createdAt: iso(nowMs),
  updatedAt: iso(nowMs),
  ...patch,
});

describe('SharedPlacement readiness offer validation', () => {
  it('preserves absent and empty snapshots and normalizes check and capability order', () => {
    const { validate } = fixture();
    expect(validate(undefined)).toBeUndefined();
    expect(validate([])).toEqual([]);
    const raw = offer({ requiredCapabilities: ['native', 'linux', 'linux'] });
    const normalized = validate([raw, offer({ checkId: 'lint' })]);
    expect(normalized?.map((entry) => entry.checkId)).toEqual(['lint', 'test']);
    expect(normalized?.[1]?.requiredCapabilities).toEqual(['linux', 'native']);
    expect(raw.requiredCapabilities).toEqual(['native', 'linux', 'linux']);
    expect(() => validate([offer(), offer()])).toThrowError(/duplicate readiness/);
  });

  it.each([
    ['expired', { expiresAt: iso(nowMs) }],
    ['future probe', { probedAt: iso(nowMs + MAX_READINESS_CLOCK_SKEW_MS + 1) }],
    ['excessive TTL', { expiresAt: iso(nowMs - 1_000 + MAX_READINESS_TTL_MS + 1) }],
    ['reversed timestamps', { expiresAt: iso(nowMs - 2_000) }],
    ['non-ISO timestamp', { probedAt: '2026-12-24' }],
  ])('rejects %s offers', (_name, patch) => {
    expect(() => fixture().validate([offer(patch)])).toThrowError(
      expect.objectContaining({ code: 'BAD_REQUEST' }),
    );
  });

  it.each(['session', 'grant', 'credential'] as const)(
    'requires capabilities in the %s authority',
    (authority) => {
      const { validate, grant, credential } = fixture();
      if (authority === 'grant') grant.capabilities = ['linux'];
      if (authority === 'credential') credential.capabilities = ['linux'];
      expect(() =>
        validate(
          [offer()],
          undefined,
          undefined,
          undefined,
          nowMs,
          authority === 'session' ? ['linux'] : capabilities,
        ),
      ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
    },
  );

  it.each([
    ['foreign scope', { scopeId: 'another-scope' }],
    ['unknown check', { checkId: 'unknown' }],
    ['profile version', { profileVersion: '2' }],
    ['profile digest', { profileDigest: 'd'.repeat(64) }],
    ['inputs digest', { inputsDigest: 'd'.repeat(64) }],
    ['capability pin', { requiredCapabilities: ['linux'] }],
    ['reserved capability', { requiredCapabilities: ['qa'] }],
  ])('rejects offers outside the approved %s', (_name, patch) => {
    expect(() => fixture().validate([offer(patch)])).toThrowError(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
  });

  it('accepts an identical heartbeat keepalive but rejects changed payload or generation replay', () => {
    const { validate } = fixture();
    const accepted = validate([offer()])!;
    const history = advanceReadinessHistory(undefined, accepted, 'session', 1, nowMs, 'register');
    const context = { kind: 'heartbeat' as const, sessionId: 'session', generation: 1 };
    expect(validate(accepted, history, nowMs, context)).toEqual(accepted);
    const next = advanceReadinessHistory(history, accepted, 'session', 1, nowMs + 1, 'heartbeat');
    expect(next).toEqual(history);
    expect(next?.test?.seenProbeDigests).not.toBe(history?.test?.seenProbeDigests);
    expect(() =>
      validate([offer({ expiresAt: iso(nowMs + 70_000) })], history, undefined, context),
    ).toThrowError(/changed payload/);
    expect(() =>
      validate(accepted, history, undefined, { ...context, generation: 2 }),
    ).toThrowError(/already used or withdrawn/);
    expect(() =>
      validate(accepted, history, undefined, { kind: 'register', generation: 2 }),
    ).toThrowError(/already used or withdrawn/);
  });

  it('withdraws omitted offers and requires a fresh probe after withdrawal and snapshot boundary', () => {
    const { validate } = fixture();
    const history = advanceReadinessHistory(undefined, [offer()], 'session', 1, nowMs, 'register');
    const withdrawn = advanceReadinessHistory(history, [], 'session', 1, nowMs, 'heartbeat');
    expect(withdrawn?.test).toEqual({
      lastProbedAtMs: nowMs - 1_000,
      withdrawnAtMs: nowMs,
      seenProbeDigests: [offer().probeDigest],
    });
    const context = { kind: 'heartbeat' as const, sessionId: 'session', generation: 1 };
    expect(() => validate([offer()], withdrawn, undefined, context)).toThrowError(
      /already used or withdrawn/,
    );
    const newDigest = 'd'.repeat(64);
    expect(() =>
      validate(
        [offer({ probeDigest: newDigest, probedAt: iso(nowMs) })],
        withdrawn,
        undefined,
        context,
      ),
    ).toThrowError(/after withdrawal/);
    expect(() =>
      validate(
        [offer({ probeDigest: newDigest, probedAt: iso(nowMs) })],
        undefined,
        nowMs,
        context,
      ),
    ).toThrowError(/after the latest snapshot/);
    const fresh = offer({ probeDigest: newDigest, probedAt: iso(nowMs + 1) });
    expect(validate([fresh], withdrawn, nowMs, context, nowMs + 1)).toEqual([fresh]);
    const advanced = advanceReadinessHistory(
      withdrawn,
      [fresh],
      'session',
      1,
      nowMs + 1,
      'heartbeat',
    );
    expect(advanced?.test?.withdrawnAtMs).toBeUndefined();
    expect(advanced?.test?.seenProbeDigests).toEqual([offer().probeDigest, newDigest]);
    expect(history?.test?.activeProbeDigest).toBe(offer().probeDigest);
  });
});

describe('SharedPlacement readiness history helpers', () => {
  it('fences active history on restart while preserving existing later boundaries and replay digests', () => {
    const history = advanceReadinessHistory(undefined, [offer()], 'session', 1, nowMs, 'register')!;
    history.test!.withdrawnAtMs = nowMs + 10;
    const before = structuredClone(history);
    const fenced = fenceReadinessHistory(history, nowMs);
    expect(fenced?.test).toEqual({
      lastProbedAtMs: nowMs - 1_000,
      withdrawnAtMs: nowMs + 10,
      seenProbeDigests: [offer().probeDigest],
    });
    expect(history).toEqual(before);
    expect(fenced?.test?.seenProbeDigests).not.toBe(history.test?.seenProbeDigests);
    expect(fenceReadinessHistory(undefined, nowMs)).toBeUndefined();
    expect(fenceReadinessHistory({}, nowMs)).toBeUndefined();
    expect(
      advanceReadinessHistory(undefined, undefined, 'session', 1, nowMs, 'register'),
    ).toBeUndefined();
  });

  it('merges scope histories in generation order and retains the greatest probe and withdrawal times', () => {
    const first = session({
      generation: 1,
      readinessBoundaryAtMs: nowMs,
      readinessHistory: {
        test: {
          lastProbedAtMs: nowMs - 100,
          withdrawnAtMs: nowMs + 10,
          activeProbeDigest: 'first',
          activeSessionId: 'first-session',
          activeGeneration: 1,
          activeOfferFingerprint: 'first-offer',
          seenProbeDigests: ['first', 'overlap'],
        },
      },
    });
    const second = session({
      generation: 2,
      readinessBoundaryAtMs: nowMs + 5,
      readinessHistory: {
        test: {
          lastProbedAtMs: nowMs - 200,
          withdrawnAtMs: nowMs,
          seenProbeDigests: ['overlap', 'second'],
        },
      },
    });
    const unrelated = session({
      scopeId: 'other',
      readinessBoundaryAtMs: nowMs + 100,
      readinessHistory: { test: { lastProbedAtMs: nowMs + 100, seenProbeDigests: ['foreign'] } },
    });
    const sessions = [second, unrelated, first];
    const before = structuredClone(sessions);
    expect(mergeReadinessBoundaryAtMs(sessions, 'scope')).toBe(nowMs + 5);
    expect(mergeReadinessHistories(sessions, 'scope')).toEqual({
      test: {
        lastProbedAtMs: nowMs - 100,
        withdrawnAtMs: nowMs + 10,
        seenProbeDigests: ['first', 'overlap', 'second'],
      },
    });
    expect(sessions).toEqual(before);
    expect(mergeReadinessHistories(sessions, 'absent')).toBeUndefined();
    expect(mergeReadinessBoundaryAtMs(sessions, 'absent')).toBeUndefined();
  });

  it('bounds replay history to the most recent 64 unique digests', () => {
    let history: Record<string, SharedReadinessCheckHistory> | undefined;
    for (let index = 0; index < 70; index += 1) {
      history = advanceReadinessHistory(
        history,
        [offer({ probeDigest: `probe-${index}`, probedAt: iso(nowMs + index) })],
        'session',
        1,
        nowMs + index,
        'heartbeat',
      );
    }
    expect(history?.test?.seenProbeDigests).toEqual(
      Array.from({ length: 64 }, (_, index) => `probe-${index + 6}`),
    );
    const merged = mergeReadinessHistories(
      [
        session({ readinessHistory: history }),
        session({
          generation: 2,
          readinessHistory: {
            test: { lastProbedAtMs: nowMs + 100, seenProbeDigests: ['probe-10', 'last'] },
          },
        }),
      ],
      'scope',
    );
    expect(merged?.test?.seenProbeDigests).toHaveLength(64);
    expect(merged?.test?.seenProbeDigests.slice(-2)).toEqual(['probe-10', 'last']);
    expect(new Set(merged?.test?.seenProbeDigests).size).toBe(64);
  });
});
