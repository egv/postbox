import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeHarness, type TestHarness } from '../helpers';
import { FakeThreadResolver } from '../../src/services/thread-resolver';

let h: TestHarness;
const repos: string[] = [];
afterEach(async () => {
  await h?.app.close();
  for (const r of repos.splice(0)) rmSync(r, { recursive: true, force: true });
});

const AUTH = { 'x-postbox-actor': 'operator' };
const post = (payload: object) =>
  h.app.inject({ method: 'POST', url: '/v1/crew/runs/from-thread', headers: AUTH, payload });

/** A fresh canonical tmp repo (symlinks resolved, as the engine canonicalizes). */
function tmpRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), `postbox-from-thread-${randomUUID()}-`)));
  repos.push(repo);
  return repo;
}

describe('012 POST /crew/runs/from-thread (FR-002)', () => {
  it('resolves the thread repo and starts a crew, mapping workers + isolation', async () => {
    h = await makeHarness();
    const repo = tmpRepo();
    h.services.threadResolver = new FakeThreadResolver({ thr_abc123: repo });

    const res = await post({
      threadId: 'thr_abc123',
      brief: 'Add a /health endpoint with a test',
      workers: 4,
      isolation: 'worktree',
    });

    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; state: string; createdAt: string };
    expect(body.id).toBeTruthy();
    expect(body.state).toBeTruthy();
    expect(body.createdAt).toBeTruthy();

    // The run was started against the resolved repo with the mapped config.
    const run = h.services.store.getCrewRun('default', body.id);
    expect(run?.workingContext.repoPath).toBe(repo);
    expect(run?.workingContext.isolation).toBe('worktree');
    expect(run?.config.workerConcurrency).toBe(4);
    expect(run?.brief).toBe('Add a /health endpoint with a test');
  });

  it('preserves a remote environment and its role config without reading server-local paths', async () => {
    h = await makeHarness();
    h.services.threadResolver = {
      resolve: async () => ({
        repoPath: '/remote-mac-only/fleetos',
        projectId: 'proj_remote',
        environmentId: 'env_remote',
        fileConfig: {
          maxParallelWorkers: 3,
          roles: {
            planner: { provider: 'codex', model: 'gpt-6.2-astra', reasoningLevel: 'xhigh' },
            worker: { provider: 'codex', model: 'gpt-6.2-sol', reasoningLevel: 'high' },
          },
        },
      }),
    };

    const res = await post({ threadId: 'thr_remote', brief: 'Integrate the remote checkout' });
    expect(res.statusCode).toBe(201);
    const run = h.services.store.getCrewRun('default', (res.json() as { id: string }).id);
    expect(run?.workingContext).toMatchObject({
      repoPath: '/remote-mac-only/fleetos',
      bbEnvironment: 'env_remote',
      parentThreadId: 'thr_remote',
    });
    expect(run?.config.workerConcurrency).toBe(3);
    expect(h.spawner.requests[0]).toMatchObject({
      provider: 'codex', model: 'gpt-6.2-astra', reasoningLevel: 'xhigh',
      workingContext: { bbEnvironment: 'env_remote' },
    });
  });

  it('defaults isolation to shared when unset (no mapping forced)', async () => {
    h = await makeHarness();
    const repo = tmpRepo();
    h.services.threadResolver = new FakeThreadResolver({ thr_abc123: repo });

    const res = await post({ threadId: 'thr_abc123', brief: 'do the thing' });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string };
    const run = h.services.store.getCrewRun('default', body.id);
    expect(run?.workingContext.isolation).toBe('shared');
  });

  it('rejects an unknown thread (nothing starts)', async () => {
    h = await makeHarness();
    h.services.threadResolver = new FakeThreadResolver({ thr_known: tmpRepo() });

    const res = await post({ threadId: 'thr_missing', brief: 'do the thing' });
    expect(res.statusCode).toBe(404);
    expect(h.services.crew.listRuns({ tenantId: 'default', actorId: 'operator' })).toHaveLength(0);
  });

  it('rejects an empty brief via schema validation (nothing starts)', async () => {
    h = await makeHarness();
    h.services.threadResolver = new FakeThreadResolver({ thr_abc123: tmpRepo() });

    const res = await post({ threadId: 'thr_abc123', brief: '' });
    expect(res.statusCode).toBe(400);
    expect(h.services.crew.listRuns({ tenantId: 'default', actorId: 'operator' })).toHaveLength(0);
  });

  it('rejects a flag-like threadId before any resolution', async () => {
    h = await makeHarness();
    h.services.threadResolver = new FakeThreadResolver({ thr_abc123: tmpRepo() });

    const res = await post({ threadId: '--new-environment', brief: 'do the thing' });
    expect(res.statusCode).toBe(400);
  });
});
