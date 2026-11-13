# 027 — Replace a dead worker while another worker is busy

Status: design review pending. Scope: bounded offline scheduler correction on
frozen PR9 176c440; PR9/PR10/026/live source and runtime remain unchanged.

## User scenarios and testing

### P1 — Fill the vacant worker slot (MVP)
An executing crew capped at two workers has task A claimed by a surviving worker
and task B requeued READY after its worker dies. Healing creates one replacement
for B. A stays claimed; attempts, accepted reviews, dependencies and source remain
intact. The replacement can claim B in the SAME run. Independent test: both stores,
FakeClock/FakeSpawner, real handleActorDead/reaper -> heal -> claim flow, no agents.

### P2 — Preserve availability and admission bounds
Available same-role active/spawning workers serve ready work without extra spawns;
busy workers cannot be counted as available. Custom worker roles match only their
role's work. Worker spawn reservations respect aggregate per-run worker-kind live
slots, task claim headroom, and existing engine/tenant maxWorkers accounting.
Independent tests include busy+idle, custom roles, several roles, repeated/concurrent
heals and another run consuming the existing global headroom.

## Functional requirements

FR1 Count role-matching READY demand separately from occupied worker capacity.
A live worker is spawning/active. It is available only if it has no current
claimed/in_progress task in this run. Completed-awaiting-review work does not
occupy its worker. Do not change task claim, death, retry or review semantics.
FR2 Resolve a valid worker-kind definition and usable prompt before any reservation;
pass that captured definition to the worker spawn so a second role lookup cannot
strand an already-reserved member. Unresolvable/non-worker/malformed READY roles
are skipped with a bounded diagnostic and cannot prevent valid roles from healing.
If ready demand exceeds available matching workers, reserve only missing
capacity. Recompute tasks/members/run state under a synchronous Store transaction
for EACH reservation; reserve actor+spawning member before external spawn awaits.
FR3 A reservation must fit BOTH aggregate live worker-kind members in this run
and the current claimed/in_progress task count below workerConcurrency. Classify
worker kinds from the run's frozen effective role roster; planners/reviewer-kind
members are not per-run worker slots. Unknown legacy roles conservatively count
as worker slots. Preserve existing countLiveCrewWorkers(tenant)/maxWorkers semantics
for global headroom (it currently counts ALL active/spawning crew members).
FR4 Never spawn without matching ready work, beyond required role capacity, outside executing (claimTask only accepts executing), including
reviewing/paused/done/stopped/failed, or beyond either cap. In-flight spawn reservations count
as availability. Repeated/concurrent healing must observe reserved capacity.
Bound each pass's attempts by initial ready demand and per-run cap; a failing
spawner must not create an infinite retry loop. Failed slots remain visibly dead.
FR5 Preserve all task IDs, attempts, reviews/SHIP, dependencies, descriptions,
accepted handoffs and source. Existing member-death reservation release/requeue
behavior remains; no new automatic task acceptance, retry or member resurrection.
FR6 Use existing public HTTP/MCP behavior, no schema/database migration/settings
change. Any resulting replacement is visible through normal member/activity views.

## Assumptions and exclusions

An available worker is an engine observation, not native-process settlement.
Do not kill or retire wrong-role idle workers to make space. If unrelated live
worker roles occupy every per-run slot, matching demand waits for normal lifecycle
release; no new fairness/reassignment policy is introduced. Existing planner/reviewer
bootstrap and tenant-scoped global counter semantics are not redefined here.
No installation, pause/resume/restart/adoption, real crews/agents/providers or live
SQLite access/copy. Use separate synthetic tests; no actual Garage classification
or process restart. 026 cross-host work continues independently.

## Success criteria

Both stores reproduce old busy+ready failure and pass corrected same-run recovery;
idle/spawning capacity avoids duplicates; custom-role/aggregate/global limits hold;
concurrent and failed spawns remain bounded; all existing applicable checks pass;
independent exact-source review and patch/PR pins are provided. Native cause remains
unknown without authoritative presence timestamps, configured threshold and loaded
reaper path evidence. A recent native tool result alone cannot prove false offline.
