import { FormatRegistry, Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import { PostboxError } from '../domain/errors';
import type { SharedInputs, SharedOperation } from '../domain/shared';

/** Resolve the reviewed catalog into self-contained schemas for HTTP and MCP. */
function resolveSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(resolveSchema);
  if (!value || typeof value !== 'object') return value;
  const object = value as Record<string, unknown>;
  if (typeof object.$ref === 'string') {
    const name = object.$ref.replace('#/$defs/', '');
    const definition = (catalog.$defs as Record<string, unknown>)[name];
    if (!definition) throw new Error('unknown shared contract reference');
    return resolveSchema(definition);
  }
  return Object.fromEntries(
    Object.entries(object).map(([key, item]) => [key, resolveSchema(item)]),
  );
}
const definitions = {
  admit: 'AdmitInput',
  plan: 'PlanInput',
  reconcile: 'ReconcileInput',
  scope_put: 'ScopePutInput',
  grant_put: 'GrantPutInput',
  host_register: 'HostRegisterInput',
  heartbeat: 'HeartbeatInput',
  status: 'StatusInput',
  claim: 'ClaimInput',
  lease_renew: 'LeaseRenewInput',
  outcome: 'OutcomeInput',
  review: 'ReviewInput',
  recover: 'RecoverInput',
  inbox: 'InboxInput',
  inbox_ack: 'InboxAckInput',
  change_request: 'ChangeRequestInput',
  change_decide: 'ChangeDecideInput',
  change_amend: 'ChangeAmendInput',
} as const;
export const sharedOperations = Object.keys(definitions) as SharedOperation[];
export const sharedCatalog = catalog.tools.filter((tool) =>
  sharedOperations.some((op) => tool.name === `postbox_shared_${op}`),
);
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
  const properties = (schema.properties ?? inherited.properties ?? {}) as Record<string, unknown>;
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
    base = Type.Object(fields, { additionalProperties: schema.additionalProperties !== false });
  } else if (type === 'array')
    base = Type.Array(toTypeBox(schema.items ?? inherited.items), schema);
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
export function sharedDefinition(name: string): TSchema {
  const definition = (catalog.$defs as Record<string, unknown>)[name];
  if (!definition) throw new Error('unknown shared definition');
  return toTypeBox(resolveSchema(definition));
}
const schemas = Object.fromEntries(
  sharedOperations.map((operation) => [
    operation,
    toTypeBox(resolveSchema((catalog.$defs as Record<string, unknown>)[definitions[operation]])),
  ]),
) as Record<SharedOperation, TSchema>;
export function sharedSchema(operation: SharedOperation): TSchema {
  return schemas[operation];
}
export function parseSharedInput<K extends SharedOperation>(
  operation: K,
  input: unknown,
): SharedInputs[K] {
  if (!Value.Check(sharedSchema(operation), input))
    throw new PostboxError('BAD_REQUEST', 'invalid shared request');
  return input as SharedInputs[K];
}

/** Private provisioning is validated before opening/seeding application state. */
const idSchema = toTypeBox(catalog.$defs.Id);
/** Accept only correlation IDs that satisfy the reviewed shared Id contract. */
export function sharedCorrelationId(value: unknown): string | undefined {
  return typeof value === 'string' && Value.Check(idSchema, value) ? value : undefined;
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
    roles: Type.Array(toTypeBox(catalog.$defs.Role), { maxItems: 3, uniqueItems: true }),
    capabilities: Type.Array(idSchema, { maxItems: 32, uniqueItems: true }),
    workspaces: Type.Array(workspaceSchema, { maxItems: 32, uniqueItems: true }),
    maxConcurrent: Type.Integer({ minimum: 1, maximum: 32 }),
    expiresAt: Type.String(),
    revokedAt: Type.Union([Type.String(), Type.Null()]),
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
}
