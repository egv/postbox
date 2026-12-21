import { execFile, spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_STDIN_BYTES = 64 * 1024;
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_VIEWPORT_ID = /^[A-Za-z0-9._-]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_FLAGS = new Set([
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-web-security',
]);
const SANDBOX_DENIAL_PATTERN =
  /sandbox|user namespace|userns|zygote|SUID|EPERM|EACCES|Permission denied|No usable sandbox/i;

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function emitProbeUnavailable(reason) {
  emit({ ready: false, outcome: 'unavailable', reason });
}

function emitExecuteUnavailable(reason) {
  emit({ unavailable: true, reason });
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function digestsEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExactVersionToken(versionOutput, expectedVersion) {
  const tokenPattern = new RegExp(`(?:^|\\s)${escapeRegExp(expectedVersion)}(?:\\s|$)`);
  return tokenPattern.test(versionOutput);
}

function readUint32BE(bytes, offset) {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function isValidPngBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 33) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  let offset = 8;
  let chunkIndex = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) return false;
    const length = readUint32BE(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const dataStart = offset + 8;
    const nextOffset = dataStart + length + 4;
    if (nextOffset > bytes.byteLength) return false;

    if (chunkIndex === 0) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = readUint32BE(bytes, dataStart);
      const height = readUint32BE(bytes, dataStart + 4);
      if (width === 0 || height === 0) return false;
      sawIhdr = true;
    } else if (type === 'IHDR') {
      return false;
    } else if (type === 'IDAT') {
      sawIdat = true;
    } else if (type === 'IEND') {
      if (length !== 0 || nextOffset !== bytes.byteLength) return false;
      sawIend = true;
    }

    offset = nextOffset;
    chunkIndex += 1;
  }

  return sawIhdr && sawIdat && sawIend;
}

function errorCodeOf(err) {
  return err && typeof err === 'object' && 'code' in err ? err.code : '';
}

function parseCliArgs(argv) {
  let mode = null;
  let browserBin = null;
  let fixturePath = null;
  let screenshotsDir = null;
  let forbiddenFlag = false;
  let unknownFlag = false;

  // Pre-scan every token so forbidden flags cannot hide as option values.
  for (const rawArg of argv) {
    const flagName = typeof rawArg === 'string' ? rawArg.split('=')[0] : '';
    if (FORBIDDEN_FLAGS.has(flagName)) {
      forbiddenFlag = true;
    }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode=probe') {
      mode = 'probe';
    } else if (arg === '--mode=execute') {
      mode = 'execute';
    } else if (arg === '--browser-bin') {
      browserBin = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === '--fixture-path') {
      fixturePath = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === '--screenshots-dir') {
      screenshotsDir = argv[i + 1] ?? null;
      i += 1;
    } else {
      unknownFlag = true;
    }
  }

  return { mode, browserBin, fixturePath, screenshotsDir, forbiddenFlag, unknownFlag };
}

function readBoundedStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    process.stdin.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_STDIN_BYTES) {
        reject(new Error('stdin_limit_exceeded'));
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', (err) => {
      reject(err);
    });
  });
}

function verifyBrowserRuntime(browserBin, expectedVersion, expectedRuntimeDigest) {
  return new Promise((resolve) => {
    if (!SHA256_HEX_PATTERN.test(String(expectedRuntimeDigest ?? ''))) {
      resolve({ ok: false, reason: 'runtime_unavailable' });
      return;
    }

    let entry;
    try {
      entry = lstatSync(browserBin);
      if (entry.isSymbolicLink() || !entry.isFile() || (entry.mode & 0o111) === 0) {
        resolve({ ok: false, reason: 'runtime_unavailable' });
        return;
      }
    } catch (err) {
      const code = errorCodeOf(err);
      resolve({
        ok: false,
        reason: code === 'EACCES' || code === 'EPERM' ? 'sandbox_denied' : 'runtime_unavailable',
      });
      return;
    }

    let fd;
    let actualRuntimeDigest;
    try {
      fd = openSync(browserBin, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
        resolve({ ok: false, reason: 'runtime_unavailable' });
        return;
      }
      const binaryBytes = readFileSync(fd);
      actualRuntimeDigest = sha256Hex(binaryBytes);
    } catch (err) {
      const code = errorCodeOf(err);
      resolve({
        ok: false,
        reason: code === 'EACCES' || code === 'EPERM' ? 'sandbox_denied' : 'runtime_unavailable',
      });
      return;
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
      }
    }

    if (!digestsEqual(actualRuntimeDigest, expectedRuntimeDigest)) {
      resolve({ ok: false, reason: 'runtime_unavailable' });
      return;
    }

    execFile(
      browserBin,
      ['--version'],
      { timeout: 5_000, maxBuffer: 4_096, env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } },
      (err, stdout, stderr) => {
        if (err) {
          const code = errorCodeOf(err);
          const combined = `${String(stderr ?? '')}`;
          const denied =
            code === 'EACCES' || code === 'EPERM' || SANDBOX_DENIAL_PATTERN.test(combined);
          resolve({ ok: false, reason: denied ? 'sandbox_denied' : 'runtime_unavailable' });
          return;
        }
        const versionText = String(stdout ?? '').trim();
        if (!matchesExactVersionToken(versionText, expectedVersion)) {
          resolve({ ok: false, reason: 'runtime_unavailable' });
          return;
        }
        resolve({ ok: true, runtimeDigest: actualRuntimeDigest });
      },
    );
  });
}

class CdpPipeClient {
  constructor(writeStream, readStream) {
    this.writeStream = writeStream;
    this.readStream = readStream;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = new Map();
    this.buffer = '';
    this.closed = false;

    this.readStream.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let nulIndex = this.buffer.indexOf('\0');
      while (nulIndex !== -1) {
        const raw = this.buffer.slice(0, nulIndex);
        this.buffer = this.buffer.slice(nulIndex + 1);
        if (raw.length > 0) {
          this.handleMessage(raw);
        }
        nulIndex = this.buffer.indexOf('\0');
      }
    });

    this.readStream.on('close', () => {
      this.closed = true;
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error('cdp_pipe_closed'));
      }
      this.pending.clear();
      for (const [, waiters] of this.eventWaiters) {
        for (const waiter of waiters) {
          waiter.reject(new Error('cdp_pipe_closed'));
        }
      }
      this.eventWaiters.clear();
    });

    this.writeStream.on('error', () => {
      // Write errors close the pipe; pending promises reject in the close handler.
    });
  }

  handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const waiter = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        waiter.reject(new Error('cdp_command_failed'));
      } else {
        waiter.resolve(msg.result ?? {});
      }
      return;
    }
    if (typeof msg.method === 'string' && this.eventWaiters.has(msg.method)) {
      const waiters = this.eventWaiters.get(msg.method);
      const remaining = [];
      for (const waiter of waiters) {
        if (!waiter.predicate || waiter.predicate(msg)) {
          waiter.resolve(msg);
        } else {
          remaining.push(waiter);
        }
      }
      if (remaining.length > 0) {
        this.eventWaiters.set(msg.method, remaining);
      } else {
        this.eventWaiters.delete(msg.method);
      }
    }
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 10_000) {
    if (this.closed) {
      return Promise.reject(new Error('cdp_pipe_closed'));
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = { id, method, params };
    if (sessionId) {
      payload.sessionId = sessionId;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('cdp_command_timeout'));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.writeStream.write(`${JSON.stringify(payload)}\0`);
    });
  }

  createEventWaiter(method, timeoutMs = 5_000, predicate = undefined) {
    if (this.closed) {
      const rejected = Promise.reject(new Error('cdp_pipe_closed'));
      return {
        promise: rejected,
        cancel: () => {
          rejected.catch((err) => {
            void err;
          });
        },
      };
    }

    let entry;
    let timer;
    const promise = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const list = this.eventWaiters.get(method) ?? [];
        const next = list.filter((item) => item !== entry);
        if (next.length > 0) {
          this.eventWaiters.set(method, next);
        } else {
          this.eventWaiters.delete(method);
        }
        reject(new Error('cdp_event_timeout'));
      }, timeoutMs);

      entry = {
        predicate,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };

      const existing = this.eventWaiters.get(method) ?? [];
      existing.push(entry);
      this.eventWaiters.set(method, existing);
    });

    const cancel = () => {
      clearTimeout(timer);
      const list = this.eventWaiters.get(method) ?? [];
      const next = list.filter((item) => item !== entry);
      if (next.length > 0) {
        this.eventWaiters.set(method, next);
      } else {
        this.eventWaiters.delete(method);
      }
      promise.catch((err) => {
        void err;
      });
    };

    return { promise, cancel };
  }
}

async function stopAndReap(child) {
  if (!child) return { reaped: true };
  if (child.exitCode !== null || child.signalCode !== null) {
    return { reaped: true };
  }
  try {
    child.kill('SIGKILL');
  } catch (err) {
    if (errorCodeOf(err) !== 'ESRCH') {
      return { reaped: false };
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return { reaped: true };
  }
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1_500);
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  return { reaped: child.exitCode !== null || child.signalCode !== null };
}

async function withIsolatedBrowser(browserBin, fn) {
  const profileDir = mkdtempSync(join(process.cwd(), 'chrome-profile-'));
  chmodSync(profileDir, 0o700);
  let stderrBuffer = '';
  let child = null;
  let resultPayload = null;
  let failed = false;
  let failureReason = 'runtime_unavailable';

  try {
    child = spawn(
      browserBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-pipe',
        'about:blank',
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
        shell: false,
        env: {
          HOME: profileDir,
          TMPDIR: profileDir,
          LANG: 'C.UTF-8',
          LC_ALL: 'C.UTF-8',
        },
      },
    );

    const writePipe = child.stdio[3];
    const readPipe = child.stdio[4];
    child.stderr?.on('data', (chunk) => {
      if (stderrBuffer.length < 8_192) {
        stderrBuffer += chunk.toString('utf8');
      }
    });

    const spawnErrorPromise = new Promise((_, reject) => {
      child.once('error', (err) => {
        const code = errorCodeOf(err);
        reject(
          new Error(
            code === 'EACCES' || code === 'EPERM' ? 'sandbox_denied' : 'runtime_unavailable',
          ),
        );
      });
    });

    if (!writePipe || !readPipe) {
      throw new Error('runtime_unavailable');
    }

    const client = new CdpPipeClient(writePipe, readPipe);
    resultPayload = await Promise.race([fn(client), spawnErrorPromise]);
  } catch (err) {
    failed = true;
    const message = err instanceof Error ? err.message : '';
    const denied = message === 'sandbox_denied' || SANDBOX_DENIAL_PATTERN.test(stderrBuffer);
    failureReason = denied ? 'sandbox_denied' : 'runtime_unavailable';
  } finally {
    const reapResult = await stopAndReap(child);
    if (!reapResult.reaped) {
      failed = true;
      failureReason = 'runtime_unavailable';
    }
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      if (errorCodeOf(cleanupErr) !== 'ENOENT') {
        failed = true;
        failureReason = 'runtime_unavailable';
      }
    }
  }

  if (failed) {
    const denied = failureReason === 'sandbox_denied' || SANDBOX_DENIAL_PATTERN.test(stderrBuffer);
    return { ok: false, reason: denied ? 'sandbox_denied' : 'runtime_unavailable' };
  }
  return { ok: true, result: resultPayload };
}

async function attachFirstPageSession(client) {
  const created = await client.send('Target.createTarget', { url: 'about:blank' });
  if (!created || typeof created.targetId !== 'string' || created.targetId.length === 0) {
    throw new Error('runtime_unavailable');
  }
  const attached = await client.send('Target.attachToTarget', {
    targetId: created.targetId,
    flatten: true,
  });
  if (!attached || typeof attached.sessionId !== 'string' || attached.sessionId.length === 0) {
    throw new Error('runtime_unavailable');
  }
  const sessionId = attached.sessionId;
  await client.send('Page.enable', {}, sessionId);
  return { targetId: created.targetId, sessionId };
}

async function navigateAndAwaitLoad(client, sessionId, url) {
  const loadWaiter = client.createEventWaiter(
    'Page.loadEventFired',
    5_000,
    (msg) => msg.sessionId === sessionId,
  );
  let navResult;
  try {
    navResult = await client.send('Page.navigate', { url }, sessionId);
  } catch (err) {
    loadWaiter.cancel();
    throw err;
  }
  if (
    !navResult ||
    typeof navResult !== 'object' ||
    (typeof navResult.errorText === 'string' && navResult.errorText.length > 0) ||
    typeof navResult.frameId !== 'string' ||
    navResult.frameId.length === 0
  ) {
    loadWaiter.cancel();
    throw new Error('runtime_unavailable');
  }
  await loadWaiter.promise;
}

const PROBE_DOC_SCRIPT = `(() => ({
  href: window.location.href,
  readyState: document.readyState,
}))()`;

const GEOMETRY_SCRIPT = `(() => {
  const docEl = document.documentElement;
  const clientWidth = docEl.clientWidth;
  const scrollWidth = docEl.scrollWidth;
  const clientHeight = docEl.clientHeight;
  const scrollHeight = docEl.scrollHeight;
  const nodes = Array.from(document.querySelectorAll('[data-no-wrap="true"]'));
  const wrappedElements = nodes.map((el, index) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    const bands = new Set(rects.map((r) => Math.round(r.top / 2)));
    const box = el.getBoundingClientRect();
    const overflowsViewport = box.right > clientWidth + 0.5 || box.left < -0.5;
    return {
      selector: '[data-no-wrap="true"]#' + index,
      lineCount: bands.size,
      overflowsViewport,
    };
  });
  return {
    locationHref: window.location.href,
    readyState: document.readyState,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    scrollWidth,
    clientWidth,
    scrollHeight,
    clientHeight,
    horizontalOverflowPx: Math.max(0, scrollWidth - clientWidth),
    wrappedElements,
  };
})()`;

async function runProbe(browserBin, inputs) {
  const expectedVersion = inputs?.browserVersion;
  const expectedRuntimeDigest = inputs?.browserRuntimeDigest;
  if (
    typeof expectedVersion !== 'string' ||
    expectedVersion.trim().length === 0 ||
    !SHA256_HEX_PATTERN.test(String(expectedRuntimeDigest ?? ''))
  ) {
    emitProbeUnavailable('runtime_unavailable');
    return;
  }

  const runtimeCheck = await verifyBrowserRuntime(
    browserBin,
    expectedVersion,
    expectedRuntimeDigest,
  );
  if (!runtimeCheck.ok) {
    emitProbeUnavailable(runtimeCheck.reason);
    return;
  }

  const probeUrl = 'data:text/html,<!doctype html><title>probe</title><p>ok</p>';
  const outcome = await withIsolatedBrowser(browserBin, async (client) => {
    const { sessionId } = await attachFirstPageSession(client);
    await navigateAndAwaitLoad(client, sessionId, probeUrl);
    const docEval = await client.send(
      'Runtime.evaluate',
      { expression: PROBE_DOC_SCRIPT, returnByValue: true },
      sessionId,
    );
    const docInfo = docEval?.result?.value;
    if (
      docEval?.exceptionDetails ||
      !docInfo ||
      typeof docInfo !== 'object' ||
      typeof docInfo.href !== 'string' ||
      !docInfo.href.startsWith('data:text/html,') ||
      docInfo.readyState !== 'complete'
    ) {
      throw new Error('runtime_unavailable');
    }
    const shot = await client.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const pngBytes = Buffer.from(String(shot.data ?? ''), 'base64');
    if (!isValidPngBytes(pngBytes)) {
      throw new Error('runtime_unavailable');
    }
    return sha256Hex(pngBytes);
  });

  if (!outcome.ok) {
    emitProbeUnavailable(outcome.reason);
    return;
  }

  emit({ ready: true, evidenceDigest: outcome.result });
}

async function runExecute(browserBin, fixturePath, screenshotsDir, inputs) {
  const expectedVersion = inputs?.browserVersion;
  const expectedRuntimeDigest = inputs?.browserRuntimeDigest;
  const fixtureName = inputs?.fixtureName;
  const expectedFixtureDigest = inputs?.fixtureDigest;
  const viewports = inputs?.viewports;

  if (
    typeof expectedVersion !== 'string' ||
    expectedVersion.trim().length === 0 ||
    !SHA256_HEX_PATTERN.test(String(expectedRuntimeDigest ?? '')) ||
    (fixtureName !== 'fitting' && fixtureName !== 'wrapping') ||
    !SHA256_HEX_PATTERN.test(String(expectedFixtureDigest ?? '')) ||
    !Array.isArray(viewports) ||
    viewports.length === 0
  ) {
    emitExecuteUnavailable('input_unavailable');
    return;
  }

  if (
    !fixturePath ||
    !isAbsolute(fixturePath) ||
    CONTROL_CHARS.test(fixturePath) ||
    !screenshotsDir ||
    !isAbsolute(screenshotsDir) ||
    CONTROL_CHARS.test(screenshotsDir)
  ) {
    emitExecuteUnavailable('input_unavailable');
    return;
  }

  let fixtureHtml;
  try {
    if (!statSync(fixturePath).isFile()) {
      emitExecuteUnavailable('input_unavailable');
      return;
    }
    fixtureHtml = readFileSync(fixturePath, 'utf8');
  } catch {
    emitExecuteUnavailable('input_unavailable');
    return;
  }
  const actualFixtureDigest = sha256Hex(Buffer.from(fixtureHtml, 'utf8'));
  if (!digestsEqual(actualFixtureDigest, expectedFixtureDigest)) {
    emitExecuteUnavailable('input_unavailable');
    return;
  }

  for (const vp of viewports) {
    if (
      !vp ||
      typeof vp !== 'object' ||
      typeof vp.id !== 'string' ||
      !SAFE_VIEWPORT_ID.test(vp.id) ||
      !Number.isInteger(vp.width) ||
      vp.width <= 0 ||
      !Number.isInteger(vp.height) ||
      vp.height <= 0
    ) {
      emitExecuteUnavailable('input_unavailable');
      return;
    }
  }

  const runtimeCheck = await verifyBrowserRuntime(
    browserBin,
    expectedVersion,
    expectedRuntimeDigest,
  );
  if (!runtimeCheck.ok) {
    emitExecuteUnavailable(runtimeCheck.reason);
    return;
  }

  const expectedFixtureUrl = pathToFileURL(fixturePath).href;
  const outcome = await withIsolatedBrowser(browserBin, async (client) => {
    const { sessionId } = await attachFirstPageSession(client);
    await navigateAndAwaitLoad(client, sessionId, expectedFixtureUrl);

    const measuredViewports = [];
    const screenshotArtifacts = [];

    for (const vp of viewports) {
      await client.send(
        'Emulation.setDeviceMetricsOverride',
        {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1,
          mobile: false,
        },
        sessionId,
      );

      await client.send(
        'Runtime.evaluate',
        {
          expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))',
          awaitPromise: true,
        },
        sessionId,
      );

      const evaluated = await client.send(
        'Runtime.evaluate',
        {
          expression: GEOMETRY_SCRIPT,
          returnByValue: true,
        },
        sessionId,
      );
      const geom = evaluated?.result?.value;
      if (
        evaluated?.exceptionDetails ||
        !geom ||
        typeof geom !== 'object' ||
        geom.locationHref !== expectedFixtureUrl ||
        geom.readyState !== 'complete' ||
        typeof geom.innerWidth !== 'number' ||
        !Number.isFinite(geom.innerWidth) ||
        typeof geom.innerHeight !== 'number' ||
        !Number.isFinite(geom.innerHeight) ||
        typeof geom.clientWidth !== 'number' ||
        !Number.isFinite(geom.clientWidth) ||
        typeof geom.clientHeight !== 'number' ||
        !Number.isFinite(geom.clientHeight) ||
        typeof geom.scrollWidth !== 'number' ||
        !Number.isFinite(geom.scrollWidth) ||
        geom.innerWidth !== vp.width ||
        geom.innerHeight !== vp.height ||
        geom.clientWidth <= 0 ||
        geom.clientWidth > vp.width ||
        geom.clientHeight <= 0 ||
        geom.clientHeight > vp.height ||
        geom.scrollWidth < geom.clientWidth
      ) {
        throw new Error('runtime_unavailable');
      }

      const shot = await client.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      const pngBytes = Buffer.from(String(shot.data ?? ''), 'base64');
      if (!isValidPngBytes(pngBytes)) {
        throw new Error('runtime_unavailable');
      }
      const outPath = join(screenshotsDir, `${vp.id}.png`);
      writeFileSync(outPath, pngBytes);

      measuredViewports.push({
        viewportId: vp.id,
        widthCssPx: geom.innerWidth,
        heightCssPx: geom.innerHeight,
        scrollWidth: geom.scrollWidth,
        clientWidth: geom.clientWidth,
        scrollHeight: geom.scrollHeight,
        clientHeight: geom.clientHeight,
        horizontalOverflowPx: geom.horizontalOverflowPx,
        wrappedElements: geom.wrappedElements,
      });
      screenshotArtifacts.push({
        viewportId: vp.id,
        mimeType: 'image/png',
        byteLength: pngBytes.byteLength,
        sha256: sha256Hex(pngBytes),
      });
    }

    return { measuredViewports, screenshotArtifacts };
  });

  if (!outcome.ok) {
    emitExecuteUnavailable(outcome.reason);
    return;
  }

  emit({
    trusted: true,
    browserVersion: expectedVersion,
    browserRuntimeDigest: runtimeCheck.runtimeDigest,
    fixtureName,
    fixtureDigest: expectedFixtureDigest,
    coverageMode: 'css_viewport_emulation_only',
    physicalDeviceClaimed: false,
    viewports: outcome.result.measuredViewports,
    screenshots: outcome.result.screenshotArtifacts,
  });
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.forbiddenFlag) {
    if (args.mode === 'execute') {
      emitExecuteUnavailable('sandbox_denied');
    } else {
      emitProbeUnavailable('sandbox_denied');
    }
    return;
  }

  if (
    args.unknownFlag ||
    (args.mode !== 'probe' && args.mode !== 'execute') ||
    !args.browserBin ||
    !isAbsolute(args.browserBin) ||
    CONTROL_CHARS.test(args.browserBin)
  ) {
    if (args.mode === 'execute') {
      emitExecuteUnavailable('runtime_unavailable');
    } else {
      emitProbeUnavailable('runtime_unavailable');
    }
    return;
  }

  let parsedStdin;
  try {
    const raw = await readBoundedStdin();
    parsedStdin = JSON.parse(raw);
  } catch {
    if (args.mode === 'execute') {
      emitExecuteUnavailable('input_unavailable');
    } else {
      emitProbeUnavailable('runtime_unavailable');
    }
    return;
  }

  const inputs = parsedStdin && typeof parsedStdin === 'object' ? parsedStdin.inputs : null;
  if (args.mode === 'probe') {
    await runProbe(args.browserBin, inputs);
  } else {
    await runExecute(
      args.browserBin,
      args.fixturePath,
      args.screenshotsDir ?? process.cwd(),
      inputs,
    );
  }
}

void main();
