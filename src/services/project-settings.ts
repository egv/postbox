import { dirname } from 'node:path';
import { ProjectConfigUpsertSchema } from '../contracts/crew';
import { checked } from '../domain/consultation';
import type { Caller } from '../domain/types';
import type { Services } from './container';
import { configForSerialization, mergeCrewConfig } from './project-config';

/** Shared HTTP/MCP projection, retaining the established role/config semantics. */
export function projectConfigView(
  services: Services,
  tenantId: string,
  repoPath: string,
  withRoleBaseline = false,
) {
  const configPath = services.projectConfig.configPath(repoPath);
  const file = services.projectConfig.read(repoPath);
  const globalRoles = services.crewRoles.list(tenantId);
  const merged = mergeCrewConfig(globalRoles, file);
  return {
    repoPath: dirname(dirname(configPath)),
    configPath,
    config: configForSerialization(file),
    roles: merged.roles,
    maxParallelWorkers: merged.maxParallelWorkers,
    ...(withRoleBaseline ? { globalRoles } : {}),
  };
}
export function updateProjectConfig(
  services: Services,
  caller: Caller,
  input: unknown,
  preserveConsultations = false,
) {
  const request = checked(ProjectConfigUpsertSchema, input, 1024 * 1024);
  // A kind-less overlay is valid only when this tenant already has the role.
  // Resolve before any file replacement, not while constructing the response.
  mergeCrewConfig(services.crewRoles.list(caller.tenantId), request.config);
  services.projectConfig.write(request.repoPath, request.config, preserveConsultations);
  return projectConfigView(services, caller.tenantId, request.repoPath);
}
