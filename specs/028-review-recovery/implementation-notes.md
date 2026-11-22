# Candidate evidence and operating limits

This candidate is stacked on PR9 `176c440706f7addf56ac006cb841b4364c1b01cc`.
It does not modify that candidate, the installed engine, FleetOS, or the dirty
shared checkout. No live crew was retried or resumed by this work.

The four normative design documents received independent OpenAI design SHIP
after two corrections. OpenAPI/MCP JSON files encode their same additive fields.
P1 delivers exact typed feedback; P2 grants one independently reviewed correction
after coordinator diagnosis. Existing operator retry remains separate. New cap
records are created on new reviews; old parked tasks require operator recovery.

Initial baseline tests demonstrated missing typed feedback/status. The independent
implementation review found five additional seams despite all initial gates
passing: standalone hook ordering, run-wide unknown dispatch, ambiguous CLI
errors, hung worker healing, and legacy cap guards. Their original review and
failing logs are preserved outside this checkout. Corrections distinguish proven
not-started launch from unknown, journal all recovery-related member launches,
pause the whole run on unknown launch, bound maintenance waits, fence closed-store
callbacks and recognize old caps from review history.

UNKNOWN is deliberately fail closed. This candidate neither proves native child
settlement nor automatically clears an unknown dispatch. The operator must inspect
the original launch and arrange a separately authorized safe disposition; generic
resume is not proof of writer exclusion. Accepted work/history stays intact. The
source tests use only synthetic spawners; the actual standalone bootstrap test
sets POSTBOX_SPAWNER=none and uses a disposable SQLite file. SDK packaged tests
use fake hosts and a terminal-only embedded database, not a real host attestation.

Two inherited test files use the already accepted 026 H0 fixture isolation,
retaining assertions while moving generated files outside the checkout and
guarding against embedded startup in fake external-engine tests. Historical
role-brief byte equality is superseded by explicit recovery instructions, while
run/workspace/brief, reservation, independent planning and review duties remain
tested. Existing custom role configuration is not overwritten.

Real-host delivery/SDK ordering and process settlement, constitutional real-agent
MCP send/receive/ack, consistent backup and deployment/adoption remain OPEN.
