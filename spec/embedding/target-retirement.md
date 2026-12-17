# Target Retirement

This is the normative contract for [chapter 9](../09-embedding.md#target-retirement).
[ADR 0207](../../docs/adr/0207-a-retired-target-refuses-sends-and-reads-as-nothing.md)
records the rationale. See the [handoff](../../docs/handoffs/2573-target-retirement.md) for release status.
It extends the [Target Hold contract](target-holds.md), whose admission,
blocking and cancellation rules apply unless this contract says otherwise.

## Retired objects

A retired object is a disposed Host Object with a retired bit. Every
disposal rule applies to it unless this contract changes the rule.
`isDisposed(o)` returns true, Message Paths skip it, and its handle keeps its
id, Object Kind and equality. Retirement never frees its id: making another
object with the same Object Kind and id is still `duplicate object id`.
Retirement is permanent. No call makes a retired object live again or clears
its retired bit.

## Group call

`retireTarget` joins the Group's queued calls alongside the Target Hold
controls, with their threading, readiness, success and Host error conventions.
It is accepted inside a Host callback, including scope, Segment and Grant
lifecycle callbacks. It never reenters the worker or pumps the Group.

| TS | Go | C | Elixir (NorthTalk) |
| --- | --- | --- | --- |
| `retireTarget(o: HostObject): void` | `RetireTarget(o *Object) error` | `talk_retire_target` | `retire_target(group, object)` |

The Go method has receiver `*Group`. The C function takes
`(talk_group *g, talk_object *o)` and returns `talk_host_error_code`.

A handle from another Group is `wrong group`, including a pre-Restore handle.
Retiring a disposed object is valid. It sets the retired bit, and its
cancellation sweep is usually empty. Retiring an already retired object, or
queueing a second retirement before the first drains, has no further effect
beyond its Trace input. Holding a retired object is `invalid value`, as for
any disposed object. Releasing or cancelling one is harmless.

## Admission and draining

Admit `retireTarget` once in the Group's FIFO input order and signal readiness.
Inside a Pump, admission immediately blocks new Segments for its Target, as an
[in-Pump cancellation](target-holds.md#admission-and-ordering) does, until the
input drains. The block counts in `heldTargets` until then.

At its FIFO position in the next input drain, perform these steps within that
input, with no turn between them:

1. If the object owns a Script, stop it with reason `owner disposed`, as
   disposal does.
2. Cancel all remaining work for the Target across the Group, by the
   [Target cancellation rules](target-holds.md#terminal-outcomes). No Script
   instruction runs, including `finally`.
3. Clear any hold on the object.
4. Mark the object disposed, if it is not already, and retired.

Only step 2 is specific to the Target. The Stop in step 1 discards every Run
in the owner's Script, including a child's Run whose message climbed to it,
and drops every message in that Script's mailbox. Its `stop` report lists
them, and their waiting senders and Requests fail with `send failed`, reason
`stopped`, as for any Stop. Step 2 then reaches only work that survived the
Stop, such as a message for A queued in a live ancestor's mailbox, and ends
it `cancelled`. A prior terminal outcome stands.

Until the retirement drains, the object is not retired. Reads before the drain
call the Host as usual, so the Host must keep its getters valid for the
object until the Pump that drains the retirement has started. A Segment already
executing when the retirement is admitted follows the Target Hold rule for an
unfinished Segment at cancellation.

| Inputs in admission order for A | Result |
| --- | --- |
| Deliver X, retire, deliver Y, with A owning a Script | X is dropped by the owner Stop and listed in its `stop` report. Y is refused at drain with `target retired` |
| Deliver X, retire, deliver Y, with A's messages routed to an ancestor | X ends `cancelled` if outstanding. Y is refused at drain with `target retired` |
| Retire inside a callback, then a Script sends to A in the same Pump | The send cannot dispatch and is cancelled when the retirement drains |
| Hold, retire | Earlier work ends, A is released and retired |
| Retire, hold | A is retired. The hold is refused at drain with `invalid value` |
| Dispose, retire | A is disposed, then retired |
| Retire, dispose | A is retired. The disposal does nothing more |

## Reads and changes

Once retired, outside Guards:

- **Properties.** `the k of o`, `o's k` and `the optional k of o` for any key
  other than `id` give Nothing without calling the Host. Charge the
  [`property` rate](../08-the-abstract-machine-and-the-cost-model.md#keys-properties-and-chunks) for a
  Nothing result. Do not pay the property's declared `get_cost`. `the id of o`
  still gives the Core-held id. A Built-in property other than `elements`
  keeps its existing rule.
- **Elements.** On an Object Kind with a collection, a reference or count
  first applies its selector checks in the existing order and pays its base
  rate. Then `element s of o` gives Nothing and `the number of elements of o`
  gives 0, and `the elements of o` gives `[]`. None of these calls `Count`,
  `At` or `Find`, or pays a callback's declared cost. A fractional selector
  still raises `wrong kind`. A receiver whose Object Kind has no collection
  still raises `out of domain`.
- **Changes.** `set` of a property, and any other change through the handle,
  raises `object gone`, as for a disposed object.
- **Script sends.** A `send` to the object raises `object gone`, as for a
  disposed object, including a send through a captured handle and a Join
  Member.

Guards keep their existing rules: they read only the id, and a non-`id`
property read there still raises `wrong kind`. A Whose Clause and an ordinary
function follow the rules above.

## Host sends

`Deliver`, `Request` and `Decide` addressed to a retired object are refused
with the Host error `target retired`. Unlike a disposed object that isn't
retired, the Delivery never routes to an ancestor's Owning Script.

- **Known at the call.** If the object is already retired when the call is
  made, refuse it at the call, with no delivery id.
- **At drain.** A Delivery, Request or Decision queued after a retirement
  of its Target in FIFO order is refused at drain, like a
  [queued parent change](../09-embedding.md#host-objects). It starts no Run and
  joins no mailbox. The Pump adds a Host-error report with code
  `target retired` and `delivery`, the id the call returned, so a Host with
  several pending Requests or Decisions can reject the right one. That
  Request or Decision rejects with the Host error. Others in the same batch
  stay pending. A Delivery queued before the retirement drains first and is
  then ended by the owner Stop or the sweep, as
  [above](#admission-and-draining).

This is the only drain-time exception to [mailbox admission](../09-embedding.md#deliveries).
[Causal Work cancellation](causal-work-cancellation.md) can remove a Delivery before drain.

A Broadcast is addressed to Scripts, so retirement never refuses one. A
retired handle passed as an argument is an ordinary value.

## Save and Restore

Extend the [save format](../10-save-and-restore.md#the-save-format) to
version **7**. Version 7 readers retain the readers for versions 1–6, which
have no retired objects or retirement inputs. Writers emit version 7.

| Location | Ordered extension |
| --- | --- |
| `object` record, after `held` | `retired: bool` |
| `input` union, tag 15, `retire target` | `object: ref`, `blocked: bool` |

A retired object always has its disposed bit set; a save with `retired` and
not `disposed` is `invalid save`. Zero and out-of-range references are
`invalid save`. Both extensions enter the State Fingerprint through their
required sections. Neither changes the Group Fingerprint.

Full and Partial Restore preserve retired bits, pending retirements and their
early blocks. Variables-only Restore keeps retired bits with the objects and
discards undrained retirements and their early blocks with the input queue.
A resolver cannot make a retired object live. It is disposed in the save, so,
as for any saved disposed object, the Core doesn't call the resolver for it,
and it stays disposed and retired without being listed in the restore reply's
`disposed`. If a pending retirement's
object resolves as disposed, the retirement still drains and retires it.

## Trace and replay

Extend the [Trace catalogue](../11-the-trace-and-conformance.md) with this Host
Input. Keys appear in the order shown.

| Record | Keys | Placement |
| --- | --- | --- |
| `retire-target` | `object` (value), optional `blocked=yes` (word) | Ordinary FIFO input |

An early admission writes `block-target object=… action=retire` under the
[Target Hold placement rules](target-holds.md#trace-and-replay). The later
queued line carries `blocked=yes` exactly for that admission. Retiring an
already retired object is never an early admission. The step 1
Stop and step 2 sweep write their ordinary records. A stale read writes its
ordinary records with no Host crossing. A conformance case covers a mixed
batch: two Requests to different Targets, with only the second refused at
drain, and the first still pending afterwards.

A Host send refused at the call writes its input and a `refused` record with
code `target retired`. One refused at drain keeps its queued-input placement
before `> pump`, and its `refused` record appears after `> pump`, in drain
output order, before any Stretch.

## Message Layer

Negotiate `target-retirement-v1` through `hello.features`. Requesting it
without [`target-holds-v1`](target-holds.md#inspection-and-message-layer) is a
protocol error. An unnegotiated `retire-target` is a protocol error with no
mutation.

| Message | Request beyond the usual ref and Group | Success |
| --- | --- | --- |
| `retire-target` | `object` as for `dispose` | Empty |

It joins the same-Group paused input allowlist with a distinct ref and uses
the same framing as `dispose`, including under binary frames. An
acknowledgement confirms admission only. `deliver`, `request` and `decide`
replies carry the Host error `target retired` in their ordinary Host error
form. The `host error` Report gains an optional `delivery` text field after
`detail`, present only for a drain-time refusal of a Delivery, Request or
Decision. A Group restored with retired objects or a pending retirement requires
the feature on its Message Layer connection.
