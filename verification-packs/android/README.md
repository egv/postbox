# P4 Android Specialist Verification Pack

Optional, explicitly installed specialist verification pack targeting merged #79 profile manifest, probe registry, sandbox boundary, and evidence interfaces. Never auto-loaded by core.

## Opt-In Installation Flow

1. Construct an approved manifest pinning emulator version/digest, ADB digest, AVD image digest, required native library names/versions/digests, isolated loopback ADB port, even emulator console port, AVD identifier, instrumentation component, and synthetic fixture digest:
   - `createP4ApprovedManifest(params)`
2. Install the manifest read-only (`0o444`, `O_CREAT | O_EXCL | O_NOFOLLOW`) into an approved local catalog directory:
   - `installP4PackManifest(manifestDir, fileName, manifest)`
3. Load the catalog with #79 `loadApprovedProfileCatalog(manifestDir, registry)`.
4. Build an immutable factory-bound trusted pack configuration via `createP4TrustedPackConfig(config)` bound to a dedicated, approved isolated sandbox boundary. Both `probeP4AndroidReadiness` and `runP4AndroidSpecialistCheck` reject copied or plain configs with compatible boundaries before launch.
5. Probe readiness via `probeP4AndroidReadiness(config)` and resolve status with #79 `resolveCheckReadinessStatus(checkId, catalog, probeResults, options)`.
6. Execute checks via `runP4AndroidSpecialistCheck(config)`.

## Strict Isolation Invariants

- Requires a dedicated approved boundary supporting `loopback_isolated` network mode (excluding host ADB port `5037`) with:
  - `readOnlyInput: true`
  - `scratchMode: 'disposable_outside_checkout'`
  - `noGitMetadata: true`
  - `noHostCredentials: true`
  - bounded `resourceBounds` within boundary limits
- Built-in #79 `network: 'none'` boundaries (including `createLinuxCgroupBwrapBoundary`) are **incompatible** and rejected fail-closed as `sandbox_denied` before scratch creation or launch.
- Driver verifies canonical `O_NOFOLLOW` SHA-256 digests for emulator binary, ADB binary, AVD image, native libraries against `libraries.manifest.json`, and synthetic fixture before execution; passes `-no-snapshot-load`, `-no-snapshot-save`, `-read-only`, and `-system` with the canonical verified AVD image path.
- Pack enforces exact P4 driver probe reply shapes before #79 can issue an offer, always materializes the canonical read-only (`0o444`) probe fixture outside checkout, holds an open `O_NOFOLLOW` descriptor plus `(dev, ino)`, `0o444` mode, and SHA-256 digest pin across execution (including unavailable results), returns only sanitized allowlisted observation fields, and surfaces descriptor-close or scratch cleanup failures as nonretryable `unknown` with `scratch_cleanup_failed` while retaining verified assertion failures.

## Forbidden Actions

- No host `adb` invocation or host ADB socket access.
- No physical or shared device attachment.
- No host socket/service probing or active host discovery.
- No privilege elevation, provisioning, SDK/AVD/dependency download, or installation.
- No production backends, private sources, or committed host paths/credentials.

## Explicitly Gated Denial-Only Smoke

Portable deterministic acceptance tests run in normal CI without host Android tools. The env-gated block below is **denial-only**: it verifies fail-closed `sandbox_denied` when only the built-in #79 `network: 'none'` boundary is present, regardless of the supplied paths. Running a real approved isolated specialist smoke remains an external prerequisite.

```sh
POSTBOX_ANDROID_REAL_SMOKE=1 \
P4_EMULATOR_BIN=/path/to/sandbox/emulator \
P4_ADB_BIN=/path/to/sandbox/adb \
P4_AVD_IMAGE=/path/to/sandbox/system.img \
P4_LIBRARY_DIR=/path/to/sandbox/lib64 \
npx vitest run tests/verification-packs/android/p4-acceptance.test.ts --maxWorkers=1 --minWorkers=1
```

## Trusted-Boundary Prerequisites & Status

Activation requires an already-provisioned, approved isolated boundary providing:

- `loopback_isolated` networking with private scoped ADB port only (no host socket access)
- read-only mounts for pinned emulator binary, scoped ADB binary, native libraries plus `libraries.manifest.json`, canonical read-only AVD system image, and synthetic fixture
- private writable disposable scratch outside checkout
- proven clean boot, single known synthetic emulator serial readiness, synthetic fixture verification, and clean teardown

**Current status: denial-only / inactive.** Unavailable, denied, skipped, or simulated checks do **not** constitute real acceptance and do **not** activate this pack.
