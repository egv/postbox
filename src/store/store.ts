import type { Actor, Credential, Delivery, DeliveryState, Message, Tenant } from '../domain/types';

/** A pending inbox entry joined with its message. */
export interface InboxEntry {
  delivery: Delivery;
  message: Message;
}

/**
 * Persistence boundary. The only caller is the services layer. v1 has a SQLite
 * implementation (durable) and an in-memory implementation (tests). The
 * interface grows per user story; this slice covers Foundational + messaging.
 */
export interface Store {
  // Tenants
  getTenant(id: string): Tenant | undefined;
  insertTenant(tenant: Tenant): void;

  // Actors
  getActor(tenantId: string, id: string): Actor | undefined;
  insertActor(actor: Actor): void;

  // Credentials
  insertCredential(credential: Credential): void;
  getCredentialByTokenHash(tokenHash: string): Credential | undefined;

  // Messages
  insertMessage(message: Message): void;
  getMessage(tenantId: string, id: string): Message | undefined;
  getMessageByIdempotencyKey(tenantId: string, idempotencyKey: string): Message | undefined;

  // Deliveries
  insertDelivery(delivery: Delivery): void;
  listPendingInbox(tenantId: string, recipientActorId: string, limit: number): InboxEntry[];
  getDeliveryForMessageAndRecipient(
    tenantId: string,
    messageId: string,
    recipientActorId: string,
  ): Delivery | undefined;
  /** True if any delivery exists for the message (used to distinguish FORBIDDEN vs NOT_FOUND). */
  messageHasAnyDelivery(tenantId: string, messageId: string): boolean;
  countDeliveriesForMessage(tenantId: string, messageId: string): number;
  setDeliveryState(id: string, state: DeliveryState, ackedAt: string | null): void;

  /** Release resources (e.g. close the DB handle). */
  close(): void;
}
