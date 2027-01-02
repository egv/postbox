import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { PostboxError } from '../domain/errors';
import type {
  SharedBulletinBatchIdentity,
  SharedGrantRecord,
  SharedWorkspace,
} from '../domain/shared';
import type { ContributorPoolNodeView, PoolInvite, ProviderDriverId } from '../domain/wave1-types';

const closed = { additionalProperties: false };
const id = Type.String({ minLength: 1, maxLength: 128 });
const capabilityTag = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9._:/-]+$',
});
const capabilityList = Type.Array(capabilityTag, { maxItems: 31, uniqueItems: true });
const slots = Type.Integer({ minimum: 1, maximum: 32 });
const requestFields = {
  contractVersion: Type.Optional(Type.Literal('1.0')),
  correlationId: Type.Optional(id),
};
const poolRoleValues = [
  'pm',
  'dev',
  'reviewer',
  'qa',
] as const satisfies PoolInvite['allowedRoles'];
const providers = [
  'claude-code',
  'codex',
  'bb',
  'claudexor',
  'glm',
  'kimi',
] as const satisfies readonly ProviderDriverId[];
const poolRole = Type.Union(poolRoleValues.map((value) => Type.Literal(value)));
const provider = Type.Union(providers.map((value) => Type.Literal(value)));
const repoScope = Type.String({
  pattern: '^[A-Za-z0-9-]{1,39}/(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,100}$',
});
const allowedRoles = Type.Array(poolRole, { minItems: 1, maxItems: 4, uniqueItems: true });
const availableProviders = Type.Array(provider, { minItems: 1, maxItems: 6, uniqueItems: true });
const slotsAvailableMb = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
export const inviteCodeSchema = Type.String({ pattern: '^[A-Za-z0-9_-]{43}$' });

export const createPoolInviteSchema = Type.Object(
  {
    ...requestFields,
    repoScope,
    allowedRoles,
    allowedCapabilities: Type.Optional(capabilityList),
    maxSlotsCeiling: Type.Optional(slots),
    expiresInSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 604_800 })),
    maxUses: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
  },
  closed,
);

export const joinPoolSchema = Type.Object(
  {
    ...requestFields,
    inviteCode: inviteCodeSchema,
    githubToken: Type.String({ minLength: 1, maxLength: 4096, pattern: '^\\S+$' }),
    hostId: id,
    hostLabel: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: '^[^\\u0000-\\u001f\\u007f]+$',
    }),
    providers: availableProviders,
    maxSlots: slots,
    ramAvailableMb: slotsAvailableMb,
    capabilities: Type.Optional(capabilityList),
  },
  closed,
);

const counter = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const timestamp = Type.String({
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$',
});
const assignmentLease = {
  assignmentId: id,
  processInstanceId: id,
  token: inviteCodeSchema,
};
const quotaAuthority = {
  ...requestFields,
  scopeId: id,
  runId: id,
  sessionId: id,
  generation: counter,
  ...assignmentLease,
  provider,
  resetsAt: timestamp,
};
const bulletinBatch = Type.Unsafe<SharedBulletinBatchIdentity>(
  Type.Object(
    {
      batchId: Type.Readonly(id),
      bulletinIds: Type.Readonly(Type.Array(id, { minItems: 1, maxItems: 32, uniqueItems: true })),
    },
    closed,
  ),
);
// Every target has exactly one identity. Declaring forbidden fields also keeps
// existing consumers able to inspect optional target fields before narrowing.
const absentTarget = {
  taskId: Type.Optional(Type.Never()),
  attempt: Type.Optional(Type.Never()),
  planningAttempt: Type.Optional(Type.Never()),
  coordinationKind: Type.Optional(Type.Never()),
  pactId: Type.Optional(Type.Never()),
  pactRound: Type.Optional(Type.Never()),
  bulletinBatch: Type.Optional(Type.Never()),
};
const taskTarget = { ...absentTarget, taskId: id, attempt: counter };
const planningTarget = { ...absentTarget, planningAttempt: counter };
const pactTarget = {
  ...absentTarget,
  coordinationKind: Type.Optional(Type.Literal('pact')),
  pactId: id,
  pactRound: Type.Integer({ minimum: 1, maximum: 2 }),
};
const bulletinTarget = {
  ...absentTarget,
  coordinationKind: Type.Literal('bulletin'),
  bulletinBatch,
};
const quotaReleaseSchema = Type.Union(
  [
    Type.Object({ ...quotaAuthority, ...taskTarget }, closed),
    Type.Object({ ...quotaAuthority, ...planningTarget }, closed),
    Type.Object({ ...quotaAuthority, ...pactTarget }, closed),
    Type.Object({ ...quotaAuthority, ...bulletinTarget }, closed),
  ],
  { type: 'object' },
);
const pausedQuota = Type.Object(
  {
    provider,
    state: Type.Literal('paused_limit'),
    resetsAt: timestamp,
    utilizationPct: Type.Null(),
    reason: Type.String(),
    updatedAt: timestamp,
  },
  closed,
);
const quotaReleaseResult = { assignmentId: id, retryCost: Type.Literal(0), quota: pausedQuota };
const quotaReleaseResultSchema = Type.Union([
  Type.Object({ ...quotaReleaseResult, ...pactTarget }, closed),
  Type.Object({ ...quotaReleaseResult, ...bulletinTarget }, closed),
  Type.Object(
    {
      ...quotaReleaseResult,
      taskId: id,
      attempt: counter,
      taskState: Type.Union([
        Type.Literal('ready'),
        Type.Literal('blocked'),
        Type.Literal('completed'),
      ]),
    },
    closed,
  ),
  Type.Object(
    {
      ...quotaReleaseResult,
      planningAttempt: counter,
      planningState: Type.Union([Type.Literal('queued'), Type.Literal('planned')]),
    },
    closed,
  ),
]);
export type PoolQuotaReleaseInput = Static<typeof quotaReleaseSchema>;
export type PoolQuotaReleaseResult = Static<typeof quotaReleaseResultSchema>;

const gitSha = Type.String({ pattern: '^[a-f0-9]{40}$' });
const digest = Type.String({ pattern: '^[a-f0-9]{64}$' });
const contributorSession = {
  ...requestFields,
  requestId: Type.Optional(id),
  scopeId: id,
  sessionId: id,
  generation: counter,
};
const assignmentFailureClass = Type.Union([
  Type.Literal('execution_rejected'),
  Type.Literal('invalid_result'),
  Type.Literal('workspace_unavailable'),
]);
const reviewFailureTarget = {
  kind: Type.Literal('review'),
  taskId: id,
  attempt: counter,
  sourceDigest: digest,
  checksDigest: digest,
};
const qaFailureTarget = {
  kind: Type.Literal('qa'),
  qaAttempt: counter,
  reviewedIntegrationSha: gitSha,
};
const workFailureTarget = {
  kind: Type.Literal('work'),
  taskId: id,
  attempt: counter,
};
const planningFailureTarget = {
  kind: Type.Literal('planning'),
  planningAttempt: counter,
};
const assignmentFailureAuthority = {
  ...contributorSession,
  ...assignmentLease,
  requestId: id,
  runId: id,
  localCessationConfirmed: Type.Literal(true),
  failureClass: assignmentFailureClass,
};
const assignmentFailureSchema = Type.Union(
  [
    Type.Object({ ...assignmentFailureAuthority, ...reviewFailureTarget }, closed),
    Type.Object({ ...assignmentFailureAuthority, ...qaFailureTarget }, closed),
    Type.Object({ ...assignmentFailureAuthority, ...workFailureTarget }, closed),
    Type.Object({ ...assignmentFailureAuthority, ...planningFailureTarget }, closed),
  ],
  { type: 'object' },
);
const assignmentFailureResult = {
  assignmentId: id,
  requestId: id,
  replacementInvitationMessageId: id,
  retryCost: Type.Literal(0),
  failureClass: assignmentFailureClass,
};
const assignmentFailureResultSchema = Type.Union([
  Type.Object({ ...assignmentFailureResult, ...reviewFailureTarget }, closed),
  Type.Object({ ...assignmentFailureResult, ...qaFailureTarget }, closed),
  Type.Object({ ...assignmentFailureResult, ...workFailureTarget }, closed),
  Type.Object({ ...assignmentFailureResult, ...planningFailureTarget }, closed),
]);
export type PoolAssignmentFailureInput = Static<typeof assignmentFailureSchema>;
export type PoolAssignmentFailureResult = Static<typeof assignmentFailureResultSchema>;

const planningAuthorityInput = Type.Object({ ...contributorSession, runId: id }, closed);
const planningAuthorityOutput = Type.Object(
  { scopeId: id, runId: id, acceptedDesignReceiptId: Type.Union([id, Type.Null()]) },
  closed,
);
export type PoolPlanningAuthorityResult = Static<typeof planningAuthorityOutput>;

const publicationTarget = {
  runId: id,
  taskId: id,
  attempt: counter,
  sourceDigest: digest,
  reviewedSha: gitSha,
};
const publicationIdentity = { ...contributorSession, ...publicationTarget };
const gitRunPin = {
  baseBranch: Type.String({ minLength: 1, maxLength: 255 }),
  baseSha: gitSha,
};
const gitStateRun = { ...contributorSession, runId: id };
const charterAuthority = { ...gitStateRun, ...assignmentLease };
const runCharterInput = Type.Union(
  [
    Type.Object({ ...charterAuthority, ...taskTarget }, closed),
    Type.Object({ ...charterAuthority, ...planningTarget }, closed),
    Type.Object({ ...charterAuthority, ...pactTarget }, closed),
    Type.Object({ ...charterAuthority, ...bulletinTarget }, closed),
  ],
  { type: 'object' },
);
export const maxRunCharterBytes = 32_768;
const runCharterOutput = Type.Object(
  {
    runId: id,
    charter: Type.Union([
      Type.Object(
        { charterSha256: digest, renderedMarkdown: Type.String({ maxLength: maxRunCharterBytes }) },
        closed,
      ),
      Type.Null(),
    ]),
  },
  closed,
);
export type PoolRunCharterResult = Static<typeof runCharterOutput>;
const peerPreparationIdentity = {
  ...gitStateRun,
  depId: id,
  satisfiedSha: gitSha,
  expectedIntegrationSha: gitSha,
};
const peerPreparationConflictingPaths = Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
  minItems: 1,
  maxItems: 1000,
  uniqueItems: true,
});
const gitStateInput = Type.Union(
  [
    Type.Object({ ...gitStateRun, action: Type.Literal('get'), taskId: Type.Optional(id) }, closed),
    Type.Object({ ...peerPreparationIdentity, action: Type.Literal('prepare_peer') }, closed),
    Type.Object(
      { ...peerPreparationIdentity, action: Type.Literal('confirm_peer'), integratedSha: gitSha },
      closed,
    ),
    Type.Object(
      {
        ...peerPreparationIdentity,
        action: Type.Literal('conflict_peer'),
        conflictingPaths: peerPreparationConflictingPaths,
        rework: Type.Optional(
          Type.Object(
            {
              ...assignmentLease,
              taskId: id,
              attempt: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
              previousAttempt: counter,
              previousReviewedSha: gitSha,
              integrationSha: gitSha,
            },
            closed,
          ),
        ),
      },
      closed,
    ),
    Type.Object(
      {
        ...gitStateRun,
        ...assignmentLease,
        action: Type.Literal('get_rework'),
        taskId: id,
        attempt: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      },
      closed,
    ),
    Type.Object({ ...gitStateRun, ...gitRunPin, action: Type.Literal('pin_run') }, closed),
    Type.Object(
      {
        ...publicationIdentity,
        ...assignmentLease,
        action: Type.Literal('record_attempt'),
        baseSha: gitSha,
      },
      closed,
    ),
  ],
  { type: 'object' },
);
const sharedArtifact = Type.Object(
  {
    kind: Type.Union([Type.Literal('source'), Type.Literal('evidence'), Type.Literal('pr')]),
    digest,
    uri: Type.String(),
    shareWithTaskIds: Type.Array(id),
  },
  closed,
);
const peerPreparationRequirement = Type.Object(
  {
    depId: id,
    upstreamRunId: id,
    dependentTaskId: Type.Optional(id),
    satisfiedSha: Type.Optional(gitSha),
    satisfiedBranch: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    expectedIntegrationSha: Type.Optional(gitSha),
    state: Type.Union([
      Type.Literal('required'),
      Type.Literal('prepared'),
      Type.Literal('confirmed'),
      Type.Literal('conflict'),
    ]),
    integratedSha: Type.Optional(gitSha),
    conflictingPaths: Type.Optional(peerPreparationConflictingPaths),
  },
  closed,
);
export type PoolPeerPreparationRequirement = Static<typeof peerPreparationRequirement>;
const gitStateOutput = Type.Object(
  {
    run: Type.Union([
      Type.Object(
        {
          ...gitRunPin,
          integrationBranch: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
          integrationSha: Type.Optional(gitSha),
        },
        closed,
      ),
      Type.Null(),
    ]),
    preparationRequirements: Type.Optional(Type.Array(peerPreparationRequirement)),
    previousAttempt: Type.Optional(Type.Union([counter, Type.Null()])),
    rescueAssignmentId: Type.Optional(id),
    previousReviewedSha: Type.Union([gitSha, Type.Null()]),
    previousEvidence: Type.Union([
      Type.Object({ sourceDigest: digest, artifacts: Type.Array(sharedArtifact) }, closed),
      Type.Null(),
    ]),
  },
  closed,
);
export type PoolGitStateInput = Static<typeof gitStateInput>;
export type PoolGitStateResult = Static<typeof gitStateOutput>;

const artifactName = Type.String({ minLength: 1, maxLength: 1024 });
const artifactUploadInput = Type.Object(
  {
    ...gitStateRun,
    ...assignmentLease,
    taskId: id,
    attempt: counter,
    manifest: Type.String({ minLength: 1, maxLength: 1_048_576 }),
    evidence: Type.String({ minLength: 1, maxLength: 1_048_576 }),
    files: Type.Array(
      Type.Object(
        {
          path: artifactName,
          bytes: Type.String({ maxLength: 11_184_812, pattern: '^[A-Za-z0-9+/]*={0,2}$' }),
        },
        closed,
      ),
      { maxItems: 512 },
    ),
  },
  closed,
);
const artifactUploadOutput = Type.Object(
  { sourceUri: Type.String(), evidenceUri: Type.String() },
  closed,
);
export type PoolArtifactUploadInput = Static<typeof artifactUploadInput>;

const publicationInput = Type.Union(
  [
    Type.Object({ ...contributorSession, action: Type.Literal('pending') }, closed),
    Type.Object(
      {
        ...publicationIdentity,
        action: Type.Literal('intent'),
        assignmentId: id,
        processInstanceId: id,
        token: inviteCodeSchema,
        baseSha: gitSha,
      },
      closed,
    ),
    Type.Object(
      { ...publicationIdentity, action: Type.Literal('confirm'), integratedSha: gitSha },
      closed,
    ),
    Type.Object(
      {
        ...publicationIdentity,
        action: Type.Literal('conflict'),
        conflictingPaths: Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
          minItems: 1,
          maxItems: 1000,
          uniqueItems: true,
        }),
      },
      closed,
    ),
  ],
  { type: 'object' },
);
const publicationOutput = Type.Union([
  Type.Object(
    {
      publications: Type.Array(
        Type.Object(
          {
            ...publicationTarget,
            sourceAttempt: Type.Optional(counter),
            baseSha: gitSha,
            artifacts: Type.Array(sharedArtifact),
          },
          closed,
        ),
      ),
    },
    closed,
  ),
  Type.Object(
    {
      state: Type.Union([
        Type.Literal('intent'),
        Type.Literal('published'),
        Type.Literal('conflict'),
      ]),
      ...publicationTarget,
      baseSha: gitSha,
      integratedSha: Type.Union([gitSha, Type.Null()]),
    },
    closed,
  ),
]);
export type PoolPublicationInput = Static<typeof publicationInput>;
export type PoolPublicationResult = Static<typeof publicationOutput>;

const inviteCreatedSchema = Type.Object(
  {
    inviteCode: inviteCodeSchema,
    inviteUrl: Type.String(),
    installCommand: Type.String(),
    invite: Type.Object(
      {
        inviteId: id,
        tenantId: id,
        repoScope,
        allowedRoles,
        allowedCapabilities: Type.Optional(capabilityList),
        maxSlotsCeiling: slots,
        maxUses: slots,
        usedCount: Type.Literal(0),
        expiresAt: Type.String(),
        createdAt: Type.String(),
        createdByActorId: id,
        revokedAt: Type.Null(),
      },
      closed,
    ),
  },
  closed,
);

const githubLogin = Type.String({ pattern: '^[A-Za-z0-9-]{1,39}$' });
const remoteId = Type.String({ pattern: '^[1-9][0-9]{0,29}$' });
const sharedRoles = Type.Array(
  Type.Union([Type.Literal('planner'), Type.Literal('worker'), Type.Literal('reviewer')]),
);
const workspaces = Type.Array(
  Type.Object(
    {
      id,
      repositoryId: remoteId,
      isolation: Type.Literal('isolated'),
    },
    closed,
  ),
  { minItems: 1, maxItems: 32 },
);
const grantFields = {
  scopeId: id,
  workspaces,
  roles: sharedRoles,
  capabilities: Type.Array(id),
};
const nodeFields = {
  hostLabel: Type.String(),
  providers: availableProviders,
  ramAvailableMb: slotsAvailableMb,
  maxSlots: slots,
};
export const poolJoinConfigSchema = Type.Object(
  {
    ...grantFields,
    ...nodeFields,
    coordinatorUrl: Type.String(),
    repoScope,
    hostId: id,
    allowedRoles,
    artifactOrigins: Type.Optional(Type.Array(Type.String())),
    baseBranch: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
  },
  closed,
);

const joinedSchema = Type.Object(
  {
    githubUserId: remoteId,
    githubLogin,
    runnerToken: inviteCodeSchema,
    scopeId: id,
    workspaces,
    grant: Type.Object(
      {
        ...grantFields,
        tenantId: id,
        poolId: id,
        ownerUserId: id,
        maxConcurrent: slots,
        enabled: Type.Literal(true),
        revision: Type.Literal(1),
        createdAt: Type.String(),
        updatedAt: Type.String(),
      },
      closed,
    ),
    config: poolJoinConfigSchema,
    contributor: Type.Object(
      {
        ...nodeFields,
        nodeId: id,
        userId: id,
        githubLogin,
        roles: allowedRoles,
        capabilities: Type.Optional(Type.Array(id)),
        busySlots: Type.Literal(0),
        state: Type.Literal('offline'),
        lastHeartbeatAt: Type.String(),
        quotaStates: Type.Array(Type.Never(), { maxItems: 0 }),
        activeAssignments: Type.Array(Type.Never(), { maxItems: 0 }),
      },
      closed,
    ),
  },
  closed,
);

export const VERIFICATION_BUNDLE_MAX_RAW_BYTES = 12 * 1024 * 1024;
export const VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES = 16 * 1024 * 1024;
export const VERIFICATION_BUNDLE_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const VERIFICATION_BUNDLE_MAX_FILES = 10_000;

const bundleToken = Type.String({ minLength: 1, maxLength: 512, pattern: '^\\S+$' });
const bundleDigestHex = Type.String({ pattern: '^[0-9a-f]{64}$' });
const bundlePath = Type.String({ minLength: 1, maxLength: 1024 });
const bundleFileEntry = Type.Object(
  {
    path: bundlePath,
    bytes: Type.String({ maxLength: 11_184_812, pattern: '^[A-Za-z0-9+/]*={0,2}$' }),
    mode: Type.Union([Type.Literal('file'), Type.Literal('executable')]),
  },
  closed,
);
const verificationStageSchema = Type.Union([
  Type.Literal('work'),
  Type.Literal('review'),
  Type.Literal('qa'),
]);
const verificationCandidateTargetSchema = Type.Object(
  {
    kind: Type.Literal('candidate'),
    scopeId: id,
    runId: id,
    taskId: id,
    workAttempt: Type.Integer({ minimum: 0 }),
    originalProducerMemberId: id,
    originalProducerUserId: id,
    baseSha: gitSha,
    commitSha: gitSha,
    treeSha: gitSha,
    sourceDigest: bundleDigestHex,
  },
  closed,
);
const verificationQaTargetSchema = Type.Object(
  {
    kind: Type.Literal('integrated_qa'),
    scopeId: id,
    runId: id,
    qaAttempt: Type.Integer({ minimum: 0 }),
    integratedCommitSha: gitSha,
    integratedTreeSha: gitSha,
  },
  closed,
);
const verificationTargetSchema = Type.Union([
  verificationCandidateTargetSchema,
  verificationQaTargetSchema,
]);

export const verificationBundleUploadInput = Type.Object(
  {
    scopeId: id,
    runId: id,
    sessionId: id,
    generation: Type.Integer({ minimum: 0 }),
    assignmentId: id,
    token: bundleToken,
    processInstanceId: id,
    taskId: id,
    attempt: Type.Integer({ minimum: 0 }),
    baseSha: gitSha,
    commitSha: gitSha,
    treeSha: gitSha,
    sourceDigest: bundleDigestHex,
    files: Type.Array(bundleFileEntry, { maxItems: VERIFICATION_BUNDLE_MAX_FILES }),
    deletions: Type.Array(bundlePath, { maxItems: VERIFICATION_BUNDLE_MAX_FILES }),
  },
  closed,
);
export const verificationBundleUploadOutput = Type.Object(
  {
    transferKey: id,
    bundleDigest: bundleDigestHex,
    sourceTreeManifestDigest: bundleDigestHex,
    coordinatorSourceAttestationDigest: bundleDigestHex,
    baseSha: gitSha,
    commitSha: gitSha,
    treeSha: gitSha,
    sourceDigest: bundleDigestHex,
    createdAt: Type.String(),
  },
  closed,
);
export const verificationBundleReadInput = Type.Object(
  {
    scopeId: id,
    runId: id,
    sessionId: id,
    sessionGeneration: Type.Integer({ minimum: 0 }),
    processInstanceId: id,
    jobId: bundleDigestHex,
    generation: Type.Integer({ minimum: 1 }),
    leaseId: id,
    token: bundleToken,
    transferKey: id,
  },
  closed,
);
export const verificationBundleReadOutput = Type.Object(
  {
    transferKey: id,
    bundleDigest: bundleDigestHex,
    sourceTreeManifestDigest: bundleDigestHex,
    coordinatorSourceAttestationDigest: bundleDigestHex,
    stage: verificationStageSchema,
    target: verificationTargetSchema,
    baseSha: gitSha,
    commitSha: gitSha,
    treeSha: gitSha,
    sourceDigest: bundleDigestHex,
    files: Type.Array(bundleFileEntry, { maxItems: VERIFICATION_BUNDLE_MAX_FILES }),
    deletions: Type.Array(bundlePath, { maxItems: VERIFICATION_BUNDLE_MAX_FILES }),
    createdAt: Type.String(),
  },
  closed,
);
export type VerificationBundleUploadInput = Static<typeof verificationBundleUploadInput>;
export type VerificationBundleUploadOutput = Static<typeof verificationBundleUploadOutput>;
export type VerificationBundleReadInput = Static<typeof verificationBundleReadInput>;
export type VerificationBundleReadOutput = Static<typeof verificationBundleReadOutput>;

export const poolInviteContract = {
  create: {
    method: 'POST',
    path: '/v1/shared/invites',
    tool: 'postbox_pool_invite_create',
    description: 'Create a repository-scoped contributor invite as a shared pool operator.',
    inputSchema: createPoolInviteSchema,
    outputSchema: inviteCreatedSchema,
  },
  join: {
    method: 'POST',
    path: '/v1/shared/join',
    tool: 'postbox_pool_join',
    description: 'Redeem an invite with a verified GitHub identity for a scoped runner credential.',
    inputSchema: joinPoolSchema,
    outputSchema: joinedSchema,
  },
  quotaRelease: {
    method: 'POST',
    path: '/v1/shared/quota-release',
    tool: 'postbox_pool_quota_release',
    description: 'Release an active assignment after its provider stops on a quota limit.',
    inputSchema: quotaReleaseSchema,
    outputSchema: quotaReleaseResultSchema,
  },
  assignmentFailure: {
    method: 'POST',
    path: '/v1/shared/assignment-failure',
    tool: 'postbox_pool_assignment_failure',
    description:
      'Release a locally rejected or workspace-unavailable assignment after its execution has stopped.',
    inputSchema: assignmentFailureSchema,
    outputSchema: assignmentFailureResultSchema,
  },
  planningAuthority: {
    method: 'POST',
    path: '/v1/shared/planning-authority',
    tool: 'postbox_pool_planning_authority',
    description: 'Resolve the accepted design receipt for an active scoped planner session.',
    inputSchema: planningAuthorityInput,
    outputSchema: planningAuthorityOutput,
  },
  gitState: {
    method: 'POST',
    path: '/v1/shared/git-state',
    tool: 'postbox_pool_git_state',
    description:
      'Read a run Git base, discover and prepare peer dependencies before work claims, or resolve task commits under an active work lease.',
    inputSchema: gitStateInput,
    outputSchema: gitStateOutput,
  },
  runCharter: {
    method: 'POST',
    path: '/v1/shared/run-charter',
    tool: 'postbox_pool_run_charter',
    description: 'Read the immutable charter pinned to the run of an active assignment.',
    inputSchema: runCharterInput,
    outputSchema: runCharterOutput,
  },
  publication: {
    method: 'POST',
    path: '/v1/shared/pool-publication',
    tool: 'postbox_pool_publication',
    description: 'Record or reconcile exact Git commits from accepted pool reviews.',
    inputSchema: publicationInput,
    outputSchema: publicationOutput,
  },
  artifactUpload: {
    method: 'POST',
    path: '/v1/shared/pool-artifacts',
    tool: 'postbox_pool_publish_artifacts',
    description: 'Publish an immutable source and check snapshot with the active work lease.',
    inputSchema: artifactUploadInput,
    outputSchema: artifactUploadOutput,
    bodyLimit: 16 * 1024 * 1024,
  },
  artifactRead: {
    method: 'GET',
    path: '/v1/shared/pool-artifacts/:key/*',
    inputSchema: Type.Object({ key: inviteCodeSchema, '*': artifactName }, closed),
    contentType: 'application/octet-stream',
  },
  verificationBundleUpload: {
    method: 'POST',
    path: '/v1/shared/verification-bundles',
    tool: 'postbox_pool_verification_bundle_upload',
    description:
      'Upload a source-only immutable verification delta bundle bound to an active work lease.',
    inputSchema: verificationBundleUploadInput,
    outputSchema: verificationBundleUploadOutput,
    bodyLimit: VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES,
    maxResponseBytes: VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES,
  },
  verificationBundleRead: {
    method: 'POST',
    path: '/v1/shared/verification-bundles/read',
    tool: 'postbox_pool_verification_bundle_read',
    description:
      'Read a coordinator-verified source-only verification bundle under an active check-job lease.',
    inputSchema: verificationBundleReadInput,
    outputSchema: verificationBundleReadOutput,
    maxResponseBytes: VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES,
  },
  installer: {
    method: 'GET',
    path: '/join/:inviteCode',
    inputSchema: Type.Object({ inviteCode: inviteCodeSchema }, closed),
    contentType: 'text/x-shellscript; charset=utf-8',
  },
} as const;

export function parsePoolInviteInput<S extends TSchema>(schema: S, value: unknown): Static<S> {
  if (!Value.Check(schema, value)) throw new PostboxError('BAD_REQUEST', 'invalid pool request');
  return value;
}

export interface PoolInviteCreated {
  inviteCode: string;
  inviteUrl: string;
  installCommand: string;
  invite: Omit<PoolInvite, 'codeHash'>;
}

export type PoolJoinConfig = Static<typeof poolJoinConfigSchema>;

export interface PoolJoinResult {
  githubUserId: string;
  githubLogin: string;
  grant: SharedGrantRecord;
  runnerToken: string;
  scopeId: string;
  workspaces: SharedWorkspace[];
  config: PoolJoinConfig;
  contributor: ContributorPoolNodeView;
}
