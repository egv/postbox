import { expect, it } from 'vitest';
import { rpcContract } from '../../bb-plugin-postbox/server';

it('provides typed null-input cleanup and preview contracts', () => {
  const contract = rpcContract as unknown as Record<
    string,
    {
      input: { safeParse: (v: unknown) => { success: boolean } };
      output: { safeParse: (v: unknown) => { success: boolean } };
    }
  >;
  for (const name of ['previewFinishedCrewThreads', 'cleanupFinishedCrewThreads']) {
    expect(contract[name]).toBeDefined();
    expect(contract[name]!.input.safeParse(null).success).toBe(true);
    expect(contract[name]!.input.safeParse({}).success).toBe(false);
    expect(
      contract[name]!.output.safeParse({
        ok: true,
        data: {
          version: 1,
          examined: 0,
          eligible: 0,
          updated: 0,
          archived: 0,
          skipped: 0,
          errors: 0,
          entries: [],
          omitted: 0,
        },
      }).success,
    ).toBe(true);
    expect(contract[name]!.output.safeParse({ ok: true, data: {} }).success).toBe(false);
  }
});

it('exposes a bounded typed coverage audit without changing cleanup', () => {
  const contract = rpcContract as unknown as Record<
    string,
    {
      input: { safeParse(v: unknown): { success: boolean } };
      output: { safeParse(v: unknown): { success: boolean } };
    }
  >;
  const audit = contract.auditCrewThreadCoverage!;
  expect(audit).toBeDefined();
  expect(audit.input.safeParse(null).success).toBe(true);
  expect(audit.input.safeParse({}).success).toBe(false);
  expect(
    audit.output.safeParse({
      ok: true,
      data: {
        version: 1,
        scope: 'visible unarchived Postbox-looking threads',
        candidates: 2,
        matched: 1,
        unmatched: 1,
        entries: [{ id: 'unknown', title: 'postbox worker unknown' }],
        omitted: 0,
      },
    }).success,
  ).toBe(true);
  expect(audit.output.safeParse({ ok: true, data: { version: 1 } }).success).toBe(false);
});
