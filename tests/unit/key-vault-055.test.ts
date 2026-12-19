import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeClock } from '../../src/domain/clock';
import {
  VAULT_API_KEY_PROVIDERS,
  VAULT_UPSTREAM_PRESETS,
  type VaultApiKeyProvider,
} from '../../src/domain/credential-plane';
import { PostboxError } from '../../src/domain/errors';
import {
  KeyVaultService,
  openVaultApiKey,
  sealVaultApiKey,
  vaultKeyAad,
  type KeyVaultOptions,
  type VaultUsageInput,
} from '../../src/services/key-vault';
import { SCHEMA_SQL } from '../../src/store/sqlite/schema';

/**
 * Spec 055 FR-001 / FR-002: AES-256-GCM key vault, SSRF-hardened upstream
 * presets, cooldown/budget tracking. Every assertion guards one of two
 * invariants: no plaintext ever reaches SQLite, a result, or an error; and a
 * key leaves rotation the instant it is disabled, cooling, budget-capped,
 * invalid, or revoked.
 */

const START = new Date('2026-03-15T10:00:00.000Z');
const NEXT_MIDNIGHT = '2026-03-16T00:00:00.000Z';
const ALICE = { ownerGithubUserId: '101', ownerGithubLogin: 'alice' };
const BOB = { ownerGithubUserId: '202', ownerGithubLogin: 'bob' };
const KEY_A = 'sk-glm-alice-7f3a9c2e1b8d4e6f';
const KEY_B = 'sk-glm-bob-0c1d2e3f4a5b6c7d';
const KEY_C = 'sk-glm-carol-9a8b7c6d5e4f3g2h';
const MASTER_KEY = Buffer.from('00'.repeat(31) + '01', 'hex');

let root: string;
let db: Database.Database;
let clock: FakeClock;
let keyPath: string;

/** Run `fn` and return whatever it threw, so the typed code can be asserted. */
function capture(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err;
  }
}

function errorCode(err: unknown): string | undefined {
  return err instanceof PostboxError ? err.code : undefined;
}

function writeKeyFile(bytes: Buffer, mode = 0o600): void {
  writeFileSync(keyPath, bytes);
  chmodSync(keyPath, mode);
}

function makeService(options: Partial<KeyVaultOptions> = {}): KeyVaultService {
  return new KeyVaultService({ vaultKeyPath: keyPath, database: db, clock, ...options });
}

function rowOf(keyId: string): Record<string, unknown> {
  return db.prepare('SELECT * FROM vault_api_keys WHERE key_id = ?').get(keyId) as Record<
    string,
    unknown
  >;
}

function dumpDatabase(): string {
  return JSON.stringify({
    keys: db.prepare('SELECT * FROM vault_api_keys').all(),
    usage: db.prepare('SELECT * FROM vault_key_usage').all(),
  });
}

/** No window of 12+ characters of the key may survive anywhere (the last-4 fingerprint may). */
function expectNoKeyMaterial(haystack: string, apiKey: string): void {
  expect(haystack).not.toContain(apiKey);
  for (let i = 0; i + 12 <= apiKey.length; i++)
    expect(haystack).not.toContain(apiKey.slice(i, i + 12));
}

async function addKey(
  service: KeyVaultService,
  provider: VaultApiKeyProvider,
  apiKey: string,
  extra: Partial<Parameters<KeyVaultService['add']>[0]> = {},
  options: { probe?: boolean } = {},
): Promise<string> {
  const record = await service.add(
    {
      provider,
      apiKey,
      ownerGithubUserId: ALICE.ownerGithubUserId,
      ownerGithubLogin: ALICE.ownerGithubLogin,
      ...extra,
    },
    options,
  );
  return record.keyId;
}

function selectedIds(service: KeyVaultService, provider: VaultApiKeyProvider, rounds: number) {
  const counts = new Map<string, number>();
  for (let i = 0; i < rounds; i++) {
    const { record } = service.selectHealthyKey(provider);
    counts.set(record.keyId, (counts.get(record.keyId) ?? 0) + 1);
  }
  return counts;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'key-vault-055-')));
  db = new Database(':memory:');
  db.exec(SCHEMA_SQL);
  clock = new FakeClock(START);
  keyPath = join(root, 'vault.key');
  writeKeyFile(MASTER_KEY);
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe('vault.key master key file', () => {
  it('generates a 0600 32-byte key when initialization is configured and the file is missing', () => {
    rmSync(keyPath);
    makeService({ initializeKeyFile: true });
    const stat = lstatSync(keyPath);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(readFileSync(keyPath)).toHaveLength(32);
    // A second service over the same path reuses the generated key.
    const generated = readFileSync(keyPath);
    makeService();
    expect(readFileSync(keyPath).equals(generated)).toBe(true);
  });

  it('refuses a missing key file when initialization is not configured', () => {
    rmSync(keyPath);
    expect(errorCode(capture(() => makeService()))).toBe('EXTERNAL_UNAVAILABLE');
  });

  it('never overwrites an existing key when initialization is configured', async () => {
    const first = makeService({ initializeKeyFile: true });
    const keyId = await addKey(first, 'glm', KEY_A);
    makeService({ initializeKeyFile: true });
    expect(readFileSync(keyPath).equals(MASTER_KEY)).toBe(true);
    expect(first.getMetadata(keyId).keyId).toBe(keyId);
  });

  it('rejects a symlinked key file', () => {
    const link = join(root, 'linked.key');
    symlinkSync(keyPath, link);
    expect(errorCode(capture(() => makeService({ vaultKeyPath: link })))).toBe('FORBIDDEN');
  });

  it('rejects a key file reached through a symlinked directory (canonical containment)', () => {
    const real = join(root, 'real');
    mkdirSync(real);
    writeFileSync(join(real, 'vault.key'), MASTER_KEY);
    chmodSync(join(real, 'vault.key'), 0o600);
    symlinkSync(real, join(root, 'link'));
    expect(
      errorCode(capture(() => makeService({ vaultKeyPath: join(root, 'link', 'vault.key') }))),
    ).toBe('FORBIDDEN');
  });

  it('rejects a dangling symlink even when initialization would create the file', () => {
    const link = join(root, 'dangling.key');
    symlinkSync(join(root, 'missing.key'), link);
    expect(
      errorCode(capture(() => makeService({ vaultKeyPath: link, initializeKeyFile: true }))),
    ).toBe('FORBIDDEN');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('rejects group- or other-readable key files', () => {
    for (const mode of [0o644, 0o640, 0o604, 0o666]) {
      writeKeyFile(MASTER_KEY, mode);
      expect(errorCode(capture(() => makeService())), mode.toString(8)).toBe('FORBIDDEN');
    }
  });

  it('rejects hard-linked key files', () => {
    linkSync(keyPath, join(root, 'vault.key.link'));
    expect(errorCode(capture(() => makeService()))).toBe('FORBIDDEN');
  });

  it('rejects wrong-size or non-canonical key files', () => {
    const padded = MASTER_KEY.toString('base64');
    for (const bytes of [
      Buffer.alloc(16),
      Buffer.alloc(33),
      Buffer.alloc(0),
      Buffer.from('eHl6'.repeat(11)), // 44 base64 chars -> 33 bytes
      Buffer.from(padded.slice(0, -2) + 'B' + '='), // non-zero padding bits
      Buffer.from('Z'.repeat(64)), // not hex; 64 base64 chars -> 48 bytes
    ]) {
      writeKeyFile(bytes);
      expect(errorCode(capture(() => makeService())), bytes.toString()).toBe('FORBIDDEN');
    }
  });

  it('accepts raw, hex, and base64 canonical forms of the same key interchangeably', async () => {
    await addKey(makeService(), 'glm', KEY_A);
    for (const encoded of [
      MASTER_KEY,
      MASTER_KEY.toString('hex'),
      MASTER_KEY.toString('hex').toUpperCase(),
      MASTER_KEY.toString('base64'),
      MASTER_KEY.toString('base64url') + '\n',
    ]) {
      writeKeyFile(Buffer.from(encoded));
      expect(makeService().selectHealthyKey('glm').apiKey).toBe(KEY_A);
    }
    // The full URL-safe alphabet (0xff bytes produce `_` and `/`) is canonical in both forms.
    const ones = Buffer.alloc(32, 0xff);
    for (const encoded of [ones.toString('base64'), ones.toString('base64url')]) {
      expect(encoded).toMatch(/[/_]/);
      writeKeyFile(Buffer.from(encoded));
      expect(makeService().getUpstreamPreset('glm')).toBeDefined();
    }
    writeKeyFile(Buffer.from(ones.toString('base64url').replace('_', '/')));
    expect(errorCode(capture(() => makeService()))).toBe('FORBIDDEN');
    // A different master key cannot open the row sealed under the first one.
    writeKeyFile(Buffer.alloc(32, 7));
    expect(errorCode(capture(() => makeService().selectHealthyKey('glm')))).toBe('RATE_LIMITED');
    expect(db.prepare('SELECT status FROM vault_api_keys').pluck().get()).toBe('invalid');
  });

  it('requires an absolute path and an initialized schema', () => {
    expect(
      errorCode(
        capture(() => new KeyVaultService({ vaultKeyPath: 'vault.key', database: db, clock })),
      ),
    ).toBe('BAD_REQUEST');
    const bare = new Database(':memory:');
    try {
      expect(
        errorCode(
          capture(() => new KeyVaultService({ vaultKeyPath: keyPath, database: bare, clock })),
        ),
      ).toBe('INTERNAL');
    } finally {
      bare.close();
    }
  });
});

describe('AES-256-GCM sealing', () => {
  it('stores a 12-byte IV, a 16-byte auth tag, and zero plaintext in SQLite', async () => {
    const keyId = await addKey(makeService(), 'glm', KEY_A);
    const row = rowOf(keyId);
    expect(Buffer.from(row.iv as string, 'hex')).toHaveLength(12);
    expect(row.iv).toMatch(/^[0-9a-f]{24}$/);
    expect(Buffer.from(row.auth_tag as string, 'hex')).toHaveLength(16);
    expect(row.auth_tag).toMatch(/^[0-9a-f]{32}$/);
    expect(row.ciphertext as string).toMatch(/^[0-9a-f]+$/);
    expect(Buffer.from(row.ciphertext as string, 'hex')).toHaveLength(Buffer.byteLength(KEY_A));
    expectNoKeyMaterial(dumpDatabase(), KEY_A);
  });

  it('uses a fresh IV for every key so identical plaintexts seal differently', async () => {
    const service = makeService();
    const first = rowOf(await addKey(service, 'glm', KEY_A));
    const second = rowOf(await addKey(service, 'glm', KEY_A));
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
  });

  it('binds AAD to keyId, provider, and owner so any substitution fails decryption', () => {
    const aad = vaultKeyAad('k1', 'glm', '101');
    const sealed = sealVaultApiKey(MASTER_KEY, aad, KEY_A);
    expect(sealed.iv).toHaveLength(12);
    expect(sealed.authTag).toHaveLength(16);
    expect(openVaultApiKey(MASTER_KEY, aad, sealed)).toBe(KEY_A);
    for (const other of [
      vaultKeyAad('k2', 'glm', '101'),
      vaultKeyAad('k1', 'kimi', '101'),
      vaultKeyAad('k1', 'glm', '202'),
    ])
      expect(capture(() => openVaultApiKey(MASTER_KEY, other, sealed))).toBeInstanceOf(Error);
    expect(capture(() => openVaultApiKey(Buffer.alloc(32), aad, sealed))).toBeInstanceOf(Error);
    const flipped = Buffer.from(sealed.ciphertext);
    flipped[0] = (flipped[0] as number) ^ 0x01;
    expect(
      capture(() => openVaultApiKey(MASTER_KEY, aad, { ...sealed, ciphertext: flipped })),
    ).toBeInstanceOf(Error);
    expect(
      capture(() => openVaultApiKey(MASTER_KEY, aad, { ...sealed, authTag: Buffer.alloc(16) })),
    ).toBeInstanceOf(Error);
  });

  it('retires a row whose identity columns or ciphertext were tampered with', async () => {
    const service = makeService();
    const tampered = await addKey(service, 'glm', KEY_A);
    const healthy = await addKey(service, 'glm', KEY_B);
    db.prepare('UPDATE vault_api_keys SET provider = ? WHERE key_id = ?').run('kimi', tampered);
    const steal = capture(() => service.selectHealthyKey('kimi'));
    expect(steal).toBeInstanceOf(PostboxError);
    expect(errorCode(steal)).toBe('RATE_LIMITED');
    expect(service.getMetadata(tampered)).toMatchObject({
      status: 'invalid',
      lastErrorCode: 'invalid_key',
    });
    // Rotation continues on the untouched key.
    expect(service.selectHealthyKey('glm').record.keyId).toBe(healthy);

    const corrupted = await addKey(service, 'kimi', KEY_C);
    db.prepare('UPDATE vault_api_keys SET ciphertext = ? WHERE key_id = ?').run(
      'deadbeef',
      corrupted,
    );
    expect(errorCode(capture(() => service.selectHealthyKey('kimi')))).toBe('RATE_LIMITED');
    expect(service.getMetadata(corrupted).status).toBe('invalid');
    expect(service.getPoolHealth('kimi')[0]?.invalid).toBe(2);
  });

  it('refuses to decrypt when the owner column was altered', async () => {
    const service = makeService();
    const keyId = await addKey(service, 'glm', KEY_A);
    db.prepare('UPDATE vault_api_keys SET owner_github_user_id = ? WHERE key_id = ?').run(
      '999',
      keyId,
    );
    expect(errorCode(capture(() => service.selectHealthyKey('glm')))).toBe('RATE_LIMITED');
    expect(service.getMetadata(keyId).status).toBe('invalid');
  });
});

describe('key lifecycle', () => {
  it('add returns metadata only and never the secret', async () => {
    const record = await makeService().add({
      provider: 'glm',
      apiKey: KEY_A,
      label: 'laptop',
      dailyBudgetUsd: 5,
      rpmCap: 60,
      ...ALICE,
    });
    expect(record).toEqual({
      keyId: expect.any(String),
      provider: 'glm',
      label: 'laptop',
      ...ALICE,
      fingerprint: `...${KEY_A.slice(-4)}`,
      status: 'active',
      dailyBudgetUsd: 5,
      rpmCap: 60,
      spentTodayUsd: 0,
      spentDayUtc: '2026-03-15',
      cooldownUntil: null,
      lastErrorCode: null,
      createdAt: START.toISOString(),
      updatedAt: START.toISOString(),
    });
    expect(Object.keys(record)).not.toContain('apiKey');
    expect(Object.keys(record)).not.toContain('iv');
    expect(Object.keys(record)).not.toContain('authTag');
    expect(Object.keys(record)).not.toContain('ciphertext');
    expectNoKeyMaterial(JSON.stringify(record), KEY_A);
  });

  it('defaults label and caps when omitted and masks the fingerprint of very short keys', async () => {
    const service = makeService();
    const short = await addKey(service, 'glm', 'abc12');
    expect(service.getMetadata(short)).toMatchObject({
      label: '',
      dailyBudgetUsd: null,
      rpmCap: null,
      fingerprint: '****',
    });
  });

  it('validates untrusted input', async () => {
    const service = makeService();
    const base = { provider: 'glm' as const, ...ALICE };
    for (const input of [
      { ...base, provider: 'grok' },
      { ...base, apiKey: '' },
      { ...base, apiKey: 'has space' },
      { ...base, apiKey: 'line\nbreak' },
      { ...base, apiKey: 'x'.repeat(4097) },
      { ...base, apiKey: KEY_A, dailyBudgetUsd: -1 },
      { ...base, apiKey: KEY_A, dailyBudgetUsd: Number.NaN },
      { ...base, apiKey: KEY_A, rpmCap: 0 },
      { ...base, apiKey: KEY_A, rpmCap: 1.5 },
      { ...base, apiKey: KEY_A, label: 'bad\u0000label' },
      { ...base, apiKey: KEY_A, ownerGithubUserId: '' },
      { ...base, apiKey: KEY_A, ownerGithubLogin: 'a'.repeat(129) },
    ])
      await expect(
        service.add(input as unknown as Parameters<KeyVaultService['add']>[0]),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(service.list()).toEqual([]);
  });

  it('list and getMetadata never leak the secret and filter by provider, owner, and status', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    const b = await service.add({ provider: 'kimi', apiKey: KEY_B, ...BOB }).then((k) => k.keyId);
    const all = service.list();
    expect(new Set(all.map((k) => k.keyId))).toEqual(new Set([a, b]));
    expectNoKeyMaterial(JSON.stringify(all), KEY_A);
    expectNoKeyMaterial(JSON.stringify(all), KEY_B);
    for (const key of all) {
      expect(Object.keys(key)).not.toContain('iv');
      expect(Object.keys(key)).not.toContain('authTag');
      expect(Object.keys(key)).not.toContain('ciphertext');
      expect(Object.keys(key)).not.toContain('apiKey');
    }
    expect(service.list({ provider: 'kimi' }).map((k) => k.ownerGithubLogin)).toEqual(['bob']);
    expect(service.list({ ownerGithubUserId: '101' }).map((k) => k.keyId)).toEqual([a]);
    service.setStatus(a, 'disabled');
    expect(service.list({ status: 'disabled' }).map((k) => k.keyId)).toEqual([a]);
    expect(service.list({ provider: 'kimi', status: 'disabled' })).toEqual([]);
    expect(errorCode(capture(() => service.list({ status: 'bogus' as 'active' })))).toBe(
      'BAD_REQUEST',
    );
    expectNoKeyMaterial(JSON.stringify(service.getMetadata(a)), KEY_A);
    expect(errorCode(capture(() => service.getMetadata('nope')))).toBe('NOT_FOUND');
  });

  it('setStatus(disabled) excludes a key from rotation until it is re-enabled', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    const b = await addKey(service, 'glm', KEY_B);
    expect(service.setStatus(a, 'disabled')).toMatchObject({
      status: 'disabled',
      lastErrorCode: 'disabled',
    });
    expect(selectedIds(service, 'glm', 6)).toEqual(new Map([[b, 6]]));
    expect(service.setStatus(a, 'disabled').status).toBe('disabled');
    expect(service.setStatus(a, 'active')).toMatchObject({
      status: 'active',
      lastErrorCode: null,
      cooldownUntil: null,
    });
    expect(selectedIds(service, 'glm', 6)).toEqual(
      new Map([
        [a, 3],
        [b, 3],
      ]),
    );
    expect(errorCode(capture(() => service.setStatus('nope', 'disabled')))).toBe('NOT_FOUND');
  });

  it('revoke hard-deletes the ciphertext row immediately while the usage ledger survives', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    const b = await addKey(service, 'glm', KEY_B);
    service.recordUsage(a, { inputTokens: 10, outputTokens: 5, costUsd: 0.1, runId: 'run-1' });
    service.revoke(a);
    expect(db.prepare('SELECT COUNT(*) AS n FROM vault_api_keys WHERE key_id = ?').get(a)).toEqual({
      n: 0,
    });
    expect(selectedIds(service, 'glm', 5)).toEqual(new Map([[b, 5]]));
    expect(errorCode(capture(() => service.getMetadata(a)))).toBe('NOT_FOUND');
    expect(errorCode(capture(() => service.revoke(a)))).toBe('NOT_FOUND');
    expect(service.list().map((k) => k.keyId)).toEqual([b]);
    // In-flight requests that finish after revoke can still append usage.
    service.recordUsage(a, { inputTokens: 1, outputTokens: 1, costUsd: 0.01, provider: 'glm' });
    service.recordUsage(a, { inputTokens: 1, outputTokens: 1, costUsd: 0.01 });
    const ledger = db
      .prepare(
        'SELECT run_id, tokens_in, cost_usd FROM vault_key_usage WHERE key_id = ? ORDER BY rowid',
      )
      .all(a);
    expect(ledger).toEqual([
      { run_id: 'run-1', tokens_in: 10, cost_usd: 0.1 },
      { run_id: null, tokens_in: 1, cost_usd: 0.01 },
    ]);
  });

  it('updateMetadata changes label, budget, and rpm cap and applies status rules', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    expect(
      service.updateMetadata(a, {
        label: 'team',
        dailyBudgetUsd: 2,
        rpmCap: 30,
        status: 'disabled',
      }),
    ).toMatchObject({ label: 'team', dailyBudgetUsd: 2, rpmCap: 30, status: 'disabled' });
    expect(
      service.updateMetadata(a, { dailyBudgetUsd: null, rpmCap: null, status: 'active' }),
    ).toMatchObject({ dailyBudgetUsd: null, rpmCap: null, status: 'active' });
    expect(service.updateMetadata(a, {})).toMatchObject({ label: 'team', status: 'active' });
    expect(errorCode(capture(() => service.updateMetadata('nope', { label: 'x' })))).toBe(
      'NOT_FOUND',
    );
    expect(errorCode(capture(() => service.updateMetadata(a, { dailyBudgetUsd: 0 })))).toBe(
      'BAD_REQUEST',
    );
  });

  it('rotates fairly across healthy keys and honors excludeKeyIds', async () => {
    const service = makeService();
    const ids = [
      await addKey(service, 'glm', KEY_A),
      await addKey(service, 'glm', KEY_B),
      await addKey(service, 'glm', KEY_C),
    ];
    // Rotation walks the key_id-sorted pool, not creation order (ULIDs are not monotonic).
    const sorted = [...ids].sort();
    const apiKeyOf = new Map([
      [ids[0] as string, KEY_A],
      [ids[1] as string, KEY_B],
      [ids[2] as string, KEY_C],
    ]);
    const walk = [
      service.selectHealthyKey('glm'),
      service.selectHealthyKey('glm'),
      service.selectHealthyKey('glm'),
    ].map((picked) => picked.record.keyId);
    expect(walk).toEqual(sorted);
    expect(selectedIds(service, 'glm', 6)).toEqual(
      new Map([
        [ids[0] as string, 2],
        [ids[1] as string, 2],
        [ids[2] as string, 2],
      ]),
    );
    // Nine dispatches in: the cursor lands on the first key of the sorted pool.
    expect(service.selectHealthyKey('glm').apiKey).toBe(apiKeyOf.get(sorted[0] as string));
    for (let i = 0; i < 6; i++) {
      const picked = service.selectHealthyKey('glm', [ids[0] as string]).record.keyId;
      expect(picked).not.toBe(ids[0]);
    }
    expect(errorCode(capture(() => service.selectHealthyKey('glm', ids)))).toBe('RATE_LIMITED');
    expect(errorCode(capture(() => service.selectHealthyKey('groq' as 'glm')))).toBe('BAD_REQUEST');
  });

  it('respects the optional requests-per-minute cap', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A, { rpmCap: 2 });
    service.selectHealthyKey('glm');
    service.selectHealthyKey('glm');
    expect(errorCode(capture(() => service.selectHealthyKey('glm')))).toBe('RATE_LIMITED');
    clock.advanceMs(61_000);
    expect(service.selectHealthyKey('glm').record.keyId).toBe(a);
  });

  it('reports the RPM window release as Retry-After instead of midnight', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A, { rpmCap: 1 });
    service.selectHealthyKey('glm');
    expect(errorCode(capture(() => service.selectHealthyKey('glm')))).toBe('RATE_LIMITED');
    expect(service.getEarliestRetryAfter('glm')).toEqual({
      retryAfterSeconds: 60,
      resetsAt: new Date(START.getTime() + 60_000).toISOString(),
    });
    clock.advanceMs(30_000);
    expect(service.getEarliestRetryAfter('glm').retryAfterSeconds).toBe(30);
    clock.advanceMs(31_000);
    expect(service.getEarliestRetryAfter('glm').retryAfterSeconds).toBe(1);
    expect(service.selectHealthyKey('glm').record.keyId).toBe(a);
  });

  it('takes the latest of each key\u2019s limits and the earliest across keys', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A, { rpmCap: 1 });
    const b = await addKey(service, 'glm', KEY_B);
    const at = (offsetMs: number) => new Date(START.getTime() + offsetMs).toISOString();
    // A is RPM-capped until +60s; B cools down until +120s: the pool recovers with A.
    // Dispatch A explicitly: ULID order decides which key round-robin picks first.
    expect(service.selectHealthyKey('glm', [b]).record.keyId).toBe(a);
    service.recordCooldown(b, at(120_000), '429');
    expect(errorCode(capture(() => service.selectHealthyKey('glm')))).toBe('RATE_LIMITED');
    expect(service.getEarliestRetryAfter('glm')).toEqual({
      retryAfterSeconds: 60,
      resetsAt: at(60_000),
    });
    // A also cooling until +90s: its RPM release (+60s) no longer matters, the cooldown does.
    service.recordCooldown(a, at(90_000), '429');
    expect(service.getEarliestRetryAfter('glm').resetsAt).toBe(at(90_000));
    // B budget-capped until midnight while A cools until +90s: A still leads.
    service.recordCooldown(b, START.toISOString(), '429');
    await service.updateMetadata(b, { dailyBudgetUsd: 0.01 });
    service.recordUsage(b, { inputTokens: 1, outputTokens: 1, costUsd: 1 });
    expect(service.getEarliestRetryAfter('glm').resetsAt).toBe(at(90_000));
    clock.advanceMs(91_000);
    // A is available again, so the pool recovers now; with A gone only the budget-capped B remains.
    expect(service.getEarliestRetryAfter('glm').retryAfterSeconds).toBe(1);
    expect(service.selectHealthyKey('glm').record.keyId).toBe(a);
    service.revoke(a);
    expect(service.getEarliestRetryAfter('glm').resetsAt).toBe(NEXT_MIDNIGHT);
  });
});

describe('cooldown', () => {
  it('recordCooldown parks a key until its cooldown elapses', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    const b = await addKey(service, 'glm', KEY_B);
    const until = new Date(START.getTime() + 60_000).toISOString();
    service.recordCooldown(a, until, '429');
    expect(service.getMetadata(a)).toMatchObject({
      status: 'cooldown',
      cooldownUntil: until,
      lastErrorCode: 'rate_limited',
    });
    expect(selectedIds(service, 'glm', 4)).toEqual(new Map([[b, 4]]));
    // B is available, so the pool recovers immediately even while A cools down.
    expect(service.getEarliestRetryAfter('glm')).toEqual({
      retryAfterSeconds: 1,
      resetsAt: START.toISOString(),
    });
    service.setStatus(b, 'disabled');
    expect(service.getEarliestRetryAfter('glm')).toEqual({
      retryAfterSeconds: 60,
      resetsAt: until,
    });
    service.setStatus(b, 'active');
    clock.advanceMs(61_000);
    expect(service.getMetadata(a)).toMatchObject({
      status: 'active',
      cooldownUntil: null,
      lastErrorCode: null,
    });
    expect(selectedIds(service, 'glm', 4)).toEqual(
      new Map([
        [a, 2],
        [b, 2],
      ]),
    );
    expect(service.getEarliestRetryAfter('glm')).toEqual({
      retryAfterSeconds: 1,
      resetsAt: new Date(START.getTime() + 61_000).toISOString(),
    });
  });

  it('returns the earliest cooldown as Retry-After when the whole pool is cooling', async () => {
    const service = makeService();
    const a = await addKey(service, 'kimi', KEY_A);
    const b = await addKey(service, 'kimi', KEY_B);
    const short = new Date(START.getTime() + 60_000).toISOString();
    const long = new Date(START.getTime() + 120_000).toISOString();
    service.recordCooldown(a, short, '429');
    service.recordCooldown(b, long, '429');
    const blocked = capture(() => service.selectHealthyKey('kimi'));
    expect(blocked).toEqual(new PostboxError('RATE_LIMITED', 'no healthy key available for kimi'));
    expect(service.getEarliestRetryAfter('kimi')).toEqual({
      retryAfterSeconds: 60,
      resetsAt: short,
    });
    clock.advanceMs(61_000);
    expect(service.selectHealthyKey('kimi').record.keyId).toBe(a);
    // Key A is available again, so the pool recovers now regardless of B's longer cooldown.
    expect(service.getEarliestRetryAfter('kimi')).toEqual({
      retryAfterSeconds: 1,
      resetsAt: new Date(START.getTime() + 61_000).toISOString(),
    });
  });

  it('falls back to next UTC midnight when nothing resets on its own', async () => {
    const service = makeService();
    const a = await addKey(service, 'openai', KEY_A);
    service.setStatus(a, 'disabled');
    expect(service.getEarliestRetryAfter('openai')).toEqual({
      retryAfterSeconds: 14 * 3600,
      resetsAt: NEXT_MIDNIGHT,
    });
    expect(service.getEarliestRetryAfter('anthropic').resetsAt).toBe(NEXT_MIDNIGHT);
  });

  it('ignores past timestamps, rejects malformed ones, and keeps stronger states', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    const b = await addKey(service, 'glm', KEY_B);
    const c = await addKey(service, 'glm', KEY_C);
    service.recordCooldown(a, START.toISOString(), '429');
    expect(service.getMetadata(a).status).toBe('active');
    expect(errorCode(capture(() => service.recordCooldown(a, 'not-a-date')))).toBe('BAD_REQUEST');
    expect(
      errorCode(
        capture(() =>
          service.recordCooldown('nope', new Date(START.getTime() + 1000).toISOString()),
        ),
      ),
    ).toBe('NOT_FOUND');
    const future = new Date(START.getTime() + 60_000).toISOString();
    service.setStatus(b, 'disabled');
    service.recordCooldown(b, future, '429');
    expect(service.getMetadata(b)).toMatchObject({ status: 'disabled', lastErrorCode: 'disabled' });
    service.markInvalid(c, '401');
    service.recordCooldown(c, future, '503');
    expect(service.getMetadata(c)).toMatchObject({
      status: 'invalid',
      lastErrorCode: 'invalid_key',
    });
    // Unknown codes are upstream faults, not bad keys.
    const d = await addKey(service, 'kimi', KEY_A);
    service.recordCooldown(d, future, '503');
    expect(service.getMetadata(d)).toMatchObject({
      status: 'cooldown',
      lastErrorCode: 'upstream_error',
    });
  });

  it('will not re-enable past an active cooldown', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    service.recordCooldown(a, new Date(START.getTime() + 60_000).toISOString(), '429');
    expect(errorCode(capture(() => service.setStatus(a, 'active')))).toBe('CONFLICT');
    expect(service.getMetadata(a).status).toBe('cooldown');
  });

  it('preserves a future cooldown across disable and restores it on re-enable', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    const b = await addKey(service, 'glm', KEY_B);
    const until = new Date(START.getTime() + 60_000).toISOString();
    service.recordCooldown(a, until, '429');
    expect(service.setStatus(a, 'disabled')).toMatchObject({
      status: 'disabled',
      lastErrorCode: 'disabled',
      cooldownUntil: until,
    });
    expect(selectedIds(service, 'glm', 3)).toEqual(new Map([[b, 3]]));
    expect(selectedIds(service, 'glm', 3)).toEqual(new Map([[b, 3]]));
    // Re-enabling must not dispatch before the recorded reset.
    expect(service.setStatus(a, 'active')).toMatchObject({
      status: 'cooldown',
      cooldownUntil: until,
      lastErrorCode: 'rate_limited',
    });
    expect(selectedIds(service, 'glm', 3)).toEqual(new Map([[b, 3]]));
    service.setStatus(b, 'disabled');
    expect(service.getEarliestRetryAfter('glm')).toEqual({
      retryAfterSeconds: 60,
      resetsAt: until,
    });
    service.setStatus(b, 'active');
    clock.advanceMs(61_000);
    expect(service.getMetadata(a)).toMatchObject({ status: 'active', cooldownUntil: null });
    expect(selectedIds(service, 'glm', 4)).toEqual(
      new Map([
        [a, 2],
        [b, 2],
      ]),
    );
    // A 429 that lands while disabled is honoured on re-enable too.
    const later = new Date(START.getTime() + 61_000 + 120_000).toISOString();
    service.setStatus(a, 'disabled');
    service.recordCooldown(a, later, '429');
    expect(service.setStatus(a, 'active')).toMatchObject({
      status: 'cooldown',
      cooldownUntil: later,
    });
  });

  it('restores budget_exhausted on re-enable and clears an elapsed cooldown', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A, { dailyBudgetUsd: 1 });
    service.recordUsage(a, { inputTokens: 1, outputTokens: 1, costUsd: 1.5 });
    expect(service.setStatus(a, 'disabled').status).toBe('disabled');
    expect(service.setStatus(a, 'active')).toMatchObject({
      status: 'budget_exhausted',
      lastErrorCode: 'budget_exhausted',
    });
    const b = await addKey(service, 'kimi', KEY_B);
    service.recordCooldown(b, new Date(START.getTime() + 5_000).toISOString(), '429');
    service.setStatus(b, 'disabled');
    clock.advanceMs(6_000);
    expect(service.setStatus(b, 'active')).toMatchObject({
      status: 'active',
      cooldownUntil: null,
      lastErrorCode: null,
    });
    expect(service.selectHealthyKey('kimi').record.keyId).toBe(b);
  });
});

describe('invalid keys', () => {
  it('markInvalid retires a rejected key until it is explicitly re-enabled', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    const b = await addKey(service, 'glm', KEY_B);
    service.markInvalid(a, '401');
    expect(service.getMetadata(a)).toMatchObject({
      status: 'invalid',
      lastErrorCode: 'invalid_key',
      cooldownUntil: null,
    });
    expect(selectedIds(service, 'glm', 3)).toEqual(new Map([[b, 3]]));
    service.recordCooldown(a, new Date(START.getTime() + 60_000).toISOString(), '429');
    expect(service.getMetadata(a)).toMatchObject({
      status: 'invalid',
      lastErrorCode: 'invalid_key',
    });
    // Re-enabling honours the cooldown that arrived while the key was retired.
    expect(service.setStatus(a, 'active')).toMatchObject({
      status: 'cooldown',
      lastErrorCode: 'rate_limited',
    });
    clock.advanceMs(61_000);
    expect(service.setStatus(a, 'active')).toMatchObject({ status: 'active', lastErrorCode: null });
    expect(selectedIds(service, 'glm', 4).has(a)).toBe(true);
    expect(errorCode(capture(() => service.markInvalid('nope')))).toBe('NOT_FOUND');
    service.setStatus(a, 'disabled');
    service.markInvalid(a);
    expect(service.getMetadata(a)).toMatchObject({ status: 'disabled', lastErrorCode: 'disabled' });
  });
});

describe('usage accounting and budget cap', () => {
  it('recordUsage appends the ledger row and charges the daily spend', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    service.recordUsage(a, {
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 10,
      costUsd: 0.25,
      runId: 'run-42',
    });
    service.recordUsage(a, { inputTokens: 1, outputTokens: 2, costUsd: 0.05 });
    expect(
      db
        .prepare(
          `SELECT key_id, provider, run_id, tokens_in, tokens_out, cached_tokens, cost_usd
           FROM vault_key_usage WHERE key_id = ? ORDER BY rowid`,
        )
        .all(a),
    ).toEqual([
      {
        key_id: a,
        provider: 'glm',
        run_id: 'run-42',
        tokens_in: 100,
        tokens_out: 50,
        cached_tokens: 10,
        cost_usd: 0.25,
      },
      {
        key_id: a,
        provider: 'glm',
        run_id: null,
        tokens_in: 1,
        tokens_out: 2,
        cached_tokens: 0,
        cost_usd: 0.05,
      },
    ]);
    expect(service.getMetadata(a).spentTodayUsd).toBeCloseTo(0.3, 10);
    expectNoKeyMaterial(dumpDatabase(), KEY_A);
  });

  it('flips to budget_exhausted at dailyBudgetUsd until the next UTC day', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A, { dailyBudgetUsd: 1 });
    const b = await addKey(service, 'glm', KEY_B);
    service.recordUsage(a, { inputTokens: 10, outputTokens: 10, costUsd: 0.6 });
    expect(service.getMetadata(a).status).toBe('active');
    service.recordUsage(a, { inputTokens: 10, outputTokens: 10, costUsd: 0.5 });
    expect(service.getMetadata(a)).toMatchObject({
      status: 'budget_exhausted',
      lastErrorCode: 'budget_exhausted',
      spentDayUtc: '2026-03-15',
    });
    expect(service.getPoolHealth('glm')[0]).toMatchObject({
      active: 1,
      budgetExhausted: 1,
      earliestCooldownUntil: null,
    });
    expect(selectedIds(service, 'glm', 4)).toEqual(new Map([[b, 4]]));
    service.revoke(b);
    expect(errorCode(capture(() => service.selectHealthyKey('glm')))).toBe('RATE_LIMITED');
    expect(service.getEarliestRetryAfter('glm')).toEqual({
      retryAfterSeconds: 14 * 3600,
      resetsAt: NEXT_MIDNIGHT,
    });
    clock.advanceMs(14 * 3600_000);
    expect(service.getMetadata(a)).toMatchObject({
      status: 'active',
      spentTodayUsd: 0,
      spentDayUtc: '2026-03-16',
      lastErrorCode: null,
    });
    expect(service.selectHealthyKey('glm').record.keyId).toBe(a);
  });

  it('returns to cooldown after the budget resets when a longer cooldown is pending', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A, { dailyBudgetUsd: 1 });
    const longCooldown = new Date(START.getTime() + 30 * 3600_000).toISOString();
    service.recordCooldown(a, longCooldown, '429');
    service.recordUsage(a, { inputTokens: 1, outputTokens: 1, costUsd: 1.5 });
    expect(service.getMetadata(a).status).toBe('budget_exhausted');
    clock.advanceMs(14 * 3600_000);
    expect(service.getMetadata(a)).toMatchObject({
      status: 'cooldown',
      cooldownUntil: longCooldown,
      lastErrorCode: 'rate_limited',
      spentTodayUsd: 0,
    });
    expect(service.getEarliestRetryAfter('glm').resetsAt).toBe(longCooldown);
    clock.advanceMs(16 * 3600_000);
    expect(service.getMetadata(a).status).toBe('active');
  });

  it('resets spend on UTC day rollover and rejects negative or malformed usage', async () => {
    const service = makeService();
    const a = await addKey(service, 'openai', KEY_A);
    service.recordUsage(a, { inputTokens: 10, outputTokens: 10, costUsd: 0.3 });
    clock.advanceMs(24 * 3600_000);
    expect(service.getMetadata(a)).toMatchObject({ spentTodayUsd: 0, spentDayUtc: '2026-03-16' });
    for (const usage of [
      { inputTokens: -1, outputTokens: 1, costUsd: 0 },
      { inputTokens: 1.5, outputTokens: 1, costUsd: 0 },
      { inputTokens: 1, outputTokens: 1, costUsd: -0.1 },
      { inputTokens: 1, outputTokens: 1, costUsd: Number.POSITIVE_INFINITY },
      { inputTokens: 1, outputTokens: 1, costUsd: 0, runId: 'bad\nid' },
    ])
      expect(
        errorCode(capture(() => service.recordUsage(a, usage as VaultUsageInput))),
        JSON.stringify(usage),
      ).toBe('BAD_REQUEST');
    expect(db.prepare('SELECT COUNT(*) AS n FROM vault_key_usage').get()).toEqual({ n: 1 });
  });
});

describe('pool health', () => {
  it('aggregates secret-free counts per provider', async () => {
    const service = makeService();
    const a = await addKey(service, 'glm', KEY_A);
    await addKey(service, 'glm', KEY_B);
    const c = await addKey(service, 'kimi', KEY_C, { ...BOB });
    const until = new Date(START.getTime() + 120_000).toISOString();
    service.recordCooldown(a, until, '429');
    service.recordUsage(a, { inputTokens: 1, outputTokens: 1, costUsd: 0.2 });
    service.setStatus(c, 'disabled');
    const health = service.getPoolHealth();
    expect(health.map((h) => h.provider)).toEqual([...VAULT_API_KEY_PROVIDERS]);
    expect(health[0]).toEqual({
      provider: 'glm',
      active: 1,
      cooldown: 1,
      budgetExhausted: 0,
      disabled: 0,
      invalid: 0,
      earliestCooldownUntil: until,
      spentTodayUsd: 0.2,
    });
    expect(health[1]).toMatchObject({ provider: 'kimi', disabled: 1, earliestCooldownUntil: null });
    expect(health[2]).toMatchObject({ provider: 'anthropic', active: 0, spentTodayUsd: 0 });
    expect(service.getPoolHealth('glm')).toHaveLength(1);
    expectNoKeyMaterial(JSON.stringify(health), KEY_A);
    expect(errorCode(capture(() => service.getPoolHealth('nope' as 'glm')))).toBe('BAD_REQUEST');
  });
});

describe('upstream presets and SSRF hardening', () => {
  it('exposes the four presets with protocol, auth style, default model, and cost rates', () => {
    const service = makeService();
    for (const provider of VAULT_API_KEY_PROVIDERS) {
      const preset = service.getUpstreamPreset(provider);
      expect(preset).toEqual(VAULT_UPSTREAM_PRESETS[provider]);
      expect(preset.provider).toBe(provider);
      expect(preset.baseUrl).toMatch(/^https:\/\//);
      expect(preset.defaultModel.length).toBeGreaterThan(0);
      expect(preset.costRates).toHaveLength(3);
    }
    expect(service.getUpstreamPreset('glm').protocol).toBe('anthropic-messages');
    expect(service.getUpstreamPreset('kimi').protocol).toBe('anthropic-messages');
    expect(service.getUpstreamPreset('anthropic').authStyle).toBe('x-api-key');
    expect(service.getUpstreamPreset('openai').protocol).toBe('openai-chat');
    expect(errorCode(capture(() => service.getUpstreamPreset('groq' as 'glm')))).toBe(
      'BAD_REQUEST',
    );
  });

  it('resolves request URLs and fresh auth headers against the hardened preset', () => {
    const service = makeService();
    expect(service.resolveUpstreamUrl('glm', '/v1/messages')).toBe(
      'https://api.z.ai/api/anthropic/v1/messages',
    );
    expect(service.resolveUpstreamUrl('kimi', '/v1/messages')).toBe(
      'https://api.kimi.com/anthropic/v1/messages',
    );
    expect(service.resolveUpstreamUrl('anthropic', '/v1/messages')).toBe(
      'https://api.anthropic.com/v1/messages',
    );
    expect(service.resolveUpstreamUrl('openai', 'chat/completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    for (const provider of ['glm', 'kimi', 'openai'] as const)
      expect(service.upstreamAuthHeaders(provider, KEY_A)).toEqual({
        authorization: `Bearer ${KEY_A}`,
      });
    expect(service.upstreamAuthHeaders('anthropic', KEY_A)).toEqual({
      'x-api-key': KEY_A,
      'anthropic-version': '2023-06-01',
    });
    const first = service.upstreamAuthHeaders('glm', KEY_A);
    first.authorization = 'mutated';
    expect(service.upstreamAuthHeaders('glm', KEY_A).authorization).toBe(`Bearer ${KEY_A}`);
  });

  it('rejects SSRF-unsafe operator overrides at construction', () => {
    const unsafe = [
      'http://api.example.com',
      'http://10.0.0.5/v1',
      'http://192.168.1.10',
      'http://172.16.0.1:8080',
      'http://169.254.169.254/latest',
      'http://127.0.0.1:8080',
      'http://localhost:8080',
      'http://[::1]:8080',
      'https://user:pw@api.example.com',
      'https://api.example.com/v1?token=abc',
      'https://api.example.com/v1#frag',
      'ftp://api.example.com',
      'file:///etc/passwd',
      'https://0.0.0.0/',
      'https://[::]/',
      'https://[fe80::1]/',
      'https://[::ffff:127.0.0.1]/',
      'not a url',
      '',
    ];
    for (const override of unsafe)
      expect(
        errorCode(capture(() => makeService({ upstreamOverrides: { glm: override } }))),
        override,
      ).toBe('BAD_REQUEST');
    // Private non-loopback addresses are refused under HTTPS as well, even when loopback HTTP is allowed.
    for (const override of [
      'https://10.0.0.5/v1',
      'https://172.16.0.1:8443',
      'https://192.168.1.10',
      'https://100.64.0.1',
      'https://169.254.169.254/latest',
      'https://0.1.2.3/',
      'https://224.0.0.1/',
      'https://[fc00::1]/',
      'https://[fd12:3456:789a::1]:8443',
      'https://[fe80::1]/',
      'https://[ff02::1]/',
    ])
      expect(
        errorCode(
          capture(() =>
            makeService({ upstreamOverrides: { glm: override }, allowLoopbackHttp: true }),
          ),
        ),
        override,
      ).toBe('BAD_REQUEST');
    expect(
      errorCode(
        capture(() => makeService({ upstreamOverrides: { glm: 123 as unknown as string } })),
      ),
    ).toBe('BAD_REQUEST');
    expect(
      errorCode(
        capture(() =>
          makeService({
            upstreamOverrides: { glm: 'http://127.0.0.1:8080' },
            allowLoopbackHttp: false,
          }),
        ),
      ),
    ).toBe('BAD_REQUEST');
  });

  it('accepts HTTPS overrides and loopback HTTP only when explicitly enabled', () => {
    for (const baseUrl of [
      'http://127.0.0.1:8080/anthropic/',
      'http://localhost:4000',
      'http://[::1]:9',
    ]) {
      const service = makeService({ upstreamOverrides: { glm: baseUrl }, allowLoopbackHttp: true });
      expect(service.getUpstreamPreset('glm').baseUrl).toBe(
        baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl,
      );
      expect(service.getUpstreamPreset('glm').defaultModel).toBe(
        VAULT_UPSTREAM_PRESETS.glm.defaultModel,
      );
      expect(service.getUpstreamPreset('kimi')).toEqual(VAULT_UPSTREAM_PRESETS.kimi);
    }
    const internal = makeService({
      upstreamOverrides: { openai: 'https://llm.internal.example.com/v1' },
    });
    expect(internal.resolveUpstreamUrl('openai', '/chat/completions')).toBe(
      'https://llm.internal.example.com/v1/chat/completions',
    );
    // Public addresses and loopback over HTTPS are fine without the loopback-HTTP opt-in.
    for (const baseUrl of ['https://1.1.1.1/v1', 'https://127.0.0.1:8443/v1', 'https://[::1]:8443'])
      expect(
        makeService({ upstreamOverrides: { anthropic: baseUrl } }).getUpstreamPreset('anthropic')
          .baseUrl,
      ).toBe(baseUrl);
    expect(
      errorCode(
        capture(() => makeService({ upstreamOverrides: { anthropic: 'http://127.0.0.1' } })),
      ),
    ).toBe('BAD_REQUEST');
  });
});

describe('connectivity probe', () => {
  const servers: Server[] = [];
  type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
  const header = (value: string | string[] | undefined): string | undefined =>
    Array.isArray(value) ? value.join(',') : value;

  async function listen(handler: Handler): Promise<string> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  afterEach(async () => {
    await Promise.all(
      servers.map((server) => new Promise((r) => server.close(() => r(undefined)))),
    );
    servers.length = 0;
  });

  it('sends the key in the preset auth style without leaking it in results', async () => {
    const seen: Array<{
      url: string;
      method: string;
      authorization?: string;
      contentType?: string;
      anthropicVersion?: string;
      body: unknown;
    }> = [];
    const baseUrl = await listen((req, body, res) => {
      seen.push({
        url: req.url as string,
        method: req.method as string,
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        anthropicVersion: header(req.headers['anthropic-version']),
        body: JSON.parse(body),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const service = makeService({
      upstreamOverrides: { glm: `${baseUrl}/anthropic` },
      allowLoopbackHttp: true,
    });
    const result = await service.probeUpstream('glm', KEY_A);
    expect(result).toEqual({ ok: true, status: 200 });
    expectNoKeyMaterial(JSON.stringify(result), KEY_A);
    expect(seen[0]).toMatchObject({
      url: '/anthropic/v1/messages',
      method: 'POST',
      contentType: 'application/json',
      anthropicVersion: '2023-06-01',
      authorization: `Bearer ${KEY_A}`,
      body: { model: 'glm-4.6', max_tokens: 1 },
    });
    const keyId = await addKey(service, 'glm', KEY_A, {}, { probe: true });
    expect(service.getMetadata(keyId).status).toBe('active');
    expect(seen).toHaveLength(2);
    expectNoKeyMaterial(dumpDatabase(), KEY_A);
  });

  it('treats a 401 upstream as a rejected credential and stores nothing', async () => {
    const baseUrl = await listen((_req, _body, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"invalid api key"}');
    });
    const service = makeService({
      upstreamOverrides: { kimi: `${baseUrl}/anthropic` },
      allowLoopbackHttp: true,
    });
    expect(await service.probeUpstream('kimi', KEY_A)).toEqual({
      ok: false,
      reason: 'rejected',
      status: 401,
    });
    const failure = await service
      .add({ provider: 'kimi', apiKey: KEY_A, ...ALICE }, { probe: true })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(errorCode(failure)).toBe('BAD_REQUEST');
    expect(String((failure as Error).message)).not.toContain(KEY_A);
    expect(service.list()).toEqual([]);
  });

  it('never follows a redirecting upstream (redirect: error)', async () => {
    let targetHits = 0;
    const target = await listen((_req, _body, res) => {
      targetHits += 1;
      res.writeHead(200);
      res.end('{}');
    });
    const redirecting = await listen((_req, _body, res) => {
      res.writeHead(302, { location: `${target}/anthropic/v1/messages` });
      res.end();
    });
    const service = makeService({
      upstreamOverrides: { glm: `${redirecting}/anthropic` },
      allowLoopbackHttp: true,
    });
    expect(await service.probeUpstream('glm', KEY_A)).toEqual({
      ok: false,
      reason: 'unreachable',
      status: null,
    });
    const failure = await service
      .add({ provider: 'glm', apiKey: KEY_A, ...ALICE }, { probe: true })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(errorCode(failure)).toBe('EXTERNAL_UNAVAILABLE');
    expect(String((failure as Error).message)).not.toContain(KEY_A);
    expect(service.list()).toEqual([]);
    expect(targetHits).toBe(0);
  });

  it('treats an unreachable upstream and a non-auth HTTP error distinctly', async () => {
    const service = makeService({
      upstreamOverrides: { glm: 'http://127.0.0.1:9/anthropic' },
      allowLoopbackHttp: true,
    });
    expect(await service.probeUpstream('glm', KEY_A)).toEqual({
      ok: false,
      reason: 'unreachable',
      status: null,
    });
    const baseUrl = await listen((_req, _body, res) => {
      res.writeHead(404);
      res.end();
    });
    const notFoundUpstream = makeService({
      upstreamOverrides: { glm: `${baseUrl}/anthropic` },
      allowLoopbackHttp: true,
    });
    // A wrong base URL is a configuration fault, never a validated credential.
    expect(await notFoundUpstream.probeUpstream('glm', KEY_A)).toEqual({
      ok: false,
      reason: 'misconfigured',
      status: 404,
    });
    const failure = await notFoundUpstream
      .add({ provider: 'glm', apiKey: KEY_A, ...ALICE }, { probe: true })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(errorCode(failure)).toBe('EXTERNAL_UNAVAILABLE');
    expect(String((failure as Error).message)).toContain('HTTP 404');
    expect(String((failure as Error).message)).not.toContain(KEY_A);
    expect(notFoundUpstream.list()).toEqual([]);
  });

  it('satisfies a strict Messages upstream and refuses protocol or availability faults', async () => {
    const strict = await listen((req, body, res) => {
      if (req.headers['content-type'] !== 'application/json' || !req.headers['anthropic-version']) {
        res.writeHead(415);
        res.end();
        return;
      }
      const parsed = JSON.parse(body) as { model?: string; max_tokens?: number };
      if (parsed.model !== 'kimi-k2-thinking' || parsed.max_tokens !== 1) {
        res.writeHead(400);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const service = makeService({
      upstreamOverrides: { kimi: `${strict}/anthropic` },
      allowLoopbackHttp: true,
    });
    expect(await service.probeUpstream('kimi', KEY_A)).toEqual({ ok: true, status: 200 });
    const keyId = await addKey(service, 'kimi', KEY_A, {}, { probe: true });
    expect(service.getMetadata(keyId).status).toBe('active');

    const statusOf = async (status: number, reason: string, detail: string) => {
      const fake = await listen((_req, _body, res) => {
        res.writeHead(status);
        res.end();
      });
      const upstream = makeService({
        upstreamOverrides: { kimi: `${fake}/anthropic` },
        allowLoopbackHttp: true,
      });
      expect(await upstream.probeUpstream('kimi', KEY_A)).toEqual({ ok: false, reason, status });
      const before = upstream.list().length;
      const failure = await upstream
        .add({ provider: 'kimi', apiKey: KEY_A, ...ALICE }, { probe: true })
        .then(
          () => undefined,
          (err: unknown) => err,
        );
      expect(errorCode(failure)).toBe('EXTERNAL_UNAVAILABLE');
      expect(String((failure as Error).message)).toContain(`HTTP ${status}`);
      expect(String((failure as Error).message)).toContain(detail);
      expect(String((failure as Error).message)).not.toContain(KEY_A);
      expect(upstream.list()).toHaveLength(before);
    };
    await statusOf(415, 'misconfigured', 'did not accept');
    await statusOf(400, 'misconfigured', 'did not accept');
    await statusOf(503, 'unavailable', 'is unavailable');

    // A rate-limited credential still authenticated; rotation handles the cooldown.
    const limited = await listen((_req, _body, res) => {
      res.writeHead(429, { 'retry-after': '30' });
      res.end();
    });
    const throttled = makeService({
      upstreamOverrides: { kimi: `${limited}/anthropic` },
      allowLoopbackHttp: true,
    });
    expect(await throttled.probeUpstream('kimi', KEY_A)).toEqual({ ok: true, status: 429 });
    const before = throttled.list().length;
    await addKey(throttled, 'kimi', KEY_A, {}, { probe: true });
    expect(throttled.list()).toHaveLength(before + 1);
  });

  it('probes OpenAI-compatible presets with GET /models and bearer auth', async () => {
    const seen: Array<{ url: string; method: string; authorization?: string; apiKey?: string }> =
      [];
    const baseUrl = await listen((req, _body, res) => {
      const apiKeyHeader = req.headers['x-api-key'];
      seen.push({
        url: req.url as string,
        method: req.method as string,
        authorization: req.headers.authorization,
        apiKey: Array.isArray(apiKeyHeader) ? apiKeyHeader.join(',') : apiKeyHeader,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[]}');
    });
    const service = makeService({
      upstreamOverrides: { openai: `${baseUrl}/v1` },
      allowLoopbackHttp: true,
    });
    expect(await service.probeUpstream('openai', KEY_B)).toEqual({ ok: true, status: 200 });
    expect(seen[0]).toEqual({
      url: '/v1/models',
      method: 'GET',
      authorization: `Bearer ${KEY_B}`,
      apiKey: undefined,
    });
  });
});
