---
type: fix
scope: go
---

Refresh the embedded Zig reactor so a named Shape reads the Shapes it names from their Constants, and a Script whose Shapes repeatedly name earlier ones loads in linear time (ADR 0203, #2216).
