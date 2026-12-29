#!/usr/bin/env node
import { lstatSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { remoteId } from '../adapters/github';
import {
  DEFAULT_OVERNIGHT_ARCHIVE_KEY_ENV,
  parseOvernightArchiveKey,
  type OvernightLifecycleOptions,
} from '../adapters/overnight-lifecycle';
import { loadConfig } from '../config/config';
import {
  getSharedCredentialPlaneConfig,
  getSharedPortalConfig,
  loadSharedFile,
} from '../config/shared-file';
import type { SharedConfiguration, SharedRepositoryIdentity } from '../domain/shared';
import { buildApp, configuredCredentialPlane, type CredentialPlaneOptions } from '../http/app';
import { registerPoolJoinRoutes } from '../http/routes/pool-join';
import { logger } from '../obs/logger';
import { ClaudexorManager } from '../services/claudexor-manager';
import { buildServices } from '../services/container';
import type { KeyVaultService } from '../services/key-vault';
import { PoolInvitesService } from '../services/pool-invites';
import { PortalAuthService } from '../services/portal-auth';
import { SHARED_REPO_PATHS_ENV, parseSharedRepoPaths } from '../services/shared';
import { SqliteStore } from '../store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../store/store';
import { isCoordinatorInitCommand, runCoordinatorCli } from './coordinator-init';
import { poolHttpUrl, readPoolJson } from './pool-network';

export function parseOvernightUpArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): OvernightLifecycleOptions | undefined {
  const { values, tokens } = parseArgs({
    args: [...args],
    options: {
      overnight: { type: 'boolean' },
      'idle-grace-ms': { type: 'string' },
      'archive-path': { type: 'string' },
      'archive-key-env': { type: 'string' },
    },
    tokens: true,
  });
  if (!tokens.length) return undefined;
  if (!values.overnight) throw new Error('Overnight options require --overnight');
  if (new Set(tokens.map((token) => token.kind === 'option' && token.name)).size !== tokens.length)
    throw new Error('Overnight options may only be specified once');

  const rawGrace = values['idle-grace-ms'];
  const idleGraceMs = rawGrace === undefined ? undefined : Number(rawGrace);
  if (rawGrace !== undefined && (!/^\d+$/.test(rawGrace) || !Number.isSafeInteger(idleGraceMs)))
    throw new Error('--idle-grace-ms must be a nonnegative integer');
  const archivePath = values['archive-path'];
  if (archivePath !== undefined && (!archivePath.trim() || archivePath.includes('\0')))
    throw new Error('--archive-path must be a nonempty file path');
  const archiveKeyEnv = values['archive-key-env'] ?? DEFAULT_OVERNIGHT_ARCHIVE_KEY_ENV;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(archiveKeyEnv))
    throw new Error('--archive-key-env must name an environment variable');
  parseOvernightArchiveKey(env[archiveKeyEnv]);
  return { enabled: true, idleGraceMs, archivePath, archiveKeyEnv, env };
}

const parseGitHubJson = JSON.parse as (
  text: string,
  reviver: (key: string, value: unknown, context?: { source?: string }) => unknown,
) => unknown;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function verifier(base: URL) {
  const prefix = base.href.replace(/\/+$/, '');
  return async (token: string, repository: SharedRepositoryIdentity) => {
    if (!token || /[^\x21-\x7e]/.test(token)) return null;
    async function get(path: string) {
      const response = await fetch(`${prefix}${path}`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2026-03-10',
        },
      });
      if (!response.ok) {
        await response.body?.cancel();
        if ([401, 403, 404].includes(response.status)) return undefined;
        throw new Error('GitHub identity request unsuccessful');
      }
      return object(
        await readPoolJson(response, 128 * 1024, (body) =>
          parseGitHubJson(body, (key, value, context) =>
            key === 'id' && typeof value === 'number' && !Number.isSafeInteger(value)
              ? (context?.source ?? value)
              : value,
          ),
        ),
      );
    }
    const owner = encodeURIComponent(repository.owner);
    const name = encodeURIComponent(repository.repository);
    const user = await get('/user');
    if (!user || user.type !== 'User' || typeof user.login !== 'string') return null;
    const repo = await get(`/repos/${owner}/${name}`);
    if (
      !repo ||
      remoteId(repo.id) !== repository.repositoryId ||
      typeof repo.full_name !== 'string' ||
      repo.full_name.toLowerCase() !==
        `${repository.owner}/${repository.repository}`.toLowerCase() ||
      object(repo.permissions)?.pull !== true
    )
      return null;
    return { githubUserId: remoteId(user.id), githubLogin: user.login };
  };
}

/** How often the private configuration is re-stamped for live changes (mtime/size/inode). */
const SHARED_CONFIG_SYNC_INTERVAL_MS = 2_000;

/** Registry keys that came from the private configuration file (not from SQLite or invites). */
export interface RegistryBacking {
  credentials: Set<string>;
  designs: Set<string>;
}
/** Snapshot of the file-backed keys; taken right after `loadConfig`, before services hydrate. */
export function registryBacking(shared: SharedConfiguration): RegistryBacking {
  return {
    credentials: new Set(shared.credentials.map((credential) => credential.id)),
    designs: new Set((shared.acceptedDesigns ?? []).map((design) => design.receiptId)),
  };
}

/** Identity of the configuration file as the filesystem currently presents it; undefined when it
 * is missing or not a regular file (loadSharedFile enforces the full hygiene on reload). */
function configStamp(path: string): string | undefined {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return undefined;
  }
  return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : undefined;
}

/** Resolve the vault master key path: explicit env, explicit config field, or sibling `vault.key`. */
function resolveVaultKeyPath(
  env: NodeJS.ProcessEnv,
  configuredPath: string | undefined,
): string | undefined {
  const explicit = env.POSTBOX_VAULT_KEY_FILE?.trim() || configuredPath;
  if (explicit) return explicit;
  if (!env.SHARED_CONFIG_FILE) return undefined;
  const sibling = join(dirname(env.SHARED_CONFIG_FILE), 'vault.key');
  try {
    return lstatSync(sibling).isFile() ? sibling : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Prepare a replacement registry without mutating the live array or its entries. Same-key
 * entries are replaced at their existing positions (so omitted optional properties cannot
 * preserve stale grants), new ones are appended, and entries that left the file are dropped.
 * Runtime entries that never came from the file are kept untouched. Services read the current
 * `shared.credentials` / `acceptedDesigns` on each pass; earlier snapshots remain unchanged.
 */
function mergeRegistry<T extends object>(
  live: readonly T[],
  next: readonly T[],
  configBacked: ReadonlySet<string>,
  keyOf: (entry: T) => string,
): T[] {
  const incoming = new Set(next.map(keyOf));
  const merged = live.filter((entry) => {
    const key = keyOf(entry);
    return !configBacked.has(key) || incoming.has(key);
  });
  for (const entry of next) {
    const index = merged.findIndex((candidate) => keyOf(candidate) === keyOf(entry));
    if (index === -1) merged.push(entry);
    else merged[index] = entry;
  }
  return merged;
}

/**
 * Live hot-sync of `SHARED_CONFIG_FILE`: when the file changes (for example `postbox coordinator
 * repo add` adding a scope to the automation and operator credentials), the reloaded registry is
 * prepared as replacement arrays and published together so the running coordinator starts polling
 * the new repository without a restart and existing scopes keep working. A file that fails strict
 * validation is never applied; the current registry stays and a warning is logged (paths and
 * counts only, never contents).
 * Changes to `approvedProfileManifests` or `verifierKeys` require a clean restart so trust is
 * never partially mixed at runtime.
 * Returns the stop function; the timer is unref'd so it never keeps the process alive.
 *
 * `backing` must be captured with `registryBacking()` BEFORE any service hydrates runtime
 * (pool-invite) credentials into the same arrays: only file-backed entries are ever replaced or
 * dropped, so enrolled runners restored from SQLite survive every reload.
 */
export function watchSharedConfiguration(
  shared: SharedConfiguration,
  path: string,
  backing: RegistryBacking = registryBacking(shared),
): () => void {
  const configBacked = backing.credentials;
  const designBacked = backing.designs;
  const bootApprovedProfileManifests = canonicalCrewPayload(shared.approvedProfileManifests);
  const bootVerifierKeys = canonicalCrewPayload(shared.verifierKeys);
  let stamp = configStamp(path);
  const sync = () => {
    const next = configStamp(path);
    if (next === undefined || next === stamp) return;
    let reloaded: ReturnType<typeof loadSharedFile>;
    try {
      reloaded = loadSharedFile(path);
    } catch {
      logger.warn(
        { path },
        'shared configuration changed but failed validation; keeping the current registry',
      );
      return;
    }
    // Constitution II (tenant isolation): a valid file for ANOTHER collaboration must never be
    // merged into this registry. Services keep the original tenant, database and replay key, so
    // such a file is rejected before either array is touched; the last matching registry stays.
    if (reloaded.collaborationId !== shared.collaborationId) {
      logger.warn(
        { path },
        'shared configuration belongs to a different collaboration; keeping the current registry',
      );
      return;
    }
    // Verification trust fields (manifests and public verifier keys) require a restart; reject
    // the entire reload atomically so credentials/designs never mix with changed trust anchors.
    if (
      canonicalCrewPayload(reloaded.approvedProfileManifests) !== bootApprovedProfileManifests ||
      canonicalCrewPayload(reloaded.verifierKeys) !== bootVerifierKeys
    ) {
      logger.warn(
        { path },
        'shared verification trust configuration changed; restart required; keeping the current registry',
      );
      return;
    }
    const credentials = mergeRegistry(
      shared.credentials,
      reloaded.credentials,
      configBacked,
      (entry) => entry.id,
    );
    const acceptedDesigns =
      reloaded.acceptedDesigns || shared.acceptedDesigns
        ? mergeRegistry(
            shared.acceptedDesigns ?? [],
            reloaded.acceptedDesigns ?? [],
            designBacked,
            (entry) => entry.receiptId,
          )
        : undefined;
    const nextBacking = registryBacking(reloaded);

    // Publish only after both registries and their backing keys are ready. Keep these assignments
    // synchronous and adjacent so no authentication/authorization pass observes a mixed reload.
    shared.credentials = credentials;
    shared.acceptedDesigns = acceptedDesigns;
    configBacked.clear();
    for (const key of nextBacking.credentials) configBacked.add(key);
    designBacked.clear();
    for (const key of nextBacking.designs) designBacked.add(key);
    stamp = next;
    logger.info(
      {
        path,
        credentials: shared.credentials.length,
        designs: shared.acceptedDesigns?.length ?? 0,
      },
      'shared configuration reloaded',
    );
  };
  const timer = setInterval(sync, SHARED_CONFIG_SYNC_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export interface PoolCoordinatorHandle {
  app: FastifyInstance;
  /** Address the HTTP listener bound to. */
  address: string;
  shared: SharedConfiguration;
  database: Database.Database;
  store: SqliteStore;
  invites: PoolInvitesService;
  /** Factory Web Portal identity service; absent when the private config has no `portal` block. */
  portalAuth: PortalAuthService | undefined;
  /** Spec 055 encrypted API key vault; present whenever `vault.key` is provisioned. */
  keyVault: KeyVaultService | undefined;
  /** Spec 055 managed Claudexor OAuth account pool; present when a daemon URL is configured. */
  claudexor: ClaudexorManager | undefined;
  /** Idempotent: closes the HTTP app (stopping the config watcher and Claudexor) and the store. */
  close(): Promise<void>;
}

/** Boots the coordinator and returns its handle without installing signal handlers. */
export async function startPoolCoordinator(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PoolCoordinatorHandle> {
  const config = loadConfig(env);
  const { shared } = config;
  const coordinatorUrl = env.POSTBOX_POOL_COORDINATOR_URL;
  const binaryBaseUrl = env.POSTBOX_POOL_BINARY_BASE_URL;
  const affinitySeconds = env.POSTBOX_POOL_REWORK_AFFINITY_SECONDS?.trim();
  if (config.listenerProfile !== 'shared' || !shared || !coordinatorUrl || !binaryBaseUrl)
    throw new Error('Pool coordinator needs a private shared config and both public pool URLs');
  if (!env.POSTBOX_DB || config.dbPath === ':memory:')
    throw new Error('Pool coordinator needs a persistent POSTBOX_DB path');
  if (poolHttpUrl(coordinatorUrl).pathname !== '/')
    throw new Error('Expected a coordinator origin');
  poolHttpUrl(binaryBaseUrl);
  shared.artifactOrigins = [
    ...new Set([...(shared.artifactOrigins ?? []), poolHttpUrl(coordinatorUrl).origin]),
  ];
  const envFlagOn = (value: string | undefined) => value !== 'false' && value !== '0';
  if (env.POSTBOX_DISCOVERY_SCAN_INTERVAL_MS !== undefined) {
    shared.discoveryScanIntervalMs = Number(env.POSTBOX_DISCOVERY_SCAN_INTERVAL_MS);
  } else {
    shared.discoveryScanIntervalMs ??= 60_000;
  }
  shared.singleTaskQaFastTrack =
    env.POSTBOX_SINGLE_TASK_QA_FAST_TRACK !== undefined
      ? envFlagOn(env.POSTBOX_SINGLE_TASK_QA_FAST_TRACK)
      : (shared.singleTaskQaFastTrack ?? true);
  shared.autoMergePullRequests =
    env.POSTBOX_AUTO_MERGE_PRS !== undefined
      ? envFlagOn(env.POSTBOX_AUTO_MERGE_PRS)
      : (shared.autoMergePullRequests ?? true);
  const sharedBootstrap = shared as SharedConfiguration & {
    deterministicPeerSequencing?: boolean;
  };
  sharedBootstrap.deterministicPeerSequencing =
    env.POSTBOX_DETERMINISTIC_PEER_SEQUENCING !== undefined
      ? envFlagOn(env.POSTBOX_DETERMINISTIC_PEER_SEQUENCING)
      : (sharedBootstrap.deterministicPeerSequencing ?? true);
  // File-backed registry keys, captured before PoolInvitesService restores SQLite-backed runner
  // credentials into the same arrays; the hot-sync then never drops an enrolled runner.
  const fileBacked = registryBacking(shared);
  const verifyGitHubIdentity = verifier(
    poolHttpUrl(env.POSTBOX_POOL_GITHUB_API_URL ?? 'https://api.github.com'),
  );
  const database = new Database(config.dbPath);
  const store = new SqliteStore(config.dbPath, () => database);
  let app: ReturnType<typeof buildApp> | undefined;
  let stopWatching: (() => void) | undefined;
  let claudexor: ClaudexorManager | undefined;
  try {
    const verificationBundleRepoPaths = parseSharedRepoPaths(env[SHARED_REPO_PATHS_ENV]);
    const services = buildServices(config, store);
    const invites = new PoolInvitesService({
      coordinatorUrl,
      binaryBaseUrl,
      database,
      store,
      shared,
      verifyGitHubIdentity,
      reworkAffinitySeconds: affinitySeconds ? Number(affinitySeconds) : undefined,
      publicationGitConfig: env.POSTBOX_POOL_GIT_CONFIG_FILE,
      publicationBaseBranch: env.POSTBOX_POOL_BASE_BRANCH,
      githubClientId: env.POSTBOX_GITHUB_CLIENT_ID,
      artifactDirectory: resolve(env.POSTBOX_POOL_ARTIFACT_DIR ?? `${config.dbPath}.artifacts`),
      ...(env.POSTBOX_POOL_VERIFICATION_BUNDLE_DIR
        ? { verificationBundleDirectory: resolve(env.POSTBOX_POOL_VERIFICATION_BUNDLE_DIR) }
        : {}),
      ...(verificationBundleRepoPaths.size > 0
        ? {
            verificationBundleRepoPath: ({ owner, repository }) =>
              verificationBundleRepoPaths.get(`${owner}/${repository}`.toLowerCase()) ?? '',
          }
        : {}),
      bus: services.bus,
      wakeup: services.wakeup,
    });
    // Factory Web Portal (Spec 054): durable sessions in the coordinator's own SQLite file.
    const portal = getSharedPortalConfig(shared);
    const portalAuth = portal
      ? new PortalAuthService({ store, shared, coordinatorUrl, portal, database })
      : undefined;
    // Central Credential Plane (Spec 055): encrypted key vault + optional Claudexor account pool.
    const credentialConfig = getSharedCredentialPlaneConfig(shared);
    const vaultKeyPath = resolveVaultKeyPath(env, credentialConfig?.vaultKeyFile);
    const claudexorDaemonUrl = env.POSTBOX_CLAUDEXOR_DAEMON_URL?.trim();
    const claudexorTokenFile = env.POSTBOX_CLAUDEXOR_TOKEN_FILE?.trim();
    const claudexorConfigDir = env.CLAUDEXOR_CONFIG_DIR?.trim();
    if (claudexorDaemonUrl) {
      claudexor = new ClaudexorManager({
        hosts: [
          {
            hostId: env.POSTBOX_CLAUDEXOR_HOST_ID?.trim() || 'coordinator',
            mode: 'attach',
            baseUrl: claudexorDaemonUrl,
            ...(claudexorTokenFile ? { tokenFile: resolve(claudexorTokenFile) } : {}),
            ...(claudexorConfigDir ? { configDir: resolve(claudexorConfigDir) } : {}),
          },
        ],
        database,
        warn: (event, message) => logger.warn(event, message),
      });
    }
    const credentialPlane: CredentialPlaneOptions | undefined = vaultKeyPath
      ? configuredCredentialPlane({
          database,
          vaultKeyPath,
          ...(credentialConfig?.llmUpstreams
            ? { coordinatorConfig: { llmUpstreams: credentialConfig.llmUpstreams } }
            : {}),
          ...(claudexor ? { claudexor } : {}),
          ...(env.POSTBOX_VAULT_ALLOW_LOOPBACK_HTTP === '1' ? { allowLoopbackHttp: true } : {}),
        })
      : claudexor
        ? { claudexor }
        : undefined;
    const keyVault = credentialPlane?.keyVault;
    // Factory Operator Console (Spec 057): shares the live invite authority and credential pool.
    app = buildApp(services, {
      portalAuth,
      coordinatorUrl,
      ...(credentialPlane ? { credentialPlane } : {}),
      factoryOperator: {
        poolInvites: invites,
        coordinatorUrl,
      },
    });
    if (claudexor) {
      const managedClaudexor = claudexor;
      app.addHook('onClose', async () => managedClaudexor.stop());
    }
    registerPoolJoinRoutes(app, invites);
    // Live registry sync from the private configuration file, if the registry came from one.
    if (env.SHARED_CONFIG_FILE) {
      stopWatching = watchSharedConfiguration(shared, env.SHARED_CONFIG_FILE, fileBacked);
      const stop = stopWatching;
      app.addHook('onClose', async () => stop());
    }
    const address = await app.listen({ host: config.host, port: config.port });
    let closing: Promise<void> | undefined;
    const close = () => {
      closing ??= app!.close().finally(() => store.close());
      return closing;
    };
    return {
      app,
      address,
      shared,
      database,
      store,
      invites,
      portalAuth,
      keyVault,
      claudexor,
      close,
    };
  } catch (error) {
    stopWatching?.();
    try {
      await app?.close();
    } finally {
      await claudexor?.stop().catch(() => undefined);
      store.close();
    }
    throw error;
  }
}

export async function runPoolCoordinator(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const handle = await startPoolCoordinator(env);
  const shutdown = () => {
    void handle.close().catch(() => {
      logger.error('pool coordinator shutdown failed');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  logger.info({ address: handle.address }, 'postbox pool coordinator HTTP listening');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const argv = process.argv.slice(2);
  // `init` / `repo add|list` / `service install` are offline provisioning commands; `start` or no
  // subcommand boots the coordinator. Help prints the coordinator CLI usage.
  const help = argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h';
  if (isCoordinatorInitCommand(argv) || help)
    void runCoordinatorCli(help ? ['--help'] : argv).then(
      (code) => {
        process.exitCode = code;
      },
      () => {
        logger.error('postbox coordinator command failed');
        process.exitCode = 1;
      },
    );
  else if (argv[0] === 'start' || argv.length === 0)
    void runPoolCoordinator().catch(() => {
      logger.error('pool coordinator startup failed');
      process.exitCode = 1;
    });
  else {
    process.stderr.write(`postbox coordinator: unknown subcommand "${argv[0]}"\n`);
    process.exitCode = 2;
  }
}
