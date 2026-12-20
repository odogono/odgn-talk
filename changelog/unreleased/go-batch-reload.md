---
type: feat
scope: go
breaking: true
---

Go 0.14.0 embeds reactor 0.44.0 for Batch Reload and changes `Stop`, `CancelRun`, `RewindRun` and `Revoke` to return an error, including `ReloadBusy` while a reload is prepared.
