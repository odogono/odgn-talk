---
type: fix
scope: spec
---
A named Shape now reads the Shapes it names from their Constants instead of copying their data, so a Script whose Shapes repeatedly name earlier ones lowers to a number of instructions linear in its source rather than exponential (#2216).
