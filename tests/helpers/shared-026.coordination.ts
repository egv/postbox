import type { SharedInvitationRecord } from '../../src/domain/shared';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { newId } from '../../src/domain/ids';
import { canonicalCrewPayload } from '../../src/store/store';
import { sharedServiceAccess } from '../../src/services/shared-access';
import { inProcessFetch } from './in-process-fetch';
import {
  sharedHarness,
  tenant,
  tokens,
  workspace,
  scopeInput,
  grantInput,
  registerInput,
  envelope,
  hash,
} from './shared-026';

/** Component fixtures stand in for S3 admission/plan, never P1 supervisor acceptance. */
export interface Assignment {
  assignmentId: string;
  kind: 'planning' | 'work' | 'review';
  runId: string;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  memberId: string;
  sessionId: string;
  generation: number;
  workspaceId: string;
  leaseExpiresAt: string;
  token: string;
  leaseRevision: number;
  processInstanceId: string;
  progressSequence: number;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  renewBy: string;
  sourceDigest?: string;
  requiredChecks?: string[];
  artifacts: Array<{ uri: string; digest: string; kind: string; shareWithTaskIds: string[] }>;
  designAuthorization?: { receiptId: string; manifestDigest: string; registryRevision: number };
}
export interface Invitation {
  messageId: string;
  runId: string;
  kind: string;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  sourceDigest?: string;
  checksDigest?: string;
}
export async function coordinationHarness(
  kind: 'memory' | 'sqlite',
  planning = false,
  options: { inProcess?: boolean } = {},
) {
  const h = await sharedHarness(kind, options);
  const files = new Map<string, string>();
  const artifacts = createServer(async (request, response) => {
    const path = files.get(request.url ?? '');
    if (!path) {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(await readFile(path));
    } catch {
      response.writeHead(500);
      response.end();
    }
  });
  const artifactRoute = options.inProcess
    ? inProcessFetch(async (request) => {
        const path = files.get(new URL(request.url).pathname);
        if (!path) return new Response(null, { status: 404 });
        try {
          return new Response(new Uint8Array(await readFile(path)), {
            headers: { 'content-type': 'application/octet-stream' },
          });
        } catch {
          return new Response(null, { status: 500 });
        }
      })
    : undefined;
  let origin = artifactRoute?.origin ?? '';
  if (!options.inProcess) {
    artifacts.listen(0, '127.0.0.1');
    await once(artifacts, 'listening');
    const address = artifacts.address();
    if (!address || typeof address === 'string')
      throw new Error('artifact fixture missing address');
    origin = `http://127.0.0.1:${address.port}`;
  }
  const close = async () => {
    try {
      if (artifacts.listening) {
        artifacts.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          artifacts.close((error) => (error ? reject(error) : resolve())),
        );
      }
    } finally {
      artifactRoute?.close();
      await h.close();
    }
  };
  try {
    const designManifest = canonicalCrewPayload({
      feature: 'synthetic-product-fixture',
      contractVersion: '1.0',
    });
    const proof = canonicalCrewPayload({
      kind: 'synthetic-independent-design-fixture',
      author: 'design-author',
      reviewer: 'design-reviewer',
    });
    await writeFile(join(h.root, 'design.json'), designManifest);
    await writeFile(join(h.root, 'design-proof.json'), proof);
    const acceptedDesigns = [
      {
        receiptId: 'design',
        registryRevision: 1,
        enabled: true,
        authorizedScopeIds: ['scope'],
        receipt: {
          id: 'design',
          runId: 'design-run',
          taskId: 'design-task',
          attempt: 0,
          authorMemberId: 'design-author',
          reviewerMemberId: 'design-reviewer',
          reviewerUserId: 'design-review-user',
          manifestDigest: hash(designManifest),
          decision: 'SHIP',
          proofEvidenceDigest: hash(proof),
          validatedByOperatorId: 'fixture-operator',
        },
      },
    ];
    Object.assign(h.shared, { acceptedDesigns, artifactOrigins: [origin] });
    const control = { ...workspace, id: 'workspace-control' };
    h.shared.credentials[1]!.workspaces.push(control);
    const assertOk = (result: { status: number; body: Record<string, unknown> }) => {
      if (result.status !== 200)
        throw new Error('fixture bootstrap failed: ' + JSON.stringify(result));
      return result.body;
    };
    assertOk(await h.request('scope_put', scopeInput()));
    assertOk(
      await h.request(
        'grant_put',
        { ...grantInput(), workspaces: [control, workspace] },
        tokens.contributor,
      ),
    );
    assertOk(
      await h.request(
        'grant_put',
        {
          ...grantInput('grant-b'),
          poolId: 'pool-b',
          roles: ['worker', 'reviewer'],
          workspaces: [{ ...workspace, id: 'workspace-b' }],
        },
        tokens.other,
      ),
    );
    const a = assertOk(
      await h.request(
        'host_register',
        { ...registerInput(), workspaceIds: [control.id, workspace.id] },
        tokens.contributor,
      ),
    );
    const b = assertOk(
      await h.request(
        'host_register',
        {
          ...registerInput('register-b'),
          hostId: 'host-b',
          agentId: 'agent-b',
          roles: ['worker', 'reviewer'],
          workspaceIds: ['workspace-b'],
        },
        tokens.other,
      ),
    );
    const runId = newId();
    const ids = { a: runId + ':a', b: runId + ':b', integration: runId + ':integration' };
    const now = h.clock.now().toISOString();
    const mailboxes = { coordinator: newId(), worker: newId(), reviewer: newId() };
    const metadata = {
      tenantId: tenant,
      runId,
      scopeId: 'scope',
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'queued' as const,
      projectionState: 'confirmed' as const,
      taskLabels: {
        [ids.a]: {
          key: 'a',
          title: 'A',
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
          integration: false,
        },
        [ids.b]: {
          key: 'b',
          title: 'B',
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
          integration: false,
        },
        [ids.integration]: {
          key: 'integration',
          title: 'Integrate',
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
          integration: true,
        },
      },
      memberIdentities: [],
      coordination: {
        coordinatorActorId: mailboxes.coordinator,
        invitations: [] as SharedInvitationRecord[],
        assignments: [],
        outcomes: [],
        reviewBindings: [],
        quarantines: [],
        recoveries: [],
        invitationGeneration: 0,
      },
    };
    h.store.transaction(() => {
      h.store.insertCrewRun({
        id: runId,
        tenantId: tenant,
        brief: 'Scoped synthetic component work',
        workingContext: { repoPath: h.root, isolation: 'shared' },
        config: { mode: 'autonomous', workerConcurrency: 3, reviewIterationCap: 3, models: {} },
        state: planning ? 'planning' : 'executing',
        summary: null,
        createdAt: now,
        updatedAt: now,
      });
      for (const id of Object.values(mailboxes))
        h.store.insertActor({
          id,
          tenantId: tenant,
          displayName: 'coordination fixture mailbox',
          kind: 'agent',
          createdAt: now,
        });
      const scope = h.store.getSharedScope(tenant, 'scope')!;
      const scoped = {
        ...scope,
        mailboxes: { worker: mailboxes.worker, reviewer: mailboxes.reviewer },
      };
      h.store.putSharedScope(scoped);
      if (!planning)
        for (const key of ['a', 'b', 'integration'] as const)
          h.store.insertTask({
            id: ids[key],
            tenantId: tenant,
            crewRunId: runId,
            description: 'Component task ' + key,
            dependsOn: key === 'a' ? [] : key === 'b' ? [ids.a] : [ids.a, ids.b],
            role: 'worker',
            state: key === 'a' ? 'ready' : 'blocked',
            claimedBy: null,
            attempt: 0,
            createdAt: now,
            updatedAt: now,
          });
      const body = planning
        ? {
            scopeId: 'scope',
            runId,
            kind: 'planning_request',
            planningAttempt: 0,
            summary: 'Plan scoped work',
            createdAt: now,
          }
        : {
            scopeId: 'scope',
            runId,
            kind: 'work_available',
            taskId: ids.a,
            attempt: 0,
            summary: 'A',
            capabilities: ['typescript'],
            createdAt: now,
          };
      const recipient = planning ? mailboxes.coordinator : mailboxes.worker;
      const sent = sharedServiceAccess(
        { credentialId: 'operator', userId: 'user-operator', poolId: null, tenantId: tenant },
        'scope',
        'scope_put',
      )(() =>
        h.services.bus.send(
          { tenantId: tenant, actorId: mailboxes.coordinator },
          {
            destKind: 'actor',
            dest: recipient,
            body,
            type: 'event',
            correlationId: 'fixture-invitation',
          },
        ),
      );
      metadata.coordination.invitations.push({
        messageId: sent.messageId,
        mailboxActorId: recipient,
        kind: planning ? 'planning' : 'work',
        ...(planning ? { planningAttempt: 0 } : { taskId: ids.a, attempt: 0 }),
        state: 'active',
        eligibilityGeneration: 0,
      });
      h.store.putSharedRun(metadata);
    });
    async function inbox(which: 'a' | 'b', role: 'planner' | 'worker' | 'reviewer') {
      const session = which === 'a' ? a : b;
      const result = await h.request(
        'inbox',
        {
          contractVersion: '1.0',
          correlationId: 'inbox',
          scopeId: 'scope',
          sessionId: session.sessionId,
          generation: session.generation,
          role,
          limit: 100,
          waitMs: 0,
        },
        which === 'a' ? tokens.contributor : tokens.other,
      );
      if (result.status !== 200) throw new Error('inbox must succeed: ' + JSON.stringify(result));
      return result.body.deliveries as Invitation[];
    }
    const claimInput = (which: 'a' | 'b', invite: Invitation, requestId = 'claim') => {
      const session = which === 'a' ? a : b;
      return {
        ...envelope(requestId),
        runId: invite.runId,
        sessionId: session.sessionId,
        generation: session.generation,
        kind:
          invite.kind === 'planning_request'
            ? 'planning'
            : invite.kind === 'review_available'
              ? 'review'
              : 'work',
        processInstanceId: 'process-' + requestId,
        invitationMessageId: invite.messageId,
        ...(invite.kind === 'planning_request'
          ? { expectedPlanningAttempt: invite.planningAttempt, designReviewReceiptId: 'design' }
          : {
              taskId: invite.taskId,
              expectedAttempt: invite.attempt,
              ...(invite.kind === 'review_available'
                ? { expectedSourceDigest: invite.sourceDigest }
                : {}),
            }),
      };
    };
    async function claim(which: 'a' | 'b', invite: Invitation, requestId = 'claim') {
      return await h.request(
        'claim',
        claimInput(which, invite, requestId),
        which === 'a' ? tokens.contributor : tokens.other,
      );
    }
    async function outcomeInput(assignment: Assignment, requestId = 'outcome') {
      const prefix = (assignment.taskId! + '-attempt-' + assignment.attempt).replaceAll(':', '-');
      const directory = join(h.root, prefix);
      await mkdir(join(directory, 'src'), { recursive: true });
      const content = 'export const scoped = ' + JSON.stringify(prefix) + ';\n';
      await writeFile(join(directory, 'src/change.ts'), content);
      const manifest = canonicalCrewPayload({
        repositoryId: '20',
        baseRevision: 'a'.repeat(40),
        files: [{ path: 'src/change.ts', digest: hash(content), mode: 'file' }],
      });
      const evidence = canonicalCrewPayload({
        command: 'fake-check',
        exit: 0,
        checks: (assignment.requiredChecks ?? []).map((name) => ({ name, status: 'pass' })),
        sourceDigest: hash(manifest),
      });
      await writeFile(join(directory, 'manifest.json'), manifest);
      await writeFile(join(directory, 'evidence.json'), evidence);
      for (const name of ['manifest.json', 'evidence.json', 'src/change.ts'])
        files.set('/' + prefix + '/' + name, join(directory, name));
      const shared = [ids.a, ids.b, ids.integration];
      return {
        ...envelope(requestId),
        runId: assignment.runId,
        sessionId: assignment.sessionId,
        generation: assignment.generation,
        taskId: assignment.taskId,
        assignmentId: assignment.assignmentId,
        attempt: assignment.attempt,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        outcome: 'completed',
        sourceDigest: hash(manifest),
        evidenceDigest: hash(evidence),
        checks: [{ name: 'test', status: 'pass', evidenceDigest: hash(evidence) }],
        artifacts: [
          {
            kind: 'source',
            uri: origin + '/' + prefix + '/manifest.json',
            digest: hash(manifest),
            shareWithTaskIds: shared,
          },
          {
            kind: 'evidence',
            uri: origin + '/' + prefix + '/evidence.json',
            digest: hash(evidence),
            shareWithTaskIds: shared,
          },
        ],
      };
    }
    async function verifyReviewSource(assignment: Assignment) {
      const artifact = assignment.artifacts.find(
        (a) => a.kind === 'source' && a.shareWithTaskIds.includes(assignment.taskId!),
      );
      if (!artifact) throw new Error('required source artifact missing');
      const text = await (await fetch(artifact.uri)).text();
      if (hash(text) !== assignment.sourceDigest || hash(text) !== artifact.digest)
        throw new Error('source digest mismatch');
      const manifest = JSON.parse(text) as { files: Array<{ path: string; digest: string }> };
      for (const file of manifest.files) {
        if (
          file.path.startsWith('/') ||
          file.path.split('/').some((p) => p === '..' || p === '.git')
        )
          throw new Error('unsafe source path');
        const bytes = await (await fetch(new URL(file.path, artifact.uri))).text();
        if (hash(bytes) !== file.digest) throw new Error('source file digest mismatch');
      }
      const names = new Set<string>();
      const evidence = assignment.artifacts.filter(
        (a) => a.kind === 'evidence' && a.shareWithTaskIds.includes(assignment.taskId!),
      );
      if (!evidence.length || !assignment.requiredChecks?.length)
        throw new Error('required check evidence missing');
      for (const check of evidence) {
        const response = await fetch(check.uri);
        const bytes = await response.text();
        if (!response.ok || hash(bytes) !== check.digest)
          throw new Error('check evidence mismatch');
        const value: unknown = JSON.parse(bytes);
        if (!value || typeof value !== 'object')
          throw new Error('required check evidence malformed');
        const record = value as Record<string, unknown>;
        if (record.sourceDigest !== assignment.sourceDigest || !Array.isArray(record.checks))
          throw new Error('required check evidence source or names missing');
        for (const item of record.checks) {
          if (
            item &&
            typeof item === 'object' &&
            typeof item.name === 'string' &&
            (item.status === 'pass' || item.status === 'fail')
          )
            names.add(item.name);
        }
      }
      if (!assignment.requiredChecks.every((name) => names.has(name)))
        throw new Error('required check evidence missing');
      return hash('independent actual byte/evidence verification ' + assignment.sourceDigest);
    }
    async function reviewInput(
      assignment: Assignment,
      decision: 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK' = 'SHIP',
      requestId = 'review-result',
    ) {
      return {
        ...envelope(requestId),
        runId: assignment.runId,
        sessionId: assignment.sessionId,
        generation: assignment.generation,
        taskId: assignment.taskId,
        assignmentId: assignment.assignmentId,
        attempt: assignment.attempt,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        sourceDigest: assignment.sourceDigest,
        evidenceDigest: await verifyReviewSource(assignment),
        decision,
        feedback: 'Independently verified actual source and check bytes',
      };
    }
    function publishFixtureWork(key: string, capabilities = ['typescript'], targetRunId = runId) {
      const taskId = targetRunId + ':' + key;
      h.store.transaction(() => {
        let record = h.store.getSharedRun(tenant, targetRunId);
        if (!record) {
          const original = h.store.getCrewRun(tenant, runId)!;
          h.store.insertCrewRun({
            ...original,
            id: targetRunId,
            createdAt: h.clock.now().toISOString(),
            updatedAt: h.clock.now().toISOString(),
          });
          record = {
            ...h.store.getSharedRun(tenant, runId)!,
            runId: targetRunId,
            taskLabels: {},
            memberIdentities: [],
            coordination: {
              coordinatorActorId: mailboxes.coordinator,
              invitations: [],
              assignments: [],
              outcomes: [],
              reviewBindings: [],
              quarantines: [],
              recoveries: [],
              invitationGeneration: 0,
            },
          };
        }
        const now = h.clock.now().toISOString();
        h.store.insertTask({
          id: taskId,
          tenantId: tenant,
          crewRunId: targetRunId,
          description: 'Component fixture ' + key,
          dependsOn: [],
          role: 'worker',
          state: 'ready',
          claimedBy: null,
          attempt: 0,
          createdAt: now,
          updatedAt: now,
        });
        record.taskLabels[taskId] = {
          key,
          title: key,
          capabilities,
          reviewCapabilities: ['typescript'],
          integration: false,
        };
        const sent = sharedServiceAccess(
          { credentialId: 'operator', userId: 'user-operator', poolId: null, tenantId: tenant },
          'scope',
          'scope_put',
        )(() =>
          h.services.bus.send(
            { tenantId: tenant, actorId: mailboxes.coordinator },
            {
              destKind: 'actor',
              dest: mailboxes.worker,
              type: 'event',
              correlationId: 'fixture-extra',
              body: {
                scopeId: 'scope',
                runId: targetRunId,
                kind: 'work_available',
                taskId,
                attempt: 0,
                summary: key,
                capabilities,
                createdAt: now,
              },
            },
          ),
        );
        record.coordination!.invitations.push({
          messageId: sent.messageId,
          mailboxActorId: mailboxes.worker,
          kind: 'work',
          taskId,
          attempt: 0,
          state: 'active',
          eligibilityGeneration: ++record.coordination!.invitationGeneration,
        });
        h.store.putSharedRun(record);
      });
      return taskId;
    }
    return {
      ...h,
      close,
      a,
      b,
      runId,
      ids,
      metadata,
      acceptedDesigns,
      inbox,
      claimInput,
      claim,
      outcomeInput,
      verifyReviewSource,
      reviewInput,
      publishFixtureWork,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export type CoordinationHarness = Awaited<ReturnType<typeof coordinationHarness>>;
export function renewal(
  assignment: Assignment,
  requestId: string,
  revision = assignment.leaseRevision,
  sequence = revision + 1,
) {
  return {
    ...envelope(requestId),
    runId: assignment.runId,
    sessionId: assignment.sessionId,
    generation: assignment.generation,
    assignmentId: assignment.assignmentId,
    kind: assignment.kind,
    token: assignment.token,
    processInstanceId: assignment.processInstanceId,
    expectedLeaseRevision: revision,
    renewSequence: sequence,
    progressSequence: 0,
    processState: assignment.kind === 'planning' ? 'waiting' : 'running',
    ...(assignment.kind === 'planning'
      ? { planningAttempt: assignment.planningAttempt }
      : { taskId: assignment.taskId, attempt: assignment.attempt }),
  };
}
