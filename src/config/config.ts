export type AuthMode = 'local' | 'multi';

export interface Config {
  dbPath: string;
  authMode: AuthMode;
  port: number;
  /** Bind address. In local (unauthenticated) mode this is forced to loopback. */
  host: string;
  /** Max seconds a long-poll inbox fetch may block (FR-010). */
  maxLongPollSeconds: number;
  /** Max accepted message body size in bytes (FR-009). */
  maxBodyBytes: number;
  /** Heartbeat interval crew members should use (ms). */
  heartbeatIntervalMs: number;
  /** Missed heartbeats before an actor/member is considered dead (FR-025). */
  missedHeartbeatsThreshold: number;
  /** How long to wait for a spawned crew member to join before degrading (FR-018). */
  spawnJoinTimeoutMs: number;
  /** Retention window before deliveries/crew runs are aged out (FR-035). */
  retentionMs: number;
  /** Default per-role models used when a crew run does not specify them. */
  defaultModels: { planner?: string; worker?: string; reviewer?: string };
}

function intFromEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const authMode: AuthMode = env.AUTH_MODE === 'multi' ? 'multi' : 'local';
  return {
    dbPath: env.POSTBOX_DB ?? ':memory:',
    authMode,
    port: intFromEnv(env.PORT, 7000),
    // Local mode is unauthenticated, so it MUST stay on loopback; multi mode may
    // bind elsewhere (default all interfaces) since every request is credentialed.
    host: authMode === 'local' ? '127.0.0.1' : (env.HOST ?? '0.0.0.0'),
    maxLongPollSeconds: intFromEnv(env.MAX_LONGPOLL_SECONDS, 60),
    maxBodyBytes: intFromEnv(env.MAX_BODY_BYTES, 256 * 1024),
    heartbeatIntervalMs: intFromEnv(env.HEARTBEAT_INTERVAL_MS, 5000),
    missedHeartbeatsThreshold: intFromEnv(env.MISSED_HEARTBEATS_THRESHOLD, 3),
    spawnJoinTimeoutMs: intFromEnv(env.SPAWN_JOIN_TIMEOUT_MS, 60000),
    retentionMs: intFromEnv(env.RETENTION_MS, 7 * 24 * 60 * 60 * 1000),
    defaultModels: {
      planner: env.MODEL_PLANNER,
      worker: env.MODEL_WORKER,
      reviewer: env.MODEL_REVIEWER,
    },
  };
}
