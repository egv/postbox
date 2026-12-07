import { assertLegacyAccess } from './shared-access';
import { PostboxError } from '../domain/errors';
import { BUILTIN_ROLE_KEYS, type RoleDefinition, type RoleKind } from '../domain/types';
import type { Store } from '../store/store';
import { BUILTIN_ROLE_PRESETS, isLegacyBuiltinPrompt } from './role-presets';
import { safeHost, safeModel, safeToken } from './spawner';

const VALID_KINDS: RoleKind[] = ['coordinator', 'worker', 'reviewer'];

const LEGACY_BUILTIN_DESCRIPTIONS = new Set([
  'Claims ready tasks, implements them against the spec, and runs npm test.',
]);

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

  /**
   * All role definitions at a scope, sorted by key. Global scope (the default)
   * seeds the built-ins; a project scope returns only that project's override
   * rows (the merged/effective view is {@link resolveForProject}).
   */
  list(tenantId: string, projectPath = ''): RoleDefinition[] {
    assertLegacyAccess(this.store, tenantId);
    this.ensureSeeded(tenantId);
    return this.store.listRoleDefinitions(tenantId, projectPath);
  }

  /**
   * The merged role config for a run's project (feature 009 FR-001/FR-003):
   * the global roles overlaid by the project's overrides (project row wins per
   * key). An absent/empty `projectPath` returns the global roles unchanged, so a
   * repo with no overrides behaves exactly as today.
   */
  resolveForProject(tenantId: string, projectPath = ''): RoleDefinition[] {
    assertLegacyAccess(this.store, tenantId);
    this.ensureSeeded(tenantId);
    const global = this.store.listRoleDefinitions(tenantId);
    if (!projectPath) return global;
    const byKey = new Map<string, RoleDefinition>();
    for (const def of global) byKey.set(def.key, def);
    for (const def of this.store.listRoleDefinitions(tenantId, projectPath)) {
      byKey.set(def.key, def);
    }
    return [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  /** A single role definition at a scope; throws NOT_FOUND if the key is unknown. */
  get(tenantId: string, key: string, projectPath = ''): RoleDefinition {
    assertLegacyAccess(this.store, tenantId);
    this.ensureSeeded(tenantId);
    const def = this.store.getRoleDefinition(tenantId, key, projectPath);
    if (!def) throw new PostboxError('NOT_FOUND', `unknown role: ${key}`);
    return def;
  }

  /**
   * Create or update a role definition at a scope (global by default, or a
   * project override). Validates the model/key tokens and kind, rejects changing
   * a built-in's kind, and requires custom roles to be worker- or reviewer-kind.
   */
  upsert(tenantId: string, def: RoleDefinition, projectPath = ''): RoleDefinition {
    assertLegacyAccess(this.store, tenantId);
    this.ensureSeeded(tenantId);
    safeToken(def.key, 'key');
    // An empty model means "use the run/default model" — normalize to null.
    // (Fastify's ajv coerces a JSON null in the model union to "", so without
    // this an operator can't clear a role's pinned model via the API or UI.)
    const model = def.model === '' ? null : def.model;
    if (model !== null) safeModel(model, 'model');
    if (!VALID_KINDS.includes(def.kind)) {
      throw new PostboxError('INVALID_BODY', `invalid role kind: ${def.kind}`);
    }
    if (typeof def.label !== 'string' || def.label.trim() === '') {
      throw new PostboxError('INVALID_BODY', 'role label is required');
    }
    const tags = normalizeTags(def.tags);
    const rawHost = def.host;
    const host =
      rawHost === undefined || rawHost === null || rawHost === ''
        ? undefined
        : safeHost(rawHost, 'host');

    const builtinKind = BUILTIN_ROLE_KEYS[def.key];
    if (builtinKind !== undefined) {
      if (def.kind !== builtinKind) {
        throw new PostboxError('FORBIDDEN', `cannot change kind of built-in role: ${def.key}`);
      }
    } else if (def.kind === 'coordinator') {
      throw new PostboxError('INVALID_BODY', 'custom roles must be worker- or reviewer-kind');
    }

    const normalized: RoleDefinition = {
      key: def.key,
      label: def.label,
      kind: def.kind,
      description: def.description,
      prompt: def.prompt,
      model,
      tags,
      ...(def.reasoningLevel !== undefined ? { reasoningLevel: def.reasoningLevel } : {}),
      ...(def.provider !== undefined ? { provider: def.provider } : {}),
      ...(host !== undefined ? { host } : {}),
    };
    this.store.upsertRoleDefinition(tenantId, normalized, projectPath);
    return this.get(tenantId, def.key, projectPath);
  }

  /**
   * Delete a role at a scope. At global scope this removes a custom role
   * (built-in and unknown keys are rejected). At a project scope it reverts an
   * override row (built-in or custom), falling back to the global value — the
   * override must exist.
   */
  delete(tenantId: string, key: string, projectPath = ''): void {
    assertLegacyAccess(this.store, tenantId);
    if (!projectPath) {
      if (BUILTIN_ROLE_KEYS[key] !== undefined) {
        throw new PostboxError('FORBIDDEN', `built-in role cannot be deleted: ${key}`);
      }
      if (!this.store.getRoleDefinition(tenantId, key)) {
        throw new PostboxError('NOT_FOUND', `unknown role: ${key}`);
      }
      this.store.deleteRoleDefinition(tenantId, key);
      return;
    }
    if (!this.store.getRoleDefinition(tenantId, key, projectPath)) {
      throw new PostboxError('NOT_FOUND', `no project override for role: ${key}`);
    }
    this.store.deleteRoleDefinition(tenantId, key, projectPath);
  }

  /**
   * Insert any built-in preset the tenant is missing, and transparently upgrade
   * unmodified legacy built-in prompts from prior releases while leaving custom
   * operator edits and model/host/tag settings intact (051 FR-004).
   */
  private ensureSeeded(tenantId: string): void {
    for (const preset of BUILTIN_ROLE_PRESETS) {
      const existing = this.store.getRoleDefinition(tenantId, preset.key);
      if (!existing) {
        this.store.upsertRoleDefinition(tenantId, { ...preset });
        continue;
      }
      const upgradePrompt = isLegacyBuiltinPrompt(preset.key, existing.prompt);
      const upgradeDescription = LEGACY_BUILTIN_DESCRIPTIONS.has(existing.description);
      if (upgradePrompt || upgradeDescription) {
        this.store.upsertRoleDefinition(tenantId, {
          ...existing,
          ...(upgradePrompt ? { prompt: preset.prompt } : {}),
          ...(upgradeDescription ? { description: preset.description } : {}),
        });
      }
    }
  }
}
