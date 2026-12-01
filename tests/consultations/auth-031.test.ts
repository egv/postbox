import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { FakeSpawner } from '../../src/services/spawner';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { callToolExpectError } from '../contract/harness';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-031-auth-'));
  dirs.push(dir);
  const dbPath = join(dir, 'isolated.sqlite');
  const store = new SqliteStore(dbPath);
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'multi' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
  );
  const credential = services.credentials.provision('tenant', 'Owner');
  const caller = { tenantId: credential.tenantId, actorId: credential.actorId };
  const body = {
    key: 'private',
    repoPath: dir,
    mode: 'advisor',
    question: 'Private question',
    scope: 'S',
    options: [],
    ruleOuts: [],
    sources: [{ path: 'src', identity: 'pin' }],
  };
  return { dir, dbPath, store, services, credential, caller, body };
}
it('HTTP multi checks live credentials on every owned read/replay and ignores conflicting labels', async () => {
  const f = fixture();
  const app = buildApp(f.services);
  await app.ready();
  try {
    const headers = {
      authorization: `Bearer ${f.credential.token}`,
      'x-postbox-actor': 'conflicting-label',
    };
    const prepare = await app.inject({
      method: 'POST',
      url: '/v1/consultations/prepare',
      headers,
      payload: f.body,
    });
    expect(prepare.statusCode, prepare.body).toBe(200);
    const id = (prepare.json() as { id: string }).id;
    expect(f.services.consultations.get(f.caller, { id }).id).toBe(id);
    const missing = await app.inject({
      method: 'POST',
      url: '/v1/consultations/get',
      headers: { 'x-postbox-actor': f.credential.actorId },
      payload: { id },
    });
    expect(missing.statusCode).toBe(401);
    const db = new Database(f.dbPath);
    db.prepare('UPDATE credential SET revoked_at=? WHERE actor_id=?').run(
      'revoked',
      f.credential.actorId,
    );
    db.close();
    for (const [op, payload] of [
      ['get', { id }],
      ['prepare', f.body],
      ['cancel', { id, key: 'cancel', expectedVersion: 1, reason: 'R' }],
      ['start', { id }],
    ] as const) {
      const response = await app.inject({
        method: 'POST',
        url: `/v1/consultations/${op}`,
        headers,
        payload,
      });
      expect(response.statusCode, response.body).toBe(401);
    }
  } finally {
    await app.close();
    f.store.close();
  }
});
it('actual stdio entrypoint refuses multi-mode consultation ownership for env labels, missing and revoked credentials', async () => {
  const f = fixture();
  const existing = f.services.consultations.prepare(f.caller, f.body);
  const retainedRecord = f.services.store.getConsultation(
    f.caller.tenantId,
    f.caller.actorId,
    existing.id,
  );
  const db = new Database(f.dbPath);
  db.prepare('UPDATE credential SET revoked_at=? WHERE actor_id=?').run(
    'revoked',
    f.credential.actorId,
  );
  db.close();
  f.store.close();
  const labelSets: Record<string, string>[] = [
    { POSTBOX_ACTOR: 'forged', POSTBOX_TENANT: 'wrong' },
    { POSTBOX_ACTOR: f.credential.actorId, POSTBOX_TENANT: 'tenant' },
    {
      POSTBOX_ACTOR: f.credential.actorId,
      POSTBOX_TENANT: 'tenant',
      POSTBOX_TOKEN: f.credential.token,
    },
  ];
  for (const labels of labelSets) {
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts'],
      cwd: process.cwd(),
      stderr: 'pipe',
      env: {
        ...inherited,
        ...labels,
        AUTH_MODE: 'multi',
        POSTBOX_DB: f.dbPath,
        POSTBOX_SPAWNER: 'none',
        HOST: '127.0.0.1',
        PORT: '0',
        LOG_LEVEL: 'silent',
      },
    });
    const client = new Client({ name: '031-context-fixture', version: '1' });
    try {
      await client.connect(transport);
      expect(
        (
          await callToolExpectError(client, 'postbox_config_preserve', {
            repoPath: f.dir,
            config: { maxParallelWorkers: 4 },
          })
        ).code,
      ).toBe('FORBIDDEN');
      for (const [op, payload] of [
        ['prepare', f.body],
        ['get', { id: existing.id }],
        ['cancel', { id: existing.id, key: 'cancel', expectedVersion: 1, reason: 'R' }],
        ['start', { id: existing.id }],
      ] as const)
        expect(
          (await callToolExpectError(client, `postbox_consultation_${op}`, payload)).code,
        ).toBe('FORBIDDEN');
    } finally {
      await client.close();
    }
  }
  const reopened = new SqliteStore(f.dbPath);
  try {
    expect(reopened.getConsultation(f.caller.tenantId, f.caller.actorId, existing.id)).toEqual(
      retainedRecord,
    );
  } finally {
    reopened.close();
  }
}, 45000);
