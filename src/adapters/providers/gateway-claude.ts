import { isAcceptableUpstreamUrl } from '../../domain/credential-plane';
import { ClaudeCodeDriver, type ClaudeCodeDriverOptions } from './claude-code';

/**
 * `GatewayClaudeDriver` (spec 055 FR-004): the `claude` CLI pointed at the
 * coordinator's rotating LLM gateway for `glm` and `kimi`. The runner never
 * holds an upstream API key; it presents its scoped Postbox runner bearer token
 * and the coordinator selects, rotates, and accounts vault keys per request.
 * Full `stream-json` telemetry, tool execution, read-only review/QA isolation,
 * sticky worker resume, and `429 -> paused_limit(resetsAt)` classification are
 * inherited unchanged from `ClaudeCodeDriver`.
 */

export type GatewayProvider = 'glm' | 'kimi';

const GATEWAY_PROVIDERS: ReadonlySet<string> = new Set(['glm', 'kimi']);

export interface GatewayClaudeDriverOptions extends Omit<ClaudeCodeDriverOptions, 'id'> {
  provider: GatewayProvider;
  /** Coordinator origin; the provider gateway lives at `<origin>/v1/llm/<provider>`. */
  gatewayBaseUrl?: string;
  /** Scoped runner bearer token, or an async reader for a rotating token. */
  runnerToken?: string | (() => Promise<string | null | undefined> | string | null | undefined);
}

export function isGatewayProvider(value: unknown): value is GatewayProvider {
  return typeof value === 'string' && GATEWAY_PROVIDERS.has(value);
}

/**
 * Accept the coordinator origin: HTTPS anywhere (a LAN coordinator is fine) or
 * plain HTTP only on loopback (tests). Credentials, query, and fragment are refused.
 */
export function coordinatorOrigin(value: string): string | null {
  if (!isAcceptableUpstreamUrl(value, { allowLoopback: true })) return null;
  const url = new URL(value);
  if (url.pathname !== '/' || url.search || url.hash) return null;
  return url.origin;
}

export function gatewayEndpoint(origin: string, provider: GatewayProvider): string {
  return `${origin}/v1/llm/${provider}`;
}

/** The only two variables the gateway needs; never `ANTHROPIC_API_KEY`. */
export function gatewayEnvironment(
  provider: GatewayProvider,
  origin: string,
  runnerToken: string,
): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: gatewayEndpoint(origin, provider),
    ANTHROPIC_AUTH_TOKEN: runnerToken,
  };
}

export class GatewayClaudeDriver extends ClaudeCodeDriver {
  readonly provider: GatewayProvider;
  private readonly origin: string | null;
  private readonly runnerToken: GatewayClaudeDriverOptions['runnerToken'];

  constructor(options: GatewayClaudeDriverOptions) {
    const { provider, gatewayBaseUrl, runnerToken, model, ...base } = options;
    if (!isGatewayProvider(provider)) throw new Error('gateway provider must be glm or kimi');
    const origin = gatewayBaseUrl === undefined ? null : coordinatorOrigin(gatewayBaseUrl);
    if (gatewayBaseUrl !== undefined && origin === null)
      throw new Error(`${provider} gateway base url is invalid`);
    super({
      ...base,
      ...(model === undefined ? {} : { model }),
      id: provider,
      envOverrides: () => this.environment(),
    });
    this.provider = provider;
    this.origin = origin;
    this.runnerToken = runnerToken;
  }

  /** Configured only when both the coordinator origin and a runner token source exist. */
  get configured(): boolean {
    return this.origin !== null && this.runnerToken !== undefined;
  }

  /** Unconfigured drivers are never detected, so they never advertise a slot. */
  override detect(): Promise<string | null> {
    return this.configured ? super.detect() : Promise.resolve(null);
  }

  private async environment(): Promise<Record<string, string>> {
    if (this.origin === null)
      throw new Error(`${this.provider} gateway base url is not configured`);
    const token =
      typeof this.runnerToken === 'function' ? await this.runnerToken() : this.runnerToken;
    if (!token) throw new Error(`${this.provider} runner token is unavailable`);
    return gatewayEnvironment(this.provider, this.origin, token);
  }
}
