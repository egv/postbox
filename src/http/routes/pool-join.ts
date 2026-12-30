import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { poolInviteContract } from '../../contracts/runner-pool';
import { sharedCorrelationId } from '../../contracts/shared';
import type { ToolDef } from '../../mcp/tools/registry';
import type { PoolInvitesService } from '../../services/pool-invites';
import { applyPrivateNoStoreHeaders } from './portal-http';

function readBearer({ headers }: FastifyRequest): string | undefined {
  const authorization = headers.authorization;
  return authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : undefined;
}

function readCorrelation(request: FastifyRequest): void {
  if (request.body && typeof request.body === 'object' && 'correlationId' in request.body) {
    const correlationId = sharedCorrelationId(request.body.correlationId);
    if (correlationId) request.correlationId = correlationId;
  }
}

/** Local rejection recovery is available on both shared and pool coordinators. */
export function registerAssignmentFailureRoute(
  app: FastifyInstance,
  service: Pick<PoolInvitesService, 'reportAssignmentFailure'>,
): void {
  const contract = poolInviteContract.assignmentFailure;
  if (app.hasRoute({ method: 'POST', url: contract.path })) return;
  app.post(
    contract.path,
    {
      onRequest: async (_request, reply) => {
        applyPrivateNoStoreHeaders(reply);
      },
      schema: { response: { 200: contract.outputSchema } },
    },
    async (request) => {
      readCorrelation(request);
      return service.reportAssignmentFailure(readBearer(request), request.body);
    },
  );
}

export function registerPoolJoinRoutes(app: FastifyInstance, service: PoolInvitesService): void {
  const claimPath = '/v1/shared/claims';
  const reviewPath = '/v1/shared/reviews';
  app.addHook('preHandler', (request, _reply, done) => {
    const path = request.routeOptions.url;
    if (request.method === 'POST' && (path === claimPath || path === reviewPath)) {
      readCorrelation(request);
      const bearer = readBearer(request);
      if (path === claimPath) service.enforceClaimEligibility(bearer, request.body);
      else service.enforceReviewPublication(bearer, request.body);
    }
    done();
  });
  app.addHook('onSend', async (request, reply, payload) => {
    if (
      request.method === 'POST' &&
      request.routeOptions.url === reviewPath &&
      reply.statusCode === 200
    )
      service.retireReviewedPublication(request.body);
    return payload;
  });
  const privateResponse = {
    onRequest: async (_request: FastifyRequest, reply: FastifyReply) => {
      applyPrivateNoStoreHeaders(reply);
    },
  };
  app.post(
    poolInviteContract.create.path,
    { ...privateResponse, schema: { response: { 201: poolInviteContract.create.outputSchema } } },
    async (request, reply) => {
      readCorrelation(request);
      const result = service.create(readBearer(request), request.body);
      return reply.status(201).send(result);
    },
  );
  app.post(
    poolInviteContract.join.path,
    { ...privateResponse, schema: { response: { 201: poolInviteContract.join.outputSchema } } },
    async (request, reply) => {
      readCorrelation(request);
      const result = await service.join(request.body);
      return reply.status(201).send(result);
    },
  );
  const quota = poolInviteContract.quotaRelease;
  app.post(
    quota.path,
    { ...privateResponse, schema: { response: { 200: quota.outputSchema } } },
    async (request) => {
      readCorrelation(request);
      return service.releaseQuota(readBearer(request), request.body);
    },
  );
  registerAssignmentFailureRoute(app, service);
  const planningAuthority = poolInviteContract.planningAuthority;
  app.post(
    planningAuthority.path,
    { ...privateResponse, schema: { response: { 200: planningAuthority.outputSchema } } },
    async (request) => {
      readCorrelation(request);
      return service.planningAuthority(readBearer(request), request.body);
    },
  );
  const gitState = poolInviteContract.gitState;
  app.post(
    gitState.path,
    { ...privateResponse, schema: { response: { 200: gitState.outputSchema } } },
    async (request) => {
      readCorrelation(request);
      return service.gitState(readBearer(request), request.body);
    },
  );
  const runCharter = poolInviteContract.runCharter;
  app.post(
    runCharter.path,
    { ...privateResponse, schema: { response: { 200: runCharter.outputSchema } } },
    async (request) => {
      readCorrelation(request);
      return service.runCharter(readBearer(request), request.body);
    },
  );
  const publication = poolInviteContract.publication;
  app.post(
    publication.path,
    { ...privateResponse, schema: { response: { 200: publication.outputSchema } } },
    async (request) => {
      readCorrelation(request);
      return service.publication(readBearer(request), request.body);
    },
  );
  const upload = poolInviteContract.artifactUpload;
  app.post(
    upload.path,
    {
      ...privateResponse,
      bodyLimit: upload.bodyLimit,
      schema: { response: { 200: upload.outputSchema } },
    },
    async (request) => {
      readCorrelation(request);
      return service.uploadArtifacts(readBearer(request), request.body);
    },
  );
  const verificationBundleUpload = poolInviteContract.verificationBundleUpload;
  app.post(
    verificationBundleUpload.path,
    {
      ...privateResponse,
      bodyLimit: verificationBundleUpload.bodyLimit,
      schema: { response: { 200: verificationBundleUpload.outputSchema } },
    },
    async (request) => {
      readCorrelation(request);
      return service.uploadVerificationBundle(readBearer(request), request.body);
    },
  );
  const verificationBundleRead = poolInviteContract.verificationBundleRead;
  app.post(
    verificationBundleRead.path,
    {
      ...privateResponse,
      schema: { response: { 200: verificationBundleRead.outputSchema } },
    },
    async (request) => {
      readCorrelation(request);
      return service.readVerificationBundle(readBearer(request), request.body);
    },
  );
  const artifact = poolInviteContract.artifactRead;
  app.get(artifact.path, privateResponse, async (request, reply) =>
    applyPrivateNoStoreHeaders(reply, { nosniff: true })
      .type(artifact.contentType)
      .send(await service.readArtifact(request.params)),
  );
  app.get(poolInviteContract.installer.path, privateResponse, async (request, reply) => {
    const script = service.installer(request.params);
    const clientId = service.githubClientId();
    if (clientId) void reply.header('X-Postbox-GitHub-Client-ID', clientId);
    return applyPrivateNoStoreHeaders(reply, { nosniff: true })
      .type(poolInviteContract.installer.contentType)
      .send(script);
  });
}

/** Opt-in tools for a coordinator with runner pool onboarding configured. */
export function createPoolJoinTools(service: PoolInvitesService): ToolDef[] {
  const {
    create,
    join,
    quotaRelease,
    assignmentFailure,
    planningAuthority,
    gitState,
    runCharter,
    publication,
    artifactUpload,
    verificationBundleUpload,
    verificationBundleRead,
  } = poolInviteContract;
  return [
    {
      name: create.tool,
      description: create.description,
      inputSchema: create.inputSchema,
      handler: (_services, ctx, args) => service.create(ctx.sharedBearer, args),
    },
    {
      name: join.tool,
      description: join.description,
      inputSchema: join.inputSchema,
      handler: (_services, _ctx, args) => service.join(args),
    },
    {
      name: quotaRelease.tool,
      description: quotaRelease.description,
      inputSchema: quotaRelease.inputSchema,
      handler: (_services, ctx, args) => service.releaseQuota(ctx.sharedBearer, args),
    },
    {
      name: assignmentFailure.tool,
      description: assignmentFailure.description,
      inputSchema: assignmentFailure.inputSchema,
      handler: (_services, ctx, args) => service.reportAssignmentFailure(ctx.sharedBearer, args),
    },
    {
      name: planningAuthority.tool,
      description: planningAuthority.description,
      inputSchema: planningAuthority.inputSchema,
      handler: (_services, ctx, args) => service.planningAuthority(ctx.sharedBearer, args),
    },
    {
      name: gitState.tool,
      description: gitState.description,
      inputSchema: gitState.inputSchema,
      handler: (_services, ctx, args) => service.gitState(ctx.sharedBearer, args),
    },
    {
      name: runCharter.tool,
      description: runCharter.description,
      inputSchema: runCharter.inputSchema,
      handler: (_services, ctx, args) => service.runCharter(ctx.sharedBearer, args),
    },
    {
      name: publication.tool,
      description: publication.description,
      inputSchema: publication.inputSchema,
      handler: (_services, ctx, args) => service.publication(ctx.sharedBearer, args),
    },
    {
      name: artifactUpload.tool,
      description: artifactUpload.description,
      inputSchema: artifactUpload.inputSchema,
      handler: (_services, ctx, args) => service.uploadArtifacts(ctx.sharedBearer, args),
    },
    {
      name: verificationBundleUpload.tool,
      description: verificationBundleUpload.description,
      inputSchema: verificationBundleUpload.inputSchema,
      handler: (_services, ctx, args) => service.uploadVerificationBundle(ctx.sharedBearer, args),
    },
    {
      name: verificationBundleRead.tool,
      description: verificationBundleRead.description,
      inputSchema: verificationBundleRead.inputSchema,
      handler: (_services, ctx, args) => service.readVerificationBundle(ctx.sharedBearer, args),
    },
  ];
}
