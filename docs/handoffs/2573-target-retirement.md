# Target Retirement for [#2573](https://github.com/odogono/odgn-talk/issues/2573)

The [specification](../../spec/embedding/target-retirement.md) and [ADR 0207](../adr/0207-a-retired-target-refuses-sends-and-reads-as-nothing.md) landed in [#2580](https://github.com/odogono/odgn-talk/pull/2580). One implementation PR adds the TS native and WASM, Zig/C, Go and Elixir calls, save format 7, the `target retired` Host error and the `delivery` field on the `host error` Report. Like [Target Holds](2563-target-holds.md), it lands every Core together, because the cross-Core save replay, the `talk.h`/`talk.go` API check and the Elixir save-format check each need both Cores and every binding at once. The four corpus cases keep their Unblessed headers for first human review.

## Release steps

1. Merge the implementation PR. Its embedded Go reactor is a local build of that branch.
2. Tag a `reactor-v*` release from the merge commit, then pin its tag and SHA-256 in `impl/elixir/lib/north_talk/artifact.ex` and `impl/go/internal/zigwasm/artifact.json` ([#2578](https://github.com/odogono/odgn-talk/issues/2578)). The pin removes the temporary `zig/6` compatibility in `impl/elixir/lib/north_talk/owner.ex`.
3. Release `@northtalk/ts`, `northtalk.org/go` with `northtalk.org/go/sqlite`, and `north_talk`.

Until the pin, Elixir Hosts can use `NORTH_TALK_WASM` with a local build. The new `host error` Report field changes the binary Report's field count, so a binding and its reactor must both come from after the implementation PR.

| Binding | Retirement call |
| --- | --- |
| `@northtalk/ts` (native and WASM) | `retireTarget` |
| `northtalk.org/go` | `RetireTarget` |
| `north_talk` | `retire_target` |
| C (`talk.h`) | `talk_retire_target` |
