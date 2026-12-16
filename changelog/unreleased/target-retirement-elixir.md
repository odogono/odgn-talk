---
type: feat
scope: elixir
---

Hosts can retire a Target with `retire_target`, given a reactor that supports `target-retirement-v1`: later sends to it fail with `target retired`, while surviving Runs read its properties as Nothing.
