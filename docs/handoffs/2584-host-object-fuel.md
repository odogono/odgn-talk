# Fuel Bounds and Host Object costs

[Issue #2584](https://github.com/odogono/odgn-talk/issues/2584) covers the
second change below. The first supplies the failure accounting that makes
those bounds safe. Both changes are tooling only. Keep runtime charges,
the Cost Model and language semantics unchanged.

## Design base

- **Required base** is `3dc3992dc243c2abde9a336ae14f7c94055edbc9`,
  including the property-read estimator from #2585. The second change
  also requires the first. See [Charging](../../spec/08-the-abstract-machine-and-the-cost-model.md#charging),
  [logical sizes and rates](../../spec/data/costs.toml),
  [Object Elements](../../spec/embedding/object-elements.md) and
  [ADR 0208](../adr/0208-fuel-bounds-cover-failures.md).
- **Implemented so far** is getter cost and successful result accounting.
  Both implementation changes below remain open.
- **Design approved.** No new corpus expectations need first blessing.

## 1. Bound successful completion and exceptional exit

- [ ] In [the estimator](../../tooling/stack/src/fuel.ts), accept the original
  five caps unchanged. Add optional `valueSize` (262,144 logical bytes)
  and `failureDataSize` (4,096 logical bytes). Default each independently.
  Require safe integers of at least 16 for both, including in the language
  server. An empty failure Map takes 16 bytes. Explain invalid settings.
- [ ] Count every value's full logical size, including Map keys and values,
  container overhead and nested contents. Use tighter proven limits from
  Shapes and known values. Use `valueSize` where the other caps do not
  suffice, including Patterns and Function Values. Test long keys, nested
  values and nonempty text with a zero collection cap.
- [ ] For every Host callback that can fail with Data, allow up to
  `F = ceil(min(valueSize, failureDataSize) / 32)` Fuel for conversion
  on that exit. This replaces successful result conversion on that path.
  Apply it to property reads and writes, Object Collections and Capability
  Operations. A successful result Shape cannot constrain failure Data.
- [ ] Carry separate maxima for successful and exceptional exits through
  branches, bounded loops and resolved calls. Only the successful prefix
  reaches the next normal instruction. Charge 4 Fuel once per frame left
  by propagation. Include failures unrelated to Host callbacks when
  accounting for propagation. Test an early failure, a late failure and
  a failure through multiple frames. Do not add mutually exclusive exits.
- [ ] Return the larger maximum as the Fuel Bound. Keep recursion, indirect
  Function Value calls, unresolved catch searches and unknown propagation
  depths unbounded. Report unsafe arithmetic as an explicit reason before
  precision is lost, including intermediate products and sums.
- [ ] Show both maxima in the hover when exceptional exit raises the bound.
  Display effective assumptions, including the enumeration cap. Keep the
  advisory Fuel Estimate distinct. Update the tooling guide and test
  defaults, overrides, smaller value caps, invalid settings and overflow.
- [ ] Extend [corpus verification](../../tooling/stack/tests/fuel-corpus.test.ts)
  to attributable `outcome=errored` Runs. Check only the upper bound for
  these Runs. Use lifetime Fuel, the entry Handler and applicable clause
  dispatch charges. The Error location can name a callee. Track exclusions
  such as ambiguous fallback dispatch and cases that deliberately exceed
  caps. Preserve completed Run checks and exercise both caught and
  uncaught failures.

## 2. Account for writes and Object Collection operations

- [ ] Parse `setCost` in the [manifest](../../tooling/stack/src/lsp/manifest.ts).
  Forward setter costs, writability and collection declarations from both
  the language server and corpus setup. Extend `FuelProperty` and
  `FuelObjects` compatibly with optional fields alongside existing maps.
- [ ] With absent or empty Object Kind information, retain known instruction
  costs, expose open terms and report these writes and collection operations
  as unbounded. An omitted optional setter cost on a declared writable
  property means zero. Exclude read-only setters.
- [ ] Prove the receiver from the operands, including `me` and named objects
  below complex assigned expressions. Narrow only where all incoming paths
  justify it. Otherwise maximize across eligible Object Kinds. Match
  literal property names and consider all possible writable properties
  for unknown keys. Use At for known numeric positions, Find for known
  text names and the dearer callback for unknown selectors.
- [ ] Keep generated rates exactly once. Add the setter charge for both
  write instructions. For successful lookup or count add the selected
  callback charge and 1 Fuel for conversion. Preserve conservative minima
  when validation or retirement can skip work.
- [ ] For each candidate Object Kind let `C` be Count Fuel, `A` be At Fuel
  and `n` be the collection cap. Compare these totals before propagation.
  The cap includes any attempted lookup that fails.

  | Outcome | Instruction and callback Fuel |
  | --- | --- |
  | Completed enumeration | `3 + C + 1 + n × (A + 2)` |
  | Count failed | `3 + C + F` |
  | At failed after k successes, 0 ≤ k < n | `3 + C + 1 + k × (A + 1) + A + F` |

  Only a completed enumeration pays the generated list construction term
  of 1 per member. At cannot fail when no member lookup is attempted.
  Maximize whole outcomes across kinds. Keep the successful per-member
  term visible in the Fuel Estimate. With C = 7 and A = 3, show 11 fixed
  Fuel plus 5 per member.

- [ ] Add exact numerical [unit tests](../../tooling/stack/tests/fuel.test.ts)
  for both setter forms, known and unknown receivers and selectors, empty
  and missing declarations, zero members, failure on the last member and
  competing kinds with different Count and At costs. Assert actual corpus
  coverage of `objects/properties`, `objects/element-references` and
  `objects/element-walks` with nonzero callback costs. A skipped case or
  an unbounded result alone cannot establish numerical coverage.
