import { createHash, timingSafeEqual } from 'node:crypto';

import {
  classifyVerificationObservation,
  type ClassifiedVerificationObservation,
  type UnavailableVerificationReason,
  type UnknownVerificationReason,
} from '../../src/domain/verification';
import { P1_REQUIRED_VIEWPORTS, getP1SyntheticFixture, type P1FixtureName } from './p1-fixtures';

export interface P1ElementWrapSample {
  readonly selector: string;
  readonly lineCount: number;
  readonly overflowsViewport: boolean;
}

export interface P1ViewportMeasurement {
  readonly viewportId: string;
  readonly widthCssPx: number;
  readonly heightCssPx: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly horizontalOverflowPx: number;
  readonly wrappedElements: readonly P1ElementWrapSample[];
}

export interface P1ScreenshotArtifact {
  readonly viewportId: string;
  readonly mimeType: 'image/png';
  readonly byteLength: number;
  readonly sha256: string;
}

export interface P1RawExecutionObservation {
  readonly trusted: boolean;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
  readonly fixtureName: P1FixtureName;
  readonly fixtureDigest: string;
  readonly coverageMode: 'css_viewport_emulation_only';
  readonly physicalDeviceClaimed: false;
  readonly viewports: readonly P1ViewportMeasurement[];
  readonly screenshots: readonly P1ScreenshotArtifact[];
}

export interface P1EvaluatedViewport {
  readonly viewportId: string;
  readonly widthCssPx: number;
  readonly passed: boolean;
  readonly horizontalOverflowPx: number;
  readonly wrappedCount: number;
  readonly screenshotSha256: string;
}

export interface P1EvidenceReport {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly fixtureName: P1FixtureName;
  readonly fixtureDigest: string;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
  readonly coverageMode: 'css_viewport_emulation_only';
  readonly physicalDeviceClaimed: false;
  readonly viewports: readonly P1EvaluatedViewport[];
  readonly evidenceDigest: string;
  readonly classification: ClassifiedVerificationObservation;
}

export const MAX_PNG_ARTIFACT_BYTES = 10 * 1024 * 1024;
// 8 (signature) + 25 (IHDR) + 12 (IDAT header/CRC minimum) + 12 (IEND)
const MIN_PNG_ARTIFACT_BYTES = 57;

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const REQUIRED_VIEWPORT_IDS = new Set(P1_REQUIRED_VIEWPORTS.map((spec) => spec.id));

const ALLOWED_OBSERVATION_KEYS = new Set([
  'trusted',
  'browserVersion',
  'browserRuntimeDigest',
  'fixtureName',
  'fixtureDigest',
  'coverageMode',
  'physicalDeviceClaimed',
  'viewports',
  'screenshots',
  // Opaque free-text field explicitly ignored per verification contract.
  'note',
]);

const ALLOWED_VIEWPORT_KEYS = new Set([
  'viewportId',
  'widthCssPx',
  'heightCssPx',
  'scrollWidth',
  'clientWidth',
  'scrollHeight',
  'clientHeight',
  'horizontalOverflowPx',
  'wrappedElements',
]);

const ALLOWED_SCREENSHOT_KEYS = new Set(['viewportId', 'mimeType', 'byteLength', 'sha256']);

const ALLOWED_WRAP_SAMPLE_KEYS = new Set(['selector', 'lineCount', 'overflowsViewport']);

const VALID_PNG_BIT_DEPTHS: Readonly<Record<number, ReadonlySet<number>>> = {
  0: new Set([1, 2, 4, 8, 16]),
  2: new Set([8, 16]),
  3: new Set([1, 2, 4, 8]),
  4: new Set([8, 16]),
  6: new Set([8, 16]),
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    const byte = bytes[i] ?? 0;
    c = (CRC32_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function isAsciiLetter(byte: number): boolean {
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
}

function hasValidPngStructure(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_SIGNATURE.length;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset < bytes.byteLength) {
    if (bytes.byteLength - offset < 12) return false;
    const length = view.getUint32(offset, false);
    if (length > bytes.byteLength - offset - 12) return false;

    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    const t0 = bytes[typeStart] ?? 0;
    const t1 = bytes[typeStart + 1] ?? 0;
    const t2 = bytes[typeStart + 2] ?? 0;
    const t3 = bytes[typeStart + 3] ?? 0;
    if (!isAsciiLetter(t0) || !isAsciiLetter(t1) || !isAsciiLetter(t2) || !isAsciiLetter(t3)) {
      return false;
    }
    const chunkType = String.fromCharCode(t0, t1, t2, t3);

    const expectedCrc = view.getUint32(dataEnd, false);
    if (crc32(bytes, typeStart, dataEnd) !== expectedCrc) {
      return false;
    }

    if (!sawIhdr) {
      if (chunkType !== 'IHDR' || length !== 13) return false;
      const width = view.getUint32(dataStart, false);
      const height = view.getUint32(dataStart + 4, false);
      const bitDepth = bytes[dataStart + 8] ?? 0;
      const colorType = bytes[dataStart + 9] ?? 255;
      const compression = bytes[dataStart + 10] ?? 255;
      const filter = bytes[dataStart + 11] ?? 255;
      const interlace = bytes[dataStart + 12] ?? 255;
      const allowedDepths = VALID_PNG_BIT_DEPTHS[colorType];
      if (
        width === 0 ||
        height === 0 ||
        !allowedDepths ||
        !allowedDepths.has(bitDepth) ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return false;
      }
      sawIhdr = true;
    } else if (chunkType === 'IHDR') {
      return false;
    } else if (chunkType === 'IDAT') {
      sawIdat = true;
    } else if (chunkType === 'IEND') {
      if (length !== 0 || !sawIdat || dataEnd + 4 !== bytes.byteLength) {
        return false;
      }
      sawIend = true;
    }

    offset = dataEnd + 4;
  }

  return sawIhdr && sawIdat && sawIend && offset === bytes.byteLength;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasUnexpectedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(record).some((key) => !allowed.has(key));
}

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value);
}

function isFixtureName(value: unknown): value is P1FixtureName {
  return value === 'fitting' || value === 'wrapping';
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function digestsEqual(a: string, b: string): boolean {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function resolveCanonicalFixtureNameByDigest(digest: string): P1FixtureName | null {
  if (!isSha256Hex(digest)) return null;
  if (digestsEqual(digest, getP1SyntheticFixture('fitting').contentDigest)) {
    return 'fitting';
  }
  if (digestsEqual(digest, getP1SyntheticFixture('wrapping').contentDigest)) {
    return 'wrapping';
  }
  return null;
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (isPlainRecord(item)) {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, normalize(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function validatePngScreenshotBytes(
  bytes: Uint8Array,
  viewportId: string,
): P1ScreenshotArtifact | null {
  if (!(bytes instanceof Uint8Array) || !isNonEmptySafeString(viewportId)) {
    return null;
  }
  if (bytes.byteLength < MIN_PNG_ARTIFACT_BYTES || bytes.byteLength > MAX_PNG_ARTIFACT_BYTES) {
    return null;
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return null;
    }
  }
  if (!hasValidPngStructure(bytes)) {
    return null;
  }
  return {
    viewportId,
    mimeType: 'image/png',
    byteLength: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function buildFailClosedReport(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly fixtureName: P1FixtureName;
  readonly fixtureDigest: string;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
  readonly reason: UnknownVerificationReason;
  readonly trusted: boolean;
}): P1EvidenceReport {
  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      fixtureName: params.fixtureName,
      fixtureDigest: params.fixtureDigest,
      browserVersion: params.browserVersion,
      browserRuntimeDigest: params.browserRuntimeDigest,
      coverageMode: 'css_viewport_emulation_only',
      physicalDeviceClaimed: false,
      viewports: [],
      reason: params.reason,
    }),
  );
  const classification = classifyVerificationObservation({
    outcome: 'unknown',
    reason: params.reason,
    trusted: params.trusted,
    evidenceDigest,
  });
  return {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    fixtureName: params.fixtureName,
    fixtureDigest: params.fixtureDigest,
    browserVersion: params.browserVersion,
    browserRuntimeDigest: params.browserRuntimeDigest,
    coverageMode: 'css_viewport_emulation_only',
    physicalDeviceClaimed: false,
    viewports: [],
    evidenceDigest,
    classification,
  };
}

type ParseWrapResult =
  | { readonly ok: true; readonly samples: readonly P1ElementWrapSample[] }
  | { readonly ok: false; readonly reason: 'missing_evidence' | 'contradictory_observation' };

function parseWrapSamples(raw: unknown): ParseWrapResult {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'contradictory_observation' };
  }
  if (raw.length === 0) {
    return { ok: false, reason: 'missing_evidence' };
  }
  const samples: P1ElementWrapSample[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || hasUnexpectedKeys(item, ALLOWED_WRAP_SAMPLE_KEYS)) {
      return { ok: false, reason: 'contradictory_observation' };
    }
    const { selector, lineCount, overflowsViewport } = item;
    if (
      !isNonEmptySafeString(selector) ||
      typeof lineCount !== 'number' ||
      !Number.isFinite(lineCount) ||
      !Number.isInteger(lineCount) ||
      lineCount < 1 ||
      typeof overflowsViewport !== 'boolean'
    ) {
      return { ok: false, reason: 'contradictory_observation' };
    }
    samples.push({ selector, lineCount, overflowsViewport });
  }
  return { ok: true, samples };
}

function parseScreenshotArtifact(raw: unknown): P1ScreenshotArtifact | null {
  if (!isPlainRecord(raw) || hasUnexpectedKeys(raw, ALLOWED_SCREENSHOT_KEYS)) return null;
  const { viewportId, mimeType, byteLength, sha256 } = raw;
  if (
    !isNonEmptySafeString(viewportId) ||
    mimeType !== 'image/png' ||
    typeof byteLength !== 'number' ||
    !Number.isInteger(byteLength) ||
    byteLength < MIN_PNG_ARTIFACT_BYTES ||
    byteLength > MAX_PNG_ARTIFACT_BYTES ||
    !isSha256Hex(sha256)
  ) {
    return null;
  }
  return { viewportId, mimeType, byteLength, sha256 };
}

export function evaluateP1Execution(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly expectedFixtureDigest: string;
  readonly expectedBrowserVersion: string;
  readonly expectedBrowserRuntimeDigest: string;
  readonly observation: unknown;
}): P1EvidenceReport {
  const canonicalFixtureName = resolveCanonicalFixtureNameByDigest(params.expectedFixtureDigest);
  const obsFixtureCandidate =
    isPlainRecord(params.observation) && isFixtureName(params.observation['fixtureName'])
      ? params.observation['fixtureName']
      : 'fitting';
  const baseMeta = {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    fixtureName: canonicalFixtureName ?? obsFixtureCandidate,
    fixtureDigest: params.expectedFixtureDigest,
    browserVersion: params.expectedBrowserVersion,
    browserRuntimeDigest: params.expectedBrowserRuntimeDigest,
  };

  if (
    !isNonEmptySafeString(params.checkId) ||
    !isNonEmptySafeString(params.profileVersion) ||
    !isSha256Hex(params.profileDigest) ||
    !isSha256Hex(params.inputsDigest) ||
    canonicalFixtureName === null ||
    !isNonEmptySafeString(params.expectedBrowserVersion) ||
    !isSha256Hex(params.expectedBrowserRuntimeDigest)
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  if (!isPlainRecord(params.observation) || params.observation['trusted'] !== true) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'untrusted_observation',
      trusted: false,
    });
  }

  const obs = params.observation;
  if (hasUnexpectedKeys(obs, ALLOWED_OBSERVATION_KEYS)) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const fixtureName = isFixtureName(obs['fixtureName']) ? obs['fixtureName'] : null;
  if (fixtureName === null || fixtureName !== canonicalFixtureName) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  if (
    obs['coverageMode'] !== 'css_viewport_emulation_only' ||
    obs['physicalDeviceClaimed'] !== false
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const rawBrowserVersion = obs['browserVersion'];
  const rawBrowserRuntimeDigest = obs['browserRuntimeDigest'];
  const rawFixtureDigest = obs['fixtureDigest'];
  if (
    !isNonEmptySafeString(rawBrowserVersion) ||
    rawBrowserVersion !== params.expectedBrowserVersion ||
    !isSha256Hex(rawBrowserRuntimeDigest) ||
    !digestsEqual(rawBrowserRuntimeDigest, params.expectedBrowserRuntimeDigest) ||
    !isSha256Hex(rawFixtureDigest) ||
    !digestsEqual(rawFixtureDigest, params.expectedFixtureDigest)
  ) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'contradictory_observation',
      trusted: true,
    });
  }

  const rawViewports = obs['viewports'];
  const rawScreenshots = obs['screenshots'];
  if (!Array.isArray(rawViewports) || !Array.isArray(rawScreenshots)) {
    return buildFailClosedReport({
      ...baseMeta,
      reason: 'missing_evidence',
      trusted: true,
    });
  }

  const viewportMap = new Map<string, Record<string, unknown>>();
  for (const entry of rawViewports) {
    if (
      !isPlainRecord(entry) ||
      hasUnexpectedKeys(entry, ALLOWED_VIEWPORT_KEYS) ||
      !isNonEmptySafeString(entry['viewportId'])
    ) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'contradictory_observation',
        trusted: true,
      });
    }
    const id = entry['viewportId'];
    if (!REQUIRED_VIEWPORT_IDS.has(id) || viewportMap.has(id)) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'contradictory_observation',
        trusted: true,
      });
    }
    viewportMap.set(id, entry);
  }

  const screenshotMap = new Map<string, P1ScreenshotArtifact>();
  for (const entry of rawScreenshots) {
    const parsed = parseScreenshotArtifact(entry);
    if (!parsed) {
      if (isPlainRecord(entry) && hasUnexpectedKeys(entry, ALLOWED_SCREENSHOT_KEYS)) {
        return buildFailClosedReport({
          ...baseMeta,
          reason: 'contradictory_observation',
          trusted: true,
        });
      }
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'missing_evidence',
        trusted: true,
      });
    }
    if (!REQUIRED_VIEWPORT_IDS.has(parsed.viewportId) || screenshotMap.has(parsed.viewportId)) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'contradictory_observation',
        trusted: true,
      });
    }
    screenshotMap.set(parsed.viewportId, parsed);
  }

  const evaluatedViewports: P1EvaluatedViewport[] = [];
  for (const spec of P1_REQUIRED_VIEWPORTS) {
    const measurement = viewportMap.get(spec.id);
    const screenshot = screenshotMap.get(spec.id);
    if (!measurement || !screenshot) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'missing_evidence',
        trusted: true,
      });
    }

    const {
      widthCssPx,
      heightCssPx,
      scrollWidth,
      clientWidth,
      scrollHeight,
      clientHeight,
      horizontalOverflowPx,
      wrappedElements,
    } = measurement;

    if (
      !isFiniteNonNegative(widthCssPx) ||
      !isFiniteNonNegative(heightCssPx) ||
      !isFiniteNonNegative(scrollWidth) ||
      !isFiniteNonNegative(clientWidth) ||
      !isFiniteNonNegative(scrollHeight) ||
      !isFiniteNonNegative(clientHeight) ||
      !isFiniteNonNegative(horizontalOverflowPx) ||
      widthCssPx !== spec.width ||
      heightCssPx !== spec.height ||
      clientWidth <= 0 ||
      clientHeight <= 0
    ) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: 'contradictory_observation',
        trusted: true,
      });
    }

    const wrapResult = parseWrapSamples(wrappedElements);
    if (!wrapResult.ok) {
      return buildFailClosedReport({
        ...baseMeta,
        reason: wrapResult.reason,
        trusted: true,
      });
    }

    const wrappedCount = wrapResult.samples.filter(
      (sample) => sample.lineCount > 1 || sample.overflowsViewport,
    ).length;
    const effectiveOverflowPx = Math.max(
      horizontalOverflowPx,
      Math.max(0, scrollWidth - clientWidth),
    );
    const passed = effectiveOverflowPx === 0 && wrappedCount === 0;

    evaluatedViewports.push({
      viewportId: spec.id,
      widthCssPx,
      passed,
      horizontalOverflowPx: effectiveOverflowPx,
      wrappedCount,
      screenshotSha256: screenshot.sha256,
    });
  }

  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      fixtureName,
      fixtureDigest: rawFixtureDigest,
      browserVersion: rawBrowserVersion,
      browserRuntimeDigest: rawBrowserRuntimeDigest,
      coverageMode: 'css_viewport_emulation_only',
      physicalDeviceClaimed: false,
      viewports: evaluatedViewports,
    }),
  );

  const anyFailed = evaluatedViewports.some((viewport) => !viewport.passed);
  const classification = classifyVerificationObservation(
    anyFailed
      ? {
          outcome: 'assertion_failure',
          reason: 'assertion_failed',
          trusted: true,
          evidenceDigest,
        }
      : {
          outcome: 'pass',
          reason: 'verified_pass',
          trusted: true,
          evidenceDigest,
        },
  );

  return {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    fixtureName,
    fixtureDigest: rawFixtureDigest,
    browserVersion: rawBrowserVersion,
    browserRuntimeDigest: rawBrowserRuntimeDigest,
    coverageMode: 'css_viewport_emulation_only',
    physicalDeviceClaimed: false,
    viewports: evaluatedViewports,
    evidenceDigest,
    classification,
  };
}

export function classifyP1LaunchFailure(params: {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly fixtureName: P1FixtureName;
  readonly fixtureDigest: string;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
  readonly reason: UnavailableVerificationReason;
}): P1EvidenceReport {
  const evidenceDigest = sha256Hex(
    canonicalJson({
      checkId: params.checkId,
      profileVersion: params.profileVersion,
      profileDigest: params.profileDigest,
      inputsDigest: params.inputsDigest,
      fixtureName: params.fixtureName,
      fixtureDigest: params.fixtureDigest,
      browserVersion: params.browserVersion,
      browserRuntimeDigest: params.browserRuntimeDigest,
      coverageMode: 'css_viewport_emulation_only',
      physicalDeviceClaimed: false,
      viewports: [],
      reason: params.reason,
    }),
  );

  const classification = classifyVerificationObservation({
    outcome: 'unavailable',
    reason: params.reason,
    trusted: true,
    evidenceDigest,
  });

  return {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    profileDigest: params.profileDigest,
    inputsDigest: params.inputsDigest,
    fixtureName: params.fixtureName,
    fixtureDigest: params.fixtureDigest,
    browserVersion: params.browserVersion,
    browserRuntimeDigest: params.browserRuntimeDigest,
    coverageMode: 'css_viewport_emulation_only',
    physicalDeviceClaimed: false,
    viewports: [],
    evidenceDigest,
    classification,
  };
}
