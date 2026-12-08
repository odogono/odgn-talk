---
type: feat
scope: spec
breaking: true
---

A `-` after a chunk word, `element` or `elements` starts a negative index only when written as a minus sign, with a space before and none after, so `line - 1` and `element - 1` subtract from a variable while `line -1 of report` is still a chunk (#2443).
