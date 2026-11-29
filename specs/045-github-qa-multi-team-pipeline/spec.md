# Feature Specification: Two-Way GitHub Issue Q&A, Multi-Team Pipeline (`PM -> Dev -> Review -> QA`) & Portable Postbox Skills

**Feature Branch**: `[045-github-qa-multi-team-pipeline]`

**Created**: 2026-11-27

**Status**: Draft

**Base**: `origin/main` (`032-advisor-rollout`, `63c778e`, building on `026` & `030`)

**Input**: User North Star two-part development workflow (humans author tasks & answer questions on GitHub Issues; multi-stage Crew delivers verified PRs; follow-ups become new GitHub Issues) + portable `SKILL.md` suite + `034` Step-Back follow-up issues + `036` Class A/B/C decisions + `037` `RED FLAG`s + `038` Intake Gate.

## Problem Context

To realize a real software-team workflow where humans stop micromanaging agents in chat and instead collaborate asynchronously through GitHub Issues, three pieces are currently missing:

1. **One-way GitHub sync**: `026` projects sub-issues and a status comment *to* GitHub, and `030` supports `ask`/`supervise` *inside BB threads*, but Crew agents cannot ask a blocking product question on a GitHub Issue (`needs-author`) and automatically resume when the author replies in a GitHub comment.
2. **Missing PM/Intake and QA/Testing stages**: `026` hardcodes `planner | worker | reviewer`. There is no upfront **PM/Intake** stage to catch vague issues before burning Dev slots, and no post-review **QA/Testing** stage to run end-to-end integration/acceptance verification on the integrated branch before opening the delivery PR.
3. **Label & Issue-Authoring Friction**: Teammates shouldn't have to memorize label state machines (`postbox`, `needs-author`, `in-dev`, `in-review`, `in-qa`, `pr-ready`) or hand-write 6-section Markdown specs in a browser form; they need portable `SKILL.md` skills inside Claude Code, Codex, and BB to file crisp issues, answer `needs-author` questions, and inspect delivered PRs.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Two-Way GitHub Issue Q&A (`needs-author`) & Class A/B/C Decision Discipline (Priority: P1)

When a teammate labels a GitHub Issue with `postbox`, the **PM/Intake** (or **Dev**) stage evaluates it using the Class A/B/C decision taxonomy (`036`, `038`). Only genuine product/scope ambiguities (Class A/C) post a structured question comment on the GitHub Issue and apply the `needs-author` label (`ownerNeeded: true`); tactical engineering choices (Class B) never stall on GitHub — they are logged in the Decision Ledger (`036`) and rendered in the PR's `## Decisions` summary. When a human replies on the GitHub Issue, Postbox ingests the comment, clears `needs-author`, records the Class C ruling, and resumes execution automatically.

**Why this priority**: Enables asynchronous human-crew collaboration directly on GitHub Issues without turning GitHub comments into noisy tactical spam.

**Independent Test**: Admit a GitHub Issue with one genuine scope ambiguity; verify PM/Intake posts one structured question comment with marker `<!-- postbox-question:<id> -->`, sets label `needs-author`, and pauses only the dependent work (`ownerNeeded: true`). Post a simulated GitHub `issue_comment.created` webhook/poll reply from the issue author; verify `needs-author` is removed, the answer is recorded in `task_decision`, and planning/dev resumes automatically.

**Acceptance Scenarios**:

1. **Given** an admitted GitHub Issue fails the `038` Intake/Analyst check due to a missing product decision (Class A/C), **When** Postbox requests clarification, **Then** it posts a concise numbered question comment on that GitHub Issue, adds `needs-author`, sets `waitReason: 'waiting_on_github_author'` (`ownerNeeded: true`), and updates the Dashboard comment.
2. **Given** an issue in `needs-author`, **When** an authorized human (issue author or repo collaborator, ignoring bot comments) posts a reply comment (or removes `needs-author` after editing the issue body), **Then** verified webhook/reconciliation ingests the reply idempotently, records an immutable `task_decision` (`decidedBy: 'github:@user'`), removes `needs-author`, and wakes the stalled stage.
3. **Given** a worker faces a tactical implementation detail (Class B), **When** executing `Dev`, **Then** it proceeds without posting a GitHub question and records the choice in `task_decision` for inclusion in Reviewer context and the final PR body's `## Decisions & Assumptions` section.

---

### User Story 2 - Multi-Team Pipeline (`PM/Intake -> Dev -> Code Review -> QA -> PR Delivery`) & Scoped Step-Back (Priority: P1)

Every admitted GitHub Issue flows through explicit organizational team stages — **PM/Intake** (preflight + decomposition into sub-issues), **Dev Team** (implementation), **Code Review** (`037` deterministic `RED FLAG` scan + `034` calibrated `P1/P2/P3` review + Step-Back), **QA/Testing Team** (acceptance criteria verification, build/integration/UI test suite execution on the integrated run branch), and **PR Delivery** (opening/updating the ready Pull Request with evidence, `## Decisions`, and auto-created follow-up sub-issues for out-of-diff `P2`s).

**Why this priority**: Simulates a complete engineering organization so delivered PRs have passed both independent code review and dedicated acceptance QA before humans look at them.

**Independent Test**: Drive a 2-sub-task GitHub parent issue through `PM/Intake -> Dev -> Code Review -> QA -> PR Delivery` across contributor slots; have QA fail once on a missing acceptance edge case (`QA_FAIL` routing rework back to Dev + re-review) and pass on attempt 2; verify the final PR opens with full test/QA evidence, `Closes #N` on the parent PR, and any Step-Back out-of-diff `P2` created as a linked follow-up GitHub Issue.

**Acceptance Scenarios**:

1. **Given** all child tasks of a run achieve Code Review `SHIP` and integrate cleanly onto `postbox/run-<runId>`, **When** the run transitions to `in_qa`, **Then** an independent `qa` contributor slot checks out `postbox/run-<runId>` in a fresh read/test-only session (`REVIEWER_MODIFIED_TREE` guard active so QA cannot silently patch production code), verifies every parent Issue acceptance criterion, runs integration/E2E checks, and submits `QA_PASS` or structured `QA_FAIL` findings.
2. **Given** `QA_PASS`, **When** Postbox executes **PR Delivery**, **Then** it pushes `postbox/run-<runId>`, opens/updates one Pull Request against `baseBranch` containing summary, verification evidence, `## Decisions` (`036`), and `Closes #<parentIssue>`, transitions the Issue label to `pr-ready`, and updates the Dashboard comment.
3. **Given** Architect Step-Back (`034`) or `Code Review` identifies valid out-of-diff `P2` tech debt during the run, **When** Step-Back resolves or PR Delivery completes, **Then** Postbox creates tracked follow-up GitHub Issues linked to the parent rather than bloating the active PR.

---

### User Story 3 - Portable `postbox-issue`, `postbox-inbox` & `postbox-pool` Skills for Claude Code, Codex & BB (Priority: P1)

As any teammate (PM, designer, or engineer) working in Claude Code, Codex, or BB, I can use built-in Postbox `SKILL.md` skills to turn a brief chat description into a well-structured GitHub Issue that passes Preflight on first try (`postbox-issue`), check running tasks and answer `needs-author` questions directly from chat (`postbox-inbox`), and manage local contributor slots (`postbox-pool`).

**Why this priority**: Bridges natural chat habits into the asynchronous GitHub Issue workflow while abstracting away label names and Markdown templates.

**Independent Test**: Run `postbox preflight` against an issue drafted via the `postbox-issue` template/validator; test `postbox inbox` CLI/skill helper listing `needs-author` and `pr-ready` issues and posting an authenticated answer comment that clears `needs-author`.

**Acceptance Scenarios**:

1. **Given** `postbox-issue` (`SKILL.md`), **When** a user asks their agent to create a task, **Then** the skill guides a brief upfront codebase-grounded ambiguity check, formats `## Problem`, `## Acceptance Criteria`, `## Out of Scope`, and `## Relevant Areas`, validates via `postbox preflight` (or offline structural lint when only `gh` is installed), and creates the labeled GitHub Issue.
2. **Given** `postbox-inbox` (`SKILL.md`), **When** a user asks *"what needs my input?"* or *"check delivered tasks"*, **Then** the skill surfaces `needs-author` questions (posting replies back to GitHub on confirmation) and summarizes `pr-ready` PRs + drafts new follow-up GitHub Issues if the user spots post-delivery adjustments.

---

### Edge Cases

- **Prompt-Injection & Unauthorized Commenters on GitHub Issues**: Public/external commenters without repository triage/write/author standing MUST NOT be able to clear `needs-author` or inject instructions into Crew prompts; untrusted comment bodies are fenced as data and gated by GitHub `author_association` / installation collaborator verification (`026` FR-014).
- **Bot Loop Prevention**: Coordinator ignores comments authored by the Postbox GitHub App bot or bearing Postbox machine markers when scanning for human replies.
- **Small Single-Task Issues**: When PM/Intake determines an issue is a small self-contained unit (`1 task`), Postbox skips sub-issue creation clutter on GitHub and runs `Dev -> Code Review -> QA -> PR Delivery` directly under the parent issue's single Dashboard comment.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Shared and local crew role/stage schemas MUST expand from `planner | worker | reviewer` to support first-class `pm` (`intake/planner`), `dev` (`worker`), `reviewer`, and `qa` stages, maintaining backward compatibility where `planner -> pm` and `worker -> dev` alias cleanly.
- **FR-002**: GitHub projection & reconciliation (`src/services/shared-github.ts`, `src/services/shared-reconcile.ts`) MUST manage canonical stage labels (`postbox`, `needs-author`, `in-dev`, `in-review`, `in-qa`, `pr-ready`) and support idempotent two-way question/reply synchronization via signed `issue_comment` webhooks and polling catch-up.
- **FR-003**: Only verified issue authors, assignees, or repository collaborators (`OWNER | MEMBER | COLLABORATOR`) MAY satisfy a pending `needs-author` question; replies MUST be persisted as immutable `task_decision` entries (`036`) before waking the waiting stage.
- **FR-004**: The `qa` stage MUST execute after all task-level Code Reviews `SHIP` onto `postbox/run-<runId>`, running in an independent fresh session with `REVIEWER_MODIFIED_TREE` enforcement so QA can execute tests/browsers/scripts and emit `QA_PASS` or structured `QA_FAIL` findings without directly mutating repository code.
- **FR-005**: Upon `QA_PASS` (or `SHIP` when `qaStage: 'off'` is explicitly configured for tiny docs/config tasks), Postbox MUST create or update a single Pull Request per parent run with structured sections (`Summary`, `Verification & QA`, `Decisions & Assumptions`, `Follow-Up Issues`).
- **FR-006**: Postbox MUST ship three portable skills (`skills/postbox-issue/SKILL.md`, `skills/postbox-inbox/SKILL.md`, `skills/postbox-pool/SKILL.md`) compatible with Claude Code, Codex, and BB, auto-installed by `postbox join` and installable into any target repo via `postbox init-skills`.

### Key Entities

- **GitHubQuestionThread**: `{ questionId, runId, taskId?, githubIssueNumber, questionCommentId, askedAt, status: 'open' | 'answered' | 'superseded', answerCommentId?, answeredByLogin? }`.
- **QaVerificationReport**: `{ runId, attempt, reviewedIntegrationSha, verdict: 'QA_PASS' | 'QA_FAIL', criteriaChecks[], commandEvidence[], findings[] }`.
- **DeliveryPullRequest**: `{ runId, prNumber, prUrl, headBranch, headSha, baseBranch, updatedAt }`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: End-to-end human workflow requires zero interactive agent-chat babysitting: filing a `postbox`-labeled GitHub Issue (plus answering at most 1 `needs-author` comment when ambiguous) produces a reviewed, QA-verified Pull Request.
- **SC-002**: 100% of unauthorized/foreign GitHub comments on `needs-author` issues are ignored with zero state transition or prompt injection into runner sessions.
- **SC-003**: Teammates using `postbox-issue` in Claude Code, Codex, or BB produce issues that pass `038` Preflight validation >= 95% of the time without manual Markdown editing.
