import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  probeVerificationProfile,
  validateApprovedProfileManifest,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type ProbeOptions,
  type ProfileProbeResult,
  type ProfileResourceBounds,
} from '../../src/adapters/verification-profiles';
import type { UnavailableVerificationReason } from '../../src/domain/verification';
import {
  classifyP3Unavailable,
  evaluateP3ColdLoadEvidence,
  type P3BaselineIdentity,
  type P3MeasurementReport,
} from './p3-evidence';
import {
  getP3SyntheticSiteFixture,
  materializeReadOnlyP3SiteFixture,
  verifyP3SiteFixtureDigests,
  type P3SyntheticSiteFixture,
} from './p3-fixtures';
import {
  assertIsolatedLoopbackBoundary,
  createP3ApprovedManifest,
  createP3ProbeRegistry,
} from './p3-manifest';
import { executeP3IsolatedLoopbackRun } from './p3-runner';

export interface P3TrustedPackConfig {
  readonly manifest: ApprovedProfileManifest;
  readonly registry: ApprovedProbeHandlerRegistry;
  readonly site: P3SyntheticSiteFixture;
  readonly baseline: P3BaselineIdentity;
  readonly requestedSurfaces: readonly string[];
  readonly samplesPerSurface: number;
}

interface P3ImmutableConfigSnapshot {
  readonly manifest: ApprovedProfileManifest;
  readonly site: P3SyntheticSiteFixture;
  readonly baseline: P3BaselineIdentity;
  readonly requestedSurfaces: readonly string[];
  readonly samplesPerSurface: number;
}

const DEFAULT_SAMPLES_PER_SURFACE = 3;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function isPermissionError(err: unknown): boolean {
  return isErrno(err) && (err.code === 'EACCES' || err.code === 'EPERM');
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== '..';
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return Object.freeze(value);
}

function cloneAndFreeze<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

function cloneRegistrySnapshot(
  registry: ApprovedProbeHandlerRegistry,
): ApprovedProbeHandlerRegistry {
  const probes = Object.fromEntries(
    Object.entries(registry.probes).map(([key, def]) => [
      key,
      Object.freeze({
        executablePath: def.executablePath,
        args: Object.freeze([...def.args]),
        ...(def.readOnlyFiles ? { readOnlyFiles: Object.freeze([...def.readOnlyFiles]) } : {}),
      }),
    ]),
  );
  const executors = new Set(registry.executors);
  const sandboxBoundaries = { ...registry.sandboxBoundaries };
  return Object.freeze({
    probes: Object.freeze(probes),
    executors,
    sandboxBoundaries: Object.freeze(sandboxBoundaries),
  });
}

function defaultCheckoutRoots(): readonly string[] {
  return [fileURLToPath(new URL('../..', import.meta.url)), process.cwd()];
}

function mergedCheckoutRoots(extraRoots?: readonly string[]): readonly string[] {
  return [...defaultCheckoutRoots(), ...(extraRoots ?? [])];
}

function resolveOutsideCheckoutDir(
  dirPath: string,
  checkoutRoots?: readonly string[],
):
  | { readonly ok: true; readonly canonicalPath: string }
  | { readonly ok: false; readonly reason: 'sandbox_denied' | 'fixture_unavailable' } {
  if (typeof dirPath !== 'string' || !isAbsolute(dirPath) || CONTROL_CHARS.test(dirPath)) {
    return { ok: false, reason: 'sandbox_denied' };
  }
  let canonicalDir: string;
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: 'fixture_unavailable' };
    }
    canonicalDir = realpathSync(dirPath);
  } catch (err) {
    return {
      ok: false,
      reason: isPermissionError(err) ? 'sandbox_denied' : 'fixture_unavailable',
    };
  }

  for (const root of mergedCheckoutRoots(checkoutRoots)) {
    try {
      const canonicalRoot = realpathSync(root);
      if (isPathInside(canonicalRoot, canonicalDir)) {
        return { ok: false, reason: 'sandbox_denied' };
      }
    } catch {
      return { ok: false, reason: 'sandbox_denied' };
    }
  }
  return { ok: true, canonicalPath: canonicalDir };
}

function buildUnreadyProbeResult(
  manifest: ApprovedProfileManifest,
  reason: 'sandbox_denied' | 'fixture_unavailable',
  now?: () => Date,
): ProfileProbeResult {
  const probedAt = (now ?? (() => new Date()))().toISOString();
  return {
    status: 'unready',
    checkId: manifest.checkId,
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    inputsDigest: manifest.inputsDigest,
    requiredCapabilities: [...manifest.requiredCapabilities],
    probedAt,
    outcome: 'unavailable',
    reason,
    isFailClosed: true,
  };
}

function sameStringArray(a: unknown, b: readonly string[]): boolean {
  return Array.isArray(a) && a.length === b.length && a.every((item, index) => item === b[index]);
}

function sameSiteFixture(
  actual: P3SyntheticSiteFixture,
  expected: P3SyntheticSiteFixture,
): boolean {
  if (
    actual.siteId !== expected.siteId ||
    actual.bundleDigest !== expected.bundleDigest ||
    actual.surfaces.length !== expected.surfaces.length
  ) {
    return false;
  }
  return actual.surfaces.every((surface, index) => {
    const exp = expected.surfaces[index];
    return (
      exp !== undefined &&
      surface.surfaceId === exp.surfaceId &&
      surface.routePath === exp.routePath &&
      surface.html === exp.html &&
      surface.contentDigest === exp.contentDigest
    );
  });
}

function buildExpectedSurfaceDigests(
  site: P3SyntheticSiteFixture,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    site.surfaces.map((surface) => [surface.surfaceId, surface.contentDigest]),
  );
}

function snapshotPinsMatchManifest(snapshot: P3ImmutableConfigSnapshot): boolean {
  const canonicalSite = getP3SyntheticSiteFixture();
  if (
    !verifyP3SiteFixtureDigests(snapshot.site) ||
    !sameSiteFixture(snapshot.site, canonicalSite)
  ) {
    return false;
  }
  const availableSurfaces = new Set(snapshot.site.surfaces.map((s) => s.surfaceId));
  if (
    !Array.isArray(snapshot.requestedSurfaces) ||
    snapshot.requestedSurfaces.length === 0 ||
    snapshot.requestedSurfaces.some((surfaceId) => !availableSurfaces.has(surfaceId))
  ) {
    return false;
  }
  const inputs = snapshot.manifest.inputs;
  const baseline = snapshot.baseline;
  return (
    snapshot.manifest.isolation.network === 'loopback_isolated' &&
    baseline.isolationNetworkMode === 'loopback_isolated' &&
    baseline.fixtureBundleDigest === snapshot.site.bundleDigest &&
    inputs['baselineId'] === baseline.baselineId &&
    inputs['revisionSha'] === baseline.revisionSha &&
    inputs['fixtureBundleDigest'] === baseline.fixtureBundleDigest &&
    inputs['browserVersion'] === baseline.browserVersion &&
    inputs['browserRuntimeDigest'] === baseline.browserRuntimeDigest &&
    inputs['isolationNetworkMode'] === 'loopback_isolated' &&
    inputs['samplesPerSurface'] === snapshot.samplesPerSurface &&
    sameStringArray(inputs['requestedSurfaces'], snapshot.requestedSurfaces)
  );
}

function snapshotAndValidateConfig(
  config: P3TrustedPackConfig,
):
  | { readonly ok: true; readonly snapshot: P3ImmutableConfigSnapshot }
  | { readonly ok: false; readonly snapshot: P3ImmutableConfigSnapshot } {
  let rawManifest: ApprovedProfileManifest;
  let site: P3SyntheticSiteFixture;
  let baseline: P3BaselineIdentity;
  let requestedSurfaces: readonly string[];
  const samplesPerSurface = config.samplesPerSurface;
  try {
    rawManifest = cloneAndFreeze(config.manifest);
    site = cloneAndFreeze(config.site);
    baseline = cloneAndFreeze(config.baseline);
    requestedSurfaces = cloneAndFreeze([...config.requestedSurfaces]);
  } catch {
    return {
      ok: false,
      snapshot: Object.freeze({
        manifest: config.manifest,
        site: getP3SyntheticSiteFixture(),
        baseline: config.baseline,
        requestedSurfaces: [],
        samplesPerSurface,
      }),
    };
  }

  let validatedManifest: ApprovedProfileManifest;
  try {
    validatedManifest = deepFreeze(validateApprovedProfileManifest(structuredClone(rawManifest)));
  } catch {
    return {
      ok: false,
      snapshot: Object.freeze({
        manifest: rawManifest,
        site,
        baseline,
        requestedSurfaces,
        samplesPerSurface,
      }),
    };
  }

  const snapshot: P3ImmutableConfigSnapshot = Object.freeze({
    manifest: validatedManifest,
    site,
    baseline,
    requestedSurfaces,
    samplesPerSurface,
  });

  if (!snapshotPinsMatchManifest(snapshot)) {
    return { ok: false, snapshot };
  }
  return { ok: true, snapshot };
}

interface PinnedSiteHandle {
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
  readonly rawBytes: Buffer;
}

function openAndPinMaterializedSite(
  filePath: string,
  expectedSite: P3SyntheticSiteFixture,
):
  | { readonly kind: 'ok'; readonly handle: PinnedSiteHandle }
  | { readonly kind: 'missing' }
  | { readonly kind: 'tampered' } {
  let entry;
  try {
    entry = lstatSync(filePath);
  } catch (err) {
    return isErrno(err) && err.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'tampered' };
  }
  if (entry.isSymbolicLink() || !entry.isFile()) {
    return { kind: 'tampered' };
  }

  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    return isErrno(err) && err.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'tampered' };
  }
  let keepOpen = false;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      return { kind: 'tampered' };
    }
    const rawBytes = readFileSync(fd);
    const parsed = JSON.parse(rawBytes.toString('utf8')) as P3SyntheticSiteFixture;
    if (!verifyP3SiteFixtureDigests(parsed) || !sameSiteFixture(parsed, expectedSite)) {
      return { kind: 'tampered' };
    }
    keepOpen = true;
    return { kind: 'ok', handle: { fd, dev: opened.dev, ino: opened.ino, rawBytes } };
  } catch {
    return { kind: 'tampered' };
  } finally {
    if (!keepOpen) {
      closeSync(fd);
    }
  }
}

function verifyMaterializedSiteAgainstPinned(
  filePath: string,
  pinned: PinnedSiteHandle,
): 'ok' | 'missing' | 'tampered' {
  let entry;
  try {
    entry = lstatSync(filePath);
  } catch (err) {
    return isErrno(err) && err.code === 'ENOENT' ? 'missing' : 'tampered';
  }
  if (
    entry.isSymbolicLink() ||
    !entry.isFile() ||
    entry.dev !== pinned.dev ||
    entry.ino !== pinned.ino
  ) {
    return 'tampered';
  }

  let checkFd: number;
  try {
    checkFd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    return isErrno(err) && err.code === 'ENOENT' ? 'missing' : 'tampered';
  }
  try {
    const opened = fstatSync(checkFd);
    if (!opened.isFile() || opened.dev !== pinned.dev || opened.ino !== pinned.ino) {
      return 'tampered';
    }
    const currentBytes = readFileSync(checkFd);
    return currentBytes.equals(pinned.rawBytes) ? 'ok' : 'tampered';
  } catch {
    return 'tampered';
  } finally {
    closeSync(checkFd);
  }
}

function failClosedUnknown(
  snapshot: P3ImmutableConfigSnapshot,
  observation: unknown,
): P3MeasurementReport {
  return evaluateP3ColdLoadEvidence({
    checkId: snapshot.manifest.checkId,
    profileVersion: snapshot.manifest.profileVersion,
    profileDigest: snapshot.manifest.profileDigest,
    inputsDigest: snapshot.manifest.inputsDigest,
    expectedBaseline: snapshot.baseline,
    expectedSurfaceDigests: buildExpectedSurfaceDigests(snapshot.site),
    requestedSurfaces: snapshot.requestedSurfaces,
    requestedSamplesPerSurface: snapshot.samplesPerSurface,
    observation,
  });
}

function classifyUnavailableFromSnapshot(
  snapshot: P3ImmutableConfigSnapshot,
  reason: UnavailableVerificationReason,
): P3MeasurementReport {
  return classifyP3Unavailable({
    checkId: snapshot.manifest.checkId,
    profileVersion: snapshot.manifest.profileVersion,
    profileDigest: snapshot.manifest.profileDigest,
    inputsDigest: snapshot.manifest.inputsDigest,
    expectedBaseline: snapshot.baseline,
    requestedSurfaces: snapshot.requestedSurfaces,
    requestedSamplesPerSurface: snapshot.samplesPerSurface,
    reason,
  });
}

export function createP3TrustedPackConfig(params: {
  readonly baselineId: string;
  readonly revisionSha: string;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
  readonly browserExecutableInSandbox: string;
  readonly boundary: ApprovedSandboxBoundary;
  readonly requestedSurfaces?: readonly string[];
  readonly samplesPerSurface?: number;
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: Partial<ProfileResourceBounds>;
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
}): P3TrustedPackConfig {
  const site = getP3SyntheticSiteFixture();
  const knownSurfaces = new Set(site.surfaces.map((surface) => surface.surfaceId));
  const requestedSurfaces = Object.freeze(
    params.requestedSurfaces
      ? [...params.requestedSurfaces]
      : site.surfaces.map((surface) => surface.surfaceId),
  );
  if (
    requestedSurfaces.length === 0 ||
    requestedSurfaces.some((surfaceId) => !knownSurfaces.has(surfaceId))
  ) {
    throw new Error('requestedSurfaces must be a non-empty subset of the pinned P3 site surfaces');
  }

  const samplesPerSurface = params.samplesPerSurface ?? DEFAULT_SAMPLES_PER_SURFACE;
  const manifest = deepFreeze(
    createP3ApprovedManifest({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      baselineId: params.baselineId,
      revisionSha: params.revisionSha,
      browserVersion: params.browserVersion,
      browserRuntimeDigest: params.browserRuntimeDigest,
      fixtureBundleDigest: site.bundleDigest,
      requestedSurfaces,
      samplesPerSurface,
      sandboxBoundary: params.boundary.id,
      requiredCapabilities: params.requiredCapabilities,
      resourceBounds: params.resourceBounds,
    }),
  );
  const registry = createP3ProbeRegistry({
    nodeExecutablePath: params.nodeExecutablePath,
    driverScriptPath: params.driverScriptPath,
    browserExecutableInSandbox: params.browserExecutableInSandbox,
    boundary: params.boundary,
  });
  const baseline: P3BaselineIdentity = Object.freeze({
    baselineId: params.baselineId,
    revisionSha: params.revisionSha,
    fixtureBundleDigest: site.bundleDigest,
    browserVersion: params.browserVersion,
    browserRuntimeDigest: params.browserRuntimeDigest,
    isolationNetworkMode: 'loopback_isolated' as const,
  });

  return Object.freeze({
    manifest,
    registry,
    site,
    baseline,
    requestedSurfaces,
    samplesPerSurface,
  });
}

export async function probeP3WebMeasureReadiness(
  config: P3TrustedPackConfig,
  options?: ProbeOptions,
): Promise<ProfileProbeResult> {
  const validated = snapshotAndValidateConfig(config);
  const { snapshot } = validated;
  if (!validated.ok) {
    return buildUnreadyProbeResult(snapshot.manifest, 'sandbox_denied', options?.now);
  }
  const scratchCandidate = options?.scratchBaseDir ?? tmpdir();
  const guardedScratch = resolveOutsideCheckoutDir(scratchCandidate, options?.checkoutRoots);
  if (!guardedScratch.ok) {
    return buildUnreadyProbeResult(snapshot.manifest, 'sandbox_denied', options?.now);
  }
  const registrySnapshot = cloneRegistrySnapshot(config.registry);
  const boundary = registrySnapshot.sandboxBoundaries[snapshot.manifest.isolation.sandboxBoundary];
  const compatibility = assertIsolatedLoopbackBoundary(boundary, snapshot.manifest);
  if (!compatibility.compatible) {
    return buildUnreadyProbeResult(snapshot.manifest, 'sandbox_denied', options?.now);
  }
  return probeVerificationProfile(snapshot.manifest, registrySnapshot, {
    ...options,
    scratchBaseDir: guardedScratch.canonicalPath,
    checkoutRoots: mergedCheckoutRoots(options?.checkoutRoots),
  });
}

export async function runP3WebMeasurementCheck(params: {
  readonly config: P3TrustedPackConfig;
  readonly boundary: ApprovedSandboxBoundary | undefined;
  readonly browserExecutableInSandbox: string;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
}): Promise<P3MeasurementReport> {
  const validated = snapshotAndValidateConfig(params.config);
  const { snapshot } = validated;

  if (!validated.ok) {
    return failClosedUnknown(snapshot, { trusted: true, baseline: {}, samples: [] });
  }

  const compatibility = assertIsolatedLoopbackBoundary(params.boundary, snapshot.manifest);
  if (!compatibility.compatible || !params.boundary) {
    return classifyUnavailableFromSnapshot(snapshot, 'sandbox_denied');
  }

  const guardedScratch = resolveOutsideCheckoutDir(
    params.scratchBaseDir ?? tmpdir(),
    params.checkoutRoots,
  );
  if (!guardedScratch.ok) {
    return classifyUnavailableFromSnapshot(snapshot, 'sandbox_denied');
  }

  let tempFixtureDir = '';
  let materializedFilePath = '';
  let pinnedSite: PinnedSiteHandle | undefined;
  let cleanupFailed = false;
  let report: P3MeasurementReport;

  try {
    tempFixtureDir = mkdtempSync(join(guardedScratch.canonicalPath, 'postbox-p3-fixture-'));
    chmodSync(tempFixtureDir, 0o700);
    const targetDir = realpathSync(tempFixtureDir);

    const materialized = materializeReadOnlyP3SiteFixture(targetDir);
    materializedFilePath = materialized.filePath;

    const preLaunchIntegrity = openAndPinMaterializedSite(materialized.filePath, snapshot.site);
    if (preLaunchIntegrity.kind !== 'ok') {
      report =
        preLaunchIntegrity.kind === 'missing'
          ? classifyUnavailableFromSnapshot(snapshot, 'fixture_unavailable')
          : failClosedUnknown(snapshot, { trusted: true, baseline: {}, samples: [] });
    } else {
      pinnedSite = preLaunchIntegrity.handle;
      const runOutcome = await executeP3IsolatedLoopbackRun({
        manifest: snapshot.manifest,
        boundary: params.boundary,
        siteFixturePath: materialized.filePath,
        browserExecutableInSandbox: params.browserExecutableInSandbox,
        scratchBaseDir: guardedScratch.canonicalPath,
        checkoutRoots: mergedCheckoutRoots(params.checkoutRoots),
        nodeExecutablePath: params.nodeExecutablePath,
        driverScriptPath: params.driverScriptPath,
      });

      if (runOutcome.kind === 'unavailable') {
        if (
          runOutcome.reason === 'input_unavailable' ||
          runOutcome.reason === 'fixture_unavailable'
        ) {
          const postIntegrity = verifyMaterializedSiteAgainstPinned(
            materialized.filePath,
            pinnedSite,
          );
          report =
            postIntegrity === 'tampered'
              ? failClosedUnknown(snapshot, { trusted: true, baseline: {}, samples: [] })
              : classifyUnavailableFromSnapshot(snapshot, runOutcome.reason);
        } else {
          report = classifyUnavailableFromSnapshot(snapshot, runOutcome.reason);
        }
      } else if (runOutcome.kind === 'unknown') {
        report =
          runOutcome.reason === 'untrusted_observation'
            ? failClosedUnknown(snapshot, { trusted: false })
            : failClosedUnknown(snapshot, { trusted: true, baseline: {}, samples: [] });
      } else {
        const postIntegrity = verifyMaterializedSiteAgainstPinned(
          materialized.filePath,
          pinnedSite,
        );
        if (postIntegrity !== 'ok') {
          report = failClosedUnknown(snapshot, { trusted: true, baseline: {}, samples: [] });
        } else {
          report = evaluateP3ColdLoadEvidence({
            checkId: snapshot.manifest.checkId,
            profileVersion: snapshot.manifest.profileVersion,
            profileDigest: snapshot.manifest.profileDigest,
            inputsDigest: snapshot.manifest.inputsDigest,
            expectedBaseline: snapshot.baseline,
            expectedSurfaceDigests: buildExpectedSurfaceDigests(snapshot.site),
            requestedSurfaces: snapshot.requestedSurfaces,
            requestedSamplesPerSurface: snapshot.samplesPerSurface,
            observation: runOutcome.observation,
          });
        }
      }
    }
  } catch (err) {
    const reason: UnavailableVerificationReason = isPermissionError(err)
      ? 'sandbox_denied'
      : 'fixture_unavailable';
    report = classifyUnavailableFromSnapshot(snapshot, reason);
  } finally {
    try {
      if (materializedFilePath !== '' && pinnedSite !== undefined) {
        try {
          const entry = lstatSync(materializedFilePath);
          const matchesOwnedFile =
            !entry.isSymbolicLink() &&
            entry.isFile() &&
            entry.dev === pinnedSite.dev &&
            entry.ino === pinnedSite.ino;
          if (matchesOwnedFile) {
            chmodSync(materializedFilePath, 0o600);
          }
        } catch (cleanupErr) {
          if (!(isErrno(cleanupErr) && cleanupErr.code === 'ENOENT')) {
            cleanupFailed = true;
          }
        }
      }
      if (tempFixtureDir !== '') {
        try {
          rmSync(tempFixtureDir, { recursive: true, force: true });
        } catch (cleanupErr) {
          if (!(isErrno(cleanupErr) && cleanupErr.code === 'ENOENT')) {
            cleanupFailed = true;
          }
        }
      }
    } finally {
      if (pinnedSite !== undefined) {
        try {
          closeSync(pinnedSite.fd);
        } catch {
          cleanupFailed = true;
        }
      }
    }
  }

  if (cleanupFailed) {
    return classifyUnavailableFromSnapshot(snapshot, 'runtime_unavailable');
  }

  return report;
}
