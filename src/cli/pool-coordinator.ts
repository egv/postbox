#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { remoteId } from '../adapters/github';
import {
  DEFAULT_OVERNIGHT_ARCHIVE_KEY_ENV,
  parseOvernightArchiveKey,
  type OvernightLifecycleOptions,
} from '../adapters/overnight-lifecycle';
import { loadConfig } from '../config/config';
import type { SharedRepositoryIdentity } from '../domain/shared';
import { buildApp } from '../http/app';
import { registerPoolJoinRoutes } from '../http/routes/pool-join';
import { logger } from '../obs/logger';
import { buildServices } from '../services/container';
import { PoolInvitesService } from '../services/pool-invites';
import { SqliteStore } from '../store/sqlite/sqlite-store';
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

export async function runPoolCoordinator(env: NodeJS.ProcessEnv = process.env): Promise<void> {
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
  const verifyGitHubIdentity = verifier(
    poolHttpUrl(env.POSTBOX_POOL_GITHUB_API_URL ?? 'https://api.github.com'),
  );
  const database = new Database(config.dbPath);
  const store = new SqliteStore(config.dbPath, () => database);
  let app: ReturnType<typeof buildApp> | undefined;
  try {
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
      bus: services.bus,
      wakeup: services.wakeup,
    });
    app = buildApp(services);
    registerPoolJoinRoutes(app, invites);
    const address = await app.listen({ host: config.host, port: config.port });
    let closing: Promise<void> | undefined;
    const shutdown = () => {
      closing ??= app!.close().finally(() => store.close());
      void closing.catch(() => {
        logger.error('pool coordinator shutdown failed');
        process.exitCode = 1;
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    logger.info({ address }, 'postbox pool coordinator HTTP listening');
  } catch (error) {
    try {
      await app?.close();
    } finally {
      store.close();
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  void runPoolCoordinator().catch(() => {
    logger.error('pool coordinator startup failed');
    process.exitCode = 1;
  });
}
