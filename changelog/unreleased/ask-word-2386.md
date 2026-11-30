---
type: feat
scope: spec
breaking: true
---

An Operation named for what it gives is asked with `for`, as in `ask clock for now`: an Operation Declaration may declare `ask: "for"`, the Standard Capabilities' noun Operations (`clock.now`, `calendar.today`, `store.keys` and others) now do, and writing the other word is the load error `wrong ask word` (ADR 0185).
