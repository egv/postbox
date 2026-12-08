import { createHash } from 'node:crypto';
import { redactSecrets, scanTextForSecrets } from './secret-guard';
import type { SecretDetection, SecretGuardOptions } from './secret-guard';
import type { FindingSeverity, RedFlagAdvisory, RedFlagCode, ReviewFinding } from './wave1-types';

export interface DiffChangedFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied';
  addedLines?: number;
}

interface DiffLine {
  number: number;
  text: string;
  kind: 'added' | 'removed' | 'context';
}

interface DiffFile {
  path: string;
  added: boolean;
  deleted: boolean;
  hunks: DiffLine[][];
}

interface Hunk {
  oldRemaining: number;
  newRemaining: number;
  nextLine: number;
}

type DiffEvent =
  | { kind: 'file'; path: string; added: boolean; deleted: boolean }
  | { kind: 'hunk'; path: string }
  | { kind: 'line'; line: DiffLine };

const hunkHeader = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const gitEscapes: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
};

function diffPath(field: string, prefix = 'b/'): string | null {
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(field)?.[1];
  const path =
    quoted === undefined
      ? (field.split('\t', 1)[0] ?? '')
      : Buffer.concat(
          [...quoted.matchAll(/\\([0-7]{3}|.)|([^\\]+)/g)].map((part) => {
            const escape = part[1];
            if (escape === undefined) return Buffer.from(part[2] ?? '');
            if (escape.length === 3) return Buffer.from([Number.parseInt(escape, 8)]);
            return Buffer.from(gitEscapes[escape] ?? escape);
          }),
        ).toString('utf8');
  if (!path || path === '/dev/null') return null;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function newFilePath(header: string): string | null {
  // Empty new files and new binary files can omit the +++ header.
  const quoted = /^diff --git "(?:[^"\\]|\\.)*" ("(?:[^"\\]|\\.)*")$/.exec(header)?.[1];
  const sharedPath = /^diff --git a\/(.+) b\/\1$/.exec(header)?.[1];
  return diffPath(quoted ?? (sharedPath ? `b/${sharedPath}` : ''));
}

function diffParser(): (line: string) => DiffEvent | undefined {
  let header: string | null = null;
  let oldPath: string | null = null;
  let filePath: string | null = null;
  let hunk: Hunk | undefined;
  let added = false;

  function fileEvent(path: string | null, deleted = false): DiffEvent | undefined {
    if (path === null) return undefined;
    return { kind: 'file', path, added, deleted };
  }

  return (line) => {
    const prefix = line[0];
    if (hunk) {
      if (prefix === '\\') return;
      let diffLine: DiffLine | undefined;
      if (prefix === '-' && hunk.oldRemaining > 0) {
        diffLine = {
          number: Math.max(hunk.nextLine, 1),
          text: line.slice(1),
          kind: 'removed',
        };
        hunk.oldRemaining--;
      } else if (
        hunk.newRemaining > 0 &&
        (prefix === '+' || (prefix === ' ' && hunk.oldRemaining > 0))
      ) {
        diffLine = {
          number: hunk.nextLine++,
          text: line.slice(1),
          kind: prefix === '+' ? 'added' : 'context',
        };
        hunk.newRemaining--;
        if (prefix === ' ') hunk.oldRemaining--;
      }
      if (diffLine) {
        if (hunk.oldRemaining === 0 && hunk.newRemaining === 0) hunk = undefined;
        return { kind: 'line', line: diffLine };
      }
      hunk = undefined;
    }

    if (line.startsWith('diff --git ')) {
      header = line;
      oldPath = null;
      filePath = null;
      added = false;
    } else if (line.startsWith('new file mode ')) {
      added = true;
      if (header !== null) return fileEvent(newFilePath(header));
    } else if (line.startsWith('--- ')) {
      oldPath = diffPath(line.slice(4), 'a/');
      added = oldPath === null;
      filePath = null;
    } else if (line.startsWith('+++ ')) {
      const path = diffPath(line.slice(4));
      filePath = path ?? oldPath;
      return fileEvent(filePath, path === null);
    } else if (filePath !== null && line.startsWith('@@ ')) {
      const match = hunkHeader.exec(line);
      if (!match) return;
      hunk = {
        oldRemaining: Number(match[1] ?? 1),
        newRemaining: Number(match[3] ?? 1),
        nextLine: Number(match[2]),
      };
      return { kind: 'hunk', path: filePath };
    }
  };
}

function parseDiff(diffText: string): Map<string, DiffFile> {
  const files = new Map<string, DiffFile>();
  const parseLine = diffParser();
  let hunk: DiffLine[] | undefined;
  for (const line of diffText.split(/\r?\n/)) {
    const event = parseLine(line);
    if (event?.kind === 'file') {
      const { path, added, deleted } = event;
      const existing = files.get(path);
      if (existing) {
        existing.added ||= added;
        existing.deleted = deleted;
      } else {
        files.set(path, { path, added, deleted, hunks: [] });
      }
    } else if (event?.kind === 'hunk') {
      hunk = [];
      files.get(event.path)?.hunks.push(hunk);
    } else if (event?.kind === 'line') {
      hunk?.push(event.line);
    }
  }
  return files;
}

function* scanAddedBlock(
  lines: readonly DiffLine[],
  options?: SecretGuardOptions,
): Generator<SecretDetection, void> {
  const first = lines[0];
  if (!first) return;
  const text = lines.map((line) => line.text).join('\n');
  for (const match of scanTextForSecrets(text, options)) {
    yield { ...match, line: first.number + match.line - 1 };
  }
}

function* scanAddedHunkSecrets(
  hunk: DiffLine[],
  options?: SecretGuardOptions,
): Generator<SecretDetection, void> {
  const lines: DiffLine[] = [];
  for (const line of hunk) {
    if (line.kind === 'context' && lines.length) {
      yield* scanAddedBlock(lines, options);
      lines.length = 0;
    }
    if (line.kind === 'added') lines.push(line);
  }
  yield* scanAddedBlock(lines, options);
}

export async function findAddedDiffSecret(
  diffLines: AsyncIterable<string>,
  options?: SecretGuardOptions,
): Promise<(SecretDetection & { filePath: string }) | undefined> {
  const parseLine = diffParser();
  // Keep enough complete lines to match a registered literal that crosses batches.
  const overlap =
    options?.literalSecrets?.reduce(
      (max, literal) => Math.max(max, literal.split('\n').length - 1),
      0,
    ) ?? 0;
  const batchSize = 64 * 1024;
  let filePath = '';
  let lines: DiffLine[] = [];
  let size = 0;

  function scanBatch(retain = 0) {
    const detection = size > 0 ? scanAddedBlock(lines, options).next().value : undefined;
    lines = retain ? lines.slice(-retain) : [];
    size = 0;
    if (detection) return { ...detection, filePath: redactSecrets(filePath, options).redactedText };
  }

  for await (const raw of diffLines) {
    const event = parseLine(raw);
    if (!event) continue;
    if (event.kind !== 'line' || event.line.kind === 'context') {
      const detection = scanBatch();
      if (detection) return detection;
      if (event.kind === 'hunk') filePath = event.path;
    } else if (event.line.kind === 'added') {
      lines.push(event.line);
      size += event.line.text.length + 1;
      if (size >= batchSize) {
        const detection = scanBatch(overlap);
        if (detection) return detection;
      }
    }
  }
  return scanBatch();
}

const testLocation =
  /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/]+$|_test\.(?:go|py)$|(?:^|\/)test_[^/]+\.py$/i;
const sourceExtension = /\.(?:[cm]?[jt]sx?|go|py|rs|java|kt|cs|c|cpp|cc|swift|rb|php)$/i;
const declaration = /\.d\.[cm]?ts$/i;
const testControl =
  /\.(?:skip|only)\b|\b(?:xit|xdescribe|xtest)\s*\(|\b\w+\.(?:Skip|Skipf|SkipNow)\s*\(|@pytest\s*\.\s*mark\s*\.\s*skip(?:if)?\b/;
const rustIgnore = /^\s*#\s*\[\s*ignore\s*(?:=|\])/;
const suppressionComment =
  /(?:\/\/|\/\*|^\s*\*|#)\s*(@ts-ignore|@ts-expect-error|eslint-disable(?:-next-line|-line)?|nolint)\b(.*)/;
const credential =
  /\b(?:sk-(?:ant|proj)-[\w-]{16,}|ghp_[a-z0-9]{20,}|github_pat_\w{20,}|AKIA[A-Z0-9]{16}|xoxb-[a-z0-9-]{12,})\b|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/i;
const envFile = /(?:^|\/)\.env(?:\.[^/]+)?$/;
const envAssignment = /^\s*(?:export\s+)?([a-z_]\w*)\s*=\s*(.*)$/i;
const secretEnvKey = /(?:^|_)(?:token|secret|key|password|passwd|credentials?)(?:_|$)/i;
const closure =
  /\b(?:clos(?:e|es|ed)|fix(?:es|ed)?|resolv(?:e|es|ed))\s+(?:[\w.-]+\/[\w.-]+)?#\d+\b/i;

const explanations: Record<RedFlagCode, string> = {
  SKIPPED_OR_FOCUSED_TEST:
    'Added a test directive that can exclude other tests or skip verification.',
  TYPE_OR_LINT_SUPPRESSION: 'Added a suppression for a type or lint check.',
  EMPTY_CATCH_OR_SWALLOWED_ERROR: 'Added an empty catch block that can swallow an error.',
  NEW_SOURCE_WITHOUT_TESTS:
    'Added production source without any added or modified test lines in the diff.',
  SUSPECTED_SECRET_LITERAL:
    'Added a value that matches a credential pattern or is assigned to a sensitive environment variable.',
  SECRET_LEAK_DETECTED:
    'Detected a confirmed credential or secret token in added lines (redacted by SecretGuard).',
  UNSAFE_CLOSURE_KEYWORD:
    'Added a GitHub issue closure keyword. Use an ordinary reference until final delivery.',
  CUSTOM_QUALITY_CHECK_WARNING: 'Custom quality check warning.',
};

function suppressesChecks(text: string): boolean {
  const match = suppressionComment.exec(text);
  if (!match) return false;
  if (match[1] !== '@ts-expect-error') return true;
  const reason = /^\s*(?:--|:)\s*(.*?)\s*(?:\*\/)?\s*$/.exec(match[2] ?? '')?.[1];
  return !reason || !/\p{L}{3}/u.test(reason) || /^(?:todo|fixme|tbd|ignore)[.!]?$/i.test(reason);
}

function containsSecret(path: string, text: string): boolean {
  if (credential.test(text)) return true;
  if (!envFile.test(path)) return false;
  const assignment = envAssignment.exec(text);
  const key = assignment?.[1];
  const value = assignment?.[2]?.trim();
  return (
    !!key &&
    !!value &&
    secretEnvKey.test(key) &&
    !/^(?:#|["']{2}(?:\s|$)|"?\$(?:\{|[a-z_]))/i.test(value)
  );
}

// Match empty catch blocks before other tokens, and consume comments and strings as units.
const catchTokens =
  /\b(?<empty>catch(?:\s*\([^()]*\))?\s*\{(?:\s|\/\/[^\n]*|\/\*(?:[^*]|\*(?!\/))*\*\/)*\})|\/\/[^\n]*|\/\*(?:[^*]|\*(?!\/))*\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/g;

function addedEmptyCatches(hunk: DiffLine[]): Set<number> {
  const lines = new Set<number>();
  if (!hunk.some(({ text }) => text.includes('catch'))) return lines;
  hunk = hunk.filter(({ kind }) => kind !== 'removed');
  const text = hunk.map((line) => line.text).join('\n');

  let offset = 0;
  let lineIndex = 0;
  for (const match of text.matchAll(catchTokens)) {
    if (!match.groups?.empty) continue;
    const end = match.index + match[0].length;
    let line = hunk[lineIndex];
    while (line && offset < end) {
      const nextOffset = offset + line.text.length + 1;
      if (line.kind === 'added' && nextOffset > match.index) {
        lines.add(line.number);
        break;
      }
      offset = nextOffset;
      line = hunk[++lineIndex];
    }
  }
  return lines;
}

// Count only recognized assertion syntax. Consume comments and strings before
// assertion-like text inside them can affect the delta.
const assertionTokens =
  /(?<assertion>\b(?:expect(?:TypeOf)?(?:\.\w+)?|assert(?:\.\w+)*|assert[A-Z]\w*|require\.[A-Z]\w*|\w+\.(?:Errorf?|Fatalf?))\s*\(|\b(?:debug_)?assert(?:_\w+)?!\s*[(\[]|\bassert\s+(?=\S))|\/\/.*|#(?!\[).*|\/\*.*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g;

function assertionCount(text: string): number {
  let count = 0;
  for (const token of text.matchAll(assertionTokens)) {
    if (token.groups?.assertion) count++;
  }
  return count;
}

function netRemovedChecks(
  lines: DiffLine[],
  countChecks: (text: string) => number,
): { count: number; firstRemoved: DiffLine } | undefined {
  let count = 0;
  let firstRemoved: DiffLine | undefined;
  for (const line of lines) {
    if (line.kind !== 'removed') continue;
    const removed = countChecks(line.text);
    if (removed > 0) firstRemoved ??= line;
    count += removed;
  }
  if (!firstRemoved) return;
  for (const line of lines) {
    if (line.kind === 'added') count -= countChecks(line.text);
  }
  if (count > 0) return { count, firstRemoved };
}

const tsconfig = /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/i;
const workflow = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;
const eslintConfig = /(?:^|\/)(?:\.eslintrc(?:\.[^/]+)?|eslint\.config\.[^/]+)$/i;
const hook = /(?:^|\/)\.husky\//;
const disabledTsCheck =
  /"(strict|strict[A-Z]\w*|alwaysStrict|exactOptionalPropertyTypes|noImplicit\w+|noUncheckedIndexedAccess|noUnusedLocals|noUnusedParameters|useUnknownInCatchVariables)"\s*:\s*false\b/;
const disabledWorkflowGate =
  /^\s*(?:-\s*)?(?:(continue-on-error)\s*:\s*true|(if)\s*:\s*false)\s*(?:#|$)/;
const disabledLintRule = /(?:^|[\s{,])["']?([@\w/-]+)["']?\s*:\s*(?:\[\s*)?(?:["']off["']|0\b)/;
const verificationCommand =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck|check)(?=\s|$)|(?:npx|pnpm\s+exec)\s+(?:lint-staged|eslint|vitest|tsc)\b|(?:go|cargo)\s+test\b|pytest\b|pre-commit\s+run\b|lint-staged\b)/;
const gateSettings = [
  { file: tsconfig, disabled: disabledTsCheck, message: 'Turned off a TypeScript check.' },
  { file: workflow, disabled: disabledWorkflowGate, message: 'Made a CI check optional.' },
  { file: eslintConfig, disabled: disabledLintRule, message: 'Turned off an ESLint rule.' },
];

function weakenedGate(file: DiffFile): { line: number; message: string } | undefined {
  const { path, hunks } = file;
  if (hook.test(path)) {
    const removed = netRemovedChecks(hunks.flat(), (text) =>
      !/^\s*#/.test(text) && verificationCommand.test(text) ? 1 : 0,
    );
    if (removed)
      return {
        line: removed.firstRemoved.number,
        message: 'Removed a verification command from a Git hook.',
      };
    return;
  }

  const setting = gateSettings.find(({ file }) => file.test(path));
  if (!setting) return;

  const previouslyDisabled = new Set<string>();
  const added: { key: string; line: number }[] = [];
  for (const hunk of hunks) {
    for (const line of hunk) {
      if (line.kind === 'context' || /^\s*(?:\/\/|\/\*|#)/.test(line.text)) continue;
      const match = setting.disabled.exec(line.text);
      const key = match?.[1] ?? match?.[2];
      if (!key) continue;
      if (line.kind === 'removed') previouslyDisabled.add(key);
      else added.push({ key, line: line.number });
    }
  }
  const newlyDisabled = added.find(({ key }) => !previouslyDisabled.has(key));
  if (newlyDisabled) return { line: newlyDisabled.line, message: setting.message };
}

const redacted = '[credential redacted]';
const redactionMarkers = /^\[REDACTED:[a-z_]+\](?: \[REDACTED:[a-z_]+\])*$/;

export function scanDiffForRedFlags(
  diffText: string,
  changedFiles: readonly DiffChangedFile[] = [],
  options?: SecretGuardOptions,
): RedFlagAdvisory[] {
  const diffs = parseDiff(diffText);
  const findings: RedFlagAdvisory[] = [];
  const newSource = new Set<string>();
  const testHunks = new Set<string>();
  let testsChanged = false;

  function noteNewSource(path: string): void {
    if (
      path.startsWith('src/') &&
      sourceExtension.test(path) &&
      !declaration.test(path) &&
      !testLocation.test(path)
    ) {
      newSource.add(path);
    }
  }

  for (const file of diffs.values()) {
    const { path, added, deleted, hunks } = file;
    const filePath = redactSecrets(path, options).redactedText;
    const isTest = testLocation.test(path);
    const isRust = path.endsWith('.rs');
    if (added) noteNewSource(path);
    if (isTest && hunks.length > 0) testHunks.add(path);

    for (const hunk of hunks) {
      const emptyCatches = addedEmptyCatches(hunk);
      const secrets = new Map<number, Set<string>>();
      let mayContainSecretContinuation = false;
      for (const { line, ruleId } of scanAddedHunkSecrets(hunk, options)) {
        const rules = secrets.get(line) ?? new Set<string>();
        rules.add(ruleId);
        secrets.set(line, rules);
        mayContainSecretContinuation ||=
          ruleId === 'private_key_pem' || ruleId === 'literal_secret';
      }
      for (const line of hunk) {
        if (line.kind !== 'added') continue;
        testsChanged ||= isTest;
        const rules = secrets.get(line.number);
        // Keep the legacy advisory for a PEM header mentioned in a suppression comment.
        const pemMention =
          rules?.size === 1 && rules.has('private_key_pem') && suppressionComment.test(line.text);
        const confirmed = rules && !pemMention;
        const suspected = !confirmed && containsSecret(path, line.text);
        const safeLine =
          suspected || mayContainSecretContinuation ? redacted : line.text.trim().slice(0, 160);
        const snippet = confirmed
          ? [...rules].map((rule) => '[REDACTED:' + rule + ']').join(' ')
          : safeLine;
        const flag = (code: RedFlagCode) => {
          findings.push({
            code,
            filePath,
            line: line.number,
            snippet,
            explanation: explanations[code],
          });
        };
        if ((isTest && testControl.test(line.text)) || (isRust && rustIgnore.test(line.text)))
          flag('SKIPPED_OR_FOCUSED_TEST');
        if (suppressesChecks(line.text)) flag('TYPE_OR_LINT_SUPPRESSION');
        if (emptyCatches.has(line.number)) flag('EMPTY_CATCH_OR_SWALLOWED_ERROR');
        if (confirmed) flag('SECRET_LEAK_DETECTED');
        if (suspected) flag('SUSPECTED_SECRET_LITERAL');
        if (closure.test(line.text)) flag('UNSAFE_CLOSURE_KEYWORD');
      }
    }

    const assertionDrop = isTest && !added && netRemovedChecks(hunks.flat(), assertionCount);
    if (assertionDrop) {
      const { count, firstRemoved } = assertionDrop;
      findings.push({
        code: 'CUSTOM_QUALITY_CHECK_WARNING',
        filePath,
        line: deleted ? null : firstRemoved.number,
        snippet: '',
        explanation: `tamper/assertion-drop: The diff leaves ${count} fewer assertion${count === 1 ? '' : 's'} in this test file.`,
      });
    }
    const gate = weakenedGate(file);
    if (gate) {
      findings.push({
        code: 'CUSTOM_QUALITY_CHECK_WARNING',
        filePath,
        line: deleted ? null : gate.line,
        snippet: '',
        explanation: `tamper/config-weakened: ${gate.message}`,
      });
    }
  }

  for (const { path, status, addedLines } of changedFiles) {
    if (status === 'added') noteNewSource(path);
    if (status === 'deleted' || !testLocation.test(path) || testHunks.has(path)) continue;
    testsChanged ||=
      addedLines === undefined ? status === 'added' || status === 'modified' : addedLines > 0;
  }
  if (!testsChanged) {
    const code = 'NEW_SOURCE_WITHOUT_TESTS';
    for (const filePath of newSource) {
      findings.push({
        code,
        filePath: redactSecrets(filePath, options).redactedText,
        line: null,
        snippet: '',
        explanation: explanations[code],
      });
    }
  }
  return findings;
}

const advisorySeverity: FindingSeverity = 'P3';
const reviewInstruction =
  'Engine quality advisories are non-blocking P3 findings. Raise a P1 or P2 finding yourself when a RED FLAG reflects a confirmed issue, such as test weakening, check evasion, or credential leakage.';

function locationKey(filePath: string | null, line: number | null): string {
  return JSON.stringify([filePath, line]);
}

export function redFlagsToReviewFindings(advisories: readonly RedFlagAdvisory[]): ReviewFinding[] {
  const findings = new Map<string, ReviewFinding>();
  for (const { code, filePath, line, snippet, explanation } of advisories) {
    const key = `${code}:${locationKey(filePath, line)}`;
    if (findings.has(key)) continue;
    const id = `red-flag-${createHash('sha256').update(key).digest('hex')}`;
    const safeExplanation = containsSecret(filePath, explanation)
      ? explanations[code]
      : redactSecrets(explanation).redactedText;
    let excerpt = redacted;
    if (code === 'SECRET_LEAK_DETECTED') {
      if (redactionMarkers.test(snippet)) excerpt = snippet;
    } else if (code !== 'SUSPECTED_SECRET_LITERAL' && !containsSecret(filePath, snippet)) {
      excerpt = redactSecrets(snippet).redactedText;
    }
    findings.set(key, {
      id,
      severity: advisorySeverity,
      filePath: redactSecrets(filePath).redactedText,
      line,
      inDiff: true,
      title: `RED FLAG ${code}`,
      detail: excerpt ? `${safeExplanation}\n\n${excerpt}` : safeExplanation,
      sourceRedFlagCode: code,
    });
  }
  return [...findings.values()];
}

export function mergeRedFlagFindings(
  reviewFindings: readonly ReviewFinding[],
  advisories: readonly RedFlagAdvisory[],
): ReviewFinding[] {
  const promoted = new Set(
    reviewFindings
      .filter(({ severity }) => severity !== 'P3')
      .map(({ filePath, line }) => locationKey(filePath, line)),
  );
  const superseded = (finding: ReviewFinding) =>
    finding.severity === 'P3' &&
    !!finding.sourceRedFlagCode &&
    promoted.has(locationKey(finding.filePath, finding.line));
  const retained = reviewFindings.filter((finding) => !superseded(finding));
  const existing = new Set(
    retained.map(
      ({ sourceRedFlagCode, filePath, line }) =>
        `${sourceRedFlagCode}:${locationKey(filePath, line)}`,
    ),
  );
  const additions = redFlagsToReviewFindings(advisories).filter(
    (finding) =>
      !superseded(finding) &&
      !existing.has(`${finding.sourceRedFlagCode}:${locationKey(finding.filePath, finding.line)}`),
  );
  return [...retained, ...additions];
}

function inlineCode(value: string): string {
  let fenceLength = 1;
  for (const run of value.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, run[0].length + 1);
  const fence = '`'.repeat(fenceLength);
  return `${fence} ${value.replace(/[\r\n]+/g, ' ')} ${fence}`;
}

export function formatRedFlagsForReview(
  advisories: readonly RedFlagAdvisory[],
  format: 'markdown' | 'json' = 'markdown',
): string {
  const findings = redFlagsToReviewFindings(advisories);
  if (format === 'json')
    return JSON.stringify({ instruction: reviewInstruction, findings }, null, 2);
  if (findings.length === 0) return '';
  const bullets = findings.map(({ title, filePath, line, detail }) => {
    const location = line === null ? filePath : `${filePath}:${line}`;
    return `- **P3 ${title}** ${inlineCode(location ?? '')} ${inlineCode(detail)}`;
  });
  return ['## Engine quality advisories', '', reviewInstruction, '', ...bullets].join('\n');
}
