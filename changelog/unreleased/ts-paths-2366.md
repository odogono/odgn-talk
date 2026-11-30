---
type: feat
scope: ts
breaking: true
---
The TS Core runs Paths: Path Literals such as `/reviews/${i}/rating`, `x at p` reads and writes, Path Patterns, and a `path` kind that Hosts build with `path([...])`, read with `asPath()`, and pass as `{"$path": [...]}` or binary item `0x11`. Saves are now format 2, which still reads format 1 saves, and error `path` fields are Paths, so a Host reading one as a list reads `asPath()` (#2366).
