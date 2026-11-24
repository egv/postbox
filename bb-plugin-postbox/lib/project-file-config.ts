import type { CrewFileConfig, RolePatch } from '../server';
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
