import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import {
  FactoryRepositoryIdentitySchema,
  type FactoryOperatorInputs,
} from '../contracts/factory-operator';
import type { GitHubRepositoryLabelInput } from '../adapters/github';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import type {
  SharedCredential,
  SharedRepositoryIdentity,
  SharedScopeInput,
  SharedScopeRecord,
} from '../domain/shared';
import { canonicalCrewPayload } from '../store/store';
import type { Services } from './container';
import { factoryRepositoryAllowed } from './factory-operator-context';
import { hasSharedScopeAuthority } from './shared-authorization';
import { resolveSharedDesignAuthorization } from './shared-design-authorization';

/** Server-owned authentication resolver; never accepted from a transport payload. */
export type AuthenticateFactoryOperator = () => SharedCredential;

const repositoryKey = (identity: SharedRepositoryIdentity) =>
  `${identity.installationId}/${identity.repositoryId}`;

/** Preserve existing IDs; long names use a distinct namespace within the 128-character limit. */
export function factoryRepositoryScopeId(repoScope: string): string {
  const canonical = repoScope.toLowerCase();
  return canonical.length <= 128
    ? canonical
    : `github:${createHash('sha256').update(canonical).digest('hex')}`;
}

/** Repository discovery and defaults come only from current coordinator authority. */
export class FactoryRepositoriesService {
  constructor(private readonly services: Services) {}

  private get registry() {
    return this.services.config.shared!;
  }

  private get tenantId() {
    return this.services.shared!.tenantId;
  }

  private github() {
    if (!this.registry.github)
      throw new PostboxError('UNSUPPORTED_CAPABILITY', 'repository management is not configured');
    return this.registry.github;
  }

  private async upstream<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      throw new PostboxError(
        error instanceof PostboxError ? error.code : 'EXTERNAL_UNAVAILABLE',
        'GitHub repository operation unavailable',
      );
    }
  }

  private scopes(credential: SharedCredential) {
    return this.services.store
      .listSharedScopes(this.tenantId)
      .filter((scope) =>
        hasSharedScopeAuthority(this.services.store, this.tenantId, credential, scope),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.scopeId.localeCompare(b.scopeId));
  }

  private installations(credential: SharedCredential) {
    return [
      ...new Set([
        ...credential.repositories.map((repo) => repo.installationId),
        ...this.scopes(credential).map((scope) => scope.installationId),
      ]),
    ].sort();
  }

  private identity(value: SharedRepositoryIdentity, installationId: string) {
    const { repositoryId, owner, repository } = value;
    const identity = { installationId: value.installationId, repositoryId, owner, repository };
    if (
      identity.installationId !== installationId ||
      !Value.Check(FactoryRepositoryIdentitySchema, identity)
    )
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'invalid GitHub repository identity');
    return identity;
  }

  async list(authenticate: AuthenticateFactoryOperator) {
    const installations = this.installations(authenticate());
    const github = this.github();
    const repositories = new Map<string, SharedRepositoryIdentity>();
    for (const installationId of installations) {
      authenticate();
      const discovered = await this.upstream(() =>
        github.listInstallationRepositories(installationId),
      );
      for (const value of discovered) {
        const identity = this.identity(value, installationId);
        repositories.set(repositoryKey(identity), identity);
      }
    }
    const current = authenticate();
    if (canonicalCrewPayload(installations) !== canonicalCrewPayload(this.installations(current)))
      throw new PostboxError('FORBIDDEN', 'repository discovery authority changed');
    const scopes = this.scopes(current);
    // Keep configured scopes visible even if installation discovery omits them.
    for (const scope of scopes) {
      const identity = this.identity(scope, scope.installationId);
      if (!repositories.has(repositoryKey(identity)))
        repositories.set(repositoryKey(identity), identity);
    }
    return [...repositories.values()]
      .filter((identity) => factoryRepositoryAllowed(current, identity))
      .map((identity) => ({
        ...identity,
        repoScope: `${identity.owner}/${identity.repository}`.toLowerCase(),
        scopes: scopes.filter((scope) => repositoryKey(scope) === repositoryKey(identity)),
      }))
      .sort((a, b) => a.repoScope.localeCompare(b.repoScope));
  }

  /** The oldest authorized scope in the installation supplies coordinator defaults. */
  private defaults(credential: SharedCredential, installationId: string) {
    const seed = this.scopes(credential).find((scope) => scope.installationId === installationId);
    if (!seed) throw new PostboxError('FORBIDDEN', 'trusted repository defaults are unavailable');
    const design = resolveSharedDesignAuthorization(
      this.services.store,
      this.tenantId,
      this.registry,
      seed,
      'factory-onboarding',
    );
    if (!design) throw new PostboxError('DESIGN_NOT_ACCEPTED', 'current accepted design required');
    const automation = this.registry.credentials.filter(
      (entry) =>
        entry.poolId === null &&
        entry.audience === 'shared-v1' &&
        entry.revokedAt === null &&
        Date.parse(entry.expiresAt) > this.services.clock.now().getTime() &&
        entry.permissions.includes('reconcile') &&
        hasSharedScopeAuthority(this.services.store, this.tenantId, entry, seed),
    );
    if (automation.length !== 1)
      throw new PostboxError(
        'CONFLICT',
        'one current coordinator automation credential is required',
      );
    const fields = {
      integrationId: seed.integrationId,
      eligibleLabel: seed.eligibleLabel,
      allowedPoolIds: [...seed.allowedPoolIds],
      plannerPoolIds: [...seed.plannerPoolIds],
      requiredChecks: [...seed.requiredChecks],
      maxConcurrent: seed.maxConcurrent,
      enabled: true,
      acceptedDesignReceiptId: seed.acceptedDesignReceiptId,
      ...(seed.qaStage === undefined ? {} : { qaStage: seed.qaStage }),
      ...(seed.baseBranch === undefined ? {} : { baseBranch: seed.baseBranch }),
      ...(seed.coordinationMode === undefined ? {} : { coordinationMode: seed.coordinationMode }),
      ...(seed.pactTimeoutSeconds === undefined
        ? {}
        : { pactTimeoutSeconds: seed.pactTimeoutSeconds }),
      ...(seed.reviewIndependence === undefined
        ? {}
        : { reviewIndependence: seed.reviewIndependence }),
      ...(seed.evidenceOnlyPolicy === undefined
        ? {}
        : { evidenceOnlyPolicy: structuredClone(seed.evidenceOnlyPolicy) }),
      ...(seed.verificationPolicy === undefined
        ? {}
        : { verificationPolicy: structuredClone(seed.verificationPolicy) }),
      ...('strictIssueSections' in seed ? { strictIssueSections: seed.strictIssueSections } : {}),
    };
    return {
      fields,
      automationCredentialId: automation[0]!.id,
      seedId: seed.scopeId,
      seedRevision: seed.revision,
      design,
    };
  }

  async onboard(
    authenticate: AuthenticateFactoryOperator,
    input: FactoryOperatorInputs['factory_repository_onboard'],
    correlationId: string,
  ): Promise<SharedScopeRecord> {
    const canonicalRepoScope = input.repoScope.toLowerCase();
    const [owner, repository] = input.repoScope.split('/') as [string, string];
    if (
      !factoryRepositoryAllowed(authenticate(), {
        installationId: '',
        repositoryId: '',
        owner,
        repository,
      })
    )
      throw new PostboxError('FORBIDDEN', 'operator lacks authority for this repository');
    const scopeId = factoryRepositoryScopeId(canonicalRepoScope);
    const request = {
      scopeId,
      repoScope: input.repoScope,
      expectedRevision: input.expectedRevision,
      settings: input.settings ?? {},
      requestId: input.requestId ?? newId(),
      correlationId,
    };
    return this.services.shared!.onboardOperatorScope(authenticate, request, async () => {
      const installations = this.installations(authenticate());
      if (!installations.length)
        throw new PostboxError('FORBIDDEN', 'trusted installation authority required');
      const github = this.github();
      const matches: SharedRepositoryIdentity[] = [];
      for (const installationId of installations) {
        authenticate();
        let identity: SharedRepositoryIdentity;
        try {
          const value = await this.upstream(() =>
            github.resolveRepository(installationId, owner, repository),
          );
          identity = this.identity(value, installationId);
          if (`${identity.owner}/${identity.repository}`.toLowerCase() !== canonicalRepoScope)
            throw new PostboxError('FORBIDDEN', 'repository identity mismatch');
        } catch (error) {
          if (error instanceof PostboxError && ['NOT_FOUND', 'FORBIDDEN'].includes(error.code))
            continue;
          throw error;
        }
        if (!factoryRepositoryAllowed(authenticate(), identity))
          throw new PostboxError('FORBIDDEN', 'operator lacks authority for this repository');
        matches.push(identity);
      }
      if (matches.length !== 1)
        throw new PostboxError(
          matches.length ? 'CONFLICT' : 'NOT_FOUND',
          'repository installation could not be resolved',
        );
      const identity = matches[0]!;
      const defaults = this.defaults(authenticate(), identity.installationId);
      const snapshot = canonicalCrewPayload(defaults);
      const revalidate = () => {
        const current = authenticate();
        if (!factoryRepositoryAllowed(current, identity))
          throw new PostboxError('FORBIDDEN', 'operator lacks authority for this repository');
        if (canonicalCrewPayload(this.defaults(current, identity.installationId)) !== snapshot)
          throw new PostboxError('CONFLICT', 'coordinator repository defaults changed');
        if (
          this.services.store
            .listSharedScopes(this.tenantId)
            .some(
              (scope) =>
                repositoryKey(scope) === repositoryKey(identity) && scope.scopeId !== scopeId,
            )
        )
          throw new PostboxError('CONFLICT', 'repository already has a configured scope');
      };
      revalidate();
      const scope: SharedScopeInput = {
        ...defaults.fields,
        ...request.settings,
        ...identity,
        scopeId,
        expectedRevision: 0,
        contractVersion: '1.0',
        requestId: request.requestId,
        correlationId,
      };
      return { scope, automationCredentialId: defaults.automationCredentialId, revalidate };
    });
  }

  updateSettings(
    authenticate: AuthenticateFactoryOperator,
    input: FactoryOperatorInputs['factory_scope_settings_update'],
    correlationId: string,
  ) {
    return this.services.shared!.updateOperatorScopeSettings(authenticate, {
      ...input,
      requestId: input.requestId ?? newId(),
      correlationId,
    });
  }

  private scope(authenticate: AuthenticateFactoryOperator, scopeId: string) {
    const credential = authenticate();
    const scope = this.services.store.getSharedScope(this.tenantId, scopeId);
    if (!scope) throw new PostboxError('NOT_FOUND', 'scope not found');
    if (!hasSharedScopeAuthority(this.services.store, this.tenantId, credential, scope))
      throw new PostboxError('FORBIDDEN', 'operator lacks authority for this repository scope');
    return scope;
  }

  async labels(
    authenticate: AuthenticateFactoryOperator,
    scopeId: string,
    input?: GitHubRepositoryLabelInput,
  ) {
    const scope = this.scope(authenticate, scopeId);
    const identity = this.identity(scope, scope.installationId);
    const authorize = () => {
      const current = this.scope(authenticate, scopeId);
      if (
        canonicalCrewPayload(this.identity(current, current.installationId)) !==
        canonicalCrewPayload(identity)
      )
        throw new PostboxError('FORBIDDEN', 'repository scope identity changed');
    };
    const github = this.github();
    if (input) {
      const label = await this.upstream(() =>
        github.ensureRepositoryLabel(identity, input, authorize),
      );
      authorize();
      return label;
    }
    const labels = await this.upstream(() => github.listRepositoryLabels(identity));
    authorize();
    return { labels };
  }
}
