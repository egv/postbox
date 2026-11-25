import { setTimeout as delay } from 'node:timers/promises';
import type { createFakePluginHost } from '@get-bb/plugin-sdk/testing';

/** Fake SDK exposes service registration but deliberately does not autostart it. */
export async function startFakeCommittedService(host: ReturnType<typeof createFakePluginHost>) {
  const service = host.harness.behavior.runService('engine');
  const finished = service.done.then(() => { throw new Error('Postbox service ended before readiness'); });
  await Promise.race([finished, (async () => {
    for (let pass = 0; pass < 250; pass++) {
      const result = await host.harness.behavior.callRpc('getGlobalMemberLimit', null) as { ok: boolean; error?: { code: string } };
      if (result.ok || result.error?.code === 'engineError') return;
      await delay(20);
    }
    throw new Error('Postbox committed service did not become ready');
  })()]);
  return service;
}
