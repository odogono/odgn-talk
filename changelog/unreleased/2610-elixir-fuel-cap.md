---
type: feat
scope: elixir
---

`NorthTalk.pump/2`, `NorthTalk.request_pump/5`, `NorthTalk.call_pump/4` and `NorthTalk.start/1` accept `:fuel_cap`, which bounds the Fuel all of a Group's Scripts spend in one Pump, independently of the per-Script `:fuel_slice` (#2610).
