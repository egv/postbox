import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import type { Clock } from '../domain/clock';
import { systemClock } from '../domain/clock';
import { PostboxError, type ErrorCode } from '../domain/errors';
import type { SharedRepositoryIdentity } from '../domain/shared';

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
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
  return value as Record<string, unknown>;
};
export const remoteId = (value: unknown): string => {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== 'string' || !/^[1-9][0-9]{0,29}$/.test(id))
    throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
  return id;
};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** App credentials stay inside the coordinator. No redirect can forward them. */
export class GitHubClient {
  private readonly key: KeyObject;
  private readonly base: URL;
  private readonly version: string;
  private readonly maxPages: number;
  constructor(
    private readonly config: GitHubConfiguration,
    private readonly clock: Clock = systemClock,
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
  private jwt(): string {
    const now = Math.floor(this.clock.now().getTime() / 1000);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const payload =
      part({ alg: 'RS256', typ: 'JWT' }) +
      '.' +
      part({ iat: now - 30, exp: now + 300, iss: this.config.appId });
    return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), this.key).toString('base64url');
  }
  private async request(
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
        ? parse(bytes, (key, value, context) =>
            ['id', 'app_id'].includes(key) && typeof value === 'number'
              ? remoteId(context?.source ?? value)
              : value,
          )
        : {};
      return { value, next: /rel="next"/.test(response.headers.get('link') ?? '') };
    } catch (error) {
      if (error instanceof GitHubFailure) throw error;
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    }
  }
  private repo(scope: SharedRepositoryIdentity): string {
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
  private async pages(path: string, token: string, repositoryList = false): Promise<unknown[]> {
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
  private appCreator(value: Record<string, unknown>): boolean {
    const user = value.user ? object(value.user) : undefined;
    const app = value.performed_via_github_app ? object(value.performed_via_github_app) : undefined;
    return Boolean(
      user &&
      app &&
      user.type === 'Bot' &&
      user.login === this.config.appSlug + '[bot]' &&
      remoteId(app.id) === this.config.appId,
    );
  }
  private issue(value: unknown, scope: SharedRepositoryIdentity): GitHubIssue {
    const v = object(value);
    const number = Number(v.number);
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      v.repository_url !== this.base.href.replace(/\/$/, '') + this.repo(scope)
    )
      throw new GitHubFailure('FORBIDDEN', true);
    return {
      id: remoteId(v.id),
      number,
      title: text(v.title),
      body: text(v.body),
      state: text(v.state),
      labels: Array.isArray(v.labels)
        ? v.labels.map((l) => (typeof l === 'string' ? l : text(object(l).name)))
        : [],
      pullRequest: Boolean(v.pull_request),
      appCreator: this.appCreator(v),
    };
  }
  async getIssue(scope: SharedRepositoryIdentity, number: number): Promise<GitHubIssue> {
    const path = this.repo(scope) + '/issues/' + number;
    const token = await this.token(scope);
    try {
      return this.issue((await this.request(path, token)).value, scope);
    } catch (error) {
      if (error instanceof GitHubFailure && error.code === 'NOT_FOUND')
        throw new GitHubIssueUnavailable();
      throw error;
    }
  }
  async listIssues(scope: SharedRepositoryIdentity): Promise<GitHubIssue[]> {
    return (await this.pages(this.repo(scope) + '/issues?state=all', await this.token(scope))).map(
      (v) => this.issue(v, scope),
    );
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
      issues.push(...reply.value.map((value) => this.issue(value, scope)));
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
    try {
      return this.issue(
        (
          await this.request(
            this.repo(scope) + '/issues/' + number + '/parent',
            await this.token(scope),
          )
        ).value,
        scope,
      );
    } catch (e) {
      if (e instanceof GitHubFailure && e.code === 'NOT_FOUND') return undefined;
      throw e;
    }
  }
  async createIssue(
    scope: SharedRepositoryIdentity,
    title: string,
    body: string,
    authorize: () => void = () => {},
  ): Promise<GitHubIssue> {
    const token = await this.token(scope);
    authorize();
    return this.issue(
      (
        await this.request(
          this.repo(scope) + '/issues',
          token,
          'POST',
          JSON.stringify({ title, body }),
        )
      ).value,
      scope,
    );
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
