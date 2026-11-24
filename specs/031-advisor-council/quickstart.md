# Preparation only

Configure separate profiles under `consultations.advisors`, e.g. a chosen explicit provider/model/reasoningLevel. Use the native `postbox_consultation_prepare` tool or POST `/v1/consultations/prepare` as an authenticated actor, supplying a key, confined repoPath, mode, question, scope, options, ruleOuts, exact source refs and optional skills. Get a durable preparation ID and identical blind problem packet. Consultations can be prepared before a crew exists or by its planner/coordinator; no crew start or pause is needed.

The pinned production host reports availability and lineage unknown. Profiles are desired seats, not actual participants. `postbox_consultation_start` returns501 CONSULTATION_UNSUPPORTED because SDK0.6.132 cannot enforce analysis-only execution. Do not work around this by launching a regular BB thread with a read-only prompt. Cancelling the preparation preserves the packet and changes no thread or crew state.

Pure protocol helpers validate analysis you supply and bound the supervisor's redacted challenge/synthesis. They do not run providers or verify analysis claims. ownerDecisions are output for the calling supervisor; no030 tracked question is created.
