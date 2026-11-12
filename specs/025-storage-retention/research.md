# Research and capability finding

Manual historical evidence supplied by supervisor: 71 confirmed private Go caches
cleared with explicit operator-native per-path GOCACHE commands. Logical totals
702.799922943GiB -> 0.000541687GiB; available filesystem bytes increased
226640203776 (~211.08GiB). Source/evidence hashes and histories were preserved.
This is a historical receipt, not a general ownership/fencing protocol.

Read-only assessments from existing OpenAI thread thr_q3hdccybmk are retained in
thread storage. The public SDK0.6.132 has lifecycle announcements, a dispatch hook,
thread/queue/background/terminal observations and process identity snapshots. It
has no resource-scoped native admission fence, no guaranteed all-descendant writer
containment or open-descriptor settlement receipt. A hook cannot fence work already
running. PID alone/TTL/lsof/idle status is not proof. A Python dirfd/root flock only
protects cooperating allocation calls, not native users of exposed GOCACHE paths.

A real command broker would need the contract in host-capability.md before real
Go cleanup becomes supported. This feature implements no core SDK change and no
setting that can assert this missing authority. A host-local broker prototype with
fakes does not attest to the production host. Current supported scope is new pool
allocation/reuse, explicit metadata/leases/pins, bounded accounting and preview.
