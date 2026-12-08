import {
  CrewDrainRequestSchema,
  DoctorQuerySchema,
  DoctorRepairRequestSchema,
} from '../../contracts/doctor';
import {
  doctorQueryOptions,
  doctorTenant,
  drainRequest,
  parseDoctorRequest,
} from '../../http/routes/doctor';
import type { ToolDef } from './registry';

export const doctorTools: ToolDef[] = [
  {
    name: 'postbox_doctor',
    description: 'Inspect Postbox health and upgrade readiness.',
    inputSchema: DoctorQuerySchema,
    handler: (services, ctx, args) =>
      services.doctor.diagnose(doctorTenant(ctx), doctorQueryOptions(args)),
  },
  {
    name: 'postbox_doctor_repair',
    description: 'Apply a repair against the report revision.',
    inputSchema: DoctorRepairRequestSchema,
    handler: (services, ctx, args) =>
      services.doctor.repair(
        doctorTenant(ctx),
        parseDoctorRequest(DoctorRepairRequestSchema, args),
      ),
  },
  {
    name: 'postbox_crew_drain',
    description: 'Arm, resume, or inspect maintenance drain.',
    inputSchema: CrewDrainRequestSchema,
    handler: (services, ctx, args) =>
      services.doctor.updateDrain(doctorTenant(ctx), drainRequest(args)),
  },
];
