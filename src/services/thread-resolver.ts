import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { PostboxError } from '../domain/errors';
import { canonicalizeRepoPath, parseRepoRoots, safeHost, safeToken } from './spawner';

export interface ThreadResolveResult {
  /** The thread's working repo, canonicalized and confined to the allowlist. */
  repoPath: string;
  /** The thread's bb project id (for `bb thread spawn --project`), if present. */
  projectId?: string;
  /** Default BB host id when the thread's repo lives on a remote BB host. */
  defaultHost?: string;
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
 * When the calling thread runs on a remote BB host whose checkout path does not
 * exist locally on the engine host, resolves either the project's local source
 * checkout (if registered locally) or carries `defaultHost` so crew spawns target
 * that remote BB host cleanly.
 */
export class BbCliThreadResolver implements ThreadResolver {
  private readonly repoRoots: string[];

  private readonly requireAllowlist: boolean;

  constructor(
    private readonly bbBin: string = process.env.BB_CLI ?? 'bb',
    repoRoots: string[] = parseRepoRoots(process.env.POSTBOX_REPO_ROOTS),
    requireAllowlist: boolean = process.env.AUTH_MODE === 'multi',
  ) {
    this.repoRoots = repoRoots;
    this.requireAllowlist = requireAllowlist;
  }

  async resolve(threadId: string, signal?: AbortSignal): Promise<ThreadResolveResult> {
    const safeThreadId = safeToken(threadId, 'threadId');
    const out = await this.runThreadShow(safeThreadId, signal);
    const path = parseEnvironmentPath(out);
    if (path === null) {
      throw new PostboxError('NOT_FOUND', `could not resolve the repo for thread ${safeThreadId}`);
    }
    const projectId = parseProjectId(out);
    const hostId = parseEnvironmentHostId(out);
    if (hostId && !existsSync(path) && !this.requireAllowlist && this.repoRoots.length === 0) {
      const safeDefaultHost = safeHost(hostId, 'hostId');
      const localSource = projectId
        ? await this.findLocalProjectSource(projectId, signal)
        : undefined;
      if (localSource) {
        return {
          repoPath: canonicalizeRepoPath(localSource.path, this.repoRoots, this.requireAllowlist),
          ...(projectId ? { projectId } : {}),
          defaultHost: safeDefaultHost,
        };
      }
      return {
        repoPath: canonicalizeRepoPath(path, this.repoRoots, this.requireAllowlist),
        ...(projectId ? { projectId } : {}),
        defaultHost: safeDefaultHost,
      };
    }
    return {
      repoPath: canonicalizeRepoPath(path, this.repoRoots, this.requireAllowlist),
      ...(projectId ? { projectId } : {}),
    };
  }

  private findLocalProjectSource(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<{ path: string; isDefault?: boolean } | undefined> {
    return new Promise((res) => {
      const child = spawn(this.bbBin, ['project', 'list', '--json'], {
        signal,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('error', () => res(undefined));
      child.on('close', (code) => {
        if (code !== 0) {
          res(undefined);
          return;
        }
        try {
          type RawProject = {
            id?: string;
            sources?: Array<{ type?: string; path?: string; isDefault?: boolean }>;
            source?: Array<{ type?: string; path?: string; isDefault?: boolean }>;
          };
          const parsed = JSON.parse(out) as RawProject[] | { projects?: RawProject[] };
          const list = Array.isArray(parsed) ? parsed : (parsed.projects ?? []);
          const proj = list.find((p) => p.id === projectId);
          for (const src of proj?.sources ?? proj?.source ?? []) {
            if (src.type === 'local_path' && src.path && existsSync(src.path)) {
              res({
                path: src.path,
                ...(src.isDefault !== undefined ? { isDefault: src.isDefault } : {}),
              });
              return;
            }
          }
        } catch {
          /* ignore */
        }
        res(undefined);
      });
    });
  }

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

function parseEnvironmentHostId(out: string): string | null {
  try {
    const parsed = JSON.parse(out) as {
      environment?: { hostId?: string };
      hostId?: string;
    };
    return parsed.environment?.hostId ?? parsed.hostId ?? null;
  } catch {
    return null;
  }
}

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

export class FakeThreadResolver implements ThreadResolver {
  private readonly paths: Map<string, string>;

  private readonly projects: Map<string, string>;

  private readonly defaultHosts: Map<string, string>;

  private readonly repoRoots: string[];

  private readonly requireAllowlist: boolean;

  constructor(
    paths: Record<string, string> | Map<string, string> = {},
    repoRoots: string[] = [],
    requireAllowlist = false,
    projects: Record<string, string> | Map<string, string> = {},
    defaultHosts: Record<string, string> | Map<string, string> = {},
  ) {
    this.paths = paths instanceof Map ? new Map(paths) : new Map(Object.entries(paths));
    this.projects = projects instanceof Map ? new Map(projects) : new Map(Object.entries(projects));
    this.defaultHosts =
      defaultHosts instanceof Map ? new Map(defaultHosts) : new Map(Object.entries(defaultHosts));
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
    const defaultHost = this.defaultHosts.get(safeThreadId);
    return {
      repoPath: canonicalizeRepoPath(path, this.repoRoots, this.requireAllowlist),
      ...(projectId ? { projectId } : {}),
      ...(defaultHost ? { defaultHost: safeHost(defaultHost, 'defaultHost') } : {}),
    };
  }
}
