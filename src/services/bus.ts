import { neutralInputActor } from '../contracts/crew-input';
import { assertLegacyAccess } from './shared-access';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { newCorrelationId, newId } from '../domain/ids';
import { withCorrelation } from '../obs/logger';
import type { Caller, Delivery, Message, MessageType } from '../domain/types';
import type { Store } from '../store/store';
import type { WakeupRegistry } from './wakeup';

/** Resolves the subscriber actor ids for a topic. Replaced by the real topic
 *  service in US4; defaults to no subscribers (a publish to an empty topic is
 *  valid and delivers to nobody, FR-014). */
export interface TopicResolver {
  recipients(tenantId: string, topic: string): string[];
}

const emptyTopicResolver: TopicResolver = { recipients: () => [] };

/** A short, printable preview of a message body for inbox list rows. */
function previewOf(body: unknown): string {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? null);
  return text.length > 140 ? `${text.slice(0, 140)}…` : text;
}

export interface SendInput {
  destKind: 'actor' | 'topic';
  dest: string;
  body: unknown;
  headers?: Record<string, unknown>;
  idempotencyKey?: string;
  type?: MessageType;
  correlationId?: string;
  replyDeadline?: string;
}

export interface SendResult {
  messageId: string;
  correlationId: string;
  deliveredTo: number;
}

export interface InboxItem {
  deliveryId: string;
  message: {
    id: string;
    correlationId: string;
    senderActorId: string;
    type: MessageType;
    body: unknown;
    headers?: Record<string, unknown>;
    createdAt: string;
  };
}

export class BusService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly wakeup: WakeupRegistry,
    private readonly maxBodyBytes: number,
    private readonly topics: TopicResolver = emptyTopicResolver,
    // In 'multi' mode the caller's actor id is authenticated (bearer credential),
    // so cross-actor inbox reads are a real privilege boundary; in 'local' mode
    // the x-postbox-actor header is self-asserted and the engine is loopback-only.
    private readonly authMode: 'local' | 'multi' = 'local',
  ) {}

  send(caller: Caller, input: SendInput): SendResult {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId);
    assertLegacyAccess(
      this.store,
      caller.tenantId,
      input.destKind === 'actor' ? input.dest : undefined,
    );
    return this.deliver(caller, input);
  }

  /** A private selector is only a routing address and never becomes an actor. */
  sendPrivateHint(tenantId: string, alias: string, body: object): void {
    this.deliver(
      { tenantId, actorId: neutralInputActor },
      {
        destKind: 'actor',
        dest: alias,
        body,
        type: 'event',
      },
      alias,
    );
  }

  private deliver(caller: Caller, input: SendInput, privateAlias?: string): SendResult {
    const bodyBytes = Buffer.byteLength(JSON.stringify(input.body ?? null), 'utf8');
    if (bodyBytes > this.maxBodyBytes) {
      throw new PostboxError('INVALID_BODY', `body exceeds ${this.maxBodyBytes} bytes`);
    }

    if (input.idempotencyKey) {
      const existing = this.store.getMessageByIdempotencyKey(caller.tenantId, input.idempotencyKey);
      if (existing) {
        return {
          messageId: existing.id,
          correlationId: existing.correlationId,
          deliveredTo: this.store.countDeliveriesForMessage(caller.tenantId, existing.id),
        };
      }
    }

    const recipients = privateAlias
      ? [privateAlias]
      : this.resolveRecipients(caller.tenantId, input);
    const now = this.clock.now().toISOString();
    const correlationId = input.correlationId ?? newCorrelationId();
    const message: Message = {
      id: newId(),
      tenantId: caller.tenantId,
      correlationId,
      senderActorId: caller.actorId,
      destKind: input.destKind,
      dest: input.dest,
      type: input.type ?? 'message',
      body: input.body ?? null,
      headers: input.headers ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      replyDeadline: input.replyDeadline ?? null,
      createdAt: now,
    };
    this.store.insertMessage(message);

    const log = withCorrelation(correlationId);
    if (!privateAlias) {
      this.store.afterCommit(() =>
        log.info(
          { messageId: message.id, dest: input.dest, destKind: input.destKind },
          'message accepted',
        ),
      );
    }

    for (const recipientActorId of recipients) {
      const delivery: Delivery = {
        id: newId(),
        tenantId: caller.tenantId,
        messageId: message.id,
        recipientActorId,
        state: 'pending',
        createdAt: now,
        ackedAt: null,
      };
      this.store.insertDelivery(delivery);
      this.store.afterCommit(() => {
        if (!privateAlias)
          log.info({ messageId: message.id, recipientActorId }, 'message delivered to inbox');
        this.wakeup.signal(recipientActorId);
      });
    }

    return { messageId: message.id, correlationId, deliveredTo: recipients.length };
  }

  private resolveRecipients(tenantId: string, input: SendInput): string[] {
    if (input.destKind === 'actor') {
      if (!this.store.getActor(tenantId, input.dest)) {
        throw new PostboxError('UNKNOWN_RECIPIENT', `unknown actor: ${input.dest}`);
      }
      return [input.dest];
    }
    return this.topics.recipients(tenantId, input.dest);
  }

  async fetch(caller: Caller, waitSeconds: number, limit: number): Promise<InboxItem[]> {
    this.wakeup.assertOpen();
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId);
    const first = this.store.listPendingInbox(caller.tenantId, caller.actorId, limit);
    if (first.length > 0 || waitSeconds <= 0) {
      return first.map((e) => this.toItem(e.delivery.id, e.message));
    }
    await this.wakeup.wait(caller.actorId, waitSeconds * 1000);
    this.wakeup.assertOpen();
    const second = this.store.listPendingInbox(caller.tenantId, caller.actorId, limit);
    return second.map((e) => this.toItem(e.delivery.id, e.message));
  }

  /** Select retained bus deliveries after private coordination eligibility filtering. */
  fetchSelected(caller: Caller, messageIds: string[]): InboxItem[] {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId);
    return messageIds.flatMap((messageId) => {
      const delivery = this.store.getDeliveryForMessageAndRecipient(
        caller.tenantId,
        messageId,
        caller.actorId,
      );
      if (delivery?.state !== 'pending') return [];
      const message = this.store.getMessage(caller.tenantId, messageId);
      return message ? [this.toItem(delivery.id, message)] : [];
    });
  }

  ack(caller: Caller, messageIds: string[]): string[] {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId);
    const toAck: Array<{ deliveryId: string; messageId: string; alreadyAcked: boolean }> = [];
    for (const messageId of messageIds) {
      const delivery = this.store.getDeliveryForMessageAndRecipient(
        caller.tenantId,
        messageId,
        caller.actorId,
      );
      if (delivery) {
        toAck.push({
          deliveryId: delivery.id,
          messageId,
          alreadyAcked: delivery.state === 'acknowledged',
        });
      } else if (this.store.messageHasAnyDelivery(caller.tenantId, messageId)) {
        throw new PostboxError('FORBIDDEN', `not your message: ${messageId}`);
      } else {
        throw new PostboxError('NOT_FOUND', `unknown message: ${messageId}`);
      }
    }
    const now = this.clock.now().toISOString();
    const acknowledged: string[] = [];
    for (const item of toAck) {
      if (!item.alreadyAcked) {
        this.store.setDeliveryState(item.deliveryId, 'acknowledged', now);
        if (!this.isPrivateAlias(caller.tenantId, caller.actorId)) {
          this.store.afterCommit(() =>
            withCorrelation(item.messageId).info(
              { messageId: item.messageId, actorId: caller.actorId },
              'message acknowledged',
            ),
          );
        }
      }
      acknowledged.push(item.messageId);
    }
    return acknowledged;
  }

  /** Read-only: a given actor's messages, all states, newest-first, bounded
   *  (feature 002). Throws NOT_FOUND if the actor is not in the tenant. */
  readActorInbox(
    caller: Caller,
    actorId: string,
    limit: number,
  ): Array<{
    deliveryId: string;
    messageId: string;
    senderActorId: string;
    type: MessageType;
    bodyPreview: string;
    body: unknown;
    state: 'pending' | 'acknowledged' | 'aged_out';
    createdAt: string;
  }> {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId, actorId);
    // Authorization: when actor identity is authenticated (multi mode), a caller
    // may read only its own inbox. Browsing another actor's inbox is an operator
    // capability (not yet modelled), so it is denied rather than left open (IDOR).
    if (this.authMode === 'multi' && caller.actorId !== actorId) {
      throw new PostboxError('FORBIDDEN', "cannot read another actor's inbox");
    }
    if (
      !this.store.getActor(caller.tenantId, actorId) &&
      !this.isPrivateAlias(caller.tenantId, actorId)
    ) {
      throw new PostboxError('NOT_FOUND', 'unknown actor');
    }
    return this.store.listInboxForActor(caller.tenantId, actorId, limit).map((e) => ({
      deliveryId: e.delivery.id,
      messageId: e.message.id,
      senderActorId: e.message.senderActorId,
      type: e.message.type,
      bodyPreview: previewOf(e.message.body),
      body: e.message.body,
      state: e.delivery.state,
      createdAt: e.message.createdAt,
    }));
  }

  private isPrivateAlias(tenantId: string, alias: string) {
    return this.store.input('audit', tenantId, '', alias)?.value.operation === 'route-allocation';
  }

  private toItem(deliveryId: string, m: Message): InboxItem {
    return {
      deliveryId,
      message: {
        id: m.id,
        correlationId: m.correlationId,
        senderActorId: m.senderActorId,
        type: m.type,
        body: m.body,
        ...(m.headers ? { headers: m.headers } : {}),
        createdAt: m.createdAt,
      },
    };
  }
}
