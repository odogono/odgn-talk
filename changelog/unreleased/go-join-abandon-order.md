---
type: fix
scope: go
---

Go Hosts get the Zig Core's Join fix: the Trace records the members a Join abandons straight after the `raise` at its closing `end`, even when a Fuel Slice ends there or a Timeout Block's deadline had already passed (#2659).
