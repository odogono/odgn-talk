---
type: fix
scope: zig
---

Record `abandon` immediately at timer expiry when a Join Member times out while the Join's body is preempted across all Join modes, and include preempted Join Members in `pumped next=` (#2658).
