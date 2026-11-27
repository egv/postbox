import { openSync, closeSync, fstatSync, readFileSync, realpathSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { GitHubClient, PipelineGitHubClient } from '../adapters/github';
import { validateSharedConfiguration } from '../contracts/shared';
import type { SharedConfiguration } from '../domain/shared';

/** Owner-only, bounded, non-symlink private provisioning; called before Store. */
function privateBytes(path: unknown, maxBytes: number): Buffer {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('invalid private file');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > maxBytes ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error('private file ownership required');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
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
export function loadSharedFile(path: string): SharedConfiguration {
  try {
    const value = record(JSON.parse(privateBytes(path, 256 * 1024).toString('utf8')), [
      'collaborationId',
      'keyId',
      'replayKeyFile',
      'credentials',
      'acceptedDesigns',
      'artifactOrigins',
      'leasePolicy',
      'github',
      'webhookSecretFile',
      'automationCredentialFile',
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
    const configuration = {
      ...(value.automationCredentialFile === undefined
        ? {}
        : { automationCredentialFile: value.automationCredentialFile as string }),
      ...(webhookSecret ? { webhookSecret } : {}),
      collaborationId: value.collaborationId,
      keyId: value.keyId,
      replayKey: privateBytes(value.replayKeyFile, 32),
      credentials: value.credentials,
      acceptedDesigns: value.acceptedDesigns,
      artifactOrigins: value.artifactOrigins,
      leasePolicy: value.leasePolicy,
      github: client,
      verifyRepository: client.verifyRepository.bind(client),
    } as SharedConfiguration;
    validateSharedConfiguration(configuration);
    return configuration;
  } catch {
    throw new Error('invalid private shared configuration');
  }
}
