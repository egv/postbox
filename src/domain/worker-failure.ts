/** Free-form provider diagnostics may contain credentials, paths or source. Project only known causes. */
const reasons = [
  [/index\.lock|Git index/i, 'Git index write denied'],
  [/listen EPERM|loopback|sandbox/i, 'sandbox restricted the command'],
  [/dependencies|cannot find module|module not found/i, 'missing or mismatched dependencies'],
  [/typecheck|type check|error TS\d+/i, 'typecheck failed'],
  [/\blint\b|eslint|prettier/i, 'lint failed'],
  [/tests? failed|failing tests?|vitest/i, 'tests failed'],
  [/verification/i, 'isolated verification failed'],
  [/no edits/i, 'worker produced no edits'],
  [/runner commit/i, 'runner commit failed'],
  [/rescue restore/i, 'rescue restore failed'],
  [/time[ -]?out|timed out/i, 'command timed out'],
  [/permission denied|operation not permitted|EACCES/i, 'permission denied'],
] as const;

const defaultFailureLabel = 'Provider reported incomplete work';
const allowedLabels = new Set<string>([defaultFailureLabel, ...reasons.map(([, label]) => label)]);

export function workerFailure(note: unknown): string {
  const text = typeof note === 'string' ? note.slice(0, 4096) : '';
  const matches = reasons.filter(([pattern]) => pattern.test(text)).map(([, reason]) => reason);
  return matches.length ? matches.join('; ') : defaultFailureLabel;
}

/** Accept only exact fixed labels emitted by workerFailure(), rejecting arbitrary wire text. */
export function allowedFailureCause(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const labels = raw
    .split('; ')
    .map((part) => part.trim())
    .filter((part) => allowedLabels.has(part));
  const unique = [...new Set(labels)];
  return unique.length ? unique.join('; ') : undefined;
}
