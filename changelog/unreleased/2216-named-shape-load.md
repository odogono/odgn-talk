---
type: fix
scope: spec
---
A named Shape now reads the Shapes it names from their Constants instead of copying their data, so a Script whose Shapes repeatedly name earlier ones loads in linear time rather than exponential time (#2216).
