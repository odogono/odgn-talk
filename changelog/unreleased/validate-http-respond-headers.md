---
type: fix
scope: spec
---

`http.respond` now refuses a header name that isn't an HTTP token, a header value with a control character or padding, and the framing headers the Host writes (`content-length`, `transfer-encoding`, `connection`, `keep-alive`, `trailer`, `upgrade`) with `invalid response`, and the native Runner never writes such a header to the socket.
