import { spawn } from 'node:child_process';
import { GENERATED_STORAGE_HELPER } from './helper-source';

export type FileIdentity = { dev: string; ino: string; uid: number };
export type WorkspaceIdentity = FileIdentity & { path: string };
/** ownerNonce is this pool's nonce, distinct from the root owner nonce. */
export type PoolTarget = {
  id: string;
  relativeName: string;
  ownerNonce: string;
  identity: FileIdentity;
};
export type StorageFilesystemRequest = {
  rootPath: string;
  ownerNonce: string;
  relativeName: string;
  poolNonce: string;
  expectedRoot?: FileIdentity;
  expectedPool?: FileIdentity;
  protectedRoots?: readonly string[];
};
export type StorageInspection =
  | { state: 'present'; root: WorkspaceIdentity; pool: FileIdentity; path: string }
  | {
      state: 'absent';
      missing: 'root' | 'pool';
      parent: WorkspaceIdentity;
      root?: WorkspaceIdentity;
      path: string;
    };
export type StorageScan = {
  startedAt: string;
  finishedAt: string;
  availableBytes: number | null;
  pools: Array<{
    id: string;
    logicalBytes: number | null;
    files: number;
    complete: boolean;
    reason?: string;
  }>;
};

const PYTHON = '/usr/bin/python3';
const MAX_OUTPUT = 128 * 1024;

/** Host-local allocation and observation only; this API has no removal action. */
export class GeneratedStorageFilesystem {
  private readonly maxEntries: number;
  private readonly maxDepth: number;
  private readonly timeoutMs: number;

  constructor(options: { maxEntries?: number; maxDepth?: number; timeoutMs?: number } = {}) {
    this.maxEntries = limit(options.maxEntries ?? 100000, 1, 100000, 'maxEntries');
    this.maxDepth = limit(options.maxDepth ?? 64, 0, 64, 'maxDepth');
    this.timeoutMs = limit(options.timeoutMs ?? 5000, 1, 5000, 'timeoutMs');
  }

  workspace(path: string): Promise<WorkspaceIdentity> {
    return this.call<WorkspaceIdentity>({ action: 'workspace', path });
  }

  ensure(
    input: StorageFilesystemRequest,
  ): Promise<{ root: WorkspaceIdentity; pool: FileIdentity; path: string }> {
    return this.call({ ...input, action: 'ensure', baseCwd: process.cwd() });
  }

  inspect(input: StorageFilesystemRequest): Promise<StorageInspection> {
    return this.call({ ...input, action: 'inspect', baseCwd: process.cwd() });
  }

  scan(input: {
    rootPath: string;
    ownerNonce: string;
    rootIdentity: FileIdentity;
    targets: PoolTarget[];
    knownPoolNames: string[];
    protectedRoots?: readonly string[];
  }): Promise<StorageScan> {
    return this.call({
      ...input,
      action: 'scan',
      baseCwd: process.cwd(),
      limits: { maxEntries: this.maxEntries, maxDepth: this.maxDepth, timeoutMs: this.timeoutMs },
    });
  }

  private call<T>(request: object): Promise<T> {
    let payload: string;
    try {
      payload = JSON.stringify(request);
    } catch {
      return Promise.reject(new Error('invalid storage request'));
    }
    if (Buffer.byteLength(payload) > 1024 * 1024)
      return Promise.reject(new Error('storage request limit'));
    return new Promise((resolve, reject) => {
      const child = spawn(PYTHON, ['-I', '-S', '-c', GENERATED_STORAGE_HELPER], {
        cwd: '/',
        env: { LC_ALL: 'C' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderrBytes = 0;
      let settled = false;
      let abortError: Error | undefined;
      let retryTimer: NodeJS.Timeout | undefined;
      let killAttempts = 0;
      const finish = (error?: Error, value?: T): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (retryTimer) clearTimeout(retryTimer);
        if (error) reject(error);
        else resolve(value as T);
      };
      const signalChild = (): void => {
        if (settled) return;
        killAttempts += 1;
        try {
          child.kill('SIGKILL');
        } catch {
          // The close event, not signal delivery, establishes settlement.
        }
        if (killAttempts < 4) retryTimer = setTimeout(signalChild, 250);
      };
      const abort = (message: string): void => {
        if (abortError || settled) return;
        abortError = new Error(message);
        stdout = '';
        clearTimeout(timer);
        signalChild();
      };
      const timer = setTimeout(() => abort('storage helper timed out'), this.timeoutMs);
      child.on('error', () => abort('storage helper unavailable'));
      child.stdin.on('error', () => {
        /* close or timeout reports the failure */
      });
      child.stdout.on('data', (data: Buffer) => {
        if (abortError) return;
        if (Buffer.byteLength(stdout) + data.length > MAX_OUTPUT)
          return abort('storage helper output limit');
        stdout += data.toString('utf8');
      });
      child.stderr.on('data', (data: Buffer) => {
        if (abortError) return;
        stderrBytes += data.length;
        if (stderrBytes > MAX_OUTPUT) abort('storage helper error output limit');
      });
      child.on('close', (code) => {
        if (abortError) return finish(abortError);
        if (code !== 0) return finish(new Error('storage helper failed'));
        try {
          const result: unknown = JSON.parse(stdout);
          if (typeof result !== 'object' || result === null || !('ok' in result)) throw new Error();
          const response = result as { ok: unknown; value?: T; error?: unknown };
          if (response.ok === true && response.value !== undefined)
            return finish(undefined, response.value);
          const reason =
            typeof response.error === 'string' && /^[A-Z_]{1,80}$/.test(response.error)
              ? response.error
              : 'INVALID_RESULT';
          finish(new Error(`storage helper: ${reason}`));
        } catch {
          finish(new Error('invalid storage helper response'));
        }
      });
      child.stdin.end(payload);
    });
  }
}

function limit(value: number, min: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`invalid ${name}`);
  return value;
}
