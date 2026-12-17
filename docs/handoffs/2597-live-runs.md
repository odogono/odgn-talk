# Live Runs for [#2597](https://github.com/odogono/odgn-talk/issues/2597)

The [contract](../../spec/embedding/live-runs.md) lets a Host discover Runs
that suspended before it began observing the Group. The [ECS consumer](https://github.com/odogono/odgn-ecs/blob/296360ea63c4eef71da5a0e12c0039e0ee67c737/docs/adr/0010-keep-inspection-independent-of-gameplay.md#identifying-active-runs)
maps Targets to Entity Receivers. That mapping stays in the Host.

## Delivery

- **Required base:** [PR #2600](https://github.com/odogono/odgn-talk/pull/2600)
  or its merge into `main`.
  Read [Scripts and Runs](../../spec/05-handlers-messages-and-scheduling.md#scripts-and-runs),
  [Live Runs](../../spec/09-embedding.md#live-runs) and the
  [Message Layer rules](../../spec/embedding/live-runs.md#message-layer).
- **Implementation.** [Native TypeScript and TS/WASM](../../impl/ts/README.md#live-runs),
  [Zig/C and the reactor](../../impl/zig/README.md#live-runs),
  [Go](../../impl/go/README.md#live-runs) and
  [Elixir](../../impl/elixir/README.md#live-runs) expose the
  [public calls](../../spec/embedding/live-runs.md#public-bindings).
  The JSON message and reply views come from
  [envelope.toml](../../spec/data/envelope.toml). The Request/Pump binary
  layout, protocol, language, Cost Model and save format versions stay unchanged.
- **Conformance review.** On 2026-12-17 the maintainer approved the
  `live-runs` request and `live-run-list` reply vectors in
  [envelope-frames.json](../../impl/testdata/envelope-frames.json) at
  [8bcc034c9](https://github.com/odogono/odgn-talk/commit/8bcc034c9b1109be9fba0486e6d5c38c86da1655).
  The read adds no Trace Cases.
- **Release.** Verify the bindings against the implementation build. After
  the reactor release, pin its tag and digest in Go and Elixir and identify
  the first supporting package versions for the consumer, following the
  [Target Retirement handoff](2573-target-retirement.md).

## Acceptance

Run the two-door scenario and every case in the first table through each
public API (native TS, TS/WASM, Elixir, Go and C). Use manual Pumps with
tracing disabled and again with tracing enabled.

Give doors A and B the same parent with the one Script `doors`. Deliver to A.
Its Handler sends a different message to B with `and wait`. B's Handler
waits 100 ms. Let both suspend before the first read. Assert the two rows
in the [example reply](../../spec/embedding/live-runs.md#message-layer),
including the distinct door ids. Repeat the read. Pump at the deadline
until both Runs complete and assert an empty list. Repeat with a plain
send so that only B remains live after A ends.

| Case | Expected observation |
| --- | --- |
| Before the first Pump, with a Delivery queued | Empty list. The Delivery still starts normally on the next Pump. |
| A parked Run and a message awaiting dispatch | The parked Run appears. The queued message contributes no row. |
| A Fuel Slice interrupts a Segment | The Run is `preempted` and keeps its place on the next Pump. |
| A held Run's timer fires | The Run is `ready` even if the Group is `idle`. |
| Queue Target cancellation or Stop | The Run remains visible until the control takes effect. Its row disappears when it ends or is discarded. |
| Multiple Scripts and at least ten Run starts | Script load order, then numeric start order, including `r2` before `r10`. |
| Direct message to an ownerless Script | Script name retained, Target absent. |
| Independent Function Value call in an owned Script | Home Script retained, Target absent. |
| Service with its own Host Object and no associated Entity | Both Script name and service Target identity present. |
| Full Restore before any Pump, then variables-only Restore from the same save with a mismatch | Saved Live Runs on the first Group and none on the second. |
| Retain a result, then mutate a row or Target where permitted | Later reads are independent. Earlier results survive later Pumps. |
| Reenter from a callback | `reentrant call`, no refusal record, original exchange intact. |

Use the following bindings for the remaining cases. Check the
[failure results](../../spec/embedding/live-runs.md#failures) in each
binding and verify that no failure returns a partial list.

| Bindings | Case | Expected observation |
| --- | --- | --- |
| Native TS, TS/WASM, Go, C | Cancel a Run with cleanup pending | The Run remains visible until cleanup ends. |
| Native TS, TS/WASM, Go, C | Rewind an eligible Run | It remains visible while the request is queued. After the Pump returns `rewound`, the old Run is absent and the requeued message has no row. |
| C | Release the Group before the list | All rows and Target strings remain readable until list release. |
| C | Fail the list allocation | `TALK_OUT_OF_MEMORY`, NULL output and unchanged Group. |
| TS/WASM, Go, Elixir | Reactor without `live-runs-v1` | The adapter reports missing support before sending the query. Other supported operations still work. |
| TS/WASM, Go, Elixir | Inject a recoverable allocation failure while building the reply | A matching-ref `protocol error` for `out of memory` reaches the adapter. The next Pump still agrees with the control. |
| TS/WASM, Go, Elixir | Lose the instance during the read | The binding reports instance loss or the underlying transport error. |

The Zig Message Layer test uses a failing allocator while building the
detached result. The WASM interface exposes no allocator injection point.
TS/WASM and Elixir substitute the matching-ref error at the test transport,
and Go supplies it at the admission queue. Each adapter then runs a real
Pump at the suspended Run's deadline and compares it with a control.

For each surviving Group, compare with a control given the same setup, inputs,
Clock readings and Pump options, omitting only the Live Run reads. Check
the next Pump's state, reports (including accounting), Fuel, next deadline,
pending work and readiness, Script counters, Group Fingerprint and canonical
Trace. Make any traced counter reads identically on both sides. Compare
the full Trace including the interval between Pumps. In Elixir capture
the reactor frames at the test transport since Pump results omit Trace.
Also check that reading leaves buffered Go settlements and unregistered
TS/WASM Object Kinds alone. Test returned rows directly in each binding.
Trace equality alone cannot establish their contents.
