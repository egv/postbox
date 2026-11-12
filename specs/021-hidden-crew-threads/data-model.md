# Data model

- **Global preference:** `hideCrewThreads: boolean`, default `true` in main Postbox and temporary host. `true` means desired native visibility `hidden`; `false` means `visible`. Manual per-thread visibility is overwritten on reconciliation.
- **Organizer option:** desired visibility is optional and accepts only `hidden` or `visible`; undefined leaves visibility untouched for existing callers.
- **Authoritative member:** `(runId, memberId, bbThreadId)` from the shared live/historical source. Only linked, unarchived, undeleted members qualify, including every role. Refresh membership at the existing authority boundary before a write.
- **Native thread:** add visibility read and visibility-only update support. The SDK response must equal the requested value. No changes to execution, pin, archive or other metadata follow from visibility policy.
- **Management metadata:** version 1 and its pending title/parent intent remain unchanged. Manual title and parent edits retain existing protection.
- **Result:** bounded entries and omitted count remain; successful changes and failures, including partial success, must be represented accurately. Failures remain retryable on later reconciliation.
