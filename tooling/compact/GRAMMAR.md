# NorthTalk Compact Grammar (Milestone 4 Prototype)

This document specifies the lexical rules, syntax productions, operator
precedence, semantic contracts, translation rules and positive/negative examples
for the Milestone 1–4 experimental prototype subset of NorthTalk Compact
(`.nt`). Shared runtime semantics live in the
[NorthTalk Spec](../../spec/README.md#chapters).

Constructs planned for Milestone 5 are listed in [Deferred syntax](#deferred-syntax)
and rejected explicitly at their authored span with `unsupported syntax` and no
partial output.

## Lexical structure

Source text is a sequence of Unicode scalar values. A leading U+FEFF byte order
mark is ignored; U+FEFF elsewhere and lone UTF-16 surrogates are rejected.
Line breaks are LF (`#xA`), CRLF (`#xD #xA`) or CR (`#xD`). Source positions
are 1-based line and 1-based Unicode scalar column (a tab counts as 1).

```ebnf
Token          ::= Ident | Number | Unit | String | RawText | Template
                 | PathLiteral | TextPattern | Punctuator | LineBreak
Ident          ::= [A-Za-z_] [A-Za-z0-9_]*
Number         ::= [0-9]+ ( '.' [0-9]+ )? | '0x' [0-9A-Fa-f]+
Unit           ::= ( '1/' UnitFactor | UnitFactor ) ( ( '*' | '/' ) UnitFactor )*
                   /* immediately after Number with optional spaces/tabs,
                      or compound Unit after `as`, matching spec/data/units.toml */
UnitFactor     ::= UnitName ( '^' [1-9] [0-9]* )?
UnitName       ::= [A-Za-z]+
PathLiteral    ::= '/' ( PathSegment ( '/' PathSegment )* )?
                   /* in operand position only; `/` divides in operator position */
PathSegment    ::= [A-Za-z_] [A-Za-z0-9_]* | '-'? [0-9]+ | DoubleString
                 | '${' Expr '}' | '${...' Expr '}'
TextPattern    ::= '<' ( PatAlt ( ',' PatAlt )* )? '>'
                   /* `<` opens a Text Pattern in operand position only;
                      `<` compares in operator position */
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
                 | '|' | '^' | '?' | ':' | '.' | ',' | '(' | ')' | '[' | ']'
                 | '{' | '}'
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

## Milestone 4 grammar

```ebnf
Program        ::= NL* ( Declaration ( NL+ Declaration )* )? NL* EOF

Declaration    ::= DocBlock? ( UseDecl | Private? ( OnDecl | FnDecl | ShapeDecl | ConstDecl ) | StateDecl )
DocBlock       ::= ( DocComment NL )+
Private        ::= 'private'

UseDecl        ::= 'use' '{' UseItem ( ',' UseItem )* ','? '}' 'from' Ident
UseItem        ::= Ident ( 'as' Ident )?

ShapeDecl      ::= 'shape' Ident '=' ShapeExpr
ShapeExpr      ::= ShapeTerm ( '|' ShapeTerm )*
ShapeTerm      ::= ShapeAtom '?'?
ShapeAtom      ::= 'optional' ShapeAtom
                 | '[' ShapeExpr ']'
                 | 'list' 'of' ShapeTerm
                 | 'object' 'of'? Ident
                 | 'quantity' 'of' Ident
                 | '{' ( ShapeField ( ',' ShapeField )* ( ',' '...' )? | '...' ) ','? '}'
                 | Number | '-' Number | String | 'true' | 'false' | 'nothing'
                 | 'civil' 'date' | Unit | Ident
ShapeField     ::= ( Ident | String ) '?'? ':' ShapeExpr

OnDecl         ::= 'on' Ident '(' OnParamList? ')' ( 'where' Expr )? Block
OnParamList    ::= OnParam ( ( ',' OnParam )* | ( ',' Label OnParam )+ ) ','?
OnParam        ::= Pattern ( ':' ParamShapeRef )?
Pattern        ::= PatternAtom ( 'as' Ident )?
PatternAtom    ::= '_' | '^' Ident | Ident
                 | Number | '-' Number | String | 'true' | 'false' | 'nothing'
                 | PathLiteral ( 'is' Pattern )?
                 | TextPattern
                 | '[' ( Pattern ( ',' Pattern )* ( ',' '...' Ident? )? | '...' Ident? ) ','? ']'
                 | '{' ( MapPatField ( ',' MapPatField )* )? ','? '}'
MapPatField    ::= ( Ident | String ) ':' Pattern | Ident

FnDecl         ::= 'fn' Ident '(' FnParamList? ')' Block
FnParamList    ::= FnParam ( ',' FnParam )* ','?
FnParam        ::= Ident ( ':' ParamShapeRef )? ( '=' Expr )?
ParamShapeRef  ::= 'civil' 'date' | Ident

StateDecl      ::= 'state' Ident ( '=' Expr )?
ConstDecl      ::= 'const' Ident '=' Expr

Block          ::= '{' NL* ( Statement ( NL+ Statement )* )? NL* '}'

Statement      ::= IfStmt
                 | MatchStmt
                 | LetStmt
                 | ReplaceStmt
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
                 | SetStmt
                 | WaitStmt
                 | CommandCallStmt
                 | SendStmt
                 | AskStmt
                 | TellStmt
                 | AssignStmt
                 | CallStmt

LetStmt        ::= 'let' Pattern '=' Expr
MatchStmt      ::= 'match' Expr ( 'ignoring' 'case' )? '{' NL* ( MatchArm ( NL+ MatchArm )* )? NL* '}'
MatchArm       ::= ( 'contains' TextPattern | Pattern ) ( 'where' Expr )? '=>' ( Block | Statement )
ReplaceStmt    ::= 'replace' 'first'? Expr 'in' Target 'with' Expr

SetStmt        ::= 'set' SetTarget '=' Expr
SetTarget      ::= Ident ( '.' Ident | '[' Expr ']' | SetChunkBracket )+
SetChunkBracket ::= '[' ChunkKind Expr ( 'delimited' 'by' Expr )? ']'
                   /* chunk slices are rejected in `set` targets */
WaitStmt       ::= 'wait' Expr
CommandCallStmt ::= ( Ident '=' )? 'wait'? 'call' Ident '(' CallArgList? ')'
SendStmt       ::= ( Ident '=' )? 'wait'? 'send' SendReceiver '.' Ident '(' SendArgList? ')'
SendReceiver   ::= Primary ( '.' Ident | '[' Expr ']' | '(' ExprList? ')' )*
AskStmt        ::= ( Ident '=' )? 'wait'? 'ask' Ident '.' Ident '(' CallArgList? ')'
TellStmt       ::= 'tell' Ident '.' Ident '(' CallArgList? ')'
CallArgList    ::= Expr ( ( ',' Expr )* | ( ',' Label ':' Expr )+ ) ','?
SendArgList    ::= SendItem ( ',' SendItem )* ','?
                 | Expr ( ',' Label ':' Expr )+ ','?
SendItem       ::= '...'? Expr

IfStmt         ::= 'if' Expr Block ( 'else' 'if' Expr Block )* ( 'else' Block )?
ForStmt        ::= 'for' ( Ident ',' )? ForBinding 'in' Expr ( 'by' Expr )? Counting? Collecting? Block
ForBinding     ::= Ident | '{' MapBindField ( ',' MapBindField )* ','? '}'
MapBindField   ::= ( Ident | String ) ':' Ident | Ident
WhileStmt      ::= 'while' Expr Counting? Collecting? Block
UntilStmt      ::= 'until' Expr Counting? Collecting? Block
RepeatStmt     ::= 'repeat' Expr Counting? Collecting? Block
LoopStmt       ::= 'loop' Counting? Collecting? Block
Counting       ::= 'counting' Ident
Collecting     ::= 'collecting' Expr 'into' Ident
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
Target         ::= Ident ( '.' Ident | '[' Expr ']' | ChunkBracket )* ( 'at' PathExprOrName )?
ChunkBracket   ::= '[' ChunkKind ( Expr | Expr? ':' Expr? ) ( 'delimited' 'by' Expr )? ']'
ChunkKind      ::= 'character' | 'word' | 'line' | 'item' | 'byte' | 'code' 'point'
Comprehension  ::= '[' Expr 'for' ( Ident ',' )? ForBinding 'in' Expr ( 'by' Expr )? ( 'if' Expr )? ']'
CallStmt       ::= CallExpr
```

### Expressions and precedence (lowest to highest)

| Level | Operators | Associativity | Traditional NorthTalk |
| --- | --- | --- | --- |
| 0 | `(a, b) => e`, `x => e`, `(a) => { … }`, `every match of p in s`, `replace [first] p in s with r` | right | `given a, b: e` / `given a … end given`, `every match of`, `replace` |
| 1 | `c ? a : b` | right | `if c then a else b` |
| 2 | `??` | left | `otherwise` |
| 3 | `\|\|` | left | `or` |
| 4 | `&&` | left | `and` |
| 5 | `==`, `!=` | left (grouped in `.talk` if chained) | `=`, `<>` |
| 6 | `<`, `<=`, `>`, `>=`, `in`, `is`, `is not`, `matches [ignoring case]` | left (grouped in `.talk` if chained) | `<`, `<=`, `>`, `>=`, `is in`, `is a`, `is not a`, `matches [ignoring case]` |
| 7 | `&` | left | `&` |
| 8 | `..` | non-associative | `..` |
| 9 | `+`, `-` | left | `+`, `-` |
| 10 | `*`, `/`, `%`, `div` | left | `*`, `/`, `mod`, `div` |
| 11 | unary `-` | prefix | `-` (looser than `**`: `-2 ** 2` is `-(2 ** 2)`) |
| 12 | `**` | right | `^` (negative exponent `2 ** -2` parses via unary) |
| 13 | unary `!` | prefix | `not` (parenthesised inside comparisons/arithmetic) |
| 14 | `x as Kind`, `x as Unit` | postfix | `x as Kind`, `x as Unit` |
| 15 | `x at p` | left | `x at p` (parenthesised inside call/send/ask/tell args) |
| 16 | `x[i]`, `x[a:b]`, `x[chunk …]`, `x.k`, `x?.k`, `f(a, …)` | postfix | receiver-kind read/slice, chunk read/slice, `x's k`, `the optional k of x`, `f(a, …)` |
| 17 | literals, `/path`, `<pattern>`, `name`, `[… , ...xs]`, `[e for …]`, `{… , ...m}`, `ask g.op(…)`, `(e)` | primary | same, with string re-encoding, `repeat … collecting` lowering, and immediate `ask` preservation of `it` |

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
- **Slice-write decision:** Explicit chunk slice targets (`sentence[word 1:4] = …`,
  `delete sentence[word 1:3]`, etc.) are supported in Milestone 4 (excluding `set`
  Host Object targets). Ordinary non-chunk slice targets (`xs[a:b] = …`,
  `xs[a:b] += …`, `append/prepend … to xs[a:b]`, `delete xs[a:b]`) remain
  **explicitly rejected** with `unsupported syntax` pending slice-write
  specification because traditional NorthTalk rejects reversed/empty range
  writes (`2..1`) with `out of range`, and out-of-bounds clipping vs padding
  differs across `list`, `text` and `bytes`.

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

### Libraries, visibility, Shapes and Handler Clauses

- `use { trim as tidy, join } from text` emits `use trim as tidy, join from text`.
  Definitions in a Library (`fn`, `const`, `shape`, `on`) are public by default;
  prefixing a declaration with `private` hides it from importers (`private state`
  and `private use` are syntax errors). Both `.nt` and `.talk` Libraries and
  Scripts can import and call each other transparently.
- `shape Name = ShapeExpr` emits `shape Name is <ShapeExpr>`. Optional fields
  (`email?: text`) emit `email: optional text`, while required fields whose
  value may be `nothing` (`value: text?`) emit `value: (optional text)` so the
  key stays required; unions (`a | b`) emit `a or b`; lists (`[T]`) emit
  `list of T`; objects (`object Button` / `object of Button`) emit
  `object of Button`; `quantity of length` takes a single Unit Kind name
  (emitting `a quantity of length`), while standalone compound Units such as
  `shape Accel = m/s^2` write the Unit directly without `quantity of`; open
  maps end with `...`.
- `fn` parameter Shape annotations (`fn total(items: ItemList)`) emit
  `items is a ItemList` and raise `wrong kind` on mismatch.
- `on` Handler Clauses accept destructuring patterns (`_`, `^pin`, literals,
  lists with optional `...rest`, open map patterns `{name, age}` which permit
  extra keys by default, and `as alias`), Argument Labels on parameters after
  the first (`on move(piece, from a, to b)` → `move:from:to:`, rejecting
  reserved words outside `from`/`on`/`to`, `otherwise`, and infix word
  operators `mod`/`div`/`contains`/`matches`), Clause Shapes (`req: Request`),
  and `where` Guards. A mismatched pattern, Shape or Guard falls through to the
  next matching Clause. Guards support inline expressions including pure
  subscripts on member chains (`where r.segments[0] == "users"`), while slices,
  `ask` expressions, and expressions requiring statement-level temporaries are
  rejected inside Guards with `unsupported syntax`.

### Messaging, Capabilities, `it` timing and Host Manifests

- **Calls vs messages:**
  - `f(x)` calls a function directly and never changes `it`.
  - `call h(x)` / `wait call h(x)` invokes a Handler synchronously in the current
    Run (`h x [into target] [and wait]`) and updates `it` (and any bare Result
    Target `r = call h(x)`).
  - `send target.msg(x)` queues a message asynchronously (`send msg with x to target`
    or `send to target: msg x label y` for labelled Selectors). A queued self-send
    (`send me.ping(1)`) waits until a Suspension Point or the end of the current
    Segment; `wait send` suspends for the reply and updates `it` + Result Target.
  - `wait <duration>` emits `wait <duration>`.
  - `tell grant.op(args)` emits fire-and-forget `tell grant to op args`.
  - Standalone `ask grant.op(args)` / `x = ask grant.op(args)` /
    `x = wait ask grant.op(args)` emits `ask grant (for|to) op args [into x] [and wait]`
    and updates `it` (and `x`).
  - Embedded immediate `ask` in an expression (`x = (ask clock.now())`,
    `say(ask clock.now())`) evaluates its arguments in the caller's scope and runs
    the Operation without changing the caller's `it`; `wait` is forbidden inside
    expressions (`unsupported syntax`).
  - `set panel.title = "Hi"`, `set me.position.x = 100`, and indexed Host Object
    writes `set panel.children[i].label = v` emit NorthTalk `set` statements
    (converting zero-based non-negative indexes and preserving left-to-right
    single evaluation).
- **Operation declarations and Host Manifest conflict policy:**
  - Built-in Standard Capabilities (`clock`, `calendar`, `locale`, `timer`,
    `console`, `store`, `sqlite`, `user`, `http`, `peer`) are preloaded from
    `spec/data/stdlib.toml`, including ADR 0185 `ask: "for"` flags (`clock.now`,
    `calendar.{today,now,offset,zone}`, `locale.{numberSymbols,monthNames,dayNames,tag}`,
    `store.keys`, `peer.caller`).
  - Passing an optional Host Manifest to `transpile(source, { manifest })` adds
    Host-defined Grants. If a manifest declares a Grant with the same name as a
    Standard Capability, the **manifest Grant completely shadows** that Standard
    Capability (never merged). Duplicate Grants or duplicate Operations within a
    Grant (or `ask: "for"` on a `fire-and-forget` Operation) fail with
    `invalid manifest`.
  - Referencing an Operation not declared in the resolved Grant fails
    transpilation with `unknown operation` at the authored Operation token.
    Whether the Script actually holds a Grant at load time is left to the Core
    (`unknown operation` / `missing grant`).
- **Boundary stability:** Compact's zero-based subscript `[0]` applies only to
  Compact indexing syntax; values returned by Standard Library functions (such as
  1-based `indexOf`, `offset`, `lastOffset`) are never rewritten across Library
  or Host boundaries. Explicit zero-based helpers (`findIndex`, `findOffset`,
  `findLastOffset`, `matchSliceBounds`, `matchSlice`) are prototyped in
  [`ZERO_BASED_HELPERS_COMPACT`](src/helpers.ts) as an ordinary Library without
  altering `spec/data/stdlib.toml`.

### Pattern matching, comprehensions, chunks, Paths, Text Patterns and Units (Milestone 4)

- **`match` and `let`:** `match subject [ignoring case] { ... }` tests ordered
  arms (`[contains] pattern [where guard] => body`). A trailing wildcard arm
  without `contains` or `where` lowers to NorthTalk's `else`. Bindings appear
  only when both pattern and Guard succeed; a failed Guard leaves outer locals
  unchanged. `let pattern = expr` lowers to `let <pattern> be <expr>` and
  raises `no match` mapped back to the authored line on mismatch.
- **Filtered comprehensions and `collecting`:**
  `[expr for [i,] binding in iterable [by step] [if filter]]` lowers to
  `repeat for each ... collecting ... into _nt_comp_N` (inside a lazy branch,
  the loop runs only when that branch is taken). Comprehension bindings (`i`
  and `binding`) are lexically scoped to fresh synthetic locals so they never
  clobber enclosing locals or clash with top-level `state`/`const` declarations.
  All five loop statements (`for`, `while`, `until`, `repeat`, `loop`) also
  accept `collecting <expr> into <name>`, preserving NorthTalk's skipped-pass
  (`continue`), early-exit (`break`), zero-pass, and partial-result-on-error
  semantics.
- **Zero-based chunk selectors, slices and parsing disambiguation:**
  `x[chunk index [delimited by d]]` and `x[chunk start:end [delimited by d]]`
  (`character`, `word`, `line`, `item`, `byte`, `code point`) convert
  non-negative indexes `k >= 0` to 1-based `k + 1`, keep negative indexes
  unchanged, clamp end-exclusive slice bounds `[start:end]` to `[0, len]`, and
  support `=`, `+=`/`-=`/`*=`/`/=`, `append`, `prepend`, `delete`, and
  `replace` targets with left-to-right single evaluation, whitespace and
  delimiter preservation, padding (`item`/`line`), and single atomic root
  updates. Inside `[...]`, chunk selectors disambiguate cleanly from computed
  keys, calls, ternaries, and ordinary slices:
  - `m[word]` (followed by `]`), `"ABC DEF"[word-1]`, `xs[word - 1]` (space
    after `-`), `xs[word:2]` (no space before `:`), `xs[item[0]]` (no space
    before `[`), and `xs[item(1)]` (no space before `(`) parse as computed
    key/index/slice expressions, whereas `s[word 0]`, `s[word -1]` (space
    before `-`, none after), `s[word :2]` (space before `:`), and
    `s[item (i + 1)]` (space before `(`) parse as chunk selectors.
  - `cond ? s[word 0] : s[word 1]` closes `]` before `:`, so the ternary colon
    never collides with a chunk slice colon (`s[word 1:4]`, `s[word :3]`).
- **One-based Path Literals, `at` and Path patterns:** Path Literals
  (`/users/1/name`, `/`, `/-1`, `/"a/b"`, holes `/${i}`, splices `/${...rest}`)
  stay one-based to match NorthTalk's Path value kind and `pointerPath`
  (`/users/1/name == pointerPath("/users/0/name")`). Lexing is modal: `/` opens
  a Path only in operand position and divides in operator position; comments
  `//` and `/*` take precedence over `/` (including directly after a Path
  segment, as in `/abc//comment`). `at` binds tighter than `as` and supports
  reads, writes (`=`, compound, `append`/`prepend`), `delete` (keeping
  `delete p at /` as a load-time `can't write` error), and Path patterns
  (`/customer/tier is "gold"`, `/refund`). Inside `call`/`send`/`ask`/`tell`
  and `say` arguments, any unbracketed `at` expression (top-level or nested,
  such as `say(d at /a)` or `call dock(p at /a == 3)`) is parenthesised on
  emission so `at` is never misparsed as a NorthTalk Argument Label while
  explicit `call dock(p, at: /title)` calls `dock:at:`. `set` rejects `at`
  targets with `not a container`.
- **Text Patterns and `replace`:** `<...>` opens a Text Pattern in operand
  position (and compares `<` in operator position), supporting NorthTalk's Spec
  keywords (`digit`, `digits`, `letter`, `letters`, `word`, `words`,
  `whitespace`, `character`, `characters`, `space`, `spaces`, `punctuation`,
  `text`), classes (`uppercase`/`lowercase letter(s)`), anchors (`text start`,
  `text end`, `line start`, `line end`, `word break`), repetitions (`one or more of`,
  `zero or more of`, `optional`, `<N> <atom>`), groups `(...)`, `or`, typed
  elements (`a <Kind>`), captures (`name: ...`; NorthTalk Reserved Words are
  rejected with `reserved public name` rather than leaking renamed keys into
  `Match.captures` / `Match.ranges`), splices `${expr}`, and modifiers
  (`lazily`, `ignoring case`, `as <Kind>`). `matches [ignoring case]`,
  `every match of <pat> in <text>`, and `replace [first] <pat> in <target> with <rep>`
  (both statement and expression forms) lower directly to NorthTalk.
- **Quantities, compound Units and `as`:** Attached (`100cm`, `500ms`) and
  spaced (`500 mi`, `9.81 m/s^2`, `5 1/s`) quantities and `as` conversions
  (`speed as km/hr`, `val as text`, `x as number`, `d as civil date`) preserve
  exact decimal precision and distinguish Unit exponents (`m/s^2`) from
  expression exponentiation (`2 ** 3`).

## Translation rules summary

- `/// line` → `--| line` immediately above the declaration.
- `use { a as b, c } from lib` → `use a as b, c from lib`.
- `private fn/const/shape/on …` → `private function/constant/shape/on …`.
- `shape T = { id: text, note?: text, ... }` → `shape T is {id: text, note: optional text, ...}`.
- `on name(a, from b: T) where g { … }` → `on name a from b is a T where <g>\n  …\nend name`.
- `fn name(a: T, b = d) { … }` → `function name a is a T, b = <d>\n  …\nend name`.
- `state x` / `state x = e` → `script variable x` / `script variable x = <e>`.
- `const x = e` → `constant x = <e>`.
- `r = wait send target.move("k", to: "f3")` → `send to target: move "k" to "f3" into r and wait`.
- `t = ask clock.now()` / `addr = wait ask http.serve(…)` → `ask clock for now into t` / `ask http to serve … into addr and wait`.
- `tell console.write(x)` → `tell console to write <x>`.
- `set obj.prop = v` → `set obj's prop to <v>`.
- `x is T` / `x is not T` → `x is a T` / `x is not a T`.
- Reserved public names (`fn add`, `on put`, `state end`, `shape get`, `use { x as put }`) are rejected with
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

Milestone 4 explicitly detects and rejects with `unsupported syntax` (returning
no partial output):

- Semicolons (`;`)
- Non-chunk slice writes (`xs[0:2] = …`, deferred pending specification) and
  stepped slices (`xs[0:2:1]`)
- Labelled arguments on function calls (`f(1, to: 2)`) and spread arguments
  outside positional `send` (`call h(...xs)`, `f(...xs)`)
- Handler modifiers (`queued`, `dropping`, `replacing`, `deciding`, `during`),
  `pass`, `veto`, `try` / `catch` / `finally` / `offer` / `recover` / `choose`,
  `wait for`, Joins, and `timeout` blocks — Milestone 5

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
| `on start(args) { args[0:2] = ["x"] }` | `unsupported syntax` at `[0:2]` | Non-chunk slice writes are deferred pending specification |
| `on start(args) { x = args[0:2:1] }` | `unsupported syntax` at `:` | Stepped slices are not supported |
| `on start(args) { user?.name = "a" }` | `not a container` at `?.` | Optional reads cannot be written |
| `on start(args) { set obj at /a = 1 }` | `not a container` at `at` | `set` writes Host Object properties, not Paths |
| `on start(args) { for i, i in args {} }` | `name clash` at `i` | Duplicate loop binding name |
| `on start(args) { say(wait ask clock.now()) }` | `unsupported syntax` at `wait` | `wait` is forbidden inside expressions |
| `on start(args) { x = ask unknown.op() }` | `unknown operation` at `op` | Operation not declared in Standard Capabilities or Host Manifest |
| `on start(args) { try { say("x") } }` | `unsupported syntax` at `try` | Error recovery lands in Milestone 5 |
| `on start(args) { x = "a\q` (unclosed) | `unterminated text` at `"` | Unterminated string literal |
| ``on start(args) { x = `${}` }`` | `empty interpolation` at `${` | Empty interpolation hole |
| `on start(args) { x = 5 s^-1 }` | `bad unit` at `s^-1` | Negative unit exponent |
| `on start(args) { x = "\01" }` | `invalid text escape` at `\0` | Legacy octal escape |
| `on start(args) { /* unclosed }` | `unterminated comment` at `/*` | Unclosed block comment |
