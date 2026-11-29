import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/config';
import { FakeClock } from '../src/domain/clock';
import { PostboxError } from '../src/domain/errors';
import {
  assembleCharter,
  CharterBudgetError,
  CharterSnapshots,
  compileCharter,
} from '../src/services/charter';
import type { CharterLayer } from '../src/services/charter';
import { ProjectConfigService, validateCrewFileConfig } from '../src/services/project-config';
import { buildRoleBrief } from '../src/services/role-briefs';
import { BUILTIN_ROLE_PRESETS } from '../src/services/role-presets';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';

const repos: string[] = [];

function createRepo(): string {
  const repo = mkdtempSync(resolve('.charter-test-'));
  repos.push(repo);
  return repo;
}

function writeCharter(repo: string, filename: string, body: string | Buffer): void {
  const dir = join(repo, '.postbox', 'charter');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), body);
}

afterEach(() => {
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

describe('layered charter (039)', () => {
  it('replaces a factory or stack section in place, then appends and skips in filename order', () => {
    const repo = createRepo();
    writeCharter(
      repo,
      '90-extra.md',
      '<!-- section: verification-commands (append) -->\nRun go vet ./...\n' +
        '<!-- section: strict-tdd (skip) -->\n',
    );
    writeCharter(
      repo,
      '10-checks.md',
      '---\nkey: verification-commands\nmode: replace\n---\nRun go test -count=1 ./...\n',
    );
    const bundle = compileCharter(repo, ['go']);
    expect(bundle.stackName).toBe('go');
    expect(bundle.renderedMarkdown).toContain('Go');
    expect(bundle.renderedMarkdown).toContain('Run go test -count=1 ./...\n\nRun go vet ./...');
    expect(bundle.renderedMarkdown).not.toMatch(/Strict TDD|bb-plugin-postbox|npx tsc/);
    const headings = bundle.renderedMarkdown.match(/^## .+$/gm);
    expect(headings).toEqual(
      compileCharter(createRepo(), ['go'])
        .renderedMarkdown.match(/^## .+$/gm)
        ?.filter((heading) => heading !== '## Strict TDD'),
    );
    expect(bundle.charterSha256).toBe(
      createHash('sha256').update(bundle.renderedMarkdown).digest('hex'),
    );
    expect(compileCharter(repo, ['go'])).toEqual(bundle);
  });

  it('supports an explicit title and order, and defaults comment directives to replace', () => {
    const repo = createRepo();
    writeCharter(repo, '10-first.md', '---\nkey: first\ntitle: First\norder: -5\n---\nOld');
    writeCharter(
      repo,
      '20-update.md',
      '<!-- section: first -->\nNew\n\n```md\n<!-- section: example (skip) -->\n```',
    );
    const { renderedMarkdown } = compileCharter(repo, ['typescript', 'react']);
    expect(renderedMarkdown).toMatch(/^## First\n\nNew/);
    expect(renderedMarkdown).toContain('```md\n<!-- section: example (skip) -->\n```');
    expect(renderedMarkdown).not.toContain('Old');
    expect(renderedMarkdown).toContain('React');
  });

  it('preserves meaningful Markdown indentation within a section', () => {
    const repo = createRepo();
    writeCharter(repo, '10-code.md', '<!-- section: sample -->\n\n    one()\n    two()\n\n');
    expect(compileCharter(repo).renderedMarkdown).toContain('## Sample\n\n    one()\n    two()');
  });

  it.each(['typescript', 'go', 'python', 'rust', 'react'])(
    'loads the %s stack by name',
    (stack) => {
      const repo = createRepo();
      expect(compileCharter(repo, [stack]).renderedMarkdown).not.toBe(
        compileCharter(repo).renderedMarkdown,
      );
    },
  );

  it('measures exact UTF-8 bytes and reports the three largest rendered sections', () => {
    const sections: CharterLayer[] = [
      {
        tier: 'project',
        source: 'test',
        sections: [
          { key: 'b', title: 'B', body: 'é'.repeat(5500) },
          { key: 'a', title: 'A', body: '😀'.repeat(3000) },
          { key: 'd', title: 'D', body: 'd' },
          { key: 'c', title: 'C', body: '字'.repeat(3500) },
        ],
      },
    ];
    try {
      assembleCharter(sections);
      expect.fail('oversized charter was accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(PostboxError);
      expect(error).toBeInstanceOf(CharterBudgetError);
      expect(error).toMatchObject({
        code: 'INVALID_BODY',
        reason: 'CHARTER_OVER_BUDGET',
        totalBytes: 33_531,
        maxBytes: 32_768,
        topSectionsByBytes: [
          { key: 'a', byteLength: 12_006 },
          { key: 'b', byteLength: 11_006 },
          { key: 'c', byteLength: 10_506 },
        ],
      });
    }
  });

  it('accepts the byte boundary and warns at more than 200 lines', () => {
    const charter = (body: string) =>
      assembleCharter([
        { tier: 'project', source: 'test', sections: [{ key: 'a', title: 'A', body }] },
      ]);
    expect(charter('x'.repeat(32_762)).totalBytes).toBe(32_768);
    expect(() => charter('x'.repeat(32_763))).toThrow(/CHARTER_OVER_BUDGET/);
    expect(charter(Array<string>(198).fill('a').join('\n'))).toMatchObject({
      exceededSoftLineTarget: false,
      lineCount: 200,
    });
    expect(charter(Array<string>(199).fill('a').join('\n'))).toMatchObject({
      exceededSoftLineTarget: true,
      lineCount: 201,
      targetLines: 200,
    });
  });

  it.each(['.postbox', '.postbox/charter', '.postbox/charter/00-link.md'])(
    'rejects symlinked %s',
    (path) => {
      const repo = createRepo();
      const otherRepo = createRepo();
      writeCharter(otherRepo, 'other.md', '<!-- section: linked -->\nOutside');
      const source = join(repo, path);
      mkdirSync(resolve(source, '..'), { recursive: true });
      const target = path === '.postbox' ? '.postbox' : path.replace('00-link.md', 'other.md');
      symlinkSync(join(otherRepo, target), source);
      expect(() => compileCharter(repo)).toThrow(/symlink/i);
    },
  );

  it.each([Buffer.from([0xff]), Buffer.from('text\0more'), Buffer.from('text\u0001more')])(
    'rejects non-text charter contents %j',
    (body) => {
      const repo = createRepo();
      writeCharter(repo, '10-binary.md', body);
      expect(() => compileCharter(repo)).toThrow(/UTF-8 Markdown/);
    },
  );

  it('limits a project to 32 Markdown files', () => {
    const repo = createRepo();
    for (let i = 0; i < 32; i++) writeCharter(repo, `${i}.md`, `<!-- section: s${i} -->\nTest`);
    expect(() => compileCharter(repo)).not.toThrow();
    writeCharter(repo, '32.md', '<!-- section: s32 -->\nTest');
    expect(() => compileCharter(repo)).toThrow(/32 Markdown files/);
  });

  it('pins each run in SQLite and gives its replacement member the original charter after reopening', () => {
    const repo = createRepo();
    const dbPath = join(repo, 'postbox.db');
    const clock = new FakeClock();
    const timestamp = clock.now().toISOString();
    const openDatabase = () => {
      const db = new Database(dbPath);
      const store = new SqliteStore(dbPath, () => db);
      return { db, store };
    };
    writeFileSync(join(repo, 'AGENTS.md'), 'Team instructions');
    writeCharter(repo, '10-checks.md', '<!-- section: verification-commands -->\nFirst');
    const original = compileCharter(repo);
    const first = openDatabase();
    try {
      for (const [id, tenantId] of [
        ['run-a', 'tenant-a'],
        ['run-b', 'tenant-a'],
        ['run-c', 'tenant-b'],
      ] as const) {
        first.store.insertCrewRun({
          id,
          tenantId,
          brief: 'Demo brief',
          workingContext: { repoPath: repo, isolation: 'shared' },
          config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 2, models: {} },
          state: 'planning',
          summary: null,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
      const snapshots = new CharterSnapshots(first.db, clock);
      expect(snapshots.pin('tenant-a', 'run-a', original)).toBe(original.charterSha256);
      expect(snapshots.pin('tenant-b', 'run-c', original)).toBe(original.charterSha256);
    } finally {
      first.store.close();
    }
    writeCharter(repo, '10-checks.md', '<!-- section: verification-commands -->\nSecond');
    const updated = compileCharter(repo);
    expect(original.charterSha256).not.toBe(updated.charterSha256);

    const reopened = openDatabase();
    try {
      const snapshots = new CharterSnapshots(reopened.db, clock);
      expect(snapshots.get('tenant-a', 'run-a')).toBe(original.renderedMarkdown);
      expect(snapshots.get('tenant-a', 'run-b')).toBeNull();
      expect(snapshots.get('tenant-b', 'run-a')).toBeNull();
      expect(() => snapshots.pin('tenant-b', 'run-a', updated)).toThrow(
        expect.objectContaining({ code: 'NOT_FOUND' }),
      );
      expect(() =>
        snapshots.pin('tenant-a', 'run-b', { ...updated, charterSha256: original.charterSha256 }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_BODY' }));
      expect(snapshots.get('tenant-a', 'run-b')).toBeNull();
      expect(snapshots.pin('tenant-a', 'run-a', updated)).toBe(original.charterSha256);
      expect(snapshots.pin('tenant-a', 'run-b', updated)).toBe(updated.charterSha256);

      const brief = buildRoleBrief({
        prompt: 'Custom worker for {crewRunId}',
        crewRunId: 'run-a',
        workingContextPath: repo,
        brief: 'Demo brief',
        charter: snapshots.get('tenant-a', 'run-a') ?? undefined,
      });
      expect(brief).toBe(
        `Custom worker for run-a\n\n# Project Charter\n\n${original.renderedMarkdown}`,
      );
      expect(reopened.db.prepare('SELECT count(*) FROM charter_snapshot').pluck().get()).toBe(2);
      expect(
        reopened.db
          .prepare('SELECT charter_sha256 FROM crew_run WHERE id = ?')
          .pluck()
          .get('run-a'),
      ).toBe(original.charterSha256);
      expect(
        reopened.db
          .prepare('SELECT sources_json, created_at FROM charter_snapshot WHERE sha256 = ?')
          .get(original.charterSha256),
      ).toEqual({
        sources_json: JSON.stringify(original.sources),
        created_at: timestamp,
      });
    } finally {
      reopened.store.close();
    }
    expect(readFileSync(join(repo, 'AGENTS.md'), 'utf8')).toBe('Team instructions');
  });

  it('keeps repo engineering rules out of the role protocol and gives custom prompts the charter literally', () => {
    for (const role of BUILTIN_ROLE_PRESETS) {
      expect(role.prompt).not.toMatch(/bb-plugin-postbox|npm run build|interface\{\}|time\.Sleep/);
    }
    const base = {
      prompt: 'Custom rules for {workingContextPath}.',
      crewRunId: 'run',
      workingContextPath: '/repo',
      brief: 'brief',
    };
    expect(buildRoleBrief(base)).toBe('Custom rules for /repo.');
    expect(buildRoleBrief({ ...base, charter: '## Rules\n\nKeep {brief} literal.' })).toBe(
      'Custom rules for /repo.\n\n# Project Charter\n\n## Rules\n\nKeep {brief} literal.',
    );
    expect(compileCharter(resolve('.')).renderedMarkdown).toContain('npm run typecheck');
  });
});

describe('crew.yaml charter and gate configuration', () => {
  it('round trips ordered stacks and fully configured gate options', () => {
    const repo = createRepo();
    const config = {
      stacks: ['typescript', 'react'],
      gate: {
        requireSpecSections: ['Functional Requirements', 'Success Criteria'],
        requireCleanSharedCheckout: true,
        analystRole: 'intake-analyst',
        strictIssueSections: false,
      },
    };
    const service = new ProjectConfigService(loadConfig({}));
    service.write(repo, config);
    expect(service.read(repo)).toEqual(config);
  });

  it.each([false, true])(
    'preserves stacks and gate on a legacy settings write (preserveConsultations=%s)',
    (preserveConsultations) => {
      const repo = createRepo();
      const service = new ProjectConfigService(loadConfig({}));
      const config = { stacks: ['go'], gate: { strictIssueSections: true } };
      service.write(repo, config);
      service.write(repo, { maxParallelWorkers: 2 }, preserveConsultations);
      expect(service.read(repo)).toEqual({ ...config, maxParallelWorkers: 2 });

      service.write(repo, { stacks: [], gate: {}, maxParallelWorkers: 2 }, preserveConsultations);
      expect(service.read(repo)).toEqual({ stacks: [], gate: {}, maxParallelWorkers: 2 });
    },
  );

  it('reports a non-regular crew.yaml to preflight as a typed validation error', () => {
    const repo = createRepo();
    mkdirSync(join(repo, '.postbox', 'crew.yaml'), { recursive: true });
    expect(() => new ProjectConfigService(loadConfig({})).read(repo)).toThrow(PostboxError);
  });

  it.each([
    { stacks: 'go' },
    { stacks: ['unknown'] },
    { gate: [] },
    { gate: { requireSpecSections: [' '] } },
    { gate: { strictIssueSections: 'false' } },
    { gate: { requireCleanSharedCheckout: 1 } },
    { gate: { analystRole: '--not-a-role' } },
  ])('rejects invalid charter or gate config %j', (config) => {
    expect(() => validateCrewFileConfig(config)).toThrow(PostboxError);
  });
});
