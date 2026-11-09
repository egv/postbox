import type { FastifyInstance } from 'fastify';
import {
  GuidanceSchema,
  OutcomeSchema,
  PlanSubmissionSchema,
  ProjectSettingsUpsertSchema,
  ReviewSubmissionSchema,
  RoleUpsertSchema,
  StartCrewRunSchema,
  type OutcomeInput,
  type PlanSubmissionInput,
  type ProjectSettingsUpsertInput,
  type ProjectSettingsView,
  type RoleUpsertInput,
  type ReviewSubmissionInput,
  type StartCrewRunInput,
} from '../../contracts/crew';
import type { ProjectSettings } from '../../domain/types';
import type { Services } from '../../services/container';
import { crewRunView } from '../../services/crew';
import { requireCaller, resolveAuth } from '../auth';

/** Shape a stored/defaulted project row for the API, folding in the effective max. */
function projectView(services: Services, project: ProjectSettings): ProjectSettingsView {
  return {
    projectPath: project.projectPath,
    maxParallelWorkers: project.maxParallelWorkers,
    effectiveMaxWorkers: services.crewProjects.effectiveMaxWorkers(project),
  };
}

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
  // Feature 009 (FR-001/FR-004): an optional `projectPath` scopes the request —
  // GET returns the merged/effective roles for that project (global unless
  // overridden); PUT/DELETE write/revert at that scope. Absent = global (today).
  app.get<{ Querystring: { projectPath?: string } }>('/crew/roles', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    const projectPath = request.query.projectPath;
    const roles = projectPath
      ? services.crewRoles.resolveForProject(
          caller.tenantId,
          services.crewProjects.canonicalize(projectPath),
        )
      : services.crewRoles.list(caller.tenantId);
    void reply.status(200).send({ roles });
  });

  app.put<{
    Params: { key: string };
    Querystring: { projectPath?: string };
    Body: RoleUpsertInput;
  }>('/crew/roles/:key', { schema: { body: RoleUpsertSchema } }, (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    const projectPath = request.query.projectPath
      ? services.crewProjects.canonicalize(request.query.projectPath)
      : '';
    const role = services.crewRoles.upsert(
      caller.tenantId,
      {
        key: request.params.key,
        label: request.body.label,
        kind: request.body.kind,
        description: request.body.description,
        prompt: request.body.prompt,
        model: request.body.model,
        tags: request.body.tags,
      },
      projectPath,
    );
    void reply.status(200).send(role);
  });

  app.delete<{ Params: { key: string }; Querystring: { projectPath?: string } }>(
    '/crew/roles/:key',
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const projectPath = request.query.projectPath
        ? services.crewProjects.canonicalize(request.query.projectPath)
        : '';
      services.crewRoles.delete(caller.tenantId, request.params.key, projectPath);
      void reply.status(204).send();
    },
  );

  // Feature 009 (FR-002/FR-004 backend): per-project settings keyed by canonical
  // repo path. GET lists known projects (the Settings scope picker); GET/PUT read
  // and write a project's max_parallel_workers.
  app.get('/crew/projects', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    const projects = services.crewProjects
      .list(caller.tenantId)
      .map((p) => projectView(services, p));
    void reply.status(200).send({ projects });
  });

  app.get<{ Querystring: { projectPath?: string } }>(
    '/crew/projects/settings',
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const projectPath = request.query.projectPath;
      if (!projectPath) {
        void reply
          .status(400)
          .send({ code: 'INVALID_BODY', message: 'projectPath query is required' });
        return;
      }
      const project = services.crewProjects.get(caller.tenantId, projectPath);
      void reply.status(200).send(projectView(services, project));
    },
  );

  app.put<{ Body: ProjectSettingsUpsertInput }>(
    '/crew/projects/settings',
    { schema: { body: ProjectSettingsUpsertSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const project = services.crewProjects.upsert(
        caller.tenantId,
        request.body.projectPath,
        request.body.maxParallelWorkers,
      );
      void reply.status(200).send(projectView(services, project));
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
    const caller = requireCaller(resolveAuth(services, request));
    services.crew.pause(caller, request.params.id);
    void reply.status(202).send({ ok: true });
  });

  app.post<{ Params: { id: string } }>('/crew/runs/:id/resume', async (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    await services.crew.resume(caller, request.params.id);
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
    async (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const task = await services.crew.submitReview(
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
