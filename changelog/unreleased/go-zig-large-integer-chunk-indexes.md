---
type: fix
scope: go
---

Refresh the embedded Zig reactor so Go Hosts receive the Zig Core `i128` chunk index and integer Range parity fixes (`#2684`), past-end text range `out of range` checks, and saturating Fuel cost evaluation on huge Range spans.
