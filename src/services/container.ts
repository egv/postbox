import { ConsultationsService } from './consultations';
import type { OrdinaryConsultationRuntime } from '../domain/ordinary-consultation';
import { validateSharedConfiguration } from '../contracts/shared';
import { SharedService } from './shared';
import { MissionControlService } from './mission-control';
import { DoctorService } from './doctor';
import type { Clock } from '../domain/clock';
import { systemClock } from '../domain/clock';
import type { Config } from '../config/config';
import type { Store } from '../store/store';
import { ActorService, ensureDefaultTenant } from './actors';
import { BusService } from './bus';
import { TopicService } from './topics';
import { RequestReplyService } from './requestreply';
import { CredentialService } from './credentials';
import { RetentionService } from './retention';
import { PresenceService } from './presence';
import { ReservationService } from './reservations';
import { LivenessReaper } from './reaper';
import { CrewService } from './crew';
import { CrewRolesService } from './crew-roles';
import { CrewProjectsService } from './crew-projects';
import { ProjectConfigService } from './project-config';
import { PreflightService } from './preflight';
import { BbCliSpawner, type Spawner } from './spawner';
import { BbCliProjectResolver, type ProjectResolver } from './project-resolver';
import { BbCliThreadResolver, type ThreadResolver } from './thread-resolver';
import { NoopWaker, type Waker } from './waker';
import { WakeupRegistry } from './wakeup';
import type { SupervisorBridge } from './supervisor-proof';
import { GeneratedStorageService, type GeneratedStorageOptions } from './generated-storage';

/** Wired application services shared by the HTTP and MCP transports. */
export interface Services {
  consultations: ConsultationsService;
  generatedStorage: GeneratedStorageService;
  config: Config;
  shared?: SharedService;
  missionControl: MissionControlService;
  doctor: DoctorService;
  store: Store;
  clock: Clock;
  wakeup: WakeupRegistry;
  actors: ActorService;
  bus: BusService;
  topics: TopicService;
  requestReply: RequestReplyService;
  credentials: CredentialService;
  presence: PresenceService;
  reservations: ReservationService;
  reaper: LivenessReaper;
  retention: RetentionService;
  crew: CrewService;
  crewRoles: CrewRolesService;
  crewProjects: CrewProjectsService;
  projectConfig: ProjectConfigService;
  preflight: PreflightService;
  threadResolver: ThreadResolver;
}

export function buildServices(
  config: Config,
  store: Store,
  clock: Clock = systemClock,
  spawner: Spawner = new BbCliSpawner(),
  waker: Waker = new NoopWaker(),
  threadResolver: ThreadResolver = new BbCliThreadResolver(),
  projectResolver: ProjectResolver = new BbCliProjectResolver(),
  supervisorBridge?: SupervisorBridge,
  ordinaryRuntime?: OrdinaryConsultationRuntime,
  storageOptions: GeneratedStorageOptions = {},
): Services {
  if (!['legacy', 'shared'].includes(config.listenerProfile))
    throw new Error('invalid listener profile');
  if (config.shared) validateSharedConfiguration(config.shared);
  if (config.listenerProfile === 'shared' && !config.shared)
    throw new Error('shared registry configuration is required');
  ensureDefaultTenant(store, clock);
  const wakeup = new WakeupRegistry();
  const actors = new ActorService(store, clock);
  const topics = new TopicService(store, clock);
  const bus = new BusService(store, clock, wakeup, config.maxBodyBytes, topics, config.authMode);
  const requestReply = new RequestReplyService(store, bus, wakeup);
  const credentials = new CredentialService(store, clock);
  // Minutes-scale (config.livenessWindowMs), not the old ~15s — an LLM crew
  // member goes silent for minutes doing real work and must not be reaped.
  const livenessWindowMs = config.livenessWindowMs;
  const presence = new PresenceService(store, clock, livenessWindowMs);
  const reservations = new ReservationService(store, clock);
  const retention = new RetentionService(store, clock, config.retentionMs);
  const crewRoles = new CrewRolesService(store);
  const crewProjects = new CrewProjectsService(store, config);
  const projectConfig = new ProjectConfigService(config);
  const doctor = new DoctorService(store, clock, config);
  // Start may await project resolution before inserting the run. Fence at the
  // insert as well so a concurrent drain cannot admit that run afterward.
  const admissionStore = new Proxy(store, {
    get(target, key): unknown {
      if (key === 'insertCrewRun') {
        const insertCrewRun: Store['insertCrewRun'] = (run) => {
          doctor.assertRunAdmissionAllowed();
          target.insertCrewRun(run);
          doctor.trackRunTenant(run.tenantId);
        };
        return insertCrewRun;
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const crew = new CrewService(
    admissionStore,
    clock,
    spawner,
    config,
    waker,
    crewRoles,
    crewProjects,
    projectConfig,
    presence,
    projectResolver,
    bus,
    supervisorBridge,
  );
  const reaper = new LivenessReaper(store, clock, livenessWindowMs, (actorId, tenantId) =>
    crew.input.expectedWait(actorId, tenantId),
  );
  // A reaped actor's claimed crew task is re-queued so work is never stuck (FR-025).
  reaper.onActorDead((actorId, tenantId) => crew.handleActorDead(actorId, tenantId));
  const shared = config.shared
    ? new SharedService(
        store,
        clock,
        config.shared,
        actors,
        presence,
        bus,
        wakeup,
        config.missionControlUrl,
      )
    : undefined;
  return {
    consultations: new ConsultationsService(store, clock, projectConfig, ordinaryRuntime),
    generatedStorage: new GeneratedStorageService(store, clock, config, storageOptions),
    config,
    ...(shared ? { shared } : {}),
    missionControl: new MissionControlService(store, clock, config, presence, shared),
    doctor,
    store,
    clock,
    wakeup,
    actors,
    bus,
    topics,
    requestReply,
    credentials,
    presence,
    reservations,
    reaper,
    retention,
    crew,
    crewRoles,
    crewProjects,
    projectConfig,
    preflight: new PreflightService({ config, store, projectConfig, projectResolver, crew }),
    threadResolver,
  };
}
