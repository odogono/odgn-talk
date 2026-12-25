---
type: fix
scope: ts
---

Stop a Join from abandoning a member that settled before the Join's closing `end`, while a Fuel Slice held its body: its `AbortSignal` is no longer aborted and the Trace has no `abandon` record for it (#2655).
