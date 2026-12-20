---
type: feat
scope: go
breaking: true
---

Go Hosts can coordinate atomic Script replacement with a Host transaction, recover the outcome by attempt id and preserve queued answers and cancellations with the updated embedded Zig reactor, and `Stop`, `CancelRun`, `RewindRun` and `Revoke` now return errors so callers can handle `ReloadBusy`.
