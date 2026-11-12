# Organization contract, version 1

## Historical catalog and coverage correction

The reusable source accepts only a version 1 catalog with source database path, SHA-256 and capture timestamp, and terminal `RunDetail` records. Run IDs, member IDs and non-null thread IDs must each be unique across the catalog. Invalid or ambiguous input is rejected as a whole. An explicitly selected file missing with ENOENT is normal; malformed or unreadable existing files fail visibly. No database is opened or scanned.

The combined `RunSource` reads live data and propagates live failures. Live run IDs win; historical members colliding with live member or thread IDs are excluded. Coverage is a separate bounded read-only result: its scope is visible, unarchived Postbox-looking native threads, including unknown candidates; it reports full counts and bounded unmatched IDs/titles. Prefixes select audit candidates only and never establish membership. Existing `OrganizationResultV1` remains unchanged.

This is the plugin RPC and reusable controller contract. It is defined before implementation; Zod schemas and TypeScript types must enforce these shapes. It does not add an agent-visible HTTP or MCP operation. Unknown object keys are rejected at the RPC boundary. All strings are UTF-8 JSON strings; lengths below are JavaScript string lengths. IDs are nonempty strings of at most 256 characters. No result includes raw prompts or credentials.

## Plugin RPC

Both methods take JSON `null` (the entire backlog; no hidden confirmation) and return `OrganizationResponse`:

| RPC | Input | Effect |
|---|---|---|
| `previewFinishedCrewThreads` | `null` | Read-only preview, including no metadata writes. |
| `cleanupFinishedCrewThreads` | `null` | Refresh each candidate and apply safe archives. |

```ts
type OrganizationResponse =
  | { ok: true; data: OrganizationResultV1 }
  | { ok: false; error: { code: 'unreachable' | 'unauthorized' | 'engineError'; message: string; status?: number } };

type OrganizationEntryV1 = {
  runId: string; memberId: string; threadId: string;
  outcome: 'eligible' | 'updated' | 'archived' | 'skipped' | 'error';
  reason: string; // 1–200 characters, readable, no raw prompts
};
type OrganizationResultV1 = {
  version: 1;
  examined: number; eligible: number; updated: number; archived: number;
  skipped: number; errors: number; // nonnegative safe integers, full totals
  entries: OrganizationEntryV1[]; // at most 100 entries
  omitted: number; // nonnegative count of entries omitted from the full result
};
```

Error messages are 1–200 characters and sanitized. `eligible` is a preview/candidate count, not an assertion of archive success. `updated` and `archived` count actual successful effects; skipped and errors count actual outcomes. An operation can return `ok: true` with per-thread errors; `ok: false` is for inability to perform the operation as a whole. Preview has zero updated/archived, and apply may differ from preview because it re-reads. Overflow in entries increments `omitted` without changing totals. An already archived thread causes no duplicate archive effect. Test null input, rejection of invalid inputs, both envelopes, bounded output, preview purity, partial errors and successful effect semantics before implementation.

## Reusable controller

```ts
type RunSource = {
  listRuns(): Promise<RunSummary[]>;
  getRun(runId: string): Promise<RunDetail>;
};
type OrganizerDependencies = {
  runs: RunSource;
  sdk: PluginBbSdk;
  // Subscribe to relevant native lifecycle/activity events; returns unsubscribe.
  subscribeNative(wake: () => void): () => void;
  // Engine activity or commit wakes recovery after task changes/early events.
  subscribeEngine(wake: () => void): () => void;
  logError(message: string): void;
};
type OrganizerController = {
  reconcile(): Promise<OrganizationResultV1>;
  previewCleanup(): Promise<OrganizationResultV1>;
  cleanup(): Promise<OrganizationResultV1>;
  dispose(): Promise<void>;
};
function registerCrewThreadOrganizer(deps: OrganizerDependencies): OrganizerController;
```

`RunSummary` and `RunDetail` are the existing authoritative engine view types in `bb-plugin-postbox/server.ts`; implementations may extract these shared types to avoid circular imports. `PluginBbSdk` is the SDK's plugin-bound type. A host supplies `listRuns` and `getRun` using the embedded engine or existing Postbox RPCs through public `sdk.plugins.callRpc`; no separate policy or deployment wrapper is built here. Registration subscribes and schedules startup reconciliation; it returns synchronously, serializes/coalesces work, isolates errors from orchestration, and unsubscribes on disposal. Explicit calls share the same policy and report failures. No polling BB state to infer lifecycle.

## State and safety

Only current authoritative run member thread IDs may be modified. The versioned metadata namespace is explicitly `pluginId: 'postbox'`, validated against both run and member. Initial legacy adoption is allowed for either role only when the **entire** title equals the actual historical spawn format `postbox ${role} ${runId}` for that authoritative member and run; similar prefixes alone confer no identity. Preserve other titles, including manually renamed coordinators such as `Kris · Runtime migration` and `Cobranza · Runtime migration`, and preserve existing non-null parents during legacy adoption. After adoption, a field may be updated only if it still equals the last successfully managed value. Persist a per-field pending intent containing observed old value and desired new value before native mutation. If the native mutation succeeds but final metadata write fails, retry recognizes the desired value as managed and finalizes it; if the current value differs from both intent values, preserve it as a manual edit. A failed intent write must prevent that field mutation. Clear the intent after successful finalization. Never mark a failed mutation successful or count an attempted call as an effect. Native parent/title updates disable normal parent notifications without changing execution settings.

Cleanup considers only settled idle/error members of done/stopped runs. Re-read run, thread, queues, pending interactions, background operations, environment and complete descendant/cascade safety immediately before mutation. Inspect hidden descendants as well as native cascade preview. Refuse foreign, active, pinned or otherwise unsafe descendants; retain a coordinator with any skipped child. Managed worktree output and unknown environment safety cause a skip. Respect SDK response success semantics and report partial failures for retry. Never unarchive, unpin, delete history or delete run records.


## External engine refresh constraints

The embedded engine supplies post-activity notifications. External engines have no equivalent subscription in this slice. Startup reconciliation, manual preview/cleanup, native events and mutations through Postbox plugin tools or panel refresh the organizer. A bounded series of delayed reconciliations after `thread.created` also catches linkage that follows an early native event. Direct external-engine changes outside that window require a later relevant event or plugin restart for organization; manual cleanup still applies the current archive policy. There is no periodic BB-state polling. The reusable early-event scheduler can be used by another host of the same controller and is disposed with it.

## Coverage audit RPC

`auditCrewThreadCoverage` accepts JSON `null` and returns the same error envelope or `data: {version: 1, scope: 'visible unarchived Postbox-looking threads', candidates, matched, unmatched, entries, omitted}`. Counts are nonnegative safe integers; at most 100 entries contain a nonempty `id` and a title of at most 200 characters. The input inventory is the paginated visible, unarchived native thread list across the host; the scope includes unknown candidates and does not confer mutation authority. Preview and cleanup retain the existing version 1 result shape.

## Integrated lifecycle amendment (024)

The controller additionally accepts optional `automatic` (default true), with
`setAutomatic` / atomic `setPreferences` for the current enabled/visibility pair.
Disabling invalidates old queued automatic epochs; enabling schedules fresh work.
Explicit preview/cleanup remain available. `dispose` marks the controller closed
synchronously, rejects queued/new explicit work and returns the same drain promise
for concurrent calls. Begun work settles before resolution, even on failure.
The main awaits this drain before engine closure. Its settings listener precedes
all initialization awaits; buffered full snapshots win over an older read. See
024's independently accepted lifecycle contract for the handoff limits.
