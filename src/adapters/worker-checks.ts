import { execFile, spawn } from 'node:child_process';
import { cp, lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { runGit, validSha } from './git-guards';
import type { WorktreeSlot } from './worktree-slots';

export interface WorkerChecks {
  prepare(slot: WorktreeSlot): Promise<void>;
  verify(slot: WorktreeSlot, sha: string, context: string, signal: AbortSignal): Promise<void>;
}

export class WorkerCheckError extends Error {}

const checkErrors: Record<number, string> = {
  20: 'verification snapshot mismatch',
  21: 'verification dependencies mismatch',
  22: 'verification typecheck failed',
  23: 'verification lint failed',
  24: 'verification tests failed',
};

/** Opt-in Postbox repository profile. Only operator-installed dependencies and a local image ID. */
export function postboxChecks(root: string, image: string): WorkerChecks {
  if (!isAbsolute(root) || !/^[0-9a-f]{64}$/.test(image))
    throw new Error(
      'Postbox checks require an absolute dependencies root and a pinned Podman image ID',
    );
  return {
    async prepare(slot) {
      for (const dir of ['.', 'bb-plugin-postbox']) {
        const source = join(root, dir);
        const dest = join(slot.path, dir);
        if ((await realpath(dest)) !== dest)
          throw new WorkerCheckError('dependencies path mismatch');
        for (const name of ['package.json', 'package-lock.json']) {
          const manifest = join(dest, name);
          if (
            !(await lstat(manifest)).isFile() ||
            !(await readFile(manifest)).equals(await readFile(join(source, name)))
          )
            throw new WorkerCheckError('dependencies manifest mismatch');
        }
        const modules = join(dest, 'node_modules');
        if (!(await lstat(join(source, 'node_modules'))).isDirectory())
          throw new WorkerCheckError('dependencies source invalid');
        // Never link a provider-writable slot back into the installation.
        await cp(join(source, 'node_modules'), modules, {
          recursive: true,
          verbatimSymlinks: true,
          force: false,
          errorOnExist: true,
        });
      }
    },
    async verify(slot, sha, context, signal) {
      if (!validSha(sha)) throw new WorkerCheckError('verification revision invalid');
      const cwd = slot.repositoryPath;
      const tree = (await runGit(cwd, ['rev-parse', `${sha}^{tree}`])).stdout.trim();
      const delta = (
        await runGit(cwd, ['diff', '--name-only', '-z', '--diff-filter=ACMR', slot.baseSha, sha])
      ).stdout.split('\0');
      const tests = new Set([
        ...delta.filter((name) => name.endsWith('.test.ts')),
        ...(context.match(/(?:bb-plugin-postbox\/)?tests\/[\w./-]+\.test\.ts\b/g) ?? []),
      ]);
      if (
        [...tests].some(
          (name) =>
            !/^(?:bb-plugin-postbox\/)?tests\/[\w./-]+\.test\.ts$/.test(name) ||
            name.includes('..'),
        )
      )
        throw new WorkerCheckError('verification test path invalid');
      // Do not mount the checkout, Git metadata, runner state or host credentials. The
      // image verifies the extracted tree ID before running any repository code.
      const { stdout } = await promisify(execFile)('git', ['archive', '--format=tar', sha], {
        cwd,
        signal,
        encoding: 'buffer',
        maxBuffer: 128 * 1024 * 1024,
        timeout: 30_000,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      });
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          'podman',
          [
            'run',
            '--pull=never',
            '--rm',
            '-i',
            '--network=none',
            '--cap-drop=ALL',
            '--security-opt=no-new-privileges',
            '--pids-limit=512',
            '--memory=5g',
            '--cpus=3',
            '--timeout=420',
            image,
            tree,
            ...tests,
          ],
          { signal, timeout: 450_000, stdio: ['pipe', 'ignore', 'ignore'] },
        );
        child.stdin.on('error', () => {
          /* Child exit is authoritative. */
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve();
          else
            reject(new WorkerCheckError(checkErrors[code ?? -1] ?? 'verification process failed'));
        });
        child.stdin.end(stdout);
      });
    },
  };
}
