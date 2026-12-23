# Shapes

> This is an informative guide to NorthTalk's Shapes: how to describe data once and check it with `is a`, Handler Clauses, function parameters, Built-ins and Checked Mappings. The rules are in [the spec](../../spec/07-libraries-and-the-standard-library.md#shape-checks), and where the two disagree, the spec wins. Capitalised terms are defined in the [glossary](../../GLOSSARY.md). Each `talk` block with `-->` lines is run through `bun run northtalk` in CI; blocks without `-->` show Scripts that rely on Host-supplied Grants or peer Scripts.

NorthTalk values carry no static types, yet untrusted JSON, messages and Host calls still need clear data contracts. A **Shape** describes the values accepted at a check or boundary without transforming them: their Kind, structure, exact scalar literals, Units, Unit Kinds or Object Kinds.

Because a **Named Shape** is just a Constant holding canonical Shape data, one declaration works everywhere: in `is a` tests, Handler **Clause Shapes**, function **Parameter Shapes**, `conforms`/`check`/`explain`, Library exports and `map.transform`.

## Declaring Named Shapes

Declare a Named Shape at the top level with `shape Name is …`. Shapes compose from Kinds, Units, scalar literals, lists, maps, unions (`or`), `optional` and other Named Shapes.

```talk
shape Direction is "ascending" or "descending"
shape Line is {sku: text, qty: number}
shape Invoice is {type: "invoice", amount: GBP, note: optional text, lines: list of Line, ...}

on start args
  put {type: "invoice", amount: 42 GBP, lines: [{sku: "A1", qty: 2}]} into inv
  say "ascending" is a Direction
  --> true
  say "sideways" is a Direction
  --> false
  say inv is an Invoice
  --> true
end start
```

The Shape spelling supports:

| Spelling | Matches |
| --- | --- |
| `text`, `number`, `boolean`, `list`, `map`, `path`, `bytes`, `range`, `civil date`, `instant`, `nothing`, `any`, `value` | That Kind (`any` accepts any encodable data value; `value` also accepts Function Values and Host Objects) |
| `"invoice"`, `42`, `-5`, `10 GBP`, `true`, `false` | That exact scalar literal (numbers match by numeric value `=`; Quantities require the exact Unit too, so `100 cm` does not match `1 m`) |
| `GBP`, `m/s`, `ms` | Any Quantity with that exact Unit |
| `a quantity of length` | Any Quantity in that Unit Kind (e.g. `m`, `cm`, `ft`) |
| `object of door` | Any Host Object whose `objectKind` is `"door"` |
| `list of S` | A list whose every element fits `S` |
| `optional S` | `S` or `nothing` |
| `S or T` | Anything fitting `S` or `T` (unions can hold any number of alternatives) |
| `{k: S, m: optional T, ...}` | A map with required key `k` and optional key `m`; a trailing `...` allows extra keys (without `...`, extra keys are rejected) |

Notice the difference between `note: optional text` and `note: text or nothing` inside a map Shape:

- `note: optional text` allows the key `note` to be **omitted**; when present it must hold `text`.
- `note: text or nothing` requires the key `note` to be **present**, holding either text or `nothing`.

A Named Shape may reference other Named Shapes declared above or below it in the same unit, or imported with `use` from a Library. Recursive Shapes (a Shape that reaches itself) are a load error (`bad shape`).

## Tagged Unions

Scalar literal fields combine with `or` to make a Tagged Union, whose Variants are told apart by a literal under one shared key:

```talk
shape Event is {type: "invoice", amount: GBP} or {type: "refund", reason: text}

on start args
  say {type: "invoice", amount: 50 GBP} is an Event
  --> true
  say {type: "refund", reason: "damaged"} is an Event
  --> true
  say {type: "invoice", reason: "wrong fields"} is an Event
  --> false
end start
```

When a function or Handler takes `e is an Event` and its `match e` has a branch for one Tag, the editor and `northtalk lint` warn about each Variant that no branch could match, and the editor can add the missing branches. So adding a Variant to `Event` points out most of the matches that need updating, in every file linted together or open in the editor's workspace. The warning is cautious: it stays silent where an earlier condition, a Guard or another Handler Clause may already have dealt with a Variant, and for an imported Shape whose Library it can't find. The [tooling guide](../../tooling/stack/README.md#lints) lists its limits. A `match` that means to ignore the rest says so with an `else`, which may be empty.

## Clause Shapes vs. Parameter Shapes

Both Handler Clauses and `function` heads accept `is a S` / `is an S` after a parameter, where `S` is a Kind, `integer`, or a Named Shape in scope. Their behaviour on mismatch is intentionally different:

- **Clause Shapes (on `on` Handlers)** act like a `where` Guard: a mismatch **skips the clause** so the next clause (or Fallback Handler, or Message Path) can handle the message.
- **Parameter Shapes (on `function`)** act as a contract: a mismatch **raises `wrong kind`** on entry, because a function has no second clause to try. Constant parameter defaults are also verified against the Parameter Shape at load time (`bad default`).

```talk
shape Distance is a quantity of length

function withMargin len is a Distance, factor is a number = 0.1
  return len + len * factor
end withMargin

on measure x is a Distance
  say "distance: " & withMargin(x)
end measure

on measure other
  say "other: " & kindOf(other)
end measure

on start args
  measure 100 m
  --> distance: 110.0 m
  measure "not a distance"
  --> other: text
  try
    say withMargin("bad")
  catch {code: c, expected: exp}
    say c & " (expected " & exp & ")"
    --> wrong kind (expected length)
  end try
end start
```

Note that `is a` accepts a Kind name, `integer`, or a Named Shape — not a bare Unit or an inline compound expression. Give a compound or Unit Shape a name first (`shape Weight is kg`, `shape Names is list of text`), then write `is a Weight` or `is a Names`.

## Checking and explaining mismatches

Three Built-ins work on any Shape (a Named Shape or raw Shape data):

- `conforms(value, S)` returns `true` or `false` (`x is a S` is shorthand for `conforms(x, S)`).
- `check(value, S)` returns `value` if it conforms, or raises the first mismatch (`wrong kind`, including its nested `path`).
- `explain(value, S)` returns a list of every mismatch `{path, expected, got, value}` (empty when valid) — useful for form or JSON validation where you want to report every problem at once.

```talk
shape Item is {sku: text, qty: number}
shape Order is {id: text, items: list of Item}

on start args
  put {id: 42, items: [{sku: "A1", qty: "two"}]} into bad
  put explain(bad, Order) into problems
  say the length of problems
  --> 2
  repeat for each p in problems
    say (the path of p) & ": expected " & (the expected of p) & ", got " & (the got of p)
  end repeat
  --> /id: expected text, got number
  --> /items/1/qty: expected number, got text
end start
```

Because `conforms`, `check` and `explain` are Built-ins, `is a` and `conforms` work in `where` Guards too. Remember that a `shape` declaration is a Constant holding plain Shape data — so you can export it from a Library (`use Order from orders`) and pass it to functions or `map.transform`.

## Checked Mappings with `map.transform`

When you need to validate, reshape and convert untrusted input (such as decoded JSON) in one pass, `transform(value, mapping)` from the `map` Library combines selection paths, `input`/`output` Shapes, restricted unary `transform` callbacks and missing-field policies (`"error"`, `"skip"`, `"default"`). It returns either `{ok: true, value: output}` or `{ok: false, errors: diagnostics}`:

```talk
use transform from map

shape PositiveQty is number

function parseQty raw is a text
  return raw as number
end parseQty

on start args
  put {
    rules: [
      {from: ["customer", "name"], to: ["who"], input: "text"},
      {from: ["qty"], to: ["count"], input: "text", transform: parseQty, output: PositiveQty},
      {from: ["note"], to: ["note"], input: "text", missing: "default", default: ""}
    ]
  } into mapping

  put transform({customer: {name: "Ann"}, qty: "3"}, mapping) into res
  say the ok of res
  --> true
  say the value of res
  --> {who: "Ann", count: 3, note: ""}
end start
```

A `transform` callback runs as a restricted callback: it can compute and convert values, including calling functions with Parameter Shapes, but cannot call Capabilities or suspend.

## Host-side Shapes

Hosts use the exact same Shape model when declaring Capability Operations (`defineCapability`), Object Kinds and Host Manifests, and when checking values at the Host boundary. For the embedding constructors (`shape.literal`, `shape.listOf`, etc.), see [Embed in a TypeScript app](../embedding-typescript.md), the [Go guide](../../impl/go/README.md), the [Zig guide](../../impl/zig/README.md) and [chapter 9](../../spec/09-embedding.md#shapes).

## Further reading

- [Shape checks and declarations](../../spec/07-libraries-and-the-standard-library.md#shape-checks) and [Checked Mappings](../../spec/07-libraries-and-the-standard-library.md#checked-mappings) in the Specification.
- [ADR 0168](../adr/0168-scripts-declare-named-shapes-in-an-english-spelling.md) (Named Shapes), [ADR 0171](../adr/0171-a-handler-clause-may-require-a-shape-of-a-parameter.md) (Clause Shapes), [ADR 0191](../adr/0191-shapes-accept-scalar-literal-values.md) (literal Shapes), [ADR 0192](../adr/0192-functions-may-require-a-shape-of-a-parameter.md) (Parameter Shapes) and [ADR 0081](../adr/0081-mappings-compose-shapes-with-restricted-transformations.md) (Checked Mappings).
- [The tour](../tour.md) for a quick overview alongside the rest of the language.
