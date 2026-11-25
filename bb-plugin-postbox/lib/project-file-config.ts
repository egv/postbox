import type { CrewFileConfig, ProjectConfigView, RolePatch } from '../server';

/** Compare the editable baseline by value, not by YAML/JSON mapping order. */
export function projectEditorFingerprint(view: ProjectConfigView): string {
  // Consultation settings are not editable here; the preserving POST owns them.
  return JSON.stringify(
    [view.repoPath, view.config.maxParallelWorkers, view.config.roles, view.roles, view.globalRoles],
    (_key, value: unknown) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
      const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return Object.fromEntries(entries);
    },
  );
}

export function buildProjectFileConfig(
  original: CrewFileConfig,
  max: number | undefined,
  roles: Record<string, RolePatch>,
): CrewFileConfig {
  return {
    ...(original.consultations ? { consultations: original.consultations } : {}),
    ...(max !== undefined ? { maxParallelWorkers: max } : {}),
    ...(Object.keys(roles).length ? { roles } : {}),
  };
}
