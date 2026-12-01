---
type: fix
scope: repo
---

Guard every Elixir Script Group operation against closed groups through one call envelope and admit `decide`, `decide_broadcast`, `set_parent`, `dispose`, `libraries`, `object_by_id`, and pre-defined-Kind `object` calls during paused callbacks.
