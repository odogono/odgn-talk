---
type: fix
scope: spec
---
A save taken while a Host Delivery or Request is still queued now round-trips: saving the restored Group before its next Pump gives the same bytes and State Fingerprint on both Cores (#2582).
