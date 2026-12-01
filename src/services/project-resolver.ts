import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProjectHostSource } from '../domain/types';

/**
 * Resolves a repo path to its bb project id (and registered host sources).
 * `bb thread spawn` requires `--project`, so a crew started from a bare repo
 * path needs the project resolved here. Isolated behind an interface like
 * {@link Spawner}/{@link ThreadResolver} so it can be faked in tests.
 */
export interface ProjectResolver {
  resolve(repoPath: string): Promise<string | undefined>;
  resolveProjectHosts?(input: {
    bbProject?: string | undefined;
    repoPath?: string | undefined;
  }): Promise<ProjectHostSource[] | undefined>;
}

interface ProjectSourceEntry {
  type?: string;
  hostId?: string;
  path?: string;
  isDefault?: boolean;
}

interface ProjectEntry {
  id: string;
  sources?: ProjectSourceEntry[];
  source?: ProjectSourceEntry[];
}

interface MachineEntry {
  id?: string;
  hostId?: string;
  name?: string;
}

export class BbCliProjectResolver implements ProjectResolver {
  constructor(private readonly bbBin: string = process.env.BB_CLI ?? 'bb') {}

  async resolve(repoPath: string): Promise<string | undefined> {
    const candidates = await this.pathCandidates(repoPath);
    for (const project of await this.listProjects()) {
      for (const src of project.sources ?? project.source ?? []) {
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

  async resolveProjectHosts(input: {
    bbProject?: string | undefined;
    repoPath?: string | undefined;
  }): Promise<ProjectHostSource[] | undefined> {
    const projects = await this.listProjects();
    if (projects.length === 0) return undefined;
    let matched: ProjectEntry | undefined;
    if (input.bbProject) {
      matched = projects.find((p) => p.id === input.bbProject);
    }
    if (!matched && input.repoPath) {
      const candidates = await this.pathCandidates(input.repoPath);
      matched = projects.find((p) =>
        (p.sources ?? p.source ?? []).some((src) => {
          if (src.type !== 'local_path' || !src.path) return false;
          let sp = src.path;
          try {
            sp = realpathSync(src.path);
          } catch {
            /* keep raw path */
          }
          return candidates.has(sp);
        }),
      );
    }
    if (!matched) return undefined;
    const rawSources = (matched.sources ?? matched.source ?? []).filter(
      (s): s is Required<Pick<ProjectSourceEntry, 'hostId' | 'path'>> & ProjectSourceEntry =>
        s.type === 'local_path' && typeof s.hostId === 'string' && typeof s.path === 'string',
    );
    if (rawSources.length === 0) return undefined;
    const machineNames = await this.listMachineNames();
    return rawSources.map((src) => {
      const hostName = machineNames.get(src.hostId);
      return {
        hostId: src.hostId,
        ...(hostName ? { hostName } : {}),
        repoPath: src.path,
        ...(src.isDefault !== undefined ? { isDefault: src.isDefault } : {}),
      };
    });
  }

  private async pathCandidates(repoPath: string): Promise<Set<string>> {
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
    const commonDir = await this.gitCommonDir(repoPath);
    if (commonDir) add(dirname(commonDir));
    return candidates;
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

  private listMachineNames(): Promise<Map<string, string>> {
    return new Promise((res) => {
      const child = spawn(this.bbBin, ['machine', 'list', '--json'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('error', () => res(new Map()));
      child.on('close', () => {
        const names = new Map<string, string>();
        try {
          const parsed = JSON.parse(out) as
            MachineEntry[] | { machines?: MachineEntry[]; hosts?: MachineEntry[] };
          const entries = Array.isArray(parsed) ? parsed : (parsed.machines ?? parsed.hosts ?? []);
          for (const entry of entries) {
            const id = entry.id ?? entry.hostId;
            if (typeof id === 'string' && typeof entry.name === 'string' && entry.name.trim()) {
              names.set(id, entry.name.trim());
            }
          }
        } catch {
          /* ignore */
        }
        res(names);
      });
    });
  }
}

/** Resolves from an in-memory `repoPath → projectId` map, no `bb`/`git` shelling. */
export class FakeProjectResolver implements ProjectResolver {
  constructor(
    private readonly byPath: Record<string, string> = {},
    private readonly hostsByProject: Record<string, ProjectHostSource[]> = {},
  ) {}

  resolve(repoPath: string): Promise<string | undefined> {
    return Promise.resolve(this.byPath[repoPath]);
  }

  resolveProjectHosts(input: {
    bbProject?: string | undefined;
    repoPath?: string | undefined;
  }): Promise<ProjectHostSource[] | undefined> {
    const projectId = input.bbProject ?? (input.repoPath ? this.byPath[input.repoPath] : undefined);
    return Promise.resolve(projectId ? this.hostsByProject[projectId] : undefined);
  }
}
