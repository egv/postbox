import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request,
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { FakeClock } from '../../src/domain/clock';
import type {
  PortalSession,
  PortalSessionGuard,
  RunnerAuthPrincipal,
  VaultApiKeyProvider,
} from '../../src/domain/credential-plane';
import { PostboxError } from '../../src/domain/errors';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { loadConfig } from '../../src/config/config';
import { MemoryStore } from '../../src/store/memory';
import { SCHEMA_SQL } from '../../src/store/sqlite/schema';
import { buildServices, type Services } from '../../src/services/container';
import { runPostbox } from '../../src/cli/postbox';
import { KeyVaultService } from '../../src/services/key-vault';
import {
  buildApp,
  configuredCredentialPlane,
  vaultUpstreamOverridesFrom,
  type BuildAppOptions,
} from '../../src/http/app';
import { registerLlmGatewayRoutes } from '../../src/http/routes/llm-gateway';

/**
 * Spec 055 FR-003: authenticated rotating LLM gateway. Every assertion guards one
 * of four invariants: only a scoped pool runner may drive the gateway; rotation
 * happens only on 429/401/502/503 and only before a byte reaches the client; an
 * exhausted pool answers 429 with the earliest reset so the runner slot can
 * hibernate without burning retries; and no upstream API key ever leaves the
 * coordinator, whatever the upstream puts in a body or an SSE event.
 */

const START = new Date('2026-03-15T10:00:00.000Z');
const ALICE = { ownerGithubUserId: '101', ownerGithubLogin: 'alice' };
const KEY_A = 'sk-glm-alice-7f3a9c2e1b8d4e6f';
const KEY_B = 'sk-glm-bob-0c1d2e3f4a5b6c7d';
const KEY_O = 'sk-openai-carol-9a8b7c6d5e4f3g2h';
const MASTER_KEY = Buffer.from('00'.repeat(31) + '05', 'hex');

type Behavior = (res: ServerResponse, body: Record<string, unknown>) => void;

/** Loopback upstream whose response is chosen by the presented API key. */
class FakeUpstream {
  readonly requests: Array<{
    key: string | null;
    path: string;
    body: string;
    headers: IncomingMessage['headers'];
  }> = [];
  private readonly behaviors = new Map<string, Behavior>();
  /** Behaviors consumed in arrival order regardless of the presented key. */
  sequence: Behavior[] = [];
  private server: Server | null = null;
  url = '';

  use(key: string, behavior: Behavior): this {
    this.behaviors.set(key, behavior);
    return this;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        raw += chunk;
      });
      req.on('end', () => {
        const auth = req.headers.authorization;
        const key = auth?.startsWith('Bearer ')
          ? auth.slice(7)
          : ((req.headers['x-api-key'] as string | undefined) ?? null);
        this.requests.push({ key, path: req.url ?? '', body: raw, headers: req.headers });
        const behavior = this.sequence.length
          ? this.sequence.shift()
          : this.behaviors.get(key ?? '');
        if (!behavior) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'no behavior configured' } }));
          return;
        }
        behavior(res, raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  keys(): Array<string | null> {
    return this.requests.map((r) => r.key);
  }
}

const json = (
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

const rateLimited =
  (retryAfter: string, message = 'rate limited'): Behavior =>
  (res) =>
    json(
      res,
      429,
      { type: 'error', error: { type: 'rate_limit_error', message } },
      { 'retry-after': retryAfter },
    );

const unauthorized = (): Behavior => (res) =>
  json(res, 401, {
    type: 'error',
    error: { type: 'authentication_error', message: 'invalid x-api-key' },
  });

const errorStatus =
  (status: number): Behavior =>
  (res) =>
    json(res, status, {
      type: 'error',
      error: { type: 'api_error', message: `upstream status ${status}` },
    });

const drop = (): Behavior => (res) => {
  res.socket?.destroy();
};

interface ToolUseFrames {
  eol?: '\n' | '\r\n' | '\r';
  model?: string;
}
const toolUseFrames = ({ eol = '\n', model = 'glm-4.6' }: ToolUseFrames = {}): string[] => [
  `event: message_start${eol}data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, usage: { input_tokens: 12, cache_read_input_tokens: 4, output_tokens: 1 } } })}${eol}${eol}`,
  `event: content_block_start${eol}data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } })}${eol}${eol}`,
  `event: content_block_delta${eol}data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"echo password: hunter2"}' } })}${eol}${eol}`,
  `event: content_block_stop${eol}data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}${eol}${eol}`,
  `event: message_delta${eol}data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } })}${eol}${eol}`,
  `event: message_stop${eol}data: ${JSON.stringify({ type: 'message_stop' })}${eol}${eol}`,
];

const anthropicToolUseStream =
  (options: ToolUseFrames = {}): Behavior =>
  (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(toolUseFrames(options).join(''));
  };

const anthropicJson = (): Behavior => (res) =>
  json(res, 200, {
    id: 'msg_2',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'hi' }],
    usage: { input_tokens: 30, output_tokens: 5 },
  });

const openaiChat = (): Behavior => (res) =>
  json(res, 200, {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 20,
      completion_tokens: 9,
      total_tokens: 29,
      prompt_tokens_details: { cached_tokens: 5 },
    },
  });

/** Real Chat Completions behaviour: usage is only streamed when `include_usage` was requested. */
const openaiStream = (): Behavior => (res, body) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunks: Array<Record<string, unknown>> = [
    {
      id: 'c',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'he' } }],
    },
    {
      id: 'c',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: 'llo' } }],
    },
    {
      id: 'c',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    },
  ];
  const options = body.stream_options as Record<string, unknown> | undefined;
  if (options?.include_usage === true)
    chunks.push({
      id: 'c',
      object: 'chat.completion.chunk',
      choices: [],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 9,
        total_tokens: 29,
        prompt_tokens_details: { cached_tokens: 5 },
      },
    });
  res.end(
    [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), 'data: [DONE]\n\n'].join(''),
  );
};

let root: string;
let db: Database.Database;
let clock: FakeClock;
let keyPath: string;
let vault: KeyVaultService;
let upstream: FakeUpstream;
let app: FastifyInstance;
let services: Services;

/**
 * The vault orders candidates by `key_id` (a ULID stamped from real time), so
 * space creations by a few real milliseconds to make "key #1" deterministic.
 */
async function addKey(
  provider: VaultApiKeyProvider,
  apiKey: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  await new Promise((resolve) => setTimeout(resolve, 3));
  const record = await vault.add({ provider, apiKey, ...ALICE, ...extra }, { probe: false });
  return record.keyId;
}

interface UsageRow {
  key_id: string;
  tokens_in: number;
  tokens_out: number;
  cached_tokens: number;
  cost_usd: number;
  run_id: string | null;
}

function usageRows(): UsageRow[] {
  return db
    .prepare(
      'SELECT key_id, tokens_in, tokens_out, cached_tokens, cost_usd, run_id FROM vault_key_usage ORDER BY rowid',
    )
    .all() as UsageRow[];
}

function expectNoKeyMaterial(haystack: string, apiKey: string): void {
  expect(haystack).not.toContain(apiKey);
  for (let i = 0; i + 12 <= apiKey.length; i++)
    expect(haystack).not.toContain(apiKey.slice(i, i + 12));
}

const OK_TOKEN = 'runner-ok-token';
const principalFor = (token: string | undefined): RunnerAuthPrincipal => ({
  credentialId: 'cred-1',
  tenantId: 'shared:c1',
  userId: 'u1',
  poolId: 'pool-1',
  scopeIds: ['scope-1'],
  allowedProviders: token === 'runner-glm-only' ? ['glm'] : null,
});
const fakeAuthenticator = {
  async authenticate(token: string | undefined): Promise<RunnerAuthPrincipal> {
    if (token !== OK_TOKEN && token !== 'runner-glm-only')
      throw new PostboxError('UNAUTHENTICATED', 'invalid runner credential');
    return principalFor(token);
  },
};

async function buildGateway(
  authenticator: unknown = fakeAuthenticator,
  extra: Record<string, unknown> = {},
): Promise<void> {
  services = buildServices(loadConfig({ AUTH_MODE: 'local' }), new MemoryStore(), clock);
  app = buildApp(services);
  registerLlmGatewayRoutes(app, services, {
    keyVault: vault,
    authenticator: authenticator as never,
    clock,
    transientCooldownMs: 30_000,
    ...extra,
  });
  await app.ready();
}

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${OK_TOKEN}`, ...headers },
    payload: payload as object,
  });

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'llm-gateway-055-')));
  keyPath = join(root, 'vault.key');
  writeFileSync(keyPath, MASTER_KEY);
  chmodSync(keyPath, 0o600);
  db = new Database(':memory:');
  db.exec(SCHEMA_SQL);
  clock = new FakeClock(START);
  upstream = await new FakeUpstream().start();
  vault = new KeyVaultService({
    vaultKeyPath: keyPath,
    database: db,
    clock,
    upstreamOverrides: { glm: upstream.url, kimi: upstream.url, openai: upstream.url },
    allowLoopbackHttp: true,
  });
  await buildGateway();
});

afterEach(async () => {
  await app.close();
  await upstream.stop();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe('055 FR-003: authenticated rotating LLM gateway', () => {
  it('rotates a 429 key into cooldown and transparently serves the streaming tool-use response on the next key', async () => {
    const a = await addKey('glm', KEY_A);
    const b = await addKey('glm', KEY_B);
    upstream.use(KEY_A, rateLimited('60')).use(KEY_B, anthropicToolUseStream());

    const res = await post(
      '/v1/llm/glm/v1/messages',
      {
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'list files' }],
      },
      { 'x-postbox-run-id': 'run-1' },
    );

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toContain('"type":"tool_use"');
    expect(res.body).toContain('"stop_reason":"tool_use"');
    expect(res.body).toContain('"partial_json":"{\\"command\\":\\"echo password: hunter2\\"}"');
    // Key #1 is cooling for the Retry-After window; key #2 served and was billed once.
    const meta = vault.getMetadata(a);
    expect(meta.status).toBe('cooldown');
    expect(meta.cooldownUntil).toBe('2026-03-15T10:01:00.000Z');
    expect(meta.lastErrorCode).toBe('rate_limited');
    expect(vault.getMetadata(b).status).toBe('active');
    expect(upstream.keys()).toEqual([KEY_A, KEY_B]);
    // The Claude-named model was mapped onto the provider default; run id threaded to the ledger.
    expect(JSON.parse(upstream.requests[1]!.body).model).toBe('glm-4.6');
    expect(usageRows()).toEqual([
      {
        key_id: b,
        tokens_in: 16,
        tokens_out: 7,
        cached_tokens: 4,
        cost_usd: 0.000023,
        run_id: 'run-1',
      },
    ]);
    for (const key of [KEY_A, KEY_B]) {
      expectNoKeyMaterial(res.body, key);
      expectNoKeyMaterial(JSON.stringify(res.headers), key);
    }
  });

  it('rotates within the SC-002 budget even when a 429 body is slow to close', async () => {
    await addKey('glm', KEY_A);
    await addKey('glm', KEY_B);
    // Load-independent check: the next key must be requested BEFORE the slow 429
    // body has finished, proving rotation used the headers without waiting.
    let slowBodyFinished = false;
    let rotatedBeforeBodyFinished = false;
    upstream
      .use(KEY_A, (res) => {
        // Headers (with Retry-After) arrive immediately; the body trickles in late.
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
        res.write('{"error":');
        setTimeout(() => {
          slowBodyFinished = true;
          res.end('"slow"}');
        }, 10_000).unref();
      })
      .use(KEY_B, (res) => {
        rotatedBeforeBodyFinished = !slowBodyFinished;
        anthropicJson()(res, {});
      });
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(200);
    expect(upstream.keys()).toEqual([KEY_A, KEY_B]);
    expect(rotatedBeforeBodyFinished).toBe(true);
    expect(vault.list({ provider: 'glm' })[0]!.cooldownUntil).toBe('2026-03-15T10:01:00.000Z');
  });

  it('marks a 401 key invalid and rotates; a dropped connection applies a short cooldown and rotates', async () => {
    const a = await addKey('glm', KEY_A);
    const b = await addKey('glm', KEY_B);
    upstream.use(KEY_A, unauthorized()).use(KEY_B, anthropicJson());
    const res = await post('/v1/llm/glm/v1/messages', {
      model: 'glm-4.6',
      max_tokens: 8,
      messages: [],
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).content[0].text).toBe('hi');
    expect(vault.getMetadata(a).status).toBe('invalid');
    expect(vault.getMetadata(a).lastErrorCode).toBe('invalid_key');
    expect(usageRows()[0]).toMatchObject({
      key_id: b,
      tokens_in: 30,
      tokens_out: 5,
      cost_usd: 0.000029,
    });

    // Connection failure before any response byte: whichever healthy key is tried
    // first (round-robin) gets a short cooldown and the next healthy key serves.
    const c = await addKey('glm', 'sk-glm-carol-9a8b7c6d5e4f3g2h');
    upstream.sequence = [drop(), anthropicJson()];
    const r3 = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(r3.statusCode).toBe(200);
    const [first, second] = upstream.keys().slice(-2);
    const CAROL = 'sk-glm-carol-9a8b7c6d5e4f3g2h';
    expect([KEY_B, CAROL]).toContain(first);
    expect([KEY_B, CAROL]).toContain(second);
    expect(first).not.toBe(second);
    const droppedId = first === KEY_B ? b : c;
    const servedId = droppedId === b ? c : b;
    expect(vault.getMetadata(droppedId)).toMatchObject({
      status: 'cooldown',
      cooldownUntil: '2026-03-15T10:00:30.000Z',
      lastErrorCode: 'upstream_error',
    });
    expect(vault.getMetadata(servedId).status).toBe('active');
    expect(usageRows().at(-1)!.key_id).toBe(servedId);
  });

  for (const status of [502, 503]) {
    it(`rotates on a two-key pool when key #1 returns ${status}`, async () => {
      const a = await addKey('glm', KEY_A);
      const b = await addKey('glm', KEY_B);
      upstream.use(KEY_A, errorStatus(status)).use(KEY_B, anthropicJson());
      const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
      expect(res.statusCode).toBe(200);
      expect(upstream.keys()).toEqual([KEY_A, KEY_B]);
      expect(vault.getMetadata(a)).toMatchObject({
        status: 'cooldown',
        cooldownUntil: '2026-03-15T10:00:30.000Z',
        lastErrorCode: 'upstream_error',
      });
      expect(vault.getMetadata(b).status).toBe('active');
      expect(usageRows()[0]!.key_id).toBe(b);
    });
  }

  for (const status of [403, 504]) {
    it(`forwards ${status} without rotating or changing key state`, async () => {
      const a = await addKey('glm', KEY_A);
      await addKey('glm', KEY_B);
      upstream.use(KEY_A, errorStatus(status)).use(KEY_B, anthropicJson());
      const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
      expect(res.statusCode).toBe(status);
      expect(res.body).toContain(`upstream status ${status}`);
      expect(upstream.keys()).toEqual([KEY_A]);
      expect(vault.getMetadata(a).status).toBe('active');
      expect(vault.getMetadata(a).cooldownUntil).toBeNull();
      expect(usageRows()).toHaveLength(0);
    });
  }

  it('NEVER retries once SSE headers and chunks have been flushed to the client', async () => {
    const a = await addKey('glm', KEY_A);
    const b = await addKey('glm', KEY_B);
    upstream
      .use(KEY_A, (res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } })}\n\n`,
        );
        setTimeout(() => res.socket?.destroy(), 20);
      })
      .use(KEY_B, anthropicToolUseStream());

    const res = await post('/v1/llm/glm/v1/messages', {
      stream: true,
      max_tokens: 8,
      messages: [],
    }).catch(() => null);

    expect(upstream.keys()).toEqual([KEY_A]);
    expect(vault.getMetadata(a).status).toBe('active');
    expect(vault.getMetadata(b).status).toBe('active');
    if (res) {
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('message_start');
    }
  });

  it('answers 429 with the earliest Retry-After and resetsAt when every key is rate limited', async () => {
    await addKey('glm', KEY_A);
    await addKey('glm', KEY_B);
    upstream.use(KEY_A, rateLimited('60')).use(KEY_B, rateLimited('30'));
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(body.error.type).toBe('rate_limit_error');
    expect(body.code).toBe('RATE_LIMITED');
    expect(body.resetsAt).toBe('2026-03-15T10:00:30.000Z');
    expect(body.retryAfterSeconds).toBe(30);
    expect(upstream.requests).toHaveLength(2);
  });

  it('answers 429 with the UTC budget reset when every key hit its daily cap', async () => {
    await addKey('glm', KEY_A, { dailyBudgetUsd: 0.01 });
    vault.recordUsage(vault.list({ provider: 'glm' })[0]!.keyId, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      costUsd: 5,
      provider: 'glm',
    });
    expect(vault.list({ provider: 'glm' })[0]!.status).toBe('budget_exhausted');
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(429);
    expect(res.json().resetsAt).toBe('2026-03-16T00:00:00.000Z');
    // 10:00 UTC -> next midnight is 14 hours.
    expect(Number(res.headers['retry-after'])).toBe(14 * 3600);
    expect(upstream.requests).toHaveLength(0);
  });

  it('reports an outage, not a rate limit, when every tried key fails to connect', async () => {
    await addKey('glm', KEY_A);
    await addKey('glm', KEY_B);
    upstream.use(KEY_A, drop()).use(KEY_B, drop());
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('EXTERNAL_UNAVAILABLE');
    expect(res.headers['retry-after']).toBeUndefined();
    expect(upstream.keys()).toEqual([KEY_A, KEY_B]);
    for (const key of vault.list({ provider: 'glm' })) expect(key.status).toBe('cooldown');
  });

  it('honours an HTTP-date Retry-After, which takes precedence over vendor reset headers', async () => {
    const a = await addKey('glm', KEY_A);
    await addKey('glm', KEY_B);
    upstream
      .use(KEY_A, (res) =>
        json(
          res,
          429,
          { error: { message: 'slow down' } },
          {
            'retry-after': 'Sun, 15 Mar 2026 10:05:00 GMT',
            'anthropic-ratelimit-requests-reset': '2026-03-15T10:30:00Z',
          },
        ),
      )
      .use(KEY_B, anthropicJson());
    await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(vault.getMetadata(a).cooldownUntil).toBe('2026-03-15T10:05:00.000Z');
  });

  it('reads an Anthropic RFC3339 reset header when Retry-After is absent', async () => {
    const a = await addKey('glm', KEY_A);
    await addKey('glm', KEY_B);
    upstream
      .use(KEY_A, (res) =>
        json(
          res,
          429,
          { error: { message: 'slow down' } },
          {
            'anthropic-ratelimit-requests-reset': '2026-03-15T10:05:00Z',
            'anthropic-ratelimit-tokens-reset': '2026-03-15T10:02:00Z',
          },
        ),
      )
      .use(KEY_B, anthropicJson());
    await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    // The longest vendor reset wins; both are evaluated against the clock, not Date.now().
    expect(vault.getMetadata(a).cooldownUntil).toBe('2026-03-15T10:05:00.000Z');
  });

  it('falls back to a bounded body hint when a 429 carries no headers', async () => {
    const a = await addKey('glm', KEY_A);
    await addKey('glm', KEY_B);
    upstream
      .use(KEY_A, (res) => json(res, 429, { error: { message: 'Please try again in 1.5s' } }))
      .use(KEY_B, anthropicJson());
    await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(vault.getMetadata(a).cooldownUntil).toBe('2026-03-15T10:00:01.500Z');
  });

  it('rotates promptly with the default cooldown when a header-less 429 body stalls', async () => {
    const a = await addKey('glm', KEY_A);
    await addKey('glm', KEY_B);
    // A stall far longer than the SC-002 budget: rotation must not wait for the body.
    const STALL_MS = 500;
    let slowBodyFinished = false;
    let rotatedBeforeBodyFinished = false;
    let dispatchedAt = 0;
    let rotatedAt = 0;
    upstream
      .use(KEY_A, (res) => {
        dispatchedAt = Date.now();
        res.writeHead(429, { 'content-type': 'application/json' });
        res.write('{"error":{"message":"slow');
        setTimeout(() => {
          slowBodyFinished = true;
          res.end(' body"}}');
        }, STALL_MS).unref();
      })
      .use(KEY_B, (res) => {
        rotatedAt = Date.now();
        rotatedBeforeBodyFinished = !slowBodyFinished;
        anthropicJson()(res, {});
      });
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(200);
    expect(upstream.keys()).toEqual([KEY_A, KEY_B]);
    expect(rotatedBeforeBodyFinished).toBe(true);
    // Dispatch-to-dispatch well inside the 500 ms stall (and the 250 ms SC-002 budget).
    expect(rotatedAt - dispatchedAt).toBeLessThan(200);
    expect(vault.getMetadata(a)).toMatchObject({
      status: 'cooldown',
      cooldownUntil: '2026-03-15T10:01:00.000Z',
      lastErrorCode: 'rate_limited',
    });
  });

  it('rotates with the default cooldown when a header-less 429 body fails after the headers', async () => {
    const a = await addKey('glm', KEY_A);
    await addKey('glm', KEY_B);
    upstream
      .use(KEY_A, (res) => {
        // Headers arrive, the body starts, then the upstream drops the connection.
        res.writeHead(429, { 'content-type': 'application/json' });
        res.write('{"error":{"message":"try', () => res.socket?.destroy());
      })
      .use(KEY_B, anthropicJson());
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(200);
    expect(upstream.keys()).toEqual([KEY_A, KEY_B]);
    expect(vault.getMetadata(a)).toMatchObject({
      status: 'cooldown',
      cooldownUntil: '2026-03-15T10:01:00.000Z',
      lastErrorCode: 'rate_limited',
    });
  });

  it('maps an oversized upstream body without a declared length to a controlled 503, not a hollow 200', async () => {
    await addKey('glm', KEY_A);
    await app.close();
    await buildGateway(fakeAuthenticator, { maxUpstreamBodyBytes: 1024 });
    upstream.use(KEY_A, (res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(
        JSON.stringify({
          id: 'msg',
          pad: 'x'.repeat(2048),
          usage: { input_tokens: 3, output_tokens: 2 },
        }),
      );
      res.end();
    });
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('EXTERNAL_UNAVAILABLE');
    expect(usageRows()).toHaveLength(0);
    expect(vault.list({ provider: 'glm' })[0]!.status).toBe('active');
  });

  it('maps an interrupted upstream body to a controlled 503 instead of a partial success', async () => {
    await addKey('glm', KEY_A);
    upstream.use(KEY_A, (res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"id":"msg","content":[{"type":"text","text":"hel', () => res.socket?.destroy());
    });
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('EXTERNAL_UNAVAILABLE');
    expect(usageRows()).toHaveLength(0);
  });

  it('never cools a key or re-dispatches when the runner disconnects while headers are awaited', async () => {
    const a = await addKey('glm', KEY_A);
    const b = await addKey('glm', KEY_B);
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    upstream.use(KEY_A, async (res) => {
      await stalled;
      try {
        json(res, 200, { id: 'late' });
      } catch {
        // The socket may already be gone.
      }
    });
    await app.close();
    const live = buildApp(services);
    registerLlmGatewayRoutes(live, services, {
      keyVault: vault,
      authenticator: fakeAuthenticator as never,
      clock,
      transientCooldownMs: 30_000,
    });
    const address = await live.listen({ port: 0, host: '127.0.0.1' });
    const client = new AbortController();
    try {
      const pending = fetch(`${address}/v1/llm/glm/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${OK_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ max_tokens: 8, messages: [] }),
        signal: client.signal,
      }).catch(() => null);
      // Wait until the upstream has the request, then the runner goes away.
      for (let i = 0; i < 200 && upstream.requests.length === 0; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(upstream.requests).toHaveLength(1);
      client.abort();
      await pending;
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(upstream.keys()).toEqual([KEY_A]);
      expect(vault.getMetadata(a)).toMatchObject({ status: 'active', cooldownUntil: null });
      expect(vault.getMetadata(b).status).toBe('active');
      expect(usageRows()).toHaveLength(0);
    } finally {
      release();
      await live.close();
    }
  });

  /** A real loopback client: undici's fetch abort does not close a mid-stream socket, a runner does. */
  function rawPost(
    address: string,
    payload: unknown,
  ): {
    req: ClientRequest;
    response: Promise<IncomingMessage>;
  } {
    const body = JSON.stringify(payload);
    const req = request(`${address}/v1/llm/glm/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OK_TOKEN}`,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
    });
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      req.on('response', resolve);
      req.on('error', reject);
    });
    req.end(body);
    return { req, response };
  }

  async function liveGateway(): Promise<{ address: string; close: () => Promise<void> }> {
    await app.close();
    const live = buildApp(services);
    registerLlmGatewayRoutes(live, services, {
      keyVault: vault,
      authenticator: fakeAuthenticator as never,
      clock,
      transientCooldownMs: 30_000,
    });
    const address = await live.listen({ port: 0, host: '127.0.0.1' });
    return { address, close: () => live.close() };
  }

  async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('condition not met in time');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('tears the upstream stream down promptly when the runner disconnects after the first SSE frame', async () => {
    const a = await addKey('glm', KEY_A);
    const b = await addKey('glm', KEY_B);
    let framesSent = 0;
    let upstreamClosedAt = 0;
    let ticker: NodeJS.Timeout | undefined;
    upstream.use(KEY_A, (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = () => res.write(`data: {"type":"ping","n":${++framesSent}}\n\n`);
      frame();
      // Keep streaming until the gateway cancels: a leaked upstream would run forever.
      ticker = setInterval(frame, 20);
      res.on('close', () => {
        clearInterval(ticker);
        upstreamClosedAt = Date.now();
      });
      res.on('error', () => clearInterval(ticker));
    });
    const { address, close } = await liveGateway();
    try {
      const { req, response } = rawPost(address, { stream: true, max_tokens: 8, messages: [] });
      const res = await response;
      await new Promise<void>((resolve, reject) => {
        res.once('data', (chunk: Buffer) => {
          expect(chunk.toString()).toMatch(/"type":"ping"/);
          resolve();
        });
        res.once('error', reject);
      });
      const disconnectedAt = Date.now();
      req.destroy();
      // The upstream must observe the cancellation well before the SC-002 budget.
      await waitFor(() => upstreamClosedAt !== 0);
      expect(upstreamClosedAt - disconnectedAt).toBeLessThan(500);
      // No runaway frames after the disconnect, no second dispatch, no key penalty.
      const framesAtClose = framesSent;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(framesSent).toBe(framesAtClose);
      expect(upstream.keys()).toEqual([KEY_A]);
      expect(vault.getMetadata(a)).toMatchObject({ status: 'active', cooldownUntil: null });
      expect(vault.getMetadata(b).status).toBe('active');
      expect(usageRows()).toHaveLength(0);
    } finally {
      clearInterval(ticker);
      await close();
    }
  });

  it('cancels a stalled non-streaming upstream read promptly when the runner disconnects after the upstream headers', async () => {
    const a = await addKey('glm', KEY_A);
    const b = await addKey('glm', KEY_B);
    let upstreamClosedAt = 0;
    let partialBodySent!: () => void;
    const sent = new Promise<void>((resolve) => {
      partialBodySent = resolve;
    });
    upstream.use(KEY_A, (res) => {
      // The upstream's headers and part of its body reach the gateway, which is
      // still buffering (a non-streaming forward waits for the whole body) when
      // the runner goes away. Without abort propagation this read stalls ten minutes.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"id":"msg","content":[', () => partialBodySent());
      res.on('close', () => {
        upstreamClosedAt = Date.now();
      });
    });
    const { address, close } = await liveGateway();
    try {
      // Headers never arrive while the gateway buffers, so the runner disconnects blind.
      const { req, response } = rawPost(address, { max_tokens: 8, messages: [] });
      response.catch(() => {});
      await sent;
      const disconnectedAt = Date.now();
      req.destroy();
      await waitFor(() => upstreamClosedAt !== 0);
      expect(upstreamClosedAt - disconnectedAt).toBeLessThan(500);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(upstream.keys()).toEqual([KEY_A]);
      expect(vault.getMetadata(a)).toMatchObject({ status: 'active', cooldownUntil: null });
      expect(vault.getMetadata(b).status).toBe('active');
      expect(usageRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it('rejects missing, invalid, revoked or unscoped runner tokens before any upstream request', async () => {
    await addKey('glm', KEY_A);
    upstream.use(KEY_A, anthropicJson());
    const noAuth = await app.inject({
      method: 'POST',
      url: '/v1/llm/glm/v1/messages',
      payload: { max_tokens: 8, messages: [] },
    });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json().code).toBe('UNAUTHENTICATED');
    const bad = await post(
      '/v1/llm/glm/v1/messages',
      { max_tokens: 8, messages: [] },
      { authorization: 'Bearer nope' },
    );
    expect(bad.statusCode).toBe(401);
    const scoped = await post(
      '/v1/llm/openai/v1/chat/completions',
      { messages: [] },
      { authorization: 'Bearer runner-glm-only' },
    );
    expect(scoped.statusCode).toBe(403);
    expect(upstream.requests).toHaveLength(0);
    // Unknown provider is a 404 and never reaches upstream.
    expect((await post('/v1/llm/gemini/v1/messages', { messages: [] })).statusCode).toBe(404);
    expect(upstream.requests).toHaveLength(0);
  });

  it('accepts only a real issued pool runner through the default registry authenticator', async () => {
    await addKey('glm', KEY_A);
    upstream.use(KEY_A, anthropicJson());
    const sha = (token: string) => createHash('sha256').update(token).digest('hex');
    const at = '2026-03-01T00:00:00.000Z';
    const scope = (patch: Record<string, unknown> = {}): SharedScopeRecord => ({
      tenantId: 'shared:c1',
      scopeId: 'scope-1',
      installationId: '1',
      repositoryId: '2',
      owner: 'o',
      repository: 'r',
      integrationId: '1',
      eligibleLabel: 'bug',
      allowedPoolIds: ['pool-1'],
      plannerPoolIds: [],
      requiredChecks: [],
      maxConcurrent: 2,
      enabled: true,
      acceptedDesignReceiptId: '',
      revision: 1,
      createdAt: at,
      updatedAt: at,
      ...patch,
    });
    const runner = (token: string, patch: Partial<SharedCredential> = {}): SharedCredential => ({
      id: `id-${token}`,
      audience: 'shared-v1',
      tokenHash: sha(token),
      userId: 'u1',
      poolId: 'pool-1',
      scopeIds: ['scope-1'],
      permissions: ['contribute'],
      repositories: [{ installationId: '1', repositoryId: '2' }],
      roles: ['worker'],
      capabilities: [],
      workspaces: [{ id: 'w', repositoryId: '2', isolation: 'isolated' }],
      maxConcurrent: 2,
      expiresAt: '2026-04-01T00:00:00.000Z',
      revokedAt: null,
      ...patch,
    });
    services.store.putSharedScope(scope());
    services.store.putSharedScope(scope({ scopeId: 'scope-disabled', enabled: false }));
    services.store.putSharedScope(
      scope({ scopeId: 'scope-elsewhere', allowedPoolIds: ['pool-other'] }),
    );
    const grant = (poolId: string, extra: Record<string, unknown> = {}) =>
      services.store.putSharedGrant({
        tenantId: 'shared:c1',
        scopeId: 'scope-1',
        poolId,
        ownerUserId: 'u1',
        roles: ['worker'],
        capabilities: [],
        workspaces: [{ id: 'w', repositoryId: '2', isolation: 'isolated' }],
        maxConcurrent: 2,
        enabled: true,
        revision: 1,
        createdAt: at,
        updatedAt: at,
        ...extra,
      });
    grant('pool-1');
    grant('pool-disabled-grant', { enabled: false });
    grant('pool-other-owner', { ownerUserId: 'someone-else' });
    services.config.shared = {
      collaborationId: 'c1',
      credentials: [
        runner('good'),
        runner('wrong-audience', { audience: 'other' }),
        runner('revoked', { revokedAt: '2026-01-01T00:00:00.000Z' }),
        runner('expired', { expiresAt: '2026-01-01T00:00:00.000Z' }),
        runner('no-pool', { poolId: null, scopeIds: [] }),
        runner('no-contribute', { permissions: ['plan'] }),
        runner('zero-slots', { maxConcurrent: 0 }),
        runner('scope-disabled', { scopeIds: ['scope-disabled'] }),
        runner('scope-elsewhere', { scopeIds: ['scope-elsewhere'] }),
        runner('grant-disabled', { poolId: 'pool-disabled-grant' }),
        runner('grant-other-owner', { poolId: 'pool-other-owner' }),
        runner('second-scope-ok', { scopeIds: ['scope-elsewhere', 'scope-1'] }),
      ],
    } as unknown as SharedConfiguration;
    const legacyApp = buildApp(services);
    registerLlmGatewayRoutes(legacyApp, services, { keyVault: vault, clock });
    await legacyApp.ready();
    try {
      const call = (token: string) =>
        legacyApp.inject({
          method: 'POST',
          url: '/v1/llm/glm/v1/messages',
          headers: { authorization: `Bearer ${token}` },
          payload: { max_tokens: 8, messages: [] },
        });
      // Only credentials with live runner authority reach a key; everything else is rejected before selection.
      for (const token of ['wrong-audience', 'revoked', 'expired', 'unknown-token'])
        expect((await call(token)).statusCode, token).toBe(401);
      for (const token of [
        'no-pool',
        'no-contribute',
        'zero-slots',
        'scope-disabled',
        'scope-elsewhere',
        'grant-disabled',
        'grant-other-owner',
      ])
        expect((await call(token)).statusCode, token).toBe(403);
      expect(upstream.requests).toHaveLength(0);
      expect((await call('good')).statusCode).toBe(200);
      expect((await call('second-scope-ok')).statusCode).toBe(200);
      expect(upstream.keys()).toEqual([KEY_A, KEY_A]);
    } finally {
      await legacyApp.close();
    }
  });

  it('forwards OpenAI chat completions (JSON and streaming) with accounting', async () => {
    const o = await addKey('openai', KEY_O);
    upstream.use(KEY_O, openaiChat());
    const res = await post(
      '/v1/llm/openai/v1/chat/completions',
      { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
      { 'x-postbox-run-id': 'run-2' },
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().object).toBe('chat.completion');
    expect(upstream.requests[0]!.path).toBe('/v1/chat/completions');
    expect(upstream.requests[0]!.headers.authorization).toBe(`Bearer ${KEY_O}`);
    expect(usageRows()).toEqual([
      {
        key_id: o,
        tokens_in: 20,
        tokens_out: 9,
        cached_tokens: 5,
        cost_usd: 0.000109,
        run_id: 'run-2',
      },
    ]);

    upstream.use(KEY_O, openaiStream());
    const stream = await post('/v1/llm/openai/v1/chat/completions', {
      model: 'gpt-4o',
      stream: true,
      stream_options: { foo: 'keep' },
      messages: [],
    });
    expect(stream.statusCode).toBe(200);
    expect(stream.headers['content-type']).toBe('text/event-stream');
    expect(stream.body).toContain('data: [DONE]');
    // The gateway asked the upstream for stream usage while preserving the caller's other options.
    expect(JSON.parse(upstream.requests[1]!.body).stream_options).toEqual({
      foo: 'keep',
      include_usage: true,
    });
    expect(usageRows()).toHaveLength(2);
    expect(usageRows()[1]).toMatchObject({
      key_id: o,
      tokens_in: 20,
      tokens_out: 9,
      cached_tokens: 5,
    });
    expectNoKeyMaterial(stream.body, KEY_O);
  });

  it('charges a streamed OpenAI turn against the daily budget', async () => {
    const o = await addKey('openai', KEY_O, { dailyBudgetUsd: 0.00005 });
    expect(vault.getMetadata(o).status).toBe('active');
    upstream.use(KEY_O, openaiStream());
    const res = await post('/v1/llm/openai/v1/chat/completions', { stream: true, messages: [] });
    expect(res.statusCode).toBe(200);
    expect(usageRows()).toHaveLength(1);
    expect(vault.getMetadata(o).status).toBe('budget_exhausted');
    // The next request finds no healthy key and answers with the UTC reset.
    const next = await post('/v1/llm/openai/v1/chat/completions', { messages: [] });
    expect(next.statusCode).toBe(429);
    expect(next.json().resetsAt).toBe('2026-03-16T00:00:00.000Z');
    expect(upstream.requests).toHaveLength(1);
  });

  it('accounts SSE usage with CRLF and CR delimiters, including frames split across chunks', async () => {
    const a = await addKey('glm', KEY_A);
    for (const [index, eol] of (['\r\n', '\r'] as const).entries()) {
      upstream.use(KEY_A, (res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frames = toolUseFrames({ eol });
        // Split one frame in the middle. Each piece is written only once the
        // previous one has flushed, so delivery is ordered under any load.
        const first = frames[0]!;
        const cut = Math.floor(first.length / 2) + 7;
        res.write(first.slice(0, cut), () =>
          res.write(first.slice(cut), () => res.end(frames.slice(1).join(''))),
        );
      });
      const res = await post('/v1/llm/glm/v1/messages', {
        stream: true,
        max_tokens: 8,
        messages: [],
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(`event: message_stop${eol}`);
      expect(usageRows()[index]).toEqual({
        key_id: a,
        tokens_in: 16,
        tokens_out: 7,
        cached_tokens: 4,
        cost_usd: 0.000023,
        run_id: null,
      });
    }
    expect(usageRows()).toHaveLength(2);
  });

  it('scrubs the selected key from a successful JSON body', async () => {
    await addKey('glm', KEY_A);
    upstream.use(KEY_A, (res) =>
      json(res, 200, {
        id: 'msg',
        type: 'message',
        content: [{ type: 'text', text: `debug echo: ${KEY_A}` }],
        usage: { input_tokens: 3, output_tokens: 2 },
      }),
    );
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(200);
    expectNoKeyMaterial(res.body, KEY_A);
    expect(res.body).toContain('debug echo: [redacted]');
    // Usage is still accounted from the sanitized body.
    expect(usageRows()[0]).toMatchObject({ tokens_in: 3, tokens_out: 2 });
  });

  it('scrubs the selected key from SSE chunks, even split across chunk boundaries, and redacts in-stream error events', async () => {
    await addKey('glm', KEY_A);
    upstream.use(KEY_A, (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const head = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } })}\n\n`;
      // One raw line that carries the whole key; it is written in two pieces cut
      // in the middle of the key so the secret spans a chunk boundary. Each write
      // waits for the previous one to flush, so the pieces can never race.
      const line = `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"partial_json":"echo ${KEY_A} more"}}\n\n`;
      const cut = line.indexOf(KEY_A) + 14;
      const tail =
        `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: `key ${KEY_A} token=abc123def456 rejected` } })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`;
      res.write(head + line.slice(0, cut), () => res.write(line.slice(cut), () => res.end(tail)));
    });
    const res = await post('/v1/llm/glm/v1/messages', {
      stream: true,
      max_tokens: 8,
      messages: [],
    });
    expect(res.statusCode).toBe(200);
    expectNoKeyMaterial(res.body, KEY_A);
    expect(res.body).not.toContain('abc123def456');
    expect(res.body).toContain('[redacted]');
    expect(res.body).toContain('event: error');
    expect(res.body).toContain('event: message_stop');
    expect(usageRows()[0]).toMatchObject({ tokens_in: 12, tokens_out: 1 });
  });

  it('never emits half of a key when the stream is truncated mid-line', async () => {
    await addKey('glm', KEY_A);
    upstream.use(KEY_A, (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // A complete event, then a line cut in the middle of the key before EOF.
      const half = KEY_A.slice(0, 14);
      res.end(
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } })}\n\n` +
          `event: content_block_delta\ndata: {"partial_json":"echo ${half}`,
      );
    });
    const res = await post('/v1/llm/glm/v1/messages', {
      stream: true,
      max_tokens: 8,
      messages: [],
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('message_start');
    // The incomplete data line is not dispatched (SSE spec) and no fragment of
    // the key escapes; the complete `event:` line before it is forwarded harmlessly.
    expect(res.body).not.toContain('partial_json');
    expectNoKeyMaterial(res.body, KEY_A);
    expect(usageRows()[0]).toMatchObject({ tokens_in: 12, tokens_out: 1 });
  });

  it('scrubs upstream error bodies and never leaks an API key in any response', async () => {
    await addKey('glm', KEY_A);
    upstream.use(KEY_A, (res) =>
      json(res, 400, {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `bad request for key ${KEY_A} token=abc123def456`,
        },
      }),
    );
    const res = await post('/v1/llm/glm/v1/messages', { max_tokens: 8, messages: [] });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('invalid_request_error');
    expectNoKeyMaterial(res.body, KEY_A);
    expect(res.body).not.toContain('abc123def456');
    expect(res.headers['cache-control']).toBe('no-store');
    for (const header of ['x-api-key', 'authorization', 'set-cookie'])
      expect(res.headers[header]).toBeUndefined();
  });

  it('rejects an invalid run id before dispatch and keeps a native model name', async () => {
    await addKey('glm', KEY_A);
    upstream.use(KEY_A, anthropicJson());
    expect(
      (
        await post(
          '/v1/llm/glm/v1/messages',
          { model: 'glm-4.6', max_tokens: 8, messages: [] },
          { 'x-postbox-run-id': 'bad id\n' },
        )
      ).statusCode,
    ).toBe(400);
    expect(upstream.requests).toHaveLength(0);
    await post('/v1/llm/glm/v1/messages', { model: 'glm-4.6', max_tokens: 8, messages: [] });
    expect(JSON.parse(upstream.requests[0]!.body).model).toBe('glm-4.6');
  });
});

// ---------------------------------------------------------------------------
// 055 app wiring: the credential plane mounts on the shared coordinator only.
// ---------------------------------------------------------------------------

type PortalUser = PortalSession;

/** Sessions of the injected 054 boundary: who the signed session cookie resolves to. */
const PORTAL_USERS: Record<string, PortalUser> = {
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
/** The signed session cookie the Portal sets; its value is the session id. */
const SESSION_COOKIE = 'postbox_portal_session';
const cookieOf = (as: string): string => `${SESSION_COOKIE}=${PORTAL_USERS[as]!.sessionId}`;
const PORTAL_MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/**
 * The declared 054 contract, enforced for every caller alike: the signed session
 * cookie names the session, and every mutation must present that session's CSRF
 * token. There is no other way in; any other header is just an unknown session.
 */
const PORTAL_GUARD: PortalSessionGuard = {
  async authenticate(request) {
    const header = request.headers.cookie;
    const sessionId = (typeof header === 'string' ? header : '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`))
      ?.slice(SESSION_COOKIE.length + 1);
    const user = Object.values(PORTAL_USERS).find((candidate) => candidate.sessionId === sessionId);
    if (!user) throw new PostboxError('UNAUTHENTICATED', 'sign in required');
    if (
      PORTAL_MUTATING.has(request.method.toUpperCase()) &&
      request.headers['x-csrf-token'] !== user.csrfToken
    )
      throw new PostboxError('FORBIDDEN', 'csrf token mismatch');
    return user;
  },
};

const RUNNER_TOKEN = 'scoped-runner-token';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const AT = '2026-03-01T00:00:00.000Z';

/** A shared registry with one issued pool runner, as `postbox join` provisions. */
function sharedRegistry(): SharedConfiguration {
  return {
    collaborationId: 'c1',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    credentials: [
      {
        id: 'runner-1',
        audience: 'shared-v1',
        tokenHash: sha256(RUNNER_TOKEN),
        userId: 'u1',
        poolId: 'pool-1',
        scopeIds: ['scope-1'],
        permissions: ['contribute'],
        repositories: [{ installationId: '1', repositoryId: '2' }],
        roles: ['worker'],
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

const runnerScope = (): SharedScopeRecord => ({
  tenantId: 'shared:c1',
  scopeId: 'scope-1',
  installationId: '1',
  repositoryId: '2',
  owner: 'o',
  repository: 'r',
  integrationId: '1',
  eligibleLabel: 'bug',
  allowedPoolIds: ['pool-1'],
  plannerPoolIds: [],
  requiredChecks: [],
  maxConcurrent: 2,
  enabled: true,
  acceptedDesignReceiptId: '',
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
});

function activateRunner(services: Services): void {
  services.store.putSharedScope(runnerScope());
  services.store.putSharedGrant({
    tenantId: 'shared:c1',
    scopeId: 'scope-1',
    poolId: 'pool-1',
    ownerUserId: 'u1',
    roles: ['worker'],
    capabilities: [],
    workspaces: [{ id: 'w', repositoryId: '2', isolation: 'isolated' }],
    maxConcurrent: 2,
    enabled: true,
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
  });
}

describe('055 app wiring: the credential plane on the shared coordinator', () => {
  let shared: FastifyInstance;
  /** Every Portal response body of the current test, to prove none carried key material. */
  let portalBodies: string[];

  const build = (options: BuildAppOptions, profile: 'shared' | 'legacy' = 'shared') => {
    services = buildServices(
      loadConfig(
        {
          AUTH_MODE: 'local',
          ...(profile === 'shared' ? { POSTBOX_LISTENER_PROFILE: 'shared' } : {}),
        },
        profile === 'shared' ? sharedRegistry() : undefined,
      ),
      new MemoryStore(),
      clock,
    );
    return buildApp(services, options);
  };
  const portal = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    as?: string,
    payload?: unknown,
    csrf?: string,
  ): Promise<Awaited<ReturnType<FastifyInstance['inject']>>> => {
    const options: InjectOptions = {
      method,
      url,
      headers: as
        ? { cookie: cookieOf(as), 'x-csrf-token': csrf ?? PORTAL_USERS[as]!.csrfToken! }
        : {},
    };
    if (payload !== undefined) options.payload = payload as InjectOptions['payload'];
    const response = await shared.inject(options);
    portalBodies.push(response.body);
    return response;
  };
  const gateway = async (token?: string): Promise<Awaited<ReturnType<FastifyInstance['inject']>>> =>
    shared.inject({
      method: 'POST',
      url: '/v1/llm/glm/v1/messages',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: { max_tokens: 8, messages: [] },
    });

  /** A private Portal session file, as a Portal login on this host leaves it. */
  const portalSessionFile = (name: string, as: string, extra: Record<string, unknown> = {}) => {
    const path = join(root, name);
    writeFileSync(
      path,
      `${JSON.stringify({ cookie: cookieOf(as), csrf: PORTAL_USERS[as]!.csrfToken, ...extra })}\n`,
      { mode: 0o600 },
    );
    return path;
  };

  beforeEach(() => {
    portalBodies = [];
  });

  afterEach(async () => {
    await shared?.close();
  });

  it('mounts the gateway and the portal on the shared profile, each gated on its own credential', async () => {
    shared = build({
      credentialPlane: {
        keyVault: vault,
        sessionGuard: PORTAL_GUARD,
        authenticateRunner: fakeAuthenticator as never,
      },
    });
    upstream.use(KEY_A, anthropicJson()).use(KEY_B, anthropicJson()).use(KEY_O, anthropicJson());
    // Gateway: anonymous is 401; a scoped runner reaches the pool (added below).
    expect((await gateway()).statusCode).toBe(401);
    // Portal: anonymous is 401 with no-store; a mutation without CSRF is 403.
    const anonymous = await portal('GET', '/v1/portal/keys');
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers['cache-control']).toBe('no-store');
    expect(
      (
        await portal(
          'POST',
          '/v1/portal/keys',
          'alice',
          { provider: 'glm', apiKey: KEY_A },
          'wrong',
        )
      ).statusCode,
    ).toBe(403);
    expect(vault.list()).toEqual([]);

    const aliceKey = (
      await portal('POST', '/v1/portal/keys', 'alice', { provider: 'glm', apiKey: KEY_A })
    ).json();
    const bobKey = (
      await portal('POST', '/v1/portal/keys', 'bob', {
        provider: 'kimi',
        apiKey: KEY_B,
        dailyBudgetUsd: 2,
      })
    ).json();
    expect(aliceKey).toMatchObject({
      provider: 'glm',
      ownerGithubLogin: 'alice',
      status: 'active',
    });
    // Contributor isolation: Alice sees only her key and can neither mutate nor revoke Bob's.
    const alice = (await portal('GET', '/v1/portal/keys', 'alice')).json();
    expect(alice.keys.map((k: { keyId: string }) => k.keyId)).toEqual([aliceKey.keyId]);
    expect(alice).not.toHaveProperty('poolHealth');
    expect(
      (await portal('PATCH', `/v1/portal/keys/${bobKey.keyId}`, 'alice', { status: 'disabled' }))
        .statusCode,
    ).toBe(403);
    expect((await portal('DELETE', `/v1/portal/keys/${bobKey.keyId}`, 'alice')).statusCode).toBe(
      403,
    );
    expect(vault.getMetadata(bobKey.keyId).status).toBe('active');
    // Operators see every key and aggregate pool health, disable and revoke any
    // key, and never receive a byte of key material.
    const op = (await portal('GET', '/v1/portal/keys', 'op')).json();
    expect(op.keys.map((k: { ownerGithubLogin: string }) => k.ownerGithubLogin)).toEqual([
      'alice',
      'bob',
    ]);
    expect(op.poolHealth.map((h: { provider: string }) => h.provider)).toEqual([
      'glm',
      'kimi',
      'anthropic',
      'openai',
    ]);
    // No Portal response, for any role, ever carried a byte of key material.
    expect(portalBodies.length).toBeGreaterThan(5);
    for (const body of portalBodies) {
      expectNoKeyMaterial(body, KEY_A);
      expectNoKeyMaterial(body, KEY_B);
    }
    expect(
      (await portal('PATCH', `/v1/portal/keys/${bobKey.keyId}`, 'op', { status: 'disabled' }))
        .statusCode,
    ).toBe(200);
    expect(vault.getMetadata(bobKey.keyId).status).toBe('disabled');
    expect((await portal('DELETE', `/v1/portal/keys/${bobKey.keyId}`, 'op')).statusCode).toBe(204);
    expect(vault.list().map((k) => k.keyId)).toEqual([aliceKey.keyId]);

    // The same app serves the gateway for the key the portal just stored.
    expect((await gateway(OK_TOKEN)).statusCode).toBe(200);
    expect(upstream.keys()).toEqual([KEY_A, KEY_B, KEY_A]);
    expect(upstream.requests.at(-1)!.path).toBe('/v1/messages');
  });

  it('validates the runner bearer against the shared registry when no authenticator is injected', async () => {
    shared = build({ credentialPlane: { keyVault: vault, sessionGuard: PORTAL_GUARD } });
    upstream.use(KEY_A, anthropicJson());
    await addKey('glm', KEY_A);
    // Issued, but not yet an active pool runner of any scope: no key is selected.
    expect((await gateway(RUNNER_TOKEN)).statusCode).toBe(403);
    expect(upstream.requests).toHaveLength(0);
    activateRunner(services);
    expect((await gateway('unknown-token')).statusCode).toBe(401);
    expect((await gateway(RUNNER_TOKEN)).statusCode).toBe(200);
    expect(upstream.keys()).toEqual([KEY_A]);
  });

  it('mounts nothing under the legacy profile, and nothing without a credential plane or a session guard', async () => {
    const plane: BuildAppOptions = {
      credentialPlane: {
        keyVault: vault,
        sessionGuard: PORTAL_GUARD,
        authenticateRunner: fakeAuthenticator as never,
      },
    };
    /** Neither route family answers: both fall through to the app's 404. */
    const expectAbsent = async (instance: FastifyInstance) => {
      const llm = await instance.inject({
        method: 'POST',
        url: '/v1/llm/glm/v1/messages',
        headers: { authorization: `Bearer ${OK_TOKEN}` },
        payload: { max_tokens: 8, messages: [] },
      });
      expect(llm.statusCode).toBe(404);
      const keys = await instance.inject({
        method: 'GET',
        url: '/v1/portal/keys',
        headers: { cookie: cookieOf('alice') },
      });
      expect(keys.statusCode).toBe(404);
    };
    const legacy = build(plane, 'legacy');
    try {
      await expectAbsent(legacy);
    } finally {
      await legacy.close();
    }
    // Existing `buildApp(services)` callers are unchanged: a bare shared app
    // mounts neither route family.
    const bare = build({});
    try {
      await expectAbsent(bare);
    } finally {
      await bare.close();
    }
    expect(upstream.requests).toHaveLength(0);
    // A vault without a session guard mounts the gateway but no portal route:
    // with no keys the gateway answers its exhausted 429, never a 404.
    shared = build({
      credentialPlane: { keyVault: vault, authenticateRunner: fakeAuthenticator as never },
    });
    expect((await gateway(OK_TOKEN)).statusCode).toBe(429);
    expect(
      (
        await shared.inject({
          method: 'GET',
          url: '/v1/portal/keys',
          headers: { cookie: cookieOf('alice') },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('offers an opt-in configured plane: a persistent vault on the coordinator database, with coordinator.json overrides', async () => {
    const dbPath = join(root, 'coordinator.db');
    const vaultKeyPath = join(root, 'vault.key');
    writeFileSync(vaultKeyPath, MASTER_KEY, { mode: 0o600 });
    upstream.use(KEY_A, anthropicJson());
    /** One coordinator boot: its own SQLite connection, the vault key, `coordinator.json`. */
    const boot = async (coordinatorConfig: unknown) => {
      const database = new Database(dbPath);
      database.exec(SCHEMA_SQL);
      try {
        services = buildServices(
          loadConfig({ AUTH_MODE: 'local', POSTBOX_LISTENER_PROFILE: 'shared' }, sharedRegistry()),
          new MemoryStore(),
          clock,
        );
        const instance = buildApp(services, {
          credentialPlane: configuredCredentialPlane({
            database,
            vaultKeyPath,
            coordinatorConfig,
            allowLoopbackHttp: true,
            sessionGuard: PORTAL_GUARD,
            authenticateRunner: fakeAuthenticator as never,
          }),
        });
        await instance.ready();
        return { instance, database };
      } catch (error) {
        database.close();
        throw error;
      }
    };
    const coordinatorConfig = { pipelineExtensions: true, llmUpstreams: { glm: upstream.url } };
    expect(vaultUpstreamOverridesFrom(coordinatorConfig)).toEqual({ glm: upstream.url });
    expect(vaultUpstreamOverridesFrom({ pipelineExtensions: true })).toBeUndefined();
    expect(vaultUpstreamOverridesFrom('not an object')).toBeUndefined();
    expect(() => vaultUpstreamOverridesFrom({ llmUpstreams: { glm: 'ftp://x' } })).toThrow(
      /llmUpstreams/,
    );

    // First boot: a key added through the Portal is probed on the overridden upstream.
    const first = await boot(coordinatorConfig);
    shared = first.instance;
    const added = await shared.inject({
      method: 'POST',
      url: '/v1/portal/keys',
      headers: { cookie: cookieOf('alice'), 'x-csrf-token': PORTAL_USERS.alice!.csrfToken! },
      payload: { provider: 'glm', apiKey: KEY_A },
    });
    expect(added.statusCode).toBe(201);
    expect(upstream.keys()).toEqual([KEY_A]);
    await shared.close();
    first.database.close();

    // Second boot, same database and key: the key, its ciphertext and its ledger survived.
    const second = await boot(coordinatorConfig);
    shared = second.instance;
    upstream.requests.length = 0;
    expect((await gateway(OK_TOKEN)).statusCode).toBe(200);
    // The request reached the loopback upstream, so the override is honoured too.
    expect(upstream.keys()).toEqual([KEY_A]);
    await shared.close();
    second.database.close();

    // A missing vault key is an error, never a silently generated one.
    rmSync(vaultKeyPath);
    await expect(boot(coordinatorConfig)).rejects.toThrow();
  });

  it('hands a piped API key from `postbox key add` to the portal and never echoes it', async () => {
    shared = build({ credentialPlane: { keyVault: vault, sessionGuard: PORTAL_GUARD } });
    const PIPED = 'sk-glm-piped-9f8e7d6c5b4a3210';
    upstream.use(PIPED, anthropicJson());
    const seen: Array<Record<string, unknown>> = [];
    shared.addHook('onRequest', async (request) => {
      seen.push(request.headers);
    });
    const origin = await shared.listen({ port: 0, host: '127.0.0.1' });
    const session = portalSessionFile('portal-session.json', 'alice');
    const out: Buffer[] = [];
    const stdout = new Writable({
      write(chunk, _encoding, callback) {
        out.push(Buffer.from(chunk));
        callback();
      },
    });
    await runPostbox(
      [
        'key',
        'add',
        '--provider',
        'glm',
        '--label',
        'laptop',
        '--daily-budget-usd',
        '5',
        '--rpm-cap',
        '30',
        '--coordinator',
        origin,
      ],
      {
        POSTBOX_HOME: join(root, 'home'),
        POSTBOX_PORTAL_SESSION_FILE: session,
        // A host upstream key in the environment is never the one submitted.
        ANTHROPIC_API_KEY: 'sk-ant-host-0000000000000000',
        GLM_API_KEY: 'sk-glm-host-00000000000000000',
      },
      { stdin: Readable.from([PIPED, '\n']) as unknown as NodeJS.ReadStream, stdout },
    );
    const printed = Buffer.concat(out).toString();
    expect(printed).toContain('Added glm key');
    expect(printed).toContain('for alice');
    expectNoKeyMaterial(printed, PIPED);
    // The CLI made a Portal mutation like the browser does: the signed session
    // cookie, that session's CSRF token, from the Portal's own origin. No bearer,
    // no other credential was invented for it.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      cookie: cookieOf('alice'),
      'x-csrf-token': PORTAL_USERS.alice!.csrfToken,
      origin,
    });
    expect(seen[0]).not.toHaveProperty('authorization');
    // The coordinator holds the piped key, encrypted, under the Portal identity.
    const [stored] = vault.list();
    expect(stored).toMatchObject({
      provider: 'glm',
      label: 'laptop',
      dailyBudgetUsd: 5,
      rpmCap: 30,
      ownerGithubLogin: 'alice',
      status: 'active',
    });
    expect(stored!.fingerprint.endsWith(PIPED.slice(-4))).toBe(true);
    // The upstream probe validated exactly that key, and nothing else left.
    expect(upstream.keys()).toEqual([PIPED]);
    expect(upstream.requests[0]!.path).toBe('/v1/messages');
  });

  it('reads a hidden API key from a terminal without echoing it', async () => {
    shared = build({ credentialPlane: { keyVault: vault, sessionGuard: PORTAL_GUARD } });
    const TYPED = 'sk-glm-typed-0a1b2c3d4e5f6a7b';
    upstream.use(TYPED, anthropicJson());
    const origin = await shared.listen({ port: 0, host: '127.0.0.1' });
    const session = portalSessionFile('portal-session.json', 'alice');
    const out: Buffer[] = [];
    const stdout = new Writable({
      write(chunk, _encoding, callback) {
        out.push(Buffer.from(chunk));
        callback();
      },
    });
    // A terminal-like stdin: raw mode is requested, keys arrive one at a time,
    // a mistyped character is corrected with backspace, Enter submits.
    const rawMode: boolean[] = [];
    const tty = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode(mode: boolean) {
        rawMode.push(mode);
        return this;
      },
    });
    const done = runPostbox(
      ['key', 'add', '--provider', 'glm', '--coordinator', origin],
      { POSTBOX_HOME: join(root, 'home'), POSTBOX_PORTAL_SESSION_FILE: session },
      { stdin: tty as unknown as NodeJS.ReadStream, stdout },
    );
    // Wait for the prompt, then type.
    for (let i = 0; i < 500 && !Buffer.concat(out).toString().includes('API key: '); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    for (const char of `${TYPED.slice(0, -1)}x\u007f${TYPED.slice(-1)}\r`) tty.emit('data', char);
    await done;
    // Raw mode was entered for the read and left afterwards; only the prompt,
    // the newline and the metadata line were ever written, never the key.
    expect(rawMode).toEqual([true, false]);
    const printed = Buffer.concat(out).toString();
    expect(printed).toMatch(
      /^API key: \nAdded glm key \S+ \(\S+\) for alice\. Status: active\.\n$/,
    );
    expectNoKeyMaterial(printed, TYPED);
    expect(vault.list()).toEqual([
      expect.objectContaining({
        provider: 'glm',
        ownerGithubLogin: 'alice',
        fingerprint: `...${TYPED.slice(-4)}`,
      }),
    ]);
    expect(upstream.keys()).toEqual([TYPED]);
  });

  it('refuses `postbox key add` without a usable Portal session, before asking for the key', async () => {
    shared = build({ credentialPlane: { keyVault: vault, sessionGuard: PORTAL_GUARD } });
    const PIPED = 'sk-glm-orphan-1a2b3c4d5e6f7a8b';
    const out: Buffer[] = [];
    const stdout = new Writable({
      write(chunk, _encoding, callback) {
        out.push(Buffer.from(chunk));
        callback();
      },
    });
    /** A terminal that records whether the key was ever asked for (raw mode). */
    const terminal = () => {
      const rawMode: boolean[] = [];
      const tty = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode(mode: boolean) {
          rawMode.push(mode);
          return this;
        },
      });
      return { tty: tty as unknown as NodeJS.ReadStream, rawMode };
    };
    const home = { POSTBOX_HOME: join(root, 'home') };
    const add = (session: string, env: NodeJS.ProcessEnv = {}) => {
      const { tty, rawMode } = terminal();
      const run = runPostbox(
        ['key', 'add', '--provider', 'glm', '--coordinator', 'http://127.0.0.1:9'],
        {
          ...home,
          POSTBOX_PORTAL_SESSION_FILE: session,
          ...env,
        },
        { stdin: tty, stdout },
      );
      return { run, rawMode };
    };
    // No session file: refused before the prompt, so the key is never even read.
    const missing = add(join(root, 'missing-session'));
    await expect(missing.run).rejects.toThrow(/Portal session is required/);
    // A session without its CSRF token is no session either.
    const partial = join(root, 'partial-session.json');
    writeFileSync(partial, JSON.stringify({ cookie: cookieOf('alice') }), { mode: 0o600 });
    const half = add(partial);
    await expect(half.run).rejects.toThrow(/Portal session is required/);
    // A session file that is not owner-private is refused like every credential here.
    const loose = portalSessionFile('loose-session.json', 'alice');
    chmodSync(loose, 0o644);
    const exposed = add(loose);
    await expect(exposed.run).rejects.toThrow(/0600/);
    for (const { rawMode } of [missing, half, exposed]) expect(rawMode).toEqual([]);
    expect(Buffer.concat(out).toString()).not.toContain('API key: ');
    expect(vault.list()).toEqual([]);
    // Only the API-key backed pool providers take a key.
    await expect(
      runPostbox(['key', 'add', '--provider', 'anthropic'], home, {
        stdin: Readable.from([PIPED]) as unknown as NodeJS.ReadStream,
        stdout,
      }),
    ).rejects.toThrow(/--provider glm\|kimi/);
  });
});
