# Target Holds

This is the normative contract for [chapter 9](../09-embedding.md#target-holds).
[ADR 0206](../../docs/adr/0206-cancelling-work-by-target-skips-script-cleanup.md)
records the rationale. See the [handoff](../../docs/handoffs/2563-target-holds.md) for release status.

## Identity and scope

Each Script Group starts with an empty set of held Host Objects. Membership is by handle identity
within that Group. The Host owns transaction boundaries, nesting, external ids
and their reuse. Repeating a hold adds no depth. A hold neither disposes of the
object nor changes property access, routing, Grant authority or object equality.

Use the [Target](../05-handlers-messages-and-scheduling.md#me-the-target-and-pass)
of the message that starts the Run. Preserve it across rerouting, parent
dispatch, `pass`, parking, rewind and suspension. A message addressed to a
Script, including a Broadcast recipient, targets its owner or Nothing. Nothing
cannot be held. An independent Function Value Run has no message Target.
Synchronous calls within a Run share its eligibility. A captured object, a
Result Target, a Delivery id and a Causal Work root confer no membership.

Each local send, including a Join Member, has its own destination. If a parent
handling A sends to B and waits, holding A leaves B free to run. Cancelling A
abandons the wait and drops B's eventual reply. Cancelling B instead fails the
send to A under the usual reply rules. No control propagates to another Group.

## Group calls

The following methods join the Group's queued calls alongside `Dispose`.
They have its threading, readiness, success and Host error conventions.

| TS | Go | C | Elixir (NorthTalk) |
| --- | --- | --- | --- |
| `holdTarget(o: HostObject): void` | `HoldTarget(o *Object) error` | `talk_hold_target` | `hold_target(group, object)` |
| `releaseTarget(o: HostObject): void` | `ReleaseTarget(o *Object) error` | `talk_release_target` | `release_target(group, object)` |
| `cancelTarget(o: HostObject): void` | `CancelTarget(o *Object) error` | `talk_cancel_target` | `cancel_target(group, object)` |

Go methods have receiver `*Group`. Each C function takes
`(talk_group *g, talk_object *o)` and returns `talk_host_error_code`.
All three accept calls inside a Host callback, including scope, Segment and
Grant lifecycle callbacks. They never reenter the worker or pump the Group.

A handle from another Group is `wrong group`, including a pre-Restore handle.
Holding a disposed object is `invalid value`. Refuse at the call when known.
If an earlier disposal makes a queued hold invalid, report the error at drain
as for a refused `SetParent` and continue. Releasing or cancelling a disposed
object is harmless. A refusal adds no hold or cancellation. Clear any early
block for a hold refused at drain.

## Admission and ordering

Admit each control once in the Group's FIFO input order and signal readiness.
At its position in the next input drain, before due timers and turns:

1. `holdTarget` adds the object to the held set.
2. `releaseTarget` removes it. Work keeps its place and becomes eligible
   subject to other scheduling rules. Releasing an unheld object does nothing.
3. `cancelTarget` cancels all work then outstanding for that Target, even
   without a prior hold, and removes the hold. An empty sweep is valid.
   It imposes no restriction on subsequent work.

**Inside a Pump.** In addition to that FIFO effect, admission of a hold or
cancellation during a Pump immediately blocks new Segments for its Target.
The block lasts until that input drains. It applies even during the drain of
an earlier batch. No callback extends the current batch. A release has no
early effect. An earlier input cannot clear a later pending block. This rule
is equivalent to testing membership in the held set or the existence of any
such undrained block. Only a hold already in force at the FIFO position
of a disposal triggers that disposal’s cancellation rule.

The Core checks before selecting a message for routing or observation, before
testing a waiting observer and before starting a Segment, including cleanup.
Admission and each such choice have a definite order. A crossing already in
progress finishes under the usual indivisible property and lifecycle rules.
A control admitted by its callback applies before the next choice, even with
no intervening Host crossing. A concurrent callback's control takes effect at
admission, independent of when the Host began its asynchronous work.

| Inputs in admission order for A | Result |
| --- | --- |
| Hold, release, hold inside one Pump | Blocked immediately and still held after the drain |
| Cancel, hold | Earlier work ends and A remains held |
| Hold, cancel | Earlier work ends and A is released |
| Deliver X, cancel, deliver Y | X is cancelled if outstanding. Y survives that cancellation |
| Cancel inside a callback, then a Script sends to A in the same Pump | The send cannot dispatch and is included in the next drain's cancellation |

An earlier terminal outcome stands. For permanent exclusion that also lets surviving Runs read the object as Nothing, use [Target Retirement](target-retirement.md). Otherwise a Host wanting permanent exclusion keeps
the hold through disposal. At disposal of a held object, first apply the
existing owner Stop, if any, then cancel remaining work for the Target across
the Group and clear its hold, all within that input. No turn intervenes.
Unheld disposal keeps its existing semantics.

## Scheduling

Ordinary admission, mailbox depth, Persistent State limits and accounting
include held work. Do not dispatch, observe, charge dispatch Fuel for, or move
a held message. Walk its Message Path when it becomes eligible. Within each
Script's FIFO work queue select the first eligible item, skipping blocked
items in place. A held ready Run retains its position. Newly ready Runs join
as usual. Release neither requeues work nor repeats dispatch or a Segment.

If A changes parent while held, its message remains in the old mailbox.
Stop or Reload of the old Script can still discard it under the usual
mailbox rules. Release alone leaves it there. When selected for dispatch,
a surviving message follows the current Message Path and transfers to the
tail of the new receiver's mailbox if the nearest Owning Script changed.

A Fuel Slice or Group cap can interrupt an already started Segment. That
Segment, including already started cleanup, continues before any other work
of its Script across as many Pumps as needed. A hold alone cannot interleave
another Run into it. If cancellation drains while it is unfinished, roll it
back before any further instruction. If it ended first, preserve its committed
effects and cancel only outstanding work.

**Shared clauses limit independent progress.** Held Runs still count for
`, queued`, `, dropping` and `, replacing`. If A occupies a parent's
`, queued` clause, B can dispatch but parks in that clause until A ends.
Releasing A alone does not promote B. Other clauses remain eligible. A
parked Run keeps its clause position. Promotion follows the usual rules
even if the promoted Run is held. Ordinary cancellation abandons pending
calls as usual, but a new cleanup Segment waits for release. Target
cancellation discards that pending cleanup. Stop, Reload, Library replacement
and rewind keep their existing authority and outcomes. Any retained or
rewound message remains subject to its Target Hold.

A held `wait for` observer skips each incoming observation entirely. It
spends no test Fuel, captures no event and cannot seal a Decision. Never
replay missed observations. Release preserves the subscription. If the
only `ready` was dispatched to B during A's hold, A's `wait for ready`
without a timeout can remain suspended indefinitely. A later matching
message after release can still wake it. Broadcast interest and recipient selection stay
unchanged. A message held before dispatch has not yet been observed by anyone.

Continue settling answers, failures, Join Members, charges, abandonment and
timers in ordinary Pump order. Hold no Host clock and extend no deadline.
Keep a settled result until resume or cancellation. A blocked continuation
alone is neither runnable work nor a reason to signal readiness repeatedly.
Include a held wait's deadline until it fires or the wait ends. With only
blocked work, no outstanding slice interruption and no other reason to stop,
return `idle`. Release wakes a sleeping driver through normal input readiness.

## Terminal outcomes

At a cancellation's FIFO position, select matching outstanding Runs and
messages before ending any of them. Visit Runs in Group start order, then
queued messages in Script load order and mailbox order. Promotion or reply
delivery during the sweep cannot escape selection or cause a second ending.
Inputs later in the batch have not yet joined the mailboxes.

For each Run follow [ordinary cancellation](../06-errors-and-limits.md#cancellation-and-stop)
through scope abandonment, rollback of any unfinished Segment and abandonment
of pending calls, including Join Members. Apply the existing
[effect failure rules](scoped-effects.md#automatic-abandonment). Run no
Script instructions, including `finally`, and create no cleanup Segment.
Keep prior Fuel and allocation charges. A late answer, timer, reply or wakeup
cannot revive the Run. Pending Host work receives the usual abandonment
notification once. Completed immediate effects and sends to other Targets stand.

| Work | Ordinary successful cancellation result |
| --- | --- |
| Started Run | One `run end` with its Run id and outcome `cancelled` |
| Host Delivery still queued | One `run end` with delivery id, any broadcast id, outcome `cancelled` and no Run or Handler |
| Queued internal send | Remove it without inventing a Delivery or Run. Fail any outstanding reply as below |
| Request or waiting sender | `send failed` with reason `cancelled`, once |
| Open Decision | Undecided with outcome `cancelled`, omitting the Run id if none started |
| Sealed Decision | Keep its Verdict even when cancelling its continuing Run |

Keep the ordinary report and Trace order for each terminal outcome. Settle
each Broadcast recipient separately. The aggregate waits for all recipients
and retains veto precedence over undecided. A prior terminal action wins,
including Stop of the owner on disposal. Update Run Accounting and Causal
Work as for cancellation. Skipping work leaves it live or queued, and
cancellation does not increment lifecycle discard counts.

## Inspection and Message Layer

`Inspect` lists each effectively blocked Target once, including early blocks
awaiting drain, ordered by Object Kind then id in Unicode code-point order.
It does not drain inputs. An ordinary hold queued between Pumps first appears
when drained. Runs and mailboxes retain their ordinary views.

- TS adds `heldTargets?: [kind: string, id: string][]` to `Inspection`.
- Go adds `HeldTargets []ObjectRef` to `Inspection`.
- C appends `const talk_object_ref *held_targets` and `size_t held_targets_len`
  to `talk_inspection`, borrowed for the inspection's lifetime.
- The Message Layer adds optional `heldTargets` to the `inspection` view,
  a list of two-text arrays `[kind, id]`. Omit the TS and wire field when
  empty. Other bindings return an empty collection or zero count.

Negotiate `target-holds-v1` through `hello.features` with
[`paused-inputs-v1`](paused-crossing-inputs.md). Requesting the former
without the latter is a protocol error. Only advertise support when all three
controls work during an open need and inspection preserves the field.
An adapter must verify support before admitting a control. An unnegotiated
control is a protocol error with no mutation. Never emulate support by waiting
until the worker returns. A Group restored with effective holds or queued
target controls requires the feature on its Message Layer connection.

| Message | Request beyond the usual ref and Group | Success |
| --- | --- | --- |
| `hold-target` | `object` as for `dispose` | Empty |
| `release-target` | `object` as for `dispose` | Empty |
| `cancel-target` | `object` as for `dispose` | Empty |

All three join the same-Group paused input allowlist with distinct refs.
An acknowledgement confirms admission only. Preserve FIFO order across
ordinary, paused and [inline](inline-inputs.md) admission. Controls from the
terminal `pumped` record belong to the following Pump. The controls use the
same framing as `dispose`, including under binary frames. No new fields
envelope tag or Report kind is needed. An asynchronously launched Operation
must obtain admission before the next scheduling choice to affect it.
Starting a task or buffering a frame locally supplies no such guarantee.

## Save and Restore

Extend [save format](../10-save-and-restore.md#the-save-format) version 5
to **6**. Version 6 readers retain the existing readers for versions 1–5,
which have no holds or target inputs. Writers emit version 6. Never write
a hold as an optional section an older reader can skip.

| Location | Ordered extension |
| --- | --- |
| `object` record, after `owner of` | `held: bool` for membership after drained inputs |
| `input` union, tag 12, `hold target` | `object: ref`, `blocked: bool` |
| `input` union, tag 13, `release target` | `object: ref` |
| `input` union, tag 14, `cancel target` | `object: ref`, `blocked: bool` |

Each reference names an entry in `objects`. Zero and out-of-range references
are `invalid save`. The `blocked` bit records whether this input already
blocks execution through in-Pump admission. Preserve even redundant inputs
in FIFO order. Both extensions enter the State Fingerprint through their
required sections. Neither changes the Group Fingerprint. A hold alone does
not prevent Save. All existing live-effect refusals still apply.

Full and Partial Restore preserve holds, pending controls and early blocks
on restored handles. Apply ordinary Partial Restore discard rules first.
Variables-only Restore retains drained holds with the objects and discards
undrained controls and their early blocks with the input queue. The Host
restores its own corresponding transaction state. Restore never revives
a discarded Run or a Host future.

If a held object resolves as disposed, keep its held bit until the first
Pump. Before ordinary input drain, cancel its remaining work and clear the
bit, in inspection order for multiple such objects. This pair of bits also
survives another Save before that Pump. An already admitted cancellation
still sweeps outstanding work if resolution disposed its Target. A queued
hold on an object disposed by resolution follows the ordinary drain refusal
rule. No Script code runs during Restore.

## Trace and replay

Extend the [Trace catalogue](../11-the-trace-and-conformance.md) with these
Host Inputs. They have no positional ids. Keys appear in the order shown.

| Record | Keys | Placement |
| --- | --- | --- |
| `hold-target` | `object` (value), optional `blocked=yes` (word) | Ordinary FIFO input |
| `release-target` | `object` (value) | Ordinary FIFO input |
| `cancel-target` | `object` (value), optional `blocked=yes` (word) | Ordinary FIFO input |
| `block-target` | `object` (value), `action` (word, `hold` or `cancel`) | In-Pump blocking point only |

The object uses the Host Object display form. Write one `block-target` per
successful early admission, even if already held. Write it after the
triggering crossing record and its indivisible acknowledgements, or at the
scheduling boundary where a concurrent admission is observed before the
next selection. Preserve receipt order at the same boundary. The later
queued line carries `blocked=yes` exactly for that admission. A refused
call uses the existing input and `refused` pair without an early block.
A hold refused at drain follows the placement of a refused parent change.

For example, a callback releasing A and then holding it again produces
these lines, with unrelated records omitted:

```text
> block-target object=<object item "A"> action=hold
> release-target object=<object item "A">
> hold-target object=<object item "A"> blocked=yes
```

The first line records only the early effect. During replay apply that block
at the recorded point and match its FIFO input in admission order by action
and object. The queued line supplies the position relative to other inputs,
never a second admission.

If a successful explicit Save captures pending target controls, write its pending
FIFO batch immediately before the `save` line, in order, including earlier
ordinary admissions. Write each queued input once, even across repeated
saves and a subsequent drain. Replay queues that batch before saving.
Restoring that save restores the queued inputs and block bits without
admitting or tracing them again. For an injected round-trip in a conformance
replay, the runner retains the original pending lines at their original drain
position, suppressing the injected flush along with the hidden Save records.

A Trace ending before drain may leave
blocks outstanding. Do not infer a release from a Pump ending. Use existing
`abandon`, `run`, `decided`, lifecycle and accounting records, with no
synthetic Stretch for skipping or cancelling suspended work. The `vars`
Trace output remains Script Variables only.
