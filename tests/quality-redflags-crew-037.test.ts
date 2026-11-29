import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/config';
import { FakeClock } from '../src/domain/clock';
import type { CrewRun, Task } from '../src/domain/types';
import { buildApp } from '../src/http/app';
import { buildServices } from '../src/services/container';
import { ProjectConfigService, validateCrewFileConfig } from '../src/services/project-config';
import { FakeProjectResolver } from '../src/services/project-resolver';
import { runQualityChecks } from '../src/services/quality-runner';
import { FakeSpawner } from '../src/services/spawner';
import type { ThreadResolver } from '../src/services/thread-resolver';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';

let workspace: string;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'postbox-quality-'));
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

const advisory = {
  rule: 'coverage/changed-lines',
  file: 'src/a.ts',
  line: 3,
  summary: 'Exercise the error branch.',
};
const reportJsonPath = '.scratch/check.json';

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
}

function run(input: Partial<Parameters<typeof runQualityChecks>[0]> = {}) {
  return runQualityChecks({ workspace, runId: 'run', taskId: 'run:task', attempt: 2, ...input });
}

async function crewFixture(
  test: (fixture: ReturnType<typeof setupCrew>) => Promise<void>,
  resolver?: ThreadResolver,
) {
  const fixture = setupCrew(resolver);
  try {
    await test(fixture);
  } finally {
    await fixture.services.crew.stopReviewRecoveryLoop();
    await fixture.app.close();
    fixture.store.close();
  }
}

function setupCrew(resolver?: ThreadResolver) {
  const store = new SqliteStore(':memory:');
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
    undefined,
    resolver,
    new FakeProjectResolver(),
  );
  const app = buildApp(services);
  const owner = { tenantId: 'default', actorId: 'operator' };
  const member = (run: CrewRun, role: string) => ({
    ...owner,
    actorId: store.listCrewMembers(run.id).find((entry) => entry.role === role)!.id,
  });
  const start = async (
    options: {
      trust?: boolean;
      isolation?: 'shared' | 'worktree';
      repoPath?: string;
      tasks?: Array<{ id: string; description: string }>;
    } = {},
  ) => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/crew/runs',
      headers: { 'x-postbox-actor': owner.actorId },
      payload: {
        brief: 'Implement a correction',
        workingContext: { repoPath: options.repoPath ?? workspace, isolation: options.isolation },
        config: {
          allowRepoQualityCommands: options.trust,
          workerConcurrency: options.tasks?.length,
        },
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    const run = store.getCrewRun(owner.tenantId, response.json<{ id: string }>().id)!;
    await services.crew.submitPlan(
      member(run, 'planner'),
      run.id,
      options.tasks ?? [{ id: 'impl', description: 'Correct the implementation' }],
    );
    return { run, task: services.crew.claimTask(member(run, 'worker'), run.id)! };
  };
  const complete = (run: CrewRun, task: Task) =>
    app.inject({
      method: 'POST',
      url: `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(task.id)}/outcome`,
      headers: { 'x-postbox-actor': task.claimedBy! },
      payload: { outcome: 'completed', expectedAttempt: task.attempt },
    });
  const status = async (run: CrewRun) =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/crew/runs/${run.id}`,
        headers: { 'x-postbox-actor': owner.actorId },
      })
    ).json<{
      tasks: Array<{ id: string; qualityReport?: unknown; qualityReviewContext?: string }>;
    }>();
  return { app, complete, member, owner, services, start, status, store };
}

it.each([false, true])(
  'includes attempt advisories and respects verdict precedence (promoted=%s)',
  async (promoted) =>
    crewFixture(async ({ complete, member, services, start, status, store }) => {
      const file = 'tests/reserved.test.ts';
      mkdirSync(join(workspace, 'tests'));
      writeFileSync(join(workspace, file), 'it.skip("existing", test);\n// @ts-ignore\n');
      writeFileSync(join(workspace, 'tests/unrelated.test.ts'), 'it.only("unrelated", test);\n');
      const { run, task } = await start();
      services.reservations.reserve(member(run, 'worker'), file, run.id);
      const outcome = await complete(run, task);
      expect(outcome.statusCode, outcome.body).toBe(200);
      const report = (await status(run)).tasks[0];
      expect(report).toMatchObject({
        qualityReport: {
          taskId: task.id,
          attempt: task.attempt,
          advisories: [
            expect.objectContaining({ rule: 'tamper/skipped-test', file, line: 1 }),
            expect.objectContaining({ rule: 'tamper/suppression-comment', file, line: 2 }),
          ],
        },
        qualityReviewContext: expect.stringContaining('RED FLAG'),
      });
      expect(
        store.getCrewRecord(run.tenantId, run.id, 'quality_report', `${task.id}:${task.attempt}`),
      ).toBeDefined();
      await services.crew.submitReview(
        member(run, 'reviewer'),
        run.id,
        task.id,
        promoted ? 'NEEDS_WORK' : 'SHIP',
        'Reviewed the changes',
        task.attempt,
        undefined,
        undefined,
        promoted
          ? [{ severity: 'P2', file, line: 1, summary: 'Existing test must run' }]
          : undefined,
      );
      const findings = store.listReviewsForTask(task.id)[0]!.findings;
      expect(findings).toHaveLength(2);
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            severity: 'P3',
            origin: 'engine_quality',
            title: expect.stringMatching(/^RED FLAG /),
            line: 2,
          }),
          promoted
            ? expect.objectContaining({ severity: 'P2', line: 1 })
            : expect.objectContaining({ severity: 'P3', origin: 'engine_quality', line: 1 }),
        ]),
      );
    }),
);

it('pins the repository command and requires independent operator approval', async () =>
  crewFixture(async ({ app, complete, member, owner, services, start, status }) => {
    const qualityCheck = {
      command: [
        process.execPath,
        '-e',
        'require("node:fs").writeFileSync("ran", "yes"); process.exit(1)',
      ],
      allowRepoQualityCommands: true,
    };
    new ProjectConfigService(loadConfig({})).write(workspace, {
      qualityCheck,
      allowRepoQualityCommands: true,
    });
    const untrusted = await start();
    expect(untrusted.run.config.qualityCheck).toMatchObject({ command: qualityCheck.command });
    expect((await complete(untrusted.run, untrusted.task)).statusCode).toBe(200);
    expect(existsSync(join(workspace, 'ran'))).toBe(false);
    services.crew.cancel(owner, untrusted.run.id);
    const trusted = await start({ trust: true });
    expect(trusted.run.config.allowRepoQualityCommands).toBe(true);
    for (const config of [
      { qualityCheck: { command: [process.execPath, '-e', 'process.exit(1)'] } },
      { allowRepoQualityCommands: false },
    ]) {
      const forbidden = await app.inject({
        method: 'POST',
        url: '/v1/crew/runs',
        headers: { 'x-postbox-actor': member(trusted.run, 'worker').actorId },
        payload: {
          brief: 'Start with different quality settings',
          workingContext: { repoPath: workspace },
          config,
        },
      });
      expect(forbidden.statusCode, forbidden.body).toBe(403);
    }
    expect((await complete(trusted.run, trusted.task)).statusCode).toBe(200);
    expect(existsSync(join(workspace, 'ran'))).toBe(true);
    expect((await status(trusted.run)).tasks[0]).toMatchObject({
      qualityReport: {
        scannerStatus: 'runner_failed',
        advisories: [expect.objectContaining({ rule: 'quality/runner-failed' })],
      },
    });
    services.crew.cancel(owner, trusted.run.id);
    rmSync(join(workspace, 'ran'));

    const next = await start();
    expect(next.run.config.allowRepoQualityCommands).toBe(true);
    expect((await complete(next.run, next.task)).statusCode).toBe(200);
    expect(existsSync(join(workspace, 'ran'))).toBe(true);
    services.crew.cancel(owner, next.run.id);
    rmSync(join(workspace, 'ran'));

    const unrelated = join(workspace, 'unrelated');
    mkdirSync(unrelated);
    new ProjectConfigService(loadConfig({})).write(unrelated, {
      qualityCheck,
      allowRepoQualityCommands: true,
    });
    const other = await start({ repoPath: unrelated });
    expect((await complete(other.run, other.task)).statusCode).toBe(200);
    expect(existsSync(join(unrelated, 'ran'))).toBe(false);
    services.crew.cancel(owner, other.run.id);

    const existingRun = await start();
    expect(existingRun.run.config.allowRepoQualityCommands).toBe(true);
    const revoked = await start({ trust: false });
    const afterRevocation = await start();
    for (const { run, task } of [existingRun, revoked, afterRevocation]) {
      expect((await complete(run, task)).statusCode).toBe(200);
      expect(existsSync(join(workspace, 'ran'))).toBe(false);
    }
  }));

it('retains distinct quality rules at one location and drops exact duplicates', async () =>
  crewFixture(async ({ complete, member, services, start, status, store }) => {
    const second = { ...advisory, rule: 'complexity/branch-count', summary: 'Reduce nesting.' };
    const noTests = {
      ...advisory,
      rule: 'tamper/no-tests-touched',
      summary: 'Add a regression test.',
    };
    const report = JSON.stringify({ advisories: [advisory, advisory, second, noTests] });
    new ProjectConfigService(loadConfig({})).write(workspace, {
      qualityCheck: {
        command: [
          process.execPath,
          '-e',
          `require('node:fs').writeFileSync('report.json', ${JSON.stringify(report)})`,
        ],
        reportJsonPath: 'report.json',
      },
    });
    const { run, task } = await start({ trust: true });
    expect((await complete(run, task)).statusCode).toBe(200);
    const context = (await status(run)).tasks[0]!.qualityReviewContext;
    for (const item of [advisory, second, noTests]) {
      expect(context).toContain(item.rule);
      expect(context?.split(item.summary)).toHaveLength(2);
    }
    expect(context).not.toMatch(/^-.*RED FLAG/m);
    await services.crew.submitReview(
      member(run, 'reviewer'),
      run.id,
      task.id,
      'SHIP',
      'Reviewed the advisories',
    );
    const findings = store.listReviewsForTask(task.id)[0]!.findings!;
    expect(findings.map(({ title }) => title)).toEqual([
      advisory.summary,
      second.summary,
      noTests.summary,
    ]);
    expect(new Set(findings.map(({ id }) => id)).size).toBe(3);
  }));

it('keeps other workers’ changes out of a reservation-free shared task', async () => {
  git('init', '-q');
  git('config', 'user.email', 'quality@example.test');
  git('config', 'user.name', 'Quality Fixture');
  const file = 'tests/sample.test.ts';
  mkdirSync(join(workspace, 'tests'));
  writeFileSync(join(workspace, file), 'it("works", test);\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  await crewFixture(async ({ complete, owner, services, start, status, store }) => {
    const { task: readOnly, run } = await start({
      tasks: [
        { id: 'a-read', description: 'Inspect the design' },
        { id: 'b-edit', description: 'Edit a test' },
      ],
    });
    const editor = store
      .listCrewMembers(run.id)
      .find((entry) => entry.role === 'worker' && entry.id !== readOnly.claimedBy)!;
    const caller = { ...owner, actorId: editor.id };
    const editing = services.crew.claimTask(caller, run.id)!;
    services.reservations.reserve(caller, file, run.id);
    writeFileSync(join(workspace, file), 'it.only("works", test);\n');
    expect((await complete(run, readOnly)).statusCode).toBe(200);
    expect((await status(run)).tasks.find(({ id }) => id === readOnly.id)).toMatchObject({
      qualityReport: { advisories: [] },
    });
    expect((await complete(run, editing)).statusCode).toBe(200);
    expect((await status(run)).tasks.find(({ id }) => id === editing.id)).toMatchObject({
      qualityReport: {
        advisories: [expect.objectContaining({ file, rule: 'tamper/skipped-test' })],
      },
    });
  });
});

it('scans the claimed worker’s resolved git worktree', async () => {
  git('init', '-q');
  git('config', 'user.email', 'quality@example.test');
  git('config', 'user.name', 'Quality Fixture');
  mkdirSync(join(workspace, 'tests'));
  writeFileSync(join(workspace, 'tests/sample.test.ts'), 'it("works", test);\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const linked = join(workspace, 'linked');
  git('worktree', 'add', '--detach', linked);
  writeFileSync(join(linked, 'tests/sample.test.ts'), 'it.only("works", test);\n');
  let workerThread: string | null;
  const resolvedThreads: string[] = [];
  const resolver: ThreadResolver = {
    async resolve(threadId) {
      resolvedThreads.push(threadId);
      return { repoPath: linked };
    },
  };
  await crewFixture(async ({ start, complete, status, member, store }) => {
    const { task, run } = await start({ isolation: 'worktree' });
    const worker = store.getCrewMember(run.tenantId, member(run, 'worker').actorId)!;
    workerThread = worker.bbThreadId;
    expect((await complete(run, task)).statusCode).toBe(200);
    expect(resolvedThreads).toEqual([workerThread]);
    expect((await status(run)).tasks[0]).toMatchObject({
      qualityReport: {
        advisories: [
          expect.objectContaining({ file: 'tests/sample.test.ts', rule: 'tamper/skipped-test' }),
        ],
      },
    });
  }, resolver);
});

describe('037 project quality configuration', () => {
  it('normalizes argv and seconds, and preserves the quality configuration in settings writes', () => {
    const qualityCheck = {
      command: ['node', 'test-quality.js'],
      reportJsonPath,
      timeoutMs: 30_000,
    };
    expect(
      validateCrewFileConfig({
        qualityCheck: { argv: qualityCheck.command, reportJsonPath, timeoutSeconds: 30 },
        allowRepoQualityCommands: true,
      }),
    ).toEqual({ qualityCheck, allowRepoQualityCommands: true });
    const config = new ProjectConfigService(loadConfig({}));
    config.write(workspace, { qualityCheck, allowRepoQualityCommands: true });
    config.write(workspace, { maxParallelWorkers: 1 }, true);
    expect(config.read(workspace)).toEqual({
      maxParallelWorkers: 1,
      qualityCheck,
      allowRepoQualityCommands: true,
    });
  });

  it.each([
    { command: [] },
    { command: 'node check.js' },
    { command: ['node', ' '] },
    { command: ['node', 'a\u0000b'] },
    { command: ['node'], timeoutSeconds: 301 },
    { command: ['node'], timeoutMs: 0 },
    { command: ['node'], reportJsonPath: '../check.json' },
    { command: ['node'], reportJsonPath: '/tmp/check.json' },
    { command: ['node'], reportJsonPath: 'C:\\check.json' },
    { command: ['node'], allowRepoQualityCommands: 'yes' },
  ])('rejects invalid quality config %j', (qualityCheck) => {
    expect(() => validateCrewFileConfig({ qualityCheck })).toThrow(
      expect.objectContaining({ code: 'INVALID_BODY' }),
    );
  });
});

describe('037 quality checks', () => {
  it('scans committed attempt changes and new worktree files against the attempt base', async () => {
    git('init', '-q');
    git('config', 'user.email', 'quality@example.test');
    git('config', 'user.name', 'Quality Fixture');
    mkdirSync(join(workspace, 'tests'));
    writeFileSync(join(workspace, 'tests/example.test.ts'), 'it("works", test);\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    writeFileSync(join(workspace, 'tests/example.test.ts'), 'it.skip("works", test);\n');
    git('commit', '-qam', 'attempt');
    mkdirSync(join(workspace, 'src'));
    writeFileSync(join(workspace, 'src/example.ts'), '// @ts-ignore\nexport const a = 3;\n');
    const report = await run({ baseSha });
    expect(report).toMatchObject({
      runId: 'run',
      taskId: 'run:task',
      attempt: 2,
      scannerStatus: 'ok',
    });
    expect(report.advisories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: 'tamper/skipped-test',
          file: 'tests/example.test.ts',
          line: 1,
          summary: expect.stringMatching(/^RED FLAG /),
          redFlag: true,
          severity: 'P3',
        }),
        expect.objectContaining({
          rule: 'tamper/suppression-comment',
          file: 'src/example.ts',
          line: 1,
        }),
      ]),
    );
    expect(report.redFlags.map((flag) => flag.code)).toContain('SKIPPED_OR_FOCUSED_TEST');

    writeFileSync(join(workspace, 'tests/example.test.ts'), 'it.only("works", test);\n');
    const missingBase = await run({ baseSha: 'a'.repeat(40) });
    expect(missingBase.advisories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: 'tamper/skipped-test', file: 'tests/example.test.ts' }),
      ]),
    );
  });

  it('scans reserved files only when there is no git diff and ignores symlinked paths', async () => {
    mkdirSync(join(workspace, 'tests'));
    for (const name of ['reserved', 'unrelated']) {
      writeFileSync(join(workspace, `tests/${name}.test.ts`), 'it.skip("works", test);\n');
    }
    symlinkSync('unrelated.test.ts', join(workspace, 'tests/symlink.test.ts'));
    const report = await run({
      reservedPaths: [
        join(workspace, 'tests/reserved.test.ts'),
        'tests/symlink.test.ts',
        '../outside',
      ],
    });
    expect(report.advisories.map((entry) => entry.file)).toEqual(['tests/reserved.test.ts']);
  });

  it('requires independent trust even when the repo command configuration opts itself in', async () => {
    const command = [process.execPath, '-e', 'require("node:fs").writeFileSync("ran", "yes")'];
    for (const allowRepoQualityCommands of [undefined, false]) {
      const report = await run({
        allowRepoQualityCommands,
        qualityCheck: { command, allowRepoQualityCommands: true },
      });
      expect(report.scannerStatus).toBe('ok');
    }
    expect(existsSync(join(workspace, 'ran'))).toBe(false);
  });

  it('removes stale reports, passes argv literally, and merges fresh P3 output with a trusted command', async () => {
    mkdirSync(join(workspace, '.scratch'));
    writeFileSync(join(workspace, reportJsonPath), 'stale report');
    const script = `
      const fs = require('node:fs');
      if (fs.existsSync(process.argv[1])) process.exit(1);
      if (process.argv[2] !== 'literal; text') process.exit(2);
      fs.writeFileSync(process.argv[1], ${JSON.stringify(JSON.stringify({ advisories: [advisory] }))});
    `;
    const report = await run({
      allowRepoQualityCommands: true,
      qualityCheck: {
        command: [process.execPath, '-e', script, reportJsonPath, 'literal; text'],
        reportJsonPath,
      },
    });
    expect(report.scannerStatus).toBe('ok');
    expect(report.advisories).toEqual([{ ...advisory, severity: 'P3', redFlag: false }]);
    expect(report.redFlags[0]).toMatchObject({
      code: 'CUSTOM_QUALITY_CHECK_WARNING',
      filePath: advisory.file,
    });
  });

  it('records nonzero exits and timeouts without reusing stale JSON', async () => {
    mkdirSync(join(workspace, '.scratch'));
    for (const script of ['process.exit(4)', 'setInterval(() => {}, 1000)']) {
      writeFileSync(join(workspace, reportJsonPath), JSON.stringify({ advisories: [advisory] }));
      const report = await run({
        allowRepoQualityCommands: true,
        qualityCheck: { command: [process.execPath, '-e', script], reportJsonPath, timeoutMs: 150 },
      });
      expect(report.scannerStatus).toBe('runner_failed');
      expect(report.advisories).toEqual([
        expect.objectContaining({ rule: 'quality/runner-failed', severity: 'P3' }),
      ]);
      expect(existsSync(join(workspace, reportJsonPath))).toBe(false);
    }
  });

  it('stops a timed-out wrapper’s checker before releasing the next report attempt', async () => {
    mkdirSync(join(workspace, '.scratch'));
    const lateReport = JSON.stringify({ advisories: [{ ...advisory, summary: 'Old attempt' }] });
    const freshReport = JSON.stringify({ advisories: [advisory] });
    const checker = `
      const fs = require('node:fs');
      fs.writeFileSync('checker-ready', '');
      const poll = setInterval(() => {
        if (!fs.existsSync('second-started')) return;
        fs.writeFileSync(process.argv[1], process.argv[2]);
        clearInterval(poll);
      }, 10);
      setTimeout(() => clearInterval(poll), 4_000).unref();
    `;
    const wrapper = `
      require('node:child_process').spawn(process.execPath, process.argv.slice(1), { stdio: 'ignore' });
    `;
    const first = run({
      allowRepoQualityCommands: true,
      qualityCheck: {
        command: [process.execPath, '-e', wrapper, '--', '-e', checker, reportJsonPath, lateReport],
        reportJsonPath,
        timeoutMs: 1200,
      },
    });
    await expect.poll(() => existsSync(join(workspace, 'checker-ready'))).toBe(true);

    const nextChecker = `
      const fs = require('node:fs');
      fs.writeFileSync('second-started', '');
      setTimeout(() => {
        if (!fs.existsSync(process.argv[1])) fs.writeFileSync(process.argv[1], process.argv[2]);
      }, 350);
    `;
    const second = run({
      attempt: 3,
      allowRepoQualityCommands: true,
      qualityCheck: {
        command: [process.execPath, '-e', nextChecker, reportJsonPath, freshReport],
        reportJsonPath,
      },
    });
    const [timedOut, current] = await Promise.all([first, second]);
    expect(timedOut.scannerStatus).toBe('runner_failed');
    expect(current.advisories).toEqual([{ ...advisory, severity: 'P3', redFlag: false }]);
  });

  it('rejects a report symlink, symlinked ancestor, and oversized runner output', async () => {
    const target = join(workspace, 'outside-report.json');
    writeFileSync(target, 'untouched');
    symlinkSync(target, join(workspace, 'existing-link.json'));
    mkdirSync(join(workspace, 'real-dir'));
    symlinkSync('real-dir', join(workspace, 'linked-dir'));
    for (const [file, script] of [
      ['existing-link.json', 'require("node:fs").writeFileSync("should-not-run", "yes")'],
      ['linked-dir/report.json', 'require("node:fs").writeFileSync("should-not-run", "yes")'],
      ['new-link.json', 'require("node:fs").symlinkSync("outside-report.json", "new-link.json")'],
      ['large.json', 'require("node:fs").writeFileSync("large.json", Buffer.alloc(1048577))'],
    ] as const) {
      const report = await run({
        allowRepoQualityCommands: true,
        qualityCheck: { command: [process.execPath, '-e', script], reportJsonPath: file },
      });
      expect(report.advisories).toEqual([
        expect.objectContaining({ rule: 'quality/runner-failed' }),
      ]);
    }
    expect(existsSync(join(workspace, 'should-not-run'))).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe('untouched');
  });
});
