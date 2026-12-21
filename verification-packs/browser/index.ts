/**
 * Optional browser reference verification packs (P1 and P3) targeting #79
 * manifests, boundaries, and classification. Strictly opt-in: callers must
 * explicitly import and install these manifests into a trusted catalog — core
 * never auto-loads this package.
 */

export {
  MAX_PNG_ARTIFACT_BYTES,
  classifyP1LaunchFailure,
  evaluateP1Execution,
  validatePngScreenshotBytes,
  type P1ElementWrapSample,
  type P1EvaluatedViewport,
  type P1EvidenceReport,
  type P1RawExecutionObservation,
  type P1ScreenshotArtifact,
  type P1ViewportMeasurement,
} from './p1-evidence';

export {
  P1_REQUIRED_VIEWPORTS,
  getP1SyntheticFixture,
  materializeReadOnlyFixture,
  verifyPinnedFixtureContent,
  type P1FixtureName,
  type P1ViewportSpec,
  type PinnedSyntheticFixture,
} from './p1-fixtures';

export {
  P1_CHECK_ID,
  P1_DEFAULT_SANDBOX_BOUNDARY,
  P1_EXECUTOR_REF,
  P1_PROBE_REF,
  P1_PROFILE_VERSION,
  createP1ApprovedManifest,
  createP1ProbeRegistry,
  installP1PackManifest,
  type P1ManifestParams,
  type P1ManifestViewportInput,
} from './p1-manifest';

export {
  createP1TrustedPackConfig,
  probeP1BrowserReadiness,
  runP1BrowserAcceptanceCheck,
  type P1TrustedPackConfig,
  type RunP1AcceptanceParams,
} from './p1-pack';

export { executeP1IsolatedBrowserRun, type P1RunOutcome, type P1RunParams } from './p1-runner';

export {
  computeBrowserRuntimeDigest,
  createLinuxBrowserBwrapBoundary,
  type LinuxBrowserBwrapBoundaryOptions,
} from './p1-sandbox';

export {
  classifyP3Unavailable,
  evaluateP3ColdLoadEvidence,
  type P3BaselineIdentity,
  type P3ColdLoadSample,
  type P3MeasurementReport,
  type P3SurfaceSummary,
} from './p3-evidence';

export {
  getP3SyntheticSiteFixture,
  materializeReadOnlyP3SiteFixture,
  verifyP3SiteFixtureDigests,
  type P3SurfaceFixture,
  type P3SyntheticSiteFixture,
} from './p3-fixtures';

export {
  P3_CHECK_ID,
  P3_DEFAULT_SANDBOX_BOUNDARY,
  P3_EXECUTOR_REF,
  P3_PROBE_REF,
  P3_PROFILE_VERSION,
  assertIsolatedLoopbackBoundary,
  createP3ApprovedManifest,
  createP3ProbeRegistry,
  installP3PackManifest,
  type P3BoundaryCompatibility,
  type P3ManifestParams,
} from './p3-manifest';

export {
  createP3TrustedPackConfig,
  probeP3WebMeasureReadiness,
  runP3WebMeasurementCheck,
  type P3TrustedPackConfig,
} from './p3-pack';

export { executeP3IsolatedLoopbackRun, type P3RunOutcome, type P3RunParams } from './p3-runner';
