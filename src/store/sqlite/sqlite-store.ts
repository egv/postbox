import Database from 'better-sqlite3';
import type { Database as DB } from 'better-sqlite3';
import type {
  Actor,
  Credential,
  Delivery,
  DeliveryState,
  Message,
  Presence,
  Reservation,
  Tenant,
} from '../../domain/types';
import type { InboxEntry, Store } from '../store';
import { SCHEMA_SQL } from './schema';

interface MessageRow {
  id: string;
  tenant_id: string;
  correlation_id: string;
  sender_actor_id: string;
  dest_kind: string;
  dest: string;
  type: string;
  body: string;
  headers: string | null;
  idempotency_key: string | null;
  reply_deadline: string | null;
  created_at: string;
}

interface DeliveryRow {
  id: string;
  tenant_id: string;
  message_id: string;
  recipient_actor_id: string;
  state: string;
  created_at: string;
  acked_at: string | null;
}

function toMessage(r: MessageRow): Message {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    correlationId: r.correlation_id,
    senderActorId: r.sender_actor_id,
    destKind: r.dest_kind as Message['destKind'],
    dest: r.dest,
    type: r.type as Message['type'],
    body: JSON.parse(r.body) as unknown,
    headers: r.headers === null ? null : (JSON.parse(r.headers) as Record<string, unknown>),
    idempotencyKey: r.idempotency_key,
    replyDeadline: r.reply_deadline,
    createdAt: r.created_at,
  };
}

function toDelivery(r: DeliveryRow): Delivery {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    messageId: r.message_id,
    recipientActorId: r.recipient_actor_id,
    state: r.state as DeliveryState,
    createdAt: r.created_at,
    ackedAt: r.acked_at,
  };
}

interface PresenceRow {
  actor_id: string;
  tenant_id: string;
  online: number;
  current_activity: string | null;
  last_heartbeat_at: string;
  updated_at: string;
}

function toPresence(r: PresenceRow): Presence {
  return {
    actorId: r.actor_id,
    tenantId: r.tenant_id,
    online: r.online === 1,
    currentActivity: r.current_activity,
    lastHeartbeatAt: r.last_heartbeat_at,
    updatedAt: r.updated_at,
  };
}

interface ReservationRow {
  id: string;
  tenant_id: string;
  path: string;
  holder_actor_id: string;
  crew_run_id: string | null;
  state: string;
  created_at: string;
  released_at: string | null;
}

function toReservation(r: ReservationRow): Reservation {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    path: r.path,
    holderActorId: r.holder_actor_id,
    crewRunId: r.crew_run_id,
    state: r.state as Reservation['state'],
    createdAt: r.created_at,
    releasedAt: r.released_at,
  };
}

/** Durable SQLite-backed Store (better-sqlite3, synchronous). */
export class SqliteStore implements Store {
  private db: DB;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.exec(SCHEMA_SQL);
  }

  getTenant(id: string): Tenant | undefined {
    const r = this.db.prepare('SELECT * FROM tenant WHERE id = ?').get(id) as
      { id: string; name: string; created_at: string } | undefined;
    return r ? { id: r.id, name: r.name, createdAt: r.created_at } : undefined;
  }
  insertTenant(t: Tenant): void {
    this.db
      .prepare('INSERT INTO tenant (id, name, created_at) VALUES (?, ?, ?)')
      .run(t.id, t.name, t.createdAt);
  }

  getActor(tenantId: string, id: string): Actor | undefined {
    const r = this.db
      .prepare('SELECT * FROM actor WHERE tenant_id = ? AND id = ?')
      .get(tenantId, id) as
      | { id: string; tenant_id: string; display_name: string; kind: string; created_at: string }
      | undefined;
    return r
      ? {
          id: r.id,
          tenantId: r.tenant_id,
          displayName: r.display_name,
          kind: r.kind as Actor['kind'],
          createdAt: r.created_at,
        }
      : undefined;
  }
  insertActor(a: Actor): void {
    this.db
      .prepare(
        'INSERT INTO actor (id, tenant_id, display_name, kind, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(a.id, a.tenantId, a.displayName, a.kind, a.createdAt);
  }

  insertCredential(c: Credential): void {
    this.db
      .prepare(
        'INSERT INTO credential (id, tenant_id, actor_id, token_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(c.id, c.tenantId, c.actorId, c.tokenHash, c.createdAt, c.revokedAt);
  }
  getCredentialByTokenHash(tokenHash: string): Credential | undefined {
    const r = this.db.prepare('SELECT * FROM credential WHERE token_hash = ?').get(tokenHash) as
      | {
          id: string;
          tenant_id: string;
          actor_id: string;
          token_hash: string;
          created_at: string;
          revoked_at: string | null;
        }
      | undefined;
    return r
      ? {
          id: r.id,
          tenantId: r.tenant_id,
          actorId: r.actor_id,
          tokenHash: r.token_hash,
          createdAt: r.created_at,
          revokedAt: r.revoked_at,
        }
      : undefined;
  }

  insertMessage(m: Message): void {
    this.db
      .prepare(
        `INSERT INTO message (id, tenant_id, correlation_id, sender_actor_id, dest_kind, dest, type, body, headers, idempotency_key, reply_deadline, created_at)
         VALUES (@id, @tenantId, @correlationId, @senderActorId, @destKind, @dest, @type, @body, @headers, @idempotencyKey, @replyDeadline, @createdAt)`,
      )
      .run({
        id: m.id,
        tenantId: m.tenantId,
        correlationId: m.correlationId,
        senderActorId: m.senderActorId,
        destKind: m.destKind,
        dest: m.dest,
        type: m.type,
        body: JSON.stringify(m.body ?? null),
        headers: m.headers === null ? null : JSON.stringify(m.headers),
        idempotencyKey: m.idempotencyKey,
        replyDeadline: m.replyDeadline,
        createdAt: m.createdAt,
      });
  }
  getMessage(tenantId: string, id: string): Message | undefined {
    const r = this.db
      .prepare('SELECT * FROM message WHERE tenant_id = ? AND id = ?')
      .get(tenantId, id) as MessageRow | undefined;
    return r ? toMessage(r) : undefined;
  }
  getMessageByIdempotencyKey(tenantId: string, idempotencyKey: string): Message | undefined {
    const r = this.db
      .prepare('SELECT * FROM message WHERE tenant_id = ? AND idempotency_key = ?')
      .get(tenantId, idempotencyKey) as MessageRow | undefined;
    return r ? toMessage(r) : undefined;
  }

  insertDelivery(d: Delivery): void {
    this.db
      .prepare(
        `INSERT INTO delivery (id, tenant_id, message_id, recipient_actor_id, state, created_at, acked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(d.id, d.tenantId, d.messageId, d.recipientActorId, d.state, d.createdAt, d.ackedAt);
  }
  listPendingInbox(tenantId: string, recipientActorId: string, limit: number): InboxEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM delivery WHERE tenant_id = ? AND recipient_actor_id = ? AND state = 'pending' ORDER BY id ASC LIMIT ?`,
      )
      .all(tenantId, recipientActorId, limit) as DeliveryRow[];
    const out: InboxEntry[] = [];
    for (const row of rows) {
      const message = this.getMessage(tenantId, row.message_id);
      if (message) out.push({ delivery: toDelivery(row), message });
    }
    return out;
  }
  getDeliveryForMessageAndRecipient(
    tenantId: string,
    messageId: string,
    recipientActorId: string,
  ): Delivery | undefined {
    const r = this.db
      .prepare(
        'SELECT * FROM delivery WHERE tenant_id = ? AND message_id = ? AND recipient_actor_id = ?',
      )
      .get(tenantId, messageId, recipientActorId) as DeliveryRow | undefined;
    return r ? toDelivery(r) : undefined;
  }
  messageHasAnyDelivery(tenantId: string, messageId: string): boolean {
    const r = this.db
      .prepare('SELECT 1 FROM delivery WHERE tenant_id = ? AND message_id = ? LIMIT 1')
      .get(tenantId, messageId);
    return r !== undefined;
  }
  countDeliveriesForMessage(tenantId: string, messageId: string): number {
    const r = this.db
      .prepare('SELECT COUNT(*) AS n FROM delivery WHERE tenant_id = ? AND message_id = ?')
      .get(tenantId, messageId) as { n: number };
    return r.n;
  }
  setDeliveryState(id: string, state: DeliveryState, ackedAt: string | null): void {
    this.db
      .prepare('UPDATE delivery SET state = ?, acked_at = ? WHERE id = ?')
      .run(state, ackedAt, id);
  }

  upsertPresence(p: Presence): void {
    this.db
      .prepare(
        `INSERT INTO presence (actor_id, tenant_id, online, current_activity, last_heartbeat_at, updated_at)
         VALUES (@actorId, @tenantId, @online, @currentActivity, @lastHeartbeatAt, @updatedAt)
         ON CONFLICT(actor_id) DO UPDATE SET
           online = @online, current_activity = @currentActivity,
           last_heartbeat_at = @lastHeartbeatAt, updated_at = @updatedAt`,
      )
      .run({
        actorId: p.actorId,
        tenantId: p.tenantId,
        online: p.online ? 1 : 0,
        currentActivity: p.currentActivity,
        lastHeartbeatAt: p.lastHeartbeatAt,
        updatedAt: p.updatedAt,
      });
  }
  getPresence(tenantId: string, actorId: string): Presence | undefined {
    const r = this.db
      .prepare('SELECT * FROM presence WHERE tenant_id = ? AND actor_id = ?')
      .get(tenantId, actorId) as PresenceRow | undefined;
    return r ? toPresence(r) : undefined;
  }
  listPresence(tenantId: string): Presence[] {
    const rows = this.db
      .prepare('SELECT * FROM presence WHERE tenant_id = ?')
      .all(tenantId) as PresenceRow[];
    return rows.map(toPresence);
  }
  listOnlinePresenceAllTenants(): Presence[] {
    const rows = this.db.prepare('SELECT * FROM presence WHERE online = 1').all() as PresenceRow[];
    return rows.map(toPresence);
  }
  setPresenceOnline(actorId: string, online: boolean, updatedAt: string): void {
    this.db
      .prepare('UPDATE presence SET online = ?, updated_at = ? WHERE actor_id = ?')
      .run(online ? 1 : 0, updatedAt, actorId);
  }

  insertReservation(r: Reservation): void {
    this.db
      .prepare(
        `INSERT INTO reservation (id, tenant_id, path, holder_actor_id, crew_run_id, state, created_at, released_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.tenantId,
        r.path,
        r.holderActorId,
        r.crewRunId,
        r.state,
        r.createdAt,
        r.releasedAt,
      );
  }
  getReservation(tenantId: string, id: string): Reservation | undefined {
    const r = this.db
      .prepare('SELECT * FROM reservation WHERE tenant_id = ? AND id = ?')
      .get(tenantId, id) as ReservationRow | undefined;
    return r ? toReservation(r) : undefined;
  }
  getHeldReservationByPath(tenantId: string, path: string): Reservation | undefined {
    const r = this.db
      .prepare("SELECT * FROM reservation WHERE tenant_id = ? AND path = ? AND state = 'held'")
      .get(tenantId, path) as ReservationRow | undefined;
    return r ? toReservation(r) : undefined;
  }
  listHeldReservations(tenantId: string): Reservation[] {
    const rows = this.db
      .prepare("SELECT * FROM reservation WHERE tenant_id = ? AND state = 'held'")
      .all(tenantId) as ReservationRow[];
    return rows.map(toReservation);
  }
  releaseReservation(id: string, releasedAt: string): void {
    this.db
      .prepare("UPDATE reservation SET state = 'released', released_at = ? WHERE id = ?")
      .run(releasedAt, id);
  }
  releaseHeldReservationsByHolder(holderActorId: string, releasedAt: string): string[] {
    const rows = this.db
      .prepare("SELECT path FROM reservation WHERE holder_actor_id = ? AND state = 'held'")
      .all(holderActorId) as Array<{ path: string }>;
    this.db
      .prepare(
        "UPDATE reservation SET state = 'released', released_at = ? WHERE holder_actor_id = ? AND state = 'held'",
      )
      .run(releasedAt, holderActorId);
    return rows.map((r) => r.path);
  }

  close(): void {
    this.db.close();
  }
}
