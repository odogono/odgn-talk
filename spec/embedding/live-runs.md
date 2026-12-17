# Live Runs

This is the [chapter 9](../09-embedding.md#live-runs) contract for a Host
reading the [Live Runs](../05-handlers-messages-and-scheduling.md#scripts-and-runs)
of one Script Group. [ADR 0211](../../docs/adr/0211-hosts-can-read-live-runs-without-adding-a-host-input.md)
explains why this read is separate from Run Accounting and `Inspect()`.
The [implementation handoff](../../docs/handoffs/2597-live-runs.md) lists the
staged declarations and acceptance cases.

## When to read

`LiveRuns` is a [worker call](../09-embedding.md#threads-and-the-input-queue).
It reads the Group once, when the worker handles the call. A Host can read
before the first Pump and between completed worker calls, whatever the last
[Pump's return state](../09-embedding.md#the-pump-and-the-group-fingerprint)
(`idle`, `sliced`, `stopped` or `rewound`). `RewindRun` queues a request.
When a rewind succeeds, that Pump returns `rewound` and the discarded Run
is already absent. With an automatic driver, a later Pump can change the
Group before the Host uses the result.

Calling `LiveRuns` on the same Group from a Pump callback or lifecycle
hook raises the Host error `reentrant call`, including during Reload,
Library replacement or Causal Work cancellation. The read cannot enter a
paused worker exchange.
Neither a read nor its refusal is a Host Input. Neither writes any Trace
record, including `vars` or `refused`.
The existing rules for [`Inspect()`](../09-embedding.md#the-pump-and-the-group-fingerprint)
and Session commands are unchanged.

The Host needs no earlier observation, subscription, Trace or replay. The
read runs no Script or Host callback, drives no Pump, reads no Clock and
signals no readiness. It leaves pending work, input order, scheduling,
deadlines, Fuel, allocation, counters, Run Accounting, the Group Fingerprint
and saved state unchanged. Adapters leave buffered answers and failures,
pending declarations, Trace output and outstanding notifications in place.

## Membership and order

Return exactly one record per Live Run. Order Scripts by load order, then
Runs within each Script by start order, as in `Inspect()`. For example,
`doors/r2` precedes `doors/r10`. Return an empty list when none are live.

- A Run enters the list at dispatch, even if it parks before executing its
  clause body. An undrained Delivery, a message in a mailbox and a message
  moving to another Script have no entry of their own.
- A Run leaves when it ends or is discarded. A queued cancellation has no
  effect on the list until it lands. A Run awaiting cancellation cleanup
  remains live. Rewinding discards the Run. Its requeued message must start
  a new Run to appear again.
- Immediately after [Restore](../10-save-and-restore.md#restoring), read the
  resulting Group. A full Restore includes the saved Live Runs before the
  first Pump, a variables-only Restore gives an empty list, and a Partial
  Restore includes only surviving Runs. A pending settlement takes effect
  when drained.

## Records

| Field | Meaning |
| --- | --- |
| `id` | The existing [Run id](../11-the-trace-and-conformance.md#ids) in this Group. |
| `script` | The full name under which the Host loaded the Script executing this Run. Always present, including for a Function Value's Home Script. |
| `status` | The Run's current status in the ordinary inspection view, even when a Target Hold blocks progress. |
| `target` | The Target's Object Kind name and id in this Group, when the Run has a Host Object Target. |

Use `preempted` for an interrupted Segment, `parked` for a Run awaiting its
turn under a clause's Queueing Policy, `suspended` for a Run still waiting
at a Suspension Point, and `ready` for a continuation awaiting its turn.
For example, if a held Run's timer fires, the Run can be `ready` while the
Pump returns `idle`. A queued answer alone leaves a waiting Run `suspended`.

Use the [Target of the message that started this Run](target-holds.md#identity-and-scope).
Routing through a parent and `pass` preserve that Target. Each nested send
has its own destination. A message addressed directly to a Script, including
a Broadcast recipient, targets its owner if it has one. Otherwise the
Target is absent. An independent Function Value Run has no Target even if
its Home Script has an owner. Internal calls stay in their caller's Run.
Hosts map these identities to their own objects. The Core calls no property
getter and returns no native handle.

Every successful read returns the complete list in one call. The records
and nested Target identities are detached from the Group and from other
reads. Hosts can retain them across later Pumps and Group destruction.
Mutating a result in a binding that permits it cannot affect another read.
A [failure](#failures) yields no partial list, truncation or continuation
cursor.

## Public bindings

| Binding | Group query | Record |
| --- | --- | --- |
| TypeScript, native and `/wasm` | `group.liveRuns(): LiveRun[]` | `id` and `script` are strings, `status` uses the four `RunView` strings, and `target?: [kind: string, id: string]` is omitted when absent. |
| Go | `func (g *Group) LiveRuns() ([]LiveRun, error)` | `ID RunID`, `Script string`, `Status RunStatus`, `Target *ObjectRef` (nil when absent). |
| Elixir | `NorthTalk.live_runs(group)` returns `{:ok, runs}` or `{:error, %NorthTalk.HostError{}}` | Each map has atom keys `:id`, `:script`, `:status` and `:target`. The first three values are strings. The last is a pair of strings `{kind, id}` or `nil`. |
| C | `talk_host_error_code talk_live_runs(talk_group *g, talk_live_run_list **out)` | Each `talk_live_run` has length-delimited `id` and `script` text, `talk_run_status status` and `const talk_object_ref *target` (NULL when absent). |

In C, reuse `talk_object_ref`. The returning call determines how long the
reference and its text remain valid. Restore and inspection retain their
existing borrowing rules. For `talk_live_runs`, the list owns the rows,
Target references and all text, including each Target's kind and id.
Its storage is independent of the Group and its allocation counters.
All pointers remain valid until `talk_live_run_list_release`, even if the
Group was released first.

## Failures

Reentry uses the existing Host error `reentrant call`. Missing reactor
support and resource failures belong to the adapter or transport. They add
no codes to the [Core's Host error catalogue](../09-embedding.md#host-error-catalogue).

| Failure | Observable result |
| --- | --- |
| The reactor lacks `live-runs-v1` | TS/WASM throws an `Error` naming the missing feature. Go returns a nil list and an unsupported-feature error naming `live-runs-v1`. Elixir returns `{:error, %NorthTalk.HostError{code: "incompatible core", detail: "live-runs-v1 required"}}`. |
| The C list allocation fails | `talk_live_runs` returns `TALK_OUT_OF_MEMORY` with `*out` set to NULL. The Group remains usable. |
| The reactor cannot allocate the complete result but can return an error | Reply under the request's ref with `{"kind":"protocol error","detail":"out of memory"}` in `err`. TS/WASM throws an `Error` and Go returns a nil list and an error, both reporting `out of memory`. Elixir returns `{:error, %NorthTalk.HostError{code: "protocol error"}}`. The Group remains usable. |
| A transport failure loses the reactor instance | TS/WASM throws `InstanceLostError`, Go returns a nil list and the transport error, and Elixir returns `{:error, %NorthTalk.HostError{code: "instance lost"}}`. |

Native TS propagates the runtime exception if result construction fails.
No binding promises recovery from process termination.

## Message Layer

Negotiate `live-runs-v1` independently through `hello.features` on protocol 1.
The adapter must request the feature and verify support before sending
`live-runs`. With an older reactor, keep other supported calls available and
[fail only the unsupported query](#failures) before sending it.
Never substitute an empty list or call `Inspect()`. An
unnegotiated `live-runs` message is a protocol error with no Group effect.

The Group worker request carries only the ordinary message name, ref and
Group handle. The successful reply carries `runs`, an array of records
with the TypeScript field names and string statuses. Omit `target` when
absent. A present Target is a two-text array. The reply consumes no
pending Trace records and issues no interim needs. The query uses ordinary
JSON under `request-pump-fields-v1`. The [all-binary layout](binary-frames.md)
encodes the same fields when negotiated.

For example, a Host delivers to door A. The shared Script sends to B and
waits for its reply. B's Handler suspends in that same Script. A first read
at this point sees both Runs.

```json
{"m":"live-runs","ref":7,"group":"g"}
```

```json
{"ref":7,"ok":{"runs":[
  {"id":"doors/r1","script":"doors","status":"suspended","target":["door","A"]},
  {"id":"doors/r2","script":"doors","status":"suspended","target":["door","B"]}
]}}
```
