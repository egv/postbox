import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { installPostboxSkills, listBundledPostboxSkills } from '../src/services/skills-installer';

const source = fileURLToPath(new URL('../skills', import.meta.url));
const skills = {
  'postbox-issue': 'issue-template.md',
  'postbox-inbox': 'inbox-workflows.md',
  'postbox-pool': 'pool-commands.md',
};

describe('portable Postbox skills (045)', () => {
  it.each(Object.entries(skills))(
    'ships %s with frontmatter and a linked reference',
    (name, reference) => {
      const entryPoint = readFileSync(join(source, name, 'SKILL.md'), 'utf8');
      const frontmatter = /^---\n([\s\S]+?)\n---\n/.exec(entryPoint)?.[1];
      expect(frontmatter).toBeDefined();
      expect(parse(frontmatter!)).toEqual({ name, description: expect.stringMatching(/\S/) });
      expect(entryPoint.slice(frontmatter!.length)).toContain(`](references/${reference})`);
      expect(readFileSync(join(source, name, 'references', reference), 'utf8').trim()).not.toBe('');
    },
  );

  it('provides the intake format and a GitHub-only path', () => {
    const template = readFileSync(
      join(source, 'postbox-issue/references/issue-template.md'),
      'utf8',
    );
    const headings = [...template.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
    expect(headings).toEqual(['Problem', 'Acceptance Criteria', 'Out of Scope', 'Relevant Areas']);
    const entryPoint = readFileSync(join(source, 'postbox-issue/SKILL.md'), 'utf8');
    expect(entryPoint).toContain('crew_preflight');
    expect(entryPoint).toContain('POST /v1/crew/runs/preflight');
    expect(entryPoint).toContain('gh issue create --label postbox');
  });

  it('documents answering the current marked GitHub question and reading delivered decisions', () => {
    const workflow = readFileSync(
      join(source, 'postbox-inbox/references/inbox-workflows.md'),
      'utf8',
    );
    expect(workflow).toContain('<!-- postbox-question:<id> -->');
    expect(workflow).toContain('gh issue comment');
    expect(workflow).toContain('Decisions & Assumptions');
  });

  it('documents controlling the local runner and distinguishing resource waits', () => {
    const commands = readFileSync(join(source, 'postbox-pool/references/pool-commands.md'), 'utf8');
    for (const action of ['join', 'up', 'status', 'pause']) {
      expect(commands).toContain(`postbox ${action}`);
    }
    expect(commands).toContain('quota_hibernating');
    expect(commands).toContain('memory_pressure');
  });
});

describe('Postbox skill installation (045)', () => {
  let fixture: string;
  let repoPath: string;

  beforeEach(() => {
    fixture = mkdtempSync(join(realpathSync(tmpdir()), 'postbox-skills-'));
    repoPath = join(fixture, 'repo');
    mkdirSync(repoPath);
  });

  afterEach(() => rmSync(fixture, { force: true, recursive: true }));

  it.each(['skills', '.claude/skills', '.agents/skills'] as const)(
    'copies all bundled files into %s and is idempotent',
    (target) => {
      expect(listBundledPostboxSkills()).toEqual(Object.keys(skills));
      const files = Object.entries(skills).flatMap(([name, reference]) => [
        `${name}/SKILL.md`,
        `${name}/references/${reference}`,
      ]);
      const relativePaths = files.map((file) => `${target}/${file}`);
      expect(installPostboxSkills({ repoPath, target })).toEqual({
        installed: relativePaths,
        unchanged: [],
      });
      for (const file of files) {
        expect(readFileSync(join(repoPath, target, file))).toEqual(
          readFileSync(join(source, file)),
        );
      }
      expect(installPostboxSkills({ repoPath, target })).toEqual({
        installed: [],
        unchanged: relativePaths,
      });
    },
  );

  it('preserves a locally edited file before installing any missing files', () => {
    const existing = join(repoPath, 'skills/postbox-pool/SKILL.md');
    mkdirSync(dirname(existing), { recursive: true });
    writeFileSync(existing, 'Local pool instructions');
    expect(() => installPostboxSkills({ repoPath })).toThrow(/postbox-pool\/SKILL\.md/);
    expect(readFileSync(existing, 'utf8')).toBe('Local pool instructions');
    expect(existsSync(join(repoPath, 'skills/postbox-issue'))).toBe(false);
  });

  it.each([
    ['.claude', '.claude/skills'],
    ['.agents/skills', '.agents/skills'],
    ['skills/postbox-pool', 'skills'],
    ['skills/postbox-pool/references', 'skills'],
  ] as const)('rejects a symlink directory at %s', (link, target) => {
    const outside = join(fixture, 'outside');
    mkdirSync(outside);
    mkdirSync(dirname(join(repoPath, link)), { recursive: true });
    symlinkSync(outside, join(repoPath, link), 'dir');
    expect(() => installPostboxSkills({ repoPath, target })).toThrow(/symlink/i);
    expect(existsSync(join(repoPath, target, 'postbox-issue'))).toBe(false);
    for (const name of ['skills', 'postbox-pool', 'SKILL.md', 'pool-commands.md']) {
      expect(existsSync(join(outside, name))).toBe(false);
    }
  });

  it.each([true, false])('rejects a symlink file when its target exists=%s', (present) => {
    const outside = join(fixture, 'outside.md');
    if (present) writeFileSync(outside, 'Outside sentinel');
    const file = join(repoPath, 'skills/postbox-pool/references/pool-commands.md');
    mkdirSync(dirname(file), { recursive: true });
    symlinkSync(outside, file, 'file');
    expect(() => installPostboxSkills({ repoPath })).toThrow(/symlink/i);
    expect(existsSync(join(repoPath, 'skills/postbox-issue'))).toBe(false);
    expect(existsSync(outside)).toBe(present);
    if (present) expect(readFileSync(outside, 'utf8')).toBe('Outside sentinel');
  });

  it('rejects a symlinked repository root', () => {
    const link = join(fixture, 'repo-link');
    symlinkSync(repoPath, link, 'dir');
    expect(() => installPostboxSkills({ repoPath: link })).toThrow(/symlink/i);
    expect(existsSync(join(repoPath, 'skills'))).toBe(false);
  });
});
