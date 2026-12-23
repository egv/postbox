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
import { dirname, isAbsolute, join, normalize, parse, sep } from 'node:path';

export type P4FixtureName = 'known_ready' | 'assertion_failing';

export interface P4FixtureAssertion {
  readonly assertionId: string;
  readonly label: string;
  readonly expected: string;
  readonly fixtureValue: string;
}

export interface P4SyntheticFixturePayload {
  readonly schemaVersion: '1';
  readonly fixtureName: P4FixtureName;
  readonly fixtureId: string;
  readonly syntheticAppId: string;
  readonly activityName: string;
  readonly screenTitle: string;
  readonly assertions: readonly P4FixtureAssertion[];
}

export interface PinnedP4SyntheticFixture {
  readonly name: P4FixtureName;
  readonly fileName: string;
  readonly payload: P4SyntheticFixturePayload;
  readonly serializedJson: string;
  readonly contentDigest: string;
}

export const P4_ASSERTION_ALLOWED_VALUES: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    screen_rendered: Object.freeze(['visible', 'hidden', 'missing']),
    status_badge: Object.freeze(['ready', 'degraded', 'missing']),
    primary_action: Object.freeze(['enabled', 'disabled', 'missing']),
  });

const ALLOWED_VALUE_SETS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  screen_rendered: new Set(P4_ASSERTION_ALLOWED_VALUES['screen_rendered']),
  status_badge: new Set(P4_ASSERTION_ALLOWED_VALUES['status_badge']),
  primary_action: new Set(P4_ASSERTION_ALLOWED_VALUES['primary_action']),
});

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function sha256Utf8Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalJson(value: unknown): string {
  const normalizeValue = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalizeValue);
    if (isPlainRecord(item)) {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, normalizeValue(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalizeValue(value));
}

function digestsEqual(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function freezeAssertions(
  assertions: readonly P4FixtureAssertion[],
): readonly P4FixtureAssertion[] {
  return Object.freeze(assertions.map((entry) => Object.freeze({ ...entry })));
}

function buildPinnedFixture(
  name: P4FixtureName,
  fileName: string,
  payload: P4SyntheticFixturePayload,
): PinnedP4SyntheticFixture {
  const frozenPayload: P4SyntheticFixturePayload = Object.freeze({
    ...payload,
    assertions: freezeAssertions(payload.assertions),
  });
  const serializedJson = `${canonicalJson(frozenPayload)}\n`;
  return Object.freeze({
    name,
    fileName,
    payload: frozenPayload,
    serializedJson,
    contentDigest: sha256Utf8Hex(serializedJson),
  });
}

const KNOWN_READY_FIXTURE = buildPinnedFixture('known_ready', 'p4-known-ready.json', {
  schemaVersion: '1',
  fixtureName: 'known_ready',
  fixtureId: 'p4-synthetic-known-ready-v1',
  syntheticAppId: 'synthetic.fixture.p4',
  activityName: 'SyntheticFixtureActivity',
  screenTitle: 'Synthetic Fixture Ready',
  assertions: [
    {
      assertionId: 'screen_rendered',
      label: 'Synthetic screen renders',
      expected: 'visible',
      fixtureValue: 'visible',
    },
    {
      assertionId: 'status_badge',
      label: 'Synthetic status badge state',
      expected: 'ready',
      fixtureValue: 'ready',
    },
    {
      assertionId: 'primary_action',
      label: 'Synthetic primary control enabled',
      expected: 'enabled',
      fixtureValue: 'enabled',
    },
  ],
});

const ASSERTION_FAILING_FIXTURE = buildPinnedFixture(
  'assertion_failing',
  'p4-assertion-failing.json',
  {
    schemaVersion: '1',
    fixtureName: 'assertion_failing',
    fixtureId: 'p4-synthetic-assertion-failing-v1',
    syntheticAppId: 'synthetic.fixture.p4',
    activityName: 'SyntheticFixtureActivity',
    screenTitle: 'Synthetic Fixture Degraded',
    assertions: [
      {
        assertionId: 'screen_rendered',
        label: 'Synthetic screen renders',
        expected: 'visible',
        fixtureValue: 'visible',
      },
      {
        assertionId: 'status_badge',
        label: 'Synthetic status badge state',
        expected: 'ready',
        fixtureValue: 'degraded',
      },
      {
        assertionId: 'primary_action',
        label: 'Synthetic primary control enabled',
        expected: 'enabled',
        fixtureValue: 'disabled',
      },
    ],
  },
);

const FIXTURES: Readonly<Record<P4FixtureName, PinnedP4SyntheticFixture>> = Object.freeze({
  known_ready: KNOWN_READY_FIXTURE,
  assertion_failing: ASSERTION_FAILING_FIXTURE,
});

export function isAllowedP4AssertionValue(assertionId: string, value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_VALUE_SETS, assertionId)) return false;
  return ALLOWED_VALUE_SETS[assertionId]?.has(value) ?? false;
}

export function getP4SyntheticFixture(name: P4FixtureName): PinnedP4SyntheticFixture {
  if (name === 'known_ready' || name === 'assertion_failing') {
    return FIXTURES[name];
  }
  throw new Error(`Unknown P4 synthetic fixture: ${String(name)}`);
}

export function resolveP4FixtureNameByDigest(digest: string): P4FixtureName | null {
  if (typeof digest !== 'string' || !SHA256_HEX_PATTERN.test(digest)) {
    return null;
  }
  if (digestsEqual(digest, KNOWN_READY_FIXTURE.contentDigest)) {
    return 'known_ready';
  }
  if (digestsEqual(digest, ASSERTION_FAILING_FIXTURE.contentDigest)) {
    return 'assertion_failing';
  }
  return null;
}

export function verifyPinnedP4FixtureContent(
  fixture: PinnedP4SyntheticFixture,
  rawJson: string,
): boolean {
  if (
    typeof rawJson !== 'string' ||
    typeof fixture?.contentDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(fixture.contentDigest)
  ) {
    return false;
  }
  const actualDigest = sha256Utf8Hex(rawJson);
  return digestsEqual(actualDigest, fixture.contentDigest);
}

function assertCanonicalRealDirectory(dir: string): string {
  if (typeof dir !== 'string' || !isAbsolute(dir) || CONTROL_CHARS.test(dir)) {
    throw new Error('Fixture directory must be a valid absolute path');
  }
  const normalized = normalize(dir);
  if (dir !== normalized) {
    throw new Error(
      'Fixture directory must be a canonical path without trailing separators or dot segments',
    );
  }
  const { root } = parse(normalized);
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Fixture directory root must be a real directory');
  }
  const segments = normalized.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = current === root ? `${root}${segment}` : join(current, segment);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Fixture directory path must not traverse symlinks or non-directories');
    }
  }
  const canonicalDir = realpathSync(normalized);
  if (canonicalDir !== normalized) {
    throw new Error('Fixture directory must equal its canonical real path');
  }
  return canonicalDir;
}

export function materializeReadOnlyP4Fixture(
  dir: string,
  name: P4FixtureName,
): { readonly filePath: string; readonly fixture: PinnedP4SyntheticFixture } {
  const canonicalDir = assertCanonicalRealDirectory(dir);
  const fixture = getP4SyntheticFixture(name);
  const targetPath = join(canonicalDir, fixture.fileName);
  if (dirname(targetPath) !== canonicalDir) {
    throw new Error('Materialized fixture target escaped directory');
  }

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
    const contentBytes = Buffer.from(fixture.serializedJson, 'utf8');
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
