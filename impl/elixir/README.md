# NorthTalk for Elixir

An Elixir embedding of NorthTalk, backed by the Zig Core's `wasm32-wasi` reactor in [Wasmex](https://hex.pm/packages/wasmex). It speaks the [Message Layer](../../spec/09-embedding.md#the-message-layer) and needs neither Go nor a sidecar. [#963](https://github.com/odogono/odgn-talk/issues/963) tracks the rest of the application-facing API.

It supports Elixir 1.17 or later on OTP 27 or later, with Wasmex 0.15.1. To change this package, start with the [task map](NAVIGATION.md).

## Batch Reload

With a reactor offering `batch-reload-v1` and `group-exchanges-v1`, call
`NorthTalk.preflight_reload(group, [%{name: "doors", source: source}])`.
Review the findings and changes. If the status is `:ready`, keep a fresh
string id outside the caller and pass the plan and id to
`NorthTalk.prepare_reload(group, plan, id)`. A stale review needs a fresh plan.
Call `NorthTalk.release_reload_plan(plan)` when discarding a preview or
retiring a plan after abort. Elixir has no finalizer for a dropped plan.
The owner releases stale and published plans automatically, and closing
the Group releases all remaining plans.

While a `NorthTalk.PreparedReload` is outstanding the owner defers automatic
Pumps on that Group. Other Groups keep running. Use `NorthTalk.publish(prepared)`
after confirmed commit or `NorthTalk.abort(prepared)` after confirmed rollback.
If the preparing process exits, another process can recover the handle or
outcome with `NorthTalk.reload_attempt(group, id)`. Once recorded, release a
terminal outcome with `NorthTalk.release_reload_attempt(group, id)`.
See the [contract](../../spec/embedding/batch-reload.md). The current package
pin predates this feature. Use a locally built reactor during development.

## Live Runs

Call `NorthTalk.live_runs(group)` between Pumps for `{:ok, runs}`. Each map holds `:id`, `:script`, `:status` and a `:target` of `{kind, id}` or `nil`. The owner reads when it handles the call. An automatic driver may Pump again before you use the result. The pinned [reactor 0.43.0](https://github.com/odogono/odgn-talk/releases/tag/reactor-v0.43.0) supports `live-runs-v1`.

The [Live Runs read](../../spec/embedding/live-runs.md) includes suspended Runs even on the first read. It leaves the Trace and pending work unchanged.

## Broadcast recipients

A [Broadcast drain Report](../../spec/embedding/broadcast-drain.md) lists the Delivery ids selected for a Broadcast or Broadcast Decision in Script load order, including an empty list if no Script qualifies. It precedes recipient outcomes and the aggregate Verdict. Save this mapping alongside the Group if you need it after Restore.

The owner forwards a Report map with `"kind" => "broadcast drained"`, `"broadcast"` and `"recipients"`. The pinned reactor supports `broadcast-drained-v1`. An override must advertise it and acknowledge it in the second `hello` or the owner refuses to start.

## Cancelling Causal Work

When rolling back a transaction, pass the Delivery and Broadcast ids admitted during that transaction to the Group between Pumps. [Causal Work cancellation](../../spec/embedding/causal-work-cancellation.md) ends their outstanding descendants across Scripts, skips Script cleanup and preserves unrelated waits on the same Target. Use manual driving when the Host controls exactly when the next Pump can run.

Call `NorthTalk.cancel_causal_work(group, [pending.delivery, delivery])`. A successful call returns `{:ok, %{reports: reports, next_deadline: deadline}}`. The owner forwards the Reports and settles outstanding handles. The pinned reactor supports this call. An override must offer `cancel-causal-work-v1`, `paused-inputs-v1` and `abandoned-before-needs-v1`. Without these features the call returns `{:error, %NorthTalk.HostError{code: "incompatible core"}}` and leaves the Group unchanged.

## Target Holds

Use `NorthTalk.hold_target(group, object)`, `NorthTalk.release_target(group, object)`, `NorthTalk.cancel_target(group, object)` to pause, resume or cancel work for one Host Object. A hold lets timers expire and other Targets run. Cancellation ends outstanding work without running Script cleanup. These calls queue inputs, including inside callbacks. See [Target Holds](../../spec/embedding/target-holds.md) for ordering and the `target-holds-v1` Message Layer feature. The pinned reactor supports these calls. An override must support both `target-holds-v1` and `paused-inputs-v1` to use them.

## Target Retirement

Use `NorthTalk.retire_target(group, object)` once rollback is impossible. It cancels outstanding work for the object and disposes it for good. Later Host sends to it fail with `%HostError{code: "target retired"}`, and Scripts' sends raise `object gone`. A surviving Run reads the object's properties as Nothing and its Elements as an empty collection, without calling the Host. A Delivery, Request or Decision queued after the retirement and before it drains is refused when it drains, and the Pump's `host error` report names it. One queued before the retirement drains first, and any work it leaves is cancelled by the retirement. See [Target Retirement](../../spec/embedding/target-retirement.md) and the `target-retirement-v1` Message Layer feature.

## Installing

The package is [`north_talk` on Hex](https://hex.pm/packages/north_talk). Add it to `mix.exs`:

```elixir
def deps do
  [{:north_talk, "~> 0.5"}]
end
```

The package ships no reactor. `mix compile` downloads the reactor release it pins and checks its SHA-256 ([The reactor](#the-reactor)), so the first compile needs network access to GitHub. Before 1.0, a minor release may break the API; write `~> 0.5.0` to take only patch releases.

To try an unreleased commit, depend on this directory with Git instead: `{:north_talk, github: "odogono/odgn-talk", sparse: "impl/elixir", ref: "<sha>"}`.

## Developing

```sh
cd impl/zig && zig build -Dtarget=wasm32-wasi --prefix ../../.cache/zig-wasi
cd ../elixir
mix deps.get
mix test          # uses .cache/zig-wasi/bin/talk.wasm
```

[`examples/shop`](examples/shop/) is a runnable OTP application and the getting-started guide: Elixir calls a Handler, which calls Elixir and Erlang functions, and a deferred Operation is settled later by another process.

## Using it

An Instance Owner is one process holding one reactor instance. It conducts every exchange with that instance, and can drive several Script Groups.

```elixir
children = [{NorthTalk, name: MyApp.Talk}]

group = NorthTalk.new_group!(MyApp.Talk, "tenant-1", [])
"pricing" = NorthTalk.load!(group, "pricing", "on total a, b\n  return a + b\nend total\n", [])
{:ok, %NorthTalk.Result{value: value, report: report}} =
  NorthTalk.request(group, "pricing", "total", [1, Decimal.new("2.50")])
```

- **Results:** each call returns `{:ok, _}` or `{:error, error}`, where `error` is a `NorthTalk.HostError`, `NorthTalk.LoadError` or `NorthTalk.ScriptError`. The `!` variants raise it instead. `deliver/4` returns once the message is accepted. `request/5` returns once its Run ends, with the `run end` report and its Fuel.
- **Driving:** by default the owner Pumps a Group after each delivery until it is idle. A Pump ends once every Script with work has spent its Fuel Slice (`:fuel_slice`, per Script), or the Group has spent its Fuel Cap (`:fuel_cap`, across all its Scripts). Each Pump is a separate message to the owner, so other work interleaves. It Pumps again at the Group's next deadline. With `drive: :manual`, the caller calls `pump/2` with its own Clock readings.
- **Values:** see `NorthTalk.Value`. Numbers are integers or `Decimal`s, and floats are refused. Text is a UTF-8 binary, normalised to NFC, and Bytes are `NorthTalk.Bytes`. A map is a `NorthTalk.Map`, in order; a plain map with at most one key is accepted on input ([ADR 0092](../../docs/adr/0092-the-elixir-host-represents-bytes-and-ordered-maps-as-structs.md)). Quantities, ranges, Paths, Instants, Civil Dates, Patterns and Host Objects are `NorthTalk.*` structs (a Path is `NorthTalk.Path`, built with `NorthTalk.Path.new/1`, [ADR 0184](../../docs/adr/0184-paths-are-a-value-kind-written-as-path-literals.md)), and `DateTime`, `Date` and `NaiveDateTime` are accepted on input. Decoding refuses any form the encoder wouldn't write, and never creates atoms.
- **Combined request and Pump:** `request_pump/5` and `call_pump/4` admit a message or Function call and Pump its Group once, in one exchange, under either drive. They use the binary `request-pump-fields-v1` envelope ([the contract](../../spec/embedding/request-pump-binary.md)), and are refused with `invalid value` before admission when the reactor doesn't offer it. An admission refusal is `{:error, error}`, with no Pump. Otherwise the call returns `{:ok, %NorthTalk.Pumped{pending: pending, pump: outcome}}`, where `outcome` is `pump/2`'s result, or `{:error, error}` when the Pump was refused and the request is left queued. `await/2` waits for the pending request's result as `request/5` would, and can be called again. A timeout is a `HostError` with code `timeout`, and the Run carries on. `release_pending/1` discards the result and fails awaiters with `pending released`, but doesn't cancel the request. `close_group/1` releases a Group's handles, Host Objects and Grant bindings, and ends its suspending calls. With `binary_callbacks: true` on `start_link/1` (or `config :north_talk, binary_callbacks: true`), the owner also requests `callbacks-fields-v1` when offered, so op, prop, effect and release needs and results use binary frames even during a JSON exchange. Other needs stay JSON. It is off by default, since it measures slightly slower than JSON for immediate callbacks ([#1316](https://github.com/odogono/odgn-talk/issues/1316)). Older reactors fall back automatically.

  ```elixir
  {:ok, %NorthTalk.Pumped{pending: pending}} = NorthTalk.request_pump(group, "pricing", "total", [items])
  {:ok, %NorthTalk.Result{value: total}} = NorthTalk.await(pending)
  :ok = NorthTalk.release_pending(pending)
  ```

- **Function Values** a Script returns, or passes to a callback, are `NorthTalk.Function` handles bound to their Group and owner. `call/4` calls one through its Group as `request/5` sends a message, and one can be passed back into the same Group. A handle is held until `release/1`, or until `close_group/1` or the owner closes; there are no finalisers. Using one after that, or through another Group, is a `HostError`: `function released`, `group closed`, `instance closed` or `wrong group`. `close_group/1` also frees guest state on reactors with `group-exchanges-v1`. A closed name stays retired on that owner.

  ```elixir
  {:ok, %NorthTalk.Result{value: add2}} = NorthTalk.request(group, "pricing", "adder", [2])
  {:ok, %NorthTalk.Result{value: 5}} = NorthTalk.call(group, add2, [3])
  :ok = NorthTalk.release(add2)
  ```

- **Capabilities:** a module that uses `NorthTalk.Capability` declares Operations, each answered by a function of the same name. `define_capability/2` gives it to an owner, `grant/3` grants some or all of its Operations with a binding, and `load/4` takes the Grants under the names the Script uses. Calls dispatch through the Script's Grant, so Operations of the same name in different Capabilities never collide.

  ```elixir
  defmodule MyApp.Stock do
    use NorthTalk.Capability, name: "stock"

    operation "count", args: ["text"], result: "number", cost: 1
    def count([sku], call), do: {:ok, MyApp.Stock.count(call.binding, sku)}

    operation "reserve", mode: :suspending, args: ["text"], result: "text", cost: 5
    def reserve([sku], call), do: {:defer, MyApp.Orders.reserve_later(sku)}
  end

  :ok = NorthTalk.define_capability!(MyApp.Talk, MyApp.Stock)
  grant = NorthTalk.grant!(MyApp.Talk, MyApp.Stock, binding: "warehouse-1")
  NorthTalk.load!(group, "orders", source, grants: %{"stock" => grant})
  # later, when the reservation is made:
  :ok = NorthTalk.answer(MyApp.Talk, ref, "R-1001")
  ```

- **Callbacks** run in monitored Tasks, never in the owner. The owner waits up to the Capability's `:timeout`, 5 s by default, for an immediate or fire-and-forget callback. When the reactor offers `paused-inputs-v1`, the owner admits same-Group calls meanwhile in arrival order (`deliver/4`, `broadcast/3`, `request/5`, `send_request/4`, `decide/4`, `decide_broadcast/3`, `call/4`, `set_parent/3`, `dispose/2`, `stop/3`, `libraries/1`, `object_by_id/3`, `object/5` when its `ObjectKind` is already defined on the owner, `answer/3`, `fail/3` and `settle/3`); a callback must not wait for work that needs its paused Pump, and other owner calls return `reentrant call` (calls on a closed Group return `group closed`). A suspending callback runs while the owner carries on; it returns `{:ok, value}` or `{:error, failure}`, or `{:defer, ref}` to settle later. Its call has no timeout of its own: it ends when settled, or when the Core abandons it at its `max_pending`, the Script's wait limit or the end of its Run, which kills its Task or forgets its ref. Closing its Group ends it the same way. A later `answer/3` or `fail/3` on a forgotten ref returns `{:error, :unknown_ref}`. A suspending callback may call the owner, but must not wait for a Run that needs its own call settled. A raise, an exit, a timeout or an unexpected result is a Host failure: the Script raises `host error`.
- **Lifecycle hooks:** an Operation may open or close a Capability Scope (`scope:`) or be Segment-bound (`segment_bound: true`). A Capability with Segment-bound Operations defines `effect/2`, its Segment participant's `begin`, `commit` and `rollback` hooks, returning `:ok`, `:failed` or `:unknown`. Anything else, a raise or a timeout is `unknown`, which stops the Group with `effect state unknown`. `release/1`, the Grant release hook, runs when a Script's Grant stops being effective, with reason `:stop`, `:reload`, `:revoke` or `:disable`; what it returns is ignored. Hooks run in Tasks, like callbacks, and the Core's order holds: a scope left open is abandoned by an automatic call (`call.automatic`), then the participant commits or rolls back, then Grants are released, all before the reply or report that follows.
- **Musical clock:** a Host whose Scripts keep musical time makes its clock with `NorthTalk.Capability.musical_clock/2`, from a `wait` function and its `:cost`, defines it with `define_capability/2`, and passes a Grant of it to `new_group/3` and `restore/4` as `musical_clock:` ([the musical clock](../../spec/09-embedding.md#the-musical-clock), [ADR 0166](../../docs/adr/0166-scripts-wait-in-musical-units-counted-on-the-hosts-transport.md)). Every Script of that Group holds it under the reserved name `musical-clock`, which `load/4` refuses from `grants:`, and a restore re-binds a saved `musical-clock` Grant to the new Group's clock, never through `grants:`. `wait 8 bars` calls `wait` with `8 bar` as a `NorthTalk.Quantity`, a suspending call with no `max_pending`, and the function answers it once that many bars have passed on the Host's Transport. Without a clock, such a wait raises `no musical time`.
- **Host Objects:** a `NorthTalk.ObjectKind` declares properties, each a Shape, a `get` and optionally a `set`, with their costs, and optionally an Object Collection (`count`, `at`, `find`) that Scripts read as `element s of o`. `define_object_kind/2` gives it to an owner, once; `object/5` makes a Host Object of it in a Group, with an id unique for its Kind there and a `native` term the owner passes to every callback, and returns its `NorthTalk.Object` handle. `object_by_id/3`, `set_parent/3` and `dispose/2` act on a Group's Objects. A handle is the `to` of `deliver/4` or `request/5`, and `load/4` takes `owner:`, making the Script the Object's Owning Script, and `objects:`. Callbacks run in Tasks under the Kind's `:timeout`, as an immediate Operation's do; since Elixir terms don't change in place, `native` usually names where the state lives, such as an Agent or an entity id. The owner asks for `object-elements-v1` when the reactor offers it. Objects belong to their Group, so another Group's handle is `wrong group`. A Request to an Object climbs its Message Path: the owner asks for `climb-v1`, waits past each Run that passes the message on, and fails the Request with a `NorthTalk.ScriptError` of outcome `"unhandled"` when no Handler takes it. `broadcast/3` sends a message to every Script that wants it, and returns its Broadcast id. `decide/4` and `decide_broadcast/3` ask by a Decision and return a `NorthTalk.Pending`; `await/2` gives a `NorthTalk.Verdict`, `:allowed`, `:vetoed` or `:undecided`, with its `vetoes` (`script`, `run`, `reason`) and `undecided` entries, once the `decided` report seals it.

  ```elixir
  door =
    NorthTalk.ObjectKind.new("door",
      props: %{"isLocked" => [shape: "boolean", get: &MyApp.Doors.locked?/1, set: &MyApp.Doors.set_locked/2]}
    )

  :ok = NorthTalk.define_object_kind!(MyApp.Talk, door)
  front = NorthTalk.object!(group, door, "front", entity_id)
  NorthTalk.load!(group, "front-door", source, owner: front)
  {:ok, _} = NorthTalk.request(group, front, "knock", [])
  ```

- **Changing code:** `reload/4` stops and reloads a Script, carrying its Script Variables over unless `variables: :reset`; `replace_library/3` does so for every Script importing a Library, all or nothing; `extend/3` adds names without stopping anything. `stop/3` stops a Script. A Run discarded by any of them fails its waiting request with a `NorthTalk.ScriptError` of outcome `"discarded"`.
- **Save and restore:** `save/1` returns a Group's bytes, refused with `effects pending` while a scope or participant is live. `restore/4` makes a new Group from them in this or another owner, rebinding each Script's Grants through `grants:`; a Grant not given restores revoked, and `resolve_object:` restores each saved Host Object live from its Kind and id, or disposed. Each pending call in the `NorthTalk.Restored` is settled with `settle/3`: an answer, a failure, `:reissue`, which calls its callback again, or `{:adopt, ref}`, settled later by `answer/3` or `fail/3`. An automatic owner first Pumps a restored Group once every pending call is settled; any still unsettled at the first Pump fails with `call lost`. Saves are per Core: only a Zig Core reads one. Grant bindings, callbacks and waiting requests are not saved, so `:reports_to` gets the outcome of a Run that was waited on.
- **Supervised groups:** `NorthTalk.Groups` gives each long-lived Script Group, such as a tenant or room, its own owner and reactor instance, found by a key. `start_group/4` runs the application's `init.(owner, key)` in a process of its own, so loading or restoring holds up no other group, and returns once the Group is ready; `lookup/2` finds it only then. A failed or timed-out initialization stops everything it started. Any owner exit, a trap included, restarts the group and runs `init` again against a fresh instance, so the application chooses fresh state or its last save. Each group has its own restart budget, 3 in 5 s by default; one that exhausts it stops alone and `:notify` is told. Old handles are never redirected: a call through one after a restart exits with `:noproc`, so reacquire the Group with `lookup/2`. `stop_group/2` releases the instance without a restart.

  ```elixir
  children = [{NorthTalk.Groups, name: MyApp.Rooms, notify: MyApp.RoomWatcher}]

  init = fn owner, key ->
    with {:ok, group} <- NorthTalk.new_group(owner, key),
         {:ok, _} <- NorthTalk.load(group, "room", source),
         do: {:ok, group}
  end

  {:ok, group} = NorthTalk.Groups.start_group(MyApp.Rooms, "room-1", init)
  {:ok, group} = NorthTalk.Groups.lookup(MyApp.Rooms, "room-1")
  :ok = NorthTalk.Groups.stop_group(MyApp.Rooms, "room-1")
  ```

- **Lost instances:** if the reactor is lost other than by a trap or a timeout ([Limits and faults](#limits-and-faults)), such as by a malformed reply, the owner fails every waiting request with `instance lost` and stops, so its supervisor can restart it.

## Not offered

This Host speaks only part of the [Message Layer](../../spec/09-embedding.md#the-message-layer):

- **Function Values** come with the full value set in [#993](https://github.com/odogono/odgn-talk/issues/993). They hold only a token, so nothing about them is durable on the Host's side.
- **Standard Capabilities** are not offered, except `http`'s `fetch` (`NorthTalk.HTTP`). `http`'s server Operations aren't offered. The `sqlite` factory isn't offered through the Message Layer by any Host.
- **Revoke, individual Run cancellation, full Script inspection, Fingerprints, Store Notification checkpoints, metering and the Host Manifest** have no Elixir API yet.

## The reactor

`NorthTalk.Artifact.path/0` looks for the reactor in this order:

1. The `NORTH_TALK_WASM` environment variable.
2. `config :north_talk, wasm_path: ...`.
3. The package's `priv/talk.wasm`.

The package pins one reactor release by tag and SHA-256 in [`artifact.ex`](lib/north_talk/artifact.ex). `mix compile` fetches it into `priv/` and verifies it, unless an override is set, so a consumer needs neither Go nor Zig. The [Elixir reactor workflow](../../.github/workflows/elixir-reactor.yml) publishes a release when a `reactor-v*` tag is pushed, and its digest is then pinned here. CI fails when the Zig Core's save format differs from the pinned `@save_format`: a PR that changes it sets the new format, tags that commit, and pins the release in the same PR.

The compiled module is cached in `:persistent_term` per SHA-256. Before an owner makes any Group, `hello` must report the save format this package reads and its required features, or the owner refuses to start with `incompatible core`.

The test configuration points at the repository's `.cache/` build.

## Limits and faults

- **Limits:** `:memory_cap` bounds guest linear memory, `:timeout` bounds each reactor call, and `:limits` sets the Script limits each `load/4` starts from, which its own `limits:` may override. `load/4` with `forbid_suspension: true` refuses any possible Suspension Point in the Script as `can't suspend here`, for a Host that keeps every wait in its own storage; Reload, extend, Library replacement and restore keep it ([ADR 0178](../../docs/adr/0178-a-host-may-load-a-script-that-must-never-suspend.md)). `NorthTalk.memory/1` reports linear memory apart from the BEAM's own. A Group out of memory under the cap fails its waiting requests with `out of memory`.
- **Traps and timeouts** poison the instance: the owner fails every waiting request with `instance trapped` and stops with `{:shutdown, :trapped}`. Effects are never retried. To carry on, start a new owner and `restore/4` a save kept from before. Other owners are unaffected.

## Measurements

On an Apple M5 at `aa32a4d8`, through `NorthTalk` with the pinned reactor, from [the benchmark Host's `api` section](../../bench/results/2026-10-16-aa32a4d8-message-layer-elixir-darwin-arm64-apple-m5.md):

| Path                                        | p50    | p99    |
| ------------------------------------------- | ------ | ------ |
| `request/5` of an empty Handler             | 112 µs | 143 µs |
| One immediate callback, inside a Run        | 64 µs  | 90 µs  |
| `request/5` waiting on a deferred Operation | 320 µs | 395 µs |

The [callback envelope comparison for #1315](../../bench/results/elixir-callbacks/2026-10-19-darwin-arm64/README.md)
found immediate integer callbacks 16–22% slower in fields mode. Garbage
collection in the owner caused that.
[The #1316 re-measurement](../../bench/results/elixir-callbacks/2026-10-19-darwin-arm64-1316/README.md)
cuts the codec's allocation to near JSON's. It leaves immediate callbacks
1.5–2.6% slower in fields mode and property refusals about 2% faster, so JSON
stays the default.

Each owner holds about 2.1 MiB of guest linear memory and 0.2 MiB of process heap after one Request. The raw-frame transport figures are in the same report: the owner and its callback Tasks add to them.

## Layout

| Path                                                                                         | Contents                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`lib/north_talk.ex`](lib/north_talk.ex)                                                     | The public API.                                                                                                                                                                                                   |
| [`examples/shop/`](examples/shop/)                                                           | The OTP example and getting-started guide.                                                                                                                                                                        |
| [`lib/north_talk/groups.ex`](lib/north_talk/groups.ex)                                       | Supervised groups: one owner per Script Group, a ready lookup by key, and a restart budget per group.                                                                                                             |
| [`lib/north_talk/owner.ex`](lib/north_talk/owner.ex)                                         | The Instance Owner: exchanges, needs, Pumps and waiting requests.                                                                                                                                                 |
| [`lib/north_talk/http.ex`](lib/north_talk/http.ex)                                           | The `http` Standard factory's `fetch`: the origin binding and a buffered HTTP/1.1 and HTTPS client.                                                                                                               |
| [`lib/north_talk/capability.ex`](lib/north_talk/capability.ex)                               | Capabilities, Grants, and the `NorthTalk.Call`, `NorthTalk.Effect` and `NorthTalk.Release` a callback or hook gets.                                                                                               |
| [`lib/north_talk/object_kind.ex`](lib/north_talk/object_kind.ex)                             | Object Kinds: properties, Object Collections and their declarations.                                                                                                                                              |
| [`lib/north_talk/group.ex`](lib/north_talk/group.ex)                                         | Group and Library handles, a Decision's `NorthTalk.Verdict`, a restore's `NorthTalk.Restored` and `NorthTalk.PendingCall`s, and a combined call's `NorthTalk.Pumped` and `NorthTalk.Pending`.                     |
| [`lib/north_talk/binary.ex`](lib/north_talk/binary.ex)                                       | The Request/Pump, settlement and callback binary fields envelopes, converted to and from the JSON form the owner reads. Tags and fields come from the generated envelope catalogue; reshaping stays in the codec. |
| [`lib/north_talk/generated/envelope.ex`](lib/north_talk/generated/envelope.ex)               | Envelope tags, ordered field kinds, Reports and feature names generated from `spec/data/envelope.toml`.                                                                                                           |
| [`lib/north_talk/value.ex`](lib/north_talk/value.ex)                                         | Value conversion.                                                                                                                                                                                                 |
| [`lib/north_talk/types.ex`](lib/north_talk/types.ex)                                         | The value structs, and `NorthTalk.Function` handles.                                                                                                                                                              |
| [`lib/north_talk/transport.ex`](lib/north_talk/transport.ex)                                 | The transport behaviour: one frame in, one frame out.                                                                                                                                                             |
| [`lib/north_talk/transport/wasi.ex`](lib/north_talk/transport/wasi.ex)                       | The reactor in Wasmex: compiling, instantiating, guest linear memory and `talk_buffer`/`talk_send`.                                                                                                               |
| [`lib/north_talk/artifact.ex`](lib/north_talk/artifact.ex)                                   | The pinned reactor release, where the reactor is found, and what this Host requires of it.                                                                                                                        |
| [`lib/mix/tasks/compile.north_talk_reactor.ex`](lib/mix/tasks/compile.north_talk_reactor.ex) | The compile step that fetches and verifies the pinned reactor.                                                                                                                                                    |
| [`CHANGELOG.md`](CHANGELOG.md)                                                               | The package's releases.                                                                                                                                                                                           |
| [`scripts/check-license.sh`](scripts/check-license.sh)                                       | Checks that the package's `LICENSE` copy matches the repository's.                                                                                                                                                |

The [Elixir benchmark Host](../../bench/message-layer/elixir/) measures this transport.

## Releasing

The package is published to Hex as `north_talk`, from tags named `elixir-v*`.

1. Run `bun run release-notes:elixir 0.1.1` from the repository root. It writes a dated `## [0.1.1]` section into [`CHANGELOG.md`](CHANGELOG.md) from the fragments added since the latest `elixir-v*` tag whose scope is `elixir` or `spec`, or that are breaking and not another package's. `--dry-run` prints the section instead.
2. Set `@version` in [`mix.exs`](mix.exs) to `0.1.1`, and merge both.
3. Push an `elixir-v0.1.1` tag from `main`. The [Elixir publish workflow](../../.github/workflows/elixir-publish.yml) checks the tag matches `@version`, builds the package and publishes it and its docs with the `HEX_API_KEY` secret. Its `verify` job then builds a new project against the released version and runs a Script; a failure there means the release is broken.

`mix hex.build --unpack` shows what the package holds: `lib/`, `mix.exs`, this README, the changelog and `LICENSE`, but no `priv/talk.wasm` and no tests.
