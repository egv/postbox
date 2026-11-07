import pino from 'pino';
import type { Logger } from 'pino';

/** Root structured logger. */
export const logger: Logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });

/** Child logger that threads a correlation id through the request path (Principle V). */
export function withCorrelation(correlationId: string): Logger {
  return logger.child({ correlationId });
}

/** Child logger scoped to a crew run so its lifecycle is reconstructable from logs. */
export function withCrewRun(crewRunId: string): Logger {
  return logger.child({ crewRunId });
}
