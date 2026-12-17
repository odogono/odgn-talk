# Causal Work cancellation

This is the normative contract for [chapter 9](../09-embedding.md#causal-work-cancellation).
[ADR 0210](../../docs/adr/0210-cancelling-causal-work-between-pumps.md) explains
the choice of ancestry and timing. The [handoff](../../docs/handoffs/2596-causal-work-cancellation.md)
tracks implementation and release status.

## Group call

A Host can end outstanding work from several admissions in one synchronous
worker call between Pumps. The Host tracks which admissions belong to its
transaction and decides when to call. A successful call returns ordered
Reports and the next deadline. It takes no Clock reading, fires no timers,
spends no Fuel or allocation and executes no Script instructions.

| Binding | Group operation | Result |
| --- | --- | --- |
| TS native and WASM | `cancelCausalWork(ids: readonly string[])` | `CancelCausalWorkResult` with `reports: Report[]` and `nextDeadline?: bigint` |
| Go | `func (g *Group) CancelCausalWork(ids []string) (CancelCausalWorkResult, error)` | `Reports []Report` and `NextDeadline time.Time` |
| C | `talk_host_error_code talk_cancel_causal_work(talk_group *g, const talk_id *ids, size_t len, talk_cancel_causal_work_result *out)` | `talk_cancel_causal_work_result` with `bool has_next_deadline`, `int64_t next_deadline_seconds`, `int32_t next_deadline_micros` and caller-owned `talk_reports *reports` |
| Elixir | `NorthTalk.cancel_causal_work(group, ids)` | `{:ok, %{reports: reports, next_deadline: deadline}}` |

Use each binding's ordinary worker errors and Pump deadline units and absence
convention. Go callers convert Delivery and Broadcast ids to strings. C borrows
the array for the call and permits a null array at length zero. Release returned
Reports with `talk_reports_release`. Elixir takes a list of strings. Preserve
the Group owner's ordinary pending-handle settlement and Report forwarding.

Apply [worker serialization and reentry](../09-embedding.md#threads-and-the-input-queue),
including `reentrant call` from callbacks during cleanup. The worker returns
after Host lifecycle work and settlement. A Host needing exclusive control
over transaction boundaries must drive the Group manually.

## Selection

1. Check every id against the [Delivery and Broadcast spellings](../11-the-trace-and-conformance.md#ids).
   Use `d` or `b` and a positive decimal integer without leading zeroes.
   Malformed ids give `invalid value`. Then check for
   [unknown broadcast ancestry](#save-and-restore). Either error refuses
   the whole call before mutation, Host cleanup or accounting publication.
2. At one boundary with input admission, select the union of outstanding
   work for the entire batch before ending any of it. Duplicates, overlap
   and argument order have no effect on the sweep. An empty batch or a
   well-formed id with no work succeeds. A finished root and an unassigned
   id both contribute no terminal Report. The result describes work ended
   by the sweep and has no per-id match counts. No id reserves future work.
   Ids are local to a Group timeline. Restore the Host's tracking alongside
   the Snapshot and discard ids acquired later. For example, a new Delivery
   can reuse `d7` after Restore. Passing the old `d7` would cancel the new
   work because the two strings are indistinguishable.
3. A Delivery id selects every live Run and queued message with that
   [Root Delivery](../09-embedding.md#run-accounting), across the whole
   Script Group. Include undrained Deliveries, Requests, Decisions and Host
   Function Value calls, mailbox messages, and ready, suspended, parked,
   held and preempted Runs. Include descendants even after a parent has ended,
   its reply has settled or its caller has timed out. Message Path forwarding,
   rewind, detached sends, waited sends, Join Members, foreign Function Value
   calls and implicit error Handlers retain their ordinary ancestry.
4. A Broadcast id selects its undrained input, or every recipient root and
   its descendants after drain. Each recipient's own delivery id selects
   just that root. Never select recipients merely to cancel a Broadcast.
5. A Run observing a message through an existing `wait for` keeps its own
   root. New Host Deliveries, including callbacks, Notifications and timer
   Deliveries, have independent roots. Waking a suspended Run by deadline
   or answer preserves that Run's root. Membership never propagates to a
   different Group or follows a shared Target, Script or Grant.

## Sweep and settlement

Visit selected Runs in Group start order, then selected mailbox messages
in Script load order and mailbox order, then selected undrained inputs in
admission order. Keep the selection fixed across promotions, replies and
Host callbacks. Each item ends at most once. Preserve a terminal outcome
that already took effect. An undrained control, even an earlier Stop,
has no priority over this worker. Preserve the relative order of surviving
inputs and messages, all Target Holds and all unrelated waits and replies.

Remove selected inputs before they can dispatch or be observed, releasing
their mailbox reservations in this call. Remove selected Runs from scheduling,
clause queues and waits. Follow [Target cancellation's terminal rules](target-holds.md#terminal-outcomes)
for rollback, abandonment, promotion and settlement, without changing any
Target's lifetime or hold. Roll back an unfinished Segment, including a
preempted one. Abandon pending calls, Join Members and live scopes once.
Skip pending Script cleanup and run no `catch`, `finally` or error Handler.
Keep prior charges, committed Segments and completed immediate effects.
No late reply, answer, failure, wakeup or timer can revive cancelled work.

| Work | Ordinary terminal observation |
| --- | --- |
| Started Run | One `run end` with its Run id and outcome `cancelled` |
| Queued Host Delivery | One `run end` with delivery id, any broadcast id and outcome `cancelled`, without Run or Handler |
| Queued internal message | Remove without inventing a Delivery or Run id. Any sender still waiting shares the root and its wait is abandoned in this sweep |
| Outstanding Host Request or Function Value call | `send failed` with reason `cancelled`, once |
| Open Decision | `undecided` with outcome `cancelled`, omitting a Run id if none started |
| Sealed Decision | Preserve its Verdict, even if a continuing Run ends here |
| Broadcast after recipient selection | Settle each affected recipient separately. Retain sealed ballots and unaffected recipients. Aggregate once all ballots settle, with veto precedence |
| Broadcast before recipient selection | One `broadcast cancelled` Report with `broadcast` set to its id. For a Broadcast Decision immediately follow it with `decided` for that id, verdict `undecided` and empty veto and undecided lists |

An undrained Broadcast acquires neither a recipient delivery id nor an
accounting root. A Broadcast Decision actually drained to zero recipients
keeps its ordinary allowed Verdict. A continuing descendant cannot reopen
a settled future. Settle outstanding handles by the end of this call.
If the Host has released its observation of a result, report the terminal
outcome without recreating the handle.

Return Reports in occurrence order and append the ordinary
[Run Accounting tail](../09-embedding.md#run-accounting), including previously
unreported admissions even on an empty batch. Cancelled Runs are `terminal`.
Do not emit `run discarded` or increase `discardedMessages` for cancellation.
Report zero live Runs and zero queued messages for every newly finished root,
including one removed before dispatch. Do not repeat these observations
at the next Pump.

### Host callbacks and failure

Apply the [lifecycle rules outside a Pump](scoped-effects.md#lifecycle-outside-a-pump)
using the Group's last Clock. Inputs admitted during cleanup remain outside
the selection even if their newly assigned ids occur in the batch. Preserve
queued answers and [metering requests](metered-operations.md#asynchronous-authorization).
A charge for an abandoned call settles `inactive` in the Pump that drains it.
While the charge remains unresolved, Save returns `effects pending`.
Cancellation itself is complete. A Host that needs a Snapshot can retry
Save after its next ordinary in-transaction Pump drains the charge and all
other [Save conditions](../10-save-and-restore.md#saving) hold.

Failed scope abandonment reports `effect failure`, disables the affected
named Grant and continues cleanup. Retain the cancellation outcome. Any
unsuccessful participant rollback invokes the existing fatal stop with
reason `effect state unknown`, including for unrelated Scripts. Return the
failure, Stop and accounting reports in this call. Never retry rollback.
A validation refusal has no such effects.

### Deadline and readiness

Compute the next deadline as [Pump](../09-embedding.md#the-pump-and-the-group-fingerprint)
would from surviving waits, including held waits, Join Members and call
limits, against the last Clock reading. Preserve absolute deadlines.
Removing the earliest or last deadline immediately changes the result.

Promote surviving parked Runs under ordinary clause and Target Hold rules.
Signal readiness if cancellation makes surviving work runnable. Only a
subsequent Pump can execute it. Cancellation alone never requests a Pump.
Automatic drivers refresh or disarm their timer, ignore stale wakeups,
preserve independently scheduled work and schedule newly runnable work.
If a Host cancels inside a driver's post-Pump callback, the older Pump
result cannot overwrite the newer deadline.

## Message Layer

Negotiate `cancel-causal-work-v1` through `hello.features` together with
[`paused-inputs-v1` and `abandoned-before-needs-v1`](paused-crossing-inputs.md).
A request missing either dependency or an unnegotiated operation is a
protocol error without mutation. Verify support before relying on the call.
Never emulate it by pumping or by cancelling a Target.

If the reactor lacks the feature, the binding refuses the call before
sending it. TS/WASM throws an `Error` naming `cancel-causal-work-v1`, Go
returns an unsupported-feature error naming it, and Elixir returns a
`NorthTalk.HostError` with code `incompatible core`. These adapter failures
leave the Group unchanged and add no Core Host Error codes.

| Message | Request beyond the usual ref and Group | Success |
| --- | --- | --- |
| `cancel-causal-work` | `ids` array of texts | `reports`, optional `nextDeadline`, `abandoned`, `trace`, optional `ready: true` when surviving work became runnable |

Use the ordinary protocol 1 JSON worker exchange, including when the
Request/Pump fields envelope is enabled. No binary worker layout is added.
The general [binary frame rules](binary-frames.md) still apply on connections
that switch every frame. Service interim lifecycle needs and paused inputs
as for Reload. Publish abandonment notices before subsequent needs, once.
The worker itself never joins the paused input allowlist. Adapters propagate
readiness without pumping inline.

Add Report `broadcast cancelled` with one required text field `broadcast`
to the [Report catalogue](request-pump-binary.md). Use tag `0d` and preserve
existing tags. It occurs only in this worker's result. TS uses
`{kind: "broadcast cancelled", broadcast: string}`, Go `BroadcastCancelled`
with `Broadcast BroadcastID`, and C appends `TALK_REPORT_BROADCAST_CANCELLED`
with a `talk_broadcast_id` payload. Use the ordinary Elixir Report mapping.

## Save and Restore

Version 8 writers extend [chapter 10's sections](../10-save-and-restore.md#sections)
in tag order using the existing list and `uint` encodings. Version 8 readers
retain support for versions 1–7.

### 16. Broadcast ancestry (required)

| Ordered field | Encoding | Meaning |
| --- | --- | --- |
| Associations | List of pairs of uints, root then Broadcast | One per active recipient root, ascending root id, including roots with only descendants left |
| Legacy ceiling | uint | Last drained Broadcast id from a legacy save, or zero without uncertainty |
| Known complete | List of uints | Broadcast ids at or below the ceiling whose complete recipient membership was available at migration |
| Uncertain roots | List of uints | Active legacy roots that could belong to an unidentified Broadcast |

Record known associations only. A root is active while live Runs or queued
messages remain. Keep the association through forwarding, rewind and ending
the original recipient. Remove it when the root finishes. Encode id lists
in strictly increasing order. Reject duplicate roots, zero or out-of-range
ids, inactive roots, contradictory direct evidence, associations to undrained
Broadcasts and overlapping known and uncertain roots as `invalid save`.
The ceiling cannot exceed the saved Broadcast counter. Known complete ids
must be at or below it. With uncertain roots, at least one candidate must
remain. Without uncertain roots the ceiling and known complete list must
be empty.
The section affects the State Fingerprint and leaves the Group Fingerprint
unchanged.

On reading versions 1–7, recover known membership from direct recipient
Deliveries and open Broadcast Decision parts. Direct non-Broadcast Deliveries
also establish their origin. Set the legacy ceiling to the old Broadcast
counter minus the number of undrained Broadcast inputs. Those inputs form
the unexpanded suffix in admission order. Put the ids of saved open Broadcast
Decisions in the known complete list, since all their recipient ids are
available. Retain any remaining active roots lacking direct evidence as
uncertain if any candidate remains. A known recipient alone cannot rule
out a detached sibling. Do not guess from delivery id order.

While uncertain roots survive, a selection naming a Broadcast at or below
the ceiling outside the known complete list fails with Host Error
`unknown broadcast ancestry`. Delivery ids, identifiable queued Broadcasts
and new Broadcasts remain usable. Keep this information across re-save.
When no uncertainty remains, clear both lists and zero the ceiling.
Full Restore preserves membership. Partial Restore applies its ordinary
discards and retains surviving roots. Variables-only Restore clears ancestry
and keeps its existing deferred Decision rules. Restore never recreates a
Host future.

### 17. Recorded inputs (optional)

Store one `uint` counting the surviving input queue prefix already recorded
under [Trace and replay](#trace-and-replay). Omit at zero. Reject zero in a
present section or a count exceeding queue length. Preserve it through
Save and Restore independently of whether a Trace sink is attached.
Removing a recorded input shortens the prefix. Variables-only Restore
clears it with the queue.
This observation metadata stays outside the State Fingerprint. For older
saves use the existing pending Target control recording rules.

## Trace and replay

Add Host Input `cancel-causal-work` with no positional id and one required
`ids` key of kind `value`, a list of texts in supplied order, including
duplicates. Add output `broadcast-cancelled` with the Broadcast id as its
sole positional id, at the matching Report. Use ordinary lifecycle, `run`,
`decided` and failure records. Accounting adds no Trace records.

Before a successful worker input, write all previously unwritten pending
inputs in admission order, including survivors. Never drain them to record
them. An undrained Broadcast omits recipients. Surviving Broadcasts select
recipients only at actual drain. Replay computes them there. Remember the
recorded prefix of the surviving queue and never write those admissions
again, including across repeated cancellations, saves and restores.
Callback admissions belong to the subsequent queue. Follow the ordinary
input and `refused` rule on validation failure, leaving the prefix unchanged.
Apply the [injected round-trip rules](target-holds.md#trace-and-replay) for
hidden conformance saves. No synthetic Pump, Clock reading or Stretch appears.

For example, the first Delivery survives this cancellation. The input lines
are shown without their resulting output records.

```text
> request d1 to=bell message=slow
> deliver d2 to=bell message=leak
> cancel-causal-work ids=["d2"]
```
