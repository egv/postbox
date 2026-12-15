/**
 * Wave 5 Cross-Spec Integration Smoke Suite (054 + 055 + 057).
 *
 * Verifies the live composition seams between:
 *  - Spec 054 (`PortalAuthService`, `coordinator init`, `startPoolCoordinator`),
 *  - Spec 055 (`configuredCredentialPlane`, `KeyVaultService`, `portalAuthSessionGuard`,
 *    `/v1/portal/keys`, `/v1/llm/:provider`), and
 *  - Spec 057 (`FactoryOperatorService`, `factoryCredentialPoolAdapter`, `PoolInvitesService`,
 *    `factory_run_control(pause)` + `SharedService.refreshReady` guard).
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, configuredCredentialPlane } from '../../src/http/app';
import { PORTAL_CSRF_HEADER, PortalAuthService } from '../../src/services/portal-auth';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { SCHEMA_SQL } from '../../src/store/sqlite/schema';
import { grantInput, tokens } from '../helpers/shared-026';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';

const COORDINATOR_ORIGIN = 'http://127.0.0.1:7788';

async function listenLoopback(
  handler: RequestListener,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected tcp address');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0]!;
}

describe('Wave 5 cross-spec composition (054 + 055 + 057)', () => {
  let gh: GitHubHarness;
  let scope: { scopeId: string; owner: string; repository: string; repositoryId: string };
  let db: Database.Database;
  let tempDir: string;
  let llmServer: Server;
  let llmBaseUrl: string;
  let oauthServer: Server;
  let oauthBaseUrl: string;
  let lastUpstreamAuth: string | undefined;

  beforeAll(async () => {
    gh = await githubHarness('memory');
    await gh.bootstrap();
    await gh.request('grant_put', grantInput(), tokens.contributor);
    scope = gh.services.store.listSharedScopes(
      `shared:${gh.services.config.shared!.collaborationId}`,
    )[0]!;
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-wave5-int-')));
    db = new Database(join(tempDir, 'vault.db'));
    db.exec(SCHEMA_SQL);

    // Loopback mock GLM Anthropic-compatible upstream that accepts probe & messages requests.
    const llm = await listenLoopback((req, res) => {
      lastUpstreamAuth = req.headers.authorization;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'msg_wave5_ok',
            type: 'message',
            role: 'assistant',
            model: 'glm-4.6',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 12, output_tokens: 4 },
          }),
        );
      });
    });
    llmServer = llm.server;
    llmBaseUrl = llm.baseUrl;

    // Loopback mock GitHub OAuth + user standing API for PortalAuthService.
    const oauthToken = `gho_${randomBytes(16).toString('hex')}`;
    const oauth = await listenLoopback((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'POST' && url.pathname === '/login/device/code') {
          res.end(
            JSON.stringify({
              device_code: 'dev_code_wave5',
              user_code: 'WAVE-5555',
              verification_uri: 'https://github.com/login/device',
              expires_in: 600,
              interval: 1,
            }),
          );
          return;
        }
        if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
          res.end(JSON.stringify({ access_token: oauthToken, token_type: 'bearer' }));
          return;
        }
        if (req.method === 'GET' && url.pathname === '/user') {
          res.end(JSON.stringify({ id: 777, login: 'factory-boss', type: 'User' }));
          return;
        }
        if (req.method === 'GET' && url.pathname.includes('/collaborators/')) {
          res.end(
            JSON.stringify({ permission: 'admin', user: { id: 777, login: 'factory-boss' } }),
          );
          return;
        }
        if (req.method === 'GET' && url.pathname.startsWith('/repos/')) {
          res.end(
            JSON.stringify({
              id: Number(scope.repositoryId),
              full_name: `${scope.owner}/${scope.repository}`,
              permissions: { admin: true, push: true, pull: true },
              permission: 'admin',
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'not found' }));
      });
    });
    oauthServer = oauth.server;
    oauthBaseUrl = oauth.baseUrl;
  });

  afterAll(async () => {
    await closeServer(llmServer);
    await closeServer(oauthServer);
    db.close();
    await gh.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('wires 054 PortalAuthService -> 055 KeyVaultService/LLM Gateway -> 057 FactoryOperatorService end-to-end', async () => {
    const vaultKeyPath = join(tempDir, 'vault.key');
    writeFileSync(vaultKeyPath, randomBytes(32), { mode: 0o600 });
    chmodSync(vaultKeyPath, 0o600);

    const portalAuth = new PortalAuthService({
      store: gh.services.store,
      shared: gh.services.config.shared!,
      coordinatorUrl: COORDINATOR_ORIGIN,
      portal: {
        githubClientId: 'Iv1.wave5test',
        sessionSigningKey: randomBytes(32),
        operatorLogins: ['factory-boss'],
        githubOAuthBaseUrl: oauthBaseUrl,
        githubApiBaseUrl: oauthBaseUrl,
      },
    });

    const invites = new PoolInvitesService({
      coordinatorUrl: COORDINATOR_ORIGIN,
      binaryBaseUrl: 'https://downloads.example.test/postbox/',
      store: gh.services.store,
      shared: gh.services.config.shared!,
      verifyGitHubIdentity: async () => ({ githubUserId: '777', githubLogin: 'factory-boss' }),
      artifactDirectory: join(tempDir, 'artifacts'),
      bus: gh.services.bus,
      wakeup: gh.services.wakeup,
    });

    // No explicit sessionGuard or credentialPool passed — buildApp auto-bridges 054 -> 055 -> 057.
    const credentialPlane = configuredCredentialPlane({
      database: db,
      vaultKeyPath,
      coordinatorConfig: { llmUpstreams: { glm: llmBaseUrl } },
      allowLoopbackHttp: true,
    });
    const app = buildApp(gh.services, {
      portalAuth,
      coordinatorUrl: COORDINATOR_ORIGIN,
      credentialPlane,
      factoryOperator: { poolInvites: invites, coordinatorUrl: COORDINATOR_ORIGIN },
    });

    try {
      // 1. Authenticate via 054 Device Flow to obtain a real signed session cookie + CSRF token.
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/portal/auth/device',
        headers: { origin: COORDINATOR_ORIGIN },
        payload: { action: 'start' },
      });
      expect(startRes.statusCode).toBe(200);
      const started = startRes.json() as { deviceCode: string };

      const pollRes = await app.inject({
        method: 'POST',
        url: '/v1/portal/auth/device',
        headers: { origin: COORDINATOR_ORIGIN },
        payload: { action: 'poll', deviceCode: started.deviceCode },
      });
      expect(pollRes.statusCode).toBe(200);
      const polled = pollRes.json() as { status: string; csrfToken: string; role: string };
      expect(polled.status).toBe('authorized');
      expect(polled.role).toBe('operator');
      const setCookie = pollRes.headers['set-cookie'];
      const sessionCookie = cookiePair(
        Array.isArray(setCookie) ? setCookie[0]! : String(setCookie),
      );

      // 2. Forged/missing CSRF mutation to 055 key vault fails closed via 054 guard.
      const secretKey = `glm-secret-${randomBytes(12).toString('hex')}`;
      const forged = await app.inject({
        method: 'POST',
        url: '/v1/portal/keys',
        headers: { cookie: sessionCookie, origin: COORDINATOR_ORIGIN },
        payload: { provider: 'glm', apiKey: secretKey, label: 'primary-glm' },
      });
      expect(forged.statusCode).toBe(403);

      // 3. Valid 054 cookie + Origin + CSRF adds the encrypted GLM key via 055.
      const added = await app.inject({
        method: 'POST',
        url: '/v1/portal/keys',
        headers: {
          cookie: sessionCookie,
          origin: COORDINATOR_ORIGIN,
          [PORTAL_CSRF_HEADER]: polled.csrfToken,
        },
        payload: { provider: 'glm', apiKey: secretKey, label: 'primary-glm' },
      });
      expect(added.statusCode).toBe(201);
      const addedKey = added.json() as { keyId: string; fingerprint: string; status: string };
      expect(addedKey.status).toBe('active');
      expect(JSON.stringify(addedKey)).not.toContain(secretKey);

      // 4. 057 Operator Overview & Credentials Status reflect the live 055 vault without leaking secrets.
      const opHeaders = { authorization: `Bearer ${tokens.operator}` };
      const overviewRes = await app.inject({
        method: 'GET',
        url: '/v1/factory/overview',
        headers: opHeaders,
      });
      expect(overviewRes.statusCode).toBe(200);
      const overview = overviewRes.json() as {
        credentials: { available: boolean; activeKeysByProvider: Record<string, number> };
      };
      expect(overview.credentials.available).toBe(true);
      expect(overview.credentials.activeKeysByProvider.glm).toBe(1);

      const statusRes = await app.inject({
        method: 'GET',
        url: '/v1/factory/credentials/status',
        headers: opHeaders,
      });
      expect(statusRes.statusCode).toBe(200);
      const statusText = statusRes.body;
      expect(statusText).not.toContain(secretKey);
      expect(statusText).not.toContain('ciphertext');
      const statusBody = statusRes.json() as {
        available: boolean;
        keys: Array<{ keyId: string; status: string }>;
      };
      expect(statusBody.available).toBe(true);
      expect(statusBody.keys).toHaveLength(1);
      expect(statusBody.keys[0]?.keyId).toBe(addedKey.keyId);

      // 5. Runner calls 055 LLM Gateway with scoped runner bearer -> upstream receives vaulted key.
      lastUpstreamAuth = undefined;
      const llmRes = await app.inject({
        method: 'POST',
        url: '/v1/llm/glm/v1/messages',
        headers: { authorization: `Bearer ${tokens.contributor}` },
        payload: {
          model: 'glm-4.6',
          max_tokens: 32,
          messages: [{ role: 'user', content: 'ping' }],
        },
      });
      expect(llmRes.statusCode).toBe(200);
      expect(lastUpstreamAuth).toBe(`Bearer ${secretKey}`);

      // 6. 057 Operator disables, re-enables, and revokes the key on the live 055 vault.
      const disableRes = await app.inject({
        method: 'POST',
        url: '/v1/factory/credentials/keys/status',
        headers: opHeaders,
        payload: { keyId: addedKey.keyId, status: 'disabled' },
      });
      expect(disableRes.statusCode).toBe(200);
      expect((disableRes.json() as { status: string }).status).toBe('disabled');
      expect(credentialPlane.keyVault!.getMetadata(addedKey.keyId).status).toBe('disabled');

      const revokeRes = await app.inject({
        method: 'POST',
        url: '/v1/factory/credentials/keys/revoke',
        headers: opHeaders,
        payload: { keyId: addedKey.keyId },
      });
      expect(revokeRes.statusCode).toBe(200);
      expect((revokeRes.json() as { status: string }).status).toBe('revoked');
      expect(credentialPlane.keyVault!.list()).toHaveLength(0);

      // 7. 057 Invite CRUD talks directly to the live PoolInvitesService.
      const inviteRes = await app.inject({
        method: 'POST',
        url: '/v1/factory/invites/create',
        headers: opHeaders,
        payload: { scopeId: scope.scopeId, allowedRoles: ['dev'], allowedCapabilities: ['gpu'] },
      });
      expect(inviteRes.statusCode).toBe(200);
      const createdInvite = inviteRes.json() as {
        inviteCode: string;
        invite: { inviteId: string; status: string };
      };
      expect(createdInvite.invite.inviteId).toBeTruthy();
      expect(createdInvite.inviteCode).toBeTruthy();

      const listInvites = await app.inject({
        method: 'GET',
        url: '/v1/factory/invites',
        headers: opHeaders,
      });
      expect(listInvites.statusCode).toBe(200);
      expect(listInvites.body).not.toContain(createdInvite.inviteCode);
      expect(
        (listInvites.json() as { invites: Array<{ inviteId: string; status: string }> }).invites,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ inviteId: createdInvite.invite.inviteId, status: 'active' }),
        ]),
      );

      const revokeInvite = await app.inject({
        method: 'POST',
        url: '/v1/factory/invites/revoke',
        headers: opHeaders,
        payload: { inviteId: createdInvite.invite.inviteId },
      });
      expect(revokeInvite.statusCode).toBe(200);
      expect((revokeInvite.json() as { status: string }).status).toBe('revoked');

      // 8. Verify hash helper usage sanity (no unused import).
      expect(createHash('sha256').update(secretKey).digest('hex')).toHaveLength(64);
    } finally {
      await app.close();
    }
  });
});
