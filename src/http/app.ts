import { registerConsultationRoutes } from './routes/consultations';
import { sharedCorrelationId } from '../contracts/shared';
import { registerSharedRoutes } from './routes/shared';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { inputError } from '../contracts/crew-input';
import { protectedHttp } from './input-auth';
import { newCorrelationId } from '../domain/ids';
import { PostboxError, httpStatusForCode } from '../domain/errors';
import { logger } from '../obs/logger';
import type { Services } from '../services/container';
import { registerActorRoutes } from './routes/actors';
import { registerMessagingRoutes } from './routes/messaging';
import { registerCoordinationRoutes } from './routes/coordination';
import { registerCrewRoutes } from './routes/crew';
import { registerPreflightRoutes } from './routes/preflight';
import { registerModelsRoutes } from './routes/models';
import { registerTopicRoutes } from './routes/topics';
import { registerRequestReplyRoutes } from './routes/requestreply';
import { registerStorageRoutes } from './routes/storage';
import {
  isPortalMutation,
  type ManagedOAuthAccountRecord,
  type PortalSessionGuard,
  type RunnerTokenAuthenticator,
  type VaultApiKeyRecord,
  type VaultUpstreamOverrides,
} from '../domain/credential-plane';
import { registerCredentialPortalRoutes } from './routes/credential-portal';
import { registerLlmGatewayRoutes } from './routes/llm-gateway';
import type Database from 'better-sqlite3';
import { vaultUpstreamOverridesSchema } from '../contracts/credential-plane';
import type {
  FactoryAccountStatus,
  FactoryCredentialPoolAdapter,
  FactoryKeyStatus,
} from '../contracts/factory-operator';
import { conforms } from '../contracts/validation';
import type { ClaudexorManager } from '../services/claudexor-manager';
import { KeyVaultService } from '../services/key-vault';
import { registerMissionControlRoutes } from './routes/mission-control';
import { registerMissionControlWebRoutes } from './routes/mission-control-web';
import { createPortalSessionGuard, registerFactoryPortalRoutes } from './routes/factory-portal';
import { getSharedPortalConfig } from '../config/shared-file';
import { PortalAuthService } from '../services/portal-auth';
import { registerFactoryOperatorRoutes } from './routes/factory-operator';
import { registerPortalFactoryRoutes } from './routes/portal-factory';
import {
  FactoryOperatorService,
  type FactoryOperatorServiceOptions,
} from '../services/factory-operator';

declare module 'fastify' {
  interface FastifyRequest {
    correlationId: string;
  }
}

/**
 * Bridge 054's `PortalAuthService` session + CSRF guard into 055's framework-agnostic
 * `PortalSessionGuard`, so Portal credential mutations fail closed on Origin/CSRF before
 * touching the vault or Claudexor manager.
 */
export function portalAuthSessionGuard(portalAuth: PortalAuthService): PortalSessionGuard {
  const guard = createPortalSessionGuard(portalAuth);
  return {
    async authenticate(request) {
      const fastifyLike = { headers: request.headers } as FastifyRequest;
      const auth = isPortalMutation(request.method)
        ? await guard.requireMutation(fastifyLike)
        : await guard.requireSession(fastifyLike);
      return {
        sessionId: auth.session.sessionId,
        githubUserId: auth.session.githubUserId,
        githubLogin: auth.session.githubLogin,
        role: auth.session.role,
        csrfToken: auth.csrfToken,
      };
    },
  };
}

function toFactoryKeyStatus(record: VaultApiKeyRecord): FactoryKeyStatus {
  return {
    keyId: record.keyId,
    provider: record.provider,
    label: record.label,
    fingerprint: record.fingerprint,
    status: record.status,
    spentTodayUsd: record.spentTodayUsd,
    cooldownUntil: record.cooldownUntil,
  };
}

function toFactoryAccountStatus(record: ManagedOAuthAccountRecord): FactoryAccountStatus {
  return {
    accountId: record.accountId,
    hostId: record.hostId,
    harness: record.harness,
    profileId: record.profileId,
    enabled: record.enabled,
    quotaState: record.quotaState,
    resetsAt: record.resetsAt,
  };
}

/**
 * Bridge 055's `KeyVaultService` and `ClaudexorManager` into 057's operator-facing
 * `FactoryCredentialPoolAdapter`. Strictly metadata-only: no raw secrets or ciphertexts
 * ever cross this boundary.
 */
export function factoryCredentialPoolAdapter(options: {
  keyVault?: KeyVaultService;
  claudexor?: ClaudexorManager;
}): FactoryCredentialPoolAdapter {
  const { keyVault, claudexor } = options;
  const requireVault = (): KeyVaultService => {
    if (!keyVault) throw new PostboxError('UNSUPPORTED_CAPABILITY', 'key vault is not configured');
    return keyVault;
  };
  const requireClaudexor = (): ClaudexorManager => {
    if (!claudexor)
      throw new PostboxError('UNSUPPORTED_CAPABILITY', 'claudexor account pool is not configured');
    return claudexor;
  };
  return {
    keys: () => (keyVault ? keyVault.list().map(toFactoryKeyStatus) : []),
    accounts: () => (claudexor ? claudexor.listAccounts().map(toFactoryAccountStatus) : []),
    setKeyStatus: (keyId, status) => toFactoryKeyStatus(requireVault().setStatus(keyId, status)),
    revokeKey: (keyId) => {
      const vault = requireVault();
      const existing = vault.getMetadata(keyId);
      vault.revoke(keyId);
      return {
        ...toFactoryKeyStatus(existing),
        status: 'revoked',
        cooldownUntil: null,
      };
    },
    setAccountEnabled: async (accountId, enabled) =>
      toFactoryAccountStatus(await requireClaudexor().setAccountEnabled(accountId, enabled)),
  };
}

/**
 * Spec 055 central credential plane, injected by the composition root. Every
 * member is optional so existing `buildApp(services)` callers are unchanged;
 * the routes mount only under the `shared` listener profile.
 */
export interface CredentialPlaneOptions {
  /** Enables `POST /v1/llm/:provider/...` and the API key vault routes. */
  keyVault?: KeyVaultService;
  /** Enables the managed OAuth account and login job routes. */
  claudexor?: ClaudexorManager;
  /** Injected 054 boundary: Portal session + CSRF. Required for any portal route. */
  sessionGuard?: PortalSessionGuard;
  /** Runner bearer boundary for the gateway; defaults to the shared credential registry. */
  authenticateRunner?: RunnerTokenAuthenticator;
}

export interface BuildAppOptions {
  forceCloseConnections?: true;
  /** Factory Web Portal identity service (Spec 054); built from the private `portal` block when omitted. */
  portalAuth?: PortalAuthService;
  /** Public coordinator origin; the portal binds its OAuth redirect and browser Origin checks to it. */
  coordinatorUrl?: string;
  /** Spec 055 central credential plane (key vault, LLM gateway, Claudexor OAuth manager). */
  credentialPlane?: CredentialPlaneOptions;
  /**
   * Factory operator console (057, shared profile only): a built service, or its options
   * (credential pool adapter, reconciler trigger) so hosts need not touch the container.
   */
  factoryOperator?: FactoryOperatorService | FactoryOperatorServiceOptions;
}

/**
 * Inputs of the configured credential plane, as the shared coordinator's
 * composition root holds them (055 FR-002, FR-003).
 */
export interface ConfiguredCredentialPlane {
  /** The coordinator's SQLite connection: the same one its store writes to. */
  database: Database.Database;
  /** The 0600 32-byte master key `postbox coordinator init` wrote; a missing key is an error. */
  vaultKeyPath: string;
  /** Parsed `coordinator.json`; its optional `llmUpstreams` block overrides upstream base URLs. */
  coordinatorConfig?: unknown;
  /** Injected 054 boundary; without it the Portal routes stay unmounted. */
  sessionGuard?: PortalSessionGuard;
  claudexor?: ClaudexorManager;
  authenticateRunner?: RunnerTokenAuthenticator;
  /** Permit plain-HTTP loopback upstreams. Tests only. */
  allowLoopbackHttp?: boolean;
}

/**
 * The `llmUpstreams` block of `coordinator.json`: `{ glm, kimi, anthropic, openai }`
 * base URLs, each SSRF-hardened by the vault when used. Absent means the presets.
 */
export function vaultUpstreamOverridesFrom(
  coordinatorConfig: unknown,
): VaultUpstreamOverrides | undefined {
  if (typeof coordinatorConfig !== 'object' || coordinatorConfig === null) return undefined;
  const block = (coordinatorConfig as Record<string, unknown>).llmUpstreams;
  if (block === undefined) return undefined;
  if (!conforms(vaultUpstreamOverridesSchema, block))
    throw new PostboxError(
      'BAD_REQUEST',
      'coordinator.json llmUpstreams must map glm, kimi, anthropic, or openai to http(s) base URLs',
    );
  return block as VaultUpstreamOverrides;
}

/**
 * The opt-in production credential plane: a persistent `KeyVaultService` on the
 * coordinator's own SQLite connection, so keys, cooldowns and usage survive a
 * restart, with upstream overrides from `coordinator.json`. The composition
 * root passes the result to `buildApp(services, { credentialPlane })`; a bare
 * `buildApp(services)` stays exactly as before (no routes, no vault).
 */
export function configuredCredentialPlane(
  config: ConfiguredCredentialPlane,
): CredentialPlaneOptions {
  const upstreamOverrides = vaultUpstreamOverridesFrom(config.coordinatorConfig);
  return {
    keyVault: new KeyVaultService({
      vaultKeyPath: config.vaultKeyPath,
      database: config.database,
      ...(upstreamOverrides === undefined ? {} : { upstreamOverrides }),
      ...(config.allowLoopbackHttp === undefined
        ? {}
        : { allowLoopbackHttp: config.allowLoopbackHttp }),
    }),
    ...(config.sessionGuard === undefined ? {} : { sessionGuard: config.sessionGuard }),
    ...(config.claudexor === undefined ? {} : { claudexor: config.claudexor }),
    ...(config.authenticateRunner === undefined
      ? {}
      : { authenticateRunner: config.authenticateRunner }),
  };
}

export function buildApp(services: Services, options: BuildAppOptions = {}): FastifyInstance {
  // Portal, credential plane, and factory operator options are wiring, not Fastify options.
  const {
    portalAuth: providedPortalAuth,
    coordinatorUrl,
    credentialPlane,
    factoryOperator,
    ...serverOptions
  } = options;
  // Fastify's own request logging is disabled; lifecycle logging is done
  // explicitly via the structured `logger` (Principle V), keeping the instance
  // type free of a specialized logger provider.
  const app = Fastify({
    logger: false,
    routerOptions: { maxParamLength: 200 },
    ...serverOptions,
  });

  app.decorateRequest('correlationId', '');
  app.addHook('onRequest', (request, _reply, done) => {
    const header = request.headers['x-correlation-id'];
    request.correlationId =
      services.config.listenerProfile === 'shared'
        ? (sharedCorrelationId(header) ?? newCorrelationId())
        : typeof header === 'string' && header
          ? header
          : newCorrelationId();
    done();
  });

  app.setErrorHandler(
    (error: Error & { validation?: unknown; statusCode?: number }, request, reply) => {
      if (services.config.listenerProfile !== 'shared' && protectedHttp(services, request)) {
        const body = inputError(error, request.routeOptions.url?.endsWith('/:id/plan'));
        void reply.status(httpStatusForCode[body.code]).send(body);
        return;
      }
      if (error instanceof PostboxError) {
        void reply.status(httpStatusForCode[error.code]).send({
          code: error.code,
          message: error.message,
          correlationId: request.correlationId,
        });
        return;
      }
      // Fastify schema validation failure → structured INVALID_BODY (never bare 400).
      if (error.validation) {
        void reply.status(400).send({
          code: services.config.listenerProfile === 'shared' ? 'BAD_REQUEST' : 'INVALID_BODY',
          message: services.config.listenerProfile === 'shared' ? 'invalid request' : error.message,
          correlationId: request.correlationId,
        });
        return;
      }
      // A Fastify error carrying a 4xx status is a client error (bad body, empty
      // JSON, unsupported media type) — surface it as such instead of masking it
      // as a 500 that reads like an engine crash.
      if (
        typeof error.statusCode === 'number' &&
        error.statusCode >= 400 &&
        error.statusCode < 500
      ) {
        void reply.status(error.statusCode).send({
          code: services.config.listenerProfile === 'shared' ? 'BAD_REQUEST' : 'INVALID_BODY',
          message: services.config.listenerProfile === 'shared' ? 'invalid request' : error.message,
          correlationId: request.correlationId,
        });
        return;
      }
      logger.error({ err: error, correlationId: request.correlationId }, 'unhandled error');
      void reply.status(500).send({
        code: 'INTERNAL',
        message: 'internal error',
        correlationId: request.correlationId,
      });
    },
  );

  if (services.config.listenerProfile === 'shared') {
    app.addHook('onReady', async () => {
      services.shared?.webhooks.start();
    });
    app.addHook('onClose', async () => {
      await services.shared?.webhooks.stop();
    });
    registerSharedRoutes(app, services);
    const { keyVault, claudexor, sessionGuard, authenticateRunner } = credentialPlane ?? {};
    const effectiveFactoryOperator =
      factoryOperator instanceof FactoryOperatorService
        ? factoryOperator
        : keyVault || claudexor
          ? {
              ...factoryOperator,
              credentialPool:
                factoryOperator?.credentialPool ??
                factoryCredentialPoolAdapter({ keyVault, claudexor }),
            }
          : factoryOperator;
    const factoryService =
      effectiveFactoryOperator instanceof FactoryOperatorService
        ? effectiveFactoryOperator
        : new FactoryOperatorService(services, effectiveFactoryOperator);
    registerFactoryOperatorRoutes(app, services, factoryService);
    registerMissionControlRoutes(app, services, '/v1');
    // Factory Web Portal (Spec 054 FR-004/FR-005): shared profile only, never under `legacy`.
    const portal = services.config.shared
      ? getSharedPortalConfig(services.config.shared)
      : undefined;
    const origin = coordinatorUrl ?? process.env.POSTBOX_POOL_COORDINATOR_URL;
    if (!providedPortalAuth && portal && !origin)
      throw new Error(
        'factory portal is configured but the coordinator origin is unknown; set POSTBOX_POOL_COORDINATOR_URL',
      );
    const portalAuth =
      providedPortalAuth ??
      (portal && services.config.shared && origin
        ? new PortalAuthService({
            store: services.store,
            shared: services.config.shared,
            coordinatorUrl: origin,
          })
        : undefined);
    registerFactoryPortalRoutes(app, { portalAuth, coordinatorUrl: origin });
    registerPortalFactoryRoutes(app, services, factoryService, portalAuth);
    registerMissionControlWebRoutes(
      app,
      services,
      portalAuth ? createPortalSessionGuard(portalAuth) : undefined,
      { portalEnabled: true },
    );
    // Central credential plane (055): the rotating LLM gateway and the Portal
    // credential routes live only on the shared coordinator profile.
    const effectiveSessionGuard =
      sessionGuard ?? (portalAuth ? portalAuthSessionGuard(portalAuth) : undefined);
    if (keyVault)
      registerLlmGatewayRoutes(app, services, {
        keyVault,
        ...(authenticateRunner ? { authenticator: authenticateRunner } : {}),
      });
    if (effectiveSessionGuard && (keyVault || claudexor))
      registerCredentialPortalRoutes(app, {
        sessionGuard: effectiveSessionGuard,
        ...(keyVault ? { keyVault } : {}),
        ...(claudexor ? { claudexor } : {}),
      });
    app.setNotFoundHandler((request, reply) =>
      reply.status(404).send({
        code: 'NOT_FOUND',
        message: 'route not found',
        correlationId: request.correlationId,
      }),
    );
    return app;
  }

  registerMissionControlWebRoutes(app, services);
  app.register(
    async (v1) => {
      registerActorRoutes(v1, services);
      registerMessagingRoutes(v1, services);
      registerCoordinationRoutes(v1, services);
      registerCrewRoutes(v1, services);
      registerPreflightRoutes(v1, services);
      registerMissionControlRoutes(v1, services);
      registerConsultationRoutes(v1, services);
      registerModelsRoutes(v1, services);
      registerTopicRoutes(v1, services);
      registerRequestReplyRoutes(v1, services);
      registerStorageRoutes(v1, services);
    },
    { prefix: '/v1' },
  );

  return app;
}
