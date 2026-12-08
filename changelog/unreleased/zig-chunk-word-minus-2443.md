---
type: feat
scope: zig
breaking: true
---

Apply ADR 0188 in the Zig Core: after a chunk word, `element` or `elements`, a `-` starts an index only with a space before and none after, so `line - 1` subtracts. (#2443)
