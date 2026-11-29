---
key: verification-commands
mode: replace
---

- Run `npm run typecheck` and `npm run lint` from the repository root.
- During development, run the affected Vitest files with `npx vitest run <files> --maxWorkers=4 --minWorkers=1`. Use `npm test -- --maxWorkers=4 --minWorkers=1` for the broader suite.
- For changes to `bb-plugin-postbox/`, also run `npx tsc --noEmit` from that package.
