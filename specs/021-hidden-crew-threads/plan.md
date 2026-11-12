# Implementation Plan: Hidden crew threads

**Date**: 2026-11-11 | **Spec**: [spec.md](spec.md)

## Summary

Apply one shared organizer visibility policy to authoritative live and historical crew membership. The main plugin and temporary host opt in with the global `hideCrewThreads` preference (default true); native creation starts hidden for every role. Keep cleanup, access, manual title/parent management and existing event recovery intact.

## Technical Context

TypeScript strict / Node >=20, Vitest, BB plugin SDK and native BB CLI. Existing engine, plugin and independent host reuse the organizer; no storage migration, engine protocol or agent-facing HTTP/MCP change. Preserve bounded result entries and early event retries. No real BB mutations, DB access, plugin commands, installs, reloads or deployment during implementation.

## Constitution Check

Before and after design: PASS. Contract below specifies the internal SDK and preference seam; no HTTP/MCP change is needed. Test-first RED/GREEN is mandatory for policy, SDK, spawn and lifecycle seams. Existing bus and identity model remain untouched. Surface errors through existing structured results/logging. No new compatibility layer or metadata version. Full tests, lint, typechecks and builds are blocking. No complexity exception required.

## Structure

- `bb-plugin-postbox/crew-organizer.ts`, `crew-organizer-sdk.ts`, `crew-organizer-history.ts`: shared policy, SDK and authoritative live/historical source.
- `bb-plugin-postbox/server.ts` and plugin documentation: settings, lifecycle and installed guidance.
- `src/services/spawner.ts`: native creation default.
- `tests/unit/crew-organizer*.test.ts`, `tests/unit/spawner-validation.test.ts` and existing plugin lifecycle tests: isolated fixtures and regressions.
- `specs/021-hidden-crew-threads/`: design, contract and implementation tasks.

## Design

Add optional desired visibility (`hidden` or `visible`) to `createCrewOrganizer` and `registerCrewThreadOrganizer`; absent means no visibility control. Export the relevant types/API for independent host wiring. Main plugin maps its boolean preference to the desired value, defaulting true; the temporary host also defaults true. Reconfigure or recreate the controller on settings change while disposing subscriptions and timers. Startup, engine/native activity and existing bounded early-event recovery trigger reconciliation.

Read native visibility on the authoritative unarchived member. Only when it differs, use the existing mutation authority refresh immediately before applying a visibility-only SDK patch and verify the returned visibility. No-op visibility passes do not refresh membership per member. Do not store visibility in title/parent management or pending metadata. Global policy overrides manual visibility, while manual title/parent tracking remains as before. Partial failures must be observable and retryable; counts reflect actual successful effects even when another field fails. Preview cleanup must never invoke visibility mutations.

The native spawner adds `--visibility hidden` independently of role. A false preference can reveal members after authoritative linkage; old running engines are covered by the shared host and event recovery without restart. Hidden native reads, navigation and safe terminal cleanup remain supported, including `includeHidden` on inventory operations.
