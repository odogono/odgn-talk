---
type: fix
scope: zig
---

Stop a `wait for all` from abandoning a member that already failed before the Join's closing `end`. When an early failure ends the Join, its pending members are now abandoned at once, so an answer that arrives before the Run resumes is late (#2657). Cancelling or stopping a Run after its Join has settled, but before it resumes, now reports the members the Join abandoned.
