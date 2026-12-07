---
type: fix
scope: go
---

Extract `internal/cmd/northtalk` into its own Go workspace module so `northtalk.org/go` no longer depends on `northtalk.org/go/sqlite` or `golang.org/x/text`.
