# NorthTalk tooling

The formatter, LSP and debugger accept Nothing defaults and optional map-key reads through the TS Core. See the [migration guide](../../docs/migrations/nothing-defaults.md).

The formatter preserves `--|` Declaration Documentation, hover uses the Core's extraction and Built-in catalogue, and the Session Driver delegates `:trace`, `:untrace`, `:fuel`, `:describe`, `:apropos`, `:inspect` and `%` object-crossing replay to the [Session Host](../../impl/ts/src/session/) ([Session observation contract](../../spec/session-observation.md)).

`@northtalk/tooling` is the browser-safe TypeScript tooling stack over
`@northtalk/ts`. It imports only the Core; file, stdio and process handling
belong to [`tooling/cli`](../cli/). Tooling output is outside conformance parity
([ADR 0028](../../docs/adr/0028-tooling-is-one-ts-stack-and-nothing-it-produces-is-normative.md)).

## Built-in Capabilities

**Recovery Offers:** the formatter, checker/LSP diagnostics, LSP hover and completion, and Lints support `offer`, `catch … before unwind` and `choose offer`; the CLI consumes that syntax support. The formatter prints bare zero-argument choices. Both Cores lower and execute these forms, including nested recovery and cancellation; see the [TS](../../impl/ts/README.md) and [Go](../../impl/go/README.md) support guides. Live and replay stepping follow the active dispatch path, with retained/dispatch frame roles, shared owner locals and an owning-frame index in the tooling-only snapshot. Sessions and the CLI run Library offers chosen by a Session Script and replay their Transcripts; see the [tooling/session evidence](../../docs/reviews/recovery-offers-tooling/README.md) and [tooling contract](../../spec/12-sessions-and-tooling.md#the-debugger).

`@northtalk/tooling/builtins` exports `calendar` and `locale`, the Host functions of the built-in Standard Capabilities that the REPL offers to `:grant`. They answer from the runtime's `Intl` data, so their answers are each Host's own and outside parity. A Session Transcript records each answer as a `~` line. The Session Host builds `store` in itself, in memory, so a Transcript replays its Store without `~` lines.

## Session Driver

`@northtalk/tooling/session-driver` is the REPL's loop over a Session Host. It collects multiline Entries, including `:fuel`, answers `:help` from [`session.toml`](../../spec/data/session.toml) and `:quit`, and wakes the session at its deadlines. Lines typed while the session sleeps wait their turn; lines typed while a debugger holds it paused are refused. `interrupt()` is `:cancel` of the Run the prompt waits for, or drops an unfinished Entry, and `end()` enters an unfinished Entry once queued lines have run. While the Foreground Run waits on a `user` prompt, it emits a `question` event once, and takes the answer from `answer(value)`, as a dialog gives it, or from a typed line through the caller's `answerLine`; without one, typed lines are refused. The caller supplies the Clock and timers and reads its output, note, question and prompt events.

## Worker supervisor

`@northtalk/tooling/worker-supervisor` is a page's side of a browser Host that runs in a worker ([#1216](https://github.com/odogono/odgn-talk/issues/1216)). `call(request)` posts `{ id, request }` and resolves with the worker's reply that carries the same id; messages without an id go to `onMessage`. `supervise(request)` is `call` with a deadline, 500 ms by default. A worker reads no message while it runs, so its reply is the acknowledgement. Without a reply in time, the supervisor terminates the worker, resolves every pending request with the caller's `ended` response, drops the old worker's late messages, spawns another and calls `onTerminated`. Each app keeps its own Host and protocol in the worker, and decides what follows a termination. [Folio](../creative/) supervises its Play worker.

## Canvas

`@northtalk/tooling/canvas` declares the `canvas` Host capability and validates its calls, for the TS CLI, which grants it with `:grant canvas canvas` and replays it headlessly in `northtalk replay`, and for [Folio](../creative/README.md#canvas), whose Operations take the Canvas first and drop `size`. Canvas is a Host capability, not language syntax or a Standard Capability.

```northtalk
on draw
  tell canvas
    background "#f5f0e8"
    noStroke
    fill "#235f75"
    rectangle 70, 70, 180, 180
    fill "#e0a458"
    ellipse 250, 250, 160, 160
  end tell
end draw
```

Send the Script `draw`. Operations are immediate and return Nothing. A `tell canvas` block calls each line as an `ask`, so no line takes `and wait`; a single call is `ask canvas to fill "#235f75"`.

| Operation | Arguments and behavior |
| --- | --- |
| `size` | Integer width, height, each 1–4096; clears pixels and resets styles, the transform and the `push` stack |
| `clear` | No arguments; clears pixels, preserving styles; resets the transform and empties the `push` stack |
| `background` | Color; replaces all pixels, preserving styles; resets the transform and empties the `push` stack |
| `fill`, `stroke` | Color; enables and sets that style |
| `noFill`, `noStroke` | No arguments; disables that style |
| `strokeWidth` | Nonnegative number; zero suppresses strokes |
| `strokeCap` | `"butt"` (default), `"round"` or `"square"`; line ends |
| `strokeJoin` | `"miter"` (default), `"round"` or `"bevel"`; corners |
| `point` | x, y; a dot in the stroke color, as wide as the stroke |
| `line` | x1, y1, x2, y2; uses stroke |
| `triangle` | x1, y1, x2, y2, x3, y3 |
| `rectangle` | x, y, positive width, positive height; top-left origin |
| `roundedRectangle` | As `rectangle`, then a nonnegative corner radius |
| `ellipse` | x, y, positive width, positive height; center origin |
| `circle` | x, y, positive diameter; center origin |
| `arc` | x, y, positive width, positive height, start, stop; center origin, angles in radians clockwise from the positive x-axis; fills a pie slice and strokes only the curve |
| `text` | Text, x, y; left-aligned alphabetic baseline; uses fill/stroke |
| `textSize` | Positive size in logical pixels; sans-serif |
| `push`, `pop` | No arguments; save and restore styles and the transform; nest up to 64 deep; `pop` needs a matching `push` |
| `translate` | x, y; moves the origin |
| `rotate` | Angle in radians, clockwise |
| `scale` | x, y factors; negative mirrors |

Colors are `#RRGGBB` or `#RRGGBBAA`, case-insensitive. Coordinates and numeric arguments are bounded to ±1,000,000. Text is limited to 4096 UTF-16 code units. A session accepts at most 10,000 operations (including style changes). Each call costs one Fuel. Invalid values raise `invalid canvas argument`; exhaustion raises `canvas limit`. Core Shape checks reject wrong types and argument counts.

The initial canvas is transparent, 400×400, with black fill, black one-pixel stroke and 12-pixel sans-serif text. Live evaluation keeps pixels and styles. Accepted drawing operations are not rolled back if later script work fails. Core `:save`/`:restore` does not rewind canvas pixels, styles or its session-wide operation budget.

A replay reconstructs the drawing from successful typed Trace calls. The CLI validates/replays headlessly; pixel equality across browsers is not promised. Go replay requires the future Go Session Host to supply compatible declarations and validation (#137). Animation, input events, transforms, images and arbitrary browser access are not provided.

## Formatter

```ts
import { formatSource } from '@northtalk/tooling/format';

const { source, error } = formatSource('on greet\nsay "hello"\nend greet\n');
```

`formatSource` returns `{ source, error }`. A syntax error returns the original
source and the Core's `ParseError`; it never formats a partial tree. Invalid
Unicode scalar text throws the Core's `HostError`, as `parseSource` does.
Checking bindings or supplying a Host Manifest is unnecessary for formatting.

There are no layout options. For `.talk` source, the formatter uses two spaces per block and one
extra level for continuation lines and `match` / block `wait for` branch heads.
It normalises spacing within each line, preserves token spelling and comment
text, and keeps at most one consecutive blank line outside fenced literals.
Fenced literal values, including trailing spaces and blank lines, are preserved.
Margin-stripped literals align their closing margin and content prefixes with
block indentation; nested literals keep their own margins. Inline-start content
keeps its whitespace. Code inside interpolation holes uses ordinary formatting.
It preserves all other
line breaks, including their LF, CRLF or CR spelling, the BOM, and whether
the source ends in a newline. Comments are only re-indented; trailing comments
have one space before them. Spacing that distinguishes syntax, such as
`say (x)` versus `say(x)`, is retained. Labelled
Handler heads, Command Calls, `pass`, event patterns and target-first `send`
keep their labels and parse identically after formatting.

For NorthTalk Compact (`.nt`) source (`formatSource(source, { syntax: 'compact' })`
or `formatCompact` from [`@northtalk/compact`](../compact/README.md)), formatting
canonicalises Compact syntax to 2-space indentation, same-line braces, LF line
endings with a trailing newline, double-quoted strings (preserving escapes, raw
fences, multi-line backtick templates, quoted map keys and Units), map shorthand,
and single-line vs multi-line comma conventions, while preserving `//`, `/* … */`
and `///` comments.

From a clean checkout, with Bun 1.4.2, run these commands at the repository root:

```sh
bun install
bun run northtalk fmt script.talk another.talk
bun run northtalk fmt --check script.talk
printf 'on greet\nsay "hello"\nend greet\n' | bun run northtalk fmt -
```

For Node 22 or later, build the CLI with Bun and run the resulting JavaScript:

```sh
bun run --cwd tooling/cli build
node tooling/cli/dist/main.js fmt script.talk
node tooling/cli/dist/main.js fmt --check script.talk
```

`fmt` writes files in place; `-` reads stdin and writes formatted source to
stdout. `--check` writes nothing and exits with 1 if any file needs formatting.
Syntax errors and file errors also exit with 1, are reported on stderr, and do
not prevent the remaining files from being processed. Broken stdin source is
returned unchanged on stdout unless `--check` is set. Invalid arguments exit
with 2.

`bun run --cwd tooling/stack test` checks idempotence, tokens, comments, line
endings and canonical Disassembly (ignoring instruction source positions) over
every `.talk` file in `corpus/` and `spec/`, including the Standard Libraries,
and every `talk` example in the Spec. Snippets that demonstrate load-time errors
or omit their Host declarations have no Disassembly; their diagnostics are
compared instead. CI also executes the browser bundle with standard Web APIs
and no Bun or Node globals, and tests the CLI under both Bun and Node.

## Lints

`@northtalk/tooling/lint` is the browser-safe Lint engine over the TS Core's lossless recovering parser. It imports only `@northtalk/ts`. It runs under Bun, Node, and browser workers; file and process handling belongs to [`tooling/cli`](../cli/). Tooling advice is outside parity and never changes loading, Trace lines or Fuel ([chapter 12](../../spec/12-sessions-and-tooling.md#lints), [ADR 0028](../../docs/adr/0028-tooling-is-one-ts-stack-and-nothing-it-produces-is-normative.md)).

```ts
import { lint, lintSyntax, readManifest } from '@northtalk/tooling/lint';
import { parseSourceRecovering } from '@northtalk/ts';

const { lints, diagnostics } = lint(source);
const advice = lintSyntax(parseSourceRecovering(source).tree);
const manifest = readManifest(manifestJSON); // Chapter 9's exported JSON.
const hostAdvice = lint(source, { manifest }).lints;
```

`lint` reads one source, with the Standard Library and the manifest's Libraries. `lintWorkspace(sources, manifest)` from `@northtalk/tooling/lint-workspace` reads several together and gives each one's Lints by URI, exactly as the language server reports them, `send-fits-no-clause` included. Unlike the language server, it loads nothing, so no initialiser runs. The CLI uses it.

`lint` returns advice and syntax recovery diagnostics separately. `lintSyntax` reuses an existing lossless tree. Each Lint has `id`, `level`, `message` and a `span` (`start`, `end`, `line`, `col`). Offsets index the original TS string, and line/column positions are one-based Unicode scalar counts. Advice is sorted by source offset and then id. Error regions and malformed expressions are opaque, while enclosing blocks keep their valid siblings. Each Lint has one level, `hint` or `warning`, the same for every caller.

The [catalogue](lints.toml) implements every id, retaining chapter 12's levels and wording templates. The `suggest-collecting` hint recognizes a loop immediately after `put [] into acc` whose body appends an element with `put … after acc`. It points at the loop head and respects binding identity, so shadowing Lambda locals do not trigger it. The `suggest-match` hint recognizes an `if` chain of three or more conditions that each compare the same plain name with a number or text literal through a bare `=` or `is`, in either order, without `ignoring case`; The name must bind a local, parameter or Script Variable, not a Constant or Built-in. A literal `when` matches by `=`, so the `match` it suggests means the same, and the LSP offers it as the quick fix "Rewrite as match": `match name`, a `when <literal>` per branch, `end match` for an `end if`, and the lines between indented one step. The fix is withheld when a branch head or `else` shares its line with a statement, or the chain holds fenced text. Three more hints suggest simpler forms of the same code, each also only for a variable's name, each with an LSP quick fix that means the same. `suggest-arithmetic-command` recognizes `put name + e into name`, or with `-`, `*` or `/`, as `add e to name` and its siblings, which chapter 4 defines as that put; only the name on the left of one operator qualifies, since `e + name` may keep `e`'s Units and `name + a + b` adds `a` first. `suggest-is-in` recognizes an `or` of three or more literal comparisons of one name as `name is in […]`, the same equality over values that evaluate without effects. `suggest-otherwise` recognizes an `if` that tests a name for Nothing, with `is`, `=`, `is not` or `<>`, only to put a default or the name into one Container, and `if t is nothing then put d into t`, as `put name otherwise d into t`, which evaluates `d` only when it is needed. Their fixes keep the code's layout, and are withheld when a comment inside it would be lost. `kindof-comparison` hints that `kindOf(e)` compared with a kind name by `=`, `is`, `is not` or `<>` is `e is a K` or `e is not a K`, which chapter 3 defines as the same test; its quick fix keeps parentheses around an argument that binds looser than a comparison. `impossible-kind` warns when the text compared is not one of chapter 3's kind names (the TS Core's `kindNames`), such as `"integer"` or `"string"`, since `kindOf` never gives it. Both apply only to the Built-in `kindOf`, not a Script's own function of that name, and neither fires under `ignoring case`. `if-then-return-bool` hints that an `if` whose branches only `return true` and `return false`, by `else` or by the `return` after it, is `return c` or `return not c`. It needs a comparison, `and`, `or` or `not` as the condition: each raises `wrong kind` on a non-boolean, as `if` does, whereas `return c` of any other `c` would not. Its quick fix wraps an `and` or `or` condition in parentheses after `not`, and is withheld when a comment in the lines it replaces would be lost. The `suggest-every-of` hint recognizes `put [] into acc` directly before `repeat for each x in xs` whose body is only `if c then put x after acc`, as `put every item of xs whose c into acc` with `x` read as `it`. It needs the same evidence as `suggest-list-splice` that `xs` is a list, since `repeat for each` raises on text where `every item of` would walk its items; a condition a Whose Clause allows (ADR 0074) that reads neither `acc` nor `it`; `acc` a local; no `try` around the loop that could see a partial `acc`; and no read of `x` after the loop. Its quick fix brackets a condition that starts with another name, which a Whose Clause would otherwise read as a key of `it`, and is withheld when a comment in the loop would be lost. The `suggest-range-loop` hint recognizes `put a into i` directly before `repeat while i <= n` (or `i is at most n`) whose body ends with `add k to i`, as `repeat for each i in a..n by k`, and a countdown `repeat while i >= n` (or `i is at least n`) ending with `subtract k from i` as `… by -k` (ADR 0200); `by 1` goes unsaid. A strict `<`, `>`, `is less than` or `is greater than` against a literal `n` moves the end one step in, so `i > 0` walks down to `1`. It needs `a` and `n` to be integer literals or `the length of xs`, and `k` a positive integer literal, so the range walks the same integers, with `i` and `xs` locals or parameters, and the rest of the body writing neither `i` nor an `xs` in the test. So `put the length of xs into i` before `repeat while i >= 1` ending `subtract 1 from i` becomes `repeat for each i in the length of xs..1 by -1`. It doesn't fire when the test and the step count in opposite directions, when the body holds `next repeat`, which in the while loop skips the step, or when the declaration names `i` anywhere else, since the two loops leave `i` holding different values. Its quick fix rewrites the head and removes the step line, and is withheld when a comment there would be lost. The `suggest-word-operator` hint suggests `is at least`, `is at most` and `is not` for `>=`, `<=` and `<>`, which chapter 4 defines as the same tests; its quick fix replaces only the operator. It doesn't fire for `<>` before a right operand starting with `a`, `an`, `in`, `empty`, `greater`, `less` or `at`, which after `is not` would read as a different test. `redundant-guard` hints at a Guard, or one `and` of it, that tests what its pattern already guarantees of the pattern's `as` name or a `match` subject's plain name, unless the pattern binds that name itself: `is a list` or `is a map` after a list or map pattern, `is a text` after a Text Pattern, `the length of v = n` after a list pattern of `n` elements and no rest, `is not empty` after a list or map pattern with an entry, and `v = lit` after the literal pattern `lit`, unless the `match` is `ignoring case`. Its quick fix removes the test with its `and`, or the whole `where` when it is the only one, and is withheld when a comment in the Guard would be lost. The `suggest-whose` hint recognizes `filter(xs, given o: …)` from the `list` Library whose Lambda has one plain parameter and an expression body that calls only Built-ins, holds no Lambda and doesn't read `it`, so it would be a Whose Clause's condition (ADR 0074). Binding advice uses the Core checker, while load diagnostics remain separate from Lints. Decode chapter 9's exported JSON with `readManifest(json)` and pass the resulting `HostManifest` as `manifest` to either API. Without a manifest, `unknown-message`, `message-argument-count`, `unknown-property` and `read-only-property` emit no advice. The last two check literal properties of well-known objects, of `me` when the manifest names an Owner Kind, and of `the target` from its Handler's message: the kinds it is delivered to, or the Owner Kind for a Script-addressed message. A property is unknown only if no possible kind declares it, and read-only only if every kind that declares it does. Manifest Libraries are checked for their exports without executing their initializers or calling the Host. `checkOptions` supplies additional Core checker context; `bindings` can reuse the `SemanticTree` already checked from the same syntax tree, as the LSP does. Set `checkOptions.unit` to `library` when linting Library source: Library Handlers are not Host message entry points, and `shadows-builtin` describes Script names.

The `suggest-list-splice` hint flags `put xs after acc` when `xs` has clear list evidence. It explains that the list becomes one element and suggests `put ...xs after acc` when the author wants its items instead. Nesting lists is valid and often intentional, so the hint is only a hint, offers no automatic rewrite, and can be suppressed with `-- lint: ignore suggest-list-splice` immediately before the statement.

Evidence includes a list literal (including parentheses), a Constant with a known list initializer, a local assigned a known list value earlier in the same straight-line block, or a Collecting Clause's target in its body and immediately after the loop. Locals can copy evidence through aliases; writes invalidate it, and control-flow boundaries discard it. Each nested block and Lambda starts afresh. Direct and renamed imports of the `list` Library's list-returning `zip`, `unique`, `reverse`, `flatten`, `sort`, `sortBy`, `sortWith`, `filter`, `map`, and `partition` count too. A manifest or `checkOptions.libraries` entry replacing `list` disables that Library evidence. Other exports, arbitrary calls, parameters, Script Variables, implicit `it` results, chunk/property reads, and a `repeat for each` source alone do not establish a list. Iteration also accepts maps, Paths and integer Ranges; individual loop elements may have any kind. Malformed expressions remain opaque. These limits deliberately leave some possible nesting unadvised (#381).

Reachability is conservative: an earlier unguarded clause must cover the later clause's argument count and wildcard/name, literal, list or map patterns. Pins and Text/Binary Patterns are not compared for coverage. Key-emptiness advice recognizes literal maps, immutable map Constants, preceding straight-line map assignments and positive key-presence guards (`"key" is in the keys of m`), including short-circuit `and`. Unquoted Built-in properties and known Host Objects are not map key reads. Caught-error advice follows possible writes through branches, stops at exits and excludes nested Lambda bodies; it flags writes to Script Variables, not locals, and only inside a `try` with a `catch`. These are static hints, not proofs of runtime behavior.

- `suggest-ignoring-case` uses a syntax-only heuristic: a case-sensitive comparison with a word-bearing literal text operand. Variables alone, kind tests and emptiness tests do not establish intent, and a `kindOf` comparison gets `kindof-comparison` or `impossible-kind` instead.
- `whole-value-when` flags a whole-value Match branch with a lone literal Text Pattern, such as `when <"WARN">`. Anchored patterns, captures and `when contains` communicate different intent and are left alone.
- `inline-block-lambda` flags a block Lambda within an argument expression; a named Lambda or expression Lambda is left alone.
- `long-join-body` counts physical source lines between the Join head (`wait for all`, `wait for first of`, or `wait for each of`) and its ending, excluding both, including blank/comment lines. More than 20 is long; the threshold lives in the catalogue.
- `plain-send-in-join` and `conditional-join-member` track the nearest Join and `if` bodies within it. Lambda bodies start their own context; an `if` outside a Join does not make its members conditional.
- `ambiguous-ignoring-case` flags a trailing modifier on an `and`/`or` chain, with parentheses marking an explicitly grouped comparison.
- `key-shadows-property` checks map literal keys against the generated Built-in property list, including quoted keys. Destructuring keys are not map literal keys.
- `store-race` follows one Handler in source order, without entering nested Lambdas. An `ask G to get K` taints `it`, a `put` of a tainted expression taints its target, chunk writes included, and a later `ask` or waiting `send` replaces `it`. An `ask G to set K` whose value reads a tainted binding is flagged at `set` when `G` is the same Grant name and `K` is the same literal text, or the same binding with no write in between. Branches and loops are read as straight-line code, so this is a hint about likely lost updates, not a proof.
- `interpolated-sql` flags the SQL argument of a `query` or `change` called through a Grant, in an `ask` or a `tell` block, when it holds Interpolated Text or is built with `&` from anything but literals and Constants. A backtick literal with a hole is flagged even when the hole holds a Constant, while plain and raw-fenced literals and Constants are left alone. With a manifest, only Grants of `sqlite` are checked. A local that holds SQL is not followed to where it was built (ADR 0070).
- `shadowed-host-command` flags a Script Handler whose Selector is a Host Command one of the manifest's Grants offers, since the Script's own calls then never reach the Operation (ADR 0094). `message-argument-count` leaves such a command to the Core's Operation checks.
- `unmatched-labelled-command` flags a labelled Command Call matching no local or imported Handler, Host Command or Host Manifest message for its full Selector when `say`, a local or imported Handler, or a Host Command shares its first word (ADR 0190). When the first label is `at`, it suggests wrapping a Path Access argument in parentheses; otherwise it suggests checking the label or a missing operator or comma.
- `label-matches-unit` flags a Handler head whose Argument Label matches a Unit or its plural in `units.toml`, warning that a numeric literal before the label lexes as a Quantity unless wrapped in parentheses (ADR 0190).
- `offer-arity` and `unknown-offer` check a `choose offer`, and an `offerAvailable` whose Name is literal text, written directly in a Recovery Catch's body or Guard, against the offers its `try` reaches ([`src/lint-offers.ts`](src/lint-offers.ts), [#2473](https://github.com/odogono/odgn-talk/issues/2473)). That is what its protected Block reaches through calls by name, as hover shows, then its own offers and those of the `try`s around it in the same body. `offer-arity` warns when an offer of that Name is reachable but none takes that many arguments; `unknown-offer` warns when none of that Name is, suggesting the nearest Name. Neither fires when the code calls a Function Value or a Name that doesn't bind, which may make any offer; a `send` starts a Run of its own and doesn't count. A Recovery Catch may also choose an offer of a `try` in a calling frame, which no tool can see, so choosing one is warned about; suppress it with `-- lint: ignore unknown-offer`. `offerAvailable` outside a Recovery Catch asks about a failure chain that can't be known, so it isn't checked. These two and `missing-variant` run over the finished workspace, in the LSP and the CLI alike, since they read the bodies of other units, not only their exports.
- `unreachable-catch` flags each catch of a `try` after an ordinary catch-all there, a bare name or `_` with no Guard, which accepts every Error first ([`src/lint-catches.ts`](src/lint-catches.ts), run from `lintBindings`, [#2474](https://github.com/odogono/odgn-talk/issues/2474)). A Recovery Catch is never a catch-all, since it may decline. Only the same `try` is checked: a catch-all in a called function is a deliberate barrier (ADR 0060), which hover reports instead. Pattern subsumption, such as `{code: "x"}` before `{code: "x", path: p}`, is not analysed.
- `missing-variant` warns when a `match` misses an alternative of a Literal Union or Tagged Union ([`src/lint-variants.ts`](src/lint-variants.ts), [#2633](https://github.com/odogono/odgn-talk/issues/2633), [#2639](https://github.com/odogono/odgn-talk/issues/2639)). The Parameter Shape or Clause Shape must name a union, directly or through other Named Shapes. An imported Shape is followed into any Library whose source is known ([#2640](https://github.com/odogono/odgn-talk/issues/2640)), and one that isn't known keeps the Lint silent.
  - Match the parameter itself or read its Tag Key directly, as in `match the type of e` or `match e's type`. Quoted keys, parenthesized text literals and optional reads count. A Built-in property such as `the length of e` differs from the key `the "length" of e`.
  - A Literal Union may include Nothing, explicitly or through `optional`. For scalar subjects, the warning lists each missing value once in declaration order, using the equality of the `match`, including `ignoring case`.
  - A value is missing only if no branch could match it. A Guard or a more specific map pattern can still handle its own alternative. A pin or a Text, Binary or Path Pattern may match anything in its place.
  - An `else`, even an empty one, or a catch-all silences the warning. At least one branch must name a declared literal or Tag.
  - The warning stays silent if the parameter is written or bound again anywhere in its Handler or function, an earlier Handler Clause answers the same message, or a Guard, condition or earlier or enclosing `match` tests the parameter. Tests through a copy are outside the analysis.
  - The editor offers "Add the missing branches" above `end match` when the `match` has no syntax errors. Each branch uses a scalar pattern or a map pattern to match the subject and holds only a `TODO` comment, preserving behaviour.
- `unconvertible-literal` delegates literal Civil Date/Instant conversion to the Core's pure `canConvert` helper. It does not evaluate arbitrary expressions or earlier conversions.

A standalone `-- lint: ignore <id>` comment on the preceding physical line suppresses that id there, without changing parsing. It suppresses neither other ids nor later lines. Suppression uses lossless comment trivia, so directive-looking text literals do not count.

From a clean checkout:

```sh
bun install
bun run northtalk lint example.talk
bun run lints:generate  # after editing the catalogue or grammar properties
bun run lints:check    # detects stale generated tables, also run in CI
bun run --cwd tooling/stack test
bun run --cwd tooling/stack test:node
bun run --cwd tooling/stack build  # browser-target bundle
bun run --cwd tooling/stack test:browser  # open the printed local URL
```

The same positive/negative fixtures run under Bun, Node and the browser smoke page. Lint fixtures are tooling tests, separate from the Conformance Corpus.

### Adding a Lint

1. Add the entry to the [catalogue](lints.toml), then run `bun run lints:generate`.
2. Implement it in `src/lint.ts`, with positive and negative cases in `tests/fixtures.ts`.
3. Bump the catalogue count in `tests/lint.test.ts`.
4. If chapter 12 lists it, add a row to the [Lint table](../../spec/12-sessions-and-tooling.md#lints).
5. Run `bun run lints:check` and `bun run --cwd tooling/stack test`.

## Language server

`@northtalk/tooling/lsp` exports `createLanguageServer(send)`. Supply a
callback that receives JSON-RPC messages, then pass incoming messages to
`server.handle(message)`. `server.configure({ manifest, sources })`
accepts the Host Manifest as JSON text or decoded data, and workspace sources
as `{ uri, text, library? }`. No file, process or transport API is used; a
browser worker can post the messages directly. `server.exitCode` becomes 0 on
`shutdown` followed by `exit`, or 1 on `exit` without shutdown.

For diagnostics in a worker that doesn't run the server, import `rangeAt`
and the `LspDiagnostic` type from `@northtalk/tooling/lsp/protocol`. This
keeps the server out of the worker's bundle.

The server supports LSP 3.17 initialization, incremental document changes,
versioned push diagnostics, completion, hover, signature help, definition,
references, implementation, call hierarchy, rename, inlay hints, formatting and Lint quick
fixes. Positions are UTF-16, including
CRLF and supplementary Unicode characters; the Core's scalar columns stay
internal. Suspension marks use `textDocument/inlayHint` with a `⏸` label on
Suspension Points and on Handlers or Lambdas that may suspend, including Join
heads. Enable inlay hints in the editor to show them.

Diagnostics combine the first Core syntax error, recovering checker/load
errors and the shipped Lints.
Manifest Library source supplies export contracts, suspension information and
bindings; imported Library diagnostics and transitive Grant requirements are
reported at the importing `use` line. An open Library document's failing
Documentation Examples ([ADR 0169](../../docs/adr/0169-library-exports-carry-documentation-examples-that-northtalk-test-replays.md))
are warnings with code `documentation example` on the first differing line,
replayed as `northtalk test` replays them; results are cached by the example
and the Library sources, so an edit replays only what it could change, and a
Library with errors replays none. An open Script document's Handler examples
([ADR 0170](../../docs/adr/0170-sessions-add-scripts-so-documentation-examples-reach-handlers-by-message.md))
are warnings the same way, with the Script named by its file stem; a Test
Script (`*.test.talk`) has none. Constants are evaluated by the Core's
initializer and shown in the display form. Operations show their dictionary
entry, below; Function Values show their Home Script. Hover also shows Declaration Documentation for named functions, Constants, Script Variables and each Handler Clause in declaration order. Imports and aliases resolve to the defining Library's block; Built-ins use the catalogue's descriptive text. Locals and parameters do not inherit a same-spelled declaration's documentation. A function or Handler's hover also lists the Recovery Offers it makes, nearest first, each marked `own` or `via` the callee it comes through ([`src/offers.ts`](src/offers.ts), [#2472](https://github.com/odogono/odgn-talk/issues/2472)). It follows calls by name into its own unit, imported Libraries and the Standard Library's source. A Function Value call can't be followed, which the hover says, and a message starts a Run of its own, so it adds none. A catch-all, an ordinary `catch` of a bare Name or `_` with no Guard, hides what its `try` protects, and its hover lists those offers. In a Recovery Catch, `choose offer ` completes what it may choose as Call snippets, and `offerAvailable("…")` completes offer Names; the canonical `skip`, `useValue(value)`, `stop` and `retry` follow, ranked lower, when the set is incomplete. Hovering a Handler or function head also shows its static Fuel estimate ([`src/fuel.ts`](src/fuel.ts), [#1606](https://github.com/odogono/odgn-talk/issues/1606)). This is the constant Fuel of its cheapest and dearest paths, the Fuel of one pass of each loop, and the value-dependent terms by line. Calls to its own unit's bodies and to imported Library functions add their callees' bounds, but recursive calls and calls through Function Values are listed, not added. Capability calls add the Manifest's declared cost. Host Object property reads (`get-key*`, other than `id`) add the Manifest's matching property `getCost` and `size(result) / 32` conversion (narrowed by `ownerKind` for `me` and well-known object kinds for named objects); without a Manifest, only direct reads of `me`, `the target` and well-known objects are marked unbounded, while reads through variables or parameters are treated as plain Map lookups. If those values can be Host Objects, supply their Object Kinds for the bound to cover their callbacks. Writes include the matching writable property's `setCost`. Object Collection lookups use At for positions and Find for names. Enumeration charges Count once and At for each attempted member, with one conversion per successful callback and one list construction charge per returned member. The collection cap includes the failed lookup if a walk stops early. Without Object Kind declarations, writes and collection operations have no finite Fuel Bound. An Error in a `catch`, `finally` or guard range may leave by its target. An unresolved catch search leaves the bound open. Its `unwind` charge appears in the estimate alongside other open terms such as offer actions and `wait for` event tests. The same hover gives a Fuel Bound ([#1610](https://github.com/odogono/odgn-talk/issues/1610)): the most Fuel the body can use while every value stays within the caps (text, digits, collection items, Bytes and computed `repeat n times` counts) and each loop runs at most its cap. `repeat for each` runs at most the collection's cap, or the text's or Bytes' cap for a list of chunks. Over a Range whose ends are integer literals within `Number.MAX_SAFE_INTEGER`, such as `1..10`, it runs exactly as many times as the Range has integers, and a stepped loop such as `100..1 by -1` counts its positions under the `times` cap. Either count needs every path into the loop to build that Range, so `n otherwise 10..1` keeps the cap. `repeat n times` runs `n` times for a constant `n`, and nested loops multiply. The logical size of each value, including Map keys and nested contents, is capped by `valueSize` (262,144 bytes). A declared result Shape can tighten that cap. Failure Data is also capped by `failureDataSize` (4,096 bytes). Both settings accept safe integers of at least 16 bytes. The caps are analysis assumptions and the Host must ensure they hold. The hover shows both successful completion and exceptional exit when propagation and failure conversion raise the bound. An uncaught Error ends the path and costs 4 Fuel per frame left. Unsafe arithmetic makes a bound unbounded. Anything else uncapped makes the bound unbounded, and the hover lists every reason rather than giving a partial number. The setting `northtalk.fuelCaps` (or the `fuelCaps` configuration) replaces any cap, and `fuelFrame` adds a note when the bound is more than one frame's Fuel. The hover counts a value-dependent term that recurs; `fuelText(e, { full: true })` lists each one. Attributable completed corpus Runs are checked against estimates and bounds, and errored Runs against the upper bound (`tests/fuel-corpus.test.ts`), except in `limits/`, whose cases build values past the caps on purpose. The estimate is advisory: it reads the lowering and the Cost Model tables that `bun run lints:generate` copies into `src/generated/fuel.ts`, and a Run's charges stay the Cost Model's. Formatting delegates to
the formatter.

A function's or Handler's hover also lists its Reachable Operations
([`src/reachable.ts`](src/reachable.ts),
[#2634](https://github.com/odogono/odgn-talk/issues/2634)), as does hover on
`any message` in a Fallback Handler's head:

```text
Operations:
  console.write
  store.save, via events.saveReport → writeAll (errors: quota exceeded)
May suspend:
  wait 1 s (line 8)
  store.save, via events.saveReport → writeAll
Sends, not followed:
  reportSaved to archive
May call more: calls the Function Value onDone (line 12)
```

- **Operations** are named by Grant, nearest first, each with one path: a path of calls by Name if there is one, even when a path through a Function Value is shorter, since only the calls are sure to be in this Run; then the path with the fewest calls, then the first in source order. They are found from source, so no Host Manifest is needed, but only a manifest gives declared errors and identifies Host Commands. Errors are listed whether or not a `try` catches them. A Handler's Clauses count together. A Handler that calls none says `Operations: none`; a function with nothing to list says nothing.
- **In a Function Value** marks an Operation reached only in a Lambda the code makes, or a named function it uses as a value. Either may be called later, elsewhere or never.
- **May suspend** appears exactly when the checker says the Handler may, as the ⏸ mark does. A Lambda's own Suspension Points aren't the Handler's.
- **Sends** start other Runs, so they are listed and never followed. A Command Call that no Handler answers climbs the Message Path; without a manifest it may be a Host Command instead, and the line says so.
- **May call more** names each thing that couldn't be followed: a Function Value call, a Name that doesn't resolve, a Name called or used as a value from a Library whose source can't be read, or a file with syntax errors. When a callee calls its own parameter, as `map` does, what the caller passed, or the default it left in place, is checked, so a Lambda or a named function leaves nothing unknown. A parameter that is written anywhere, or destructured, is unknown.
- **Not listed:** Host Object property reads and writes, and `pass`. An empty list never means the code has no effects.

After an `ask`'s receiver, completion offers the Ask Words `to` and `for` that
the typed prefix starts. Accepting an `ask`'s Operation also rewrites the Ask
Word to the one the Operation declares, as an additional text edit, and a
`wrong ask word` load diagnostic has a quick fix that swaps the word. A
`name clash` diagnostic on a `use` item has a `Rename import with 'as'` quick
fix that inserts ` as <suggested>` or replaces an existing alias ([ADR 0201](../../docs/adr/0201-use-aliases-attach-to-each-imported-name.md)).

With a Host Manifest, the LSP also offers "did you mean" quick fixes, titled
"Change to …", for `unknown name`, `unknown operation`, `unknown-message` and
`unknown-property` ([#2361](https://github.com/odogono/odgn-talk/issues/2361),
[`src/lsp/suggest.ts`](src/lsp/suggest.ts)). Each offers up to three names
within `max(1, ⌊len/3⌋)` edits, where swapping two neighbouring characters is
one edit: a case-only difference first, then the nearest, ties broken by name.
None is preferred, since a near name is a guess. The names are the ones that
exist in that place:

- **`unknown name`:** the names the checker can see there. A value leaves out
  Handlers and Built-in functions, and a call takes the functions and the names
  that may hold a Function Value. A Constant's initializer takes only the
  Built-in Constants, the Constants declared before it and the Built-in
  functions other than `random`. A Binary Pattern size takes only the fields
  bound before it in that pattern.
- **`unknown operation`:** a call's misspelt receiver gets the Grants the
  Script holds, and its Operation the Operations that Grant declares, whatever
  the verb's mode. Any other `unknown operation`, such as a Host Command the
  Script holds no Grant for, gets no fix.
- **`unknown-message`:** the Manifest's messages with the same Argument Labels.
  The fix renames the Handler's head word and its matching explicit `end`.
- **`unknown-property`:** the properties of the kinds the object may be. A `set`
  leaves out those that every declaring kind marks read-only.

The diagnostics' and Lints' text is unchanged, and a Library's diagnostics shown
again at an importer's `use` get no fix.

When completing the property in `the label of button1`, the Manifest's kind
for `button1` supplies its properties, and the Manifest's Owner Kind, when it
names one, supplies `me`'s.

The Manifest reader retains an Object Kind's optional `elements` declaration,
including its member Shape and count, positional and name lookup costs. Hover
on `element selector of receiver`, an ordinal element reference or
`the number of elements of receiver` shows the named receiver's collection
Shape. An element reference's result is optional; a count's result is a number.
Property completion on an element reference offers the properties of each
possible member kind, labelled with that kind. A heterogeneous collection's
suggestions do not assert that every member has each property. The receiver
must resolve to a well-known Host Object binding, with parentheses allowed;
shadowing parameters and locals do not inherit that binding's kind. Collection
results do not establish a definite Object Kind for subsequent assignments,
property reads or nested collection receivers. The Manifest declares member
kinds, so it cannot supply individual members' names. This uses no
Folio-specific knowledge ([ADR 0100](../../docs/adr/0100-object-element-references-use-a-fixed-spelling-and-a-host-collection.md)).

Host-authored Operation descriptions are shown as plain text and examples as NorthTalk source in the dictionary, hover and completion documentation.

Each Grant's Operations form a dictionary, built from the manifest's Operation
Declarations by `@northtalk/tooling/dictionary`
([#526](https://github.com/odogono/odgn-talk/issues/526)). An Operation's entry
is the call its mode allows (`tell g to …`, `ask g to …` or `ask g to … and
wait`, spelled `ask g for …` when the Operation declares that Ask Word
([ADR 0185](../../docs/adr/0185-an-operation-named-for-what-it-gives-is-asked-for.md)), with argument Shapes as placeholders), then its mode and how long a
suspending one waits, result Shape, per-call cost, declared errors, Capability
Scope, whether it is Segment-bound and whether it is a Host Command. Hover on
an Operation name shows it, as does hover on a Command Call that no Handler
answers and exactly one Grant offers as a Host Command. It is shown
as Markdown when the client's `hover.contentFormat` includes it; hover on a
Grant's name shows its whole section of the dictionary. With no manifest
loaded, or one that lacks the Grant or Operation, hover on either name says
so instead of showing nothing. Completion
after `tell g to` offers only fire-and-forget Operations, after `ask g to` or
`ask g for` only the others, and on a `tell g` block's line every Operation. At the start of a
statement it also offers each Host Command the Grants offer, unless the
Script has a Handler of that name. The entry is each
item's documentation and its call is the detail. A suspending Operation's item
inserts `and wait` unless the line already has it after the cursor; with
arguments this needs the client's `snippetSupport`, and without it the item
inserts the name alone. The custom request `northtalk/dictionary`, with optional
`format` `markdown` (the default) or `plaintext`, answers the whole dictionary
as text.

Argument Labels participate through their full Selector: `move knight to "e4"`
navigates to `on move piece to square`, separately from an unlabelled `move`.
Static self sends resolve to local Handlers for definition. Completion and hover show labelled source rather than
colon-separated wire names. Manifest `messages[].name` contains the Selector,
with no extra fields; the reader checks its parts and argument count and uses
argument placeholders in completion. Between arguments, completion offers the
next matching label. Legacy `send` completion offers only unlabelled messages.

A Script's message interface comes from its Handler Clauses and their Clause
Shapes ([ADR 0171](../../docs/adr/0171-a-handler-clause-may-require-a-shape-of-a-parameter.md),
[#2059](https://github.com/odogono/odgn-talk/issues/2059)), without a Host
Manifest ([`src/lsp/interface.ts`](src/lsp/interface.ts)). The Host sets the
Message Path at run time, so a `send` is matched by Selector against every
workspace Script, as Find References is. Completion after `send` offers each
other Script's messages, with the first Clause head as detail and every head as
documentation. Hovering a `send`'s message lists the other Scripts' Clause heads
that may answer it. The sender's own Handlers stay with Command Calls and
definition. The `send-fits-no-clause` Lint warns when a `send`'s literal
arguments fit no Clause of any workspace Script answering its message. It only
claims a mismatch it can prove from literals, checked against local Shapes, and
`tests/interface.test.ts` checks each warning against the Core's `is a`. A
Fallback Handler in an answering Script, a message the Host Manifest declares,
or a spread argument keeps it quiet. A Clause Shape, like a Guard, also stops a
clause from making later ones `unreachable-clause`.

An Operation Declaration's `labels` ([ADR 0115](../../docs/adr/0115-operation-declarations-may-declare-argument-labels.md))
make its dictionary entry the labelled call, `ask world to move ‹text› to
‹text›`. Between an `ask`, `tell` or `tell` block line's arguments, completion
offers the next declared label, and a labelled Host Command also answers its
labelled Selector, for completion, hover and the `shadowed-host-command` Lint.
Signature help (`textDocument/signatureHelp`, triggered by a space or comma)
shows the call the cursor's arguments belong to, an Operation's or a Command
Call's Handler, Host Command or Host message, with the argument at the cursor
active by the commas and labels before it.

Messages have senders and implementors, as in Smalltalk's browser. On a message
name in a Handler head, `send`, `pass`, `wait for` event or Command Call,
references lists every `send`, `pass` and Command Call naming that Selector
across the workspace's Scripts and Libraries, whatever the receiver, adding the
Handler Clauses and `wait for` events when the declaration is included.
Implementation lists those Handler Clauses and `wait for` events. The call
hierarchy has an item per Handler Clause: incoming calls are the clauses and
functions that send its Selector, and outgoing calls are the Selectors its
clause sends. A computed `send` name or `pass any message` could send any
Selector, so each is also an incoming call of every message, and an outgoing
call, with the detail `unknown message name`.

Results aren't narrowed by the Message Path. The Host sets parents at run time,
and the Host Manifest doesn't say which Script owns which object, so a `send`
to anything but `me` may reach any Script with a matching Handler, or its
Fallback Handler.

If an unknown Selector's final word is read as a label with no argument (such
as `log error rest` or `say total count`), `likely-argument-label` advice points
at that word alongside the Core's end-of-line error. It appears without a
manifest too and is suppressed for known Handler or manifest Selectors.

Interpolation holes participate in diagnostics, references, rename and Lints as
ordinary code. Raw text and escaped placeholders remain literal. Completion
supplies local names inside unfinished holes and stays silent in literal content,
including an unfinished fence.

Rename follows resolved bindings, retains explicit ending suffixes, and keeps
local aliases separate: renaming an alias changes that alias and its uses;
renaming the exported name changes definitions and import names while retaining
aliases. It rejects reserved words and conflicting bindings. Clients apply the
returned WorkspaceEdit. Library definitions embedded in a manifest and Standard
Library definitions use `northtalk-library:///<name>.talk` URIs. Clients that
open these URIs can fetch their text with the `northtalk/librarySource` request
(`{ uri }`, returning source text or null). A workspace source marked with the
same Library name supplies an ordinary editable file URI instead.

Without a manifest, diagnostics include syntax and binding/syntax Lints, with no
missing-manifest error; grammar completion, formatting and suspension marks
remain available. `unknown-message` appears only with a manifest; normative load diagnostics remain separate from advice.
The server does not infer Host Object property values or run Handlers to obtain
hover values. A browser client needs virtual document support for embedded Library URIs.
The stdio adapter supplies temporary file URIs for generic editors and includes
manifest source updates in rename edits; Standard Library export names are
read-only. Ordinary workspace Library files remain directly editable.

For NorthTalk Compact (`.nt`, language ID `northtalk-compact`) documents, the
server provides source-mapped diagnostics (transpiler + Core check/load),
completion, hover, definition, references, rename (including mixed `.nt`/`.talk`
workspace Libraries), formatting, and `reserved public name` quick fixes.
Traditional `.talk` idiom Lints are intentionally omitted on transpiled output,
and Compact-native Lints, `textDocument/signatureHelp`, and `callHierarchy` are
not yet implemented. When a Compact draft has a syntax error, the server uses a
read-only token/line fallback for completion, hover, and definition and refuses
rename until the file parses cleanly. See
[`tooling/compact/TOOLING-EVIDENCE.md`](../compact/TOOLING-EVIDENCE.md) for the
current Milestone 1–6 boundary.

See the [editor setup](../cli/README.md#language-server) for clean-checkout Bun
and Node commands and a generic client configuration. Tests include real stdio
fixture-workspace sessions under both runtimes, browser bundling without Node
or Bun globals, and the browser smoke page's LSP fixtures.

## Live debugger

`@northtalk/tooling/debug` exports `LiveDebugger`, source breakpoint and
result types, `renderDebugView` and `copyDebugVar`. It works in Bun, Node and browser workers;
the Host supplies the Group, its Grants and lifecycle, and epoch microseconds.

```ts
import { compileSource, newGroup } from '@northtalk/ts';
import { LiveDebugger, renderDebugView } from '@northtalk/tooling/debug';

const source = 'on go\n put 1 into n\n return n\nend';
const group = newGroup({ name: 'demo', trace: line => console.log(line) });
const script = group.load({ name: 'main', source });
const debug = new LiveDebugger(group, {
  now: () => BigInt(Date.now()) * 1_000n,
});
debug.registerSource(compileSource(source, { name: 'main' }).unit!, 'main');
debug.setBreakpoints([{ unit: 'main', script: 'main', line: 2 }]);
script.deliver({ name: 'go' });
const result = debug.pump();
if (result.state === 'paused') {
  console.log(renderDebugView(debug.snapshot(), 'runs'));
  debug.stepOver();
  if (debug.isPaused) debug.resume();
}
```

Register each Script and Library's exact compiled `CodeUnit`, using the same
checker options as the Host (Grants, Libraries and objects). For NorthTalk Compact
(`.nt`) units, pass the matching `CompactSourceMap` as the third argument to
`registerSource(unit, script, sourceMap)` and `fixAndContinue(source, carry, unit, sourceMap)`:
breakpoints, stepping (skipping synthetic hoisted temporaries and same-authored-line
generated steps), frames, runtime errors, `evaluateWatch(expr, frameIndex?)`, and
local variable views (`filterCompactLocals`, shared via the browser-safe
`@northtalk/tooling/compact-debug` entrypoint) then work in authored `.nt`
coordinates while raw Trace lines keep generated `.talk` coordinates. Script registration
can be scoped to its runtime name; Library registration can omit it. Breakpoints
use one-based line and column positions from the Core source map. A line-only
breakpoint selects its first emitted instruction; a column selects the nearest
mapped column at or after it on that same line. No mapped instruction means
`verified: false`; it never moves to another line. Optional `script` and `run`
selectors restrict the pause. `setBreakpoints` replaces the list and returns its
resolved positions and instructions; `clearBreakpoints` removes it.

`pump`, `resume`, `step`, `stepOver` and `stepOut` return either a completed
`PumpResult` or `{ state: 'paused', pause }`. A paused result is provisional:
the retained Pump has not emitted `pumped` or returned its reports. Resume or
step it until the result is complete. A pause stops every Run in the Group.
Stepping is by statement; over waits through a suspension while other Runs
execute, and into/out follows waiting sends and foreign Function Values.
Breakpoints in every Run remain active during steps. An intervening breakpoint
replaces the pending step; start a new step from that pause if desired.

`fixAndContinue(source, carry, unit)` is Fix and Continue (ADR 0068). It
rewinds the paused Run, Reloads its Script from `source` with the mailbox kept,
rebinds breakpoints to `unit` (the source's lowering), and pumps, pausing as a
step at the first instruction of the Run that takes the message again. It throws
if the paused Run has passed a Suspension Point. `repeatedEffects()` lists the
paused Run's calls and sends that a Rewind leaves done, so they happen again;
Segment-bound calls roll back and are left out. The Rewind's Trace line carries
the pause's `pc`, so the Trace replays.

`pauseOn({ error: true, limitFault: true })` replaces the fault settings. Errors,
caught or uncaught, and Limit Faults pause before unwinding or rollback. `current`
contains the Run, Script, code unit, Handler, instruction, source position and
fault details. `snapshot()` works only while paused and reads through the Core
hook, without the `Inspect()` Host Input. Its detached views include Variables,
mailboxes and Runs with Segment, lifetime Fuel, frames and locals.
`renderDebugView(snapshot, 'runs' | 'mailbox' | 'vars')` prints Session-style rows
prefixed with each Script's name, adding Segment and Fuel to Runs.
`copyDebugVar(snapshot, name)` prints the same Variable rows in source form, for
copying; `sourceForm` and `isReadable` from `@northtalk/ts/debug` work on any
value.

`pauseOn({ recoveryPause: true })` also stops a Run, with reason
`recoveryPause`, once catch search has accepted nothing and Recovery Offers are
still eligible, before any exited `finally` runs
([ADR 0196](../../docs/adr/0196-the-debugger-may-choose-a-recovery-offer-at-an-uncaught-error.md)).
`current.recovery` lists the Error, the Run's pause number and each offer with
its parameter names and declaration position. `chooseOffer(name, args)` makes a
Debugger Choice, evaluating each argument expression in the innermost frame; it
returns `{ refused }` and stays paused for an unknown offer, a wrong arity, or
an argument that fails, writes a Script Variable or isn't encodable.
`unwind()`, `resume()` or a step declines, so the Run ends `errored`. Either
way the Trace gets a `> debug-choice` line where the pause stopped the Pump.

`clock()` subtracts cumulative paused wall time from the Host's readings and
clamps rounding regressions. `pump()` uses it by default. An explicit `pump(now,
options)` uses the supplied reading unchanged, for a virtual Clock or Trace
comparison. Schedule a returned `nextDeadline` against `debug.clock()`, and
continue a `sliced` result with another Pump. No Pumps run during a debug pause.
Pause and inspection add no Trace lines or Fuel charges; corpus Trace Cases are
compared with and without the debugger in both ordinary and save/restore replay.
CI exercises the shared live-debugging fixtures in Node and browser bundles.

The debugger has no Script-state setters. Change code with the Host's Reload,
then register the replacement lowering to rebind the stored breakpoints. Reload
is refused while a Pump is paused: first resume it to completion. Use one live
debugger per Group. The [Bun CLI](../cli/README.md#live-debugger) exercises this API.
DAP is outside the scope of this transport.

## Replay debugger

`ReplayDebugger` uses the Core's browser-safe Trace replay driver, shared with the
Trace Case runner and its `Stubs`. Supply a Trace and its chapter 11 setup, with
each Script and Library's source in `text`, or provide a source reader:

```ts
import { ReplayDebugger } from '@northtalk/tooling/debug';

const debug = new ReplayDebugger(
  {
    scripts: [{ name: 's', source: 's.talk', text: source }],
  },
  trace,
);
debug.setBreakpoints([{ unit: 's', line: 2 }]);
debug.resume();
if (debug.isPaused) {
  debug.stepOver();
  debug.reverseStep();
  console.log(debug.snapshot());
}
debug.runToHostInput(0);
```

The `ReplaySetup` type describes Scripts, Libraries, Grant declarations, Limits,
Standard Capabilities and Host Objects as a Trace Case does. Pass an optional
fourth `sourceMaps` argument (`Record<string, CompactSourceMap>`) to
`new ReplayDebugger(setup, trace, readSource, sourceMaps)` to map Compact `.nt`
breakpoints, stepping, frames and locals during replay while verifying the raw
generated `.talk` Trace. The source reader
runs only during construction; reverse navigation reuses those captured sources.
No live Host is called: recorded results, errors, charges, property answers and
lifecycle outcomes answer crossings, and every Pump reads its recorded Clock.
Explicit Stub inputs use the same queues as the Session Host and corpus runner.

Breakpoints, `pauseOn`, `current`, `snapshot`, `step`, `stepOver` and `stepOut`
work as in live mode. Breakpoints set before Load are initially unverified and
bind when their code is loaded; Reload, extensions and restores rebind them.
`resume()` runs across Pumps until a pause or `{ state: 'ended' }`. Each recorded
early Stop or CancelRun pauses with reason `replay` and its `hostInputIndex` at
the recorded `pc`, before applying that input on resume. Each recorded
`debug-choice` is re-applied at its Run's Recovery Pause on any continue: with
`pauseOn({ recoveryPause: true })` the stop has reason `recoveryPause` and
reverse stepping can land on it, otherwise reason `replay`. A choice recorded
for a different pause number is refused. Inspection adds no
Host Input. `trace` is a detached copy of the Trace produced so far; `reports`
contains completed Pump reports. End-of-Trace validates the replay and reports
the first divergent record.

`runToHostInput(n)` uses zero-based indices, counting every `> ` line, including
Stubs and inputs inside Pumps. It reconstructs execution from the start and
stops before the input, returning `{ state: 'input', hostInputIndex: n }`, or an
early landing pause. A Stop or CancelRun made synchronously by a Host callback
has no instruction boundary inside that callback; its seek result has
`applied: true` and shows the safe boundary after that Pump. `hostInputCount`
and `hostInputIndex` expose the range and current position. Seeking ignores
intervening user breakpoints and fault breaks, which remain set for resuming.

`reverseStep()` reconstructs statement boundaries from the start, then replays
to the previous one in execution order across Runs and Pumps. It works at a
pause or after the Trace ends. Before the first statement it returns to Host
Input 0. No instruction recording or extra Trace lines are needed; long Traces
cost proportionally more to rewind. The debugger never sets Script state or
edits the recorded sources. Bun, Node and browser fixtures exercise replay and
reverse navigation; corpus tests compare every Trace Case and Session
Transcript's `case.trace` with replay-debugging output.

The generated Standard Library catalogue includes `map.transform(value, mapping)`
for completion, hover and Session descriptions. It is a Library export and is
unavailable in Guards. Its [Mapping contract](../../spec/07-libraries-and-the-standard-library.md#checked-mappings)
defines rule validation, wildcard/missing policies, restricted callbacks and
complete output or diagnostics. No special syntax or public pure-call API is
introduced.
