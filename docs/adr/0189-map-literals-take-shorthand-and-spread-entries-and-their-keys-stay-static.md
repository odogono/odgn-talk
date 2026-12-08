# Map literals take shorthand and spread entries, and their keys stay static

Maps are NorthTalk's record, message, error and JSON structure, yet map literals made every key be written twice (`{id: id, x: x}`) and could only be extended through `merge` or a copy and `put`, while Map Patterns already had `{name}` and list literals already had `...` ([#2444](https://github.com/odogono/odgn-talk/issues/2444)). A map literal now takes three kinds of entry: `key: value`, the shorthand `name` for `name: name`, and the spread `...e`. Every key a literal writes is still a Word or Text, so the literal's own keys are known at load and `duplicate key` stays a load error. Only a spread brings keys that are not known until run time.

- **Grammar:** `Map ::= '{' ( MapEntry ( ',' MapEntry )* )? '}'` with `MapEntry ::= MapKey Expression | '...' Expression | Name`. After `{` or `,`, `...` starts a spread, a Word or Text followed by `:` a keyed entry, and a Name followed by `,` or `}` a shorthand. The grammar stays predictive LL(2), with no new Reserved Words ([ADR 0019](0019-one-predictive-grammar-with-contextual-keywords.md)).
- **Shorthand is a Name only,** exactly as in `MapPatternEntry`. Reserved Words (`{me}`, `{it}`), Text and longer forms are not shorthand. An unbound Name reports the same load error as reading it anywhere else.
- **Order and overriding:** entries evaluate and apply left to right, and a later value wins, as with `merge`. Under [chapter 3](../../spec/03-values.md#lists-and-maps)'s insertion-order rule, a key that is already present keeps its first position. A key written twice among the literal's own keyed and shorthand entries is a `duplicate key` load error at the second. A written key that overlaps a spread, as in `{...base, status: "done"}`, is allowed and is decided at run time.
- **Spread kinds:** `...e` raises `wrong kind` unless `e` is a map. Nothing is included in that rule, as `list-extend` treats it.
- **Lowering and Cost Model:** a literal without a spread lowers exactly as before, to one `map` with a constant key list. A literal with a spread lowers its first run of written entries, possibly empty, to `map`. Each `...e` then lowers to ⟦e⟧ `map-extend`, and each later run of written entries lowers to `map` `map-extend`. The new `map-extend` pops a map and the map so far, then pushes them merged. It charges `4 + entries(result) / 16` Fuel and allocates `size(result)`. It is attributed to its `...` token, so a `wrong kind` from it points at the bad spread, while each `map` keeps the literal's position.
- **`offer` is an ordinary key:** `MapKey` no longer excludes `offer`, so `{offer: 1}`, `{offer: o}` in a Map Pattern and an `offer` Shape field all work as every other Reserved Word does. [ADR 0060](0060-errors-may-transfer-to-named-recovery-offers-chosen-before-unwinding.md) reserved `offer` because a Command Call `offer x` would be indistinguishable from an offer clause at a statement's start. Inside `{…}` the parser is never at a statement's start, so the exception was broader than its reason.
- **Formatting:** the formatter prints each entry as written. It never rewrites `{x: x}` as `{x}` or back, and there is no lint hint for it yet.

## Considered Options

- **Computed keys `{(k): v}`:** they parse predictively, but they would turn `duplicate key` into a run-time question for every literal that uses one. `the (k) of m` already reads and writes computed keys. They are deferred, not rejected.
- **Lowering a spread to a `set-key` per entry:** a spread's entry count is unknown until run time, so this would need a loop in the lowering, and every key would pay a full `set-key`. One `map-extend` mirrors `list-extend` and keeps the Fuel proportional to the result.
- **Refusing a written key that overlaps a spread:** the overlap is only known at run time, so it would need a new run-time error for what `merge` already allows. Overriding is the main reason to spread a map at all.
- **Treating a Nothing spread as `{}`:** it would hide a missing map where list spreads raise `wrong kind`. A Script that wants this writes `...(m otherwise {})`.
- **Rest capture in Map Patterns (`{a, ...rest}`):** left out. Shorthand already makes literals and patterns symmetric, and no current code asks for the rest of a map.

## Consequences

- Strictly additive: no valid Script changes meaning, and lifting the `offer` exception only accepts code that was refused before. The language version is not bumped by this change alone. It rides the next version together with other language changes.
- The display form writes the key `offer` bare, `{offer: 1}`, as it writes every other Word key. It quoted `offer` only so that a displayed map would read back as source, and that reason is gone ([chapter 11](../../spec/11-the-trace-and-conformance.md#maps)).
- A spread copies a Core-raised error's entries, so the result keeps that error's `message` out of the Trace unless a later entry gives its own `message`.
- Existing `.talk` code, the stdlib included, is not swept to the new forms, so its Fuel and disassembly are unchanged. Spec and tour examples show the new forms.
- One new instruction, `map-extend`, joins `machine.toml`, and both Cores, the conformance corpus and tooling (formatter, LSP, highlighting) change together in one PR. After that PR merges, a new reactor tag is published and Elixir re-pins it.
