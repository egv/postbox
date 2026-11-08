# Quickstart & Validation: Postbox Sidebar Panel

Runnable scenarios proving the panel works end to end. Contracts:
[engine-reads.openapi.yaml](./contracts/engine-reads.openapi.yaml) and
[plugin-rpc.md](./contracts/plugin-rpc.md); shapes in [data-model.md](./data-model.md).

## Prerequisites

- A running Postbox engine (feature 001) **with the additive read endpoints**:
  ```bash
  POSTBOX_DB=./postbox.db AUTH_MODE=local npm start   # HTTP on 127.0.0.1:7000
  ```
- bb with plugin tooling (`bb plugin new/build/install/dev`).

## Build & install the plugin

```bash
bb plugin new postbox            # scaffolds ./bb-plugin-postbox (server + sidebar app + skill)
cd bb-plugin-postbox
# implement server.ts (RPC proxy) + app.tsx (panel) per plan.md
bb plugin build                  # compiles dist/ (server + app bundles)
bb plugin install .              # register in place
bb plugin dev                    # rebuild + reload on save (live-check loop)
```

Open the **Postbox** entry in the bb sidebar.

## Scenario 1 — Watch crew runs live (US1, SC-001/002/003)

1. Start a crew run against a sample repo (via the engine API/MCP, as in 001).
2. In the Postbox panel, confirm the run appears in the **run list** with its
   state. Open it.
3. Confirm the **detail** view shows the task graph (per-task status), the
   members (role + state), and reviews; tap a member with a thread → its **bb
   thread opens**.
4. As the crew progresses, confirm the view updates **within ~5s** without a
   manual reload (polling).
5. Repeat on the **bb mobile app** — list + detail are usable (SC-003).

## Scenario 2 — Steer a crew (US2, SC-004)

On a running crew's detail view: **Pause** → run shows paused, no new tasks
start; **Resume** → executing; **Cancel** (confirm) → stopped; submit
**guidance** → accepted. A control invalid for the current state is disabled or
rejected with a clear message (FR-008).

## Scenario 3 — Browse inboxes (US3)

Open the inbox view, pick an actor, see its messages (sender, type, preview,
newest-first); open one for the full body; an empty inbox shows an explicit
empty state.

## Scenario 4 — Connection & security (US4, SC-005/007)

- **Default local**: with no settings, the panel reads from `127.0.0.1:7000`
  (SC-007).
- **Custom URL**: set `engineBaseUrl`; panel reads from it.
- **Multi mode**: run the engine with `AUTH_MODE=multi`, provision a credential
  (`node --import tsx src/index.ts provision <tenant> <name>`), set it as the
  plugin's **secret** `engineToken`. Confirm the panel works **and** that the
  token appears in **0** client requests / bundle (inspect network + built
  `app.js`) — SC-005.
- **Unauthorized/unreachable**: wrong token or engine down → the panel shows a
  clear status with retry, never a blank/spinning screen (FR-013, SC-006).

## Engine-additions checks (contract/integration)

- `GET /v1/crew/runs`, `GET /v1/actors`, `GET /v1/actors/{id}/inbox` return the
  shapes in the contract, tenant-scoped, over **HTTP and MCP** (parity).
- The **existing 001 test suite stays green and unmodified** (SC-008):
  ```bash
  npm test
  ```
