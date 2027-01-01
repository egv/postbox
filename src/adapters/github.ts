import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import type { Clock } from '../domain/clock';
import { systemClock } from '../domain/clock';
import { PostboxError, type ErrorCode } from '../domain/errors';
import type {
  CanonicalGitHubStageLabel,
  SharedGitHubComment,
  SharedGitHubExtendedApi,
  SharedGitHubIssueDetails,
  SharedGitHubMergeResult,
  SharedGitHubPullRequest,
  SharedGitHubPullRequestInput,
  SharedGitHubPullRequestStatus,
  SharedRepositoryIdentity,
} from '../domain/shared';

export interface GitHubConfiguration {
  baseUrl: string;
  appId: string;
  appSlug: string;
  privateKey: string;
  apiVersion?: string;
  maxPages?: number;
  tokenCacheTtlMs?: number;
}
export interface GitHubIssue {
  id: string;
  number: number;
  title: string;
  /** Validated browser URL supplied by GitHub; absent when unavailable or invalid. */
  htmlUrl?: string;
  body: string;
  labels: string[];
  state: string;
  pullRequest: boolean;
  appCreator: boolean;
}
export interface GitHubComment {
  id: string;
  body: string;
  appCreator: boolean;
}
export interface GitHubRepositoryLabel {
  id: string;
  name: string;
  color: string;
  description: string | null;
}
export interface GitHubRepositoryLabelInput {
  name: string;
  color?: string;
  description?: string;
}
interface TrustedBotIdentity {
  readonly id: string;
  readonly login: string;
  readonly type: 'Bot';
}
interface CachedInstallationToken {
  readonly token: string;
  readonly expiresAtMs: number;
}
interface CachedEligibleIssuePage {
  readonly etag: string;
  readonly issues: readonly GitHubIssue[];
  readonly next: boolean;
}
interface CachedIssue {
  readonly etag: string;
  readonly path: string;
  readonly issue: GitHubIssue;
}
interface CachedIntegrationRevision {
  readonly etag: string;
  readonly path: string;
  readonly headSha: string;
  readonly treeSha: string;
}
interface CachedPullRequestPage {
  readonly etag: string;
  readonly prs: readonly SharedGitHubPullRequest[];
  readonly next: boolean;
}
type TokenProfile = 'issues' | 'pipeline';

const DEFAULT_TOKEN_CACHE_TTL_MS = 55 * 60_000;
const TOKEN_EXPIRY_SAFETY_MARGIN_MS = 5 * 60_000;
const MAX_ETAG_CACHE_ENTRIES = 256;
const FAILED_CHECK_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
]);
const failureHttpStatus = new WeakMap<GitHubFailure, number>();

export class GitHubFailure extends PostboxError {
  constructor(
    code: ErrorCode,
    readonly definitive: boolean,
    readonly retryAt?: string,
  ) {
    super(code, 'GitHub operation unavailable or not authorized');
  }
}
/** A direct issue-resource 404 response, after installation authentication succeeded. */
export class GitHubIssueUnavailable extends GitHubFailure {
  constructor() {
    super('NOT_FOUND', true);
  }
}
/** A PR create conflict is eligible for identity-checked readback, not unconditional success. */
export class GitHubPullRequestCreateConflict extends GitHubFailure {
  constructor(readonly status: 409 | 422 = 422) {
    super(status === 422 ? 'UNSUPPORTED_CAPABILITY' : 'EXTERNAL_UNAVAILABLE', true);
  }
}
class GitHubLabelCreateConflict extends GitHubFailure {
  constructor(status: number) {
    super(status === 422 ? 'UNSUPPORTED_CAPABILITY' : 'EXTERNAL_UNAVAILABLE', true);
  }
}
const withHttpStatus = (failure: GitHubFailure, status: number): GitHubFailure => {
  failureHttpStatus.set(failure, status);
  return failure;
};
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

async function duplicateCreateResponse(
  response: Response,
  resource: 'PullRequest' | 'Label',
): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return false;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > 16 * 1024) {
        await reader.cancel();
        return false;
      }
      chunks.push(next.value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return (
      isPlainObject(value) &&
      Array.isArray(value.errors) &&
      value.errors.length > 0 &&
      value.errors.every(
        (error: unknown) =>
          isPlainObject(error) &&
          error.resource === resource &&
          (error.code === 'already_exists' ||
            (resource === 'PullRequest' &&
              error.code === 'custom' &&
              typeof error.message === 'string' &&
              /^A pull request already exists for\b/i.test(error.message))),
      )
    );
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

const object = (value: unknown): Record<string, unknown> => {
  if (!isPlainObject(value)) throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
  return value;
};
const parseRemoteId = (value: unknown): string | undefined => {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof id === 'string' && /^[1-9][0-9]{0,29}$/.test(id) ? id : undefined;
};
export const remoteId = (value: unknown): string => {
  const id = parseRemoteId(value);
  if (!id) throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
  return id;
};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const validLabelName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && !/\p{Cc}/u.test(value);
const validLabelColor = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{6}$/i.test(value);
const repositoryLabel = (value: unknown): GitHubRepositoryLabel => {
  const label = object(value);
  if (
    !validLabelName(label.name) ||
    !validLabelColor(label.color) ||
    (label.description != null && typeof label.description !== 'string')
  )
    throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
  return {
    id: remoteId(label.id),
    name: label.name,
    color: label.color,
    description: label.description ?? null,
  };
};
const validRepositoryComponent = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_.-]+$/.test(value) && value !== '.' && value !== '..';
const isGitObjectSha = (value: string): boolean => /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value);
const gitObjectSha = (value: unknown): string => {
  const sha = text(value);
  if (!isGitObjectSha(sha)) throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
  return sha;
};
const cloneIssue = (issue: GitHubIssue): GitHubIssue => ({ ...issue, labels: [...issue.labels] });
const cloneIssues = (issues: readonly GitHubIssue[]): GitHubIssue[] => issues.map(cloneIssue);

/** App credentials stay inside the coordinator. No redirect can forward them. */
export class GitHubClient {
  private readonly key: KeyObject;
  protected readonly base: URL;
  private readonly version: string;
  protected readonly maxPages: number;
  private readonly tokenCacheTtlMs: number;
  private readonly trustedBotCache = new Map<string, TrustedBotIdentity>();
  private readonly trustedBotInFlight = new Map<string, Promise<TrustedBotIdentity>>();
  private readonly tokenCache = new Map<string, CachedInstallationToken>();
  private readonly tokenInFlight = new Map<string, Promise<string>>();
  private readonly eligibleScanEtagCache = new Map<string, CachedEligibleIssuePage>();
  private readonly issueEtagCache = new Map<string, CachedIssue>();
  private readonly issueEtagReads = new Map<string, { pending: number; version: number }>();
  constructor(
    protected readonly config: GitHubConfiguration,
    protected readonly clock: Clock = systemClock,
  ) {
    this.base = new URL(config.baseUrl);
    if (
      this.base.username ||
      this.base.password ||
      this.base.search ||
      this.base.hash ||
      (this.base.protocol !== 'https:' &&
        !(
          this.base.protocol === 'http:' &&
          ['127.0.0.1', 'localhost', '[::1]'].includes(this.base.hostname)
        ))
    )
      throw new Error('invalid private GitHub endpoint');
    remoteId(config.appId);
    if (!/^[a-zA-Z0-9-]+$/.test(config.appSlug)) throw new Error('invalid private App slug');
    this.key = createPrivateKey(config.privateKey);
    if (
      this.key.asymmetricKeyType !== 'rsa' ||
      (this.key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
    )
      throw new Error('App requires RSA key');
    this.version = config.apiVersion ?? '2026-03-10';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(this.version)) throw new Error('invalid GitHub API version');
    this.maxPages = config.maxPages ?? 10;
    if (!Number.isSafeInteger(this.maxPages) || this.maxPages < 1 || this.maxPages > 100)
      throw new Error('invalid GitHub pagination bound');
    this.tokenCacheTtlMs = config.tokenCacheTtlMs ?? DEFAULT_TOKEN_CACHE_TTL_MS;
    if (!Number.isFinite(this.tokenCacheTtlMs) || this.tokenCacheTtlMs < 0)
      throw new Error('invalid GitHub token cache TTL');
  }
  protected jwt(): string {
    const now = Math.floor(this.clock.now().getTime() / 1000);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const payload =
      part({ alg: 'RS256', typ: 'JWT' }) +
      '.' +
      part({ iat: now - 30, exp: now + 300, iss: this.config.appId });
    return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), this.key).toString('base64url');
  }
  protected async request(
    path: string,
    token: string,
    method = 'GET',
    body?: string,
    extraHeaders?: Record<string, string>,
  ): Promise<{ value: unknown; next: boolean; notModified?: boolean; etag?: string }> {
    let response: Response;
    try {
      response = await fetch(new URL(this.base.href.replace(/\/$/, '') + path), {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: 'Bearer ' + token,
          'x-github-api-version': this.version,
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...extraHeaders,
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    }
    if (response.status === 304 && extraHeaders?.['if-none-match']) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancellation failure on empty 304 responses.
      }
      const etag = response.headers.get('etag')?.trim() || extraHeaders['if-none-match'];
      return { value: undefined, next: false, notModified: true, ...(etag ? { etag } : {}) };
    }
    if (!response.ok) {
      const now = this.clock.now().getTime();
      const retry = response.headers.get('retry-after');
      const seconds = Number(retry);
      const date = retry ? Date.parse(retry) : NaN;
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
      const retryAt =
        retry && Number.isFinite(seconds) && seconds > 0
          ? now + seconds * 1000
          : Number.isFinite(date) && date > now
            ? date
            : reset > now
              ? reset
              : now + 60000;
      if (
        response.status === 429 ||
        (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
      )
        throw withHttpStatus(
          new GitHubFailure(
            'RATE_LIMITED',
            true,
            new Date(
              Number.isFinite(retryAt) && retryAt <= 8640000000000000 ? retryAt : now + 60000,
            ).toISOString(),
          ),
          response.status,
        );
      if (
        method === 'POST' &&
        /^\/repos\/[^/]+\/[^/]+\/pulls$/.test(path) &&
        (response.status === 409 ||
          (response.status === 422 && (await duplicateCreateResponse(response, 'PullRequest'))))
      )
        throw withHttpStatus(
          new GitHubPullRequestCreateConflict(response.status as 409 | 422),
          response.status,
        );
      if (
        method === 'POST' &&
        /^\/repos\/[^/]+\/[^/]+\/labels$/.test(path) &&
        (response.status === 409 ||
          (response.status === 422 && (await duplicateCreateResponse(response, 'Label'))))
      )
        throw withHttpStatus(new GitHubLabelCreateConflict(response.status), response.status);
      throw withHttpStatus(
        new GitHubFailure(
          response.status === 404
            ? 'NOT_FOUND'
            : response.status === 401 || response.status === 403
              ? 'FORBIDDEN'
              : response.status === 422
                ? 'UNSUPPORTED_CAPABILITY'
                : 'EXTERNAL_UNAVAILABLE',
          response.status >= 400 && response.status < 500,
        ),
        response.status,
      );
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    if (reader)
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.length;
          if (size > 8 * 1024 * 1024) {
            await reader.cancel();
            throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
          }
          chunks.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }
    const bytes = Buffer.concat(chunks).toString('utf8');
    const etag = response.headers.get('etag')?.trim() || undefined;
    try {
      // Node24's reviver source retains remote integer IDs beyond IEEE754 precision.
      const parse = JSON.parse as (
        input: string,
        reviver: (key: string, value: unknown, context?: { source?: string }) => unknown,
      ) => unknown;
      const value = bytes
        ? parse(bytes, (key, value, context) => {
            if (!['id', 'app_id'].includes(key) || typeof value !== 'number') return value;
            const raw =
              typeof context?.source === 'string'
                ? context.source
                : Number.isSafeInteger(value)
                  ? String(value)
                  : '';
            return /^[1-9][0-9]{0,29}$/.test(raw) ? raw : Number.NaN;
          })
        : {};
      return {
        value,
        next: /rel="next"/.test(response.headers.get('link') ?? ''),
        ...(etag ? { etag } : {}),
      };
    } catch (error) {
      if (error instanceof GitHubFailure) throw error;
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    }
  }
  protected repo(scope: Pick<SharedRepositoryIdentity, 'owner' | 'repository'>): string {
    if (![scope.owner, scope.repository].every(validRepositoryComponent))
      throw new PostboxError('FORBIDDEN', 'invalid repository identity');
    return '/repos/' + encodeURIComponent(scope.owner) + '/' + encodeURIComponent(scope.repository);
  }
  protected tokenCacheKey(
    scope: SharedRepositoryIdentity,
    profile: TokenProfile = 'issues',
  ): string {
    return `${profile}:${remoteId(scope.installationId)}:${remoteId(scope.repositoryId)}`;
  }
  protected hasActiveCachedToken(
    scope: SharedRepositoryIdentity,
    profile: TokenProfile = 'issues',
  ): boolean {
    const key = this.tokenCacheKey(scope, profile);
    const cached = this.tokenCache.get(key);
    return (
      (cached !== undefined && this.clock.now().getTime() < cached.expiresAtMs) ||
      this.tokenInFlight.has(key)
    );
  }
  protected evictCachedToken(
    scope: SharedRepositoryIdentity,
    profile: TokenProfile,
    failedToken?: string,
  ): void {
    const key = this.tokenCacheKey(scope, profile);
    if (failedToken === undefined || this.tokenCache.get(key)?.token === failedToken) {
      this.tokenCache.delete(key);
    }
  }
  protected async resolveInstallationToken(
    key: string,
    mint: () => Promise<{ token: string; expiresAtMs: number }>,
    forceRefresh = false,
  ): Promise<string> {
    const now = this.clock.now().getTime();
    if (!forceRefresh) {
      const cached = this.tokenCache.get(key);
      if (cached && now < cached.expiresAtMs) {
        return cached.token;
      }
      if (cached) {
        this.tokenCache.delete(key);
      }
      const existing = this.tokenInFlight.get(key);
      if (existing) {
        return existing;
      }
    } else {
      this.tokenCache.delete(key);
    }
    const pending = mint()
      .then(({ token, expiresAtMs }) => {
        const mintedAt = this.clock.now().getTime();
        const cacheUntil = Math.min(
          mintedAt + this.tokenCacheTtlMs,
          expiresAtMs - TOKEN_EXPIRY_SAFETY_MARGIN_MS,
        );
        if (cacheUntil > mintedAt) {
          this.tokenCache.set(key, { token, expiresAtMs: cacheUntil });
        } else {
          this.tokenCache.delete(key);
        }
        return token;
      })
      .finally(() => {
        if (this.tokenInFlight.get(key) === pending) {
          this.tokenInFlight.delete(key);
        }
      });
    this.tokenInFlight.set(key, pending);
    return pending;
  }
  protected async installationPermissions(
    installationId: string,
    jwt: string,
    path = '/app/installations/' + remoteId(installationId),
  ): Promise<Record<string, unknown>> {
    const app = object((await this.request('/app', jwt)).value);
    if (remoteId(app.id) !== this.config.appId || app.slug !== this.config.appSlug)
      throw new GitHubFailure('FORBIDDEN', true);
    const installation = object((await this.request(path, jwt)).value);
    const permissions = object(installation.permissions);
    if (
      remoteId(installation.id) !== installationId ||
      remoteId(installation.app_id) !== this.config.appId ||
      installation.suspended_at !== null ||
      permissions.issues !== 'write' ||
      !['read', 'write'].includes(text(permissions.metadata))
    )
      throw new GitHubFailure('FORBIDDEN', true);
    return permissions;
  }
  private async mintIssuesToken(
    scope: SharedRepositoryIdentity,
  ): Promise<{ token: string; expiresAtMs: number }> {
    const jwt = this.jwt();
    await this.installationPermissions(scope.installationId, jwt);
    const result = object(
      (
        await this.request(
          '/app/installations/' + scope.installationId + '/access_tokens',
          jwt,
          'POST',
          '{"repository_ids":[' +
            remoteId(scope.repositoryId) +
            '],"permissions":{"issues":"write","metadata":"read"}}',
        )
      ).value,
    );
    const token = text(result.token);
    const granted = object(result.permissions);
    const expiresAtMs = Date.parse(text(result.expires_at));
    if (
      !token ||
      expiresAtMs <= this.clock.now().getTime() ||
      !Number.isFinite(expiresAtMs) ||
      granted.issues !== 'write'
    )
      throw new GitHubFailure('FORBIDDEN', true);
    return { token, expiresAtMs };
  }
  async token(scope: SharedRepositoryIdentity): Promise<string> {
    return this.resolveInstallationToken(
      this.tokenCacheKey(scope, 'issues'),
      () => this.mintIssuesToken(scope),
      false,
    );
  }
  protected async withIssuesToken<T>(
    scope: SharedRepositoryIdentity,
    run: (token: string) => Promise<T>,
  ): Promise<T> {
    const canRetryOn401 = this.hasActiveCachedToken(scope, 'issues');
    const token = await this.token(scope);
    try {
      return await run(token);
    } catch (error) {
      if (error instanceof GitHubFailure && failureHttpStatus.get(error) === 401) {
        this.evictCachedToken(scope, 'issues', token);
        if (canRetryOn401) {
          const refreshed = await this.resolveInstallationToken(
            this.tokenCacheKey(scope, 'issues'),
            () => this.mintIssuesToken(scope),
            true,
          );
          try {
            return await run(refreshed);
          } catch (retryError) {
            if (retryError instanceof GitHubFailure && failureHttpStatus.get(retryError) === 401) {
              this.evictCachedToken(scope, 'issues', refreshed);
            }
            throw retryError;
          }
        }
      }
      throw error;
    }
  }
  protected async pages(path: string, token: string, repositoryList = false): Promise<unknown[]> {
    const result: unknown[] = [];
    for (let page = 1; page <= this.maxPages; page++) {
      const reply = await this.request(
        path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page,
        token,
      );
      const values = repositoryList ? object(reply.value).repositories : reply.value;
      if (!Array.isArray(values)) throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
      result.push(...values);
      if (!reply.next) return result;
    }
    throw new GitHubFailure('UNCERTAIN', false);
  }
  private async discoveryToken(installationId: string, repositoryPath?: string): Promise<string> {
    const jwt = this.jwt();
    await this.installationPermissions(
      installationId,
      jwt,
      repositoryPath === undefined ? undefined : repositoryPath + '/installation',
    );
    // Repository-restricted issues/pipeline tokens cannot enumerate an installation's inventory.
    // Mint a fresh, read-only token so every discovery checks live installation standing.
    const result = object(
      (
        await this.request(
          '/app/installations/' + installationId + '/access_tokens',
          jwt,
          'POST',
          '{"permissions":{"metadata":"read"}}',
        )
      ).value,
    );
    const token = text(result.token);
    const granted = object(result.permissions);
    const expiresAtMs = Date.parse(text(result.expires_at));
    if (
      !token ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= this.clock.now().getTime() ||
      !['read', 'write'].includes(text(granted.metadata))
    )
      throw new GitHubFailure('FORBIDDEN', true);
    return token;
  }
  private repositoryIdentity(value: unknown, installationId: string): SharedRepositoryIdentity {
    const repository = object(value);
    const owner = object(repository.owner);
    if (!validRepositoryComponent(owner.login) || !validRepositoryComponent(repository.name))
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    return {
      installationId,
      repositoryId: remoteId(repository.id),
      owner: owner.login,
      repository: repository.name,
    };
  }
  /**
   * The installation ID must come from trusted coordinator credentials or persisted scope state,
   * never a request's claimed authority. Returns the complete bounded inventory or fails closed.
   */
  async listInstallationRepositories(
    trustedInstallationId: string,
  ): Promise<SharedRepositoryIdentity[]> {
    const installationId = remoteId(trustedInstallationId);
    const token = await this.discoveryToken(installationId);
    return (await this.pages('/installation/repositories', token, true)).map((value) =>
      this.repositoryIdentity(value, installationId),
    );
  }
  /** Resolve names through this App, constrained to an installation from trusted coordinator state. */
  async resolveRepository(
    trustedInstallationId: string,
    owner: string,
    repository: string,
  ): Promise<SharedRepositoryIdentity> {
    const installationId = remoteId(trustedInstallationId);
    const path = this.repo({ owner, repository });
    const token = await this.discoveryToken(installationId, path);
    const identity = this.repositoryIdentity(
      (await this.request(path, token)).value,
      installationId,
    );
    if (
      identity.owner.toLowerCase() !== owner.toLowerCase() ||
      identity.repository.toLowerCase() !== repository.toLowerCase()
    )
      throw new GitHubFailure('FORBIDDEN', true);
    return identity;
  }
  async verifyRepository(scope: SharedRepositoryIdentity): Promise<SharedRepositoryIdentity> {
    let token: string;
    try {
      token = await this.resolveInstallationToken(
        this.tokenCacheKey(scope, 'issues'),
        () => this.mintIssuesToken(scope),
        true,
      );
    } catch (error) {
      this.evictCachedToken(scope, 'issues');
      this.evictCachedToken(scope, 'pipeline');
      throw error;
    }
    const repositories = await this.pages('/installation/repositories', token, true);
    if (!repositories.some((v) => remoteId(object(v).id) === scope.repositoryId))
      throw new GitHubFailure('FORBIDDEN', true);
    const repo = object((await this.request(this.repo(scope), token)).value);
    const owner = object(repo.owner);
    if (
      remoteId(repo.id) !== scope.repositoryId ||
      owner.login !== scope.owner ||
      repo.name !== scope.repository
    )
      throw new GitHubFailure('FORBIDDEN', true);
    return { ...scope };
  }
  /** Inspect the complete bounded label inventory using verified repository-scoped credentials. */
  async listRepositoryLabels(scope: SharedRepositoryIdentity): Promise<GitHubRepositoryLabel[]> {
    const verified = await this.verifyRepository({ ...scope });
    return this.withIssuesToken(verified, async (token) =>
      (await this.pages(this.repo(verified) + '/labels', token)).map(repositoryLabel),
    );
  }
  /** Create only the requested missing label; existing names and metadata are never updated. */
  async ensureRepositoryLabel(
    scope: SharedRepositoryIdentity,
    input: GitHubRepositoryLabelInput,
    authorize: () => void = () => {},
  ): Promise<GitHubRepositoryLabel> {
    scope = { ...scope };
    const { name, color, description } = input;
    if (
      !validLabelName(name) ||
      (color !== undefined && !validLabelColor(color)) ||
      (description !== undefined && typeof description !== 'string')
    )
      throw new PostboxError('BAD_REQUEST', 'invalid repository label');
    const matches = (label: GitHubRepositoryLabel) =>
      label.name.toLowerCase() === name.toLowerCase();
    const existing = (await this.listRepositoryLabels(scope)).find(matches);
    if (existing) return existing;
    const path = this.repo(scope) + '/labels';
    const body = JSON.stringify({
      name,
      ...(color !== undefined ? { color } : {}),
      ...(description !== undefined ? { description } : {}),
    });
    return this.withIssuesToken(scope, async (token) => {
      authorize();
      let reply: Awaited<ReturnType<GitHubClient['request']>>;
      try {
        reply = await this.request(path, token, 'POST', body);
      } catch (error) {
        if (error instanceof GitHubLabelCreateConflict) {
          // A conflict alone is not success: require fresh matching-label readback in this repo.
          const concurrent = (await this.pages(path, token)).map(repositoryLabel).find(matches);
          if (concurrent) return concurrent;
        }
        throw error;
      }
      const created = repositoryLabel(reply.value);
      if (!matches(created)) throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
      return created;
    });
  }
  protected appCreator(value: Record<string, unknown>): boolean {
    if (!isPlainObject(value.user) || !isPlainObject(value.performed_via_github_app)) return false;
    const user = value.user;
    const app = value.performed_via_github_app;
    return (
      user.type === 'Bot' &&
      user.login === this.config.appSlug + '[bot]' &&
      parseRemoteId(app.id) === this.config.appId &&
      (app.slug === undefined || app.slug === this.config.appSlug)
    );
  }
  private botCacheKey(): string {
    return JSON.stringify([
      this.base.href.replace(/\/$/, ''),
      this.config.appId,
      this.config.appSlug,
    ]);
  }
  private async lookupTrustedBotIdentity(token: string): Promise<TrustedBotIdentity> {
    const expectedLogin = this.config.appSlug + '[bot]';
    let raw: unknown;
    try {
      raw = (await this.request('/users/' + encodeURIComponent(expectedLogin), token)).value;
    } catch (error) {
      if (error instanceof GitHubFailure && error.code === 'RATE_LIMITED') {
        throw new GitHubFailure('RATE_LIMITED', false, error.retryAt);
      }
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    }
    if (!isPlainObject(raw)) throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    const id = parseRemoteId(raw.id);
    if (!id || raw.type !== 'Bot' || raw.login !== expectedLogin) {
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    }
    return { id, login: expectedLogin, type: 'Bot' };
  }
  private async resolveTrustedBotIdentity(
    token: string,
    authorize?: () => void,
  ): Promise<TrustedBotIdentity> {
    const key = this.botCacheKey();
    const cached = this.trustedBotCache.get(key);
    if (cached) return cached;
    authorize?.();
    let pending = this.trustedBotInFlight.get(key);
    if (!pending) {
      pending = this.lookupTrustedBotIdentity(token)
        .then((identity) => {
          this.trustedBotCache.set(key, identity);
          return identity;
        })
        .finally(() => {
          this.trustedBotInFlight.delete(key);
        });
      this.trustedBotInFlight.set(key, pending);
    }
    const resolved = await pending;
    authorize?.();
    return resolved;
  }
  private async issueAppCreator(
    value: Record<string, unknown>,
    token: string,
    authorize?: () => void,
  ): Promise<boolean> {
    const expectedLogin = this.config.appSlug + '[bot]';
    if (!isPlainObject(value.user)) return false;
    const user = value.user;
    if (user.type !== 'Bot' || user.login !== expectedLogin) return false;
    if (value.performed_via_github_app !== undefined && value.performed_via_github_app !== null) {
      return this.appCreator(value);
    }
    const authorId = parseRemoteId(user.id);
    if (!authorId) return false;
    const bot = await this.resolveTrustedBotIdentity(token, authorize);
    return authorId === bot.id && user.login === bot.login && user.type === bot.type;
  }
  private issueHtmlUrl(
    value: unknown,
    scope: SharedRepositoryIdentity,
    number: number,
    pullRequest: boolean,
  ): string | undefined {
    if (typeof value !== 'string' || value.length > 2048) return undefined;
    try {
      const url = new URL(value);
      const hostname = this.base.hostname === 'api.github.com' ? 'github.com' : this.base.hostname;
      if (
        url.protocol !== this.base.protocol ||
        url.hostname !== hostname ||
        url.port !== this.base.port ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname.toLowerCase() !==
          `/${scope.owner}/${scope.repository}/${pullRequest ? 'pull' : 'issues'}/${number}`.toLowerCase()
      )
        return undefined;
      return url.href;
    } catch {
      return undefined;
    }
  }
  protected async issue(
    value: unknown,
    scope: SharedRepositoryIdentity,
    token: string,
    authorize?: () => void,
  ): Promise<GitHubIssue> {
    const v = object(value);
    const number = Number(v.number);
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      v.repository_url !== this.base.href.replace(/\/$/, '') + this.repo(scope)
    )
      throw new GitHubFailure('FORBIDDEN', true);
    const id = remoteId(v.id);
    const labels = Array.isArray(v.labels)
      ? v.labels.map((l) => (typeof l === 'string' ? l : text(object(l).name)))
      : [];
    const pullRequest = Boolean(v.pull_request);
    const htmlUrl = this.issueHtmlUrl(v.html_url, scope, number, pullRequest);
    const appCreator = pullRequest
      ? this.appCreator(v)
      : await this.issueAppCreator(v, token, authorize);
    return {
      id,
      number,
      title: text(v.title),
      ...(htmlUrl ? { htmlUrl } : {}),
      body: text(v.body),
      state: text(v.state),
      labels,
      pullRequest,
      appCreator,
    };
  }
  private issueEtagKey(scope: SharedRepositoryIdentity, number: number): string {
    if (!Number.isSafeInteger(number) || number < 1)
      throw new PostboxError('BAD_REQUEST', 'invalid issue number');
    return `${remoteId(scope.installationId)}:${remoteId(scope.repositoryId)}:${number}`;
  }
  private getIssueEtag(key: string, path: string): CachedIssue | undefined {
    const entry = this.issueEtagCache.get(key);
    // Repository IDs can survive a rename; only reuse data validated for this URL.
    if (!entry || entry.path !== path) return undefined;
    this.issueEtagCache.delete(key);
    this.issueEtagCache.set(key, entry);
    return entry;
  }
  private setIssueEtag(key: string, entry: CachedIssue): void {
    this.issueEtagCache.delete(key);
    this.issueEtagCache.set(key, entry);
    while (this.issueEtagCache.size > MAX_ETAG_CACHE_ENTRIES) {
      const oldest = this.issueEtagCache.keys().next().value;
      if (oldest === undefined) break;
      this.issueEtagCache.delete(oldest);
    }
  }
  private invalidateIssueEtag(key: string): void {
    this.issueEtagCache.delete(key);
    const reads = this.issueEtagReads.get(key);
    if (reads) reads.version++;
  }
  async getIssue(scope: SharedRepositoryIdentity, number: number): Promise<GitHubIssue> {
    const path = this.repo(scope) + '/issues/' + number;
    const etagKey = this.issueEtagKey(scope, number);
    return this.withIssuesToken(scope, async (token) => {
      // Track overlapping reads and mutations only while requests are pending.
      const reads = this.issueEtagReads.get(etagKey) ?? { pending: 0, version: 0 };
      this.issueEtagReads.set(etagKey, reads);
      reads.pending++;
      const requestVersion = ++reads.version;
      try {
        const cached = this.getIssueEtag(etagKey, path);
        let reply: Awaited<ReturnType<GitHubClient['request']>>;
        try {
          reply = await this.request(
            path,
            token,
            'GET',
            undefined,
            cached ? { 'if-none-match': cached.etag } : undefined,
          );
        } catch (error) {
          if (error instanceof GitHubFailure && error.code === 'NOT_FOUND')
            throw new GitHubIssueUnavailable();
          throw error;
        }
        if (reply.notModified && cached) {
          if (requestVersion === reads.version)
            this.setIssueEtag(etagKey, { ...cached, etag: reply.etag ?? cached.etag });
          return cloneIssue(cached.issue);
        }
        const issue = await this.issue(reply.value, scope, token);
        if (issue.number !== number) throw new GitHubFailure('FORBIDDEN', true);
        // An older read must not undo a newer read's cache update or a mutation's invalidation.
        if (requestVersion === reads.version) {
          if (reply.etag) {
            this.setIssueEtag(etagKey, { etag: reply.etag, path, issue: cloneIssue(issue) });
          } else {
            this.issueEtagCache.delete(etagKey);
          }
        }
        return issue;
      } finally {
        if (--reads.pending === 0) this.issueEtagReads.delete(etagKey);
      }
    });
  }
  async updateIssue(
    scope: SharedRepositoryIdentity,
    number: number,
    patch: { title?: string; body?: string; state?: 'open' | 'closed' },
    authorize: () => void = () => {},
  ): Promise<GitHubIssue> {
    const path = this.repo(scope) + '/issues/' + number;
    const etagKey = this.issueEtagKey(scope, number);
    return this.withIssuesToken(scope, async (token) => {
      authorize();
      let reply: Awaited<ReturnType<GitHubClient['request']>>;
      try {
        reply = await this.request(path, token, 'PATCH', JSON.stringify(patch));
      } finally {
        // A failed readback can still follow a successful remote mutation.
        this.invalidateIssueEtag(etagKey);
      }
      const issue = await this.issue(reply.value, scope, token);
      if (issue.number !== number) throw new GitHubFailure('FORBIDDEN', true);
      if (issue.pullRequest) throw new GitHubIssueUnavailable();
      return issue;
    });
  }
  async setLabels(
    scope: SharedRepositoryIdentity,
    number: number,
    labels: string[],
    authorize: () => void = () => {},
  ): Promise<void> {
    const path = this.repo(scope) + '/issues/' + number + '/labels';
    const etagKey = this.issueEtagKey(scope, number);
    await this.withIssuesToken(scope, async (token) => {
      authorize();
      try {
        await this.request(path, token, 'PUT', JSON.stringify({ labels }));
      } finally {
        this.invalidateIssueEtag(etagKey);
      }
    });
  }
  async listIssues(scope: SharedRepositoryIdentity): Promise<GitHubIssue[]> {
    return this.withIssuesToken(scope, async (token) => {
      const values = await this.pages(this.repo(scope) + '/issues?state=all', token);
      return Promise.all(values.map((v) => this.issue(v, scope, token)));
    });
  }
  async listAppIssues(
    scope: SharedRepositoryIdentity,
    authorize?: () => void,
  ): Promise<GitHubIssue[]> {
    authorize?.();
    return this.withIssuesToken(scope, async (token) => {
      authorize?.();
      const creator = encodeURIComponent(this.config.appSlug + '[bot]');
      const maxAppPages = Math.max(this.maxPages, 50);
      const issues: GitHubIssue[] = [];
      for (let page = 1; page <= maxAppPages; page++) {
        authorize?.();
        const reply = await this.request(
          `${this.repo(scope)}/issues?state=all&creator=${creator}&per_page=100&page=${page}`,
          token,
        );
        authorize?.();
        if (!Array.isArray(reply.value) || reply.value.length > 100)
          throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
        const mapped = await Promise.all(
          reply.value.map((v) => this.issue(v, scope, token, authorize)),
        );
        issues.push(...mapped.filter((issue) => issue.appCreator));
        if (!reply.next) return issues;
      }
      throw new GitHubFailure('UNCERTAIN', false);
    });
  }
  /** Watcher continuation only. A partial chunk is never an absence proof. */
  async scanIssues(
    scope: SharedRepositoryIdentity,
    firstPage = 1,
    authorize?: () => void,
  ): Promise<{ issues: GitHubIssue[]; nextPage?: number }> {
    if (
      !Number.isSafeInteger(firstPage) ||
      firstPage < 1 ||
      firstPage > Number.MAX_SAFE_INTEGER - this.maxPages
    )
      throw new PostboxError('BAD_REQUEST', 'invalid issue scan continuation');
    authorize?.();
    return this.withIssuesToken(scope, async (token) => {
      authorize?.();
      const issues: GitHubIssue[] = [];
      for (let offset = 0; offset < this.maxPages; offset++) {
        const page = firstPage + offset;
        authorize?.();
        const reply = await this.request(
          this.repo(scope) + '/issues?state=all&per_page=100&page=' + page,
          token,
        );
        authorize?.();
        if (!Array.isArray(reply.value) || reply.value.length > 100)
          throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
        const mapped = await Promise.all(
          reply.value.map((value) => this.issue(value, scope, token, authorize)),
        );
        issues.push(...mapped);
        if (!reply.next) return { issues };
      }
      return { issues, nextPage: firstPage + this.maxPages };
    });
  }
  private getEligibleScanEtag(key: string): CachedEligibleIssuePage | undefined {
    const entry = this.eligibleScanEtagCache.get(key);
    if (!entry) return undefined;
    this.eligibleScanEtagCache.delete(key);
    this.eligibleScanEtagCache.set(key, entry);
    return entry;
  }
  private setEligibleScanEtag(key: string, entry: CachedEligibleIssuePage): void {
    if (this.eligibleScanEtagCache.has(key)) {
      this.eligibleScanEtagCache.delete(key);
    }
    this.eligibleScanEtagCache.set(key, entry);
    while (this.eligibleScanEtagCache.size > MAX_ETAG_CACHE_ENTRIES) {
      const oldest = this.eligibleScanEtagCache.keys().next().value;
      if (oldest === undefined) break;
      this.eligibleScanEtagCache.delete(oldest);
    }
  }
  /** Filtered watcher scan for open eligible-label issues with per-URL ETag (If-None-Match -> 304) caching. */
  async scanEligibleIssues(
    scope: SharedRepositoryIdentity,
    eligibleLabel: string,
    firstPage = 1,
    authorize?: () => void,
  ): Promise<{ issues: GitHubIssue[]; nextPage?: number }> {
    if (
      !Number.isSafeInteger(firstPage) ||
      firstPage < 1 ||
      firstPage > Number.MAX_SAFE_INTEGER - this.maxPages
    )
      throw new PostboxError('BAD_REQUEST', 'invalid issue scan continuation');
    if (typeof eligibleLabel !== 'string' || eligibleLabel.trim().length === 0)
      throw new PostboxError('BAD_REQUEST', 'invalid eligible issue label');
    authorize?.();
    return this.withIssuesToken(scope, async (token) => {
      authorize?.();
      const repoPath = this.repo(scope);
      const encodedLabel = encodeURIComponent(eligibleLabel);
      const issues: GitHubIssue[] = [];
      for (let offset = 0; offset < this.maxPages; offset++) {
        const page = firstPage + offset;
        const path =
          repoPath + '/issues?state=open&labels=' + encodedLabel + '&per_page=100&page=' + page;
        const etagKey = `${remoteId(scope.installationId)}:${remoteId(scope.repositoryId)}:${path}`;
        const cached = this.getEligibleScanEtag(etagKey);
        authorize?.();
        const reply = await this.request(
          path,
          token,
          'GET',
          undefined,
          cached ? { 'if-none-match': cached.etag } : undefined,
        );
        authorize?.();
        if (reply.notModified && cached) {
          issues.push(...cloneIssues(cached.issues));
          if (!cached.next) return { issues };
          continue;
        }
        if (!Array.isArray(reply.value) || reply.value.length > 100)
          throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
        const mapped = await Promise.all(
          reply.value.map((value) => this.issue(value, scope, token, authorize)),
        );
        if (reply.etag) {
          this.setEligibleScanEtag(etagKey, {
            etag: reply.etag,
            issues: cloneIssues(mapped),
            next: reply.next,
          });
        } else {
          this.eligibleScanEtagCache.delete(etagKey);
        }
        issues.push(...mapped);
        if (!reply.next) return { issues };
      }
      return { issues, nextPage: firstPage + this.maxPages };
    });
  }
  async findIssue(scope: SharedRepositoryIdentity, id: string): Promise<GitHubIssue> {
    const issue = (await this.listIssues(scope)).find((i) => i.id === id);
    if (!issue) throw new GitHubFailure('FORBIDDEN', true);
    return issue;
  }
  async parent(scope: SharedRepositoryIdentity, number: number): Promise<GitHubIssue | undefined> {
    return this.withIssuesToken(scope, async (token) => {
      let raw: unknown;
      try {
        raw = (await this.request(this.repo(scope) + '/issues/' + number + '/parent', token)).value;
      } catch (e) {
        if (e instanceof GitHubFailure && e.code === 'NOT_FOUND') return undefined;
        throw e;
      }
      return this.issue(raw, scope, token);
    });
  }
  async createIssue(
    scope: SharedRepositoryIdentity,
    title: string,
    body: string,
    authorize: () => void = () => {},
  ): Promise<GitHubIssue> {
    return this.withIssuesToken(scope, async (token) => {
      authorize();
      const reply = await this.request(
        this.repo(scope) + '/issues',
        token,
        'POST',
        JSON.stringify({ title, body }),
      );
      try {
        return await this.issue(reply.value, scope, token);
      } catch (error) {
        if (error instanceof GitHubFailure && error.code === 'RATE_LIMITED') {
          throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false, error.retryAt);
        }
        throw error;
      }
    });
  }
  async relation(
    scope: SharedRepositoryIdentity,
    number: number,
    kind: 'child' | 'dependency',
    id?: string,
    authorize: () => void = () => {},
  ): Promise<string[]> {
    const path =
      this.repo(scope) +
      '/issues/' +
      number +
      (kind === 'child' ? '/sub_issues' : '/dependencies/blocked_by');
    return this.withIssuesToken(scope, async (token) => {
      try {
        if (id) {
          authorize();
          await this.request(
            path,
            token,
            'POST',
            '{"' + (kind === 'child' ? 'sub_issue_id' : 'issue_id') + '":' + remoteId(id) + '}',
          );
          return [id];
        }
        return (await this.pages(path, token)).map((v) => remoteId(object(v).id));
      } catch (e) {
        if (e instanceof GitHubFailure && e.code === 'NOT_FOUND')
          throw new GitHubFailure('UNSUPPORTED_CAPABILITY', true);
        throw e;
      }
    });
  }
  private comment(value: unknown): GitHubComment {
    const v = object(value);
    return { id: remoteId(v.id), body: text(v.body), appCreator: this.appCreator(v) };
  }
  async comments(scope: SharedRepositoryIdentity, number: number): Promise<GitHubComment[]> {
    return this.withIssuesToken(scope, async (token) =>
      (await this.pages(this.repo(scope) + '/issues/' + number + '/comments', token)).map((v) =>
        this.comment(v),
      ),
    );
  }
  async getComment(scope: SharedRepositoryIdentity, id: string): Promise<GitHubComment> {
    return this.withIssuesToken(scope, async (token) =>
      this.comment(
        (await this.request(this.repo(scope) + '/issues/comments/' + remoteId(id), token)).value,
      ),
    );
  }
  async writeComment(
    scope: SharedRepositoryIdentity,
    number: number,
    body: string,
    id?: string,
    authorize: () => void = () => {},
  ): Promise<GitHubComment> {
    return this.withIssuesToken(scope, async (token) => {
      authorize();
      return this.comment(
        (
          await this.request(
            this.repo(scope) +
              '/issues/' +
              (id ? 'comments/' + remoteId(id) : number + '/comments'),
            token,
            id ? 'PATCH' : 'POST',
            JSON.stringify({ body }),
          )
        ).value,
      );
    });
  }
}

function validGitBranch(branch: string): boolean {
  return (
    branch.length > 0 &&
    branch.length <= 255 &&
    !/\.\.|[\0-\x20~^:?*[\\]|\/\/|\/$|^\/|\.lock(?=\/|$)/.test(branch)
  );
}

/** Opt-in GitHub App adapter adding two-way Q&A, stage labels, integration revision readback, and verified PR delivery (045). */
export class PipelineGitHubClient extends GitHubClient implements SharedGitHubExtendedApi {
  private readonly integrationRevisionEtagCache = new Map<string, CachedIntegrationRevision>();
  private readonly integrationRevisionEtagReads = new Map<
    string,
    { pending: number; version: number }
  >();
  private readonly pullListEtagCache = new Map<string, CachedPullRequestPage>();
  private readonly pullListEtagEpochs = new Map<string, number>();

  private repoEtagPrefix(scope: SharedRepositoryIdentity): string {
    return `${remoteId(scope.installationId)}:${remoteId(scope.repositoryId)}`;
  }

  private getIntegrationRevisionEtag(
    key: string,
    path: string,
  ): CachedIntegrationRevision | undefined {
    const entry = this.integrationRevisionEtagCache.get(key);
    if (!entry || entry.path !== path) return undefined;
    this.integrationRevisionEtagCache.delete(key);
    this.integrationRevisionEtagCache.set(key, entry);
    return entry;
  }

  private setIntegrationRevisionEtag(key: string, entry: CachedIntegrationRevision): void {
    this.integrationRevisionEtagCache.delete(key);
    this.integrationRevisionEtagCache.set(key, entry);
    while (this.integrationRevisionEtagCache.size > MAX_ETAG_CACHE_ENTRIES) {
      const oldest = this.integrationRevisionEtagCache.keys().next().value;
      if (oldest === undefined) break;
      this.integrationRevisionEtagCache.delete(oldest);
    }
  }

  private invalidateRepoIntegrationRevisionEtags(scope: SharedRepositoryIdentity): void {
    const prefix = `${this.repoEtagPrefix(scope)}:`;
    for (const key of [...this.integrationRevisionEtagCache.keys()]) {
      if (key.startsWith(prefix)) this.integrationRevisionEtagCache.delete(key);
    }
    for (const [key, reads] of this.integrationRevisionEtagReads.entries()) {
      if (key.startsWith(prefix)) reads.version++;
    }
  }

  private getPullListEtag(key: string): CachedPullRequestPage | undefined {
    const entry = this.pullListEtagCache.get(key);
    if (!entry) return undefined;
    this.pullListEtagCache.delete(key);
    this.pullListEtagCache.set(key, entry);
    return entry;
  }

  private setPullListEtag(key: string, entry: CachedPullRequestPage): void {
    this.pullListEtagCache.delete(key);
    this.pullListEtagCache.set(key, entry);
    while (this.pullListEtagCache.size > MAX_ETAG_CACHE_ENTRIES) {
      const oldest = this.pullListEtagCache.keys().next().value;
      if (oldest === undefined) break;
      this.pullListEtagCache.delete(oldest);
    }
  }

  private invalidateRepoPullListEtags(scope: SharedRepositoryIdentity): void {
    const repoPrefix = this.repoEtagPrefix(scope);
    this.pullListEtagEpochs.set(repoPrefix, (this.pullListEtagEpochs.get(repoPrefix) ?? 0) + 1);
    const keyPrefix = `${repoPrefix}:`;
    for (const key of [...this.pullListEtagCache.keys()]) {
      if (key.startsWith(keyPrefix)) this.pullListEtagCache.delete(key);
    }
  }

  private async mintPipelineToken(
    scope: SharedRepositoryIdentity,
  ): Promise<{ token: string; expiresAtMs: number }> {
    const jwt = this.jwt();
    const permissions = await this.installationPermissions(scope.installationId, jwt);
    if (
      permissions.pull_requests !== 'write' ||
      !['read', 'write'].includes(text(permissions.contents))
    )
      throw new GitHubFailure('FORBIDDEN', true);
    const requestedPermissions: Record<string, string> = {
      issues: 'write',
      metadata: 'read',
      contents: permissions.contents === 'write' ? 'write' : 'read',
      pull_requests: 'write',
      ...(['read', 'write'].includes(text(permissions.statuses)) ? { statuses: 'read' } : {}),
      ...(['read', 'write'].includes(text(permissions.checks)) ? { checks: 'read' } : {}),
      ...(['read', 'write'].includes(text(permissions.actions))
        ? { actions: text(permissions.actions) }
        : {}),
    };
    const result = object(
      (
        await this.request(
          '/app/installations/' + scope.installationId + '/access_tokens',
          jwt,
          'POST',
          '{"repository_ids":[' +
            remoteId(scope.repositoryId) +
            '],"permissions":' +
            JSON.stringify(requestedPermissions) +
            '}',
        )
      ).value,
    );
    const token = text(result.token);
    const granted = object(result.permissions);
    const expiresAtMs = Date.parse(text(result.expires_at));
    if (
      !token ||
      expiresAtMs <= this.clock.now().getTime() ||
      !Number.isFinite(expiresAtMs) ||
      granted.issues !== 'write' ||
      granted.pull_requests !== 'write' ||
      !['read', 'write'].includes(text(granted.contents))
    )
      throw new GitHubFailure('FORBIDDEN', true);
    return { token, expiresAtMs };
  }

  private async pipelineToken(scope: SharedRepositoryIdentity): Promise<string> {
    return this.resolveInstallationToken(
      this.tokenCacheKey(scope, 'pipeline'),
      () => this.mintPipelineToken(scope),
      false,
    );
  }

  private async withPipelineToken<T>(
    scope: SharedRepositoryIdentity,
    run: (token: string) => Promise<T>,
  ): Promise<T> {
    const canRetryOn401 = this.hasActiveCachedToken(scope, 'pipeline');
    const token = await this.pipelineToken(scope);
    try {
      return await run(token);
    } catch (error) {
      if (error instanceof GitHubFailure && failureHttpStatus.get(error) === 401) {
        this.evictCachedToken(scope, 'pipeline', token);
        if (canRetryOn401) {
          const refreshed = await this.resolveInstallationToken(
            this.tokenCacheKey(scope, 'pipeline'),
            () => this.mintPipelineToken(scope),
            true,
          );
          try {
            return await run(refreshed);
          } catch (retryError) {
            if (retryError instanceof GitHubFailure && failureHttpStatus.get(retryError) === 401) {
              this.evictCachedToken(scope, 'pipeline', refreshed);
            }
            throw retryError;
          }
        }
      }
      throw error;
    }
  }

  async getIssueDetails(
    scope: SharedRepositoryIdentity,
    number: number,
  ): Promise<SharedGitHubIssueDetails> {
    const path = this.repo(scope) + '/issues/' + number;
    return this.withIssuesToken(scope, async (token) => {
      let raw: unknown;
      try {
        raw = (await this.request(path, token)).value;
      } catch (error) {
        if (error instanceof GitHubFailure && error.code === 'NOT_FOUND')
          throw new GitHubIssueUnavailable();
        throw error;
      }
      const base = await this.issue(raw, scope, token);
      const v = object(raw);
      const authorLogin = text(v.user ? object(v.user).login : '');
      if (!authorLogin) throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
      const assigneeLogins = Array.isArray(v.assignees)
        ? v.assignees.map((entry) => text(object(entry).login)).filter(Boolean)
        : [];
      return { ...base, authorLogin, assigneeLogins };
    });
  }

  async listIssueCommentsDetailed(
    scope: SharedRepositoryIdentity,
    number: number,
  ): Promise<SharedGitHubComment[]> {
    return this.withIssuesToken(scope, async (token) => {
      const values = await this.pages(this.repo(scope) + '/issues/' + number + '/comments', token);
      return values.map((entry) => {
        const v = object(entry);
        const user = v.user ? object(v.user) : {};
        return {
          id: remoteId(v.id),
          body: text(v.body),
          userLogin: text(user.login),
          userType: text(user.type),
          authorAssociation: text(v.author_association),
          appCreator: this.appCreator(v),
          ...(typeof v.created_at === 'string' ? { createdAt: v.created_at } : {}),
        };
      });
    });
  }

  async syncIssueLabels(
    scope: SharedRepositoryIdentity,
    number: number,
    change: { add: CanonicalGitHubStageLabel[]; remove: string[] },
    authorize: () => void,
  ): Promise<void> {
    await this.withIssuesToken(scope, async (token) => {
      if (change.add.length > 0) {
        authorize();
        await this.request(
          this.repo(scope) + '/issues/' + number + '/labels',
          token,
          'POST',
          JSON.stringify({ labels: change.add }),
        );
      }
      for (const label of change.remove) {
        authorize();
        try {
          await this.request(
            this.repo(scope) + '/issues/' + number + '/labels/' + encodeURIComponent(label),
            token,
            'DELETE',
          );
        } catch (error) {
          if (!(error instanceof GitHubFailure && error.code === 'NOT_FOUND')) throw error;
        }
      }
    });
  }

  async checkCollaboratorStanding(
    scope: SharedRepositoryIdentity,
    login: string,
  ): Promise<boolean> {
    if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(login)) return false;
    return this.withIssuesToken(scope, async (token) => {
      try {
        const reply = await this.request(
          this.repo(scope) + '/collaborators/' + encodeURIComponent(login) + '/permission',
          token,
        );
        const permission = text(object(reply.value).permission);
        return ['admin', 'maintain', 'write', 'triage'].includes(permission);
      } catch (error) {
        if (error instanceof GitHubFailure && error.code === 'NOT_FOUND') return false;
        throw error;
      }
    });
  }

  async getIntegrationRevision(
    scope: SharedRepositoryIdentity,
    branch: string,
  ): Promise<{ headSha: string; treeSha: string }> {
    if (!validGitBranch(branch))
      throw new PostboxError('BAD_REQUEST', 'invalid integration branch');
    const encoded = branch.split('/').map(encodeURIComponent).join('/');
    const path = this.repo(scope) + '/commits/heads/' + encoded;
    const etagKey = `${this.repoEtagPrefix(scope)}:${path}`;
    return this.withPipelineToken(scope, async (token) => {
      const reads = this.integrationRevisionEtagReads.get(etagKey) ?? { pending: 0, version: 0 };
      this.integrationRevisionEtagReads.set(etagKey, reads);
      reads.pending++;
      const requestVersion = ++reads.version;
      try {
        const cached = this.getIntegrationRevisionEtag(etagKey, path);
        const reply = await this.request(
          path,
          token,
          'GET',
          undefined,
          cached ? { 'if-none-match': cached.etag } : undefined,
        );
        if (reply.notModified && cached) {
          if (requestVersion === reads.version) {
            this.setIntegrationRevisionEtag(etagKey, {
              ...cached,
              etag: reply.etag ?? cached.etag,
            });
          }
          return { headSha: cached.headSha, treeSha: cached.treeSha };
        }
        const v = object(reply.value);
        const commit = object(v.commit);
        const tree = object(commit.tree);
        const result = {
          headSha: gitObjectSha(v.sha),
          treeSha: gitObjectSha(tree.sha),
        };
        if (requestVersion === reads.version) {
          if (reply.etag) {
            this.setIntegrationRevisionEtag(etagKey, {
              etag: reply.etag,
              path,
              headSha: result.headSha,
              treeSha: result.treeSha,
            });
          } else {
            this.integrationRevisionEtagCache.delete(etagKey);
          }
        }
        return result;
      } finally {
        if (--reads.pending === 0) this.integrationRevisionEtagReads.delete(etagKey);
      }
    });
  }

  private pullRequest(value: unknown, scope: SharedRepositoryIdentity): SharedGitHubPullRequest {
    const v = object(value);
    const number = Number(v.number);
    const head = object(v.head);
    const base = object(v.base);
    const headRepo = head.repo ? object(head.repo) : undefined;
    const baseRepo = object(base.repo);
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      remoteId(baseRepo.id) !== scope.repositoryId ||
      !headRepo ||
      remoteId(headRepo.id) !== scope.repositoryId
    )
      throw new GitHubFailure('FORBIDDEN', true);
    const url = text(v.html_url);
    const headBranch = text(head.ref);
    const baseBranch = text(base.ref);
    if (!url || !validGitBranch(headBranch) || !validGitBranch(baseBranch))
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    return {
      number,
      url,
      headBranch,
      headSha: gitObjectSha(head.sha),
      baseBranch,
    };
  }

  private pullRequestStatus(
    value: unknown,
    scope: SharedRepositoryIdentity,
    expectedNumber: number,
  ): SharedGitHubPullRequestStatus {
    const basePr = this.pullRequest(value, scope);
    if (basePr.number !== expectedNumber) throw new GitHubFailure('FORBIDDEN', true);
    const v = object(value);
    return {
      ...basePr,
      state: v.state === 'closed' ? 'closed' : 'open',
      merged: Boolean(v.merged),
      ...(typeof v.merge_commit_sha === 'string' && isGitObjectSha(v.merge_commit_sha)
        ? { mergeCommitSha: v.merge_commit_sha }
        : {}),
      mergeable: typeof v.mergeable === 'boolean' ? v.mergeable : null,
      ...(typeof v.mergeable_state === 'string' ? { mergeableState: v.mergeable_state } : {}),
    };
  }

  private async fetchPullRequestStatus(
    scope: SharedRepositoryIdentity,
    prNumber: number,
    token: string,
  ): Promise<SharedGitHubPullRequestStatus & { createdAt?: string }> {
    const reply = await this.request(this.repo(scope) + '/pulls/' + prNumber, token);
    const createdAt = object(reply.value).created_at;
    return {
      ...this.pullRequestStatus(reply.value, scope, prNumber),
      ...(typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt))
        ? { createdAt }
        : {}),
    };
  }

  async getPullRequestStatus(
    scope: SharedRepositoryIdentity,
    prNumber: number,
  ): Promise<SharedGitHubPullRequestStatus> {
    if (!Number.isSafeInteger(prNumber) || prNumber < 1)
      throw new PostboxError('BAD_REQUEST', 'invalid pull request number');
    return this.withPipelineToken(scope, (token) =>
      this.fetchPullRequestStatus(scope, prNumber, token),
    );
  }

  async mergePullRequestIfReady(
    scope: SharedRepositoryIdentity,
    input: {
      prNumber: number;
      expectedHeadSha: string;
      mergeMethod?: 'squash' | 'merge' | 'rebase';
    },
    authorize: () => void = () => {},
  ): Promise<SharedGitHubMergeResult> {
    if (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1)
      throw new PostboxError('BAD_REQUEST', 'invalid pull request number');
    if (typeof input.expectedHeadSha !== 'string' || !isGitObjectSha(input.expectedHeadSha))
      throw new PostboxError('BAD_REQUEST', 'invalid pull request head sha');
    const mergeMethod = input.mergeMethod ?? 'squash';
    if (!['squash', 'merge', 'rebase'].includes(mergeMethod))
      throw new PostboxError('BAD_REQUEST', 'invalid pull request merge method');
    return this.withPipelineToken(scope, async (token) => {
      const status = await this.fetchPullRequestStatus(scope, input.prNumber, token);
      if (status.merged) {
        return {
          merged: true,
          ...(status.mergeCommitSha ? { sha: status.mergeCommitSha } : {}),
        };
      }
      if (
        status.state === 'closed' ||
        status.headSha !== input.expectedHeadSha ||
        status.mergeable === false ||
        status.mergeableState === 'dirty'
      ) {
        return { merged: false, reason: 'not_mergeable' };
      }
      const repoPath = this.repo(scope);
      let totalCount: number | undefined;
      let checkRuns: unknown[] = [];
      let statusFailed = false;
      let statusReadBypassed = false;
      let checksReadBypassed = false;
      try {
        const statusReply = await this.request(
          repoPath + '/commits/' + input.expectedHeadSha + '/status',
          token,
        );
        const statusObj = object(statusReply.value);
        const combinedState = text(statusObj.state);
        totalCount =
          typeof statusObj.total_count === 'number'
            ? statusObj.total_count
            : Array.isArray(statusObj.statuses)
              ? statusObj.statuses.length
              : undefined;
        statusFailed = combinedState === 'failure' || combinedState === 'error';
        if (combinedState === 'pending' && (totalCount === undefined || totalCount > 0)) {
          return { merged: false, reason: 'checks_pending' };
        }
      } catch (error) {
        const statusCode =
          error instanceof GitHubFailure ? failureHttpStatus.get(error) : undefined;
        const canBypassStatusRead =
          error instanceof GitHubFailure &&
          (error.code === 'NOT_FOUND' || (error.code === 'FORBIDDEN' && statusCode === 403));
        if (!canBypassStatusRead) {
          throw error;
        }
        statusReadBypassed = true;
      }
      try {
        const checksReply = await this.request(
          repoPath + '/commits/' + input.expectedHeadSha + '/check-runs?per_page=100',
          token,
        );
        const checksObj = object(checksReply.value);
        checkRuns = Array.isArray(checksObj.check_runs) ? checksObj.check_runs : [];
        for (const item of checkRuns) {
          const run = object(item);
          if (text(run.status) !== 'completed') {
            return { merged: false, reason: 'checks_pending' };
          }
        }
        for (const item of checkRuns) {
          const conclusion = text(object(item).conclusion);
          if (FAILED_CHECK_CONCLUSIONS.has(conclusion)) {
            return { merged: false, reason: 'checks_failed' };
          }
        }
      } catch (error) {
        const statusCode =
          error instanceof GitHubFailure ? failureHttpStatus.get(error) : undefined;
        const canBypassChecksRead =
          error instanceof GitHubFailure &&
          (error.code === 'NOT_FOUND' || (error.code === 'FORBIDDEN' && statusCode === 403));
        if (!canBypassChecksRead) {
          throw error;
        }
        checksReadBypassed = true;
      }
      if (statusFailed) {
        return { merged: false, reason: 'checks_failed' };
      }
      if (
        !statusReadBypassed &&
        !checksReadBypassed &&
        (totalCount ?? 0) === 0 &&
        checkRuns.length === 0 &&
        status.createdAt !== undefined
      ) {
        // Give newly opened PRs time to register CI, allowing a small amount of clock skew.
        const ageMs = this.clock.now().getTime() - Date.parse(status.createdAt);
        if (ageMs >= -5_000 && ageMs < 30_000) {
          return { merged: false, reason: 'checks_pending' };
        }
      }
      authorize();
      try {
        const reply = await this.request(
          repoPath + '/pulls/' + input.prNumber + '/merge',
          token,
          'PUT',
          JSON.stringify({
            sha: input.expectedHeadSha,
            merge_method: mergeMethod,
          }),
        );
        const mergedObj = object(reply.value);
        if (!mergedObj.merged) {
          return { merged: false, reason: 'not_mergeable' };
        }
        const sha = text(mergedObj.sha);
        return {
          merged: true,
          ...(sha ? { sha } : {}),
        };
      } catch (error) {
        const statusCode =
          error instanceof GitHubFailure ? failureHttpStatus.get(error) : undefined;
        if (error instanceof GitHubFailure && (statusCode === 405 || statusCode === 409)) {
          return { merged: false, reason: 'not_mergeable' };
        }
        throw error;
      } finally {
        this.invalidateRepoPullListEtags(scope);
        this.invalidateRepoIntegrationRevisionEtags(scope);
      }
    });
  }

  async rerunFailedCheckRuns(
    scope: SharedRepositoryIdentity,
    input: { headSha: string; rerun?: boolean },
    authorize: () => void = () => {},
  ): Promise<{ rerunTriggered: boolean; workflowRunIds: string[]; failedChecks: string[] }> {
    if (
      typeof input.headSha !== 'string' ||
      input.headSha.length !== 40 ||
      !/^[a-f0-9]{40}$/i.test(input.headSha)
    )
      throw new PostboxError('BAD_REQUEST', 'invalid pull request head sha');
    // Token refresh can retry the callback after a later request returns 401.
    const triggeredIds = new Set<string>();
    return this.withPipelineToken(scope, async (token) => {
      const repoPath = this.repo(scope);
      const failedChecks: string[] = [];
      const workflowIds = new Set<string>();
      const addFailure = (name: unknown, conclusion: string, fallback: string): void => {
        if (failedChecks.length >= 10) return;
        const label = text(name).replace(/\s+/g, ' ').trim().slice(0, 200) || fallback;
        failedChecks.push(`${label}: ${conclusion}`);
      };
      const readCiResource = async (path: string): Promise<Record<string, unknown>> => {
        try {
          return object((await this.request(path, token)).value);
        } catch (error) {
          const statusCode =
            error instanceof GitHubFailure ? failureHttpStatus.get(error) : undefined;
          if (
            error instanceof GitHubFailure &&
            (error.code === 'NOT_FOUND' || (error.code === 'FORBIDDEN' && statusCode === 403))
          ) {
            return {};
          }
          throw error;
        }
      };
      const checks = await readCiResource(
        repoPath + '/commits/' + input.headSha + '/check-runs?per_page=100',
      );
      for (const item of Array.isArray(checks.check_runs) ? checks.check_runs : []) {
        const run = object(item);
        const conclusion = text(run.conclusion);
        if (text(run.status) !== 'completed' || !FAILED_CHECK_CONCLUSIONS.has(conclusion)) continue;
        addFailure(run.name, conclusion, 'check');
        const runId = text(run.details_url).match(/\/actions\/runs\/(\d+)(?:\/|$)/)?.[1];
        if (runId) workflowIds.add(runId);
      }
      const status = await readCiResource(repoPath + '/commits/' + input.headSha + '/status');
      for (const item of Array.isArray(status.statuses) ? status.statuses : []) {
        const commitStatus = object(item);
        const state = text(commitStatus.state);
        if (state === 'failure' || state === 'error') {
          addFailure(commitStatus.context, state, 'status');
        }
      }
      if (workflowIds.size === 0) {
        const runs = await readCiResource(
          repoPath + '/actions/runs?head_sha=' + input.headSha + '&per_page=20',
        );
        for (const item of Array.isArray(runs.workflow_runs) ? runs.workflow_runs : []) {
          const run = object(item);
          if (
            text(run.status) !== 'completed' ||
            !FAILED_CHECK_CONCLUSIONS.has(text(run.conclusion)) ||
            (run.head_sha !== undefined &&
              text(run.head_sha).toLowerCase() !== input.headSha.toLowerCase())
          )
            continue;
          const runId = parseRemoteId(run.id);
          if (runId) workflowIds.add(runId);
        }
      }
      const workflowRunIds = [...new Set([...triggeredIds, ...workflowIds])];
      if (input.rerun !== false) {
        for (const runId of workflowRunIds) {
          if (triggeredIds.has(runId)) continue;
          authorize();
          try {
            await this.request(
              repoPath + '/actions/runs/' + runId + '/rerun-failed-jobs',
              token,
              'POST',
            );
            triggeredIds.add(runId);
          } catch (error) {
            const statusCode =
              error instanceof GitHubFailure ? failureHttpStatus.get(error) : undefined;
            if (
              error instanceof GitHubFailure &&
              error.code !== 'RATE_LIMITED' &&
              (statusCode === 403 || statusCode === 404 || statusCode === 422)
            )
              continue;
            throw error;
          }
        }
      }
      return { rerunTriggered: triggeredIds.size > 0, workflowRunIds, failedChecks };
    });
  }

  async listPullRequests(
    scope: SharedRepositoryIdentity,
    headBranch: string,
    baseBranch: string,
    options: { fresh?: boolean } = {},
  ): Promise<SharedGitHubPullRequest[]> {
    if (!validGitBranch(headBranch) || !validGitBranch(baseBranch))
      throw new PostboxError('BAD_REQUEST', 'invalid pull request branch');
    const basePath =
      this.repo(scope) +
      '/pulls?state=open&head=' +
      encodeURIComponent(`${scope.owner}:${headBranch}`) +
      '&base=' +
      encodeURIComponent(baseBranch);
    const repoPrefix = this.repoEtagPrefix(scope);
    if (options.fresh) this.invalidateRepoPullListEtags(scope);
    return this.withPipelineToken(scope, async (token) => {
      const result: SharedGitHubPullRequest[] = [];
      for (let page = 1; page <= this.maxPages; page++) {
        const pagePath = `${basePath}&per_page=100&page=${page}`;
        const etagKey = `${repoPrefix}:${pagePath}`;
        const epochBefore = this.pullListEtagEpochs.get(repoPrefix) ?? 0;
        const cached = options.fresh ? undefined : this.getPullListEtag(etagKey);
        const reply = await this.request(
          pagePath,
          token,
          'GET',
          undefined,
          cached ? { 'if-none-match': cached.etag } : undefined,
        );
        if (reply.notModified && cached) {
          if ((this.pullListEtagEpochs.get(repoPrefix) ?? 0) === epochBefore) {
            this.setPullListEtag(etagKey, { ...cached, etag: reply.etag ?? cached.etag });
          }
          result.push(...cached.prs.map((pr) => ({ ...pr })));
          if (!cached.next) return result;
          continue;
        }
        if (!Array.isArray(reply.value)) throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
        const mapped = reply.value.map((entry) => this.pullRequest(entry, scope));
        if ((this.pullListEtagEpochs.get(repoPrefix) ?? 0) === epochBefore) {
          if (reply.etag) {
            this.setPullListEtag(etagKey, {
              etag: reply.etag,
              prs: mapped.map((pr) => ({ ...pr })),
              next: reply.next,
            });
          } else {
            this.pullListEtagCache.delete(etagKey);
          }
        }
        result.push(...mapped);
        if (!reply.next) return result;
      }
      throw new GitHubFailure('UNCERTAIN', false);
    });
  }

  async upsertPullRequest(
    scope: SharedRepositoryIdentity,
    input: SharedGitHubPullRequestInput,
    authorize: () => void = () => {},
  ): Promise<SharedGitHubPullRequest> {
    if (!validGitBranch(input.headBranch) || !validGitBranch(input.baseBranch))
      throw new PostboxError('BAD_REQUEST', 'invalid pull request branch');
    if (input.number !== undefined && (!Number.isSafeInteger(input.number) || input.number < 1))
      throw new PostboxError('BAD_REQUEST', 'invalid pull request number');
    return this.withPipelineToken(scope, async (token) => {
      authorize();
      try {
        if (input.number !== undefined) {
          const reply = await this.request(
            this.repo(scope) + '/pulls/' + input.number,
            token,
            'PATCH',
            JSON.stringify({
              title: input.title,
              body: input.body,
              base: input.baseBranch,
            }),
          );
          return this.pullRequest(reply.value, scope);
        }
        const reply = await this.request(
          this.repo(scope) + '/pulls',
          token,
          'POST',
          JSON.stringify({
            title: input.title,
            body: input.body,
            head: input.headBranch,
            base: input.baseBranch,
          }),
        );
        return this.pullRequest(reply.value, scope);
      } finally {
        this.invalidateRepoPullListEtags(scope);
      }
    });
  }
}
