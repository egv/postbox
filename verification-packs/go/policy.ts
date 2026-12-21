import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  computeInputsDigest,
  computeProfileDigest,
  validateApprovedProfileManifest,
  type ApprovedProfileManifest,
  type NormalizedProfileInputValue,
} from '../../src/adapters/verification-profiles';
import { sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { PostboxError } from '../../src/domain/errors';
import { normalizeRepoPath } from '../../src/domain/placement-rules';
import type { VerificationCheckResult } from '../../src/domain/shared';
import {
  aggregateVerificationObservations,
  classifyVerificationObservation,
} from '../../src/domain/verification';
import type {
  GoCachePolicyConfig,
  GoCaseCounts,
  GoEvidencePayload,
  GoModuleDigestInputs,
  GoModuleDigests,
  GoModuleWorkspaceConfig,
  GoProfileManifestParams,
  GoToolExitStatus,
  GoToolchainConfig,
  GoVerificationObservationInput,
  GoVerificationResultBundle,
  ResolveGoModuleRootOptions,
  ResolvedGoModuleWorkspace,
  ValidatedGoCachePolicy,
} from './types';

export const APPROVED_GO_EXTRA_FLAGS: ReadonlySet<string> = new Set([
  '-trimpath',
  '-mod=readonly',
  '-race',
  '-short',
  '-v',
  '-json',
  '-count=1',
  '-p=1',
  '-p=2',
  '-buildvcs=false',
]);

const FORBIDDEN_MANIFEST_FIELDS: ReadonlySet<string> = new Set([
  'command',
  'commands',
  'argv',
  'args',
  'script',
  'shell',
  'exec',
  'install',
  'autoInstall',
  'download',
  'env',
  'cwd',
  'bin',
  'entrypoint',
  'hook',
  'hooks',
]);

const ALLOWED_MANIFEST_PARAM_KEYS: ReadonlySet<string> = new Set([
  'checkId',
  'profileVersion',
  'requiredCapabilities',
  'resourceBounds',
  'network',
  'sandboxBoundary',
  'expectedEvidence',
  'probeRef',
  'executorRef',
  'moduleConfig',
  'toolchain',
  'moduleDigests',
  'selectedPackages',
  'selectedCases',
  'fixtureVersions',
  'extraInputs',
]);

const RESERVED_INPUT_KEYS: ReadonlySet<string> = new Set([
  'moduleRoot',
  'workspaceMode',
  'workspaceFile',
  'toolchain',
  'gotoolchain',
  'moduleDigests',
  'selectedPackages',
  'selectedCases',
  'fixtureVersions',
]);

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const PLATFORM_TOKEN_PATTERN = /^[a-z0-9_]+$/;
const BUILD_TAG_PATTERN = /^[A-Za-z0-9_.-]+$/;
const GO_PACKAGE_SELECTOR_PATTERN =
  /^(?:\.(?:\/[A-Za-z0-9._-]+)*(?:\/\.\.\.)?|[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*(?:\/\.\.\.)?)$/;
const MAX_ARRAY_ITEMS = 256;
const MAX_TOKEN_LENGTH = 128;

function invalid(message: string): PostboxError {
  return new PostboxError('INVALID_BODY', message);
}

function forbidden(message: string): PostboxError {
  return new PostboxError('FORBIDDEN', message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value);
}

function digestsEqual(a: string, b: string): boolean {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function isSafeToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_TOKEN_LENGTH &&
    SAFE_TOKEN_PATTERN.test(value)
  );
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (isPlainObject(item)) {
      const sorted: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(item).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        if (entry !== undefined) {
          sorted[key] = normalize(entry);
        }
      }
      return sorted;
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function assertNoUnsafeKeys(obj: Record<string, unknown>, label: string): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) {
      throw invalid(`${label} contains an unsafe key`);
    }
  }
}

function validateStrictRepoRelativePath(
  rawPath: unknown,
  label: string,
  allowRootDot: boolean,
): string {
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || CONTROL_CHARS.test(rawPath)) {
    throw invalid(`${label} must be a non-empty control-free relative path`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || WINDOWS_DRIVE_PREFIX.test(trimmed)) {
    throw invalid(`${label} must be a repo-relative path`);
  }
  const rawSegments = trimmed.replace(/\\/g, '/').split('/');
  if (rawSegments.some((segment) => segment === '..')) {
    throw invalid(`${label} must not contain parent traversal segments`);
  }
  const normalized = normalizeRepoPath(trimmed);
  if (normalized === '') {
    if (allowRootDot && rawSegments.every((segment) => segment === '' || segment === '.')) {
      return '.';
    }
    throw invalid(`${label} must resolve to a valid repo-relative path`);
  }
  return normalized;
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertNoSymlinkSegments(
  canonicalRepoRoot: string,
  relPath: string,
  expectedKind: 'directory' | 'file',
): void {
  const segments = relPath === '.' ? [] : relPath.split('/');
  let current = canonicalRepoRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    current = join(current, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch {
      throw forbidden('approved Go path is missing or inaccessible');
    }
    if (stat.isSymbolicLink()) {
      throw forbidden('approved Go path must not traverse symlinks');
    }
    const isLast = index === segments.length - 1;
    if (!isLast && !stat.isDirectory()) {
      throw forbidden('approved Go path parent is not a directory');
    }
    if (isLast && expectedKind === 'directory' && !stat.isDirectory()) {
      throw forbidden('approved Go module root is not a directory');
    }
    if (isLast && expectedKind === 'file' && !stat.isFile()) {
      throw forbidden('approved Go workspace file is not a regular file');
    }
  }
  let resolved: string;
  try {
    resolved = realpathSync(current);
  } catch {
    throw forbidden('approved Go path cannot be canonicalized');
  }
  if (!isPathInside(canonicalRepoRoot, resolved)) {
    throw forbidden('approved Go path escapes repository root');
  }
}

function assertOptionalRegularFileIfPresent(
  canonicalRepoRoot: string,
  relPath: string,
  label: string,
): void {
  const segments = relPath.split('/');
  let current = canonicalRepoRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const isLast = index === segments.length - 1;
    current = join(current, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch (err) {
      if (isLast && isErrno(err) && err.code === 'ENOENT') {
        return;
      }
      throw forbidden(`approved Go optional file ${label} is inaccessible`);
    }
    if (stat.isSymbolicLink()) {
      throw forbidden(`approved Go optional file ${label} must not traverse symlinks`);
    }
    if (!isLast && !stat.isDirectory()) {
      throw forbidden(`approved Go optional file ${label} parent is not a directory`);
    }
    if (isLast && !stat.isFile()) {
      throw forbidden(`approved Go optional file ${label} must be a regular file`);
    }
  }
  let resolved: string;
  try {
    resolved = realpathSync(current);
  } catch {
    throw forbidden(`approved Go optional file ${label} cannot be canonicalized`);
  }
  if (!isPathInside(canonicalRepoRoot, resolved)) {
    throw forbidden(`approved Go optional file ${label} escapes repository root`);
  }
}

function prefixRepoPath(moduleRoot: string, fileName: string): string {
  return moduleRoot === '.' ? fileName : `${moduleRoot}/${fileName}`;
}

/**
 * Strictly validate a Go module root and optional workspace file against explicit
 * allowlists. Rejects traversal, absolute/drive paths, unapproved nested `go.mod`
 * directories, and symlinks/escapes when `options.repoRoot` is supplied.
 */
export function resolveApprovedGoModuleRoot(
  config: GoModuleWorkspaceConfig,
  options: ResolveGoModuleRootOptions = {},
): ResolvedGoModuleWorkspace {
  if (!isPlainObject(config)) {
    throw invalid('Go module config must be a mapping');
  }
  assertNoUnsafeKeys(config, 'Go module config');

  if (!Array.isArray(config.approvedModuleRoots) || config.approvedModuleRoots.length === 0) {
    throw invalid('approvedModuleRoots must be a non-empty array');
  }
  const approvedRoots = new Set<string>();
  for (const rawRoot of config.approvedModuleRoots) {
    approvedRoots.add(validateStrictRepoRelativePath(rawRoot, 'approvedModuleRoots entry', true));
  }

  const moduleRoot = validateStrictRepoRelativePath(config.moduleRoot, 'moduleRoot', true);
  if (!approvedRoots.has(moduleRoot)) {
    throw forbidden('moduleRoot is not in approvedModuleRoots');
  }

  const workspaceMode = config.workspaceMode;
  if (workspaceMode !== 'off' && workspaceMode !== 'approved_file') {
    throw invalid('workspaceMode must be off or approved_file');
  }

  let workspaceFile: string | undefined;
  if (workspaceMode === 'off') {
    if (config.workspaceFile !== undefined) {
      throw invalid('workspaceFile must be omitted when workspaceMode is off');
    }
  } else {
    if (config.workspaceFile === undefined) {
      throw invalid('workspaceFile is required when workspaceMode is approved_file');
    }
    workspaceFile = validateStrictRepoRelativePath(config.workspaceFile, 'workspaceFile', false);
    if (
      !Array.isArray(config.approvedWorkspaceFiles) ||
      config.approvedWorkspaceFiles.length === 0
    ) {
      throw forbidden('approvedWorkspaceFiles must explicitly authorize workspaceFile');
    }
    const approvedWorkspaces = new Set<string>();
    for (const rawWorkspace of config.approvedWorkspaceFiles) {
      approvedWorkspaces.add(
        validateStrictRepoRelativePath(rawWorkspace, 'approvedWorkspaceFiles entry', false),
      );
    }
    if (!approvedWorkspaces.has(workspaceFile)) {
      throw forbidden('workspaceFile is not in approvedWorkspaceFiles');
    }
  }

  if (options.repoRoot !== undefined) {
    if (
      typeof options.repoRoot !== 'string' ||
      !isAbsolute(options.repoRoot) ||
      CONTROL_CHARS.test(options.repoRoot)
    ) {
      throw invalid('repoRoot must be a valid absolute path');
    }
    let canonicalRepoRoot: string;
    try {
      const repoStat = lstatSync(options.repoRoot);
      if (repoStat.isSymbolicLink() || !repoStat.isDirectory()) {
        throw forbidden('repoRoot must be a real directory');
      }
      canonicalRepoRoot = realpathSync(options.repoRoot);
    } catch (err) {
      if (err instanceof PostboxError) throw err;
      throw forbidden('repoRoot is inaccessible');
    }
    assertNoSymlinkSegments(canonicalRepoRoot, moduleRoot, 'directory');
    assertNoSymlinkSegments(canonicalRepoRoot, prefixRepoPath(moduleRoot, 'go.mod'), 'file');
    assertOptionalRegularFileIfPresent(
      canonicalRepoRoot,
      prefixRepoPath(moduleRoot, 'go.sum'),
      'go.sum',
    );
    if (workspaceFile !== undefined) {
      assertNoSymlinkSegments(canonicalRepoRoot, workspaceFile, 'file');
      assertOptionalRegularFileIfPresent(canonicalRepoRoot, `${workspaceFile}.sum`, 'go.work.sum');
    }
  }

  const resolved: ResolvedGoModuleWorkspace = {
    moduleRoot,
    workspaceMode,
    goModPath: prefixRepoPath(moduleRoot, 'go.mod'),
    goSumPath: prefixRepoPath(moduleRoot, 'go.sum'),
    ...(workspaceFile !== undefined
      ? {
          workspaceFile,
          goWorkSumPath: `${workspaceFile}.sum`,
        }
      : {}),
  };
  return resolved;
}

function validateAbsolutePathList(raw: unknown, label: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw forbidden(`${label} must be a non-empty array of absolute paths`);
  }
  const normalized: string[] = [];
  for (const entry of raw) {
    if (
      typeof entry !== 'string' ||
      entry.trim() === '' ||
      !isAbsolute(entry) ||
      CONTROL_CHARS.test(entry)
    ) {
      throw invalid(`${label} entries must be valid absolute paths`);
    }
    if (entry.replace(/\\/g, '/').split('/').includes('..')) {
      throw invalid(`${label} entries must not contain parent traversal segments`);
    }
    normalized.push(resolve(entry));
  }
  return normalized;
}

function assertRealDirectoryNoSymlinkParents(absPath: string, label: string): string {
  const lexical = resolve(absPath);
  const parts = lexical.split(sep).filter((part) => part.length > 0);
  let current: string = sep;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch {
      throw forbidden(`${label} is missing or inaccessible`);
    }
    if (stat.isSymbolicLink()) {
      throw forbidden(`${label} must not traverse symlinks`);
    }
    if (!stat.isDirectory()) {
      throw forbidden(`${label} must be a real directory`);
    }
  }
  try {
    return realpathSync(lexical);
  } catch {
    throw forbidden(`${label} cannot be canonicalized`);
  }
}

function resolveCanonicalForExclusion(absPath: string, label: string): string {
  const lexical = resolve(absPath);
  try {
    lstatSync(lexical);
  } catch (err) {
    if (isErrno(err) && err.code === 'ENOENT') {
      return lexical;
    }
    throw forbidden(`${label} entry is inaccessible`);
  }
  try {
    return realpathSync(lexical);
  } catch {
    throw forbidden(`${label} entry cannot be canonicalized`);
  }
}

/**
 * Enforce Go build cache policy:
 * - `trusted_shared_unset`: `GOCACHE` must remain unset, no custom/per-run dir, trusted boundary only.
 * - `isolated_verifier_persistent`: requires explicit affirmative allowlist authorization,
 *   required boundary exclusions (checkout, scratch, host cache roots), an existing real
 *   canonicalizable directory with no symlinked parents, and never silently substitutes.
 */
export function validateGoCachePolicy(config: GoCachePolicyConfig): ValidatedGoCachePolicy {
  if (!isPlainObject(config)) {
    throw invalid('Go cache policy must be a mapping');
  }
  assertNoUnsafeKeys(config, 'Go cache policy');

  if (config.mode === 'trusted_shared_unset') {
    if (config.untrustedBoundary === true) {
      throw forbidden('trusted shared host cache is forbidden in untrusted boundaries');
    }
    if (config.goCacheEnv !== undefined) {
      throw invalid('GOCACHE must remain unset in trusted_shared_unset mode');
    }
    if (config.verifierCacheDir !== undefined) {
      throw invalid('verifierCacheDir must be omitted in trusted_shared_unset mode');
    }
    return {
      mode: 'trusted_shared_unset',
      goCacheEnv: undefined,
      isSharedTrusted: true,
    };
  }

  if (config.mode !== 'isolated_verifier_persistent') {
    throw invalid('unsupported Go cache policy mode');
  }

  const rawDir = config.verifierCacheDir;
  if (
    typeof rawDir !== 'string' ||
    rawDir.trim() === '' ||
    CONTROL_CHARS.test(rawDir) ||
    !isAbsolute(rawDir)
  ) {
    throw invalid('isolated_verifier_persistent requires an absolute verifierCacheDir');
  }
  if (rawDir.replace(/\\/g, '/').split('/').includes('..')) {
    throw invalid('verifierCacheDir must not contain parent traversal segments');
  }

  const checkoutRoots = validateAbsolutePathList(config.checkoutRoots, 'checkoutRoots');
  const scratchRoots = validateAbsolutePathList(config.scratchRoots, 'scratchRoots');
  const hostCacheRoots = validateAbsolutePathList(config.hostCacheRoots, 'hostCacheRoots');
  const approvedRawDirs = validateAbsolutePathList(
    config.approvedVerifierCacheDirs,
    'approvedVerifierCacheDirs',
  );

  const lexicalDir = resolve(rawDir);
  const canonicalDir = assertRealDirectoryNoSymlinkParents(lexicalDir, 'verifierCacheDir');

  if (config.goCacheEnv !== undefined) {
    if (
      typeof config.goCacheEnv !== 'string' ||
      CONTROL_CHARS.test(config.goCacheEnv) ||
      !isAbsolute(config.goCacheEnv) ||
      resolve(config.goCacheEnv) !== lexicalDir
    ) {
      throw forbidden('goCacheEnv must match verifierCacheDir in isolated mode');
    }
    const canonicalEnv = assertRealDirectoryNoSymlinkParents(config.goCacheEnv, 'goCacheEnv');
    if (canonicalEnv !== canonicalDir) {
      throw forbidden('goCacheEnv must resolve to verifierCacheDir in isolated mode');
    }
  }

  const approvedCanonical = new Set<string>();
  for (const approvedEntry of approvedRawDirs) {
    approvedCanonical.add(
      assertRealDirectoryNoSymlinkParents(approvedEntry, 'approvedVerifierCacheDirs entry'),
    );
  }
  if (!approvedCanonical.has(canonicalDir)) {
    throw forbidden('verifierCacheDir is not authorized by approvedVerifierCacheDirs');
  }

  const forbiddenPairs: readonly [string, readonly string[]][] = [
    ['checkoutRoots', checkoutRoots],
    ['scratchRoots', scratchRoots],
    ['hostCacheRoots', hostCacheRoots],
  ];
  for (const [label, roots] of forbiddenPairs) {
    for (const root of roots) {
      const canonicalRoot = resolveCanonicalForExclusion(root, label);
      if (isPathInside(root, lexicalDir) || isPathInside(canonicalRoot, canonicalDir)) {
        throw forbidden(
          'verifierCacheDir must reside outside checkout, scratch, and host cache roots',
        );
      }
    }
  }

  return {
    mode: 'isolated_verifier_persistent',
    goCacheEnv: canonicalDir,
    verifierCacheDir: canonicalDir,
    isSharedTrusted: false,
  };
}

function validateBuildTags(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length > MAX_ARRAY_ITEMS) {
    throw invalid('buildTags must be a bounded array');
  }
  const tags = new Set<string>();
  for (const tag of raw) {
    if (
      typeof tag !== 'string' ||
      tag.length < 1 ||
      tag.length > 64 ||
      !BUILD_TAG_PATTERN.test(tag)
    ) {
      throw invalid('buildTags contains an invalid build tag');
    }
    tags.add(tag);
  }
  return [...tags].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function validateExtraFlags(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length > MAX_ARRAY_ITEMS) {
    throw invalid('extraFlags must be a bounded array');
  }
  const flags: string[] = [];
  for (const flag of raw) {
    if (typeof flag !== 'string' || !APPROVED_GO_EXTRA_FLAGS.has(flag)) {
      throw invalid('extraFlags contains a disallowed Go flag');
    }
    if (!flags.includes(flag)) flags.push(flag);
  }
  return flags;
}

function validateGoPackageList(raw: unknown, label: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length > MAX_ARRAY_ITEMS) {
    throw invalid(`${label} must be a bounded array`);
  }
  const values = new Set<string>();
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > 256 ||
      CONTROL_CHARS.test(item) ||
      item.startsWith('-') ||
      !GO_PACKAGE_SELECTOR_PATTERN.test(item)
    ) {
      throw invalid(`${label} contains an invalid Go package selector`);
    }
    const segments = item.split('/');
    for (let index = 0; index < segments.length; index += 1) {
      const seg = segments[index]!;
      if (seg === '' || seg === '..' || (seg === '.' && index > 0)) {
        throw invalid(`${label} contains an invalid Go package selector`);
      }
    }
    values.add(item);
  }
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function validateSafeStringList(raw: unknown, label: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length > MAX_ARRAY_ITEMS) {
    throw invalid(`${label} must be a bounded array`);
  }
  const values = new Set<string>();
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      item.trim() === '' ||
      item.length > 256 ||
      CONTROL_CHARS.test(item)
    ) {
      throw invalid(`${label} contains an invalid entry`);
    }
    values.add(item);
  }
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function validateFixtureVersions(raw: unknown): Readonly<Record<string, string>> {
  if (!isPlainObject(raw)) {
    throw invalid('fixtureVersions must be a mapping');
  }
  assertNoUnsafeKeys(raw, 'fixtureVersions');
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!isSafeToken(key) || !isSafeToken(value)) {
      throw invalid('fixtureVersions entries must be safe tokens');
    }
    out[key] = value;
  }
  return out;
}

function validateToolchainConfig(raw: GoToolchainConfig): {
  readonly goVersion: string;
  readonly goos: string;
  readonly goarch: string;
  readonly cgoRequired: boolean;
  readonly buildTags: readonly string[];
  readonly extraFlags: readonly string[];
  readonly cachePolicy: ValidatedGoCachePolicy;
} {
  if (!isPlainObject(raw)) {
    throw invalid('toolchain config must be a mapping');
  }
  assertNoUnsafeKeys(raw, 'toolchain config');
  if (!isSafeToken(raw.goVersion)) {
    throw invalid('toolchain.goVersion must be a valid version token');
  }
  if (typeof raw.goos !== 'string' || !PLATFORM_TOKEN_PATTERN.test(raw.goos)) {
    throw invalid('toolchain.goos must be a valid platform token');
  }
  if (typeof raw.goarch !== 'string' || !PLATFORM_TOKEN_PATTERN.test(raw.goarch)) {
    throw invalid('toolchain.goarch must be a valid architecture token');
  }
  if (typeof raw.cgoRequired !== 'boolean') {
    throw invalid('toolchain.cgoRequired must be a boolean');
  }
  return {
    goVersion: raw.goVersion,
    goos: raw.goos,
    goarch: raw.goarch,
    cgoRequired: raw.cgoRequired,
    buildTags: validateBuildTags(raw.buildTags),
    extraFlags: validateExtraFlags(raw.extraFlags),
    cachePolicy: validateGoCachePolicy(raw.cachePolicy),
  };
}

function computeCombinedModuleDigest(components: {
  readonly goModDigest: string;
  readonly goSumDigest?: string;
  readonly goWorkDigest?: string;
  readonly goWorkSumDigest?: string;
  readonly preparedDepsDigest?: string;
}): string {
  const combinedPayload = {
    goModDigest: components.goModDigest,
    ...(components.goSumDigest !== undefined ? { goSumDigest: components.goSumDigest } : {}),
    ...(components.goWorkDigest !== undefined ? { goWorkDigest: components.goWorkDigest } : {}),
    ...(components.goWorkSumDigest !== undefined
      ? { goWorkSumDigest: components.goWorkSumDigest }
      : {}),
    ...(components.preparedDepsDigest !== undefined
      ? { preparedDepsDigest: components.preparedDepsDigest }
      : {}),
  };
  return sha256Hex(canonicalJson(combinedPayload));
}

function validateModuleDigests(raw: unknown): GoModuleDigests {
  if (!isPlainObject(raw)) {
    throw invalid('moduleDigests must be a mapping');
  }
  assertNoUnsafeKeys(raw, 'moduleDigests');
  if (!isSha256Hex(raw.goModDigest) || !isSha256Hex(raw.combinedDigest)) {
    throw invalid('moduleDigests requires valid SHA-256 goModDigest and combinedDigest');
  }
  const optionalKeys = [
    'goSumDigest',
    'goWorkDigest',
    'goWorkSumDigest',
    'preparedDepsDigest',
  ] as const;
  const out: {
    goModDigest: string;
    goSumDigest?: string;
    goWorkDigest?: string;
    goWorkSumDigest?: string;
    preparedDepsDigest?: string;
    combinedDigest: string;
  } = {
    goModDigest: raw.goModDigest,
    combinedDigest: raw.combinedDigest,
  };
  for (const key of optionalKeys) {
    const val = raw[key];
    if (val !== undefined) {
      if (!isSha256Hex(val)) {
        throw invalid(`moduleDigests.${key} must be a 64-character lowercase hex SHA-256 digest`);
      }
      out[key] = val;
    }
  }
  const expectedCombined = computeCombinedModuleDigest(out);
  if (!digestsEqual(out.combinedDigest, expectedCombined)) {
    throw invalid('moduleDigests.combinedDigest does not match component digests');
  }
  return out;
}

function assertValueHasNoForbiddenKeys(value: unknown, depth = 0): void {
  if (depth > 8) throw invalid('extraInputs exceeds maximum nesting depth');
  if (Array.isArray(value)) {
    for (const item of value) {
      assertValueHasNoForbiddenKeys(item, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    assertNoUnsafeKeys(value, 'extraInputs');
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_MANIFEST_FIELDS.has(key)) {
        throw invalid(`forbidden arbitrary command or auto-install field in extraInputs: ${key}`);
      }
      assertValueHasNoForbiddenKeys(entry, depth + 1);
    }
  }
}

/**
 * Compute deterministic SHA-256 digests over `go.mod`, optional `go.sum`,
 * optional `go.work`/`go.work.sum`, and optional prepared dependency metadata.
 */
export function computeGoModuleDigests(input: GoModuleDigestInputs): GoModuleDigests {
  if (!isPlainObject(input)) {
    throw invalid('Go module digest input must be a mapping');
  }
  assertNoUnsafeKeys(input, 'Go module digest input');
  if (typeof input.goMod !== 'string') {
    throw invalid('goMod content must be a string');
  }
  const goModDigest = sha256Hex(input.goMod);
  let goSumDigest: string | undefined;
  let goWorkDigest: string | undefined;
  let goWorkSumDigest: string | undefined;
  let preparedDepsDigest: string | undefined;

  if (input.goSum !== undefined) {
    if (typeof input.goSum !== 'string') throw invalid('goSum content must be a string');
    goSumDigest = sha256Hex(input.goSum);
  }
  if (input.goWork !== undefined) {
    if (typeof input.goWork !== 'string') throw invalid('goWork content must be a string');
    goWorkDigest = sha256Hex(input.goWork);
  }
  if (input.goWorkSum !== undefined) {
    if (typeof input.goWorkSum !== 'string') throw invalid('goWorkSum content must be a string');
    goWorkSumDigest = sha256Hex(input.goWorkSum);
  }
  if (input.preparedDepsMetadata !== undefined) {
    if (!isPlainObject(input.preparedDepsMetadata)) {
      throw invalid('preparedDepsMetadata must be a mapping');
    }
    assertNoUnsafeKeys(input.preparedDepsMetadata, 'preparedDepsMetadata');
    preparedDepsDigest = sha256Hex(canonicalJson(input.preparedDepsMetadata));
  }

  const components = {
    goModDigest,
    ...(goSumDigest !== undefined ? { goSumDigest } : {}),
    ...(goWorkDigest !== undefined ? { goWorkDigest } : {}),
    ...(goWorkSumDigest !== undefined ? { goWorkSumDigest } : {}),
    ...(preparedDepsDigest !== undefined ? { preparedDepsDigest } : {}),
  };

  return {
    ...components,
    combinedDigest: computeCombinedModuleDigest(components),
  };
}

/**
 * Build and validate a pinned `ApprovedProfileManifest` for a Go verification
 * profile using `#79` digest and isolation invariants. Rejects arbitrary
 * command/argv/script/auto-install fields and unapproved flags.
 */
export function buildGoProfileManifest(params: GoProfileManifestParams): ApprovedProfileManifest {
  if (!isPlainObject(params)) {
    throw invalid('Go profile manifest params must be a mapping');
  }
  assertNoUnsafeKeys(params, 'Go profile manifest params');
  for (const key of Object.keys(params)) {
    if (FORBIDDEN_MANIFEST_FIELDS.has(key)) {
      throw invalid(`forbidden arbitrary command or auto-install field: ${key}`);
    }
    if (!ALLOWED_MANIFEST_PARAM_KEYS.has(key)) {
      throw invalid(`unknown field in Go profile manifest params: ${key}`);
    }
  }

  const moduleWorkspace = resolveApprovedGoModuleRoot(params.moduleConfig);
  const toolchain = validateToolchainConfig(params.toolchain);

  const inputs: Record<string, NormalizedProfileInputValue> = {
    moduleRoot: moduleWorkspace.moduleRoot,
    workspaceMode: moduleWorkspace.workspaceMode,
    ...(moduleWorkspace.workspaceFile !== undefined
      ? { workspaceFile: moduleWorkspace.workspaceFile }
      : {}),
    gotoolchain: 'local',
    toolchain: {
      goVersion: toolchain.goVersion,
      goos: toolchain.goos,
      goarch: toolchain.goarch,
      cgoRequired: toolchain.cgoRequired,
      buildTags: [...toolchain.buildTags],
      extraFlags: [...toolchain.extraFlags],
      cacheMode: toolchain.cachePolicy.mode,
      ...(toolchain.cachePolicy.verifierCacheDir !== undefined
        ? { verifierCacheDir: toolchain.cachePolicy.verifierCacheDir }
        : {}),
    },
  };

  if (params.moduleDigests !== undefined) {
    const digests = validateModuleDigests(params.moduleDigests);
    inputs.moduleDigests = {
      goModDigest: digests.goModDigest,
      combinedDigest: digests.combinedDigest,
      ...(digests.goSumDigest !== undefined ? { goSumDigest: digests.goSumDigest } : {}),
      ...(digests.goWorkDigest !== undefined ? { goWorkDigest: digests.goWorkDigest } : {}),
      ...(digests.goWorkSumDigest !== undefined
        ? { goWorkSumDigest: digests.goWorkSumDigest }
        : {}),
      ...(digests.preparedDepsDigest !== undefined
        ? { preparedDepsDigest: digests.preparedDepsDigest }
        : {}),
    };
  }
  if (params.selectedPackages !== undefined) {
    inputs.selectedPackages = [
      ...validateGoPackageList(params.selectedPackages, 'selectedPackages'),
    ];
  }
  if (params.selectedCases !== undefined) {
    inputs.selectedCases = [...validateSafeStringList(params.selectedCases, 'selectedCases')];
  }
  if (params.fixtureVersions !== undefined) {
    inputs.fixtureVersions = { ...validateFixtureVersions(params.fixtureVersions) };
  }
  if (params.extraInputs !== undefined) {
    if (!isPlainObject(params.extraInputs)) {
      throw invalid('extraInputs must be a mapping');
    }
    assertValueHasNoForbiddenKeys(params.extraInputs);
    for (const [key, value] of Object.entries(params.extraInputs)) {
      if (RESERVED_INPUT_KEYS.has(key)) {
        throw invalid(`extraInputs must not override reserved key: ${key}`);
      }
      inputs[key] = value;
    }
  }

  const inputsDigest = computeInputsDigest(inputs);
  const body: Omit<ApprovedProfileManifest, 'profileDigest'> = {
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    inputs,
    inputsDigest,
    requiredCapabilities: [...params.requiredCapabilities],
    resourceBounds: { ...params.resourceBounds },
    isolation: {
      network: params.network,
      readOnlyInput: true,
      scratchMode: 'disposable_outside_checkout',
      noGitMetadata: true,
      noHostCredentials: true,
      sandboxBoundary: params.sandboxBoundary,
    },
    expectedEvidence: params.expectedEvidence.map((entry) => ({
      kind: entry.kind,
      requiredDigests: [...entry.requiredDigests],
    })),
    probeRef: params.probeRef,
    executorRef: params.executorRef,
  };

  const profileDigest = computeProfileDigest(body);
  return validateApprovedProfileManifest({
    ...body,
    profileDigest,
  });
}

function validateCaseCounts(raw: unknown): GoCaseCounts {
  if (!isPlainObject(raw)) {
    throw invalid('evidence.counts must be a mapping');
  }
  const { passed, failed, skipped } = raw;
  for (const [name, value] of [
    ['passed', passed],
    ['failed', failed],
    ['skipped', skipped],
  ] as const) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw invalid(`evidence.counts.${name} must be a non-negative integer`);
    }
  }
  return {
    passed: passed as number,
    failed: failed as number,
    skipped: skipped as number,
  };
}

function validateExitStatuses(raw: unknown, label: string): readonly GoToolExitStatus[] {
  if (!Array.isArray(raw) || raw.length > MAX_ARRAY_ITEMS) {
    throw invalid(`${label} must be a bounded array`);
  }
  return raw.map((entry) => {
    if (!isPlainObject(entry)) {
      throw invalid(`${label} entries must be mappings`);
    }
    assertNoUnsafeKeys(entry, label);
    if (!isSafeToken(entry.tool)) {
      throw invalid(`${label}.tool must be a valid token`);
    }
    if (typeof entry.exitCode !== 'number' || !Number.isInteger(entry.exitCode)) {
      throw invalid(`${label}.exitCode must be an integer`);
    }
    if (entry.signal !== undefined && entry.signal !== null && !isSafeToken(entry.signal)) {
      throw invalid(`${label}.signal must be a valid token or null`);
    }
    if (entry.timedOut !== undefined && typeof entry.timedOut !== 'boolean') {
      throw invalid(`${label}.timedOut must be a boolean`);
    }
    return {
      tool: entry.tool,
      exitCode: entry.exitCode,
      ...(entry.signal !== undefined ? { signal: entry.signal } : {}),
      ...(entry.timedOut !== undefined ? { timedOut: entry.timedOut } : {}),
    };
  });
}

function normalizeEvidencePayload(raw: GoEvidencePayload): GoEvidencePayload {
  if (!isPlainObject(raw)) {
    throw invalid('evidence must be a mapping');
  }
  assertNoUnsafeKeys(raw, 'evidence');
  if (raw.schemaVersion !== 'go-evidence/v1') {
    throw invalid('evidence.schemaVersion must be go-evidence/v1');
  }
  if (!isSafeToken(raw.toolchainVersion)) {
    throw invalid('evidence.toolchainVersion must be a valid version token');
  }
  if (typeof raw.goos !== 'string' || !PLATFORM_TOKEN_PATTERN.test(raw.goos)) {
    throw invalid('evidence.goos must be a valid platform token');
  }
  if (typeof raw.goarch !== 'string' || !PLATFORM_TOKEN_PATTERN.test(raw.goarch)) {
    throw invalid('evidence.goarch must be a valid architecture token');
  }
  if (typeof raw.cgoRequired !== 'boolean') {
    throw invalid('evidence.cgoRequired must be a boolean');
  }
  const moduleRoot = validateStrictRepoRelativePath(raw.moduleRoot, 'evidence.moduleRoot', true);
  if (raw.workspaceMode !== 'off' && raw.workspaceMode !== 'approved_file') {
    throw invalid('evidence.workspaceMode must be off or approved_file');
  }
  let workspaceFile: string | undefined;
  if (raw.workspaceMode === 'off') {
    if (raw.workspaceFile !== undefined) {
      throw invalid('evidence.workspaceFile must be omitted when workspaceMode is off');
    }
  } else {
    workspaceFile = validateStrictRepoRelativePath(
      raw.workspaceFile,
      'evidence.workspaceFile',
      false,
    );
  }

  return {
    schemaVersion: 'go-evidence/v1',
    toolchainVersion: raw.toolchainVersion,
    goos: raw.goos,
    goarch: raw.goarch,
    cgoRequired: raw.cgoRequired,
    buildTags: validateBuildTags(raw.buildTags),
    extraFlags: validateExtraFlags(raw.extraFlags),
    moduleRoot,
    workspaceMode: raw.workspaceMode,
    ...(workspaceFile !== undefined ? { workspaceFile } : {}),
    moduleDigests: validateModuleDigests(raw.moduleDigests),
    selectedPackages: validateGoPackageList(raw.selectedPackages, 'evidence.selectedPackages'),
    selectedCases: validateSafeStringList(raw.selectedCases, 'evidence.selectedCases'),
    fixtureVersions: validateFixtureVersions(raw.fixtureVersions),
    counts: validateCaseCounts(raw.counts),
    toolExits: validateExitStatuses(raw.toolExits, 'evidence.toolExits'),
    validatorExits: validateExitStatuses(raw.validatorExits, 'evidence.validatorExits'),
  };
}

function hasFailingExit(exits: readonly GoToolExitStatus[]): boolean {
  return exits.some(
    (entry) =>
      entry.exitCode !== 0 ||
      (entry.signal !== undefined && entry.signal !== null) ||
      entry.timedOut === true,
  );
}

/**
 * Construct an A2 `VerificationCheckResult` and canonical `evidenceDigest` bound
 * to `VerificationCheckInput`, classified strictly via `classifyVerificationObservation`
 * and validated against `sharedDefinition('VerificationCheckResult')` with `conforms`.
 */
export function buildGoVerificationResult(
  input: GoVerificationObservationInput,
): GoVerificationResultBundle {
  if (!isPlainObject(input)) {
    throw invalid('Go verification observation input must be a mapping');
  }
  assertNoUnsafeKeys(input, 'Go verification observation input');
  if (!conforms(sharedDefinition('VerificationCheckInput'), input.checkInput)) {
    throw invalid('checkInput does not conform to VerificationCheckInput schema');
  }

  const evidence = normalizeEvidencePayload(input.evidence);
  const evidenceDigest = sha256Hex(canonicalJson({ checkInput: input.checkInput, evidence }));

  let classification = classifyVerificationObservation({
    outcome: input.outcome,
    reason: input.reason,
    trusted: input.trusted,
    evidenceDigest,
    note: input.note,
  });

  if (classification.outcome === 'pass') {
    const hasFailedCount = evidence.counts.failed > 0;
    const hasExitFailure =
      hasFailingExit(evidence.toolExits) || hasFailingExit(evidence.validatorExits);
    if (hasFailedCount || hasExitFailure) {
      const contradictory = classifyVerificationObservation({
        outcome: 'unknown',
        reason: 'contradictory_observation',
        trusted: true,
        evidenceDigest,
      });
      classification = hasFailedCount
        ? { ...contradictory, isRetainedProductFailure: true }
        : contradictory;
    } else {
      const validatorExitsRequired =
        input.requireValidatorExits ?? evidence.selectedCases.length > 0;
      const missingAffirmativeEvidence =
        evidence.toolExits.length === 0 ||
        (evidence.selectedCases.length > 0 && evidence.counts.passed === 0) ||
        (validatorExitsRequired && evidence.validatorExits.length === 0);
      if (missingAffirmativeEvidence) {
        classification = classifyVerificationObservation({
          outcome: 'unknown',
          reason: 'missing_evidence',
          trusted: true,
          evidenceDigest,
        });
      }
    }
  } else if (classification.outcome === 'unavailable') {
    if (evidence.counts.failed > 0) {
      classification = aggregateVerificationObservations([
        {
          outcome: 'assertion_failure',
          reason: 'assertion_failed',
          trusted: true,
          evidenceDigest,
        },
        {
          outcome: input.outcome,
          reason: input.reason,
          trusted: input.trusted,
          evidenceDigest,
        },
      ]);
    } else if (evidence.counts.passed > 0) {
      classification = aggregateVerificationObservations([
        {
          outcome: 'pass',
          reason: 'verified_pass',
          trusted: true,
          evidenceDigest,
        },
        {
          outcome: input.outcome,
          reason: input.reason,
          trusted: input.trusted,
          evidenceDigest,
        },
      ]);
    }
  }

  const result: VerificationCheckResult = {
    ...input.checkInput,
    evidenceDigest,
    outcome: classification.outcome,
    reason: classification.reason,
  };

  if (!conforms(sharedDefinition('VerificationCheckResult'), result)) {
    throw invalid('constructed result does not conform to VerificationCheckResult schema');
  }

  return {
    result,
    evidenceDigest,
    evidence,
    classification,
  };
}
