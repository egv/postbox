/** Machine-readable error codes returned by every operation (Principle V). */
export type ErrorCode =
  | 'CONSULTATION_UNSUPPORTED'
  | 'BAD_REQUEST'
  | 'STALE_REVISION'
  | 'STALE_ASSIGNMENT'
  | 'CAPACITY_EXCEEDED'
  | 'DEPENDENCY_BLOCKED'
  | 'DESIGN_NOT_ACCEPTED'
  | 'UNCERTAIN'
  | 'EXTERNAL_UNAVAILABLE'
  | 'UNSUPPORTED_CAPABILITY'
  | 'RATE_LIMITED'
  | 'UNKNOWN_RECIPIENT'
  | 'INVALID_BODY'
  | 'FORBIDDEN'
  | 'UNAUTHENTICATED'
  | 'RESERVATION_CONFLICT'
  | 'INVALID_PLAN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

/** A single error type carrying a machine-readable code — never a bare throw. */
export class PostboxError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'PostboxError';
    this.code = code;
  }
}

/** HTTP status mapping for each error code. */
export const httpStatusForCode: Record<ErrorCode, number> = {
  CONSULTATION_UNSUPPORTED: 501,
  BAD_REQUEST: 400,
  STALE_REVISION: 409,
  STALE_ASSIGNMENT: 409,
  CAPACITY_EXCEEDED: 409,
  DEPENDENCY_BLOCKED: 409,
  DESIGN_NOT_ACCEPTED: 403,
  UNCERTAIN: 409,
  EXTERNAL_UNAVAILABLE: 503,
  UNSUPPORTED_CAPABILITY: 422,
  RATE_LIMITED: 429,
  UNKNOWN_RECIPIENT: 400,
  INVALID_BODY: 400,
  FORBIDDEN: 403,
  UNAUTHENTICATED: 401,
  RESERVATION_CONFLICT: 409,
  INVALID_PLAN: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INTERNAL: 500,
};
