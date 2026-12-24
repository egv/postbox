import { PostboxError } from '../../domain/errors';

export class VerificationSnapshotDriftError extends PostboxError {
  constructor(message: string) {
    super('CONFLICT', message);
  }
}

export class VerificationAuthorityUnavailableError extends PostboxError {
  constructor(message: string) {
    super('DEPENDENCY_BLOCKED', message);
  }
}

export class VerificationGitResolutionError extends PostboxError {
  constructor(message: string) {
    super('CONFLICT', message);
  }
}

export class VerificationTargetObsoleteError extends PostboxError {
  constructor(
    code: 'CONFLICT' | 'FORBIDDEN' | 'DEPENDENCY_BLOCKED' | 'NOT_FOUND',
    message: string,
  ) {
    super(code, message);
  }
}
