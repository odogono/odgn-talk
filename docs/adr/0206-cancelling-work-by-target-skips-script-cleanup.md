# Cancelling work by Target skips Script cleanup

A Host may need to [undo a deletion](https://github.com/odogono/odgn-talk/issues/2563) or make it final while a Script Group keeps running. Ordinary Run cancellation executes `finally` blocks, which could change the Host's world after the deletion commits. Cancelling work by Target therefore abandons pending calls and performs Host resource cleanup without running Script cleanup, and reports a terminal outcome for the cancelled work.

## Consequences

- A Target Hold covers existing work and new messages accepted under the usual mailbox limits. Repeating the hold has no further effect. The Host coordinates overlapping reasons for holding the same object.
- The Target stays with a message as it climbs the Message Path. A new send has its own Target, so cancelling work for a child leaves work for its siblings intact even when one parent handles both.
- Release preserves the work and its original deadlines. Cancellation ends the hold and permanently ends the affected work. The object can receive new messages afterward. The Host decides when to dispose of it, since disposal also changes property access and can stop its Owning Script.
- Disposing a held object cancels its held work as part of disposal. This closes the interval in which a fresh send could otherwise reach the object between cancellation and disposal.

## Host controls and ordering

The Group accepts a Host Object through `holdTarget`, `releaseTarget` and `cancelTarget` (TypeScript names). A foreign handle raises `wrong group`. Holding a disposed object raises `invalid value`. Release and cancellation on a disposed object do nothing. Transaction boundaries and reuse of external identifiers belong to the Host.

A message addressed to a Script takes its owner as Target, or Nothing if it has none. A function called within a Run shares that Run's scheduling. An independent Function Value Run has no message Target, even if it captures the object.

Controls for one Target preserve admission order. During a Pump, hold and cancellation immediately prevent another Segment for that Target from starting. Release and the terminal effects of cancellation wait for the next Pump's input drain. This lets the Host finish a callback without reentering the scheduler.

- `holdTarget(A)`, `releaseTarget(A)`, `holdTarget(A)` leaves A held throughout and after the next drain.
- Delivering to A, cancelling A and then delivering to A again cancels the first Delivery if still outstanding and preserves the second. The cancellation also covers outstanding Script sends to A made before it takes effect, including sends later in the Pump that requested cancellation.

## Scheduling

A Host can hold a Target inside an Operation or lifecycle callback. The scheduler checks before dispatch and before starting another Segment, even in the same Pump. A Fuel Slice can interrupt a Segment without ending it. Letting that Segment finish preserves [Script atomicity](0004-scripts-are-actors.md) across Pumps. A Segment that ends before cancellation drains keeps its outcome. If it is still unfinished at that drain, cancellation rolls it back before it can continue.

The scheduler skips held work in place so siblings sharing a parent can proceed. Release preserves the order of the skipped work. A held Run still counts for its Handler Clause's Queueing Policy, so an explicit `, queued`, `, dropping` or `, replacing` policy can still affect a sibling.

A held Run skips incoming `wait for` observations. Testing a message could spend the Run's Fuel and even seal someone else's Decision. Missed messages are never replayed. Answers, failures and deadlines still settle in ordinary Pump order. Only execution waits for release, so an answer that won before a timeout stays the winner.

## Cancellation and settlement

The Host can cancel outstanding work without first holding the Target. Cancelling an empty Target or releasing an unheld one is harmless. Ordinary cancellation, including replacement by another Run, still abandons pending calls immediately. A hold defers any new Script cleanup Segment until release. Target cancellation discards that cleanup.

The first terminal action wins. Target cancellation reports `run end` with outcome `cancelled`, omitting the Run for a message cancelled before dispatch. A pending Request fails with `send failed`, reason `cancelled`. An open Decision becomes undecided with outcome `cancelled`. A sealed Verdict stands even if the Run continues and is later cancelled. Late replies cannot settle work again.

Broadcasts keep their usual recipients. Each recipient's Target determines whether its work is held. A Broadcast Decision waits for all recipients and combines their Verdicts as usual.

Stop, Reload and owner disposal retain their wider effects and existing outcomes. Disposing a held object also cancels work for that Target in other Scripts, including its ancestors.

## Durability and observation

A hold and pending control inputs survive [Save and Restore across Cores](0144-a-save-restores-on-either-core.md). The Host restores any corresponding transaction state. Holds appear in Inspect and the State Fingerprint. The Group Fingerprint describes configuration and stays unchanged. The Trace preserves both when a control first blocks execution and its place in input order so replay can distinguish a release followed by a hold from the reverse.

A held wait contributes its deadline until it fires. A ready continuation waiting for release contributes neither runnable work nor a further deadline. Release signals readiness so a Host can sleep while only held work remains.

## Embedding support

The TS and Zig Cores share the contract across native TS, TS WASM, Go, Zig C and Elixir. The Message Layer advertises `target-holds-v1`, including admission during an open Host callback. An adapter must refuse unsupported controls explicitly. A Core version alone cannot establish that the transport can admit a hold in time.

Conformance covers release and cancellation on both Cores, including replay across Save and Restore. Public API tests exercise both paths, including TS and Elixir callbacks. Downstream adapters need the first supporting package and reactor releases documented when they ship.
