---
type: feat
scope: spec
breaking: true
---
Activate language 1.0-rc.6 for the syntax changes since rc.5, keeping provisional Cost Model 0 (#2548). Code identities and Group Fingerprints change, so recompile Libraries and regenerate pinned identities; Text Pattern groups, chunk-index minus spacing, unary minus with `^`, `from` and `at` in call arguments, `counting` chunk indices and trailing `use … as` aliases must be rewritten as chapter 0 describes, and a 1.0-rc.5 save is a mismatch.
