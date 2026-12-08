---
type: feat
breaking: true
---

Implement ADR 0188 in the TS and Zig Cores and the Go embedded reactor: a `-` after a chunk word, `element` or `elements` starts an index only with a space before and none after, so `line - 1` subtracts (#2443).
