import type { FastifyInstance } from 'fastify';
import {
  GuidanceSchema,
  OutcomeSchema,
  PlanSubmissionSchema,
  ReviewSubmissionSchema,
  RoleUpsertSchema,
  StartCrewRunSchema,
  type OutcomeInput,
  type PlanSubmissionInput,
  type ReviewSubmissionInput,
  type RoleUpsertInput,
  type StartCrewRunInput,
} from '../../contracts/crew';
import type { Services } from '../../services/container';
import { crewRunView } from '../../services/crew';
import { requireCaller, resolveAuth } from '../auth';

export function registerCrewRoutes(app: FastifyInstance, services: Services): void {
  app.post<{ Body: StartCrewRunInput }>(
    '/crew/runs',
    { schema: { body: StartCrewRunSchema } },
    async (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const run = await services.crew.start(caller, request.body);
      void reply.status(201).send({ id: run.id, state: run.state, createdAt: run.createdAt });
    },
  );

  app.get('/crew/runs', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    void reply.status(200).send(services.crew.listRuns(caller));
  });

  // Feature 006 (FR-002): manage the per-tenant role definitions the orchestrator
  // draws on. PostboxError codes map to HTTP status via the shared error handler.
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
      });
      void reply.status(200).send(role);
    },
  );

  app.delete<{ Params: { key: string } }>('/crew/roles/:key', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    services.crewRoles.delete(caller.tenantId, request.params.key);
    void reply.status(204).send();
  });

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
    const caller = requireCaller(resolveAuth(services, request));
    services.crew.pause(caller, request.params.id);
    void reply.status(202).send({ ok: true });
  });

  app.post<{ Params: { id: string } }>('/crew/runs/:id/resume', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    services.crew.resume(caller, request.params.id);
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
    { schema: { body: PlanSubmissionSchema } },
    async (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      await services.crew.submitPlan(caller, request.params.id, request.body.tasks);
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
    void reply
      .status(200)
      .send({ id: task.id, description: task.description, attempt: task.attempt });
  });

  app.post<{ Params: { id: string; taskId: string }; Body: OutcomeInput }>(
    '/crew/runs/:id/tasks/:taskId/outcome',
    { schema: { body: OutcomeSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      services.crew.reportOutcome(
        caller,
        request.params.id,
        request.params.taskId,
        request.body.outcome,
      );
      void reply.status(200).send({ ok: true });
    },
  );

  app.post<{ Params: { id: string; taskId: string }; Body: ReviewSubmissionInput }>(
    '/crew/runs/:id/tasks/:taskId/reviews',
    { schema: { body: ReviewSubmissionSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const task = services.crew.submitReview(
        caller,
        request.params.id,
        request.params.taskId,
        request.body.decision,
        request.body.feedback,
      );
      void reply.status(200).send({ id: task.id, state: task.state, attempt: task.attempt });
    },
  );
}
