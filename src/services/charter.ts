import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';
import type { Database } from 'better-sqlite3';
import { parse as parseYaml } from 'yaml';
import { systemClock, type Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import type {
  CharterBundle,
  CharterMergeDirective,
  CharterSectionSummary,
} from '../domain/wave1-types';
import { assertCrewMutationAllowed } from '../store/store';
import { FACTORY_CHARTER, getStackCharter } from './charter-presets';
import { canonicalizeRepoPath } from './spawner';

const MAX_BYTES = 32_768;
const TARGET_LINES = 200;
const MAX_PROJECT_FILES = 32;
const TIER_ORDER = { factory: 0, stack: 1, project: 2 };
const SECTION_MARKER =
  /^\s*<!--\s*section:\s*([a-z\d][a-z\d_-]*)\s*(?:\((replace|append|skip)\))?\s*-->\s*$/i;

export interface CharterSection {
  key: string;
  title?: string;
  order?: number;
  mode?: CharterMergeDirective;
  body: string;
}

export interface CharterLayer {
  tier: CharterSectionSummary['sourceLayer'];
  source: string;
  sections: readonly CharterSection[];
}

export interface CompiledCharter extends CharterBundle {
  lineCount: number;
  targetLines: number;
  exceededSoftLineTarget: boolean;
  sources: string[];
}

export class CharterBudgetError extends PostboxError {
  readonly reason = 'CHARTER_OVER_BUDGET';
  readonly maxBytes = MAX_BYTES;

  constructor(
    readonly totalBytes: number,
    readonly topSectionsByBytes: CharterSectionSummary[],
  ) {
    const sections = topSectionsByBytes.map(
      ({ key, byteLength }) => `${key} (${byteLength} bytes)`,
    );
    super(
      'INVALID_BODY',
      `CHARTER_OVER_BUDGET: ${totalBytes} UTF-8 bytes exceeds ${MAX_BYTES}. Largest sections: ${sections.join(', ')}.`,
    );
  }
}

interface MergedSection {
  key: string;
  title: string;
  body: string;
  order: number;
  directive: CharterMergeDirective;
  sourceLayer: CharterLayer['tier'];
}

/** Fold each tier in order, preserving an existing section's position unless explicitly reordered. */
export function assembleCharter(layers: readonly CharterLayer[]): CompiledCharter {
  const ordered = [...layers].sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier]);
  const sections = new Map<string, MergedSection>();
  for (const layer of ordered) {
    for (const section of layer.sections) {
      const directive = section.mode ?? 'replace';
      if (directive === 'skip') {
        sections.delete(section.key);
        continue;
      }
      const previous = sections.get(section.key);
      const content = trimBlankLines(section.body);
      const body =
        directive === 'append' && previous
          ? [previous.body, content].filter(Boolean).join('\n\n')
          : content;
      sections.set(section.key, {
        key: section.key,
        title: section.title ?? previous?.title ?? titleFromKey(section.key),
        body,
        order: section.order ?? previous?.order ?? 100,
        directive,
        sourceLayer: layer.tier,
      });
    }
  }

  const rendered = [...sections.values()]
    .sort((a, b) => a.order - b.order)
    .map(({ key, title, body, directive, sourceLayer }) => {
      const markdown = body ? `## ${title}\n\n${body}` : `## ${title}`;
      const summary = { key, byteLength: Buffer.byteLength(markdown), sourceLayer, directive };
      return { markdown, summary };
    });
  const renderedMarkdown = rendered.map(({ markdown }) => markdown).join('\n\n');
  const totalBytes = Buffer.byteLength(renderedMarkdown);
  const topSectionsByBytes = rendered
    .map(({ summary }) => summary)
    .sort((a, b) => b.byteLength - a.byteLength)
    .slice(0, 3);
  if (totalBytes > MAX_BYTES) throw new CharterBudgetError(totalBytes, topSectionsByBytes);

  const lineCount = renderedMarkdown === '' ? 0 : renderedMarkdown.split('\n').length;
  return {
    charterSha256: sha256(renderedMarkdown),
    totalBytes,
    maxBytes: MAX_BYTES,
    stackName: ordered.findLast((layer) => layer.tier === 'stack')?.source ?? null,
    renderedMarkdown,
    topSectionsByBytes,
    lineCount,
    targetLines: TARGET_LINES,
    exceededSoftLineTarget: lineCount > TARGET_LINES,
    sources: [...new Set(ordered.map(({ source }) => source))],
  };
}

export function compileCharter(repoPath: string, stacks: readonly string[] = []): CompiledCharter {
  const layers = [FACTORY_CHARTER];
  for (const stack of new Set(stacks)) {
    const layer = getStackCharter(stack);
    if (!layer) throw new PostboxError('INVALID_BODY', `unknown charter stack: ${stack}`);
    layers.push(layer);
  }
  return assembleCharter([...layers, ...loadProjectCharter(canonicalizeRepoPath(repoPath))]);
}

function titleFromKey(key: string): string {
  return key.charAt(0).toUpperCase() + key.slice(1).replace(/[-_]/g, ' ');
}

function trimBlankLines(markdown: string): string {
  const lines = markdown.split(/\r\n|\n|\r/);
  const hasContent = (line: string) => line.trim() !== '';
  const first = lines.findIndex(hasContent);
  return first === -1 ? '' : lines.slice(first, lines.findLastIndex(hasContent) + 1).join('\n');
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function badSection(source: string, reason: string): PostboxError {
  return new PostboxError('INVALID_BODY', `${source}: ${reason}`);
}

function isDirective(value: unknown): value is CharterMergeDirective {
  return value === 'replace' || value === 'append' || value === 'skip';
}

function parseFrontmatter(lines: string[], source: string): CharterSection {
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---');
  if (end === -1) throw badSection(source, 'unclosed charter YAML frontmatter');
  let fields: unknown;
  try {
    fields = parseYaml(lines.slice(1, end).join('\n'), { maxAliasCount: 0 });
  } catch {
    throw badSection(source, 'invalid charter YAML frontmatter');
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields))
    throw badSection(source, 'charter frontmatter must be a mapping');
  const { key, title, order, mode } = fields as Record<string, unknown>;
  if (typeof key !== 'string' || !/^[a-z\d][a-z\d_-]*$/i.test(key))
    throw badSection(source, 'invalid charter section key');
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || /[\r\n]/.test(title)))
    throw badSection(source, 'charter section title must be a non-empty single line');
  if (order !== undefined && (typeof order !== 'number' || !Number.isSafeInteger(order)))
    throw badSection(source, 'charter section order must be an integer');
  if (mode !== undefined && !isDirective(mode))
    throw badSection(source, 'charter section mode must be replace, append, or skip');
  return { key, title: title?.trim(), order, mode, body: lines.slice(end + 1).join('\n') };
}

function parseSections(text: string, source: string): CharterSection[] {
  const lines = text.trimStart().split(/\r\n|\n|\r/);
  if (lines[0] === '---') return [parseFrontmatter(lines, source)];

  const sections: CharterSection[] = [];
  let fence: string | undefined;
  let bodyStart = 0;
  for (const [index, line] of lines.entries()) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch?.[1]) {
      const [, marker, suffix = ''] = fenceMatch;
      if (!fence) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && !suffix.trim()) {
        fence = undefined;
      }
      continue;
    }
    if (fence) continue;
    const marker = SECTION_MARKER.exec(line);
    if (!marker?.[1]) {
      if (/^\s*<!--\s*section:/i.test(line))
        throw badSection(source, 'invalid charter section marker');
      continue;
    }
    const last = sections.at(-1);
    if (last) last.body = lines.slice(bodyStart, index).join('\n');
    const mode = marker[2]?.toLowerCase();
    sections.push({ key: marker[1], mode: isDirective(mode) ? mode : undefined, body: '' });
    bodyStart = index + 1;
  }
  const last = sections.at(-1);
  if (!last) throw badSection(source, 'expected charter frontmatter or a section marker');
  last.body = lines.slice(bodyStart).join('\n');
  return sections;
}

function sameEntry(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function readDirectory(path: string, source: string): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || realpathSync(path) !== path))
    throw new PostboxError('FORBIDDEN', `${source} must be a real directory without symlinks`);
  return stat;
}

function readProjectMarkdown(path: string, source: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || realpathSync(path) !== path)
    throw new PostboxError('FORBIDDEN', `${source} must be a regular file without symlinks`);

  // O_NONBLOCK also prevents a FIFO swapped in during the open from hanging preflight.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let contents: Buffer;
  try {
    if (!sameEntry(stat, fstatSync(fd)) || realpathSync(path) !== path)
      throw new PostboxError('FORBIDDEN', `${source} changed while opening the charter`);
    contents = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  if (
    contents.some((byte) => (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) || byte === 127)
  )
    throw badSection(source, 'expected UTF-8 Markdown');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(contents);
  } catch {
    throw badSection(source, 'expected UTF-8 Markdown');
  }
}

function loadProjectCharter(repo: string): CharterLayer[] {
  const postbox = join(repo, '.postbox');
  const directory = join(postbox, 'charter');
  try {
    const postboxEntry = readDirectory(postbox, '.postbox');
    if (!postboxEntry) return [];
    const charterEntry = readDirectory(directory, '.postbox/charter');
    if (!charterEntry) return [];
    const files = readdirSync(directory)
      .filter((name) => name.endsWith('.md'))
      .sort();
    if (files.length > MAX_PROJECT_FILES)
      throw badSection('.postbox/charter', `expected at most ${MAX_PROJECT_FILES} Markdown files`);
    const layers = files.map((name): CharterLayer => {
      const source = `.postbox/charter/${name}`;
      const text = readProjectMarkdown(join(directory, name), source);
      return { tier: 'project', source, sections: parseSections(text, source) };
    });
    if (
      !sameEntry(postboxEntry, lstatSync(postbox)) ||
      !sameEntry(charterEntry, lstatSync(directory))
    )
      throw new PostboxError('FORBIDDEN', '.postbox/charter changed while loading');
    return layers;
  } catch (error) {
    if (error instanceof PostboxError) throw error;
    throw badSection(
      '.postbox/charter',
      'could not read project charter without following symlinks',
    );
  }
}

/** Durable pins on crew runs using the same connection as the crew store. */
export class CharterSnapshots {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock = systemClock,
  ) {
    // The crew store initializes crew_run before the snapshot helper is constructed.
    this.db
      .transaction(() => {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS charter_snapshot (
          sha256 TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          sources_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `);
        const columns = this.db.prepare<[], { name: string }>('PRAGMA table_info(crew_run)').all();
        if (!columns.some(({ name }) => name === 'charter_sha256')) {
          this.db.exec(
            'ALTER TABLE crew_run ADD COLUMN charter_sha256 TEXT REFERENCES charter_snapshot(sha256)',
          );
        }
      })
      .immediate();
  }

  pin(
    tenantId: string,
    runId: string,
    bundle: CharterBundle & { sources?: readonly string[] },
  ): string {
    assertCrewMutationAllowed();
    return this.db
      .transaction(() => {
        const run = this.db
          .prepare<[string, string], { charter_sha256: string | null }>(
            'SELECT charter_sha256 FROM crew_run WHERE tenant_id = ? AND id = ?',
          )
          .get(tenantId, runId);
        if (!run) throw new PostboxError('NOT_FOUND', 'crew run not found');
        if (run.charter_sha256 !== null) return run.charter_sha256;

        const hash = sha256(bundle.renderedMarkdown);
        if (hash !== bundle.charterSha256)
          throw new PostboxError(
            'INVALID_BODY',
            'charter content does not match its SHA-256 digest',
          );
        this.db
          .prepare(
            `INSERT INTO charter_snapshot (sha256, content, sources_json, created_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING`,
          )
          .run(
            hash,
            bundle.renderedMarkdown,
            JSON.stringify(bundle.sources ?? []),
            this.clock.now().toISOString(),
          );
        this.db
          .prepare('UPDATE crew_run SET charter_sha256 = ? WHERE tenant_id = ? AND id = ?')
          .run(hash, tenantId, runId);
        return hash;
      })
      .immediate();
  }

  get(tenantId: string, runId: string): string | null {
    const snapshot = this.db
      .prepare<[string, string], { content: string }>(
        `SELECT snapshot.content FROM crew_run AS run
       JOIN charter_snapshot AS snapshot ON snapshot.sha256 = run.charter_sha256
       WHERE run.tenant_id = ? AND run.id = ?`,
      )
      .get(tenantId, runId);
    return snapshot?.content ?? null;
  }
}
