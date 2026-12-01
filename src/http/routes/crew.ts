import { projectConfigView, updateProjectConfig } from '../../services/project-settings';
import { preservingConfigOperation } from '../../../specs/031-advisor-council/schemas';
import { inputOperations } from '../../contracts/crew-input-schemas';
import { InputError } from '../../contracts/crew-input';
import { inputAuth, protectedHttp } from '../input-auth';
import { Value } from '@sinclair/typebox/value';
import type { TSchema } from '@sinclair/typebox';
import { PostboxError } from '../../domain/errors';
import type { FastifyInstance } from 'fastify';
import {
  GuidanceSchema,
  RetryTaskSchema,
  ReviewRecoverySchema,
  type ReviewRecoveryInput,
  type RetryTaskInput,
  TerritoryUpdateSchema,
  type TerritoryUpdateInput,
  ChangeRequestSchema,
  AmendmentSchema,
  DecisionSchema,
  type ChangeRequestInput,
  type AmendmentInput,
  type DecisionInput,
  OutcomeSchema,
  PlanSubmissionSchema,
  ProjectConfigUpsertSchema,
  ReviewSubmissionSchema,
  RoleUpsertSchema,
  StartCrewFromThreadSchema,
  StartCrewRunSchema,
  type OutcomeInput,
  type PlanSubmissionInput,
  type ProjectConfigUpsertInput,
  type RoleUpsertInput,
  type ReviewSubmissionInput,
  type StartCrewFromThreadInput,
  type StartCrewRunInput,
} from '../../contracts/crew';
import type { Services } from '../../services/container';
import { crewRunView } from '../../services/crew';
import { requireCaller, resolveAuth, resolveSupervisorAuth } from '../auth';
import { supervisionOperations } from '../../../specs/029-owned-followthrough/schemas';
import { supervisorForbidden } from '../../services/supervisor-proof';

function strictBody(schema: TSchema) {
  return (request: { body: unknown }, _reply: unknown, done: (error?: Error) => void): void => {
    done(
      Value.Check(schema, request.body)
        ? undefined
        : new PostboxError('INVALID_BODY', 'invalid request body'),
    );
  };
}

export function registerCrewRoutes(app: FastifyInstance, services: Services): void {
  for (const operation of inputOperations)
    app.post(`/crew/input/${operation}`, { bodyLimit: 32_768 }, (request) => {
      const auth = inputAuth(services, request);
      return services.crew.input.call(operation, requireCaller(auth), auth, request.body);
    });
  for (const [operation, contract] of Object.entries(supervisionOperations)) {
    const name = operation as keyof typeof supervisionOperations;
    app.post(
      `/crew/supervision/${contract.path}`,
      {
        schema: { body: contract.schema },
        // Fastify's default removeAdditional can strip a valid field while
        // visiting a different branch of the advance action union.
        validatorCompiler: () => (body) => Value.Check(contract.schema, body),
      },
      (request) => {
        const auth = resolveSupervisorAuth(services, request);
        return services.crew.supervision[name](
          requireCaller(auth),
          auth.supervisorProof,
          request.body,
        );
      },
    );
  }

  app.post<{ Body: StartCrewRunInput }>(
    '/crew/runs',
    { schema: { body: StartCrewRunSchema } },
    async (request, reply) => {
      services.crew.assertStartAdmission();
      const auth = resolveSupervisorAuth(services, request);
      if (request.headers['x-postbox-member-proof'] !== undefined)
        throw new InputError('FORBIDDEN');
      const run = await services.crew.start(
        requireCaller(auth),
        request.body,
        auth.supervisorProof,
      );
      services.crew.assertStartAdmission();
      void reply
        .status(201)
        .send(services.crew.supervision.startView(run, request.body.supervision));
    },
  );

  // Feature 012 (FR-002): start a crew for a bb thread's own repo. The engine
  // resolves the repo from the thread id (ThreadResolver, which validates the id
  // and confines the path), then delegates to the same CrewService.start — this
  // handler holds no start logic of its own. `workers` maps to
  // config.workerConcurrency, `isolation` to workingContext.isolation (each
  // omitted when unset so the 010 file config / defaults still apply). An
  // unknown/unresolvable thread surfaces the resolver's typed PostboxError; an
  // empty brief is rejected by schema validation (nothing starts).
  app.post<{ Body: StartCrewFromThreadInput }>(
    '/crew/runs/from-thread',
    { schema: { body: StartCrewFromThreadSchema } },
    async (request, reply) => {
      services.crew.assertStartAdmission();
      const auth = resolveSupervisorAuth(services, request);
      const caller = requireCaller(auth);
      const { threadId, brief, workers, isolation, supervision } = request.body;
      if (request.headers['x-postbox-member-proof'] !== undefined)
        throw new InputError('FORBIDDEN');
      if (services.crew.input.native && auth.supervisorProof !== undefined) {
        const run = await services.crew.startFromNativeThread(
          caller,
          threadId,
          request.body,
          auth.supervisorProof,
          services.threadResolver,
        );
        return reply.status(201).send(services.crew.supervision.startView(run, supervision));
      }
      const startingOrigin = services.crew.supervision.startOrigin(
        caller,
        supervision,
        auth.supervisorProof,
      );
      if (startingOrigin && startingOrigin.threadId !== threadId) throw supervisorForbidden();
      // The thread resolves both its repo AND its bb project id — the latter is
      // what `bb thread spawn --project` needs, so a chat-started crew needs no
      // flag (the project is authoritative from the calling thread).
      const { repoPath, projectId, defaultHost } = await services.threadResolver.resolve(threadId);
      services.crew.assertStartAdmission();
      const currentOrigin = services.crew.supervision.startOrigin(
        caller,
        supervision,
        auth.supervisorProof,
      );
      if (currentOrigin && projectId && currentOrigin.projectId !== projectId)
        throw supervisorForbidden();
      const run = await services.crew.start(
        caller,
        {
          brief,
          supervision,
          workingContext: {
            repoPath,
            ...(isolation ? { isolation } : {}),
            ...(projectId ? { bbProject: projectId } : {}),
            ...(defaultHost ? { defaultHost } : {}),
          },
          ...(workers ? { config: { workerConcurrency: workers } } : {}),
        },
        auth.supervisorProof,
      );
      services.crew.assertStartAdmission();
      void reply.status(201).send(services.crew.supervision.startView(run, supervision));
    },
  );

  app.get<{ Querystring: { repoPath?: string } }>('/crew/projects/registry', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    if (!request.query.repoPath)
      return reply
        .status(400)
        .send({ code: 'INVALID_BODY', message: 'repoPath query is required' });
    return reply.send(services.crew.registry(caller, request.query.repoPath));
  });
  app.get<{ Params: { id: string } }>('/crew/runs/:id/overlaps', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    return reply.send(services.crew.overlaps(caller, request.params.id));
  });
  app.put<{ Params: { id: string }; Body: TerritoryUpdateInput }>(
    '/crew/runs/:id/territory',
    { schema: { body: TerritoryUpdateSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      return reply.send({
        territory: services.crew.setTerritory(caller, request.params.id, request.body.territory),
      });
    },
  );

  app.get('/crew/runs', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    void reply.status(200).send(services.crew.listRuns(caller));
  });

  // Feature 006 (FR-002): manage the per-tenant GLOBAL role definitions the
  // orchestrator draws on. PostboxError codes map to HTTP status via the shared
  // error handler. (Feature 010 FR-005: per-project role overrides now live in
  // the repo's .postbox/crew.yaml, not a DB scope — these routes are global only.)
  app.get('/crew/roles', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    void reply.status(200).send({ roles: services.crewRoles.list(caller.tenantId) });
  });

  app.put<{ Params: { key: string }; Body: RoleUpsertInput }>(
    '/crew/roles/:key',
    { schema: { body: RoleUpsertSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const role = services.crewRoles.upsert(caller.tenantId, {
        key: request.params.key,
        label: request.body.label,
        kind: request.body.kind,
        description: request.body.description,
        prompt: request.body.prompt,
        model: request.body.model,
        tags: request.body.tags,
        ...(request.body.host !== undefined && request.body.host !== null
          ? { host: request.body.host }
          : {}),
      });
      void reply.status(200).send(role);
    },
  );

  app.delete<{ Params: { key: string } }>('/crew/roles/:key', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    services.crewRoles.delete(caller.tenantId, request.params.key);
    void reply.status(204).send();
  });

  // Feature 010 (FR-003): the per-project crew config lives in the repo at
  // <repo>/.postbox/crew.yaml — the single source of truth. GET returns the parsed
  // file plus the merged effective roles the panel shows; PUT validates and writes
  // the file (an uncommitted change the operator commits). These replace the 009
  // DB-backed project-settings + project-scoped role routes.
  app.get<{ Querystring: { repoPath?: string; withRoleBaseline?: string } }>(
    '/crew/projects/config',
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const repoPath = request.query.repoPath;
      if (!repoPath) {
        void reply
          .status(400)
          .send({ code: 'INVALID_BODY', message: 'repoPath query is required' });
        return;
      }
      void reply
        .status(200)
        .send(
          projectConfigView(
            services,
            caller.tenantId,
            repoPath,
            request.query.withRoleBaseline === '1',
          ),
        );
    },
  );

  app.put<{ Body: ProjectConfigUpsertInput }>(
    '/crew/projects/config',
    { schema: { body: ProjectConfigUpsertSchema }, validatorCompiler: () => () => true },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      void reply.status(200).send(updateProjectConfig(services, caller, request.body));
    },
  );
  app.post<{ Body: ProjectConfigUpsertInput }>(
    preservingConfigOperation.path,
    { schema: { body: ProjectConfigUpsertSchema }, validatorCompiler: () => () => true },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      void reply.status(200).send(updateProjectConfig(services, caller, request.body, true));
    },
  );

  // Feature 003: resolve a crew member by its bb thread id (identity for agent tools).
  app.get<{ Params: { threadId: string } }>(
    '/crew/members/by-thread/:threadId',
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const member = services.crew.memberByThreadId(caller, request.params.threadId);
      if (!member) {
        void reply.status(404).send({ code: 'NOT_FOUND', message: 'no crew member for thread' });
        return;
      }
      void reply.status(200).send({
        id: member.id,
        role: member.role,
        crewRunId: member.crewRunId,
        state: member.state,
      });
    },
  );

  app.get<{ Params: { id: string } }>('/crew/runs/:id', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    void reply.status(200).send(crewRunView(services.crew.getRunDetail(caller, request.params.id)));
  });

  // Feature 004: the run's activity timeline (the panel's conversation view).
  app.get<{ Params: { id: string } }>('/crew/runs/:id/activity', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    void reply.status(200).send(services.crew.listActivity(caller, request.params.id));
  });

  app.post<{ Params: { id: string } }>('/crew/runs/:id/cancel', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    services.crew.cancel(caller, request.params.id);
    void reply.status(202).send({ ok: true });
  });

  app.post<{ Params: { id: string } }>('/crew/runs/:id/pause', (request, reply) => {
    const auth = inputAuth(services, request);
    if (auth.member !== undefined) throw new InputError('FORBIDDEN');
    const caller = requireCaller(auth);
    services.crew.pause(caller, request.params.id, auth.owner);
    void reply.status(202).send({ ok: true });
  });

  app.post<{ Params: { id: string } }>('/crew/runs/:id/resume', async (request, reply) => {
    const auth = inputAuth(services, request);
    if (auth.member !== undefined) throw new InputError('FORBIDDEN');
    const caller = requireCaller(auth);
    await services.crew.resume(caller, request.params.id, auth.owner);
    void reply.status(202).send({ ok: true });
  });

  app.post<{ Params: { id: string }; Body: { guidance: string } }>(
    '/crew/runs/:id/guidance',
    { schema: { body: GuidanceSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      services.crew.steer(caller, request.params.id, request.body.guidance);
      void reply.status(202).send({ ok: true });
    },
  );

  app.put<{ Params: { id: string }; Body: PlanSubmissionInput }>(
    '/crew/runs/:id/plan',
    {
      schema: { body: PlanSubmissionSchema },
      preValidation: (request, reply, done) => {
        if (protectedHttp(services, request))
          return strictBody(PlanSubmissionSchema)(request, reply, done);
        done();
      },
    },
    async (request, reply) => {
      const auth = inputAuth(services, request);
      if (auth.owner !== undefined) throw new InputError('FORBIDDEN');
      const caller = requireCaller(auth);
      await services.crew.submitPlan(
        caller,
        request.params.id,
        request.body.tasks,
        auth.member,
        request.body.inputContinuationId,
      );
      void reply.status(200).send({ ok: true });
    },
  );

  app.post<{ Params: { id: string } }>('/crew/runs/:id/tasks/claim', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    const task = services.crew.claimTask(caller, request.params.id);
    if (!task) {
      void reply.status(204).send();
      return;
    }
    void reply.status(200).send({
      id: task.id,
      description: task.description,
      attempt: task.attempt,
      ...(task.reviewFeedback ? { reviewFeedback: task.reviewFeedback } : {}),
      ...(task.decisions ? { decisions: task.decisions } : {}),
      ...(task.isStepbackRound !== undefined ? { isStepbackRound: task.isStepbackRound } : {}),
      ...(task.stepbackBaseSha !== undefined ? { stepbackBaseSha: task.stepbackBaseSha } : {}),
      ...(task.diagnosis !== undefined ? { diagnosis: task.diagnosis } : {}),
      ...(task.keepFindings !== undefined ? { keepFindings: task.keepFindings } : {}),
      ...(task.origin ? { origin: task.origin } : {}),
    });
  });

  app.post<{ Params: { id: string; taskId: string }; Body: ReviewRecoveryInput }>(
    '/crew/runs/:id/tasks/:taskId/recover-review',
    { schema: { body: ReviewRecoverySchema }, preValidation: strictBody(ReviewRecoverySchema) },
    async (request, reply) =>
      reply.send(
        await services.crew.recoverReview(
          requireCaller(resolveAuth(services, request)),
          request.params.id,
          request.params.taskId,
          request.body,
        ),
      ),
  );

  app.post<{ Params: { id: string; taskId: string }; Body: RetryTaskInput }>(
    '/crew/runs/:id/tasks/:taskId/retry',
    { schema: { body: RetryTaskSchema }, preValidation: strictBody(RetryTaskSchema) },
    async (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      return reply.send(
        await services.crew.retryTask(
          caller,
          request.params.id,
          request.params.taskId,
          request.body.guidance,
          request.body.description,
          {
            key: request.body.key,
            expectedRevision: request.body.expectedRevision,
            autoResume: request.body.autoResume,
          },
        ),
      );
    },
  );

  app.post<{ Params: { id: string; taskId: string }; Body: OutcomeInput }>(
    '/crew/runs/:id/tasks/:taskId/outcome',
    { schema: { body: OutcomeSchema }, preValidation: strictBody(OutcomeSchema) },
    async (request, reply) => {
      const auth = inputAuth(services, request);
      if (auth.owner !== undefined) throw new InputError('FORBIDDEN');
      const caller = requireCaller(auth);
      await services.crew.reportOutcome(
        caller,
        request.params.id,
        request.params.taskId,
        request.body.outcome,
        request.body.blocker,
        request.body.note,
        request.body.expectedAttempt,
        auth.member,
        request.body.inputContinuationId,
        request.body.decisions,
        services.threadResolver,
      );
      void reply.status(200).send({ ok: true });
    },
  );

  app.post<{ Params: { id: string }; Body: ChangeRequestInput }>(
    '/crew/runs/:id/change-requests',
    { schema: { body: ChangeRequestSchema }, preValidation: strictBody(ChangeRequestSchema) },
    async (request, reply) => {
      const result = await services.crew.requestChange(
        requireCaller(resolveAuth(services, request)),
        request.params.id,
        request.body,
      );
      void reply.status(200).send(result);
    },
  );
  app.post<{ Params: { id: string }; Body: AmendmentInput }>(
    '/crew/runs/:id/amendments',
    { schema: { body: AmendmentSchema }, preValidation: strictBody(AmendmentSchema) },
    async (request, reply) => {
      const result = await services.crew.amendGraph(
        requireCaller(resolveAuth(services, request)),
        request.params.id,
        request.body,
      );
      void reply.status(200).send(result);
    },
  );
  app.post<{ Params: { id: string; requestId: string }; Body: DecisionInput }>(
    '/crew/runs/:id/change-requests/:requestId/decision',
    { schema: { body: DecisionSchema }, preValidation: strictBody(DecisionSchema) },
    async (request, reply) => {
      const result = await services.crew.decideChange(
        requireCaller(resolveAuth(services, request)),
        request.params.id,
        request.params.requestId,
        request.body,
      );
      void reply.status(200).send(result);
    },
  );

  app.post<{ Params: { id: string; taskId: string }; Body: ReviewSubmissionInput }>(
    '/crew/runs/:id/tasks/:taskId/reviews',
    { schema: { body: ReviewSubmissionSchema }, preValidation: strictBody(ReviewSubmissionSchema) },
    async (request, reply) => {
      const auth = inputAuth(services, request);
      if (auth.owner !== undefined) throw new InputError('FORBIDDEN');
      const caller = requireCaller(auth);
      const task = await services.crew.submitReview(
        caller,
        request.params.id,
        request.params.taskId,
        request.body.decision,
        request.body.feedback,
        request.body.expectedAttempt,
        auth.member,
        request.body.inputContinuationId,
        request.body.findings,
      );
      void reply.status(200).send({ id: task.id, state: task.state, attempt: task.attempt });
    },
  );
}
