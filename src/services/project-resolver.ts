import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Resolves a repo path to its bb project id. `bb thread spawn` requires
 * `--project`, so a crew started from a bare repo path (the CLI/panel path, with
 * no calling thread to read it from) needs the project resolved here. Isolated
 * behind an interface like {@link Spawner}/{@link ThreadResolver} so it can be
 * faked in tests. Best-effort: returns `undefined` when nothing matches, leaving
 * the caller to fall back to an explicit project id (and the spawn to fail
 * *visibly* if neither is available).
 */
export interface ProjectResolver {
  resolve(repoPath: string): Promise<string | undefined>;
}

interface ProjectEntry {
  id: string;
  source?: Array<{ type?: string; path?: string }>;
}

export class BbCliProjectResolver implements ProjectResolver {
  constructor(private readonly bbBin: string = process.env.BB_CLI ?? 'bb') {}

  async resolve(repoPath: string): Promise<string | undefined> {
    const candidates = new Set<string>();
    const add = (p: string | undefined): void => {
      if (!p) return;
      try {
        candidates.add(realpathSync(p));
      } catch {
        candidates.add(p);
      }
    };
    add(repoPath);
    // A linked git worktree's common dir points at the MAIN repo's `.git`; its
    // parent is the main repo root, which is what's registered as a project
    // source. So a crew run in a worktree still resolves to its project.
    const commonDir = await this.gitCommonDir(repoPath);
    if (commonDir) add(dirname(commonDir));

    for (const project of await this.listProjects()) {
      for (const src of project.source ?? []) {
        if (src.type !== 'local_path' || !src.path) continue;
        let sp = src.path;
        try {
          sp = realpathSync(src.path);
        } catch {
          /* keep the raw path */
        }
        if (candidates.has(sp)) return project.id;
      }
    }
    return undefined;
  }

  private gitCommonDir(repoPath: string): Promise<string | null> {
    return new Promise((res) => {
      const child = spawn(
        'git',
        ['-C', repoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('error', () => res(null));
      child.on('close', (code) => res(code === 0 && out.trim() ? out.trim() : null));
    });
  }

  private listProjects(): Promise<ProjectEntry[]> {
    return new Promise((res) => {
      const child = spawn(this.bbBin, ['project', 'list', '--json'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('error', () => res([]));
      child.on('close', () => {
        try {
          const parsed = JSON.parse(out) as ProjectEntry[] | { projects?: ProjectEntry[] };
          res(Array.isArray(parsed) ? parsed : (parsed.projects ?? []));
        } catch {
          res([]);
        }
      });
    });
  }
}

/** Resolves from an in-memory `repoPath → projectId` map, no `bb`/`git` shelling. */
export class FakeProjectResolver implements ProjectResolver {
  constructor(private readonly byPath: Record<string, string> = {}) {}

  resolve(repoPath: string): Promise<string | undefined> {
    return Promise.resolve(this.byPath[repoPath]);
  }
}
