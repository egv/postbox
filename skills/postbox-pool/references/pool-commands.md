# Local runner commands

## Join and check in

```sh
postbox join "$coordinator_url" --invite "$invite_code" # optional: --capabilities macos,xcode
postbox up
postbox status
```

Complete GitHub Device Login with the intended account and check the repo scope, eligible roles, provider, and slot count shown by the join wizard. `postbox up` starts the runner. Use `postbox status` from another terminal to verify the runner is online and accepting work. Assignments use the runner's isolated worktrees.

## Pause, drain, and resume

Use `postbox pause --help` to check the installed client's pause and drain options. Pause admission of new assignments when taking a break. For a graceful stop, choose the documented drain option if available, then use `postbox status` to verify that busy slots reach zero before stopping the runner. If the client only exposes admission pause, pause new claims and wait for the active slots to finish. Use the client's documented resume path and confirm eligibility with `postbox status`.

## Quota and memory waits

- `quota_hibernating` or `paused_limit`. The affected provider has reached a usage limit. Check `resetsAt` and whether a manual pause is active. Quota hibernation releases affected work without spending a task retry and the slots become eligible after the reset when admission is enabled. Other eligible providers and hosts can continue.
- `memory_pressure` or `memory_throttled`. Available host memory is below the admission threshold. Existing work can finish while additional slots wait. Compare available memory with `minFreeMemoryMb`, reduce local workload if needed, and verify capacity with `postbox status` once memory recovers.
