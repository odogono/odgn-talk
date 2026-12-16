---
type: fix
scope: zig
---

Let a Segment finish committing or rolling back when a Host callback holds its own Target, so later messages wait without interrupting the active Run.
