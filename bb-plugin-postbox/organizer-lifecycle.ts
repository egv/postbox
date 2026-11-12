type Preferences = { automatic: boolean; desiredVisibility: "hidden" | "visible" };
type SavedPreferences = { organizeCrewThreads: boolean; hideCrewThreads: boolean };
type Controller = { setPreferences(preferences: Preferences): void; dispose(): Promise<void> };
type Engine = { dispose(): Promise<void> };

/** Subscribe before the first await; own initialization and shutdown as one lifecycle. */
export function createOrganizerLifecycle<T extends SavedPreferences>(
  settings: { get(): Promise<T>; onChange(callback: (next: T, previous: T) => void): void },
  registerDispose: (callback: () => Promise<void>) => void,
) {
  let latest: Preferences | undefined;
  let closed = false;
  let controller: Controller | undefined;
  let engine: Promise<Engine> | undefined;
  let drain: Promise<void> | undefined;
  const preferences = (value: T): Preferences => ({
    automatic: value.organizeCrewThreads,
    desiredVisibility: value.hideCrewThreads ? "hidden" : "visible",
  });
  const ensureOpen = () => { if (closed) throw new Error("Organizer lifecycle disposed"); };
  function dispose(): Promise<void> {
    if (drain) return drain;
    closed = true;
    drain = (async () => {
      try { await controller?.dispose(); }
      finally {
        const started = await engine?.catch(() => undefined);
        await started?.dispose();
      }
    })();
    return drain;
  }
  registerDispose(dispose);
  settings.onChange((next) => {
    if (closed) return;
    latest = preferences(next);
    controller?.setPreferences(latest);
  });
  return {
    async read(): Promise<T> {
      try {
        ensureOpen();
        const initial = await settings.get();
        ensureOpen();
        latest ??= preferences(initial);
        return initial;
      } catch (error) { closed = true; throw error; }
    },
    async startEngine<E extends Engine>(factory: () => Promise<E>): Promise<E> {
      ensureOpen();
      if (engine) throw new Error("Engine already owned");
      const starting = factory();
      engine = starting;
      const started = await starting;
      ensureOpen();
      return started;
    },
    attach<C extends Controller>(factory: (initial: Preferences) => C): C {
      ensureOpen();
      if (controller) throw new Error("Organizer already attached");
      if (!latest) throw new Error("Organizer preferences not loaded");
      const instance = factory({ ...latest, automatic: false });
      controller = instance;
      ensureOpen();
      instance.setPreferences(latest);
      return instance;
    },
    dispose,
  };
}
