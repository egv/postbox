import { PostboxError } from '../../src/domain/errors';
import { normalizeRepoPath } from '../../src/domain/placement-rules';
import type { GoWorkspaceMode } from './types';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const GO_PACKAGE_SELECTOR_PATTERN =
  /^(?:\.(?:\/[A-Za-z0-9._-]+)*(?:\/\.\.\.)?|[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*(?:\/\.\.\.)?)$/;
const MAX_SELECTOR_COUNT = 256;
const MAX_SELECTOR_LENGTH = 256;
const MODULE_MANIFEST_FILES = new Set(['go.mod', 'go.sum']);
const WORKSPACE_MANIFEST_FILES = new Set(['go.work', 'go.work.sum']);

export type GoSelectionTriggerReason =
  | 'go_source'
  | 'module_manifest'
  | 'workspace_manifest'
  | 'shared_dependency'
  | 'fixture_or_migration'
  | 'root_shared'
  | 'unresolvable_path'
  | 'package_resolver_empty';

export interface GoApprovedModuleRule {
  readonly moduleRoot: string;
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly gatePackages: readonly string[];
  readonly sharedPaths?: readonly string[];
  readonly fixturePaths?: readonly string[];
  readonly packageResolver?: (moduleRelPath: string) => readonly string[];
}

export interface GoSelectionPolicyConfig {
  readonly approvedModules: readonly GoApprovedModuleRule[];
  readonly rootSharedPaths?: readonly string[];
}

export interface GoModuleCheckPlan {
  readonly moduleRoot: string;
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly selectedPackages: readonly string[];
  readonly broadened: boolean;
  readonly triggerReasons: readonly GoSelectionTriggerReason[];
  readonly matchedPaths: readonly string[];
}

export interface GoSelectionPlanResult {
  readonly status: 'planned' | 'no_go_changes' | 'selection_invalid';
  readonly valid: boolean;
  readonly plans: readonly GoModuleCheckPlan[];
  readonly unmatchedPaths: readonly string[];
  readonly invalidPaths: readonly string[];
  readonly diagnosticCode?: 'selection_invalid' | 'empty_selection';
  readonly reason?: 'contract_or_output_mismatch';
}

export type GoPackageSelectionValidationResult =
  | { readonly valid: true; readonly packages: readonly string[] }
  | {
      readonly valid: false;
      readonly diagnosticCode: 'selection_invalid' | 'empty_selection';
      readonly reason: 'contract_or_output_mismatch';
    };

function sortUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isValidGoPackageSelector(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_SELECTOR_LENGTH ||
    CONTROL_CHARS.test(value) ||
    value.startsWith('-') ||
    !GO_PACKAGE_SELECTOR_PATTERN.test(value)
  ) {
    return false;
  }
  const segments = value.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const seg = segments[index]!;
    if (seg === '' || seg === '..' || (seg === '.' && index > 0)) {
      return false;
    }
  }
  return true;
}

/**
 * Validate a Go package selection array strictly: empty selections, flags,
 * traversal segments, and control characters fail closed.
 */
export function validateGoPackageSelection(
  selectedPackages: unknown,
): GoPackageSelectionValidationResult {
  if (!Array.isArray(selectedPackages) || selectedPackages.length === 0) {
    return {
      valid: false,
      diagnosticCode: 'empty_selection',
      reason: 'contract_or_output_mismatch',
    };
  }
  if (selectedPackages.length > MAX_SELECTOR_COUNT) {
    return {
      valid: false,
      diagnosticCode: 'selection_invalid',
      reason: 'contract_or_output_mismatch',
    };
  }
  const validated: string[] = [];
  for (const item of selectedPackages) {
    if (!isValidGoPackageSelector(item)) {
      return {
        valid: false,
        diagnosticCode: 'selection_invalid',
        reason: 'contract_or_output_mismatch',
      };
    }
    validated.push(item);
  }
  return {
    valid: true,
    packages: sortUnique(validated),
  };
}

function normalizeStrictRepoPath(rawPath: string, allowRootDot: boolean): string | null {
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || CONTROL_CHARS.test(rawPath)) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || WINDOWS_DRIVE_PREFIX.test(trimmed)) {
    return null;
  }
  const rawSegments = trimmed.replace(/\\/g, '/').split('/');
  if (rawSegments.some((segment) => segment === '..')) {
    return null;
  }
  const normalized = normalizeRepoPath(trimmed);
  if (normalized === '') {
    if (allowRootDot && rawSegments.every((segment) => segment === '' || segment === '.')) {
      return '.';
    }
    return null;
  }
  return normalized;
}

function isPathUnderPrefix(prefix: string, candidate: string): boolean {
  if (prefix === '.') return true;
  return candidate === prefix || candidate.startsWith(`${prefix}/`);
}

function getModuleRelativePath(moduleRoot: string, candidate: string): string {
  if (moduleRoot === '.') return candidate;
  if (candidate === moduleRoot) return '.';
  return candidate.slice(moduleRoot.length + 1);
}

function getBaseName(repoPath: string): string {
  const idx = repoPath.lastIndexOf('/');
  return idx === -1 ? repoPath : repoPath.slice(idx + 1);
}

function getWorkspaceSumPath(workspaceFile: string): string | null {
  const baseName = getBaseName(workspaceFile);
  if (baseName === 'go.work' || baseName.endsWith('.work')) {
    return `${workspaceFile}.sum`;
  }
  return null;
}

interface NormalizedModuleRule {
  readonly moduleRoot: string;
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly gatePackages: readonly string[];
  readonly sharedPaths: readonly string[];
  readonly fixturePaths: readonly string[];
  readonly packageResolver?: (moduleRelPath: string) => readonly string[];
}

interface MutableModuleAccumulator {
  readonly rule: NormalizedModuleRule;
  triggered: boolean;
  broadened: boolean;
  readonly focusedPackages: Set<string>;
  readonly triggerReasons: Set<GoSelectionTriggerReason>;
  readonly matchedPaths: Set<string>;
}

/**
 * Plan change-driven Go module checks from actual repo-relative POSIX paths
 * against an explicit `approvedModules` allowlist.
 *
 * - Never scans for arbitrary `go.mod` files.
 * - Produces separate per-module plans for multi-module changes.
 * - Broadens shared, manifest, workspace, fixture/migration, and unresolvable
 *   changes safely to the module's configured non-empty `gatePackages`.
 * - Never treats an empty package selection for a matched module as success.
 */
export function planGoModuleChecks(
  config: GoSelectionPolicyConfig,
  changedPaths: readonly string[],
): GoSelectionPlanResult {
  if (!config || !Array.isArray(config.approvedModules) || config.approvedModules.length === 0) {
    throw new PostboxError('INVALID_BODY', 'approvedModules must be a non-empty array');
  }
  if (!Array.isArray(changedPaths)) {
    throw new PostboxError('INVALID_BODY', 'changedPaths must be an array');
  }

  const seenRoots = new Set<string>();
  const modules: NormalizedModuleRule[] = [];

  for (const rawModule of config.approvedModules) {
    const moduleRoot = normalizeStrictRepoPath(rawModule.moduleRoot, true);
    if (moduleRoot === null) {
      throw new PostboxError('INVALID_BODY', 'approvedModules moduleRoot is invalid');
    }
    if (seenRoots.has(moduleRoot)) {
      throw new PostboxError('INVALID_BODY', 'approvedModules contains duplicate moduleRoot');
    }
    seenRoots.add(moduleRoot);

    if (rawModule.workspaceMode !== 'off' && rawModule.workspaceMode !== 'approved_file') {
      throw new PostboxError('INVALID_BODY', 'workspaceMode must be off or approved_file');
    }
    let workspaceFile: string | undefined;
    if (rawModule.workspaceMode === 'off') {
      if (rawModule.workspaceFile !== undefined) {
        throw new PostboxError(
          'INVALID_BODY',
          'workspaceFile must be omitted when workspaceMode is off',
        );
      }
    } else {
      const normalizedWorkspace =
        rawModule.workspaceFile !== undefined
          ? normalizeStrictRepoPath(rawModule.workspaceFile, false)
          : null;
      if (normalizedWorkspace === null) {
        throw new PostboxError(
          'INVALID_BODY',
          'workspaceFile must be a valid repo-relative path when workspaceMode is approved_file',
        );
      }
      workspaceFile = normalizedWorkspace;
    }

    const gateValidation = validateGoPackageSelection(rawModule.gatePackages);
    if (!gateValidation.valid) {
      return {
        status: 'selection_invalid',
        valid: false,
        plans: [],
        unmatchedPaths: [],
        invalidPaths: [],
        diagnosticCode: gateValidation.diagnosticCode,
        reason: gateValidation.reason,
      };
    }

    const sharedPaths: string[] = [];
    for (const rawShared of rawModule.sharedPaths ?? []) {
      const normalized = normalizeStrictRepoPath(rawShared, true);
      if (normalized === null) {
        throw new PostboxError('INVALID_BODY', 'sharedPaths entry is invalid');
      }
      sharedPaths.push(normalized);
    }

    const fixturePaths: string[] = [];
    for (const rawFixture of rawModule.fixturePaths ?? []) {
      const normalized = normalizeStrictRepoPath(rawFixture, true);
      if (normalized === null) {
        throw new PostboxError('INVALID_BODY', 'fixturePaths entry is invalid');
      }
      fixturePaths.push(normalized);
    }

    modules.push({
      moduleRoot,
      workspaceMode: rawModule.workspaceMode,
      ...(workspaceFile !== undefined ? { workspaceFile } : {}),
      gatePackages: gateValidation.packages,
      sharedPaths,
      fixturePaths,
      ...(rawModule.packageResolver !== undefined
        ? { packageResolver: rawModule.packageResolver }
        : {}),
    });
  }

  const rootSharedPaths: string[] = [];
  for (const rawRootShared of config.rootSharedPaths ?? []) {
    const normalized = normalizeStrictRepoPath(rawRootShared, true);
    if (normalized === null) {
      throw new PostboxError('INVALID_BODY', 'rootSharedPaths entry is invalid');
    }
    rootSharedPaths.push(normalized);
  }

  // Sort by descending prefix specificity so nested approved modules win over root `.`.
  const specificityOrder = [...modules].sort((a, b) => {
    const aLen = a.moduleRoot === '.' ? -1 : a.moduleRoot.length;
    const bLen = b.moduleRoot === '.' ? -1 : b.moduleRoot.length;
    return bLen - aLen;
  });

  const accumulators = new Map<string, MutableModuleAccumulator>(
    modules.map((rule) => [
      rule.moduleRoot,
      {
        rule,
        triggered: false,
        broadened: false,
        focusedPackages: new Set<string>(),
        triggerReasons: new Set<GoSelectionTriggerReason>(),
        matchedPaths: new Set<string>(),
      },
    ]),
  );

  const broadenAll = (reason: GoSelectionTriggerReason, pathLabel: string): void => {
    for (const acc of accumulators.values()) {
      acc.triggered = true;
      acc.broadened = true;
      acc.triggerReasons.add(reason);
      acc.matchedPaths.add(pathLabel);
    }
  };

  const unmatchedPaths: string[] = [];
  const invalidPaths: string[] = [];

  for (const rawChanged of changedPaths) {
    const normalized = normalizeStrictRepoPath(rawChanged, false);
    if (normalized === null) {
      invalidPaths.push(rawChanged);
      broadenAll('unresolvable_path', rawChanged);
      continue;
    }

    const baseName = getBaseName(normalized);
    if (rootSharedPaths.some((prefix) => isPathUnderPrefix(prefix, normalized))) {
      const reason: GoSelectionTriggerReason = WORKSPACE_MANIFEST_FILES.has(baseName)
        ? 'workspace_manifest'
        : 'root_shared';
      broadenAll(reason, normalized);
      continue;
    }

    let matchedAny = false;

    // Check explicit workspace files across all approved modules.
    for (const acc of accumulators.values()) {
      if (
        acc.rule.workspaceFile !== undefined &&
        (acc.rule.workspaceFile === normalized ||
          getWorkspaceSumPath(acc.rule.workspaceFile) === normalized)
      ) {
        acc.triggered = true;
        acc.broadened = true;
        acc.triggerReasons.add('workspace_manifest');
        acc.matchedPaths.add(normalized);
        matchedAny = true;
      }
      if (acc.rule.sharedPaths.some((prefix) => isPathUnderPrefix(prefix, normalized))) {
        acc.triggered = true;
        acc.broadened = true;
        acc.triggerReasons.add('shared_dependency');
        acc.matchedPaths.add(normalized);
        matchedAny = true;
      }
      if (acc.rule.fixturePaths.some((prefix) => isPathUnderPrefix(prefix, normalized))) {
        acc.triggered = true;
        acc.broadened = true;
        acc.triggerReasons.add('fixture_or_migration');
        acc.matchedPaths.add(normalized);
        matchedAny = true;
      }
    }

    // Match owning approved module by longest moduleRoot prefix.
    const owner = specificityOrder.find((rule) => isPathUnderPrefix(rule.moduleRoot, normalized));
    if (owner) {
      // Only treat unrelated non-Go files under root `.` as Go changes if they are manifests/fixtures/go files.
      const moduleRelPath = getModuleRelativePath(owner.moduleRoot, normalized);
      const isGoFile = baseName.endsWith('.go');
      const isModuleManifest = MODULE_MANIFEST_FILES.has(baseName);
      const isWorkspaceManifest = WORKSPACE_MANIFEST_FILES.has(baseName);
      const isRootDotNonGoUnrelated =
        owner.moduleRoot === '.' && !isGoFile && !isModuleManifest && !isWorkspaceManifest;

      if (!isRootDotNonGoUnrelated) {
        const acc = accumulators.get(owner.moduleRoot)!;
        acc.triggered = true;
        acc.matchedPaths.add(normalized);
        matchedAny = true;

        if (isWorkspaceManifest) {
          acc.broadened = true;
          acc.triggerReasons.add('workspace_manifest');
        } else if (isModuleManifest) {
          acc.broadened = true;
          acc.triggerReasons.add('module_manifest');
        } else if (!isGoFile) {
          acc.broadened = true;
          acc.triggerReasons.add('fixture_or_migration');
        } else {
          acc.triggerReasons.add('go_source');
          if (!acc.broadened) {
            if (!owner.packageResolver) {
              acc.broadened = true;
              acc.triggerReasons.add('package_resolver_empty');
            } else {
              let resolved: readonly string[] | undefined;
              try {
                resolved = owner.packageResolver(moduleRelPath);
              } catch {
                resolved = undefined;
              }
              const validation = validateGoPackageSelection(resolved);
              if (!validation.valid) {
                acc.broadened = true;
                acc.triggerReasons.add('package_resolver_empty');
              } else {
                for (const pkg of validation.packages) {
                  acc.focusedPackages.add(pkg);
                }
              }
            }
          }
        }
      }
    }

    if (!matchedAny) {
      unmatchedPaths.push(normalized);
    }
  }

  const plans: GoModuleCheckPlan[] = [];
  for (const acc of [...accumulators.values()].sort((a, b) =>
    a.rule.moduleRoot < b.rule.moduleRoot ? -1 : a.rule.moduleRoot > b.rule.moduleRoot ? 1 : 0,
  )) {
    if (!acc.triggered) continue;
    const selectedPackages = acc.broadened
      ? [...acc.rule.gatePackages]
      : sortUnique(acc.focusedPackages);
    const finalValidation = validateGoPackageSelection(selectedPackages);
    if (!finalValidation.valid) {
      return {
        status: 'selection_invalid',
        valid: false,
        plans: [],
        unmatchedPaths: sortUnique(unmatchedPaths),
        invalidPaths: sortUnique(invalidPaths),
        diagnosticCode: finalValidation.diagnosticCode,
        reason: finalValidation.reason,
      };
    }

    plans.push({
      moduleRoot: acc.rule.moduleRoot,
      workspaceMode: acc.rule.workspaceMode,
      ...(acc.rule.workspaceFile !== undefined ? { workspaceFile: acc.rule.workspaceFile } : {}),
      selectedPackages: finalValidation.packages,
      broadened: acc.broadened,
      triggerReasons: sortUnique(acc.triggerReasons) as GoSelectionTriggerReason[],
      matchedPaths: sortUnique(acc.matchedPaths),
    });
  }

  if (plans.length === 0) {
    return {
      status: 'no_go_changes',
      valid: true,
      plans: [],
      unmatchedPaths: sortUnique(unmatchedPaths),
      invalidPaths: sortUnique(invalidPaths),
    };
  }

  return {
    status: 'planned',
    valid: true,
    plans,
    unmatchedPaths: sortUnique(unmatchedPaths),
    invalidPaths: sortUnique(invalidPaths),
  };
}
