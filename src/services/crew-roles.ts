import { PostboxError } from '../domain/errors';
import { BUILTIN_ROLE_KEYS, type RoleDefinition, type RoleKind } from '../domain/types';
import type { Store } from '../store/store';
import { BUILTIN_ROLE_PRESETS } from './role-presets';
import { safeToken } from './spawner';

const VALID_KINDS: RoleKind[] = ['coordinator', 'worker', 'reviewer'];

/**
 * Validate and canonicalize a role's capability tags (feature 007 FR-001): each
 * tag must be a safe token, and duplicates are dropped while preserving first-
 * seen order. The engine never scores these — they only inform the planner.
 */
function normalizeTags(tags: string[]): string[] {
  if (!Array.isArray(tags)) {
    throw new PostboxError('INVALID_BODY', 'role tags must be an array of strings');
  }
  const deduped: string[] = [];
  for (const tag of tags) {
    safeToken(tag, 'tag');
    if (!deduped.includes(tag)) deduped.push(tag);
  }
  return deduped;
}

/**
 * CRUD + validation over the per-tenant role definitions (feature 006 FR-002).
 * Wraps the store's role methods, seeding the built-in presets on first read so
 * every tenant has planner/worker/reviewer, and enforcing the invariants: the
 * model is a safe token (null allowed), a built-in's kind/key cannot change, and
 * a custom role must be worker- or reviewer-kind (never a coordinator).
 */
export class CrewRolesService {
  constructor(private readonly store: Store) {}

  /** All role definitions for the tenant, built-ins seeded, sorted by key. */
  list(tenantId: string): RoleDefinition[] {
    this.ensureSeeded(tenantId);
    return this.store.listRoleDefinitions(tenantId);
  }

  /** A single role definition; throws NOT_FOUND if the key is unknown. */
  get(tenantId: string, key: string): RoleDefinition {
    this.ensureSeeded(tenantId);
    const def = this.store.getRoleDefinition(tenantId, key);
    if (!def) throw new PostboxError('NOT_FOUND', `unknown role: ${key}`);
    return def;
  }

  /**
   * Create or update a role definition. Validates the model/key tokens and kind,
   * rejects changing a built-in's kind, and requires custom roles to be worker-
   * or reviewer-kind.
   */
  upsert(tenantId: string, def: RoleDefinition): RoleDefinition {
    this.ensureSeeded(tenantId);
    safeToken(def.key, 'key');
    // An empty model means "use the run/default model" — normalize to null.
    // (Fastify's ajv coerces a JSON null in the model union to "", so without
    // this an operator can't clear a role's pinned model via the API or UI.)
    const model = def.model === '' ? null : def.model;
    if (model !== null) safeToken(model, 'model');
    if (!VALID_KINDS.includes(def.kind)) {
      throw new PostboxError('INVALID_BODY', `invalid role kind: ${def.kind}`);
    }
    if (typeof def.label !== 'string' || def.label.trim() === '') {
      throw new PostboxError('INVALID_BODY', 'role label is required');
    }
    const tags = normalizeTags(def.tags);

    const builtinKind = BUILTIN_ROLE_KEYS[def.key];
    if (builtinKind !== undefined) {
      if (def.kind !== builtinKind) {
        throw new PostboxError('FORBIDDEN', `cannot change kind of built-in role: ${def.key}`);
      }
    } else if (def.kind === 'coordinator') {
      throw new PostboxError('INVALID_BODY', 'custom roles must be worker- or reviewer-kind');
    }

    this.store.upsertRoleDefinition(tenantId, { ...def, model, tags });
    return this.get(tenantId, def.key);
  }

  /** Delete a custom role; built-in keys and unknown keys are rejected. */
  delete(tenantId: string, key: string): void {
    if (BUILTIN_ROLE_KEYS[key] !== undefined) {
      throw new PostboxError('FORBIDDEN', `built-in role cannot be deleted: ${key}`);
    }
    if (!this.store.getRoleDefinition(tenantId, key)) {
      throw new PostboxError('NOT_FOUND', `unknown role: ${key}`);
    }
    this.store.deleteRoleDefinition(tenantId, key);
  }

  /** Insert any built-in preset the tenant is missing, leaving edits intact. */
  private ensureSeeded(tenantId: string): void {
    for (const preset of BUILTIN_ROLE_PRESETS) {
      if (!this.store.getRoleDefinition(tenantId, preset.key)) {
        this.store.upsertRoleDefinition(tenantId, { ...preset });
      }
    }
  }
}
