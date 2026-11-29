import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { PostboxError } from '../domain/errors';

const bundledSkills = {
  'postbox-issue': 'issue-template.md',
  'postbox-inbox': 'inbox-workflows.md',
  'postbox-pool': 'pool-commands.md',
};

const targetDirectories = ['skills', '.claude/skills', '.agents/skills'] as const;
export type SkillsInstallTarget = (typeof targetDirectories)[number];

export interface InstallPostboxSkillsOptions {
  repoPath: string;
  target?: SkillsInstallTarget;
}

export interface SkillsInstallResult {
  installed: string[];
  unchanged: string[];
}

export function listBundledPostboxSkills(): string[] {
  return Object.keys(bundledSkills);
}

/** Walk one component at a time so missing paths cannot conceal a symlinked ancestor. */
function checkedDirectory(root: string, relativeDirectory: string, create: boolean): boolean {
  let path = root;
  for (const part of relativeDirectory.split('/')) {
    path = join(path, part);
    let stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return false;
      try {
        mkdirSync(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      stat = lstatSync(path);
    }
    if (!stat.isDirectory() || realpathSync(path) !== path) {
      throw new PostboxError(
        'FORBIDDEN',
        `Skill destination must be a directory without symlinks: ${path}`,
      );
    }
  }
  return true;
}

function alreadyInstalled(path: string, content: Buffer): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) {
    throw new PostboxError(
      'FORBIDDEN',
      `Skill destination must be a regular file without symlinks: ${path}`,
    );
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.isFile() && opened.size === content.length) {
      const existing = Buffer.alloc(content.length);
      if (readSync(fd, existing) === content.length && existing.equals(content)) return true;
    }
  } finally {
    closeSync(fd);
  }
  throw new PostboxError(
    'CONFLICT',
    `Skill destination already contains different content: ${path}`,
  );
}

/** Install the shipped Markdown files. Identical files stay in place and local edits are preserved. */
export function installPostboxSkills({
  repoPath,
  target = 'skills',
}: InstallPostboxSkillsOptions): SkillsInstallResult {
  if (!targetDirectories.includes(target)) {
    throw new PostboxError('INVALID_BODY', `Unknown skill destination: ${target}`);
  }
  const root = resolve(repoPath);
  if (!lstatSync(root).isDirectory() || realpathSync(root) !== root) {
    throw new PostboxError(
      'FORBIDDEN',
      `Skill installation requires a repository path without symlinks: ${root}`,
    );
  }

  const files = Object.entries(bundledSkills).flatMap(([name, reference]) => [
    { directory: name, name: 'SKILL.md' },
    { directory: `${name}/references`, name: reference },
  ]);
  const result: SkillsInstallResult = { installed: [], unchanged: [] };
  // Check all existing destinations before creating directories or files.
  const pending = files.map(({ directory, name }) => {
    const relativeDirectory = `${target}/${directory}`;
    const relativePath = `${relativeDirectory}/${name}`;
    const content = readFileSync(new URL(`../../skills/${directory}/${name}`, import.meta.url));
    const directoryExists = checkedDirectory(root, relativeDirectory, false);
    return {
      content,
      relativeDirectory,
      relativePath,
      exists: directoryExists && alreadyInstalled(join(root, relativePath), content),
    };
  });

  for (const file of pending) {
    if (file.exists) {
      result.unchanged.push(file.relativePath);
      continue;
    }
    checkedDirectory(root, file.relativeDirectory, true);
    const path = join(root, file.relativePath);
    const fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    try {
      writeFileSync(fd, file.content);
    } finally {
      closeSync(fd);
    }
    result.installed.push(file.relativePath);
  }
  return result;
}
