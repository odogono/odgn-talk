---
type: feat
scope: go
breaking: true
---

The Go embedding gains `Operation.Ask` and `OperationCheck.Ask`, which `DefineCapability` and `CompileLibrary` pass to the Core as `ask: "for"`; its Standard Capabilities' noun Operations (`clock.now`, `calendar.today`, `store.keys`, `peer.caller` and others) declare it, so Scripts write `ask clock for now`, and the embedded reactor reads save format 3 (ADR 0185).
