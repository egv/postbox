# Research decisions

## Authority and targeting

**Decision:** Reuse the shared live/historical `RunSource` and membership refresh before mutations. Never infer membership from a title or target initiating conversations. **Rationale:** the existing source and mutation boundary preserve historical coverage and avoid stale membership. **Alternative:** sidebar title matching is unsafe and misses custom roles.

## Policy and state

**Decision:** An optional desired visibility on the shared organizer; main plugin and independent host default `hideCrewThreads` to true, mapping false to visible. **Rationale:** one policy works for old engine events and new launches while callers that omit the option retain old behavior. **Alternative:** per-thread manual overrides or metadata/pending schema changes conflict with global enforcement and add unnecessary state.

## Mutation and errors

**Decision:** Read the native value, refresh authority only for an actual mutation, patch visibility alone, and verify the SDK response. Count successful effects and expose failures for retry. **Rationale:** protects unrelated fields and avoids expensive per-member live inventory scans on no-op passes. **Alternative:** blind writes or assuming SDK success misreport effects.

## Spawn and recovery

**Decision:** `BbCliSpawner` always passes `--visibility hidden`; existing bounded early-event wake and linkage reconciliation apply the preference after authoritative membership exists. **Rationale:** creation covers every role and the old engine need not restart. **Alternative:** wait for linkage alone leaves new threads briefly visible.

## Safety and verification

**Decision:** Keep preview read-only and cleanup's hidden-inclusive direct/list/cascade checks. Use isolated fixtures and actual assertion failures before implementation; never exercise live BB state. **Alternative:** live smoke tests or title-based cleanup violate scope and safety.
