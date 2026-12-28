import type { Clock } from '../../domain/clock';
import type { CrossCrewPact, CrossCrewPactParticipantScope } from '../../domain/cross-crew';
import { PostboxError } from '../../domain/errors';
import { newId } from '../../domain/ids';
import type * as Coordination from '../../domain/shared';
import type { SharedCredential, SharedOperation, SharedPrincipal } from '../../domain/shared';
import { normalizeTerritory, territoryOverlap } from '../../domain/territory';
import type { Store } from '../../store/store';
import { buildBlackboardSnapshot, type BlackboardRunSource } from '../cross-crew';
import type { CrossCrewPactRun } from '../cross-crew-pacts';
import type {
  CrossCrewScopeSettings,
  ResolvedCrossCrewCoordination,
  SharedAssignmentContext,
  SharedRunContext,
} from './shared-context';
import type { SharedCrossCrewRuntime } from './shared-cross-crew-runtime';
import type { SharedInvitations } from './shared-invitations';
import type { SharedLeases } from './shared-leases';

export interface SharedPactOperationsCollaborators {
  asyncCredential(bearer: string | undefined, principal: SharedPrincipal): SharedCredential;
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  currentAssignment: SharedLeases<unknown>['currentAssignment'];
  questionBlocks(metadata: Coordination.SharedRunRecord): boolean;
  resolveCrossCrewCoordination(scope: CrossCrewScopeSettings): ResolvedCrossCrewCoordination;
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  projectQuestion(
    runId: string,
    integrationId: string,
    correlationId: string,
    authorize: () => void,
  ): Promise<void>;
  crossCrewRunSources(scopeId: string): BlackboardRunSource[];
  publishCoordinationInvitation: SharedInvitations['publishCoordinationInvitation'];
}

const reject = (condition: unknown, message: string): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

/** Keeps pact transport authority and replay around the transactional lifecycle. */
export class SharedPactOperations {
  constructor(
    private readonly store: Pick<
      Store,
      'getSharedRequest' | 'getCrewRevision' | 'getCrossCrewPact' | 'listTasks' | 'transaction'
    >,
    private readonly clock: Clock,
    private readonly tenantId: string,
    private readonly crossCrewRuntime: Pick<SharedCrossCrewRuntime, 'respondPact' | 'proposePacts'>,
    private readonly collaborators: SharedPactOperationsCollaborators,
  ) {}

  private pactAuthority(
    credential: SharedCredential,
    operation: 'pact_propose' | 'pact_respond',
    input: Coordination.SharedPactProposeInput | Coordination.SharedPactRespondInput,
  ): SharedAssignmentContext {
    reject(credential.permissions.includes('plan'), 'Planner permission required');
    const bound = this.collaborators.boundRun(credential, input.runId);
    reject(!bound.metadata.reconciliation?.blocked, 'repository execution is quarantined');
    const assignment = bound.coordination.assignments.find(
      (row) => row.assignmentId === input.assignmentId,
    );
    if (
      !assignment ||
      (operation === 'pact_respond'
        ? assignment.kind !== 'coordination'
        : !['planning', 'coordination'].includes(assignment.kind))
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'current Planner assignment required');
    // A terminal assignment authenticates only a stored response, never a new
    // transition. Replay still checks the complete request fingerprint below.
    const receipt = this.store.getSharedRequest(
      this.tenantId,
      credential.id,
      operation,
      input.requestId,
    );
    const response =
      operation === 'pact_respond' ? (input as Coordination.SharedPactRespondInput) : undefined;
    return this.collaborators.currentAssignment(
      credential,
      {
        ...input,
        planningAttempt: assignment.planningAttempt,
        pactId: response?.pactId ?? assignment.pactId,
        pactRound: response?.expectedRound ?? assignment.pactRound,
      },
      assignment.kind,
      receipt ? 'completed' : undefined,
    );
  }

  private pactParticipants(
    proposer: SharedRunContext,
    target: SharedRunContext,
  ): CrossCrewPactParticipantScope[] {
    const snapshots = [proposer, target].map(({ run, metadata: record }) => {
      const metadata = record as CrossCrewPactRun;
      return {
        runId: run.id,
        createdAt: run.createdAt,
        tasks: this.store
          .listTasks(run.id)
          .filter((task) => task.tenantId === this.tenantId && task.crewRunId === run.id)
          .map((task) => ({
            taskId: task.id,
            territory: [
              ...new Set(
                normalizeTerritory(
                  metadata.taskLabels[task.id]?.territory ??
                    metadata.territory ??
                    run.territory ??
                    [],
                ),
              ),
            ].sort(),
            contracts: [
              ...new Set(metadata.taskLabels[task.id]?.contracts ?? metadata.contracts ?? []),
            ].sort(),
          }))
          .sort((a, b) => a.taskId.localeCompare(b.taskId)),
      };
    });
    return snapshots.map((participant, index) => ({
      ...participant,
      tasks: participant.tasks.filter((task) =>
        snapshots[1 - index]!.tasks.some(
          (peer) =>
            territoryOverlap(task.territory, peer.territory).length > 0 ||
            task.contracts.some((contract) => peer.contracts.includes(contract)),
        ),
      ),
    }));
  }

  async execute(
    bearer: string | undefined,
    operation: 'pact_propose' | 'pact_respond',
    input: Coordination.SharedPactProposeInput | Coordination.SharedPactRespondInput,
    principal: SharedPrincipal,
  ): Promise<CrossCrewPact> {
    const authorize = () => {
      const credential = this.collaborators.asyncCredential(bearer, principal);
      return { ...this.pactAuthority(credential, operation, input), credential };
    };
    const { pact, scope } = this.store.transaction(() => {
      const context = authorize();
      const { credential, scope } = context;
      const pact = this.collaborators.replay(
        credential,
        operation,
        { ...input, scopeId: scope.scopeId },
        (): CrossCrewPact => {
          if (operation === 'pact_respond') {
            const response = input as Coordination.SharedPactRespondInput;
            const action =
              response.action === 'counter'
                ? { action: response.action, proposal: response.proposal }
                : response.action === 'escalate'
                  ? { action: response.action, escalation: response.escalation }
                  : { action: response.action };
            // Lifecycle validation rechecks the participant, state and round in
            // this same transaction before applying any decisions or graph edits.
            return this.crossCrewRuntime.respondPact(
              credential,
              {
                scopeId: scope.scopeId,
                runId: input.runId,
                pactId: response.pactId,
                expectedState: response.expectedState,
                expectedRound: response.expectedRound,
                ...action,
              },
              input.correlationId,
            );
          }
          const proposal = input as Coordination.SharedPactProposeInput;
          if (this.store.getCrewRevision(this.tenantId, input.runId) !== proposal.expectedRevision)
            throw new PostboxError('STALE_REVISION', 'graph revision changed');
          if (this.collaborators.questionBlocks(context.metadata))
            throw new PostboxError('CONFLICT', 'waiting on GitHub issue author');
          const target = this.collaborators.boundRun(credential, proposal.targetRunId);
          reject(
            target.scope.scopeId === scope.scopeId && target.run.id !== context.run.id,
            'pact requires another run in the same scope',
          );
          const participants = this.pactParticipants(context, target);
          if (participants.some((participant) => !participant.tasks.length))
            throw new PostboxError('CONFLICT', 'pact requires overlapping participant tasks');
          const { coordinationMode, pactTimeoutSeconds } =
            this.collaborators.resolveCrossCrewCoordination(scope);
          const now = this.clock.now();
          const record = {
            ...proposal.proposal,
            terms: { ...proposal.proposal.terms, participants },
            pactId: newId(),
            tenantId: this.tenantId,
            scopeId: scope.scopeId,
            proposerRunId: input.runId,
            targetRunId: proposal.targetRunId,
            arbiterMode: coordinationMode,
            state: 'proposed',
            round: 1,
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + pactTimeoutSeconds * 1000).toISOString(),
          } as CrossCrewPact;
          this.crossCrewRuntime.proposePacts(
            credential,
            context,
            {
              kind: 'negotiate_pact',
              pacts: [record],
              dependencies: [],
              blockedTaskIds: participants[0]!.tasks.map((task) => task.taskId),
              recipientRole: coordinationMode === 'team_lead' ? 'team_lead' : 'planner',
            },
            input.correlationId,
            operation,
          );
          return this.store.getCrossCrewPact(this.tenantId, scope.scopeId, record.pactId)!;
        },
      );
      return { pact, scope };
    });
    if (pact.state === 'escalated')
      await this.collaborators.projectQuestion(
        pact.proposerRunId,
        scope.integrationId,
        input.correlationId,
        () => {
          reject(
            authorize().scope.revision === scope.revision,
            'scope changed during pact projection',
          );
        },
      );
    return pact;
  }

  assignmentView(context: SharedRunContext, assignment: Coordination.SharedAssignmentRecord) {
    const runId = assignment.runId;
    const pact =
      assignment.pactId &&
      this.store.getCrossCrewPact(this.tenantId, context.scope.scopeId, assignment.pactId);
    if (
      !pact ||
      !['proposed', 'countered'].includes(pact.state) ||
      pact.round !== assignment.pactRound ||
      (pact.round === 1 ? pact.targetRunId : pact.proposerRunId) !== runId
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'coordination pact or round changed');
    return {
      kind: 'coordination' as const,
      scopeId: context.scope.scopeId,
      pactId: pact.pactId,
      pactRound: pact.round,
      pact,
      context:
        'Respond to the current peer pact using the participant task scopes and project blackboard.',
      projectBlackboard: buildBlackboardSnapshot({
        tenantId: this.tenantId,
        scopeId: context.scope.scopeId,
        runId,
        now: this.clock.now().toISOString(),
        runs: this.collaborators.crossCrewRunSources(context.scope.scopeId),
      }),
    };
  }

  recoverInvitation(
    credential: SharedCredential,
    context: SharedRunContext,
    assignment: Coordination.SharedAssignmentRecord,
    correlationId: string,
  ): void {
    const pact =
      assignment.pactId &&
      this.store.getCrossCrewPact(this.tenantId, context.scope.scopeId, assignment.pactId);
    if (
      pact &&
      ['proposed', 'countered'].includes(pact.state) &&
      (pact.round === 1 ? pact.targetRunId : pact.proposerRunId) === context.run.id
    )
      this.collaborators.publishCoordinationInvitation(
        credential,
        context,
        pact,
        correlationId,
        'recover',
      );
  }
}
