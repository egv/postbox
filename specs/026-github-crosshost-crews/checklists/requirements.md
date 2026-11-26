# Specification Quality Checklist: GitHub multi-user cross-host crews

**Purpose**: Author quality assessment before independent design review.

**Created**: 2026-11-13

**Feature**: [spec.md](../spec.md)

## Content Quality

- [x] Focused on user value, contribution, shared execution and readable progress.
- [x] Mandatory template sections completed; implementation choices live in plan/contracts.
- [x] Prioritized independently testable P1/P2 stories with viable working P1.

## Requirement Completeness

- [x] No unresolved clarification markers; defaults and exclusions documented.
- [x] FR-001–FR-017 are testable, mapped to A01–A34 and bounded task ownership.
- [x] Measurable SC-001–SC-005 and acceptance scenarios cover primary flows.
- [x] Authority, tenancy, replay, fencing, uncertainty, amendments and human edits specified.
- [x] Real HTTP/MCP, App/runner adapter seams and both stores explicitly required.
- [x] Causal RED/GREEN retained; fixture-only evidence cannot claim acceptance.
- [x] Scope excludes protected checkouts/runtime, real targets, issue7, 025 and PR10/PR11.

- [x] Attempt-0 D1–D4 have explicit normative listener isolation, non-BB coordinator lifecycle, per-process lease renewal and P1 recovery/phased parity requirements. These are revised requirements, not independently accepted behavior.

- [x] Scope-only worker/reviewer discovery precedes assignment; trusted PlanInput digest/receipt/revision comes from authenticated PlanningAssignment response, with current registry revalidation and autonomous no-injection acceptance.

## Feature Readiness

- [x] Data model, security, versioned contracts, research, quickstart and proposed graph present.
- [x] Exact manifest/current-attempt independent review gate defined; author cannot self-accept.
- [x] Constitutional real-agent and real-host/provider/GitHub release gates remain OPEN.
- [ ] Independent reviewer verifies current design hashes and records SHIP for same task/attempt.
- [ ] Installed-tool review identity/attempt proof validated by operator if unavailable natively.

## Notes

Checked entries assess requirements quality only, never implemented behavior or reviewer acceptance. The final two entries intentionally remain pending for independent review/operator; production remains blocked. Built-in speckit-specify checklist lifecycle is author-maintained; reviewer receipt is separate and immutable. Active resolver templates and baseline validation logs are preserved in origin artifacts. No extension hooks were configured.
