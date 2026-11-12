# Combined panel layout correction

Status: awaiting independent acceptance before implementation.

Browser evidence in integration-024-20261112 combined-wide/mobile.jpg shows the
actual RunDetailView composition, with fixture SDK/RPC and actual built CSS.
Conversation.scrollIntoView currently scrolls the common ancestor containing
CoordinationPanel. The summary's DOM rectangle can lie above the ancestor's
clipping viewport even though it is within the browser viewport; the previous
simple top<innerHeight metric was insufficient. Those captures are RED layout
observations, not successful visual acceptance. Host CSS reset is separately
simulated in the fixture and must not be mistaken for a production styling fix.

Keep member overview outside the lower scroll area. Make that lower area a
min-height-zero flex column with two siblings: coordination and conversation.
Give the conversation its own scroller and scroll only that element on new
activity. It must not scroll ancestors or hide coordination/header/member UI.

CoordinationPanel accepts optional compact (default false, preserving its
standalone contract). The integrated run view passes true. Compact mode always
shows heading/current wait counts, with a Show/Hide coordination details toggle.
Details are initially hidden and bounded to the remaining lower-panel budget
when expanded, leaving useful conversation space. Request change expands the
details. All existing evidence, decisions and request forms remain accessible.
Keep detail components mounted while hidden so typed guidance and idempotency
state survive collapse/expand. No new approval or engine action is introduced.

Tests first: integrated compact toggle, direct default-expanded behavior retained,
request opens details, draft retained after toggling. Browser acceptance must
measure visibility through ALL clipping ancestors (not just screen coordinates),
feed height and no horizontal overflow at 1440x1000 and 390x844; input-loss/retry
identity is exercised using real React with synthetic RPC, including after a
poll advances revision. All native SDK chrome remains a later host acceptance.
