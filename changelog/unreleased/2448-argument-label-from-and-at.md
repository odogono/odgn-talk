---
type: feat
scope: spec
breaking: true
---

Reserve `from` as an Argument Label across Handlers, Operations and `wait` events, move `wait`/`when` event senders to prefix `wait from <sender> for <event>` and `when from <sender>: <event>`, and make `at` always yield to Argument Labels directly in Command Call and Operation call arguments (ADR 0190).
