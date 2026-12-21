import { describe, expect, it } from 'vitest';
import { Writable } from 'node:stream';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../../src/config/config';
import { runPostbox } from '../../src/cli/postbox';
import {
  formatCommand,
  renderLaunchdPlist,
  renderSystemdUnit,
  runnerServiceCommands,
  runnerServiceFileName,
  runnerServiceName,
  sanitizeCoordinatorUrl,
  sanitizeScopeSlug,
  type RunnerServiceIo,
  type RunnerServiceTarget,
  type ServiceExecutor,
} from '../../src/cli/runner-service';
import { PostboxError } from '../../src/domain/errors';
import {
  CAPABILITY_TAG_PATTERN,
  MAX_CAPABILITY_TAGS,
  MAX_CAPABILITY_TAG_LENGTH,
  MAX_GLOB_PATTERN_LENGTH,
  MAX_CHECK_ID_LENGTH,
  MAX_CHECK_PINS,
  MAX_PLACEMENT_RULES,
  MAX_REQUIRED_CHECKS,
  PLACEMENT_ROLES,
  VERIFICATION_STAGES,
  deriveEffectiveVerificationPolicy,
  evaluateCapabilityStarvation,
  evaluatePlacementCapabilities,
  evaluatePlacementChecks,
  evaluateStageRequiredChecks,
  extractPathsFromText,
  formatCapabilityStarvationDetail,
  isValidCapabilityTag,
  isValidCheckId,
  matchGlob,
  mergeRequiredCapabilities,
  mergeRequiredChecks,
  normalizeRepoPath,
  validatePlacementConfig,
  type PlacementRule,
} from '../../src/domain/placement-rules';
import { ProjectConfigService, validateCrewFileConfig } from '../../src/services/project-config';
import { renderCapabilityStarvationNotice } from '../../src/services/shared-github';

/** Run `fn`, expect a typed PostboxError, return it for code/message asserts. */
function caught(fn: () => unknown): PostboxError {
  try {
    fn();
  } catch (error) {
    if (error instanceof PostboxError) return error;
    throw error;
  }
  throw new Error('expected a PostboxError to be thrown');
}

/** A rejected rule must name the offending rule and its index, with the given reason. */
function expectInvalid(value: unknown, reference: string, reason: string | RegExp): void {
  const error = caught(() => validatePlacementConfig(value));
  expect(error.code).toBe('INVALID_BODY');
  expect(error.message).toContain(`${reference}: `);
  const detail = error.message.slice(reference.length + 2);
  if (typeof reason === 'string') expect(detail).toBe(reason);
  else expect(detail).toMatch(reason);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected a JSON object');
  return value as Record<string, unknown>;
}

/** A fresh canonical tmp dir (symlinks resolved, mode 0700), as the CLI requires. */
function tmpDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `postbox-056-${prefix}-`)));
}

function writePrivateJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
}

/** In-memory CLI streams plus a recording executor standing in for systemctl/launchctl. */
function cliIo() {
  let stdout = '';
  let stderr = '';
  const execCalls: string[][] = [];
  const sink = (keep: (text: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        keep(chunk.toString());
        callback();
      },
    });
  const exec: ServiceExecutor = async (command, args) => {
    execCalls.push([command, ...args]);
    return { stdout: '', stderr: '' };
  };
  const io: RunnerServiceIo = {
    stdout: sink((text) => (stdout += text)),
    stderr: sink((text) => (stderr += text)),
    exec,
  };
  return {
    io,
    stdout: () => stdout,
    stderr: () => stderr,
    execCalls,
    /** Forget captured output, keeping the executor log, so each step parses its own output. */
    reset: () => {
      stdout = '';
      stderr = '';
    },
  };
}

const iosRule: PlacementRule = {
  id: 'ios-xcode',
  match: {
    labels: ['ios', 'swift'],
    paths: ['ios/**', '**/*.xcodeproj/**', '**/*.xcworkspace/**'],
    roles: ['dev', 'qa'],
  },
  requireCapabilities: ['macos', 'xcode'],
};
const gpuRule: PlacementRule = {
  id: 'gpu-eval',
  match: { labels: ['gpu'] },
  requireCapabilities: ['linux', 'cuda'],
};
const specRules: readonly PlacementRule[] = [iosRule, gpuRule];
/** launchd domain suffix; the test host always has a uid. */
const uid = process.getuid?.() ?? 0;

describe('056 FR-001 validatePlacementConfig', () => {
  it('accepts the spec examples, preserving rule order, criteria and role gates', () => {
    expect(validatePlacementConfig({ rules: [iosRule, gpuRule] })).toEqual({
      rules: [iosRule, gpuRule],
    });
    expect(
      validatePlacementConfig({
        rules: [
          {
            id: 'docs-only',
            match: { paths: ['docs/**'] },
            requireCapabilities: ['linux'],
          },
          {
            id: 'label-only',
            match: { labels: ['needs-design'], roles: ['pm'] },
            requireCapabilities: ['figma'],
          },
        ],
      }),
    ).toEqual({
      rules: [
        { id: 'docs-only', match: { paths: ['docs/**'] }, requireCapabilities: ['linux'] },
        {
          id: 'label-only',
          match: { labels: ['needs-design'], roles: ['pm'] },
          requireCapabilities: ['figma'],
        },
      ],
    });
  });

  it('deduplicates tags, labels and patterns while keeping first-seen order', () => {
    expect(
      validatePlacementConfig({
        rules: [
          {
            id: 'ios',
            match: { labels: ['ios', ' IOS ', 'ios'], paths: ['ios/**', 'ios/**'] },
            requireCapabilities: ['xcode', 'macos', 'xcode'],
          },
        ],
      }),
    ).toEqual({
      rules: [
        {
          id: 'ios',
          match: { labels: ['ios', 'IOS'], paths: ['ios/**'] },
          requireCapabilities: ['xcode', 'macos'],
        },
      ],
    });
  });

  it('enforces the published limits', () => {
    expect(MAX_PLACEMENT_RULES).toBe(16);
    expect(MAX_CAPABILITY_TAGS).toBe(31);
    expect(MAX_CAPABILITY_TAG_LENGTH).toBe(64);
    expect(MAX_GLOB_PATTERN_LENGTH).toBe(256);
    expect(PLACEMENT_ROLES).toEqual(['pm', 'dev', 'reviewer', 'qa']);
    expect(CAPABILITY_TAG_PATTERN.source).toBe('^[A-Za-z0-9._:/-]+$');
  });

  it('rejects a malformed top level', () => {
    expect(caught(() => validatePlacementConfig([])).message).toBe(
      'placement must be a mapping with a rules array',
    );
    expectInvalid({ rules: [], extra: true }, 'placement', 'unknown field extra');
    expect(caught(() => validatePlacementConfig({ rules: 'ios' })).message).toBe(
      'placement.rules must be an array',
    );
  });

  it('rejects more than 16 rules, naming the first over-limit rule', () => {
    const rule = (index: number): PlacementRule => ({
      id: `rule-${index}`,
      match: { labels: [`label-${index}`] },
      requireCapabilities: ['linux'],
    });
    expect(
      validatePlacementConfig({ rules: Array.from({ length: 16 }, (_, i) => rule(i)) }).rules,
    ).toHaveLength(16);
    const over = Array.from({ length: 17 }, (_, i) => rule(i));
    expectInvalid({ rules: over }, 'placement.rules[16] (rule-16)', 'exceeds the 16-rule limit');
    // Without a well-formed id only the index is named.
    expectInvalid(
      { rules: [...over.slice(0, 16), { id: '', match: {}, requireCapabilities: [] }] },
      'placement.rules[16]',
      'exceeds the 16-rule limit',
    );
  });

  it('rejects an empty match (no labels and no paths)', () => {
    expectInvalid(
      { rules: [{ id: 'empty-rule', match: {}, requireCapabilities: ['linux'] }] },
      'placement.rules[0] (empty-rule)',
      'match requires at least one labels or paths criterion',
    );
    expectInvalid(
      {
        rules: [
          { id: 'empty-rule', match: { labels: [], paths: [] }, requireCapabilities: ['linux'] },
        ],
      },
      'placement.rules[0] (empty-rule)',
      'match requires at least one labels or paths criterion',
    );
    // A role gate alone is not a criterion.
    expectInvalid(
      { rules: [{ id: 'roles-only', match: { roles: ['dev'] }, requireCapabilities: ['linux'] }] },
      'placement.rules[0] (roles-only)',
      'match requires at least one labels or paths criterion',
    );
    expectInvalid(
      { rules: [{ id: 'no-match', requireCapabilities: ['linux'] }] },
      'placement.rules[0] (no-match)',
      'match must be a mapping',
    );
  });

  it('rejects empty or missing requireCapabilities', () => {
    expectInvalid(
      { rules: [{ id: 'thin', match: { labels: ['ios'] }, requireCapabilities: [] }] },
      'placement.rules[0] (thin)',
      'requireCapabilities must be a non-empty array',
    );
    expectInvalid(
      { rules: [{ id: 'thin', match: { labels: ['ios'] } }] },
      'placement.rules[0] (thin)',
      'requireCapabilities must be a non-empty array',
    );
    expectInvalid(
      {
        rules: [
          {
            id: 'wide',
            match: { labels: ['ios'] },
            requireCapabilities: Array.from({ length: 32 }, (_, i) => `tag-${i}`),
          },
        ],
      },
      'placement.rules[0] (wide)',
      'requireCapabilities exceeds the 31-tag limit',
    );
  });

  it('rejects invalid capability tags, naming the tag position', () => {
    expectInvalid(
      { rules: [{ id: 'bad-tag', match: { labels: ['ios'] }, requireCapabilities: ['mac os'] }] },
      'placement.rules[0] (bad-tag)',
      'requireCapabilities[0] is not a valid capability tag',
    );
    for (const tag of ['', 'mac os', 'ios/xcode ', 'a,b', 'x'.repeat(65), 42, null, 'tab\there']) {
      expect(
        caught(() =>
          validatePlacementConfig({
            rules: [{ id: 'bad-tag', match: { labels: ['ios'] }, requireCapabilities: [tag] }],
          }),
        ).message,
      ).toContain(
        'placement.rules[0] (bad-tag): requireCapabilities[0] is not a valid capability tag',
      );
    }
    // A 64-character tag of allowed characters is the longest valid tag.
    const longest = 'a'.repeat(64);
    expect(isValidCapabilityTag(longest)).toBe(true);
    expect(
      validatePlacementConfig({
        rules: [{ id: 'edge', match: { labels: ['ios'] }, requireCapabilities: [longest] }],
      }).rules[0]?.requireCapabilities,
    ).toEqual([longest]);
    expect(isValidCapabilityTag('a'.repeat(65))).toBe(false);
    expect(isValidCapabilityTag('mac-os_xcode.15:/v2')).toBe(true);
  });

  it('rejects the reserved qa tag case-insensitively', () => {
    expectInvalid(
      {
        rules: [
          { id: 'reserved', match: { labels: ['ios'] }, requireCapabilities: ['macos', 'qa'] },
        ],
      },
      'placement.rules[0] (reserved)',
      'requireCapabilities[1] "qa" is reserved for role grants',
    );
    expectInvalid(
      { rules: [{ id: 'reserved', match: { labels: ['ios'] }, requireCapabilities: ['QA'] }] },
      'placement.rules[0] (reserved)',
      'requireCapabilities[0] "QA" is reserved for role grants',
    );
    expect(isValidCapabilityTag('qa')).toBe(false);
    expect(isValidCapabilityTag('Qa')).toBe(false);
    expect(isValidCapabilityTag('qaa')).toBe(true);
  });

  it('rejects duplicate or missing rule ids', () => {
    expectInvalid(
      {
        rules: [
          { id: 'dup', match: { labels: ['a'] }, requireCapabilities: ['linux'] },
          { id: 'dup', match: { labels: ['b'] }, requireCapabilities: ['macos'] },
        ],
      },
      'placement.rules[1] (dup)',
      'duplicate rule id',
    );
    expectInvalid(
      { rules: [{ match: { labels: ['a'] }, requireCapabilities: ['linux'] }] },
      'placement.rules[0]',
      'id must be a non-empty string of at most 128 characters',
    );
    expectInvalid(
      { rules: [{ id: '   ', match: { labels: ['a'] }, requireCapabilities: ['linux'] }] },
      'placement.rules[0]',
      'id must be a non-empty string of at most 128 characters',
    );
    expectInvalid({ rules: ['not-a-rule'] }, 'placement.rules[0]', 'rule must be a mapping');
  });

  it('rejects invalid roles, labels, patterns and unknown fields', () => {
    const base = { id: 'shape', requireCapabilities: ['linux'] };
    expectInvalid(
      { rules: [{ ...base, match: { labels: ['ios'], roles: ['dev', 'admin'] } }] },
      'placement.rules[0] (shape)',
      'match.roles must only contain pm, dev, reviewer, qa (got admin)',
    );
    expectInvalid(
      { rules: [{ ...base, match: { labels: ['ios'], roles: [] } }] },
      'placement.rules[0] (shape)',
      'match.roles must be a non-empty array when provided',
    );
    expectInvalid(
      { rules: [{ ...base, match: { labels: ['ios', ''] } }] },
      'placement.rules[0] (shape)',
      'match.labels must contain non-empty label strings',
    );
    expectInvalid(
      { rules: [{ ...base, match: { labels: 'ios' } }] },
      'placement.rules[0] (shape)',
      'match.labels must be an array',
    );
    for (const pattern of ['', '   ', 'a'.repeat(257), 'ios/\u0000app']) {
      expectInvalid(
        { rules: [{ ...base, match: { paths: [pattern] } }] },
        'placement.rules[0] (shape)',
        'match.paths must contain non-empty glob patterns of at most 256 characters',
      );
    }
    expectInvalid(
      { rules: [{ ...base, match: { paths: 'ios/**' } }] },
      'placement.rules[0] (shape)',
      'match.paths must be an array of glob patterns',
    );
    // A typo such as `role:` must never silently widen a rule to every role.
    expectInvalid(
      { rules: [{ ...base, match: { labels: ['ios'], role: ['dev'] } }] },
      'placement.rules[0] (shape)',
      'unknown field in match: role',
    );
    expectInvalid(
      { rules: [{ ...base, match: { labels: ['ios'] }, role: ['dev'] }] },
      'placement.rules[0] (shape)',
      'unknown field in rule: role',
    );
    expectInvalid(
      { rules: [{ ...base, match: 'ios' }] },
      'placement.rules[0] (shape)',
      'match must be a mapping',
    );
  });

  it('honours a custom field path in messages', () => {
    expect(
      caught(() =>
        validatePlacementConfig(
          { rules: [{ id: 'x', match: {}, requireCapabilities: [] }] },
          'crew.placement',
        ),
      ).message,
    ).toMatch(/^crew\.placement\.rules\[0\] \(x\): /);
  });
});

describe('056 FR-001 normalizeRepoPath and matchGlob', () => {
  it('normalizes to repo-relative POSIX form', () => {
    expect(normalizeRepoPath('  ./ios//App/./Auth.swift ')).toBe('ios/App/Auth.swift');
    expect(normalizeRepoPath('/ios/App/Auth.swift')).toBe('ios/App/Auth.swift');
    expect(normalizeRepoPath('ios\\App\\Auth.swift')).toBe('ios/App/Auth.swift');
    expect(normalizeRepoPath('ios/../backend/api.ts')).toBe('backend/api.ts');
    expect(normalizeRepoPath('/ios/../backend/api.ts')).toBe('backend/api.ts');
    expect(normalizeRepoPath('../../../etc/passwd')).toBe('etc/passwd');
    expect(normalizeRepoPath('')).toBe('');
    expect(normalizeRepoPath('   ')).toBe('');
  });

  it('matches the spec globs at the repo root and nested', () => {
    expect(matchGlob('ios/**', 'ios/App/Auth.swift')).toBe(true);
    expect(matchGlob('ios/**', 'ios')).toBe(true);
    expect(matchGlob('ios/**', 'backend/ios/x.ts')).toBe(false);
    expect(matchGlob('**/*.xcodeproj/**', 'App.xcodeproj/project.pbxproj')).toBe(true);
    expect(matchGlob('**/*.xcodeproj/**', 'ios/App.xcodeproj/project.pbxproj')).toBe(true);
    expect(matchGlob('**/*.xcodeproj/**', 'ios/App.xcodeproj')).toBe(true);
    expect(matchGlob('**/*.xcodeproj/**', 'App.xcodeproj.bak/project.pbxproj')).toBe(false);
    expect(matchGlob('**/*.xcworkspace/**', 'a/b/c.xcworkspace/contents.xcworkspacedata')).toBe(
      true,
    );
    expect(matchGlob('**/*.xcworkspace/**', 'c.xcworkspacedata')).toBe(false);
  });

  it('keeps * and ? inside one segment', () => {
    expect(matchGlob('*.swift', 'Auth.swift')).toBe(true);
    expect(matchGlob('*.swift', 'ios/App/Auth.swift')).toBe(false);
    expect(matchGlob('ios/App/*.swift', 'ios/App/Auth.swift')).toBe(true);
    expect(matchGlob('ios/App/*.swift', 'ios/App/Deep/Auth.swift')).toBe(false);
    expect(matchGlob('ios/App/*.swift', 'ios/App/')).toBe(false);
    expect(matchGlob('ios/App/Auth??.swift', 'ios/App/Auth01.swift')).toBe(true);
    expect(matchGlob('ios/App/Auth?.swift', 'ios/App/Auth.swift')).toBe(false);
    expect(matchGlob('ios/App/Auth?.swift', 'ios/App/Auth/.swift')).toBe(false);
    expect(matchGlob('**', 'a/b/c')).toBe(true);
    expect(matchGlob('**/*.ts', 'a.ts')).toBe(true);
    expect(matchGlob('**/*.ts', 'x/y/a.ts')).toBe(true);
    expect(matchGlob('src/**/*.ts', 'src/a.ts')).toBe(true);
  });

  it('normalizes both sides and never matches an empty pattern or path', () => {
    expect(matchGlob('./ios/**', './ios/a.ts')).toBe(true);
    expect(matchGlob('ios\\**', 'ios\\App\\Auth.swift')).toBe(true);
    expect(matchGlob('/ios/**', '/ios/a.ts')).toBe(true);
    expect(matchGlob('', 'x')).toBe(false);
    expect(matchGlob('ios/**', '')).toBe(false);
    expect(matchGlob('   ', '   ')).toBe(false);
    expect(matchGlob('ios/../backend/**', 'backend/api.ts')).toBe(true);
  });
});

describe('056 FR-001 evaluatePlacementCapabilities', () => {
  it('routes labeled issues by label, case-insensitively and trimmed', () => {
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: ['postbox', 'IOS'],
        paths: [],
        role: 'dev',
      }),
    ).toEqual(['macos', 'xcode']);
    expect(
      evaluatePlacementCapabilities(specRules, { issueLabels: [' Swift '], paths: [], role: 'qa' }),
    ).toEqual(['macos', 'xcode']);
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: ['postbox', 'GPU'],
        paths: [],
        role: 'dev',
      }),
    ).toEqual(['linux', 'cuda']);
  });

  it('keeps pm and reviewer unrestricted unless a rule names them', () => {
    for (const role of ['pm', 'reviewer'] as const) {
      expect(
        evaluatePlacementCapabilities(specRules, {
          issueLabels: ['postbox', 'ios', 'swift'],
          paths: ['ios/App/Auth.swift', 'App.xcodeproj/project.pbxproj'],
          role,
        }),
      ).toEqual([]);
    }
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: ['ios'],
        paths: [],
        role: 'qa',
      }),
    ).toEqual(['macos', 'xcode']);
  });

  it('routes unlabeled tasks by their own paths (US1 scenario 2)', () => {
    const backend = evaluatePlacementCapabilities(specRules, {
      issueLabels: ['postbox'],
      paths: extractPathsFromText('Task A touches backend/api.ts'),
      role: 'dev',
    });
    const ios = evaluatePlacementCapabilities(specRules, {
      issueLabels: ['postbox'],
      paths: extractPathsFromText('Task B touches ios/App/Auth.swift'),
      role: 'dev',
    });
    expect(backend).toEqual([]);
    expect(ios).toEqual(['macos', 'xcode']);
    // A task that names both files still matches once, through either path.
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: [],
        paths: ['backend/api.ts', 'ios/App/Auth.swift'],
        role: 'dev',
      }),
    ).toEqual(['macos', 'xcode']);
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: [],
        paths: ['backend/api.ts', 'ios/App/Auth.swift'],
        role: 'reviewer',
      }),
    ).toEqual([]);
  });

  it('matches project bundles, Windows separators and root-level files', () => {
    const context = (paths: string[], role: 'dev' | 'qa' = 'dev') => ({
      issueLabels: [],
      paths,
      role,
    });
    expect(
      evaluatePlacementCapabilities(specRules, context(['App.xcodeproj/project.pbxproj'])),
    ).toEqual(['macos', 'xcode']);
    expect(
      evaluatePlacementCapabilities(specRules, context(['ios/App.xcodeproj/project.pbxproj'])),
    ).toEqual(['macos', 'xcode']);
    expect(
      evaluatePlacementCapabilities(
        specRules,
        context(['ios\\App.xcworkspace\\contents.xcworkspacedata']),
      ),
    ).toEqual(['macos', 'xcode']);
    expect(
      evaluatePlacementCapabilities(specRules, context(['App.xcodeproj.bak/project.pbxproj'])),
    ).toEqual([]);
  });

  it('cannot be evaded by spelling a path from a sibling directory', () => {
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: [],
        paths: ['ios/../ios/App/Auth.swift', './ios/App/Auth.swift', '/ios/App/Auth.swift'],
        role: 'dev',
      }),
    ).toEqual(['macos', 'xcode']);
    // `ios/../backend/api.ts` is a backend path, not an iOS one.
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: [],
        paths: ['ios/../backend/api.ts'],
        role: 'dev',
      }),
    ).toEqual([]);
  });

  it('unions every matching rule, deduplicated, in rule order, capped at 31 tags', () => {
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: ['IOS', 'gpu'],
        paths: [],
        role: 'qa',
      }),
    ).toEqual(['macos', 'xcode', 'linux', 'cuda']);
    expect(
      evaluatePlacementCapabilities([iosRule, { ...iosRule, id: 'ios-xcode-again' }], {
        issueLabels: ['ios'],
        paths: [],
        role: 'dev',
      }),
    ).toEqual(['macos', 'xcode']);
    const many: PlacementRule[] = Array.from({ length: 40 }, (_, index) => ({
      id: `rule-${index}`,
      match: { labels: [`label-${index}`] },
      requireCapabilities: [`cap-${index}`],
    }));
    const union = evaluatePlacementCapabilities(many, {
      issueLabels: many.map(({ id }) => id.replace('rule-', 'label-')),
      paths: [],
      role: 'dev',
    });
    expect(union).toHaveLength(MAX_CAPABILITY_TAGS);
    expect(new Set(union).size).toBe(MAX_CAPABILITY_TAGS);
    expect(union[0]).toBe('cap-0');
    expect(union.at(-1)).toBe(`cap-${MAX_CAPABILITY_TAGS - 1}`);
  });

  it('returns nothing when nothing matches or a rule has no criterion', () => {
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: ['postbox'],
        paths: [],
        role: 'dev',
      }),
    ).toEqual([]);
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: ['iosx', 'io'],
        paths: ['iosx/a'],
        role: 'dev',
      }),
    ).toEqual([]);
    expect(
      evaluatePlacementCapabilities([{ id: 'hollow', match: {}, requireCapabilities: ['linux'] }], {
        issueLabels: ['ios'],
        paths: ['ios/a'],
        role: 'dev',
      }),
    ).toEqual([]);
    expect(
      evaluatePlacementCapabilities([], { issueLabels: ['ios'], paths: ['ios/a'], role: 'dev' }),
    ).toEqual([]);
    // Empty labels and paths never match anything.
    expect(
      evaluatePlacementCapabilities(specRules, {
        issueLabels: ['  ', ''],
        paths: ['  ', ''],
        role: 'dev',
      }),
    ).toEqual([]);
  });
});

describe('056 FR-001 mergeRequiredCapabilities', () => {
  it('lets the planner add stricter requirements but never strip a rule tag', () => {
    expect(mergeRequiredCapabilities(['macos', 'xcode'], ['ios'])).toEqual([
      'macos',
      'xcode',
      'ios',
    ]);
    expect(mergeRequiredCapabilities(['macos', 'xcode'], ['macos'])).toEqual(['macos', 'xcode']);
    expect(mergeRequiredCapabilities(['macos', 'xcode'], [])).toEqual(['macos', 'xcode']);
    expect(mergeRequiredCapabilities(['macos', 'xcode'], undefined)).toEqual(['macos', 'xcode']);
    expect(mergeRequiredCapabilities([], ['ios'])).toEqual(['ios']);
    expect(mergeRequiredCapabilities([], undefined)).toEqual([]);
  });

  it('ignores invalid, reserved or duplicate planner tags', () => {
    expect(
      mergeRequiredCapabilities(
        ['macos'],
        ['macos', 'ios', 'ios', 'qa', 'QA', 'bad tag!', '', 'a'.repeat(65)],
      ),
    ).toEqual(['macos', 'ios']);
  });

  it('caps at 31 with rule tags first, so the cap never evicts a rule requirement', () => {
    const ruleTags = Array.from({ length: 31 }, (_, index) => `rule-${index}`);
    expect(mergeRequiredCapabilities(ruleTags, ['extra'])).toEqual(ruleTags);
    const thirty = ruleTags.slice(0, 30);
    expect(mergeRequiredCapabilities(thirty, ['p1', 'p2'])).toEqual([...thirty, 'p1']);
  });
});

describe('056 FR-001 extractPathsFromText', () => {
  it('extracts repo-relative paths from prose and code spans, deduplicated in order', () => {
    expect(
      extractPathsFromText(
        'Implement `ios/App/Auth.swift` and update App.xcodeproj/project.pbxproj; also `ios/App/Auth.swift` again.',
      ),
    ).toEqual(['ios/App/Auth.swift', 'App.xcodeproj/project.pbxproj']);
    expect(extractPathsFromText('Touches backend/api.ts and ios/App/Auth.swift')).toEqual([
      'backend/api.ts',
      'ios/App/Auth.swift',
    ]);
    expect(extractPathsFromText('Files: src/a.ts, src/b.ts and docs/readme.md')).toEqual([
      'src/a.ts',
      'src/b.ts',
      'docs/readme.md',
    ]);
    expect(
      extractPathsFromText('Path with punctuation: "ios/App/Auth.swift", (backend/api.ts).'),
    ).toEqual(['ios/App/Auth.swift', 'backend/api.ts']);
    expect(extractPathsFromText('Create Package.swift at the root')).toEqual(['Package.swift']);
  });

  it('ignores URLs', () => {
    expect(
      extractPathsFromText(
        'See https://github.com/owner/repo/blob/main/ios/App/Auth.swift for details',
      ),
    ).toEqual([]);
    expect(
      extractPathsFromText('Blocked http://ios.example.com/a/b.swift and HTTPS://example.com/a.ts'),
    ).toEqual([]);
    expect(
      extractPathsFromText(
        'Touches backend/api.ts, see https://example.test/ios/App/Auth.swift?x=1 and http://ios.example.com/a.swift',
      ),
    ).toEqual(['backend/api.ts']);
  });

  it('normalizes Windows separators, dot segments and duplicate slashes', () => {
    expect(
      extractPathsFromText('Rewrite `ios\\App\\Auth.swift` using ./ios//App/./Auth.swift'),
    ).toEqual(['ios/App/Auth.swift']);
    expect(
      extractPathsFromText('Handle ../repo/ios/App/Auth.swift and ios/App/Auth.swift'),
    ).toEqual(['repo/ios/App/Auth.swift', 'ios/App/Auth.swift']);
  });

  it('keeps a path that contains spaces inside a code span', () => {
    expect(extractPathsFromText('Edit `ios/My App/Auth.swift` please')).toEqual([
      'ios/My App/Auth.swift',
    ]);
    expect(extractPathsFromText('Edit `ios/My App.xcworkspace/contents.xcworkspacedata`')).toEqual([
      'ios/My App.xcworkspace/contents.xcworkspacedata',
    ]);
  });

  it('never invents paths from bare prose', () => {
    expect(extractPathsFromText('No paths here, just prose about iOS and Swift.')).toEqual([]);
    expect(extractPathsFromText('')).toEqual([]);
    expect(extractPathsFromText('Create xcodeproj and xcworkspace directories')).toEqual([]);
  });

  it('feeds placement the same way a task description would', () => {
    const paths = extractPathsFromText(
      'Refactor `ios/App/Auth.swift` and regenerate `App.xcodeproj/project.pbxproj`. Docs: https://example.test/x',
    );
    expect(
      evaluatePlacementCapabilities(specRules, { issueLabels: [], paths, role: 'dev' }),
    ).toEqual(['macos', 'xcode']);
  });
});

describe('056 FR-001 glob safety', () => {
  it('bounds adversarial patterns and long non-matching paths to milliseconds', () => {
    const budgetMs = 1_000;
    const started = performance.now();
    expect(matchGlob('*'.repeat(200) + 'b', 'a'.repeat(20_000))).toBe(false);
    expect(matchGlob('**/'.repeat(60) + 'x', 'a/'.repeat(2_000) + 'a')).toBe(false);
    expect(matchGlob('*a'.repeat(100), 'a'.repeat(5_000) + 'b')).toBe(false);
    expect(
      matchGlob('ios/' + '*'.repeat(100), 'ios/' + 'a'.repeat(10_000) + '/deep/file.swift'),
    ).toBe(false);
    expect(matchGlob('**/*/*/*/**', 'a/'.repeat(500) + 'b')).toBe(true);
    const rules: PlacementRule[] = [
      {
        id: 'adversarial',
        match: { paths: ['*'.repeat(50) + 'x', '**/'.repeat(40) + '*.swift'] },
        requireCapabilities: ['macos'],
      },
    ];
    const paths = Array.from(
      { length: 500 },
      (_, index) => `deep/${'a'.repeat(40)}/${index}/file.ts`,
    );
    expect(evaluatePlacementCapabilities(rules, { issueLabels: [], paths, role: 'dev' })).toEqual(
      [],
    );
    expect(performance.now() - started).toBeLessThan(budgetMs);
    // The same shapes in a rule config are still validated without regex compilation.
    expect(() => validatePlacementConfig({ rules })).not.toThrow();
  });
});

describe('056 FR-002 .postbox/crew.yaml placement', () => {
  it('validateCrewFileConfig accepts valid placement.rules alongside other settings', () => {
    const config = validateCrewFileConfig({
      maxParallelWorkers: 4,
      placement: { rules: [iosRule, gpuRule] },
    });
    expect(config.maxParallelWorkers).toBe(4);
    expect(config.placement).toEqual({ rules: [iosRule, gpuRule] });
    expect(validateCrewFileConfig({}).placement).toBeUndefined();
  });

  it('validateCrewFileConfig rejects malformed placement.rules with INVALID_BODY naming the rule', () => {
    const error = caught(() =>
      validateCrewFileConfig({
        placement: {
          rules: [
            { id: 'ios-xcode', match: { labels: ['ios'] }, requireCapabilities: ['macos', 'qa'] },
          ],
        },
      }),
    );
    expect(error.code).toBe('INVALID_BODY');
    expect(error.message).toContain('placement.rules[0] (ios-xcode)');
    expect(error.message).toContain('"qa" is reserved for role grants');
    expect(
      caught(() => validateCrewFileConfig({ placement: { rules: [{ id: 'x', match: {} }] } }))
        .message,
    ).toContain('placement.rules[0] (x)');
    expect(caught(() => validateCrewFileConfig({ placement: { rules: 'ios' } })).code).toBe(
      'INVALID_BODY',
    );
  });

  it('reads placement from the YAML file and rejects a malformed one on read', () => {
    const repo = tmpDir('repo');
    try {
      mkdirSync(join(repo, '.postbox'));
      writeFileSync(
        join(repo, '.postbox', 'crew.yaml'),
        [
          'maxParallelWorkers: 3',
          'placement:',
          '  rules:',
          '    - id: ios-xcode',
          '      match:',
          '        labels: ["ios", "swift"]',
          '        paths: ["ios/**", "**/*.xcodeproj/**"]',
          '        roles: ["dev", "qa"]',
          '      requireCapabilities: ["macos", "xcode"]',
          '',
        ].join('\n'),
      );
      const service = new ProjectConfigService(loadConfig({}));
      const config = service.read(repo);
      expect(config.placement).toEqual({
        rules: [
          {
            id: 'ios-xcode',
            match: {
              labels: ['ios', 'swift'],
              paths: ['ios/**', '**/*.xcodeproj/**'],
              roles: ['dev', 'qa'],
            },
            requireCapabilities: ['macos', 'xcode'],
          },
        ],
      });
      writeFileSync(
        join(repo, '.postbox', 'crew.yaml'),
        'placement:\n  rules:\n    - id: broken\n      match: {}\n      requireCapabilities: ["macos"]\n',
      );
      const error = caught(() => service.read(repo));
      expect(error.code).toBe('INVALID_BODY');
      expect(error.message).toContain('placement.rules[0] (broken)');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('ProjectConfigService.write preserves an existing placement when an older client omits it', () => {
    const repo = tmpDir('repo');
    try {
      const service = new ProjectConfigService(loadConfig({}));
      service.write(repo, { maxParallelWorkers: 2, placement: { rules: [iosRule] } });
      // An older settings client saves only the knobs it knows.
      service.write(repo, { maxParallelWorkers: 6 });
      const after = service.read(repo);
      expect(after.maxParallelWorkers).toBe(6);
      expect(after.placement).toEqual({ rules: [iosRule] });
      expect(readFileSync(join(repo, '.postbox', 'crew.yaml'), 'utf8')).toContain('id: ios-xcode');
      // An explicit placement replaces the stored one.
      service.write(repo, { placement: { rules: [gpuRule] } });
      expect(service.read(repo).placement).toEqual({ rules: [gpuRule] });
      // An invalid placement is rejected before touching the file.
      const before = readFileSync(join(repo, '.postbox', 'crew.yaml'), 'utf8');
      expect(
        caught(() =>
          service.write(repo, {
            maxParallelWorkers: 1,
            placement: { rules: [{ id: 'x', match: {}, requireCapabilities: [] }] },
          }),
        ).code,
      ).toBe('INVALID_BODY');
      expect(readFileSync(join(repo, '.postbox', 'crew.yaml'), 'utf8')).toBe(before);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('056 FR-004 evaluateCapabilityStarvation', () => {
  const required = ['macos', 'xcode'];

  it('reports the full required set with no online host', () => {
    expect(evaluateCapabilityStarvation(required, [])).toEqual({
      required,
      missing: required,
      onlineHostsChecked: 0,
    });
  });

  it('names everything a Linux-only pool lacks', () => {
    const diagnostic = evaluateCapabilityStarvation(required, [
      { capabilities: ['linux', 'docker'] },
    ]);
    expect(diagnostic).toEqual({ required, missing: required, onlineHostsChecked: 1 });
    expect(formatCapabilityStarvationDetail(diagnostic!)).toBe(
      'Waiting on specialist host (missing: macos, xcode)',
    );
  });

  it('identifies the subset a partial specialist still lacks', () => {
    const diagnostic = evaluateCapabilityStarvation(required, [{ capabilities: ['macos'] }]);
    expect(diagnostic).toEqual({ required, missing: ['xcode'], onlineHostsChecked: 1 });
    expect(formatCapabilityStarvationDetail(diagnostic!)).toBe(
      'Waiting on specialist host (missing: xcode)',
    );
  });

  it('stays starved when the tags are split across hosts', () => {
    const diagnostic = evaluateCapabilityStarvation(required, [
      { capabilities: ['macos'] },
      { capabilities: ['xcode'] },
    ]);
    expect(diagnostic).not.toBeNull();
    expect(diagnostic?.missing.length).toBeGreaterThan(0);
    expect(diagnostic?.onlineHostsChecked).toBe(2);
  });

  it('clears when one host advertises every tag', () => {
    expect(
      evaluateCapabilityStarvation(required, [{ capabilities: ['macos', 'xcode', 'ios'] }]),
    ).toBeNull();
    expect(
      evaluateCapabilityStarvation(required, [
        { capabilities: ['linux'] },
        { capabilities: ['macos', 'xcode'] },
      ]),
    ).toBeNull();
    expect(evaluateCapabilityStarvation([], [{ capabilities: [] }])).toBeNull();
    expect(evaluateCapabilityStarvation(['  ', ''], [])).toBeNull();
  });

  it('reports the closest host, first host winning ties, or the full set when nothing matches', () => {
    expect(
      evaluateCapabilityStarvation(
        ['a', 'b', 'c'],
        [{ capabilities: ['x'] }, { capabilities: ['a', 'b'] }],
      ),
    ).toEqual({ required: ['a', 'b', 'c'], missing: ['c'], onlineHostsChecked: 2 });
    expect(
      evaluateCapabilityStarvation(
        ['a', 'b', 'c'],
        [{ capabilities: ['c'] }, { capabilities: ['a'] }],
      ),
    ).toEqual({ required: ['a', 'b', 'c'], missing: ['a', 'b'], onlineHostsChecked: 2 });
    expect(
      evaluateCapabilityStarvation(required, [
        { capabilities: ['linux'] },
        { capabilities: ['docker'] },
      ]),
    ).toEqual({ required, missing: required, onlineHostsChecked: 2 });
    expect(evaluateCapabilityStarvation(required, [{}])?.missing).toEqual(required);
  });

  it('normalizes and deduplicates the required tags', () => {
    expect(
      evaluateCapabilityStarvation([' macos', 'macos', 'xcode '], [{ capabilities: ['macos'] }]),
    ).toEqual({ required: ['macos', 'xcode'], missing: ['xcode'], onlineHostsChecked: 1 });
  });

  it('renders one dashboard line per starved item, and nothing once nothing is starved', () => {
    // Nothing starved: the notice leaves the next dashboard comment entirely.
    expect(renderCapabilityStarvationNotice([])).toEqual([]);
    const starved = evaluateCapabilityStarvation(required, [{ capabilities: ['linux'] }])!;
    const partial = evaluateCapabilityStarvation(required, [{ capabilities: ['macos'] }])!;
    expect(
      renderCapabilityStarvationNotice([
        { label: 'iOS auth', diagnostic: starved },
        { label: 'QA', diagnostic: partial },
        { diagnostic: partial },
      ]),
    ).toEqual([
      '- iOS auth — Waiting on specialist host (missing: macos, xcode)',
      '- QA — Waiting on specialist host (missing: xcode)',
      '- Waiting on specialist host (missing: xcode)',
    ]);
  });

  it('escapes planner-authored labels and tags but never the fixed notice phrase', () => {
    // A task title is planner output and a planner-supplied tag may fail the
    // capability-tag contract yet still be required; both reach a public comment.
    const diagnostic = {
      required: ['macos', 'a*b'],
      missing: ['a*b'],
      onlineHostsChecked: 1,
    };
    const [line] = renderCapabilityStarvationNotice([
      { label: 'Fix `ios` @home <script> [now]', diagnostic },
    ]);
    expect(line).toBe(
      '- Fix \\`ios\\` \\@home \\<script\\> \\[now\\] — Waiting on specialist host (missing: a\\*b)',
    );
    // The operator-facing phrase itself must stay greppable (SC-002).
    expect(line).toContain('Waiting on specialist host (missing: ');
    expect(line).not.toContain('<script>');
    expect(line).not.toContain(' @home');
  });
});

describe('056 FR-005 runner-service helpers and templates', () => {
  const options = {
    postboxHome: '/home/runner/postbox',
    scopeId: 'shared:collaboration',
    coordinatorUrl: 'https://operator:secret-token@gw.example.test:8443/base?token=abc#frag',
    homeDir: '/home/runner',
    argv: ['/opt/node bin/node', '/opt/post box/postbox.ts', 'up'],
    path: '/usr/local/bin:/usr/bin:/bin',
  };
  /** Anything that could leak a credential from the coordinator URL or argv. */
  const secrets = ['operator', 'secret-token', 'token=abc', '#frag', '/base?'];

  it('derives safe slugs and keeps only the URL origin', () => {
    expect(sanitizeScopeSlug('shared:collaboration')).toBe('shared-collaboration');
    expect(sanitizeScopeSlug('IOS Team!')).toBe('ios-team');
    expect(sanitizeScopeSlug('...___postbox___...')).toBe('postbox');
    expect(sanitizeScopeSlug('x'.repeat(100))).toHaveLength(64);
    expect(sanitizeScopeSlug('')).toBe('default');
    expect(sanitizeScopeSlug('!!!')).toBe('default');
    expect(sanitizeScopeSlug('中文')).toBe('default');
    expect(sanitizeCoordinatorUrl(options.coordinatorUrl)).toBe('https://gw.example.test:8443');
    expect(sanitizeCoordinatorUrl('  http://gw.example.test  ')).toBe('http://gw.example.test');
    expect(sanitizeCoordinatorUrl('ftp://gw.example.test')).toBeUndefined();
    expect(sanitizeCoordinatorUrl('not a url')).toBeUndefined();
    expect(sanitizeCoordinatorUrl('')).toBeUndefined();
    expect(sanitizeCoordinatorUrl('file:///etc/passwd')).toBeUndefined();
  });

  it('names the service per platform, with the platform suffix on the file', () => {
    expect(runnerServiceName('ios', 'linux')).toBe('postbox-runner-ios');
    expect(runnerServiceName('ios', 'darwin')).toBe('app.postbox.runner.ios');
    expect(runnerServiceFileName('ios', 'linux')).toBe('postbox-runner-ios.service');
    expect(runnerServiceFileName('ios', 'darwin')).toBe('app.postbox.runner.ios.plist');
  });

  it('prints start, stop and inspect commands that can be pasted into a shell', () => {
    const target: RunnerServiceTarget = {
      platform: 'linux',
      slug: 'ios',
      unit: 'postbox-runner-ios.service',
      filePath: '/opt/my units/postbox-runner-ios.service',
      logs: { out: '/l/o.log', err: '/l/e.log' },
      customDirectory: true,
    };
    expect(runnerServiceCommands('start', target).map(formatCommand)).toEqual([
      "systemctl --user link '/opt/my units/postbox-runner-ios.service'",
      'systemctl --user daemon-reload',
      'systemctl --user enable --now postbox-runner-ios.service',
    ]);
    expect(runnerServiceCommands('stop', target).map(formatCommand)).toEqual([
      'systemctl --user disable --now postbox-runner-ios.service',
    ]);
    const darwin: RunnerServiceTarget = {
      ...target,
      platform: 'darwin',
      unit: 'app.postbox.runner.ios',
      filePath: "/opt/my agent's/app.postbox.runner.ios.plist",
    };
    delete darwin.customDirectory;
    expect(runnerServiceCommands('start', darwin).map(formatCommand)).toEqual([
      `launchctl bootstrap gui/${uid} '/opt/my agent'\\''s/app.postbox.runner.ios.plist'`,
    ]);
    expect(runnerServiceCommands('stop', darwin).map(formatCommand)).toEqual([
      `launchctl bootout gui/${uid}/app.postbox.runner.ios`,
    ]);
    expect(runnerServiceCommands('logs', target).map(formatCommand)).toEqual([
      'tail -n 100 -f /l/o.log',
    ]);
  });

  it('renders a systemd user unit with a graceful SIGTERM drain and no secrets', () => {
    const unit = renderSystemdUnit(options);
    expect(unit).toMatch(/^\[Unit\]\nDescription=Postbox runner \(shared-collaboration\)\n/);
    expect(unit).toContain('After=network-online.target');
    expect(unit).toContain('Wants=network-online.target');
    const lines = unit.split('\n');
    for (const directive of [
      'Type=simple',
      'UMask=0077',
      'KillSignal=SIGTERM',
      'KillMode=mixed',
      'TimeoutStopSec=300',
      'Restart=on-failure',
      'RestartSec=5',
    ])
      expect(lines).toContain(directive);
    expect(lines).toContain('Environment="POSTBOX_HOME=/home/runner/postbox"');
    expect(lines).toContain('Environment="POSTBOX_COORDINATOR_URL=https://gw.example.test:8443"');
    expect(lines).toContain('Environment="PATH=/usr/local/bin:/usr/bin:/bin"');
    expect(lines).toContain('ExecStart="/opt/node bin/node" "/opt/post box/postbox.ts" "up"');
    expect(unit).toContain(
      'StandardOutput=append:/home/runner/postbox/logs/runner-shared-collaboration.log',
    );
    expect(unit).toContain(
      'StandardError=append:/home/runner/postbox/logs/runner-shared-collaboration.err.log',
    );
    expect(unit).toMatch(/\n\[Install\]\nWantedBy=default\.target\n$/);
    for (const secret of secrets) expect(unit).not.toContain(secret);
    expect(renderSystemdUnit({ ...options, coordinatorUrl: 'mailto:x' })).not.toContain(
      'POSTBOX_COORDINATOR_URL',
    );
  });

  it('renders a launchd plist with KeepAlive, RunAtLoad, a 300 s exit timeout and the Xcode toolchain', () => {
    const plist = renderLaunchdPlist(options);
    expect(plist).toMatch(
      /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE plist PUBLIC "-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN" "http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd">\n<plist version="1\.0">\n<dict>\n/,
    );
    expect(plist).toMatch(/<\/dict>\n<\/plist>\n$/);
    expect(plist.match(/<key>/g)).toHaveLength(plist.match(/<\/key>/g)?.length ?? 0);
    expect(plist.match(/<dict>/g)).toHaveLength(plist.match(/<\/dict>/g)?.length ?? 0);
    expect(plist).toContain(
      '  <key>Label</key>\n  <string>app.postbox.runner.shared-collaboration</string>',
    );
    expect(plist).toContain(
      '  <key>ProgramArguments</key>\n  <array>\n    <string>/opt/node bin/node</string>\n    <string>/opt/post box/postbox.ts</string>\n    <string>up</string>\n  </array>',
    );
    expect(plist).toContain('  <key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('  <key>KeepAlive</key>\n  <true/>');
    expect(plist).toContain('  <key>ExitTimeOut</key>\n  <integer>300</integer>');
    expect(plist).toContain(
      '  <key>StandardOutPath</key>\n  <string>/home/runner/postbox/logs/runner-shared-collaboration.out.log</string>',
    );
    expect(plist).toContain(
      '  <key>StandardErrorPath</key>\n  <string>/home/runner/postbox/logs/runner-shared-collaboration.err.log</string>',
    );
    expect(plist).toContain(
      [
        '  <key>EnvironmentVariables</key>',
        '  <dict>',
        '  <key>HOME</key>',
        '  <string>/home/runner</string>',
        '  <key>POSTBOX_HOME</key>',
        '  <string>/home/runner/postbox</string>',
        '  <key>POSTBOX_COORDINATOR_URL</key>',
        '  <string>https://gw.example.test:8443</string>',
        '  <key>PATH</key>',
        `  <string>${options.path}</string>`,
        '  </dict>',
      ].join('\n'),
    );
    for (const secret of secrets) expect(plist).not.toContain(secret);
  });

  it('defaults the daemon PATH to the platform toolchain, with Xcode first on macOS', () => {
    const toolchain = [
      '/Applications/Xcode.app/Contents/Developer/usr/bin',
      '/usr/local/bin',
      '/opt/homebrew/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ];
    const darwin = renderLaunchdPlist({ ...options, path: undefined });
    const plistPath = /<key>PATH<\/key>\n  <string>([^<]+)<\/string>/.exec(darwin)?.[1] ?? '';
    // The installing user's PATH may be inherited first; the toolchain always follows it.
    for (const entry of toolchain) expect(plistPath.split(':')).toContain(entry);
    expect(plistPath.indexOf('/Applications/Xcode.app/Contents/Developer/usr/bin')).toBeLessThan(
      plistPath.indexOf('/usr/bin'),
    );
    const linux = renderSystemdUnit({ ...options, path: undefined });
    const unitPath = /^Environment="PATH=([^"]*)"$/m.exec(linux)?.[1] ?? '';
    for (const entry of [
      '/usr/local/sbin',
      '/usr/local/bin',
      '/usr/sbin',
      '/usr/bin',
      '/sbin',
      '/bin',
    ])
      expect(unitPath.split(':')).toContain(entry);
    expect(unitPath).not.toContain('Xcode');
  });

  it('XML-escapes interpolated values and refuses control characters', () => {
    const plist = renderLaunchdPlist({
      ...options,
      postboxHome: '/home/a&b/"c"/postbox',
      argv: ['/x/<y>/node', "it's", 'up'],
    });
    expect(plist).toContain('<string>/home/a&amp;b/&quot;c&quot;/postbox</string>');
    expect(plist).toContain('<string>/x/&lt;y&gt;/node</string>');
    expect(plist).toContain('<string>it&apos;s</string>');
    expect(plist).not.toContain('<string>/home/a&b/');
    expect(() => renderLaunchdPlist({ ...options, postboxHome: '/home/\u0007/postbox' })).toThrow(
      'Invalid POSTBOX_HOME',
    );
    expect(() => renderSystemdUnit({ ...options, argv: ['/x/\n/node', 'up'] })).toThrow(
      'Invalid argv',
    );
  });
});

describe('056 FR-005 postbox service install|status|uninstall', () => {
  const coordinatorUrl = 'https://operator:secret-token@gw.example.test:8443/base?token=abc#frag';
  /** An isolated, enrolled POSTBOX_HOME; callers clean it up. */
  function enrolledHome({ credential = true } = {}) {
    const home = tmpDir('home');
    writePrivateJson(join(home, 'config.json'), {
      scopeId: 'ios',
      coordinatorUrl,
      repoScope: 'owner/repo',
      hostId: 'mac-mini',
      hostLabel: 'Mac Mini',
      allowedRoles: ['dev'],
      capabilities: ['macos', 'xcode'],
      runnerToken: 'runner-secret-token',
    });
    if (credential) {
      mkdirSync(join(home, 'credentials'), { mode: 0o700 });
      writePrivateJson(join(home, 'credentials', 'ios'), { token: 'credential-secret' });
    }
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      POSTBOX_HOME: home,
    };
    return { home, env };
  }

  it('install --dry-run renders a launchd plist for darwin without writing or invoking anything', async () => {
    const { home, env } = enrolledHome();
    const { io, stdout, stderr, execCalls } = cliIo();
    try {
      const code = await runPostbox(
        ['service', 'install', '--dry-run', '--platform', 'darwin', '--json'],
        env,
        io,
      );
      expect(code).toBe(0);
      const summary = record(JSON.parse(stdout()));
      expect(summary.platform).toBe('darwin');
      expect(summary.serviceName).toBe('app.postbox.runner.ios');
      expect(summary.filePath).toBe(
        join(homedir(), 'Library', 'LaunchAgents', 'app.postbox.runner.ios.plist'),
      );
      expect(summary.scopeId).toBe('ios');
      expect(summary.postboxHome).toBe(home);
      expect(summary.coordinator).toBe('https://gw.example.test:8443');
      expect(summary.dryRun).toBe(true);
      const commands = summary.commands as string[];
      expect(commands[0]?.startsWith(`launchctl bootstrap gui/${uid} `)).toBe(true);
      expect(
        commands[0]?.endsWith(
          join(homedir(), 'Library', 'LaunchAgents', 'app.postbox.runner.ios.plist'),
        ),
      ).toBe(true);
      expect(commands.at(-1)).toBe(`tail -n 100 -f ${join(home, 'logs', 'runner-ios.out.log')}`);
      const plist = summary.content as string;
      expect(plist).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
      expect(plist).toMatch(/<key>KeepAlive<\/key>\n  <true\/>/);
      expect(plist).toMatch(/<key>RunAtLoad<\/key>\n  <true\/>/);
      expect(plist).toMatch(/<key>ExitTimeOut<\/key>\n  <integer>300<\/integer>/);
      expect(plist).toContain('/Applications/Xcode.app/Contents/Developer/usr/bin');
      expect(plist).toContain(`<string>${join(home, 'logs', 'runner-ios.out.log')}</string>`);
      expect(plist).toContain(`<string>${join(home, 'logs', 'runner-ios.err.log')}</string>`);
      expect(plist).toContain(
        '<key>POSTBOX_COORDINATOR_URL</key>\n  <string>https://gw.example.test:8443</string>',
      );
      expect(plist).toContain(`<key>POSTBOX_HOME</key>\n  <string>${home}</string>`);
      expect(plist).toMatch(/<string>up<\/string>\n  <\/array>/);
      expect(stderr()).toBe('');
      // Dry run: no logs dir, no file, no launchctl.
      expect(existsSync(join(home, 'logs'))).toBe(false);
      expect(execCalls).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('install --dry-run prints a systemd unit for linux with UMask, mixed kill mode and a 300 s stop timeout', async () => {
    const { home, env } = enrolledHome();
    const { io, stdout, stderr, execCalls } = cliIo();
    try {
      const code = await runPostbox(
        ['service', 'install', '--dry-run', '--platform', 'linux', '--home', home],
        env,
        io,
      );
      expect(code).toBe(0);
      const unit = stdout();
      // Stdout stays exactly the rendered unit so it can be piped to systemd-analyze.
      expect(unit).toMatch(/^\[Unit\]\nDescription=Postbox runner \(ios\)\n/);
      const lines = unit.split('\n');
      for (const directive of [
        'Type=simple',
        'UMask=0077',
        'KillSignal=SIGTERM',
        'KillMode=mixed',
        'TimeoutStopSec=300',
        'Restart=on-failure',
        'RestartSec=5',
      ])
        expect(lines).toContain(directive);
      expect(lines).toContain(`Environment="POSTBOX_HOME=${home}"`);
      expect(lines).toContain('Environment="POSTBOX_COORDINATOR_URL=https://gw.example.test:8443"');
      expect(unit).toContain(`StandardOutput=append:${home}/logs/runner-ios.log`);
      expect(unit).toContain(`StandardError=append:${home}/logs/runner-ios.err.log`);
      expect(unit).toMatch(/^ExecStart=.*postbox\.ts" "up"$/m);
      expect(unit).toMatch(/\[Install\]\nWantedBy=default\.target\n$/);
      for (const secret of [
        'operator',
        'secret-token',
        'token=abc',
        'runner-secret-token',
        '#frag',
        '/base?',
      ])
        expect(`${unit}\n${stderr()}`).not.toContain(secret);
      expect(stderr()).toContain('# Dry run: nothing written.');
      expect(stderr()).toContain(
        join(homedir(), '.config', 'systemd', 'user', 'postbox-runner-ios.service'),
      );
      expect(stderr()).toContain('#   systemctl --user daemon-reload');
      expect(existsSync(join(home, 'logs'))).toBe(false);
      expect(execCalls).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses to install without an enrolled config and rejects invalid usage', async () => {
    const home = tmpDir('home');
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, POSTBOX_HOME: home };
    try {
      const bare = cliIo();
      expect(
        await runPostbox(
          ['service', 'install', '--platform', 'linux', '--output-dir', home],
          env,
          bare.io,
        ),
      ).toBe(1);
      expect(bare.stderr()).toContain('A valid Postbox config is required. Run postbox join.');
      expect(existsSync(join(home, 'postbox-runner-default.service'))).toBe(false);
      // A dry run still renders (with the default slug) so the unit can be inspected.
      const dry = cliIo();
      expect(
        await runPostbox(['service', 'install', '--dry-run', '--platform', 'linux'], env, dry.io),
      ).toBe(0);
      expect(dry.stdout()).toContain('Description=Postbox runner (default)');
      expect(dry.stdout()).not.toContain('POSTBOX_COORDINATOR_URL');
      for (const [args, message] of [
        [['service'], 'Usage: postbox service'],
        [['service', 'restart'], 'Usage: postbox service'],
        [['service', 'status', '--dry-run'], '--dry-run is only valid for install or uninstall'],
        [
          ['service', 'install', '--start', '--output-dir', home],
          '--start requires the default service directory',
        ],
        [['service', 'status', '--platform', 'windows'], 'Unsupported platform'],
        [['service', 'uninstall', '--start'], '--start is only valid for install'],
      ] as const) {
        const { io, stderr } = cliIo();
        expect(await runPostbox([...args], env, io)).toBe(1);
        expect(stderr()).toContain(message);
      }
      const help = cliIo();
      expect(await runPostbox(['help'], env, help.io)).toBe(0);
      expect(help.stdout()).toContain('postbox service install|status|uninstall');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('runs install → status → uninstall against --output-dir without touching the service manager', async () => {
    const { home, env } = enrolledHome();
    const out = tmpDir('out');
    const { io, stdout, stderr, execCalls, reset } = cliIo();
    try {
      const run = (args: string[]) =>
        runPostbox(['service', ...args, '--platform', 'linux'], env, io);
      // install
      expect(await run(['install', '--output-dir', out, '--json'])).toBe(0);
      const installed = record(JSON.parse(stdout()));
      expect(installed).toMatchObject({
        platform: 'linux',
        serviceName: 'postbox-runner-ios',
        filePath: join(out, 'postbox-runner-ios.service'),
        scopeId: 'ios',
        coordinator: 'https://gw.example.test:8443',
        installed: true,
        started: false,
        dryRun: false,
      });
      const unitPath = join(out, 'postbox-runner-ios.service');
      const unit = lstatSync(unitPath);
      expect(unit.isFile()).toBe(true);
      expect(unit.nlink).toBe(1);
      expect(unit.mode & 0o777).toBe(0o600);
      expect(readFileSync(unitPath, 'utf8')).toContain('TimeoutStopSec=300');
      // Logs land under POSTBOX_HOME, owner-only.
      expect(lstatSync(join(home, 'logs')).mode & 0o777).toBe(0o700);
      const printed = installed.commands as string[];
      expect(
        printed.some(
          (line) =>
            line.startsWith('systemctl --user link ') &&
            line.endsWith(join(out, 'postbox-runner-ios.service')),
        ),
      ).toBe(true);
      expect(printed).toContain('systemctl --user daemon-reload');
      expect(printed).toContain('systemctl --user enable --now postbox-runner-ios.service');
      expect(stderr()).toBe('');
      // status reflects daemon.json: a stale, draining daemon first.
      reset();
      writePrivateJson(join(home, 'daemon.json'), {
        online: false,
        pid: 4_242_424,
        draining: true,
        paused: true,
        busySlots: 1,
        maxSlots: 2,
        provider: 'claude-code',
        waitReason: 'none',
        slots: [{ kind: 'work', pulse: { phase: 'reading' } }],
      });
      expect(await run(['status', '--output-dir', out, '--json'])).toBe(0);
      expect(record(JSON.parse(stdout()))).toMatchObject({
        platform: 'linux',
        serviceName: 'postbox-runner-ios',
        installed: true,
        unsafeServiceFile: false,
        active: false,
        pid: 4_242_424,
        draining: true,
        busySlots: 1,
        maxSlots: 2,
        provider: 'claude-code',
        slots: [{ kind: 'work', pulse: { phase: 'reading' } }],
        enrolled: true,
        scopeId: 'ios',
        repoScope: 'owner/repo',
        hostId: 'mac-mini',
        hostLabel: 'Mac Mini',
        roles: ['dev'],
        capabilities: ['macos', 'xcode'],
        coordinator: 'https://gw.example.test:8443',
      });
      // Then a live daemon: this very process, accepting work.
      reset();
      writePrivateJson(join(home, 'daemon.json'), {
        online: true,
        pid: process.pid,
        busySlots: 0,
        maxSlots: 2,
        provider: 'claude-code',
        slots: [],
      });
      expect(await run(['status', '--output-dir', out, '--json'])).toBe(0);
      expect(record(JSON.parse(stdout()))).toMatchObject({
        active: true,
        pid: process.pid,
        draining: false,
      });
      expect(JSON.parse(stdout())).not.toHaveProperty('runnerToken');
      expect(stdout()).not.toContain('secret-token');
      // status against an empty directory reports "not installed" while the daemon state is still read.
      const empty = tmpDir('empty');
      try {
        const fresh = cliIo();
        expect(
          await runPostbox(
            ['service', 'status', '--output-dir', empty, '--platform', 'darwin', '--json'],
            env,
            fresh.io,
          ),
        ).toBe(0);
        expect(record(JSON.parse(fresh.stdout()))).toMatchObject({
          platform: 'darwin',
          installed: false,
          unsafeServiceFile: false,
          active: true,
          pid: process.pid,
          draining: false,
        });
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
      // uninstall (dry run first: nothing removed)
      reset();
      expect(await run(['uninstall', '--output-dir', out, '--dry-run', '--json'])).toBe(0);
      expect(record(JSON.parse(stdout()))).toMatchObject({ installed: true, dryRun: true });
      expect(existsSync(unitPath)).toBe(true);
      reset();
      expect(await run(['uninstall', '--output-dir', out, '--json'])).toBe(0);
      expect(record(JSON.parse(stdout()))).toEqual({
        platform: 'linux',
        serviceName: 'postbox-runner-ios',
        filePath: unitPath,
        removed: true,
        stopped: false,
        dryRun: false,
      });
      expect(existsSync(unitPath)).toBe(false);
      // A custom directory is never driven through the service manager.
      expect(execCalls).toEqual([]);
      // Uninstalling again is a no-op.
      reset();
      expect(await run(['uninstall', '--output-dir', out, '--json'])).toBe(0);
      expect(record(JSON.parse(stdout()))).toMatchObject({ removed: false, stopped: false });
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('uses the .plist suffix for a darwin --output-dir and honours --scope', async () => {
    const { home, env } = enrolledHome({ credential: false });
    const out = tmpDir('out');
    const { io, stdout, stderr } = cliIo();
    try {
      expect(
        await runPostbox(
          [
            'service',
            'install',
            '--output-dir',
            out,
            '--platform',
            'darwin',
            '--scope',
            'Shared:Collab',
            '--json',
          ],
          env,
          io,
        ),
      ).toBe(0);
      // No runner credential yet: install still writes the unit but says so.
      expect(stderr()).toContain('Warning: runner credential');
      expect(stderr()).toContain(join(home, 'credentials', 'ios'));
      expect(stderr()).not.toContain('credential-secret');
      expect(record(JSON.parse(stdout()))).toMatchObject({
        platform: 'darwin',
        serviceName: 'app.postbox.runner.shared-collab',
        filePath: join(out, 'app.postbox.runner.shared-collab.plist'),
        installed: true,
      });
      expect(lstatSync(join(out, 'app.postbox.runner.shared-collab.plist')).mode & 0o777).toBe(
        0o600,
      );
      expect(readFileSync(join(out, 'app.postbox.runner.shared-collab.plist'), 'utf8')).toContain(
        '<key>ExitTimeOut</key>\n  <integer>300</integer>',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('refuses symlinked service files and symlinked output directories via lstat', async () => {
    const { home, env } = enrolledHome();
    const out = tmpDir('out');
    const outside = tmpDir('outside');
    const { io, stdout, stderr, execCalls } = cliIo();
    try {
      const victim = join(outside, 'victim.service');
      writeFileSync(victim, 'do not touch\n');
      const link = join(out, 'postbox-runner-ios.service');
      symlinkSync(victim, link);
      const run = (args: string[]) =>
        runPostbox(['service', ...args, '--platform', 'linux', '--json'], env, io);
      // status flags the leaf as unsafe rather than following it.
      expect(await run(['status', '--output-dir', out])).toBe(0);
      expect(record(JSON.parse(stdout()))).toMatchObject({
        installed: false,
        unsafeServiceFile: true,
      });
      // install refuses and leaves the symlink (and its target) alone.
      expect(await run(['install', '--output-dir', out])).toBe(1);
      expect(stderr()).toContain('postbox: Unsafe service file');
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(victim, 'utf8')).toBe('do not touch\n');
      // uninstall refuses to unlink through the symlink.
      expect(await run(['uninstall', '--output-dir', out])).toBe(1);
      expect(stderr()).toContain('postbox: Unsafe service file');
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(victim, 'utf8')).toBe('do not touch\n');
      expect(execCalls).toEqual([]);
      // A symlinked --output-dir (ancestor) is rejected before anything is inspected or removed.
      const linkedDir = join(outside, 'linked');
      symlinkSync(out, linkedDir);
      expect(await run(['status', '--output-dir', linkedDir])).toBe(1);
      expect(stderr()).toContain('Unsafe service directory');
      expect(await run(['uninstall', '--output-dir', linkedDir])).toBe(1);
      expect(stderr()).toContain('Unsafe service directory');
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a config.json that is not an owner-private regular file', async () => {
    const home = tmpDir('home');
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, POSTBOX_HOME: home };
    try {
      writePrivateJson(join(home, 'config.json'), { scopeId: 'ios' });
      const good = cliIo();
      expect(
        await runPostbox(['service', 'status', '--platform', 'linux', '--json'], env, good.io),
      ).toBe(0);
      expect(record(JSON.parse(good.stdout()))).toMatchObject({ enrolled: true, scopeId: 'ios' });
      chmodSync(join(home, 'config.json'), 0o644);
      const loose = cliIo();
      expect(
        await runPostbox(['service', 'status', '--platform', 'linux', '--json'], env, loose.io),
      ).toBe(1);
      expect(loose.stderr()).toContain('0600');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('B1 opaque verification check IDs and effective policy', () => {
  const digestA = 'a'.repeat(64);
  const digestB = 'b'.repeat(64);
  const digestC = 'c'.repeat(64);

  it('resolves QA-only opaque check ID without affecting dev/reviewer or capabilities', () => {
    const qaOnlyRule: PlacementRule = {
      id: 'qa-synthetic-smoke',
      match: {
        labels: ['ui'],
        paths: ['ui/**'],
        roles: ['qa'],
      },
      requireChecks: ['synthetic.qa-browser-smoke'],
    };
    const validated = validatePlacementConfig({ rules: [qaOnlyRule] });
    expect(validated.rules).toEqual([qaOnlyRule]);

    expect(
      evaluatePlacementChecks(validated.rules, {
        issueLabels: ['ui'],
        paths: ['ui/app.ts'],
        role: 'qa',
      }),
    ).toEqual(['synthetic.qa-browser-smoke']);

    expect(
      evaluatePlacementChecks(validated.rules, {
        issueLabels: ['ui'],
        paths: ['ui/app.ts'],
        role: 'dev',
      }),
    ).toEqual([]);

    expect(
      evaluatePlacementChecks(validated.rules, {
        issueLabels: ['ui'],
        paths: ['ui/app.ts'],
        role: 'reviewer',
      }),
    ).toEqual([]);

    // Capability tags stay strictly separate from check IDs.
    expect(
      evaluatePlacementCapabilities(validated.rules, {
        issueLabels: ['ui'],
        paths: ['ui/app.ts'],
        role: 'qa',
      }),
    ).toEqual([]);
  });

  it('accepts arbitrary unknown opaque check IDs and rejects invalid IDs and malformed pins', () => {
    expect(MAX_REQUIRED_CHECKS).toBe(31);
    expect(MAX_CHECK_ID_LENGTH).toBe(128);
    expect(MAX_CHECK_PINS).toBe(64);
    expect(VERIFICATION_STAGES).toEqual(['work', 'review', 'qa']);

    // Arbitrary previously unknown opaque check ID (no hardcoded tool/lang/profile enum).
    const opaque = 'vendor-x/custom_profile:v9.4';
    expect(isValidCheckId(opaque)).toBe(true);
    expect(isValidCheckId('qa')).toBe(true);
    expect(
      validatePlacementConfig({
        policyVersion: 'policy-2026.1',
        rules: [
          {
            id: 'opaque-rule',
            match: { labels: ['any-label'] },
            requireChecks: [opaque],
          },
        ],
        checks: {
          [opaque]: {
            profileVersion: '2.0.0',
            profileDigest: digestA,
            inputsDigest: digestB,
            requiredCapabilities: ['custom-host'],
          },
        },
      }),
    ).toEqual({
      policyVersion: 'policy-2026.1',
      rules: [
        {
          id: 'opaque-rule',
          match: { labels: ['any-label'] },
          requireChecks: [opaque],
        },
      ],
      checks: {
        [opaque]: {
          profileVersion: '2.0.0',
          profileDigest: digestA,
          inputsDigest: digestB,
          requiredCapabilities: ['custom-host'],
        },
      },
    });

    // Invalid check IDs: empty, whitespace, control chars, over-length.
    for (const badId of [
      '',
      '   ',
      'has space',
      'tab\there',
      'ctrl\u0000char',
      'a'.repeat(129),
      42,
      null,
    ]) {
      expect(isValidCheckId(badId)).toBe(false);
      const err = caught(() =>
        validatePlacementConfig({
          rules: [{ id: 'bad', match: { labels: ['x'] }, requireChecks: [badId] }],
        }),
      );
      expect(err.code).toBe('INVALID_BODY');
      expect(err.message).toContain('placement.rules[0] (bad): requireChecks[0]');
    }

    // Duplicate check ID in a single rule rejects with INVALID_BODY.
    expectInvalid(
      {
        rules: [
          {
            id: 'dup-check',
            match: { labels: ['x'] },
            requireChecks: ['synthetic.a', 'synthetic.a'],
          },
        ],
      },
      'placement.rules[0] (dup-check)',
      /duplicates/,
    );

    // Empty requireChecks or over-limit rejects with INVALID_BODY.
    expectInvalid(
      { rules: [{ id: 'empty-checks', match: { labels: ['x'] }, requireChecks: [] }] },
      'placement.rules[0] (empty-checks)',
      'requireChecks must be a non-empty array',
    );
    expectInvalid(
      {
        rules: [
          {
            id: 'too-many-checks',
            match: { labels: ['x'] },
            requireChecks: Array.from({ length: 32 }, (_, i) => `chk-${i}`),
          },
        ],
      },
      'placement.rules[0] (too-many-checks)',
      'requireChecks exceeds the 31-check limit',
    );

    // Malformed checks pins: bad SHA-256 digest, uppercase digest, unknown/command fields, bad inputsDigest, reserved capability tag, non-object.
    for (const badPin of [
      { profileVersion: '1', profileDigest: 'not-a-digest' },
      { profileVersion: '1', profileDigest: 'A'.repeat(64) },
      { profileVersion: '1', profileDigest: digestA, inputsDigest: 'short' },
      { profileVersion: '1', profileDigest: digestA, command: ['echo', 'hi'] },
      { profileVersion: '1', profileDigest: digestA, script: 'rm -rf /' },
      { profileVersion: '1', profileDigest: digestA, unknownField: true },
      { profileVersion: '1', profileDigest: digestA, requiredCapabilities: ['qa'] },
      { profileVersion: '', profileDigest: digestA },
    ]) {
      const err = caught(() =>
        validatePlacementConfig({
          rules: [],
          checks: { 'synthetic.one': badPin },
        }),
      );
      expect(err.code).toBe('INVALID_BODY');
    }

    expect(caught(() => validatePlacementConfig({ rules: [], checks: [] })).code).toBe(
      'INVALID_BODY',
    );
    expect(
      caught(() => validatePlacementConfig({ rules: [], policyVersion: 'bad version' })).code,
    ).toBe('INVALID_BODY');
    expect(
      caught(() =>
        validatePlacementConfig({
          rules: [],
          checks: { constructor: { profileVersion: '1', profileDigest: digestA } },
        }),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caught(() =>
        validatePlacementConfig({
          rules: [],
          checks: JSON.parse(
            '{"__proto__":{"profileVersion":"1","profileDigest":"' + digestA + '"}}',
          ),
        }),
      ).code,
    ).toBe('INVALID_BODY');
  });

  it('derives a deterministic canonical effective verification policy with SHA-256 digest', () => {
    const configA = {
      policyVersion: 'v2.1',
      rules: [
        {
          id: 'qa-ui',
          match: { labels: ['ui'], roles: ['qa'] as PlacementRule['match']['roles'] },
          requireChecks: ['synthetic.qa-smoke'],
        },
        {
          id: 'work-core',
          match: { paths: ['core/**'], roles: ['dev'] as PlacementRule['match']['roles'] },
          requireChecks: ['synthetic.core-verify'],
        },
      ],
      checks: {
        'synthetic.qa-smoke': {
          profileVersion: '1.0',
          profileDigest: digestA,
          inputsDigest: digestB,
          requiredCapabilities: ['browser'],
        },
        'synthetic.core-verify': {
          profileVersion: '3.0',
          profileDigest: digestC,
        },
      },
    };
    const configB = {
      checks: {
        'synthetic.core-verify': {
          profileDigest: digestC,
          profileVersion: '3.0',
        },
        'synthetic.qa-smoke': {
          requiredCapabilities: ['browser'],
          inputsDigest: digestB,
          profileDigest: digestA,
          profileVersion: '1.0',
        },
      },
      rules: [
        {
          requireChecks: ['synthetic.qa-smoke'],
          match: { roles: ['qa'] as PlacementRule['match']['roles'], labels: ['ui'] },
          id: 'qa-ui',
        },
        {
          requireChecks: ['synthetic.core-verify'],
          match: { roles: ['dev'] as PlacementRule['match']['roles'], paths: ['core/**'] },
          id: 'work-core',
        },
      ],
      policyVersion: 'v2.1',
    };

    const policyA = deriveEffectiveVerificationPolicy(configA, {
      issueLabels: ['ui'],
      paths: ['core/mod.ts'],
    });
    const policyB = deriveEffectiveVerificationPolicy(configB, {
      issueLabels: ['ui'],
      paths: ['core/mod.ts'],
    });

    expect(policyA.policyVersion).toBe('v2.1');
    expect(policyA.policyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(policyA.policyDigest).toBe(policyB.policyDigest);
    expect(policyA.stageChecks).toEqual({
      work: ['synthetic.core-verify'],
      review: [],
      qa: ['synthetic.qa-smoke'],
    });

    // Changing any pinned field changes the policyDigest.
    const policyChanged = deriveEffectiveVerificationPolicy(
      { ...configA, policyVersion: 'v2.2' },
      { issueLabels: ['ui'], paths: ['core/mod.ts'] },
    );
    expect(policyChanged.policyDigest).not.toBe(policyA.policyDigest);

    // Mutating the input config after derivation cannot weaken the effective policy.
    configA.rules[0]!.requireChecks = [];
    configA.checks['synthetic.qa-smoke']!.profileDigest = '0'.repeat(64);
    expect(policyA.rules[0]?.requireChecks).toEqual(['synthetic.qa-smoke']);
    expect(policyA.checks['synthetic.qa-smoke']?.profileDigest).toBe(digestA);
  });

  it('merges checks monotonically and keeps stages strictly separable', () => {
    expect(mergeRequiredChecks(['pinned.a'], ['added.b', 'pinned.a', 'bad id', ''])).toEqual([
      'pinned.a',
      'added.b',
    ]);
    // Pinned checks are always preserved and valid additions are never dropped at 31.
    const fullPinned = Array.from({ length: 35 }, (_, i) => `mandatory.${i}`);
    expect(mergeRequiredChecks(fullPinned, ['extra.x'])).toEqual([...fullPinned, 'extra.x']);

    const policy = deriveEffectiveVerificationPolicy(
      {
        policyVersion: '1',
        rules: [
          {
            id: 'qa-only',
            match: { labels: ['needs-ui'], paths: ['web/**'], roles: ['qa'] },
            requireChecks: ['synthetic.qa-only'],
          },
          {
            id: 'work-only',
            match: { paths: ['engine/**'], roles: ['dev'] },
            requireChecks: ['synthetic.engine-work'],
          },
          {
            id: 'review-only',
            match: { paths: ['security/**'], roles: ['reviewer'] },
            requireChecks: ['synthetic.sec-review'],
          },
        ],
      },
      { issueLabels: ['needs-ui'], paths: [] },
    );

    // Later edits/empty labels/amendments cannot drop pinned QA check.
    expect(
      evaluateStageRequiredChecks(policy, {
        issueLabels: [],
        plannedPaths: [],
        actualPaths: [],
        stage: 'qa',
      }),
    ).toEqual(['synthetic.qa-only']);

    // Planned and actual paths can only ADD requirements for their own stage.
    expect(
      evaluateStageRequiredChecks(policy, {
        issueLabels: [],
        plannedPaths: ['engine/run.ts'],
        actualPaths: ['web/view.ts', 'security/auth.ts'],
        stage: 'work',
      }),
    ).toEqual(['synthetic.engine-work']);

    expect(
      evaluateStageRequiredChecks(policy, {
        issueLabels: [],
        plannedPaths: ['engine/run.ts'],
        actualPaths: ['web/view.ts', 'security/auth.ts'],
        stage: 'review',
      }),
    ).toEqual(['synthetic.sec-review']);

    expect(
      evaluateStageRequiredChecks(policy, {
        issueLabels: [],
        plannedPaths: ['engine/run.ts'],
        actualPaths: ['security/auth.ts'],
        stage: 'qa',
      }),
    ).toEqual(['synthetic.qa-only']);

    // Mutating policy.rules after admission cannot remove pinned stageChecks.
    policy.rules.length = 0;
    expect(
      evaluateStageRequiredChecks(policy, {
        issueLabels: [],
        plannedPaths: [],
        actualPaths: [],
        stage: 'qa',
      }),
    ).toEqual(['synthetic.qa-only']);
  });

  it('retains mandatory checks beyond 31 across matching rules and actual paths', () => {
    const releaseChecks = Array.from({ length: 31 }, (_, i) => `release.check-${i}`);
    const config = {
      policyVersion: 'overflow-1',
      rules: [
        {
          id: 'qa-release',
          match: { labels: ['release'], roles: ['qa'] as PlacementRule['match']['roles'] },
          requireChecks: releaseChecks,
        },
        {
          id: 'qa-restricted',
          match: {
            labels: ['restricted'],
            paths: ['restricted/**'],
            roles: ['qa'] as PlacementRule['match']['roles'],
          },
          requireChecks: ['mandatory.extra'],
        },
      ],
    };

    // Admission with both labels retains all 32 deduplicated mandatory checks.
    const policyBoth = deriveEffectiveVerificationPolicy(config, {
      issueLabels: ['release', 'restricted'],
      paths: [],
    });
    expect(policyBoth.stageChecks.qa).toHaveLength(32);
    expect(policyBoth.stageChecks.qa).toEqual([...releaseChecks, 'mandatory.extra']);
    expect(policyBoth.stageChecks.work).toEqual([]);
    expect(policyBoth.stageChecks.review).toEqual([]);

    // Admission with only release (31 checks), then actualPaths adding restricted/file, retains mandatory.extra.
    const policyReleaseOnly = deriveEffectiveVerificationPolicy(config, {
      issueLabels: ['release'],
      paths: [],
    });
    expect(policyReleaseOnly.stageChecks.qa).toHaveLength(31);
    const afterActualPath = evaluateStageRequiredChecks(policyReleaseOnly, {
      issueLabels: [],
      plannedPaths: [],
      actualPaths: ['restricted/file'],
      stage: 'qa',
    });
    expect(afterActualPath).toHaveLength(32);
    expect(afterActualPath).toEqual([...releaseChecks, 'mandatory.extra']);
    expect(
      evaluateStageRequiredChecks(policyReleaseOnly, {
        issueLabels: [],
        plannedPaths: ['restricted/file'],
        actualPaths: [],
        stage: 'work',
      }),
    ).toEqual([]);
  });
});
