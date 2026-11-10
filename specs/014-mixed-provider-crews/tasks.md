# 014 — Tasks

All done (hand-built; spec backfilled per the owner's call, then shipped).

- [x] **T1** `src/domain/types.ts` — `provider?: string` on `RoleDefinition` and
  `RolePatch`.
- [x] **T2** `src/services/spawner.ts` — `SpawnRequest.provider`; emit
  `['--provider', safeToken(provider, 'provider')]` before `--model`/`--reasoning-level`.
- [x] **T3** `src/services/project-config.ts` — `validateProvider`, handle
  `obj.provider` in `validatePatch`, carry it in `applyPatch` + `roleFromPatch`.
- [x] **T4** `src/contracts/crew.ts` — `provider` in `RoleDefinitionSchema` +
  `RolePatchSchema`.
- [x] **T5** `src/services/crew.ts` — pass `provider: roleDef.provider` into the
  spawn call.
- [x] **T6** Test — `tests/unit/project-config.test.ts`: merge carries
  provider/model/reasoningLevel; a role with no provider stays undefined.
- [x] **T7** Doc — `postbox-crew` skill: `provider` field + mixed-provider example.
- [x] **T8** Verify — 179 tests + lint + typecheck; re-vendor `vendor/engine.mjs`,
  rebuild + reinstall plugin; `provider` round-trips through the live embedded
  engine (worker codex/gpt-6.1-terra/xhigh, reviewer claude-code/fable, planner
  default).

## Follow-up (not in this feature)

- [ ] Live acceptance: a fleetos crew run actually spawns a codex worker that
  reaches running (the fleetos thread wires up `.postbox/crew.yaml` and verifies).
- [ ] Optional: surface `provider` in the Settings UI (file-config only today).
