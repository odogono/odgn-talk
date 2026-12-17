---
status: accepted
---

# Bound value output across a whole request

A Constant can hold two references to its predecessor at each level. After forty levels, writing out the value visits over a trillion leaves. [Named Shapes](0203-a-named-shape-reads-the-shapes-it-names-from-their-constants.md) can do the same. A limit applied after formatting leaves the Host exposed to all that work.

Bound the work of expanding values throughout inspection, formatting and serialization, including intermediate representations. Apply the bound both to individual values and to the request that presents them together. A Variables window refresh can show thousands of individually small previews. An author explicitly expanding a value starts a new request.

Tools may shorten discretionary previews. Successful output defined by the Spec must remain complete and exact. An elision in a [Trace](0018-the-trace-is-the-corpus-case.md) could conceal a difference between Cores, and a [Save](0144-a-save-restores-on-either-core.md) must restore the original state. The same distinction applies within a tool. For example, the Spec defines the value rows of [value inspection](../../spec/session-observation.md#value-inspection).

## Consequences

- Probe a direct Handler return separately from assignment to a Script Variable. The [Persistent State check](../../spec/08-the-abstract-machine-and-the-cost-model.md#charging) excludes the ending Run’s frames, but a ready Run awaiting resumption retains its answer. [Tracing](../../spec/11-the-trace-and-conformance.md#the-trace) must leave execution, Fuel, allocation and outcomes unchanged. Any limit on values leaving a Run must apply even when the Host requests no Trace.
- Use [logical size](../../spec/08-the-abstract-machine-and-the-cost-model.md#logical-sizes) as the basis for normative limits on expansion. Each occurrence counts, so sharing decisions inside a Core cannot change the outcome. Check separately how much encoded output a format can produce for a given logical size.
- A discretionary preview shows the structure that fits and marks omitted parts explicitly. Interactive tools can let the author expand one branch at a time.
- Counting must itself be bounded. Once a value exceeds the remaining allowance, an exact total is unnecessary. Arithmetic overflow must never turn an excessive value into one that fits.

## Alternatives for exact output

[The investigation](https://github.com/odogono/odgn-talk/issues/2522) will compare two approaches where expanding a value can exceed the available budget before selecting a mechanism.

- **Canonical references.** Encode repeated subvalues once and refer to them thereafter. [Racket's graph printer](https://docs.racket-lang.org/reference/printing.html) illustrates the technique. Talk's [value semantics](0001-value-semantics.md) require equal values to yield identical canonical output even if only one Core shares their storage. Compare a Map containing the same Constant twice with one containing two independently constructed equal Maps. Account for the work of finding equal parts, assigning references and reading them back, along with compatibility with existing readers.
- **Limits at the boundary.** Assess whether an oversized value leaving a Run should cause a Limit Fault. This would roll back the Segment even for Scripts that currently succeed. For passive inspection or export, assess a deterministic refusal that preserves Script state.

The choice may differ by format. References can keep a repeated value compact, but even a compact encoding needs protection against large values with few repeated parts.
