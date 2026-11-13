import { assertLegacyAccess } from './shared-access';
import type { Clock } from '../domain/clock';
import { newId } from '../domain/ids';
import type { Caller, Subscription, Topic } from '../domain/types';
import type { Store } from '../store/store';
import type { TopicResolver } from './bus';

/** Topic names are normalized to lowercase so `Builds` and `builds` are one topic. */
function normalize(name: string): string {
  return name.trim().toLowerCase();
}

export class TopicService implements TopicResolver {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
  ) {}

  subscribe(caller: Caller, topicName: string): void {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId);
    const name = normalize(topicName);
    const topic = this.ensureTopic(caller.tenantId, name);
    const subscription: Subscription = {
      id: newId(),
      tenantId: caller.tenantId,
      topicId: topic.id,
      actorId: caller.actorId,
      createdAt: this.clock.now().toISOString(),
    };
    this.store.insertSubscription(subscription);
  }

  unsubscribe(caller: Caller, topicName: string): void {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId);
    const topic = this.store.getTopicByName(caller.tenantId, normalize(topicName));
    if (topic) this.store.deleteSubscription(topic.id, caller.actorId);
  }

  listSubscriptions(caller: Caller): string[] {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId);
    return this.store.listSubscribedTopicNames(caller.tenantId, caller.actorId);
  }

  /** TopicResolver: the subscriber actor ids for a topic at publish time. */
  recipients(tenantId: string, topic: string): string[] {
    assertLegacyAccess(this.store, tenantId);
    return this.store.listSubscriberActorIds(tenantId, normalize(topic));
  }

  private ensureTopic(tenantId: string, name: string): Topic {
    const existing = this.store.getTopicByName(tenantId, name);
    if (existing) return existing;
    const topic: Topic = {
      id: newId(),
      tenantId,
      name,
      createdAt: this.clock.now().toISOString(),
    };
    this.store.insertTopic(topic);
    return topic;
  }
}
