/**
 * Central Credential Plane domain contracts (spec 055).
 *
 * Freezes the cross-track wire & store interfaces for the encrypted API key
 * vault, the rotating `glm`/`kimi` LLM gateway, and the managed Claudexor
 * account pool so parallel crews (054 portal auth, 056 specialist hosts) import
 * identical types without colliding on shared files.
 *
 * Auth surfaces are deliberately decoupled: the 054 `PortalAuthService` and the
 * runner bearer credential store are injected through `PortalSessionGuard` and
 * `RunnerTokenAuthenticator` instead of being imported, so 055 compiles and
 * passes standalone while 054 lands in a parallel worktree.
 *
 * This module stays free of server-side imports (logging, database, HTTP): the
 * runner client bundle imports the pure Claudexor helpers at the bottom of this
 * file through the `claudexor` provider driver.
 */
import { PostboxError } from './errors';

// ---------------------------------------------------------------------------
// Encrypted API Key Vault (055 FR-001, FR-002)
// ---------------------------------------------------------------------------

/** API-key backed upstream providers pooled by the vault. */
export const VAULT_API_KEY_PROVIDERS = ['glm', 'kimi', 'anthropic', 'openai'] as const;
export type VaultApiKeyProvider = (typeof VAULT_API_KEY_PROVIDERS)[number];

/** Rotation state of a vault key. Only `active` keys are selected for dispatch. */
export const VAULT_API_KEY_STATUSES = [
  'active',
  'cooldown',
  'disabled',
  'budget_exhausted',
  'invalid',
] as const;
export type VaultApiKeyStatus = (typeof VAULT_API_KEY_STATUSES)[number];

/** Machine-readable reason a key left `active` (stored as `last_error_code`). */
export type VaultKeyErrorCode =
  'rate_limited' | 'invalid_key' | 'upstream_error' | 'budget_exhausted' | 'disabled';

/**
 * Metadata-only view of a stored key. This is the only shape ever returned by
 * services or HTTP: `iv`, `authTag`, `ciphertext` and raw key bytes stay inside
 * `KeyVaultService` and the `vault_api_keys` row.
 */
export interface VaultApiKeyRecord {
  keyId: string;
  provider: VaultApiKeyProvider;
  label: string;
  ownerGithubUserId: string;
  ownerGithubLogin: string;
  /** Non-reversible hint: the last four characters of the key. */
  fingerprint: string;
  status: VaultApiKeyStatus;
  dailyBudgetUsd: number | null;
  /** Optional requests-per-minute cap (US1); null means uncapped. */
  rpmCap: number | null;
  spentTodayUsd: number;
  /** UTC calendar day (`YYYY-MM-DD`) that `spentTodayUsd` belongs to. */
  spentDayUtc: string;
  cooldownUntil: string | null;
  lastErrorCode: VaultKeyErrorCode | null;
  createdAt: string;
  updatedAt: string;
}

/** Write-only input for adding a key; `apiKey` is never echoed back or logged. */
export interface VaultApiKeyCreateInput {
  provider: VaultApiKeyProvider;
  apiKey: string;
  label?: string;
  dailyBudgetUsd?: number | null;
  rpmCap?: number | null;
  ownerGithubUserId: string;
  ownerGithubLogin: string;
}

/** Mutable metadata for `setStatus` / label / budget updates. */
export interface VaultApiKeyPatch {
  status?: 'active' | 'disabled';
  label?: string;
  dailyBudgetUsd?: number | null;
  rpmCap?: number | null;
}

/**
 * Plaintext key material resolved for one in-process upstream dispatch. Never
 * serialized, logged, persisted, or returned over HTTP.
 */
export interface VaultSelectedKey {
  readonly record: VaultApiKeyRecord;
  readonly apiKey: string;
}

/** Wire protocol spoken by an upstream endpoint. */
export type VaultUpstreamProtocol = 'anthropic-messages' | 'openai-chat';

/** How the upstream expects the API key to be presented. */
export type VaultUpstreamAuthStyle = 'x-api-key' | 'bearer';

/** Reference USD-per-million-token rates: `[input, cachedInput, output]`. */
export type VaultCostRates = readonly [input: number, cached: number, output: number];

export interface VaultUpstreamPreset {
  readonly provider: VaultApiKeyProvider;
  readonly protocol: VaultUpstreamProtocol;
  readonly baseUrl: string;
  readonly authStyle: VaultUpstreamAuthStyle;
  /** Model used when a runner request omits one. */
  readonly defaultModel: string;
  readonly costRates: VaultCostRates;
}

/** Operator overrides of upstream base URLs from `coordinator.json`. */
export type VaultUpstreamOverrides = Partial<Record<VaultApiKeyProvider, string>>;

/** Default upstream presets (055 FR-002). Base URLs are operator-overridable. */
export const VAULT_UPSTREAM_PRESETS: Readonly<Record<VaultApiKeyProvider, VaultUpstreamPreset>> = {
  glm: {
    provider: 'glm',
    protocol: 'anthropic-messages',
    baseUrl: 'https://api.z.ai/api/anthropic',
    authStyle: 'bearer',
    defaultModel: 'glm-4.6',
    costRates: [0.6, 0.11, 2.2],
  },
  kimi: {
    provider: 'kimi',
    protocol: 'anthropic-messages',
    baseUrl: 'https://api.kimi.com/anthropic',
    authStyle: 'bearer',
    defaultModel: 'kimi-k2-thinking',
    costRates: [0.6, 0.15, 2.5],
  },
  anthropic: {
    provider: 'anthropic',
    protocol: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    authStyle: 'x-api-key',
    defaultModel: 'claude-sonnet-4-5',
    costRates: [3, 0.3, 15],
  },
  openai: {
    provider: 'openai',
    protocol: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    authStyle: 'bearer',
    defaultModel: 'gpt-5',
    costRates: [1.25, 0.125, 10],
  },
};

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/;

/** Hosts that must never be reached as an upstream: metadata, link-local, unspecified, IPv4-mapped. */
const BLOCKED_HOST =
  /^(?:0\.0\.0\.0|169\.254(?:\.\d{1,3}){2}|::|fe80(?::[0-9a-f]{0,4}){0,7}|::ffff(?::[0-9a-f]{1,4}){0,2})$/i;

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

/**
 * SSRF policy for operator-supplied upstream base URLs (055 FR-002): HTTPS
 * only, except plain HTTP to loopback which is permitted solely for tests.
 * Credentials in the URL, query strings, fragments, link-local/metadata
 * addresses and unspecified hosts are always rejected.
 */
export function isAcceptableUpstreamUrl(
  value: string,
  options: { allowLoopback: boolean },
): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.search !== '' || url.hash !== '') return false;
  const host = normalizeHost(url.hostname);
  if (host === '' || BLOCKED_HOST.test(host)) return false;
  if (url.protocol === 'http:') return options.allowLoopback && LOOPBACK_HOST.test(host);
  return true;
}

/** Strip a single trailing slash so preset and override URLs join consistently. */
export function normalizeUpstreamBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
}

export function isVaultApiKeyProvider(value: unknown): value is VaultApiKeyProvider {
  return (
    typeof value === 'string' && (VAULT_API_KEY_PROVIDERS as readonly string[]).includes(value)
  );
}

// ---------------------------------------------------------------------------
// Rotating LLM Gateway accounting (055 FR-003)
// ---------------------------------------------------------------------------

/** Wire protocol of a gateway route, mirrored from the upstream preset. */
export type LlmGatewayProtocol = VaultUpstreamProtocol;

/** One accounting row: tokens and cost charged to a key for a run. */
export interface VaultUsageRecordInput {
  keyId: string;
  provider: VaultApiKeyProvider;
  runId: string | null;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  costUsd: number;
}

/** Aggregate, secret-free pool health for one provider. */
export interface LlmProviderPoolHealth {
  provider: VaultApiKeyProvider;
  active: number;
  cooldown: number;
  budgetExhausted: number;
  disabled: number;
  invalid: number;
  /** Earliest `cooldownUntil` across cooling keys; null when none are cooling. */
  earliestCooldownUntil: string | null;
  spentTodayUsd: number;
}

// ---------------------------------------------------------------------------
// Managed Claudexor account pool (055 FR-005, FR-006)
// ---------------------------------------------------------------------------

/** Vendor harnesses pooled by the pinned Claudexor runtime. */
export const CLAUDEXOR_HARNESSES = ['claude', 'codex', 'agy'] as const;
export type ClaudexorHarness = (typeof CLAUDEXOR_HARNESSES)[number];

/** Quota window state reported for a managed account. */
export const MANAGED_OAUTH_QUOTA_STATES = [
  'ok',
  'soft_throttle',
  'paused_limit',
  'unknown',
] as const;
export type ManagedOAuthQuotaState = (typeof MANAGED_OAUTH_QUOTA_STATES)[number];

/** Portal-driven OAuth onboarding job for one `(hostId, harness, profileId)`. */
export const OAUTH_LOGIN_JOB_STATUSES = [
  'starting',
  'awaiting_user',
  'verifying',
  'completed',
  'failed',
  'cancelled',
] as const;
export type OAuthLoginJobStatus = (typeof OAUTH_LOGIN_JOB_STATUSES)[number];

/** Server-side deadline for abandoned browser tabs (055 Edge Cases). */
export const OAUTH_LOGIN_JOB_TTL_MS = 10 * 60_000;

export interface ManagedOAuthAccountRecord {
  accountId: string;
  hostId: string;
  harness: ClaudexorHarness;
  profileId: string;
  ownerGithubUserId: string;
  ownerGithubLogin: string;
  enabled: boolean;
  quotaState: ManagedOAuthQuotaState;
  resetsAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Aggregate, secret-free account-pool health for one harness (operator view). */
export interface OAuthHarnessPoolHealth {
  harness: ClaudexorHarness;
  enabledAccounts: number;
  pausedLimitAccounts: number;
  /** Earliest `resetsAt` across paused accounts; null when none are paused. */
  earliestResetsAt: string | null;
}

export interface OAuthLoginJob {
  jobId: string;
  hostId: string;
  harness: ClaudexorHarness;
  profileId: string;
  ownerGithubUserId: string;
  status: OAuthLoginJobStatus;
  /** Vendor authorization URL to open in the browser; never contains tokens. */
  authUrl: string | null;
  /** One-time device-flow code shown to the user. */
  userCode: string | null;
  /** True when the user must paste the redirected callback URL back. */
  expectsCallbackPaste: boolean;
  /** Secret-free failure reason when `status === 'failed'`. */
  errorMessage: string | null;
  expiresAt: string;
}

/** Exact pinned release closure of the embedded Claudexor runtime. */
export interface ClaudexorRuntimePin {
  version: string;
  buildSha: string;
  sha256: string;
}

export function isClaudexorHarness(value: unknown): value is ClaudexorHarness {
  return typeof value === 'string' && (CLAUDEXOR_HARNESSES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Decoupled auth surfaces (054 boundary; never import portal-auth here)
// ---------------------------------------------------------------------------

export type PortalRole = 'contributor' | 'operator';

/** Verified GitHub-backed portal session resolved from the signed cookie. */
export interface PortalSession {
  sessionId: string;
  githubUserId: string;
  githubLogin: string;
  role: PortalRole;
  /** Token bound to the session for double-submit CSRF checks on mutations. */
  csrfToken?: string;
}

/** Framework-agnostic request facts the guard needs; adapters map Fastify here. */
export interface PortalRequestAuth {
  readonly method: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

/** HTTP methods that mutate state and therefore require CSRF verification. */
export const PORTAL_MUTATING_METHODS: ReadonlySet<string> = new Set([
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

export function isPortalMutation(method: string): boolean {
  return PORTAL_MUTATING_METHODS.has(method.toUpperCase());
}

/**
 * Injected 054 boundary. Implementations authenticate the signed portal cookie
 * and enforce CSRF on mutating methods, throwing `UNAUTHENTICATED` for missing
 * or revoked sessions and `FORBIDDEN` when Origin / CSRF validation fails,
 * before any store or credential service is touched.
 */
export interface PortalSessionGuard {
  authenticate(request: PortalRequestAuth): Promise<PortalSession>;
}

/** Identity resolved from a scoped Postbox runner bearer token. */
export interface RunnerAuthPrincipal {
  readonly credentialId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly poolId: string | null;
  readonly scopeIds: readonly string[];
  /** Providers this runner may reach through the gateway; null means every vault provider. */
  readonly allowedProviders: readonly VaultApiKeyProvider[] | null;
}

/**
 * Injected runner bearer boundary. Implementations reject missing, unknown or
 * revoked tokens with `UNAUTHENTICATED` and never expose the raw token.
 */
export interface RunnerTokenAuthenticator {
  authenticate(bearerToken: string | undefined): Promise<RunnerAuthPrincipal>;
}

// ---------------------------------------------------------------------------
// Pure Claudexor helpers shared by the coordinator service and the runner
// driver. They live here, away from the manager's logger, so the client bundle
// never pulls server logging in.
// ---------------------------------------------------------------------------

/** Longest redacted diagnostic kept before truncation. */
export const MAX_ERROR_MESSAGE = 512;

/** Hosts an explicitly configured `claudexord` daemon may be attached on. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
  '::1',
]);

/** [pattern, replacement]: the replacement keeps the harmless prefix and hides only the secret. */
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  // OAuth / credential `key=value` and `key: value` forms (any word boundary).
  [
    /\b((?:access|refresh|id)_token|client_secret|api[_-]?key|password|passwd|secret|token|device_code)\b(["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{6,}/gi,
    '$1$2[redacted]',
  ],
  // A one-time OAuth `code=` value; `code: ABCD` display codes are left intact.
  [/\b(code=)[^&\s'"]+/gi, '$1[redacted]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]'],
  // Same credential shapes the deterministic 037/048 secret guard flags.
  [
    /\b(?:sk-(?:ant|proj)-[\w-]{16,}|ghp_[a-z0-9]{20,}|github_pat_\w{20,}|AKIA[A-Z0-9]{16}|xoxb-[a-z0-9-]{12,})\b/g,
    '[redacted]',
  ],
  [
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    '[redacted]',
  ],
];

/** Replace credential-shaped fragments with a fixed marker. Never throws. */
export function redact(text: string): string {
  let output = text;
  for (const [pattern, replacement] of SECRET_PATTERNS)
    output = output.replace(pattern, replacement);
  return output;
}

/** Redact, flatten control characters and bound a diagnostic. */
export function redactSnippet(text: string, max = MAX_ERROR_MESSAGE): string {
  const flat = redact(text)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Normalize an explicit loopback HTTP daemon origin; anything else is a `BAD_REQUEST`. */
export function loopbackBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PostboxError('BAD_REQUEST', 'invalid claudexor daemon url');
  }
  if (
    url.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.pathname !== '/'
  )
    throw new PostboxError('BAD_REQUEST', 'claudexor daemon url must be a loopback http origin');
  return url.origin;
}
