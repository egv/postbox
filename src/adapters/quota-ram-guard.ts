import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { freemem } from 'node:os';
import { promisify } from 'node:util';
import { systemClock, type Clock } from '../domain/clock';
import { selectModelCandidate, type RoleModelCandidate } from '../domain/model-failover';
import type { ProviderDriverId, QuotaWindowState, WaitReason } from '../domain/wave1-types';
import { classifyProviderQuota } from './providers/quota';

export { classifyProviderQuota };

const exec = promisify(execFile);
const bytesPerMb = 1024 ** 2;

export function parseProcMeminfo(text: string): number | null {
  const available = /^MemAvailable:[ \t]+(\d+)[ \t]+kB[ \t]*$/m.exec(text);
  return available ? Math.floor(Number(available[1]) / 1024) : null;
}

export function parseVmStat(text: string): number | null {
  const pageSize = Number(/\bpage size of (\d+) bytes\b/.exec(text)?.[1]);
  const freePages = Number(/^Pages free:[ \t]+(\d+)\.[ \t]*$/m.exec(text)?.[1]);
  if (!(pageSize > 0) || !Number.isFinite(freePages)) return null;
  const inactive = Number(/^Pages inactive:[ \t]+(\d+)\.[ \t]*$/m.exec(text)?.[1] ?? 0);
  const speculative = Number(/^Pages speculative:[ \t]+(\d+)\.[ \t]*$/m.exec(text)?.[1] ?? 0);
  return Math.floor(((freePages + inactive + speculative) * pageSize) / bytesPerMb);
}

interface HostMemoryProbeOptions {
  platform?: NodeJS.Platform;
  readMeminfo?: () => string | Promise<string>;
  readVmStat?: () => string | Promise<string>;
  freeMemoryBytes?: () => number;
}

export async function readAvailableMemoryMb(options: HostMemoryProbeOptions = {}): Promise<number> {
  const platform = options.platform ?? process.platform;
  try {
    if (platform === 'linux') {
      const text = await (options.readMeminfo?.() ?? readFile('/proc/meminfo', 'utf8'));
      const available = parseProcMeminfo(text);
      if (available !== null) return available;
    } else if (platform === 'darwin') {
      const text = options.readVmStat
        ? await options.readVmStat()
        : (await exec('/usr/bin/vm_stat', [], { shell: false, timeout: 1_500, maxBuffer: 16_384 }))
            .stdout;
      const available = parseVmStat(text);
      if (available !== null) return available;
    }
  } catch {
    // procfs can be absent in containers, and vm_stat can be unavailable.
  }
  return Math.floor((options.freeMemoryBytes ?? freemem)() / bytesPerMb);
}

export interface QuotaRamGuardOptions {
  clock?: Clock;
  memoryProbe?: () => number | Promise<number>;
  minFreeMemoryMb?: number;
  defaultQuotaCooldownMinutes?: number;
  softCeilingPct?: number;
}

type Admission =
  | { allowed: true }
  | { allowed: false; waitReason: Extract<WaitReason, 'none'>; manuallyPaused: true }
  | {
      allowed: false;
      waitReason: Extract<WaitReason, 'quota_hibernating'>;
      quota: QuotaWindowState;
    }
  | {
      allowed: false;
      waitReason: Extract<WaitReason, 'memory_pressure'>;
      availableMemoryMb: number;
      minFreeMemoryMb: number;
    };

interface QuotaRelease {
  provider: ProviderDriverId;
  attempt: number;
  retryCost: 0;
  resetsAt: string;
  waitReason: Extract<WaitReason, 'quota_hibernating'>;
}

type ActiveMode = Exclude<QuotaWindowState['state'], 'ok'>;
type ActiveWindow = QuotaWindowState & { state: ActiveMode; resetsAt: string };
const validNumber = (value: number, min: number, max: number) =>
  Number.isFinite(value) && value >= min && value <= max;

export class QuotaRamGuard {
  private readonly limits = new Map<ProviderDriverId, Partial<Record<ActiveMode, ActiveWindow>>>();
  private readonly clock: Clock;
  private readonly memoryProbe: () => number | Promise<number>;
  private readonly minFreeMemoryMb: number;
  private readonly cooldownMinutes: number;
  private readonly softCeilingPct: number;
  private manuallyPaused = false;

  constructor(options: QuotaRamGuardOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.memoryProbe = options.memoryProbe ?? readAvailableMemoryMb;
    const minFree = options.minFreeMemoryMb ?? Number(process.env.POSTBOX_MIN_FREE_MB ?? NaN);
    this.minFreeMemoryMb = validNumber(minFree, 0, Number.MAX_SAFE_INTEGER) ? minFree : 1536;
    const cooldown = options.defaultQuotaCooldownMinutes ?? 30;
    this.cooldownMinutes = validNumber(cooldown, 1, 10_080) ? cooldown : 30;
    const ceiling = options.softCeilingPct ?? 95;
    this.softCeilingPct = validNumber(ceiling, 1, 100) ? ceiling : 95;
  }

  observe(provider: ProviderDriverId, diagnostic: unknown): QuotaWindowState | null {
    const signal = classifyProviderQuota(
      provider,
      diagnostic,
      this.clock.now(),
      this.cooldownMinutes,
      this.softCeilingPct,
    );
    if (signal) this.recordQuota(signal);
    return signal;
  }

  recordQuota(signal: QuotaWindowState): void {
    if (signal.state === 'ok') return;
    const now = this.clock.now().getTime();
    let reset = Date.parse(signal.resetsAt ?? '');
    if (!Number.isFinite(reset) && signal.state === 'paused_limit')
      reset = now + this.cooldownMinutes * 60_000;
    if (
      !(reset > now) ||
      (signal.state === 'soft_throttle' && (signal.utilizationPct ?? 0) < this.softCeilingPct)
    )
      return;
    const limits = this.limits.get(signal.provider) ?? {};
    const previous = limits[signal.state];
    if (
      previous &&
      (Date.parse(previous.resetsAt) > reset ||
        (Date.parse(previous.resetsAt) === reset &&
          Date.parse(previous.updatedAt) > Date.parse(signal.updatedAt)))
    )
      return;
    limits[signal.state] = {
      ...signal,
      state: signal.state,
      resetsAt: new Date(reset).toISOString(),
    };
    this.limits.set(signal.provider, limits);
  }

  async hibernateAssignment(
    signal: QuotaWindowState,
    attempt: number,
    release: (quota: QuotaRelease) => void | Promise<void>,
  ): Promise<void> {
    this.recordQuota(signal);
    if (signal.state !== 'paused_limit') return;
    const quota = this.quota(signal.provider);
    const reportedReset = Date.parse(signal.resetsAt ?? '');
    const resetsAt =
      quota?.state === 'paused_limit'
        ? quota.resetsAt
        : new Date(Number.isFinite(reportedReset) ? reportedReset : this.clock.now()).toISOString();
    await release({
      provider: signal.provider,
      attempt,
      retryCost: 0,
      resetsAt,
      waitReason: 'quota_hibernating',
    });
  }

  quota(provider: ProviderDriverId): ActiveWindow | null {
    const limits = this.limits.get(provider);
    const now = this.clock.now().getTime();
    for (const window of [limits?.paused_limit, limits?.soft_throttle]) {
      if (window && Date.parse(window.resetsAt) > now) return { ...window };
    }
    return null;
  }

  selectCandidate(candidates: readonly RoleModelCandidate[], available: Iterable<string>) {
    const pauses = [...this.limits.values()].flatMap(({ paused_limit }) =>
      paused_limit ? [paused_limit] : [],
    );
    const decision = selectModelCandidate(candidates, pauses, available, this.clock.now());
    if (decision.reason === 'all_candidates_exhausted')
      return { ...decision, waitReason: 'quota_hibernating' as const };
    if (decision.reason === 'primary_quota_hibernating')
      return {
        ...decision,
        primaryResetsAt: pauses.find(({ provider }) => provider === candidates[0]?.provider)
          ?.resetsAt,
      };
    return decision;
  }

  setManuallyPaused(paused: boolean): void {
    this.manuallyPaused = paused;
  }

  clearProviderLimit(provider: ProviderDriverId): void {
    this.limits.delete(provider);
  }

  reconcileQuotaResumes(): ProviderDriverId[] {
    if (this.manuallyPaused) return [];
    const now = this.clock.now().getTime();
    const resumed: ProviderDriverId[] = [];
    for (const [provider, limits] of this.limits) {
      for (const mode of ['paused_limit', 'soft_throttle'] as const) {
        const window = limits[mode];
        if (window && Date.parse(window.resetsAt) <= now) delete limits[mode];
      }
      if (!limits.paused_limit && !limits.soft_throttle) {
        this.limits.delete(provider);
        resumed.push(provider);
      }
    }
    return resumed;
  }

  async admit(provider: ProviderDriverId, busySlots: number): Promise<Admission> {
    const hold = this.admissionHold(provider);
    if (hold) return hold;
    if (busySlots === 0) return { allowed: true };
    const measured = await Promise.resolve()
      .then(this.memoryProbe)
      .catch(() => 0);
    const currentHold = this.admissionHold(provider);
    if (currentHold) return currentHold;
    const available = validNumber(measured, 0, Number.MAX_SAFE_INTEGER) ? measured : 0;
    if (available < this.minFreeMemoryMb)
      return {
        allowed: false,
        waitReason: 'memory_pressure',
        availableMemoryMb: available,
        minFreeMemoryMb: this.minFreeMemoryMb,
      };
    return { allowed: true };
  }

  /** Recheck known holds immediately before starting a process. */
  admissionHold(provider: ProviderDriverId): Exclude<Admission, { allowed: true }> | null {
    if (this.manuallyPaused) return { allowed: false, waitReason: 'none', manuallyPaused: true };
    const quota = this.quota(provider);
    return quota ? { allowed: false, waitReason: 'quota_hibernating', quota } : null;
  }
}
