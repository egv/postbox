import { describe, it, expect } from 'vitest';
import type { Store } from '../../src/store/store';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { DEFAULT_TENANT, type Actor, type Message, type Delivery } from '../../src/domain/types';

const stores: Array<[string, () => Store]> = [
  ['MemoryStore', () => new MemoryStore()],
  ['SqliteStore', () => new SqliteStore(':memory:')],
];

function seedTenantAndActors(store: Store): { a: Actor; b: Actor } {
  store.insertTenant({ id: DEFAULT_TENANT, name: 'default', createdAt: '2026-01-01T00:00:00Z' });
  const a: Actor = {
    id: 'actor-a',
    tenantId: DEFAULT_TENANT,
    displayName: 'A',
    kind: 'agent',
    createdAt: '2026-01-01T00:00:00Z',
  };
  const b: Actor = {
    id: 'actor-b',
    tenantId: DEFAULT_TENANT,
    displayName: 'B',
    kind: 'agent',
    createdAt: '2026-01-01T00:00:00Z',
  };
  store.insertActor(a);
  store.insertActor(b);
  return { a, b };
}

function makeMessage(id: string, idempotencyKey: string | null): Message {
  return {
    id,
    tenantId: DEFAULT_TENANT,
    correlationId: `corr-${id}`,
    senderActorId: 'actor-a',
    destKind: 'actor',
    dest: 'actor-b',
    type: 'message',
    body: { hello: id },
    headers: null,
    idempotencyKey,
    replyDeadline: null,
    createdAt: `2026-01-01T00:00:0${id.slice(-1)}Z`,
  };
}

function makeDelivery(id: string, messageId: string): Delivery {
  return {
    id,
    tenantId: DEFAULT_TENANT,
    messageId,
    recipientActorId: 'actor-b',
    state: 'pending',
    createdAt: '2026-01-01T00:00:00Z',
    ackedAt: null,
  };
}

describe.each(stores)('Store contract: %s', (_name, make) => {
  it('round-trips tenants and actors scoped by tenant', () => {
    const store = make();
    const { a } = seedTenantAndActors(store);
    expect(store.getTenant(DEFAULT_TENANT)?.name).toBe('default');
    expect(store.getActor(DEFAULT_TENANT, a.id)?.displayName).toBe('A');
    expect(store.getActor('other-tenant', a.id)).toBeUndefined();
    store.close();
  });

  it('persists and looks up messages, including by idempotency key', () => {
    const store = make();
    seedTenantAndActors(store);
    const m = makeMessage('m1', 'key-1');
    store.insertMessage(m);
    expect(store.getMessage(DEFAULT_TENANT, 'm1')?.body).toEqual({ hello: 'm1' });
    expect(store.getMessageByIdempotencyKey(DEFAULT_TENANT, 'key-1')?.id).toBe('m1');
    expect(store.getMessageByIdempotencyKey(DEFAULT_TENANT, 'missing')).toBeUndefined();
    store.close();
  });

  it('lists pending inbox entries ordered by id and respects limit', () => {
    const store = make();
    seedTenantAndActors(store);
    store.insertMessage(makeMessage('m1', null));
    store.insertMessage(makeMessage('m2', null));
    store.insertDelivery(makeDelivery('d2', 'm2'));
    store.insertDelivery(makeDelivery('d1', 'm1'));
    const inbox = store.listPendingInbox(DEFAULT_TENANT, 'actor-b', 10);
    expect(inbox.map((e) => e.delivery.id)).toEqual(['d1', 'd2']);
    expect(store.listPendingInbox(DEFAULT_TENANT, 'actor-b', 1)).toHaveLength(1);
    store.close();
  });

  it('acknowledges a delivery so it leaves the pending inbox (idempotent)', () => {
    const store = make();
    seedTenantAndActors(store);
    store.insertMessage(makeMessage('m1', null));
    store.insertDelivery(makeDelivery('d1', 'm1'));
    const d = store.getDeliveryForMessageAndRecipient(DEFAULT_TENANT, 'm1', 'actor-b');
    expect(d?.state).toBe('pending');
    store.setDeliveryState('d1', 'acknowledged', '2026-01-01T00:01:00Z');
    expect(store.listPendingInbox(DEFAULT_TENANT, 'actor-b', 10)).toHaveLength(0);
    // idempotent re-ack
    store.setDeliveryState('d1', 'acknowledged', '2026-01-01T00:01:00Z');
    expect(store.messageHasAnyDelivery(DEFAULT_TENANT, 'm1')).toBe(true);
    expect(store.messageHasAnyDelivery(DEFAULT_TENANT, 'absent')).toBe(false);
    store.close();
  });
});
