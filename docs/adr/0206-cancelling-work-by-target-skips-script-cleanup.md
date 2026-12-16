# Cancelling work by Target skips Script cleanup

A Host may need to [undo a deletion](https://github.com/odogono/odgn-talk/issues/2563) or make it final while a Script Group keeps running. Ordinary Run cancellation executes `finally` blocks, which could change the Host's world after the deletion commits. Cancelling work by Target therefore abandons pending calls and performs Host resource cleanup without running Script cleanup, and reports a terminal outcome for the cancelled work.

Amends [ADR 0017](0017-errors-are-plain-maps-raised-with-throw-and-caught-by-destructuring.md). The [Target Hold contract](../../spec/embedding/target-holds.md) defines the scheduling, settlement and durability rules. The [handoff](../handoffs/2563-target-holds.md) identifies the staged interfaces and formats.

## Considered Options

- **Stop the Owning Script.** One parent may handle messages for several children. Stopping it would also discard work for siblings.
- **Cancel the initiating Delivery and its descendants.** A nested send has its own Target. Its receiver may need to finish even after the sender is gone.
- **Dispose immediately.** A rollback needs the same object, pending messages and suspended Runs. Holding them lets the Host defer disposal until commit.
- **Buffer observations for release.** Testing an event could spend a held Run's Fuel or seal another Target's Decision. Replaying the event later could change which observer sees it.

## Consequences

The Host coordinates overlapping holds and owns the object's lifetime. Disposing while held closes the gap in which a fresh send could otherwise arrive between cancellation and disposal.

A preempted Segment retains [Script atomicity](0004-scripts-are-actors.md). Explicit clause policies still apply across Targets. A wait without a timeout can miss its only event during a hold.

The Message Layer must advertise `target-holds-v1` only when it can admit a hold during a callback. A Core version alone cannot establish that the transport can do this in time.
