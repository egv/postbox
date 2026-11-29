import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export async function directory(path: string, ownerOnly = false): Promise<void> {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || (await realpath(path)) !== path)
      throw new Error('Expected a canonical directory');
    if (
      ownerOnly &&
      ((process.platform !== 'win32' && (stat.mode & 0o077) !== 0) ||
        (process.getuid && stat.uid !== process.getuid()))
    )
      throw new Error('Postbox directory must be owner-private');
  } catch (error) {
    if (!missing(error)) throw error;
    await directory(dirname(path));
    await mkdir(path, { mode: 0o700 }).catch((failure: unknown) => {
      if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure;
    });
    await directory(path, ownerOnly);
  }
}

export async function readPrivate(path: string): Promise<string> {
  if ((await realpath(path)) !== path) throw new Error('Expected a canonical private file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 1_048_576 ||
      (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error('Expected an owner-private 0600 file');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

export async function readLocalJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readPrivate(path));
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export async function writePrivate(path: string, content: string): Promise<void> {
  await directory(dirname(path), true);
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe Postbox file');
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const temp = join(dirname(path), `.postbox-${randomUUID()}`);
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
  }
}

export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export async function lockHome(home: string): Promise<() => Promise<void>> {
  await directory(home, true);
  const name = `.postbox-process-${process.pid}-${randomUUID()}`;
  const path = join(home, name);
  await writeFile(path, '', { mode: 0o600, flag: 'wx' });
  const release = () =>
    unlink(path).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
  try {
    for (const candidate of await readdir(home)) {
      if (candidate === name) continue;
      const owner = /^\.postbox-process-([1-9]\d*)-[a-f0-9-]{36}$/.exec(candidate);
      if (owner && processAlive(Number(owner[1])))
        throw new Error('Another Postbox process already owns this home');
    }
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

export const skillName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export async function readSkills(
  root: string,
  includes: (path: string) => boolean = () => true,
): Promise<Record<string, string>> {
  try {
    if (!(await lstat(root)).isDirectory() || (await realpath(root)) !== root)
      throw new Error('Expected a canonical skill source directory');
  } catch (error) {
    if (missing(error)) return {};
    throw error;
  }
  const skills: Record<string, string> = Object.create(null);
  async function visit(path: string, name: string, depth: number): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory() && depth < 4 && skillName.test(entry.name)) {
        await visit(child, entry.name, depth + 1);
      } else if (
        entry.isFile() &&
        entry.name === 'SKILL.md' &&
        skillName.test(name) &&
        includes(child)
      ) {
        const file = await open(child, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await file.stat();
          if (stat.isFile() && stat.size <= 256 * 1024)
            skills[name] ??= await file.readFile('utf8');
        } finally {
          await file.close();
        }
      }
    }
  }
  await visit(resolve(root), '', 0);
  return skills;
}

export async function readShippedSkills(path: string): Promise<Record<string, string>> {
  const root = resolve(path);
  const plugin = 'bb-plugin-postbox/skills';
  const portable = 'skills';
  const git = await lstat(join(root, '.git')).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  let tracked: Set<string> | undefined;
  if (git) {
    const { stdout } = await exec('git', ['ls-files', '-z', '--', plugin, portable], {
      cwd: root,
      shell: false,
      timeout: 10_000,
    });
    tracked = new Set(stdout.split('\0'));
  }
  const includes = (file: string) =>
    !tracked || tracked.has(relative(root, file).split(sep).join('/'));
  const [portableSkills, pluginSkills] = await Promise.all([
    readSkills(join(root, portable), includes),
    readSkills(join(root, plugin), includes),
  ]);
  return { ...portableSkills, ...pluginSkills };
}

export async function installSkills(home: string, skills: Record<string, string>): Promise<number> {
  let copied = 0;
  for (const target of ['.claude', '.codex']) {
    for (const [name, content] of Object.entries(skills)) {
      if (!skillName.test(name)) continue;
      const path = join(home, target, 'skills', name);
      await directory(path);
      try {
        await writeFile(join(path, 'SKILL.md'), content, { mode: 0o600, flag: 'wx' });
        copied++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }
  return copied;
}
