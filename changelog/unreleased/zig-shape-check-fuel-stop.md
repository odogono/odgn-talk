---
type: fix
scope: zig
---
Stop a Zig Core Shape check once its Fuel charge can no longer be covered, so Shape data or values built from shared Constants fault quickly instead of walking every shared copy first; charges and the Trace are unchanged (#2523).
