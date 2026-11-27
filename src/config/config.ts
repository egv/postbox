import { loadSharedFile } from './shared-file';
import { validateSharedConfiguration } from '../contracts/shared';
import type { SharedConfiguration } from '../domain/shared';
import { delimiter } from 'node:path';

export type AuthMode = 'local' | 'multi';

/**
 * Curated fallback models offered when POSTBOX_MODELS is unset. A free-typed
 * model is still accepted everywhere; this is only the suggestion list.
 */
export const DEFAULT_MODELS: string[] = [
  'claude-opus-4-8',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
];

export interface Config {
  /** Optional new owned-storage root/host; absent means allocation disabled. */
  storageRoot?: string;
  storageHostId?: string;
  dbPath: string;
  listenerProfile: 'legacy' | 'shared';
  shared?: SharedConfiguration;
  missionControlUrl?: string;
  /** Shared scope IDs deliberately published to anonymous Mission Control viewers. */
  missionControlPublicScopes?: string[];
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
  /**
   * How long an actor may be silent before the reaper declares it dead. Crew
   * members are LLM agents that go silent for minutes doing real work (reading a
   * repo, running a test suite), so this must be minutes — not the old
   * `missedHeartbeatsThreshold * heartbeatIntervalMs` (~15s), which reaped every
   * working member. Any crew tool call also refreshes the member's presence.
   */
  livenessWindowMs: number;
  /** How long to wait for a spawned crew member to join before degrading (FR-018). */
  spawnJoinTimeoutMs: number;
  /** Retention window before deliveries/crew runs are aged out (FR-035). */
  retentionMs: number;
  /** Default per-role models used when a crew run does not specify them. */
  defaultModels: { planner?: string; worker?: string; reviewer?: string };
  /** Models the operator can pick from in the settings UI (FR-003). */
  models: string[];
  /**
   * Engine-wide hard cap on the total number of concurrently-live crew workers
   * across every run (FR-007). Elastic scaling only spawns within the remaining
   * global headroom, so a run (or many) can never spawn hundreds of agents.
   */
  maxWorkers: number;
  /**
   * Default per-project max parallel workers used when a project has no explicit
   * `max_parallel_workers` and the run gave no override (FR-006).
   */
  defaultProjectMaxWorkers: number;
  /** Enforce the installed member cap at all reservation boundaries in embedded mode. */
  embeddedAdmission?: boolean;
  /**
   * Max bytes of a repo's `.postbox/crew.yaml` the engine will read/parse
   * (feature 010 FR-002/FR-006). A larger file is rejected (treated as a parse
   * error → fallback to global + warning) so a pathological file can neither
   * exhaust memory nor crash the engine.
   */
  crewFileMaxBytes: number;
}

function intFromEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Parse POSTBOX_MODELS, accepting either OS-path-separated or comma-separated
 * entries, trimming and de-duplicating. Falls back to the curated defaults when
 * unset or empty after parsing.
 */
function modelsFromEnv(value: string | undefined): string[] {
  if (value === undefined || value.trim() === '') return [...DEFAULT_MODELS];
  const seen = new Set<string>();
  const models: string[] = [];
  for (const raw of value.split(delimiter).flatMap((part) => part.split(','))) {
    const model = raw.trim();
    if (model && !seen.has(model)) {
      seen.add(model);
      models.push(model);
    }
  }
  return models.length > 0 ? models : [...DEFAULT_MODELS];
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  shared?: SharedConfiguration,
): Config {
  if (env.POSTBOX_LISTENER_PROFILE && !['legacy', 'shared'].includes(env.POSTBOX_LISTENER_PROFILE))
    throw new Error('invalid listener profile');
  if (env.SHARED_CONFIG_FILE && env.POSTBOX_LISTENER_PROFILE !== 'shared')
    throw new Error('private shared configuration requires shared profile');
  if (env.POSTBOX_LISTENER_PROFILE === 'shared' && !shared && env.SHARED_CONFIG_FILE)
    shared = loadSharedFile(env.SHARED_CONFIG_FILE);
  if (env.POSTBOX_LISTENER_PROFILE === 'shared' && !shared)
    throw new Error(
      'shared startup requires a privately provisioned registry, replay key and repository verifier',
    );
  if (shared) validateSharedConfiguration(shared);
  const authMode: AuthMode = env.AUTH_MODE === 'multi' ? 'multi' : 'local';
  const missionControlPublicScopes = [
    ...new Set(
      (env.POSTBOX_MISSION_CONTROL_PUBLIC_SCOPES ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
  return {
    storageRoot: env.POSTBOX_STORAGE_ROOT || undefined,
    storageHostId: env.POSTBOX_STORAGE_HOST_ID || undefined,
    listenerProfile: env.POSTBOX_LISTENER_PROFILE === 'shared' ? 'shared' : 'legacy',
    ...(shared ? { shared } : {}),
    ...(env.POSTBOX_MISSION_CONTROL_URL?.trim()
      ? { missionControlUrl: env.POSTBOX_MISSION_CONTROL_URL.trim() }
      : {}),
    ...(missionControlPublicScopes.length ? { missionControlPublicScopes } : {}),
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
    // 30 min: comfortably covers an LLM agent reading a large repo or running a
    // multi-minute test suite between tool calls. A genuinely dead member is still
    // detected and healed within this window.
    livenessWindowMs: intFromEnv(env.POSTBOX_LIVENESS_WINDOW_MS, 30 * 60 * 1000),
    // 5 min: a planner reading a big repo before it first checks in.
    spawnJoinTimeoutMs: intFromEnv(env.SPAWN_JOIN_TIMEOUT_MS, 5 * 60 * 1000),
    retentionMs: intFromEnv(env.RETENTION_MS, 7 * 24 * 60 * 60 * 1000),
    defaultModels: {
      planner: env.MODEL_PLANNER,
      worker: env.MODEL_WORKER,
      reviewer: env.MODEL_REVIEWER,
    },
    models: modelsFromEnv(env.POSTBOX_MODELS),
    maxWorkers: intFromEnv(env.POSTBOX_MAX_WORKERS, 16),
    defaultProjectMaxWorkers: intFromEnv(env.POSTBOX_PROJECT_MAX_WORKERS, 4),
    crewFileMaxBytes: intFromEnv(env.POSTBOX_CREW_FILE_MAX_BYTES, 64 * 1024),
  };
}
