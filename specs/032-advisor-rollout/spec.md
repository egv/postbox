# 032 Narrow Advisor rollout · R6

**Status** Frozen proposal for independent OpenAI G1. Implementation and rollout are gated.

The user asked “ok, please push that to github, update installed plugins here and on hetzner” after directing ordinary Advisor/Council execution. PR 18 already publishes FINAL031. This release integrates that exact base with the controls captured from the installed Postbox and the compatibility changes needed for the upgrade. One Postbox server on Hetzner serves both the Hetzner environment and the Mac client.

## Release requirements

| ID | Required behavior |
| --- | --- |
| R1 | Preserve the three installed settings and latest effective member cap, not a historical snapshot. Apply the latest setting before startup work or admission. Live reductions retain occupancy. A genuine increase or release of occupied slots can revisit proven capacity deferrals; an equal setting change cannot. |
| R2 | Restore the embedded-only administrative CLI commands for one worker decision or exhausted review. Verify the exact configured target, current BB thread/project and authoritative crew state. Consume once in a transaction with a durable activity and guarded continuation. |
| R3 | Restore the installed active-only crew list, with a history toggle for paused and finished groups and visible unknown states. Preserve global roles, per-run pins and the 031 panel's preserving project-config save. |
| R4 | Assign automatic and manual thread organization to the existing companion `postbox-organizer` for this package. Keep Postbox organizer reads and saved preferences. Disable its organizer writes under every preference value. |
| R5 | Own engine startup, timers, teardown and the ordinary runtime from the committed BB background service. Bind bridges to its live epoch and preserve 031 pending-call, controller-lease, replay and ambiguity rules. Keep ordinary dispatch closed through the existing blank `consultationHostId` until root verifies and binds Hetzner after installation. |
| R6 | Report bounded, nonce-bound loaded server and engine identity through a read-only BB RPC. Release version is `0.2.0` for the project and plugin. Qualify and pin the actual Linux package, dependencies and worker SQLite ABI. |
| R7 | In the existing CLI spawner use `.` for the role brief's working-context placeholder when BB actually launches in a managed worktree. Preserve the canonical source repo as working context and use its canonical absolute path for shared-mode briefs. Qualify the worktree CWD with private evidence. |

The 031 Advisor/Council semantics, ordinary BB capabilities and workspace permissions, and PR14 native crew Start and 029 proof behavior are inherited. Ordinary execution has no per-agent OS isolation or authenticated answer provenance. Same-engine-host preparation still requires the same project, active/ready environment, and canonical repository on the engine filesystem. A Mac client can select the Hetzner environment. A Mac-only workspace is unsupported by this cut.

This proposal supersedes root’s proposed 030+031+032 bundle. Accepted 030 and 031 specifications retain their own scope. The broader R1–R5 proposal in `/private/tmp/postbox-release-032` is deferred, unaccepted and unimplemented. The separate 030 pin `8a9f41294ae15a6f91e05c0b119464b88f5d7852` remains on PR 17 with G8 open and outside runtime adoption. Exclusions include 030 imports or lineage changes, fresh domains, enrollment, Unix administration controls, a new SDK crew spawner or metadata Start veto, 027/026/025 imports, and generalized autorecovery.

[Contracts](contracts.md) define implementation behavior. [Acceptance](acceptance-matrix.md) specifies evidence. [Runbook](runbook.md) and [authority](authority.md) govern root qualification and release. The [manifest](manifest.json) binds this proposal to its exact inputs.
