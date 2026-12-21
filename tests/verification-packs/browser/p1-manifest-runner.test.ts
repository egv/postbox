import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import {
  loadApprovedProfileCatalog,
  loadApprovedProfileManifest,
  probeVerificationProfile,
  validateApprovedProfileManifest,
  type ApprovedSandboxBoundary,
} from '../../../src/adapters/verification-profiles';
import {
  P1_CHECK_ID,
  P1_DEFAULT_SANDBOX_BOUNDARY,
  P1_EXECUTOR_REF,
  P1_PROBE_REF,
  P1_PROFILE_VERSION,
  createP1ApprovedManifest,
  createP1ProbeRegistry,
  installP1PackManifest,
} from '../../../verification-packs/browser/p1-manifest';
import { executeP1IsolatedBrowserRun } from '../../../verification-packs/browser/p1-runner';
import {
  computeBrowserRuntimeDigest,
  createLinuxBrowserBwrapBoundary,
} from '../../../verification-packs/browser/p1-sandbox';

const BROWSER_VERSION = '131.0.6778.0';
const RUNTIME_DIGEST = '1'.repeat(64);
const FIXTURE_DIGEST = '2'.repeat(64);
const VIEWPORTS = [
  { id: 'mobile-360', width: 360, height: 800 },
  { id: 'mobile-390', width: 390, height: 800 },
  { id: 'compact-554', width: 554, height: 800 },
  { id: 'desktop-1280', width: 1280, height: 800 },
] as const;

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DRIVER_SCRIPT_PATH = fileURLToPath(
  new URL('../../../verification-packs/browser/scripts/p1-browser-driver.mjs', import.meta.url),
);

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBytes = Buffer.alloc(4);
  lenBytes.writeUInt32BE(data.length, 0);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([lenBytes, typeBytes, data, crcBytes]);
}

function createSyntheticPngBuffer(): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const rawScanline = Buffer.from([0x00, 0xff, 0xff, 0xff, 0xff]);
  const idat = deflateSync(rawScanline);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const VALID_PNG_BYTES = createSyntheticPngBuffer();
const VALID_PNG_BASE64 = VALID_PNG_BYTES.toString('base64');

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeBoundary(overrides: Partial<ApprovedSandboxBoundary> = {}): ApprovedSandboxBoundary {
  return {
    id: P1_DEFAULT_SANDBOX_BOUNDARY,
    supportsNetworkModes: ['none'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 2048,
    maxCpus: 2,
    maxPidsLimit: 256,
    maxOutputBytes: 64 * 1024,
    async runBounded() {
      return { kind: 'spawn_error', code: 'EACCES', reaped: true };
    },
    ...overrides,
  };
}

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-p1-runner-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function runDriver(
  args: readonly string[],
  stdinJson: string,
  cwd: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [DRIVER_SCRIPT_PATH, ...args],
      { cwd, timeout: 15_000, maxBuffer: 64 * 1024 },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: code });
      },
    );
    child.stdin?.end(stdinJson);
  });
}

interface FakeBrowserOptions {
  readonly fileName?: string;
  readonly versionText: string;
  readonly navigateErrorText?: string;
  readonly skipLoadEvent?: boolean;
  readonly spoofInnerWidth?: number;
  readonly spoofClientWidth?: number;
  readonly overflowScrollWidthForNarrow?: number;
}

function writeFakeBrowserScript(dir: string, options: FakeBrowserOptions): string {
  const scriptPath = join(dir, options.fileName ?? 'fake-browser.mjs');
  const script = `#!${process.execPath}
import { createReadStream, createWriteStream } from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write(${JSON.stringify(`${options.versionText}\n`)});
  process.exit(0);
}
if (args.includes('--no-sandbox') || args.includes('--disable-setuid-sandbox') || args.includes('--disable-web-security')) {
  process.stderr.write('forbidden flag passed\\n');
  process.exit(2);
}

const readPipe = createReadStream(null, { fd: 3 });
const writePipe = createWriteStream(null, { fd: 4 });
let buf = '';
const send = (obj) => writePipe.write(JSON.stringify(obj) + '\\0');
let currentWidth = 360;
let currentHeight = 800;
let currentMobile = false;
let lastUrl = 'about:blank';

readPipe.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx = buf.indexOf('\\0');
  while (idx !== -1) {
    const raw = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Target.createTarget') {
        send({ id: msg.id, result: { targetId: 't1' } });
      } else if (msg.method === 'Target.attachToTarget') {
        send({ id: msg.id, result: { sessionId: 's1' } });
      } else if (msg.method === 'Page.enable') {
        send({ id: msg.id, sessionId: msg.sessionId, result: {} });
      } else if (msg.method === 'Page.navigate') {
        lastUrl = msg.params.url;
        const errText = ${JSON.stringify(options.navigateErrorText ?? '')};
        const result = errText ? { frameId: 'f1', errorText: errText } : { frameId: 'f1' };
        send({ id: msg.id, sessionId: msg.sessionId, result });
        if (!${JSON.stringify(options.skipLoadEvent ?? false)}) {
          send({ method: 'Page.loadEventFired', sessionId: msg.sessionId, params: { timestamp: 1 } });
        }
      } else if (msg.method === 'Emulation.setDeviceMetricsOverride') {
        currentWidth = msg.params.width;
        currentHeight = msg.params.height;
        currentMobile = Boolean(msg.params.mobile);
        send({ id: msg.id, sessionId: msg.sessionId, result: {} });
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params.expression);
        if (expr.includes('requestAnimationFrame')) {
          send({ id: msg.id, sessionId: msg.sessionId, result: { result: { type: 'undefined' } } });
        } else if (expr.includes('readyState') && !expr.includes('scrollWidth')) {
          send({
            id: msg.id,
            sessionId: msg.sessionId,
            result: { result: { type: 'object', value: { href: lastUrl, readyState: 'complete' } } },
          });
        } else {
          const clientWidth = ${JSON.stringify(options.spoofClientWidth ?? null)} ?? currentWidth;
          const overflowWidth = ${JSON.stringify(options.overflowScrollWidthForNarrow ?? null)};
          const scrollWidth = overflowWidth !== null && currentWidth < 768 ? overflowWidth : clientWidth;
          const defaultInnerWidth = overflowWidth !== null && currentWidth < 768 && currentMobile ? Math.max(currentWidth, scrollWidth) : currentWidth;
          const innerWidth = ${JSON.stringify(options.spoofInnerWidth ?? null)} ?? defaultInnerWidth;
          const horizontalOverflowPx = Math.max(0, scrollWidth - clientWidth);
          send({
            id: msg.id,
            sessionId: msg.sessionId,
            result: {
              result: {
                type: 'object',
                value: {
                  locationHref: lastUrl,
                  readyState: 'complete',
                  innerWidth,
                  innerHeight: currentHeight,
                  scrollWidth,
                  clientWidth,
                  scrollHeight: 1200,
                  clientHeight: currentHeight,
                  horizontalOverflowPx,
                  wrappedElements: [{ selector: '[data-no-wrap="true"]#0', lineCount: 1, overflowsViewport: horizontalOverflowPx > 0 }],
                },
              },
            },
          });
        }
      } else if (msg.method === 'Page.captureScreenshot') {
        send({ id: msg.id, sessionId: msg.sessionId, result: { data: ${JSON.stringify(VALID_PNG_BASE64)} } });
      }
    }
    idx = buf.indexOf('\\0');
  }
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe('P1 manifest, sandbox boundary, driver, and runner', () => {
  it('createP1ApprovedManifest pins isolation and digests and probeVerificationProfile classifies denied browser launch as unavailable sandbox_denied', async () => {
    const manifest = createP1ApprovedManifest({
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: RUNTIME_DIGEST,
      fixtureName: 'fitting',
      fixtureDigest: FIXTURE_DIGEST,
      viewports: VIEWPORTS,
    });

    const validated = validateApprovedProfileManifest(manifest);
    expect(validated.checkId).toBe(P1_CHECK_ID);
    expect(validated.profileVersion).toBe(P1_PROFILE_VERSION);
    expect(validated.probeRef).toBe(P1_PROBE_REF);
    expect(validated.executorRef).toBe(P1_EXECUTOR_REF);
    expect(validated.isolation).toEqual({
      network: 'none',
      readOnlyInput: true,
      scratchMode: 'disposable_outside_checkout',
      noGitMetadata: true,
      noHostCredentials: true,
      sandboxBoundary: P1_DEFAULT_SANDBOX_BOUNDARY,
    });
    expect(validated.expectedEvidence).toEqual([
      {
        kind: 'browser_viewport_geometry',
        requiredDigests: ['geometry', 'screenshots', 'fixture', 'runtime'],
      },
    ]);
    expect(validated.inputs['coverageMode']).toBe('css_viewport_emulation_only');
    expect(validated.inputs['physicalDeviceClaimed']).toBe(false);
    expect(validated.inputsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(validated.profileDigest).toMatch(/^[0-9a-f]{64}$/);

    const deniedBoundary = makeBoundary();
    const registry = createP1ProbeRegistry({
      browserExecutableInSandbox: '/browser-runtime/chrome',
      boundary: deniedBoundary,
    });

    await withTempDir(async (scratchBase) => {
      const probeResult = await probeVerificationProfile(manifest, registry, {
        scratchBaseDir: scratchBase,
      });
      expect(probeResult.status).toBe('unready');
      expect(probeResult.outcome).toBe('unavailable');
      expect(probeResult.reason).toBe('sandbox_denied');
      expect(probeResult.isFailClosed).toBe(true);
    });
  });

  it('installs manifest loadable by #79 catalog loader and rejects symlinks, traversal names, and overwrites', async () => {
    const manifest = createP1ApprovedManifest({
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: RUNTIME_DIGEST,
      fixtureName: 'fitting',
      fixtureDigest: FIXTURE_DIGEST,
      viewports: VIEWPORTS,
    });
    const registry = createP1ProbeRegistry({
      browserExecutableInSandbox: '/browser-runtime/chrome',
      boundary: makeBoundary(),
    });

    await withTempDir((dir) => {
      const installedPath = installP1PackManifest(dir, 'p1-browser.json', manifest);
      try {
        expect(statSync(installedPath).mode & 0o777).toBe(0o444);
        const loaded = loadApprovedProfileManifest(dir, 'p1-browser.json', { registry });
        expect(loaded.profileDigest).toBe(manifest.profileDigest);

        const catalog = loadApprovedProfileCatalog(dir, registry);
        expect(catalog.get(P1_CHECK_ID)?.inputsDigest).toBe(manifest.inputsDigest);

        expect(() => installP1PackManifest(dir, 'p1-browser.json', manifest)).toThrow();
      } finally {
        chmodSync(installedPath, 0o600);
      }

      expect(() => installP1PackManifest('relative/dir', 'a.json', manifest)).toThrow();
      expect(() => installP1PackManifest(dir, '../escape.json', manifest)).toThrow();
      expect(() => installP1PackManifest(dir, 'bad.txt', manifest)).toThrow();

      const linkDir = join(dir, 'link');
      symlinkSync(dir, linkDir);
      expect(() => installP1PackManifest(linkDir, 'b.json', manifest)).toThrow();
    });

    expect(() =>
      createP1ApprovedManifest({
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: 'bad',
        fixtureName: 'fitting',
        fixtureDigest: FIXTURE_DIGEST,
        viewports: VIEWPORTS,
      }),
    ).toThrow();
    expect(() =>
      createP1ApprovedManifest({
        browserVersion: BROWSER_VERSION,
        browserRuntimeDigest: RUNTIME_DIGEST,
        fixtureName: 'fitting',
        fixtureDigest: FIXTURE_DIGEST,
        viewports: [VIEWPORTS[0], VIEWPORTS[0]],
      }),
    ).toThrow();
    expect(() =>
      createP1ProbeRegistry({
        browserExecutableInSandbox: 'relative/chrome',
        boundary: makeBoundary(),
      }),
    ).toThrow();
  });

  it('Linux browser bwrap boundary fails closed without unsandboxed fallback, vets mounts, and rejects weakened flags', async () => {
    const manifest = createP1ApprovedManifest({
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: RUNTIME_DIGEST,
      fixtureName: 'fitting',
      fixtureDigest: FIXTURE_DIGEST,
      viewports: VIEWPORTS,
    });

    await withTempDir(async (dir) => {
      const dummyExec = join(dir, 'node-bin');
      writeFileSync(dummyExec, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      chmodSync(dummyExec, 0o755);

      const nonExec = join(dir, 'non-exec');
      writeFileSync(nonExec, 'nope', { mode: 0o644 });

      const missingBoundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
        bwrapPath: join(dir, 'missing-bwrap'),
        systemdRunPath: join(dir, 'missing-systemd-run'),
        systemctlPath: join(dir, 'missing-systemctl'),
      });
      expect(missingBoundary.supportsNetworkModes).toEqual(['none']);

      const missingResult = await missingBoundary.runBounded({
        executablePath: dummyExec,
        args: [],
        cwd: dir,
        env: {},
        stdinJson: '{}',
        resourceBounds: manifest.resourceBounds,
        isolation: manifest.isolation,
      });
      expect(missingResult).toEqual({ kind: 'spawn_error', code: 'ENOENT', reaped: true });

      const nonExecBoundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
        bwrapPath: nonExec,
        systemdRunPath: dummyExec,
        systemctlPath: dummyExec,
      });
      expect(
        await nonExecBoundary.runBounded({
          executablePath: dummyExec,
          args: [],
          cwd: dir,
          env: {},
          stdinJson: '{}',
          resourceBounds: manifest.resourceBounds,
          isolation: manifest.isolation,
        }),
      ).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });

      const validToolsBoundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
        bwrapPath: dummyExec,
        systemdRunPath: dummyExec,
        systemctlPath: dummyExec,
      });
      expect(
        await validToolsBoundary.runBounded({
          executablePath: dummyExec,
          args: ['--no-sandbox'],
          cwd: dir,
          env: {},
          stdinJson: '{}',
          resourceBounds: manifest.resourceBounds,
          isolation: manifest.isolation,
        }),
      ).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });

      expect(
        await validToolsBoundary.runBounded({
          executablePath: dummyExec,
          args: [],
          cwd: dir,
          env: {},
          stdinJson: '{}',
          resourceBounds: manifest.resourceBounds,
          isolation: { ...manifest.isolation, network: 'loopback_isolated' },
        }),
      ).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });

      // Nested .git inside input dir rejected.
      const gitInputDir = join(dir, 'input-with-git');
      mkdirSync(join(gitInputDir, 'nested', '.git'), { recursive: true });
      const gitBoundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
        bwrapPath: dummyExec,
        systemdRunPath: dummyExec,
        systemctlPath: dummyExec,
        readOnlyInputDirs: [gitInputDir],
      });
      expect(
        await gitBoundary.runBounded({
          executablePath: dummyExec,
          args: [],
          cwd: dir,
          env: {},
          stdinJson: '{}',
          resourceBounds: manifest.resourceBounds,
          isolation: manifest.isolation,
        }),
      ).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });

      // Nested .env inside input dir rejected.
      const envInputDir = join(dir, 'input-with-env');
      mkdirSync(envInputDir, { recursive: true });
      writeFileSync(join(envInputDir, '.env'), 'SYNTHETIC=1');
      const envBoundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
        bwrapPath: dummyExec,
        systemdRunPath: dummyExec,
        systemctlPath: dummyExec,
        readOnlyInputDirs: [envInputDir],
      });
      expect(
        await envBoundary.runBounded({
          executablePath: dummyExec,
          args: [],
          cwd: dir,
          env: {},
          stdinJson: '{}',
          resourceBounds: manifest.resourceBounds,
          isolation: manifest.isolation,
        }),
      ).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });

      // Broad root mount rejected.
      for (const broadRoot of ['/', '/tmp', '/etc']) {
        const broadBoundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
          bwrapPath: dummyExec,
          systemdRunPath: dummyExec,
          systemctlPath: dummyExec,
          readOnlyInputDirs: [broadRoot],
        });
        expect(
          await broadBoundary.runBounded({
            executablePath: dummyExec,
            args: [],
            cwd: dir,
            env: {},
            stdinJson: '{}',
            resourceBounds: manifest.resourceBounds,
            isolation: manifest.isolation,
          }),
        ).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });
      }

      // Unapproved extra system path rejected.
      const unapprovedExtraDir = join(dir, 'arbitrary-sys');
      mkdirSync(unapprovedExtraDir, { recursive: true });
      const extraBoundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
        bwrapPath: dummyExec,
        systemdRunPath: dummyExec,
        systemctlPath: dummyExec,
        extraReadOnlySystemPaths: [unapprovedExtraDir],
      });
      expect(
        await extraBoundary.runBounded({
          executablePath: dummyExec,
          args: [],
          cwd: dir,
          env: {},
          stdinJson: '{}',
          resourceBounds: manifest.resourceBounds,
          isolation: manifest.isolation,
        }),
      ).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });

      // Symlink inside input dir rejected.
      const symInputDir = join(dir, 'input-with-symlink');
      mkdirSync(symInputDir, { recursive: true });
      symlinkSync(dummyExec, join(symInputDir, 'escape'));
      const symInputBoundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
        bwrapPath: dummyExec,
        systemdRunPath: dummyExec,
        systemctlPath: dummyExec,
        readOnlyInputDirs: [symInputDir],
      });
      expect(
        await symInputBoundary.runBounded({
          executablePath: dummyExec,
          args: [],
          cwd: dir,
          env: {},
          stdinJson: '{}',
          resourceBounds: manifest.resourceBounds,
          isolation: manifest.isolation,
        }),
      ).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });

      // Clean synthetic input dir passes vetting (reaches spawn instead of EACCES).
      const cleanInputDir = join(dir, 'clean-input');
      mkdirSync(cleanInputDir, { recursive: true });
      writeFileSync(join(cleanInputDir, 'fixture.html'), '<!doctype html><p>ok</p>');
      const cleanBoundary = createLinuxBrowserBwrapBoundary(P1_DEFAULT_SANDBOX_BOUNDARY, {
        bwrapPath: dummyExec,
        systemdRunPath: dummyExec,
        systemctlPath: dummyExec,
        readOnlyInputDirs: [cleanInputDir],
      });
      const cleanResult = await cleanBoundary.runBounded({
        executablePath: dummyExec,
        args: [],
        cwd: dir,
        env: {},
        stdinJson: '{}',
        resourceBounds: manifest.resourceBounds,
        isolation: manifest.isolation,
      });
      expect(cleanResult.kind).toBe('exited');

      const linkFile = join(dir, 'ro-link');
      symlinkSync(dummyExec, linkFile);
      expect(
        await validToolsBoundary.runBounded({
          executablePath: dummyExec,
          args: [linkFile],
          readOnlyFiles: [linkFile],
          cwd: dir,
          env: {},
          stdinJson: '{}',
          resourceBounds: manifest.resourceBounds,
          isolation: manifest.isolation,
        }),
      ).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });
    });
  });

  it('computeBrowserRuntimeDigest hashes regular executables and rejects symlinks and non-executables', async () => {
    await withTempDir((dir) => {
      const binPath = join(dir, 'chrome-bin');
      const payload = Buffer.from('#!/bin/sh\necho fake-browser\n', 'utf8');
      writeFileSync(binPath, payload, { mode: 0o755 });
      chmodSync(binPath, 0o755);
      expect(computeBrowserRuntimeDigest(binPath)).toBe(sha256Hex(payload));

      const nonExec = join(dir, 'not-exec');
      writeFileSync(nonExec, 'data', { mode: 0o644 });
      expect(() => computeBrowserRuntimeDigest(nonExec)).toThrow();

      const linkBin = join(dir, 'chrome-link');
      symlinkSync(binPath, linkBin);
      expect(() => computeBrowserRuntimeDigest(linkBin)).toThrow();

      expect(() => computeBrowserRuntimeDigest('relative/bin')).toThrow();
    });
  });

  it('runner enforces active checkout default guard, ..cache segment containment, mixed observation fail-closed, and real PNG validation', async () => {
    const manifest = createP1ApprovedManifest({
      browserVersion: BROWSER_VERSION,
      browserRuntimeDigest: RUNTIME_DIGEST,
      fixtureName: 'fitting',
      fixtureDigest: FIXTURE_DIGEST,
      viewports: VIEWPORTS,
    });

    await withTempDir(async (dir) => {
      const fixturePath = join(dir, 'fixture.html');
      writeFileSync(fixturePath, '<!doctype html><p>ok</p>', 'utf8');

      let launched = false;
      const trackingBoundary = makeBoundary({
        async runBounded() {
          launched = true;
          return { kind: 'spawn_error', code: 'EACCES', reaped: true };
        },
      });

      // Default active checkout guard rejects scratch inside repo even with checkoutRoots omitted.
      const insideActiveRepo = await executeP1IsolatedBrowserRun({
        manifest,
        boundary: trackingBoundary,
        fixturePath,
        browserExecutableInSandbox: '/browser-runtime/chrome',
        scratchBaseDir: join(REPO_ROOT, 'verification-packs'),
      });
      expect(insideActiveRepo).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(launched).toBe(false);

      // Descendant named '..cache' must still be caught as inside checkout root.
      const dotDotCacheDir = join(dir, '..cache');
      mkdirSync(dotDotCacheDir, { recursive: true });
      const dotDotOutcome = await executeP1IsolatedBrowserRun({
        manifest,
        boundary: trackingBoundary,
        fixturePath,
        browserExecutableInSandbox: '/browser-runtime/chrome',
        scratchBaseDir: dotDotCacheDir,
        checkoutRoots: [dir],
      });
      expect(dotDotOutcome).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(launched).toBe(false);

      // Wrong boundary id / insufficient memory / symlink fixture.
      expect(
        await executeP1IsolatedBrowserRun({
          manifest,
          boundary: makeBoundary({ id: 'other-boundary' }),
          fixturePath,
          browserExecutableInSandbox: '/browser-runtime/chrome',
          scratchBaseDir: dir,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });

      expect(
        await executeP1IsolatedBrowserRun({
          manifest,
          boundary: makeBoundary({ maxMemoryMb: 128 }),
          fixturePath,
          browserExecutableInSandbox: '/browser-runtime/chrome',
          scratchBaseDir: dir,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });

      const fixtureLink = join(dir, 'fixture-link.html');
      symlinkSync(fixturePath, fixtureLink);
      expect(
        await executeP1IsolatedBrowserRun({
          manifest,
          boundary: makeBoundary(),
          fixturePath: fixtureLink,
          browserExecutableInSandbox: '/browser-runtime/chrome',
          scratchBaseDir: dir,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'fixture_unavailable' });

      // Timeout, unreaped, malformed stdout.
      expect(
        await executeP1IsolatedBrowserRun({
          manifest,
          boundary: makeBoundary({
            async runBounded() {
              return {
                kind: 'exited',
                exitCode: null,
                signal: 'SIGKILL',
                stdout: '',
                outputTruncated: false,
                timedOut: true,
                reaped: true,
              };
            },
          }),
          fixturePath,
          browserExecutableInSandbox: '/browser-runtime/chrome',
          scratchBaseDir: dir,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'execution_timed_out' });

      expect(
        await executeP1IsolatedBrowserRun({
          manifest,
          boundary: makeBoundary({
            async runBounded() {
              return { kind: 'spawn_error', code: 'EACCES', reaped: false };
            },
          }),
          fixturePath,
          browserExecutableInSandbox: '/browser-runtime/chrome',
          scratchBaseDir: dir,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'execution_interrupted' });

      expect(
        await executeP1IsolatedBrowserRun({
          manifest,
          boundary: makeBoundary({
            async runBounded() {
              return {
                kind: 'exited',
                exitCode: 0,
                signal: null,
                stdout: 'not-json',
                outputTruncated: false,
                timedOut: false,
                reaped: true,
              };
            },
          }),
          fixturePath,
          browserExecutableInSandbox: '/browser-runtime/chrome',
          scratchBaseDir: dir,
        }),
      ).toEqual({ kind: 'unknown', reason: 'untrusted_observation' });

      // Mixed unavailable + trusted execution claim fails closed as unknown, never retryable unavailable.
      const mixedOutcome = await executeP1IsolatedBrowserRun({
        manifest,
        boundary: makeBoundary({
          async runBounded() {
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({
                unavailable: true,
                reason: 'sandbox_denied',
                trusted: true,
                viewports: [],
                screenshots: [],
              }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          },
        }),
        fixturePath,
        browserExecutableInSandbox: '/browser-runtime/chrome',
        scratchBaseDir: dir,
      });
      expect(mixedOutcome).toEqual({ kind: 'unknown', reason: 'contradictory_observation' });

      // Matching length + hash corrupt non-PNG bytes rejected as contradictory_observation.
      const corruptBytes = Buffer.from('NOT-A-VALID-PNG-PAYLOAD-EVEN-IF-HASH-MATCHES-0123456789');
      const corruptPngOutcome = await executeP1IsolatedBrowserRun({
        manifest,
        boundary: makeBoundary({
          async runBounded(spec) {
            writeFileSync(join(spec.cwd, 'mobile-360.png'), corruptBytes);
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({
                trusted: true,
                screenshots: [
                  {
                    viewportId: 'mobile-360',
                    mimeType: 'image/png',
                    byteLength: corruptBytes.byteLength,
                    sha256: sha256Hex(corruptBytes),
                  },
                ],
              }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          },
        }),
        fixturePath,
        browserExecutableInSandbox: '/browser-runtime/chrome',
        scratchBaseDir: dir,
      });
      expect(corruptPngOutcome).toEqual({ kind: 'unknown', reason: 'contradictory_observation' });

      // Corrupt PNG CRC with matching byteLength + recomputed SHA-256 must fail closed.
      const corruptCrcBytes = Buffer.from(VALID_PNG_BYTES);
      corruptCrcBytes[corruptCrcBytes.length - 1] =
        (corruptCrcBytes[corruptCrcBytes.length - 1] ?? 0) ^ 0xff;
      const corruptCrcOutcome = await executeP1IsolatedBrowserRun({
        manifest,
        boundary: makeBoundary({
          async runBounded(spec) {
            writeFileSync(join(spec.cwd, 'mobile-360.png'), corruptCrcBytes);
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({
                trusted: true,
                screenshots: [
                  {
                    viewportId: 'mobile-360',
                    mimeType: 'image/png',
                    byteLength: corruptCrcBytes.byteLength,
                    sha256: sha256Hex(corruptCrcBytes),
                  },
                ],
              }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          },
        }),
        fixturePath,
        browserExecutableInSandbox: '/browser-runtime/chrome',
        scratchBaseDir: dir,
      });
      expect(corruptCrcOutcome).toEqual({ kind: 'unknown', reason: 'contradictory_observation' });

      // Valid PNG with mismatched SHA-256 must fail closed.
      const wrongShaOutcome = await executeP1IsolatedBrowserRun({
        manifest,
        boundary: makeBoundary({
          async runBounded(spec) {
            writeFileSync(join(spec.cwd, 'mobile-360.png'), VALID_PNG_BYTES);
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({
                trusted: true,
                screenshots: [
                  {
                    viewportId: 'mobile-360',
                    mimeType: 'image/png',
                    byteLength: VALID_PNG_BYTES.byteLength,
                    sha256: '0'.repeat(64),
                  },
                ],
              }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          },
        }),
        fixturePath,
        browserExecutableInSandbox: '/browser-runtime/chrome',
        scratchBaseDir: dir,
      });
      expect(wrongShaOutcome).toEqual({ kind: 'unknown', reason: 'contradictory_observation' });

      // Valid synthetic PNG with matching digest succeeds and cleans up scratch.
      let capturedScratchDir = '';
      const validOutcome = await executeP1IsolatedBrowserRun({
        manifest,
        boundary: makeBoundary({
          async runBounded(spec) {
            capturedScratchDir = spec.cwd;
            writeFileSync(join(spec.cwd, 'mobile-360.png'), VALID_PNG_BYTES);
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({
                trusted: true,
                screenshots: [
                  {
                    viewportId: 'mobile-360',
                    mimeType: 'image/png',
                    byteLength: VALID_PNG_BYTES.byteLength,
                    sha256: sha256Hex(VALID_PNG_BYTES),
                  },
                ],
              }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          },
        }),
        fixturePath,
        browserExecutableInSandbox: '/browser-runtime/chrome',
        scratchBaseDir: dir,
      });
      expect(validOutcome.kind).toBe('observation');
      if (validOutcome.kind === 'observation') {
        expect(validOutcome.screenshots['mobile-360']).toEqual(new Uint8Array(VALID_PNG_BYTES));
      }
      expect(existsSync(capturedScratchDir)).toBe(false);

      // Cleanup failure fails closed.
      const cleanupFailed = await executeP1IsolatedBrowserRun({
        manifest,
        boundary: makeBoundary({
          async runBounded() {
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ trusted: true, screenshots: [] }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          },
        }),
        fixturePath,
        browserExecutableInSandbox: '/browser-runtime/chrome',
        scratchBaseDir: dir,
        cleanupScratch(scratchDir) {
          rmSync(scratchDir, { recursive: true, force: true });
          throw new Error('cleanup boom');
        },
      });
      expect(cleanupFailed).toEqual({
        kind: 'unavailable',
        reason: 'runtime_unavailable',
        diagnosticCode: 'scratch_cleanup_failed',
      });
    });
  });

  it('driver verifies runtime pin & exact version, enforces navigation & viewport fidelity, rejects forbidden flags, and distinguishes real overflow', async () => {
    const driverSource = readFileSync(DRIVER_SCRIPT_PATH, 'utf8');
    expect(driverSource.match(/--no-sandbox/g)?.length).toBe(1);
    expect(driverSource.match(/--disable-setuid-sandbox/g)?.length).toBe(1);
    expect(driverSource.match(/--disable-web-security/g)?.length).toBe(1);

    await withTempDir(async (dir) => {
      const fixtureHtml = '<!doctype html><p data-no-wrap="true">ok</p>';
      const fixturePath = join(dir, 'fixture.html');
      writeFileSync(fixturePath, fixtureHtml, 'utf8');
      const fixtureDigest = sha256Hex(fixtureHtml);

      const fakeBrowser = writeFakeBrowserScript(dir, {
        versionText: `Chromium ${BROWSER_VERSION}`,
      });
      const runtimeDigest = computeBrowserRuntimeDigest(fakeBrowser);

      const validStdin = JSON.stringify({
        inputs: {
          browserVersion: BROWSER_VERSION,
          browserRuntimeDigest: runtimeDigest,
          fixtureName: 'fitting',
          fixtureDigest,
          viewports: VIEWPORTS,
        },
      });

      // --no-sandbox rejected even as option value.
      expect(
        JSON.parse(
          (await runDriver(['--mode=probe', '--browser-bin', '--no-sandbox'], validStdin, dir))
            .stdout,
        ),
      ).toEqual({ ready: false, outcome: 'unavailable', reason: 'sandbox_denied' });

      expect(
        JSON.parse(
          (
            await runDriver(
              [
                '--mode=execute',
                '--browser-bin',
                fakeBrowser,
                '--fixture-path',
                fixturePath,
                '--no-sandbox',
              ],
              validStdin,
              dir,
            )
          ).stdout,
        ),
      ).toEqual({ unavailable: true, reason: 'sandbox_denied' });

      // Wrong runtime digest with SAME version rejected in both modes.
      const wrongDigestStdin = JSON.stringify({
        inputs: {
          browserVersion: BROWSER_VERSION,
          browserRuntimeDigest: '0'.repeat(64),
          fixtureName: 'fitting',
          fixtureDigest,
          viewports: VIEWPORTS,
        },
      });
      expect(
        JSON.parse(
          (await runDriver(['--mode=probe', '--browser-bin', fakeBrowser], wrongDigestStdin, dir))
            .stdout,
        ),
      ).toEqual({ ready: false, outcome: 'unavailable', reason: 'runtime_unavailable' });
      expect(
        JSON.parse(
          (
            await runDriver(
              [
                '--mode=execute',
                '--browser-bin',
                fakeBrowser,
                '--fixture-path',
                fixturePath,
                '--screenshots-dir',
                dir,
              ],
              wrongDigestStdin,
              dir,
            )
          ).stdout,
        ),
      ).toEqual({ unavailable: true, reason: 'runtime_unavailable' });

      // Substring version match (131.0.6778.01 vs 131.0.6778.0) rejected.
      const suffixBrowser = writeFakeBrowserScript(dir, {
        fileName: 'suffix-browser.mjs',
        versionText: `Chromium ${BROWSER_VERSION}1`,
      });
      const suffixDigest = computeBrowserRuntimeDigest(suffixBrowser);
      expect(
        JSON.parse(
          (
            await runDriver(
              ['--mode=probe', '--browser-bin', suffixBrowser],
              JSON.stringify({
                inputs: {
                  browserVersion: BROWSER_VERSION,
                  browserRuntimeDigest: suffixDigest,
                },
              }),
              dir,
            )
          ).stdout,
        ),
      ).toEqual({ ready: false, outcome: 'unavailable', reason: 'runtime_unavailable' });

      // Symlinked browser binary rejected.
      const browserLink = join(dir, 'browser-link');
      symlinkSync(fakeBrowser, browserLink);
      expect(
        JSON.parse(
          (await runDriver(['--mode=probe', '--browser-bin', browserLink], validStdin, dir)).stdout,
        ),
      ).toEqual({ ready: false, outcome: 'unavailable', reason: 'runtime_unavailable' });

      // Navigation errorText followed by load event must fail both probe and execute.
      const navErrBrowser = writeFakeBrowserScript(dir, {
        fileName: 'nav-err-browser.mjs',
        versionText: `Chromium ${BROWSER_VERSION}`,
        navigateErrorText: 'net::ERR_FAILED',
      });
      const navErrDigest = computeBrowserRuntimeDigest(navErrBrowser);
      const navErrStdin = JSON.stringify({
        inputs: {
          browserVersion: BROWSER_VERSION,
          browserRuntimeDigest: navErrDigest,
          fixtureName: 'fitting',
          fixtureDigest,
          viewports: VIEWPORTS,
        },
      });
      expect(
        JSON.parse(
          (await runDriver(['--mode=probe', '--browser-bin', navErrBrowser], navErrStdin, dir))
            .stdout,
        ),
      ).toEqual({ ready: false, outcome: 'unavailable', reason: 'runtime_unavailable' });
      expect(
        JSON.parse(
          (
            await runDriver(
              [
                '--mode=execute',
                '--browser-bin',
                navErrBrowser,
                '--fixture-path',
                fixturePath,
                '--screenshots-dir',
                dir,
              ],
              navErrStdin,
              dir,
            )
          ).stdout,
        ),
      ).toEqual({ unavailable: true, reason: 'runtime_unavailable' });

      // Wrong viewport dimensions (clientWidth 1024 for requested 360) must fail closed.
      const wrongVpBrowser = writeFakeBrowserScript(dir, {
        fileName: 'wrong-vp-browser.mjs',
        versionText: `Chromium ${BROWSER_VERSION}`,
        spoofInnerWidth: 1024,
        spoofClientWidth: 1024,
      });
      const wrongVpDigest = computeBrowserRuntimeDigest(wrongVpBrowser);
      const wrongVpStdin = JSON.stringify({
        inputs: {
          browserVersion: BROWSER_VERSION,
          browserRuntimeDigest: wrongVpDigest,
          fixtureName: 'fitting',
          fixtureDigest,
          viewports: [VIEWPORTS[0]],
        },
      });
      expect(
        JSON.parse(
          (
            await runDriver(
              [
                '--mode=execute',
                '--browser-bin',
                wrongVpBrowser,
                '--fixture-path',
                fixturePath,
                '--screenshots-dir',
                dir,
              ],
              wrongVpStdin,
              dir,
            )
          ).stdout,
        ),
      ).toEqual({ unavailable: true, reason: 'runtime_unavailable' });

      // Absent load event times out and fails (never swallowed).
      const noLoadBrowser = writeFakeBrowserScript(dir, {
        fileName: 'no-load-browser.mjs',
        versionText: `Chromium ${BROWSER_VERSION}`,
        skipLoadEvent: true,
      });
      const noLoadDigest = computeBrowserRuntimeDigest(noLoadBrowser);
      expect(
        JSON.parse(
          (
            await runDriver(
              ['--mode=probe', '--browser-bin', noLoadBrowser],
              JSON.stringify({
                inputs: {
                  browserVersion: BROWSER_VERSION,
                  browserRuntimeDigest: noLoadDigest,
                },
              }),
              dir,
            )
          ).stdout,
        ),
      ).toEqual({ ready: false, outcome: 'unavailable', reason: 'runtime_unavailable' });

      // Real horizontal overflow (innerWidth=360, clientWidth=360, scrollWidth=760) is measured accurately, not rejected as wrong viewport.
      const overflowBrowser = writeFakeBrowserScript(dir, {
        fileName: 'overflow-browser.mjs',
        versionText: `Chromium ${BROWSER_VERSION}`,
        overflowScrollWidthForNarrow: 760,
      });
      const overflowDigest = computeBrowserRuntimeDigest(overflowBrowser);
      const overflowExec = JSON.parse(
        (
          await runDriver(
            [
              '--mode=execute',
              '--browser-bin',
              overflowBrowser,
              '--fixture-path',
              fixturePath,
              '--screenshots-dir',
              dir,
            ],
            JSON.stringify({
              inputs: {
                browserVersion: BROWSER_VERSION,
                browserRuntimeDigest: overflowDigest,
                fixtureName: 'wrapping',
                fixtureDigest,
                viewports: [VIEWPORTS[0]],
              },
            }),
            dir,
          )
        ).stdout,
      ) as { trusted: boolean; viewports: Array<Record<string, unknown>> };
      expect(overflowExec.trusted).toBe(true);
      expect(overflowExec.viewports[0]?.['widthCssPx']).toBe(360);
      expect(overflowExec.viewports[0]?.['horizontalOverflowPx']).toBe(400);

      // Tampered fixture digest rejected.
      expect(
        JSON.parse(
          (
            await runDriver(
              [
                '--mode=execute',
                '--browser-bin',
                fakeBrowser,
                '--fixture-path',
                fixturePath,
                '--screenshots-dir',
                dir,
              ],
              JSON.stringify({
                inputs: {
                  browserVersion: BROWSER_VERSION,
                  browserRuntimeDigest: runtimeDigest,
                  fixtureName: 'fitting',
                  fixtureDigest: 'f'.repeat(64),
                  viewports: VIEWPORTS,
                },
              }),
              dir,
            )
          ).stdout,
        ),
      ).toEqual({ unavailable: true, reason: 'input_unavailable' });

      // Valid probe & execute roundtrip over fake CDP pipe.
      const probeJson = JSON.parse(
        (await runDriver(['--mode=probe', '--browser-bin', fakeBrowser], validStdin, dir)).stdout,
      ) as Record<string, unknown>;
      expect(probeJson['ready']).toBe(true);
      expect(probeJson['evidenceDigest']).toBe(sha256Hex(VALID_PNG_BYTES));

      const execJson = JSON.parse(
        (
          await runDriver(
            [
              '--mode=execute',
              '--browser-bin',
              fakeBrowser,
              '--fixture-path',
              fixturePath,
              '--screenshots-dir',
              dir,
            ],
            validStdin,
            dir,
          )
        ).stdout,
      ) as Record<string, unknown>;
      expect(execJson['trusted']).toBe(true);
      expect(execJson['browserRuntimeDigest']).toBe(runtimeDigest);
      expect(execJson['coverageMode']).toBe('css_viewport_emulation_only');
      expect(execJson['physicalDeviceClaimed']).toBe(false);
      expect(execJson['viewports']).toHaveLength(4);
      expect(existsSync(join(dir, 'mobile-360.png'))).toBe(true);
      expect(existsSync(join(dir, 'desktop-1280.png'))).toBe(true);
    });
  });
});
