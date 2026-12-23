# P2 Spec Guard Verification Pack

Optional, strictly opt-in reference verification pack for deterministic synthetic catalog and
Gherkin scenario verification built on the `#79` approved profile manifest, sandbox boundary, and
classification contracts. Core never auto-loads this pack.

## Opt-In Installation Flow

1. Construct a trusted pack configuration with `createP2TrustedPackConfig(...)`, pinning:
   - `pythonVersion` and `pythonRuntimeDigest` (computed via `computePythonRuntimeDigest`),
   - `gherkinDependencies` with explicit versions and SHA-256 digests (at least one supported
     parser: `gherkin` or `behave`),
   - `fixtureName` (`'passing'` or `'failing'`) and canonical fixture digest, and
   - an approved `#79` `ApprovedSandboxBoundary`.
2. Explicitly install the validated manifest into a canonical read-only catalog directory with
   `installP2PackManifest(catalogDir, fileName, config.manifest)` (`0o444`, `O_CREAT | O_EXCL | O_NOFOLLOW`).
3. Load the catalog with `#79` `loadApprovedProfileCatalog(catalogDir, config.registry)`.
4. Probe readiness with `probeP2SpecGuardReadiness(config, options)` (delegates to
   `probeVerificationProfile`) and resolve readiness with `#79` `resolveCheckReadinessStatus`.
5. Run checks with `runP2SpecGuardCheck(...)`, which snapshots config immutably, pins the
   read-only catalog fixture via `O_NOFOLLOW` descriptor + `(dev, ino)` + SHA-256 before and after
   execution, evaluates via `evaluateP2Execution`, and cleans up owned scratch artifacts.

## Isolation Invariants

- **Network**: strictly `none` (enforced at manifest validation, install, probe, and run).
- **Inputs**: read-only synthetic catalog fixture mounted with `readOnlyInput: true` and verified
  for digest invariance before and after execution.
- **Scratch**: disposable temporary directory strictly outside checkout roots and outside the
  read-only fixture directory; validated before creating any directory or file.
- **Environment**: scrubbed minimal environment with no Git metadata and no host credentials.
- **No fetch / install**: never downloads packages, invokes package managers, or widens network
  access. Missing runtimes or parser modules fail closed as `unavailable`.
- **Fail-closed cleanup**: ownership-tracked scratch teardown; ambiguous cleanup failures return
  non-retryable `unknown` (`contradictory_observation`) while preserving verified product assertion
  failures with `diagnosticCode: 'scratch_cleanup_failed'`.

## Portable Tests vs. Env-Gated Real Isolated Smoke

- Default CI tests in `tests/verification-packs/specguard/` are portable and deterministic with
  zero host Python or Gherkin installation required.
- The local Python driver contract test in `tests/verification-packs/specguard/p2-manifest-runner.test.ts`
  is explicitly opt-in via `POSTBOX_ENABLE_P2_PYTHON_TESTS=1` (uses a synthetic parser module; not
  isolated smoke).
- The real isolated smoke test in `tests/verification-packs/specguard/p2-acceptance.test.ts` is
  explicitly env-gated via `POSTBOX_SPECGUARD_REAL_SMOKE=1` and requires the operator to supply:
  - `POSTBOX_SPECGUARD_PYTHON_BIN` (absolute path to the pinned Python binary),
  - `POSTBOX_SPECGUARD_PYTHON_VERSION` (exact version string),
  - `POSTBOX_SPECGUARD_PYTHON_RUNTIME_DIGEST` (64-char SHA-256 runtime digest), and
  - `POSTBOX_SPECGUARD_GHERKIN_DEPS_JSON` (JSON array of pinned `{ name, version, digest }` entries).

Never commit host paths, credentials, or local environment diagnostics.

## Activation Prerequisite

Real isolated catalog execution inside an approved `network: 'none'` sandbox boundary with the
pinned Python runtime and supported Gherkin parser must succeed before activating this pack.
Denied, skipped, unavailable, or simulated checks do **not** activate the pack.
