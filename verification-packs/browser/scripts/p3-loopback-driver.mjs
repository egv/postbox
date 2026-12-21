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
} from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_STDIN_BYTES = 64 * 1024;
const MAX_FIXTURE_BYTES = 1024 * 1024;
const MIN_SAMPLES_PER_SURFACE = 1;
const MAX_SAMPLES_PER_SURFACE = 20;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const REVISION_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._-]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const PROC_NET_ROUTE_PATH = '/proc/net/route';
const PROC_NET_IPV6_ROUTE_PATH = '/proc/net/ipv6_route';
const PROBE_ROUTE_PATH = '/__probe';
const PROBE_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>probe</title></head><body><p>ok</p></body></html>';
const FORBIDDEN_FLAGS = new Set([
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-web-security',
]);
const SANDBOX_DENIAL_PATTERN =
  /sandbox|user namespace|userns|zygote|SUID|EPERM|EACCES|Permission denied|No usable sandbox/i;

const REQUIRED_COMMON_DEP_KEYS = [
  'emit',
  'listNetworkInterfaces',
  'readIpv4Routes',
  'readIpv6Routes',
  'verifyRuntime',
  'startServer',
  'spawnFn',
  'createProfileDir',
  'removeProfileDir',
];

function emitStdout(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function emitProbeUnavailable(emitFn, reason) {
  emitFn({ ready: false, outcome: 'unavailable', reason });
}

function emitExecuteUnavailable(emitFn, reason) {
  emitFn({ unavailable: true, reason });
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function digestsEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptySafeString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

function isSafeToken(value) {
  return isNonEmptySafeString(value) && SAFE_TOKEN_PATTERN.test(value);
}

function isSafeRoutePath(value) {
  if (!isNonEmptySafeString(value) || !value.startsWith('/')) return false;
  if (value.includes('?') || value.includes('#') || value.includes('\\') || value.includes('..')) {
    return false;
  }
  return true;
}

function canonicalJson(value) {
  const normalize = (item) => {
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

function computeBundleDigest(siteId, surfaces) {
  return sha256Hex(
    Buffer.from(
      canonicalJson({
        siteId,
        surfaces: surfaces.map(({ surfaceId, routePath, contentDigest }) => ({
          surfaceId,
          routePath,
          contentDigest,
        })),
      }),
      'utf8',
    ),
  );
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExactVersionToken(versionOutput, expectedVersion) {
  const tokenPattern = new RegExp(`(?:^|\\s)${escapeRegExp(expectedVersion)}(?:\\s|$)`);
  return tokenPattern.test(versionOutput);
}

function errorCodeOf(err) {
  return err && typeof err === 'object' && 'code' in err ? err.code : '';
}

export function hasOnlyLoopbackRoutes(routeTableText) {
  if (typeof routeTableText !== 'string') return false;
  const lines = routeTableText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  const headerColumns = lines[0].split(/\s+/);
  if (headerColumns[0] !== 'Iface') return false;

  for (let i = 1; i < lines.length; i += 1) {
    const columns = lines[i].split(/\s+/);
    if (columns.length < 4) return false;
    if (columns[0] !== 'lo') return false;
  }
  return true;
}

export function hasOnlyLoopbackIpv6Routes(ipv6RouteTableText) {
  if (typeof ipv6RouteTableText !== 'string') return false;
  const lines = ipv6RouteTableText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (const line of lines) {
    const columns = line.split(/\s+/);
    if (columns.length < 10) return false;
    if (columns[9] !== 'lo') return false;
  }
  return true;
}

function hasOnlyLoopbackInterfaces(ifaces) {
  if (!isPlainRecord(ifaces)) return { ok: false, hasIpv6: true };
  const names = Object.keys(ifaces);
  if (names.length === 0) return { ok: false, hasIpv6: true };
  let sawAddress = false;
  let hasIpv6 = false;
  for (const name of names) {
    if (name !== 'lo') return { ok: false, hasIpv6: true };
    const entries = ifaces[name];
    if (!Array.isArray(entries)) return { ok: false, hasIpv6: true };
    for (const entry of entries) {
      if (!isPlainRecord(entry) || entry.internal !== true) {
        return { ok: false, hasIpv6: true };
      }
      const address = entry.address;
      if (address === '127.0.0.1') {
        sawAddress = true;
      } else if (address === '::1') {
        sawAddress = true;
        hasIpv6 = true;
      } else {
        return { ok: false, hasIpv6: true };
      }
    }
  }
  return { ok: sawAddress, hasIpv6 };
}

function checkLoopbackIsolation(deps) {
  let ifaceCheck;
  try {
    ifaceCheck = hasOnlyLoopbackInterfaces(deps.listNetworkInterfaces());
  } catch {
    return { ok: false, reason: 'sandbox_denied' };
  }
  if (!ifaceCheck.ok) {
    return { ok: false, reason: 'sandbox_denied' };
  }

  try {
    const routeTable = deps.readIpv4Routes();
    if (!hasOnlyLoopbackRoutes(routeTable)) {
      return { ok: false, reason: 'sandbox_denied' };
    }
  } catch {
    return { ok: false, reason: 'sandbox_denied' };
  }

  try {
    const ipv6Table = deps.readIpv6Routes();
    if (!hasOnlyLoopbackIpv6Routes(ipv6Table)) {
      return { ok: false, reason: 'sandbox_denied' };
    }
  } catch (err) {
    // Allow missing /proc/net/ipv6_route only when interface inventory exposes zero IPv6 addresses.
    if (!(errorCodeOf(err) === 'ENOENT' && !ifaceCheck.hasIpv6)) {
      return { ok: false, reason: 'sandbox_denied' };
    }
  }

  return { ok: true };
}

function createLiveDeps() {
  return {
    emit: emitStdout,
    listNetworkInterfaces: networkInterfaces,
    readIpv4Routes: () => readFileSync(PROC_NET_ROUTE_PATH, 'utf8'),
    readIpv6Routes: () => readFileSync(PROC_NET_IPV6_ROUTE_PATH, 'utf8'),
    verifyRuntime: verifyBrowserRuntime,
    startServer: startPinnedLoopbackServer,
    spawnFn: spawn,
    createProfileDir: () => {
      const dir = mkdtempSync(join(process.cwd(), 'chrome-profile-'));
      chmodSync(dir, 0o700);
      return dir;
    },
    removeProfileDir: (dir) => {
      rmSync(dir, { recursive: true, force: true });
    },
    readFixtureBundle: null,
  };
}

function hasCompleteSimulatedDeps(deps, requireFixtureReader) {
  if (!isPlainRecord(deps)) return false;
  // Disallow blanket checkNetworkIsolation override in favor of deterministic topology inputs.
  if (Object.hasOwn(deps, 'checkNetworkIsolation')) return false;
  for (const key of REQUIRED_COMMON_DEP_KEYS) {
    if (typeof deps[key] !== 'function') return false;
  }
  if (requireFixtureReader && typeof deps.readFixtureBundle !== 'function') {
    return false;
  }
  return true;
}

export function parseCliArgs(argv) {
  let mode = null;
  let browserBin = null;
  let siteFixturePath = null;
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
    } else if (arg === '--site-fixture-path') {
      siteFixturePath = argv[i + 1] ?? null;
      i += 1;
    } else {
      unknownFlag = true;
    }
  }

  return { mode, browserBin, siteFixturePath, forbiddenFlag, unknownFlag };
}

export function verifySiteFixtureBundle(bundle, expectedBundleDigest) {
  if (
    !isPlainRecord(bundle) ||
    !isNonEmptySafeString(bundle.siteId) ||
    !Array.isArray(bundle.surfaces) ||
    bundle.surfaces.length === 0 ||
    !SHA256_HEX_PATTERN.test(String(bundle.bundleDigest ?? '')) ||
    !SHA256_HEX_PATTERN.test(String(expectedBundleDigest ?? ''))
  ) {
    return null;
  }

  const seenIds = new Set();
  const seenRoutes = new Set();
  const verifiedSurfaces = [];

  for (const entry of bundle.surfaces) {
    if (
      !isPlainRecord(entry) ||
      !isSafeToken(entry.surfaceId) ||
      !isSafeRoutePath(entry.routePath) ||
      typeof entry.html !== 'string' ||
      !SHA256_HEX_PATTERN.test(String(entry.contentDigest ?? ''))
    ) {
      return null;
    }
    if (seenIds.has(entry.surfaceId) || seenRoutes.has(entry.routePath)) {
      return null;
    }
    seenIds.add(entry.surfaceId);
    seenRoutes.add(entry.routePath);

    const htmlBytes = Buffer.from(entry.html, 'utf8');
    const actualDigest = sha256Hex(htmlBytes);
    if (!digestsEqual(actualDigest, entry.contentDigest)) {
      return null;
    }

    verifiedSurfaces.push({
      surfaceId: entry.surfaceId,
      routePath: entry.routePath,
      htmlBytes,
      contentDigest: entry.contentDigest,
    });
  }

  const computedBundleDigest = computeBundleDigest(bundle.siteId, verifiedSurfaces);
  if (
    !digestsEqual(computedBundleDigest, bundle.bundleDigest) ||
    !digestsEqual(bundle.bundleDigest, expectedBundleDigest)
  ) {
    return null;
  }

  return {
    siteId: bundle.siteId,
    bundleDigest: bundle.bundleDigest,
    surfacesById: new Map(verifiedSurfaces.map((s) => [s.surfaceId, s])),
    surfacesByRoute: new Map(verifiedSurfaces.map((s) => [s.routePath, s])),
  };
}

function readVerifiedSiteFixture(fixturePath, expectedBundleDigest) {
  if (!fixturePath || !isAbsolute(fixturePath) || CONTROL_CHARS.test(fixturePath)) {
    return null;
  }
  let entry;
  try {
    entry = lstatSync(fixturePath);
    if (
      entry.isSymbolicLink() ||
      !entry.isFile() ||
      entry.size <= 0 ||
      entry.size > MAX_FIXTURE_BYTES
    ) {
      return null;
    }
  } catch {
    return null;
  }

  let fd;
  let rawText;
  try {
    fd = openSync(fixturePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      opened.size <= 0 ||
      opened.size > MAX_FIXTURE_BYTES
    ) {
      return null;
    }
    rawText = readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }

  return verifySiteFixtureBundle(parsed, expectedBundleDigest);
}

function readBoundedStdin() {
  return new Promise((resolvePromise, reject) => {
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
      resolvePromise(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', (err) => {
      reject(err);
    });
  });
}

function verifyBrowserRuntime(browserBin, expectedVersion, expectedRuntimeDigest) {
  return new Promise((resolvePromise) => {
    if (!SHA256_HEX_PATTERN.test(String(expectedRuntimeDigest ?? ''))) {
      resolvePromise({ ok: false, reason: 'runtime_unavailable' });
      return;
    }

    let entry;
    try {
      entry = lstatSync(browserBin);
      if (entry.isSymbolicLink() || !entry.isFile() || (entry.mode & 0o111) === 0) {
        resolvePromise({ ok: false, reason: 'runtime_unavailable' });
        return;
      }
    } catch (err) {
      const code = errorCodeOf(err);
      resolvePromise({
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
        resolvePromise({ ok: false, reason: 'runtime_unavailable' });
        return;
      }
      const binaryBytes = readFileSync(fd);
      actualRuntimeDigest = sha256Hex(binaryBytes);
    } catch (err) {
      const code = errorCodeOf(err);
      resolvePromise({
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
      resolvePromise({ ok: false, reason: 'runtime_unavailable' });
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
          resolvePromise({ ok: false, reason: denied ? 'sandbox_denied' : 'runtime_unavailable' });
          return;
        }
        const versionText = String(stdout ?? '').trim();
        if (!matchesExactVersionToken(versionText, expectedVersion)) {
          resolvePromise({ ok: false, reason: 'runtime_unavailable' });
          return;
        }
        resolvePromise({ ok: true, runtimeDigest: actualRuntimeDigest });
      },
    );
  });
}

function startPinnedLoopbackServer(routes) {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      const method = req.method ?? '';
      if (method !== 'GET' && method !== 'HEAD') {
        const body = Buffer.from('method not allowed', 'utf8');
        res.writeHead(405, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': String(body.byteLength),
          'Cache-Control': 'no-store',
        });
        res.end(method === 'HEAD' ? undefined : body);
        return;
      }

      const rawUrl = req.url ?? '';
      const pathname = rawUrl.split('?')[0] ?? '';
      const htmlBytes = routes.get(pathname);
      if (!htmlBytes) {
        const body = Buffer.from('not found', 'utf8');
        res.writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': String(body.byteLength),
          'Cache-Control': 'no-store',
        });
        res.end(method === 'HEAD' ? undefined : body);
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(htmlBytes.byteLength),
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : htmlBytes);
    });

    server.once('error', (err) => {
      reject(err);
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string' || typeof address.port !== 'number') {
        server.close(() => {
          reject(new Error('loopback_bind_failed'));
        });
        return;
      }
      resolvePromise({
        server,
        port: address.port,
        close: () =>
          new Promise((resolveClose) => {
            if (typeof server.closeAllConnections === 'function') {
              server.closeAllConnections();
            }
            server.close(() => {
              resolveClose();
            });
          }),
      });
    });
  });
}

class CdpPipeClient {
  constructor(writeStream, readStream) {
    this.writeStream = writeStream;
    this.readStream = readStream;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = new Map();
    this.eventListeners = new Map();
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

  onEvent(method, handler) {
    const existing = this.eventListeners.get(method) ?? [];
    existing.push(handler);
    this.eventListeners.set(method, existing);
    return () => {
      const list = this.eventListeners.get(method) ?? [];
      const next = list.filter((item) => item !== handler);
      if (next.length > 0) {
        this.eventListeners.set(method, next);
      } else {
        this.eventListeners.delete(method);
      }
    };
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
    if (typeof msg.method === 'string') {
      const listeners = this.eventListeners.get(msg.method);
      if (listeners) {
        for (const listener of [...listeners]) {
          listener(msg);
        }
      }
      if (this.eventWaiters.has(msg.method)) {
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
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('cdp_command_timeout'));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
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
      rejected.catch((err) => {
        void err;
      });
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
    const promise = new Promise((resolvePromise, reject) => {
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
          resolvePromise(value);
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
    // Attach a secondary rejection handler immediately so early timeout/close never becomes unhandled.
    promise.catch((err) => {
      void err;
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
  await new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, 1_500);
    child.once('close', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
  return { reaped: child.exitCode !== null || child.signalCode !== null };
}

async function withIsolatedBrowser(browserBin, fn, deps) {
  const profileDir = deps.createProfileDir();
  let stderrBuffer = '';
  let child = null;
  let resultPayload = null;
  let failed = false;
  let failureReason = 'runtime_unavailable';

  try {
    child = deps.spawnFn(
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
      deps.removeProfileDir(profileDir);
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

async function attachColdPageSession(client) {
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
  await client.send('Network.enable', {}, sessionId);
  await client.send('Network.setCacheDisabled', { cacheDisabled: true }, sessionId);
  return { targetId: created.targetId, sessionId };
}

async function navigateAndAwaitLoad(client, sessionId, url) {
  const documentResponses = [];
  const finishedRequests = new Set();
  const unsubResponse = client.onEvent('Network.responseReceived', (msg) => {
    if (msg.sessionId !== sessionId) return;
    const params = msg.params;
    if (!params || params.type !== 'Document') return;
    documentResponses.push(params);
  });
  const unsubFinished = client.onEvent('Network.loadingFinished', (msg) => {
    if (msg.sessionId !== sessionId) return;
    const requestId = msg.params?.requestId;
    if (typeof requestId === 'string' && requestId.length > 0) {
      finishedRequests.add(requestId);
    }
  });

  const loadWaiter = client.createEventWaiter(
    'Page.loadEventFired',
    5_000,
    (msg) => msg.sessionId === sessionId,
  );
  let finishedWaiter = null;

  try {
    const navResult = await client.send('Page.navigate', { url }, sessionId);
    // A cold cross-document navigation from about:blank MUST return a non-empty frameId AND loaderId.
    if (
      !navResult ||
      typeof navResult !== 'object' ||
      (typeof navResult.errorText === 'string' && navResult.errorText.length > 0) ||
      typeof navResult.frameId !== 'string' ||
      navResult.frameId.length === 0 ||
      typeof navResult.loaderId !== 'string' ||
      navResult.loaderId.length === 0
    ) {
      throw new Error('runtime_unavailable');
    }

    await loadWaiter.promise;

    const matching = documentResponses.filter((params) => {
      if (params.frameId !== navResult.frameId) return false;
      if (typeof params.loaderId !== 'string' || params.loaderId !== navResult.loaderId) {
        return false;
      }
      if (typeof params.requestId !== 'string' || params.requestId.length === 0) return false;
      return params.response?.url === url;
    });

    const distinctIds = new Set(matching.map((item) => item.requestId));
    if (distinctIds.size !== 1) {
      throw new Error('runtime_unavailable');
    }

    const matched = matching[matching.length - 1];
    const response = matched.response;
    if (
      !response ||
      typeof response !== 'object' ||
      response.fromDiskCache === true ||
      response.fromServiceWorker === true ||
      response.fromPrefetchCache === true
    ) {
      throw new Error('runtime_unavailable');
    }

    const httpStatus = response.status;
    if (
      typeof httpStatus !== 'number' ||
      !Number.isInteger(httpStatus) ||
      httpStatus < 100 ||
      httpStatus > 599
    ) {
      throw new Error('runtime_unavailable');
    }

    if (!finishedRequests.has(matched.requestId)) {
      finishedWaiter = client.createEventWaiter(
        'Network.loadingFinished',
        5_000,
        (msg) => msg.sessionId === sessionId && msg.params?.requestId === matched.requestId,
      );
      await finishedWaiter.promise;
    }

    const bodyResult = await client.send(
      'Network.getResponseBody',
      { requestId: matched.requestId },
      sessionId,
    );
    if (
      !bodyResult ||
      typeof bodyResult !== 'object' ||
      typeof bodyResult.body !== 'string' ||
      typeof bodyResult.base64Encoded !== 'boolean'
    ) {
      throw new Error('runtime_unavailable');
    }
    const responseBytes = bodyResult.base64Encoded
      ? Buffer.from(bodyResult.body, 'base64')
      : Buffer.from(bodyResult.body, 'utf8');

    return {
      httpStatus,
      documentDigest: sha256Hex(responseBytes),
    };
  } finally {
    loadWaiter.cancel();
    if (finishedWaiter) {
      finishedWaiter.cancel();
    }
    unsubResponse();
    unsubFinished();
  }
}

const PROBE_DOC_SCRIPT = `(() => ({
  href: window.location.href,
  readyState: document.readyState,
}))()`;

const MEASURE_SCRIPT = `(() => {
  const entries = performance.getEntriesByType('navigation');
  const nav = entries && entries.length > 0 ? entries[0] : null;
  const fcpEntry = performance.getEntriesByName('first-contentful-paint')[0] ?? null;
  if (!nav) {
    return {
      href: window.location.href,
      readyState: document.readyState,
      hasNavigationEntry: false,
    };
  }
  const hasStart = typeof nav.startTime === 'number';
  return {
    href: window.location.href,
    readyState: document.readyState,
    hasNavigationEntry: true,
    navigationStartMs: hasStart ? nav.startTime : null,
    domContentLoadedMs:
      hasStart && typeof nav.domContentLoadedEventEnd === 'number'
        ? nav.domContentLoadedEventEnd - nav.startTime
        : null,
    loadEventEndMs:
      hasStart && typeof nav.loadEventEnd === 'number'
        ? nav.loadEventEnd - nav.startTime
        : null,
    firstContentfulPaintMs:
      hasStart && fcpEntry && typeof fcpEntry.startTime === 'number'
        ? fcpEntry.startTime - nav.startTime
        : null,
    transferSize: typeof nav.transferSize === 'number' ? nav.transferSize : null,
  };
})()`;

async function runProbeInternal(browserBin, inputs, deps) {
  const expectedVersion = inputs?.browserVersion;
  const expectedRuntimeDigest = inputs?.browserRuntimeDigest;
  if (
    !isNonEmptySafeString(expectedVersion) ||
    !SHA256_HEX_PATTERN.test(String(expectedRuntimeDigest ?? ''))
  ) {
    emitProbeUnavailable(deps.emit, 'runtime_unavailable');
    return;
  }

  const isolationCheck = checkLoopbackIsolation(deps);
  if (!isolationCheck.ok) {
    emitProbeUnavailable(deps.emit, isolationCheck.reason);
    return;
  }

  const runtimeCheck = await deps.verifyRuntime(browserBin, expectedVersion, expectedRuntimeDigest);
  if (!runtimeCheck.ok) {
    emitProbeUnavailable(deps.emit, runtimeCheck.reason);
    return;
  }

  let serverHandle;
  try {
    const routes = new Map([[PROBE_ROUTE_PATH, Buffer.from(PROBE_HTML, 'utf8')]]);
    serverHandle = await deps.startServer(routes);
  } catch (err) {
    const code = errorCodeOf(err);
    emitProbeUnavailable(
      deps.emit,
      code === 'EACCES' || code === 'EPERM' ? 'sandbox_denied' : 'runtime_unavailable',
    );
    return;
  }

  try {
    const probeUrl = `http://127.0.0.1:${serverHandle.port}${PROBE_ROUTE_PATH}`;
    const outcome = await withIsolatedBrowser(
      browserBin,
      async (client) => {
        const { sessionId } = await attachColdPageSession(client);
        const navMeta = await navigateAndAwaitLoad(client, sessionId, probeUrl);
        if (navMeta.httpStatus !== 200) {
          throw new Error('runtime_unavailable');
        }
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
          docInfo.href !== probeUrl ||
          docInfo.readyState !== 'complete'
        ) {
          throw new Error('runtime_unavailable');
        }
        return sha256Hex(
          Buffer.from(
            canonicalJson({
              documentDigest: navMeta.documentDigest,
              href: PROBE_ROUTE_PATH,
              httpStatus: navMeta.httpStatus,
              readyState: docInfo.readyState,
            }),
            'utf8',
          ),
        );
      },
      deps,
    );

    if (!outcome.ok) {
      emitProbeUnavailable(deps.emit, outcome.reason);
      return;
    }

    deps.emit({ ready: true, evidenceDigest: outcome.result });
  } finally {
    await serverHandle.close();
  }
}

async function runExecuteInternal(browserBin, siteFixturePath, inputs, deps) {
  const baselineId = inputs?.baselineId;
  const revisionSha = inputs?.revisionSha;
  const expectedVersion = inputs?.browserVersion;
  const expectedRuntimeDigest = inputs?.browserRuntimeDigest;
  const expectedFixtureBundleDigest = inputs?.fixtureBundleDigest;
  const requestedSurfaces = inputs?.requestedSurfaces;
  const samplesPerSurface = inputs?.samplesPerSurface;
  const isolationNetworkMode = inputs?.isolationNetworkMode;

  if (
    !isSafeToken(baselineId) ||
    !REVISION_SHA_PATTERN.test(String(revisionSha ?? '')) ||
    !isNonEmptySafeString(expectedVersion) ||
    !SHA256_HEX_PATTERN.test(String(expectedRuntimeDigest ?? '')) ||
    !SHA256_HEX_PATTERN.test(String(expectedFixtureBundleDigest ?? '')) ||
    isolationNetworkMode !== 'loopback_isolated' ||
    !Array.isArray(requestedSurfaces) ||
    requestedSurfaces.length === 0 ||
    !Number.isInteger(samplesPerSurface) ||
    samplesPerSurface < MIN_SAMPLES_PER_SURFACE ||
    samplesPerSurface > MAX_SAMPLES_PER_SURFACE
  ) {
    emitExecuteUnavailable(deps.emit, 'input_unavailable');
    return;
  }

  const seenRequested = new Set();
  for (const surfaceId of requestedSurfaces) {
    if (!isSafeToken(surfaceId) || seenRequested.has(surfaceId)) {
      emitExecuteUnavailable(deps.emit, 'input_unavailable');
      return;
    }
    seenRequested.add(surfaceId);
  }

  const verifiedBundle =
    typeof deps.readFixtureBundle === 'function'
      ? verifySiteFixtureBundle(deps.readFixtureBundle(), expectedFixtureBundleDigest)
      : readVerifiedSiteFixture(siteFixturePath, expectedFixtureBundleDigest);
  if (!verifiedBundle) {
    emitExecuteUnavailable(deps.emit, 'fixture_unavailable');
    return;
  }

  for (const surfaceId of requestedSurfaces) {
    if (!verifiedBundle.surfacesById.has(surfaceId)) {
      emitExecuteUnavailable(deps.emit, 'fixture_unavailable');
      return;
    }
  }

  const isolationCheck = checkLoopbackIsolation(deps);
  if (!isolationCheck.ok) {
    emitExecuteUnavailable(deps.emit, isolationCheck.reason);
    return;
  }

  const runtimeCheck = await deps.verifyRuntime(browserBin, expectedVersion, expectedRuntimeDigest);
  if (!runtimeCheck.ok) {
    emitExecuteUnavailable(deps.emit, runtimeCheck.reason);
    return;
  }

  const routes = new Map();
  for (const [routePath, surface] of verifiedBundle.surfacesByRoute) {
    routes.set(routePath, surface.htmlBytes);
  }

  let serverHandle;
  try {
    serverHandle = await deps.startServer(routes);
  } catch (err) {
    const code = errorCodeOf(err);
    emitExecuteUnavailable(
      deps.emit,
      code === 'EACCES' || code === 'EPERM' ? 'sandbox_denied' : 'runtime_unavailable',
    );
    return;
  }

  const samples = [];
  try {
    for (const surfaceId of requestedSurfaces) {
      const surface = verifiedBundle.surfacesById.get(surfaceId);
      const targetUrl = `http://127.0.0.1:${serverHandle.port}${surface.routePath}`;

      for (let sampleIndex = 0; sampleIndex < samplesPerSurface; sampleIndex += 1) {
        const outcome = await withIsolatedBrowser(
          browserBin,
          async (client) => {
            const { sessionId } = await attachColdPageSession(client);
            const navMeta = await navigateAndAwaitLoad(client, sessionId, targetUrl);

            const measuredEval = await client.send(
              'Runtime.evaluate',
              { expression: MEASURE_SCRIPT, returnByValue: true },
              sessionId,
            );
            const metrics = measuredEval?.result?.value;
            if (
              measuredEval?.exceptionDetails ||
              !metrics ||
              typeof metrics !== 'object' ||
              metrics.hasNavigationEntry !== true ||
              metrics.href !== targetUrl ||
              metrics.readyState !== 'complete' ||
              typeof metrics.navigationStartMs !== 'number' ||
              !Number.isFinite(metrics.navigationStartMs) ||
              metrics.navigationStartMs < 0 ||
              typeof metrics.domContentLoadedMs !== 'number' ||
              !Number.isFinite(metrics.domContentLoadedMs) ||
              metrics.domContentLoadedMs < 0 ||
              typeof metrics.loadEventEndMs !== 'number' ||
              !Number.isFinite(metrics.loadEventEndMs) ||
              metrics.loadEventEndMs < metrics.domContentLoadedMs ||
              (metrics.firstContentfulPaintMs !== null &&
                (typeof metrics.firstContentfulPaintMs !== 'number' ||
                  !Number.isFinite(metrics.firstContentfulPaintMs) ||
                  metrics.firstContentfulPaintMs < 0)) ||
              typeof metrics.transferSize !== 'number' ||
              !Number.isFinite(metrics.transferSize) ||
              !Number.isInteger(metrics.transferSize) ||
              metrics.transferSize <= 0
            ) {
              throw new Error('runtime_unavailable');
            }

            return {
              surfaceId,
              sampleIndex,
              coldContextIsolated: true,
              cacheDisabled: true,
              httpStatus: navMeta.httpStatus,
              navigationStartMs: 0,
              domContentLoadedMs: metrics.domContentLoadedMs,
              loadEventEndMs: metrics.loadEventEndMs,
              firstContentfulPaintMs: metrics.firstContentfulPaintMs,
              transferBytes: metrics.transferSize,
              documentDigest: navMeta.documentDigest,
            };
          },
          deps,
        );

        if (!outcome.ok) {
          emitExecuteUnavailable(deps.emit, outcome.reason);
          return;
        }
        samples.push(outcome.result);
      }
    }
  } finally {
    await serverHandle.close();
  }

  deps.emit({
    trusted: true,
    baseline: {
      baselineId,
      revisionSha,
      fixtureBundleDigest: verifiedBundle.bundleDigest,
      browserVersion: expectedVersion,
      browserRuntimeDigest: runtimeCheck.runtimeDigest,
      isolationNetworkMode: 'loopback_isolated',
    },
    samples,
  });
}

export async function runProbeWithDeps(browserBin, inputs, deps) {
  if (!hasCompleteSimulatedDeps(deps, false)) {
    if (isPlainRecord(deps) && typeof deps.emit === 'function') {
      emitProbeUnavailable(deps.emit, 'runtime_unavailable');
      return;
    }
    throw new Error('incomplete_simulated_deps');
  }
  await runProbeInternal(browserBin, inputs, deps);
}

export async function runExecuteWithDeps(browserBin, siteFixturePath, inputs, deps) {
  if (!hasCompleteSimulatedDeps(deps, true)) {
    if (isPlainRecord(deps) && typeof deps.emit === 'function') {
      emitExecuteUnavailable(deps.emit, 'runtime_unavailable');
      return;
    }
    throw new Error('incomplete_simulated_deps');
  }
  await runExecuteInternal(browserBin, siteFixturePath, inputs, deps);
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.forbiddenFlag) {
    if (args.mode === 'execute') {
      emitExecuteUnavailable(emitStdout, 'sandbox_denied');
    } else {
      emitProbeUnavailable(emitStdout, 'sandbox_denied');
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
      emitExecuteUnavailable(emitStdout, 'runtime_unavailable');
    } else {
      emitProbeUnavailable(emitStdout, 'runtime_unavailable');
    }
    return;
  }

  let parsedStdin;
  try {
    const raw = await readBoundedStdin();
    parsedStdin = JSON.parse(raw);
  } catch {
    if (args.mode === 'execute') {
      emitExecuteUnavailable(emitStdout, 'input_unavailable');
    } else {
      emitProbeUnavailable(emitStdout, 'runtime_unavailable');
    }
    return;
  }

  const inputs = isPlainRecord(parsedStdin) ? parsedStdin.inputs : null;
  const liveDeps = createLiveDeps();
  if (args.mode === 'probe') {
    await runProbeInternal(args.browserBin, inputs, liveDeps);
  } else {
    await runExecuteInternal(args.browserBin, args.siteFixturePath, inputs, liveDeps);
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  void main();
}
