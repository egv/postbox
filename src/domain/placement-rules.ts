import { createHash } from 'node:crypto';
import { PostboxError } from './errors';

/**
 * Declarative placement rules (feature 056 FR-001/FR-004): map GitHub issue
 * labels and repo-relative path globs onto the capability tags a task requires,
 * so platform-specific work (e.g. iOS/Xcode) can only be claimed by specialist
 * runners advertising those capabilities. Everything here is pure and bounded —
 * no I/O and no regex compiled from user input — so it is safe to evaluate at
 * issue admission, plan submission, and QA scheduling.
 */

/** The task roles a placement rule can gate; mirrors the pool's team roles. */
export type PlacementRole = 'pm' | 'dev' | 'reviewer' | 'qa';

export const PLACEMENT_ROLES = ['pm', 'dev', 'reviewer', 'qa'] as const;

export interface PlacementMatch {
  /** GitHub labels, compared case-insensitively against trimmed issue labels. */
  labels?: string[];
  /** Repo-relative glob patterns over POSIX paths (`**`, `*`, `?`). */
  paths?: string[];
  /** Conjunctive gate: when non-empty the rule only applies to these roles. */
  roles?: PlacementRole[];
}

export type VerificationStage = 'work' | 'review' | 'qa';

export const VERIFICATION_STAGES = ['work', 'review', 'qa'] as const;

export interface ApprovedVerificationCheckPin {
  profileVersion: string;
  profileDigest: string;
  inputsDigest?: string;
  requiredCapabilities?: string[];
}

export interface PlacementRule {
  id: string;
  match: PlacementMatch;
  requireCapabilities?: string[];
  requireChecks?: string[];
}

export interface PlacementConfig {
  rules: PlacementRule[];
  policyVersion?: string;
  checks?: Record<string, ApprovedVerificationCheckPin>;
}

export interface EffectivePolicyContext {
  issueLabels?: readonly string[];
  paths?: readonly string[];
}

export interface EffectiveVerificationPolicy {
  policyVersion: string;
  policyDigest: string;
  rules: PlacementRule[];
  checks: Record<string, ApprovedVerificationCheckPin>;
  stageChecks: Record<VerificationStage, string[]>;
}

export interface StageCheckEvaluationInput {
  issueLabels?: readonly string[];
  plannedPaths?: readonly string[];
  actualPaths?: readonly string[];
  stage: VerificationStage;
}

export interface PlacementEvaluationContext {
  issueLabels: readonly string[];
  paths: readonly string[];
  role: PlacementRole;
}

/** Why a capability-pinned task is waiting: no online, non-draining host advertises every tag. */
export interface CapabilityStarvationDiagnostic {
  required: string[];
  missing: string[];
  onlineHostsChecked: number;
}

/** Rule-derived capabilities carried on a run so later stages reuse the admission decision. */
export interface PlacementRunMetadata {
  issueLabels?: string[];
  planningCapabilities?: string[];
  qaCapabilities?: string[];
}

/** The slice of an online, non-draining host the starvation check needs. */
export interface PlacementHostCandidate {
  capabilities?: readonly string[];
}

export const MAX_PLACEMENT_RULES = 16;
/** Matches the 31-tag ceiling the runner-pool contract enforces on capability lists. */
export const MAX_CAPABILITY_TAGS = 31;
export const MAX_CAPABILITY_TAG_LENGTH = 64;
export const MAX_REQUIRED_CHECKS = 31;
export const MAX_CHECK_ID_LENGTH = 128;
export const MAX_CHECK_PINS = 64;
export const MAX_GLOB_PATTERN_LENGTH = 256;
/** Identical to the runner-pool capability tag contract, so rules can only name registrable tags. */
export const CAPABILITY_TAG_PATTERN = /^[A-Za-z0-9._:/-]+$/;
/** Opaque verification check identifier token pattern (no hardcoded tool/profile/language enum). */
export const CHECK_ID_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const MAX_POLICY_VERSION_LENGTH = 128;
const MAX_PROFILE_VERSION_LENGTH = 128;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const STAGE_TO_ROLE: Readonly<Record<VerificationStage, PlacementRole>> = {
  work: 'dev',
  review: 'reviewer',
  qa: 'qa',
};

/** Granted through role grants (pool-invites), never an arbitrary capability tag. */
const RESERVED_CAPABILITY_TAGS: readonly string[] = ['qa'];
const MAX_RULE_ID_LENGTH = 128;
const MAX_LABEL_LENGTH = 128;
const GLOBSTAR = '**';
// No /g flag: a global regex makes `.test()` stateful via lastIndex.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f]/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A string safe to echo in a validation message: control chars masked, bounded length. */
function printable(value: unknown): string {
  if (typeof value !== 'string') return typeof value;
  return value.replace(CONTROL_CHARS_GLOBAL, '?').slice(0, MAX_CAPABILITY_TAG_LENGTH);
}

/** True when `value` is one of the {@link PLACEMENT_ROLES}. */
export function isPlacementRole(value: unknown): value is PlacementRole {
  return typeof value === 'string' && (PLACEMENT_ROLES as readonly string[]).includes(value);
}

/**
 * A tag is valid when it is a 1..64 character safe token (the runner-pool
 * capability contract) and not the role-granted `qa`. Reserved `qa` is rejected
 * case-insensitively so `QA` cannot slip past as a look-alike tag.
 */
export function isValidCapabilityTag(tag: unknown): tag is string {
  return (
    typeof tag === 'string' &&
    tag.length >= 1 &&
    tag.length <= MAX_CAPABILITY_TAG_LENGTH &&
    CAPABILITY_TAG_PATTERN.test(tag) &&
    !RESERVED_CAPABILITY_TAGS.includes(tag.toLowerCase())
  );
}

/** True when `checkId` is a non-empty, bounded opaque verification check identifier. */
export function isValidCheckId(checkId: unknown): checkId is string {
  return (
    typeof checkId === 'string' &&
    checkId.length >= 1 &&
    checkId.length <= MAX_CHECK_ID_LENGTH &&
    CHECK_ID_PATTERN.test(checkId)
  );
}

function isSafeVersionToken(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= maxLength &&
    CHECK_ID_PATTERN.test(value)
  );
}

/**
 * Canonical repo-relative POSIX form of a path: trimmed, backslashes turned into
 * `/`, leading `/` and `./` dropped, duplicate slashes collapsed, and `.`/`..`
 * segments resolved lexically with anything above the repo root clamped to it.
 * `ios/../backend/api.ts` therefore becomes `backend/api.ts`, so a planner
 * cannot evade a `backend/**` rule by spelling the path from a sibling directory.
 */
export function normalizeRepoPath(rawPath: string): string {
  const segments: string[] = [];
  for (const segment of rawPath.trim().replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

/**
 * Single-segment glob match (`*` = zero or more chars, `?` = exactly one char).
 * The classic greedy scan with one saved backtrack point: every restart advances
 * the text by one, so the cost is bounded by |pattern| × |text| with no
 * exponential blow-up — the property that makes it ReDoS-safe.
 */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let starText = 0;
  while (t < text.length) {
    const pc = p < pattern.length ? pattern[p] : undefined;
    if (pc === '?') {
      p++;
      t++;
      continue;
    }
    if (pc === '*') {
      // A run of stars (including `**` inside a segment) behaves as one star.
      star = p++;
      starText = t;
      continue;
    }
    if (pc !== undefined && pc === text[t]) {
      p++;
      t++;
      continue;
    }
    if (star === -1) return false;
    p = star + 1;
    t = ++starText;
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/**
 * Pure, bounded glob match over normalized repo-relative POSIX paths. `**` as a
 * whole segment matches zero or more path segments; `*` and `?` never cross a
 * `/`. Matching runs as a bottom-up DP over (pattern segment × path segment)
 * with a tiny constant per cell, so work is proportional to the input sizes and
 * immune to the catastrophic backtracking a regex translation would allow.
 * An empty pattern or path never matches.
 */
export function matchGlob(pattern: string, candidatePath: string): boolean {
  const pat = normalizeRepoPath(pattern);
  const candidate = normalizeRepoPath(candidatePath);
  if (pat === '' || candidate === '') return false;
  const patternSegments = pat.split('/');
  const pathSegments = candidate.split('/');
  const m = patternSegments.length;
  const n = pathSegments.length;
  // reachable[i][j]: patternSegments[i..] matches pathSegments[j..].
  const reachable = new Uint8Array((m + 1) * (n + 1));
  const at = (i: number, j: number): number => i * (n + 1) + j;
  const cell = (i: number, j: number): number => reachable[at(i, j)] ?? 0;
  reachable[at(m, n)] = 1;
  for (let i = m - 1; i >= 0; i--) {
    const segment = patternSegments[i] ?? '';
    const globstar = segment === GLOBSTAR;
    if (globstar) reachable[at(i, n)] = cell(i + 1, n);
    for (let j = n - 1; j >= 0; j--) {
      if (globstar) {
        // Consume zero segments and move on, or consume one and stay on the `**`.
        reachable[at(i, j)] = cell(i + 1, j) || cell(i, j + 1);
      } else if (matchSegment(segment, pathSegments[j] ?? '')) {
        reachable[at(i, j)] = cell(i + 1, j + 1);
      }
    }
  }
  return cell(0, 0) === 1;
}

/** File extensions that mark an extensionless-directory token as a concrete file path. */
const KNOWN_EXTENSIONS = new Set([
  'c',
  'cc',
  'cfg',
  'cmake',
  'conf',
  'cpp',
  'cs',
  'css',
  'cts',
  'cxx',
  'dockerfile',
  'entitlements',
  'env',
  'fish',
  'fs',
  'go',
  'gradle',
  'graphql',
  'groovy',
  'h',
  'hh',
  'hpp',
  'htm',
  'html',
  'ini',
  'java',
  'js',
  'json',
  'jsx',
  'kt',
  'kts',
  'less',
  'lock',
  'm',
  'makefile',
  'md',
  'mdx',
  'mjs',
  'mm',
  'mts',
  'pch',
  'pbxproj',
  'php',
  'plist',
  'prisma',
  'proto',
  'ps1',
  'psm1',
  'py',
  'rb',
  'rs',
  'sass',
  'scala',
  'scss',
  'sh',
  'sql',
  'svelte',
  'sum',
  'svg',
  'swift',
  'tf',
  'toml',
  'ts',
  'tsx',
  'txt',
  'vue',
  'xcscheme',
  'xcworkspacedata',
  'xcodeproj',
  'xcworkspace',
  'xml',
  'yaml',
  'yml',
  'zsh',
]);

/** Extensionless files that are still unambiguous repo paths when named in prose. */
const KNOWN_FILENAMES = new Set(['dockerfile', 'gemfile', 'makefile', 'podfile', 'rakefile']);

/** Any `scheme://…` URL (stopped at whitespace or a backtick); its inner path is not a repo path. */
const URL_PATTERN = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s`]+/g;
/** Path tokens are made of filename characters only; everything else delimits. */
const NON_PATH_CHARS = /[^A-Za-z0-9._/+-]+/g;
/** Diff/bullet markers glued to the front and sentence dots glued to the back of a token. */
const LEADING_MARKERS = /^[+-]+/;
const TRAILING_DOTS = /\.+$/;
/** A markdown code span: a run of backticks, single-line content, the same run again. */
const CODE_SPAN = /(`+)([^\n]+?)\1/g;
/**
 * In prose a backslash is a path separator only before a letter or digit: a
 * markdown escape always precedes punctuation (`\_`, `\*`), so `ios\App.swift`
 * splits into a path while `my\_file.ts` is not turned into a bogus directory.
 * Inside a code span there are no escapes, so every backslash is a separator.
 */
const PROSE_BACKSLASH = /\\(?=[A-Za-z0-9])/g;
const CODE_BACKSLASH = /\\/g;

function hasKnownExtension(token: string): boolean {
  const name = token.slice(token.lastIndexOf('/') + 1).toLowerCase();
  if (KNOWN_FILENAMES.has(name)) return true;
  const dot = name.lastIndexOf('.');
  return dot !== -1 && dot < name.length - 1 && KNOWN_EXTENSIONS.has(name.slice(dot + 1));
}

/** Strip glued markers, then keep only tokens that name a file: a `/` or a known extension. */
function cleanToken(raw: string): string {
  return raw.replace(LEADING_MARKERS, '').replace(TRAILING_DOTS, '');
}

function isPathCandidate(token: string): boolean {
  return token !== '' && (token.includes('/') || hasKnownExtension(token));
}

/** A code-span piece and the separator that preceded it (`start` for the first piece). */
interface SpanPiece {
  text: string;
  separatedBy: 'start' | 'space' | 'punctuation';
}

/**
 * Split code-span content on punctuation/whitespace runs, remembering what
 * separated each piece: only whitespace may sit inside a spaced path, while a
 * comma (`backend/api.ts, ios/App.swift`) is always a list boundary.
 */
function splitSpanPieces(content: string): SpanPiece[] {
  const pieces: SpanPiece[] = [];
  let cursor = 0;
  let separatedBy: SpanPiece['separatedBy'] = 'start';
  for (const separator of content.matchAll(NON_PATH_CHARS)) {
    const start = separator.index ?? 0;
    const text = cleanToken(content.slice(cursor, start));
    if (text !== '') pieces.push({ text, separatedBy });
    const raw = separator[0] ?? '';
    separatedBy = /^\s+$/.test(raw) ? 'space' : 'punctuation';
    cursor = start + raw.length;
  }
  const tail = cleanToken(content.slice(cursor));
  if (tail !== '') pieces.push({ text: tail, separatedBy });
  return pieces;
}

/**
 * Deterministically extract candidate repo-relative file paths from free text
 * (issue titles/bodies, task titles/descriptions), with URLs ignored. Ordinary
 * prose is split into whitespace/punctuation-delimited tokens that contain `/`
 * or a known file extension. A backtick code span is read piece by piece: a file
 * piece (known extension) that follows bare fragments across whitespace closes
 * them into one path, so a path containing spaces (`ios/My App/Auth.swift`) or
 * Windows separators (`ios\App\Auth.swift`) survives intact, while a file list
 * (`backend/api.ts, ios/App.swift`) yields each file on its own and a command
 * line still gives up the path it mentions. Results are normalized and
 * deduplicated in first-seen order. Bare words and glob patterns are never
 * extracted.
 */
export function extractPathsFromText(text: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string): void => {
    const normalized = normalizeRepoPath(candidate);
    if (normalized === '' || seen.has(normalized)) return;
    seen.add(normalized);
    paths.push(normalized);
  };
  const pushToken = (raw: string): void => {
    const token = cleanToken(raw);
    if (isPathCandidate(token)) push(token);
  };
  const pushProse = (prose: string): void => {
    for (const token of prose.replace(PROSE_BACKSLASH, '/').split(NON_PATH_CHARS)) pushToken(token);
  };
  const pushCodeSpan = (content: string): void => {
    // Non-file pieces waiting for the file piece that completes a spaced path.
    const fragments: string[] = [];
    let open = false;
    const flush = (): void => {
      for (const fragment of fragments) pushToken(fragment);
      fragments.length = 0;
    };
    for (const piece of splitSpanPieces(content.replace(CODE_BACKSLASH, '/').trim())) {
      if (!open || piece.separatedBy !== 'space') flush();
      if (!hasKnownExtension(piece.text)) {
        // Not a file: either the spaced front of a path or just a word.
        fragments.push(piece.text);
        open = true;
        continue;
      }
      open = false;
      if (fragments.length === 0) {
        // A file on its own (also every member of a file list).
        pushToken(piece.text);
        continue;
      }
      const whole = [...fragments, piece.text].join(' ');
      const pathLike = fragments.some((fragment) => fragment.includes('/'));
      fragments.length = 0;
      if (pathLike) {
        // `ios/My App/Auth.swift`: one path that merely contains spaces.
        push(whole);
      } else {
        // Bare words before a file: a command over a path (`python scripts/train.py`)
        // or a spaced root-level file. Keep the file; keep the whole only when it
        // has path structure, so `npm run build.js` yields no bogus candidate.
        pushToken(piece.text);
        if (piece.text.includes('/')) push(whole);
      }
    }
    flush();
  };

  const cleaned = text.replace(URL_PATTERN, ' ');
  let cursor = 0;
  for (const span of cleaned.matchAll(CODE_SPAN)) {
    const start = span.index ?? 0;
    pushProse(cleaned.slice(cursor, start));
    pushCodeSpan(span[2] ?? '');
    cursor = start + span[0].length;
  }
  pushProse(cleaned.slice(cursor));
  return paths;
}

function isGlobPattern(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= MAX_GLOB_PATTERN_LENGTH &&
    !CONTROL_CHARS.test(value)
  );
}

function ruleRef(fieldPath: string, index: number, id: string | undefined): string {
  return `${fieldPath}.rules[${index}]${id === undefined ? '' : ` (${id})`}`;
}

function invalid(ref: string, reason: string): PostboxError {
  return new PostboxError('INVALID_BODY', `${ref}: ${reason}`);
}

/** A rule id is a non-empty, control-free string of bounded length, so it is safe to echo. */
function isRuleId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= MAX_RULE_ID_LENGTH &&
    !CONTROL_CHARS.test(value)
  );
}

function validateMatch(ref: string, value: unknown): PlacementMatch {
  if (!isPlainObject(value)) throw invalid(ref, 'match must be a mapping');
  const match: PlacementMatch = {};
  let hasCriterion = false;
  for (const [field, entry] of Object.entries(value)) {
    switch (field) {
      case 'labels': {
        if (!Array.isArray(entry)) throw invalid(ref, 'match.labels must be an array');
        const labels: string[] = [];
        for (const label of entry) {
          if (
            typeof label !== 'string' ||
            label.trim() === '' ||
            label.length > MAX_LABEL_LENGTH ||
            CONTROL_CHARS.test(label)
          ) {
            throw invalid(ref, 'match.labels must contain non-empty label strings');
          }
          if (!labels.includes(label.trim())) labels.push(label.trim());
        }
        if (labels.length > 0) {
          match.labels = labels;
          hasCriterion = true;
        }
        break;
      }
      case 'paths': {
        if (!Array.isArray(entry))
          throw invalid(ref, 'match.paths must be an array of glob patterns');
        const patterns: string[] = [];
        for (const pattern of entry) {
          if (!isGlobPattern(pattern)) {
            throw invalid(
              ref,
              `match.paths must contain non-empty glob patterns of at most ${MAX_GLOB_PATTERN_LENGTH} characters`,
            );
          }
          if (!patterns.includes(pattern.trim())) patterns.push(pattern.trim());
        }
        if (patterns.length > 0) {
          match.paths = patterns;
          hasCriterion = true;
        }
        break;
      }
      case 'roles': {
        if (!Array.isArray(entry) || entry.length === 0) {
          throw invalid(ref, 'match.roles must be a non-empty array when provided');
        }
        const roles: PlacementRole[] = [];
        for (const role of entry) {
          if (!isPlacementRole(role)) {
            throw invalid(
              ref,
              `match.roles must only contain ${PLACEMENT_ROLES.join(', ')} (got ${printable(role)})`,
            );
          }
          if (!roles.includes(role)) roles.push(role);
        }
        match.roles = roles;
        break;
      }
      default:
        throw invalid(ref, `unknown field in match: ${printable(field)}`);
    }
  }
  if (!hasCriterion) throw invalid(ref, 'match requires at least one labels or paths criterion');
  return match;
}

function validateCapabilityList(ref: string, fieldName: string, raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid(ref, `${fieldName} must be a non-empty array`);
  }
  if (raw.length > MAX_CAPABILITY_TAGS) {
    throw invalid(ref, `${fieldName} exceeds the ${MAX_CAPABILITY_TAGS}-tag limit`);
  }
  const require: string[] = [];
  for (const [tagIndex, tag] of raw.entries()) {
    if (
      typeof tag === 'string' &&
      tag.length <= MAX_CAPABILITY_TAG_LENGTH &&
      CAPABILITY_TAG_PATTERN.test(tag)
    ) {
      if (RESERVED_CAPABILITY_TAGS.includes(tag.toLowerCase())) {
        throw invalid(
          ref,
          `${fieldName}[${tagIndex}] "${printable(tag)}" is reserved for role grants`,
        );
      }
      if (!require.includes(tag)) require.push(tag);
      continue;
    }
    throw invalid(ref, `${fieldName}[${tagIndex}] is not a valid capability tag`);
  }
  return require;
}

function validateCheckIdList(ref: string, raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid(ref, 'requireChecks must be a non-empty array');
  }
  if (raw.length > MAX_REQUIRED_CHECKS) {
    throw invalid(ref, `requireChecks exceeds the ${MAX_REQUIRED_CHECKS}-check limit`);
  }
  const checks: string[] = [];
  for (const [checkIndex, checkId] of raw.entries()) {
    if (!isValidCheckId(checkId)) {
      throw invalid(ref, `requireChecks[${checkIndex}] is not a valid check id`);
    }
    if (checks.includes(checkId)) {
      throw invalid(ref, `requireChecks[${checkIndex}] duplicates "${printable(checkId)}"`);
    }
    checks.push(checkId);
  }
  return checks;
}

function validateCheckPin(
  fieldPath: string,
  checkId: string,
  value: unknown,
): ApprovedVerificationCheckPin {
  const ref = `${fieldPath}.checks[${printable(checkId)}]`;
  if (UNSAFE_OBJECT_KEYS.has(checkId) || !isValidCheckId(checkId)) {
    throw invalid(ref, 'invalid check id');
  }
  if (!isPlainObject(value)) {
    throw invalid(ref, 'check pin must be a mapping');
  }
  for (const field of Object.keys(value)) {
    if (
      field !== 'profileVersion' &&
      field !== 'profileDigest' &&
      field !== 'inputsDigest' &&
      field !== 'requiredCapabilities'
    ) {
      throw invalid(ref, `unknown field ${printable(field)}`);
    }
  }
  const { profileVersion, profileDigest, inputsDigest, requiredCapabilities } = value;
  if (!isSafeVersionToken(profileVersion, MAX_PROFILE_VERSION_LENGTH)) {
    throw invalid(ref, 'profileVersion must be a valid version token');
  }
  if (typeof profileDigest !== 'string' || !SHA256_HEX_PATTERN.test(profileDigest)) {
    throw invalid(ref, 'profileDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  const pin: ApprovedVerificationCheckPin = {
    profileVersion,
    profileDigest,
  };
  if (inputsDigest !== undefined) {
    if (typeof inputsDigest !== 'string' || !SHA256_HEX_PATTERN.test(inputsDigest)) {
      throw invalid(ref, 'inputsDigest must be a 64-character lowercase hex SHA-256 digest');
    }
    pin.inputsDigest = inputsDigest;
  }
  if (requiredCapabilities !== undefined) {
    pin.requiredCapabilities = validateCapabilityList(
      ref,
      'requiredCapabilities',
      requiredCapabilities,
    );
  }
  return pin;
}

function validateCheckPins(
  fieldPath: string,
  rawChecks: unknown,
): Record<string, ApprovedVerificationCheckPin> {
  if (!isPlainObject(rawChecks)) {
    throw new PostboxError('INVALID_BODY', `${fieldPath}.checks must be a mapping`);
  }
  const entries = Object.entries(rawChecks);
  if (entries.length > MAX_CHECK_PINS) {
    throw new PostboxError(
      'INVALID_BODY',
      `${fieldPath}.checks exceeds the ${MAX_CHECK_PINS}-check limit`,
    );
  }
  const sortedEntries = entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const checks: Record<string, ApprovedVerificationCheckPin> = {};
  for (const [checkId, pin] of sortedEntries) {
    checks[checkId] = validateCheckPin(fieldPath, checkId, pin);
  }
  return checks;
}

function validateRule(
  fieldPath: string,
  index: number,
  value: unknown,
  seenIds: Set<string>,
): PlacementRule {
  if (!isPlainObject(value))
    throw invalid(`${fieldPath}.rules[${index}]`, 'rule must be a mapping');
  const { id, match, requireCapabilities, requireChecks } = value;
  if (!isRuleId(id)) {
    throw invalid(
      `${fieldPath}.rules[${index}]`,
      `id must be a non-empty string of at most ${MAX_RULE_ID_LENGTH} characters`,
    );
  }
  const ref = ruleRef(fieldPath, index, id);
  for (const field of Object.keys(value)) {
    if (
      field !== 'id' &&
      field !== 'match' &&
      field !== 'requireCapabilities' &&
      field !== 'requireChecks'
    ) {
      throw invalid(ref, `unknown field in rule: ${printable(field)}`);
    }
  }
  if (seenIds.has(id)) throw invalid(ref, 'duplicate rule id');
  seenIds.add(id);
  const hasCapabilities =
    Object.hasOwn(value, 'requireCapabilities') && requireCapabilities !== undefined;
  const hasChecks = Object.hasOwn(value, 'requireChecks') && requireChecks !== undefined;
  if (!hasCapabilities && !hasChecks) {
    throw invalid(ref, 'requireCapabilities must be a non-empty array');
  }
  const rule: PlacementRule = { id, match: validateMatch(ref, match) };
  if (hasCapabilities) {
    rule.requireCapabilities = validateCapabilityList(
      ref,
      'requireCapabilities',
      requireCapabilities,
    );
  }
  if (hasChecks) {
    rule.requireChecks = validateCheckIdList(ref, requireChecks);
  }
  return rule;
}

/**
 * Validate an arbitrary parsed `placement` value into a {@link PlacementConfig}:
 * at most {@link MAX_PLACEMENT_RULES} rules with unique non-empty ids, each with
 * a non-empty `labels`/`paths` criterion (and a valid non-empty `roles` gate when
 * present), and a non-empty list of valid, non-reserved capability tags. Unknown
 * fields are rejected so a typo such as `role:` can never silently widen a rule
 * to every role. Throws a typed {@link PostboxError} (`INVALID_BODY`) naming the
 * offending rule index, id, and reason.
 */
export function validatePlacementConfig(value: unknown, fieldPath = 'placement'): PlacementConfig {
  if (!isPlainObject(value)) {
    throw new PostboxError('INVALID_BODY', `${fieldPath} must be a mapping with a rules array`);
  }
  for (const field of Object.keys(value)) {
    if (field !== 'rules' && field !== 'policyVersion' && field !== 'checks') {
      throw new PostboxError('INVALID_BODY', `${fieldPath}: unknown field ${printable(field)}`);
    }
  }
  const rawRules = value.rules;
  if (!Array.isArray(rawRules)) {
    throw new PostboxError('INVALID_BODY', `${fieldPath}.rules must be an array`);
  }
  const seenIds = new Set<string>();
  const rules: PlacementRule[] = [];
  for (const [index, rule] of rawRules.entries()) {
    // Name the first over-limit rule (and its id when well-formed), not just the list.
    if (index >= MAX_PLACEMENT_RULES) {
      const id = isPlainObject(rule) && isRuleId(rule.id) ? rule.id : undefined;
      throw invalid(ruleRef(fieldPath, index, id), `exceeds the ${MAX_PLACEMENT_RULES}-rule limit`);
    }
    rules.push(validateRule(fieldPath, index, rule, seenIds));
  }
  const config: PlacementConfig = { rules };
  if (Object.hasOwn(value, 'policyVersion') && value.policyVersion !== undefined) {
    if (!isSafeVersionToken(value.policyVersion, MAX_POLICY_VERSION_LENGTH)) {
      throw new PostboxError(
        'INVALID_BODY',
        `${fieldPath}.policyVersion must be a valid version token`,
      );
    }
    config.policyVersion = value.policyVersion;
  }
  if (Object.hasOwn(value, 'checks') && value.checks !== undefined) {
    config.checks = validateCheckPins(fieldPath, value.checks);
  }
  return config;
}

/**
 * The deduplicated union of `requireCapabilities` across every rule that matches
 * the context, capped at {@link MAX_CAPABILITY_TAGS}. `match.roles` is a
 * conjunctive gate; `labels` and `paths` are disjunctive, so a rule carrying
 * both fires for a labeled issue even when the task names no path, and for an
 * unlabeled task whose path matches. Rules without a criterion never match.
 */
function normalizeEvaluationContext(context: PlacementEvaluationContext): {
  labels: Set<string>;
  paths: string[];
  role: PlacementRole;
} {
  const labels = new Set<string>();
  for (const label of context.issueLabels) {
    const normalized = label.trim().toLowerCase();
    if (normalized !== '') labels.add(normalized);
  }
  const paths: string[] = [];
  for (const path of context.paths) {
    const normalized = normalizeRepoPath(path);
    if (normalized !== '') paths.push(normalized);
  }
  return { labels, paths, role: context.role };
}

function ruleMatchesContext(
  rule: PlacementRule,
  labels: ReadonlySet<string>,
  paths: readonly string[],
  role: PlacementRole,
): boolean {
  if (rule.match.roles && rule.match.roles.length > 0 && !rule.match.roles.includes(role)) {
    return false;
  }
  const ruleLabels = rule.match.labels ?? [];
  const rulePaths = rule.match.paths ?? [];
  if (ruleLabels.length === 0 && rulePaths.length === 0) return false;
  const labelMatched = ruleLabels.some((label) => labels.has(label.trim().toLowerCase()));
  if (labelMatched) return true;
  return paths.some((path) => rulePaths.some((glob) => matchGlob(glob, path)));
}

export function evaluatePlacementCapabilities(
  rules: readonly PlacementRule[],
  context: PlacementEvaluationContext,
): string[] {
  const { labels, paths, role } = normalizeEvaluationContext(context);
  const required: string[] = [];
  for (const rule of rules) {
    if (required.length >= MAX_CAPABILITY_TAGS) break;
    if (!ruleMatchesContext(rule, labels, paths, role)) continue;
    for (const tag of rule.requireCapabilities ?? []) {
      if (!required.includes(tag) && required.length < MAX_CAPABILITY_TAGS) required.push(tag);
    }
  }
  return required;
}

/**
 * Complete deduplicated union of `requireChecks` across every matching rule for
 * the context, strictly separate from capability tags. Per-rule validation
 * enforces {@link MAX_REQUIRED_CHECKS}; aggregation never truncates mandatory
 * checks across rules.
 */
export function evaluatePlacementChecks(
  rules: readonly PlacementRule[],
  context: PlacementEvaluationContext,
): string[] {
  const { labels, paths, role } = normalizeEvaluationContext(context);
  const required: string[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (!ruleMatchesContext(rule, labels, paths, role)) continue;
    for (const checkId of rule.requireChecks ?? []) {
      if (!seen.has(checkId)) {
        seen.add(checkId);
        required.push(checkId);
      }
    }
  }
  return required;
}

/**
 * Monotonically merge pinned mandatory check IDs with additionally discovered
 * check IDs. Retains the complete deduplicated union with pinned mandatory
 * checks first so neither admission gates nor path-derived additions are ever
 * silently truncated.
 */
export function mergeRequiredChecks(
  pinned: readonly string[],
  added?: readonly string[],
): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const checkId of pinned) {
    if (isValidCheckId(checkId) && !seen.has(checkId)) {
      seen.add(checkId);
      merged.push(checkId);
    }
  }
  for (const checkId of Array.isArray(added) ? added : []) {
    if (isValidCheckId(checkId) && !seen.has(checkId)) {
      seen.add(checkId);
      merged.push(checkId);
    }
  }
  return merged;
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, normalize(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

/**
 * Derive a deterministic, version- and SHA-256-digest-pinned effective
 * verification policy from a placement config and admission context. The
 * returned policy is deep-cloned so later mutations to the input config cannot
 * weaken mandatory checks.
 */
export function deriveEffectiveVerificationPolicy(
  config: PlacementConfig,
  context: EffectivePolicyContext = {},
): EffectiveVerificationPolicy {
  const validated = validatePlacementConfig(config);
  const policyVersion = validated.policyVersion ?? '1';
  const checks = validated.checks ?? {};
  const issueLabels = context.issueLabels ?? [];
  const paths = context.paths ?? [];
  const stageChecks: Record<VerificationStage, string[]> = {
    work: evaluatePlacementChecks(validated.rules, { issueLabels, paths, role: 'dev' }),
    review: evaluatePlacementChecks(validated.rules, { issueLabels, paths, role: 'reviewer' }),
    qa: evaluatePlacementChecks(validated.rules, { issueLabels, paths, role: 'qa' }),
  };
  const policyDigest = createHash('sha256')
    .update(
      canonicalJson({
        policyVersion,
        rules: validated.rules,
        checks,
        stageChecks,
      }),
    )
    .digest('hex');
  return {
    policyVersion,
    policyDigest,
    rules: validated.rules,
    checks,
    stageChecks,
  };
}

/**
 * Evaluate required check IDs for a single stage using a pinned effective
 * policy. Pinned admission checks for the stage are always preserved; planned
 * and actual paths can only add checks for that stage and never leak across
 * separable stages.
 */
export function evaluateStageRequiredChecks(
  policy: EffectiveVerificationPolicy,
  input: StageCheckEvaluationInput,
): string[] {
  const role = STAGE_TO_ROLE[input.stage];
  const pinned = policy.stageChecks[input.stage] ?? [];
  const paths = [...(input.plannedPaths ?? []), ...(input.actualPaths ?? [])];
  const added = evaluatePlacementChecks(policy.rules, {
    issueLabels: input.issueLabels ?? [],
    paths,
    role,
  });
  return mergeRequiredChecks(pinned, added);
}

/**
 * Union rule-derived capabilities with the planner's own `requiredCapabilities`:
 * deduplicated, first-seen order with rule tags first, capped at
 * {@link MAX_CAPABILITY_TAGS} so the cap can never evict a rule requirement.
 * A planner may add stricter requirements but never strip a rule's. Rule tags
 * are trusted (validated when the config loaded); planner tags are untrusted
 * output and only valid, non-reserved tags are merged in.
 */
export function mergeRequiredCapabilities(
  ruleCapabilities: readonly string[],
  plannerCapabilities?: readonly string[],
): string[] {
  const merged: string[] = [];
  for (const tag of ruleCapabilities) {
    if (!merged.includes(tag) && merged.length < MAX_CAPABILITY_TAGS) merged.push(tag);
  }
  for (const tag of Array.isArray(plannerCapabilities) ? plannerCapabilities : []) {
    if (isValidCapabilityTag(tag) && !merged.includes(tag) && merged.length < MAX_CAPABILITY_TAGS) {
      merged.push(tag);
    }
  }
  return merged;
}

/**
 * Diagnose capability starvation: `null` when nothing is required or any online,
 * non-draining host advertises every required tag. Otherwise `missing` is the
 * full required set when no host was checked (or none matched even one tag),
 * else the subset the closest host still lacks — the host missing the fewest
 * tags, first host winning ties — so operators see whether the specialist is
 * merely missing a tag or entirely absent.
 */
export function evaluateCapabilityStarvation(
  required: readonly string[],
  eligibleOnlineHosts: readonly PlacementHostCandidate[],
): CapabilityStarvationDiagnostic | null {
  const needed: string[] = [];
  for (const tag of required) {
    const normalized = tag.trim();
    if (normalized !== '' && !needed.includes(normalized)) needed.push(normalized);
  }
  if (needed.length === 0) return null;
  let closestMissing: string[] | null = null;
  for (const host of eligibleOnlineHosts) {
    const advertised = host.capabilities ?? [];
    const missing = needed.filter((tag) => !advertised.includes(tag));
    if (missing.length === 0) return null;
    if (
      missing.length < needed.length &&
      (closestMissing === null || missing.length < closestMissing.length)
    ) {
      closestMissing = missing;
    }
  }
  return {
    required: [...needed],
    missing: closestMissing === null ? [...needed] : closestMissing,
    onlineHostsChecked: eligibleOnlineHosts.length,
  };
}

/** The operator-facing wait reason for a starved task, e.g. `Waiting on specialist host (missing: macos, xcode)`. */
export function formatCapabilityStarvationDetail(
  diagnostic: CapabilityStarvationDiagnostic,
): string {
  return `Waiting on specialist host (missing: ${diagnostic.missing.join(', ')})`;
}
