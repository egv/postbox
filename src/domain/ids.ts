import { ulid } from 'ulid';

/**
 * Generate a new ULID — lexicographically sortable by creation time, globally
 * unique, URL-safe. Used for all message/delivery/crew/task ids and correlation
 * ids so per-recipient inbox ordering by id is best-effort by receive time.
 */
export function newId(): string {
  return ulid();
}

/** Generate a correlation id for tracing a message or request end to end. */
export function newCorrelationId(): string {
  return ulid();
}
