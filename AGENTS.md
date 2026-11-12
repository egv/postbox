# GitHub cross-host crew development — isolated checkout

Work only in /private/tmp/postbox-github-crews-026. This independent clone is
based on reviewed PR9 176c440706f7addf56ac006cb841b4364c1b01cc. The active
installation and all other checkouts are protected. Do not edit/build/install
from /Users/egv/dev/bbplugin, /private/tmp/postbox-integration-024,
/private/tmp/postbox-storage-025, /private/tmp/bbplugin-continuation, any FleetOS
checkout or /Users/egv/.bb plugins/settings/catalogs/databases. No runtime
install/reload/restart/pause, live SQLite read/copy/migration or real-host cleanup.
Use the installed crew tools to coordinate this authorized development run;
that is not authorization to deploy the new implementation.

Only OpenAI development/review agents: provider codex, roles configured in
.postbox/crew.yaml. Do not create unconfigured/provider-fallback roles or launch
an extra crew. All members work in this same private checkout; reserve canonical
ABSOLUTE paths before edits/build windows, release promptly. Do not reserve
relative dist/node_modules keys or alter the separate issue7 semantics.

Follow .specify/memory/constitution.md and the repository SpecKit skills. Create
specs/026-github-crosshost-crews/{spec,plan,tasks}.md with contracts/data model,
research, acceptance matrix and documented governance. Independently accepted
specification/plan MUST precede production implementation. Treat the design as a
reviewed task and gate every implementation child on its accepted SHIP review,
not mere worker completion. Record exact reviewed design hashes; changes to the
contract need corresponding independent design review. Do not rewrite existing
constitution or silently claim its real-agent gate passed with fakes. Target
real-agent/provider/GitHub acceptance is separately authorized; document that
release gate while using fake providers/disposable data for development.

TDD: meaningful causal failing contract/integration tests before implementation;
retain RED and GREEN logs outside disposable caches. Reviewer accepts only with
actual evidence and current-attempt reviews. No simulated SHIP, fixture-only
acceptance claim or code ahead of design. Preserve task/attempt/review identity,
previous accepted work and source. Missing dependencies must be surfaced as graph
changes via supported tools; do not fabricate tasks or raw-edit live engine DBs.

Use Node24: /Users/egv/.nvm/versions/node/v24.1.0/bin. Dependencies/build outputs
are private to this clone. No npm install/update or changes to shared dependency
paths without a concrete need; no .env/credentials copied. Tests use private tmp
fixtures/fake GitHub and two simulated hosts, never real project issues, webhook
registrations, connected machines or target provider calls. Keep test tmp roots
outside repositories and BB thread-storage so protected-root rules are meaningful.
If Go becomes relevant leave GOCACHE unset; never create persistent per-task,
per-review, per-worktree or per-run Go caches.

Complete applicable full gates sequentially after integration: npm test,
npm run lint, npm run build, plugin TypeScript, private engine/plugin build and
actual packaged SDK host tests. Use fake target execution providers. Do not start
servers against live data. Keep logs bounded and evidence in the origin artifact
directory /Users/egv/.bb/thread-storage/thr_akc86pichj/github-crews-026-20261113.
No commits/push/merge/real GitHub issue writes by members; root prepares final
reviewable commit/draft PR after exact-source independent review.
