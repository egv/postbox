import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, resolve, sep } from 'node:path';
import type { CrewWorkingContext } from '../domain/types';
import { PostboxError } from '../domain/errors';
import { buildRoleBrief } from './role-briefs';
import { logger } from '../obs/logger';

export interface SpawnRequest {
  crewRunId: string;
  tenantId: string;
  /** The member's role key (built-in slot or custom role key). */
  role: string;
  memberActorId: string;
  brief: string;
  workingContext: CrewWorkingContext;
  /** The role's prompt template (RoleDefinition.prompt), interpolated at spawn. */
  promptTemplate: string;
  /** The planner's available-roles roster block, injected at {roleRoster}. */
  roleRoster?: string | undefined;
  model?: string | undefined;
  /** Reasoning level id the model lists (e.g. low/medium/high/xhigh/max),
   *  passed to `bb thread spawn --reasoning-level`. */
  reasoningLevel?: string | undefined;
  /** bb provider id (e.g. `codex`, `claude-code`), passed to
   *  `bb thread spawn --provider`. Undefined uses bb's remembered provider. */
  provider?: string | undefined;
  /** Optional BB host id or machine name passed to `bb thread spawn --host`. */
  host?: string | undefined;
  /** Optional existing BB environment id passed to `bb thread spawn --environment`
   *  (e.g. pairing a reviewer or rework worker onto an existing worktree). */
  environmentId?: string | undefined;
  /** Optional host-specific checkout path when `isolation === "shared"` on a remote host. */
  hostRepoPath?: string | undefined;
  /** True when `repoPath` may live only on a remote BB host. */
  allowRemoteRepoPath?: boolean | undefined;
}

export interface SpawnResult {
  bbThreadId: string | null;
  environmentId?: string | null;
  host?: string | null;
}

/** A rejected launch is ambiguous unless the adapter proves no child was started. */
export class SpawnFailure extends PostboxError {
  constructor(
    readonly dispatch: 'not_started' | 'unknown',
    message: string,
    readonly prestartReason?: 'EAGAIN' | 'ENOMEM',
  ) {
    super('INTERNAL', message);
  }
}

/** Launches a crew member as a real bb agent. The interface isolates the launch
 *  mechanism so it can evolve without touching orchestration logic (research D8). */
export interface Spawner {
  spawn(request: SpawnRequest): Promise<SpawnResult>;
}

/**
 * Spawns a bb agent via the bb CLI. The exact subcommand/flags to start a
 * non-interactive agent with an injected goal is pinned against `bb guide`; the
 * role prompt and Postbox coordinates are passed via env so the agent can join
 * the bus as `memberActorId`.
 */
export class BbCliSpawner implements Spawner {
  private readonly repoRoots: string[];

  private readonly requireAllowlist: boolean;

  constructor(
    private readonly bbBin: string = process.env.BB_CLI ?? 'bb',
    private readonly postboxUrl: string = process.env.POSTBOX_URL ?? 'http://localhost:7000',
    repoRoots: string[] = parseRepoRoots(process.env.POSTBOX_REPO_ROOTS),
    // In multi-tenant mode an allowlist is mandatory (fail closed if absent).
    requireAllowlist: boolean = process.env.AUTH_MODE === 'multi',
    // The bb project crew threads are created in (bb thread spawn requires it).
    private readonly bbProject: string | undefined = process.env.POSTBOX_BB_PROJECT,
  ) {
    this.repoRoots = repoRoots;
    this.requireAllowlist = requireAllowlist;
  }

  spawn(request: SpawnRequest): Promise<SpawnResult> {
    try {
      return this.launch(request);
    } catch (err) {
      return Promise.reject(
        new SpawnFailure('not_started', err instanceof Error ? err.message : String(err)),
      );
    }
  }

  private launch(request: SpawnRequest): Promise<SpawnResult> {
    const repoPath = canonicalizeRepoPath(
      request.workingContext.repoPath,
      this.repoRoots,
      this.requireAllowlist,
    );
    // Isolation: shared → run in the repo as an unmanaged workspace; worktree →
    // a fresh git worktree environment off the base branch (research D9).
    // baseBranch/model are caller-influenced, so validate them as safe,
    // non-flag tokens before they reach the argv (no CLI option injection).
    const explicitEnvironmentId = request.environmentId
      ? safeToken(request.environmentId, 'environmentId')
      : undefined;
    const sharedEnvironmentPath = request.hostRepoPath
      ? validateRemoteRepoPath(request.hostRepoPath)
      : repoPath;
    const managedWorktree =
      !explicitEnvironmentId && request.workingContext.isolation === 'worktree';
    const envArgs = explicitEnvironmentId
      ? ['--environment', explicitEnvironmentId]
      : managedWorktree
        ? [
            '--new-environment',
            'worktree',
            '--base-branch',
            safeRef(request.workingContext.baseBranch ?? 'main', 'baseBranch'),
          ]
        : ['--environment', sharedEnvironmentPath];
    // BB starts managed/explicit-environment sessions in their own checkout, not in the CLI cwd.
    const goal = buildRoleBrief({
      prompt: request.promptTemplate,
      crewRunId: request.crewRunId,
      workingContextPath: explicitEnvironmentId || managedWorktree ? '.' : sharedEnvironmentPath,
      brief: request.brief,
      roleRoster: request.roleRoster,
    });
    // A per-role provider lets one crew mix providers (e.g. coordinator on
    // claude-code, workers on codex). Without it bb resolves the project's
    // remembered provider, so a cross-provider model would land on the wrong one.
    const providerArgs = request.provider
      ? ['--provider', safeToken(request.provider, 'provider')]
      : [];
    const modelArgs = request.model ? ['--model', safeModel(request.model, 'model')] : [];
    const reasoningArgs = request.reasoningLevel
      ? ['--reasoning-level', safeToken(request.reasoningLevel, 'reasoningLevel')]
      : [];
    // Parent the new thread to this process's bb thread only when the engine is
    // itself running inside one (BB_THREAD_ID set); otherwise bb rejects
    // --parent-self. The engine normally runs standalone, so this is usually off.
    const parentArgs = process.env.BB_THREAD_ID ? ['--parent-self'] : [];
    // `bb thread spawn` requires --project. Prefer the per-run project resolved at
    // start (from the calling thread or the repo path); fall back to the process
    // env only as a last resort. If neither is set the spawn fails — and now does
    // so visibly (the close handler rejects), rather than hanging in "spawning".
    const project = request.workingContext.bbProject ?? this.bbProject;
    const projectArgs = project ? ['--project', safeToken(project, 'bbProject')] : [];
    const safeHostArg = request.host ? safeHost(request.host, 'host') : undefined;
    const hostArgs = safeHostArg ? ['--host', safeHostArg] : [];
    const args = [
      'thread',
      'spawn',
      '--json',
      '--visibility',
      'hidden',
      ...parentArgs,
      ...projectArgs,
      ...hostArgs,
      '--title',
      `postbox ${request.role} ${request.crewRunId}`,
      '--prompt-file',
      '-',
      ...envArgs,
      ...providerArgs,
      ...modelArgs,
      ...reasoningArgs,
    ];
    const spawnCwd =
      (request.allowRemoteRepoPath || safeHostArg) && !existsSync(repoPath)
        ? process.cwd()
        : repoPath;
    return new Promise<SpawnResult>((resolvePromise, reject) => {
      const child = spawn(this.bbBin, args, {
        cwd: spawnCwd,
        env: {
          ...process.env,
          POSTBOX_URL: this.postboxUrl,
          POSTBOX_ACTOR: request.memberActorId,
          POSTBOX_CREW_RUN: request.crewRunId,
          POSTBOX_ROLE: request.role,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // Pass the role goal as the thread's initial prompt via stdin (avoids
      // shell interpolation of the prompt text). Handle EPIPE so a child that
      // exits early rejects the promise instead of crashing the process.
      let inputError: Error | undefined;
      child.stdin.on('error', (err: Error) => {
        inputError = err;
      });
      child.stdin.end(goal);
      let out = '';
      let errOut = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (errOut += d.toString()));
      child.on('error', (err: NodeJS.ErrnoException) => {
        const neverInvoked = child.pid === undefined;
        const resourcePressure =
          err.code === 'EAGAIN' || err.code === 'ENOMEM' ? err.code : undefined;
        reject(
          new SpawnFailure(
            neverInvoked ? 'not_started' : 'unknown',
            err.message,
            neverInvoked ? resourcePressure : undefined,
          ),
        );
      });
      child.on('close', (code) => {
        const bbThreadId = parseThreadId(out);
        if (code !== 0 || bbThreadId === null || inputError) {
          // Reject (do not resolve with a null id): the caller marks the member
          // failed and records the reason on the run, so a failed spawn is never
          // an invisible "spawning forever" (e.g. a missing/invalid --project).
          const detail = errOut.trim() || out.trim();
          reject(
            new SpawnFailure(
              'unknown',
              `bb thread spawn (${request.role}) exited ${code ?? 'null'}${
                bbThreadId === null && code === 0 ? ' with no thread id in output' : ''
              }${detail ? `: ${detail}` : ''}`,
            ),
          );
          return;
        }
        const environmentId = parseEnvironmentId(out) ?? explicitEnvironmentId;
        logger.info(
          {
            role: request.role,
            memberActorId: request.memberActorId,
            bbThreadId,
            ...(safeHostArg ? { host: safeHostArg } : {}),
            ...(environmentId ? { environmentId } : {}),
          },
          'spawned crew member',
        );
        resolvePromise({
          bbThreadId,
          ...(environmentId ? { environmentId } : {}),
          ...(safeHostArg ? { host: safeHostArg } : {}),
        });
      });
    });
  }
}

/** Extract the new thread id from `bb thread spawn --json` output, tolerating
 *  minor shape differences across bb versions. */
function parseThreadId(out: string): string | null {
  try {
    const parsed = JSON.parse(out) as {
      id?: string;
      threadId?: string;
      thread?: { id?: string };
    };
    const id = parsed.id ?? parsed.threadId ?? parsed.thread?.id;
    return typeof id === 'string' && /^[A-Za-z0-9_:]{1,100}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Extract `environmentId` from `bb thread spawn --json` output when present. */
function parseEnvironmentId(out: string): string | null {
  try {
    const parsed = JSON.parse(out) as {
      environmentId?: string;
      thread?: { environmentId?: string };
      environment?: { id?: string };
    };
    const id = parsed.environmentId ?? parsed.thread?.environmentId ?? parsed.environment?.id;
    return typeof id === 'string' && /^[A-Za-z0-9_.:/-]{1,100}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Parse POSTBOX_REPO_ROOTS (OS-path-separated) into a canonical allowlist. */
export function parseRepoRoots(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(delimiter)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => resolve(p));
}

/** Resolve symlinks when the path exists; fall back to the lexical path
 *  (e.g. not-yet-created dirs) so validation still runs. */
function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Canonicalize an operator-supplied repo path before using it as a child cwd /
 * `--environment`. Rejects null bytes and relative paths. When `requireAllowlist`
 * is set (multi-tenant mode) an allowlist MUST be configured — absence fails
 * closed. When roots are configured, the path (with symlinks resolved on both
 * sides, to defeat symlink escapes) MUST live within an approved root.
 */
export function canonicalizeRepoPath(
  repoPath: string,
  repoRoots: string[] = [],
  requireAllowlist = false,
): string {
  if (repoPath.includes('\0')) {
    throw new PostboxError('INVALID_BODY', 'repoPath contains a null byte');
  }
  if (!isAbsolute(repoPath)) {
    throw new PostboxError('INVALID_BODY', 'repoPath must be an absolute path');
  }
  if (requireAllowlist && repoRoots.length === 0) {
    throw new PostboxError('FORBIDDEN', 'POSTBOX_REPO_ROOTS must be configured');
  }
  const real = realOrResolved(resolve(repoPath));
  if (repoRoots.length > 0) {
    const realRoots = repoRoots.map(realOrResolved);
    const allowed = realRoots.some((root) => real === root || real.startsWith(root + sep));
    if (!allowed) {
      throw new PostboxError('FORBIDDEN', 'repoPath is outside the allowed roots');
    }
  }
  return real;
}

/** A git ref: letters/digits/._/- only, no leading '-' (cannot be read as a flag). */
export function safeRef(value: string, field: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(value) || value.startsWith('-')) {
    throw new PostboxError('INVALID_BODY', `invalid ${field}`);
  }
  return value;
}

/** A model/opaque token: safe charset, no leading '-'. */
export function safeToken(value: string, field: string): string {
  if (!/^[A-Za-z0-9._:/-]+$/.test(value) || value.startsWith('-')) {
    throw new PostboxError('INVALID_BODY', `invalid ${field}`);
  }
  return value;
}

/**
 * A model id: like {@link safeToken} but also allows the `[` and `]` of bb's
 * context-window model ids (e.g. `opus[1m]`, `claude-fable-5[1m]`). Still no
 * leading '-' and no shell/whitespace metacharacters, so it is a safe argv token.
 */
export function safeModel(value: string, field: string): string {
  if (!/^[A-Za-z0-9._:/[\]-]+$/.test(value) || value.startsWith('-')) {
    throw new PostboxError('INVALID_BODY', `invalid ${field}`);
  }
  return value;
}

/**
 * A BB host id or machine name (e.g. `host_ajja5ehcxs`, `Gennady’s MacBook Pro`):
 * passed as a single argv element with `shell: false`, so spaces and Unicode
 * punctuation are safe, while leading `-` (CLI flag injection), control chars,
 * and empty/oversize strings are rejected.
 */
export function safeHost(value: string, field = 'host'): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 128 ||
    trimmed.startsWith('-') ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new PostboxError('INVALID_BODY', `invalid ${field}`);
  }
  return trimmed;
}

/** Validate an absolute POSIX path targeting a remote BB host checkout. */
export function validateRemoteRepoPath(repoPath: string): string {
  if (repoPath.includes('\0') || /[\u0000-\u001f\u007f]/.test(repoPath)) {
    throw new PostboxError('INVALID_BODY', 'repoPath contains invalid characters');
  }
  if (!repoPath.startsWith('/') || repoPath.startsWith('-')) {
    throw new PostboxError('INVALID_BODY', 'repoPath must be an absolute path');
  }
  return repoPath;
}

/** Records spawn requests and never launches a process (tests drive the agents). */
export class FakeSpawner implements Spawner {
  readonly requests: SpawnRequest[] = [];
  private counter = 0;

  constructor(private readonly options: { assignEnvironmentIds?: boolean } = {}) {}

  spawn(request: SpawnRequest): Promise<SpawnResult> {
    this.requests.push(request);
    this.counter += 1;
    const environmentId =
      request.environmentId ??
      (this.options.assignEnvironmentIds && request.workingContext.isolation === 'worktree'
        ? `fake-env-${this.counter}`
        : undefined);
    return Promise.resolve({
      bbThreadId: `fake-thread-${this.counter}`,
      ...(environmentId ? { environmentId } : {}),
      ...(request.host ? { host: request.host } : {}),
    });
  }
}
