import pino from 'pino';
import type { Logger } from 'pino';

/** Captured log records when capture is enabled (tests/observability checks). */
const captured: Array<Record<string, unknown>> = [];
let capturing = false;

const captureStream = {
  write(line: string): void {
    // Always emit to stdout (production logging); also capture when a test asked.
    process.stdout.write(line);
    if (!capturing) return;
    try {
      captured.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // ignore non-JSON lines
    }
  },
};

/** Root structured logger. Writes to a stream that can be captured for tests. */
export const logger: Logger = pino(
  {
    level: process.env.LOG_LEVEL ?? 'info',
    redact: {
      paths: [
        'req.headers["x-postbox-supervisor-proof"]',
        'headers["x-postbox-supervisor-proof"]',
        'req.headers["x-postbox-member-proof"]',
        'headers["x-postbox-member-proof"]',
      ],
      remove: true,
    },
  },
  captureStream,
);

/** Begin capturing structured log records; returns the (cleared) buffer. */
export function startLogCapture(): Array<Record<string, unknown>> {
  captured.length = 0;
  capturing = true;
  logger.level = 'info';
  return captured;
}

export function stopLogCapture(): void {
  capturing = false;
}

/** Child logger that threads a correlation id through the request path (Principle V). */
export function withCorrelation(correlationId: string): Logger {
  return logger.child({ correlationId });
}

/** Child logger scoped to a crew run so its lifecycle is reconstructable from logs. */
export function withCrewRun(crewRunId: string): Logger {
  return logger.child({ crewRunId });
}
