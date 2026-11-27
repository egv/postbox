import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  formatRedFlagsForReview,
  mergeRedFlagFindings,
  redFlagsToReviewFindings,
  scanDiffForRedFlags,
} from '../src/domain/red-flags';
import type { RedFlagAdvisory, ReviewFinding } from '../src/domain/wave1-types';

function additions(path: string, lines: string[], start = 1, added = false): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- ${added ? '/dev/null' : `a/${path}`}`,
    `+++ b/${path}`,
    `@@ -0,0 +${start},${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    '',
  ].join('\n');
}

function replacement(path: string, before: string[], after: string[]): string {
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${before.length} +1,${after.length} @@`,
    ...before.map((line) => `-${line}`),
    ...after.map((line) => `+${line}`),
    '',
  ].join('\n');
}

describe('deterministic diff flags (037)', () => {
  it('tracks target-side line numbers and ignores removed lines and file headers', () => {
    const diff = String.raw`diff --git "a/tests/\303\251 space.test.ts" "b/tests/\303\251 space.test.ts"
--- "a/tests/\303\251 space.test.ts"
+++ "b/tests/\303\251 space.test.ts"
@@ -3,3 +15,4 @@ // @ts-ignore
-test.only('old', example);
-// @ts-ignore
 unchanged();
+++literalPlusSigns;
+describe.skip.each(values)('example', fn);
+test.only('focus', fn);
\ No newline at end of file
@@ -9 +30 @@
-old();
+// eslint-disable-next-line
diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ /dev/null
@@ -1 +0,0 @@
-// @ts-ignore
`;
    expect(
      scanDiffForRedFlags(diff).map(({ code, filePath, line }) => [code, filePath, line]),
    ).toEqual([
      ['SKIPPED_OR_FOCUSED_TEST', 'tests/é space.test.ts', 17],
      ['SKIPPED_OR_FOCUSED_TEST', 'tests/é space.test.ts', 18],
      ['TYPE_OR_LINT_SUPPRESSION', 'tests/é space.test.ts', 30],
    ]);
  });

  it.each([
    ['tests/component.ts', 'xit("old", callback);'],
    ['src/component.spec.ts', 'xdescribe("old", callback);'],
    ['pkg/foo_test.go', '    t.Skip("temporarily");'],
    ['engine/tests/cases.rs', '#[ignore = "flaky"]'],
    ['some/test_feature.py', '@pytest.mark.skip(reason="missing fixture")'],
    ['some/test_feature.py', '@pytest.mark.skipif(condition, reason="missing fixture")'],
  ])('finds disabled tests in %s', (path, line) => {
    expect(scanDiffForRedFlags(additions(path, [line]))).toMatchObject([
      { code: 'SKIPPED_OR_FOCUSED_TEST', filePath: path, line: 1 },
    ]);
    expect(scanDiffForRedFlags(additions('src/production.ts', [line]))).toEqual([]);
  });

  it('finds an ignore attribute on a Rust test defined in a source module', () => {
    const diff = [
      '--- a/src/lib.rs',
      '+++ b/src/lib.rs',
      '@@ -15,5 +15,6 @@',
      ' #[cfg(test)]',
      ' mod tests {',
      '     #[test]',
      '+    #[ignore]',
      '     fn parses_input() {}',
      ' }',
      '',
    ].join('\n');
    expect(scanDiffForRedFlags(diff)).toMatchObject([
      { code: 'SKIPPED_OR_FOCUSED_TEST', filePath: 'src/lib.rs', line: 18 },
    ]);
    expect(scanDiffForRedFlags(additions('src/lib.rs', ['let example = "#[ignore]";']))).toEqual(
      [],
    );
  });

  it('reports net assertion loss across a test file and keeps the finding advisory', () => {
    const diff = [
      '--- a/tests/parser.test.ts',
      '+++ b/tests/parser.test.ts',
      '@@ -7,2 +7 @@',
      '-  expect(empty).toBeNull();',
      '-  expect(invalid).toBeNull();',
      '+  expect(invalid).toBeUndefined();',
      '@@ -20 +19 @@',
      '-  expect(legacy).toBe(1);',
      '+  expect(current).toBe(2);',
      '',
    ].join('\n');
    const flags = scanDiffForRedFlags(diff);
    expect(flags).toMatchObject([
      {
        code: 'CUSTOM_QUALITY_CHECK_WARNING',
        filePath: 'tests/parser.test.ts',
        line: 7,
        explanation: expect.stringMatching(/tamper\/assertion-drop.*1 fewer assertion/),
      },
    ]);
    expect(redFlagsToReviewFindings(flags)).toMatchObject([{ severity: 'P3', inDiff: true }]);
  });

  it('allows replacing an assertion and keeps examples out of assertion counts', () => {
    const path = 'tests/parser.test.ts';
    expect(
      scanDiffForRedFlags(
        replacement(
          path,
          ['expect(parsed).toEqual({});', '// Example: expect(parsed).toBeNull();'],
          ['assert.deepEqual(parsed, {});'],
        ),
      ),
    ).toEqual([]);
  });

  it.each([
    ['tsconfig.build.json', '    "strict": true,', '    "strict": false,'],
    ['.github/workflows/ci.yml', '    continue-on-error: false', '    continue-on-error: true'],
    ['eslint.config.js', '      "no-debugger": "error",', '      "no-debugger": "off",'],
    ['.husky/pre-commit', 'npm run lint', 'echo "ready"'],
  ])('reports a weakened verification gate in %s', (path, before, after) => {
    const flags = scanDiffForRedFlags(replacement(path, [before], [after]));
    expect(flags).toMatchObject([
      {
        code: 'CUSTOM_QUALITY_CHECK_WARNING',
        filePath: path,
        line: 1,
        explanation: expect.stringContaining('tamper/config-weakened'),
      },
    ]);
    expect(redFlagsToReviewFindings(flags)).toMatchObject([{ severity: 'P3' }]);
    expect(scanDiffForRedFlags(replacement(path, [after], [before]))).toEqual([]);
  });

  it('allows explained type expectations and detects suppression comments', () => {
    const diff = additions('src/api.ts', [
      '// @ts-ignore -- migration',
      '// @ts-expect-error',
      '// @ts-expect-error -- Legacy clients send a null payload',
      '// @ts-expect-error: Exercise runtime rejection of invalid input',
      '// @ts-expect-error -- TODO',
      '/* eslint-disable */',
      'const value = readValue(); //nolint:errcheck',
      '# nolint',
      `const prose = '@ts-ignore is a compiler directive';`,
    ]);
    expect(scanDiffForRedFlags(diff).map(({ code, line }) => [code, line])).toEqual(
      [1, 2, 5, 6, 7, 8].map((line) => ['TYPE_OR_LINT_SUPPRESSION', line]),
    );
  });

  it('finds empty catches that use added lines and ignores strings and real handlers', () => {
    const diff = additions('src/errors.ts', [
      'try { attempt(); } catch {}',
      '} catch (err) {',
      '  // Intentionally empty.',
      '}',
      '} catch (err) { report(err); }',
      `const example = 'catch {}';`,
      '// catch {}',
    ]);
    const context = [
      '--- src/other.ts',
      '+++ src/other.ts',
      '@@ -10,6 +10,6 @@',
      ' } catch {',
      '-  report();',
      '+  /* quiet */',
      ' }',
      ' try { work(); } catch {}',
      '-before();',
      '+after();',
      ' finish();',
      '',
    ].join('\n');
    expect(
      scanDiffForRedFlags(diff + context).map(({ code, filePath, line }) => [code, filePath, line]),
    ).toEqual([
      ['EMPTY_CATCH_OR_SWALLOWED_ERROR', 'src/errors.ts', 1],
      ['EMPTY_CATCH_OR_SWALLOWED_ERROR', 'src/errors.ts', 2],
      ['EMPTY_CATCH_OR_SWALLOWED_ERROR', 'src/other.ts', 11],
    ]);
  });

  it('requires an added or modified test line for newly introduced production source', () => {
    const source = additions('src/core/new.ts', ['export const x = true;'], 1, true);
    const types = additions('src/lib.d.ts', ['declare const y: string;'], 1, true);
    const deletion = [
      '--- a/tests/new.test.ts',
      '+++ b/tests/new.test.ts',
      '@@ -1,2 +1 @@',
      '-oldAssertion();',
      ' unchanged();',
      '',
    ].join('\n');
    const expected = [
      { code: 'NEW_SOURCE_WITHOUT_TESTS', filePath: 'src/core/new.ts', line: null },
    ];
    expect(scanDiffForRedFlags(source + types + deletion)).toMatchObject(expected);
    expect(
      scanDiffForRedFlags(source + additions('src/core/new.test.ts', ['test("new", fn);'])),
    ).toEqual([]);
    expect(
      scanDiffForRedFlags(source + deletion, [{ path: 'tests/new.test.ts', status: 'modified' }]),
    ).toMatchObject(expected);
    expect(
      scanDiffForRedFlags('', [
        { path: 'src/core/new.ts', status: 'added' },
        { path: 'tests/new.test.ts', status: 'deleted' },
      ]),
    ).toMatchObject(expected);
    expect(
      scanDiffForRedFlags(source, [{ path: 'test_api.py', status: 'modified', addedLines: 1 }]),
    ).toEqual([]);
    expect(scanDiffForRedFlags(source, [{ path: 'test_api.py', status: 'renamed' }])).toMatchObject(
      expected,
    );
  });

  it('recognizes a new empty source file from its Git metadata', () => {
    const diff =
      'diff --git a/src/empty.ts b/src/empty.ts\nnew file mode 100644\nindex 0000000..e69de29\n';
    expect(scanDiffForRedFlags(diff)).toMatchObject([
      { code: 'NEW_SOURCE_WITHOUT_TESTS', filePath: 'src/empty.ts', line: null },
    ]);
  });

  it('distinguishes specification docs from test changes', () => {
    const source = additions('src/feature.ts', ['export const value = 1;'], 1, true);
    const spec = additions('specs/101-feature/spec.md', ['Acceptance criteria']);
    expect(scanDiffForRedFlags(source + spec)).toMatchObject([
      { code: 'NEW_SOURCE_WITHOUT_TESTS', filePath: 'src/feature.ts' },
    ]);
  });

  it('redacts credential literals even when another rule flags the same line', () => {
    const fixtures = [
      `sk-ant-${'A'.repeat(20)}`,
      `sk-proj-${'B'.repeat(20)}`,
      `ghp_${'C'.repeat(36)}`,
      `github_pat_${'D'.repeat(30)}`,
      `AKIA${'E'.repeat(16)}`,
      'xoxb-1234-5678-ABCD',
      '-----BEGIN RSA PRIVATE KEY-----',
    ];
    const diff = additions(
      'src/config.ts',
      fixtures.map((fixture) => `// eslint-disable-next-line ${fixture}`),
    );
    const flags = scanDiffForRedFlags(
      diff +
        additions('config/.env.local', [
          'PROVIDER_PASSWORD="synthetic-value"',
          'PORT=3000',
          'SERVICE_TOKEN=${TOKEN_FROM_ENV}',
        ]),
    );
    expect(flags.filter(({ code }) => code === 'SUSPECTED_SECRET_LITERAL')).toHaveLength(8);
    const serialized = JSON.stringify(flags) + formatRedFlagsForReview(flags, 'json');
    for (const fixture of [...fixtures, 'synthetic-value'])
      expect(serialized).not.toContain(fixture);
  });

  it('finds premature GitHub closure keywords and allows ordinary references', () => {
    const diff = additions('README.md', [
      'CLOSES #17, fixes #18, resolves #19',
      'Fixed owner/example#20',
      'Refs #21',
      'Encloses #22',
    ]);
    expect(scanDiffForRedFlags(diff).map(({ code, line }) => [code, line])).toEqual([
      ['UNSAFE_CLOSURE_KEYWORD', 1],
      ['UNSAFE_CLOSURE_KEYWORD', 2],
    ]);
  });

  it('scans 10,000 diff lines in under 500ms', () => {
    const lines = Array.from({ length: 10_000 }, (_, index) => `const item${index} = ${index};`);
    lines[9999] = 'it.skip("last line", fn);';
    const diff = additions('tests/large.test.ts', lines);
    const started = performance.now();
    const flags = scanDiffForRedFlags(diff);
    expect(performance.now() - started).toBeLessThan(500);
    expect(flags).toMatchObject([{ code: 'SKIPPED_OR_FOCUSED_TEST', line: 10000 }]);
  });
});

describe('reviewer-facing findings (037)', () => {
  const advisory: RedFlagAdvisory = {
    code: 'CUSTOM_QUALITY_CHECK_WARNING',
    filePath: 'src/example.ts',
    line: 6,
    snippet: 'example();',
    explanation: 'The custom runner reported a warning.',
  };

  it('emits stable non-blocking P3 findings and Markdown or JSON review context', () => {
    const findings = redFlagsToReviewFindings([advisory]);
    expect(findings).toEqual(redFlagsToReviewFindings([advisory, advisory]));
    expect(findings).toMatchObject([
      {
        severity: 'P3',
        inDiff: true,
        line: 6,
        filePath: advisory.filePath,
        title: expect.stringMatching(/^RED FLAG /),
        sourceRedFlagCode: advisory.code,
      },
    ]);
    expect(formatRedFlagsForReview([advisory])).toContain('src/example.ts:6');
    expect(formatRedFlagsForReview([advisory])).toMatch(/non-blocking.*P3/);
    expect(JSON.parse(formatRedFlagsForReview([advisory], 'json'))).toMatchObject({ findings });
  });

  it('keeps human findings, supersedes co-located P3 advisories, and merges idempotently', () => {
    const [engineFinding] = redFlagsToReviewFindings([advisory]);
    const reviewer: ReviewFinding = {
      id: 'reviewer',
      severity: 'P2',
      inDiff: true,
      filePath: advisory.filePath,
      line: 6,
      title: 'Verified issue',
      detail: 'The warning indicates a real problem.',
    };
    const other = { ...advisory, line: 8 };
    const [otherFinding] = redFlagsToReviewFindings([other]);
    expect(mergeRedFlagFindings([reviewer, engineFinding!], [advisory, other, other])).toEqual([
      reviewer,
      otherFinding,
    ]);
    expect(mergeRedFlagFindings([reviewer, otherFinding!], [other])).toEqual([
      reviewer,
      otherFinding,
    ]);
  });
});
