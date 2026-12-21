import { createHash, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';

export type P2FixtureName = 'passing' | 'failing';

export interface PinnedP2SyntheticFixture {
  readonly name: P2FixtureName;
  readonly fileName: string;
  readonly featureTitle: string;
  readonly expectedScenarioCount: number;
  readonly scenarioNames: readonly string[];
  readonly gherkin: string;
  readonly contentDigest: string;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const PASSING_FEATURE = `Feature: Synthetic Public Catalog Checks
  Deterministic public catalog scenarios for isolated spec-guard verification.

  Scenario: Catalog lists available public item
    Given a synthetic catalog with item "CAT-001" priced at 10
    When the catalog entry is validated
    Then the item status should be "available"

  Scenario: Catalog computes positive line total
    Given a synthetic catalog with item "CAT-002" priced at 25
    When quantity 2 is requested
    Then the line total should equal 50

  Scenario: Catalog rejects unknown item lookup
    Given a synthetic catalog with 2 public items
    When item "CAT-999" is requested
    Then the lookup result should be "not_found"
`;

const FAILING_FEATURE = `Feature: Synthetic Public Catalog Checks - Failing Expectation
  Deterministic public catalog scenarios with one intentional assertion mismatch.

  Scenario: Catalog lists available public item
    Given a synthetic catalog with item "CAT-001" priced at 10
    When the catalog entry is validated
    Then the item status should be "available"

  Scenario: Catalog computes positive line total
    Given a synthetic catalog with item "CAT-002" priced at 25
    When quantity 2 is requested
    Then the line total should equal 99

  Scenario: Catalog rejects unknown item lookup
    Given a synthetic catalog with 2 public items
    When item "CAT-999" is requested
    Then the lookup result should be "not_found"
`;

function sha256Utf8Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function extractScenarioNames(gherkin: string): readonly string[] {
  const names: string[] = [];
  for (const line of gherkin.split(/\r?\n/)) {
    const match = /^\s*Scenario:\s*(.+?)\s*$/.exec(line);
    if (match?.[1]) {
      names.push(match[1]);
    }
  }
  return Object.freeze(names);
}

const PASSING_SCENARIO_NAMES = extractScenarioNames(PASSING_FEATURE);
const FAILING_SCENARIO_NAMES = extractScenarioNames(FAILING_FEATURE);

const FIXTURES: Readonly<Record<P2FixtureName, PinnedP2SyntheticFixture>> = Object.freeze({
  passing: Object.freeze({
    name: 'passing',
    fileName: 'p2-catalog-passing.feature',
    featureTitle: 'Synthetic Public Catalog Checks',
    expectedScenarioCount: PASSING_SCENARIO_NAMES.length,
    scenarioNames: PASSING_SCENARIO_NAMES,
    gherkin: PASSING_FEATURE,
    contentDigest: sha256Utf8Hex(PASSING_FEATURE),
  }),
  failing: Object.freeze({
    name: 'failing',
    fileName: 'p2-catalog-failing.feature',
    featureTitle: 'Synthetic Public Catalog Checks - Failing Expectation',
    expectedScenarioCount: FAILING_SCENARIO_NAMES.length,
    scenarioNames: FAILING_SCENARIO_NAMES,
    gherkin: FAILING_FEATURE,
    contentDigest: sha256Utf8Hex(FAILING_FEATURE),
  }),
});

function assertCanonicalRealDirectory(dir: string): string {
  if (typeof dir !== 'string' || dir.length === 0 || !isAbsolute(dir) || CONTROL_CHARS.test(dir)) {
    throw new Error('Fixture directory must be a valid absolute path');
  }
  if (dir.endsWith('/') || dir.includes('\\')) {
    throw new Error('Fixture directory must be a canonical path without trailing separators');
  }
  if (dir !== normalize(dir)) {
    throw new Error('Fixture directory must be a canonical normalized path');
  }
  const parts = dir.split('/').filter((segment) => segment.length > 0);
  if (parts.length === 0) {
    throw new Error('Fixture directory must not be the filesystem root');
  }
  let current = '';
  for (const part of parts) {
    current = `${current}/${part}`;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Fixture directory must be a real directory with no symlink components');
    }
  }
  const canonicalDir = realpathSync(dir);
  if (canonicalDir !== dir) {
    throw new Error('Fixture directory must match its canonical real path');
  }
  return canonicalDir;
}

export function getP2SyntheticFixture(name: P2FixtureName): PinnedP2SyntheticFixture {
  if (name === 'passing' || name === 'failing') {
    return FIXTURES[name];
  }
  throw new Error(`Unknown P2 synthetic fixture: ${String(name)}`);
}

export function verifyPinnedP2FixtureContent(
  fixture: PinnedP2SyntheticFixture,
  rawContent: string,
): boolean {
  if (
    typeof rawContent !== 'string' ||
    typeof fixture?.contentDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(fixture.contentDigest)
  ) {
    return false;
  }
  const actualDigest = sha256Utf8Hex(rawContent);
  return timingSafeEqual(
    Buffer.from(actualDigest, 'utf8'),
    Buffer.from(fixture.contentDigest, 'utf8'),
  );
}

export function materializeReadOnlyP2Fixture(
  dir: string,
  name: P2FixtureName,
): { readonly filePath: string; readonly fixture: PinnedP2SyntheticFixture } {
  const canonicalDir = assertCanonicalRealDirectory(dir);
  const fixture = getP2SyntheticFixture(name);
  const targetPath = join(canonicalDir, fixture.fileName);

  const openFlags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
  const fd = openSync(targetPath, openFlags, 0o444);
  let created = true;
  let primaryError: unknown;
  let hasPrimaryError = false;
  try {
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile()) {
      throw new Error('Materialized fixture target is not a regular file');
    }
    const contentBytes = Buffer.from(fixture.gherkin, 'utf8');
    let offset = 0;
    while (offset < contentBytes.length) {
      offset += writeSync(fd, contentBytes, offset, contentBytes.length - offset);
    }
    fchmodSync(fd, 0o444);
    created = false;
  } catch (err) {
    hasPrimaryError = true;
    primaryError = err;
    throw err;
  } finally {
    let closeError: unknown;
    let hasCloseError = false;
    try {
      closeSync(fd);
    } catch (err) {
      hasCloseError = true;
      closeError = err;
    }
    if (created) {
      try {
        unlinkSync(targetPath);
      } catch (cleanupErr) {
        const errors: unknown[] = [];
        if (hasPrimaryError) errors.push(primaryError);
        if (hasCloseError) errors.push(closeError);
        errors.push(cleanupErr);
        throw new AggregateError(errors, 'Failed to clean up partially materialized fixture file');
      }
    }
    if (hasCloseError) {
      if (hasPrimaryError) {
        throw new AggregateError(
          [primaryError, closeError],
          'Failed to materialize fixture and close file descriptor',
        );
      }
      throw closeError;
    }
  }

  const canonicalFilePath = realpathSync(targetPath);
  if (dirname(canonicalFilePath) !== canonicalDir) {
    throw new Error('Materialized fixture escaped target directory');
  }
  return { filePath: canonicalFilePath, fixture };
}
