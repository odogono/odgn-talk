# Causal Work cancellation for [#2596](https://github.com/odogono/odgn-talk/issues/2596)

The [specification](../../spec/embedding/causal-work-cancellation.md) and
[ADR 0210](../adr/0210-cancelling-causal-work-between-pumps.md) landed in
[#2598](https://github.com/odogono/odgn-talk/pull/2598). This implementation
adds the Group worker to TS native and WASM, Zig/C, Go and Elixir. Both
Cores write save format 8 and read versions 1–8. A Host restoring older
saves should handle [unknown Broadcast ancestry](../../spec/embedding/causal-work-cancellation.md#save-and-restore).

## Implementations and tests

Shared cases cover [queued and suspended work](../../corpus/cancellation/causal-work/) and [detached recipient after Restore](../../corpus/save-restore/causal-work/). Look for `cancel-causal-work` in the replay code.

| Binding | Entry point | Focused tests | Shared Trace replay |
| --- | --- | --- | --- |
| TS native | [`cancelCausalWork`](../../impl/ts/src/group.ts) | [Group](../../impl/ts/tests/cancel-causal-work.test.ts) | [TS runner](../../impl/ts/src/replay.ts) |
| TS/WASM | [`cancelCausalWork`](../../impl/ts/src/wasm/group.ts) | [Group](../../impl/ts/tests/cancel-causal-work.test.ts) after `bun run wasm:build` | [TS runner](../../impl/ts/src/replay.ts) |
| Zig/C | [`talk_cancel_causal_work`](../../impl/zig/src/talk.zig) | [C causal cancellation](../../impl/zig/src/talk.zig) and [feature negotiation](../../impl/zig/src/message/message_test.zig) | [Zig runner](../../impl/zig/src/corpus/talk_replay.zig) |
| Go | [`CancelCausalWork`](../../impl/go/cancel_causal_work.go) | [Group](../../impl/go/cancel_causal_work_test.go) | [Go runner](../../impl/go/internal/corpus/execution.go) |
| Elixir | [`cancel_causal_work/2`](../../impl/elixir/lib/north_talk.ex) | [NorthTalk](../../impl/elixir/test/cancel_causal_work_test.exs) | No corpus runner |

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

## First supporting versions

[Reactor 0.42.0](https://github.com/odogono/odgn-talk/releases/tag/reactor-v0.42.0)
includes Causal Work cancellation and [Live Runs](2597-live-runs.md). The
[Go build](../../impl/go/internal/zigwasm/artifact.json) and
[Elixir pin](../../impl/elixir/lib/north_talk/artifact.ex) use the same SHA-256,
`d3d7438b519cc3fd1334f7d5f8993d0d674b3c97c50545881ccb544468fd943b`.

| Binding | Version | Cancellation | Live Runs |
| --- | --- | --- | --- |
| `@northtalk/ts` native and WASM | `0.18.0` | `cancelCausalWork` | `liveRuns` |
| `northtalk.org/go` | `v0.12.0` | `CancelCausalWork` | `LiveRuns` |
| `north_talk` | `0.5.0` | `cancel_causal_work/2` | `live_runs/1` |
| C header and Zig reactor | `0.42.0` | `talk_cancel_causal_work` | `talk_live_runs` |

A WASM Host needs a supporting binding and reactor together. Check all three
[negotiated features](../../spec/embedding/causal-work-cancellation.md#message-layer)
before relying on cancellation. Live Runs negotiates independently.

## Downstream verification

For [ECS #69](https://github.com/odogono/odgn-ecs/issues/69), the TypeScript
and Elixir adapters at `ff55266` were tested in isolation with the versions
above. Calling cancellation directly removed a queued Delivery and a suspended
Run with a child on another Script. An older Request on the same Receiver kept
its two-second deadline and replied once. The ECS engine still needs to call
the worker on rollback and update its runtime pins.
