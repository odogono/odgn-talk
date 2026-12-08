---
type: feat
scope: spec
breaking: true
---
Make unary minus bind looser than exponentiation so `-2 ^ 2` evaluates to `-4` while negative exponents such as `2 ^ -3` remain valid (#2447).
