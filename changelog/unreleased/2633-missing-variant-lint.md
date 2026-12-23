---
type: feat
scope: tools
---

Warn when a `match` misses a Variant of a Named Shape. The new `missing-variant` Lint covers a parameter such as `e is an Event`, where `Event` is a union of maps told apart by a literal Tag, and names the Tags no branch handles. The editor can add the missing branches. An `else`, even an empty one, says that ignoring the rest is intended.
