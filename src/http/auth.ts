import { assertLegacyAccess, isSharedTenant } from '../services/shared-access';
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { PostboxError } from '../domain/errors';
import { DEFAULT_TENANT, type Caller } from '../domain/types';
import type { Services } from '../services/container';

/** Hash a raw credential token for storage/lookup (never store the raw token). */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface AuthContext {
  tenantId: string;
  actorId: string | null;
  /** Trusted transport context only. Tool inputs cannot populate this field. */
  supervisorProof?: string;
  memberProof?: string;
  /** Dedicated bearer context; never a legacy actor/tenant override. */
  sharedBearer?: string;
}

/**
 * Resolve the authenticated context. In `local` mode the default tenant is used
 * and the acting actor comes from the `x-postbox-actor` header (optional). In
 * `multi` mode a Bearer credential is required and determines tenant+actor
 * (FR-031): missing/invalid credentials are rejected before any side effect.
 */
export function resolveAuth(services: Services, request: FastifyRequest): AuthContext {
  if (services.config.authMode === 'local') {
    const header = request.headers['x-postbox-actor'];
    const actorId = typeof header === 'string' && header.length > 0 ? header : null;
    assertLegacyAccess(services.store, DEFAULT_TENANT, actorId ?? undefined);
    return { tenantId: DEFAULT_TENANT, actorId };
  }

  const auth = request.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
    throw new PostboxError('UNAUTHENTICATED', 'missing bearer credential');
  }
  const token = auth.slice('Bearer '.length).trim();
  const credential = services.store.getCredentialByTokenHash(hashToken(token));
  if (!credential || credential.revokedAt !== null) {
    throw new PostboxError('UNAUTHENTICATED', 'invalid credential');
  }
  assertLegacyAccess(services.store, credential.tenantId, credential.actorId);
  return { tenantId: credential.tenantId, actorId: credential.actorId };
}

/** Require an acting actor (for actor-scoped operations like send/fetch/ack). */
export function requireCaller(ctx: AuthContext): Caller {
  if (isSharedTenant(ctx.tenantId))
    throw new PostboxError('FORBIDDEN', 'shared resources require dedicated authorization');
  if (ctx.actorId === null) {
    throw new PostboxError('UNAUTHENTICATED', 'an acting actor is required');
  }
  return { tenantId: ctx.tenantId, actorId: ctx.actorId };
}

/** Read the private header only at supervision entrypoints. Never log the header. */
export function resolveSupervisorAuth(services: Services, request: FastifyRequest): AuthContext {
  const context = resolveAuth(services, request);
  const proof = request.headers['x-postbox-supervisor-proof'];
  if (Array.isArray(proof))
    throw new PostboxError('FORBIDDEN', 'invalid embedded supervisor origin');
  return { ...context, supervisorProof: proof };
}
