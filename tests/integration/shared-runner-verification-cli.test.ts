import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  computeInputsDigest,
  computeProfileDigest,
  type ApprovedProfileManifest,
} from '../../src/adapters/verification-profiles';

const capturedTransportOptions: Array<{
  command: string;
  args?: string[];
  env?: Record<string, string>;
}> = [];

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@modelcontextprotocol/sdk/client/stdio.js')>();
  class SpyStdioClientTransport extends actual.StdioClientTransport {
    constructor(server: ConstructorParameters<typeof actual.StdioClientTransport>[0]) {
      capturedTransportOptions.push({
        command: server.command,
        args: server.args ? [...server.args] : undefined,
        env: server.env ? { ...server.env } : undefined,
      });
      super(server);
    }
  }
  return {
    ...actual,
    StdioClientTransport: SpyStdioClientTransport,
  };
});

import { runSharedMcp } from '../../src/cli/shared-mcp';
import { runSharedRunner } from '../../src/cli/shared-runner';
import { readSharedRunnerConfiguration } from '../../src/mcp/shared-bridge';

const createdDirs: string[] = [];
const activeServers: Server[] = [];

function makePrivateDir(prefix: string, mode = 0o700): string {
  const dir = mkdtempSync(join(tmpdir(), `pb-srcli-${prefix}-`));
  chmodSync(dir, mode);
  createdDirs.push(dir);
  return dir;
}

function writePrivateFile(path: string, content: string | Buffer, mode = 0o600): void {
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function isExecutableFile(binPath: string): boolean {
  try {
    const st = statSync(binPath);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function hasRealLinuxSandboxPrereqs(): boolean {
  if (process.platform !== 'linux') return false;
  if (!isExecutableFile('/usr/bin/bwrap')) return false;
  if (!isExecutableFile('/usr/bin/systemd-run')) return false;
  if (!isExecutableFile('/usr/bin/systemctl')) return false;
  if (!process.env.DBUS_SESSION_BUS_ADDRESS || !process.env.XDG_RUNTIME_DIR) return false;
  return true;
}

const REAL_SANDBOX_AVAILABLE = hasRealLinuxSandboxPrereqs();

function makeEd25519PrivatePem(): string {
  return generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
}

const PROBE_SOURCE = `
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const stdin = JSON.parse(readFileSync(0, 'utf8'));
const digest = createHash('sha256')
  .update(JSON.stringify({ probe: 'synth.cli.probe', inputs: stdin.inputs }))
  .digest('hex');
process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: digest }));
`;

const EXECUTOR_SOURCE = `
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const stdin = JSON.parse(readFileSync(0, 'utf8'));
const digest = createHash('sha256')
  .update(JSON.stringify({ check: stdin.checkId, bundleDigest: stdin.bundleDigest }))
  .digest('hex');
process.stdout.write(
  JSON.stringify({
    outcome: 'pass',
    reason: 'verified_pass',
    evidence: [{ kind: 'synth_report', digests: { output: digest } }],
  }),
);
`;

function initGitWorkspace(dir: string, repositoryId: string): void {
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'config', '--local', 'postbox.repositoryId', repositoryId]);
  execFileSync('git', ['-C', dir, 'config', '--local', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', dir, 'config', '--local', 'user.name', 'Test User']);
  writeFileSync(join(dir, 'README.md'), 'synthetic\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init']);
}

function buildSyntheticManifest(): ApprovedProfileManifest {
  const inputs = { mode: 'cli-smoke', version: 1 };
  const body: Omit<ApprovedProfileManifest, 'profileDigest'> = {
    checkId: 'synth.cli.qa.check',
    profileVersion: '1.0.0',
    inputs,
    inputsDigest: computeInputsDigest(inputs),
    requiredCapabilities: ['linux-sandbox'],
    resourceBounds: {
      timeoutMs: 10_000,
      memoryMb: 256,
      cpus: 1,
      pidsLimit: 64,
      maxOutputBytes: 16_384,
    },
    isolation: {
      network: 'none',
      readOnlyInput: true,
      scratchMode: 'disposable_outside_checkout',
      noGitMetadata: true,
      noHostCredentials: true,
      sandboxBoundary: 'linux-cgroup-bwrap-v1',
    },
    expectedEvidence: [{ kind: 'synth_report', requiredDigests: ['output'] }],
    probeRef: 'probe.synth-cli',
    executorRef: 'exec.synth-cli',
  };
  return { ...body, profileDigest: computeProfileDigest(body) };
}

interface FakeCoordinator {
  url: string;
  registrations: Array<Record<string, unknown>>;
  waitForRegistration: (timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function startFakeCoordinator(): Promise<FakeCoordinator> {
  const registrations: Array<Record<string, unknown>> = [];
  let onRegister: ((body: Record<string, unknown>) => void) | undefined;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const sendJson = (payload: unknown) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/v1/shared/hosts/register') {
        registrations.push(body);
        const session = {
          sessionId: 'sess-synth-1',
          scopeId: String(body.scopeId ?? 'scope-cli-1'),
          userId: 'user-synth',
          poolId: 'pool-synth',
          hostId: String(body.hostId ?? 'host-cli-1'),
          agentId: String(body.agentId ?? 'agent-cli-1'),
          generation: 0,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          status: 'active',
          roles: Array.isArray(body.roles) ? body.roles : [],
          ...(Array.isArray(body.readiness) ? { readiness: body.readiness } : {}),
          ...(Array.isArray(body.protocolCapabilities)
            ? { protocolCapabilities: body.protocolCapabilities }
            : {}),
        };
        sendJson(session);
        if (onRegister) {
          const cb = onRegister;
          onRegister = undefined;
          cb(body);
        }
        return;
      }
      if (req.url === '/v1/shared/hosts/heartbeat') {
        sendJson({
          sessionId: 'sess-synth-1',
          scopeId: String(body.scopeId ?? 'scope-cli-1'),
          userId: 'user-synth',
          poolId: 'pool-synth',
          hostId: String(body.hostId ?? 'host-cli-1'),
          agentId: String(body.agentId ?? 'agent-cli-1'),
          generation: 0,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          status: 'active',
          roles: [],
        });
        return;
      }
      if (req.url === '/v1/shared/verification/inbox') {
        sendJson({ scopeId: String(body.scopeId ?? 'scope-cli-1'), items: [] });
        return;
      }
      if (req.url === '/v1/shared/inbox') {
        sendJson({ deliveries: [] });
        return;
      }
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'not found', correlationId: 'c1' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(server);
  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}`;

  return {
    url,
    registrations,
    waitForRegistration(timeoutMs = 15_000) {
      if (registrations.length > 0) {
        return Promise.resolve(registrations[0]!);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          onRegister = undefined;
          reject(new Error('timed out waiting for host_register'));
        }, timeoutMs);
        onRegister = (body) => {
          clearTimeout(timer);
          resolve(body);
        };
      });
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

interface CliFixture {
  rootDir: string;
  workspaceDir: string;
  scratchParent: string;
  bearerToken: string;
  credentialFile: string;
  signerKeyPem: string;
  signerFile: string;
  fakeProviderScript: string;
  manifest: ApprovedProfileManifest;
  verifierConfigFile: string;
  producerDeferConfigFile: string;
  writeRunnerConfig: (
    coordinatorUrl: string,
    options: {
      profiles: 'empty' | 'provider';
      capabilities?: string[];
      scopeId?: string;
      hostId?: string;
      fileName?: string;
    },
  ) => string;
}

function createCliFixture(): CliFixture {
  const rootDir = makePrivateDir('root');
  const workspaceDir = makePrivateDir('ws');
  const scratchParent = makePrivateDir('scratch');
  const manifestDir = join(rootDir, 'manifests');
  const packDir = join(rootDir, 'pack');
  mkdirSync(manifestDir, { mode: 0o700 });
  mkdirSync(packDir, { mode: 0o700 });

  initGitWorkspace(workspaceDir, '123456');

  const bearerToken = 'cli-secret-bearer-token-987654321';
  const credentialFile = join(rootDir, 'bearer.txt');
  writePrivateFile(credentialFile, `${bearerToken}\n`, 0o600);

  const signerKeyPem = makeEd25519PrivatePem();
  const signerFile = join(rootDir, 'verifier-signer.pem');
  writePrivateFile(signerFile, signerKeyPem, 0o600);

  const probeFile = join(packDir, 'probe.mjs');
  const execFile = join(packDir, 'exec.mjs');
  writePrivateFile(probeFile, PROBE_SOURCE, 0o600);
  writePrivateFile(execFile, EXECUTOR_SOURCE, 0o600);

  const fakeProviderScript = join(rootDir, 'fake-provider.mjs');
  writePrivateFile(fakeProviderScript, 'process.exit(0);\n', 0o700);

  const manifest = buildSyntheticManifest();
  writePrivateFile(join(manifestDir, 'synth.json'), JSON.stringify(manifest, null, 2), 0o600);

  const verifierConfigFile = join(rootDir, 'verifier-install.json');
  writePrivateFile(
    verifierConfigFile,
    JSON.stringify({
      version: 1,
      mode: 'verifier_executor',
      scopeId: 'scope-cli-1',
      hostId: 'host-cli-1',
      sandboxBoundaryId: 'linux-cgroup-bwrap-v1',
      manifestDir,
      approvedProfileDigests: [manifest.profileDigest],
      probes: {
        [manifest.probeRef]: {
          scriptFile: probeFile,
          sha256: sha256Hex(PROBE_SOURCE),
        },
      },
      executors: {
        [manifest.executorRef]: {
          scriptFile: execFile,
          sha256: sha256Hex(EXECUTOR_SOURCE),
        },
      },
      signer: {
        keyId: 'verifier-cli-key-1',
        privateKeyFile: signerFile,
      },
      scratchBaseDir: scratchParent,
    }),
    0o600,
  );

  const producerDeferConfigFile = join(rootDir, 'producer-defer.json');
  writePrivateFile(
    producerDeferConfigFile,
    JSON.stringify({
      version: 1,
      mode: 'producer_defer',
      scopeId: 'scope-cli-1',
      hostId: 'host-cli-1',
    }),
    0o600,
  );

  const writeRunnerConfig = (
    coordinatorUrl: string,
    options: {
      profiles: 'empty' | 'provider';
      capabilities?: string[];
      scopeId?: string;
      hostId?: string;
      fileName?: string;
    },
  ): string => {
    const filePath = join(rootDir, options.fileName ?? 'runner.json');
    const profiles =
      options.profiles === 'empty'
        ? []
        : [
            {
              role: 'worker',
              provider: 'synthetic',
              transport: 'cli',
              executable: fakeProviderScript,
              args: [],
              allowedEnvKeys: [],
            },
          ];
    writePrivateFile(
      filePath,
      JSON.stringify({
        coordinatorUrl,
        credentialFile,
        scopeId: options.scopeId ?? 'scope-cli-1',
        hostId: options.hostId ?? 'host-cli-1',
        agentId: 'agent-cli-1',
        capabilities: options.capabilities ?? ['linux-sandbox'],
        artifactOrigins: [],
        maxConcurrent: 1,
        workspaces: [
          { id: 'ws-1', repositoryId: '123456', root: workspaceDir, isolation: 'exclusive' },
        ],
        profiles,
      }),
      0o600,
    );
    return filePath;
  };

  return {
    rootDir,
    workspaceDir,
    scratchParent,
    bearerToken,
    credentialFile,
    signerKeyPem,
    signerFile,
    fakeProviderScript,
    manifest,
    verifierConfigFile,
    producerDeferConfigFile,
    writeRunnerConfig,
  };
}

function assertNoSecrets(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    expect(text).not.toContain(secret);
    const trimmed = secret.trim();
    if (trimmed) expect(text).not.toContain(trimmed);
    const line = secret
      .split(/\r?\n/)
      .find((part) => part.length > 20 && !part.startsWith('-----'));
    if (line) expect(text).not.toContain(line);
  }
}

afterEach(async () => {
  capturedTransportOptions.length = 0;
  vi.restoreAllMocks();
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore cleanup errors.
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe('shared-runner verification CLI integration', () => {
  it('preserves legacy behavior and rejects profiles: [] when --verification-config is omitted', async () => {
    const coord = await startFakeCoordinator();
    const fixture = createCliFixture();
    const emptyConfig = fixture.writeRunnerConfig(coord.url, {
      profiles: 'empty',
      fileName: 'empty-no-optin.json',
    });

    await expect(readSharedRunnerConfiguration(emptyConfig)).rejects.toThrow();
    await expect(runSharedRunner(['--config', emptyConfig])).rejects.toThrow();
    await expect(runSharedMcp(['--config', emptyConfig])).rejects.toThrow();

    const providerConfig = fixture.writeRunnerConfig(coord.url, {
      profiles: 'provider',
      fileName: 'provider-legacy.json',
    });
    const controller = new AbortController();
    const runPromise = runSharedRunner(['--config', providerConfig], controller.signal);
    try {
      const reg = await coord.waitForRegistration();
      expect(reg.protocolCapabilities ?? []).not.toContain('verification-jobs-v1');
      expect(reg.readiness).toBeUndefined();
      expect(reg.capabilities).toEqual(['linux-sandbox']);
    } finally {
      controller.abort();
      await runPromise;
    }
  });

  it('registers producer_defer with verification-jobs-v1, empty readiness, and no signer when profiles are present', async () => {
    const coord = await startFakeCoordinator();
    const fixture = createCliFixture();
    const runnerConfig = fixture.writeRunnerConfig(coord.url, {
      profiles: 'provider',
      capabilities: ['linux-sandbox'],
      fileName: 'provider-defer.json',
    });

    const controller = new AbortController();
    const runPromise = runSharedRunner(
      ['--config', runnerConfig, '--verification-config', fixture.producerDeferConfigFile],
      controller.signal,
    );
    try {
      const reg = await coord.waitForRegistration();
      expect(reg.protocolCapabilities).toContain('verification-jobs-v1');
      expect(reg.readiness).toEqual([]);
      expect(reg.roles).toEqual(['worker']);
      expect(reg.capabilities).toEqual(['linux-sandbox']);
      expect(readdirSync(fixture.scratchParent)).toEqual([]);
    } finally {
      controller.abort();
      await runPromise;
    }
  });

  it.skipIf(!REAL_SANDBOX_AVAILABLE)(
    'runs verifier_executor with profiles: [] over both http and mcp transports, sends real isolated readiness, isolates MCP bridge, and cleans snapshots',
    async () => {
      for (const transport of ['http', 'mcp'] as const) {
        capturedTransportOptions.length = 0;
        const coord = await startFakeCoordinator();
        const fixture = createCliFixture();
        const runnerConfig = fixture.writeRunnerConfig(coord.url, {
          profiles: 'empty',
          capabilities: ['linux-sandbox'],
          fileName: `verifier-${transport}.json`,
        });

        const controller = new AbortController();
        const stderrChunks: string[] = [];
        const stderrSpy = vi
          .spyOn(process.stderr, 'write')
          .mockImplementation((chunk: string | Uint8Array) => {
            stderrChunks.push(String(chunk));
            return true;
          });

        const args = [
          '--config',
          runnerConfig,
          ...(transport === 'mcp' ? ['--coordinator-transport', 'mcp'] : []),
          '--verification-config',
          fixture.verifierConfigFile,
        ];
        const runPromise = runSharedRunner(args, controller.signal);
        try {
          const reg = await coord.waitForRegistration();
          expect(reg.protocolCapabilities).toContain('verification-jobs-v1');
          expect(reg.provider).toBe('verifier');
          expect(reg.roles).toEqual([]);
          // Must NEVER auto-add reserved 'qa' capability.
          expect(reg.capabilities).toEqual(['linux-sandbox']);
          expect(Array.isArray(reg.readiness)).toBe(true);
          const readiness = reg.readiness as Array<Record<string, unknown>>;
          expect(readiness).toHaveLength(1);
          expect(readiness[0]?.checkId).toBe(fixture.manifest.checkId);
          expect(readiness[0]?.profileDigest).toBe(fixture.manifest.profileDigest);

          // While running, managed snapshot directory exists inside scratchParent.
          expect(
            readdirSync(fixture.scratchParent).some((name) =>
              name.startsWith('postbox-verifier-pack-'),
            ),
          ).toBe(true);

          if (transport === 'mcp') {
            expect(capturedTransportOptions).toHaveLength(1);
            const spawned = capturedTransportOptions[0]!;
            const spawnedArgs = spawned.args ?? [];
            expect(spawnedArgs).toContain('--config');
            expect(spawnedArgs).toContain(runnerConfig);
            expect(spawnedArgs).toContain('--allow-empty-profiles');
            expect(spawnedArgs).not.toContain('--verification-config');
            expect(spawnedArgs.join(' ')).not.toContain(fixture.verifierConfigFile);
            expect(spawnedArgs.join(' ')).not.toContain(fixture.signerFile);
            expect(spawned.env).toEqual({ TSX_DISABLE_CACHE: '1' });
          } else {
            expect(capturedTransportOptions).toHaveLength(0);
          }
        } finally {
          controller.abort();
          await runPromise;
          stderrSpy.mockRestore();
        }

        // Snapshots cleaned up on stop.
        expect(readdirSync(fixture.scratchParent)).toEqual([]);
        // Zero secret exposure in runner stderr events.
        assertNoSecrets(stderrChunks.join(''), [fixture.signerKeyPem, fixture.bearerToken]);
      }
    },
  );

  it('rejects fail-closed configurations without secret leakage and cleans up snapshots', async () => {
    const coord = await startFakeCoordinator();
    const fixture = createCliFixture();
    const stderrChunks: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        stderrChunks.push(String(chunk));
        return true;
      });

    try {
      // 1. profiles: [] with producer_defer rejected.
      const emptyConfig = fixture.writeRunnerConfig(coord.url, {
        profiles: 'empty',
        fileName: 'empty-with-defer.json',
      });
      await expect(
        runSharedRunner([
          '--config',
          emptyConfig,
          '--verification-config',
          fixture.producerDeferConfigFile,
        ]),
      ).rejects.toThrow();

      // 2. profiles.length > 0 with verifier_executor rejected (even with missing signer).
      const providerConfig = fixture.writeRunnerConfig(coord.url, {
        profiles: 'provider',
        fileName: 'provider-with-verifier.json',
      });
      await expect(
        runSharedRunner([
          '--config',
          providerConfig,
          '--verification-config',
          fixture.verifierConfigFile,
        ]),
      ).rejects.toThrow();

      // 3. scopeId / hostId mismatch rejected.
      const wrongScope = fixture.writeRunnerConfig(coord.url, {
        profiles: 'empty',
        scopeId: 'wrong-scope',
        fileName: 'wrong-scope.json',
      });
      await expect(
        runSharedRunner([
          '--config',
          wrongScope,
          '--verification-config',
          fixture.verifierConfigFile,
        ]),
      ).rejects.toThrow();

      const wrongHost = fixture.writeRunnerConfig(coord.url, {
        profiles: 'empty',
        hostId: 'wrong-host',
        fileName: 'wrong-host.json',
      });
      await expect(
        runSharedRunner([
          '--config',
          wrongHost,
          '--verification-config',
          fixture.verifierConfigFile,
        ]),
      ).rejects.toThrow();

      // 4. Invalid script SHA-256 pin rejected cleanly and cleans snapshots.
      const badPinFile = join(fixture.rootDir, 'bad-pin.json');
      const parsed = JSON.parse(readFileSync(fixture.verifierConfigFile, 'utf8')) as Record<
        string,
        unknown
      >;
      (parsed.probes as Record<string, { sha256: string }>)[fixture.manifest.probeRef]!.sha256 =
        '0'.repeat(64);
      writePrivateFile(badPinFile, JSON.stringify(parsed), 0o600);
      try {
        await runSharedRunner(['--config', emptyConfig, '--verification-config', badPinFile]);
        expect.unreachable('expected bad pin rejection');
      } catch (err) {
        assertNoSecrets(String(err), [fixture.signerKeyPem, fixture.bearerToken]);
      }
      expect(readdirSync(fixture.scratchParent)).toEqual([]);

      // 5. Invalid/duplicate/unknown/incomplete CLI flags rejected.
      await expect(runSharedRunner(['--config', emptyConfig, '--bogus'])).rejects.toThrow();
      await expect(
        runSharedRunner([
          '--config',
          emptyConfig,
          '--verification-config',
          fixture.verifierConfigFile,
          '--verification-config',
          fixture.verifierConfigFile,
        ]),
      ).rejects.toThrow();
      await expect(
        runSharedRunner(['--config', emptyConfig, '--verification-config']),
      ).rejects.toThrow();
      await expect(
        runSharedMcp(['--config', emptyConfig, '--allow-empty-profiles', '--allow-empty-profiles']),
      ).rejects.toThrow();
      await expect(
        runSharedMcp([
          '--config',
          emptyConfig,
          '--verification-config',
          fixture.verifierConfigFile,
        ]),
      ).rejects.toThrow();

      // 6. Bridge was never spawned on any rejected config.
      expect(capturedTransportOptions).toHaveLength(0);
      // 7. No snapshot or secret leaked.
      expect(existsSync(fixture.scratchParent)).toBe(true);
      expect(readdirSync(fixture.scratchParent)).toEqual([]);
      assertNoSecrets(stderrChunks.join(''), [fixture.signerKeyPem, fixture.bearerToken]);
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
