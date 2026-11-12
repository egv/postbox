# Data model: 018

- **Task:** stable ID, existing dependencies, description, attempt, state and claim. Recovery increments attempt exactly once, clears claim and chooses `ready` iff all prerequisites are shipped in their current attempts, else `blocked`. Required guidance is appended to the worker-visible context; a supplied description replaces the old one only when nonempty after trimming. Existing reviews remain associated with their original attempt.
- **Recovery activity:** durable run/task reference, operator identity, guidance and optional description revision. Record alongside state change atomically. Old attempts cannot satisfy current-attempt SHIP checks.
- **Run:** only paused/executing runs eligible. Recovery does not change paused state; executing runs schedule work. Resume ensures worker/reviewer replacements under existing caps. Recompute counts from task states, including `needsHuman`.
- **Invalid request:** cross-tenant/run, terminal or other task states, whitespace-only guidance, or supplied blank description fails with no mutation.
