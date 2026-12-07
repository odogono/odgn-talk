---
type: fix
scope: zig
---

Bound cumulative pending item counts in `request_pump.Reader.skip` so malformed nested binary frames cannot overflow `usize` on `wasm32-wasi`.
