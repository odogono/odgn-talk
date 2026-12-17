---
status: accepted
---

# Bound value output across a whole operation

A Constant can hold two references to its predecessor at each level. After forty levels, writing out the value visits over a trillion leaves. [Named Shapes](0203-a-named-shape-reads-the-shapes-it-names-from-their-constants.md) can do the same. A limit applied after formatting leaves the Host exposed to all that work.

Bound the work of expanding values throughout inspection, formatting and serialization, including intermediate representations. Apply the bound both to individual values and to the operation that presents them together. A Variables window refresh can show thousands of individually small previews. An author explicitly expanding a value starts a new operation.

Tools may shorten discretionary previews. Successful output defined by the Spec must remain complete and exact. An elision in a [Trace](0018-the-trace-is-the-corpus-case.md) could conceal a difference between Cores, and a [Save](0144-a-save-restores-on-either-core.md) must restore the original state. The same distinction applies within a tool. For example, the Spec defines the value rows of [Session inspection](../../spec/session-observation.md#value-inspection).

## Consequences

- A Handler can return a Constant without retaining it in Persistent State. [Tracing](../../spec/11-the-trace-and-conformance.md#the-trace) must leave execution unchanged. Any limit on values leaving a Run must apply even when the Host requests no Trace.
- Use [logical size](../../spec/08-the-abstract-machine-and-the-cost-model.md#logical-sizes) as the basis for normative limits on expansion. Each occurrence counts, so sharing decisions inside a Core cannot change the outcome. Check separately how much encoded output a format can produce for a given logical size.
- A discretionary preview shows the structure that fits and marks omitted parts explicitly. Interactive tools can let the author expand one branch at a time.
- Counting must itself be bounded. Once a value exceeds the remaining allowance, an exact total is unnecessary. Arithmetic overflow must never turn an excessive value into one that fits.

## Alternatives for exact output

[The investigation](https://github.com/odogono/odgn-talk/issues/2522) will compare two approaches for exposed paths before selecting a mechanism.

- **Canonical references.** Encode repeated subvalues once and refer to them thereafter. [Racket's graph printer](https://docs.racket-lang.org/reference/printing.html) illustrates the technique. Talk's [value semantics](0001-value-semantics.md) require equal values to yield identical canonical output even if only one Core shares their storage. Compare a Map containing the same Constant twice with one containing two independently constructed equal Maps. Account for the work of finding equal parts, assigning references and reading them back, along with compatibility with existing readers.
- **Limits at the boundary.** Evaluate a deterministic limit on values leaving a Run, including the effect on Scripts that currently succeed. For passive operations such as describing a Constant, evaluate refusing the request while preserving Script state.

The choice may differ by format. References can keep a repeated value compact, but even a compact encoding needs protection against large values with few repeated parts.
