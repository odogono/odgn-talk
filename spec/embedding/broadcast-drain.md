# Broadcast drain Reports

This is the [chapter 9](../09-embedding.md#broadcast-drain-reports) contract for
reporting the Root Deliveries created by a Broadcast.
[ADR 0212](../../docs/adr/0212-hosts-learn-all-broadcast-recipients-when-the-input-drains.md)
explains the choice of observation point. The [handoff](../../docs/handoffs/2607-broadcast-drain.md)
lists the staged declarations and catalogue changes.

## Selection and order

Return one `broadcast drained` Report when applying each Broadcast or
Broadcast Decision in input order. Include the Broadcast id and the
complete list of recipient Delivery ids in Script load order.

```json
{"kind":"broadcast drained","broadcast":"b1","recipients":["d3","d4"]}
```

Each [qualifying Script](../05-handlers-messages-and-scheduling.md#broadcast)
gets one Delivery, even if it has both a Handler and several pending waits.
Selection stands if a guard later fails or a recipient never starts a Run.
A Fallback Handler alone does not qualify. Each recipient Delivery is a
separate Root Delivery. An existing waiter keeps its own root. Producing the
Report charges no Fuel or allocation, changes no scheduling and adds
no canonical Trace record or saved history.

Publish the Report before the first recipient outcome or lifecycle event
and before the aggregate `decided` Report. Existing Verdict rules apply.
Keep the [accounting tail](../09-embedding.md#run-accounting) last.
Two empty Broadcast Decisions in one Pump illustrate the order.

```text
broadcast drained  b1  []
decided            b1  allowed
broadcast drained  b2  []
decided            b2  allowed
```

Apply this order at each input's position in the queue. A Core that
precomputes several recipient lists must wait to publish each one until
it applies that input.

The same rule covers ordinary Pumps, combined Request or Call and Pump,
and Pumps that settle pending work. A refused Pump leaves earlier queued
Broadcasts pending. A pause for a Host callback exposes no provisional
drain Report. Return it once with the completed Pump. Preserve this order
when a C call collects several Pumps or an automatic driver forwards Reports.

## Cancellation and Restore

- [Causal Work cancellation](causal-work-cancellation.md#sweep-and-settlement)
  removing an undrained Broadcast gives `broadcast cancelled` and no
  drain Report. A Broadcast Decision also gives `decided` with an
  undecided Verdict and empty lists immediately after cancellation.
- A signal or context can queue cancellation behind a Broadcast Decision.
  If selection occurs first, report the drain even when cancellation
  prevents every recipient from running. A later cancellation never
  repeats the drain.
- [Recording a queued input early](causal-work-cancellation.md#trace-and-replay)
  leaves selection for the actual drain. Full Restore before drain preserves
  the pending input. Replay selects at drain even if the Trace input omitted
  recipients. Full Restore after drain never republishes the list. A Host
  that needs past membership saves and restores its own mapping alongside
  the Group, since ids are local to a timeline.
- After [Partial Restore](../10-save-and-restore.md#partial-restore),
  a pending Broadcast selects from the Scripts eligible when it drains.
  A newly added Handler can therefore receive it. Once selected, membership
  stands even if a Reload drops a Delivery or keeps it for changed code.
  Neither mailbox policy triggers another drain.
- [Variables-only Restore](../10-save-and-restore.md#variables-only-restore)
  discards the queue. Neither drain nor cancellation occurred. The Host
  must clear its pending Broadcasts from that timeline and account for
  interruption. Existing deferred Verdict rules still apply.

## Public bindings

In the [fields layout](request-pump-binary.md), append Report tag `0x0e`
inside completion frame `0x82`. Keep the existing layout version and tags.
Encode these fields in order.

| Field | Kind | Meaning |
| --- | --- | --- |
| `broadcast` | `text` | The id returned at admission |
| `recipients` | `texts` | All recipient Delivery ids, possibly `[]` |

Both fields must be present and have the declared kinds. Reject a missing
or null list and Nothing in either required slot. Encode zero recipients
as an explicit empty list.
Use existing resource and frame limits. Never truncate or impose a separate
recipient cap.

| Binding | Public representation |
| --- | --- |
| Native TS and TS/WASM | A `Report` variant with `kind: 'broadcast drained'`, `broadcast: string` and `recipients: string[]` |
| Go | `*BroadcastDrained` with `Broadcast BroadcastID` and `Recipients []DeliveryID`. An empty slice is non-nil. |
| Elixir | A string-keyed Report map with the same fields as JSON |
| C | Append `TALK_REPORT_BROADCAST_DRAINED`. The payload holds a `talk_broadcast_id`, a `const talk_delivery_id *` and a `size_t` length. |

Managed bindings return detached data that survives later Pumps. C borrows
the array and id bytes from the owning `talk_reports` until
`talk_reports_release`. Never dereference a zero-length array. Preserve
the C Report union's size and alignment and the stride of Report arrays.
Use the matching header when recompiling C Hosts.

## Reply validation

Validate JSON and binary drain Reports before publishing the completed
batch or settling pending handles from it. Require [canonical ids](../11-the-trace-and-conformance.md#ids)
with a `b` for the Broadcast and a `d` for each Delivery, followed by a
positive decimal integer without leading zeroes. Within one Pump reply,
each Broadcast id may appear in only one drain Report. Each Delivery id
may appear only once across all recipient lists. Other Reports can still
refer to the same ids. Keep no validation history across replies.

If the final reply is unusable, the Core may already have advanced.
Follow the binding's transport failure and instance-loss rules. Publish
no partial batch, infer no settlements and never automatically retry an
admitted operation. This adds no Core Host Error. The existing rules for
[rejecting malformed requests before execution](request-pump-binary.md)
still apply.

## Message Layer

Native TS and C return the Report automatically. On protocol 1, negotiate
`broadcast-drained-v1` through `hello.features` independently of the layout.
A Host must explicitly request the feature and check that the reply
includes it. A probe that only advertises support leaves it disabled.
Without opt-in the reactor omits the Report entirely, preserving all other
Reports and their order. Count only the Reports actually sent. With opt-in,
JSON and [binary frames](binary-frames.md) carry the same Report data.
Only the [fields layout](request-pump-binary.md) uses the Report tag.

Validate the whole feature list before enabling any requested feature.
A malformed or unsupported entry is a protocol error and enables none of
the features in that request.

Once enabled, `broadcast-drained-v1` stays enabled for the Session, even
if later `hello` requests omit it. Before creating or restoring a Group,
new bindings must verify both the actual request and the final
acknowledgement after any fallback. If either lacks the feature, use the binding's existing
required-feature failure path. In Elixir, check the probe and the second exchange.

| Host | Reactor | Result |
| --- | --- | --- |
| Legacy | Legacy | Existing Report stream |
| Legacy | Supporting | Omit the entire new Report, including its contribution to binary list lengths |
| Supporting | Legacy | Fail before Group work through the binding's existing required-feature failure path |
| Supporting | Supporting | Include the Report in every applicable Pump result |
