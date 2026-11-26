import { assertLegacyAccess } from './shared-access';
import type { Config } from '../config/config';
import { PostboxError } from '../domain/errors';
import type { ProjectSettings } from '../domain/types';
import type { Store } from '../store/store';
import { canonicalizeRepoPath } from './spawner';

/** Reject a max-workers value that is not a positive integer (null = "default"). */
function normalizeMaxWorkers(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 1) {
    throw new PostboxError('INVALID_BODY', 'maxParallelWorkers must be a positive integer or null');
  }
  return value;
}

/**
 * CRUD over per-project settings (feature 009 FR-002), keyed by the canonical
 * repo path. Paths are canonicalized with the exact same rules as the spawner
 * (reject null bytes, require absolute, resolve symlinks) so a settings write and
 * a run's resolved project key land on the identical row. The service stores and
 * returns the raw per-project value; folding in a run's override to get the
 * per-run effective cap is {@link CrewService}'s job (FR-006).
 */
export class CrewProjectsService {
  constructor(
    private readonly store: Store,
    private readonly config: Config,
  ) {}

  /** Canonicalize a repo path to its stable project key, identical to the spawner. */
  canonicalize(repoPath: string): string {
    return canonicalizeRepoPath(repoPath);
  }

  /**
   * The stored settings for a project (canonicalizing the path), or a default
   * row with `maxParallelWorkers: null` ("use the global default") when none
   * exists yet.
   */
  get(tenantId: string, repoPath: string): ProjectSettings {
    assertLegacyAccess(this.store, tenantId);
    const projectPath = this.canonicalize(repoPath);
    return (
      this.store.getProject(tenantId, projectPath) ?? {
        tenantId,
        projectPath,
        maxParallelWorkers: null,
      }
    );
  }

  /** Create or update a project's `max_parallel_workers` (canonicalizing the path). */
  upsert(tenantId: string, repoPath: string, maxParallelWorkers: number | null): ProjectSettings {
    assertLegacyAccess(this.store, tenantId);
    const projectPath = this.canonicalize(repoPath);
    const normalized = normalizeMaxWorkers(maxParallelWorkers);
    this.store.upsertProject({ tenantId, projectPath, maxParallelWorkers: normalized });
    return (
      this.store.getProject(tenantId, projectPath) ?? {
        tenantId,
        projectPath,
        maxParallelWorkers: normalized,
      }
    );
  }

  /** All known projects for the tenant (the settings scope picker). */
  list(tenantId: string): ProjectSettings[] {
    assertLegacyAccess(this.store, tenantId);
    return this.store.listProjects(tenantId);
  }

  /**
   * The effective per-project max workers: the stored value, or the engine
   * default when unset (FR-006/FR-007). This does NOT fold in a run's override —
   * the per-run effective cap lives in {@link CrewService}.
   */
  effectiveMaxWorkers(project: ProjectSettings): number {
    return project.maxParallelWorkers ?? this.config.defaultProjectMaxWorkers;
  }
}
