---
type: feat
scope: spec
---

Activate Object Element References: `element s of o`, `the last element of o`
and `the number of elements of o` parse, lower to `get-element` and
`count-elements`, and run on the TS Core against an Object Kind's optional
`elements` collection, recorded as `prop` crossings with `count`, `at` or
`find`. A variable named `element` or `elements` before a `-` attached to its
operand, as in `element -1`, starts a reference; `element - 1` subtracts (#1143,
#2443).
