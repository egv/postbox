/**
 * Optional P2 Spec Guard reference verification pack targeting #79 manifests,
 * boundaries, and classification. Strictly opt-in: callers must explicitly
 * import and install this manifest into a trusted catalog — core never
 * auto-loads this package.
 */

export {
  MAX_SCRATCH_TEMP_FILE_BYTES,
  classifyP2Unavailable,
  evaluateP2Execution,
  type P2EvidenceReport,
  type P2ExpectedIdentityParams,
  type P2GherkinDependencySpec,
  type P2RawExecutionObservation,
  type P2ScenarioCounts,
  type P2ScenarioResult,
  type P2ScratchTempFileEvidence,
} from './p2-evidence';

export {
  getP2SyntheticFixture,
  materializeReadOnlyP2Fixture,
  verifyPinnedP2FixtureContent,
  type P2FixtureName,
  type PinnedP2SyntheticFixture,
} from './p2-fixtures';

export {
  P2_CHECK_ID,
  P2_DEFAULT_SANDBOX_BOUNDARY,
  P2_EXECUTOR_REF,
  P2_PROBE_REF,
  P2_PROFILE_VERSION,
  P2_SUPPORTED_GHERKIN_PARSERS,
  assertP2IsolationBoundary,
  computePythonRuntimeDigest,
  createP2ApprovedManifest,
  createP2ProbeRegistry,
  installP2PackManifest,
  validateP2ApprovedManifest,
  validateP2ManifestInputs,
  type P2BoundaryCheckResult,
  type P2ManifestParams,
  type P2PythonRuntimeIdentity,
} from './p2-manifest';

export {
  createP2TrustedPackConfig,
  probeP2SpecGuardReadiness,
  runP2SpecGuardCheck,
  type P2SpecGuardCheckResult,
  type P2TrustedPackConfig,
  type RunP2SpecGuardCheckParams,
} from './p2-pack';

export { executeP2IsolatedSpecGuardRun, type P2RunOutcome, type P2RunParams } from './p2-runner';
