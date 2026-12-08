import { Type, type Static } from '@sinclair/typebox';
import { ALL_DOCTOR_SCOPES } from '../domain/doctor';

const closed = { additionalProperties: false };
const scope = Type.Union(ALL_DOCTOR_SCOPES.map((value) => Type.Literal(value)));
const scopeToken = `(?:${ALL_DOCTOR_SCOPES.join('|')})`;
const nullableString = Type.Union([Type.String(), Type.Null()]);
const id = Type.String({ minLength: 1 });
const repoPath = Type.String({ minLength: 1, maxLength: 4096 });
const revision = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const DoctorQuerySchema = Type.Object(
  {
    scope: Type.Optional(
      Type.Union([
        Type.String({ pattern: `^${scopeToken}(?:,${scopeToken})*$` }),
        Type.Array(scope, { minItems: 1 }),
      ]),
    ),
    repoPath: Type.Optional(repoPath),
  },
  { ...closed, $id: 'DoctorQuery' },
);
export type DoctorQuery = Static<typeof DoctorQuerySchema>;

const finding = Type.Object(
  {
    id,
    code: Type.String(),
    scope,
    severity: Type.Union([Type.Literal('info'), Type.Literal('warning'), Type.Literal('error')]),
    title: Type.String(),
    observed: Type.String(),
    expected: Type.String(),
    impact: Type.String(),
    repairable: Type.Boolean(),
    repairCommand: nullableString,
  },
  closed,
);
export const DoctorFindingSchema = { ...finding, $id: 'DoctorFinding' };
export type DoctorFinding = Static<typeof DoctorFindingSchema>;

const contextTool = Type.Object(
  {
    name: Type.Union([
      Type.Literal('git'),
      Type.Literal('gh'),
      Type.Literal('rg'),
      Type.Literal('ast-grep'),
    ]),
    required: Type.Boolean(),
    available: Type.Boolean(),
    executablePath: nullableString,
  },
  closed,
);
export const ContextToolStatusSchema = { ...contextTool, $id: 'ContextToolStatus' };
export type ContextToolStatus = Static<typeof ContextToolStatusSchema>;

const drain = Type.Object(
  {
    draining: Type.Boolean(),
    armedAt: nullableString,
    reason: nullableString,
    upgradeReady: Type.Boolean(),
    activeRuns: count,
    activeMembers: count,
    spawningMembers: count,
  },
  closed,
);
export const DrainStatusSchema = { ...drain, $id: 'DrainStatus' };
export type DrainStatus = Static<typeof DrainStatusSchema>;

const processMemory = Type.Object(
  {
    rssBytes: count,
    heapTotalBytes: count,
    heapUsedBytes: count,
    externalBytes: count,
    arrayBuffersBytes: count,
    availableHostMb: count,
  },
  closed,
);
export const ProcessMemorySummarySchema = { ...processMemory, $id: 'ProcessMemorySummary' };
export type ProcessMemorySummary = Static<typeof ProcessMemorySummarySchema>;

export const DoctorReportSchema = Type.Object(
  {
    reportId: id,
    generatedAt: Type.String(),
    revision,
    status: Type.Union([Type.Literal('clean'), Type.Literal('findings'), Type.Literal('blocked')]),
    upgradeReady: Type.Boolean(),
    drain,
    contextTools: Type.Array(contextTool),
    processMemory: Type.Optional(Type.Union([processMemory, Type.Null()])),
    findings: Type.Array(finding),
  },
  { ...closed, $id: 'DoctorReport' },
);
export type DoctorReport = Static<typeof DoctorReportSchema>;

export const DoctorRepairRequestSchema = Type.Object(
  {
    reportId: id,
    findingId: id,
    revision,
    repoPath: Type.Optional(repoPath),
  },
  { ...closed, $id: 'DoctorRepairRequest' },
);
export type DoctorRepairRequest = Static<typeof DoctorRepairRequestSchema>;

export const DoctorRepairResultSchema = Type.Object(
  {
    applied: Type.Boolean(),
    findingId: id,
    newRevision: revision,
  },
  { ...closed, $id: 'DoctorRepairResult' },
);
export type DoctorRepairResult = Static<typeof DoctorRepairResultSchema>;

export const CrewDrainRequestSchema = Type.Object(
  {
    action: Type.Optional(
      Type.Union([Type.Literal('arm'), Type.Literal('resume'), Type.Literal('status')]),
    ),
    reason: Type.Optional(Type.String()),
  },
  { ...closed, $id: 'CrewDrainRequest' },
);
export type CrewDrainRequest = Static<typeof CrewDrainRequestSchema>;
