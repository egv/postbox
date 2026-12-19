import { validateConsultationConfig } from '../domain/consultation';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import type { Config } from '../config/config';
import { PostboxError } from '../domain/errors';
import type { RoleModelCandidate } from '../domain/model-failover';
import { validatePlacementConfig } from '../domain/placement-rules';
import {
  BUILTIN_ROLE_KEYS,
  type CrewFileConfig,
  type CrewGateConfig,
  type CrewQualityCheckConfig,
  type RoleDefinition,
  type RoleKind,
  type RolePatch,
} from '../domain/types';
import { getStackCharter } from './charter-presets';
import { isQualityWorkspacePath, MAX_QUALITY_TIMEOUT_MS } from './quality-runner';
import { canonicalizeRepoPath, parseRepoRoots, safeHost, safeModel, safeToken } from './spawner';

/** The namespaced dir and file the per-project crew config lives in. */
const CONFIG_DIR = '.postbox';
const CONFIG_FILE = 'crew.yaml';

const VALID_KINDS: RoleKind[] = ['coordinator', 'worker', 'reviewer'];

/** The run-ready result of folding a file config over the global role roster. */
export interface MergedCrewConfig {
  /** Effective roles (global, overlaid by the file's per-key patches), key-sorted. */
  roles: RoleDefinition[];
  /** The file's project worker cap, or null to use the global default. */
  maxParallelWorkers: number | null;
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

/**
 * Validate a role's `kind` reusing the exact {@link CrewRolesService} invariant:
 * the value must be a known kind, a built-in's kind cannot change, and a custom
 * role is worker- or reviewer-kind, with architect reserved for Step-Back.
 */
function validateKind(key: string, kind: unknown): RoleKind {
  if (typeof kind !== 'string' || !VALID_KINDS.includes(kind as RoleKind)) {
    throw new PostboxError('INVALID_BODY', `role ${key}: invalid kind ${String(kind)}`);
  }
  const builtin = BUILTIN_ROLE_KEYS[key];
  if (builtin !== undefined) {
    if (kind !== builtin) {
      throw new PostboxError('FORBIDDEN', `cannot change kind of built-in role: ${key}`);
    }
  } else if (kind === 'coordinator' && key !== 'architect') {
    throw new PostboxError('INVALID_BODY', 'custom roles must be worker- or reviewer-kind');
  }
  return kind as RoleKind;
}

/** An empty/omitted model clears the pin; otherwise it must be a safe token. */
function validateModel(key: string, model: unknown): string | null {
  if (model === null || model === '') return null;
  if (typeof model !== 'string') {
    throw new PostboxError('INVALID_BODY', `role ${key}: model must be a string`);
  }
  safeModel(model, 'model');
  return model;
}

/** An empty/omitted reasoning level is unset; otherwise a safe token. */
function validateReasoningLevel(key: string, level: unknown): string | undefined {
  if (level === null || level === '') return undefined;
  if (typeof level !== 'string') {
    throw new PostboxError('INVALID_BODY', `role ${key}: reasoningLevel must be a string`);
  }
  safeToken(level, 'reasoningLevel');
  return level;
}

/** An empty/omitted provider is unset (bb's remembered provider); else a safe token. */
function validateProvider(key: string, provider: unknown): string | undefined {
  if (provider === null || provider === '') return undefined;
  if (typeof provider !== 'string') {
    throw new PostboxError('INVALID_BODY', `role ${key}: provider must be a string`);
  }
  safeToken(provider, 'provider');
  return provider;
}

/** An empty/omitted host clears any global host pin; else a safe BB host id/name. */
function validateRoleHost(key: string, host: unknown): string | undefined {
  if (host === null || host === '') return undefined;
  if (typeof host !== 'string') {
    throw new PostboxError('INVALID_BODY', `role ${key}: host must be a string`);
  }
  return safeHost(host, 'host');
}

/** Each tag must be a safe token; duplicates are dropped, first-seen order kept. */
function validateTags(key: string, tags: unknown): string[] {
  if (!Array.isArray(tags)) {
    throw new PostboxError('INVALID_BODY', `role ${key}: tags must be an array`);
  }
  const deduped: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') {
      throw new PostboxError('INVALID_BODY', `role ${key}: each tag must be a string`);
    }
    safeToken(tag, 'tag');
    if (!deduped.includes(tag)) deduped.push(tag);
  }
  return deduped;
}

function validateFallbacks(key: string, value: unknown): RoleModelCandidate[] {
  const path = `role ${key}: fallbacks`;
  if (!Array.isArray(value) || value.length > 4) {
    throw new PostboxError('INVALID_BODY', `${path} must be an array of up to 4 entries`);
  }
  const fields = ['provider', 'model', 'reasoningLevel'] as const;
  const fallbacks: RoleModelCandidate[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PostboxError('INVALID_BODY', `${path} entries must be mappings`);
    }
    const fallback: RoleModelCandidate = {};
    for (const [field, setting] of Object.entries(entry as Record<string, unknown>)) {
      if (field !== 'provider' && field !== 'model' && field !== 'reasoningLevel') {
        throw new PostboxError('INVALID_BODY', `${path} contains an unknown candidate field`);
      }
      if (field === 'model' && setting === null) {
        fallback.model = null;
        continue;
      }
      if (typeof setting !== 'string') {
        throw new PostboxError('INVALID_BODY', `${path}.${field} must be a string`);
      }
      fallback[field] =
        field === 'model'
          ? safeModel(setting, `${path}.${field}`)
          : safeToken(setting, `${path}.${field}`);
    }
    if (Object.keys(fallback).length === 0) {
      throw new PostboxError('INVALID_BODY', `${path} entries must not be empty`);
    }
    if (
      fallbacks.some((previous) => fields.every((field) => previous[field] === fallback[field]))
    ) {
      throw new PostboxError('INVALID_BODY', `${path} contains a duplicate candidate`);
    }
    fallbacks.push(fallback);
  }
  return fallbacks;
}

/** Validate one `roles[key]` entry into a {@link RolePatch} (only set fields kept). */
function validatePatch(key: string, value: unknown): RolePatch {
  safeToken(key, 'role key');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PostboxError('INVALID_BODY', `role ${key} must be a mapping of fields`);
  }
  const obj = value as Record<string, unknown>;
  const patch: RolePatch = {};
  if (obj.kind !== undefined && obj.kind !== null) {
    patch.kind = validateKind(key, obj.kind);
  }
  if (obj.model !== undefined) {
    patch.model = validateModel(key, obj.model);
  }
  for (const field of ['label', 'description', 'prompt'] as const) {
    const raw = obj[field];
    if (raw !== undefined && raw !== null) {
      if (typeof raw !== 'string') {
        throw new PostboxError('INVALID_BODY', `role ${key}: ${field} must be a string`);
      }
      patch[field] = raw;
    }
  }
  if (obj.tags !== undefined && obj.tags !== null) {
    patch.tags = validateTags(key, obj.tags);
  }
  if (obj.reasoningLevel !== undefined) {
    patch.reasoningLevel = validateReasoningLevel(key, obj.reasoningLevel);
  }
  if (obj.provider !== undefined) {
    patch.provider = validateProvider(key, obj.provider);
  }
  if (obj.fallbacks !== undefined) {
    patch.fallbacks = validateFallbacks(key, obj.fallbacks);
  }
  if (obj.host !== undefined) {
    patch.host = validateRoleHost(key, obj.host);
  }
  return patch;
}

function validateStacks(value: unknown): string[] {
  if (!Array.isArray(value)) throw new PostboxError('INVALID_BODY', 'stacks must be an array');
  const stacks = new Set<string>();
  for (const stack of value) {
    if (typeof stack !== 'string' || !getStackCharter(stack))
      throw new PostboxError('INVALID_BODY', 'stacks must contain supported charter stack names');
    stacks.add(stack);
  }
  return [...stacks];
}

function validateGate(value: unknown): CrewGateConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PostboxError('INVALID_BODY', 'gate must be a mapping');
  const gate: CrewGateConfig = {};
  for (const [field, entry] of Object.entries(value as Record<string, unknown>)) {
    switch (field) {
      case 'requireSpecSections': {
        if (!Array.isArray(entry))
          throw new PostboxError('INVALID_BODY', 'gate.requireSpecSections must be an array');
        const headings = new Set<string>();
        for (const heading of entry) {
          if (typeof heading !== 'string' || !heading.trim() || /[\r\n]/.test(heading))
            throw new PostboxError(
              'INVALID_BODY',
              'gate.requireSpecSections needs non-empty headings',
            );
          headings.add(heading.trim());
        }
        gate.requireSpecSections = [...headings];
        break;
      }
      case 'requireCleanSharedCheckout':
      case 'strictIssueSections':
        if (typeof entry !== 'boolean')
          throw new PostboxError('INVALID_BODY', `gate.${field} must be a boolean`);
        gate[field] = entry;
        break;
      case 'analystRole':
        if (typeof entry !== 'string')
          throw new PostboxError('INVALID_BODY', 'gate.analystRole must be a string');
        gate.analystRole = safeToken(entry, 'gate.analystRole');
        break;
      default:
        throw new PostboxError('INVALID_BODY', 'unknown field in gate configuration');
    }
  }
  return gate;
}

function validateQualityTrust(value: unknown): boolean {
  if (typeof value !== 'boolean')
    throw new PostboxError('INVALID_BODY', 'allowRepoQualityCommands must be a boolean');
  return value;
}

function validateQualityCheck(value: unknown): CrewQualityCheckConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PostboxError('INVALID_BODY', 'qualityCheck must be a mapping');
  const { command, argv, reportJsonPath, timeoutMs, timeoutSeconds, allowRepoQualityCommands } =
    value as Record<string, unknown>;
  const args = command ?? argv;
  if (
    (command !== undefined && argv !== undefined) ||
    !Array.isArray(args) ||
    !args.length ||
    !args.every(
      (arg): arg is string => typeof arg === 'string' && arg.trim() !== '' && !arg.includes('\0'),
    )
  ) {
    throw new PostboxError('INVALID_BODY', 'qualityCheck requires a non-empty argument array');
  }
  const config: CrewQualityCheckConfig = { command: [...args] };
  if (reportJsonPath !== undefined) {
    if (!isQualityWorkspacePath(reportJsonPath))
      throw new PostboxError(
        'INVALID_BODY',
        'qualityCheck.reportJsonPath must be workspace relative',
      );
    config.reportJsonPath = reportJsonPath;
  }
  if (timeoutMs !== undefined || timeoutSeconds !== undefined) {
    const duration = timeoutMs ?? (typeof timeoutSeconds === 'number' ? timeoutSeconds * 1000 : 0);
    if (
      (timeoutMs !== undefined && timeoutSeconds !== undefined) ||
      typeof duration !== 'number' ||
      !Number.isInteger(duration) ||
      duration < 1 ||
      duration > MAX_QUALITY_TIMEOUT_MS
    ) {
      throw new PostboxError(
        'INVALID_BODY',
        'qualityCheck timeout must be within 1 ms and 300 seconds',
      );
    }
    config.timeoutMs = duration;
  }
  if (allowRepoQualityCommands !== undefined)
    config.allowRepoQualityCommands = validateQualityTrust(allowRepoQualityCommands);
  return config;
}

/**
 * Validate an arbitrary parsed value into a {@link CrewFileConfig}, enforcing the
 * same invariants {@link CrewRolesService} applies to DB roles (safe-token model/
 * key/tags, kind rules). A `null`/empty document is an empty config. Throws a
 * typed {@link PostboxError} on any violation — callers decide whether to fall
 * back to global.
 */
export function validateCrewFileConfig(parsed: unknown): CrewFileConfig {
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PostboxError('INVALID_BODY', '.postbox/crew.yaml must be a mapping');
  }
  const obj = parsed as Record<string, unknown>;
  const config: CrewFileConfig = {};
  const max = obj.maxParallelWorkers;
  if (max !== undefined && max !== null) {
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) {
      throw new PostboxError('INVALID_BODY', 'maxParallelWorkers must be a positive integer');
    }
    config.maxParallelWorkers = max;
  }
  if (Object.hasOwn(obj, 'consultations'))
    config.consultations = validateConsultationConfig(obj.consultations);
  if (Object.hasOwn(obj, 'stacks')) config.stacks = validateStacks(obj.stacks);
  if (Object.hasOwn(obj, 'gate')) config.gate = validateGate(obj.gate);
  if (obj.qualityCheck !== undefined) config.qualityCheck = validateQualityCheck(obj.qualityCheck);
  if (obj.allowRepoQualityCommands !== undefined)
    config.allowRepoQualityCommands = validateQualityTrust(obj.allowRepoQualityCommands);
  if (Object.hasOwn(obj, 'placement')) config.placement = validatePlacementConfig(obj.placement);
  const roles = obj.roles;
  if (roles !== undefined && roles !== null) {
    if (typeof roles !== 'object' || Array.isArray(roles)) {
      throw new PostboxError('INVALID_BODY', 'roles must be a mapping of role key to overrides');
    }
    const out: Record<string, RolePatch> = {};
    for (const [key, value] of Object.entries(roles as Record<string, unknown>)) {
      out[key] = validatePatch(key, value);
    }
    config.roles = out;
  }
  return config;
}

/** Preserve explicit pin-clearing intent in YAML and JSON. Internal read/merge
 * uses own undefined fields; serialization must represent those as empty scalars
 * even when the current global pin is also unset. */
export function configForSerialization(input: CrewFileConfig): CrewFileConfig {
  const config = structuredClone(input);
  for (const patch of Object.values(config.roles ?? {})) {
    for (const field of ['provider', 'reasoningLevel', 'host'] as const) {
      if (Object.hasOwn(patch, field) && patch[field] === undefined) patch[field] = '';
    }
  }
  return config;
}

/** Apply a patch over an existing global role; only set fields override. */
function applyPatch(base: RoleDefinition, patch: RolePatch): RoleDefinition {
  const nextHost = 'host' in patch ? patch.host : base.host;
  const fallbacks = patch.fallbacks ?? base.fallbacks;
  return {
    key: base.key,
    label: patch.label ?? base.label,
    kind: patch.kind ?? base.kind,
    description: patch.description ?? base.description,
    prompt: patch.prompt ?? base.prompt,
    model: 'model' in patch ? (patch.model ?? null) : base.model,
    tags: patch.tags ?? base.tags,
    reasoningLevel: 'reasoningLevel' in patch ? patch.reasoningLevel : base.reasoningLevel,
    provider: 'provider' in patch ? patch.provider : base.provider,
    ...(fallbacks !== undefined ? { fallbacks } : {}),
    ...(nextHost !== undefined ? { host: nextHost } : {}),
  };
}

/** Build a brand-new custom role from a patch (a key with no global role). */
function roleFromPatch(key: string, patch: RolePatch): RoleDefinition {
  if (patch.kind === undefined) {
    throw new PostboxError(
      'INVALID_BODY',
      `custom role ${key} requires a kind (worker or reviewer)`,
    );
  }
  return {
    key,
    label: patch.label ?? key,
    kind: patch.kind,
    description: patch.description ?? '',
    prompt: patch.prompt ?? '',
    model: patch.model ?? null,
    tags: patch.tags ?? [],
    reasoningLevel: patch.reasoningLevel,
    provider: patch.provider,
    ...(patch.fallbacks !== undefined ? { fallbacks: patch.fallbacks } : {}),
    ...(patch.host !== undefined ? { host: patch.host } : {}),
  };
}

/**
 * Pure fold of a parsed file config over the global role roster (feature 010
 * FR-001/FR-003): patch each matching global role per key, add any new custom
 * role, and carry the file's `maxParallelWorkers`. Merge is by key only — the
 * engine never scores tags (007). Consumed by both run resolution and the config
 * endpoint, so a repo with no file resolves byte-identically to today.
 */
export function mergeCrewConfig(
  globalRoles: RoleDefinition[],
  file: CrewFileConfig,
): MergedCrewConfig {
  const byKey = new Map<string, RoleDefinition>();
  for (const role of globalRoles) byKey.set(role.key, role);
  for (const [key, patch] of Object.entries(file.roles ?? {})) {
    const existing = byKey.get(key);
    byKey.set(key, existing ? applyPatch(existing, patch) : roleFromPatch(key, patch));
  }
  const roles = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { roles, maxParallelWorkers: file.maxParallelWorkers ?? null };
}

/**
 * Reads and writes a repo's `.postbox/crew.yaml` — the single per-project crew
 * config (feature 010 FR-002/FR-006). Every access is confined to
 * `<canonical repoPath>/.postbox/crew.yaml`: the repo root is resolved and
 * allowlist-checked via the spawner's `canonicalizeRepoPath` (reject null bytes,
 * require absolute, resolve symlinks, enforce the repo-root allowlist), AND the
 * `.postbox` dir and `crew.yaml` file are opened without following symlinks
 * (`lstat` on the dir + `O_NOFOLLOW` on the file), so a symlinked `.postbox` or
 * `crew.yaml` planted in a repo cannot redirect a read/write outside the repo. A
 * symlink is rejected, not followed. Reads are size-bounded and a malformed/
 * oversize/invalid file surfaces a typed {@link PostboxError} (with no raw parser
 * text that might echo file contents) instead of an uncaught throw, so bad YAML
 * can never crash a run or the engine.
 */
export class ProjectConfigService {
  constructor(
    private readonly config: Config,
    private readonly repoRoots: string[] = parseRepoRoots(process.env.POSTBOX_REPO_ROOTS),
    private readonly requireAllowlist: boolean = process.env.AUTH_MODE === 'multi',
  ) {}

  /** The confined absolute path of the repo's crew config file (for display). */
  configPath(repoPath: string): string {
    const repo = canonicalizeRepoPath(repoPath, this.repoRoots, this.requireAllowlist);
    return join(repo, CONFIG_DIR, CONFIG_FILE);
  }

  /**
   * The parsed, validated config for a repo. A missing file (or missing
   * `.postbox/`) returns an empty config (today's global behavior). An oversize,
   * unreadable, malformed, or invalid file — or a symlinked `.postbox`/`crew.yaml`
   * — throws a {@link PostboxError}, never an uncaught error.
   */
  read(repoPath: string): CrewFileConfig {
    const path = this.configPath(repoPath);
    if (!this.dirIsRealOrAbsent(dirname(path))) return {};
    let fd: number;
    let entry: ReturnType<typeof lstatSync>;
    try {
      entry = lstatSync(path);
      if (entry.isSymbolicLink()) {
        throw new PostboxError('FORBIDDEN', '.postbox/crew.yaml must not be a symlink');
      }
      if (!entry.isFile()) {
        throw new PostboxError('INVALID_BODY', '.postbox/crew.yaml must be a regular file');
      }
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (err) {
      if (err instanceof PostboxError) throw err;
      if (isErrno(err) && err.code === 'ENOENT') return {};
      if (isErrno(err) && (err.code === 'ELOOP' || err.code === 'EMLINK')) {
        throw new PostboxError('FORBIDDEN', '.postbox/crew.yaml must not be a symlink');
      }
      throw new PostboxError('INVALID_BODY', 'cannot read .postbox/crew.yaml');
    }
    let raw: string;
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== entry.dev || opened.ino !== entry.ino || realpathSync(path) !== path) {
        throw new PostboxError('FORBIDDEN', '.postbox/crew.yaml changed while opening');
      }
      if (opened.size > this.config.crewFileMaxBytes) {
        throw new PostboxError(
          'INVALID_BODY',
          `.postbox/crew.yaml exceeds the ${this.config.crewFileMaxBytes}-byte limit`,
        );
      }
      raw = readFileSync(fd, 'utf8');
    } catch (err) {
      if (err instanceof PostboxError) throw err;
      throw new PostboxError('INVALID_BODY', 'cannot read .postbox/crew.yaml');
    } finally {
      closeSync(fd);
    }
    let parsed: unknown;
    try {
      parsed = parseYaml(raw);
    } catch {
      // Deliberately generic: the raw parser message can echo file contents.
      throw new PostboxError('INVALID_BODY', 'invalid YAML in .postbox/crew.yaml');
    }
    return validateCrewFileConfig(parsed);
  }

  /**
   * Validate and write the config to `<repo>/.postbox/crew.yaml`, creating the
   * `.postbox/` dir as needed. The dir must be a real directory (a symlinked
   * `.postbox` is rejected) and the file is opened with `O_NOFOLLOW` (a symlinked
   * `crew.yaml` is rejected), so a write can only ever touch that one real file.
   */
  write(repoPath: string, config: CrewFileConfig, preserveConsultations = false): void {
    const validated = validateCrewFileConfig(config);
    // Older settings clients omit these YAML fields when saving other settings.
    if (
      preserveConsultations ||
      validated.stacks === undefined ||
      validated.gate === undefined ||
      validated.qualityCheck === undefined ||
      validated.allowRepoQualityCommands === undefined ||
      validated.placement === undefined
    ) {
      const current = this.read(repoPath);
      if (validated.stacks === undefined && current.stacks !== undefined)
        validated.stacks = current.stacks;
      if (validated.gate === undefined && current.gate !== undefined) validated.gate = current.gate;
      if (validated.qualityCheck === undefined && current.qualityCheck !== undefined)
        validated.qualityCheck = current.qualityCheck;
      if (
        validated.allowRepoQualityCommands === undefined &&
        current.allowRepoQualityCommands !== undefined
      )
        validated.allowRepoQualityCommands = current.allowRepoQualityCommands;
      if (validated.placement === undefined && current.placement !== undefined)
        validated.placement = current.placement;
      if (preserveConsultations) {
        delete validated.consultations;
        if (current.consultations) validated.consultations = current.consultations;
      }
    }
    const serialized = stringifyYaml(configForSerialization(validated));
    if (Buffer.byteLength(serialized, 'utf8') > this.config.crewFileMaxBytes)
      throw new PostboxError('INVALID_BODY', 'serialized crew config exceeds the file byte limit');
    const path = this.configPath(repoPath);
    this.ensureRealDir(dirname(path));
    let fd: number;
    try {
      fd = openSync(
        path,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
        0o644,
      );
    } catch (err) {
      if (isErrno(err) && (err.code === 'ELOOP' || err.code === 'EMLINK')) {
        throw new PostboxError('FORBIDDEN', '.postbox/crew.yaml must not be a symlink');
      }
      throw new PostboxError('INVALID_BODY', 'cannot write .postbox/crew.yaml');
    }
    try {
      writeFileSync(fd, serialized, 'utf8');
    } finally {
      closeSync(fd);
    }
  }

  /** True if `.postbox` is a real directory or absent; throws if it is a symlink. */
  private dirIsRealOrAbsent(dir: string): boolean {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PostboxError('FORBIDDEN', '.postbox must be a real directory, not a symlink');
      }
      return true;
    } catch (err) {
      if (err instanceof PostboxError) throw err;
      if (isErrno(err) && err.code === 'ENOENT') return false;
      throw new PostboxError('INVALID_BODY', 'cannot access the .postbox directory');
    }
  }

  /** Ensure `.postbox` exists as a real directory (never a symlink) for a write. */
  private ensureRealDir(dir: string): void {
    if (this.dirIsRealOrAbsent(dir)) return;
    mkdirSync(dir);
  }
}
