import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { PostboxError } from '../domain/errors';

/**
 * Factory Operator contracts (057). One catalog drives the `/v1/factory/*` HTTP
 * routes and the `factory_*` MCP tools, so both transports accept and return the
 * same strict shapes. No input accepts raw upstream secrets and no output carries
 * vault material: adding keys and browser OAuth logins stay behind the Web Portal
 * (054/055) so secrets never enter an LLM transcript.
 */

const closed = { additionalProperties: false };
const id = Type.String({ minLength: 1, maxLength: 128 });
const counter = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const slots = Type.Integer({ minimum: 1, maximum: 32 });
const timestamp = Type.String({
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$',
});
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const literals = <const T extends string>(values: readonly T[]) =>
  Type.Union(values.map((value) => Type.Literal(value)));
const correlationId = Type.Optional(id);
const requestId = Type.Optional(id);
const capabilityTag = Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._:/-]+$' });
/** Invite ceiling: the 31 custom tags an operator may grant (mirrors pool-invites.ts). */
const inviteCapabilityList = Type.Array(capabilityTag, { maxItems: 31, uniqueItems: true });
/** Observed tags: role-derived `qa` joins the custom set, and sessions store free-form
 * tags up to 128 chars; output bounds sit above the storage ceilings so valid data
 * never fails validation. */
const observedTag = Type.String({ minLength: 1, maxLength: 128 });
const runnerCapabilityList = Type.Array(observedTag, { maxItems: 64, uniqueItems: true });
const fleetCapabilityList = Type.Array(observedTag, { maxItems: 256, uniqueItems: true });
/** Aggregate counts keyed by provider/harness; names are bounded and the map is closed. */
const countByKey = () =>
  Type.Record(Type.String({ pattern: '^[A-Za-z0-9._:/-]{1,64}$' }), counter, {
    additionalProperties: false,
    maxProperties: 128,
  });
const repoScope = Type.String({
  pattern: '^[A-Za-z0-9-]{1,39}/(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,100}$',
});
const remoteId = Type.String({ pattern: '^[1-9][0-9]{0,29}$' });
const githubLogin = Type.String({ pattern: '^[A-Za-z0-9-]{1,39}$' });
const poolRole = literals(['pm', 'dev', 'reviewer', 'qa']);
const sharedRole = literals(['planner', 'worker', 'reviewer', 'qa', 'pm', 'dev']);
const provider = literals(['claude-code', 'codex', 'bb', 'claudexor', 'glm', 'kimi']);
const allowedRoles = Type.Array(poolRole, { minItems: 1, maxItems: 4, uniqueItems: true });
const empty = { correlationId };

// ---------------------------------------------------------------------------
// Overview (FR-001): one round-trip situational awareness, aggregate counts only.
// ---------------------------------------------------------------------------

export const FactoryOverviewResponseSchema = Type.Object(
  {
    server: Type.Object(
      {
        version: Type.String({ minLength: 1, maxLength: 64 }),
        uptimeSec: counter,
        listenerProfile: Type.Literal('shared'),
      },
      closed,
    ),
    scopes: Type.Object({ total: counter, enabled: counter }, closed),
    runs: Type.Object(
      { active: counter, paused: counter, needsHuman: counter, starved: counter },
      closed,
    ),
    runners: Type.Object(
      {
        online: counter,
        draining: counter,
        offline: counter,
        capabilities: fleetCapabilityList,
      },
      closed,
    ),
    credentials: Type.Object(
      {
        available: Type.Boolean(),
        activeKeysByProvider: countByKey(),
        activeAccountsByHarness: countByKey(),
      },
      closed,
    ),
  },
  closed,
);
export type FactoryOverview = Static<typeof FactoryOverviewResponseSchema>;

// ---------------------------------------------------------------------------
// GitHub repository scopes
// ---------------------------------------------------------------------------

const scopeFields = {
  scopeId: id,
  integrationId: id,
  installationId: remoteId,
  repositoryId: remoteId,
  owner: Type.String({ minLength: 1, maxLength: 128 }),
  repository: Type.String({ minLength: 1, maxLength: 128 }),
  eligibleLabel: Type.String({ minLength: 1, maxLength: 128 }),
  allowedPoolIds: Type.Array(id, { maxItems: 32, uniqueItems: true }),
  plannerPoolIds: Type.Array(id, { maxItems: 32, uniqueItems: true }),
  requiredChecks: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
    maxItems: 32,
    uniqueItems: true,
  }),
  maxConcurrent: slots,
  enabled: Type.Boolean(),
  acceptedDesignReceiptId: id,
  qaStage: Type.Optional(literals(['required', 'off'])),
  baseBranch: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
  coordinationMode: Type.Optional(literals(['hybrid', 'team_lead'])),
  pactTimeoutSeconds: Type.Optional(
    Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 600 }),
  ),
};
export const FactoryScopeSchema = Type.Object(
  { ...scopeFields, repoScope, revision: counter, createdAt: timestamp, updatedAt: timestamp },
  closed,
);
export type FactoryScope = Static<typeof FactoryScopeSchema>;

const FactoryScopeUpsertInputSchema = Type.Object(
  { correlationId, requestId, ...scopeFields, expectedRevision: counter },
  closed,
);

/** Editable settings never accept repository identity, pool authority or design grants. */
export const FactoryScopeSettingsSchema = Type.Partial(
  Type.Pick(FactoryScopeSchema, [
    'eligibleLabel',
    'requiredChecks',
    'maxConcurrent',
    'enabled',
    'qaStage',
    'baseBranch',
    'coordinationMode',
    'pactTimeoutSeconds',
  ]),
  closed,
);

export const FactoryRepositoryIdentitySchema = Type.Object(
  {
    installationId: remoteId,
    repositoryId: remoteId,
    owner: githubLogin,
    repository: Type.String({ pattern: '^(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,100}$' }),
  },
  closed,
);
export const FactoryRepositorySchema = Type.Object(
  {
    ...FactoryRepositoryIdentitySchema.properties,
    repoScope,
    scopes: Type.Array(FactoryScopeSchema, { maxItems: 1024 }),
  },
  closed,
);
const labelName = Type.String({ minLength: 1, maxLength: 128, pattern: '^[^\\x00-\\x1f\\x7f]+$' });
const labelColor = Type.String({ pattern: '^[0-9a-fA-F]{6}$' });
export const FactoryRepositoryLabelSchema = Type.Object(
  { id: remoteId, name: labelName, color: labelColor, description: nullable(Type.String()) },
  closed,
);

export const ReconcileSummarySchema = Type.Object(
  { alreadyRunning: Type.Boolean(), scopesChecked: counter, issuesAdmitted: counter },
  closed,
);
/** Outcome of a bounded GitHub reconciliation sweep (054 `SharedReconciler`). */
export type ReconcileSummary = Static<typeof ReconcileSummarySchema>;

// ---------------------------------------------------------------------------
// Specialist host invites. The one-time code is returned only by `create`; list
// and revoke views never carry a code or its hash.
// ---------------------------------------------------------------------------

const inviteFields = {
  inviteId: id,
  scopeId: id,
  repoScope,
  allowedRoles,
  allowedCapabilities: Type.Optional(inviteCapabilityList),
  maxSlotsCeiling: slots,
  maxUses: Type.Integer({ minimum: 1, maximum: 32 }),
  usedCount: Type.Integer({ minimum: 0, maximum: 32 }),
  expiresAt: timestamp,
  createdAt: timestamp,
  createdByActorId: id,
  revokedAt: nullable(timestamp),
  status: literals(['active', 'expired', 'revoked', 'exhausted']),
};
export const FactoryInviteSchema = Type.Object(inviteFields, closed);
export type FactoryInvite = Static<typeof FactoryInviteSchema>;

const inviteCreateFields = {
  correlationId,
  allowedRoles,
  allowedCapabilities: Type.Optional(inviteCapabilityList),
  ttlSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 604_800 })),
  maxUses: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
  maxSlotsCeiling: Type.Optional(slots),
};
/** A closed root object (so MCP clients see both selectors as parameters) whose `allOf`
 * constraint enforces exactly one of `repoScope` / `scopeId`. `Value.Check` evaluates
 * `allOf`/`anyOf`/`not` but ignores a bare `oneOf` keyword, hence this shape. */
const FactoryInviteCreateInputSchema = Type.Intersect(
  [
    Type.Object(
      { ...inviteCreateFields, repoScope: Type.Optional(repoScope), scopeId: Type.Optional(id) },
      closed,
    ),
    Type.Union([
      Type.Intersect([Type.Object({ repoScope }), Type.Not(Type.Object({ scopeId: id }))]),
      Type.Intersect([Type.Object({ scopeId: id }), Type.Not(Type.Object({ repoScope }))]),
    ]),
  ],
  { type: 'object' },
);

// ---------------------------------------------------------------------------
// Runners (contributor pool nodes). `draining` is reported explicitly so an
// agent can verify a drain without inferring it from `state`.
// ---------------------------------------------------------------------------

const quotaStateSchema = Type.Object(
  {
    provider,
    state: literals(['ok', 'soft_throttle', 'paused_limit']),
    utilizationPct: nullable(Type.Number({ minimum: 0, maximum: 100 })),
    resetsAt: nullable(timestamp),
    reason: nullable(Type.String({ maxLength: 1024 })),
    updatedAt: timestamp,
  },
  closed,
);

export const FactoryRunnerSchema = Type.Object(
  {
    nodeId: id,
    scopeId: id,
    hostId: id,
    hostLabel: Type.String({ minLength: 1, maxLength: 128 }),
    githubLogin: nullable(githubLogin),
    providers: Type.Array(provider, { minItems: 1, maxItems: 6, uniqueItems: true }),
    roles: Type.Array(sharedRole, { minItems: 1, maxItems: 6, uniqueItems: true }),
    capabilities: Type.Optional(runnerCapabilityList),
    busySlots: Type.Integer({ minimum: 0, maximum: 32 }),
    maxSlots: slots,
    ramAvailableMb: nullable(Type.Integer({ minimum: 0 })),
    state: literals([
      'online',
      'paused_limit',
      'memory_throttled',
      'suspect',
      'draining',
      'offline',
    ]),
    draining: Type.Boolean(),
    quotaStates: Type.Array(quotaStateSchema, { maxItems: 6 }),
    activeAssignments: Type.Array(
      Type.Object(
        { runId: id, taskId: nullable(id), role: Type.String({ minLength: 1, maxLength: 64 }) },
        closed,
      ),
      { maxItems: 32 },
    ),
    lastHeartbeatAt: timestamp,
  },
  closed,
);
export type FactoryRunner = Static<typeof FactoryRunnerSchema>;

// ---------------------------------------------------------------------------
// Crew runs and tasks (native rows remain authoritative; views are metadata only)
// ---------------------------------------------------------------------------

const runState = literals([
  'planning',
  'executing',
  'reviewing',
  'paused',
  'done',
  'stopped',
  'failed',
  'paused_limit',
]);
const waitReason = literals([
  'none',
  'waiting_on_planner',
  'waiting_on_github_author',
  'waiting_on_operator_triage',
  'waiting_on_dependencies',
  'waiting_on_peer_pact',
  'waiting_on_peer_run',
  'waiting_on_worker_slot',
  'waiting_on_reviewer_slot',
  'waiting_on_qa_slot',
  'quota_hibernating',
  'memory_pressure',
  'integration_conflict',
  'silent_member',
]);
const taskState = literals([
  'blocked',
  'ready',
  'claimed',
  'in_progress',
  'completed',
  'failed',
  'needs_human',
]);

export const FactoryRunSummarySchema = Type.Object(
  {
    runId: id,
    scopeId: id,
    title: Type.String({ maxLength: 512 }),
    state: runState,
    bucket: literals(['needs_attention', 'active', 'recent_completed', 'history']),
    stage: literals(['clarifying', 'queued', 'in_dev', 'in_review', 'in_qa', 'delivered']),
    ownerNeeded: Type.Boolean(),
    waitReason,
    counts: Type.Object(
      {
        totalTasks: counter,
        shippedTasks: counter,
        activeTasks: counter,
        blockedTasks: counter,
        needsAuthorTasks: counter,
        needsTriageTasks: counter,
      },
      closed,
    ),
    createdAt: timestamp,
    updatedAt: timestamp,
  },
  closed,
);
export type FactoryRunSummary = Static<typeof FactoryRunSummarySchema>;

export const FactoryTaskSchema = Type.Object(
  {
    taskId: id,
    title: Type.String({ maxLength: 512 }),
    state: taskState,
    attempt: counter,
    role: nullable(Type.String({ minLength: 1, maxLength: 64 })),
    dependsOn: Type.Array(id, { maxItems: 500, uniqueItems: true }),
    updatedAt: timestamp,
  },
  closed,
);
export type FactoryTask = Static<typeof FactoryTaskSchema>;

export const FactoryRunDetailSchema = Type.Object(
  {
    ...FactoryRunSummarySchema.properties,
    brief: Type.String({ maxLength: 262_144 }),
    tasks: Type.Array(FactoryTaskSchema, { maxItems: 500 }),
  },
  closed,
);
export type FactoryRunDetail = Static<typeof FactoryRunDetailSchema>;

// ---------------------------------------------------------------------------
// Credential pool metadata (055 adapters). `fingerprint` is a public derivation
// of a key; ciphertext, IVs, auth tags and raw tokens never cross this boundary.
// ---------------------------------------------------------------------------

export const FactoryKeySchema = Type.Object(
  {
    keyId: id,
    provider: Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._:/-]+$' }),
    label: Type.String({ minLength: 1, maxLength: 128 }),
    fingerprint: Type.String({ minLength: 4, maxLength: 128, pattern: '^\\S+$' }),
    status: literals(['active', 'disabled', 'revoked', 'cooldown', 'budget_exhausted', 'invalid']),
    spentTodayUsd: Type.Number({ minimum: 0 }),
    cooldownUntil: nullable(timestamp),
  },
  closed,
);
export type FactoryKeyStatus = Static<typeof FactoryKeySchema>;

export const FactoryAccountSchema = Type.Object(
  {
    accountId: id,
    hostId: id,
    harness: Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._:/-]+$' }),
    profileId: id,
    enabled: Type.Boolean(),
    quotaState: literals(['ok', 'soft_throttle', 'paused_limit', 'unknown']),
    resetsAt: nullable(timestamp),
  },
  closed,
);
export type FactoryAccountStatus = Static<typeof FactoryAccountSchema>;

type MaybePromise<T> = T | Promise<T>;
/** Correlation context handed to adapters so their own logs align with the audit trail. */
export interface FactoryAdapterContext {
  correlationId: string;
}
/** Optional bridge to 055's `KeyVaultService` / `ClaudexorManager`; absent means the vault is off. */
export interface FactoryCredentialPoolAdapter {
  keys(context: FactoryAdapterContext): MaybePromise<FactoryKeyStatus[]>;
  accounts(context: FactoryAdapterContext): MaybePromise<FactoryAccountStatus[]>;
  setKeyStatus(
    keyId: string,
    status: 'active' | 'disabled',
    context: FactoryAdapterContext,
  ): MaybePromise<FactoryKeyStatus>;
  revokeKey(keyId: string, context: FactoryAdapterContext): MaybePromise<FactoryKeyStatus>;
  setAccountEnabled(
    accountId: string,
    enabled: boolean,
    context: FactoryAdapterContext,
  ): MaybePromise<FactoryAccountStatus>;
}
/** Optional trigger for an immediate bounded GitHub reconciliation sweep. */
export type FactoryReconcileAdapter = (context: FactoryAdapterContext) => Promise<ReconcileSummary>;

// ---------------------------------------------------------------------------
// Operator audit trail
// ---------------------------------------------------------------------------

/** Allowlisted, closed metadata so no action can smuggle vault material into the trail. */
const auditDetail = Type.Object(
  {
    scopeId: Type.Optional(id),
    taskId: Type.Optional(id),
    action: Type.Optional(
      Type.String({ minLength: 1, maxLength: 64, pattern: '^[a-z][a-z0-9_]*$' }),
    ),
    revision: Type.Optional(counter),
    attempt: Type.Optional(counter),
    count: Type.Optional(counter),
    enabled: Type.Optional(Type.Boolean()),
    draining: Type.Optional(Type.Boolean()),
    status: Type.Optional(
      Type.String({ minLength: 1, maxLength: 32, pattern: '^[a-z][a-z0-9_]*$' }),
    ),
  },
  closed,
);
export const FactoryAuditEventSchema = Type.Object(
  {
    eventId: id,
    sequence: counter,
    at: timestamp,
    source: literals(['operator', 'reconciler']),
    action: Type.String({ minLength: 1, maxLength: 128, pattern: '^[a-z][a-z0-9_]*$' }),
    targetType: Type.String({ minLength: 1, maxLength: 64, pattern: '^[a-z][a-z0-9_]*$' }),
    targetId: nullable(id),
    actorUserId: nullable(id),
    outcome: literals(['applied', 'denied']),
    correlationId: id,
    detail: Type.Optional(auditDetail),
  },
  closed,
);
export type FactoryAuditEvent = Static<typeof FactoryAuditEventSchema>;

// ---------------------------------------------------------------------------
// Error envelope: identical on HTTP and MCP for the same failure.
// ---------------------------------------------------------------------------

export const FactoryOperatorErrorCodeSchema = literals([
  'CONSULTATION_UNSUPPORTED',
  'BAD_REQUEST',
  'STALE_REVISION',
  'STALE_ASSIGNMENT',
  'CAPACITY_EXCEEDED',
  'DEPENDENCY_BLOCKED',
  'DESIGN_NOT_ACCEPTED',
  'UNCERTAIN',
  'EXTERNAL_UNAVAILABLE',
  'UNSUPPORTED_CAPABILITY',
  'RATE_LIMITED',
  'UNKNOWN_RECIPIENT',
  'INVALID_BODY',
  'FORBIDDEN',
  'UNAUTHENTICATED',
  'RESERVATION_CONFLICT',
  'INVALID_PLAN',
  'NOT_FOUND',
  'CONFLICT',
  'INTERNAL',
]);
export const FactoryOperatorErrorSchema = Type.Object(
  {
    code: FactoryOperatorErrorCodeSchema,
    message: Type.String({ maxLength: 1024 }),
    correlationId: id,
  },
  closed,
);
export type FactoryOperatorError = Static<typeof FactoryOperatorErrorSchema>;

// ---------------------------------------------------------------------------
// Catalog: 1:1 parity between `/v1/factory/*` routes and `factory_*` MCP tools.
// ---------------------------------------------------------------------------

interface FactoryOperatorToolSpec<I extends TSchema, O extends TSchema> {
  description: string;
  http: { method: 'GET' | 'POST'; path: `/v1/factory/${string}` };
  inputSchema: I;
  outputSchema: O;
}

const tools = {
  factory_overview: {
    description:
      'Compact factory health: server version/uptime, scope, run, runner and credential counts.',
    http: { method: 'GET', path: '/v1/factory/overview' },
    inputSchema: Type.Object(empty, closed),
    outputSchema: FactoryOverviewResponseSchema,
  },
  factory_scopes_list: {
    description: 'List configured GitHub repository scopes with revision and enabled state.',
    http: { method: 'GET', path: '/v1/factory/scopes' },
    inputSchema: Type.Object(empty, closed),
    outputSchema: Type.Object(
      { scopes: Type.Array(FactoryScopeSchema, { maxItems: 1024 }) },
      closed,
    ),
  },
  factory_repositories_list: {
    description:
      'List installed repositories with their configured scopes, including disabled scopes.',
    http: { method: 'GET', path: '/v1/factory/repositories' },
    inputSchema: Type.Object(empty, closed),
    outputSchema: Type.Object(
      { repositories: Type.Array(FactoryRepositorySchema, { maxItems: 1024 }) },
      closed,
    ),
  },
  factory_repository_onboard: {
    description:
      'Resolve and onboard a repository using trusted coordinator defaults and durable authority grants.',
    http: { method: 'POST', path: '/v1/factory/repositories/onboard' },
    inputSchema: Type.Object(
      {
        correlationId,
        requestId,
        repoScope,
        expectedRevision: Type.Literal(0),
        settings: Type.Optional(FactoryScopeSettingsSchema),
      },
      closed,
    ),
    outputSchema: FactoryScopeSchema,
  },
  factory_scope_settings_update: {
    description:
      'Merge editable settings into a scope at the expected revision, preserving its policies.',
    http: { method: 'POST', path: '/v1/factory/scopes/settings' },
    inputSchema: Type.Object(
      {
        correlationId,
        requestId,
        scopeId: id,
        expectedRevision: counter,
        settings: FactoryScopeSettingsSchema,
      },
      closed,
    ),
    outputSchema: FactoryScopeSchema,
  },
  factory_repository_labels_list: {
    description: 'Inspect repository labels for an authorized scope without changing them.',
    http: { method: 'GET', path: '/v1/factory/repositories/labels' },
    inputSchema: Type.Object({ correlationId, scopeId: id }, closed),
    outputSchema: Type.Object(
      { labels: Type.Array(FactoryRepositoryLabelSchema, { maxItems: 1024 }) },
      closed,
    ),
  },
  factory_repository_label_ensure: {
    description:
      'Explicitly create a requested missing label; preserve existing labels and metadata.',
    http: { method: 'POST', path: '/v1/factory/repositories/labels/ensure' },
    inputSchema: Type.Object(
      {
        correlationId,
        scopeId: id,
        name: labelName,
        color: Type.Optional(labelColor),
        description: Type.Optional(Type.String({ maxLength: 1024 })),
      },
      closed,
    ),
    outputSchema: FactoryRepositoryLabelSchema,
  },
  factory_scope_upsert: {
    description: 'Create or update a GitHub repository scope. Repository identity is immutable.',
    http: { method: 'POST', path: '/v1/factory/scopes/upsert' },
    inputSchema: FactoryScopeUpsertInputSchema,
    outputSchema: FactoryScopeSchema,
  },
  factory_scope_disable: {
    description: 'Disable a scope so it admits no new work; existing runs are retained.',
    http: { method: 'POST', path: '/v1/factory/scopes/disable' },
    inputSchema: Type.Object(
      { correlationId, requestId, scopeId: id, expectedRevision: Type.Optional(counter) },
      closed,
    ),
    outputSchema: FactoryScopeSchema,
  },
  factory_reconcile_now: {
    description:
      'Trigger a bounded GitHub reconciliation sweep without waiting for the poll interval.',
    http: { method: 'POST', path: '/v1/factory/reconcile' },
    inputSchema: Type.Object(empty, closed),
    outputSchema: ReconcileSummarySchema,
  },
  factory_invites_list: {
    description: 'List specialist host invites. Never includes invite codes.',
    http: { method: 'GET', path: '/v1/factory/invites' },
    inputSchema: Type.Object(
      { ...empty, scopeId: Type.Optional(id), includeRevoked: Type.Optional(Type.Boolean()) },
      closed,
    ),
    outputSchema: Type.Object(
      { invites: Type.Array(FactoryInviteSchema, { maxItems: 1024 }) },
      closed,
    ),
  },
  factory_invite_create: {
    description:
      'Mint a repository-scoped specialist invite with optional capability tags, TTL and use limit.',
    http: { method: 'POST', path: '/v1/factory/invites/create' },
    inputSchema: FactoryInviteCreateInputSchema,
    outputSchema: Type.Object(
      {
        inviteCode: Type.String({ pattern: '^[A-Za-z0-9_-]{43}$' }),
        inviteUrl: Type.String({ minLength: 1, maxLength: 2048, pattern: '^https?://\\S+$' }),
        installCommand: Type.String({ minLength: 1, maxLength: 4096 }),
        joinCommand: Type.String({ minLength: 1, maxLength: 4096 }),
        invite: FactoryInviteSchema,
      },
      closed,
    ),
  },
  factory_invite_revoke: {
    description: 'Revoke an invite so it can no longer be redeemed.',
    http: { method: 'POST', path: '/v1/factory/invites/revoke' },
    inputSchema: Type.Object({ correlationId, inviteId: id }, closed),
    outputSchema: FactoryInviteSchema,
  },
  factory_runners_list: {
    description: 'List specialist runners with capabilities, slots, quota windows and drain state.',
    http: { method: 'GET', path: '/v1/factory/runners' },
    inputSchema: Type.Object({ ...empty, scopeId: Type.Optional(id) }, closed),
    outputSchema: Type.Object(
      { runners: Type.Array(FactoryRunnerSchema, { maxItems: 1024 }) },
      closed,
    ),
  },
  factory_runner_drain: {
    description:
      'Mark a runner draining (finish active leases, take no new claims) or cancel the drain.',
    http: { method: 'POST', path: '/v1/factory/runners/drain' },
    inputSchema: Type.Object({ correlationId, nodeId: id, draining: Type.Boolean() }, closed),
    outputSchema: FactoryRunnerSchema,
  },
  factory_runner_revoke: {
    description:
      'Revoke a runner session and its credentials so the host can no longer claim work.',
    http: { method: 'POST', path: '/v1/factory/runners/revoke' },
    inputSchema: Type.Object({ correlationId, nodeId: id }, closed),
    outputSchema: Type.Object({ nodeId: id, revokedAt: timestamp }, closed),
  },
  factory_runs_list: {
    description: 'List crew runs with lifecycle bucket, stage, wait reason and task counts.',
    http: { method: 'GET', path: '/v1/factory/runs' },
    inputSchema: Type.Object(
      {
        ...empty,
        scopeId: Type.Optional(id),
        state: Type.Optional(runState),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      },
      closed,
    ),
    outputSchema: Type.Object(
      { runs: Type.Array(FactoryRunSummarySchema, { maxItems: 200 }) },
      closed,
    ),
  },
  factory_run_inspect: {
    description: 'Inspect one run with its brief and per-task state, attempts and dependencies.',
    http: { method: 'GET', path: '/v1/factory/runs/inspect' },
    inputSchema: Type.Object({ correlationId, runId: id }, closed),
    outputSchema: FactoryRunDetailSchema,
  },
  factory_run_control: {
    description: 'Pause, resume or cancel a crew run.',
    http: { method: 'POST', path: '/v1/factory/runs/control' },
    inputSchema: Type.Object(
      { correlationId, runId: id, action: literals(['pause', 'resume', 'cancel']) },
      closed,
    ),
    outputSchema: Type.Object(
      {
        runId: id,
        action: literals(['pause', 'resume', 'cancel']),
        state: runState,
        updatedAt: timestamp,
      },
      closed,
    ),
  },
  factory_task_retry: {
    description: 'Re-queue a needs_human or failed task with optional recorded guidance.',
    http: { method: 'POST', path: '/v1/factory/tasks/retry' },
    inputSchema: Type.Object(
      {
        correlationId,
        runId: id,
        taskId: id,
        guidance: Type.Optional(Type.String({ minLength: 1, maxLength: 8192, pattern: '\\S' })),
      },
      closed,
    ),
    outputSchema: Type.Object(
      {
        runId: id,
        taskId: id,
        state: taskState,
        attempt: counter,
        guidance: nullable(Type.String({ maxLength: 8192 })),
        updatedAt: timestamp,
      },
      closed,
    ),
  },
  factory_credentials_status: {
    description:
      'Credential pool metadata only: key fingerprints/status/spend and OAuth account quota. Never raw secrets.',
    http: { method: 'GET', path: '/v1/factory/credentials/status' },
    inputSchema: Type.Object(empty, closed),
    outputSchema: Type.Object(
      {
        available: Type.Boolean(),
        keys: Type.Array(FactoryKeySchema, { maxItems: 1024 }),
        accounts: Type.Array(FactoryAccountSchema, { maxItems: 1024 }),
      },
      closed,
    ),
  },
  factory_key_set_status: {
    description: 'Enable or disable a vaulted key without revealing it.',
    http: { method: 'POST', path: '/v1/factory/credentials/keys/status' },
    inputSchema: Type.Object(
      { correlationId, keyId: id, status: literals(['active', 'disabled']) },
      closed,
    ),
    outputSchema: FactoryKeySchema,
  },
  factory_key_revoke: {
    description: 'Revoke a vaulted key so it is never used again.',
    http: { method: 'POST', path: '/v1/factory/credentials/keys/revoke' },
    inputSchema: Type.Object({ correlationId, keyId: id }, closed),
    outputSchema: FactoryKeySchema,
  },
  factory_account_set_enabled: {
    description: 'Enable or disable an OAuth account in the pool.',
    http: { method: 'POST', path: '/v1/factory/credentials/accounts/enabled' },
    inputSchema: Type.Object({ correlationId, accountId: id, enabled: Type.Boolean() }, closed),
    outputSchema: FactoryAccountSchema,
  },
  factory_audit_tail: {
    description: 'Recent operator and reconciler audit events, newest first, bounded to 100.',
    http: { method: 'GET', path: '/v1/factory/audit/tail' },
    inputSchema: Type.Object(
      { ...empty, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) },
      closed,
    ),
    outputSchema: Type.Object(
      { events: Type.Array(FactoryAuditEventSchema, { maxItems: 100 }) },
      closed,
    ),
  },
  factory_verification_recheck: {
    description:
      'Preview or schedule one verification-only legacy recheck bound to exact candidate digests and priorReviewId.',
    http: { method: 'POST', path: '/v1/factory/verification/recheck' },
    inputSchema: Type.Object(
      {
        correlationId,
        requestId: id,
        dryRun: Type.Boolean(),
        confirmVerificationOnly: Type.Boolean(),
        scopeId: id,
        runId: id,
        taskId: id,
        expectedRevision: counter,
        expectedTaskAttempt: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
        sourceAttempt: counter,
        priorReviewId: id,
        originalProducerMemberId: id,
        originalProducerUserId: id,
        baseSha: Type.String({ pattern: '^[0-9a-f]{40,64}$' }),
        commitSha: Type.String({ pattern: '^[0-9a-f]{40,64}$' }),
        treeSha: Type.String({ pattern: '^[0-9a-f]{40,64}$' }),
        sourceDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
        checksDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
        policyDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
        reason: Type.Optional(
          Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\x00-\\x1f\\x7f]*$' }),
        ),
      },
      closed,
    ),
    outputSchema: Type.Object(
      {
        mode: literals(['dry_run', 'execute']),
        eligible: Type.Boolean(),
        outcome: literals(['eligible', 'denied', 'scheduled', 'replayed']),
        replayed: Type.Boolean(),
        scopeId: id,
        runId: id,
        taskId: id,
        sourceAttempt: counter,
        expectedTaskAttempt: counter,
        priorReviewId: id,
        revision: counter,
        recheckId: nullable(id),
        bundleTransferKey: nullable(Type.String({ minLength: 1, maxLength: 256 })),
        requiredCheckCount: counter,
        verificationJobIds: Type.Array(Type.String({ pattern: '^[a-f0-9]{64}$' }), {
          maxItems: 32,
          uniqueItems: true,
        }),
        denialCode: nullable(FactoryOperatorErrorCodeSchema),
        denialReason: nullable(
          Type.String({ minLength: 1, maxLength: 64, pattern: '^[a-z][a-z0-9_]*$' }),
        ),
        requiresFreshIndependentReview: Type.Literal(true),
        requiresIntegratedQa: Type.Boolean(),
        nextAction: Type.String({ minLength: 1, maxLength: 256 }),
        auditEventId: nullable(id),
      },
      closed,
    ),
  },
} satisfies Record<string, FactoryOperatorToolSpec<TSchema, TSchema>>;

export type FactoryOperatorToolName = keyof typeof tools;
export type FactoryOperatorInputs = {
  [K in FactoryOperatorToolName]: Static<(typeof tools)[K]['inputSchema']>;
};
export type FactoryOperatorOutputs = {
  [K in FactoryOperatorToolName]: Static<(typeof tools)[K]['outputSchema']>;
};

export interface FactoryOperatorTool<K extends FactoryOperatorToolName = FactoryOperatorToolName> {
  name: K;
  description: string;
  http: { method: 'GET' | 'POST'; path: `/v1/factory/${string}` };
  inputSchema: TSchema;
  outputSchema: TSchema;
}

export const factoryOperatorToolNames: readonly FactoryOperatorToolName[] = Object.freeze(
  Object.keys(tools) as FactoryOperatorToolName[],
);
export const factoryOperatorCatalog: readonly FactoryOperatorTool[] = Object.freeze(
  factoryOperatorToolNames.map((name) => Object.freeze({ name, ...tools[name] })),
);

/** Same strict validator for HTTP and MCP; narrows `unknown` before any service logic. */
export function parseFactoryOperatorInput<K extends FactoryOperatorToolName>(
  tool: K,
  raw: unknown,
): FactoryOperatorInputs[K] {
  if (!Value.Check(tools[tool].inputSchema, raw))
    throw new PostboxError('BAD_REQUEST', 'invalid factory operator request');
  return raw as unknown as FactoryOperatorInputs[K];
}

/**
 * Field names that must never appear in a factory tool argument or response.
 * Checked recursively so a nested adapter payload cannot smuggle vault material
 * past the closed schemas above (SC-003).
 */
export const FACTORY_SECRET_FIELDS: ReadonlySet<string> = new Set([
  'ciphertext',
  'authtag',
  'iv',
  'token',
  'tokenhash',
  'bearer',
  'authorization',
  'apikey',
  'privatekey',
  'pem',
  'secret',
  'clientsecret',
  'refreshtoken',
  'accesstoken',
  'codehash',
]);
export function containsSecretField(value: unknown, depth = 0): boolean {
  if (depth > 16 || !value || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, entry]) =>
      FACTORY_SECRET_FIELDS.has(key.toLowerCase()) || containsSecretField(entry, depth + 1),
  );
}
