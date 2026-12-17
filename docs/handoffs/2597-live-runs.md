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
- **Implemented in:** no binding or reactor release yet.
- **Remaining work:** land the declarations, both Cores, Host Adapters,
  generated codecs and tests together. Update [talk.ts](../../spec/embedding/talk.ts),
  [talk.go](../../spec/embedding/talk.go) and [talk.h](../../impl/zig/include/talk.h)
  with the [public calls](../../spec/embedding/live-runs.md#public-bindings).
  Amend the shared `talk_object_ref` comment in `talk.h` to refer to the
  lifetime specified by each returning call. Document list ownership on
  `talk_live_runs` and keep the existing Restore and inspection lifetimes.
  Include the shared TS interface, native TS, TS/WASM, Zig/C, the reactor,
  Go and Elixir. Add the JSON message and reply view to
  [envelope.toml](../../spec/data/envelope.toml) and run
  `bun run envelope:generate`. Keep the existing Request/Pump binary layout,
  protocol, language, Cost Model and save format versions.
- **Approval still needed:** the implementation change must include the new
  JSON request and reply vectors in
  [envelope-frames.json](../../impl/testdata/envelope-frames.json) for
  [first human review](../agents/spec-changes.md). No Trace Case changes
  are expected for this read.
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
