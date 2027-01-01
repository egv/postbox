import { parseSharedInput } from '../../contracts/shared';
import type { Clock } from '../../domain/clock';
import { PostboxError } from '../../domain/errors';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedEnvelope,
  SharedGrantInput,
  SharedGrantRecord,
  SharedScopeInput,
  SharedScopeRecord,
} from '../../domain/shared';
import type { Store } from '../../store/store';
import { resolveFactoryOperator } from '../factory-operator-context';
import { hasSharedScopeAuthority } from '../shared-authorization';
import { resolveSharedDesignAuthorization } from '../shared-design-authorization';
import type { SharedReconciler } from '../shared-reconcile';
import type { ResolvedCrossCrewCoordination, SharedIssueGate } from './shared-context';
import { validateScopeVerificationPolicy } from './shared-placement';

export type SharedOperatorScopeSettings = Partial<
  Pick<
    SharedScopeInput,
    | 'eligibleLabel'
    | 'requiredChecks'
    | 'maxConcurrent'
    | 'enabled'
    | 'qaStage'
    | 'baseBranch'
    | 'coordinationMode'
    | 'pactTimeoutSeconds'
  >
>;
export interface SharedOperatorScopeRequest {
  scopeId: string;
  requestId: string;
  correlationId: string;
}
export interface SharedOperatorScopePreparation {
  scope: SharedScopeInput;
  automationCredentialId: string;
  /** Recheck server-derived coordinator defaults after GitHub I/O, inside the commit. */
  revalidate?: () => void;
}

export interface SharedOperatorScopeHost {
  readonly tenantId: string;
  readonly store: Store;
  readonly clock: Clock;
  readonly config: SharedConfiguration;
  readonly webhooks: SharedReconciler;
  authorizeScope(
    credential: SharedCredential,
    input: SharedScopeInput & SharedIssueGate,
  ): ResolvedCrossCrewCoordination;
  replayed<T>(
    credential: SharedCredential,
    operation: string,
    input: SharedOperatorScopeRequest,
  ): { found: true; response: T } | { found: false };
  replay<T>(
    credential: SharedCredential,
    operation: string,
    input: SharedOperatorScopeRequest,
    run: () => T,
  ): T;
}

function reject(condition: boolean, message = 'shared authorization denied'): void {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
}

function sharedFields<T extends SharedEnvelope>(
  input: T,
): Omit<T, 'contractVersion' | 'requestId' | 'correlationId' | 'expectedRevision'> {
  const fields = { ...input } as Record<string, unknown>;
  for (const key of ['contractVersion', 'requestId', 'correlationId', 'expectedRevision'])
    Reflect.deleteProperty(fields, key);
  return fields as Omit<T, 'contractVersion' | 'requestId' | 'correlationId' | 'expectedRevision'>;
}

/** Server-only callback seam for registry operators and authenticated portal contexts. */
function authenticateOperator(
  host: SharedOperatorScopeHost,
  authenticate: () => SharedCredential,
): SharedCredential {
  const current = resolveFactoryOperator(authenticate, host.config, host.clock.now());
  reject(current.poolId === null, 'factory operator authority required');
  return current;
}

function operatorScope(
  host: SharedOperatorScopeHost,
  credential: SharedCredential,
  scopeId: string,
): SharedScopeRecord {
  const scope = host.store.getSharedScope(host.tenantId, scopeId);
  if (!scope) throw new PostboxError('NOT_FOUND', 'scope not found');
  reject(
    hasSharedScopeAuthority(host.store, host.tenantId, credential, scope),
    'current repository authority required',
  );
  return scope;
}

async function verifyOperatorRepository(
  host: SharedOperatorScopeHost,
  input: SharedScopeInput,
): Promise<void> {
  let verified;
  try {
    verified = await host.config.verifyRepository({
      installationId: input.installationId,
      repositoryId: input.repositoryId,
      owner: input.owner,
      repository: input.repository,
    });
  } catch (error) {
    if (error instanceof PostboxError) throw error;
    throw new PostboxError('EXTERNAL_UNAVAILABLE', 'repository identity verification unavailable');
  }
  reject(
    verified.installationId === input.installationId &&
      verified.repositoryId === input.repositoryId &&
      verified.owner === input.owner &&
      verified.repository === input.repository,
    'repository identity mismatch',
  );
}

/** All scope mutation paths share policy validation, revision checks and record preservation. */
export function writeSharedScope(
  host: SharedOperatorScopeHost,
  input: SharedScopeInput & SharedIssueGate,
  {
    coordinationMode,
    pactTimeoutSeconds,
  }: Pick<ResolvedCrossCrewCoordination, 'coordinationMode' | 'pactTimeoutSeconds'>,
  requestActivation = false,
): SharedScopeRecord & SharedIssueGate {
  const existing = host.store.getSharedScope(host.tenantId, input.scopeId);
  if ((existing?.revision ?? 0) !== input.expectedRevision)
    throw new PostboxError('STALE_REVISION', 'scope revision changed');
  const fields = sharedFields(input);
  const validatedPolicy =
    fields.verificationPolicy === undefined
      ? undefined
      : validateScopeVerificationPolicy(fields.verificationPolicy);
  const now = host.clock.now().toISOString();
  const record: SharedScopeRecord & SharedIssueGate = {
    ...fields,
    coordinationMode,
    pactTimeoutSeconds,
    ...(validatedPolicy === undefined
      ? {}
      : { verificationPolicy: structuredClone(validatedPolicy) }),
    ...(existing?.mailboxes ? { mailboxes: existing.mailboxes } : {}),
    ...(existing?.environmentRepairs
      ? { environmentRepairs: structuredClone(existing.environmentRepairs) }
      : {}),
    tenantId: host.tenantId,
    revision: (existing?.revision ?? 0) + 1,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  host.store.putSharedScope(record);
  if (!host.store.getTenant(host.tenantId))
    host.store.insertTenant({ id: host.tenantId, name: host.tenantId, createdAt: now });
  if (requestActivation && record.enabled && !existing?.enabled)
    host.store.afterCommit(() => host.webhooks.request(record.integrationId));
  return record;
}

export function putSharedScope(
  host: SharedOperatorScopeHost,
  credential: SharedCredential,
  input: SharedScopeInput & SharedIssueGate,
  preserveStoredFields = false,
) {
  const { coordinationMode, pactTimeoutSeconds } = host.authorizeScope(credential, input);
  return host.replay(credential, 'scope_put', input, () => {
    let writeInput = input;
    if (preserveStoredFields) {
      const stored = host.store.getSharedScope(host.tenantId, input.scopeId);
      if (stored) {
        const fields = { ...stored };
        for (const key of [
          'tenantId',
          'revision',
          'createdAt',
          'updatedAt',
          'mailboxes',
          'environmentRepairs',
        ])
          Reflect.deleteProperty(fields, key);
        writeInput = parseSharedInput('scope_put', { ...fields, ...input }) as SharedScopeInput &
          SharedIssueGate;
      }
    }
    const record = writeSharedScope(
      host,
      writeInput,
      { coordinationMode, pactTimeoutSeconds },
      preserveStoredFields,
    );
    const {
      scopeId,
      revision,
      enabled,
      installationId,
      repositoryId,
      allowedPoolIds,
      requiredChecks,
      plannerPoolIds,
      maxConcurrent,
      acceptedDesignReceiptId,
      qaStage,
      reviewIndependence,
      baseBranch,
      strictIssueSections,
      evidenceOnlyPolicy,
      verificationPolicy,
    } = record;
    return {
      scopeId,
      revision,
      enabled,
      installationId,
      repositoryId,
      allowedPoolIds,
      requiredChecks,
      plannerPoolIds,
      maxConcurrent,
      acceptedDesignReceiptId,
      coordinationMode,
      pactTimeoutSeconds,
      ...(qaStage === undefined ? {} : { qaStage }),
      ...(reviewIndependence === undefined ? {} : { reviewIndependence }),
      ...(baseBranch === undefined ? {} : { baseBranch }),
      ...(strictIssueSections === undefined ? {} : { strictIssueSections }),
      ...(evidenceOnlyPolicy === undefined
        ? {}
        : { evidenceOnlyPolicy: structuredClone(evidenceOnlyPolicy) }),
      ...(verificationPolicy === undefined
        ? {}
        : { verificationPolicy: structuredClone(verificationPolicy) }),
    };
  });
}

/** Commit verified scope, durable operator/automation/design authorization and replay together. */
export async function onboardSharedOperatorScope<T extends SharedOperatorScopeRequest>(
  host: SharedOperatorScopeHost,
  authenticate: () => SharedCredential,
  original: T,
  prepare: () => Promise<SharedOperatorScopePreparation>,
): Promise<SharedScopeRecord> {
  const credential = authenticateOperator(host, authenticate);
  const identity = { id: credential.id, userId: credential.userId, poolId: credential.poolId };
  const request = structuredClone(original);
  const operation = 'factory_repository_onboard';
  const previous = host.replayed<SharedScopeRecord>(credential, operation, request);
  if (previous.found) {
    operatorScope(host, credential, request.scopeId);
    return previous.response;
  }
  const prepared = await prepare();
  const preparedOperator = authenticateOperator(host, authenticate);
  reject(
    preparedOperator.id === identity.id &&
      preparedOperator.userId === identity.userId &&
      preparedOperator.poolId === identity.poolId,
    'operator identity changed during repository preparation',
  );
  const input = parseSharedInput('scope_put', structuredClone(prepared.scope)) as SharedScopeInput;
  reject(
    input.scopeId === request.scopeId && input.expectedRevision === 0,
    'onboarding requires a new scope binding',
  );
  await verifyOperatorRepository(host, input);
  return host.store.transaction(() => {
    const current = authenticateOperator(host, authenticate);
    reject(
      current.id === identity.id &&
        current.userId === identity.userId &&
        current.poolId === identity.poolId,
      'operator identity changed during repository verification',
    );
    const replay = host.replayed<SharedScopeRecord>(current, operation, request);
    if (replay.found) {
      operatorScope(host, current, request.scopeId);
      return replay.response;
    }
    return host.replay(current, operation, request, () => {
      prepared.revalidate?.();
      const automation = host.config.credentials.find(
        (entry) => entry.id === prepared.automationCredentialId,
      );
      reject(
        automation !== undefined &&
          automation.audience === 'shared-v1' &&
          automation.poolId === null &&
          automation.revokedAt === null &&
          Number.isFinite(Date.parse(automation.expiresAt)) &&
          Date.parse(automation.expiresAt) > host.clock.now().getTime() &&
          automation.permissions.includes('reconcile'),
        'current coordinator automation authority required',
      );
      if (host.store.getSharedScope(host.tenantId, input.scopeId))
        throw new PostboxError('STALE_REVISION', 'scope revision changed');
      const timestamp = host.clock.now().toISOString();
      host.store.putSharedScopeAuthorization({
        tenantId: host.tenantId,
        scopeId: input.scopeId,
        installationId: input.installationId,
        repositoryId: input.repositoryId,
        operatorUserId: current.userId,
        automationCredentialId: automation!.id,
        acceptedDesignReceiptId: input.acceptedDesignReceiptId,
        requestId: request.requestId,
        correlationId: request.correlationId,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      const coordination = host.authorizeScope(current, input);
      const candidate = {
        ...input,
        tenantId: host.tenantId,
        revision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      reject(
        resolveSharedDesignAuthorization(host.store, host.tenantId, host.config, candidate, '') !==
          undefined,
        'current accepted design authority required',
      );
      return writeSharedScope(host, input, coordination, true);
    });
  });
}

export function putSharedGrant(
  host: SharedOperatorScopeHost,
  credential: SharedCredential,
  input: SharedGrantInput,
  previous: SharedGrantRecord | undefined,
) {
  return host.replay(credential, 'grant_put', input, () => {
    if ((previous?.revision ?? 0) !== input.expectedRevision)
      throw new PostboxError('STALE_REVISION', 'grant revision changed');
    const now = host.clock.now().toISOString();
    const record: SharedGrantRecord = {
      ...sharedFields(input),
      tenantId: host.tenantId,
      ownerUserId: credential.userId,
      revision: (previous?.revision ?? 0) + 1,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    host.store.putSharedGrant(record);
    return {
      scopeId: record.scopeId,
      poolId: record.poolId,
      ownerUserId: record.ownerUserId,
      revision: record.revision,
      enabled: record.enabled,
      roles: record.roles,
      capabilities: record.capabilities,
      workspaceIds: record.workspaces.map((w) => w.id),
      maxConcurrent: record.maxConcurrent,
      ...(record.verificationGrant ? { verificationGrant: record.verificationGrant } : {}),
    };
  });
}

/** Merge requested editable settings; the stored scope supplies every hidden policy. */
export async function updateSharedOperatorScopeSettings(
  host: SharedOperatorScopeHost,
  authenticate: () => SharedCredential,
  original: SharedOperatorScopeRequest & {
    expectedRevision: number;
    settings: SharedOperatorScopeSettings;
  },
): Promise<SharedScopeRecord> {
  const credential = authenticateOperator(host, authenticate);
  const identity = { id: credential.id, userId: credential.userId, poolId: credential.poolId };
  const request = structuredClone(original);
  const fields = new Set([
    'eligibleLabel',
    'requiredChecks',
    'maxConcurrent',
    'enabled',
    'qaStage',
    'baseBranch',
    'coordinationMode',
    'pactTimeoutSeconds',
  ]);
  if (
    !request.settings ||
    typeof request.settings !== 'object' ||
    Array.isArray(request.settings) ||
    Object.keys(request.settings).some((key) => !fields.has(key))
  )
    throw new PostboxError('BAD_REQUEST', 'unsupported editable scope setting');
  const scope = operatorScope(host, credential, request.scopeId);
  const operation = 'factory_scope_settings_update';
  const previous = host.replayed<SharedScopeRecord>(credential, operation, request);
  if (previous.found) return previous.response;
  const merge = (stored: SharedScopeRecord): SharedScopeInput => {
    const settings = { ...stored } as Record<string, unknown>;
    for (const key of [
      'tenantId',
      'revision',
      'createdAt',
      'updatedAt',
      'mailboxes',
      'environmentRepairs',
    ])
      delete settings[key];
    return parseSharedInput('scope_put', {
      ...settings,
      ...request.settings,
      contractVersion: '1.0',
      scopeId: request.scopeId,
      requestId: request.requestId,
      correlationId: request.correlationId,
      expectedRevision: request.expectedRevision,
    }) as SharedScopeInput;
  };
  const input = merge(scope);
  host.authorizeScope(credential, input);
  if (scope.revision !== input.expectedRevision)
    throw new PostboxError('STALE_REVISION', 'scope revision changed');
  await verifyOperatorRepository(host, input);
  return host.store.transaction(() => {
    const current = authenticateOperator(host, authenticate);
    reject(
      current.id === identity.id &&
        current.userId === identity.userId &&
        current.poolId === identity.poolId,
      'operator identity changed during repository verification',
    );
    const stored = operatorScope(host, current, request.scopeId);
    return host.replay(current, operation, request, () => {
      const merged = merge(stored);
      const coordination = host.authorizeScope(current, merged);
      return writeSharedScope(host, merged, coordination, true);
    });
  });
}
