import { createHash, createPrivateKey, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';

import type {
  RunnerVerificationExecutorOptions,
  RunnerVerificationReadinessOptions,
} from '../adapters/shared-runner';
import {
  createLinuxCgroupBwrapBoundary,
  DEFAULT_MANIFEST_MAX_BYTES,
  loadApprovedProfileCatalog,
  MAX_CATALOG_MANIFESTS,
  MAX_PROBE_TTL_MS,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProbeSpec,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../adapters/verification-profiles';
import { PostboxError } from '../domain/errors';

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_SCRIPT_BYTES = 256 * 1024;
const MAX_SIGNER_KEY_BYTES = 16 * 1024;
const MAX_HANDLER_ENTRIES = 64;
const READ_CHUNK_BYTES = 16 * 1024;

const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const SAFE_TOKEN_MAX_LENGTH = 128;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_SCRIPT_EXTENSIONS = new Set(['.mjs', '.cjs', '.js']);
const PRIVATE_KEY_PEM_PATTERN =
  /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r?\n]+-----END [A-Z0-9 ]*PRIVATE KEY-----$/;

const PRODUCER_DEFER_KEYS = new Set(['version', 'mode', 'scopeId', 'hostId']);
const VERIFIER_EXECUTOR_KEYS = new Set([
  'version',
  'mode',
  'scopeId',
  'hostId',
  'sandboxBoundaryId',
  'manifestDir',
  'approvedProfileDigests',
  'probes',
  'executors',
  'signer',
  'scratchBaseDir',
  'ttlMs',
]);
const SCRIPT_ENTRY_KEYS = new Set(['scriptFile', 'sha256']);
const SIGNER_KEYS = new Set(['keyId', 'privateKeyFile']);

export interface LoadVerificationInstallationContext {
  readonly scopeId: string;
  readonly hostId: string;
  readonly credentialFile: string;
  readonly hasProviderProfiles: boolean;
  readonly checkoutRoots?: readonly string[];
}

export type LoadedVerificationInstallation =
  | {
      readonly mode: 'producer_defer';
      readonly verificationReadiness: RunnerVerificationReadinessOptions;
      readonly verificationExecutor: undefined;
      readonly dispose: () => void;
    }
  | {
      readonly mode: 'verifier_executor';
      readonly verificationReadiness: RunnerVerificationReadinessOptions;
      readonly verificationExecutor: RunnerVerificationExecutorOptions;
      readonly dispose: () => void;
    };

interface PrivateFileRead {
  readonly bytes: Buffer;
  readonly dev: number;
  readonly ino: number;
}

interface PinnedScriptEntry {
  readonly ref: string;
  readonly scriptFile: string;
  readonly sha256: string;
}

function fail(message: string): Error {
  return new Error(`verification installation: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= SAFE_TOKEN_MAX_LENGTH &&
    SAFE_TOKEN_PATTERN.test(value)
  );
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value);
}

function isValidAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && isAbsolute(value) && !CONTROL_CHARS.test(value)
  );
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function digestsEqual(a: string, b: string): boolean {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertClosedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(obj)) {
    if (UNSAFE_OBJECT_KEYS.has(key) || !allowed.has(key)) {
      throw fail('unexpected or invalid configuration key');
    }
  }
}

function assertNoUnsafeKeysDeep(value: unknown, depth = 0): void {
  if (depth > 8) {
    throw fail('configuration nesting depth exceeded');
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoUnsafeKeysDeep(item, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (UNSAFE_OBJECT_KEYS.has(key)) {
        throw fail('unsafe configuration key rejected');
      }
      assertNoUnsafeKeysDeep(value[key], depth + 1);
    }
  }
}

function addForbiddenPath(roots: Set<string>, candidate: string): void {
  if (!isValidAbsolutePath(candidate)) return;
  roots.add(resolve(candidate));
  try {
    if (existsSync(candidate)) {
      roots.add(realpathSync(candidate));
    }
  } catch {
    // Keep lexical resolved form when target is inaccessible.
  }
}

function collectForbiddenRoots(checkoutRoots?: readonly string[]): {
  canonicalCheckoutRoots: string[];
  forbiddenRoots: string[];
} {
  const canonicalCheckoutRoots: string[] = [];
  const forbidden = new Set<string>();

  for (const root of checkoutRoots ?? []) {
    if (!isValidAbsolutePath(root)) {
      throw fail('invalid checkout root path');
    }
    let resolvedRoot = resolve(root);
    try {
      if (existsSync(root)) {
        resolvedRoot = realpathSync(root);
      }
    } catch {
      throw fail('inaccessible checkout root');
    }
    canonicalCheckoutRoots.push(resolvedRoot);
    forbidden.add(resolve(root));
    forbidden.add(resolvedRoot);
  }

  const homes = new Set<string>();
  if (typeof process.env.HOME === 'string' && isValidAbsolutePath(process.env.HOME)) {
    homes.add(process.env.HOME);
  }
  try {
    const osHome = homedir();
    if (isValidAbsolutePath(osHome)) {
      homes.add(osHome);
    }
  } catch {
    // Ignore os.homedir() failure when HOME is explicitly handled.
  }
  for (const home of homes) {
    addForbiddenPath(forbidden, join(home, '.ssh'));
    addForbiddenPath(forbidden, join(home, '.aws'));
  }

  return { canonicalCheckoutRoots, forbiddenRoots: [...forbidden] };
}

function assertOutsideForbiddenRoots(candidate: string, forbiddenRoots: readonly string[]): void {
  for (const root of forbiddenRoots) {
    if (isPathInside(root, candidate)) {
      throw fail('private verification path must reside outside checkout and credential roots');
    }
  }
}

function assertOwnerAndMode(mode: number, uid: number, exactMode?: number): void {
  if (typeof process.getuid === 'function' && uid !== process.getuid()) {
    throw fail('private verification file must be owned by the current user');
  }
  if (exactMode === undefined) {
    if ((mode & 0o077) !== 0) {
      throw fail('private verification file must not be group or world accessible');
    }
    return;
  }
  if ((mode & 0o7777) !== exactMode) {
    throw fail('private verification file permissions do not match required mode');
  }
}

function readBoundedFd(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1));
  while (true) {
    const remaining = maxBytes + 1 - total;
    const toRead = Math.min(scratch.length, remaining);
    const bytesRead = readSync(fd, scratch, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw fail('private verification file exceeds maximum byte size');
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total);
}

function readCanonicalPrivateFile(
  filePath: unknown,
  maxBytes: number,
  forbiddenRoots: readonly string[],
  exactMode?: number,
  onOpened?: (dev: number, ino: number) => void,
): PrivateFileRead {
  if (!isValidAbsolutePath(filePath)) {
    throw fail('private verification file path must be canonical and absolute');
  }
  let entry: ReturnType<typeof lstatSync>;
  let canonical: string;
  try {
    entry = lstatSync(filePath);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw fail('private verification file must be a regular non-symlink file');
    }
    canonical = realpathSync(filePath);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('verification installation: ')) throw err;
    throw fail('private verification file is unavailable');
  }
  if (canonical !== filePath) {
    throw fail('private verification file path must be canonical');
  }
  assertOutsideForbiddenRoots(canonical, forbiddenRoots);

  let fd: number;
  try {
    fd = openSync(
      canonical,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch {
    throw fail('cannot open private verification file');
  }

  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      opened.size > maxBytes
    ) {
      throw fail('private verification file failed integrity checks');
    }
    assertOwnerAndMode(opened.mode, opened.uid, exactMode);
    if (onOpened) {
      onOpened(opened.dev, opened.ino);
    }
    const bytes = readBoundedFd(fd, maxBytes);
    let postCanonical: string;
    try {
      postCanonical = realpathSync(canonical);
    } catch {
      throw fail('private verification file changed during read');
    }
    if (postCanonical !== canonical) {
      throw fail('private verification file changed during read');
    }
    return { bytes, dev: opened.dev, ino: opened.ino };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('verification installation: ')) throw err;
    throw fail('failed reading private verification file');
  } finally {
    closeSync(fd);
  }
}

function assertCanonicalPrivateDir(
  dirPath: unknown,
  forbiddenRoots: readonly string[],
  exactMode?: number,
): string {
  if (!isValidAbsolutePath(dirPath)) {
    throw fail('private verification directory path must be canonical and absolute');
  }
  let entry: ReturnType<typeof lstatSync>;
  let canonical: string;
  try {
    entry = lstatSync(dirPath);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw fail('private verification directory must be a real non-symlink directory');
    }
    canonical = realpathSync(dirPath);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('verification installation: ')) throw err;
    throw fail('private verification directory is unavailable');
  }
  if (canonical !== dirPath) {
    throw fail('private verification directory path must be canonical');
  }
  assertOwnerAndMode(entry.mode, entry.uid, exactMode);
  assertOutsideForbiddenRoots(canonical, forbiddenRoots);
  return canonical;
}

interface OptionalFileIdentity {
  readonly realPath: string;
  readonly dev: number;
  readonly ino: number;
}

function resolveOptionalFileIdentity(
  filePath: string,
  errMessage: string,
): OptionalFileIdentity | undefined {
  try {
    const realPath = realpathSync(filePath);
    const st = statSync(realPath);
    return { realPath, dev: st.dev, ino: st.ino };
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code === 'ENOENT') {
      return undefined;
    }
    throw fail(errMessage);
  }
}

function assertDistinctFromCredentialFile(
  signerPath: string,
  signerDev: number,
  signerIno: number,
  credentialFile: string,
): OptionalFileIdentity | undefined {
  if (!isValidAbsolutePath(credentialFile)) {
    throw fail('runner credential file path is invalid');
  }
  if (credentialFile === signerPath) {
    throw fail('verifier signer key file must be distinct from runner credential file');
  }
  const credIdentity = resolveOptionalFileIdentity(
    credentialFile,
    'unable to verify separation between signer key and credential file',
  );
  if (!credIdentity) {
    return undefined;
  }
  if (
    credIdentity.realPath === signerPath ||
    (credIdentity.dev === signerDev && credIdentity.ino === signerIno)
  ) {
    throw fail('verifier signer key file must be distinct from runner credential file');
  }
  return credIdentity;
}

function parseEd25519PrivateKeyPem(bytes: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw fail('verifier signer private key must be valid UTF-8 PEM');
  }
  const pem = text.trim();
  if (!PRIVATE_KEY_PEM_PATTERN.test(pem)) {
    throw fail('verifier signer private key must be an Ed25519 private PEM');
  }
  try {
    const key = createPrivateKey({ key: pem, format: 'pem' });
    if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
      throw fail('verifier signer private key must be Ed25519');
    }
  } catch {
    throw fail('verifier signer private key must be a valid Ed25519 private PEM');
  }
  return pem;
}

function parseScriptMap(raw: unknown): PinnedScriptEntry[] {
  if (!isPlainObject(raw)) {
    throw fail('handler map must be an object');
  }
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.length > MAX_HANDLER_ENTRIES) {
    throw fail('handler map count out of bounds');
  }
  const entries: PinnedScriptEntry[] = [];
  for (const ref of keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (UNSAFE_OBJECT_KEYS.has(ref) || !isSafeToken(ref)) {
      throw fail('handler reference token is invalid');
    }
    const item = raw[ref];
    if (!isPlainObject(item)) {
      throw fail('handler entry must be an object');
    }
    assertClosedKeys(item, SCRIPT_ENTRY_KEYS);
    if (!isValidAbsolutePath(item.scriptFile)) {
      throw fail('handler scriptFile must be an absolute path');
    }
    if (!isSha256Hex(item.sha256)) {
      throw fail('handler sha256 pin must be a 64-character lowercase hex digest');
    }
    entries.push({ ref, scriptFile: item.scriptFile, sha256: item.sha256 });
  }
  return entries;
}

function parseApprovedProfileDigests(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CATALOG_MANIFESTS) {
    throw fail('approvedProfileDigests must be a bounded non-empty array');
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (!isSha256Hex(item) || seen.has(item)) {
      throw fail('approvedProfileDigests must contain unique lowercase SHA-256 digests');
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function snapshotExtensionFor(scriptFile: string): string {
  const ext = extname(scriptFile);
  return ALLOWED_SCRIPT_EXTENSIONS.has(ext) ? ext : '';
}

function verifySnapshotDir(snapshotDir: string): boolean {
  try {
    const entry = lstatSync(snapshotDir);
    if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
    if (realpathSync(snapshotDir) !== snapshotDir) return false;
    if (typeof process.getuid === 'function' && entry.uid !== process.getuid()) return false;
    if ((entry.mode & 0o077) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

function verifySnapshotFile(
  filePath: string,
  expectedSha256: string,
  snapshotDir: string,
): boolean {
  if (dirname(filePath) !== snapshotDir) return false;
  let entry: ReturnType<typeof lstatSync>;
  try {
    entry = lstatSync(filePath);
    if (entry.isSymbolicLink() || !entry.isFile()) return false;
    if (realpathSync(filePath) !== filePath) return false;
  } catch {
    return false;
  }
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      opened.size > MAX_SCRIPT_BYTES
    ) {
      return false;
    }
    if (typeof process.getuid === 'function' && opened.uid !== process.getuid()) return false;
    if ((opened.mode & 0o077) !== 0) return false;
    const bytes = readBoundedFd(fd, MAX_SCRIPT_BYTES);
    if (realpathSync(filePath) !== filePath) return false;
    return digestsEqual(sha256Hex(bytes), expectedSha256);
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

function wrapBoundaryWithSnapshotIntegrity(params: {
  boundary: ApprovedSandboxBoundary;
  trustedRuntime: string;
  snapshotDir: string;
  snapshotPins: ReadonlyMap<string, string>;
  isDisposed: () => boolean;
}): ApprovedSandboxBoundary {
  const { boundary, trustedRuntime, snapshotDir, snapshotPins, isDisposed } = params;
  return {
    id: boundary.id,
    supportsNetworkModes: boundary.supportsNetworkModes,
    enforcesReadOnlyInput: boundary.enforcesReadOnlyInput,
    enforcesDisposableScratchOutsideCheckout: boundary.enforcesDisposableScratchOutsideCheckout,
    enforcesNoGitMetadata: boundary.enforcesNoGitMetadata,
    enforcesNoHostCredentials: boundary.enforcesNoHostCredentials,
    maxMemoryMb: boundary.maxMemoryMb,
    maxCpus: boundary.maxCpus,
    maxPidsLimit: boundary.maxPidsLimit,
    maxOutputBytes: boundary.maxOutputBytes,
    async runBounded(spec: SandboxLaunchSpec): Promise<SandboxLaunchOutcome> {
      if (isDisposed()) {
        return { kind: 'spawn_error', code: 'EACCES', reaped: true };
      }
      if (spec.executablePath !== trustedRuntime) {
        return { kind: 'spawn_error', code: 'EACCES', reaped: true };
      }
      const roFiles = spec.readOnlyFiles ?? [];
      if (roFiles.length === 0) {
        return { kind: 'spawn_error', code: 'EACCES', reaped: true };
      }
      const onlyArg = spec.args[0];
      if (spec.args.length !== 1 || onlyArg === undefined || !roFiles.includes(onlyArg)) {
        return { kind: 'spawn_error', code: 'EACCES', reaped: true };
      }
      if (!verifySnapshotDir(snapshotDir)) {
        return { kind: 'spawn_error', code: 'EACCES', reaped: true };
      }
      for (const roFile of roFiles) {
        const expectedSha = snapshotPins.get(roFile);
        if (!expectedSha || !verifySnapshotFile(roFile, expectedSha, snapshotDir)) {
          return { kind: 'spawn_error', code: 'EACCES', reaped: true };
        }
      }
      return boundary.runBounded(spec);
    },
  };
}

function assertPrivateManifestFiles(manifestDir: string, forbiddenRoots: readonly string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(manifestDir)
      .filter((name) => name.endsWith('.json'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    throw fail('unable to list manifest directory');
  }
  if (entries.length === 0 || entries.length > MAX_CATALOG_MANIFESTS) {
    throw fail('manifest directory count out of bounds');
  }
  for (const fileName of entries) {
    readCanonicalPrivateFile(
      join(manifestDir, fileName),
      DEFAULT_MANIFEST_MAX_BYTES,
      forbiddenRoots,
    );
  }
}

function removeOwnedDir(dirPath: string): void {
  if (!dirPath) return;
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Best-effort unlock before recursive removal.
  }
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Load and strictly validate a separate private operator verification installation config.
 * Supports two mutually exclusive modes:
 * - `producer_defer`: provider hosts only; zero signer access and empty readiness offers.
 * - `verifier_executor`: provider-free hosts only; pins standalone scripts into immutable
 *   read-only managed snapshots verified before every real Linux sandbox execution.
 */
export function loadVerificationInstallation(
  configPath: string,
  context: LoadVerificationInstallationContext,
): LoadedVerificationInstallation {
  if (!isSafeToken(context.scopeId) || !isSafeToken(context.hostId)) {
    throw fail('invalid runner scope or host identity');
  }
  const { canonicalCheckoutRoots, forbiddenRoots } = collectForbiddenRoots(context.checkoutRoots);
  const configRead = readCanonicalPrivateFile(configPath, MAX_CONFIG_BYTES, forbiddenRoots);

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(configRead.bytes));
  } catch {
    throw fail('configuration file must contain valid UTF-8 JSON');
  }
  if (!isPlainObject(parsed)) {
    throw fail('configuration root must be a JSON object');
  }
  assertNoUnsafeKeysDeep(parsed);

  if (parsed.version !== 1) {
    throw fail('unsupported configuration version');
  }
  if (!isSafeToken(parsed.scopeId) || !isSafeToken(parsed.hostId)) {
    throw fail('configuration scopeId and hostId must be valid tokens');
  }
  if (parsed.scopeId !== context.scopeId || parsed.hostId !== context.hostId) {
    throw fail('configuration scopeId/hostId does not match runner context');
  }

  if (parsed.mode === 'producer_defer') {
    assertClosedKeys(parsed, PRODUCER_DEFER_KEYS);
    if (!context.hasProviderProfiles) {
      throw fail('producer_defer mode requires provider profiles');
    }
    return {
      mode: 'producer_defer',
      verificationReadiness: {
        catalog: new Map(),
        registry: {
          probes: Object.create(null) as Record<string, ApprovedProbeSpec>,
          executors: new Set<string>(),
          sandboxBoundaries: Object.create(null) as Record<string, ApprovedSandboxBoundary>,
        },
      },
      verificationExecutor: undefined,
      dispose: () => {},
    };
  }

  if (parsed.mode !== 'verifier_executor') {
    throw fail('unsupported verification installation mode');
  }

  assertClosedKeys(parsed, VERIFIER_EXECUTOR_KEYS);

  // Strictly forbid provider cohabitation before accessing any signer or pack files.
  if (context.hasProviderProfiles) {
    throw fail('verifier_executor mode cannot cohabit with provider profiles');
  }

  if (!isSafeToken(parsed.sandboxBoundaryId)) {
    throw fail('sandboxBoundaryId must be a valid token');
  }
  const sandboxBoundaryId = parsed.sandboxBoundaryId;

  let ttlMs: number | undefined;
  if (parsed.ttlMs !== undefined) {
    if (
      typeof parsed.ttlMs !== 'number' ||
      !Number.isSafeInteger(parsed.ttlMs) ||
      parsed.ttlMs < 1 ||
      parsed.ttlMs > MAX_PROBE_TTL_MS
    ) {
      throw fail('ttlMs is out of allowed bounds');
    }
    ttlMs = parsed.ttlMs;
  }

  const approvedProfileDigests = parseApprovedProfileDigests(parsed.approvedProfileDigests);
  const probeEntries = parseScriptMap(parsed.probes);
  const executorEntries = parseScriptMap(parsed.executors);

  if (!isPlainObject(parsed.signer)) {
    throw fail('signer configuration must be an object');
  }
  assertClosedKeys(parsed.signer, SIGNER_KEYS);
  if (!isSafeToken(parsed.signer.keyId) || !isValidAbsolutePath(parsed.signer.privateKeyFile)) {
    throw fail('signer keyId and privateKeyFile must be valid');
  }
  const signerKeyId = parsed.signer.keyId;
  const signerFilePath = parsed.signer.privateKeyFile;

  const manifestDir = assertCanonicalPrivateDir(parsed.manifestDir, forbiddenRoots);
  const providedScratchBaseDir =
    parsed.scratchBaseDir === undefined
      ? undefined
      : assertCanonicalPrivateDir(parsed.scratchBaseDir, forbiddenRoots, 0o700);

  let ownedScratchDir = '';
  let snapshotDir = '';
  let disposed = false;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    removeOwnedDir(snapshotDir);
    removeOwnedDir(ownedScratchDir);
  };

  try {
    let baseTempDir = providedScratchBaseDir;
    if (baseTempDir === undefined) {
      try {
        baseTempDir = realpathSync(tmpdir());
      } catch {
        throw fail('system temporary directory is unavailable');
      }
      assertOutsideForbiddenRoots(baseTempDir, forbiddenRoots);
      ownedScratchDir = mkdtempSync(join(baseTempDir, 'postbox-verifier-scratch-'));
      chmodSync(ownedScratchDir, 0o700);
    }

    const scratchBaseDir = providedScratchBaseDir ?? ownedScratchDir;

    // Validate and read separate private Ed25519 signer strictly distinct from bearer file.
    const signerRead = readCanonicalPrivateFile(
      signerFilePath,
      MAX_SIGNER_KEY_BYTES,
      forbiddenRoots,
      0o600,
    );
    const credentialIdentity = assertDistinctFromCredentialFile(
      signerFilePath,
      signerRead.dev,
      signerRead.ino,
      context.credentialFile,
    );
    const privateKeyPem = parseEd25519PrivateKeyPem(signerRead.bytes);

    const secretPaths = new Set<string>([signerFilePath, context.credentialFile]);
    const secretIdentities: Array<{ readonly dev: number; readonly ino: number }> = [
      { dev: signerRead.dev, ino: signerRead.ino },
    ];
    if (credentialIdentity) {
      secretPaths.add(credentialIdentity.realPath);
      secretIdentities.push({ dev: credentialIdentity.dev, ino: credentialIdentity.ino });
    }
    const assertDistinctHandlerPath = (scriptFile: string): void => {
      if (secretPaths.has(scriptFile)) {
        throw fail(
          'handler script file must be distinct from verifier signer and runner credential files',
        );
      }
      const resolved = resolveOptionalFileIdentity(
        scriptFile,
        'unable to verify separation between handler script and secret files',
      );
      if (resolved && secretPaths.has(resolved.realPath)) {
        throw fail(
          'handler script file must be distinct from verifier signer and runner credential files',
        );
      }
    };
    const assertDistinctHandlerIdentity = (dev: number, ino: number): void => {
      if (secretIdentities.some((secret) => secret.dev === dev && secret.ino === ino)) {
        throw fail(
          'handler script file must be distinct from verifier signer and runner credential files',
        );
      }
    };
    for (const entry of [...probeEntries, ...executorEntries]) {
      assertDistinctHandlerPath(entry.scriptFile);
    }

    // Resolve fixed trusted runtime executable path (no config-controlled runtime or argv).
    let trustedRuntime: string;
    try {
      trustedRuntime = realpathSync(process.execPath);
      const rtStat = statSync(trustedRuntime);
      if (!rtStat.isFile() || (rtStat.mode & 0o111) === 0) {
        throw fail('trusted runtime is unavailable');
      }
    } catch {
      throw fail('trusted runtime is unavailable');
    }

    // Create private verifier-owned snapshot directory outside checkout roots.
    snapshotDir = mkdtempSync(join(baseTempDir, 'postbox-verifier-pack-'));
    chmodSync(snapshotDir, 0o700);
    const snapshotPins = new Map<string, string>();

    const materializeScript = (
      entry: PinnedScriptEntry,
      prefix: string,
      index: number,
    ): ApprovedProbeSpec => {
      assertDistinctHandlerPath(entry.scriptFile);
      const read = readCanonicalPrivateFile(
        entry.scriptFile,
        MAX_SCRIPT_BYTES,
        forbiddenRoots,
        undefined,
        assertDistinctHandlerIdentity,
      );
      const actualDigest = sha256Hex(read.bytes);
      if (!digestsEqual(actualDigest, entry.sha256)) {
        throw fail('pinned script sha256 verification failed');
      }
      const ext = snapshotExtensionFor(entry.scriptFile);
      const snapshotPath = join(snapshotDir, `${prefix}-${index}${ext}`);
      writeFileSync(snapshotPath, read.bytes, { flag: 'wx', mode: 0o400 });
      chmodSync(snapshotPath, 0o400);
      snapshotPins.set(snapshotPath, entry.sha256);
      return Object.freeze({
        executablePath: trustedRuntime,
        args: Object.freeze([snapshotPath]),
        readOnlyFiles: Object.freeze([snapshotPath]),
      });
    };

    const probes = Object.create(null) as Record<string, ApprovedProbeSpec>;
    for (const [index, entry] of probeEntries.entries()) {
      probes[entry.ref] = materializeScript(entry, 'probe', index);
    }

    const executors = new Set<string>();
    const executorSpecs = Object.create(null) as Record<string, ApprovedProbeSpec>;
    for (const [index, entry] of executorEntries.entries()) {
      executors.add(entry.ref);
      executorSpecs[entry.ref] = materializeScript(entry, 'exec', index);
    }

    // Lock snapshot directory read-only after all pinned scripts are materialized.
    chmodSync(snapshotDir, 0o500);

    // Register ONLY the real Linux sandbox boundary wrapped with pre-launch snapshot integrity checks.
    const realBoundary = createLinuxCgroupBwrapBoundary(sandboxBoundaryId);
    const wrappedBoundary = wrapBoundaryWithSnapshotIntegrity({
      boundary: realBoundary,
      trustedRuntime,
      snapshotDir,
      snapshotPins,
      isDisposed: () => disposed,
    });
    const sandboxBoundaries = Object.create(null) as Record<string, ApprovedSandboxBoundary>;
    sandboxBoundaries[sandboxBoundaryId] = wrappedBoundary;

    const registry: ApprovedProbeHandlerRegistry = {
      probes,
      executors,
      executorSpecs,
      sandboxBoundaries,
    };

    assertPrivateManifestFiles(manifestDir, forbiddenRoots);
    const catalog = loadApprovedProfileCatalog(manifestDir, registry);
    if (catalog.size === 0) {
      throw fail('manifest catalog must contain at least one approved profile');
    }

    const approvedDigestSet = new Set(approvedProfileDigests);
    const loadedDigestSet = new Set<string>();
    for (const manifest of catalog.values()) {
      if (
        manifest.isolation.sandboxBoundary !== sandboxBoundaryId ||
        manifest.isolation.network !== 'none'
      ) {
        throw fail('manifest isolation does not match configured sandbox boundary');
      }
      if (loadedDigestSet.has(manifest.profileDigest)) {
        throw fail('duplicate profileDigest in manifest catalog');
      }
      if (!approvedDigestSet.has(manifest.profileDigest)) {
        throw fail('unapproved profile manifest present in manifestDir');
      }
      loadedDigestSet.add(manifest.profileDigest);
    }
    if (loadedDigestSet.size !== approvedDigestSet.size) {
      throw fail('approvedProfileDigests does not match loaded manifest catalog');
    }

    const commonOptions = {
      catalog,
      registry,
      scratchBaseDir,
      checkoutRoots: canonicalCheckoutRoots,
      ...(ttlMs === undefined ? {} : { ttlMs }),
    };

    return {
      mode: 'verifier_executor',
      verificationReadiness: commonOptions,
      verificationExecutor: {
        ...commonOptions,
        attestationSigner: {
          keyId: signerKeyId,
          privateKeyPem,
        },
      },
      dispose,
    };
  } catch (err) {
    dispose();
    if (err instanceof Error && err.message.startsWith('verification installation: ')) {
      throw err;
    }
    if (err instanceof PostboxError) {
      throw fail(err.message);
    }
    throw fail('failed to initialize verification installation');
  }
}
