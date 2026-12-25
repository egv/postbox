/**
 * Spec 054 — Turnkey Server Coordinator Bootstrap & Factory Web Portal Auth.
 *
 * Self-contained: a loopback fake GitHub (App JWT + installation-token REST API, OAuth
 * Authorization Code + PKCE with a verified `code_verifier`, Device Flow) and a real, dynamically
 * generated RSA-2048 App key. Every secret in play — the PEM, the 32-byte keys, every token and
 * the OAuth client secret — is generated at runtime; none is hardcoded.
 *
 * Independence: the one-command bootstrap (init → boot → first automatic admission) is a memoized
 * file-level fixture, the Factory Web Portal suite runs on its own isolated app and database, and
 * every test that mutates fake state does so on state no other test reads. Any test or filtered
 * subset passes on its own.
 */
import { createHash, generateKeyPairSync, randomBytes, verify, type KeyObject } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { FastifyInstance, InjectOptions } from 'fastify';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  listCoordinatorRepos,
  runCoordinatorCli,
  type FactoryBootstrapLayout,
} from '../../src/cli/coordinator-init';
import { startPoolCoordinator, type PoolCoordinatorHandle } from '../../src/cli/pool-coordinator';
import { loadConfig } from '../../src/config/config';
import { loadSharedFile } from '../../src/config/shared-file';
import { FakeClock } from '../../src/domain/clock';
import { newId } from '../../src/domain/ids';
import type { SharedConfiguration, SharedScopeRecord } from '../../src/domain/shared';
import { buildApp } from '../../src/http/app';
import { createPortalSessionGuard } from '../../src/http/routes/factory-portal';
import { startLogCapture, stopLogCapture } from '../../src/obs/logger';
import {
  PORTAL_CSRF_HEADER,
  PORTAL_SESSION_COOKIE,
  PortalAuthService,
} from '../../src/services/portal-auth';
import { buildServices } from '../../src/services/container';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

// ===== Fake GitHub: App API, installation token API, user API, OAuth (PKCE) and Device Flow =====

type Persona = 'collab' | 'outsider' | 'admin' | 'ttl';
type Access = 'admin' | 'write' | 'read' | 'none';
interface FakeIssue {
  id: string;
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  user: { login: string; type: string };
}
interface FakeRepo {
  id: string;
  owner: string;
  name: string;
  installationId: string;
  permissions: Record<string, string>;
}
interface FakeCall {
  method: string;
  path: string;
  auth: 'jwt' | 'installation' | 'user' | 'none';
}

const USERS: Record<Persona, { id: number; login: string }> = {
  collab: { id: 42, login: 'octocat' },
  outsider: { id: 99, login: 'stranger' },
  admin: { id: 7, login: 'boss' },
  ttl: { id: 5, login: 'timer' },
};
const FULL_PERMISSIONS = {
  issues: 'write',
  pull_requests: 'write',
  contents: 'read',
  metadata: 'read',
};
const APP_ID = '1';
const APP_SLUG = 'fixture-app';
const INSTALLATION_ID = '987654321';
const COORDINATOR_URL = 'http://127.0.0.1:7077';
const s256 = (value: string) => createHash('sha256').update(value, 'ascii').digest('base64url');

function fakeGitHub(publicKey: KeyObject) {
  // Synthetic bearer values, generated per run like every other secret here.
  const TOKENS: Record<Persona, string> = {
    collab: `gho_${randomBytes(18).toString('hex')}`,
    outsider: `gho_${randomBytes(18).toString('hex')}`,
    admin: `gho_${randomBytes(18).toString('hex')}`,
    ttl: `gho_${randomBytes(18).toString('hex')}`,
  };
  const installationToken = `ghs_${randomBytes(18).toString('hex')}`;
  const repos = new Map<string, FakeRepo>();
  const issues = new Map<string, FakeIssue[]>();
  const comments = new Map<string, Array<{ id: string; body: string }>>();
  const access = new Map<string, Access>();
  const calls: FakeCall[] = [];
  const device = { user: 'collab' as Persona, polls: new Map<string, number>() };
  /** Pending PKCE challenges: a code exchange must present a verifier that hashes to one. */
  const challenges = new Set<string>();
  const verifiers: Array<{ verifier: string; challenge: string }> = [];
  let baseUrl = '';
  const key = (owner: string, name: string) => `${owner}/${name}`;
  const repoOf = (path: string) =>
    /^\/repos\/([^/]+)\/([^/]+)(\/|$)/.exec(path)?.slice(1, 3).join('/');
  const personaOf = (token: string | undefined): Persona | undefined =>
    (Object.keys(TOKENS) as Persona[]).find((persona) => TOKENS[persona] === token);
  const accessOf = (login: string, repository: string) =>
    access.get(`${login}|${repository}`) ??
    (login === USERS.outsider.login ? 'none' : login === USERS.admin.login ? 'admin' : 'write');
  const flags = (level: Access) => ({
    admin: level === 'admin',
    maintain: level === 'admin',
    push: level === 'write' || level === 'admin',
    triage: level !== 'none',
    pull: level !== 'none',
  });
  const repoJson = (repo: FakeRepo, token: string | undefined) => {
    const persona = personaOf(token);
    return {
      id: Number(repo.id),
      name: repo.name,
      full_name: key(repo.owner, repo.name),
      private: true,
      owner: { login: repo.owner },
      ...(persona
        ? { permissions: flags(accessOf(USERS[persona].login, key(repo.owner, repo.name))) }
        : {}),
    };
  };
  const issueJson = (scope: string, issue: FakeIssue) => ({
    ...issue,
    repository_url: `${baseUrl}/repos/${scope}`,
    performed_via_github_app: { id: Number(APP_ID) },
  });

  /** Issue, label, comment and hierarchy endpoints under an installation token. */
  function issueApi(
    repo: FakeRepo,
    method: string,
    path: string,
    url: URL,
    raw: string,
    send: (status: number, value: unknown) => void,
  ) {
    const scope = key(repo.owner, repo.name);
    const list = issues.get(scope) ?? [];
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const appUser = { login: `${APP_SLUG}[bot]`, type: 'Bot' };
    if (path === `/repos/${scope}/issues` && method === 'GET') {
      const page = Number(url.searchParams.get('page') ?? 1);
      return send(200, page === 1 ? list.map((issue) => issueJson(scope, issue)) : []);
    }
    if (path === `/repos/${scope}/issues` && method === 'POST') {
      const issue: FakeIssue = {
        id: String(500 + list.length),
        number: 100 + list.length,
        title: String(body.title ?? ''),
        body: String(body.body ?? ''),
        state: 'open',
        labels: [],
        user: appUser,
      };
      list.push(issue);
      return send(201, issueJson(scope, issue));
    }
    const match = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)(.*)$/.exec(path);
    if (!match) return send(404, { message: 'Not Found' });
    const issue = list.find((candidate) => candidate.number === Number(match[1]));
    if (!issue) return send(404, { message: 'Not Found' });
    const suffix = match[2]!;
    const labelsJson = () => issue.labels.map((name) => ({ name }));
    if (suffix === '') return send(200, issueJson(scope, issue));
    if (suffix === '/labels' && method === 'POST') {
      for (const label of (body.labels as string[]) ?? []) issue.labels.push(label);
      return send(200, labelsJson());
    }
    if (suffix.startsWith('/labels/') && method === 'DELETE') {
      const label = decodeURIComponent(suffix.slice('/labels/'.length));
      const index = issue.labels.indexOf(label);
      if (index === -1) return send(404, { message: 'Not Found' });
      issue.labels.splice(index, 1);
      return send(200, labelsJson());
    }
    const threadKey = `${scope}#${issue.number}`;
    const thread = comments.get(threadKey) ?? [];
    if (suffix === '/comments' && method === 'GET') return send(200, thread);
    if (suffix === '/comments' && method === 'POST') {
      const comment = {
        id: String(900 + thread.length),
        body: String(body.body ?? ''),
        user: appUser,
      };
      thread.push(comment);
      comments.set(threadKey, thread);
      return send(201, comment);
    }
    if (suffix === '/sub_issues' || suffix === '/dependencies/blocked_by')
      return send(method === 'GET' ? 200 : 201, method === 'GET' ? [] : issueJson(scope, issue));
    return send(404, { message: 'Not Found' });
  }

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    const url = new URL(request.url!, baseUrl);
    const path = url.pathname;
    const method = request.method ?? 'GET';
    const bearer = request.headers.authorization?.replace(/^Bearer /, '');
    const isJwt = Boolean(bearer && bearer.split('.').length === 3);
    calls.push({
      method,
      path: path + url.search,
      auth: isJwt
        ? 'jwt'
        : bearer === installationToken
          ? 'installation'
          : personaOf(bearer)
            ? 'user'
            : 'none',
    });
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    const form = Object.fromEntries(new URLSearchParams(raw));

    // --- OAuth web endpoints (no API version header) ---
    if (path === '/login/device/code' && method === 'POST')
      return send(200, {
        device_code: `dev_${device.user}_${randomBytes(8).toString('hex')}`,
        user_code: 'ABCD-WXYZ',
        verification_uri: `${baseUrl}/login/device`,
        verification_uri_complete: `${baseUrl}/login/device?user_code=ABCD-WXYZ`,
        expires_in: 900,
        interval: 1,
      });
    if (path === '/login/oauth/access_token' && method === 'POST') {
      if (form.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
        const persona = /^dev_(collab|outsider|admin|ttl)_/.exec(form.device_code ?? '')?.[1] as
          Persona | undefined;
        if (!persona) return send(200, { error: 'expired_token' });
        const polls = (device.polls.get(form.device_code!) ?? 0) + 1;
        device.polls.set(form.device_code!, polls);
        if (polls < 2) return send(200, { error: 'authorization_pending', interval: 5 });
        return send(200, { access_token: TOKENS[persona], token_type: 'bearer' });
      }
      // Authorization Code + PKCE: the verifier must hash (S256) to a challenge this fake issued
      // for a login that is still pending; a challenge is single-use like the code it protects.
      const verifier = form.code_verifier ?? '';
      const challenge = s256(verifier);
      verifiers.push({ verifier, challenge });
      if (!verifier || !challenges.has(challenge)) return send(400, { error: 'invalid_grant' });
      challenges.delete(challenge);
      const persona = (
        /ttl/.test(form.code ?? '')
          ? 'ttl'
          : /outsider/.test(form.code ?? '')
            ? 'outsider'
            : /admin/.test(form.code ?? '')
              ? 'admin'
              : 'collab'
      ) as Persona;
      return send(200, { access_token: TOKENS[persona], token_type: 'bearer' });
    }

    // --- Every REST call carries the pinned API version ---
    if (request.headers['x-github-api-version'] !== '2026-03-10')
      return send(400, { message: 'version required' });

    // --- App JWT surface: the App, its installations and per-repository installations ---
    const installationPath = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(path);
    if (path === '/app' || path.startsWith('/app/installations/') || installationPath) {
      const parts = (bearer ?? '').split('.');
      if (
        parts.length !== 3 ||
        !verify(
          'RSA-SHA256',
          Buffer.from(parts[0]! + '.' + parts[1]!),
          publicKey,
          Buffer.from(parts[2]!, 'base64url'),
        )
      )
        return send(401, { message: 'Bad credentials' });
      if (path === '/app') return send(200, { id: Number(APP_ID), slug: APP_SLUG });
      if (installationPath) {
        const repo = repos.get(installationPath[1]!);
        return repo
          ? send(200, {
              id: Number(repo.installationId),
              app_id: Number(APP_ID),
              suspended_at: null,
              permissions: repo.permissions,
            })
          : send(404, { message: 'Not Found' });
      }
      if (/^\/app\/installations\/[^/]+\/access_tokens$/.test(path) && method === 'POST')
        return send(201, {
          token: installationToken,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: FULL_PERMISSIONS,
        });
      if (path === `/app/installations/${INSTALLATION_ID}`)
        return send(200, {
          id: Number(INSTALLATION_ID),
          app_id: Number(APP_ID),
          suspended_at: null,
          permissions: FULL_PERMISSIONS,
        });
      return send(404, { message: 'Not Found' });
    }
    if (bearer === installationToken) {
      if (path === '/installation/repositories')
        return send(200, {
          repositories: [...repos.values()].map((repo) => ({
            id: Number(repo.id),
            name: repo.name,
            full_name: key(repo.owner, repo.name),
            owner: { login: repo.owner },
          })),
        });
      const repo = repos.get(repoOf(path) ?? '');
      if (repo && path === `/repos/${key(repo.owner, repo.name)}`)
        return send(200, repoJson(repo, bearer));
      if (repo) return issueApi(repo, method, path, url, raw, send);
    }
    const persona = personaOf(bearer);
    if (persona) {
      if (path === '/user')
        return send(200, { id: USERS[persona].id, login: USERS[persona].login, type: 'User' });
      const repo = repos.get(repoOf(path) ?? '');
      if (repo && path === `/repos/${key(repo.owner, repo.name)}`)
        return send(200, repoJson(repo, bearer));
      const permission = /^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(path);
      if (repo && permission) {
        const level = accessOf(permission[1]!, key(repo.owner, repo.name));
        const subject = Object.values(USERS).find((user) => user.login === permission[1]);
        if (level === 'none' || !subject) return send(404, { message: 'Not Found' });
        return send(200, { permission: level, role_name: level, user: subject });
      }
    }
    return send(404, { message: 'Not Found' });
  };

  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  return {
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      return baseUrl;
    },
    baseUrl: () => baseUrl,
    installationToken,
    repos,
    calls,
    device,
    verifiers,
    expectCodeChallenge: (challenge: string) => challenges.add(challenge),
    addRepo(
      owner: string,
      name: string,
      id: string,
      permissions: Record<string, string> = FULL_PERMISSIONS,
    ) {
      const repo = { id, owner, name, installationId: INSTALLATION_ID, permissions };
      repos.set(key(owner, name), repo);
      issues.set(key(owner, name), []);
      return repo;
    },
    addIssue(
      owner: string,
      name: string,
      title: string,
      labels: string[],
      state: FakeIssue['state'] = 'open',
    ) {
      const scope = key(owner, name);
      const list = issues.get(scope) ?? [];
      const issue: FakeIssue = {
        id: String(1000 + list.length + Number(repos.get(scope)!.id)),
        number: 1 + list.length,
        title,
        body: `Implement ${title}`,
        state,
        labels,
        user: { login: 'owner', type: 'User' },
      };
      list.push(issue);
      return issue;
    },
    /** Standing for one login on one repository; defaults leave every other test untouched. */
    setAccess(login: string, scope: string, level: Access) {
      access.set(`${login}|${scope}`, level);
    },
    count(method: string, pattern: RegExp) {
      return calls.filter((call) => call.method === method && pattern.test(call.path)).length;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ===== Helpers =====

type Fake = ReturnType<typeof fakeGitHub>;
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const mode = (path: string) => (lstatSync(path).mode & 0o7777).toString(8).padStart(4, '0');
const digest = (path: string) => sha256(readFileSync(path));

function cliCapture() {
  const output: string[] = [];
  const sink = () =>
    new Writable({
      write(chunk: unknown, _encoding, done) {
        output.push(String(chunk));
        done();
      },
    });
  return { output, stdout: sink(), stderr: sink(), text: () => output.join('') };
}

async function waitFor<T>(read: () => T, accept: (value: T) => boolean, ms = 25_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (accept(value)) return value;
    if (Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Uniform response over a real listener (fetch) or an injected app. */
interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  setCookies: string[];
  text: string;
  json: () => unknown;
}
interface Transport {
  (
    method: string,
    url: string,
    headers?: Record<string, string | undefined>,
    payload?: InjectOptions['payload'],
  ): Promise<Reply>;
}
const listener =
  (base: string): Transport =>
  async (method, url, headers = {}, payload) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: Object.fromEntries(
        Object.entries(headers).filter(([, value]) => value !== undefined),
      ) as Record<string, string>,
      body: payload === undefined ? undefined : JSON.stringify(payload),
      redirect: 'manual',
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      setCookies: response.headers.getSetCookie(),
      text,
      json: () => JSON.parse(text) as unknown,
    };
  };
const injected =
  (app: FastifyInstance): Transport =>
  async (method, url, headers = {}, payload) => {
    const options: InjectOptions = { method, url, headers };
    if (payload !== undefined) options.payload = payload;
    const response = await app.inject(options);
    const text = String(response.body);
    return {
      status: response.statusCode as number,
      headers: response.headers as Reply['headers'],
      setCookies: [response.headers['set-cookie']].flat().filter((v): v is string => !!v),
      text,
      json: () => JSON.parse(text) as unknown,
    };
  };
const header = (reply: Reply, name: string) => {
  const value = reply.headers[name];
  return Array.isArray(value) ? value[0] : value;
};
const cookiePair = (reply: Reply, name: string) =>
  reply.setCookies.find((cookie) => cookie.startsWith(`${name}=`))?.split(';')[0] ?? '';
const cookieAttributes = (reply: Reply, name: string) =>
  reply.setCookies.find((cookie) => cookie.startsWith(`${name}=`)) ?? '';

interface Identity {
  githubLogin: string;
  githubUserId: string;
  csrfToken: string;
  role: string;
  scopes: Array<{ scopeId: string }>;
}
interface Login {
  reply: Reply;
  cookie: string;
  identity: Identity;
  challenge: string;
  state: string;
  stateCookie: string;
}
/** Start (PKCE S256 challenge registered with the fake) and complete one OAuth login. */
async function oauthLogin(
  call: Transport,
  code: string,
  cookieOverride?: string,
  stateOverride?: string,
): Promise<Login> {
  const start = await call('GET', '/v1/portal/auth/start?format=json');
  const authorizeUrl = (start.json() as { authorizeUrl: string }).authorizeUrl;
  const state = (start.json() as { state: string }).state;
  const stateCookie = cookiePair(start, 'postbox_portal_oauth_state');
  const challenge = new URL(authorizeUrl).searchParams.get('code_challenge') ?? '';
  fake.expectCodeChallenge(challenge);
  const reply = await call(
    'GET',
    `/v1/portal/auth/callback?code=${code}&state=${encodeURIComponent(stateOverride ?? state)}&format=json`,
    { cookie: cookieOverride ?? stateCookie },
  );
  return {
    reply,
    cookie: cookiePair(reply, PORTAL_SESSION_COOKIE),
    identity: reply.json() as Identity,
    challenge,
    state,
    stateCookie,
  };
}
const portalCall = (
  call: Transport,
  method: string,
  url: string,
  options: {
    cookie?: string;
    origin?: string;
    csrf?: string;
    payload?: InjectOptions['payload'];
  } = {},
) =>
  call(
    method,
    url,
    {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.csrf ? { [PORTAL_CSRF_HEADER]: options.csrf } : {}),
      ...(options.payload !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    options.payload,
  );
const logout = (call: Transport, options: { cookie?: string; origin?: string; csrf?: string }) =>
  portalCall(call, 'POST', '/v1/portal/auth/logout', options);
const me = (call: Transport, cookie?: string) =>
  portalCall(call, 'GET', '/v1/portal/me', { cookie });

const runsFor = (store: Store, tenantId: string, scopeId: string) =>
  store.listSharedRuns(tenantId).filter((run) => run.scopeId === scopeId);
const activeSessions = (database: Database.Database, tenantId: string) =>
  (
    database
      .prepare(
        'SELECT COUNT(*) AS n FROM portal_session WHERE tenant_id = ? AND revoked_at IS NULL',
      )
      .get(tenantId) as { n: number }
  ).n;
const scopeRecord = (tenantId: string, name: string, repositoryId: string): SharedScopeRecord => {
  const at = new Date().toISOString();
  return {
    tenantId,
    scopeId: `owner/${name}`,
    integrationId: `github-app:${APP_ID}`,
    installationId: INSTALLATION_ID,
    repositoryId,
    owner: 'owner',
    repository: name,
    eligibleLabel: 'postbox',
    allowedPoolIds: [],
    plannerPoolIds: [],
    requiredChecks: [],
    maxConcurrent: 4,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    qaStage: 'required',
    revision: 1,
    createdAt: at,
    updatedAt: at,
  };
};

// ===== Fixture: one-command bootstrap → boot → first automatic admission (memoized) =====

let fake: Fake;
let root: string;
let pemPath: string;
let oauthSecret: string;

interface Bootstrap {
  stateDir: string;
  layout: FactoryBootstrapLayout;
  tenantId: string;
  /** Everything `coordinator init` printed. */
  out: string;
  /** Structured log records captured across init and boot. */
  records: Array<Record<string, unknown>>;
  secrets: string[];
  automationToken: string;
  operatorToken: string;
  firstIssue: FakeIssue;
  handle: PoolCoordinatorHandle;
}
let bootstrapping: Promise<Bootstrap> | undefined;
const bootstrap = () => (bootstrapping ??= bootstrapOnce());

const initArgs = (stateDir: string, repo: string) => [
  'init',
  '--state-dir',
  stateDir,
  '--coordinator-url',
  COORDINATOR_URL,
  '--repo',
  repo,
  '--github-app-id',
  APP_ID,
  '--github-app-slug',
  APP_SLUG,
  '--github-private-key',
  pemPath,
  '--github-api-url',
  fake.baseUrl(),
  '--portal-github-client-id',
  'Iv1.fixture',
  '--portal-github-client-secret-file',
  join(root, 'oauth.secret'),
  '--portal-github-oauth-url',
  fake.baseUrl(),
];
const coordinatorEnv = (configPath: string, dbPath: string) =>
  ({
    PATH: process.env.PATH!,
    LOG_LEVEL: 'silent',
    AUTH_MODE: 'local',
    PORT: '0',
    POSTBOX_LISTENER_PROFILE: 'shared',
    SHARED_CONFIG_FILE: configPath,
    POSTBOX_DB: dbPath,
    POSTBOX_POOL_COORDINATOR_URL: COORDINATOR_URL,
    POSTBOX_POOL_BINARY_BASE_URL: 'https://github.com/egv/postbox/releases/latest/download',
    POSTBOX_POOL_GITHUB_API_URL: fake.baseUrl(),
  }) satisfies NodeJS.ProcessEnv;

async function bootstrapOnce(): Promise<Bootstrap> {
  const stateDir = join(root, 'state');
  const captured = cliCapture();
  const records = startLogCapture();
  try {
    const code = await runCoordinatorCli(initArgs(stateDir, 'owner/repo1'), {
      stdout: captured.stdout,
      stderr: captured.stderr,
    });
    if (code !== 0) throw new Error(captured.text());
    const layout: FactoryBootstrapLayout = {
      stateDir,
      dbPath: join(stateDir, 'postbox.db'),
      configPath: join(stateDir, 'coordinator.json'),
      replayKeyPath: join(stateDir, 'replay.key'),
      vaultKeyPath: join(stateDir, 'vault.key'),
      automationTokenPath: join(stateDir, 'automation.token'),
      operatorTokenPath: join(stateDir, 'operator.token'),
      bootstrapPath: join(stateDir, 'bootstrap.json'),
      privateKeyPath: join(stateDir, 'github-app.pem'),
    };
    const raw = readFileSync(layout.configPath, 'utf8');
    const tenantId = `shared:${(JSON.parse(raw) as { collaborationId: string }).collaborationId}`;
    const automationToken = readFileSync(layout.automationTokenPath, 'utf8').trim();
    const operatorToken = readFileSync(layout.operatorTokenPath, 'utf8').trim();
    const secrets = [
      readFileSync(layout.replayKeyPath).toString('hex'),
      readFileSync(layout.replayKeyPath).toString('base64'),
      readFileSync(layout.vaultKeyPath).toString('hex'),
      automationToken,
      operatorToken,
      readFileSync(pemPath, 'utf8')
        .split('\n')
        .find((line) => line.length > 40)!,
      oauthSecret,
      fake.installationToken,
    ];
    const firstIssue = fake.addIssue('owner', 'repo1', 'Turn the crank', ['postbox']);
    const handle = await startPoolCoordinator(coordinatorEnv(layout.configPath, layout.dbPath));
    const admitted = await waitFor(
      () => runsFor(handle.store, tenantId, 'owner/repo1'),
      (list) => list.some((run) => run.parentIssueId === firstIssue.id),
    );
    if (!admitted.some((run) => run.parentIssueId === firstIssue.id))
      throw new Error('the booted coordinator did not admit the postbox-labelled issue');
    return {
      stateDir,
      layout,
      tenantId,
      out: captured.text(),
      records,
      secrets,
      automationToken,
      operatorToken,
      firstIssue,
      handle,
    };
  } finally {
    stopLogCapture();
  }
}

let preparingLiveFixture: Promise<void> | undefined;
const prepareLiveFixture = () =>
  (preparingLiveFixture ??= (async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-054-')));
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    pemPath = join(root, 'fixture-app.pem');
    writeFileSync(pemPath, pem, { mode: 0o600 });
    fake = fakeGitHub(publicKey);
    await fake.listen();
    fake.addRepo('owner', 'repo1', '111111');
    fake.addRepo('owner', 'repo2', '222222');
    oauthSecret = randomBytes(24).toString('base64url');
    writeFileSync(join(root, 'oauth.secret'), oauthSecret, { mode: 0o600 });
    await bootstrap();
  })());

afterAll(async () => {
  await bootstrapping?.then(({ handle }) => handle.close());
  await fake?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('US1 · one-command coordinator bootstrap (FR-001, FR-002, SC-001, SC-002)', () => {
  beforeAll(prepareLiveFixture);
  it('verifies the App installation, writes 0700/0600 material, seeds SQLite and prints no secret', async () => {
    const { layout, stateDir, tenantId, out, records, secrets, automationToken, operatorToken } =
      await bootstrap();
    // GitHub verification used the real App JWT for the App surface, then an installation token.
    expect(fake.calls.filter((call) => call.auth === 'jwt').map((call) => call.path)).toEqual(
      expect.arrayContaining([
        '/app',
        `/repos/owner/repo1/installation`,
        `/app/installations/${INSTALLATION_ID}/access_tokens`,
      ]),
    );
    expect(
      fake.calls.some((call) => call.auth === 'installation' && call.path === '/repos/owner/repo1'),
    ).toBe(true);

    expect(mode(stateDir)).toBe('0700');
    for (const file of [
      'replay.key',
      'vault.key',
      'automation.token',
      'operator.token',
      'coordinator.json',
      'github-app.pem',
      'session.key',
      'oauth.secret',
    ])
      expect(mode(join(stateDir, file)), file).toBe('0600');
    expect(lstatSync(layout.configPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(layout.replayKeyPath)).toHaveLength(32);
    expect(readFileSync(layout.vaultKeyPath)).toHaveLength(32);
    expect(automationToken).not.toBe(operatorToken);

    const config = JSON.parse(readFileSync(layout.configPath, 'utf8')) as {
      github: {
        pipelineExtensions: boolean;
        appId: string;
        appSlug: string;
        privateKeyFile: string;
      };
      credentials: Array<{
        id: string;
        permissions: string[];
        tokenHash: string;
        scopeIds: string[];
      }>;
      acceptedDesigns: unknown[];
      artifactOrigins: string[];
      automationCredentialFile: string;
      webhookSecretFile?: string;
      portal: { githubClientId: string; githubClientSecretFile: string };
    };
    expect(config.github.pipelineExtensions).toBe(true);
    expect(config.github).toMatchObject({
      appId: APP_ID,
      appSlug: APP_SLUG,
      privateKeyFile: join(stateDir, 'github-app.pem'),
    });
    const automation = config.credentials.find((credential) => credential.id === 'automation')!;
    const operator = config.credentials.find((credential) => credential.id === 'operator')!;
    expect(automation.permissions).toEqual(['watch', 'reconcile']);
    expect(operator.permissions).toEqual(['operator']);
    expect(automation.tokenHash).toBe(sha256(automationToken));
    expect(operator.tokenHash).toBe(sha256(operatorToken));
    expect(automation.scopeIds).toEqual(['owner/repo1']);
    expect(config.acceptedDesigns).toHaveLength(1);
    expect(config.artifactOrigins).toEqual([COORDINATOR_URL]);
    expect(config.automationCredentialFile).toBe(layout.automationTokenPath);
    expect(config.webhookSecretFile).toBeUndefined();
    expect(config.portal).toMatchObject({
      githubClientId: 'Iv1.fixture',
      githubClientSecretFile: join(stateDir, 'oauth.secret'),
    });
    const raw = readFileSync(layout.configPath, 'utf8');
    for (const secret of secrets)
      expect(raw.includes(secret), 'config must hold hashes only').toBe(false);

    // The strict loader accepts the generated file.
    expect(() => loadSharedFile(layout.configPath)).not.toThrow();
    // SQLite: tenant + scope seeded, no manual scope_put.
    const seeded = listCoordinatorRepos({ stateDir });
    expect(seeded.tenantId).toBe(tenantId);
    expect(seeded.scopes.map((scope) => scope.scopeId)).toEqual(['owner/repo1']);
    expect(seeded.scopes[0]).toMatchObject({
      installationId: INSTALLATION_ID,
      repositoryId: '111111',
      eligibleLabel: 'postbox',
      enabled: true,
    });

    // Output: paths and commands only — zero secret material anywhere.
    expect(out).toContain('Start the coordinator:');
    expect(out).toContain(`SHARED_CONFIG_FILE='${layout.configPath}'`);
    expect(out).toContain('postbox invite create --repo owner/repo1');
    for (const secret of secrets) expect(out.includes(secret), 'secret in CLI output').toBe(false);
    const logs = JSON.stringify(records);
    for (const secret of secrets)
      expect(logs.includes(secret), 'secret in structured logs').toBe(false);
  });

  it('boots from the generated files and admits a postbox-labelled issue with no manual scope_put (SC-001)', async () => {
    const { handle, tenantId, firstIssue, records, secrets } = await bootstrap();
    expect(
      runsFor(handle.store, tenantId, 'owner/repo1').map((run) => run.parentIssueId),
    ).toContain(firstIssue.id);
    // It polled the repository through the installation token without any webhook.
    expect(fake.count('GET', /^\/repos\/owner\/repo1\/issues\?/)).toBeGreaterThan(0);
    expect(
      fake.calls.some(
        (call) => call.path === `/app/installations/${INSTALLATION_ID}/access_tokens`,
      ),
    ).toBe(true);
    for (const secret of secrets) expect(JSON.stringify(records).includes(secret)).toBe(false);
  });

  it('re-running init without --force fails closed and keeps every key and credential', async () => {
    const { layout } = await bootstrap();
    const before = Object.fromEntries(
      readdirSync(layout.stateDir).map((name) => [name, digest(join(layout.stateDir, name))]),
    );
    const captured = cliCapture();
    const code = await runCoordinatorCli(initArgs(layout.stateDir, 'owner/repo1'), {
      stdout: captured.stdout,
      stderr: captured.stderr,
    });
    expect(code).toBe(1);
    expect(captured.text()).toContain('--force');
    const after = Object.fromEntries(
      readdirSync(layout.stateDir).map((name) => [name, digest(join(layout.stateDir, name))]),
    );
    expect(after).toEqual(before);
    for (const secret of (await bootstrap()).secrets)
      expect(captured.text().includes(secret)).toBe(false);
  });

  it('names the exact missing permissions and writes nothing when the installation lacks them', async () => {
    // A repository no other test reads, so the live coordinator's polling is never affected.
    fake.addRepo('owner', 'denied', '333333', {
      issues: 'read',
      pull_requests: 'read',
      contents: 'read',
      metadata: 'read',
    });
    const stateDir = join(root, 'denied');
    const captured = cliCapture();
    const code = await runCoordinatorCli(initArgs(stateDir, 'owner/denied'), {
      stdout: captured.stdout,
      stderr: captured.stderr,
    });
    expect(code).toBe(1);
    const out = captured.text();
    expect(out).toContain('issues: write (found read)');
    expect(out).toContain('pull_requests: write (found read)');
    expect(out).toContain('https://github.com/apps/fixture-app/permissions');
    expect(readdirSync(root).includes('denied') ? readdirSync(stateDir) : []).toEqual([]);
  });
});

describe('US1 edge cases · symlinked and loose-permission state directories', () => {
  beforeAll(prepareLiveFixture);
  const run = async (stateDir: string) => {
    const captured = cliCapture();
    const code = await runCoordinatorCli(initArgs(stateDir, 'owner/repo1'), {
      stdout: captured.stdout,
      stderr: captured.stderr,
    });
    return { code, out: captured.text() };
  };
  it('refuses a 0755 state directory', async () => {
    await bootstrap();
    const loose = join(root, 'loose');
    mkdirSync(loose, { mode: 0o755 });
    chmodSync(loose, 0o755); // a 0077 umask would otherwise tighten the fixture to 0700
    const { code, out } = await run(loose);
    expect(code).toBe(1);
    expect(out).toContain('chmod 0700');
    expect(readdirSync(loose)).toEqual([]);
  });
  it('refuses a symlinked state directory (leaf and ancestor) without writing through it', async () => {
    await bootstrap();
    const real = join(root, 'real');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(join(root, 'missing'), join(root, 'leaf-link'));
    symlinkSync(real, join(root, 'dir-link'));
    const leaf = await run(join(root, 'leaf-link'));
    expect(leaf.code).toBe(1);
    expect(leaf.out).toMatch(/must not contain symlinks|must not be a symlink/);
    const ancestor = await run(join(root, 'dir-link', 'state'));
    expect(ancestor.code).toBe(1);
    expect(ancestor.out).toContain('must not contain symlinks');
    expect(readdirSync(real)).toEqual([]);
  });
});

describe('US1 scenario 3 · repo add / repo list on a live coordinator (FR-003)', () => {
  beforeAll(prepareLiveFixture);
  it('registers owner/repo2, starts polling it, and keeps owner/repo1 working without a restart', async () => {
    const { layout, tenantId, secrets, firstIssue, handle } = await bootstrap();
    const runsBefore = runsFor(handle.store, tenantId, 'owner/repo1').length;
    const callsBefore = fake.count('GET', /^\/repos\/owner\/repo1\/issues\?/);
    const captured = cliCapture();
    const code = await runCoordinatorCli(
      ['repo', 'add', '--state-dir', layout.stateDir, '--repo', 'owner/repo2'],
      { stdout: captured.stdout, stderr: captured.stderr },
    );
    expect(code).toBe(0);
    expect(captured.text()).toContain('Registered owner/repo2');
    for (const secret of secrets) expect(captured.text().includes(secret)).toBe(false);
    // Validated against the App installation, then registered in SQLite and coordinator.json.
    expect(fake.calls.some((call) => call.path === '/repos/owner/repo2/installation')).toBe(true);
    expect(
      listCoordinatorRepos({ stateDir: layout.stateDir })
        .scopes.map((scope) => scope.scopeId)
        .sort(),
    ).toEqual(['owner/repo1', 'owner/repo2']);
    const config = JSON.parse(readFileSync(layout.configPath, 'utf8')) as {
      credentials: Array<{
        id: string;
        scopeIds: string[];
        repositories: Array<{ repositoryId: string }>;
      }>;
    };
    for (const id of ['automation', 'operator']) {
      const credential = config.credentials.find((entry) => entry.id === id)!;
      expect(credential.scopeIds).toEqual(['owner/repo1', 'owner/repo2']);
      expect(credential.repositories.map((repository) => repository.repositoryId).sort()).toEqual([
        '111111',
        '222222',
      ]);
    }
    expect(mode(layout.configPath)).toBe('0600');
    const listed = cliCapture();
    expect(
      await runCoordinatorCli(['repo', 'list', '--state-dir', layout.stateDir, '--json'], {
        stdout: listed.stdout,
        stderr: listed.stderr,
      }),
    ).toBe(0);
    expect(
      (JSON.parse(listed.text()) as { scopes: Array<{ scopeId: string }> }).scopes.map(
        (scope) => scope.scopeId,
      ),
    ).toEqual(['owner/repo1', 'owner/repo2']);
    for (const secret of secrets) expect(listed.text().includes(secret)).toBe(false);

    // The running coordinator hot-syncs the registry and admits in the new repository…
    const second = fake.addIssue('owner', 'repo2', 'Second repository work', ['postbox']);
    const runs = await waitFor(
      () => runsFor(handle.store, tenantId, 'owner/repo2'),
      (list) => list.some((run) => run.parentIssueId === second.id),
    );
    expect(runs.map((run) => run.parentIssueId)).toContain(second.id);
    expect(fake.count('GET', /^\/repos\/owner\/repo2\/issues\?/)).toBeGreaterThan(0);
    // …while the first repository is untouched: its run survives, the hot-synced automation
    // credential still covers it and the reconciler holds no error for it.
    expect(
      runsFor(handle.store, tenantId, 'owner/repo1').map((run) => run.parentIssueId),
    ).toContain(firstIssue.id);
    const automation = handle.shared.credentials.find(
      (credential) => credential.id === 'automation',
    )!;
    expect(automation.scopeIds).toEqual(['owner/repo1', 'owner/repo2']);
    expect(automation.repositories.map((repository) => repository.repositoryId).sort()).toEqual([
      '111111',
      '222222',
    ]);
    // The integration lease settles (no error) once the new scope's discovery completes; the
    // first repository's own watch progress must be complete and error-free throughout.
    const leaseNow = () => handle.store.getSharedReconcileLease(tenantId, `github-app:${APP_ID}`)!;
    const lease = await waitFor(leaseNow, (value) => value.lastError === undefined, 15_000);
    expect(lease.lastError).toBeUndefined();
    expect(lease.watch?.['owner/repo1']).toMatchObject({
      installationId: INSTALLATION_ID,
      repositoryId: '111111',
      scanComplete: true,
    });
    expect(lease.watch?.['owner/repo1']?.lastError).toBeUndefined();
    // A complete scan of an already-watched repository repeats every 60 s: the next issue in
    // owner/repo1 is admitted on that pass, with no restart and no webhook.
    const again = fake.addIssue('owner', 'repo1', 'Still turning', ['postbox']);
    const nextScan = Date.parse(lease.watch?.['owner/repo1']?.nextScanAt ?? '');
    const remaining = nextScan - Date.now() + 1500;
    if (Number.isFinite(nextScan) && remaining > 0)
      await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 70_000)));
    const first = await waitFor(
      () => runsFor(handle.store, tenantId, 'owner/repo1'),
      (list) => list.some((run) => run.parentIssueId === again.id),
      20_000,
    );
    expect(first.length).toBeGreaterThanOrEqual(runsBefore + 1);
    expect(first.map((run) => run.parentIssueId)).toContain(again.id);
    expect(fake.count('GET', /^\/repos\/owner\/repo1\/issues\?/)).toBeGreaterThan(callsBefore);
  }, 110_000);

  it('shows only authorized Mission Control boards to a signed-in portal operator', async () => {
    const { handle, tenantId, firstIssue } = await bootstrap();
    const call = listener(handle.address);
    const run = runsFor(handle.store, tenantId, 'owner/repo1').find(
      (entry) => entry.parentIssueId === firstIssue.id,
    )!;
    const board = `/mission-control/runs/${run.runId}/board`;
    const data = '/mission-control/data?history=true';
    expect((await call('GET', board)).status).toBe(404);
    expect((await call('GET', '/mission-control')).text).toContain('data-portal="true"');
    const anonymous = await call('GET', data);
    expect(anonymous.text).not.toContain(run.runId);
    expect(anonymous.json()).toMatchObject({ portalAccess: 'signed-out' });
    const contributor = await oauthLogin(call, 'collab-board');
    expect((await call('GET', board, { cookie: contributor.cookie })).status).toBe(404);

    fake.setAccess(USERS.admin.login, 'owner/repo2', 'none');
    const { cookie, identity } = await oauthLogin(call, 'admin-board');
    expect(identity.role).toBe('operator');
    const snapshot = await call('GET', data, { cookie });
    expect(snapshot.status).toBe(200);
    expect(snapshot.text).toContain(run.runId);
    expect(snapshot.json()).toMatchObject({ portalAccess: 'observer' });
    expect(header(snapshot, 'cache-control')).toBe('no-store');
    expect(snapshot.text).not.toContain(identity.csrfToken);
    expect((await call('GET', board, { cookie })).status).toBe(200);
    for (const other of runsFor(handle.store, tenantId, 'owner/repo2')) {
      expect(snapshot.text).not.toContain(other.runId);
      expect(
        (await call('GET', `/mission-control/runs/${other.runId}/board`, { cookie })).status,
      ).toBe(404);
    }
    expect((await call('GET', '/v1/crew/now', { cookie })).status).toBe(401);
    expect((await call('GET', data, { cookie, authorization: 'Bearer invalid' })).status).toBe(401);
    expect(
      (await logout(call, { cookie, origin: COORDINATOR_URL, csrf: identity.csrfToken })).status,
    ).toBe(200);
    expect((await call('GET', board, { cookie })).status).toBe(404);
    expect((await call('GET', data, { cookie })).text).not.toContain(run.runId);
  });

  it('serves the portal on the real listener: /factory shell and /me without a session', async () => {
    const { handle } = await bootstrap();
    const call = listener(handle.address);
    const page = await call('GET', '/factory');
    expect(page.status).toBe(200);
    expect(header(page, 'content-security-policy')).toContain("default-src 'none'");
    expect(header(page, 'cache-control')).toBe('no-store');
    expect((await me(call)).status).toBe(401);
  });
});

describe('US2 · GitHub-authenticated Factory Web Portal sessions (FR-004, FR-005, SC-003)', () => {
  beforeAll(prepareLiveFixture);
  // Isolated app: its own in-memory database, both scopes seeded explicitly (no dependency on
  // the live repo-add scenario) and no automation credential, so nothing polls in the background.
  let close: () => Promise<void>;
  let call: Transport;
  let portalAuth: PortalAuthService;
  let database: Database.Database;
  let tenantId: string;
  beforeAll(async () => {
    const { layout } = await bootstrap();
    database = new Database(':memory:');
    const store = new SqliteStore(':memory:', () => database);
    const services = buildServices(
      loadConfig(coordinatorEnv(layout.configPath, layout.dbPath)),
      store,
    );
    delete services.config.shared!.automationCredentialFile;
    const shared = services.config.shared!;
    tenantId = `shared:${shared.collaborationId}`;
    const at = new Date().toISOString();
    store.transaction(() => {
      store.insertTenant({ id: tenantId, name: tenantId, createdAt: at });
      store.putSharedScope({
        ...scopeRecord(tenantId, 'repo1', '111111'),
        createdAt: at,
        updatedAt: at,
      });
      store.putSharedScope({
        ...scopeRecord(tenantId, 'repo2', '222222'),
        createdAt: at,
        updatedAt: at,
      });
    });
    portalAuth = new PortalAuthService({
      store,
      shared,
      coordinatorUrl: COORDINATOR_URL,
      database,
    });
    const app = buildApp(services, { portalAuth, coordinatorUrl: COORDINATOR_URL });
    call = injected(app);
    close = async () => {
      await app.close();
      store.close();
    };
  });
  afterAll(async () => {
    await close();
  });

  it('serves the /factory shell with a strict CSP and navigation', async () => {
    const page = await call('GET', '/factory');
    expect(page.status).toBe(200);
    expect(header(page, 'content-type')).toContain('text/html');
    expect(header(page, 'cache-control')).toBe('no-store');
    expect(header(page, 'x-content-type-options')).toBe('nosniff');
    expect(header(page, 'referrer-policy')).toBe('no-referrer');
    const csp = header(page, 'content-security-policy') ?? '';
    for (const directive of [
      "default-src 'none'",
      "connect-src 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ])
      expect(csp, directive).toContain(directive);
    expect(csp).toMatch(/script-src 'sha256-[A-Za-z0-9+/]{43}='/);
    expect(csp).toMatch(/style-src 'sha256-[A-Za-z0-9+/]{43}='/);
    expect(csp).not.toContain('unsafe-inline');
    for (const label of ['Mission Control', 'My Keys', 'Specialist Hosts'])
      expect(page.text).toContain(label);
    expect(page.text).toContain('/v1/portal/auth/logout');
  });

  it('is not mounted under the legacy listener profile', async () => {
    const store = new SqliteStore(':memory:');
    const app = buildApp(buildServices(loadConfig({ PATH: process.env.PATH! }), store));
    try {
      expect((await injected(app)('GET', '/factory')).status).toBe(404);
      expect((await injected(app)('GET', '/v1/portal/me')).status).toBe(404);
    } finally {
      await app.close();
      store.close();
    }
  });

  it('OAuth Authorization Code + PKCE: a collaborator receives a signed session cookie and /me lists its scopes', async () => {
    const start = await call('GET', '/v1/portal/auth/start');
    expect(start.status).toBe(302);
    const authorize = new URL(header(start, 'location') ?? '');
    expect(authorize.origin).toBe(fake.baseUrl());
    expect(authorize.pathname).toBe('/login/oauth/authorize');
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize.searchParams.get('client_id')).toBe('Iv1.fixture');
    const stateCookie = cookieAttributes(start, 'postbox_portal_oauth_state');
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax']) expect(stateCookie).toContain(flag);

    // The login actually completed: the verifier the coordinator submitted at the token
    // exchange hashes (S256) to the challenge of THIS authorize URL.
    const login = await oauthLogin(call, 'collab-code-1');
    expect(login.reply.status).toBe(200);
    expect(login.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const submitted = fake.verifiers.at(-1)!;
    expect(submitted.challenge).toBe(login.challenge);
    expect(s256(submitted.verifier)).toBe(login.challenge);

    const attributes = cookieAttributes(login.reply, PORTAL_SESSION_COOKIE);
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/'])
      expect(attributes).toContain(flag);
    expect(
      login.reply.setCookies.some((entry) => entry.startsWith('postbox_portal_oauth_state=;')),
    ).toBe(true);
    expect(login.identity).toMatchObject({
      githubLogin: 'octocat',
      githubUserId: '42',
      role: 'contributor',
    });
    expect(login.identity.scopes.map((scope) => scope.scopeId).sort()).toEqual([
      'owner/repo1',
      'owner/repo2',
    ]);
    const mine = await me(call, login.cookie);
    expect(mine.status).toBe(200);
    expect(mine.json()).toMatchObject({
      githubLogin: 'octocat',
      role: 'contributor',
      csrfToken: login.identity.csrfToken,
    });
    expect((mine.json() as { authorizedScopeIds: string[] }).authorizedScopeIds.sort()).toEqual([
      'owner/repo1',
      'owner/repo2',
    ]);

    // Bodyless logout exactly as the shell sends it: Origin + CSRF header, no body.
    const logoutSpy = vi.spyOn(portalAuth, 'logout');
    const readSpy = vi.spyOn(portalAuth, 'authenticateSession');
    const before = activeSessions(database, tenantId);
    // Positive controls: the instrumented boundary is reached by valid requests…
    readSpy.mockClear();
    expect((await me(call, login.cookie)).status).toBe(200);
    expect(readSpy).toHaveBeenCalledTimes(1);
    logoutSpy.mockClear();
    const signedOut = await logout(call, {
      cookie: login.cookie,
      origin: COORDINATOR_URL,
      csrf: login.identity.csrfToken,
    });
    expect(signedOut.status).toBe(200);
    expect(signedOut.json()).toEqual({ ok: true });
    expect(
      signedOut.setCookies.some(
        (entry) => entry.startsWith(`${PORTAL_SESSION_COOKIE}=;`) && /Max-Age=0/.test(entry),
      ),
    ).toBe(true);
    expect(logoutSpy).toHaveBeenCalledTimes(1);
    // The logged-out cookie no longer authenticates: server-side revocation, not merely a
    // cleared cookie or a lower aggregate count.
    expect((await me(call, login.cookie)).status).toBe(401);
    expect(activeSessions(database, tenantId)).toBe(before - 1);
    // …and never reached by a rejected mutation: zero session reads, zero revocations.
    const second = await oauthLogin(call, 'collab-code-2');
    expect(second.reply.status).toBe(200);
    // Each login carries its own challenge and verifier; nothing is reused across logins.
    expect(second.challenge).not.toBe(login.challenge);
    expect(fake.verifiers.at(-1)).toMatchObject({ challenge: second.challenge });
    expect(fake.verifiers.at(-1)!.verifier).not.toBe(submitted.verifier);
    const rejected = [
      { cookie: second.cookie, origin: COORDINATOR_URL },
      { cookie: second.cookie, csrf: second.identity.csrfToken },
      { cookie: second.cookie, origin: 'https://evil.example', csrf: second.identity.csrfToken },
      { cookie: second.cookie, origin: COORDINATOR_URL, csrf: 'forged' },
    ];
    for (const attempt of rejected) {
      readSpy.mockClear();
      logoutSpy.mockClear();
      const reply = await logout(call, attempt);
      expect(reply.status, JSON.stringify(Object.keys(attempt))).toBe(403);
      expect(reply.json()).toMatchObject({ code: 'FORBIDDEN' });
      expect(readSpy).toHaveBeenCalledTimes(0);
      expect(logoutSpy).toHaveBeenCalledTimes(0);
    }
    expect((await me(call, second.cookie)).status).toBe(200);
    readSpy.mockRestore();
    logoutSpy.mockRestore();
  });

  it('rejects a mismatched state/cookie pair and a replayed callback without creating a session', async () => {
    const before = activeSessions(database, tenantId);
    // The state of one login presented with the state cookie of another.
    const other = await call('GET', '/v1/portal/auth/start?format=json');
    const otherCookie = cookiePair(other, 'postbox_portal_oauth_state');
    const mismatched = await oauthLogin(call, 'collab-mismatch', otherCookie);
    expect(mismatched.reply.status).toBe(400);
    expect(mismatched.cookie).toBe('');
    expect(activeSessions(database, tenantId)).toBe(before);
    // The same state and cookie completed once, then presented again: single-use.
    const replayable = await oauthLogin(call, 'collab-replay');
    expect(replayable.reply.status).toBe(200);
    expect(activeSessions(database, tenantId)).toBe(before + 1);
    const replayed = await call(
      'GET',
      `/v1/portal/auth/callback?code=collab-replay&state=${encodeURIComponent(replayable.state)}&format=json`,
      { cookie: replayable.stateCookie },
    );
    expect(replayed.status).toBe(400);
    expect(replayed.json()).toMatchObject({ code: 'BAD_REQUEST' });
    expect(cookiePair(replayed, PORTAL_SESSION_COOKIE)).toBe('');
    expect(activeSessions(database, tenantId)).toBe(before + 1);
  });

  it('denies an unaffiliated GitHub user with 403 and persists no session', async () => {
    const before = activeSessions(database, tenantId);
    const outsider = await oauthLogin(call, 'outsider-code-1');
    expect(outsider.reply.status).toBe(403);
    expect(outsider.reply.json()).toMatchObject({ code: 'FORBIDDEN' });
    expect(
      outsider.reply.setCookies.some((entry) => entry.startsWith(`${PORTAL_SESSION_COOKIE}=`)),
    ).toBe(false);
    expect((await me(call, outsider.cookie)).status).toBe(401);
    expect(activeSessions(database, tenantId)).toBe(before);
  });

  it('Device Flow fallback: start + poll signs a collaborator in and rejects an outsider', async () => {
    fake.device.user = 'collab';
    const start = await portalCall(call, 'POST', '/v1/portal/auth/device', {
      origin: COORDINATOR_URL,
      payload: { action: 'start' },
    });
    expect(start.status).toBe(200);
    const flow = start.json() as { deviceCode: string; userCode: string; verificationUri: string };
    expect(flow).toMatchObject({
      userCode: 'ABCD-WXYZ',
      verificationUri: `${fake.baseUrl()}/login/device`,
    });
    const pending = await portalCall(call, 'POST', '/v1/portal/auth/device', {
      origin: COORDINATOR_URL,
      payload: { action: 'poll', deviceCode: flow.deviceCode },
    });
    expect(pending.status).toBe(200);
    expect(pending.json()).toMatchObject({ status: 'pending' });
    const authorized = await portalCall(call, 'POST', '/v1/portal/auth/device', {
      origin: COORDINATOR_URL,
      payload: { action: 'poll', deviceCode: flow.deviceCode },
    });
    expect(authorized.status).toBe(200);
    expect(authorized.json()).toMatchObject({ status: 'authorized', githubLogin: 'octocat' });
    const cookie = cookiePair(authorized, PORTAL_SESSION_COOKIE);
    expect(cookie).not.toBe('');
    expect((await me(call, cookie)).status).toBe(200);
    // Origin is validated before anything else on this mutating route.
    expect(
      (
        await portalCall(call, 'POST', '/v1/portal/auth/device', {
          origin: 'https://evil.example',
          payload: { action: 'start' },
        })
      ).status,
    ).toBe(403);

    fake.device.user = 'outsider';
    const denied = await portalCall(call, 'POST', '/v1/portal/auth/device', {
      origin: COORDINATOR_URL,
      payload: { action: 'start' },
    });
    const deniedFlow = (denied.json() as { deviceCode: string }).deviceCode;
    await portalCall(call, 'POST', '/v1/portal/auth/device', {
      origin: COORDINATOR_URL,
      payload: { action: 'poll', deviceCode: deniedFlow },
    });
    const rejected = await portalCall(call, 'POST', '/v1/portal/auth/device', {
      origin: COORDINATOR_URL,
      payload: { action: 'poll', deviceCode: deniedFlow },
    });
    expect(rejected.status).toBe(403);
    expect(rejected.setCookies.some((entry) => entry.startsWith(`${PORTAL_SESSION_COOKIE}=`))).toBe(
      false,
    );
    expect((await me(call, cookie)).status).toBe(200);
  });

  it('exports a Spec 055 mutation guard that fails closed with FORBIDDEN before the store is touched', async () => {
    const guard = createPortalSessionGuard(portalAuth);
    const { cookie, identity } = await oauthLogin(call, 'collab-code-3');
    const request = (headers: Record<string, string | undefined>) => ({ headers }) as never;
    const readSpy = vi.spyOn(portalAuth, 'authenticateSession');
    try {
      // Positive controls.
      readSpy.mockClear();
      await expect(guard.requireSession(request({ cookie }))).resolves.toMatchObject({
        session: { githubLogin: 'octocat' },
      });
      expect(readSpy).toHaveBeenCalledTimes(1);
      readSpy.mockClear();
      await expect(
        guard.requireMutation(
          request({ cookie, origin: COORDINATOR_URL, [PORTAL_CSRF_HEADER]: identity.csrfToken }),
        ),
      ).resolves.toMatchObject({ session: { githubLogin: 'octocat' } });
      expect(readSpy).toHaveBeenCalledTimes(1);
      // Every bad or missing Origin / CSRF token is an exact FORBIDDEN with zero session reads.
      const attempts: Array<Record<string, string | undefined>> = [
        { cookie, origin: COORDINATOR_URL },
        { cookie, [PORTAL_CSRF_HEADER]: identity.csrfToken },
        { cookie, origin: 'https://evil.example', [PORTAL_CSRF_HEADER]: identity.csrfToken },
        { cookie, origin: COORDINATOR_URL, [PORTAL_CSRF_HEADER]: 'forged' },
      ];
      for (const headers of attempts) {
        readSpy.mockClear();
        await expect(guard.requireMutation(request(headers))).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(readSpy).toHaveBeenCalledTimes(0);
      }
      readSpy.mockClear();
      await expect(
        guard.requireMutation(
          request({ origin: COORDINATOR_URL, [PORTAL_CSRF_HEADER]: identity.csrfToken }),
        ),
      ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(readSpy).toHaveBeenCalledTimes(0);
      expect((await me(call, cookie)).status).toBe(200);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('edge case: revoked repository access is dropped at the 15-minute standing TTL', async () => {
    // Own clock, own database and a login no other test uses, so shared standing is never mutated.
    const clock = new FakeClock(new Date('2026-06-01T00:00:00.000Z'));
    const { layout } = await bootstrap();
    const database = new Database(':memory:');
    const store = new SqliteStore(':memory:', () => database);
    const services = buildServices(
      loadConfig(coordinatorEnv(layout.configPath, layout.dbPath)),
      store,
    );
    delete services.config.shared!.automationCredentialFile;
    const shared = services.config.shared!;
    const tenantId = `shared:${shared.collaborationId}`;
    const at = clock.now().toISOString();
    store.transaction(() => {
      store.insertTenant({ id: tenantId, name: tenantId, createdAt: at });
      store.putSharedScope({
        ...scopeRecord(tenantId, 'repo1', '111111'),
        createdAt: at,
        updatedAt: at,
      });
      store.putSharedScope({
        ...scopeRecord(tenantId, 'repo2', '222222'),
        createdAt: at,
        updatedAt: at,
      });
    });
    const portalAuth = new PortalAuthService({
      store,
      shared,
      coordinatorUrl: COORDINATOR_URL,
      database,
      clock,
    });
    const app = buildApp(services, { portalAuth, coordinatorUrl: COORDINATOR_URL });
    const call = injected(app);
    try {
      const login = await oauthLogin(call, 'ttl-code-1');
      expect(login.reply.status).toBe(200);
      expect(login.identity.scopes.map((scope) => scope.scopeId).sort()).toEqual([
        'owner/repo1',
        'owner/repo2',
      ]);

      // Both scopes stand until the standing TTL elapses; then GitHub is consulted again.
      fake.setAccess(USERS.ttl.login, 'owner/repo2', 'none');
      clock.advanceMs(14 * 60_000);
      expect(((await me(call, login.cookie)).json() as Identity).scopes).toHaveLength(2);
      clock.advanceMs(60_000 + 1_000);
      const dropped = await me(call, login.cookie);
      expect(dropped.status).toBe(200);
      expect((dropped.json() as Identity).scopes.map((scope) => scope.scopeId)).toEqual([
        'owner/repo1',
      ]);

      // Losing the last scope revokes the session: 403 now, 401 afterwards.
      fake.setAccess(USERS.ttl.login, 'owner/repo1', 'none');
      clock.advanceMs(15 * 60_000 + 1_000);
      const revoked = await me(call, login.cookie);
      expect(revoked.status).toBe(403);
      expect(revoked.json()).toMatchObject({ code: 'FORBIDDEN' });
      expect((await me(call, login.cookie)).status).toBe(401);
    } finally {
      await app.close();
      store.close();
    }
  });
});

describe('US3 · always-on coordinator service (FR-006)', () => {
  beforeAll(prepareLiveFixture);
  it('--dry-run emits a hardened unit and a secret-free environment without writing', async () => {
    const { layout, secrets } = await bootstrap();
    const before = readdirSync(layout.stateDir);
    const captured = cliCapture();
    const code = await runCoordinatorCli(
      ['service', 'install', '--state-dir', layout.stateDir, '--dry-run'],
      { stdout: captured.stdout, stderr: captured.stderr },
    );
    expect(code).toBe(0);
    const out = captured.text();
    for (const line of [
      'UMask=0077',
      'NoNewPrivileges=true',
      'Restart=on-failure',
      'EnvironmentFile=',
      '[Install]',
      'WantedBy=multi-user.target',
    ])
      expect(out).toContain(line);
    expect(out).toContain(`SHARED_CONFIG_FILE=${layout.configPath}`);
    expect(out).toContain(`POSTBOX_DB=${layout.dbPath}`);
    for (const secret of secrets) expect(out.includes(secret)).toBe(false);
    expect(readdirSync(layout.stateDir)).toEqual(before);
  });

  it('--unit-dir writes the unit and a 0600 env file with zero inline secrets', async () => {
    const { layout, secrets } = await bootstrap();
    const unitDir = join(root, 'units');
    mkdirSync(unitDir, { recursive: true, mode: 0o755 });
    const envFile = join(root, 'coordinator.env');
    const captured = cliCapture();
    const code = await runCoordinatorCli(
      [
        'service',
        'install',
        '--state-dir',
        layout.stateDir,
        '--unit-dir',
        unitDir,
        '--env-file',
        envFile,
        '--user',
        'postbox',
        '--exec-start',
        '/usr/bin/node /opt/postbox/src/cli/pool-coordinator.ts start',
      ],
      { stdout: captured.stdout, stderr: captured.stderr },
    );
    expect(code).toBe(0);
    const unitPath = join(unitDir, 'postbox-coordinator.service');
    expect(lstatSync(unitPath).isSymbolicLink()).toBe(false);
    expect(lstatSync(envFile).isSymbolicLink()).toBe(false);
    expect(mode(envFile)).toBe('0600');
    const unit = readFileSync(unitPath, 'utf8');
    const environment = readFileSync(envFile, 'utf8');
    expect(unit).toContain(
      'ExecStart=/usr/bin/node /opt/postbox/src/cli/pool-coordinator.ts start',
    );
    expect(unit).toContain('User=postbox');
    expect(environment).toContain(`SHARED_CONFIG_FILE=${layout.configPath}`);
    expect(environment).toContain(
      'POSTBOX_POOL_BINARY_BASE_URL=https://github.com/egv/postbox/releases/latest/download',
    );
    for (const secret of secrets) {
      expect(unit.includes(secret)).toBe(false);
      expect(environment.includes(secret)).toBe(false);
    }
    expect(captured.text()).toContain('Unit written:');
  });
});

describe('programmatic operations stay in step with the CLI', () => {
  beforeAll(prepareLiveFixture);
  it('addCoordinatorRepo is idempotent on an already registered repository', async () => {
    const { layout, tenantId } = await bootstrap();
    const { addCoordinatorRepo } = await import('../../src/cli/coordinator-init');
    const target =
      fake.repos.has('owner/repo2') &&
      listCoordinatorRepos({ stateDir: layout.stateDir }).scopes.some(
        (scope) => scope.scopeId === 'owner/repo2',
      )
        ? 'owner/repo2'
        : 'owner/repo1';
    const again = await addCoordinatorRepo({ stateDir: layout.stateDir, repo: target });
    expect(again.created).toBe(false);
    expect(again.tenantId).toBe(tenantId);
    expect(
      listCoordinatorRepos({ stateDir: layout.stateDir }).scopes.length,
    ).toBeGreaterThanOrEqual(1);
  });
});

/** Injected bootstrap coverage: no sockets, subprocesses or external GitHub requests. */
async function isolatedPortalFixture(configured = true) {
  const clock = new FakeClock();
  const store = new SqliteStore(':memory:');
  const tenantId = 'shared:portal-shell';
  const shared: SharedConfiguration = {
    collaborationId: 'portal-shell',
    keyId: 'portal-fixture',
    replayKey: randomBytes(32),
    credentials: [
      {
        id: 'operator',
        audience: 'shared-v1',
        tokenHash: randomBytes(32).toString('hex'),
        userId: 'operator',
        poolId: null,
        scopeIds: ['owner/repo1', 'owner/repo2'],
        permissions: ['operator'],
        repositories: [],
        roles: [],
        capabilities: [],
        workspaces: [],
        maxConcurrent: 1,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    async verifyRepository() {
      return {
        installationId: INSTALLATION_ID,
        repositoryId: '111111',
        owner: 'owner',
        repository: 'repo1',
      };
    },
  };
  const services = buildServices(
    {
      ...loadConfig({ AUTH_MODE: 'local', LOG_LEVEL: 'silent' }),
      listenerProfile: 'shared',
      shared,
    },
    store,
    clock,
  );
  const at = clock.now().toISOString();
  store.putSharedScope(scopeRecord(tenantId, 'repo1', '111111'));
  store.putSharedScope(scopeRecord(tenantId, 'repo2', '222222'));
  const token = `gho_${randomBytes(24).toString('hex')}`;
  let permission: 'admin' | 'push' = 'admin';
  const fetchGitHub: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/login/oauth/access_token')
      return Response.json({ access_token: token, token_type: 'bearer', scope: 'read:user repo' });
    if (path === '/user') return Response.json({ id: 7, login: 'observer', type: 'User' });
    if (path === '/repos/owner/repo1')
      return Response.json({
        id: 111111,
        full_name: 'owner/repo1',
        permissions: { pull: true, [permission]: true },
      });
    if (path === '/repos/owner/repo2') return Response.json({}, { status: 404 });
    throw new Error(`unexpected injected GitHub request: ${path}`);
  };
  const portalAuth = configured
    ? new PortalAuthService({
        store,
        shared,
        clock,
        coordinatorUrl: COORDINATOR_URL,
        portal: { githubClientId: 'injected-fixture', sessionSigningKey: randomBytes(32) },
        fetch: fetchGitHub,
      })
    : undefined;
  const app = buildApp(services, { portalAuth, coordinatorUrl: COORDINATOR_URL });
  const call = injected(app);
  const seedRun = (scopeId: string, archived = false) => {
    const id = newId();
    const updatedAt = archived ? '2025-12-01T00:00:00.000Z' : at;
    store.insertCrewRun({
      id,
      tenantId,
      brief: `Visible run\n\nPrivate objective ${token}`,
      workingContext: { repoPath: '/private/operator/checkout', isolation: 'worktree' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
      state: archived ? 'done' : 'executing',
      summary: null,
      createdAt: updatedAt,
      updatedAt,
    });
    store.insertTask({
      id: `${id}:private-task-id`,
      tenantId,
      crewRunId: id,
      description: `Private task description ${token}`,
      dependsOn: [],
      state: archived ? 'completed' : 'ready',
      claimedBy: null,
      attempt: 0,
      createdAt: updatedAt,
      updatedAt,
    });
    store.putSharedRun({
      tenantId,
      runId: id,
      scopeId,
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'complete',
      projectionState: 'confirmed',
      taskLabels: {
        [`${id}:private-task-id`]: {
          key: 'visible-task',
          title: 'Visible task',
          capabilities: [],
          reviewCapabilities: [],
          integration: false,
        },
      },
      memberIdentities: [],
    });
    return id;
  };
  return {
    app,
    call,
    store,
    clock,
    services,
    tenantId,
    portalAuth,
    token,
    seedRun,
    async login(role: 'operator' | 'contributor' = 'operator') {
      permission = role === 'operator' ? 'admin' : 'push';
      const start = await call('GET', '/v1/portal/auth/start?format=json');
      expect(start.status).toBe(200);
      const { state } = start.json() as { state: string };
      const reply = await call(
        'GET',
        `/v1/portal/auth/callback?code=injected&state=${encodeURIComponent(state)}&format=json`,
        { cookie: cookiePair(start, 'postbox_portal_oauth_state') },
      );
      expect(reply.status).toBe(200);
      return {
        cookie: cookiePair(reply, PORTAL_SESSION_COOKIE),
        identity: reply.json() as Identity,
      };
    },
    async close() {
      await app.close();
      store.close();
    },
  };
}

describe('injected Factory bootstrap profile and observer boundaries', () => {
  it.each(['expiry', 'logout'] as const)(
    'reports a lost cookie session consistently to identity and snapshot refresh after %s',
    async (boundary) => {
      const fixture = await isolatedPortalFixture();
      try {
        const runId = fixture.seedRun('owner/repo1');
        const { cookie, identity } = await fixture.login();
        const current = await me(fixture.call, cookie);
        expect(current.status).toBe(200);
        expect(
          (await fixture.call('GET', '/mission-control/data', { cookie })).json(),
        ).toMatchObject({
          portalAccess: 'observer',
          buckets: { active: [{ runId }] },
        });
        if (boundary === 'expiry') {
          const { expiresAt } = current.json() as { expiresAt: string };
          fixture.clock.advanceMs(Date.parse(expiresAt) - fixture.clock.now().getTime());
        } else {
          expect(
            (
              await logout(fixture.call, {
                cookie,
                origin: COORDINATOR_URL,
                csrf: identity.csrfToken,
              })
            ).status,
          ).toBe(200);
        }

        // A tab can keep its old cookie and markup after another tab logs out, or time passes.
        const expired = await me(fixture.call, cookie);
        expect(expired.status).toBe(401);
        expect(expired.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
        expect(header(expired, 'cache-control')).toBe('no-store');
        const snapshot = await fixture.call('GET', '/mission-control/data?history=true', {
          cookie,
        });
        expect(snapshot.status).toBe(200);
        expect(snapshot.json()).toMatchObject({ portalAccess: 'signed-out', history: [] });
        expect(snapshot.text).not.toContain(runId);
        expect(header(snapshot, 'cache-control')).toBe('no-store');
        expect(
          (await fixture.call('GET', `/mission-control/runs/${runId}/board`, { cookie })).status,
        ).toBe(404);
        expect((await fixture.call('GET', '/factory', { cookie })).status).toBe(200);

        const replacement = await fixture.login();
        expect(replacement.cookie).not.toBe(cookie);
        expect((await me(fixture.call, replacement.cookie)).status).toBe(200);
        expect((await me(fixture.call, cookie)).status).toBe(401);
      } finally {
        await fixture.close();
      }
    },
  );

  it.each([false, true])(
    'enables the same shared views independently of configured sign-in (%s)',
    async (configured) => {
      const fixture = await isolatedPortalFixture(configured);
      try {
        for (const path of ['/mission-control', '/factory']) {
          const page = await fixture.call('GET', path);
          expect(page.status).toBe(200);
          expect(page.text).toContain('data-portal-enabled="true"');
          expect(page.text.includes('data-portal="true"')).toBe(configured);
          for (const view of ['kanban', 'pool', 'decisions', 'factory', 'keys', 'hosts'])
            expect(page.text).toContain(`data-portal-view="${view}"`);
          for (const [name, value] of [
            ['cache-control', 'no-store'],
            ['referrer-policy', 'no-referrer'],
            ['x-content-type-options', 'nosniff'],
          ])
            expect(header(page, name!)).toBe(value);
        }
        const snapshot = await fixture.call('GET', '/mission-control/data');
        expect((snapshot.json() as { portalAccess?: string }).portalAccess).toBe(
          configured ? 'signed-out' : undefined,
        );
        const identity = await me(fixture.call);
        expect(identity.status).toBe(configured ? 401 : 422);
        expect(identity.json()).toMatchObject({
          code: configured ? 'UNAUTHENTICATED' : 'UNSUPPORTED_CAPABILITY',
        });
      } finally {
        await fixture.close();
      }
    },
  );

  it('omits Factory routes and browser requests on legacy even when an auth service is supplied', async () => {
    const fixture = await isolatedPortalFixture();
    const legacy = buildApp(
      buildServices(
        { ...fixture.services.config, listenerProfile: 'legacy' },
        fixture.store,
        fixture.clock,
      ),
      { portalAuth: fixture.portalAuth, coordinatorUrl: COORDINATOR_URL },
    );
    try {
      const call = injected(legacy);
      for (const [method, path] of [
        ['GET', '/factory'],
        ['GET', '/v1/portal/me'],
        ['GET', '/v1/portal/auth/start'],
        ['GET', '/v1/portal/auth/callback'],
        ['POST', '/v1/portal/auth/device'],
        ['POST', '/v1/portal/auth/logout'],
      ])
        expect((await call(method!, path!)).status).toBe(404);
      const page = await call('GET', '/mission-control');
      expect(page.status).toBe(200);
      expect(page.text).toContain('data-portal-enabled="false"');
      expect(page.text).not.toContain('data-portal="true"');
      expect(page.text).not.toContain('data-portal-nav="factory"');
      expect(page.text).not.toContain('/v1/portal/');
    } finally {
      await legacy.close();
      await fixture.close();
    }
  });

  it('uses a real cookie-only session for sanitized, scope-limited boards and archive without operator authority', async () => {
    const fixture = await isolatedPortalFixture();
    try {
      const allowed = fixture.seedRun('owner/repo1');
      const archived = fixture.seedRun('owner/repo1', true);
      const hidden = fixture.seedRun('owner/repo2');
      const hiddenArchive = fixture.seedRun('owner/repo2', true);
      const boardPath = `/mission-control/runs/${allowed}/board`;
      const dataPath = '/mission-control/data?history=true';
      expect((await fixture.call('GET', boardPath)).status).toBe(404);
      const anonymous = await fixture.call('GET', dataPath);
      expect(anonymous.json()).toMatchObject({ portalAccess: 'signed-out', history: [] });
      expect(anonymous.text).not.toContain(allowed);
      const contributor = await fixture.login('contributor');
      expect(contributor.identity.role).toBe('contributor');
      const restricted = await fixture.call('GET', dataPath, { cookie: contributor.cookie });
      expect(restricted.json()).toMatchObject({ portalAccess: 'restricted', history: [] });
      expect(restricted.text).not.toContain(allowed);
      expect((await fixture.call('GET', boardPath, { cookie: contributor.cookie })).status).toBe(
        404,
      );

      const { cookie, identity } = await fixture.login();
      expect(identity.role).toBe('operator');
      expect(identity.scopes.map(({ scopeId }) => scopeId)).toEqual(['owner/repo1']);
      const snapshot = await fixture.call('GET', dataPath, { cookie });
      const board = await fixture.call('GET', boardPath, { cookie });
      expect(snapshot.status).toBe(200);
      expect(snapshot.json()).toMatchObject({
        portalAccess: 'observer',
        buckets: { active: [{ runId: allowed }], historyCount: 1 },
        history: [{ runId: archived }],
      });
      expect(board.status).toBe(200);
      expect(board.json()).toMatchObject({
        runId: allowed,
        brief: '',
        tasks: [{ taskId: 'task-1', description: '' }],
      });
      for (const reply of [snapshot, board]) {
        expect(header(reply, 'cache-control')).toBe('no-store');
        for (const canary of [
          hidden,
          hiddenArchive,
          fixture.token,
          identity.csrfToken,
          cookie.split('=')[1]!,
          ':private-task-id',
          '/private/operator/checkout',
          'Private objective',
          'Private task description',
        ])
          expect(reply.text).not.toContain(canary);
      }
      for (const id of [hidden, hiddenArchive])
        expect(
          (await fixture.call('GET', `/mission-control/runs/${id}/board`, { cookie })).status,
        ).toBe(404);
      expect(
        (await fixture.call('GET', dataPath + '&projectPath=owner/repo2', { cookie })).text,
      ).not.toContain(allowed);
      expect(
        (await fixture.call('GET', dataPath, { cookie, authorization: 'Bearer invalid' })).status,
      ).toBe(401);
      expect((await fixture.call('GET', '/v1/crew/now', { cookie })).status).toBe(401);
      expect((await fixture.call('GET', `/v1/crew/runs/${allowed}/board`, { cookie })).status).toBe(
        401,
      );
      // Even the legitimate session's Origin and CSRF cannot replace operator bearer authority.
      for (const path of [
        '/v1/shared/scopes/put',
        '/v1/factory/scopes/disable',
        '/v1/factory/runs/control',
      ]) {
        const rejected = await portalCall(fixture.call, 'POST', path, {
          cookie,
          origin: COORDINATOR_URL,
          csrf: identity.csrfToken,
          payload: { scopeId: 'owner/repo1', runId: allowed, action: 'stop' },
        });
        expect(rejected.status).toBe(401);
        expect(rejected.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
      }
      expect(fixture.store.getSharedScope(fixture.tenantId, 'owner/repo1')?.enabled).toBe(true);
      expect(fixture.store.getCrewRun(fixture.tenantId, allowed)?.state).toBe('executing');
      expect(
        (await logout(fixture.call, { cookie, origin: COORDINATOR_URL, csrf: identity.csrfToken }))
          .status,
      ).toBe(200);
      expect((await fixture.call('GET', boardPath, { cookie })).status).toBe(404);
      expect((await fixture.call('GET', dataPath, { cookie })).json()).toMatchObject({
        portalAccess: 'signed-out',
        history: [],
      });
    } finally {
      await fixture.close();
    }
  });
});
