# `repeat for each` can walk an integer Range by a signed step

The Standard Library maintains manual counters to walk positions backwards in `reverse`, `trimEnd` and `mappingWrite` ([#2503](https://github.com/odogono/odgn-talk/issues/2503)). A `by` clause on `repeat for each` lets the loop walk an integer Range by a signed integer step. The loop reads the two ends directly, so the Range itself keeps its existing meaning.

This narrows ADR 0034's one-at-a-time walk and ADR 0036's statement that `repeat for each` stays unchanged. Both rules still apply when the loop omits `by`.

## Consequences

- Omitting `by` keeps the step at +1. A loop over `5..1` still runs zero times. In particular, `1..(the length of xs)` remains empty for an empty list ([ADR 0036](0036-a-ranges-ends-are-read-with-two-built-ins.md)).
- The Range keeps its two ends, equality, membership, list reading, chunk behaviour, Host representation and Value Encoding ([ADR 0034](0034-numbers-never-have-a-positive-exponent-and-ranges-are-a-value-kind.md)). Ranges with fractional ends or Quantity ends remain ineligible for iteration.
- The walk uses constant auxiliary space. Beyond fixed setup and termination costs, traversal Fuel depends on the number of positions visited, regardless of the distance skipped.
- Use `reverse(xs)` when the reversed list is useful. Walk positions backwards when the index matters or a reversed copy would be wasteful. Other collections keep their existing traversal order.

## Considered Options

- **Store the step on the Range.** This would let a Script pass a stepped sequence around, but would require rules for membership, equality and chunk selection as well as a representation at the Host boundary. The three library loops need only the positions during iteration.
- **Return a list from a library function.** Constructing every position up front spends space proportional to the sequence length even when the loop exits on its first pass.

## Loop semantics

The `for each` head accepts `Pattern in Expression` followed by an optional `by Expression`, before `counting` and `collecting`. A signed step covers both directions with one contextual word already in the grammar. There is no separate `down to` form.

This example uses the proposed syntax with a stored Range and a step read from a variable.

```text
put 10..1 into positions
put -3 into stride
repeat for each i in positions by stride counting k collecting [k, i] into visited
end repeat
```

The loop collects `[[1, 10], [2, 7], [3, 4], [4, 1]]` into `visited`. Although `the length of positions` is zero, the loop reads the two ends directly. A stored Range works exactly like a literal. The subject and step expressions are evaluated once each, in that order. Reassigning either variable in the body cannot change the walk. Pass counting and collection follow [ADR 0198](0198-maps-support-is-in-and-repeat-for-each-and-repeat-accepts-counting.md).

A positive step visits positions from the first end while they are at most the second. A negative step visits positions from the first end while they are at least the second. A step pointing away from the second end gives zero passes, so walking `0..1 by -1` safely handles an empty list. Equal ends give one pass with either sign. Stop before crossing the boundary, even if the next addition would overflow. For example, `1..10 by 4` visits 1, 5 and 9.

With an explicit `by`, a non-Range subject raises `wrong kind` with `expected` set to `"range"`. A non-integer end or step raises `wrong kind` with `expected` set to `"integer"`. This follows chapter 4's rule for Range ends. A text or Quantity step gets the same `"integer"` expectation as a fractional number.

A zero step raises `out of domain` with `function` set to `"by"` and `value` set to the evaluated step value as given (so `0.0` reports `0.0`, matching other `out of domain` errors), even for an otherwise empty walk. Both signs are valid and only zero is excluded, so we treat zero as outside the domain of the stepping operation. This extends the error catalogue's use of `function` for operations such as `element` to the clause name `by`.

## Execution and compatibility

An explicit `by` lowers to the subject expression, the step expression and a new `iterate-by` instruction. It consumes both operands and produces a stepped iterator for the existing `next` instruction. Keeping validation and advancement in the iterator gives every Core one rule for termination and avoids a sequence of arithmetic and branch instructions on each pass.

Omitting `by` preserves ordinary `iterate` lowering and costs. Explicit `by 1` uses the stepped path. Both expressions pay their usual costs. Iterator creation costs 2 Fuel, and each `next`, including the exhaustion probe, costs 2 Fuel and allocates nothing.

The stepped walk accepts the full 34-digit integer domain. Integer-valued decimals such as `-2.0` qualify, and `0.0` is a zero step. Neither the interval width nor the pass count needs to fit a native counter. Execution limits still apply.

After both expressions succeed, `iterate-by` checks the subject kind, the first end, the second end, the step's integer value and finally that the step is nonzero. An error evaluating the step therefore precedes a subject kind error, `1.5..2.5 by 1` reports `1.5`, and `1..2.5 by 0` reports `wrong kind` on `2.5` before checking the step. The iterator uses exponent zero for its step, cursor and yielded integers. The original Range retains its ends as written.

Construction charges 56 bytes of allocation, comprising 24 bytes of iterator overhead and 16 bytes each for the step and cursor. In `costs.toml`, give `stepped iterator` its own `[[size]]` rule of `56 + size(v)`, where `v` is the subject. The ordinary `iterator` rule stays at `24 + size(v)`. Empty and exhausted iterators reserve the same space.

## Save and restore

The ordinary iterator's unsigned position and remaining count cannot represent the signed step and full-domain cursor. Add a distinct shared stack-slot variant (`slot` tag `5`, `stepped iterator`) whose `stepped iterator` record holds `subject` (`value`), `step` (`decimal`) and `cursor` (`optional decimal`). After yielding 7 in `10..1 by -3`, the cursor is 4. It is absent on an empty walk and as soon as the final position has been yielded, even while the last body is suspended.

Restore rejects malformed state with `invalid save`. Check that `subject` is a Range with integer ends, that `step` is nonzero, and that both `step` and any `cursor` are canonical integers (`exponent = 0`, `coefficient < 10^34`, and not raw negative zero `negative = true, coefficient = 0`). A present cursor must lie between the ends in the direction of travel and differ from the start by a whole multiple of the step. For example, 5 is unreachable in `10..1 by -3`.

Keep the ordinary iterator encoding. Ordinary and stepped iterators share one reference table in `save-format.toml`. Assign references in order of first write across both variants. Write each iterator in full once and use its `shared` reference on subsequent occurrences, and reject with `invalid save` any `shared` reference whose target belongs to the other variant. The new slot variant changes a required section, so advance the save-format version (4 to 5 on the design base). Because slot tag `5` is additive, version 5 readers continue to read versions 1–4 with their defaults while earlier readers fail the version check on version 5 saves with `save mismatch` under [ADR 0144](0144-a-save-restores-on-either-core.md).

Cross-Core replay must cover ascending and descending walks suspended in the body, including during the final pass. At equivalent boundaries, restoration preserves bindings, pass count, remaining positions, Fuel consumption and State Fingerprint.

## Tooling

Stepping belongs to the Beginner Surface under [ADR 0027](0027-layers-are-a-tooling-view-over-one-language.md). Teach positive steps alongside ordinary Ranges and negative steps with countdowns. Stepped Range values, fractional or Quantity walks, stepping through other collections, new reverse Built-ins and stepped chunk selection are outside this decision.

The formatter preserves explicit steps, including `by 1`, so formatting twice gives the same source and formatting preserves lowering. Offer `by` completion after any `for each` subject before `counting` or `collecting`, with help explaining the integer Range requirement. Include the step expression in diagnostics, references, rename and definition lookup. Keep existing lints sound with `by`: `suggest-whose` must ignore stepped loops and `suggest-collecting` must preserve `by`, while `suggest-range-loop` also rewrites countdown and constant-step `repeat while` loops with `by` ([#2513](https://github.com/odogono/odgn-talk/issues/2513)).

For a valid head with statically known integer ends and step (recognizing `const` literals with optional unary `negate`, since negative numbers lower to `const` followed by `negate`), the Fuel Estimate uses zero passes if the step points away from the destination. Otherwise the full walk takes `1 + floor(abs(end - start) / abs(step))` passes. Compute the difference exactly even when it exceeds 34 digits. When the pass count is unknown, statically invalid (such as `by 0`, `by 0.5`, or non-integer ends), or exceeds `Number.MAX_SAFE_INTEGER`, use the supplied `times` cap on loop iterations to compute the Fuel Bound, and report the bound as unknown when no cap or other upper limit is supplied. The ordinary Range length would give zero for `100..1 by -1`, which visits 100 positions. Ordinary `iterate` over a Range with statically known integer ends counts its passes the same way with a step of +1, giving zero for `10..1` ([#2514](https://github.com/odogono/odgn-talk/issues/2514)). It keeps the collection cap when either end or the pass count exceeds `Number.MAX_SAFE_INTEGER`, and otherwise keeps its existing collection and chunk caps. Either loop counts a Range's passes only when every path into its iterator instruction builds that Range. A branch such as `n otherwise 10..1` can reach the loop with `n`, so that loop keeps its cap.

## Adoption and verification

Migrate `list.reverse` (using `by -1` with `collecting`), `text.trimEnd` (using `by -1`) and the downward walk in `map.mappingWrite` (leaving its upward walk untouched) once the Cores accept the syntax. Cover empty walks and review changed Fuel expectations. Ordinary iteration and explicit `by 1` must agree on the positions for every integer Range across the full 34-digit domain (the ordinary iterator fixes in [#2506](https://github.com/odogono/odgn-talk/issues/2506) and [#2507](https://github.com/odogono/odgn-talk/issues/2507) have landed on `main`).

Cover literal and stored Ranges, expression evaluation and mutation, validation order, equal and misdirected ends, overshoot and extreme integers. Exercise Destructuring and `no match`, nested loops, `next repeat`, `exit repeat`, and `counting` and `collecting` both separately and together. Check unchanged Range behaviour, Disassembly, Fuel, allocation, preemption and malformed saves.

Follow the design and issue handoff with one coordinated implementation PR. The Spec, Data Files, generated tables, reference parser and lowering, Cores, save consumers, tooling, Corpus and library changes move together because instruction coverage requires a Disassembly Case and the save readers and writers must agree. New expectations require human first blessing.
