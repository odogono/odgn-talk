# Target Holds specification handoff for [#2563](https://github.com/odogono/odgn-talk/issues/2563)

The [specification](../../spec/embedding/target-holds.md) and [ADR 0206](../adr/0206-cancelling-work-by-target-skips-script-cleanup.md) landed in [#2564](https://github.com/odogono/odgn-talk/pull/2564) at `ea56307f4`. The implementation adds Group calls in both Cores and bindings, save format 6, inspection and Trace records.

## Before release

- Review the [callback](../../corpus/cancellation/target-hold-crossing/case.trace), [cancellation](../../corpus/cancellation/target-holds/case.trace) and [restore](../../corpus/save-restore/target-holds/case.trace) expectations under the [first-blessing rules](../../corpus/README.md#checking) and the inspection vector in [envelope frames](../../impl/testdata/envelope-frames.json).
- Record the first supporting native TS, WASM TS, Zig reactor/C, Go and Elixir versions. Refresh Go's development reactor and Elixir's 0.39.0 pin to the published reactor and verify the digest. Elixir currently needs a local reactor override for these calls.
- Verify `target-holds-v1` and `paused-inputs-v1` together for [ECS #41](https://github.com/odogono/odgn-ecs/issues/41). A published version has yet to be identified.
