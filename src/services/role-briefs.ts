export interface RoleBriefParams {
  /** The role's prompt template (RoleDefinition.prompt) with placeholders. */
  prompt: string;
  crewRunId: string;
  workingContextPath: string;
  brief: string;
  /** The planner's available-roles roster block ({roleRoster}); '' when none. */
  roleRoster?: string;
}

/**
 * Resolve a role's prompt template into the concrete initial brief a spawned
 * crew agent receives (feature 006 FR-004). The template is the stored, editable
 * {@link RoleDefinition.prompt}; this interpolates the run placeholders in a
 * single pass so brief text is inserted literally and never re-expanded. A
 * built-in preset interpolates to exactly the pre-006 output, so behavior is
 * unchanged until the preset is edited.
 */
export function buildRoleBrief(p: RoleBriefParams): string {
  const values: Record<string, string> = {
    crewRunId: p.crewRunId,
    workingContextPath: p.workingContextPath,
    brief: p.brief,
    roleRoster: p.roleRoster ?? '',
  };
  return p.prompt.replace(
    /\{(crewRunId|workingContextPath|brief|roleRoster)\}/g,
    (_match, key: string) => values[key] ?? '',
  );
}
