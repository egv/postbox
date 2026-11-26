import { describe, it, expect, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile, chmod, unlink, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { registerInput, mcpResult, tenant, tokens } from '../helpers/shared-026';
import { e2eHarness } from '../helpers/shared-026.e2e';
import type { RunnerConfiguration } from '../../src/adapters/shared-runner';

const registration = (config: RunnerConfiguration, key: string) => ({
  ...registerInput(key),
  scopeId: config.scopeId,
  hostId: config.hostId,
  agentId: config.agentId,
  bootId: key,
  maxConcurrent: config.maxConcurrent,
  roles: config.profiles.map((p) => p.role),
  capabilities: config.capabilities!,
  workspaceIds: config.workspaces.map((w) => w.id),
});

describe.each(['memory', 'sqlite'] as const)('%s production shared MCP bootstrap', (kind) => {
  it.each(['missing', 'oversize', 'array', 'object', 'error-object'] as const)(
    'preserves transport uncertainty for a committed registration with %s response body',
    async (shape) => {
      const h = await e2eHarness(kind);
      try {
        await h.bootstrap();
        const config = JSON.parse(await readFile(h.configs.a!, 'utf8')) as RunnerConfiguration;
        const input = registration(config, 'bridge-body-' + shape);
        h.transportFaults.responseBodies.set('host_register', shape);
        await expect(
          h.owners.a.callTool({ name: 'postbox_shared_host_register', arguments: input }),
        ).rejects.toThrow('coordinator response unknown');
        expect(h.store.listSharedSessions(tenant)).toHaveLength(1);
        const replay = await mcpResult(h.owners.a, 'host_register', input);
        expect(replay.isError).toBe(false);
        expect(replay.body).toMatchObject({ generation: 0, userId: 'user-a' });
        expect(h.store.listSharedSessions(tenant)).toHaveLength(1);
        const wire = h.trace.filter(
          (e) => e.operation === 'host_register' && e.requestId === input.requestId,
        );
        expect(wire).toHaveLength(2);
        expect(new Set(wire.map((e) => e.requestDigest)).size).toBe(1);
      } finally {
        await h.close();
      }
    },
    15000,
  );

  it('replays a committed HTTP registration when an intermediary returns an invalid Error object', async () => {
    const h = await e2eHarness(kind);
    try {
      await h.bootstrap();
      h.transportFaults.responseTransport = 'http';
      h.transportFaults.responseBodies.set('host_register', 'error-object');
      const runner = await h.start('a');
      await vi.waitFor(
        () => {
          expect(h.errors).toEqual([]);
          expect(runner.events.some((e) => e.event === 'registered')).toBe(true);
        },
        { timeout: 3000, interval: 20 },
      );
      expect(h.store.listSharedSessions(tenant)).toHaveLength(1);
      const wire = h.trace.filter((e) => e.operation === 'host_register' && e.subject === 'a');
      expect(wire).toHaveLength(2);
      expect(new Set(wire.map((e) => e.requestDigest)).size).toBe(1);
    } finally {
      await h.close();
    }
  }, 15000);

  it('autonomously retries malformed committed registration, assignment and outcome responses without fencing or duplicates', async () => {
    const h = await e2eHarness(kind, true);
    try {
      await h.bootstrap();
      const admitted = await h.admit();
      const runId = String(admitted.first.body.runId);
      h.transportFaults.responseBodies.set('host_register', 'missing');
      h.transportFaults.responseBodies.set('claim', 'oversize');
      h.transportFaults.responseBodies.set('outcome', 'array');
      await h.start('a');
      await h.start('b');
      await vi.waitFor(
        async () => {
          expect(h.errors).toEqual([]);
          expect(
            (
              await h.rpc('status', {
                contractVersion: '1.0',
                correlationId: 'malformed-response-convergence',
                runId,
              })
            ).body.state,
          ).toBe('done');
        },
        { timeout: 10000, interval: 30 },
      );
      const state = h.store.getSharedRun(tenant, runId)!.coordination!;
      expect(h.store.listSharedSessions(tenant)).toHaveLength(2);
      expect(state.assignments).toHaveLength(7);
      expect(new Set(state.assignments.map((a) => a.assignmentId)).size).toBe(7);
      expect(state.outcomes.filter((o) => o.outcome === 'completed')).toHaveLength(3);
      expect(state.reviewBindings).toHaveLength(3);
      for (const operation of ['host_register', 'claim', 'outcome']) {
        const calls = h.trace.filter(
          (e) =>
            e.operation === operation &&
            e.transport === 'mcp' &&
            e.subject === 'a' &&
            e.status === 200,
        );
        const first = calls[0]!;
        const retries = calls.filter((e) => e.requestId === first.requestId);
        expect(retries.length, operation).toBeGreaterThanOrEqual(2);
        expect(new Set(retries.map((e) => e.requestDigest)).size, operation).toBe(1);
      }
      expect(
        h.supervisors
          .flatMap((s) => s.runner.events)
          .filter((e) =>
            [
              'claim_rejected',
              'report_unknown_or_rejected',
              'execution_fenced_before_start',
            ].includes(String(e.event)),
          ),
      ).toEqual([]);
    } finally {
      await h.close();
    }
  }, 20000);
  it('keeps a lost committed HTTP response as transport uncertainty and exact replay recovers one registration', async () => {
    const h = await e2eHarness(kind);
    try {
      await h.bootstrap();
      const config = JSON.parse(await readFile(h.configs.a!, 'utf8')) as RunnerConfiguration;
      const input = registration(config, 'bridge-response-loss');
      h.transportFaults.dropResponses.add('host_register');
      await expect(
        h.owners.a.callTool({ name: 'postbox_shared_host_register', arguments: input }),
      ).rejects.toThrow('coordinator response unknown');
      const replay = await mcpResult(h.owners.a, 'host_register', input);
      expect(replay.isError).toBe(false);
      expect(replay.body).toMatchObject({ userId: 'user-a', poolId: 'pool-a', generation: 0 });
      expect(h.store.listSharedSessions(tenant)).toHaveLength(1);
    } finally {
      await h.close();
    }
  }, 15000);

  it('uses the private dedicated credential on each request and ignores forged legacy identity', async () => {
    const h = await e2eHarness(kind);
    try {
      await h.bootstrap();
      const config = JSON.parse(await readFile(h.configs.a!, 'utf8')) as RunnerConfiguration;
      const input = {
        ...registration(config, 'bridge-auth-boundary'),
        correlationId: 'bridge-auth-boundary',
      };
      expect((await mcpResult(h.owners.a, 'host_register', input)).isError).toBe(false);
      const snapshot = () =>
        JSON.stringify({
          runs: h.store.listSharedRuns(tenant),
          actors: h.store.listActors(tenant),
          presence: h.store.listPresence(tenant),
          sessions: h.store.listSharedSessions(tenant),
        });
      const before = snapshot();
      expect((await mcpResult(h.owners.a, 'host_register', input)).isError).toBe(false);
      const credential = h.shared.credentials.find((c) => c.id === 'contributor')!;
      for (const mutation of [
        'missing',
        'empty',
        'revoked',
        'legacy-audience',
        'unknown',
        'unsafe-mode',
        'symlink',
      ] as const) {
        if (mutation === 'missing') await unlink(config.credentialFile);
        if (mutation === 'empty') await writeFile(config.credentialFile, '', { mode: 0o600 });
        if (mutation === 'revoked') credential.revokedAt = h.clock.now().toISOString();
        if (mutation === 'legacy-audience') Object.assign(credential, { audience: 'legacy' });
        if (mutation === 'unknown')
          await writeFile(config.credentialFile, 'fake-legacy-credential', { mode: 0o600 });
        if (mutation === 'unsafe-mode') await chmod(config.credentialFile, 0o644);
        if (mutation === 'symlink') {
          const target = join(h.root, 'owned-credential-link-target');
          await writeFile(target, tokens.contributor, { mode: 0o600 });
          await unlink(config.credentialFile);
          await symlink(target, config.credentialFile);
        }
        const denied = await mcpResult(h.owners.a, 'host_register', input);
        expect(denied.isError, mutation).toBe(true);
        expect(denied.body, mutation).toMatchObject({
          code: 'UNAUTHENTICATED',
          correlationId: input.correlationId,
        });
        expect(snapshot(), mutation).toBe(before);
        credential.revokedAt = null;
        Object.assign(credential, { audience: 'shared-v1' });
        if (mutation === 'symlink') await unlink(config.credentialFile);
        await writeFile(config.credentialFile, tokens.contributor, { mode: 0o600 });
        await chmod(config.credentialFile, 0o600);
        expect((await mcpResult(h.owners.a, 'host_register', input)).isError).toBe(false);
      }
      const forged = await mcpResult(h.owners.a, 'host_register', {
        ...input,
        tenantId: tenant,
        actorId: 'forged',
        sharedBearer: tokens.operator,
      });
      expect(forged.isError).toBe(true);
      expect(forged.body.code).toBe('BAD_REQUEST');
      expect(
        (await h.owners.a.callTool({ name: 'postbox_heartbeat', arguments: {} })).isError,
      ).toBe(true);
      expect(snapshot()).toBe(before);
    } finally {
      await h.close();
    }
  }, 15000);

  it('rejects unsafe private configuration before initializing or calling the coordinator', async () => {
    const h = await e2eHarness(kind);
    try {
      const config = JSON.parse(await readFile(h.configs.a!, 'utf8')) as RunnerConfiguration;
      const path = join(h.root, 'invalid-bridge-config.json');
      const before = JSON.stringify(h.trace);
      for (const mutation of [
        'mode',
        'symlink',
        'missing',
        'field',
        'remote-http',
        'url-secret',
      ] as const) {
        const candidate = {
          ...config,
          ...(mutation === 'field' ? { actorId: 'forged' } : {}),
          ...(mutation === 'remote-http' ? { coordinatorUrl: 'http://example.invalid' } : {}),
          ...(mutation === 'url-secret'
            ? { coordinatorUrl: 'https://user:PRIVATE-URL-SECRET@example.invalid' }
            : {}),
        };
        if (mutation !== 'missing')
          await writeFile(path, JSON.stringify(candidate), { mode: 0o600 });
        if (mutation === 'mode') await chmod(path, 0o644);
        if (mutation === 'symlink') {
          await unlink(path);
          await symlink(h.configs.a!, path);
        }
        await expect(h.bridge(path)).rejects.toThrow();
        if (mutation !== 'missing') await unlink(path);
      }
      expect(JSON.stringify(h.trace)).toBe(before);
      expect(h.store.listSharedSessions(tenant)).toEqual([]);
      expect(h.store.listSharedRuns(tenant)).toEqual([]);
      expect(JSON.stringify(h.bridgeLaunches)).not.toMatch(/PRIVATE-URL-SECRET|fake-contributor/);
    } finally {
      await h.close();
    }
  }, 20000);

  it('refuses redirects with credentials and preserves authoritative structured HTTP denials', async () => {
    const h = await e2eHarness(kind);
    const observed: Array<{ authorization?: string; actor?: string; body: string }> = [];
    let redirected = 0;
    let deny = false;
    const upstream = createServer(async (request, response) => {
      let body = '';
      for await (const bytes of request) body += bytes;
      observed.push({
        authorization: request.headers.authorization,
        actor: request.headers['x-postbox-actor'] as string | undefined,
        body,
      });
      if (request.url === '/redirect-target') redirected++;
      if (deny) {
        response.writeHead(403, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            code: 'FORBIDDEN',
            message: 'boundary denial',
            correlationId: 'bridge-redirect-boundary',
          }),
        );
      } else {
        response.writeHead(302, { location: '/redirect-target' });
        response.end();
      }
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    try {
      const address = upstream.address();
      if (!address || typeof address === 'string') throw Error('missing private fake address');
      const config = JSON.parse(await readFile(h.ownerConfigs.a!, 'utf8')) as RunnerConfiguration;
      config.coordinatorUrl = 'http://127.0.0.1:' + address.port;
      const path = join(h.root, 'redirect-bridge.json');
      await writeFile(path, JSON.stringify(config), { mode: 0o600 });
      const client = await h.bridge(path);
      const input = {
        contractVersion: '1.0',
        correlationId: 'bridge-redirect-boundary',
        runId: 'fake-opaque-run',
      };
      await expect(
        client.callTool({ name: 'postbox_shared_status', arguments: input }),
      ).rejects.toThrow('coordinator response unknown');
      expect(redirected).toBe(0);
      expect(observed).toHaveLength(1);
      expect(observed[0]).toEqual({
        authorization: 'Bearer ' + tokens.contributor,
        actor: undefined,
        body: JSON.stringify(input),
      });
      deny = true;
      const denial = await mcpResult(client, 'status', input);
      expect(denial).toEqual({
        isError: true,
        body: { code: 'FORBIDDEN', message: 'boundary denial', correlationId: input.correlationId },
      });
      expect(h.store.listSharedSessions(tenant)).toEqual([]);
      expect(h.store.listSharedRuns(tenant)).toEqual([]);
    } finally {
      await h.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  }, 15000);
  it('starts an autonomous supervisor through the authenticated production coordinator bridge', async () => {
    const h = await e2eHarness(kind);
    await h.bootstrap();
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        'src/cli/shared-runner.ts',
        '--config',
        h.ownerConfigs.a!,
        '--coordinator-transport',
        'mcp',
      ],
      {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, TSX_DISABLE_CACHE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const closed = once(child, 'close');
    let output = '';
    child.stderr.on('data', (bytes) => {
      output = (output + String(bytes)).slice(-32000);
    });
    try {
      await vi.waitFor(
        () => {
          expect(child.exitCode, output).toBeNull();
          expect(output).toContain('"event":"registered"');
        },
        { timeout: 5000, interval: 20 },
      );
      expect(child.exitCode).toBeNull();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
      await h.close();
    }
  }, 15000);
});
