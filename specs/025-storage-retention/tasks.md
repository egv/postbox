# Tasks: Owned generated storage

## Setup and design

- [x] T001 Clone frozen PR9 into private checkout and resolve SpecKit templates; no hooks registered.
- [x] T002 Record scope, data model, host capability gap and contracts.
- [x] T003 Independent OpenAI design acceptance before production tests/code.

## P1 — Explicit pools, reuse and accounting

- [x] T004 [US1] Causal filesystem/contract RED tests in tests/integration/storage-filesystem-025.test.ts and tests/contract/storage-025.test.ts.
- [x] T005 [P] [US1] Fixed NOFOLLOW creation/read helper and adapter in src/storage/filesystem.ts with actual temporary filesystem guards; no removal operation.
- [x] T006 [US1] Detached versioned registry CAS in src/store/store.ts, memory.ts, sqlite/schema.ts and sqlite-store.ts, both-store rollback/restart tests.
- [x] T007 [US1] Service allocation intents, unique pools, replay/authority, bounded leases/pins and budgets in src/services/generated-storage.ts.
- [x] T008 [US1] HTTP/MCP/native member/operator contracts and optional configuration/wiring.
- [x] T009 [US1] Actual-workspace resolver, two-worktree/same-workspace proof, post-FS stop/death/CAS recovery, released replay and concurrent accounting regressions; independent P1 acceptance on fake live runs and actual temp roots.

## P2 — Retention policy and honest unsupported cleanup

- [x] T010 [US2] Causal read-only preview/cleanup/native-activity/leased/pinned/unknown/foreign tests preserving every byte and registry.
- [x] T011 [US2] Retention/accounting result and unsupported-host-fence responses, no automatic destructive scheduler or force flag.
- [x] T012 [US2] Private owned-child/retained-fd reproducer of the command-broker gap, no arbitrary process inspection.

## Combined completion

- [x] T013 Sequential applicable full tests/lint/root+plugin types/engine+plugin builds; actual packaged SDK host smoke; protect PR9/shared/installed pins.
T014 Freeze commit/tree/source/artifact evidence; independent exact-revision OpenAI review and correct findings.
T015 Separate draft PR, supported-scope/blocker manifest and supervisor handoff; no merge/adoption.

T003 precedes T004–T012. Filesystem helper/tests have a separate OpenAI owner; root
owns registry/service/transports. Both owners preserve causal RED before code and
use disjoint files. T013 runs sequentially after integration. T014 precedes final
handoff; real broker/native/runtime/constitutional real-agent gates remain deferred.

T014/T015 completion (exact final revision verdict, draft PR and pins) is recorded
externally after source freeze to avoid changing the reviewed commit. Runtime
adoption and destructive cleanup remain unsupported/separately gated.

## Corrections after first frozen implementation review

7c518e5 remains NEEDS_WORK. The independent correction design acceptance and causal
logs are pinned in the private candidate manifest; no prior verdict is overwritten.

- [x] C01 Final-transaction replay expiry/ownership recheck, both-store causal regression.
- [x] C02 Measure recovered allocated content, including unsafe/over-budget fixtures.
- [x] C03 Mandatory host/protected-root inventory and both-direction declared/actual DB protection.
- [x] C04 Non-destructive operator reconciliation, accountable absence, abandoned keys,
  retained late helper output, distinct later live work, CAS/authority/replay/capacity tests.
- [x] C05 Actual packaged helper HTTP/MCP/native contract coverage added.
C06 Rerun combined sequential gates, protect input pins, freeze and exact-revision review.

Completion of C05/C06 is established by the new candidate evidence, not by historical
component tests or design SHIP. No owner production acceptance, cleanup or adoption
is implied by these task statuses.
