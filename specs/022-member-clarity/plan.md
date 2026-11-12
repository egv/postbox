# Implementation plan: Crew member clarity

**Spec**: [spec.md](spec.md) | **Date**: 2026-11-11

## Scope and constitution

Add a read-only member overview to the run view and a shared identity model for the overview, task assignees and activity feed. Keep engine RPCs and storage unchanged; accept the current `getRun` and `getActivity` payloads, with optional newer fields only as enhancements. Use the public frontend SDK and existing split navigation. No installs, engine reloads, mutations, deployment, commits, or changes to operator-owned files. Preserve inherited features.

Constitution check: PASS subject to test-first evidence. This changes no agent-facing HTTP/MCP contract; the frontend model and SDK adapter contract are documented in [data-model.md](data-model.md). Unit and component tests must be observed failing before implementation and passing after; integration regressions exercise the app seams. Strict TypeScript, lint, full tests and builds are blocking. No complexity exception is required.

## Design

A pure shared model resolves each known member by persistent member ID and role and is shared by the overview, task assignees and activity feed, including retired members. Use the best available legacy creation/join evidence and deterministic ties to seed a simple per-run, current-view identity registry. Keep allocated ordinals when members are added or snapshots reorder, and allocate new members after existing same-role ordinals. A fresh view can order indistinguishable same-millisecond members deterministically; the legacy data cannot prove their insertion order. Unknown actors retain an honest role/ID fallback and custom roles retain their own names. The operator clarified this boundary; no backend migration, new RPC, or distributed registry is authorized.

The frontend obtains scoped native thread observations via `useSdk().threads.list`, in batches of at most 200 IDs, with hidden included and separate archived/unarchived queries. Map observations to explicit execution states; failed or missing observations are unknown, never idle. Guard asynchronous polling against old run responses and overlapping requests. The current engine's membership state remains separate. Claimed tasks identify current workers; past review activity and the global review queue do not identify a reviewer's current assignment. Completion does not establish review or shipment. Only explicit current assignment evidence supports a reviewer assignment; otherwise show absence/unknown honestly.

Place a compact, bounded, independently scrollable overview above the activity feed in the run view, always visible when run data is available, including when task details are closed. Each accessible member row presents name, runtime, current assignment or explicit absence, latest action and its timestamp, with history labeled. Open any linked thread with `openCrewMember`, including hidden members. The feed retains usable space in narrow and wide panels; task and brief details remain separate from current member state. Share one activity poll between overview and conversation to prevent inconsistent snapshots. Account for loading, empty, stale, and failed reads in visible text.

## Delivery and gates

Exactly three serial crew tasks: (1) design documents, independently reviewed and SHIP before task 2; (2) shared model, runtime adapter and components, with focused RED/GREEN tests; (3) app integration, docs, regressions and validation gates. The gate is a separate task. Design review must check all FRs, especially the limits of the legacy identity and reviewer evidence. Record review feedback in full for the operator if the tools do not expose it.

Use Node 24 (`PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH`). At completion run root `npm run build`, `npm test`, `npm run lint`, plugin `npx tsc --noEmit`, and in-memory app/server bundle checks without writing production bundles. Record commands, outcomes, test counts, and RED/GREEN evidence. The operator alone builds/deploys the plugin and verifies the live panel.
