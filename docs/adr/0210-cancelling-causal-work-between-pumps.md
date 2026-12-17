# Hosts can cancel Causal Work between Pumps

A [Host recovering from a failed transaction](https://github.com/odogono/odgn-talk/issues/2596) may have admitted work alongside an older Request on the same Target. Cancelling by Target would end both, and pumping to deliver a cancellation could execute Script code outside the transaction. We chose a synchronous worker call, `cancelCausalWork`, that ends outstanding work by ancestry between Pumps.

## Considered options

- **Cancel each initiating Run.** A queued Delivery has no Run yet and a detached child can outlive its parent. Use [Run Accounting](0065-run-accounting-is-returned-to-every-host.md) to follow each Root Delivery across Scripts and Targets. Accept one batch so cleanup order is independent of the Host's iteration order and a rollback needs only one reactor exchange.
- **Use the Broadcast as a single accounting root.** This would change the per-recipient accounting Hosts already receive. A Broadcast id instead selects all its recipient roots and their surviving descendants. An undrained Broadcast has no recipient ids, so it gets its own terminal Report.
- **Discard Runs as for Reload.** Pending Requests and Decisions need ordinary cancellation outcomes. Follow [Target cancellation](0206-cancelling-work-by-target-skips-script-cleanup.md) for settlement and resource cleanup, skipping Script cleanup that could make new effects during recovery.

## Consequences

The Host tracks each admission belonging to its transaction, including fresh callback Deliveries. The Core rolls back unfinished Segments. Earlier committed effects and spent Fuel stand. An [unsuccessful participant rollback](0048-segment-bound-effects-use-one-host-participant.md) still stops the Group.

The Broadcast association must survive Save and Restore. Older saves can retain a detached child's delivery root but lose its Broadcast id. Refuse ambiguous selections so a Host cannot mistake incomplete cancellation for successful recovery.

The [embedding contract](../../spec/embedding/causal-work-cancellation.md) defines the worker, durability and replay rules. The [handoff](../handoffs/2596-causal-work-cancellation.md) tracks activation and releases.
