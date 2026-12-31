---
type: fix
scope: go
---

Refresh the embedded Zig reactor so Go Hosts receive the Zig Core chunk parity fixes: exact `wrong kind` payloads (`expected`, `got`, and `value`), mismatched-kind rejection in `delete`/`exists`, byte-range end bounds checks, overflow-safe integer-range existence checks, and `test-chunk` `scanned` Fuel charging.
