---
type: fix
scope: go
---

Go Hosts get the Zig Core's Join timeout fix: a Join Member that times out while the Join's body is preempted records `abandon` immediately at timer expiry across all Join modes, and `pumped next=` includes preempted Join Members (#2658).
