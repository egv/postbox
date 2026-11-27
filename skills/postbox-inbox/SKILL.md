---
name: postbox-inbox
description: Check what's running, what needs your input, and what has shipped in Postbox. Use to answer needs-author GitHub questions, review pr-ready pull requests, or draft follow-up issues.
---

# Triage the Postbox inbox

Use `GET /v1/crew/now` on the configured coordinator for live status and owner waits. Use `GET /v1/crew/runs` where only the run list is available. Scope results to the user's repository. With GitHub CLI alone, start with `gh issue list --label postbox --repo "$repo"` and use the label queries in [inbox workflows](references/inbox-workflows.md).

- **Needs your input.** Show the live `needs-author` question with its issue link and explain what it blocks. Write the user's answer in chat, confirm the target and exact text, and post it through GitHub. Postbox validates the author and records the ruling before clearing `needs-author` and resuming the dependent work.
- **Ready for review.** For each `pr-ready` issue, read the linked PR and summarize the delivered behavior, verification results, and decisions. Draft a linked follow-up issue when the user identifies an adjustment.
- **In progress.** Report the current stage and next dependency or wait reason. Only list `ownerNeeded: true` items as decisions for the user.

Use [inbox workflows](references/inbox-workflows.md) for safe question selection, the reply command, and PR lookup.
