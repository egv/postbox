# Postbox & Crew Unified Roadmap & Backlog (`033`–`045`)

**Updated**: 2026-11-27  
**Baseline**: `origin/main` (`032-advisor-rollout`, commit `63c778e`, including `026-github-crosshost-crews`)  
**North Star**: Two-part agent-agnostic team engineering workflow — humans create & clarify tasks asynchronously via GitHub Issues (assisted by portable skills); a multi-contributor, multi-provider (`claude-code`, `codex`, `bb`) Crew executes `PM/Intake -> Dev -> Code Review -> QA -> PR Delivery` with full real-time Mission Control observability.

---

## 1. Complete Feature Specification Index (`033`–`045`)

### North Star Pillar Specs (`043`–`045`)

| Spec | Title | Core Capability |
| :--- | :--- | :--- |
| [`043-mission-control-observability`](043-mission-control-observability/spec.md) | **Unified Mission Control Observability (Web, BB & GitHub Dashboard)** | Non-vanishing lifecycle buckets (`Needs Attention`, `Running`, `Recently Finished`, `History`), `PM -> Dev -> Review -> QA -> PR` Wave Board, Live Contributor Pool, micro-status heartbeats, `>=5m` silence alerts, and critical-path horizon. |
| [`044-turnkey-agent-runner-pool`](044-turnkey-agent-runner-pool/spec.md) | **Zero-Node Standalone `postbox` Runner, `join`/`up` & Multi-Provider Pool** | Single-binary (`bun build --compile`) client with `curl .../join/<invite> \| sh` + GitHub Device Flow, turnkey `claude-code` / `codex` / `bb` drivers, isolated `~/.postbox/worktrees/`, and `026` production unlock. |
| [`045-github-qa-multi-team-pipeline`](045-github-qa-multi-team-pipeline/spec.md) | **Two-Way GitHub Issue Q&A, `PM -> Dev -> Review -> QA` Pipeline & Portable Skills** | Asynchronous `needs-author` GitHub comment Q&A, first-class `QA/Testing` stage + `PR Delivery`, and portable `postbox-issue` / `postbox-inbox` / `postbox-pool` `SKILL.md` suite for Claude Code, Codex, and BB. |

### `zavod` & Reliability Guardrail Specs (`033`–`042`, Fused Directly Into the Milestones)

| Spec | Title | Fused Into |
| :--- | :--- | :--- |
| [`033-worktree-branch-guards`](033-worktree-branch-guards/spec.md) | **Run Integration Branches (`postbox/run-<id>`), SHA Handoffs & Deterministic Git Guards** | **Wave 1 — Crew B** (`044` runner worktree protocol) |
| [`034-calibrated-verdicts-stepback`](034-calibrated-verdicts-stepback/spec.md) | **Structured `P1`/`P2`/`P3` Verdicts, Anti-Bloat Rules & Scoped Architect Step-Back** | **Wave 1 schema** (`043`) + **Wave 2 — Crew E** (engine enforcement) |
| [`035-asymmetric-review-sessions`](035-asymmetric-review-sessions/spec.md) | **Asymmetric Review-Loop Sessions (Sticky Coder Rework + Fresh Reviewer/QA Contexts)** | **Wave 1 — Crew B** (`044` runner session policy) |
| [`036-decision-taxonomy-log`](036-decision-taxonomy-log/spec.md) | **Class A / B / C Decision Protocol & Immutable `task_decision` Ledger** | **Wave 1 schema** (`043`) + **Wave 2 — Crew D** (`045` GitHub Q&A filter) |
| [`037-deterministic-quality-redflags`](037-deterministic-quality-redflags/spec.md) | **Deterministic Post-Worker Anti-Tamper Checks as `P3` (`RED FLAG`) Reviewer Inputs** | **Wave 1 — Crew C** (pure scanner) + **Wave 2 — Crew E** (review injection) |
| [`038-preflight-gate-attention-tiers`](038-preflight-gate-attention-tiers/spec.md) | **Pre-Flight Crew Intake Gate (`--dry-run`) & `ownerNeeded` Attention Routing** | **Wave 1 — Crew A** (`ownerNeeded` UI) + **Crew C** (`preflight` validator) |
| [`039-layered-charter-system`](039-layered-charter-system/spec.md) | **Composable Charter Layers (`.postbox/charter/`), 32 KiB Cap & `charterSha256` Pinning** | **Wave 1 — Crew C** (compiler) + **Crew B** (runner delivery) |
| [`040-quota-hibernation-ram-gating`](040-quota-hibernation-ram-gating/spec.md) | **Provider Rate-Limit Hibernation (`paused_limit`) & Host `MemAvailable` Gating** | **Wave 1 — Crew B** (`044` runner slot backpressure) |
| [`041-architecture-manifests-now-pulse`](041-architecture-manifests-now-pulse/spec.md) | **Live `/v1/crew/now` Pulse & Spec Architecture Boundary Manifests** | **Wave 1 — Crew A** (`now` pulse, P1) + **Wave 3** (YAML manifest guard, P2/P3) |
| [`042-operator-console-ergonomics`](042-operator-console-ergonomics/spec.md) | **Auto-Resume on Retry, 1-Click Scoped Approvals & Sidebar New Crew Drawer** | **Wave 1 — Crew A** (`043` Mission Control UX) |

---

## 2. Phased Roadmap & Parallel Crew Topology

```mermaid
flowchart LR
  S0["Step 0: Thin Contract Spine\n(openapi.yaml + additive SQLite types)"]
  subgraph W1["WAVE 1 — START NOW (3 Parallel Crews)"]
    CA["Crew A: Mission Control UI & Now Pulse\n(043 + 041-P1 + 042 + 038-UI)"]
    CB["Crew B: Zero-Node Binary, join/up & Worktrees\n(044 + 033 + 035 + 040)"]
    CC["Crew C: Skills, Charter, Preflight & Red-Flags\n(045-Skills + 039 + 038-Core + 037-P1)"]
  end
  subgraph W2["WAVE 2 — NEXT (2 Parallel Crews)"]
    CD["Crew D: GitHub 2-Way Q&A + PM/Dev/Review/QA/PR\n(045-Engine + 036)"]
    CE["Crew E: P1/P2/P3 Verdicts & Architect Step-Back\n(034 + 037-Wire)"]
  end
  subgraph W3["WAVE 3 — LATER (Optional Plug-Ins)"]
    CF["External Coverage/CRAP Hooks (037-P2)\nManifest Boundary Guard & Map (041-P2/P3)\nCouncil Step-Back (031/032)"]
  end

  S0 --> CA
  S0 --> CB
  S0 --> CC
  CA --> CD
  CB --> CD
  CC --> CD
  CA --> CE
  CB --> CE
  CC --> CE
  CD --> CF
  CE --> CF
```

### Step 0 — Shared Contract & Schema Lock (1 fast lead pass before fanning out)
Lock the additive types in `src/contracts/openapi.yaml`, MCP tool schemas, and `src/store/sqlite/schema.ts` (`now` pulse, `stage`, `ownerNeeded`, `findings[]`, `task_decision`, `paused_limit`, `/v1/shared/invites` + `/v1/shared/join`) so the 3 parallel Wave 1 crews never collide on shared schema files.

### Wave 1 — Start Now (3 Parallel Crews, Disjoint File Territories)

1. **Crew A — Mission Control Observability & Operator Console** (`043` + `041` P1 + `042` + `038` UI)
   - **Owned Territory**: `bb-plugin-postbox/**`, `src/http/routes/crew.ts` (`/v1/crew/now`, `/v1/crew/stats`, `/mission-control`), read projections.
   - **Delivers**: Non-vanishing run list, Stage/Wave Kanban + critical-path horizon, Live Contributor Pool with micro-status & `>=5m` silence alerts, 1-click approvals, auto-resume on retry, and shared Web Mission Control.
2. **Crew B — Zero-Node `postbox` Binary, `join`/`up` & Worktree/Quota Runner** (`044` + `033` + `035` + `040`)
   - **Owned Territory**: `src/cli/**`, `src/adapters/**`, `src/services/shared-access.ts`, binary build script.
   - **Delivers**: Single-file native `postbox` binary (`curl .../join/<invite> | sh` + GitHub Device Flow), `claude-code` & `codex` CLI drivers, isolated `~/.postbox/worktrees/` + deterministic Git/commit/`Closes #N` guards (`033`), sticky-coder/fresh-reviewer sessions (`035`), and `paused_limit` + `MemAvailable` backpressure (`040`).
3. **Crew C — Portable Skills, Charter Compiler, Preflight & Diff Red-Flags** (`045` Skills + `039` + `038` P1 + `037` P1)
   - **Owned Territory**: `skills/{postbox-issue,postbox-inbox,postbox-pool}/SKILL.md`, `src/services/charter.ts`, `.postbox/charter/**`, `src/domain/preflight.ts`, `src/domain/red-flags.ts`.
   - **Delivers**: Ready-to-use skills for Claude Code / Codex / BB (`postbox-issue`, `postbox-inbox`, `postbox-pool`), layered `.postbox/charter/` compiler with 32 KiB cap (`charterSha256`), zero-LLM spec preflight validator, and deterministic diff anti-tamper scanner.

### Wave 2 — Continue Next (2 Parallel Crews, Observed Live via Wave 1 Mission Control!)

4. **Crew D — Two-Way GitHub Issue Q&A & Multi-Team Pipeline (`PM -> Dev -> Review -> QA -> PR`)** (`045` Engine + `036`)
   - **Owned Territory**: `src/services/shared.ts`, `src/services/shared-github.ts`, `src/services/shared-reconcile.ts`.
   - **Delivers**: `needs-author` GitHub comment Q&A loop (filtered by `036` Class A/B/C taxonomy), dedicated `QA/Testing` stage (`REVIEWER_MODIFIED_TREE` guarded), and automated `PR Delivery` with `## Decisions`.
5. **Crew E — Calibrated `P1/P2/P3` Review Loop & Scoped Architect Step-Back** (`034` + `037` integration)
   - **Owned Territory**: `src/domain/review.ts`, `src/services/crew.ts` review/step-back state machine.
   - **Delivers**: Structured `P1/P2/P3` enforcement, anti-bloat `P2` prompt/schema rules, `RED FLAG` injection into review prompts, immediate `MAJOR_RETHINK` escalation, and `ABase..HEAD` Step-Back auto-creating follow-up GitHub Issues for out-of-diff `P2`s.

### Wave 3 — Later (1–2 Crews, Optional Plug-Ins, Zero Refactoring)
- External project `qualityCheck` coverage/CRAP commands (`037` P2).
- `postbox-manifest` YAML boundary drift guards & visual Architecture Map (`041` P2/P3).
- Council-assisted cross-model Step-Back (`031`/`032` integration) & Visual/Browser QA hooks.
