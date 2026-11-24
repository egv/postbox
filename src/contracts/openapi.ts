import inputCatalog from '../../specs/030-crew-input-supervision/openapi.json';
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
  RetryTaskSchema,
  TerritoryUpdateSchema,
  RegistryEntrySchema,
  RegistrySchema,
  OverlapEntrySchema,
  OverlapListSchema,
  ChangeRequestSchema,
  AmendmentSchema,
  DecisionSchema,
  RoleDefinitionSchema,
  RoleListSchema,
  RoleUpsertSchema,
} from './crew';
import { ModelsResponseSchema } from './models';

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
        ...Object.fromEntries(
          Object.entries(inputCatalog.components.schemas).map(([name, schema]) => [
            schemaName(name),
            mapCatalog(schema),
          ]),
        ),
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
