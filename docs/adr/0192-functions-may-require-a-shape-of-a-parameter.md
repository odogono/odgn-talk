# Functions may require a Shape of a parameter

Handler Clauses can declare Clause Shapes in their heads ([ADR 0171](0171-a-handler-clause-may-require-a-shape-of-a-parameter.md)), while `function` parameters accept only `Name (= Expression)?` ([ADR 0035](0035-trailing-function-parameters-may-have-constant-defaults.md)). Real functions — including nearly every export of `spec/stdlib/list.talk` and `spec/stdlib/map.talk` — therefore repeat boilerplate kind checks (`needList`, `needText`, `needFunction`) at the top of their bodies, hidden from readers and tooling ([#2445](https://github.com/odogono/odgn-talk/issues/2445)). A `function` parameter may now carry a **Parameter Shape** (`is a S` / `is an S`), which enforces the Shape on entry and raises an error on mismatch.

```talk
function sum xs is a list
  if xs is empty then return 0
  -- …
end sum

function sort xs is a list, direction is a text = "ascending"
  -- …
end sort
```

- **Terminology:** a Handler Clause's `is a S` remains a **Clause Shape** (Guard semantics: a mismatch skips the clause). A `function`'s `is a S` is a **Parameter Shape** (contract semantics: a mismatch raises an error, because a function has no second clause to try).
- **Grammar:** `Parameter ::= Name ( 'is' 'not'? Article Kind )? ( '=' Expression )?`. What may follow `is a` / `is an` is exactly what Clause Shapes and the expression `is a` accept: any Kind name, `integer`, or a Named Shape in scope (a bare Unit is `unknown kind`, as after the expression `is a` and in Clause Shapes; [chapter 3](../../spec/03-values.md#kinds)). `is not a` / `is not an` parses and reports the existing `negated shape` load diagnostic at `not`. Inline compound Shapes (`is a list of text`) and parameter Destructuring on `function` stay deferred.
- **Run-time meaning:** Parameter Shapes are checked left to right on entry to the function body, before its statements run, so direct calls, imported Library calls and Function Value calls (including cross-Script calls) all enforce the same contract.
  - A mismatch raises `check`'s exact error (`wrong kind` with `expected`, `got`, `value` and optional nested `path`; or `not encodable` when a Function Value sits inside a data-only Named Shape), and `is an integer` raises `wrong kind` with `expected: "integer"`.
  - No `argument` field is added, and `at` points at the failing parameter's `is` in the function head. For stdlib Libraries, [ADR 0037](0037-errors-raised-in-stdlib-code-point-at-the-scripts-call.md) automatically rewrites `at` to the Script's call site; for user Scripts and user Libraries, `at` points at the parameter check in the callee.
  - Checks run uniformly on every parameter slot on entry, including slots filled by a default.
- **Defaults and load rules:**
  - Each parameter's constant default ([ADR 0035](0035-trailing-function-parameters-may-have-constant-defaults.md)) is evaluated by the unit's initialiser at load time and checked against its Parameter Shape. A non-conforming default (whether a literal, Constant or Built-in expression) reports a new load diagnostic **`bad default`** at the default expression's first token. If the initialiser already raised `initialiser failed` or the Parameter Shape itself failed load validation, `bad default` is not cascaded.
  - Direct calls to a `function` with literal arguments remain runtime-checked only (no load-time `wrong argument` diagnostic), matching Clause Shapes and allowing Scripts and tests to exercise `wrong kind` under `try`/`catch`.
- **Lowering and Cost Model:**
  - A Kind or `integer` Parameter Shape lowers to `load p`, `check-kind <kind>` at the parameter's `is`. The new instruction `check-kind <kind>` pops 1 value, pushes 0, uses the existing `test` cost key (`fuel = "1"`, 0 alloc — 2 Fuel total with `load`, needing no new cost row in `costs.toml`), and raises `wrong kind` if the value doesn't fit.
  - A Named Shape Parameter Shape lowers to `load p`, `load-definition S`, `call-builtin check 2`, `pop` at the parameter's `is`, charging `check`'s exact Fuel (`4 + scanned`) and raising `check`'s exact error without a second shape-checking opcode.
  - Both forms are pure and non-suspending, so functions with Parameter Shapes remain eligible as restricted callbacks (e.g. `map.transform`, [ADR 0081](0081-mappings-compose-shapes-with-restricted-transformations.md)).

## Considered Options

- **Lowering Kind Parameter Shapes to `call-builtin check 2` with a string constant:** avoids a new instruction for the 15 Kinds, but cannot handle `integer` (which is not a Shape Kind) and costs ~12 Fuel per parameter instead of 2 Fuel. Adding `"integer"` as a Shape Kind was rejected because `integer` is deliberately a value test rather than a Kind ([chapter 3](../../spec/03-values.md#kinds)).
- **Pointing `at` at the caller's call site for user functions (and adding `argument`):** mirrors Capability boundaries, but breaks the user-Library vs stdlib boundary established by [ADR 0037](0037-errors-raised-in-stdlib-code-point-at-the-scripts-call.md) and complicates cross-Script Function Value calls.
- **Load-time `wrong argument` on direct `function` calls with literal arguments:** mirrors Capability calls, but prevents Scripts and tests from calling a function with bad literals inside `try`/`catch`, and stays consistent with #2054's rule of no static type inference beyond Capability boundaries.
- **Inline compound Shapes (`is a list of text`) and parameter Destructuring on `function`:** deferred. Compound Shapes after `is a` would either diverge from Clause Shapes and `is a` expressions or create expression ambiguity with `or` and `of`; Destructuring on `function` would mix `no match` errors with `wrong kind` Shape checks.
- **Migrating `spec/stdlib/` in the same change:** deferred to a follow-up. `spec/stdlib/` is normative Spec source whose exact Fuel is pinned across the Corpus, and `needInteger("abc")` currently raises `expected: "number"` rather than `"integer"`, which deserves its own compatibility check once both Cores ship Parameter Shapes.

## Consequences

- Strictly additive: no existing `function` changes meaning, and the construct stays on the Beginner Surface (no Advanced tags).
- Grammar & diagnostics: `Parameter` gains optional `'is' 'not'? Article Kind`; `diagnostics.toml` adds `bad default` and broadens `negated shape` to cover `function` heads alongside Handler heads.
- Abstract Machine: `machine.toml` will add `check-kind <kind>` in the Core PRs (cost `test`, error `wrong kind`).
- Tooling: the formatter prints `function` heads canonically, and the LSP shows Parameter Shapes in function signatures, hover and completion.
- Delivery is staged per `docs/agents/spec-changes.md`: Spec PR (prose, Data Files, reference parser and `staged.talk`) first, then Core PRs (TS, Zig), tooling, Elixir pin updates, and an optional follow-up for `spec/stdlib/` migration.
