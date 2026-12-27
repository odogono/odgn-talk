# Restore repairs stale Join Member Waits after a Timeout Block expires

Older Zig saves can still list Join Members as pending after a Timeout Block ended the Join but before the Run resumed ([#2663](https://github.com/odogono/odgn-talk/issues/2663)). Preserving those Waits would let the Host settle abandoned calls and schedule Pumps for expired work. Both Cores therefore validate the save, then repair those Waits on restore using the existing `cut` field.

This narrows the fingerprint guarantees in [ADR 0142](0142-saved-state-is-compared-by-state-fingerprint.md) and [ADR 0144](0144-a-save-restores-on-either-core.md). The original fingerprint describes the saved state. Both Cores must agree on the repaired state and its fingerprint, which remains stable on subsequent round trips. [Chapter 10](../../spec/10-save-and-restore.md#repairing-stale-join-member-waits) defines the exception.

Older TS saves can omit the evidence needed to tell an abandoned member from one that already answered ([#2673](https://github.com/odogono/odgn-talk/issues/2673)). Inferring abandonment from a missing answer would invent Trace records. Both readers accept these saves and preserve the evidence they contain. The save format stays at version 9.
