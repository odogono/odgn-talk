# Target Holds for [#2563](https://github.com/odogono/odgn-talk/issues/2563)

The [specification](../../spec/embedding/target-holds.md) and [ADR 0206](../adr/0206-cancelling-work-by-target-skips-script-cleanup.md) landed in [#2564](https://github.com/odogono/odgn-talk/pull/2564) at `ea56307f4`. [#2565](https://github.com/odogono/odgn-talk/pull/2565) at `0e93e1c12` added the TS native and WASM, Zig/C, Go and Elixir APIs, save format 6, inspection and Trace records. The maintainer [approved the three Trace expectations and the inspection vector](../reviews/target-holds/README.md).

## Reactor and bindings

[Reactor 0.40.0](https://github.com/odogono/odgn-talk/releases/tag/reactor-v0.40.0) is the first release supporting Target Holds. The [Go artifact](../../impl/go/internal/zigwasm/artifact.json) and [Elixir pin](../../impl/elixir/lib/north_talk/artifact.ex) use the same SHA-256 as the published `talk.wasm` from `0e93e1c12`. It writes save format 6 and reads versions 1–5 as well.

Reactor 0.40.0 has one known limitation. If a Segment-bound callback holds its own Run's Target and that Segment's commit or rollback crossing defers, the Segment doesn't finish until the Target is released. [#2569](https://github.com/odogono/odgn-talk/pull/2569) fixes this in the Zig Core. The Go artifact and the Elixir pin keep the limitation until they move to a reactor built with that fix.

For [ECS #41](https://github.com/odogono/odgn-ecs/issues/41), request `target-holds-v1` and `paused-inputs-v1` together in the same `hello`. A reactor release alone does not add Group methods to an older binding. The first package versions with these methods are listed below.

| Binding | First version | Target controls |
| --- | --- | --- |
| `@northtalk/ts` (native and WASM) | `0.16.0` | `holdTarget`, `releaseTarget`, `cancelTarget` |
| `northtalk.org/go` | `v0.10.0` | `HoldTarget`, `ReleaseTarget`, `CancelTarget` |
| `north_talk` | `0.3.0` | `hold_target`, `release_target`, `cancel_target` |
