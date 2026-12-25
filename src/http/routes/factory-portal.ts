import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PostboxError } from '../../domain/errors';
import {
  PORTAL_CSRF_HEADER,
  PORTAL_OAUTH_STATE_COOKIE,
  PORTAL_SESSION_COOKIE,
  portalClearOAuthStateCookie,
  portalClearSessionCookie,
  requirePortalMutationSession,
  requirePortalSession,
  validatePortalOriginAndCsrf,
  type PortalAuthenticatedSession,
  type PortalAuthService,
  type PortalDeviceFlowPoll,
} from '../../services/portal-auth';
import { buildMissionControlDocument } from './mission-control-web';
import { applyPortalDocumentHeaders } from './portal-shell';
import { applyPrivateNoStoreHeaders, firstHeaderValue, readCookieToken } from './portal-http';

export {
  requirePortalMutationSession,
  requirePortalSession,
  PORTAL_CSRF_HEADER,
  PORTAL_OAUTH_STATE_COOKIE,
  PORTAL_SESSION_COOKIE,
};

/** Landing view of the Web Portal; OAuth callbacks redirect here (relative, so same-origin). */
export const FACTORY_PORTAL_PATH = '/factory';
export const PORTAL_AUTH_START_PATH = '/v1/portal/auth/start';
export const PORTAL_AUTH_CALLBACK_PATH = '/v1/portal/auth/callback';
export const PORTAL_AUTH_DEVICE_PATH = '/v1/portal/auth/device';
export const PORTAL_AUTH_LOGOUT_PATH = '/v1/portal/auth/logout';
export const PORTAL_ME_PATH = '/v1/portal/me';

/** Mutating portal bodies are tiny JSON documents; keep the parse ceiling equally small. */
const PORTAL_BODY_LIMIT = 4 * 1024;

export interface FactoryPortalRouteOptions {
  /** Absent when the private configuration has no `portal` block: auth routes then answer
   * `UNSUPPORTED_CAPABILITY` while `/factory` still serves its static shell. */
  portalAuth?: PortalAuthService;
  /** Public coordinator origin; overrides the service's origin for browser `Origin` checks. */
  coordinatorUrl?: string;
}

const forbidden = (message: string) => new PostboxError('FORBIDDEN', message);
const badRequest = (message: string) => new PostboxError('BAD_REQUEST', message);
const unauthenticated = (message: string) => new PostboxError('UNAUTHENTICATED', message);
const unconfigured = () =>
  new PostboxError('UNSUPPORTED_CAPABILITY', 'factory portal is not configured');

/**
 * Pure (store-free) mutation gate shared by logout and the Spec 055 guard: `Origin` first (403),
 * then the signed cookie (401), then the per-session CSRF token (403). Nothing here touches the
 * store or credential services, so a forged mutation is rejected before any of them run.
 */
function mutationGate(
  portalAuth: PortalAuthService,
  expectedOrigin: string,
  request: FastifyRequest,
): void {
  const cookie = portalAuth.verifySessionCookie(readCookieToken(request, PORTAL_SESSION_COOKIE));
  validatePortalOriginAndCsrf({
    origin: firstHeaderValue(request.headers.origin),
    csrfToken: firstHeaderValue(request.headers[PORTAL_CSRF_HEADER]),
    expectedOrigin,
    expectedCsrfToken: portalAuth.csrfTokenFor(cookie),
  });
}

/** Spec 055 guard factory: cookie-session auth for the portal's own follow-on routes. */
export interface PortalSessionGuard {
  /** A valid, unexpired, unrevoked session (401 otherwise; 403 when standing was revoked). */
  requireSession(request: FastifyRequest): Promise<PortalAuthenticatedSession>;
  /** `Origin` + CSRF fail closed (403) before the store is touched, then the session is checked. */
  requireMutation(request: FastifyRequest): Promise<PortalAuthenticatedSession>;
}
export function createPortalSessionGuard(portalAuth: PortalAuthService): PortalSessionGuard {
  return {
    requireSession: (request) =>
      requirePortalSession(portalAuth, readCookieToken(request, PORTAL_SESSION_COOKIE)),
    requireMutation: (request) =>
      requirePortalMutationSession(portalAuth, {
        origin: firstHeaderValue(request.headers.origin),
        csrfToken: firstHeaderValue(request.headers[PORTAL_CSRF_HEADER]),
        cookieToken: readCookieToken(request, PORTAL_SESSION_COOKIE),
      }),
  };
}

const StartQuery = Type.Object(
  { format: Type.Optional(Type.Literal('json')) },
  { additionalProperties: false },
);
const CallbackQuery = Type.Object({
  code: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  state: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  error: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  format: Type.Optional(Type.Literal('json')),
});
/** One object rather than a union: Fastify's Ajv runs with `removeAdditional`, which would strip
 * `deviceCode` while trying the `start` branch. The handler enforces the pairing explicitly. */
const DeviceBody = Type.Object(
  {
    action: Type.Union([Type.Literal('start'), Type.Literal('poll')]),
    deviceCode: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  },
  { additionalProperties: false },
);

/** `coordinatorUrl` is operator configuration; only its origin matters and it must parse. */
const originOf = (url: string): string => new URL(url).origin;

/** Mounts `/v1/portal/*` and `/factory` on the coordinator (shared listener profile only). */
export function registerFactoryPortalRoutes(
  app: FastifyInstance,
  options: FactoryPortalRouteOptions = {},
): void {
  const portalAuth = options.portalAuth;
  const requireConfigured = () => {
    if (!portalAuth) throw unconfigured();
    return portalAuth;
  };
  const expectedOrigin = options.coordinatorUrl
    ? originOf(options.coordinatorUrl)
    : portalAuth?.coordinatorOrigin;
  const onRequest = (_request: FastifyRequest, reply: FastifyReply, done: () => void) => {
    applyPrivateNoStoreHeaders(reply, { nosniff: true });
    done();
  };

  /** `Origin` is checked before the body is parsed, so a cross-site caller never reaches JSON parsing. */
  const originChecked = (
    request: FastifyRequest,
    reply: FastifyReply,
    done: (error?: Error) => void,
  ) => {
    applyPrivateNoStoreHeaders(reply, { nosniff: true });
    try {
      if (!portalAuth || !expectedOrigin) throw unconfigured();
      validatePortalOriginAndCsrf({
        origin: firstHeaderValue(request.headers.origin),
        csrfToken: undefined,
        expectedOrigin,
        expectedCsrfToken: undefined,
      });
      done();
    } catch (error) {
      done(error as Error);
    }
  };

  app.get<{ Querystring: Static<typeof StartQuery> }>(
    PORTAL_AUTH_START_PATH,
    { onRequest, schema: { querystring: StartQuery } },
    (request, reply) => {
      const start = requireConfigured().startOAuth();
      void reply.header('Set-Cookie', start.cookie);
      if (request.query.format === 'json')
        return reply.status(200).send({ authorizeUrl: start.authorizeUrl, state: start.state });
      return reply.redirect(start.authorizeUrl, 302);
    },
  );

  app.get<{ Querystring: Static<typeof CallbackQuery> }>(
    PORTAL_AUTH_CALLBACK_PATH,
    { onRequest, schema: { querystring: CallbackQuery } },
    async (request, reply) => {
      const { code, state, error } = request.query;
      // GitHub reports a denied consent screen as `error=access_denied` with no code.
      if (error !== undefined)
        throw error === 'access_denied'
          ? forbidden('GitHub authorization denied')
          : badRequest('GitHub authorization failed');
      if (code === undefined || state === undefined)
        throw badRequest('portal login callback is incomplete');
      const login = await requireConfigured().completeOAuthCallback({
        code,
        state,
        cookieToken: readCookieToken(request, PORTAL_OAUTH_STATE_COOKIE),
      });
      const accept = firstHeaderValue(request.headers.accept) ?? '';
      const wantsJson = request.query.format === 'json' || accept.includes('application/json');
      const { cookie, ...identity } = login;
      void reply.header('Set-Cookie', [cookie, portalClearOAuthStateCookie()]);
      if (wantsJson) return reply.status(200).send(identity);
      return reply.redirect(FACTORY_PORTAL_PATH, 302);
    },
  );

  app.post<{ Body: Static<typeof DeviceBody> }>(
    PORTAL_AUTH_DEVICE_PATH,
    {
      onRequest: originChecked,
      bodyLimit: PORTAL_BODY_LIMIT,
      schema: { body: DeviceBody },
    },
    async (request, reply) => {
      const auth = requireConfigured();
      if (request.body.action === 'start') {
        const flow = await auth.startDeviceFlow();
        return reply.status(200).send({
          status: 'pending',
          deviceCode: flow.deviceCode,
          userCode: flow.userCode,
          verificationUri: flow.verificationUri,
          ...(flow.verificationUriComplete
            ? { verificationUriComplete: flow.verificationUriComplete }
            : {}),
          expiresIn: flow.expiresIn,
          interval: flow.interval,
          expiresAt: flow.expiresAt,
        });
      }
      if (request.body.deviceCode === undefined)
        throw badRequest('deviceCode is required to poll a device sign-in');
      const poll: PortalDeviceFlowPoll = await auth.pollDeviceFlow(request.body.deviceCode);
      if (poll.status === 'authorized') {
        const { cookie, ...identity } = poll;
        void reply.header('Set-Cookie', cookie);
        return reply.status(200).send(identity);
      }
      return reply.status(200).send({ status: poll.status, interval: poll.interval });
    },
  );

  // Bodyless on purpose: the shell's Sign Out posts with no body, so no body schema is declared
  // (a JSON-object schema would fail validation with 400 before the gate could answer 403). The
  // `Origin` gate runs in `onRequest` before any parsing; CSRF is checked before the store is touched.
  app.post(
    PORTAL_AUTH_LOGOUT_PATH,
    { onRequest: originChecked, bodyLimit: PORTAL_BODY_LIMIT },
    (request, reply) => {
      const auth = requireConfigured();
      const token = readCookieToken(request, PORTAL_SESSION_COOKIE);
      if (token === undefined) throw unauthenticated('portal session required');
      mutationGate(auth, expectedOrigin!, request);
      auth.logout(token);
      void reply.header('Set-Cookie', portalClearSessionCookie());
      return reply.status(200).send({ ok: true });
    },
  );

  app.get(PORTAL_ME_PATH, { onRequest }, async (request, reply) =>
    reply
      .status(200)
      .send(await requireConfigured().me(readCookieToken(request, PORTAL_SESSION_COOKIE))),
  );

  const page = buildMissionControlDocument({
    portalEnabled: true,
    portalAuthentication: Boolean(portalAuth),
  });
  app.get(FACTORY_PORTAL_PATH, { onRequest }, (_request, reply) =>
    applyPortalDocumentHeaders(reply, page).send(page.html),
  );
}
