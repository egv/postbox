import type { ProviderDriverId, QuotaWindowState } from '../../domain/wave1-types';

const HARD_LIMIT_CODE =
  /^(?:usage_limit_(?:reached|exceeded)|rate_limit(?:_(?:error|reached|exceeded))?|insufficient_quota|quota_(?:exceeded|exhausted)|too_many_requests|http_429|429)$/i;
const HARD_LIMIT_MESSAGE =
  /\b(?:(?:usage[_ -]limit|rate[_ -]limit|quota)[_ -](?:hit|exceeded|reached|exhausted)|insufficient[_ -]quota|too[_ -]many[_ -]requests|(?:http(?:\/[\d.]+)?|status(?: code)?|api error)[: =]*429|you(?:'|’)?(?:ve| have) (?:hit|reached) your (?:[\w-]+ )*limit)\b/i;
const ISO_TIMESTAMP =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/i;

function fields(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function number(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function timestamp(value: unknown): number | undefined {
  const epoch = number(value);
  if (epoch !== undefined) return epoch < 1e12 ? epoch * 1000 : epoch;
  if (typeof value === 'string' && ISO_TIMESTAMP.test(value)) return Date.parse(value);
}

function localReset(text: string, now: number): number | undefined {
  const match =
    /\bresets?\s+(?:at\s+)?(?:([A-Za-z]{3,9})\s+(\d{1,2})(?:,| at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s+\(([\w/+-]+)\)/i.exec(
      text,
    );
  if (!match) return;
  const [, month, day, hour, minute, meridiem, zone] = match;
  if (Number(hour) < 1 || Number(hour) > 12 || Number(minute ?? 0) > 59) return;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    });
    function localParts(instant: number) {
      return Object.fromEntries(
        formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]),
      );
    }
    function toInstant(local: number) {
      let instant = local;
      for (let index = 0; index < 3; index++) {
        const parts = localParts(instant);
        const difference =
          local - Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
        if (difference === 0) return instant;
        instant += difference;
      }
      return instant;
    }
    const current = localParts(now);
    const monthIndex = month
      ? 'jan feb mar apr may jun jul aug sep oct nov dec'
          .split(' ')
          .indexOf(month.slice(0, 3).toLowerCase())
      : current.month! - 1;
    if (monthIndex < 0) return;
    const localHour = (Number(hour) % 12) + (meridiem?.toLowerCase() === 'pm' ? 12 : 0);
    const localDay = Number(day ?? current.day);
    const candidate = toInstant(
      Date.UTC(current.year!, monthIndex, localDay, localHour, Number(minute ?? 0)),
    );
    if (candidate > now) return candidate;
    if (!month)
      return toInstant(
        Date.UTC(current.year!, monthIndex, localDay + 1, localHour, Number(minute ?? 0)),
      );
  } catch {
    // An unknown timezone falls back to the provider cooldown.
  }
}

function textReset(text: string, now: number): number | undefined {
  const explicit = /\b(?:resets?[_ ]?at|retry[_ -]after)\s*["']?[:=]?\s*["']?(\d{10,13})\b/i.exec(
    text,
  );
  if (explicit) return timestamp(explicit[1]);
  const iso = ISO_TIMESTAMP.exec(text);
  if (iso) return timestamp(iso[0]);
  const relative =
    /\b(?:resets?\s+in|retry[- ]after|try again in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i.exec(
      text,
    );
  if (relative) {
    const seconds = { s: 1, m: 60, h: 3600, d: 86400 };
    const unit = relative[2]?.[0]?.toLowerCase() as keyof typeof seconds;
    return now + Number(relative[1]) * seconds[unit] * 1000;
  }
  return localReset(text, now);
}

interface Signal {
  hard: boolean;
  percent?: number;
  reset?: number;
}

// Only inspect known diagnostic fields, never tool commands or generated verdicts.
function signals(value: unknown, now: number, depth = 0, rateLimitInfo = false): Signal[] {
  if (depth >= 8) return [];
  if (typeof value === 'string') {
    if (value.trimStart().startsWith('{')) {
      try {
        return signals(JSON.parse(value), now, depth + 1);
      } catch {
        // Human-readable logs sometimes begin with a brace.
      }
    }
    const text = value.trim();
    return HARD_LIMIT_CODE.test(text) || text === 'rate_limits' || HARD_LIMIT_MESSAGE.test(text)
      ? [{ hard: true, reset: textReset(text, now) }]
      : [];
  }
  if (Array.isArray(value))
    return value.slice(0, 100).flatMap((item) => signals(item, now, depth + 1));
  const entry = fields(value);
  if (!entry) return [];
  const retryAfter = number(
    entry.retry_after ?? entry.retryAfter ?? fields(entry.headers)?.['retry-after'],
  );
  const reset =
    timestamp(entry.resetsAt ?? entry.resets_at ?? entry.reset_at) ??
    (retryAfter === undefined ? undefined : now + retryAfter * 1000) ??
    (typeof entry.message === 'string' ? textReset(entry.message, now) : undefined);
  const utilization = number(entry.utilization);
  const percent =
    number(entry.used_percent ?? entry.usedPercent ?? entry.utilizationPct) ??
    (utilization === undefined ? undefined : utilization <= 1 ? utilization * 100 : utilization);
  const status = entry.status ?? entry.statusCode ?? entry.status_code;
  const hard =
    number(status) === 429 ||
    (rateLimitInfo && status === 'rejected') ||
    [entry.type, entry.code, entry.errorCode, entry.error_code].some(
      (code) =>
        (typeof code === 'string' || typeof code === 'number') &&
        HARD_LIMIT_CODE.test(String(code)),
    ) ||
    entry.code === 'rate_limits' ||
    (entry.type === 'rate_limits' &&
      reset !== undefined &&
      percent === undefined &&
      [entry.rate_limits, entry.rateLimits, entry.primary, entry.secondary].every(
        (window) => window === undefined,
      ));
  const inner = [
    entry.error,
    entry.errors,
    entry.message,
    entry.rate_limits,
    entry.primary,
    entry.secondary,
    entry.rateLimits,
  ].flatMap((item) => signals(item, now, depth + 1));
  return [
    ...(hard || percent !== undefined ? [{ hard, percent, reset }] : []),
    ...[...inner, ...signals(entry.rate_limit_info, now, depth + 1, true)].map((signal) => ({
      ...signal,
      reset: signal.reset ?? reset,
    })),
  ];
}

export function classifyProviderQuota(
  provider: ProviderDriverId,
  diagnostic: unknown,
  now: Date | number = Date.now(),
  cooldownMinutes = 30,
  softCeilingPct = 95,
): QuotaWindowState | null {
  const nowMs = Number(now);
  const active = signals(diagnostic, nowMs).flatMap((signal) => {
    const hard = signal.hard || (signal.percent ?? 0) >= 100;
    const knownReset =
      signal.reset !== undefined &&
      Number.isFinite(signal.reset) &&
      signal.reset > nowMs &&
      signal.reset <= 8.64e15
        ? signal.reset
        : undefined;
    if (!hard && (knownReset === undefined || (signal.percent ?? 0) < softCeilingPct)) return [];
    return [
      {
        hard,
        knownReset,
        reset: knownReset ?? nowMs + cooldownMinutes * 60_000,
        percent: signal.percent,
      },
    ];
  });
  // Multiple error records may describe the same rejection, with only one
  // carrying a reset. Prefer a known reset over a guessed cooldown.
  const limit = active.sort(
    (left, right) =>
      Number(right.hard) - Number(left.hard) ||
      Number(right.knownReset !== undefined) - Number(left.knownReset !== undefined) ||
      right.reset - left.reset,
  )[0];
  if (!limit) return null;
  return {
    provider,
    state: limit.hard ? 'paused_limit' : 'soft_throttle',
    utilizationPct: limit.percent ?? null,
    resetsAt: new Date(limit.reset).toISOString(),
    reason: limit.hard ? 'Provider usage limit reached' : 'Provider quota soft ceiling reached',
    updatedAt: new Date(nowMs).toISOString(),
  };
}
