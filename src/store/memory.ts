import { SqliteStore } from './sqlite/sqlite-store';

/**
 * Isolated, non-durable Store using the shared SQLite implementation.
 * Call close() for deterministic cleanup. If omitted, better-sqlite3's native
 * Database destructor finalizes statements and closes the connection when its
 * JS owner is collected; neither this wrapper nor the binding roots that owner.
 * No finalizer holding a strong reference to the database is needed here.
 */
export class MemoryStore extends SqliteStore {
  constructor() {
    super(':memory:');
  }
}
