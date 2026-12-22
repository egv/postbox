import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type {
  VerificationCandidateIdentity,
  VerificationQaIdentity,
  VerificationStage,
  VerificationTargetIdentity,
} from './shared';

export const VERIFIED_DIFF_MAX_FILES = 10_000;

const SHA_HEX = /^[a-f0-9]{40,64}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ZERO_OID = /^0{40,64}$/;
const DIFF_TREE_RAW_META =
  /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([AMTDRC])([0-9]{1,3})?$/;
const REGULAR_MODES = new Set(['100644', '100755']);
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export type VerifiedDiffStatus = 'A' | 'M' | 'T' | 'D' | 'R' | 'C';

export interface VerifiedDiffEntry {
  readonly status: VerifiedDiffStatus;
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldOid: string;
  readonly newOid: string;
  readonly path: string;
  readonly oldPath?: string;
  readonly newPath?: string;
}

export interface TrustedActualDiff {
  readonly trusted: true;
  readonly complete: true;
  readonly target: VerificationTargetIdentity;
  readonly baseSha: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly sourceDigest?: string;
  readonly entries: readonly VerifiedDiffEntry[];
  readonly actualPaths: readonly string[];
  readonly diffDigest: string;
}

export type VerifiedDiffCheckResult =
  | { readonly ok: true; readonly diff: TrustedActualDiff }
  | {
      readonly ok: false;
      readonly code: 'DEPENDENCY_BLOCKED' | 'CONFLICT';
      readonly reason: string;
    };

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidGitSha(value: unknown): value is string {
  return typeof value === 'string' && SHA_HEX.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function decodeStrictUtf8(bytes: Buffer, label: string): string {
  let decoded: string;
  try {
    decoded = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    throw new Error(`Invalid non-UTF-8 byte sequence in Git diff-tree ${label}`);
  }
  if (!Buffer.from(decoded, 'utf8').equals(bytes)) {
    throw new Error(`Non-round-tripping UTF-8 byte sequence in Git diff-tree ${label}`);
  }
  return decoded;
}

/**
 * Validate a repo-relative source path from an immutable Git tree diff.
 * Rejects absolute paths, backslashes, NUL bytes, traversal segments, `.git`,
 * credential dirs (`.aws`, `.ssh`), and `.env*` files.
 */
export function validateTrustedSourcePath(path: string): string {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.length > 1024 ||
    isAbsolute(path) ||
    path.includes('\\') ||
    path.includes('\0') ||
    path
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '..' ||
          part === '.' ||
          part === '.git' ||
          part === '.aws' ||
          part === '.ssh' ||
          part.startsWith('.env'),
      )
  ) {
    throw new Error('Ungranted or unsafe source path in verified diff');
  }
  return path;
}

function validateDiffModes(
  status: VerifiedDiffStatus,
  oldMode: string,
  newMode: string,
  oldOid: string,
  newOid: string,
): void {
  if (status === 'A') {
    if (oldMode !== '000000' || !ZERO_OID.test(oldOid)) {
      throw new Error('Malformed addition entry in Git diff-tree');
    }
    if (!REGULAR_MODES.has(newMode) || ZERO_OID.test(newOid)) {
      throw new Error('Verified diff contains symlink, submodule, or special Git entry');
    }
    return;
  }
  if (status === 'D') {
    if (newMode !== '000000' || !ZERO_OID.test(newOid)) {
      throw new Error('Malformed deletion entry in Git diff-tree');
    }
    if (!REGULAR_MODES.has(oldMode) || ZERO_OID.test(oldOid)) {
      throw new Error('Verified diff deleted entry is not a regular file');
    }
    return;
  }
  if (
    !REGULAR_MODES.has(oldMode) ||
    !REGULAR_MODES.has(newMode) ||
    ZERO_OID.test(oldOid) ||
    ZERO_OID.test(newOid)
  ) {
    throw new Error('Verified diff contains symlink, submodule, or special Git entry');
  }
}

export function extractAllChangedPathsFromEntries(entries: readonly VerifiedDiffEntry[]): string[] {
  const unique = new Set<string>();
  for (const entry of entries) {
    if (entry.status === 'R' || entry.status === 'C') {
      if (!entry.oldPath || !entry.newPath) {
        throw new Error('Rename or copy diff entry must include both oldPath and newPath');
      }
      unique.add(validateTrustedSourcePath(entry.oldPath));
      unique.add(validateTrustedSourcePath(entry.newPath));
    } else {
      unique.add(validateTrustedSourcePath(entry.path));
    }
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Parse output of `git diff-tree -r -M -z --raw --no-ext-diff <base> <target> --`.
 * Rejects non-round-tripping UTF-8 bytes before decoding/deduplication.
 * Captures added (`A`), modified (`M`), type-changed (`T`), deleted (`D`), and
 * BOTH `oldPath` and `newPath` of renames (`R`) and copies (`C`).
 */
export function parseDiffTreeRawZ(stdout: Buffer): {
  entries: VerifiedDiffEntry[];
  actualPaths: string[];
} {
  const entries: VerifiedDiffEntry[] = [];
  let offset = 0;

  while (offset < stdout.length) {
    const metaEnd = stdout.indexOf(0, offset);
    if (metaEnd === -1) throw new Error('Malformed Git diff-tree record');
    const meta = decodeStrictUtf8(stdout.subarray(offset, metaEnd), 'metadata');
    offset = metaEnd + 1;

    const match = DIFF_TREE_RAW_META.exec(meta);
    if (!match) throw new Error('Unexpected Git diff-tree entry format');
    const [, oldMode, newMode, oldOid, newOid, rawStatus, score] = match;
    if (!oldMode || !newMode || !oldOid || !newOid || !rawStatus) {
      throw new Error('Incomplete Git diff-tree entry');
    }
    const status = rawStatus as VerifiedDiffStatus;
    validateDiffModes(status, oldMode, newMode, oldOid, newOid);

    if (status === 'R' || status === 'C') {
      if (!score) throw new Error('Malformed rename/copy score in Git diff-tree');
      const oldPathEnd = stdout.indexOf(0, offset);
      if (oldPathEnd === -1) throw new Error('Malformed Git diff-tree rename oldPath');
      const oldPath = validateTrustedSourcePath(
        decodeStrictUtf8(stdout.subarray(offset, oldPathEnd), 'rename/copy oldPath'),
      );
      offset = oldPathEnd + 1;

      const newPathEnd = stdout.indexOf(0, offset);
      if (newPathEnd === -1) throw new Error('Malformed Git diff-tree rename newPath');
      const newPath = validateTrustedSourcePath(
        decodeStrictUtf8(stdout.subarray(offset, newPathEnd), 'rename/copy newPath'),
      );
      offset = newPathEnd + 1;

      entries.push({ status, oldMode, newMode, oldOid, newOid, path: newPath, oldPath, newPath });
    } else {
      const pathEnd = stdout.indexOf(0, offset);
      if (pathEnd === -1) throw new Error('Malformed Git diff-tree path');
      const path = validateTrustedSourcePath(
        decodeStrictUtf8(stdout.subarray(offset, pathEnd), 'path'),
      );
      offset = pathEnd + 1;

      entries.push({ status, oldMode, newMode, oldOid, newOid, path });
    }

    if (entries.length > VERIFIED_DIFF_MAX_FILES) {
      throw new Error('Verified diff exceeds maximum file count');
    }
  }

  entries.sort((left, right) => {
    const leftKey = `${left.status}\0${left.oldPath ?? ''}\0${left.path}`;
    const rightKey = `${right.status}\0${right.oldPath ?? ''}\0${right.path}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });

  return {
    entries,
    actualPaths: extractAllChangedPathsFromEntries(entries),
  };
}

export function computeVerifiedDiffDigest(payload: {
  readonly target: VerificationTargetIdentity;
  readonly baseSha: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly sourceDigest?: string;
  readonly entries: readonly VerifiedDiffEntry[];
  readonly actualPaths: readonly string[];
}): string {
  return sha256(
    canonicalJson({
      target: payload.target,
      baseSha: payload.baseSha,
      commitSha: payload.commitSha,
      treeSha: payload.treeSha,
      ...(payload.sourceDigest !== undefined ? { sourceDigest: payload.sourceDigest } : {}),
      entries: payload.entries,
      actualPaths: payload.actualPaths,
    }),
  );
}

/**
 * Pure structural builder for a diff record. Does NOT confer authority or prove
 * completeness with respect to Git objects; authoritative callers MUST read Git
 * directly via `src/adapters/candidate-preservation.ts` (`resolveTrustedStageChecks`
 * rejects caller-supplied diffs).
 */
export function buildTrustedActualDiff(input: {
  readonly target: VerificationTargetIdentity;
  readonly baseSha: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly sourceDigest?: string;
  readonly entries: readonly VerifiedDiffEntry[];
}): TrustedActualDiff {
  const actualPaths = extractAllChangedPathsFromEntries(input.entries);
  const diffDigest = computeVerifiedDiffDigest({
    target: input.target,
    baseSha: input.baseSha,
    commitSha: input.commitSha,
    treeSha: input.treeSha,
    ...(input.sourceDigest !== undefined ? { sourceDigest: input.sourceDigest } : {}),
    entries: input.entries,
    actualPaths,
  });
  return {
    trusted: true,
    complete: true,
    target: input.target,
    baseSha: input.baseSha,
    commitSha: input.commitSha,
    treeSha: input.treeSha,
    ...(input.sourceDigest !== undefined ? { sourceDigest: input.sourceDigest } : {}),
    entries: input.entries,
    actualPaths,
    diffDigest,
  };
}

export function sameTargetIdentity(
  left: VerificationTargetIdentity,
  right: VerificationTargetIdentity,
): boolean {
  if (left.kind === 'candidate' && right.kind === 'candidate') {
    return (
      left.scopeId === right.scopeId &&
      left.runId === right.runId &&
      left.taskId === right.taskId &&
      left.workAttempt === right.workAttempt &&
      left.originalProducerMemberId === right.originalProducerMemberId &&
      left.originalProducerUserId === right.originalProducerUserId &&
      left.baseSha === right.baseSha &&
      left.commitSha === right.commitSha &&
      left.treeSha === right.treeSha &&
      left.sourceDigest === right.sourceDigest
    );
  }
  if (left.kind === 'integrated_qa' && right.kind === 'integrated_qa') {
    return (
      left.scopeId === right.scopeId &&
      left.runId === right.runId &&
      left.qaAttempt === right.qaAttempt &&
      left.integratedCommitSha === right.integratedCommitSha &&
      left.integratedTreeSha === right.integratedTreeSha
    );
  }
  return false;
}

export function isValidCandidateIdentity(value: unknown): value is VerificationCandidateIdentity {
  if (!isPlainRecord(value) || value.kind !== 'candidate') return false;
  return (
    isNonEmptyString(value.scopeId) &&
    isNonEmptyString(value.runId) &&
    isNonEmptyString(value.taskId) &&
    typeof value.workAttempt === 'number' &&
    Number.isSafeInteger(value.workAttempt) &&
    value.workAttempt >= 0 &&
    isNonEmptyString(value.originalProducerMemberId) &&
    isNonEmptyString(value.originalProducerUserId) &&
    isValidGitSha(value.baseSha) &&
    isValidGitSha(value.commitSha) &&
    isValidGitSha(value.treeSha) &&
    typeof value.sourceDigest === 'string' &&
    SHA256_HEX.test(value.sourceDigest)
  );
}

export function isValidQaIdentity(value: unknown): value is VerificationQaIdentity {
  if (!isPlainRecord(value) || value.kind !== 'integrated_qa') return false;
  return (
    isNonEmptyString(value.scopeId) &&
    isNonEmptyString(value.runId) &&
    typeof value.qaAttempt === 'number' &&
    Number.isSafeInteger(value.qaAttempt) &&
    value.qaAttempt >= 0 &&
    isValidGitSha(value.integratedCommitSha) &&
    isValidGitSha(value.integratedTreeSha)
  );
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function isValidVerifiedDiffEntry(value: unknown): value is VerifiedDiffEntry {
  if (!isPlainRecord(value)) return false;
  const status = value.status;
  if (
    status !== 'A' &&
    status !== 'M' &&
    status !== 'T' &&
    status !== 'D' &&
    status !== 'R' &&
    status !== 'C'
  ) {
    return false;
  }
  if (
    typeof value.oldMode !== 'string' ||
    typeof value.newMode !== 'string' ||
    !isValidGitSha(value.oldOid) ||
    !isValidGitSha(value.newOid) ||
    typeof value.path !== 'string'
  ) {
    return false;
  }
  try {
    validateDiffModes(status, value.oldMode, value.newMode, value.oldOid, value.newOid);
    validateTrustedSourcePath(value.path);
    if (status === 'R' || status === 'C') {
      if (typeof value.oldPath !== 'string' || typeof value.newPath !== 'string') return false;
      validateTrustedSourcePath(value.oldPath);
      validateTrustedSourcePath(value.newPath);
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Pure structural validator for a diff record against expected stage and target
 * coordinates. Does NOT prove the record originated from an authoritative Git
 * read or is complete with respect to repository objects.
 */
export function validateActualDiffStructureForTarget(
  rawDiff: unknown,
  stage: VerificationStage,
  rawExpectedTarget: unknown,
): VerifiedDiffCheckResult {
  if (!isPlainRecord(rawDiff) || rawDiff.trusted !== true) {
    return {
      ok: false,
      code: 'DEPENDENCY_BLOCKED',
      reason: 'trusted complete actual diff is required',
    };
  }
  if (rawDiff.complete !== true) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: 'partial actual diff cannot satisfy stage policy verification',
    };
  }

  let expectedTarget: VerificationTargetIdentity;
  if (stage === 'work' || stage === 'review') {
    if (!isValidCandidateIdentity(rawExpectedTarget)) {
      return {
        ok: false,
        code: 'CONFLICT',
        reason: 'invalid candidate target identity for stage policy verification',
      };
    }
    if (!isValidCandidateIdentity(rawDiff.target)) {
      return {
        ok: false,
        code: 'CONFLICT',
        reason: 'diff target must be a valid candidate identity',
      };
    }
    expectedTarget = rawExpectedTarget;
  } else {
    if (!isValidQaIdentity(rawExpectedTarget)) {
      return {
        ok: false,
        code: 'CONFLICT',
        reason: 'invalid integrated QA target identity for stage policy verification',
      };
    }
    if (!isValidQaIdentity(rawDiff.target)) {
      return {
        ok: false,
        code: 'CONFLICT',
        reason: 'diff target must be a valid integrated QA identity',
      };
    }
    expectedTarget = rawExpectedTarget;
  }

  const diffTarget = rawDiff.target as VerificationTargetIdentity;
  if (!sameTargetIdentity(diffTarget, expectedTarget)) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: 'actual diff target coordinates do not match expected target',
    };
  }

  if (
    !isValidGitSha(rawDiff.baseSha) ||
    !isValidGitSha(rawDiff.commitSha) ||
    !isValidGitSha(rawDiff.treeSha)
  ) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: 'actual diff Git coordinates are invalid',
    };
  }

  if (expectedTarget.kind === 'candidate') {
    if (
      rawDiff.baseSha !== expectedTarget.baseSha ||
      rawDiff.commitSha !== expectedTarget.commitSha ||
      rawDiff.treeSha !== expectedTarget.treeSha ||
      rawDiff.sourceDigest !== expectedTarget.sourceDigest
    ) {
      return {
        ok: false,
        code: 'CONFLICT',
        reason: 'actual diff candidate coordinates do not match expected identity',
      };
    }
  } else if (
    rawDiff.commitSha !== expectedTarget.integratedCommitSha ||
    rawDiff.treeSha !== expectedTarget.integratedTreeSha
  ) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: 'actual diff QA integration coordinates do not match expected identity',
    };
  }

  if (
    !Array.isArray(rawDiff.entries) ||
    rawDiff.entries.length > VERIFIED_DIFF_MAX_FILES ||
    !rawDiff.entries.every(isValidVerifiedDiffEntry)
  ) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: 'actual diff entries are malformed or contain disallowed paths',
    };
  }

  if (
    !Array.isArray(rawDiff.actualPaths) ||
    !rawDiff.actualPaths.every((item): item is string => typeof item === 'string')
  ) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: 'actual diff path list is malformed',
    };
  }

  const entries = rawDiff.entries as VerifiedDiffEntry[];
  let expectedPaths: string[];
  try {
    expectedPaths = extractAllChangedPathsFromEntries(entries);
    rawDiff.actualPaths.forEach(validateTrustedSourcePath);
  } catch (error) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: error instanceof Error ? error.message : 'invalid path in actual diff',
    };
  }

  const suppliedPathsSorted = [...rawDiff.actualPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!sameStringArray(suppliedPathsSorted, expectedPaths)) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: 'actual diff path list is partial or inconsistent with diff entries',
    };
  }

  if (typeof rawDiff.diffDigest !== 'string' || !SHA256_HEX.test(rawDiff.diffDigest)) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: 'actual diff digest is missing or invalid',
    };
  }

  const sourceDigest =
    rawDiff.sourceDigest === undefined
      ? undefined
      : typeof rawDiff.sourceDigest === 'string'
        ? rawDiff.sourceDigest
        : undefined;
  const expectedDigest = computeVerifiedDiffDigest({
    target: diffTarget,
    baseSha: rawDiff.baseSha,
    commitSha: rawDiff.commitSha,
    treeSha: rawDiff.treeSha,
    ...(sourceDigest !== undefined ? { sourceDigest } : {}),
    entries,
    actualPaths: rawDiff.actualPaths,
  });
  if (rawDiff.diffDigest !== expectedDigest) {
    return {
      ok: false,
      code: 'CONFLICT',
      reason: 'actual diff digest mismatch',
    };
  }

  return {
    ok: true,
    diff: {
      trusted: true,
      complete: true,
      target: diffTarget,
      baseSha: rawDiff.baseSha,
      commitSha: rawDiff.commitSha,
      treeSha: rawDiff.treeSha,
      ...(sourceDigest !== undefined ? { sourceDigest } : {}),
      entries,
      actualPaths: expectedPaths,
      diffDigest: rawDiff.diffDigest,
    },
  };
}
