# Feature Specification: Composable Charter Layers (.postbox/charter/), Byte Budgets & Run Pinning

**Feature Branch**: `[039-layered-charter-system]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`; extends `006-role-model-settings`, `008-spec-kit-crew-roles`, and `010-in-repo-crew-config`)

**Input**: Borrow `superbereza/zavod`'s 3-tier layered Charter system (`internal/charter/`: `factory -> stack -> project` keyed Markdown sections with `replace | append | skip`, hard 32 KiB byte cap reporting top 3 fattest sections, and content-addressed `sha256` run pinning) to decouple Postbox's engine tool protocol from stack/project engineering rules.

## Problem Context

Inspecting `src/services/role-presets.ts` reveals two maintainability and context-hygiene problems in how Postbox constructs crew prompts today:

1. **Repo-specific leakage inside global built-in presets**: `BUILTIN_ROLE_PRESETS` hardcodes Postbox's own repo commands (`npm run build`, `npm test`, `bb-plugin-postbox` `npx tsc --noEmit`) and Go-specific style rules (`no interface{}, no time.Sleep`) directly inside the global built-in prompts sent to *every* repository!
2. **Wholesale prompt replacement causes protocol drift**: When a user customizes `roles.worker.prompt` in SQLite (`006`) or `.postbox/crew.yaml` (`010`) to specify their Rust/Python/Go build commands, they overwrite the entire prompt string — losing future Postbox upgrades to `crew_*` tool instructions (such as `expectedAttempt` in `028`, `inputContinuationId` in `030`, or `decisions` in `036`).
3. **Unbounded prompt growth & zero prompt provenance**: Projects concatenating long rule files silently degrade LLM reasoning attention, and completed `crew_run` records do not pin a content hash of the effective engineering rules that governed the run.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Separation of Engine Protocol from Layered Charter (`factory -> stack -> project`) (Priority: P1)

Postbox separates each spawned member's brief into two distinct, cleanly owned parts:
1. **Engine Role Protocol** (owned by Postbox): How `planner`, `worker`, or `reviewer` coordinates via `crew_*` tools, isolation rules (`033`), severity calibration (`034`), and Class A/B/C decision protocol (`036`) — containing **zero** language- or repo-specific build commands.
2. **Assembled Project Charter** (composed across 3 tiers: **Factory defaults** -> **Stack layers** like `typescript`, `go`, `python`, `react` -> **Project layers** in `.postbox/charter/*.md`): Keyed Markdown sections with frontmatter `{ key, title, order?, mode: 'replace' | 'append' | 'skip' }` so a project can `replace` the `checks` section with `go test -count=1 ./...` or `skip` an irrelevant default section without touching role tool protocols!

**Why this priority**: Eliminates Postbox-repo leakage in external projects and lets Postbox evolve tool protocols safely without breaking per-repo customizations.

**Independent Test**: Place `.postbox/charter/checks.md` (`key: checks`, `mode: replace`) in a test repo with `stacks: ['go']` in `.postbox/crew.yaml`; verify `charter.assemble` merges Factory + `go` stack + repo `checks.md` deterministically, strips `bb-plugin-postbox` commands from non-Postbox repos, and preserves the latest Postbox tool protocol.

**Acceptance Scenarios**:

1. **Given** a project with no custom role prompt overrides and `.postbox/crew.yaml` setting `stacks: ['go']`, **When** a worker spawns, **Then** its assembled Charter includes Factory core sections + built-in `go` stack conventions, with zero `bb-plugin-postbox` / `npx tsc` instructions.
2. **Given** `.postbox/charter/10-commands.md` with frontmatter `key: verification-commands`, `mode: replace`, **When** assembled, **Then** it replaces the lower-tier `verification-commands` section in place while preserving section `order` and all other Factory/Stack sections.
3. **Given** `.postbox/charter/99-skip-tdd.md` with `key: strict-tdd`, `mode: skip`, **When** assembled, **Then** the `strict-tdd` section is omitted completely from the final Charter.

---

### User Story 2 - Hard Byte / Line Budgets with Actionable Fattest-Section Diagnostics (Priority: P2)

`charter.assemble` enforces a soft warning threshold (`200` lines) and a **hard byte cap of `32,768` UTF-8 bytes (`32 KiB`)**. If an assembled Charter exceeds `32 KiB`, assembly fails closed (`CHARTER_TOO_LARGE`) before spawning agents and returns the **top 3 largest section keys with their exact byte counts** so the operator knows immediately what to trim.

**Why this priority**: Prevents silent context-window rot as teams accumulate rules over months.

**Independent Test**: Add a `35 KiB` `.postbox/charter/giant.md` (`key: legacy-dump`); verify `preflight` (`038`) and `startRun` fail fast with `CHARTER_TOO_LARGE` naming `legacy-dump` and its byte size in `topSections`.

**Acceptance Scenarios**:

1. **Given** assembled Charter layers totaling `34,000` bytes across 6 keys, **When** `assembleCharter` runs, **Then** it throws `PostboxError('INVALID_BODY', ...)` (`code: 'CHARTER_TOO_LARGE'`) including `totalBytes: 34000`, `maxBytes: 32768`, and `largestSections: [{ key, bytes }, ...]` (top 3 descending).
2. **Given** assembled Charter layers totaling `230` lines and `9,500` bytes, **When** `preflight` or `getProjectCharter` runs, **Then** assembly succeeds and includes a structured soft warning (`exceededSoftLineTarget: true, lines: 230, targetLines: 200`).

---

### User Story 3 - Content-Addressed `charterSha256` Run Pinning & Tracked `AGENTS.md` Non-Interference (Priority: P3)

Every unique assembled Charter is content-addressed (`sha256` hex digest) and stored in SQLite (`charter_snapshot`), with `charterSha256` pinned on `crew_run` at `startRun` time. Postbox never edits or overwrites a repository's tracked `AGENTS.md` or `CLAUDE.md` — crew members receive the pinned Charter cleanly via `.scratch/postbox/CHARTER.md` (git-excluded) or prompt context, and operators can inspect the exact Charter version used by any historical run in the Postbox sidebar.

**Why this priority**: Guarantees forensic reproducibility across runs without dirtying repository files.

**Independent Test**: Run Crew A, edit `.postbox/charter/checks.md`, and run Crew B; verify `runA.charterSha256 !== runB.charterSha256`, both historical Charter texts are retrievable via `GET /v1/crew/runs/:id/charter`, and tracked `AGENTS.md` is untouched.

**Acceptance Scenarios**:

1. **Given** a running crew `R1` pinned to `charterSha256 = H1`, **When** a file in `.postbox/charter/` is edited mid-run on disk and a replacement worker spawns for `R1`, **Then** `R1`'s replacement worker receives the exact pinned `H1` Charter snapshot from SQLite so all members of `R1` operate under identical rules!

---

### Edge Cases

- **Symlink escape defense**: Every file read under `.postbox/charter/` MUST use `lstatSync` + `O_NOFOLLOW`, verify canonical path containment inside `.postbox/charter/`, limit file count (`<= 32` files), and reject binary/null-byte content.
- **Backward compatibility for existing custom `role.prompt`**: Existing edited `RoleDefinition.prompt` entries (`006`/`010`) continue to work as role-specific instructions layered alongside the Charter; Postbox's own repo moves its `npm run build` / `npx tsc --noEmit` rules into `/home/egv/dev/bbplugin/.postbox/charter/checks.md`!

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement pure `assembleCharter(layers)` (`src/domain/charter.ts`) supporting ordered tiers (`factory`, `stack[]`, `project`), YAML frontmatter (`key`, `title`, `order`, `mode: 'replace' | 'append' | 'skip'`), `200`-line soft diagnostic, and `32,768`-byte hard cap with top-3 fattest section reporting.
- **FR-002**: Ship clean built-in Factory sections + built-in Stack presets (`typescript`, `go`, `python`, `rust`, `react`) and migrate Postbox-specific build commands out of `src/services/role-presets.ts` into `/home/egv/dev/bbplugin/.postbox/charter/`.
- **FR-003**: Load `.postbox/charter/*.md` safely (`O_NOFOLLOW`, path-confined, `<= 32` files) and allow `stacks?: string[]` in `.postbox/crew.yaml`.
- **FR-004**: Persist content-addressed `charter_snapshot(sha256, content, sources_json, created_at)` in SQLite, pin `charter_sha256` on `crew_run` at creation, and serve `GET /v1/crew/runs/:id/charter` + `GET /v1/projects/charter` (and matching MCP tools).

### Key Entities

- **CharterSection**: `{ key: string; title: string; order: number; mode: 'replace' | 'append' | 'skip'; body: string; source: string }`.
- **CharterSnapshot**: Content-addressed immutable Charter document (`sha256`, `content`, `lineCount`, `byteLength`, `sources`) pinned by `crew_run.charterSha256`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Built-in `src/services/role-presets.ts` contains `0` Postbox-repo-specific package names (`bb-plugin-postbox`) or language-specific rules (`interface{}`).
- **SC-002**: 100% of Charter assemblies `> 32,768` bytes fail deterministically with top-3 section byte attribution.
- **SC-003**: Replacement members spawned mid-run (`011`/`027`) receive byte-for-byte the exact `charterSha256` snapshot pinned when the run started.

## Assumptions & Non-Goals

- Existing `AGENTS.md` / `CLAUDE.md` files in target repos remain respected by underlying coding agents (`claude-code`, `codex`); Postbox Charter supplements crew-specific engineering & verification rules without mutating tracked repo files.
