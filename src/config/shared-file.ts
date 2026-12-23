import { createPrivateKey, createPublicKey } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute } from 'node:path';
import { GitHubClient, PipelineGitHubClient } from '../adapters/github';
import { vaultUpstreamOverridesSchema } from '../contracts/credential-plane';
import { validateSharedConfiguration } from '../contracts/shared';
import { conforms } from '../contracts/validation';
import type { VaultUpstreamOverrides } from '../domain/credential-plane';
import type { SharedConfiguration } from '../domain/shared';

const SPKI_PUBLIC_KEY_PEM =
  /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r?\n]+-----END PUBLIC KEY-----$/;

/** Ensure verifier key records carry strictly Ed25519 SPKI public PEMs with zero private material. */
function assertPublicEd25519VerifierKeys(verifierKeys: unknown): void {
  if (!Array.isArray(verifierKeys)) throw new Error('invalid private verifier key registry');
  for (const entry of verifierKeys) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('invalid private verifier key registry');
    }
    const publicKey = (entry as Record<string, unknown>).publicKey;
    if (typeof publicKey !== 'string') {
      throw new Error('invalid private verifier key registry');
    }
    const trimmed = publicKey.trim();
    if (/PRIVATE\s+KEY/i.test(publicKey) || !SPKI_PUBLIC_KEY_PEM.test(trimmed)) {
      throw new Error('invalid private verifier key registry');
    }
    let acceptedAsPrivate = false;
    try {
      createPrivateKey(trimmed);
      acceptedAsPrivate = true;
    } catch {
      acceptedAsPrivate = false;
    }
    if (acceptedAsPrivate) {
      throw new Error('invalid private verifier key registry');
    }
    const parsed = createPublicKey({ key: trimmed, format: 'pem', type: 'spki' });
    if (parsed.type !== 'public' || parsed.asymmetricKeyType !== 'ed25519') {
      throw new Error('invalid private verifier key registry');
    }
  }
}

/** Owner-only, bounded, non-symlink private provisioning; called before Store.
 * `exactMode` demands an exact permission set on the opened descriptor (portal secrets: 0600). */
function privateBytes(path: unknown, maxBytes: number, exactMode?: number): Buffer {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('invalid private file');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > maxBytes ||
      (exactMode === undefined ? (stat.mode & 0o077) !== 0 : (stat.mode & 0o7777) !== exactMode) ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error('private file ownership required');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
/** Portal secrets additionally require a canonical path (no symlinked file or parent directory)
 * and exactly 0600 on the opened descriptor. */
function portalPrivateBytes(path: unknown, maxBytes: number): Buffer {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('invalid private file');
  const stat = lstatSync(path);
  if (!stat.isFile() || realpathSync(path) !== path)
    throw new Error('canonical private file required');
  return privateBytes(path, maxBytes, 0o0600);
}
/** Never caches or exposes the secret; runtime rotation/revocation is checked each pass. */
export function readAutomationCredential(path: string): string {
  try {
    if (realpathSync(path) !== path) throw new Error('canonical private credential required');
    const bearer = privateBytes(path, 8192).toString('utf8').trim();
    if (!bearer || /\s/.test(bearer)) throw new Error('invalid private credential');
    return bearer;
  } catch {
    throw new Error('automation credential unavailable');
  }
}
const record = (value: unknown, keys: string[]): Record<string, unknown> => {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    throw new Error('invalid private configuration');
  return value as Record<string, unknown>;
};

/** Optional Factory Web Portal block of the private shared configuration. */
export interface SharedPortalConfiguration {
  githubClientId: string;
  /** OAuth confidential-client secret; absent for public PKCE-only clients. */
  githubClientSecret?: string;
  /** HMAC-SHA256 session cookie signing key; defaults to the shared replay key. */
  sessionSigningKey: Uint8Array;
  allowedOrgs?: string[];
  /** Canonical `owner/repo` entries. */
  allowedRepos?: string[];
  operatorLogins?: string[];
  githubOAuthBaseUrl?: string;
  githubApiBaseUrl?: string;
  sessionTtlMs?: number;
  standingVerifyTtlMs?: number;
}
/** Optional Credential Plane settings carried in `coordinator.json` (Spec 055). */
export interface SharedCredentialPlaneConfiguration {
  vaultKeyFile?: string;
  llmUpstreams?: VaultUpstreamOverrides;
}
export type LoadedSharedConfiguration = SharedConfiguration & {
  portal?: SharedPortalConfiguration;
  credentialPlane?: SharedCredentialPlaneConfiguration;
};
const portalConfigurations = new WeakMap<SharedConfiguration, SharedPortalConfiguration>();
const credentialPlaneConfigurations = new WeakMap<
  SharedConfiguration,
  SharedCredentialPlaneConfiguration
>();
/** Portal settings of a loaded registry; undefined when the private file has no `portal` block. */
export function getSharedPortalConfig(
  shared: SharedConfiguration,
): SharedPortalConfiguration | undefined {
  return portalConfigurations.get(shared);
}
/** Credential-plane settings of a loaded registry; undefined when absent in `coordinator.json`. */
export function getSharedCredentialPlaneConfig(
  shared: SharedConfiguration,
): SharedCredentialPlaneConfiguration | undefined {
  return credentialPlaneConfigurations.get(shared);
}

/** GitHub login: alphanumeric groups joined by single hyphens; never a leading/trailing hyphen. */
const GITHUB_LOGIN = /^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/;
const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]{1,100}$/;
const PORTAL_CLIENT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const PORTAL_LIST_LIMIT = 256;
const PORTAL_DEFAULT_STANDING_VERIFY_TTL_MS = 900_000;
const PORTAL_BOUNDED: Record<'sessionTtlMs' | 'standingVerifyTtlMs', readonly [number, number]> = {
  sessionTtlMs: [60_000, 2_592_000_000],
  standingVerifyTtlMs: [1_000, 86_400_000],
};
const isLogin = (entry: string): boolean => entry.length <= 39 && GITHUB_LOGIN.test(entry);
const isRepository = (entry: string): boolean => {
  const [owner, repository, ...rest] = entry.split('/');
  return (
    rest.length === 0 &&
    !!owner &&
    !!repository &&
    repository !== '.' &&
    repository !== '..' &&
    isLogin(owner) &&
    GITHUB_REPOSITORY.test(repository)
  );
};
function portalList(value: unknown, valid: (entry: string) => boolean): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > PORTAL_LIST_LIMIT ||
    !value.every((entry) => typeof entry === 'string' && valid(entry)) ||
    new Set(value).size !== value.length
  )
    throw new Error('invalid private portal allow-list');
  return [...(value as string[])];
}
/** HTTPS, or loopback HTTP for local development; no credentials, query, or fragment.
 * A literal `?`/`#` is rejected even when empty: bare delimiters survive `href` and would
 * turn an appended API path into a query or fragment. */
function portalEndpoint(value: unknown): string {
  if (typeof value !== 'string' || /[?#]/.test(value))
    throw new Error('invalid private portal endpoint');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('invalid private portal endpoint');
  }
  if (
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  )
    throw new Error('invalid private portal endpoint');
  return url.href.replace(/\/$/, '');
}
function portalBounded(name: keyof typeof PORTAL_BOUNDED, value: unknown): number {
  const [min, max] = PORTAL_BOUNDED[name];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error('invalid private portal policy');
  return value;
}
/** Strict UTF-8 without whitespace; a BOM is tolerated like every other UTF-8 reader here. */
function portalSecret(bytes: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('invalid private portal secret');
  }
  const secret = text.trim();
  if (!secret || /\s/.test(secret)) throw new Error('invalid private portal secret');
  return secret;
}
function loadPortalConfiguration(
  value: Record<string, unknown>,
  replayKey: Uint8Array,
): SharedPortalConfiguration {
  if (typeof value.githubClientId !== 'string' || !PORTAL_CLIENT_ID.test(value.githubClientId))
    throw new Error('invalid private portal client');
  const secret =
    value.githubClientSecretFile === undefined
      ? undefined
      : portalSecret(portalPrivateBytes(value.githubClientSecretFile, 8192));
  const sessionSigningKey =
    value.sessionSigningKeyFile === undefined
      ? replayKey
      : portalPrivateBytes(value.sessionSigningKeyFile, 32);
  if (sessionSigningKey.length !== 32) throw new Error('invalid private portal signing key');
  const sessionTtlMs =
    value.sessionTtlMs === undefined
      ? undefined
      : portalBounded('sessionTtlMs', value.sessionTtlMs);
  return {
    githubClientId: value.githubClientId,
    ...(secret === undefined ? {} : { githubClientSecret: secret }),
    sessionSigningKey,
    ...(value.allowedOrgs === undefined
      ? {}
      : { allowedOrgs: portalList(value.allowedOrgs, isLogin) }),
    ...(value.allowedRepos === undefined
      ? {}
      : { allowedRepos: portalList(value.allowedRepos, isRepository) }),
    ...(value.operatorLogins === undefined
      ? {}
      : { operatorLogins: portalList(value.operatorLogins, isLogin) }),
    ...(value.githubOAuthBaseUrl === undefined
      ? {}
      : { githubOAuthBaseUrl: portalEndpoint(value.githubOAuthBaseUrl) }),
    ...(value.githubApiBaseUrl === undefined
      ? {}
      : { githubApiBaseUrl: portalEndpoint(value.githubApiBaseUrl) }),
    ...(sessionTtlMs === undefined ? {} : { sessionTtlMs }),
    standingVerifyTtlMs:
      value.standingVerifyTtlMs === undefined
        ? PORTAL_DEFAULT_STANDING_VERIFY_TTL_MS
        : portalBounded('standingVerifyTtlMs', value.standingVerifyTtlMs),
  };
}
export function loadSharedFile(path: string): LoadedSharedConfiguration {
  try {
    const value = record(JSON.parse(privateBytes(path, 256 * 1024).toString('utf8')), [
      'collaborationId',
      'keyId',
      'replayKeyFile',
      'credentials',
      'approvedProfileManifests',
      'verifierKeys',
      'acceptedDesigns',
      'artifactOrigins',
      'leasePolicy',
      'github',
      'webhookSecretFile',
      'automationCredentialFile',
      'portal',
      'vaultKeyFile',
      'llmUpstreams',
    ]);
    if (value.leasePolicy !== undefined)
      record(value.leasePolicy, ['noProgressMs', 'continuousMs']);
    const github = record(value.github, [
      'baseUrl',
      'appId',
      'appSlug',
      'privateKeyFile',
      'apiVersion',
      'maxPages',
      'pipelineExtensions',
    ]);
    if (
      !['baseUrl', 'appId', 'appSlug'].every((k) => typeof github[k] === 'string') ||
      (github.pipelineExtensions !== undefined && typeof github.pipelineExtensions !== 'boolean') ||
      !Array.isArray(value.acceptedDesigns) ||
      value.acceptedDesigns.length === 0
    )
      throw new Error('invalid private authority');
    const ClientClass = github.pipelineExtensions === true ? PipelineGitHubClient : GitHubClient;
    const client = new ClientClass({
      baseUrl: github.baseUrl as string,
      appId: github.appId as string,
      appSlug: github.appSlug as string,
      privateKey: privateBytes(github.privateKeyFile, 32 * 1024).toString('utf8'),
      ...(github.apiVersion === undefined ? {} : { apiVersion: github.apiVersion as string }),
      ...(github.maxPages === undefined ? {} : { maxPages: github.maxPages as number }),
    });
    const webhookSecret =
      value.webhookSecretFile === undefined
        ? undefined
        : privateBytes(value.webhookSecretFile, 8192);
    if (webhookSecret && webhookSecret.length === 0) throw new Error('empty webhook secret');
    if (value.automationCredentialFile !== undefined) {
      if (typeof value.automationCredentialFile !== 'string')
        throw new Error('invalid private delegation');
      readAutomationCredential(value.automationCredentialFile);
    }
    if (value.verifierKeys !== undefined) {
      assertPublicEd25519VerifierKeys(value.verifierKeys);
    }
    const configuration = {
      ...(value.automationCredentialFile === undefined
        ? {}
        : { automationCredentialFile: value.automationCredentialFile as string }),
      ...(webhookSecret ? { webhookSecret } : {}),
      collaborationId: value.collaborationId,
      keyId: value.keyId,
      replayKey: privateBytes(value.replayKeyFile, 32),
      credentials: value.credentials,
      ...(value.approvedProfileManifests === undefined
        ? {}
        : { approvedProfileManifests: value.approvedProfileManifests }),
      ...(value.verifierKeys === undefined ? {} : { verifierKeys: value.verifierKeys }),
      acceptedDesigns: value.acceptedDesigns,
      artifactOrigins: value.artifactOrigins,
      leasePolicy: value.leasePolicy,
      github: client,
      verifyRepository: client.verifyRepository.bind(client),
    } as LoadedSharedConfiguration;
    validateSharedConfiguration(configuration);
    if (value.portal !== undefined) {
      configuration.portal = loadPortalConfiguration(
        record(value.portal, [
          'githubClientId',
          'githubClientSecretFile',
          'sessionSigningKeyFile',
          'allowedOrgs',
          'allowedRepos',
          'operatorLogins',
          'githubOAuthBaseUrl',
          'githubApiBaseUrl',
          'sessionTtlMs',
          'standingVerifyTtlMs',
        ]),
        configuration.replayKey,
      );
      portalConfigurations.set(configuration, configuration.portal);
    }
    if (value.vaultKeyFile !== undefined || value.llmUpstreams !== undefined) {
      const credentialPlane: SharedCredentialPlaneConfiguration = {};
      if (value.vaultKeyFile !== undefined) {
        if (typeof value.vaultKeyFile !== 'string' || !isAbsolute(value.vaultKeyFile))
          throw new Error('invalid private vault key path');
        credentialPlane.vaultKeyFile = value.vaultKeyFile;
      }
      if (value.llmUpstreams !== undefined) {
        if (!conforms(vaultUpstreamOverridesSchema, value.llmUpstreams))
          throw new Error('invalid private llmUpstreams configuration');
        credentialPlane.llmUpstreams = value.llmUpstreams as VaultUpstreamOverrides;
      }
      configuration.credentialPlane = credentialPlane;
      credentialPlaneConfigurations.set(configuration, credentialPlane);
    }
    return configuration;
  } catch {
    throw new Error('invalid private shared configuration');
  }
}
