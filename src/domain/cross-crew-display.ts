/** Disclosure filters shared by durable warnings and defensive dashboard projection. */
const sensitiveText =
  /(?:bearer|password|secret|credential|api[_-]?key|access[_-]?token|auth[_-]?token|tok_|gh[pousr]_|github_pat_|(?:^|[.:/_-])sk-|xox[baprs]-|(?:akia|asia)[a-z0-9]{16}|eyJ[a-z0-9_-]*\.[a-z0-9_-]+\.[a-z0-9_-]+)/i;
const privatePath =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git|\.ssh|\.aws|\.npmrc|\.netrc|id_rsa|id_ed25519)(?:\/|$)|\.(?:pem|p12|pfx|key)$/i;

export const isPublicCrossCrewText = (value: string): boolean => !sensitiveText.test(value);
export const isPublicCrossCrewPath = (value: string): boolean =>
  isPublicCrossCrewText(value) && !privatePath.test(value);
