---
type: feat
scope: ts
breaking: true
---

The TS Core parses `ask … for`, reports `wrong ask word` when a call writes the word its Operation doesn't declare, accepts `ask: "for"` in `defineCapability`, declares it on the Standard Capabilities' noun Operations, and writes save format 3, which still reads versions 1 and 2 (ADR 0185).
