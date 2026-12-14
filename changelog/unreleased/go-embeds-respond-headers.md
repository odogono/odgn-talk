---
type: fix
scope: go
---

Refresh the embedded Zig Core, so a Go Host's `http.respond` refuses a header name that isn't an HTTP token, a header value with a control character or padding, and the framing headers the Host writes, with `invalid response` (#2428).
