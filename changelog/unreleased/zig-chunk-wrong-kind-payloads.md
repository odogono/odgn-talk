---
type: fix
scope: zig
---

Align Zig Core chunk error payloads and validation with the TypeScript Core: report the exact offending operand (`index`, `part`, or `whole`) and expected kind (`list`, `bytes`, or `text`) on `wrong kind`, reject mismatched chunk kinds on `delete` and `exists` (e.g. `delete word 1 of list`), reject byte-range writes past the end as `out of range`, accept integer ranges in `exists` without `i64` length overflow, and charge `test-chunk` `scanned` Fuel.
