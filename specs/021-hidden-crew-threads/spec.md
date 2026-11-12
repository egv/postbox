# Hidden crew threads

The user wants crew conversations out of the ordinary sidebar because they mix
with personal work. Native BB hidden visibility is preferred over a folder.

## User story

Crew members keep working in the background. The sidebar shows the user's own
conversations, while Postbox remains the place to inspect runs and open member
chats. The behavior applies to existing and future members of every crew role.

## Requirements

- **FR-001**: Hide authoritative unarchived crew members, including coordinators,
  workers, reviewers and custom roles, without targeting title-prefix matches or
  ordinary initiating/user conversations. Use the shared live/historical source.
- **FR-002**: Add a global `hideCrewThreads` boolean preference, enabled by default
  in Postbox and the temporary organizer host. True keeps managed crew members
  hidden; false makes them visible. This is an explicit global visibility policy,
  not a per-member manual override. Existing manual title/parent protection stays.
- **FR-003**: Newly spawned Postbox members use native hidden visibility at
  creation. Startup, linkage/activity reconciliation and bounded early-event
  recovery enforce the configured preference for existing/older engine spawns.
- **FR-004**: Visibility changes are metadata changes only. They must not stop,
  archive, delete, unpin, message or restart agents, or change their provider,
  model, permissions, environment, task ownership or review state. A failed SDK
  update is observable and retryable; counts represent successful effects.
- **FR-005**: Hidden members remain accessible through Postbox member links and
  native direct thread reads. Organization and safe terminal cleanup continue to
  work with hidden threads. Preview remains read-only, including visibility.
- **FR-006**: Use the same reusable organizer policy in the integrated plugin and
  independent host; add meaningful RED/GREEN policy, adapter, spawn and lifecycle
  regressions, installed preference/access instructions and full validation.

## Implementation boundaries

Prefer an optional desired visibility (`hidden`/`visible`) option on the shared
controller, so old callers that do not request visibility control keep their
existing behavior. SDK updates must verify the returned visibility and patch only
that field. Visibility is controlled by the global preference; it need not be
added to title/parent management metadata or its pending-intent schema.

The original embedded Postbox engine is busy. Do not reload it. The operator will
activate the shared policy through the existing independent host and hide current
threads immediately; the spawner's native creation default will be included in
the prepared integrated update. The existing early-event recovery covers new
members from the older running engine without interrupting them.

Keep all 015/017/018/019 work, historical inventory coverage, cascade/workspace
safety and normal parent-notification suppression. No new storage migration or
public engine protocol is needed. No commit, push, PR or production actions by
the implementation crew. The operator owns `.operator/` and live deployment.

## Acceptance

1. Active crew threads disappear from the ordinary sidebar and keep running;
   user conversations remain visible.
2. A later member is hidden automatically. The prepared spawner passes
   `--visibility hidden` for every role.
3. Postbox can open a hidden member; preview changes no native fields; terminal
   cleanup can inspect and archive eligible hidden members.
4. Toggling the global preference off reveals crew members and turning it back
   on hides them, without changing their execution or manual titles/parents.
