import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { PostboxError } from '../domain/errors';
import {
  CLAUDEXOR_HARNESSES,
  MANAGED_OAUTH_QUOTA_STATES,
  OAUTH_LOGIN_JOB_STATUSES,
  VAULT_API_KEY_PROVIDERS,
  VAULT_API_KEY_STATUSES,
} from '../domain/credential-plane';
import { conforms } from './validation';

/**
 * Strict HTTP contracts for the central credential plane (055 FR-003, FR-007).
 * Every object is closed (`additionalProperties: false`) so secret material or
 * operator-only fields can never ride along inside an unvalidated property.
 */

const closed = { additionalProperties: false };
const id = Type.String({ minLength: 1, maxLength: 128 });
const timestamp = Type.String({
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$',
});
const nullableTimestamp = Type.Union([timestamp, Type.Null()]);
const utcDay = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const printable = '^[^\\u0000-\\u001f\\u007f]*$';
const maxUsd = 1_000_000;

/** Closed union of the domain literal values; `Static` is the domain union. */
const literals = <T extends string>(values: readonly T[]) =>
  Type.Union(values.map((value) => Type.Literal(value)));

const provider = literals(VAULT_API_KEY_PROVIDERS);
const keyStatus = literals(VAULT_API_KEY_STATUSES);
const harness = literals(CLAUDEXOR_HARNESSES);
const quotaState = literals(MANAGED_OAUTH_QUOTA_STATES);
const jobStatus = literals(OAUTH_LOGIN_JOB_STATUSES);

const label = Type.String({ minLength: 1, maxLength: 128, pattern: printable });
const budgetUsd = Type.Number({ minimum: 0.01, maximum: maxUsd });
const spentUsd = Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
/** Optional requests-per-minute cap (US1): a positive integer; null means uncapped. */
const rpmCap = Type.Integer({ minimum: 1, maximum: 1_000_000 });
const profileId = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
});
const secret = { minLength: 1, maxLength: 4096, pattern: '^\\S+$' } as const;
const url = { minLength: 8, maxLength: 2048, pattern: '^https?://' } as const;

// ---------------------------------------------------------------------------
// Vault keys
// ---------------------------------------------------------------------------

export const addVaultKeySchema = Type.Object(
  {
    provider,
    apiKey: Type.String(secret),
    label: Type.Optional(label),
    dailyBudgetUsd: Type.Optional(budgetUsd),
    rpmCap: Type.Optional(rpmCap),
  },
  closed,
);
export type AddVaultKeyInput = Static<typeof addVaultKeySchema>;

/** At least one mutable field is required so an empty PATCH is a `BAD_REQUEST`, not a silent no-op. */
export const patchVaultKeySchema = Type.Object(
  {
    status: Type.Optional(Type.Union([Type.Literal('active'), Type.Literal('disabled')])),
    label: Type.Optional(label),
    dailyBudgetUsd: Type.Optional(Type.Union([budgetUsd, Type.Null()])),
    rpmCap: Type.Optional(Type.Union([rpmCap, Type.Null()])),
  },
  { ...closed, minProperties: 1 },
);
export type PatchVaultKeyInput = Static<typeof patchVaultKeySchema>;

/** Metadata-only key view (055 Key Entities `VaultApiKeyRecord`). */
export const vaultKeyViewSchema = Type.Object(
  {
    keyId: id,
    provider,
    label: Type.String(),
    ownerGithubUserId: Type.String({ minLength: 1 }),
    ownerGithubLogin: Type.String({ minLength: 1 }),
    fingerprint: Type.String({ minLength: 1, maxLength: 64 }),
    status: keyStatus,
    dailyBudgetUsd: Type.Union([budgetUsd, Type.Null()]),
    rpmCap: Type.Union([rpmCap, Type.Null()]),
    spentTodayUsd: spentUsd,
    spentDayUtc: utcDay,
    cooldownUntil: nullableTimestamp,
    lastErrorCode: Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
    createdAt: timestamp,
    updatedAt: timestamp,
  },
  closed,
);
export type VaultKeyView = Static<typeof vaultKeyViewSchema>;

/** Aggregate, secret-free pool health for one provider. */
export const llmProviderPoolHealthSchema = Type.Object(
  {
    provider,
    active: Type.Integer({ minimum: 0 }),
    cooldown: Type.Integer({ minimum: 0 }),
    budgetExhausted: Type.Integer({ minimum: 0 }),
    disabled: Type.Integer({ minimum: 0 }),
    invalid: Type.Integer({ minimum: 0 }),
    earliestCooldownUntil: nullableTimestamp,
    spentTodayUsd: spentUsd,
  },
  closed,
);
export type LlmProviderPoolHealthView = Static<typeof llmProviderPoolHealthSchema>;

/**
 * GET /v1/portal/keys response. Closed: contributor sessions receive only
 * their `keys`; operator sessions additionally receive aggregate, secret-free
 * `poolHealth` (FR-007). The optional field is omitted, never null, for
 * contributors so health is never leaked to non-operators.
 */
export const vaultKeyListResponseSchema = Type.Object(
  {
    keys: Type.Array(vaultKeyViewSchema, { maxItems: 1000 }),
    poolHealth: Type.Optional(Type.Array(llmProviderPoolHealthSchema, { maxItems: 4 })),
  },
  closed,
);
export type VaultKeyListResponse = Static<typeof vaultKeyListResponseSchema>;

/** Operator override of upstream base URLs from `coordinator.json` (FR-002). */
export const vaultUpstreamOverridesSchema = Type.Object(
  {
    glm: Type.Optional(Type.String(url)),
    kimi: Type.Optional(Type.String(url)),
    anthropic: Type.Optional(Type.String(url)),
    openai: Type.Optional(Type.String(url)),
  },
  closed,
);
export type VaultUpstreamOverrideInput = Static<typeof vaultUpstreamOverridesSchema>;

// ---------------------------------------------------------------------------
// Managed OAuth accounts & login jobs
// ---------------------------------------------------------------------------

export const startOAuthLoginSchema = Type.Object(
  {
    harness,
    profileId,
    targetHostId: Type.Optional(id),
  },
  closed,
);
export type StartOAuthLoginInput = Static<typeof startOAuthLoginSchema>;

export const oauthCallbackSchema = Type.Union(
  [
    Type.Object({ callbackUrl: Type.String(url) }, closed),
    Type.Object({ code: Type.String(secret) }, closed),
  ],
  { type: 'object' },
);
export type OAuthCallbackInput = Static<typeof oauthCallbackSchema>;

export const patchOAuthAccountSchema = Type.Object({ enabled: Type.Boolean() }, closed);
export type PatchOAuthAccountInput = Static<typeof patchOAuthAccountSchema>;

export const managedOAuthAccountViewSchema = Type.Object(
  {
    accountId: id,
    hostId: id,
    harness,
    profileId,
    ownerGithubUserId: Type.String({ minLength: 1 }),
    ownerGithubLogin: Type.String({ minLength: 1 }),
    enabled: Type.Boolean(),
    quotaState,
    resetsAt: nullableTimestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  },
  closed,
);
export type ManagedOAuthAccountView = Static<typeof managedOAuthAccountViewSchema>;

/** Aggregate, secret-free account-pool health for one harness (operator view). */
export const oauthHarnessPoolHealthSchema = Type.Object(
  {
    harness,
    enabledAccounts: Type.Integer({ minimum: 0 }),
    pausedLimitAccounts: Type.Integer({ minimum: 0 }),
    earliestResetsAt: nullableTimestamp,
  },
  closed,
);

/**
 * GET /v1/portal/accounts response. Closed: contributor sessions receive only
 * their `accounts`; operator sessions additionally receive per-harness
 * `poolHealth` (FR-007), omitted rather than null for contributors.
 */
export const managedOAuthAccountListResponseSchema = Type.Object(
  {
    accounts: Type.Array(managedOAuthAccountViewSchema, { maxItems: 1000 }),
    poolHealth: Type.Optional(Type.Array(oauthHarnessPoolHealthSchema, { maxItems: 3 })),
  },
  closed,
);
export type ManagedOAuthAccountListResponse = Static<typeof managedOAuthAccountListResponseSchema>;

export const oauthLoginJobSchema = Type.Object(
  {
    jobId: id,
    hostId: id,
    harness,
    profileId,
    ownerGithubUserId: Type.String({ minLength: 1 }),
    status: jobStatus,
    authUrl: Type.Union([Type.String(url), Type.Null()]),
    userCode: Type.Union([Type.String({ minLength: 1, maxLength: 256 }), Type.Null()]),
    expectsCallbackPaste: Type.Boolean(),
    errorMessage: Type.Union([Type.String({ maxLength: 512 }), Type.Null()]),
    expiresAt: timestamp,
  },
  closed,
);
export type OAuthLoginJobView = Static<typeof oauthLoginJobSchema>;

export const claudexorPinSchema = Type.Object(
  {
    version: Type.String({ pattern: '^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$' }),
    buildSha: Type.String({ pattern: '^[a-f0-9]{40}$' }),
    sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  },
  closed,
);
export type ClaudexorPinInput = Static<typeof claudexorPinSchema>;

// ---------------------------------------------------------------------------
// Route table (paths mirror FR-003 & FR-007; `app.ts` mounts under `shared`)
// ---------------------------------------------------------------------------

export const credentialPlaneContract = {
  llmMessages: { method: 'POST', path: '/v1/llm/:provider/v1/messages' },
  llmChatCompletions: { method: 'POST', path: '/v1/llm/:provider/v1/chat/completions' },
  listKeys: {
    method: 'GET',
    path: '/v1/portal/keys',
    outputSchema: vaultKeyListResponseSchema,
  },
  addKey: {
    method: 'POST',
    path: '/v1/portal/keys',
    inputSchema: addVaultKeySchema,
    outputSchema: vaultKeyViewSchema,
  },
  patchKey: {
    method: 'PATCH',
    path: '/v1/portal/keys/:keyId',
    inputSchema: patchVaultKeySchema,
    outputSchema: vaultKeyViewSchema,
  },
  revokeKey: { method: 'DELETE', path: '/v1/portal/keys/:keyId' },
  listAccounts: {
    method: 'GET',
    path: '/v1/portal/accounts',
    outputSchema: managedOAuthAccountListResponseSchema,
  },
  startLogin: {
    method: 'POST',
    path: '/v1/portal/accounts/login',
    inputSchema: startOAuthLoginSchema,
    outputSchema: oauthLoginJobSchema,
  },
  getLoginJob: {
    method: 'GET',
    path: '/v1/portal/accounts/login/:jobId',
    outputSchema: oauthLoginJobSchema,
  },
  submitLoginCallback: {
    method: 'POST',
    path: '/v1/portal/accounts/login/:jobId/callback',
    inputSchema: oauthCallbackSchema,
    outputSchema: oauthLoginJobSchema,
  },
  cancelLogin: {
    method: 'POST',
    path: '/v1/portal/accounts/login/:jobId/cancel',
    outputSchema: oauthLoginJobSchema,
  },
  patchAccount: {
    method: 'PATCH',
    path: '/v1/portal/accounts/:accountId',
    inputSchema: patchOAuthAccountSchema,
    outputSchema: managedOAuthAccountViewSchema,
  },
  deleteAccount: { method: 'DELETE', path: '/v1/portal/accounts/:accountId' },
} as const;

/**
 * Validate an untrusted request body against a closed contract. Uses the Ajv
 * path (`conforms`) because JSON Schema length limits count Unicode code
 * points, which `Value.Check` cannot verify faithfully.
 */
export function parseCredentialPlaneInput<S extends TSchema>(schema: S, value: unknown): Static<S> {
  if (!conforms(schema, value))
    throw new PostboxError('BAD_REQUEST', 'invalid credential plane request');
  return value as Static<S>;
}
