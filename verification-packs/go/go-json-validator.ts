import type { VerificationOutcome, VerificationReason } from '../../src/domain/verification';

const VALID_TEST_ACTIONS = new Set([
  'start',
  'run',
  'pause',
  'cont',
  'pass',
  'bench',
  'fail',
  'output',
  'skip',
] as const);

const VALID_BUILD_ACTIONS = new Set(['build-output', 'build-fail'] as const);

export type GoTestEventAction =
  'start' | 'run' | 'pause' | 'cont' | 'pass' | 'bench' | 'fail' | 'output' | 'skip';

export type GoBuildEventAction = 'build-output' | 'build-fail';

export type GoJsonEventAction = GoTestEventAction | GoBuildEventAction;

export interface GoTestJsonEvent {
  readonly Time?: string;
  readonly Action: GoTestEventAction;
  readonly Package: string;
  readonly Test?: string;
  readonly Elapsed?: number;
  readonly Output?: string;
  readonly FailedBuild?: string;
}

export interface GoBuildJsonEvent {
  readonly Action: GoBuildEventAction;
  readonly ImportPath: string;
  readonly Output?: string;
}

export type GoParsedJsonEvent = GoTestJsonEvent | GoBuildJsonEvent;

export type ParseGoTestJsonErrorCode = 'empty_stream' | 'malformed_json' | 'invalid_event';

export type ParseGoTestJsonResult =
  | { readonly ok: true; readonly events: readonly GoParsedJsonEvent[] }
  | {
      readonly ok: false;
      readonly errorCode: ParseGoTestJsonErrorCode;
      readonly lineNumber: number;
    };

export interface GoExpectedCase {
  readonly package: string;
  readonly test: string;
}

export interface GoApprovedSkip {
  readonly package: string;
  readonly test?: string;
  readonly reason: string;
}

export interface GoCaseRef {
  readonly package: string;
  readonly test?: string;
}

export interface GoTestValidationInput {
  readonly stdout: string;
  readonly goToolExitCode: number | null;
  readonly goToolSignal?: string | null;
  readonly goToolTimedOut?: boolean;
  readonly expectedPackages: readonly string[];
  readonly requiredCases?: readonly GoExpectedCase[];
  readonly approvedSkips?: readonly GoApprovedSkip[];
  readonly requireUncached?: boolean;
  readonly requireExecutedTests?: boolean;
}

export interface GoPackageSummary {
  readonly package: string;
  readonly action: 'pass' | 'fail' | 'skip' | 'incomplete';
  readonly cached: boolean;
  readonly buildFailed: boolean;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly skippedCases: number;
}

export interface GoTestValidationCounts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly total: number;
}

export type GoTestValidationViolation =
  | 'empty_stream'
  | 'malformed_json'
  | 'invalid_event'
  | 'invalid_lifecycle'
  | 'empty_expected_packages'
  | 'missing_expected_package'
  | 'missing_required_case'
  | 'unapproved_skip'
  | 'failed_case'
  | 'build_failed'
  | 'cached_package'
  | 'incomplete_package'
  | 'zero_tests_executed'
  | 'go_tool_nonzero_exit'
  | 'go_tool_exit_missing'
  | 'go_tool_signal'
  | 'go_tool_timed_out';

export interface GoTestValidationResult {
  readonly goToolExitCode: number | null;
  readonly validatorExitCode: 0 | 1;
  readonly valid: boolean;
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly parseError?: ParseGoTestJsonErrorCode;
  readonly packageSummaries: readonly GoPackageSummary[];
  readonly missingPackages: readonly string[];
  readonly missingCases: readonly GoExpectedCase[];
  readonly unapprovedSkips: readonly GoCaseRef[];
  readonly failedCases: readonly GoCaseRef[];
  readonly buildFailedPackages: readonly string[];
  readonly cachedPackages: readonly string[];
  readonly counts: GoTestValidationCounts;
  readonly violations: readonly GoTestValidationViolation[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isBuildEvent(event: GoParsedJsonEvent): event is GoBuildJsonEvent {
  return event.Action === 'build-output' || event.Action === 'build-fail';
}

function caseKey(pkg: string, test: string): string {
  return `${pkg}\u0000${test}`;
}

/**
 * Strictly parse newline-delimited Go `test2json` `TestEvent` and interleaved
 * `go test -json` `BuildEvent` records (per `go help buildjson`).
 * Empty streams, malformed JSON lines, and invalid or incomplete event shapes
 * fail closed without echoing raw stdout content.
 */
export function parseGoTestJson(stdout: string): ParseGoTestJsonResult {
  if (typeof stdout !== 'string') {
    return { ok: false, errorCode: 'invalid_event', lineNumber: 1 };
  }
  const normalized = stdout.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const events: GoParsedJsonEvent[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    if (trimmed.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, errorCode: 'malformed_json', lineNumber: index + 1 };
    }

    if (!isPlainObject(parsed)) {
      return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
    }

    const action = parsed.Action;
    if (typeof action !== 'string') {
      return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
    }

    if (VALID_BUILD_ACTIONS.has(action as GoBuildEventAction)) {
      const buildAction = action as GoBuildEventAction;
      if (
        !isNonEmptyString(parsed.ImportPath) ||
        parsed.Package !== undefined ||
        parsed.Test !== undefined ||
        parsed.Elapsed !== undefined ||
        parsed.FailedBuild !== undefined ||
        parsed.Time !== undefined
      ) {
        return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
      }
      if (buildAction === 'build-output') {
        if (typeof parsed.Output !== 'string') {
          return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
        }
      } else if (parsed.Output !== undefined && typeof parsed.Output !== 'string') {
        return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
      }

      events.push({
        Action: buildAction,
        ImportPath: parsed.ImportPath,
        ...(parsed.Output !== undefined ? { Output: parsed.Output as string } : {}),
      });
      continue;
    }

    if (!VALID_TEST_ACTIONS.has(action as GoTestEventAction)) {
      return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
    }

    const testAction = action as GoTestEventAction;
    if (parsed.ImportPath !== undefined || !isNonEmptyString(parsed.Package)) {
      return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
    }
    if (parsed.Time !== undefined && !isNonEmptyString(parsed.Time)) {
      return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
    }
    if (parsed.Test !== undefined && !isNonEmptyString(parsed.Test)) {
      return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
    }
    if (parsed.Output !== undefined && typeof parsed.Output !== 'string') {
      return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
    }
    if (parsed.FailedBuild !== undefined && !isNonEmptyString(parsed.FailedBuild)) {
      return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
    }
    if (
      parsed.Elapsed !== undefined &&
      (typeof parsed.Elapsed !== 'number' || !Number.isFinite(parsed.Elapsed) || parsed.Elapsed < 0)
    ) {
      return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
    }

    // Action-specific required and forbidden fields.
    if (testAction === 'start') {
      if (parsed.Test !== undefined || parsed.FailedBuild !== undefined) {
        return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
      }
    } else if (
      testAction === 'run' ||
      testAction === 'pause' ||
      testAction === 'cont' ||
      testAction === 'bench'
    ) {
      if (parsed.Test === undefined || parsed.FailedBuild !== undefined) {
        return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
      }
    } else if (testAction === 'output') {
      if (typeof parsed.Output !== 'string' || parsed.FailedBuild !== undefined) {
        return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
      }
    } else if (testAction === 'pass' || testAction === 'skip') {
      if (parsed.FailedBuild !== undefined) {
        return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
      }
    } else if (testAction === 'fail') {
      if (parsed.FailedBuild !== undefined && parsed.Test !== undefined) {
        return { ok: false, errorCode: 'invalid_event', lineNumber: index + 1 };
      }
    }

    events.push({
      Action: testAction,
      Package: parsed.Package,
      ...(parsed.Time !== undefined ? { Time: parsed.Time as string } : {}),
      ...(parsed.Test !== undefined ? { Test: parsed.Test as string } : {}),
      ...(parsed.Elapsed !== undefined ? { Elapsed: parsed.Elapsed as number } : {}),
      ...(parsed.Output !== undefined ? { Output: parsed.Output as string } : {}),
      ...(parsed.FailedBuild !== undefined ? { FailedBuild: parsed.FailedBuild as string } : {}),
    });
  }

  if (events.length === 0) {
    return { ok: false, errorCode: 'empty_stream', lineNumber: 1 };
  }
  return { ok: true, events };
}

interface MutableCaseState {
  sawRun: boolean;
  paused: boolean;
  terminal: 'pass' | 'fail' | 'skip' | null;
  sawSkip: boolean;
  sawFail: boolean;
  lifecycleInvalid: boolean;
}

interface MutablePackageState {
  package: string;
  started: boolean;
  terminal: 'pass' | 'fail' | 'skip' | null;
  cached: boolean;
  buildFailed: boolean;
  lifecycleInvalid: boolean;
  readonly cases: Map<string, MutableCaseState>;
}

function getOrCreatePkg(map: Map<string, MutablePackageState>, pkg: string): MutablePackageState {
  let state = map.get(pkg);
  if (!state) {
    state = {
      package: pkg,
      started: false,
      terminal: null,
      cached: false,
      buildFailed: false,
      lifecycleInvalid: false,
      cases: new Map(),
    };
    map.set(pkg, state);
  }
  return state;
}

function getOrCreateCase(state: MutablePackageState, testName: string): MutableCaseState {
  let caseState = state.cases.get(testName);
  if (!caseState) {
    caseState = {
      sawRun: false,
      paused: false,
      terminal: null,
      sawSkip: false,
      sawFail: false,
      lifecycleInvalid: false,
    };
    state.cases.set(testName, caseState);
  }
  return caseState;
}

function isSkipApproved(
  approvedSkips: readonly GoApprovedSkip[],
  pkg: string,
  test: string | undefined,
): boolean {
  return approvedSkips.some((entry) => {
    if (entry.reason.trim().length === 0) return false;
    if (entry.package !== pkg) return false;
    if (test === undefined) {
      return entry.test === undefined;
    }
    return entry.test === test || entry.test === undefined;
  });
}

function sortCases(items: readonly GoCaseRef[]): GoCaseRef[] {
  return [...items].sort((a, b) => {
    if (a.package !== b.package) return a.package < b.package ? -1 : 1;
    const at = a.test ?? '';
    const bt = b.test ?? '';
    return at < bt ? -1 : at > bt ? 1 : 0;
  });
}

/**
 * Independent structured validator for `go test -json` output.
 *
 * Evaluates `goToolExitCode` and validator status independently so a zero
 * validator exit never masks a non-zero or missing Go tool exit and vice versa.
 */
export function validateGoTestResults(input: GoTestValidationInput): GoTestValidationResult {
  const requireUncached = input.requireUncached ?? true;
  const requireExecutedTests = input.requireExecutedTests ?? true;
  const approvedSkips = input.approvedSkips ?? [];
  const expectedPackages = [...new Set(input.expectedPackages)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const expectedPackageSet = new Set(expectedPackages);
  const requiredCases = input.requiredCases ?? [];

  const violations = new Set<GoTestValidationViolation>();
  const toolTimedOut = input.goToolTimedOut === true;
  const toolSignaled = input.goToolSignal !== undefined && input.goToolSignal !== null;
  const toolExitMissing = input.goToolExitCode === null;
  const toolNonZero = input.goToolExitCode !== null && input.goToolExitCode !== 0;

  if (toolTimedOut) violations.add('go_tool_timed_out');
  if (toolSignaled) violations.add('go_tool_signal');
  if (toolExitMissing) violations.add('go_tool_exit_missing');
  if (toolNonZero) violations.add('go_tool_nonzero_exit');

  const parsed = parseGoTestJson(input.stdout);
  if (!parsed.ok) {
    violations.add(parsed.errorCode);
    return {
      goToolExitCode: input.goToolExitCode,
      validatorExitCode: 1,
      valid: false,
      outcome: 'unknown',
      reason: 'unknown_outcome',
      parseError: parsed.errorCode,
      packageSummaries: [],
      missingPackages: expectedPackages,
      missingCases: [...requiredCases],
      unapprovedSkips: [],
      failedCases: [],
      buildFailedPackages: [],
      cachedPackages: [],
      counts: { passed: 0, failed: 0, skipped: 0, total: 0 },
      violations: [...violations],
    };
  }

  let validatorOk = true;
  if (expectedPackages.length === 0) {
    violations.add('empty_expected_packages');
    validatorOk = false;
  }

  const pkgStates = new Map<string, MutablePackageState>();
  const buildFailedPackagesSet = new Set<string>();
  const observedCaseStates = new Map<string, MutableCaseState>();
  let hasBuildFailEvent = false;

  for (const event of parsed.events) {
    if (isBuildEvent(event)) {
      if (event.Action === 'build-fail') {
        hasBuildFailEvent = true;
        buildFailedPackagesSet.add(event.ImportPath);
      }
      continue;
    }

    const state = getOrCreatePkg(pkgStates, event.Package);

    if (event.Test === undefined) {
      if (event.Action === 'start') {
        if (state.started || state.terminal !== null) {
          state.lifecycleInvalid = true;
        }
        state.started = true;
      } else if (event.Action === 'output') {
        const text = event.Output ?? '';
        if (/\(cached\)/.test(text)) {
          state.cached = true;
        }
        if (/\[build failed\]|\[setup failed\]/.test(text)) {
          state.buildFailed = true;
          buildFailedPackagesSet.add(event.Package);
        }
      } else if (event.Action === 'fail') {
        if (event.FailedBuild !== undefined) {
          buildFailedPackagesSet.add(event.FailedBuild);
          state.buildFailed = true;
          if (state.terminal === 'pass' || state.terminal === 'skip') {
            state.lifecycleInvalid = true;
          } else {
            state.terminal = 'fail';
          }
        } else {
          if (!state.started || state.terminal !== null) {
            state.lifecycleInvalid = true;
          }
          if (state.terminal === null) {
            state.terminal = 'fail';
          }
        }
      } else if (event.Action === 'pass' || event.Action === 'skip') {
        if (!state.started || state.terminal !== null) {
          state.lifecycleInvalid = true;
        }
        if (state.terminal === null) {
          state.terminal = event.Action;
        }
      }
      continue;
    }

    const caseState = getOrCreateCase(state, event.Test);
    observedCaseStates.set(caseKey(event.Package, event.Test), caseState);

    if (!state.started || state.terminal !== null) {
      caseState.lifecycleInvalid = true;
    }

    if (event.Action === 'run') {
      if (caseState.sawRun || caseState.terminal !== null) {
        caseState.lifecycleInvalid = true;
      }
      caseState.sawRun = true;
    } else if (event.Action === 'pause') {
      if (!caseState.sawRun || caseState.paused || caseState.terminal !== null) {
        caseState.lifecycleInvalid = true;
      }
      caseState.paused = true;
    } else if (event.Action === 'cont') {
      if (!caseState.sawRun || !caseState.paused || caseState.terminal !== null) {
        caseState.lifecycleInvalid = true;
      }
      caseState.paused = false;
    } else if (event.Action === 'output' || event.Action === 'bench') {
      if (!caseState.sawRun || caseState.terminal !== null) {
        caseState.lifecycleInvalid = true;
      }
    } else if (event.Action === 'pass') {
      if (!caseState.sawRun || caseState.paused || caseState.terminal !== null) {
        caseState.lifecycleInvalid = true;
      }
      if (caseState.terminal === null) {
        caseState.terminal = 'pass';
      }
    } else if (event.Action === 'skip') {
      caseState.sawSkip = true;
      if (!caseState.sawRun || caseState.paused || caseState.terminal !== null) {
        caseState.lifecycleInvalid = true;
      }
      if (caseState.terminal === null) {
        caseState.terminal = 'skip';
      }
    } else if (event.Action === 'fail') {
      caseState.sawFail = true;
      if (!caseState.sawRun || caseState.terminal !== null) {
        caseState.lifecycleInvalid = true;
      }
      if (caseState.terminal === null) {
        caseState.terminal = 'fail';
      }
    }
  }

  if (hasBuildFailEvent) {
    violations.add('build_failed');
    validatorOk = false;
  }

  const missingPackages: string[] = [];
  for (const expectedPkg of expectedPackages) {
    if (!pkgStates.has(expectedPkg)) {
      missingPackages.push(expectedPkg);
    }
  }
  if (missingPackages.length > 0) {
    violations.add('missing_expected_package');
    validatorOk = false;
  }

  const missingCases: GoExpectedCase[] = [];
  for (const req of requiredCases) {
    const caseState = observedCaseStates.get(caseKey(req.package, req.test));
    const satisfied =
      caseState !== undefined &&
      caseState.sawRun &&
      !caseState.lifecycleInvalid &&
      !caseState.sawSkip &&
      !caseState.sawFail &&
      caseState.terminal === 'pass';
    if (!satisfied && caseState?.terminal !== 'fail' && caseState?.sawFail !== true) {
      missingCases.push({ package: req.package, test: req.test });
    }
  }
  if (missingCases.length > 0) {
    violations.add('missing_required_case');
    validatorOk = false;
  }

  const unapprovedSkips: GoCaseRef[] = [];
  const failedCases: GoCaseRef[] = [];
  const cachedPackages: string[] = [];
  const packageSummaries: GoPackageSummary[] = [];

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let expectedPassed = 0;
  let expectedFailed = 0;

  for (const pkg of [...pkgStates.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const state = pkgStates.get(pkg)!;
    let pkgPassed = 0;
    let pkgFailed = 0;
    let pkgSkipped = 0;
    let pkgSawCaseFail = false;

    if (state.lifecycleInvalid) {
      violations.add('invalid_lifecycle');
      validatorOk = false;
    }

    if (state.buildFailed) {
      buildFailedPackagesSet.add(pkg);
      violations.add('build_failed');
      validatorOk = false;
    }

    if (state.cached && requireUncached) {
      cachedPackages.push(pkg);
      violations.add('cached_package');
      validatorOk = false;
    }

    if (state.terminal === null) {
      violations.add('incomplete_package');
      validatorOk = false;
    } else if (state.terminal === 'skip') {
      if (!isSkipApproved(approvedSkips, pkg, undefined)) {
        unapprovedSkips.push({ package: pkg });
        violations.add('unapproved_skip');
        validatorOk = false;
      }
    }

    for (const [testName, caseState] of [...state.cases.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      if (caseState.lifecycleInvalid) {
        violations.add('invalid_lifecycle');
        validatorOk = false;
      }

      if (caseState.sawFail || caseState.terminal === 'fail') {
        pkgFailed += 1;
        failed += 1;
        pkgSawCaseFail = true;
        failedCases.push({ package: pkg, test: testName });
        violations.add('failed_case');
        validatorOk = false;
      }
      if (caseState.sawSkip || caseState.terminal === 'skip') {
        if (!caseState.sawFail && caseState.terminal !== 'fail') {
          pkgSkipped += 1;
          skipped += 1;
        }
        if (!isSkipApproved(approvedSkips, pkg, testName)) {
          unapprovedSkips.push({ package: pkg, test: testName });
          violations.add('unapproved_skip');
          validatorOk = false;
        }
      }
      if (
        caseState.terminal === 'pass' &&
        !caseState.sawFail &&
        !caseState.sawSkip &&
        !caseState.lifecycleInvalid
      ) {
        pkgPassed += 1;
        passed += 1;
      }
      if (caseState.terminal === null) {
        violations.add('incomplete_package');
        validatorOk = false;
      }
    }

    if (state.terminal === 'fail' && !state.buildFailed && !pkgSawCaseFail) {
      failedCases.push({ package: pkg });
      violations.add('failed_case');
      validatorOk = false;
    }

    if (state.terminal === 'skip' && (pkgPassed > 0 || pkgFailed > 0)) {
      state.lifecycleInvalid = true;
      violations.add('invalid_lifecycle');
      validatorOk = false;
    }

    if (expectedPackageSet.has(pkg)) {
      expectedPassed += pkgPassed;
      expectedFailed += pkgFailed;
    }

    if (
      requireExecutedTests &&
      expectedPackageSet.has(pkg) &&
      !state.buildFailed &&
      pkgPassed + pkgFailed === 0
    ) {
      violations.add('zero_tests_executed');
      validatorOk = false;
    }

    packageSummaries.push({
      package: pkg,
      action: state.terminal ?? 'incomplete',
      cached: state.cached,
      buildFailed: state.buildFailed,
      passedCases: pkgPassed,
      failedCases: pkgFailed,
      skippedCases: pkgSkipped,
    });
  }

  const total = passed + failed + skipped;
  if (
    requireExecutedTests &&
    expectedPassed + expectedFailed === 0 &&
    !violations.has('build_failed')
  ) {
    violations.add('zero_tests_executed');
    validatorOk = false;
  }

  const validatorExitCode: 0 | 1 = validatorOk ? 0 : 1;
  const toolOk = !toolNonZero && !toolExitMissing && !toolSignaled && !toolTimedOut;
  const valid = validatorOk && toolOk;

  let outcome: VerificationOutcome;
  let reason: VerificationReason;
  if (valid) {
    outcome = 'pass';
    reason = 'verified_pass';
  } else if (toolTimedOut || toolSignaled) {
    outcome = 'unknown';
    reason = 'unknown_outcome';
  } else if (
    violations.has('build_failed') ||
    violations.has('failed_case') ||
    violations.has('go_tool_nonzero_exit')
  ) {
    outcome = 'assertion_failure';
    reason = violations.has('build_failed') ? 'build_or_validation_failed' : 'assertion_failed';
  } else if (toolExitMissing) {
    outcome = 'unknown';
    reason = 'unknown_outcome';
  } else {
    outcome = 'assertion_failure';
    reason = 'contract_or_output_mismatch';
  }

  return {
    goToolExitCode: input.goToolExitCode,
    validatorExitCode,
    valid,
    outcome,
    reason,
    packageSummaries,
    missingPackages,
    missingCases,
    unapprovedSkips: sortCases(unapprovedSkips),
    failedCases: sortCases(failedCases),
    buildFailedPackages: [...buildFailedPackagesSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    cachedPackages: cachedPackages.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    counts: { passed, failed, skipped, total },
    violations: [...violations],
  };
}
