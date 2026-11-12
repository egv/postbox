# Implementation Plan: Crew thread organization

**Feature**: `019-crew-thread-organization` | **Date**: 2026-11-11 | **Spec**: [spec.md](spec.md)

## Summary

Use the existing coordinator thread as each run's native parent, with deterministic, task-aware titles. A reusable plugin-side controller reads authoritative engine run views and calls the public BB SDK. One policy serves startup, events, preview and cleanup, including a future operator-hosted bridge. Terminal-run cleanup is conservative, refreshes immediately before mutation and reports skips/errors.

## Technical Context

- TypeScript strict/ESM, Node >=20; plugin SDK 0.6.132, Zod, existing Vitest.
- Engine run/member records remain authoritative; BB thread `postbox` metadata stores management state. No registry or daemon.
- Target: BB plugin backend and panel; no global sidebar preference changes.
- Work is serialized/coalesced and event-driven, with startup reconciliation and recovery of early/missed events. Results and titles are bounded.
- Tests use isolated fakes/public SDK helpers, never production DB or real threads. Baseline: 248 passing tests (brief, not independently verified yet).

## Constitution Check

Before and after design: PASS. Typed plugin contracts precede implementation; noninteractive operation and errors are explicit; each behavioral regression must be observed RED before implementation; integration tests cover engine/SDK, event and panel seams. Logs expose failures without raw prompts. Existing orchestration remains the authority. No new protocol or storage migration is needed; if an agent-visible HTTP/MCP operation is added, define its versioned contract first and maintain transport parity. No `any` or compatibility fork. No exception requested.

## Project Structure

```text
bb-plugin-postbox/  controller, SDK adapter, server RPC, panel and installed docs
src/                existing engine; minimal activity hook if needed
 tests/unit/         policy and adapter regressions
 tests/integration/  lifecycle, startup and engine/SDK seams
 tests/contract/     typed RPC and panel contract
specs/019-crew-thread-organization/  design and verification records
```

Keep the controller independently registerable with explicit engine and SDK dependencies and `postbox` namespace, enabling the operator to supply a temporary host without duplicating policy. Do not build the wrapper here. Preserve reviewed 015/017/018 work. No production implementation before design review SHIP.

## Requirement mapping

| Requirement | Design and validation |
|---|---|
| FR-001–004 | Authoritative member IDs, per-run coordinator, title/parent metadata and manual edit detection; US1 tests. |
| FR-005–006 | Terminal, settled, unpinned and environment-safe eligibility; complete cascade and pre-apply reread; US2 tests. |
| FR-007 | Serialized/coalesced lifecycle and engine activity events, startup and early-event recovery, disposal and retry; US3 tests. |
| FR-008 | Shared policy, typed bounded preview/apply and panel action; contract and panel tests. |
| FR-009 | Keep orchestration unchanged; integration/full-suite gates and independent shared-engine adapter. |

## Complexity Tracking

No constitution violations or exceptions.

## Historical inventory correction

An explicitly imported immutable catalog supplies terminal historical membership alongside the live engine. A strict versioned parser validates provenance, complete run views and unique identities before any record is used. The combined source reads live records first; live run, member and thread identities take precedence, and live read errors propagate. It never imports orchestration state. Missing catalog files mean no history; other read and validation failures remain observable.

A read-only coverage audit compares all visible, unarchived native threads whose titles look like Postbox threads against combined authoritative thread IDs. It reports totals, bounded unmatched IDs and titles, and its scope; an unmatched title never grants authority to mutate. Manual cleanup continues through the existing policy, including preservation of an existing historical spawn parent. This correction requires design review SHIP and focused RED tests before implementation.
