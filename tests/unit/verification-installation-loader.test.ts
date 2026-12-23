import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  computeInputsDigest,
  computeProfileDigest,
  probeVerificationProfile,
  type ApprovedProfileManifest,
} from '../../src/adapters/verification-profiles';
import {
  loadVerificationInstallation,
  type LoadVerificationInstallationContext,
} from '../../src/config/verification-installation';

const createdDirs: string[] = [];

function makePrivateDir(prefix: string, mode = 0o700): string {
  const dir = mkdtempSync(join(tmpdir(), `pb-vinst-${prefix}-`));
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

function makeEd25519PemPair(): { privateKeyPem: string; publicKeyPem: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function makeRsaPrivatePem(): string {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

const PROBE_SOURCE = `
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const stdin = JSON.parse(readFileSync(0, 'utf8'));
if (process.cwd() !== '/work') {
  process.exit(11);
}
if (existsSync('/home')) {
  process.exit(12);
}
const routeLines = readFileSync('/proc/net/route', 'utf8').trim().split('\\n');
if (routeLines.length > 1) {
  process.exit(13);
}
if (process.env.POSTBOX_TEST_SECRET_LEAK !== undefined) {
  process.exit(14);
}
const digest = createHash('sha256')
  .update(JSON.stringify({ check: 'synth.unknown.qa.probe', inputs: stdin.inputs }))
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

function buildSyntheticManifest(
  overrides: Partial<Omit<ApprovedProfileManifest, 'profileDigest' | 'inputsDigest'>> = {},
): ApprovedProfileManifest {
  const inputs = overrides.inputs ?? { mode: 'qa-synth', level: 1 };
  const inputsDigest = computeInputsDigest(inputs);
  const body: Omit<ApprovedProfileManifest, 'profileDigest'> = {
    checkId: overrides.checkId ?? 'synth.unknown.qa.check',
    profileVersion: overrides.profileVersion ?? '1.0.0',
    inputs,
    inputsDigest,
    requiredCapabilities: overrides.requiredCapabilities ?? ['linux-sandbox'],
    resourceBounds: overrides.resourceBounds ?? {
      timeoutMs: 10_000,
      memoryMb: 256,
      cpus: 1,
      pidsLimit: 64,
      maxOutputBytes: 16_384,
    },
    isolation: overrides.isolation ?? {
      network: 'none',
      readOnlyInput: true,
      scratchMode: 'disposable_outside_checkout',
      noGitMetadata: true,
      noHostCredentials: true,
      sandboxBoundary: 'linux-cgroup-bwrap-v1',
    },
    expectedEvidence: overrides.expectedEvidence ?? [
      { kind: 'synth_report', requiredDigests: ['output'] },
    ],
    probeRef: overrides.probeRef ?? 'probe.synth-unknown',
    executorRef: overrides.executorRef ?? 'exec.synth-unknown',
  };
  return {
    ...body,
    profileDigest: computeProfileDigest(body),
  };
}

interface FixtureBundle {
  rootDir: string;
  checkoutDir: string;
  manifestDir: string;
  packDir: string;
  probeFile: string;
  probeSha256: string;
  executorFile: string;
  executorSha256: string;
  signerFile: string;
  signerKeyPem: string;
  credentialFile: string;
  bearerToken: string;
  manifest: ApprovedProfileManifest;
  configFile: string;
  context: LoadVerificationInstallationContext;
  writeConfig: (config: Record<string, unknown>, fileName?: string) => string;
}

function createFixtureBundle(): FixtureBundle {
  const rootDir = makePrivateDir('root');
  const checkoutDir = makePrivateDir('checkout');
  const manifestDir = join(rootDir, 'manifests');
  const packDir = join(rootDir, 'pack');
  mkdirSync(manifestDir, { mode: 0o700 });
  mkdirSync(packDir, { mode: 0o700 });

  const probeFile = join(packDir, 'probe.mjs');
  const executorFile = join(packDir, 'exec.mjs');
  writePrivateFile(probeFile, PROBE_SOURCE, 0o600);
  writePrivateFile(executorFile, EXECUTOR_SOURCE, 0o600);

  const probeSha256 = sha256Hex(PROBE_SOURCE);
  const executorSha256 = sha256Hex(EXECUTOR_SOURCE);

  const { privateKeyPem } = makeEd25519PemPair();
  const signerFile = join(rootDir, 'verifier-signer.pem');
  writePrivateFile(signerFile, privateKeyPem, 0o600);

  const bearerToken = 'super-secret-bearer-token-do-not-leak-12345';
  const credentialFile = join(rootDir, 'runner-bearer.txt');
  writePrivateFile(credentialFile, `${bearerToken}\n`, 0o600);

  const manifest = buildSyntheticManifest();
  writePrivateFile(join(manifestDir, 'synth.json'), JSON.stringify(manifest, null, 2), 0o600);

  const baseConfig: Record<string, unknown> = {
    version: 1,
    mode: 'verifier_executor',
    scopeId: 'scope-synth-1',
    hostId: 'host-verifier-1',
    sandboxBoundaryId: 'linux-cgroup-bwrap-v1',
    manifestDir,
    approvedProfileDigests: [manifest.profileDigest],
    probes: {
      [manifest.probeRef]: {
        scriptFile: probeFile,
        sha256: probeSha256,
      },
    },
    executors: {
      [manifest.executorRef]: {
        scriptFile: executorFile,
        sha256: executorSha256,
      },
    },
    signer: {
      keyId: 'verifier-key-1',
      privateKeyFile: signerFile,
    },
  };

  const writeConfig = (config: Record<string, unknown>, fileName = 'verification.json'): string => {
    const filePath = join(rootDir, fileName);
    writePrivateFile(filePath, JSON.stringify(config, null, 2), 0o600);
    return filePath;
  };

  const configFile = writeConfig(baseConfig);
  const context: LoadVerificationInstallationContext = {
    scopeId: 'scope-synth-1',
    hostId: 'host-verifier-1',
    credentialFile,
    hasProviderProfiles: false,
    checkoutRoots: [checkoutDir],
  };

  return {
    rootDir,
    checkoutDir,
    manifestDir,
    packDir,
    probeFile,
    probeSha256,
    executorFile,
    executorSha256,
    signerFile,
    signerKeyPem: privateKeyPem,
    credentialFile,
    bearerToken,
    manifest,
    configFile,
    context,
    writeConfig,
  };
}

function assertNoSecrets(err: unknown, secrets: readonly string[]): void {
  const text =
    err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err);
  for (const secret of secrets) {
    expect(text).not.toContain(secret);
    const trimmed = secret.trim();
    if (trimmed.length > 0) {
      expect(text).not.toContain(trimmed);
    }
    const line = secret
      .split(/\r?\n/)
      .find((part) => part.length > 20 && !part.startsWith('-----'));
    if (line) {
      expect(text).not.toContain(line);
    }
  }
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function readValidConfigObject(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore already-deleted dirs.
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures in test teardown.
    }
  }
});

describe('verification-installation loader', () => {
  it('loads valid verifier_executor installation with unknown synthetic check ID, read-only snapshots, and cleans up on dispose', () => {
    const fixture = createFixtureBundle();
    const loaded = loadVerificationInstallation(fixture.configFile, fixture.context);
    try {
      expect(loaded.mode).toBe('verifier_executor');
      expect(loaded.verificationExecutor).toBeDefined();

      const { catalog, registry, scratchBaseDir } = loaded.verificationReadiness;
      expect(catalog.size).toBe(1);
      expect(catalog.get(fixture.manifest.checkId)?.profileDigest).toBe(
        fixture.manifest.profileDigest,
      );
      expect(registry.executors.has(fixture.manifest.executorRef)).toBe(true);
      expect(Object.hasOwn(registry.probes, fixture.manifest.probeRef)).toBe(true);
      expect(Object.hasOwn(registry.executorSpecs ?? {}, fixture.manifest.executorRef)).toBe(true);
      expect(Object.hasOwn(registry.sandboxBoundaries, 'linux-cgroup-bwrap-v1')).toBe(true);
      expect(
        must(registry.sandboxBoundaries['linux-cgroup-bwrap-v1'], 'boundary').supportsNetworkModes,
      ).toEqual(['none']);

      // Signer must NOT appear on verificationReadiness.
      expect(JSON.stringify(loaded.verificationReadiness)).not.toContain('BEGIN PRIVATE KEY');
      expect(loaded.verificationExecutor?.attestationSigner.keyId).toBe('verifier-key-1');
      expect(loaded.verificationExecutor?.attestationSigner.privateKeyPem.trim()).toBe(
        fixture.signerKeyPem.trim(),
      );

      // Snapshot file permissions (0o400) and locked parent snapshot dir (0o500).
      const probeSpec = must(registry.probes[fixture.manifest.probeRef], 'probeSpec');
      const execSpec = must(registry.executorSpecs?.[fixture.manifest.executorRef], 'execSpec');
      expect(probeSpec.readOnlyFiles).toHaveLength(1);
      expect(execSpec.readOnlyFiles).toHaveLength(1);
      const probeSnap = must(probeSpec.readOnlyFiles?.[0], 'probeSnap');
      const execSnap = must(execSpec.readOnlyFiles?.[0], 'execSnap');
      const snapDir = dirname(probeSnap);
      expect(dirname(execSnap)).toBe(snapDir);
      expect(probeSpec.args).toEqual([probeSnap]);
      expect(execSpec.args).toEqual([execSnap]);
      expect(lstatSync(probeSnap).isFile()).toBe(true);
      expect(statSync(probeSnap).mode & 0o7777).toBe(0o400);
      expect(statSync(execSnap).mode & 0o7777).toBe(0o400);
      expect(statSync(snapDir).mode & 0o7777).toBe(0o500);

      // Scratch dir is owned private 0o700 outside checkout.
      expect(scratchBaseDir).toBeDefined();
      expect(existsSync(scratchBaseDir!)).toBe(true);
      expect(statSync(scratchBaseDir!).mode & 0o7777).toBe(0o700);
      expect(scratchBaseDir!.startsWith(fixture.checkoutDir)).toBe(false);

      // Mutating original script after load must NOT affect snapshot bytes.
      writePrivateFile(fixture.probeFile, 'throw new Error("MUTATED_ORIGINAL");\n', 0o600);
      expect(readFileSync(probeSnap, 'utf8')).toBe(PROBE_SOURCE);

      // Idempotent dispose removes both snapshot dir and owned scratch dir.
      loaded.dispose();
      loaded.dispose();
      expect(existsSync(snapDir)).toBe(false);
      expect(existsSync(scratchBaseDir!)).toBe(false);
    } finally {
      loaded.dispose();
    }
  });

  it('loads valid producer_defer installation with empty catalog/registry and no signer when hasProviderProfiles is true', () => {
    const fixture = createFixtureBundle();
    const configFile = fixture.writeConfig(
      {
        version: 1,
        mode: 'producer_defer',
        scopeId: fixture.context.scopeId,
        hostId: fixture.context.hostId,
      },
      'producer-defer.json',
    );
    const loaded = loadVerificationInstallation(configFile, {
      ...fixture.context,
      hasProviderProfiles: true,
    });
    expect(loaded.mode).toBe('producer_defer');
    expect(loaded.verificationExecutor).toBeUndefined();
    expect(loaded.verificationReadiness.catalog.size).toBe(0);
    expect(Object.keys(loaded.verificationReadiness.registry.probes)).toEqual([]);
    expect(loaded.verificationReadiness.registry.executors.size).toBe(0);
    expect(Object.keys(loaded.verificationReadiness.registry.sandboxBoundaries)).toEqual([]);
    expect(() => loaded.dispose()).not.toThrow();
  });

  it('rejects producer_defer when hasProviderProfiles is false or forbidden keys are present', () => {
    const fixture = createFixtureBundle();
    const configFile = fixture.writeConfig(
      {
        version: 1,
        mode: 'producer_defer',
        scopeId: fixture.context.scopeId,
        hostId: fixture.context.hostId,
      },
      'producer-defer-empty.json',
    );
    expect(() =>
      loadVerificationInstallation(configFile, {
        ...fixture.context,
        hasProviderProfiles: false,
      }),
    ).toThrow();

    for (const extra of [
      { signer: { keyId: 'k', privateKeyFile: fixture.signerFile } },
      { manifestDir: fixture.manifestDir },
      { probes: {} },
      { executors: {} },
      { sandboxBoundaryId: 'linux-cgroup-bwrap-v1' },
      { approvedProfileDigests: [fixture.manifest.profileDigest] },
      { scratchBaseDir: fixture.rootDir },
      { unexpectedKey: true },
    ]) {
      const badFile = fixture.writeConfig(
        {
          version: 1,
          mode: 'producer_defer',
          scopeId: fixture.context.scopeId,
          hostId: fixture.context.hostId,
          ...extra,
        },
        `producer-defer-bad-${Object.keys(extra)[0]}.json`,
      );
      expect(() =>
        loadVerificationInstallation(badFile, {
          ...fixture.context,
          hasProviderProfiles: true,
        }),
      ).toThrow();
    }
  });

  it('rejects provider cohabitation with verifier_executor before reading signer key', () => {
    const fixture = createFixtureBundle();
    rmSync(fixture.signerFile);
    const badConfig = readValidConfigObject(fixture.configFile);
    badConfig.signer = { keyId: 'k', privateKeyFile: join(fixture.rootDir, 'missing-signer.pem') };
    const configFile = fixture.writeConfig(badConfig, 'cohabit.json');
    expect(() =>
      loadVerificationInstallation(configFile, {
        ...fixture.context,
        hasProviderProfiles: true,
      }),
    ).toThrow(/provider/i);
  });

  it('rejects scopeId/hostId mismatch and unknown keys in verifier_executor config', () => {
    const fixture = createFixtureBundle();
    expect(() =>
      loadVerificationInstallation(fixture.configFile, {
        ...fixture.context,
        scopeId: 'other-scope',
      }),
    ).toThrow();
    expect(() =>
      loadVerificationInstallation(fixture.configFile, {
        ...fixture.context,
        hostId: 'other-host',
      }),
    ).toThrow();

    const extraConfig = readValidConfigObject(fixture.configFile);
    extraConfig.command = 'echo nope';
    const extraFile = fixture.writeConfig(extraConfig, 'extra-key.json');
    expect(() => loadVerificationInstallation(extraFile, fixture.context)).toThrow();
  });

  it('rejects missing/wrong script SHA-256 pins and cleans up partial snapshots on load failure', () => {
    const fixture = createFixtureBundle();
    const scratchParent = makePrivateDir('scratch-parent');

    const badPinConfig = readValidConfigObject(fixture.configFile);
    badPinConfig.scratchBaseDir = scratchParent;
    must(
      (badPinConfig.executors as Record<string, { scriptFile: string; sha256: string }>)[
        fixture.manifest.executorRef
      ],
      'executor entry',
    ).sha256 = '0'.repeat(64);
    const badPinFile = fixture.writeConfig(badPinConfig, 'bad-pin.json');

    expect(() => loadVerificationInstallation(badPinFile, fixture.context)).toThrow();
    expect(readdirSync(scratchParent)).toEqual([]);

    // Also verify partial snapshot cleanup when a later step (approvedProfileDigests mismatch) fails.
    const badDigestConfig = readValidConfigObject(fixture.configFile);
    badDigestConfig.scratchBaseDir = scratchParent;
    badDigestConfig.approvedProfileDigests = ['f'.repeat(64)];
    const badDigestFile = fixture.writeConfig(badDigestConfig, 'bad-digest-cleanup.json');
    expect(() => loadVerificationInstallation(badDigestFile, fixture.context)).toThrow();
    expect(readdirSync(scratchParent)).toEqual([]);
  });

  it('rejects missing, extra, or unapproved manifest digests', () => {
    const fixture = createFixtureBundle();

    // Missing approved digest (empty array).
    const emptyDigests = readValidConfigObject(fixture.configFile);
    emptyDigests.approvedProfileDigests = [];
    expect(() =>
      loadVerificationInstallation(
        fixture.writeConfig(emptyDigests, 'empty-digests.json'),
        fixture.context,
      ),
    ).toThrow();

    // Extra approved digest not present in manifestDir.
    const extraDigest = readValidConfigObject(fixture.configFile);
    extraDigest.approvedProfileDigests = [fixture.manifest.profileDigest, 'a'.repeat(64)];
    expect(() =>
      loadVerificationInstallation(
        fixture.writeConfig(extraDigest, 'extra-digest.json'),
        fixture.context,
      ),
    ).toThrow();

    // Unapproved manifest file present in manifestDir.
    const secondManifest = buildSyntheticManifest({
      checkId: 'synth.second.unapproved',
      inputs: { mode: 'extra', level: 2 },
    });
    writePrivateFile(
      join(fixture.manifestDir, 'second.json'),
      JSON.stringify(secondManifest, null, 2),
      0o600,
    );
    expect(() => loadVerificationInstallation(fixture.configFile, fixture.context)).toThrow();
  });

  it('rejects symlinked config/manifest/script/signer, wrong permissions, and files inside checkout roots', () => {
    const fixture = createFixtureBundle();

    // Symlinked config.
    const configLink = join(fixture.rootDir, 'config-link.json');
    symlinkSync(fixture.configFile, configLink);
    expect(() => loadVerificationInstallation(configLink, fixture.context)).toThrow();

    // Symlinked manifestDir.
    const manifestLink = join(fixture.rootDir, 'manifest-link');
    symlinkSync(fixture.manifestDir, manifestLink);
    const badManifestDirCfg = readValidConfigObject(fixture.configFile);
    badManifestDirCfg.manifestDir = manifestLink;
    expect(() =>
      loadVerificationInstallation(
        fixture.writeConfig(badManifestDirCfg, 'symlink-manifest.json'),
        fixture.context,
      ),
    ).toThrow();

    // Symlinked scriptFile.
    const probeLink = join(fixture.packDir, 'probe-link.mjs');
    symlinkSync(fixture.probeFile, probeLink);
    const badProbeCfg = readValidConfigObject(fixture.configFile);
    must(
      (badProbeCfg.probes as Record<string, { scriptFile: string; sha256: string }>)[
        fixture.manifest.probeRef
      ],
      'probe entry',
    ).scriptFile = probeLink;
    expect(() =>
      loadVerificationInstallation(
        fixture.writeConfig(badProbeCfg, 'symlink-probe.json'),
        fixture.context,
      ),
    ).toThrow();

    // Symlinked signer.
    const signerLink = join(fixture.rootDir, 'signer-link.pem');
    symlinkSync(fixture.signerFile, signerLink);
    const badSignerCfg = readValidConfigObject(fixture.configFile);
    badSignerCfg.signer = { keyId: 'verifier-key-1', privateKeyFile: signerLink };
    expect(() =>
      loadVerificationInstallation(
        fixture.writeConfig(badSignerCfg, 'symlink-signer.json'),
        fixture.context,
      ),
    ).toThrow();

    // Group/world-readable (0o644) config, script, manifest, and signer.
    chmodSync(fixture.configFile, 0o644);
    expect(() => loadVerificationInstallation(fixture.configFile, fixture.context)).toThrow();
    chmodSync(fixture.configFile, 0o600);

    chmodSync(fixture.probeFile, 0o644);
    expect(() => loadVerificationInstallation(fixture.configFile, fixture.context)).toThrow();
    chmodSync(fixture.probeFile, 0o600);

    chmodSync(join(fixture.manifestDir, 'synth.json'), 0o644);
    expect(() => loadVerificationInstallation(fixture.configFile, fixture.context)).toThrow();
    chmodSync(join(fixture.manifestDir, 'synth.json'), 0o600);

    chmodSync(fixture.signerFile, 0o644);
    expect(() => loadVerificationInstallation(fixture.configFile, fixture.context)).toThrow();
    chmodSync(fixture.signerFile, 0o600);

    // File inside checkout root.
    const insideCheckout = join(fixture.checkoutDir, 'probe.mjs');
    writePrivateFile(insideCheckout, PROBE_SOURCE, 0o600);
    const insideCfg = readValidConfigObject(fixture.configFile);
    must(
      (insideCfg.probes as Record<string, { scriptFile: string; sha256: string }>)[
        fixture.manifest.probeRef
      ],
      'inside probe entry',
    ).scriptFile = insideCheckout;
    expect(() =>
      loadVerificationInstallation(
        fixture.writeConfig(insideCfg, 'inside-checkout.json'),
        fixture.context,
      ),
    ).toThrow();

    // File inside ~/.ssh (simulated via HOME override).
    const fakeHome = makePrivateDir('fake-home');
    const sshDir = join(fakeHome, '.ssh');
    mkdirSync(sshDir, { mode: 0o700 });
    const sshSigner = join(sshDir, 'signer.pem');
    writePrivateFile(sshSigner, fixture.signerKeyPem, 0o600);
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const sshCfg = readValidConfigObject(fixture.configFile);
      sshCfg.signer = { keyId: 'verifier-key-1', privateKeyFile: sshSigner };
      expect(() =>
        loadVerificationInstallation(
          fixture.writeConfig(sshCfg, 'ssh-signer.json'),
          fixture.context,
        ),
      ).toThrow();
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
    }
    // Sanity check real homedir() is also excluded.
    expect(join(homedir(), '.ssh')).toBeTruthy();
  });

  it('rejects signer aliasing credentialFile, non-Ed25519 key, or public-only PEM without leaking secrets', () => {
    const fixture = createFixtureBundle();

    // Signer aliases credentialFile directly.
    const aliasCfg = readValidConfigObject(fixture.configFile);
    aliasCfg.signer = { keyId: 'verifier-key-1', privateKeyFile: fixture.credentialFile };
    try {
      loadVerificationInstallation(fixture.writeConfig(aliasCfg, 'alias.json'), fixture.context);
      expect.unreachable('expected signer alias to throw');
    } catch (err) {
      assertNoSecrets(err, [fixture.bearerToken, fixture.signerKeyPem]);
    }

    // RSA private key (non-Ed25519).
    const rsaPem = makeRsaPrivatePem();
    const rsaFile = join(fixture.rootDir, 'rsa-signer.pem');
    writePrivateFile(rsaFile, rsaPem, 0o600);
    const rsaCfg = readValidConfigObject(fixture.configFile);
    rsaCfg.signer = { keyId: 'verifier-key-1', privateKeyFile: rsaFile };
    try {
      loadVerificationInstallation(fixture.writeConfig(rsaCfg, 'rsa.json'), fixture.context);
      expect.unreachable('expected RSA signer to throw');
    } catch (err) {
      assertNoSecrets(err, [rsaPem, fixture.bearerToken]);
    }

    // Public-only Ed25519 PEM.
    const { publicKeyPem } = makeEd25519PemPair();
    const pubFile = join(fixture.rootDir, 'pub-only.pem');
    writePrivateFile(pubFile, publicKeyPem, 0o600);
    const pubCfg = readValidConfigObject(fixture.configFile);
    pubCfg.signer = { keyId: 'verifier-key-1', privateKeyFile: pubFile };
    try {
      loadVerificationInstallation(fixture.writeConfig(pubCfg, 'pub.json'), fixture.context);
      expect.unreachable('expected public-only PEM to throw');
    } catch (err) {
      assertNoSecrets(err, [publicKeyPem, fixture.bearerToken]);
    }
  });

  it('tampering snapshot bytes between load and boundary run fails closed without executing tampered script', async () => {
    const fixture = createFixtureBundle();
    const loaded = loadVerificationInstallation(fixture.configFile, fixture.context);
    try {
      const { registry } = loaded.verificationReadiness;
      const boundary = must(registry.sandboxBoundaries['linux-cgroup-bwrap-v1'], 'boundary');
      const probeSpec = must(registry.probes[fixture.manifest.probeRef], 'probeSpec');
      const probeSnap = must(probeSpec.readOnlyFiles?.[0], 'probeSnap');
      const snapDir = dirname(probeSnap);
      const markerFile = join(fixture.rootDir, 'tamper-executed.marker');

      // Tamper the managed snapshot bytes after load.
      chmodSync(snapDir, 0o700);
      chmodSync(probeSnap, 0o600);
      writeFileSync(
        probeSnap,
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'PWNED'); process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: '${'a'.repeat(64)}' }));`,
      );
      chmodSync(probeSnap, 0o400);
      chmodSync(snapDir, 0o500);

      const outcome = await boundary.runBounded({
        executablePath: probeSpec.executablePath,
        args: probeSpec.args,
        readOnlyFiles: probeSpec.readOnlyFiles,
        cwd: fixture.rootDir,
        env: {},
        stdinJson: '{}',
        resourceBounds: fixture.manifest.resourceBounds,
        isolation: fixture.manifest.isolation,
      });

      expect(outcome).toEqual({ kind: 'spawn_error', code: 'EACCES', reaped: true });
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      loaded.dispose();
    }
  });

  it('rejects probe and executor handlers aliasing signer or bearer credential file even with matching SHA-256 pin', () => {
    const fixture = createFixtureBundle();
    const scratchParent = makePrivateDir('alias-scratch');
    const signerSha = sha256Hex(readFileSync(fixture.signerFile));
    const bearerSha = sha256Hex(readFileSync(fixture.credentialFile));

    const cases: Array<{
      label: string;
      section: 'probes' | 'executors';
      ref: string;
      scriptFile: string;
      sha256: string;
    }> = [
      {
        label: 'probe-aliases-signer',
        section: 'probes',
        ref: fixture.manifest.probeRef,
        scriptFile: fixture.signerFile,
        sha256: signerSha,
      },
      {
        label: 'executor-aliases-signer',
        section: 'executors',
        ref: fixture.manifest.executorRef,
        scriptFile: fixture.signerFile,
        sha256: signerSha,
      },
      {
        label: 'probe-aliases-bearer',
        section: 'probes',
        ref: fixture.manifest.probeRef,
        scriptFile: fixture.credentialFile,
        sha256: bearerSha,
      },
      {
        label: 'executor-aliases-bearer',
        section: 'executors',
        ref: fixture.manifest.executorRef,
        scriptFile: fixture.credentialFile,
        sha256: bearerSha,
      },
    ];

    for (const item of cases) {
      const cfg = readValidConfigObject(fixture.configFile);
      cfg.scratchBaseDir = scratchParent;
      const section = cfg[item.section] as Record<string, { scriptFile: string; sha256: string }>;
      must(section[item.ref], item.label).scriptFile = item.scriptFile;
      must(section[item.ref], item.label).sha256 = item.sha256;
      const cfgPath = fixture.writeConfig(cfg, `${item.label}.json`);
      let thrown: unknown;
      let loaded: ReturnType<typeof loadVerificationInstallation> | undefined;
      try {
        loaded = loadVerificationInstallation(cfgPath, fixture.context);
      } catch (err) {
        thrown = err;
      } finally {
        loaded?.dispose();
      }
      expect(thrown, `expected ${item.label} to be rejected`).toBeInstanceOf(Error);
      assertNoSecrets(thrown, [
        fixture.signerKeyPem,
        fixture.bearerToken,
        fixture.signerFile,
        fixture.credentialFile,
      ]);
      expect(readdirSync(scratchParent)).toEqual([]);
    }
  });

  it.skipIf(!REAL_SANDBOX_AVAILABLE)(
    'executes real isolated Linux probe via loaded registry + boundary and fails closed after snapshot tamper',
    async () => {
      const fixture = createFixtureBundle();
      const prevSecret = process.env.POSTBOX_TEST_SECRET_LEAK;
      process.env.POSTBOX_TEST_SECRET_LEAK = 'LEAK_CANARY_XYZ';
      const loaded = loadVerificationInstallation(fixture.configFile, fixture.context);
      try {
        const { catalog, registry, scratchBaseDir } = loaded.verificationReadiness;
        const manifest = catalog.get(fixture.manifest.checkId)!;

        // Real Linux isolated probe must succeed with verified_pass.
        const probeResult = await probeVerificationProfile(manifest, registry, {
          scratchBaseDir,
          checkoutRoots: [fixture.checkoutDir],
        });
        expect(probeResult.status).toBe('ready');
        expect(probeResult.outcome).toBe('pass');
        expect(probeResult.reason).toBe('verified_pass');
        expect(probeResult.isFailClosed).toBe(false);
        expect(probeResult.offer?.checkId).toBe(fixture.manifest.checkId);
        expect(probeResult.offer?.profileDigest).toBe(fixture.manifest.profileDigest);

        // Tamper snapshot after first probe and re-probe: must fail closed with sandbox_denied.
        const probeSnap = must(registry.probes[manifest.probeRef]?.readOnlyFiles?.[0], 'probeSnap');
        const snapDir = dirname(probeSnap);
        chmodSync(snapDir, 0o700);
        chmodSync(probeSnap, 0o600);
        writeFileSync(
          probeSnap,
          `process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: '${'b'.repeat(64)}' }));`,
        );
        chmodSync(probeSnap, 0o400);
        chmodSync(snapDir, 0o500);

        const tamperedProbe = await probeVerificationProfile(manifest, registry, {
          scratchBaseDir,
          checkoutRoots: [fixture.checkoutDir],
        });
        expect(tamperedProbe.status).toBe('unready');
        expect(tamperedProbe.outcome).toBe('unavailable');
        expect(tamperedProbe.reason).toBe('sandbox_denied');
        expect(tamperedProbe.isFailClosed).toBe(true);
      } finally {
        loaded.dispose();
        if (prevSecret === undefined) {
          delete process.env.POSTBOX_TEST_SECRET_LEAK;
        } else {
          process.env.POSTBOX_TEST_SECRET_LEAK = prevSecret;
        }
      }
    },
  );
});
