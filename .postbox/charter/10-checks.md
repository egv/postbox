---
key: verification-commands
mode: replace
---

- Choose the smallest relevant checks for the diff. Explicit required checks remain mandatory; docs-only or targeted checks do not replace them. When checks are runner-managed, follow the runner's instructions about which checks it performs.
- For docs-only diffs, review prose for accuracy, check local links and anchors against repository files, and run `git diff --check` for whitespace. Typecheck, lint, and runtime tests are unnecessary for prose-only changes unless explicitly required.
- For code changes, run targeted tests for the affected package using the installed tooling. From the repository root, run affected Vitest files with `./node_modules/.bin/vitest run <files> --maxWorkers=4 --minWorkers=1`, plus `npm run typecheck` and `npm run lint`. For changes to `bb-plugin-postbox/`, also run `./node_modules/.bin/tsc --noEmit` from that package when its dependencies are available.
- Use sandbox-compatible checks with available prerequisites. Do not install dependencies or require unavailable builds, network access, listeners, or containers. Avoid broad test scripts with build hooks or environment requirements that cannot run here; use focused package tests when appropriate, without claiming they satisfy an explicitly required broader check.
- Report unavailable checks and their blockers honestly; never fabricate pass evidence or mark an unrun check as passed. If an explicit required check cannot run, report failure with the check and blocker in the existing outcome note. Keep the runner's outcome protocol unchanged.
- Before returning, remove only temporary artifacts created during this attempt, including Python bytecode (`__pycache__` directories and `.pyc` files). Preserve pre-existing files and task deliverables; do not use blanket cleanup of the worktree.
