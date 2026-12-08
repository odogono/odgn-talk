---
type: feat
scope: go
breaking: true
---

Refresh the embedded Zig reactor for ADR 0190: `from` is now a Reserved Word and an Argument Label, `wait`/`when` event senders move to prefix `wait from <sender> for <event>` and `when from <sender>: <event>`, and `at` directly in Command Call and Operation call arguments always yields to Argument Labels.
