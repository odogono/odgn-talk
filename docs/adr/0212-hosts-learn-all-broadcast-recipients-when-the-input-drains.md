# Hosts learn all Broadcast recipients when the input drains

Two Broadcasts can leave one queued Delivery between them. Its Run may
never start, and even a recipient's final Report cannot tell the Host how
many other recipients remain. For [#2607](https://github.com/odogono/odgn-talk/issues/2607),
report the complete list at selection, including an empty list.

This extends [public Run Accounting](0065-run-accounting-is-returned-to-every-host.md).
Selection is the first point where the Core knows the full list.
[Causal Work cancellation](0210-cancelling-causal-work-between-pumps.md)
can record an input earlier or remove it without selecting recipients.
Reporting at drain preserves each recipient's own Root Delivery and needs
no new saved history.

A missing Report can look exactly like an input still waiting to drain.
New Message Layer bindings therefore require support before starting
Group work. Reactors send the Report only to Hosts that negotiated it,
so older decoders never encounter an unfamiliar tag. The choice lasts
for the Session.

A malformed id can leave work unaccounted for. Assigning one Delivery
to two Broadcasts can count its Fuel twice. We therefore require every
Message Layer binding to [validate drain Reports](../../spec/embedding/broadcast-drain.md#reply-validation)
within each Pump reply before publishing Reports or settling handles
from that reply. These checks need no history across Pumps. If the reply
is corrupt, the Core may already have advanced. The binding treats it as
a transport failure and never retries the admitted operation automatically.
