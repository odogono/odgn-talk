---
type: fix
scope: go
---

Go Hosts get the Zig Core's Join fixes: a `wait for all` no longer abandons a member that already failed before its closing `end`, and cancels its pending members as soon as an early failure ends it (#2657). Cancelling or stopping a Run after its Join has settled now reports the members the Join abandoned.
