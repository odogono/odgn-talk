---
type: feat
scope: spec
---
A fire-and-forget Operation may now be declared Segment-bound, and the standard `timer` factory takes an optional Segment Coordinator, so a timer scheduled in a Segment that rolls back is discarded with it whichever call came first (#2556).
