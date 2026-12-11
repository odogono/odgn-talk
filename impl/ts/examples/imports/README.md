# Contact import Example Host

This Bun Host imports contact rows through a Library. When a row fails, the Library offers several ways to recover, but the outer Script makes every choice, even for a failure several calls down. No policy is passed through the calls between them. It is a worked example of [Recovery Offers](../../../../spec/04-expressions-and-statements.md#recovery-offers) with the [canonical names](../../../../spec/07-libraries-and-the-standard-library.md#canonical-recovery-offers) `retry`, `skip`, `useValue(value)` and `stop` ([ADR 0060](../../../../docs/adr/0060-errors-may-transfer-to-named-recovery-offers-chosen-before-unwinding.md), [ADR 0194](../../../../docs/adr/0194-standard-library-loops-adopt-canonical-recovery-offers.md)). It is an embedding example, not a product.

Use Bun 1.4.2. From the repository root:

```sh
bun install
bun impl/ts/examples/imports/main.ts      # plays the scenario below
bun test impl/ts/examples/imports
```

## Three levels

| Level | Where | What it knows |
| --- | --- | --- |
| `on import rows` | [`import.talk`](import.talk), the Script | The whole policy: one `catch … before unwind` per kind of failure, and the retry budget. |
| `importRows`, `importRow` | [`importer.talk`](importer.talk), a Library | `importRows` loops over the rows and offers `skip`, `useValue replacement` and `stop` for each one. `importRow` checks a row and saves it. It declares no offers and takes no policy. |
| `saveRow` | the same Library | Asks `contacts` to save, and offers `retry`, whose action waits before the next save: 100 ms, then twice as long each time. |

The Script's policy:

| Failure | Raised by | The Script chooses |
| --- | --- | --- |
| `invalid contact`, `field: "tier"` | `importRow` | `useValue`, with the row's tier set to `"standard"`, and the Library saves that row instead |
| `invalid contact`, any other field | `importRow` | `skip` |
| `duplicate` | `contacts.save` | `skip` |
| `unavailable`, under 3 retries | `contacts.save` | `retry` |
| `unavailable`, budget spent | `contacts.save` | `stop` |

Two things make this work:
- **Offers reach the catch from any depth.** Both `retry`, from the deepest level, and `skip`, from the loop, reach the Script's catch past `importRow`, which never mentions them.
- **The caller owns the count, and the Library owns the wait.** Choosing an offer can't suspend, but the chosen action can. So `saveRow`'s action holds the `wait`, inside the Library, while the Script's Guard (`where retries < 3`) decides how many times. `retries` is a local of the Request, so each import has its own budget. The wait, though, is a local of each `saveRow` call, so every row's back-off starts again at 100 ms.

The stdlib loops, such as `map`, can't take a step that suspends, so `importRows` loops with `repeat for each` and declares the canonical offers itself.

## The Host

[`host.ts`](host.ts) declares one suspending Operation, `contacts.save row`. It is backed by a Promise over an in-memory table keyed by email. A save fails `duplicate` when the table already holds the email. The `ContactTable`'s `failNext(count, email?)` makes the next saves fail `unavailable`, which the scenario and tests use. The Host compiles the Library against the Operation declarations with `operationDeclarations`, adds it to the Group, and then loads the Script, whose Grant the Library asks through.

The language server learns what `contacts` offers from [`imports.talk-manifest.json`](imports.talk-manifest.json). Regenerate it after changing the declaration; `imports.test.ts` fails while it is stale:

```sh
bun impl/ts/examples/imports/main.ts manifest
```

## Its Trace Case

`record` plays a fixed scenario on a manual Clock and writes [`corpus/examples/imports-contacts/`](../../../../corpus/examples/imports-contacts/):

```sh
bun impl/ts/examples/imports/main.ts record
```

1. **Five rows:** Ada saves. Bo has no tier, so the Script chooses `useValue`. Cy's email has no `@`, so it chooses `skip`. Di's save fails `unavailable` twice, so it chooses `retry`, which waits 100 ms and then 200 ms. The second Ada is a `duplicate`, so it chooses `skip`. The answer is 3 saved, rows 3 and 5 skipped, and 2 retries.
2. **Two rows while the store stays down:** after 3 retries, waiting 100, 200 and 400 ms, the Script chooses `stop`. The answer is nothing saved, stopped, and 3 retries.

The Trace shows each choice as `offer-chosen` and each action as `offer-entered`, and the waits as `wait until=` deadlines that the manual Clock reaches. The table never appears in the case: `save`'s results replay from the recorded `answer` and `fail` inputs. `imports.test.ts` fails if a fresh recording differs from the committed case. After changing the Host, the Script or the Library, rerecord, then bless the case with `bun run corpus:bless examples/imports-contacts`.
