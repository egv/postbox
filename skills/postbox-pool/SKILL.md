---
name: postbox-pool
description: Join a Postbox contributor pool, start or inspect a local runner, pause or drain slots, and diagnose quota hibernation or host memory pressure.
---

# Manage local Postbox slots

For onboarding, use the coordinator URL and scoped invite from the project operator. Ask which installed provider and how many local slots the contributor wants to share if those choices are missing and the join wizard is unavailable. Keep invite and credential values out of chat and logs.

Use `postbox status` to identify the local runner, configured providers, busy and maximum slots, and the reason for any deferred work. Use [pool commands](references/pool-commands.md) for joining, starting, pausing, and draining. Apply changes only to the local runner the user asked to operate.

If slots are hibernating because of quota, report the affected provider and reset time. If the host is under memory pressure, report the available memory and configured threshold where known. For either condition, share whether current work can continue and when the runner will recheck capacity.
