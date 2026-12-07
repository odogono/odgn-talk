---
type: fix
scope: ts
---

Defer a cancelled Run's cleanup start until its next turn and save pending cancellations under `cancelled`, so saving and restoring a Run cancelled before its cleanup turn no longer fails with `invalid save`.
