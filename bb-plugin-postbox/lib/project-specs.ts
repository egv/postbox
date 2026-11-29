import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const MAX_BYTES = 64 * 1024;
const RECOMMENDED_HEADINGS = [
  'Functional Requirements',
  'Acceptance Scenarios',
  'Success Criteria',
];
const SPEC_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const runGit = promisify(execFile);

export interface ProjectSpec {
  key: string;
  title: string;
  relativeSpecPath: string;
  hasPlan: boolean;
  hasTasks: boolean;
  missingRecommendedHeadings: string[];
}

export interface ProjectSpecsResult {
  specs: ProjectSpec[];
  checkoutClean: boolean | null;
}

async function readSpec(path: string): Promise<string | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.size > MAX_BYTES || (await realpath(path)) !== path)
        return null;
      const contents = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < contents.length) {
        const { bytesRead } = await file.read(contents, offset, contents.length - offset, offset);
        if (bytesRead === 0) return null;
        offset += bytesRead;
      }
      // Verify the opened inode still belongs to the original repository path.
      const after = await lstat(path);
      if (
        !after.isFile() ||
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        (await realpath(path)) !== path
      )
        return null;
      return contents.toString('utf8');
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

async function localFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile() && (await realpath(path)) === path;
  } catch {
    return false;
  }
}

function specOutline(contents: string) {
  let title: string | undefined;
  const headings = new Set<string>();
  let fence = '';
  let previous = '';
  for (const line of contents.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        marker &&
        marker[1]![0] === fence[0] &&
        marker[1]!.length >= fence.length &&
        !marker[2]!.trim()
      )
        fence = '';
      continue;
    }
    if (marker) {
      fence = marker[1]!;
      previous = '';
      continue;
    }
    const atx = /^ {0,3}(#{1,6})[\t ]+(.+?)\s*#*\s*$/.exec(line);
    const setext = previous && /^ {0,3}(=+|-+)\s*$/.exec(line);
    const label = /^ {0,3}\*\*(.+?)\*\*:?\s*$/.exec(line);
    const heading = atx?.[2] ?? (setext ? previous : label?.[1]);
    if (heading) {
      const value = heading
        .trim()
        .replace(/\s+\*\(mandatory\)\*$/i, '')
        .replace(/\s*[:*]+$/, '')
        .trim();
      headings.add(value.toLowerCase());
      if (atx?.[1] === '#' || (setext && setext[1]?.startsWith('='))) title ??= value;
    }
    previous = !heading && /^ {0,3}\w/.test(line) ? line.trim() : '';
  }
  return { title, headings };
}

async function gitClean(repoPath: string): Promise<boolean | null> {
  try {
    const { stdout } = await runGit(
      'git',
      [
        '--no-optional-locks',
        '-C',
        repoPath,
        '-c',
        'core.fsmonitor=false',
        'status',
        '--porcelain=v1',
        '--untracked-files=normal',
      ],
      { timeout: 2000, maxBuffer: MAX_BYTES },
    );
    return stdout.length === 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      ? false
      : null;
  }
}

async function readSpecs(repoPath: string): Promise<ProjectSpec[]> {
  const root = join(repoPath, 'specs');
  if (!(await lstat(root)).isDirectory() || (await realpath(root)) !== root) return [];
  const entries = (await readdir(root, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && SPEC_KEY.test(entry.name),
  );
  const specs: ProjectSpec[] = [];
  for (const { name: key } of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = join(root, key);
    const contents = await readSpec(join(dir, 'spec.md'));
    if (contents === null) continue;
    const { title, headings } = specOutline(contents);
    const [hasPlan, hasTasks] = await Promise.all([
      localFile(join(dir, 'plan.md')),
      localFile(join(dir, 'tasks.md')),
    ]);
    specs.push({
      key,
      title: title || key,
      relativeSpecPath: `specs/${key}/spec.md`,
      hasPlan,
      hasTasks,
      missingRecommendedHeadings: RECOMMENDED_HEADINGS.filter(
        (heading) => !headings.has(heading.toLowerCase()),
      ),
    });
  }
  return specs;
}

export async function listProjectSpecsFromRepo(repoPath: string): Promise<ProjectSpecsResult> {
  if (!isAbsolute(repoPath)) return { specs: [], checkoutClean: null };
  const root = await realpath(repoPath).catch(() => null);
  if (!root) return { specs: [], checkoutClean: null };
  const [specs, checkoutClean] = await Promise.all([
    readSpecs(root).catch(() => []),
    gitClean(root),
  ]);
  return { specs, checkoutClean };
}
