import { createPublicKey } from 'node:crypto';
import { FormatRegistry, Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import type { CrossCrewDeclarations } from '../domain/cross-crew';
import { PostboxError } from '../domain/errors';
import { isValidCheckId } from '../domain/placement-rules';
import type {
  SharedInputs,
  SharedOperation,
  SharedPactProposal,
  SharedTacticalDecisionInput,
} from '../domain/shared';
import { normalizeTerritory } from '../domain/territory';
import {
  sharedCatalog,
  sharedOperationDefinitions,
  sharedOperations,
  sharedSchemaDefinitions,
} from './shared-schema';
import { validateApprovedProfileManifest } from '../adapters/verification-profiles';
import { compileCheck, conforms } from './validation';

export { sharedCatalog, sharedOperations, sharedSchemaDefinitions };

/** Resolve the reviewed catalog into self-contained schemas for HTTP and MCP. */
function resolveSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(resolveSchema);
  if (!value || typeof value !== 'object') return value;
  const object = value as Record<string, unknown>;
  if (typeof object.$ref === 'string') {
    const name = object.$ref.replace('#/$defs/', '');
    const definition = sharedSchemaDefinitions[name];
    if (!definition) throw new Error('unknown shared contract reference');
    return resolveSchema(definition);
  }
  return Object.fromEntries(
    Object.entries(object).map(([key, item]) => [key, resolveSchema(item)]),
  );
}
FormatRegistry.Set('uri', (value) => {
  try {
    return Boolean(new URL(value).protocol);
  } catch {
    return false;
  }
});
FormatRegistry.Set(
  'date-time',
  (value) => /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)),
);

/** Preserve reviewed conditionals as boolean schema intersections, including
 * cross-kind forbidden fields. All exported tool inputs remain object schemas. */
function toTypeBox(value: unknown, inherited: Record<string, unknown> = {}): TSchema {
  const schema = value as Record<string, unknown>;
  // Nested conditionals may narrow one property while requiring another. Keep
  // the enclosing field schemas so those required-only fragments remain typed.
  const properties = {
    ...((inherited.properties ?? {}) as Record<string, unknown>),
    ...((schema.properties ?? {}) as Record<string, unknown>),
  };
  const context = { type: 'object', properties };
  const type = schema.type ?? (schema.properties || schema.required ? 'object' : inherited.type);
  let base: TSchema = Type.Unknown();
  if (schema.const !== undefined) base = Type.Literal(schema.const as string);
  else if (Array.isArray(schema.enum))
    base = Type.Union(schema.enum.map((item) => Type.Literal(item as string)));
  else if (type === 'object') {
    const required = (schema.required as string[]) ?? [];
    const declared = (schema.properties as Record<string, unknown>) ?? {};
    const keys = new Set([...Object.keys(declared), ...required]);
    const fields = Object.fromEntries(
      [...keys].map((key) => {
        const field = toTypeBox(
          declared[key] ?? {},
          (properties[key] as Record<string, unknown>) ?? {},
        );
        return [key, required.includes(key) ? field : Type.Optional(field)];
      }),
    );
    const objectBounds: Record<string, unknown> = {};
    if (typeof schema.minProperties === 'number') objectBounds.minProperties = schema.minProperties;
    if (typeof schema.maxProperties === 'number') objectBounds.maxProperties = schema.maxProperties;
    if (schema.propertyNames !== undefined)
      objectBounds.propertyNames = toTypeBox(schema.propertyNames, context);
    const patternEntries =
      schema.patternProperties &&
      typeof schema.patternProperties === 'object' &&
      !Array.isArray(schema.patternProperties)
        ? Object.entries(schema.patternProperties as Record<string, unknown>)
        : [];
    if (keys.size === 0 && patternEntries.length === 1 && schema.additionalProperties === false) {
      const [pattern, valueSchema] = patternEntries[0]!;
      base = Type.Record(Type.String({ pattern }), toTypeBox(valueSchema, context), {
        additionalProperties: false,
        ...objectBounds,
      });
    } else {
      const additionalProperties =
        schema.additionalProperties === undefined
          ? true
          : typeof schema.additionalProperties === 'boolean'
            ? schema.additionalProperties
            : toTypeBox(schema.additionalProperties, context);
      base = Type.Object(fields, { additionalProperties, ...objectBounds });
    }
  } else if (type === 'array')
    base = Type.Array(toTypeBox(schema.items ?? inherited.items), {
      ...schema,
      ...(schema.contains ? { contains: toTypeBox(schema.contains) } : {}),
    });
  else if (type === 'integer') base = Type.Integer({ ...inherited, ...schema });
  else if (type === 'number' || schema.minimum !== undefined || schema.maximum !== undefined)
    base = Type.Number({ ...inherited, ...schema });
  else if (type === 'boolean') base = Type.Boolean(schema);
  else if (type === 'string') base = Type.String({ ...inherited, ...schema });
  else if (type === 'null') base = Type.Null();
  const constraints: TSchema[] = [base];
  if (Array.isArray(schema.allOf))
    constraints.push(...schema.allOf.map((child) => toTypeBox(child, context)));
  if (Array.isArray(schema.anyOf))
    constraints.push(Type.Union(schema.anyOf.map((child) => toTypeBox(child, context))));
  if (Array.isArray(schema.oneOf)) {
    const alternatives = schema.oneOf.map((child) => toTypeBox(child, context));
    constraints.push(
      Type.Union(
        alternatives.map((choice, index) =>
          Type.Intersect([
            choice,
            ...alternatives.filter((_, other) => other !== index).map((other) => Type.Not(other)),
          ]),
        ),
      ),
    );
  }
  if (schema.not) constraints.push(Type.Not(toTypeBox(schema.not, context)));
  if (schema.if) {
    const condition = toTypeBox(schema.if, context);
    constraints.push(
      Type.Union([
        Type.Intersect([condition, toTypeBox(schema.then ?? {}, context)]),
        Type.Intersect([Type.Not(condition), toTypeBox(schema.else ?? {}, context)]),
      ]),
    );
  }
  return constraints.length === 1
    ? base
    : Type.Intersect(constraints, type === 'object' ? { type: 'object' } : {});
}
const resolvedDefinitions = new Map<string, TSchema>();
export function sharedDefinition(name: string): TSchema {
  const resolved = resolvedDefinitions.get(name);
  if (resolved) return resolved;
  const definition = sharedSchemaDefinitions[name];
  if (!definition) throw new Error('unknown shared definition');
  const schema = toTypeBox(resolveSchema(definition));
  resolvedDefinitions.set(name, schema);
  return schema;
}
const schemas = Object.fromEntries(
  sharedOperations.map((operation) => [
    operation,
    sharedDefinition(sharedOperationDefinitions[operation]),
  ]),
) as Record<SharedOperation, TSchema>;
export function sharedSchema(operation: SharedOperation): TSchema {
  return schemas[operation];
}
const checks = Object.fromEntries(
  sharedOperations.map((operation) => [operation, compileCheck(schemas[operation])]),
) as Record<SharedOperation, (value: unknown) => boolean>;

function normalizedTerritory<T extends { territory?: string[] }>(input: T): T {
  if (input.territory === undefined) return input;
  try {
    return { ...input, territory: normalizeTerritory(input.territory) };
  } catch {
    throw new PostboxError('BAD_REQUEST', 'invalid territory prefix');
  }
}

function normalizedDeclarations<T extends CrossCrewDeclarations>(input: T): T {
  const normalized = normalizedTerritory(input);
  return input.peerRelations === undefined
    ? normalized
    : { ...normalized, peerRelations: input.peerRelations.map(normalizedTerritory) };
}

function normalizedPactProposal(proposal: SharedPactProposal): SharedPactProposal {
  if (proposal.kind !== 'partition') return proposal;
  return {
    ...proposal,
    terms: {
      ...proposal.terms,
      partitions: proposal.terms.partitions.map(normalizedTerritory),
    },
  };
}

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasValidVerificationPolicyKeys(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return true;
  const policy = (input as Record<string, unknown>).verificationPolicy;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return true;
  const checks = (policy as Record<string, unknown>).checks;
  if (checks === undefined) return true;
  if (!checks || typeof checks !== 'object' || Array.isArray(checks)) return false;
  for (const key of Object.getOwnPropertyNames(checks)) {
    if (UNSAFE_OBJECT_KEYS.has(key) || !isValidCheckId(key)) return false;
  }
  return true;
}

export function parseSharedInput<K extends SharedOperation>(
  operation: K,
  input: unknown,
): SharedInputs[K] {
  if (
    operation === 'outcome' &&
    input &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    'decisions' in input
  ) {
    const { decisions, ...outcome } = input;
    if (!checks[operation](outcome) || !conforms(sharedDefinition('TacticalDecisions'), decisions))
      throw new PostboxError('BAD_REQUEST', 'invalid shared request');
    return {
      ...outcome,
      decisions: (decisions as SharedTacticalDecisionInput[]).map(({ what, why, alternative }) => ({
        what: what.trim(),
        why: why.trim(),
        alternative: alternative.trim(),
      })),
    } as SharedInputs[K];
  }
  // JSON Schema counts characters as Unicode code points, including contract names.
  const valid =
    operation === 'plan' || operation === 'change_amend'
      ? conforms(sharedSchema(operation), input)
      : checks[operation](input);
  if (!valid || (operation === 'scope_put' && !hasValidVerificationPolicyKeys(input))) {
    const message =
      operation === 'question_ask'
        ? 'Invalid GitHub question. Provide a Class C reason and impacted boundary. Record tactical choices as Class B decisions.'
        : 'invalid shared request';
    throw new PostboxError('BAD_REQUEST', message);
  }
  if (operation === 'plan') {
    const plan = normalizedDeclarations(input as SharedInputs['plan']);
    return { ...plan, tasks: plan.tasks.map(normalizedDeclarations) } as SharedInputs[K];
  }
  if (operation === 'change_amend') {
    const amendment = normalizedDeclarations(input as SharedInputs['change_amend']);
    return {
      ...amendment,
      newTasks: amendment.newTasks.map(normalizedDeclarations),
    } as SharedInputs[K];
  }
  if (operation === 'pact_propose') {
    const request = input as SharedInputs['pact_propose'];
    return { ...request, proposal: normalizedPactProposal(request.proposal) } as SharedInputs[K];
  }
  if (operation === 'pact_respond') {
    const response = input as SharedInputs['pact_respond'];
    return (
      response.action === 'counter'
        ? { ...response, proposal: normalizedPactProposal(response.proposal) }
        : response
    ) as SharedInputs[K];
  }
  return input as SharedInputs[K];
}

/** Private provisioning is validated before opening/seeding application state. */
const idSchema = toTypeBox(catalog.$defs.Id);
const checkId = compileCheck(idSchema);
/** Accept only correlation IDs that satisfy the reviewed shared Id contract. */
export function sharedCorrelationId(value: unknown): string | undefined {
  return typeof value === 'string' && checkId(value) ? value : undefined;
}
const workspaceSchema = toTypeBox(resolveSchema(catalog.$defs.Workspace));
const repositorySchema = Type.Object(
  {
    installationId: toTypeBox(catalog.$defs.RemoteId),
    repositoryId: toTypeBox(catalog.$defs.RemoteId),
  },
  { additionalProperties: false },
);
const credentialSchema = Type.Object(
  {
    id: idSchema,
    audience: Type.Literal('shared-v1'),
    tokenHash: toTypeBox(catalog.$defs.Digest),
    userId: idSchema,
    poolId: Type.Union([idSchema, Type.Null()]),
    scopeIds: Type.Array(idSchema, { maxItems: 32, uniqueItems: true }),
    permissions: Type.Array(
      Type.Union(
        ['operator', 'contribute', 'plan', 'watch', 'audit', 'reconcile'].map((value) =>
          Type.Literal(value),
        ),
      ),
      { maxItems: 6, uniqueItems: true },
    ),
    repositories: Type.Array(repositorySchema, { maxItems: 32, uniqueItems: true }),
    roles: Type.Array(sharedDefinition('Role'), { maxItems: 4, uniqueItems: true }),
    capabilities: Type.Array(idSchema, { maxItems: 32, uniqueItems: true }),
    workspaces: Type.Array(workspaceSchema, { maxItems: 32, uniqueItems: true }),
    maxConcurrent: Type.Integer({ minimum: 1, maximum: 32 }),
    expiresAt: Type.String(),
    revokedAt: Type.Union([Type.String(), Type.Null()]),
    verificationGrant: Type.Optional(sharedDefinition('VerificationGrant')),
  },
  { additionalProperties: false },
);
export function validateSharedConfiguration(
  config: import('../domain/shared').SharedConfiguration,
): void {
  if (
    !config ||
    typeof config.collaborationId !== 'string' ||
    config.collaborationId.length < 1 ||
    config.collaborationId.length > 120 ||
    typeof config.keyId !== 'string' ||
    config.keyId.length < 1 ||
    config.keyId.length > 128 ||
    !(config.replayKey instanceof Uint8Array) ||
    config.replayKey.length !== 32 ||
    typeof config.verifyRepository !== 'function' ||
    !Array.isArray(config.credentials) ||
    !config.credentials.length ||
    !config.credentials.every(
      (credential) =>
        Value.Check(credentialSchema, credential) &&
        (credential.roles.length > 0 ||
          credential.capabilities.includes('qa') ||
          !credential.permissions.some(
            (permission) => permission === 'contribute' || permission === 'plan',
          )) &&
        Number.isFinite(Date.parse(credential.expiresAt)) &&
        (credential.revokedAt === null || Number.isFinite(Date.parse(credential.revokedAt))),
    )
  ) {
    throw new Error(
      'valid private shared registry, replay key and repository verifier are required',
    );
  }
  if (
    new Set(config.credentials.map((c) => c.id)).size !== config.credentials.length ||
    new Set(config.credentials.map((c) => c.tokenHash)).size !== config.credentials.length
  )
    throw new Error('duplicate shared credential');
  validateSharedCoordinationConfiguration(config);
}

export function validateSharedCoordinationConfiguration(
  config: import('../domain/shared').SharedConfiguration,
): void {
  if (
    config.acceptedDesigns !== undefined &&
    (!Array.isArray(config.acceptedDesigns) ||
      !config.acceptedDesigns.every(
        (entry) =>
          Value.Check(sharedDefinition('AcceptedDesignEntry'), entry) &&
          entry.receiptId === entry.receipt.id &&
          entry.receipt.authorMemberId !== entry.receipt.reviewerMemberId &&
          Number.isSafeInteger(entry.registryRevision),
      ))
  )
    throw new Error('invalid private accepted-design registry');
  if (
    config.acceptedDesigns &&
    new Set(config.acceptedDesigns.map((entry) => entry.receiptId)).size !==
      config.acceptedDesigns.length
  )
    throw new Error('duplicate accepted-design selector');
  if (
    config.artifactOrigins !== undefined &&
    (!Array.isArray(config.artifactOrigins) ||
      !config.artifactOrigins.every((origin) => {
        try {
          const url = new URL(origin);
          return (
            !url.username &&
            !url.password &&
            (url.protocol === 'https:' ||
              (url.protocol === 'http:' &&
                ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) &&
            url.origin === origin
          );
        } catch {
          return false;
        }
      }))
  )
    throw new Error('invalid private artifact origins');
  for (const [name, min, max] of [
    ['noProgressMs', 60_000, 3_600_000],
    ['continuousMs', 60_000, 86_400_000],
  ] as const) {
    const value = config.leasePolicy?.[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max))
      throw new Error('invalid private lease policy');
  }
  if (config.verifierKeys !== undefined) {
    if (!Array.isArray(config.verifierKeys)) {
      throw new Error('invalid private verifier key registry');
    }
    const seenKeyIds = new Set<string>();
    for (const entry of config.verifierKeys) {
      if (
        !Value.Check(sharedDefinition('VerifierKeyRecord'), entry) ||
        !Number.isFinite(Date.parse(entry.expiresAt)) ||
        (entry.revokedAt !== null && !Number.isFinite(Date.parse(entry.revokedAt))) ||
        seenKeyIds.has(entry.keyId)
      ) {
        throw new Error('invalid private verifier key registry');
      }
      let publicKey;
      try {
        publicKey = createPublicKey(entry.publicKey);
      } catch {
        throw new Error('invalid private verifier key registry');
      }
      if (publicKey.asymmetricKeyType !== 'ed25519') {
        throw new Error('invalid private verifier key registry');
      }
      seenKeyIds.add(entry.keyId);
    }
  }
  if (config.approvedProfileManifests !== undefined) {
    if (!Array.isArray(config.approvedProfileManifests)) {
      throw new Error('invalid private approved profile manifests');
    }
    const seenPins = new Set<string>();
    for (const entry of config.approvedProfileManifests) {
      let manifest;
      try {
        manifest = validateApprovedProfileManifest(entry);
      } catch {
        throw new Error('invalid private approved profile manifests');
      }
      const pinKey = `${manifest.checkId}@${manifest.profileVersion}@${manifest.profileDigest}`;
      if (seenPins.has(pinKey)) {
        throw new Error('invalid private approved profile manifests');
      }
      seenPins.add(pinKey);
    }
  }
}
