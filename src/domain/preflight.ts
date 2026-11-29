import type { PreflightIssueCheck } from './wave1-types';

const issueSections = ['Problem', 'Acceptance Criteria', 'Out of Scope'];

function headingName(title: string): string {
  return title
    .replace(/[*_`]/g, '')
    .replace(/\s*\((?:mandatory|optional)\)\s*$/i, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

interface MarkdownSection {
  name: string;
  body: string[];
}

function setextText(line: string): boolean {
  return /^ {0,3}\S/.test(line) && !/^ {0,3}(?:>|[-*+]\s|\d+[.)]\s|(?:[-*_]\s*){3,}$)/.test(line);
}

/** Extract Markdown headings and their content outside code fences and comments. */
export function parseMarkdownSections(markdown: string): MarkdownSection[] {
  const lines: string[] = [];
  const headings: Array<{ name: string; start: number; end: number; level: number }> = [];
  let fence: string | undefined;
  let inComment = false;

  for (const [index, raw] of markdown.split(/\r\n?|\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
      lines.push('');
      continue;
    }
    if (!inComment && marker?.[1] && (marker[1][0] === '~' || !marker[2]?.includes('`'))) {
      fence = marker[1];
      lines.push('');
      continue;
    }

    let visible = '';
    let from = 0;
    while (from < raw.length) {
      if (inComment) {
        const end = raw.indexOf('-->', from);
        if (end === -1) break;
        inComment = false;
        from = end + 3;
      } else {
        const open = raw.indexOf('<!--', from);
        if (open === -1) {
          visible += raw.slice(from);
          break;
        }
        visible += raw.slice(from, open);
        inComment = true;
        from = open + 4;
      }
    }

    const atx = /^ {0,3}(#{1,6})(?:[\t ]+|$)(.*)$/.exec(visible);
    const setext = /^ {0,3}(=+|-+)[\t ]*$/.exec(visible);
    const previous = lines[index - 1] ?? '';
    if (atx?.[1]) {
      const name = headingName((atx[2] ?? '').replace(/(?:^|\s+)#+\s*$/, ''));
      headings.push({ name, start: index, end: index + 1, level: atx[1].length });
      lines.push('');
    } else if (setext?.[1] && setextText(previous)) {
      let start = index - 1;
      while (start > 0 && setextText(lines[start - 1] ?? '')) start--;
      headings.push({
        name: headingName(lines.slice(start, index).join(' ')),
        start,
        end: index + 1,
        level: setext[1][0] === '=' ? 1 : 2,
      });
      lines.fill('', start, index);
      lines.push('');
    } else {
      lines.push(visible);
    }
  }

  return headings.map((heading, index) => {
    let next = index + 1;
    while (headings[next] && headings[next]!.level > heading.level) next++;
    return { name: heading.name, body: lines.slice(heading.end, headings[next]?.start) };
  });
}

export function missingSpecSections(markdown: string, required: readonly string[]): string[] {
  const headings = new Set(parseMarkdownSections(markdown).map(({ name }) => name));
  return required.filter((section) => !headings.has(headingName(section)));
}

function hasText(lines: readonly string[]): boolean {
  return lines.some((line) =>
    /[\p{L}\p{N}]/u.test(line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)\s*(?:\[[xX ]\]\s*)?/, '')),
  );
}

export function validateIssueSections(markdown: string, strict: boolean): PreflightIssueCheck[] {
  const headings = parseMarkdownSections(markdown);
  return issueSections
    .filter(
      (section) =>
        !headings.some(({ name, body }) => name === headingName(section) && hasText(body)),
    )
    .map((section) => ({
      code: 'ISSUE_MISSING_SECTION',
      severity: strict ? 'blocking' : 'warning',
      section,
      message: `Add content under the ${section} heading.`,
    }));
}

export function estimateTaskCount(markdown: string): number | null {
  const criteria = parseMarkdownSections(markdown).find(
    ({ name }) => name === 'acceptance criteria',
  );
  return (
    criteria?.body.filter((line) => /^ {0,3}(?:[-*+]|\d+[.)])\s+/.test(line) && hasText([line]))
      .length || null
  );
}

export function inferSpecKeys(brief: string): string[] {
  const pattern =
    /\bspecs\/([a-z\d]+(?:-[a-z\d]+)*)\/spec\.md\b|\b(\d{3,}-[a-z\d]+(?:-[a-z\d]+)*)\b|\b(?:spec(?:ification)?|implement)\s+`?(\d{3,})(?![\w-])/gi;
  const keys = new Set<string>();
  for (const match of brief.matchAll(pattern)) {
    const key = match[1] ?? match[2] ?? match[3];
    if (key) keys.add(key);
  }
  const fullPrefixes = new Set(
    [...keys].filter((key) => key.includes('-')).map((key) => key.split('-', 1)[0]),
  );
  return [...keys].filter((key) => !/^\d+$/.test(key) || !fullPrefixes.has(key));
}

const ownerReasons = new Set([
  'pending_ask',
  'class_a',
  'class_c',
  'needs_decision',
  'owner_decision',
  'out_of_scope_change_request',
  'escalate',
  'intake_unclear',
  'intake_complex',
  'waiting_on_github_author',
  'GATE_MISSING_SECTIONS',
  'GATE_SPEC_NOT_FOUND',
  'GATE_SPEC_AMBIGUOUS',
  'ISSUE_MISSING_SECTION',
]);

export function classifyAttention(reasonCode: string): {
  ownerNeeded: boolean;
  attentionTier: 'needs_owner' | 'needs_triage';
  reasonCode: string;
} {
  const ownerNeeded = ownerReasons.has(reasonCode);
  return { ownerNeeded, attentionTier: ownerNeeded ? 'needs_owner' : 'needs_triage', reasonCode };
}
