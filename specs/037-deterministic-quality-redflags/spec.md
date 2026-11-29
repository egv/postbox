# Feature Specification: Deterministic Post-Worker Quality & Anti-Tamper Checks as P3 (RED FLAG) Reviewer Inputs

**Feature Branch**: `[037-deterministic-quality-redflags]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`; integrates with `033-worktree-branch-guards` and `034-calibrated-verdicts-stepback`)

**Input**: Borrow `superbereza/zavod`'s hybrid deterministic-to-LLM quality handoff (`internal/pipeline/quality.go` + `smixs/code-quality`): run deterministic anti-tamper, secret, test-touch, and optional coverage/complexity checks at worker completion without hard-blocking on brittle heuristics — injecting hits as `P3` (`RED FLAG`) advisories into the Reviewer's input so an LLM with semantic context promotes real tampering or leaks to `P1`/`P2`.

## Problem Context

Autonomous coding agents under pressure to pass checks occasionally take destructive shortcuts: adding `.skip` / `t.Skip()` to failing tests, deleting assertions, hardcoding fixture outputs, leaving debug tokens/keys in test fixtures, or adding new 300-line production modules with zero tests.

1. **Prompt-only check instructions are blind to test weakening**: Telling workers *"run `npm test`"* in `role-presets.ts` passes cleanly when a worker deletes or `.skip`s the failing assertion, and reviewers scanning large diffs can overlook subtle test weakening.
2. **Hard-blocking static heuristics cause false-positive stalls**: Making regex/complexity heuristics hard-fail `crew_report_outcome` stalls runs when an agent legitimately deletes an obsolete test file during a planned refactor or commits a synthetic dummy key in a unit test.
3. **Hybrid adjudication solves both**: Deterministic scanners have 100% recall on structural patterns, while the independent LLM reviewer (`034`) has full semantic understanding to promote real test-tampering/secret leaks to blocking `P1`/`P2` and leave benign hits as non-blocking `P3`s.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Built-In Deterministic Diff Scanner for Anti-Tamper, Test Delta & Secrets (Priority: P1)

Whenever `crew_report_outcome({ outcome: 'completed' })` succeeds, Postbox runs a fast (<2s), zero-dependency built-in diff analyzer over the task attempt's changed files, scanning for:
- **Test tampering (`tamper/*`)**: Added `.skip`, `.only`, `xit`, `xdescribe`, `t.Skip`, `#[ignore]`, `@pytest.mark.skip`, net assertion deletion in existing test files, or disabling linter/typecheck rules (`eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `# nolint`).
- **Missing test coverage signal (`tamper/no-tests-touched`)**: Added or materially modified production source files with zero added/modified test lines in the attempt diff.
- **Hook / safety bypasses (`tamper/config-weakened`)**: Modifications to `.husky`, CI workflow gates, `tsconfig.json` strictness flags, or lint configs not named in the task description.
- **Secret patterns (`secret/*`)**: High-entropy/known credential prefixes (`sk-ant-`, `sk-proj-`, `ghp_`, `github_pat_`, `AKIA`, `xoxb-`, PEM `PRIVATE KEY` headers, `.env` files).

All hits are stored on the attempt's `QualityReport` and injected into the Reviewer's prompt & review record as `P3` findings (`RED FLAG ` prefix on `tamper/*` and `secret/*`).

**Why this priority**: Works out of the box for every TypeScript, Go, Python, and Rust repo in BB with zero external binary setup and zero false-positive hard blocks.

**Independent Test**: Have a worker complete a task whose diff adds `it.skip(...)` and `@ts-ignore`; verify `crew_report_outcome(completed)` succeeds, stores two `RED FLAG` `P3` advisories on the attempt's `QualityReport`, and presents them in the reviewer's context and final persisted review findings.

**Acceptance Scenarios**:

1. **Given** a task attempt diff that adds `describe.skip` in `tests/auth.test.ts`, **When** `crew_report_outcome({ outcome: 'completed' })` runs, **Then** the engine records `{ rule: 'tamper/skipped-test', severity: 'P3', redFlag: true, file: 'tests/auth.test.ts', line: 18, summary: 'RED FLAG [tamper/skipped-test]: added skipped test block' }` on the attempt's quality report without blocking completion.
2. **Given** an attempt quality report with `RED FLAG` items, **When** a reviewer evaluates the task (`034`), **Then** the reviewer prompt displays the quality report with explicit instruction: *"Engine quality advisories are auto-attached as non-blocking `P3`s; raise a `P1` or `P2` finding yourself when a `RED FLAG` reflects real test weakening, typecheck evasion, or secret leakage."*
3. **Given** the reviewer submits `crew_submit_review`, **Then** any engine `QualityAdvisory` items not already superseded by a matching `P1`/`P2` reviewer finding on the same `(file, line)` are appended to the persisted review record as `P3` (`origin: 'engine_quality'`).

---

### User Story 2 - Configurable Project Quality Hook (Coverage / CRAP / Custom Runner) in `.postbox/crew.yaml` (Priority: P2)

Projects needing deeper language-specific metrics (e.g., Go diff coverage / CRAP score via `lizard` + `go test -coverprofile`, or Vitest coverage thresholds) can configure `qualityCheck` in `.postbox/crew.yaml`. Postbox executes the command non-interactively with a bounded timeout and parses structured JSON findings (`check.json`) safely (`O_NOFOLLOW`, `<= 1 MiB`), deleting stale report files before every attempt so cached results from an earlier attempt can never be reused.

**Why this priority**: Enables heavyweight static/coverage analyzers (including remote test runners like FleetOS's Hetzner script) without coupling Postbox's core engine to language toolchains.

**Independent Test**: Configure `qualityCheck: { command: ['node', 'scripts/fake-quality.mjs'], reportJsonPath: '.scratch/quality/check.json', timeoutSeconds: 30 }` in `.postbox/crew.yaml`; verify stale `.scratch/quality/check.json` is deleted prior to claim/check, valid output merges into `QualityReport`, and timeouts/crashes log a non-fatal `quality_check_failed` diagnostic without crashing the crew run.

**Acceptance Scenarios**:

1. **Given** `.postbox/crew.yaml` defines `qualityCheck`, **When** a task attempt starts or runs checks, **Then** any pre-existing `reportJsonPath` is unlinked before execution so stale findings from a prior attempt can never pass as current.
2. **Given** the configured `qualityCheck` command exits non-zero without producing valid JSON or exceeds `timeoutSeconds` (max `300s`), **Then** the engine records a `P3` diagnostic (`quality/runner-failed`) for the reviewer's awareness rather than crashing the run.

---

### Edge Cases

- **Symlink & size protection**: Reading `reportJsonPath` MUST use `lstat` + `O_NOFOLLOW`, verify canonical containment within the task workspace, and cap bytes at `1 MiB`.
- **Command safety in `.postbox/crew.yaml`**: Because `.postbox/crew.yaml` lives inside the repository, an untrusted repo's arbitrary `qualityCheck.command` MUST require per-project trust/opt-in (`allowRepoQualityCommands` in project config, defaulting to built-in pure-engine diff scanner only until enabled for that project), preventing untrusted cloned repos from executing arbitrary host commands inside the Postbox engine process!

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement a pure in-process diff scanner (`src/domain/quality-scanner.ts`) evaluating unified git diffs (or reserved modified files in `shared` mode) for `tamper/skipped-test`, `tamper/assertion-drop`, `tamper/suppression-comment`, `tamper/config-weakened`, `tamper/no-tests-touched`, and `secret/*` rules (aligning secret regexes across `machine`/`spawner` safety guards).
- **FR-002**: Run the built-in diff scanner automatically on `crew_report_outcome({ outcome: 'completed' })` and persist `QualityReport` against `(runId, taskId, attempt)`.
- **FR-003**: Support optional project-trusted `qualityCheck` configuration (`argv: string[]`, `reportJsonPath`, `timeoutSeconds <= 300`), gated by explicit project-level trust in SQLite (`crew_project.allow_quality_command = 1`), unlinking stale output prior to execution and reading output with `O_NOFOLLOW` and `1 MiB` bounds.
- **FR-004**: Surface `QualityReport` advisories in the reviewer's task payload and append non-duplicate advisories as `P3` (`origin: 'engine_quality'`) findings on `crew_submit_review` (`034`), prefixing `tamper/*` (except `no-tests-touched`) and `secret/*` summaries with `RED FLAG `.

### Key Entities

- **QualityAdvisory**: `{ rule: string; file: string; line?: number; summary: string; redFlag: boolean }`.
- **QualityReport**: `{ runId, taskId, attempt, scannerStatus: 'ok' | 'runner_failed', advisories: QualityAdvisory[] }`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Built-in diff scanner completes in `< 500ms` for diffs up to `10,000` lines with zero external CLI dependencies beyond `git diff`.
- **SC-002**: 100% of added `.skip`/`.only` directives, `@ts-ignore`/`eslint-disable` suppressions, and common secret token prefixes in worker diffs generate `RED FLAG` advisories visible to both the LLM reviewer and the Postbox sidebar UI.
- **SC-003**: 0% of un-trusted repositories can execute arbitrary `qualityCheck` shell commands without explicit per-project operator opt-in.

## Assumptions & Non-Goals

- Deterministic quality checks never auto-mark a task `SHIP` or `NEEDS_WORK` on their own; final blocking judgment remains with the independent reviewer (`034`).
