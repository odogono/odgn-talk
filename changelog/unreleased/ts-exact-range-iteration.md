---
type: fix
scope: ts
---
TypeScript now iterates integer Ranges exactly beyond 2^53 positions, even when the full length exceeds 34 digits.
