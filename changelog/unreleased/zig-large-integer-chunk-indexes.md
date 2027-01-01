---
type: fix
scope: zig
---

Widen Zig Core chunk indexes, byte replacement integer checks, and integer Range endpoints from `i64` to `i128` so valid NorthTalk integers beyond `i64` complete out-of-bounds or raise `out of range` like the TypeScript Core instead of raising `wrong kind` `"integer"`.
