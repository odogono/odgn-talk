---
type: feat
scope: spec
breaking: true
---

Specify map membership with `is in`, map iteration with `repeat for each` yielding `{key, value}` entries, and `repeat … counting i` pass counters (ADR 0198). Adding `counting` to the FOLLOW set means unparenthesized chunk indices named `counting` (`item counting of xs`) now require parentheses (`item (counting) of xs`).
