# 014 — Plan

A small, mechanical feature: `provider` is a third per-role passthrough field
that mirrors the `model` and `reasoningLevel` plumbing exactly. No new subsystem,
no DB change.

## Approach

Thread one optional string from `.postbox/crew.yaml` to a `bb thread spawn
--provider` flag, reusing the 010 patch-merge and the spawner's safe-token
validation. Undefined must reproduce today's behavior (bb's remembered provider)
so existing runs are unaffected.

## Decisions

1. **File-config only, no DB column.** Like `reasoningLevel`, `provider` lives on
   `RolePatch`/`RoleDefinition` and is applied at run start by `mergeCrewConfig`.
   DB-loaded global roles leave it `undefined`. Avoids a migration and matches the
   just-shipped precedent.
2. **`safeToken` for the value.** Provider ids (`codex`, `claude-code`) are safe
   tokens; validate with the existing `safeToken` (no leading `-`, no whitespace)
   so a crew.yaml value can never inject argv.
3. **Argv order `--provider` before `--model`.** Matches the supported invocation
   `bb thread spawn --provider codex --model gpt-6.1-terra`.
4. **Hand-built with a backfilled spec (this), not crew-built.** The change landed
   as an urgent unblock for the fleetos crew; the spec is written to keep the
   record and acceptance criteria. Future features return to spec-first + crew.

## Verification

Unit test (merge carries provider; role without one stays undefined) + the full
engine suite, then re-vendor `vendor/engine.mjs`, rebuild the plugin, reinstall,
and round-trip a `provider` config through the live embedded engine.
