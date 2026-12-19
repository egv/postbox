# Feature Specification: Interactive 3-Pane Mission Control Console (`052-interactive-mission-control-console`)

**Issue**: [#35](https://github.com/egv/postbox/issues/35)  
**Umbrella**: [#24](https://github.com/egv/postbox/issues/24)  
**Base**: `feat/049-native-hook-telemetry-task-graph`

## Summary

Upgrade Postbox's standalone web Mission Control (`/mission-control`) and embedded BB plugin board (`bb-plugin-postbox`) into an authentic, interactive multi-column Kanban + Task/Step X-Ray + Contributor Pool + Operator Steering console — eliminating local title anonymization, idle-slot viewport flooding, single-column stage stacking, duplicate title/description text, raw ULID noise, and read-only lockouts for authorized operators.

## Functional Requirements

### FR-001: Public Observer Privacy vs. Authenticated/Local Operator Mode (`/mission-control`)
- Unauthenticated `GET /mission-control/data` and `GET /mission-control/runs/:id/board` MUST preserve 100% of their existing zero-leak public observer anonymization (`Run <tail>`, `Task N`, `@runner-<hash>`, fixed phase vocabulary) and strict SHA-256 Content-Security-Policy (`default-src 'none'`, no `'unsafe-inline'`, no inline `style=` attributes).
- In browser environments (`typeof window !== 'undefined'`), `/mission-control` MUST probe operator capability against `/v1/crew/now` (using `x-postbox-actor: operator` in `local` mode or a session Bearer token entered via the top-bar Operator Auth popover in `multi` mode).
- When authorized (`200 OK`), `/mission-control` upgrades to **Operator Console Mode**, rendering real human-readable crew titles, task titles & briefs, member roles/providers/hosts, live pulse summaries, sanitized native step timelines (`049`), token/USD rollups, and `/v1/crew/runs/:id` detail (pending change requests, review recoveries, task decisions, and input supervision state) while applying client-side secret-token masking as defense-in-depth.

### FR-002: 3-Pane Console Layout, View Tabs, and Dark/Light Theme (`/mission-control`)
- **Top Console Bar & Compact Now Pulse**:
  - Live connection pill (`Operator` / `Observer`), timestamp, refresh progress bar, Dark / Light FleetOS theme toggle, Operator Auth token popover, and compact horizontal `Now Pulse` badges (`Needs Author`, `Needs Supervisor`, `Deferred`, `Overdue`, `Needs Triage`, `Silent Slots`, `Hibernating Slots`; see [058](../058-mission-control-attention/spec.md) for counting and routing).
- **View Switcher Tabs**:
  1. `Kanban & Step X-Ray` (default 3-pane console: Left Run Rail with search filter | Center horizontal multi-column Wave Kanban | Right Task X-Ray Inspector).
  2. `Live Contributor Pool` (dedicated host/runner view with `Active slots only` vs `All nodes` filter so idle nodes never displace the Kanban board).
  3. `Decisions & Activity` (recorded Class B/C engineering decisions, pending requests/recoveries, and crew member roster for the selected run).
- **Interactive Operator Controls** (enabled in Operator Console Mode):
  - Run controls: `Pause`, `Resume`, `Steer` (send operator guidance via `POST /v1/crew/runs/:id/guidance`), and `Cancel` (`POST /v1/crew/runs/:id/cancel`).
  - Task X-Ray controls: `Approve` / `Decline` pending `Needs Triage` change requests (`POST /v1/crew/runs/:id/change-requests/:requestId/decision`), and `Retry Task` with guidance (`POST /v1/crew/runs/:id/tasks/:taskId/retry`).

### FR-003: Embedded BB Plugin Multi-Column Kanban & Task X-Ray (`bb-plugin-postbox`)
- `PipelineBoard` (`bb-plugin-postbox/mission-control-board.tsx`) MUST render each wave's active stages in a responsive multi-column CSS Grid (`repeat(auto-fit, minmax(210px, 1fr))`) so wide BB panels (~800–1200px) display horizontal Kanban columns while narrow mobile drawers wrap cleanly to 1 column.
- Task cards MUST deduplicate `description` when `description` is identical to or prefixed by `title`, suppress zero-count `P1 0 / P2 0 / P3 0` badges (showing a `SHIP` pill on delivered 0-P1/P2 cards), and format 26-char ULID `actorId`s as readable `<role> #<last6>` labels.
- Clicking any task card in `PipelineBoard` MUST select it and display an inline **Task X-Ray Inspector** showing the full task brief, sanitized native step timeline, token/USD telemetry, blocking dependencies, and scoped approval / retry actions.
- `NowPulseStrip` MUST display the human-readable run title alongside the short run reference instead of only a raw 26-char ULID.
- `bb-plugin-postbox/app.tsx` MUST offer a **Split Console** toggle in run detail view so wide BB panes can keep the `Needs Attention` / `Active` runs rail visible alongside the selected crew's Kanban + X-Ray board.

## Acceptance Criteria
1. All existing Mission Control contract, service, web CSP/privacy, UI model, and BB panel tests (`tests/mission-control-*.test.ts`, `tests/native-step-telemetry-049.test.ts`, `bb-plugin-postbox/tests/mission-control-panel-043.test.ts`) pass without regressions.
2. New integration/UI tests in `tests/interactive-mission-control-052.test.ts` verify Operator Console Mode upgrades, real title & X-Ray projection, interactive triage/steer/retry/pause/resume wiring, CSP hash integrity with zero inline style attributes, and `PipelineBoard` multi-column Kanban + deduplication + ULID formatting + X-Ray selection.
