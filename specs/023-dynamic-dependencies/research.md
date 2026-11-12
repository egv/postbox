# Research and decisions

## Reproduction

FleetOS graph snapshot contains #2689 dependent on #2687/#2730, no #2818. `dependency-suggestion.json` asks for #2818 as separately reviewed design, later implementation children and retention of ten already accepted slices. Status snapshot reports 10 shipped, 1 needs-human and 9 blocked; activity lost the worker's reason. The [worker evidence](https://github.com/egv/fleetos/issues/2689#issuecomment-6803125630) records 5 failures/1 pass in the intended six-scenario RED and explains why the accepted plain-only contour cannot support production knowledge behavior. [#2818](https://github.com/egv/fleetos/issues/2818) is design-first; [#2656](https://github.com/egv/fleetos/issues/2656) is whole acceptance. Issue existence is not acceptance. Runbook describes explicit dependency and accepted external #2688, not automatic discovery. Snapshots are historical evidence, not a claim of current FleetOS state.

## Decisions

- **Additive same-run patch**: preserves accepted slices and IDs; reject bulk graph replacement and automatic GitHub issue discovery. A suggestion is not an authority grant.
- **One transaction/revision domain**: current SQLite claim has a transaction, but review and readiness are separate writes and graph changes do not exist. A read-check-write service sequence cannot protect against concurrent claims/reviews. Use immediate transactional CAS for all eligibility transitions, with MemoryStore rollback parity. Reject stale snapshots and reread after async spawn.
- **Current-attempt acceptance**: current taskgraph helper tests `completed`, while service checks reviews and `maybeCompleteRun`/list counts can count awaiting review as shipped. Centralize acceptance and prevent duplicate current-attempt verdicts. Completion alone is insufficient.
- **Reuse 018 concepts selectively**: unpublished 018 supplies explicit recovery, fresh attempt, preserved reviews and claim feedback; it is not on main. Implement only recovery needed for blocker/patch lifecycle; do not copy its broad retry/description-edit operation, unrelated 015/019/021/022, or 017 reservation uniqueness. 022 distinguishes completion from awaiting review and is a display reference only.
- **Handoff**: use a same-run bounded verification task with explicit source/evidence and independent review; foreign task injection, unverified links and automatic acceptance were rejected.
- **Planner liveness**: wake live planner; safely spawn a replacement for retired planner using existing roster model and deduplicate concurrent requests. No new agent pool or identity system.
- **Scope and authorization**: current local header/operator and tenant actor semantics remain authoritative. A planner can make only demonstrably in-scope additive changes; unknown scope needs an owner decision.
