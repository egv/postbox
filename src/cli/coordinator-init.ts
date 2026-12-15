import { createHash, createPrivateKey, randomBytes, sign, type KeyObject } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { remoteId } from '../adapters/github';
import { loadSharedFile } from '../config/shared-file';
import type { SharedScopeRecord } from '../domain/shared';
import { SqliteStore } from '../store/sqlite/sqlite-store';
import type { Store } from '../store/store';
import { poolHttpUrl } from './pool-network';

/** Explicit operator-facing failure; the message never carries secret material. */
export class CoordinatorInitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoordinatorInitError';
  }
}
/** Malformed invocation; the CLI answers with usage. */
export class CoordinatorUsageError extends CoordinatorInitError {
  constructor(message: string) {
    super(message);
    this.name = 'CoordinatorUsageError';
  }
}
/** Declared (not arrow-bound) so TypeScript narrows after every `fail(...)` call. */
function fail(message: string): never {
  throw new CoordinatorInitError(message);
}
const errno = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code;
/** Keep unexpected failures explicit without leaking internal details. */
function guard<T>(message: string, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof CoordinatorInitError) throw error;
    return fail(`${message} (${error instanceof Error ? error.message : 'error'})`);
  }
}
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const list = (value: unknown): unknown[] | undefined => (Array.isArray(value) ? value : undefined);
const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

const FILES = {
  config: 'coordinator.json',
  bootstrap: 'bootstrap.json',
  database: 'postbox.db',
  replayKey: 'replay.key',
  vaultKey: 'vault.key',
  automationToken: 'automation.token',
  operatorToken: 'operator.token',
  privateKey: 'github-app.pem',
  sessionKey: 'session.key',
  oauthSecret: 'oauth.secret',
  webhookSecret: 'webhook.secret',
  environment: 'coordinator.env',
} as const;
const DEFAULT_LABEL = 'postbox';
const DEFAULT_GITHUB_API = 'https://api.github.com';
const DEFAULT_GITHUB_OAUTH = 'https://github.com';
/** Published `postbox-<platform>` binaries: the coordinator's standard binary origin (see README). */
const DEFAULT_BINARY_BASE_URL = 'https://github.com/egv/postbox/releases/latest/download';
const DEFAULT_INSTALL_ROOT = '/opt/postbox';
const DEFAULT_EXEC_START = `/usr/bin/env node --import tsx ${DEFAULT_INSTALL_ROOT}/src/cli/pool-coordinator.ts`;
const UNIT_NAME = 'postbox-coordinator.service';
const CREDENTIAL_TTL_MS = 3650 * 86_400_000;
const SCOPE_MAX_CONCURRENT = 4;
const MAX_SCOPES = 32;
const GITHUB_API_VERSION = '2026-03-10';
const REPOSITORY_PATTERN = /^[A-Za-z0-9-]{1,39}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
/** Installation permission levels the shared pipeline needs, exactly as GitHub reports them;
 * `admin` is never accepted (the runtime rejects it too). */
const REQUIRED_APP_PERMISSIONS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['issues', ['write']],
  ['pull_requests', ['write']],
  ['contents', ['read', 'write']],
  ['metadata', ['read', 'write']],
];

export interface FactoryBootstrapLayout {
  stateDir: string;
  dbPath: string;
  configPath: string;
  replayKeyPath: string;
  vaultKeyPath: string;
  automationTokenPath: string;
  operatorTokenPath: string;
  /** Non-secret bootstrap metadata: coordinator URL, binary base URL, design receipt id. */
  bootstrapPath: string;
  privateKeyPath: string;
  sessionKeyPath?: string;
  oauthSecretPath?: string;
  webhookSecretPath?: string;
}
export interface VerifiedCoordinatorRepository {
  owner: string;
  repository: string;
  installationId: string;
  repositoryId: string;
}
export interface CoordinatorScopeSummary {
  scopeId: string;
  owner: string;
  repository: string;
  installationId: string;
  repositoryId: string;
  eligibleLabel: string;
  enabled: boolean;
  allowedPoolIds: string[];
  plannerPoolIds: string[];
  requiredChecks: string[];
  revision: number;
  updatedAt: string;
}
export interface CoordinatorInitOptions {
  stateDir: string;
  coordinatorUrl: string;
  repo: string;
  githubAppId: string;
  githubAppSlug: string;
  githubPrivateKey: string;
  eligibleLabel?: string;
  binaryBaseUrl?: string;
  portalGithubClientId?: string;
  portalGithubClientSecretFile?: string;
  webhookSecretFile?: string;
  githubApiUrl?: string;
  portalGithubOAuthUrl?: string;
  force?: boolean;
}
export interface CoordinatorInitResult {
  layout: FactoryBootstrapLayout;
  scope: CoordinatorScopeSummary;
  tenantId: string;
  /** Absolute paths created by this run; never file contents. */
  created: string[];
  /** Public binary origin used by the start command (explicit or default). */
  binaryBaseUrl: string;
  startCommand: string;
  inviteCommand: string;
}
export interface CoordinatorRepoAddOptions {
  stateDir: string;
  repo: string;
  label?: string;
}
export interface CoordinatorRepoAddResult {
  layout: FactoryBootstrapLayout;
  scope: CoordinatorScopeSummary;
  tenantId: string;
  /** False when the repository was already registered (verified, left untouched). */
  created: boolean;
}
export interface CoordinatorRepoList {
  tenantId: string;
  scopes: CoordinatorScopeSummary[];
}
export interface CoordinatorServiceOptions {
  stateDir: string;
  dryRun?: boolean;
  unitDir?: string;
  coordinatorUrl?: string;
  binaryBaseUrl?: string;
  envFile?: string;
  user?: string;
  execStart?: string;
}
export interface CoordinatorServiceResult {
  dryRun: boolean;
  unit: string;
  environment: string;
  envPath?: string;
  unitPath?: string;
}
interface BootstrapMetadata {
  version: 1;
  coordinatorUrl: string;
  binaryBaseUrl?: string;
  designReceiptId: string;
}

const layoutFor = (stateDir: string): FactoryBootstrapLayout => ({
  stateDir,
  dbPath: join(stateDir, FILES.database),
  configPath: join(stateDir, FILES.config),
  replayKeyPath: join(stateDir, FILES.replayKey),
  vaultKeyPath: join(stateDir, FILES.vaultKey),
  automationTokenPath: join(stateDir, FILES.automationToken),
  operatorTokenPath: join(stateDir, FILES.operatorToken),
  bootstrapPath: join(stateDir, FILES.bootstrap),
  privateKeyPath: join(stateDir, FILES.privateKey),
});

function optionalLstat(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined;
    return fail(`cannot inspect ${path} (${errno(error) ?? 'error'})`);
  }
}
/** Owner-only, single-link, canonical, non-symlink regular file read through O_NOFOLLOW. */
function readPrivateFile(path: string, maxBytes: number): Buffer {
  const stat = optionalLstat(path);
  if (!stat) fail(`private file missing: ${path}`);
  if (!stat.isFile()) fail(`private file must be a regular, non-symlink file: ${path}`);
  if (process.getuid && stat.uid !== process.getuid())
    fail(`private file must be owned by the current user: ${path}`);
  if (guard(`cannot resolve ${path}`, () => realpathSync(path)) !== path)
    fail(`private file path must be canonical (no symlinked directories): ${path}`);
  const fd = guard(`cannot open ${path}`, () =>
    openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW),
  );
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.size > maxBytes ||
      (opened.mode & 0o077) !== 0 ||
      (process.getuid && opened.uid !== process.getuid())
    )
      fail(`private file must be a single-link owner-only (0600) file: ${path}`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
/** Atomic exact-mode write: O_EXCL|O_NOFOLLOW temp, fchmod (umask-proof), fsync, rename, dir fsync.
 * Returns the bytes a replaced file held before (undefined for a new file) so a failing later
 * step can restore them instead of losing the operator's prior configuration. */
function writeAtomic(
  path: string,
  data: Buffer | string,
  mode: number,
  overwrite: boolean,
): Buffer | undefined {
  if (/[^\x21-\x7e]/.test(path)) fail('file paths must be printable ASCII without whitespace');
  const existing = optionalLstat(path);
  let previous: Buffer | undefined;
  if (existing) {
    if (existing.isSymbolicLink()) fail(`refusing to replace a symlink: ${path}`);
    if (!existing.isFile()) fail(`refusing to replace a non-regular file: ${path}`);
    if (!overwrite) fail(`file already exists: ${path}`);
    const before = guard(`cannot read the existing ${path}`, () =>
      openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW),
    );
    try {
      previous = readFileSync(before);
    } finally {
      closeSync(before);
    }
  }
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = guard(`cannot create ${path}`, () =>
    openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    ),
  );
  const discard = () => {
    try {
      unlinkSync(temporary);
    } catch {
      /* best effort */
    }
  };
  try {
    writeFileSync(fd, data);
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    discard();
    return fail(`cannot write ${path} (${error instanceof Error ? error.message : 'error'})`);
  }
  closeSync(fd);
  try {
    renameSync(temporary, path);
  } catch (error) {
    discard();
    return fail(`cannot install ${path} (${error instanceof Error ? error.message : 'error'})`);
  }
  const directory = guard(`cannot open ${dirname(path)}`, () =>
    openSync(dirname(path), constants.O_RDONLY),
  );
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
  return previous;
}
/** Resolve the state directory: no symlinked component (leaf or ancestor), owner-only, 0700. */
function openStateDirectory(input: unknown, create: boolean): string {
  if (typeof input !== 'string' || !isAbsolute(input))
    throw new CoordinatorUsageError('--state-dir must be an absolute path');
  if (/[^\x21-\x7e]/.test(input)) fail('--state-dir must be printable ASCII without whitespace');
  const resolved = resolve(input);
  // Reject symlinked ancestors before anything is created or written: secrets must land exactly
  // where the operator pointed, not in a target a symlink chooses.
  let prefix = '';
  for (const segment of resolved.split('/').filter(Boolean)) {
    prefix += `/${segment}`;
    const component = optionalLstat(prefix);
    if (!component) break;
    if (component.isSymbolicLink())
      fail(
        `state directory path must not contain symlinks (${prefix} is one); pass the canonical path`,
      );
    if (!component.isDirectory()) fail(`state directory path must be a directory: ${prefix}`);
  }
  const existing = optionalLstat(resolved);
  if (!existing) {
    if (!create) fail(`state directory does not exist (run coordinator init first): ${resolved}`);
    try {
      mkdirSync(resolved, { recursive: true, mode: 0o700 });
    } catch (error) {
      if (errno(error) !== 'EEXIST')
        fail(`cannot create state directory ${resolved} (${errno(error) ?? 'error'})`);
    }
  }
  const stat = optionalLstat(resolved);
  if (!stat) fail(`state directory vanished: ${resolved}`);
  if (stat.isSymbolicLink()) fail(`state directory must not be a symlink: ${resolved}`);
  if (!stat.isDirectory()) fail(`state directory must be a directory: ${resolved}`);
  if (process.getuid && stat.uid !== process.getuid())
    fail(`state directory must be owned by the current user: ${resolved}`);
  if ((stat.mode & 0o077) !== 0)
    fail(`state directory ${resolved} is group/world accessible; run chmod 0700 and retry`);
  guard(`cannot enforce 0700 on ${resolved}`, () => chmodSync(resolved, 0o700));
  if (
    guard(`cannot resolve state directory ${resolved}`, () => realpathSync(resolved)) !== resolved
  )
    fail(`state directory must be canonical: ${resolved}`);
  return resolved;
}
function assertNotInitialized(layout: FactoryBootstrapLayout, force: boolean): void {
  if (force) return;
  const present = Object.values(FILES).filter(
    (name) => optionalLstat(join(layout.stateDir, name)) !== undefined,
  );
  if (present.length)
    fail(
      `state directory already initialized (${present.join(', ')}); pass --force to re-run without overwriting existing keys or credentials`,
    );
}

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
/** HTTPS or loopback HTTP origin (coordinator, binary base, GitHub endpoints). */
function endpoint(value: unknown, flag: string): URL {
  let url: URL;
  try {
    if (typeof value !== 'string' || !value) throw new Error('empty');
    url = poolHttpUrl(value);
  } catch {
    throw new CoordinatorUsageError(`${flag} must be an HTTPS or loopback HTTP URL`);
  }
  return url;
}
function coordinatorOrigin(value: unknown, flag: string): URL {
  const url = endpoint(value, flag);
  if (url.pathname !== '/') throw new CoordinatorUsageError(`${flag} must be an origin`);
  return url;
}
function absolutePath(value: unknown, flag: string): string {
  if (typeof value !== 'string' || !isAbsolute(value))
    throw new CoordinatorUsageError(`${flag} must be an absolute path`);
  if (/[^\x21-\x7e]/.test(value))
    throw new CoordinatorUsageError(`${flag} must be printable ASCII without whitespace`);
  // Resolve symlinked parents (macOS /tmp -> /private/tmp) so strict readers can demand a
  // canonical leaf; the leaf itself is checked with lstat + O_NOFOLLOW where it is used.
  const resolved = resolve(value);
  const parent = guard(`cannot resolve the directory of ${resolved}`, () =>
    realpathSync(dirname(resolved)),
  );
  return join(parent, basename(resolved));
}
const validateAppId = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,29}$/.test(value))
    throw new CoordinatorUsageError('--github-app-id must be the numeric GitHub App ID');
  return value;
};
const validateAppSlug = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(value))
    throw new CoordinatorUsageError('--github-app-slug must be the GitHub App slug');
  return value;
};
function parseRepository(value: unknown): { owner: string; repository: string } {
  if (typeof value !== 'string' || !REPOSITORY_PATTERN.test(value))
    throw new CoordinatorUsageError('--repo must be an owner/repository name');
  const slash = value.indexOf('/');
  return { owner: value.slice(0, slash), repository: value.slice(slash + 1) };
}
function validateLabel(value: unknown, flag: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || /\s/.test(value))
    throw new CoordinatorUsageError(`${flag} must be a GitHub label name without whitespace`);
  return value;
}
const validateClientId = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value))
    throw new CoordinatorUsageError('--portal-github-client-id must be a GitHub OAuth client ID');
  return value;
};
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

interface AppCredentials {
  apiBaseUrl: URL;
  appId: string;
  appSlug: string;
  key: KeyObject;
}
/** Read the App key through strict hygiene and require RSA >= 2048 bits before any network use. */
function loadAppKey(path: unknown): { pem: Buffer; key: KeyObject } {
  const source = absolutePath(path, '--github-private-key');
  const pem = guard(`cannot read GitHub App private key ${source}`, () =>
    readPrivateFile(source, 32 * 1024),
  );
  let key: KeyObject;
  try {
    key = createPrivateKey(pem.toString('utf8'));
  } catch {
    return fail(`GitHub App private key is not a valid PEM: ${source}`);
  }
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
    fail('GitHub App private key must be RSA with at least 2048 bits');
  return { pem, key };
}
function appJwt(credentials: AppCredentials): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload =
    part({ alg: 'RS256', typ: 'JWT' }) +
    '.' +
    part({ iat: now - 30, exp: now + 300, iss: credentials.appId });
  return (
    payload + '.' + sign('RSA-SHA256', Buffer.from(payload), credentials.key).toString('base64url')
  );
}
const parseGitHubJson = JSON.parse as (
  text: string,
  reviver: (key: string, value: unknown, context?: { source?: string }) => unknown,
) => unknown;
async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return fail('GitHub API returned no body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > maxBytes) {
        await reader.cancel();
        return fail('GitHub API response exceeded the size limit');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
interface GitHubCall {
  method?: 'GET' | 'POST';
  body?: string;
  /** Message for a 404. */
  notFound?: string;
  /** What the bearer is, for 401 remediation; never the bearer itself. */
  bearer: 'App JWT' | 'installation token';
}
const parseRemoteIds = (key: string, value: unknown, context?: { source?: string }) =>
  ['id', 'app_id'].includes(key) && typeof value === 'number'
    ? remoteId(context?.source ?? value)
    : value;
/** Authenticated GitHub REST call; messages name the endpoint and bearer kind, never the token. */
async function githubJson(
  credentials: AppCredentials,
  path: string,
  token: string,
  call: GitHubCall,
): Promise<Record<string, unknown>> {
  const url = credentials.apiBaseUrl.href.replace(/\/$/, '') + path;
  let response: Response;
  try {
    response = await fetch(url, {
      method: call.method ?? 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': GITHUB_API_VERSION,
        ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(call.body === undefined ? {} : { body: call.body }),
    });
  } catch {
    return fail(
      `GitHub API unreachable at ${credentials.apiBaseUrl.origin}; check --github-api-url and network access`,
    );
  }
  if (!response.ok) {
    const status = response.status;
    await response.body?.cancel();
    if (status === 404 && call.notFound !== undefined) return fail(call.notFound);
    if (status === 401)
      return fail(
        call.bearer === 'App JWT'
          ? `GitHub rejected the App JWT for App ${credentials.appId}; confirm --github-private-key belongs to that App`
          : `GitHub rejected the installation token for App ${credentials.appId}; confirm the App installation is active`,
      );
    return fail(`GitHub API answered ${status} for ${path}`);
  }
  let value: unknown;
  try {
    value = parseGitHubJson(
      (await readBounded(response, 1024 * 1024)).toString('utf8'),
      parseRemoteIds,
    );
  } catch {
    return fail(`GitHub API returned invalid JSON for ${path}`);
  }
  const result = record(value);
  if (!result) fail(`GitHub API returned an unexpected body for ${path}`);
  return result;
}
const remoteIdOf = (value: unknown, what: string): string => {
  try {
    return remoteId(value);
  } catch {
    return fail(`GitHub API returned an invalid ${what} id`);
  }
};
/** Name every missing or insufficient installation permission for an actionable remediation. */
function missingPermissions(permissions: Record<string, unknown>): string[] {
  return REQUIRED_APP_PERMISSIONS.flatMap(([name, allowed]) => {
    const granted = text(permissions[name]);
    return granted !== undefined && allowed.includes(granted)
      ? []
      : [`${name}: ${allowed.join(' | ')} (found ${granted ?? 'none'})`];
  });
}
/** Resolve the repository through the installation token; the App JWT cannot read repositories. */
async function installationRepository(
  credentials: AppCredentials,
  token: string,
  target: { owner: string; repository: string },
): Promise<{ repositoryId: string; owner: string; repository: string }> {
  const repository = await githubJson(
    credentials,
    `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}`,
    token,
    {
      bearer: 'installation token',
      notFound: `${target.owner}/${target.repository} is not accessible to this App installation; select it in the App's repository access or obtain organization approval`,
    },
  );
  const owner = text(record(repository.owner)?.login);
  const name = text(repository.name);
  if (
    !owner ||
    !name ||
    `${owner}/${name}`.toLowerCase() !== `${target.owner}/${target.repository}`.toLowerCase()
  )
    fail(`GitHub API returned a different repository than ${target.owner}/${target.repository}`);
  return { repositoryId: remoteIdOf(repository.id, 'repository'), owner, repository: name };
}
/** Verify App identity, installation standing and exact permissions with the App JWT, mint an
 * installation token (the same exchange the runtime performs) and confirm its granted
 * permissions and the repository through it. */
async function verifyGitHubRepository(
  credentials: AppCredentials,
  target: { owner: string; repository: string },
): Promise<VerifiedCoordinatorRepository> {
  const jwt = appJwt(credentials);
  const app = await githubJson(credentials, '/app', jwt, {
    bearer: 'App JWT',
    notFound: `GitHub App ${credentials.appId} was not found at ${credentials.apiBaseUrl.origin}; check --github-api-url and --github-app-id`,
  });
  const appId = remoteIdOf(app.id, 'App');
  if (appId !== credentials.appId || app.slug !== credentials.appSlug)
    fail(
      `GitHub App identity mismatch: the key belongs to App "${text(app.slug) ?? '?'}" (id ${appId}); --github-app-id and --github-app-slug must match`,
    );
  const installation = await githubJson(
    credentials,
    `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}/installation`,
    jwt,
    {
      bearer: 'App JWT',
      notFound: `GitHub App "${credentials.appSlug}" is not installed on ${target.owner}/${target.repository}; install it at https://github.com/apps/${credentials.appSlug}/installations/new`,
    },
  );
  const installationId = remoteIdOf(installation.id, 'installation');
  if (
    installation.app_id !== undefined &&
    remoteIdOf(installation.app_id, 'installation app') !== credentials.appId
  )
    fail(`Installation on ${target.owner}/${target.repository} belongs to a different App`);
  if (installation.suspended_at !== null)
    fail(
      `The GitHub App installation on ${target.owner}/${target.repository} is suspended; resume it in the repository or organization App settings`,
    );
  const remediation = (missing: string[]) =>
    `GitHub App installation on ${target.owner}/${target.repository} lacks required permissions: ${missing.join(', ')}. Grant them at https://github.com/apps/${credentials.appSlug}/permissions (organization owners must approve) and re-run`;
  const missing = missingPermissions(record(installation.permissions) ?? {});
  if (missing.length) fail(remediation(missing));
  // The installation token is what the runtime uses to read repositories; the permissions GitHub
  // reports for it confirm the installation ones. It is short-lived and never leaves this process.
  const issued = await githubJson(
    credentials,
    `/app/installations/${installationId}/access_tokens`,
    jwt,
    {
      method: 'POST',
      body: '{}',
      bearer: 'App JWT',
      notFound: `GitHub installation ${installationId} of App "${credentials.appSlug}" was not found`,
    },
  );
  const token = text(issued.token);
  const expiresAt = Date.parse(text(issued.expires_at) ?? '');
  if (!token) fail('GitHub API returned no installation token');
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    fail('GitHub API returned an expired installation token');
  const granted = record(issued.permissions);
  if (granted) {
    const notGranted = missingPermissions(granted);
    if (notGranted.length) fail(remediation(notGranted));
  }
  const repository = await installationRepository(credentials, token, target);
  return {
    owner: repository.owner,
    repository: repository.repository,
    installationId,
    repositoryId: repository.repositoryId,
  };
}

const normalizePem = (pem: Buffer): string => pem.toString('utf8').replace(/\r/g, '').trim();
const isToken =
  (path: string) =>
  (bytes: Buffer): string => {
    const token = bytes.toString('utf8').trim();
    if (!token || /\s/.test(token) || bytes.length > 8192)
      fail(`existing token file ${path} is not a single bearer token`);
    return token;
  };
function readBootstrap(path: string): BootstrapMetadata | undefined {
  if (!optionalLstat(path)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(readPrivateFile(path, 16 * 1024).toString('utf8'));
  } catch {
    return fail(`existing ${path} is not valid JSON; repair or remove it`);
  }
  const parsed = record(value);
  if (
    !parsed ||
    typeof parsed.coordinatorUrl !== 'string' ||
    typeof parsed.designReceiptId !== 'string'
  )
    fail(`existing ${path} is not bootstrap metadata`);
  return {
    version: 1,
    coordinatorUrl: parsed.coordinatorUrl,
    ...(text(parsed.binaryBaseUrl) === undefined
      ? {}
      : { binaryBaseUrl: text(parsed.binaryBaseUrl) }),
    designReceiptId: parsed.designReceiptId,
  };
}
function loadExistingConfig(configPath: string): Record<string, unknown> | undefined {
  if (!optionalLstat(configPath)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(readPrivateFile(configPath, 256 * 1024).toString('utf8'));
  } catch {
    return fail(`existing ${configPath} is not valid JSON; repair or remove it before --force`);
  }
  const config = record(value);
  if (!config || typeof config.collaborationId !== 'string' || !config.collaborationId)
    fail(`existing ${configPath} has no collaborationId; repair or remove it before --force`);
  return config;
}
/** Readable id that falls back to a digest when the derived form would exceed the Id contract. */
function deriveId(prefix: string, ...parts: string[]): string {
  const id = prefix + parts.join('-');
  return id.length <= 120 ? id : prefix + sha256(parts.join('/')).slice(0, 32);
}
type RepositoryRef = { installationId: string; repositoryId: string };
/** Ensure the automation and operator credentials cover the scope.
 * Only init passes `tokenHashes`: it (re)creates missing credentials, resets their hashes and keeps
 * their permissions strictly scoped. `repo add` merely extends the existing arrays in place. */
function extendCredentials(
  config: Record<string, unknown>,
  scopeId: string,
  repository: RepositoryRef,
  tokenHashes?: { automation: string; operator: string },
): boolean {
  const credentials = [...(list(config.credentials) ?? [])];
  if (credentials.some((c) => !record(c))) fail('coordinator.json has malformed credentials');
  let automation = record(credentials.find((c) => record(c)?.id === 'automation'));
  let operator = record(credentials.find((c) => record(c)?.id === 'operator'));
  let changed = false;
  const fresh = (id: string, userId: string, permissions: string[]): Record<string, unknown> => ({
    id,
    audience: 'shared-v1',
    tokenHash: '',
    userId,
    poolId: null,
    scopeIds: [],
    permissions,
    repositories: [],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 1,
    expiresAt: new Date(Date.now() + CREDENTIAL_TTL_MS).toISOString(),
    revokedAt: null,
  });
  if (!automation && tokenHashes) {
    automation = fresh('automation', 'postbox-automation', ['watch', 'reconcile']);
    credentials.push(automation);
    changed = true;
  }
  if (!operator && tokenHashes) {
    operator = fresh('operator', 'postbox-operator', ['operator']);
    credentials.push(operator);
    changed = true;
  }
  if (!automation || !operator)
    fail(
      'coordinator.json was not produced by coordinator init (automation/operator credentials missing)',
    );
  const entries: Array<[Record<string, unknown>, string | undefined, string[]]> = [
    [automation, tokenHashes?.automation, ['watch', 'reconcile']],
    [operator, tokenHashes?.operator, ['operator']],
  ];
  for (const [entry, hash, permissions] of entries) {
    const ids = list(entry.scopeIds);
    const refs = list(entry.repositories);
    if (!ids || !refs)
      fail(`credential ${String(entry.id)} has malformed scope or repository lists`);
    if (hash !== undefined) {
      if (entry.tokenHash !== hash) {
        entry.tokenHash = hash;
        changed = true;
      }
      if (JSON.stringify(entry.permissions) !== JSON.stringify(permissions)) {
        entry.permissions = permissions;
        changed = true;
      }
    }
    if (!ids.includes(scopeId)) {
      if (ids.length >= MAX_SCOPES) fail(`a credential may cover at most ${MAX_SCOPES} scopes`);
      ids.push(scopeId);
      changed = true;
    }
    if (!refs.some((r) => record(r)?.repositoryId === repository.repositoryId)) {
      if (refs.length >= MAX_SCOPES)
        fail(`a credential may cover at most ${MAX_SCOPES} repositories`);
      refs.push({
        installationId: repository.installationId,
        repositoryId: repository.repositoryId,
      });
      changed = true;
    }
  }
  config.credentials = credentials;
  return changed;
}
/** The bootstrap design receipt authorizes planning in every registered scope. */
function authorizeDesign(
  config: Record<string, unknown>,
  designReceiptId: string,
  scopeId: string,
  collaborationId: string | undefined,
): boolean {
  const entries = [...(list(config.acceptedDesigns) ?? [])];
  let entry = record(entries.find((e) => record(e)?.receiptId === designReceiptId));
  let changed = false;
  if (!entry) {
    if (collaborationId === undefined)
      fail(
        `design receipt ${designReceiptId} is missing from coordinator.json; run coordinator init --force`,
      );
    entry = {
      receiptId: designReceiptId,
      authorizedScopeIds: [],
      registryRevision: 1,
      enabled: true,
      receipt: {
        id: designReceiptId,
        runId: 'bootstrap',
        taskId: 'bootstrap-design',
        attempt: 0,
        authorMemberId: 'bootstrap-author',
        reviewerMemberId: 'bootstrap-reviewer',
        reviewerUserId: 'postbox-coordinator-init',
        manifestDigest: sha256(`postbox-bootstrap-design:${collaborationId}:manifest`),
        decision: 'SHIP',
        proofEvidenceDigest: sha256(`postbox-bootstrap-design:${collaborationId}:proof`),
        validatedByOperatorId: 'postbox-coordinator-init',
      },
    };
    entries.push(entry);
    changed = true;
  }
  const scopes = list(entry.authorizedScopeIds);
  if (!scopes) fail(`design receipt ${designReceiptId} has malformed authorizedScopeIds`);
  if (!scopes.includes(scopeId)) {
    scopes.push(scopeId);
    changed = true;
  }
  config.acceptedDesigns = entries;
  return changed;
}
/** Files a publish step created or replaced, so a failure undoes exactly its own changes. */
interface Journal {
  created: string[];
  replaced: Array<{ path: string; previous: Buffer }>;
}
const journal = (): Journal => ({ created: [], replaced: [] });
/** Record a write: new files are removed on failure, replaced files get their bytes back. */
function written(changes: Journal, path: string, previous: Buffer | undefined): void {
  if (previous === undefined) changes.created.push(path);
  else changes.replaced.push({ path, previous });
}
/** Undo a failed publish; a file that cannot be restored is reported, never silently dropped. */
function rollback(changes: Journal, error: unknown): never {
  const unrestored: string[] = [];
  for (const path of [...changes.created].reverse())
    try {
      unlinkSync(path);
    } catch {
      /* never created, or already gone */
    }
  for (const { path, previous } of [...changes.replaced].reverse())
    try {
      writeAtomic(path, previous, 0o600, true);
    } catch {
      unrestored.push(path);
    }
  if (unrestored.length)
    fail(
      `could not restore ${unrestored.join(', ')} after: ${error instanceof Error ? error.message : 'error'}`,
    );
  throw error;
}
function secretFile(
  path: string,
  generate: () => Buffer,
  accept: (bytes: Buffer) => void,
  keepExisting: boolean,
  changes: Journal,
): Buffer {
  if (keepExisting && optionalLstat(path)) {
    const bytes = readPrivateFile(path, 8192);
    accept(bytes);
    return bytes;
  }
  const bytes = generate();
  written(changes, path, writeAtomic(path, bytes, 0o600, false));
  return bytes;
}
/** Every existing SQLite file (database, WAL, SHM) must be a regular, single-link, owner-only
 * (0600), non-symlink file of the current user; a fresh database tolerates no stale sidecars. */
function assertPrivateDatabase(dbPath: string, fresh: boolean): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const path = dbPath + suffix;
    const stat = optionalLstat(path);
    if (!stat) continue;
    if (fresh) fail(`stale SQLite file ${path} has no database; remove it and retry`);
    if (stat.isSymbolicLink()) fail(`database path must not be a symlink: ${path}`);
    if (!stat.isFile()) fail(`database path must be a regular file: ${path}`);
    if (process.getuid && stat.uid !== process.getuid())
      fail(`database file must be owned by the current user: ${path}`);
    if (stat.nlink !== 1) fail(`database file must not be hard-linked: ${path}`);
    if ((stat.mode & 0o077) !== 0)
      fail(`database file ${path} is group/world accessible; run chmod 0600 and retry`);
  }
}
/** Open the SQLite store under a 0077 umask so database, WAL and SHM files stay owner-only. */
function withStore<T>(dbPath: string, changes: Journal, operation: (store: Store) => T): T {
  const fresh = optionalLstat(dbPath) === undefined;
  assertPrivateDatabase(dbPath, fresh);
  if (fresh) changes.created.push(dbPath, `${dbPath}-wal`, `${dbPath}-shm`);
  const previous = process.umask(0o077);
  let store: SqliteStore | undefined;
  try {
    store = new SqliteStore(dbPath);
    if (fresh) guard(`cannot enforce 0600 on ${dbPath}`, () => chmodSync(dbPath, 0o600));
    return operation(store);
  } finally {
    store?.close();
    process.umask(previous);
  }
}
/** Seed tenant and scope inside the caller's transaction (no transaction of its own). */
function seedScopeIn(
  store: Store,
  tenantId: string,
  input: {
    appId: string;
    verified: VerifiedCoordinatorRepository;
    label: string;
    designReceiptId: string;
  },
): { created: boolean; scope: SharedScopeRecord } {
  const now = new Date().toISOString();
  if (!store.getTenant(tenantId))
    store.insertTenant({ id: tenantId, name: tenantId, createdAt: now });
  const scopeId = `${input.verified.owner}/${input.verified.repository}`;
  const existing = store.getSharedScope(tenantId, scopeId);
  if (existing) {
    if (
      existing.installationId !== input.verified.installationId ||
      existing.repositoryId !== input.verified.repositoryId
    )
      fail(`scope ${scopeId} already exists with a different repository identity`);
    return { created: false, scope: existing };
  }
  const scope: SharedScopeRecord = {
    tenantId,
    scopeId,
    integrationId: `github-app:${input.appId}`,
    installationId: input.verified.installationId,
    repositoryId: input.verified.repositoryId,
    owner: input.verified.owner,
    repository: input.verified.repository,
    eligibleLabel: input.label,
    allowedPoolIds: [],
    plannerPoolIds: [],
    requiredChecks: ['test'],
    maxConcurrent: SCOPE_MAX_CONCURRENT,
    enabled: true,
    acceptedDesignReceiptId: input.designReceiptId,
    qaStage: 'required',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  store.putSharedScope(scope);
  // No shared_grant row is seeded (owner ruling, Class C spec_contradiction, option A): grants
  // are pool-owned (scopeId + poolId + ownerUserId) and SharedGrantRecord rows are created when
  // a specialist pool redeems an invite or calls grant_put. The watch/reconcile (automation.token)
  // and operator (operator.token) grants are credential permission sets stored hash-only in
  // coordinator.json; a synthetic bootstrap grant could never authenticate and would collide with
  // the first real pool's workspaces.
  return { created: true, scope };
}
function summarize(scope: SharedScopeRecord): CoordinatorScopeSummary {
  return {
    scopeId: scope.scopeId,
    owner: scope.owner,
    repository: scope.repository,
    installationId: scope.installationId,
    repositoryId: scope.repositoryId,
    eligibleLabel: scope.eligibleLabel,
    enabled: scope.enabled,
    allowedPoolIds: scope.allowedPoolIds,
    plannerPoolIds: scope.plannerPoolIds,
    requiredChecks: scope.requiredChecks,
    revision: scope.revision,
    updatedAt: scope.updatedAt,
  };
}
function validateConfigFile(configPath: string): void {
  try {
    loadSharedFile(configPath);
  } catch {
    fail(`generated ${configPath} failed shared configuration validation`);
  }
}

export async function initCoordinator(
  options: CoordinatorInitOptions,
): Promise<CoordinatorInitResult> {
  const coordinatorUrl = coordinatorOrigin(options.coordinatorUrl, '--coordinator-url');
  const binaryBaseUrl = endpoint(
    options.binaryBaseUrl ?? DEFAULT_BINARY_BASE_URL,
    '--binary-base-url',
  );
  const api = endpoint(options.githubApiUrl ?? DEFAULT_GITHUB_API, '--github-api-url');
  const oauth = endpoint(
    options.portalGithubOAuthUrl ?? DEFAULT_GITHUB_OAUTH,
    '--portal-github-oauth-url',
  );
  const appId = validateAppId(options.githubAppId);
  const appSlug = validateAppSlug(options.githubAppSlug);
  const label = validateLabel(options.eligibleLabel ?? DEFAULT_LABEL, '--eligible-label');
  const target = parseRepository(options.repo);
  const clientId =
    options.portalGithubClientId === undefined
      ? undefined
      : validateClientId(options.portalGithubClientId);
  if (options.portalGithubClientSecretFile !== undefined && clientId === undefined)
    throw new CoordinatorUsageError(
      '--portal-github-client-secret-file requires --portal-github-client-id',
    );
  const oauthSecretSource =
    clientId && options.portalGithubClientSecretFile !== undefined
      ? absolutePath(options.portalGithubClientSecretFile, '--portal-github-client-secret-file')
      : undefined;
  const webhookSource =
    options.webhookSecretFile === undefined
      ? undefined
      : absolutePath(options.webhookSecretFile, '--webhook-secret-file');
  const force = options.force === true;
  const stateDir = openStateDirectory(options.stateDir, true);
  const layout = layoutFor(stateDir);
  assertNotInitialized(layout, force);
  // Every network and input check happens before the first write.
  const { pem, key } = loadAppKey(options.githubPrivateKey);
  const credentials: AppCredentials = { apiBaseUrl: api, appId, appSlug, key };
  const verified = await verifyGitHubRepository(credentials, target);
  const webhookSecret =
    webhookSource === undefined ? undefined : readPrivateFile(webhookSource, 8192);
  if (webhookSecret !== undefined && webhookSecret.length === 0)
    fail('webhook secret file is empty');
  let oauthSecret: string | undefined;
  if (oauthSecretSource !== undefined) {
    const bytes = readPrivateFile(oauthSecretSource, 8192);
    try {
      oauthSecret = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
    } catch {
      return fail('GitHub OAuth client secret file is not valid UTF-8');
    }
    if (!oauthSecret || /\s/.test(oauthSecret))
      fail('GitHub OAuth client secret contains whitespace');
  }
  // Portal policy survives `--force`: a differing client ID is a conflicting reconfiguration and
  // is refused here, before anything is written (edit coordinator.json explicitly to rotate it).
  const priorPortal = force ? record(loadExistingConfig(layout.configPath)?.portal) : undefined;
  if (clientId !== undefined && priorPortal !== undefined) {
    const priorClientId = text(priorPortal.githubClientId);
    if (priorClientId !== undefined && priorClientId !== clientId)
      fail(conflictingPortalClient(priorClientId, clientId));
  }
  // Active portal file references: a preserved configured path wins over the state directory
  // default, and the layout reports whichever path is active after this run.
  const sessionKeyFile =
    clientId === undefined
      ? undefined
      : (text(priorPortal?.sessionSigningKeyFile) ?? join(stateDir, FILES.sessionKey));
  const oauthSecretFile =
    clientId === undefined
      ? undefined
      : (text(priorPortal?.githubClientSecretFile) ??
        (oauthSecret !== undefined ? join(stateDir, FILES.oauthSecret) : undefined));
  if (sessionKeyFile !== undefined) layout.sessionKeyPath = sessionKeyFile;
  if (oauthSecretFile !== undefined) layout.oauthSecretPath = oauthSecretFile;
  const scopeId = `${verified.owner}/${verified.repository}`;
  const repository: RepositoryRef = {
    installationId: verified.installationId,
    repositoryId: verified.repositoryId,
  };
  const changes = journal();
  try {
    // Secrets first. Each is new (or kept verbatim under --force) and journaled for rollback.
    const storedPem =
      force && optionalLstat(layout.privateKeyPath)
        ? readPrivateFile(layout.privateKeyPath, 32 * 1024)
        : undefined;
    if (storedPem !== undefined) {
      if (normalizePem(storedPem) !== normalizePem(pem))
        fail(
          'state directory already holds a different GitHub App private key; remove it to rotate',
        );
    } else {
      written(
        changes,
        layout.privateKeyPath,
        writeAtomic(layout.privateKeyPath, pem, 0o600, false),
      );
    }
    const mustBe32 = (bytes: Buffer) =>
      bytes.length === 32 || fail('existing key file is not 32 bytes');
    secretFile(layout.replayKeyPath, () => randomBytes(32), mustBe32, force, changes);
    secretFile(layout.vaultKeyPath, () => randomBytes(32), mustBe32, force, changes);
    const automationToken = secretFile(
      layout.automationTokenPath,
      () => Buffer.from(randomBytes(32).toString('base64url')),
      isToken(layout.automationTokenPath),
      force,
      changes,
    );
    const operatorToken = secretFile(
      layout.operatorTokenPath,
      () => Buffer.from(randomBytes(32).toString('base64url')),
      isToken(layout.operatorTokenPath),
      force,
      changes,
    );
    if (automationToken.equals(operatorToken))
      fail('automation and operator tokens must be distinct');
    if (webhookSecret !== undefined)
      secretFile(
        join(stateDir, FILES.webhookSecret),
        () => webhookSecret,
        (bytes) => bytes.length > 0 || fail('existing webhook secret is empty'),
        force,
        changes,
      );
    // Only the active signing key is touched: the state directory default is created or kept, a
    // preserved custom key file is left exactly as it is (validated by loadSharedFile below).
    if (sessionKeyFile !== undefined && sessionKeyFile === join(stateDir, FILES.sessionKey))
      secretFile(sessionKeyFile, () => randomBytes(32), mustBe32, force, changes);
    if (oauthSecretFile !== undefined && oauthSecret !== undefined) {
      if (force && optionalLstat(oauthSecretFile)) {
        if (readPrivateFile(oauthSecretFile, 8192).toString('utf8').trim() !== oauthSecret)
          fail(
            'state directory already holds a different GitHub OAuth client secret; remove it to rotate',
          );
      } else
        written(changes, oauthSecretFile, writeAtomic(oauthSecretFile, oauthSecret, 0o600, false));
    }
    // One SQLite write transaction publishes everything else: the configuration is re-read here
    // (not before the network round trip), written, validated and the scope seeded under the same
    // BEGIN IMMEDIATE lock, so a failure leaves the prior bytes and no partial state behind.
    const { tenantId, seeded } = withStore(layout.dbPath, changes, (store) =>
      store.transaction(() => {
        const existing = force ? loadExistingConfig(layout.configPath) : undefined;
        const collaborationId =
          (existing && text(existing.collaborationId)) ||
          deriveId('factory-', verified.owner, verified.repository);
        const designReceiptId =
          (existing && text(record(list(existing.acceptedDesigns)?.[0])?.receiptId)) ||
          readBootstrap(layout.bootstrapPath)?.designReceiptId ||
          `bootstrap-design-${sha256(collaborationId).slice(0, 12)}`;
        const config: Record<string, unknown> = existing ? { ...existing } : {};
        config.collaborationId = collaborationId;
        config.keyId = text(config.keyId) ?? deriveId('replay-', collaborationId);
        config.replayKeyFile = layout.replayKeyPath;
        config.automationCredentialFile = layout.automationTokenPath;
        const priorGithub = record(existing?.github) ?? {};
        config.github = {
          ...(text(priorGithub.apiVersion) === undefined
            ? {}
            : { apiVersion: priorGithub.apiVersion }),
          baseUrl: api.href.replace(/\/$/, ''),
          appId,
          appSlug,
          privateKeyFile: layout.privateKeyPath,
          ...(typeof priorGithub.maxPages === 'number' ? { maxPages: priorGithub.maxPages } : {}),
          pipelineExtensions: true,
        };
        config.artifactOrigins = [
          ...new Set([...(list(existing?.artifactOrigins) ?? []), coordinatorUrl.origin]),
        ];
        if (webhookSecret !== undefined) {
          layout.webhookSecretPath = join(stateDir, FILES.webhookSecret);
          config.webhookSecretFile = layout.webhookSecretPath;
        }
        if (clientId !== undefined) {
          const prior = record(existing?.portal);
          const priorClientId = text(prior?.githubClientId);
          if (prior !== undefined && priorClientId !== undefined && priorClientId !== clientId)
            fail(conflictingPortalClient(priorClientId, clientId));
          // Start from the prior block so every policy and option (allow-lists, operator logins,
          // TTLs, secret and key references) is preserved verbatim; only explicitly supplied or
          // absent fields are set, so a forced re-init can never relax a restricted portal.
          const portal: Record<string, unknown> = { ...prior, githubClientId: clientId };
          portal.sessionSigningKeyFile = sessionKeyFile;
          if (oauthSecretFile !== undefined) portal.githubClientSecretFile = oauthSecretFile;
          if (options.portalGithubOAuthUrl !== undefined || prior?.githubOAuthBaseUrl === undefined)
            portal.githubOAuthBaseUrl = oauth.href.replace(/\/$/, '');
          if (options.githubApiUrl !== undefined || prior?.githubApiBaseUrl === undefined)
            portal.githubApiBaseUrl = api.href.replace(/\/$/, '');
          config.portal = portal;
        } else if (existing?.portal !== undefined) {
          config.portal = existing.portal;
        }
        // Existing credentials (including operator-added entries) are preserved verbatim and only
        // extended with the verified scope; each scope keeps its own repository mapping.
        if (config.credentials === undefined) config.credentials = [];
        extendCredentials(config, scopeId, repository, {
          automation: sha256(automationToken.toString('utf8').trim()),
          operator: sha256(operatorToken.toString('utf8').trim()),
        });
        if (config.acceptedDesigns === undefined) config.acceptedDesigns = [];
        authorizeDesign(config, designReceiptId, scopeId, collaborationId);
        written(
          changes,
          layout.configPath,
          writeAtomic(layout.configPath, JSON.stringify(config, null, 2) + '\n', 0o600, force),
        );
        validateConfigFile(layout.configPath);
        const metadata: BootstrapMetadata = {
          version: 1,
          coordinatorUrl: coordinatorUrl.origin,
          binaryBaseUrl: binaryBaseUrl.href,
          designReceiptId,
        };
        written(
          changes,
          layout.bootstrapPath,
          writeAtomic(layout.bootstrapPath, JSON.stringify(metadata, null, 2) + '\n', 0o600, force),
        );
        const tenant = `shared:${collaborationId}`;
        return {
          tenantId: tenant,
          seeded: seedScopeIn(store, tenant, { appId, verified, label, designReceiptId }),
        };
      }),
    );
    const env = [
      'POSTBOX_LISTENER_PROFILE=shared',
      'AUTH_MODE=multi',
      `SHARED_CONFIG_FILE=${shellQuote(layout.configPath)}`,
      `POSTBOX_DB=${shellQuote(layout.dbPath)}`,
      `POSTBOX_POOL_COORDINATOR_URL=${shellQuote(coordinatorUrl.origin)}`,
      `POSTBOX_POOL_BINARY_BASE_URL=${shellQuote(binaryBaseUrl.href)}`,
    ];
    return {
      layout,
      scope: summarize(seeded.scope),
      tenantId,
      created: changes.created,
      binaryBaseUrl: binaryBaseUrl.href,
      startCommand: `${env.join(' ')} node --import tsx src/cli/pool-coordinator.ts`,
      inviteCommand: `POSTBOX_OPERATOR_CREDENTIAL_FILE=${shellQuote(layout.operatorTokenPath)} postbox invite create --repo ${verified.owner}/${verified.repository} --roles pm,dev,reviewer,qa --coordinator ${shellQuote(coordinatorUrl.origin)}`,
    };
  } catch (error) {
    rollback(changes, error);
  }
}

function parseConfig(bytes: Buffer, path: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return fail(`${path} is not valid JSON`);
  }
  return record(value) ?? fail(`${path} is not a configuration object`);
}
/** The bootstrap design receipt, from bootstrap.json or the first seeded scope. */
function bootstrapDesignReceiptId(
  layout: FactoryBootstrapLayout,
  tenantId: string,
  store: Store,
): string {
  const metadata = readBootstrap(layout.bootstrapPath);
  if (metadata) return metadata.designReceiptId;
  return (
    store.listSharedScopes(tenantId)[0]?.acceptedDesignReceiptId ??
    fail('cannot determine the bootstrap design receipt; run coordinator init --force')
  );
}

/** Register another repository with an initialized coordinator without touching existing scopes or keys. */
export async function addCoordinatorRepo(
  options: CoordinatorRepoAddOptions,
): Promise<CoordinatorRepoAddResult> {
  const stateDir = openStateDirectory(options.stateDir, false);
  const layout = layoutFor(stateDir);
  // The snapshot only supplies the App credentials for verification; the configuration itself is
  // re-read under the publication transaction below so a concurrent repo add can never be lost.
  const snapshot = parseConfig(
    guard(`cannot read ${layout.configPath}`, () => readPrivateFile(layout.configPath, 256 * 1024)),
    layout.configPath,
  );
  validateConfigFile(layout.configPath);
  const github = record(snapshot.github);
  const appId = validateAppId(github?.appId);
  const appSlug = validateAppSlug(github?.appSlug);
  const baseUrl = text(github?.baseUrl) ?? fail('coordinator.json github.baseUrl is missing');
  const { key } = loadAppKey(
    text(github?.privateKeyFile) ?? fail('coordinator.json github.privateKeyFile is missing'),
  );
  const target = parseRepository(options.repo);
  const label = validateLabel(options.label ?? DEFAULT_LABEL, '--label');
  // The App installation is verified before anything is written.
  const verified = await verifyGitHubRepository(
    { apiBaseUrl: endpoint(baseUrl, 'github.baseUrl'), appId, appSlug, key },
    target,
  );
  const scopeId = `${verified.owner}/${verified.repository}`;
  const repository: RepositoryRef = {
    installationId: verified.installationId,
    repositoryId: verified.repositoryId,
  };
  const changes = journal();
  let updated = false;
  let tenantId = '';
  try {
    const seeded = withStore(layout.dbPath, changes, (store) =>
      store.transaction(() => {
        // BEGIN IMMEDIATE serializes concurrent repo additions: the fresh configuration is
        // mutated, published and validated and the scope seeded under the same write lock; any
        // failure restores the previous bytes and the transaction rolls back.
        const config = parseConfig(
          readPrivateFile(layout.configPath, 256 * 1024),
          layout.configPath,
        );
        const current = record(config.github);
        if (current?.appId !== appId || current.appSlug !== appSlug)
          fail('coordinator.json changed during verification; re-run');
        const collaborationId =
          text(config.collaborationId) ?? fail('coordinator.json collaborationId is missing');
        tenantId = `shared:${collaborationId}`;
        const designReceiptId = bootstrapDesignReceiptId(layout, tenantId, store);
        // Both mutations always run; the design registry must authorize the new scope even when
        // the credentials already cover it.
        const credentialsExtended = extendCredentials(config, scopeId, repository);
        const designAuthorized = authorizeDesign(config, designReceiptId, scopeId, undefined);
        updated = credentialsExtended || designAuthorized;
        if (updated) {
          written(
            changes,
            layout.configPath,
            writeAtomic(layout.configPath, JSON.stringify(config, null, 2) + '\n', 0o600, true),
          );
          validateConfigFile(layout.configPath);
        }
        return seedScopeIn(store, tenantId, { appId, verified, label, designReceiptId });
      }),
    );
    return {
      layout,
      scope: summarize(seeded.scope),
      tenantId,
      created: seeded.created || updated,
    };
  } catch (error) {
    rollback(changes, error);
  }
}

/** Configured scopes from the coordinator's SQLite store; never includes credentials or tokens. */
export function listCoordinatorRepos(options: { stateDir: string }): CoordinatorRepoList {
  const stateDir = openStateDirectory(options.stateDir, false);
  const layout = layoutFor(stateDir);
  const config = parseConfig(
    guard(`cannot read ${layout.configPath}`, () => readPrivateFile(layout.configPath, 256 * 1024)),
    layout.configPath,
  );
  const tenantId = `shared:${text(config.collaborationId) ?? fail('coordinator.json collaborationId is missing')}`;
  if (!optionalLstat(layout.dbPath))
    fail(`database missing: ${layout.dbPath}; run coordinator init first`);
  return withStore(layout.dbPath, journal(), (store) => ({
    tenantId,
    scopes: store
      .listSharedScopes(tenantId)
      .map(summarize)
      .sort((a, b) => a.scopeId.localeCompare(b.scopeId)),
  }));
}

function unitDirectory(input: unknown): string {
  const resolved = absolutePath(input, '--unit-dir');
  const stat = optionalLstat(resolved);
  if (!stat) fail(`unit directory does not exist: ${resolved}`);
  if (stat.isSymbolicLink()) fail(`unit directory must not be a symlink: ${resolved}`);
  if (!stat.isDirectory()) fail(`unit directory must be a directory: ${resolved}`);
  return guard(`cannot resolve ${resolved}`, () => realpathSync(resolved));
}
const validateUser = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$/.test(value))
    throw new CoordinatorUsageError('--user must be a systemd user name');
  return value;
};
const validateExecStart = (value: unknown): string => {
  // Arguments are expected (spaces allowed); control characters and systemd "%" specifiers are
  // not, so the unit can never gain an unintended expansion.
  if (
    typeof value !== 'string' ||
    !/^\//.test(value) ||
    /[^\x20-\x7e]/.test(value) ||
    value.includes('%')
  )
    throw new CoordinatorUsageError(
      '--exec-start must be one line starting with an absolute path, without control characters or % specifiers',
    );
  return value;
};
function renderEnvironment(
  layout: FactoryBootstrapLayout,
  coordinatorUrl: URL,
  binaryBaseUrl: URL,
): string {
  return [
    '# Generated by `postbox coordinator service install`: paths and public URLs only.',
    '# Secrets stay in 0600 files referenced by SHARED_CONFIG_FILE; never inline tokens here.',
    'POSTBOX_LISTENER_PROFILE=shared',
    'AUTH_MODE=multi',
    `SHARED_CONFIG_FILE=${layout.configPath}`,
    `POSTBOX_DB=${layout.dbPath}`,
    `POSTBOX_POOL_COORDINATOR_URL=${coordinatorUrl.origin}`,
    `POSTBOX_POOL_BINARY_BASE_URL=${binaryBaseUrl.href}`,
    '',
  ].join('\n');
}
function renderUnit(
  envPath: string,
  execStart: string,
  user: string | undefined,
  defaultExec: boolean,
): string {
  return [
    '[Unit]',
    'Description=Postbox Software Factory coordinator',
    'Wants=network-online.target',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'UMask=0077',
    'NoNewPrivileges=true',
    'Restart=on-failure',
    'RestartSec=5s',
    '# SHARED_CONFIG_FILE and POSTBOX_DB (paths only) come from this owner-only environment file.',
    `EnvironmentFile=${envPath}`,
    `ExecStart=${execStart}`,
    ...(user === undefined ? [] : [`User=${user}`]),
    ...(defaultExec ? [`WorkingDirectory=${DEFAULT_INSTALL_ROOT}`] : []),
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}
/** Every secret the state directory holds, in the textual forms a leak could take. */
function collectSecrets(layout: FactoryBootstrapLayout): string[] {
  const secrets: string[] = [];
  const paths = [
    layout.automationTokenPath,
    layout.operatorTokenPath,
    layout.replayKeyPath,
    layout.vaultKeyPath,
    join(layout.stateDir, FILES.sessionKey),
    join(layout.stateDir, FILES.oauthSecret),
    join(layout.stateDir, FILES.webhookSecret),
  ];
  for (const path of paths) {
    if (!optionalLstat(path)) continue;
    const bytes = readPrivateFile(path, 8192);
    const value = bytes.toString('utf8').trim();
    if (value.length >= 8) secrets.push(value);
    if (bytes.length <= 64)
      secrets.push(bytes.toString('hex'), bytes.toString('base64'), bytes.toString('base64url'));
  }
  if (optionalLstat(layout.privateKeyPath))
    for (const line of readPrivateFile(layout.privateKeyPath, 32 * 1024)
      .toString('utf8')
      .split(/\r?\n/))
      if (line.trim().length >= 16) secrets.push(line.trim());
  return secrets;
}
function assertNoSecrets(textValue: string, secrets: string[]): void {
  if (secrets.some((secret) => textValue.includes(secret)))
    fail('refusing to emit a unit or environment file that contains secret material');
}

const conflictingPortalClient = (priorClientId: string, clientId: string): string =>
  `coordinator.json already configures the Factory Web Portal for GitHub OAuth client ${priorClientId}; refusing to replace it with ${clientId} (edit coordinator.json explicitly to rotate the client)`;
/** Every file the coordinator manages: the state directory defaults (minus the environment file
 * itself), the SQLite sidecars, and any key or secret path configured in coordinator.json. */
function managedDestinations(layout: FactoryBootstrapLayout): string[] {
  const managed = new Set<string>();
  for (const name of Object.values(FILES))
    if (name !== FILES.environment) managed.add(join(layout.stateDir, name));
  managed.add(`${layout.dbPath}-wal`);
  managed.add(`${layout.dbPath}-shm`);
  const config = loadExistingConfig(layout.configPath);
  const github = record(config?.github);
  const portal = record(config?.portal);
  for (const path of [
    config?.replayKeyFile,
    config?.automationCredentialFile,
    config?.webhookSecretFile,
    github?.privateKeyFile,
    portal?.sessionSigningKeyFile,
    portal?.githubClientSecretFile,
  ])
    if (typeof path === 'string' && path) managed.add(resolve(path));
  return [...managed].map((path) => resolve(path));
}
/** `--env-file` is written (0600) and so is the unit (0644): either landing on a managed
 * coordinator file, or on each other, would silently clobber it. */
function assertEnvFileIsDistinct(
  envPath: string,
  layout: FactoryBootstrapLayout,
  unitPath: string | undefined,
): void {
  const protectedPaths = managedDestinations(layout);
  if (unitPath !== undefined) protectedPaths.push(resolve(unitPath));
  const target = resolve(envPath);
  if (protectedPaths.includes(target))
    fail(
      `--env-file must not overwrite a managed coordinator file or the unit destination: ${target}`,
    );
}

/** Emit a hardened systemd unit and a secret-free 0600 environment file. */
export function installCoordinatorService(
  options: CoordinatorServiceOptions,
): CoordinatorServiceResult {
  const dryRun = options.dryRun === true;
  if (!dryRun && options.unitDir === undefined)
    throw new CoordinatorUsageError('pass --dry-run to preview or --unit-dir to write the unit');
  const stateDir = openStateDirectory(options.stateDir, false);
  const layout = layoutFor(stateDir);
  if (!optionalLstat(layout.configPath))
    fail('state directory is not initialized; run coordinator init first');
  const bootstrap = readBootstrap(layout.bootstrapPath);
  const coordinatorUrl = coordinatorOrigin(
    options.coordinatorUrl ??
      bootstrap?.coordinatorUrl ??
      fail('coordinator URL unknown; pass --coordinator-url or run coordinator init first'),
    '--coordinator-url',
  );
  const binaryBaseUrl = endpoint(
    options.binaryBaseUrl ?? bootstrap?.binaryBaseUrl ?? DEFAULT_BINARY_BASE_URL,
    '--binary-base-url',
  );
  const envPath = absolutePath(options.envFile ?? join(stateDir, FILES.environment), '--env-file');
  const user = options.user === undefined ? undefined : validateUser(options.user);
  const customExec =
    options.execStart === undefined ? undefined : validateExecStart(options.execStart);
  const unitDir = options.unitDir === undefined ? undefined : unitDirectory(options.unitDir);
  const unitPath = unitDir === undefined ? undefined : join(unitDir, UNIT_NAME);
  // Checked in dry-run and write mode alike, before anything is written.
  assertEnvFileIsDistinct(envPath, layout, unitPath);
  const environment = renderEnvironment(layout, coordinatorUrl, binaryBaseUrl);
  const unit = renderUnit(
    envPath,
    customExec ?? DEFAULT_EXEC_START,
    user,
    customExec === undefined,
  );
  assertNoSecrets(`${unit}\n${environment}`, collectSecrets(layout));
  if (dryRun)
    return {
      dryRun: true,
      unit,
      environment,
      envPath,
      ...(unitPath === undefined ? {} : { unitPath }),
    };
  writeAtomic(envPath, environment, 0o600, true);
  if (unitPath !== undefined) writeAtomic(unitPath, unit, 0o644, true);
  return {
    dryRun: false,
    unit,
    environment,
    envPath,
    ...(unitPath === undefined ? {} : { unitPath }),
  };
}

const USAGE = `Usage
  postbox coordinator init --state-dir DIR --coordinator-url URL --repo OWNER/REPO \\
                           --github-app-id ID --github-app-slug SLUG --github-private-key PEM \\
                           [--eligible-label postbox] [--binary-base-url URL] [--github-api-url URL] \\
                           [--portal-github-client-id ID [--portal-github-client-secret-file FILE] \\
                           [--portal-github-oauth-url URL]] [--webhook-secret-file FILE] [--force]
  postbox coordinator repo add --state-dir DIR --repo OWNER/REPO [--label postbox]
  postbox coordinator repo list --state-dir DIR [--json]
  postbox coordinator service install --state-dir DIR (--dry-run | --unit-dir DIR) \\
                           [--coordinator-url URL] [--binary-base-url URL] [--env-file FILE] \\
                           [--user NAME] [--exec-start CMD]
`;

type Io = { stdout: Writable; stderr: Writable };
type Values = Record<string, string | boolean | undefined>;
const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
function parse(argv: string[], options: Record<string, typeof string | typeof boolean>): Values {
  try {
    return parseArgs({ args: argv, options, strict: true, allowPositionals: false })
      .values as Values;
  } catch (error) {
    throw new CoordinatorUsageError(
      error instanceof Error ? error.message.replaceAll('Option ', '--') : 'invalid arguments',
    );
  }
}
function required(values: Values, key: string): string {
  const value = values[key];
  if (typeof value !== 'string' || !value) throw new CoordinatorUsageError(`--${key} is required`);
  return value;
}
const optional = (values: Values, key: string): string | undefined => {
  const value = values[key];
  return typeof value === 'string' && value ? value : undefined;
};
const flag = (values: Values, key: string): boolean => values[key] === true;

async function initCli(argv: string[], io: Io): Promise<number> {
  const values = parse(argv, {
    'state-dir': string,
    'coordinator-url': string,
    repo: string,
    'github-app-id': string,
    'github-app-slug': string,
    'github-private-key': string,
    'eligible-label': string,
    'binary-base-url': string,
    'portal-github-client-id': string,
    'portal-github-client-secret-file': string,
    'webhook-secret-file': string,
    'github-api-url': string,
    'portal-github-oauth-url': string,
    force: boolean,
  });
  if (
    optional(values, 'portal-github-client-secret-file') !== undefined &&
    !values['portal-github-client-id']
  )
    throw new CoordinatorUsageError(
      '--portal-github-client-secret-file requires --portal-github-client-id',
    );
  const result = await initCoordinator({
    stateDir: required(values, 'state-dir'),
    coordinatorUrl: required(values, 'coordinator-url'),
    repo: required(values, 'repo'),
    githubAppId: required(values, 'github-app-id'),
    githubAppSlug: required(values, 'github-app-slug'),
    githubPrivateKey: required(values, 'github-private-key'),
    eligibleLabel: optional(values, 'eligible-label'),
    binaryBaseUrl: optional(values, 'binary-base-url'),
    portalGithubClientId: optional(values, 'portal-github-client-id'),
    portalGithubClientSecretFile: optional(values, 'portal-github-client-secret-file'),
    webhookSecretFile: optional(values, 'webhook-secret-file'),
    githubApiUrl: optional(values, 'github-api-url'),
    portalGithubOAuthUrl: optional(values, 'portal-github-oauth-url'),
    force: flag(values, 'force'),
  });
  const { layout, scope } = result;
  const secrets = result.created
    .filter(
      (path) =>
        path !== layout.configPath &&
        path !== layout.bootstrapPath &&
        !path.startsWith(layout.dbPath),
    )
    .map((path) => path.slice(layout.stateDir.length + 1))
    .join(' ');
  io.stdout.write(
    [
      'Postbox coordinator initialized.',
      `  state directory : ${layout.stateDir} (0700)`,
      `  configuration   : ${layout.configPath} (0600)`,
      `  database        : ${layout.dbPath}`,
      `  secrets         : ${secrets} (0600; contents are never printed)`,
      `  scope           : ${scope.owner}/${scope.repository} — installation ${scope.installationId}, repository ${scope.repositoryId}, label "${scope.eligibleLabel}"`,
      `  tenant          : ${result.tenantId}`,
      '',
      'Start the coordinator:',
      `  ${result.startCommand}`,
      '',
      'Invite the first specialist:',
      `  ${result.inviteCommand}`,
      '',
    ].join('\n'),
  );
  return 0;
}

async function repoAddCli(argv: string[], io: Io): Promise<number> {
  const values = parse(argv, { 'state-dir': string, repo: string, label: string });
  const result = await addCoordinatorRepo({
    stateDir: required(values, 'state-dir'),
    repo: required(values, 'repo'),
    label: optional(values, 'label'),
  });
  const { layout, scope } = result;
  io.stdout.write(
    result.created
      ? [
          `Registered ${scope.owner}/${scope.repository} — installation ${scope.installationId}, repository ${scope.repositoryId}, label "${scope.eligibleLabel}".`,
          `  configuration : ${layout.configPath} (automation and operator credentials extended)`,
          `  database      : ${layout.dbPath} (scope inserted)`,
          'The running coordinator reloads coordinator.json automatically; no restart is needed.',
          '',
        ].join('\n')
      : [
          `${scope.owner}/${scope.repository} is already registered; the App installation was verified and nothing changed.`,
          '',
        ].join('\n'),
  );
  return 0;
}

function repoListCli(argv: string[], io: Io): number {
  const values = parse(argv, { 'state-dir': string, json: boolean });
  const result = listCoordinatorRepos({ stateDir: required(values, 'state-dir') });
  if (flag(values, 'json')) {
    io.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return 0;
  }
  const rows = result.scopes.map((scope) => [
    scope.scopeId,
    scope.installationId,
    scope.repositoryId,
    scope.eligibleLabel,
    scope.enabled ? 'yes' : 'no',
    String(scope.allowedPoolIds.length),
    String(scope.revision),
  ]);
  const widths = [0, 1, 2, 3, 4, 5, 6].map((index) =>
    Math.max(
      ['SCOPE', 'INSTALLATION', 'REPOSITORY', 'LABEL', 'ENABLED', 'POOLS', 'REVISION'][index]!
        .length,
      ...rows.map((row) => row[index]!.length),
    ),
  );
  const line = (cells: string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index]!)).join('  ');
  io.stdout.write(
    [
      line(['SCOPE', 'INSTALLATION', 'REPOSITORY', 'LABEL', 'ENABLED', 'POOLS', 'REVISION']),
      ...rows.map(line),
      '',
    ].join('\n'),
  );
  return 0;
}

function serviceCli(argv: string[], io: Io): number {
  const values = parse(argv, {
    'state-dir': string,
    'dry-run': boolean,
    'unit-dir': string,
    'coordinator-url': string,
    'binary-base-url': string,
    'env-file': string,
    user: string,
    'exec-start': string,
  });
  const result = installCoordinatorService({
    stateDir: required(values, 'state-dir'),
    dryRun: flag(values, 'dry-run'),
    unitDir: optional(values, 'unit-dir'),
    coordinatorUrl: optional(values, 'coordinator-url'),
    binaryBaseUrl: optional(values, 'binary-base-url'),
    envFile: optional(values, 'env-file'),
    user: optional(values, 'user'),
    execStart: optional(values, 'exec-start'),
  });
  if (result.dryRun) {
    io.stdout.write(
      [
        `Dry run: nothing written. Environment file would be ${result.envPath} (0600).`,
        result.environment,
        `Unit ${result.unitPath ?? 'postbox-coordinator.service'}:`,
        result.unit,
        '',
      ].join('\n'),
    );
    return 0;
  }
  io.stdout.write(
    [
      `Environment file written: ${result.envPath} (0600, no secrets)`,
      ...(result.unitPath === undefined ? [] : [`Unit written: ${result.unitPath}`]),
      'Enable with: systemctl enable --now postbox-coordinator',
      '',
    ].join('\n'),
  );
  return 0;
}

/** True for the subcommands this module owns (optionally behind a leading `coordinator` word). */
export function isCoordinatorInitCommand(argv: readonly string[]): boolean {
  const command = argv[0] === 'coordinator' ? argv[1] : argv[0];
  return command === 'init' || command === 'repo' || command === 'service';
}

/** CLI entrypoint: 0 on success, 1 on failure, 2 on usage errors. Prints paths only, never secrets. */
export async function runCoordinatorCli(
  argv: readonly string[],
  options: { stdout?: Writable; stderr?: Writable } = {},
): Promise<number> {
  const io: Io = {
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
  };
  const args = argv[0] === 'coordinator' ? argv.slice(1) : [...argv];
  // Only `repo` and `service` take a subcommand; `init` options start immediately.
  const [command, ...tail] = args;
  try {
    if (command === 'init') return await initCli(tail, io);
    if (command === 'repo' && tail[0] === 'add') return await repoAddCli(tail.slice(1), io);
    if (command === 'repo' && tail[0] === 'list') return repoListCli(tail.slice(1), io);
    if (command === 'service' && tail[0] === 'install') return serviceCli(tail.slice(1), io);
    if (command === 'help' || command === '--help' || command === '-h') {
      io.stdout.write(USAGE);
      return 0;
    }
    throw new CoordinatorUsageError(
      command === undefined ? 'a subcommand is required' : `unknown subcommand "${command}"`,
    );
  } catch (error) {
    if (error instanceof CoordinatorUsageError) {
      io.stderr.write(`postbox coordinator: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    if (error instanceof CoordinatorInitError) {
      io.stderr.write(`postbox coordinator: ${error.message}\n`);
      return 1;
    }
    io.stderr.write(
      `postbox coordinator: unexpected failure (${error instanceof Error ? error.name : 'error'})\n`,
    );
    return 1;
  }
}
