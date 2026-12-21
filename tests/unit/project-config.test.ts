import { describe, it, expect } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../../src/config/config';
import { MemoryStore } from '../../src/store/memory';
import { CrewRolesService } from '../../src/services/crew-roles';
import { ProjectConfigService, mergeCrewConfig } from '../../src/services/project-config';
import { PostboxError } from '../../src/domain/errors';
import { DEFAULT_TENANT } from '../../src/domain/types';

/** A fresh canonical tmp repo dir (symlinks resolved, as the spawner would). */
function tmpRepo(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `postbox-cfg-${randomUUID()}-`)));
}

/** Write `.postbox/crew.yaml` into `repo` with the given raw body. */
function writeCrewFile(repo: string, body: string): void {
  mkdirSync(join(repo, '.postbox'), { recursive: true });
  writeFileSync(join(repo, '.postbox', 'crew.yaml'), body, 'utf8');
}

/** Run `fn`, expect a PostboxError, return it for code asserts. */
function caught(fn: () => unknown): PostboxError {
  try {
    fn();
  } catch (err) {
    if (err instanceof PostboxError) return err;
    throw err;
  }
  throw new Error('expected a PostboxError to be thrown');
}

function svc(env: NodeJS.ProcessEnv = {}): ProjectConfigService {
  return new ProjectConfigService(loadConfig(env));
}

function globalRoles() {
  return new CrewRolesService(new MemoryStore()).list(DEFAULT_TENANT);
}

describe('ProjectConfigService (010 FR-002/FR-006)', () => {
  it('reads a present file and patch-merges it over the global roster', () => {
    const repo = tmpRepo();
    try {
      writeCrewFile(
        repo,
        [
          'maxParallelWorkers: 6',
          'roles:',
          '  worker:',
          '    model: claude-sonnet-4-6',
          '    tags: [implementation]',
          '  security-reviewer:',
          '    kind: reviewer',
          '    description: Reviews diffs for security issues',
          '    model: claude-opus-4-8',
          '    tags: [security, review]',
        ].join('\n'),
      );
      const file = svc().read(repo);
      expect(file.maxParallelWorkers).toBe(6);

      const merged = mergeCrewConfig(globalRoles(), file);
      expect(merged.maxParallelWorkers).toBe(6);
      const worker = merged.roles.find((r) => r.key === 'worker');
      // Only the set fields are overridden; kind/label inherit the global role.
      expect(worker?.model).toBe('claude-sonnet-4-6');
      expect(worker?.kind).toBe('worker');
      expect(worker?.tags).toEqual(['implementation']);
      const custom = merged.roles.find((r) => r.key === 'security-reviewer');
      expect(custom?.kind).toBe('reviewer');
      expect(custom?.model).toBe('claude-opus-4-8');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('carries a bracketed model id, reasoning level, and provider through the merge', () => {
    const repo = tmpRepo();
    try {
      writeCrewFile(
        repo,
        [
          'roles:',
          '  worker:',
          '    provider: codex',
          '    model: gpt-6.1-terra',
          '    reasoningLevel: xhigh',
          '  reviewer:',
          '    provider: claude-code',
          '    model: claude-fable-5[1m]',
          '    reasoningLevel: high',
        ].join('\n'),
      );
      const merged = mergeCrewConfig(globalRoles(), svc().read(repo));
      const worker = merged.roles.find((r) => r.key === 'worker');
      expect(worker?.provider).toBe('codex');
      expect(worker?.model).toBe('gpt-6.1-terra');
      expect(worker?.reasoningLevel).toBe('xhigh');
      const reviewer = merged.roles.find((r) => r.key === 'reviewer');
      expect(reviewer?.provider).toBe('claude-code');
      expect(reviewer?.model).toBe('claude-fable-5[1m]');
      expect(reviewer?.reasoningLevel).toBe('high');
      // A role with no provider keeps today's behavior (bb's remembered provider).
      const planner = merged.roles.find((r) => r.key === 'planner');
      expect(planner?.provider).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("returns an empty config when the file is missing (today's global behavior)", () => {
    const repo = tmpRepo();
    try {
      expect(svc().read(repo)).toEqual({});
      const merged = mergeCrewConfig(globalRoles(), svc().read(repo));
      expect(merged.maxParallelWorkers).toBeNull();
      // Byte-identical to the global roster.
      expect(merged.roles).toEqual(globalRoles());
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('surfaces malformed YAML as a PostboxError (never an uncaught throw)', () => {
    const repo = tmpRepo();
    try {
      writeCrewFile(repo, 'roles: [this: is, : broken');
      expect(caught(() => svc().read(repo)).code).toBe('INVALID_BODY');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('rejects an invalid custom-role kind and a changed built-in kind', () => {
    const repo = tmpRepo();
    try {
      writeCrewFile(repo, 'roles:\n  helper:\n    kind: coordinator\n');
      expect(caught(() => svc().read(repo)).code).toBe('INVALID_BODY');
      writeCrewFile(repo, 'roles:\n  worker:\n    kind: reviewer\n');
      expect(caught(() => svc().read(repo)).code).toBe('FORBIDDEN');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('rejects an oversize file (size-bounded read)', () => {
    const repo = tmpRepo();
    try {
      const big = `# ${'x'.repeat(200)}\nmaxParallelWorkers: 2\n`;
      writeCrewFile(repo, big);
      const small = svc({ POSTBOX_CREW_FILE_MAX_BYTES: '32' });
      expect(caught(() => small.read(repo)).code).toBe('INVALID_BODY');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('write round-trips and creates .postbox/ when absent', () => {
    const repo = tmpRepo();
    try {
      const s = svc();
      s.write(repo, {
        maxParallelWorkers: 3,
        roles: { worker: { model: 'claude-opus-4-8', tags: ['impl'] } },
      });
      const back = s.read(repo);
      expect(back.maxParallelWorkers).toBe(3);
      expect(back.roles?.worker?.model).toBe('claude-opus-4-8');
      expect(back.roles?.worker?.tags).toEqual(['impl']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('rejects a write with an invalid token before touching disk', () => {
    const repo = tmpRepo();
    try {
      expect(
        caught(() => svc().write(repo, { roles: { worker: { model: '--danger' } } })).code,
      ).toBe('INVALID_BODY');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('confines access to an allowed root: traversal/outside paths are rejected', () => {
    const root = tmpRepo();
    try {
      const confined = new ProjectConfigService(loadConfig({}), [root], true);
      // A path inside the root is allowed...
      expect(confined.read(root)).toEqual({});
      // ...a sibling outside the root is rejected.
      const outside = tmpRepo();
      try {
        expect(caught(() => confined.read(outside)).code).toBe('FORBIDDEN');
        // A relative path and a null byte are rejected too (same spawner rules).
        expect(caught(() => confined.read('relative/path')).code).toBe('INVALID_BODY');
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a symlink that escapes an allowed root', () => {
    const root = tmpRepo();
    const outside = tmpRepo();
    try {
      // A symlink INSIDE the allowed root pointing OUT of it resolves to the real
      // (outside) path, which the allowlist then rejects (no symlink escape).
      const escape = join(root, 'escape');
      symlinkSync(outside, escape);
      const confined = new ProjectConfigService(loadConfig({}), [root], true);
      expect(caught(() => confined.read(escape)).code).toBe('FORBIDDEN');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked .postbox dir inside the repo (no symlink redirect)', () => {
    const repo = tmpRepo();
    const outside = tmpRepo();
    try {
      // Plant `.postbox` as a symlink to an outside dir; a naive join would let a
      // write escape there. lstat rejects the symlink instead of following it.
      symlinkSync(outside, join(repo, '.postbox'));
      const s = svc();
      expect(caught(() => s.read(repo)).code).toBe('FORBIDDEN');
      expect(caught(() => s.write(repo, { maxParallelWorkers: 2 })).code).toBe('FORBIDDEN');
    } finally {
      unlinkSync(join(repo, '.postbox')); // remove the symlink itself, not its target
      rmSync(repo, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked crew.yaml file inside .postbox (O_NOFOLLOW)', () => {
    const repo = tmpRepo();
    const outside = tmpRepo();
    try {
      // A real `.postbox` dir, but `crew.yaml` is a symlink to an outside file.
      mkdirSync(join(repo, '.postbox'), { recursive: true });
      const target = join(outside, 'target.yaml');
      writeFileSync(target, 'maxParallelWorkers: 9\n', 'utf8');
      symlinkSync(target, join(repo, '.postbox', 'crew.yaml'));
      const s = svc();
      expect(caught(() => s.read(repo)).code).toBe('FORBIDDEN');
      expect(caught(() => s.write(repo, { maxParallelWorkers: 2 })).code).toBe('FORBIDDEN');
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reads, validates, and preserves placement.rules requireChecks and profile pins', () => {
    const repo = tmpRepo();
    const digest = 'd'.repeat(64);
    try {
      writeCrewFile(
        repo,
        [
          'maxParallelWorkers: 3',
          'placement:',
          '  policyVersion: "policy-1"',
          '  rules:',
          '    - id: qa-smoke',
          '      match:',
          '        labels: ["ui"]',
          '        roles: ["qa"]',
          '      requireChecks: ["synthetic.qa-browser-smoke"]',
          '  checks:',
          '    synthetic.qa-browser-smoke:',
          '      profileVersion: "1.0.0"',
          `      profileDigest: "${digest}"`,
          '      requiredCapabilities: ["browser"]',
          '',
        ].join('\n'),
      );
      const s = svc();
      const loaded = s.read(repo);
      expect(loaded.placement).toEqual({
        policyVersion: 'policy-1',
        rules: [
          {
            id: 'qa-smoke',
            match: { labels: ['ui'], roles: ['qa'] },
            requireChecks: ['synthetic.qa-browser-smoke'],
          },
        ],
        checks: {
          'synthetic.qa-browser-smoke': {
            profileVersion: '1.0.0',
            profileDigest: digest,
            requiredCapabilities: ['browser'],
          },
        },
      });

      // Older settings clients omitting placement preserve the check rules and pins.
      s.write(repo, { maxParallelWorkers: 5 });
      const after = s.read(repo);
      expect(after.maxParallelWorkers).toBe(5);
      expect(after.placement).toEqual(loaded.placement);

      // Existing 056 requireCapabilities-only configs remain backward compatible.
      s.write(repo, {
        placement: {
          rules: [
            {
              id: 'legacy-ios',
              match: { labels: ['ios'], roles: ['dev'] },
              requireCapabilities: ['macos', 'xcode'],
            },
          ],
        },
      });
      expect(s.read(repo).placement).toEqual({
        rules: [
          {
            id: 'legacy-ios',
            match: { labels: ['ios'], roles: ['dev'] },
            requireCapabilities: ['macos', 'xcode'],
          },
        ],
      });

      // Symlinked crew.yaml is still rejected even with check rules.
      const outside = tmpRepo();
      try {
        unlinkSync(join(repo, '.postbox', 'crew.yaml'));
        const target = join(outside, 'target.yaml');
        writeFileSync(
          target,
          'placement:\n  rules:\n    - id: x\n      match:\n        labels: ["ui"]\n      requireChecks: ["synthetic.x"]\n',
          'utf8',
        );
        symlinkSync(target, join(repo, '.postbox', 'crew.yaml'));
        expect(caught(() => s.read(repo)).code).toBe('FORBIDDEN');
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
