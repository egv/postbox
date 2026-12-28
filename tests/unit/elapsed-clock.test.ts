import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import { createElapsedClockAdvance } from '../helpers/elapsed-clock';

describe('elapsed fixture clock', () => {
  const start = Date.parse('2026-12-28T12:00:00.000Z');

  it('does not consume lease time when assertions poll without elapsed runtime', () => {
    const clock = new FakeClock(new Date(start));
    const advance = createElapsedClockAdvance(clock, () => 100);
    for (let poll = 0; poll < 1000; poll++) advance();
    expect(clock.now().getTime()).toBe(start);
  });

  it('accumulates fractional polling intervals without losing elapsed milliseconds', () => {
    const clock = new FakeClock(new Date(start));
    let runtime = 100.25;
    const advance = createElapsedClockAdvance(clock, () => runtime);
    for (let poll = 1; poll <= 1000; poll++) {
      runtime += 0.25;
      advance();
      expect(clock.now().getTime()).toBe(start + Math.floor(poll / 4));
    }
    expect(clock.now().getTime()).toBe(start + 250);
  });

  it('advances once per elapsed millisecond even when called repeatedly', () => {
    const clock = new FakeClock(new Date(start));
    let runtime = 0;
    const advance = createElapsedClockAdvance(clock, () => runtime);
    runtime = 20_000;
    advance();
    for (let poll = 0; poll < 10; poll++) advance();
    expect(clock.now().getTime()).toBe(start + 20_000);
    runtime += 0.75;
    advance();
    expect(clock.now().getTime()).toBe(start + 20_000);
    runtime += 0.25;
    advance();
    expect(clock.now().getTime()).toBe(start + 20_001);
  });

  it('preserves a 60-second lease through a 20-second wait polling every 40ms', () => {
    const clock = new FakeClock(new Date(start));
    let runtime = 0;
    const advance = createElapsedClockAdvance(clock, () => runtime);
    const leaseExpiresAt = start + 60_000;
    for (let poll = 0; poll < 500; poll++) {
      runtime += 40;
      advance();
    }
    expect(clock.now().getTime()).toBe(start + 20_000);
    expect(leaseExpiresAt - clock.now().getTime()).toBe(40_000);
    runtime = 60_000;
    advance();
    expect(clock.now().getTime()).toBe(leaseExpiresAt);
  });

  it('does not rewind or double-count elapsed time if the supplied timer moves backwards', () => {
    const clock = new FakeClock(new Date(start));
    let runtime = 100;
    const advance = createElapsedClockAdvance(clock, () => runtime);
    runtime = 120;
    advance();
    runtime = 110;
    advance();
    expect(clock.now().getTime()).toBe(start + 20);
    runtime = 125;
    advance();
    expect(clock.now().getTime()).toBe(start + 25);
  });
});
