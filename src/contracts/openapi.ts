import { preservingConfigOperation } from '../../specs/031-advisor-council/schemas';
import { PreparationSchema } from '../../specs/031-advisor-council/schemas';
import {
  allConsultationOperations as consultationOperations,
  isExecutionOperation,
  OrdinaryExecutionSchema,
} from '../../specs/031-advisor-council/ordinary-schemas';
import { supervisionOperations } from '../../specs/029-owned-followthrough/schemas';
import { ActorSchema, ErrorSchema, RegisterActorSchema } from './common';
import {
  AckRequestSchema,
  AckResultSchema,
  ActorSummarySchema,
  InboxItemViewSchema,
  SendMessageSchema,
  SendResultSchema,
} from './messaging';
import {
  CrewRunSummarySchema,
  ProjectConfigUpsertSchema,
  CrewProjectConfigSchema,
  StartCrewRunSchema,
  StartCrewFromThreadSchema,
  RetryTaskSchema,
  TerritoryUpdateSchema,
  RegistryEntrySchema,
  RegistrySchema,
  OverlapEntrySchema,
  OverlapListSchema,
  OutcomeSchema,
  ReviewSubmissionSchema,
  ChangeRequestSchema,
  AmendmentSchema,
  DecisionSchema,
  RoleDefinitionSchema,
  RoleListSchema,
  RoleUpsertSchema,
} from './crew';
import { ModelsResponseSchema } from './models';

/**
 * Assemble the OpenAPI document from the single TypeBox schema source. The HTTP
 * routes and the MCP tools both derive from these same schemas, so this document
 * is a faithful description of both transports (Principle I). It grows as routes
 * are added per user story.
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

  return {
    openapi: '3.1.0',
    info: { title: 'Postbox API', version: '0.1.0' },
    servers: [{ url: 'http://localhost:7000/v1' }],
    paths: {
      ...supervisionPaths,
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
      '/crew/runs': {
        post: {
          operationId: 'startCrewRun',
          requestBody: { required: true, content: json(StartCrewRunSchema) },
          responses: {
            '201': { description: 'Started with supervision binding status' },
            '400': errorResponse,
            '403': errorResponse,
            '409': errorResponse,
          },
        },
        get: {
          operationId: 'listCrewRuns',
          responses: {
            '200': {
              description: 'Crew run summaries (tenant)',
              content: {
                'application/json': {
                  schema: { type: 'array', items: { $ref: '#/components/schemas/CrewRunSummary' } },
                },
              },
            },
          },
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
      '/crew/runs/{id}/tasks/{taskId}/outcome': {
        post: {
          operationId: 'reportCrewOutcome',
          parameters: [pathParam('id'), pathParam('taskId')],
          requestBody: { required: true, content: json(OutcomeSchema) },
          responses: { '200': { description: 'Reported' }, '400': errorResponse },
        },
      },
      '/crew/runs/{id}/tasks/{taskId}/reviews': {
        post: {
          operationId: 'submitCrewReview',
          parameters: [pathParam('id'), pathParam('taskId')],
          requestBody: { required: true, content: json(ReviewSubmissionSchema) },
          responses: {
            '200': { description: 'Reviewed' },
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
        supervisorProof: { type: 'apiKey', in: 'header', name: 'x-postbox-supervisor-proof' },
      },
      schemas: {
        ConsultationPreparation: PreparationSchema,
        OrdinaryConsultationExecution: OrdinaryExecutionSchema,
        ProjectConfigUpsert: ProjectConfigUpsertSchema,
        CrewProjectConfig: CrewProjectConfigSchema,
        ...Object.fromEntries(
          Object.values(consultationOperations).map((op) => [op.schema.$id, op.schema]),
        ),
        TaskOutcome: OutcomeSchema,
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
        CrewRunSummary: CrewRunSummarySchema,
        StartCrewRun: StartCrewRunSchema,
        StartCrewFromThread: StartCrewFromThreadSchema,
        ...Object.fromEntries(
          Object.values(supervisionOperations).map(({ schema }) => [schema.$id, schema]),
        ),
        ReviewSubmission: ReviewSubmissionSchema,
        RetryTask: RetryTaskSchema,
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
