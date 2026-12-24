import { ConsultationsService } from './consultations';
import type { OrdinaryConsultationRuntime } from '../domain/ordinary-consultation';
import type { CrossCrewArbiter } from '../domain/cross-crew';
import { validateSharedConfiguration } from '../contracts/shared';
import { SharedService } from './shared';
import { MissionControlService } from './mission-control';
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
  crossCrewArbiters: readonly CrossCrewArbiter[] = [],
): Services {
  if (!['legacy', 'shared'].includes(config.listenerProfile))
    throw new Error('invalid listener profile');
  if (config.shared) validateSharedConfiguration(config.shared);
  if (config.listenerProfile === 'shared' && !config.shared)
    throw new Error('shared registry configuration is required');
  const legacy = config.listenerProfile === 'legacy';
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
  let retention = legacy ? new RetentionService(store, clock, config.retentionMs) : undefined;
  const crewRoles = new CrewRolesService(store);
  const crewProjects = new CrewProjectsService(store, config);
  const projectConfig = new ProjectConfigService(config);
  // Crew owns supervision and input authority; defer the entire graph for shared listeners.
  let crew: CrewService | undefined;
  const getCrew = () =>
    (crew ??= new CrewService(
      store,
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
    ));
  let reaper: LivenessReaper | undefined;
  const getReaper = () =>
    (reaper ??= new LivenessReaper(store, clock, livenessWindowMs, (actorId, tenantId) =>
      getCrew().input.expectedWait(actorId, tenantId),
    ));
  if (legacy) {
    getCrew();
    // A reaped actor's claimed crew task is re-queued so work is never stuck (FR-025).
    getReaper().onActorDead((actorId, tenantId) => getCrew().handleActorDead(actorId, tenantId));
  }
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
        undefined,
        crossCrewArbiters,
      )
    : undefined;
  const missionControl = new MissionControlService(store, clock, config, presence, shared);
  if (legacy)
    getCrew().onTelemetryInvalidated((tenantId) =>
      missionControl.invalidateStageTelemetry(tenantId),
    );
  shared?.onTelemetryInvalidated((tenantId) => missionControl.invalidateStageTelemetry(tenantId));
  let consultations: ConsultationsService | undefined;
  let generatedStorage: GeneratedStorageService | undefined;
  let preflight: PreflightService | undefined;
  const services: Services = {
    get consultations() {
      return (consultations ??= new ConsultationsService(
        store,
        clock,
        projectConfig,
        ordinaryRuntime,
      ));
    },
    get generatedStorage() {
      return (generatedStorage ??= new GeneratedStorageService(
        store,
        clock,
        config,
        storageOptions,
      ));
    },
    config,
    ...(shared ? { shared } : {}),
    missionControl,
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
    get reaper() {
      return getReaper();
    },
    get retention() {
      return (retention ??= new RetentionService(store, clock, config.retentionMs));
    },
    get crew() {
      return getCrew();
    },
    crewRoles,
    crewProjects,
    projectConfig,
    get preflight() {
      return (preflight ??= new PreflightService({
        config,
        store,
        projectConfig,
        projectResolver,
        crew: getCrew(),
      }));
    },
    threadResolver,
  };
  // Legacy callers retain eager, writable properties in the original construction order.
  return legacy ? { ...services } : services;
}
