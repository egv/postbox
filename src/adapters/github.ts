import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import type { Clock } from '../domain/clock';
import { systemClock } from '../domain/clock';
import { PostboxError, type ErrorCode } from '../domain/errors';
import type {
  CanonicalGitHubStageLabel,
  SharedGitHubComment,
  SharedGitHubExtendedApi,
  SharedGitHubIssueDetails,
  SharedGitHubPullRequest,
  SharedGitHubPullRequestInput,
  SharedRepositoryIdentity,
} from '../domain/shared';

export interface GitHubConfiguration {
  baseUrl: string;
  appId: string;
  appSlug: string;
  privateKey: string;
  apiVersion?: string;
  maxPages?: number;
}
export interface GitHubIssue {
  id: string;
  number: number;
  title: string;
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
interface TrustedBotIdentity {
  readonly id: string;
  readonly login: string;
  readonly type: 'Bot';
}
export class GitHubFailure extends PostboxError {
  constructor(
    code: ErrorCode,
    readonly definitive: boolean,
    readonly retryAt?: string,
  ) {
    super(code, 'GitHub operation unavailable or not authorized');
  }
}
/** Only a direct issue-resource 404, after installation authentication succeeded. */
export class GitHubIssueUnavailable extends GitHubFailure {
  constructor() {
    super('NOT_FOUND', true);
  }
}
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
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
const gitObjectSha = (value: unknown): string => {
  const sha = text(value);
  if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(sha))
    throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
  return sha;
};

/** App credentials stay inside the coordinator. No redirect can forward them. */
export class GitHubClient {
  private readonly key: KeyObject;
  protected readonly base: URL;
  private readonly version: string;
  private readonly maxPages: number;
  private readonly trustedBotCache = new Map<string, TrustedBotIdentity>();
  private readonly trustedBotInFlight = new Map<string, Promise<TrustedBotIdentity>>();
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
  ): Promise<{ value: unknown; next: boolean }> {
    let response: Response;
    try {
      response = await fetch(new URL(this.base.href.replace(/\/$/, '') + path), {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: 'Bearer ' + token,
          'x-github-api-version': this.version,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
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
        throw new GitHubFailure(
          'RATE_LIMITED',
          true,
          new Date(
            Number.isFinite(retryAt) && retryAt <= 8640000000000000 ? retryAt : now + 60000,
          ).toISOString(),
        );
      throw new GitHubFailure(
        response.status === 404
          ? 'NOT_FOUND'
          : response.status === 401 || response.status === 403
            ? 'FORBIDDEN'
            : response.status === 422
              ? 'UNSUPPORTED_CAPABILITY'
              : 'EXTERNAL_UNAVAILABLE',
        response.status >= 400 && response.status < 500,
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
          if (size > 2 * 1024 * 1024) {
            await reader.cancel();
            throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
          }
          chunks.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }
    const bytes = Buffer.concat(chunks).toString('utf8');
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
      return { value, next: /rel="next"/.test(response.headers.get('link') ?? '') };
    } catch (error) {
      if (error instanceof GitHubFailure) throw error;
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    }
  }
  protected repo(scope: SharedRepositoryIdentity): string {
    if (
      ![scope.owner, scope.repository].every(
        (s) => /^[a-zA-Z0-9_.-]+$/.test(s) && s !== '.' && s !== '..',
      )
    )
      throw new PostboxError('FORBIDDEN', 'invalid repository identity');
    return '/repos/' + encodeURIComponent(scope.owner) + '/' + encodeURIComponent(scope.repository);
  }
  async token(scope: SharedRepositoryIdentity): Promise<string> {
    const jwt = this.jwt();
    const app = object((await this.request('/app', jwt)).value);
    if (remoteId(app.id) !== this.config.appId || app.slug !== this.config.appSlug)
      throw new GitHubFailure('FORBIDDEN', true);
    const installation = object(
      (await this.request('/app/installations/' + remoteId(scope.installationId), jwt)).value,
    );
    const permissions = object(installation.permissions);
    if (
      remoteId(installation.id) !== scope.installationId ||
      remoteId(installation.app_id) !== this.config.appId ||
      installation.suspended_at !== null ||
      permissions.issues !== 'write' ||
      !['read', 'write'].includes(text(permissions.metadata))
    )
      throw new GitHubFailure('FORBIDDEN', true);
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
    if (
      !token ||
      Date.parse(text(result.expires_at)) <= this.clock.now().getTime() ||
      !Number.isFinite(Date.parse(text(result.expires_at))) ||
      granted.issues !== 'write'
    )
      throw new GitHubFailure('FORBIDDEN', true);
    return token;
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
  async verifyRepository(scope: SharedRepositoryIdentity): Promise<SharedRepositoryIdentity> {
    const token = await this.token(scope);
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
    const appCreator = pullRequest
      ? this.appCreator(v)
      : await this.issueAppCreator(v, token, authorize);
    return {
      id,
      number,
      title: text(v.title),
      body: text(v.body),
      state: text(v.state),
      labels,
      pullRequest,
      appCreator,
    };
  }
  async getIssue(scope: SharedRepositoryIdentity, number: number): Promise<GitHubIssue> {
    const path = this.repo(scope) + '/issues/' + number;
    const token = await this.token(scope);
    let raw: unknown;
    try {
      raw = (await this.request(path, token)).value;
    } catch (error) {
      if (error instanceof GitHubFailure && error.code === 'NOT_FOUND')
        throw new GitHubIssueUnavailable();
      throw error;
    }
    return this.issue(raw, scope, token);
  }
  async listIssues(scope: SharedRepositoryIdentity): Promise<GitHubIssue[]> {
    const token = await this.token(scope);
    const values = await this.pages(this.repo(scope) + '/issues?state=all', token);
    return Promise.all(values.map((v) => this.issue(v, scope, token)));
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
    const token = await this.token(scope);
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
  }
  async findIssue(scope: SharedRepositoryIdentity, id: string): Promise<GitHubIssue> {
    const issue = (await this.listIssues(scope)).find((i) => i.id === id);
    if (!issue) throw new GitHubFailure('FORBIDDEN', true);
    return issue;
  }
  async parent(scope: SharedRepositoryIdentity, number: number): Promise<GitHubIssue | undefined> {
    const token = await this.token(scope);
    let raw: unknown;
    try {
      raw = (await this.request(this.repo(scope) + '/issues/' + number + '/parent', token)).value;
    } catch (e) {
      if (e instanceof GitHubFailure && e.code === 'NOT_FOUND') return undefined;
      throw e;
    }
    return this.issue(raw, scope, token);
  }
  async createIssue(
    scope: SharedRepositoryIdentity,
    title: string,
    body: string,
    authorize: () => void = () => {},
  ): Promise<GitHubIssue> {
    const token = await this.token(scope);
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
    const token = await this.token(scope);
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
  }
  private comment(value: unknown): GitHubComment {
    const v = object(value);
    return { id: remoteId(v.id), body: text(v.body), appCreator: this.appCreator(v) };
  }
  async comments(scope: SharedRepositoryIdentity, number: number): Promise<GitHubComment[]> {
    return (
      await this.pages(
        this.repo(scope) + '/issues/' + number + '/comments',
        await this.token(scope),
      )
    ).map((v) => this.comment(v));
  }
  async getComment(scope: SharedRepositoryIdentity, id: string): Promise<GitHubComment> {
    return this.comment(
      (
        await this.request(
          this.repo(scope) + '/issues/comments/' + remoteId(id),
          await this.token(scope),
        )
      ).value,
    );
  }
  async writeComment(
    scope: SharedRepositoryIdentity,
    number: number,
    body: string,
    id?: string,
    authorize: () => void = () => {},
  ): Promise<GitHubComment> {
    const token = await this.token(scope);
    authorize();
    return this.comment(
      (
        await this.request(
          this.repo(scope) + '/issues/' + (id ? 'comments/' + remoteId(id) : number + '/comments'),
          token,
          id ? 'PATCH' : 'POST',
          JSON.stringify({ body }),
        )
      ).value,
    );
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
  private async pipelineToken(scope: SharedRepositoryIdentity): Promise<string> {
    const jwt = this.jwt();
    const app = object((await this.request('/app', jwt)).value);
    if (remoteId(app.id) !== this.config.appId || app.slug !== this.config.appSlug)
      throw new GitHubFailure('FORBIDDEN', true);
    const installation = object(
      (await this.request('/app/installations/' + remoteId(scope.installationId), jwt)).value,
    );
    const permissions = object(installation.permissions);
    if (
      remoteId(installation.id) !== scope.installationId ||
      remoteId(installation.app_id) !== this.config.appId ||
      installation.suspended_at !== null ||
      permissions.issues !== 'write' ||
      permissions.pull_requests !== 'write' ||
      !['read', 'write'].includes(text(permissions.contents)) ||
      !['read', 'write'].includes(text(permissions.metadata))
    )
      throw new GitHubFailure('FORBIDDEN', true);
    const result = object(
      (
        await this.request(
          '/app/installations/' + scope.installationId + '/access_tokens',
          jwt,
          'POST',
          '{"repository_ids":[' +
            remoteId(scope.repositoryId) +
            '],"permissions":{"issues":"write","metadata":"read","contents":"read","pull_requests":"write"}}',
        )
      ).value,
    );
    const token = text(result.token);
    const granted = object(result.permissions);
    if (
      !token ||
      Date.parse(text(result.expires_at)) <= this.clock.now().getTime() ||
      !Number.isFinite(Date.parse(text(result.expires_at))) ||
      granted.issues !== 'write' ||
      granted.pull_requests !== 'write' ||
      !['read', 'write'].includes(text(granted.contents))
    )
      throw new GitHubFailure('FORBIDDEN', true);
    return token;
  }

  async getIssueDetails(
    scope: SharedRepositoryIdentity,
    number: number,
  ): Promise<SharedGitHubIssueDetails> {
    const path = this.repo(scope) + '/issues/' + number;
    const token = await this.token(scope);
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
  }

  async listIssueCommentsDetailed(
    scope: SharedRepositoryIdentity,
    number: number,
  ): Promise<SharedGitHubComment[]> {
    const token = await this.token(scope);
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
  }

  async syncIssueLabels(
    scope: SharedRepositoryIdentity,
    number: number,
    change: { add: CanonicalGitHubStageLabel[]; remove: string[] },
    authorize: () => void,
  ): Promise<void> {
    const token = await this.token(scope);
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
  }

  async checkCollaboratorStanding(
    scope: SharedRepositoryIdentity,
    login: string,
  ): Promise<boolean> {
    if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(login)) return false;
    const token = await this.token(scope);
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
  }

  async getIntegrationRevision(
    scope: SharedRepositoryIdentity,
    branch: string,
  ): Promise<{ headSha: string; treeSha: string }> {
    if (!validGitBranch(branch))
      throw new PostboxError('BAD_REQUEST', 'invalid integration branch');
    const token = await this.pipelineToken(scope);
    const encoded = branch.split('/').map(encodeURIComponent).join('/');
    const reply = await this.request(this.repo(scope) + '/commits/heads/' + encoded, token);
    const v = object(reply.value);
    const commit = object(v.commit);
    const tree = object(commit.tree);
    return {
      headSha: gitObjectSha(v.sha),
      treeSha: gitObjectSha(tree.sha),
    };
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

  async listPullRequests(
    scope: SharedRepositoryIdentity,
    headBranch: string,
    baseBranch: string,
  ): Promise<SharedGitHubPullRequest[]> {
    if (!validGitBranch(headBranch) || !validGitBranch(baseBranch))
      throw new PostboxError('BAD_REQUEST', 'invalid pull request branch');
    const token = await this.pipelineToken(scope);
    const path =
      this.repo(scope) +
      '/pulls?state=open&head=' +
      encodeURIComponent(`${scope.owner}:${headBranch}`) +
      '&base=' +
      encodeURIComponent(baseBranch);
    return (await this.pages(path, token)).map((entry) => this.pullRequest(entry, scope));
  }

  async upsertPullRequest(
    scope: SharedRepositoryIdentity,
    input: SharedGitHubPullRequestInput,
    authorize: () => void = () => {},
  ): Promise<SharedGitHubPullRequest> {
    if (!validGitBranch(input.headBranch) || !validGitBranch(input.baseBranch))
      throw new PostboxError('BAD_REQUEST', 'invalid pull request branch');
    const token = await this.pipelineToken(scope);
    authorize();
    if (input.number !== undefined) {
      if (!Number.isSafeInteger(input.number) || input.number < 1)
        throw new PostboxError('BAD_REQUEST', 'invalid pull request number');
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
  }
}
