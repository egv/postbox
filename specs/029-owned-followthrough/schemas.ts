import { Type, type Static } from '@sinclair/typebox';

const text = Type.String({ minLength: 1, maxLength: 4096, pattern: '\\S' });
const id = Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' });
const version = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const revision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const evidence = Type.Array(text, { minItems: 1, maxItems: 100 });
const commit = Type.String({ pattern: '^[0-9a-fA-F]{40}$' });
const digest = Type.String({ pattern: '^[0-9a-fA-F]{64}$' });
const strict = { additionalProperties: false };
export const SupervisionModeSchema = Type.Union([
  Type.Literal('auto'),
  Type.Literal('required'),
  Type.Literal('off'),
]);
export type SupervisionMode = Static<typeof SupervisionModeSchema>;
export const SupervisionQuery = Type.Object(
  {
    cursor: Type.Optional(id),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { ...strict, $id: 'SupervisionQuery' },
);
export const ResolveFollowup = Type.Object(
  {
    key: id,
    runId: id,
    eventId: id,
    expectedVersion: version,
    disposition: Type.Union([
      Type.Literal('handled'),
      Type.Literal('not_required'),
      Type.Literal('escalated'),
    ]),
    reason: text,
    evidence,
  },
  { ...strict, $id: 'ResolveFollowup' },
);

const endpoint = { runId: id, taskId: id, attempt: revision };
export const LinkHandoff = Type.Object(
  {
    key: id,
    expectedProducerRevision: revision,
    expectedConsumerRevision: revision,
    sourceEventId: id,
    expectedSourceEventVersion: version,
    producer: Type.Object({ ...endpoint, reviewId: id }, strict),
    consumer: Type.Object(endpoint, strict),
    artifact: Type.Object(
      {
        repository: text,
        producerWorkspace: text,
        consumerWorkspace: text,
        baseCommit: commit,
        patchDigest: digest,
        reviewEvidence: evidence,
      },
      strict,
    ),
  },
  { ...strict, $id: 'LinkHandoff' },
);
const advance = {
  key: id,
  consumerRunId: id,
  handoffId: id,
  expectedVersion: version,
  reason: text,
  evidence,
};
export const AdvanceHandoff = Type.Union(
  [
    Type.Object(
      {
        ...advance,
        action: Type.Literal('published'),
        publishedCommit: commit,
        patchDigest: digest,
      },
      strict,
    ),
    Type.Object(
      {
        ...advance,
        action: Type.Literal('verified'),
        publicationReceiptId: id,
        publishedCommit: commit,
        patchDigest: digest,
        consumerWorkspace: text,
        consumerCommit: commit,
        guidance: text,
        checks: Type.Array(
          Type.Object({ name: text, passed: Type.Literal(true), evidence: text }, strict),
          { minItems: 1, maxItems: 100 },
        ),
      },
      strict,
    ),
    Type.Object(
      { ...advance, action: Type.Literal('continued'), expectedConsumerRevision: revision },
      strict,
    ),
    Type.Object({ ...advance, action: Type.Literal('escalated') }, strict),
    Type.Object({ ...advance, action: Type.Literal('cancelled') }, strict),
  ],
  { $id: 'AdvanceHandoff', type: 'object' },
);
export type SupervisionQueryInput = Static<typeof SupervisionQuery>;
export type ResolveFollowupInput = Static<typeof ResolveFollowup>;
export type LinkHandoffInput = Static<typeof LinkHandoff>;
export type AdvanceHandoffInput = Static<typeof AdvanceHandoff>;

export const supervisionOperations = {
  query: {
    path: 'query',
    mcp: 'postbox_crew_supervision',
    native: 'postbox_supervision',
    description: 'Query your owned follow-ups and handoffs.',
    schema: SupervisionQuery,
  },
  resolve: {
    path: 'resolve',
    mcp: 'postbox_crew_resolve_followup',
    native: 'postbox_resolve_followup',
    description: 'Record a disposition for your follow-up.',
    schema: ResolveFollowup,
  },
  link: {
    path: 'handoffs',
    mcp: 'postbox_crew_link_handoff',
    native: 'postbox_link_handoff',
    description: 'Link an exact SHIP to a parked consumer.',
    schema: LinkHandoff,
  },
  advance: {
    path: 'advance',
    mcp: 'postbox_crew_advance_handoff',
    native: 'postbox_advance_handoff',
    description:
      'Record publication or verification attestations, continue, escalate, or cancel an owned handoff.',
    schema: AdvanceHandoff,
  },
} as const;
