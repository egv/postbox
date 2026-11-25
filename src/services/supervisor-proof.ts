import type { NativeOperation } from '../domain/crew-input';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { type SupervisorOrigin } from '../domain/supervision';
import { DEFAULT_TENANT, type Caller } from '../domain/types';
import type { Store } from '../store/store';

export type NativeSupervisorContext = { threadId: string; projectId: string; signal: AbortSignal };
export type IssueSupervisorProof = (context: NativeSupervisorContext) => string;
export interface SupervisorBridge {
  verify(caller: Caller, proof: string, operation?: NativeOperation): SupervisorOrigin;
  wake(threadId: string, text: string, signal?: AbortSignal): Promise<void>;
}

export function supervisorForbidden(): PostboxError {
  return new PostboxError('FORBIDDEN', 'a current embedded supervisor origin is required');
}

export function isSupervisorOperator(store: Store, origin: SupervisorOrigin): boolean {
  return (
    !store.getCrewMember(origin.tenantId, origin.actorId) &&
    !store.getCrewMemberByThreadId(origin.tenantId, origin.threadId)
  );
}

const lifetimeMs = 60_000;
const nativeId = /^[a-zA-Z0-9_.:-]{1,200}$/;

/** A per-engine secret. The verifier and host-native issuer are distinct capabilities. */
export function createSupervisorProofAuthority(store: Store, clock: Clock) {
  const secret = randomBytes(32);
  const sign = (body: string) => createHmac('sha256', secret).update(body).digest();
  let closed = false;
  const issue: IssueSupervisorProof = ({ threadId, projectId, signal }) => {
    if (
      closed ||
      !signal ||
      signal.aborted ||
      !nativeId.test(threadId) ||
      !nativeId.test(projectId)
    )
      throw supervisorForbidden();
    const origin: SupervisorOrigin = {
      tenantId: DEFAULT_TENANT,
      actorId: `postbox-supervisor:${threadId}`,
      threadId,
      projectId,
    };
    if (!isSupervisorOperator(store, origin)) throw supervisorForbidden();
    const body = Buffer.from(
      JSON.stringify({ origin, expires: clock.now().getTime() + lifetimeMs }),
    ).toString('base64url');
    return `${body}.${sign(body).toString('base64url')}`;
  };
  const verify: SupervisorBridge['verify'] = (caller, proof) => {
    if (
      closed ||
      typeof proof !== 'string' ||
      !/^[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{43}$/.test(proof)
    )
      throw supervisorForbidden();
    const [body, signature] = proof.split('.') as [string, string];
    const supplied = Buffer.from(signature, 'base64url');
    if (
      supplied.length !== 32 ||
      supplied.toString('base64url') !== signature ||
      !timingSafeEqual(sign(body), supplied)
    )
      throw supervisorForbidden();
    const { origin, expires } = JSON.parse(Buffer.from(body, 'base64url').toString()) as {
      origin: SupervisorOrigin;
      expires: number;
    };
    if (
      expires <= clock.now().getTime() ||
      origin.tenantId !== DEFAULT_TENANT ||
      caller.tenantId !== origin.tenantId ||
      caller.actorId !== origin.actorId ||
      !isSupervisorOperator(store, origin)
    )
      throw supervisorForbidden();
    return origin;
  };
  return {
    issue,
    verify,
    close: () => {
      closed = true;
    },
  };
}
