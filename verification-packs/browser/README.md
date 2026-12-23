# Browser Reference Verification Packs (P1 and P3)

Optional, explicitly opt-in reference verification packs targeting `#79`
manifests, sandbox boundaries, catalog loading, readiness probing, and outcome
classification. Core Postbox never auto-loads this directory; trusted callers
must explicitly import from `verification-packs/browser/index.ts` and install
approved manifests into their catalog directory.

## Packs Included

- **P1 (`browser.acceptance-viewport-p1`)** — Deterministic CSS viewport
  acceptance check (`360`, `390`, `554`, `1280` CSS px) with pinned synthetic
  `fitting` / `wrapping` HTML fixtures and validated PNG screenshot artifacts.
  Runs strictly under `network: 'none'`.
- **P3 (`browser.web-measure-cold-load-p3`)** — Repeatable isolated cold-load
  measurement pack over a pinned synthetic local site (`/` landing, `/list`,
  `/detail`) with baseline identity pins and median/min/max timing summaries.
  Runs strictly under `network: 'loopback_isolated'`. No invented performance
  budgets: healthy HTTP 200 responses matching the pinned `documentDigest` pass
  regardless of finite load latency.

## Optional Trusted-Config Installation Flow

1. Construct trusted pack configurations using `createP1TrustedPackConfig(...)`
   and/or `createP3TrustedPackConfig(...)` from `./index.ts`, pinning exact
   browser version, runtime digest (`computeBrowserRuntimeDigest`), fixture
   digests, resource bounds, and an approved `ApprovedSandboxBoundary`.
2. Install the validated read-only JSON manifests into a dedicated trusted
   catalog directory using `installP1PackManifest(...)` and
   `installP3PackManifest(...)`.
3. Load the catalog via `#79` `loadApprovedProfileCatalog(catalogDir, registry)`
   with a trusted `ApprovedProbeHandlerRegistry` containing the pack probe
   refs, executor refs, and approved boundaries.
4. Probe readiness with `probeP1BrowserReadiness(...)` /
   `probeP3WebMeasureReadiness(...)` (delegating to `#79`
   `probeVerificationProfile`) and evaluate per-check availability via `#79`
   `resolveCheckReadinessStatus(...)`.
5. Run checks via `runP1BrowserAcceptanceCheck(...)` and
   `runP3WebMeasurementCheck(...)`. Both fail closed into `#79`
   `VerificationCheckResult` outcomes (`pass`, `assertion_failure`,
   `unavailable`, or `unknown`).

## Isolation Invariants

- **P1 network mode**: `network: 'none'` (no outbound or loopback sockets).
- **P3 network mode**: `network: 'loopback_isolated'` (isolated network
  namespace with loopback only; IPv4 routes, IPv6 routes, and interface
  inventory self-checked before bind/launch; `#79` built-in `network: 'none'`
  boundaries are rejected fail-closed as `unavailable` / `sandbox_denied`).
- **Read-only inputs**: pinned fixtures are materialized read-only and verified
  via `O_NOFOLLOW` + `(dev, ino)` + byte/digest re-checks before and after
  execution. Driver scripts are passed to the sandbox boundary strictly as
  trusted read-only files (they are not inode- or byte-rechecked by the packs).
- **Disposable scratch outside checkout**: scratch directories are enforced
  outside all checkout roots before any directory creation, file write, or
  process launch, and removed in `finally`.
- **No host state**: no Git metadata, no host credentials, no committed host
  paths, and no live or private URLs.
- **Unweakened browser sandbox**: Chromium sandbox disabling flags and
  unsandboxed fallbacks are forbidden and actively rejected by the drivers and
  boundary helpers.
- **Honest coverage claims**: P1 reports `coverageMode: 'css_viewport_emulation_only'`
  and `physicalDeviceClaimed: false` (never claims physical devices or touch).
  P3 reports measured cold-load timings with zero invented performance budgets.

## Explicitly Gated Real Smoke Usage

Real-browser smoke tests are skipped by default in CI and unit test runs. To
invoke them explicitly on a Linux host with a preinstalled Chromium binary,
pass configuration strictly via environment variables (never commit host paths):

```bash
POSTBOX_BROWSER_REAL_SMOKE=1 \
POSTBOX_BROWSER_SMOKE_BIN="<absolute-path-to-chromium>" \
POSTBOX_BROWSER_SMOKE_VERSION="<major.minor.patch.build>" \
npx vitest run tests/verification-packs/browser/p3-and-combined-acceptance.test.ts \
  --maxWorkers=1 --minWorkers=1
```

> **Note**: The combined smoke test above exercises the P1 `fitting` fixture
> only and passes when the unweakened sandbox consistently denies both probe
> and execution. For the required P1 `fitting` + `wrapping` real-smoke gate,
> run `tests/verification-packs/browser/p1-acceptance.test.ts` with the same
> environment variables. Green denial checks confirm fail-closed behavior only;
> they are **not** successful browser measurements.

## Unmet Prerequisites Handoff

1. **Core boundary support for P3 (`network: 'loopback_isolated'`)**:
   `#79`'s built-in `createLinuxCgroupBwrapBoundary` in
   `src/adapters/verification-profiles.ts` currently supports
   `supportsNetworkModes: ['none']` only (`--unshare-all` without bringing up
   an isolated loopback interface). P3 real execution requires a separate,
   reviewed trusted `ApprovedSandboxBoundary` implementation that provisions
   `network: 'loopback_isolated'` without weakening isolation or faking network
   checks. No core files were modified by these packs.
2. **Smoke results: denial only**:
   - **P1**: The sandbox denied both `fitting` and `wrapping` runs. Neither
     produced viewport measurements or screenshots.
   - **P3**: The pack rejected the `network: 'none'` boundary before measuring
     any surface. No cold-load samples were collected.
   - These checks confirm that both packs fail closed. They do not establish
     successful browser execution or readiness for activation.
3. **Activation prerequisites**: Keep Chromium's internal sandbox enabled.
   Runtime binding and activation are separate from installing these packs.
   Before activation, complete both real-browser checks:
   - **P1**: Run `tests/verification-packs/browser/p1-acceptance.test.ts` in
     isolation. Confirm the fitting fixture passes and the wrapping fixture
     fails its layout assertion, with geometry and screenshots for both at
     all four viewport widths.
   - **P3**: Run the measurement pack on a reviewed `loopback_isolated`
     boundary. Verify every requested surface and cold-load sample against
     the pinned baseline identity.
