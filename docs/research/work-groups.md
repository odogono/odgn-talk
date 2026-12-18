# Work Groups across Scripts

**Proceed with a Host helper for ordinary Deliveries.** In the
[experiment for #2599](https://github.com/odogono/odgn-talk/issues/2599),
one TypeScript Host tracked completion and cumulative Fuel across Scripts,
Save and Restore on both Cores. It cancelled outstanding work after a reply
while a second Work Group continued on the same Script.

Two guarantees remain out of reach. Public reports cannot always identify
a Broadcast's recipients. A Host can detect a Fuel overspend only after
the Core has spent it. Keep the example outside the published API while
investigating those limits. Public names and Script syntax remain open.

## Reproduce the experiment

From the repository root, with dependencies installed, run the
[example](../../impl/ts/examples/work-groups/run.ts) and its
[tests](../../impl/ts/examples/work-groups/work-groups.test.ts).

```sh
bun run wasm:build
bun impl/ts/examples/work-groups/run.ts
bun test impl/ts/examples/work-groups
```

The example requires the Zig reactor and checks the results against native
TypeScript. Like other TS tests, the test suite runs only its native cases
if the reactor is missing. The results below used both Cores at
`451ebd3a1` on 2026-12-18.

## When has the Door finished opening?

The [Door example](../../impl/ts/examples/work-groups/door.ts) starts a
Guard patrol waiting for an alert. The Door sends messages to the Trap and
the Guard, then replies. The Trap sends a detached message to itself.

| Virtual time | Observation | Fuel spent opening the Door |
| --- | --- | ---: |
| 0 s | The Door replies `"opened"`. The Trap's effect is still waiting. | 102 |
| 1 s | The last descendant returns `"sprung"`. The Work Group finishes. | 105 |
| 2 s | The Guard replies `"still patrolling"` on its earlier root. | 105 |

The Guard's alert Handler belongs to the Door's Work Group. The patrol
awakened by the same alert keeps its original root. The two totals together
account for all Fuel spent in the four Pumps.

A [Join](../../spec/05-handlers-messages-and-scheduling.md#joins) waits for
specific calls from one Run. Abandoning a send drops the reply while the
receiver can keep running. A [Capability Scope](../../spec/embedding/scoped-effects.md)
belongs to one Run through a named Grant and gives the Host a way to release
a resource. A Work Group follows work across Runs, including detached sends
outside a Join. It owns no resources itself.

## What the Host can track

The [example Host](../../impl/ts/examples/work-groups/host.ts) consumes the
public [Run Accounting](../../spec/09-embedding.md#run-accounting) reports.
The driver supplies every batch once, including those returned by Reload,
Restore and cancellation. Trace alone omits accounting.

- **Admission.** Register fresh, accepted inputs with at most one Work
  Group. Other observers may measure the same work. Closing admission is
  irreversible. An open Work Group can temporarily have no work. Closing
  one that admitted nothing finishes it with zero Fuel and no outcomes.
- **Completion.** A registered Delivery starts pending. Wait for its root to
  report zero live Runs and zero queued messages. Finish when admission is
  closed and every root has finished. A detached send keeps its parent's
  root even when the parent ends before the child starts.
- **Fuel.** Replace each Run's cumulative total on every update. Retain the
  contributions of ended and discarded Runs. As in [Session measurements](../../spec/session-observation.md#fuel-measurements),
  latch interruption on lifecycle discard, including dropped queued work.
  In the Reload test, interruption remained visible after a second root
  finished successfully. Errors and explicit cancellation alone leave it clear.
- **Save and Restore.** Save membership, pending Broadcasts, admission state,
  accumulated Fuel, outcomes, interruption and policies alongside the Group.
  Apply the Restore baseline to the matching saved copy only on success.
  A refused Restore leaves the old timeline intact. Discard later ids even
  if the restored Group reuses their spelling.

We stopped a Pump with a parent finished, zero live Runs and one child
queued. Restoring there and continuing gave the same totals and outcomes as
uninterrupted execution. Restoring again and cancelling the child preserved
the earlier patrol's two-second deadline and reply. The example uses an
in-memory copy of Host state and restores Scripts without external Grants.

## What the application decides

Work Groups are flat and visible only to the Host. A Host can sum the Fuel
of opening the Door and updating inventory for a player's turn. It can
cancel both sets of roots together. The Host drives the Pump and chooses
transaction boundaries.

**Independent work.** A new Delivery from a Host callback needs an explicit
admission decision. To start an independent patrol, a Script could request
one through a Capability. The Host could then authorise a fresh root outside
the Work Group. The original Run keeps its ancestry.

**Failure.** Collect individual outcomes and let surviving work continue
by default. The Trap can throw while the Door catches `send failed` and
recovers. If the Door propagates the error, one incident can produce two
[errored Runs](../../spec/06-errors-and-limits.md#errors-across-scripts).
Public reports expose the receiver's outcome even when the caller recovers.

The example's optional fail-fast policy treats an errored Run, Limit Fault
or failed effect as a trigger. At the first Pump boundary observing one,
it cancels all surviving work, including the Door's suspended recovery in
the same root. With collection enabled, recovery finished. Both paths
preserved a Script variable written before the waited send.

**Cancellation.** Close admission before [cancelling Causal Work](../../spec/embedding/causal-work-cancellation.md)
so that cleanup callbacks cannot extend the Work Group. Select its Delivery
and Broadcast ids in one batch. Consume the worker's reports immediately,
including accounting for other Work Groups. The Core rolls back unfinished
Segments and skips Script cleanup. Committed effects and spent Fuel stand.
A failed participant rollback can still stop the whole Script Group.

**Deadlines.** A descendant waiting indefinitely kept the Work Group
pending until explicit cancellation. For a virtual deadline, cancel before
the first Pump whose Clock reading reaches or exceeds it. This made expiry
win even when a Capability answer was already queued. The driver must
schedule that check itself if no other work wakes it.

## Where public reports fall short

### Broadcast membership

Admit a Broadcast as a whole. Its recipients belong to that Work Group even
when admission closes before drain. An undrained Broadcast has no roots yet.

The [experiment](../../impl/ts/examples/work-groups/measurements.ts) ran
the same Host inputs twice. A suspended Run waited for `ping` in one Script
version and `pong` in the other. The Host queued an earlier Delivery, then
broadcast `ping` as `b1` and `pong` as `b2`. A Pump cap of 1 left the only
recipient queued as `d3`. Both histories returned identical Pump reports,
including zero live Runs and one queued message for `d3`. Cancelling `b1`
removed `d3` only in the first history.

A [`run end` report](../../spec/embedding/talk.ts) can eventually pair a
recipient and Broadcast, but cannot establish that the list is complete.
An empty Broadcast has no recipient to report. The example conservatively
marks expanded Broadcast membership uncertain, withholds completion, labels
known Fuel as partial and disables Fuel enforcement. Cancellation by id
still works. Cancelling before drain returns a distinct
[`broadcast cancelled` report](../../spec/embedding/causal-work-cancellation.md#sweep-and-settlement)
and closes that admission without spending Fuel.

### Fuel enforcement

Measurement alone leaves work running. With a budget enabled, cancel
surviving work at the first Pump boundary where the observed total reaches
or exceeds it. Both Cores measured the same first Pump for a Door sending
to two other Scripts.

| Work Group budget | Pump cap | Runs started | Fuel spent | Overspend |
| ---: | ---: | ---: | ---: | ---: |
| 10 | Off | 3 | 81 | 71 |
| 10 | 10 | 1 | 26 | 16 |

[Fuel Slices](../../spec/05-handlers-messages-and-scheduling.md#fuel-slices)
apply per Script. The Pump cap covers the whole Script Group. Unrelated
roots share both, and one instruction can overrun a cap. In a separate
test two pending calls each requested 80 Fuel. The input queue drained
both charges in a Pump capped at 1, spending 160 before the Host could
cancel. Larger charges can produce larger overspends.

## Smallest follow-up experiments

1. Prototype one observation at Broadcast drain giving the Broadcast id
   and every recipient Delivery id, including an empty list. Repeat the
   two histories above and save on either side of drain. Check that a
   restored Host can attribute descendants without replaying old reports.
2. If an application needs a strict shared budget, try a Core check before
   authorising charges across two roots sharing a Script. Include a single
   expensive instruction, observation of an existing wait and a batch of
   asynchronous charges. Check that unrelated work continues and specify
   what happens to a refused charge before choosing an API.
