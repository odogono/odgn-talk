---
type: fix
scope: spec
---

A call that breaks its Operation's mode is still checked for its argument count, labels and argument Shapes, and a `use` line reports every diagnostic an imported Library's call would get, each naming its call site, on both the TS and Zig Cores.
