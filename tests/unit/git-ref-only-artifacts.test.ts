import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as gitGuards from '../../src/adapters/git-guards';
import {
  SharedRunner,
  collectSourceManifest,
  type RunnerConfiguration,
  type SourceManifest,
  type TurnkeyRunnerOptions,
} from '../../src/adapters/shared-runner';
import type { WorktreeSlot, WorktreeSlotPool } from '../../src/adapters/worktree-slots';
import type { C3ResumeContext } from '../../src/domain/c3-headers';
import type { SharedArtifact } from '../../src/domain/shared';
import { canonicalCrewPayload } from '../../src/store/store';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

const roots: string[] = [];
const runners: SharedRunner[] = [];
const execute = promisify(execFile);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
type TestJob = Parameters<SharedRunner['publishTurnkeyWork']>[0];
type Publication = Parameters<NonNullable<TurnkeyRunnerOptions['publishArtifacts']>>[0];
interface RunnerInternals {
  pool: WorktreeSlotPool;
  canStart: SharedRunner['canStart'];
  gitState: SharedRunner['gitState'];
  publishTurnkeyWork: SharedRunner['publishTurnkeyWork'];
  publishPreservedWorkCandidate: SharedRunner['publishPreservedWorkCandidate'];
  verifyArtifacts: SharedRunner['verifyArtifacts'];
}

async function git(root: string, ...args: string[]) {
  const { stdout } = await execute(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd: root, shell: false },
  );
  return stdout.trim();
}

async function fixture(gitRefOnlyArtifacts?: boolean, legacyRename = false) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'postbox-git-artifacts-')));
  roots.push(root);
  const repository = join(root, 'repo');
  await fs.mkdir(repository);
  await git(repository, 'init', '-b', 'main');
  await fs.writeFile(join(repository, 'tracked.txt'), 'original\n');
  await fs.writeFile(join(repository, 'deleted.txt'), 'obsolete\n');
  await git(repository, 'add', '.');
  await git(repository, 'commit', '-m', 'Initial fixture');
  const baseSha = await git(repository, 'rev-parse', 'HEAD');
  if (legacyRename) {
    await fs.rename(join(repository, 'tracked.txt'), join(repository, 'renamed.txt'));
  } else {
    await fs.writeFile(join(repository, 'tracked.txt'), 'reviewed content\n');
    await fs.rm(join(repository, 'deleted.txt'));
  }
  await git(repository, 'add', '-A');
  await git(repository, 'commit', '-m', 'Reviewed fixture');
  const reviewedSha = await git(repository, 'rev-parse', 'HEAD');
  const treeSha = await git(repository, 'rev-parse', 'HEAD^{tree}');
  const manifest = await collectSourceManifest(
    repository,
    '20',
    baseSha,
    legacyRename ? ['renamed.txt', 'tracked.txt'] : ['deleted.txt', 'tracked.txt'],
  );
  const origin = 'https://artifacts.example.test';
  const prefix = `${origin}/${reviewedSha}/`;
  const sourceUri = `${prefix}manifest.json`;
  const evidenceUri = `${prefix}evidence.json`;
  const blobs = new Map<string, string | Buffer>();
  const requested: string[] = [];
  const events: string[] = [];
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    requested.push(url);
    events.push(`fetch:${url}`);
    const value = blobs.get(url);
    return new Response(value === undefined ? null : value.toString(), {
      status: value === undefined ? 404 : 200,
    });
  });
  vi.stubGlobal('fetch', fetch);
  const publishArtifacts = vi.fn<NonNullable<TurnkeyRunnerOptions['publishArtifacts']>>(
    async (result) => {
      events.push('publish');
      blobs.set(sourceUri, result.manifest);
      blobs.set(evidenceUri, result.evidence);
      for (const [path, bytes] of result.files) blobs.set(`${prefix}${path}`, bytes);
      return { sourceUri, evidenceUri };
    },
  );
  const options: TurnkeyRunnerOptions = {
    driver: {
      id: 'codex',
      detect: async () => process.execPath,
      executeTurn: async () => {
        throw new Error('Artifact tests must not start a provider');
      },
      classifyQuotaError: () => null,
    },
    postboxHome: join(root, 'pool'),
    repoScope: 'owner/repo',
    remoteUrl: join(root, 'remote.git'),
    publishArtifacts,
    ...(gitRefOnlyArtifacts === undefined ? {} : { gitRefOnlyArtifacts }),
  };
  const config: RunnerConfiguration = {
    coordinatorUrl: 'https://coordinator.example.test',
    credentialFile: join(root, 'credential'),
    scopeId: 'scope',
    hostId: 'host',
    agentId: 'agent',
    maxConcurrent: 1,
    artifactOrigins: [origin],
    workspaces: [{ id: 'workspace', repositoryId: '20', isolation: 'isolated', root: repository }],
    profiles: [
      {
        role: 'worker',
        provider: 'codex',
        transport: 'cli',
        executable: process.execPath,
        args: [],
        allowedEnvKeys: [],
      },
    ],
  };
  const runner = new SharedRunner(config, { turnkey: options });
  runners.push(runner);
  const internal = runner as unknown as RunnerInternals;
  const workspace = runner.config.workspaces[0]!;
  const job: TestJob = {
    assignment: {
      assignmentId: 'assignment',
      kind: 'work',
      runId: 'run',
      taskId: 'task',
      attempt: 0,
      planningAttempt: 0,
      memberId: 'member',
      sessionId: 'session',
      generation: 1,
      workspaceId: workspace.id,
      processInstanceId: 'process',
      token: 'token',
      leaseRevision: 0,
      progressSequence: 0,
      leaseExpiresAt: '2027-01-01T00:00:00.000Z',
      renewBy: '2027-01-01T00:00:00.000Z',
      noProgressDeadlineAt: '2027-01-01T00:00:00.000Z',
      continuousDeadlineAt: '2027-01-01T00:00:00.000Z',
      context: 'Publish the reviewed change.',
      requiredChecks: [],
      artifacts: [],
    },
    invitation: {
      messageId: 'message',
      correlationId: 'correlation',
      scopeId: 'scope',
      runId: 'run',
      kind: 'work_available',
    },
    profile: runner.config.profiles[0]!,
    workspace,
    starting: false,
    live: false,
    waiting: false,
    fenced: false,
    done: false,
    acknowledged: true,
    renewSequence: 0,
    controller: new AbortController(),
  };
  const slot: WorktreeSlot = {
    tenantId: 'scope',
    runId: 'run',
    taskId: 'task',
    attempt: 0,
    leaseId: 'lease',
    path: repository,
    repositoryPath: repository,
    role: 'worker',
    branch: 'postbox/run/task/a0',
    baseSha,
    reviewedSha,
  };
  vi.spyOn(internal.pool, 'completeWork').mockImplementation(async (_slot, observe) => {
    const record = {
      tenantId: 'scope',
      crewRunId: 'run',
      taskId: 'task',
      attempt: 0,
      baseSha,
      reviewedSha,
      integratedSha: null,
      rescueRef: null,
      updatedAt: '2026-12-24T00:00:00.000Z',
    };
    await observe?.(record);
    return record;
  });
  vi.spyOn(internal, 'canStart').mockResolvedValue(true);
  const recordAttempt = vi.spyOn(internal, 'gitState').mockResolvedValue({
    run: null,
    previousReviewedSha: null,
    previousEvidence: null,
  });
  const realRunGit = gitGuards.runGit;
  const runGit = vi.spyOn(gitGuards, 'runGit').mockImplementation(async (cwd, args, settings) => {
    if (args[0] === 'push') {
      events.push('push');
      return { stdout: '', code: 0 };
    }
    return realRunGit(cwd, args, settings);
  });
  const resume: C3ResumeContext = {
    waitingCandidateId: 'candidate',
    originalAssignmentId: job.assignment.assignmentId,
    resumeState: 'checks_passed',
    baseSha,
    commitSha: reviewedSha,
    treeSha,
    sourceDigest: hash(canonicalCrewPayload(manifest)),
    policyDigest: hash('policy'),
    requiredChecks: ['policy-test'],
    requiredChecksDigest: hash('policy-test'),
    verificationJobIds: [hash('verification-job')],
    acceptedCheckProofs: [
      {
        checkId: 'policy-test',
        jobId: hash('verification-job'),
        generation: 1,
        evidenceRef: 'verification-proof',
        evidenceDigest: hash('verification-evidence'),
      },
    ],
  };
  function share(source: SourceManifest = manifest) {
    const manifestJson = canonicalCrewPayload(source);
    const evidenceJson = canonicalCrewPayload({
      reviewedSha,
      checks: [{ name: 'test', status: 'pass' }],
    });
    blobs.set(sourceUri, manifestJson);
    blobs.set(evidenceUri, evidenceJson);
    blobs.set(`${prefix}tracked.txt`, 'reviewed content\n');
    blobs.set(`${prefix}renamed.txt`, 'original\n');
    const sourceDigest = hash(manifestJson);
    const evidenceDigest = hash(evidenceJson);
    const artifacts: SharedArtifact[] = [
      { kind: 'source', uri: sourceUri, digest: sourceDigest, shareWithTaskIds: ['task'] },
      { kind: 'evidence', uri: evidenceUri, digest: evidenceDigest, shareWithTaskIds: ['task'] },
    ];
    return { artifacts, sourceDigest, evidenceDigest };
  }
  return {
    internal,
    job,
    slot,
    options,
    repository,
    workspace,
    baseSha,
    reviewedSha,
    manifest,
    sourceUri,
    evidenceUri,
    prefix,
    blobs,
    requested,
    events,
    publishArtifacts,
    recordAttempt,
    runGit,
    resume,
    share,
    publish: (mode: 'normal' | 'C5 resume') =>
      mode === 'normal'
        ? internal.publishTurnkeyWork(job, slot, {}, options)
        : internal.publishPreservedWorkCandidate(job, slot, resume, options),
  };
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.stop()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe.each(['normal', 'C5 resume'] as const)('%s publication', (mode) => {
  it.each([true, false, undefined])(
    'publishes pinned manifest and evidence with flag=%s',
    async (enabled) => {
      const f = await fixture(enabled);
      const result = await f.publish(mode);
      expect(result).toMatchObject({
        outcome: 'completed',
        sourceDigest: hash(canonicalCrewPayload(f.manifest)),
      });
      expect(f.publishArtifacts).toHaveBeenCalledOnce();
      const publication: Publication = f.publishArtifacts.mock.calls[0]![0];
      expect(publication.reviewedSha).toBe(f.reviewedSha);
      expect(JSON.parse(publication.manifest)).toEqual(f.manifest);
      expect(JSON.parse(publication.evidence)).toMatchObject({
        reviewedSha: f.reviewedSha,
        baseSha: f.baseSha,
        sourceDigest: hash(publication.manifest),
        ...(mode === 'C5 resume' ? { verificationJobProofs: f.resume.acceptedCheckProofs } : {}),
      });
      const files = [...publication.files].map(([path, bytes]) => ({
        path,
        bytes: bytes.toString('base64'),
      }));
      expect(JSON.parse(JSON.stringify({ files })).files).toEqual(
        enabled
          ? []
          : [{ path: 'tracked.txt', bytes: Buffer.from('reviewed content\n').toString('base64') }],
      );
      expect(f.requested).toEqual(
        enabled
          ? [f.sourceUri, f.evidenceUri]
          : [f.sourceUri, `${f.prefix}tracked.txt`, f.evidenceUri],
      );
      expect(f.events.indexOf('publish')).toBeLessThan(f.events.indexOf(`fetch:${f.sourceUri}`));
      expect(f.events.indexOf(`fetch:${f.evidenceUri}`)).toBeLessThan(f.events.indexOf('push'));
      expect(f.runGit).toHaveBeenCalledWith(
        f.repository,
        ['push', '--porcelain', 'origin', `${f.reviewedSha}:refs/heads/${f.slot.branch}`],
        { authentication: undefined },
      );
      expect(f.recordAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'record_attempt', reviewedSha: f.reviewedSha }),
      );
    },
  );

  it('still compares on-disk bytes after manifest collection when file uploads are disabled', async () => {
    const f = await fixture(true);
    const realReadFile = fs.readFile;
    let reads = 0;
    vi.spyOn(fs, 'readFile').mockImplementation(async (path, options) => {
      const bytes = await realReadFile(path, options);
      if (path === join(f.repository, 'tracked.txt') && ++reads === 2) {
        return Buffer.from('changed after collection\n');
      }
      return bytes;
    });
    await expect(f.publish(mode)).rejects.toThrow('source changed after collection');
    expect(f.publishArtifacts).not.toHaveBeenCalled();
    expect(f.events).not.toContain('push');
    expect(f.recordAttempt).not.toHaveBeenCalled();
  });
});

describe('git-ref-only artifact verification', () => {
  it.each([true, false, undefined])(
    'verifies manifest, evidence and local checkout with flag=%s',
    async (enabled) => {
      const f = await fixture(enabled);
      const shared = f.share();
      await f.internal.verifyArtifacts(
        shared.artifacts,
        shared.sourceDigest,
        f.workspace,
        ['test'],
        [{ name: 'test', status: 'pass', evidenceDigest: shared.evidenceDigest }],
        undefined,
        f.baseSha,
      );
      expect(f.requested).toEqual(
        enabled
          ? [f.sourceUri, f.evidenceUri]
          : [f.sourceUri, `${f.prefix}tracked.txt`, f.evidenceUri],
      );
    },
  );

  it.each(['source', 'evidence'] as const)(
    'rejects tampered %s bytes even with a verified workspace',
    async (kind) => {
      const f = await fixture(true);
      const shared = f.share();
      f.blobs.set(kind === 'source' ? f.sourceUri : f.evidenceUri, 'tampered');
      await expect(
        f.internal.verifyArtifacts(shared.artifacts, shared.sourceDigest, f.workspace),
      ).rejects.toThrow('artifact content digest mismatch');
      expect(f.requested).not.toContain(`${f.prefix}tracked.txt`);
    },
  );

  it('rejects local worktree digest divergence before evidence verification', async () => {
    const f = await fixture(true);
    const shared = f.share();
    await fs.writeFile(join(f.repository, 'tracked.txt'), 'local divergence\n');
    await expect(
      f.internal.verifyArtifacts(shared.artifacts, shared.sourceDigest, f.workspace),
    ).rejects.toThrow('source files differ from shared snapshot');
    expect(f.requested).toEqual([f.sourceUri]);
  });

  it.each([true, false])(
    'validates every source path and deletion digest with workspace=%s',
    async (withWorkspace) => {
      const f = await fixture(true);
      for (const [file, error] of [
        [{ path: '../outside.txt', mode: 'file', digest: hash('file') }, 'ungranted source path'],
        [{ path: '.env.secret', mode: 'deleted', digest: hash('') }, 'ungranted source path'],
        [
          { path: 'deleted.txt', mode: 'deleted', digest: hash('not empty') },
          'invalid deletion digest',
        ],
      ] as const) {
        const shared = f.share({ ...f.manifest, files: [file] });
        await expect(
          f.internal.verifyArtifacts(
            shared.artifacts,
            shared.sourceDigest,
            withWorkspace ? f.workspace : undefined,
          ),
        ).rejects.toThrow(error);
      }
      expect(f.requested).toEqual([f.sourceUri, f.sourceUri, f.sourceUri]);
    },
  );

  it('retains per-file requests without a supplied workspace and rejects missing file bytes', async () => {
    const f = await fixture(true);
    const shared = f.share();
    await f.internal.verifyArtifacts(shared.artifacts, shared.sourceDigest);
    expect(f.requested).toEqual([f.sourceUri, `${f.prefix}tracked.txt`, f.evidenceUri]);
    f.blobs.delete(`${f.prefix}tracked.txt`);
    await expect(f.internal.verifyArtifacts(shared.artifacts, shared.sourceDigest)).rejects.toThrow(
      'artifact unavailable',
    );
  });

  it.each([
    { enabled: true, withWorkspace: false },
    { enabled: false, withWorkspace: true },
    { enabled: undefined, withWorkspace: true },
  ])(
    'verifies downloaded file digests with $enabled mode and workspace=$withWorkspace',
    async ({ enabled, withWorkspace }) => {
      const f = await fixture(enabled);
      const shared = f.share();
      f.blobs.set(`${f.prefix}tracked.txt`, 'tampered artifact bytes\n');
      await expect(
        f.internal.verifyArtifacts(
          shared.artifacts,
          shared.sourceDigest,
          withWorkspace ? f.workspace : undefined,
        ),
      ).rejects.toThrow('artifact content digest mismatch');
      expect(f.requested).toEqual([f.sourceUri, `${f.prefix}tracked.txt`]);
    },
  );

  it('retains per-file requests when only legacy rename verification succeeds', async () => {
    const f = await fixture(true, true);
    const shared = f.share({
      ...f.manifest,
      files: f.manifest.files.filter((file) => file.mode !== 'deleted'),
    });
    await f.internal.verifyArtifacts(
      shared.artifacts,
      shared.sourceDigest,
      f.workspace,
      [],
      undefined,
      undefined,
      f.baseSha,
      f.reviewedSha,
    );
    expect(f.requested).toEqual([f.sourceUri, `${f.prefix}renamed.txt`, f.evidenceUri]);
  });

  it('keeps canonical manifest, pinned base and shared evidence bindings mandatory', async () => {
    const f = await fixture(true);
    const shared = f.share();
    await expect(
      f.internal.verifyArtifacts(
        shared.artifacts,
        shared.sourceDigest,
        f.workspace,
        [],
        undefined,
        undefined,
        'f'.repeat(40),
      ),
    ).rejects.toThrow('source manifest does not match the pinned base');
    await expect(
      f.internal.verifyArtifacts(
        shared.artifacts,
        shared.sourceDigest,
        f.workspace,
        ['test'],
        [{ name: 'test', status: 'pass', evidenceDigest: hash('unshared') }],
      ),
    ).rejects.toThrow('check evidence not shared');
    await expect(
      f.internal.verifyArtifacts([shared.artifacts[0]!], shared.sourceDigest, f.workspace, [
        'test',
      ]),
    ).rejects.toThrow('check artifacts required');
    const noncanonical = JSON.stringify(f.manifest, null, 2);
    f.blobs.set(f.sourceUri, noncanonical);
    await expect(
      f.internal.verifyArtifacts(
        [{ ...shared.artifacts[0]!, digest: hash(noncanonical) }],
        hash(noncanonical),
        f.workspace,
      ),
    ).rejects.toThrow('noncanonical source manifest');
  });
});
