import { Value } from '@sinclair/typebox/value';
import { sharedDefinition } from '../contracts/shared';
import type {
  SharedConfiguration,
  SharedDesignAuthorization,
  SharedScopeRecord,
} from '../domain/shared';
import type { Store } from '../store/store';
import { hasSharedDesignScopeAuthority } from './shared-authorization';

/** Resolve the current accepted design; durable grants only extend its scope binding. */
export function resolveSharedDesignAuthorization(
  store: Store,
  tenantId: string,
  config: SharedConfiguration,
  scope: SharedScopeRecord,
  runId: string,
  selector = scope.acceptedDesignReceiptId,
): SharedDesignAuthorization | undefined {
  const entry = config.acceptedDesigns?.find((candidate) => candidate.receiptId === selector);
  if (
    !entry ||
    !Value.Check(sharedDefinition('AcceptedDesignEntry'), entry) ||
    !entry.enabled ||
    selector !== scope.acceptedDesignReceiptId ||
    !hasSharedDesignScopeAuthority(store, tenantId, scope, entry) ||
    entry.receipt.id !== selector ||
    entry.receipt.decision !== 'SHIP' ||
    entry.receipt.authorMemberId === entry.receipt.reviewerMemberId ||
    !entry.receipt.validatedByOperatorId ||
    !Number.isSafeInteger(entry.registryRevision) ||
    entry.registryRevision < 0
  )
    return undefined;
  return {
    receiptId: selector,
    manifestDigest: entry.receipt.manifestDigest,
    registryRevision: entry.registryRevision,
    scopeId: scope.scopeId,
    runId,
    designRunId: entry.receipt.runId,
    designTaskId: entry.receipt.taskId,
    designTaskAttempt: entry.receipt.attempt,
    reviewerMemberId: entry.receipt.reviewerMemberId,
    decision: 'SHIP',
  };
}
