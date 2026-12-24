import { describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import type { VerificationStage } from '../../src/domain/placement-rules';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedConfiguration,
  type SharedCredential,
  type SharedGrantRecord,
  type SharedRunRecord,
  type SharedScopeRecord,
  type SharedSessionRecord,
  type SharedVerificationGrant,
  type SharedVerificationReadinessOffer,
} from '../../src/domain/shared';
import { SharedPlacement } from '../../src/services/shared/shared-placement';

const tenantId = 'shared:placement';
const now = '2026-12-24T12:00:00.000Z';
const future = '2026-12-24T13:00:00.000Z';
const profileDigest = 'a'.repeat(64);
const inputsDigest = 'b'.repeat(64);
const checkId = 'test';
const pin = { profileVersion: '1', profileDigest, inputsDigest, requiredCapabilities: ['test'] };

function offer(): SharedVerificationReadinessOffer {
  return {
    scopeId: 'scope',
    checkId,
    ...pin,
    requiredCapabilities: ['test'],
    probedAt: '2026-12-24T11:59:59.000Z',
    expiresAt: '2026-12-24T12:01:00.000Z',
    probeDigest: 'c'.repeat(64),
  };
}

function verificationGrant(): SharedVerificationGrant {
  return {
    enabled: true,
    stages: ['work', 'review', 'qa'],
    checkIds: [checkId],
    profileDigests: [profileDigest],
    allowBundleRead: true,
    allowBundleUpload: true,
  };
}

function harness() {
  const clock = new FakeClock(new Date(now));
  const scope: SharedScopeRecord = {
    tenantId,
    scopeId: 'scope',
    installationId: 'installation',
    repositoryId: 'repository',
    owner: 'owner',
    repository: 'repository',
    integrationId: 'integration',
    eligibleLabel: 'crew',
    allowedPoolIds: ['primary', 'verifier'],
    plannerPoolIds: [],
    requiredChecks: [],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const workspace = { id: 'workspace', repositoryId: 'repository', isolation: 'isolated' as const };
  const credential = (id: string): SharedCredential => ({
    id,
    audience: 'shared-v1',
    tokenHash: 'token-hash',
    userId: id,
    poolId: id,
    scopeIds: ['scope'],
    permissions: ['contribute'],
    repositories: [{ installationId: 'installation', repositoryId: 'repository' }],
    roles: id === 'primary' ? ['worker', 'reviewer', 'qa'] : [],
    capabilities: ['test'],
    workspaces: [{ ...workspace }],
    maxConcurrent: 1,
    expiresAt: future,
    revokedAt: null,
    verificationGrant: verificationGrant(),
  });
  const primaryCredential = credential('primary');
  const verifierCredential = credential('verifier');
  const grant = (authority: SharedCredential): SharedGrantRecord => ({
    tenantId,
    ownerUserId: authority.userId,
    scopeId: 'scope',
    poolId: authority.poolId!,
    roles: [...authority.roles],
    capabilities: [...authority.capabilities],
    workspaces: [{ ...workspace }],
    maxConcurrent: 1,
    enabled: true,
    verificationGrant: verificationGrant(),
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  const primaryGrant = grant(primaryCredential);
  const verifierGrant = grant(verifierCredential);
  const session = (authority: SharedCredential): SharedSessionRecord => ({
    tenantId,
    scopeId: 'scope',
    actorId: authority.id,
    sessionId: authority.id,
    credentialId: authority.id,
    userId: authority.userId,
    poolId: authority.poolId!,
    hostId: authority.id,
    agentId: authority.id,
    bootId: 'boot',
    generation: 1,
    roles: [...authority.roles],
    capabilities: [...authority.capabilities],
    workspaceIds: ['workspace'],
    maxConcurrent: 1,
    runnerType: 'cli',
    provider: 'test',
    expiresAt: future,
    status: 'active',
    activity: 'ready',
    protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
    readiness: authority.id === 'verifier' ? [offer()] : [],
    readinessBinding: { sessionId: authority.id, generation: 1 },
    createdAt: now,
    updatedAt: now,
  });
  const primary = session(primaryCredential);
  const verifier = session(verifierCredential);
  const sessions = [primary, verifier];
  const config: SharedConfiguration = {
    collaborationId: 'placement',
    keyId: 'key',
    replayKey: new Uint8Array(32),
    credentials: [primaryCredential, verifierCredential],
    verifyRepository: async (identity) => identity,
    approvedProfileManifests: [
      {
        checkId,
        ...pin,
        inputs: {},
        requiredCapabilities: ['test'],
        resourceBounds: {
          timeoutMs: 1000,
          memoryMb: 128,
          cpus: 1,
          pidsLimit: 16,
          maxOutputBytes: 1024,
        },
        isolation: {
          network: 'none',
          readOnlyInput: true,
          scratchMode: 'disposable_outside_checkout',
          noGitMetadata: true,
          noHostCredentials: true,
          sandboxBoundary: 'sandbox',
        },
        expectedEvidence: [],
        probeRef: 'probe',
        executorRef: 'executor',
      },
    ],
    verifierKeys: [
      {
        keyId: 'verifier-key',
        publicKey: 'unused-by-placement',
        tenantId,
        scopeId: 'scope',
        poolId: 'verifier',
        hostId: 'verifier',
        allowedProfileDigests: [profileDigest],
        allowedSandboxBoundaryIds: ['sandbox'],
        expiresAt: future,
        revokedAt: null,
      },
    ],
  };
  const metadata: SharedRunRecord = {
    tenantId,
    scopeId: 'scope',
    runId: 'run',
    parentIssueId: 'issue',
    planningAttempt: 0,
    planningState: 'planned',
    projectionState: 'confirmed',
    taskLabels: {},
    memberIdentities: [],
    effectiveVerificationPolicy: {
      policyVersion: '1',
      policyDigest: 'd'.repeat(64),
      rules: [],
      checks: { test: { ...pin, requiredCapabilities: ['test'] } },
      stageChecks: { work: ['test'], review: ['test'], qa: ['test'] },
    },
  };
  const currentSession = vi.fn(
    (authority: SharedCredential, scopeId: string, sessionId: string, generation: number) => {
      const current = sessions.find((entry) => entry.sessionId === sessionId);
      if (
        !current ||
        current.credentialId !== authority.id ||
        current.scopeId !== scopeId ||
        current.generation !== generation
      ) {
        throw new PostboxError('STALE_ASSIGNMENT', 'stale session');
      }
      return current;
    },
  );
  const placement = new SharedPlacement(
    {
      getCrewRun: vi.fn(),
      getTask: vi.fn(),
      listTasks: () => [],
      listSharedSessions: () => sessions,
    },
    clock,
    config,
    tenantId,
    {
      repositoryPaths: () => new Map(),
      repositoryConfigReader: () => ({ read: () => ({}) }),
      currentSession,
      grant: (authority) => {
        const current = authority.id === 'primary' ? primaryGrant : verifierGrant;
        if (!current.enabled) throw new PostboxError('FORBIDDEN', 'grant disabled');
        return current;
      },
      held: () => false,
      leaseExpired: () => false,
      questionBlocks: () => false,
      prerequisites: () => true,
      accepted: () => false,
      outcomeFor: () => undefined,
      workspaceKey: (kind, taskId) => `${kind}:${taskId ?? ''}`,
      independentQa: () => true,
      waitingCandidateBaseContext: () => {
        throw new Error('waiting candidate is not used by split eligibility');
      },
    },
  );
  const evaluate = (stage: VerificationStage, checks = ['test'], workspacePin?: string) => {
    const args = [
      scope,
      metadata,
      checks,
      primary,
      primaryCredential,
      workspacePin,
      clock.now().getTime(),
    ] as const;
    if (stage === 'work') return placement.canSatisfyWorkSplitEligibility(...args);
    if (stage === 'review') return placement.canSatisfyReviewSplitEligibility(...args);
    return placement.canSatisfyQaSplitEligibility(...args);
  };
  return {
    placement,
    evaluate,
    clock,
    metadata,
    scope,
    config,
    primary,
    primaryCredential,
    primaryGrant,
    verifier,
    verifierCredential,
    verifierGrant,
    sessions,
    currentSession,
  };
}

type Fixture = ReturnType<typeof harness>;

describe.each(['work', 'review', 'qa'] as const)(
  'SharedPlacement %s split eligibility',
  (stage) => {
    it('accepts a separate live verifier with approved readiness, grants, manifest, and key', () => {
      const h = harness();
      expect(h.evaluate(stage, ['test'], 'workspace')).toBe(true);
      expect(h.currentSession).toHaveBeenCalledWith(h.primaryCredential, 'scope', 'primary', 1);
      expect(h.currentSession).toHaveBeenCalledWith(h.verifierCredential, 'scope', 'verifier', 1);
    });

    it('accepts locally covered checks without an alternate manifest or key', () => {
      const h = harness();
      h.primary.readiness = [offer()];
      h.sessions.splice(1);
      h.config.approvedProfileManifests = [];
      h.config.verifierKeys = [];
      expect(h.evaluate(stage)).toBe(true);
    });

    it('requires every check to be configured and covered', () => {
      const h = harness();
      expect(h.evaluate(stage, ['test', 'unknown'])).toBe(false);
      h.metadata.effectiveVerificationPolicy!.checks.uncovered = { ...pin };
      expect(h.evaluate(stage, ['test', 'uncovered'])).toBe(false);
    });

    it.each<[string, (h: Fixture) => void]>([
      ['missing primary protocol', (h) => (h.primary.protocolCapabilities = [])],
      ['stale primary generation', (h) => (h.sessions[0] = { ...h.primary, generation: 2 })],
      ['revoked primary credential', (h) => (h.primaryCredential.revokedAt = now)],
      ['disabled primary grant', (h) => (h.primaryGrant.enabled = false)],
      ['missing primary role', (h) => (h.primary.roles = [])],
      ['missing credential role', (h) => (h.primaryCredential.roles = [])],
      ['missing grant role', (h) => (h.primaryGrant.roles = [])],
      ['missing alternate protocol', (h) => (h.verifier.protocolCapabilities = [])],
      ['fenced alternate', (h) => (h.verifier.status = 'fenced')],
      ['draining alternate', (h) => (h.verifier.activity = 'draining')],
      ['expired alternate session', (h) => (h.verifier.expiresAt = now)],
      ['revoked alternate credential', (h) => (h.verifierCredential.revokedAt = now)],
      ['expired alternate credential', (h) => (h.verifierCredential.expiresAt = now)],
      ['disabled alternate grant', (h) => (h.verifierGrant.enabled = false)],
      ['withdrawn alternate offer', (h) => (h.verifier.readiness = [])],
      ['expired alternate offer', (h) => (h.verifier.readiness![0]!.expiresAt = now)],
      ['stale readiness generation', (h) => (h.verifier.readinessBinding!.generation = 2)],
      ['missing alternate session capability', (h) => (h.verifier.capabilities = [])],
      ['missing alternate credential capability', (h) => (h.verifierCredential.capabilities = [])],
      ['missing alternate grant capability', (h) => (h.verifierGrant.capabilities = [])],
      ['missing approved manifest', (h) => (h.config.approvedProfileManifests = [])],
      ['missing verifier key', (h) => (h.config.verifierKeys = [])],
      ['revoked verifier key', (h) => (h.config.verifierKeys![0]!.revokedAt = now)],
      ['expired verifier key', (h) => (h.config.verifierKeys![0]!.expiresAt = now)],
      ['wrong verifier key host', (h) => (h.config.verifierKeys![0]!.hostId = 'other')],
      ['wrong verifier key scope', (h) => (h.config.verifierKeys![0]!.scopeId = 'other')],
      ['wrong verifier key tenant', (h) => (h.config.verifierKeys![0]!.tenantId = 'other')],
      ['wrong verifier key pool', (h) => (h.config.verifierKeys![0]!.poolId = 'other')],
      [
        'wrong verifier key profile',
        (h) => (h.config.verifierKeys![0]!.allowedProfileDigests = []),
      ],
      [
        'wrong verifier key sandbox boundary',
        (h) => (h.config.verifierKeys![0]!.allowedSandboxBoundaryIds = ['other']),
      ],
    ])('rejects %s', (_label, change) => {
      const h = harness();
      change(h);
      expect(h.evaluate(stage)).toBe(false);
    });

    it.each(['credential', 'grant'] as const)(
      'enforces alternate %s verification grant',
      (source) => {
        for (const change of [
          (grant: SharedVerificationGrant) => (grant.enabled = false),
          (grant: SharedVerificationGrant) => (grant.allowBundleRead = false),
          (grant: SharedVerificationGrant) => (grant.stages = []),
          (grant: SharedVerificationGrant) => (grant.checkIds = []),
          (grant: SharedVerificationGrant) => (grant.profileDigests = []),
        ]) {
          const h = harness();
          const authority = source === 'credential' ? h.verifierCredential : h.verifierGrant;
          change(authority.verificationGrant!);
          expect(h.evaluate(stage)).toBe(false);
        }
      },
    );

    it('enforces primary replacement workspace pins in both session and grant', () => {
      const h = harness();
      expect(h.evaluate(stage, ['test'], 'replacement')).toBe(false);
      h.primary.workspaceIds.push('replacement');
      expect(h.evaluate(stage, ['test'], 'replacement')).toBe(false);
      h.primaryGrant.workspaces.push({
        id: 'replacement',
        repositoryId: 'wrong-repository',
        isolation: 'isolated',
      });
      expect(h.evaluate(stage, ['test'], 'replacement')).toBe(false);
      h.primaryGrant.workspaces[1]!.repositoryId = 'repository';
      expect(h.evaluate(stage, ['test'], 'replacement')).toBe(true);
    });

    it('cannot count another readiness snapshot of the primary session as an independent verifier', () => {
      const h = harness();
      h.verifier.sessionId = h.primary.sessionId;
      h.verifier.readinessBinding!.sessionId = h.primary.sessionId;
      expect(h.evaluate(stage)).toBe(false);
    });

    it('allows a separately authorized verifier session owned by the same user', () => {
      const h = harness();
      h.verifier.userId = h.primary.userId;
      h.verifierCredential.userId = h.primary.userId;
      h.verifierGrant.ownerUserId = h.primary.userId;
      expect(h.evaluate(stage)).toBe(true);
    });

    it('binds alternate offers to manifest inputs when the policy leaves inputs unpinned', () => {
      const h = harness();
      delete h.metadata.effectiveVerificationPolicy!.checks.test!.inputsDigest;
      h.verifier.readiness![0]!.inputsDigest = 'e'.repeat(64);
      expect(h.evaluate(stage)).toBe(false);
      h.verifier.readiness![0]!.inputsDigest = inputsDigest;
      expect(h.evaluate(stage)).toBe(true);
    });

    it('enforces approved manifest input and capability requirements on alternate readiness', () => {
      const h = harness();
      const manifest = h.config.approvedProfileManifests![0]!;
      h.config.approvedProfileManifests = [{ ...manifest, inputsDigest: 'e'.repeat(64) }];
      expect(h.evaluate(stage)).toBe(false);
      h.config.approvedProfileManifests = [
        { ...manifest, requiredCapabilities: ['test', 'specialist'] },
      ];
      expect(h.evaluate(stage)).toBe(false);
      for (const authority of [h.verifier, h.verifierCredential, h.verifierGrant]) {
        authority.capabilities.push('specialist');
      }
      h.verifier.readiness![0]!.requiredCapabilities.push('specialist');
      expect(h.evaluate(stage)).toBe(true);
    });
  },
);

describe('SharedPlacement stage-specific split eligibility', () => {
  it.each(['credential', 'grant'] as const)(
    'requires primary work upload and check consent from %s',
    (source) => {
      for (const change of [
        (grant: SharedVerificationGrant) => (grant.enabled = false),
        (grant: SharedVerificationGrant) => (grant.allowBundleUpload = false),
        (grant: SharedVerificationGrant) => (grant.stages = []),
        (grant: SharedVerificationGrant) => (grant.checkIds = []),
        (grant: SharedVerificationGrant) => (grant.profileDigests = []),
      ]) {
        const h = harness();
        const authority = source === 'credential' ? h.primaryCredential : h.primaryGrant;
        change(authority.verificationGrant!);
        expect(h.evaluate('work')).toBe(false);
        expect(h.evaluate('review')).toBe(true);
        expect(h.evaluate('qa')).toBe(true);
      }
    },
  );

  it('requires an isolated QA workspace even without a replacement pin', () => {
    const h = harness();
    h.primaryGrant.workspaces[0]!.isolation = 'exclusive';
    expect(h.evaluate('qa')).toBe(false);
    expect(h.evaluate('qa', ['test'], 'workspace')).toBe(false);
    expect(h.evaluate('work')).toBe(true);
    expect(h.evaluate('review')).toBe(true);
  });
});
