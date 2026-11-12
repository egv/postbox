# Preference initialization addendum

Status: awaiting independent acceptance before this seam is implemented.

The existing temporary helper has separate enabled and hideCrewThreads choices.
The integrated main must support both rather than treating hide=true as enabled.
Add main plugin setting organizeCrewThreads:boolean (default true). The later
handoff maps helper enabled to this setting and hideCrewThreads unchanged,
pre-seeded before main activation. No live settings are read or changed now.

Reusable organizer dependencies gain optional automatic:boolean (default true).
Manual reconcile/preview/cleanup remain available when false. setAutomatic(bool)
changes future automatic scheduling on the existing controller, never creates a
second one. Disabling prevents queued automatic work from starting; an already
started policy operation may finish. Disposal overrides every setting/wake,
rejects new/queued explicit calls and drains begun work per the accepted plan.

The main plugin awaits settings.get before constructing the controller and passes
both values. Settings callbacks only call inert-when-disposed controller methods.
Harness cases cover disabled startup without any native mutation, explicit manual
preview, toggle coalescing, disable-before-queued-start, enable after disposal,
visibility carried before the first write, and drain-before-engine shutdown.
Canonical metadata ownership/pending intents/history remain unchanged.

This adds no separate owner confirmation or hidden activation workflow. Actual
legacy helper in-flight settlement/unload is still a later independently observed
window requirement; the new method cannot drain an old installed helper.

## Initialization and scheduling linearization

Register the settings listener BEFORE the first awaited get or engine bootstrap.
Buffer full validated snapshots with a monotonic local event sequence. Once get
resolves, prefer any buffered snapshot over that read. Before construction,
re-read the buffer after every await; construct one controller synchronously with
automation disabled, then apply the latest enabled/hide snapshot together through
setPreferences. There is no await between selecting that snapshot and applying
it. A later delivered snapshot is applied as one atomic preference change. The
operation's linearization point is its queue-head epoch check: settings events
observed before this point govern it; already-begun policy may finish afterward.
Do not invent a guarantee about unobserved host state or out-of-order events the
SDK does not expose; verify its ordered full-snapshot delivery with the real SDK
fake host and retain real-host ordering as a later acceptance boundary.

Register an initialization-disposal guard before the first await. On disposal,
mark it closed immediately and drain any constructed controller; an unresolved
get/engine bootstrap must not subsequently construct a controller or schedule a
wake. On get failure reject initialization without automatic work. Late settings
callbacks are inert. If engine bootstrap completed during disposal, close that
newly created engine before returning; do not leak it into a disposed host.

Every preference change increments an automation epoch, invalidating all queued
older automatic jobs, including across disable/re-enable. Each queued job checks
its captured epoch and current enabled/disposed state at the head of the serial
queue. A false-to-true change first applies latest hide, then schedules one fresh
coalesced reconciliation to catch changes missed while disabled. Native wakes
coalesce within the current epoch. Explicit operations use the current policy
when they reach the head; a previously begun operation retains its documented
right to finish. Disposal invalidates every epoch permanently.

Tests cover a settings update during a deliberately delayed initial read,
changes while disabled, false→true→false, fresh enable with latest visibility,
stale jobs across disable/re-enable, get failure and disposal during initialization,
in addition to the actual SDK hook/drain and later-window limitations above.
