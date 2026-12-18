# Which Broadcast created the queued Delivery?

In the [experiment for #2605](https://github.com/odogono/odgn-talk/blob/3d9941ed138d8a45616dec8adb7a990657002f0a/impl/ts/examples/work-groups/measurements.ts),
a Script suspends on a wait for one of two messages. The Host queues
`slow`, broadcasts `ping` and then `pong`, and pumps with a Fuel cap of one.
The first turn uses the cap. Both Broadcasts have drained, but the one
recipient Delivery, `d3`, is still queued.

| Pending wait | Pump accounting for `d3` | Cancelling `b1` removes `d3` | Expected drain lists for `b1`, then `b2` |
| --- | --- | --- | --- |
| `ping` | One queued message | Yes | `["d3"]`, `[]` |
| `pong` | One queued message | No | `[]`, `["d3"]` |

The pinned example asserts that the original Pump Reports match. Waiting
for a Run to start leaves the Host unable to attribute queued work. Even
a later `run end` cannot establish that the list is complete.

[ADR 0212](../adr/0212-hosts-learn-all-broadcast-recipients-when-the-input-drains.md)
records why [#2607](https://github.com/odogono/odgn-talk/issues/2607)
exposes the list at drain. The [contract](../../spec/embedding/broadcast-drain.md)
applies to every Host. How a Host groups work or budgets Fuel remains
outside its scope. See the [implementation handoff](../handoffs/2607-broadcast-drain.md)
for verification and release order.
