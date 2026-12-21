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
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  probeVerificationProfile,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type ProbeOptions,
  type ProfileProbeResult,
  type ProfileResourceBounds,
} from '../../src/adapters/verification-profiles';
import type { UnavailableVerificationReason } from '../../src/domain/verification';
import { classifyP1LaunchFailure, evaluateP1Execution, type P1EvidenceReport } from './p1-evidence';
import {
  P1_REQUIRED_VIEWPORTS,
  getP1SyntheticFixture,
  materializeReadOnlyFixture,
  verifyPinnedFixtureContent,
  type P1FixtureName,
  type PinnedSyntheticFixture,
} from './p1-fixtures';
import { createP1ApprovedManifest, createP1ProbeRegistry } from './p1-manifest';
import { executeP1IsolatedBrowserRun } from './p1-runner';

export interface P1TrustedPackConfig {
  readonly manifest: ApprovedProfileManifest;
  readonly registry: ApprovedProbeHandlerRegistry;
  readonly fixture: PinnedSyntheticFixture;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
}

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

interface PinnedFixtureHandle {
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
}

function openAndPinMaterializedFixture(
  filePath: string,
  fixture: PinnedSyntheticFixture,
):
  | { readonly kind: 'ok'; readonly handle: PinnedFixtureHandle }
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
  // Keep fd open on success so the original inode cannot be recycled before post-check and cleanup.
  let keepOpen = false;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      return { kind: 'tampered' };
    }
    const rawHtml = readFileSync(fd, 'utf8');
    if (!verifyPinnedFixtureContent(fixture, rawHtml)) {
      return { kind: 'tampered' };
    }
    keepOpen = true;
    return { kind: 'ok', handle: { fd, dev: opened.dev, ino: opened.ino } };
  } catch {
    return { kind: 'tampered' };
  } finally {
    if (!keepOpen) {
      closeSync(fd);
    }
  }
}

function verifyMaterializedFixtureAgainstPinned(
  filePath: string,
  fixture: PinnedSyntheticFixture,
  pinned: PinnedFixtureHandle,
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
    const rawHtml = readFileSync(checkFd, 'utf8');
    return verifyPinnedFixtureContent(fixture, rawHtml) ? 'ok' : 'tampered';
  } catch {
    return 'tampered';
  } finally {
    closeSync(checkFd);
  }
}

export function createP1TrustedPackConfig(params: {
  readonly fixtureName: P1FixtureName;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
  readonly browserExecutableInSandbox: string;
  readonly boundary: ApprovedSandboxBoundary;
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: Partial<ProfileResourceBounds>;
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
}): P1TrustedPackConfig {
  const fixture = getP1SyntheticFixture(params.fixtureName);
  const manifest = createP1ApprovedManifest({
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    browserVersion: params.browserVersion,
    browserRuntimeDigest: params.browserRuntimeDigest,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    viewports: P1_REQUIRED_VIEWPORTS.map((spec) => ({
      id: spec.id,
      width: spec.width,
      height: spec.height,
    })),
    sandboxBoundary: params.boundary.id,
    requiredCapabilities: params.requiredCapabilities,
    resourceBounds: params.resourceBounds,
  });
  const registry = createP1ProbeRegistry({
    nodeExecutablePath: params.nodeExecutablePath,
    driverScriptPath: params.driverScriptPath,
    browserExecutableInSandbox: params.browserExecutableInSandbox,
    boundary: params.boundary,
  });

  return {
    manifest,
    registry,
    fixture,
    browserVersion: params.browserVersion,
    browserRuntimeDigest: params.browserRuntimeDigest,
  };
}

export async function probeP1BrowserReadiness(
  config: P1TrustedPackConfig,
  options?: ProbeOptions,
): Promise<ProfileProbeResult> {
  const scratchCandidate = options?.scratchBaseDir ?? tmpdir();
  const guardedScratch = resolveOutsideCheckoutDir(scratchCandidate, options?.checkoutRoots);
  if (!guardedScratch.ok) {
    return buildUnreadyProbeResult(config.manifest, 'sandbox_denied', options?.now);
  }
  return probeVerificationProfile(config.manifest, config.registry, {
    ...options,
    scratchBaseDir: guardedScratch.canonicalPath,
    checkoutRoots: mergedCheckoutRoots(options?.checkoutRoots),
  });
}

export interface RunP1AcceptanceParams {
  readonly config: P1TrustedPackConfig;
  readonly boundary: ApprovedSandboxBoundary;
  readonly browserExecutableInSandbox: string;
  readonly fixtureDir?: string;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
}

function buildMetaFromConfig(config: P1TrustedPackConfig) {
  return {
    checkId: config.manifest.checkId,
    profileVersion: config.manifest.profileVersion,
    profileDigest: config.manifest.profileDigest,
    inputsDigest: config.manifest.inputsDigest,
    fixtureName: config.fixture.name,
    fixtureDigest: config.fixture.contentDigest,
    browserVersion: config.browserVersion,
    browserRuntimeDigest: config.browserRuntimeDigest,
  };
}

function configPinsMatchManifest(config: P1TrustedPackConfig): boolean {
  const inputs = config.manifest.inputs;
  const canonicalFixture = getP1SyntheticFixture(config.fixture.name);
  return (
    verifyPinnedFixtureContent(canonicalFixture, config.fixture.html) &&
    config.fixture.contentDigest === canonicalFixture.contentDigest &&
    inputs['fixtureName'] === config.fixture.name &&
    inputs['fixtureDigest'] === config.fixture.contentDigest &&
    inputs['browserVersion'] === config.browserVersion &&
    inputs['browserRuntimeDigest'] === config.browserRuntimeDigest
  );
}

function failClosedUnknown(
  meta: ReturnType<typeof buildMetaFromConfig>,
  trusted: boolean,
): {
  readonly report: P1EvidenceReport;
  readonly screenshots: Readonly<Record<string, Uint8Array>>;
} {
  const report = evaluateP1Execution({
    checkId: meta.checkId,
    profileVersion: meta.profileVersion,
    profileDigest: meta.profileDigest,
    inputsDigest: meta.inputsDigest,
    expectedFixtureDigest: meta.fixtureDigest,
    expectedBrowserVersion: meta.browserVersion,
    expectedBrowserRuntimeDigest: meta.browserRuntimeDigest,
    observation: { trusted },
  });
  return { report, screenshots: {} };
}

export async function runP1BrowserAcceptanceCheck(params: RunP1AcceptanceParams): Promise<{
  readonly report: P1EvidenceReport;
  readonly screenshots: Readonly<Record<string, Uint8Array>>;
}> {
  const meta = buildMetaFromConfig(params.config);

  if (!configPinsMatchManifest(params.config)) {
    return failClosedUnknown(meta, true);
  }

  // Enforce canonical segment-aware outside-checkout isolation BEFORE creating any dir or file.
  const guardedScratch = resolveOutsideCheckoutDir(
    params.scratchBaseDir ?? tmpdir(),
    params.checkoutRoots,
  );
  if (!guardedScratch.ok) {
    return {
      report: classifyP1LaunchFailure({
        ...meta,
        reason: 'sandbox_denied',
      }),
      screenshots: {},
    };
  }

  let explicitFixtureDir: string | undefined;
  if (params.fixtureDir !== undefined) {
    const guardedFixtureDir = resolveOutsideCheckoutDir(params.fixtureDir, params.checkoutRoots);
    if (!guardedFixtureDir.ok) {
      return {
        report: classifyP1LaunchFailure({
          ...meta,
          reason: guardedFixtureDir.reason,
        }),
        screenshots: {},
      };
    }
    explicitFixtureDir = guardedFixtureDir.canonicalPath;
  }

  let tempFixtureDir = '';
  let materializedFilePath = '';
  let pinnedFixture: PinnedFixtureHandle | undefined;
  let cleanupFailed = false;
  let result: {
    readonly report: P1EvidenceReport;
    readonly screenshots: Readonly<Record<string, Uint8Array>>;
  };

  try {
    let targetDir: string;
    if (explicitFixtureDir !== undefined) {
      targetDir = explicitFixtureDir;
    } else {
      tempFixtureDir = mkdtempSync(join(guardedScratch.canonicalPath, 'postbox-p1-fixture-'));
      chmodSync(tempFixtureDir, 0o700);
      targetDir = realpathSync(tempFixtureDir);
    }

    const materialized = materializeReadOnlyFixture(targetDir, params.config.fixture.name);
    materializedFilePath = materialized.filePath;

    const preLaunchIntegrity = openAndPinMaterializedFixture(
      materialized.filePath,
      params.config.fixture,
    );
    if (preLaunchIntegrity.kind !== 'ok') {
      result =
        preLaunchIntegrity.kind === 'missing'
          ? {
              report: classifyP1LaunchFailure({ ...meta, reason: 'fixture_unavailable' }),
              screenshots: {},
            }
          : failClosedUnknown(meta, true);
    } else {
      pinnedFixture = preLaunchIntegrity.handle;
      const runOutcome = await executeP1IsolatedBrowserRun({
        manifest: params.config.manifest,
        boundary: params.boundary,
        fixturePath: materialized.filePath,
        browserExecutableInSandbox: params.browserExecutableInSandbox,
        scratchBaseDir: guardedScratch.canonicalPath,
        checkoutRoots: mergedCheckoutRoots(params.checkoutRoots),
        nodeExecutablePath: params.nodeExecutablePath,
        driverScriptPath: params.driverScriptPath,
      });

      if (runOutcome.kind === 'unavailable') {
        if (runOutcome.reason === 'input_unavailable') {
          const postIntegrity = verifyMaterializedFixtureAgainstPinned(
            materialized.filePath,
            params.config.fixture,
            pinnedFixture,
          );
          if (postIntegrity === 'tampered') {
            result = failClosedUnknown(meta, true);
          } else {
            result = {
              report: classifyP1LaunchFailure({ ...meta, reason: 'input_unavailable' }),
              screenshots: {},
            };
          }
        } else {
          result = {
            report: classifyP1LaunchFailure({
              ...meta,
              reason: runOutcome.reason,
            }),
            screenshots: {},
          };
        }
      } else if (runOutcome.kind === 'unknown') {
        result = failClosedUnknown(meta, runOutcome.reason !== 'untrusted_observation');
      } else {
        const postIntegrity = verifyMaterializedFixtureAgainstPinned(
          materialized.filePath,
          params.config.fixture,
          pinnedFixture,
        );
        if (postIntegrity !== 'ok') {
          result = failClosedUnknown(meta, true);
        } else {
          const report = evaluateP1Execution({
            checkId: meta.checkId,
            profileVersion: meta.profileVersion,
            profileDigest: meta.profileDigest,
            inputsDigest: meta.inputsDigest,
            expectedFixtureDigest: meta.fixtureDigest,
            expectedBrowserVersion: meta.browserVersion,
            expectedBrowserRuntimeDigest: meta.browserRuntimeDigest,
            observation: runOutcome.observation,
          });
          result = {
            report,
            screenshots: report.classification.outcome === 'unknown' ? {} : runOutcome.screenshots,
          };
        }
      }
    }
  } catch (err) {
    const reason: UnavailableVerificationReason = isPermissionError(err)
      ? 'sandbox_denied'
      : 'fixture_unavailable';
    result = {
      report: classifyP1LaunchFailure({
        ...meta,
        reason,
      }),
      screenshots: {},
    };
  } finally {
    try {
      if (materializedFilePath !== '' && pinnedFixture !== undefined) {
        try {
          const entry = lstatSync(materializedFilePath);
          const matchesOwnedFile =
            !entry.isSymbolicLink() &&
            entry.isFile() &&
            entry.dev === pinnedFixture.dev &&
            entry.ino === pinnedFixture.ino;
          if (matchesOwnedFile) {
            if (tempFixtureDir === '') {
              unlinkSync(materializedFilePath);
            } else {
              chmodSync(materializedFilePath, 0o600);
            }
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
      if (pinnedFixture !== undefined) {
        try {
          closeSync(pinnedFixture.fd);
        } catch {
          cleanupFailed = true;
        }
      }
    }
  }

  if (cleanupFailed) {
    return {
      report: classifyP1LaunchFailure({
        ...meta,
        reason: 'runtime_unavailable',
      }),
      screenshots: {},
    };
  }

  return result;
}
