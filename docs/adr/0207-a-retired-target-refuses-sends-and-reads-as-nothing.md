# A retired Target refuses sends and reads as Nothing

A Host may [make a deletion final](https://github.com/odogono/odgn-talk/issues/2573) after rollback becomes impossible while another Run still holds the deleted object's handle. The Host can reuse the object's external id for a replacement. Disposal blocks Script sends, but Host sends still climb to the parent, and the surviving Run's property read raises `object gone`. A Host therefore needs to retire a Target: refuse every later send to it, from a Script or the Host, and let surviving Runs read its properties as Nothing and its Elements as an empty collection.

A retired Target is a disposed object with these additional rules:

- `retireTarget` is a queued Group control alongside `holdTarget`, `releaseTarget` and `cancelTarget`. Within one input it stops the owner, cancels remaining work for the Target, clears any hold and marks the object disposed and retired. Admission during a Pump blocks new Segments for the Target immediately, as a hold does.
- A property read other than `id` returns Nothing at the base key-read rate without a Host call. An Element reference returns Nothing and a count returns 0, without a Host call. Setting a property and Script sends raise `object gone`.
- Host Deliveries, Requests and Decisions addressed to the object are refused with the new Host error `object gone`, at the call or at drain. They do not route to the parent.
- An already disposed object may be retired. Retirement is permanent, including across Save and Restore.

Amends [ADR 0016](0016-messages-reach-scripts-through-core-owned-object-parents.md) for retired objects only. It builds on [ADR 0206](0206-cancelling-work-by-target-skips-script-cleanup.md); retirement performs Target cancellation without Script cleanup.

## Considered Options

- **Keep a Target Hold for the whole lifetime.** Holds keep fresh sends queued indefinitely, and they keep growing mailboxes and accounting.
- **Change disposal itself.** Existing Hosts rely on `object gone` reads, and on Host Deliveries to a disposed object reaching its parent.
- **Add an option to `dispose`.** That would change an existing input, wire message and Trace record. A separate control is negotiated as its own feature and uses the Target Hold admission rules.
- **Call the Host getter after retirement.** The Host may already have bound the external id to a replacement, so a getter could expose another object's data.

## Consequences

Retired objects keep their handle identity and equality, and `isDisposed` returns true. Other Targets and Services keep running.

The save format moves to version 7 for the retired bit and the queued control. The Message Layer negotiates `target-retirement-v1`, which requires `target-holds-v1`. The Host error catalogue adds `object gone`.
