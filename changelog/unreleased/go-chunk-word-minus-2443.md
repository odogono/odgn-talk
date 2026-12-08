---
type: feat
scope: go
breaking: true
---

Refresh the embedded Zig reactor so a `-` after a chunk word starts an index only when written as a minus sign: `line - 1` and `element - 1` subtract, `line -1 of report` is still a chunk (ADR 0188, #2443).
