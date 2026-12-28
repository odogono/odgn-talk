# NorthTalk Compact Grammar (Milestone 2 Prototype)

This document specifies the lexical rules, syntax productions, operator
precedence, semantic contracts, translation rules and positive/negative examples
for the Milestone 1 + 2 experimental prototype subset of NorthTalk Compact
(`.nt`). Shared runtime semantics live in the
[NorthTalk Spec](../../spec/README.md#chapters).

Constructs planned for Milestones 3–5 are listed in [Deferred syntax](#deferred-syntax)
and rejected explicitly at their authored span with `unsupported syntax` and no
partial output.

## Lexical structure

Source text is a sequence of Unicode scalar values. A leading U+FEFF byte order
mark is ignored; U+FEFF elsewhere and lone UTF-16 surrogates are rejected.
Line breaks are LF (`#xA`), CRLF (`#xD #xA`) or CR (`#xD`). Source positions
are 1-based line and 1-based Unicode scalar column (a tab counts as 1).

```ebnf
Token          ::= Ident | Number | Unit | String | RawText | Template
                 | Punctuator | LineBreak
Ident          ::= [A-Za-z_] [A-Za-z0-9_]*
Number         ::= [0-9]+ ( '.' [0-9]+ )? | '0x' [0-9A-Fa-f]+
Unit           ::= ( '1/' UnitFactor | UnitFactor ) ( ( '*' | '/' ) UnitFactor )*
                   /* immediately after Number with optional spaces/tabs,
                      matching spec/data/units.toml */
UnitFactor     ::= UnitName ( '^' [1-9] [0-9]* )?
UnitName       ::= [A-Za-z]+
SingleString   ::= "'" ( SingleChar | TextEscape )* "'"
DoubleString   ::= '"' ( DoubleChar | TextEscape )* '"'
RawText        ::= QuoteFence RawChar* QuoteFence
QuoteFence     ::= '"""' '"'*
Template       ::= '`' ( TemplateChar | TextEscape | Interpolation )* '`'
Interpolation  ::= '${' Expr '}'
LineComment    ::= '//' [^#xA#xD]*
DocComment     ::= '///' [^#xA#xD]*
BlockComment   ::= '/*' ( [^*] | '*' [^/] )* '*/'
Punctuator     ::= '...' | '..' | '??' | '?.' | '=>' | '**' | '==' | '!='
                 | '<=' | '>=' | '&&' | '||' | '+=' | '-=' | '*=' | '/='
                 | '+' | '-' | '*' | '/' | '%' | '&' | '=' | '<' | '>' | '!'
                 | '?' | ':' | '.' | ',' | '(' | ')' | '[' | ']' | '{' | '}'
LineBreak      ::= #xD #xA | #xA | #xD
```

### Escapes and margin stripping

- Single-quoted (`'…'`), double-quoted (`"…"`) and backtick (`` `…` ``) strings
  accept the Spec's backtick escapes: `\b`, `\f`, `\n`, `\r`, `\t`, `\v`, `\0`
  (not followed by a decimal digit), `\xHH`, `\uHHHH`, `\u{H…}` (at most
  `0x10FFFF`, surrogate pairs combined, unpaired surrogates rejected), line
  continuations, and identity escapes (excluding digits `1`–`9` and malformed
  `\x`/`\u`).
- `\${` inside backticks produces literal `${` and never starts an
  interpolation hole.
- Raw fences (`"""…"""`) and backticks with an immediate physical newline after
  the opener follow the Spec's margin-stripped rules
  ([chapter 1](../../spec/01-lexical-structure.md#fenced-text)).
- Line breaks inside comments preserve statement boundaries; a block comment
  spanning a line break emits a line break boundary.

### Statement termination and continuation

- Statements are newline-terminated; semicolons (`;`) are rejected.
- A closing `}` finishes the last statement on its line.
- Line breaks are ignored inside `(...)`, `[...]`, and map `{...}`, or
  immediately after a trailing binary operator, `,`, `?` or `:`.
- Inside a declaration, branch, loop or block Lambda `{ ... }`, line breaks
  terminate statements.

## Milestone 2 grammar

```ebnf
Program        ::= NL* ( Declaration ( NL+ Declaration )* )? NL* EOF

Declaration    ::= DocBlock? ( OnDecl | FnDecl | StateDecl | ConstDecl )
DocBlock       ::= ( DocComment NL )+
OnDecl         ::= 'on' Ident '(' OnParamList? ')' Block
FnDecl         ::= 'fn' Ident '(' FnParamList? ')' Block
OnParamList    ::= Ident ( ',' Ident )* ','?
FnParamList    ::= FnParam ( ',' FnParam )* ','?
FnParam        ::= Ident ( '=' Expr )?
StateDecl      ::= 'state' Ident ( '=' Expr )?
ConstDecl      ::= 'const' Ident '=' Expr

Block          ::= '{' NL* ( Statement ( NL+ Statement )* )? NL* '}'

Statement      ::= IfStmt
                 | ForStmt
                 | WhileStmt
                 | UntilStmt
                 | RepeatStmt
                 | LoopStmt
                 | BreakStmt
                 | ContinueStmt
                 | AppendStmt
                 | PrependStmt
                 | DeleteStmt
                 | ReturnStmt
                 | ThrowStmt
                 | SayStmt
                 | AssignStmt
                 | CallStmt

IfStmt         ::= 'if' Expr Block ( 'else' 'if' Expr Block )* ( 'else' Block )?
ForStmt        ::= 'for' ( Ident ',' )? ForBinding 'in' Expr ( 'by' Expr )? Counting? Block
ForBinding     ::= Ident | '{' MapBindField ( ',' MapBindField )* ','? '}'
MapBindField   ::= ( Ident | String ) ':' Ident | Ident
WhileStmt      ::= 'while' Expr Counting? Block
UntilStmt      ::= 'until' Expr Counting? Block
RepeatStmt     ::= 'repeat' Expr Counting? Block
LoopStmt       ::= 'loop' Counting? Block
Counting       ::= 'counting' Ident
BreakStmt      ::= 'break'
ContinueStmt   ::= 'continue'
AppendStmt     ::= 'append' '...'? Expr 'to' Target
PrependStmt    ::= 'prepend' '...'? Expr 'to' Target
DeleteStmt     ::= 'delete' Target
ReturnStmt     ::= 'return' Expr?
ThrowStmt      ::= 'throw' Expr
SayStmt        ::= 'say' '(' Expr ')'
AssignStmt     ::= Target AssignOp Expr
AssignOp       ::= '=' | '+=' | '-=' | '*=' | '/='
Target         ::= Ident ( '.' Ident | '[' Expr ']' )*
CallStmt       ::= CallExpr
```

### Expressions and precedence (lowest to highest)

| Level | Operators | Associativity | Traditional NorthTalk |
| --- | --- | --- | --- |
| 0 | `(a, b) => e`, `x => e`, `(a) => { … }` | right | `given a, b: e` / `given a … end given` |
| 1 | `c ? a : b` | right | `if c then a else b` |
| 2 | `??` | left | `otherwise` |
| 3 | `\|\|` | left | `or` |
| 4 | `&&` | left | `and` |
| 5 | `==`, `!=` | left (grouped in `.talk` if chained) | `=`, `<>` |
| 6 | `<`, `<=`, `>`, `>=`, `in` | left (grouped in `.talk` if chained) | `<`, `<=`, `>`, `>=`, `is in` |
| 7 | `&` | left | `&` |
| 8 | `..` | non-associative | `..` |
| 9 | `+`, `-` | left | `+`, `-` |
| 10 | `*`, `/`, `%`, `div` | left | `*`, `/`, `mod`, `div` |
| 11 | unary `-` | prefix | `-` (looser than `**`: `-2 ** 2` is `-(2 ** 2)`) |
| 12 | `**` | right | `^` (negative exponent `2 ** -2` parses via unary) |
| 13 | unary `!` | prefix | `not` (parenthesised inside comparisons/arithmetic) |
| 14 | `x[i]`, `x[a:b]`, `x.k`, `x?.k`, `f(a, …)` | postfix | receiver-kind read/slice, `x's k`, `the optional k of x`, `f(a, …)` |
| 15 | literals, `name`, `[… , ...xs]`, `{… , ...m}`, `(e)` | primary | same, with string re-encoding |

Notes on precedence and grouping:

- Unary `-` binds looser than `**`: `-2 ** 2` parses as `-(2 ** 2)` (`-4`),
  while `2 ** -2` parses as `2 ** (-2)` (`0.25`).
- Unary `!` binds tighter than comparisons (`!a == b` is `(!a) == b`), and
  chained comparisons (`true == 1 < 2`, `1 < 2 == true`) are parenthesised on
  emission because traditional NorthTalk forbids unparenthesised comparison
  chains.
- Ternaries bind looser than `??`, `||` and `&&` and associate right:
  `a ?? b ? c : d` means `(a ?? b) ? c : d`, `ok ? a ?? b : c` means
  `ok ? (a ?? b) : c`, and `c1 ? a : c2 ? b : d` means `c1 ? a : (c2 ? b : d)`.
- Ranges (`..`) bind tighter than `&`, `in` and comparisons and looser than `+`
  and `-`, so `x in 1..n - 1` parses as `x in (1..(n - 1))`. Chaining `1..2..3`
  is a syntax error.
- Lambdas (`=>`) have the lowest precedence, so `(x) => x > 0 ? x : 0` parses
  as `(x) => (x > 0 ? x : 0)`.

## Semantic rules

### Bindings, defaults and read-before-assignment

- `state name` declares a Script Variable starting as `nothing`; `state name = e`
  and `const name = e` evaluate their initialisers once at load under
  NorthTalk's constant-initialiser rules (slicing and dynamic bracket indexing
  are rejected in initialisers).
- `fn` parameters accept trailing constant defaults (`fn tax(amount, rate = 0.2)`).
  Non-trailing defaults are rejected at load, and slicing or dynamic bracket
  indexing in a parameter default is rejected with `unsupported syntax`. `on`
  handlers do not take default values.
- Assigning to any bare or nested target whose root is not a top-level
  declaration establishes a **body-scoped local** (branches and loops introduce
  no inner block scope). Assigning to a `state` variable updates that Script
  Variable; assigning to a root matching a public `fn` or `const` name is
  rejected at load (`name clash` or `can't write`). Every local that is not a
  parameter starts as `nothing` on body entry, so reading a local before any
  assignment — or after an untaken branch or zero-pass loop — evaluates to
  `nothing`.
- Lambdas capture outer locals by value (read-only; assigning to a captured
  local fails Core load with `can't write`) and read/write Script Variables
  live. A Lambda parameter or `for` binding shadows an outer local of the same
  name.

### Strict booleans and short-circuit behaviour

- Conditions of `if`, `while`, `until`, `?:` and operands of `!`, `&&`, `||`
  are **strict booleans**: `0`, `""`, `nothing`, `[]` and `{}` raise
  `wrong kind` (`expected: "boolean"`).
- `??` tests strictly for `nothing`: `0`, `false`, `""`, `[]` and `{}` are
  present values and never trigger the right-hand fallback.
- `&&`, `||`, `??` and `?:` evaluate only the selected branch. When a guarded
  branch contains dynamic indexing or slicing that requires preparatory
  statements, the transpiler lowers the operator to a conditional `if`
  statement so temporaries and side effects execute only when that branch is
  taken, preserving strict boolean validation on `&&` and `||`.

### Zero-based indexing, slices and slice-write decision

- `x[k]` is zero-based for non-negative integer indexes (`k >= 0` maps to
  1-based position `k + 1`) and preserves negative indexes (`-1` is the last
  element). Passing a Range value as `k` (`xs[1..2]` or `xs[r]`) raises
  `wrong kind` on sequence receivers rather than acting as a one-based slice.
  Receiver kind selects the operation:
  - `list`, integer `range`, `path`: `item` (missing gives `nothing`; list
    write past end pads with `nothing`; range and path writes raise `wrong kind`).
  - `text`: Unicode grapheme-cluster `character` (missing read gives `""`;
    out-of-range write raises `out of range`).
  - `bytes`: `byte` `0..255` (missing read gives `nothing`; out-of-range write
    raises `out of range`).
  - `map`: text key `the (k) of x` (missing read gives `nothing`; non-text key
    raises `wrong kind`; `"0"` is never coerced to an index on sequences).
- `data.length` reads the Built-in property `length` (read-only; `data.length = 1`
  fails with `not a container`), whereas `data["length"]` reads and writes the
  map key `"length"`.
- End-exclusive slices `x[start:end]` (with optional `start` and `end`) resolve
  negative bounds relative to `n = x.length`, clamp to `[0, n]`, validate
  dynamic bounds as integers, and return the receiver's empty value (`[]`, `""`,
  `<<>>` or `/`) when `end <= start`. Slicing a `map` (including `m[0:0]`)
  raises `wrong kind`.
- **Slice-write decision:** Slice targets (`xs[a:b] = …`, `xs[a:b] += …`,
  `append/prepend … to xs[a:b]`, `delete xs[a:b]`) are **explicitly rejected**
  with `unsupported syntax` in Milestone 2. Traditional NorthTalk rejects
  reversed/empty range writes (`2..1`) with `out of range`, and out-of-bounds
  clipping vs padding differs across `list`, `text` and `bytes`. Slice-write
  semantics will be decided alongside chunk selectors in Milestone 4 (#2668)
  before enabling slice targets.

### Nested writes and evaluation order

- For `rows[getRow()][getColumn()] = calculate()`, path expressions and the
  right-hand value evaluate left-to-right, once each (`row`, `column`, `value`).
  Any early operand failure prevents later operands from running.
- All four compound assignments (`+=`, `-=`, `*=`, `/=`) follow the same order:
  evaluate target path indexes left-to-right, then evaluate the right-hand value,
  then read the target's current value and store the updated result once.
- For `append value to target` and `prepend value to target`, `value` evaluates
  first in source order, followed by `target`'s index expressions left-to-right.
- Multi-level writes copy the root into a temporary, update down and rebuild up,
  and store into the root **once** at the end so any write failure leaves the
  root untouched.
- Multi-level `delete` tests each ancestor before mutating; a missing map key
  or out-of-range sequence ancestor leaves the root unchanged without error,
  while wrong-kind ancestors still raise `wrong kind`.

### Loops and indexed bindings

- `for x in xs` walks a snapshot of `xs` (lists, maps as `{key, value}` in
  insertion order, integer ranges, or Paths); mutating `xs` inside the loop
  does not alter the walk.
- `for x in 10..1 by -2` validates the range and signed non-zero integer step
  per NorthTalk (`by 0` raises `out of domain`; a step pointing away from the
  end runs zero passes).
- `counting n` on any loop preserves NorthTalk's one-based pass counter: `n`
  resets to `0` before the loop head is evaluated, increments to `1` on the
  first pass, and is read-only inside the loop body. Naming `n` after a
  top-level `state` or `const` fails with `name clash` (both in direct loops
  and when a `for`, `repeat`, `while` or `until` head requires hoisting).
- **Zero-based paired binding (`for i, x in xs`):** `i` is bound as a body
  local at the start of each pass to `0, 1, 2, …`. Naming `i` after a top-level
  `state` or `const` fails with `name clash`. Inside a Lambda, a paired index
  `i` shadows any enclosing outer local of the same name.
  - After a completed loop of `k > 0` passes, `i` holds `k - 1` (the index of
    the last visited element, matching `x`).
  - After `break` on zero-based pass `m`, `i` holds `m` (matching `x`).
  - On empty input (`0` passes, including an empty list or a range whose step
    points away from its end), `i` is **not assigned**: it remains `nothing` if
    unassigned before the loop (never `-1`, which would be a valid negative
    subscript), or keeps its prior value if previously assigned — matching `x`.
  - Combining paired iteration with `counting n` (`for i, x in xs counting n`)
    sets `n = 0` and leaves `i` untouched on empty input, and yields `i = n - 1`
    on every pass.

## Translation rules summary

- `/// line` → `--| line` immediately above the declaration.
- `on name(a, b) { … }` → `on name a, b\n  …\nend name`.
- `fn name(a, b = d) { … }` → `function name a, b = <d>\n  …\nend name`.
- `state x` / `state x = e` → `script variable x` / `script variable x = <e>`.
- `const x = e` → `constant x = <e>`.
- Reserved public names (`fn add`, `on put`, `state end`) are rejected with
  `reserved public name`; reserved locals/parameters/loop bindings rename
  deterministically (`_nt_add`, avoiding all user identifiers) while preserving
  map shorthand keys (`{add}` → `{add: _nt_add}`) and captured outer renames in
  Lambdas.
- `(x) => e` → `given x: <e>` (or a block `given x … return <e> … end given`
  when `e` requires statement-level hoisting). `(x) => { … }` → `given x … end given`.
- `c ? a : b` → `if <c> then <a> else <b>` (or conditional statements into a
  synthetic temp when a branch needs hoisting).
- `if … else if … else` → `if … then … else if … then … else … end if` (nesting
  `else if` inside `else` when its condition requires hoisting).
- `for i, x in xs` → `repeat for each x in xs counting _nt_i_0` with
  `put _nt_i_0 - 1 into i` at the start of each pass.
- `repeat n` / `while c` / `until c` / `loop` / `break` / `continue` →
  `repeat <n> times` / `repeat while <c>` / `repeat until <c>` / `repeat forever`
  / `exit repeat` / `next repeat`.
- `append e to t` / `prepend e to t` (with optional `...`) → `put [...]<e> after/before <t>`.
- `delete t` → `delete <t>` (with ancestor existence checks on multi-level targets).

## Deferred syntax

Milestone 2 explicitly detects and rejects with `unsupported syntax` (returning
no partial output):

- Semicolons (`;`)
- Slice writes (`xs[0:2] = …`) and stepped slices (`xs[0:2:1]`)
- Chunk selectors (`report[line 2][word 1]`) — Milestone 4
- List comprehensions (`[x for x in xs]`) — Milestone 4
- `is` (Shape/Kind tests), `as` (conversions/Units), `matches` (Text Patterns) — Milestones 3–4
- `use`, `shape`, `private`, parameter Shape annotations (`x: Customer`),
  handler guards (`where`) and modifiers (`queued`, `dropping`, `replacing`,
  `deciding`, `during`) — Milestones 3 & 5
- `send`, `ask`, `tell`, `wait`, `call`, `set`, `pass`, `veto`, labelled call
  arguments (`move("k", to: "f3")`), spread call arguments (`f(...xs)`) — Milestones 3 & 5
- `match`, `let`, `try`, `catch`, `finally`, `offer`, `recover`, `choose` — Milestones 4 & 5

## Positive examples

### Basket calculation

```nt
fn total(items) {
  sum = 0
  for item in items {
    sum += item.price * item.quantity
  }
  return sum > 50 ? sum * 0.9 : sum
}

on start(args) {
  basket = [
    {price: 12.50, quantity: 3},
    {price: 8.00, quantity: 2},
  ]
  say(total(basket))
}
```

### Nested effectful writes, slices, lambdas and paired loops

```nt
state log = []
state rows = [[1, 2], [3, 4]]

fn getRow() {
  append "row" to log
  return 1
}

fn getColumn() {
  append "column" to log
  return 0
}

fn calculate() {
  append "value" to log
  return 42
}

on start(args) {
  rows[getRow()][getColumn()] = calculate()
  scale = (n) => n * 2
  for i, row in rows counting n {
    say(`${i}/${n}: ${scale(row[0:1][0])}`)
  }
}
```

## Negative examples

| Example | Diagnostic | Reason |
| --- | --- | --- |
| `on start(args) { say("hi"); }` | `unsupported syntax` at `;` | Semicolons are not part of Compact |
| `fn add(a, b) { return a + b }` | `reserved public name` at `add` | Public names cannot be silently renamed |
| `on start(args) { args[0:2] = ["x"] }` | `unsupported syntax` at `[0:2]` | Slice writes are deferred pending specification |
| `on start(args) { x = args[0:2:1] }` | `unsupported syntax` at `:` | Stepped slices are not supported |
| `on start(args) { user?.name = "a" }` | `not a container` at `?.` | Optional reads cannot be written |
| `on start(args) { for i, i in args {} }` | `name clash` at `i` | Duplicate loop binding name |
| `on start(args) { match args { _ => {} } }` | `unsupported syntax` at `match` | Pattern matching lands in Milestone 4 |
| `on start(args) { x = "a\q` (unclosed) | `unterminated text` at `"` | Unterminated string literal |
| ``on start(args) { x = `${}` }`` | `empty interpolation` at `${` | Empty interpolation hole |
| `on start(args) { x = 5 s^-1 }` | `bad unit` at `s^-1` | Negative unit exponent |
| `on start(args) { x = "\01" }` | `invalid text escape` at `\0` | Legacy octal escape |
| `on start(args) { /* unclosed }` | `unterminated comment` at `/*` | Unclosed block comment |
