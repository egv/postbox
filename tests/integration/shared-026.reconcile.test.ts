import { describe, it, expect, vi } from 'vitest';
import { createHmac, createHash } from 'node:crypto';
import { writeFile, readFile, access, appendFile, unlink, chmod, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';
import { tenant, envelope, tokens, paths, mcpResult, scopeInput } from '../helpers/shared-026';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeWaker } from '../helpers';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { GitHubClient } from '../../src/adapters/github';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const secret = Buffer.alloc(32, 19);
const payload = (action = 'edited') =>
  JSON.stringify({
    action,
    installation: { id: 10 },
    repository: { id: 20, full_name: 'owner/repo' },
    issue: { id: 30, number: 1 },
    sender: { id: 99, login: 'untrusted-proposer' },
  });
const signature = (body: string) =>
  'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
async function hint(h: GitHubHarness, deliveryId: string, body = payload()) {
  const address = h.app.server.address();
  if (!address || typeof address === 'string') throw Error('private webhook listener');
  return fetch('http://127.0.0.1:' + address.port + '/v1/shared/webhooks/github/integration', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': signature(body),
      'x-github-event': 'issues',
      'x-github-delivery': deliveryId,
    },
    body,
  });
}
async function delegate(h: GitHubHarness, token = tokens.operator) {
  const path = join(h.root, 'delegated-automation.token');
  await writeFile(path, token, { mode: 0o600 });
  Object.assign(h.shared, { automationCredentialFile: path });
  return path;
}

describe.each(['memory', 'sqlite'] as const)(
  '%s S6 signed GitHub ingress (synthetic P1 starting scope)',
  (kind) => {
    it('S6 attempt1 R1: a definitive deleted first parent does not strand independent current work', async () => {
      const h = await githubHarness(kind),
        original = globalThis.fetch;
      try {
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        h.issues.push({ ...h.parent, id: '31', number: 2 });
        let removed = false;
        globalThis.fetch = async (input, options) => {
          const response = await original(input, options);
          if (!removed && String(input).startsWith(h.baseUrl + '/repos/owner/repo/issues?')) {
            const bytes = await response.text();
            removed = true;
            h.issues.splice(0, 1);
            return new Response(bytes, { status: response.status, headers: response.headers });
          }
          return response;
        };
        for (let pass = 0; pass < 3; pass++) {
          h.services.shared!.webhooks.start();
          await h.services.shared!.webhooks.runOnce();
          await h.services.shared!.webhooks.stop();
          h.clock.advanceMs(61000);
        }
        expect(h.store.listSharedRuns(tenant).map((run) => run.parentIssueId)).toEqual(['31']);
        expect(h.store.listSharedRuns(tenant)[0]!.coordination!.invitations).toHaveLength(1);
      } finally {
        globalThis.fetch = original;
        await h.close();
      }
    });
    it('S6 attempt1 R2: final App parent labels are checked for new automatic ambiguity', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        h.shared.credentials[0]!.scopeIds.push('overlap');
        h.shared.credentials[1]!.scopeIds.push('overlap');
        h.acceptedDesigns[0]!.authorizedScopeIds.push('overlap');
        expect(
          (
            await h.request('scope_put', {
              ...scopeInput('r2-overlap'),
              scopeId: 'overlap',
              eligibleLabel: 'other-label',
            })
          ).status,
        ).toBe(200);
        h.faults.beforeIssueRead = () => {
          h.faults.beforeIssueRead = () => {
            h.parent.labels.push({ name: 'other-label' });
          };
        };
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.parent.labels).toContainEqual({ name: 'other-label' });
        expect(h.store.listSharedRuns(tenant)).toEqual([]);
        expect(h.store.listActors(tenant)).toEqual([]);
        expect(h.comments).toEqual([]);
      } finally {
        await h.close();
      }
    });
    it.each(['created', 'enabled'] as const)(
      'S6 attempt1 R2: a competing local scope %s before atomic admission prevents only ambiguous new work',
      async (change) => {
        const h = await githubHarness(kind);
        try {
          await h.bootstrap();
          await delegate(h, tokens.contributor);
          h.shared.credentials[1]!.permissions = ['watch'];
          h.shared.credentials[0]!.scopeIds.push('overlap');
          h.shared.credentials[1]!.scopeIds.push('overlap');
          h.acceptedDesigns[0]!.authorizedScopeIds.push('overlap');
          const policy = {
            ...scopeInput('local-overlap'),
            scopeId: 'overlap',
            eligibleLabel: 'other-label',
          };
          if (change === 'enabled')
            expect(
              (
                await h.request('scope_put', {
                  ...policy,
                  requestId: 'disabled-overlap',
                  enabled: false,
                })
              ).status,
            ).toBe(200);
          h.parent.labels.push({ name: 'other-label' });
          h.issues.push({ ...h.parent, id: '31', number: 2, labels: [{ name: 'crew' }] });
          h.faults.beforeIssueRead = () => {
            h.faults.beforeIssueRead = async () => {
              expect(
                (
                  await h.request('scope_put', {
                    ...policy,
                    expectedRevision: change === 'enabled' ? 1 : 0,
                  })
                ).status,
              ).toBe(200);
            };
          };
          h.services.shared!.webhooks.start();
          await h.services.shared!.webhooks.runOnce();
          await h.services.shared!.webhooks.stop();
          expect(h.store.listSharedRuns(tenant).map((r) => r.parentIssueId)).toEqual(['31']);
          const progress = h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!;
          expect(progress.configurationConflict).toMatchObject({
            input: { parentIssueId: '30' },
            lastError: 'CONFLICT',
          });
          expect(
            h.store.getSharedRequest(
              tenant,
              h.shared.credentials[1]!.id,
              'admit',
              progress.configurationConflict!.input.requestId,
            ),
          ).toBeUndefined();
          expect(
            h.store
              .listActors(tenant)
              .filter((actor) => actor.displayName === 'shared coordinator mailbox'),
          ).toHaveLength(1);
          expect(h.comments).toEqual([]);
          // Manual explicit scope selection remains valid, and another key reuses its mapping.
          const manual = await h.admit('explicit-ambiguous-manual');
          expect(manual.status).toBe(200);
          expect((await h.admit('explicit-ambiguous-mapped')).body.runId).toBe(manual.body.runId);
          expect(h.store.listSharedRuns(tenant)).toHaveLength(2);
        } finally {
          await h.close();
        }
      },
    );
    it.each(['deleted', 'ineligible'] as const)(
      'S6 attempt1 R1: unknown committed %s parent retains its envelope across reopen while later work progresses',
      async (boundary) => {
        const h = await githubHarness(kind);
        let reopened: SqliteStore | undefined, other: ReturnType<typeof buildServices> | undefined;
        try {
          await h.bootstrap();
          await delegate(h, tokens.contributor);
          h.shared.credentials[1]!.permissions = ['watch'];
          type Admit = (
            bearer: string,
            input: Record<string, unknown>,
            revision: number,
            fence: () => void,
          ) => Promise<unknown>;
          const ops = Reflect.get(h.services.shared!.webhooks, 'delegated') as { admit: Admit },
            original = ops.admit;
          const observed: string[] = [];
          ops.admit = async (...args) => {
            const result = await original(...args);
            observed.push(JSON.stringify(args[1]));
            void result;
            throw new TypeError('owned post-commit result lost');
          };
          h.services.shared!.webhooks.start();
          await h.services.shared!.webhooks.runOnce();
          await h.services.shared!.webhooks.stop();
          const first = h.store.listSharedRuns(tenant)[0]!;
          expect(first.parentIssueId).toBe('30');
          expect(observed).toHaveLength(1);
          if (boundary === 'deleted') h.issues.splice(0, 1);
          else h.parent.labels = [];
          h.issues.push({ ...h.parent, id: '31', number: 2, labels: [{ name: 'crew' }] });
          h.clock.advanceMs(61000);
          if (kind === 'sqlite') reopened = new SqliteStore(h.dbPath);
          other = buildServices(
            h.services.config,
            reopened ?? h.store,
            h.clock,
            new FakeSpawner(),
            new FakeWaker(),
            new FakeThreadResolver(),
            new FakeProjectResolver(),
          );
          const resumed = Reflect.get(other.shared!.webhooks, 'delegated') as { admit: Admit },
            resume = resumed.admit;
          resumed.admit = async (...args) => {
            const result = await resume(...args);
            observed.push(JSON.stringify(args[1]));
            return result;
          };
          for (let pass = 0; pass < 2; pass++) {
            other.shared!.webhooks.start();
            await other.shared!.webhooks.runOnce();
            await other.shared!.webhooks.stop();
            h.clock.advanceMs(61000);
          }
          expect(
            h.store
              .listSharedRuns(tenant)
              .map((r) => r.parentIssueId)
              .sort(),
          ).toEqual(['30', '31']);
          const pending = h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!
            .pending;
          expect(pending).toHaveLength(1);
          expect(JSON.stringify(pending[0]!.input)).toBe(observed[0]);
          expect(pending[0]!.admissionStarted).toBe(true);
          expect(pending[0]!.retryAt).toBeDefined();
          expect(
            h.store.listSharedRuns(tenant).find((r) => r.runId === first.runId)!.coordination!
              .invitations,
          ).toEqual(first.coordination!.invitations);
          if (boundary === 'deleted') h.issues.unshift(h.parent);
          else h.parent.labels = [{ name: 'crew' }];
          other.shared!.webhooks.start();
          await other.shared!.webhooks.runOnce();
          await other.shared!.webhooks.stop();
          expect(observed.filter((input) => input === observed[0])).toHaveLength(2);
          expect(h.store.listSharedRuns(tenant)).toHaveLength(2);
          expect(
            h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!.pending,
          ).toEqual([]);
        } finally {
          await other?.shared?.webhooks.stop();
          reopened?.close();
          await h.close();
        }
      },
    );
    it('S6 attempt1 R1: a global App installation 404 retains uncertain admission and integration backoff', async () => {
      const h = await githubHarness(kind),
        fetchOriginal = globalThis.fetch;
      try {
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        type Admit = (
          bearer: string,
          input: Record<string, unknown>,
          revision: number,
          fence: () => void,
        ) => Promise<unknown>;
        const ops = Reflect.get(h.services.shared!.webhooks, 'delegated') as { admit: Admit },
          original = ops.admit;
        let first = true;
        ops.admit = async (...args) => {
          const result = await original(...args);
          if (first) {
            first = false;
            throw new TypeError('owned post-commit lost result');
          }
          return result;
        };
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        const input = h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!
          .pending[0]!.input;
        h.issues.push({ ...h.parent, id: '31', number: 2 });
        h.clock.advanceMs(61000);
        let globalRequests = 0;
        globalThis.fetch = async (url, options) => {
          const response = await fetchOriginal(url, options);
          if (String(url) === h.baseUrl + '/app/installations/10') {
            globalRequests++;
            await response.text();
            return new Response('{}', {
              status: 404,
              headers: { 'content-type': 'application/json' },
            });
          }
          return response;
        };
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        const lease = h.store.getSharedReconcileLease(tenant, 'integration')!;
        expect(globalRequests).toBe(1);
        expect(lease.lastError).toBe('NOT_FOUND');
        expect(Date.parse(lease.nextAttemptAt!)).toBeGreaterThan(h.clock.now().getTime());
        expect(lease.watch!.scope!.pending).toHaveLength(1);
        expect(lease.watch!.scope!.pending[0]!.input).toEqual(input);
        expect(lease.watch!.scope!.pending[0]!.retryAt).toBeUndefined();
        expect(lease.watch!.scope!.unavailable).toBeUndefined();
        expect(h.store.listSharedRuns(tenant).map((r) => r.parentIssueId)).toEqual(['30']);
        const calls = h.calls.length;
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.calls).toHaveLength(calls);
        globalThis.fetch = fetchOriginal;
        h.clock.advanceMs(61000);
        for (let pass = 0; pass < 2; pass++) {
          h.services.shared!.webhooks.start();
          await h.services.shared!.webhooks.runOnce();
          await h.services.shared!.webhooks.stop();
          h.clock.advanceMs(61000);
        }
        expect(
          h.store
            .listSharedRuns(tenant)
            .map((r) => r.parentIssueId)
            .sort(),
        ).toEqual(['30', '31']);
        expect(
          h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!.pending,
        ).toEqual([]);
      } finally {
        globalThis.fetch = fetchOriginal;
        await h.close();
      }
    });
    it('A2: an unrelated unauthorized scope cannot stop later explicitly delegated unambiguous work', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        h.shared.credentials[0]!.scopeIds.push('z-bounded');
        h.acceptedDesigns[0]!.authorizedScopeIds.push('z-bounded');
        expect(
          (
            await h.request('scope_put', {
              ...scopeInput('bounded-policy'),
              scopeId: 'z-bounded',
              eligibleLabel: 'bounded-label',
            })
          ).status,
        ).toBe(200);
        h.shared.credentials[1]!.scopeIds = ['z-bounded'];
        h.shared.credentials[1]!.permissions = ['watch'];
        h.parent.labels = [{ name: 'bounded-label' }];
        await delegate(h, tokens.contributor);
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        const runs = h.store.listSharedRuns(tenant);
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ scopeId: 'z-bounded', parentIssueId: '30' });
        expect(runs[0]!.coordination!.invitations).toHaveLength(1);
        expect(h.comments).toEqual([]);
      } finally {
        await h.close();
      }
    });
    it.each(['ambiguous', 'ineligible'] as const)(
      'A2: a %s earlier page does not strand a later unambiguous eligible parent',
      async (boundary) => {
        const h = await githubHarness(kind);
        try {
          const client = new GitHubClient(
            {
              ...h.githubSettings,
              privateKey: await readFile(h.githubSettings.privateKeyFile, 'utf8'),
              maxPages: 1,
            },
            h.clock,
          );
          Object.assign(h.shared, {
            github: client,
            verifyRepository: client.verifyRepository.bind(client),
          });
          await h.bootstrap();
          if (boundary === 'ambiguous') {
            h.shared.credentials[0]!.scopeIds.push('overlap');
            h.shared.credentials[1]!.scopeIds.push('overlap');
            h.acceptedDesigns[0]!.authorizedScopeIds.push('overlap');
            expect(
              (
                await h.request('scope_put', {
                  ...scopeInput('paged-overlap'),
                  scopeId: 'overlap',
                  eligibleLabel: 'other-label',
                })
              ).status,
            ).toBe(200);
            h.parent.labels.push({ name: 'other-label' });
          } else
            h.faults.beforeIssueRead = () => {
              h.parent.labels = [];
            };
          h.issues.push({ ...h.parent, id: '31', number: 2, labels: [{ name: 'crew' }] });
          h.faults.issuePageSize = 1;
          await delegate(h, tokens.contributor);
          h.shared.credentials[1]!.permissions = ['watch'];
          h.services.shared!.webhooks.start();
          await h.services.shared!.webhooks.runOnce();
          await h.services.shared!.webhooks.stop();
          expect(h.store.listSharedRuns(tenant)).toEqual([]);
          h.clock.advanceMs(1100);
          h.services.shared!.webhooks.start();
          await h.services.shared!.webhooks.runOnce();
          await h.services.shared!.webhooks.stop();
          expect(h.store.listSharedRuns(tenant).map((run) => run.parentIssueId)).toEqual(['31']);
          if (boundary === 'ambiguous')
            expect(h.store.getSharedReconcileLease(tenant, 'integration')!.lastError).toBe(
              'CONFLICT',
            );
          expect(h.comments).toEqual([]);
        } finally {
          await h.close();
        }
      },
    );
    it('A2: revocation after a discovery page prevents another page read before any admission', async () => {
      const h = await githubHarness(kind),
        original = globalThis.fetch;
      try {
        const client = new GitHubClient(
          {
            ...h.githubSettings,
            privateKey: await readFile(h.githubSettings.privateKeyFile, 'utf8'),
            maxPages: 2,
          },
          h.clock,
        );
        Object.assign(h.shared, {
          github: client,
          verifyRepository: client.verifyRepository.bind(client),
        });
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        h.faults.issuePageSize = 1;
        h.issues.push({ ...h.parent, id: '31', number: 2 }, { ...h.parent, id: '32', number: 3 });
        let revoked = false;
        globalThis.fetch = async (input, options) => {
          const response = await original(input, options);
          if (!revoked && String(input).startsWith(h.baseUrl + '/repos/owner/repo/issues?')) {
            revoked = true;
            const bytes = await response.text();
            h.shared.credentials[1]!.revokedAt = h.clock.now().toISOString();
            return new Response(bytes, { status: response.status, headers: response.headers });
          }
          return response;
        };
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.faults.issuePages).toEqual([1]);
        expect(h.store.listSharedRuns(tenant)).toEqual([]);
        expect(h.store.listActors(tenant)).toEqual([]);
      } finally {
        globalThis.fetch = original;
        await h.close();
      }
    });

    it('A2: bounded no-webhook pagination continues later pages across passes and SQLite reopen', async () => {
      const h = await githubHarness(kind);
      let other: ReturnType<typeof buildServices> | undefined, reopened: SqliteStore | undefined;
      try {
        const client = new GitHubClient(
          {
            ...h.githubSettings,
            privateKey: await readFile(h.githubSettings.privateKeyFile, 'utf8'),
            maxPages: 1,
          },
          h.clock,
        );
        Object.assign(h.shared, {
          github: client,
          verifyRepository: client.verifyRepository.bind(client),
        });
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        h.faults.issuePageSize = 1;
        h.issues.push({ ...h.parent, id: '31', number: 2 }, { ...h.parent, id: '32', number: 3 });
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant).map((run) => run.parentIssueId)).toEqual(['30']);
        expect(h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope).toMatchObject({
          scanComplete: false,
          nextPage: 2,
        });
        expect(h.faults.issuePages).toEqual([1]);
        if (kind === 'sqlite') reopened = new SqliteStore(h.dbPath);
        other = buildServices(
          h.services.config,
          reopened ?? h.store,
          h.clock,
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        );
        for (const expected of [2, 3]) {
          h.clock.advanceMs(1100);
          other.shared!.webhooks.start();
          await other.shared!.webhooks.runOnce();
          await other.shared!.webhooks.stop();
          expect(h.store.listSharedRuns(tenant)).toHaveLength(expected);
        }
        expect(h.faults.issuePages).toEqual([1, 2, 3]);
        expect(
          h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!.scanComplete,
        ).toBe(true);
        expect(
          h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope,
        ).not.toHaveProperty('nextPage');
        expect(h.comments).toEqual([]);
      } finally {
        await other?.shared?.webhooks.stop();
        reopened?.close();
        await h.close();
      }
    });
    it('A2: a late unauthorized old pass cannot overwrite the replacement leader backoff or watcher state', async () => {
      const h = await githubHarness(kind),
        held = deferred(),
        release = deferred();
      const otherStore = kind === 'sqlite' ? new SqliteStore(h.dbPath) : h.store;
      let other: ReturnType<typeof buildServices> | undefined, old: Promise<void> | undefined;
      try {
        await h.bootstrap();
        const credentialFile = await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        h.shared.credentials[2]!.permissions = ['watch'];
        h.faults.beforeIssueRead = async () => {
          held.resolve();
          await release.promise;
        };
        h.services.shared!.webhooks.start();
        old = h.services.shared!.webhooks.runOnce();
        await held.promise;
        h.clock.advanceMs(31000);
        await writeFile(credentialFile, tokens.other, { mode: 0o600 });
        other = buildServices(
          h.services.config,
          otherStore,
          h.clock,
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        );
        other.shared!.webhooks.start();
        await other.shared!.webhooks.runOnce();
        await other.shared!.webhooks.stop();
        const replacement = otherStore.getSharedReconcileLease(tenant, 'integration')!;
        expect(replacement.watch!.scope!.credentialId).toBe('other');
        expect(otherStore.listSharedRuns(tenant)).toHaveLength(1);
        release.resolve();
        await old;
        await h.services.shared!.webhooks.stop();
        expect(otherStore.getSharedReconcileLease(tenant, 'integration')).toEqual(replacement);
        expect(otherStore.listSharedRuns(tenant)).toHaveLength(1);
        expect(otherStore.listSharedRuns(tenant)[0]!.coordination!.invitations).toHaveLength(1);
      } finally {
        release.resolve();
        await old;
        await other?.shared?.webhooks.stop();
        if (kind === 'sqlite') otherStore.close();
        await h.close();
      }
    });

    it('A2: an unknown automatic admission result replays the exact persisted envelope after real commit and reopen', async () => {
      const h = await githubHarness(kind);
      let other: ReturnType<typeof buildServices> | undefined;
      let reopened: SqliteStore | undefined;
      try {
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        type Admit = (
          bearer: string,
          input: Record<string, unknown>,
          revision: number,
          fence: () => void,
        ) => Promise<unknown>;
        const operations = Reflect.get(h.services.shared!.webhooks, 'delegated') as {
          admit: Admit;
        };
        const original = operations.admit;
        const observed: string[] = [];
        operations.admit = async (...args) => {
          const result = await original(...args); // Actual normal auth/admission/mailbox/replay commit completes.
          observed.push(JSON.stringify(args[1]));
          if (observed.length === 1)
            throw new TypeError('owned local result settlement lost after real commit');
          return result;
        };
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
        const pending = h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!
          .pending;
        expect(pending).toHaveLength(1);
        expect(JSON.stringify(pending[0]!.input)).toBe(observed[0]);
        const run = h.store.listSharedRuns(tenant)[0]!;
        h.clock.advanceMs(2100);
        if (kind === 'sqlite') reopened = new SqliteStore(h.dbPath);
        other = buildServices(
          h.services.config,
          reopened ?? h.store,
          h.clock,
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        );
        const resumed = Reflect.get(other.shared!.webhooks, 'delegated') as { admit: Admit };
        const resume = resumed.admit;
        resumed.admit = async (...args) => {
          const result = await resume(...args);
          observed.push(JSON.stringify(args[1]));
          return result;
        };
        other.shared!.webhooks.start();
        await other.shared!.webhooks.runOnce();
        await other.shared!.webhooks.stop();
        expect(observed).toHaveLength(2);
        expect(observed[1]).toBe(observed[0]);
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
        expect(h.store.listSharedRuns(tenant)[0]!.coordination!.invitations).toEqual(
          run.coordination!.invitations,
        );
        expect(
          h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!.pending,
        ).toEqual([]);
      } finally {
        await other?.shared?.webhooks.stop();
        reopened?.close();
        await h.close();
      }
    });
    it('A2: explicit reconcile-only delegation projects an existing run but cannot discover another parent', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        await h.admit();
        h.issues.push({ ...h.parent, id: '31', number: 2 });
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['reconcile'];
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
        expect(h.comments).toHaveLength(1);
        expect(
          h.calls.some((call) => call.method === 'GET' && call.path === '/repos/owner/repo/issues'),
        ).toBe(false);
      } finally {
        await h.close();
      }
    });
    it('A2: an exhausted retry counter remains retryable after durable backoff instead of stranding valid work', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        await h.services.shared!.webhooks.withLease('integration', async () => {});
        const lease = h.store.getSharedReconcileLease(tenant, 'integration')!;
        lease.retries = 16;
        lease.lastError = 'EXTERNAL_UNAVAILABLE';
        lease.nextAttemptAt = h.clock.now().toISOString();
        h.store.putSharedReconcileLease(lease);
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
        expect(h.store.getSharedReconcileLease(tenant, 'integration')!.retries).toBe(0);
      } finally {
        await h.close();
      }
    });

    it('A2: overlapping scopes retain configuration conflict while an independent unambiguous parent continues', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        h.shared.credentials[0]!.scopeIds.push('overlap');
        h.shared.credentials[1]!.scopeIds.push('overlap');
        h.acceptedDesigns[0]!.authorizedScopeIds.push('overlap');
        expect(
          (
            await h.request('scope_put', {
              ...scopeInput('overlap-policy'),
              scopeId: 'overlap',
              eligibleLabel: 'other-label',
            })
          ).status,
        ).toBe(200);
        h.parent.labels.push({ name: 'other-label' });
        h.issues.push({ ...h.parent, id: '31', number: 2, labels: [{ name: 'crew' }] });
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant).map((r) => r.parentIssueId)).toEqual(['31']);
        expect(
          h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!
            .configurationConflict,
        ).toMatchObject({ lastError: 'CONFLICT', input: { parentIssueId: '30' } });
        expect(h.store.getSharedReconcileLease(tenant, 'integration')!.lastError).toBe('CONFLICT');
        expect(h.comments).toEqual([]);
      } finally {
        await h.close();
      }
    });
    it('A2: a positive hint retains rate-limit backoff for the incomplete discovery scan', async () => {
      const h = await githubHarness(kind),
        original = globalThis.fetch;
      try {
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        Object.assign(h.shared, { webhookSecret: secret });
        const reset = Math.floor(h.clock.now().getTime() / 1000) + 10;
        let replaced = false;
        globalThis.fetch = async (input, options) => {
          const response = await original(input, options);
          if (!replaced && String(input).startsWith(h.baseUrl + '/repos/owner/repo/issues?')) {
            replaced = true;
            await response.text();
            return new Response('{}', {
              status: 429,
              headers: { 'content-type': 'application/json', 'x-ratelimit-reset': String(reset) },
            });
          }
          return response;
        };
        expect((await hint(h, 'positive-during-rate-limit')).status).toBe(202);
        await h.services.shared!.webhooks.runOnce();
        await vi.waitFor(
          () =>
            expect(h.store.getSharedReconcileLease(tenant, 'integration')?.lastError).toBe(
              'RATE_LIMITED',
            ),
          { timeout: 3000, interval: 20 },
        );
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
        const lease = h.store.getSharedReconcileLease(tenant, 'integration')!;
        expect(lease.lastError).toBe('RATE_LIMITED');
        expect(Date.parse(lease.nextAttemptAt!)).toBeGreaterThanOrEqual(reset * 1000);
        const calls = h.calls.length;
        h.clock.advanceMs(2000);
        await h.services.shared!.webhooks.runOnce();
        expect(h.calls).toHaveLength(calls);
        expect(
          h.store.getSharedWebhook(tenant, 'integration', 'positive-during-rate-limit')?.state,
        ).toBe('queued');
        h.clock.advanceMs(9000);
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(
          h.store.getSharedWebhook(tenant, 'integration', 'positive-during-rate-limit')?.state,
        ).toBe('processed');
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
      } finally {
        globalThis.fetch = original;
        await h.close();
      }
    });
    it('A2: two actual HTTP coordinators and a response-lost manual watcher converge to one mailbox and admission', async () => {
      const h = await githubHarness(kind),
        original = globalThis.fetch;
      const otherStore = kind === 'sqlite' ? new SqliteStore(h.dbPath) : h.store;
      let app: ReturnType<typeof buildApp> | undefined;
      try {
        await h.bootstrap();
        await delegate(h);
        const services = buildServices(
          h.services.config,
          otherStore,
          h.clock,
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        );
        app = buildApp(services);
        await app.listen({ port: 0, host: '127.0.0.1' });
        const address = h.app.server.address();
        if (!address || typeof address === 'string') throw Error('coordinator');
        const url = 'http://127.0.0.1:' + address.port + paths.admit;
        let lost = false;
        globalThis.fetch = async (input, options) => {
          const response = await original(input, options);
          if (!lost && String(input) === url && response.ok) {
            lost = true;
            await response.text();
            throw new TypeError('owned committed response loss');
          }
          return response;
        };
        const input = {
          ...envelope('manual-unknown-result'),
          scopeId: 'scope',
          parentIssueId: '30',
          parentIssueNumber: 1,
        };
        h.services.shared!.webhooks.start();
        const results = await Promise.allSettled([
          h.services.shared!.webhooks.runOnce(),
          services.shared!.webhooks.runOnce(),
          h.request('admit', input, tokens.contributor),
        ]);
        expect(results[2]!.status).toBe('rejected');
        const retry = await h.request('admit', input, tokens.contributor);
        expect(retry.status).toBe(200);
        await h.services.shared!.webhooks.stop();
        await services.shared!.webhooks.stop();
        const runs = otherStore.listSharedRuns(tenant);
        expect(runs).toHaveLength(1);
        expect(runs[0]!.runId).toBe(retry.body.runId);
        expect(runs[0]!.coordination!.invitations).toHaveLength(1);
        const request = otherStore.getSharedRequest(
          tenant,
          'contributor',
          'admit',
          input.requestId,
        )!;
        expect((request.response as Record<string, unknown>).runId).toBe(runs[0]!.runId);
        expect(
          otherStore.getMessage(tenant, runs[0]!.coordination!.invitations[0]!.messageId),
        ).toBeDefined();
      } finally {
        globalThis.fetch = original;
        await app?.close();
        if (kind === 'sqlite') otherStore.close();
        await h.close();
      }
    });

    it.each([
      'unknown',
      'expired',
      'revoked',
      'audience',
      'scope',
      'repository',
      'plan-only',
      'reconcile-only',
    ] as const)('A2: delegated %s cannot admit or borrow an operator identity', async (failure) => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        Object.assign(h.shared, { webhookSecret: secret });
        const credential = h.shared.credentials[1]!;
        credential.permissions = ['watch'];
        h.shared.credentials[0]!.permissions.push('reconcile');
        await delegate(h, failure === 'unknown' ? 'unknown-private-subject' : tokens.contributor);
        if (failure === 'expired') credential.expiresAt = h.clock.now().toISOString();
        if (failure === 'revoked') credential.revokedAt = h.clock.now().toISOString();
        if (failure === 'audience') credential.audience = 'legacy';
        if (failure === 'scope') credential.scopeIds = [];
        if (failure === 'repository') credential.repositories = [];
        if (failure === 'plan-only') credential.permissions = ['plan'];
        if (failure === 'reconcile-only') credential.permissions = ['reconcile'];
        expect((await hint(h, 'delegation-' + failure)).status).toBe(202);
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toEqual([]);
        expect(h.store.listActors(tenant)).toEqual([]);
        expect(h.comments).toEqual([]);
        expect(
          h.store.getSharedWebhook(tenant, 'integration', 'delegation-' + failure)?.state,
        ).toBe('queued');
        expect(
          JSON.stringify(h.store.getSharedReconcileLease(tenant, 'integration')),
        ).not.toContain(tokens.contributor);
      } finally {
        await h.close();
      }
    });
    it.each([
      'revoked',
      'expired',
      'permission',
      'ceiling',
      'disabled',
      'revision',
      'leader',
      'file-loss',
      'file-rotation',
    ] as const)(
      'A2: current local %s change during real remote I/O denies admission before commit',
      async (failure) => {
        const h = await githubHarness(kind),
          held = deferred(),
          release = deferred();
        let pass: Promise<void> | undefined;
        try {
          await h.bootstrap();
          const credentialFile = await delegate(h, tokens.contributor);
          h.shared.credentials[1]!.permissions = ['watch'];
          h.faults.beforeIssueRead = async () => {
            held.resolve();
            await release.promise;
          };
          h.services.shared!.webhooks.start();
          pass = h.services.shared!.webhooks.runOnce();
          await held.promise;
          const credential = h.shared.credentials[1]!,
            scope = h.store.getSharedScope(tenant, 'scope')!;
          const pending = h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!
            .pending[0]!.input;
          if (failure === 'revoked') credential.revokedAt = h.clock.now().toISOString();
          if (failure === 'expired') credential.expiresAt = h.clock.now().toISOString();
          if (failure === 'permission') credential.permissions = ['plan'];
          if (failure === 'ceiling') credential.repositories = [];
          if (failure === 'disabled') {
            scope.enabled = false;
            h.store.putSharedScope(scope);
          }
          if (failure === 'revision') {
            scope.revision++;
            h.store.putSharedScope(scope);
          }
          if (failure === 'file-loss') await unlink(credentialFile);
          if (failure === 'file-rotation')
            await writeFile(credentialFile, tokens.other, { mode: 0o600 });
          let replacement: ReturnType<typeof h.store.getSharedReconcileLease>;
          if (failure === 'leader') {
            replacement = h.store.getSharedReconcileLease(tenant, 'integration')!;
            replacement.holder = 'replacement-process';
            replacement.generation++;
            replacement.expiresAt = new Date(h.clock.now().getTime() + 60000).toISOString();
            h.store.putSharedReconcileLease(replacement);
          }
          release.resolve();
          await pass;
          await h.services.shared!.webhooks.stop();
          expect(h.store.listSharedRuns(tenant)).toEqual([]);
          expect(h.store.listActors(tenant)).toEqual([]);
          expect(
            h.store.getSharedRequest(tenant, credential.id, 'admit', pending.requestId),
          ).toBeUndefined();
          expect(h.comments).toEqual([]);
          if (replacement)
            expect(h.store.getSharedReconcileLease(tenant, 'integration')).toEqual(replacement);
        } finally {
          release.resolve();
          await pass;
          await h.close();
        }
      },
    );
    it.each(['label', 'closed', 'pull-request', 'repository'] as const)(
      'A2: a fresh App lookup observes remote %s changes after discovery',
      async (change) => {
        const h = await githubHarness(kind),
          held = deferred(),
          release = deferred();
        let pass: Promise<void> | undefined;
        try {
          await h.bootstrap();
          await delegate(h, tokens.contributor);
          h.shared.credentials[1]!.permissions = ['watch'];
          h.faults.beforeIssueRead = async () => {
            held.resolve();
            await release.promise;
          };
          h.services.shared!.webhooks.start();
          pass = h.services.shared!.webhooks.runOnce();
          await held.promise;
          if (change === 'label') h.parent.labels = [];
          if (change === 'closed') h.parent.state = 'closed';
          if (change === 'pull-request') Object.assign(h.parent, { pull_request: {} });
          if (change === 'repository') h.faults.repositoryOverrides.id = 999;
          release.resolve();
          await pass;
          await h.services.shared!.webhooks.stop();
          expect(h.store.listSharedRuns(tenant)).toEqual([]);
          expect(h.comments).toEqual([]);
        } finally {
          release.resolve();
          await pass;
          await h.close();
        }
      },
    );
    it('A2: a remote change after the last validated response admits observationally then opt-out fences while retaining the run', async () => {
      const h = await githubHarness(kind),
        original = globalThis.fetch;
      try {
        await h.bootstrap();
        await delegate(h);
        let observed = 0;
        globalThis.fetch = async (input, options) => {
          const response = await original(input, options);
          if (String(input) === h.baseUrl + '/repos/owner/repo/issues/1' && ++observed === 2) {
            const bytes = await response.text();
            h.parent.labels = [];
            return new Response(bytes, { status: response.status, headers: response.headers });
          }
          return response;
        };
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        const runs = h.store.listSharedRuns(tenant);
        expect(runs).toHaveLength(1);
        expect(runs[0]!.reconciliation?.blocked).toBe('opted_out');
        expect(runs[0]!.coordination!.invitations).toHaveLength(1);
        expect(runs[0]!.coordination!.assignments).toEqual([]);
        expect(h.store.getCrewRun(tenant, runs[0]!.runId)?.state).toBe('planning');
        expect(
          h.store.getMessage(tenant, runs[0]!.coordination!.invitations[0]!.messageId),
        ).toBeDefined();
        expect(h.comments).toEqual([]);
      } finally {
        globalThis.fetch = original;
        await h.close();
      }
    });
    it('A2: retains the four unattempted envelopes after the sixteen-admission pass budget and resumes after reopen', async () => {
      const h = await githubHarness(kind);
      let other: ReturnType<typeof buildServices> | undefined;
      const reopened = kind === 'sqlite' ? new SqliteStore(h.dbPath) : h.store;
      try {
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        for (let index = 1; index < 20; index++)
          h.issues.push({ ...h.parent, id: String(30 + index), number: index + 1 });
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(16);
        const pending = h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!
          .pending;
        expect(pending).toHaveLength(4);
        const envelopes = pending.map((item) => JSON.stringify(item.input));
        h.clock.advanceMs(1100);
        other = buildServices(
          h.services.config,
          reopened,
          h.clock,
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        );
        other.shared!.webhooks.start();
        await other.shared!.webhooks.runOnce();
        await other.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(20);
        for (const raw of envelopes) {
          const input = JSON.parse(raw) as { requestId: string };
          const audit = reopened.getSharedRequest(tenant, 'contributor', 'admit', input.requestId)!;
          expect(audit).toBeDefined();
          expect(audit.correlationId).toBe(input.requestId);
        }
        expect(
          reopened.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!.pending,
        ).toEqual([]);
      } finally {
        await other?.shared?.webhooks.stop();
        if (kind === 'sqlite') reopened.close();
        await h.close();
      }
    });
    it('A2: a partial full scan retains its hint while a fresh positive issue can still be admitted', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        await delegate(h, tokens.contributor);
        h.shared.credentials[1]!.permissions = ['watch'];
        Object.assign(h.shared, { webhookSecret: secret });
        h.faults.partial = true;
        expect((await hint(h, 'partial-positive')).status).toBe(202);
        await vi.waitFor(() => expect(h.store.listSharedRuns(tenant)).toHaveLength(1), {
          timeout: 3000,
          interval: 20,
        });
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
        expect(h.store.getSharedWebhook(tenant, 'integration', 'partial-positive')?.state).toBe(
          'queued',
        );
        expect(
          h.store.getSharedReconcileLease(tenant, 'integration')!.watch!.scope!.scanComplete,
        ).toBe(false);
        h.faults.partial = false;
        h.clock.advanceMs(1100);
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
        expect(h.store.getSharedWebhook(tenant, 'integration', 'partial-positive')?.state).toBe(
          'processed',
        );
      } finally {
        await h.close();
      }
    });
    it('A2: completed-scan cadence discovers a later eligible parent despite intervening scheduler passes', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        h.shared.credentials[1]!.permissions = ['watch'];
        await delegate(h, tokens.contributor);
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
        h.issues.push({ ...h.parent, id: '31', number: 2, title: 'Eligible after completed scan' });
        for (let second = 0; second < 61; second++) {
          h.clock.advanceMs(1000);
          await h.services.shared!.webhooks.runOnce();
        }
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(2);
        expect(h.comments).toEqual([]);
      } finally {
        await h.close();
      }
    });
    it('A2: discovers from zero runs using an explicit bearer without any webhook or harness admission', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        const credentialFile = join(h.root, 'automation.token');
        await writeFile(credentialFile, tokens.operator, { mode: 0o600 });
        Object.assign(h.shared, { automationCredentialFile: credentialFile });
        expect(h.store.listSharedRuns(tenant)).toEqual([]);
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        const runs = h.store.listSharedRuns(tenant);
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ parentIssueId: '30', planningState: 'queued' });
        expect(
          h.store
            .listActors(tenant)
            .filter((actor) => actor.id === runs[0]!.coordination!.coordinatorActorId),
        ).toHaveLength(1);
        expect(runs[0]!.coordination!.invitations).toHaveLength(1);
        const invitation = runs[0]!.coordination!.invitations[0]!;
        expect(h.store.getMessage(tenant, invitation.messageId)).toBeDefined();
      } finally {
        await h.close();
      }
    });
    it('A2: HMAC and registry reconcile permission alone never delegate automatic writes or consume hints', async () => {
      const h = await githubHarness(kind);
      try {
        Object.assign(h.shared, { webhookSecret: secret });
        h.shared.credentials[0]!.permissions.push('reconcile');
        await h.bootstrap();
        await h.admit();
        expect((await hint(h, 'no-delegated-actor')).status).toBe(202);
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.comments).toEqual([]);
        expect(h.store.getSharedWebhook(tenant, 'integration', 'no-delegated-actor')?.state).toBe(
          'queued',
        );
      } finally {
        await h.close();
      }
    });
    it('A2: an explicitly delegated watch-only subject admits but cannot project through registry fallback', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        const credentialFile = join(h.root, 'watch-only.token');
        await writeFile(credentialFile, tokens.contributor, { mode: 0o600 });
        h.shared.credentials[1]!.permissions = ['watch'];
        h.shared.credentials[0]!.permissions.push('reconcile');
        Object.assign(h.shared, { automationCredentialFile: credentialFile });
        h.services.shared!.webhooks.start();
        await h.services.shared!.webhooks.runOnce();
        await h.services.shared!.webhooks.stop();
        expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
        expect(h.comments).toEqual([]);
      } finally {
        await h.close();
      }
    });
    it('honors integration rate reset for fresh explicit requests as well as automatic work', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        await h.admit();
        const p = await h.planning();
        await h.request('plan', p.input, tokens.contributor);
        const runId = String(p.input.runId);
        h.faults.rateLimitIssueReset = String(Math.floor(h.clock.now().getTime() / 1000) + 10);
        expect(
          (await h.request('reconcile', { ...envelope('explicit-rate-first'), runId })).status,
        ).toBe(200);
        const attempts = h.calls.filter(
          (c) => c.method === 'POST' && c.path.startsWith('/repos/'),
        ).length;
        h.faults.rateLimitIssueReset = undefined;
        expect(
          (await h.request('reconcile', { ...envelope('explicit-rate-before-due'), runId })).status,
        ).toBe(200);
        expect(
          h.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/repos/')),
        ).toHaveLength(attempts);
        h.clock.advanceMs(11000);
        expect(
          (await h.request('reconcile', { ...envelope('explicit-rate-after-due'), runId })).status,
        ).toBe(200);
        expect(h.issues).toHaveLength(4);
      } finally {
        await h.close();
      }
    });
    it.each(['dependency', 'parent'] as const)(
      'records a human native %s edit as a decision without repairing it or changing task history',
      async (edit) => {
        const h = await githubHarness(kind);
        try {
          await h.bootstrap();
          await h.admit();
          const p = await h.planning();
          await h.request('plan', p.input, tokens.contributor);
          const runId = String(p.input.runId);
          expect(
            (await h.request('reconcile', { ...envelope('before-human-native-edit'), runId }))
              .status,
          ).toBe(200);
          const before = h.store.listTasks(runId);
          if (edit === 'dependency') h.dependencies.clear();
          else {
            const child = [...h.parents.keys()][0]!;
            h.issues.push({
              id: '900',
              number: 99,
              title: 'Other human parent',
              body: 'Keep authored fields',
              state: 'open',
              labels: [],
              repository_url: h.baseUrl + '/repos/owner/repo',
              user: { login: 'human', type: 'User' },
            });
            h.parents.set(child, '900');
          }
          const writes = h.calls.filter(
            (c) => c.method === 'POST' && /sub_issues|dependencies/.test(c.path),
          ).length;
          const result = await h.request('reconcile', { ...envelope('human-native-edit'), runId });
          expect(result.status).toBe(200);
          expect(Number(result.body.blocked)).toBeGreaterThan(0);
          expect(
            h.calls.filter((c) => c.method === 'POST' && /sub_issues|dependencies/.test(c.path)),
          ).toHaveLength(writes);
          expect(h.store.listTasks(runId)).toEqual(before);
          expect(String(h.comments[0]!.body)).toContain('decision');
          if (edit === 'dependency') expect(h.dependencies.size).toBe(0);
          else expect([...h.parents.values()]).toContain('900');
        } finally {
          await h.close();
        }
      },
    );

    it('does not prove an uncertain create absent from partial pagination and never repeats its POST', async () => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        await h.admit();
        const p = await h.planning();
        await h.request('plan', p.input, tokens.contributor);
        const runId = String(p.input.runId);
        h.faults.loseIssue = true;
        const first = await h.request('reconcile', {
          ...envelope('unknown-create-pagination'),
          runId,
        });
        expect(Number(first.body.uncertain)).toBeGreaterThan(0);
        const writes = h.calls.filter(
          (c) => c.method === 'POST' && c.path === '/repos/owner/repo/issues',
        ).length;
        h.faults.partial = true;
        const partial = await h.request('reconcile', { ...envelope('partial-catchup'), runId });
        expect(Number(partial.body.uncertain)).toBeGreaterThan(0);
        expect(
          h.calls.filter((c) => c.method === 'POST' && c.path === '/repos/owner/repo/issues'),
        ).toHaveLength(writes);
        h.faults.partial = false;
        expect(
          (await h.request('reconcile', { ...envelope('complete-catchup'), runId })).status,
        ).toBe(200);
        expect(h.issues).toHaveLength(4);
      } finally {
        await h.close();
      }
    });
    it.each(['http', 'mcp'] as const)(
      '%s: plan permission alone cannot admit an issue or create a planning mailbox',
      async (transport) => {
        const h = await githubHarness(kind);
        try {
          await h.bootstrap();
          h.shared.credentials[1]!.permissions = ['plan'];
          const input = {
            ...envelope('plan-only-admit'),
            scopeId: 'scope',
            parentIssueId: '30',
            parentIssueNumber: 1,
          };
          if (transport === 'http') {
            const denied = await h.request('admit', input, tokens.contributor);
            expect(denied.status).toBe(403);
            expect(denied.body.code).toBe('FORBIDDEN');
          } else {
            const client = await h.loopbackMcp(tokens.contributor);
            expect(await mcpResult(client, 'admit', input)).toMatchObject({
              isError: true,
              body: { code: 'FORBIDDEN' },
            });
          }
          expect(h.store.listSharedRuns(tenant)).toEqual([]);
          expect(h.store.listActors(tenant)).toEqual([]);
          expect(h.comments).toEqual([]);
        } finally {
          await h.close();
        }
      },
    );

    it('never retries an unknown issue create after leader expiry and adopts one verified late marker', async () => {
      const h = await githubHarness(kind);
      const original = globalThis.fetch;
      const held = deferred(),
        release = deferred();
      let old: ReturnType<typeof h.request> | undefined;
      let title = '';
      try {
        await h.bootstrap();
        await h.admit();
        const p = await h.planning();
        await h.request('plan', p.input, tokens.contributor);
        const runId = String(p.input.runId);
        let captured = false;
        globalThis.fetch = async (input, options) => {
          if (
            !captured &&
            String(input) === h.baseUrl + '/repos/owner/repo/issues' &&
            options?.method === 'POST'
          ) {
            captured = true;
            title = (JSON.parse(String(options.body)) as Record<string, string>).title!;
            held.resolve();
            await release.promise;
          }
          return original(input, options);
        };
        old = h.request('reconcile', { ...envelope('unknown-create-old'), runId });
        await held.promise;
        h.clock.advanceMs(31000);
        const replacement = await h.request('reconcile', {
          ...envelope('unknown-create-new'),
          runId,
        });
        expect(replacement.status).toBe(200);
        expect(Number(replacement.body.uncertain)).toBeGreaterThan(0);
        expect(
          h.calls.filter(
            (c) =>
              c.method === 'POST' &&
              c.path === '/repos/owner/repo/issues' &&
              c.body.title === title,
          ),
        ).toHaveLength(0);
        release.resolve();
        await old;
        expect(
          (await h.request('reconcile', { ...envelope('unknown-create-late-adopt'), runId }))
            .status,
        ).toBe(200);
        expect(h.issues.filter((i) => i.title === title)).toHaveLength(1);
        expect(
          h.calls.filter(
            (c) =>
              c.method === 'POST' &&
              c.path === '/repos/owner/repo/issues' &&
              c.body.title === title,
          ),
        ).toHaveLength(1);
        expect(h.comments).toHaveLength(1);
      } finally {
        release.resolve();
        await old;
        globalThis.fetch = original;
        await h.close();
      }
    }, 10000);
    it('durably schedules a rate-limited outbox before further writes and resumes after a coordinator reopen', async () => {
      const h = await githubHarness(kind);
      let app: ReturnType<typeof buildApp> | undefined;
      const otherStore = kind === 'sqlite' ? new SqliteStore(h.dbPath) : h.store;
      try {
        await delegate(h);
        Object.assign(h.shared, { webhookSecret: secret });
        h.shared.credentials[0]!.permissions.push('reconcile');
        await h.bootstrap();
        await h.admit();
        const p = await h.planning();
        await h.request('plan', p.input, tokens.contributor);
        h.faults.rateLimitIssueReset = String(Math.floor(h.clock.now().getTime() / 1000) + 10);
        expect((await hint(h, 'rate-limit')).status).toBe(202);
        await vi.waitFor(
          () =>
            expect(h.store.getSharedReconcileLease(tenant, 'integration')?.nextAttemptAt).toBe(
              new Date(h.clock.now().getTime() + 10000).toISOString(),
            ),
          { timeout: 2000, interval: 20 },
        );
        const attempts = h.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/repos/'));
        expect(attempts).toHaveLength(1); // The one attempted write which returned429; no later write.
        expect(attempts[0]!.path).toBe('/repos/owner/repo/issues');
        await h.services.shared!.webhooks.stop();
        const before = h.calls.length;
        app = buildApp(buildServices(h.services.config, otherStore, h.clock, new FakeSpawner()));
        await app.listen({ port: 0, host: '127.0.0.1' });
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        expect(h.calls.length).toBe(before);
        h.faults.rateLimitIssueReset = undefined;
        h.clock.advanceMs(11000);
        await vi.waitFor(() => expect(h.comments).toHaveLength(1), { timeout: 2500, interval: 20 });
        expect(h.issues).toHaveLength(4);
        expect(h.comments).toHaveLength(1);
      } finally {
        await app?.close();
        if (kind === 'sqlite') otherStore.close();
        await h.close();
      }
    }, 10000);
    it.each(['opted_out', 'repository_revoked'] as const)(
      'quarantines %s work before new claims while preserving current task/source/history and other runs',
      async (reason) => {
        const h = await githubHarness(kind);
        try {
          await delegate(h);
          Object.assign(h.shared, { webhookSecret: secret });
          h.shared.credentials[0]!.permissions.push('reconcile');
          await h.bootstrap();
          await h.admit();
          const p = await h.planning();
          expect((await h.request('plan', p.input, tokens.contributor)).status).toBe(200);
          const runId = String(p.input.runId);
          const tasks = h.store.listTasks(runId);
          if (reason === 'opted_out') h.parent.labels = [];
          else h.faults.repositoryOverrides = { id: '999' };
          expect((await hint(h, 'opt-out', payload('unlabeled'))).status).toBe(202);
          await vi.waitFor(
            () =>
              expect(h.store.getSharedRun(tenant, runId)).toMatchObject({
                reconciliation: { blocked: reason },
              }),
            { timeout: 2000, interval: 20 },
          );
          const inbox = await h.request(
            'inbox',
            {
              contractVersion: '1.0',
              correlationId: 'opted-out-inbox',
              scopeId: 'scope',
              sessionId: p.session.sessionId,
              generation: p.session.generation,
              role: 'worker',
              limit: 100,
              waitMs: 0,
            },
            tokens.contributor,
          );
          expect(inbox.body.deliveries).toEqual([]);
          expect(h.store.listTasks(runId)).toEqual(tasks);
          expect(h.store.getSharedScope(tenant, 'scope')!.enabled).toBe(true);
          expect(
            h.store.getSharedRun(tenant, runId)!.coordination!.quarantines.length,
          ).toBeGreaterThan(0);
          expect(h.spawner.requests).toEqual([]);
        } finally {
          await h.close();
        }
      },
    );

    it('turns human scope/close edits into visible decisions without overwriting authored text or accepting tasks', async () => {
      const h = await githubHarness(kind);
      try {
        await delegate(h);
        Object.assign(h.shared, { webhookSecret: secret });
        h.shared.credentials[0]!.permissions.push('reconcile');
        await h.bootstrap();
        const admitted = await h.admit();
        h.parent.title = 'Human new scope';
        h.parent.body = 'Preserve human body';
        h.parent.state = 'closed';
        expect((await hint(h, 'human-close', payload('closed'))).status).toBe(202);
        await vi.waitFor(
          () =>
            expect(h.store.getSharedWebhook(tenant, 'integration', 'human-close')?.state).toBe(
              'processed',
            ),
          { timeout: 2000, interval: 20 },
        );
        const status = await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'human-decision',
          runId: admitted.body.runId,
        });
        expect(status.body.projectionState).toBe('blocked');
        expect(h.store.getCrewRun(tenant, String(admitted.body.runId))!.state).not.toBe('done');
        expect(h.parent).toMatchObject({
          title: 'Human new scope',
          body: 'Preserve human body',
          state: 'closed',
        });
        expect(h.comments).toHaveLength(1);
        expect(String(h.comments[0]!.body)).toContain('decision');
      } finally {
        await h.close();
      }
    });

    it('retains uncertainty for a dispatched late dashboard writer after its leader expires', async () => {
      const h = await githubHarness(kind);
      const original = globalThis.fetch;
      const held = deferred(),
        release = deferred();
      let old: ReturnType<typeof h.request> | undefined;
      try {
        await h.bootstrap();
        await h.admit();
        const p = await h.planning();
        await h.request('plan', p.input, tokens.contributor);
        const runId = String(p.input.runId);
        expect((await h.request('reconcile', { ...envelope('before-late'), runId })).status).toBe(
          200,
        );
        const member = h.store.getCrewMember(tenant, String(p.assignment.memberId))!;
        h.store.updateCrewMember({ ...member, currentActivity: 'old dispatched activity' });
        let captured = false;
        globalThis.fetch = async (input, options) => {
          if (
            !captured &&
            String(input).startsWith(h.baseUrl + '/repos/owner/repo/issues/comments/') &&
            options?.method === 'PATCH'
          ) {
            captured = true;
            held.resolve();
            await release.promise;
          }
          return original(input, options);
        };
        old = h.request('reconcile', { ...envelope('old-leader'), runId });
        await held.promise;
        h.clock.advanceMs(31000);
        h.store.updateCrewMember({ ...member, currentActivity: 'new current activity' });
        expect(
          (await h.request('reconcile', { ...envelope('replacement-leader'), runId })).status,
        ).toBe(200);
        expect(String(h.comments[0]!.body)).toContain('new current activity');
        release.resolve();
        await old;
        expect(
          h.store
            .getSharedRun(tenant, runId)!
            .projection!.intents.find((i) => i.kind === 'dashboard')!.state,
        ).toBe('uncertain');
        expect(
          (await h.request('reconcile', { ...envelope('late-readback-repair'), runId })).status,
        ).toBe(200);
        expect(String(h.comments[0]!.body)).toContain('new current activity');
        expect(h.comments).toHaveLength(1);
      } finally {
        release.resolve();
        await old;
        globalThis.fetch = original;
        await h.close();
      }
    }, 10000);
    it('automatically consumes durable hints against current GitHub state and preserves human title/body without granting acceptance', async () => {
      const h = await githubHarness(kind);
      try {
        await delegate(h);
        Object.assign(h.shared, { webhookSecret: secret });
        h.shared.credentials[0]!.permissions.push('reconcile');
        await h.bootstrap();
        const admitted = await h.admit();
        expect(admitted.status).toBe(200);
        h.parent.title = 'Human authored scope';
        h.parent.body = 'Human authored body';
        const address = h.app.server.address();
        if (!address || typeof address === 'string') throw Error('private listener');
        const body = payload('closed'); // Stale hint: authoritative current parent is still open.
        const response = await fetch(
          'http://127.0.0.1:' + address.port + '/v1/shared/webhooks/github/integration',
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-hub-signature-256': signature(body),
              'x-github-event': 'issues',
              'x-github-delivery': 'automatic',
            },
            body,
          },
        );
        expect(response.status).toBe(202);
        await vi.waitFor(
          () =>
            expect(h.store.getSharedWebhook(tenant, 'integration', 'automatic')?.state).toBe(
              'processed',
            ),
          { timeout: 2000, interval: 20 },
        );
        expect(h.comments).toHaveLength(1);
        expect(h.parent).toMatchObject({
          title: 'Human authored scope',
          body: 'Human authored body',
          state: 'open',
        });
        expect(h.store.getCrewRun(tenant, String(admitted.body.runId))?.state).not.toBe('done');
        expect(h.spawner.requests).toEqual([]);
      } finally {
        await h.close();
      }
    });

    it('fences concurrent integration reconciliation across two actual HTTP instances before a second external write', async () => {
      const h = await githubHarness(kind);
      const otherStore = kind === 'sqlite' ? new SqliteStore(h.dbPath) : h.store;
      const services = buildServices(
        h.services.config,
        otherStore,
        h.clock,
        new FakeSpawner(),
        new FakeWaker(),
        new FakeThreadResolver(),
        new FakeProjectResolver(),
      );
      const app = buildApp(services);
      const url = await app.listen({ port: 0, host: '127.0.0.1' });
      const entered = deferred(),
        release = deferred();
      let first: Promise<unknown> | undefined;
      try {
        await h.bootstrap();
        const admitted = await h.admit();
        const runId = String(admitted.body.runId);
        h.faults.beforeIssueRead = async () => {
          entered.resolve();
          await release.promise;
        };
        first = h.request('reconcile', { ...envelope('leader-a'), runId });
        await entered.promise;
        const second = await fetch(url + paths.reconcile, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + tokens.operator,
          },
          body: JSON.stringify({ ...envelope('leader-b'), runId }),
        });
        expect(second.status).toBe(409);
        expect(((await second.json()) as Record<string, unknown>).code).toBe('CONFLICT');
        expect(h.comments).toHaveLength(0);
        release.resolve();
        await first;
        expect(h.comments).toHaveLength(1);
      } finally {
        release.resolve();
        await first;
        await app.close();
        if (kind === 'sqlite') otherStore.close();
        await h.close();
      }
    }, 10000);
    it('durably queues exact raw signed bytes, deduplicates and rejects changed-body delivery reuse', async () => {
      const h = await githubHarness(kind);
      try {
        Object.assign(h.shared, { webhookSecret: secret });
        h.shared.credentials[0]!.permissions.push('reconcile');
        await h.bootstrap();
        const address = h.app.server.address();
        if (!address || typeof address === 'string') throw Error('missing private listener');
        const url = 'http://127.0.0.1:' + address.port + '/v1/shared/webhooks/github/integration';
        const send = async (body: string, sig = signature(body)) => {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-hub-signature-256': sig,
              'x-github-delivery': 'owned-delivery',
              'x-github-event': 'issues',
            },
            body,
          });
          return { status: response.status, body: await response.json() };
        };
        const body = payload();
        expect(await send(body)).toMatchObject({
          status: 202,
          body: { deliveryId: 'owned-delivery', state: 'queued' },
        });
        expect(await send(body)).toMatchObject({ status: 202, body: { state: 'duplicate' } });
        expect((await send(payload('closed'))).status).toBe(409);
        expect(h.store.getSharedWebhook(tenant, 'integration', 'owned-delivery')).toMatchObject({
          digest: createHash('sha256').update(body).digest('hex'),
          conflicts: [
            {
              digest: createHash('sha256').update(payload('closed')).digest('hex'),
              event: 'issues',
            },
          ],
        });
        expect((await send(body + ' ', signature(body))).status).toBe(401);
        expect(h.store.listSharedRuns(tenant)).toEqual([]);
        expect(h.spawner.requests).toEqual([]);
      } finally {
        await h.close();
      }
    });

    it('rejects forged/cross-installation and oversized payloads before shared coordination effects', async () => {
      const h = await githubHarness(kind);
      try {
        Object.assign(h.shared, { webhookSecret: secret });
        h.shared.credentials[0]!.permissions.push('reconcile');
        await h.bootstrap();
        const address = h.app.server.address();
        if (!address || typeof address === 'string') throw Error('missing private listener');
        const url = 'http://127.0.0.1:' + address.port + '/v1/shared/webhooks/github/integration';
        for (const [body, sig, expected] of [
          [payload(), 'sha256=' + '0'.repeat(64), 401],
          [payload().replace('"id":10', '"id":11'), undefined, 403],
          [JSON.stringify({ padding: 'x'.repeat(1024 * 1024 + 1) }), undefined, 400],
        ] as const) {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-hub-signature-256': sig ?? signature(body),
              'x-github-delivery': 'forged-delivery',
              'x-github-event': 'issues',
            },
            body,
          });
          expect(response.status).toBe(expected);
        }
        expect(h.store.listSharedRuns(tenant)).toEqual([]);
        expect(h.store.listSharedSessions(tenant)).toEqual([]);
        expect(h.spawner.requests).toEqual([]);
      } finally {
        await h.close();
      }
    });
  },
);

it.each(['signed', 'catch-up'] as const)(
  'A2 actual zero-run private coordinator %s trigger and missed-event restart',
  async (trigger) => {
    const h = await githubHarness('sqlite');
    let child: ChildProcess | undefined, closed: Promise<unknown> | undefined;
    const launches: Array<Record<string, unknown>> = [];
    const stop = async () => {
      if (!child) return;
      const owned = child;
      if (owned.exitCode === null && owned.signalCode === null) owned.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (owned.exitCode === null && owned.signalCode === null) owned.kill('SIGKILL');
      }, 8000);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
      launches.push({
        event: 'closed',
        pid: owned.pid,
        exit: owned.exitCode,
        signal: owned.signalCode,
      });
      child = undefined;
      expect(owned.exitCode).toBe(0);
    };
    try {
      h.clock.advanceMs(Date.now() - h.clock.now().getTime());
      await h.bootstrap();
      expect(h.store.listSharedRuns(tenant)).toEqual([]);
      const automationCredentialFile = await delegate(h);
      const replayKeyFile = join(h.root, 'auto-replay-key'),
        secretFile = join(h.root, 'auto-webhook-secret');
      await writeFile(replayKeyFile, h.shared.replayKey, { mode: 0o600 });
      await writeFile(secretFile, secret, { mode: 0o600 });
      const configFile = join(h.root, 'auto-server.json');
      const config = {
        collaborationId: h.shared.collaborationId,
        keyId: h.shared.keyId,
        replayKeyFile,
        credentials: h.shared.credentials,
        acceptedDesigns: h.acceptedDesigns,
        artifactOrigins: [],
        github: h.githubSettings,
        automationCredentialFile,
        ...(trigger === 'signed' ? { webhookSecretFile: secretFile } : {}),
      };
      const bytes = JSON.stringify(config);
      await writeFile(configFile, bytes, { mode: 0o600 });
      const start = async () => {
        child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
          cwd: process.cwd(),
          env: {
            PATH: process.env.PATH,
            POSTBOX_LISTENER_PROFILE: 'shared',
            SHARED_CONFIG_FILE: configFile,
            POSTBOX_DB: h.dbPath,
            PORT: '0',
            LOG_LEVEL: 'info',
            POSTBOX_SPAWNER: 'none',
            TSX_DISABLE_CACHE: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        closed = once(child, 'close');
        const endpoint = await new Promise<string>((resolve, reject) => {
          let output = '';
          const timer = setTimeout(() => reject(Error('owned automatic startup deadline')), 8000);
          child!.stdout!.on('data', (part) => {
            output = (output + String(part)).slice(-32000);
            for (const line of output.split('\n'))
              try {
                const v = JSON.parse(line) as Record<string, unknown>;
                if (typeof v.address === 'string') {
                  clearTimeout(timer);
                  resolve(v.address);
                }
              } catch {
                /* incomplete line */
              }
          });
          child!.once('close', () => {
            clearTimeout(timer);
            reject(Error('automatic coordinator exited'));
          });
        });
        launches.push({
          event: 'started',
          pid: child.pid,
          command: [process.execPath, '--import', 'tsx', 'src/index.ts'],
          configFile,
          configDigest: createHash('sha256').update(bytes).digest('hex'),
          endpoint,
        });
        return endpoint;
      };
      if (trigger === 'signed') h.parent.labels = [];
      const endpoint = await start();
      if (trigger === 'signed') {
        expect(h.store.listSharedRuns(tenant)).toEqual([]);
        h.parent.labels = [{ name: 'crew' }];
        const body = payload('labeled');
        expect(
          (
            await fetch(endpoint + '/v1/shared/webhooks/github/integration', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-hub-signature-256': signature(body),
                'x-github-event': 'issues',
                'x-github-delivery': 'zero-run-trigger',
              },
              body,
            })
          ).status,
        ).toBe(202);
      }
      await vi.waitFor(() => expect(h.store.listSharedRuns(tenant)).toHaveLength(1), {
        timeout: 6000,
        interval: 20,
      });
      const first = h.store.listSharedRuns(tenant)[0]!;
      expect(first.parentIssueId).toBe('30');
      expect(first.coordination!.invitations).toHaveLength(1);
      expect(
        h.store.getMessage(tenant, first.coordination!.invitations[0]!.messageId),
      ).toBeDefined();
      await vi.waitFor(() => expect(h.comments).toHaveLength(1), { timeout: 6000, interval: 20 });
      const dashboardId = h.comments[0]!.id;
      await stop();
      // No event is delivered for this second eligible parent. Startup must catch it without waiting for a previous completed scan.
      h.issues.push({ ...h.parent, id: '31', number: 2, title: 'Missed while offline' });
      await start();
      await vi.waitFor(() => expect(h.store.listSharedRuns(tenant)).toHaveLength(2), {
        timeout: 6000,
        interval: 20,
      });
      expect(
        h.store.listSharedRuns(tenant).filter((run) => run.parentIssueId === '30'),
      ).toHaveLength(1);
      expect(
        h.store.getSharedRun(tenant, first.runId)!.coordination!.invitations[0]!.messageId,
      ).toBe(first.coordination!.invitations[0]!.messageId);
      expect(h.comments.filter((comment) => comment.id === dashboardId)).toHaveLength(1);
      await stop();
    } finally {
      await stop();
      await h.close();
      if (process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE)
        await appendFile(
          process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE,
          JSON.stringify({ root: h.root, removed: true, trigger, launches }) + '\n',
        );
    }
  },
  25000,
);

it.each(['missing', 'unsafe-mode', 'oversize', 'symlink', 'noncanonical', 'empty'] as const)(
  'A2 actual private startup rejects %s delegation before creating a Store',
  async (failure) => {
    const h = await githubHarness('sqlite');
    try {
      const replayKeyFile = join(h.root, 'invalid-replay'),
        configFile = join(h.root, 'invalid-auto.json'),
        dbPath = join(h.root, 'must-not-create.db');
      await writeFile(replayKeyFile, h.shared.replayKey, { mode: 0o600 });
      const target = join(h.root, 'private-auto.token');
      await writeFile(
        target,
        failure === 'oversize' ? 'x'.repeat(8193) : failure === 'empty' ? '' : tokens.operator,
        { mode: 0o600 },
      );
      let automationCredentialFile = target;
      if (failure === 'missing') automationCredentialFile = join(h.root, 'absent.token');
      if (failure === 'unsafe-mode') await chmod(target, 0o644);
      if (failure === 'symlink') {
        automationCredentialFile = join(h.root, 'linked.token');
        await symlink(target, automationCredentialFile);
      }
      if (failure === 'noncanonical') automationCredentialFile = h.root + '/./private-auto.token';
      await writeFile(
        configFile,
        JSON.stringify({
          collaborationId: h.shared.collaborationId,
          keyId: h.shared.keyId,
          replayKeyFile,
          credentials: h.shared.credentials,
          acceptedDesigns: h.acceptedDesigns,
          artifactOrigins: [],
          github: h.githubSettings,
          automationCredentialFile,
        }),
        { mode: 0o600 },
      );
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          POSTBOX_LISTENER_PROFILE: 'shared',
          SHARED_CONFIG_FILE: configFile,
          POSTBOX_DB: dbPath,
          PORT: '0',
          LOG_LEVEL: 'silent',
          POSTBOX_SPAWNER: 'none',
          TSX_DISABLE_CACHE: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout!.on('data', (part) => {
        output += String(part);
      });
      child.stderr!.on('data', (part) => {
        output += String(part);
      });
      const timer = setTimeout(() => child.kill('SIGTERM'), 8000);
      try {
        await once(child, 'close');
      } finally {
        clearTimeout(timer);
      }
      expect(child.exitCode).toBe(1);
      await expect(access(dbPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(output).not.toContain(tokens.operator);
      expect(h.calls).toEqual([]);
      if (process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE)
        await appendFile(
          process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE,
          JSON.stringify({
            event: 'invalid-startup',
            failure,
            root: h.root,
            pid: child.pid,
            exit: child.exitCode,
            dbCreated: false,
          }) + '\n',
        );
    } finally {
      await h.close();
    }
  },
  12000,
);

it('A2 actual runtime delegation failure is observable as sanitized backoff while signed hints remain queued', async () => {
  const h = await githubHarness('sqlite');
  let child: ChildProcess | undefined, closed: Promise<unknown> | undefined;
  const privateBearer = 'unknown-fake-automation-credential';
  let output = '';
  try {
    h.clock.advanceMs(Date.now() - h.clock.now().getTime());
    await h.bootstrap();
    const replayKeyFile = join(h.root, 'diagnostic-replay'),
      secretFile = join(h.root, 'diagnostic-secret'),
      configFile = join(h.root, 'diagnostic-server.json');
    await writeFile(replayKeyFile, h.shared.replayKey, { mode: 0o600 });
    await writeFile(secretFile, secret, { mode: 0o600 });
    const automationCredentialFile = await delegate(h, privateBearer);
    await writeFile(
      configFile,
      JSON.stringify({
        collaborationId: h.shared.collaborationId,
        keyId: h.shared.keyId,
        replayKeyFile,
        credentials: h.shared.credentials,
        acceptedDesigns: h.acceptedDesigns,
        artifactOrigins: [],
        github: h.githubSettings,
        automationCredentialFile,
        webhookSecretFile: secretFile,
      }),
      { mode: 0o600 },
    );
    const calls = h.calls.length;
    child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        POSTBOX_LISTENER_PROFILE: 'shared',
        SHARED_CONFIG_FILE: configFile,
        POSTBOX_DB: h.dbPath,
        PORT: '0',
        LOG_LEVEL: 'info',
        POSTBOX_SPAWNER: 'none',
        TSX_DISABLE_CACHE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    closed = once(child, 'close');
    child.stdout!.on('data', (part) => {
      output = (output + String(part)).slice(-32000);
    });
    child.stderr!.on('data', (part) => {
      output = (output + String(part)).slice(-32000);
    });
    const records = () =>
      output.split('\n').flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
    await vi.waitFor(
      () => expect(records().some((record) => typeof record.address === 'string')).toBe(true),
      { timeout: 6000, interval: 20 },
    );
    const endpoint = String(
        records().find((record) => typeof record.address === 'string')!.address,
      ),
      body = payload();
    expect(
      (
        await fetch(endpoint + '/v1/shared/webhooks/github/integration', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-hub-signature-256': signature(body),
            'x-github-event': 'issues',
            'x-github-delivery': 'invalid-runtime-actor',
          },
          body,
        })
      ).status,
    ).toBe(202);
    await vi.waitFor(
      () => expect(records().some((record) => record.code === 'UNAUTHENTICATED')).toBe(true),
      { timeout: 5000, interval: 20 },
    );
    expect(h.store.listSharedRuns(tenant)).toEqual([]);
    expect(h.store.listActors(tenant)).toEqual([]);
    expect(h.store.getSharedWebhook(tenant, 'integration', 'invalid-runtime-actor')?.state).toBe(
      'queued',
    );
    expect(h.store.getSharedReconcileLease(tenant, 'integration')).toMatchObject({
      lastError: 'UNAUTHENTICATED',
    });
    expect(h.calls).toHaveLength(calls);
    expect(output).not.toContain(privateBearer);
    expect(JSON.stringify(h.store.getSharedReconcileLease(tenant, 'integration'))).not.toContain(
      privateBearer,
    );
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 8000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
    await h.close();
    if (process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE)
      await appendFile(
        process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE,
        JSON.stringify({
          event: 'runtime-invalid-actor',
          pid: child?.pid,
          exit: child?.exitCode,
          root: h.root,
          removed: true,
        }) + '\n',
      );
  }
}, 16000);

it('A37 actual two private coordinator processes converge signed hints and a lost manual response across SQLite reopen', async () => {
  const h = await githubHarness('sqlite');
  const children: Array<{
    child: ChildProcess;
    closed: Promise<unknown>;
    pid: number | undefined;
    output: string;
    stopped: boolean;
  }> = [];
  const stop = async (resource: (typeof children)[number]) => {
    if (resource.stopped) return;
    if (resource.child.exitCode === null && resource.child.signalCode === null)
      resource.child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (resource.child.exitCode === null && resource.child.signalCode === null)
        resource.child.kill('SIGKILL');
    }, 8000);
    try {
      await resource.closed;
    } finally {
      clearTimeout(timer);
      resource.stopped = true;
    }
    expect(resource.child.exitCode).toBe(0);
  };
  try {
    h.clock.advanceMs(Date.now() - h.clock.now().getTime());
    await h.bootstrap();
    h.parent.labels = [];
    const replayKeyFile = join(h.root, 'race-replay'),
      secretFile = join(h.root, 'race-secret'),
      configFile = join(h.root, 'race-server.json');
    await writeFile(replayKeyFile, h.shared.replayKey, { mode: 0o600 });
    await writeFile(secretFile, secret, { mode: 0o600 });
    const automationCredentialFile = await delegate(h);
    await writeFile(
      configFile,
      JSON.stringify({
        collaborationId: h.shared.collaborationId,
        keyId: h.shared.keyId,
        replayKeyFile,
        credentials: h.shared.credentials,
        acceptedDesigns: h.acceptedDesigns,
        artifactOrigins: [],
        github: h.githubSettings,
        automationCredentialFile,
        webhookSecretFile: secretFile,
      }),
      { mode: 0o600 },
    );
    const start = async () => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          POSTBOX_LISTENER_PROFILE: 'shared',
          SHARED_CONFIG_FILE: configFile,
          POSTBOX_DB: h.dbPath,
          PORT: '0',
          LOG_LEVEL: 'info',
          POSTBOX_SPAWNER: 'none',
          TSX_DISABLE_CACHE: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const resource = {
        child,
        closed: once(child, 'close'),
        pid: child.pid,
        output: '',
        stopped: false,
      };
      children.push(resource);
      child.stdout!.on('data', (part) => {
        resource.output = (resource.output + String(part)).slice(-32000);
      });
      child.stderr!.on('data', (part) => {
        resource.output = (resource.output + String(part)).slice(-32000);
      });
      let endpoint: string | undefined;
      await vi.waitFor(
        () => {
          if (child.exitCode !== null) throw Error('owned race coordinator exited before listen');
          for (const line of resource.output.split('\n'))
            try {
              const record = JSON.parse(line) as Record<string, unknown>;
              if (typeof record.address === 'string') endpoint = record.address;
            } catch {
              /* partial log */
            }
          expect(endpoint).toBeDefined();
        },
        { timeout: 6000, interval: 20 },
      );
      return { endpoint: endpoint!, resource };
    };
    const a = await start(),
      b = await start();
    expect(h.store.listSharedRuns(tenant)).toEqual([]);
    h.parent.labels = [{ name: 'crew' }];
    const body = payload('labeled');
    const send = (endpoint: string) =>
      fetch(endpoint + '/v1/shared/webhooks/github/integration', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signature(body),
          'x-github-event': 'issues',
          'x-github-delivery': 'two-process-delivery',
        },
        body,
      });
    const input = {
      ...envelope('two-process-unknown-manual'),
      scopeId: 'scope',
      parentIssueId: '30',
      parentIssueNumber: 1,
    };
    const manual = async (endpoint: string) => {
      const response = await fetch(endpoint + paths.admit, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + tokens.contributor,
        },
        body: JSON.stringify(input),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const lost = async () => {
      const actual = await manual(b.endpoint);
      expect(actual.status).toBe(200);
      throw new TypeError('owned committed source HTTP response lost');
    };
    const results = await Promise.allSettled([send(a.endpoint), send(b.endpoint), lost()]);
    expect(results[0]!.status).toBe('fulfilled');
    expect(results[1]!.status).toBe('fulfilled');
    expect((results[0] as PromiseFulfilledResult<Response>).value.status).toBe(202);
    expect((results[1] as PromiseFulfilledResult<Response>).value.status).toBe(202);
    expect(results[2]!.status).toBe('rejected');
    const replay = await manual(a.endpoint);
    expect(replay.status).toBe(200);
    await vi.waitFor(() => expect(h.store.listSharedRuns(tenant)).toHaveLength(1), {
      timeout: 6000,
      interval: 20,
    });
    const run = h.store.listSharedRuns(tenant)[0]!;
    expect(replay.body.runId).toBe(run.runId);
    expect(run.coordination!.invitations).toHaveLength(1);
    const messageId = run.coordination!.invitations[0]!.messageId;
    expect(h.store.getMessage(tenant, messageId)).toBeDefined();
    expect(
      (
        h.store.getSharedRequest(tenant, 'contributor', 'admit', input.requestId)!
          .response as Record<string, unknown>
      ).runId,
    ).toBe(run.runId);
    await vi.waitFor(() => expect(h.comments).toHaveLength(1), { timeout: 6000, interval: 20 });
    await stop(a.resource);
    await stop(b.resource);
    const reopened = new SqliteStore(h.dbPath);
    try {
      expect(reopened.listSharedRuns(tenant)).toHaveLength(1);
      expect(reopened.getMessage(tenant, messageId)).toBeDefined();
    } finally {
      reopened.close();
    }
    const c = await start();
    const after = await manual(c.endpoint);
    expect(after.body).toEqual(replay.body);
    expect(await (await send(c.endpoint)).json()).toMatchObject({ state: 'duplicate' });
    expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
    expect(h.store.getSharedRun(tenant, run.runId)!.coordination!.invitations[0]!.messageId).toBe(
      messageId,
    );
    expect(h.comments).toHaveLength(1);
    await stop(c.resource);
    expect(h.spawner.requests).toEqual([]);
  } finally {
    try {
      for (const resource of children) await stop(resource);
    } finally {
      await h.close();
      if (process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE)
        await appendFile(
          process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE,
          JSON.stringify({
            event: 'source-two-coordinator-race',
            root: h.root,
            removed: true,
            launches: children.map((resource) => ({
              pid: resource.pid,
              command: [process.execPath, '--import', 'tsx', 'src/index.ts'],
              exit: resource.child.exitCode,
              signal: resource.child.signalCode,
              stopped: resource.stopped,
            })),
          }) + '\n',
        );
    }
  }
}, 30000);

it('runs signed ingress and durable catch-up/reopen through the actual private-config coordinator executable', async () => {
  const h = await githubHarness('sqlite');
  let child: ChildProcess | undefined;
  let closed: Promise<unknown> | undefined;
  const launches: Array<Record<string, unknown>> = [];
  const stop = async () => {
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const owned = child;
    const timer = setTimeout(() => {
      if (owned.exitCode === null && owned.signalCode === null) owned.kill('SIGKILL');
    }, 12000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
    launches.push({
      event: 'closed',
      pid: child.pid,
      exit: child.exitCode,
      signal: child.signalCode,
    });
    expect(child.exitCode).toBe(0);
    child = undefined;
  };
  try {
    h.clock.advanceMs(Date.now() - h.clock.now().getTime());
    h.shared.credentials[0]!.permissions.push('reconcile');
    await h.bootstrap();
    await h.admit();
    const secretFile = join(h.root, 'webhook-secret');
    const replayKeyFile = join(h.root, 'replay-key');
    const configFile = join(h.root, 'server-config.json');
    await writeFile(secretFile, secret, { mode: 0o600 });
    await writeFile(replayKeyFile, h.shared.replayKey, { mode: 0o600 });
    const automationCredentialFile = await delegate(h);
    const configuration = {
      collaborationId: h.shared.collaborationId,
      keyId: h.shared.keyId,
      replayKeyFile,
      credentials: h.shared.credentials,
      acceptedDesigns: h.acceptedDesigns,
      artifactOrigins: [],
      github: h.githubSettings,
      webhookSecretFile: secretFile,
      automationCredentialFile,
    };
    const bytes = JSON.stringify(configuration);
    await writeFile(configFile, bytes, { mode: 0o600 });
    const start = async () => {
      child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          POSTBOX_LISTENER_PROFILE: 'shared',
          SHARED_CONFIG_FILE: configFile,
          POSTBOX_DB: h.dbPath,
          PORT: '0',
          LOG_LEVEL: 'info',
          POSTBOX_SPAWNER: 'none',
          TSX_DISABLE_CACHE: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      closed = once(child, 'close');
      let output = '';
      const endpoint = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('owned coordinator startup deadline')), 8000);
        child!.stdout!.on('data', (part) => {
          output = (output + String(part)).slice(-32000);
          for (const line of output.split('\n'))
            try {
              const v = JSON.parse(line) as Record<string, unknown>;
              if (typeof v.address === 'string') {
                clearTimeout(timer);
                resolve(v.address);
              }
            } catch {
              /* partial log */
            }
        });
        child!.once('close', () => {
          clearTimeout(timer);
          reject(Error('owned coordinator exited before listen'));
        });
      });
      launches.push({
        event: 'started',
        pid: child.pid,
        command: [process.execPath, '--import', 'tsx', 'src/index.ts'],
        configFile,
        configDigest: createHash('sha256').update(bytes).digest('hex'),
        endpoint,
      });
      return endpoint;
    };
    const send = async (url: string, delivery: string) => {
      const body = payload();
      return fetch(url + '/v1/shared/webhooks/github/integration', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signature(body),
          'x-github-event': 'issues',
          'x-github-delivery': delivery,
        },
        body,
      });
    };
    let endpoint = await start();
    h.parent.title = 'Human private-config edit';
    expect((await send(endpoint, 'standalone-hint')).status).toBe(202);
    await vi.waitFor(
      () =>
        expect(h.store.getSharedWebhook(tenant, 'integration', 'standalone-hint')?.state).toBe(
          'processed',
        ),
      { timeout: 5000, interval: 20 },
    );
    expect(h.comments).toHaveLength(1);
    expect(String(h.comments[0]!.body)).toContain('decision');
    const commentId = h.comments[0]!.id;
    await stop();
    endpoint = await start();
    expect(
      (await (await send(endpoint, 'standalone-hint')).json()) as Record<string, unknown>,
    ).toMatchObject({ state: 'duplicate' });
    expect((await send(endpoint, 'standalone-after-reopen')).status).toBe(202);
    await vi.waitFor(
      () =>
        expect(
          h.store.getSharedWebhook(tenant, 'integration', 'standalone-after-reopen')?.state,
        ).toBe('processed'),
      { timeout: 5000, interval: 20 },
    );
    expect(h.comments).toHaveLength(1);
    expect(h.comments[0]!.id).toBe(commentId);
    await stop();
    const badConfig = join(h.root, 'invalid-secret-config.json'),
      badDb = join(h.root, 'must-not-open.db');
    await writeFile(
      badConfig,
      JSON.stringify({ ...configuration, webhookSecretFile: join(h.root, 'absent-secret') }),
      { mode: 0o600 },
    );
    const invalid = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        POSTBOX_LISTENER_PROFILE: 'shared',
        SHARED_CONFIG_FILE: badConfig,
        POSTBOX_DB: badDb,
        PORT: '0',
        LOG_LEVEL: 'silent',
        POSTBOX_SPAWNER: 'none',
        TSX_DISABLE_CACHE: '1',
      },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    await once(invalid, 'close');
    expect(invalid.exitCode).toBe(1);
    await expect(access(badDb)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await stop();
    await h.close();
    if (process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE)
      await appendFile(
        process.env.POSTBOX_RECONCILE_FIXTURE_EVIDENCE,
        JSON.stringify({ root: h.root, removed: true, launches }) + '\n',
      );
  }
}, 25000);
