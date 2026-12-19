import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { systemClock, type Clock } from '../../domain/clock';
import {
  isVaultApiKeyProvider,
  type RunnerAuthPrincipal,
  type RunnerTokenAuthenticator,
  type VaultApiKeyProvider,
  type VaultCostRates,
  type VaultSelectedKey,
} from '../../domain/credential-plane';
import { PostboxError } from '../../domain/errors';
import type { SharedCredential } from '../../domain/shared';
import { credentialPlaneContract } from '../../contracts/credential-plane';
import { redact } from '../../services/claudexor-manager';
import type { Services } from '../../services/container';
import type { KeyVaultService } from '../../services/key-vault';
import { logger } from '../../obs/logger';
import type { Store } from '../../store/store';

/**
 * Rotating LLM Gateway (spec 055 FR-003). Authenticates a scoped Postbox runner
 * bearer token, selects a healthy vault key per request, forwards to the
 * SSRF-hardened upstream preset, rotates ONLY on 429/401/502/503 and ONLY before
 * any byte reaches the client, and accounts tokens/cost per key. Upstream API
 * keys never appear in a response, an SSE event, or a log line (048 alignment).
 */

type Protocol = 'anthropic' | 'openai';

const ROUTES: Record<Protocol, { path: string; suffix: string }> = {
  anthropic: { path: credentialPlaneContract.llmMessages.path, suffix: '/v1/messages' },
  openai: { path: credentialPlaneContract.llmChatCompletions.path, suffix: '/v1/chat/completions' },
};

/** The spec's edge case limits rotation to exactly these upstream statuses. */
const ROTATES_ON: ReadonlySet<number> = new Set([429, 401, 502, 503]);
/** Upstream headers copied from the client; never authorization, cookies, or api keys. */
const FORWARDED_REQUEST_HEADERS = ['anthropic-version', 'anthropic-beta'] as const;
const VENDOR_RESET_HEADERS = [
  'anthropic-ratelimit-requests-reset',
  'anthropic-ratelimit-tokens-reset',
  'anthropic-ratelimit-input-tokens-reset',
  'anthropic-ratelimit-output-tokens-reset',
  'x-ratelimit-reset-requests',
  'x-ratelimit-reset-tokens',
] as const;
const RUN_ID = /^[\w][\w.-]{0,127}$/;
const MAX_UPSTREAM_BODY_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4096;
const MAX_429_BODY_BYTES = 8192;
const MAX_429_BODY_WAIT_MS = 50;
const MAX_SSE_LINE_BYTES = 16 * 1024 * 1024;
const MIN_COOLDOWN_MS = 1_000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** Fallback when a 429 carries no usable reset information. */
const DEFAULT_COOLDOWN_MS = 60_000;
const TRANSIENT_COOLDOWN_MS = 30_000;

/** Model families each provider serves natively; anything else maps to the preset default. */
const MODEL_FAMILIES: Record<VaultApiKeyProvider, readonly RegExp[]> = {
  glm: [/^glm/i],
  kimi: [/^kimi/i, /^moonshot/i, /^k\d/i],
  anthropic: [/^claude/i],
  openai: [
    /^gpt/i,
    /^o\d/i,
    /^chatgpt/i,
    /^omni/i,
    /^(?:text-)?davinci/i,
    /^whisper/i,
    /^tts/i,
    /^text-embedding/i,
  ],
};

export interface LlmGatewayOptions {
  keyVault: KeyVaultService;
  /** Injectable runner bearer boundary; defaults to the shared credential registry. */
  authenticator?: RunnerTokenAuthenticator;
  fetch?: typeof fetch;
  clock?: Clock;
  /** Timeout until upstream response headers arrive; never applied to the stream body. */
  upstreamTimeoutMs?: number;
  /** Cooldown applied after a pre-stream 502/503 or connection failure. */
  transientCooldownMs?: number;
  /** Cap on a buffered (non-streaming) upstream body; defaults to 16 MiB. */
  maxUpstreamBodyBytes?: number;
  /** Fallback 429 cooldown when the upstream gives no reset information. */
  defaultCooldownMs?: number;
  /** Override the model-family mapping (e.g. to pin every request to the preset default). */
  resolveModel?: (requested: string | undefined, provider: VaultApiKeyProvider) => string;
  /** Extra provider-specific model prefixes accepted as native. */
  modelFamilies?: Partial<Record<VaultApiKeyProvider, readonly string[]>>;
}

interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

type UpstreamOutcome =
  | { kind: 'response'; response: Response }
  | { kind: 'rate_limited'; cooldownMs: number }
  | { kind: 'invalid' }
  | { kind: 'transient' }
  | { kind: 'unreachable' };

// ---------------------------------------------------------------------------
// Usage accounting
// ---------------------------------------------------------------------------

/** Token and cost accounting for exactly one selected key; settles exactly once. */
class UsageTracker {
  private input = 0;
  private output = 0;
  private cached = 0;
  private seen = false;
  private settled = false;

  constructor(
    private readonly keyVault: KeyVaultService,
    private readonly selected: VaultSelectedKey,
    private readonly provider: VaultApiKeyProvider,
    private readonly rates: VaultCostRates,
    private readonly runId: string | null,
  ) {}

  /** Merge a usage sample; stream deltas report cumulative output, so the maximum wins. */
  observe(sample: UsageTotals | null): void {
    if (!sample) return;
    this.seen = true;
    this.input = Math.max(this.input, sample.inputTokens);
    this.output = Math.max(this.output, sample.outputTokens);
    this.cached = Math.max(this.cached, sample.cachedTokens);
  }

  /** Charge the ledger exactly once; a failure to account must never break the response. */
  settle(): void {
    if (!this.seen || this.settled) return;
    this.settled = true;
    try {
      this.keyVault.recordUsage(this.selected.record.keyId, {
        inputTokens: this.input,
        outputTokens: this.output,
        cachedTokens: this.cached,
        costUsd: estimateCost(this.rates, this.input, this.cached, this.output),
        runId: this.runId,
        provider: this.provider,
      });
    } catch {
      // Accounting is best effort once the bytes have been served.
    }
  }
}

function tokenCount(...values: unknown[]): number {
  let total = 0;
  for (const value of values)
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
      total += Math.floor(value);
  return total;
}

/** Reference USD estimate in the same convention as step-telemetry: input includes cached. */
function estimateCost(
  rates: VaultCostRates,
  input: number,
  cached: number,
  output: number,
): number {
  const [inRate, cachedRate, outRate] = rates;
  const uncached = Math.max(0, input - cached);
  return Math.round(uncached * inRate + cached * cachedRate + output * outRate) / 1_000_000;
}

/** Anthropic counts exclude cache reads from `input_tokens`; OpenAI's include them. */
function anthropicUsage(usage: Record<string, unknown> | undefined): UsageTotals | null {
  if (!usage) return null;
  const cached = tokenCount(usage.cache_read_input_tokens);
  const created = tokenCount(usage.cache_creation_input_tokens);
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  if (input + cached + created + output === 0) return null;
  return { inputTokens: input + cached + created, outputTokens: output, cachedTokens: cached };
}

function openaiUsage(usage: Record<string, unknown> | undefined): UsageTotals | null {
  if (!usage) return null;
  const input = tokenCount(usage.prompt_tokens);
  const output = tokenCount(usage.completion_tokens);
  const cached = tokenCount(
    record(usage.prompt_tokens_details)?.cached_tokens,
    usage.prompt_cache_hit_tokens,
    usage.cached_tokens,
  );
  if (input + output + cached === 0) return null;
  const total = Math.max(input, cached);
  return { inputTokens: total, outputTokens: output, cachedTokens: Math.min(cached, total) };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Usage from a complete (non-streaming) response body. */
export function extractUsage(protocol: Protocol, body: unknown): UsageTotals | null {
  const json = record(body);
  if (!json) return null;
  return protocol === 'anthropic'
    ? anthropicUsage(record(json.usage))
    : openaiUsage(record(json.usage));
}

// ---------------------------------------------------------------------------
// SSE framing: legal delimiters (LF, CRLF, CR) across chunk boundaries
// ---------------------------------------------------------------------------

/** Splits an SSE byte stream into complete lines, preserving each line's terminator. */
export class SseLineScanner {
  private buffer = '';

  /** `final` (stream end only): a trailing CR is a terminator, not a held CRLF half. */
  push(chunk: string, final = false): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    for (;;) {
      const at = this.buffer.search(/[\r\n]/);
      if (at === -1) break;
      const char = this.buffer[at];
      if (char === '\r') {
        // A trailing CR may be the first half of CRLF: wait for the next chunk.
        if (at === this.buffer.length - 1 && !final) break;
        const width = this.buffer[at + 1] === '\n' ? 2 : 1;
        lines.push(this.buffer.slice(0, at + width));
        this.buffer = this.buffer.slice(at + width);
      } else {
        lines.push(this.buffer.slice(0, at + 1));
        this.buffer = this.buffer.slice(at + 1);
      }
    }
    return lines;
  }

  /** Remaining bytes once the stream ends (a lone trailing CR terminates a line). */
  flush(): string {
    return this.takePending();
  }

  /** Drop and return the unterminated tail (safety valve for a line that never ends). */
  takePending(): string {
    const rest = this.buffer;
    this.buffer = '';
    return rest;
  }

  get pendingBytes(): number {
    return this.buffer.length;
  }
}

const contentOf = (line: string) => line.replace(/(?:\r\n|\r|\n)$/, '');
const terminatorOf = (line: string) => line.slice(contentOf(line).length);

/** Usage from SSE lifecycle events, fed original (unsanitized) lines. */
export class SseUsageParser {
  private data: string[] = [];

  constructor(private readonly protocol: Protocol) {}

  line(line: string, tracker: UsageTracker): void {
    const content = contentOf(line);
    if (content === '') {
      if (this.data.length) this.event(this.data.join('\n'), tracker);
      this.data = [];
      return;
    }
    if (content.startsWith('data:')) this.data.push(content.slice(5).replace(/^ /, ''));
  }

  private event(data: string, tracker: UsageTracker): void {
    if (!data || data === '[DONE]') return;
    const json = record(parseJson(data));
    if (!json) return;
    if (this.protocol === 'anthropic') {
      if (json.type === 'message_start')
        tracker.observe(anthropicUsage(record(record(json.message)?.usage)));
      else if (json.type === 'message_delta') tracker.observe(anthropicUsage(record(json.usage)));
      else if (json.type === 'message') tracker.observe(anthropicUsage(record(json.usage)));
      return;
    }
    if (json.usage) tracker.observe(openaiUsage(record(json.usage)));
  }
}

/** True for an in-stream error envelope (Anthropic `type: "error"` or an OpenAI `error` object). */
function isErrorData(payload: string): boolean {
  const json = record(parseJson(payload));
  if (!json) return false;
  return json.type === 'error' || ('error' in json && !('choices' in json));
}

/** Redact every string inside an error object so no secret rides out in an SSE error event. */
function sanitizeErrorData(payload: string): string {
  const json = parseJson(payload);
  if (record(json)) {
    return JSON.stringify(json, (_key, value: unknown) =>
      typeof value === 'string' ? redact(value).slice(0, MAX_ERROR_BODY_BYTES) : value,
    );
  }
  return redact(payload).slice(0, MAX_ERROR_BODY_BYTES);
}

/**
 * Streams SSE bytes through unchanged, except: the selected API key is scrubbed
 * from every line (lines are buffered until complete, so a key split across
 * chunks is still caught), and in-stream error events are redacted. Normal
 * tool payloads are passed through byte-for-byte apart from an exact key match.
 */
class SseHygieneTransform extends Transform {
  private readonly decoder = new StringDecoder('utf8');
  private readonly scanner = new SseLineScanner();
  private readonly usage: SseUsageParser;
  private errorEvent = false;

  constructor(
    private readonly apiKey: string,
    protocol: Protocol,
    private readonly tracker: UsageTracker,
  ) {
    super();
    this.usage = new SseUsageParser(protocol);
  }

  private scrub(text: string): string {
    return this.apiKey.length >= 4 ? text.split(this.apiKey).join('[redacted]') : text;
  }

  private process(chunk: string, final = false): string {
    let out = '';
    for (const line of this.scanner.push(chunk, final)) {
      const content = contentOf(line);
      const terminator = terminatorOf(line);
      // Every line, including the blank event boundary, feeds usage accounting.
      this.usage.line(line, this.tracker);
      if (content === '') {
        this.errorEvent = false;
        out += terminator;
        continue;
      }
      if (content.startsWith('event:')) {
        this.errorEvent = /^event:\s*error\b/.test(content);
        out += this.scrub(line);
        continue;
      }
      if (content.startsWith('data:')) {
        const payload = content.slice(5).replace(/^ /, '');
        if (this.errorEvent || isErrorData(payload)) {
          const space = content[5] === ' ' ? ' ' : '';
          out += `data:${space}${this.scrub(sanitizeErrorData(payload))}${terminator}`;
        } else out += this.scrub(line);
        continue;
      }
      out += this.scrub(line);
    }
    // A line that never terminates must not be held back forever.
    if (this.scanner.pendingBytes > MAX_SSE_LINE_BYTES) {
      out += this.scrub(this.scanner.takePending());
    }
    return out;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: (error?: Error | null, data?: Buffer) => void,
  ): void {
    try {
      const text = this.process(this.decoder.write(chunk));
      done(null, text ? Buffer.from(text, 'utf8') : undefined);
    } catch (error) {
      done(error as Error);
    }
  }

  override _flush(done: (error?: Error | null, data?: Buffer) => void): void {
    try {
      // Complete lines (including a CR-only final blank line) are forwarded; an
      // unterminated final line is an incomplete SSE event: the spec says it is
      // not dispatched, and forwarding it could emit half of a chunk-split key.
      // It is still accounted, but never written to the client.
      const pending = this.process(this.decoder.end(), true);
      const leftover = this.scanner.flush();
      if (leftover) {
        this.usage.line(leftover, this.tracker);
        this.usage.line('', this.tracker);
      }
      this.tracker.settle();
      done(null, pending ? Buffer.from(pending, 'utf8') : undefined);
    } catch (error) {
      done(error as Error);
    }
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    // A truncated stream still bills what was observed before the failure.
    this.tracker.settle();
    done(error);
  }
}

// ---------------------------------------------------------------------------
// Rate-limit signal parsing
// ---------------------------------------------------------------------------

function clampCooldown(ms: number): number {
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(ms)));
}

/** `Retry-After`: delta-seconds or HTTP-date, relative to the supplied clock. */
export function parseRetryAfterMs(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? date - nowMs : null;
}

/** `1.2s`, `250ms`, `6m0s`, a unix timestamp (s or ms), or an RFC3339/HTTP-date. */
export function parseResetValue(value: string, nowMs: number): number | null {
  const text = value.trim();
  if (/^\d{13}$/.test(text)) return Number(text) - nowMs;
  if (/^\d{10}$/.test(text)) return Number(text) * 1000 - nowMs;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text) * 1000;
  if (/^\d{4}-\d{2}-\d{2}T|^[A-Za-z]{3},/.test(text)) {
    const at = Date.parse(text);
    return Number.isFinite(at) ? at - nowMs : null;
  }
  let total = 0;
  let matched = false;
  for (const [, amount, unit] of text.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
    matched = true;
    const scale = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
    total += Number(amount) * scale;
  }
  return matched ? total : null;
}

/** Header signals only: `Retry-After` takes precedence, else the longest vendor reset. */
export function cooldownFromHeaders(response: Response, nowMs: number): number | null {
  const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'), nowMs);
  if (retryAfter !== null) return clampCooldown(retryAfter);
  const candidates: number[] = [];
  for (const name of VENDOR_RESET_HEADERS) {
    const value = response.headers.get(name);
    if (!value) continue;
    const parsed = parseResetValue(value, nowMs);
    if (parsed !== null) candidates.push(parsed);
  }
  return candidates.length ? clampCooldown(Math.max(...candidates)) : null;
}

/** Body fallback (`try again in 1.2s` or an absolute timestamp), used only when headers are silent. */
export function cooldownFromBody(body: string, nowMs: number): number | null {
  const seconds = body.match(/try again in\s+(\d+(?:\.\d+)?)\s*(ms|s|m|h)?/i);
  if (seconds) {
    const parsed = parseResetValue(`${seconds[1]}${seconds[2] ?? 's'}`, nowMs);
    if (parsed !== null) return clampCooldown(parsed);
  }
  const iso = body.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/);
  if (iso) {
    const at = Date.parse(iso[0]);
    if (Number.isFinite(at)) return clampCooldown(at - nowMs);
  }
  return null;
}

/**
 * Cooldown for a 429 as the route applies it: headers first (so the body need
 * not be read), bounded body fallback, else the default.
 */
export function cooldownFrom429(
  response: Response,
  body: string,
  nowMs: number,
  defaultMs: number,
): number {
  return (
    cooldownFromHeaders(response, nowMs) ??
    cooldownFromBody(body, nowMs) ??
    clampCooldown(defaultMs)
  );
}

// ---------------------------------------------------------------------------
// Bounded upstream reads
// ---------------------------------------------------------------------------

/** Verdict of a bounded read; `text` holds whatever arrived, even when incomplete. */
type BoundedRead =
  | { kind: 'complete'; text: string }
  | { kind: 'oversized'; text: string }
  | { kind: 'interrupted'; text: string }
  | { kind: 'timeout'; text: string };

/**
 * Read at most `maxBytes` within `deadlineMs`, or until `signal` aborts. Never
 * throws: a rejected reader is `interrupted`, a stalled body is `timeout`, an
 * oversized one is `oversized`. The body is always cancelled before returning.
 */
async function readBounded(
  response: Response,
  maxBytes: number,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<BoundedRead> {
  if (!response.body) return { kind: 'complete', text: '' };
  if (signal?.aborted) return { kind: 'interrupted', text: '' };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let result: BoundedRead = { kind: 'interrupted', text: '' };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), deadlineMs);
  });
  // A downstream disconnect must cut a body read short instead of waiting out the deadline.
  let resolveAborted!: (kind: 'interrupted') => void;
  const aborted = new Promise<'interrupted'>((resolve) => {
    resolveAborted = resolve;
  });
  const onAbort = () => resolveAborted('interrupted');
  signal?.addEventListener('abort', onAbort, { once: true });
  const read = (async (): Promise<BoundedRead['kind']> => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return 'complete';
      bytes += value.byteLength;
      if (bytes > maxBytes) return 'oversized';
      text += decoder.decode(value, { stream: true });
    }
  })().catch(() => 'interrupted');
  try {
    const verdict = await Promise.race([read, deadline, aborted]);
    result =
      verdict === 'complete'
        ? { kind: 'complete', text: text + decoder.decode() }
        : ({ kind: verdict, text } as BoundedRead);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => {});
  }
  return result;
}

/** Truncate and redact an upstream error body; the selected key is scrubbed explicitly. */
export function sanitizeUpstreamBody(body: string, apiKey: string): string {
  const withoutKey = apiKey.length >= 4 ? body.split(apiKey).join('[redacted]') : body;
  return redact(withoutKey.slice(0, MAX_ERROR_BODY_BYTES));
}

// ---------------------------------------------------------------------------
// Runner authentication
// ---------------------------------------------------------------------------

/**
 * A credential may drive the gateway only as an issued pool runner: bound to a
 * pool, holding `contribute`, admitted by an enabled scope, and covered by an
 * enabled grant owned by the same user (mirrors SharedService's grant checks).
 */
function activeRunnerScope(
  store: Store,
  tenantId: string,
  credential: SharedCredential,
): string | null {
  if (
    !credential.poolId ||
    credential.scopeIds.length === 0 ||
    !credential.permissions.includes('contribute') ||
    !(credential.maxConcurrent > 0)
  )
    return null;
  for (const scopeId of credential.scopeIds) {
    const scope = store.getSharedScope(tenantId, scopeId);
    if (!scope?.enabled || !scope.allowedPoolIds.includes(credential.poolId)) continue;
    const grant = store.getSharedGrant(tenantId, scopeId, credential.poolId);
    if (grant?.enabled && grant.ownerUserId === credential.userId) return scopeId;
  }
  return null;
}

/** Default runner bearer validation against the shared credential registry. */
export function sharedRegistryRunnerAuthenticator(
  services: Services,
  clock: Clock,
): RunnerTokenAuthenticator {
  return {
    async authenticate(bearerToken) {
      if (!bearerToken) throw new PostboxError('UNAUTHENTICATED', 'missing bearer credential');
      const registry = services.config.shared;
      if (!registry)
        throw new PostboxError('UNAUTHENTICATED', 'runner credentials are not configured');
      const hash = createHash('sha256').update(bearerToken).digest('hex');
      const credential = registry.credentials.find((c) => c.tokenHash === hash);
      if (
        !credential ||
        credential.audience !== 'shared-v1' ||
        credential.revokedAt !== null ||
        !Number.isFinite(Date.parse(credential.expiresAt)) ||
        Date.parse(credential.expiresAt) <= clock.now().getTime()
      )
        throw new PostboxError('UNAUTHENTICATED', 'invalid runner credential');
      const tenantId = `shared:${registry.collaborationId}`;
      const scopeId = activeRunnerScope(services.store, tenantId, credential);
      if (!scopeId)
        throw new PostboxError('FORBIDDEN', 'an active pool runner credential is required');
      const principal: RunnerAuthPrincipal = {
        credentialId: credential.id,
        tenantId,
        userId: credential.userId,
        poolId: credential.poolId,
        scopeIds: [scopeId],
        allowedProviders: null,
      };
      return principal;
    },
  };
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

function readBearer(header: string | undefined): string | undefined {
  return header?.startsWith('Bearer ') ? header.slice(7).trim() || undefined : undefined;
}

/** Join a request suffix onto the preset base URL without doubling a trailing `/v1`. */
export function upstreamUrlFor(
  keyVault: KeyVaultService,
  provider: VaultApiKeyProvider,
  suffix: string,
): string {
  const base = keyVault.getUpstreamPreset(provider).baseUrl.replace(/\/+$/, '');
  if (base.endsWith('/v1') && suffix.startsWith('/v1/')) return `${base}${suffix.slice(3)}`;
  return keyVault.resolveUpstreamUrl(provider, suffix);
}

export function registerLlmGatewayRoutes(
  app: FastifyInstance,
  services: Services,
  options: LlmGatewayOptions,
): void {
  const keyVault = options.keyVault;
  const clock = options.clock ?? systemClock;
  const fetchImpl = options.fetch ?? fetch;
  const authenticator = options.authenticator ?? sharedRegistryRunnerAuthenticator(services, clock);
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 60_000;
  const transientCooldownMs = options.transientCooldownMs ?? TRANSIENT_COOLDOWN_MS;
  const maxUpstreamBodyBytes = options.maxUpstreamBodyBytes ?? MAX_UPSTREAM_BODY_BYTES;
  const defaultCooldownMs = options.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS;
  const families: Record<VaultApiKeyProvider, readonly RegExp[]> = { ...MODEL_FAMILIES };
  for (const [provider, prefixes] of Object.entries(options.modelFamilies ?? {})) {
    const key = provider as VaultApiKeyProvider;
    families[key] = [
      ...MODEL_FAMILIES[key],
      ...prefixes.map(
        (prefix) => new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'),
      ),
    ];
  }

  const resolveModel = (body: Record<string, unknown>, provider: VaultApiKeyProvider): string => {
    const requested = typeof body.model === 'string' && body.model !== '' ? body.model : undefined;
    if (options.resolveModel) return options.resolveModel(requested, provider);
    const preset = keyVault.getUpstreamPreset(provider);
    if (requested && families[provider].some((pattern) => pattern.test(requested)))
      return requested;
    return preset.defaultModel;
  };

  const runIdFrom = (request: FastifyRequest): string | null => {
    const header = request.headers['x-postbox-run-id'];
    if (header === undefined) return null;
    if (typeof header !== 'string' || !RUN_ID.test(header))
      throw new PostboxError('BAD_REQUEST', 'invalid x-postbox-run-id');
    return header;
  };

  const providerFrom = (request: FastifyRequest): VaultApiKeyProvider => {
    const raw = (request.params as { provider?: unknown }).provider;
    if (!isVaultApiKeyProvider(raw)) throw new PostboxError('NOT_FOUND', 'unknown llm provider');
    return raw;
  };

  /** One upstream dispatch on one key. Never throws: every outcome is classified. */
  const dispatch = async (
    provider: VaultApiKeyProvider,
    suffix: string,
    selected: VaultSelectedKey,
    init: {
      body: string;
      streaming: boolean;
      headers: Record<string, string>;
      signal: AbortSignal;
    },
  ): Promise<UpstreamOutcome> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: init.streaming ? 'text/event-stream, application/json' : 'application/json',
      ...init.headers,
      ...keyVault.upstreamAuthHeaders(provider, selected.apiKey),
    };
    let response: Response;
    try {
      response = await fetchImpl(upstreamUrlFor(keyVault, provider, suffix), {
        method: 'POST',
        headers,
        body: init.body,
        redirect: 'error',
        signal: init.signal,
      });
    } catch {
      return { kind: 'unreachable' };
    }
    if (!ROTATES_ON.has(response.status)) return { kind: 'response', response };
    if (response.status === 429) {
      // Use the headers immediately and never wait on a slow body. Only when the
      // headers are silent is a body hint attempted, under a deadline far below
      // the SC-002 rotation budget; a missing, failing or slow hint simply yields
      // the default cooldown and can never surface as an error.
      const nowMs = clock.now().getTime();
      const fromHeaders = cooldownFromHeaders(response, nowMs);
      if (fromHeaders !== null) {
        await response.body?.cancel().catch(() => {});
        return { kind: 'rate_limited', cooldownMs: fromHeaders };
      }
      const hint = await readBounded(
        response,
        MAX_429_BODY_BYTES,
        MAX_429_BODY_WAIT_MS,
        init.signal,
      );
      return {
        kind: 'rate_limited',
        cooldownMs: cooldownFromBody(hint.text, nowMs) ?? clampCooldown(defaultCooldownMs),
      };
    }
    await response.body?.cancel().catch(() => {});
    return { kind: response.status === 401 ? 'invalid' : 'transient' };
  };

  const exhausted = (provider: VaultApiKeyProvider, reply: FastifyReply, correlationId: string) => {
    const { retryAfterSeconds, resetsAt } = keyVault.getEarliestRetryAfter(provider);
    return reply
      .status(429)
      .header('retry-after', String(retryAfterSeconds))
      .header('cache-control', 'no-store')
      .send({
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: 'No healthy upstream key is available for this provider.',
        },
        code: 'RATE_LIMITED',
        resetsAt,
        retryAfterSeconds,
        correlationId,
      });
  };

  const handle = async (request: FastifyRequest, reply: FastifyReply, protocol: Protocol) => {
    reply.header('cache-control', 'no-store');
    const principal = await authenticator.authenticate(readBearer(request.headers.authorization));
    const provider = providerFrom(request);
    if (principal.allowedProviders && !principal.allowedProviders.includes(provider))
      throw new PostboxError('FORBIDDEN', 'runner token is not scoped for this provider');
    const body = record(request.body);
    if (!body) throw new PostboxError('BAD_REQUEST', 'a JSON object body is required');
    const runId = runIdFrom(request);
    const streaming = body.stream === true;
    const payload: Record<string, unknown> = { ...body, model: resolveModel(body, provider) };
    // Chat Completions omits usage from streams unless asked; ask, preserving other options.
    if (protocol === 'openai' && streaming)
      payload.stream_options = { ...record(body.stream_options), include_usage: true };
    const upstreamBody = JSON.stringify(payload);
    const clientHeaders = Object.fromEntries(
      FORWARDED_REQUEST_HEADERS.flatMap((name) => {
        const value = request.headers[name];
        return typeof value === 'string' && value.length <= 512 ? [[name, value] as const] : [];
      }),
    );
    const route = ROUTES[protocol];
    const tried: string[] = [];
    let sawHttpResponse = false;
    // Downstream closure is not an upstream fault: a runner that went away must
    // never cost a healthy key its cooldown or spend another contributor's budget.
    // One request-scoped close handler stays attached through body consumption,
    // so a disconnect after upstream headers still tears the upstream down.
    let clientClosed = false;
    let activeController: AbortController | null = null;
    let activeTeardown: (() => void) | null = null;
    let handedOffToStream = false;
    const onDownstreamClose = () => {
      if (reply.raw.writableEnded) return;
      clientClosed = true;
      activeController?.abort();
      activeTeardown?.();
    };
    reply.raw.once('close', onDownstreamClose);

    try {
      // Pre-stream rotation loop. Once `reply.send` is called the loop is over:
      // a failure after headers/chunks have flushed is never retried.
      for (;;) {
        if (clientClosed || reply.raw.destroyed) return reply;
        let selected: VaultSelectedKey;
        try {
          selected = keyVault.selectHealthyKey(provider, tried);
        } catch (error) {
          if (error instanceof PostboxError && error.code === 'RATE_LIMITED') {
            // Keys were tried but none produced an HTTP response: that is an
            // upstream outage, not a cooling or budget-capped pool.
            if (tried.length > 0 && !sawHttpResponse)
              throw new PostboxError('EXTERNAL_UNAVAILABLE', 'llm upstream unreachable');
            return exhausted(provider, reply, request.correlationId);
          }
          throw error;
        }
        tried.push(selected.record.keyId);
        const controller = new AbortController();
        activeController = controller;
        const timeout = setTimeout(() => controller.abort(), upstreamTimeoutMs);
        timeout.unref();
        let outcome: UpstreamOutcome;
        try {
          outcome = await dispatch(provider, route.suffix, selected, {
            body: upstreamBody,
            streaming,
            headers: clientHeaders,
            signal: controller.signal,
          });
        } finally {
          // The short pre-header deadline must never cut a long healthy stream.
          clearTimeout(timeout);
        }
        if (outcome.kind !== 'response') activeController = null;
        if (clientClosed) {
          // The runner is gone: release the upstream body and stop here.
          activeController = null;
          if (outcome.kind === 'response') await outcome.response.body?.cancel().catch(() => {});
          return reply;
        }
        const keyId = selected.record.keyId;
        if (outcome.kind !== 'unreachable') sawHttpResponse = true;
        switch (outcome.kind) {
          case 'rate_limited': {
            const until = new Date(clock.now().getTime() + outcome.cooldownMs).toISOString();
            keyVault.recordCooldown(keyId, until, '429');
            logger.info(
              { provider, keyId, until },
              'llm gateway: upstream rate limited; rotating key',
            );
            continue;
          }
          case 'invalid':
            keyVault.markInvalid(keyId, '401');
            continue;
          case 'transient': {
            const until = new Date(clock.now().getTime() + transientCooldownMs).toISOString();
            keyVault.recordCooldown(keyId, until, 'upstream_error');
            continue;
          }
          case 'unreachable': {
            const until = new Date(clock.now().getTime() + transientCooldownMs).toISOString();
            keyVault.recordCooldown(keyId, until, 'upstream_error');
            continue;
          }
          case 'response': {
            const { response } = outcome;
            const tracker = new UsageTracker(
              keyVault,
              selected,
              provider,
              keyVault.getUpstreamPreset(provider).costRates,
              runId,
            );
            const contentType = response.headers.get('content-type') ?? 'application/json';
            if (response.ok && streaming && /^text\/event-stream/i.test(contentType)) {
              // The stream owns the close handler from here and releases it on settlement.
              handedOffToStream = true;
              return streamUpstream(
                reply,
                response,
                contentType,
                protocol,
                tracker,
                selected.apiKey,
                {
                  controller,
                  isClientClosed: () => clientClosed || reply.raw.destroyed,
                  onDownstreamClose,
                  attach: (teardown) => {
                    activeTeardown = teardown;
                  },
                  detach: () => {
                    activeTeardown = null;
                    activeController = null;
                  },
                },
              );
            }
            try {
              return await forwardUpstream(
                reply,
                response,
                contentType,
                protocol,
                tracker,
                selected.apiKey,
                maxUpstreamBodyBytes,
                controller.signal,
              );
            } finally {
              activeController = null;
            }
          }
        }
      }
    } finally {
      if (!handedOffToStream) reply.raw.off('close', onDownstreamClose);
    }
  };

  app.post(ROUTES.anthropic.path, { bodyLimit: 32 * 1024 * 1024 }, (request, reply) =>
    handle(request, reply, 'anthropic'),
  );
  app.post(ROUTES.openai.path, { bodyLimit: 32 * 1024 * 1024 }, (request, reply) =>
    handle(request, reply, 'openai'),
  );
}

/** Buffer a complete upstream response with a bounded read, account, and forward a scrubbed body. */
async function forwardUpstream(
  reply: FastifyReply,
  response: Response,
  contentType: string,
  protocol: Protocol,
  tracker: UsageTracker,
  apiKey: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<FastifyReply> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new PostboxError('EXTERNAL_UNAVAILABLE', 'llm upstream response too large');
  }
  // Only a fully read body may become a success: oversized, interrupted and
  // timed-out reads are a controlled upstream failure, never a hollow 200.
  const read = await readBounded(response, maxBytes, 10 * 60_000, signal);
  // The runner went away mid-body: not an upstream fault, so nothing is penalized,
  // nothing is recorded, and no error body is written to a closed connection.
  if (signal?.aborted) return reply;
  if (read.kind !== 'complete')
    throw new PostboxError(
      'EXTERNAL_UNAVAILABLE',
      read.kind === 'oversized'
        ? 'llm upstream response too large'
        : 'llm upstream response interrupted',
    );
  const text = read.text;
  const type = /^application\/json/i.test(contentType) ? contentType : 'application/json';
  if (response.ok) {
    // Success bodies are forwarded intact except for an exact match of the key.
    tracker.observe(extractUsage(protocol, parseJson(text)));
    tracker.settle();
    const body = apiKey.length >= 4 ? text.split(apiKey).join('[redacted]') : text;
    return reply.status(response.status).header('content-type', type).send(body);
  }
  return reply
    .status(response.status)
    .header('content-type', type)
    .send(sanitizeUpstreamBody(text, apiKey));
}

/** What a stream needs from the request scope to tear the upstream down on a premature close. */
interface StreamLifecycle {
  controller: AbortController;
  isClientClosed: () => boolean;
  onDownstreamClose: () => void;
  attach: (teardown: () => void) => void;
  detach: () => void;
}

/**
 * Pipe SSE bytes through the hygiene/accounting transform; never retried once
 * started. Fastify owns only the transform, so a premature downstream close must
 * explicitly abort the fetch and destroy the upstream source, and the close
 * handler is released once the stream settles either way.
 */
function streamUpstream(
  reply: FastifyReply,
  response: Response,
  contentType: string,
  protocol: Protocol,
  tracker: UsageTracker,
  apiKey: string,
  lifecycle: StreamLifecycle,
): FastifyReply {
  if (!response.body)
    throw new PostboxError('EXTERNAL_UNAVAILABLE', 'llm upstream returned no stream');
  const source = Readable.fromWeb(
    response.body as import('node:stream/web').ReadableStream<Uint8Array>,
  );
  const pipe = new SseHygieneTransform(apiKey, protocol, tracker);
  let settled = false;
  // Idempotent: releases the close handler and state, and on a premature close
  // also aborts the upstream request and destroys both streams.
  const teardown = (abortUpstream: boolean) => {
    if (settled) return;
    settled = true;
    reply.raw.off('close', lifecycle.onDownstreamClose);
    lifecycle.detach();
    if (!abortUpstream) return;
    lifecycle.controller.abort();
    if (!source.destroyed) source.destroy();
    if (!pipe.destroyed) pipe.destroy();
  };
  if (lifecycle.isClientClosed()) {
    teardown(true);
    return reply;
  }
  lifecycle.attach(() => teardown(true));
  source.once('close', () => teardown(false));
  source.on('error', () => teardown(true));
  pipe.once('close', () => teardown(!source.readableEnded));
  pipe.on('error', () => teardown(true));
  return reply.status(response.status).header('content-type', contentType).send(source.pipe(pipe));
}
