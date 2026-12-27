---
type: fix
scope: ts
---

Abandon a Join's members before any `finally` block runs when a `catch` outside the Join takes an error from its body, so a reply that arrives while the block runs is late (#2659). The Trace also records abandoned members straight after the `raise` when a Timeout Block's deadline had already passed at the closing `end`, and after the `fault` when a member's failure exhausts the Run's Fuel.
