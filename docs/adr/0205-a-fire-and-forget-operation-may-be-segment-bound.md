# A fire-and-forget Operation may be Segment-bound

ADR 0048 let only immediate Operations be Segment-bound, so a fire-and-forget effect, such as scheduling a durable timer, was always final. A Host that staged it in its own Segment-bound transaction protected it only when an earlier Segment-bound call had already begun the participant: in odogono/odgn-ecs#25 a timer scheduled before a World change survived a Limit Fault, and one scheduled after it rolled back. A fire-and-forget call already runs synchronously at the call, so it can be enrolled exactly as an immediate one is. We chose to let a fire-and-forget Operation declare `segmentBound = true` and follow the immediate rules unchanged, and to let a Host give the standard `timer` a Segment Coordinator, so call order no longer decides what rolls back. Settled in [#2556](https://github.com/odogono/odgn-talk/issues/2556); [the lifecycle contract](../../spec/embedding/scoped-effects.md#declarations) holds the rules.

## Considered Options

- **A new field, such as `segmentEnrol`:** it would separate "enrols the participant" from "is Segment-bound", but the two mean the same thing for a call that never suspends, and a new key would touch the Host Manifest, the Fingerprint and saves for nothing.
- **Changing `timer`'s mode to immediate:** every Script that writes `tell timer to schedule …` would fail to load as `wrong mode`.
- **Always declaring `timer` Segment-bound:** every Host offering `timer` would then need lifecycle hooks, which breaks existing Hosts.
- **A Host-specific Capability granted as `timer`:** it works today, but leaves the standard declaration unable to express what a transactional Host does.
- **Suspending Operations too:** a participant cannot be held across a Suspension Point, so they stay ineligible.

## Consequences

- **The rule:** `segmentBound` may be true on an immediate or fire-and-forget Operation, never a suspending one. Capability Scopes and every form of metering stay immediate-only. A Segment-bound `tell` enrols its Grant and invokes `begin` after checks and charges and before `Fire`, raises `segment participant conflict` before it is charged, and leaves `it` unchanged.
- **`timer`:** its factory takes an optional coordinator, as `defineCapability` takes a lifecycle. With one, `schedule` and `cancel` are declared Segment-bound; without one, its declarations are unchanged. The two forms have different Group Fingerprints. A Message Layer Host sends either form, and a `case.toml` `timer` Grant that names a `coordinator` gets the Segment-bound one.
- **`console` and `say`** are unchanged.
- **Still final:** messages, property writes and fire-and-forget calls that are not Segment-bound. The Host still decides what it can stage; sending an external message at the call is irreversible whatever it declares.
- No Script syntax or language version changes.
- Amends [ADR 0048](0048-segment-bound-effects-use-one-host-participant.md), whose Segment-bound Operations were immediate only, and [ADR 0006](0006-limit-faults-roll-back-the-segment.md), whose fire-and-forget effects were always final.
