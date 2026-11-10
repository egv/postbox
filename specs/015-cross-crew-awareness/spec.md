# Feature 015 — Cross-crew awareness (project registry + territory + overlap)

## Problem

Several crews can run in one project at once (today they already share one engine
and DB). When their work starts to overlap — the same files or subsystems — they
clash, just like two developers editing the same module with no coordination.
Before crews can *negotiate* (a later feature), they first need **awareness**:
each crew should be able to see the other active crews in the project, what each
is working on, and whether their intended territory **overlaps**. This feature is
the read-only awareness + overlap-detection foundation; it does **not** add
messaging, negotiation, pacts, or enforcement (those are follow-ups).

## Functional requirements

- **FR-001 Territory declaration.** A crew run carries an optional **territory**:
  a list of repo-relative path prefixes the crew intends to touch (e.g.
  `src/auth/`, `src/services/crew.ts`). It may be set when the run starts and
  updated once by the coordinator after planning (the plan reveals the real file
  set). Stored on the run; absent/empty territory is valid (means "undeclared").
- **FR-002 Project crew registry.** A read endpoint lists the **active**
  (non-terminal) runs for a given project, keyed by canonical repo path, each with
  `{ id, title, state, territory, coordinatorMemberId }`. This is the "who is
  working here, on what" view. Terminal runs (done/cancelled/failed) are excluded.
- **FR-003 Overlap detection.** A pure function decides whether two territories
  overlap, and a service/endpoint returns, for a given run, the other active runs
  in the same project whose territory overlaps it, with the overlapping entries.
  - Overlap rule (dependency-free, deterministic, testable): normalize each entry
    to a repo-relative path prefix; two entries overlap when one is **equal to or a
    path-prefix of** the other (`src/auth/` overlaps `src/auth/login.ts`;
    `src/auth/` does **not** overlap `src/billing/`). Two runs overlap if any pair
    of their entries overlaps. An undeclared territory overlaps nothing.
- **FR-004 Surface a new overlap.** When a run's territory is set/updated and it
  newly overlaps another active run, record a crew **activity event** on both runs
  (so the panel/timeline shows "overlaps crew X on `src/...`"). Phase-1 is
  awareness only — no message is sent, no work is blocked.
- **FR-005 Additive and safe.** No change to reservations, the worker caps, the
  bus, roles, or the run lifecycle. A run that declares no territory behaves
  exactly as today. All new fields are optional; existing 001–014 behavior is
  byte-for-byte unchanged when territory is unused.

## Non-goals (explicit — later features)

- Coordinator-to-coordinator messaging / negotiation.
- "Pacts" (agreed partition/sequencing) and any enforcement (territory-scoped
  reservations, cross-crew task gates).
- Cross-owner / GitHub transport / delegation.
- Glob patterns (`**`, `*`) in territory — prefixes only for v1 (note it; globs
  can come later without breaking the data shape).
- Semantic overlap (comparing briefs/task text). Prefix overlap only.

## Touch points (suggested; the plan decides)

- `src/domain/types.ts` — an optional `territory: string[]` on the crew run entity.
- `src/contracts/crew.ts` — territory in the start-run input (optional) + a
  set-territory request; registry/overlap response schemas.
- `src/services/crew.ts` — store/update territory; a method to list active runs for
  a project and to compute overlaps; emit the FR-004 activity event.
- A pure `territoryOverlap` helper (its own module) with unit tests.
- `src/http/routes/crew.ts` — `GET /crew/projects/registry?repoPath=…` and
  `GET /crew/runs/:id/overlaps` (+ a way to set a run's territory).
- `src/store/*` — persist `territory` on the run (both SqliteStore and MemoryStore);
  idempotent column add in the sqlite migration, mirroring prior additive columns.

## Acceptance

- Two runs in the same repo with overlapping territory (`src/auth/` vs
  `src/auth/login.ts`) appear in the registry and each run's overlaps endpoint
  reports the other with the overlapping entry; a third run on `src/billing/`
  reports no overlap.
- A run with no territory is listed in the registry (empty territory) and
  participates in no overlaps.
- Setting a territory that newly overlaps another active run records an activity
  event on both runs.
- Full engine suite stays green; behavior with territory unused is unchanged.
