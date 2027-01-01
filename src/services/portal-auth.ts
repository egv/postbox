import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type Database from 'better-sqlite3';
import { initializePortalAuthSchema } from '../store/sqlite/schema';
import { remoteId } from '../adapters/github';
import { getSharedPortalConfig, type SharedPortalConfiguration } from '../config/shared-file';
import { systemClock, type Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedRepositoryIdentity,
  SharedScopeRecord,
} from '../domain/shared';
import type { Store } from '../store/store';
import { createFactoryOperatorContext } from './factory-operator-context';

export type PortalRole = 'operator' | 'contributor';
/** Repository standing held by the signed-in GitHub user. `read` is granted only when the
 * collaborator permission endpoint positively confirms membership; it is never inferred from a
 * repository `permissions` object, where `pull` is ambient on public repositories. */
export type PortalRepositoryPermission = 'read' | 'triage' | 'push' | 'maintain' | 'admin';

/** A factory scope on which the signed-in GitHub user holds standing. Disabled scopes require
 * admin/maintain standing so operators can manage and re-enable them. */
export interface PortalAuthorizedScope {
  scopeId: string;
  owner: string;
  repository: string;
  /** Strongest repository permission held by the signed-in GitHub user. */
  permission: PortalRepositoryPermission;
}

/** Public (never token-bearing) view of a durable portal session. */
export interface PortalSession {
  sessionId: string;
  githubUserId: string;
  githubLogin: string;
  role: PortalRole;
  authorizedScopeIds: string[];
  createdAt: string;
  expiresAt: string;
  verifiedAt: string;
  revokedAt?: string;
}

export interface PortalMeResponse {
  githubUserId: string;
  githubLogin: string;
  role: PortalRole;
  scopes: PortalAuthorizedScope[];
  authorizedScopeIds: string[];
  csrfToken: string;
  expiresAt: string;
  verifiedAt: string;
}

/** A completed login: the `GET /v1/portal/me` projection plus the session cookie. */
export interface PortalLoginResult extends PortalMeResponse {
  /** Complete `Set-Cookie` value for the signed session cookie. */
  cookie: string;
}

/** Result of authenticating a session cookie; Spec 055 guards consume this. */
export interface PortalAuthenticatedSession {
  session: PortalSession;
  csrfToken: string;
  scopes: PortalAuthorizedScope[];
}

export interface PortalOAuthStart {
  authorizeUrl: string;
  state: string;
  /** Complete `Set-Cookie` value binding this browser to the pending flow. */
  cookie: string;
  expiresAt: string;
}

export interface PortalOAuthCallbackInput {
  code: string;
  state: string;
  /** Value of the pending-flow cookie sent back by the browser. */
  cookieToken: string | undefined;
}

export interface PortalDeviceFlowStart {
  /** Opaque server-side handle; the GitHub device code never leaves the coordinator. */
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
  expiresAt: string;
}

export type PortalDeviceFlowPoll =
  | { status: 'pending'; interval: number }
  | { status: 'slow_down'; interval: number }
  | ({ status: 'authorized' } & PortalLoginResult);

export const PORTAL_SESSION_COOKIE = 'postbox_portal_session';
export const PORTAL_OAUTH_STATE_COOKIE = 'postbox_portal_oauth_state';
export const PORTAL_CSRF_HEADER = 'x-csrf-token';
export const PORTAL_OAUTH_CALLBACK_PATH = '/v1/portal/auth/callback';
/** Classic OAuth scopes: profile read plus private-repository metadata for standing checks. */
export const PORTAL_OAUTH_SCOPE = 'read:user repo';

const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Lax';
const expiresAttribute = (expiresAt: string) => {
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) ? `; Expires=${new Date(expires).toUTCString()}` : '';
};
/** Cookie value must already be a strict token (base64url or `id.signature`). */
const cookieValue = (value: string) => {
  if (!/^[A-Za-z0-9_.-]{1,512}$/.test(value)) throw new Error('invalid portal cookie value');
  return value;
};
/** Signed session cookie: `HttpOnly; Secure; SameSite=Lax; Path=/`. */
export function portalSessionCookie(token: string, expiresAt: string): string {
  return `${PORTAL_SESSION_COOKIE}=${cookieValue(token)}; ${COOKIE_ATTRIBUTES}${expiresAttribute(expiresAt)}`;
}
export function portalClearSessionCookie(): string {
  return `${PORTAL_SESSION_COOKIE}=; ${COOKIE_ATTRIBUTES}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}
/** Short-lived OAuth flow cookie: `HttpOnly; Secure; SameSite=Lax; Path=/`. */
export function portalOAuthStateCookie(token: string, expiresAt: string): string {
  return `${PORTAL_OAUTH_STATE_COOKIE}=${cookieValue(token)}; ${COOKIE_ATTRIBUTES}; Max-Age=600${expiresAttribute(expiresAt)}`;
}
export function portalClearOAuthStateCookie(): string {
  return `${PORTAL_OAUTH_STATE_COOKIE}=; ${COOKIE_ATTRIBUTES}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

const forbidden = (message: string) => new PostboxError('FORBIDDEN', message);
const unauthenticated = (message: string) => new PostboxError('UNAUTHENTICATED', message);
const badRequest = (message: string) => new PostboxError('BAD_REQUEST', message);
const unavailable = () => new PostboxError('EXTERNAL_UNAVAILABLE', 'GitHub is unavailable');
const sha256 = (value: string) => createHash('sha256').update(value).digest();
/** Constant-time string equality; hashing first hides length differences. */
const secretEquals = (presented: string | undefined, expected: string) =>
  typeof presented === 'string' && timingSafeEqual(sha256(presented), sha256(expected));

/**
 * Fail-closed mutation guard: the browser `Origin` must equal the coordinator origin and,
 * when a per-session CSRF token is expected, the presented token must match. Pure: touches
 * no store or credential service, so routes call it before anything else.
 */
export function validatePortalOriginAndCsrf(input: {
  origin: string | undefined;
  csrfToken: string | undefined;
  expectedOrigin: string;
  expectedCsrfToken: string | undefined;
}): void {
  if (typeof input.origin !== 'string' || input.origin !== input.expectedOrigin)
    throw forbidden('portal request origin missing or mismatched');
  if (input.expectedCsrfToken === undefined) return;
  if (!secretEquals(input.csrfToken, input.expectedCsrfToken))
    throw forbidden('portal csrf token missing or mismatched');
}

const GITHUB_TIMEOUT_MS = 10_000;
const OAUTH_RESPONSE_BYTES = 16_384;
const API_RESPONSE_BYTES = 256 * 1024;
const OAUTH_STATE_TTL_MS = 10 * 60_000;
const DEFAULT_SESSION_TTL_MS = 7 * 86_400_000;
const DEVICE_FLOW_MAX_SECONDS = 1_800;
const MAX_POLL_INTERVAL_SECONDS = 60;
const STANDING_CONCURRENCY = 4;
const API_VERSION = '2026-03-10';
const SIGNED = /^([0-7][0-9A-HJKMNP-TV-Z]{25})\.([A-Za-z0-9_-]{43})$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const GITHUB_LOGIN = /^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/;
const GITHUB_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const OAUTH_CODE = /^[\x21-\x7e]{1,1024}$/;
const OAUTH_ERROR = /^[a-z_]{1,64}$/;
/** Strongest first, so the first match is the user's effective permission. */
const PERMISSION_RANK: readonly PortalRepositoryPermission[] = [
  'admin',
  'maintain',
  'push',
  'triage',
];
/** Collaborator permission endpoint values -> standing. `read` is reachable only through this
 * endpoint, which positively confirms membership (404 otherwise); `write` is GitHub's push. */
const COLLABORATOR_PERMISSION: Readonly<Record<string, PortalRepositoryPermission>> = {
  read: 'read',
  pull: 'read',
  triage: 'triage',
  write: 'push',
  maintain: 'maintain',
  admin: 'admin',
};
const operatorPermission = (permission: PortalRepositoryPermission) =>
  permission === 'admin' || permission === 'maintain';

interface StoredSession {
  sessionId: string;
  githubUserId: string;
  githubLogin: string;
  role: PortalRole;
  scopes: PortalAuthorizedScope[];
  /** Repository bindings checked at verifiedAt, including repositories that denied standing. */
  checkedScopes: string[];
  /** AES-256-GCM sealed GitHub access token; bound to `sessionId` as AAD. */
  tokenCiphertext: string;
  createdAt: string;
  expiresAt: string;
  verifiedAt: string;
  revokedAt: string | null;
}
interface StoredOAuthState {
  stateId: string;
  /** SHA-256 of the `state` secret echoed by GitHub. */
  stateHash: string;
  /** SHA-256 of the nonce held only by the starting browser's cookie. */
  nonceHash: string;
  /** AES-256-GCM sealed PKCE `code_verifier`. */
  verifierCiphertext: string;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
}
interface StoredDeviceFlow {
  handleHash: string;
  /** AES-256-GCM sealed GitHub `device_code`. */
  deviceCodeCiphertext: string;
  interval: number;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
}
/** Durable (SQLite) or process-local storage, bound to the shared tenant at construction: every
 * row carries `tenant_id` and every read, mutation and sweep is scoped to it. Every mutation
 * runs inside `store.transaction`. */
interface PortalStorage {
  sweep(now: string): void;
  insertSession(session: StoredSession): void;
  getSession(sessionId: string): StoredSession | undefined;
  updateSession(session: StoredSession): void;
  /** Standing refresh; never revives a session revoked while GitHub was being consulted. */
  refreshStanding(
    sessionId: string,
    standing: {
      githubLogin: string;
      role: PortalRole;
      scopes: PortalAuthorizedScope[];
      checkedScopes: string[];
      verifiedAt: string;
    },
  ): boolean;
  insertState(state: StoredOAuthState): void;
  getState(stateId: string): StoredOAuthState | undefined;
  consumeState(stateId: string, now: string): boolean;
  insertDeviceFlow(flow: StoredDeviceFlow): void;
  getDeviceFlow(handleHash: string): StoredDeviceFlow | undefined;
  updateDeviceFlow(flow: StoredDeviceFlow): void;
  consumeDeviceFlow(handleHash: string, now: string): boolean;
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Domain-separated subkeys so cookie signing, CSRF and token encryption never share material. */
const subkey = (key: Uint8Array, label: string) =>
  createHmac('sha256', key).update(`postbox/portal/v1/${label}`).digest();
const hexHash = (value: string) => createHash('sha256').update(value).digest('hex') as string;
/** Constant-time comparison of a presented secret against its stored SHA-256 hex digest;
 * a malformed digest (storage corruption) fails closed instead of throwing. */
const hashEquals = (presented: string, storedHex: string) => {
  const expected = Buffer.from(storedHex, 'hex');
  return (
    expected.length === 32 &&
    timingSafeEqual(createHash('sha256').update(presented).digest(), expected)
  );
};

function seal(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64');
}
function open(key: Buffer, sealed: string, aad: string): string {
  const raw = Buffer.from(sealed, 'base64');
  if (raw.length < 28) throw new Error('sealed payload truncated');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([
    decipher.update(raw.subarray(12, raw.length - 16)),
    decipher.final(),
  ]).toString('utf8');
}
/** Preserves GitHub ids that exceed Number precision as their source text. */
const parseGitHubJson = JSON.parse as (
  text: string,
  reviver: (key: string, value: unknown, context?: { source?: string }) => unknown,
) => unknown;
const parseJson = (text: string): unknown =>
  parseGitHubJson(text, (key, value, context) =>
    key === 'id' && typeof value === 'number' && !Number.isSafeInteger(value)
      ? (context?.source ?? value)
      : value,
  );
const safeRemoteId = (value: unknown): string | undefined => {
  try {
    return remoteId(value);
  } catch {
    return undefined;
  }
};
/** HTTPS, or loopback HTTP for local development; no credentials, query, or fragment.
 * A literal `?`/`#` is rejected even when empty: it survives `href` and would turn an
 * appended API path into a query or fragment. */
function safeUrl(value: string, originOnly: boolean): URL {
  let url: URL;
  if (/[?#]/.test(value)) throw new Error('invalid portal endpoint');
  try {
    url = new URL(value);
  } catch {
    throw new Error('invalid portal endpoint');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (originOnly && url.pathname !== '/')
  )
    throw new Error('invalid portal endpoint');
  return url;
}
const rateLimited = (status: number, headers: Headers) =>
  status === 429 || headers.get('x-ratelimit-remaining') === '0';

const live = <T extends { consumedAt: string | null; expiresAt: string }>(
  record: T | undefined,
  now: string,
) => (record && record.consumedAt === null && record.expiresAt > now ? record : undefined);

function memoryPortalStorage(tenantId: string): PortalStorage {
  const scoped = (id: string) => `${tenantId} ${id}`;
  const sessions = new Map<string, StoredSession>();
  const states = new Map<string, StoredOAuthState>();
  const flows = new Map<string, StoredDeviceFlow>();
  const expired = (now: string) => (record: { expiresAt: string }) => record.expiresAt <= now;
  const dead = (now: string) => (record: { expiresAt: string; consumedAt: string | null }) =>
    expired(now)(record) || record.consumedAt !== null;
  return {
    sweep(now) {
      for (const [id, record] of sessions) if (expired(now)(record)) sessions.delete(id);
      for (const [id, record] of states) if (dead(now)(record)) states.delete(id);
      for (const [id, record] of flows) if (dead(now)(record)) flows.delete(id);
    },
    insertSession: (session) =>
      void sessions.set(scoped(session.sessionId), structuredClone(session)),
    getSession: (sessionId) => {
      const record = sessions.get(scoped(sessionId));
      return record && structuredClone(record);
    },
    updateSession(session) {
      const key = scoped(session.sessionId);
      if (!sessions.has(key)) throw new Error('portal session missing');
      sessions.set(key, structuredClone(session));
    },
    refreshStanding(sessionId, standing) {
      const key = scoped(sessionId);
      const current = sessions.get(key);
      if (!current || current.revokedAt !== null) return false;
      sessions.set(key, {
        ...current,
        ...standing,
        scopes: [...standing.scopes],
        checkedScopes: [...standing.checkedScopes],
      });
      return true;
    },
    insertState: (state) => void states.set(scoped(state.stateId), structuredClone(state)),
    getState: (stateId) => {
      const record = states.get(scoped(stateId));
      return record && structuredClone(record);
    },
    consumeState(stateId, now) {
      const key = scoped(stateId);
      if (!live(states.get(key), now)) return false;
      states.set(key, { ...states.get(key)!, consumedAt: now });
      return true;
    },
    insertDeviceFlow: (flow) => void flows.set(scoped(flow.handleHash), structuredClone(flow)),
    getDeviceFlow: (handleHash) => {
      const record = flows.get(scoped(handleHash));
      return record && structuredClone(record);
    },
    updateDeviceFlow(flow) {
      const key = scoped(flow.handleHash);
      if (!flows.has(key)) throw new Error('device flow missing');
      flows.set(key, structuredClone(flow));
    },
    consumeDeviceFlow(handleHash, now) {
      const key = scoped(handleHash);
      if (!live(flows.get(key), now)) return false;
      flows.set(key, { ...flows.get(key)!, consumedAt: now });
      return true;
    },
  };
}

function sqlitePortalStorage(database: Database.Database, tenantId: string): PortalStorage {
  // Every row is bound to the shared tenant (composite keys) and every statement below scopes
  // by `tenant_id`, so portal records of one collaboration can never surface in another.
  initializePortalAuthSchema(database);
  type SessionRow = Omit<StoredSession, 'scopes' | 'checkedScopes'> & {
    scopes: string;
    checkedScopes: string;
  };
  const sessionColumns = `session_id AS sessionId, github_user_id AS githubUserId,
    github_login AS githubLogin, role, scopes, checked_scopes AS checkedScopes, token_ciphertext AS tokenCiphertext,
    created_at AS createdAt, expires_at AS expiresAt, verified_at AS verifiedAt, revoked_at AS revokedAt`;
  const fromSessionRow = (row: SessionRow): StoredSession => ({
    ...row,
    scopes: JSON.parse(row.scopes) as PortalAuthorizedScope[],
    checkedScopes: JSON.parse(row.checkedScopes) as string[],
  });
  const sweepSessions = database.prepare(
    'DELETE FROM portal_session WHERE tenant_id = ? AND expires_at <= ?',
  );
  const sweepStates = database.prepare(
    'DELETE FROM portal_oauth_state WHERE tenant_id = ? AND (expires_at <= ? OR consumed_at IS NOT NULL)',
  );
  const sweepFlows = database.prepare(
    'DELETE FROM portal_device_flow WHERE tenant_id = ? AND (expires_at <= ? OR consumed_at IS NOT NULL)',
  );
  const insertSession = database.prepare(
    'INSERT INTO portal_session (tenant_id, session_id, github_user_id, github_login, role, scopes, checked_scopes, token_ciphertext, created_at, expires_at, verified_at, revoked_at) VALUES (@tenantId, @sessionId, @githubUserId, @githubLogin, @role, @scopes, @checkedScopes, @tokenCiphertext, @createdAt, @expiresAt, @verifiedAt, @revokedAt)',
  );
  const getSession = database.prepare<[string, string], SessionRow>(
    `SELECT ${sessionColumns} FROM portal_session WHERE tenant_id = ? AND session_id = ?`,
  );
  const updateSession = database.prepare(
    'UPDATE portal_session SET github_login = ?, role = ?, scopes = ?, checked_scopes = ?, verified_at = ?, revoked_at = ? WHERE tenant_id = ? AND session_id = ?',
  );
  const refreshStanding = database.prepare(
    'UPDATE portal_session SET github_login = ?, role = ?, scopes = ?, checked_scopes = ?, verified_at = ? WHERE tenant_id = ? AND session_id = ? AND revoked_at IS NULL',
  );
  const insertState = database.prepare(
    'INSERT INTO portal_oauth_state (tenant_id, state_id, state_hash, nonce_hash, verifier_ciphertext, created_at, expires_at) VALUES (@tenantId, @stateId, @stateHash, @nonceHash, @verifierCiphertext, @createdAt, @expiresAt)',
  );
  const getState = database.prepare<[string, string], StoredOAuthState>(
    `SELECT state_id AS stateId, state_hash AS stateHash, nonce_hash AS nonceHash,
      verifier_ciphertext AS verifierCiphertext, created_at AS createdAt, expires_at AS expiresAt,
      consumed_at AS consumedAt FROM portal_oauth_state WHERE tenant_id = ? AND state_id = ?`,
  );
  const consumeState = database.prepare(
    'UPDATE portal_oauth_state SET consumed_at = ? WHERE tenant_id = ? AND state_id = ? AND consumed_at IS NULL AND expires_at > ?',
  );
  const insertDeviceFlow = database.prepare(
    'INSERT INTO portal_device_flow (tenant_id, handle_hash, device_code_ciphertext, interval, created_at, expires_at) VALUES (@tenantId, @handleHash, @deviceCodeCiphertext, @interval, @createdAt, @expiresAt)',
  );
  const getDeviceFlow = database.prepare<[string, string], StoredDeviceFlow>(
    `SELECT handle_hash AS handleHash, device_code_ciphertext AS deviceCodeCiphertext, interval,
      created_at AS createdAt, expires_at AS expiresAt, consumed_at AS consumedAt
      FROM portal_device_flow WHERE tenant_id = ? AND handle_hash = ?`,
  );
  const updateDeviceFlow = database.prepare(
    'UPDATE portal_device_flow SET interval = ? WHERE tenant_id = ? AND handle_hash = ? AND consumed_at IS NULL',
  );
  const consumeDeviceFlow = database.prepare(
    'UPDATE portal_device_flow SET consumed_at = ? WHERE tenant_id = ? AND handle_hash = ? AND consumed_at IS NULL AND expires_at > ?',
  );
  const consumed = (result: { changes: number }) => result.changes === 1;
  return {
    sweep(now) {
      sweepSessions.run(tenantId, now);
      sweepStates.run(tenantId, now);
      sweepFlows.run(tenantId, now);
    },
    insertSession(session) {
      insertSession.run({
        ...session,
        scopes: JSON.stringify(session.scopes),
        checkedScopes: JSON.stringify(session.checkedScopes),
        tenantId,
      });
    },
    getSession: (sessionId) => {
      const row = getSession.get(tenantId, sessionId);
      return row && fromSessionRow(row);
    },
    updateSession: (session) =>
      void updateSession.run(
        session.githubLogin,
        session.role,
        JSON.stringify(session.scopes),
        JSON.stringify(session.checkedScopes),
        session.verifiedAt,
        session.revokedAt,
        tenantId,
        session.sessionId,
      ),
    refreshStanding: (sessionId, standing) =>
      consumed(
        refreshStanding.run(
          standing.githubLogin,
          standing.role,
          JSON.stringify(standing.scopes),
          JSON.stringify(standing.checkedScopes),
          standing.verifiedAt,
          tenantId,
          sessionId,
        ),
      ),
    insertState: (state) => void insertState.run({ ...state, tenantId }),
    getState: (stateId) => getState.get(tenantId, stateId),
    consumeState: (stateId, now) => consumed(consumeState.run(now, tenantId, stateId, now)),
    insertDeviceFlow: (flow) => void insertDeviceFlow.run({ ...flow, tenantId }),
    getDeviceFlow: (handleHash) => getDeviceFlow.get(tenantId, handleHash),
    updateDeviceFlow: (flow) => void updateDeviceFlow.run(flow.interval, tenantId, flow.handleHash),
    consumeDeviceFlow: (handleHash, now) =>
      consumed(consumeDeviceFlow.run(now, tenantId, handleHash, now)),
  };
}

export interface PortalAuthServiceOptions {
  store: Store;
  /** The same registry object used by SharedService for the shared tenant and scope identity. */
  shared: SharedConfiguration;
  /** Public coordinator origin; the OAuth redirect and mutation Origin checks bind to it. */
  coordinatorUrl: string;
  /** Portal settings; resolved from `getSharedPortalConfig(shared)` when omitted. */
  portal?: SharedPortalConfiguration;
  /** The same database connection used by SqliteStore for durable sessions. */
  database?: Database.Database;
  clock?: Clock;
  fetch?: typeof fetch;
}

interface VerifiedCookie {
  sessionId: string;
  signature: string;
}
interface Standing {
  githubUserId: string;
  githubLogin: string;
  scopes: PortalAuthorizedScope[];
  checkedScopes: string[];
}

/** Scope identity, independent of whether GitHub granted standing for it. */
const standingScopeKey = (scope: SharedScopeRecord): string =>
  JSON.stringify([
    scope.scopeId,
    scope.installationId,
    scope.repositoryId,
    scope.owner.toLowerCase(),
    scope.repository.toLowerCase(),
  ]);
interface GithubResponse {
  status: number;
  headers: Headers;
  body: unknown;
}
type GithubRequest = {
  method: 'GET' | 'POST' | 'DELETE';
  headers: Record<string, string>;
  body?: URLSearchParams;
};

async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new Error('response exceeds byte limit');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks).toString('utf8');
}
/** Bounded fan-out: standing checks never open more than `limit` GitHub requests at once. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}

/** GitHub-backed Factory Web Portal identity (Spec 054 FR-004). */
export class PortalAuthService {
  readonly coordinatorOrigin: string;
  private readonly store: Store;
  private readonly tenantId: string;
  private readonly portal: SharedPortalConfiguration;
  private readonly clock: Clock;
  private readonly fetchImpl: typeof fetch;
  private readonly storage: PortalStorage;
  private readonly oauthBase: string;
  private readonly apiBase: string;
  private readonly redirectUri: string;
  private readonly cookieKey: Buffer;
  private readonly csrfKey: Buffer;
  private readonly tokenKey: Buffer;
  private readonly sessionTtlMs: number;
  private readonly standingVerifyTtlMs: number;

  constructor(options: PortalAuthServiceOptions) {
    this.coordinatorOrigin = safeUrl(options.coordinatorUrl, true).origin;
    const portal = options.portal ?? getSharedPortalConfig(options.shared);
    if (!portal) throw new Error('portal configuration is required');
    if (portal.sessionSigningKey.length !== 32)
      throw new Error('invalid portal session signing key');
    this.portal = portal;
    this.store = options.store;
    this.tenantId = `shared:${options.shared.collaborationId}`;
    this.clock = options.clock ?? systemClock;
    this.fetchImpl = options.fetch ?? fetch;
    this.oauthBase = safeUrl(
      this.portal.githubOAuthBaseUrl ?? 'https://github.com',
      false,
    ).href.replace(/\/$/, '');
    this.apiBase = safeUrl(
      this.portal.githubApiBaseUrl ?? 'https://api.github.com',
      false,
    ).href.replace(/\/$/, '');
    this.redirectUri = `${this.coordinatorOrigin}${PORTAL_OAUTH_CALLBACK_PATH}`;
    this.cookieKey = subkey(this.portal.sessionSigningKey, 'session-cookie');
    this.csrfKey = subkey(this.portal.sessionSigningKey, 'csrf');
    this.tokenKey = subkey(this.portal.sessionSigningKey, 'token-encryption');
    this.sessionTtlMs = this.portal.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.standingVerifyTtlMs = this.portal.standingVerifyTtlMs ?? 900_000;
    if (options.database) {
      const sharesTransaction = this.store.transaction(
        () => options.database?.inTransaction === true,
      );
      if (!sharesTransaction)
        throw new Error('portal storage must share the coordinator store database connection');
    }
    this.storage = options.database
      ? sqlitePortalStorage(options.database, this.tenantId)
      : memoryPortalStorage(this.tenantId);
    this.mutate(() => this.storage.sweep(this.now()));
  }

  /** Every storage mutation is one synchronous coordinator transaction. */
  private mutate<T>(operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
    return this.store.transaction(operation);
  }
  private now(): string {
    return this.clock.now().toISOString();
  }

  /** ===== GitHub transport: bounded bodies, no redirects, no token ever logged. ===== */
  private async githubRequest(
    url: string,
    request: GithubRequest,
    maxBytes = API_RESPONSE_BYTES,
  ): Promise<GithubResponse> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: request.method,
        redirect: 'error',
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
        headers: request.headers,
        ...(request.body ? { body: request.body } : {}),
      });
    } catch {
      throw unavailable();
    }
    let text: string;
    try {
      text = await readBounded(response, maxBytes);
    } catch {
      throw unavailable();
    }
    let body: unknown;
    if (text) {
      try {
        body = parseJson(text);
      } catch {
        throw unavailable();
      }
    }
    return { status: response.status, headers: response.headers, body };
  }
  private userHeaders(accessToken: string): Record<string, string> {
    return {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': API_VERSION,
    };
  }
  private async oauthToken(fields: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await this.githubRequest(
      `${this.oauthBase}/login/oauth/access_token`,
      {
        method: 'POST',
        headers: { accept: 'application/json' },
        body: new URLSearchParams(fields),
      },
      OAUTH_RESPONSE_BYTES,
    );
    const body = object(response.body);
    if (response.status !== 200 || !body) throw unavailable();
    return body;
  }
  private oauthFailure(code: unknown): PostboxError {
    if (!OAUTH_ERROR.test(typeof code === 'string' ? code : '')) return unavailable();
    const name = code as string;
    if (name === 'access_denied') return forbidden('GitHub authorization denied');
    return [
      'incorrect_client_credentials',
      'application_suspended',
      'incorrect_client_secret',
    ].includes(name)
      ? unavailable()
      : badRequest(`GitHub authorization failed (${name})`);
  }
  private async exchangeCode(code: string, verifier: string): Promise<string> {
    const body = await this.oauthToken({
      client_id: this.portal.githubClientId,
      ...(this.portal.githubClientSecret ? { client_secret: this.portal.githubClientSecret } : {}),
      code,
      redirect_uri: this.redirectUri,
      code_verifier: verifier,
    });
    if (body.error !== undefined) throw this.oauthFailure(body.error);
    const token = body.access_token;
    if (typeof token !== 'string' || !GITHUB_TOKEN.test(token)) throw unavailable();
    return token;
  }

  /** ===== OAuth Authorization Code + PKCE ===== */
  /** Begins a login: `state` round-trips through GitHub, the cookie binds the starting browser. */
  startOAuth(): PortalOAuthStart {
    const stateId = newId();
    const stateSecret = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + OAUTH_STATE_TTL_MS).toISOString();
    this.mutate(() => {
      this.storage.sweep(now.toISOString());
      this.storage.insertState({
        stateId,
        stateHash: hexHash(stateSecret),
        nonceHash: hexHash(nonce),
        verifierCiphertext: seal(this.tokenKey, verifier, stateId),
        createdAt: now.toISOString(),
        expiresAt,
        consumedAt: null,
      });
    });
    const authorizeUrl = new URL(`${this.oauthBase}/login/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      client_id: this.portal.githubClientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: PORTAL_OAUTH_SCOPE,
      state: `${stateId}.${stateSecret}`,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    }).toString();
    return {
      authorizeUrl: authorizeUrl.href,
      state: `${stateId}.${stateSecret}`,
      cookie: portalOAuthStateCookie(`${stateId}.${nonce}`, expiresAt),
      expiresAt,
    };
  }

  /** Single-use, constant-time state/cookie verification, then PKCE code exchange and standing. */
  async completeOAuthCallback(input: PortalOAuthCallbackInput): Promise<PortalLoginResult> {
    const query = SIGNED.exec(typeof input.state === 'string' ? input.state : '');
    const cookie = SIGNED.exec(typeof input.cookieToken === 'string' ? input.cookieToken : '');
    if (
      !query ||
      !cookie ||
      query[1] !== cookie[1] ||
      typeof input.code !== 'string' ||
      !OAUTH_CODE.test(input.code)
    )
      throw badRequest('portal login state is invalid or expired');
    const stateId = query[1]!;
    const verifier = this.mutate(() => {
      const active = live(this.storage.getState(stateId), this.now());
      if (
        !active ||
        !hashEquals(query[2]!, active.stateHash) ||
        !hashEquals(cookie[2]!, active.nonceHash) ||
        !this.storage.consumeState(stateId, this.now())
      )
        return undefined;
      return open(this.tokenKey, active.verifierCiphertext, stateId);
    });
    if (verifier === undefined) throw badRequest('portal login state is invalid or expired');
    return this.establish(await this.exchangeCode(input.code, verifier));
  }

  /** ===== Device Flow fallback ===== */
  async startDeviceFlow(): Promise<PortalDeviceFlowStart> {
    const response = await this.githubRequest(
      `${this.oauthBase}/login/device/code`,
      {
        method: 'POST',
        headers: { accept: 'application/json' },
        body: new URLSearchParams({
          client_id: this.portal.githubClientId,
          scope: PORTAL_OAUTH_SCOPE,
        }),
      },
      OAUTH_RESPONSE_BYTES,
    );
    const body = object(response.body);
    const deviceCode = body?.device_code;
    const userCode = body?.user_code;
    const verificationUri = body?.verification_uri;
    const expiresIn = body?.expires_in;
    if (
      response.status !== 200 ||
      typeof deviceCode !== 'string' ||
      !GITHUB_TOKEN.test(deviceCode) ||
      typeof userCode !== 'string' ||
      !/^[A-Z0-9-]{1,32}$/i.test(userCode) ||
      typeof verificationUri !== 'string' ||
      typeof expiresIn !== 'number' ||
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0
    )
      throw unavailable();
    let verification: URL;
    try {
      verification = safeUrl(verificationUri, false);
    } catch {
      throw unavailable();
    }
    const complete = body?.verification_uri_complete;
    const verificationUriComplete =
      typeof complete === 'string' && safeUrlOrNull(complete) ? complete : undefined;
    const interval =
      typeof body?.interval === 'number' && body.interval >= 1
        ? Math.min(Math.floor(body.interval), MAX_POLL_INTERVAL_SECONDS)
        : 5;
    const now = this.clock.now();
    const expiresAt = new Date(
      now.getTime() + Math.min(expiresIn, DEVICE_FLOW_MAX_SECONDS) * 1_000,
    ).toISOString();
    const handle = randomBytes(32).toString('base64url');
    this.mutate(() => {
      this.storage.sweep(now.toISOString());
      this.storage.insertDeviceFlow({
        handleHash: hexHash(handle),
        deviceCodeCiphertext: seal(this.tokenKey, deviceCode, hexHash(handle)),
        interval,
        createdAt: now.toISOString(),
        expiresAt,
        consumedAt: null,
      });
    });
    return {
      deviceCode: handle,
      userCode,
      verificationUri: verification.href,
      ...(verificationUriComplete ? { verificationUriComplete } : {}),
      expiresIn: Math.min(expiresIn, DEVICE_FLOW_MAX_SECONDS),
      interval,
      expiresAt,
    };
  }

  async pollDeviceFlow(deviceCode: string): Promise<PortalDeviceFlowPoll> {
    const handleHash =
      typeof deviceCode === 'string' && SECRET.test(deviceCode) ? hexHash(deviceCode) : '';
    const flow = handleHash ? this.storage.getDeviceFlow(handleHash) : undefined;
    if (!flow) throw badRequest('device flow expired or unknown');
    const now = this.now();
    const interval = flow.interval;
    if (!live(flow, now)) {
      this.mutate(() => this.storage.consumeDeviceFlow(handleHash, now));
      throw badRequest('device flow expired or unknown');
    }
    const body = await this.oauthToken({
      client_id: this.portal.githubClientId,
      ...(this.portal.githubClientSecret ? { client_secret: this.portal.githubClientSecret } : {}),
      device_code: open(this.tokenKey, flow.deviceCodeCiphertext, hexHash(deviceCode)),
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (body.error === 'authorization_pending') return { status: 'pending', interval };
    if (body.error === 'slow_down') {
      const slowed = Math.min(
        Math.max(
          interval + 5,
          typeof body.interval === 'number' && body.interval >= 1 ? body.interval : 0,
        ),
        MAX_POLL_INTERVAL_SECONDS,
      );
      this.mutate(() => this.storage.updateDeviceFlow({ ...flow, interval: slowed }));
      return { status: 'slow_down', interval: slowed };
    }
    if (body.error === 'access_denied' || body.error === 'expired_token') {
      this.mutate(() => this.storage.consumeDeviceFlow(handleHash, this.now()));
      throw body.error === 'access_denied'
        ? forbidden('GitHub device authorization denied')
        : badRequest('device flow expired');
    }
    if (body.error !== undefined) throw this.oauthFailure(body.error);
    const token = body.access_token;
    if (typeof token !== 'string' || !GITHUB_TOKEN.test(token)) throw unavailable();
    const consumed = this.mutate(() => this.storage.consumeDeviceFlow(handleHash, this.now()));
    if (!consumed) throw badRequest('device flow expired or unknown');
    return { status: 'authorized', ...(await this.establish(token)) };
  }

  /** ===== Collaborator standing ===== */
  private repositoryAllowedNow(identity: Pick<SharedRepositoryIdentity, 'owner' | 'repository'>) {
    const { allowedOrgs, allowedRepos } = this.portal;
    if (!allowedOrgs && !allowedRepos) return true;
    const full = `${identity.owner}/${identity.repository}`.toLowerCase();
    return (
      allowedOrgs?.some((org) => org.toLowerCase() === identity.owner.toLowerCase()) === true ||
      allowedRepos?.some((repo) => repo.toLowerCase() === full) === true
    );
  }
  /** Scopes of the shared tenant that the portal allow-lists admit, including disabled ones
   * whose repository standing may supply operator authority. */
  private candidateScopes(): SharedScopeRecord[] {
    return this.store
      .listSharedScopes(this.tenantId)
      .filter((scope) => this.repositoryAllowedNow(scope));
  }
  private scopeAllowedNow(scope: PortalAuthorizedScope, candidates: SharedScopeRecord[]) {
    return candidates.some(
      (record) =>
        record.scopeId === scope.scopeId &&
        record.owner.toLowerCase() === scope.owner.toLowerCase() &&
        record.repository.toLowerCase() === scope.repository.toLowerCase() &&
        (record.enabled || operatorPermission(scope.permission)),
    );
  }
  /** Re-checks scope eligibility after an `await`. Disabled scopes never admit contributors. */
  private stillAdmitted(scopes: PortalAuthorizedScope[]): PortalAuthorizedScope[] {
    const candidates = this.candidateScopes();
    return scopes.filter((scope) => this.scopeAllowedNow(scope, candidates));
  }
  private configuredOperator(login: string): boolean {
    return (
      this.portal.operatorLogins?.some((entry) => entry.toLowerCase() === login.toLowerCase()) ===
      true
    );
  }
  private deriveRole(scopes: PortalAuthorizedScope[], login: string): PortalRole {
    return scopes.some((scope) => operatorPermission(scope.permission)) ||
      this.configuredOperator(login)
      ? 'operator'
      : 'contributor';
  }
  private async githubUser(
    accessToken: string,
  ): Promise<{ githubUserId: string; githubLogin: string }> {
    const response = await this.githubRequest(`${this.apiBase}/user`, {
      method: 'GET',
      headers: this.userHeaders(accessToken),
    });
    if (
      response.status === 401 ||
      (response.status === 403 && !rateLimited(response.status, response.headers))
    )
      throw unauthenticated('GitHub identity rejected');
    if (response.status !== 200) throw unavailable();
    const user = object(response.body);
    const githubUserId = safeRemoteId(user?.id);
    // Task §5: `type === 'User'` is affirmative evidence. A well-formed non-user identity
    // (Bot, Organization, Mannequin) is a denial; a response without a type is an outage.
    if (!user || user.type !== 'User') {
      if (user && typeof user.type === 'string')
        throw forbidden('GitHub identity is not a user account');
      throw unavailable();
    }
    if (typeof user.login !== 'string' || !GITHUB_LOGIN.test(user.login) || !githubUserId)
      throw unavailable();
    return { githubUserId, githubLogin: user.login };
  }
  private async scopeAccess(
    accessToken: string,
    login: string,
    scope: SharedScopeRecord,
  ): Promise<PortalAuthorizedScope | undefined> {
    if (!scope.owner || !scope.repository) return undefined;
    const repository = `${this.apiBase}/repos/${encodeURIComponent(scope.owner)}/${encodeURIComponent(scope.repository)}`;
    const headers = this.userHeaders(accessToken);
    const repo = await this.githubRequest(repository, { method: 'GET', headers });
    if (repo.status === 401) throw unauthenticated('GitHub credential rejected');
    if (repo.status === 404 || (repo.status === 403 && !rateLimited(repo.status, repo.headers)))
      return undefined;
    if (repo.status !== 200) throw unavailable();
    const body = object(repo.body);
    const canonical = `${scope.owner}/${scope.repository}`.toLowerCase();
    if (
      !body ||
      safeRemoteId(body.id) !== scope.repositoryId ||
      typeof body.full_name !== 'string' ||
      body.full_name.toLowerCase() !== canonical
    )
      return undefined;
    const authorized = (permission: PortalRepositoryPermission): PortalAuthorizedScope => ({
      scopeId: scope.scopeId,
      owner: scope.owner,
      repository: scope.repository,
      permission,
    });
    // Task §5: affirmative evidence — the repository `permissions` object must grant `pull`.
    const permissions = object(body.permissions);
    if (!permissions || permissions.pull !== true) return undefined;
    // Flags stronger than read are standing on their own (strongest first).
    const flagged = PERMISSION_RANK.find((name) => permissions[name] === true);
    if (flagged) return authorized(flagged);
    // `pull` alone is ambient on public repositories, so read-only standing requires the GitHub
    // collaborator permission endpoint to positively confirm membership of this login.
    const collaborator = await this.githubRequest(
      `${repository}/collaborators/${encodeURIComponent(login)}/permission`,
      { method: 'GET', headers },
    );
    if (collaborator.status === 401) throw unauthenticated('GitHub credential rejected');
    if (
      collaborator.status === 404 ||
      (collaborator.status === 403 && !rateLimited(collaborator.status, collaborator.headers))
    )
      return undefined;
    if (collaborator.status !== 200) throw unavailable();
    const confirmed = object(collaborator.body);
    if (!confirmed) return undefined;
    const subject = object(confirmed.user);
    // When the endpoint names its subject it must be the signed-in user, never another login.
    if (
      subject !== undefined &&
      (typeof subject.login !== 'string' || subject.login.toLowerCase() !== login.toLowerCase())
    )
      return undefined;
    const mapped =
      typeof confirmed.permission === 'string'
        ? COLLABORATOR_PERMISSION[confirmed.permission]
        : undefined;
    return mapped ? authorized(mapped) : undefined;
  }
  /** Verifies the GitHub identity and standing, including potential disabled-scope operators. */
  private async verifyStanding(accessToken: string): Promise<Standing> {
    const user = await this.githubUser(accessToken);
    const candidates = this.candidateScopes();
    const checkedScopes = candidates.map(standingScopeKey);
    const scopes = await mapLimit(candidates, STANDING_CONCURRENCY, (scope) =>
      this.scopeAccess(accessToken, user.githubLogin, scope),
    );
    // Only completed sweeps are recorded; candidates added during I/O remain unchecked.
    return { ...user, scopes: scopes.filter((scope) => scope !== undefined), checkedScopes };
  }
  private async establish(accessToken: string): Promise<PortalLoginResult> {
    const standing = await this.verifyStanding(accessToken);
    // Scope eligibility may have changed during the GitHub round trip. Only an explicitly
    // configured operator can authenticate without any admitted repository standing.
    const scopes = this.stillAdmitted(standing.scopes);
    const role = this.deriveRole(scopes, standing.githubLogin);
    if (scopes.length === 0 && role !== 'operator')
      throw forbidden('GitHub account has no standing on an enabled factory scope');
    const now = this.clock.now();
    const sessionId = newId();
    const stored: StoredSession = {
      sessionId,
      githubUserId: standing.githubUserId,
      githubLogin: standing.githubLogin,
      role,
      scopes,
      checkedScopes: standing.checkedScopes,
      tokenCiphertext: seal(this.tokenKey, accessToken, sessionId),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.sessionTtlMs).toISOString(),
      verifiedAt: now.toISOString(),
      revokedAt: null,
    };
    this.mutate(() => {
      this.storage.sweep(stored.createdAt);
      this.storage.insertSession(stored);
    });
    const authenticated = this.present(stored, stored.scopes);
    return {
      ...this.toMe(authenticated),
      cookie: portalSessionCookie(this.sessionCookie(sessionId), stored.expiresAt),
    };
  }

  /** ===== Signed session cookies, CSRF and server-side revocation ===== */
  private signature(sessionId: string): string {
    return createHmac('sha256', this.cookieKey).update(`session:${sessionId}`).digest('base64url');
  }
  private sessionCookie(sessionId: string): string {
    return `${sessionId}.${this.signature(sessionId)}`;
  }
  /** Verifies the HMAC-SHA256 signature constant-time; no store access. */
  verifySessionCookie(cookieToken: string | undefined): VerifiedCookie {
    const match = SIGNED.exec(typeof cookieToken === 'string' ? cookieToken : '');
    if (!match || !secretEquals(match[2], this.signature(match[1]!)))
      throw unauthenticated('portal session required');
    return { sessionId: match[1]!, signature: match[2]! };
  }
  /** Per-session CSRF token, derived from the signed cookie so guards can verify it store-free. */
  csrfTokenFor(cookie: VerifiedCookie): string {
    return createHmac('sha256', this.csrfKey)
      .update(`csrf:${cookie.sessionId}:${cookie.signature}`)
      .digest('base64url');
  }
  /** Pure Origin check: mutating requests fail closed before touching any service. */
  validateOrigin(origin: string | undefined): void {
    validatePortalOriginAndCsrf({
      origin,
      csrfToken: undefined,
      expectedOrigin: this.coordinatorOrigin,
      expectedCsrfToken: undefined,
    });
  }
  private present(
    stored: StoredSession,
    scopes: PortalAuthorizedScope[],
  ): PortalAuthenticatedSession {
    const visible = this.stillAdmitted(scopes);
    const session: PortalSession = {
      sessionId: stored.sessionId,
      githubUserId: stored.githubUserId,
      githubLogin: stored.githubLogin,
      role: this.deriveRole(visible, stored.githubLogin),
      authorizedScopeIds: visible.map((scope) => scope.scopeId),
      createdAt: stored.createdAt,
      expiresAt: stored.expiresAt,
      verifiedAt: stored.verifiedAt,
      ...(stored.revokedAt ? { revokedAt: stored.revokedAt } : {}),
    };
    return {
      session,
      csrfToken: this.csrfTokenFor({
        sessionId: stored.sessionId,
        signature: this.signature(stored.sessionId),
      }),
      scopes: visible,
    };
  }
  private toMe(authenticated: PortalAuthenticatedSession): PortalMeResponse {
    const { session, csrfToken, scopes } = authenticated;
    return {
      githubUserId: session.githubUserId,
      githubLogin: session.githubLogin,
      role: session.role,
      scopes,
      authorizedScopeIds: session.authorizedScopeIds,
      csrfToken,
      expiresAt: session.expiresAt,
      verifiedAt: session.verifiedAt,
    };
  }

  /**
   * Server-only authority for factory operations after the request's asynchronous session
   * guard has refreshed standing. Every callback checks the durable session again so logout,
   * expiry and current portal policy also apply after repository I/O and at commit time.
   */
  factoryOperatorContext(cookieToken: string | undefined): () => SharedCredential {
    const current = () => {
      const cookie = this.verifySessionCookie(cookieToken);
      const stored = this.storage.getSession(cookie.sessionId);
      if (!stored) throw unauthenticated('portal session is invalid');
      if (stored.revokedAt !== null) throw unauthenticated('portal session revoked');
      const expiresAt = Date.parse(stored.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= this.clock.now().getTime())
        throw unauthenticated('portal session expired');
      const authenticated = this.present(stored, stored.scopes);
      if (authenticated.session.role !== 'operator')
        throw forbidden('factory operator authority required');
      const configured = this.configuredOperator(stored.githubLogin);
      const permitsScope = (record: SharedScopeRecord) =>
        configured ||
        authenticated.scopes.some(
          (scope) =>
            scope.scopeId === record.scopeId &&
            scope.owner.toLowerCase() === record.owner.toLowerCase() &&
            scope.repository.toLowerCase() === record.repository.toLowerCase() &&
            operatorPermission(scope.permission),
        );
      return { stored, permitsScope };
    };
    return createFactoryOperatorContext(
      () => {
        const { stored, permitsScope } = current();
        const scopes = this.candidateScopes().filter(permitsScope);
        return {
          id: `portal:${stored.githubUserId}`,
          audience: 'shared-v1',
          tokenHash: '',
          userId: stored.githubUserId,
          poolId: null,
          scopeIds: scopes.map((scope) => scope.scopeId),
          repositories: scopes.map(({ installationId, repositoryId }) => ({
            installationId,
            repositoryId,
          })),
          permissions: ['operator'],
          roles: [],
          capabilities: [],
          workspaces: [],
          maxConcurrent: 0,
          expiresAt: stored.expiresAt,
          revokedAt: null,
        };
      },
      (identity) => {
        const { permitsScope } = current();
        if (!this.repositoryAllowedNow(identity)) return false;
        const existing = this.store
          .listSharedScopes(this.tenantId)
          .filter(
            (scope) =>
              scope.owner.toLowerCase() === identity.owner.toLowerCase() &&
              scope.repository.toLowerCase() === identity.repository.toLowerCase(),
          );
        return existing.length === 0 || existing.some(permitsScope);
      },
    );
  }

  /**
   * Authenticates a signed cookie against the server-side session and re-verifies GitHub
   * standing once `standingVerifyTtlMs` has elapsed, dropping revoked scopes immediately.
   */
  async authenticateSession(cookieToken: string | undefined): Promise<PortalAuthenticatedSession> {
    const cookie = this.verifySessionCookie(cookieToken);
    const stored = this.storage.getSession(cookie.sessionId);
    if (!stored) throw unauthenticated('portal session is invalid');
    const now = this.clock.now();
    if (stored.revokedAt !== null) throw unauthenticated('portal session revoked');
    if (Date.parse(stored.expiresAt) <= now.getTime())
      throw unauthenticated('portal session expired');
    const candidates = this.candidateScopes();
    const visible = stored.scopes.filter((scope) => this.scopeAllowedNow(scope, candidates));
    const currentRole = this.deriveRole(visible, stored.githubLogin);
    // Disabling the last scope must not lock out operators. Contributors still lose their
    // session immediately when no enabled scope remains.
    if (!candidates.some((scope) => scope.enabled) && currentRole !== 'operator') {
      this.revoke(stored, now.toISOString());
      throw forbidden('no enabled factory scope');
    }
    const newlyOnboarded = candidates.some(
      (candidate) =>
        !stored.checkedScopes.includes(standingScopeKey(candidate)) &&
        this.store.getSharedScopeAuthorization(
          this.tenantId,
          candidate.scopeId,
          candidate.installationId,
          candidate.repositoryId,
        )?.operatorUserId === stored.githubUserId,
    );
    const due =
      newlyOnboarded || now.getTime() - Date.parse(stored.verifiedAt) >= this.standingVerifyTtlMs;
    if (!due && (visible.length > 0 || currentRole === 'operator'))
      return this.present(stored, stored.scopes);
    let accessToken: string;
    try {
      accessToken = open(this.tokenKey, stored.tokenCiphertext, stored.sessionId);
    } catch {
      this.revoke(stored);
      throw unauthenticated('portal session credential unreadable');
    }
    let standing: Standing;
    try {
      standing = await this.verifyStanding(accessToken);
    } catch (error) {
      if (error instanceof PostboxError && error.code === 'UNAUTHENTICATED') this.revoke(stored);
      throw error;
    }
    if (standing.githubUserId !== stored.githubUserId) {
      this.revoke(stored);
      throw unauthenticated('portal session identity changed');
    }
    const verifiedAt = now.toISOString();
    // Re-evaluate operator eligibility from the current login and verified standing, never
    // the stored role. Empty scopes are valid only while configured operator authority remains.
    const admitted = this.stillAdmitted(standing.scopes);
    const role = this.deriveRole(admitted, standing.githubLogin);
    if (admitted.length === 0 && role !== 'operator') {
      this.revoke(stored, verifiedAt);
      throw forbidden('portal access has been revoked');
    }
    const updated: StoredSession = {
      ...stored,
      githubLogin: standing.githubLogin,
      role,
      scopes: admitted,
      checkedScopes: standing.checkedScopes,
      verifiedAt,
    };
    // Conditional on `revoked_at IS NULL`: a logout that raced the GitHub round trip wins.
    const refreshed = this.mutate(() =>
      this.storage.refreshStanding(stored.sessionId, {
        githubLogin: updated.githubLogin,
        role: updated.role,
        scopes: updated.scopes,
        checkedScopes: updated.checkedScopes,
        verifiedAt,
      }),
    );
    if (!refreshed) throw unauthenticated('portal session revoked');
    return this.present(updated, updated.scopes);
  }
  private revoke(stored: StoredSession, at = this.now()): void {
    this.mutate(() => this.storage.updateSession({ ...stored, verifiedAt: at, revokedAt: at }));
  }
  /** `GET /v1/portal/me` projection of the authenticated session. */
  async me(cookieToken: string | undefined): Promise<PortalMeResponse> {
    return this.toMe(await this.authenticateSession(cookieToken));
  }
  /** Server-side revocation; idempotent and returns whether a live session was revoked. */
  logout(cookieToken: string | undefined): boolean {
    let cookie: VerifiedCookie;
    try {
      cookie = this.verifySessionCookie(cookieToken);
    } catch {
      return false;
    }
    return this.mutate(() => {
      const stored = this.storage.getSession(cookie.sessionId);
      if (!stored || stored.revokedAt !== null) return false;
      this.storage.updateSession({ ...stored, revokedAt: this.now() });
      return true;
    });
  }
}

function safeUrlOrNull(value: string): URL | null {
  try {
    return safeUrl(value, false);
  } catch {
    return null;
  }
}

/** Spec 055 guard: a valid, unexpired, unrevoked portal session (401/403 otherwise). */
export async function requirePortalSession(
  service: PortalAuthService,
  cookieToken: string | undefined,
): Promise<PortalAuthenticatedSession> {
  return service.authenticateSession(cookieToken);
}
/**
 * Spec 055 mutation guard. Origin, cookie signature and CSRF are verified purely from the
 * request (403/401) before the store or credential services are touched; only then is the
 * server-side session state checked.
 */
export async function requirePortalMutationSession(
  service: PortalAuthService,
  input: {
    origin: string | undefined;
    csrfToken: string | undefined;
    cookieToken: string | undefined;
  },
): Promise<PortalAuthenticatedSession> {
  service.validateOrigin(input.origin);
  const cookie = service.verifySessionCookie(input.cookieToken);
  validatePortalOriginAndCsrf({
    origin: input.origin,
    csrfToken: input.csrfToken,
    expectedOrigin: service.coordinatorOrigin,
    expectedCsrfToken: service.csrfTokenFor(cookie),
  });
  return service.authenticateSession(input.cookieToken);
}
