import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  createLinuxCgroupBwrapBoundary,
  validateApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../../src/adapters/verification-profiles';
import { type P4PinnedLibrary } from '../../../verification-packs/android/p4-evidence';
import {
  getP4SyntheticFixture,
  materializeReadOnlyP4Fixture,
} from '../../../verification-packs/android/p4-fixtures';
import {
  P4_CHECK_ID,
  P4_DEFAULT_SANDBOX_BOUNDARY,
  P4_EXECUTOR_REF,
  P4_PROBE_REF,
  P4_PROFILE_VERSION,
  assertAndroidSpecialistBoundary,
  computeAndroidRuntimeDigest,
  createP4ApprovedManifest,
  createP4ProbeRegistry,
  installP4PackManifest,
} from '../../../verification-packs/android/p4-manifest';
import { executeP4IsolatedAndroidRun } from '../../../verification-packs/android/p4-runner';

interface P4DriverResult {
  readonly ready?: boolean;
  readonly outcome?: string;
  readonly unavailable?: boolean;
  readonly unknown?: boolean;
  readonly reason?: string;
  readonly diagnosticCode?: string;
  readonly evidenceDigest?: string;
  readonly trusted?: boolean;
  readonly emulatorVersion?: string;
  readonly assertions?: readonly {
    readonly assertionId: string;
    readonly expected: string;
    readonly actual: string;
    readonly passed: boolean;
  }[];
}

type RunP4AndroidDriverFn = (deps?: Record<string, unknown>) => Promise<P4DriverResult>;

interface ExecBoundedResult {
  readonly exitCode: number | null;
  readonly signal?: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly outputTruncated: boolean;
  readonly reaped: boolean;
  readonly error?: Error | null;
  readonly killFailed?: boolean;
}

type DefaultExecBoundedFn = (
  command: string,
  args: readonly string[],
  options?: Record<string, unknown>,
) => Promise<ExecBoundedResult>;

const DRIVER_MODULE_URL = new URL(
  '../../../verification-packs/android/scripts/p4-android-driver.mjs',
  import.meta.url,
).href;

async function loadRunP4AndroidDriver(): Promise<RunP4AndroidDriverFn> {
  const mod = (await import(DRIVER_MODULE_URL)) as { runP4AndroidDriver: RunP4AndroidDriverFn };
  return mod.runP4AndroidDriver;
}

async function loadDefaultExecBounded(): Promise<DefaultExecBoundedFn> {
  const mod = (await import(DRIVER_MODULE_URL)) as { defaultExecBounded: DefaultExecBoundedFn };
  return mod.defaultExecBounded;
}

const EMULATOR_VERSION = '35.1.21';
const EMULATOR_DIGEST = '1'.repeat(64);
const ADB_DIGEST = '5'.repeat(64);
const AVD_IMAGE_DIGEST = '2'.repeat(64);
const AVD_NAME = 'p4-synthetic-avd';
const EMULATOR_PORT = 5554;
const EXPECTED_SERIAL = `emulator-${EMULATOR_PORT}`;
const INSTRUMENTATION_COMPONENT =
  'synthetic.fixture.p4/synthetic.fixture.p4.P4FixtureInstrumentation';
const SCOPED_ADB_PORT = 15554;
const EMULATOR_BIN = '/opt/android-sdk/emulator/emulator';
const ADB_BIN = '/opt/android-sdk/platform-tools/adb';
const AVD_IMAGE_PATH = '/opt/android-sdk/avd/system.img';
const LIBRARY_DIR = '/opt/android-sdk/emulator/lib64';
const PROBE_FIXTURE_PATH = '/opt/android-sdk/fixtures/p4-known-ready.json';

const REQUIRED_LIBS: readonly P4PinnedLibrary[] = Object.freeze([
  Object.freeze({ name: 'libc++.so', version: '17.0.6', digest: '3'.repeat(64) }),
  Object.freeze({ name: 'libvulkan.so.1', version: '1.3.280', digest: '4'.repeat(64) }),
]);

function sha256Of(text: string): string {
  // Deterministic content digest helper used only for synthetic in-memory driver doubles.
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeSpecialistBoundary(
  overrides: Partial<ApprovedSandboxBoundary> = {},
  launchImpl?: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
): ApprovedSandboxBoundary {
  return {
    id: P4_DEFAULT_SANDBOX_BOUNDARY,
    supportsNetworkModes: ['loopback_isolated'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 4096,
    maxCpus: 4,
    maxPidsLimit: 256,
    maxOutputBytes: 128 * 1024,
    runBounded:
      launchImpl ??
      (async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: '{}',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      })),
    ...overrides,
  };
}

function makeReadyManifest() {
  const fixture = getP4SyntheticFixture('known_ready');
  return createP4ApprovedManifest({
    emulatorVersion: EMULATOR_VERSION,
    emulatorDigest: EMULATOR_DIGEST,
    adbDigest: ADB_DIGEST,
    avdImageDigest: AVD_IMAGE_DIGEST,
    avdName: AVD_NAME,
    emulatorPort: EMULATOR_PORT,
    instrumentationComponent: INSTRUMENTATION_COMPONENT,
    requiredLibraries: REQUIRED_LIBS,
    scopedAdbPort: SCOPED_ADB_PORT,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
  });
}

function makeFailingManifest() {
  const fixture = getP4SyntheticFixture('assertion_failing');
  return createP4ApprovedManifest({
    emulatorVersion: EMULATOR_VERSION,
    emulatorDigest: EMULATOR_DIGEST,
    adbDigest: ADB_DIGEST,
    avdImageDigest: AVD_IMAGE_DIGEST,
    avdName: AVD_NAME,
    emulatorPort: EMULATOR_PORT,
    instrumentationComponent: INSTRUMENTATION_COMPONENT,
    requiredLibraries: REQUIRED_LIBS,
    scopedAdbPort: SCOPED_ADB_PORT,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
  });
}

function makeReadyObservationJson() {
  const fixture = getP4SyntheticFixture('known_ready');
  return JSON.stringify({
    trusted: true,
    emulatorVersion: EMULATOR_VERSION,
    emulatorDigest: EMULATOR_DIGEST,
    avdImageDigest: AVD_IMAGE_DIGEST,
    requiredLibraries: REQUIRED_LIBS,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    emulatorBooted: true,
    bootElapsedMs: 1200,
    scopedPrivateAdb: true,
    hostAdbAccessed: false,
    physicalOrSharedDeviceAttached: false,
    observedDeviceSerial: EXPECTED_SERIAL,
    observedDeviceCount: 1,
    fixtureReady: true,
    assertions: fixture.payload.assertions.map((entry) => ({
      assertionId: entry.assertionId,
      passed: entry.fixtureValue === entry.expected,
      expected: entry.expected,
      actual: entry.fixtureValue,
    })),
  });
}

function makeFailingObservationJson() {
  const fixture = getP4SyntheticFixture('assertion_failing');
  return JSON.stringify({
    trusted: true,
    emulatorVersion: EMULATOR_VERSION,
    emulatorDigest: EMULATOR_DIGEST,
    avdImageDigest: AVD_IMAGE_DIGEST,
    requiredLibraries: REQUIRED_LIBS,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    emulatorBooted: true,
    bootElapsedMs: 1350,
    scopedPrivateAdb: true,
    hostAdbAccessed: false,
    physicalOrSharedDeviceAttached: false,
    observedDeviceSerial: EXPECTED_SERIAL,
    observedDeviceCount: 1,
    fixtureReady: true,
    assertions: fixture.payload.assertions.map((entry) => ({
      assertionId: entry.assertionId,
      passed: entry.fixtureValue === entry.expected,
      expected: entry.expected,
      actual: entry.fixtureValue,
    })),
  });
}

function getArgValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === flag) return args[i + 1];
  }
  return undefined;
}

function getInstrumentExtra(args: readonly string[], key: string): string | undefined {
  for (let i = 0; i < args.length - 2; i += 1) {
    if (args[i] === '-e' && args[i + 1] === key) return args[i + 2];
  }
  return undefined;
}

function formatInstrumentationResult(params: {
  fixtureName: string;
  fixtureId: string;
  fixtureDigest: string;
  assertions: readonly { assertionId: string; actual: string }[];
  extraResultLines?: readonly string[];
  code?: string;
}): string {
  const lines = [
    `INSTRUMENTATION_STATUS: id=P4FixtureInstrumentation`,
    `INSTRUMENTATION_STATUS: fixtureId=${params.fixtureId}`,
    `INSTRUMENTATION_STATUS_CODE: 1`,
    `INSTRUMENTATION_RESULT: fixtureName=${params.fixtureName}`,
    `INSTRUMENTATION_RESULT: fixtureId=${params.fixtureId}`,
    `INSTRUMENTATION_RESULT: fixtureDigest=${params.fixtureDigest}`,
    `INSTRUMENTATION_RESULT: assertionsJson=${JSON.stringify(params.assertions)}`,
    ...(params.extraResultLines ?? []),
    `INSTRUMENTATION_CODE: ${params.code ?? '-1'}`,
  ];
  return `${lines.join('\n')}\n`;
}

interface ExecCallRecord {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
}

interface MockDriverOptions {
  readonly mode: 'probe' | 'run';
  readonly fixtureName?: 'known_ready' | 'assertion_failing';
  readonly env?: Record<string, string>;
  readonly missingLibrary?: boolean;
  readonly missingAvdImage?: boolean;
  readonly missingFixture?: boolean;
  readonly swappedAdbContent?: string;
  readonly observedEmulatorVersion?: string;
  readonly emulatorVersionInput?: string;
  readonly libVersionOverride?: string;
  readonly avdContent?: string;
  readonly forbidReadFileSyncOnImage?: boolean;
  readonly preexistingDeviceOutput?: string;
  readonly preexistingServer?: boolean;
  readonly adbStartServerStdout?: string;
  readonly adbStartServerStderr?: string;
  readonly adbStartServerExitCode?: number;
  readonly initialDevicesExitCode?: number;
  readonly killEmulatorDuringDevices?: boolean;
  readonly killEmulatorDuringGetprop?: boolean;
  readonly killEmulatorDuringInstrument?: boolean;
  readonly killEmulatorUnreaped?: boolean;
  readonly emulatorErrorOnStart?: boolean;
  readonly emulatorErrorDuringGetprop?: boolean;
  readonly emulatorErrorDuringGetpropWithoutClose?: boolean;
  readonly emulatorErrorDuringEmuKill?: boolean;
  readonly emulatorErrorDuringEmuKillWithoutClose?: boolean;
  readonly libraryMetadataOverride?: Record<string, { version: string; digest: string }> | null;
  readonly avdImageRealpathOverride?: string;
  readonly bootFails?: boolean;
  readonly earlyExitCode?: number;
  readonly emulatorOutputTruncated?: boolean;
  readonly emulatorUnreaped?: boolean;
  readonly emulatorRefusesKill?: boolean;
  readonly deviceListOutput?: string;
  readonly devicePollsBeforeReady?: number;
  readonly bootPollsBeforeReady?: number;
  readonly observedAssertionValues?: Record<string, string>;
  readonly instrumentationStdoutOverride?: string;
  readonly instrumentationExitCode?: number | null;
  readonly instrumentationSignal?: string | null;
  readonly instrumentationTimedOut?: boolean;
  readonly instrumentationTruncated?: boolean;
  readonly instrumentationUnreaped?: boolean;
  readonly instrumentationError?: Error;
  readonly instrumentationKillFailed?: boolean;
  readonly instrumentationThrows?: boolean;
  readonly versionResultOverride?: Record<string, unknown>;
  readonly startServerResultOverride?: Record<string, unknown>;
  readonly preDevicesResultOverride?: Record<string, unknown>;
  readonly devicesResultOverride?: Record<string, unknown>;
  readonly getpropResultOverride?: Record<string, unknown>;
  readonly emuKillResultOverride?: Record<string, unknown>;
  readonly adbKillServerResultOverride?: Record<string, unknown>;
  readonly unlinkThrows?: boolean;
  readonly openExclThrows?: boolean;
  readonly emuKillFails?: boolean;
  readonly emuKillTruncated?: boolean;
  readonly adbKillServerFails?: boolean;
  readonly adbKillServerTruncated?: boolean;
  readonly includeAvdArg?: boolean;
  readonly includeFixtureArg?: boolean;
  readonly timeoutMs?: number;
}

function createInMemoryDriverHarness(options: MockDriverOptions) {
  const readyFixture = getP4SyntheticFixture('known_ready');
  const failingFixture = getP4SyntheticFixture('assertion_failing');
  const selectedFixture =
    options.fixtureName === 'assertion_failing' ? failingFixture : readyFixture;
  const fixtureByName = new Map([
    [readyFixture.name, readyFixture],
    [failingFixture.name, failingFixture],
  ]);

  const emuContent = 'emu-bin';
  const adbContent = 'adb-bin';
  const avdContent = options.avdContent ?? 'avd-img';
  const lib1Content = 'lib-cpp';
  const lib2Content = 'lib-vulkan';
  const emuDigest = sha256Of(emuContent);
  const adbDigest = sha256Of(adbContent);
  const avdDigest = sha256Of(avdContent);
  const libs = [
    {
      name: 'libc++.so',
      version: options.libVersionOverride ?? '17.0.6',
      digest: sha256Of(lib1Content),
    },
    { name: 'libvulkan.so.1', version: '1.3.280', digest: sha256Of(lib2Content) },
  ];

  const files = new Map<string, { content: Buffer; mode: number }>([
    [EMULATOR_BIN, { content: Buffer.from(emuContent, 'utf8'), mode: 0o755 }],
    [
      ADB_BIN,
      { content: Buffer.from(options.swappedAdbContent ?? adbContent, 'utf8'), mode: 0o755 },
    ],
    [`${LIBRARY_DIR}/libc++.so`, { content: Buffer.from(lib1Content, 'utf8'), mode: 0o644 }],
    [`${LIBRARY_DIR}/libvulkan.so.1`, { content: Buffer.from(lib2Content, 'utf8'), mode: 0o644 }],
  ]);
  const defaultLibMeta = {
    'libc++.so': { version: '17.0.6', digest: sha256Of(lib1Content) },
    'libvulkan.so.1': { version: '1.3.280', digest: sha256Of(lib2Content) },
  };
  if (options.libraryMetadataOverride !== null) {
    files.set(`${LIBRARY_DIR}/libraries.manifest.json`, {
      content: Buffer.from(
        JSON.stringify(options.libraryMetadataOverride ?? defaultLibMeta),
        'utf8',
      ),
      mode: 0o444,
    });
  }
  if (options.missingLibrary) {
    files.delete(`${LIBRARY_DIR}/libvulkan.so.1`);
  }
  if (!options.missingAvdImage) {
    files.set(AVD_IMAGE_PATH, { content: Buffer.from(avdContent, 'utf8'), mode: 0o444 });
  }
  if (!options.missingFixture) {
    files.set(PROBE_FIXTURE_PATH, {
      content: Buffer.from(selectedFixture.serializedJson, 'utf8'),
      mode: 0o444,
    });
  }

  const dirs = new Set<string>(['/work', LIBRARY_DIR, '/opt/android-sdk/fixtures']);
  const fds = new Map<number, { path: string; content: Buffer; offset: number }>();
  let nextFd = 10;
  const unlinkedPaths: string[] = [];
  const readSyncCallsByPath = new Map<string, number>();
  const readFileSyncCallsByPath = new Map<string, number>();
  const execCalls: ExecCallRecord[] = [];
  const startedEmulators: {
    cmd: string;
    args: readonly string[];
    env: Record<string, string>;
    signals: string[];
  }[] = [];

  let emulatorRunning = false;
  let emulatorReaped = false;
  let emulatorExited = false;
  let emulatorKilledByAdb = false;
  let adbServerStopped = false;
  let devicePollCount = 0;
  let bootPollCount = 0;
  let fakeNowMs = 1_000;
  let activeEmulatorHandle: { error: Error | null; exited: boolean } | undefined;
  let blockAutoCloseOnKill = false;
  let resolveExit:
    | ((v: {
        exitCode: number | null;
        signal: string | null;
        reaped: boolean;
        outputTruncated: boolean;
        error: Error | null;
      }) => void)
    | undefined;

  const fsDouble = {
    constants: { O_RDONLY: 0, O_WRONLY: 1, O_CREAT: 64, O_EXCL: 128, O_NOFOLLOW: 131072 },
    lstatSync(p: string) {
      if (dirs.has(p)) {
        return {
          isSymbolicLink: () => false,
          isDirectory: () => true,
          isFile: () => false,
          mode: 0o700,
          size: 0,
        };
      }
      const f = files.get(p);
      if (f) {
        return {
          isSymbolicLink: () => false,
          isDirectory: () => false,
          isFile: () => true,
          mode: f.mode,
          size: f.content.byteLength,
        };
      }
      const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
    realpathSync(p: string) {
      if (p === AVD_IMAGE_PATH && options.avdImageRealpathOverride) {
        return options.avdImageRealpathOverride;
      }
      if (dirs.has(p) || files.has(p)) return p;
      const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
    openSync(p: string, flags: number) {
      if (flags & 128) {
        if (options.openExclThrows) {
          const err = new Error(`EEXIST: ${p}`) as NodeJS.ErrnoException;
          err.code = 'EEXIST';
          throw err;
        }
        const fd = nextFd++;
        fds.set(fd, { path: p, content: Buffer.alloc(0), offset: 0 });
        return fd;
      }
      const f = files.get(p);
      if (!f) {
        const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      const fd = nextFd++;
      fds.set(fd, { path: p, content: f.content, offset: 0 });
      return fd;
    },
    fstatSync(fd: number) {
      if (!fds.has(fd)) throw new Error('EBADF');
      return { isFile: () => true };
    },
    readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null) {
      const entry = fds.get(fd);
      if (!entry) throw new Error('EBADF');
      readSyncCallsByPath.set(entry.path, (readSyncCallsByPath.get(entry.path) ?? 0) + 1);
      const pos = position === null ? entry.offset : position;
      if (pos >= entry.content.byteLength) return 0;
      const bytesToCopy = Math.min(length, entry.content.byteLength - pos);
      entry.content.copy(buffer, offset, pos, pos + bytesToCopy);
      entry.offset = pos + bytesToCopy;
      return bytesToCopy;
    },
    readFileSync(fd: number) {
      const entry = fds.get(fd);
      if (!entry) throw new Error('EBADF');
      readFileSyncCallsByPath.set(entry.path, (readFileSyncCallsByPath.get(entry.path) ?? 0) + 1);
      if (options.forbidReadFileSyncOnImage && entry.path === AVD_IMAGE_PATH) {
        throw new Error('readFileSync must not be used to hash large avdImage');
      }
      return entry.content;
    },
    writeSync(fd: number, buf: Buffer) {
      const entry = fds.get(fd);
      if (!entry) throw new Error('EBADF');
      entry.content = Buffer.from(buf);
      return buf.byteLength;
    },
    closeSync(fd: number) {
      fds.delete(fd);
    },
    unlinkSync(p: string) {
      unlinkedPaths.push(p);
      if (options.unlinkThrows) {
        const err = new Error('EPERM unlink') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }
      files.delete(p);
    },
  };

  const startEmulator = (
    cmd: string,
    args: readonly string[],
    opts: { env: Record<string, string>; maxOutputBytes: number },
  ) => {
    const signals: string[] = [];
    startedEmulators.push({ cmd, args: [...args], env: { ...opts.env }, signals });
    emulatorRunning = true;

    const handle = {
      exited: false,
      exitCode: null as number | null,
      signal: null as string | null,
      outputTruncated: Boolean(options.emulatorOutputTruncated),
      reaped: false,
      error: null as Error | null,
      exitPromise: new Promise<{
        exitCode: number | null;
        signal: string | null;
        reaped: boolean;
        outputTruncated: boolean;
        error: Error | null;
      }>((resolve) => {
        resolveExit = (result) => {
          handle.exited = true;
          handle.exitCode = result.exitCode;
          handle.signal = result.signal;
          handle.reaped = result.reaped;
          handle.outputTruncated = handle.outputTruncated || result.outputTruncated;
          handle.error = handle.error ?? result.error;
          emulatorRunning = false;
          emulatorExited = true;
          emulatorReaped = result.reaped;
          resolve(result);
        };
      }),
      kill(sig = 'SIGTERM') {
        signals.push(sig);
        if (options.emulatorRefusesKill || options.emulatorUnreaped || blockAutoCloseOnKill) {
          return;
        }
        if (!handle.exited) {
          resolveExit?.({
            exitCode: null,
            signal: sig,
            reaped: true,
            outputTruncated: Boolean(options.emulatorOutputTruncated),
            error: handle.error,
          });
        }
      },
    };
    activeEmulatorHandle = handle;

    if (options.emulatorErrorOnStart) {
      handle.error = new Error('emulator start error');
      blockAutoCloseOnKill = true;
    }

    if (options.earlyExitCode !== undefined) {
      resolveExit?.({
        exitCode: options.earlyExitCode,
        signal: null,
        reaped: !options.emulatorUnreaped,
        outputTruncated: Boolean(options.emulatorOutputTruncated),
        error: null,
      });
    }

    return handle;
  };

  const execBounded = async (
    cmd: string,
    args: readonly string[],
    opts: { env?: Record<string, string>; timeoutMs?: number },
  ) => {
    execCalls.push({
      cmd,
      args: [...args],
      env: { ...(opts?.env ?? {}) },
      timeoutMs: opts?.timeoutMs ?? 0,
    });

    if (cmd === EMULATOR_BIN && args.length === 1 && args[0] === '-version') {
      if (options.versionResultOverride) {
        return options.versionResultOverride;
      }
      const ver = options.observedEmulatorVersion ?? EMULATOR_VERSION;
      return {
        exitCode: 0,
        stdout: `Android emulator version ${ver} (build_id 1234567)\n`,
        timedOut: false,
        outputTruncated: false,
        reaped: true,
      };
    }

    if (cmd === ADB_BIN) {
      if (args.includes('start-server')) {
        if (options.startServerResultOverride) {
          return options.startServerResultOverride;
        }
        const exitCode = options.adbStartServerExitCode ?? 0;
        const isPreexisting =
          Boolean(options.preexistingServer) || options.preexistingDeviceOutput !== undefined;
        const defaultStdout = isPreexisting
          ? ''
          : `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n* daemon started successfully\n`;
        return {
          exitCode,
          stdout: options.adbStartServerStdout ?? (exitCode === 0 ? defaultStdout : ''),
          stderr: options.adbStartServerStderr ?? '',
          timedOut: false,
          outputTruncated: false,
          reaped: true,
        };
      }

      if (args.includes('devices')) {
        if (startedEmulators.length === 0) {
          if (options.preDevicesResultOverride) {
            return options.preDevicesResultOverride;
          }
          const exitCode = options.initialDevicesExitCode ?? 0;
          return {
            exitCode,
            stdout:
              exitCode === 0
                ? (options.preexistingDeviceOutput ?? 'List of devices attached\n')
                : '',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
          };
        }
        if (options.killEmulatorDuringDevices) {
          resolveExit?.({
            exitCode: null,
            signal: 'SIGKILL',
            reaped: !options.killEmulatorUnreaped,
            outputTruncated: false,
            error: null,
          });
        }
        if (options.devicesResultOverride) {
          return options.devicesResultOverride;
        }
        devicePollCount += 1;
        if (devicePollCount <= (options.devicePollsBeforeReady ?? 0)) {
          return {
            exitCode: 0,
            stdout: 'List of devices attached\n',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
          };
        }
        return {
          exitCode: 0,
          stdout:
            options.deviceListOutput ?? `List of devices attached\n${EXPECTED_SERIAL}\tdevice\n`,
          timedOut: false,
          outputTruncated: false,
          reaped: true,
        };
      }

      if (args.includes('sys.boot_completed')) {
        if (options.getpropResultOverride) {
          return options.getpropResultOverride;
        }
        if (options.emulatorErrorDuringGetpropWithoutClose && activeEmulatorHandle) {
          activeEmulatorHandle.error = new Error('emulator error during getprop');
          blockAutoCloseOnKill = true;
        } else if (options.emulatorErrorDuringGetprop) {
          resolveExit?.({
            exitCode: null,
            signal: null,
            reaped: true,
            outputTruncated: false,
            error: new Error('emulator error during getprop'),
          });
        } else if (options.killEmulatorDuringGetprop) {
          resolveExit?.({
            exitCode: null,
            signal: 'SIGKILL',
            reaped: !options.killEmulatorUnreaped,
            outputTruncated: false,
            error: null,
          });
        }
        bootPollCount += 1;
        if (options.bootFails || bootPollCount <= (options.bootPollsBeforeReady ?? 0)) {
          return {
            exitCode: 0,
            stdout: '0\n',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
          };
        }
        return {
          exitCode: 0,
          stdout: '1\n',
          timedOut: false,
          outputTruncated: false,
          reaped: true,
        };
      }

      if (args.includes('instrument')) {
        if (options.killEmulatorDuringInstrument) {
          resolveExit?.({
            exitCode: null,
            signal: 'SIGKILL',
            reaped: !options.killEmulatorUnreaped,
            outputTruncated: false,
            error: null,
          });
        }
        if (options.instrumentationThrows) {
          throw new Error('unexpected instrument failure');
        }
        const instrMeta = {
          exitCode:
            options.instrumentationExitCode !== undefined ? options.instrumentationExitCode : 0,
          ...(options.instrumentationSignal !== undefined
            ? { signal: options.instrumentationSignal }
            : {}),
          timedOut: Boolean(options.instrumentationTimedOut),
          outputTruncated: Boolean(options.instrumentationTruncated),
          reaped: !options.instrumentationUnreaped,
          ...(options.instrumentationError !== undefined
            ? { error: options.instrumentationError }
            : {}),
          ...(options.instrumentationKillFailed !== undefined
            ? { killFailed: options.instrumentationKillFailed }
            : {}),
        };
        if (options.instrumentationStdoutOverride !== undefined) {
          return {
            ...instrMeta,
            stdout: options.instrumentationStdoutOverride,
          };
        }
        const reqFixtureName = getInstrumentExtra(args, 'fixtureName') ?? '';
        const reqFixtureId = getInstrumentExtra(args, 'fixtureId') ?? '';
        const reqFixtureDigest = getInstrumentExtra(args, 'fixtureDigest') ?? '';
        const matchedFixture = fixtureByName.get(
          reqFixtureName as 'known_ready' | 'assertion_failing',
        );
        if (
          !matchedFixture ||
          matchedFixture.payload.fixtureId !== reqFixtureId ||
          matchedFixture.contentDigest !== reqFixtureDigest
        ) {
          return {
            exitCode: 0,
            stdout: `INSTRUMENTATION_CODE: 0\n`,
            timedOut: false,
            outputTruncated: false,
            reaped: true,
          };
        }
        const assertions = matchedFixture.payload.assertions.map((a) => ({
          assertionId: a.assertionId,
          actual: options.observedAssertionValues?.[a.assertionId] ?? a.fixtureValue,
        }));
        return {
          ...instrMeta,
          stdout: formatInstrumentationResult({
            fixtureName: matchedFixture.name,
            fixtureId: matchedFixture.payload.fixtureId,
            fixtureDigest: matchedFixture.contentDigest,
            assertions,
          }),
        };
      }

      if (args.includes('emu') && args.includes('kill')) {
        if (options.emuKillResultOverride) {
          return options.emuKillResultOverride;
        }
        const failed = Boolean(options.emuKillFails);
        const truncated = Boolean(options.emuKillTruncated);
        if (options.emulatorErrorDuringEmuKillWithoutClose && activeEmulatorHandle) {
          activeEmulatorHandle.error = new Error('emulator error during emu kill');
          blockAutoCloseOnKill = true;
        } else if (options.emulatorErrorDuringEmuKill) {
          resolveExit?.({
            exitCode: null,
            signal: null,
            reaped: true,
            outputTruncated: false,
            error: new Error('emulator error during emu kill'),
          });
        } else if (
          !failed &&
          !truncated &&
          !options.emulatorRefusesKill &&
          !options.emulatorUnreaped &&
          !blockAutoCloseOnKill
        ) {
          emulatorKilledByAdb = true;
          resolveExit?.({
            exitCode: 0,
            signal: null,
            reaped: true,
            outputTruncated: Boolean(options.emulatorOutputTruncated),
            error: null,
          });
        }
        return {
          exitCode: failed ? 1 : 0,
          stdout: '',
          timedOut: false,
          outputTruncated: truncated,
          reaped: !failed,
        };
      }

      if (args.includes('kill-server')) {
        if (options.adbKillServerResultOverride) {
          return options.adbKillServerResultOverride;
        }
        const failed = Boolean(options.adbKillServerFails);
        const truncated = Boolean(options.adbKillServerTruncated);
        if (!failed && !truncated) {
          adbServerStopped = true;
        }
        return {
          exitCode: failed ? 1 : 0,
          stdout: '',
          timedOut: false,
          outputTruncated: truncated,
          reaped: !failed,
        };
      }
    }

    return { exitCode: 1, stdout: '', timedOut: false, outputTruncated: false, reaped: true };
  };

  const argv = [
    `--mode=${options.mode}`,
    '--emulator-bin',
    EMULATOR_BIN,
    '--adb-bin',
    ADB_BIN,
    '--library-dir',
    LIBRARY_DIR,
    '--scratch-dir',
    '/work',
  ];
  if (options.includeAvdArg !== false) {
    argv.push('--avd-image', AVD_IMAGE_PATH);
  }
  if (options.includeFixtureArg !== false) {
    argv.push('--fixture-path', PROBE_FIXTURE_PATH);
  }

  const stdinPayload = {
    inputs: {
      emulatorVersion: options.emulatorVersionInput ?? EMULATOR_VERSION,
      emulatorDigest: emuDigest,
      adbDigest,
      avdImageDigest: avdDigest,
      avdName: AVD_NAME,
      emulatorPort: EMULATOR_PORT,
      instrumentationComponent: INSTRUMENTATION_COMPONENT,
      requiredLibraries: libs,
      scopedAdbPort: SCOPED_ADB_PORT,
      fixtureName: selectedFixture.name,
      fixtureDigest: selectedFixture.contentDigest,
    },
    resourceBounds: {
      timeoutMs: options.timeoutMs ?? 20_000,
    },
  };

  return {
    argv,
    stdinPayload,
    env: options.env ?? {
      HOME: '/work',
      TMPDIR: '/work',
      ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1',
      ANDROID_ADB_SERVER_PORT: String(SCOPED_ADB_PORT),
    },
    fsDouble,
    startEmulator,
    execBounded,
    now: () => fakeNowMs,
    sleep: async (ms: number) => {
      fakeNowMs += ms;
    },
    unlinkedPaths,
    execCalls,
    get commands() {
      return execCalls.map((c) => `${c.cmd} ${c.args.join(' ')}`);
    },
    startedEmulators,
    readSyncCallsByPath,
    readFileSyncCallsByPath,
    isEmulatorRunning: () => emulatorRunning,
    isEmulatorExited: () => emulatorExited,
    isEmulatorReaped: () => emulatorReaped,
    isEmulatorKilledByAdb: () => emulatorKilledByAdb,
    isAdbServerStopped: () => adbServerStopped,
    getArgValue,
  };
}

function withTempWorkspace(
  fn: (dirs: {
    root: string;
    fixtureDir: string;
    scratchBase: string;
    checkoutDir: string;
  }) => Promise<void> | void,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-p4-runner-test-')));
  const fixtureDir = join(root, 'fixtures');
  const scratchBase = join(root, 'scratch');
  const checkoutDir = join(root, 'checkout');
  mkdirSync(fixtureDir);
  mkdirSync(scratchBase);
  mkdirSync(checkoutDir);
  const done = () => {
    rmSync(root, { recursive: true, force: true });
  };
  return Promise.resolve()
    .then(() => fn({ root, fixtureDir, scratchBase, checkoutDir }))
    .finally(done);
}

describe('P4 Android specialist manifest, boundary guard, driver, and isolated runner', () => {
  it('pins manifest digests including adbDigest, rejects #79 network:none boundary and scratch-in-checkout, and classifies denials', async () => {
    const manifest = makeReadyManifest();
    expect(manifest.checkId).toBe(P4_CHECK_ID);
    expect(manifest.profileVersion).toBe(P4_PROFILE_VERSION);
    expect(manifest.probeRef).toBe(P4_PROBE_REF);
    expect(manifest.executorRef).toBe(P4_EXECUTOR_REF);
    expect(manifest.isolation.network).toBe('loopback_isolated');
    expect(manifest.isolation.readOnlyInput).toBe(true);
    expect(manifest.isolation.scratchMode).toBe('disposable_outside_checkout');
    expect(manifest.isolation.noGitMetadata).toBe(true);
    expect(manifest.isolation.noHostCredentials).toBe(true);
    expect(manifest.isolation.sandboxBoundary).toBe(P4_DEFAULT_SANDBOX_BOUNDARY);
    expect(manifest.inputs['adbDigest']).toBe(ADB_DIGEST);
    expect(validateApprovedProfileManifest(manifest).profileDigest).toBe(manifest.profileDigest);

    const bwrapBoundary = createLinuxCgroupBwrapBoundary(P4_DEFAULT_SANDBOX_BOUNDARY);
    const bwrapCompat = assertAndroidSpecialistBoundary(bwrapBoundary, manifest);
    expect(bwrapCompat.compatible).toBe(false);
    if (!bwrapCompat.compatible) {
      expect(bwrapCompat.reason).toBe('sandbox_denied');
    }

    const runtimeDigest = computeAndroidRuntimeDigest({
      emulatorVersion: EMULATOR_VERSION,
      emulatorDigest: EMULATOR_DIGEST,
      avdImageDigest: AVD_IMAGE_DIGEST,
      requiredLibraries: REQUIRED_LIBS,
    });
    expect(runtimeDigest).toMatch(/^[0-9a-f]{64}$/);

    await withTempWorkspace(async ({ fixtureDir, scratchBase, checkoutDir }) => {
      const { filePath } = materializeReadOnlyP4Fixture(fixtureDir, 'known_ready');

      let launched = false;
      const deniedBwrapRun = await executeP4IsolatedAndroidRun({
        manifest,
        boundary: bwrapBoundary,
        fixturePath: filePath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(deniedBwrapRun).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });

      const scratchInCheckout = await executeP4IsolatedAndroidRun({
        manifest,
        boundary: makeSpecialistBoundary(undefined, async () => {
          launched = true;
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makeReadyObservationJson(),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
        fixturePath: filePath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: checkoutDir,
        checkoutRoots: [checkoutDir],
      });
      expect(scratchInCheckout).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(launched).toBe(false);

      for (const reason of [
        'dependency_unavailable',
        'sandbox_denied',
        'runtime_unavailable',
        'fixture_unavailable',
      ] as const) {
        const result = await executeP4IsolatedAndroidRun({
          manifest,
          boundary: makeSpecialistBoundary(undefined, async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ unavailable: true, reason }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          fixturePath: filePath,
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImagePathInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        expect(result).toEqual({ kind: 'unavailable', reason });
      }

      let capturedSpec: SandboxLaunchSpec | undefined;
      const readyRun = await executeP4IsolatedAndroidRun({
        manifest,
        boundary: makeSpecialistBoundary(undefined, async (spec) => {
          capturedSpec = spec;
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makeReadyObservationJson(),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
        fixturePath: filePath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(readyRun.kind).toBe('observation');
      expect(capturedSpec?.readOnlyFiles).toContain(filePath);
      expect(capturedSpec?.env).toEqual({
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        HOME: '/work',
        TMPDIR: '/work',
        ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1',
        ANDROID_ADB_SERVER_PORT: String(SCOPED_ADB_PORT),
      });
      if (readyRun.kind === 'observation') {
        expect(readyRun.report.classification.outcome).toBe('pass');
        expect(readyRun.report.classification.isTrustedPass).toBe(true);
      }
    });
  });

  it('exercises live owned emulator lifecycle: rejects preexisting device, wrong single serial, early exit, timeout, and verifies clean shutdown', async () => {
    const runP4AndroidDriver = await loadRunP4AndroidDriver();

    const noAvd = createInMemoryDriverHarness({ mode: 'probe', includeAvdArg: false });
    expect(await runP4AndroidDriver(noAvd)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });
    expect(noAvd.startedEmulators).toHaveLength(0);

    const noFixture = createInMemoryDriverHarness({ mode: 'probe', missingFixture: true });
    expect(await runP4AndroidDriver(noFixture)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'fixture_unavailable',
    });
    expect(noFixture.startedEmulators).toHaveLength(0);

    const noLib = createInMemoryDriverHarness({ mode: 'probe', missingLibrary: true });
    expect(await runP4AndroidDriver(noLib)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'dependency_unavailable',
    });
    expect(noLib.startedEmulators).toHaveLength(0);

    const preexisting = createInMemoryDriverHarness({
      mode: 'probe',
      preexistingDeviceOutput: `List of devices attached\n${EXPECTED_SERIAL}\tdevice\n`,
    });
    expect(await runP4AndroidDriver(preexisting)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'sandbox_denied',
    });
    expect(preexisting.startedEmulators).toHaveLength(0);
    expect(preexisting.commands.some((c) => c.includes('kill'))).toBe(false);

    const wrongSerial = createInMemoryDriverHarness({
      mode: 'probe',
      deviceListOutput: 'List of devices attached\nemulator-5588\tdevice\n',
    });
    expect(await runP4AndroidDriver(wrongSerial)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'sandbox_denied',
    });
    expect(wrongSerial.startedEmulators).toHaveLength(1);
    expect(wrongSerial.commands.some((c) => c.includes('5588'))).toBe(false);
    expect(wrongSerial.commands.some((c) => c.includes('emu kill'))).toBe(false);
    expect(wrongSerial.startedEmulators[0]?.signals).toEqual(['SIGTERM']);
    expect(wrongSerial.isEmulatorReaped()).toBe(true);
    expect(wrongSerial.isAdbServerStopped()).toBe(true);

    const multiDevice = createInMemoryDriverHarness({
      mode: 'run',
      deviceListOutput: `List of devices attached\n${EXPECTED_SERIAL}\tdevice\nABCD1234\tdevice\n`,
    });
    expect(await runP4AndroidDriver(multiDevice)).toEqual({
      unavailable: true,
      reason: 'sandbox_denied',
    });
    expect(multiDevice.commands.some((c) => c.includes('emu kill'))).toBe(false);
    expect(multiDevice.isEmulatorReaped()).toBe(true);
    expect(multiDevice.isAdbServerStopped()).toBe(true);

    const earlyExit = createInMemoryDriverHarness({ mode: 'probe', earlyExitCode: 1 });
    expect(await runP4AndroidDriver(earlyExit)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });
    expect(earlyExit.commands.some((c) => c.includes('emu kill'))).toBe(false);
    expect(earlyExit.isAdbServerStopped()).toBe(true);

    const timeoutNoDevice = createInMemoryDriverHarness({
      mode: 'run',
      deviceListOutput: 'List of devices attached\n',
      timeoutMs: 2_000,
    });
    expect(await runP4AndroidDriver(timeoutNoDevice)).toEqual({
      unavailable: true,
      reason: 'execution_timed_out',
    });
    expect(timeoutNoDevice.commands.some((c) => c.includes('emu kill'))).toBe(false);
    expect(timeoutNoDevice.isEmulatorReaped()).toBe(true);
    expect(timeoutNoDevice.isAdbServerStopped()).toBe(true);

    const healthyProbe = createInMemoryDriverHarness({
      mode: 'probe',
      devicePollsBeforeReady: 1,
      bootPollsBeforeReady: 1,
    });
    const probeRes = await runP4AndroidDriver(healthyProbe);
    expect(probeRes.ready).toBe(true);
    expect(probeRes.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(healthyProbe.startedEmulators).toHaveLength(1);
    expect(healthyProbe.startedEmulators[0]?.args).toContain('-avd');
    expect(healthyProbe.startedEmulators[0]?.args).toContain(AVD_NAME);
    expect(healthyProbe.startedEmulators[0]?.args).not.toContain('-avd-image');
    expect(healthyProbe.startedEmulators[0]?.args).toContain('-no-snapshot-load');
    expect(healthyProbe.startedEmulators[0]?.args).toContain('-no-snapshot-save');
    expect(getArgValue(healthyProbe.startedEmulators[0]?.args ?? [], '-system')).toBe(
      AVD_IMAGE_PATH,
    );
    expect(healthyProbe.startedEmulators[0]?.args).toContain('-port');
    expect(healthyProbe.startedEmulators[0]?.args).toContain(String(EMULATOR_PORT));
    expect(healthyProbe.startedEmulators[0]?.env['LD_LIBRARY_PATH']).toBe(LIBRARY_DIR);
    expect(healthyProbe.isEmulatorKilledByAdb()).toBe(true);
    expect(healthyProbe.isEmulatorReaped()).toBe(true);
    expect(healthyProbe.isAdbServerStopped()).toBe(true);
    expect(healthyProbe.commands.some((c) => c.includes(`-P ${SCOPED_ADB_PORT}`))).toBe(true);

    const exclFail = createInMemoryDriverHarness({ mode: 'probe', openExclThrows: true });
    expect(await runP4AndroidDriver(exclFail)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'sandbox_denied',
    });
    expect(exclFail.unlinkedPaths).toEqual([]);

    const unlinkFail = createInMemoryDriverHarness({ mode: 'probe', unlinkThrows: true });
    expect(await runP4AndroidDriver(unlinkFail)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'sandbox_denied',
    });
  });

  it('exercises known fixture in probe and binds both fixtures strictly via am instrument -w -r, rejecting mixed/extra/contradictory output as nonretryable unknown', async () => {
    const runP4AndroidDriver = await loadRunP4AndroidDriver();

    const probeReady = createInMemoryDriverHarness({ mode: 'probe' });
    const probeRes = await runP4AndroidDriver(probeReady);
    expect(probeRes.ready).toBe(true);
    const probeInstrCall = probeReady.execCalls.find((c) => c.args.includes('instrument'));
    expect(probeInstrCall).toBeDefined();
    expect(probeInstrCall?.args).toContain('-r');
    expect(probeInstrCall?.args).toContain(INSTRUMENTATION_COMPONENT);
    expect(getInstrumentExtra(probeInstrCall?.args ?? [], 'fixtureName')).toBe('known_ready');
    expect(getInstrumentExtra(probeInstrCall?.args ?? [], 'fixtureId')).toBe(
      'p4-synthetic-known-ready-v1',
    );
    expect(getInstrumentExtra(probeInstrCall?.args ?? [], 'fixtureDigest')).toBe(
      getP4SyntheticFixture('known_ready').contentDigest,
    );

    const probeFailingFixture = createInMemoryDriverHarness({
      mode: 'probe',
      observedAssertionValues: {
        screen_rendered: 'visible',
        status_badge: 'degraded',
        primary_action: 'enabled',
      },
    });
    const probeFailRes = await runP4AndroidDriver(probeFailingFixture);
    expect(probeFailRes.ready).toBe(false);
    expect(probeFailRes.outcome).toBe('unknown');

    const readyRun = createInMemoryDriverHarness({ mode: 'run', fixtureName: 'known_ready' });
    const readyRunRes = await runP4AndroidDriver(readyRun);
    expect(readyRunRes.trusted).toBe(true);
    expect(readyRunRes.assertions?.map((a) => a.passed)).toEqual([true, true, true]);

    const failingRun = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'assertion_failing',
    });
    const failingRunRes = await runP4AndroidDriver(failingRun);
    expect(failingRunRes.trusted).toBe(true);
    expect(failingRunRes.assertions?.map((a) => a.passed)).toEqual([true, false, false]);

    const readyFixture = getP4SyntheticFixture('known_ready');
    const contradictoryStdout = formatInstrumentationResult({
      fixtureName: readyFixture.name,
      fixtureId: readyFixture.payload.fixtureId,
      fixtureDigest: readyFixture.contentDigest,
      assertions: [
        ...readyFixture.payload.assertions.map((a) => ({
          assertionId: a.assertionId,
          actual: a.fixtureValue,
        })),
        { assertionId: 'extra_check', actual: 'missing' },
      ],
      extraResultLines: ['INSTRUMENTATION_RESULT: outcome=assertion_failure'],
    });
    const contradictory = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      instrumentationStdoutOverride: contradictoryStdout,
    });
    expect(await runP4AndroidDriver(contradictory)).toEqual({
      unknown: true,
      reason: 'contradictory_observation',
    });

    const contradictoryOutcomeOnly = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      instrumentationStdoutOverride: formatInstrumentationResult({
        fixtureName: readyFixture.name,
        fixtureId: readyFixture.payload.fixtureId,
        fixtureDigest: readyFixture.contentDigest,
        assertions: readyFixture.payload.assertions.map((a) => ({
          assertionId: a.assertionId,
          actual: a.fixtureValue,
        })),
        extraResultLines: ['INSTRUMENTATION_RESULT: outcome=assertion_failure'],
      }),
    });
    expect(await runP4AndroidDriver(contradictoryOutcomeOnly)).toEqual({
      unknown: true,
      reason: 'contradictory_observation',
    });

    const rawJsonInstr = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      instrumentationStdoutOverride: JSON.stringify({
        assertions: readyFixture.payload.assertions.map((a) => ({
          assertionId: a.assertionId,
          actual: a.fixtureValue,
        })),
      }),
    });
    expect(await runP4AndroidDriver(rawJsonInstr)).toEqual({
      unknown: true,
      reason: 'contradictory_observation',
    });

    const wrongFixtureId = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      instrumentationStdoutOverride: formatInstrumentationResult({
        fixtureName: readyFixture.name,
        fixtureId: 'p4-synthetic-assertion-failing-v1',
        fixtureDigest: readyFixture.contentDigest,
        assertions: readyFixture.payload.assertions.map((a) => ({
          assertionId: a.assertionId,
          actual: a.fixtureValue,
        })),
      }),
    });
    expect(await runP4AndroidDriver(wrongFixtureId)).toEqual({
      unknown: true,
      reason: 'contradictory_observation',
    });
  });

  it('pins ADB digest, verifies observed emulator version, binds LD_LIBRARY_PATH, stream-hashes avdImage, and accepts #79 scrubbed probe env while rejecting host conflicts', async () => {
    const runP4AndroidDriver = await loadRunP4AndroidDriver();

    const swappedAdb = createInMemoryDriverHarness({
      mode: 'probe',
      swappedAdbContent: 'tampered-adb-bin',
    });
    expect(await runP4AndroidDriver(swappedAdb)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });
    expect(swappedAdb.execCalls).toHaveLength(0);

    const versionMismatch = createInMemoryDriverHarness({
      mode: 'probe',
      observedEmulatorVersion: '34.9.9',
    });
    expect(await runP4AndroidDriver(versionMismatch)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });
    expect(versionMismatch.startedEmulators).toHaveLength(0);

    const unobservedEmu = createInMemoryDriverHarness({
      mode: 'run',
      emulatorVersionInput: 'unobserved',
      observedEmulatorVersion: 'unobserved',
    });
    expect(await runP4AndroidDriver(unobservedEmu)).toEqual({
      unavailable: true,
      reason: 'runtime_unavailable',
    });
    expect(unobservedEmu.startedEmulators).toHaveLength(0);

    const unobservedLib = createInMemoryDriverHarness({
      mode: 'run',
      libVersionOverride: 'unobserved',
    });
    expect(await runP4AndroidDriver(unobservedLib)).toEqual({
      unavailable: true,
      reason: 'runtime_unavailable',
    });
    expect(unobservedLib.startedEmulators).toHaveLength(0);

    const largeImage = 'A'.repeat(200_000);
    const streamingHarness = createInMemoryDriverHarness({
      mode: 'probe',
      avdContent: largeImage,
      forbidReadFileSyncOnImage: true,
    });
    const streamRes = await runP4AndroidDriver(streamingHarness);
    expect(streamRes.ready).toBe(true);
    expect(streamingHarness.readFileSyncCallsByPath.get(AVD_IMAGE_PATH) ?? 0).toBe(0);
    expect(streamingHarness.readSyncCallsByPath.get(AVD_IMAGE_PATH) ?? 0).toBeGreaterThan(2);

    const scrubbedProbeEnv = {
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      HOME: '/work',
      TMPDIR: '/work',
    };
    const scrubbedProbe = createInMemoryDriverHarness({
      mode: 'probe',
      env: scrubbedProbeEnv,
    });
    const scrubbedRes = await runP4AndroidDriver(scrubbedProbe);
    expect(scrubbedRes.ready).toBe(true);
    expect(scrubbedProbe.execCalls[0]?.env['ANDROID_ADB_SERVER_ADDRESS']).toBe('127.0.0.1');
    expect(scrubbedProbe.execCalls[0]?.env['ANDROID_ADB_SERVER_PORT']).toBe(
      String(SCOPED_ADB_PORT),
    );
    expect(scrubbedProbe.execCalls[0]?.env['LD_LIBRARY_PATH']).toBe(LIBRARY_DIR);

    for (const badEnv of [
      { ...scrubbedProbeEnv, ADB_SERVER_SOCKET: 'tcp:127.0.0.1:5037' },
      { ...scrubbedProbeEnv, ANDROID_ADB_SERVER_ADDRESS: '192.168.1.5' },
      { ...scrubbedProbeEnv, ANDROID_ADB_SERVER_PORT: '5037' },
      { ...scrubbedProbeEnv, ANDROID_ADB_SERVER_PORT: String(SCOPED_ADB_PORT + 1) },
      { ...scrubbedProbeEnv, ANDROID_SERIAL: 'R58N12345AB' },
      { ...scrubbedProbeEnv, HOME: '/not-work' },
    ]) {
      const denied = createInMemoryDriverHarness({ mode: 'probe', env: badEnv });
      expect(await runP4AndroidDriver(denied)).toEqual({
        ready: false,
        outcome: 'unavailable',
        reason: 'sandbox_denied',
      });
      expect(denied.execCalls).toHaveLength(0);
    }
  });

  it('preserves verified assertion failures on failed teardown with bounded diagnostic and escalates ambiguous lifecycle to nonretryable unknown in both driver and runner', async () => {
    const runP4AndroidDriver = await loadRunP4AndroidDriver();

    const failBadTeardown = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'assertion_failing',
      emuKillFails: true,
      emulatorRefusesKill: true,
      timeoutMs: 200,
    });
    const failTeardownDriverRes = await runP4AndroidDriver(failBadTeardown);
    expect(failTeardownDriverRes.trusted).toBe(true);
    expect(failTeardownDriverRes.assertions?.map((a) => a.passed)).toEqual([true, false, false]);
    expect(failTeardownDriverRes.diagnosticCode).toBe('emulator_teardown_failed');
    expect(failBadTeardown.startedEmulators[0]?.signals).toEqual(['SIGTERM', 'SIGKILL']);

    const probeBadTeardown = createInMemoryDriverHarness({
      mode: 'probe',
      emuKillFails: true,
      emulatorRefusesKill: true,
      timeoutMs: 200,
    });
    expect(await runP4AndroidDriver(probeBadTeardown)).toEqual({
      ready: false,
      outcome: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'emulator_teardown_failed',
    });

    const probeTruncatedTeardown = createInMemoryDriverHarness({
      mode: 'probe',
      emuKillTruncated: true,
    });
    expect(await runP4AndroidDriver(probeTruncatedTeardown)).toEqual({
      ready: false,
      outcome: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'emulator_teardown_failed',
    });

    const probeTruncatedAdbKill = createInMemoryDriverHarness({
      mode: 'probe',
      adbKillServerTruncated: true,
    });
    expect(await runP4AndroidDriver(probeTruncatedAdbKill)).toEqual({
      ready: false,
      outcome: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'adb_server_teardown_failed',
    });

    const instrTruncated = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      instrumentationTruncated: true,
    });
    expect(await runP4AndroidDriver(instrTruncated)).toEqual({
      unknown: true,
      reason: 'contradictory_observation',
    });

    const instrUnreaped = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      instrumentationUnreaped: true,
    });
    expect(await runP4AndroidDriver(instrUnreaped)).toEqual({
      unknown: true,
      reason: 'contradictory_observation',
    });

    const instrThrows = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      instrumentationThrows: true,
    });
    expect(await runP4AndroidDriver(instrThrows)).toEqual({
      unknown: true,
      reason: 'contradictory_observation',
      diagnosticCode: 'unexpected_driver_error',
    });

    const readyManifest = makeReadyManifest();
    const failingManifest = makeFailingManifest();
    await withTempWorkspace(async ({ fixtureDir, scratchBase, checkoutDir }) => {
      const { filePath: readyPath } = materializeReadOnlyP4Fixture(fixtureDir, 'known_ready');
      const { filePath: failingPath } = materializeReadOnlyP4Fixture(
        fixtureDir,
        'assertion_failing',
      );

      const runnerFailTeardown = await executeP4IsolatedAndroidRun({
        manifest: failingManifest,
        boundary: makeSpecialistBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            ...failTeardownDriverRes,
            emulatorDigest: EMULATOR_DIGEST,
            avdImageDigest: AVD_IMAGE_DIGEST,
            requiredLibraries: REQUIRED_LIBS,
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: failingPath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(runnerFailTeardown.kind).toBe('observation');
      expect(runnerFailTeardown.diagnosticCode).toBe('emulator_teardown_failed');
      if (runnerFailTeardown.kind === 'observation') {
        expect(runnerFailTeardown.report.classification.outcome).toBe('assertion_failure');
        expect(runnerFailTeardown.report.classification.isRetainedProductFailure).toBe(true);
      }

      const forgedPassWithDiag = await executeP4IsolatedAndroidRun({
        manifest: readyManifest,
        boundary: makeSpecialistBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            ...JSON.parse(makeReadyObservationJson()),
            diagnosticCode: 'emulator_teardown_failed',
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: readyPath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(forgedPassWithDiag).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
      });

      const runnerUnknown = await executeP4IsolatedAndroidRun({
        manifest: readyManifest,
        boundary: makeSpecialistBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            unknown: true,
            reason: 'contradictory_observation',
            diagnosticCode: 'emulator_teardown_failed',
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: readyPath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(runnerUnknown).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
        diagnosticCode: 'emulator_teardown_failed',
      });
    });
  });

  it('binds canonical fixture digest on create/install/probe/run and rejects mismatched pins before launch', async () => {
    const readyFixture = getP4SyntheticFixture('known_ready');
    const failingFixture = getP4SyntheticFixture('assertion_failing');

    expect(() =>
      createP4ApprovedManifest({
        emulatorVersion: EMULATOR_VERSION,
        emulatorDigest: EMULATOR_DIGEST,
        adbDigest: ADB_DIGEST,
        avdImageDigest: AVD_IMAGE_DIGEST,
        requiredLibraries: REQUIRED_LIBS,
        scopedAdbPort: SCOPED_ADB_PORT,
        fixtureName: readyFixture.name,
        fixtureDigest: failingFixture.contentDigest,
      }),
    ).toThrow();

    const tampered = makeReadyManifest();
    const forgedManifest = {
      ...tampered,
      inputs: { ...tampered.inputs, fixtureDigest: failingFixture.contentDigest },
    };

    await withTempWorkspace(async ({ root, fixtureDir, scratchBase, checkoutDir }) => {
      const targetDir = join(root, 'manifests');
      mkdirSync(targetDir);
      expect(() => installP4PackManifest(targetDir, 'forged.json', forgedManifest)).toThrow();
      expect(existsSync(join(targetDir, 'forged.json'))).toBe(false);

      const { filePath } = materializeReadOnlyP4Fixture(fixtureDir, 'known_ready');
      let launched = false;
      const runResult = await executeP4IsolatedAndroidRun({
        manifest: forgedManifest,
        boundary: makeSpecialistBoundary(undefined, async () => {
          launched = true;
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makeReadyObservationJson(),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
        fixturePath: filePath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(launched).toBe(false);
      expect(runResult.kind).toBe('unknown');
    });

    const boundary = makeSpecialistBoundary();
    const registry = createP4ProbeRegistry({
      emulatorExecutableInSandbox: EMULATOR_BIN,
      adbExecutableInSandbox: ADB_BIN,
      avdImageInSandbox: AVD_IMAGE_PATH,
      probeFixturePath: PROBE_FIXTURE_PATH,
      libraryDirInSandbox: LIBRARY_DIR,
      boundary,
    });
    expect(registry.probes[P4_PROBE_REF]?.readOnlyFiles).toHaveLength(2);
    expect(registry.probes[P4_PROBE_REF]?.readOnlyFiles).toContain(PROBE_FIXTURE_PATH);
    expect(registry.probes[P4_PROBE_REF]?.args).toContain('--fixture-path');
    expect(registry.probes[P4_PROBE_REF]?.args).toContain('--avd-image');
  });

  it('installs validated manifest read-only 0o444 and rejects symlinked, trailing-separator, or intermediate-symlink directories and overwrites', async () => {
    const manifest = makeReadyManifest();
    await withTempWorkspace(({ root, checkoutDir }) => {
      const targetDir = join(root, 'manifests');
      mkdirSync(targetDir);
      const installed = installP4PackManifest(targetDir, 'p4-android.json', manifest);
      try {
        expect(statSync(installed).mode & 0o777).toBe(0o444);
        const loaded = JSON.parse(readFileSync(installed, 'utf8'));
        expect(validateApprovedProfileManifest(loaded).profileDigest).toBe(manifest.profileDigest);
        expect(() => installP4PackManifest(targetDir, 'p4-android.json', manifest)).toThrow();
      } finally {
        chmodSync(installed, 0o600);
      }

      expect(() => installP4PackManifest(`${targetDir}/`, 'second.json', manifest)).toThrow();
      expect(() => installP4PackManifest(targetDir, 'sub/second.json', manifest)).toThrow();
      expect(() => installP4PackManifest(targetDir, 'second.txt', manifest)).toThrow();

      const linkDir = join(root, 'manifests-link');
      symlinkSync(checkoutDir, linkDir);
      expect(() => installP4PackManifest(linkDir, 'via-link.json', manifest)).toThrow();
      expect(() => installP4PackManifest(`${linkDir}/`, 'via-link.json', manifest)).toThrow();
      expect(existsSync(join(checkoutDir, 'via-link.json'))).toBe(false);

      const childDir = join(checkoutDir, 'child');
      mkdirSync(childDir);
      expect(() =>
        installP4PackManifest(join(linkDir, 'child'), 'via-mid.json', manifest),
      ).toThrow();
      expect(existsSync(join(childDir, 'via-mid.json'))).toBe(false);
    });
  });

  it('contains unreaped, truncated, malformed, extra-denial-field, and cleanup failures as non-retryable unknown while preserving verified assertion failures', async () => {
    const manifest = makeReadyManifest();
    const failingManifest = makeFailingManifest();
    await withTempWorkspace(async ({ fixtureDir, scratchBase, checkoutDir }) => {
      const { filePath } = materializeReadOnlyP4Fixture(fixtureDir, 'known_ready');
      const { filePath: failingPath } = materializeReadOnlyP4Fixture(
        fixtureDir,
        'assertion_failing',
      );

      const cases: readonly {
        readonly name: string;
        readonly outcome: SandboxLaunchOutcome;
        readonly expectedKind: 'unknown' | 'unavailable';
        readonly expectedReason: string;
      }[] = [
        {
          name: 'unreaped -> non-retryable unknown',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makeReadyObservationJson(),
            outputTruncated: false,
            timedOut: false,
            reaped: false,
          },
          expectedKind: 'unknown',
          expectedReason: 'contradictory_observation',
        },
        {
          name: 'truncated -> non-retryable unknown',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: '',
            outputTruncated: true,
            timedOut: false,
            reaped: true,
          },
          expectedKind: 'unknown',
          expectedReason: 'contradictory_observation',
        },
        {
          name: 'abnormal exit without verified failure -> non-retryable unknown',
          outcome: {
            kind: 'exited',
            exitCode: 137,
            signal: null,
            stdout: '',
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expectedKind: 'unknown',
          expectedReason: 'contradictory_observation',
        },
        {
          name: 'extra field on denial -> unknown',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              unavailable: true,
              reason: 'dependency_unavailable',
              extra: 'surprise',
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expectedKind: 'unknown',
          expectedReason: 'contradictory_observation',
        },
        {
          name: 'empty assertions rejected via shipped evaluator',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              ...JSON.parse(makeReadyObservationJson()),
              assertions: [],
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expectedKind: 'unknown',
          expectedReason: 'missing_evidence',
        },
        {
          name: 'arbitrary serial rejected via shipped evaluator',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              ...JSON.parse(makeReadyObservationJson()),
              observedDeviceSerial: 'R58N12345AB',
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expectedKind: 'unknown',
          expectedReason: 'contradictory_observation',
        },
        {
          name: 'spawn EACCES startup denial -> unavailable',
          outcome: { kind: 'spawn_error', code: 'EACCES', reaped: true },
          expectedKind: 'unavailable',
          expectedReason: 'sandbox_denied',
        },
        {
          name: 'timeout startup denial -> unavailable',
          outcome: {
            kind: 'exited',
            exitCode: null,
            signal: 'SIGKILL',
            stdout: '',
            outputTruncated: false,
            timedOut: true,
            reaped: true,
          },
          expectedKind: 'unavailable',
          expectedReason: 'execution_timed_out',
        },
      ];

      for (const tc of cases) {
        const res = await executeP4IsolatedAndroidRun({
          manifest,
          boundary: makeSpecialistBoundary(undefined, async () => tc.outcome),
          fixturePath: filePath,
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImagePathInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        expect(res.kind, tc.name).toBe(tc.expectedKind);
        if (res.kind !== 'observation') {
          expect(res.reason, tc.name).toBe(tc.expectedReason);
        }
      }

      const passCleanupFail = await executeP4IsolatedAndroidRun({
        manifest,
        boundary: makeSpecialistBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeReadyObservationJson(),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: filePath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        cleanupScratch: () => {
          throw new Error('cleanup boom');
        },
      });
      expect(passCleanupFail).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
        diagnosticCode: 'scratch_cleanup_failed',
      });

      const failCleanupFail = await executeP4IsolatedAndroidRun({
        manifest: failingManifest,
        boundary: makeSpecialistBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeFailingObservationJson(),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: failingPath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        cleanupScratch: () => {
          throw new Error('cleanup boom');
        },
      });
      expect(failCleanupFail.kind).toBe('observation');
      expect(failCleanupFail.diagnosticCode).toBe('scratch_cleanup_failed');
      if (failCleanupFail.kind === 'observation') {
        expect(failCleanupFail.report.classification.outcome).toBe('assertion_failure');
        expect(failCleanupFail.report.classification.isRetainedProductFailure).toBe(true);
      }
    });
  });

  it('enforces continuous identity binding across system image, emulator liveness, ADB ownership, runner serial, probe positive-control, and library metadata', async () => {
    const runP4AndroidDriver = await loadRunP4AndroidDriver();

    // 1. Bind verified canonical read-only system image and forbid snapshot load.
    const boundImage = createInMemoryDriverHarness({
      mode: 'probe',
      avdImageRealpathOverride: '/opt/android-sdk/avd/real-system.img',
    });
    const boundImageRes = await runP4AndroidDriver(boundImage);
    expect(boundImageRes.ready).toBe(true);
    const launchArgs = boundImage.startedEmulators[0]?.args ?? [];
    expect(launchArgs).toContain('-no-snapshot-load');
    expect(launchArgs).toContain('-no-snapshot-save');
    expect(getArgValue(launchArgs, '-system')).toBe('/opt/android-sdk/avd/real-system.img');

    // 2a. SIGKILL on owned emulator during getprop must never return ready:true.
    const killInGetprop = createInMemoryDriverHarness({
      mode: 'probe',
      killEmulatorDuringGetprop: true,
    });
    expect(await runP4AndroidDriver(killInGetprop)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });

    const killInGetpropUnreaped = createInMemoryDriverHarness({
      mode: 'probe',
      killEmulatorDuringGetprop: true,
      killEmulatorUnreaped: true,
    });
    const killGetpropUnreapedRes = await runP4AndroidDriver(killInGetpropUnreaped);
    expect(killGetpropUnreapedRes.ready).toBe(false);
    expect(killGetpropUnreapedRes.outcome).toBe('unknown');

    // 2b. SIGKILL on owned emulator during am instrument must never return ready:true.
    const killInInstrument = createInMemoryDriverHarness({
      mode: 'probe',
      killEmulatorDuringInstrument: true,
    });
    expect(await runP4AndroidDriver(killInInstrument)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });

    const killInInstrumentRun = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      killEmulatorDuringInstrument: true,
    });
    expect(await runP4AndroidDriver(killInInstrumentRun)).toEqual({
      unavailable: true,
      reason: 'runtime_unavailable',
    });

    // 2c. Preexisting empty ADB server denied as sandbox_denied without calling kill-server.
    const preexistingEmptyServer = createInMemoryDriverHarness({
      mode: 'probe',
      preexistingServer: true,
    });
    expect(await runP4AndroidDriver(preexistingEmptyServer)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'sandbox_denied',
    });
    expect(preexistingEmptyServer.startedEmulators).toHaveLength(0);
    expect(preexistingEmptyServer.isAdbServerStopped()).toBe(false);
    expect(preexistingEmptyServer.commands.some((c) => c.includes('kill-server'))).toBe(false);

    // 2d. Owned ADB server cleaned up when initial adb devices fails.
    const ownedInitialDevicesFail = createInMemoryDriverHarness({
      mode: 'probe',
      initialDevicesExitCode: 1,
    });
    expect(await runP4AndroidDriver(ownedInitialDevicesFail)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });
    expect(ownedInitialDevicesFail.startedEmulators).toHaveLength(0);
    expect(ownedInitialDevicesFail.isAdbServerStopped()).toBe(true);

    // 4. Probe on assertion_failing with all-green actuals must fail closed (never ready:true).
    const allGreenNegativeProbe = createInMemoryDriverHarness({
      mode: 'probe',
      fixtureName: 'assertion_failing',
      observedAssertionValues: {
        screen_rendered: 'visible',
        status_badge: 'ready',
        primary_action: 'enabled',
      },
    });
    const negProbeRes = await runP4AndroidDriver(allGreenNegativeProbe);
    expect(negProbeRes.ready).toBe(false);
    expect(negProbeRes.outcome).toBe('unknown');
    expect(negProbeRes.reason).toBe('contradictory_observation');
    expect(allGreenNegativeProbe.startedEmulators).toHaveLength(0);

    // 5. Syntactically valid library version substitution (99.99.99) with identical bytes rejected.
    const substitutedLibVersion = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      libVersionOverride: '99.99.99',
    });
    expect(await runP4AndroidDriver(substitutedLibVersion)).toEqual({
      unavailable: true,
      reason: 'dependency_unavailable',
    });
    expect(substitutedLibVersion.startedEmulators).toHaveLength(0);

    const missingLibMeta = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'known_ready',
      libraryMetadataOverride: null,
    });
    expect(await runP4AndroidDriver(missingLibMeta)).toEqual({
      unavailable: true,
      reason: 'dependency_unavailable',
    });
    expect(missingLibMeta.startedEmulators).toHaveLength(0);

    // 3. Runner binds observedDeviceSerial strictly to emulator-${bindings.emulatorPort}.
    const readyManifest = makeReadyManifest();
    const failingManifest = makeFailingManifest();
    await withTempWorkspace(async ({ fixtureDir, scratchBase, checkoutDir }) => {
      const { filePath: readyPath } = materializeReadOnlyP4Fixture(fixtureDir, 'known_ready');
      const { filePath: failingPath } = materializeReadOnlyP4Fixture(
        fixtureDir,
        'assertion_failing',
      );

      const wrongPortPass = await executeP4IsolatedAndroidRun({
        manifest: readyManifest,
        boundary: makeSpecialistBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            ...JSON.parse(makeReadyObservationJson()),
            observedDeviceSerial: 'emulator-5588',
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: readyPath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(wrongPortPass).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
      });

      const wrongPortRetainedFail = await executeP4IsolatedAndroidRun({
        manifest: failingManifest,
        boundary: makeSpecialistBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 1,
          signal: null,
          stdout: JSON.stringify({
            ...JSON.parse(makeFailingObservationJson()),
            observedDeviceSerial: 'emulator-5588',
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: failingPath,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImagePathInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(wrongPortRetainedFail).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
      });
    });
  });

  it('requires unambiguous exact-port ADB startup completion before listing, booting, or killing', async () => {
    const runP4AndroidDriver = await loadRunP4AndroidDriver();

    for (const badOutput of [
      {
        label: 'wrong port 19999 vs 15554',
        stderr: '* daemon not running; starting now at tcp:19999\n* daemon started successfully\n',
      },
      {
        label: 'start intent only for 15554',
        stderr: `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n`,
      },
      {
        label: 'success line only',
        stderr: '* daemon started successfully\n',
      },
      {
        label: 'duplicate conflicting start ports',
        stderr: `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n* daemon not running; starting now at tcp:19999\n* daemon started successfully\n`,
      },
      {
        label: 'duplicate success line',
        stderr: `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n* daemon started successfully\n* daemon started successfully\n`,
      },
      {
        label: 'reversed lines',
        stderr: `* daemon started successfully\n* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n`,
      },
      {
        label: 'split across stdout and stderr',
        stdout: `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n`,
        stderr: '* daemon started successfully\n',
      },
      {
        label: 'extra unexpected line',
        stderr: `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n* daemon started successfully\nextra noise\n`,
      },
    ]) {
      const harness = createInMemoryDriverHarness({
        mode: 'probe',
        preexistingServer: true,
        ...(badOutput.stdout !== undefined ? { adbStartServerStdout: badOutput.stdout } : {}),
        adbStartServerStderr: badOutput.stderr,
      });
      const res = await runP4AndroidDriver(harness);
      expect(res, badOutput.label).toEqual({
        ready: false,
        outcome: 'unavailable',
        reason: 'sandbox_denied',
      });
      expect(
        harness.commands.some((c) => c.includes('devices')),
        badOutput.label,
      ).toBe(false);
      expect(harness.startedEmulators, badOutput.label).toHaveLength(0);
      expect(
        harness.commands.some((c) => c.includes('kill-server')),
        badOutput.label,
      ).toBe(false);
      expect(harness.isAdbServerStopped(), badOutput.label).toBe(false);
    }

    const failedStart = createInMemoryDriverHarness({
      mode: 'probe',
      adbStartServerExitCode: 1,
      adbStartServerStderr: `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n* daemon started successfully\n`,
    });
    expect(await runP4AndroidDriver(failedStart)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });
    expect(failedStart.commands.some((c) => c.includes('devices'))).toBe(false);
    expect(failedStart.startedEmulators).toHaveLength(0);
    expect(failedStart.commands.some((c) => c.includes('kill-server'))).toBe(false);

    const exactStderrStart = createInMemoryDriverHarness({
      mode: 'probe',
      preexistingServer: true,
      adbStartServerStderr: `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n* daemon started successfully\n`,
    });
    expect((await runP4AndroidDriver(exactStderrStart)).ready).toBe(true);
    expect(exactStderrStart.isAdbServerStopped()).toBe(true);

    const ownedListingFail = createInMemoryDriverHarness({
      mode: 'probe',
      adbStartServerStdout: '',
      adbStartServerStderr: `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n* daemon started successfully\n`,
      initialDevicesExitCode: 1,
    });
    expect(await runP4AndroidDriver(ownedListingFail)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });
    expect(ownedListingFail.startedEmulators).toHaveLength(0);
    expect(ownedListingFail.isAdbServerStopped()).toBe(true);
  });

  it('tracks emulator handle errors separately from close/reap across start, polling, and teardown while preserving clean unexpected death and verified product failures', async () => {
    const runP4AndroidDriver = await loadRunP4AndroidDriver();

    const errOnStart = createInMemoryDriverHarness({
      mode: 'probe',
      emulatorErrorOnStart: true,
      timeoutMs: 200,
    });
    expect(await runP4AndroidDriver(errOnStart)).toEqual({
      ready: false,
      outcome: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'emulator_teardown_failed',
    });

    const errDuringGetprop = createInMemoryDriverHarness({
      mode: 'probe',
      emulatorErrorDuringGetprop: true,
    });
    expect(await runP4AndroidDriver(errDuringGetprop)).toEqual({
      ready: false,
      outcome: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'emulator_teardown_failed',
    });

    const errDuringGetpropNoClose = createInMemoryDriverHarness({
      mode: 'probe',
      emulatorErrorDuringGetpropWithoutClose: true,
      timeoutMs: 200,
    });
    expect(await runP4AndroidDriver(errDuringGetpropNoClose)).toEqual({
      ready: false,
      outcome: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'emulator_teardown_failed',
    });
    expect(errDuringGetpropNoClose.startedEmulators[0]?.signals).toEqual(['SIGTERM', 'SIGKILL']);

    const errDuringEmuKill = createInMemoryDriverHarness({
      mode: 'probe',
      emulatorErrorDuringEmuKill: true,
    });
    expect(await runP4AndroidDriver(errDuringEmuKill)).toEqual({
      ready: false,
      outcome: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'emulator_teardown_failed',
    });

    const errDuringEmuKillNoClose = createInMemoryDriverHarness({
      mode: 'probe',
      emulatorErrorDuringEmuKillWithoutClose: true,
      timeoutMs: 200,
    });
    expect(await runP4AndroidDriver(errDuringEmuKillNoClose)).toEqual({
      ready: false,
      outcome: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'emulator_teardown_failed',
    });
    expect(errDuringEmuKillNoClose.startedEmulators[0]?.signals).toEqual(['SIGTERM', 'SIGKILL']);

    const errDuringEmuKillRetainsFailure = createInMemoryDriverHarness({
      mode: 'run',
      fixtureName: 'assertion_failing',
      emulatorErrorDuringEmuKill: true,
    });
    const retainedRes = await runP4AndroidDriver(errDuringEmuKillRetainsFailure);
    expect(retainedRes.trusted).toBe(true);
    expect(retainedRes.assertions?.map((a) => a.passed)).toEqual([true, false, false]);
    expect(retainedRes.diagnosticCode).toBe('emulator_teardown_failed');

    const cleanTeardown = createInMemoryDriverHarness({ mode: 'probe' });
    expect((await runP4AndroidDriver(cleanTeardown)).ready).toBe(true);
    expect(cleanTeardown.isEmulatorReaped()).toBe(true);
    expect(cleanTeardown.isAdbServerStopped()).toBe(true);

    const cleanUnexpectedDeath = createInMemoryDriverHarness({
      mode: 'probe',
      killEmulatorDuringGetprop: true,
    });
    expect(await runP4AndroidDriver(cleanUnexpectedDeath)).toEqual({
      ready: false,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });
  });

  it('retains independently validated exact-serial assertion failures on reaped timeout SIGKILL while rejecting truncated, wrong-serial, or ambiguous timed-out output', async () => {
    const readyManifest = makeReadyManifest();
    const failingManifest = makeFailingManifest();

    await withTempWorkspace(async ({ fixtureDir, scratchBase, checkoutDir }) => {
      const { filePath: readyPath } = materializeReadOnlyP4Fixture(fixtureDir, 'known_ready');
      const { filePath: failingPath } = materializeReadOnlyP4Fixture(
        fixtureDir,
        'assertion_failing',
      );

      const runWithOutcome = (
        manifest: ReturnType<typeof makeReadyManifest>,
        fixturePath: string,
        outcome: SandboxLaunchOutcome,
      ) =>
        executeP4IsolatedAndroidRun({
          manifest,
          boundary: makeSpecialistBoundary(undefined, async () => outcome),
          fixturePath,
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImagePathInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });

      const nonzeroExit = await runWithOutcome(failingManifest, failingPath, {
        kind: 'exited',
        exitCode: 1,
        signal: null,
        stdout: makeFailingObservationJson(),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      });
      expect(nonzeroExit.kind).toBe('observation');
      if (nonzeroExit.kind === 'observation') {
        expect(nonzeroExit.report.classification.outcome).toBe('assertion_failure');
        expect(nonzeroExit.report.classification.isRetainedProductFailure).toBe(true);
      }

      const timedOutRetained = await runWithOutcome(failingManifest, failingPath, {
        kind: 'exited',
        exitCode: null,
        signal: 'SIGKILL',
        stdout: makeFailingObservationJson(),
        outputTruncated: false,
        timedOut: true,
        reaped: true,
      });
      expect(timedOutRetained.kind).toBe('observation');
      if (timedOutRetained.kind === 'observation') {
        expect(timedOutRetained.report.classification.outcome).toBe('assertion_failure');
        expect(timedOutRetained.report.classification.isRetainedProductFailure).toBe(true);
      }

      const timedOutTruncated = await runWithOutcome(failingManifest, failingPath, {
        kind: 'exited',
        exitCode: null,
        signal: 'SIGKILL',
        stdout: makeFailingObservationJson(),
        outputTruncated: true,
        timedOut: true,
        reaped: true,
      });
      expect(timedOutTruncated).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
      });

      const timedOutWrongSerial = await runWithOutcome(failingManifest, failingPath, {
        kind: 'exited',
        exitCode: null,
        signal: 'SIGKILL',
        stdout: JSON.stringify({
          ...JSON.parse(makeFailingObservationJson()),
          observedDeviceSerial: 'emulator-5588',
        }),
        outputTruncated: false,
        timedOut: true,
        reaped: true,
      });
      expect(timedOutWrongSerial).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
      });

      const timedOutPartial = await runWithOutcome(failingManifest, failingPath, {
        kind: 'exited',
        exitCode: null,
        signal: 'SIGKILL',
        stdout: '{"trusted":true',
        outputTruncated: false,
        timedOut: true,
        reaped: true,
      });
      expect(timedOutPartial).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
      });

      const timedOutPass = await runWithOutcome(readyManifest, readyPath, {
        kind: 'exited',
        exitCode: null,
        signal: 'SIGKILL',
        stdout: makeReadyObservationJson(),
        outputTruncated: false,
        timedOut: true,
        reaped: true,
      });
      expect(timedOutPass).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
      });

      const startupTimeoutNoOutput = await runWithOutcome(readyManifest, readyPath, {
        kind: 'exited',
        exitCode: null,
        signal: 'SIGKILL',
        stdout: '',
        outputTruncated: false,
        timedOut: true,
        reaped: true,
      });
      expect(startupTimeoutNoOutput).toEqual({
        kind: 'unavailable',
        reason: 'execution_timed_out',
      });
    });
  });

  it('retains complete fixture-bound instrumentation failures on abnormal lifecycle while rejecting partial, passing, truncated, or mismatched output as nonretryable unknown', async () => {
    const runP4AndroidDriver = await loadRunP4AndroidDriver();
    const readyFixture = getP4SyntheticFixture('known_ready');
    const failingFixture = getP4SyntheticFixture('assertion_failing');
    const makeHarnessManifest = (fixture: typeof readyFixture) =>
      createP4ApprovedManifest({
        emulatorVersion: EMULATOR_VERSION,
        emulatorDigest: sha256Of('emu-bin'),
        adbDigest: sha256Of('adb-bin'),
        avdImageDigest: sha256Of('avd-img'),
        avdName: AVD_NAME,
        emulatorPort: EMULATOR_PORT,
        instrumentationComponent: INSTRUMENTATION_COMPONENT,
        requiredLibraries: [
          { name: 'libc++.so', version: '17.0.6', digest: sha256Of('lib-cpp') },
          { name: 'libvulkan.so.1', version: '1.3.280', digest: sha256Of('lib-vulkan') },
        ],
        scopedAdbPort: SCOPED_ADB_PORT,
        fixtureName: fixture.name,
        fixtureDigest: fixture.contentDigest,
      });
    const readyManifest = makeHarnessManifest(readyFixture);
    const failingManifest = makeHarnessManifest(failingFixture);

    const completeFailingStdout = formatInstrumentationResult({
      fixtureName: failingFixture.name,
      fixtureId: failingFixture.payload.fixtureId,
      fixtureDigest: failingFixture.contentDigest,
      assertions: failingFixture.payload.assertions.map((a) => ({
        assertionId: a.assertionId,
        actual: a.fixtureValue,
      })),
    });
    const completeReadyStdout = formatInstrumentationResult({
      fixtureName: readyFixture.name,
      fixtureId: readyFixture.payload.fixtureId,
      fixtureDigest: readyFixture.contentDigest,
      assertions: readyFixture.payload.assertions.map((a) => ({
        assertionId: a.assertionId,
        actual: a.fixtureValue,
      })),
    });
    const mismatchedFixtureStdout = formatInstrumentationResult({
      fixtureName: failingFixture.name,
      fixtureId: readyFixture.payload.fixtureId,
      fixtureDigest: failingFixture.contentDigest,
      assertions: failingFixture.payload.assertions.map((a) => ({
        assertionId: a.assertionId,
        actual: a.fixtureValue,
      })),
    });

    await withTempWorkspace(async ({ fixtureDir, scratchBase, checkoutDir }) => {
      const { filePath: readyPath } = materializeReadOnlyP4Fixture(fixtureDir, 'known_ready');
      const { filePath: failingPath } = materializeReadOnlyP4Fixture(
        fixtureDir,
        'assertion_failing',
      );

      const passDriverResultToRunner = (
        manifest: ReturnType<typeof makeReadyManifest>,
        fixturePath: string,
        driverRes: P4DriverResult,
      ) =>
        executeP4IsolatedAndroidRun({
          manifest,
          boundary: makeSpecialistBoundary(undefined, async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify(driverRes),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          fixturePath,
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImagePathInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });

      const retainedCases: readonly {
        readonly label: string;
        readonly opts: Partial<MockDriverOptions>;
        readonly expectedDiagnostic?: string;
      }[] = [
        {
          label: 'timedOut with SIGKILL',
          opts: {
            instrumentationTimedOut: true,
            instrumentationExitCode: null,
            instrumentationSignal: 'SIGKILL',
          },
        },
        {
          label: 'nonzero exitCode 1',
          opts: { instrumentationExitCode: 1 },
        },
        {
          label: 'signal termination without timeout',
          opts: { instrumentationExitCode: 0, instrumentationSignal: 'SIGTERM' },
        },
        {
          label: 'unreaped instrument child',
          opts: { instrumentationUnreaped: true },
        },
        {
          label: 'instrument child error with exitCode 1',
          opts: {
            instrumentationExitCode: 1,
            instrumentationError: new Error('instrument error'),
          },
        },
        {
          label: 'concurrent clean emulator death',
          opts: { killEmulatorDuringInstrument: true },
        },
        {
          label: 'timedOut plus failed teardown',
          opts: {
            instrumentationTimedOut: true,
            instrumentationExitCode: null,
            emuKillFails: true,
            emulatorRefusesKill: true,
            timeoutMs: 200,
          },
          expectedDiagnostic: 'emulator_teardown_failed',
        },
      ];

      for (const tc of retainedCases) {
        const harness = createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'assertion_failing',
          instrumentationStdoutOverride: completeFailingStdout,
          ...tc.opts,
        });
        const driverRes = await runP4AndroidDriver(harness);
        expect(driverRes.trusted, tc.label).toBe(true);
        expect(
          driverRes.assertions?.map((a) => a.passed),
          tc.label,
        ).toEqual([true, false, false]);
        if (tc.expectedDiagnostic) {
          expect(driverRes.diagnosticCode, tc.label).toBe(tc.expectedDiagnostic);
        }
        expect(harness.isAdbServerStopped(), tc.label).toBe(true);

        const runnerRes = await passDriverResultToRunner(failingManifest, failingPath, driverRes);
        expect(runnerRes.kind, tc.label).toBe('observation');
        if (runnerRes.kind === 'observation') {
          expect(runnerRes.report.classification.outcome, tc.label).toBe('assertion_failure');
          expect(runnerRes.report.classification.isRetainedProductFailure, tc.label).toBe(true);
          if (tc.expectedDiagnostic) {
            expect(runnerRes.diagnosticCode, tc.label).toBe(tc.expectedDiagnostic);
          }
        }
      }

      const unknownCases: readonly {
        readonly label: string;
        readonly opts: MockDriverOptions;
        readonly manifest: ReturnType<typeof makeReadyManifest>;
        readonly fixturePath: string;
      }[] = [
        {
          label: 'truncated complete failing output',
          opts: {
            mode: 'run',
            fixtureName: 'assertion_failing',
            instrumentationStdoutOverride: completeFailingStdout,
            instrumentationTruncated: true,
          },
          manifest: failingManifest,
          fixturePath: failingPath,
        },
        {
          label: 'partial stdout on timeout',
          opts: {
            mode: 'run',
            fixtureName: 'assertion_failing',
            instrumentationStdoutOverride: 'INSTRUMENTATION_STATUS: id=P4FixtureInstrumentation\n',
            instrumentationTimedOut: true,
            instrumentationExitCode: null,
          },
          manifest: failingManifest,
          fixturePath: failingPath,
        },
        {
          label: 'partial stdout on nonzero exit',
          opts: {
            mode: 'run',
            fixtureName: 'assertion_failing',
            instrumentationStdoutOverride:
              'INSTRUMENTATION_RESULT: fixtureName=assertion_failing\n',
            instrumentationExitCode: 1,
          },
          manifest: failingManifest,
          fixturePath: failingPath,
        },
        {
          label: 'mixed/mismatched fixtureId on timeout',
          opts: {
            mode: 'run',
            fixtureName: 'assertion_failing',
            instrumentationStdoutOverride: mismatchedFixtureStdout,
            instrumentationTimedOut: true,
            instrumentationExitCode: null,
          },
          manifest: failingManifest,
          fixturePath: failingPath,
        },
        {
          label: 'all-pass stdout on timeout in run',
          opts: {
            mode: 'run',
            fixtureName: 'known_ready',
            instrumentationStdoutOverride: completeReadyStdout,
            instrumentationTimedOut: true,
            instrumentationExitCode: null,
          },
          manifest: readyManifest,
          fixturePath: readyPath,
        },
        {
          label: 'all-pass stdout on nonzero exit in run',
          opts: {
            mode: 'run',
            fixtureName: 'known_ready',
            instrumentationStdoutOverride: completeReadyStdout,
            instrumentationExitCode: 1,
          },
          manifest: readyManifest,
          fixturePath: readyPath,
        },
        {
          label: 'all-pass stdout on signal in run',
          opts: {
            mode: 'run',
            fixtureName: 'known_ready',
            instrumentationStdoutOverride: completeReadyStdout,
            instrumentationExitCode: 0,
            instrumentationSignal: 'SIGTERM',
          },
          manifest: readyManifest,
          fixturePath: readyPath,
        },
        {
          label: 'all-pass stdout with child error in run',
          opts: {
            mode: 'run',
            fixtureName: 'known_ready',
            instrumentationStdoutOverride: completeReadyStdout,
            instrumentationError: new Error('late child error'),
          },
          manifest: readyManifest,
          fixturePath: readyPath,
        },
        {
          label: 'all-pass stdout on timeout in probe',
          opts: {
            mode: 'probe',
            fixtureName: 'known_ready',
            instrumentationStdoutOverride: completeReadyStdout,
            instrumentationTimedOut: true,
            instrumentationExitCode: null,
          },
          manifest: readyManifest,
          fixturePath: readyPath,
        },
        {
          label: 'all-pass stdout on nonzero exit in probe',
          opts: {
            mode: 'probe',
            fixtureName: 'known_ready',
            instrumentationStdoutOverride: completeReadyStdout,
            instrumentationExitCode: 1,
          },
          manifest: readyManifest,
          fixturePath: readyPath,
        },
        {
          label: 'degraded assertions on timeout in probe',
          opts: {
            mode: 'probe',
            fixtureName: 'known_ready',
            observedAssertionValues: {
              screen_rendered: 'visible',
              status_badge: 'degraded',
              primary_action: 'enabled',
            },
            instrumentationTimedOut: true,
            instrumentationExitCode: null,
          },
          manifest: readyManifest,
          fixturePath: readyPath,
        },
      ];

      for (const tc of unknownCases) {
        const harness = createInMemoryDriverHarness(tc.opts);
        const driverRes = await runP4AndroidDriver(harness);
        if (tc.opts.mode === 'probe') {
          expect(driverRes, tc.label).toEqual({
            ready: false,
            outcome: 'unknown',
            reason: 'contradictory_observation',
          });
        } else {
          expect(driverRes, tc.label).toEqual({
            unknown: true,
            reason: 'contradictory_observation',
          });
          const runnerRes = await passDriverResultToRunner(tc.manifest, tc.fixturePath, driverRes);
          expect(runnerRes, tc.label).toEqual({
            kind: 'unknown',
            reason: 'contradictory_observation',
          });
        }
        expect(harness.isAdbServerStopped(), tc.label).toBe(true);
      }

      const emptyTimeout = createInMemoryDriverHarness({
        mode: 'run',
        fixtureName: 'known_ready',
        instrumentationStdoutOverride: '',
        instrumentationTimedOut: true,
        instrumentationExitCode: null,
      });
      const emptyTimeoutDriverRes = await runP4AndroidDriver(emptyTimeout);
      expect(emptyTimeoutDriverRes).toEqual({
        unavailable: true,
        reason: 'execution_timed_out',
      });
      expect(
        await passDriverResultToRunner(readyManifest, readyPath, emptyTimeoutDriverRes),
      ).toEqual({
        kind: 'unavailable',
        reason: 'execution_timed_out',
      });

      const emptyNonzero = createInMemoryDriverHarness({
        mode: 'run',
        fixtureName: 'known_ready',
        instrumentationStdoutOverride: '',
        instrumentationExitCode: 1,
      });
      const emptyNonzeroDriverRes = await runP4AndroidDriver(emptyNonzero);
      expect(emptyNonzeroDriverRes).toEqual({
        unavailable: true,
        reason: 'runtime_unavailable',
      });
      expect(
        await passDriverResultToRunner(readyManifest, readyPath, emptyNonzeroDriverRes),
      ).toEqual({
        kind: 'unavailable',
        reason: 'runtime_unavailable',
      });
    });
  });

  it('distinguishes actual close from ChildProcess error/failed-kill in defaultExecBounded with bounded close wait and propagates suspect exec results across driver commands', async () => {
    const defaultExecBounded = await loadDefaultExecBounded();
    const runP4AndroidDriver = await loadRunP4AndroidDriver();

    const makeFakeChild = (killImpl: (sig?: string) => boolean) => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: (sig?: string) => boolean;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = killImpl;
      return child;
    };

    // 1. Timeout whose kill emits error and returns false, never closes -> reaped:false, killFailed:true, error set.
    let childKillErrNoClose: ReturnType<typeof makeFakeChild> | undefined;
    const resKillErrNoClose = await defaultExecBounded('/fake/cmd', [], {
      timeoutMs: 15,
      closeWaitMs: 25,
      spawnImpl: () => {
        childKillErrNoClose = makeFakeChild(() => {
          childKillErrNoClose?.emit('error', new Error('kill EPERM'));
          return false;
        });
        return childKillErrNoClose;
      },
    });
    expect(resKillErrNoClose.timedOut).toBe(true);
    expect(resKillErrNoClose.reaped).toBe(false);
    expect(resKillErrNoClose.exitCode).toBeNull();
    expect(resKillErrNoClose.signal).toBeNull();
    expect(resKillErrNoClose.killFailed).toBe(true);
    expect(resKillErrNoClose.error).toBeInstanceOf(Error);
    // Late close after settlement must be a safe no-op.
    childKillErrNoClose?.emit('close', 0, null);

    // 2. Timeout whose kill throws synchronously, never closes -> reaped:false, killFailed:true, error set.
    const resKillThrows = await defaultExecBounded('/fake/cmd', [], {
      timeoutMs: 15,
      closeWaitMs: 25,
      spawnImpl: () =>
        makeFakeChild(() => {
          throw new Error('kill threw');
        }),
    });
    expect(resKillThrows.timedOut).toBe(true);
    expect(resKillThrows.reaped).toBe(false);
    expect(resKillThrows.killFailed).toBe(true);
    expect(resKillThrows.error).toBeInstanceOf(Error);

    // 3. Timeout whose kill returns true, never closes -> bounded wait expires with reaped:false.
    const resTimeoutNoClose = await defaultExecBounded('/fake/cmd', [], {
      timeoutMs: 15,
      closeWaitMs: 25,
      spawnImpl: () => makeFakeChild(() => true),
    });
    expect(resTimeoutNoClose.timedOut).toBe(true);
    expect(resTimeoutNoClose.reaped).toBe(false);
    expect(resTimeoutNoClose.killFailed).toBe(false);
    expect(resTimeoutNoClose.error).toBeNull();

    // 4. Child emits error followed by close -> reaped:true, error preserved separately.
    const resErrThenClose = await defaultExecBounded('/fake/cmd', [], {
      timeoutMs: 200,
      closeWaitMs: 25,
      spawnImpl: () => {
        const child = makeFakeChild(() => true);
        queueMicrotask(() => {
          child.emit('error', new Error('child error'));
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    expect(resErrThenClose.reaped).toBe(true);
    expect(resErrThenClose.error).toBeInstanceOf(Error);

    // 5. Child emits error alone with no close -> bounded wait expires with reaped:false, error preserved.
    const resErrNoClose = await defaultExecBounded('/fake/cmd', [], {
      timeoutMs: 200,
      closeWaitMs: 25,
      spawnImpl: () => {
        const child = makeFakeChild(() => true);
        queueMicrotask(() => {
          child.emit('error', new Error('spawn failed'));
        });
        return child;
      },
    });
    expect(resErrNoClose.reaped).toBe(false);
    expect(resErrNoClose.exitCode).toBeNull();
    expect(resErrNoClose.error).toBeInstanceOf(Error);

    // 6. Signal-only close -> reaped:true, exitCode:null, signal preserved.
    const resSignalOnly = await defaultExecBounded('/fake/cmd', [], {
      timeoutMs: 200,
      closeWaitMs: 25,
      spawnImpl: () => {
        const child = makeFakeChild(() => true);
        queueMicrotask(() => {
          child.emit('close', null, 'SIGTERM');
        });
        return child;
      },
    });
    expect(resSignalOnly.reaped).toBe(true);
    expect(resSignalOnly.exitCode).toBeNull();
    expect(resSignalOnly.signal).toBe('SIGTERM');
    expect(resSignalOnly.error).toBeNull();

    // 7. Truncation with close vs without close.
    const resTruncClosed = await defaultExecBounded('/fake/cmd', [], {
      timeoutMs: 200,
      closeWaitMs: 25,
      maxOutputBytes: 4,
      spawnImpl: () => {
        const child = makeFakeChild(() => {
          queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
          return true;
        });
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('123456'));
        });
        return child;
      },
    });
    expect(resTruncClosed.outputTruncated).toBe(true);
    expect(resTruncClosed.reaped).toBe(true);
    expect(resTruncClosed.stdout).toBe('1234');

    const resTruncNoClose = await defaultExecBounded('/fake/cmd', [], {
      timeoutMs: 200,
      closeWaitMs: 25,
      maxOutputBytes: 4,
      spawnImpl: () => {
        const child = makeFakeChild(() => false);
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('123456'));
        });
        return child;
      },
    });
    expect(resTruncNoClose.outputTruncated).toBe(true);
    expect(resTruncNoClose.reaped).toBe(false);
    expect(resTruncNoClose.killFailed).toBe(true);

    // 8. Synchronous spawn throw fails closed without rejecting.
    const resSpawnThrows = await defaultExecBounded('/fake/cmd', [], {
      timeoutMs: 200,
      closeWaitMs: 25,
      spawnImpl: () => {
        throw new Error('sync spawn throw');
      },
    });
    expect(resSpawnThrows.reaped).toBe(false);
    expect(resSpawnThrows.exitCode).toBeNull();
    expect(resSpawnThrows.error).toBeInstanceOf(Error);

    // 9. Propagate suspect execBounded results (error / killFailed / signal-only) across driver commands.
    const startServerExact = `* daemon not running; starting now at tcp:${SCOPED_ADB_PORT}\n* daemon started successfully\n`;
    const suspectCmdCases: readonly {
      readonly label: string;
      readonly opts: Partial<MockDriverOptions>;
      readonly expectedDiagnostic?: string;
    }[] = [
      {
        label: 'version error with exitCode 0',
        opts: {
          versionResultOverride: {
            exitCode: 0,
            stdout: `Android emulator version ${EMULATOR_VERSION}\n`,
            stderr: '',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
            error: new Error('version err'),
          },
        },
      },
      {
        label: 'start-server exact output with error',
        opts: {
          startServerResultOverride: {
            exitCode: 0,
            stdout: startServerExact,
            stderr: '',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
            error: new Error('start-server err'),
          },
        },
      },
      {
        label: 'pre-devices killFailed',
        opts: {
          preDevicesResultOverride: {
            exitCode: 0,
            stdout: 'List of devices attached\n',
            stderr: '',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
            killFailed: true,
          },
        },
      },
      {
        label: 'devices poll error',
        opts: {
          devicesResultOverride: {
            exitCode: 0,
            stdout: `List of devices attached\n${EXPECTED_SERIAL}\tdevice\n`,
            stderr: '',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
            error: new Error('devices err'),
          },
        },
      },
      {
        label: 'getprop signal-only without timeout',
        opts: {
          getpropResultOverride: {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '1\n',
            stderr: '',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
          },
        },
      },
      {
        label: 'emu kill error with exitCode 0',
        opts: {
          emuKillResultOverride: {
            exitCode: 0,
            stdout: '',
            stderr: '',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
            error: new Error('emu kill err'),
          },
        },
        expectedDiagnostic: 'emulator_teardown_failed',
      },
      {
        label: 'kill-server killFailed with exitCode 0',
        opts: {
          adbKillServerResultOverride: {
            exitCode: 0,
            stdout: '',
            stderr: '',
            timedOut: false,
            outputTruncated: false,
            reaped: true,
            killFailed: true,
          },
        },
        expectedDiagnostic: 'adb_server_teardown_failed',
      },
    ];

    for (const tc of suspectCmdCases) {
      const harness = createInMemoryDriverHarness({
        mode: 'probe',
        ...tc.opts,
      });
      const res = await runP4AndroidDriver(harness);
      expect(res, tc.label).toEqual({
        ready: false,
        outcome: 'unknown',
        reason: 'contradictory_observation',
        ...(tc.expectedDiagnostic ? { diagnosticCode: tc.expectedDiagnostic } : {}),
      });
      if (tc.label.startsWith('start-server')) {
        expect(
          harness.commands.some((c) => c.includes('devices')),
          tc.label,
        ).toBe(false);
        expect(harness.startedEmulators, tc.label).toHaveLength(0);
        expect(
          harness.commands.some((c) => c.includes('kill-server')),
          tc.label,
        ).toBe(false);
      }
    }
  });

  it('enforces explicit precedence across polling devices/getprop and am instrument with and without concurrent emulator death in driver and runner', async () => {
    const runP4AndroidDriver = await loadRunP4AndroidDriver();
    const readyFixture = getP4SyntheticFixture('known_ready');
    const failingFixture = getP4SyntheticFixture('assertion_failing');
    const makeHarnessManifest = (fixture: typeof readyFixture) =>
      createP4ApprovedManifest({
        emulatorVersion: EMULATOR_VERSION,
        emulatorDigest: sha256Of('emu-bin'),
        adbDigest: sha256Of('adb-bin'),
        avdImageDigest: sha256Of('avd-img'),
        avdName: AVD_NAME,
        emulatorPort: EMULATOR_PORT,
        instrumentationComponent: INSTRUMENTATION_COMPONENT,
        requiredLibraries: [
          { name: 'libc++.so', version: '17.0.6', digest: sha256Of('lib-cpp') },
          { name: 'libvulkan.so.1', version: '1.3.280', digest: sha256Of('lib-vulkan') },
        ],
        scopedAdbPort: SCOPED_ADB_PORT,
        fixtureName: fixture.name,
        fixtureDigest: fixture.contentDigest,
      });
    const readyManifest = makeHarnessManifest(readyFixture);
    const failingManifest = makeHarnessManifest(failingFixture);

    const completeReadyStdout = formatInstrumentationResult({
      fixtureName: readyFixture.name,
      fixtureId: readyFixture.payload.fixtureId,
      fixtureDigest: readyFixture.contentDigest,
      assertions: readyFixture.payload.assertions.map((a) => ({
        assertionId: a.assertionId,
        actual: a.fixtureValue,
      })),
    });
    const completeFailingStdout = formatInstrumentationResult({
      fixtureName: failingFixture.name,
      fixtureId: failingFixture.payload.fixtureId,
      fixtureDigest: failingFixture.contentDigest,
      assertions: failingFixture.payload.assertions.map((a) => ({
        assertionId: a.assertionId,
        actual: a.fixtureValue,
      })),
    });
    const stripFinalCode = (stdout: string) =>
      stdout
        .split('\n')
        .filter((line) => !line.startsWith('INSTRUMENTATION_CODE:'))
        .join('\n');

    await withTempWorkspace(async ({ fixtureDir, scratchBase, checkoutDir }) => {
      const { filePath: readyPath } = materializeReadOnlyP4Fixture(fixtureDir, 'known_ready');
      const { filePath: failingPath } = materializeReadOnlyP4Fixture(
        fixtureDir,
        'assertion_failing',
      );

      const passDriverResultToRunner = (
        manifest: ReturnType<typeof makeReadyManifest>,
        fixturePath: string,
        driverRes: P4DriverResult,
      ) =>
        executeP4IsolatedAndroidRun({
          manifest,
          boundary: makeSpecialistBoundary(undefined, async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify(driverRes),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          fixturePath,
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImagePathInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });

      const expectUnknownBoth = async (
        label: string,
        harness: ReturnType<typeof createInMemoryDriverHarness>,
        manifest: ReturnType<typeof makeReadyManifest>,
        fixturePath: string,
        expectedDiagnostic?: string,
      ) => {
        const diagField = expectedDiagnostic ? { diagnosticCode: expectedDiagnostic } : {};
        const driverRes = await runP4AndroidDriver(harness);
        expect(driverRes, label).toEqual({
          unknown: true,
          reason: 'contradictory_observation',
          ...diagField,
        });
        const runnerRes = await passDriverResultToRunner(manifest, fixturePath, driverRes);
        expect(runnerRes, label).toEqual({
          kind: 'unknown',
          reason: 'contradictory_observation',
          ...diagField,
        });
        expect(harness.isAdbServerStopped(), label).toBe(true);
      };

      const expectUnavailableBoth = async (
        label: string,
        harness: ReturnType<typeof createInMemoryDriverHarness>,
        manifest: ReturnType<typeof makeReadyManifest>,
        fixturePath: string,
        reason: 'runtime_unavailable' | 'execution_timed_out',
      ) => {
        const driverRes = await runP4AndroidDriver(harness);
        expect(driverRes, label).toEqual({
          unavailable: true,
          reason,
        });
        const runnerRes = await passDriverResultToRunner(manifest, fixturePath, driverRes);
        expect(runnerRes, label).toEqual({
          kind: 'unavailable',
          reason,
        });
        expect(harness.isAdbServerStopped(), label).toBe(true);
      };

      const wrapCommand = (
        harness: ReturnType<typeof createInMemoryDriverHarness>,
        match: (cmd: string, args: readonly string[], callIndex: number) => boolean,
        transform: (r: Record<string, unknown>) => Record<string, unknown>,
      ) => {
        let count = 0;
        const orig = harness.execBounded;
        harness.execBounded = async (cmd, args, opts) => {
          const r = await orig(cmd, args, opts);
          const idx = count;
          count += 1;
          if (match(cmd, args, idx)) {
            return transform(r);
          }
          return r;
        };
      };

      // 1. Paired polling devices matrix: alone vs + concurrent clean emulator death.
      const devicesUnknownTransforms: readonly {
        readonly label: string;
        readonly transform: (r: Record<string, unknown>) => Record<string, unknown>;
      }[] = [
        {
          label: 'devices suspect unreaped killFailed',
          transform: (r) => ({ ...r, exitCode: null, reaped: false, killFailed: true }),
        },
        {
          label: 'devices unrequested SIGTERM without timeout',
          transform: (r) => ({
            ...r,
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            timedOut: false,
          }),
        },
        {
          label: 'devices unrequested SIGTERM with timedOut',
          transform: (r) => ({
            ...r,
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            timedOut: true,
          }),
        },
        {
          label: 'devices malformed stdout on exitCode 0',
          transform: (r) => ({ ...r, exitCode: 0, stdout: 'partial-devices-output\n' }),
        },
        {
          label: 'devices partial stdout on exitCode 1',
          transform: (r) => ({ ...r, exitCode: 1, stdout: 'List of devices attached\n' }),
        },
        {
          label: 'devices partial stdout on verified SIGKILL timeout',
          transform: (r) => ({
            ...r,
            exitCode: null,
            signal: 'SIGKILL',
            stdout: 'List of devices attached\n',
            timedOut: true,
          }),
        },
      ];

      for (const tc of devicesUnknownTransforms) {
        for (const killEmulatorDuringDevices of [false, true]) {
          const harness = createInMemoryDriverHarness({
            mode: 'run',
            fixtureName: 'known_ready',
            killEmulatorDuringDevices,
          });
          wrapCommand(
            harness,
            (_cmd, args) => args.includes('devices') && harness.startedEmulators.length > 0,
            tc.transform,
          );
          await expectUnknownBoth(
            `${tc.label} (kill=${String(killEmulatorDuringDevices)})`,
            harness,
            readyManifest,
            readyPath,
          );
        }
      }

      // Paired devices controls: clean reaped death vs unreaped death vs confirmed no-output timeout.
      await expectUnavailableBoth(
        'devices normal child + clean reaped emulator death',
        createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          killEmulatorDuringDevices: true,
        }),
        readyManifest,
        readyPath,
        'runtime_unavailable',
      );
      await expectUnknownBoth(
        'devices normal child + unreaped emulator death',
        createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          killEmulatorDuringDevices: true,
          killEmulatorUnreaped: true,
        }),
        readyManifest,
        readyPath,
        'emulator_teardown_failed',
      );
      const devicesEmptyTimeout = createInMemoryDriverHarness({
        mode: 'run',
        fixtureName: 'known_ready',
      });
      wrapCommand(
        devicesEmptyTimeout,
        (_cmd, args) => args.includes('devices') && devicesEmptyTimeout.startedEmulators.length > 0,
        (r) => ({ ...r, exitCode: null, signal: 'SIGKILL', stdout: '', timedOut: true }),
      );
      await expectUnavailableBoth(
        'devices genuine no-output confirmed SIGKILL timeout',
        devicesEmptyTimeout,
        readyManifest,
        readyPath,
        'execution_timed_out',
      );

      // 2. Paired polling getprop matrix (including exact review #8 repro).
      const getpropUnknownTransforms: readonly {
        readonly label: string;
        readonly transform: (r: Record<string, unknown>) => Record<string, unknown>;
      }[] = [
        {
          label: 'getprop suspect unreaped killFailed',
          transform: (r) => ({ ...r, exitCode: null, reaped: false, killFailed: true }),
        },
        {
          label: 'getprop unrequested SIGTERM without timeout',
          transform: (r) => ({
            ...r,
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            timedOut: false,
          }),
        },
        {
          label: 'getprop unrequested SIGTERM with timedOut',
          transform: (r) => ({
            ...r,
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            timedOut: true,
          }),
        },
        {
          label: 'getprop malformed stdout on exitCode 0',
          transform: (r) => ({ ...r, exitCode: 0, stdout: 'partial-prop\n' }),
        },
        {
          label: 'getprop partial stdout on exitCode 1',
          transform: (r) => ({ ...r, exitCode: 1, stdout: '1\n' }),
        },
        {
          label: 'getprop partial stdout on verified SIGKILL timeout',
          transform: (r) => ({
            ...r,
            exitCode: null,
            signal: 'SIGKILL',
            stdout: '1\n',
            timedOut: true,
          }),
        },
      ];

      for (const tc of getpropUnknownTransforms) {
        for (const killEmulatorDuringGetprop of [false, true]) {
          const harness = createInMemoryDriverHarness({
            mode: 'run',
            fixtureName: 'known_ready',
            killEmulatorDuringGetprop,
          });
          wrapCommand(harness, (_cmd, args) => args.includes('sys.boot_completed'), tc.transform);
          await expectUnknownBoth(
            `${tc.label} (kill=${String(killEmulatorDuringGetprop)})`,
            harness,
            readyManifest,
            readyPath,
          );
        }
      }

      // Paired getprop controls.
      await expectUnavailableBoth(
        'getprop normal child + clean reaped emulator death',
        createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          killEmulatorDuringGetprop: true,
        }),
        readyManifest,
        readyPath,
        'runtime_unavailable',
      );
      const getpropEmptyTimeout = createInMemoryDriverHarness({
        mode: 'run',
        fixtureName: 'known_ready',
      });
      wrapCommand(
        getpropEmptyTimeout,
        (_cmd, args) => args.includes('sys.boot_completed'),
        (r) => ({ ...r, exitCode: null, signal: 'SIGKILL', stdout: '', timedOut: true }),
      );
      await expectUnavailableBoth(
        'getprop genuine no-output confirmed SIGKILL timeout',
        getpropEmptyTimeout,
        readyManifest,
        readyPath,
        'execution_timed_out',
      );

      // 3. Paired am instrument matrix (including exact review #8 repros).
      for (const killEmulatorDuringInstrument of [false, true]) {
        // Repro 1: partial failing assertionsJson without final INSTRUMENTATION_CODE + exitCode 1.
        const partialFailing = createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'assertion_failing',
          killEmulatorDuringInstrument,
        });
        wrapCommand(
          partialFailing,
          (_cmd, args) => args.includes('instrument'),
          (r) => ({
            ...r,
            stdout: stripFinalCode(typeof r['stdout'] === 'string' ? r['stdout'] : ''),
            exitCode: 1,
          }),
        );
        await expectUnknownBoth(
          `instrument partial failing without code + exitCode 1 (kill=${String(killEmulatorDuringInstrument)})`,
          partialFailing,
          failingManifest,
          failingPath,
        );

        // Repro 2: signal-only close with empty stdout and no timeout.
        const signalOnly = createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          instrumentationStdoutOverride: '',
          instrumentationExitCode: null,
          instrumentationSignal: 'SIGTERM',
          killEmulatorDuringInstrument,
        });
        await expectUnknownBoth(
          `instrument signal-only SIGTERM without timeout (kill=${String(killEmulatorDuringInstrument)})`,
          signalOnly,
          readyManifest,
          readyPath,
        );

        // Unrequested SIGTERM even when timedOut is true.
        const sigtermWithTimeout = createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          instrumentationStdoutOverride: '',
          instrumentationExitCode: null,
          instrumentationSignal: 'SIGTERM',
          instrumentationTimedOut: true,
          killEmulatorDuringInstrument,
        });
        await expectUnknownBoth(
          `instrument unrequested SIGTERM with timedOut (kill=${String(killEmulatorDuringInstrument)})`,
          sigtermWithTimeout,
          readyManifest,
          readyPath,
        );

        // Abnormal all-green instrumentation on exitCode 1 and on confirmed timeout.
        const abnormalAllGreenExit = createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          instrumentationStdoutOverride: completeReadyStdout,
          instrumentationExitCode: 1,
          killEmulatorDuringInstrument,
        });
        await expectUnknownBoth(
          `instrument abnormal all-green exitCode 1 (kill=${String(killEmulatorDuringInstrument)})`,
          abnormalAllGreenExit,
          readyManifest,
          readyPath,
        );

        const abnormalAllGreenTimeout = createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          instrumentationStdoutOverride: completeReadyStdout,
          instrumentationTimedOut: true,
          instrumentationExitCode: null,
          instrumentationSignal: 'SIGKILL',
          killEmulatorDuringInstrument,
        });
        await expectUnknownBoth(
          `instrument abnormal all-green timedOut (kill=${String(killEmulatorDuringInstrument)})`,
          abnormalAllGreenTimeout,
          readyManifest,
          readyPath,
        );

        // Probe abnormal all-green with concurrent death must never return ready:true or retryable unavailable.
        const probeAllGreenExit = createInMemoryDriverHarness({
          mode: 'probe',
          fixtureName: 'known_ready',
          instrumentationStdoutOverride: completeReadyStdout,
          instrumentationExitCode: 1,
          killEmulatorDuringInstrument,
        });
        expect(
          await runP4AndroidDriver(probeAllGreenExit),
          `probe abnormal all-green exitCode 1 (kill=${String(killEmulatorDuringInstrument)})`,
        ).toEqual({
          ready: false,
          outcome: 'unknown',
          reason: 'contradictory_observation',
        });

        // Malformed output on exitCode 0.
        const malformedOk = createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          instrumentationStdoutOverride: 'INSTRUMENTATION_STATUS: id=P4FixtureInstrumentation\n',
          instrumentationExitCode: 0,
          killEmulatorDuringInstrument,
        });
        await expectUnknownBoth(
          `instrument malformed stdout on exitCode 0 (kill=${String(killEmulatorDuringInstrument)})`,
          malformedOk,
          readyManifest,
          readyPath,
        );

        // Suspect child killFailed/unreaped on instrument.
        const suspectInstr = createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          instrumentationUnreaped: true,
          instrumentationKillFailed: true,
          instrumentationExitCode: null,
          killEmulatorDuringInstrument,
        });
        await expectUnknownBoth(
          `instrument suspect unreaped killFailed (kill=${String(killEmulatorDuringInstrument)})`,
          suspectInstr,
          readyManifest,
          readyPath,
        );

        // Complete fixture-bound product failure retained even with concurrent death + suspect child.
        const retainedComplete = createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'assertion_failing',
          instrumentationStdoutOverride: completeFailingStdout,
          instrumentationExitCode: 1,
          instrumentationUnreaped: true,
          killEmulatorDuringInstrument,
        });
        const retainedDriverRes = await runP4AndroidDriver(retainedComplete);
        expect(
          retainedDriverRes.trusted,
          `instrument retained failure (kill=${String(killEmulatorDuringInstrument)})`,
        ).toBe(true);
        expect(
          retainedDriverRes.assertions?.map((a) => a.passed),
          `instrument retained failure (kill=${String(killEmulatorDuringInstrument)})`,
        ).toEqual([true, false, false]);
        const retainedRunnerRes = await passDriverResultToRunner(
          failingManifest,
          failingPath,
          retainedDriverRes,
        );
        expect(retainedRunnerRes.kind).toBe('observation');
        if (retainedRunnerRes.kind === 'observation') {
          expect(retainedRunnerRes.report.classification.outcome).toBe('assertion_failure');
          expect(retainedRunnerRes.report.classification.isRetainedProductFailure).toBe(true);
        }
      }

      // Paired instrument controls: clean reaped death and genuine no-output confirmed timeout.
      await expectUnavailableBoth(
        'instrument normal all-green child + clean reaped emulator death',
        createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          killEmulatorDuringInstrument: true,
        }),
        readyManifest,
        readyPath,
        'runtime_unavailable',
      );
      await expectUnavailableBoth(
        'instrument genuine no-output confirmed SIGKILL timeout',
        createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          instrumentationStdoutOverride: '',
          instrumentationExitCode: null,
          instrumentationSignal: 'SIGKILL',
          instrumentationTimedOut: true,
        }),
        readyManifest,
        readyPath,
        'execution_timed_out',
      );
      await expectUnavailableBoth(
        'instrument genuine no-output nonzero exit',
        createInMemoryDriverHarness({
          mode: 'run',
          fixtureName: 'known_ready',
          instrumentationStdoutOverride: '',
          instrumentationExitCode: 1,
        }),
        readyManifest,
        readyPath,
        'runtime_unavailable',
      );
    });
  });
});
