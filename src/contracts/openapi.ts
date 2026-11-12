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
  OutcomeSchema,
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

  return {
    openapi: '3.1.0',
    info: { title: 'Postbox API', version: '0.1.0' },
    servers: [{ url: 'http://localhost:7000/v1' }],
    paths: {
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
      '/crew/runs/{id}/tasks/{taskId}/outcome': {
        post: {
          operationId: 'reportCrewOutcome',
          parameters: [pathParam('id'), pathParam('taskId')],
          requestBody: { required: true, content: json(OutcomeSchema) },
          responses: { '200': { description: 'Reported' }, '400': errorResponse },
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
      schemas: {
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
