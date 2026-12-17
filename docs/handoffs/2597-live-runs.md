# Live Runs for [#2597](https://github.com/odogono/odgn-talk/issues/2597)

The [contract](../../spec/embedding/live-runs.md) lets a Host discover Runs
that suspended before it began observing the Group. The [ECS consumer](https://github.com/odogono/odgn-ecs/blob/296360ea63c4eef71da5a0e12c0039e0ee67c737/docs/adr/0010-keep-inspection-independent-of-gameplay.md#identifying-active-runs)
maps Targets to Entity Receivers. That mapping stays in the Host.

## Delivery

- **Required base.** Start from the specification commit containing this
  handoff, based on [`b8bf53f`](https://github.com/odogono/odgn-talk/commit/b8bf53f60efc72525820a16896254ceeb69a0db3).
  Read [Scripts and Runs](../../spec/05-handlers-messages-and-scheduling.md#scripts-and-runs),
  [Live Runs](../../spec/09-embedding.md#live-runs) and the
  [Message Layer rules](../../spec/embedding/live-runs.md#message-layer).
- **Implementation status.** This change specifies the feature. No binding
  or reactor release implements it yet.
- **Remaining work.** Land the declarations, both Cores, Host Adapters,
  generated codecs and tests together. Update [talk.ts](../../spec/embedding/talk.ts),
  [talk.go](../../spec/embedding/talk.go) and [talk.h](../../impl/zig/include/talk.h)
  with the [public calls](../../spec/embedding/live-runs.md#public-bindings).
  Include the shared TS interface, native TS, TS/WASM, Zig/C, the reactor,
  Go and Elixir. Add the JSON message and reply view to
  [envelope.toml](../../spec/data/envelope.toml) and run
  `bun run envelope:generate`. Keep the existing Request/Pump binary layout,
  protocol, language, Cost Model and save format versions.
- **Approval still needed.** The implementation change must include the new
  JSON request and reply vectors in
  [envelope-frames.json](../../impl/testdata/envelope-frames.json) for
  [first human review](../agents/spec-changes.md). No Trace Case changes
  are expected for this read.
- **Release.** Verify the bindings against the implementation build. After
  the reactor release, pin its tag and digest in Go and Elixir and identify
  the first supporting package versions for the consumer, following the
  [Target Retirement handoff](2573-target-retirement.md).

## Acceptance

Exercise the public API with tracing disabled and with tracing enabled.
For the shared scenario, run native TS, TS/WASM and Elixir with manual Pumps.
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
| Queued cancellation, cleanup and discard | The Run remains visible until it ends or is discarded. Stop and rewind leave no stale row. |
| Multiple Scripts and at least ten Run starts | Script load order, then numeric start order, including `r2` before `r10`. |
| Direct message to an ownerless Script | Script name retained, Target absent. |
| Independent Function Value call in an owned Script | Home Script retained, Target absent. |
| Service with its own Host Object and no associated Entity | Both Script name and service Target identity present. |
| Full Restore before any Pump, then variables-only Restore from the same save with a mismatch | Saved Live Runs on the first Group and none on the second. |
| Retain a result, then mutate a row or Target where permitted | Later reads are independent. Earlier results survive later Pumps and C Group release. |
| Reenter from a callback | `reentrant call`, no refusal record, original exchange intact. |
| Reactor without `live-runs-v1` | Explicit compatibility error on this query, other supported operations still work. |
| Insufficient resources for a complete result | Error without partial rows or changes to the Group. |

Compare each observed Group with a control given the same setup, inputs,
Clock readings and Pump options, omitting only the Live Run reads. Check
the next Pump's state, reports (including accounting), Fuel, next deadline,
pending work and readiness, Script counters, Group Fingerprint and canonical
Trace. Make any traced counter reads identically on both sides. Compare
the full Trace including the interval between Pumps. In Elixir capture
the reactor frames at the test transport since Pump results omit Trace.
Also check that reading leaves buffered Go settlements and unregistered
TS/WASM Object Kinds alone. Test returned rows directly in each binding.
Trace equality alone cannot establish their contents.
