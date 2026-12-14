---
type: fix
scope: go
---

Refresh the embedded Zig reactor so a named Shape reads the Shapes it names from their Constants, and a Script whose Shapes repeatedly name earlier ones lowers to a number of instructions linear in its source (ADR 0203, #2216).
