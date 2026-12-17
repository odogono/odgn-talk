# Hosts can read Live Runs without adding a Host Input

An inspector can open long after a Run suspended. Suppose two doors share a Script. A Handler for door A sends a message to door B and waits. When the second Run suspends, both Runs have the same Script and root Delivery, but one targets A and the other B. [Run Accounting](0065-run-accounting-is-returned-to-every-host.md) reports changes and ancestry. Even a Host that kept every report would lack the two Targets.

For [#2597](https://github.com/odogono/odgn-talk/issues/2597), a Host can ask a Script Group for its [Live Runs](../../spec/embedding/live-runs.md) between Pumps. The Core already keeps each Run's [Target](../../spec/embedding/target-holds.md#identity-and-scope) for scheduling. It returns the Run id, loaded Script name, status and, when present, the Target's Object Kind and id. The Host decides what those identities mean in its own world. For example, an [ECS Service](https://github.com/odogono/odgn-ecs/blob/296360ea63c4eef71da5a0e12c0039e0ee67c737/docs/adr/0010-keep-inspection-independent-of-gameplay.md#identifying-active-runs) can have a Target even when it represents no Entity.

This narrows [ADR 0045](0045-the-session-host-follows-its-runs-through-the-trace.md). Opening an inspector must leave a recorded execution reproducible whether or not the inspector was present. The query reads only scheduler metadata, so neither a successful read nor a refusal adds a Host Input or a Trace record. [`Inspect()`](../../spec/09-embedding.md#the-pump-and-the-group-fingerprint) still records `vars`, including when a Session renders `:runs`.

## Consequences

- One worker call returns a complete, detached list in Script load order and then Run start order within each Script. The Host can retain it across later Pumps. In C the list owns its strings independently of the Group so it can survive Group destruction.
- The read observes the Group when the worker services the call. A queued cancellation leaves the Run visible until it takes effect. A [held Run](../../spec/embedding/target-holds.md#scheduling) whose timer has fired can be ready even when the Pump reports `idle`. Adapters must leave buffered answers and pending declarations alone.
- Adapters negotiate the `live-runs` message through `live-runs-v1` independently of other features. This keeps older reactors usable for other calls. Missing support or insufficient resources must produce an error. An empty list means the Group has no Live Runs, and a partial list could hide the very Run the Host is looking for.
