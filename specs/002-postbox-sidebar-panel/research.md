# Phase 0 Research: Postbox Sidebar Panel

The clarify session resolved the functional unknowns (additive engine reads;
periodic polling; tenant-wide inbox view). This records the technology/shape
decisions for the plugin and the engine additions.

## D1 — Plugin shape: `bb.server` + `bb.app` + `bb.skills`

- **Decision**: Ship one bb plugin `bb-plugin-postbox` with a backend entry
  (`bb.server`), a frontend entry (`bb.app`), and a skills dir, scaffolded with
  `bb plugin new postbox`.
- **Rationale**: The scaffold pins `@get-bb/plugin-sdk` to this exact bb and
  generates the reference pattern we need — "a sidebar page" + server + skill
  (per the plugin quickstart). We need both halves: a frontend panel and a
  server that holds the credential.
- **Alternatives**: frontend-only (`bb.app` alone) — rejected: the credential
  must live server-side (SC-005), which requires `bb.server`.

## D2 — Sidebar entry + screen

- **Decision**: Register a sidebar navigation entry ("Postbox") that opens a
  plugin screen, using the SDK frontend registration + sidebar-navigation
  surfaces (`definePluginApp` + a navigation provider). Build on the scaffold's
  generated sidebar-page example; pin the exact SDK symbols to the scaffold
  output at implementation time (`bb plugin types` keeps them in sync).
- **Rationale**: A navigation-provider sidebar entry is bb's native way to add a
  screen that renders across desktop/web/mobile (FR-001, FR-002, SC-003) with no
  separate server exposure.
- **Alternatives**: a thread panel / context card — rejected: Postbox is
  cross-thread (crews span many threads), so it belongs at the sidebar/app level,
  not inside one thread's panel.

## D3 — Credential isolation via a server proxy (the security spine)

- **Decision**: The frontend calls **only** typed plugin RPC on `bb.server`; the
  server holds `engineBaseUrl` + (multi mode) a **secret** `engineToken` setting
  and is the only code that calls the engine HTTP API, injecting the bearer
  header server-side.
- **Rationale**: Satisfies SC-005 (token never in client traffic/bundle) and the
  contract rule "keep secret settings on the server." The frontend treats the
  engine as unreachable except through the proxy.
- **Alternatives**: frontend calls the engine directly with a token — rejected:
  leaks the credential to the client.

## D4 — Live updates: periodic polling

- **Decision**: The frontend polls the plugin RPC on an interval (default ~3s,
  bounded ≤5s) for the open view (run list, run detail, or inbox); stop polling
  when the view is not visible.
- **Rationale**: Clarify decision; meets SC-002 at ~10-agent scale with no engine
  streaming and the least moving parts. A terminal run (done/stopped/failed) can
  stop polling.
- **Alternatives**: realtime push — rejected (would add a stream to the engine,
  changing 001).

## D5 — Engine additions: three additive read endpoints

- **Decision**: Add to the 001 engine, as new read-only operations following its
  contract-first + MCP-parity pattern:
  - `GET /v1/crew/runs` → list crew-run summaries for the tenant.
  - `GET /v1/actors` → list actors for the tenant.
  - `GET /v1/actors/{actorId}/inbox` → read a given actor's messages
    (all states, newest-first, bounded).
  Backed by new `Store` methods `listCrewRuns` / `listActors` /
  `listInboxForActor`, plus mirrored MCP tools (`postbox_crew_list`,
  `postbox_list_actors`, `postbox_actor_inbox`).
- **Rationale**: The panel needs lists/queries 001 lacks (clarify Q1). These are
  strictly additive — no existing operation, response, or behavior changes, so
  the 001 suite stays green (SC-008). Tenancy + error envelopes + logging are
  inherited.
- **Alternatives**: a separate query sidecar reading the DB directly — rejected
  (duplicates data access, bypasses the engine's tenancy/validation).

## D6 — Opening a crew member's bb thread

- **Decision**: Render each member's `bbThreadId` as a control that opens that
  thread via the SDK's native thread navigation (frontend core-slots /
  navigation). Members without a thread id (still spawning) render without a
  link (FR-005, edge case).
- **Rationale**: Native navigation keeps the panel consistent with bb and avoids
  constructing thread URLs by hand.

## D7 — Settings

- **Decision**: Two plugin settings — `engineBaseUrl` (default the engine's local
  loopback address) and `engineToken` (**secret**, server-only, used only in
  multi mode). Surfaced via the SDK settings surface.
- **Rationale**: FR-010/FR-011; zero-config against a default local engine
  (SC-007), secure against a multi-user engine.

## D8 — Testing approach

- **Decision**: Engine reads — Vitest contract (HTTP+MCP parity) + integration
  (store) + a regression assertion that existing 001 behavior is unchanged.
  Plugin — focused tests on the server proxy (asserting the token is injected
  server-side and never returned to the client) and on response→view-model
  mapping; manual live `bb plugin install . && bb plugin dev` check for the panel
  on desktop and mobile.
- **Rationale**: Honors Principle III for the engine additions and SC-005/SC-006
  for the plugin, while acknowledging UI rendering is validated live.

## Resolved

No `NEEDS CLARIFICATION` remain. Exact SDK symbol names for D2/D6 are confirmed
against the scaffold output + `bb plugin types` during implementation; the
surfaces (navigation provider, plugin app screen, thread navigation, settings,
server RPC) are fixed here.
