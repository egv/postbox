# Crew member clarity

## User story

In crew details, the operator can immediately tell who each member is, what they
are doing, and whether they need attention. Several members with the same role
have distinct, stable numbered names in the member overview and activity feed.

## Requirements

- **FR-001**: Keep a compact member overview visible without opening run details.
  Identify every member, including coordinators, reviewers and custom roles.
  Show current assignment or explicit absence of one, actual execution status,
  and the latest action with a timestamp. Distinguish current work from history.
- **FR-002**: When a role has several members, label them Worker 1, Worker 2, etc.
  Use persistent member IDs and the best available creation/join order, including
  retired/replaced members, so history, task assignees, and the overview use
  consistent identities. Legacy equal-time ties may use deterministic ID order;
  exact insertion order is not required. Retain allocated ordinals as later
  members appear in the open view, and make reordered equivalent snapshots
  resolve identically. Never number by mutable activity order. Unknown actors
  retain an honest fallback;
  custom roles must not be mislabeled System. Single members need no suffix.
- **FR-003**: Crew membership state is not execution state. Read native thread
  runtime through the public frontend SDK (`useSdk().threads`), including hidden
  and archived members, with scoped batched reads. Distinguish running, queued,
  waiting for input, idle, error, archived, starting and ended where supported.
  Failed or missing runtime observations must not become idle. Avoid assigning a
  reviewer a task based only on old reviews or a global queue. Claimed worker
  tasks are current; completion alone does not prove awaiting review or shipped.
- **FR-004**: Opening any member uses existing split-pane navigation, including
  hidden members. The overview fits both narrow and wide panels, with long task
  descriptions and many members handled accessibly and without swallowing the
  activity feed. Clearly separate brief/task details from current member state.
- **FR-005**: Support the existing live getRun/getActivity response shape without
  a new engine RPC, storage migration, thread messages or execution mutations.
  Optional newer fields are enhancements only. No shared engine reload during
  implementation or verification; unrelated live crews must keep running.
- **FR-006**: Add meaningful identity/runtime/status and component regressions,
  including multiple workers, replacements, custom roles, stale/error reads,
  retired members, hidden access and finished versus awaiting-review work.

## Implementation process and boundaries

Use Spec Kit artifacts under this directory. Exactly three serial crew tasks:
1. Design documents and independent review, with no production changes.
2. Shared display model/components plus focused tests, after design SHIP.
3. App integration, docs, regression coverage and full gates.

Preserve all inherited 015/017/018/019/021 changes. Work only in
`/private/tmp/bbplugin-continuation`; no commits, branch changes, package installs,
dependency rebuilds, shared engine reloads, production actions or other worktrees.
Reserve paths before edits and release after. The operator owns `.operator/`,
live deployment, and this spec; the crew owns the remaining 022 artifacts and
implementation. Use one worker. Do not start any additional crews or threads.

Run Node 24 using `PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH`.
Current baseline is 321 tests. Required gates: full tests, lint, root build,
plugin TypeScript check and in-memory app/server bundle checks. The operator
handles actual plugin builds and live panel verification. Keep the runtime read
adapter separate and independently testable, using installed SDK declarations as
the contract. Do not import private BB code. Record concrete validation evidence.
