# Feature 008 — Spec Kit as crew roles (teach the crew the routine)

## Problem

The crew can already run Spec Kit ad-hoc when the *brief* tells it to (005–007).
We want the Spec Kit routine to be the crew's **default methodology**, encoded in
the roles themselves — so any feature run produces `plan.md` + `tasks.md`, routes
the consistency check to an **analyzer** and the acceptance gate to a
**verifier**, with the orchestrator picking those roles by tag (007). Then use
that crew to **backfill** the missing artifacts for 004–006.

## Approach

This is **configuration, not engine code** — it exercises 006 (editable role
prompts/models) + 007 (tags + custom worker roles routed by planner judgment):

- **Edit the built-in `planner` prompt** (stored config via `PUT /crew/roles/planner`,
  NOT the preset — the preset stays byte-equal so 006/007 tests pass) to follow
  the Spec Kit routine: for a substantial feature, write `specs/<key>/plan.md`
  and `tasks.md` as the first (`docs`) task, then implementation tasks, then an
  `analyze` task tagged for the analyzer and a `verify` task tagged for the
  verifier. Trivial tasks stay lightweight.
- **Add `analyzer`** (worker-kind, tags `[analyze, consistency]`): checks
  spec↔plan↔tasks↔code consistency, FR coverage, and over-reach; writes findings.
- **Add `verifier`** (worker-kind, tags `[verify, acceptance]`): runs the full
  acceptance gate (build/test/lint/plugin tsc + the spec's acceptance criteria).

## Functional requirements

- **FR-001 Spec-Kit planner.** The stored `planner` role drives the Spec Kit
  routine (plan.md + tasks.md artifacts, docs/impl/analyze/verify tasks, tagging
  analyze→analyzer and verify→verifier). Built-in `worker`/`reviewer` presets are
  untouched (byte-equal).
- **FR-002 Analyzer + verifier roles.** Both exist as tagged worker roles with
  prompts that do the consistency check and the acceptance gate; the planner
  assigns `analyze`/`verify` tasks to them and 007 routes by tag.
- **FR-003 Backfill 004–006.** Using this crew, produce the missing
  `plan.md` + `tasks.md` for features 004, 005, 006 — reverse-engineered from
  each feature's `spec.md` + the shipped code — and an analyze pass confirming
  each artifact set is consistent with the code. (Heavier 001–003 artifacts —
  research/data-model/contracts — are optional follow-ups, not required here.)
- **FR-004 Durability (follow-up).** Once the three prompts are proven, promote
  them from DB config into `role-presets.ts` (with updated byte-equality tests)
  so they survive a fresh database. v1 may leave them as config.

## Non-goals

- New engine primitives (this rides entirely on 006 config + 007 routing).
- Backfilling the full 001–003 artifact set for 004–006 (plan.md + tasks.md is
  the bar here).
- Changing the review decision model or the task lifecycle.

## Acceptance

- `GET /crew/roles` shows a Spec-Kit `planner` prompt plus `analyzer` and
  `verifier` roles with their tags.
- A feature run started with no Spec-Kit instructions in the brief still produces
  `plan.md` + `tasks.md` and routes analyze/verify to the specialized roles.
- `specs/004/`, `specs/005/`, `specs/006/` each gain a `plan.md` + `tasks.md`
  consistent with the shipped code (analyzer-checked), committed by the operator.
