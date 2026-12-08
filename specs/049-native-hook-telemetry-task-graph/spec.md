# Feature Specification: Sanitized Native Step Telemetry, Token/Cost Accounting & Mission Control Hybrid Task Graph

**Feature Branch**: `[feat/049-native-hook-telemetry-task-graph]`

**Created**: 2026-12-07

**Status**: Approved for Implementation

**Base**: `origin/main`

**Input**: `devctrl`-inspired Hybrid Task Graph — combining explicit MCP task plans with passive, sanitized native stream/hook micro-steps, active subagent counts, step durations, and token/API-equivalent cost telemetry across provider drivers and Web + BB Mission Control.

## Problem Context

Mission Control (`043`) currently shows macro task states (`claimed`, `in_dev`, `in_review`, `>=5m` silence alerts) and a single coarse `SlotProgressPulse` string (`"Reading files"`, `"Running checks"`). However, while a worker or reviewer executes a 10–20 minute turn:

1. Operators cannot see the **sequence of sanitized micro-steps** (e.g., *Read 4 files -> Ran targeted vitest (12s) -> Spawned 2 subagents -> Edited 2 files -> Inspected git diff*) or whether subagents are actively running, without opening raw transcripts.
2. Provider JSON streams (`claude -p --output-format stream-json` and `codex exec --json`) already emit structured tool invocations, subagent/task events, and **token/cost usage summaries** (`input_tokens`, `cache_read_input_tokens`, `output_tokens`, `total_cost_usd`), yet `StreamingDriver` currently discards step history, subagent counts, and token/cost accounting.
3. Raw shell command arguments MUST never be persisted or displayed in Mission Control because commands can contain inline tokens, URLs, or private paths — every native step description must be deterministically classified and sanitized.

## Exclusive File Territory (Parallel Crew Boundary)

To guarantee zero merge conflicts with parallel crews `047`, `048`, and `050`, all changes for `049` MUST stay strictly within:

- **New files**:
  - `src/domain/step-telemetry.ts`
  - `tests/native-step-telemetry-049.test.ts`
- **Permitted existing files**:
  - `src/adapters/providers/types.ts`
  - `src/adapters/providers/runtime.ts`
  - `src/adapters/providers/claude-code.ts`
  - `src/adapters/providers/codex.ts`
  - `src/adapters/providers/bb.ts`
  - `src/contracts/mission-control.ts`
  - `src/services/mission-control.ts`
  - `src/http/routes/mission-control-web.ts`
  - `bb-plugin-postbox/mission-control-board.tsx`
  - `tests/runner-pool-drivers.test.ts` (Class C owner authorization: update fixed pulse-count expectations to reflect the finalized terminal step completion pulse)

Do **NOT** modify `src/http/app.ts`, `src/services/container.ts`, `src/cli/**`, `src/domain/red-flags.ts`, `src/services/project-config.ts`, or `src/adapters/shared-runner.ts`. (`SanitizedStepEvent` and `TurnTokenUsage` are pre-declared on `SlotProgressPulse` in `src/domain/wave1-types.ts` by Step 0.)

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Sanitized Native Step Classification & Subagent Tracking in Provider Drivers (Priority: P1)

As `ClaudeCodeDriver` and `CodexDriver` stream JSON events during a turn, `StreamingDriver` passively classifies tool and subagent events into a bounded ring buffer (`max 12` recent `SanitizedStepEvent` entries per turn) with start timestamps, durations (`durationMs`), step categories, and `activeSubagents` count — strictly stripping raw command flags, environment assignments, URLs with credentials, and file contents.

**Why this priority**: Delivers zero-prompt-overhead live execution visibility while guaranteeing no raw secret-bearing command strings leak into telemetry pulses.

**Independent Test**: Replay realistic `claude-code` `stream-json` and `codex` `--json` event streams containing `Bash` (`OPENAI_API_KEY=sk-123 curl https://user:pass@example.com && npx vitest run tests/foo.test.ts`), `Task`/`Agent` subagent spawns & completions, file `Edit`/`Read` tools, and `git diff` commands; verify `onPulse` emits bounded `recentSteps` with sanitized labels (e.g. `"Run vitest"`, `"Edit src/foo.ts"`, `"Subagent research"`), accurate `durationMs` and `activeSubagents` counts, and **zero** raw env vars, URLs, or secret arguments.

**Acceptance Scenarios**:

1. **Given** a provider emits tool-use events with arbitrary shell commands (including `FOO=secret`, `--token xyz`, `curl https://a:b@host`, pipes, or multiline scripts), **When** `classifySanitizedStep` processes the event, **Then** it extracts only a safe normalized action category and bounded target noun (e.g. `testing: "Running vitest"`, `editing: "Editing mission-control.ts"`, `subagent: "Subagent active"`), never echoing raw argv flags, env values, or inline scripts.
2. **Given** a turn invokes more than 12 native steps, **When** `trackProgress` updates `SlotProgressPulse.recentSteps`, **Then** only the latest 12 steps (plus total `stepCount`) are retained so heartbeat payloads remain small and bounded.

---

### User Story 2 - Turn Token & API-Equivalent Cost Telemetry Extraction (Priority: P1)

Provider drivers extract structured token usage (`inputTokens`, `cachedInputTokens`, `outputTokens`, `totalTokens`) and `estimatedCostUsd` (using reported `total_cost_usd` when present or deterministic per-provider fallback rate estimation when omitted) onto `SlotProgressPulse.tokenUsage` and `ProviderTurnResult.tokenUsage`.

**Why this priority**: Lets teams see real-time token and cost burn across runs, tasks, and contributor pool nodes just like `devctrl`'s operations dashboard.

**Independent Test**: Feed Claude `result` / `assistant` usage blocks and Codex `turn.completed` `usage` payloads (`input_tokens`, `cached_input_tokens`, `output_tokens`) through `ClaudeCodeDriver` and `CodexDriver`; verify cumulative `TurnTokenUsage` is attached to both live `SlotProgressPulse` updates and the final `ProviderTurnResult`.

**Acceptance Scenarios**:

1. **Given** Claude `stream-json` or Codex `--json` emits token usage counters (including cached input tokens), **When** events arrive, **Then** `tokenUsage` monotonically accumulates non-negative integer token counts and `estimatedCostUsd` rounded to 6 decimal places.

---

### User Story 3 - Hybrid Task Graph Step Timeline & Token Burn Badges in Web + BB Mission Control (Priority: P2)

In both the BB Mission Control Board (`bb-plugin-postbox/mission-control-board.tsx`) and standalone Web Mission Control (`src/http/routes/mission-control-web.ts`), active task cards and contributor pool rows display active subagent badges, token/cost burn pills, and an expandable/compact **Live Step Timeline** showing the sanitized native steps and durations when available.

**Why this priority**: Turns Mission Control from a static status board into a live execution X-ray across both BB and browser views.

**Independent Test**: Project a run with an active assignee carrying `pulse.recentSteps`, `pulse.activeSubagents = 2`, and `pulse.tokenUsage` through `MissionControlService` (`src/services/mission-control.ts`), validate the JSON payload against `src/contracts/mission-control.ts` TypeBox schemas, verify Web HTML/JS rendering helpers escape all text safely, and verify `bb-plugin-postbox` passes `tsc -p bb-plugin-postbox/tsconfig.json --noEmit`.

**Acceptance Scenarios**:

1. **Given** an active task assignee or contributor pool slot has `recentSteps` and `tokenUsage` in its `SlotProgressPulse`, **When** `/v1/mission-control` or `/v1/crew/runs/:id/board` is queried, **Then** the response includes validated `recentSteps`, `activeSubagents`, `stepCount`, and `tokenUsage` fields, plus aggregated run-level `tokenUsage` totals when present.
2. **Given** legacy or idle slots without `recentSteps` or `tokenUsage`, **When** Mission Control renders in BB or browser, **Then** all new fields are optional/backward-compatible and existing cards render cleanly without visual clutter.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement `src/domain/step-telemetry.ts` providing pure, deterministic `classifySanitizedStep(...)`, `StepRingBuffer` (max `12` entries, tracking `startedAt`, `durationMs`, `category`, `label`, `stepCount`, and `activeSubagents`), and `accumulateTokenUsage(...)` (never logging or retaining raw shell command strings, env assignments, tokens, or URLs).
- **FR-002**: Extend `StreamingDriver` (`src/adapters/providers/runtime.ts`), `ClaudeCodeDriver` (`src/adapters/providers/claude-code.ts`), `CodexDriver` (`src/adapters/providers/codex.ts`), and `BbDriver` (`src/adapters/providers/bb.ts`) + `ProviderTurnResult` (`src/adapters/providers/types.ts`) to populate `SlotProgressPulse.recentSteps`, `SlotProgressPulse.stepCount`, `SlotProgressPulse.activeSubagents`, `SlotProgressPulse.tokenUsage`, and `ProviderTurnResult.tokenUsage`.
- **FR-003**: Extend `src/contracts/mission-control.ts` TypeBox schemas and `src/services/mission-control.ts` projections to preserve `recentSteps`, `stepCount`, `activeSubagents`, and `tokenUsage` on `slotProgressPulse`, `assignee`, `contributorPoolNode`, and an optional aggregated `tokenUsage` summary on `runBoardProjection`.
- **FR-004**: Update `bb-plugin-postbox/mission-control-board.tsx` and `src/http/routes/mission-control-web.ts` to render compact token/cost + subagent pills and sanitized recent micro-steps on active task cards (strictly HTML-escaped in Web Mission Control, passing `npx tsc -p bb-plugin-postbox/tsconfig.json --noEmit`).

### Key Entities

- **SanitizedStepCategory**: `'reading' | 'searching' | 'editing' | 'testing' | 'git' | 'subagent' | 'reviewing' | 'thinking'`.
- **SanitizedStepEvent**: `{ index: number, category: SanitizedStepCategory, label: string, startedAt: string, durationMs: number | null }`.
- **TurnTokenUsage**: `{ inputTokens: number, cachedInputTokens: number, outputTokens: number, totalTokens: number, estimatedCostUsd: number | null }`.
