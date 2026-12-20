# Batch Reload

This is the normative [chapter 9](../09-embedding.md#batch-reload) contract
for replacing Scripts in one live Group between Pumps.
[ADR 0213](../../docs/adr/0213-batch-reload-preserves-every-live-run.md)
gives the rationale. The [handoff](../../docs/handoffs/2617-batch-reload.md)
links the shared replay cases and release checks.

A Host may review a proposed change while play continues. It prepares the
reviewed change, commits its own transaction and publishes, or aborts after
definite non-commit. The Group remains the same object throughout, including
its Script handles and original callers. No phase drives a Pump, executes a
Run, reads the Clock, fires a timer, drains input or spends Script Fuel.
Validation evaluates [load-time initialisers](#initialisers) in isolation.

## Group operations

These are the target operations in each binding. A prepared handle belongs
to exactly one attempt on one live Group. In TS and Go the two resolution
methods below are on that handle. In Elixir and C pass it as the first
argument. The remaining operations take the Group.

| Operation | TS native and WASM | Elixir | Go | C |
| --- | --- | --- | --- | --- |
| Review candidates | `preflightReload` | `preflight_reload` | `PreflightReload` | `talk_preflight_reload` |
| Prepare plan and attempt id | `prepareReload` | `prepare_reload` | `PrepareReload` | `talk_prepare_reload` |
| Query by attempt id | `reloadAttempt` | `reload_attempt` | `ReloadAttempt` | `talk_reload_attempt` |
| Publish | `publish` | `publish` | `Publish` | `talk_publish_reload` |
| Abort | `abort` | `abort` | `Abort` | `talk_abort_reload` |
| Release a resolved outcome by id | `releaseReloadAttempt` | `release_reload_attempt` | `ReleaseReloadAttempt` | `talk_release_reload_attempt` |

C Hosts call `talk_release_reload_plan`. Elixir Hosts call
`release_reload_plan/1` for a discarded preview or a plan they will not
reuse after abort. The Elixir owner releases stale and published plans.
TS and Go manage plan lifetime internally. Message Layer adapters send
`release-reload-plan` when they no longer need the plan. Releasing an
attempt leaves its plan alone.

Use [worker serialization](../09-embedding.md#threads-and-the-input-queue).
Preflight and preparation each observe a Quiescent Group at one boundary
with input admission, including before the first Pump or after a sliced
Pump. Worker reentry from a callback is `reentrant call`. A Group stopped by
fatal effect uncertainty refuses changes with `effect state unknown`.

Return structured results. Preflight returns findings and either `ready`
with a plan or `refused` without one. Preparation returns `prepared` with
the handle, final findings and carried state, or `stale` with the changed
evidence and no reservation. Query returns the prepared result or the
retained terminal outcome. Publication returns `published` with changed
Script names and Reports in load order. Abort returns `aborted`. Release
acknowledges removal. Use the binding's operational error channel for
`reload busy`, invalid handles, unsupported features and resource or transport
failures. Never substitute empty findings for a failed read.

## Reload Preflight

Each candidate names an existing Script and supplies one complete source.
Preserve the exact source scalar sequence. Detect duplicate names before
building a lookup table. Unknown or repeated names refuse the batch. An
omitted Script stays untouched. The Host cannot change owners, well-known
objects, Grants, limits, Libraries or bindings through a candidate.

Compare the [code identity](../09-embedding.md#the-pump-and-the-group-fingerprint)
of the complete candidate against the loaded Script's identity, including
its [ordered extensions](../10-save-and-restore.md#extend-script) and
transitive imports. Equal identities leave the Script untouched, even if it
has Live Runs or is stopped. A replacement supersedes all extensions. An
edit to base source never infers Extend. An empty or entirely matching list
is eligible for reservation.

For each changed Script, apply all of the following checks.

1. Compile and evaluate the new source in isolation under the Script's
   existing load rules, including revocations and `forbidSuspension`.
   Report Load diagnostics. Apply [CarryVariables](../10-save-and-restore.md#carrying-variables-over)
   by name, initialise added variables, drop removed ones and check the
   Persistent State cap including the kept mailbox. A load or cap failure
   refuses the batch.
2. Refuse a stopped Script or any [Live Run](live-runs.md#membership-and-order)
   in it, including a parked, held, ready or preempted Run. Include the
   Live Run records. A queued answer or cancellation has yet to take effect.
3. Refuse an outstanding invocation of a Function Value whose Home Script
   would change. Check undrained inputs, mailbox calls and live invocations,
   including calls from other Scripts. Report the call's location and
   available Delivery or Run ids. A function carried as data is a different
   case, described below.

### Initialisers

Use the ordinary [initialiser](../08-the-abstract-machine-and-the-cost-model.md#bodies)
and [load diagnostics](../02-grammar.md#load-time-diagnostics).
[Constant and Script Variable initialisers](../04-expressions-and-statements.md#constants-and-script-variables)
and parameter defaults may use literals, previously declared Constants
and permitted Built-ins. They cannot read live Script
Variables, call the Host, read the Clock or draw from `random`. Loading and
initialisation [charge no Fuel or allocation](../08-the-abstract-machine-and-the-cost-model.md#charging).
The resulting state must still fit the Persistent State cap.

Preflight evaluates each changed unit once in fresh bindings, including
initialisers for variables that will be carried. Preparation repeats that
isolated Load for the frozen source, then overlays current shared bindings.
Neither evaluation changes live state. Publication installs the staged
bindings without evaluating anything again.

### Findings and the Reload Plan

Collect every independently detectable problem even after a refusal. Skip
only comparisons that depend on missing information. Each finding gives
its severity (refusal or warning), kind, Script, source range when available
and the relevant evidence. Keep load diagnostic codes and locations.
Order by Script load order, then source order where available. For ties use
existing Run start order, queue order or declaration order as applicable.
Keep unknown candidates in submission order after known Scripts.

Provide the following information for Host review.

- Show old and candidate identities, extensions removed and variables
  carried, added or removed. Report lost declarations and compatibility
  risks as warnings. The Host owns value conversions and application policy.
- Locate each surviving reference to a Function Value that would newly go
  stale, naming its Home Script and the containing state and path. Traverse
  the whole Group, including nested collections, captures, suspended frames,
  calls, queued inputs and mailbox arguments. Include adapter-held inputs
  already accepted for this Group. The Host accounts for external references.
- For affected queued work identify the queue, Delivery or Broadcast id
  when assigned, destination, message name or Selector, argument count and
  relevant Handler and Fallback changes. Distinguish uncertain routing or
  matching from known declaration changes. Never execute a Guard, walk
  gameplay by dispatching, or select recipients for an undrained Broadcast.
  [Selection still happens at drain](broadcast-drain.md). Preserving a
  Request guarantees its connection to the caller, not a particular result.

Warnings alone allow a plan. Only a successful Preflight returns a Reload
Plan, immutable and bound to this Group, freezing the exact sources,
resolved dependencies and reviewed assumptions. Editing the caller's
input or returned evidence cannot change it. Preflight reserves nothing,
calls no Host hook, allocates no observable ids and leaves scheduling,
counters, fingerprints, readiness, Trace and pending results untouched.
Never implement the read with Save or Inspect.

## Preparation

The Host retains an unused attempt id before submitting the plan and id.
Reject a plan from a different Group, a consumed plan or an id already
in use or retired. Only successful preparation claims the id, atomically
with the reservation. A `stale` result or other failure before reservation
leaves an unused id available. Query then reports an unknown attempt, as for
an id never submitted. The Host can reuse it with a fresh plan. If a reply
is lost, query on the same Group after the preparation call has completed
before retrying. Only [releasing a terminal outcome](#recovery-and-destruction)
retires an id.

Revalidate the frozen proposal and reserve the Group in one serialized
operation. Do not reread files or silently use a different dependency.
Return `stale` with current evidence and require a fresh Preflight if any
named Script's loaded identity or resolved dependency identity changed,
any Preflight check now refuses the batch, or a current warning has no
match in the reviewed plan. Compare warnings by kind and affected Script
using the following keys.

| Warning | Additional fields that must match |
| --- | --- |
| Removed declaration or extension | Declaration kind and name, or ordered extension position and code identity |
| Retained Function Value | Home Script and containing location, including the owning variable, Run, call or message and nested path |
| Affected queued message | Delivery or Broadcast id where assigned, destination, message name or Selector, argument count, relevant Handler and Fallback changes and routing or matching uncertainty |

Match each occurrence at most once. Ignore vanished warnings, presentation
order, queue offsets and fresh closure identities or captured data at the
same location. A new closure in another slot or a new Request for a removed
Handler needs review. A Run in an unrelated Script alone does not.

Carry values as they are. The Core checks the cap and the findings above.
Only the Host decides application-specific type and shape compatibility.
If health changed from 63 to 57 during review, show and carry 57 even
if the new initialiser says 150. Expose final names and values for the Host to
review before committing. The Host can still abort. Treat the review data
as detached observations. Do not expose executable staged code.

Complete all fallible work before returning a Prepared Reload. Reserve
the installation and bookkeeping resources, including the decision frame,
decoding, Grant order, release requests and acknowledgements, Trace and
Reports, final reply and retained outcome. Reserve independent capacity
to retain existing work's completions and cancellations through resolution.
Other Groups and arriving answers cannot consume the publication reserve.
If these guarantees cannot be met, fail preparation before the Host commits.
A refusal or recoverable failure releases all partial staging, leaves no
reservation or gameplay change and permits an immediate fresh attempt.

## While reserved

Only one attempt may reserve a Group. Other Groups on the same instance
remain usable. Neither a manual nor an automatic Pump may start. Suppress
already scheduled Pumps and timer wakeups without failing waiters. Remember
readiness and absolute deadlines. Never advance the Clock to compensate for
time spent reserved.

For the [TS driver](../09-embedding.md#driving-a-ts-group), a deferred Pump
counts as scheduled for `drive.idle()`. This includes buffered completions,
cancellations and a deadline that has fired. Existing and new `idle()` calls
resolve when resumed driving becomes idle or `drive.stop()` cancels scheduling.
A reservation by itself schedules no work.

For [queued calls](../09-embedding.md#threads-and-the-input-queue), distinguish
the original caller withdrawing an accepted Delivery from the Host issuing
a new control command. Refuse new work with Host error `reload busy` before
allocating an id or changing state. Buffer accepted inputs once, in arrival
order behind previously accepted inputs, with ordinary validation and
late-answer rules.

| Incoming work | Behaviour |
| --- | --- |
| `Answer`, `Fail` or [`Settle`](../10-save-and-restore.md#settling-pending-calls) with Answer or Fail for an existing call | Buffer the completion. |
| Cancellation through the original context or AbortSignal of an admitted Request, Call or Decision, including a Broadcast Decision | Buffer `cancel-delivery` for the original id. The next ordinary Pump applies it. |
| `Deliver`, `Request`, `Broadcast`, `Decide`, `DecideBroadcast`, `Call`, `RequestPump`, `CallPump` | Refuse new admission. |
| `SetParent`, `Dispose`, `HoldTarget`, `ReleaseTarget`, `CancelTarget`, `RetireTarget` | Refuse new object or Target controls. |
| `Stop`, `CancelRun`, `RewindRun`, `Revoke`, `CancelCausalWork` | Refuse new control commands even when they name existing work. |
| `RequestCharge`, `Settle` with Adopt or Reissue | Refuse new authorization, adoption or execution. |
| Live Runs, Inspect, counters, Grants, Libraries and fingerprints | Read the live Group with ordinary reentry, effect and Trace rules. Leave pending inputs in place and staged replacements private. |
| Manual Pump, Save, Load, Extend, Library changes, Reload, a new Reload Preflight or another preparation | Refuse new work. |
| TS driver `close()`, including `createGroup` close and async disposal | Reject with `reload busy` before starting shutdown. Closing queues Stop and drives Pumps. The attempt stays recoverable. |
| Recovery, resolution or explicit destruction | Serialize with the reservation and apply the rules below. |

Apply the admission rule at both the adapter and the Core. A refused
combined Request and Pump leaves no Delivery or pending handle. Timing out
while waiting for a coordination reply never resolves the attempt.

Preserve the original Delivery, reply and Operation identities, signals,
waiters and pending results. Transfer responsibility for a completion to
the buffer before acknowledging it or dropping the adapter's pending
reference. Apply backpressure before accepting work when necessary. A
Promise or task completion the adapter already owns cannot be discarded
or require a second answer from the Host. The Host owns input it has yet
to submit. Nothing reissues a Host Operation.

## Publication and abort

The Host owns the transaction and coordinates its callers. Publish only
after confirmed commit. Abort on cancellation before commit or confirmed
rollback. Neither a timeout nor caller death establishes rollback. With an
unknown result, keep the reservation until the Host establishes the outcome
or destroys the Group. There is no implicit expiry.

For a valid prepared decision on a surviving instance, publication cannot
fail. Do not revalidate, allocate a fresh decision buffer or ask the Host
to perform fallible cleanup after commit.

1. Invoke the [Grant release hooks](../09-embedding.md#the-grant-release-hook)
   for changed Scripts in load order, once per applicable Grant in ordinary
   name order, with reason `reload` and the last Clock reading. Refuse new
   work from hooks with `reload busy`. Worker reentry remains `reentrant call`.
   Existing completions remain protected. A hook exception cannot veto
   publication or trigger a retry. The guarantee covers invocation, not
   success of external cleanup.
2. Install all replacements together. No observer can see a partial batch.
   Apply ordinary Reload's identity, staleness, counter and Grant rules,
   with carried variables and kept mailboxes. Preserve the original Group,
   every Live Run, queue positions, reply obligations, pending Decisions,
   accounting, budgets, random state, deadlines and unrelated subscriptions.
   Deliver one ordinary `stop` Report per changed Script with reason `reload`
   and no discarded Runs or dropped messages. Consume the plan even if the
   changed list is empty. An empty publication has no hooks or Reports.
3. Make the terminal result recoverable before relinquishing the reservation.
   Release staging and resume normal driving, preserving input order. The
   next ordinary Pump handles buffered work. A manual Group still waits for
   its Host to Pump.

Abort performs only the last step with outcome `aborted`. Leave the plan
reusable after fresh revalidation with another id. No hook, replacement,
Run settlement or input drain occurs. Apart from independently arriving
completions and the retained outcome, the original Group is unchanged.

## Recovery and destruction

Query by attempt id on the original Group, even from another caller. A lost
caller reply can leave a prepared, published or aborted attempt. Repeating
the same decision returns the retained result without replaying hooks,
Reports to observers, Trace, input or settlement. A conflicting decision
fails without changing the first outcome. Only a terminal outcome may be
released. Retire its id permanently for this Group, keeping enough identity
information to reject reuse and delayed retries without retaining the result.
Unknown, retired or foreign handles cannot resolve an attempt. Group names
and reused transport handles alone never establish identity.

Explicit Group destruction immediately frees both adapter and guest staging,
outcomes and reservations. Invalidate all plans and handles. Follow
[drop-group](group-exchanges.md#dropping-a-group) for guest cleanup, with
no publication, replacement hooks or gameplay. Existing Group close rules
cover callers. Loss of the runtime instance is terminal. A restarted owner
cannot recover the lost attempts or automatically replay a commit.

## Message Layer

Negotiate `batch-reload-v1` before use. The adapter must verify support
before sending the first Batch Reload operation. An older reactor remains
usable for existing operations. Report unsupported Batch Reload explicitly,
without a sequence of Reloads or a Save and Restore fallback.

Each operation is a complete Group exchange with its own ref. A preparation
reply leaves no exchange open. The reservation lasts across exchanges.
Correlate plans, prepared handles and retained outcomes with the live Group
and attempt independently of the exchange ref. Preserve source text exactly.
Publication may issue ordinary interim release needs. Reserve the entire
exchange including acknowledgements. Losing a caller response and losing
the reactor instance are distinct failure modes. An ordinary recoverable
buffer refusal must have been handled before granting the reservation.

### Wire operations

Request `batch-reload-v1` together with [`group-exchanges-v1`](group-exchanges.md).
The [envelope catalogue](../data/envelope.toml) defines the JSON operations
and the `reload-result` view. Each request includes `m`, `ref` and `group`.
Use the following additional fields.

| Message | Fields | Successful reply |
| --- | --- | --- |
| `preflight-reload` | `candidates` array of objects with text `name` and `source` | `ready` with `plan` or `refused`, both with `evidence` |
| `prepare-reload` | `plan` and Host-chosen nonempty text `attempt` | `prepared` with `handle`, `carried` and `evidence`, or `stale` with `evidence` |
| `reload-attempt` | `attempt` | Retained `prepared`, `published` or `aborted` result |
| `publish-reload` | `handle` | `published` with `changed` Script names and `reports` |
| `abort-reload` | `handle` | `aborted` |
| `release-reload-attempt` | `attempt` | `released` |
| `release-reload-plan` | `plan` | `released` |

The reply's `ok.status` identifies the result. Treat `plan` and `handle` as
opaque text belonging to that live Group. Release a plan separately when
finished, including after publication or a stale result. An active attempt
keeps its own plan busy. The `evidence` record contains `findings` and
`changes` arrays. Each carried binding gives the `script`, `variable` and
current `value` in the Value Encoding. Only the first changed publication
can return `trace`, and only with tracing enabled.

Send decisions and release acknowledgements as single frames, including
when using chunked WASI. For reserved decoding use compact JSON with only
the catalogued fields, up to 512 bytes plus six times the Group handle's
UTF-8 byte length. The guest reserves that capacity before returning
`prepared` or refuses preparation if it would exceed the transport limit.
Grant release needs and their matching `release-result` use the publication
ref and the ordinary [callback layouts](request-pump-binary.md), including
the fields layout when negotiated. A mismatched ref or Group cannot
advance a paused publication.

## Save and Restore

Save while reserved returns `reload busy` before recording any input or consuming a
save id. Exclude plans, attempt ids, reservations, outcomes and retired ids
from saves and fingerprints. Restore creates a distinct Group. No handle
or reservation transfers. After resolution the ordinary saved state includes
the actual published code or original code and inputs under the existing
[save rules](../10-save-and-restore.md#saving). The save format is unchanged.

## Trace and replay

Only publication with changed Scripts is a Batch Reload Host Input. First
record the pending input prefix once in admission order, without draining it,
using the [recorded-prefix rules](causal-work-cancellation.md#trace-and-replay).
Preserve that prefix across subsequent publications and saves. Completions
that arrive later keep their ordinary queue position.

Write one `batch-reload` input with the changed Scripts in load order. Each
entry carries the name, exact source scalar sequence and resulting code
identity. Apply the [source exception](../11-the-trace-and-conformance.md#host-inputs)
to each nested source. Follow with one ordinary `stopped` output per changed
Script in the same order, reason `reload`. Replay checks identities and
applies the batch atomically without an external transaction or extra Pump.
A Trace sink failure cannot undo or repeat publication.

No coordination operation, failed validation, reservation refusal, abort,
repeated decision or no-op publication writes a Trace record or flushes the
pending prefix. Attempt ids never enter the Trace. Buffered answers and
cancellations still receive their ordinary input records exactly once.
