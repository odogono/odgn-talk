---
type: perf
scope: spec
---

Adopt `k is in m`, `repeat for each {key, value} in m`, and `repeat … counting i` in `spec/stdlib/map.talk` (ADR 0198), avoiding temporary `the keys of m` list allocations and manual loop counters.
