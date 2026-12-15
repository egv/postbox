# Postbox & Crew Unified Roadmap & Backlog (`033`–`057`)

**Updated**: 2026-12-15  
**Baseline**: `origin/main` (`578dd42`, including `033`–`046`, `049`, `052`, `053` & host-lineage reconciliation)  
**North Star**: Two-part agent-agnostic team engineering workflow — humans create & clarify tasks asynchronously via GitHub Issues (assisted by portable skills); an always-on server-first multi-user, multi-key Crew + capability-pinned specialist hosts (`macos`/`xcode` for iOS) executes `PM/Intake -> Dev -> Code Review -> QA -> PR Delivery` across `claude`, `codex`, `agy`, `glm`, and `kimi` with full real-time Mission Control observability, deterministic `doctor`/`drain` operations, three-layer secret defense, resilient quota failover, and an agent-usable Factory Operator MCP for remote master management.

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

## 2. Phased Roadmap & Parallel Crew Topology (Waves 1–3, Shipped)

```mermaid
flowchart LR
  S0["Step 0: Thin Contract Spine\n(openapi.yaml + additive SQLite types)"]
  subgraph W1["WAVE 1 — SHIPPED (3 Parallel Crews)"]
    CA["Crew A: Mission Control UI & Now Pulse\n(043 + 041-P1 + 042 + 038-UI)"]
    CB["Crew B: Zero-Node Binary, join/up & Worktrees\n(044 + 033 + 035 + 040)"]
    CC["Crew C: Skills, Charter, Preflight & Red-Flags\n(045-Skills + 039 + 038-Core + 037-P1)"]
  end
  subgraph W2["WAVE 2 — SHIPPED (2 Parallel Crews)"]
    CD["Crew D: GitHub 2-Way Q&A + PM/Dev/Review/QA/PR\n(045-Engine + 036)"]
    CE["Crew E: P1/P2/P3 Verdicts & Architect Step-Back\n(034 + 037-Wire)"]
  end
  subgraph W3["WAVE 3 — SHIPPED"]
    CF["Multi-Host Capability Placement (046)\nHost Lineage & Settled Identity Recovery"]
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

---

## 3. Wave 4 (`047`–`050`): Operational Diagnostics, Secret Guard & Sandboxing, Native Step Telemetry & Quota Failover (`devctrl` Learnings)

| Priority | Spec | Title | Core Capability |
| :--- | :--- | :--- | :--- |
| **P1 — Doctor & Drain** | [`047-doctor-drain-lifecycle`](047-doctor-drain-lifecycle/spec.md) | **Deterministic `postbox doctor`, Revision-Bound Repairs & Drain-Safe Lifecycle** | Zero-LLM `postbox doctor` (`sqlite` / `repo` / `host` / `pool` checks, exit codes `0`/`1`/`2`/`3`), revision-fenced `POST /v1/doctor/repair`, and `postbox drain` / `/v1/crew/drain` upgrade admission fencing. |
| **P2 — Security & Sandbox** | [`048-secret-guard-runner-sandbox`](048-secret-guard-runner-sandbox/spec.md) | **Three-Layer Secret Guard & Opt-In Container/Bubblewrap Runner Sandbox** | High-precision `SecretGuard` pre-push worktree veto (`SECRET_LEAK_DETECTED`), outbound GitHub Q&A/PR redaction with zero raw secret logging, default env scrubbing, and opt-in `--sandbox none\|bwrap\|docker` + `--egress-allow`. |
| **P3 — Visibility & Telemetry** | [`049-native-hook-telemetry-task-graph`](049-native-hook-telemetry-task-graph/spec.md) | **Sanitized Native Step Telemetry, Token/Cost Accounting & Hybrid Task Graph** | Passive `StepRingBuffer` (max 12 sanitized micro-steps stripping CLI args/env/URLs), active subagent counts, and cumulative token/API-equivalent USD burn across drivers + Web & BB Mission Control. |
| **P4 — Failover & Overnight** | [`050-policy-model-failover-overnight-pool`](050-policy-model-failover-overnight-pool/spec.md) | **Policy-Driven Provider/Model Failover & Overnight Ephemeral Burst Runner Lifecycle** | Ordered `roles.<key>.fallbacks` in `.postbox/crew.yaml` failing over strictly on deterministic `paused_limit` (`Uncertain -> retain current model`), plus `--overnight` idle-drain with AES-256-GCM encrypted summary archives. |

### Wave 4 Parallel Crew Topology (4 Concurrent Crews, Zero Overlapping Files)

```mermaid
flowchart LR
  W4S0["Wave 4 Step 0\n(Specs 047-050 + wave1-types.ts + contracts/crew.ts)"]
  subgraph W4["WAVE 4 — 4 PARALLEL CREWS (DISJOINT TERRITORIES)"]
    C047["Crew 1 (P1 — Doctor): 047-doctor-drain-lifecycle\nsrc/{domain,contracts,services,http/routes,mcp/tools}/doctor.ts\nsrc/cli/{postbox,postbox-doctor}.ts, app.ts, container.ts, openapi.ts"]
    C048["Crew 2 (P2 — Security): 048-secret-guard-runner-sandbox\nsrc/domain/{secret-guard,red-flags}.ts, src/adapters/{runner-sandbox,git-guards,worktree-slots}.ts\nsrc/services/{shared-github,shared-qa-pr}.ts, src/cli/shared-runner.ts"]
    C049["Crew 3 (P3 — Visibility): 049-native-hook-telemetry-task-graph\nsrc/domain/step-telemetry.ts, src/adapters/providers/**\nsrc/{contracts,services}/mission-control.ts, mission-control-web.ts, mission-control-board.tsx"]
    C050["Crew 4 (P4 — Failover & Overnight): 050-policy-model-failover-overnight-pool\nsrc/domain/{model-failover,types}.ts, src/services/project-config.ts\nsrc/adapters/{overnight-lifecycle,quota-ram-guard,shared-runner}.ts, src/cli/pool-coordinator.ts"]
  end

  W4S0 --> C047
  W4S0 --> C048
  W4S0 --> C049
  W4S0 --> C050
```

---

## 4. Wave 5 (`054`–`057` + `050`): Server-First Multi-User Software Factory (`glm`, `kimi`, `agy`, `claude`, `codex` + Specialist Hosts + Operator MCP)

| Milestone | Spec | Title | Core Capability |
| :--- | :--- | :--- | :--- |
| **M1 — Coordinator Bootstrap** | [`054-turnkey-factory-coordinator-bootstrap`](054-turnkey-factory-coordinator-bootstrap/spec.md) | **Turnkey Server Coordinator Bootstrap & Factory Web Portal Auth** | One-command `postbox coordinator init`, `repo add/list`, `systemd` unit installer, and GitHub-authenticated `/factory` Web Portal sessions (`HttpOnly`, CSRF-protected, collaborator-gated). |
| **M2 — Central Credential Plane** | [`055-central-credential-plane-claudexor-gateway`](055-central-credential-plane-claudexor-gateway/spec.md) | **Encrypted API Key Vault, Rotating `glm`/`kimi` LLM Gateway & Managed `ClaudexorDriver`** | Zero-laptop-dependency credential plane: AES-256-GCM team API key vault + Anthropic-compatible rotating gateway (`/v1/llm/:provider/*`) for `glm`/`kimi`, plus managed embedded `claudexord` (`ClaudexorDriver`) and Portal OAuth onboarding for `claude`/`codex`/`agy`. |
| **M3 — Specialist Placement** | [`056-capability-placement-rules-specialist-daemons`](056-capability-placement-rules-specialist-daemons/spec.md) | **GitHub Label/Path Capability Placement Rules & Always-On Specialist Host Daemons** | Declarative `.postbox/crew.yaml` `placement.rules` (e.g. `ios` label / `ios/**` -> `macos,xcode`), missing-capability starvation diagnostics in Mission Control & GitHub Dashboard, and `postbox service install` (`launchd` / `systemd`). |
| **M4 — Role Failover** | [`050-policy-model-failover-overnight-pool`](050-policy-model-failover-overnight-pool/spec.md) | **Policy-Driven Provider/Model Failover** | Ordered `roles.<role>.fallbacks` in `.postbox/crew.yaml` (`glm`/`kimi` <-> `claude`/`codex`/`agy`) firing strictly on deterministic `paused_limit`. |
| **M5 — Operator MCP** | [`057-factory-operator-mcp`](057-factory-operator-mcp/spec.md) | **Factory Operator MCP Server (Remote Master Management)** | Operator-authenticated REST + stdio MCP bridge (`postbox factory-mcp`) letting any local agent inspect factory health, manage repo scopes, mint specialist invites, drain/revoke runners, control/retry runs, and audit/disable vaulted keys & accounts without SSH. |

### Wave 5 Dependency Flow

```mermaid
flowchart LR
  M1["M1 (054): Coordinator Init & Portal Auth\ncoordinator-init.ts, portal-auth.ts, factory-portal.ts"]
  M2["M2 (055): Key Vault, glm/kimi Gateway & ClaudexorDriver\nkey-vault.ts, llm-gateway.ts, claudexor-manager.ts, claudexor.ts"]
  M3["M3 (056): Label/Path Placement Rules & Host Daemons\nplacement-rules.ts, runner-service.ts, shared.ts, project-config.ts"]
  M4["M4 (050): Role Policy & Quota Failover\nmodel-failover.ts, quota-ram-guard.ts, shared-runner.ts"]
  M5["M5 (057): Factory Operator MCP\nfactory-operator.ts, factory-bridge.ts, factory-mcp.ts"]

  M1 --> M2
  M1 --> M3
  M2 --> M4
  M3 --> M4
  M1 --> M5
  M2 --> M5
```
