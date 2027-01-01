/**
 * Spec 055 integration tests.
 *
 * Layout note for parallel workers: this file is shared by two tasks.
 * - `ClaudexorManager` login-process behaviour against REAL spawned CLI
 *   fixtures (below) belongs to the `claudexor-manager` task.
 * - `ClaudexorDriver` / `GatewayClaudeDriver` tests belong to the
 *   `provider-drivers` task and should be appended in their own `describe`
 *   blocks under the marker at the end of this file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import Database from 'better-sqlite3';
import { createProviderDrivers } from '../../src/adapters/providers/bb';
import { claudexorConfig, runnerDrivers, runPostbox } from '../../src/cli/postbox';
import { findExecutable } from '../../src/adapters/providers/runtime';
import { GitGuardError } from '../../src/adapters/git-guards';
import { ClaudeCodeDriver } from '../../src/adapters/providers/claude-code';
import {
  ClaudexorDriver,
  ClaudexorRunActiveError,
  claudexorTargetsFromRoles,
  parseTarget,
} from '../../src/adapters/providers/claudexor';
import {
  GatewayClaudeDriver,
  coordinatorOrigin,
} from '../../src/adapters/providers/gateway-claude';
import type {
  ProviderDriver,
  ProviderTurnRequest,
  ProviderTurnRole,
} from '../../src/adapters/providers/types';
import type { SlotProgressPulse } from '../../src/domain/wave1-types';
import { FakeClock } from '../../src/domain/clock';
import type {
  PortalRequestAuth,
  PortalSession,
  PortalSessionGuard,
} from '../../src/domain/credential-plane';
import { PostboxError, httpStatusForCode } from '../../src/domain/errors';
import type { OAuthLoginJob } from '../../src/domain/credential-plane';
import type { PoolJoinConfig } from '../../src/contracts/runner-pool';
import {
  PlannerBulletinResponseSchema,
  PlannerPactResponseSchema,
} from '../../src/contracts/pact-contracts';
import { conforms } from '../../src/contracts/validation';
import type { SharedConfiguration } from '../../src/domain/shared';
import { loadConfig } from '../../src/config/config';
import { MemoryStore } from '../../src/store/memory';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { SCHEMA_SQL } from '../../src/store/sqlite/schema';
import { registerCredentialPortalRoutes } from '../../src/http/routes/credential-portal';
import { KeyVaultService } from '../../src/services/key-vault';
import {
  BundleCli,
  ClaudexorManager,
  ensurePrivateDir,
  parseLoginLine,
  redactSnippet,
  safeAuthUrl,
  sha256File,
  type ClaudexorCli,
  type ClaudexorHostConfig,
  type LoginJobInput,
} from '../../src/services/claudexor-manager';

// ---------------------------------------------------------------------------
// ClaudexorManager: real CLI fixtures (default BundleCli, nothing injected)
// ---------------------------------------------------------------------------

/**
 * The fixtures are real Node scripts standing in for `claudexord.bundle.cjs`,
 * spawned by the default `BundleCli` exactly as production does. Every
 * invocation is appended to `calls.log` so tests can prove which profile
 * commands ran (notably the bounded rollback after an abandoned login).
 */
const FIXTURE_PREAMBLE = `
const [cmd, sub, harness, profile] = process.argv.slice(2);
const fs = require('node:fs');
const join = require('node:path').join;
const log = (line) => fs.appendFileSync(join(__dirname, 'calls.log'), line + '\\n');
log([cmd, sub, harness, profile].filter(Boolean).join(' '));
`;

/** Cooperative login: prints a device-code JSON line, waits for stdin, echoes it, exits 0. Exits 3 if stdin ends first. */
const COOPERATIVE = `${FIXTURE_PREAMBLE}
if (cmd === 'profiles' && sub === 'add') { process.stdout.write('added\\n'); process.exit(0); }
if (cmd === 'profiles' && sub === 'remove') { process.stdout.write('removed\\n'); process.exit(0); }
if (cmd === 'profiles' && sub === 'login') {
  process.stdin.on('end', () => process.exit(3));
  process.stdout.write(
    JSON.stringify({
      device_code: 'device-secret-must-not-leak',
      user_code: 'ABCD-1234',
      verification_uri: 'https://device.example/activate',
      verification_uri_complete: 'https://device.example/activate?user_code=ABCD-1234',
    }) + '\\n',
  );
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    data += chunk;
    if (data.includes('\\n')) { process.stdout.write('RECEIVED:' + data.trim() + '\\n'); process.exit(0); }
  });
  setInterval(() => {}, 1000);
}
`;

/** Stuck login: ignores SIGTERM, spawns a grandchild in its group, and waits forever. */
const STUBBORN = `${FIXTURE_PREAMBLE}
if (cmd === 'profiles' && (sub === 'add' || sub === 'remove')) { process.stdout.write(sub + '\\n'); process.exit(0); }
if (cmd === 'profiles' && sub === 'login') {
  process.on('SIGTERM', () => { process.stdout.write('ignoring SIGTERM\\n'); });
  const grandchild = require('node:child_process').spawn(
    process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
    { stdio: 'ignore' },
  );
  fs.writeFileSync(join(__dirname, 'pids.json'), JSON.stringify({ pid: process.pid, grandchild: grandchild.pid }));
  process.stdout.write('Open https://device.example/activate and paste the callback url when done\\n');
  setInterval(() => {}, 1000);
}
`;

/** Login that closes fd 0 immediately: a later write must fail asynchronously (EPIPE). */
const STDIN_CLOSED = `${FIXTURE_PREAMBLE}
if (cmd === 'profiles' && (sub === 'add' || sub === 'remove')) { process.exit(0); }
if (cmd === 'profiles' && sub === 'login') {
  fs.closeSync(0);
  process.stdout.write('device code: ABCD-1234\\n');
  setInterval(() => {}, 1000);
}
`;

/** Login behaves, but `profiles remove` hangs and ignores SIGTERM (the rollback must be bounded). */
const HANGING_REMOVE = `${FIXTURE_PREAMBLE}
if (cmd === 'profiles' && sub === 'add') { process.exit(0); }
if (cmd === 'profiles' && sub === 'remove') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
if (cmd === 'profiles' && sub === 'login') {
  process.stdout.write('Open https://device.example/activate\\n');
  setInterval(() => {}, 1000);
}
`;

/** Browser-only login (no device code): prints an outbound PKCE authorization request carrying `state`, then waits for the pasted callback. */
const BROWSER_ONLY = `${FIXTURE_PREAMBLE}
if (cmd === 'profiles' && (sub === 'add' || sub === 'remove')) { process.exit(0); }
if (cmd === 'profiles' && sub === 'login') {
  process.stdout.write(
    'Open https://vendor.example/oauth/authorize?response_type=code&client_id=app&redirect_uri=http%3A%2F%2F127.0.0.1%3A54545%2Fcallback&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&state=fixture in your browser, then paste the callback url when done\\n',
  );
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    data += chunk;
    if (data.includes('\\n')) { process.stdout.write('RECEIVED:' + data.trim() + '\\n'); process.exit(0); }
  });
  setInterval(() => {}, 1000);
}
`;

/** One-shot command that reports when its stdin ends. */
const STDIN_PROBE = `${FIXTURE_PREAMBLE}
process.stdin.resume();
process.stdin.on('end', () => { process.stdout.write('STDIN_ENDED\\n'); process.exit(0); });
setInterval(() => {}, 1000);
`;

let root: string;

const OWNER = { ownerGithubUserId: '101', ownerGithubLogin: 'alice' };
const LOGIN: LoginJobInput = { harness: 'claude', profileId: 'alice-1', ...OWNER };
const ADDED = 'profiles add claude alice-1';
const LOGGED_IN = 'profiles login claude alice-1';
const REMOVED = 'profiles remove claude alice-1';

function writeFixture(name: string, source: string): string {
  const path = join(root, name);
  writeFileSync(path, source);
  return path;
}

function calls(): string[] {
  const path = join(root, 'calls.log');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}

function spawnedPids(): { pid: number; grandchild: number } {
  return JSON.parse(readFileSync(join(root, 'pids.json'), 'utf8')) as {
    pid: number;
    grandchild: number;
  };
}

function isDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function errorCode(err: unknown): string | undefined {
  return err instanceof PostboxError ? err.code : undefined;
}

/** Keep trying to start a job for the same profile until its lock is released. */
async function startOnceUnlocked(service: ClaudexorManager): Promise<OAuthLoginJob> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    try {
      return await service.startLoginJob(LOGIN);
    } catch (err) {
      if (errorCode(err) !== 'CONFLICT' || Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'claudexor-055-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('login display parsing (untrusted CLI output)', () => {
  it('parses the documented JSON device-code form, including user_code', () => {
    expect(
      parseLoginLine(
        '{"device_code":"device-secret-must-not-leak","user_code":"WXYZ-9Q8","verification_uri":"https://device.example/activate"}',
      ),
    ).toEqual({ authUrl: 'https://device.example/activate', userCode: 'WXYZ-9Q8' });
    expect(parseLoginLine('device code: ABCD-1234')).toEqual({
      authUrl: null,
      userCode: 'ABCD-1234',
    });
    expect(parseLoginLine('"code": "ABCD-1234"').userCode).toBe('ABCD-1234');
    expect(parseLoginLine('Use code ABCD')).toEqual({ authUrl: null, userCode: 'ABCD' });
  });

  it('never surfaces an OAuth code value as a display code', () => {
    expect(
      parseLoginLine('https://vendor.example/oauth/callback?code=AbCd123456&state=s').userCode,
    ).toBeNull();
    expect(parseLoginLine('"code": "splxlOBeZQQYbYSYnLhbbg"').userCode).toBeNull();
    expect(parseLoginLine('code=ABCDEF-123456').userCode).toBeNull();
    expect(parseLoginLine('device_code=ABCDEF-123456').userCode).toBeNull();
  });

  it('accepts only safe authorization/device URLs', () => {
    const authorize =
      'https://vendor.example/oauth/authorize?client_id=app&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&scope=repo';
    expect(safeAuthUrl('https://device.example/activate')).toBe('https://device.example/activate');
    expect(safeAuthUrl(authorize)).toBe(authorize);
    expect(safeAuthUrl('https://device.example/activate?user_code=ABCD-1234')).not.toBeNull();
    for (const unsafe of [
      'http://localhost:54545/callback?code=xyz123&state=s1',
      'http://127.0.0.1:54545/callback',
      'https://vendor.example/oauth/callback?code=abc',
      'https://vendor.example/oauth/redirect?state=abc',
      'https://user:pw@vendor.example/activate',
      'https://vendor.example/activate?code=abc',
      'https://vendor.example/activate?access_token=abc',
      'https://vendor.example/activate?device_code=abc',
      'https://vendor.example/activate#id_token=abc',
      'https://vendor.example/oauth/authorize?code=abc&state=s1',
      'https://vendor.example/callback?response_type=code&client_id=app&state=s1',
      'https://vendor.example/done?state=s1',
      'https://vendor.example/oauth/authorize?response_type=code&client_id=app#state=s1',
      'https://vendor.example/oauth/authorize?response_type=code&client_id=app&error=access_denied',
      'https://192.168.1.5/activate',
      'https://[fd00::1]/activate',
      'https://127.0.0.1/activate',
      'http://device.example/activate',
      'ftp://device.example/activate',
      'not a url',
      `https://device.example/${'a'.repeat(2048)}`,
    ])
      expect(safeAuthUrl(unsafe), unsafe).toBeNull();
  });

  it('preserves state on an outbound OAuth/PKCE authorization request, exactly as printed', () => {
    const authorize =
      'https://vendor.example/oauth/authorize?response_type=code&client_id=app&redirect_uri=http%3A%2F%2F127.0.0.1%3A54545%2Fcallback&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&state=fixture';
    expect(safeAuthUrl(authorize)).toBe(authorize);
    expect(parseLoginLine(redactSnippet(`Open ${authorize} in your browser`))).toEqual({
      authUrl: authorize,
      userCode: null,
    });
    // Either outbound parameter on its own proves the request is outbound.
    expect(safeAuthUrl('https://vendor.example/oauth/authorize?response_type=code&state=s1')).toBe(
      'https://vendor.example/oauth/authorize?response_type=code&state=s1',
    );
    expect(safeAuthUrl('https://vendor.example/auth?client_id=app&state=s1')).not.toBeNull();
    // A state value that itself looks like a credential is still only ever the CSRF nonce, never redacted away.
    expect(
      parseLoginLine(
        'Visit https://vendor.example/oauth/authorize?response_type=code&client_id=app&state=abc123def456',
      ).authUrl,
    ).toContain('&state=abc123def456');
  });

  it('skips a callback printed before the real authorization URL and strips JSON punctuation', () => {
    expect(
      parseLoginLine(
        'Paste http://localhost:54545/callback?code=xyz123&state=s1 after opening https://vendor.example/oauth/authorize?client_id=app',
      ),
    ).toEqual({ authUrl: 'https://vendor.example/oauth/authorize?client_id=app', userCode: null });
    expect(parseLoginLine('{"verification_uri":"https://device.example/activate"}').authUrl).toBe(
      'https://device.example/activate',
    );
    expect(parseLoginLine('See (https://device.example/activate), then continue.').authUrl).toBe(
      'https://device.example/activate',
    );
    expect(parseLoginLine('Redirected to http://localhost:54545/callback?code=xyz123')).toEqual({
      authUrl: null,
      userCode: null,
    });
  });
});

describe('BundleCli (real spawned fixtures)', () => {
  const context = { hostId: 'central', configDir: null };

  it('closes stdin for one-shot commands but keeps it open for interactive login', async () => {
    const once = new BundleCli(writeFixture('probe.cjs', STDIN_PROBE), process.execPath);
    expect(await once.exec(['profiles', 'list'], context)).toMatchObject({
      code: 0,
      stdout: 'STDIN_ENDED\n',
    });

    const interactive = new BundleCli(
      writeFixture('cooperative.cjs', COOPERATIVE),
      process.execPath,
    );
    const waiting = interactive.login(['profiles', 'login'], context, () => {});
    let exited = false;
    void waiting.exited.then(() => {
      exited = true;
    });
    // Exit code 3 is what the cooperative fixture returns the moment its stdin ends.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(exited).toBe(false);
    await waiting.kill();
    expect(await waiting.exited).not.toBe(3);
  });

  it('send() resolves once the CLI received the line and the login can complete', async () => {
    const cli = new BundleCli(writeFixture('cooperative.cjs', COOPERATIVE), process.execPath);
    const lines: string[] = [];
    const child = cli.login(['profiles', 'login', 'claude', 'alice-1'], context, (l) =>
      lines.push(l),
    );
    await waitUntil(() => lines.some((l) => l.includes('"user_code":"ABCD-1234"')));
    expect(lines.join('\n')).not.toContain('device-secret-must-no');
    await child.send('the-pasted-callback');
    expect(await child.exited).toBe(0);
  });

  it('send() rejects when the CLI already exited instead of silently dropping the callback', async () => {
    const cli = new BundleCli(writeFixture('cooperative.cjs', COOPERATIVE), process.execPath);
    const child = cli.login(['profiles', 'login', 'claude', 'alice-1'], context, () => {});
    await child.kill();
    await child.exited;
    // A stream that is already ended is refused synchronously...
    expect(() => child.send('too-late')).toThrow(/not accepting input/);
    // ...and a peer that closed its own stdin fails the write asynchronously (EPIPE).
    const closed = new BundleCli(writeFixture('stdin-closed.cjs', STDIN_CLOSED), process.execPath);
    const lines: string[] = [];
    const peer = closed.login(['profiles', 'login', 'claude', 'alice-1'], context, (l) =>
      lines.push(l),
    );
    await waitUntil(() => lines.some((l) => l.includes('device code')));
    await expect(peer.send('callback')).rejects.toThrow();
    await peer.kill();
  });

  it('kill() takes down a SIGTERM-ignoring login and the grandchild it spawned', async () => {
    const cli = new BundleCli(writeFixture('stubborn.cjs', STUBBORN), process.execPath);
    const child = cli.login(['profiles', 'login', 'claude', 'alice-1'], context, () => {});
    await waitUntil(() => existsSync(join(root, 'pids.json')));
    const pids = spawnedPids();
    expect(isDead(pids.pid)).toBe(false);
    await child.kill();
    await waitUntil(() => isDead(pids.pid) && isDead(pids.grandchild));
    expect(await child.exited).toBeNull();
  });

  it('an aborted one-shot command never hangs on an unkillable child', async () => {
    const cli = new BundleCli(writeFixture('stubborn.cjs', STUBBORN), process.execPath);
    const controller = new AbortController();
    const run = cli.exec(['profiles', 'login', 'claude', 'alice-1'], context, controller.signal);
    await waitUntil(() => existsSync(join(root, 'pids.json')));
    const started = Date.now();
    controller.abort();
    expect((await run).code).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
    await waitUntil(() => isDead(spawnedPids().pid));
  });
});

describe('ClaudexorManager login jobs (real CLI, attach host)', () => {
  let daemon: Server;
  let daemonUrl: string;

  beforeEach(async () => {
    daemon = createServer((req, res) => {
      if (req.url === '/v2/handshake') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '6.7.0', buildSha: 'a'.repeat(40) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve));
    daemonUrl = `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
  });

  /** A spawned Node fixture needs ~1s to start, so only the expiry test uses a short TTL. */
  function manager(bundlePath: string, loginJobTtlMs = 10_000): ClaudexorManager {
    const host: ClaudexorHostConfig = {
      hostId: 'central',
      mode: 'attach',
      baseUrl: daemonUrl,
      cli: new BundleCli(bundlePath, process.execPath),
    };
    return new ClaudexorManager({
      hosts: [host],
      probeTimeoutMs: 2_000,
      probeIntervalMs: 25,
      killGraceMs: 150,
      loginJobTtlMs,
      // Comfortably above a spawned fixture's ~1s startup, still a hard bound.
      rollbackTimeoutMs: 1_200,
    });
  }

  it('runs a device-code login end to end without surfacing the callback or the device secret', async () => {
    const service = manager(writeFixture('cooperative.cjs', COOPERATIVE));
    const job = await service.startLoginJob(LOGIN);
    // The job is awaiting the user; display fields arrive with the CLI's first line.
    await waitUntil(() => service.getLoginJob(job.jobId).authUrl !== null);
    expect(service.getLoginJob(job.jobId)).toMatchObject({
      status: 'awaiting_user',
      authUrl: 'https://device.example/activate',
      userCode: 'ABCD-1234',
      expectsCallbackPaste: false,
    });
    expect(JSON.stringify(service.getLoginJob(job.jobId))).not.toContain('device-secret');
    expect(
      (await service.submitLoginCallback(job.jobId, { code: 'oauth-code-value' })).status,
    ).toBe('verifying');
    await waitUntil(() => service.getLoginJob(job.jobId).status === 'completed');
    expect(JSON.stringify(service.getLoginJob(job.jobId))).not.toContain('oauth-code-value');
    expect(service.listAccounts()).toEqual([
      expect.objectContaining({
        hostId: 'central',
        harness: 'claude',
        profileId: 'alice-1',
        enabled: true,
        ...OWNER,
      }),
    ]);
    expect(calls()).toEqual([ADDED, LOGGED_IN]);
  });

  it('a loopback-callback login is surfaced as expecting a paste', async () => {
    const service = manager(writeFixture('stubborn.cjs', STUBBORN));
    const job = await service.startLoginJob(LOGIN);
    await waitUntil(() => service.getLoginJob(job.jobId).authUrl !== null);
    expect(service.getLoginJob(job.jobId)).toMatchObject({
      status: 'awaiting_user',
      authUrl: 'https://device.example/activate',
      expectsCallbackPaste: true,
    });
    await service.cancelLoginJob(job.jobId);
    await waitUntil(() => isDead(spawnedPids().pid));
  });

  it('a browser-only login surfaces the outbound authorization URL with its state intact', async () => {
    const service = manager(writeFixture('browser-only.cjs', BROWSER_ONLY));
    const job = await service.startLoginJob(LOGIN);
    await waitUntil(() => service.getLoginJob(job.jobId).authUrl !== null);
    const current = service.getLoginJob(job.jobId);
    expect(current).toMatchObject({
      status: 'awaiting_user',
      userCode: null,
      expectsCallbackPaste: true,
    });
    expect(current.authUrl).toContain('response_type=code');
    expect(current.authUrl).toContain('redirect_uri=http%3A%2F%2F127.0.0.1%3A54545%2Fcallback');
    expect(current.authUrl).toContain('&state=fixture');
    // The pasted callback carries the real code: it reaches the CLI but is never stored on the job.
    expect(
      (
        await service.submitLoginCallback(job.jobId, {
          callbackUrl: 'http://127.0.0.1:54545/callback?code=real-oauth-code&state=fixture',
        })
      ).status,
    ).toBe('verifying');
    await waitUntil(() => service.getLoginJob(job.jobId).status === 'completed');
    expect(JSON.stringify(service.getLoginJob(job.jobId))).not.toContain('real-oauth-code');
    expect(service.listAccounts()).toHaveLength(1);
    expect(calls()).toEqual([ADDED, LOGGED_IN]);
  });

  it('rejects a callback when the CLI closed stdin and keeps the job awaiting the user', async () => {
    const service = manager(writeFixture('stdin-closed.cjs', STDIN_CLOSED));
    const job = await service.startLoginJob(LOGIN);
    await waitUntil(() => service.getLoginJob(job.jobId).userCode !== null);
    expect(service.getLoginJob(job.jobId)).toMatchObject({
      status: 'awaiting_user',
      userCode: 'ABCD-1234',
    });
    const failure = await service.submitLoginCallback(job.jobId, { code: 'oauth-code-value' }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(errorCode(failure)).toBe('CONFLICT');
    expect(service.getLoginJob(job.jobId).status).toBe('awaiting_user');
    expect((await service.cancelLoginJob(job.jobId)).status).toBe('cancelled');
    await waitUntil(() => calls().includes(REMOVED));
    expect(calls()).toEqual([ADDED, LOGGED_IN, REMOVED]);
  });

  it('an expired job really kills a stuck login (and its grandchild), rolls back, and frees the profile', async () => {
    // Long enough for the fixture to start and get stuck; short enough to keep the test fast.
    const service = manager(writeFixture('stubborn.cjs', STUBBORN), 3_000);
    const first = await service.startLoginJob(LOGIN);
    expect(first.status).toBe('awaiting_user');
    await waitUntil(() => existsSync(join(root, 'pids.json')));
    const stuck = spawnedPids();
    await waitUntil(() => service.getLoginJob(first.jobId).status === 'cancelled', 8_000);
    expect(service.getLoginJob(first.jobId)).toMatchObject({
      status: 'cancelled',
      errorMessage: 'login job expired',
    });
    await waitUntil(() => isDead(stuck.pid) && isDead(stuck.grandchild));
    await waitUntil(() => calls().includes(REMOVED));
    expect(calls()).toEqual([ADDED, LOGGED_IN, REMOVED]);
    expect(service.listAccounts()).toEqual([]);
    // The profile lock is free again: a fresh job for the same profile is accepted and its child is killed on cancel.
    const second = await startOnceUnlocked(service);
    expect(second.jobId).not.toBe(first.jobId);
    expect(second.status).toBe('awaiting_user');
    await waitUntil(() => spawnedPids().pid !== stuck.pid);
    const again = spawnedPids().pid;
    await service.cancelLoginJob(second.jobId);
    await waitUntil(() => isDead(again));
  });

  it('explicit cancel kills the waiting CLI and is idempotent', async () => {
    const service = manager(writeFixture('stubborn.cjs', STUBBORN));
    const job = await service.startLoginJob(LOGIN);
    await waitUntil(() => existsSync(join(root, 'pids.json')));
    const pids = spawnedPids();
    expect((await service.cancelLoginJob(job.jobId)).status).toBe('cancelled');
    await waitUntil(() => isDead(pids.pid) && isDead(pids.grandchild));
    expect((await service.cancelLoginJob(job.jobId)).status).toBe('cancelled');
    const late = await service
      .submitLoginCallback(job.jobId, { code: 'x' })
      .catch((e: unknown) => e);
    expect(errorCode(late)).toBe('CONFLICT');
  });

  it('a hung profiles remove cannot keep the profile locked beyond the rollback bound', async () => {
    const service = manager(writeFixture('hanging-remove.cjs', HANGING_REMOVE));
    const job = await service.startLoginJob(LOGIN);
    expect(job.status).toBe('awaiting_user');
    const started = Date.now();
    await service.cancelLoginJob(job.jobId);
    const second = await startOnceUnlocked(service);
    expect(second.status).toBe('awaiting_user');
    // Bound = rollback timeout + kill grace, far below the unbounded hang this guards against.
    expect(Date.now() - started).toBeLessThan(8_000);
    await service.cancelLoginJob(second.jobId);
    await waitUntil(() => calls().filter((c) => c === REMOVED).length >= 1);
  });
});

// ---------------------------------------------------------------------------
// >>> provider-drivers: ClaudexorDriver / GatewayClaudeDriver suites.
// ---------------------------------------------------------------------------

/** One `GET /v2/runs/:id` snapshot; successive polls step through a script. */
interface RunSnapshot {
  status: string;
  events?: unknown[];
  output?: unknown;
  error?: unknown;
  usage?: unknown;
  resetsAt?: unknown;
  /** A top-level diagnostic code on an HTTP 200 snapshot (FR-006). */
  code?: unknown;
  /** Respond with this HTTP status (and `body`) instead of a 200 snapshot. */
  httpStatus?: number;
  body?: unknown;
}

interface FakeDaemon {
  url: string;
  requests: Array<{ method: string; url: string; body: unknown }>;
  /** Scripts consumed in order, one per `POST /threads/:id/turns`. */
  runs: RunSnapshot[][];
  pools: unknown;
  quota: unknown;
  /** Scripted HTTP responses consumed by `POST /threads/:id/turns` before any run starts. */
  turnResponses?: Array<{ status: number; body: unknown }>;
  /** `terminal` (default): a cancelled run reports `cancelled`; `ignore`: the daemon keeps running it. */
  cancelMode?: 'terminal' | 'ignore';
  /** Answer `POST /v2/runs/:id/cancel` with this HTTP status instead of accepting. */
  cancelStatus?: number;
  /** Answer `GET /v2/threads/:id` with this HTTP status instead of the thread object. */
  threadStatus?: number;
  /**
   * Scripted replies for `GET /v2/threads/:id`, consumed in order per thread and
   * then repeating the last one: an HTTP answer, or `'disconnect'` for a daemon
   * that drops the connection (a transport failure, not an answer).
   */
  threadProbes?: ThreadProbe[];
  /** Observes every request at the moment it arrives (e.g. to sample the slot lease). */
  onRequest?: (request: { method: string; url: string }) => void;
  /** Hold a dispatch step open until the promise resolves (simulates a slow daemon). */
  gates?: { threads?: Promise<void>; turns?: Promise<void> };
  close(): Promise<void>;
}

type ThreadProbe = { status: number; body?: unknown } | 'disconnect';

async function fakeClaudexord(): Promise<FakeDaemon> {
  const requests: FakeDaemon['requests'] = [];
  const scripts: RunSnapshot[][] = [];
  const live = new Map<
    string,
    { script: RunSnapshot[]; polls: number; threadId: string; cancelled: boolean }
  >();
  let sequence = 0;
  // How many thread probes each thread has answered, for the scripted replies.
  const probeSeen = new Map<string, number>();
  const createdThreads = new Map<string, Record<string, unknown>>();
  const daemon: FakeDaemon = {
    url: '',
    requests,
    runs: scripts,
    pools: [],
    quota: [],
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        // A pooled connection the client opened but never used is not "idle" to
        // the server, so close() alone waits out the whole keep-alive timeout.
        server.closeAllConnections();
      }),
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body });
      daemon.onRequest?.({ method: req.method ?? '', url });
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if ((req.method === 'POST' || req.method === 'GET') && url === '/v2/handshake')
        return json(200, {
          protocolMajor: 3,
          compatible: true,
          engine: { version: '__VERSION__', sha: '__BUILD__' },
        });
      if (req.method === 'GET' && url === '/v2/account-pools') return json(200, daemon.pools);
      if (req.method === 'GET' && url === '/v2/quota') return json(200, daemon.quota);
      if (req.method === 'POST' && url === '/v2/threads') {
        if (daemon.gates?.threads) {
          void daemon.gates.threads.then(() => json(201, { thread: { id: 'thr_gated' } }));
          return;
        }
        const id = `thr_${++sequence}`;
        createdThreads.set(id, (body ?? {}) as Record<string, unknown>);
        return json(201, { thread: { id, ...(body ?? {}) } });
      }
      const turn = /^\/v2\/threads\/([\w.-]+)\/turns$/.exec(url);
      if (req.method === 'POST' && turn) {
        const respond = () => {
          const scripted = daemon.turnResponses?.shift();
          if (scripted) return json(scripted.status, scripted.body);
          const script = scripts.shift();
          if (!script) return json(500, { error: 'no scripted run' });
          const runId = `run_${++sequence}`;
          live.set(runId, { script, polls: 0, threadId: turn![1] as string, cancelled: false });
          return json(202, { runId });
        };
        if (daemon.gates?.turns) {
          void daemon.gates.turns.then(respond);
          return;
        }
        return respond();
      }
      const thread = /^\/v2\/threads\/([\w.-]+)$/.exec(url);
      if (req.method === 'GET' && thread) {
        if (daemon.threadProbes?.length) {
          const seen = probeSeen.get(thread[1] as string) ?? 0;
          probeSeen.set(thread[1] as string, seen + 1);
          const probe = daemon.threadProbes[Math.min(seen, daemon.threadProbes.length - 1)]!;
          if (probe === 'disconnect') {
            req.socket.destroy();
            return;
          }
          return json(probe.status, probe.body ?? {});
        }
        if (daemon.threadStatus !== undefined)
          return json(daemon.threadStatus, { error: 'thread unavailable' });
        const active = [...live.entries()].find(
          ([, state]) =>
            state.threadId === thread[1] && !state.cancelled && state.polls < state.script.length,
        );
        const meta = createdThreads.get(thread[1] as string) ?? {};
        return json(200, {
          thread: { id: thread[1], ...meta, activeRunId: active ? active[0] : null },
        });
      }
      const cancel = /^\/v2\/runs\/([\w.-]+)\/(?:control|cancel)$/.exec(url);
      if (req.method === 'POST' && cancel) {
        if (daemon.cancelStatus !== undefined)
          return json(daemon.cancelStatus, { error: 'cancel refused' });
        const state = live.get(cancel[1] as string);
        if (state && daemon.cancelMode !== 'ignore') state.cancelled = true;
        return json(200, { accepted: true, status: 'applied' });
      }
      const run = /^\/v2\/runs\/([\w.-]+)$/.exec(url);
      if (req.method === 'GET' && run) {
        const state = live.get(run[1] as string);
        if (!state) return json(404, { error: 'unknown run' });
        if (state.cancelled) return json(200, { status: 'cancelled' });
        const snapshot = state.script[
          Math.min(state.polls, state.script.length - 1)
        ] as RunSnapshot;
        state.polls += 1;
        if (snapshot.httpStatus !== undefined)
          return json(snapshot.httpStatus, snapshot.body ?? {});
        return json(200, snapshot);
      }
      return json(404, { error: 'not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  daemon.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return daemon;
}

const WORKTREE_OUTCOME = { outcome: 'completed', summary: 'all good' };
/** The runner's turnkey QA contract (shared-runner.ts): a verdict, never a review decision. */
const QA_OUTCOME = { verdict: 'QA_PASS', criteriaChecks: [], commandEvidence: [], findings: [] };

describe.skipIf(process.platform === 'win32')(
  'provider coordination contracts without listeners',
  () => {
    const plan = {
      tasks: [
        {
          key: 'implement',
          title: 'Implement billing',
          description: 'Implement the billing interface',
          dependsOn: [],
          substantial: true,
          integration: false,
          role: 'worker',
          capabilities: [],
          reviewCapabilities: [],
        },
      ],
    };
    const proposal = {
      kind: 'sequence',
      terms: {
        reason: 'Reuse the upstream schema',
        dependencies: [
          {
            dependentRunId: 'run-b',
            dependentTaskId: 'run-b:billing',
            upstreamRunId: 'run-a',
            upstreamTaskId: 'run-a:schema',
            gitMode: 'rebase_onto_peer',
          },
        ],
      },
    };
    const escalation = {
      reason: 'The issues disagree on the schema',
      reasonCategory: 'architecture_or_schema_boundary',
      question: 'Which schema is required?',
      impactedBoundary: 'Billing schema',
    };
    const decisions = [
      { action: 'accept' },
      { action: 'reject' },
      { action: 'counter', proposal },
      { action: 'escalate', escalation },
    ];
    const authority = {
      runId: 'run-forged',
      sessionId: 'session-forged',
      generation: 1,
      processInstanceId: 'process-forged',
      assignmentId: 'assignment-forged',
      token: 'lease-token',
      credential: 'credential-forged',
      runnerToken: 'runner-token',
      requestId: 'request-forged',
      correlationId: 'correlation-forged',
      participant: { runId: 'run-forged' },
      participants: [{ runId: 'run-forged' }],
      pactId: 'pact-forged',
      expectedRound: 1,
      expectedState: 'proposed',
      decidedBy: 'planner',
    };

    async function adapter(provider: 'claudexor' | 'glm' | 'kimi', quotaReset?: string) {
      const cwd = join(root, 'coordination-worktree');
      mkdirSync(cwd);
      let output: unknown;
      let driver: ProviderDriver;
      const requests: Array<{ path: string; body: Record<string, unknown> | undefined }> = [];
      if (provider === 'claudexor') {
        const fetchResponse = vi.fn<typeof fetch>(async (url, init) => {
          const path = new URL(String(url)).pathname;
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
          requests.push({ path, body });
          const response =
            path === '/v2/threads'
              ? { id: 'thread-coordination' }
              : path === '/v2/threads/thread-coordination/turns'
                ? { runId: 'run-coordination' }
                : path === '/v2/runs/run-coordination'
                  ? quotaReset
                    ? {
                        status: 'failed',
                        error: { code: 'subscription_window_exhausted', resetsAt: quotaReset },
                      }
                    : { status: 'completed', structured_output: output }
                  : undefined;
          if (!response) throw new Error(`Unexpected daemon request: ${path}`);
          return new Response(JSON.stringify(response), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        });
        driver = new ClaudexorDriver({
          daemonUrl: 'http://127.0.0.1:47321',
          harness: 'claude',
          fetch: fetchResponse,
        });
      } else {
        const executable = await fakeClaude(
          root,
          `const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
fs.writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
if (${JSON.stringify(quotaReset ?? null)}) {
  emit({ type: 'result', session_id: 'gateway-coordination', is_error: true,
    result: ${JSON.stringify(`API Error: 429 {"error":{"type":"rate_limit_error","message":"all keys cooling down"},"resetsAt":"${quotaReset}"}`)} });
  process.exit(1);
}
emit({ type: 'result', subtype: 'success', session_id: 'gateway-coordination',
  structured_output: JSON.parse(fs.readFileSync('output.json', 'utf8')) });`,
        );
        driver = new GatewayClaudeDriver({
          provider,
          gatewayBaseUrl: 'https://factory.example',
          runnerToken: 'runner-owned-token',
          executable,
        });
      }
      const execute = (value: unknown, turn: Partial<ProviderTurnRequest> = {}) => {
        output = value;
        writeFileSync(join(cwd, 'output.json'), JSON.stringify(value));
        return driver.executeTurn({
          cwd,
          prompt: 'Coordinate this pact',
          role: 'planner',
          ...turn,
        });
      };
      const readArgs = () => JSON.parse(readFileSync(join(cwd, 'args.json'), 'utf8')) as string[];
      return { execute, requests, readArgs };
    }

    it.each(['glm', 'kimi'] as const)(
      '%s explicitly selects the closed bulletin wire schema',
      async (provider) => {
        const { execute, readArgs } = await adapter(provider);
        await expect(
          execute({ action: 'no_action' }, { mode: 'coordination', coordinationKind: 'bulletin' }),
        ).resolves.toMatchObject({ kind: 'completed', outcome: { action: 'no_action' } });
        const args = readArgs();
        const index = args.indexOf('--json-schema');
        expect(index).toBeGreaterThan(-1);
        const schema = JSON.parse(args[index + 1]!) as typeof PlannerBulletinResponseSchema;
        expect(schema).toEqual(PlannerBulletinResponseSchema);
        expect(conforms(schema, { action: 'no_action' })).toBe(true);
        for (const decision of decisions) expect(conforms(schema, decision)).toBe(false);
        for (const [field, value] of Object.entries(authority))
          expect(conforms(schema, { action: 'no_action', [field]: value })).toBe(false);
      },
    );

    it.each(['claudexor', 'glm', 'kimi'] as const)(
      '%s validates bulletin observations without allowing pact decisions or runner identity',
      async (provider) => {
        const { execute } = await adapter(provider);
        const turn = { mode: 'coordination', coordinationKind: 'bulletin' } as const;
        const observation = { action: 'no_action' };
        await expect(execute(observation, turn)).resolves.toMatchObject({
          kind: 'completed',
          outcome: observation,
        });
        for (const value of [
          ...decisions,
          plan,
          { decision: observation },
          { ...observation, proposal: null, escalation: null },
          { ...observation, coordinationKind: 'bulletin' },
          { ...observation, bulletinBatch: { batchId: 'forged', bulletinIds: ['bulletin'] } },
          ...Object.entries(authority).map(([field, value]) => ({
            ...observation,
            [field]: value,
          })),
        ])
          await expect(execute(value, turn)).rejects.toThrow(/structured planner outcome/);
        for (const role of ['worker', 'reviewer', 'qa'] as const)
          await expect(execute(observation, { ...turn, role })).rejects.toThrow();
        await expect(
          execute(observation, {
            mode: 'coordination',
            coordinationKind: 'pact',
            allowNoAction: true,
          }),
        ).rejects.toThrow(/structured planner outcome/);
        await expect(
          execute({ action: 'accept' }, { mode: 'coordination', coordinationKind: 'pact' }),
        ).resolves.toMatchObject({ kind: 'completed', outcome: { action: 'accept' } });
      },
    );

    it.each(['claudexor', 'glm', 'kimi'] as const)(
      '%s preserves hard quota handling during bulletin observation',
      async (provider) => {
        const resetsAt = '2099-12-24T01:00:00.000Z';
        const { execute } = await adapter(provider, resetsAt);
        await expect(
          execute({ action: 'no_action' }, { mode: 'coordination', coordinationKind: 'bulletin' }),
        ).resolves.toMatchObject({
          kind: 'quota',
          quota: { provider, state: 'paused_limit', resetsAt },
        });
      },
    );

    it.each(['glm', 'kimi'] as const)(
      '%s selects the canonical pact wire schema only for coordination turns',
      async (provider) => {
        const { execute, readArgs } = await adapter(provider);
        await expect(
          execute({ action: 'accept' }, { mode: 'coordination' }),
        ).resolves.toMatchObject({ kind: 'completed', outcome: { action: 'accept' } });
        const args = readArgs();
        const schemaIndex = args.indexOf('--json-schema');
        expect(schemaIndex).toBeGreaterThan(-1);
        const schema = JSON.parse(args[schemaIndex + 1]!) as typeof PlannerPactResponseSchema;
        expect(schema).toEqual(PlannerPactResponseSchema);
        for (const decision of decisions) expect(conforms(schema, decision)).toBe(true);
        for (const [field, value] of Object.entries(authority)) {
          expect(conforms(schema, { action: 'accept', [field]: value })).toBe(false);
        }
        expect(conforms(schema, { action: 'counter' })).toBe(false);

        await expect(execute(plan)).resolves.toMatchObject({ kind: 'completed', outcome: plan });
        expect(readArgs()).not.toContain('--json-schema');
        await expect(
          execute({ action: 'no_action' }, { allowNoAction: true }),
        ).resolves.toMatchObject({ kind: 'completed', outcome: { action: 'no_action' } });
        expect(readArgs()).not.toContain('--json-schema');
      },
    );

    it.each(['claudexor', 'glm', 'kimi'] as const)(
      '%s accepts pact decisions only in explicit planner coordination mode',
      async (provider) => {
        const { execute, requests } = await adapter(provider);
        for (const decision of decisions) {
          await expect(execute(decision, { mode: 'coordination' })).resolves.toMatchObject({
            kind: 'completed',
            outcome: decision,
          });
          await expect(execute(decision)).rejects.toThrow(/structured planner outcome/);
          await expect(execute(decision, { allowNoAction: true })).rejects.toThrow(
            /structured planner outcome/,
          );
          await expect(
            execute(decision, { mode: 'coordination', allowNoAction: true }),
          ).resolves.toMatchObject({ kind: 'completed', outcome: decision });
        }
        await expect(
          execute({ action: 'accept' }, { role: 'worker', mode: 'coordination' }),
        ).rejects.toThrow();
        const plannerPosts = requests.filter(
          (request) => request.body?.mode === 'agent' && request.body?.access === 'workspace_write',
        );
        if (provider === 'claudexor') expect(plannerPosts.length).toBeGreaterThan(0);
        expect(
          requests.every(
            (request) => request.body?.mode !== 'coordination' && request.body?.role === undefined,
          ),
        ).toBe(true);
      },
    );

    it.each(['claudexor', 'glm', 'kimi'] as const)(
      '%s rejects malformed and runner-authority pact output without repairing it',
      async (provider) => {
        const { execute } = await adapter(provider);
        const malformed = [
          {},
          { action: 'counter' },
          { action: 'accept', proposal },
          { action: 'reject', escalation },
          { action: 'escalate' },
          { action: 'escalate', escalation: { ...escalation, reasonCategory: 'arbitrary' } },
          {
            action: 'counter',
            proposal: { ...proposal, terms: { reason: 'Missing dependencies' } },
          },
          { action: 'counter', proposal: { ...proposal, assignmentId: 'forged' } },
          {
            action: 'counter',
            proposal: { ...proposal, terms: { ...proposal.terms, token: 'forged' } },
          },
          { action: 'escalate', escalation: { ...escalation, requestId: 'forged' } },
          { action: 'accept', proposal: null, escalation: null },
          { action: 'accept', tasks: plan.tasks },
          plan,
          { action: 'no_action' },
          { action: 'request_change', classification: 'in_scope_prerequisite', reason: 'Fix' },
          ...Object.entries(authority).map(([field, value]) => ({
            action: 'accept',
            [field]: value,
          })),
        ];
        for (const value of malformed) {
          await expect(execute(value, { mode: 'coordination' })).rejects.toThrow(
            /structured planner outcome/,
          );
        }
      },
    );

    it.each(['claudexor', 'glm', 'kimi'] as const)(
      '%s preserves ordinary planner plans and child-observation decisions',
      async (provider) => {
        const { execute } = await adapter(provider);
        await expect(execute(plan)).resolves.toMatchObject({ kind: 'completed', outcome: plan });
        for (const decision of [
          { action: 'no_action' },
          { action: 'request_change', classification: 'in_scope_prerequisite', reason: 'Fix' },
        ]) {
          await expect(execute(decision, { allowNoAction: true })).resolves.toMatchObject({
            kind: 'completed',
            outcome: decision,
          });
          await expect(execute(decision)).rejects.toThrow(/structured planner outcome/);
        }
      },
    );
  },
);

describe('ClaudexorDriver (loopback fake claudexord)', () => {
  let daemon: FakeDaemon;
  let cwd: string;
  let root: string;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'claudexor-driver-')));
    cwd = join(root, 'worktree');
    mkdirSync(cwd);
    daemon = await fakeClaudexord();
  });

  afterEach(async () => {
    await daemon.close();
    rmSync(root, { recursive: true, force: true });
  });

  const driver = (options: Record<string, unknown> = {}) =>
    new ClaudexorDriver({ daemonUrl: daemon.url, pollIntervalMs: 10, ...options });
  const posts = (path: string) =>
    daemon.requests.filter((r) => r.method === 'POST' && r.url === path);

  it('executes a delegated worker turn with progress pulses, token usage, and a structured outcome', async () => {
    const usageEvent = {
      seq: 5,
      type: 'usage',
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 30,
    };
    daemon.runs.push([
      {
        status: 'running',
        events: [
          { seq: 1, type: 'tool_call', id: 't1', name: 'Read' },
          { seq: 2, type: 'tool_result', id: 't1' },
          { seq: 3, type: 'tool_call', id: 't2', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
      {
        status: 'running',
        events: [
          { seq: 1, type: 'tool_call', id: 't1', name: 'Read' },
          { seq: 2, type: 'tool_result', id: 't1' },
          { seq: 3, type: 'tool_call', id: 't2', name: 'Bash', input: { command: 'npm test' } },
          { seq: 4, type: 'tool_result', id: 't2' },
          usageEvent,
        ],
      },
      {
        status: 'completed',
        events: [
          { seq: 1, type: 'tool_call', id: 't1', name: 'Read' },
          { seq: 2, type: 'tool_result', id: 't1' },
          { seq: 3, type: 'tool_call', id: 't2', name: 'Bash', input: { command: 'npm test' } },
          { seq: 4, type: 'tool_result', id: 't2' },
          usageEvent,
        ],
        usage: { input_tokens: 120, output_tokens: 25, cache_read_input_tokens: 30 },
        output: WORKTREE_OUTCOME,
      },
    ]);
    const pulses: SlotProgressPulse[] = [];
    const lease = leaseTracker();
    // Sample the lease at the moment every daemon request arrives.
    const seen: Array<{ url: string; held: boolean }> = [];
    daemon.onRequest = ({ url }) => seen.push({ url, held: lease.active() });
    const result = await driver({ harness: 'claude', model: 'claude-sonnet-4-5' }).executeTurn({
      cwd,
      prompt: 'Ship it',
      role: 'worker',
      onPulse: (pulse) => pulses.push(pulse),
      recordProcess: lease.recordProcess,
    });
    expect(result).toMatchObject({
      kind: 'completed',
      sessionId: 'thr_1',
      outcome: WORKTREE_OUTCOME,
      tokenUsage: { inputTokens: 150, cachedInputTokens: 30, outputTokens: 25 },
    });
    if (result.kind !== 'completed' || !result.tokenUsage) throw new Error('expected usage');
    expect(result.tokenUsage.estimatedCostUsd).toBeGreaterThan(0);
    const phases = pulses.map((pulse) => pulse.phase);
    expect(phases).toEqual(expect.arrayContaining(['reading', 'testing']));
    expect(pulses.at(-1)?.tokenUsage).toMatchObject({ outputTokens: 25 });
    expect(posts('/v2/threads')[0]?.body).toEqual({
      scope: { kind: 'project', root: cwd },
      mode: 'agent',
      workspace: 'delegated',
      workspaceRoot: cwd,
      primaryHarness: 'claude',
      eligibleHarnesses: ['claude'],
      access: 'workspace_write',
    });
    expect(posts('/v2/threads/thr_1/turns')[0]?.body).toEqual({
      prompt: 'Ship it',
      mode: 'agent',
      primaryHarness: 'claude',
      model: 'claude-sonnet-4-5',
    });
    // The slot lease is held (`starting`: no local child, no stop proof) through
    // every poll, including the terminal one, and released exactly once after it.
    expect(lease.calls).toEqual(['starting', undefined]);
    expect(lease.active()).toBe(false);
    expect(seen.filter((s) => s.url.startsWith('/v2/runs/')).map((s) => s.held)).toEqual(
      seen.filter((s) => s.url.startsWith('/v2/runs/')).map(() => true),
    );
    expect(seen.find((s) => s.url === '/v2/threads')?.held).toBe(true);
  });

  it('dispatches codex/claude reviewer turns read-only, agy reviewer + qa + planner turns workspace_write without cross-role thread reuse, and validates verdicts', async () => {
    const done = (output: unknown): RunSnapshot[] => [{ status: 'completed', output }];
    daemon.runs.push(
      done({ decision: 'SHIP', feedback: 'ok' }),
      done({ decision: 'SHIP', feedback: 'ok' }),
      done(QA_OUTCOME),
      done({ tasks: [{ key: 't1' }] }),
    );
    const codexRevRes = await driver({ harness: 'codex' }).executeTurn({
      cwd,
      prompt: 'Look codex',
      role: 'reviewer',
    });
    const sharedDriver = driver({ harness: 'agy' });
    const revRes = await sharedDriver.executeTurn({ cwd, prompt: 'Look', role: 'reviewer' });
    const qaRes = await sharedDriver.executeTurn({ cwd, prompt: 'Look', role: 'qa' });
    const planRes = await sharedDriver.executeTurn({ cwd, prompt: 'Look', role: 'planner' });
    expect([codexRevRes.kind, revRes.kind, qaRes.kind, planRes.kind]).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
    ]);
    const threadBodies = posts('/v2/threads').map(
      (r) => r.body as { access: string; mode: string; primaryHarness: string },
    );
    expect(threadBodies.map((b) => b.access)).toEqual([
      'readonly',
      'workspace_write',
      'workspace_write',
      'workspace_write',
    ]);
    expect(threadBodies.map((b) => b.mode)).toEqual(['ask', 'agent', 'agent', 'agent']);
    // A worker turn passed a QA sessionId on the same cwd/harness/access must NOT reuse the QA thread.
    const sameHarnessDriver = driver({ harness: 'codex' });
    daemon.runs.push(done(QA_OUTCOME), done({ outcome: 'completed', summary: 'ok' }));
    const qaTurnOnCodex = await sameHarnessDriver.executeTurn({ cwd, prompt: 'QA', role: 'qa' });
    expect(qaTurnOnCodex.kind).toBe('completed');
    const workerAfterQa = await sameHarnessDriver.executeTurn({
      cwd,
      prompt: 'Work',
      role: 'worker',
      resumeSessionId: qaTurnOnCodex.sessionId ?? undefined,
    });
    expect(workerAfterQa.kind).toBe('completed');
    expect(workerAfterQa.sessionId).not.toBe(qaTurnOnCodex.sessionId);
    // A verdict where a worker outcome is required is rejected, never coerced.
    daemon.runs.push(done({ decision: 'SHIP' }));
    await expect(
      driver({ harness: 'agy' }).executeTurn({ cwd, prompt: 'Work', role: 'worker' }),
    ).rejects.toThrow(/structured worker outcome/);
    // A review decision is not a QA verdict: the runner's QA contract (verdict,
    // criteriaChecks, commandEvidence, findings) is validated for itself.
    daemon.runs.push(done({ decision: 'SHIP', feedback: 'ok' }));
    await expect(
      driver({ harness: 'agy' }).executeTurn({ cwd, prompt: 'QA', role: 'qa' }),
    ).rejects.toThrow(/structured qa outcome/);
    daemon.runs.push(done({ verdict: 'QA_PASS', criteriaChecks: [], commandEvidence: 'x' }));
    await expect(
      driver({ harness: 'agy' }).executeTurn({ cwd, prompt: 'QA', role: 'qa' }),
    ).rejects.toThrow(/structured qa outcome/);
    // And a QA verdict is not a review decision.
    daemon.runs.push(done(QA_OUTCOME));
    await expect(
      driver({ harness: 'agy' }).executeTurn({ cwd, prompt: 'Review', role: 'reviewer' }),
    ).rejects.toThrow(/structured reviewer outcome/);
  });

  it('preserves the sticky worker session on rework without sending resumeThreadId, isolates incompatible threads, and ignores resume for other roles', async () => {
    const done = (output: unknown): RunSnapshot[] => [{ status: 'completed', output }];
    daemon.runs.push(
      done(WORKTREE_OUTCOME),
      done(WORKTREE_OUTCOME),
      done(WORKTREE_OUTCOME),
      done({ decision: 'SHIP' }),
    );
    const d = driver({ harness: 'codex' });
    const initial = await d.executeTurn({ cwd, prompt: 'Initial', role: 'worker' });
    expect(initial).toMatchObject({ kind: 'completed', sessionId: 'thr_1' });
    // Compatible worker rework dispatches directly to POST /v2/threads/thr_1/turns without POST /v2/threads.
    const rework = await d.executeTurn({
      cwd,
      prompt: 'Rework',
      role: 'worker',
      resumeSessionId: 'thr_1',
    });
    expect(rework).toMatchObject({ kind: 'completed', sessionId: 'thr_1' });
    expect(posts('/v2/threads')).toHaveLength(1);
    expect(posts('/v2/threads')[0]?.body).not.toHaveProperty('resumeThreadId');
    expect(posts('/v2/threads/thr_1/turns')).toHaveLength(2);
    // Switching harness on rework refuses reuse of thr_1 and creates a fresh thread.
    const switchedHarness = await driver({ harness: 'agy' }).executeTurn({
      cwd,
      prompt: 'Rework on agy',
      role: 'worker',
      resumeSessionId: 'thr_1',
    });
    expect(switchedHarness).toMatchObject({ kind: 'completed', sessionId: 'thr_4' });
    expect(posts('/v2/threads')).toHaveLength(2);
    // Non-worker roles never reuse resumeSessionId.
    await d.executeTurn({
      cwd,
      prompt: 'Review',
      role: 'reviewer',
      resumeSessionId: 'thr_1',
    });
    expect(posts('/v2/threads')).toHaveLength(3);
    await expect(
      driver({ harness: 'codex' }).executeTurn({
        cwd,
        prompt: 'Rework',
        role: 'worker',
        resumeSessionId: 'bad id!',
      }),
    ).rejects.toThrow(/Invalid provider session ID/);
  });

  it('targets a harness per driver, including the agy/model form', async () => {
    expect(parseTarget('agy/gemini-3-pro')).toEqual({ harness: 'agy', model: 'gemini-3-pro' });
    expect(parseTarget('claude-opus-4', 'claude')).toEqual({
      harness: 'claude',
      model: 'claude-opus-4',
    });
    expect(parseTarget(undefined, 'codex')).toEqual({ harness: 'codex', model: null });
    expect(parseTarget('agy/')).toEqual({ harness: 'agy', model: null });
    expect(() => parseTarget('grok/x')).toThrow(/harness/);
    expect(() => parseTarget(undefined)).toThrow(/harness is required/);
    expect(() => parseTarget(undefined, 'grok' as 'agy')).toThrow(/harness is required/);

    const done = (output: unknown): RunSnapshot[] => [{ status: 'completed', output }];
    daemon.runs.push(done(WORKTREE_OUTCOME), done(WORKTREE_OUTCOME), done(WORKTREE_OUTCOME));
    for (const options of [
      { model: 'agy/gemini-3-pro' },
      { harness: 'codex' },
      { harness: 'claude', model: 'claude-opus-4' },
    ])
      await driver(options).executeTurn({ cwd, prompt: 'Work', role: 'worker' });
    const turnPosts = daemon.requests.filter((r) => r.method === 'POST' && /\/turns$/.test(r.url));
    const targets = turnPosts.map((r) => {
      const { primaryHarness, model } = r.body as { primaryHarness: string; model?: string };
      return { harness: primaryHarness, model };
    });
    expect(targets).toEqual([
      { harness: 'agy', model: 'gemini-3-pro' },
      { harness: 'codex', model: undefined },
      { harness: 'claude', model: 'claude-opus-4' },
    ]);
    expect(() => new ClaudexorDriver({ daemonUrl: 'http://10.0.0.1:47321' })).toThrow(/loopback/);
  });

  it('maps subscription_window_exhausted with resetsAt to a paused_limit quota result', async () => {
    const resetsAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_000).toISOString();
    daemon.runs.push([
      { status: 'running', events: [{ seq: 1, type: 'status', status: 'thinking' }] },
      {
        status: 'failed',
        events: [{ seq: 1, type: 'status', status: 'thinking' }],
        error: { code: 'subscription_window_exhausted', message: 'window used up', resetsAt },
      },
    ]);
    const result = await driver({ harness: 'agy' }).executeTurn({
      cwd,
      prompt: 'Work',
      role: 'worker',
    });
    expect(result).toMatchObject({
      kind: 'quota',
      sessionId: 'thr_1',
      quota: { provider: 'claudexor', state: 'paused_limit', utilizationPct: null, resetsAt },
    });
    const now = new Date('2026-03-15T10:00:00.000Z');
    const epoch = Date.parse(resetsAt) / 1000;
    expect(
      driver().classifyQuotaError({ code: 'subscription_window_exhausted', resets_at: epoch }, now),
    ).toMatchObject({
      state: 'paused_limit',
      resetsAt,
    });
    expect(driver().classifyQuotaError('subscription_window_exhausted', now)).toMatchObject({
      state: 'paused_limit',
      resetsAt: '2026-03-15T10:30:00.000Z',
    });
    expect(driver().classifyQuotaError({ code: 'tool_error' }, now)).toBeNull();
  });

  it('fails cleanly, without retrying on a lesser model, when the daemon disappears mid-turn', async () => {
    daemon.runs.push([{ status: 'running', events: [] }]);
    const lease = leaseTracker();
    const pending = driver({ harness: 'agy', maxDaemonFailures: 2 }).executeTurn({
      cwd,
      prompt: 'Work',
      role: 'worker',
      recordProcess: lease.recordProcess,
    });
    await waitUntil(() => daemon.requests.some((r) => r.url.startsWith('/v2/runs/')));
    await daemon.close();
    await expect(pending).rejects.toThrow(/daemon unavailable/);
    expect(posts('/v2/threads')).toHaveLength(1);
    // The daemon took its run with it (repeatedly unreachable): nothing is left
    // executing, so the lease is released exactly once.
    expect(lease.calls).toEqual(['starting', undefined]);
    expect(lease.active()).toBe(false);
  });

  it('fails a non-quota failure with a redacted message and validates the worktree', async () => {
    daemon.runs.push([
      {
        status: 'failed',
        error: { code: 'tool_error', message: 'Edit failed token=abc123def456' },
      },
    ]);
    const failure = await driver({ harness: 'claude' })
      .executeTurn({ cwd, prompt: 'Work', role: 'worker' })
      .then(
        () => undefined,
        (err: unknown) => err as Error,
      );
    expect(failure?.message).toMatch(/claudexor turn failed/);
    expect(failure?.message).not.toContain('abc123def456');
    const alias = join(root, 'alias');
    symlinkSync(cwd, alias);
    await expect(
      driver({ harness: 'claude' }).executeTurn({ cwd: alias, prompt: 'Work', role: 'worker' }),
    ).rejects.toThrow(/worktree must be a directory/);
  });

  it('honours an abort signal while polling', async () => {
    daemon.runs.push([{ status: 'running', events: [] }]);
    const controller = new AbortController();
    const pending = driver({ harness: 'claude' }).executeTurn({
      cwd,
      prompt: 'Work',
      role: 'worker',
      signal: controller.signal,
    });
    await waitUntil(() => daemon.requests.some((r) => r.url.startsWith('/v2/runs/')));
    controller.abort();
    await expect(pending).rejects.toHaveProperty('name', 'AbortError');
  });

  it('detects the daemon only when configured and reachable, directly or through a manager', async () => {
    expect(await new ClaudexorDriver().detect()).toBeNull();
    expect(await new ClaudexorDriver({ daemonUrl: daemon.url }).detect()).toBe(daemon.url);
    expect(
      await new ClaudexorDriver({ daemonUrl: `${daemon.url}/`, harness: 'claude' }).detect(),
    ).toBe(daemon.url);
    const manager = new ClaudexorManager({
      hosts: [{ hostId: 'central', mode: 'attach', baseUrl: daemon.url }],
      probeIntervalMs: 10,
    });
    expect(await new ClaudexorDriver({ manager, targetHostId: 'central' }).detect()).toBe(
      daemon.url,
    );
    expect(new ClaudexorDriver({ manager }).id).toBe('claudexor');
    expect(() => new ClaudexorDriver({ manager, daemonUrl: daemon.url })).toThrow(/not both/);
    await daemon.close();
    expect(await new ClaudexorDriver({ daemonUrl: daemon.url }).detect()).toBeNull();
    await expect(
      new ClaudexorDriver({ daemonUrl: daemon.url, harness: 'claude' }).executeTurn({
        cwd,
        prompt: 'Work',
        role: 'worker',
      }),
    ).rejects.toThrow(/daemon unavailable/);
  });
});

/** A fake `claude` executable written under the suite root so `afterEach` removes it. */
async function fakeClaude(root: string, capture: string): Promise<string> {
  const path = join(root, 'claude');
  // Synchronous fixture output also works when sandboxed children use pipe-backed stdout.
  writeFileSync(
    path,
    `#!${process.execPath}\nconst emit = (event) => require('node:fs').writeSync(1, JSON.stringify(event) + '\\n');\n${capture}\n`,
    { mode: 0o700 },
  );
  return path;
}

describe('GatewayClaudeDriver (glm / kimi through the rotating gateway)', () => {
  let cwd: string;
  let root: string;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'gateway-claude-')));
    cwd = join(root, 'worktree');
    mkdirSync(cwd);
    vi.stubEnv('ANTHROPIC_API_KEY', 'host-upstream-secret');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/tmp/claude-config');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * A fake `claude` CLI that reports its environment and args as the structured
   * outcome. Like the real CLI it answers the prompt it was given: a QA prompt
   * (the runner's turnkey QA wording) yields a QA verdict, any other read-only
   * turn a review decision.
   */
  const captureScript = () => `
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
const capture = {
  base: process.env.ANTHROPIC_BASE_URL,
  token: process.env.ANTHROPIC_AUTH_TOKEN,
  apiKey: process.env.ANTHROPIC_API_KEY,
  oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  configDir: process.env.CLAUDE_CONFIG_DIR,
  args: process.argv.slice(2),
};
const readOnly = process.argv.includes('plan');
const qa = readOnly && /QA_PASS/.test(prompt);
emit({ type: 'system', subtype: 'init', session_id: 'gateway-session' });
emit({ type: 'result', subtype: 'success', session_id: 'gateway-session',
  structured_output: readOnly
    ? (qa ? { verdict: 'QA_PASS', criteriaChecks: [], commandEvidence: [], findings: [], capture }
          : { decision: 'SHIP', capture })
    : { outcome: 'completed', capture } });`;
  const ADAPTIVE = captureScript();
  /** The runner's turnkey QA wording (shared-runner.ts), which the CLI answers with a verdict. */
  const QA_PROMPT =
    'Verify the integrated run without changing files. Return JSON with verdict ("QA_PASS" or "QA_FAIL"), criteriaChecks, commandEvidence, and findings.';

  it('validates the QA verdict shape against the runner contract, never a review decision', async () => {
    const path = await fakeClaude(root, ADAPTIVE);
    const driver = new GatewayClaudeDriver({
      provider: 'glm',
      gatewayBaseUrl: 'http://127.0.0.1:4000',
      runnerToken: 't',
      executable: path,
    });
    const qa = await driver.executeTurn({ cwd, prompt: QA_PROMPT, role: 'qa' });
    expect(qa.kind).toBe('completed');
    expect(qa).toMatchObject({
      outcome: { verdict: 'QA_PASS', criteriaChecks: [], commandEvidence: [], findings: [] },
    });
    if (qa.kind !== 'completed') throw new Error('expected completion');
    // Read-only access is preserved for the QA turn.
    const args = (qa.outcome as { capture: { args: string[] } }).capture.args;
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
    // A review decision is not a QA verdict, and a QA verdict is not a review decision.
    await expect(driver.executeTurn({ cwd, prompt: 'Review', role: 'qa' })).rejects.toThrow(
      /structured qa outcome/,
    );
    await expect(driver.executeTurn({ cwd, prompt: QA_PROMPT, role: 'reviewer' })).rejects.toThrow(
      /structured reviewer outcome/,
    );
  });

  it('injects the gateway base URL and runner token and never the host upstream key', async () => {
    const path = await fakeClaude(root, ADAPTIVE);
    for (const [provider, endpoint] of [
      ['glm', '/v1/llm/glm'],
      ['kimi', '/v1/llm/kimi'],
    ] as const) {
      const driver = new GatewayClaudeDriver({
        provider,
        gatewayBaseUrl: 'https://factory.example/',
        runnerToken: 'runner-token',
        executable: path,
        model: provider === 'glm' ? 'glm-4.6' : undefined,
      });
      expect(driver.id).toBe(provider);
      const result = await driver.executeTurn({ cwd, prompt: 'Work', role: 'worker' });
      expect(result).toMatchObject({ kind: 'completed', sessionId: 'gateway-session' });
      if (result.kind !== 'completed') throw new Error('expected completion');
      const capture = (result.outcome as { capture: Record<string, unknown> }).capture;
      expect(capture).toMatchObject({
        base: `https://factory.example${endpoint}`,
        token: 'runner-token',
        configDir: '/tmp/claude-config',
      });
      expect(capture).not.toHaveProperty('apiKey');
      expect(capture).not.toHaveProperty('oauth');
      const args = capture.args as string[];
      expect(args).toEqual(
        expect.arrayContaining(['--permission-mode', 'auto', '--output-format', 'stream-json']),
      );
      expect(args.includes('--model')).toBe(provider === 'glm');
      if (provider === 'glm') expect(args[args.indexOf('--model') + 1]).toBe('glm-4.6');
    }
  });

  it('keeps read-only plan mode for review and qa turns and sticky resume for workers', async () => {
    const path = await fakeClaude(root, ADAPTIVE);
    const driver = new GatewayClaudeDriver({
      provider: 'kimi',
      gatewayBaseUrl: 'http://127.0.0.1:4000',
      runnerToken: 't',
      executable: path,
    });
    for (const [role, prompt] of [
      ['reviewer', 'Review'],
      ['qa', QA_PROMPT],
    ] as const) {
      const result = await driver.executeTurn({ cwd, prompt, role });
      if (result.kind !== 'completed') throw new Error('expected completion');
      const args = (result.outcome as { capture: { args: string[] } }).capture.args;
      expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
      expect(args).toContain('--no-session-persistence');
    }
    const resumed = await driver.executeTurn({
      cwd,
      prompt: 'Rework',
      role: 'worker',
      resumeSessionId: 'prior-session',
    });
    if (resumed.kind !== 'completed') throw new Error('expected completion');
    const args = (resumed.outcome as { capture: { args: string[] } }).capture.args;
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto');
    expect(args[args.indexOf('--resume') + 1]).toBe('prior-session');
    expect(args).not.toContain('--no-session-persistence');
  });

  it('is only detected once a coordinator origin and runner token exist', async () => {
    const path = await fakeClaude(root, ADAPTIVE);
    expect(await new GatewayClaudeDriver({ provider: 'glm' }).detect()).toBeNull();
    expect(
      await new GatewayClaudeDriver({
        provider: 'glm',
        gatewayBaseUrl: 'https://factory.example',
        executable: path,
      }).detect(),
    ).toBeNull();
    expect(
      await new GatewayClaudeDriver({
        provider: 'glm',
        runnerToken: 't',
        executable: path,
      }).detect(),
    ).toBeNull();
    expect(
      await new GatewayClaudeDriver({
        provider: 'glm',
        gatewayBaseUrl: 'https://factory.example',
        runnerToken: 't',
        executable: path,
      }).detect(),
    ).toBe(path);
    expect(
      await new GatewayClaudeDriver({
        provider: 'glm',
        gatewayBaseUrl: 'https://factory.example',
        runnerToken: () => Promise.resolve('t'),
        executable: path,
      }).detect(),
    ).toBe(path);
  });

  it('supports a rotating async token reader and fails closed without a token', async () => {
    const path = await fakeClaude(root, ADAPTIVE);
    const reader = vi.fn<() => Promise<string | null>>().mockResolvedValue('rotated-token');
    const driver = new GatewayClaudeDriver({
      provider: 'glm',
      gatewayBaseUrl: 'http://127.0.0.1:4000',
      runnerToken: reader,
      executable: path,
    });
    const result = await driver.executeTurn({ cwd, prompt: 'Work', role: 'worker' });
    if (result.kind !== 'completed') throw new Error('expected completion');
    expect((result.outcome as { capture: { token: string } }).capture.token).toBe('rotated-token');
    expect(reader).toHaveBeenCalledTimes(1);
    reader.mockResolvedValue(null);
    await expect(driver.executeTurn({ cwd, prompt: 'Work again', role: 'worker' })).rejects.toThrow(
      /runner token is unavailable/,
    );
  });

  it('classifies a gateway 429 as paused_limit with the resetsAt the gateway reported', async () => {
    const resetsAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_000).toISOString();
    const path = await fakeClaude(
      root,
      `emit({ type: 'result', session_id: 'quota-session', is_error: true, result: ${JSON.stringify(
        `API Error: 429 {"error":{"type":"rate_limit_error","message":"all keys cooling down"},"resetsAt":"${resetsAt}"}`,
      )} });`,
    );
    const driver = new GatewayClaudeDriver({
      provider: 'kimi',
      gatewayBaseUrl: 'https://factory.example',
      runnerToken: 't',
      executable: path,
    });
    await expect(
      driver.executeTurn({ cwd, prompt: 'Work', role: 'worker' }),
    ).resolves.toMatchObject({
      kind: 'quota',
      sessionId: 'quota-session',
      quota: { provider: 'kimi', state: 'paused_limit', resetsAt },
    });
    expect(
      driver.classifyQuotaError('HTTP 429 too many requests', new Date('2026-03-15T10:00:00Z')),
    ).toMatchObject({
      provider: 'kimi',
      state: 'paused_limit',
    });
  });

  it('validates the coordinator origin and refuses upstream credentials in envOverrides', async () => {
    expect(coordinatorOrigin('https://factory.example')).toBe('https://factory.example');
    expect(coordinatorOrigin('http://127.0.0.1:4000/')).toBe('http://127.0.0.1:4000');
    expect(coordinatorOrigin('https://user:pw@factory.example')).toBeNull();
    expect(coordinatorOrigin('https://factory.example/v1?x=1')).toBeNull();
    expect(coordinatorOrigin('ftp://factory.example')).toBeNull();
    expect(
      () => new GatewayClaudeDriver({ provider: 'glm', gatewayBaseUrl: 'http://10.0.0.1:4000' }),
    ).toThrow(/gateway base url is invalid/);
    expect(() => new GatewayClaudeDriver({ provider: 'groq' as 'glm' })).toThrow(/glm or kimi/);
    const path = await fakeClaude(root, ADAPTIVE);
    await expect(
      new ClaudeCodeDriver({
        executable: path,
        envOverrides: () => ({ ANTHROPIC_API_KEY: 'x' }),
      }).executeTurn({
        cwd,
        prompt: 'Work',
        role: 'worker',
      }),
    ).rejects.toThrow(/must not carry an upstream credential/);
    // The default Claude driver is untouched by the options plumbing.
    expect(new ClaudeCodeDriver().id).toBe('claude-code');
  });

  it('registers the three new providers unconfigured so they never advertise a slot by default', async () => {
    const drivers = createProviderDrivers();
    expect(Object.keys(drivers)).toEqual([
      'claude-code',
      'codex',
      'bb',
      'claudexor',
      'glm',
      'kimi',
    ]);
    expect(await drivers.claudexor.detect()).toBeNull();
    expect(await drivers.glm.detect()).toBeNull();
    expect(await drivers.kimi.detect()).toBeNull();
    const configured = createProviderDrivers({
      claudexor: { daemonUrl: 'http://127.0.0.1:47321', harness: 'agy' },
      glm: { gatewayBaseUrl: 'https://factory.example', runnerToken: 't' },
    });
    expect(configured.claudexor.id).toBe('claudexor');
    expect(configured.glm.id).toBe('glm');
  });
});

describe('ClaudexorManager: pinned runtime, private config dir, removal, quota sync', () => {
  let root: string;
  let daemon: FakeDaemon;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'claudexor-manager-')));
    daemon = await fakeClaudexord();
  });

  afterEach(async () => {
    await daemon.close();
    rmSync(root, { recursive: true, force: true });
  });

  const PIN = (sha256: string) => ({ version: '6.7.0', buildSha: 'a'.repeat(40), sha256 });

  it('verifies the pinned bundle SHA-256 and refuses mismatches, symlinks, and malformed pins', () => {
    const bundle = join(root, 'claudexord.bundle.cjs');
    writeFileSync(bundle, '// pinned bundle\n');
    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex');
    const link = join(root, 'linked.bundle.cjs');
    symlinkSync(bundle, link);
    expect(sha256File(bundle)).toBe(sha256);
    const spawnHost = (pin: unknown, bundlePath = bundle) =>
      new ClaudexorManager({
        hosts: [
          {
            hostId: 'central',
            mode: 'spawn',
            configDir: join(root, 'cfg'),
            runtime: { pin: pin as never, bundlePath },
          },
        ],
      });
    expect(spawnHost(PIN(sha256)).installRuntime()).toEqual({
      bundlePath: bundle,
      bundleSha256: sha256,
    });
    const rejected = (run: () => unknown): PostboxError => {
      try {
        run();
      } catch (err) {
        return err as PostboxError;
      }
      throw new Error('expected rejection');
    };
    expect(rejected(() => spawnHost(PIN('f'.repeat(64))).installRuntime()).message).toMatch(
      /verification failed/,
    );
    expect(rejected(() => spawnHost(PIN(sha256), link).installRuntime()).message).toMatch(
      /regular file/,
    );
    expect(
      rejected(() =>
        spawnHost({ version: 'not-semver', buildSha: 'a'.repeat(40), sha256 }).installRuntime(),
      ).message,
    ).toMatch(/pin is malformed/);
    expect(
      rejected(() =>
        spawnHost({ version: '6.7.0', buildSha: 'a'.repeat(40), sha256: 'zz' }).installRuntime(),
      ).code,
    ).toBe('EXTERNAL_UNAVAILABLE');
    // The bundle itself is never modified or relocated by verification.
    expect(readFileSync(bundle, 'utf8')).toBe('// pinned bundle\n');
  });

  it('keeps CLAUDEXOR_CONFIG_DIR private (0700), canonical, and rejects symlinks', () => {
    const fresh = ensurePrivateDir(join(root, 'fresh'));
    expect(fresh).toBe(join(root, 'fresh'));
    expect(lstatSync(fresh).mode & 0o777).toBe(0o700);
    const loose = join(root, 'loose');
    mkdirSync(loose, { mode: 0o755 });
    chmodSync(loose, 0o755);
    ensurePrivateDir(loose);
    expect(lstatSync(loose).mode & 0o777).toBe(0o700);
    const link = join(root, 'link');
    symlinkSync(fresh, link);
    try {
      ensurePrivateDir(link);
      throw new Error('expected rejection');
    } catch (err) {
      expect((err as PostboxError).message).toMatch(/canonical private directory/);
    }
    expect(() => ensurePrivateDir('relative/path')).toThrow(/absolute/);
  });

  it('refuses partial deletion when Claudexor cleanup fails and removes the row only on success', async () => {
    let removeCode = 0;
    const cli: ClaudexorCli = {
      exec: async (args) => ({
        code: args[1] === 'remove' ? removeCode : 0,
        stdout: '',
        stderr: '',
      }),
      login: (_args, _ctx, onLine) => {
        onLine('device code: ABCD-1234');
        return { send: async () => {}, kill: async () => {}, exited: Promise.resolve(0) };
      },
    };
    const attach: ClaudexorHostConfig = {
      hostId: 'central',
      mode: 'attach',
      baseUrl: daemon.url,
      cli,
    };
    const database = new Database(':memory:');
    database.exec(SCHEMA_SQL);
    const service = new ClaudexorManager({ hosts: [attach], probeIntervalMs: 10, database });
    await service.startLoginJob(LOGIN);
    await waitUntil(() => service.listAccounts().length === 1);
    const accountId = service.listAccounts()[0]!.accountId;
    // A second manager over the same rows but without a CLI must also fail closed.
    const withoutCli = new ClaudexorManager({
      hosts: [{ hostId: 'central', mode: 'attach', baseUrl: daemon.url }],
      probeIntervalMs: 10,
      database,
    });
    const noCli = await withoutCli.removeAccount(accountId).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(errorCode(noCli)).toBe('EXTERNAL_UNAVAILABLE');
    expect((noCli as PostboxError).message).toMatch(/refusing partial deletion/);
    removeCode = 1;
    const failure = await service.removeAccount(accountId).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(errorCode(failure)).toBe('EXTERNAL_UNAVAILABLE');
    expect((failure as PostboxError).message).toMatch(/refused profile removal/);
    expect(service.listAccounts()).toHaveLength(1);
    removeCode = 0;
    await service.removeAccount(accountId);
    expect(service.listAccounts()).toEqual([]);
    database.close();
  });

  it('synchronizes quota state and resetsAt from account-pools and quota into managed_oauth_accounts', async () => {
    const resetsAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 7_200_000).toISOString();
    const cli: ClaudexorCli = {
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      login: (_args, _ctx, onLine) => {
        onLine('device code: ABCD-1234');
        return { send: async () => {}, kill: async () => {}, exited: Promise.resolve(0) };
      },
    };
    const service = new ClaudexorManager({
      hosts: [{ hostId: 'central', mode: 'attach', baseUrl: daemon.url, cli }],
      probeIntervalMs: 10,
    });
    await service.startLoginJob(LOGIN);
    await waitUntil(() => service.listAccounts().length === 1);
    expect(service.listAccounts()[0]).toMatchObject({ quotaState: 'unknown', resetsAt: null });
    daemon.pools = [
      {
        harness: 'claude',
        profileId: 'alice-1',
        state: 'paused_limit',
        resets_at: resetsAt,
        enabled: true,
      },
    ];
    expect(await service.getAccountPools()).toEqual([
      {
        harness: 'claude',
        profileId: 'alice-1',
        state: 'paused_limit',
        resetsAt: resetsAt,
        enabled: true,
      },
    ]);
    expect(service.listAccounts()[0]).toMatchObject({
      quotaState: 'paused_limit',
      resetsAt: resetsAt,
    });
    expect(service.poolHealth()).toEqual([
      {
        harness: 'claude',
        enabledAccounts: 1,
        pausedLimitAccounts: 1,
        earliestResetsAt: resetsAt,
      },
    ]);
    daemon.quota = [{ harness: 'claude', profileId: 'alice-1', state: 'ok', enabled: true }];
    const snapshot = await service.getQuota();
    expect(snapshot.hostId).toBe('central');
    expect(service.listAccounts()[0]).toMatchObject({ quotaState: 'ok', resetsAt: null });
    expect(daemon.requests.map((r) => r.url)).toEqual(
      expect.arrayContaining(['/v2/handshake', '/v2/account-pools', '/v2/quota']),
    );
  });
});

// ---------------------------------------------------------------------------
// Portal credential routes (FR-007)
// ---------------------------------------------------------------------------

const PORTAL_SESSIONS: Record<string, PortalSession> = {
  alice: {
    sessionId: 's1',
    githubUserId: '101',
    githubLogin: 'alice',
    role: 'contributor',
    csrfToken: 'a',
  },
  bob: {
    sessionId: 's2',
    githubUserId: '202',
    githubLogin: 'bob',
    role: 'contributor',
    csrfToken: 'b',
  },
  op: { sessionId: 's3', githubUserId: '1', githubLogin: 'op', role: 'operator', csrfToken: 'o' },
};
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PORTAL_GUARD: PortalSessionGuard = {
  async authenticate(request: PortalRequestAuth): Promise<PortalSession> {
    const raw = request.headers['x-session'];
    const who = typeof raw === 'string' ? PORTAL_SESSIONS[raw] : undefined;
    if (!who) throw new PostboxError('UNAUTHENTICATED', 'sign in required');
    if (MUTATING.has(request.method.toUpperCase()) && request.headers['x-csrf'] !== who.csrfToken)
      throw new PostboxError('FORBIDDEN', 'csrf token mismatch');
    return who;
  },
};

describe('Portal credential routes (FR-007)', () => {
  let root: string;
  let database: InstanceType<typeof Database>;
  let keyVault: KeyVaultService;
  let app: FastifyInstance;
  const probe = vi.fn<typeof fetch>();

  async function start(options: { probeOnAdd?: boolean } = {}): Promise<void> {
    app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof PostboxError)
        return reply
          .status(httpStatusForCode[error.code])
          .send({ code: error.code, message: error.message });
      const status = (error as { statusCode?: number }).statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500)
        return reply.status(status).send({ code: 'BAD_REQUEST', message: 'invalid request' });
      return reply.status(500).send({ code: 'INTERNAL', message: 'internal error' });
    });
    registerCredentialPortalRoutes(app, {
      sessionGuard: PORTAL_GUARD,
      keyVault,
      ...(options.probeOnAdd === undefined ? {} : { probeOnAdd: options.probeOnAdd }),
    });
    await app.ready();
  }

  const call = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    as?: string,
    payload?: unknown,
    csrf?: string,
  ): Promise<Awaited<ReturnType<FastifyInstance['inject']>>> => {
    const options: InjectOptions = {
      method,
      url,
      headers: as ? { 'x-session': as, 'x-csrf': csrf ?? PORTAL_SESSIONS[as]!.csrfToken! } : {},
    };
    if (payload !== undefined) options.payload = payload as InjectOptions['payload'];
    return app.inject(options);
  };
  const addKey = (as: string, provider: 'glm' | 'kimi' = 'glm') =>
    call('POST', '/v1/portal/keys', as, {
      provider,
      apiKey: `sk-${provider}-${as}-7f3a9c2e1b8d4e6f`,
    });

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'portal-routes-')));
    database = new Database(':memory:');
    database.exec(SCHEMA_SQL);
    probe.mockReset();
    probe.mockResolvedValue(new Response('{}', { status: 200 }));
    keyVault = new KeyVaultService({
      vaultKeyPath: join(root, 'vault.key'),
      database,
      clock: new FakeClock(new Date('2026-03-15T10:00:00.000Z')),
      fetch: probe,
      upstreamOverrides: {
        glm: 'http://127.0.0.1:9/anthropic',
        kimi: 'http://127.0.0.1:9/anthropic',
      },
      allowLoopbackHttp: true,
      initializeKeyFile: true,
    });
    await start();
  });

  afterEach(async () => {
    await app.close();
    database.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('gates every route on the session guard and CSRF, with no-store headers on errors and malformed bodies', async () => {
    const anonymous = await call('GET', '/v1/portal/keys');
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers['cache-control']).toBe('no-store');
    expect(anonymous.headers['referrer-policy']).toBe('no-referrer');
    expect(
      (await call('POST', '/v1/portal/keys', 'alice', { provider: 'glm', apiKey: 'sk-x' }, 'wrong'))
        .statusCode,
    ).toBe(403);
    const malformed = await app.inject({
      method: 'POST',
      url: '/v1/portal/keys',
      headers: { 'x-session': 'alice', 'x-csrf': 'a', 'content-type': 'application/json' },
      payload: '{bad json',
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.headers['cache-control']).toBe('no-store');
    expect(malformed.body).not.toContain('bad json');
  });

  it('validates the upstream on submission by default and stores nothing the vendor rejects', async () => {
    const stored = await addKey('alice');
    expect(stored.statusCode).toBe(201);
    expect(JSON.stringify(stored.json())).not.toContain('sk-glm-alice');
    expect(probe).toHaveBeenCalledTimes(1);
    expect(String(probe.mock.calls[0]?.[0])).toMatch(/\/v1\/messages$/);
    expect(keyVault.list()).toHaveLength(1);

    probe.mockResolvedValue(new Response('{"error":"invalid"}', { status: 401 }));
    const rejected = await addKey('bob');
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({ code: 'BAD_REQUEST' });
    expect(rejected.body).not.toContain('sk-glm-bob');

    probe.mockResolvedValue(new Response('{}', { status: 503 }));
    const unavailable = await addKey('bob');
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.body).toContain('HTTP 503');
    expect(keyVault.list({ ownerGithubUserId: '202' })).toEqual([]);

    await app.close();
    await start({ probeOnAdd: false });
    probe.mockClear();
    expect((await addKey('bob')).statusCode).toBe(201);
    expect(probe).not.toHaveBeenCalled();
  });

  it('lets operators change only the status of another contributor\u2019s key, never its caps or label', async () => {
    const { keyId } = (await addKey('alice')).json();
    expect(keyVault.getMetadata(keyId)).toMatchObject({
      dailyBudgetUsd: null,
      rpmCap: null,
      label: '',
    });
    const before = keyVault.getMetadata(keyId);
    for (const patch of [
      { dailyBudgetUsd: null },
      { rpmCap: 30 },
      { label: 'hijacked' },
      { status: 'disabled', dailyBudgetUsd: 5 },
    ]) {
      const refused = await call('PATCH', `/v1/portal/keys/${keyId}`, 'op', patch);
      expect(refused.statusCode, JSON.stringify(patch)).toBe(403);
      expect(keyVault.getMetadata(keyId)).toEqual(before);
    }
    expect(
      (await call('PATCH', `/v1/portal/keys/${keyId}`, 'op', { status: 'disabled' })).statusCode,
    ).toBe(200);
    expect(keyVault.getMetadata(keyId)).toMatchObject({
      status: 'disabled',
      dailyBudgetUsd: null,
      label: '',
    });
    expect(
      (await call('PATCH', `/v1/portal/keys/${keyId}`, 'op', { status: 'active' })).statusCode,
    ).toBe(200);
    // The owner keeps full control over their own caps and label.
    const owned = await call('PATCH', `/v1/portal/keys/${keyId}`, 'alice', {
      label: 'laptop',
      dailyBudgetUsd: 5,
      rpmCap: 30,
    });
    expect(owned.statusCode).toBe(200);
    expect(owned.json()).toMatchObject({ label: 'laptop', dailyBudgetUsd: 5, rpmCap: 30 });
    // An operator editing a key they own themselves is an owner.
    const own = (await addKey('op')).json();
    const capped = await call('PATCH', `/v1/portal/keys/${own.keyId}`, 'op', { dailyBudgetUsd: 2 });
    expect(capped.statusCode).toBe(200);
    expect(keyVault.getMetadata(own.keyId).dailyBudgetUsd).toBe(2);
  });

  it('isolates contributors, gives operators aggregate health, and maps unknown ids to 404', async () => {
    const aliceKey = (await addKey('alice')).json();
    const bobKey = (await addKey('bob', 'kimi')).json();
    const alice = await call('GET', '/v1/portal/keys', 'alice');
    expect(alice.json().keys.map((k: { keyId: string }) => k.keyId)).toEqual([aliceKey.keyId]);
    expect(alice.json()).not.toHaveProperty('poolHealth');
    const operator = await call('GET', '/v1/portal/keys', 'op');
    expect(operator.json().keys).toHaveLength(2);
    expect(operator.json().poolHealth.map((h: { provider: string }) => h.provider)).toEqual([
      'glm',
      'kimi',
      'anthropic',
      'openai',
    ]);
    expect(operator.body).not.toContain('sk-glm');
    expect(operator.body).not.toContain('sk-kimi');
    expect(
      (await call('PATCH', `/v1/portal/keys/${aliceKey.keyId}`, 'bob', { status: 'disabled' }))
        .statusCode,
    ).toBe(403);
    expect((await call('DELETE', `/v1/portal/keys/${aliceKey.keyId}`, 'bob')).statusCode).toBe(403);
    expect((await call('PATCH', '/v1/portal/keys/nope', 'alice', { label: 'x' })).statusCode).toBe(
      404,
    );
    expect((await call('DELETE', `/v1/portal/keys/${aliceKey.keyId}`, 'alice')).statusCode).toBe(
      204,
    );
    expect(keyVault.list().map((k) => k.keyId)).toEqual([bobKey.keyId]);
  });

  it('refuses smuggled or invalid bodies without ever echoing the key', async () => {
    const smuggled = await call('POST', '/v1/portal/keys', 'alice', {
      provider: 'glm',
      apiKey: 'sk-glm-alice',
      iv: 'pwn',
      ciphertext: 'pwn',
    });
    expect(smuggled.statusCode).toBe(400);
    expect(smuggled.body).not.toContain('sk-glm-alice');
    const whitespace = await call('POST', '/v1/portal/keys', 'alice', {
      provider: 'glm',
      apiKey: 'has space',
    });
    expect(whitespace.statusCode).toBe(400);
    expect(whitespace.body).not.toContain('has space');
    expect(keyVault.list()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Portal OAuth account routes through buildApp (FR-007): the login job
// lifecycle, per-contributor isolation and operator control, end to end.
// ---------------------------------------------------------------------------

/** One issued operator credential: the shared profile needs a valid registry to boot. */
function sharedRegistry(): SharedConfiguration {
  return {
    collaborationId: 'c1',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    credentials: [
      {
        id: 'operator',
        audience: 'shared-v1',
        tokenHash: createHash('sha256').update('operator-token').digest('hex'),
        userId: 'u1',
        poolId: null,
        scopeIds: [],
        permissions: ['operator', 'audit'],
        repositories: [{ installationId: '1', repositoryId: '2' }],
        roles: [],
        capabilities: [],
        workspaces: [{ id: 'w', repositoryId: '2', isolation: 'isolated' }],
        maxConcurrent: 2,
        expiresAt: '2099-04-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    verifyRepository: async (identity) => identity,
  };
}

/**
 * An in-memory Claudexor CLI: profile commands succeed (or refuse on cue), and
 * a login prints its display line, waits for the callback, then exits 0.
 */
function fakeCli() {
  const calls: string[] = [];
  const refusal = { remove: false, toggle: false };
  const cli: ClaudexorCli = {
    async exec(args) {
      calls.push(args.join(' '));
      const operation = args[1];
      if (refusal.remove && operation === 'remove')
        return { code: 1, stdout: '', stderr: 'daemon unavailable' };
      if (refusal.toggle && (operation === 'enable' || operation === 'disable'))
        return { code: 1, stdout: '', stderr: 'profile busy' };
      return { code: 0, stdout: '', stderr: '' };
    },
    login(args, _context, onLine) {
      calls.push(args.join(' '));
      let exit!: (code: number | null) => void;
      let alive = true;
      const exited = new Promise<number | null>((resolve) => (exit = resolve));
      setTimeout(() => {
        if (alive) onLine('Open https://device.example/activate and enter code ABCD-1234');
      }, 0);
      return {
        async send(input) {
          calls.push(`callback ${input}`);
          exit(0);
        },
        async kill() {
          alive = false;
          exit(null);
        },
        exited,
      };
    },
  };
  return {
    cli,
    calls,
    refuse: {
      remove: (value = true) => (refusal.remove = value),
      toggle: (value = true) => (refusal.toggle = value),
    },
  };
}

describe('Portal OAuth account routes through buildApp (FR-007)', () => {
  let daemon: Awaited<ReturnType<typeof fakeClaudexord>>;
  let cli: ReturnType<typeof fakeCli>;
  let claudexor: ClaudexorManager;
  let app: FastifyInstance;

  const call = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    as?: string,
    payload?: unknown,
    csrf?: string,
  ): Promise<Awaited<ReturnType<FastifyInstance['inject']>>> => {
    const options: InjectOptions = {
      method,
      url,
      headers: as ? { 'x-session': as, 'x-csrf': csrf ?? PORTAL_SESSIONS[as]!.csrfToken! } : {},
    };
    if (payload !== undefined) options.payload = payload as InjectOptions['payload'];
    return app.inject(options);
  };
  const login = (as: string) =>
    call('POST', '/v1/portal/accounts/login', as, { harness: 'claude', profileId: `${as}-1` });

  beforeEach(async () => {
    daemon = await fakeClaudexord();
    cli = fakeCli();
    claudexor = new ClaudexorManager({
      hosts: [{ hostId: 'central', mode: 'attach', baseUrl: daemon.url, cli: cli.cli }],
      probeTimeoutMs: 2_000,
      probeIntervalMs: 25,
      killGraceMs: 150,
      loginJobTtlMs: 10_000,
      rollbackTimeoutMs: 1_200,
    });
    app = buildApp(
      buildServices(
        loadConfig({ AUTH_MODE: 'local', POSTBOX_LISTENER_PROFILE: 'shared' }, sharedRegistry()),
        new MemoryStore(),
        new FakeClock(new Date('2026-03-15T10:00:00.000Z')),
      ),
      { credentialPlane: { claudexor, sessionGuard: PORTAL_GUARD } },
    );
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await claudexor.stopAll();
    await daemon.close();
  });

  it('runs a login job end to end and never surfaces the callback or any token', async () => {
    // Anonymous is 401 (no-store); a mutation without CSRF is 403 and starts nothing.
    const anonymous = await call('GET', '/v1/portal/accounts');
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers['cache-control']).toBe('no-store');
    expect(
      (
        await call(
          'POST',
          '/v1/portal/accounts/login',
          'alice',
          { harness: 'claude', profileId: 'alice-1' },
          'wrong',
        )
      ).statusCode,
    ).toBe(403);
    expect(cli.calls).toEqual([]);

    // The auth URL and device code come back with the job; the owner is recorded.
    const started = await login('alice');
    expect(started.statusCode).toBe(201);
    const job = started.json();
    expect(job).toMatchObject({
      hostId: 'central',
      harness: 'claude',
      profileId: 'alice-1',
      ownerGithubUserId: '101',
      status: 'awaiting_user',
      authUrl: 'https://device.example/activate',
      userCode: 'ABCD-1234',
      expectsCallbackPaste: false,
      errorMessage: null,
    });
    expect(started.headers['cache-control']).toBe('no-store');
    expect(started.headers['referrer-policy']).toBe('no-referrer');

    // Polling the job: the owner and operators yes, another contributor 403, unknown 404.
    expect((await call('GET', `/v1/portal/accounts/login/${job.jobId}`, 'alice')).statusCode).toBe(
      200,
    );
    expect((await call('GET', `/v1/portal/accounts/login/${job.jobId}`, 'op')).statusCode).toBe(
      200,
    );
    expect((await call('GET', `/v1/portal/accounts/login/${job.jobId}`, 'bob')).statusCode).toBe(
      403,
    );
    expect((await call('GET', '/v1/portal/accounts/login/nope', 'alice')).statusCode).toBe(404);

    // The callback: another contributor is refused and the CLI never receives it.
    expect(
      (await call('POST', `/v1/portal/accounts/login/${job.jobId}/callback`, 'bob', { code: 'x' }))
        .statusCode,
    ).toBe(403);
    expect(cli.calls.some((entry) => entry.startsWith('callback'))).toBe(false);
    const submitted = await call(
      'POST',
      `/v1/portal/accounts/login/${job.jobId}/callback`,
      'alice',
      {
        callbackUrl: 'http://127.0.0.1:54545/callback?code=oauth-code-value&state=s1',
      },
    );
    expect(submitted.statusCode).toBe(200);
    // The accepted write moves the job out of `awaiting_user`; a CLI that exits
    // at once may already have completed it before the response is snapshotted.
    expect(['verifying', 'completed']).toContain(submitted.json().status);
    await waitUntil(() => claudexor.getLoginJob(job.jobId).status === 'completed');
    const done = (await call('GET', `/v1/portal/accounts/login/${job.jobId}`, 'alice')).json();
    expect(done.status).toBe('completed');
    // The callback (and its code) reached the CLI and nothing else: not the job.
    expect(JSON.stringify(done)).not.toContain('oauth-code-value');
    expect(cli.calls).toEqual([
      'profiles add claude alice-1',
      'profiles login claude alice-1',
      'callback http://127.0.0.1:54545/callback?code=oauth-code-value&state=s1',
    ]);

    // Accounts: the owner sees hers, another contributor none, operators all + pool health.
    const mine = (await call('GET', '/v1/portal/accounts', 'alice')).json();
    expect(mine.accounts).toEqual([
      expect.objectContaining({
        hostId: 'central',
        harness: 'claude',
        profileId: 'alice-1',
        enabled: true,
        quotaState: 'unknown',
        resetsAt: null,
        ownerGithubLogin: 'alice',
      }),
    ]);
    expect(mine).not.toHaveProperty('poolHealth');
    expect((await call('GET', '/v1/portal/accounts', 'bob')).json().accounts).toEqual([]);
    const all = (await call('GET', '/v1/portal/accounts', 'op')).json();
    expect(all.accounts).toHaveLength(1);
    expect(all.poolHealth).toEqual([
      expect.objectContaining({ harness: 'claude', enabledAccounts: 1 }),
    ]);
    expect(JSON.stringify(all)).not.toContain('oauth-code');
  });

  it('cancels a stuck login from the portal, rolls the half-onboarded profile back, and frees it', async () => {
    const job = (await login('alice')).json();
    expect(
      (await call('POST', `/v1/portal/accounts/login/${job.jobId}/cancel`, 'bob')).statusCode,
    ).toBe(403);
    const cancelled = await call('POST', `/v1/portal/accounts/login/${job.jobId}/cancel`, 'op');
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ jobId: job.jobId, status: 'cancelled' });
    // Idempotent for the owner too, and a late callback is a conflict, never a revival.
    expect(
      (await call('POST', `/v1/portal/accounts/login/${job.jobId}/cancel`, 'alice')).json().status,
    ).toBe('cancelled');
    expect(
      (
        await call('POST', `/v1/portal/accounts/login/${job.jobId}/callback`, 'alice', {
          code: 'late',
        })
      ).statusCode,
    ).toBe(409);
    expect(cli.calls.some((entry) => entry.startsWith('callback'))).toBe(false);
    // The profile this job added is removed again and no account row remains.
    await waitUntil(() => cli.calls.includes('profiles remove claude alice-1'));
    expect(claudexor.listAccounts()).toEqual([]);
    // Once the rollback completes the profile is free: the same login can restart.
    let again: Awaited<ReturnType<typeof login>> | undefined;
    for (let attempt = 0; attempt < 100 && again?.statusCode !== 201; attempt++) {
      again = await login('alice');
      if (again.statusCode !== 201) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(again!.statusCode).toBe(201);
    expect(again!.json()).toMatchObject({ status: 'awaiting_user', profileId: 'alice-1' });
    await claudexor.cancelLoginJob(again!.json().jobId);
  });

  it('lets the owner or an operator toggle an account, and fails closed when Claudexor will not apply a change', async () => {
    const job = (await login('alice')).json();
    await call('POST', `/v1/portal/accounts/login/${job.jobId}/callback`, 'alice', {
      code: 'oauth-code-value',
    });
    await waitUntil(() => claudexor.getLoginJob(job.jobId).status === 'completed');
    const [account] = claudexor.listAccounts();
    const accountId = account!.accountId;

    // Another contributor may neither toggle nor delete it; an unknown id is 404.
    expect(
      (await call('PATCH', `/v1/portal/accounts/${accountId}`, 'bob', { enabled: false }))
        .statusCode,
    ).toBe(403);
    expect((await call('DELETE', `/v1/portal/accounts/${accountId}`, 'bob')).statusCode).toBe(403);
    expect(
      (await call('PATCH', '/v1/portal/accounts/nope', 'alice', { enabled: false })).statusCode,
    ).toBe(404);
    expect(
      (await call('PATCH', `/v1/portal/accounts/${accountId}`, 'alice', { enabled: 'nope' }))
        .statusCode,
    ).toBe(400);
    expect(cli.calls.filter((entry) => entry.startsWith('profiles enable'))).toEqual([]);

    // The owner disables it, an operator re-enables it: the daemon pool changes first.
    const disabled = await call('PATCH', `/v1/portal/accounts/${accountId}`, 'alice', {
      enabled: false,
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toMatchObject({ accountId, profileId: 'alice-1', enabled: false });
    expect(cli.calls).toContain('profiles disable claude alice-1');
    const enabled = await call('PATCH', `/v1/portal/accounts/${accountId}`, 'op', {
      enabled: true,
    });
    expect(enabled.json()).toMatchObject({ accountId, enabled: true });
    expect(cli.calls).toContain('profiles enable claude alice-1');

    // A change Claudexor refuses fails closed: 503, and the row keeps its real state.
    cli.refuse.toggle();
    const refusedToggle = await call('PATCH', `/v1/portal/accounts/${accountId}`, 'alice', {
      enabled: false,
    });
    expect(refusedToggle.statusCode).toBe(503);
    expect(refusedToggle.json()).toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
    expect(claudexor.getAccount(accountId)!.enabled).toBe(true);

    // Removal Claudexor refuses is never partial: the account row stays.
    cli.refuse.remove();
    const refusedRemoval = await call('DELETE', `/v1/portal/accounts/${accountId}`, 'alice');
    expect(refusedRemoval.statusCode).toBe(503);
    expect(refusedRemoval.json()).toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
    expect(claudexor.listAccounts()).toHaveLength(1);
    expect((await call('GET', '/v1/portal/accounts', 'alice')).json().accounts).toHaveLength(1);

    // Once Claudexor accepts the removal, the account is gone for everyone.
    cli.refuse.remove(false);
    const removed = await call('DELETE', `/v1/portal/accounts/${accountId}`, 'op');
    expect(removed.statusCode).toBe(204);
    expect(removed.headers['cache-control']).toBe('no-store');
    expect(cli.calls.filter((entry) => entry.startsWith('profiles remove'))).toEqual([
      'profiles remove claude alice-1',
      'profiles remove claude alice-1',
    ]);
    expect(claudexor.listAccounts()).toEqual([]);
    // Pool health is derived from the accounts that exist, so it empties with them.
    expect((await call('GET', '/v1/portal/accounts', 'op')).json()).toEqual({
      accounts: [],
      poolHealth: [],
    });
    expect(
      (await call('PATCH', `/v1/portal/accounts/${accountId}`, 'alice', { enabled: true }))
        .statusCode,
    ).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// >>> provider-drivers: review regressions for cancellation, quota, targeting,
// envelope validation and long snapshots.
// ---------------------------------------------------------------------------

/** An ISO reset time in the future (a real exhausted window resets later, never in the past). */
function futureReset(hoursAhead: number): string {
  return new Date(Math.ceil(Date.now() / 1000) * 1000 + hoursAhead * 3_600_000).toISOString();
}

/**
 * The slot lease transition rules of `WorktreeSlotPool.recordProviderProcess`
 * (src/adapters/worktree-slots.ts: `pid === 'starting' ? providerProcessActive(lease)
 * : lease.providerPid !== 'starting'` throws STALE_WORKTREE_SLOT): `starting` is
 * recorded only on a process-free lease and cleared only from `starting`, so
 * each may happen exactly once per turn.
 */
function leaseTracker() {
  let providerPid: 'starting' | number | undefined;
  const calls: Array<'starting' | number | undefined> = [];
  const recordProcess = (pid: 'starting' | number | undefined) => {
    if (pid === 'starting' ? providerPid !== undefined : providerPid !== 'starting')
      throw new GitGuardError(
        'STALE_WORKTREE_SLOT',
        'Unsafe provider launch for this worktree lease',
      );
    providerPid = pid;
    calls.push(pid);
  };
  return { recordProcess, calls, active: () => providerPid !== undefined };
}

describe('ClaudexorDriver review regressions', () => {
  let daemon: FakeDaemon;
  let cwd: string;
  let root: string;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'claudexor-driver-')));
    cwd = join(root, 'worktree');
    mkdirSync(cwd);
    daemon = await fakeClaudexord();
  });

  afterEach(async () => {
    await daemon.close();
    rmSync(root, { recursive: true, force: true });
  });

  const driver = (options: Record<string, unknown> = {}) =>
    new ClaudexorDriver({
      daemonUrl: daemon.url,
      pollIntervalMs: 10,
      harness: 'claude',
      ...options,
    });
  const turn = (role: ProviderTurnRole, extra: Record<string, unknown> = {}) =>
    ({ cwd, prompt: 'do it', role, ...extra }) as never;
  const pollCount = () =>
    daemon.requests.filter((r) => r.method === 'GET' && /^\/v2\/runs\/[^/]+$/.test(r.url)).length;
  const cancels = () => daemon.requests.filter((r) => /\/control$/.test(r.url));

  it('does not dispatch a turn when the runner cancels while the thread is being created', async () => {
    let release!: () => void;
    daemon.gates = { threads: new Promise<void>((resolve) => (release = resolve)) };
    const controller = new AbortController();
    const lease = leaseTracker();
    const pending = driver().executeTurn(
      turn('worker', { signal: controller.signal, recordProcess: lease.recordProcess }),
    );
    await waitUntil(() => daemon.requests.some((r) => r.url === '/v2/threads'));
    controller.abort(new Error('runner cancelled'));
    release();
    await expect(pending).rejects.toThrow('runner cancelled');
    expect(daemon.requests.filter((r) => /\/turns$/.test(r.url))).toHaveLength(0);
    // The daemon never received a turn: nothing to look for, and the lease is
    // released exactly once (a definitive non-dispatch).
    expect(daemon.requests.filter((r) => r.method === 'GET')).toHaveLength(0);
    expect(lease.calls).toEqual(['starting', undefined]);
    expect(lease.active()).toBe(false);
  });

  it('cancels the delegated run and confirms it is terminal when the runner cancels after start', async () => {
    daemon.runs.push([{ status: 'running' }]);
    const controller = new AbortController();
    const lease = leaseTracker();
    const seen: boolean[] = [];
    daemon.onRequest = ({ url }) => {
      if (url.startsWith('/v2/runs/')) seen.push(lease.active());
    };
    const pending = driver().executeTurn(
      turn('worker', { signal: controller.signal, recordProcess: lease.recordProcess }),
    );
    await waitUntil(() => pollCount() >= 1);
    controller.abort(new Error('runner cancelled'));
    await expect(pending).rejects.toThrow('runner cancelled');
    expect(cancels()).toHaveLength(1);
    // The run was confirmed terminal (the post-cancel snapshot) before the turn
    // surfaced, and the lease was held through every one of those snapshots.
    expect(pollCount()).toBeGreaterThanOrEqual(2);
    expect(seen.every(Boolean)).toBe(true);
    expect(lease.calls).toEqual(['starting', undefined]);
    expect(lease.active()).toBe(false);
  });

  it('finds and cancels the run when the runner cancels while the turn dispatch is in flight', async () => {
    daemon.runs.push([{ status: 'running' }]);
    let release!: () => void;
    daemon.gates = { turns: new Promise<void>((resolve) => (release = resolve)) };
    const controller = new AbortController();
    const lease = leaseTracker();
    const pending = driver({ uncertainGraceMs: 500 }).executeTurn(
      turn('worker', { signal: controller.signal, recordProcess: lease.recordProcess }),
    );
    await waitUntil(() => daemon.requests.some((r) => /\/turns$/.test(r.url)));
    controller.abort(new Error('runner cancelled'));
    // The daemon creates the run only after the client has already given up.
    setTimeout(release, 40);
    await expect(pending).rejects.toThrow('runner cancelled');
    expect(
      daemon.requests.some((r) => r.method === 'GET' && /^\/v2\/threads\/thr_/.test(r.url)),
    ).toBe(true);
    expect(cancels()).toHaveLength(1);
    expect(lease.calls).toEqual(['starting', undefined]);
    expect(lease.active()).toBe(false);
  });

  it('keeps the lease when a lost dispatch cannot be proven to have created no run', async () => {
    daemon.runs.push([{ status: 'running' }]);
    let release!: () => void;
    daemon.gates = { turns: new Promise<void>((resolve) => (release = resolve)) };
    daemon.threadStatus = 503;
    const controller = new AbortController();
    const lease = leaseTracker();
    const pending = driver({ uncertainGraceMs: 60 }).executeTurn(
      turn('worker', { signal: controller.signal, recordProcess: lease.recordProcess }),
    );
    await waitUntil(() => daemon.requests.some((r) => /\/turns$/.test(r.url)));
    controller.abort(new Error('runner cancelled'));
    release();
    const error = await pending.then(
      () => null,
      (reason: unknown) => reason,
    );
    // A daemon answering 503 for the thread says nothing about whether a run
    // exists: the dispatch stays uncertain, so the lease stays `starting`.
    expect(error).toBeInstanceOf(ClaudexorRunActiveError);
    expect((error as ClaudexorRunActiveError).runId).toBeNull();
    expect((error as ClaudexorRunActiveError).threadId).toMatch(/^thr_/);
    expect(
      daemon.requests.filter((r) => r.method === 'GET' && /\/v2\/threads\//.test(r.url)).length,
    ).toBeGreaterThanOrEqual(2);
    expect(cancels()).toHaveLength(0);
    expect(lease.calls).toEqual(['starting']);
    expect(lease.active()).toBe(true);
  });

  /**
   * A turn whose dispatch response is lost: the runner aborts while the daemon
   * still starts a run for the thread, so only `GET /v2/threads/:id` can say
   * whether anything is executing. `probes` scripts every one of those answers
   * for the thread that was actually dispatched into.
   */
  async function lostDispatch(
    probes: (threadId: string) => ThreadProbe[],
    options: Record<string, unknown> = {},
  ) {
    daemon.runs.push([{ status: 'running' }]);
    let release!: () => void;
    daemon.gates = { turns: new Promise<void>((resolve) => (release = resolve)) };
    const controller = new AbortController();
    const lease = leaseTracker();
    const dispatches = () => daemon.requests.filter((r) => /\/turns$/.test(r.url));
    const before = dispatches().length;
    const pending = driver({ uncertainGraceMs: 120, ...options }).executeTurn(
      turn('worker', { signal: controller.signal, recordProcess: lease.recordProcess }),
    );
    await waitUntil(() => dispatches().length > before);
    const dispatch = dispatches()[before]!;
    const threadId = /\/v2\/threads\/([^/]+)\/turns/.exec(dispatch.url)![1] as string;
    daemon.threadProbes = probes(threadId);
    controller.abort(new Error('runner cancelled'));
    release();
    const error = await pending.then(
      () => null,
      (reason: unknown) => reason,
    );
    const probesSeen = () =>
      daemon.requests.filter((r) => r.method === 'GET' && r.url === `/v2/threads/${threadId}`);
    return { error, lease, threadId, probesSeen };
  }

  it('keeps the lease when a lost dispatch is answered with a malformed active run reference', async () => {
    // The daemon knows of a run (a non-null reference) but does not name it.
    // That is not "no run": nothing proves the worktree is free.
    const { error, lease, threadId, probesSeen } = await lostDispatch((id) => [
      { status: 200, body: { id, activeRunId: { id: 'run_1' } } },
    ]);
    expect(error).toBeInstanceOf(ClaudexorRunActiveError);
    expect((error as ClaudexorRunActiveError).code).toBe('CLAUDEXOR_RUN_ACTIVE');
    expect((error as ClaudexorRunActiveError).runId).toBeNull();
    expect((error as ClaudexorRunActiveError).threadId).toBe(threadId);
    // Probed through the whole grace period, never cancelled, never released.
    expect(probesSeen().length).toBeGreaterThanOrEqual(2);
    expect(cancels()).toHaveLength(0);
    expect(lease.calls).toEqual(['starting']);
    expect(lease.active()).toBe(true);
  });

  it('keeps the lease when a lost dispatch is answered for a different thread', async () => {
    // An unrelated thread with no run says nothing about the thread asked about.
    const { error, lease, probesSeen } = await lostDispatch(() => [
      { status: 200, body: { id: 'thr_unrelated', activeRunId: null } },
    ]);
    expect(error).toBeInstanceOf(ClaudexorRunActiveError);
    expect((error as ClaudexorRunActiveError).runId).toBeNull();
    expect(probesSeen().length).toBeGreaterThanOrEqual(2);
    expect(cancels()).toHaveLength(0);
    expect(lease.calls).toEqual(['starting']);
    expect(lease.active()).toBe(true);
  });

  it('believes a thread without a run only once the daemon says so for that very thread', async () => {
    // Positive control: the same "no run" answer, from the thread dispatched
    // into, held through the whole grace period, is proof nothing is executing.
    const { error, lease, probesSeen } = await lostDispatch((id) => [
      { status: 200, body: { id, activeRunId: null } },
    ]);
    expect(error).not.toBeInstanceOf(ClaudexorRunActiveError);
    expect((error as Error).message).toBe('runner cancelled');
    expect(probesSeen().length).toBeGreaterThanOrEqual(2);
    expect(cancels()).toHaveLength(0);
    expect(lease.calls).toEqual(['starting', undefined]);
    expect(lease.active()).toBe(false);
  });

  it('counts only consecutive transport failures as a vanished daemon when probing a lost dispatch', async () => {
    // Transport failure, 503, transport failure, 503, transport failure, then 503
    // forever. Summed, that is three failures; consecutively, it never is. The
    // old counter released the worktree at probe five without any stop proof.
    const mixed = await lostDispatch(
      () => [
        'disconnect',
        { status: 503 },
        'disconnect',
        { status: 503 },
        'disconnect',
        { status: 503 },
      ],
      { maxDaemonFailures: 3, uncertainGraceMs: 300 },
    );
    expect(mixed.error).toBeInstanceOf(ClaudexorRunActiveError);
    expect((mixed.error as ClaudexorRunActiveError).runId).toBeNull();
    expect(mixed.probesSeen().length).toBeGreaterThanOrEqual(5);
    expect(cancels()).toHaveLength(0);
    expect(mixed.lease.calls).toEqual(['starting']);
    expect(mixed.lease.active()).toBe(true);

    // The same interleaving, then three transport failures in a row: now the
    // daemon really is gone and its run with it, and only now is the lease freed.
    const gone = await lostDispatch(
      () => [
        'disconnect',
        { status: 503 },
        'disconnect',
        { status: 503 },
        'disconnect',
        'disconnect',
        'disconnect',
      ],
      { maxDaemonFailures: 3, uncertainGraceMs: 5_000 },
    );
    expect(gone.error).not.toBeInstanceOf(ClaudexorRunActiveError);
    expect((gone.error as Error).message).toBe('runner cancelled');
    // Released on the third consecutive failure, not a probe later.
    expect(gone.probesSeen()).toHaveLength(7);
    expect(cancels()).toHaveLength(0);
    expect(gone.lease.calls).toEqual(['starting', undefined]);
    expect(gone.lease.active()).toBe(false);
  });

  it('refuses to release the worktree when the daemon will not confirm the run is terminal', async () => {
    daemon.cancelMode = 'ignore';
    daemon.runs.push([{ status: 'running' }]);
    const controller = new AbortController();
    const lease = leaseTracker();
    const pending = driver({ cancelConfirmTimeoutMs: 80 }).executeTurn(
      turn('worker', { signal: controller.signal, recordProcess: lease.recordProcess }),
    );
    await waitUntil(() => pollCount() >= 1);
    controller.abort(new Error('runner cancelled'));
    const error = await pending.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ClaudexorRunActiveError);
    expect((error as ClaudexorRunActiveError).code).toBe('CLAUDEXOR_RUN_ACTIVE');
    expect((error as ClaudexorRunActiveError).runId).toMatch(/^run_/);
    expect((error as Error).message).toContain('quarantined');
    expect(cancels()).toHaveLength(1);
    // The lease stays `starting` (never re-marked, never cleared): the pool refuses
    // to release the slot, so the worktree stays quarantined.
    expect(lease.calls).toEqual(['starting']);
    expect(lease.active()).toBe(true);
  });

  it('treats a refused cancel and 5xx snapshots as unknown state, but a vanished run as stopped', async () => {
    const controller = new AbortController();
    daemon.cancelStatus = 503;
    // Cancel refused (503), then every snapshot fails with 500: no stop proof.
    daemon.runs.push([{ status: 'running' }, { status: 'running', httpStatus: 500 }]);
    let lease = leaseTracker();
    let pending = driver({ cancelConfirmTimeoutMs: 80 }).executeTurn(
      turn('worker', { signal: controller.signal, recordProcess: lease.recordProcess }),
    );
    await waitUntil(() => pollCount() >= 1);
    controller.abort(new Error('runner cancelled'));
    const error = await pending.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ClaudexorRunActiveError);
    expect((error as ClaudexorRunActiveError).runId).toMatch(/^run_/);
    expect(cancels()).toHaveLength(1);
    expect(lease.calls).toEqual(['starting']);
    expect(lease.active()).toBe(true);

    // Cancel refused, but the daemon no longer knows the run (404): stopped.
    daemon.runs.push([{ status: 'running' }, { status: 'running', httpStatus: 404 }]);
    const second = new AbortController();
    lease = leaseTracker();
    pending = driver({ cancelConfirmTimeoutMs: 500 }).executeTurn(
      turn('worker', { signal: second.signal, recordProcess: lease.recordProcess }),
    );
    const before = pollCount();
    await waitUntil(() => pollCount() >= before + 1);
    second.abort(new Error('runner cancelled'));
    await expect(pending).rejects.toThrow('runner cancelled');
    expect(cancels()).toHaveLength(2);
    expect(lease.calls).toEqual(['starting', undefined]);
    expect(lease.active()).toBe(false);
  });

  it('maps a 429 turn dispatch with a subscription_window_exhausted body to paused_limit without retrying', async () => {
    const resetsAt = futureReset(1);
    daemon.turnResponses = [
      { status: 429, body: { error: { code: 'subscription_window_exhausted', resetsAt } } },
    ];
    const result = await driver().executeTurn(turn('worker'));
    expect(result.kind).toBe('quota');
    expect(result).toMatchObject({
      quota: { provider: 'claudexor', state: 'paused_limit', resetsAt },
    });
    expect(daemon.requests.filter((r) => /\/turns$/.test(r.url))).toHaveLength(1);
  });

  it('maps a failed poll carrying a top-level subscription code to paused_limit', async () => {
    const resetsAt = futureReset(2);
    daemon.runs.push([
      { status: 'running' },
      {
        status: 'running',
        httpStatus: 429,
        body: { code: 'subscription_window_exhausted', resetsAt },
      },
    ]);
    const result = await driver().executeTurn(turn('worker'));
    expect(result.kind).toBe('quota');
    expect(result).toMatchObject({ quota: { state: 'paused_limit', resetsAt } });
    // A hard quota is final: the poll is not retried as a daemon blip.
    expect(pollCount()).toBe(2);
  });

  it('preserves the sibling resetsAt of a nested subscription code on a failed snapshot', async () => {
    const resetsAt = futureReset(3);
    daemon.runs.push([
      { status: 'failed', error: { code: 'subscription_window_exhausted' }, resetsAt },
    ]);
    const result = await driver().executeTurn(turn('worker'));
    expect(result.kind).toBe('quota');
    // The supplied reset, never the guessed cooldown.
    expect(result).toMatchObject({ quota: { state: 'paused_limit', resetsAt } });
  });

  it('maps a top-level subscription code on an HTTP 200 failed snapshot to paused_limit', async () => {
    const resetsAt = futureReset(4);
    // The diagnostic sits at the top level of the run envelope, next to `status`.
    daemon.runs.push([{ status: 'failed', code: 'subscription_window_exhausted', resetsAt }]);
    const lease = leaseTracker();
    const result = await driver().executeTurn(
      turn('worker', { recordProcess: lease.recordProcess }),
    );
    expect(result.kind).toBe('quota');
    expect(result).toMatchObject({
      quota: { provider: 'claudexor', state: 'paused_limit', resetsAt },
    });
    expect(pollCount()).toBe(1);
    // A terminal snapshot is proof the run stopped: the lease is released once.
    expect(lease.calls).toEqual(['starting', undefined]);
  });

  it('resolves per-turn and per-role harness targets through one driver instance', async () => {
    daemon.runs.push(
      [{ status: 'completed', output: { tasks: [{ id: 'provider-drivers', description: 'x' }] } }],
      [{ status: 'completed', output: WORKTREE_OUTCOME }],
      [{ status: 'completed', output: { decision: 'SHIP', feedback: 'ok' } }],
      [{ status: 'completed', output: WORKTREE_OUTCOME }],
    );
    // The crew.yaml shape: a role routes to claudexor and pins a model.
    const roles = [
      { key: 'planner', provider: 'claudexor', model: 'agy/gemini-3-pro' },
      { key: 'worker', provider: 'claudexor', model: 'glm-4.6' },
      { key: 'reviewer', provider: 'claudexor', model: null },
      { key: 'reviewer', provider: 'pi', model: 'zai/glm-5.4' },
    ];
    expect(claudexorTargetsFromRoles(roles, 'claude')).toEqual({
      planner: 'agy/gemini-3-pro',
      worker: 'glm-4.6',
    });
    expect(claudexorTargetsFromRoles([{ key: 'qa', provider: 'claudexor' }])).toEqual({});
    expect(() =>
      claudexorTargetsFromRoles([{ key: 'reviewer', provider: 'claudexor', model: 'groq/x' }]),
    ).toThrow(/harness/);
    const one = driver({ harness: 'claude', targets: claudexorTargetsFromRoles(roles, 'claude') });
    await one.executeTurn(turn('planner'));
    await one.executeTurn(turn('worker'));
    await one.executeTurn(turn('reviewer'));
    // A per-turn target still wins over the role's.
    await one.executeTurn(turn('worker', { model: 'codex/o3' }));
    const threads = daemon.requests
      .filter((r) => r.url === '/v2/threads')
      .map((r) => r.body as Record<string, unknown>);
    const turnBodies = daemon.requests
      .filter((r) => r.method === 'POST' && /\/turns$/.test(r.url))
      .map((r) => r.body as Record<string, unknown>);
    expect(threads[0]).toMatchObject({
      primaryHarness: 'agy',
      eligibleHarnesses: ['agy'],
      access: 'workspace_write',
    });
    expect(turnBodies[0]).toMatchObject({ primaryHarness: 'agy', model: 'gemini-3-pro' });
    expect(threads[1]).toMatchObject({ primaryHarness: 'claude' });
    expect(turnBodies[1]).toMatchObject({ primaryHarness: 'claude', model: 'glm-4.6' });
    expect(threads[2]).toMatchObject({ primaryHarness: 'claude', access: 'readonly' });
    expect(turnBodies[2]!.model).toBeUndefined();
    expect(threads[3]).toMatchObject({ primaryHarness: 'codex' });
    expect(turnBodies[3]).toMatchObject({ primaryHarness: 'codex', model: 'o3' });
  });

  it('fails a turn when the daemon keeps returning an invalid run envelope', async () => {
    daemon.runs.push([{} as RunSnapshot]);
    let before = pollCount();
    await expect(driver({ maxDaemonFailures: 1 }).executeTurn(turn('worker'))).rejects.toThrow(
      'invalid run',
    );
    // One invalid poll ends the turn; the drifting run is then cancelled, never polled indefinitely.
    expect(pollCount() - before).toBeLessThanOrEqual(2);
    expect(cancels()).toHaveLength(1);

    daemon.runs.push([{} as RunSnapshot, {} as RunSnapshot, {} as RunSnapshot]);
    before = pollCount();
    await expect(driver({ maxDaemonFailures: 3 }).executeTurn(turn('worker'))).rejects.toThrow(
      'invalid run',
    );
    expect(pollCount() - before).toBeLessThanOrEqual(4);
    expect(cancels()).toHaveLength(2);
  });

  it('replays a long cumulative snapshot through the end', async () => {
    const events = Array.from({ length: 600 }, (_, index) =>
      index === 512
        ? { seq: 513, type: 'usage', input_tokens: 100, output_tokens: 20 }
        : index === 599
          ? { seq: 600, type: 'tool_call', name: 'Bash', input: { command: 'npm test' } }
          : { seq: index + 1, type: 'progress' },
    );
    daemon.runs.push([{ status: 'completed', output: WORKTREE_OUTCOME, events }]);
    const pulses: Array<{ recentSteps?: Array<{ label: string }> }> = [];
    const result = await driver().executeTurn(
      turn('worker', {
        onPulse: (pulse: { recentSteps?: Array<{ label: string }> }) => pulses.push(pulse),
      }),
    );
    expect(result.kind).toBe('completed');
    // Usage past the old 512-event window is accounted, and the late tool event is reported.
    expect(result).toMatchObject({ tokenUsage: { inputTokens: 100, outputTokens: 20 } });
    expect(
      pulses.some((pulse) => pulse.recentSteps?.some((step) => step.label === 'Running checks')),
    ).toBe(true);
  });

  it('replays an unchanged unsequenced cumulative snapshot once, then only what was appended', async () => {
    const read = { type: 'tool_call', name: 'Read' };
    const bash = { type: 'tool_call', name: 'Bash', input: { command: 'npm test' } };
    // Three identical snapshots (no `seq`, no `id`), then one appended event.
    daemon.runs.push([
      { status: 'running', events: [read] },
      { status: 'running', events: [read] },
      { status: 'running', events: [read] },
      { status: 'completed', output: WORKTREE_OUTCOME, events: [read, bash] },
    ]);
    const pulses: SlotProgressPulse[] = [];
    const result = await driver().executeTurn(
      turn('worker', { onPulse: (pulse: SlotProgressPulse) => pulses.push(pulse) }),
    );
    expect(result.kind).toBe('completed');
    expect(pollCount()).toBe(4);
    // One step for the repeated event and one for the appended one: polls 2-3
    // re-report nothing, so they cannot reset the silence timer either.
    expect(Math.max(...pulses.map((pulse) => pulse.stepCount ?? 0))).toBe(2);
    expect(
      pulses.filter((pulse) => pulse.recentSteps?.some((step) => step.durationMs === null)),
    ).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// >>> provider-drivers: append further driver suites below if needed.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// >>> app-cli-wiring: the runner CLI builds every credential-plane driver with
// the configuration this host has, and advertises only what is really there.
// ---------------------------------------------------------------------------

/** A joined home whose grant lists every credential-plane provider. */
const JOIN_CONFIG: Omit<PoolJoinConfig, 'coordinatorUrl'> = {
  scopeId: 'scope1',
  workspaces: [{ id: 'ws1', repositoryId: '1001', isolation: 'isolated' }],
  roles: ['reviewer'],
  capabilities: [],
  hostLabel: 'laptop',
  providers: ['claude-code', 'claudexor', 'glm', 'kimi'],
  ramAvailableMb: 8192,
  maxSlots: 1,
  repoScope: 'org/repo',
  hostId: 'host-1',
  allowedRoles: ['dev'],
};

/** A port nothing listens on yet, for a managed daemon to bind. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * A standalone `claudexord.bundle.cjs` stand-in: a real loopback /v2 daemon the
 * manager launches exactly like the pinned release (`serve --host --port`). It
 * appends every request to `requests.log` beside itself and, once listening,
 * records its pid, port, `CLAUDEXOR_CONFIG_DIR` and environment keys in
 * `daemon.json`. Each turn completes at once with an outcome shaped for the
 * thread's access: a review decision when read-only, a worker outcome otherwise.
 */
const RUNTIME_BUNDLE = `
const http = require('node:http');
const fs = require('node:fs');
const join = require('node:path').join;
const port = Number(process.env.CLAUDEXOR_CONTROL_PORT || process.argv[process.argv.indexOf('--port') + 1]);
let lastThread = {};
let lastTurn = {};
let sequence = 0;
const server = http.createServer((req, res) => {
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    fs.appendFileSync(join(__dirname, 'requests.log'), req.method + ' ' + req.url + ' ' + raw + '\\n');
    const url = req.url;
    if (req.method === 'POST' && url === '/v2/handshake')
      return json(200, { protocolMajor: 3, compatible: true, engine: { version: '__VERSION__', sha: '__BUILD__' } });
    if (req.method === 'POST' && url === '/v2/threads') {
      const id = 'thr_' + ++sequence;
      lastThread = JSON.parse(raw);
      return json(201, { thread: { id, ...lastThread } });
    }
    const turn = /^\\/v2\\/threads\\/([\\w.-]+)\\/turns$/.exec(url);
    if (req.method === 'POST' && turn) {
      lastTurn = JSON.parse(raw);
      return json(202, { runId: 'run_' + ++sequence });
    }
    const thread = /^\\/v2\\/threads\\/([\\w.-]+)$/.exec(url);
    if (req.method === 'GET' && thread) return json(200, { thread: { id: thread[1], activeRunId: null } });
    const cancel = /^\\/v2\\/runs\\/([\\w.-]+)\\/control$/.exec(url);
    if (req.method === 'POST' && cancel) return json(200, { accepted: true, status: 'applied' });
    const run = /^\\/v2\\/runs\\/([\\w.-]+)$/.exec(url);
    if (req.method === 'GET' && run) {
      const payload = (lastThread.access === 'readonly' || (typeof lastTurn === 'object' && lastTurn && String(lastTurn.prompt || '').includes('review')))
        ? { decision: 'SHIP', feedback: 'ok' }
        : { outcome: 'completed', summary: 'all good' };
      return json(200, {
        summary: { runId: run[1], state: 'succeeded', inputTokens: 12, outputTokens: 3 },
        primaryOutput: { format: 'markdown', text: '# Answer\\n\\n' + '\x60'.repeat(3) + 'json\\n' + JSON.stringify(payload) + '\\n' + '\x60'.repeat(3) + '\\n' },
        timeline: [],
      });
    }
    return json(404, { error: 'not found' });
  });
});
server.listen(port, '127.0.0.1', () => {
  fs.writeFileSync(
    join(__dirname, 'daemon.json'),
    JSON.stringify({
      pid: process.pid,
      port,
      configDir: process.env.CLAUDEXOR_CONFIG_DIR,
      env: Object.keys(process.env).sort(),
    }),
  );
});
`;

interface RuntimeDaemon {
  pid: number;
  port: number;
  configDir: string;
  env: string[];
}

describe('postbox CLI: credential-plane drivers (055)', () => {
  let root: string;
  let home: string;
  let daemon: Awaited<ReturnType<typeof fakeClaudexord>>;
  let out: Buffer[];
  const stdout = () =>
    new Writable({
      write(chunk, _encoding, callback) {
        out.push(Buffer.from(chunk));
        callback();
      },
    });
  /** `postbox preflight` builds the runner (`makeRunner`) and reports what it detected. */
  const preflight = async (overrides: NodeJS.ProcessEnv = {}) =>
    runPostbox(
      ['preflight'],
      { ...process.env, POSTBOX_HOME: home, ...overrides },
      { stdin: Readable.from([]) as unknown as NodeJS.ReadStream, stdout: stdout() },
    );
  const printed = () => Buffer.concat(out).toString();
  const handshakes = () => daemon.requests.filter((r) => r.url === '/v2/handshake').length;

  /** The reviewed release every correct fixture identifies itself as. */
  const PINNED = { version: '6.7.0', buildSha: 'a'.repeat(40) };
  /** Write a runtime bundle that reports `identity` on its handshake; the pin of a file is its SHA-256. */
  const writeRuntimeBundle = (
    identity: { version: string; buildSha: string },
    name = 'claudexord.bundle.cjs',
  ) => {
    const path = join(root, name);
    writeFileSync(
      path,
      RUNTIME_BUNDLE.replace('__VERSION__', identity.version).replace(
        '__BUILD__',
        identity.buildSha,
      ),
    );
    return path;
  };
  const pinOf = (bundle: string, identity = PINNED) =>
    JSON.stringify({
      ...identity,
      sha256: createHash('sha256').update(readFileSync(bundle)).digest('hex'),
    });
  let bundle: string;
  let port: number;
  const managed = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    POSTBOX_CLAUDEXOR_PIN: pinOf(bundle),
    POSTBOX_CLAUDEXOR_RUNTIME: bundle,
    POSTBOX_CLAUDEXOR_PORT: String(port),
    POSTBOX_CLAUDEXOR_HARNESS: 'agy',
    ...overrides,
  });
  const runtimeDaemon = (): RuntimeDaemon =>
    JSON.parse(readFileSync(join(root, 'daemon.json'), 'utf8')) as RuntimeDaemon;
  const runtimeRequests = () =>
    readFileSync(join(root, 'requests.log'), 'utf8').split('\n').filter(Boolean);
  const stopped = async (pid: number) => {
    await waitUntil(() => isDead(pid), 8_000);
  };

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'postbox-drivers-')));
    home = join(root, 'home');
    daemon = await fakeClaudexord();
    out = [];
    port = await freePort();
    bundle = writeRuntimeBundle(PINNED);
    // Only the fake `claude` CLI and git are reachable: a real codex or bb
    // installed on the host can never be detected by accident.
    await fakeClaude(root, '');
    symlinkSync((await findExecutable('git'))!, join(root, 'git'));
    vi.stubEnv('PATH', root);
    mkdirSync(join(home, 'credentials'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, 'config.json'),
      `${JSON.stringify({ ...JOIN_CONFIG, coordinatorUrl: daemon.url })}\n`,
      { mode: 0o600 },
    );
    writeFileSync(join(home, 'credentials', 'scope1'), 'scoped-runner-token\n', {
      mode: 0o600,
    });
    writeFileSync(
      join(home, 'github-auth.json'),
      `${JSON.stringify({
        kind: 'device',
        accessToken: 'verified-oauth',
        clientId: 'public-client-id',
        tokenUrl: 'http://127.0.0.1:1/token',
        expiresAt: Date.now() + 3_600_000,
      })}\n`,
      { mode: 0o600 },
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await daemon.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('advertises a provider only once it is really there, and refuses an attached daemon that could run no turn', async () => {
    // No daemon configured: claudexor stays out, and nothing is asked of the coordinator.
    await preflight();
    expect(printed()).toMatch(/Providers: claude-code, glm, kimi\. Available RAM/);
    expect(daemon.requests).toEqual([]);
    // SharedRunner supplies neither a harness nor a model per turn, so a daemon
    // without a usable default target is refused before anything is enrolled.
    out = [];
    for (const overrides of [
      { POSTBOX_CLAUDEXOR_URL: daemon.url },
      { POSTBOX_CLAUDEXOR_URL: daemon.url, POSTBOX_CLAUDEXOR_MODEL: 'bare-model' },
    ])
      await expect(preflight(overrides)).rejects.toThrow(
        /claudexor needs POSTBOX_CLAUDEXOR_HARNESS/,
      );
    await expect(
      preflight({
        POSTBOX_CLAUDEXOR_URL: daemon.url,
        POSTBOX_CLAUDEXOR_MODEL: 'gemini/gemini-3-pro',
      }),
    ).rejects.toThrow(/model prefix must be a harness/);
    expect(printed()).toBe('');
    expect(daemon.requests).toEqual([]);
    // With a harness, or a harness/model, the daemon is probed before it is listed.
    await preflight({ POSTBOX_CLAUDEXOR_URL: daemon.url, POSTBOX_CLAUDEXOR_HARNESS: 'agy' });
    expect(printed()).toMatch(/Providers: claude-code, claudexor, glm, kimi\. Available RAM/);
    expect(daemon.requests.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /v2/handshake']);
    out = [];
    daemon.requests.length = 0;
    await preflight({ POSTBOX_CLAUDEXOR_URL: daemon.url, POSTBOX_CLAUDEXOR_MODEL: 'codex/gpt-5' });
    expect(printed()).toMatch(/Providers: claude-code, claudexor, glm, kimi\. Available RAM/);
    expect(daemon.requests).toHaveLength(1);
    // A daemon that is down is simply absent.
    await daemon.close();
    out = [];
    await preflight({
      POSTBOX_CLAUDEXOR_URL: 'http://127.0.0.1:9',
      POSTBOX_CLAUDEXOR_HARNESS: 'agy',
    });
    expect(printed()).toMatch(/Providers: claude-code, glm, kimi\. Available RAM/);
  });

  it('enrols claudexor as the single provider with no child interpreter to launch', async () => {
    // The runner configuration names the running interpreter for `claudexor`
    // and still validates; the daemon remains the only thing probed.
    await preflight({
      POSTBOX_CLAUDEXOR_URL: daemon.url,
      POSTBOX_CLAUDEXOR_HARNESS: 'claude',
      POSTBOX_PROVIDER: 'claudexor',
    });
    expect(printed()).toMatch(/Providers: claude-code, claudexor, glm, kimi\. Available RAM/);
    expect(handshakes()).toBe(1);
  });

  it('refuses a misconfigured harness, gateway origin, or role target before anything is detected', async () => {
    await expect(preflight({ POSTBOX_CLAUDEXOR_HARNESS: 'gemini' })).rejects.toThrow(
      'POSTBOX_CLAUDEXOR_HARNESS must be claude, codex, or agy',
    );
    // Per-role targets: every key a runner role, every value a usable target.
    for (const [targets, message] of [
      ['{"pm":"agy/gemini-3-pro"}', /is not a runner role/],
      ['{"reviewer":"gemini/x"}', /model prefix must be a harness/],
      ['{"reviewer":"sonnet"}', /claudexor harness is required/],
      ['{"reviewer":42}', /needs a harness\/model string/],
      ['nope', /must be a JSON object/],
    ] as const)
      await expect(preflight({ POSTBOX_CLAUDEXOR_TARGETS: targets })).rejects.toThrow(message);
    // Credentials embedded in a gateway origin are refused, and never echoed back.
    const refusal = await preflight({
      POSTBOX_GATEWAY_URL: 'https://user:hunter2@factory.example',
    }).then(
      () => undefined,
      (error: Error) => error,
    );
    expect(refusal?.message).toMatch(/gateway base url is invalid/);
    expect(refusal?.message).not.toContain('hunter2');
    expect(daemon.requests).toEqual([]);
    expect(printed()).toBe('');
  });

  it('advertises nothing, and enrols nothing, without a provider CLI or a daemon', async () => {
    // An empty PATH: no `claude` CLI for the gateway drivers, no daemon for
    // claudexor, so no enrolled provider can be selected.
    vi.stubEnv('PATH', join(root, 'empty'));
    await expect(preflight()).rejects.toThrow('No enrolled provider is available');
    expect(printed()).toBe('');
  });

  // ----- managed runtime (US3 acceptance 1, FR-005) --------------------------

  it('launches the pinned runtime under a private config dir, probes it before advertising, and stops it with the command', async () => {
    // A host upstream key in the environment never reaches the daemon.
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-host-0000000000000000');
    await preflight(managed());
    expect(printed()).toMatch(/Providers: claude-code, claudexor, glm, kimi\. Available RAM/);
    const running = runtimeDaemon();
    expect(running.port).toBe(port);
    // The private CLAUDEXOR_CONFIG_DIR is inside the Postbox home, 0700, and the
    // child's environment is the scrubbed one: that directory, never a host key.
    expect(running.configDir).toBe(join(home, 'claudexor', 'config'));
    expect(lstatSync(running.configDir).mode & 0o777).toBe(0o700);
    expect(running.env).toContain('CLAUDEXOR_CONFIG_DIR');
    expect(running.env).not.toContain('ANTHROPIC_API_KEY');
    // The handshake was the very first thing asked of it.
    expect(runtimeRequests()[0]).toMatch(/^POST \/v2\/handshake /);
    // Shutdown: the daemon is gone once the command returns, port and all.
    await stopped(running.pid);
    await expect(fetch(`http://127.0.0.1:${port}/v2/handshake`)).rejects.toThrow();
  });

  it('refuses an unverified or incomplete managed runtime loudly, before anything is started or advertised', async () => {
    const wrongPin = JSON.stringify({
      version: '6.7.0',
      buildSha: 'a'.repeat(40),
      sha256: 'f'.repeat(64),
    });
    await expect(preflight(managed({ POSTBOX_CLAUDEXOR_PIN: wrongPin }))).rejects.toThrow(
      /claudexor runtime .*verification failed/,
    );
    // A pin without its runtime, a runtime without its pin, a pin next to an
    // explicit daemon URL, or a malformed pin: none is a configuration.
    for (const overrides of [
      { POSTBOX_CLAUDEXOR_PIN: pinOf(bundle), POSTBOX_CLAUDEXOR_HARNESS: 'agy' },
      { POSTBOX_CLAUDEXOR_RUNTIME: bundle, POSTBOX_CLAUDEXOR_HARNESS: 'agy' },
      managed({ POSTBOX_CLAUDEXOR_URL: daemon.url }),
      managed({ POSTBOX_CLAUDEXOR_PIN: '{"version":"6.7.0"}' }),
      managed({ POSTBOX_CLAUDEXOR_RUNTIME: 'relative/path.tar.gz' }),
      managed({ POSTBOX_CLAUDEXOR_HARNESS: undefined }),
    ])
      await expect(preflight(overrides)).rejects.toThrow();
    expect(existsSync(join(root, 'daemon.json'))).toBe(false);
    expect(existsSync(join(home, 'claudexor', 'config'))).toBe(false);
    expect(printed()).toBe('');
    expect(daemon.requests).toEqual([]);
  });

  it('never advertises a daemon whose handshake identifies another release, and stops it again', async () => {
    // The digest matches, so this bundle is launched; its handshake then reports
    // another version. That is version drift: no readiness, a diagnostic, a stop.
    const drifted = writeRuntimeBundle(
      { version: '6.6.0', buildSha: PINNED.buildSha },
      'drifted.bundle.cjs',
    );
    const stderr: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      await preflight(
        managed({
          POSTBOX_CLAUDEXOR_RUNTIME: drifted,
          // Pinned as the reviewed release it claims not to be: the digest matches, the identity will not.
          POSTBOX_CLAUDEXOR_PIN: pinOf(drifted),
        }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(printed()).toMatch(/Providers: claude-code, glm, kimi\. Available RAM/);
    expect(stderr.join('')).toMatch(/claudexor is unavailable: .*version drift detected/);
    await stopped(runtimeDaemon().pid);
  });

  it('runs real turns through the CLI-built driver: one daemon, per-role harness targets', async () => {
    const context = {
      home,
      systemHome: homedir(),
      env: {
        ...process.env,
        POSTBOX_HOME: home,
        ...managed({
          POSTBOX_CLAUDEXOR_HARNESS: 'codex',
          POSTBOX_CLAUDEXOR_TARGETS: JSON.stringify({ reviewer: 'agy/gemini-3-pro' }),
        }),
      },
    };
    const claudexor = claudexorConfig(context);
    const driver = runnerDrivers(context, undefined, claudexor)('claudexor');
    const cwd = join(root, 'worktree');
    mkdirSync(cwd);
    try {
      // Readiness is the daemon's own handshake, nothing less.
      expect(await driver.detect()).toBe(`http://127.0.0.1:${port}`);
      const review = await driver.executeTurn({ cwd, prompt: 'review it', role: 'reviewer' });
      const work = await driver.executeTurn({ cwd, prompt: 'do it', role: 'worker' });
      expect(review).toMatchObject({ kind: 'completed', outcome: { decision: 'SHIP' } });
      expect(work).toMatchObject({ kind: 'completed', outcome: { outcome: 'completed' } });
      // Both turns ran delegated in the runner's worktree through one daemon;
      // the reviewer took its `agy` role target read-only, the worker the default harness writable.
      const dispatches = runtimeRequests()
        .filter((line) => line.startsWith('POST /v2/threads '))
        .map(
          (line) => JSON.parse(line.slice('POST /v2/threads '.length)) as Record<string, unknown>,
        );
      const turnDispatches = runtimeRequests()
        .filter((line) => /^POST \/v2\/threads\/[^/]+\/turns /.test(line))
        .map(
          (line) =>
            JSON.parse(line.replace(/^POST \/v2\/threads\/[^/]+\/turns /, '')) as Record<
              string,
              unknown
            >,
        );
      expect(dispatches).toHaveLength(2);
      expect(dispatches[0]).toMatchObject({
        scope: { kind: 'project', root: cwd },
        mode: 'agent',
        workspace: 'delegated',
        workspaceRoot: cwd,
        access: 'workspace_write',
        primaryHarness: 'agy',
        eligibleHarnesses: ['agy'],
      });
      expect(turnDispatches[0]).toMatchObject({
        mode: 'agent',
        primaryHarness: 'agy',
        model: 'gemini-3-pro',
      });
      expect(dispatches[1]).toMatchObject({
        scope: { kind: 'project', root: cwd },
        mode: 'agent',
        workspace: 'delegated',
        workspaceRoot: cwd,
        access: 'workspace_write',
        primaryHarness: 'codex',
        eligibleHarnesses: ['codex'],
      });
      expect(turnDispatches[1]).toMatchObject({
        mode: 'agent',
        primaryHarness: 'codex',
      });
    } finally {
      await claudexor?.manager?.stopAll();
    }
    expect(isDead(runtimeDaemon().pid)).toBe(true);
  });

  it('stops the managed daemon when `postbox up` exits', async () => {
    // The coordinator here is a bare daemon with no runner endpoints, so the
    // runner's first registration fails and `up` exits; the daemon it launched
    // for its detection must not outlive it.
    await expect(
      runPostbox(
        ['up'],
        { ...process.env, POSTBOX_HOME: home, ...managed() },
        {
          stdin: Readable.from([]) as unknown as NodeJS.ReadStream,
          stdout: stdout(),
        },
      ),
    ).rejects.toThrow();
    await stopped(runtimeDaemon().pid);
  });

  it('allows pre-055 enrolled config.json without claudexor in providers to run POSTBOX_PROVIDER=claudexor and routes per turn from <worktree>/.postbox/crew.yaml', async () => {
    // Simulate an existing enrolled runner home whose config.json predates claudexor.
    writeFileSync(
      join(home, 'config.json'),
      `${JSON.stringify({
        ...JOIN_CONFIG,
        providers: ['claude-code', 'codex', 'bb', 'glm', 'kimi'],
        coordinatorUrl: daemon.url,
      })}\n`,
      { mode: 0o600 },
    );
    await preflight({
      POSTBOX_CLAUDEXOR_URL: daemon.url,
      POSTBOX_CLAUDEXOR_HARNESS: 'codex',
      POSTBOX_PROVIDER: 'claudexor',
    });
    expect(printed()).toMatch(/Providers: claude-code, claudexor, glm, kimi\. Available RAM/);

    // Build the CLI driver against the fake daemon and verify per-turn .postbox/crew.yaml routing + logging.
    const stderrLines: string[] = [];
    const context = {
      home,
      systemHome: homedir(),
      io: {
        stdin: Readable.from([]) as unknown as NodeJS.ReadStream,
        stdout: stdout(),
        stderr: new Writable({
          write(chunk, _enc, cb) {
            stderrLines.push(Buffer.from(chunk).toString('utf8'));
            cb();
          },
        }),
      },
      env: {
        ...process.env,
        POSTBOX_HOME: home,
        POSTBOX_CLAUDEXOR_URL: daemon.url,
        POSTBOX_CLAUDEXOR_HARNESS: 'codex',
      },
    };
    const claudexor = claudexorConfig(context);
    const built = runnerDrivers(context, undefined, claudexor)('claudexor');
    const worktree = join(root, 'repo-worktree');
    mkdirSync(join(worktree, '.postbox'), { recursive: true });
    writeFileSync(
      join(worktree, '.postbox', 'crew.yaml'),
      [
        'roles:',
        '  planner:',
        '    provider: pi',
        '    model: google-ai-ultra/gemini-3.1-pro-high',
        '    reasoningLevel: high',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-5.4',
        '    reasoningLevel: xhigh',
        '  reviewer:',
        '    provider: acp-antigravity',
        '    model: gemini-3.1-pro-high',
        '    reasoningLevel: high',
      ].join('\n'),
    );
    daemon.runs.push(
      [{ status: 'completed', output: { tasks: [{ key: 't1' }] } }],
      [{ status: 'completed', output: WORKTREE_OUTCOME }],
      [{ status: 'completed', output: { decision: 'SHIP', feedback: 'ok' } }],
      [{ status: 'completed', output: QA_OUTCOME }],
      [{ status: 'completed', output: QA_OUTCOME }],
      [{ status: 'completed', output: QA_OUTCOME }],
      [{ status: 'completed', output: WORKTREE_OUTCOME }],
    );
    await built.executeTurn({ cwd: worktree, prompt: 'Plan', role: 'planner' });
    await built.executeTurn({ cwd: worktree, prompt: 'Work', role: 'worker' });
    await built.executeTurn({ cwd: worktree, prompt: 'Review', role: 'reviewer' });
    // QA avoids agy readonly permission_deny and falls back to shell-capable roles.worker
    await built.executeTurn({ cwd: worktree, prompt: 'QA', role: 'qa' });
    // Explicit shell-capable roles.qa (claude) wins directly
    writeFileSync(
      join(worktree, '.postbox', 'crew.yaml'),
      [
        'roles:',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-5.4',
        '    reasoningLevel: xhigh',
        '  reviewer:',
        '    provider: acp-antigravity',
        '    model: gemini-3.1-pro-high',
        '    reasoningLevel: high',
        '  qa:',
        '    provider: claude-code',
        '    model: claude-sonnet-4-6',
        '    reasoningLevel: medium',
      ].join('\n'),
    );
    await built.executeTurn({ cwd: worktree, prompt: 'QA explicit claude', role: 'qa' });
    // Explicit roles.qa pointing to agy still falls back safely to shell-capable roles.worker
    writeFileSync(
      join(worktree, '.postbox', 'crew.yaml'),
      [
        'roles:',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-5.4',
        '    reasoningLevel: xhigh',
        '  reviewer:',
        '    provider: acp-antigravity',
        '    model: gemini-3.1-pro-high',
        '    reasoningLevel: high',
        '  qa:',
        '    provider: acp-antigravity',
        '    model: gemini-4-carbon',
        '    reasoningLevel: high',
      ].join('\n'),
    );
    await built.executeTurn({ cwd: worktree, prompt: 'QA agy fallback', role: 'qa' });
    // Malformed .postbox/crew.yaml safely falls back to host FR-001 default (codex)
    writeFileSync(join(worktree, '.postbox', 'crew.yaml'), 'roles: [broken');
    await built.executeTurn({ cwd: worktree, prompt: 'Fallback work', role: 'worker' });

    const turnPosts = daemon.requests
      .filter((r) => r.method === 'POST' && /\/turns$/.test(r.url))
      .map((r) => r.body as Record<string, unknown>);
    expect(turnPosts).toEqual([
      {
        prompt: 'Plan',
        mode: 'agent',
        primaryHarness: 'agy',
        model: 'gemini-3.1-pro-high',
        effort: 'high',
      },
      {
        prompt: 'Work',
        mode: 'agent',
        primaryHarness: 'codex',
        model: 'gpt-5.4',
        effort: 'xhigh',
      },
      {
        prompt: 'Review',
        mode: 'agent',
        primaryHarness: 'agy',
        model: 'gemini-3.1-pro-high',
        effort: 'high',
      },
      {
        prompt: 'QA',
        mode: 'agent',
        primaryHarness: 'codex',
        model: 'gpt-5.4',
        effort: 'xhigh',
      },
      {
        prompt: 'QA explicit claude',
        mode: 'agent',
        primaryHarness: 'claude',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
      },
      {
        prompt: 'QA agy fallback',
        mode: 'agent',
        primaryHarness: 'codex',
        model: 'gpt-5.4',
        effort: 'xhigh',
      },
      {
        prompt: 'Fallback work',
        mode: 'agent',
        primaryHarness: 'codex',
      },
    ]);
    const logged = stderrLines.join('');
    expect(logged).toContain(
      'claudexor turn: role=planner target=agy/gemini-3.1-pro-high effort=high (crew_yaml)',
    );
    expect(logged).toContain(
      'claudexor turn: role=worker target=codex/gpt-5.4 effort=xhigh (crew_yaml)',
    );
    expect(logged).toContain(
      'claudexor turn: role=reviewer target=agy/gemini-3.1-pro-high effort=high (crew_yaml)',
    );
    expect(logged).toContain(
      'claudexor turn: role=qa target=codex/gpt-5.4 effort=xhigh (crew_yaml)',
    );
    expect(logged).toContain(
      'claudexor turn: role=qa target=claude/claude-sonnet-4-6 effort=medium (crew_yaml)',
    );
    expect(logged).toContain(
      'claudexor turn: role=worker target=codex/default effort=default (driver_default)',
    );
  });
});
