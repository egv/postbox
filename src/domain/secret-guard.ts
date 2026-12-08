export interface SecretGuardOptions {
  literalSecrets?: readonly string[];
}

export interface SecretDetection {
  ruleId: string;
  line: number;
  column: number;
  maskedPreview: string;
}

export interface RedactionResult {
  redactedText: string;
  redactedCount: number;
  rulesTriggered: string[];
  detections: SecretDetection[];
}

interface SecretMatch {
  start: number;
  end: number;
  ruleId: string;
  maskedPreview: string;
}

const structuredTokens = [
  ['github_token', /\b(gh[pousr]_)([a-zA-Z0-9]{20,})(?![a-zA-Z0-9_])/g],
  ['github_token', /\b(github_pat_)([a-zA-Z0-9_]{20,})/g],
  ['anthropic_key', /\b(sk-ant-)(?:api\d{2}-)?([a-zA-Z0-9_-]{20,})/g],
  ['openai_key', /\b(sk-(?!ant-)(?:(?:proj|svcacct|admin)-)?)([a-zA-Z0-9_-]{20,})/g],
  ['aws_access_key', /\b(AKIA|ASIA)([A-Z0-9]{16})\b/g],
  ['gcp_api_key', /\b(AIza)([a-zA-Z0-9_-]{35})(?![a-zA-Z0-9_-])/g],
  ['slack_token', /\b(xox[baprs]-)([a-zA-Z0-9-]{12,})/g],
  ['stripe_key', /\b((?:sk|rk)_live_)([a-zA-Z0-9]{16,})(?![a-zA-Z0-9_])/g],
] as const;

// Match complete PEM blocks and payload lines after real or escaped newlines.
const pemBlock =
  /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----(?:(?:(?!-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----)[\s\S])*?-----END \1-----|(?:[ \t]*(?:\r?\n|(?:\\r)?\\n)[ \t]*[a-zA-Z0-9+/=]{16,}[ \t]*)*)/g;
const authenticatedUrl =
  /\b[a-z][a-z0-9+.-]{0,31}:\/\/([^:\s/@<>"'\x60]+:[^\s/@<>"'\x60]+)@(?=[a-z0-9]|\[)/dgi;
const jwt = /\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g;
const bearer = /\bBearer[ \t]+([a-zA-Z0-9._~+/-]{16,}={0,2})/dgi;
const assignmentKey =
  /(?<![\w.-])(?:(const|let|var)[ \t]+)?(["']?)([a-z][\w.-]*)\2[ \t]*(?::|=(?!=|>))[ \t]*/gi;
const secretKey =
  /(?:api(?:key|secret)|(?:access|private|secret)key|password|passwd|passphrase|token|secret|credentials?)$/i;

function isPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (
    !trimmed ||
    /^(?:\$\{[^}]*\}|\$\w+|<[^>]*>|\{\{[^}]*\}\})$/.test(trimmed) ||
    /^\[REDACTED:[a-z_]+\]?$/.test(trimmed) ||
    /^(?:process|import\.meta)\.env\b/.test(trimmed) ||
    /^(?:[a-f\d]{40}|[a-f\d]{64}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(trimmed) ||
    /(?:^|[-_])(?:example|dummy|placeholder|changeme|todo|replace[-_]?me|your)(?:$|[-_])/i.test(
      trimmed,
    ) ||
    /(?:^|[-_])EXAMPLE|EXAMPLE$/i.test(trimmed)
  ) {
    return true;
  }
  const normalized = trimmed.toLowerCase().replace(/[-_]/g, '');
  if (/^(.)\1*$/.test(normalized) || normalized === '12345678abcd') return true;
  if (normalized.length < 8) return false;
  return ['0123456789', '0123456789abcdef', 'abcdefghijklmnopqrstuvwxyz'].some((sequence) => {
    const offset = sequence.indexOf(normalized.charAt(0));
    return (
      offset >= 0 &&
      Array.from(normalized).every(
        (character, index) => character === sequence[(offset + index) % sequence.length],
      )
    );
  });
}

function hasHighEntropy(value: string): boolean {
  if (value.length < 16 || isPlaceholder(value)) return false;
  const counts = new Map<string, number>();
  let length = 0;
  for (const character of value) {
    counts.set(character, (counts.get(character) ?? 0) + 1);
    length += 1;
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const frequency = count / length;
    entropy -= frequency * Math.log2(frequency);
  }
  return entropy >= 3.3;
}

function findSecretMatches(text: string, options: SecretGuardOptions): SecretMatch[] {
  const matches: SecretMatch[] = [];
  const placeholderSpans = new Map<number, number>();
  function add(ruleId: string, start: number, end: number, prefix = ''): void {
    matches.push({ ruleId, start, end, maskedPreview: prefix + '[REDACTED]' });
  }

  for (const [ruleId, pattern] of structuredTokens) {
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length;
      if (isPlaceholder(match[2] ?? '')) {
        placeholderSpans.set(match.index, end);
      } else {
        add(ruleId, match.index, end, match[1]);
      }
    }
  }
  for (const match of text.matchAll(pemBlock)) {
    add('private_key_pem', match.index, match.index + match[0].length);
  }
  for (const match of text.matchAll(authenticatedUrl)) {
    const span = match.indices?.[1];
    const credentials = match[1] ?? '';
    const password = credentials.slice(credentials.indexOf(':') + 1);
    if (span && !isPlaceholder(password)) {
      add('url_basic_auth', ...span);
    }
  }
  for (const match of text.matchAll(jwt)) {
    if (!isPlaceholder(match[0])) add('jwt_bearer', match.index, match.index + match[0].length);
  }
  for (const match of text.matchAll(bearer)) {
    const span = match.indices?.[1];
    if (span && placeholderSpans.get(span[0]) !== span[1] && hasHighEntropy(match[1] ?? '')) {
      add('bearer_token', ...span);
    }
  }
  // Match keys independently so an enclosing object assignment cannot consume its nested keys.
  const assignmentValue =
    /"((?:\\[^\r\n]|[^"\\\r\n])*)"|'((?:\\[^\r\n]|[^'\\\r\n])*)'|\x60((?:\\[^\r\n]|(?!\$\{)[^\x60\\\r\n])*)\x60|(\$\{[^}\r\n]*\}|(?![({\[])[^\s"'\x60,;}\])#]+)/dy;
  const sourceReference = /[$a-z_][\w$]*(?:\??\.[$a-z_][\w$]*)*([ \t]*(?:\?\.)?[([])?/iy;
  for (const keyMatch of text.matchAll(assignmentKey)) {
    const [, declaration, , key] = keyMatch;
    if (!secretKey.test(key?.replace(/[_-]/g, '') ?? '')) continue;
    assignmentValue.lastIndex = keyMatch.index + keyMatch[0].length;
    const literal = assignmentValue.exec(text);
    if (!literal) continue;
    const span =
      literal.indices?.[1] ?? literal.indices?.[2] ?? literal.indices?.[3] ?? literal.indices?.[4];
    if (!span || placeholderSpans.get(span[0]) === span[1]) continue;
    const [, doubleQuoted, singleQuoted, staticTemplate, unquoted] = literal;
    const value = doubleQuoted ?? singleQuoted ?? staticTemplate ?? unquoted ?? '';
    if (!hasHighEntropy(value)) continue;
    if (unquoted !== undefined) {
      sourceReference.lastIndex = span[0];
      const reference = sourceReference.exec(text);
      if (
        reference?.[1] ||
        (sourceReference.lastIndex === span[1] && (declaration || value.includes('.')))
      ) {
        continue;
      }
    }
    add('high_entropy_secret_assignment', ...span);
  }
  for (const value of new Set(options.literalSecrets)) {
    if (!value) continue;
    for (let start = text.indexOf(value); start >= 0; start = text.indexOf(value, start + 1)) {
      add('literal_secret', start, start + value.length);
    }
  }

  matches.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SecretMatch[] = [];
  for (const match of matches) {
    const previous = merged.at(-1);
    // Redact the union of overlapping matches so neither candidate leaves a fragment behind.
    if (previous && match.start < previous.end) {
      previous.end = Math.max(previous.end, match.end);
    } else {
      merged.push(match);
    }
  }
  return merged;
}

function describeMatches(text: string, matches: readonly SecretMatch[]): SecretDetection[] {
  let line = 1;
  let lineStart = 0;
  let newline = text.indexOf('\n');
  return matches.map(({ ruleId, start, maskedPreview }) => {
    while (newline >= 0 && newline < start) {
      line += 1;
      lineStart = newline + 1;
      newline = text.indexOf('\n', lineStart);
    }
    return { ruleId, line, column: start - lineStart + 1, maskedPreview };
  });
}

export function scanTextForSecrets(
  text: string,
  options: SecretGuardOptions = {},
): SecretDetection[] {
  return describeMatches(text, findSecretMatches(text, options));
}

export function redactSecrets(text: string, options: SecretGuardOptions = {}): RedactionResult {
  const matches = findSecretMatches(text, options);
  const parts: string[] = [];
  let previousEnd = 0;
  for (const { start, end, ruleId } of matches) {
    parts.push(text.slice(previousEnd, start), '[REDACTED:' + ruleId + ']');
    previousEnd = end;
  }
  parts.push(text.slice(previousEnd));
  return {
    redactedText: parts.join(''),
    redactedCount: matches.length,
    rulesTriggered: [...new Set(matches.map(({ ruleId }) => ruleId))],
    detections: describeMatches(text, matches),
  };
}
