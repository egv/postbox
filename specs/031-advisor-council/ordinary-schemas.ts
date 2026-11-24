import { Type, type Static } from '@sinclair/typebox';
import {
  consultationOperations,
  StartConsultationSchema as OrdinaryStartSchema,
  AdvisorProfileSchema,
  Pass1Schema,
  FollowupSchema,
  ChallengeClaimsSchema,
  SynthesisSchema,
  SynthesisResultSchema,
} from './schemas';
const strict = { additionalProperties: false };
const id = Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' });
const text = Type.String({ minLength: 1, maxLength: 4096, pattern: '\\S' });
const nullable = Type.Union([id, Type.Null()]);
const revision = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const enumeration = <T extends string>(values: T[]) =>
  Type.Union(values.map((v) => Type.Literal(v)));
export { OrdinaryStartSchema };
export const OrdinaryProgressSchema = Type.Object(
  { id },
  { ...strict, $id: 'OrdinaryConsultationProgress' },
);
const command = { id, key: id, expectedRevision: revision };
export const OrdinaryChallengeSchema = Type.Object(
  {
    ...command,
    claims: ChallengeClaimsSchema,
    reason: text,
    sources: Type.Array(text, { minItems: 1, maxItems: 20 }),
  },
  { ...strict, $id: 'OrdinaryConsultationChallenge' },
);
export const OrdinaryFinishSchema = Type.Object(
  { ...command, synthesis: SynthesisSchema },
  { ...strict, $id: 'OrdinaryConsultationFinish' },
);
export const OrdinaryStopSchema = Type.Object(
  { ...command, reason: text },
  { ...strict, $id: 'OrdinaryConsultationStop' },
);
export const OrdinaryReconcileSchema = Type.Object(
  { ...command, seatKey: id, threadId: id, reason: text },
  { ...strict, $id: 'OrdinaryConsultationReconcile' },
);
export const OrdinaryAnalysisSchema = Type.Union([Pass1Schema, FollowupSchema]);
export const OrdinarySeatSchema = Type.Object(
  {
    key: id,
    profile: AdvisorProfileSchema,
    threadId: nullable,
    token: id,
    status: enumeration([
      'pending',
      'dispatching',
      'running',
      'answered',
      'failed',
      'uncertain',
      'stopped',
      'not_started',
    ]),
    providerId: nullable,
    model: nullable,
    reasoningLevel: nullable,
    reportedSettings: Type.Optional(
      Type.Object(
        {
          source: Type.Literal('sdk.thread-default-settings'),
          model: nullable,
          reasoningLevel: nullable,
        },
        strict,
      ),
    ),
    candidate: Type.Optional(
      Type.Object({ threadId: id, reason: text, controlGranted: Type.Literal(false) }, strict),
    ),
    analysis: Type.Optional(OrdinaryAnalysisSchema),
    error: Type.Optional(text),
  },
  strict,
);
const historicalSeat = Type.Object(
  {
    key: id,
    threadId: nullable,
    providerId: nullable,
    model: nullable,
    reasoningLevel: nullable,
    reportedSettings: Type.Optional(
      Type.Object(
        {
          source: Type.Literal('sdk.thread-default-settings'),
          model: nullable,
          reasoningLevel: nullable,
        },
        strict,
      ),
    ),
    analysis: OrdinaryAnalysisSchema,
  },
  strict,
);
export const OrdinaryExecutionSchema = Type.Object(
  {
    id,
    revision,
    status: enumeration([
      'running',
      'awaiting_mediator',
      'stopping',
      'uncertain',
      'completed',
      'stopped',
      'failed',
    ]),
    mode: Type.Literal('ordinary'),
    isolation: Type.Literal('not-enforced'),
    projectId: id,
    environmentId: id,
    pass: Type.Integer({ minimum: 1, maximum: 3 }),
    maxPasses: Type.Integer({ minimum: 1, maximum: 3 }),
    createdAt: id,
    deadlineAt: id,
    stopRequested: Type.Boolean(),
    roster: Type.Array(OrdinarySeatSchema, { minItems: 1, maxItems: 4 }),
    claims: Type.Optional(ChallengeClaimsSchema),
    history: Type.Array(
      Type.Object(
        {
          pass: Type.Integer({ minimum: 1, maximum: 3 }),
          claims: Type.Optional(ChallengeClaimsSchema),
          answers: Type.Array(historicalSeat, { maxItems: 4 }),
        },
        strict,
      ),
      { maxItems: 3 },
    ),
    diagnostics: Type.Array(text, { maxItems: 32 }),
    synthesis: Type.Optional(SynthesisResultSchema),
    upstreamIdentityVerified: Type.Literal(false),
  },
  { ...strict, $id: 'OrdinaryConsultationExecution' },
);
export type OrdinaryExecution = Static<typeof OrdinaryExecutionSchema>;
export type OrdinarySeat = Static<typeof OrdinarySeatSchema>;
export const ordinaryOperations = {
  start: {
    schema: OrdinaryStartSchema,
    description:
      'Start fresh ordinary advisor agents with analysis-only instructions; isolation is not enforced.',
  },
  progress: {
    schema: OrdinaryProgressSchema,
    description:
      'Collect a bounded snapshot of your ordinary consultation and current-token replies.',
  },
  challenge: {
    schema: OrdinaryChallengeSchema,
    description: 'Send only curated disputed claims to the same advisors, within the pass cap.',
  },
  finish: {
    schema: OrdinaryFinishSchema,
    description: 'Record the coordinator synthesis beside observed advisor thread metadata.',
  },
  stop: {
    schema: OrdinaryStopSchema,
    description: 'Request stop and retain honest known/uncertain thread settlement.',
  },
  reconcile: {
    schema: OrdinaryReconcileSchema,
    description: 'Record a candidate assertion without granting read or control of that thread.',
  },
} as const;

/** Shared public table; start reuses the single canonical request schema. */
export const allConsultationOperations = { ...consultationOperations, ...ordinaryOperations };
export const isExecutionOperation = (operation: string): boolean =>
  Object.hasOwn(ordinaryOperations, operation);
