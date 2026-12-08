import { preservingConfigOperation } from '../../specs/031-advisor-council/schemas';
import { PreparationSchema } from '../../specs/031-advisor-council/schemas';
import {
  allConsultationOperations as consultationOperations,
  isExecutionOperation,
  OrdinaryExecutionSchema,
} from '../../specs/031-advisor-council/ordinary-schemas';
import inputCatalog from '../../specs/030-crew-input-supervision/openapi.json';
import { supervisionOperations } from '../../specs/029-owned-followthrough/schemas';
import { ActorSchema, ErrorSchema, RegisterActorSchema } from './common';
import { HeartbeatSchema } from './coordination';
import { classCEscalationProperties } from './crew-input-schemas';
import {
  CrewStatsQuerySchema,
  CrewStatsResponseSchema,
  MissionControlQuerySchema,
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
} from './mission-control';
import {
  AckRequestSchema,
  AckResultSchema,
  ActorSummarySchema,
  InboxItemViewSchema,
  SendMessageSchema,
  SendResultSchema,
} from './messaging';
import {
  ProjectConfigUpsertSchema,
  CrewProjectConfigSchema,
  StartCrewFromThreadSchema,
  RetryTaskSchema,
  TerritoryUpdateSchema,
  RegistryEntrySchema,
  RegistrySchema,
  OverlapEntrySchema,
  OverlapListSchema,
  ChangeRequestSchema,
  AmendmentSchema,
  DecisionSchema,
  OutcomeSchema,
  StartCrewRunSchema,
  QualityReportSchema,
  TaskDecisionLedgerSchema,
  ReviewFindingSchema,
  ReviewHistorySchema,
  ReviewRecoverySchema,
  ReviewSubmissionSchema,
  StepbackTaskProperties,
  RoleDefinitionSchema,
  RoleListSchema,
  RoleUpsertSchema,
} from './crew';
import {
  ContextToolStatusSchema,
  CrewDrainRequestSchema,
  DoctorFindingSchema,
  DoctorQuerySchema,
  DoctorRepairRequestSchema,
  DoctorRepairResultSchema,
  DoctorReportSchema,
  DrainStatusSchema,
  ProcessMemorySummarySchema,
} from './doctor';
import { ModelsResponseSchema } from './models';
import {
  PREFLIGHT_DESCRIPTION,
  PREFLIGHT_PATH,
  PreflightReportSchema,
  PreflightRequestSchema,
} from './preflight-charter';
import {
  StorageAcquireSchema,
  StorageReleaseSchema,
  StorageReconcileSchema,
  StoragePinSchema,
  StorageEmptySchema,
} from './storage';

/**
 * Assemble inherited HTTP schemas and the accepted 030 operations into one OpenAPI document.
 */
export function buildOpenApiDocument(): Record<string, unknown> {
  const errorResponse = {
    description: 'Structured error',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  };
  const pathParam = (name: string) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  });
  const json = (schema: { $id?: string }) => ({
    'application/json': { schema: { $ref: `#/components/schemas/${schema.$id}` } },
  });
  const missionRead = (
    operationId: string,
    description: string,
    schema: string,
    parameters: unknown[],
  ) => ({
    get: {
      operationId,
      description,
      parameters,
      responses: {
        '200': { description, content: json({ $id: schema }) },
        '400': errorResponse,
        '401': errorResponse,
        '403': errorResponse,
        '404': errorResponse,
      },
    },
  });
  const missionProjectPath = {
    name: 'projectPath',
    in: 'query',
    schema: CrewStatsQuerySchema.properties.projectPath,
  };

  const supervisionPaths = Object.fromEntries(
    Object.values(supervisionOperations).map((op) => [
      `/crew/supervision/${op.path}`,
      {
        post: {
          operationId: op.mcp,
          description: op.description,
          security: [{ supervisorProof: [] }],
          requestBody: { required: true, content: json(op.schema) },
          responses: {
            '200': { description: 'Origin-owned result' },
            '400': errorResponse,
            '403': errorResponse,
            '404': errorResponse,
            '409': errorResponse,
          },
        },
      },
    ]),
  );

  // Keep published operation IDs and request component names for existing clients.
  const operationIds: Record<string, string> = {
    postbox_crew_start: 'startCrewRun',
    postbox_start_from_thread: 'startCrewFromThread',
    postbox_crew_list: 'listCrewRuns',
    postbox_crew_report_outcome: 'reportCrewOutcome',
    postbox_crew_submit_review: 'submitCrewReview',
  };
  const requestNames: Record<string, string> = {
    StartRequest: 'StartCrewRun',
    StartFromThreadRequest: 'StartCrewFromThread',
    ReviewRequest: 'ReviewSubmission',
    OutcomeRequest: 'TaskOutcome',
  };
  const prefix = '#/components/schemas/';
  const schemaName = (name: string) => requestNames[name] ?? `CrewInput030${name}`;
  const mapCatalog = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(mapCatalog);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        key === '$ref' && typeof entry === 'string' && entry.startsWith(prefix)
          ? `${prefix}${schemaName(entry.slice(prefix.length))}`
          : key === 'operationId' && typeof entry === 'string'
            ? (operationIds[entry] ?? entry)
            : mapCatalog(entry),
      ]),
    );
  };
  const inputPaths = Object.fromEntries(
    Object.entries(inputCatalog.paths).map(([path, operation]) => [
      path.slice(3),
      mapCatalog(operation),
    ]),
  );
  const inheritedAsk = inputCatalog.components.schemas.AskRequest;
  const ask = {
    ...inheritedAsk,
    properties: { ...inheritedAsk.properties, ...classCEscalationProperties },
  };
  const inheritedDetail = inputCatalog.components.schemas.RunDetail;
  const inheritedReview = inputCatalog.components.schemas.ReviewRequest;
  const inheritedOutcome = inputCatalog.components.schemas.OutcomeRequest;
  const inheritedStart = inputCatalog.components.schemas.StartRequest;
  const inheritedTasks = inheritedDetail.properties.tasks;
  const runDetail = {
    ...inheritedDetail,
    properties: {
      ...inheritedDetail.properties,
      decisionsDigest: TaskDecisionLedgerSchema,
      decisionsMarkdown: { type: 'string' },
      tasks: {
        ...inheritedTasks,
        items: {
          ...inheritedTasks.items,
          properties: {
            ...inheritedTasks.items.properties,
            workerFailureProof: { $ref: '#/components/schemas/Id' },
            ...StepbackTaskProperties,
            findings: { type: 'array', items: ReviewFindingSchema },
            reviews: ReviewHistorySchema,
            taskDecisions: TaskDecisionLedgerSchema,
            decisionContext: { type: 'string' },
            qualityReport: QualityReportSchema,
            qualityReviewContext: { type: 'string' },
          },
        },
      },
    },
  };
  return {
    'x-private-error-policy': mapCatalog(inputCatalog['x-private-error-policy']),
    'x-input-routing-policy': mapCatalog(inputCatalog['x-input-routing-policy']),
    'x-diagnosis-policy': mapCatalog(inputCatalog['x-diagnosis-policy']),
    'x-protected-task-amendment-boundary': mapCatalog(
      inputCatalog['x-protected-task-amendment-boundary'],
    ),
    openapi: '3.1.0',
    info: { title: 'Postbox API', version: '0.1.0' },
    servers: [{ url: 'http://localhost:7000/v1' }],
    paths: {
      ...supervisionPaths,
      '/crew/now': missionRead(
        'postbox_crew_now',
        'Live Mission Control snapshot',
        'MissionControlSnapshot',
        [
          missionProjectPath,
          {
            name: 'recentHours',
            in: 'query',
            schema: MissionControlQuerySchema.properties.recentHours,
          },
        ],
      ),
      '/crew/stats': missionRead(
        'postbox_crew_stats',
        'Crew delivery and review statistics',
        'CrewStatsResponse',
        [missionProjectPath],
      ),
      '/crew/runs/{id}/board': missionRead(
        'postbox_crew_board',
        'Run stage and dependency-wave board',
        'RunBoardProjection',
        [pathParam('id')],
      ),
      '/presence/heartbeat': {
        post: {
          operationId: 'postbox_heartbeat',
          requestBody: { required: true, content: json(HeartbeatSchema) },
          responses: {
            '200': { description: 'Presence updated' },
            '400': errorResponse,
            '401': errorResponse,
            '403': errorResponse,
          },
        },
      },
      [preservingConfigOperation.path]: {
        post: {
          operationId: preservingConfigOperation.mcp,
          description:
            'Save cap/roles and retain the current consultation subtree; no replacement PUT fallback.',
          requestBody: { required: true, content: json(ProjectConfigUpsertSchema) },
          responses: {
            '200': {
              description: 'Current project config',
              content: json(CrewProjectConfigSchema),
            },
            '400': errorResponse,
            '401': errorResponse,
            '403': errorResponse,
            '404': errorResponse,
          },
        },
      },
      ...Object.fromEntries(
        Object.entries(consultationOperations).map(([name, op]) => [
          `/consultations/${name}`,
          {
            post: {
              operationId: `postbox_consultation_${name}`,
              description: op.description,
              requestBody: { required: true, content: json(op.schema) },
              responses: {
                '200': {
                  description: isExecutionOperation(name)
                    ? 'Current owned ordinary execution'
                    : 'Current owned preparation',
                  content: json(
                    isExecutionOperation(name) ? OrdinaryExecutionSchema : PreparationSchema,
                  ),
                },
                '400': errorResponse,
                '401': errorResponse,
                '403': errorResponse,
                '404': errorResponse,
                '409': errorResponse,
                '501': errorResponse,
              },
            },
          },
        ]),
      ),
      ...Object.fromEntries(
        [
          ['status', 'get', undefined],
          ['inventory', 'get', undefined],
          ['acquire', 'post', StorageAcquireSchema],
          ['release', 'post', StorageReleaseSchema],
          ['reconcile', 'post', StorageReconcileSchema],
          ['pin', 'post', StoragePinSchema],
          ['preview', 'post', StorageEmptySchema],
          ['cleanup', 'post', StorageEmptySchema],
        ].map(([operation, method, schema]) => [
          `/storage/${operation}`,
          {
            [method as string]: {
              operationId: `storage_${operation}`,
              ...(schema
                ? { requestBody: { required: true, content: json(schema as { $id: string }) } }
                : {}),
              responses: {
                '200': {
                  description: 'Owned storage result; deletion unsupported_host_fence',
                  content: { 'application/json': { schema: { type: 'object' } } },
                },
                '400': errorResponse,
                '401': errorResponse,
                '403': errorResponse,
                '409': errorResponse,
              },
            },
          },
        ]),
      ),
      '/doctor': {
        get: {
          operationId: 'postbox_doctor',
          description: 'Inspect Postbox health and upgrade readiness.',
          parameters: Object.entries(DoctorQuerySchema.properties).map(([name, schema]) => ({
            name,
            in: 'query',
            schema,
          })),
          responses: {
            '200': { description: 'Doctor report', content: json(DoctorReportSchema) },
            '400': errorResponse,
            '401': errorResponse,
            '403': errorResponse,
          },
        },
      },
      '/doctor/repair': {
        post: {
          operationId: 'postbox_doctor_repair',
          description: 'Apply a repair against the report revision.',
          requestBody: { required: true, content: json(DoctorRepairRequestSchema) },
          responses: {
            '200': { description: 'Repair result', content: json(DoctorRepairResultSchema) },
            '400': errorResponse,
            '401': errorResponse,
            '403': errorResponse,
            '409': errorResponse,
          },
        },
      },
      '/crew/drain': {
        get: {
          operationId: 'getCrewDrainStatus',
          description: 'Inspect maintenance drain and upgrade readiness.',
          responses: {
            '200': { description: 'Drain status', content: json(DrainStatusSchema) },
            '401': errorResponse,
            '403': errorResponse,
          },
        },
        post: {
          operationId: 'postbox_crew_drain',
          description: 'Arm, resume, or inspect maintenance drain.',
          requestBody: { content: json(CrewDrainRequestSchema) },
          responses: {
            '200': { description: 'Drain status', content: json(DrainStatusSchema) },
            '400': errorResponse,
            '401': errorResponse,
            '403': errorResponse,
          },
        },
      },
      [PREFLIGHT_PATH]: {
        post: {
          operationId: 'crew_preflight',
          description: PREFLIGHT_DESCRIPTION,
          requestBody: { required: true, content: json(PreflightRequestSchema) },
          responses: {
            '200': {
              description: 'Readiness report, including any blocking checks',
              content: json(PreflightReportSchema),
            },
            '400': errorResponse,
            '401': errorResponse,
            '403': errorResponse,
            '413': errorResponse,
          },
        },
      },
      '/crew/runs/from-thread': {
        post: {
          operationId: 'startCrewFromThread',
          requestBody: { required: true, content: json(StartCrewFromThreadSchema) },
          responses: {
            '201': { description: 'Started with supervision binding status' },
            '400': errorResponse,
            '403': errorResponse,
            '404': errorResponse,
            '409': errorResponse,
          },
        },
      },
      ...inputPaths,
      '/actors': {
        post: {
          operationId: 'registerActor',
          requestBody: { required: true, content: json(RegisterActorSchema) },
          responses: { '201': { description: 'Created', content: json(ActorSchema) } },
        },
        get: {
          operationId: 'listActors',
          responses: {
            '200': {
              description: 'Actor summaries (tenant)',
              content: {
                'application/json': {
                  schema: { type: 'array', items: { $ref: '#/components/schemas/ActorSummary' } },
                },
              },
            },
          },
        },
      },
      '/messages': {
        post: {
          operationId: 'sendMessage',
          requestBody: { required: true, content: json(SendMessageSchema) },
          responses: {
            '201': { description: 'Accepted', content: json(SendResultSchema) },
            '400': errorResponse,
          },
        },
      },
      '/inbox': {
        get: {
          operationId: 'fetchInbox',
          responses: { '200': { description: 'Pending deliveries' } },
        },
      },
      '/crew/projects/registry': {
        get: {
          operationId: 'crewRegistry',
          parameters: [
            { in: 'query', name: 'repoPath', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Active runs', content: json(RegistrySchema) },
            '400': errorResponse,
          },
        },
      },
      '/crew/runs/{id}/tasks/{taskId}/retry': {
        post: {
          operationId: 'retryCrewTask',
          parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
            { in: 'path', name: 'taskId', required: true, schema: { type: 'string' } },
          ],
          requestBody: { required: true, content: json(RetryTaskSchema) },
          responses: {
            '200': { description: 'Recovered task' },
            '400': errorResponse,
            '404': errorResponse,
            '409': errorResponse,
          },
        },
      },
      '/crew/runs/{id}/tasks/{taskId}/recover-review': {
        post: {
          operationId: 'recoverCrewReview',
          parameters: [pathParam('id'), pathParam('taskId')],
          requestBody: { required: true, content: json(ReviewRecoverySchema) },
          responses: {
            '200': { description: 'Recorded review recovery' },
            '400': errorResponse,
            '401': errorResponse,
            '403': errorResponse,
            '404': errorResponse,
            '409': errorResponse,
          },
        },
      },
      '/crew/runs/{id}/overlaps': {
        get: {
          operationId: 'crewOverlaps',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Overlapping runs', content: json(OverlapListSchema) },
            '404': errorResponse,
          },
        },
      },
      '/crew/runs/{id}/territory': {
        put: {
          operationId: 'updateCrewTerritory',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: json(TerritoryUpdateSchema) },
          responses: {
            '200': { description: 'Updated territory' },
            '400': errorResponse,
            '403': errorResponse,
            '409': errorResponse,
          },
        },
      },
      '/crew/runs/{id}/change-requests': {
        post: {
          operationId: 'requestCrewChange',
          parameters: [pathParam('id')],
          requestBody: { required: true, content: json(ChangeRequestSchema) },
          responses: { '200': { description: 'Requested' }, '400': errorResponse },
        },
      },
      '/crew/runs/{id}/amendments': {
        post: {
          operationId: 'amendCrewGraph',
          parameters: [pathParam('id')],
          requestBody: { required: true, content: json(AmendmentSchema) },
          responses: { '200': { description: 'Amended' }, '400': errorResponse },
        },
      },
      '/crew/runs/{id}/change-requests/{requestId}/decision': {
        post: {
          operationId: 'decideCrewChange',
          parameters: [pathParam('id'), pathParam('requestId')],
          requestBody: { required: true, content: json(DecisionSchema) },
          responses: { '200': { description: 'Decided' }, '400': errorResponse },
        },
      },
      '/models': {
        get: {
          operationId: 'listModels',
          responses: {
            '200': { description: 'Selectable models', content: json(ModelsResponseSchema) },
          },
        },
      },
      '/crew/roles': {
        get: {
          operationId: 'listCrewRoles',
          responses: {
            '200': { description: 'Role definitions (tenant)', content: json(RoleListSchema) },
          },
        },
      },
      '/crew/roles/{key}': {
        put: {
          operationId: 'upsertCrewRole',
          requestBody: { required: true, content: json(RoleUpsertSchema) },
          responses: {
            '200': { description: 'Upserted role', content: json(RoleDefinitionSchema) },
            '400': errorResponse,
            '403': errorResponse,
          },
        },
        delete: {
          operationId: 'deleteCrewRole',
          responses: {
            '204': { description: 'Deleted' },
            '403': errorResponse,
            '404': errorResponse,
          },
        },
      },
      '/actors/{actorId}/inbox': {
        get: {
          operationId: 'readActorInbox',
          responses: {
            '200': {
              description: "An actor's inbox items",
              content: {
                'application/json': {
                  schema: { type: 'array', items: { $ref: '#/components/schemas/InboxItemView' } },
                },
              },
            },
            '404': errorResponse,
          },
        },
      },
      '/inbox/ack': {
        post: {
          operationId: 'ackMessages',
          requestBody: { required: true, content: json(AckRequestSchema) },
          responses: {
            '200': { description: 'Ack result', content: json(AckResultSchema) },
            '403': errorResponse,
          },
        },
      },
    },
    components: {
      securitySchemes: {
        ...inputCatalog.components.securitySchemes,
      },
      schemas: {
        ConsultationPreparation: PreparationSchema,
        OrdinaryConsultationExecution: OrdinaryExecutionSchema,
        ProjectConfigUpsert: ProjectConfigUpsertSchema,
        ContextToolStatus: ContextToolStatusSchema,
        CrewDrainRequest: CrewDrainRequestSchema,
        DoctorFinding: DoctorFindingSchema,
        DoctorQuery: DoctorQuerySchema,
        DoctorRepairRequest: DoctorRepairRequestSchema,
        DoctorRepairResult: DoctorRepairResultSchema,
        DoctorReport: DoctorReportSchema,
        DrainStatus: DrainStatusSchema,
        ProcessMemorySummary: ProcessMemorySummarySchema,
        PreflightRequest: PreflightRequestSchema,
        PreflightReport: PreflightReportSchema,
        CrewProjectConfig: CrewProjectConfigSchema,
        ...Object.fromEntries(
          Object.values(consultationOperations).map((op) => [op.schema.$id, op.schema]),
        ),
        StorageAcquire: StorageAcquireSchema,
        StorageRelease: StorageReleaseSchema,
        StorageReconcile: StorageReconcileSchema,
        StoragePin: StoragePinSchema,
        StorageEmpty: StorageEmptySchema,
        TaskOutcome: OutcomeSchema,
        ...Object.fromEntries(
          Object.entries(inputCatalog.components.schemas).map(([name, schema]) => [
            schemaName(name),
            mapCatalog(schema),
          ]),
        ),
        [schemaName('AskRequest')]: mapCatalog(ask),
        [schemaName('OutcomeRequest')]: mapCatalog({
          ...inheritedOutcome,
          properties: {
            ...inheritedOutcome.properties,
            decisions: OutcomeSchema.properties.decisions,
            blocker: {
              ...inheritedOutcome.properties.blocker,
              properties: {
                ...inheritedOutcome.properties.blocker.properties,
                escalationClass: OutcomeSchema.properties.blocker.properties.escalationClass,
                reasonCategory: OutcomeSchema.properties.blocker.properties.reasonCategory,
              },
            },
          },
        }),
        [schemaName('StartRequest')]: mapCatalog({
          ...inheritedStart,
          properties: {
            ...inheritedStart.properties,
            config: {
              ...inheritedStart.properties.config,
              properties: {
                ...inheritedStart.properties.config.properties,
                qualityCheck: StartCrewRunSchema.properties.config.properties.qualityCheck,
                allowRepoQualityCommands:
                  StartCrewRunSchema.properties.config.properties.allowRepoQualityCommands,
              },
            },
          },
        }),
        [schemaName('ReviewRequest')]: mapCatalog({
          ...inheritedReview,
          properties: {
            ...inheritedReview.properties,
            findings: ReviewSubmissionSchema.properties.findings,
          },
        }),
        [schemaName('RunDetail')]: mapCatalog(runDetail),
        CrewReviewRecovery: ReviewRecoverySchema,
        CrewChangeRequest: ChangeRequestSchema,
        CrewAmendment: AmendmentSchema,
        CrewChangeDecision: DecisionSchema,
        Error: ErrorSchema,
        RegisterActor: RegisterActorSchema,
        Actor: ActorSchema,
        SendMessage: SendMessageSchema,
        SendResult: SendResultSchema,
        AckRequest: AckRequestSchema,
        AckResult: AckResultSchema,
        CrewRunSummary: { $ref: '#/components/schemas/CrewInput030RunSummary' },
        ...Object.fromEntries(
          Object.values(supervisionOperations).map(({ schema }) => [schema.$id, schema]),
        ),
        RetryTask: RetryTaskSchema,
        Heartbeat: HeartbeatSchema,
        MissionControlSnapshot: MissionControlSnapshotSchema,
        CrewStatsResponse: CrewStatsResponseSchema,
        RunBoardProjection: RunBoardProjectionSchema,
        TerritoryUpdate: TerritoryUpdateSchema,
        RegistryEntry: RegistryEntrySchema,
        CrewRegistry: RegistrySchema,
        CrewOverlapEntry: OverlapEntrySchema,
        CrewOverlapList: OverlapListSchema,
        ModelsResponse: ModelsResponseSchema,
        RoleDefinition: RoleDefinitionSchema,
        RoleList: RoleListSchema,
        RoleUpsert: RoleUpsertSchema,
        ActorSummary: ActorSummarySchema,
        InboxItemView: InboxItemViewSchema,
      },
    },
  };
}
