/** Actual private bundle + embedded engine; SDK host and spawner are fixtures.
 * No provider acceptance or installed runtime is exercised. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Preparation } from '../../specs/031-advisor-council/schemas';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
const { default: plugin } = (await import(new URL('../dist/server.js', import.meta.url).href)) as {
  default(bb: BbPluginApi): Promise<void>;
};
const directory = mkdtempSync(join(tmpdir(), 'postbox-031-packaged-'));
const dbPath = join(directory, 'engine.sqlite');
const oldDb = process.env.POSTBOX_DB;
const oldSpawner = process.env.POSTBOX_SPAWNER;
process.env.POSTBOX_DB = dbPath;
process.env.POSTBOX_SPAWNER = 'none';
mkdirSync(join(directory, '.postbox'));
writeFileSync(
  join(directory, '.postbox', 'crew.yaml'),
  'maxParallelWorkers: 2\nroles:\n  worker:\n    label: Packaged worker\n    provider: codex\n    reasoningLevel: high\nconsultations:\n  advisors:\n    desired:\n      provider: codex\n      model: fixture-model\n      reasoningLevel: high\n  advisor: desired\n',
);
writeFileSync(join(directory, 'source.ts'), 'retained source sentinel');
const context = { threadId: 'thr_031_packaged_operator', projectId: 'fixture-project' };
const body = {
  key: 'packaged',
  repoPath: directory,
  mode: 'advisor',
  question: 'Inspect exact fixture proof',
  scope: 'Private source pins',
  options: [],
  ruleOuts: [],
  sources: [{ path: 'source.ts', identity: 'fixture:exact' }],
  skills: ['missing-reference-not-read'],
};
let host: ReturnType<typeof createFakePluginHost> | undefined;
function json(value: unknown): Preparation {
  assert.equal(typeof value, 'string');
  return JSON.parse(value as string) as Preparation;
}
let retained: Preparation | undefined;
try {
  for (const boot of [1, 2]) {
    host = createFakePluginHost({
      pluginId: 'postbox',
      dataDir: join(directory, 'host' + boot),
      settings: { engineBaseUrl: '', organizeCrewThreads: false, hideCrewThreads: false },
    });
    await plugin(host.bb);
    const { startFakeCommittedService } = await import('./committed-service');
    await startFakeCommittedService(host);
    const tool = host.harness.behavior.callAgentTool;
    if (boot === 1) {
      const view = json(await tool('postbox_consultation_prepare', body, context));
      assert.equal(view.state, 'prepared');
      assert.equal(view.selection.profiles[0]?.availability, 'unknown');
      assert.equal(view.selection.roster.length, 0);
      assert.match(view.packet, /NOT an enforced read-only capability/);
      const initial = (await host.harness.behavior.callRpc('getProjectConfig', {
        repoPath: directory,
        withRoleBaseline: true,
      })) as { ok: true; data: { config: unknown; globalRoles: { key: string; label: string }[]; roles: { key: string; label: string }[] } };
      assert.equal(initial.ok, true);
      assert.equal(initial.data.roles.find((role) => role.key === 'worker')?.label, 'Packaged worker');
      assert.notEqual(initial.data.globalRoles.find((role) => role.key === 'worker')?.label, 'Packaged worker');
      assert(initial.data.globalRoles.some((role) => role.key === 'worker'));
      const editedYaml = readFileSync(join(directory, '.postbox', 'crew.yaml'), 'utf8').replace(
        '      model: fixture-model',
        '      prompt: Newer YAML edit\n      model: fixture-model',
      );
      writeFileSync(join(directory, '.postbox', 'crew.yaml'), editedYaml);
      const saved = (await host.harness.behavior.callRpc('setProjectConfig', {
        repoPath: directory,
        config: { ...(initial.data.config as Record<string, unknown>), maxParallelWorkers: 3 },
      })) as { ok: boolean };
      assert.equal(saved.ok, true);
      const stableConfig = readFileSync(join(directory, '.postbox', 'crew.yaml'));
      const configRead = (await host.harness.behavior.callRpc('getProjectConfig', {
        repoPath: directory,
      })) as { ok: boolean; data: { config: { roles: Record<string, unknown> } } };
      assert.equal(configRead.ok, true);
      assert.deepEqual(configRead.data.config.roles.worker, {
        label: 'Packaged worker',
        provider: 'codex',
        reasoningLevel: 'high',
      });

      assert.match(stableConfig.toString(), /provider: codex/);
      assert.match(stableConfig.toString(), /reasoningLevel: high/);
      const invalid = (await host.harness.behavior.callRpc('setProjectConfig', {
        repoPath: directory,
        config: { roles: { 'missing-kind': { label: 'Invalid custom' } } },
      })) as { ok: boolean };
      assert.equal(invalid.ok, false);
      assert.deepEqual(readFileSync(join(directory, '.postbox', 'crew.yaml')), stableConfig);

      assert.match(
        readFileSync(join(directory, '.postbox', 'crew.yaml'), 'utf8'),
        /Newer YAML edit/,
      );

      assert.deepEqual(json(await tool('postbox_consultation_prepare', body, context)), view);
      const cli = await host.harness.behavior.runCli([
        'consultation',
        'prepare',
        JSON.stringify({ ...body, key: 'cli' }),
        '--actor',
        'fixture-cli',
      ]);
      assert.equal(cli.exitCode, 0);
      assert.equal(JSON.parse(cli.stdout!).state, 'prepared');
      retained = json(
        await tool(
          'postbox_consultation_cancel',
          { id: view.id, key: 'cancel', expectedVersion: 1, reason: 'Retain evidence' },
          context,
        ),
      );
    } else {
      assert.ok(retained);
      assert.deepEqual(
        json(await tool('postbox_consultation_get', { id: retained.id }, context)),
        retained,
      );
      assert.deepEqual(json(await tool('postbox_consultation_prepare', body, context)), retained);
      const refused = await tool('postbox_consultation_start', { id: retained.id }, context);
      assert.equal(typeof refused, 'object');
      assert.ok(refused && typeof refused === 'object' && 'isError' in refused && refused.isError);
      assert.match(JSON.stringify(refused), /CONSULTATION_UNSUPPORTED/);
    }
    assert.equal(host.harness.inspection.sdk.callsTo('threads.spawn').length, 0);
    assert.equal(host.harness.inspection.sdk.callsTo('threads.send').length, 0);
    await host.harness.lifecycle.dispose();
    host = undefined;
  }
  const store = new SqliteStore(dbPath);
  try {
    assert.equal(store.listCrewRuns('default').length, 0);
    assert.equal(store.listActors('default').length, 0);
  } finally {
    store.close();
  }
  assert.equal(readFileSync(join(directory, 'source.ts'), 'utf8'), 'retained source sentinel');
  console.log(
    '031 packaged: embedded prepare/CLI/current-profile-preserving-save/cancel/reopen/replay/refusal; zero advisor, actor, crew, SDK spawn/send or source changes. Fake host/spawner only; execution unsupported.',
  );
} finally {
  await host?.harness.lifecycle.dispose();
  if (oldDb === undefined) delete process.env.POSTBOX_DB;
  else process.env.POSTBOX_DB = oldDb;
  if (oldSpawner === undefined) delete process.env.POSTBOX_SPAWNER;
  else process.env.POSTBOX_SPAWNER = oldSpawner;
  rmSync(directory, { recursive: true, force: true });
}
