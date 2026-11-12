/** Normalize lexical repo-relative prefixes without consulting the filesystem. */
export function normalizeTerritory(territory: readonly string[] = []): string[] {
  const normalized = new Set<string>();
  for (const entry of territory) {
    if (entry.startsWith('/') || /^[a-zA-Z]:/.test(entry) || /[\\\0*?\[\]]/.test(entry)) {
      throw new Error('Invalid territory prefix');
    }
    const segments = entry.split('/');
    if (segments.includes('..')) throw new Error('Invalid territory prefix');
    const prefix = segments.filter((segment) => segment !== '' && segment !== '.').join('/');
    if (!prefix) throw new Error('Invalid territory prefix');
    normalized.add(prefix);
  }
  return [...normalized];
}

/** Return normalized matching pairs, preserving the order of both input lists. */
export function territoryOverlap(
  left: readonly string[] = [],
  right: readonly string[] = [],
): Array<{ left: string; right: string }> {
  const pairs: Array<{ left: string; right: string }> = [];
  for (const a of normalizeTerritory(left)) {
    for (const b of normalizeTerritory(right)) {
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        pairs.push({ left: a, right: b });
      }
    }
  }
  return pairs;
}
