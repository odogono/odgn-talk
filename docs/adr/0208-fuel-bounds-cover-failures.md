# Fuel Bounds cover failures

A Run can spend more Fuel converting a Host callback's failure Data and
propagating the Error than it would spend converting a successful result.
For [#2584](https://github.com/odogono/odgn-talk/issues/2584), a Fuel Bound
must cover both outcomes under its stated caps. A caller using that bound
to budget work cannot know in advance which outcome the Host will return.

## Consequences

A successful result's Shape places no limit on failure Data. Property reads
and writes, Object Collection callbacks and Capability Operations must allow
for the size of that Data, including Map keys and nested values. Each frame
left during Error propagation contributes its charge. If the caps and the
known call chain cannot bound the work, report the reason the Fuel Bound is
unbounded. The Fuel Estimate can still show the successful path's charges.

[ADR 0138](0138-an-object-collection-is-walked-as-an-eager-snapshot-list.md)
makes an Object Collection walk eager. The collection cap covers member
lookups attempted during one enumeration, including a lookup that fails.
For each possible Object Kind, compare a completed walk, a failed Count
and a failed At after a successful prefix. The first failure ends the walk,
so only one callback can charge for failure Data and only a completed walk
pays for constructing the result list. Take the largest of these costs
across the possible Object Kinds.

The existing caps on text, Bytes and collection items cannot bound every
value. A Pattern has a compiled program and a Function Value can hold
captures. State a cap on the logical size of each value (`valueSize`),
including all its contents. A Host can give a tighter cap for failure Data
(`failureDataSize`) without restricting ordinary results. Both caps apply
to failure Data. These are assumptions for analysis. They do not impose
runtime limits.

Keep successful completion and exceptional exit separate through sequential
work, loops and statically resolved calls. Only a successful prefix can reach
the next operation along the normal path. Combining a failure at every call
would charge for work the Run cannot reach. A caught Error can resume work
in its handler, so the one-failure rule for a walk does not apply to an
entire Run. If propagation depth is unknown or arithmetic exceeds the safe
integer range, report an unbounded result with the reason.
