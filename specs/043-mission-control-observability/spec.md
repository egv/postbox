# Feature Specification: Unified Mission Control Observability (Web, BB & GitHub Dashboard)

**Feature Branch**: `[043-mission-control-observability]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`)

**Input**: User North Star observability requirements + `041` Now Pulse + `042` Operator Console Ergonomics + `038` `ownerNeeded` attention tiers.

## Problem Context

Today, observing a Crew run in Postbox is opaque and disorienting:

1. **Vanishing runs**: `bb-plugin-postbox/lib/crew-list.ts` hides both `paused` and terminal (`done`/`failed`/`stopped`) runs behind `showHistory = false` (resetting on navigation). Because `016` sets `run.state = 'paused'` whenever a task enters `needs_human`, crews literally vanish from the sidebar the instant they need human help or finish.
2. **15-minute black hole**: Between `task_claimed` and `task_completed`, the pseudo-chat (`Conversation`) goes completely silent. Operators cannot tell whether an agent is running tests, editing files, rate-limited, or hung.
3. **Cluttered member wall & hidden tasks**: The top `38vh` panel renders all historical/dead/finished members indiscriminately while the actual task graph is tucked behind a toggle icon (`showDetails = false`) with raw `JSON.stringify(summary)` payloads and zero wave topology or completion horizon.
4. **Siloed visibility**: Local BB runs (`CrewService`) and cross-host GitHub runs (`SharedService`, `026`) have no shared web Mission Control view for the whole team.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Non-Vanishing Lifecycle Buckets & Stage/Wave Pipeline Board (Priority: P1)

As a teammate or operator opening Mission Control (either in BB or at the shared Coordinator Web URL), I see every run organized into persistent lifecycle buckets (**Needs Attention**, **Running**, **Recently Finished (24h)**, and **History**) and can inspect a selected run's visual **Stage & Wave Pipeline Board** (`Clarifying -> Queued -> In Dev -> Code Review -> QA -> PR Delivered`) with critical-path progress and estimated remaining horizon.

**Why this priority**: Immediately eliminates vanishing crews and answers *"what is happening right now, what is blocked, and when will this finish?"* at a glance.

**Independent Test**: Seed runs in `planning`, `executing`, `paused` (`needs_human` with `ownerNeeded: true` and `ownerNeeded: false`), `paused_limit`, and `done` (completed 10m ago); render Mission Control in both Web HTTP and BB plugin views and verify zero runs vanish on pause/completion, attention badges split `Needs Author` vs `Needs Triage`, and wave critical-path horizon renders accurately.

**Acceptance Scenarios**:

1. **Given** a crew run transitions from `executing` to `paused` (`needs_human` or `paused_limit`) or `done`, **When** the run list refreshes or the user navigates away and back, **Then** `paused` runs pin to **Needs Attention** (or **Hibernating** for quota limits) and recently completed runs remain visible under **Recently Finished** without toggling history.
2. **Given** a multi-wave run (`Wave 1: T1, T2 -> Wave 2: T3`), **When** viewing the run board, **Then** tasks are grouped by pipeline stage and dependency wave, showing exact blocker edges (`T3 waiting on T2 review`), attempt counters (`Attempt 2/4`), structured `P1/P2/P3` finding counts, and rolling median stage duration / remaining wave horizon.
3. **Given** a shared GitHub Issue run (`026`), **When** the parent GitHub Issue Dashboard comment updates, **Then** it includes a direct clickable link to the run in Web Mission Control alongside a compact stage/contributor table.

---

### User Story 2 - Live Contributor Pool, Micro-Status Heartbeats & Silence Alerts (Priority: P1)

As a team member, I can inspect the **Live Contributor Pool** showing only active/online runner slots by default (with historical/finished members collapsed), including who contributed each slot (`@alice`), host, provider (`claude-code`, `codex`, `bb`), slot occupancy (`1/2 busy`), current micro-activity (`editing src/auth.ts`, `running npm test`), explicit wait reason, and an amber silence indicator if an active slot produces no activity/progress for >= 5 minutes.

**Why this priority**: Closes the 15-minute coding black hole without dumping noisy raw LLM transcripts into chat.

**Independent Test**: Simulate two online contributors (`@alice` on `claude-code`, `@bob` on `codex`), advance `@alice`'s heartbeat `currentStep` through file edit and test execution, then freeze `@bob`'s progress for 6 minutes while keeping process lease alive; verify live micro-status updates and `@bob`'s amber `Silent 6m` badge.

**Acceptance Scenarios**:

1. **Given** active and finished crew members/runner slots, **When** viewing the Contributor Pool strip, **Then** active/online slots display prominently with `@user • host • provider • current task • currentStep • elapsed`, while finished/replaced historical members are collapsed into a secondary summary count (`+4 finished`).
2. **Given** an active assignment whose `lastProgressAt` exceeds `silentThresholdSeconds` (default `300s`), **When** `/v1/crew/now` and the Mission Control UI render, **Then** the slot surfaces a visible `silent` warning with exact idle duration even before lease expiry.

---

### User Story 3 - Structured Milestone Timeline & Inline BB Chat Card (Priority: P2)

Instead of a raw pseudo-chat room, the run timeline displays structured milestone cards (Plan Accepted, Question Asked/Answered, Dev Commit Ready, Review Verdict `SHIP`/`NEEDS_WORK`, QA Result, PR Opened) with expandable diffs/decisions, and starting a crew from BB chat emits a live inline preview card.

**Why this priority**: Replaces unreadable `JSON.stringify` dumps and chat noise with high-signal engineering milestones.

**Independent Test**: Drive a task through `claimed -> completed -> NEEDS_WORK (1 P1, 1 P3) -> completed -> SHIP`; verify timeline cards render structured severity pills, commit SHAs, and Class B/C decisions without raw JSON blobs.

**Acceptance Scenarios**:

1. **Given** `crew_report_outcome`, `crew_submit_review`, or `task_decision` events, **When** rendered in the run timeline, **Then** each card formats human-readable summaries, commit ranges, `P1/P2/P3` findings, and recorded decisions cleanly.

---

### Edge Cases

- **Unified Local + Shared Read Model**: Coordinator read endpoints (`/v1/crew/now`, `/v1/crew/runs/:id/board`) normalize both local BB `CrewService` runs and cross-host `SharedService` (`026`) runs into one schema so Web and BB render the exact same UI components.
- **Read-Only Viewer Safety**: Teammates opening the Web Mission Control URL without operator credentials receive safe read-only board visibility (no bearer tokens, private local filesystem paths outside repo-relative paths, or raw environment secrets exposed).
- **Cold-Start Horizon Estimation**: When a project has `< 3` historical task completions per stage, Mission Control displays `Wave k of N (calibrating)` rather than a fabricated minute countdown.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Postbox MUST serve a browser-accessible **Mission Control Web UI** directly from the Coordinator HTTP server (`/mission-control`) sharing the same view model and component semantics as the BB Postbox plugin panel.
- **FR-002**: Run list filtering MUST classify runs into four explicit sections — `needs_attention` (`paused` with pending human/triage action or `failed` unacknowledged), `active` (`planning`, `executing`, `paused_limit`), `recent_completed` (`done`/`stopped` within configurable window, default 24h), and `history` (collapsed archive) — never hiding `paused` runs behind a default-off toggle.
- **FR-003**: Run detail read models (`/v1/crew/runs/:id/detail` / board view and MCP `crew_status`) MUST expose normalized `stage` (`clarifying | queued | in_dev | in_review | in_qa | delivered`), `waveIndex`, `totalWaves`, `waitReason`, `ownerNeeded`, `findingsSummary`, `decisionsCount`, and stage duration telemetry across both `CrewService` and `SharedService`.
- **FR-004**: Member/Runner heartbeat payloads (`crew_heartbeat` and shared assignment renewals) MUST accept optional structured micro-progress metadata (`phase`: `reading | editing | testing | reviewing | pushing`, `summary`: <= 120 chars, `lastProgressAt`) and surface `silentSeconds` whenever `now - lastProgressAt >= 300`.
- **FR-005**: The Contributor Pool UI MUST show online contributor capacity (`user`, `host`, `provider`, `roles`, `busySlots/maxSlots`, `state`: `online | paused_limit | suspect | draining`) and collapse historical `finished`/`dead` members by default.
- **FR-006**: Starting or linking a crew from BB MUST return a live status link / preview card pointing to the run board, and GitHub parent Dashboard comments (`026`) MUST include the configured `missionControlUrl` deep link.

### Key Entities

- **MissionControlSnapshot**: Normalized multi-run + contributor-pool + attention-inbox read projection returned by `/v1/crew/now`.
- **RunBoardProjection**: Wave-ordered, stage-classified task cards with blocker edges, active slot binding, verdict findings, decisions, and stage timing percentiles.
- **SlotProgressPulse**: `{ phase, summary, lastProgressAt, silentSeconds, waitReason }` attached to active assignments.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 0% of `paused` (`needs_human` / `paused_limit`) or `<24h` `done` runs disappear from the default Mission Control view across page reloads or tab switches.
- **SC-002**: Any teammate opening Mission Control can identify within 5 seconds: (a) which runs need human answers vs operator triage, (b) what every active agent slot is currently doing, and (c) which wave/stage a run is on.
- **SC-003**: Active slots with zero progress updates for >= 5 minutes are 100% flagged as `silent` in both `/v1/crew/now` and the UI prior to hard lease timeout.
