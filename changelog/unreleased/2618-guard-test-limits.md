---
type: fix
scope: spec
---

A `wait for` test now runs within what its waiting Run has left of Fuel per Run and Allocation per Run. A test that can't cover a charge faults the waiting Run at its wait instead of letting it overspend, and saves move to format 9 (#2618).
