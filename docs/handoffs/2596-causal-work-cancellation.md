# Causal Work cancellation for [#2596](https://github.com/odogono/odgn-talk/issues/2596)

The [specification](../../spec/embedding/causal-work-cancellation.md) and
[ADR 0210](../adr/0210-cancelling-causal-work-between-pumps.md) landed in
[#2598](https://github.com/odogono/odgn-talk/pull/2598). This implementation
adds the Group worker to TS native and WASM, Zig/C, Go and Elixir. Both
Cores write save format 8 and read versions 1–8. A Host restoring older
saves should handle [unknown Broadcast ancestry](../../spec/embedding/causal-work-cancellation.md#save-and-restore).

## Conformance review

On 2026-12-17 the maintainer approved the first expectations at
[8bcc034c9](https://github.com/odogono/odgn-talk/commit/8bcc034c9b1109be9fba0486e6d5c38c86da1655)
for the [queued and suspended case](../../corpus/cancellation/causal-work/case.trace),
the [detached recipient and recorded prefix case](../../corpus/save-restore/causal-work/case.trace)
and the `codec-broadcast-cancelled` vector in the
[shared frames](../../impl/testdata/envelope-frames.json).
Only the two Trace comment headers changed after approval.
The [binding tests](../../impl/ts/tests/cancel-causal-work.test.ts) and
[Elixir tests](../../impl/elixir/test/cancel_causal_work_test.exs) check
deadlines and settlement that the Trace cannot establish.

## Release steps

1. After merge, tag a reactor release containing the worker. The local Go
   build records its source commit in [artifact.json](../../impl/go/internal/zigwasm/artifact.json).
2. Pin the published tag and SHA-256 in Go and [Elixir](../../impl/elixir/lib/north_talk/artifact.ex).
   Elixir still accepts the pinned `zig/7` reactor for earlier calls. Remove
   that temporary compatibility when the package uses the version 8 reactor.
3. Release the TS, Go and Elixir packages. Keep the issue open through
   downstream verification.

## Release identification

For [ECS #69](https://github.com/odogono/odgn-ecs/issues/69), record the
first supporting native and WASM `@northtalk/ts`, Zig reactor and C header,
`northtalk.org/go` and `north_talk` releases here when verified. Record the
reactor tag and SHA-256 pinned by Go and Elixir. A WASM Host needs a supporting
binding and reactor together. Check all three [negotiated features](../../spec/embedding/causal-work-cancellation.md#message-layer)
before relying on cancellation. No minimum supporting version is known yet.
