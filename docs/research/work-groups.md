# Work Groups across Scripts

**Proceed with a Host helper for ordinary Deliveries.** In the
[experiment for #2599](https://github.com/odogono/odgn-talk/issues/2599),
one TypeScript Host tracked completion and cumulative Fuel across Scripts,
Save and Restore on both Cores. It cancelled outstanding work after a reply
while a second Work Group continued on the same Script.

A **Work Group** is the experiment's term for Root Deliveries and Broadcasts
managed together in one Script Group. This resembles job control. Work can
outlive the reply and a descendant's failure need never reach the caller.
Public API names and Script syntax remain open.

| Who provides it | Guarantee or choice |
| --- | --- |
| Host helper | Track known roots, measure cumulative Fuel, pair Host state with saves and cancel surviving work between Pumps. |
| Application policy | Choose admissions, failure triggers, deadlines, reactions to overspend and transaction boundaries. |
| Core change | Report complete Broadcast membership at drain, including zero recipients. A strict shared Fuel ceiling also requires checks inside the Core. |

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

An existing `wait for` loop can do arbitrarily expensive work in response
to the alert. The patrol pays that Fuel and survives cancellation of the
Door's work. Root ancestry tracks spawned work, so it cannot bound the cost
of every downstream consequence or provide a sandbox.

A [Join](../../spec/05-handlers-messages-and-scheduling.md#joins) waits for
specific calls from one Run. Abandoning a send drops the reply while the
receiver can keep running. A [Capability Scope](../../spec/embedding/scoped-effects.md)
belongs to one Run through a named Grant and gives the Host a way to release
a resource. A Work Group follows work across Runs, including detached sends
outside a Join. It owns no resources itself.

## What the Host can track

The [example Host](../../impl/ts/examples/work-groups/helper.ts) consumes the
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
  In the Reload test, the Work Group stayed `pending` until a second root
  finished successfully, then reported `interrupted`. Both `interrupted`
  and `complete` are terminal. Errors and explicit cancellation alone leave
  the interruption flag clear.
- **Save and Restore.** Save membership, pending Broadcasts, admission state,
  accumulated Fuel, outcomes, interruption and policies alongside the Group.
  Apply the Restore baseline to the matching saved copy only on success.
  A refused Restore leaves the old timeline intact. The helper must own
  both operations. Mixing a later Host record with an older save can
  cancel unrelated work when a Delivery id is reused.

Missing a report batch can silently corrupt the totals. [Live Runs](../../spec/09-embedding.md#live-runs)
omits ancestry and queued messages. A query for per-root counts could
rebuild liveness for known roots, but the Host would still need saved
totals for ended Runs.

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

**Failure.** The Trap can throw while the Door catches `send failed` and
recovers. If the Door propagates the error, one incident can produce two
[errored Runs](../../spec/06-errors-and-limits.md#errors-across-scripts).
Public reports expose the receiver's outcome even when the caller recovers.

| Policy | What happens when the Trap fails |
| --- | --- |
| Independent completion | Each caller uses its own reply. The Door can recover and its sibling root continues. There is no combined failure result. |
| Collect outcomes (default) | Both continue. The Host also retains the Trap's error alongside the successful outcomes for an application decision at completion. |
| Cancel survivors | At the first Pump boundary reporting an errored Run, Limit Fault or failed effect, cancel every surviving member. |

The tests show that the last policy ends both a sibling root and the Door's
suspended recovery. Collection lets both finish. Both paths preserve the
Script Variable written before the waited send. Applications that trust
the Door to recover should use its admitted Request's outcome as their
trigger. The example deliberately tests the more aggressive policy to show
the cost of treating any descendant error as fatal.

**Cancellation.** Block admission during [Causal Work cancellation](../../spec/embedding/causal-work-cancellation.md)
so that cleanup callbacks cannot extend the Work Group. Select its Delivery
and Broadcast ids in one batch. Consume the worker's reports immediately,
including accounting for other Work Groups. The Core rolls back unfinished
Segments and skips Script cleanup. Committed effects and spent Fuel stand.
A failed participant rollback can still stop the whole Script Group.
Undoing earlier commits requires a coordinated Restore of the Script Group
and Host state or compensating actions for external effects.

A successful sweep closes admission. A refusal preserves its previous
state. Saves from versions 1–7 can leave a Broadcast selection ambiguous,
causing `unknown broadcast ancestry` for the entire batch. After successful
cancellation of a metered call, a queued charge can still block Save with
`effects pending` until the next ordinary Pump drains the charge as `inactive`.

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
An empty Broadcast has no recipient to report. From admission, the
pre-#2607 example marked membership uncertain and disabled Fuel
enforcement, even with a zero budget. For ordinary Deliveries, a zero
budget cancelled admitted work before dispatch and left an empty, open
Work Group available for admission.

That Host retained unattributed accounting by root until a recipient's
`run end` identified the Broadcast. This included Fuel for a child that
finished before Save while its parent was suspended. A successful sweep
after Restore proved no work remained, so the Work Group could finish.
The known subtotal stayed labelled `partialFuel` because the sweep could
not prove every past recipient was identified. Without a sweep that
example withheld completion. The [#2608 helper](#follow-up-a-helper-using-drain-reports)
learns every recipient from the drain Report instead. Cancelling before
drain returns a distinct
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
2. First test whether fixed allowances per root suffice. They keep grouping
   in the Host but strand unused Fuel. A shared pool lets two roots spend
   the same remaining allowance, so the Core must know their association
   and check charges before spending. Compare an expensive instruction,
   an existing wait and a batch of asynchronous charges. Only member roots
   should spend the allowance.

A Host-assigned label inherited by Broadcast recipients could serve both
membership and shared budgets. It would also need rules for admission,
Restore and querying existing work. A label alone cannot report an empty
Broadcast or recover spent Fuel for vanished Runs. Prefer the smaller drain
observation while the need for a shared pool remains unproven.

## Follow-up: a helper using drain Reports

[#2608](https://github.com/odogono/odgn-talk/issues/2608) replaced the
example Host with an [experimental helper](../../impl/ts/examples/work-groups/helper.ts)
built on the drain Report. It detects some lost batches, checks that each
checkpoint's record matches its bytes, and refuses handles from another
timeline. The [handoff](../handoffs/2608-work-group-helper.md) lists the
guarantees to accept before publishing it.

## Follow-up: Core-tracked Work Groups

[#2609](https://github.com/odogono/odgn-talk/issues/2609) prototyped a
strict shared Fuel pool and retained Core records. The
[comparison](core-tracked-work-groups.md) recommends keeping Work Groups in
the Host unless a Host needs a strict shared ceiling or recovery after a
lost batch.
