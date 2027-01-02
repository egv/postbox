import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { RunGitState, TaskAttemptGitRecord } from '../domain/wave1-types';
import type { VerificationCandidateIdentity, VerificationCandidateReceipt } from '../domain/shared';
import {
  preserveCommittedCandidate,
  readCandidateReceipt,
  verifyCandidateArtifact,
  type CandidateAttemptLookup,
} from './candidate-preservation';
import {
  GitGuardError,
  gitIsAncestor,
  integrateReviewedCommit,
  optionalGitRef,
  planReviewedIntegration,
  preserveRescueRef,
  resolveGitCommit,
  runGit,
  sanitizeWorkerCommits,
  validSha,
  verifyReviewerTree,
  verifyWorkerTree,
} from './git-guards';
import type { GitAuthentication, GitIntegrationResult, GitOptions } from './git-guards';
import { probeBbThreadSettlement } from './providers/bb';
import { findExecutable, record, sessionId } from './providers/runtime';
import type { BbThreadDispatch } from './providers/types';

interface RunIdentity {
  tenantId: string;
  runId: string;
}

interface RunConfiguration extends RunIdentity {
  repoScope: string;
  remoteUrl: string;
  baseBranch?: string;
  baseSha?: string;
}

interface AttemptIdentity extends RunIdentity {
  taskId: string;
  attempt: number;
}

interface WorkerClaim extends AttemptIdentity {
  assignmentId?: string;
  previousAttempt?: number;
  // Null is authoritative absence; omitted metadata permits the local fallback.
  previousReviewedSha?: string | null;
  // Exact peer commits required by this task, including on a rework or C3 resume.
  requiredPeerShas?: readonly string[];
}

interface ReviewClaim extends AttemptIdentity {
  // A different host may receive the immutable coordinates from the coordinator.
  baseSha?: string;
  reviewedSha?: string;
  sourceAttempt?: number;
}

export type WorktreeSlot = Readonly<
  AttemptIdentity & {
    assignmentId?: string;
    leaseId: string;
    path: string;
    repositoryPath: string;
    role: 'worker' | 'reviewer';
    branch: string | null;
    baseSha: string;
    reviewedSha: string | null;
    sourceAttempt?: number;
  }
>;

function expectedGitAttempt(input: { attempt: number; sourceAttempt?: number }): number {
  if (input.sourceAttempt === undefined) return input.attempt;
  if (
    !Number.isSafeInteger(input.attempt) ||
    input.attempt < 1 ||
    !Number.isSafeInteger(input.sourceAttempt) ||
    input.sourceAttempt < 0 ||
    input.sourceAttempt !== input.attempt - 1
  ) {
    throw new Error(
      'Review sourceAttempt must be the immediately preceding non-negative integer attempt',
    );
  }
  return input.sourceAttempt;
}

// Kept in the runner's private Git state, never published as reviewed source.
type LocalAttempt = TaskAttemptGitRecord & {
  rescuePin?: { assignmentId: string; sha: string };
};

export interface WorktreeStateStore {
  getRun(identity: RunIdentity): RunGitState | undefined;
  saveRun(state: RunGitState): void;
  getAttempt(identity: AttemptIdentity): LocalAttempt | undefined;
  saveAttempt(record: LocalAttempt): void;
}

const runKey = ({ tenantId, runId }: RunIdentity) => JSON.stringify([tenantId, runId]);
const peerPreparationRef = (identity: RunIdentity, suffix: string) =>
  `refs/postbox/peer-preparations/${createHash('sha256').update(runKey(identity)).digest('hex')}/${suffix}`;
const attemptKey = ({ tenantId, runId, taskId, attempt }: AttemptIdentity) =>
  JSON.stringify([tenantId, runId, taskId, attempt]);

export class MemoryWorktreeStateStore implements WorktreeStateStore {
  private readonly runs = new Map<string, RunGitState>();
  private readonly attempts = new Map<string, LocalAttempt>();

  getRun(identity: RunIdentity) {
    const state = this.runs.get(runKey(identity));
    return state && { ...state };
  }
  saveRun(state: RunGitState) {
    this.runs.set(runKey({ tenantId: state.tenantId, runId: state.crewRunId }), { ...state });
  }
  getAttempt(identity: AttemptIdentity) {
    const record = this.attempts.get(attemptKey(identity));
    return record && { ...record };
  }
  saveAttempt(record: LocalAttempt) {
    this.attempts.set(attemptKey({ ...record, runId: record.crewRunId }), { ...record });
  }
}

type StoredGitState = {
  runs: Record<string, RunGitState>;
  attempts: Record<string, LocalAttempt>;
};

export class FileWorktreeStateStore implements WorktreeStateStore {
  private readonly path: string;

  constructor(private readonly home: string) {
    this.path = join(home, 'git-state.json');
  }

  private read(): StoredGitState {
    if (realpathSync(this.home) !== this.home)
      throw new Error('Postbox Git state requires a canonical home');
    let fd: number;
    try {
      if (!lstatSync(this.path).isFile() || realpathSync(this.path) !== this.path)
        throw new Error('Unsafe Postbox Git state file');
      fd = openSync(
        this.path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { runs: {}, attempts: {} };
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid())
      )
        throw new Error('Postbox Git state must be an owner-private file');
      const state = JSON.parse(readFileSync(fd, 'utf8')) as StoredGitState;
      if (!record(state?.runs) || !record(state?.attempts))
        throw new Error('Invalid Postbox Git state');
      return state;
    } finally {
      closeSync(fd);
    }
  }

  getRun(identity: RunIdentity) {
    return this.read().runs[runKey(identity)];
  }

  saveRun(state: RunGitState) {
    const data = this.read();
    const key = runKey({ tenantId: state.tenantId, runId: state.crewRunId });
    const existing = data.runs[key];
    if (
      existing &&
      (existing.baseBranch !== state.baseBranch || existing.baseSha !== state.baseSha)
    )
      throw new Error('Run base is already pinned');
    data.runs[key] = state;
    replacePrivateFile(this.path, JSON.stringify(data));
  }

  getAttempt(identity: AttemptIdentity) {
    return this.read().attempts[attemptKey(identity)];
  }

  saveAttempt(state: LocalAttempt) {
    const data = this.read();
    data.attempts[attemptKey({ ...state, runId: state.crewRunId })] = state;
    replacePrivateFile(this.path, JSON.stringify(data));
  }
}

interface GitStateDatabase {
  prepare(sql: string): { get(...params: unknown[]): unknown; run(...params: unknown[]): unknown };
}

// The coordinator may supply SQLite, without adding a native import to the client.
export class SqliteWorktreeStateStore implements WorktreeStateStore {
  constructor(private readonly database: GitStateDatabase) {}

  getRun({ tenantId, runId }: RunIdentity) {
    return this.database
      .prepare(
        `
      SELECT tenant_id AS tenantId, crew_run_id AS crewRunId,
        base_branch AS baseBranch, base_sha AS baseSha, integration_branch AS integrationBranch,
        integration_sha AS integrationSha, updated_at AS updatedAt
      FROM run_git_state WHERE tenant_id = ? AND crew_run_id = ?
    `,
      )
      .get(tenantId, runId) as RunGitState | undefined;
  }
  saveRun(state: RunGitState) {
    this.database
      .prepare(
        `
      INSERT INTO run_git_state (tenant_id, crew_run_id, base_branch, base_sha,
        integration_branch, integration_sha, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, crew_run_id) DO UPDATE SET
        integration_sha = excluded.integration_sha, updated_at = excluded.updated_at
    `,
      )
      .run(
        state.tenantId,
        state.crewRunId,
        state.baseBranch,
        state.baseSha,
        state.integrationBranch,
        state.integrationSha,
        state.updatedAt,
      );
  }
  getAttempt({ tenantId, runId, taskId, attempt }: AttemptIdentity) {
    return this.database
      .prepare(
        `
      SELECT tenant_id AS tenantId, crew_run_id AS crewRunId, task_id AS taskId, attempt,
        base_sha AS baseSha, reviewed_sha AS reviewedSha, integrated_sha AS integratedSha,
        rescue_ref AS rescueRef, updated_at AS updatedAt
      FROM task_attempt_git WHERE tenant_id = ? AND crew_run_id = ? AND task_id = ? AND attempt = ?
    `,
      )
      .get(tenantId, runId, taskId, attempt) as TaskAttemptGitRecord | undefined;
  }
  saveAttempt(record: TaskAttemptGitRecord) {
    this.database
      .prepare(
        `
      INSERT INTO task_attempt_git (tenant_id, crew_run_id, task_id, attempt,
        base_sha, reviewed_sha, integrated_sha, rescue_ref, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, crew_run_id, task_id, attempt) DO UPDATE SET
        base_sha = excluded.base_sha, reviewed_sha = excluded.reviewed_sha,
        integrated_sha = excluded.integrated_sha, rescue_ref = excluded.rescue_ref, updated_at = excluded.updated_at
    `,
      )
      .run(
        record.tenantId,
        record.crewRunId,
        record.taskId,
        record.attempt,
        record.baseSha,
        record.reviewedSha,
        record.integratedSha,
        record.rescueRef,
        record.updatedAt,
      );
  }
}

interface BoundRun {
  scope: [owner: string, repository: string];
  repositoryPath: string;
  remoteUrl: string;
}

interface OccupiedSlot {
  slot: WorktreeSlot;
  leasePath: string;
  gitDir: string;
  previousReviewedSha: string | null;
  repairRecovery?: { rescueRef: string; indexRescueRef: string };
}

type SlotLease = AttemptIdentity &
  Pick<WorktreeSlot, 'leaseId' | 'role' | 'baseSha' | 'reviewedSha'> & {
    ownerPid: number;
    providerPid?: 'starting' | number;
    bbDispatch?: BbThreadDispatch;
  };

function segment(value: string, field: string): string {
  if (
    !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value) ||
    value.includes('..') ||
    value.endsWith('.') ||
    value.endsWith('.lock')
  )
    throw new Error(`Invalid ${field}`);
  return value;
}

function scopeParts(scope: string): BoundRun['scope'] {
  const [owner, repository, extra] = scope.split('/');
  if (!owner || !repository || extra !== undefined)
    throw new Error('Expected org/repository scope');
  return [segment(owner, 'repository owner'), segment(repository, 'repository name')];
}

function taskRefSegment(taskId: string): string {
  if (!taskId.includes(':')) return segment(taskId, 'task ID');
  segment(taskId.replaceAll(':', '_'), 'task ID');
  // Namespaced task IDs contain colons, which Git disallows in refs. The
  // prefix separates encoded IDs from all permitted literal task names.
  return `%${Buffer.from(taskId).toString('base64url')}`;
}

function taskBranch({ runId, taskId, attempt }: AttemptIdentity): string {
  if (!Number.isSafeInteger(attempt) || attempt < 0) throw new Error('Invalid task attempt');
  return `postbox/${segment(runId, 'run ID')}/${taskRefSegment(taskId)}/a${attempt}`;
}

export function validateWorktreeRemote(value: string): string {
  if (isAbsolute(value)) return value;
  const url = new URL(value);
  if (
    (url.protocol !== 'https:' && url.protocol !== 'ssh:') ||
    (url.username && (url.protocol !== 'ssh:' || url.username !== 'git')) ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Repository remote must use HTTPS or SSH without embedded credentials');
  return value;
}

function now() {
  return new Date().toISOString();
}

async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function ensureDirectory(path: string) {
  const stat = await entry(path);
  if (stat) {
    if (!stat.isDirectory() || (await realpath(path)) !== path)
      throw new Error('Postbox requires a canonical directory without symlinks');
    return;
  }
  await ensureDirectory(dirname(path));
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
    throw new Error('Postbox requires a canonical directory without symlinks');
}

async function readMetadata(path: string) {
  if (!(await lstat(path)).isFile()) throw new Error('Unsafe Postbox worktree metadata file');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const status = await file.stat();
    if (!status.isFile() || status.size > 4096)
      throw new Error('Unsafe Postbox worktree metadata file');
    return (await file.readFile('utf8')).trim();
  } finally {
    await file.close();
  }
}

function validPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

function providerProcessActive({ providerPid }: SlotLease): boolean {
  if (providerPid === undefined) return false;
  if (providerPid === 'starting') return true;
  // Detached POSIX providers lead their own group. Keep checking the group
  // after its leader exits, as descendants may still be using the worktree.
  return (
    (process.platform !== 'win32' && processExists(-providerPid)) || processExists(providerPid)
  );
}

function bbDispatchActive({ bbDispatch }: SlotLease): boolean {
  return bbDispatch !== undefined && bbDispatch.state !== 'settled';
}

function validBbDispatch(value: unknown): value is BbThreadDispatch {
  const dispatch = record(value);
  if (
    typeof dispatch?.executable !== 'string' ||
    !isAbsolute(dispatch.executable) ||
    dispatch.executable.includes('\0')
  )
    return false;
  if (dispatch.state === 'dispatching' && dispatch.threadId === undefined) return true;
  return (
    (dispatch.state === 'dispatching' ||
      dispatch.state === 'spawned' ||
      dispatch.state === 'settled') &&
    sessionId(dispatch.threadId) !== null
  );
}

function assertInactiveLease(lease: SlotLease) {
  if (
    processExists(lease.ownerPid) ||
    providerProcessActive(lease) ||
    lease.bbDispatch?.state === 'dispatching'
  )
    throw new GitGuardError(
      'STALE_WORKTREE_SLOT',
      'Worktree lease owner or provider is still active or unverified',
    );
}

function readSlotLease(leasePath: string): SlotLease | undefined {
  let fd: number;
  try {
    if (!lstatSync(leasePath).isFile()) throw new Error('Unsafe Postbox worktree metadata file');
    fd = openSync(
      leasePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let content: string;
  try {
    const status = fstatSync(fd);
    if (!status.isFile() || status.size > 4096)
      throw new Error('Unsafe Postbox worktree metadata file');
    content = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  let lease: Partial<SlotLease> | null;
  try {
    lease = JSON.parse(content) as Partial<SlotLease> | null;
  } catch {
    return;
  }
  if (
    !lease ||
    typeof lease.leaseId !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(lease.leaseId) ||
    !validPid(lease.ownerPid) ||
    (lease.providerPid !== undefined &&
      lease.providerPid !== 'starting' &&
      !validPid(lease.providerPid)) ||
    (lease.bbDispatch !== undefined && !validBbDispatch(lease.bbDispatch)) ||
    typeof lease.tenantId !== 'string' ||
    typeof lease.runId !== 'string' ||
    typeof lease.taskId !== 'string' ||
    !Number.isSafeInteger(lease.attempt) ||
    typeof lease.baseSha !== 'string' ||
    !validSha(lease.baseSha) ||
    (lease.role === 'worker'
      ? lease.reviewedSha !== null
      : lease.role !== 'reviewer' ||
        typeof lease.reviewedSha !== 'string' ||
        !validSha(lease.reviewedSha))
  )
    return;
  return lease as SlotLease;
}

function serializeSlotLease(lease: SlotLease): string {
  const body = JSON.stringify(lease);
  if (Buffer.byteLength(body) > 4096)
    throw new Error('Worktree slot lease exceeds the metadata limit');
  return body;
}

function replacePrivateFile(path: string, body: string): void {
  const pending = `${path}.${randomUUID()}.pending`;
  writeFileSync(pending, body, { flag: 'wx', mode: 0o600 });
  try {
    renameSync(pending, path);
  } catch (error) {
    unlinkSync(pending);
    throw error;
  }
}

function replaceSlotLease(leasePath: string, lease: SlotLease): void {
  replacePrivateFile(leasePath, serializeSlotLease(lease));
}

async function publishSlotLease(leasePath: string, lease: SlotLease): Promise<boolean> {
  const body = serializeSlotLease(lease);
  const pending = `${leasePath}.${lease.leaseId}.pending`;
  const file = await open(pending, 'wx', 0o600);
  try {
    try {
      await file.writeFile(body);
    } finally {
      await file.close();
    }
    // Publish complete metadata without replacing a competing allocation.
    await link(pending, leasePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(pending);
  }
}

async function lockSlotRecovery(repositoryPath: string, leaseId: string) {
  const ref = `refs/postbox/worktree-recovery/${leaseId}`;
  const readRecovery = async () =>
    (
      await runGit(repositoryPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref], {
        allow: [1],
      })
    ).stdout.trim();
  const previous = await readRecovery();
  if (previous) {
    const { stdout } = await runGit(repositoryPath, ['cat-file', 'blob', previous]);
    const previousPid = Number(stdout.split('\n', 1)[0]);
    if (!validPid(previousPid) || processExists(previousPid))
      throw new GitGuardError('STALE_WORKTREE_SLOT', 'Worktree recovery is already active');
  }
  const recovery = (
    await runGit(repositoryPath, ['hash-object', '-w', '--stdin'], {
      input: `${process.pid}\n${randomUUID()}\n`,
    })
  ).stdout.trim();
  // The old object ID fences concurrent recovery processes, including retries
  // after a previous recovery process died partway through cleanup.
  try {
    await runGit(repositoryPath, [
      'update-ref',
      ref,
      recovery,
      previous || '0'.repeat(recovery.length),
    ]);
  } catch (error) {
    if ((await readRecovery()) !== previous)
      throw new GitGuardError(
        'STALE_WORKTREE_SLOT',
        'A competing worktree recovery changed the lease',
      );
    throw error;
  }
  return async () => {
    await runGit(repositoryPath, ['update-ref', '-d', ref, recovery]);
  };
}

async function worktreeGitDir(path: string, repositoryPath: string) {
  if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
    throw new Error('Unsafe Postbox worktree directory');
  const pointer = await readMetadata(join(path, '.git'));
  const gitDir = pointer.startsWith('gitdir: ') ? pointer.slice(8) : '';
  if (
    dirname(gitDir) !== join(repositoryPath, 'worktrees') ||
    !(await lstat(gitDir)).isDirectory() ||
    (await realpath(gitDir)) !== gitDir ||
    (await readMetadata(join(gitDir, 'commondir'))) !== '../..' ||
    (await readMetadata(join(gitDir, 'gitdir'))) !== join(path, '.git')
  ) {
    throw new Error('Worktree Git metadata escaped the Postbox repository cache');
  }
  return gitDir;
}

async function publishReviewedCommit(
  repositoryPath: string,
  branch: string,
  reviewedSha: string,
  authorize: () => Promise<void>,
  authentication?: GitAuthentication,
): Promise<GitIntegrationResult> {
  const ref = `refs/heads/${branch}`;
  const tracking = `refs/remotes/origin/${branch}`;
  let base = await resolveGitCommit(repositoryPath, ref);
  for (let retry = 0; ; retry++) {
    const integration = await planReviewedIntegration(repositoryPath, base, reviewedSha);
    if (integration.kind !== 'integrated') return integration;
    const tip = integration.integrationSha;
    await authorize();
    try {
      await runGit(repositoryPath, ['push', '--porcelain', 'origin', `${tip}:${ref}`], {
        authentication,
      });
      await runGit(repositoryPath, ['update-ref', ref, tip, base]);
      return integration;
    } catch (error) {
      let current: string;
      try {
        await runGit(
          repositoryPath,
          ['fetch', '--no-tags', '--no-recurse-submodules', 'origin', `+${ref}:${tracking}`],
          { authentication },
        );
        current = await resolveGitCommit(repositoryPath, tracking);
      } catch {
        throw error;
      }
      if (await gitIsAncestor(repositoryPath, tip, current)) {
        await runGit(repositoryPath, ['update-ref', ref, current, base]);
        return { kind: 'integrated', integrationSha: current };
      }
      if (current === base || !(await gitIsAncestor(repositoryPath, base, current))) {
        throw error;
      }
      // Keep the run branch at the confirmed remote tip and recompute the
      // unpublished merge against it.
      await runGit(repositoryPath, ['update-ref', ref, current, base]);
      if (retry >= 2) throw error;
      base = current;
    }
  }
}

export class UnsettledWorktreeSlotError extends GitGuardError {
  constructor() {
    super('STALE_WORKTREE_SLOT', 'Worktree lease provider has not settled');
  }
}

/** A rejected review whose exact slot was successfully removed before the error escaped. */
export class ReleasedWorktreeSlotError extends GitGuardError {
  constructor(
    readonly leaseId: string,
    error: GitGuardError,
  ) {
    super(error.code, error.message);
  }
}

export class WorktreeIntegrationConflictError extends GitGuardError {
  constructor(
    readonly integration: Extract<GitIntegrationResult, { kind: 'integration_conflict' }>,
  ) {
    super('INTEGRATION_CONFLICT', 'Required peer history conflicts with previously reviewed work');
  }
}

export class RequiredPeerHistoryError extends Error {}

export class RetainedWorktreeRefreshRetryError extends Error {}

export class RetainedWorktreeRecoveryError extends GitGuardError {
  constructor(
    readonly rescueRef: string,
    readonly indexRescueRef: string,
  ) {
    super('STALE_WORKTREE_SLOT', 'Retained repair checkout requires explicit recovery');
  }
}

export const DEFAULT_GIT_TRANSFER_IDLE_TIMEOUT_MS = 180_000;
export const DEFAULT_GIT_TRANSFER_MAX_TIMEOUT_MS = 30 * 60_000;

export class WorktreeSlotPool {
  private readonly home: string;
  private readonly maxSlots: number;
  private readonly store: WorktreeStateStore;
  private readonly detectBbExecutable: () => Promise<string | null>;
  private readonly authentication?: GitAuthentication;
  private readonly gitTransferIdleTimeoutMs: number;
  private readonly gitTransferMaxTimeoutMs: number;
  private readonly runs = new Map<string, BoundRun>();
  private readonly slots = new Map<string, OccupiedSlot>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    options: {
      postboxHome?: string;
      maxSlots?: number;
      store?: WorktreeStateStore;
      detectBbExecutable?: () => Promise<string | null>;
      authentication?: GitAuthentication;
      gitTransferIdleTimeoutMs?: number;
      gitTransferMaxTimeoutMs?: number;
    } = {},
  ) {
    this.home = resolve(options.postboxHome ?? join(homedir(), '.postbox'));
    this.maxSlots = options.maxSlots ?? 4;
    if (dirname(this.home) === this.home)
      throw new Error('Postbox root must be a dedicated directory');
    if (!Number.isSafeInteger(this.maxSlots) || this.maxSlots < 1)
      throw new Error('Worktree pool requires at least one slot');
    this.store = options.store ?? new FileWorktreeStateStore(this.home);
    this.detectBbExecutable = options.detectBbExecutable ?? (() => findExecutable('bb'));
    this.authentication = options.authentication;
    this.gitTransferIdleTimeoutMs =
      options.gitTransferIdleTimeoutMs ?? DEFAULT_GIT_TRANSFER_IDLE_TIMEOUT_MS;
    this.gitTransferMaxTimeoutMs =
      options.gitTransferMaxTimeoutMs ?? DEFAULT_GIT_TRANSFER_MAX_TIMEOUT_MS;
  }

  private transferGitOptions(onProgress?: () => void): GitOptions {
    return {
      timeoutMs: this.gitTransferMaxTimeoutMs,
      idleTimeoutMs: this.gitTransferIdleTimeoutMs,
      ...(onProgress ? { onProgress: () => onProgress() } : {}),
      authentication: this.authentication,
    };
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async fetchRunRepository(
    input: RunConfiguration,
    onProgress?: () => void,
  ): Promise<BoundRun> {
    const scope = scopeParts(input.repoScope);
    segment(input.runId, 'run ID');
    const remoteUrl = validateWorktreeRemote(input.remoteUrl);
    if (this.authentication && this.authentication.remoteUrl !== remoteUrl)
      throw new Error('Git credential belongs to another remote');
    const repositoryPath = join(this.home, 'repos', ...scope);
    const prior = this.runs.get(runKey(input));
    if (prior && (prior.repositoryPath !== repositoryPath || prior.remoteUrl !== remoteUrl))
      throw new Error('Run is already bound to another repository');
    await ensureDirectory(dirname(repositoryPath));
    if (await entry(repositoryPath)) {
      await ensureDirectory(repositoryPath);
      const packDir = join(repositoryPath, 'objects', 'pack');
      let hasPack = false;
      if ((await entry(packDir))?.isDirectory()) {
        for (const name of await readdir(packDir)) {
          if (name.startsWith('tmp_pack_')) {
            await rm(join(packDir, name), { force: true });
          } else if (name.endsWith('.pack')) {
            hasPack = true;
          }
        }
      }
      if (
        (await entry(join(repositoryPath, 'config')))?.isFile() &&
        (
          await runGit(repositoryPath, ['rev-parse', '--is-bare-repository'], { allow: [128] })
        ).stdout.trim() === 'true' &&
        (
          await runGit(repositoryPath, ['remote', 'get-url', 'origin'], { allow: [2, 128] })
        ).stdout.trim() === remoteUrl &&
        !hasPack &&
        (
          await runGit(repositoryPath, ['for-each-ref', '--count=1'], { allow: [128] })
        ).stdout.trim() === ''
      ) {
        await rm(repositoryPath, { recursive: true, force: true });
      }
    }
    if (!(await entry(repositoryPath))) {
      const stagingPath = `${repositoryPath}.cloning-${process.pid}-${randomUUID()}`;
      try {
        await runGit(
          dirname(repositoryPath),
          [
            'clone',
            '--bare',
            '--progress',
            '--no-local',
            '--no-tags',
            '--',
            remoteUrl,
            stagingPath,
          ],
          this.transferGitOptions(onProgress),
        );
        await rename(stagingPath, repositoryPath);
      } catch (error) {
        await rm(stagingPath, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }
    await ensureDirectory(repositoryPath);
    if (
      !(await lstat(join(repositoryPath, 'config'))).isFile() ||
      (await runGit(repositoryPath, ['rev-parse', '--is-bare-repository'])).stdout.trim() !==
        'true' ||
      (await runGit(repositoryPath, ['remote', 'get-url', 'origin'])).stdout.trim() !== remoteUrl
    )
      throw new Error('Repository cache does not match the assigned bare repository');
    await runGit(
      repositoryPath,
      [
        'fetch',
        '--progress',
        '--no-tags',
        '--no-recurse-submodules',
        'origin',
        '+refs/heads/*:refs/remotes/origin/*',
      ],
      this.transferGitOptions(onProgress),
    );
    return { scope, repositoryPath, remoteUrl };
  }

  private async runBaseBranch(input: RunConfiguration, repo: BoundRun, saved?: RunGitState) {
    const { repositoryPath } = repo;
    const baseBranch =
      input.baseBranch?.replace(/^refs\/heads\//, '') ??
      saved?.baseBranch ??
      (await runGit(repositoryPath, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim();
    await runGit(repositoryPath, ['check-ref-format', `refs/heads/${baseBranch}`]);
    if (saved && saved.baseBranch !== baseBranch)
      throw new Error('Run base branch is already pinned');
    return baseBranch;
  }

  resolveRemoteBase(
    input: RunConfiguration,
    onProgress?: () => void,
  ): Promise<{ baseBranch: string; baseSha: string }> {
    return this.serial(async () => {
      const repo = await this.fetchRunRepository(input, onProgress);
      const saved = this.store.getRun(input);
      const baseBranch = await this.runBaseBranch(input, repo, saved);
      const baseSha =
        saved?.baseSha ??
        (await resolveGitCommit(repo.repositoryPath, `refs/remotes/origin/${baseBranch}`));
      return { baseBranch, baseSha };
    });
  }

  prepareRun(input: RunConfiguration, onProgress?: () => void): Promise<RunGitState> {
    return this.serial(async () => {
      const repo = await this.fetchRunRepository(input, onProgress);
      const { repositoryPath } = repo;
      const runId = input.runId;
      const saved = this.store.getRun(input);
      const baseBranch = await this.runBaseBranch(input, repo, saved);
      if (input.baseSha !== undefined && !validSha(input.baseSha))
        throw new Error('Invalid run base SHA');
      if (saved && input.baseSha && saved.baseSha !== input.baseSha)
        throw new Error('Run base SHA is already pinned');
      const baseSha =
        saved?.baseSha ??
        input.baseSha ??
        (await resolveGitCommit(repositoryPath, `refs/remotes/origin/${baseBranch}`));
      const integrationBranch = `postbox/run-${runId}`;
      const ref = `refs/heads/${integrationBranch}`;
      const localTip = await optionalGitRef(repositoryPath, ref);
      const remoteTip = await optionalGitRef(
        repositoryPath,
        `refs/remotes/origin/${integrationBranch}`,
      );
      let integrationSha = localTip ?? remoteTip ?? baseSha;
      if (localTip && remoteTip && localTip !== remoteTip) {
        if (await gitIsAncestor(repositoryPath, localTip, remoteTip)) integrationSha = remoteTip;
        else if (!(await gitIsAncestor(repositoryPath, remoteTip, localTip)))
          throw new Error('Local and remote run integration refs have diverged');
      }
      if (!(await gitIsAncestor(repositoryPath, baseSha, integrationSha)))
        throw new Error('Integration ref is outside the run base history');
      if (localTip !== integrationSha) {
        await runGit(repositoryPath, [
          'update-ref',
          ref,
          integrationSha,
          localTip ?? '0'.repeat(baseSha.length),
        ]);
      }
      const state = {
        ...saved,
        crewRunId: runId,
        tenantId: input.tenantId,
        baseBranch,
        baseSha,
        integrationBranch,
        integrationSha,
        updatedAt: now(),
      };
      this.store.saveRun(state);
      this.runs.set(runKey(input), repo);
      return state;
    });
  }

  /** Integrate an exact peer pin without rewriting accepted history or touching worktrees. */
  preparePeerIntegration(
    input: RunIdentity & {
      satisfiedSha: string;
      expectedIntegrationSha: string;
      stageOnly?: boolean;
    },
  ): Promise<GitIntegrationResult> {
    return this.serial(async () => {
      const { satisfiedSha, expectedIntegrationSha } = input;
      if (!validSha(satisfiedSha) || !validSha(expectedIntegrationSha))
        throw new Error('Invalid peer preparation pins');
      const { repo, state } = this.requireRun(input);
      const { repositoryPath } = repo;
      if (!(await optionalGitRef(repositoryPath, satisfiedSha))) {
        // Never substitute a mutable peer branch for the coordinator's exact pin.
        await runGit(
          repositoryPath,
          [
            'fetch',
            '--progress',
            '--no-tags',
            '--no-recurse-submodules',
            '--no-write-fetch-head',
            'origin',
            satisfiedSha,
          ],
          this.transferGitOptions(),
        );
      }
      if ((await optionalGitRef(repositoryPath, satisfiedSha)) !== satisfiedSha)
        throw new Error('Satisfied peer pin is not an available exact commit');
      if ((await optionalGitRef(repositoryPath, expectedIntegrationSha)) !== expectedIntegrationSha)
        throw new Error('Expected integration pin is not an available exact commit');
      const ref = `refs/heads/${state.integrationBranch}`;
      const tip = await resolveGitCommit(repositoryPath, ref);
      if (
        !(await gitIsAncestor(repositoryPath, state.baseSha, tip)) ||
        !(await gitIsAncestor(repositoryPath, state.integrationSha, tip))
      )
        throw new Error('Integration ref no longer preserves the run history');
      const applied = await gitIsAncestor(repositoryPath, satisfiedSha, tip);
      if (
        tip !== expectedIntegrationSha &&
        (!applied || !(await gitIsAncestor(repositoryPath, expectedIntegrationSha, tip)))
      )
        throw new Error('Run integration tip changed before peer preparation');
      const requestRef = peerPreparationRef(
        input,
        `request-${expectedIntegrationSha}-${satisfiedSha}`,
      );
      const staged = input.stageOnly ? await optionalGitRef(repositoryPath, requestRef) : null;
      if (
        staged &&
        !applied &&
        ((await optionalGitRef(repositoryPath, peerPreparationRef(input, `base-${staged}`))) !==
          tip ||
          !(await gitIsAncestor(repositoryPath, tip, staged)) ||
          !(await gitIsAncestor(repositoryPath, satisfiedSha, staged)))
      )
        throw new Error('Staged peer integration no longer matches the run history');
      const integration: GitIntegrationResult = applied
        ? { kind: 'integrated', integrationSha: tip }
        : staged
          ? { kind: 'integrated', integrationSha: staged }
          : await planReviewedIntegration(repositoryPath, tip, satisfiedSha);
      if (integration.kind === 'integration_conflict') {
        // Do not report a conflict planned against a tip that has since moved.
        await runGit(repositoryPath, ['update-ref', '--stdin'], {
          input: `verify ${ref} ${tip}\n`,
        });
        return integration;
      }
      if (input.stageOnly) {
        const candidateRef = peerPreparationRef(input, `candidate-${integration.integrationSha}`);
        const baseRef = peerPreparationRef(input, `base-${integration.integrationSha}`);
        // Keep speculative merges out of the accepted integration branch. Durable
        // refs make a retry use the same commit, including after process restart.
        await runGit(repositoryPath, ['update-ref', '--stdin'], {
          input: `verify ${ref} ${tip}\nupdate ${requestRef} ${integration.integrationSha}\nupdate ${candidateRef} ${integration.integrationSha}\nupdate ${baseRef} ${tip}\n`,
        });
        return integration;
      }
      // Check the old tip even on replay, fencing writers outside this pool's queue.
      await runGit(repositoryPath, ['update-ref', ref, integration.integrationSha, tip]);
      if (state.integrationSha !== integration.integrationSha) {
        this.store.saveRun({
          ...state,
          integrationSha: integration.integrationSha,
          updatedAt: now(),
        });
      }
      return integration;
    });
  }

  /** Publish the prepared tip without creating a task or review outcome. */
  publishPeerIntegration(
    input: RunIdentity & { integratedSha: string },
    authorize: () => Promise<void>,
  ): Promise<void> {
    return this.serial(async () => {
      const { integratedSha } = input;
      if (!validSha(integratedSha)) throw new Error('Invalid prepared integration SHA');
      const { repo, state } = this.requireRun(input);
      const { repositoryPath } = repo;
      const ref = `refs/heads/${state.integrationBranch}`;
      const stagedBase = await optionalGitRef(
        repositoryPath,
        peerPreparationRef(input, `base-${integratedSha}`),
      );
      const stagedCandidate = await optionalGitRef(
        repositoryPath,
        peerPreparationRef(input, `candidate-${integratedSha}`),
      );
      if (
        (state.integrationSha !== integratedSha &&
          (stagedBase !== state.integrationSha || stagedCandidate !== integratedSha)) ||
        (await optionalGitRef(repositoryPath, integratedSha)) !== integratedSha ||
        !(await gitIsAncestor(repositoryPath, state.baseSha, integratedSha)) ||
        !(await gitIsAncestor(repositoryPath, state.integrationSha, integratedSha))
      )
        throw new Error('Peer integration does not match the prepared run history');
      await authorize();
      // Recheck the branch after the asynchronous authority read. The push uses
      // the exact prepared SHA, never a branch that another writer can move.
      await runGit(repositoryPath, ['update-ref', '--stdin'], {
        input: `verify ${ref} ${state.integrationSha}\n`,
      });
      const adopt = async (tip: string) => {
        await runGit(repositoryPath, ['update-ref', ref, tip, state.integrationSha]);
        if (state.integrationSha !== tip)
          this.store.saveRun({ ...state, integrationSha: tip, updatedAt: now() });
      };
      try {
        await runGit(repositoryPath, ['push', '--porcelain', 'origin', `${integratedSha}:${ref}`], {
          authentication: this.authentication,
        });
      } catch (error) {
        // A successful push can lose its acknowledgement. Observe remote history
        // before retrying; a later writer may already have advanced the same tip.
        const tracking = `refs/remotes/origin/${state.integrationBranch}`;
        try {
          await runGit(
            repositoryPath,
            ['fetch', '--no-tags', '--no-recurse-submodules', 'origin', `+${ref}:${tracking}`],
            { authentication: this.authentication },
          );
          const current = await resolveGitCommit(repositoryPath, tracking);
          if (await gitIsAncestor(repositoryPath, integratedSha, current)) {
            await adopt(current);
            return;
          }
        } catch {
          // Retain the publication failure when remote state remains unknown.
        }
        throw error;
      }
      await adopt(integratedSha);
    });
  }

  private requireRun(input: RunIdentity) {
    const repo = this.runs.get(runKey(input));
    const state = this.store.getRun(input);
    if (!repo || !state) throw new Error('Prepare the run before claiming a worktree');
    return { repo, state };
  }

  private async allocate(
    slot: Omit<WorktreeSlot, 'leaseId' | 'path'>,
    repo: BoundRun,
    previousReviewedSha: string | null,
  ) {
    const root = join(this.home, 'worktrees', ...repo.scope);
    await ensureDirectory(root);
    for (let index = 1; index <= this.maxSlots; index++) {
      const path = join(root, `slot-${index}`);
      const leasePath = join(root, `.slot-${index}.lease`);
      const leaseId = randomUUID();
      const { tenantId, runId, taskId, attempt, role, baseSha, reviewedSha } = slot;
      const lease = {
        leaseId,
        ownerPid: process.pid,
        tenantId,
        runId,
        taskId,
        attempt,
        role,
        baseSha,
        reviewedSha,
      };
      if (!(await publishSlotLease(leasePath, lease))) {
        const previous = readSlotLease(leasePath);
        if (previous) {
          if (previous.tenantId !== tenantId) continue;
          try {
            // The repository pool is shared by all of this scope's runs. Use
            // the stranded lease's coordinates when saving its rescue ref.
            await this.recoverSlot(repo, path, leasePath, previous);
          } catch (error) {
            if (error instanceof GitGuardError && error.code === 'STALE_WORKTREE_SLOT') continue;
            throw error;
          }
        }
        if (!(await publishSlotLease(leasePath, lease))) continue;
      }
      if (await entry(path)) {
        await unlink(leasePath);
        continue;
      }
      try {
        await runGit(repo.repositoryPath, [
          'worktree',
          'add',
          ...(slot.branch ? ['-B', slot.branch] : ['--detach']),
          '--',
          path,
          slot.reviewedSha ?? slot.baseSha,
        ]);
        const gitDir = await worktreeGitDir(path, repo.repositoryPath);
        const occupied = {
          slot: { ...slot, path, leaseId },
          leasePath,
          gitDir,
          previousReviewedSha,
        };
        this.slots.set(leaseId, occupied);
        return { ...occupied.slot };
      } catch (error) {
        if (!(await entry(path))) await unlink(leasePath);
        throw error;
      }
    }
    throw new GitGuardError(
      'NO_FREE_WORKTREE_SLOT',
      'All worktree slots for this repository are occupied',
    );
  }

  private previousReviewedSource(input: WorkerClaim): { attempt: number; sha: string } | null {
    if (
      input.previousAttempt !== undefined &&
      (!Number.isSafeInteger(input.previousAttempt) ||
        input.previousAttempt < 0 ||
        input.previousAttempt >= input.attempt ||
        input.previousReviewedSha == null)
    )
      throw new Error('Invalid previously reviewed source attempt');
    if (input.previousReviewedSha === null) return null;
    if (input.previousReviewedSha !== undefined) {
      if (!input.attempt || !validSha(input.previousReviewedSha))
        throw new Error('Invalid previously reviewed SHA');
      if (input.previousAttempt !== undefined)
        return { attempt: input.previousAttempt, sha: input.previousReviewedSha };
    }
    for (let attempt = input.attempt - 1; attempt >= 0; attempt--) {
      const previous = this.store.getAttempt({ ...input, attempt });
      if (
        previous?.tenantId === input.tenantId &&
        previous.crewRunId === input.runId &&
        previous.taskId === input.taskId &&
        previous.attempt === attempt &&
        previous.reviewedSha &&
        validSha(previous.reviewedSha) &&
        (input.previousReviewedSha === undefined ||
          previous.reviewedSha === input.previousReviewedSha)
      )
        return { attempt, sha: previous.reviewedSha };
    }
    // Older callers supplied only the SHA for the immediately preceding attempt.
    return input.previousReviewedSha
      ? { attempt: input.attempt - 1, sha: input.previousReviewedSha }
      : null;
  }

  private async fetchPreviousReviewedSource(repo: BoundRun, input: WorkerClaim) {
    const previous = this.previousReviewedSource(input);
    if (previous && !(await optionalGitRef(repo.repositoryPath, previous.sha))) {
      const previousBranch = taskBranch({ ...input, attempt: previous.attempt });
      await runGit(
        repo.repositoryPath,
        [
          'fetch',
          '--progress',
          '--no-tags',
          '--no-recurse-submodules',
          'origin',
          `refs/heads/${previousBranch}`,
        ],
        this.transferGitOptions(),
      );
      if (!(await optionalGitRef(repo.repositoryPath, previous.sha)))
        throw new Error('Previously reviewed commit is unavailable');
    }
    return previous?.sha ?? null;
  }

  private async requirePeerHistory(
    repositoryPath: string,
    requiredPeerShas: readonly string[] | undefined,
    tip: string,
  ): Promise<void> {
    for (const sha of requiredPeerShas ?? []) {
      if (!validSha(sha) || (await optionalGitRef(repositoryPath, sha)) !== sha)
        throw new RequiredPeerHistoryError('Required peer pin is not an available exact commit');
      if (!(await gitIsAncestor(repositoryPath, sha, tip)))
        throw new RequiredPeerHistoryError(
          'Required peer commit is missing from the selected history',
        );
    }
  }

  claimWork(input: WorkerClaim): Promise<WorktreeSlot> {
    return this.serial(async () => {
      const branch = taskBranch(input);
      const { repo, state } = this.requireRun(input);
      const existing = this.store.getAttempt(input);
      if (existing?.reviewedSha) throw new Error('Task attempt already has a reviewed SHA');
      const previous = await this.fetchPreviousReviewedSource(repo, input);
      const treeTip = await resolveGitCommit(
        repo.repositoryPath,
        `refs/heads/${state.integrationBranch}`,
      );
      await this.requirePeerHistory(repo.repositoryPath, input.requiredPeerShas, treeTip);
      let baseSha = treeTip;
      if (previous) {
        if (input.requiredPeerShas?.length) {
          const containsPeers = await Promise.all(
            input.requiredPeerShas.map((sha) => gitIsAncestor(repo.repositoryPath, sha, previous)),
          );
          if (containsPeers.every(Boolean)) {
            baseSha = previous;
          } else {
            const integration = await planReviewedIntegration(
              repo.repositoryPath,
              treeTip,
              previous,
            );
            if (integration.kind === 'integration_conflict')
              throw new WorktreeIntegrationConflictError(integration);
            // Only the new attempt uses this merge; historical refs remain immutable.
            baseSha = integration.integrationSha;
          }
        } else {
          const reusable = await runGit(
            repo.repositoryPath,
            ['merge-tree', '--write-tree', '--quiet', treeTip, previous],
            { allow: [1] },
          );
          if (reusable.code === 0) baseSha = previous;
        }
      }
      const slot = await this.allocate(
        {
          ...input,
          branch,
          baseSha,
          reviewedSha: null,
          role: 'worker',
          repositoryPath: repo.repositoryPath,
        },
        repo,
        previous,
      );
      this.store.saveAttempt({
        crewRunId: input.runId,
        tenantId: input.tenantId,
        taskId: input.taskId,
        attempt: input.attempt,
        baseSha,
        reviewedSha: null,
        integratedSha: null,
        rescueRef: this.store.getAttempt(input)?.rescueRef ?? null,
        updatedAt: now(),
      });
      return slot;
    });
  }

  /** Refresh a stopped repair checkout without discarding its index or working edits. */
  refreshRetainedWork(
    input: WorktreeSlot,
    requiredPeerShas: readonly string[],
  ): Promise<{
    slot: WorktreeSlot;
    conflictingPaths: string[];
    rescueRef: string;
    indexRescueRef: string;
  }> {
    return this.serial(async () => {
      const occupied = await this.held(input, 'worker');
      const { slot } = occupied;
      const { state } = this.requireRun(slot);
      const record = this.store.getAttempt(slot);
      if (!record || record.baseSha !== slot.baseSha || record.reviewedSha || record.integratedSha)
        throw new GitGuardError('STALE_WORKTREE_SLOT', 'Retained repair attempt changed');
      const branch = `refs/heads/${slot.branch}`;
      if ((await runGit(slot.path, ['symbolic-ref', 'HEAD'])).stdout.trim() !== branch)
        throw new GitGuardError('STALE_WORKTREE_SLOT', 'Retained repair switched its task branch');
      const head = await resolveGitCommit(slot.path, 'HEAD');
      const baseSha = await resolveGitCommit(
        slot.repositoryPath,
        `refs/heads/${state.integrationBranch}`,
      );
      await this.requirePeerHistory(slot.repositoryPath, requiredPeerShas, baseSha);
      const indexTree = (await runGit(slot.path, ['write-tree'])).stdout.trim();
      const rescueRef = `refs/postbox/rescue/${slot.runId}/${taskRefSegment(slot.taskId)}/${slot.attempt}-refresh-${randomUUID()}`;
      const indexRescueRef = `${rescueRef}-index`;
      await preserveRescueRef(slot.path, slot.repositoryPath, rescueRef);
      const workSnapshot = await resolveGitCommit(slot.repositoryPath, rescueRef);
      const indexSnapshot = (
        await runGit(slot.repositoryPath, [
          'commit-tree',
          indexTree,
          '-p',
          head,
          '-m',
          'Preserve retained Postbox repair index',
        ])
      ).stdout.trim();
      await runGit(slot.repositoryPath, [
        'update-ref',
        indexRescueRef,
        indexSnapshot,
        '0'.repeat(head.length),
      ]);
      const mergeSnapshot = async (snapshot: string) => {
        const merge = await runGit(
          slot.repositoryPath,
          ['merge-tree', '--write-tree', '--name-only', '-z', baseSha, snapshot],
          { allow: [1] },
        );
        const [tree, ...entries] = merge.stdout.split('\0');
        if (!tree || !validSha(tree))
          throw new Error('Retained repair merge did not produce a tree');
        const end = entries.indexOf('');
        if (merge.code === 1 && end < 0)
          throw new Error('Retained repair merge returned incomplete conflicts');
        return { tree, paths: merge.code === 1 ? entries.slice(0, end) : [] };
      };
      const working = await mergeSnapshot(workSnapshot);
      const index = await mergeSnapshot(indexSnapshot);
      const conflictingPaths = [...new Set([...working.paths, ...index.paths])];
      const { lease } = this.slotLease(slot, 'worker');
      const refreshed = { ...slot, baseSha };
      try {
        // The rescue refs remain durable before any destructive checkout operation.
        // Restore the index separately so staged, unstaged and untracked edits keep
        // their original roles even though the task base now includes the peer.
        await runGit(slot.path, ['read-tree', '--reset', '-u', working.tree]);
        await runGit(slot.path, ['read-tree', index.tree]);
        await runGit(slot.repositoryPath, ['update-ref', branch, baseSha, head]);
        replaceSlotLease(occupied.leasePath, { ...lease, baseSha });
        this.store.saveAttempt({ ...record, baseSha, rescueRef, updatedAt: now() });
        occupied.slot = refreshed;
      } catch {
        // Restore the original checkout on an operational failure. Its immutable
        // snapshots also survive a crash or a failed rollback for explicit recovery.
        try {
          const currentHead = await resolveGitCommit(slot.path, 'HEAD');
          if (currentHead === baseSha && head !== baseSha)
            await runGit(slot.repositoryPath, ['update-ref', branch, head, baseSha]);
          await runGit(slot.path, ['read-tree', '--reset', '-u', `${workSnapshot}^{tree}`]);
          await runGit(slot.path, ['read-tree', indexTree]);
          replaceSlotLease(occupied.leasePath, lease);
          this.store.saveAttempt(record);
          if (
            (await resolveGitCommit(slot.path, 'HEAD')) !== head ||
            (await runGit(slot.path, ['write-tree'])).stdout.trim() !== indexTree
          )
            throw new Error('Retained repair rollback did not restore its original pins');
        } catch {
          occupied.repairRecovery = { rescueRef, indexRescueRef };
          throw new RetainedWorktreeRecoveryError(rescueRef, indexRescueRef);
        }
        throw new RetainedWorktreeRefreshRetryError('Retained repair refresh was rolled back');
      }
      return { slot: refreshed, conflictingPaths, rescueRef, indexRescueRef };
    });
  }

  /**
   * Allocate a work slot pinned to an independently verified preserved C3 candidate's exact baseSha
   * without reselecting a mutable integration tip, rebasing, or weakening ancestry invariants.
   */
  claimPreservedWork(
    input: WorkerClaim & {
      expectedBaseSha: string;
      expectedCommitSha: string;
      expectedTreeSha: string;
      expectedRef: string;
    },
  ): Promise<WorktreeSlot> {
    return this.serial(async () => {
      const { expectedBaseSha, expectedCommitSha, expectedTreeSha, expectedRef } = input;
      if (
        !validSha(expectedBaseSha) ||
        !validSha(expectedCommitSha) ||
        !validSha(expectedTreeSha) ||
        expectedBaseSha === expectedCommitSha ||
        typeof expectedRef !== 'string' ||
        !expectedRef.startsWith('refs/postbox/')
      ) {
        throw new Error('Invalid preserved candidate pins for C3 resume');
      }
      const branch = taskBranch(input);
      const { repo } = this.requireRun(input);
      const existing = this.store.getAttempt(input);
      if (existing?.reviewedSha) {
        throw new Error('Task attempt already has a reviewed SHA');
      }
      if (existing && existing.baseSha !== expectedBaseSha) {
        throw new Error('Task attempt baseSha conflicts with preserved candidate');
      }
      if ((existing?.integratedSha ?? null) !== null) {
        throw new Error('Task attempt is already integrated');
      }
      if ((await optionalGitRef(repo.repositoryPath, expectedRef)) !== expectedCommitSha) {
        throw new Error('Preserved candidate ref commit mismatch');
      }
      const resolvedTree = (
        await runGit(repo.repositoryPath, [
          'rev-parse',
          '--verify',
          '--end-of-options',
          `${expectedCommitSha}^{tree}`,
        ])
      ).stdout.trim();
      if (resolvedTree !== expectedTreeSha) {
        throw new Error('Preserved candidate tree mismatch');
      }
      const baseAnc = await runGit(
        repo.repositoryPath,
        ['merge-base', '--is-ancestor', expectedBaseSha, expectedCommitSha],
        { allow: [1] },
      );
      if (baseAnc.code !== 0) {
        throw new Error('Preserved candidate does not descend from authorized baseSha');
      }
      await this.requirePeerHistory(repo.repositoryPath, input.requiredPeerShas, expectedCommitSha);
      const previous = await this.fetchPreviousReviewedSource(repo, input);
      if (previous !== null) {
        const prevAnc = await runGit(
          repo.repositoryPath,
          ['merge-base', '--is-ancestor', previous, expectedCommitSha],
          { allow: [1] },
        );
        if (prevAnc.code !== 0 && expectedBaseSha !== previous) {
          throw new Error(
            'Preserved candidate does not preserve previously reviewed rework ancestry',
          );
        }
      }
      const slot = await this.allocate(
        {
          tenantId: input.tenantId,
          runId: input.runId,
          taskId: input.taskId,
          attempt: input.attempt,
          branch,
          baseSha: expectedBaseSha,
          reviewedSha: null,
          role: 'worker',
          repositoryPath: repo.repositoryPath,
        },
        repo,
        previous,
      );
      this.store.saveAttempt({
        crewRunId: input.runId,
        tenantId: input.tenantId,
        taskId: input.taskId,
        attempt: input.attempt,
        baseSha: expectedBaseSha,
        reviewedSha: null,
        integratedSha: null,
        rescueRef: existing?.rescueRef ?? null,
        updatedAt: now(),
      });
      return slot;
    });
  }

  claimReview(input: ReviewClaim): Promise<WorktreeSlot> {
    return this.serial(async () => {
      const gitAttempt = expectedGitAttempt(input);
      const gitIdentity = {
        tenantId: input.tenantId,
        runId: input.runId,
        taskId: input.taskId,
        attempt: gitAttempt,
      };
      const branch = taskBranch(gitIdentity);
      const { repo } = this.requireRun(input);
      const existing = this.store.getAttempt(gitIdentity);
      const baseSha = existing?.baseSha ?? input.baseSha;
      const reviewedSha = existing?.reviewedSha ?? input.reviewedSha;
      if (
        !baseSha ||
        !reviewedSha ||
        !validSha(baseSha) ||
        !validSha(reviewedSha) ||
        (input.baseSha && input.baseSha !== baseSha) ||
        (input.reviewedSha && input.reviewedSha !== reviewedSha)
      )
        throw new Error('Review requires matching pinned commit coordinates');
      if (!(await optionalGitRef(repo.repositoryPath, reviewedSha))) {
        await runGit(
          repo.repositoryPath,
          [
            'fetch',
            '--progress',
            '--no-tags',
            '--no-recurse-submodules',
            'origin',
            `refs/heads/${branch}`,
          ],
          this.transferGitOptions(),
        );
      }
      if (
        baseSha === reviewedSha ||
        !(await gitIsAncestor(repo.repositoryPath, baseSha, reviewedSha))
      )
        throw new Error('Reviewed commit does not advance the task attempt base');
      if (!existing?.reviewedSha)
        this.store.saveAttempt({
          crewRunId: input.runId,
          tenantId: input.tenantId,
          taskId: input.taskId,
          attempt: gitAttempt,
          baseSha,
          reviewedSha,
          integratedSha: null,
          rescueRef: existing?.rescueRef ?? null,
          updatedAt: now(),
        });
      return this.allocate(
        {
          tenantId: input.tenantId,
          runId: input.runId,
          taskId: input.taskId,
          attempt: input.attempt,
          ...(input.sourceAttempt !== undefined ? { sourceAttempt: input.sourceAttempt } : {}),
          branch: null,
          baseSha,
          reviewedSha,
          role: 'reviewer',
          repositoryPath: repo.repositoryPath,
        },
        repo,
        null,
      );
    });
  }

  private slotLease(slot: WorktreeSlot, role?: WorktreeSlot['role']) {
    const occupied = this.slots.get(slot.leaseId);
    if (!occupied || occupied.slot.path !== slot.path || (role && occupied.slot.role !== role))
      throw new GitGuardError('STALE_WORKTREE_SLOT', 'The worktree slot lease is no longer held');
    const lease = readSlotLease(occupied.leasePath);
    if (lease?.leaseId !== slot.leaseId || lease.ownerPid !== process.pid)
      throw new GitGuardError('STALE_WORKTREE_SLOT', 'The worktree slot lease is no longer held');
    return { occupied, lease };
  }

  recordProviderProcess(slot: WorktreeSlot, pid: SlotLease['providerPid']): void {
    const {
      occupied: { leasePath },
      lease,
    } = this.slotLease(slot);
    if (
      pid === 'starting'
        ? providerProcessActive(lease) || bbDispatchActive(lease)
        : lease.providerPid !== 'starting'
    )
      throw new GitGuardError(
        'STALE_WORKTREE_SLOT',
        'Unsafe provider launch for this worktree lease',
      );
    if (typeof pid === 'number' && !validPid(pid)) throw new Error('Invalid provider PID');

    // Publish the launch marker before spawn. A supervisor killed between
    // spawn and PID publication leaves a quarantined lease with no stop proof.
    replaceSlotLease(leasePath, { ...lease, providerPid: pid });
  }

  recordBbDispatch(slot: WorktreeSlot, dispatch: BbThreadDispatch): void {
    const {
      occupied: { leasePath },
      lease,
    } = this.slotLease(slot);
    if (!validBbDispatch(dispatch)) throw new Error('Invalid BB thread dispatch');
    const previous = lease.bbDispatch;
    const allowed =
      dispatch.state === 'dispatching'
        ? !bbDispatchActive(lease) && !providerProcessActive(lease)
        : previous?.executable === dispatch.executable &&
          (dispatch.state === 'spawned'
            ? previous.state === 'dispatching' &&
              (previous.threadId === undefined || previous.threadId === dispatch.threadId)
            : previous.state === 'spawned' && previous.threadId === dispatch.threadId);
    if (!allowed)
      throw new GitGuardError('STALE_WORKTREE_SLOT', 'Unsafe BB dispatch for this worktree lease');
    replaceSlotLease(leasePath, { ...lease, bbDispatch: dispatch });
  }

  private async held(slot: WorktreeSlot, role?: WorktreeSlot['role']) {
    const { occupied, lease } = this.slotLease(slot, role);
    if (occupied.repairRecovery)
      throw new RetainedWorktreeRecoveryError(
        occupied.repairRecovery.rescueRef,
        occupied.repairRecovery.indexRescueRef,
      );
    if (providerProcessActive(lease) || bbDispatchActive(lease))
      throw new UnsettledWorktreeSlotError();
    try {
      if (
        (await worktreeGitDir(occupied.slot.path, occupied.slot.repositoryPath)) !== occupied.gitDir
      )
        throw new Error('The worktree Git metadata no longer matches the leased slot');
    } catch (error) {
      if (role === 'reviewer')
        throw new GitGuardError(
          'REVIEWER_MODIFIED_TREE',
          'Reviewer changed Git metadata and the worktree was quarantined',
        );
      throw error;
    }
    return occupied;
  }

  private async remove(occupied: OccupiedSlot, force: boolean) {
    const { slot, leasePath } = occupied;
    await runGit(slot.repositoryPath, [
      'worktree',
      'remove',
      ...(force ? ['--force'] : []),
      '--',
      slot.path,
    ]);
    await unlink(leasePath);
    this.slots.delete(slot.leaseId);
  }

  /** Restore only pinned local edits for this task on the unchanged base. */
  restoreRescue(input: WorktreeSlot, source: string | { assignmentId: string }): Promise<boolean> {
    return this.serial(async () => {
      const { slot, previousReviewedSha } = await this.held(input, 'worker');
      if (!slot.attempt || previousReviewedSha) return false;
      const ref = `refs/postbox/rescue/${slot.runId}/${taskRefSegment(slot.taskId)}/${slot.attempt - 1}`;
      let pin: string;
      if (typeof source === 'string') pin = source;
      else {
        const prior = this.store.getAttempt({ ...slot, attempt: 0 });
        if (
          slot.attempt !== 1 ||
          prior?.tenantId !== slot.tenantId ||
          prior.crewRunId !== slot.runId ||
          prior.taskId !== slot.taskId ||
          prior.attempt !== 0 ||
          prior.rescueRef !== ref ||
          prior.baseSha !== slot.baseSha ||
          prior.reviewedSha ||
          !prior.rescuePin ||
          prior.rescuePin.assignmentId !== source.assignmentId
        )
          return false;
        pin = prior.rescuePin.sha;
      }
      if (!validSha(pin)) return false;
      if ((await optionalGitRef(slot.repositoryPath, ref)) !== pin) {
        // A capped review advances once to needs_human and the explicit operator
        // retry advances again. Restore only edits; no checks or verdict carry over.
        if (slot.attempt < 2) return false;
        const prior = taskBranch({ ...slot, attempt: slot.attempt - 2 });
        if ((await optionalGitRef(slot.repositoryPath, `refs/heads/${prior}`)) !== pin)
          return false;
      }
      if ((await resolveGitCommit(slot.path, `${pin}^`)) !== slot.baseSha)
        throw new Error('Rescue base mismatch');
      await runGit(slot.path, ['restore', '--source', pin, '--worktree', '--', '.']);
      return true;
    });
  }

  /**
   * Preserve the exact committed candidate on a held clean worker slot BEFORE checks run.
   * Uses an immutable non-integrated local Git ref (zero old-OID update-ref) and an
   * owner-private durable local receipt (durability: 'local_only').
   */
  preserveCandidate(
    input: WorktreeSlot,
    metadata: {
      expectedCommitSha: string;
      repositoryId: string;
      originalProducerMemberId: string;
      originalProducerUserId: string;
      sourceDigest?: string;
      preservedAt?: string;
    },
  ): Promise<VerificationCandidateReceipt> {
    return this.serial(async () => {
      if (!validSha(metadata.expectedCommitSha)) {
        throw new Error('Invalid expected commit SHA for candidate preservation');
      }
      const { slot } = await this.held(input, 'worker');
      const branch = await runGit(slot.path, ['symbolic-ref', '--quiet', 'HEAD'], { allow: [1] });
      if (branch.stdout.trim() !== `refs/heads/${slot.branch}`)
        throw new GitGuardError(
          'NO_COMMITS_PRODUCED',
          'Worker must commit on the assigned task branch',
        );
      const commitSha = await verifyWorkerTree(slot.path, { baseSha: slot.baseSha });
      if (commitSha !== metadata.expectedCommitSha) {
        throw new Error('Candidate HEAD does not match expected commit SHA');
      }
      return preserveCommittedCandidate(this.home, slot.repositoryPath, {
        scopeId: slot.tenantId,
        runId: slot.runId,
        taskId: slot.taskId,
        workAttempt: slot.attempt,
        originalProducerMemberId: metadata.originalProducerMemberId,
        originalProducerUserId: metadata.originalProducerUserId,
        baseSha: slot.baseSha,
        commitSha,
        repositoryId: metadata.repositoryId,
        expectedSourceDigest: metadata.sourceDigest,
        preservedAt: metadata.preservedAt,
      });
    });
  }

  readPreservedCandidate(
    lookup: CandidateAttemptLookup,
  ): Promise<VerificationCandidateReceipt | null> {
    return readCandidateReceipt(this.home, lookup);
  }

  verifyPreservedCandidate(input: {
    expected: VerificationCandidateIdentity;
    repoScope?: string;
    repositoryPath?: string;
    repositoryId?: string;
  }): Promise<VerificationCandidateReceipt> {
    const repositoryPath =
      input.repositoryPath ??
      this.runs.get(runKey({ tenantId: input.expected.scopeId, runId: input.expected.runId }))
        ?.repositoryPath ??
      (input.repoScope ? join(this.home, 'repos', ...scopeParts(input.repoScope)) : undefined);
    if (!repositoryPath) {
      throw new Error('Repository path or scope required to verify preserved candidate');
    }
    return verifyCandidateArtifact(
      this.home,
      repositoryPath,
      input.expected,
      input.repositoryId ? { repositoryId: input.repositoryId } : undefined,
    );
  }

  /** The provider has settled. Never commit a switched branch or silently include a provider commit. */
  commitEdits(input: WorktreeSlot): Promise<string> {
    return this.serial(async () => {
      const { slot } = await this.held(input, 'worker');
      const branch = (await runGit(slot.path, ['symbolic-ref', 'HEAD'])).stdout.trim();
      if (
        branch !== `refs/heads/${slot.branch}` ||
        (await resolveGitCommit(slot.path, 'HEAD')) !== slot.baseSha
      )
        throw new Error('Worker changed the assigned branch or base');
      await runGit(slot.path, ['add', '--all', '--', '.']);
      await runGit(slot.path, [
        'commit',
        '-m',
        `Postbox task ${slot.taskId} attempt ${slot.attempt}`,
      ]);
      return resolveGitCommit(slot.path, 'HEAD');
    });
  }

  completeWork(
    input: WorktreeSlot,
    observe?: (record: Readonly<TaskAttemptGitRecord>) => Promise<void>,
  ): Promise<TaskAttemptGitRecord> {
    return this.serial(async () => {
      const occupied = await this.held(input, 'worker');
      const { slot, previousReviewedSha } = occupied;
      const head = await verifyWorkerTree(slot.path, {
        baseSha: slot.baseSha,
        previousReviewedSha,
      });
      const branch = await runGit(slot.path, ['symbolic-ref', '--quiet', 'HEAD'], { allow: [1] });
      if (branch.stdout.trim() !== `refs/heads/${slot.branch}`)
        throw new GitGuardError(
          'NO_COMMITS_PRODUCED',
          'Worker must commit on the assigned task branch',
        );
      const existing = this.store.getAttempt(slot);
      if (!existing) throw new Error('Worker slot is stale for this attempt');
      const reviewedSha = await sanitizeWorkerCommits(slot.path, slot.baseSha, head);
      if (reviewedSha === previousReviewedSha)
        throw new GitGuardError(
          'NO_REWORK_COMMIT',
          'Rework must advance the previously reviewed commit',
        );
      const record = { ...existing, reviewedSha, updatedAt: now() };
      await observe?.(record);
      this.store.saveAttempt(record);
      await this.remove(occupied, true);
      return record;
    });
  }

  verifySlot(input: WorktreeSlot): Promise<void> {
    return this.serial(async () => void (await this.held(input, input.role)));
  }

  completeReview(
    input: WorktreeSlot,
    decision: 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK',
    authorizePush?: () => Promise<void>,
  ): Promise<{ record: TaskAttemptGitRecord; integration: GitIntegrationResult | null }> {
    return this.serial(async () => {
      const occupied = await this.held(input, 'reviewer');
      const { slot } = occupied;
      const gitAttempt = expectedGitAttempt(slot);
      const existing = this.store.getAttempt({
        tenantId: slot.tenantId,
        runId: slot.runId,
        taskId: slot.taskId,
        attempt: gitAttempt,
      });
      if (!existing || !slot.reviewedSha || existing.reviewedSha !== slot.reviewedSha)
        throw new Error('Review slot is stale for this attempt');
      try {
        await verifyReviewerTree(slot.path, slot.reviewedSha);
      } catch (error) {
        if (error instanceof GitGuardError && error.code === 'REVIEWER_MODIFIED_TREE') {
          await this.remove(occupied, true);
          throw new ReleasedWorktreeSlotError(slot.leaseId, error);
        }
        throw error;
      }
      const { state } = this.requireRun(slot);
      const integration =
        decision === 'SHIP'
          ? await (authorizePush
              ? publishReviewedCommit(
                  slot.repositoryPath,
                  state.integrationBranch,
                  slot.reviewedSha,
                  authorizePush,
                  this.authentication,
                )
              : integrateReviewedCommit(
                  slot.repositoryPath,
                  state.integrationBranch,
                  slot.reviewedSha,
                ))
          : null;
      const record = { ...existing };
      if (integration?.kind === 'integrated') {
        record.integratedSha ??= integration.integrationSha;
        record.updatedAt = now();
        this.store.saveAttempt(record);
      }
      if (integration) {
        this.store.saveRun({
          ...state,
          integrationSha: integration.integrationSha,
          updatedAt: now(),
        });
      }
      await this.remove(occupied, true);
      return { record, integration };
    });
  }

  release(
    input: WorktreeSlot,
    options: { interrupted?: boolean } = {},
  ): Promise<TaskAttemptGitRecord | null> {
    return this.serial(async () => {
      const occupied = await this.held(input);
      const { slot } = occupied;
      const record =
        options.interrupted && slot.role === 'worker' ? await this.rescueWorker(slot) : null;
      await this.remove(occupied, options.interrupted === true || slot.role === 'reviewer');
      return record;
    });
  }

  /** Recover a named lease after the coordinator fences its assignment and its provider stops. */
  recoverInterrupted(
    input: AttemptIdentity & { leaseId?: string },
  ): Promise<TaskAttemptGitRecord | null> {
    return this.serial(async () => {
      taskBranch(input);
      const { repo } = this.requireRun(input);
      const root = join(this.home, 'worktrees', ...repo.scope);
      await ensureDirectory(root);
      const expectedAttempt = attemptKey(input);
      for (const name of await readdir(root)) {
        const index = /^\.slot-([1-9][0-9]*)\.lease$/.exec(name)?.[1];
        if (!index) continue;
        const leasePath = join(root, name);
        const lease = readSlotLease(leasePath);
        if (
          !lease ||
          attemptKey(lease) !== expectedAttempt ||
          (input.leaseId && input.leaseId !== lease.leaseId)
        )
          continue;
        const recovered = await this.recoverSlot(
          repo,
          join(root, `slot-${index}`),
          leasePath,
          lease,
        );
        if (recovered !== undefined) return recovered;
      }
      return null;
    });
  }

  private async recoverSlot(repo: BoundRun, path: string, leasePath: string, lease: SlotLease) {
    assertInactiveLease(lease);
    const branch = taskBranch(lease);
    const unlock = await lockSlotRecovery(repo.repositoryPath, lease.leaseId);
    try {
      const current = readSlotLease(leasePath);
      if (current?.leaseId !== lease.leaseId) return;
      assertInactiveLease(current);
      const dispatch = current.bbDispatch;
      if (dispatch?.state === 'spawned') {
        // The lease names the original CLI, but only execute a locally detected binary.
        const executable = await this.detectBbExecutable().catch(() => null);
        if (
          executable !== dispatch.executable ||
          !(await probeBbThreadSettlement(executable, dispatch.threadId, path, repo.repositoryPath))
        )
          throw new GitGuardError('STALE_WORKTREE_SLOT', 'BB thread settlement is unverified');
      }
      if (!(await entry(path))) {
        const worktrees = await runGit(repo.repositoryPath, [
          'worktree',
          'list',
          '--porcelain',
          '-z',
        ]);
        if (worktrees.stdout.split('\0').includes(`worktree ${path}`))
          await runGit(repo.repositoryPath, ['worktree', 'remove', '--force', '--', path]);
        await unlink(leasePath);
        return null;
      }

      const slot: WorktreeSlot = {
        ...lease,
        path,
        repositoryPath: repo.repositoryPath,
        branch: lease.role === 'worker' ? branch : null,
      };
      const gitDir = await worktreeGitDir(path, repo.repositoryPath);
      const record = slot.role === 'worker' ? await this.rescueWorker(slot) : null;
      await this.remove({ slot, gitDir, leasePath, previousReviewedSha: null }, true);
      return record;
    } finally {
      await unlock();
    }
  }

  private async rescueWorker(slot: WorktreeSlot): Promise<TaskAttemptGitRecord> {
    const existing = this.store.getAttempt(slot);
    if (existing && existing.baseSha !== slot.baseSha)
      throw new GitGuardError('STALE_WORKTREE_SLOT', 'Worker slot is stale for this attempt');
    const rescueRef = `refs/postbox/rescue/${slot.runId}/${taskRefSegment(slot.taskId)}/${slot.attempt}`;
    const sha = await preserveRescueRef(slot.path, slot.repositoryPath, rescueRef);
    const record = {
      crewRunId: slot.runId,
      tenantId: slot.tenantId,
      taskId: slot.taskId,
      attempt: slot.attempt,
      baseSha: slot.baseSha,
      reviewedSha: existing?.reviewedSha ?? null,
      integratedSha: existing?.integratedSha ?? null,
      rescueRef,
      ...(slot.assignmentId && slot.attempt === 0 && sha !== slot.baseSha
        ? { rescuePin: { assignmentId: slot.assignmentId, sha } }
        : {}),
      updatedAt: now(),
    };
    this.store.saveAttempt(record);
    return record;
  }
}
