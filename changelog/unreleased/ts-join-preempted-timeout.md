---
type: fix
scope: ts
---

Fire a Join Member's `maxPending` or `MaxWait` deadline in Pump step 3 even while a Fuel Slice holds the Join's body, recording `abandon` immediately at timer expiry and including preempted Join Members in `pumped next=` (#2658).
