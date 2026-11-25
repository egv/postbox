import { describe, expect, it } from 'vitest';
import type {
  Actor,
  CrewActivityEvent,
  CrewChangeRecord,
  CrewMember,
  CrewRun,
  Credential,
  Delivery,
  Message,
  Presence,
  ProjectSettings,
  Reservation,
  Review,
  RoleDefinition,
  Task,
  Tenant,
  Topic,
} from '../../src/domain/types';
import type { Store } from '../../src/store/store';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const tenantId = 'default';
const time = '2026-01-01T00:00:00.000Z';
const backends: Array<[string, () => Store]> = [
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
];

function seed(store: Store) {
  const tenant: Tenant = { id: tenantId, name: 'Original tenant', createdAt: time };
  const actor: Actor = {
    id: 'actor',
    tenantId,
    displayName: 'Original actor',
    kind: 'agent',
    createdAt: time,
  };
  const credential: Credential = {
    id: 'credential',
    tenantId,
    actorId: actor.id,
    tokenHash: 'synthetic',
    createdAt: time,
    revokedAt: null,
  };
  const message: Message = {
    id: 'message',
    tenantId,
    correlationId: 'correlation',
    senderActorId: actor.id,
    destKind: 'actor',
    dest: actor.id,
    type: 'message',
    body: { nested: { text: 'body' } },
    headers: { nested: { text: 'header' } },
    idempotencyKey: 'key',
    replyDeadline: null,
    createdAt: time,
  };
  const delivery: Delivery = {
    id: 'delivery',
    tenantId,
    messageId: message.id,
    recipientActorId: actor.id,
    state: 'pending',
    createdAt: time,
    ackedAt: null,
  };
  const presence: Presence = {
    actorId: actor.id,
    tenantId,
    online: true,
    currentActivity: 'present',
    lastHeartbeatAt: time,
    updatedAt: time,
  };
  const run: CrewRun = {
    id: 'run',
    tenantId,
    brief: 'original',
    territory: ['src/'],
    territoryUpdated: true,
    workingContext: { repoPath: '/tmp/synthetic', isolation: 'shared' },
    config: {
      mode: 'autonomous',
      workerConcurrency: 2,
      reviewIterationCap: 2,
      models: { worker: 'model' },
    },
    state: 'executing',
    summary: { nested: { text: 'summary' } },
    createdAt: time,
    updatedAt: time,
  };
  const member: CrewMember = {
    id: actor.id,
    tenantId,
    crewRunId: run.id,
    role: 'worker',
    bbThreadId: 'thread',
    state: 'active',
    lastHeartbeatAt: time,
    currentActivity: 'working',
    createdAt: time,
  };
  const task: Task = {
    id: 'task',
    tenantId,
    crewRunId: run.id,
    description: 'original task',
    dependsOn: ['dependency'],
    state: 'ready',
    claimedBy: null,
    attempt: 1,
    createdAt: time,
    updatedAt: time,
  };
  const review: Review = {
    id: 'review',
    tenantId,
    crewRunId: run.id,
    taskId: task.id,
    attempt: 1,
    decision: 'SHIP',
    feedback: 'original feedback',
    createdAt: time,
  };
  const event: CrewActivityEvent = {
    id: 'activity',
    tenantId,
    crewRunId: run.id,
    kind: 'guidance',
    actorId: actor.id,
    role: 'worker',
    taskId: task.id,
    summary: 'original activity',
    detail: null,
    createdAt: time,
  };
  const role: RoleDefinition = {
    key: 'custom',
    label: 'Custom',
    kind: 'worker',
    description: 'role',
    prompt: 'prompt',
    model: null,
    tags: ['original'],
  };
  const project: ProjectSettings = {
    tenantId,
    projectPath: '/tmp/synthetic',
    maxParallelWorkers: 2,
  };
  const reservation: Reservation = {
    id: 'reservation',
    tenantId,
    path: '/tmp/synthetic/file',
    holderActorId: actor.id,
    crewRunId: run.id,
    state: 'held',
    createdAt: time,
    releasedAt: null,
  };
  const topic: Topic = { id: 'topic', tenantId, name: 'original-topic', createdAt: time };
  const record: CrewChangeRecord = {
    tenantId,
    crewRunId: run.id,
    kind: 'request',
    key: 'record',
    payload: { nested: { text: 'payload' } },
    result: { nested: { text: 'result' } },
  };
  store.insertTenant(tenant);
  store.insertActor(actor);
  store.insertCredential(credential);
  store.insertMessage(message);
  store.insertDelivery(delivery);
  store.upsertPresence(presence);
  store.insertCrewRun(run);
  store.insertCrewMember(member);
  store.insertTask(task);
  store.insertReview(review);
  store.insertCrewActivity(event);
  store.upsertRoleDefinition(tenantId, role);
  store.upsertProject(project);
  store.insertReservation(reservation);
  store.insertTopic(topic);
  const returnedRecord = store.putCrewRecord(record);
  return {
    tenant,
    actor,
    credential,
    message,
    delivery,
    presence,
    run,
    member,
    task,
    review,
    event,
    role,
    project,
    reservation,
    topic,
    record,
    returnedRecord,
  };
}

function nested(value: unknown): { nested: { text: string } } {
  return value as { nested: { text: string } };
}

function snapshot(store: Store) {
  return structuredClone({
    tenant: store.getTenant(tenantId),
    actor: store.getActor(tenantId, 'actor'),
    credential: store.getCredentialByTokenHash('synthetic'),
    message: store.getMessage(tenantId, 'message'),
    delivery: store.getDeliveryForMessageAndRecipient(tenantId, 'message', 'actor'),
    presence: store.getPresence(tenantId, 'actor'),
    run: store.getCrewRun(tenantId, 'run'),
    member: store.getCrewMember(tenantId, 'actor'),
    task: store.getTask(tenantId, 'task'),
    review: store.listReviewsForTask('task'),
    event: store.listCrewActivity('run'),
    role: store.getRoleDefinition(tenantId, 'custom'),
    project: store.getProject(tenantId, '/tmp/synthetic'),
    reservation: store.getReservation(tenantId, 'reservation'),
    topic: store.getTopicByName(tenantId, 'original-topic'),
    record: store.getCrewRecord(tenantId, 'run', 'request', 'record'),
    revision: store.getCrewRevision(tenantId, 'run'),
  });
}

function mutateFreshReads(store: Store) {
  store.listCrewMembers('run')[0]!.state = 'dead';
  store.listReviewsForTask('task')[0]!.feedback = 'escaped';
  nested(store.getMessage(tenantId, 'message')!.body).nested.text = 'escaped';
  nested(store.getMessageByIdempotencyKey(tenantId, 'key')!.headers).nested.text = 'escaped';
  store
    .listRoleDefinitions(tenantId)
    .find((role) => role.key === 'custom')!
    .tags.push('escaped');
  store.listTasks('run')[0]!.dependsOn.push('escaped');
  store.listCrewRuns(tenantId)[0]!.config.models.worker = 'escaped';
  store.listCrewActivity('run')[0]!.summary = 'escaped';
}

describe.each(backends)('detached store snapshots (%s)', (_name, make) => {
  it.each(['rollback', 'commit'])(
    'detaches fresh reads from a continuation after %s',
    async (outcome) => {
      const store = make();
      try {
        seed(store);
        const before = snapshot(store);
        let delayed: Promise<void> = Promise.resolve();
        const operation = (() => {
          delayed = Promise.resolve().then(() => mutateFreshReads(store));
          if (outcome === 'rollback') return delayed;
        }) as () => void;
        if (outcome === 'rollback') expect(() => store.transaction(operation)).toThrow();
        else store.transaction(operation);
        await delayed;
        expect(snapshot(store)).toEqual(before);
      } finally {
        store.close();
      }
    },
  );

  it('copies all mutable write inputs and returned records', () => {
    const store = make();
    try {
      const input = seed(store);
      const before = snapshot(store);
      input.tenant.name = 'changed';
      input.actor.displayName = 'changed';
      input.credential.actorId = 'changed';
      nested(input.message.body).nested.text = 'changed';
      nested(input.message.headers).nested.text = 'changed';
      input.delivery.state = 'aged_out';
      input.presence.online = false;
      input.run.config.models.worker = 'changed';
      input.run.territory!.push('changed');
      input.member.state = 'dead';
      input.task.dependsOn.push('changed');
      input.review.feedback = 'changed';
      input.event.summary = 'changed';
      input.role.tags.push('changed');
      input.project.maxParallelWorkers = 99;
      input.reservation.path = 'changed';
      input.topic.name = 'changed';
      nested(input.record.payload).nested.text = 'changed';
      nested(input.returnedRecord.result).nested.text = 'changed';
      expect(snapshot(store)).toEqual(before);
    } finally {
      store.close();
    }
  });

  it('isolates binary values nested in JSON fields at both boundaries', () => {
    const store = make();
    try {
      seed(store);
      const bytes = new SharedArrayBuffer(2);
      new Uint8Array(bytes)[0] = 7;
      const message: Message = {
        ...store.getMessage(tenantId, 'message')!,
        id: 'binary-message',
        idempotencyKey: null,
        body: { bytes },
      };
      store.insertMessage(message);
      const run = store.getCrewRun(tenantId, 'run')!;
      run.summary = { bytes };
      store.updateCrewRun(run);
      store.putCrewRecord({
        tenantId,
        crewRunId: 'run',
        kind: 'blocker',
        key: 'binary',
        payload: { bytes },
        result: { bytes },
      });
      const beforeRun = store.getCrewRun(tenantId, 'run')!.summary;
      const beforeRecord = store.getCrewRecord(tenantId, 'run', 'blocker', 'binary');
      const revision = store.getCrewRevision(tenantId, 'run');
      const readBytes = () => {
        const value = (store.getMessage(tenantId, 'binary-message')!.body as { bytes: unknown })
          .bytes;
        return value instanceof SharedArrayBuffer ? [...new Uint8Array(value)] : value;
      };
      const before = readBytes();
      new Uint8Array(bytes)[0] = 9;
      const read = store.getMessage(tenantId, 'binary-message')!.body as { bytes: unknown };
      if (read.bytes instanceof SharedArrayBuffer) new Uint8Array(read.bytes)[1] = 3;
      expect(readBytes()).toEqual(before);
      expect(store.getCrewRun(tenantId, 'run')!.summary).toEqual(beforeRun);
      expect(store.getCrewRecord(tenantId, 'run', 'blocker', 'binary')).toEqual(beforeRecord);
      expect(store.getCrewRevision(tenantId, 'run')).toBe(revision);
    } finally {
      store.close();
    }
  });

  it('copies update inputs, subscription inputs and idempotent replay results', () => {
    const store = make();
    try {
      seed(store);
      const run = store.getCrewRun(tenantId, 'run')!;
      const member = store.getCrewMember(tenantId, 'actor')!;
      const task = store.getTask(tenantId, 'task')!;
      const role = store.getRoleDefinition(tenantId, 'custom')!;
      const subscription = {
        id: 'subscription',
        tenantId,
        topicId: 'topic',
        actorId: 'actor',
        createdAt: time,
      };
      store.updateCrewRun(run);
      store.updateCrewMember(member);
      store.updateTask(task);
      store.upsertRoleDefinition(tenantId, role);
      store.insertSubscription(subscription);
      const record = store.getCrewRecord(tenantId, 'run', 'request', 'record')!;
      const replay = store.putCrewRecord(record);
      const before = snapshot(store);
      run.config.models.worker = 'changed';
      member.state = 'dead';
      task.dependsOn.push('changed');
      role.tags.push('changed');
      subscription.actorId = 'changed';
      nested(replay.payload).nested.text = 'changed';
      expect(snapshot(store)).toEqual(before);
      expect(store.listSubscribedTopicNames(tenantId, 'actor')).toEqual(['original-topic']);
      expect(store.listSubscriberActorIds(tenantId, 'original-topic')).toEqual(['actor']);
    } finally {
      store.close();
    }
  });

  it('detaches individual, list and compound reads including returned writes', () => {
    const store = make();
    try {
      seed(store);
      const before = snapshot(store);
      store.getTenant(tenantId)!.name = 'changed';
      store.getActor(tenantId, 'actor')!.displayName = 'changed';
      store.listActors(tenantId)[0]!.displayName = 'changed';
      store.getCredentialByTokenHash('synthetic')!.actorId = 'changed';
      const all = store.listInboxForActor(tenantId, 'actor', 10)[0]!;
      all.delivery.state = 'aged_out';
      nested(all.message.body).nested.text = 'changed';
      const pending = store.listPendingInbox(tenantId, 'actor', 10)[0]!;
      pending.delivery.state = 'aged_out';
      nested(pending.message.headers).nested.text = 'changed';
      store.getDeliveryForMessageAndRecipient(tenantId, 'message', 'actor')!.state = 'aged_out';
      store.getPresence(tenantId, 'actor')!.online = false;
      store.listPresence(tenantId)[0]!.online = false;
      store.listOnlinePresenceAllTenants()[0]!.online = false;
      store.getReservation(tenantId, 'reservation')!.path = 'changed';
      store.getHeldReservationByPath(tenantId, '/tmp/synthetic/file', 'run')!.path = 'changed';
      store.listHeldReservations(tenantId)[0]!.path = 'changed';
      store.getCrewMember(tenantId, 'actor')!.state = 'dead';
      store.getCrewMemberByThreadId(tenantId, 'thread')!.state = 'dead';
      store.getCrewRun(tenantId, 'run')!.config.models.worker = 'changed';
      store.getTask(tenantId, 'task')!.dependsOn.push('changed');
      store.getRoleDefinition(tenantId, 'custom')!.tags.push('changed');
      store.getProject(tenantId, '/tmp/synthetic')!.maxParallelWorkers = 99;
      store.listProjects(tenantId)[0]!.maxParallelWorkers = 99;
      store.getTopicByName(tenantId, 'original-topic')!.name = 'changed';
      nested(store.getCrewRecord(tenantId, 'run', 'request', 'record')!.payload).nested.text =
        'changed';
      nested(store.listCrewRecords(tenantId, 'run')[0]!.result).nested.text = 'changed';
      mutateFreshReads(store);
      expect(snapshot(store)).toEqual(before);
      const claimed = store.claimOneReadyTask('run', 'actor', 'worker', time)!;
      const afterClaim = snapshot(store);
      claimed.dependsOn.push('changed');
      expect(snapshot(store)).toEqual(afterClaim);
    } finally {
      store.close();
    }
  });
});
