import type { FastifyInstance, FastifyRequest } from 'fastify';
import { credentialPlaneContract } from '../../contracts/credential-plane';
import {
  addVaultKeySchema,
  managedOAuthAccountListResponseSchema,
  managedOAuthAccountViewSchema,
  oauthCallbackSchema,
  oauthLoginJobSchema,
  parseCredentialPlaneInput,
  patchOAuthAccountSchema,
  patchVaultKeySchema,
  startOAuthLoginSchema,
  vaultKeyListResponseSchema,
  vaultKeyViewSchema,
} from '../../contracts/credential-plane';
import type { PortalSession, PortalSessionGuard } from '../../domain/credential-plane';
import { PostboxError } from '../../domain/errors';
import type { ClaudexorManager } from '../../services/claudexor-manager';
import type { KeyVaultService } from '../../services/key-vault';
import { applyPrivateNoStoreHeaders } from './portal-http';

/**
 * Portal credential routes (spec 055 FR-007).
 *
 * Every route is gated by the injected `PortalSessionGuard`, which authenticates
 * the signed Portal session and enforces CSRF on mutating methods. Contributors
 * only ever see and touch their own keys, accounts and login jobs; operators see
 * everything and receive aggregate, secret-free pool health. Responses are
 * serialized through the closed contract schemas, so `iv`, `authTag`,
 * `ciphertext`, raw key material or OAuth tokens can never ride along.
 */

export interface CredentialPortalOptions {
  /** Enables the API key vault routes. */
  keyVault?: KeyVaultService;
  /** Enables the managed OAuth account routes. */
  claudexor?: ClaudexorManager;
  /** Injected 054 boundary; never import `portal-auth` directly. */
  sessionGuard: PortalSessionGuard;
  /**
   * Probe the upstream with a submitted key before storing it (US1). On by
   * default: a key the vendor rejects, or an unreachable upstream, is not stored.
   */
  probeOnAdd?: boolean;
}

type KeyParams = { Params: { keyId: string } };

type JobParams = { Params: { jobId: string } };

type AccountParams = { Params: { accountId: string } };

/** Contributors may only act on records they own; operators may act on any. */
function requireOwned(session: PortalSession, ownerGithubUserId: string, what: string): void {
  if (session.role !== 'operator' && session.githubUserId !== ownerGithubUserId)
    throw new PostboxError('FORBIDDEN', `${what} belongs to another contributor`);
}

/**
 * Resolve a record the caller is allowed to act on. An unknown id is 404; only
 * an existing foreign record is a 403. A lookup that itself throws
 * `NOT_FOUND` propagates unchanged.
 */
function owned<T>(
  session: PortalSession,
  what: string,
  find: () => T | null | undefined,
  ownerIdOf: (record: T) => string,
): T {
  const record = find();
  if (record === null || record === undefined)
    throw new PostboxError('NOT_FOUND', `${what} not found`);
  requireOwned(session, ownerIdOf(record), what);
  return record;
}

/**
 * Register the Portal credential routes on `app` (pass the root instance; paths
 * are absolute). Key routes exist only when `keyVault` is configured, account
 * routes only when `claudexor` is. Routes live in an encapsulated scope so the
 * no-store headers also cover error and malformed-body responses.
 */
export function registerCredentialPortalRoutes(
  app: FastifyInstance,
  options: CredentialPortalOptions,
): void {
  const { keyVault, claudexor, sessionGuard } = options;
  const probeOnAdd = options.probeOnAdd !== false;

  app.register(async (scope) => {
    scope.addHook('onRequest', async (_request, reply) => {
      applyPrivateNoStoreHeaders(reply);
    });

    /** Authenticate the Portal session (and CSRF on mutations) for one request. */
    const session = (request: Pick<FastifyRequest, 'method' | 'headers'>): Promise<PortalSession> =>
      sessionGuard.authenticate({ method: request.method, headers: request.headers });

    // ----- API key vault ---------------------------------------------------

    if (keyVault) {
      scope.get(
        credentialPlaneContract.listKeys.path,
        { schema: { response: { 200: vaultKeyListResponseSchema } } },
        async (request) => {
          const who = await session(request);
          if (who.role !== 'operator')
            return { keys: keyVault.list({ ownerGithubUserId: who.githubUserId }) };
          return { keys: keyVault.list(), poolHealth: keyVault.getPoolHealth() };
        },
      );

      scope.post(
        credentialPlaneContract.addKey.path,
        { schema: { response: { 201: vaultKeyViewSchema } } },
        async (request, reply) => {
          const who = await session(request);
          const body = parseCredentialPlaneInput(addVaultKeySchema, request.body);
          const record = await keyVault.add(
            {
              provider: body.provider,
              apiKey: body.apiKey,
              ...(body.label === undefined ? {} : { label: body.label }),
              ...(body.dailyBudgetUsd === undefined ? {} : { dailyBudgetUsd: body.dailyBudgetUsd }),
              ...(body.rpmCap === undefined ? {} : { rpmCap: body.rpmCap }),
              ownerGithubUserId: who.githubUserId,
              ownerGithubLogin: who.githubLogin,
            },
            { probe: probeOnAdd },
          );
          return reply.status(201).send(record);
        },
      );

      scope.patch<KeyParams>(
        credentialPlaneContract.patchKey.path,
        { schema: { response: { 200: vaultKeyViewSchema } } },
        async (request) => {
          const who = await session(request);
          const body = parseCredentialPlaneInput(patchVaultKeySchema, request.body);
          const { keyId } = request.params;
          const key = owned(
            who,
            'vault key',
            () => keyVault.getMetadata(keyId),
            (record) => record.ownerGithubUserId,
          );
          // FR-007: an operator may disable/re-enable another contributor's key,
          // but spending caps and labels belong to the owner. Refused before any mutation.
          const metadata = ['label', 'dailyBudgetUsd', 'rpmCap'].filter((field) => field in body);
          if (key.ownerGithubUserId !== who.githubUserId && metadata.length > 0)
            throw new PostboxError(
              'FORBIDDEN',
              'only the owner may change a key\u2019s label or spending caps',
            );
          return keyVault.updateMetadata(keyId, body);
        },
      );

      scope.delete<KeyParams>(credentialPlaneContract.revokeKey.path, async (request, reply) => {
        const who = await session(request);
        const { keyId } = request.params;
        owned(
          who,
          'vault key',
          () => keyVault.getMetadata(keyId),
          (key) => key.ownerGithubUserId,
        );
        keyVault.revoke(keyId);
        return reply.status(204).send();
      });
    }

    // ----- Managed OAuth accounts ----------------------------------------

    if (claudexor) {
      // The resource view uses the OAuth-specific name; retain the original GET contract.
      for (const path of [credentialPlaneContract.listAccounts.path, '/v1/portal/oauth-accounts']) {
        scope.get(
          path,
          { schema: { response: { 200: managedOAuthAccountListResponseSchema } } },
          async (request) => {
            const who = await session(request);
            if (who.role !== 'operator')
              return { accounts: claudexor.listAccounts({ ownerGithubUserId: who.githubUserId }) };
            return { accounts: claudexor.listAccounts(), poolHealth: claudexor.poolHealth() };
          },
        );
      }

      scope.post(
        credentialPlaneContract.startLogin.path,
        { schema: { response: { 201: oauthLoginJobSchema } } },
        async (request, reply) => {
          const who = await session(request);
          const body = parseCredentialPlaneInput(startOAuthLoginSchema, request.body);
          const job = await claudexor.startLoginJob({
            harness: body.harness,
            profileId: body.profileId,
            ...(body.targetHostId === undefined ? {} : { targetHostId: body.targetHostId }),
            ownerGithubUserId: who.githubUserId,
            ownerGithubLogin: who.githubLogin,
          });
          return reply.status(201).send(job);
        },
      );

      scope.get<JobParams>(
        credentialPlaneContract.getLoginJob.path,
        { schema: { response: { 200: oauthLoginJobSchema } } },
        async (request) => {
          const who = await session(request);
          const { jobId } = request.params;
          return owned(
            who,
            'login job',
            () => claudexor.getLoginJob(jobId),
            (job) => job.ownerGithubUserId,
          );
        },
      );

      scope.post<JobParams>(
        credentialPlaneContract.submitLoginCallback.path,
        { schema: { response: { 200: oauthLoginJobSchema } } },
        async (request) => {
          const who = await session(request);
          const body = parseCredentialPlaneInput(oauthCallbackSchema, request.body);
          const { jobId } = request.params;
          owned(
            who,
            'login job',
            () => claudexor.getLoginJob(jobId),
            (job) => job.ownerGithubUserId,
          );
          return claudexor.submitLoginCallback(jobId, body);
        },
      );

      scope.post<JobParams>(
        credentialPlaneContract.cancelLogin.path,
        { schema: { response: { 200: oauthLoginJobSchema } } },
        async (request) => {
          const who = await session(request);
          const { jobId } = request.params;
          owned(
            who,
            'login job',
            () => claudexor.getLoginJob(jobId),
            (job) => job.ownerGithubUserId,
          );
          return claudexor.cancelLoginJob(jobId);
        },
      );

      scope.patch<AccountParams>(
        credentialPlaneContract.patchAccount.path,
        { schema: { response: { 200: managedOAuthAccountViewSchema } } },
        async (request) => {
          const who = await session(request);
          const body = parseCredentialPlaneInput(patchOAuthAccountSchema, request.body);
          const { accountId } = request.params;
          owned(
            who,
            'claudexor account',
            () => claudexor.getAccount(accountId),
            (account) => account.ownerGithubUserId,
          );
          return claudexor.setAccountEnabled(accountId, body.enabled);
        },
      );

      scope.delete<AccountParams>(
        credentialPlaneContract.deleteAccount.path,
        async (request, reply) => {
          const who = await session(request);
          const { accountId } = request.params;
          owned(
            who,
            'claudexor account',
            () => claudexor.getAccount(accountId),
            (account) => account.ownerGithubUserId,
          );
          // Refuses partial deletion: the row only goes once Claudexor cleanup succeeded.
          await claudexor.removeAccount(accountId);
          return reply.status(204).send();
        },
      );
    }
  });
}
