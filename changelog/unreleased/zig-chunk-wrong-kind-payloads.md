---
type: fix
scope: zig
---

Report the exact offending operand (`index`, `part`, or `whole`) and expected kind (`list`, `bytes`, or `text`) on Zig Core `wrong kind` chunk errors, matching the TypeScript Core across reads, writes, deletes, and existence checks.
