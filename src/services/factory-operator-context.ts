import { PostboxError } from '../domain/errors';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedRepositoryIdentity,
} from '../domain/shared';

/** Authority attached only to credentials produced by a server-owned resolver. */
const contexts = new WeakMap<SharedCredential, (identity: SharedRepositoryIdentity) => boolean>();

/**
 * Build a server-only operator resolver after authenticating the portal session.
 * The supplied resolver must recheck current session authority on every invocation.
 * Neither serialized credentials nor caller-provided fields can carry this brand.
 */
export function createFactoryOperatorContext(
  resolve: () => SharedCredential,
  allowsRepository: (identity: SharedRepositoryIdentity) => boolean,
): () => SharedCredential {
  return () => {
    const credential = structuredClone(resolve());
    contexts.set(credential, allowsRepository);
    return credential;
  };
}

export function isFactoryOperatorContext(credential: SharedCredential): boolean {
  return contexts.has(credential);
}

/** Repository restrictions supplement the shared scope authority checks. */
export function factoryRepositoryAllowed(
  credential: SharedCredential,
  identity: SharedRepositoryIdentity,
): boolean {
  return contexts.get(credential)?.(identity) ?? true;
}

/** Resolve current operator authority without accepting a transport-supplied principal. */
export function resolveFactoryOperator(
  authenticate: () => SharedCredential,
  shared: SharedConfiguration,
  now: Date,
): SharedCredential {
  const asserted = authenticate();
  const contextual = isFactoryOperatorContext(asserted);
  const current = contextual
    ? asserted
    : shared.credentials.find((entry) => entry.id === asserted.id);
  if (
    !current ||
    current.audience !== 'shared-v1' ||
    current.revokedAt !== null ||
    !Number.isFinite(Date.parse(current.expiresAt)) ||
    Date.parse(current.expiresAt) <= now.getTime()
  )
    throw new PostboxError('UNAUTHENTICATED', 'current operator credential required');
  if (
    !current.permissions.includes('operator') ||
    current.userId !== asserted.userId ||
    current.poolId !== asserted.poolId ||
    (contextual && current.poolId !== null)
  )
    throw new PostboxError('FORBIDDEN', 'current operator authority required');
  return current;
}
