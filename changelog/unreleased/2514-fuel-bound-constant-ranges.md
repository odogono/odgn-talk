---
type: feat
scope: tools
---

Fuel Bounds now count the exact passes of `repeat for each` over a Range with constant integer ends such as `1..10`, instead of assuming the collection cap (#2514).
