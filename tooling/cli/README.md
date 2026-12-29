# `northtalk`

**Session observation:** the [Session observation contract](../../spec/session-observation.md) is implemented here; coordinated release review remains in #370. The REPL gets Declaration Documentation and its prompt handling from the Session Host: a leading `--|` block waits for its declaration, and one before anything else is refused. The language server shares the Core's documentation extraction and Built-in catalogue for hover. `:trace`, `:untrace` and `:fuel` work as in the Session Host, including a multiline `:fuel` Entry ([#438](https://github.com/odogono/odgn-talk/issues/438)). `:describe` and `:apropos` share the Session Host's passive metadata and name discovery ([#437](https://github.com/odogono/odgn-talk/issues/437)). `:inspect` and `%` object Transcript replay use the shared Session Host ([#439](https://github.com/odogono/odgn-talk/issues/439)); new recordings include empty setup even when there are no Host Objects.

The `northtalk` command: running a Script file, the TS REPL, replaying Session Transcripts, formatting source, Lints, the language server, and live debugging ([chapter 12](../../spec/12-sessions-and-tooling.md)). Sessions use [`@northtalk/ts/session`](../../impl/ts/src/session/), which decides everything a session prints and records. Formatting and Lints use the shared tooling stack. Formatting uses [`@northtalk/tooling/format`](../stack/), which works on the Core's lossless syntax tree. The prompt, line editing, `:help`, `:quit`, formatting and the command line are outside parity.

```sh
northtalk [--port <n>] [--listen [tls://|tcp://|ws://]<host:port>] [--peer <name=tls://host:port#key>]… [--peer-key <file>] <file.talk|file.nt> [args…]
northtalk transpile [--manifest <file>] <file.nt> [-o <file.talk>]
northtalk [repl] [--transcript <file>]
northtalk replay <transcript> [--trace <file>]
northtalk fmt [--check] [--syntax talk|compact] [--stdin-filename <file>] <file>…
northtalk fmt [--check] [--syntax talk|compact] [--stdin-filename <file>] -
northtalk lint [--manifest <file>] <file>...
northtalk lsp
northtalk debug <script> [--trace <file>]
northtalk test [--manifest <file>] [--only <text>] [--seed <n>] [--trials <n>] [<path>…]
northtalk test [--manifest <file>] --replay <test>:<choices> <file.test.talk>
northtalk diff-save [--first] [--json] <a> <b>
northtalk dump-save [--json] <save>
```

- **Entries:** a line that parses as a whole Entry runs at once. One that runs out of source, such as `on greet name`, goes on at a `|` prompt until the whole Entry is complete. This includes unfinished fences and interpolation holes, with blank literal lines preserved as content; final EOF reports the innermost unfinished construct at its opener.
- **The foreground:** while the latest Entry's Run waits only for a deadline under the real Clock, the REPL sleeps until it, and lines typed meanwhile run in turn once it wakes. While it waits on `console`'s `read`, the next line answers it. Otherwise the prompt returns, and the REPL pumps at each background deadline.
- **`user` prompts:** after `:grant user user`, the REPL shows the foreground Run's `confirm`, `choose` or `enter` and takes the next line as the answer. `confirm` takes `y` or `yes` as true and anything else as false. `choose` takes an item's number, or for `multiple: true` numbers separated by commas or `none`. `enter` takes the line, and an empty line gives the default or, without one, cancels. An empty line cancels `choose`, and a line that answers nothing asks again. The question goes to stderr when stdin isn't a terminal, and a Transcript records only the answer, as a `~` line.
- **Ctrl-C** is `:cancel` of the Run the prompt waits for, and a Transcript records it as `:cancel`. At the prompt it drops an unfinished Entry.
- **`:store load <path>` and `:store save <path>`** read and write a Session Store's contents as a JSON file, relative to the working directory. The Store itself is in memory and starts empty each session.
- **`--transcript <file>`** records the session as it goes: each Entry and recorded Session Command, each real Clock reading, each line typed for `read`, each prompt's answer, and each line printed.
- **`replay`** replays a Transcript through a fresh Session Host, and exits with 1, naming the first differing line, when it doesn't print the same. `--trace` writes the Trace the replay took, ending with `> vars`, as a corpus case's `case.trace` does.
- **`diff-save`** decodes two saves, from either Core, and prints each part of their state that differs as `path: a → b`, such as `script "a" / variable count (#0): number 0 → number 1`. Equal State Fingerprints print `same state`; a differing Trace save id counter or optional section is a `note:`, outside the state. `--first` stops at the first difference, `--json` prints the result as JSON, and it exits with 1 when the states differ. **`dump-save`** prints one save as a tree. Both read the save format through its schema ([`save-diff.ts`](../stack/src/save-diff.ts), [#1713](https://github.com/odogono/odgn-talk/issues/1713)) and are outside parity.
- **`fmt`** formats `.talk` and `.nt` files in place with no layout options. `--check` writes nothing and exits with 1 on unformatted files; `-` reads stdin and writes source to stdout (pass `--syntax compact` or `--stdin-filename foo.nt` when piping Compact source on stdin). Syntax errors leave source untouched, report the error on stderr, and exit with 1. Other files are still processed. See the [formatter guide](../stack/README.md#formatter) for the layout rules and clean-checkout Bun and Node commands.
- **Built-in Capabilities** for `:grant`: `clock`, and `calendar` and `locale` answered from the runtime's Intl data ([`builtins.ts`](../stack/src/builtins.ts)), as in `:grant cal calendar Europe/London` or `:grant loc locale de-CH`. Without a binding they default to `UTC` and `und`. Their answers are this Host's own, and a Transcript records each one as a `~` line, so a replay never consults Intl.

From the repository root, `bun run repl` and `bun run northtalk …` run it without installing.

From a clean checkout, run `bun install`, then `bun run northtalk fmt script.talk`.
For Node 22 or later, run `bun run --cwd tooling/cli build`, then
`node tooling/cli/dist/main.js fmt script.talk`. The REPL remains Bun-only.

## Running a Script

`northtalk app.talk [args…]` runs a Script file under Bun or in the Node build, matching the Go and native Zig Runners ([chapter 12, The Script Runner](../../spec/12-sessions-and-tooling.md#the-script-runner); [ADR 0126](../../docs/adr/0126-a-northtalk-command-given-a-file-runs-it-as-a-script-runner.md)). A first argument that ends in `.talk`, or names an existing file and isn't a subcommand, is the file.

**TS CLI experimental Compact extension:** The TS `northtalk` binary (Bun and Node) additionally accepts `.nt` files ([NorthTalk Compact](../compact/README.md)) and `northtalk transpile [--manifest <file>] <file.nt> [-o <file.talk>]`. `.nt` files are translated in memory via [`@northtalk/compact`](../compact/README.md) (supporting the experimental Compact grammar — Milestones 1–5 — documented in the [Compact grammar](../compact/GRAMMAR.md)), keeping the basename as the Script name and mapping load and runtime positions back to the authored `.nt` file. Unsupported constructs and syntax errors print `file:line:col: code: message` to stderr, exit 1 (or 2 for file/manifest errors) and write no partial output. The Go and native Zig `northtalk` Runners currently run `.talk` files only and do not interpret `.nt` or provide `transpile`; precompile with `northtalk transpile -o app.talk` to run on those binaries.

```sh
bun run northtalk examples/http/hello.talk
PORT=8080 bun run northtalk examples/http/hello.talk
node tooling/cli/dist/main.js --port 0 examples/http/hello.talk
```

- **Loading:** the file is one Script, named by its basename, with the stdlib Libraries. A load error prints `file:line:column: message` on stderr and exits 1.
- **Grants**, each under its own name and trimmed to what the Script uses: `console` (`say` writes a line to stdout; `read` takes the next stdin line, and at the end of input the reading Run is cancelled), `clock`, `timer`, `calendar` (bound to `UTC`) and `locale` (bound to `und`) from the runtime's Intl data, an in-memory `store` (`default`), `sqlite` on a database in a temporary directory that is removed at exit, `http` with any address, `peer` (below), and `user` only when stdin is a terminal, asking as the REPL does.
- **Starting:** `start` is Delivered with one argument, the list of the arguments after the file, so the Handler is `on start args`.
- **Exit:** once there are no live Runs or queued messages, no timers, no Serve Registrations and no open HTTP Exchanges. The code is 0, or 1 when a Run ended with an uncaught error, a Limit Fault or a failed effect, each written to stderr as `file:line:column: uncaught error in <handler>: <code>: <message> <fields>`.
- **`--port <n>`** before the file, or the `PORT` environment variable, sets the port of every `serve`.
- **Peers:** `peer` carries Remote Sends to other Runners over mutual TLS, each end known by its key fingerprint ([Runner peers](../../spec/12-sessions-and-tooling.md#runner-peers); [ADR 0163](../../docs/adr/0163-the-script-runner-carries-remote-sends-over-mutual-tls-with-pinned-keys.md)). `--listen <host:port>` accepts them and prints `peer: listening on tls://<host>:<port>#<key>` on stderr; a listening Runner doesn't exit for want of work. `--peer <name>=tls://<host>:<port>#<key>` lets `reach <name>` find that Runner's exposure, refusing a listener with another key. `--peer-key <file>` reads a PEM ECDSA P-256 key and certificate, so the key, and the addresses pinned to it, survive a restart; without it each start makes a new key. A Script may `expose` any name, and `caller` gives `{key}`, with `name` when a `--peer` names the sender's key. For debugging, `--listen tcp://127.0.0.1:<port>` and `--peer <name>=tcp://127.0.0.1:<port>` use plain TCP instead, on loopback only; nothing is checked, so `caller` gives Nothing. `--listen ws://<host>:<port>` accepts browser Hosts over WebSockets instead, each proving its key, with TLS left to a proxy; `caller` gives `{key, via: "ws"}` ([ADR 0165](../../docs/adr/0165-browser-hosts-carry-remote-sends-over-message-ports-and-websockets.md); the [chat example](../../examples/peer-chat/README.md)).

  ```sh
  bun run northtalk --listen 127.0.0.1:7400 billing.talk
  bun run northtalk --peer billing=tls://127.0.0.1:7400#<key> shop.talk
  ```

- **Signals:** the first SIGINT or SIGTERM stops accepting connections, Delivers `stop` (a Script without a `stop` Handler ends that Run `unhandled`), waits up to 5 seconds for open HTTP Exchanges, answers the rest 503, stops the Group and exits 130 or 143. A second signal exits at once.

## Lints

From a clean checkout, run `bun install`, then:

```sh
bun run northtalk lint example.talk
bun run northtalk lint example.talk another.talk
bun run --cwd tooling/cli build
node tooling/cli/dist/main.js lint example.talk
```

The shared [Lint engine](../stack/) supplies the advice. It prints `file:line:column: level [id] message` on stdout, with the Core's original source positions. Every Lint is a hint or a warning; Lints never reject a Script or make the command fail. Syntax errors are separate, printed on stderr; recovery lets advice after an error appear too. Exit codes are 0 for advice alone, 1 for syntax errors, and 2 for invalid arguments or file errors. The command implements every catalogue entry using the Core parser and checker without loading or executing the Script. Add `--manifest host.talk-manifest.json` to supply chapter 9's Host Manifest, including Library and well-known Object bindings. `unknown-message` and `message-argument-count` are silent without a manifest. Checker load diagnostics do not become Lints or change the lint command's exit status; an invalid or unreadable manifest is a file/argument error (exit 2).

**Files given together** are linted as one program, with the same findings as the language server for the same files and manifest ([#2640](https://github.com/odogono/odgn-talk/issues/2640)):

```sh
bun run northtalk lint --manifest host.talk-manifest.json app.talk events.talk
```

- **Libraries:** a file is a Library only when the manifest lists one with its basename, so `events.talk` is the Library `events` and replaces the manifest's copy. Any other file is a Script. Two different files for one Library are an error (exit 2). The editor finds a lone manifest in the workspace by itself, but this command needs `--manifest`.
- **Sends:** `send-fits-no-clause` checks a `send` against the Handler Clauses of every Script given. Lint unrelated programs separately, or a message one of them sends may be checked against another's Handlers.
- **Reading first:** every file is read before anything prints, so an unreadable file gives no partial output. A syntax error in one file can hide its Handlers from the others' checks.

A standalone `-- lint: ignore <id>` comment suppresses that id on the next physical line. Blank lines break adjacency. The [catalogue](../stack/lints.toml) records wording, levels and the Join threshold. The linter leaves source files unchanged. The REPL remains Bun-only.

## Testing Scripts

`northtalk test` runs the tests an author writes for their own Scripts ([ADR 0056](../../docs/adr/0056-user-scripts-are-tested-by-a-black-box-test-script.md)). This section is the whole convention. It is Tooling, not normative, and a runner for another Core can follow it as written.

```sh
bun run northtalk test
bun run northtalk test --manifest host.talk-manifest.json examples/
bun run northtalk test --only testIncrements counter.test.talk
```

- **What runs:** each path is a file or a directory searched recursively, skipping dot directories and `node_modules`. The default is `.`. Four kinds of file are tests, and a manifest adds a fifth kind of test:
  - A **Test Script** (`*.test.talk`): each parameterless Handler named `test` and then a capital, such as `on testIncrements`, is one test.
  - A **Session Transcript** (`*.transcript`): it is one test, replayed as `northtalk replay` replays it, with its own `:grant` and `:mock` lines.
  - A **Documentation Example** in a `--manifest` Library ([ADR 0169](../../docs/adr/0169-library-exports-carry-documentation-examples-that-northtalk-test-replays.md)): a Session Transcript written in the `--|` block of a Library export. A `> ` line starts one, `| ` continues an Entry, the lines after it are its expected output, and a blank documentation line ends it. A block with no `>` line adds no test.
    - Each example is one test, named `<library>.<export> example <n>` with n from 1 in source order, which `--only` matches. It replays in a fresh session through the same Session Host as `northtalk replay`, and passes only if it prints its written output exactly.
    - The session starts under a virtual Clock at `2026-01-01T00:00:00Z`, and holds the example's own Library and those its `use` lines name. Nothing else is set up: the example writes its own `use`, `:grant`, `:mock` and `:stub`, so a Library calling a Capability is documented with the `:mock` its examples need.
    - `:library`, `:script`, `:fix`, `:export`, `:store load`, `:store save`, `:save`, `:restore` and `:quit` fail the example, naming the command.
    - Lines read `ok <manifest>#<library> <test>`, or `FAIL <manifest>#<library>:<line> <test>` followed by `northtalk replay`'s diff, where `<line>` is the differing line within the Library's source.
    - Since `--|` and `--| ` both read as a blank line, an example can't expect an empty output line; test such an export with a Test Script or a Transcript.
  - A **Documentation Example** on a Script's Handler (`*.talk` but not `*.test.talk`, [ADR 0170](../../docs/adr/0170-sessions-add-scripts-so-documentation-examples-reach-handlers-by-message.md)): written in the `--|` block before an `on` Handler, as for a Library export. A `>` block before a Script's function or Constant adds no test, and a Script with no examples adds none.
    - Each example is named `<stem>.<handler> example <n>`, where `<stem>` is the Script's file stem.
    - It replays as a Library's example does, and the runner also adds the Script with a hidden `:script add <stem>` after the example's leading `:grant` and `:mock` lines, with the `--manifest` Libraries the Script's and the example's `use` lines name. The example reaches the Script only by message, and has only the Grants its own `:grant` and `:mock` lines declare.
    - A top-level Entry doesn't keep a Handler's reply in `it`, so an example that shows one declares a session Handler, as in `on bump` / `send increment to counter and wait` / `say it` / `end bump` followed by `> bump and wait`.
    - `:script` fails the example, as do the commands a Library's example refuses.
    - Lines read `ok <file> <test>`, or `FAIL <file>:<line> <test>` followed by the diff.
  - A **Folio Project** (`*.folio`): each Test Handler of its Test Scripts is one test, run as Folio's **Run Tests** runs it, against a fresh Play Session with the Folio Harness ([ADR 0133](../../docs/adr/0133-folio-tests-a-project-with-test-scripts-and-a-folio-harness.md)). The rest of this section is about `*.test.talk` files. `--manifest` doesn't apply, since Folio's Grants are fixed. Lines read `ok <file> <script> <test>`, or `FAIL <file>#<script>:<line>:<col> <test>` with each problem indented. A file Folio can't read fails once with its message, and a Project with no Test Scripts adds no tests.
- **The Group:**
  - Every test gets a fresh Script Group.
  - It holds every other `.talk` file in the Test Script's directory, each named by its file stem, and the Test Script itself, named `<stem>Test`.
  - The Test Script reaches the others only by message: `send inc to counter and wait`.
  - An optional `on setup` runs before each test.
- **Grants:**
  - Every Script gets `console`, a `clock`, a `calendar` in UTC, the root `locale` and a `timer`. Each Grant in the `--manifest` Host Manifest is also given as a mock with the manifest's Operation Shapes, and the manifest's Libraries are loaded. A manifest Grant of the `timer` Capability is the runner's `timer`, not a mock.
  - Without a manifest, a Script that uses another Capability doesn't load.
- **Host Objects:** each of the manifest's well-known objects is bound to its name in every Script, with its id the same name.
  - A property holds what was last set on it, by a Script or the harness, and starts unset. Reading an unset property fails with `unset property`.
  - A read-only property can be set only through the harness.
  - Objects have no parents and no Owning Scripts, so a message sent to one goes unhandled.
- **Owners:** when the manifest names an Owner Kind, each Script under test owns a fresh object of that kind, its `me`, with the Script's name as its id (ADR 0139). Its properties behave as a well-known object's, it has no parent, and a message sent to it reaches its Script. The Test Script owns none, and no Script may share a well-known object's name.
- **Timers:** the runner keeps each Script's timers and delivers each one's message to its Script when the Clock reaches it, as a Host does. A due timer is delivered before the Clock moves on, so timers and `wait` deadlines fire in order of time.
- **The harness Capability:** granted to the Test Script only. `<op>` names a manifest Operation as `<grant>.<operation>`, or `console.read`.
  - `tell harness to stub "<op>", value` queues an answer for the next call of `<op>`.
  - `tell harness to stubFail "<op>", {code: "…", …}` queues a failure for it.
  - `ask harness to calls "<op>"` gives the argument lists of every call so far, oldest first. It also reads `timer.schedule` and `timer.cancel`.
  - `tell harness to set "<object>.<property>", value` sets a well-known object's or owner's property, read-only or not.
  - `ask harness to owner "<script>"` gives the owner of a Script under test, or fails with `no such script`.
  - `ask harness to draw <generator>` gives a value from a Generator, which makes the test a [Property Test](#property-tests).
  - `ask harness to advance 3 s and wait` moves the Clock on. Each deadline it passes fires in order.
  - A call of an immediate or suspending Operation with nothing queued fails with `unstubbed call`. A fire-and-forget call is only recorded.
- **The test Library:** `use assert, assertEqual from test`.
  - `assert(condition, message)` throws `{code: "assertion failed", message}` unless `condition` is `true`.
  - `assertEqual(actual, expected)` throws `{code: "assertion failed", expected, actual}` unless they are equal under `=`.
  - Any other `throw` fails a test too.
  - It also exports the functions that build [Generators](#property-tests).
- **The Clock:**
  - Each test starts at `2026-01-01T00:00:00Z`.
  - Time moves only on `advance`, or when the test waits with nothing else able to run. Then it jumps to the next deadline, so `wait for reply or 10 s` times out at once.
  - A test that waits for something that can never come fails.
- **The pass rule:** a test passes when its Run completes, no Run in the Group errors and no message goes unhandled. An unhandled message's failure lists why each Handler Clause passed it by, from the Trace's `mismatches` ([ADR 0172](../../docs/adr/0172-the-trace-explains-why-no-handler-clause-matched.md)), such as `clause 1: takes a different number of arguments`. After the test Run ends, the Group runs on to idle without moving the Clock, so a background error still fails it.
- **Output:**
  - stdout has `ok <file> <test>` for a pass.
  - A failure prints `FAIL <file>:<line>:<col> <test>`, each problem indented, and the console output as ` |` lines. The position is where the error was raised. For an assertion, or an error raised in stdlib code, it's the call that raised it, and for a failure with no position, or one in a Host Manifest's Library, it's the Test Handler's.
  - A failed assertion prints its `expected` and `actual` in source form, which reads back as an equal value, so `actual` can be pasted into `assertEqual` as `expected`. Text that isn't one quoted piece becomes a backtick literal, and a Civil Date becomes `("2026-09-27" as civil date)`. A Function Value or Host Object has no source form and keeps its display form.
  - A summary line ends the output.
  - `--only <text>` keeps the tests whose `<file> <test>` contains the text.
  - Exit codes: 0 when every test passes, 1 on any failure or when no tests are found, and 2 for invalid arguments, a missing path or an invalid manifest.

### Property Tests

A **Property Test** checks a rule against many inputs ([ADR 0215](../../docs/adr/0215-a-test-handler-that-draws-values-is-a-property-test.md)). It is an ordinary Test Handler that draws values from the Harness. [This one](../../examples/property-tests/basket.test.talk) checks that the order of a basket's items doesn't change its total:

```talk
use assertEqual, decimals, listOf, mapOf, wholeNumbers from test
use reverse from list

on testReorderingKeepsTotal
  put mapOf({price: decimals(0, 100, 2), quantity: wholeNumbers(1, 9)}) into anItem
  ask harness to draw listOf(anItem, 0, 20) into items
  send total with items to basket and wait
  put it into total
  send total with reverse(items) to basket and wait
  assertEqual(it, total)
end testReorderingKeepsTotal
```

Suppose `basket` gives a discount to each item after the total passes 50, rather than to the whole basket. The runner finds a basket that breaks the rule and prints the simplest one it can:

```text
FAIL basket.test.talk:10:3 testReorderingKeepsTotal
  basketTest testReorderingKeepsTotal errored: {code: "assertion failed", expected: 56, actual: 55.9}
  failed on trial 2 of 100, seed 1; reduced in 33 attempts
  drew 1: [{price: 1, quantity: 1}, {price: 11, quantity: 5}]
  replay: northtalk test --replay testReorderingKeepsTotal:2.0.1.0.0.11.4 basket.test.talk
```

- **Generators** are plain data, built by functions of the `test` Library. Bounds are included.

  | Generator | Draws |
  | --- | --- |
  | `wholeNumbers(least, most)` | a whole number |
  | `decimals(least, most, places)` | a number with up to `places` decimal places, at most 15 |
  | `booleans()` | `true` or `false` |
  | `oneOf(values)` | a value from a list of at least one |
  | `listOf(generator, least, most)` | a list with `least` to `most` items |
  | `mapOf(fields)` | a map with the same keys, at least one, each field drawn from its own Generator |

  A test may draw more than once, in `setup` too, and may build a Generator from a value it has drawn. A malformed Generator fails the test with `invalid generator`, even if the test catches it.
- **Bounds** must be exact: each bound times 10 to the power of `places`, and the difference between them, must be below 2^53, about 9 × 10^15. So `decimals(0, 9, 15)` works and `decimals(0, 100, 15)` doesn't.
- **Trials:** a test that draws runs up to 100 times, stopping at the first failure. Each Trial has a fresh Group, mocks and Clock. The first draws the simplest value of everything. `--trials <n>` changes the number, from 1 to 10,000. A test that draws nothing runs once.
- **The seed:** every run tries the same values until `--seed <n>` changes them, with a whole number below 2^64. `random` in a Script under test gives the same sequence in every Trial.
- **The Reduced Input:** after an Error, such as a failed assertion, the runner tries up to 500 simpler inputs and keeps one only if its first problem has the same Error Code at the same place. Simpler means a shorter list, a number with fewer decimal places, then a positive one, then one closer to 0, an earlier value of `oneOf`, or `false`. The report says when reduction stopped early. A Limit Fault, a stuck test or an unhandled message is reported with its original input.
- **Replay:** `--replay` runs that input alone, without a search, and works until the test's Generators change. It takes one Test Script, and no `--only`, `--seed` or `--trials`. To keep a failure for good, paste the drawn values into an ordinary Test Handler.
- **Limits:** a Trial that makes more than 10,000 choices fails with `draws too much`, and has no replay command. Nor does a test that fails before its first choice, since every run fails alike. A number, a list's length, a boolean and a pick from `oneOf` are each a choice, and some numbers take up to three.
- **Folio Projects** can't draw values yet ([#2638](https://github.com/odogono/odgn-talk/issues/2638)). `--seed` and `--trials` don't affect them.

## Language server

From a clean checkout, with Bun 1.4.2 and Node 22 or later:

```sh
bun install
bun run --cwd tooling/cli build
node tooling/cli/dist/main.js lsp
# Or run the source directly under Bun:
bun tooling/cli/src/main.ts lsp
```

The command waits for LSP messages on stdin and writes only Content-Length
framed JSON-RPC messages to stdout. An editor launches this process; ordinary
terminal input is not the protocol. Set the editor's language ID to `northtalk`
for `*.talk` files. Use an absolute checkout path so launch does not depend on
the editor's working directory. For any generic LSP client, use:

```json
{
  "languageId": "northtalk",
  "extensions": [".talk"],
  "command": "node",
  "args": ["/absolute/path/odgn-talk/tooling/cli/dist/main.js", "lsp"],
  "initializationOptions": {
    "northtalk": {
      "manifest": "demo.talk-manifest.json"
    }
  }
}
```

Map these fields to your client's process, file-type and initialization settings.
For Bun, set `command` to `bun` and the first argument to the absolute
`tooling/cli/src/main.ts` path. `northtalk.manifest` is optional: a relative
path is resolved against the first workspace root, and an absolute path is used
as supplied. Without this setting the server selects the single
`*.talk-manifest.json` file in the workspace roots. Several matches produce a
`host manifest` diagnostic asking for configuration; no match silently gives
grammar-only features. Invalid or unreadable manifests produce a diagnostic and
also preserve grammar features.

For [Neovim 0.11's built-in LSP client](https://neovim.io/doc/user/lsp/), after the build:

```lua
vim.filetype.add({ extension = { talk = 'northtalk' } })
vim.lsp.config('northtalk', {
  cmd = { 'node', '/absolute/path/odgn-talk/tooling/cli/dist/main.js', 'lsp' },
  filetypes = { 'northtalk' },
  root_markers = { '.git' },
})
vim.lsp.enable('northtalk')
-- Enable suspension marks in the attached buffer:
vim.lsp.inlay_hint.enable(true)
```

For [Helix](https://docs.helix-editor.com/languages.html), add to `languages.toml`:

```toml
[language-server.northtalk]
command = "node"
args = ["/absolute/path/odgn-talk/tooling/cli/dist/main.js", "lsp"]

[[language]]
name = "northtalk"
scope = "source.northtalk"
file-types = ["talk"]
language-servers = ["northtalk"]
roots = [".git"]
```

For VS Code and Cursor, install the [NorthTalk extension](../vscode/), which
bundles this server and adds syntax highlighting. A generic VS Code LSP client
can instead use the same process configuration and `northtalk` document selector.
The editor must recognize the file's language ID. Enable inlay hints to show
suspension marks. A syntax grammar is not required for these LSP features.

The server indexes workspace `.talk` and `.nt` files, ignoring hidden directories,
`node_modules`, `dist` and symlinks. Manifest Library source is checked without
the Host. A workspace file named `<library>.talk` or `<library>.nt` overrides that Library's
embedded source for editing and navigation; other files are Scripts. Open
buffer contents override disk text until close. Save and
`workspace/didChangeWatchedFiles` reload workspace files and manifests. Clients
that support dynamic watched-file registration receive watchers for `.talk`,
`.nt` and `.talk-manifest.json`. Configuration is read from initialization options,
`workspace/configuration` when supported, and
`workspace/didChangeConfiguration` notifications. Each successful update
refreshes diagnostics for open documents. Set the editor's language ID to
`northtalk-compact` for `*.nt` files (the VS Code/Cursor extension configures
both `northtalk` and `northtalk-compact`).

The [server API guide](../stack/README.md#language-server) describes virtual
Library URIs, rename semantics and the shipped Lints. For generic editors the stdio adapter materializes manifest and Standard
Library sources into temporary files, removed when the server exits. Definition
locations use those file URIs. Renaming a manifest Library export returns edits
for its temporary file, importing Scripts and the manifest's embedded source
(only the affected JSON source string changes). Apply and save all returned edits. Save any direct edits to the manifest source before renaming its Library exports. Ordinary
workspace Library files are edited directly; changes there do not rewrite the
manifest. Standard Library exports cannot be renamed. The REPL remains Bun-only.

CI's `bun test tests` includes the Bun stdio integration session;
`bun run --cwd tooling/cli build` followed by
`bun run --cwd tooling/cli test:node` runs the same fixture workspace under Node.

## Live debugger

From a clean checkout, with Bun 1.4.2:

```sh
bun install
bun run northtalk debug demo.talk --trace demo.trace
```

The file is loaded as one Script, named from its filename without `.talk` or
`.nt`. For `.nt` files, the CLI transpiles in memory via `@northtalk/compact`,
maps breakpoints, stepping, `:eval` watches, load/reload diagnostics, and
runtime errors to authored `.nt` positions, hides synthetic temporaries, and
still records the Core's raw generated `.talk` Trace when `--trace` is given.
Add breakpoints before delivering a message; nothing runs until `:run`. For example,
with `on go` starting at line 1:

```text
:break 2
:errors on
:limits on
:run go
:runs
:mailbox
:vars
:copy n
:step
:over
:out
:continue
:quit
```

`:break <line>[:<column>]` adds a breakpoint, reporting its mapped position or
that it is unverified. `:clear` removes every breakpoint. `:run [message]`
delivers a zero-argument message, defaulting to `go`. `:step`, `:over` and `:out`
step by statement; `:continue` resumes. `:eval <expression>` evaluates a watch
expression in the paused frame (translating Compact syntax for `.nt` Scripts).
Inspection commands require a pause.
`:copy <name>` prints a Script Variable in source form, which pastes into a
Script or test as an equal value; a Function Value or Host Object is labelled as
not readable as source.
`:errors on|off` and `:limits on|off` toggle fault breaks. `:recovery on|off`
toggles the Recovery Pause (ADR 0196): when an Error is about to end a Run while
Recovery Offers are still eligible, the debugger lists them as
`name(params)  unit:line:col`. `:choose <offer>` or `:choose <offer>(<arg>, …)`
takes one, each argument an expression evaluated in the paused frame, and
`:unwind` or `:continue` declines. `:help` lists commands;
`:quit` or EOF ends the debugger, including an unfinished paused Run.

The Host pumps automatically through Fuel caps and deadline waits, using the
live debugger's adjusted Clock so time at a breakpoint does not expire waits.
A pause retains the Pump and shows its source position, Run and any fault.
`:runs` includes Segment and lifetime Fuel. Inspection and control add no Host
Inputs or Trace lines. `--trace` writes the Core's Trace through the point of
exit. The Trace path must refer to a different file from the Script, including
through symlinks or hard links. Runtime Errors, Limit Faults and effect failures
give exit code 1; file,
load or argument failures give 2. Invalid interactive commands print an error
and keep the prompt available.

`:reload` reads the file again and uses Reload with `carry variables`, then
rebinds breakpoints. While paused, it is Fix and Continue (ADR 0068): if the
paused Run hasn't passed a Suspension Point and the edit compiles, it lists the
calls and sends that will happen again and asks `[y/N]`. On `y` it rewinds the
Run, reloads keeping the mailbox, and pauses at the first instruction of the
Run that takes its message again; anything else keeps the pause. A Run past a
Suspension Point is refused; `:continue` it first. The CLI never
writes the source or sets Variables. This minimal Bun Host loads one Script,
without Grants, Host Objects or user Libraries, and delivers messages without
arguments. For richer Hosts and worker integration, use the
[browser-safe programmatic API](../stack/README.md#live-debugger). This command
provides live mode; the same command also offers Trace replay.

## Replay debugger

From a clean checkout:

```sh
bun install
bun run northtalk debug --trace corpus/counters/lifetime/case.trace
```

With no Script argument, `--trace` reads an existing Trace. Its adjacent
`case.toml` supplies Script, Library and Grant declarations, as for a Trace
Case; sources are relative to that setup file. `--setup <file>` chooses another
TOML or JSON setup, including inline `text` sources. A Session Transcript case
uses its adjacent `session.transcript` to reconstruct its initial Session
Script, mock Grants and user Libraries.

```text
:break s:3
:continue
:vars
:back
:step
:input 0
:clear
:continue
:quit
```

`:break <unit>:<line>[:<column>]` chooses a Script, extension or Library; omit
the unit when the setup has one Script. Breakpoints bind as their code loads.
Forward stepping, fault breaks and paused inspection use the live commands.
`:back` reverses one statement in execution order, including after the Trace
ends. `:input <n>` seeks to a zero-based Host Input index, counting every `> `
line. It replays from the start, ignoring intervening user breaks. Early Stop
and CancelRun inputs pause at their recorded instruction; callback inputs have
an applied checkpoint after their Pump. See the
[API](../stack/README.md#replay-debugger) for boundary details.

There are no timer-driven Pumps or live Host calls in replay. The Trace file
and sources are read without modification. `:continue` prints completed Run
reports and `end of Trace` after verifying the recorded outputs. Runtime
faults give exit code 1; setup, argument, interactive-command or Trace
divergence failures give 2. Replay has no `:run` or `:reload` commands.
Note that CLI `debug --trace` currently replays `.talk` setups without a sidecar
`CompactSourceMap`; programmatic callers can pass `sourceMaps` to
`ReplayDebugger` directly.
