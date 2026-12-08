---
type: feat
scope: go
breaking: true
---
Refresh the embedded Zig Core reactor: unary minus now binds looser than exponentiation (`-2 ^ 2 = -4`, #2447), `wrong mode` is reported alongside other call diagnostics with every Library call diagnostic surfaced at its `use` line (#2395), and `request_pump.Reader.skip` bounds cumulative pending counts (#2430).
