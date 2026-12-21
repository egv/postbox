import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Value } from '@sinclair/typebox/value';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  maxRunCharterBytes,
  poolInviteContract,
  type PoolArtifactUploadInput,
  type PoolGitStateInput,
  type PoolGitStateResult,
  type PoolPublicationInput,
  type PoolPublicationResult,
  type PoolRunCharterResult,
} from '../contracts/runner-pool';
import { sharedCatalog, sharedSchemaDefinitions } from '../contracts/shared-schema';
import { canonicalCrewPayload } from '../store/store';
import { sharedInitialPlan } from '../domain/taskgraph';
import type {
  CanonicalSharedRole,
  SharedArtifact,
  SharedBlocker,
  SharedCheck,
  SharedDesignAuthorization,
  SharedRole,
  SharedPlanTask,
  SharedVerificationReadinessOffer,
} from '../domain/shared';
import type { ProviderDriverId, SlotProgressPulse, WaitReason } from '../domain/wave1-types';
import { isDeterministicQuotaFailure, type RoleModelCandidate } from '../domain/model-failover';
import {
  GitGuardError,
  runGit,
  validSha,
  verifyReviewerTree,
  type GitAuthentication,
  type GitIntegrationResult,
} from './git-guards';
import { InvalidProviderOutcome } from './providers/runtime';
import type { ProviderDriver, ProviderTurnRequest, ProviderTurnResult } from './providers/types';
import {
  OvernightLifecycleController,
  type OvernightFailoverEvent,
  type OvernightLifecycleOptions,
  type OvernightPoll,
  type OvernightTurnOutcome,
} from './overnight-lifecycle';
import { QuotaRamGuard, type QuotaRamGuardOptions } from './quota-ram-guard';
import { SessionPolicy, verifyCharterPin, type SessionPolicyOptions } from './session-policy';
import { WorktreeSlotPool, validateWorktreeRemote, type WorktreeSlot } from './worktree-slots';
import {
  probeVerificationProfile,
  resolveCheckReadinessStatus,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ProfileProbeResult,
} from './verification-profiles';
import { WorkerCheckError, type WorkerChecks } from './worker-checks';
import { workerFailure } from '../domain/worker-failure';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const MAX_BYTES = 1024 * 1024;
const definitions = sharedSchemaDefinitions;
const routes: Record<string, string> = Object.fromEntries(
  sharedCatalog.map((tool) => [tool.name.replace('postbox_shared_', ''), tool.http.path]),
);
function poolOperation(operation: string) {
  if (operation === 'quota_release') return poolInviteContract.quotaRelease;
  if (operation === 'planning_authority') return poolInviteContract.planningAuthority;
  if (operation === 'git_state') return poolInviteContract.gitState;
  if (operation === 'run_charter') return poolInviteContract.runCharter;
  if (operation === 'pool_publication') return poolInviteContract.publication;
  return undefined;
}
function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function object(value: unknown): Record<string, unknown> {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value), 'invalid object');
  return value as Record<string, unknown>;
}
/** Private adapter inputs/results use the accepted schema rather than a looser parallel contract. */
function matches(schemaValue: unknown, value: unknown): boolean {
  const schema = object(schemaValue);
  if (typeof schema.$ref === 'string')
    return matches(definitions[schema.$ref.replace('#/$defs/', '')], value);
  if (schema.const !== undefined && schema.const !== value) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (
    schema.type === 'object' ||
    ((schema.properties || schema.required) &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value))
  ) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const fields = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, unknown>;
    if (
      Array.isArray(schema.required) &&
      schema.required.some((key) => typeof key !== 'string' || !(key in fields))
    )
      return false;
    if (
      schema.additionalProperties === false &&
      Object.keys(fields).some((key) => !(key in properties))
    )
      return false;
    for (const [key, child] of Object.entries(properties))
      if (key in fields && !matches(child, fields[key])) return false;
  }
  if (schema.type === 'array' || (schema.contains && Array.isArray(value))) {
    if (!Array.isArray(value)) return false;
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false;
    if (schema.uniqueItems && new Set(value.map(canonicalCrewPayload)).size !== value.length)
      return false;
    if (schema.items && value.some((item) => !matches(schema.items, item))) return false;
    if (schema.contains && !value.some((item) => matches(schema.contains, item))) return false;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return false;
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return false;
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) return false;
    if (schema.format === 'date-time' && !Number.isFinite(Date.parse(value))) return false;
    if (schema.format === 'uri') {
      try {
        new URL(value);
      } catch {
        return false;
      }
    }
  }
  if (schema.type === 'null' && value !== null) return false;
  if (schema.type === 'boolean' && typeof value !== 'boolean') return false;
  if (schema.type === 'integer' && !Number.isInteger(value)) return false;
  if (typeof schema.minimum === 'number' && (typeof value !== 'number' || value < schema.minimum))
    return false;
  if (typeof schema.maximum === 'number' && (typeof value !== 'number' || value > schema.maximum))
    return false;
  if (Array.isArray(schema.allOf) && !schema.allOf.every((child) => matches(child, value)))
    return false;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((child) => matches(child, value)))
    return false;
  if (
    Array.isArray(schema.oneOf) &&
    schema.oneOf.filter((child) => matches(child, value)).length !== 1
  )
    return false;
  if (schema.not && matches(schema.not, value)) return false;
  if (
    schema.if &&
    !matches(matches(schema.if, value) ? (schema.then ?? {}) : (schema.else ?? {}), value)
  )
    return false;
  return true;
}
function checked<T>(name: string, value: unknown): T {
  ensure(definitions[name] && matches(definitions[name], value), `invalid ${name}`);
  return value as T;
}
export interface RunnerProfile {
  role: CanonicalSharedRole;
  provider: string;
  transport: 'cli' | 'mcp';
  executable: string;
  args: string[];
  allowedEnvKeys: string[];
  toolName?: string;
}
export interface RunnerWorkspace {
  id: string;
  root: string;
  repositoryId: string;
  isolation: 'isolated' | 'exclusive';
}
export interface RunnerConfiguration {
  coordinatorUrl: string;
  credentialFile: string;
  scopeId: string;
  capabilities?: string[];
  hostId: string;
  agentId: string;
  maxConcurrent: number;
  workspaces: RunnerWorkspace[];
  profiles: RunnerProfile[];
  acceptedDesignReceiptId?: string;
  artifactOrigins: string[];
}
function safeUrl(value: string): URL {
  const url = new URL(value);
  ensure(
    !url.username && !url.password && !url.hash && !url.search,
    'URL credentials/query/fragment forbidden',
  );
  ensure(
    url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)),
    'non-loopback URL requires HTTPS',
  );
  return url;
}
export function validateRunnerConfiguration(value: unknown, turnkey = false): RunnerConfiguration {
  const schema = object(definitions.RunnerConfiguration);
  ensure(
    matches(turnkey ? { ...schema, allOf: undefined } : schema, value),
    'invalid RunnerConfiguration',
  );
  const config = structuredClone(value as RunnerConfiguration);
  config.capabilities = config.capabilities ?? [];
  safeUrl(config.coordinatorUrl);
  config.artifactOrigins = config.artifactOrigins.map((origin) => {
    const url = safeUrl(origin);
    ensure(url.pathname === '/', 'artifact origin must be an origin');
    return url.origin;
  });
  ensure(
    new Set(config.profiles.map((profile) => profile.role)).size === config.profiles.length,
    'duplicate profile roles',
  );
  ensure(
    new Set(config.workspaces.map((workspace) => workspace.id)).size === config.workspaces.length,
    'duplicate workspace IDs',
  );
  for (let i = 0; i < config.workspaces.length; i++)
    for (let j = i + 1; j < config.workspaces.length; j++) {
      const left = resolve(config.workspaces[i]!.root);
      const right = resolve(config.workspaces[j]!.root);
      ensure(
        !within(left, right) && !within(right, left),
        'workspace roots must not alias or overlap',
      );
    }
  ensure(isAbsolute(config.credentialFile), 'credential path must be absolute');
  for (const profile of config.profiles) {
    ensure(isAbsolute(profile.executable), 'executable path must be absolute');
    ensure(profile.transport !== 'mcp' || profile.toolName, 'MCP tool required');
    ensure(
      profile.allowedEnvKeys.every(
        (key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !/^(NODE_OPTIONS|POSTBOX_|BB_)/.test(key),
      ),
      'unsafe environment key',
    );
  }
  return structuredClone(config);
}
const within = (root: string, path: string) => path === root || path.startsWith(root + sep);
const protectedRoots = [join(homedir(), '.aws'), join(homedir(), '.ssh')];
async function canonicalRoot(root: string): Promise<string> {
  ensure(
    isAbsolute(root) && resolve(root) === root && root !== sep,
    'workspace must be a canonical absolute root',
  );
  ensure(
    !protectedRoots.some(
      (protectedRoot) => within(protectedRoot, root) || within(root, protectedRoot),
    ),
    'protected workspace root',
  );
  ensure(
    (await realpath(root)) === root && (await lstat(root)).isDirectory(),
    'workspace symlink/canonical root rejected',
  );
  return root;
}
async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await runGit(root, args);
  ensure(Buffer.byteLength(stdout) <= MAX_BYTES, 'Git response exceeds the runner limit');
  return stdout;
}
async function verifyWorkspace(workspace: RunnerWorkspace) {
  await canonicalRoot(workspace.root);
  ensure(
    (await git(workspace.root, ['rev-parse', '--show-toplevel'])).trim() === workspace.root,
    'workspace must be a repository root',
  );
  const gitDirectory = (await git(workspace.root, ['rev-parse', '--absolute-git-dir'])).trim();
  ensure(
    within(workspace.root, await realpath(gitDirectory)),
    'external repository metadata forbidden',
  );
  ensure(
    (await git(workspace.root, ['config', '--local', '--get', 'postbox.repositoryId'])).trim() ===
      workspace.repositoryId,
    'local repository identity mismatch',
  );
}
function sourcePath(path: string) {
  ensure(
    path.length > 0 &&
      path.length <= 1024 &&
      !isAbsolute(path) &&
      !path.includes('\\') &&
      !path.includes('\0') &&
      !path
        .split('/')
        .some(
          (part) =>
            !part ||
            part === '..' ||
            part === '.' ||
            part === '.git' ||
            part === '.aws' ||
            part === '.ssh' ||
            part.startsWith('.env'),
        ),
    'ungranted source path',
  );
}
export interface SourceManifest {
  repositoryId: string;
  baseRevision: string;
  files: Array<{ path: string; digest: string; mode: 'file' | 'executable' | 'deleted' }>;
}
async function diffChangedPaths(root: string, baseRevision: string): Promise<string[]> {
  return (
    await git(root, [
      'diff',
      '--no-ext-diff',
      '--no-renames',
      '--name-only',
      '-z',
      baseRevision,
      '--',
    ])
  )
    .split('\0')
    .filter(Boolean);
}
async function buildSourceManifestFiles(
  root: string,
  repositoryId: string,
  baseRevision: string,
  delta: string[],
): Promise<SourceManifest> {
  const files: SourceManifest['files'] = [];
  for (const path of delta) {
    sourcePath(path);
    const full = join(root, path);
    try {
      const info = await lstat(full);
      ensure(
        info.isFile() && (await realpath(full)) === full,
        'source symlink/special file rejected',
      );
      ensure(info.size <= MAX_BYTES, 'source file too large');
      files.push({
        path,
        digest: digest(await readFile(full)),
        mode: info.mode & 0o111 ? 'executable' : 'file',
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
        files.push({ path, digest: digest(''), mode: 'deleted' });
      else throw error;
    }
  }
  return checked<SourceManifest>('SourceManifest', { repositoryId, baseRevision, files });
}
export async function collectSourceManifest(
  root: string,
  repositoryId: string,
  baseRevision: string,
  paths: string[],
): Promise<SourceManifest> {
  await canonicalRoot(root);
  ensure(/^[a-f0-9]{40,64}$/.test(baseRevision), 'invalid base revision');
  paths.forEach(sourcePath);
  ensure(
    new Set(paths).size === paths.length && paths.length > 0 && paths.length <= 10000,
    'invalid path grants',
  );
  const changed = await diffChangedPaths(root, baseRevision);
  const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z']))
    .split('\0')
    .filter(Boolean);
  const delta = [...new Set([...changed, ...untracked])].sort();
  ensure(
    canonicalCrewPayload([...paths].sort()) === canonicalCrewPayload(delta),
    'unlisted source delta or ungranted path',
  );
  return buildSourceManifestFiles(root, repositoryId, baseRevision, delta);
}
async function collectLegacyRenameManifest(
  root: string,
  repositoryId: string,
  baseRevision: string,
  reviewedSha: string,
  paths: string[],
): Promise<SourceManifest> {
  await canonicalRoot(root);
  ensure(
    /^[a-f0-9]{40,64}$/.test(baseRevision) && /^[a-f0-9]{40,64}$/.test(reviewedSha),
    'invalid commit revision',
  );
  paths.forEach(sourcePath);
  ensure(
    new Set(paths).size === paths.length && paths.length > 0 && paths.length <= 10000,
    'invalid path grants',
  );
  ensure(
    (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim() === reviewedSha,
    'reviewed HEAD mismatch',
  );
  ensure(
    (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])) === '',
    'legacy rename verification requires a clean worktree',
  );
  const legacyPaths = (
    await git(root, [
      'diff',
      '--no-ext-diff',
      '--find-renames',
      '--name-only',
      '-z',
      baseRevision,
      reviewedSha,
      '--',
    ])
  )
    .split('\0')
    .filter(Boolean);
  const delta = [...new Set(legacyPaths)].sort();
  ensure(
    canonicalCrewPayload([...paths].sort()) === canonicalCrewPayload(delta),
    'unlisted source delta or ungranted path',
  );
  return buildSourceManifestFiles(root, repositoryId, baseRevision, delta);
}
interface Session {
  sessionId: string;
  generation: number;
  scopeId: string;
  expiresAt: string;
  userId: string;
  poolId: string;
  hostId: string;
  agentId: string;
  status: string;
  roles: Array<SharedRole | 'qa'>;
  capabilities?: string[];
}
interface Invitation {
  messageId: string;
  correlationId: string;
  scopeId: string;
  runId: string;
  kind: string;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  sourceDigest?: string;
  reviewedIntegrationSha?: string;
  changeRequestId?: string;
  blocker?: SharedBlocker;
  assignmentId?: string;
  createdAt?: string;
}
interface Assignment {
  assignmentId: string;
  kind: 'planning' | 'work' | 'review' | 'qa';
  runId: string;
  scopeId?: string;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  memberId: string;
  sessionId: string;
  generation: number;
  workspaceId: string;
  leaseExpiresAt: string;
  token: string;
  leaseRevision: number;
  processInstanceId: string;
  progressSequence: number;
  renewBy: string;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  context: string;
  requiredChecks?: string[];
  artifacts: SharedArtifact[];
  sourceDigest?: string;
  reviewedIntegrationSha?: string;
  designAuthorization?: SharedDesignAuthorization;
}
type CorrectionCode = GitGuardError['code'] | 'INVALID_INITIAL_PLAN';
interface Job {
  change?: { requestId: string; affectedTaskIds: string[]; blocker: Record<string, unknown> };
  invitation: Invitation;
  assignment: Assignment;
  profile: RunnerProfile;
  workspace: RunnerWorkspace;
  child?: ChildProcessWithoutNullStreams;
  client?: Client;
  starting: boolean;
  live: boolean;
  waiting: boolean;
  fenced: boolean;
  done: boolean;
  acknowledged: boolean;
  renewSequence: number;
  progressDigest?: string;
  pending?: { operation: string; body: Record<string, unknown> };
  stagedReview?: { slot: WorktreeSlot; recorded: boolean; submitted: boolean };
  submitting?: Promise<void>;
  execution?: Promise<void>;
  cancellation?: Promise<void>;
  controller: AbortController;
  stopped?: () => void;
  outputDigest?: string;
  pulse?: SlotProgressPulse;
  guardRetry?: { code: CorrectionCode; slot?: WorktreeSlot };
  planCorrectionUsed?: boolean;
  emptyDeliveryCorrectionUsed?: boolean;
  restored?: boolean;
  admissionDeferred?: boolean;
  commitSha?: string;
  reviewedSha?: string;
}

type PendingPublication = Extract<
  PoolPublicationResult,
  { publications: unknown }
>['publications'][number];
type PublicationTarget = Omit<PendingPublication, 'artifacts'>;

function samePublication(left: PublicationTarget, right: PublicationTarget): boolean {
  return (
    left.runId === right.runId &&
    left.taskId === right.taskId &&
    left.attempt === right.attempt &&
    left.sourceDigest === right.sourceDigest &&
    left.baseSha === right.baseSha &&
    left.reviewedSha === right.reviewedSha
  );
}

export interface TurnkeyPublication {
  runId: string;
  taskId: string;
  attempt: number;
  reviewedSha: string;
  manifest: string;
  evidence: string;
  files: ReadonlyMap<string, Buffer>;
}

export interface TurnkeyProviderDriver extends ProviderDriver {
  executeTurn(
    turn: ProviderTurnRequest & Pick<RoleModelCandidate, 'model' | 'reasoningLevel'>,
  ): Promise<ProviderTurnResult>;
}

export interface TurnkeyRunnerOptions {
  driver: TurnkeyProviderDriver;
  workerChecks?: WorkerChecks;
  rescueSha?: string;
  fallbackDrivers?: Readonly<Partial<Record<ProviderDriverId, TurnkeyProviderDriver>>>;
  roleModels?: Readonly<
    Partial<
      Record<
        CanonicalSharedRole,
        RoleModelCandidate & { fallbacks?: readonly RoleModelCandidate[] }
      >
    >
  >;
  postboxHome: string;
  repoScope: string;
  remoteUrl: string;
  baseBranch?: string;
  gitAuthentication?: GitAuthentication;
  quota?: QuotaRamGuardOptions;
  sessions?: SessionPolicyOptions;
  loadCharter?: (
    runId: string,
  ) => Promise<{ charterSha256: string; renderedMarkdown: string } | null>;
  resolvePlanningReceipt?: (runId: string) => Promise<string | undefined>;
  /** Publish content to a coordinator-granted origin. Source file URLs are relative to the manifest. */
  publishArtifacts?: (
    result: TurnkeyPublication,
    authority: Omit<PoolArtifactUploadInput, 'manifest' | 'evidence' | 'files'>,
  ) => Promise<{ sourceUri: string; evidenceUri: string }>;
}

export interface RunnerVerificationReadinessOptions {
  catalog: ReadonlyMap<string, ApprovedProfileManifest>;
  registry: ApprovedProbeHandlerRegistry;
  ttlMs?: number;
  scratchBaseDir?: string;
  checkoutRoots?: readonly string[];
  now?: () => Date;
}

export interface RunnerOptions {
  now?: () => number;
  mcpClient?: Client;
  onEvent?: (event: Readonly<Record<string, unknown>>) => void;
  turnkey?: TurnkeyRunnerOptions;
  overnight?: OvernightLifecycleOptions;
  verificationReadiness?: RunnerVerificationReadinessOptions;
}
class CoordinatorError extends Error {
  constructor(readonly code: string) {
    super(`coordinator ${code}`);
  }
}
/** Uses our already-spawned minimal-environment process: SDK stdio transport adds inherited env. */
class ChildTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private buffer = new ReadBuffer();
  constructor(private child: ChildProcessWithoutNullStreams) {}
  async start() {
    this.child.stdout.on('data', (chunk: Buffer) => {
      try {
        this.buffer.append(chunk);
        let message: JSONRPCMessage | null;
        while ((message = this.buffer.readMessage()) !== null) this.onmessage?.(message);
      } catch {
        this.onerror?.(new Error('invalid provider MCP output'));
        this.child.kill('SIGTERM');
      }
    });
    this.child.on('close', () => this.onclose?.());
    this.child.on('error', () => this.onerror?.(new Error('provider MCP process failure')));
  }
  async send(message: JSONRPCMessage) {
    await new Promise<void>((resolve, reject) =>
      this.child.stdin.write(serializeMessage(message), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGTERM');
  }
}
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_RECOVERING_HEARTBEAT_INTERVAL_MS = 19_000;

export class SharedRunner {
  readonly config: RunnerConfiguration;
  readonly events: Array<Record<string, unknown>> = [];
  private bearer = '';
  private session?: Session;
  private bootId = randomUUID();
  private stopped = false;
  private shutdown = new AbortController();
  private stopping?: Promise<void>;
  private initialized = false;
  private heartbeatAt = 0;
  private slotWaitReason?: WaitReason;
  private jobs = new Map<string, Job>();
  private claimRequests = new Map<
    string,
    { body: Record<string, unknown>; profile: RunnerProfile; unresolved?: boolean }
  >();
  private seen = new Set<string>();
  private now: () => number;
  private stepping?: Promise<void>;
  private readonly pool?: WorktreeSlotPool;
  private readonly quota?: QuotaRamGuard;
  private readonly turnkeyDrivers = new Map<string, TurnkeyProviderDriver>();
  private readonly sessions?: SessionPolicy;
  private readonly overnight?: OvernightLifecycleController;
  private readonly overnightOutcomes: OvernightTurnOutcome[] = [];
  private readonly overnightFailovers: OvernightFailoverEvent[] = [];
  private overnightReady = false;
  private overnightDrained = false;
  private manuallyPaused = false;
  private probeSeq = 0;
  private readinessProbeEpoch = 0;
  private readinessSnapshotVersion = 0;
  private readinessDirty = false;
  private lastTurnFailed = false;
  private readinessWakePending = false;
  private readinessWakeWaiters = new Set<() => void>();
  private readinessReprobeAfterMs = -Infinity;
  private readinessRejectionBackoffMs = 0;
  private lastReadinessSentAtMs = -Infinity;
  private lastSentReadinessOffers = new Map<string, SharedVerificationReadinessOffer>();
  private readinessInFlight = new Map<
    string,
    {
      epoch: number;
      sessionId: string;
      generation: number;
      probeStartMs: number;
      promise: Promise<void>;
    }
  >();
  private lastReadinessProbeAt = new Map<string, number>();
  private readinessNeedsReprobeChecks = new Set<string>();
  private readinessSnapshot?: {
    bootId: string;
    sessionId: string;
    generation: number;
    offers: SharedVerificationReadinessOffer[];
  };
  private pendingRegisterBody?: { bootId: string; body: Record<string, unknown> };
  private readonly readinessCatalog?: ReadonlyMap<string, ApprovedProfileManifest>;
  private lastReadinessStates = new Map<string, { status: 'ready' | 'unready'; reason: string }>();
  constructor(
    config: unknown,
    private options: RunnerOptions = {},
  ) {
    this.config = validateRunnerConfiguration(config, options.turnkey !== undefined);
    this.now = options.now ?? Date.now;
    if (options.verificationReadiness) {
      this.readinessCatalog = new Map(options.verificationReadiness.catalog);
      const eligible = this.eligibleReadinessEntries(this.readinessCatalog);
      ensure(
        eligible.length <= 32,
        'verification readiness eligible catalog exceeds transport limit of 32',
      );
    }
    if (options.overnight?.enabled)
      this.overnight = new OvernightLifecycleController({
        clock: { now: () => new Date(this.now()) },
        ...options.overnight,
      });
    if (options.turnkey) {
      const { postboxHome, driver, publishArtifacts, repoScope, remoteUrl } = options.turnkey;
      ensure(
        isAbsolute(postboxHome) && resolve(postboxHome) === postboxHome && postboxHome !== sep,
        'turnkey Postbox home must be a canonical absolute path',
      );
      ensure(
        !protectedRoots.some((root) => within(root, postboxHome) || within(postboxHome, root)),
        'protected Postbox home',
      );
      ensure(
        /^[a-z0-9][a-z0-9._-]{0,127}\/[a-z0-9][a-z0-9._-]{0,127}$/i.test(repoScope) &&
          !repoScope.includes('..'),
        'invalid turnkey repository scope',
      );
      validateWorktreeRemote(remoteUrl);
      ensure(
        this.config.profiles.every((profile) => profile.provider === driver.id),
        'turnkey session must use one provider',
      );
      ensure(
        Object.values(options.turnkey.roleModels ?? {}).every(
          (role) => role?.provider === undefined || role.provider === driver.id,
        ),
        'turnkey role primary must match the session provider',
      );
      for (const [provider, fallback] of Object.entries(options.turnkey.fallbackDrivers ?? {})) {
        ensure(!fallback || provider === fallback.id, 'fallback driver provider mismatch');
      }
      ensure(
        this.config.workspaces.every(({ isolation }) => isolation === 'isolated'),
        'turnkey workspaces must be isolated',
      );
      ensure(
        !this.config.profiles.some(({ role }) => role === 'worker') || publishArtifacts,
        'turnkey workers require a source and evidence publisher',
      );
      ensure(
        !within(join(postboxHome, 'worktrees'), this.config.credentialFile),
        'credential cannot be inside the worktree pool',
      );
      const clock = { now: () => new Date(this.now()) };
      const bbDriver = driver.id === 'bb' ? driver : options.turnkey.fallbackDrivers?.bb;
      this.pool = new WorktreeSlotPool({
        postboxHome,
        maxSlots: this.config.maxConcurrent,
        detectBbExecutable: bbDriver ? () => bbDriver.detect() : undefined,
        authentication: options.turnkey.gitAuthentication,
      });
      this.quota = new QuotaRamGuard({ ...options.turnkey.quota, clock });
      this.sessions = new SessionPolicy(
        { maxParallelWorkers: this.config.maxConcurrent, ...options.turnkey.sessions },
        clock,
      );
    }
  }
  setPaused(paused: boolean): void {
    this.manuallyPaused = paused;
    this.quota?.setManuallyPaused(paused);
    if (paused) this.observeOvernight('unavailable');
  }

  contributorStatus() {
    const provider = this.options.turnkey?.driver.id;
    const active = [...this.jobs.values()].filter((job) => !job.done && !job.fenced);
    return {
      registered: this.session !== undefined,
      busySlots: active.length,
      maxSlots: this.config.maxConcurrent,
      provider,
      quota: provider ? this.quota?.quota(provider) : null,
      waitReason: this.slotWaitReason,
      slots: active.map((job) => ({
        kind: job.assignment.kind,
        pulse: job.pulse,
        waitReason: job.guardRetry?.code,
      })),
    };
  }
  private event(event: string, details: Record<string, unknown> = {}) {
    const entry = { event, at: new Date(this.now()).toISOString(), ...details };
    this.events.push(entry);
    if (this.events.length > 2000) this.events.shift();
    this.options.onEvent?.(entry);
  }
  private envelope(operation: string, seed: string, correlationId = seed) {
    return {
      contractVersion: '1.0' as const,
      correlationId,
      requestId: digest(`${this.bootId}:${operation}:${seed}`),
    };
  }
  private identity(assignment: Assignment) {
    return {
      runId: assignment.runId,
      sessionId: assignment.sessionId,
      generation: assignment.generation,
      assignmentId: assignment.assignmentId,
      token: assignment.token,
      processInstanceId: assignment.processInstanceId,
    };
  }
  private async call(
    operation: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    ensure(!this.stopped, 'runner stopped');
    const pool = poolOperation(operation);
    // The opt-in coordinator enforces pool claim and review gates at its HTTP routes.
    const poolGated = this.options.turnkey && (operation === 'claim' || operation === 'review');
    // Retrying transport uncertainty uses exactly the same request envelope, never a new claim/result.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (this.options.mcpClient && !pool && !poolGated) {
          const response = await this.options.mcpClient.callTool(
            { name: `postbox_shared_${operation}`, arguments: body },
            undefined,
            { timeout: 10000, signal: this.shutdown.signal },
          );
          ensure(!this.stopped, 'runner stopped');
          const content = response.content as Array<{ type: string; text?: string }>;
          ensure(
            content.length === 1 && content[0]?.type === 'text' && content[0].text,
            'invalid coordinator MCP result',
          );
          const value = object(JSON.parse(content[0].text));
          if (response.isError) throw new CoordinatorError(this.errorCode(value));
          this.validateResponse(operation, value);
          return value;
        }
        const path = pool?.path ?? routes[operation];
        ensure(path, 'unknown coordinator operation');
        const response = await fetch(new URL(path, this.config.coordinatorUrl), {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([
            this.shutdown.signal,
            AbortSignal.timeout(operation === 'pool_publication' ? 30_000 : 10_000),
          ]),
          headers: { authorization: `Bearer ${this.bearer}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const text = await boundedText(response);
        ensure(!this.stopped, 'runner stopped');
        const value = object(JSON.parse(text));
        if (!response.ok) throw new CoordinatorError(this.errorCode(value));
        this.validateResponse(operation, value);
        return value;
      } catch (error) {
        if (this.stopped) throw new Error('runner stopped');
        // A rejection after a lost response does not establish that the earlier
        // claim failed. Overnight drain needs affirmative evidence of idle.
        if (attempt > 0 && operation === 'claim' && this.overnight)
          throw new Error('coordinator response unknown');
        if (error instanceof CoordinatorError || attempt === 1)
          throw error instanceof CoordinatorError
            ? error
            : new Error('coordinator response unknown');
      }
    }
    throw new Error('coordinator response unknown');
  }
  private errorCode(value: Record<string, unknown>): string {
    ensure(matches(definitions.Error, value), 'unknown or invalid coordinator error');
    const code = value.code;
    ensure(typeof code === 'string', 'invalid coordinator error code');
    return code;
  }
  private validateResponse(operation: string, value: unknown) {
    const pool = poolOperation(operation);
    if (pool) {
      ensure(Value.Check(pool.outputSchema, value), 'invalid pool response');
      return;
    }
    const tool = sharedCatalog.find((tool) => tool.name === `postbox_shared_${operation}`);
    ensure(tool && matches(tool.outputSchema, value), 'unknown or invalid coordinator response');
  }
  private async initialize() {
    if (this.initialized) return;
    const credential = await lstat(this.config.credentialFile);
    ensure(
      credential.isFile() &&
        !credential.isSymbolicLink() &&
        (credential.mode & 0o077) === 0 &&
        (!process.getuid || credential.uid === process.getuid()),
      'credential must be an owner-only regular file',
    );
    ensure(
      (await realpath(this.config.credentialFile)) === this.config.credentialFile &&
        credential.size <= 8192,
      'credential canonical path/size invalid',
    );
    this.bearer = (await readFile(this.config.credentialFile, 'utf8')).trim();
    ensure(this.bearer.length > 0 && !/\s/.test(this.bearer), 'invalid credential');
    const turnkey = this.options.turnkey;
    if (turnkey) {
      ensure(await turnkey.driver.detect(), 'turnkey provider executable unavailable');
      this.turnkeyDrivers.set(turnkey.driver.id, turnkey.driver);
      await Promise.all(
        Object.values(turnkey.fallbackDrivers ?? {}).map(async (driver) => {
          if (!driver || driver.id === turnkey.driver.id) return;
          const executable = await Promise.resolve()
            .then(() => driver.detect())
            .catch(() => null);
          if (executable) this.turnkeyDrivers.set(driver.id, driver);
        }),
      );
      this.initialized = true;
      return;
    }
    for (const workspace of this.config.workspaces) {
      ensure(
        !within(workspace.root, this.config.credentialFile),
        'credential cannot be inside shared workspace',
      );
      await verifyWorkspace(workspace);
    }
    for (const profile of this.config.profiles) {
      const executable = await realpath(profile.executable);
      ensure(
        (await stat(executable)).isFile() && (await stat(executable)).mode & 0o111,
        'provider executable invalid',
      );
      profile.executable = executable;
    }
    this.initialized = true;
  }
  private sanitizeReadinessReason(reason: unknown): string {
    return typeof reason === 'string' && /^[a-z0-9_.-]{1,64}$/.test(reason)
      ? reason
      : 'runtime_unavailable';
  }
  private readinessNow(): Date {
    return (this.options.verificationReadiness?.now ?? (() => new Date(this.now())))();
  }
  private invalidateReadiness(clearPendingRegister = false): void {
    this.readinessProbeEpoch += 1;
    this.readinessInFlight.clear();
    this.lastReadinessProbeAt.clear();
    this.readinessNeedsReprobeChecks.clear();
    this.readinessSnapshot = undefined;
    this.readinessDirty = false;
    this.readinessWakePending = false;
    if (this.readinessWakeWaiters.size > 0) {
      const waiters = [...this.readinessWakeWaiters];
      this.readinessWakeWaiters.clear();
      for (const resolve of waiters) resolve();
    }
    this.readinessRejectionBackoffMs = 0;
    this.readinessReprobeAfterMs = -Infinity;
    this.lastReadinessSentAtMs = -Infinity;
    this.lastSentReadinessOffers.clear();
    if (clearPendingRegister) this.pendingRegisterBody = undefined;
  }
  private eligibleReadinessEntries(
    catalog: ReadonlyMap<string, ApprovedProfileManifest>,
    sessionCaps?: ReadonlySet<string>,
  ): Array<[string, ApprovedProfileManifest]> {
    const configuredCaps = new Set(this.config.capabilities ?? []);
    const allowedCaps = new Set(
      [...configuredCaps].filter(
        (cap) => cap.toLowerCase() !== 'qa' && (!sessionCaps || sessionCaps.has(cap)),
      ),
    );
    return [...catalog.entries()]
      .filter(
        ([catalogKey, manifest]) =>
          catalogKey === manifest.checkId &&
          !manifest.requiredCapabilities.some((cap) => cap.toLowerCase() === 'qa') &&
          manifest.requiredCapabilities.every((cap) => allowedCaps.has(cap)),
      )
      .sort(([a], [b]) => a.localeCompare(b));
  }
  private filterFreshOffers(
    offers: readonly SharedVerificationReadinessOffer[],
    nowMs = this.readinessNow().getTime(),
  ): SharedVerificationReadinessOffer[] {
    return offers.filter((offer) => {
      const probedMs = Date.parse(offer.probedAt);
      const expiresMs = Date.parse(offer.expiresAt);
      return (
        Number.isFinite(nowMs) &&
        Number.isFinite(probedMs) &&
        Number.isFinite(expiresMs) &&
        probedMs <= nowMs &&
        expiresMs > probedMs &&
        nowMs < expiresMs
      );
    });
  }
  private isOfferAllowedToSend(offer: SharedVerificationReadinessOffer): boolean {
    const activeSent = this.lastSentReadinessOffers.get(offer.checkId);
    if (activeSent) {
      if (activeSent.probeDigest === offer.probeDigest) {
        return true;
      }
      const probedAtMs = Date.parse(offer.probedAt);
      const activeProbedAtMs = Date.parse(activeSent.probedAt);
      return (
        Number.isFinite(probedAtMs) &&
        Number.isFinite(activeProbedAtMs) &&
        probedAtMs > activeProbedAtMs
      );
    }
    const probedAtMs = Date.parse(offer.probedAt);
    return Number.isFinite(probedAtMs) && probedAtMs > this.lastReadinessSentAtMs;
  }
  private hasReadinessSetChanged(offers: readonly SharedVerificationReadinessOffer[]): boolean {
    if (offers.length !== this.lastSentReadinessOffers.size) return true;
    return offers.some((offer) => !this.lastSentReadinessOffers.has(offer.checkId));
  }
  private readinessDiffersFromLastSent(
    offers: readonly SharedVerificationReadinessOffer[],
  ): boolean {
    if (this.hasReadinessSetChanged(offers)) return true;
    return offers.some((offer) => {
      const sent = this.lastSentReadinessOffers.get(offer.checkId);
      return !sent || sent.probeDigest !== offer.probeDigest;
    });
  }
  private wakeReadinessSupervisor(): void {
    if (this.stopped) return;
    this.readinessWakePending = true;
    if (this.readinessWakeWaiters.size === 0) return;
    const waiters = [...this.readinessWakeWaiters];
    this.readinessWakeWaiters.clear();
    for (const resolve of waiters) resolve();
  }
  private hasInFlightRecoveringProbe(session: Session): boolean {
    if (!this.options.verificationReadiness || this.readinessInFlight.size === 0) return false;
    const epoch = this.readinessProbeEpoch;
    for (const [checkId, entry] of this.readinessInFlight) {
      if (entry.epoch !== epoch) continue;
      if (entry.sessionId !== session.sessionId || entry.generation !== session.generation) {
        continue;
      }
      if (this.lastSentReadinessOffers.has(checkId)) continue;
      if (entry.probeStartMs > this.lastReadinessSentAtMs) return true;
    }
    return false;
  }
  private readinessHeartbeatIntervalMs(session: Session): number {
    return this.hasInFlightRecoveringProbe(session)
      ? MAX_RECOVERING_HEARTBEAT_INTERVAL_MS
      : DEFAULT_HEARTBEAT_INTERVAL_MS;
  }
  private async waitForNextTurn(pollIntervalMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.stopped) {
      return;
    }
    if (this.options.verificationReadiness && this.lastTurnFailed) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, pollIntervalMs);
        signal.addEventListener('abort', done, { once: true });
      });
      return;
    }
    if (this.options.verificationReadiness && this.readinessWakePending) {
      return;
    }
    let waitMs = pollIntervalMs;
    if (this.options.verificationReadiness && this.session && this.heartbeatAt > 0) {
      const presenceIntervalMs = this.readinessHeartbeatIntervalMs(this.session);
      const untilPresenceMs = Math.max(0, this.heartbeatAt + presenceIntervalMs - this.now());
      waitMs = Math.min(waitMs, untilPresenceMs);
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        this.readinessWakeWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      signal.addEventListener('abort', done, { once: true });
      if (this.options.verificationReadiness) {
        this.readinessWakeWaiters.add(done);
      }
    });
  }
  private readinessRefreshIntervalMs(): number {
    const verification = this.options.verificationReadiness!;
    const effectiveTtlMs = Math.max(1, Math.min(verification.ttlMs ?? 60_000, 300_000));
    return Math.min(15_000, Math.max(1, Math.floor(effectiveTtlMs / 2)));
  }
  private readinessPublishMarginMs(): number {
    const verification = this.options.verificationReadiness!;
    const effectiveTtlMs = Math.max(1, Math.min(verification.ttlMs ?? 60_000, 300_000));
    return Math.min(2_000, Math.max(1, Math.floor(effectiveTtlMs / 2)));
  }
  private hasSentOfferExpiringWithReplacement(
    session: Session,
    nowMs = this.readinessNow().getTime(),
  ): boolean {
    const snapshot = this.readinessSnapshot;
    if (
      !snapshot ||
      snapshot.bootId !== this.bootId ||
      snapshot.sessionId !== session.sessionId ||
      snapshot.generation !== session.generation
    ) {
      return false;
    }
    const marginMs = this.readinessPublishMarginMs();
    for (const [checkId, sent] of this.lastSentReadinessOffers) {
      const sentExpiresMs = Date.parse(sent.expiresAt);
      if (Number.isFinite(sentExpiresMs) && sentExpiresMs - nowMs > marginMs) continue;
      const replacement = snapshot.offers.find(
        (offer) =>
          offer.checkId === checkId &&
          offer.probeDigest !== sent.probeDigest &&
          this.filterFreshOffers([offer], nowMs).length > 0 &&
          this.isOfferAllowedToSend(offer),
      );
      if (replacement) return true;
    }
    return false;
  }
  private markCheckReprobeNeeded(checkId: string): void {
    this.readinessNeedsReprobeChecks.add(checkId);
    this.readinessReprobeAfterMs = Math.max(
      this.readinessReprobeAfterMs,
      this.lastReadinessSentAtMs,
    );
  }
  private markAllEligibleChecksReprobe(session: Session): void {
    if (!this.readinessCatalog) return;
    const sessionCaps =
      session.capabilities !== undefined ? new Set(session.capabilities) : undefined;
    for (const [checkId] of this.eligibleReadinessEntries(this.readinessCatalog, sessionCaps)) {
      this.readinessNeedsReprobeChecks.add(checkId);
    }
  }
  private buildReadinessOffer(offer: {
    checkId: string;
    profileVersion: string;
    profileDigest: string;
    inputsDigest: string;
    requiredCapabilities: readonly string[];
    probedAt: string;
    expiresAt: string;
  }): SharedVerificationReadinessOffer {
    const requiredCapabilities = [...new Set(offer.requiredCapabilities)].sort();
    this.probeSeq += 1;
    const probeDigest = digest(
      canonicalCrewPayload({
        scopeId: this.config.scopeId,
        bootId: this.bootId,
        checkId: offer.checkId,
        profileVersion: offer.profileVersion,
        profileDigest: offer.profileDigest,
        inputsDigest: offer.inputsDigest,
        requiredCapabilities,
        probedAt: offer.probedAt,
        expiresAt: offer.expiresAt,
        probeSeq: this.probeSeq,
      }),
    );
    return {
      scopeId: this.config.scopeId,
      checkId: offer.checkId,
      profileVersion: offer.profileVersion,
      profileDigest: offer.profileDigest,
      inputsDigest: offer.inputsDigest,
      requiredCapabilities,
      probedAt: offer.probedAt,
      expiresAt: offer.expiresAt,
      probeDigest,
    };
  }
  private pruneSnapshotAfterBoundary(): void {
    const snapshot = this.readinessSnapshot;
    if (!snapshot) return;
    const kept = snapshot.offers.filter((offer) => {
      if (this.isOfferAllowedToSend(offer)) return true;
      this.markCheckReprobeNeeded(offer.checkId);
      return false;
    });
    if (kept.length !== snapshot.offers.length) {
      this.readinessSnapshot = { ...snapshot, offers: kept };
    }
  }
  private applyImmediateFailure(
    checkId: string,
    reason: string,
    liveSession: { bootId: string; sessionId: string; generation: number },
  ): boolean {
    this.applyReadinessTransitions([{ checkId, status: 'unready', reason }]);
    const snapshot = this.readinessSnapshot;
    if (
      !snapshot ||
      snapshot.bootId !== liveSession.bootId ||
      snapshot.sessionId !== liveSession.sessionId ||
      snapshot.generation !== liveSession.generation
    ) {
      return false;
    }
    const nextOffers = snapshot.offers.filter((offer) => offer.checkId !== checkId);
    const removedFromSnapshot = nextOffers.length !== snapshot.offers.length;
    const wasSent = this.lastSentReadinessOffers.has(checkId);
    if (removedFromSnapshot || wasSent) {
      this.readinessSnapshot = { ...snapshot, offers: nextOffers };
      this.readinessSnapshotVersion += 1;
      if (this.readinessDiffersFromLastSent(nextOffers)) {
        this.readinessDirty = true;
        return true;
      }
    }
    return false;
  }
  private applyImmediateSuccess(
    offer: SharedVerificationReadinessOffer,
    liveSession: { bootId: string; sessionId: string; generation: number },
  ): boolean {
    const snapshot = this.readinessSnapshot;
    if (
      !snapshot ||
      snapshot.bootId !== liveSession.bootId ||
      snapshot.sessionId !== liveSession.sessionId ||
      snapshot.generation !== liveSession.generation
    ) {
      return false;
    }
    const nowMs = this.readinessNow().getTime();
    if (this.filterFreshOffers([offer], nowMs).length === 0 || !this.isOfferAllowedToSend(offer)) {
      this.markCheckReprobeNeeded(offer.checkId);
      return nowMs > Math.max(this.readinessReprobeAfterMs, this.lastReadinessSentAtMs);
    }
    this.readinessNeedsReprobeChecks.delete(offer.checkId);
    this.applyReadinessTransitions([
      { checkId: offer.checkId, status: 'ready', reason: 'verified_pass' },
    ]);
    const nextOffers = [
      ...snapshot.offers.filter((existing) => existing.checkId !== offer.checkId),
      offer,
    ].sort((a, b) => a.checkId.localeCompare(b.checkId));
    this.readinessSnapshot = { ...snapshot, offers: nextOffers };
    this.readinessSnapshotVersion += 1;
    const sent = this.lastSentReadinessOffers.get(offer.checkId);
    const sentExpiresMs = sent ? Date.parse(sent.expiresAt) : NaN;
    const sentExpiringSoon =
      !sent ||
      !Number.isFinite(sentExpiresMs) ||
      sentExpiresMs - nowMs <= this.readinessPublishMarginMs();
    const shouldPublishNow =
      this.hasReadinessSetChanged(nextOffers) ||
      sentExpiringSoon ||
      !(this.session && this.hasInFlightRecoveringProbe(this.session));
    if (shouldPublishNow && this.readinessDiffersFromLastSent(nextOffers)) {
      this.readinessDirty = true;
      return true;
    }
    return false;
  }
  private currentReadinessOffers(
    session: Session,
    nowMs = this.readinessNow().getTime(),
  ): SharedVerificationReadinessOffer[] {
    const snapshot = this.readinessSnapshot;
    if (
      !snapshot ||
      snapshot.bootId !== this.bootId ||
      snapshot.sessionId !== session.sessionId ||
      snapshot.generation !== session.generation
    ) {
      return [];
    }
    const fresh = this.filterFreshOffers(snapshot.offers, nowMs);
    return fresh.filter((offer) => {
      if (this.isOfferAllowedToSend(offer)) return true;
      this.markCheckReprobeNeeded(offer.checkId);
      return false;
    });
  }
  private applyReadinessTransitions(
    transitions: ReadonlyArray<{ checkId: string; status: 'ready' | 'unready'; reason: string }>,
  ): void {
    for (const { checkId, status, reason } of transitions) {
      const prev = this.lastReadinessStates.get(checkId);
      if (!prev || prev.status !== status || prev.reason !== reason) {
        this.lastReadinessStates.set(checkId, { status, reason });
        this.event('readiness_changed', { checkId, status, reason });
      }
    }
  }
  private async runReadinessProbes(
    sessionCaps: ReadonlySet<string> | undefined,
    epoch: number,
  ): Promise<{
    offers: SharedVerificationReadinessOffer[];
    transitions: Array<{ checkId: string; status: 'ready' | 'unready'; reason: string }>;
    readyKeys: string[];
    stale: boolean;
  }> {
    const verification = this.options.verificationReadiness!;
    const eligibleEntries = this.eligibleReadinessEntries(this.readinessCatalog!, sessionCaps);
    const eligibleCatalog = new Map<string, ApprovedProfileManifest>(eligibleEntries);
    // Always include configured workspace roots so caller checkoutRoots can only augment containment.
    const checkoutRoots = [
      ...new Set([
        ...this.config.workspaces.map((workspace) => workspace.root),
        ...(verification.checkoutRoots ?? []),
      ]),
    ];
    const probeResults = new Map<string, ProfileProbeResult>();
    const thrownChecks = new Set<string>();
    const isStale = () => this.stopped || epoch !== this.readinessProbeEpoch;
    await Promise.all(
      eligibleEntries.map(async ([checkId, manifest]) => {
        if (isStale()) return;
        const probeStart = this.readinessNow();
        try {
          const result = await probeVerificationProfile(manifest, verification.registry, {
            now: () => probeStart,
            ttlMs: verification.ttlMs,
            scratchBaseDir: verification.scratchBaseDir,
            checkoutRoots,
          });
          probeResults.set(checkId, result);
        } catch {
          thrownChecks.add(checkId);
        }
      }),
    );
    if (isStale()) {
      return { offers: [], transitions: [], readyKeys: [], stale: true };
    }
    const sendNow = this.readinessNow();
    const offers: SharedVerificationReadinessOffer[] = [];
    const transitions: Array<{ checkId: string; status: 'ready' | 'unready'; reason: string }> = [];
    for (const [checkId] of eligibleEntries) {
      const resolved = resolveCheckReadinessStatus(checkId, eligibleCatalog, probeResults, {
        now: sendNow,
      });
      if (resolved.status === 'ready') {
        const provisional: SharedVerificationReadinessOffer = {
          scopeId: this.config.scopeId,
          checkId: resolved.offer.checkId,
          profileVersion: resolved.offer.profileVersion,
          profileDigest: resolved.offer.profileDigest,
          inputsDigest: resolved.offer.inputsDigest,
          requiredCapabilities: [...new Set(resolved.offer.requiredCapabilities)].sort(),
          probedAt: resolved.offer.probedAt,
          expiresAt: resolved.offer.expiresAt,
          probeDigest: '',
        };
        if (!this.isOfferAllowedToSend(provisional)) {
          this.markCheckReprobeNeeded(checkId);
          transitions.push({
            checkId,
            status: 'unready',
            reason: 'profile_unavailable',
          });
          continue;
        }
        offers.push(this.buildReadinessOffer(resolved.offer));
        transitions.push({ checkId, status: 'ready', reason: 'verified_pass' });
      } else {
        transitions.push({
          checkId,
          status: 'unready',
          reason: thrownChecks.has(checkId)
            ? 'runtime_unavailable'
            : this.sanitizeReadinessReason(resolved.reason),
        });
      }
    }
    return {
      offers,
      transitions,
      readyKeys: offers.map((offer) => offer.checkId),
      stale: false,
    };
  }
  private async probeSingleCheck(
    checkId: string,
    manifest: ApprovedProfileManifest,
    epoch: number,
    liveSession: { bootId: string; sessionId: string; generation: number },
    probeStart: Date,
  ): Promise<boolean> {
    const verification = this.options.verificationReadiness!;
    const checkoutRoots = [
      ...new Set([
        ...this.config.workspaces.map((workspace) => workspace.root),
        ...(verification.checkoutRoots ?? []),
      ]),
    ];
    const isSessionStale = () =>
      this.stopped ||
      epoch !== this.readinessProbeEpoch ||
      this.bootId !== liveSession.bootId ||
      this.session?.sessionId !== liveSession.sessionId ||
      this.session?.generation !== liveSession.generation;
    const probeResults = new Map<string, ProfileProbeResult>();
    let threw = false;
    try {
      const result = await probeVerificationProfile(manifest, verification.registry, {
        now: () => probeStart,
        ttlMs: verification.ttlMs,
        scratchBaseDir: verification.scratchBaseDir,
        checkoutRoots,
      });
      probeResults.set(checkId, result);
    } catch {
      threw = true;
    }
    if (isSessionStale()) return false;
    const singleCatalog = new Map<string, ApprovedProfileManifest>([[checkId, manifest]]);
    const singleNow = this.readinessNow();
    const resolved = resolveCheckReadinessStatus(checkId, singleCatalog, probeResults, {
      now: singleNow,
    });
    if (threw || resolved.status !== 'ready') {
      const reason =
        threw || resolved.status === 'ready'
          ? 'runtime_unavailable'
          : this.sanitizeReadinessReason(resolved.reason);
      this.readinessNeedsReprobeChecks.delete(checkId);
      return this.applyImmediateFailure(checkId, reason, liveSession);
    }
    const offer = this.buildReadinessOffer(resolved.offer);
    if (!this.isOfferAllowedToSend(offer)) {
      this.markCheckReprobeNeeded(checkId);
      return (
        singleNow.getTime() > Math.max(this.readinessReprobeAfterMs, this.lastReadinessSentAtMs)
      );
    }
    return this.applyImmediateSuccess(offer, liveSession);
  }
  private startDueReadinessProbes(session: Session): Promise<void>[] {
    if (!this.options.verificationReadiness || !this.readinessCatalog || this.stopped) return [];
    const nowMs = this.now();
    const nowReadinessMs = this.readinessNow().getTime();
    const boundaryMs = Math.max(this.readinessReprobeAfterMs, this.lastReadinessSentAtMs);
    if (nowReadinessMs <= boundaryMs) return [];
    const refreshIntervalMs = this.readinessRefreshIntervalMs();
    const sessionCaps =
      session.capabilities !== undefined ? new Set(session.capabilities) : undefined;
    const eligibleEntries = this.eligibleReadinessEntries(this.readinessCatalog, sessionCaps);
    const snapshot = this.readinessSnapshot;
    const epoch = this.readinessProbeEpoch;
    const bootId = this.bootId;
    const { sessionId, generation } = session;
    const launched: Promise<void>[] = [];
    for (const [checkId, manifest] of eligibleEntries) {
      if (this.readinessInFlight.has(checkId)) continue;
      const activeOffer =
        snapshot &&
        snapshot.bootId === bootId &&
        snapshot.sessionId === sessionId &&
        snapshot.generation === generation
          ? snapshot.offers.find((offer) => offer.checkId === checkId)
          : undefined;
      const activeExpiresMs = activeOffer ? Date.parse(activeOffer.expiresAt) : NaN;
      const lastProbeAt = this.lastReadinessProbeAt.get(checkId);
      const missingFreshOffer =
        !activeOffer ||
        !Number.isFinite(activeExpiresMs) ||
        this.filterFreshOffers([activeOffer], nowReadinessMs).length === 0;
      const expiringSoon =
        Number.isFinite(activeExpiresMs) && activeExpiresMs - nowReadinessMs <= refreshIntervalMs;
      const elapsedSinceProbe = lastProbeAt === undefined ? Infinity : nowMs - lastProbeAt;
      const due =
        this.readinessNeedsReprobeChecks.has(checkId) ||
        (missingFreshOffer && elapsedSinceProbe >= refreshIntervalMs) ||
        expiringSoon ||
        elapsedSinceProbe >= 15_000;
      if (!due) continue;
      this.readinessNeedsReprobeChecks.delete(checkId);
      this.lastReadinessProbeAt.set(checkId, nowMs);
      const probeStart = this.readinessNow();
      const probeStartMs = probeStart.getTime();
      let shouldWake = false;
      const promise = this.probeSingleCheck(
        checkId,
        manifest,
        epoch,
        {
          bootId,
          sessionId,
          generation,
        },
        probeStart,
      )
        .then((wake) => {
          shouldWake = wake;
        })
        .catch(() => {})
        .finally(() => {
          if (this.readinessInFlight.get(checkId)?.epoch === epoch) {
            this.readinessInFlight.delete(checkId);
          }
          if (shouldWake) this.wakeReadinessSupervisor();
        });
      this.readinessInFlight.set(checkId, {
        epoch,
        sessionId,
        generation,
        probeStartMs,
        promise,
      });
      launched.push(promise);
    }
    return launched;
  }
  private async register() {
    await this.initialize();
    if (this.stopped) return;
    if (this.session) return;
    let body: Record<string, unknown>;
    if (this.pendingRegisterBody?.bootId === this.bootId) {
      body = this.pendingRegisterBody.body;
    } else {
      let readiness: SharedVerificationReadinessOffer[] | undefined;
      if (this.options.verificationReadiness) {
        const epoch = this.readinessProbeEpoch;
        const probed = await this.runReadinessProbes(undefined, epoch);
        if (this.stopped || epoch !== this.readinessProbeEpoch) return;
        this.applyReadinessTransitions(probed.transitions);
        readiness = this.filterFreshOffers(probed.offers);
      }
      body = {
        ...this.envelope('register', this.bootId),
        scopeId: this.config.scopeId,
        hostId: this.config.hostId,
        agentId: this.config.agentId,
        bootId: this.bootId,
        roles: this.config.profiles
          .map((profile) => profile.role)
          .filter((role) => role !== 'qa' || !this.config.capabilities!.includes('qa')),
        // One validated identity-wide vector, stable across registration retries; grants remain authoritative.
        capabilities: [...this.config.capabilities!],
        workspaceIds: this.config.workspaces.map((workspace) => workspace.id),
        maxConcurrent: this.config.maxConcurrent,
        runnerType: this.config.profiles.some((profile) => profile.transport === 'mcp')
          ? 'mcp'
          : 'cli',
        provider:
          this.options.turnkey?.driver.id ??
          this.config.profiles
            .map((profile) => profile.provider)
            .join('+')
            .slice(0, 128),
        ...(readiness !== undefined ? { readiness } : {}),
      };
      this.pendingRegisterBody = { bootId: this.bootId, body };
    }
    const registerSendNowMs = this.options.verificationReadiness
      ? this.readinessNow().getTime()
      : 0;
    let session: Record<string, unknown>;
    try {
      session = await this.call('host_register', body);
    } catch (error) {
      // Clear only on authoritative coordinator rejection; keep exact body across unknown transport loss.
      if (error instanceof CoordinatorError) this.pendingRegisterBody = undefined;
      throw error;
    }
    this.pendingRegisterBody = undefined;
    ensure(
      typeof session.sessionId === 'string' &&
        Number.isInteger(session.generation) &&
        session.scopeId === this.config.scopeId &&
        session.hostId === this.config.hostId &&
        session.agentId === this.config.agentId,
      'invalid registered session identity',
    );
    this.session = session as unknown as Session;
    this.heartbeatAt = this.now();
    if (this.options.verificationReadiness) {
      const sentReadiness = Array.isArray(body.readiness)
        ? (body.readiness as SharedVerificationReadinessOffer[])
        : [];
      this.readinessSnapshot = {
        bootId: this.bootId,
        sessionId: this.session.sessionId,
        generation: this.session.generation,
        offers: sentReadiness,
      };
      this.readinessDirty = false;
      this.readinessRejectionBackoffMs = 0;
      this.readinessNeedsReprobeChecks.clear();
      this.lastReadinessProbeAt.clear();
      this.readinessReprobeAfterMs = -Infinity;
      if (this.readinessCatalog) {
        const sessionCaps =
          this.session.capabilities !== undefined ? new Set(this.session.capabilities) : undefined;
        const registeredAt = this.now();
        for (const [checkId] of this.eligibleReadinessEntries(this.readinessCatalog, sessionCaps)) {
          this.lastReadinessProbeAt.set(checkId, registeredAt);
        }
      }
      this.lastReadinessSentAtMs = Math.max(
        this.lastReadinessSentAtMs,
        registerSendNowMs,
        this.readinessNow().getTime(),
      );
      this.lastSentReadinessOffers = new Map(sentReadiness.map((offer) => [offer.checkId, offer]));
      if (this.readinessCatalog) {
        const sessionCaps =
          this.session.capabilities !== undefined ? new Set(this.session.capabilities) : undefined;
        for (const [checkId] of this.eligibleReadinessEntries(this.readinessCatalog, sessionCaps)) {
          if (!this.lastSentReadinessOffers.has(checkId)) {
            this.readinessNeedsReprobeChecks.add(checkId);
          }
        }
      }
    }
    this.event('registered', {
      sessionId: this.session.sessionId,
      generation: this.session.generation,
    });
  }
  /** One nonblocking supervisor turn. Provider work proceeds while host/job renewals remain independent. */
  async step(): Promise<void> {
    if (this.stepping) return this.stepping;
    if (this.overnightDrained) return;
    this.stepping = this.turn();
    try {
      await this.stepping;
      this.lastTurnFailed = false;
    } catch (error) {
      this.lastTurnFailed = true;
      this.observeOvernight('unavailable');
      if (
        !this.stopped &&
        error instanceof CoordinatorError &&
        error.code === 'STALE_ASSIGNMENT' &&
        this.session
      ) {
        const oldSession = this.session;
        for (const job of this.jobs.values()) {
          job.fenced = true;
          await this.cancel(job);
        }
        await this.settle();
        if (this.stopped) return;
        // An authoritative stale session fences every old envelope. It is not proof that
        // remote workspace/capacity may be released; server-side explicit recovery still owns that.
        this.session = undefined;
        this.bootId = randomUUID();
        this.invalidateReadiness(true);
        this.claimRequests.clear();
        this.event('reconnecting', {
          sessionId: oldSession.sessionId,
          generation: oldSession.generation,
        });
        await this.register();
        this.lastTurnFailed = false;
        return;
      }
      if (!this.stopped) throw error;
    } finally {
      this.stepping = undefined;
    }
  }
  private async turn(): Promise<void> {
    if (this.stopped) return;
    this.slotWaitReason = undefined;
    await this.register();
    if (this.stopped) return;
    const session = this.session!;
    for (const provider of this.quota?.reconcileQuotaResumes() ?? [])
      this.event('quota_resumed', { provider });
    if (this.options.verificationReadiness && !this.stopped) {
      this.readinessWakePending = false;
      const launched = this.startDueReadinessProbes(session);
      const hasOverdueRenewal = [...this.jobs.values()].some(
        (job) =>
          !job.fenced &&
          (job.live || job.waiting || job.guardRetry || job.admissionDeferred) &&
          this.now() >= Date.parse(job.assignment.renewBy) - 1000,
      );
      if (launched.length > 0 && !hasOverdueRenewal) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25);
          void Promise.allSettled(launched).then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (this.stopped) return;
    }
    if (
      this.now() - this.heartbeatAt >= this.readinessHeartbeatIntervalMs(session) ||
      (this.options.verificationReadiness &&
        (this.readinessDirty || this.hasSentOfferExpiringWithReplacement(session)))
    ) {
      const sentVersion = this.readinessSnapshotVersion;
      const heartbeatSendNowMs = this.options.verificationReadiness
        ? this.readinessNow().getTime()
        : 0;
      const readiness = this.options.verificationReadiness
        ? this.currentReadinessOffers(session, heartbeatSendNowMs)
        : undefined;
      const activity = this.options.turnkey
        ? JSON.stringify(
            [...this.jobs.values()]
              .filter((job) => job.live && job.pulse)
              .slice(0, 4)
              .map(({ pulse }) => pulse),
          ).slice(0, 2000)
        : 'Supervising configured jobs';
      let heartbeatAccepted = false;
      try {
        await this.call('heartbeat', {
          ...this.envelope('heartbeat', `${this.now()}:${sentVersion}`),
          scopeId: this.config.scopeId,
          sessionId: session.sessionId,
          generation: session.generation,
          activity,
          ...(readiness !== undefined ? { readiness } : {}),
        });
        heartbeatAccepted = true;
      } catch (error) {
        if (
          readiness !== undefined &&
          readiness.length > 0 &&
          error instanceof CoordinatorError &&
          (error.code === 'CONFLICT' || error.code === 'BAD_REQUEST')
        ) {
          try {
            await this.call('heartbeat', {
              ...this.envelope(
                'heartbeat',
                `${this.now()}:${sentVersion}:empty-fallback:${++this.probeSeq}`,
              ),
              scopeId: this.config.scopeId,
              sessionId: session.sessionId,
              generation: session.generation,
              activity,
              readiness: [],
            });
          } catch (fallbackError) {
            await Promise.all(
              [...this.jobs.values()].map(async (job) => {
                job.fenced = true;
                await this.cancel(job);
              }),
            );
            throw fallbackError;
          }
          const fallbackNowMs = this.readinessNow().getTime();
          this.heartbeatAt = this.now();
          this.lastSentReadinessOffers.clear();
          this.readinessSnapshot = {
            bootId: this.bootId,
            sessionId: session.sessionId,
            generation: session.generation,
            offers: [],
          };
          this.readinessSnapshotVersion += 1;
          this.readinessDirty = false;
          this.lastReadinessSentAtMs = Math.max(
            this.lastReadinessSentAtMs,
            heartbeatSendNowMs,
            fallbackNowMs,
          );
          this.readinessRejectionBackoffMs =
            this.readinessRejectionBackoffMs === 0
              ? 2_000
              : Math.min(this.readinessRejectionBackoffMs * 2, 15_000);
          this.readinessReprobeAfterMs = Math.max(
            this.readinessReprobeAfterMs,
            fallbackNowMs + this.readinessRejectionBackoffMs,
          );
          this.markAllEligibleChecksReprobe(session);
          this.event('readiness_changed', {
            checkId: 'snapshot',
            status: 'unready',
            reason: 'stale_snapshot_rejected',
          });
          this.event('heartbeat');
        } else {
          await Promise.all(
            [...this.jobs.values()].map(async (job) => {
              job.fenced = true;
              await this.cancel(job);
            }),
          );
          throw error;
        }
      }
      if (heartbeatAccepted) {
        this.heartbeatAt = this.now();
        if (readiness !== undefined) {
          if (readiness.length > 0) this.readinessRejectionBackoffMs = 0;
          this.lastReadinessSentAtMs = Math.max(
            this.lastReadinessSentAtMs,
            heartbeatSendNowMs,
            this.readinessNow().getTime(),
          );
          this.lastSentReadinessOffers = new Map(readiness.map((offer) => [offer.checkId, offer]));
          this.pruneSnapshotAfterBoundary();
        }
        if (this.readinessSnapshotVersion === sentVersion) {
          const currentOffers = this.currentReadinessOffers(session, this.readinessNow().getTime());
          this.readinessDirty =
            readiness !== undefined &&
            (this.hasReadinessSetChanged(currentOffers) ||
              (this.readinessNeedsReprobeChecks.size === 0 &&
                this.readinessDiffersFromLastSent(currentOffers)));
        }
        this.event('heartbeat');
      }
    }
    for (const job of this.jobs.values()) {
      if (job.fenced) continue;
      if (job.pending) await this.submitPending(job);
      else if ((job.done || job.waiting) && !job.acknowledged)
        await this.ack(job, [job.invitation.messageId]);
      if (
        (job.live || job.waiting || job.guardRetry || job.admissionDeferred) &&
        !job.fenced &&
        this.now() >= Date.parse(job.assignment.renewBy) - 1000
      )
        await this.renew(job);
      if (
        (job.guardRetry || job.admissionDeferred) &&
        !job.live &&
        !job.starting &&
        this.executionOpen(job) &&
        this.quota &&
        this.options.turnkey
      ) {
        const busySlots = [...this.jobs.values()].filter(
          (other) =>
            other !== job && !other.done && !other.fenced && (other.live || other.starting),
        ).length;
        const gate = await this.admitTurnkey(job.profile.role, busySlots);
        if (!gate.allowed) {
          this.slotWaitReason = gate.waitReason;
          this.event('slot_waiting', {
            assignmentId: job.assignment.assignmentId,
            ...gate,
          });
        } else if (this.executionOpen(job)) this.startExecution(job);
      }
      if (this.overnight) await this.reconcileInactiveLease(job);
    }
    let publicationsSettled = true;
    if (
      this.pool &&
      session.roles.some((role) => role === 'worker' || role === 'reviewer') &&
      ![...this.jobs.values()].some((job) => !job.done && !job.fenced)
    )
      publicationsSettled = await this.reconcilePublications();
    if (this.stopped) return;
    let hasWork = false;
    let needsDesign = false;
    for (const profile of this.config.profiles) {
      const response = await this.call('inbox', {
        contractVersion: '1.0',
        correlationId: randomUUID(),
        scopeId: this.config.scopeId,
        sessionId: session.sessionId,
        generation: session.generation,
        role: profile.role,
        waitMs: 0,
        limit: 100,
      });
      ensure(Array.isArray(response.deliveries), 'invalid inbox response');
      for (const raw of response.deliveries) {
        const invitation = object(raw) as unknown as Invitation;
        ensure(
          invitation.scopeId === this.config.scopeId && typeof invitation.messageId === 'string',
          'invalid invitation scope',
        );
        if (invitation.kind === 'change_request' && profile.role === 'planner') {
          hasWork ||= !this.seen.has(invitation.messageId);
          await this.prepareChange(invitation);
          continue;
        }
        if (invitation.kind === 'assignment_fenced') {
          const job = [...this.jobs.values()].find(
            (job) => job.assignment.assignmentId === invitation.assignmentId,
          );
          if (job) {
            job.fenced = true;
            await this.cancel(job);
          }
          continue;
        }
        const kind =
          profile.role === 'planner'
            ? 'planning_request'
            : profile.role === 'worker'
              ? 'work_available'
              : profile.role === 'qa'
                ? 'qa_available'
                : 'review_available';
        if (invitation.kind !== kind) {
          if (['assignment', 'review_assigned', 'qa_assigned'].includes(invitation.kind)) {
            const job = [...this.jobs.values()].find(
              (job) => job.assignment.assignmentId === invitation.assignmentId,
            );
            if (job?.acknowledged) await this.ack(job, [invitation.messageId]);
          }
          continue;
        }
        if (this.seen.has(invitation.messageId)) continue;
        const active = [...this.jobs.values()].filter((job) => !job.done && !job.fenced);
        if (active.length >= this.config.maxConcurrent) {
          hasWork = true;
          break;
        }
        if (this.quota && this.options.turnkey) {
          const admission = await this.admitTurnkey(profile.role, active.length);
          if (!admission.allowed) {
            this.slotWaitReason = admission.waitReason;
            this.event('slot_waiting', admission);
            hasWork = true;
            break;
          }
          if (
            (profile.role === 'reviewer' || profile.role === 'qa') &&
            active.filter((job) => job.profile.role === 'reviewer' || job.profile.role === 'qa')
              .length >= this.sessions!.config.maxParallelReviewers
          ) {
            hasWork = true;
            break;
          }
        }
        const disposition = await this.claim(invitation, profile);
        if (disposition === 'needs_human') needsDesign = true;
        else hasWork = true;
      }
    }
    this.observeOvernight(
      hasWork
        ? 'claimable'
        : !publicationsSettled
          ? 'unavailable'
          : needsDesign
            ? 'needs_human'
            : 'empty',
    );
  }

  private async admitTurnkey(role: CanonicalSharedRole, busySlots: number) {
    const selection = this.selectTurnkey(role);
    if (!selection.allowed) return selection;
    const provider = selection.driver.id;
    const admission = await this.quota!.admit(provider, busySlots);
    return admission.allowed ? selection : { ...admission, provider };
  }

  private selectTurnkey(role: CanonicalSharedRole) {
    const options = this.options.turnkey!;
    const primaryProvider = options.driver.id;
    if (this.manuallyPaused)
      return {
        allowed: false as const,
        waitReason: 'none' as const,
        manuallyPaused: true,
        provider: primaryProvider,
      };
    const { fallbacks, model, reasoningLevel } = options.roleModels?.[role] ?? {};
    const quota = this.quota!;
    const decision = quota.selectCandidate(
      [{ provider: primaryProvider, model, reasoningLevel }, ...(fallbacks ?? [])],
      this.turnkeyDrivers.keys(),
    );
    const provider = decision.selected?.provider ?? primaryProvider;
    const driver = this.turnkeyDrivers.get(provider);
    if (!decision.selected || !driver) {
      return {
        allowed: false as const,
        waitReason: 'waitReason' in decision ? decision.waitReason : ('none' as const),
        earliestResetAt: decision.earliestResetAt,
        reason: decision.reason,
        provider,
      };
    }
    const hold = quota.admissionHold(driver.id);
    if (hold) return { ...hold, provider };
    return {
      allowed: true as const,
      driver,
      candidate: decision.selected,
      fallbackIndex: decision.fallbackIndex,
      primaryResetsAt: 'primaryResetsAt' in decision ? decision.primaryResetsAt : undefined,
    };
  }

  private observeOvernight(status: OvernightPoll['status']): void {
    if (!this.overnight) return;
    const activeLeases = [...this.jobs.values()].filter(
      (job) => job.starting || job.live || (!job.fenced && (!job.done || !job.acknowledged)),
    ).length;
    const uncertain = [...this.claimRequests.values()].some((request) => request.unresolved);
    this.overnightReady = this.overnight.observePoll({
      activeLeases,
      status: this.manuallyPaused || uncertain ? 'unavailable' : status,
    });
  }

  /** Complete an idle drain for callers driving the supervisor one step at a time. */
  async finishOvernight(): Promise<boolean> {
    if (this.overnightDrained) return true;
    if (!this.overnight || !this.overnightReady || this.stepping || this.stopped) return false;
    this.stepping = this.overnight
      .finish({ turnOutcomes: this.overnightOutcomes, failoverEvents: this.overnightFailovers }, [
        this.bearer,
        this.config.credentialFile,
      ])
      .then(() => {
        this.overnightDrained = true;
        this.event('overnight_drained');
      });
    try {
      await this.stepping;
      return true;
    } finally {
      this.stepping = undefined;
    }
  }
  private async prepareChange(invitation: Invitation) {
    if (this.seen.has(invitation.messageId) || !invitation.changeRequestId) return;
    const job = [...this.jobs.values()].find(
      (j) =>
        j.assignment.kind === 'planning' &&
        j.assignment.runId === invitation.runId &&
        j.assignment.planningAttempt === invitation.planningAttempt &&
        j.waiting &&
        j.acknowledged &&
        !j.fenced &&
        !j.pending,
    );
    if (!job || !this.executionOpen(job)) return;
    await job.execution;
    const status = await this.call('status', {
      contractVersion: '1.0',
      correlationId: invitation.correlationId,
      runId: invitation.runId,
      sessionId: job.assignment.sessionId,
      generation: job.assignment.generation,
    });
    checked('ControlBusEnvelope', invitation);
    const blocker = checked<SharedBlocker>('Blocker', invitation.blocker);
    const affected = blocker.affectedTaskIds;
    if (
      !affected.length ||
      !affected.every(
        (id) =>
          typeof id === 'string' &&
          (status.tasks as Array<Record<string, unknown>>).some((t) => t.taskId === id),
      )
    )
      return;
    if (!this.executionOpen(job) || this.stopped) return;
    for (const [key, old] of this.jobs) if (old === job) this.jobs.delete(key);
    job.invitation = invitation;
    job.change = {
      requestId: invitation.changeRequestId,
      affectedTaskIds: affected as string[],
      blocker,
    };
    job.waiting = false;
    job.acknowledged = false;
    job.done = false;
    job.controller = new AbortController();
    this.jobs.set(invitation.messageId, job);
    this.seen.add(invitation.messageId);
    this.startExecution(job);
  }
  private async planningReceipt(
    invitation: Invitation,
  ): Promise<{ receiptId?: string; humanBlocked?: true }> {
    const { acceptedDesignReceiptId } = this.config;
    const { turnkey } = this.options;
    if (acceptedDesignReceiptId !== undefined || !turnkey)
      return { receiptId: acceptedDesignReceiptId };
    if (turnkey.resolvePlanningReceipt)
      return { receiptId: await turnkey.resolvePlanningReceipt(invitation.runId) };
    const { sessionId, generation } = this.session!;
    const { scopeId } = this.config;
    const { runId, messageId, correlationId } = invitation;
    try {
      const result = await this.call('planning_authority', {
        ...this.envelope('planning_authority', messageId, correlationId),
        scopeId,
        runId,
        sessionId,
        generation,
      });
      ensure(result.scopeId === scopeId && result.runId === runId, 'planning authority mismatch');
      if (result.acceptedDesignReceiptId === null) return { humanBlocked: true };
      if (typeof result.acceptedDesignReceiptId === 'string')
        return { receiptId: result.acceptedDesignReceiptId };
    } catch (error) {
      if (
        !(error instanceof CoordinatorError) ||
        !['DESIGN_NOT_ACCEPTED', 'FORBIDDEN', 'NOT_FOUND'].includes(error.code)
      )
        throw error;
      if (error.code === 'DESIGN_NOT_ACCEPTED') return { humanBlocked: true };
    }
    return {};
  }
  private async claim(
    invitation: Invitation,
    profile: RunnerProfile,
  ): Promise<'needs_human' | 'pending'> {
    if (this.stopped) return 'pending';
    let request = this.claimRequests.get(invitation.messageId);
    if (!request) {
      const session = this.session!;
      const design =
        profile.role === 'planner' ? await this.planningReceipt(invitation) : undefined;
      if (profile.role === 'planner' && !design?.receiptId) {
        this.event('planning_authority_unavailable', { runId: invitation.runId });
        return design?.humanBlocked ? 'needs_human' : 'pending';
      }
      const body: Record<string, unknown> = {
        ...this.envelope('claim', invitation.messageId, invitation.correlationId),
        runId: invitation.runId,
        sessionId: session.sessionId,
        generation: session.generation,
        processInstanceId: randomUUID(),
        invitationMessageId: invitation.messageId,
        ...(profile.role === 'planner'
          ? {
              kind: 'planning',
              expectedPlanningAttempt: invitation.planningAttempt,
              designReviewReceiptId: design?.receiptId,
            }
          : profile.role === 'qa'
            ? {
                kind: 'qa',
                expectedAttempt: invitation.attempt,
                expectedIntegrationSha: invitation.reviewedIntegrationSha,
              }
            : {
                kind: profile.role === 'worker' ? 'work' : 'review',
                taskId: invitation.taskId,
                expectedAttempt: invitation.attempt,
                ...(profile.role === 'reviewer'
                  ? { expectedSourceDigest: invitation.sourceDigest }
                  : {}),
              }),
      };
      request = { body, profile };
      this.claimRequests.set(invitation.messageId, request);
    }
    const alreadyUnresolved = request.unresolved;
    try {
      if (this.overnight) request.unresolved = true;
      const raw = await this.call('claim', request.body);
      if (this.stopped) return 'pending';
      const assignment = checked<Assignment>(
        profile.role === 'planner'
          ? 'PlanningAssignment'
          : profile.role === 'qa'
            ? 'QaAssignment'
            : 'ExecutionAssignment',
        raw,
      );
      ensure(
        assignment.runId === invitation.runId &&
          assignment.sessionId === this.session!.sessionId &&
          assignment.generation === this.session!.generation &&
          assignment.processInstanceId === request.body.processInstanceId &&
          assignment.kind === request.body.kind,
        'assignment identity mismatch',
      );
      ensure(
        profile.role === 'planner'
          ? assignment.planningAttempt === invitation.planningAttempt
          : profile.role === 'qa'
            ? assignment.attempt === invitation.attempt &&
              assignment.reviewedIntegrationSha === invitation.reviewedIntegrationSha
            : assignment.taskId === invitation.taskId && assignment.attempt === invitation.attempt,
        'assignment attempt mismatch',
      );
      const workspace = this.config.workspaces.find(
        (workspace) => workspace.id === assignment.workspaceId,
      );
      ensure(workspace, 'assignment workspace not locally granted');
      if (!this.options.turnkey) await verifyWorkspace(workspace);
      if (this.stopped) return 'pending';
      if (assignment.kind === 'planning') {
        const authority = assignment.designAuthorization!;
        ensure(
          authority.receiptId === request.body.designReviewReceiptId &&
            authority.scopeId === this.config.scopeId &&
            authority.runId === assignment.runId &&
            authority.decision === 'SHIP',
          'planning authorization mismatch',
        );
      }
      const job: Job = {
        invitation,
        assignment,
        profile,
        workspace,
        starting: false,
        live: false,
        waiting: false,
        fenced: false,
        done: false,
        acknowledged: false,
        renewSequence: 0,
        controller: new AbortController(),
      };
      this.jobs.set(invitation.messageId, job);
      this.seen.add(invitation.messageId);
      request.unresolved = false;
      this.event('claimed', {
        assignmentId: assignment.assignmentId,
        kind: assignment.kind,
        processInstanceId: assignment.processInstanceId,
      });
      this.startExecution(job);
      return 'pending';
    } catch (error) {
      if (this.stopped) {
        this.event('claim_cancelled', { processInstanceId: request.body.processInstanceId });
        return 'pending';
      }
      const code = error instanceof CoordinatorError ? error.code : undefined;
      this.event('claim_rejected', {
        code: code ?? 'INVALID_OR_UNKNOWN',
      });
      if (
        code &&
        [
          'CONFLICT',
          'CAPACITY_EXCEEDED',
          'NOT_READY',
          'DEPENDENCY_BLOCKED',
          'STALE_ASSIGNMENT',
          'DESIGN_NOT_ACCEPTED',
          'FORBIDDEN',
        ].includes(code)
      ) {
        if (!alreadyUnresolved) request.unresolved = false;
        if (
          this.overnight &&
          code === 'DESIGN_NOT_ACCEPTED' &&
          profile.role === 'planner' &&
          !request.unresolved
        ) {
          this.claimRequests.delete(invitation.messageId);
          return 'needs_human';
        }
        return 'pending';
      }
      throw error;
    }
  }
  private executionOpen(job: Job) {
    return !this.stopped && !job.fenced && !job.controller.signal.aborted;
  }
  private startExecution(job: Job) {
    job.starting = true;
    job.execution = this.execute(job)
      .catch((error) => {
        if (job.change) {
          this.event('provider_change_rejected', { changeRequestId: job.change.requestId });
          return;
        }
        const reason =
          error instanceof Error
            ? error.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240)
            : undefined;
        this.event('provider_result_rejected', {
          assignmentId: job.assignment.assignmentId,
          ...(error instanceof GitGuardError ? { code: error.code } : {}),
          ...(reason ? { reason } : {}),
        });
      })
      .finally(() => {
        job.starting = false;
      });
  }
  private async readAssignmentStatus(job: Job) {
    const { assignment, invitation } = job;
    const status = await this.call('status', {
      contractVersion: '1.0',
      correlationId: invitation.correlationId,
      runId: assignment.runId,
      sessionId: assignment.sessionId,
      generation: assignment.generation,
    });
    ensure(
      status.runId === assignment.runId && status.scopeId === this.config.scopeId,
      'assignment status identity mismatch',
    );
    const lease = (status.leases as Array<Record<string, unknown>>).find(
      (lease) =>
        lease.assignmentId === assignment.assignmentId &&
        lease.kind === assignment.kind &&
        lease.sessionId === assignment.sessionId &&
        lease.generation === assignment.generation &&
        lease.processInstanceId === assignment.processInstanceId &&
        lease.workspaceId === assignment.workspaceId &&
        lease.memberId === assignment.memberId,
    );
    return { status, lease };
  }
  private async reconcileInactiveLease(job: Job): Promise<void> {
    if (
      job.done ||
      job.fenced ||
      job.starting ||
      job.live ||
      job.waiting ||
      job.pending ||
      job.stagedReview ||
      job.guardRetry ||
      job.admissionDeferred ||
      (job.child && job.child.exitCode === null && job.child.signalCode === null)
    )
      return;
    try {
      const { lease } = await this.readAssignmentStatus(job);
      if (
        !this.stopped &&
        lease &&
        ['suspect', 'fenced', 'completed', 'reviewed'].includes(String(lease.state))
      ) {
        // Close only our local record. Quarantine, capacity and recovery stay
        // under coordinator authority.
        job.fenced = true;
        job.controller.abort();
        this.event('overnight_lease_inactive', {
          assignmentId: job.assignment.assignmentId,
          state: lease.state,
        });
      }
    } catch {
      // Keep the unresolved lease in the drain count when status is uncertain.
    }
  }
  private async canStart(job: Job): Promise<boolean> {
    if (!this.executionOpen(job)) return false;
    const assignment = job.assignment;
    try {
      const { status, lease } = await this.readAssignmentStatus(job);
      if (!this.executionOpen(job)) return false;
      const task = (status.tasks as Array<Record<string, unknown>>).find(
        (task) => task.taskId === assignment.taskId,
      );
      // Status observes lease expiry on the authority's clock; hosts may have clock skew.
      const current =
        ['planning', 'executing', 'reviewing'].includes(String(status.state)) &&
        lease?.state === 'active' &&
        (assignment.kind === 'planning'
          ? lease.planningAttempt === assignment.planningAttempt
          : assignment.kind === 'qa'
            ? lease.attempt === assignment.attempt &&
              lease.reviewedIntegrationSha === assignment.reviewedIntegrationSha &&
              status.qaState === 'in_qa' &&
              status.qaAttempt === assignment.attempt &&
              status.reviewedIntegrationSha === assignment.reviewedIntegrationSha
            : lease.taskId === assignment.taskId &&
              lease.attempt === assignment.attempt &&
              task?.attempt === assignment.attempt &&
              (assignment.kind !== 'review' || task?.sourceDigest === assignment.sourceDigest));
      if (current) return true;
    } catch {
      /* An unknown or rejected authority read cannot authorize a new process. */
    }
    job.fenced = true;
    job.controller.abort();
    this.event('execution_fenced_before_start', {
      assignmentId: assignment.assignmentId,
      processInstanceId: assignment.processInstanceId,
    });
    return false;
  }
  private turnkeyRun(runId: string) {
    const options = this.options.turnkey!;
    return {
      tenantId: this.config.scopeId,
      runId,
      repoScope: options.repoScope,
      remoteUrl: options.remoteUrl,
      baseBranch: options.baseBranch,
    };
  }
  private async gitState(input: PoolGitStateInput): Promise<PoolGitStateResult> {
    return (await this.call('git_state', input)) as PoolGitStateResult;
  }
  private async prepareTurnkeyRun(runId: string) {
    const pool = this.pool!;
    const run = this.turnkeyRun(runId);
    const authority = { ...this.poolSession(), runId, correlationId: randomUUID() };
    const state = await this.gitState({ ...authority, action: 'get' });
    const pin =
      state.run ??
      (
        await this.gitState({
          ...authority,
          ...(await pool.resolveRemoteBase(run)),
          action: 'pin_run',
        })
      ).run;
    ensure(pin, 'coordinator did not pin the run base');
    return pool.prepareRun({ ...run, ...pin });
  }

  private async loadTurnkeyCharter(job: Job, options: TurnkeyRunnerOptions) {
    const { assignment, invitation } = job;
    try {
      if (options.loadCharter) {
        const charter = await options.loadCharter(assignment.runId);
        return verifyCharterPin(charter?.charterSha256, charter?.renderedMarkdown);
      }
      const state = (await this.call('run_charter', {
        ...this.envelope('run-charter', assignment.assignmentId, invitation.correlationId),
        scopeId: this.config.scopeId,
        ...this.identity(assignment),
        ...(assignment.kind === 'planning'
          ? { planningAttempt: assignment.planningAttempt }
          : { taskId: assignment.taskId ?? assignment.runId, attempt: assignment.attempt }),
      })) as PoolRunCharterResult;
      ensure(state.runId === assignment.runId, 'charter belongs to another run');
      if (!state.charter) return undefined;
      const { charterSha256, renderedMarkdown } = state.charter;
      ensure(
        Buffer.byteLength(renderedMarkdown) <= maxRunCharterBytes,
        'run charter exceeds the byte limit',
      );
      return verifyCharterPin(charterSha256, renderedMarkdown);
    } catch (error) {
      this.event('charter_rejected', { assignmentId: assignment.assignmentId });
      throw error;
    }
  }

  private async executeTurnkey(job: Job, options: TurnkeyRunnerOptions) {
    const { assignment, invitation } = job;
    const pool = this.pool!;
    const sessions = this.sessions!;
    const quota = this.quota!;
    const runnerId = assignment.sessionId;
    const target = {
      runId: assignment.runId,
      taskId:
        assignment.kind === 'qa' ? `qa-${assignment.runId}` : (assignment.taskId ?? 'planning'),
      attempt: assignment.attempt ?? assignment.planningAttempt!,
    };
    const attempt = { ...target, tenantId: this.config.scopeId };
    const correction = job.guardRetry;
    job.guardRetry = undefined;
    job.admissionDeferred = false;
    let slot = correction?.slot;
    let reviewId: string | undefined;
    job.live = true;
    try {
      if (!(await this.canStart(job))) return;
      const pinned = await this.loadTurnkeyCharter(job, options);
      const runPin = await this.prepareTurnkeyRun(assignment.runId);
      let previousReviewedSha: string | undefined;
      if (assignment.kind === 'work' && target.attempt > 0 && !slot) {
        const state = await this.gitState({
          ...this.envelope('git-state-rework', assignment.assignmentId, invitation.correlationId),
          scopeId: this.config.scopeId,
          ...this.identity(assignment),
          taskId: target.taskId,
          attempt: target.attempt,
          action: 'get_rework',
        });
        previousReviewedSha = state.previousReviewedSha ?? undefined;
        if (!previousReviewedSha && state.previousEvidence) {
          const pin = await this.turnkeyReviewEvidence(
            { ...target, attempt: target.attempt - 1, ...state.previousEvidence },
            job.workspace.repositoryId,
            job.controller.signal,
          );
          previousReviewedSha = pin.reviewedSha;
        }
      }
      const review =
        assignment.kind === 'review'
          ? await this.turnkeyReviewEvidence(
              assignment,
              job.workspace.repositoryId,
              job.controller.signal,
            )
          : undefined;
      slot ??= review
        ? await pool.claimReview({
            ...attempt,
            baseSha: review.baseSha,
            reviewedSha: review.reviewedSha,
          })
        : assignment.kind === 'qa'
          ? await pool.claimReview({
              ...attempt,
              baseSha: runPin.baseSha,
              reviewedSha: assignment.reviewedIntegrationSha!,
            })
          : await pool.claimWork({ ...attempt, previousReviewedSha });
      await canonicalRoot(slot.path);
      await pool.verifySlot(slot);
      job.workspace = { ...job.workspace, root: slot.path };
      if (review) {
        reviewId = sessions.beginReview(target, 'reviewer').id;
        await this.verifyArtifacts(
          assignment.artifacts,
          assignment.sourceDigest!,
          job.workspace,
          assignment.requiredChecks,
          undefined,
          job.controller.signal,
          review.baseSha,
          review.reviewedSha,
        );
      } else if (assignment.kind === 'qa') {
        reviewId = sessions.beginReview(target, 'qa').id;
      }
      if (!(await this.canStart(job)) || !this.executionOpen(job)) return;

      const selection = this.selectTurnkey(job.profile.role);
      if (!selection.allowed) {
        job.admissionDeferred = true;
        if (correction) {
          job.guardRetry = { ...correction, slot };
          slot = undefined;
        }
        this.slotWaitReason = selection.waitReason;
        this.event('slot_waiting', { assignmentId: assignment.assignmentId, ...selection });
        return;
      }
      const { driver, candidate, fallbackIndex, primaryResetsAt } = selection;
      const created = Date.parse(invitation.createdAt ?? '');
      const resumeWindow = sessions.config.reworkAffinitySeconds * 1000;
      if (
        assignment.kind === 'work' &&
        target.attempt > 0 &&
        Number.isFinite(created) &&
        this.now() - created < resumeWindow
      ) {
        const prior = [...this.jobs.values()].find(
          (candidate) =>
            candidate.done &&
            candidate.assignment.kind === 'work' &&
            candidate.assignment.sessionId === runnerId &&
            candidate.assignment.runId === target.runId &&
            candidate.assignment.taskId === target.taskId &&
            candidate.assignment.attempt === target.attempt - 1,
        );
        if (prior) sessions.recordRework(target, runnerId);
      }
      const resume =
        assignment.kind === 'work'
          ? sessions.workerSession(target, runnerId, driver.id).resumeSessionId
          : undefined;
      if (fallbackIndex > 0) {
        const event: OvernightFailoverEvent = {
          fromProvider: options.driver.id,
          toProvider: driver.id,
          resetsAt: primaryResetsAt ?? null,
          fallbackIndex,
          reason: 'primary_quota_hibernating',
          at: new Date(this.now()).toISOString(),
        };
        this.event('provider_failover', { assignmentId: assignment.assignmentId, ...event });
        if (this.overnight) this.overnightFailovers.push(event);
      }
      this.event('provider_started', {
        assignmentId: assignment.assignmentId,
        provider: driver.id,
        cwd: slot.path,
      });
      if ((review || assignment.kind === 'qa') && options.workerChecks) {
        const sha = review?.reviewedSha ?? assignment.reviewedIntegrationSha!;
        await options.workerChecks.prepare(slot);
        if (!(await this.canStart(job))) return;
        await options.workerChecks.verify(slot, sha, assignment.context, job.controller.signal);
        await verifyReviewerTree(slot.path, sha);
        if (!(await this.canStart(job))) return;
      }
      if (assignment.kind === 'work' && !correction?.slot) {
        if (options.rescueSha && !previousReviewedSha) {
          try {
            job.restored = await pool.restoreRescue(slot, options.rescueSha);
          } catch {
            throw new WorkerCheckError('rescue restore failed');
          }
        }
        if (options.workerChecks) {
          try {
            await options.workerChecks.prepare(slot);
          } catch {
            throw new WorkerCheckError('dependencies preparation failed');
          }
        }
        if (!(await this.canStart(job))) return;
      }
      const providerSlot = slot;
      const result = await driver.executeTurn({
        cwd: slot.path,
        role: job.profile.role,
        model: candidate.model,
        reasoningLevel: candidate.reasoningLevel,
        prompt: this.turnkeyPrompt(
          job,
          slot,
          pinned,
          correction?.code === 'NO_FREE_WORKTREE_SLOT' ? undefined : correction?.code,
        ),
        resumeSessionId: resume,
        signal: job.controller.signal,
        recordProcess: (pid) => pool.recordProviderProcess(providerSlot, pid),
        recordBbDispatch: (dispatch) => pool.recordBbDispatch(providerSlot, dispatch),
        onPulse: (pulse) => {
          job.pulse = pulse;
          job.outputDigest = digest(
            canonicalCrewPayload({ phase: pulse.phase, lastProgressAt: pulse.lastProgressAt }),
          );
          this.event('slot_progress', { assignmentId: assignment.assignmentId, pulse });
        },
        onQuota: (window) => {
          if (window.provider === driver.id && window.state === 'soft_throttle')
            quota.recordQuota(window);
        },
      });
      if (!this.executionOpen(job)) return;

      if (isDeterministicQuotaFailure(result)) {
        ensure(result.quota.provider === driver.id, 'provider quota identity mismatch');
        quota.recordQuota(result.quota);
        await pool.release(slot, { interrupted: true });
        slot = undefined;
        job.live = false;
        await quota.hibernateAssignment(
          result.quota,
          target.attempt,
          async ({ provider, resetsAt }) => {
            this.event('quota_hibernating', {
              assignmentId: assignment.assignmentId,
              provider,
              resetsAt,
            });
            if (!this.executionOpen(job)) return;
            job.pending = {
              operation: 'quota_release',
              body: {
                contractVersion: '1.0',
                correlationId: invitation.correlationId,
                scopeId: this.config.scopeId,
                ...this.identity(assignment),
                ...(assignment.kind === 'planning'
                  ? { planningAttempt: assignment.planningAttempt }
                  : { taskId: assignment.taskId ?? assignment.runId, attempt: assignment.attempt }),
                // The coordinator validates the registered provider, while the
                // execution driver's quota window is held locally.
                provider: job.profile.provider,
                resetsAt,
              },
            };
            await this.submitPending(job);
          },
        );
        return;
      }

      ensure(result.kind === 'completed', 'invalid terminal provider quota diagnostic');
      if (!(await this.canStart(job))) return;
      let outcome: unknown = result.outcome;
      if (assignment.kind === 'work') {
        if (result.outcome.outcome === 'completed') {
          const completed = await this.publishTurnkeyWork(job, slot, result.outcome, options);
          slot = undefined;
          outcome = completed;
          if (result.sessionId)
            sessions.rememberWorkerSession(target, runnerId, driver.id, result.sessionId);
        } else {
          ensure(result.outcome.outcome === 'failed', 'invalid turnkey worker outcome');
          await pool.release(slot, { interrupted: true });
          slot = undefined;
          outcome = {
            outcome: 'failed',
            note: workerFailure(result.outcome.note),
            evidenceDigest: digest(canonicalCrewPayload(result.outcome)),
            ...(result.outcome.blocker ? { blocker: result.outcome.blocker } : {}),
          };
        }
      } else if (assignment.kind === 'review') {
        sessions.assertReviewTarget(reviewId!, target);
        job.reviewedSha = review!.reviewedSha;
        const { decision, feedback, findings } = result.outcome;
        ensure(
          (decision === 'SHIP' || decision === 'NEEDS_WORK' || decision === 'MAJOR_RETHINK') &&
            typeof feedback === 'string' &&
            (findings === undefined || Array.isArray(findings)),
          'invalid turnkey review outcome',
        );
        if (decision === 'SHIP') {
          await this.prepareTurnkeyRun(assignment.runId);
          job.stagedReview = { slot, recorded: false, submitted: false };
        } else {
          await pool.completeReview(slot, decision);
        }
        slot = undefined;
        const verdict = {
          decision,
          feedback,
          ...(findings !== undefined ? { findings } : {}),
        };
        outcome = {
          ...verdict,
          sourceDigest: assignment.sourceDigest,
          evidenceDigest: digest(
            canonicalCrewPayload({ reviewedSha: review!.reviewedSha, ...verdict }),
          ),
        };
      } else if (assignment.kind === 'qa') {
        sessions.assertReviewTarget(reviewId!, target);
        await verifyReviewerTree(slot.path, assignment.reviewedIntegrationSha!);
        const headSha = (await git(slot.path, ['rev-parse', 'HEAD'])).trim();
        const observedTreeSha = (await git(slot.path, ['rev-parse', 'HEAD^{tree}'])).trim();
        const { verdict, criteriaChecks, commandEvidence, findings = [] } = result.outcome;
        ensure(
          (verdict === 'QA_PASS' || verdict === 'QA_FAIL') &&
            Array.isArray(criteriaChecks) &&
            Array.isArray(commandEvidence) &&
            Array.isArray(findings),
          'invalid turnkey QA outcome',
        );
        await pool.release(slot);
        slot = undefined;
        outcome = {
          verdict,
          criteriaChecks,
          commandEvidence,
          findings,
          headSha,
          observedTreeSha,
          worktreeDirty: false,
        };
      } else {
        await pool.release(slot);
        slot = undefined;
        if (!job.change) {
          // Preflight only fresh plans. Never retry a rejected or ambiguous coordinator write.
          try {
            const proposal = checked<{ tasks: SharedPlanTask[] }>('PlannerProposal', outcome);
            sharedInitialPlan(proposal.tasks);
          } catch {
            return this.correctInitialPlan(job);
          }
        }
      }
      job.live = false;
      if (this.executionOpen(job))
        await this.reportResult(job, outcome, assignment.kind === 'work');
      if (reviewId && job.done) sessions.finishReview(reviewId, target);
    } catch (error) {
      if (
        slot &&
        assignment.kind === 'planning' &&
        !job.change &&
        error instanceof InvalidProviderOutcome &&
        this.executionOpen(job)
      ) {
        return this.correctInitialPlan(job);
      }
      if (
        slot &&
        assignment.kind === 'work' &&
        error instanceof WorkerCheckError &&
        this.executionOpen(job)
      ) {
        await pool.release(slot, { interrupted: true });
        slot = undefined;
        if (!(await this.canStart(job))) return;
        const note = workerFailure(error.message);
        await this.reportResult(
          job,
          { outcome: 'failed', note, evidenceDigest: digest(note) },
          true,
        );
        return;
      }
      if (
        !slot &&
        error instanceof GitGuardError &&
        error.code === 'NO_FREE_WORKTREE_SLOT' &&
        this.executionOpen(job)
      ) {
        job.guardRetry = { code: error.code };
        this.event('slot_waiting', { assignmentId: assignment.assignmentId, code: error.code });
        return;
      }
      if (slot && error instanceof GitGuardError && this.executionOpen(job)) {
        if (
          assignment.kind === 'work' &&
          ['DIRTY_WORKTREE', 'NO_COMMITS_PRODUCED', 'NO_REWORK_COMMIT'].includes(error.code)
        ) {
          job.guardRetry = { code: error.code, slot };
          slot = undefined;
        } else if (
          (assignment.kind === 'review' || assignment.kind === 'qa') &&
          error.code === 'REVIEWER_MODIFIED_TREE'
        ) {
          job.guardRetry = { code: error.code };
        }
      }
      throw error;
    } finally {
      job.live = false;
      if (reviewId) sessions.releaseReview(reviewId);
      if (slot) await this.releaseInterruptedSlot(job, slot);
    }
  }
  private correctInitialPlan(job: Job) {
    // One shared budget for malformed output, contract errors and invalid graphs.
    // Never log provider text or retry a coordinator write.
    if (job.planCorrectionUsed) throw new Error('Invalid initial plan after correction');
    job.planCorrectionUsed = true;
    job.guardRetry = { code: 'INVALID_INITIAL_PLAN' };
    this.event('provider_result_rejected', {
      assignmentId: job.assignment.assignmentId,
      code: job.guardRetry.code,
    });
  }
  private async releaseInterruptedSlot(job: Job, slot: WorktreeSlot) {
    try {
      await this.pool!.release(slot, { interrupted: true });
    } catch (error) {
      if (!(error instanceof GitGuardError && error.code === 'STALE_WORKTREE_SLOT'))
        this.event('worktree_quarantined', { assignmentId: job.assignment.assignmentId });
    }
  }
  private turnkeyPrompt(
    job: Job,
    slot: WorktreeSlot,
    charter?: string,
    correction?: CorrectionCode,
  ) {
    const assignment = job.assignment;
    const instructions =
      assignment.kind === 'work'
        ? [
            'Edit only task files. Do not stage, commit, or push. The runner commits your edits.',
            ...(job.restored
              ? [
                  'The previous attempt was restored as uncommitted edits. Inspect, reuse and finish them.',
                ]
              : []),
            this.options.turnkey?.workerChecks
              ? 'Dependencies are preinstalled. The runner performs typecheck, lint and isolated tests after your turn. Do not install dependencies or run network/listener tests. Run focused sandbox-compatible tests only. On implementation success return ONLY {"outcome":"completed","delivery":"runner"}.'
              : 'Run required checks. On success return ONLY {"outcome":"completed","delivery":"runner","checks":[{"name":"<required-check>","status":"pass"}]}.',
            'On failure return ONLY {"outcome":"failed","note":"..."}.',
          ].join(' ')
        : assignment.kind === 'review'
          ? `Review ${slot.baseSha}...${slot.reviewedSha} without changing files or Git state. Return ONLY a single JSON object (no surrounding prose, no extra keys) matching {"decision":"SHIP"|"NEEDS_WORK"|"MAJOR_RETHINK","feedback":"...","findings":[]}. Each finding (if any) must include: id, severity ("P1"|"P2"|"P3"), filePath (string or null), line (integer >= 1 or null), inDiff (boolean), title, detail.`
          : assignment.kind === 'qa'
            ? `Verify the integrated run at ${slot.reviewedSha} without changing tracked or untracked files or Git state. Return ONLY a single JSON object (no surrounding prose, no extra keys) matching {"verdict":"QA_PASS"|"QA_FAIL","criteriaChecks":[{"criterion":"...","passed":true,"evidence":"..."}],"commandEvidence":[{"command":"...","exitCode":0,"evidence":"..."}],"findings":[]}.`
            : `Return ONLY a single JSON object (no surrounding prose, no extra keys) matching {"tasks":[{"key":"short-slug","title":"...","description":"...","dependsOn":[],"substantial":true,"integration":${job.change ? 'false' : 'true'},"role":"worker","capabilities":[],"reviewCapabilities":[]}]}. Every task MUST include all 9 fields (key, title, description, dependsOn, substantial, integration, role ("worker" or "dev"), capabilities, reviewCapabilities) with no additional properties.`;
    return [
      instructions,
      ...(assignment.kind === 'planning' && !job.change
        ? [
            'Return an acyclic graph with unique keys, no unknown dependencies, and exactly one integration task (integration: true). It must depend directly or transitively on every other task. For a small fix use a single integration task including implementation and regression tests. Every task must produce a source or test change; separate review, QA and PR stages are automatic.',
          ]
        : []),
      `Required checks: ${(assignment.requiredChecks ?? []).join(', ')}`,
      ...(this.options.turnkey?.workerChecks &&
      (assignment.kind === 'review' || assignment.kind === 'qa')
        ? [
            `Independent runner verification passed on ${slot.reviewedSha}: npm run typecheck, npm run lint, Vitest shared claims integration and changed/task-named test files. The runner used an offline disposable container. Both dependency sets are also preinstalled here. Inspect the exact diff and requirements independently. Do not write to this checkout or rerun listener tests in the read-only sandbox.`,
          ]
        : []),
      assignment.context,
      ...(correction
        ? [
            `The previous turn was rejected with ${correction}. Correct the issue and submit a fresh result for this attempt.`,
            ...(correction === 'NO_COMMITS_PRODUCED' && this.options.turnkey?.workerChecks
              ? [
                  'No edits were found. Address any outstanding review findings with real changes or report failure. Do not create a commit yourself.',
                ]
              : []),
          ]
        : []),
      ...(job.change ? [JSON.stringify(job.change)] : []),
      ...(charter ? [charter] : []),
    ].join('\n\n');
  }
  private async turnkeyReviewEvidence(
    target: Pick<Assignment, 'runId' | 'taskId' | 'attempt' | 'sourceDigest' | 'artifacts'>,
    repositoryId: string,
    signal?: AbortSignal,
  ) {
    const evidence = target.artifacts.filter(({ kind }) => kind === 'evidence');
    ensure(evidence.length === 1, 'expected one worktree evidence artifact');
    const artifact = evidence[0]!;
    const bytes = await this.artifactBytes(artifact.uri, artifact.digest, signal);
    const pin = object(JSON.parse(bytes.toString('utf8')));
    ensure(
      pin.kind === 'postbox-worktree' &&
        pin.runId === target.runId &&
        pin.taskId === target.taskId &&
        pin.attempt === target.attempt &&
        pin.repositoryId === repositoryId &&
        pin.sourceDigest === target.sourceDigest &&
        typeof pin.baseSha === 'string' &&
        validSha(pin.baseSha) &&
        typeof pin.reviewedSha === 'string' &&
        validSha(pin.reviewedSha),
      'invalid pinned worktree evidence',
    );
    return { baseSha: pin.baseSha, reviewedSha: pin.reviewedSha };
  }
  private async publishTurnkeyWork(
    job: Job,
    slot: WorktreeSlot,
    result: Record<string, unknown>,
    options: TurnkeyRunnerOptions,
  ) {
    const { assignment, workspace } = job;
    const required = assignment.requiredChecks ?? [];
    const managed = options.workerChecks;
    if (managed && (required.length !== 1 || required[0] !== 'test'))
      throw new WorkerCheckError('verification check set unsupported');
    const checks = required.map((name) => {
      if (managed) return { name, status: 'pass' as const };
      ensure(
        Array.isArray(result.checks) &&
          result.checks.some((entry: unknown) => {
            const check = object(entry);
            return check.name === name && check.status === 'pass';
          }),
        'required provider check evidence missing',
      );
      return { name, status: 'pass' as const };
    });
    let verifiedSha: string | undefined;
    let preservedReceipt:
      { candidate: { baseSha: string; commitSha: string; sourceDigest: string } } | undefined;
    if (managed || result.delivery === 'runner') {
      await this.pool!.verifySlot(slot);
      try {
        const paths = [
          ...(await diffChangedPaths(slot.path, slot.baseSha)),
          ...(await git(slot.path, ['ls-files', '--others', '--exclude-standard', '-z'])).split(
            '\0',
          ),
        ].filter(Boolean);
        if (!paths.length) {
          if (job.emptyDeliveryCorrectionUsed)
            throw new WorkerCheckError('worker produced no edits');
          job.emptyDeliveryCorrectionUsed = true;
          throw new GitGuardError('NO_COMMITS_PRODUCED', 'Worker reported success without edits');
        }
        await collectSourceManifest(slot.path, workspace.repositoryId, slot.baseSha, paths);
        if (!(await this.canStart(job))) throw new Error('assignment fenced');
        verifiedSha = await this.pool!.commitEdits(slot);
        const committedPaths = await diffChangedPaths(slot.path, slot.baseSha);
        const committedManifest = await collectSourceManifest(
          slot.path,
          workspace.repositoryId,
          slot.baseSha,
          committedPaths,
        );
        const preCheckSourceDigest = digest(canonicalCrewPayload(committedManifest));
        const originalProducerUserId = this.session?.userId;
        ensure(originalProducerUserId, 'session user identity required to preserve candidate');
        try {
          const receipt = await this.pool!.preserveCandidate(slot, {
            expectedCommitSha: verifiedSha,
            repositoryId: workspace.repositoryId,
            originalProducerMemberId: assignment.memberId,
            originalProducerUserId,
            sourceDigest: preCheckSourceDigest,
            preservedAt: new Date(this.now()).toISOString(),
          });
          preservedReceipt = receipt;
          this.event('candidate_preserved', {
            assignmentId: assignment.assignmentId,
            runId: receipt.candidate.runId,
            taskId: receipt.candidate.taskId,
            attempt: receipt.candidate.workAttempt,
            commitSha: receipt.candidate.commitSha,
            treeSha: receipt.candidate.treeSha,
            sourceDigest: receipt.candidate.sourceDigest,
            ref: receipt.ref,
            durability: receipt.durability,
            receiptDigest: receipt.receiptDigest,
          });
        } catch {
          throw new WorkerCheckError('candidate preservation failed');
        }
      } catch (error) {
        if (error instanceof GitGuardError || error instanceof WorkerCheckError) throw error;
        throw new WorkerCheckError('runner commit failed');
      }
      if (managed) {
        job.outputDigest = digest(verifiedSha);
        try {
          await managed.verify(slot, verifiedSha, assignment.context, job.controller.signal);
        } catch (error) {
          throw error instanceof WorkerCheckError
            ? error
            : new WorkerCheckError('verification failed');
        }
      }
    }
    let outcome: Record<string, unknown> | undefined;
    await this.pool!.completeWork(slot, async ({ reviewedSha, baseSha }) => {
      ensure(reviewedSha && slot.branch, 'worker Git result is missing');
      if (verifiedSha && reviewedSha !== verifiedSha)
        throw new WorkerCheckError('verification revision changed');
      const paths = await diffChangedPaths(slot.path, baseSha);
      const manifest = await collectSourceManifest(
        slot.path,
        workspace.repositoryId,
        baseSha,
        paths,
      );
      const source = canonicalCrewPayload(manifest);
      const sourceDigest = digest(source);
      if (preservedReceipt) {
        if (baseSha !== preservedReceipt.candidate.baseSha)
          throw new WorkerCheckError('preserved candidate base mismatch');
        if (reviewedSha !== preservedReceipt.candidate.commitSha)
          throw new WorkerCheckError('preserved candidate revision mismatch');
        if (sourceDigest !== preservedReceipt.candidate.sourceDigest)
          throw new WorkerCheckError('preserved candidate source digest mismatch');
      }
      const evidence = canonicalCrewPayload({
        kind: 'postbox-worktree',
        runId: slot.runId,
        taskId: slot.taskId,
        attempt: slot.attempt,
        repositoryId: workspace.repositoryId,
        baseSha,
        reviewedSha,
        sourceDigest,
        checks,
      });
      const evidenceDigest = digest(evidence);
      const files = new Map<string, Buffer>();
      for (const file of manifest.files) {
        if (file.mode === 'deleted') continue;
        const bytes = await readFile(join(slot.path, file.path));
        ensure(digest(bytes) === file.digest, 'source changed after collection');
        files.set(file.path, bytes);
      }
      ensure(await this.canStart(job), 'assignment fenced before publication');
      const published = await options.publishArtifacts!(
        {
          runId: slot.runId,
          taskId: slot.taskId,
          attempt: slot.attempt,
          reviewedSha,
          manifest: source,
          evidence,
          files,
        },
        {
          ...this.envelope(
            'publish-artifacts',
            assignment.assignmentId,
            job.invitation.correlationId,
          ),
          scopeId: this.config.scopeId,
          ...this.identity(assignment),
          taskId: slot.taskId,
          attempt: slot.attempt,
        },
      );
      const artifacts: SharedArtifact[] = [
        {
          kind: 'source',
          uri: published.sourceUri,
          digest: sourceDigest,
          shareWithTaskIds: [slot.taskId],
        },
        {
          kind: 'evidence',
          uri: published.evidenceUri,
          digest: evidenceDigest,
          shareWithTaskIds: [slot.taskId],
        },
      ];
      const proofs = checks.map((check) => ({ ...check, evidenceDigest }));
      await this.verifyArtifacts(
        artifacts,
        sourceDigest,
        workspace,
        assignment.requiredChecks,
        proofs,
        job.controller.signal,
      );
      ensure(await this.canStart(job), 'assignment fenced before Git push');
      await runGit(
        slot.repositoryPath,
        ['push', '--porcelain', 'origin', `${reviewedSha}:refs/heads/${slot.branch}`],
        { authentication: options.gitAuthentication },
      );
      await this.gitState({
        ...this.identity(assignment),
        scopeId: this.config.scopeId,
        action: 'record_attempt',
        correlationId: randomUUID(),
        taskId: slot.taskId,
        attempt: slot.attempt,
        baseSha,
        reviewedSha,
        sourceDigest,
      });
      job.commitSha = reviewedSha;
      outcome = {
        outcome: 'completed',
        sourceDigest,
        evidenceDigest,
        checks: proofs,
        artifacts,
        ...(Array.isArray(result.decisions) ? { decisions: result.decisions } : {}),
      };
    });
    ensure(outcome, 'worker evidence publication missing');
    return outcome;
  }
  private async execute(job: Job) {
    if (!this.executionOpen(job)) return;
    const assignment = job.assignment;
    if (assignment.kind === 'planning' && !job.change) {
      const status = await this.call('status', {
        contractVersion: '1.0',
        correlationId: job.invitation.correlationId,
        runId: assignment.runId,
        sessionId: assignment.sessionId,
        generation: assignment.generation,
      });
      if (Array.isArray(status.tasks) && status.tasks.length) {
        if (!(await this.canStart(job))) return;
        job.waiting = true;
        this.event('coordinator_resumed', {
          assignmentId: assignment.assignmentId,
          planningAttempt: assignment.planningAttempt,
        });
        await this.ack(job, [job.invitation.messageId]);
        return;
      }
    }
    if (this.options.turnkey) {
      await this.executeTurnkey(job, this.options.turnkey);
      return;
    }
    // Tokens/credential/local configuration never enter provider context, including MCP arguments.
    const context = {
      role: job.profile.role,
      ...(job.change ? { change: job.change } : {}),
      assignment: {
        assignmentId: assignment.assignmentId,
        runId: assignment.runId,
        taskId: assignment.taskId,
        attempt: assignment.attempt,
        planningAttempt: assignment.planningAttempt,
        reviewedIntegrationSha: assignment.reviewedIntegrationSha,
        processInstanceId: assignment.processInstanceId,
        context: assignment.context,
        requiredChecks: assignment.requiredChecks ?? [],
        artifacts: assignment.artifacts,
      },
    };
    if (assignment.kind === 'review')
      await this.verifyArtifacts(
        assignment.artifacts,
        assignment.sourceDigest!,
        undefined,
        assignment.requiredChecks,
        undefined,
        job.controller.signal,
      );
    if (!this.executionOpen(job)) return;
    const environment = Object.fromEntries(
      job.profile.allowedEnvKeys.flatMap((key) =>
        process.env[key] === undefined ? [] : [[key, process.env[key]!]],
      ),
    );
    await verifyWorkspace(job.workspace);
    if (!(await this.canStart(job)) || !this.executionOpen(job)) return;
    // No await between the final local cancellation check and child ownership.
    const child = spawn(job.profile.executable, job.profile.args, {
      cwd: job.workspace.root,
      env: environment,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    job.child = child;
    job.live = true;
    child.once('spawn', () =>
      this.event('provider_started', {
        assignmentId: assignment.assignmentId,
        processInstanceId: assignment.processInstanceId,
        pid: child.pid,
      }),
    );
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    const outputHash = createHash('sha256');
    let overflow = false;
    let outputBytes = 0;
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once('close', (code, signal) => {
          job.live = false;
          job.stopped?.();
          this.event('provider_exit', {
            assignmentId: assignment.assignmentId,
            processInstanceId: assignment.processInstanceId,
            exitCode: code,
            signal,
            stderrDigest: digest(stderr),
          });
          resolve({ code, signal });
        });
        child.once('error', () => {
          job.live = false;
        });
      },
    );
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(0, 65536);
    });
    child.stdin.on('error', () => {
      /* Exit/transport confirmation determines failure. */
    });
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_BYTES) {
        overflow = true;
        child.kill('SIGTERM');
      }
      outputHash.update(chunk);
      job.outputDigest = outputHash.copy().digest('hex');
      if (job.profile.transport === 'cli') {
        stdout = Buffer.concat([stdout, chunk]);
        if (stdout.length > MAX_BYTES) {
          overflow = true;
          child.kill('SIGTERM');
          stdout = stdout.subarray(0, MAX_BYTES);
        }
      }
    });
    let value: unknown;
    if (job.profile.transport === 'mcp') {
      const client = new Client({ name: 'postbox-shared-runner', version: '1.0' });
      job.client = client;
      try {
        await client.connect(new ChildTransport(child), { signal: job.controller.signal });
        const response = await client.callTool(
          { name: job.profile.toolName!, arguments: { context } },
          undefined,
          {
            signal: job.controller.signal,
            timeout: Math.max(
              1,
              Math.min(Date.parse(assignment.continuousDeadlineAt) - this.now(), 86400000),
            ),
          },
        );
        ensure(!response.isError && Array.isArray(response.content), 'provider MCP failure');
        const content = response.content as Array<{ type: string; text?: string }>;
        ensure(
          content.length === 1 &&
            content[0]?.type === 'text' &&
            content[0].text &&
            content[0].text.length <= MAX_BYTES,
          'invalid provider MCP result',
        );
        value = JSON.parse(content[0].text);
      } finally {
        await client.close();
        await this.cancel(job, false);
      }
    } else {
      child.stdin.end(JSON.stringify(context));
      const exit = await closed;
      if (this.stopped || job.fenced) return;
      if (exit.code !== 0 || overflow) {
        if (assignment.kind === 'work') {
          job.pending = {
            operation: 'outcome',
            body: {
              ...this.envelope('outcome', job.invitation.messageId, job.invitation.correlationId),
              ...this.identity(assignment),
              taskId: assignment.taskId,
              attempt: assignment.attempt,
              outcome: 'failed',
              note: 'Configured provider process failed',
              evidenceDigest: digest(
                canonicalCrewPayload({
                  code: exit.code,
                  signal: exit.signal,
                  stdoutDigest: digest(stdout),
                  stderrDigest: digest(stderr),
                  overflow,
                }),
              ),
            },
          };
          await this.submitPending(job);
        }
        return;
      }
      value = JSON.parse(stdout.toString('utf8'));
    }
    if (this.stopped || job.fenced) return;
    await this.reportResult(job, value);
  }
  private async reportResult(job: Job, value: unknown, verifiedWorktree = false) {
    const assignment = job.assignment;
    const envelope = this.envelope(
      assignment.kind === 'planning'
        ? job.change
          ? 'change_amend'
          : 'plan'
        : assignment.kind === 'work'
          ? 'outcome'
          : assignment.kind === 'qa'
            ? 'qa_submit'
            : 'review',
      job.invitation.messageId,
      job.invitation.correlationId,
    );
    if (assignment.kind === 'planning') {
      const proposal = checked<{ tasks: unknown[] }>('PlannerProposal', value);
      const authority = assignment.designAuthorization!;
      const status = await this.call('status', {
        contractVersion: '1.0',
        correlationId: job.invitation.correlationId,
        runId: assignment.runId,
        sessionId: assignment.sessionId,
        generation: assignment.generation,
      });
      ensure(Number.isInteger(status.revision), 'invalid status revision');
      const proposed = proposal.tasks as Array<{ key: string; dependsOn: string[] }>;
      const terminal = proposed
        .filter((task) => !proposed.some((other) => other.dependsOn.includes(task.key)))
        .map((task) => task.key);
      job.pending = {
        operation: job.change ? 'change_amend' : 'plan',
        body: {
          ...envelope,
          ...this.identity(assignment),
          planningAttempt: assignment.planningAttempt,
          expectedRevision: status.revision,
          designManifestDigest: authority.manifestDigest,
          designReviewReceiptId: authority.receiptId,
          expectedDesignRegistryRevision: authority.registryRevision,
          ...(job.change
            ? {
                changeRequestId: job.change.requestId,
                newTasks: proposal.tasks,
                addDependencies: job.change.affectedTaskIds.map((taskId) => ({
                  taskId,
                  dependsOn: terminal,
                })),
              }
            : { tasks: proposal.tasks }),
        },
      };
    } else if (assignment.kind === 'work') {
      const result = object(value);
      ensure(
        Object.keys(result).every((key) =>
          [
            'outcome',
            'sourceDigest',
            'evidenceDigest',
            'checks',
            'artifacts',
            'note',
            'blocker',
            'decisions',
          ].includes(key),
        ),
        'provider may not supply assignment authority',
      );
      const body = {
        ...result,
        ...envelope,
        ...this.identity(assignment),
        taskId: assignment.taskId,
        attempt: assignment.attempt,
      };
      checked('OutcomeInput', body);
      if (result.outcome === 'completed') {
        const checks = result.checks as SharedCheck[];
        ensure(
          new Set(checks.map((check) => check.name)).size === checks.length &&
            assignment.requiredChecks!.every((name) =>
              checks.some((check) => check.name === name && check.status === 'pass'),
            ),
          'required check evidence missing',
        );
        if (!verifiedWorktree)
          await this.verifyArtifacts(
            result.artifacts as SharedArtifact[],
            result.sourceDigest as string,
            job.workspace,
            assignment.requiredChecks,
            checks,
            job.controller.signal,
          );
      }
      job.pending = { operation: 'outcome', body };
    } else if (assignment.kind === 'qa') {
      const result = object(value);
      ensure(
        Object.keys(result).every((key) =>
          [
            'verdict',
            'criteriaChecks',
            'commandEvidence',
            'findings',
            'headSha',
            'observedTreeSha',
            'worktreeDirty',
          ].includes(key),
        ),
        'provider may not supply QA authority',
      );
      const body = {
        ...result,
        findings: result.findings ?? [],
        ...envelope,
        ...this.identity(assignment),
        attempt: assignment.attempt,
        reviewedIntegrationSha: assignment.reviewedIntegrationSha,
      };
      checked('QaSubmitInput', body);
      job.pending = { operation: 'qa_submit', body };
    } else {
      const result = object(value);
      ensure(
        Object.keys(result).every((key) =>
          ['sourceDigest', 'evidenceDigest', 'decision', 'feedback', 'findings'].includes(key),
        ),
        'provider may not supply review authority',
      );
      ensure(result.sourceDigest === assignment.sourceDigest, 'review source mismatch');
      const body = {
        ...result,
        ...envelope,
        ...this.identity(assignment),
        taskId: assignment.taskId,
        attempt: assignment.attempt,
      };
      checked('ReviewInput', body);
      job.pending = { operation: 'review', body };
    }
    await this.submitPending(job);
  }
  private async publication(input: PoolPublicationInput): Promise<PoolPublicationResult> {
    return (await this.call('pool_publication', input)) as PoolPublicationResult;
  }
  private poolSession() {
    const { sessionId, generation } = this.session!;
    return { scopeId: this.config.scopeId, sessionId, generation };
  }
  private async pendingPublications(): Promise<PendingPublication[]> {
    const receipt = await this.publication({
      ...this.poolSession(),
      action: 'pending',
      correlationId: randomUUID(),
    });
    ensure('publications' in receipt, 'pending publication response mismatch');
    return receipt.publications;
  }
  private async reportPublication(target: PublicationTarget, integration: GitIntegrationResult) {
    const { runId, taskId, attempt, sourceDigest, reviewedSha } = target;
    const request = {
      ...this.poolSession(),
      runId,
      taskId,
      attempt,
      sourceDigest,
      reviewedSha,
      correlationId: randomUUID(),
    };
    const receipt = await this.publication(
      integration.kind === 'integrated'
        ? {
            ...request,
            action: 'confirm',
            integratedSha: integration.integrationSha,
          }
        : {
            ...request,
            action: 'conflict',
            conflictingPaths: integration.paths,
          },
    );
    const published = integration.kind === 'integrated';
    ensure(
      !('publications' in receipt) &&
        samePublication(target, receipt) &&
        (published
          ? receipt.state === 'published' && receipt.integratedSha !== null
          : receipt.state === 'conflict'),
      'Git publication acknowledgement mismatch',
    );
    this.event(published ? 'publication_confirmed' : 'integration_conflict', {
      runId: target.runId,
      taskId: target.taskId,
      attempt: target.attempt,
      ...(integration.kind === 'integration_conflict' ? { paths: integration.paths } : {}),
    });
  }
  private publicationDeferred(target: PublicationTarget, error: unknown) {
    if (this.stopped) return;
    this.event('publication_deferred', {
      runId: target.runId,
      taskId: target.taskId,
      attempt: target.attempt,
      code: error instanceof CoordinatorError ? error.code : 'UNKNOWN',
    });
  }
  private async reconcilePublications() {
    let publications: PendingPublication[];
    try {
      publications = await this.pendingPublications();
    } catch (error) {
      if (error instanceof CoordinatorError && error.code === 'STALE_ASSIGNMENT') throw error;
      if (!this.stopped)
        this.event('publication_discovery_failed', {
          code: error instanceof CoordinatorError ? error.code : 'UNKNOWN',
        });
      return false;
    }
    const pool = this.pool!;
    let settled = true;
    for (const { artifacts, ...target } of publications) {
      if (this.stopped) return false;
      let slot: WorktreeSlot | undefined;
      try {
        const workspace = this.config.workspaces[0]!;
        const pin = await this.turnkeyReviewEvidence(
          { ...target, artifacts },
          workspace.repositoryId,
        );
        ensure(
          pin.baseSha === target.baseSha && pin.reviewedSha === target.reviewedSha,
          'durable publication does not match the source evidence',
        );
        await this.prepareTurnkeyRun(target.runId);
        this.shutdown.signal.throwIfAborted();
        slot = await pool.claimReview({ ...target, tenantId: this.config.scopeId });
        await this.verifyArtifacts(
          artifacts,
          target.sourceDigest,
          { ...workspace, root: slot.path },
          [],
          undefined,
          this.shutdown.signal,
          target.baseSha,
          target.reviewedSha,
        );
        const { integration } = await pool.completeReview(slot, 'SHIP', async () => {
          const current = await this.pendingPublications();
          ensure(
            current.some((entry) => samePublication(entry, target)),
            'publication authority changed',
          );
          this.shutdown.signal.throwIfAborted();
        });
        slot = undefined;
        ensure(integration, 'missing recovered integration result');
        await this.reportPublication(target, integration);
      } catch (error) {
        settled = false;
        this.publicationDeferred(target, error);
      } finally {
        if (slot)
          await pool
            .release(slot, { interrupted: true })
            .catch((error: unknown) => this.publicationDeferred(target, error));
      }
    }
    return settled;
  }
  private async publishAcceptedReview(job: Job, body: Record<string, unknown>) {
    const staged = job.stagedReview!;
    const { assignment } = job;
    ensure(assignment.sourceDigest && staged.slot.reviewedSha, 'publication pin missing');
    const target = {
      runId: assignment.runId,
      taskId: staged.slot.taskId,
      attempt: staged.slot.attempt,
      sourceDigest: assignment.sourceDigest,
      baseSha: staged.slot.baseSha,
      reviewedSha: staged.slot.reviewedSha,
    };
    let accepted: Record<string, unknown> | undefined;
    const { integration } = await this.pool!.completeReview(staged.slot, 'SHIP', async () => {
      ensure(this.executionOpen(job), 'review publication cancelled');
      if (!staged.recorded) {
        const intent = await this.publication({
          ...this.envelope(
            'publication-intent',
            assignment.assignmentId,
            job.invitation.correlationId,
          ),
          action: 'intent',
          scopeId: this.config.scopeId,
          ...this.identity(assignment),
          taskId: target.taskId,
          attempt: target.attempt,
          sourceDigest: target.sourceDigest,
          baseSha: target.baseSha,
          reviewedSha: target.reviewedSha,
        });
        ensure(
          !('publications' in intent) &&
            intent.state === 'intent' &&
            samePublication(intent, target),
          'durable publication intent mismatch',
        );
        staged.recorded = true;
      }
      ensure(this.executionOpen(job), 'review publication cancelled');
      staged.submitted = true;
      const result = await this.call('review', body);
      ensure(
        result.taskId === assignment.taskId &&
          result.attempt === assignment.attempt &&
          result.sourceDigest === assignment.sourceDigest &&
          result.state === 'accepted',
        'review acceptance identity mismatch',
      );
      ensure(this.executionOpen(job), 'review publication cancelled');
      accepted = result;
    });
    job.stagedReview = undefined;
    ensure(integration, 'missing review integration result');
    if (integration.kind === 'integration_conflict' && !accepted) {
      this.event('integration_conflict', {
        assignmentId: assignment.assignmentId,
        paths: integration.paths,
      });
      if (staged.submitted) {
        job.fenced = true;
        throw new Error('submitted review requires publication reconciliation');
      }
      body.decision = 'NEEDS_WORK';
      body.feedback = `Integration conflict in ${integration.paths.join(', ')}`.slice(0, 2000);
      return this.call('review', body);
    }
    ensure(accepted, 'review publication did not establish acceptance');
    await this.reportPublication(target, integration).catch((error: unknown) =>
      this.publicationDeferred(target, error),
    );
    return accepted;
  }
  private submitPending(job: Job): Promise<void> {
    job.submitting ??= this.submitCurrent(job).finally(() => {
      job.submitting = undefined;
    });
    return job.submitting;
  }
  private async submitCurrent(job: Job) {
    const pending = job.pending;
    if (!pending || this.stopped || job.fenced) return;
    try {
      // A released worker's next operation remains pending while its invitation
      // acknowledgement is uncertain. Later turns retry the same ack before sending it.
      if (pending.operation === 'change_request' && !job.acknowledged) {
        await this.ack(job, [job.invitation.messageId]);
        if (!this.executionOpen(job)) return;
      }
      const result =
        pending.operation === 'review' && job.stagedReview
          ? await this.publishAcceptedReview(job, pending.body)
          : await this.call(pending.operation, pending.body);
      if (!this.executionOpen(job)) return;
      if (pending.operation === 'quota_release') {
        const { assignment } = job;
        ensure(
          result.assignmentId === assignment.assignmentId &&
            (assignment.kind === 'planning'
              ? result.planningAttempt === assignment.planningAttempt
              : result.taskId === (assignment.taskId ?? assignment.runId) &&
                result.attempt === assignment.attempt),
          'quota release identity mismatch',
        );
        job.pending = undefined;
        job.done = true;
        job.acknowledged = true;
        this.recordOvernightOutcome(job, 'quota_released');
        this.event('quota_released', {
          assignmentId: assignment.assignmentId,
          attempt: assignment.attempt ?? assignment.planningAttempt,
          retryCost: 0,
        });
        return;
      }
      ensure(
        ['plan', 'change_amend'].includes(pending.operation)
          ? result.runId === job.assignment.runId
          : pending.operation === 'qa_submit'
            ? result.runId === job.assignment.runId &&
              result.attempt === job.assignment.attempt &&
              result.reviewedIntegrationSha === job.assignment.reviewedIntegrationSha
            : pending.operation === 'change_request'
              ? typeof result.requestId === 'string'
              : result.taskId === job.assignment.taskId,
        'durable result identity mismatch',
      );
      if (pending.operation === 'outcome')
        ensure(
          result.attempt === job.assignment.attempt &&
            (pending.body.outcome !== 'completed' ||
              result.sourceDigest === pending.body.sourceDigest),
          'durable outcome identity/source mismatch',
        );
      this.recordOvernightOutcome(
        job,
        pending.operation === 'plan' || pending.operation === 'change_amend'
          ? 'completed'
          : (pending.body.outcome ?? pending.body.decision ?? pending.body.verdict),
      );
      if (
        pending.operation === 'outcome' &&
        pending.body.outcome === 'failed' &&
        pending.body.blocker
      ) {
        job.pending = {
          operation: 'change_request',
          body: {
            ...this.envelope(
              'change_request',
              job.invitation.messageId,
              job.invitation.correlationId,
            ),
            runId: job.assignment.runId,
            blocker: pending.body.blocker,
          },
        };
        await this.submitCurrent(job);
        return;
      }
      job.pending = undefined;
      if (pending.operation === 'change_amend') job.change = undefined;
      job.done = job.assignment.kind !== 'planning';
      job.waiting = job.assignment.kind === 'planning';
      this.event('reported', {
        assignmentId: job.assignment.assignmentId,
        operation: pending.operation,
      });
      if (!job.acknowledged) await this.ack(job, [job.invitation.messageId]);
    } catch (error) {
      if (
        error instanceof GitGuardError &&
        error.code === 'REVIEWER_MODIFIED_TREE' &&
        job.stagedReview &&
        this.executionOpen(job)
      ) {
        const { slot, submitted } = job.stagedReview;
        job.pending = undefined;
        job.stagedReview = undefined;
        if (!submitted) job.guardRetry = { code: error.code };
        else job.fenced = true;
        this.event('provider_result_rejected', {
          assignmentId: job.assignment.assignmentId,
          code: error.code,
        });
        await this.releaseInterruptedSlot(job, slot);
        return;
      }
      this.event('report_unknown_or_rejected', {
        assignmentId: job.assignment.assignmentId,
        code: error instanceof CoordinatorError ? error.code : 'UNKNOWN',
      });
      if (error instanceof CoordinatorError) {
        job.fenced = true;
        await this.cancel(job);
      }
    }
  }
  private recordOvernightOutcome(job: Job, outcome: unknown): void {
    if (!this.overnight) return;
    switch (outcome) {
      case 'completed':
      case 'failed':
      case 'SHIP':
      case 'NEEDS_WORK':
      case 'MAJOR_RETHINK':
      case 'QA_PASS':
      case 'QA_FAIL':
      case 'quota_released': {
        const { runId, assignmentId, taskId, attempt, planningAttempt, reviewedIntegrationSha } =
          job.assignment;
        this.overnightOutcomes.push({
          outcome,
          runId,
          assignmentId,
          taskId,
          attempt: attempt ?? planningAttempt,
          at: new Date(this.now()).toISOString(),
          commitSha: job.commitSha,
          reviewedSha: job.reviewedSha ?? reviewedIntegrationSha,
        });
      }
    }
  }
  private async ack(job: Job, messageIds: string[]) {
    const result = await this.call('inbox_ack', {
      ...this.envelope('ack', messageIds.join(','), job.invitation.correlationId),
      scopeId: this.config.scopeId,
      sessionId: this.session!.sessionId,
      generation: this.session!.generation,
      role: job.profile.role,
      messageIds,
    });
    ensure(
      Array.isArray(result.acknowledged) &&
        messageIds.every((id) => (result.acknowledged as string[]).includes(id)),
      'acknowledgement missing requested delivery',
    );
    job.acknowledged = true;
    this.event('acknowledged', { assignmentId: job.assignment.assignmentId });
  }
  private async renew(job: Job) {
    if (
      this.stopped ||
      job.fenced ||
      (!job.live && !job.waiting && !job.guardRetry && !job.admissionDeferred)
    )
      return;
    const assignment = job.assignment;
    if (this.now() >= Date.parse(assignment.leaseExpiresAt)) {
      job.fenced = true;
      await this.cancel(job);
      this.event('lease_expired', { assignmentId: assignment.assignmentId });
      return;
    }
    let progressSequence = assignment.progressSequence;
    if (job.outputDigest && job.outputDigest !== job.progressDigest) progressSequence++;
    const progressDigest = job.outputDigest ?? job.progressDigest;
    const body = {
      ...this.envelope('renew', `${assignment.assignmentId}:${job.renewSequence + 1}`),
      ...this.identity(assignment),
      kind: assignment.kind,
      expectedLeaseRevision: assignment.leaseRevision,
      renewSequence: job.renewSequence + 1,
      progressSequence,
      ...(progressDigest ? { progressDigest } : {}),
      processState: job.waiting ? 'waiting' : 'running',
      ...(assignment.kind === 'planning'
        ? { planningAttempt: assignment.planningAttempt }
        : assignment.kind === 'qa'
          ? {
              attempt: assignment.attempt,
              expectedIntegrationSha: assignment.reviewedIntegrationSha,
            }
          : { taskId: assignment.taskId, attempt: assignment.attempt }),
    };
    try {
      const lease = await this.call('lease_renew', body);
      checked('LeaseView', lease);
      ensure(
        lease.assignmentId === assignment.assignmentId &&
          lease.processInstanceId === assignment.processInstanceId &&
          lease.leaseRevision === assignment.leaseRevision + 1,
        'invalid renewal identity',
      );
      Object.assign(assignment, {
        leaseRevision: lease.leaseRevision,
        progressSequence: lease.progressSequence,
        leaseExpiresAt: lease.leaseExpiresAt,
        renewBy: lease.renewBy,
      });
      job.renewSequence++;
      job.progressDigest = progressDigest;
      this.event('renewed', {
        assignmentId: assignment.assignmentId,
        leaseRevision: lease.leaseRevision,
      });
    } catch {
      job.fenced = true;
      await this.cancel(job);
      this.event('renewal_unknown_or_rejected', { assignmentId: assignment.assignmentId });
    }
  }
  private async artifactBytes(
    uri: string,
    expectedDigest: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    this.shutdown.signal.throwIfAborted();
    signal?.throwIfAborted();
    const url = safeUrl(uri);
    ensure(this.config.artifactOrigins.includes(url.origin), 'artifact origin not granted');
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    ensure(response.ok, 'artifact unavailable');
    const bytes = await boundedBytes(response);
    ensure(digest(bytes) === expectedDigest, 'artifact content digest mismatch');
    return bytes;
  }
  private async verifyArtifacts(
    artifacts: SharedArtifact[],
    sourceDigest: string,
    workspace?: RunnerWorkspace,
    requiredChecks: string[] = [],
    checks?: SharedCheck[],
    signal?: AbortSignal,
    baseSha?: string,
    legacyReviewedSha?: string,
  ) {
    ensure(
      artifacts.length <= 32 &&
        artifacts.filter((artifact) => artifact.kind === 'source').length === 1,
      'exactly one source artifact required',
    );
    const source = artifacts.find((artifact) => artifact.kind === 'source')!;
    ensure(source.digest === sourceDigest, 'source artifact mismatch');
    const bytes = await this.artifactBytes(source.uri, sourceDigest, signal);
    const manifest = checked<SourceManifest>('SourceManifest', JSON.parse(bytes.toString('utf8')));
    ensure(
      !baseSha || manifest.baseRevision === baseSha,
      'source manifest does not match the pinned base',
    );
    const sorted = {
      ...manifest,
      files: [...manifest.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    };
    ensure(
      canonicalCrewPayload(sorted) === bytes.toString('utf8') &&
        new Set(manifest.files.map((file) => file.path)).size === manifest.files.length,
      'noncanonical source manifest',
    );
    if (workspace) {
      ensure(manifest.repositoryId === workspace.repositoryId, 'source repository mismatch');
      const manifestPaths = manifest.files.map((file) => file.path);
      let actual: SourceManifest;
      try {
        actual = await collectSourceManifest(
          workspace.root,
          workspace.repositoryId,
          manifest.baseRevision,
          manifestPaths,
        );
      } catch (error) {
        if (
          !legacyReviewedSha ||
          !(error instanceof Error) ||
          error.message !== 'unlisted source delta or ungranted path'
        )
          throw error;
        // Read-side compatibility for already-published baseline rename manifests
        // pinned to the exact reviewed commit on a clean checkout.
        actual = await collectLegacyRenameManifest(
          workspace.root,
          workspace.repositoryId,
          manifest.baseRevision,
          legacyReviewedSha,
          manifestPaths,
        );
      }
      ensure(
        canonicalCrewPayload(actual) === canonicalCrewPayload(manifest),
        'source files differ from shared snapshot',
      );
    } else
      ensure(
        this.config.workspaces.some(
          (workspace) => workspace.repositoryId === manifest.repositoryId,
        ),
        'review repository not granted',
      );
    for (const file of manifest.files) {
      sourcePath(file.path);
      if (file.mode === 'deleted') {
        ensure(file.digest === digest(''), 'invalid deletion digest');
        continue;
      }
      const uri = new URL(
        file.path.split('/').map(encodeURIComponent).join('/'),
        new URL('./', source.uri),
      ).href;
      await this.artifactBytes(uri, file.digest, signal);
    }
    const evidence = artifacts.filter((artifact) => artifact.kind === 'evidence');
    ensure(requiredChecks.length === 0 || evidence.length > 0, 'check artifacts required');
    for (const artifact of evidence)
      await this.artifactBytes(artifact.uri, artifact.digest, signal);
    if (checks)
      ensure(
        checks.every((check) =>
          evidence.some((artifact) => artifact.digest === check.evidenceDigest),
        ),
        'check evidence not shared',
      );
  }
  private async cancel(job: Job, abortExecution = true) {
    if (abortExecution) {
      job.controller.abort();
      const slot = job.guardRetry?.slot;
      job.guardRetry = undefined;
      if (slot) await this.releaseInterruptedSlot(job, slot);
      const staged = job.stagedReview?.slot;
      job.stagedReview = undefined;
      if (staged) await this.releaseInterruptedSlot(job, staged);
    }
    const child = job.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      job.live = false;
      return;
    }
    if (job.cancellation) return job.cancellation;
    job.cancellation = (async () => {
      const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
      child.kill('SIGTERM');
      await Promise.race([exited, delay(500)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await Promise.race([exited, delay(500)]);
      }
      job.live = false;
      this.event('cancelled', {
        assignmentId: job.assignment.assignmentId,
        processInstanceId: job.assignment.processInstanceId,
        confirmed: child.exitCode !== null || child.signalCode !== null,
      });
    })();
    return job.cancellation;
  }
  async settle(): Promise<void> {
    await Promise.all([...this.jobs.values()].map((job) => job.execution));
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.invalidateReadiness(true);
    this.shutdown.abort();
    if (!this.stopping)
      this.stopping = (async () => {
        await Promise.all([...this.jobs.values()].map((job) => this.cancel(job)));
        // A claim or workspace preflight may still own the active turn.
        await this.stepping?.catch(() => {});
        await Promise.all([...this.jobs.values()].map((job) => this.cancel(job)));
        await this.settle();
      })();
    await this.stopping;
  }
  async run(signal: AbortSignal, pollIntervalMs = 1000): Promise<void> {
    ensure(pollIntervalMs > 0 && pollIntervalMs <= 10000, 'invalid poll interval');
    try {
      await this.register();
      while (!signal.aborted && !this.stopped) {
        try {
          await this.step();
        } catch {
          this.event('supervisor_error');
        }
        if (!signal.aborted && (await this.finishOvernight())) break;
        await this.waitForNextTurn(pollIntervalMs, signal);
      }
    } finally {
      await this.stop();
    }
  }
}
async function boundedText(response: Response): Promise<string> {
  return (await boundedBytes(response)).toString('utf8');
}
async function boundedBytes(response: Response): Promise<Buffer> {
  ensure(
    !response.headers.get('content-length') ||
      Number(response.headers.get('content-length')) <= MAX_BYTES,
    'response too large',
  );
  ensure(response.body, 'missing response body');
  const reader = response.body.getReader();
  let bytes = Buffer.alloc(0);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes = Buffer.concat([bytes, chunk.value]);
      ensure(bytes.length <= MAX_BYTES, 'response too large');
    }
  } finally {
    await reader.cancel();
  }
  return bytes;
}
