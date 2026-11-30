---
type: feat
scope: go
breaking: true
---
Go Hosts receive Paths as their own kind, `KindPath`, built with `Path(PathKey("a"), PathPos(2))`, read with `AsPath`, checked with `PathShape` and encoded as `{"$path": [...]}` (`EncodeJSON` writes the text form). An error's `path` field, such as a Shape mismatch's or `not encodable`'s, is now a Path, so it prints as `/a/2` rather than `["a", 2]`. The embedded Zig Core runs Path Literals, `at` and Path Patterns, and reads saves of format 1 and 2 (#2368).
