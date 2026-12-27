# NorthTalk Compact Grammar Sketch (Milestone 1)

This document specifies the lexical rules, syntax productions, operator
precedence, translation rules and positive/negative examples for Milestone 1 of
NorthTalk Compact (`.nt`). Shared semantic rules live in the
[NorthTalk Spec](../../spec/README.md#chapters).

Constructs planned for Milestones 2–5 are noted in [Deferred syntax](#deferred-syntax)
and rejected explicitly at their source span with `unsupported syntax` and no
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
  immediately after a trailing binary operator or comma.
- Inside a declaration block `{ ... }`, line breaks terminate statements.

## Milestone 1 grammar

```ebnf
Program        ::= NL* ( Declaration ( NL+ Declaration )* )? NL* EOF

Declaration    ::= DocBlock? ( OnDecl | FnDecl | StateDecl | ConstDecl )
DocBlock       ::= ( DocComment NL )+
OnDecl         ::= 'on' Ident '(' ParamList? ')' Block
FnDecl         ::= 'fn' Ident '(' ParamList? ')' Block
StateDecl      ::= 'state' Ident '=' Expr
ConstDecl      ::= 'const' Ident '=' Expr
ParamList      ::= Ident ( ',' Ident )* ','?

Block          ::= '{' NL* ( Statement ( NL+ Statement )* )? NL* '}'

Statement      ::= ReturnStmt
                 | ThrowStmt
                 | AssignStmt
                 | SayStmt
ReturnStmt     ::= 'return' Expr?
ThrowStmt      ::= 'throw' Expr
AssignStmt     ::= Ident AssignOp Expr
AssignOp       ::= '=' | '+=' | '-=' | '*=' | '/='
SayStmt        ::= 'say' '(' Expr ')'
```

### Expressions and precedence (lowest to highest)

| Level | Operators | Associativity | Traditional NorthTalk |
| --- | --- | --- | --- |
| 1 | `??` | left | `otherwise` |
| 2 | `\|\|` | left | `or` |
| 3 | `&&` | left | `and` |
| 4 | `==`, `!=` | left | `=`, `<>` |
| 5 | `<`, `<=`, `>`, `>=` | left | `<`, `<=`, `>`, `>=` |
| 6 | `&` | left | `&` |
| 7 | `+`, `-` | left | `+`, `-` |
| 8 | `*`, `/`, `%`, `div` | left | `*`, `/`, `mod`, `div` |
| 9 | unary `-` | prefix | `-` (looser than `**`: `-2 ** 2` is `-(2 ** 2)`) |
| 10 | `**` | right | `^` (negative exponent `2 ** -2` still parses via unary) |
| 11 | unary `!` | prefix | `not` (parenthesised inside comparisons/arithmetic) |
| 12 | `x[i]`, `x.k`, `x?.k`, `f(a, …)` | postfix | receiver-kind read, `x's k`, `the optional k of x`, `f(a, …)` |
| 13 | literals, `name`, `[…]`, `{…}`, `(e)` | primary | same, with string re-encoding |

Unary `-` binds looser than `**`: `-2 ** 2` parses as `-(2 ** 2)` (`-4`), while
`2 ** -2` parses as `2 ** (-2)` (`0.25`). Unary `!` binds tighter than
comparisons (`!a == b` parses as `(!a) == b`), and nested comparisons
(`true == 1 < 2`, `1 < 2 == true`) are parenthesised on emission because
traditional NorthTalk requires explicit grouping for chained comparisons.

## Translation rules (Milestone 1)

- `/// line` → `--| line` immediately above the declaration.
- `on name(a, b) { body }` → `on name a, b\n  ...\nend name`.
- `fn name(a, b) { body }` → `function name a, b\n  ...\nend name`.
- `state x = e` → `script variable x = <e>`.
- `const x = e` → `constant x = <e>`.
- Public declaration names (`on`, `fn`, `state`, `const`) that match a
  NorthTalk reserved word (e.g. `fn add(a, b)`) are rejected with
  `reserved public name` and a suggested replacement.
- Local/parameter names that match a NorthTalk reserved word (e.g. `add = 1`)
  are deterministically renamed (`_nt_add`, avoiding all user identifiers),
  while preserving map shorthand keys (`{add}` → `{add: _nt_add}`).
- `x = e` → `put <e> into x`; `x += e` → `add <e> to x`; `x -= e` → `subtract <e> from x`; `x *= e` → `multiply x by <e>`; `x /= e` → `divide x by <e>`.
- `say(e)` → `say <e>`.
- `return e` → `return <e>`; `return` → `return`.
- `throw e` → `throw <e>`.
- `target[k]` with non-negative integer literal `k` → `item (k + 1) of <target>`.
- `target[-k]` with negative integer literal `-k` → `item -k of <target>`.
- `target[e]` with dynamic expression `e` → synthetic statement
  `put <e> into _nt_<i>` emitted before the enclosing statement, then
  `item (if _nt_<i> >= 0 then _nt_<i> + 1 else _nt_<i>) of <target>`.
- Plain strings without `"`, LF or CR emit as `"..."`; all other decoded
  strings emit as escaped single-line static backticks `` `...` ``.
- Backtick templates emit as NorthTalk templates with literal chunks escaped
  so `\${...}` remains literal `${...}`.

## Deferred syntax

Milestone 1 explicitly parses or detects and rejects with `unsupported syntax`
(returning no output):

- Semicolons (`;`)
- `if` / `else`, `for`, `while`, `until`, `repeat`, `loop`, `break`, `continue`
- `match`, `let`, `try`, `catch`, `finally`, `offer`, `recover`, `choose`
- `use`, `shape`, `private`, handler guards (`where`) and modifiers (`queued`,
  `dropping`, `replacing`, `deciding`)
- `send`, `ask`, `tell`, `wait`, `call`, `set`, `append`, `prepend`, `delete`,
  `pass`, `veto`
- Slices (`xs[0:2]`), chunk selectors (`s[word 1]`), bracket writes (`xs[0] = 1`)
- Ternary `c ? a : b`, lambdas `(x) => x`, ranges `1..10`, `in`, `is`, `as`,
  `matches`, spread `...x`

## Positive examples

### Greeting

```nt
/// Greets the caller by name, defaulting to Guest.
on start(args) {
  name = args[0] ?? "Guest"
  say(`Hello ${name}`)
}
```

### Declarations, comments, strings, escapes and Units

```nt
// Configuration values
const taxRate = 0.08
state distance = 500 mi / 4 hr

/* Formats a multi-line receipt line. */
fn formatLine(label, amount) {
  line = "${label}:\t" & label & "\n" & amount
  return line
}

on start(args) {
  weight = 5 kg + 250 g
  say(`Weight: ${weight}, literal: \${weight}`)
}
```

### Reserved local name and dynamic indexing

```nt
on start(args) {
  add = 0
  picked = args[add] ?? "none"
  info = {add, picked}
  say(info)
}
```

## Negative examples

| Example | Diagnostic | Reason |
| --- | --- | --- |
| `on start(args) { say("hi"); }` | `unsupported syntax` at `;` | Semicolons are not part of Compact |
| `fn add(a, b) { return a + b }` | `reserved public name` at `add` | Public names cannot be silently renamed |
| `on start(args) { if true { say("x") } }` | `unsupported syntax` at `if` | Branches land in Milestone 2 |
| `on start(args) { x = args[0:2] }` | `unsupported syntax` at `:` | Slices land in Milestone 2 |
| `on start(args) { x = "a\q` (unclosed) | `unterminated text` at `"` | Unterminated string literal |
| ``on start(args) { x = `${}` }`` | `empty interpolation` at `${` | Empty interpolation hole |
| ``on start(args) { x = `${1`` | `unterminated interpolation` at `${` | Unclosed interpolation hole |
| `on start(args) { x = 5 s^-1 }` | `bad unit` at `s^-1` | Negative unit exponent |
| `on start(args) { x = "\01" }` | `invalid text escape` at `\0` | Legacy octal escape |
| `on start(args) { /* unclosed }` | `unterminated comment` at `/*` | Unclosed block comment |
