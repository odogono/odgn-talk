---
type: feat
scope: spec
breaking: true
---
Unify Text Pattern splicing on `${expr}` and make non-empty `(…)` the sole grouping syntax inside `<…>`, removing nested `<…>` grouping and the `< <` leading-group rule (ADR 0187, #2442).
