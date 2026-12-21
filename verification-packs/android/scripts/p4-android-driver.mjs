import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_STDIN_BYTES = 64 * 1024;
const MAX_FIXTURE_BYTES = 256 * 1024;
const MAX_CHILD_OUTPUT_BYTES = 64 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const DEFAULT_OVERALL_TIMEOUT_MS = 30_000;
const MAX_OVERALL_TIMEOUT_MS = 120_000;
const DEFAULT_CHILD_TIMEOUT_MS = 15_000;
const DEFAULT_TEARDOWN_BUDGET_MS = 5_000;
const DEFAULT_CLOSE_WAIT_MS = 1_000;
const DEFAULT_POLL_INTERVAL_MS = 250;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.-]+)?$/;
const EMULATOR_VERSION_LINE_PATTERN =
  /Android emulator version\s+(\d+\.\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.-]+)?)\b/i;
const AVD_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const INSTRUMENTATION_COMPONENT_PATTERN = /^[A-Za-z][A-Za-z0-9_.]*\/[A-Za-z0-9_.$]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HOST_ADB_PORT = 5037;
const MIN_SCOPED_ADB_PORT = 1024;
const MAX_SCOPED_ADB_PORT = 65535;
const MIN_EMULATOR_PORT = 5554;
const MAX_EMULATOR_PORT = 5682;

const LIBRARY_METADATA_FILENAME = 'libraries.manifest.json';
const MAX_LIBRARY_METADATA_BYTES = 64 * 1024;
const ALLOWED_LIBRARY_KEYS = new Set(['name', 'version', 'digest']);
const ALLOWED_LIBRARY_META_KEYS = new Set(['version', 'digest']);
const ALLOWED_INPUT_KEYS = new Set([
  'adbDigest',
  'avdImageDigest',
  'avdName',
  'emulatorDigest',
  'emulatorPort',
  'emulatorVersion',
  'fixtureDigest',
  'fixtureName',
  'instrumentationComponent',
  'requiredLibraries',
  'scopedAdbPort',
]);
const ALLOWED_ASSERTION_ITEM_KEYS = new Set(['assertionId', 'actual']);
const ALLOWED_INSTRUMENTATION_RESULT_KEYS = new Set([
  'fixtureName',
  'fixtureId',
  'fixtureDigest',
  'assertionsJson',
]);
const ALLOWED_INSTRUMENTATION_STATUS_KEYS = new Set([
  'id',
  'current',
  'numtests',
  'class',
  'test',
  'fixtureId',
  'fixtureName',
]);
const P4_ASSERTION_ALLOWED_VALUES = Object.freeze({
  screen_rendered: new Set(['visible', 'hidden', 'missing']),
  status_badge: new Set(['ready', 'degraded', 'missing']),
  primary_action: new Set(['enabled', 'disabled', 'missing']),
});

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function digestsEqual(a, b) {
  if (
    typeof a !== 'string' ||
    typeof b !== 'string' ||
    !SHA256_HEX_PATTERN.test(a) ||
    !SHA256_HEX_PATTERN.test(b)
  ) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptySafeString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

function isValidVersionString(value) {
  return typeof value === 'string' && VERSION_PATTERN.test(value);
}

function isAllowedAssertionValue(assertionId, value) {
  if (typeof value !== 'string') return false;
  if (!Object.prototype.hasOwnProperty.call(P4_ASSERTION_ALLOWED_VALUES, assertionId)) {
    return false;
  }
  return P4_ASSERTION_ALLOWED_VALUES[assertionId].has(value);
}

function isValidScopedAdbPort(port) {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= MIN_SCOPED_ADB_PORT &&
    port <= MAX_SCOPED_ADB_PORT &&
    port !== HOST_ADB_PORT
  );
}

function isValidEmulatorPort(port) {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= MIN_EMULATOR_PORT &&
    port <= MAX_EMULATOR_PORT &&
    port % 2 === 0
  );
}

function isSafeAbsolutePath(value) {
  return typeof value === 'string' && isAbsolute(value) && !CONTROL_CHARS.test(value);
}

function isPathInside(root, candidate) {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== '..';
}

function isErrnoCode(err, code) {
  return err instanceof Error && 'code' in err && err.code === code;
}

function makeUnavailable(mode, reason) {
  if (mode === 'probe') {
    return { ready: false, outcome: 'unavailable', reason };
  }
  return { unavailable: true, reason };
}

function makeUnknown(mode, reason, diagnosticCode) {
  if (mode === 'probe') {
    return diagnosticCode
      ? { ready: false, outcome: 'unknown', reason, diagnosticCode }
      : { ready: false, outcome: 'unknown', reason };
  }
  return diagnosticCode ? { unknown: true, reason, diagnosticCode } : { unknown: true, reason };
}

function isVerifiedAssertionFailure(result) {
  return (
    isPlainObject(result) &&
    result.trusted === true &&
    Array.isArray(result.assertions) &&
    result.assertions.length > 0 &&
    result.assertions.some((entry) => isPlainObject(entry) && entry.passed === false)
  );
}

function parseArgs(argv) {
  if (!Array.isArray(argv)) return null;
  const result = {
    mode: null,
    emulatorBin: null,
    adbBin: null,
    avdImage: null,
    libraryDir: null,
    fixturePath: null,
    scratchDir: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode=probe') {
      result.mode = 'probe';
    } else if (arg === '--mode=run') {
      result.mode = 'run';
    } else if (arg === '--emulator-bin') {
      if (i + 1 >= argv.length) return null;
      result.emulatorBin = argv[i + 1];
      i += 1;
    } else if (arg === '--adb-bin') {
      if (i + 1 >= argv.length) return null;
      result.adbBin = argv[i + 1];
      i += 1;
    } else if (arg === '--avd-image') {
      if (i + 1 >= argv.length) return null;
      result.avdImage = argv[i + 1];
      i += 1;
    } else if (arg === '--library-dir') {
      if (i + 1 >= argv.length) return null;
      result.libraryDir = argv[i + 1];
      i += 1;
    } else if (arg === '--fixture-path') {
      if (i + 1 >= argv.length) return null;
      result.fixturePath = argv[i + 1];
      i += 1;
    } else if (arg === '--scratch-dir') {
      if (i + 1 >= argv.length) return null;
      result.scratchDir = argv[i + 1];
      i += 1;
    } else {
      return null;
    }
  }
  return result;
}

function readStdinJson(fsImpl) {
  try {
    const raw = fsImpl.readFileSync(0);
    if (raw.byteLength === 0 || raw.byteLength > MAX_STDIN_BYTES) {
      return null;
    }
    const parsed = JSON.parse(raw.toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch (err) {
    return err instanceof Error ? null : null;
  }
}

function validateInputs(inputs) {
  if (!isPlainObject(inputs)) return null;
  if (Object.keys(inputs).some((key) => !ALLOWED_INPUT_KEYS.has(key))) {
    return null;
  }

  const {
    emulatorVersion,
    emulatorDigest,
    adbDigest,
    avdImageDigest,
    avdName,
    emulatorPort,
    instrumentationComponent,
    requiredLibraries,
    scopedAdbPort,
    fixtureName,
    fixtureDigest,
  } = inputs;

  if (
    !isValidVersionString(emulatorVersion) ||
    typeof emulatorDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(emulatorDigest) ||
    typeof adbDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(adbDigest) ||
    typeof avdImageDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(avdImageDigest) ||
    typeof avdName !== 'string' ||
    !AVD_NAME_PATTERN.test(avdName) ||
    !isValidEmulatorPort(emulatorPort) ||
    typeof instrumentationComponent !== 'string' ||
    !INSTRUMENTATION_COMPONENT_PATTERN.test(instrumentationComponent) ||
    !isValidScopedAdbPort(scopedAdbPort) ||
    (fixtureName !== 'known_ready' && fixtureName !== 'assertion_failing') ||
    typeof fixtureDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(fixtureDigest) ||
    !Array.isArray(requiredLibraries) ||
    requiredLibraries.length === 0
  ) {
    return null;
  }

  const seen = new Set();
  for (const lib of requiredLibraries) {
    if (
      !isPlainObject(lib) ||
      Object.keys(lib).some((key) => !ALLOWED_LIBRARY_KEYS.has(key)) ||
      !isNonEmptySafeString(lib.name) ||
      basename(lib.name) !== lib.name ||
      !isValidVersionString(lib.version) ||
      typeof lib.digest !== 'string' ||
      !SHA256_HEX_PATTERN.test(lib.digest) ||
      seen.has(lib.name)
    ) {
      return null;
    }
    seen.add(lib.name);
  }

  return {
    emulatorVersion,
    emulatorDigest,
    adbDigest,
    avdImageDigest,
    avdName,
    emulatorPort,
    instrumentationComponent,
    requiredLibraries,
    scopedAdbPort,
    fixtureName,
    fixtureDigest,
  };
}

function resolveOverallTimeoutMs(payload) {
  const raw = isPlainObject(payload?.resourceBounds) ? payload.resourceBounds.timeoutMs : undefined;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.floor(raw), MAX_OVERALL_TIMEOUT_MS);
  }
  return DEFAULT_OVERALL_TIMEOUT_MS;
}

function resolveTeardownBudgetMs(overallTimeoutMs) {
  const quarter = Math.floor(overallTimeoutMs * 0.25);
  return Math.max(1, Math.min(DEFAULT_TEARDOWN_BUDGET_MS, quarter));
}

function validateAndDeriveScopedEnv(
  env,
  scopedAdbPort,
  expectedSerial,
  canonicalScratchDir,
  canonicalLibraryDir,
) {
  if (!env || typeof env !== 'object') return null;
  if (typeof env['ADB_SERVER_SOCKET'] === 'string' && env['ADB_SERVER_SOCKET'].length > 0) {
    return null;
  }
  // #79 probe runs with scrubbed env { LANG, LC_ALL, HOME, TMPDIR } without Android vars.
  // Reject any conflicting/host values when present; derive private loopback values when absent.
  const serverAddr = env['ANDROID_ADB_SERVER_ADDRESS'];
  if (serverAddr !== undefined && serverAddr !== '127.0.0.1') {
    return null;
  }
  const rawPort = env['ANDROID_ADB_SERVER_PORT'];
  if (rawPort !== undefined) {
    if (typeof rawPort !== 'string' || !/^\d+$/.test(rawPort)) {
      return null;
    }
    const port = Number(rawPort);
    if (!isValidScopedAdbPort(port) || port !== scopedAdbPort) {
      return null;
    }
  }
  const serial = env['ANDROID_SERIAL'];
  if (serial !== undefined && serial !== '' && serial !== expectedSerial) {
    return null;
  }
  if (env['HOME'] !== undefined && env['HOME'] !== canonicalScratchDir) {
    return null;
  }
  if (env['TMPDIR'] !== undefined && env['TMPDIR'] !== canonicalScratchDir) {
    return null;
  }

  const adbEnv = Object.freeze({
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    HOME: canonicalScratchDir,
    TMPDIR: canonicalScratchDir,
    ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1',
    ANDROID_ADB_SERVER_PORT: String(scopedAdbPort),
  });
  const emulatorEnv =
    canonicalLibraryDir !== null
      ? Object.freeze({
          ...adbEnv,
          LD_LIBRARY_PATH: canonicalLibraryDir,
        })
      : adbEnv;

  return { adbEnv, emulatorEnv };
}

function resolveScratchDir(fsImpl, scratchCandidate, env, fixturePath) {
  const dir = scratchCandidate ?? env['TMPDIR'] ?? process.cwd();
  if (!isSafeAbsolutePath(dir)) return null;
  let canonical;
  try {
    const st = fsImpl.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    canonical = fsImpl.realpathSync(dir);
  } catch (err) {
    return err instanceof Error ? null : null;
  }
  if (fixturePath && isSafeAbsolutePath(fixturePath)) {
    let fixtureDir;
    try {
      fixtureDir = dirname(fsImpl.realpathSync(fixturePath));
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        fixtureDir = dirname(fixturePath);
      } else {
        return null;
      }
    }
    if (isPathInside(fixtureDir, canonical)) return null;
  }
  return canonical;
}

function verifyWritableScratch(fsImpl, canonicalScratchDir) {
  const probePath = join(canonicalScratchDir, `p4-scratch-${process.pid}.tmp`);
  let fd;
  let created = false;
  let failed = false;
  try {
    const flags =
      fsImpl.constants.O_WRONLY |
      fsImpl.constants.O_CREAT |
      fsImpl.constants.O_EXCL |
      fsImpl.constants.O_NOFOLLOW;
    fd = fsImpl.openSync(probePath, flags, 0o600);
    created = true;
    fsImpl.writeSync(fd, Buffer.from('probe', 'utf8'));
  } catch (err) {
    failed = true;
    void err;
  } finally {
    if (fd !== undefined) {
      try {
        fsImpl.closeSync(fd);
      } catch (closeErr) {
        failed = true;
        void closeErr;
      }
      fd = undefined;
    }
    if (created) {
      try {
        fsImpl.unlinkSync(probePath);
      } catch (unlinkErr) {
        failed = true;
        void unlinkErr;
      }
    }
  }
  return !failed;
}

function hashFileStreaming(fsImpl, fd) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let position = 0;
  for (;;) {
    const bytesRead = fsImpl.readSync(fd, chunk, 0, chunk.byteLength, position);
    if (typeof bytesRead !== 'number' || !Number.isInteger(bytesRead) || bytesRead < 0) {
      throw new Error('invalid readSync return value');
    }
    if (bytesRead === 0) break;
    hash.update(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

function readFileBounded(fsImpl, fd, maxBytes) {
  const chunks = [];
  let totalBytes = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, maxBytes - totalBytes + 1));
    const bytesRead = fsImpl.readSync(fd, chunk, 0, chunk.byteLength, totalBytes);
    if (typeof bytesRead !== 'number' || !Number.isInteger(bytesRead) || bytesRead < 0) {
      throw new Error('invalid readSync return value');
    }
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      return null;
    }
    chunks.push(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, totalBytes);
}

function verifyRealDirectory(fsImpl, dirPath) {
  if (!isSafeAbsolutePath(dirPath)) return null;
  try {
    const st = fsImpl.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const canonical = fsImpl.realpathSync(dirPath);
    if (!isSafeAbsolutePath(canonical)) return null;
    return canonical;
  } catch (err) {
    return err instanceof Error ? null : null;
  }
}

function verifyRegularFile(fsImpl, filePath, options) {
  if (!isSafeAbsolutePath(filePath)) return null;
  let fd;
  let canonicalPath = null;
  let ok = false;
  let closeFailed = false;
  try {
    const entry = fsImpl.lstatSync(filePath);
    if (entry.isSymbolicLink() || !entry.isFile()) return null;
    if (options.requireExecutable && (entry.mode & 0o111) === 0) return null;
    if (options.maxBytes !== undefined && (entry.size <= 0 || entry.size > options.maxBytes)) {
      return null;
    }
    const resolved = fsImpl.realpathSync(filePath);
    if (!isSafeAbsolutePath(resolved)) return null;
    fd = fsImpl.openSync(filePath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (options.expectedDigest !== undefined) {
      const actualDigest = hashFileStreaming(fsImpl, fd);
      if (!digestsEqual(actualDigest, options.expectedDigest)) return null;
    }
    canonicalPath = resolved;
    ok = true;
  } catch (err) {
    ok = false;
    void err;
  } finally {
    if (fd !== undefined) {
      try {
        fsImpl.closeSync(fd);
      } catch (closeErr) {
        closeFailed = true;
        void closeErr;
      }
      fd = undefined;
    }
  }
  return ok && !closeFailed ? canonicalPath : null;
}

function readAndVerifyLibraryMetadata(fsImpl, canonicalLibraryDir) {
  const metaPath = join(canonicalLibraryDir, LIBRARY_METADATA_FILENAME);
  let fd;
  let metadata = null;
  let closeFailed = false;
  try {
    const entry = fsImpl.lstatSync(metaPath);
    if (entry.isSymbolicLink() || !entry.isFile()) return null;
    if (entry.size <= 0 || entry.size > MAX_LIBRARY_METADATA_BYTES) return null;
    fd = fsImpl.openSync(metaPath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile()) return null;
    const raw = readFileBounded(fsImpl, fd, MAX_LIBRARY_METADATA_BYTES);
    if (!raw || raw.byteLength === 0) return null;
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!isPlainObject(parsed)) return null;
    const normalized = Object.create(null);
    for (const [name, meta] of Object.entries(parsed)) {
      if (
        !isNonEmptySafeString(name) ||
        basename(name) !== name ||
        !isPlainObject(meta) ||
        Object.keys(meta).length !== ALLOWED_LIBRARY_META_KEYS.size ||
        Object.keys(meta).some((key) => !ALLOWED_LIBRARY_META_KEYS.has(key)) ||
        !isValidVersionString(meta.version) ||
        typeof meta.digest !== 'string' ||
        !SHA256_HEX_PATTERN.test(meta.digest)
      ) {
        return null;
      }
      normalized[name] = Object.freeze({ version: meta.version, digest: meta.digest });
    }
    metadata = normalized;
  } catch (err) {
    metadata = null;
    void err;
  } finally {
    if (fd !== undefined) {
      try {
        fsImpl.closeSync(fd);
      } catch (closeErr) {
        closeFailed = true;
        void closeErr;
      }
      fd = undefined;
    }
  }
  return closeFailed ? null : metadata;
}

function verifyPinnedLibraries(fsImpl, canonicalLibraryDir, requiredLibraries) {
  if (!canonicalLibraryDir || !Array.isArray(requiredLibraries) || requiredLibraries.length === 0) {
    return null;
  }
  const metadata = readAndVerifyLibraryMetadata(fsImpl, canonicalLibraryDir);
  if (!metadata) return null;
  const verified = [];
  for (const lib of requiredLibraries) {
    if (!Object.prototype.hasOwnProperty.call(metadata, lib.name)) {
      return null;
    }
    const meta = metadata[lib.name];
    if (meta.version !== lib.version || !digestsEqual(meta.digest, lib.digest)) {
      return null;
    }
    const candidate = join(canonicalLibraryDir, lib.name);
    if (
      !verifyRegularFile(fsImpl, candidate, {
        requireExecutable: false,
        expectedDigest: meta.digest,
      })
    ) {
      return null;
    }
    verified.push({ name: lib.name, version: meta.version, digest: meta.digest });
  }
  return verified;
}

function readAndVerifyFixture(fsImpl, fixturePath, expectedDigest, expectedFixtureName) {
  if (!isSafeAbsolutePath(fixturePath) || !SHA256_HEX_PATTERN.test(expectedDigest ?? '')) {
    return null;
  }
  let fd;
  let parsed = null;
  let closeFailed = false;
  try {
    const entry = fsImpl.lstatSync(fixturePath);
    if (entry.isSymbolicLink() || !entry.isFile()) return null;
    if (entry.size <= 0 || entry.size > MAX_FIXTURE_BYTES) return null;
    fd = fsImpl.openSync(fixturePath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile()) return null;
    const raw = readFileBounded(fsImpl, fd, MAX_FIXTURE_BYTES);
    if (!raw || raw.byteLength === 0) return null;
    if (!digestsEqual(sha256Hex(raw), expectedDigest)) return null;
    const candidate = JSON.parse(raw.toString('utf8'));
    if (
      !isPlainObject(candidate) ||
      candidate.fixtureName !== expectedFixtureName ||
      !isNonEmptySafeString(candidate.fixtureId) ||
      !isNonEmptySafeString(candidate.syntheticAppId) ||
      !isNonEmptySafeString(candidate.activityName) ||
      !Array.isArray(candidate.assertions) ||
      candidate.assertions.length === 0
    ) {
      return null;
    }
    const seen = new Set();
    for (const entryAssertion of candidate.assertions) {
      if (
        !isPlainObject(entryAssertion) ||
        !isNonEmptySafeString(entryAssertion.assertionId) ||
        !isAllowedAssertionValue(entryAssertion.assertionId, entryAssertion.expected) ||
        seen.has(entryAssertion.assertionId)
      ) {
        return null;
      }
      seen.add(entryAssertion.assertionId);
    }
    parsed = candidate;
  } catch (err) {
    parsed = null;
    void err;
  } finally {
    if (fd !== undefined) {
      try {
        fsImpl.closeSync(fd);
      } catch (closeErr) {
        closeFailed = true;
        void closeErr;
      }
      fd = undefined;
    }
  }
  return closeFailed ? null : parsed;
}

function defaultStartEmulator(command, args, options) {
  const maxBytes = options?.maxOutputBytes ?? MAX_CHILD_OUTPUT_BYTES;
  const childEnv = options?.env ?? {};

  let totalBytes = 0;
  let closeFired = false;
  let resolveExit;
  const handle = {
    exited: false,
    exitCode: null,
    signal: null,
    outputTruncated: false,
    reaped: false,
    error: null,
    exitPromise: new Promise((res) => {
      resolveExit = res;
    }),
    kill: () => undefined,
  };

  let child;
  try {
    child = spawn(command, [...args], {
      env: childEnv,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    handle.error = err instanceof Error ? err : new Error('spawn failed');
    resolveExit({
      exitCode: null,
      signal: null,
      reaped: false,
      outputTruncated: false,
      error: handle.error,
    });
    return handle;
  }

  handle.kill = (signal = 'SIGTERM') => {
    if (!closeFired) {
      try {
        child.kill(signal);
      } catch (err) {
        if (!handle.error) {
          handle.error = err instanceof Error ? err : new Error('emulator kill failed');
        }
      }
    }
  };

  child.stdout.on('data', (chunk) => {
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      handle.outputTruncated = true;
    }
  });

  child.on('error', (err) => {
    if (!handle.error) {
      handle.error = err instanceof Error ? err : new Error('emulator error');
    }
  });

  child.on('close', (code, signal) => {
    if (closeFired) return;
    closeFired = true;
    handle.exited = true;
    handle.exitCode = code;
    handle.signal = signal;
    handle.reaped = true;
    resolveExit({
      exitCode: code,
      signal,
      reaped: true,
      outputTruncated: handle.outputTruncated,
      error: handle.error,
    });
  });

  return handle;
}

function hasAbnormalSignal(res) {
  return res.signal !== undefined && res.signal !== null;
}

function isSuspectExecResult(res) {
  return (
    !res ||
    !res.reaped ||
    Boolean(res.outputTruncated) ||
    Boolean(res.error) ||
    Boolean(res.killFailed) ||
    (!res.timedOut && res.exitCode === null && !hasAbnormalSignal(res))
  );
}

function hasUnrequestedSignal(res) {
  if (!hasAbnormalSignal(res)) return false;
  // Verified timeout termination from defaultExecBounded sends SIGKILL with timedOut=true.
  return !(Boolean(res?.timedOut) && res.signal === 'SIGKILL');
}

function inspectExecStdout(res) {
  const valid =
    res !== null &&
    typeof res === 'object' &&
    (res.stdout === undefined || typeof res.stdout === 'string');
  const text = valid ? (res.stdout ?? '') : '';
  const hasContent = !valid || text.trim().length > 0;
  return { valid, text, hasContent };
}

/**
 * Explicit fail-closed child lifecycle precedence:
 * 1. Suspect child process state (missing/unreaped/truncated/error/killFailed/ambiguous null close) -> unknown.
 * 2. Unrequested signal (any signal without verified SIGKILL timeout) -> unknown.
 * 3. Abnormal termination (timeout or nonzero exit) with non-empty/invalid stdout -> unknown.
 * 4. Caller validates exit-0 output BEFORE checking assertAlive so partial/malformed output is never masked by death.
 * 5. Concurrent emulator death/error/unreaped -> assertAlive (only after 1-4).
 * 6. Clean no-output confirmed timeout -> execution_timed_out; clean no-output nonzero exit -> runtime_unavailable.
 *
 * Returns:
 * - undefined when child exited cleanly (exitCode === 0, no timeout, no signal, not suspect)
 * - null when assertAlive() already populated primaryResult
 * - typed unknown/unavailable result object otherwise
 */
function classifyChildFailure(mode, res, assertAlive) {
  if (isSuspectExecResult(res) || hasUnrequestedSignal(res)) {
    return makeUnknown(mode, 'contradictory_observation');
  }
  const stdoutInfo = inspectExecStdout(res);
  if (res.timedOut) {
    if (stdoutInfo.hasContent) {
      return makeUnknown(mode, 'contradictory_observation');
    }
    if (assertAlive && !assertAlive()) {
      return null;
    }
    return makeUnavailable(mode, 'execution_timed_out');
  }
  if (res.exitCode !== 0) {
    if (stdoutInfo.hasContent) {
      return makeUnknown(mode, 'contradictory_observation');
    }
    if (assertAlive && !assertAlive()) {
      return null;
    }
    return makeUnavailable(mode, 'runtime_unavailable');
  }
  return undefined;
}

export function defaultExecBounded(command, args, options) {
  const rawTimeoutMs = options?.timeoutMs;
  const timeoutMs =
    typeof rawTimeoutMs === 'number' && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? Math.floor(rawTimeoutMs)
      : DEFAULT_CHILD_TIMEOUT_MS;
  const rawCloseWaitMs = options?.closeWaitMs;
  const closeWaitMs =
    typeof rawCloseWaitMs === 'number' && Number.isFinite(rawCloseWaitMs) && rawCloseWaitMs > 0
      ? Math.max(1, Math.min(DEFAULT_CLOSE_WAIT_MS, Math.floor(rawCloseWaitMs)))
      : DEFAULT_CLOSE_WAIT_MS;
  const maxBytes = options?.maxOutputBytes ?? MAX_CHILD_OUTPUT_BYTES;
  const childEnv = options?.env ?? {};
  const spawnImpl = options?.spawnImpl ?? spawn;

  return new Promise((resolvePromise) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let outputTruncated = false;
    let timedOut = false;
    let error = null;
    let killAttempted = false;
    let killFailed = false;
    let closed = false;
    let settled = false;
    let opTimer = null;
    let closeTimer = null;

    const clearTimers = () => {
      if (opTimer !== null) {
        clearTimeout(opTimer);
        opTimer = null;
      }
      if (closeTimer !== null) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
    };

    const finalize = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolvePromise({
        exitCode: closed ? exitCode : null,
        signal: closed ? (signal ?? null) : null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        outputTruncated,
        reaped: closed,
        error,
        killFailed,
      });
    };

    const scheduleCloseWait = () => {
      if (settled || closed || closeTimer !== null) return;
      if (opTimer !== null) {
        clearTimeout(opTimer);
        opTimer = null;
      }
      closeTimer = setTimeout(() => {
        closeTimer = null;
        finalize(null, null);
      }, closeWaitMs);
    };

    let child;
    try {
      child = spawnImpl(command, [...args], {
        env: childEnv,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      error = err instanceof Error ? err : new Error('spawn failed');
      finalize(null, null);
      return;
    }

    const attemptKill = () => {
      if (closed || settled || killAttempted) return;
      killAttempted = true;
      try {
        const ok = child.kill('SIGKILL');
        if (ok !== true) {
          killFailed = true;
        }
      } catch (err) {
        killFailed = true;
        if (!error) {
          error = err instanceof Error ? err : new Error('child kill failed');
        }
      }
    };

    opTimer = setTimeout(() => {
      opTimer = null;
      timedOut = true;
      scheduleCloseWait();
      attemptKill();
    }, timeoutMs);

    const appendBounded = (target, chunk) => {
      if (outputTruncated || settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxBytes - totalBytes;
      if (buf.byteLength > remaining) {
        if (remaining > 0) {
          target.push(buf.subarray(0, remaining));
          totalBytes += remaining;
        }
        outputTruncated = true;
        scheduleCloseWait();
        attemptKill();
      } else {
        target.push(buf);
        totalBytes += buf.byteLength;
      }
    };

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        appendBounded(stdoutChunks, chunk);
      });
    }

    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        appendBounded(stderrChunks, chunk);
      });
    }

    child.on('error', (err) => {
      if (!error) {
        error = err instanceof Error ? err : new Error('child error');
      }
      scheduleCloseWait();
    });

    child.on('close', (code, signal) => {
      if (closed) return;
      closed = true;
      finalize(code, signal ?? null);
    });
  });
}

function didStartNewAdbDaemon(res, scopedAdbPort) {
  if (!isValidScopedAdbPort(scopedAdbPort)) return false;
  if (isSuspectExecResult(res) || res.exitCode !== 0 || res.timedOut || hasAbnormalSignal(res)) {
    return false;
  }
  if (
    (res.stdout !== undefined && typeof res.stdout !== 'string') ||
    (res.stderr !== undefined && typeof res.stderr !== 'string')
  ) {
    return false;
  }
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  if (
    CONTROL_CHARS.test(stdout.replace(/\r?\n/g, '')) ||
    CONTROL_CHARS.test(stderr.replace(/\r?\n/g, ''))
  ) {
    return false;
  }
  const splitNonEmptyLines = (text) =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  const stdoutLines = splitNonEmptyLines(stdout);
  const stderrLines = splitNonEmptyLines(stderr);
  if (stdoutLines.length > 0 && stderrLines.length > 0) {
    return false;
  }
  const lines = stderrLines.length > 0 ? stderrLines : stdoutLines;
  if (lines.length !== 2) {
    return false;
  }
  const expectedStartLine = `* daemon not running; starting now at tcp:${scopedAdbPort}`;
  const expectedSuccessLine = '* daemon started successfully';
  return lines[0] === expectedStartLine && lines[1] === expectedSuccessLine;
}

function awaitWithTimeout(promise, timeoutMs) {
  if (timeoutMs <= 0) return Promise.resolve(false);
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      resolvePromise(false);
    }, timeoutMs);
    Promise.resolve(promise)
      .then(() => {
        clearTimeout(timer);
        resolvePromise(true);
      })
      .catch(() => {
        clearTimeout(timer);
        resolvePromise(false);
      });
  });
}

function parseEmulatorVersion(stdout) {
  const text = String(stdout ?? '').trim();
  if (text.length === 0) return null;
  const match = EMULATOR_VERSION_LINE_PATTERN.exec(text);
  if (match && match[1] && isValidVersionString(match[1])) {
    return match[1];
  }
  if (isValidVersionString(text)) {
    return text;
  }
  return null;
}

function parseAdbDevicesOutput(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0 || !lines[0].startsWith('List of devices attached')) {
    return null;
  }
  const devices = [];
  for (let i = 1; i < lines.length; i += 1) {
    const parts = lines[i].split(/\s+/);
    if (parts.length < 2) return null;
    devices.push({ serial: parts[0], state: parts[1] });
  }
  return devices;
}

function parseInstrumentationOutput(stdout, fixtureObj, inputs) {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) {
    return null;
  }
  const lines = stdout.split(/\r?\n/);
  const resultEntries = new Map();
  let codeCount = 0;
  let finalCode = null;
  let seenFinalCode = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (seenFinalCode) {
      return null;
    }

    if (line.startsWith('INSTRUMENTATION_STATUS: ')) {
      const entry = line.slice('INSTRUMENTATION_STATUS: '.length);
      const eqIdx = entry.indexOf('=');
      if (eqIdx <= 0) return null;
      const key = entry.slice(0, eqIdx);
      const val = entry.slice(eqIdx + 1);
      if (!ALLOWED_INSTRUMENTATION_STATUS_KEYS.has(key) || CONTROL_CHARS.test(val)) {
        return null;
      }
      if (key === 'fixtureId' && val !== fixtureObj.fixtureId) return null;
      if (key === 'fixtureName' && val !== inputs.fixtureName) return null;
    } else if (line.startsWith('INSTRUMENTATION_STATUS_CODE: ')) {
      const codeVal = line.slice('INSTRUMENTATION_STATUS_CODE: '.length).trim();
      if (codeVal !== '0' && codeVal !== '1') {
        return null;
      }
    } else if (line.startsWith('INSTRUMENTATION_RESULT: ')) {
      const entry = line.slice('INSTRUMENTATION_RESULT: '.length);
      const eqIdx = entry.indexOf('=');
      if (eqIdx <= 0) return null;
      const key = entry.slice(0, eqIdx);
      const val = entry.slice(eqIdx + 1);
      if (!ALLOWED_INSTRUMENTATION_RESULT_KEYS.has(key) || resultEntries.has(key)) {
        return null;
      }
      resultEntries.set(key, val);
    } else if (line.startsWith('INSTRUMENTATION_CODE: ')) {
      codeCount += 1;
      finalCode = line.slice('INSTRUMENTATION_CODE: '.length).trim();
      seenFinalCode = true;
    } else {
      return null;
    }
  }

  if (codeCount !== 1 || finalCode !== '-1') {
    return null;
  }
  if (resultEntries.size !== ALLOWED_INSTRUMENTATION_RESULT_KEYS.size) {
    return null;
  }
  if (
    resultEntries.get('fixtureName') !== inputs.fixtureName ||
    resultEntries.get('fixtureId') !== fixtureObj.fixtureId ||
    resultEntries.get('fixtureDigest') !== inputs.fixtureDigest
  ) {
    return null;
  }

  let parsedAssertions;
  try {
    parsedAssertions = JSON.parse(resultEntries.get('assertionsJson'));
  } catch (parseErr) {
    return parseErr instanceof Error ? null : null;
  }
  if (
    !Array.isArray(parsedAssertions) ||
    parsedAssertions.length !== fixtureObj.assertions.length
  ) {
    return null;
  }

  const observedById = new Map();
  for (const item of parsedAssertions) {
    if (
      !isPlainObject(item) ||
      Object.keys(item).length !== ALLOWED_ASSERTION_ITEM_KEYS.size ||
      Object.keys(item).some((key) => !ALLOWED_ASSERTION_ITEM_KEYS.has(key)) ||
      !isNonEmptySafeString(item.assertionId) ||
      !isAllowedAssertionValue(item.assertionId, item.actual) ||
      observedById.has(item.assertionId)
    ) {
      return null;
    }
    observedById.set(item.assertionId, item.actual);
  }

  const assertions = [];
  for (const expectedEntry of fixtureObj.assertions) {
    if (!observedById.has(expectedEntry.assertionId)) {
      return null;
    }
    const actual = observedById.get(expectedEntry.assertionId);
    assertions.push({
      assertionId: expectedEntry.assertionId,
      expected: expectedEntry.expected,
      actual,
      passed: actual === expectedEntry.expected,
    });
  }
  return assertions;
}

export async function runP4AndroidDriver(deps = {}) {
  const argv = deps.argv ?? process.argv.slice(2);
  const env = deps.env ?? process.env;
  const fsImpl = deps.fsDouble ?? nodeFs;
  const execBounded = deps.execBounded ?? defaultExecBounded;
  const startEmulator = deps.startEmulator ?? defaultStartEmulator;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms)));

  const args = parseArgs(argv);
  if (!args || (args.mode !== 'probe' && args.mode !== 'run')) {
    return makeUnavailable('run', 'runtime_unavailable');
  }
  const mode = args.mode;

  const payload = deps.stdinPayload !== undefined ? deps.stdinPayload : readStdinJson(fsImpl);
  const inputs = isPlainObject(payload) ? validateInputs(payload.inputs) : null;
  if (!inputs) {
    return makeUnavailable(mode, 'runtime_unavailable');
  }
  if (mode === 'probe' && inputs.fixtureName !== 'known_ready') {
    return makeUnknown(mode, 'contradictory_observation');
  }

  const expectedSerial = `emulator-${inputs.emulatorPort}`;

  const canonicalScratchDir = resolveScratchDir(fsImpl, args.scratchDir, env, args.fixturePath);
  if (!canonicalScratchDir) {
    return makeUnavailable(mode, 'sandbox_denied');
  }

  const canonicalLibraryDir = verifyRealDirectory(fsImpl, args.libraryDir);
  const envBundle = validateAndDeriveScopedEnv(
    env,
    inputs.scopedAdbPort,
    expectedSerial,
    canonicalScratchDir,
    canonicalLibraryDir,
  );
  if (!envBundle) {
    return makeUnavailable(mode, 'sandbox_denied');
  }
  if (!verifyWritableScratch(fsImpl, canonicalScratchDir)) {
    return makeUnavailable(mode, 'sandbox_denied');
  }

  const verifiedLibraries = verifyPinnedLibraries(
    fsImpl,
    canonicalLibraryDir,
    inputs.requiredLibraries,
  );
  if (!verifiedLibraries) {
    return makeUnavailable(mode, 'dependency_unavailable');
  }

  const canonicalEmulatorBin = verifyRegularFile(fsImpl, args.emulatorBin, {
    requireExecutable: true,
    expectedDigest: inputs.emulatorDigest,
  });
  const canonicalAdbBin = verifyRegularFile(fsImpl, args.adbBin, {
    requireExecutable: true,
    expectedDigest: inputs.adbDigest,
  });
  const canonicalAvdImage = verifyRegularFile(fsImpl, args.avdImage, {
    requireExecutable: false,
    expectedDigest: inputs.avdImageDigest,
  });
  if (!canonicalEmulatorBin || !canonicalAdbBin || !canonicalAvdImage) {
    return makeUnavailable(mode, 'runtime_unavailable');
  }

  const fixtureObj = readAndVerifyFixture(
    fsImpl,
    args.fixturePath,
    inputs.fixtureDigest,
    inputs.fixtureName,
  );
  if (!fixtureObj) {
    return makeUnavailable(mode, 'fixture_unavailable');
  }

  const { adbEnv, emulatorEnv } = envBundle;
  const adbPortArgs = ['-P', String(inputs.scopedAdbPort)];
  const overallTimeoutMs = resolveOverallTimeoutMs(payload);
  const teardownBudgetMs = resolveTeardownBudgetMs(overallTimeoutMs);
  const startMs = now();
  const operationDeadlineMs = startMs + (overallTimeoutMs - teardownBudgetMs);

  const remainingOpMs = () => Math.max(0, operationDeadlineMs - now());
  const childOpTimeoutMs = () => Math.max(1, Math.min(DEFAULT_CHILD_TIMEOUT_MS, remainingOpMs()));

  let adbServerOwned = false;
  let emulatorLaunched = false;
  let emulatorHandle = null;
  let ownedDeviceVerified = false;
  let intentionalShutdown = false;
  let emulatorTeardownFailed = false;
  let adbTeardownFailed = false;
  let primaryResult = null;

  const assertEmulatorAlive = () => {
    if (intentionalShutdown || !emulatorLaunched || !emulatorHandle) {
      return true;
    }
    if (emulatorHandle.outputTruncated) {
      primaryResult = makeUnknown(mode, 'contradictory_observation');
      return false;
    }
    if (emulatorHandle.error) {
      primaryResult = makeUnknown(mode, 'contradictory_observation');
      return false;
    }
    if (emulatorHandle.exited) {
      primaryResult = emulatorHandle.reaped
        ? makeUnavailable(mode, 'runtime_unavailable')
        : makeUnknown(mode, 'contradictory_observation');
      return false;
    }
    return true;
  };

  try {
    // Verify actual observed emulator version with LD_LIBRARY_PATH bound before launching.
    const versionRes = await execBounded(canonicalEmulatorBin, ['-version'], {
      env: emulatorEnv,
      timeoutMs: childOpTimeoutMs(),
      maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
    });
    if (isSuspectExecResult(versionRes) || hasUnrequestedSignal(versionRes)) {
      primaryResult = makeUnknown(mode, 'contradictory_observation');
    } else if (versionRes.timedOut) {
      primaryResult = makeUnavailable(mode, 'execution_timed_out');
    } else if (versionRes.exitCode !== 0) {
      primaryResult = makeUnavailable(mode, 'runtime_unavailable');
    } else {
      const observedEmulatorVersion = parseEmulatorVersion(versionRes.stdout);
      if (observedEmulatorVersion !== inputs.emulatorVersion) {
        primaryResult = makeUnavailable(mode, 'runtime_unavailable');
      } else {
        // Explicitly start a fresh scoped ADB daemon; refuse preexisting servers without killing them.
        const startServerRes = await execBounded(
          canonicalAdbBin,
          [...adbPortArgs, 'start-server'],
          {
            env: adbEnv,
            timeoutMs: childOpTimeoutMs(),
            maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
          },
        );
        if (isSuspectExecResult(startServerRes) || hasUnrequestedSignal(startServerRes)) {
          primaryResult = makeUnknown(mode, 'contradictory_observation');
        } else if (startServerRes.timedOut) {
          primaryResult = makeUnavailable(mode, 'execution_timed_out');
        } else if (startServerRes.exitCode !== 0) {
          primaryResult = makeUnavailable(mode, 'runtime_unavailable');
        } else if (!didStartNewAdbDaemon(startServerRes, inputs.scopedAdbPort)) {
          primaryResult = makeUnavailable(mode, 'sandbox_denied');
        } else {
          adbServerOwned = true;
          // Ensure no preexisting device exists on our newly owned ADB server BEFORE launching emulator.
          const preDevicesRes = await execBounded(canonicalAdbBin, [...adbPortArgs, 'devices'], {
            env: adbEnv,
            timeoutMs: childOpTimeoutMs(),
            maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
          });
          if (isSuspectExecResult(preDevicesRes) || hasUnrequestedSignal(preDevicesRes)) {
            primaryResult = makeUnknown(mode, 'contradictory_observation');
          } else if (preDevicesRes.timedOut) {
            primaryResult = makeUnavailable(mode, 'execution_timed_out');
          } else if (preDevicesRes.exitCode !== 0) {
            primaryResult = makeUnavailable(mode, 'runtime_unavailable');
          } else {
            const preDevices = parseAdbDevicesOutput(preDevicesRes.stdout);
            if (!preDevices) {
              primaryResult = makeUnknown(mode, 'contradictory_observation');
            } else if (preDevices.length > 0) {
              primaryResult = makeUnavailable(mode, 'sandbox_denied');
            } else {
              emulatorHandle = startEmulator(
                canonicalEmulatorBin,
                [
                  '-no-window',
                  '-no-audio',
                  '-no-boot-anim',
                  '-read-only',
                  '-no-snapshot-load',
                  '-no-snapshot-save',
                  '-system',
                  canonicalAvdImage,
                  '-avd',
                  inputs.avdName,
                  '-port',
                  String(inputs.emulatorPort),
                ],
                {
                  env: emulatorEnv,
                  maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
                },
              );
              if (!emulatorHandle || typeof emulatorHandle.kill !== 'function') {
                primaryResult = makeUnknown(mode, 'contradictory_observation');
              } else {
                emulatorLaunched = true;
                let booted = false;

                while (now() < operationDeadlineMs) {
                  if (!assertEmulatorAlive()) break;

                  const devicesRes = await execBounded(
                    canonicalAdbBin,
                    [...adbPortArgs, 'devices'],
                    {
                      env: adbEnv,
                      timeoutMs: childOpTimeoutMs(),
                      maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
                    },
                  );
                  const devicesFailure = classifyChildFailure(
                    mode,
                    devicesRes,
                    assertEmulatorAlive,
                  );
                  if (devicesFailure !== undefined) {
                    if (devicesFailure !== null) primaryResult = devicesFailure;
                    break;
                  }

                  const devices = parseAdbDevicesOutput(devicesRes.stdout);
                  if (!devices) {
                    primaryResult = makeUnknown(mode, 'contradictory_observation');
                    break;
                  }
                  if (!assertEmulatorAlive()) break;
                  if (devices.length === 0) {
                    const waitMs = Math.min(DEFAULT_POLL_INTERVAL_MS, remainingOpMs());
                    if (waitMs <= 0) break;
                    await sleep(waitMs);
                    if (!assertEmulatorAlive()) break;
                    continue;
                  }
                  if (devices.length !== 1 || devices[0].serial !== expectedSerial) {
                    primaryResult = makeUnavailable(mode, 'sandbox_denied');
                    break;
                  }
                  if (devices[0].state !== 'device') {
                    if (devices[0].state !== 'offline') {
                      primaryResult = makeUnavailable(mode, 'sandbox_denied');
                      break;
                    }
                    const waitMs = Math.min(DEFAULT_POLL_INTERVAL_MS, remainingOpMs());
                    if (waitMs <= 0) break;
                    await sleep(waitMs);
                    if (!assertEmulatorAlive()) break;
                    continue;
                  }

                  ownedDeviceVerified = true;
                  if (!assertEmulatorAlive()) break;
                  const bootPropRes = await execBounded(
                    canonicalAdbBin,
                    [
                      ...adbPortArgs,
                      '-s',
                      expectedSerial,
                      'shell',
                      'getprop',
                      'sys.boot_completed',
                    ],
                    {
                      env: adbEnv,
                      timeoutMs: childOpTimeoutMs(),
                      maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
                    },
                  );
                  const bootPropFailure = classifyChildFailure(
                    mode,
                    bootPropRes,
                    assertEmulatorAlive,
                  );
                  if (bootPropFailure !== undefined) {
                    if (bootPropFailure !== null) primaryResult = bootPropFailure;
                    break;
                  }
                  const bootPropStdout = inspectExecStdout(bootPropRes);
                  const bootPropTrimmed = bootPropStdout.valid ? bootPropStdout.text.trim() : null;
                  if (
                    bootPropTrimmed !== '' &&
                    bootPropTrimmed !== '0' &&
                    bootPropTrimmed !== '1'
                  ) {
                    primaryResult = makeUnknown(mode, 'contradictory_observation');
                    break;
                  }
                  if (!assertEmulatorAlive()) break;
                  if (bootPropTrimmed === '1') {
                    booted = true;
                    break;
                  }
                  const waitMs = Math.min(DEFAULT_POLL_INTERVAL_MS, remainingOpMs());
                  if (waitMs <= 0) break;
                  await sleep(waitMs);
                  if (!assertEmulatorAlive()) break;
                }

                if (primaryResult === null && !assertEmulatorAlive()) {
                  // primaryResult populated by assertEmulatorAlive.
                } else if (!booted && primaryResult === null) {
                  primaryResult = makeUnavailable(mode, 'execution_timed_out');
                }

                if (booted && primaryResult === null && assertEmulatorAlive()) {
                  const bootElapsedMs = Math.max(0, now() - startMs);
                  const instrRes = await execBounded(
                    canonicalAdbBin,
                    [
                      ...adbPortArgs,
                      '-s',
                      expectedSerial,
                      'shell',
                      'am',
                      'instrument',
                      '-w',
                      '-r',
                      '-e',
                      'p4_mode',
                      mode,
                      '-e',
                      'fixtureName',
                      inputs.fixtureName,
                      '-e',
                      'fixtureId',
                      fixtureObj.fixtureId,
                      '-e',
                      'fixtureDigest',
                      inputs.fixtureDigest,
                      inputs.instrumentationComponent,
                    ],
                    {
                      env: adbEnv,
                      timeoutMs: childOpTimeoutMs(),
                      maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
                    },
                  );
                  const buildRunObservation = (assertions) => ({
                    trusted: true,
                    emulatorVersion: observedEmulatorVersion,
                    emulatorDigest: inputs.emulatorDigest,
                    avdImageDigest: inputs.avdImageDigest,
                    requiredLibraries: verifiedLibraries,
                    fixtureName: inputs.fixtureName,
                    fixtureDigest: inputs.fixtureDigest,
                    emulatorBooted: true,
                    bootElapsedMs,
                    scopedPrivateAdb: true,
                    hostAdbAccessed: false,
                    physicalOrSharedDeviceAttached: false,
                    observedDeviceSerial: expectedSerial,
                    observedDeviceCount: 1,
                    fixtureReady: true,
                    assertions,
                  });
                  const instrStdoutInfo = inspectExecStdout(instrRes);
                  const parsedAssertions =
                    instrRes &&
                    !instrRes.outputTruncated &&
                    instrStdoutInfo.valid &&
                    instrStdoutInfo.hasContent
                      ? parseInstrumentationOutput(instrStdoutInfo.text, fixtureObj, inputs)
                      : null;
                  const isRetainedFailure =
                    mode === 'run' &&
                    parsedAssertions !== null &&
                    parsedAssertions.some((entry) => entry.passed === false);

                  if (isRetainedFailure) {
                    primaryResult = buildRunObservation(parsedAssertions);
                  } else {
                    const instrFailure = classifyChildFailure(mode, instrRes, assertEmulatorAlive);
                    if (instrFailure !== undefined) {
                      if (instrFailure !== null) primaryResult = instrFailure;
                    } else if (!parsedAssertions) {
                      primaryResult = makeUnknown(mode, 'contradictory_observation');
                    } else if (
                      mode === 'probe' &&
                      (inputs.fixtureName !== 'known_ready' ||
                        !parsedAssertions.every((entry) => entry.passed))
                    ) {
                      primaryResult = makeUnknown(mode, 'contradictory_observation');
                    } else if (!assertEmulatorAlive()) {
                      // Unexpected emulator exit/error during instrumentation with otherwise normal child.
                    } else if (mode === 'probe') {
                      const evidenceDigest = sha256Hex(
                        JSON.stringify({
                          adbDigest: inputs.adbDigest,
                          avdImageDigest: inputs.avdImageDigest,
                          emulatorDigest: inputs.emulatorDigest,
                          emulatorVersion: observedEmulatorVersion,
                          fixtureDigest: inputs.fixtureDigest,
                          fixtureId: fixtureObj.fixtureId,
                          librariesCount: verifiedLibraries.length,
                          observedDeviceSerial: expectedSerial,
                          scopedAdbPort: inputs.scopedAdbPort,
                          bootCompleted: true,
                          fixtureVerified: true,
                          scratchWritable: true,
                        }),
                      );
                      primaryResult = { ready: true, evidenceDigest };
                    } else {
                      primaryResult = buildRunObservation(parsedAssertions);
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  } catch (err) {
    primaryResult = makeUnknown(mode, 'contradictory_observation', 'unexpected_driver_error');
    void err;
  } finally {
    intentionalShutdown = true;
    const teardownDeadlineMs = now() + teardownBudgetMs;
    const teardownRemainingMs = () => Math.max(1, teardownDeadlineMs - now());

    if (emulatorLaunched && emulatorHandle) {
      if (ownedDeviceVerified && !emulatorHandle.exited) {
        try {
          const emuKillRes = await execBounded(
            canonicalAdbBin,
            [...adbPortArgs, '-s', expectedSerial, 'emu', 'kill'],
            {
              env: adbEnv,
              timeoutMs: teardownRemainingMs(),
              maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
            },
          );
          if (
            isSuspectExecResult(emuKillRes) ||
            emuKillRes.exitCode !== 0 ||
            emuKillRes.timedOut ||
            hasAbnormalSignal(emuKillRes)
          ) {
            emulatorTeardownFailed = true;
          }
        } catch (teardownErr) {
          emulatorTeardownFailed = true;
          void teardownErr;
        }
      }

      if (!emulatorHandle.exited) {
        emulatorHandle.kill('SIGTERM');
        const exitedTerm = await awaitWithTimeout(
          emulatorHandle.exitPromise,
          Math.max(1, Math.floor(teardownRemainingMs() / 2)),
        );
        if (!exitedTerm && !emulatorHandle.exited) {
          emulatorHandle.kill('SIGKILL');
          await awaitWithTimeout(emulatorHandle.exitPromise, teardownRemainingMs());
        }
      }

      if (
        !emulatorHandle.exited ||
        !emulatorHandle.reaped ||
        emulatorHandle.outputTruncated ||
        Boolean(emulatorHandle.error)
      ) {
        emulatorTeardownFailed = true;
      }
    }

    if (adbServerOwned) {
      try {
        const killServerRes = await execBounded(canonicalAdbBin, [...adbPortArgs, 'kill-server'], {
          env: adbEnv,
          timeoutMs: teardownRemainingMs(),
          maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
        });
        if (
          isSuspectExecResult(killServerRes) ||
          killServerRes.exitCode !== 0 ||
          killServerRes.timedOut ||
          hasAbnormalSignal(killServerRes)
        ) {
          adbTeardownFailed = true;
        }
      } catch (teardownErr) {
        adbTeardownFailed = true;
        void teardownErr;
      }
    }
  }

  if (emulatorTeardownFailed || adbTeardownFailed) {
    const diagnosticCode = emulatorTeardownFailed
      ? 'emulator_teardown_failed'
      : 'adb_server_teardown_failed';
    if (mode === 'run' && isVerifiedAssertionFailure(primaryResult)) {
      return { ...primaryResult, diagnosticCode };
    }
    return makeUnknown(mode, 'contradictory_observation', diagnosticCode);
  }

  return primaryResult ?? makeUnknown(mode, 'contradictory_observation', 'unexpected_driver_error');
}

function isMainModule() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const fallbackMode = process.argv.includes('--mode=probe') ? 'probe' : 'run';
  runP4AndroidDriver()
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((err) => {
      void err;
      process.stdout.write(
        `${JSON.stringify(makeUnknown(fallbackMode, 'contradictory_observation', 'unexpected_driver_error'))}\n`,
      );
    });
}
