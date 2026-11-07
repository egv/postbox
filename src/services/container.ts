import type { Clock } from '../domain/clock';
import { systemClock } from '../domain/clock';
import type { Config } from '../config/config';
import type { Store } from '../store/store';
import { ActorService, ensureDefaultTenant } from './actors';
import { BusService } from './bus';
import { WakeupRegistry } from './wakeup';

/** Wired application services shared by the HTTP and MCP transports. */
export interface Services {
  config: Config;
  store: Store;
  clock: Clock;
  wakeup: WakeupRegistry;
  actors: ActorService;
  bus: BusService;
}

export function buildServices(config: Config, store: Store, clock: Clock = systemClock): Services {
  ensureDefaultTenant(store, clock);
  const wakeup = new WakeupRegistry();
  const actors = new ActorService(store, clock);
  const bus = new BusService(store, clock, wakeup, config.maxBodyBytes);
  return { config, store, clock, wakeup, actors, bus };
}
