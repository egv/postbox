/**
 * Opt-in Go reference verification pack (G1–G6).
 *
 * This module never auto-loads profiles, never registers global handlers, and
 * embeds zero machine-specific or project-specific defaults. Callers supply
 * explicit trusted configuration and approved #79 probe handler registries.
 */

import {
  MAX_CATALOG_MANIFESTS,
  validateApprovedProfileManifest,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
} from '../../src/adapters/verification-profiles';
import { PostboxError } from '../../src/domain/errors';
import { createGoReadinessProfile, type GoReadinessProfileConfig } from './g1-readiness';
import { createGoCandidateProfileFromConfig, type GoCandidateConfig } from './g2-candidate';
import { createGoRaceProfile, type GoRaceProfileConfig } from './g3-race';
import { createGoMigrationProfile, type GoMigrationProfileConfig } from './g4-migrations';
import { createGoBusinessProfile, type GoBusinessProfileConfig } from './g5-business';
import {
  createGoLiveQuoteProfile,
  createGoLiveTaggedProfile,
  type GoLiveQuoteProfileConfig,
  type GoLiveTaggedProfileConfig,
} from './g6-live-services';

export * from './types';
export * from './policy';
export {
  GO_PROBE_OFFLINE_ENV,
  GO_PROBE_PARALLELISM,
  createGoPackSandboxBoundary,
  createGoProcessRunner,
  defaultGoProbeFs,
  formatSanitizedGoProbeOutput,
  runGoReadinessProbe,
  type GoCacheMode,
  type GoDependencyFailureKind,
  type GoDependencyMode,
  type GoPackSandboxBoundaryOptions,
  type GoProbeCommandOutcome,
  type GoProbeCommandRunner,
  type GoProbeCommandSpec,
  type GoProbeDiagnosticCode,
  type GoProbeFs,
  type GoProbeOutcome,
  type GoProbeReason,
  type GoProbeResult,
  type GoProbeWireOutput,
  type GoReadinessProbeConfig,
  type RunGoReadinessProbeDeps,
} from './probe-runner';
export * from './selection';
export * from './go-json-validator';
export * from './go-exec';
export * from './g1-readiness';
export * from './g2-candidate';
export * from './g3-race';
export * from './g4-migrations';
export * from './g5-business';
export * from './g6-live-services';

export type GoRaceCatalogConfig = GoRaceProfileConfig & {
  readonly expectedPackages: readonly string[];
};

export interface GoVerificationPackCatalogConfig {
  readonly registry: ApprovedProbeHandlerRegistry;
  readonly g1?: GoReadinessProfileConfig;
  readonly g2?: GoCandidateConfig;
  readonly g3?: GoRaceCatalogConfig;
  readonly g4?: GoMigrationProfileConfig;
  readonly g5?: readonly GoBusinessProfileConfig[];
  readonly g6Tagged?: GoLiveTaggedProfileConfig;
  readonly g6Quote?: GoLiveQuoteProfileConfig;
}

export interface GoVerificationPackCatalog {
  readonly manifests: readonly ApprovedProfileManifest[];
  readonly manifestFiles: Readonly<Record<string, string>>;
  readonly byCheckId: ReadonlyMap<string, ApprovedProfileManifest>;
  readonly registry: ApprovedProbeHandlerRegistry;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertValidApprovedRegistry(
  registry: unknown,
): asserts registry is ApprovedProbeHandlerRegistry {
  if (!isPlainObject(registry)) {
    throw new PostboxError(
      'INVALID_BODY',
      'createGoVerificationPackCatalog requires an explicit approved registry object',
    );
  }
  const { probes, executors, sandboxBoundaries } = registry;
  if (!isPlainObject(probes)) {
    throw new PostboxError('INVALID_BODY', 'approved registry probes must be a mapping');
  }
  if (!(executors instanceof Set)) {
    throw new PostboxError('INVALID_BODY', 'approved registry executors must be a Set');
  }
  if (!isPlainObject(sandboxBoundaries)) {
    throw new PostboxError('INVALID_BODY', 'approved registry sandboxBoundaries must be a mapping');
  }
}

const APPROVED_NETWORK_MODES = new Set(['none', 'loopback_isolated']);
const BOUNDARY_ENFORCEMENT_FLAGS = [
  'enforcesReadOnlyInput',
  'enforcesDisposableScratchOutsideCheckout',
  'enforcesNoGitMetadata',
  'enforcesNoHostCredentials',
] as const;
const BOUNDARY_NUMERIC_LIMITS = [
  'maxMemoryMb',
  'maxCpus',
  'maxPidsLimit',
  'maxOutputBytes',
] as const;

function assertValidReferencedSandboxBoundary(
  sandboxBoundaries: Readonly<Record<string, unknown>>,
  boundaryId: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(sandboxBoundaries, boundaryId)) {
    return;
  }
  const boundary = sandboxBoundaries[boundaryId];
  if (boundary === undefined) {
    return;
  }
  if (!isPlainObject(boundary)) {
    throw new PostboxError(
      'INVALID_BODY',
      `approved sandbox boundary descriptor must be a plain object: ${boundaryId}`,
    );
  }
  if (typeof boundary.id !== 'string' || boundary.id.trim().length === 0) {
    throw new PostboxError(
      'INVALID_BODY',
      `approved sandbox boundary id must be a non-empty string: ${boundaryId}`,
    );
  }
  if (
    !Array.isArray(boundary.supportsNetworkModes) ||
    !boundary.supportsNetworkModes.every(
      (mode) => typeof mode === 'string' && APPROVED_NETWORK_MODES.has(mode),
    )
  ) {
    throw new PostboxError(
      'INVALID_BODY',
      `approved sandbox boundary supportsNetworkModes must be an array of supported mode tokens: ${boundaryId}`,
    );
  }
  for (const flag of BOUNDARY_ENFORCEMENT_FLAGS) {
    if (typeof boundary[flag] !== 'boolean') {
      throw new PostboxError(
        'INVALID_BODY',
        `approved sandbox boundary ${flag} must be a boolean: ${boundaryId}`,
      );
    }
  }
  for (const limit of BOUNDARY_NUMERIC_LIMITS) {
    const value = boundary[limit];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new PostboxError(
        'INVALID_BODY',
        `approved sandbox boundary ${limit} must be a finite positive number: ${boundaryId}`,
      );
    }
  }
  if (typeof boundary.runBounded !== 'function') {
    throw new PostboxError(
      'INVALID_BODY',
      `approved sandbox boundary runBounded must be a function: ${boundaryId}`,
    );
  }
}

function toManifestFileName(checkId: string): string {
  const sanitized = checkId.replace(/[^A-Za-z0-9._-]+/g, '_');
  if (sanitized.length === 0 || sanitized === '.' || sanitized === '..') {
    throw new PostboxError('INVALID_BODY', `invalid checkId for manifest filename: ${checkId}`);
  }
  return `${sanitized}.json`;
}

/**
 * Assemble an explicit, opt-in G1–G6 `ApprovedProfileManifest` catalog
 * validated directly against #79 `validateApprovedProfileManifest` and ready
 * to write into a manifest directory for `loadApprovedProfileCatalog`.
 *
 * The supplied `config.registry` is the single trusted source of truth for
 * catalog probing; boundary overrides (`g1BoundaryOptions`) are rejected rather
 * than silently dropped, and G1/G2/G3 entries must carry canonical runnable
 * pins matching their respective runners.
 */
export function createGoVerificationPackCatalog(
  config: GoVerificationPackCatalogConfig,
): GoVerificationPackCatalog {
  if (!isPlainObject(config)) {
    throw new PostboxError(
      'INVALID_BODY',
      'createGoVerificationPackCatalog requires an explicit configuration object',
    );
  }
  assertValidApprovedRegistry(config.registry);

  if (
    Object.prototype.hasOwnProperty.call(config, 'g1BoundaryOptions') &&
    (config as unknown as Record<string, unknown>).g1BoundaryOptions !== undefined
  ) {
    throw new PostboxError(
      'INVALID_BODY',
      'g1BoundaryOptions is not supported for catalog assembly; supply the trusted G1 boundary via config.registry',
    );
  }

  const rawManifests: ApprovedProfileManifest[] = [];

  if (config.g1 !== undefined) {
    const g1Manifest = createGoReadinessProfile(config.g1).manifest;
    if (!Object.prototype.hasOwnProperty.call(config.registry.probes, g1Manifest.probeRef)) {
      throw new PostboxError(
        'FORBIDDEN',
        `G1 probe binding missing in approved registry: ${g1Manifest.probeRef}`,
      );
    }
    const probeSpec = config.registry.probes[g1Manifest.probeRef];
    if (
      !isPlainObject(probeSpec) ||
      typeof probeSpec.executablePath !== 'string' ||
      probeSpec.executablePath !== config.g1.probeExecutablePath
    ) {
      throw new PostboxError(
        'FORBIDDEN',
        `G1 registry probe executablePath mismatch for ${g1Manifest.probeRef}`,
      );
    }
    rawManifests.push(g1Manifest);
  }
  if (config.g2 !== undefined) {
    rawManifests.push(createGoCandidateProfileFromConfig(config.g2));
  }
  if (config.g3 !== undefined) {
    if (!Array.isArray(config.g3.expectedPackages) || config.g3.expectedPackages.length === 0) {
      throw new PostboxError(
        'INVALID_BODY',
        'G3 catalog configuration requires non-empty expectedPackages',
      );
    }
    rawManifests.push(createGoRaceProfile(config.g3).manifest);
  }
  if (config.g4 !== undefined) {
    rawManifests.push(createGoMigrationProfile(config.g4));
  }
  if (config.g5 !== undefined) {
    for (const g5Config of config.g5) {
      rawManifests.push(createGoBusinessProfile(g5Config));
    }
  }
  if (config.g6Tagged !== undefined) {
    rawManifests.push(createGoLiveTaggedProfile(config.g6Tagged).manifest);
  }
  if (config.g6Quote !== undefined) {
    rawManifests.push(createGoLiveQuoteProfile(config.g6Quote).manifest);
  }

  if (rawManifests.length === 0) {
    throw new PostboxError(
      'INVALID_BODY',
      'createGoVerificationPackCatalog requires at least one configured profile',
    );
  }
  if (rawManifests.length > MAX_CATALOG_MANIFESTS) {
    throw new PostboxError(
      'INVALID_BODY',
      `Go verification pack catalog exceeds maximum manifest count (${MAX_CATALOG_MANIFESTS})`,
    );
  }

  const byCheckId = new Map<string, ApprovedProfileManifest>();
  const usedFileNames = new Set<string>();
  const validated: ApprovedProfileManifest[] = [];

  for (const manifest of rawManifests) {
    if (byCheckId.has(manifest.checkId)) {
      throw new PostboxError(
        'INVALID_BODY',
        `duplicate checkId in Go verification pack catalog: ${manifest.checkId}`,
      );
    }
    const checked = validateApprovedProfileManifest(manifest, config.registry);
    assertValidReferencedSandboxBoundary(
      config.registry.sandboxBoundaries,
      checked.isolation.sandboxBoundary,
    );
    const fileName = toManifestFileName(checked.checkId);
    if (usedFileNames.has(fileName)) {
      throw new PostboxError(
        'INVALID_BODY',
        `manifest filename collision in Go verification pack catalog: ${fileName}`,
      );
    }
    usedFileNames.add(fileName);
    byCheckId.set(checked.checkId, checked);
    validated.push(checked);
  }

  validated.sort((a, b) => (a.checkId < b.checkId ? -1 : a.checkId > b.checkId ? 1 : 0));

  const manifestFiles: Record<string, string> = {};
  for (const manifest of validated) {
    manifestFiles[toManifestFileName(manifest.checkId)] = `${JSON.stringify(manifest, null, 2)}\n`;
  }

  return Object.freeze({
    manifests: Object.freeze(validated),
    manifestFiles: Object.freeze(manifestFiles),
    byCheckId,
    registry: config.registry,
  });
}
