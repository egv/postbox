import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPostbox } from '../../src/cli/postbox';

const SCOPE_ID = 'scope-up-verify';
const HOST_ID = 'host-up-verify';
const REPO_SCOPE = 'acme/synthetic-repo';
const REPO_ID = '20';
const RUNNER_TOKEN = 'runner-bearer-token-synthetic-0001';

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

async function startFakeCoordinator(onRegister?: (body: Record<string, unknown>) => void): Promise<{
  server: Server;
  origin: string;
  requests: CapturedRequest[];
}> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = req.url ?? '/';
      requests.push({ url, body });
      res.setHeader('content-type', 'application/json');
      if (url === '/v1/shared/hosts/register') {
        res.end(
          JSON.stringify({
            sessionId: 'session-up-1',
            generation: 1,
            scopeId: body.scopeId,
            poolId: 'pool-up-1',
            hostId: body.hostId,
            agentId: body.agentId,
            userId: 'user-up-1',
            status: 'active',
            roles: body.roles ?? [],
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        );
        onRegister?.(body);
        return;
      }
      if (url === '/v1/shared/hosts/heartbeat') {
        res.end(
          JSON.stringify({
            sessionId: 'session-up-1',
            generation: 1,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        );
        return;
      }
      if (url === '/v1/shared/inbox') {
        res.end(JSON.stringify({ deliveries: [] }));
        return;
      }
      if (url === '/v1/shared/verification/inbox') {
        res.end(JSON.stringify({ scopeId: SCOPE_ID, items: [] }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'unexpected route' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${addr.port}`, requests };
}

function makeIo() {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  return {
    io: {
      stdin: Readable.from([]) as unknown as NodeJS.ReadStream,
      stdout: new Writable({
        write(chunk, _enc, cb) {
          out.push(Buffer.from(chunk));
          cb();
        },
      }),
      stderr: new Writable({
        write(chunk, _enc, cb) {
          err.push(Buffer.from(chunk));
          cb();
        },
      }),
    },
    stdout: () => Buffer.concat(out).toString('utf8'),
    stderr: () => Buffer.concat(err).toString('utf8'),
  };
}

function writePrivate(path: string, content: string, mode = 0o600): void {
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
}

function createRunnerHome(root: string, coordinatorUrl: string) {
  const home = join(root, 'postbox-home');
  const binDir = join(root, 'fake-bin');
  const opsDir = join(root, 'operator-config');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'credentials'), { recursive: true, mode: 0o700 });
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  mkdirSync(opsDir, { recursive: true, mode: 0o700 });

  // Fake local provider CLI (`bb`) — never invokes any real provider.
  const fakeBb = join(binDir, 'bb');
  writeFileSync(fakeBb, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(fakeBb, 0o755);
  const pathEntries = (process.env.PATH || '/usr/bin:/bin').split(delimiter).filter(Boolean);
  const testPath = [binDir, ...pathEntries.filter((entry) => entry !== binDir)].join(delimiter);
  vi.stubEnv('PATH', testPath);

  writePrivate(join(home, 'credentials', encodeURIComponent(SCOPE_ID)), `${RUNNER_TOKEN}\n`, 0o600);
  writePrivate(
    join(home, 'github-auth.json'),
    JSON.stringify({
      kind: 'device',
      clientId: 'synthetic-client-id',
      accessToken: 'gho_synthetic_test_token',
      refreshToken: 'ghr_synthetic_refresh_token',
      tokenUrl: 'https://example.invalid/token',
      expiresAt: Date.now() + 3_600_000,
    }),
    0o600,
  );
  writePrivate(
    join(home, 'config.json'),
    JSON.stringify(
      {
        scopeId: SCOPE_ID,
        workspaces: [{ id: 'ws-1', repositoryId: REPO_ID, isolation: 'isolated' }],
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        hostLabel: 'Synthetic Up Host',
        providers: ['bb'],
        ramAvailableMb: 4096,
        maxSlots: 1,
        coordinatorUrl,
        repoScope: REPO_SCOPE,
        hostId: HOST_ID,
        allowedRoles: ['pm', 'dev'],
      },
      null,
      2,
    ),
    0o600,
  );

  const env: NodeJS.ProcessEnv = {
    POSTBOX_HOME: home,
    PATH: testPath,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
  };

  return { home, binDir, opsDir, env };
}

async function runUpUntilRegistered(
  args: string[],
  env: NodeJS.ProcessEnv,
  coordinator: Awaited<ReturnType<typeof startFakeCoordinator>>,
): Promise<Record<string, unknown>> {
  const captured = makeIo();
  let stopped = false;
  const stopOnce = () => {
    if (stopped) return;
    stopped = true;
    process.emit('SIGINT', 'SIGINT');
  };
  const poll = setInterval(() => {
    if (coordinator.requests.some((r) => r.url === '/v1/shared/hosts/register')) {
      stopOnce();
    }
  }, 15);
  const timeout = setTimeout(stopOnce, 4_000);
  try {
    const code = await runPostbox(args, env, captured.io);
    expect(code, captured.stderr()).toBe(0);
  } finally {
    clearInterval(poll);
    clearTimeout(timeout);
  }
  const register = coordinator.requests.find((r) => r.url === '/v1/shared/hosts/register');
  expect(register, 'expected host_register request').toBeDefined();
  return register!.body;
}

describe('postbox up verification producer_defer opt-in and preflight isolation', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  const mkTemp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'postbox-up-verify-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (servers.length > 0) {
      const server = servers.pop()!;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('registers exact legacy behavior when verification opt-in is absent', async () => {
    const root = mkTemp();
    const coordinator = await startFakeCoordinator();
    servers.push(coordinator.server);
    const runner = createRunnerHome(root, coordinator.origin);

    const body = await runUpUntilRegistered(['up'], runner.env, coordinator);
    expect(body.protocolCapabilities).toEqual(['child-results-v1']);
    expect(body.readiness).toBeUndefined();
    expect(body.capabilities).toEqual(['typescript']);
  });

  it('opts into verification-jobs-v1 with empty readiness via POSTBOX_VERIFICATION_CONFIG_FILE', async () => {
    const root = mkTemp();
    const coordinator = await startFakeCoordinator();
    servers.push(coordinator.server);
    const runner = createRunnerHome(root, coordinator.origin);
    const configFile = join(runner.opsDir, 'verification.json');
    writePrivate(
      configFile,
      JSON.stringify({
        version: 1,
        mode: 'producer_defer',
        scopeId: SCOPE_ID,
        hostId: HOST_ID,
      }),
    );

    const body = await runUpUntilRegistered(
      ['up'],
      { ...runner.env, POSTBOX_VERIFICATION_CONFIG_FILE: configFile },
      coordinator,
    );
    expect(body.protocolCapabilities).toContain('verification-jobs-v1');
    expect(body.protocolCapabilities).toContain('child-results-v1');
    expect(body.readiness).toEqual([]);
    expect(body.capabilities).toEqual(['typescript']);
    expect(body.capabilities).not.toContain('qa');
  });

  it('opts into verification-jobs-v1 via --verification-config flag and matching env+flag', async () => {
    const root = mkTemp();
    const coordinator = await startFakeCoordinator();
    servers.push(coordinator.server);
    const runner = createRunnerHome(root, coordinator.origin);
    const configFile = join(runner.opsDir, 'verification.json');
    writePrivate(
      configFile,
      JSON.stringify({
        version: 1,
        mode: 'producer_defer',
        scopeId: SCOPE_ID,
        hostId: HOST_ID,
      }),
    );

    const body1 = await runUpUntilRegistered(
      ['up', '--verification-config', configFile],
      runner.env,
      coordinator,
    );
    expect(body1.protocolCapabilities).toContain('verification-jobs-v1');
    expect(body1.protocolCapabilities).toContain('child-results-v1');
    expect(body1.readiness).toEqual([]);
    expect(body1.capabilities).toEqual(['typescript']);

    coordinator.requests.length = 0;
    const body2 = await runUpUntilRegistered(
      ['up', '--verification-config', configFile],
      { ...runner.env, POSTBOX_VERIFICATION_CONFIG_FILE: configFile },
      coordinator,
    );
    expect(body2.protocolCapabilities).toContain('verification-jobs-v1');
    expect(body2.protocolCapabilities).toContain('child-results-v1');
    expect(body2.readiness).toEqual([]);
  });

  it('fails closed on verifier_executor, conflicting sources, unknown flags, and invalid private configs without reading signer or leaking secrets', async () => {
    const root = mkTemp();
    const coordinator = await startFakeCoordinator();
    servers.push(coordinator.server);
    const runner = createRunnerHome(root, coordinator.origin);

    const secretMarker = 'SUPER-SECRET-SIGNER-MATERIAL-XYZ';
    const signerFile = join(runner.opsDir, 'nonexistent-signer-should-not-be-read.pem');
    const executorConfigFile = join(runner.opsDir, 'verifier-executor.json');
    writePrivate(
      executorConfigFile,
      JSON.stringify({
        version: 1,
        mode: 'verifier_executor',
        scopeId: SCOPE_ID,
        hostId: HOST_ID,
        sandboxBoundaryId: 'linux-cgroup-bwrap-v1',
        manifestDir: join(runner.opsDir, 'manifests'),
        approvedProfileDigests: ['a'.repeat(64)],
        probes: { 'probe:x': { scriptFile: join(runner.opsDir, 'p.js'), sha256: 'b'.repeat(64) } },
        executors: {
          'exec:x': { scriptFile: join(runner.opsDir, 'e.js'), sha256: 'c'.repeat(64) },
        },
        signer: { keyId: 'vk-1', privateKeyFile: signerFile },
      }),
    );

    // verifier_executor rejected BEFORE touching signer file
    await expect(
      runPostbox(['up', '--verification-config', executorConfigFile], runner.env, makeIo().io),
    ).rejects.toThrow(/cannot cohabit with provider profiles/);

    // Real Ed25519 private key in signer file must also never leak in error message
    const { privateKey } = generateKeyPairSync('ed25519');
    const realSignerFile = join(runner.opsDir, 'real-signer.pem');
    const realPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    writePrivate(realSignerFile, realPem);
    const realExecCfg = join(runner.opsDir, 'verifier-executor-real.json');
    writePrivate(
      realExecCfg,
      JSON.stringify({
        version: 1,
        mode: 'verifier_executor',
        scopeId: SCOPE_ID,
        hostId: HOST_ID,
        sandboxBoundaryId: 'linux-cgroup-bwrap-v1',
        manifestDir: join(runner.opsDir, 'manifests'),
        approvedProfileDigests: ['a'.repeat(64)],
        probes: { 'probe:x': { scriptFile: join(runner.opsDir, 'p.js'), sha256: 'b'.repeat(64) } },
        executors: {
          'exec:x': { scriptFile: join(runner.opsDir, 'e.js'), sha256: 'c'.repeat(64) },
        },
        signer: { keyId: 'vk-1', privateKeyFile: realSignerFile },
      }),
    );
    let execErr: unknown;
    try {
      await runPostbox(['up', '--verification-config', realExecCfg], runner.env, makeIo().io);
    } catch (error) {
      execErr = error;
    }
    expect(execErr).toBeInstanceOf(Error);
    expect((execErr as Error).message).not.toContain(realPem.split('\n')[1]!);
    expect((execErr as Error).message).not.toContain('PRIVATE KEY');

    // Conflicting env and flag
    const validFile = join(runner.opsDir, 'valid.json');
    const validFile2 = join(runner.opsDir, 'valid-2.json');
    const validPayload = JSON.stringify({
      version: 1,
      mode: 'producer_defer',
      scopeId: SCOPE_ID,
      hostId: HOST_ID,
    });
    writePrivate(validFile, validPayload);
    writePrivate(validFile2, validPayload);
    await expect(
      runPostbox(
        ['up', '--verification-config', validFile],
        { ...runner.env, POSTBOX_VERIFICATION_CONFIG_FILE: validFile2 },
        makeIo().io,
      ),
    ).rejects.toThrow(/Conflicting verification config/);

    // Duplicate flag & unknown flag & empty env
    await expect(
      runPostbox(
        ['up', '--verification-config', validFile, '--verification-config', validFile],
        runner.env,
        makeIo().io,
      ),
    ).rejects.toThrow(/only be specified once/);
    await expect(runPostbox(['up', '--unknown-flag'], runner.env, makeIo().io)).rejects.toThrow();
    await expect(
      runPostbox(['up'], { ...runner.env, POSTBOX_VERIFICATION_CONFIG_FILE: '' }, makeIo().io),
    ).rejects.toThrow(/POSTBOX_VERIFICATION_CONFIG_FILE/);

    // Malformed JSON containing secret marker -> safe diagnostic
    const malformedFile = join(runner.opsDir, 'malformed.json');
    writePrivate(malformedFile, `{bad "${secretMarker}"`);
    let malformedErr: unknown;
    try {
      await runPostbox(['up', '--verification-config', malformedFile], runner.env, makeIo().io);
    } catch (error) {
      malformedErr = error;
    }
    expect(malformedErr).toBeInstanceOf(Error);
    expect((malformedErr as Error).message).not.toContain(secretMarker);

    // Symlink rejected
    const symlinkFile = join(runner.opsDir, 'symlink.json');
    symlinkSync(validFile, symlinkFile);
    await expect(
      runPostbox(['up', '--verification-config', symlinkFile], runner.env, makeIo().io),
    ).rejects.toThrow(/verification installation:/);

    // Wrong permissions (0644) rejected
    const worldReadableFile = join(runner.opsDir, 'world-readable.json');
    writePrivate(worldReadableFile, validPayload, 0o644);
    await expect(
      runPostbox(['up', '--verification-config', worldReadableFile], runner.env, makeIo().io),
    ).rejects.toThrow(/verification installation:/);

    // Inside POSTBOX_HOME rejected
    const insideHomeFile = join(runner.home, 'inside-verification.json');
    writePrivate(insideHomeFile, validPayload, 0o600);
    await expect(
      runPostbox(['up', '--verification-config', insideHomeFile], runner.env, makeIo().io),
    ).rejects.toThrow(/verification installation:/);

    // Mismatched scopeId / hostId rejected
    const badScopeFile = join(runner.opsDir, 'bad-scope.json');
    writePrivate(
      badScopeFile,
      JSON.stringify({
        version: 1,
        mode: 'producer_defer',
        scopeId: 'other-scope',
        hostId: HOST_ID,
      }),
    );
    await expect(
      runPostbox(['up', '--verification-config', badScopeFile], runner.env, makeIo().io),
    ).rejects.toThrow(/scopeId\/hostId/);

    const badHostFile = join(runner.opsDir, 'bad-host.json');
    writePrivate(
      badHostFile,
      JSON.stringify({
        version: 1,
        mode: 'producer_defer',
        scopeId: SCOPE_ID,
        hostId: 'other-host',
      }),
    );
    await expect(
      runPostbox(['up', '--verification-config', badHostFile], runner.env, makeIo().io),
    ).rejects.toThrow(/scopeId\/hostId/);

    // None of the rejected invocations contacted the coordinator.
    expect(coordinator.requests).toEqual([]);
  });

  it('postbox preflight never loads verification installation or signer even when POSTBOX_VERIFICATION_CONFIG_FILE is set', async () => {
    const root = mkTemp();
    const coordinator = await startFakeCoordinator();
    servers.push(coordinator.server);
    const runner = createRunnerHome(root, coordinator.origin);

    // Point env at a verifier_executor config with a missing signer AND also a completely missing file.
    const badExecutorConfig = join(runner.opsDir, 'preflight-executor.json');
    writePrivate(
      badExecutorConfig,
      JSON.stringify({
        version: 1,
        mode: 'verifier_executor',
        scopeId: SCOPE_ID,
        hostId: HOST_ID,
        sandboxBoundaryId: 'linux-cgroup-bwrap-v1',
        manifestDir: join(runner.opsDir, 'missing-manifests'),
        approvedProfileDigests: ['a'.repeat(64)],
        probes: { 'probe:x': { scriptFile: join(runner.opsDir, 'p.js'), sha256: 'b'.repeat(64) } },
        executors: {
          'exec:x': { scriptFile: join(runner.opsDir, 'e.js'), sha256: 'c'.repeat(64) },
        },
        signer: { keyId: 'vk-1', privateKeyFile: join(runner.opsDir, 'missing-signer.pem') },
      }),
    );

    const out1 = makeIo();
    const code1 = await runPostbox(
      ['preflight'],
      { ...runner.env, POSTBOX_VERIFICATION_CONFIG_FILE: badExecutorConfig },
      out1.io,
    );
    expect(code1).toBe(0);
    expect(out1.stdout()).toContain('Git ready.');

    const out2 = makeIo();
    const code2 = await runPostbox(
      ['preflight'],
      {
        ...runner.env,
        POSTBOX_VERIFICATION_CONFIG_FILE: join(runner.opsDir, 'does-not-exist.json'),
      },
      out2.io,
    );
    expect(code2).toBe(0);
    expect(out2.stdout()).toContain('Git ready.');
    expect(coordinator.requests).toEqual([]);
  });
});

describe('POSTBOX_QA_FULL_SUITE CLI opt-in and fail-closed prerequisites', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  const mkTemp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'postbox-qa-full-suite-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (servers.length) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function expectUpRejected(env: NodeJS.ProcessEnv, pattern: RegExp) {
    let stopped = false;
    const stop = setTimeout(() => {
      if (!stopped) {
        stopped = true;
        process.emit('SIGINT', 'SIGINT');
      }
    }, 300);
    try {
      await expect(runPostbox(['up'], env, makeIo().io)).rejects.toThrow(pattern);
    } finally {
      stopped = true;
      clearTimeout(stop);
    }
  }

  function setRepoScope(home: string, repoScope: string) {
    const cfgPath = join(home, 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    cfg.repoScope = repoScope;
    writePrivate(cfgPath, JSON.stringify(cfg, null, 2), 0o600);
  }

  it('fails closed on invalid POSTBOX_QA_FULL_SUITE values, missing check prerequisites, or non-egv/postbox scope, while defaulting OFF', async () => {
    const root = mkTemp();
    const coordinator = await startFakeCoordinator();
    servers.push(coordinator.server);
    const runner = createRunnerHome(root, coordinator.origin);
    const image = 'a'.repeat(64);
    const depsRoot = join(root, 'deps');
    mkdirSync(depsRoot, { recursive: true });

    // Invalid values reject before contacting coordinator even on egv/postbox with valid check vars.
    setRepoScope(runner.home, 'egv/postbox');
    for (const bad of ['0', 'true', 'yes', '2', ' 1 ']) {
      await expectUpRejected(
        {
          ...runner.env,
          POSTBOX_CHECK_IMAGE: image,
          POSTBOX_CHECK_DEPS_ROOT: depsRoot,
          POSTBOX_QA_FULL_SUITE: bad,
        },
        /POSTBOX_QA_FULL_SUITE/,
      );
    }

    // Missing either prerequisite fails closed.
    await expectUpRejected({ ...runner.env, POSTBOX_QA_FULL_SUITE: '1' }, /POSTBOX_QA_FULL_SUITE/);
    await expectUpRejected(
      { ...runner.env, POSTBOX_CHECK_IMAGE: image, POSTBOX_QA_FULL_SUITE: '1' },
      /POSTBOX_CHECK|POSTBOX_QA_FULL_SUITE|Postbox check/i,
    );
    await expectUpRejected(
      { ...runner.env, POSTBOX_CHECK_DEPS_ROOT: depsRoot, POSTBOX_QA_FULL_SUITE: '1' },
      /POSTBOX_CHECK|POSTBOX_QA_FULL_SUITE|Postbox check/i,
    );

    // Non-egv/postbox scope fails closed even with both check vars.
    setRepoScope(runner.home, 'acme/other');
    await expectUpRejected(
      {
        ...runner.env,
        POSTBOX_CHECK_IMAGE: image,
        POSTBOX_CHECK_DEPS_ROOT: depsRoot,
        POSTBOX_QA_FULL_SUITE: '1',
      },
      /egv\/postbox/,
    );
    expect(coordinator.requests).toEqual([]);

    // Empty string defaults OFF cleanly on non-egv/postbox without check vars.
    await runUpUntilRegistered(['up'], { ...runner.env, POSTBOX_QA_FULL_SUITE: '' }, coordinator);

    // Valid egv/postbox + both check vars + POSTBOX_QA_FULL_SUITE=1 registers cleanly.
    setRepoScope(runner.home, 'egv/postbox');
    await runUpUntilRegistered(
      ['up'],
      {
        ...runner.env,
        POSTBOX_CHECK_IMAGE: image,
        POSTBOX_CHECK_DEPS_ROOT: depsRoot,
        POSTBOX_QA_FULL_SUITE: '1',
      },
      coordinator,
    );
  });
});
