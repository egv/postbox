import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  makeParityHarness,
  callTool,
  callToolExpectError,
  type ParityHarness,
} from '../contract/harness';
import type { Preparation } from '../../specs/031-advisor-council/schemas';
let h: ParityHarness;
let directory: string;
const owner = { tenantId: 'default', actorId: 'owner' };
const headers = { 'x-postbox-actor': 'owner' };
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'postbox-031-'));
  h = await makeParityHarness();
});
afterEach(async () => {
  await h.closeAll();
  rmSync(directory, { recursive: true, force: true });
});
const request = (repoPath: string) => ({
  key: 'prepare',
  repoPath,
  mode: 'council',
  question: 'Which failure is causal?',
  scope: 'Pinned source only',
  options: ['A', 'B'],
  ruleOuts: ['No retry authority'],
  sources: [{ path: 'src/crew.ts', identity: 'base:abc', line: 12 }],
});
it('real HTTP prepares, replays current cancelled state and refuses execution without crew effects', async () => {
  const body = request(directory);
  const r = await h.app.inject({
    method: 'POST',
    url: '/v1/consultations/prepare',
    headers,
    payload: body,
  });
  expect(r.statusCode, r.body).toBe(200);
  const view = r.json<Preparation>();
  expect(view).toMatchObject({
    state: 'prepared',
    version: 1,
    execution: { supported: false },
    selection: { roster: [] },
  });
  expect(view.packet).toContain(
    'This is analysis only. Do NOT edit, create, or delete any files. Do NOT write code or mutate git/crew state.',
  );
  expect(view.packet).toContain('NOT an enforced read-only capability');
  for (const extra of [
    { profiles: ['missing'] },
    { count: 5 },
    { peerTranscript: 'private' },
    { question: 'x'.repeat(4097) },
  ]) {
    const bad = await h.app.inject({
      method: 'POST',
      url: '/v1/consultations/prepare',
      headers,
      payload: { ...body, key: 'bad', ...extra },
    });
    expect(bad.statusCode, bad.body).toBe(400);
  }
  const other = await h.app.inject({
    method: 'POST',
    url: '/v1/consultations/get',
    headers: { 'x-postbox-actor': 'other' },
    payload: { id: view.id },
  });
  expect(other.statusCode).toBe(404);
  const stop = await h.app.inject({
    method: 'POST',
    url: '/v1/consultations/cancel',
    headers,
    payload: { id: view.id, key: 'cancel', expectedVersion: 1, reason: 'Retain evidence' },
  });
  expect(stop.statusCode, stop.body).toBe(200);
  const replay = await h.app.inject({
    method: 'POST',
    url: '/v1/consultations/prepare',
    headers,
    payload: body,
  });
  expect(replay.json()).toEqual(stop.json());
  const start = await h.app.inject({
    method: 'POST',
    url: '/v1/consultations/start',
    headers,
    payload: { id: view.id },
  });
  expect(start.statusCode, start.body).toBe(501);
  expect(start.json().code).toBe('CONSULTATION_UNSUPPORTED');
  expect(h.services.store.listCrewRuns('default')).toEqual([]);
  expect(h.services.store.listActors('default')).toEqual([]);
});
it('real MCP shares strict bodies and owner identity with HTTP', async () => {
  const c = await h.mcpFor(owner);
  const body = request(directory);
  const v = await callTool<Preparation>(c, 'postbox_consultation_prepare', body);
  expect(v.state).toBe('prepared');
  expect(await callTool(c, 'postbox_consultation_get', { id: v.id })).toEqual(v);
  expect(
    (
      await callToolExpectError(c, 'postbox_consultation_prepare', {
        ...body,
        key: 'bad',
        extra: true,
      })
    ).code,
  ).toBe('INVALID_BODY');
  expect((await callToolExpectError(c, 'postbox_consultation_start', { id: v.id })).code).toBe(
    'CONSULTATION_UNSUPPORTED',
  );
  const other = await h.mcpFor({ ...owner, actorId: 'other' });
  expect((await callToolExpectError(other, 'postbox_consultation_get', { id: v.id })).code).toBe(
    'NOT_FOUND',
  );
});
