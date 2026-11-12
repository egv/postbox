# Bounded task-detail mode within the lower panel

Status: awaiting independent design acceptance.

Actual mobile browser check found the inherited inline task/brief block stacks
below the conversation as a shrink-zero panel. Opening it moves the composer to
y=923..959 in an 844px viewport and collapses the activity height to zero. This
is an observed integration usability blocker, not a proposed unrelated feature.

Keep the member overview, run controls, coordination heading/waits and composer
visible. Inside the bounded lower flex area, use the existing Show/Hide run
details control to select the content below coordination: conversation OR the
task/brief/recovery details. Give the selected content the remaining min-height-
zero flex space and its own scroll, rather than stacking both panels. Keep both
content trees mounted but hidden/inert through display:none when inactive so
form and expansion state survives mode switches. New activity scrolls only the
conversation's own element when visible; selecting it again updates that local
scroll. Both modes retain the same parent polls and selected-run key.

No new dialog, approval, engine operation or preference is introduced. Existing
control semantics still open/close task details, with the conversation available
again on close. Recovery form errors/drafts remain intact while switching modes.
Browser gates must exercise both modes at both sizes, composer/coordination
visibility through clipping ancestors, scroll reachability of tasks/brief/recovery,
hidden controls absent from keyboard focus and retained draft on close/reopen.
The standalone CoordinationPanel contract is unchanged. Also correct Request
change focus to its first text field, Reason for change, rather than references.
