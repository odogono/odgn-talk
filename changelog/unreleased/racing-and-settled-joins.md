---
type: feat
scope: spec
---

Add racing (`wait for first of`) and settled (`wait for each of`) Joins with `{ok: true, value}` / `{ok: false, error}` outcome maps, member Result Targets, and the `no winner` error code across the Spec, TS Core, Zig Core, and tooling, bumping the save format to version 4 while keeping v1–v3 saves readable (ADR 0199).
