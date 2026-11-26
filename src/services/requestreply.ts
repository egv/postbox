import { assertLegacyAccess } from './shared-access';
import { newCorrelationId } from '../domain/ids';
import type { Caller } from '../domain/types';
import type { Store } from '../store/store';
import type { BusService, SendResult } from './bus';
import type { WakeupRegistry } from './wakeup';

export interface ReplyResult {
  correlationId: string;
  reply?: { senderActorId: string; body: unknown };
  timedOut: boolean;
}

/** Request/reply over the bus: a request carries a correlation id; the awaiter
 *  blocks (server-side deadline) for the correlated reply (FR-014/FR-016). The
 *  await uses wall-clock time so it is independent of the persisted-timestamp
 *  clock. A late reply is still delivered to the requester's inbox. */
export class RequestReplyService {
  constructor(
    private readonly store: Store,
    private readonly bus: BusService,
    private readonly wakeup: WakeupRegistry,
  ) {}

  async request(
    caller: Caller,
    dest: string,
    body: unknown,
    deadlineSeconds: number,
  ): Promise<ReplyResult> {
    this.wakeup.assertOpen();
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId, dest);
    const correlationId = newCorrelationId();
    this.bus.send(caller, { destKind: 'actor', dest, body, type: 'request', correlationId });

    const deadline = Date.now() + deadlineSeconds * 1000;
    for (;;) {
      this.wakeup.assertOpen();
      // Only accept a reply that genuinely came from the actor we addressed
      // (`dest`): senderActorId is stamped by the bus from the authenticated
      // caller, so a third party cannot spoof the correlated reply even if the
      // correlation id leaks.
      const found = this.findReply(caller, correlationId, dest);
      if (found) return { correlationId, reply: found, timedOut: false };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { correlationId, timedOut: true };
      await this.wakeup.wait(caller.actorId, remaining);
    }
  }

  reply(caller: Caller, correlationId: string, dest: string, body: unknown): SendResult {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId, dest);
    return this.bus.send(caller, { destKind: 'actor', dest, body, type: 'reply', correlationId });
  }

  private findReply(
    caller: Caller,
    correlationId: string,
    expectedResponder: string,
  ): { senderActorId: string; body: unknown } | undefined {
    const inbox = this.store.listPendingInbox(caller.tenantId, caller.actorId, 200);
    const match = inbox.find(
      (e) =>
        e.message.type === 'reply' &&
        e.message.correlationId === correlationId &&
        e.message.senderActorId === expectedResponder,
    );
    if (!match) return undefined;
    // Consume the reply so it does not linger in the inbox.
    this.store.setDeliveryState(match.delivery.id, 'acknowledged', new Date().toISOString());
    return { senderActorId: match.message.senderActorId, body: match.message.body };
  }
}
