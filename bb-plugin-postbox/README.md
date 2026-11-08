# bb-plugin-postbox

A bb plugin that gives **Postbox** (the agent message bus & crew orchestrator,
feature 001) a native sidebar panel — watch and steer crew runs and browse agent
inboxes, inside bb on desktop, web, and mobile.

Client of the Postbox engine; it changes nothing about the engine and stores
nothing but its settings.

## Layout

- `server.ts` — a credential-holding **proxy** in front of the engine. Holds the
  engine base URL and (multi mode) a secret bearer token, injects the token
  server-side, and exposes typed RPC (`listRuns`, `getRun`, `listActors`,
  `getInbox`, `pauseRun`/`resumeRun`/`cancelRun`/`steerRun`). The token is never
  sent to the client.
- `app.tsx` — the **Postbox** sidebar panel: a crew-run list, a run detail view
  (task graph, members, controls, summary), and a per-actor inbox browser. Polls
  every few seconds; renders explicit loading / empty / error / connection states.
- `skills/postbox/` — operating notes for agents and operators.

## Use

```bash
# 1) run the Postbox engine (feature 001) somewhere reachable
#    e.g. from the engine repo:  AUTH_MODE=local npm start   # 127.0.0.1:7000
bb plugin install .          # register this plugin
bb plugin dev                # rebuild + reload on save
```

Open the **Postbox** entry in the bb sidebar.

## Settings (`bb plugin config postbox`, then reload)

- `engineBaseUrl` — engine base URL (default `http://127.0.0.1:7000`).
- `engineToken` — **secret**, server-only; required only for a multi-user engine
  (`AUTH_MODE=multi`).

## Build

```bash
npm install
bb plugin build       # dist/server.js + dist/app.js + dist/app.css
```
