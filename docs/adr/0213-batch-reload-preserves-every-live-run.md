# Batch Reload preserves every Live Run in the original Script Group

A developer edits the Script that opens a gate and moves the gate in the same
[World transaction](https://github.com/odogono/odgn-ecs/blob/efd1d3192aeea3f013245628feab7b51e717e15c/docs/adr/0012-reload-edl-and-scripts-together.md).
Another Script is waiting for a prompt. Even if the World rolls back, the
original caller must still receive the answer exactly once. For
[#2617](https://github.com/odogono/odgn-talk/issues/2617), the Host can
[replace Scripts together](../../spec/embedding/batch-reload.md) in the
original Group. It owns the external transaction and decides when to commit.

## Why keep the Group

[Partial Restore](0143-a-restore-may-reload-only-the-scripts-whose-code-changed.md)
can preserve a suspended Run. Its [Request future](../../spec/10-save-and-restore.md#what-a-save-leaves-out)
still belongs to the old Group. A delivery id alone cannot reconnect the caller.

Sequential [Reloads](../../spec/10-save-and-restore.md#reload) can leave an
earlier edit applied when a later Script fails to load. Even validating all
sources first leaves a risk. Discarding a Run can require a
[participant rollback](0048-segment-bound-effects-use-one-host-participant.md)
whose failure stops the whole Group. Batch Reload therefore refuses any
change to a Script with a Live Run, even a comment edit in another Handler.
Ordinary Reload remains available to a Host willing to discard work.

Compare exact code identities and leave matching Scripts alone. A queued
Function Value call also protects its Home Script. It may already have passed
the staleness check at drain, and a caller is waiting for that code to run.
For a retained function that nobody has called, the Host decides whether
invalidation is acceptable. Likewise, only the Host knows whether losing a
variable or changing a queued message's Handler is safe for its application.

## Why separate review from reservation

Play can continue while the Host reviews an immutable Reload Plan. Preparation
rechecks the assumptions that mattered to that review. A new conflict requires
a fresh preview. If health simply fell from 63 to 57, carry 57. Comparing a
whole Group fingerprint would also reject unrelated progress.

Reserve only that Group, across separate completed exchanges. One Elixir
Instance Owner may serve several Worlds. Holding its exchange open throughout
the World transaction could block all of them. The reservation covers automatic
driving too. A prompt answer can arrive while the Host is committing, and the
adapter must keep it until normal driving resumes.

After World commit, even an allocation failure sending the publication decision
would strand the Host. Preparation therefore reserves resources through the
final reply. Grant release hooks still run once on publication, but cannot
admit new work into the reserved Group. A hook could otherwise submit a call
to the very function that preparation established had no waiting caller.

## Why the Host resolves the attempt

A timeout or a dead caller cannot establish rollback. Resuming old Scripts
against a committed World would be unsafe. The Host gives each attempt an id
before preparation so another caller can recover even a lost preparation reply.
Keep the reservation until the Host resolves it or destroys the Group. Retain
the result for retries and retire the id after release so a delayed decision
can never act on another attempt.

This guarantee lasts for the living instance. A save cannot reconstitute the
Host transaction. Only published code changes enter replay, together in one
input. See the [implementation handoff](../handoffs/2617-batch-reload.md)
for the staged interfaces and failure cases.
