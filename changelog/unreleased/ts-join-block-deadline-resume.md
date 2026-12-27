---
type: fix
scope: ts
---

Preserve earlier answers and deferred `abandon` records when restoring a Join after a Timeout Block fires, including stale member Waits from older Zig saves (#2673).
