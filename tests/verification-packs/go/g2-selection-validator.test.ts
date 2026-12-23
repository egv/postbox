import { describe, expect, it } from 'vitest';

import {
  parseGoTestJson,
  validateGoTestResults,
} from '../../../verification-packs/go/go-json-validator';
import {
  planGoModuleChecks,
  validateGoPackageSelection,
  type GoSelectionPolicyConfig,
} from '../../../verification-packs/go/selection';

function makeMultiModuleConfig(): GoSelectionPolicyConfig {
  return {
    rootSharedPaths: ['shared/contracts', 'go.work', 'go.work.sum'],
    approvedModules: [
      {
        moduleRoot: 'services/api',
        workspaceMode: 'approved_file',
        workspaceFile: 'go.work',
        gatePackages: ['./...'],
        sharedPaths: ['services/api/internal/config'],
        fixturePaths: ['services/api/testdata', 'services/api/migrations'],
        packageResolver: (moduleRelPath) => {
          if (moduleRelPath === 'internal/auth/token.go') {
            return ['./internal/auth'];
          }
          if (moduleRelPath === 'cmd/server/main.go') {
            return ['./cmd/server'];
          }
          return [];
        },
      },
      {
        moduleRoot: 'services/worker',
        workspaceMode: 'off',
        gatePackages: ['./...'],
        fixturePaths: ['services/worker/fixtures'],
        packageResolver: (moduleRelPath) => {
          if (moduleRelPath === 'internal/queue/runner.go') {
            return ['./internal/queue'];
          }
          return [];
        },
      },
    ],
  };
}

function makeHealthyJsonStream(
  pkg = 'example.invalid/api/internal/auth',
  test = 'TestToken',
): string {
  return [
    { Time: '2026-12-21T21:00:00Z', Action: 'start', Package: pkg },
    { Time: '2026-12-21T21:00:00Z', Action: 'run', Package: pkg, Test: test },
    {
      Time: '2026-12-21T21:00:00Z',
      Action: 'output',
      Package: pkg,
      Test: test,
      Output: `=== RUN   ${test}\n`,
    },
    { Time: '2026-12-21T21:00:00Z', Action: 'pass', Package: pkg, Test: test, Elapsed: 0.01 },
    {
      Time: '2026-12-21T21:00:00Z',
      Action: 'output',
      Package: pkg,
      Output: `ok  \t${pkg}\t0.012s\n`,
    },
    { Time: '2026-12-21T21:00:00Z', Action: 'pass', Package: pkg, Elapsed: 0.012 },
  ]
    .map((event) => JSON.stringify(event))
    .join('\n');
}

describe('G2 module/package selection policy', () => {
  it('broadens shared, manifest, migration, fixture, and unresolvable changes safely to gatePackages', () => {
    const config = makeMultiModuleConfig();

    // Shared root path broadens ALL approved modules.
    const sharedPlan = planGoModuleChecks(config, ['shared/contracts/types.json']);
    expect(sharedPlan.valid).toBe(true);
    expect(sharedPlan.status).toBe('planned');
    expect(sharedPlan.plans).toHaveLength(2);
    for (const plan of sharedPlan.plans) {
      expect(plan.broadened).toBe(true);
      expect(plan.selectedPackages).toEqual(['./...']);
    }

    // go.mod change broadens only that module safely.
    const manifestPlan = planGoModuleChecks(config, ['services/api/go.mod']);
    expect(manifestPlan.valid).toBe(true);
    expect(manifestPlan.plans).toHaveLength(1);
    expect(manifestPlan.plans[0]).toMatchObject({
      moduleRoot: 'services/api',
      workspaceMode: 'approved_file',
      workspaceFile: 'go.work',
      broadened: true,
      selectedPackages: ['./...'],
    });
    expect(manifestPlan.plans[0]?.triggerReasons).toContain('module_manifest');

    // Non-.go migration and fixture changes trigger broadened checks.
    const migrationPlan = planGoModuleChecks(config, ['services/api/migrations/001_init.sql']);
    expect(migrationPlan.valid).toBe(true);
    expect(migrationPlan.plans).toHaveLength(1);
    expect(migrationPlan.plans[0]?.broadened).toBe(true);
    expect(migrationPlan.plans[0]?.selectedPackages).toEqual(['./...']);

    // Unresolvable path (traversal) broadens all approved modules instead of narrowing unsafely.
    const traversalPlan = planGoModuleChecks(config, ['../escape/file.go']);
    expect(traversalPlan.valid).toBe(true);
    expect(traversalPlan.invalidPaths).toEqual(['../escape/file.go']);
    expect(traversalPlan.plans).toHaveLength(2);
    for (const plan of traversalPlan.plans) {
      expect(plan.broadened).toBe(true);
      expect(plan.triggerReasons).toContain('unresolvable_path');
      expect(plan.selectedPackages).toEqual(['./...']);
    }
  });

  it('creates separate per-module plans for multi-module changes and focused packages for isolated .go changes', () => {
    const config = makeMultiModuleConfig();
    const result = planGoModuleChecks(config, [
      'services/api/internal/auth/token.go',
      'services/worker/internal/queue/runner.go',
    ]);

    expect(result.valid).toBe(true);
    expect(result.status).toBe('planned');
    expect(result.plans).toHaveLength(2);

    const apiPlan = result.plans.find((p) => p.moduleRoot === 'services/api');
    const workerPlan = result.plans.find((p) => p.moduleRoot === 'services/worker');

    expect(apiPlan).toMatchObject({
      moduleRoot: 'services/api',
      workspaceMode: 'approved_file',
      workspaceFile: 'go.work',
      selectedPackages: ['./internal/auth'],
      broadened: false,
    });
    expect(workerPlan).toMatchObject({
      moduleRoot: 'services/worker',
      workspaceMode: 'off',
      selectedPackages: ['./internal/queue'],
      broadened: false,
    });
    expect(workerPlan?.workspaceFile).toBeUndefined();
  });

  it('produces zero Go checks for unrelated non-Go paths', () => {
    const config = makeMultiModuleConfig();
    const result = planGoModuleChecks(config, ['docs/architecture.md', 'web/app/page.tsx']);

    expect(result.valid).toBe(true);
    expect(result.status).toBe('no_go_changes');
    expect(result.plans).toEqual([]);
    expect(result.unmatchedPaths).toEqual(['docs/architecture.md', 'web/app/page.tsx']);
  });

  it('never treats an empty package selection as success', () => {
    expect(validateGoPackageSelection([]).valid).toBe(false);
    expect(validateGoPackageSelection(['-race']).valid).toBe(false);
    expect(validateGoPackageSelection(['./../escape']).valid).toBe(false);

    const badConfig: GoSelectionPolicyConfig = {
      approvedModules: [
        {
          moduleRoot: 'services/api',
          workspaceMode: 'off',
          gatePackages: [],
        },
      ],
    };
    const planResult = planGoModuleChecks(badConfig, ['services/api/main.go']);
    expect(planResult.valid).toBe(false);
    expect(planResult.status).toBe('selection_invalid');
    expect(planResult.diagnosticCode).toBe('empty_selection');
    expect(planResult.plans).toEqual([]);

    // Empty resolver result broadens safely to non-empty gatePackages.
    const config = makeMultiModuleConfig();
    const broadened = planGoModuleChecks(config, ['services/api/internal/other/file.go']);
    expect(broadened.valid).toBe(true);
    expect(broadened.plans[0]?.selectedPackages).toEqual(['./...']);
    expect(broadened.plans[0]?.broadened).toBe(true);
  });

  it('assigns nested approved module changes by longest moduleRoot prefix without scanning arbitrary go.mod', () => {
    const config: GoSelectionPolicyConfig = {
      approvedModules: [
        { moduleRoot: '.', workspaceMode: 'off', gatePackages: ['./...'] },
        { moduleRoot: 'services/api', workspaceMode: 'off', gatePackages: ['./...'] },
      ],
    };
    const result = planGoModuleChecks(config, [
      'services/api/handler.go',
      'services/unapproved/go.mod',
    ]);
    expect(result.valid).toBe(true);
    expect(result.plans.map((p) => p.moduleRoot)).toEqual(['.', 'services/api']);
    const apiPlan = result.plans.find((p) => p.moduleRoot === 'services/api');
    expect(apiPlan?.matchedPaths).toEqual(['services/api/handler.go']);
  });

  it('matches approved workspaceFile companion go.work.sum for all consumers without requiring rootSharedPaths', () => {
    const config: GoSelectionPolicyConfig = {
      approvedModules: [
        {
          moduleRoot: 'services/api',
          workspaceMode: 'approved_file',
          workspaceFile: 'go.work',
          gatePackages: ['./...'],
        },
        {
          moduleRoot: 'services/worker',
          workspaceMode: 'approved_file',
          workspaceFile: 'go.work',
          gatePackages: ['./...'],
        },
        {
          moduleRoot: 'services/standalone',
          workspaceMode: 'off',
          gatePackages: ['./...'],
        },
      ],
    };

    const sumPlan = planGoModuleChecks(config, ['go.work.sum']);
    expect(sumPlan.valid).toBe(true);
    expect(sumPlan.status).toBe('planned');
    expect(sumPlan.plans.map((p) => p.moduleRoot)).toEqual(['services/api', 'services/worker']);
    for (const plan of sumPlan.plans) {
      expect(plan.broadened).toBe(true);
      expect(plan.selectedPackages).toEqual(['./...']);
      expect(plan.triggerReasons).toContain('workspace_manifest');
    }

    // Nested approved workspace file also matches its companion .sum.
    const nestedConfig: GoSelectionPolicyConfig = {
      approvedModules: [
        {
          moduleRoot: 'backend/api',
          workspaceMode: 'approved_file',
          workspaceFile: 'backend/go.work',
          gatePackages: ['./...'],
        },
      ],
    };
    const nestedSumPlan = planGoModuleChecks(nestedConfig, ['backend/go.work.sum']);
    expect(nestedSumPlan.valid).toBe(true);
    expect(nestedSumPlan.status).toBe('planned');
    expect(nestedSumPlan.plans.map((p) => p.moduleRoot)).toEqual(['backend/api']);
    expect(nestedSumPlan.plans[0]?.triggerReasons).toContain('workspace_manifest');
  });
});

describe('G2 independent go test -json validator', () => {
  it('passes only when tool exit, packages, required cases, skips, cache, and build checks all pass', () => {
    const stdout = makeHealthyJsonStream('example.invalid/api/internal/auth', 'TestToken');
    const result = validateGoTestResults({
      stdout,
      goToolExitCode: 0,
      expectedPackages: ['example.invalid/api/internal/auth'],
      requiredCases: [{ package: 'example.invalid/api/internal/auth', test: 'TestToken' }],
      requireUncached: true,
    });

    expect(result.valid).toBe(true);
    expect(result.goToolExitCode).toBe(0);
    expect(result.validatorExitCode).toBe(0);
    expect(result.outcome).toBe('pass');
    expect(result.reason).toBe('verified_pass');
    expect(result.counts).toEqual({ passed: 1, failed: 0, skipped: 0, total: 1 });
    expect(result.missingPackages).toEqual([]);
    expect(result.missingCases).toEqual([]);
    expect(result.unapprovedSkips).toEqual([]);
    expect(result.failedCases).toEqual([]);
    expect(result.cachedPackages).toEqual([]);
  });

  it('rejects malformed or empty go test -json streams fail-closed', () => {
    expect(parseGoTestJson('')).toMatchObject({ ok: false, errorCode: 'empty_stream' });
    expect(parseGoTestJson('{"Action":"pass","Package":"p"}\n{truncated')).toMatchObject({
      ok: false,
      errorCode: 'malformed_json',
      lineNumber: 2,
    });
    expect(parseGoTestJson('{"Action":"bogus","Package":"p"}')).toMatchObject({
      ok: false,
      errorCode: 'invalid_event',
      lineNumber: 1,
    });

    const malformed = validateGoTestResults({
      stdout: '{"Action":"pass","Package":"p"}\nnot-json-line-secret',
      goToolExitCode: 0,
      expectedPackages: ['p'],
    });
    expect(malformed.valid).toBe(false);
    expect(malformed.validatorExitCode).toBe(1);
    expect(malformed.outcome).toBe('unknown');
    expect(JSON.stringify(malformed)).not.toContain('not-json-line-secret');
  });

  it('rejects missing expected package and missing required case', () => {
    const stdout = makeHealthyJsonStream('example.invalid/api/a', 'TestA');
    const result = validateGoTestResults({
      stdout,
      goToolExitCode: 0,
      expectedPackages: ['example.invalid/api/a', 'example.invalid/api/b'],
      requiredCases: [
        { package: 'example.invalid/api/a', test: 'TestA' },
        { package: 'example.invalid/api/a', test: 'TestMissing' },
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.validatorExitCode).toBe(1);
    expect(result.missingPackages).toEqual(['example.invalid/api/b']);
    expect(result.missingCases).toEqual([
      { package: 'example.invalid/api/a', test: 'TestMissing' },
    ]);
    expect(result.violations).toContain('missing_expected_package');
    expect(result.violations).toContain('missing_required_case');
  });

  it('rejects unapproved skips while allowing explicitly approved skips', () => {
    const pkg = 'example.invalid/api/a';
    const stdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestPass' },
      { Action: 'pass', Package: pkg, Test: 'TestPass' },
      { Action: 'run', Package: pkg, Test: 'TestSkip' },
      { Action: 'skip', Package: pkg, Test: 'TestSkip' },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const unapproved = validateGoTestResults({
      stdout,
      goToolExitCode: 0,
      expectedPackages: [pkg],
    });
    expect(unapproved.valid).toBe(false);
    expect(unapproved.unapprovedSkips).toEqual([{ package: pkg, test: 'TestSkip' }]);
    expect(unapproved.violations).toContain('unapproved_skip');

    const approved = validateGoTestResults({
      stdout,
      goToolExitCode: 0,
      expectedPackages: [pkg],
      approvedSkips: [{ package: pkg, test: 'TestSkip', reason: 'opt-in integration only' }],
    });
    expect(approved.valid).toBe(true);
    expect(approved.unapprovedSkips).toEqual([]);
    expect(approved.counts).toEqual({ passed: 1, failed: 0, skipped: 1, total: 2 });
  });

  it('rejects cached package output when requireUncached is true', () => {
    const pkg = 'example.invalid/api/a';
    const stdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestA' },
      { Action: 'pass', Package: pkg, Test: 'TestA' },
      { Action: 'output', Package: pkg, Output: `ok  \t${pkg}\t(cached)\n` },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const result = validateGoTestResults({
      stdout,
      goToolExitCode: 0,
      expectedPackages: [pkg],
      requireUncached: true,
    });
    expect(result.valid).toBe(false);
    expect(result.cachedPackages).toEqual([pkg]);
    expect(result.violations).toContain('cached_package');
  });

  it('rejects FailedBuild and zero executed tests', () => {
    const pkg = 'example.invalid/api/a';
    const buildFailStdout = [
      { Action: 'output', Package: pkg, Output: `# ${pkg}\n` },
      { Action: 'fail', Package: pkg, FailedBuild: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const buildFail = validateGoTestResults({
      stdout: buildFailStdout,
      goToolExitCode: 0,
      expectedPackages: [pkg],
    });
    expect(buildFail.valid).toBe(false);
    expect(buildFail.buildFailedPackages).toEqual([pkg]);
    expect(buildFail.violations).toContain('build_failed');

    const emptyPassStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'output', Package: pkg, Output: `?   \t${pkg}\t[no test files]\n` },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    const zeroTests = validateGoTestResults({
      stdout: emptyPassStdout,
      goToolExitCode: 0,
      expectedPackages: [pkg],
      requireExecutedTests: true,
    });
    expect(zeroTests.valid).toBe(false);
    expect(zeroTests.violations).toContain('zero_tests_executed');
  });

  it('keeps goToolExitCode and validatorExitCode independent so neither masks the other', () => {
    const healthyStdout = makeHealthyJsonStream('example.invalid/api/a', 'TestA');
    const toolFailed = validateGoTestResults({
      stdout: healthyStdout,
      goToolExitCode: 1,
      expectedPackages: ['example.invalid/api/a'],
      requiredCases: [{ package: 'example.invalid/api/a', test: 'TestA' }],
    });
    expect(toolFailed.goToolExitCode).toBe(1);
    expect(toolFailed.validatorExitCode).toBe(0);
    expect(toolFailed.valid).toBe(false);
    expect(toolFailed.outcome).toBe('assertion_failure');
    expect(toolFailed.violations).toContain('go_tool_nonzero_exit');

    const validatorFailed = validateGoTestResults({
      stdout: healthyStdout,
      goToolExitCode: 0,
      expectedPackages: ['example.invalid/api/a', 'example.invalid/api/missing'],
    });
    expect(validatorFailed.goToolExitCode).toBe(0);
    expect(validatorFailed.validatorExitCode).toBe(1);
    expect(validatorFailed.valid).toBe(false);
    expect(validatorFailed.outcome).toBe('assertion_failure');
    expect(validatorFailed.violations).toContain('missing_expected_package');
  });

  it('rejects skipped required case even when approved and requires actual execution per expected package', () => {
    const pkgA = 'example.invalid/api/a';
    const pkgB = 'example.invalid/api/b';

    // Passing TestB plus skipped TestA where TestA is BOTH required and approved-skipped.
    const skippedRequiredStdout = [
      { Action: 'start', Package: pkgA },
      { Action: 'run', Package: pkgA, Test: 'TestA' },
      { Action: 'skip', Package: pkgA, Test: 'TestA' },
      { Action: 'run', Package: pkgA, Test: 'TestB' },
      { Action: 'pass', Package: pkgA, Test: 'TestB' },
      { Action: 'pass', Package: pkgA },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const skippedRequired = validateGoTestResults({
      stdout: skippedRequiredStdout,
      goToolExitCode: 0,
      expectedPackages: [pkgA],
      requiredCases: [{ package: pkgA, test: 'TestA' }],
      approvedSkips: [{ package: pkgA, test: 'TestA', reason: 'approved opt-in' }],
    });
    expect(skippedRequired.valid).toBe(false);
    expect(skippedRequired.validatorExitCode).toBe(1);
    expect(skippedRequired.missingCases).toEqual([{ package: pkgA, test: 'TestA' }]);
    expect(skippedRequired.violations).toContain('missing_required_case');

    // Only an approved skipped TestA yields passed=0 and must fail requireExecutedTests.
    const onlySkippedStdout = [
      { Action: 'start', Package: pkgA },
      { Action: 'run', Package: pkgA, Test: 'TestA' },
      { Action: 'skip', Package: pkgA, Test: 'TestA' },
      { Action: 'pass', Package: pkgA },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const onlySkipped = validateGoTestResults({
      stdout: onlySkippedStdout,
      goToolExitCode: 0,
      expectedPackages: [pkgA],
      approvedSkips: [{ package: pkgA, test: 'TestA', reason: 'approved opt-in' }],
      requireExecutedTests: true,
    });
    expect(onlySkipped.valid).toBe(false);
    expect(onlySkipped.counts.passed).toBe(0);
    expect(onlySkipped.violations).toContain('zero_tests_executed');

    // Passing pkgA must NOT mask expected pkgB emitting start+pass with no cases.
    const maskedStdout = [
      { Action: 'start', Package: pkgA },
      { Action: 'run', Package: pkgA, Test: 'TestA' },
      { Action: 'pass', Package: pkgA, Test: 'TestA' },
      { Action: 'pass', Package: pkgA },
      { Action: 'start', Package: pkgB },
      { Action: 'pass', Package: pkgB },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const masked = validateGoTestResults({
      stdout: maskedStdout,
      goToolExitCode: 0,
      expectedPackages: [pkgA, pkgB],
      requireExecutedTests: true,
    });
    expect(masked.valid).toBe(false);
    expect(masked.validatorExitCode).toBe(1);
    expect(masked.violations).toContain('zero_tests_executed');
  });

  it('rejects corrupt, missing-start/run, and contradictory test2json lifecycles while preserving interleaving, subtests, and pause/cont', () => {
    const pkg = 'example.invalid/api/a';

    // Missing start/run must fail closed.
    const missingLifecycle = validateGoTestResults({
      stdout: [
        { Action: 'pass', Package: pkg, Test: 'TestA' },
        { Action: 'pass', Package: pkg },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n'),
      goToolExitCode: 0,
      expectedPackages: [pkg],
      requiredCases: [{ package: pkg, test: 'TestA' }],
    });
    expect(missingLifecycle.valid).toBe(false);
    expect(missingLifecycle.validatorExitCode).toBe(1);

    // Trailing {Action:'fail'} missing Package must fail parsing.
    const missingPkgFail = validateGoTestResults({
      stdout: [makeHealthyJsonStream(pkg, 'TestA'), JSON.stringify({ Action: 'fail' })].join('\n'),
      goToolExitCode: 0,
      expectedPackages: [pkg],
    });
    expect(missingPkgFail.valid).toBe(false);
    expect(missingPkgFail.parseError).toBe('invalid_event');

    // Trailing incomplete extra package start must fail closed.
    const extraIncompletePkg = validateGoTestResults({
      stdout: [
        makeHealthyJsonStream(pkg, 'TestA'),
        JSON.stringify({ Action: 'start', Package: 'example.invalid/api/extra' }),
      ].join('\n'),
      goToolExitCode: 0,
      expectedPackages: [pkg],
    });
    expect(extraIncompletePkg.valid).toBe(false);
    expect(extraIncompletePkg.violations).toContain('incomplete_package');

    // run -> skip -> pass must NOT erase the unapproved skip.
    const erasedSkip = validateGoTestResults({
      stdout: [
        { Action: 'start', Package: pkg },
        { Action: 'run', Package: pkg, Test: 'TestA' },
        { Action: 'skip', Package: pkg, Test: 'TestA' },
        { Action: 'pass', Package: pkg, Test: 'TestA' },
        { Action: 'pass', Package: pkg },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n'),
      goToolExitCode: 0,
      expectedPackages: [pkg],
    });
    expect(erasedSkip.valid).toBe(false);
    expect(erasedSkip.unapprovedSkips).toEqual([{ package: pkg, test: 'TestA' }]);
    expect(erasedSkip.violations).toContain('unapproved_skip');

    // Legitimate interleaving, subtests, and pause/cont must still pass.
    const pkg2 = 'example.invalid/api/b';
    const interleaved = [
      { Action: 'start', Package: pkg },
      { Action: 'start', Package: pkg2 },
      { Action: 'run', Package: pkg, Test: 'TestParent' },
      { Action: 'pause', Package: pkg, Test: 'TestParent' },
      { Action: 'run', Package: pkg2, Test: 'TestOther' },
      { Action: 'pass', Package: pkg2, Test: 'TestOther' },
      { Action: 'pass', Package: pkg2 },
      { Action: 'cont', Package: pkg, Test: 'TestParent' },
      { Action: 'run', Package: pkg, Test: 'TestParent/Sub' },
      { Action: 'output', Package: pkg, Test: 'TestParent/Sub', Output: 'ok sub\n' },
      { Action: 'pass', Package: pkg, Test: 'TestParent/Sub' },
      { Action: 'pass', Package: pkg, Test: 'TestParent' },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const validInterleaved = validateGoTestResults({
      stdout: interleaved,
      goToolExitCode: 0,
      expectedPackages: [pkg, pkg2],
      requiredCases: [
        { package: pkg, test: 'TestParent' },
        { package: pkg, test: 'TestParent/Sub' },
        { package: pkg2, test: 'TestOther' },
      ],
    });
    expect(validInterleaved.valid).toBe(true);
    expect(validInterleaved.outcome).toBe('pass');
  });

  it('supports interleaved BuildEvent build-output and build-fail shapes and classifies build failure as assertion_failure/build_or_validation_failed', () => {
    const pkg = 'example.invalid/api/a';
    const dep = 'example.invalid/api/dep';

    // Harmless build-output interleaved before a healthy test run must parse and pass.
    const withBuildOutput = [
      JSON.stringify({
        ImportPath: dep,
        Action: 'build-output',
        Output: '# warning: synthetic build output\n',
      }),
      makeHealthyJsonStream(pkg, 'TestA'),
    ].join('\n');
    const harmless = validateGoTestResults({
      stdout: withBuildOutput,
      goToolExitCode: 0,
      expectedPackages: [pkg],
      requiredCases: [{ package: pkg, test: 'TestA' }],
    });
    expect(harmless.valid).toBe(true);
    expect(harmless.outcome).toBe('pass');

    // build-output + build-fail + FailedBuild fail event with exit 1 classifies as build_or_validation_failed.
    const buildFailure = [
      { ImportPath: dep, Action: 'build-output', Output: `# ${dep}\nundefined: MissingSym\n` },
      { ImportPath: dep, Action: 'build-fail' },
      { Action: 'fail', Package: pkg, Elapsed: 0, FailedBuild: dep },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const failed = validateGoTestResults({
      stdout: buildFailure,
      goToolExitCode: 1,
      expectedPackages: [pkg],
    });
    expect(failed.valid).toBe(false);
    expect(failed.validatorExitCode).toBe(1);
    expect(failed.goToolExitCode).toBe(1);
    expect(failed.outcome).toBe('assertion_failure');
    expect(failed.reason).toBe('build_or_validation_failed');
    expect(failed.buildFailedPackages).toContain(dep);
    expect(failed.violations).toContain('build_failed');
  });

  it('treats null goToolExitCode without signal or timeout as ambiguous unknown outcome with independent validator status', () => {
    const pkg = 'example.invalid/api/a';
    const healthyStdout = makeHealthyJsonStream(pkg, 'TestA');

    const result = validateGoTestResults({
      stdout: healthyStdout,
      goToolExitCode: null,
      expectedPackages: [pkg],
      requiredCases: [{ package: pkg, test: 'TestA' }],
    });
    expect(result.goToolExitCode).toBeNull();
    expect(result.validatorExitCode).toBe(0);
    expect(result.valid).toBe(false);
    expect(result.outcome).toBe('unknown');
    expect(result.reason).toBe('unknown_outcome');
    expect(result.violations).not.toContain('go_tool_nonzero_exit');
  });

  it('rejects zero execution of expected inventory masked by unrelated package or approved package skip and rejects package skip contradicting case pass', () => {
    const unrelatedPkg = 'example.invalid/api/p';
    const expectedPkg = 'example.invalid/api/p2';

    // Unrelated package passing must NOT mask expected package p2 having zero execution even if p2 skip is approved.
    const unrelatedMasksSkipStdout = [
      { Action: 'start', Package: unrelatedPkg },
      { Action: 'run', Package: unrelatedPkg, Test: 'TestA' },
      { Action: 'pass', Package: unrelatedPkg, Test: 'TestA' },
      { Action: 'pass', Package: unrelatedPkg },
      { Action: 'start', Package: expectedPkg },
      { Action: 'skip', Package: expectedPkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const masked = validateGoTestResults({
      stdout: unrelatedMasksSkipStdout,
      goToolExitCode: 0,
      expectedPackages: [expectedPkg],
      approvedSkips: [{ package: expectedPkg, reason: 'optional' }],
      requireExecutedTests: true,
    });
    expect(masked.valid).toBe(false);
    expect(masked.validatorExitCode).toBe(1);
    expect(masked.violations).toContain('zero_tests_executed');

    // Package stdout containing [no test files] must NOT downgrade an expected test-bearing package.
    for (const noTestOutput of [
      `?   \t${expectedPkg}\t[no test files]\n`,
      'unrelated [no test files] message',
    ]) {
      const downgradedExpectedStdout = [
        { Action: 'start', Package: unrelatedPkg },
        { Action: 'run', Package: unrelatedPkg, Test: 'TestA' },
        { Action: 'pass', Package: unrelatedPkg, Test: 'TestA' },
        { Action: 'pass', Package: unrelatedPkg },
        { Action: 'start', Package: expectedPkg },
        { Action: 'output', Package: expectedPkg, Output: noTestOutput },
        { Action: 'skip', Package: expectedPkg },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n');

      const downgradedExpected = validateGoTestResults({
        stdout: downgradedExpectedStdout,
        goToolExitCode: 0,
        expectedPackages: [unrelatedPkg, expectedPkg],
        approvedSkips: [{ package: expectedPkg, reason: 'optional' }],
        requireExecutedTests: true,
      });
      expect(downgradedExpected.valid).toBe(false);
      expect(downgradedExpected.validatorExitCode).toBe(1);
      expect(downgradedExpected.violations).toContain('zero_tests_executed');
    }

    // Non-test-bearing package OUTSIDE expectedPackages retains its approved package skip cleanly.
    const withNoTestFilesOutsideExpectedStdout = [
      { Action: 'start', Package: unrelatedPkg },
      { Action: 'run', Package: unrelatedPkg, Test: 'TestA' },
      { Action: 'pass', Package: unrelatedPkg, Test: 'TestA' },
      { Action: 'pass', Package: unrelatedPkg },
      { Action: 'start', Package: expectedPkg },
      { Action: 'output', Package: expectedPkg, Output: `?   \t${expectedPkg}\t[no test files]\n` },
      { Action: 'skip', Package: expectedPkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const allowedNoTestPkg = validateGoTestResults({
      stdout: withNoTestFilesOutsideExpectedStdout,
      goToolExitCode: 0,
      expectedPackages: [unrelatedPkg],
      approvedSkips: [{ package: expectedPkg, reason: 'non-test-bearing package' }],
      requireExecutedTests: true,
    });
    expect(allowedNoTestPkg.valid).toBe(true);
    expect(allowedNoTestPkg.validatorExitCode).toBe(0);

    // Package terminal skip contradicting an actual passing required case must fail closed even if package skip is approved.
    const contradictingPkgSkipStdout = [
      { Action: 'start', Package: unrelatedPkg },
      { Action: 'run', Package: unrelatedPkg, Test: 'TestA' },
      { Action: 'pass', Package: unrelatedPkg, Test: 'TestA' },
      { Action: 'skip', Package: unrelatedPkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const contradicting = validateGoTestResults({
      stdout: contradictingPkgSkipStdout,
      goToolExitCode: 0,
      expectedPackages: [unrelatedPkg],
      requiredCases: [{ package: unrelatedPkg, test: 'TestA' }],
      approvedSkips: [{ package: unrelatedPkg, reason: 'optional' }],
    });
    expect(contradicting.valid).toBe(false);
    expect(contradicting.validatorExitCode).toBe(1);
    expect(contradicting.violations).toContain('invalid_lifecycle');
  });

  it('rejects duplicate pause and pass or skip terminal while paused while allowing resumed pause/cont cycle', () => {
    const pkg = 'example.invalid/api/a';

    // Passing while paused (no cont) must fail closed.
    const passWhilePausedStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestA' },
      { Action: 'pause', Package: pkg, Test: 'TestA' },
      { Action: 'pass', Package: pkg, Test: 'TestA' },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const passWhilePaused = validateGoTestResults({
      stdout: passWhilePausedStdout,
      goToolExitCode: 0,
      expectedPackages: [pkg],
      requiredCases: [{ package: pkg, test: 'TestA' }],
    });
    expect(passWhilePaused.valid).toBe(false);
    expect(passWhilePaused.validatorExitCode).toBe(1);
    expect(passWhilePaused.counts.passed).toBe(0);
    expect(passWhilePaused.violations).toContain('invalid_lifecycle');

    // Duplicate pause followed by a single cont must fail closed.
    const duplicatePauseStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestA' },
      { Action: 'pause', Package: pkg, Test: 'TestA' },
      { Action: 'pause', Package: pkg, Test: 'TestA' },
      { Action: 'cont', Package: pkg, Test: 'TestA' },
      { Action: 'pass', Package: pkg, Test: 'TestA' },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const duplicatePause = validateGoTestResults({
      stdout: duplicatePauseStdout,
      goToolExitCode: 0,
      expectedPackages: [pkg],
      requiredCases: [{ package: pkg, test: 'TestA' }],
    });
    expect(duplicatePause.valid).toBe(false);
    expect(duplicatePause.validatorExitCode).toBe(1);
    expect(duplicatePause.violations).toContain('invalid_lifecycle');

    // Skipping while paused (no cont) must also fail closed even when skip is approved.
    const skipWhilePausedStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestPass' },
      { Action: 'pass', Package: pkg, Test: 'TestPass' },
      { Action: 'run', Package: pkg, Test: 'TestSkip' },
      { Action: 'pause', Package: pkg, Test: 'TestSkip' },
      { Action: 'skip', Package: pkg, Test: 'TestSkip' },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const skipWhilePaused = validateGoTestResults({
      stdout: skipWhilePausedStdout,
      goToolExitCode: 0,
      expectedPackages: [pkg],
      approvedSkips: [{ package: pkg, test: 'TestSkip', reason: 'approved' }],
    });
    expect(skipWhilePaused.valid).toBe(false);
    expect(skipWhilePaused.violations).toContain('invalid_lifecycle');

    // Legitimate pause -> output -> cont -> pass cycle must remain valid.
    const validResumedStdout = [
      { Action: 'start', Package: pkg },
      { Action: 'run', Package: pkg, Test: 'TestA' },
      { Action: 'pause', Package: pkg, Test: 'TestA' },
      { Action: 'output', Package: pkg, Test: 'TestA', Output: '=== PAUSE TestA\n' },
      { Action: 'cont', Package: pkg, Test: 'TestA' },
      { Action: 'pass', Package: pkg, Test: 'TestA' },
      { Action: 'pass', Package: pkg },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');

    const validResumed = validateGoTestResults({
      stdout: validResumedStdout,
      goToolExitCode: 0,
      expectedPackages: [pkg],
      requiredCases: [{ package: pkg, test: 'TestA' }],
    });
    expect(validResumed.valid).toBe(true);
    expect(validResumed.outcome).toBe('pass');
  });
});
