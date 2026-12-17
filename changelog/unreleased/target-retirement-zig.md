---
type: feat
scope: zig
---

Hosts can retire a Target once rollback is impossible: later sends to it fail with `target retired`, while surviving Runs read its properties as Nothing and its Elements as an empty collection, across Save and Restore (save format 7).
