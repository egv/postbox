import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSourceOnlyBundleFromGit,
  computeCommittedSourceDigest,
  MAX_SOURCE_BYTES,
} from '../../src/adapters/candidate-preservation';
import { collectSourceManifest, MAX_SOURCE_FILE_BYTES } from '../../src/adapters/shared-runner';
import {
  poolInviteContract,
  VERIFICATION_BUNDLE_MAX_FILE_BYTES,
} from '../../src/contracts/runner-pool';
import { canonicalCrewPayload } from '../../src/store/store';

const EIGHT_MIB = 8 * 1024 * 1024;
const SCHEMA_SQL_TARGET_BYTES = Math.round(1.2 * 1024 * 1024); // ~1.2 MiB (> old 1 MiB ceiling)
const REPOSITORY_ID = '20';

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  }).trim();
}

function buildSqlBuffer(targetBytes: number): Buffer {
  const header = '-- Auto-generated schema.sql fixture\n';
  const row =
    'CREATE TABLE IF NOT EXISTS fleet_items_0001 (id BIGINT PRIMARY KEY, name TEXT NOT NULL);\n';
  const repeatCount = Math.floor((targetBytes - header.length) / row.length);
  const body = header + row.repeat(Math.max(1, repeatCount));
  const rem = targetBytes - Buffer.byteLength(body, 'utf8');
  if (rem <= 0) {
    return Buffer.from(body, 'utf8').subarray(0, targetBytes);
  }
  const pad = rem === 1 ? '\n' : `-- ${'x'.repeat(Math.max(0, rem - 4))}\n`.slice(0, rem);
  return Buffer.from(body + pad, 'utf8');
}

describe('8 MiB per-source-file ceiling (collectSourceManifest & computeCommittedSourceDigest)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function initRepo(): Promise<{ repoDir: string; baseSha: string }> {
    const rawDir = await mkdtemp(join(tmpdir(), 'postbox-source-ceiling-'));
    const repoDir = await realpath(rawDir);
    tempDirs.push(repoDir);

    gitSync(repoDir, ['init', '-b', 'main']);
    gitSync(repoDir, ['config', 'user.name', 'Postbox Test']);
    gitSync(repoDir, ['config', 'user.email', 'test@postbox.local']);
    gitSync(repoDir, ['config', 'postbox.repositoryId', REPOSITORY_ID]);

    await writeFile(join(repoDir, 'schema.sql'), 'CREATE TABLE init_table (id INT);\n', 'utf8');
    gitSync(repoDir, ['add', 'schema.sql']);
    gitSync(repoDir, ['commit', '-m', 'initial schema']);
    const baseSha = gitSync(repoDir, ['rev-parse', 'HEAD']);
    return { repoDir, baseSha };
  }

  it('aligns manifest, candidate-preservation, and verification-bundle per-file constants to 8 MiB', () => {
    expect(MAX_SOURCE_FILE_BYTES).toBe(EIGHT_MIB);
    expect(MAX_SOURCE_BYTES).toBe(EIGHT_MIB);
    expect(VERIFICATION_BUNDLE_MAX_FILE_BYTES).toBe(EIGHT_MIB);
  });

  it('accepts a ~1.2 MiB tracked schema.sql across collectSourceManifest, computeCommittedSourceDigest, and verification bundle upload schema', async () => {
    const { repoDir, baseSha } = await initRepo();
    const sqlBuf = buildSqlBuffer(SCHEMA_SQL_TARGET_BYTES);
    expect(sqlBuf.length).toBe(SCHEMA_SQL_TARGET_BYTES);
    expect(sqlBuf.length).toBeGreaterThan(1024 * 1024);

    await writeFile(join(repoDir, 'schema.sql'), sqlBuf);

    const manifest = await collectSourceManifest(repoDir, REPOSITORY_ID, baseSha, ['schema.sql']);
    expect(manifest.files).toEqual([
      {
        path: 'schema.sql',
        digest: createHash('sha256').update(sqlBuf).digest('hex'),
        mode: 'file',
      },
    ]);
    const manifestSourceDigest = createHash('sha256')
      .update(canonicalCrewPayload(manifest))
      .digest('hex');

    gitSync(repoDir, ['add', 'schema.sql']);
    gitSync(repoDir, ['commit', '-m', 'update 1.2 MiB schema.sql']);
    const commitSha = gitSync(repoDir, ['rev-parse', 'HEAD']);
    const treeSha = gitSync(repoDir, ['rev-parse', 'HEAD^{tree}']);

    const committedDigest = await computeCommittedSourceDigest(
      repoDir,
      REPOSITORY_ID,
      baseSha,
      commitSha,
    );
    expect(committedDigest).toBe(manifestSourceDigest);

    const bundle = await buildSourceOnlyBundleFromGit(repoDir, REPOSITORY_ID, baseSha, commitSha);
    expect(bundle.sourceDigest).toBe(manifestSourceDigest);
    expect(bundle.files).toHaveLength(1);
    expect(Buffer.from(bundle.files[0]!.bytes, 'base64').length).toBe(SCHEMA_SQL_TARGET_BYTES);

    const validUploadPayload = {
      scopeId: 'scope-1',
      runId: 'run-1',
      sessionId: 'sess-1',
      generation: 1,
      assignmentId: 'asgn-1',
      token: 'tok-1',
      processInstanceId: 'proc-1',
      taskId: 'task-1',
      attempt: 1,
      baseSha,
      commitSha,
      treeSha,
      sourceDigest: committedDigest,
      files: bundle.files,
      deletions: bundle.deletions,
    };
    expect(
      Value.Check(poolInviteContract.verificationBundleUpload.inputSchema, validUploadPayload),
    ).toBe(true);
  });

  it('rejects tracked source files larger than 8 MiB in collectSourceManifest and computeCommittedSourceDigest', async () => {
    const { repoDir, baseSha } = await initRepo();
    const oversizedBuf = Buffer.alloc(EIGHT_MIB + 1, 0x61); // 8 MiB + 1 byte of 'a'

    await writeFile(join(repoDir, 'schema.sql'), oversizedBuf);

    await expect(
      collectSourceManifest(repoDir, REPOSITORY_ID, baseSha, ['schema.sql']),
    ).rejects.toThrow('source file too large');

    gitSync(repoDir, ['add', 'schema.sql']);
    gitSync(repoDir, ['commit', '-m', 'oversized 8 MiB + 1 schema.sql']);
    const commitSha = gitSync(repoDir, ['rev-parse', 'HEAD']);

    await expect(
      computeCommittedSourceDigest(repoDir, REPOSITORY_ID, baseSha, commitSha),
    ).rejects.toThrow('Committed source file exceeds runner size limit');

    await expect(
      buildSourceOnlyBundleFromGit(repoDir, REPOSITORY_ID, baseSha, commitSha),
    ).rejects.toThrow('Source-only bundle file exceeds per-file size limit');
  });
});
