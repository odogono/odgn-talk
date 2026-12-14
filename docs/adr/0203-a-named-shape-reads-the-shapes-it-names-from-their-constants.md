---
status: accepted
---

# A named Shape reads the Shapes it names from their Constants

[ADR 0168](0168-scripts-declare-named-shapes-in-an-english-spelling.md) lowered a reference to another Shape in the same unit as that Shape's data, written out again in the initialiser. A chain where each Shape names the one before it twice therefore lowered to about 2ⁿ instructions, and loading ran them all, uncharged, since running an initialiser at load costs nothing ([chapter 8](../../spec/08-the-abstract-machine-and-the-cost-model.md#charging)). A 21-line Script took more than 10 s and about 10 GB to load in the TS Core, and a Folio Project opened from a link reaches that path ([#2216](https://github.com/odogono/odgn-talk/issues/2216)). We decided that a named Shape's Name inside another Shape lowers to `load-definition` of that Shape, local or imported, as an imported Shape and a Parameter Shape already did. The initialiser evaluates the unit's own named Shapes first, each after the ones it names, depth-first from each in source order, then everything else in source order as before.

```talk
shape S2 is {a: S1, b: S1}
shape S1 is {a: S0, b: S0}
shape S0 is number
```

This lowers `S0`, then `S1` with two `load-definition S0`, then `S2` with two `load-definition S1`.

## Considered Options

- **A size limit:** a `shape too large` load diagnostic against a new per-Script limit, as `pattern too large` bounds a Text Pattern. It would cap the cost rather than remove it, add a limit for a value no Script needs to be large, and leave open which limit a Library, which loads without a Script's limits, would use.
- **Read only Shapes declared above:** a Shape that names one declared below it would still be written out, so the same chain declared in reverse would still grow exponentially.
- **Insert a dependency just before its first use:** this gives the same values as evaluating Shapes first, but the initialiser's order would be harder to state and to read in a Disassembly.

## Consequences

- A named Shape's value is unchanged: it is still the Shape's canonical data, equal to the inlined data. `is a`, the Shape check Built-ins, `explain`, the Variables window and Save see the same values.
- The lowering changes, so Disassembly Cases that declare a Shape naming another change. The Group Fingerprint hashes source and versions, not code, so a Save made under the old lowering is told apart only by the language version: the change must not ship under `1.0-rc.5`, and rides the next language version.
- Evaluating Shapes first can't change behaviour: a Shape names only kinds, Units, literals and other Shapes, and building its data never raises an error. An initialiser may still use only Constants declared above it, so `constant c = 1 is a S` with `S` declared below is `not constant`, as `conforms(1, S)` is.
- A Shape value can still be exponentially large when counted without sharing, as a Constant built from Constants always could be. Shape checks charge every node as if unshared, so such a check ends in a Limit Fault; bounding the work done before that fault is [#2523](https://github.com/odogono/odgn-talk/issues/2523), and bounding how tools display such values is [#2522](https://github.com/odogono/odgn-talk/issues/2522).
