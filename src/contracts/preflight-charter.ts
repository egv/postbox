import { Type, type Static } from '@sinclair/typebox';

export const PREFLIGHT_PATH = '/crew/runs/preflight';
export const PREFLIGHT_DESCRIPTION =
  'Check crew readiness without creating a run or launching agents.';
export const PREFLIGHT_MAX_BODY_BYTES = 256 * 1024;

const isolation = Type.Union([Type.Literal('shared'), Type.Literal('worktree')]);
const nullableString = Type.Union([Type.String(), Type.Null()]);
const natural = Type.Integer({ minimum: 0 });

export const PreflightRequestSchema = Type.Object(
  {
    repoPath: Type.String({ minLength: 1, maxLength: 4096 }),
    brief: Type.Optional(Type.String({ maxLength: 65_536 })),
    issueBody: Type.Optional(Type.String({ maxLength: 65_536 })),
    specKey: Type.Optional(
      Type.String({ pattern: '^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$', maxLength: 128 }),
    ),
    isolation: Type.Optional(isolation),
    baseBranch: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    bbProject: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    workers: Type.Optional(Type.Integer({ minimum: 1 })),
    strictIssueSections: Type.Optional(Type.Boolean()),
    territory: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 32 }),
    ),
  },
  { $id: 'PreflightRequest', additionalProperties: false },
);
export type PreflightRequest = Static<typeof PreflightRequestSchema>;

const check = Type.Object(
  {
    code: Type.String(),
    severity: Type.Union([Type.Literal('blocking'), Type.Literal('warning')]),
    section: nullableString,
    message: Type.String(),
  },
  { additionalProperties: false },
);

const charterSection = Type.Object(
  {
    key: Type.String(),
    byteLength: natural,
    sourceLayer: Type.Union([
      Type.Literal('factory'),
      Type.Literal('stack'),
      Type.Literal('project'),
    ]),
    directive: Type.Union([Type.Literal('replace'), Type.Literal('append'), Type.Literal('skip')]),
  },
  { additionalProperties: false },
);

const charter = Type.Object(
  {
    charterSha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    totalBytes: natural,
    maxBytes: natural,
    stackName: nullableString,
    renderedMarkdown: Type.String(),
    topSectionsByBytes: Type.Array(charterSection, { maxItems: 3 }),
    lineCount: natural,
    targetLines: natural,
    exceededSoftLineTarget: Type.Boolean(),
    sources: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

const role = Type.Object(
  {
    key: Type.String(),
    kind: Type.Union([
      Type.Literal('coordinator'),
      Type.Literal('worker'),
      Type.Literal('reviewer'),
    ]),
    provider: nullableString,
    model: nullableString,
    reasoningLevel: nullableString,
  },
  { additionalProperties: false },
);

const resolvedConfig = Type.Object(
  {
    repoPath: Type.String(),
    bbProject: nullableString,
    isolation,
    baseBranch: nullableString,
    baseSha: nullableString,
    clean: Type.Union([Type.Boolean(), Type.Null()]),
    maxParallelWorkers: natural,
    roles: Type.Array(role),
    capacity: Type.Object({ live: natural, maxWorkers: natural }, { additionalProperties: false }),
  },
  { additionalProperties: false },
);

export const PreflightReportSchema = Type.Object(
  {
    ready: Type.Boolean(),
    passed: Type.Boolean(),
    ownerNeeded: Type.Boolean(),
    attentionTier: Type.Union([Type.Literal('needs_owner'), Type.Literal('needs_triage')]),
    checks: Type.Array(check),
    charterSha256: nullableString,
    charter: Type.Union([charter, Type.Null()]),
    estimatedTaskCount: Type.Union([natural, Type.Null()]),
    resolvedConfig: Type.Union([resolvedConfig, Type.Null()]),
    territoryOverlaps: Type.Array(
      Type.Object(
        {
          runId: Type.String(),
          title: Type.String(),
          overlaps: Type.Array(
            Type.Object(
              { left: Type.String(), right: Type.String() },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { $id: 'PreflightReport', additionalProperties: false },
);
export type PreflightReport = Static<typeof PreflightReportSchema>;
