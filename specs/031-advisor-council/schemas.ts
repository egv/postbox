import { Type, type Static } from '@sinclair/typebox';

const strict = { additionalProperties: false };
const text = Type.String({ minLength: 1, maxLength: 4096, pattern: '\\S' });
const id = Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' });
const token = Type.String({
  minLength: 1,
  maxLength: 200,
  pattern: '^(?!-)[A-Za-z0-9._:/-]{1,200}$',
});
const model = Type.String({
  minLength: 1,
  maxLength: 200,
  pattern: '^(?!-)[A-Za-z0-9._:/\\[\\]-]{1,200}$',
});
const texts = (maxItems = 20) => Type.Array(text, { maxItems });
const sources = texts();
const key = id;
const version = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const nullableId = Type.Union([id, Type.Null()]);
export const AdvisorProfileSchema = Type.Object(
  {
    provider: token,
    model,
    reasoningLevel: token,
    label: Type.Optional(id),
    prompt: Type.Optional(Type.String({ maxLength: 4096 })),
    tags: Type.Optional(Type.Array(token, { maxItems: 20, uniqueItems: true })),
  },
  strict,
);
export const ConsultationConfigSchema = Type.Object(
  {
    advisors: Type.Record(token, AdvisorProfileSchema, { ...strict, maxProperties: 16 }),
    advisor: Type.Optional(token),
    council: Type.Optional(Type.Array(token, { minItems: 1, maxItems: 4, uniqueItems: true })),
  },
  strict,
);
export type ConsultationConfig = Static<typeof ConsultationConfigSchema>;
export type AdvisorProfile = Static<typeof AdvisorProfileSchema>;
export const PrepareConsultationSchema = Type.Object(
  {
    key: id,
    repoPath: text,
    mode: Type.Union([Type.Literal('advisor'), Type.Literal('council')]),
    profiles: Type.Optional(Type.Array(token, { minItems: 1, maxItems: 4, uniqueItems: true })),
    count: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
    question: text,
    scope: text,
    options: texts(10),
    ruleOuts: texts(10),
    sources: Type.Array(
      Type.Object(
        {
          path: text,
          identity: text,
          line: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
        },
        strict,
      ),
      { minItems: 1, maxItems: 20 },
    ),
    skills: Type.Optional(texts(5)),
  },
  { ...strict, $id: 'PrepareConsultation' },
);
export type PrepareConsultation = Static<typeof PrepareConsultationSchema>;
export const GetConsultationSchema = Type.Object({ id }, { ...strict, $id: 'GetConsultation' });
export const CancelConsultationSchema = Type.Object(
  { id, key, expectedVersion: version, reason: text },
  { ...strict, $id: 'CancelConsultation' },
);
// Cancellation has its own operation-local key, not the preparation key.
export const StartConsultationSchema = Type.Object(
  {
    id,
    projectId: Type.Optional(id),
    environmentId: Type.Optional(id),
    key: Type.Optional(id),
    maxPasses: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
  },
  { ...strict, $id: 'StartConsultation' },
);
const ProfileSnapshotSchema = Type.Object(
  {
    key: token,
    profile: AdvisorProfileSchema,
    provenance: Type.Union([
      Type.Literal('explicit'),
      Type.Literal('configured'),
      Type.Literal('contrast'),
    ]),
    availability: Type.Union([
      Type.Literal('available'),
      Type.Literal('unavailable'),
      Type.Literal('unknown'),
    ]),
    family: nullableId,
    vendor: nullableId,
    metadataSources: sources,
  },
  strict,
);
export const SelectionSchema = Type.Object(
  {
    desiredCount: Type.Integer({ minimum: 1, maximum: 4 }),
    profiles: Type.Array(ProfileSnapshotSchema, { maxItems: 4 }),
    roster: Type.Array(ProfileSnapshotSchema, { maxItems: 4 }),
    callerFamily: nullableId,
    callerVendor: nullableId,
    diagnostics: texts(32),
  },
  strict,
);
export type Selection = Static<typeof SelectionSchema>;
export const ExecutionUnsupportedSchema = Type.Object(
  {
    supported: Type.Literal(false),
    code: Type.Literal('CONSULTATION_UNSUPPORTED'),
    reason: text,
  },
  strict,
);
const preparationFields = {
  id,
  createdAt: id,
  request: Type.Object(PrepareConsultationSchema.properties, strict),
  packet: Type.String({ maxLength: 65536 }),
  selection: SelectionSchema,
  execution: Type.Union([
    ExecutionUnsupportedSchema,
    Type.Object(
      {
        supported: Type.Literal(true),
        mode: Type.Literal('ordinary'),
        isolation: Type.Literal('not-enforced'),
        reason: text,
      },
      strict,
    ),
  ]),
};
export const PreparationSchema = Type.Union(
  [
    Type.Object(
      { ...preparationFields, version: Type.Literal(1), state: Type.Literal('prepared') },
      strict,
    ),
    Type.Object(
      {
        ...preparationFields,
        version: Type.Literal(2),
        state: Type.Literal('cancelled'),
        cancellation: Type.Object({ key, reason: text, at: id }, strict),
      },
      strict,
    ),
  ],
  { $id: 'ConsultationPreparation' },
);
export type Preparation = Static<typeof PreparationSchema>;
export const Pass1Schema = Type.Object(
  {
    recommendation: text,
    evidence: Type.Array(Type.Object({ claim: text, sources }, strict), { maxItems: 20 }),
    assumptions: Type.Array(
      Type.Object(
        {
          assumption: text,
          status: Type.Union([Type.Literal('verified'), Type.Literal('unverified')]),
        },
        strict,
      ),
      { maxItems: 20 },
    ),
    risks: texts(),
    confidence: Type.Object(
      {
        level: Type.Union([Type.Literal('high'), Type.Literal('medium'), Type.Literal('low')]),
        reason: text,
      },
      strict,
    ),
    challengeClaims: texts(3),
    ownerDecisions: texts(),
    changeMyMind: texts(),
  },
  strict,
);
export type Pass1 = Static<typeof Pass1Schema>;
const optionalText = Type.String({ maxLength: 4096 });
export const ChallengeClaimsSchema = Type.Array(
  Type.Object(
    {
      claimId: id,
      claim: text,
      conflictingSources: sources,
      missingProof: optionalText,
      highImpactRisk: optionalText,
    },
    strict,
  ),
  { minItems: 1, maxItems: 5 },
);
export type ChallengeClaims = Static<typeof ChallengeClaimsSchema>;
export const FollowupSchema = Type.Object(
  {
    responses: Type.Array(
      Type.Object(
        {
          claimId: id,
          disposition: Type.Union([
            Type.Literal('accept'),
            Type.Literal('reject'),
            Type.Literal('refine'),
            Type.Literal('owner-decision'),
          ]),
          reason: text,
          sources,
        },
        strict,
      ),
      { minItems: 1, maxItems: 5 },
    ),
    recommendationChanged: Type.Object({ changed: Type.Boolean(), reason: text }, strict),
    outOfScopeFindings: texts(),
  },
  strict,
);
export type Followup = Static<typeof FollowupSchema>;
export const NextPassSchema = Type.Object(
  {
    pass: Type.Integer({ minimum: 1, maximum: 3 }),
    maxPasses: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
    materialDispute: Type.Boolean(),
    reason: text,
    sources: Type.Array(text, { minItems: 1, maxItems: 20 }),
  },
  strict,
);
const resolvedClaim = Type.Object(
  { claimId: id, reason: text, sources: Type.Array(text, { minItems: 1, maxItems: 20 }) },
  strict,
);
export const SynthesisSchema = Type.Object(
  {
    scope: text,
    question: text,
    recommendation: text,
    rationale: text,
    acceptedClaims: Type.Array(resolvedClaim, { maxItems: 20 }),
    rejectedClaims: Type.Array(resolvedClaim, { maxItems: 20 }),
    ownerDecisions: texts(),
    confidence: Pass1Schema.properties.confidence,
    changeMyMind: texts(),
    suppliedRoster: Type.Array(
      Type.Object(
        {
          profile: token,
          provider: nullableId,
          model: nullableId,
          reasoningLevel: nullableId,
          passes: Type.Array(Type.Integer({ minimum: 1, maximum: 3 }), {
            maxItems: 3,
            uniqueItems: true,
          }),
          threadId: nullableId,
        },
        strict,
      ),
      { maxItems: 4 },
    ),
  },
  strict,
);
export const ChallengePacketSchema = Type.Object(
  {
    pass: Type.Union([Type.Literal(2), Type.Literal(3)]),
    claims: ChallengeClaimsSchema,
    instruction: text,
    provenance: Type.Literal('supervisor-curated-unverified'),
  },
  strict,
);
export const NextPassResultSchema = Type.Object(
  {
    action: Type.Union([Type.Literal('finish'), Type.Literal('next-pass')]),
    nextPass: Type.Union([Type.Integer({ minimum: 2, maximum: 3 }), Type.Null()]),
    ownerDecisionRequired: Type.Boolean(),
    reason: text,
    sources: Type.Array(text, { minItems: 1, maxItems: 20 }),
  },
  strict,
);
export const SynthesisResultSchema = Type.Object(
  {
    ...SynthesisSchema.properties,
    actualRoster: Type.Array(Type.Never(), { maxItems: 0 }),
    executionVerified: Type.Literal(false),
    provenance: Type.Literal('caller-supplied-analysis'),
  },
  strict,
);
export const consultationOperations = {
  prepare: {
    schema: PrepareConsultationSchema,
    description: 'Prepare an advisory packet and report ordinary-adapter availability.',
  },
  get: {
    schema: GetConsultationSchema,
    description: 'Read your retained consultation preparation.',
  },
  cancel: {
    schema: CancelConsultationSchema,
    description: 'Cancel a preparation without deleting evidence.',
  },
  start: {
    schema: StartConsultationSchema,
    description:
      'Start ordinary fresh advisor threads; normal capabilities remain and isolation is not enforced.',
  },
} as const;

/** Distinct route: legacy engines must refuse before mutation, never strip a flag.
 * Request/response reuse ProjectConfigUpsert/CrewProjectConfig in src/contracts/crew.ts.
 */
export const preservingConfigOperation = {
  method: 'POST',
  path: '/crew/projects/config/preserve',
  mcp: 'postbox_config_preserve',
} as const;
