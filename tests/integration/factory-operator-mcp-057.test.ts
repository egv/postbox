import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance } from 'fastify';
import { realpathSync } from 'node:fs';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runFactoryMcp } from '../../src/cli/factory-mcp';
import { runPostbox } from '../../src/cli/postbox';
import {
  containsSecretField,
  FactoryOperatorErrorSchema,
  FactoryOverviewResponseSchema,
  factoryOperatorCatalog,
  type FactoryAccountStatus,
  type FactoryCredentialPoolAdapter,
  type FactoryKeyStatus,
  type FactoryOperatorToolName,
  type FactoryReconcileAdapter,
  type ReconcileSummary,
} from '../../src/contracts/factory-operator';
import { PostboxError } from '../../src/domain/errors';
import type { Task } from '../../src/domain/types';
import { buildApp } from '../../src/http/app';
import { createFactoryMcpBridge, validateCoordinatorUrl } from '../../src/mcp/factory-bridge';
import { PoolInvitesService } from '../../src/services/pool-invites';
import {
  envelope,
  grantInput,
  hash,
  registerInput,
  tokens as baseTokens,
  workspace,
} from '../helpers/shared-026';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';

/**
 * FR-005 (Spec 057). One loopback shared coordinator (buildServices + buildApp, shared
 * profile) serves direct HTTP checks and the stdio bridge's own fetches, so both transports
 * are exercised against the same catalog, the same service and the same audit trail.
 * Scenarios build on each other and run in file order.
 */

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const tokens = { ...baseTokens, watcher: 'fake-watcher' };
/** Vault material planted in adapter payloads; none of it may ever cross back out. */
const RAW = {
  ciphertext: 'RAW-CIPHERTEXT-0123456789abcdef',
  authTag: 'RAW-AUTHTAG-0123456789abcdef',
  iv: 'RAW-IV-0123456789abcdef',
  key: 'sk-RAWKEY000000000000000000000',
  accessToken: 'RAW-ACCESSTOKEN-0123456789abcdef',
  refreshToken: 'RAW-REFRESHTOKEN-0123456789abcdef',
};
const FORBIDDEN = [
  tokens.operator,
  tokens.contributor,
  tokens.other,
  tokens.watcher,
  'ciphertext',
  'authTag',
  'PRIVATE KEY',
  'RAW-',
];

let gh: GitHubHarness;
let app: FastifyInstance;
let bare: FastifyInstance;
let baseUrl = '';
let bareUrl = '';
let root = '';
let credentialFile = '';
let runId = '';
let linuxSession: Session;
let macSession: Session;
let operator: Client;
/** Requests the coordinator's listener received under /v1/factory (credential failures add none). */
let httpRequests = 0;

interface Session {
  sessionId: string;
  generation: number;
}
type Fields = Record<string, unknown>;
const bridges: Array<{ client: Client; server: Server }> = [];
/** Every mutation made through the bridge, for the audit-trail check. */
const mutations: Array<{ action: string; correlationId: string }> = [];

// --- adapters ---------------------------------------------------------------------

function stubPool() {
  const keys: Array<Fields> = [
    {
      keyId: 'key-anthropic',
      provider: 'anthropic',
      label: 'Anthropic primary',
      fingerprint: 'sha256:aaaaaaaa',
      status: 'active',
      spentTodayUsd: 12.5,
      cooldownUntil: null,
      ciphertext: RAW.ciphertext,
      authTag: RAW.authTag,
      iv: RAW.iv,
      rawKey: RAW.key,
    },
    {
      keyId: 'key-openai',
      provider: 'openai',
      label: 'OpenAI spare',
      fingerprint: 'sha256:bbbbbbbb',
      status: 'cooldown',
      spentTodayUsd: 3,
      cooldownUntil: '2026-01-01T01:00:00.000Z',
      ciphertext: RAW.ciphertext,
      iv: RAW.iv,
    },
  ];
  const accounts: Array<Fields> = [
    {
      accountId: 'acct-claude',
      hostId: 'host-mac',
      harness: 'claude-code',
      profileId: 'profile-1',
      enabled: true,
      quotaState: 'ok',
      resetsAt: null,
      accessToken: RAW.accessToken,
      refreshToken: RAW.refreshToken,
    },
    {
      accountId: 'acct-codex',
      hostId: 'host-linux',
      harness: 'codex',
      profileId: 'profile-2',
      enabled: false,
      quotaState: 'paused_limit',
      resetsAt: '2026-01-01T02:00:00.000Z',
      accessToken: RAW.accessToken,
    },
  ];
  const calls: Array<{ method: string; args: unknown[]; correlationId: string }> = [];
  const adapter: FactoryCredentialPoolAdapter = {
    keys(context) {
      calls.push({ method: 'keys', args: [], correlationId: context.correlationId });
      return keys.map((key) => ({ ...key })) as unknown as FactoryKeyStatus[];
    },
    accounts(context) {
      calls.push({ method: 'accounts', args: [], correlationId: context.correlationId });
      return accounts.map((account) => ({ ...account })) as unknown as FactoryAccountStatus[];
    },
    setKeyStatus(keyId, status, context) {
      calls.push({
        method: 'setKeyStatus',
        args: [keyId, status],
        correlationId: context.correlationId,
      });
      const index = keys.findIndex((key) => key.keyId === keyId);
      if (index < 0) throw new Error(`no key ${RAW.key}`);
      keys[index] = { ...keys[index]!, status };
      return { ...keys[index] } as unknown as FactoryKeyStatus;
    },
    revokeKey(keyId, context) {
      calls.push({ method: 'revokeKey', args: [keyId], correlationId: context.correlationId });
      if (keyId === 'key-boom') throw new Error(`vault unreachable for ${RAW.key}`);
      const index = keys.findIndex((key) => key.keyId === keyId);
      if (index < 0) throw new PostboxError('NOT_FOUND', `no key ${RAW.key}`);
      keys[index] = { ...keys[index]!, status: 'revoked' };
      return { ...keys[index] } as unknown as FactoryKeyStatus;
    },
    setAccountEnabled(accountId, enabled, context) {
      calls.push({
        method: 'setAccountEnabled',
        args: [accountId, enabled],
        correlationId: context.correlationId,
      });
      const index = accounts.findIndex((account) => account.accountId === accountId);
      if (index < 0) throw new PostboxError('NOT_FOUND', `no account ${RAW.refreshToken}`);
      accounts[index] = { ...accounts[index]!, enabled };
      return { ...accounts[index] } as unknown as FactoryAccountStatus;
    },
  };
  return { adapter, calls };
}

function stubReconciler() {
  let hold: Promise<void> | null = null;
  let release: (() => void) | null = null;
  let entered: (() => void) | null = null;
  const correlations: string[] = [];
  const adapter: FactoryReconcileAdapter = async (context) => {
    correlations.push(context.correlationId);
    if (hold) {
      // The held sweep has taken the single-flight lock; a caller may now race it.
      entered?.();
      await hold;
    }
    const summary: ReconcileSummary = {
      alreadyRunning: false,
      scopesChecked: 2,
      issuesAdmitted: 3,
    };
    return summary;
  };
  return {
    adapter,
    correlations,
    /** Holds the next sweep and resolves once that sweep is inside the adapter. */
    block: () => {
      hold = new Promise<void>((done) => {
        release = done;
      });
      return new Promise<void>((done) => {
        entered = done;
      });
    },
    unblock: () => {
      hold = null;
      release?.();
      release = null;
      entered = null;
    },
  };
}
const pool = stubPool();
const reconciler = stubReconciler();

// --- transport helpers ------------------------------------------------------------

function sweep(text: string, body: unknown): void {
  for (const needle of FORBIDDEN) expect(text.includes(needle), `leaked ${needle}`).toBe(false);
  expect(containsSecretField(body), 'secret-shaped field name in response').toBe(false);
}

async function bridge(credential: string) {
  const server = createFactoryMcpBridge({
    coordinatorUrl: new URL(baseUrl),
    credentialFile: credential,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'factory-057', version: '1.0' });
  await client.connect(clientTransport);
  bridges.push({ client, server });
  return client;
}

/** One bridge call: every response is TypeBox-validated and swept for secret material. */
async function call(client: Client, name: string, args: Fields = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  expect(content).toHaveLength(1);
  expect(content[0]!.type).toBe('text');
  const text = content[0]!.text;
  const body = JSON.parse(text) as unknown;
  sweep(text, body);
  const tool = factoryOperatorCatalog.find((entry) => entry.name === name);
  if (result.isError) {
    // Either the bridge's own refusal or the coordinator's PostboxError envelope.
    expect(Value.Check(FactoryOperatorErrorSchema, body), `invalid error envelope: ${text}`).toBe(
      true,
    );
  } else {
    expect(tool, name).toBeDefined();
    expect(Value.Check(tool!.outputSchema, body), `${name} response failed its schema`).toBe(true);
  }
  return { isError: Boolean(result.isError), body: body as Fields, text };
}

/** A mutation through the bridge under its own correlation id, remembered for the audit check. */
async function mutate(client: Client, name: FactoryOperatorToolName, args: Fields = {}) {
  const correlationId = `mcp-${name.replace(/^factory_/, '')}-${mutations.length + 1}`;
  mutations.push({ action: name.replace(/^factory_/, ''), correlationId });
  const result = await call(client, name, { ...args, correlationId });
  expect(result.isError, `${name}: ${result.text}`).toBe(false);
  return result.body;
}

async function http(
  method: 'GET' | 'POST',
  path: string,
  options: {
    token?: string | null;
    query?: Fields;
    body?: unknown;
    headers?: Record<string, string>;
    base?: string;
  } = {},
) {
  const url = new URL(path, options.base ?? baseUrl);
  for (const [key, value] of Object.entries(options.query ?? {}))
    url.searchParams.set(key, String(value));
  const response = await fetch(url, {
    method,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify(options.body ?? {}) } : {}),
  });
  const text = await response.text();
  const json = text ? (JSON.parse(text) as Fields) : undefined;
  if (json) sweep(text, json);
  return { status: response.status, headers: response.headers, text, json };
}

// --- seeding: real SharedService operations through the harness coordinator ----------

async function registerRunner(input: Fields, token: string): Promise<Session> {
  const response = await gh.request('host_register', input, token);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as unknown as Session;
}

async function planRun(session: Session) {
  const envelopeFor = (role: string) => ({
    contractVersion: '1.0',
    correlationId: `inbox-${role}`,
    scopeId: 'scope',
    sessionId: session.sessionId,
    generation: session.generation,
    role,
    limit: 100,
    waitMs: 0,
  });
  const inbox = (await gh.request('inbox', envelopeFor('planner'), tokens.contributor)).body;
  const invitation = (inbox.deliveries as Array<Fields>)[0]!;
  expect(invitation.runId).toBe(runId);
  const claim = await gh.request(
    'claim',
    {
      ...envelope('planning'),
      runId,
      sessionId: session.sessionId,
      generation: session.generation,
      kind: 'planning',
      processInstanceId: 'planner-process',
      invitationMessageId: invitation.messageId,
      expectedPlanningAttempt: invitation.planningAttempt,
      designReviewReceiptId: 'design',
    },
    tokens.contributor,
  );
  expect(claim.status, JSON.stringify(claim.body)).toBe(200);
  const assignment = claim.body;
  const design = assignment.designAuthorization as Fields;
  const status = (
    await gh.request(
      'status',
      {
        contractVersion: '1.0',
        correlationId: 'status',
        runId,
        sessionId: session.sessionId,
        generation: session.generation,
      },
      tokens.contributor,
    )
  ).body;
  const plan = await gh.request(
    'plan',
    {
      ...envelope('plan'),
      runId,
      sessionId: session.sessionId,
      generation: session.generation,
      assignmentId: assignment.assignmentId,
      token: assignment.token,
      processInstanceId: assignment.processInstanceId,
      planningAttempt: assignment.planningAttempt,
      expectedRevision: status.revision,
      designManifestDigest: design.manifestDigest,
      designReviewReceiptId: design.receiptId,
      expectedDesignRegistryRevision: design.registryRevision,
      tasks: [
        {
          key: 'a',
          title: 'Build A',
          description: 'Build A on Linux',
          dependsOn: [],
          substantial: true,
          integration: false,
          role: 'worker',
          capabilities: ['linux'],
          reviewCapabilities: ['linux'],
        },
        {
          key: 'b',
          title: 'Build B',
          description: 'Build B on macOS',
          dependsOn: ['a'],
          substantial: true,
          integration: false,
          role: 'worker',
          capabilities: ['macos', 'xcode'],
          reviewCapabilities: ['macos'],
        },
        {
          key: 'integration',
          title: 'Integration',
          description: 'Integrate all work',
          dependsOn: ['a', 'b'],
          substantial: true,
          integration: true,
          role: 'worker',
          capabilities: ['linux', 'macos', 'xcode'],
          reviewCapabilities: ['linux'],
        },
      ],
    },
    tokens.contributor,
  );
  expect(plan.status, JSON.stringify(plan.body)).toBe(200);
}

/** What a worker session would see in its SharedService inbox right now. */
async function workerInbox(session: Session, token: string): Promise<Array<Fields>> {
  const response = await gh.request(
    'inbox',
    {
      contractVersion: '1.0',
      correlationId: 'inbox-worker',
      scopeId: 'scope',
      sessionId: session.sessionId,
      generation: session.generation,
      role: 'worker',
      limit: 100,
      waitMs: 0,
    },
    token,
  );
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return (response.body as { deliveries: Array<Fields> }).deliveries;
}

beforeAll(async () => {
  gh = await githubHarness('memory');
  // Registry credentials are read live by SharedService: widen the pool credentials so the
  // grants below may carry the specialist capabilities, and add an audit-only watcher.
  const registry = gh.shared.credentials;
  for (const entry of registry) {
    if (entry.poolId === 'pool-a') entry.capabilities = ['typescript', 'linux'];
    if (entry.poolId === 'pool-b') entry.capabilities = ['typescript', 'macos', 'xcode'];
  }
  registry.push({
    ...registry[0]!,
    id: 'watcher',
    tokenHash: hash(tokens.watcher),
    userId: 'user-watcher',
    permissions: ['audit'],
  });

  // One scope, one admitted run, one planned graph, two specialist runners.
  await gh.bootstrap();
  const grantA = await gh.request(
    'grant_put',
    { ...grantInput('grant-a'), capabilities: ['typescript', 'linux'] },
    tokens.contributor,
  );
  expect(grantA.status, JSON.stringify(grantA.body)).toBe(200);
  const grantB = await gh.request(
    'grant_put',
    {
      ...grantInput('grant-b'),
      poolId: 'pool-b',
      workspaces: [{ ...workspace, id: 'workspace-b' }],
      capabilities: ['typescript', 'macos', 'xcode'],
    },
    tokens.other,
  );
  expect(grantB.status, JSON.stringify(grantB.body)).toBe(200);
  const admitted = await gh.admit('admit-057');
  expect(admitted.status, JSON.stringify(admitted.body)).toBe(200);
  runId = String(admitted.body.runId);
  linuxSession = await registerRunner(
    {
      ...registerInput('register-linux'),
      hostId: 'host-linux',
      agentId: 'agent-linux',
      bootId: 'boot-linux',
      roles: ['planner', 'worker'],
      capabilities: ['linux'],
    },
    tokens.contributor,
  );
  await planRun(linuxSession);
  macSession = await registerRunner(
    {
      ...registerInput('register-mac'),
      hostId: 'host-mac',
      agentId: 'agent-mac',
      bootId: 'boot-mac',
      roles: ['worker'],
      capabilities: ['macos', 'xcode'],
      workspaceIds: ['workspace-b'],
    },
    tokens.other,
  );

  root = await mkdtemp(join(realpathSync(tmpdir()), 'factory-057-'));
  credentialFile = join(root, 'operator.token');
  await writeFile(credentialFile, `${tokens.operator}\n`, { mode: 0o600 });

  // The invite authority is the real pool. Its coordinator origin is this app's own URL,
  // which only exists once the listener is up, so the service holds a late-bound handle.
  const authority: { pool?: PoolInvitesService } = {};
  const lateInvites: Pick<
    PoolInvitesService,
    'create' | 'list' | 'revoke' | 'revokeRunnerCredential'
  > = {
    create: (bearer, raw) => authority.pool!.create(bearer, raw),
    list: (bearer, filter) => authority.pool!.list(bearer, filter),
    revoke: (bearer, inviteId) => authority.pool!.revoke(bearer, inviteId),
    revokeRunnerCredential: (bearer, credentialId, revokedAt) =>
      authority.pool!.revokeRunnerCredential(bearer, credentialId, revokedAt),
  };
  app = buildApp(gh.services, {
    factoryOperator: {
      credentialPool: pool.adapter,
      reconcileNow: reconciler.adapter,
      poolInvites: lateInvites,
      version: '0.5.7-test',
      startedAtMs: gh.clock.now().getTime() - 5_000,
    },
  });
  baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  app.server.on('request', (request) => {
    if (request.url?.startsWith('/v1/factory/')) httpRequests++;
  });
  authority.pool = new PoolInvitesService({
    coordinatorUrl: baseUrl,
    binaryBaseUrl: 'https://artifacts.example/releases',
    verifyGitHubIdentity: async () => null,
    shared: gh.shared,
    clock: gh.clock,
    store: gh.store,
    bus: gh.services.bus,
    wakeup: gh.services.wakeup,
  });
  // A second coordinator over the same services with no vault wired in.
  bare = buildApp(gh.services, {
    factoryOperator: { reconcileNow: reconciler.adapter, poolInvites: lateInvites },
  });
  bareUrl = await bare.listen({ port: 0, host: '127.0.0.1' });
  operator = await bridge(credentialFile);
});

afterAll(async () => {
  reconciler.unblock();
  for (const { client, server } of bridges) {
    await client.close();
    await server.close();
  }
  await app?.close();
  await bare?.close();
  await gh?.close();
  if (root) await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// -------------------------------------------------------------------------------------

describe('auth and listener enforcement', () => {
  it('exposes exactly the catalog over MCP with HTTP parity', async () => {
    const listed = await operator.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
      factoryOperatorCatalog.map((tool) => tool.name).sort(),
    );
    for (const tool of factoryOperatorCatalog) {
      const over = listed.tools.find((entry) => entry.name === tool.name)!;
      expect(over.description).toBe(tool.description);
      // The SDK relays the TypeBox schema with its symbol kinds; compare the plain JSON both
      // transports actually serialize.
      expect(JSON.parse(JSON.stringify(over.inputSchema))).toEqual(
        JSON.parse(JSON.stringify(tool.inputSchema)),
      );
    }
    const viaHttp = await http('GET', '/v1/factory/scopes', { token: tokens.operator });
    const viaMcp = await call(operator, 'factory_scopes_list');
    expect(viaHttp.status).toBe(200);
    expect(viaMcp.body).toEqual(viaHttp.json);
  });

  it('rejects a missing bearer on every /v1/factory/* route with a private 401', async () => {
    for (const tool of factoryOperatorCatalog) {
      const response = await http(tool.http.method, tool.http.path, {
        body: tool.http.method === 'POST' ? {} : undefined,
      });
      expect(response.status, tool.name).toBe(401);
      expect(response.json, tool.name).toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(response.headers.get('cache-control'), tool.name).toBe('no-store');
      expect(response.headers.get('referrer-policy'), tool.name).toBe('no-referrer');
      expect(response.headers.get('x-correlation-id'), tool.name).toMatch(ULID);
    }
    const wrong = await http('GET', '/v1/factory/overview', { token: 'not-a-token' });
    expect(wrong.status).toBe(401);
    expect(wrong.json?.code).toBe('UNAUTHENTICATED');
  });

  it('rejects runner and watcher tokens on HTTP and through the bridge', async () => {
    const runnerFile = join(root, 'runner.token');
    const watcherFile = join(root, 'watcher.token');
    await writeFile(runnerFile, `${tokens.contributor}\n`, { mode: 0o600 });
    await writeFile(watcherFile, `${tokens.watcher}\n`, { mode: 0o600 });
    const runnerClient = await bridge(runnerFile);
    const watcherClient = await bridge(watcherFile);
    for (const tool of factoryOperatorCatalog) {
      // Valid non-operator bearers are refused before any input is looked at (403, never 400).
      for (const token of [tokens.contributor, tokens.other, tokens.watcher]) {
        const response = await http(tool.http.method, tool.http.path, {
          token,
          body: tool.http.method === 'POST' ? {} : undefined,
        });
        expect(response.status, `${tool.name} ${token}`).toBe(403);
        expect(response.json, `${tool.name} ${token}`).toMatchObject({ code: 'FORBIDDEN' });
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    }
    // Through the bridge the same hold: the coordinator's 403 arrives for valid arguments
    // (invalid ones never leave the bridge, which refuses them locally).
    const valid: Array<[string, Fields]> = [
      ['factory_overview', {}],
      ['factory_runs_list', {}],
      ['factory_audit_tail', {}],
      ['factory_credentials_status', {}],
      ['factory_scope_disable', { scopeId: 'scope' }],
      ['factory_invite_revoke', { inviteId: 'invite' }],
      ['factory_runner_drain', { nodeId: 'node', draining: true }],
      ['factory_runner_revoke', { nodeId: 'node' }],
      ['factory_run_control', { runId: 'run', action: 'pause' }],
      ['factory_task_retry', { runId: 'run', taskId: 'task' }],
      ['factory_key_revoke', { keyId: 'key' }],
      ['factory_account_set_enabled', { accountId: 'acct', enabled: false }],
      [
        'factory_verification_recheck',
        {
          requestId: 'req-forbid-1',
          dryRun: true,
          confirmVerificationOnly: true,
          scopeId: 'scope',
          runId: 'run',
          taskId: 'task',
          expectedRevision: 0,
          expectedTaskAttempt: 1,
          sourceAttempt: 0,
          priorReviewId: 'rev-1',
          originalProducerMemberId: 'member-1',
          originalProducerUserId: 'user-1',
          baseSha: 'a'.repeat(40),
          commitSha: 'b'.repeat(40),
          treeSha: 'c'.repeat(40),
          sourceDigest: 'd'.repeat(64),
          checksDigest: 'e'.repeat(64),
          policyDigest: 'f'.repeat(64),
        },
      ],
    ];
    for (const client of [runnerClient, watcherClient])
      for (const [name, args] of valid) {
        const result = await call(client, name, args);
        expect(result.isError, name).toBe(true);
        expect(result.body.code, name).toBe('FORBIDDEN');
      }
  });

  it('propagates correlation ids and never caches', async () => {
    const header = await http('GET', '/v1/factory/overview', {
      token: tokens.operator,
      headers: { 'x-correlation-id': 'hdr-057' },
    });
    expect(header.headers.get('x-correlation-id')).toBe('hdr-057');
    expect(header.headers.get('cache-control')).toBe('no-store');
    const promoted = await http('POST', '/v1/factory/reconcile', {
      token: tokens.operator,
      headers: { 'x-correlation-id': 'ignored-once-promoted' },
      body: { correlationId: 'body-057' },
    });
    expect(promoted.status).toBe(200);
    expect(promoted.headers.get('x-correlation-id')).toBe('body-057');
    expect(reconciler.correlations.at(-1)).toBe('body-057');
    const missing = await http('GET', '/v1/factory/runs/inspect', {
      token: tokens.operator,
      query: { runId: 'nope' },
      headers: { 'x-correlation-id': 'err-057' },
    });
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({
      code: 'NOT_FOUND',
      message: 'run not found',
      correlationId: 'err-057',
    });
    expect(missing.headers.get('cache-control')).toBe('no-store');
    const bad = await http('GET', '/v1/factory/overview', {
      token: tokens.operator,
      query: { unexpected: '1' },
      headers: { 'x-correlation-id': 'bad-057' },
    });
    expect(bad.status).toBe(400);
    expect(bad.json?.correlationId).toBe('bad-057');
    // The bridge's own correlation id reaches the service and the audit trail.
    await call(operator, 'factory_reconcile_now', { correlationId: 'bridge-057' });
    expect(reconciler.correlations.at(-1)).toBe('bridge-057');
    const tail = (await call(operator, 'factory_audit_tail')).body.events as Array<Fields>;
    expect(tail.some((event) => event.correlationId === 'bridge-057')).toBe(true);
  });

  it('refuses unknown tools and invalid arguments before any HTTP request', async () => {
    const unknown = await call(operator, 'factory_nope', {});
    expect(unknown.body.code).toBe('NOT_FOUND');
    const before = httpRequests;
    const invalid = await call(operator, 'factory_runs_list', { limit: 500 });
    expect(invalid.isError).toBe(true);
    expect(invalid.body.code).toBe('BAD_REQUEST');
    const secretArg = await call(operator, 'factory_scope_disable', {
      scopeId: 'scope',
      apiKey: 'sk-abcdefghijklmnopqrstuvwx',
    });
    expect(secretArg.isError).toBe(true);
    expect(secretArg.body.code).toBe('BAD_REQUEST');
    expect(httpRequests).toBe(before);
  });

  it('does not mount factory routes in the legacy profile', async () => {
    for (const tool of factoryOperatorCatalog) {
      const response = await fetch(new URL(tool.http.path, gh.legacyUrl), {
        method: tool.http.method,
        headers: { authorization: `Bearer ${tokens.operator}` },
      });
      expect(response.status, tool.name).toBe(404);
    }
  });
});

describe('credential file hygiene and transport safety', () => {
  it('fails closed on a symlinked credential file before any HTTP request', async () => {
    const target = join(root, 'real.token');
    await writeFile(target, `${tokens.operator}\n`, { mode: 0o600 });
    const link = join(root, 'link.token');
    await symlink(target, link);
    const before = httpRequests;
    const result = await call(await bridge(link), 'factory_overview');
    expect(result.isError).toBe(true);
    expect(result.body).toEqual({
      code: 'UNAUTHENTICATED',
      message: 'invalid operator credential',
      correlationId: expect.stringMatching(ULID),
    });
    expect(httpRequests).toBe(before);
  });

  it('fails closed on a group/world-readable credential file before any HTTP request', async () => {
    const loose = join(root, 'loose.token');
    await writeFile(loose, `${tokens.operator}\n`, { mode: 0o644 });
    await chmod(loose, 0o644);
    // One bridge for all three states: a per-bridge cache would hide a missing re-read.
    const client = await bridge(loose);
    const before = httpRequests;
    const refused = await call(client, 'factory_overview');
    expect(refused.body).toEqual({
      code: 'UNAUTHENTICATED',
      message: 'invalid operator credential',
      correlationId: expect.stringMatching(ULID),
    });
    // Nothing left the bridge: the listener count is unchanged by the refusal.
    expect(httpRequests).toBe(before);
    await chmod(loose, 0o600);
    const accepted = await call(client, 'factory_overview');
    expect(accepted.isError).toBe(false);
    expect(httpRequests).toBe(before + 1);
    await chmod(loose, 0o640);
    const refusedAgain = await call(client, 'factory_overview');
    expect(refusedAgain.body.code).toBe('UNAUTHENTICATED');
    // Re-read on every call: the loosened file is refused again without reaching the coordinator.
    expect(httpRequests).toBe(before + 1);
  });

  it('fails closed on every other unusable credential without touching the coordinator', async () => {
    const empty = join(root, 'empty.token');
    await writeFile(empty, '', { mode: 0o600 });
    const spaced = join(root, 'spaced.token');
    await writeFile(spaced, `${tokens.operator} with whitespace\n`, { mode: 0o600 });
    const huge = join(root, 'huge.token');
    await writeFile(huge, `${tokens.operator}${'x'.repeat(9000)}`, { mode: 0o600 });
    const directory = join(root, 'directory.token');
    await symlink(root, directory);
    const before = httpRequests;
    for (const path of [
      empty,
      spaced,
      huge,
      directory,
      'relative.token',
      join(root, 'missing.token'),
    ]) {
      const result = await call(await bridge(path), 'factory_overview');
      expect(result.isError, path).toBe(true);
      expect(result.body.code, path).toBe('UNAUTHENTICATED');
    }
    expect(httpRequests).toBe(before);
  });

  it('rejects non-HTTPS non-loopback coordinator URLs', async () => {
    for (const bad of [
      'http://coordinator.example',
      'http://192.168.1.10:8443',
      'https://user:pass@factory.example',
      'https://factory.example/path',
      'https://factory.example/?q=1',
      'https://factory.example/#fragment',
      'ftp://factory.example',
    ])
      expect(() => validateCoordinatorUrl(bad), bad).toThrow();
    for (const good of [
      'https://factory.example',
      'http://127.0.0.1:4000',
      'http://localhost:4000',
      'http://[::1]:4000',
    ])
      expect(() => validateCoordinatorUrl(good), good).not.toThrow();
    expect(() =>
      createFactoryMcpBridge({
        coordinatorUrl: new URL('http://coordinator.example'),
        credentialFile,
      }),
    ).toThrow();
    await expect(
      runFactoryMcp([
        '--coordinator',
        'http://coordinator.example',
        '--credential-file',
        credentialFile,
        '--print-config',
      ]),
    ).rejects.toThrow();
  });
});

describe('User Story 1: single-call factory overview', () => {
  it('returns an accurate, validated, secret-free snapshot', async () => {
    const result = await call(operator, 'factory_overview');
    expect(result.isError).toBe(false);
    expect(Value.Check(FactoryOverviewResponseSchema, result.body)).toBe(true);
    expect(result.body).toEqual({
      server: { version: '0.5.7-test', uptimeSec: 5, listenerProfile: 'shared' },
      scopes: { total: 1, enabled: 1 },
      runs: { active: 1, paused: 0, needsHuman: 0, starved: 0 },
      runners: { online: 2, draining: 0, offline: 0, capabilities: ['linux', 'macos', 'xcode'] },
      credentials: {
        available: true,
        activeKeysByProvider: { anthropic: 1 },
        activeAccountsByHarness: { 'claude-code': 1 },
      },
    });
  });
});

describe('User Story 2: scopes, reconcile, invites and runners', () => {
  it('upserts, lists, disables and re-enables a scope', async () => {
    const listed = ((await call(operator, 'factory_scopes_list')).body.scopes as Array<Fields>)[0]!;
    const { repoScope, revision, createdAt, updatedAt, ...fields } = listed;
    void repoScope;
    void createdAt;
    void updatedAt;
    const upserted = await mutate(operator, 'factory_scope_upsert', {
      ...fields,
      maxConcurrent: 5,
      expectedRevision: revision,
    });
    expect(upserted).toMatchObject({
      scopeId: 'scope',
      maxConcurrent: 5,
      enabled: true,
      revision: (revision as number) + 1,
    });
    expect(
      ((await call(operator, 'factory_scopes_list')).body.scopes as Array<Fields>)[0],
    ).toMatchObject({ maxConcurrent: 5, revision: (revision as number) + 1 });
    // A stale revision on the live (enabled) scope is refused and audited as denied.
    const stale = await call(operator, 'factory_scope_disable', {
      scopeId: 'scope',
      expectedRevision: revision,
    });
    expect(stale.body.code).toBe('STALE_REVISION');
    const disabled = await mutate(operator, 'factory_scope_disable', { scopeId: 'scope' });
    expect(disabled).toMatchObject({
      scopeId: 'scope',
      enabled: false,
      revision: (revision as number) + 2,
    });
    expect(await mutate(operator, 'factory_scope_disable', { scopeId: 'scope' })).toEqual(disabled);
    expect(
      ((await call(operator, 'factory_scopes_list')).body.scopes as Array<Fields>)[0]!.enabled,
    ).toBe(false);
    expect((await call(operator, 'factory_overview')).body.scopes).toEqual({
      total: 1,
      enabled: 0,
    });
    // Re-enable so later scenarios have a live scope.
    const reenabled = await mutate(operator, 'factory_scope_upsert', {
      ...fields,
      maxConcurrent: 5,
      expectedRevision: (revision as number) + 2,
    });
    expect(reenabled).toMatchObject({ enabled: true, revision: (revision as number) + 3 });
  });

  it('triggers a bounded reconcile and guards against a concurrent sweep', async () => {
    expect(await mutate(operator, 'factory_reconcile_now')).toEqual({
      alreadyRunning: false,
      scopesChecked: 2,
      issuesAdmitted: 3,
    });
    // Hold the next sweep and wait until it has actually taken the single-flight lock before
    // racing it, so the second request can never arrive first.
    const inSweep = reconciler.block();
    const slow = call(operator, 'factory_reconcile_now', { correlationId: 'recon-slow' });
    let concurrent: Awaited<ReturnType<typeof call>> | undefined;
    try {
      await inSweep;
      concurrent = await call(operator, 'factory_reconcile_now', {
        correlationId: 'recon-concurrent',
      });
    } finally {
      reconciler.unblock();
    }
    expect(concurrent!.body).toEqual({
      alreadyRunning: true,
      scopesChecked: 0,
      issuesAdmitted: 0,
    });
    expect((await slow).body).toEqual({
      alreadyRunning: false,
      scopesChecked: 2,
      issuesAdmitted: 3,
    });
    // Only the held sweep reached the adapter; the guarded call never did.
    expect(reconciler.correlations).toEqual(expect.arrayContaining(['recon-slow']));
    expect(reconciler.correlations).not.toContain('recon-concurrent');
    mutations.push(
      { action: 'reconcile_now', correlationId: 'recon-slow' },
      { action: 'reconcile_now', correlationId: 'recon-concurrent' },
    );
  });

  it('mints, lists and revokes a capability-tagged invite', async () => {
    const created = await mutate(operator, 'factory_invite_create', {
      repoScope: 'owner/repo',
      allowedRoles: ['dev'],
      allowedCapabilities: ['macos', 'xcode', 'ios'],
      ttlSeconds: 600,
      maxUses: 2,
    });
    const inviteCode = created.inviteCode as string;
    expect(inviteCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.inviteUrl).toBe(`${baseUrl}/join/${inviteCode}`);
    expect(created.installCommand).toContain(`${baseUrl}/join/`);
    expect(created.invite).toMatchObject({
      scopeId: 'scope',
      repoScope: 'owner/repo',
      status: 'active',
      allowedRoles: ['dev'],
      allowedCapabilities: ['macos', 'xcode', 'ios'],
      maxUses: 2,
      usedCount: 0,
      revokedAt: null,
    });
    expect(Date.parse((created.invite as Fields).expiresAt as string)).toBe(
      gh.clock.now().getTime() + 600_000,
    );
    // Reserved and malformed capability tags are refused with the pool's own validation.
    const reserved = await call(operator, 'factory_invite_create', {
      repoScope: 'owner/repo',
      allowedRoles: ['dev'],
      allowedCapabilities: ['macos', 'qa'],
    });
    expect(reserved.body.code).toBe('INVALID_BODY');
    const malformed = await call(operator, 'factory_invite_create', {
      repoScope: 'owner/repo',
      allowedRoles: ['dev'],
      allowedCapabilities: ['not a tag'],
    });
    expect(malformed.isError).toBe(true);
    const both = await call(operator, 'factory_invite_create', {
      repoScope: 'owner/repo',
      scopeId: 'scope',
      allowedRoles: ['dev'],
    });
    expect(both.body.code).toBe('BAD_REQUEST');
    // Listing shows metadata only: neither the one-time code nor its hash.
    const listed = await call(operator, 'factory_invites_list');
    const invites = listed.body.invites as Array<Fields>;
    expect(invites.map((invite) => invite.inviteId)).toEqual([(created.invite as Fields).inviteId]);
    expect(listed.text).not.toContain(inviteCode);
    for (const invite of invites) expect(Object.keys(invite)).not.toContain('codeHash');
    expect(
      (await call(operator, 'factory_invites_list', { scopeId: 'scope' })).body
        .invites as Array<Fields>,
    ).toHaveLength(1);
    const revoked = await mutate(operator, 'factory_invite_revoke', {
      inviteId: (created.invite as Fields).inviteId,
    });
    expect(revoked).toMatchObject({ status: 'revoked', usedCount: 0 });
    expect(typeof revoked.revokedAt).toBe('string');
    expect(
      await mutate(operator, 'factory_invite_revoke', {
        inviteId: (created.invite as Fields).inviteId,
      }),
    ).toEqual(revoked);
    expect((await call(operator, 'factory_invites_list')).body).toEqual({ invites: [] });
    const withRevoked = (await call(operator, 'factory_invites_list', { includeRevoked: true }))
      .body.invites as Array<Fields>;
    expect(withRevoked).toMatchObject([
      { inviteId: (created.invite as Fields).inviteId, status: 'revoked' },
    ]);
    const unknown = await call(operator, 'factory_invite_revoke', { inviteId: 'nope' });
    expect(unknown.body.code).toBe('NOT_FOUND');
  });

  it('drains and undrains a runner, then revokes another', async () => {
    const runners = Object.fromEntries(
      ((await call(operator, 'factory_runners_list')).body.runners as Array<Fields>).map(
        (runner) => [runner.hostId, runner],
      ),
    ) as Record<string, Fields>;
    expect(runners['host-linux']).toMatchObject({
      nodeId: linuxSession.sessionId,
      scopeId: 'scope',
      state: 'online',
      draining: false,
      capabilities: ['linux'],
      providers: ['bb'],
      maxSlots: 2,
    });
    // Slot accounting is self-consistent: busy slots are exactly the active assignments.
    for (const runner of Object.values(runners))
      expect(runner!.busySlots).toBe((runner!.activeAssignments as Array<unknown>).length);
    expect(runners['host-mac']).toMatchObject({
      nodeId: macSession.sessionId,
      scopeId: 'scope',
      state: 'online',
      draining: false,
      capabilities: ['macos', 'xcode'],
    });
    expect(
      (await call(operator, 'factory_runners_list', { scopeId: 'scope' })).body.runners,
    ).toHaveLength(2);
    // Baseline: the Linux worker's inbox holds the ready work for task a.
    const work = (deliveries: Array<Fields>) =>
      deliveries.filter((delivery) => delivery.kind === 'work_available');
    expect(await workerInbox(linuxSession, tokens.contributor)).toHaveLength(1);
    const draining = await mutate(operator, 'factory_runner_drain', {
      nodeId: linuxSession.sessionId,
      draining: true,
    });
    expect(draining).toMatchObject({
      nodeId: linuxSession.sessionId,
      state: 'draining',
      draining: true,
      capabilities: ['linux'],
      maxSlots: 2,
    });
    expect(
      await mutate(operator, 'factory_runner_drain', {
        nodeId: linuxSession.sessionId,
        draining: true,
      }),
    ).toEqual(draining);
    expect(
      ((await call(operator, 'factory_runners_list')).body.runners as Array<Fields>).find(
        (runner) => runner.nodeId === linuxSession.sessionId,
      ),
    ).toMatchObject({ state: 'draining', draining: true });
    expect((await call(operator, 'factory_overview')).body.runners).toEqual({
      online: 1,
      draining: 1,
      offline: 0,
      capabilities: ['macos', 'xcode'],
    });
    // A drained runner finishes active leases but is offered no new work.
    expect(work(await workerInbox(linuxSession, tokens.contributor))).toEqual([]);
    const undrained = await mutate(operator, 'factory_runner_drain', {
      nodeId: linuxSession.sessionId,
      draining: false,
    });
    expect(undrained).toMatchObject({
      nodeId: linuxSession.sessionId,
      state: 'online',
      draining: false,
      capabilities: ['linux'],
    });
    expect(work(await workerInbox(linuxSession, tokens.contributor))).toHaveLength(1);
    const unknown = await call(operator, 'factory_runner_drain', {
      nodeId: 'ghost',
      draining: true,
    });
    expect(unknown.body.code).toBe('NOT_FOUND');
    // Revoke: the session is fenced and its credential (never the operator's own) is revoked.
    const revoked = await mutate(operator, 'factory_runner_revoke', {
      nodeId: macSession.sessionId,
    });
    expect(revoked).toEqual({
      nodeId: macSession.sessionId,
      revokedAt: gh.clock.now().toISOString(),
    });
    expect(
      ((await call(operator, 'factory_runners_list')).body.runners as Array<Fields>).map(
        (runner) => runner.hostId,
      ),
    ).toEqual(['host-linux']);
    expect((await call(operator, 'factory_overview')).body.runners).toEqual({
      online: 1,
      draining: 0,
      offline: 0,
      capabilities: ['linux'],
    });
    expect(
      (
        await gh.request(
          'inbox',
          {
            contractVersion: '1.0',
            correlationId: 'inbox-fenced',
            scopeId: 'scope',
            sessionId: macSession.sessionId,
            generation: macSession.generation,
            role: 'worker',
            limit: 10,
            waitMs: 0,
          },
          tokens.other,
        )
      ).status,
    ).toBe(401);
    expect((await http('GET', '/v1/factory/overview', { token: tokens.operator })).status).toBe(
      200,
    );
    // The runner's credential is marked revoked in the registry; the operator's own is untouched.
    expect(gh.shared.credentials.find((entry) => entry.id === 'other')!.revokedAt).toBe(
      gh.clock.now().toISOString(),
    );
    expect(gh.shared.credentials.find((entry) => entry.id === 'operator')!.revokedAt).toBeNull();
    // A fenced session is no longer a runner: a second revoke is refused cleanly, never applied.
    const again = await call(operator, 'factory_runner_revoke', { nodeId: macSession.sessionId });
    expect(again.isError).toBe(true);
    expect(['NOT_FOUND', 'CONFLICT']).toContain(again.body.code);
  });
});

describe('User Story 3: runs, task retry, credential pool, audit tail, --print-config', () => {
  it('lists and inspects the run, then retries a needs_human task with guidance', async () => {
    const runs = (await call(operator, 'factory_runs_list')).body.runs as Array<Fields>;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      runId,
      scopeId: 'scope',
      state: 'executing',
      bucket: 'active',
      ownerNeeded: false,
    });
    expect(runs[0]!.counts).toMatchObject({ totalTasks: 3, shippedTasks: 0, blockedTasks: 2 });
    expect((await call(operator, 'factory_runs_list', { state: 'paused' })).body).toEqual({
      runs: [],
    });
    expect(
      (await call(operator, 'factory_runs_list', { scopeId: 'scope', limit: 1 })).body.runs,
    ).toHaveLength(1);
    const inspect = (await call(operator, 'factory_run_inspect', { runId })).body;
    expect(typeof inspect.brief).toBe('string');
    const byTitle = Object.fromEntries(
      (inspect.tasks as Array<Fields>).map((task) => [task.title, task]),
    );
    expect(byTitle).toEqual({
      'Build A': expect.objectContaining({ state: 'ready', attempt: 0 }),
      'Build B': expect.objectContaining({ state: 'blocked', attempt: 0 }),
      Integration: expect.objectContaining({ state: 'blocked', attempt: 0 }),
    });
    expect((await call(operator, 'factory_run_inspect', { runId: 'ghost' })).body.code).toBe(
      'NOT_FOUND',
    );

    // The worker's attempt needs a human (native rows stay authoritative).
    const taskA = gh.store.listTasks(runId).find((task) => task.state === 'ready')!;
    gh.store.updateTask({
      ...taskA,
      state: 'needs_human',
      updatedAt: gh.clock.now().toISOString(),
    } satisfies Task);
    const held = (await call(operator, 'factory_run_inspect', { runId })).body;
    expect((held.tasks as Array<Fields>).find((task) => task.taskId === taskA.id)).toMatchObject({
      state: 'needs_human',
      attempt: 0,
    });
    expect(held.ownerNeeded).toBe(true);
    expect((await call(operator, 'factory_overview')).body.runs).toMatchObject({ needsHuman: 1 });

    const retried = await mutate(operator, 'factory_task_retry', {
      runId,
      taskId: taskA.id,
      guidance: 'Re-run the lint step and attach the full log',
    });
    expect(retried).toEqual({
      runId,
      taskId: taskA.id,
      state: 'ready',
      attempt: 1,
      guidance: 'Re-run the lint step and attach the full log',
      updatedAt: gh.clock.now().toISOString(),
    });
    const after = (await call(operator, 'factory_run_inspect', { runId })).body;
    expect((after.tasks as Array<Fields>).find((task) => task.taskId === taskA.id)).toMatchObject({
      state: 'ready',
      attempt: 1,
    });
    expect(after.ownerNeeded).toBe(false);
    // Guidance is recorded durably as inspectable activity and travels with the republished attempt.
    const guidance = gh.store.listCrewActivity(runId).find((event) => event.kind === 'guidance');
    expect(JSON.stringify(guidance)).toContain('Re-run the lint step and attach the full log');
    const offers = (await workerInbox(linuxSession, tokens.contributor)).filter(
      (delivery) => delivery.kind === 'work_available',
    );
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ taskId: taskA.id, attempt: 1 });
    expect(offers[0]!.summary).toContain('Operator guidance: Re-run the lint step');
    // The same task cannot be retried again until it needs a human again.
    expect(
      (await call(operator, 'factory_task_retry', { runId, taskId: taskA.id })).body.code,
    ).toBe('CONFLICT');
    expect((await call(operator, 'factory_task_retry', { runId, taskId: 'ghost' })).body.code).toBe(
      'NOT_FOUND',
    );
  });

  it('retries failed work once and replaces the previous worker invitation', async () => {
    const task = gh.store.listTasks(runId).find((item) => item.state === 'ready')!;
    gh.store.updateTask({ ...task, state: 'failed', updatedAt: gh.clock.now().toISOString() });
    const attention = await call(operator, 'factory_run_inspect', { runId });
    expect(attention.body).toMatchObject({
      bucket: 'needs_attention',
      waitReason: 'waiting_on_operator_triage',
    });
    const args = { runId, taskId: task.id, guidance: 'Retry after the runner fix' };
    expect(await mutate(operator, 'factory_task_retry', args)).toMatchObject({
      ...args,
      state: 'ready',
      attempt: task.attempt + 1,
    });
    expect((await call(operator, 'factory_task_retry', args)).body.code).toBe('CONFLICT');
    const offers = (await workerInbox(linuxSession, tokens.contributor)).filter(
      (delivery) => delivery.kind === 'work_available' && delivery.taskId === task.id,
    );
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ attempt: task.attempt + 1 });
    expect(offers[0]!.summary).toContain(args.guidance);
    expect(gh.store.getSharedRun(task.tenantId, runId)?.taskLabels[task.id]?.retryGuidance).toEqual(
      { attempt: task.attempt + 1, text: args.guidance },
    );
  });

  it('pauses, resumes and cancels the run', async () => {
    const task = gh.store.listTasks(runId).find((item) => item.state === 'ready')!;
    gh.store.updateTask({ ...task, state: 'failed' });
    await mutate(operator, 'factory_task_retry', {
      runId,
      taskId: task.id,
      guidance: 'Keep this through pause',
    });
    // Whatever the worker is offered before the pause must be offered again, unchanged,
    // after the resume (the attempt depends on which scenarios ran before this one).
    const offered = (await workerInbox(linuxSession, tokens.contributor)).filter(
      (delivery) => delivery.kind === 'work_available',
    );
    expect(offered.length).toBeGreaterThan(0);
    const shape = (deliveries: Array<Fields>) =>
      deliveries
        .filter((delivery) => delivery.kind === 'work_available')
        .map(({ taskId, attempt }) => ({ kind: 'work_available', taskId, attempt }));
    const paused = await mutate(operator, 'factory_run_control', { runId, action: 'pause' });
    expect(paused).toMatchObject({ runId, action: 'pause', state: 'paused' });
    expect((await call(operator, 'factory_run_inspect', { runId })).body).toMatchObject({
      state: 'paused',
      bucket: 'needs_attention',
      waitReason: 'waiting_on_operator_triage',
    });
    expect(
      (await call(operator, 'factory_runs_list', { state: 'paused' })).body.runs,
    ).toMatchObject([{ runId }]);
    // Invitations are withdrawn while paused, so nothing can be claimed.
    expect(await workerInbox(linuxSession, tokens.contributor)).toEqual([]);
    expect(await mutate(operator, 'factory_run_control', { runId, action: 'pause' })).toEqual(
      paused,
    );
    const resumed = await mutate(operator, 'factory_run_control', { runId, action: 'resume' });
    expect(resumed).toMatchObject({ runId, action: 'resume', state: 'executing' });
    expect(shape(await workerInbox(linuxSession, tokens.contributor))).toEqual(shape(offered));
    // Resuming a running run is an idempotent no-op.
    expect((await mutate(operator, 'factory_run_control', { runId, action: 'resume' })).state).toBe(
      'executing',
    );
    expect(gh.store.getSharedRun(task.tenantId, runId)?.taskLabels[task.id]?.retryGuidance).toEqual(
      { attempt: task.attempt + 1, text: 'Keep this through pause' },
    );
    const cancelled = await mutate(operator, 'factory_run_control', { runId, action: 'cancel' });
    expect(cancelled).toMatchObject({ runId, action: 'cancel', state: 'stopped' });
    expect((await call(operator, 'factory_run_inspect', { runId })).body).toMatchObject({
      state: 'stopped',
      bucket: 'recent_completed',
    });
    expect(
      (await call(operator, 'factory_runs_list', { state: 'stopped' })).body.runs,
    ).toMatchObject([{ runId }]);
    expect((await call(operator, 'factory_overview')).body.runs).toMatchObject({
      active: 0,
      paused: 0,
    });
    // A closed run can neither be resumed, paused nor retried into.
    for (const [name, args] of [
      ['factory_run_control', { action: 'resume' }],
      ['factory_run_control', { action: 'pause' }],
    ] as const)
      expect((await call(operator, name, { runId, ...args })).body.code).toBe('CONFLICT');
    expect(
      (await call(operator, 'factory_run_control', { runId: 'ghost', action: 'pause' })).body.code,
    ).toBe('NOT_FOUND');
  });

  it('projects credential pool metadata and drives the adapter without leaking vault material', async () => {
    const status = await call(operator, 'factory_credentials_status');
    expect(status.body).toEqual({
      available: true,
      keys: [
        {
          keyId: 'key-anthropic',
          provider: 'anthropic',
          label: 'Anthropic primary',
          fingerprint: 'sha256:aaaaaaaa',
          status: 'active',
          spentTodayUsd: 12.5,
          cooldownUntil: null,
        },
        {
          keyId: 'key-openai',
          provider: 'openai',
          label: 'OpenAI spare',
          fingerprint: 'sha256:bbbbbbbb',
          status: 'cooldown',
          spentTodayUsd: 3,
          cooldownUntil: '2026-01-01T01:00:00.000Z',
        },
      ],
      accounts: [
        {
          accountId: 'acct-claude',
          hostId: 'host-mac',
          harness: 'claude-code',
          profileId: 'profile-1',
          enabled: true,
          quotaState: 'ok',
          resetsAt: null,
        },
        {
          accountId: 'acct-codex',
          hostId: 'host-linux',
          harness: 'codex',
          profileId: 'profile-2',
          enabled: false,
          quotaState: 'paused_limit',
          resetsAt: '2026-01-01T02:00:00.000Z',
        },
      ],
    });
    expect(pool.calls.at(-2)?.correlationId).toMatch(ULID);
    expect(
      await mutate(operator, 'factory_key_set_status', { keyId: 'key-openai', status: 'disabled' }),
    ).toMatchObject({ keyId: 'key-openai', status: 'disabled' });
    expect(
      await mutate(operator, 'factory_key_set_status', { keyId: 'key-openai', status: 'active' }),
    ).toMatchObject({ keyId: 'key-openai', status: 'active' });
    expect(await mutate(operator, 'factory_key_revoke', { keyId: 'key-anthropic' })).toMatchObject({
      keyId: 'key-anthropic',
      status: 'revoked',
    });
    expect(
      await mutate(operator, 'factory_account_set_enabled', {
        accountId: 'acct-codex',
        enabled: true,
      }),
    ).toMatchObject({ accountId: 'acct-codex', enabled: true });
    // The adapter is called with the request's promoted correlation id.
    expect(pool.calls.at(-1)).toEqual({
      method: 'setAccountEnabled',
      args: ['acct-codex', true],
      correlationId: mutations.at(-1)!.correlationId,
    });
    expect((await call(operator, 'factory_overview')).body.credentials).toEqual({
      available: true,
      activeKeysByProvider: { openai: 1 },
      activeAccountsByHarness: { 'claude-code': 1, codex: 1 },
    });
    // Foreign adapter failures keep their code at most; the message is never forwarded.
    expect((await call(operator, 'factory_key_revoke', { keyId: 'key-boom' })).body).toEqual({
      code: 'EXTERNAL_UNAVAILABLE',
      message: 'credential pool unavailable',
      correlationId: expect.stringMatching(ULID),
    });
    expect((await call(operator, 'factory_key_revoke', { keyId: 'key-ghost' })).body).toMatchObject(
      { code: 'NOT_FOUND', message: 'credential pool entry not found' },
    );
    // No adapter wired in: status reports the vault as off and mutations fail cleanly.
    const bareStatus = await http('GET', '/v1/factory/credentials/status', {
      token: tokens.operator,
      base: bareUrl,
    });
    expect(bareStatus.json).toEqual({ available: false, keys: [], accounts: [] });
    const bareMutation = await http('POST', '/v1/factory/credentials/keys/status', {
      token: tokens.operator,
      body: { keyId: 'key-anthropic', status: 'active' },
      base: bareUrl,
    });
    expect(bareMutation.status).toBe(503);
    expect(bareMutation.json).toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
    expect(bareMutation.headers.get('cache-control')).toBe('no-store');
  });

  it('records every mutation in a bounded audit trail with its correlation id', async () => {
    // Arrange the two event kinds this test relies on here, so it holds on its own and not
    // only after the User Story 2 sweeps: a reconcile writes an operator event plus a
    // reconciler-source event, and a refused mutation writes a denied outcome.
    const sweep = await mutate(operator, 'factory_reconcile_now');
    expect(sweep.alreadyRunning).toBe(false);
    const sweepId = mutations.at(-1)!.correlationId;
    const denied = await call(operator, 'factory_invite_revoke', {
      inviteId: 'audit-nope',
      correlationId: 'audit-denied',
    });
    expect(denied.body.code).toBe('NOT_FOUND');
    const events = (await call(operator, 'factory_audit_tail', { limit: 100 })).body
      .events as Array<Fields>;
    expect(events.length).toBeLessThanOrEqual(100);
    const ids = new Set(events.map((event) => event.correlationId));
    // Every mutation made so far in this run is present under its own correlation id...
    for (const { action, correlationId } of mutations)
      expect(ids.has(correlationId), `${action} ${correlationId}`).toBe(true);
    const actions = new Set(events.map((event) => event.action));
    for (const { action } of mutations) expect(actions.has(action), action).toBe(true);
    // ...including the sweep (operator and reconciler sources) and the refusal (denied).
    expect(
      events.some(
        (event) =>
          event.source === 'reconciler' &&
          event.action === 'reconcile_sweep' &&
          event.correlationId === sweepId &&
          event.outcome === 'applied',
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.source === 'operator' &&
          event.action === 'reconcile_now' &&
          event.correlationId === sweepId,
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.outcome === 'denied' &&
          event.action === 'invite_revoke' &&
          event.correlationId === 'audit-denied' &&
          (event.detail as Fields | undefined)?.status === 'not_found',
      ),
    ).toBe(true);
    // Newest first, operator-attributed, denied outcomes kept.
    const sequences = events.map((event) => event.sequence);
    expect([...sequences].sort((a, b) => Number(b) - Number(a))).toEqual(sequences);
    // Every event is attributed to the operator (operator actions and the sweep they trigger).
    expect(
      events.every(
        (event) =>
          ['operator', 'reconciler'].includes(event.source as string) &&
          event.actorUserId === 'user-operator' &&
          typeof event.correlationId === 'string',
      ),
    ).toBe(true);
    // The default bound is 50 and the ceiling is 100; enough newer events push older ones out.
    for (let index = 0; index < 110; index++)
      expect(
        (
          await http('POST', '/v1/factory/reconcile', {
            token: tokens.operator,
            body: { correlationId: `bound-${index}` },
          })
        ).status,
      ).toBe(200);
    const capped = (await call(operator, 'factory_audit_tail', { limit: 100 })).body
      .events as Array<Fields>;
    expect(capped).toHaveLength(100);
    expect(new Set(capped.map((event) => event.correlationId)).has('bound-109')).toBe(true);
    expect(
      new Set(capped.map((event) => event.correlationId)).has(mutations[0]!.correlationId),
    ).toBe(false);
    expect((await call(operator, 'factory_audit_tail')).body.events).toHaveLength(50);
    expect((await call(operator, 'factory_audit_tail', { limit: 1 })).body.events).toHaveLength(1);
    // The bound is part of the contract: the bridge refuses 101 before any HTTP request.
    const before = httpRequests;
    expect((await call(operator, 'factory_audit_tail', { limit: 101 })).body.code).toBe(
      'BAD_REQUEST',
    );
    expect(httpRequests).toBe(before);
  });

  it('prints a clean mcpServers snippet without reading the credential file', async () => {
    const sentinel = join(root, 'sentinel.token');
    await writeFile(sentinel, 'SENTINEL-OPERATOR-TOKEN-VALUE', { mode: 0o600 });
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        writes.push(String(chunk));
        return true;
      });
    try {
      await runFactoryMcp([
        '--print-config',
        '--coordinator',
        baseUrl,
        '--credential-file',
        sentinel,
      ]);
      const out = writes.join('');
      expect(JSON.parse(out)).toEqual({
        mcpServers: {
          'postbox-factory-operator': {
            command: 'postbox',
            args: [
              'factory-mcp',
              '--coordinator',
              new URL(baseUrl).origin,
              '--credential-file',
              resolve(sentinel),
            ],
          },
        },
      });
      expect(out).not.toContain('SENTINEL');
      expect(out.endsWith('\n')).toBe(true);
      // A path that does not exist still prints: nothing is stat'ed, resolved on disk or read.
      writes.length = 0;
      const ghost = join(root, 'does-not-exist.token');
      await runPostbox([
        'factory-mcp',
        '--print-config',
        '--coordinator',
        'https://factory.example',
        '--credential-file',
        ghost,
      ]);
      expect(JSON.parse(writes.join('')).mcpServers['postbox-factory-operator'].args).toEqual([
        'factory-mcp',
        '--coordinator',
        'https://factory.example',
        '--credential-file',
        ghost,
      ]);
      writes.length = 0;
      await runPostbox(['help']);
      expect(writes.join('')).toContain(
        'postbox factory-mcp --coordinator URL --credential-file PATH [--print-config]',
      );
    } finally {
      spy.mockRestore();
    }
    // Strict argument parsing: known flags only, each once, never without a value.
    for (const args of [
      [],
      ['--coordinator', baseUrl],
      ['--credential-file', credentialFile],
      ['--coordinator', baseUrl, '--credential-file', credentialFile, '--coordinator', baseUrl],
      ['--coordinator', baseUrl, '--credential-file'],
      [
        '--coordinator',
        baseUrl,
        '--credential-file',
        credentialFile,
        '--print-config',
        '--print-config',
      ],
      ['--coordinator', baseUrl, '--credential-file', credentialFile, '--verbose'],
    ])
      await expect(runFactoryMcp(args), args.join(' ')).rejects.toThrow();
  });
});
