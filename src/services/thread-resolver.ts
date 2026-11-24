import { spawn } from 'node:child_process';
import { PostboxError } from '../domain/errors';
import { canonicalizeRepoPath, parseRepoRoots, safeToken } from './spawner';

export interface ThreadResolveResult {
  /** The thread's working repo, canonicalized and confined to the allowlist. */
  repoPath: string;
  /** The thread's bb project id (for `bb thread spawn --project`), if present. */
  projectId?: string;
}

/** Resolves the working repo of a bb thread from its id. Mirrors {@link Spawner}:
 *  the resolution mechanism is isolated behind an interface so it can evolve (and
 *  be faked in tests) without touching the route or orchestration logic. */
export interface ThreadResolver {
  resolve(threadId: string, signal?: AbortSignal): Promise<ThreadResolveResult>;
}

/**
 * Resolves a thread's repo via the bb CLI: `bb thread show <threadId> --json`
 * returns the thread's environment, whose `environment.path` is the working repo.
 * The `threadId` is a caller-influenced value, so it is validated as a safe,
 * non-flag token before it reaches the argv (no CLI option injection); the
 * resolved path is canonicalized and confined to the allowlist exactly as the
 * spawner confines operator-supplied repo paths.
 */
export class BbCliThreadResolver implements ThreadResolver {
  private readonly repoRoots: string[];

  private readonly requireAllowlist: boolean;

  constructor(
    private readonly bbBin: string = process.env.BB_CLI ?? 'bb',
    repoRoots: string[] = parseRepoRoots(process.env.POSTBOX_REPO_ROOTS),
    // In multi-tenant mode an allowlist is mandatory (fail closed if absent),
    // matching the spawner.
    requireAllowlist: boolean = process.env.AUTH_MODE === 'multi',
  ) {
    this.repoRoots = repoRoots;
    this.requireAllowlist = requireAllowlist;
  }

  async resolve(threadId: string, signal?: AbortSignal): Promise<ThreadResolveResult> {
    // Validate before the token reaches argv so a value like `--foo` can neither
    // be read as a flag nor inject an argument.
    const safeThreadId = safeToken(threadId, 'threadId');
    const out = await this.runThreadShow(safeThreadId, signal);
    const path = parseEnvironmentPath(out);
    if (path === null) {
      throw new PostboxError('NOT_FOUND', `could not resolve the repo for thread ${safeThreadId}`);
    }
    // Confine the resolved path (null-byte/absolute/symlink/allowlist) just like
    // an operator-supplied repoPath, so a from-thread start can never touch a
    // repo outside the approved roots.
    const projectId = parseProjectId(out);
    return {
      repoPath: canonicalizeRepoPath(path, this.repoRoots, this.requireAllowlist),
      ...(projectId ? { projectId } : {}),
    };
  }

  /** Runs `bb thread show <threadId> --json` and returns stdout. Rejects with a
   *  typed error when bb exits non-zero (unknown/unresolvable thread). */
  private runThreadShow(safeThreadId: string, signal?: AbortSignal): Promise<string> {
    const args = ['thread', 'show', safeThreadId, '--json'];
    return new Promise<string>((resolvePromise, reject) => {
      const child = spawn(this.bbBin, args, { signal, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let errOut = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (errOut += d.toString()));
      child.on('error', (err) => reject(err));
      child.on('close', (code) => {
        if (code !== 0) {
          reject(
            new PostboxError(
              'NOT_FOUND',
              `bb thread show ${safeThreadId} exited with code ${code ?? 'null'}${
                errOut.trim() ? `: ${errOut.trim()}` : ''
              }`,
            ),
          );
          return;
        }
        resolvePromise(out);
      });
    });
  }
}

/** Extract `environment.path` from `bb thread show --json` output, tolerating
 *  minor shape differences across bb versions. */
function parseEnvironmentPath(out: string): string | null {
  try {
    const parsed = JSON.parse(out) as {
      environment?: { path?: string };
      environmentPath?: string;
    };
    return parsed.environment?.path ?? parsed.environmentPath ?? null;
  } catch {
    return null;
  }
}

/** Extract the thread's bb project id from `bb thread show --json` output. */
function parseProjectId(out: string): string | null {
  try {
    const parsed = JSON.parse(out) as {
      thread?: { projectId?: string };
      projectId?: string;
    };
    return parsed.thread?.projectId ?? parsed.projectId ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolves threads from an in-memory `threadId → repoPath` map without shelling
 * `bb`. It applies the same token validation and path confinement as
 * {@link BbCliThreadResolver}, so tests exercise the real safety checks while the
 * map stands in for the `bb thread show` output.
 */
export class FakeThreadResolver implements ThreadResolver {
  private readonly paths: Map<string, string>;

  private readonly projects: Map<string, string>;

  private readonly repoRoots: string[];

  private readonly requireAllowlist: boolean;

  constructor(
    paths: Record<string, string> | Map<string, string> = {},
    repoRoots: string[] = [],
    requireAllowlist = false,
    projects: Record<string, string> | Map<string, string> = {},
  ) {
    this.paths = paths instanceof Map ? new Map(paths) : new Map(Object.entries(paths));
    this.projects = projects instanceof Map ? new Map(projects) : new Map(Object.entries(projects));
    this.repoRoots = repoRoots;
    this.requireAllowlist = requireAllowlist;
  }

  async resolve(threadId: string): Promise<ThreadResolveResult> {
    const safeThreadId = safeToken(threadId, 'threadId');
    const path = this.paths.get(safeThreadId);
    if (path === undefined) {
      throw new PostboxError('NOT_FOUND', `unknown thread ${safeThreadId}`);
    }
    const projectId = this.projects.get(safeThreadId);
    return {
      repoPath: canonicalizeRepoPath(path, this.repoRoots, this.requireAllowlist),
      ...(projectId ? { projectId } : {}),
    };
  }
}
