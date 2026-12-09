---
type: feat
scope: spec
---

Add an optional `arity` parameter to `offerAvailable(textName, arity = nothing)` and a new `availableOffers()` Built-in returning active Recovery Offers in the current recovery's bounded failure chain as `[{name, arity}]` maps, across the Spec and both Cores (ADR 0195).
