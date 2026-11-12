# Research: 018

- **Decision:** retry the same task ID and increment its attempt; retain existing reviews and add durable activity. **Rationale:** preserves audit and successful work. **Alternative:** creating a replacement task loses continuity.
- **Decision:** append required guidance to worker-visible task context and activity, preserving prior guidance. **Rationale:** survives restarts and claim delivery. **Alternative:** transient wake messages can be lost.
- **Decision:** use existing dependency readiness and scheduler on retry/resume, filtering SHIP by current attempt. **Rationale:** stale review history must not unblock work. **Alternative:** deleting reviews violates history.
- **Decision:** keep paused runs paused; resume repairs missing worker and reviewer roster. **Rationale:** respects operator control and supports finished members. **Alternative:** retry implicitly resuming changes lifecycle.
