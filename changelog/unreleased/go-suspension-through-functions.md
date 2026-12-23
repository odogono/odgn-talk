---
type: fix
scope: go
---

Go Hosts now get `can't suspend here` at every function that reaches a Suspension Point through other functions, and no longer at a Handler's call to such a function (#2650).
