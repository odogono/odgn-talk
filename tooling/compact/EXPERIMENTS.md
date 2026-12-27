# NorthTalk Compact — Milestone 1 Early Experiments & Revised Estimates

This report records the five early prototype experiments required by
[#2665](https://github.com/odogono/odgn-talk/issues/2665) before expanding the
Compact grammar in Milestones 2–5. Every finding below is backed by runnable
tests in [`tests/experiments.test.ts`](tests/experiments.test.ts) against the
real TS Core (`@northtalk/ts`).

## Summary of findings

| # | Area | Result | Measured impact | Action for Milestones 2–6 |
| --- | --- | --- | --- | --- |
| 1 | Unknown receiver kinds | **Viable with runtime dispatch + type guard** | +51 Fuel per dynamic read (`73` vs `22` Fuel); +1 call frame | Emit `key is a number and key >= 0` so non-numeric keys keep `wrong kind` (not `can't compare`). Use static lowering when receiver kind is known. |
| 2 | Effectful indexing & Guards | **Viable in statements; helper blocked in Guards** | +40 Fuel for hoisted 2D write (`88` vs `48` Fuel); `LoadError: not in a guard` for helper calls | Hoist temporaries left-to-right in statements; emit bounded inline conditionals inside `where` Guards (never helper calls). |
| 3 | Public name conflicts | **Diagnose public, rename locals** | 0 runtime Fuel overhead | Reject reserved public names (`fn add`, `on put`, `state end`) with suggestions; rename body locals (`_nt_add`) and map local names in Milestone 6 debugger. |
| 4 | Lambda captures | **No accidental outer-temp capture** | `captures = 1` (only referenced locals) | Give each Lambda body its own temporary scope/hoist list so temporaries stay body-local. |
| 5 | Temporary lifetime across save | **Must clear temps before suspension** | `7,511` → `1,338` bytes (**−82%**) for +2 Fuel | Emit `put nothing into _nt_tmp` after consuming temporaries in any suspending body (or reuse cleared slots). |

---

## Experiment 1: Unknown receiver kinds (`x[k]`)

### Problem

On `x = "fast,pan"`, translating `x[0]` naively to `item 1 of x` yields
`"fast"` (comma-delimited item) instead of `"f"` (first Character). A general
`x[k]` must dispatch across `map`, `text`, `bytes`, `list`, `range` and `path`
without coercing `"0"` to an index.

### Prototype and unexpected finding

Testing a private `_nt_get(recv, key)` helper on all six receiver kinds
confirmed that:

- `"fast,pan"[0]` → `"f"`, `"fast,pan"[-1]` → `"n"` (`character … of recv`)
- `["fast", "pan"][0]` → `"fast"` (`item … of recv`)
- `{length: 99}["length"]` → `99` (`the (key) of recv`)
- `<<0x41, 0x42>>[0]` → `65` (`byte … of recv`)
- `(10..12)[0]` → `10` (`item … of recv`)
- `(/users/1/name)[0]` → `"users"` (`item … of recv`)

**Finding:** A naive index shift `(if key >= 0 then key + 1 else key)` raises
`can't compare` when given a non-numeric key like `["a", "b"]["0"]`, whereas
traditional NorthTalk raises `wrong kind`. Guarding the comparison as:

```talk
(if key is a number and key >= 0 then key + 1 else key)
```

preserves `wrong kind` identically. (Milestone 1 already applies this guard in
its dynamic subscript emitter.)

### Measured cost and limitations

- Direct `item 1 of xs`: **22 Fuel**
- Dynamic `_nt_get(xs, 0)`: **73 Fuel** (**+51 Fuel**, plus 1 call-stack frame)
- **Nested writes on unknown kinds** (`rows[r][c] = v`): NorthTalk's Container
  write `put v into item c of item r of rows` requires statically known level
  kinds (`item`, `character`, `byte`, or key). Unknown-kind nested writes in
  Milestone 2 require either a read-modify-write helper chain or explicit
  receiver-kind branching, which increases both code size and Fuel. This
  remains the largest complexity driver in Milestone 2.

---

## Experiment 2: Effectful indexing, short-circuiting and Guards

### Evaluation order and early failure

For `rows[getRow()][getColumn()] = calculate()`:

- **Direct inline write** (`put calculate() into item (getColumn() + 1) of item (getRow() + 1) of rows`)
  recorded `["value", "column", "row"]` — **reversed** relative to authored
  source order.
- **Hoisted temporaries** (`_nt_row`, `_nt_col`, `_nt_val`) recorded
  `["row", "column", "value"]`, produced `[[42]]`, evaluated each operand
  exactly once, and when `getRow()` threw, prevented `getColumn()` and
  `calculate()` from executing (`["row"]`).
- **Fuel overhead:** `48` Fuel (direct static 2D write) vs `88` Fuel (hoisted
  with signed index conversion) = **+40 Fuel**.

### Short-circuiting

Unconditional hoisting before an expression breaks short-circuiting in
`a ?? fallback()` and `cond && xs[getIdx()]`. Milestone 1 rejects effectful
dynamic indexes inside short-circuit right-hand sides rather than silently
miscompiling; Milestone 2 should lower short-circuit expressions that contain
hoisted sub-expressions into conditional `if` statements (with a result temp)
so temporaries run only on the taken branch.

### Critical Guard limitation (`not in a guard`)

NorthTalk `where` Guards prohibit both statements and user-function calls.
Attempting `on check x where _nt_get(x, 0) = "a"` fails at load time with
`LoadError: not in a guard`.

- **What works:** An inline pure conditional expression such as
  `(if kindOf(x) = "text" then character 1 of x else item 1 of x) = "a"`
  loads and executes cleanly inside a `where` Guard.
- **Limitation:** Because Guards have no local let-bindings, duplicating a
  complex sub-expression across inline branches risks exponential growth on
  deeply nested dynamic subscripts (e.g. `a[b[c[0]]]`). In Milestone 2+, keep
  Guards to inline conditionals for simple operands, bounded by
  `maxOutputRatio`, and diagnose unsupported complex subscripts in Guards
  explicitly.

---

## Experiment 3: Public name conflicts

- Public declarations (`on`, `fn`, `state`, `const`) whose names are NorthTalk
  reserved words (`add`, `put`, `set`, `end`, `to`, etc.) cannot be emitted
  under their authored spelling without syntax failure, and must never be
  silently renamed because Hosts, Libraries and messages observe them.
  Milestone 1 rejects them with `reserved public name` and suggests a
  representable name.
- Body-local variables and parameters with reserved names (`add = 7`) rename
  deterministically (`_nt_add`, avoiding collisions with any user `_nt_*`
  identifier) while preserving map shorthand keys (`{add}` → `{add: _nt_add}`).
- **Limitation:** Live/replay debugger frame inspection will display `_nt_add`
  until Milestone 6 adds source-level local-name mapping metadata.

---

## Experiment 4: Lambda captures

Inspecting `compileSource` output on a body containing both a renamed local
(`_nt_add`) and an unrelated synthetic temporary (`_nt_tmp_0`) confirmed that
NorthTalk's compiler populates a Lambda's capture list strictly from locals
referenced inside the Lambda body (`captures = 1`, not `2`). Unrelated outer
temporaries are **not** captured.

**Design rule for Milestone 2+:** Allocate temporaries per body (each Lambda
owns its own hoist list and temp pool) so a Lambda never references an outer
statement's temporary slot.

---

## Experiment 5: Temporary lifetime across a suspended save

A Handler that populates a 200-element list in `_nt_tmp_0`, extracts one
element, and then suspends at `wait 1 s` was saved via `group.save()`:

- **Un-cleared temporary:** save size = **7,511 bytes**, total Run Fuel = **2,445**
- **Cleared temporary (`put nothing into _nt_tmp_0` before suspension):**
  save size = **1,338 bytes** (**−6,173 bytes / 82% smaller**), total Run Fuel
  = **2,447** (**+2 Fuel**)

**Design rule for Milestone 2+:** Synthetic temporaries live in ordinary local
slots and persist in suspended frames and snapshots unless overwritten. Emit
`put nothing into _nt_tmp` immediately after consuming any synthetic temporary
in a body that contains a Suspension Point (or reuse a bounded pool of cleared
slots). The 2-Fuel cost is negligible compared to preventing unbounded snapshot
and `allocPerRun` retention.

---

## Limitations summary and native-parser check

None of the five experiments blocks the transpiler strategy:

- Known limitations (reserved public names, complex nested dynamic subscripts
  in `where` Guards, Fuel overhead on unknown-kind brackets, and debugger slot
  renaming before Milestone 6) are concrete, diagnosable, and bounded.
- **Native parser recommendation:** Keep the transpiler approach through
  Milestones 2–5. Revisit native parsing only if Milestone 2's unknown-kind
  nested writes or Milestone 3–4's real-Script ports (HTTP, basket property
  tests, webhook rules, Folio) show unacceptable Fuel/budget regressions or
  untranslatable Guard patterns.

## Revised effort estimates

Comparing Milestone 1's actual findings against the initial planning ranges in
[`docs/design/northtalk-compact.md`](../../docs/design/northtalk-compact.md#delivery-and-effort):

| Milestone | Initial range (pw) | Revised range (pw) | Reason for adjustment |
| --- | ---: | ---: | --- |
| 1. Foundation | 2–3 | **Done** | Delivered package, grammar sketch, source maps, CLI and experiments. |
| 2. Core scripting | 3–5 | **4–6** | +1 pw for unknown-kind nested bracket writes, short-circuit temp lowering, and temp-clearing before suspension. |
| 3. Integration | 3–5 | **3–5** | Unchanged; Guard inline-dispatch rules are now known up front. |
| 4. Expressiveness | 4–7 | **4–7** | Unchanged; Guard restrictions and chunk/slice boundaries are clarified. |
| 5. Full coverage | 5–9 | **5–9** | Unchanged; temp clearing integrates cleanly with Joins and `wait`. |
| 6. Tooling | 5–10 | **5–10** | Unchanged; local-name debug metadata fits naturally in debugger mapping. |
| **Remaining total (M2–M6)** | **20–36** | **21–37** | Small upward adjustment (+1 pw) concentrated in Milestone 2's dynamic bracket lowering. |
